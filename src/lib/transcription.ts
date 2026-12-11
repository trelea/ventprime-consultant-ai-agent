import { errInfo } from "./utils.js";
import { openRouterAttributionHeaders } from "./openrouter.js";

const STT_URL = "https://openrouter.ai/api/v1/audio/transcriptions";

function getModel(): string {
  return process.env.TRANSCRIPTION_MODEL || "microsoft/mai-transcribe-2.5";
}

export function getTranscriptionModel(): string {
  return getModel();
}

function timeoutMs(): number {
  return Number(process.env.TRANSCRIPTION_TIMEOUT_MS) || 45_000;
}

export function audioMaxBytes(): number {
  return Number(process.env.AUDIO_MAX_BYTES) || 25_000_000;
}

export interface DownloadedAudio {
  bytes: Buffer;
  mimeType: string;
}

export interface TranscriptionResult {
  text: string;
  model: string;
  language: string | null;
  durationSeconds: number | null;
}

function getPageToken(): string {
  return (
    process.env.META_PAGE_ACCESS_TOKEN ||
    process.env.VENTPRIME_SYSTEM_USER_TOKEN ||
    ""
  );
}

export interface DownloadAttachmentOptions {
  /** Size cap in bytes (default: audioMaxBytes(), the historical behavior). */
  maxBytes?: number;
  /** MIME fallback when the CDN sends no Content-Type (default "audio/mp4"). */
  defaultMimeType?: string;
  /** Label for size errors, e.g. "image" (default "audio"). */
  kindLabel?: string;
}

// Messenger attachment URLs are pre-signed Meta CDN links; some require the
// page token. Try plain first, then with the token header/query.
export async function downloadAttachment(
  url: string,
  opts: DownloadAttachmentOptions = {},
): Promise<DownloadedAudio> {
  const max = opts.maxBytes ?? audioMaxBytes();
  const kind = opts.kindLabel ?? "audio";
  const attempts: Array<{ url: string; headers: Record<string, string> }> = [
    { url, headers: {} },
  ];
  const token = getPageToken();
  if (token) {
    attempts.push({ url, headers: { Authorization: `Bearer ${token}` } });
    const sep = url.includes("?") ? "&" : "?";
    attempts.push({
      url: `${url}${sep}access_token=${encodeURIComponent(token)}`,
      headers: {},
    });
  }

  let lastErr: unknown = null;
  for (const attempt of attempts) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs());
      let res: Response;
      try {
        res = await fetch(attempt.url, {
          headers: attempt.headers,
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
      if (!res.ok) {
        lastErr = new Error(`attachment download failed (${res.status})`);
        continue;
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > max) {
        throw new Error(`${kind} too large (${buf.length} bytes > ${max})`);
      }
      if (buf.length === 0)
        throw new Error(`${kind} download returned 0 bytes`);
      const mimeType =
        res.headers.get("content-type")?.split(";")[0].trim() ||
        opts.defaultMimeType ||
        "audio/mp4";
      return { bytes: buf, mimeType };
    } catch (err) {
      lastErr = err;
      // Size/empty errors are definitive; only retry on transport/HTTP issues.
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("too large") || msg.includes("0 bytes")) throw err;
    }
  }
  throw lastErr instanceof Error
    ? lastErr
    : new Error(`attachment download failed: ${String(lastErr)}`);
}

export function extForMime(mimeType: string): string {
  switch (mimeType.toLowerCase()) {
    case "audio/mpeg":
    case "audio/mp3":
      return "mp3";
    case "audio/wav":
    case "audio/x-wav":
    case "audio/wave":
      return "wav";
    case "audio/ogg":
      return "ogg";
    case "audio/webm":
      return "webm";
    case "audio/aac":
      return "aac";
    case "audio/flac":
      return "flac";
    case "audio/mp4":
    case "audio/x-m4a":
    case "audio/m4a":
      return "m4a";
    default:
      return "m4a";
  }
}

async function requestTranscription(
  bytes: Buffer,
  mimeType: string,
): Promise<TranscriptionResult> {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) throw new Error("OPENROUTER_API_KEY is not set");

  const model = getModel();
  const ext = extForMime(mimeType);
  const form = new FormData();
  form.append("model", model);
  form.append(
    "file",
    new Blob([new Uint8Array(bytes)], { type: mimeType }),
    `voice.${ext}`,
  );

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs());
  console.log("[Transcription] request", {
    model,
    bytes: bytes.length,
    mimeType,
  });
  try {
    const res = await fetch(STT_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        ...openRouterAttributionHeaders(),
      },
      body: form,
      signal: controller.signal,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(
        `OpenRouter transcription failed (${res.status}): ${body.slice(0, 500)}`,
      );
    }
    const json = (await res.json()) as {
      text?: string;
      language?: string;
      duration?: number;
      usage?: { seconds?: number; cost?: number };
    };
    const text = (json.text ?? "").trim();
    console.log("[Transcription] ok", {
      model,
      textLen: text.length,
      durationSeconds: json.duration ?? json.usage?.seconds ?? null,
      cost: json.usage?.cost ?? null,
    });
    return {
      text,
      model,
      language: json.language ?? null,
      durationSeconds: json.duration ?? json.usage?.seconds ?? null,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function transcribeAudio(
  bytes: Buffer,
  mimeType: string,
): Promise<TranscriptionResult> {
  try {
    return await requestTranscription(bytes, mimeType);
  } catch (firstErr) {
    console.error("[Transcription] request failed, retrying once:", {
      ...errInfo(firstErr),
    });
    return await requestTranscription(bytes, mimeType);
  }
}
