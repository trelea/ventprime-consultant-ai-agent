import type {
  DecisionsErrorBody,
  DecisionsRequest,
  DecisionsResponse,
} from "./types.js";

const DECISIONS_URL =
  process.env.OPENROUTER_DECISIONS_URL ||
  "https://openrouter.ai/api/alpha/decisions";
const DEFAULT_MODEL = process.env.DECISIONS_MODEL || "typesafe/jev-1.14";
const DECISIONS_TIMEOUT_MS = Number(process.env.DECISIONS_TIMEOUT_MS) || 30_000;

export interface SubmitDecisionsOptions {
  apiKey?: string;
  timeoutMs?: number;
  /** Override model for this call (defaults to DECISIONS_MODEL / typesafe/jev-1.14). */
  model?: string;
  /** Include OpenRouter attribution headers when available. */
  referer?: string;
  title?: string;
}

export function getDefaultDecisionsModel(): string {
  return DEFAULT_MODEL;
}

function formatError(status: number, bodyText: string): string {
  let detail = bodyText;
  try {
    const parsed = JSON.parse(bodyText) as DecisionsErrorBody;
    detail =
      parsed.error?.message || parsed.message || bodyText || `HTTP ${status}`;
  } catch {
    // keep raw body
  }
  return `OpenRouter decisions failed (${status}): ${detail}`;
}

async function requestOnce(
  req: DecisionsRequest,
  opts: SubmitDecisionsOptions,
): Promise<DecisionsResponse> {
  const apiKey = opts.apiKey || process.env.OPENROUTER_API_KEY;
  if (!apiKey) throw new Error("OPENROUTER_API_KEY is not set");

  const controller = new AbortController();
  const timeoutMs = opts.timeoutMs ?? DECISIONS_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    };
    if (opts.referer) headers["HTTP-Referer"] = opts.referer;
    if (opts.title) headers["X-Title"] = opts.title;

    const body: DecisionsRequest = {
      ...req,
      model: opts.model || req.model || DEFAULT_MODEL,
    };

    const res = await fetch(DECISIONS_URL, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    const text = await res.text();
    if (!res.ok) {
      throw new Error(formatError(res.status, text));
    }

    const json = JSON.parse(text) as DecisionsResponse;
    if (!json || typeof json !== "object" || !json.answers || !json.model) {
      throw new Error("OpenRouter decisions returned invalid response shape");
    }
    return json;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Submit a Decisions API request. Retries once on transient/network failure.
 * Callers should still fail closed on refusal/missing/wrong answer type.
 */
export async function submitDecisions(
  req: DecisionsRequest,
  opts: SubmitDecisionsOptions = {},
): Promise<DecisionsResponse> {
  try {
    return await requestOnce(req, opts);
  } catch (firstErr) {
    console.error("[Decisions] request failed, retrying once:", firstErr);
    return await requestOnce(req, opts);
  }
}
