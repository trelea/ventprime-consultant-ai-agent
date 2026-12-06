import { getChoice, getNoul } from "./decisions/answers.js";
import { submitDecisions } from "./decisions/client.js";
import type { DecisionsRequest } from "./decisions/types.js";
import type { LeadIntent } from "./lead.js";

export interface LeadIntentDecisionInput {
  language: string;
  userText: string;
  assistantReply: string;
  previousAssistantText?: string;
  /** Deterministic detector said not-a-lead; this is a fallback semantic check. */
  deterministicReasons: string[];
}

export interface LeadIntentDecision {
  start_capture: boolean;
  intent: Exclude<LeadIntent, "unknown"> | "unknown";
  confidence: number | null;
  reason: string;
}

const NO_START: LeadIntentDecision = {
  start_capture: false,
  intent: "unknown",
  confidence: null,
  reason: "decision_no_start",
};

export async function decideLeadIntentFallback(
  input: LeadIntentDecisionInput,
): Promise<LeadIntentDecision> {
  const req: DecisionsRequest = {
    model: process.env.DECISIONS_MODEL || "typesafe/jev-1.14",
    state: {
      role: "VentPrime Messenger lead-capture intent fallback",
      language: input.language,
      user_text: (input.userText || "").slice(0, 1200),
      assistant_reply: (input.assistantReply || "").slice(0, 1200),
      previous_assistant_text: (input.previousAssistantText || "").slice(
        0,
        800,
      ),
      deterministic_reasons: input.deterministicReasons.slice(0, 20),
      rules: [
        "Decide only whether to start in-chat lead capture NOW.",
        "Start capture when the user clearly asks to be contacted/called, asks for consultation/booking/offer/installation request, or clearly confirms moving forward.",
        "Do NOT start capture for general questions, objections, comparisons, or when user is just asking for info (even if assistant offered contact).",
        "Do NOT start capture for a status complaint like 'nobody called me', '60 minutes passed', 'I'm still waiting' — that is not a new registration request. Only start capture if the user explicitly asks to submit/register their details now.",
        "If assistant promised that questions will appear later but no concrete question was asked, prefer starting capture with intent=unknown so system asks a real next-step question.",
        "If unclear, do not start capture.",
      ],
    },
    questions: {
      start_capture: {
        type: "noul",
        instructions:
          "Should the system start lead capture now? True only when user clearly wants contact/consultation/installation/booking or clearly confirmed moving forward. False for info/questions/objections.",
        criteria: {
          true: "Start lead capture now.",
          false: "Do not start lead capture now.",
        },
      },
      intent: {
        type: "choice",
        instructions:
          "If capture starts, what is the best intent? Use unknown when user wants to move forward but did not specify consultation vs installation.",
        criteria: {
          consultation: "User wants consultation/call/contact/advice/booking.",
          installation_request:
            "User wants installation/montage/quote/request for installation.",
          unknown: "Intent is not specified clearly enough.",
        },
      },
      dangling_handoff: {
        type: "noul",
        instructions:
          "Did the assistant promise future questions/data collection ('questions will appear', 'system will ask later') without asking a concrete next-step question now?",
        criteria: {
          true: "Assistant promised future questions with no concrete question now.",
          false: "Assistant did not make that dangling promise.",
        },
      },
    },
  };

  try {
    const res = await submitDecisions(req);
    const start = getNoul(res.answers, "start_capture");
    const intentAns = getChoice(res.answers, "intent");
    const dangling = getNoul(res.answers, "dangling_handoff");

    if (!start)
      return { ...NO_START, reason: "decision_missing_start_capture" };

    const confidence =
      typeof start.confidence === "number"
        ? Math.max(0, Math.min(1, start.confidence))
        : null;
    const shouldStart = start.noul >= 0.72; // conservative: avoid replacing useful answers
    const danglingPromise = (dangling?.noul ?? 0) >= 0.6;

    let intent: LeadIntentDecision["intent"] = "unknown";
    if (intentAns?.choice === "consultation") intent = "consultation";
    else if (intentAns?.choice === "installation_request")
      intent = "installation_request";

    // If model says "don't start" but clearly detected dangling handoff, start unknown capture
    // so we ask a real next-step question (recovery path preserves answer).
    if (!shouldStart && danglingPromise) {
      return {
        start_capture: true,
        intent,
        confidence,
        reason: "decision_dangling_handoff_recovery",
      };
    }

    if (!shouldStart) {
      return {
        start_capture: false,
        intent,
        confidence,
        reason: "decision_no_start",
      };
    }

    return {
      start_capture: true,
      intent,
      confidence,
      reason: "decision_start_capture",
    };
  } catch (e) {
    console.error("[Lead] intent decision fallback failed:", e);
    return { ...NO_START, reason: "decision_error" };
  }
}
