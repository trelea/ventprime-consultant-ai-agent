const CHAT_URL = "https://openrouter.ai/api/v1/chat/completions";
function getModel(): string {
  return process.env.CHAT_MODEL || "openai/gpt-4o-mini";
}
const CHAT_TIMEOUT_MS = Number(process.env.CHAT_TIMEOUT_MS) || 45_000;

export interface ContentBlock {
  type: "text";
  text: string;
  cache_control?: { type: "ephemeral" };
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string | ContentBlock[];
}

async function requestCompletion(messages: ChatMessage[]): Promise<string> {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) throw new Error("OPENROUTER_API_KEY is not set");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CHAT_TIMEOUT_MS);
  try {
    const res = await fetch(CHAT_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: getModel(),
        messages,
        temperature: 0.3,
        top_p: 0.9,
        max_tokens: Number(process.env.CHAT_MAX_TOKENS) || 1024,
        reasoning: { effort: "high" },
      }),
      signal: controller.signal,
    });

    if (!res.ok) {
      const body = await res.text();
      throw new Error(`OpenRouter chat failed (${res.status}): ${body}`);
    }

    const json = (await res.json()) as {
      choices?: { message?: { content?: string } }[];
    };
    return json.choices?.[0]?.message?.content?.trim() ?? "";
  } finally {
    clearTimeout(timer);
  }
}

export async function chatComplete(messages: ChatMessage[]): Promise<string> {
  try {
    return await requestCompletion(messages);
  } catch (firstErr) {
    // One retry (covers timeout / transient network or provider errors).
    console.error("[Chat] request failed, retrying once:", firstErr);
    return await requestCompletion(messages);
  }
}
