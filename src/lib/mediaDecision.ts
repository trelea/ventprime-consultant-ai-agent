import { getChoice, getNoul } from "./decisions/answers.js";
import { submitDecisions } from "./decisions/client.js";
import type {
  ChoiceQuestion,
  DecisionsRequest,
  NoulQuestion,
} from "./decisions/types.js";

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
    already_sent?: boolean;
    assets: Array<{
      id: number;
      media_type: "image" | "video";
      language: string | null;
    }>;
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

const NO_MEDIA: MediaDecision = {
  send_media: false,
  group_ids: [],
  max_assets: 0,
  reason: "no_media",
  user_caption: "",
};

function groupKey(groupId: number): string {
  return `g_${groupId}`;
}

function parseGroupKey(key: string): number | null {
  const m = /^g_(\d+)$/.exec(key);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

function captionFor(language: string, titles: string[]): string {
  const title = titles.filter(Boolean).slice(0, 2).join(" / ");
  const l = (language || "ro").toLowerCase();
  if (l === "ru") {
    return title ? `Вот пример: ${title}.` : "Вот пример, как это выглядит.";
  }
  if (l === "en") {
    return title ? `Here is an example: ${title}.` : "Here is an example.";
  }
  // Romanian (default)
  return title ? `Iată un exemplu: ${title}.` : "Iată un exemplu.";
}

function buildState(input: MediaDecisionInput) {
  return {
    role: "VentPrime Messenger consultant media decision",
    language: input.language,
    user_text: input.userText.slice(0, 1200),
    assistant_reply: input.assistantReply.slice(0, 800),
    recent_messages: input.recentMessages.slice(-8).map((m) => ({
      role: m.role,
      content: String(m.content ?? "").slice(0, 500),
    })),
    already_sent: input.alreadySent.slice(-8),
    candidates: input.candidates.map((c) => ({
      group_id: c.group_id,
      key: groupKey(c.group_id),
      slug: c.slug,
      title: c.title,
      description: c.description.slice(0, 280),
      retrieval_score: Number(c.score.toFixed(3)),
      already_sent: Boolean(c.already_sent),
      assets: c.assets.map((a) => ({
        id: a.id,
        media_type: a.media_type,
        language: a.language,
      })),
    })),
    rules: [
      "Use only candidate groups.",
      "Max 2 assets total. Prefer 1 when enough.",
      "Initial system presentation / what is the valve / how it looks / price+kit: prefer up to 2 photos total (one installed example like two valves on same wall, and one KIV valve/kit). No mold/problem photos in this case.",
      "Mold/corner humidity problem topic: prefer the corner mold/condensation example TOGETHER with the installed result example (two valves on same wall) => 2 photos, to show problem and final result.",
      "Drilling/dust/damage/wall hole/process question: prefer clean drilling/process group.",
      "If user explicitly asks for video/example clip: prefer the process video group.",
      "Drilling/process question: may send one drilling photo together with the process video when available.",
      "Facade integrity / drilling method / how the hole looks question: prefer clean drilling/process group and send 2 photos (one from inside, one from outside).",
      "Mold/condensation/humidity problem topic: prefer the most relevant mold/condensation example; for corner mold humidity also include the installed result example (two valves on same wall) => 2 photos. Unless user asked for more.",
      "Be proactive when a relevant candidate clearly matches and seeing it would help, even if user did not explicitly ask.",
      "Send when user asked to see photos/examples/how it looks, or confirmed after an offer (da/ok/arată/trimite/show etc.).",
      "If user asks again for the same thing/example/photo even if already_sent=true, SEND IT AGAIN.",
      "Avoid proactively resending an already_sent=true group when user did NOT ask again.",
      "Do NOT send during consultation/booking/call/contact/offer/lead-contact-data collection stage. No photos in that final funnel step.",
      "Do not send when random/off-topic or no relevant candidate.",
    ],
  };
}

function buildQuestions(
  input: MediaDecisionInput,
): Record<string, NoulQuestion | ChoiceQuestion> {
  const criteria: Record<string, string> = {
    none: "No media should be sent now.",
  };
  for (const c of input.candidates) {
    const sent = c.already_sent ? " [ALREADY_SENT]" : "";
    criteria[groupKey(c.group_id)] =
      `${c.title} (slug=${c.slug}, score=${c.score.toFixed(3)})${sent}. ${c.description.slice(0, 180)}`.slice(
        0,
        300,
      );
  }

  return {
    send_media: {
      type: "noul",
      instructions:
        "Should VentPrime attach an example photo/video now? True when a relevant candidate clearly helps this exact moment (trust/clarify/show example) or user asked/confirmed seeing an example. False when off-topic, no relevant candidate, would feel random, or user is in consultation/booking/call/contact/offer/lead-contact-data collection stage. Resend is allowed when user asked again for same thing even if already_sent.",
      criteria: {
        true: "A relevant visual example should be attached now.",
        false: "No media should be attached now.",
      },
    },
    primary_group: {
      type: "choice",
      instructions:
        "Pick the single best media group to send now (or none). Respect topic rules (intro/price/kit => installed example or kit; drilling/process => drilling/process; mold/humidity => mold/condensation). Prefer not-yet-sent unless user asked to resend.",
      criteria,
    },
    secondary_group: {
      type: "choice",
      instructions:
        "Pick an optional second media group to send now (or none). Only choose a second group when it adds real value and total assets should be 2 (e.g. intro/price/kit: installed example + KIV valve/kit; corner mold humidity: corner mold example + installed result example). Never pick the same as primary. Choose none when one asset is enough.",
      criteria,
    },
    asset_count: {
      type: "choice",
      instructions:
        "How many media assets should be attached total right now? Prefer 1 when enough. Use 2 only for intro/price/kit initial presentation (installed example + KIV kit), corner mold humidity (problem + installed result), or when user clearly asked for more and it is helpful. Use 0 when no media should be sent.",
      criteria: {
        "0": "Send no assets.",
        "1": "Send 1 asset.",
        "2": "Send 2 assets total.",
      },
    },
  };
}

function normalizeCount(v: string | undefined): 0 | 1 | 2 {
  if (v === "1") return 1;
  if (v === "2") return 2;
  return 0;
}

export async function decideMediaSend(
  input: MediaDecisionInput,
): Promise<MediaDecision> {
  if (input.candidates.length === 0) {
    return { ...NO_MEDIA, reason: "no_candidates" };
  }

  const req: DecisionsRequest = {
    model: process.env.DECISIONS_MODEL || "typesafe/jev-1.14",
    state: buildState(input),
    questions: buildQuestions(input),
  };

  try {
    const res = await submitDecisions(req);
    const sendAnswer = getNoul(res.answers, "send_media");
    const primary = getChoice(res.answers, "primary_group");
    const secondary = getChoice(res.answers, "secondary_group");
    const countAnswer = getChoice(res.answers, "asset_count");

    // Fail closed: missing/refusal/wrong type on the main gate => no media.
    if (!sendAnswer) {
      console.warn("[MediaDecision] missing send_media answer", {
        id: res.id,
        model: res.model,
      });
      return { ...NO_MEDIA, reason: "decision_missing_send_media" };
    }

    const sendProb = sendAnswer.noul;
    const wantsSend = sendProb >= 0.5;
    const requestedCount = normalizeCount(countAnswer?.choice);

    const allowed = new Map(input.candidates.map((c) => [c.group_id, c]));
    const slugById = new Map(input.candidates.map((c) => [c.group_id, c.slug]));
    const picked: number[] = [];

    const primaryId = primary ? parseGroupKey(primary.choice) : null;
    const secondaryId = secondary ? parseGroupKey(secondary.choice) : null;

    if (primaryId && allowed.has(primaryId)) picked.push(primaryId);
    if (secondaryId && secondaryId !== primaryId && allowed.has(secondaryId)) {
      picked.push(secondaryId);
    }

    // Pairing: when the corner mold/humidity example is chosen, also send the
    // installed-result example (two valves on same wall) if available and not
    // already sent. This makes the problem->result visual explicit.
    const cornerPicked = picked.some((id) =>
      slugById.get(id)?.includes("corner_mold_humidity"),
    );
    const nurseryCandidate = input.candidates.find((c) =>
      c.slug.includes("nursery_dual_valve"),
    );
    if (cornerPicked && nurseryCandidate && !nurseryCandidate.already_sent) {
      const nurseryId = nurseryCandidate.group_id;
      if (!picked.includes(nurseryId)) {
        if (picked.length < 2) {
          picked.push(nurseryId);
        } else {
          const replaceIdx = picked.findIndex(
            (id) => !slugById.get(id)?.includes("corner_mold_humidity"),
          );
          if (replaceIdx !== -1) picked[replaceIdx] = nurseryId;
        }
      }
    }

    // If model said send but gave no usable group, fail closed.
    if (!wantsSend || requestedCount === 0 || picked.length === 0) {
      return {
        ...NO_MEDIA,
        reason: !wantsSend
          ? "decision_no_send"
          : requestedCount === 0
            ? "decision_zero_assets"
            : "decision_no_group",
      };
    }

    const paired =
      picked.some((id) => slugById.get(id)?.includes("corner_mold_humidity")) &&
      picked.some((id) => slugById.get(id)?.includes("nursery_dual_valve"));
    const maxAssets = paired ? 2 : Math.max(1, Math.min(2, requestedCount, 2));
    const groupIds = picked.slice(0, 2);
    const titles = groupIds
      .map((id) => allowed.get(id)?.title)
      .filter((t): t is string => Boolean(t));

    return {
      send_media: true,
      group_ids: groupIds,
      max_assets: maxAssets,
      reason: `decisions_api:${res.provider || "unknown"}:p=${sendProb.toFixed(3)}`,
      user_caption: captionFor(input.language, titles),
    };
  } catch (err) {
    console.error("media decision failed:", err);
    return { ...NO_MEDIA, reason: "decision_error" };
  }
}
