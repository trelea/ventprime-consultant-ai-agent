import { openRouterAttributionHeaders } from "./openrouter.js";

const CHAT_URL = "https://openrouter.ai/api/v1/chat/completions";
function getModel(): string {
  return process.env.CHAT_MODEL || "openai/gpt-4o-mini";
}
// 90s: at 45s a slow-but-healthy provider call was aborted and the whole
// prompt re-sent on retry (observed live); env override still wins.
const CHAT_TIMEOUT_MS = Number(process.env.CHAT_TIMEOUT_MS) || 90_000;

export interface ContentBlock {
  type: "text";
  text: string;
  cache_control?: { type: "ephemeral" };
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string | ContentBlock[];
}

export interface ChatCompletionOptions {
  temperature?: number;
  top_p?: number;
  max_tokens?: number;
  reasoning?: { effort: string } | null;
}

async function requestCompletion(
  messages: ChatMessage[],
  opts?: ChatCompletionOptions,
): Promise<string> {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) throw new Error("OPENROUTER_API_KEY is not set");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CHAT_TIMEOUT_MS);
  console.log("[Chat] request", {
    model: getModel(),
    messages: messages.length,
    opts: opts ?? null,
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
        model: getModel(),
        messages,
        temperature: opts?.temperature ?? 0.3,
        top_p: opts?.top_p ?? 0.9,
        max_tokens:
          opts?.max_tokens ?? (Number(process.env.CHAT_MAX_TOKENS) || 1024),
        ...(opts?.reasoning === null
          ? {}
          : { reasoning: opts?.reasoning ?? { effort: "high" } }),
      }),
      signal: controller.signal,
    });

    if (!res.ok) {
      const body = await res.text();
      throw new Error(`OpenRouter chat failed (${res.status}): ${body}`);
    }

    const json = (await res.json()) as {
      choices?: { message?: { content?: string } }[];
      usage?: Record<string, unknown>;
    };
    const content = json.choices?.[0]?.message?.content?.trim() ?? "";
    // Token/caching observability (Phase 0 for prompt optimization): prompt
    // tokens and any provider-reported cached-token counts per call.
    if (json.usage) {
      const u = json.usage;
      const details = (u.prompt_tokens_details ?? {}) as Record<
        string,
        unknown
      >;
      console.log(
        "[Chat] usage",
        JSON.stringify({
          model: getModel(),
          prompt_tokens: u.prompt_tokens ?? null,
          completion_tokens: u.completion_tokens ?? null,
          total_tokens: u.total_tokens ?? null,
          cached_tokens: u.cached_tokens ?? details.cached_tokens ?? null,
          reasoning_tokens:
            (u.completion_tokens_details as Record<string, unknown> | undefined)
              ?.reasoning_tokens ?? null,
        }),
      );
    }
    console.log("[Chat] completion ok", {
      model: getModel(),
      contentLen: content.length,
      content: content.slice(0, 300),
    });
    return content;
  } finally {
    clearTimeout(timer);
  }
}

export async function chatComplete(
  messages: ChatMessage[],
  opts?: ChatCompletionOptions,
): Promise<string> {
  try {
    return await requestCompletion(messages, opts);
  } catch (firstErr) {
    // One retry (covers timeout / transient network or provider errors).
    console.error("[Chat] request failed, retrying once:", firstErr);
    return await requestCompletion(messages, opts);
  }
}
