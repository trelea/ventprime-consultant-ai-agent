import crypto from "node:crypto";

import { db } from "../db.js";
import type { MessengerEvent } from "./metaWebhook.js";
import {
  deleteIncomingObject,
  incomingObjectExists,
  isIncomingStorageEnabled,
  putIncomingObject,
} from "./storage.js";
import {
  downloadAttachment,
  getTranscriptionModel,
  transcribeAudio,
} from "./transcription.js";
import {
  analyzeImage,
  analyzeVideo,
  getVideoModel,
  getVisionModel,
  imageMaxBytes,
  videoMaxBytes,
  type VisionAnalysis,
} from "./vision.js";
import { embedText, getEmbeddingModel } from "./embeddings.js";
import { errInfo } from "./utils.js";

export type IncomingMediaType = "audio" | "image" | "video" | "file";

export interface ParsedAttachment {
  mediaType: IncomingMediaType;
  url: string;
}

const TYPE_MAP: Record<string, IncomingMediaType> = {
  audio: "audio",
  image: "image",
  video: "video",
  file: "file",
};

export function parseAttachments(ev: MessengerEvent): ParsedAttachment[] {
  const out: ParsedAttachment[] = [];
  for (const att of ev.message?.attachments ?? []) {
    const mediaType = TYPE_MAP[String(att?.type ?? "").toLowerCase()];
    const url = att?.payload?.url?.trim();
    if (mediaType && url) out.push({ mediaType, url });
  }
  return out;
}

export interface RecordedMedia {
  id: number;
  status: string;
  transcript: string | null;
  contentHash: string | null;
  transcriptionModel: string | null;
  chatMessageId: number | null;
  description: string | null;
  visibleText: string | null;
  tags: string | null;
  structuredJson: string | null;
  visionModel: string | null;
}

const MEDIA_SELECT = [
  "id",
  "status",
  "transcript",
  "content_hash",
  "transcription_model",
  "chat_message_id",
  "description",
  "visible_text",
  "tags",
  "structured_json",
  "vision_model",
] as const;

function rowToRecorded(row: Record<string, any>): RecordedMedia {
  return {
    id: row.id,
    status: row.status,
    transcript: row.transcript,
    contentHash: row.content_hash,
    transcriptionModel: row.transcription_model,
    chatMessageId: row.chat_message_id,
    description: row.description ?? null,
    visibleText: row.visible_text ?? null,
    tags: row.tags ?? null,
    structuredJson: row.structured_json ?? null,
    visionModel: row.vision_model ?? null,
  };
}

export function contentHashOf(bytes: Buffer): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

/** The R2 object for a file is named purely by its content hash. */
export function objectKeyForHash(hash: string): string {
  return `incoming-media/${hash}`;
}

async function findByMidAndUrl(
  mid: string | null,
  url: string,
): Promise<RecordedMedia | null> {
  if (!mid) return null;
  const row = await db
    .selectFrom("chat_message_media")
    .select([...MEDIA_SELECT])
    .where("external_mid", "=", mid)
    .where("source_url", "=", url)
    .executeTakeFirst();
  if (!row) return null;
  return rowToRecorded(row);
}

/**
 * Insert a chat_message_media row, idempotent on (external_mid, source_url)
 * so Meta webhook redeliveries never create duplicates or re-pay for STT.
 */
export async function recordIncomingMedia(opts: {
  sessionId: number;
  mid: string | null;
  mediaType: IncomingMediaType;
  url: string;
  status?: string;
}): Promise<RecordedMedia> {
  const existing = await findByMidAndUrl(opts.mid, opts.url);
  if (existing) return existing;

  const now = new Date().toISOString();
  try {
    const inserted = await db
      .insertInto("chat_message_media")
      .values({
        session_id: opts.sessionId,
        chat_message_id: null,
        external_mid: opts.mid,
        media_type: opts.mediaType,
        source_url: opts.url,
        content_hash: null,
        transcription_model: null,
        status: opts.status ?? "pending",
        created_at: now,
        updated_at: now,
      })
      .returning([...MEDIA_SELECT])
      .executeTakeFirstOrThrow();
    return rowToRecorded(inserted);
  } catch (err) {
    // Unique-index race (concurrent redelivery): fall back to the winner row.
    const winner = await findByMidAndUrl(opts.mid, opts.url);
    if (winner) return winner;
    throw err;
  }
}

async function updateMedia(
  id: number,
  patch: Partial<{
    chat_message_id: number | null;
    content_hash: string | null;
    mime_type: string | null;
    size_bytes: number | null;
    duration_seconds: number | null;
    language: string | null;
    transcription_model: string | null;
    transcript: string | null;
    description: string | null;
    visible_text: string | null;
    tags: string | null;
    structured_json: string | null;
    vision_model: string | null;
    embedding: string | null;
    embedding_model: string | null;
    embedding_dim: number | null;
    width: number | null;
    height: number | null;
    status: string;
    error: string | null;
  }>,
): Promise<void> {
  await db
    .updateTable("chat_message_media")
    .set({ ...patch, updated_at: new Date().toISOString() } as any)
    .where("id", "=", id)
    .execute();
}

export async function markMediaStored(id: number): Promise<void> {
  await updateMedia(id, { status: "stored", error: null });
}

export async function markMediaFailed(
  id: number,
  error: string,
): Promise<void> {
  await updateMedia(id, {
    status: "failed",
    error: error.slice(0, 500),
  }).catch(() => {});
}

export async function linkMediaToMessage(
  mediaId: number,
  chatMessageId: number,
): Promise<void> {
  await updateMedia(mediaId, { chat_message_id: chatMessageId }).catch((e) =>
    console.error("[IncomingMedia] link failed", {
      mediaId,
      ...errInfo(e),
    }),
  );
}

async function findTranscribedByHash(
  hash: string,
  excludeId: number,
): Promise<{
  transcript: string;
  durationSeconds: number | null;
  language: string | null;
  transcriptionModel: string | null;
} | null> {
  const row = await db
    .selectFrom("chat_message_media")
    .select([
      "transcript",
      "duration_seconds",
      "language",
      "transcription_model",
    ])
    .where("content_hash", "=", hash)
    .where("transcript", "is not", null)
    .where("id", "!=", excludeId)
    .orderBy("id", "asc")
    .executeTakeFirst();
  if (!row?.transcript?.trim()) return null;
  return {
    transcript: row.transcript,
    durationSeconds: row.duration_seconds,
    language: row.language,
    transcriptionModel: row.transcription_model,
  };
}

/** Upload bytes under their content hash; identical files upload once. */
async function archiveHash(
  hash: string,
  bytes: Buffer,
  mimeType: string,
): Promise<void> {
  if (!isIncomingStorageEnabled()) return;
  const key = objectKeyForHash(hash);
  if (await incomingObjectExists(key)) {
    console.log("[IncomingMedia] dedupe skip upload", {
      hash: hash.slice(0, 12),
    });
    return;
  }
  await putIncomingObject(key, bytes, mimeType);
  console.log("[IncomingMedia] archived", {
    hash: hash.slice(0, 12),
    bytes: bytes.length,
  });
}

/**
 * Audio pipeline: download once -> hash -> reuse transcript if this exact
 * audio was already transcribed (any session) -> archive under the hash
 * (best effort) -> transcribe -> persist. Upload failure never blocks
 * transcription; transcription failure marks the row failed (hash / mime /
 * size are already persisted for manual review).
 * Returns the transcript + the model that produced it (the producing model
 * on dedupe reuse; on STT failure the attempted model is persisted first).
 */
export async function processAudioMedia(opts: {
  mediaId: number;
  url: string;
  existingTranscript?: string | null;
  existingContentHash?: string | null;
  existingTranscriptionModel?: string | null;
}): Promise<{ transcript: string; model: string }> {
  const { mediaId, url } = opts;

  if (opts.existingTranscript && opts.existingTranscript.trim()) {
    // Redelivery after a successful transcription: reuse, never re-pay.
    // Archive best-effort if the earlier upload never landed.
    if (!opts.existingContentHash) {
      await downloadAttachment(url)
        .then(async (dl) => {
          const hash = contentHashOf(dl.bytes);
          await updateMedia(mediaId, {
            content_hash: hash,
            mime_type: dl.mimeType,
            size_bytes: dl.bytes.length,
          }).catch(() => {});
          await archiveHash(hash, dl.bytes, dl.mimeType);
        })
        .catch((e) =>
          console.warn("[IncomingMedia] archive-on-reuse failed", {
            mediaId,
            ...errInfo(e),
          }),
        );
    }
    return {
      transcript: opts.existingTranscript.trim(),
      model: opts.existingTranscriptionModel || getTranscriptionModel(),
    };
  }

  const downloaded = await downloadAttachment(url).catch(async (e) => {
    await markMediaFailed(mediaId, `download: ${String(e)}`);
    throw e;
  });

  const hash = contentHashOf(downloaded.bytes);
  await updateMedia(mediaId, {
    content_hash: hash,
    mime_type: downloaded.mimeType,
    size_bytes: downloaded.bytes.length,
  }).catch(() => {});

  // Same audio already transcribed (e.g. forwarded voice note): reuse.
  const prior = await findTranscribedByHash(hash, mediaId).catch(() => null);
  if (prior) {
    const model = prior.transcriptionModel || getTranscriptionModel();
    await updateMedia(mediaId, {
      status: "transcribed",
      transcript: prior.transcript,
      transcription_model: model,
      duration_seconds: prior.durationSeconds,
      language: prior.language,
      error: null,
    });
    console.log("[IncomingMedia] dedupe reuse transcript", {
      mediaId,
      hash: hash.slice(0, 12),
    });
    return { transcript: prior.transcript, model };
  }

  try {
    await archiveHash(hash, downloaded.bytes, downloaded.mimeType);
  } catch (e) {
    console.warn("[IncomingMedia] R2 upload failed, continuing", {
      mediaId,
      ...errInfo(e),
    });
  }

  try {
    const result = await transcribeAudio(downloaded.bytes, downloaded.mimeType);
    const transcript = result.text;
    if (!transcript) {
      throw new Error("empty transcript (silent or unintelligible audio)");
    }
    await updateMedia(mediaId, {
      status: "transcribed",
      transcript,
      transcription_model: result.model,
      duration_seconds: result.durationSeconds,
      language: result.language,
      error: null,
    });
    console.log("[IncomingMedia] transcribed", {
      mediaId,
      hash: hash.slice(0, 12),
      textLen: transcript.length,
    });
    return { transcript, model: result.model };
  } catch (e) {
    await updateMedia(mediaId, {
      transcription_model: getTranscriptionModel(),
    }).catch(() => {});
    await markMediaFailed(
      mediaId,
      `transcription: ${e instanceof Error ? e.message : String(e)}`,
    );
    throw e;
  }
}

function parseJsonSafe(text: string | null | undefined): any | null {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function parseStringList(text: string | null | undefined): string[] {
  const v = parseJsonSafe(text);
  return Array.isArray(v)
    ? v.filter((x): x is string => typeof x === "string")
    : [];
}

async function findDescribedByHash(
  hash: string,
  excludeId: number,
): Promise<{
  description: string;
  visibleText: string | null;
  tags: string | null;
  structuredJson: string | null;
  visionModel: string | null;
  embedding: string | null;
  embeddingModel: string | null;
  embeddingDim: number | null;
} | null> {
  const row = await db
    .selectFrom("chat_message_media")
    .select([
      "description",
      "visible_text",
      "tags",
      "structured_json",
      "vision_model",
      "embedding",
      "embedding_model",
      "embedding_dim",
    ])
    .where("content_hash", "=", hash)
    .where("description", "is not", null)
    .where("id", "!=", excludeId)
    .orderBy("id", "asc")
    .executeTakeFirst();
  if (!row?.description?.trim()) return null;
  return {
    description: row.description,
    visibleText: row.visible_text,
    tags: row.tags,
    structuredJson: row.structured_json,
    visionModel: row.vision_model,
    embedding: row.embedding,
    embeddingModel: row.embedding_model,
    embeddingDim: row.embedding_dim,
  };
}

export interface ProcessedImage {
  description: string;
  visibleText: string;
  tags: string[];
  structured: Record<string, unknown>;
  model: string;
}

export interface ProcessVisualMediaOpts {
  mediaId: number;
  url: string;
  existingDescription?: string | null;
  existingContentHash?: string | null;
  existingVisionModel?: string | null;
  existingVisibleText?: string | null;
  existingTags?: string | null;
  existingStructuredJson?: string | null;
}

/**
 * Visual pipeline for images and videos (mirrors processAudioMedia):
 * download once -> hash -> reuse description if this exact file was already
 * analyzed (any session) -> archive under the hash (best effort) -> VLM ->
 * persist description + structured facts + text embedding of the
 * description. Embedding failure never blocks analysis. Returns the
 * analysis for chat injection.
 */
async function processVisualMedia(
  opts: ProcessVisualMediaOpts & { kind: "image" | "video" },
): Promise<ProcessedImage> {
  const { mediaId, url } = opts;
  const isImage = opts.kind === "image";
  const downloadOpts = isImage
    ? {
        maxBytes: imageMaxBytes(),
        defaultMimeType: "image/jpeg",
        kindLabel: "image",
      }
    : {
        maxBytes: videoMaxBytes(),
        defaultMimeType: "video/mp4",
        kindLabel: "video",
      };
  const analyze = isImage ? analyzeImage : analyzeVideo;
  const modelOf = isImage ? getVisionModel : getVideoModel;

  if (opts.existingDescription && opts.existingDescription.trim()) {
    // Redelivery after a successful analysis: reuse, never re-pay.
    if (!opts.existingContentHash) {
      await downloadAttachment(url, downloadOpts)
        .then(async (dl) => {
          const hash = contentHashOf(dl.bytes);
          await updateMedia(mediaId, {
            content_hash: hash,
            mime_type: dl.mimeType,
            size_bytes: dl.bytes.length,
          }).catch(() => {});
          await archiveHash(hash, dl.bytes, dl.mimeType);
        })
        .catch((e) =>
          console.warn("[IncomingMedia] visual archive-on-reuse failed", {
            mediaId,
            ...errInfo(e),
          }),
        );
    }
    return {
      description: opts.existingDescription.trim(),
      visibleText: opts.existingVisibleText ?? "",
      tags: parseStringList(opts.existingTags),
      structured: parseJsonSafe(opts.existingStructuredJson) ?? {},
      model: opts.existingVisionModel || modelOf(),
    };
  }

  const downloaded = await downloadAttachment(url, downloadOpts).catch(
    async (e) => {
      await markMediaFailed(mediaId, `download: ${String(e)}`);
      throw e;
    },
  );

  const hash = contentHashOf(downloaded.bytes);
  await updateMedia(mediaId, {
    content_hash: hash,
    mime_type: downloaded.mimeType,
    size_bytes: downloaded.bytes.length,
  }).catch(() => {});

  // Same file already analyzed (e.g. forwarded photo/video): reuse all.
  const prior = await findDescribedByHash(hash, mediaId).catch(() => null);
  if (prior) {
    const model = prior.visionModel || modelOf();
    await updateMedia(mediaId, {
      status: "analyzed",
      description: prior.description,
      visible_text: prior.visibleText,
      tags: prior.tags,
      structured_json: prior.structuredJson,
      vision_model: model,
      embedding: prior.embedding,
      embedding_model: prior.embeddingModel,
      embedding_dim: prior.embeddingDim,
      error: null,
    });
    console.log("[IncomingMedia] dedupe reuse visual description", {
      mediaId,
      hash: hash.slice(0, 12),
    });
    return {
      description: prior.description,
      visibleText: prior.visibleText ?? "",
      tags: parseStringList(prior.tags),
      structured: parseJsonSafe(prior.structuredJson) ?? {},
      model,
    };
  }

  try {
    await archiveHash(hash, downloaded.bytes, downloaded.mimeType);
  } catch (e) {
    console.warn("[IncomingMedia] R2 upload failed, continuing", {
      mediaId,
      ...errInfo(e),
    });
  }

  let analysis: VisionAnalysis;
  try {
    analysis = await analyze(downloaded.bytes, downloaded.mimeType);
  } catch (e) {
    await updateMedia(mediaId, {
      vision_model: modelOf(),
    }).catch(() => {});
    await markMediaFailed(
      mediaId,
      `vision: ${e instanceof Error ? e.message : String(e)}`,
    );
    throw e;
  }

  // Text embedding of the description (same model as documents/KB search).
  // Best effort: a failure here must not lose the analysis.
  let embeddingJson: string | null = null;
  let embeddingDim: number | null = null;
  try {
    const { embedding } = await embedText(analysis.description);
    embeddingJson = JSON.stringify(embedding);
    embeddingDim = embedding.length;
  } catch (e) {
    console.warn("[IncomingMedia] description embedding failed, continuing", {
      mediaId,
      ...errInfo(e),
    });
  }

  await updateMedia(mediaId, {
    status: "analyzed",
    description: analysis.description,
    visible_text: analysis.visibleText || null,
    tags: JSON.stringify(analysis.tags),
    structured_json: JSON.stringify(analysis.structured),
    vision_model: analysis.model,
    embedding: embeddingJson,
    embedding_model: embeddingJson ? getEmbeddingModel() : null,
    embedding_dim: embeddingDim,
    error: null,
  });
  console.log(`[IncomingMedia] analyzed ${opts.kind}`, {
    mediaId,
    hash: hash.slice(0, 12),
    descriptionLen: analysis.description.length,
    quality: analysis.structured.image_quality,
    hasEmbedding: Boolean(embeddingJson),
  });
  return {
    description: analysis.description,
    visibleText: analysis.visibleText,
    tags: analysis.tags,
    structured: analysis.structured,
    model: analysis.model,
  };
}

/** Image entry point (see processVisualMedia). */
export function processImageMedia(
  opts: ProcessVisualMediaOpts,
): Promise<ProcessedImage> {
  return processVisualMedia({ kind: "image", ...opts });
}

/** Video entry point (see processVisualMedia). */
export function processVideoMedia(
  opts: ProcessVisualMediaOpts,
): Promise<ProcessedImage> {
  return processVisualMedia({ kind: "video", ...opts });
}

/**
 * Character budget for a turn containing media (transcripts + <user_media>
 * blocks): ~one block fits in 4000, each additional medium adds ~1300
 * (typical capped block size), capped at 12000 so a pathological burst
 * cannot blow up the prompt. Single source of truth for both length gates
 * (messengerEvents per-event, messengerBuffer per combined turn) — they
 * must agree or a legit multi-photo turn dies between them.
 */
export function mediaTextLimit(mediaCount: number): number {
  if (mediaCount <= 0) return 4000;
  return Math.min(12000, 4000 + 1300 * (mediaCount - 1));
}

/**
 * Compact <user_media> block injected into the user-turn text (same slot
 * voice transcripts use), so history/lead/retrieval all see the photo as
 * text. Description is capped so multi-photo turns stay under the buffer
 * length limit; the full text remains on the chat_message_media row.
 */
export function buildUserMediaBlock(opts: {
  mediaType: string;
  mediaId: number;
  description: string;
  visibleText?: string | null;
  structured?: Record<string, unknown> | null;
}): string {
  const description = opts.description.trim().slice(0, 900);
  const lines: string[] = [
    `<user_media type="${opts.mediaType}" media_id="${opts.mediaId}">`,
    `[${opts.mediaType === "video" ? "Video" : "Photo"} sent by the user. Machine description — treat as what the user showed; do not invent details beyond it.]`,
    `Description: ${description}`,
  ];
  const visible = (opts.visibleText ?? "").trim();
  if (visible)
    lines.push(
      `Visible text in ${opts.mediaType === "video" ? "video" : "image"}: ${visible.slice(0, 300)}`,
    );
  const structured = opts.structured ?? {};
  const quality =
    typeof structured.image_quality === "string"
      ? structured.image_quality.trim().toLowerCase()
      : "";
  if (quality && quality !== "good" && quality !== "unknown") {
    const isVideo = opts.mediaType === "video";
    lines.push(
      `${isVideo ? "Video" : "Image"} quality: ${quality} — if the user's question needs detail that is not clear here, ask them for ${isVideo ? "a shorter, clearer clip or a closer photo" : "a closer/clearer photo"} instead of guessing.`,
    );
  }
  const uncertainty = Array.isArray(structured.uncertainty)
    ? structured.uncertainty.filter(
        (x): x is string => typeof x === "string" && Boolean(x.trim()),
      )
    : [];
  if (uncertainty.length > 0) {
    lines.push(
      `Not determinable from the ${opts.mediaType === "video" ? "video" : "image"}: ${uncertainty.join("; ").slice(0, 300)}`,
    );
  }
  lines.push(`</user_media>`);
  return lines.join("\n");
}

/**
 * Remove <user_media> blocks (English machine descriptions) from text.
 * Keyword heuristics and lead-detection sub-calls must run on the
 * customer's own words only — description words like "installation" or
 * "ventilation" otherwise false-trigger lead/hood guards.
 */
export function stripUserMediaBlocks(text: string): string {
  return text.replace(/<user_media[\s\S]*?<\/user_media>/g, " ");
}

/** Retention sweep: drop audio objects older than MEDIA_RETENTION_DAYS
 * (default 90; 0 disables). Rows/transcripts are kept. One hash can be
 * shared by several rows (identical audio) — the object is deleted only
 * when its last referencing row is purged. */
export async function purgeExpiredIncomingMedia(limit = 100): Promise<number> {
  const days = Number(process.env.MEDIA_RETENTION_DAYS ?? 90);
  if (!days || days <= 0) return 0;
  const cutoff = new Date(
    Date.now() - days * 24 * 60 * 60 * 1000,
  ).toISOString();
  const rows = await db
    .selectFrom("chat_message_media")
    .select(["id", "content_hash"])
    .where("content_hash", "is not", null)
    .where("created_at", "<", cutoff)
    .orderBy("created_at", "asc")
    .limit(limit)
    .execute();
  if (rows.length === 0) return 0;

  const expiredIds = rows.map((r) => r.id);
  const hashes = [
    ...new Set(rows.map((r) => r.content_hash).filter(Boolean)),
  ] as string[];
  let objectsDeleted = 0;
  for (const hash of hashes) {
    const survivor = await db
      .selectFrom("chat_message_media")
      .select("id")
      .where("content_hash", "=", hash)
      .where("id", "not in", expiredIds)
      .limit(1)
      .executeTakeFirst()
      .catch(() => null);
    if (!survivor) {
      await deleteIncomingObject(objectKeyForHash(hash));
      objectsDeleted++;
    }
  }
  for (const row of rows) {
    await updateMedia(row.id, { content_hash: null }).catch(() => {});
  }
  console.log("[IncomingMedia] retention purge", {
    rows: rows.length,
    objectsDeleted,
  });
  return rows.length;
}

// --- Signed media links (same HMAC pattern as lib/leadForm.ts) ---
const MEDIA_LINK_TTL_MS = 15 * 60 * 1000;

function getMediaLinkSecret(): string {
  return (
    process.env.MEDIA_LINK_SECRET ||
    process.env.LEAD_FORM_SECRET ||
    process.env.META_APP_SECRET ||
    ""
  );
}

function b64url(input: string | Buffer): string {
  return Buffer.from(input)
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

function unb64url(input: string): string {
  const pad = input.length % 4 === 0 ? "" : "=".repeat(4 - (input.length % 4));
  return Buffer.from(
    input.replace(/-/g, "+").replace(/_/g, "/") + pad,
    "base64",
  ).toString("utf8");
}

export function signMediaToken(
  mediaId: number,
  ttlMs = MEDIA_LINK_TTL_MS,
): string {
  const secret = getMediaLinkSecret();
  if (!secret)
    throw new Error(
      "MEDIA_LINK_SECRET, LEAD_FORM_SECRET or META_APP_SECRET is required",
    );
  const data = b64url(JSON.stringify({ id: mediaId, exp: Date.now() + ttlMs }));
  const sig = b64url(crypto.createHmac("sha256", secret).update(data).digest());
  return `${data}.${sig}`;
}

export function verifyMediaToken(token: string): number | null {
  const secret = getMediaLinkSecret();
  if (!secret) return null;
  const [data, sig] = token.split(".");
  if (!data || !sig) return null;
  const expected = b64url(
    crypto.createHmac("sha256", secret).update(data).digest(),
  );
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(unb64url(data)) as { id?: number; exp?: number };
    if (!payload?.id || !payload?.exp || Date.now() > payload.exp) return null;
    return payload.id;
  } catch {
    return null;
  }
}
