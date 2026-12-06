import { getChoice, getNoul } from "./decisions/answers.js";
import { submitDecisions } from "./decisions/client.js";
import type { DecisionAnswer, DecisionsRequest } from "./decisions/types.js";

export type LeadQualityVerdict =
  | "likely_real"
  | "suspicious"
  | "likely_fake"
  | "unknown";

export interface LeadQualitySignals {
  name_realistic?: boolean;
  phone_plausible_moldova?: boolean;
  address_plausible?: boolean;
  rooms_plausible?: boolean;
}

export interface LeadQualityResult {
  verdict: LeadQualityVerdict;
  confidence: number | null;
  reasons: string[];
  signals: LeadQualitySignals;
  is_moldova_phone: boolean;
  phone_normalized: string;
  raw: string | null;
}

export function normalizePhone(raw: string): {
  normalized: string;
  isMoldova: boolean;
} {
  const digits = (raw || "").replace(/[^\d+]/g, "");
  let normalized = digits;
  if (/^0\d{8}$/.test(digits)) normalized = "+373" + digits.slice(1);
  else if (/^373\d{8}$/.test(digits)) normalized = "+" + digits;
  else if (/^\+373\d{8}$/.test(digits)) normalized = digits;
  const isMoldova = /^\+373\d{8}$/.test(normalized);
  return { normalized, isMoldova };
}

function boolFromNoul(
  answers: Record<string, DecisionAnswer> | undefined,
  key: string,
  threshold = 0.5,
): boolean | undefined {
  const a = getNoul(answers, key);
  if (!a) return undefined;
  return a.noul >= threshold;
}

export async function assessLeadQuality(input: {
  intent: "consultation" | "installation_request";
  full_name: string;
  phone: string;
  address?: string;
  affected_rooms_count?: number;
  language?: string;
  trigger_user_text?: string;
}): Promise<LeadQualityResult> {
  const { normalized, isMoldova } = normalizePhone(input.phone);

  const base: LeadQualityResult = {
    verdict: "unknown",
    confidence: null,
    reasons: [],
    signals: {
      name_realistic: undefined,
      phone_plausible_moldova: isMoldova,
      address_plausible: undefined,
      rooms_plausible:
        typeof input.affected_rooms_count === "number"
          ? input.affected_rooms_count >= 1 && input.affected_rooms_count <= 20
          : undefined,
    },
    is_moldova_phone: isMoldova,
    phone_normalized: normalized,
    raw: null,
  };

  const req: DecisionsRequest = {
    model: process.env.DECISIONS_MODEL || "typesafe/jev-1.14",
    state: {
      role: "VentPrime Moldova lead quality validation",
      intent: input.intent,
      full_name: input.full_name,
      phone: input.phone,
      phone_normalized: normalized,
      is_moldova_phone_detected: isMoldova,
      address: input.address ?? null,
      affected_rooms_count: input.affected_rooms_count ?? null,
      language: input.language ?? null,
      trigger_user_text: (input.trigger_user_text || "").slice(0, 300),
      context:
        "VentPrime is a Moldova ventilation company. Evaluate medium strictness; do not block real users for minor formatting.",
    },
    questions: {
      verdict: {
        type: "choice",
        instructions:
          "Is this lead real, suspicious, or clearly fake/spam/test? Consider Moldova context, name plausibility, phone plausibility (+373 followed by 8 digits is most plausible; non-Moldova can be suspicious but not automatically fake), address plausibility for installation, and rooms count plausibility (1-20 normal). Use likely_fake only when clearly fake/test/gibberish.",
        criteria: {
          likely_real:
            "Lead looks like a real person with plausible contact details.",
          suspicious:
            "Mixed or unclear signals; some fields look odd but not clearly fake.",
          likely_fake:
            "Clearly fake/test/gibberish/keyboard-mash or impossible contact details.",
        },
      },
      name_realistic: {
        type: "noul",
        instructions:
          "Does the full name look like a plausible human name (RO/RU/EN), not keyboard mash/random chars/test?",
        criteria: {
          true: "Plausible human name.",
          false: "Not a plausible human name / test / gibberish.",
        },
      },
      phone_plausible_moldova: {
        type: "noul",
        instructions:
          "Is the phone plausible for Moldova context? Most plausible: +373 followed by 8 digits (mobile often starts 6/7). Non-Moldova can be less plausible but evaluate realistically.",
        criteria: {
          true: "Phone is plausible (Moldova-plausible or realistically valid).",
          false: "Phone is implausible/fake.",
        },
      },
      address_plausible: {
        type: "noul",
        instructions:
          "If an address is provided, does it look plausible (street/locality/area/number-like), not gibberish? If no address was provided, answer true when address is not required or unknown; answer false only when provided address is clearly gibberish.",
        criteria: {
          true: "Address is plausible or not applicable.",
          false: "Address is present but gibberish/implausible.",
        },
      },
      rooms_plausible: {
        type: "noul",
        instructions:
          "If affected rooms count is provided, is it plausible for a home/apartment (1-20 normal)? If not provided, answer true (not applicable).",
        criteria: {
          true: "Rooms count is plausible or not applicable.",
          false: "Rooms count is implausible.",
        },
      },
    },
  };

  try {
    const res = await submitDecisions(req);
    base.raw = JSON.stringify({
      id: res.id,
      model: res.model,
      provider: res.provider,
      answers: res.answers,
      usage: res.usage,
    }).slice(0, 4000);

    const verdict = getChoice(res.answers, "verdict");
    // Fail closed on main verdict: refusal/missing => unknown (already default).
    if (verdict) {
      const v = verdict.choice;
      if (v === "likely_real" || v === "suspicious" || v === "likely_fake") {
        base.verdict = v;
      }
      if (typeof verdict.confidence === "number") {
        base.confidence = Math.max(0, Math.min(1, verdict.confidence));
      } else if (verdict.probabilities && verdict.probabilities[v] != null) {
        const p = Number(verdict.probabilities[v]);
        if (Number.isFinite(p)) base.confidence = Math.max(0, Math.min(1, p));
      }
      // Derive short reasons from probabilities/signals (no free-form prose from Decisions API).
      const probs = verdict.probabilities || {};
      const top = Object.entries(probs)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 2)
        .map(([k, p]) => `${k}:${p.toFixed(2)}`);
      if (top.length > 0) base.reasons.push(`verdict_probs:${top.join(",")}`);
    } else {
      base.reasons.push("verdict_missing_or_refusal");
    }

    const nameRealistic = boolFromNoul(res.answers, "name_realistic");
    const phonePlausible = boolFromNoul(res.answers, "phone_plausible_moldova");
    const addressPlausible = boolFromNoul(res.answers, "address_plausible");
    const roomsPlausible = boolFromNoul(res.answers, "rooms_plausible");

    base.signals = {
      name_realistic: nameRealistic ?? base.signals.name_realistic,
      phone_plausible_moldova:
        phonePlausible ?? base.signals.phone_plausible_moldova,
      address_plausible: addressPlausible ?? base.signals.address_plausible,
      rooms_plausible: roomsPlausible ?? base.signals.rooms_plausible,
    };

    // Add compact signal reasons for observability.
    for (const [k, v] of Object.entries(base.signals)) {
      if (v === false) base.reasons.push(`signal_${k}_false`);
    }

    return base;
  } catch (e) {
    base.reasons.push("decisions_api_error");
    base.raw = e instanceof Error ? e.message : String(e);
    return base;
  }
}
