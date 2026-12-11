import { getChoice, getNoul } from "./decisions/answers.js";
import { submitDecisions } from "./decisions/client.js";
import type { DecisionAnswer, DecisionsRequest } from "./decisions/types.js";
import {
  validatePhone,
  validateName,
  validateAddress,
  computeQualityScore,
} from "./moldovaValidators.js";
import { normalizeAddressWithLlm } from "./addressNormalize.js";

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
  score: number;
  reasons: string[];
  signals: LeadQualitySignals;
  hardFails: string[];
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
  affected_rooms_count?: number | null;
  language?: string;
  trigger_user_text?: string;
  psid?: string;
  duplicatePhone?: boolean;
  /** Preferred installation schedule (post-submit scheduled/rescheduled). */
  preferred_install_date?: string | null;
  preferred_install_time?: string | null;
  scheduleChanged?: boolean;
  wasReschedule?: boolean;
}): Promise<LeadQualityResult> {
  const phoneV = validatePhone(input.phone);
  const nameV = validateName(input.full_name);
  // Address is OPTIONAL for both intents: a missing address is neutral
  // (validateAddress("") is plausible), never a hard fail.
  let addressV = validateAddress(input.address);
  // LLM-assisted fallback for flexible/colloquial addresses.
  if (input.address && !addressV.plausible) {
    try {
      const norm = await normalizeAddressWithLlm(
        input.address,
        input.language || "ro",
      );
      if (norm.isMoldova && norm.confidence >= 0.6) {
        addressV = {
          plausible: true,
          reasons: [],
          score: 80,
          localityMatched: true,
        };
      }
    } catch {
      // keep deterministic result
    }
  }
  const normalized = phoneV.normalized;
  const isMoldova = phoneV.isMoldova;

  const isTestPsid =
    !!input.psid &&
    (input.psid === (process.env.LOCAL_TEST_PSID || "29257894463863561") ||
      input.psid === "29257894463863561");

  const base: LeadQualityResult = {
    verdict: "unknown",
    confidence: null,
    score: 0,
    reasons: [],
    signals: {
      name_realistic: nameV.plausible,
      phone_plausible_moldova: phoneV.prefixValid,
      address_plausible: addressV.plausible,
      rooms_plausible:
        typeof input.affected_rooms_count === "number"
          ? input.affected_rooms_count >= 1 && input.affected_rooms_count <= 20
          : undefined,
    },
    hardFails: [],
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
      deterministic_phone_prefix_valid: phoneV.prefixValid,
      deterministic_phone_reasons: phoneV.reasons,
      deterministic_name_plausible: nameV.plausible,
      deterministic_name_reasons: nameV.reasons,
      deterministic_address_plausible: addressV.plausible,
      deterministic_address_reasons: addressV.reasons,
      address: input.address ?? null,
      affected_rooms_count: input.affected_rooms_count ?? null,
      language: input.language ?? null,
      trigger_user_text: (input.trigger_user_text || "").slice(0, 300),
      preferred_install_date: input.preferred_install_date ?? null,
      preferred_install_time: input.preferred_install_time ?? null,
      schedule_changed: input.scheduleChanged ?? false,
      was_reschedule: input.wasReschedule ?? false,
      context:
        "VentPrime is a Moldova ventilation company. Hard deterministic checks already ran (phone prefix, name dictionary, address locality). Use them as strong priors; do not override a deterministic fail with likely_real. Medium strictness; do not block real users for minor formatting.",
    },
    questions: {
      verdict: {
        type: "choice",
        instructions:
          "Is this lead real, suspicious, or clearly fake/spam/test? Hard deterministic checks are provided (phone prefix, name dictionary, address locality). If any deterministic check failed, the verdict cannot be likely_real. Otherwise consider Moldova context, name plausibility, phone plausibility (+373 6x/7x mobile), address plausibility for installation, and rooms count plausibility (1-20 normal). A concrete preferred installation date/time (schedule_changed/was_reschedule) is a positive engagement signal; rescheduling once is normal, not suspicious. Use likely_fake only when clearly fake/test/gibberish.",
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
          "Does the name look like a plausible human name (RO/RU/EN; a single first name is enough), not keyboard mash/random chars/test?",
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
    let modelVerdict: "likely_real" | "suspicious" | "likely_fake" | undefined;
    let modelVerdictProb: number | undefined;
    // Fail closed on main verdict: refusal/missing => unknown (already default).
    if (verdict) {
      const v = verdict.choice;
      if (v === "likely_real" || v === "suspicious" || v === "likely_fake") {
        modelVerdict = v;
      }
      if (verdict.probabilities && verdict.probabilities[v] != null) {
        const p = Number(verdict.probabilities[v]);
        if (Number.isFinite(p)) modelVerdictProb = Math.max(0, Math.min(1, p));
      } else if (typeof verdict.confidence === "number") {
        modelVerdictProb = Math.max(0, Math.min(1, verdict.confidence));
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

    const modelSignals: LeadQualitySignals = {
      name_realistic: nameRealistic,
      phone_plausible_moldova: phonePlausible,
      address_plausible: addressPlausible,
      rooms_plausible: roomsPlausible,
    };

    // Composite score: deterministic dominates, model only blends within caps.
    const computed = computeQualityScore({
      phoneValidation: phoneV,
      nameValidation: nameV,
      addressValidation: addressV,
      roomsCount: input.affected_rooms_count,
      modelSignals,
      modelVerdict,
      modelVerdictProb,
      duplicatePhone: input.duplicatePhone,
      isTestPsid,
      schedule: {
        date: input.preferred_install_date,
        time: input.preferred_install_time,
        changed: input.scheduleChanged,
        wasReschedule: input.wasReschedule,
      },
    });
    base.score = computed.score;
    base.hardFails = computed.hardFails;
    base.reasons = Array.from(new Set([...base.reasons, ...computed.reasons]));
    base.signals = {
      name_realistic: computed.signals.name_realistic,
      phone_plausible_moldova: computed.signals.phone_plausible_moldova,
      address_plausible: computed.signals.address_plausible,
      rooms_plausible: computed.signals.rooms_plausible,
    };

    // Verdict derived from score + model, with deterministic caps.
    let finalVerdict: LeadQualityVerdict;
    if (computed.hardFails.length > 0 || computed.score < 40) {
      finalVerdict = "likely_fake";
    } else if (computed.score >= 70 && modelVerdict !== "likely_fake") {
      finalVerdict = "likely_real";
    } else if (computed.score >= 40) {
      finalVerdict = "suspicious";
    } else {
      finalVerdict = "unknown";
    }
    // Model said likely_fake → respect it.
    if (modelVerdict === "likely_fake") finalVerdict = "likely_fake";

    base.verdict = finalVerdict;
    base.confidence = modelVerdictProb ?? null;

    // Add compact signal reasons for observability.
    for (const [k, v] of Object.entries(base.signals)) {
      if (v === false) base.reasons.push(`signal_${k}_false`);
    }

    return base;
  } catch (e) {
    base.reasons.push("decisions_api_error");
    base.raw = e instanceof Error ? e.message : String(e);
    // Deterministic fallback scoring (no model).
    const computed = computeQualityScore({
      phoneValidation: phoneV,
      nameValidation: nameV,
      addressValidation: addressV,
      roomsCount: input.affected_rooms_count,
      duplicatePhone: input.duplicatePhone,
      isTestPsid,
      schedule: {
        date: input.preferred_install_date,
        time: input.preferred_install_time,
        changed: input.scheduleChanged,
        wasReschedule: input.wasReschedule,
      },
    });
    base.score = computed.score;
    base.hardFails = computed.hardFails;
    base.reasons = Array.from(new Set([...base.reasons, ...computed.reasons]));
    base.signals = computed.signals;
    if (computed.hardFails.length > 0 || computed.score < 40)
      base.verdict = "likely_fake";
    else if (computed.score >= 70) base.verdict = "likely_real";
    else base.verdict = "suspicious";
    return base;
  }
}
