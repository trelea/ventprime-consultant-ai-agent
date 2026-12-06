import { chatComplete, type ChatMessage } from "./chat.js";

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
    try {
      return JSON.parse(m[0].replace(/,\s*([}\]])/g, "$1"));
    } catch {
      return null;
    }
  }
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

  const system = `You are a lead-quality validator for a Moldova ventilation company (VentPrime).
Return ONLY valid JSON. Medium strictness (do not block real users for minor formatting).
Evaluate if the lead looks real or fake/spam/test.

JSON shape:
{"verdict":"likely_real|suspicious|likely_fake","confidence":0.0,"reasons":["short reason"],"signals":{"name_realistic":true,"phone_plausible_moldova":true,"address_plausible":true,"rooms_plausible":true}}

Rules:
- Moldova context: phone is most plausible when +373 followed by 8 digits (mobile often starts 6/7). Non-Moldova can be suspicious but not automatically fake.
- Name should look like a plausible human name (RO/RU/EN), not keyboard mash/random chars/test.
- Address (for installation) should look plausible (street/locality/area/number-like), not gibberish.
- Rooms count should be plausible for home/apartment (1-20 normal).
- Use "suspicious" when mixed/unclear; "likely_fake" only when clearly fake/test/gibberish.
- Keep reasons short. No extra text.`;

  const user = {
    intent: input.intent,
    full_name: input.full_name,
    phone: input.phone,
    phone_normalized: normalized,
    is_moldova_phone_detected: isMoldova,
    address: input.address ?? null,
    affected_rooms_count: input.affected_rooms_count ?? null,
    language: input.language ?? null,
    trigger_user_text: (input.trigger_user_text || "").slice(0, 300),
  };

  const messages: ChatMessage[] = [
    { role: "system", content: system },
    { role: "user", content: JSON.stringify(user) },
  ];

  try {
    const raw = await chatComplete(messages);
    base.raw = raw.slice(0, 2000);
    const parsed = extractJson(raw);
    if (!parsed || typeof parsed !== "object") {
      base.reasons.push("llm_invalid_json");
      return base;
    }
    const verdict = parsed.verdict;
    if (
      verdict === "likely_real" ||
      verdict === "suspicious" ||
      verdict === "likely_fake"
    ) {
      base.verdict = verdict;
    }
    const conf = Number(parsed.confidence);
    if (Number.isFinite(conf)) base.confidence = Math.max(0, Math.min(1, conf));
    if (Array.isArray(parsed.reasons))
      base.reasons = parsed.reasons
        .filter((x: any) => typeof x === "string")
        .slice(0, 6);
    if (parsed.signals && typeof parsed.signals === "object") {
      base.signals = {
        name_realistic:
          typeof parsed.signals.name_realistic === "boolean"
            ? parsed.signals.name_realistic
            : base.signals.name_realistic,
        phone_plausible_moldova:
          typeof parsed.signals.phone_plausible_moldova === "boolean"
            ? parsed.signals.phone_plausible_moldova
            : base.signals.phone_plausible_moldova,
        address_plausible:
          typeof parsed.signals.address_plausible === "boolean"
            ? parsed.signals.address_plausible
            : base.signals.address_plausible,
        rooms_plausible:
          typeof parsed.signals.rooms_plausible === "boolean"
            ? parsed.signals.rooms_plausible
            : base.signals.rooms_plausible,
      };
    }
    return base;
  } catch (e) {
    base.reasons.push("llm_error");
    base.raw = e instanceof Error ? e.message : String(e);
    return base;
  }
}
