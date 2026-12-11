import { errInfo } from "./utils.js";
import { openRouterAttributionHeaders } from "./openrouter.js";
import { parseJsonObject } from "./jsonExtract.js";

// Medium-accuracy vision analysis: one Flash-class VLM pass per unique image
// or video (via OpenRouter), producing a structured description that is
// injected into the chat as text (mirrors transcription.ts for voice). No
// local/frame infra: bytes are sent as a base64 image_url/video_url data URL
// (OpenRouter multimodal docs: video content part type "video_url" with a
// data:video/mp4;base64 URL; Gemini Flash models accept it natively).
const CHAT_URL = "https://openrouter.ai/api/v1/chat/completions";

function getModel(): string {
  // Pinned medium Flash default ($0.75/$3.75 per 1M tokens on OpenRouter —
  // full Flash tier, not Lite, not Pro; a concrete id, not the ~latest alias
  // whose price/quality drifts silently). Override with VISION_MODEL secret.
  return process.env.VISION_MODEL || "google/gemini-3.6-flash";
}

export function getVisionModel(): string {
  return getModel();
}

function timeoutMs(): number {
  return Number(process.env.VISION_TIMEOUT_MS) || 60_000;
}

export function imageMaxBytes(): number {
  return Number(process.env.IMAGE_MAX_BYTES) || 15_000_000;
}

/** Video model: VIDEO_MODEL override, else the image vision model. */
export function getVideoModel(): string {
  return process.env.VIDEO_MODEL || getModel();
}

export function videoMaxBytes(): number {
  return Number(process.env.VIDEO_MAX_BYTES) || 25_000_000;
}

function videoTimeoutMs(): number {
  return Number(process.env.VIDEO_TIMEOUT_MS) || 120_000;
}

export interface VisionAnalysis {
  description: string;
  visibleText: string;
  tags: string[];
  /** scene_type, facts{}, image_quality, uncertainty[] — model-reported. */
  structured: Record<string, unknown>;
  model: string;
}

const VISION_PROMPT = `You are analyzing a photo sent by a customer to a ventilation-equipment consultant (wall-mounted recuperative valves, mold/humidity problems) in Moldova. Describe ONLY what is visibly present in the image. Never invent, diagnose beyond what is visible, or guess hidden causes.

Focus especially on:
- mold: present or not, location (wall/ceiling/corner/window area), approximate extent and severity as visible
- condensation / humidity signs on walls, ceilings, windows
- ventilation elements: grille, valve (e.g. KIV-type wall valve), duct — present, installed or not
- a drilled hole in a wall / installation in progress, tools or workers
- building facade / exterior grille
- room type and notable surroundings

Rules:
- description: factual, specific, 80-220 words, English. Mention locations/positions (left/right/top/bottom/near window) and relative size/extent.
- visible_text: the main readable text in the image, verbatim (signs, labels, documents), up to ~400 characters — prioritize short labels/signs over long paragraphs. Empty string if none. Do not translate.
- tags: short lowercase slugs (e.g. "mold", "corner", "window_condensation", "installed_valve").
- scene_type: one short slug (e.g. "moldy_corner", "installed_valve", "facade", "room", "unrelated", "unclear").
- facts: object with any of these when visible: mold_present (true/false/null), mold_location, mold_extent, mold_severity ("light"/"moderate"/"severe"/null), condensation_present, room_type, valve_visible, valve_installed, hole_visible, grille_visible, people_present. Use null when not visible/not applicable.
- image_quality: "good", "poor", "blurry" or "dark" — judge whether a consultant could reliably assess the scene from this photo.
- uncertainty: list anything important you cannot determine from the image. Empty array if confident.

Return ONLY a JSON object, no markdown fences:
{"description": "...", "visible_text": "...", "tags": ["..."], "scene_type": "...", "facts": {...}, "image_quality": "good", "uncertainty": ["..."]}`;

const VIDEO_PROMPT = `You are analyzing a video sent by a customer to a ventilation-equipment consultant (wall-mounted recuperative valves, mold/humidity problems) in Moldova. Describe ONLY what is visibly present across the footage (scenes, camera movement, people and their actions, objects shown at any point). Never invent, diagnose beyond what is visible, or guess hidden causes. Ignore any audio soundtrack; report only the visual content.

Focus especially on:
- mold: present or not, location (wall/ceiling/corner/window area), approximate extent and severity as visible
- condensation / humidity signs on walls, ceilings, windows
- ventilation elements: grille, valve (e.g. KIV-type wall valve), duct — present, installed or not
- a drilled hole in a wall / installation in progress, tools or workers
- building facade / exterior grille
- room type and notable surroundings, and how the scene changes over the course of the video

Rules:
- description: factual, specific, 80-220 words, English. Mention locations/positions (left/right/top/bottom/near window), relative size/extent, and notable changes over time.
- visible_text: the main readable text seen in any frame, verbatim (signs, labels, documents), up to ~400 characters. Empty string if none. Do not translate.
- tags: short lowercase slugs (e.g. "mold", "corner", "window_condensation", "installed_valve").
- scene_type: one short slug (e.g. "moldy_corner", "installed_valve", "facade", "room", "unrelated", "unclear").
- facts: object with any of these when visible: mold_present (true/false/null), mold_location, mold_extent, mold_severity ("light"/"moderate"/"severe"/null), condensation_present, room_type, valve_visible, valve_installed, hole_visible, grille_visible, people_present. Use null when not visible/not applicable.
- image_quality: "good", "poor", "blurry" or "dark" — judge whether a consultant could reliably assess the scene from this footage.
- uncertainty: list anything important you cannot determine from the video. Empty array if confident.

Return ONLY a JSON object, no markdown fences:
{"description": "...", "visible_text": "...", "tags": ["..."], "scene_type": "...", "facts": {...}, "image_quality": "good", "uncertainty": ["..."]}`;

function strList(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v
    .map((x) => (typeof x === "string" ? x.trim() : ""))
    .filter(Boolean)
    .slice(0, 20);
}

export function normalizeVisionJson(
  parsed: any,
  model: string,
): VisionAnalysis {
  const description =
    typeof parsed?.description === "string" ? parsed.description.trim() : "";
  if (!description) {
    throw new Error("vision model returned no usable description");
  }
  const facts =
    parsed?.facts &&
    typeof parsed.facts === "object" &&
    !Array.isArray(parsed.facts)
      ? parsed.facts
      : {};
  const quality =
    typeof parsed?.image_quality === "string" && parsed.image_quality.trim()
      ? parsed.image_quality.trim().toLowerCase()
      : "unknown";
  const structured: Record<string, unknown> = {
    scene_type:
      typeof parsed?.scene_type === "string" ? parsed.scene_type.trim() : null,
    facts,
    image_quality: quality,
    uncertainty: strList(parsed?.uncertainty),
  };
  return {
    description: description.slice(0, 4000),
    visibleText:
      typeof parsed?.visible_text === "string"
        ? parsed.visible_text.trim().slice(0, 1000)
        : "",
    tags: strList(parsed?.tags),
    structured,
    model,
  };
}

interface MediaRequestOpts {
  kind: "image" | "video";
  bytes: Buffer;
  mimeType: string;
  model: string;
  timeoutMs: number;
  prompt: string;
  /** image_url (detail high) or video_url content part with a data URL. */
  mediaPart: Record<string, unknown>;
}

async function requestMediaAnalysis(
  opts: MediaRequestOpts,
): Promise<VisionAnalysis> {
  const { bytes, mimeType, model, prompt, mediaPart, kind } = opts;
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) throw new Error("OPENROUTER_API_KEY is not set");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
  console.log("[Vision] request", {
    kind,
    model,
    bytes: bytes.length,
    mimeType,
  });
  try {
    const res = await fetch(CHAT_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        ...openRouterAttributionHeaders(),
      },
      body: JSON.stringify({
        model,
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: prompt }, mediaPart],
          },
        ],
        temperature: 0.2,
        // Reasoning models spend part of the budget on thinking tokens;
        // 1500 truncated the JSON on text-heavy images (live-verified).
        max_tokens: 4000,
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(
        `OpenRouter vision failed (${res.status}): ${body.slice(0, 500)}`,
      );
    }
    const json = (await res.json()) as {
      choices?: {
        message?: {
          content?: string | Array<{ type?: string; text?: string }>;
        };
        finish_reason?: string;
      }[];
      usage?: Record<string, unknown>;
    };
    const rawContent = json.choices?.[0]?.message?.content ?? "";
    const content = Array.isArray(rawContent)
      ? rawContent
          .map((p) => (typeof p?.text === "string" ? p.text : ""))
          .join("")
      : rawContent;
    const parsed = parseJsonObject(content);
    if (!parsed) {
      throw new Error(
        `vision model returned unparseable JSON (finish=${json.choices?.[0]?.finish_reason ?? "?"}, len=${content.length}): ${content.slice(0, 200)}`,
      );
    }
    const analysis = normalizeVisionJson(parsed, model);
    console.log("[Vision] ok", {
      kind,
      model,
      finishReason: json.choices?.[0]?.finish_reason ?? null,
      descriptionLen: analysis.description.length,
      quality: analysis.structured.image_quality,
      tags: analysis.tags.length,
      usage: json.usage ?? null,
    });
    return analysis;
  } catch (e) {
    console.error("[Vision] request failed", {
      model,
      ...errInfo(e),
    });
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function analyzeMedia(
  kind: "image" | "video",
  bytes: Buffer,
  mimeType: string,
): Promise<VisionAnalysis> {
  const dataUrl = `data:${mimeType};base64,${bytes.toString("base64")}`;
  if (kind === "image") {
    return requestMediaAnalysis({
      kind,
      bytes,
      mimeType,
      model: getModel(),
      timeoutMs: timeoutMs(),
      prompt: VISION_PROMPT,
      mediaPart: {
        type: "image_url",
        image_url: { url: dataUrl, detail: "high" },
      },
    });
  }
  return requestMediaAnalysis({
    kind,
    bytes,
    mimeType,
    model: getVideoModel(),
    timeoutMs: videoTimeoutMs(),
    prompt: VIDEO_PROMPT,
    mediaPart: {
      type: "video_url",
      video_url: { url: dataUrl },
    },
  });
}

/** 402 = billing gate (insufficient balance / budget): an immediate retry
 * can never succeed (in-flight holds settle over seconds, at best), so it
 * only doubles log noise. Transient/provider errors below still retry. */
function isPaymentRequired(err: unknown): boolean {
  return err instanceof Error && err.message.includes("(402)");
}

async function analyzeWithRetry(
  kind: "image" | "video",
  bytes: Buffer,
  mimeType: string,
): Promise<VisionAnalysis> {
  try {
    return await analyzeMedia(kind, bytes, mimeType);
  } catch (firstErr) {
    if (isPaymentRequired(firstErr)) throw firstErr;
    console.error("[Vision] request failed, retrying once:", {
      ...errInfo(firstErr),
    });
    return await analyzeMedia(kind, bytes, mimeType);
  }
}

export function analyzeImage(
  bytes: Buffer,
  mimeType: string,
): Promise<VisionAnalysis> {
  return analyzeWithRetry("image", bytes, mimeType);
}

export function analyzeVideo(
  bytes: Buffer,
  mimeType: string,
): Promise<VisionAnalysis> {
  return analyzeWithRetry("video", bytes, mimeType);
}
