import { chatComplete, type ChatMessage } from "./chat.js";
import {
  asksAboutWindowType,
  regenerateWithoutWindowTypeQuestion,
  introducesUnpromptedKitchenHood,
  regenerateWithoutUnpromptedKitchenHood,
  normalizeDashes,
} from "./prompts.js";

export type CommentReplyLang = "ro" | "ru" | "en";

export interface CommentReplyOpts {
  lang: CommentReplyLang | string;
  postText?: string;
  media?: { type: string; url: string; title?: string; description?: string }[];
  commentText?: string;
  commenterName?: string | null;
}

export interface PublicReplyOpts extends CommentReplyOpts {}

function langName(lang: string): string {
  return lang === "ru" ? "Russian" : lang === "en" ? "English" : "Romanian";
}

function normalizeLang(lang: unknown): "ro" | "ru" | "en" {
  const l = String(lang || "ro").toLowerCase();
  if (l === "ru" || l === "en" || l === "ro") return l as "ro" | "ru" | "en";
  return "ro";
}

function normalizeOpts(input: unknown): CommentReplyOpts {
  if (typeof input === "string") {
    return { lang: input };
  }
  const o = (input && typeof input === "object" ? input : {}) as Record<
    string,
    any
  >;
  return {
    lang: o.lang ?? "ro",
    postText: o.postText,
    media: o.media,
    commentText: o.commentText,
    commenterName: o.commenterName,
  };
}

function mediaLines(media: CommentReplyOpts["media"]): string {
  return (media || [])
    .slice(0, 4)
    .map((m, i) => {
      const parts = [`${i + 1}. ${m.type}`];
      if (m.title) parts.push(`title: ${m.title}`);
      if (m.description) parts.push(`desc: ${m.description}`);
      parts.push(`url: ${m.url}`);
      return parts.join(" | ");
    })
    .join("\n");
}

export async function generateCommentReply(
  opts: CommentReplyOpts,
): Promise<string> {
  const { lang, postText, media, commentText, commenterName } = opts;
  const l = normalizeLang(lang);

  const langN = langName(l);

  const system = `You are a calm, senior VentPrime consultant. A potential customer commented on one of our Facebook posts. You will send them a PRIVATE message (Messenger) as a short, intriguing intro.

Rules:
- Reply ONLY in ${langN}. Whole message in one language.
- Be VERY short: ONE short sentence only. No lists, no long explanations.
- Warm, human, direct, specific, confident. Like a real consultant. Not pushy, not salesy, not robotic.
- Greet them by name if known.
- Be positive: confirm the product is effective (fresh air, humidity/condensation control) — never sound doubtful or hedging.
- Be transparent about price upfront: standard price starts from 1500 lei/valve (about 3000 lei/room).
- Include ONE simple follow-up question for an exact quote in the same sentence, about the rooms: in how many rooms there are humidity/condensation/mold problems and in which rooms they would like the system installed (e.g. RO: "În câte camere aveți probleme cu umiditatea, condensul sau mucegaiul și în ce camere doriți să instalați sistemul de ventilație?"). NEVER ask about the type/material of the customer's windows (PVC/wood/aluminium) — window type does not affect installation of our wall-mounted valves.
- If more details are needed, frame it as giving an exact quote, not as uncertainty.
- Do NOT invite them to chat (they are already in private chat).
- Do NOT reveal you are AI/bot. Speak as VentPrime ("we").
- Do NOT promise a call/callback unless they asked.
- Never invent facts not in the provided context.

Output only the message text, nothing else.`;

  const userContent = `<post_context>
Text: ${postText || "(no text)"}
Media:
${mediaLines(media) || "(none)"}
</post_context>

<commenter>
Name: ${commenterName || "unknown"}
Comment: ${commentText || "(no text)"}
</commenter>

Write the short private intro message now.`;

  const messages: ChatMessage[] = [
    { role: "system", content: system },
    { role: "user", content: userContent },
  ];

  let reply = await chatComplete(messages);
  if (asksAboutWindowType(reply)) {
    reply = await regenerateWithoutWindowTypeQuestion(messages, reply);
  }
  const hoodUserTextCR = `${postText || ""} ${commentText || ""}`;
  if (introducesUnpromptedKitchenHood(reply, hoodUserTextCR)) {
    reply = await regenerateWithoutUnpromptedKitchenHood(messages, reply, l);
  }
  // trim and cap length
  let out = normalizeDashes((reply || "").trim());
  if (out.length > 400) out = out.slice(0, 397).trim() + "...";
  console.log("[CommentReply] generateCommentReply", { lang: l, text: out });
  return out;
}

export async function generatePublicReply(input: unknown): Promise<string> {
  const opts = normalizeOpts(input);
  const l = normalizeLang(opts.lang);
  const langN = langName(l);

  const seed = Math.floor(Math.random() * 1_000_000);

  const system = `You are a VentPrime consultant. Someone commented on our Facebook post and we already sent them a private message with details. Write a VERY short public reply that will be posted as a comment under their comment.

Rules:
- Reply ONLY in ${langN}. Whole reply in one language.
- VERY short: 3-8 words maximum. A simple, human, casual reply. One short phrase only.
- Vary the wording every time; do not reuse a fixed phrase. Sound natural and human.
- Tell them you sent a private message with details and to check it.
- You may include one relevant emoji.
- Do NOT mention prices, AI, or that you are a bot. Speak as VentPrime ("we").
- Output only the reply text, nothing else.`;

  const userContent = `<context>
Post: ${opts.postText || "(no text)"}
Commenter: ${opts.commenterName || "unknown"}
Comment: ${opts.commentText || "(no text)"}
Variation seed: ${seed}
</context>

Write the very short public reply now.`;

  const messages: ChatMessage[] = [
    { role: "system", content: system },
    { role: "user", content: userContent },
  ];

  try {
    const reply = await chatComplete(messages, {
      temperature: 0.9,
      top_p: 0.95,
      max_tokens: 60,
    });
    let out = normalizeDashes((reply || "").trim());
    // strip surrounding quotes if any
    out = out.replace(/^["'«»]+|["'«»]+$/g, "").trim();
    if (!out) throw new Error("empty public reply");
    if (out.length > 80) out = out.slice(0, 77).trim() + "...";
    console.log("[CommentReply] generatePublicReply", { lang: l, text: out });
    return out;
  } catch (e) {
    console.error("[CommentReply] generatePublicReply failed", e);
    return "";
  }
}

// Backward-compatible aliases / flexible entry points.
export async function publicReplyPrompt(input: unknown): Promise<string> {
  return generatePublicReply(input);
}

export const generatePublicCommentReply = generatePublicReply;
export const generateShortPublicReply = generatePublicReply;
export const generatePublicReplyText = generatePublicReply;
export const generatePublicComment = generatePublicReply;
