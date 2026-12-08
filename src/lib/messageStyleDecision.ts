import { getChoice, getNoul } from "./decisions/answers.js";
import { submitDecisions } from "./decisions/client.js";
import type {
  ChoiceQuestion,
  DecisionsRequest,
  NoulQuestion,
} from "./decisions/types.js";

export type StyleTone = "calm" | "warm" | "light_playful";
export type StyleEmoji = "👋" | "🙂" | "😊" | "";

export interface StyleDecisionInput {
  language: string;
  userText: string;
  assistantReply: string;
  recentAssistantTexts: string[];
  /** Hard blocks (deterministic) — when true, never emoji/humor. */
  leadCaptureActive: boolean;
  leadSubmitted: boolean;
  lateContactComplaint: boolean;
  hasContactOrPrice: boolean;
}

export interface StyleDecision {
  split_count: 1 | 2;
  split_p: number;
  use_emoji: boolean;
  emoji: StyleEmoji;
  allow_humor: boolean;
  tone: StyleTone;
  reason: string;
}

const NO_STYLE: StyleDecision = {
  split_count: 1,
  split_p: 0,
  use_emoji: false,
  emoji: "",
  allow_humor: false,
  tone: "calm",
  reason: "no_style",
};

const EMOJI_WHITELIST: StyleEmoji[] = ["👋", "🙂", "😊", ""];

function envBool(key: string, fallback: boolean): boolean {
  const v = process.env[key];
  if (v === undefined) return fallback;
  return v === "true" || v === "1";
}
function envNum(key: string, fallback: number): number {
  const n = Number(process.env[key]);
  return Number.isFinite(n) ? n : fallback;
}

export function isStyleDecisionEnabled(): boolean {
  return envBool("STYLE_DECISION_ENABLED", true);
}

export function styleMaxChunks(): number {
  return Math.max(1, Math.min(4, envNum("STYLE_MAX_CHUNKS", 2)));
}

export function styleSplitMinChars(): number {
  return Math.max(120, envNum("STYLE_SPLIT_MIN_CHARS", 320));
}

export function styleEmojiCooldownTurns(): number {
  return Math.max(0, envNum("STYLE_EMOJI_COOLDOWN_TURNS", 2));
}

export function styleHumorCooldownTurns(): number {
  return Math.max(0, envNum("STYLE_HUMOR_COOLDOWN_TURNS", 3));
}

function emojiCooldownActive(recent: string[], turns: number): boolean {
  if (turns <= 0) return false;
  const tail = recent.slice(-turns);
  // any emoji in recent assistant replies within cooldown window
  const emojiRe = /[👋🙂😊]/;
  return tail.some((t) => emojiRe.test(t || ""));
}

function humorCooldownActive(recent: string[], turns: number): boolean {
  // We track humor via a marker we append: a leading "~" is NOT used. Instead we
  // rely on the decision model's allow_humor; cooldown is enforced by caller passing
  // recent texts. Here we just expose the helper; caller decides.
  if (turns <= 0) return false;
  return false;
}

function buildState(input: StyleDecisionInput) {
  return {
    role: "VentPrime Messenger reply style decision",
    language: input.language,
    user_text: (input.userText || "").slice(0, 600),
    assistant_reply: (input.assistantReply || "").slice(0, 1200),
    recent_assistant: (input.recentAssistantTexts || [])
      .slice(-4)
      .map((t) => String(t || "").slice(0, 240)),
    lead_capture_active: input.leadCaptureActive,
    lead_submitted: input.leadSubmitted,
    late_contact_complaint: input.lateContactComplaint,
    has_contact_or_price: input.hasContactOrPrice,
    rules: [
      "Decide whether to add at most ONE emoji, allow light humor, and whether to split into 2 short messages.",
      "Emoji is allowed ONLY for greetings, short acknowledgements, warm confirmations, small talk. Never for prices, contacts, complaints, lead capture, technical steps.",
      "Humor must be very light, Moldovan/Romanian or Russian colloquial, never sarcastic, never at the expense of needed info.",
      "Splitting around an explanatory list is allowed and often desirable (list stays intact as one block). Never split inside a list/contact/price block.",
      "Split into 2 only when the reply is long (>~320 chars) and has a natural break; never split contacts, prices, or the final question.",
      "If lead capture active, complaint, contact/price present, or user asked a serious question: calm tone, no emoji, no humor, no split unless clearly helpful.",
      "Fail safe: when unsure, choose calm, no emoji, no humor, 1 message.",
    ],
  };
}

function buildQuestions(input: StyleDecisionInput) {
  const criteria: Record<string, string> = {
    none: "No emoji.",
    "👋": "Greeting/wave emoji for hello/welcome.",
    "🙂": "Soft smile for warm acknowledgement/confirmation.",
    "😊": "Warm smile for friendly, light tone.",
  };
  return {
    use_emoji: {
      type: "noul",
      instructions:
        "Should the reply include at most one emoji? True only for greetings, short acknowledgements, warm confirmations, small talk. False for prices, contacts, complaints, lead capture, technical steps, or serious questions.",
      criteria: {
        true: "Add one emoji.",
        false: "No emoji.",
      },
    } as NoulQuestion,
    emoji_choice: {
      type: "choice",
      instructions: "Pick the single best emoji (or none).",
      criteria,
    } as ChoiceQuestion,
    allow_humor: {
      type: "noul",
      instructions:
        "Is a very light, polite joke/colloquialism appropriate here? True only in relaxed greetings/small-talk with no serious question. False otherwise.",
      criteria: {
        true: "Light humor allowed.",
        false: "No humor.",
      },
    } as NoulQuestion,
    split_count: {
      type: "noul",
      instructions:
        "Should this reply be split into 2 short messages? True when long (>~320 chars) with a natural break (e.g. explanation then question, or around an explanatory list). False for short replies, contacts, prices, or when a single message reads better.",
      criteria: {
        true: "Split into 2 messages.",
        false: "Keep as 1 message.",
      },
    } as NoulQuestion,
    tone: {
      type: "choice",
      instructions: "Overall tone of the reply.",
      criteria: {
        calm: "Calm, professional.",
        warm: "Warm, friendly.",
        light_playful: "Light and playful (only with humor).",
      },
    } as ChoiceQuestion,
  };
}

export async function decideMessageStyle(
  input: StyleDecisionInput,
): Promise<StyleDecision> {
  if (!isStyleDecisionEnabled()) return { ...NO_STYLE, reason: "disabled" };

  // Hard deterministic blocks.
  if (
    input.leadCaptureActive ||
    input.lateContactComplaint ||
    input.hasContactOrPrice
  ) {
    return { ...NO_STYLE, reason: "hard_block" };
  }
  if (
    emojiCooldownActive(input.recentAssistantTexts, styleEmojiCooldownTurns())
  ) {
    // cooldown: no emoji, but humor/split may still apply
  }

  const req: DecisionsRequest = {
    model: process.env.DECISIONS_MODEL || "typesafe/jev-1.14",
    state: buildState(input),
    questions: buildQuestions(input),
  };

  try {
    const res = await submitDecisions(req, {
      timeoutMs: Number(process.env.STYLE_DECISION_TIMEOUT_MS) || 8000,
    });
    const useAns = getNoul(res.answers, "use_emoji");
    const emojiAns = getChoice(res.answers, "emoji_choice");
    const humorAns = getNoul(res.answers, "allow_humor");
    const splitAns = getNoul(res.answers, "split_count");
    const toneAns = getChoice(res.answers, "tone");

    if (!useAns || !humorAns) {
      return { ...NO_STYLE, reason: "decision_missing_gate" };
    }

    const wantsEmoji = useAns.noul >= 0.6;
    const wantsHumor = humorAns.noul >= 0.6;
    const cooldownEmoji = emojiCooldownActive(
      input.recentAssistantTexts,
      styleEmojiCooldownTurns(),
    );
    const cooldownHumor = false; // humor cooldown handled by caller via recent texts marker; keep simple

    const emojiRaw = wantsEmoji && !cooldownEmoji ? emojiAns?.choice || "" : "";
    const emoji: StyleEmoji = (EMOJI_WHITELIST as string[]).includes(emojiRaw)
      ? (emojiRaw as StyleEmoji)
      : "";

    const finalEmoji = emoji === "" ? "" : emoji;
    const finalUseEmoji = finalEmoji !== "";

    const splitP = typeof splitAns?.noul === "number" ? splitAns.noul : 0;
    const split_count: 1 | 2 = splitP >= 0.5 ? 2 : 1;

    let tone: StyleTone = "calm";
    if (toneAns?.choice === "warm") tone = "warm";
    else if (toneAns?.choice === "light_playful") tone = "light_playful";
    if (tone === "light_playful" && !wantsHumor) tone = "warm";

    return {
      split_count,
      split_p: splitP,
      use_emoji: finalUseEmoji,
      emoji: finalEmoji,
      allow_humor: wantsHumor && !cooldownHumor,
      tone,
      reason: `decisions_api:${res.provider || "unknown"}:emoji=${useAns.noul.toFixed(2)} humor=${humorAns.noul.toFixed(2)}`,
    };
  } catch (err) {
    console.error("[StyleDecision] failed, fail-closed:", err);
    return { ...NO_STYLE, reason: "decision_error" };
  }
}

// Re-export cooldown helper for callers that want to track.
export { humorCooldownActive };
