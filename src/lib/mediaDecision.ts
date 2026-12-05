import { chatComplete, type ChatMessage } from "./chat.js";

export interface MediaDecisionInput {
  language: string;
  userText: string;
  assistantReply: string;
  recentMessages: Array<{ role: "user" | "assistant"; content: string }>;
  candidates: Array<{
    group_id: number;
    slug: string;
    title: string;
    description: string;
    score: number;
    assets: Array<{ id: number; media_type: "image" | "video"; language: string | null }>;
  }>;
  alreadySent: Array<{ title: string; reason: string | null }>;
}

export interface MediaDecision {
  send_media: boolean;
  group_ids: number[];
  max_assets: number;
  reason: string;
  user_caption: string;
}

function extractJson(text: string): any | null {
  const cleaned = text
    .replace(/```json\s*/gi, "")
    .replace(/```\s*/g, "")
    .trim();
  const m = cleaned.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    return JSON.parse(m[0]);
  } catch {
    // try to salvage truncated/simple cases by trimming trailing commas
    try {
      const fixed = m[0].replace(/,\s*([}\]])/g, "$1");
      return JSON.parse(fixed);
    } catch {
      return null;
    }
  }
}

function normalizeDecision(parsed: any, input: MediaDecisionInput): MediaDecision | null {
  if (!parsed || typeof parsed !== "object") return null;
  const allowed = new Set(input.candidates.map((c) => c.group_id));
  const groupIds = Array.isArray(parsed.group_ids)
    ? parsed.group_ids.map((x: any) => Number(x)).filter((x: number) => allowed.has(x)).slice(0, 2)
    : [];
  const maxAssetsRaw = Number(parsed.max_assets);
  const maxAssets = maxAssetsRaw === 1 ? 1 : maxAssetsRaw === 2 ? 2 : groupIds.length > 0 ? 1 : 0;
  const send = Boolean(parsed.send_media) && groupIds.length > 0 && maxAssets > 0;
  return {
    send_media: send,
    group_ids: send ? groupIds : [],
    max_assets: send ? maxAssets : 0,
    reason: typeof parsed.reason === "string" ? parsed.reason.slice(0, 160) : "llm_decision",
    user_caption: send && typeof parsed.user_caption === "string" ? parsed.user_caption.trim().slice(0, 160) : "",
  };
}

export async function decideMediaSend(input: MediaDecisionInput): Promise<MediaDecision> {
  if (input.candidates.length === 0) {
    return { send_media: false, group_ids: [], max_assets: 0, reason: "no_candidates", user_caption: "" };
  }

  const system = `You are the media-decision brain for a VentPrime Messenger consultant.
Decide if example photo/video should be attached now. Return ONLY valid JSON.
JSON shape:
{"send_media":boolean,"group_ids":[number],"max_assets":0|1|2,"reason":"short","user_caption":"short natural caption in user's language or empty"}

You must decide based on:
- user intention (what they asked for now)
- user sentiment/emotion (worried, frustrated, skeptical, curious, neutral, rushed)
- conversation path/stage (greeting, discovery, problem explained, proof requested, pricing, booking, follow-up)
- whether a visual example would genuinely help this exact moment
- what was already sent (do not repeat unless user explicitly asks)

Rules:
- Use only group_ids from candidates.
- Max 2 assets total.
- Prefer sending when user clearly asks to see photos/examples/how something looks/price kit/installation/mold result and a relevant candidate exists.
- Do not send when it would feel random, pushy, or off-topic.
- If you send, user_caption should be a short natural line in the same language as the user describing what is being sent.
- If you do not send, user_caption must be empty string.
- No markdown, no extra text, JSON only.`;

  const user = {
    language: input.language,
    userText: input.userText.slice(0, 800),
    assistantReply: input.assistantReply.slice(0, 800),
    recentMessages: input.recentMessages.slice(-8),
    alreadySent: input.alreadySent.slice(-5),
    candidates: input.candidates.map((c) => ({
      group_id: c.group_id,
      slug: c.slug,
      title: c.title,
      description: c.description.slice(0, 280),
      score: Number(c.score.toFixed(3)),
      assets: c.assets.map((a) => ({ id: a.id, media_type: a.media_type, language: a.language })),
    })),
  };

  const messages: ChatMessage[] = [
    { role: "system", content: system },
    { role: "user", content: JSON.stringify(user) },
  ];

  try {
    const raw = await chatComplete(messages);
    const parsed = extractJson(raw);
    const normalized = normalizeDecision(parsed, input);
    if (normalized) return normalized;

    console.error("[MediaDecision] invalid_json raw:", raw.slice(0, 500));

    // One retry with stricter instruction.
    const retryMessages: ChatMessage[] = [
      ...messages,
      { role: "assistant", content: raw.slice(0, 1000) },
      { role: "user", content: "Return ONLY valid JSON object. No markdown, no explanation." },
    ];
    const raw2 = await chatComplete(retryMessages);
    const parsed2 = extractJson(raw2);
    const normalized2 = normalizeDecision(parsed2, input);
    if (normalized2) return normalized2;

    console.error("[MediaDecision] invalid_json retry raw:", raw2.slice(0, 500));
    return { send_media: false, group_ids: [], max_assets: 0, reason: "invalid_json", user_caption: "" };
  } catch (err) {
    console.error("media decision failed:", err);
    return { send_media: false, group_ids: [], max_assets: 0, reason: "decision_error", user_caption: "" };
  }
}
