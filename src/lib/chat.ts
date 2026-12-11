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

interface CompletionResult {
  content: string;
  // True when the model returned no visible content because it hit the
  // completion-token cap while still reasoning: either reasoning consumed
  // the whole budget, or generation was cut at the cap (finish_reason
  // "length") with reasoning involved. Observed live twice:
  //  - qwen reasoning=high, CHAT_MAX_TOKENS=1000: 1000/1000 reasoning,
  //    contentLen 0 on a heavy multi-photo turn.
  //  - deepseek-v4.1-flash (thinking always on, reasoning:null ignored):
  //    781 reasoning tokens, finish_reason "length", empty/truncated.
  // In both cases the caller replaced the empty reply with its fallback.
  reasoningBudgetExhausted: boolean;
}

async function requestCompletion(
  messages: ChatMessage[],
  opts?: ChatCompletionOptions,
): Promise<CompletionResult> {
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
      choices?: { message?: { content?: string }; finish_reason?: string }[];
      usage?: Record<string, unknown>;
    };
    const content = json.choices?.[0]?.message?.content?.trim() ?? "";
    const finishReason = json.choices?.[0]?.finish_reason ?? null;
    // Token/caching observability (Phase 0 for prompt optimization): prompt
    // tokens and any provider-reported cached-token counts per call.
    let reasoningTokens = 0;
    let completionTokens = 0;
    if (json.usage) {
      const u = json.usage;
      const details = (u.prompt_tokens_details ?? {}) as Record<
        string,
        unknown
      >;
      completionTokens = Number(u.completion_tokens ?? 0);
      reasoningTokens = Number(
        ((u.completion_tokens_details as Record<string, unknown> | undefined)
          ?.reasoning_tokens ??
          u.reasoning_tokens ??
          0) as number,
      );
      console.log(
        "[Chat] usage",
        JSON.stringify({
          model: getModel(),
          finish_reason: finishReason,
          prompt_tokens: u.prompt_tokens ?? null,
          completion_tokens: u.completion_tokens ?? null,
          total_tokens: u.total_tokens ?? null,
          cached_tokens: u.cached_tokens ?? details.cached_tokens ?? null,
          reasoning_tokens: reasoningTokens || null,
        }),
      );
    }
    console.log("[Chat] completion ok", {
      model: getModel(),
      finishReason,
      contentLen: content.length,
      content: content.slice(0, 300),
    });
    return {
      content,
      reasoningBudgetExhausted:
        !content &&
        reasoningTokens > 0 &&
        (reasoningTokens >= completionTokens || finishReason === "length"),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function chatComplete(
  messages: ChatMessage[],
  opts?: ChatCompletionOptions,
): Promise<string> {
  let first: CompletionResult;
  try {
    first = await requestCompletion(messages, opts);
  } catch (firstErr) {
    // One retry (covers timeout / transient network or provider errors).
    console.error("[Chat] request failed, retrying once:", firstErr);
    return (await requestCompletion(messages, opts)).content;
  }
  if (first.content || !first.reasoningBudgetExhausted) {
    return first.content;
  }
  // The model burned its whole completion budget on reasoning and returned
  // nothing visible. Omitting `reasoning` only helps models whose default
  // disables/reduces it (qwen); always-thinking models (DeepSeek) ignore it
  // and burn the same budget again. So escalate the budget itself: retries
  // get 4x then 8x the caller's effective budget (capped at 8000), relative
  // scaling keeps small decision calls (max_tokens=40 -> 160/320) cheap.
  // The cap is a ceiling, not a target — models stop naturally when done,
  // so normal turns are unaffected (this path only runs after an empty
  // first reply). If every attempt still comes back empty, return "" and
  // let the caller apply its own fallback.
  const baseBudget = Math.max(
    1,
    opts?.max_tokens ?? (Number(process.env.CHAT_MAX_TOKENS) || 1024),
  );
  const budgets = [
    ...new Set([baseBudget * 4, baseBudget * 8].map((b) => Math.min(b, 8000))),
  ];
  let anyReturned = false;
  let lastError: unknown = null;
  for (let i = 0; i < budgets.length; i++) {
    const budget = budgets[i];
    console.error(
      "[Chat] empty content (reasoning budget exhausted), retrying without reasoning",
      {
        model: getModel(),
        attempt: i + 1,
        baseMaxTokens: baseBudget,
        maxTokens: budget,
      },
    );
    try {
      const retry = await requestCompletion(messages, {
        ...(opts ?? {}),
        reasoning: null,
        max_tokens: budget,
      });
      anyReturned = true;
      if (retry.content || !retry.reasoningBudgetExhausted) {
        return retry.content;
      }
    } catch (e) {
      lastError = e;
      console.error("[Chat] escalation retry failed", {
        attempt: i + 1,
        maxTokens: budget,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }
  if (!anyReturned && lastError) throw lastError;
  return "";
}
