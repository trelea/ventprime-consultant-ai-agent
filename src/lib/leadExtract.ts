import { chatComplete, type ChatMessage } from "./chat.js";

export type LeadField =
  | "full_name"
  | "phone"
  | "location_address"
  | "affected_rooms_count";

export type ExtractIntent = "consultation" | "installation_request";

export interface ExtractedFields {
  full_name?: string;
  phone?: string;
  location_address?: string;
  affected_rooms_count?: number;
}

export interface ExtractResult {
  fields: ExtractedFields;
  extractor: "llm" | "fallback";
}

export interface ExtractInput {
  intent: ExtractIntent;
  lang: string;
  messages: string[];
}

/** All data the agent must ask for, in ONE message, for each funnel option. */
export function requiredFields(intent: ExtractIntent): LeadField[] {
  return intent === "installation_request"
    ? ["full_name", "phone", "location_address", "affected_rooms_count"]
    : ["full_name", "phone"];
}

function extractJson(text: string): Record<string, unknown> | null {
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

function cleanStr(v: unknown, max: number): string | undefined {
  if (typeof v !== "string") return undefined;
  const s = v.replace(/\s+/g, " ").trim().slice(0, max);
  return s ? s : undefined;
}

function sanitize(input: {
  full_name?: unknown;
  phone?: unknown;
  location_address?: unknown;
  address?: unknown;
  affected_rooms_count?: unknown;
}): ExtractedFields {
  const out: ExtractedFields = {};
  const name = cleanStr(input.full_name, 120);
  if (name) out.full_name = name;
  const phone = cleanStr(input.phone, 40);
  if (phone) out.phone = phone;
  const loc = cleanStr(input.location_address ?? input.address, 240);
  if (loc) out.location_address = loc;
  const roomsRaw =
    typeof input.affected_rooms_count === "number"
      ? String(input.affected_rooms_count)
      : cleanStr(input.affected_rooms_count, 8);
  if (roomsRaw) {
    const digits = roomsRaw.match(/\d+/)?.[0];
    if (digits) out.affected_rooms_count = Number(digits);
  }
  return out;
}

function hasAny(fields: ExtractedFields): boolean {
  return (
    Boolean(fields.full_name) ||
    Boolean(fields.phone) ||
    Boolean(fields.location_address) ||
    typeof fields.affected_rooms_count === "number"
  );
}

const SYSTEM = `You extract lead contact details from a customer chat for VentPrime, a Moldova ventilation company.
The customer may send ALL details in ONE message, or spread them across SEVERAL messages. All their messages are concatenated below.
Language can be Romanian (incl. Latin transcription), Russian, or English.
Return ONLY valid JSON, no markdown, no commentary, with this exact shape:
{"full_name":null,"phone":null,"location_address":null,"affected_rooms_count":null}

Field rules:
- full_name: the customer's own first and last name as they wrote it. null if not given.
- phone: the phone number as typed (digits, optional leading +). null if not given. Never invent.
- location_address: for installation_request, the full location+address combined in ONE field (locality/city + street/address as the customer wrote it). Use ONLY when intent is "installation_request", otherwise null. null if not given.
- affected_rooms_count: integer between 1 and 50 = how many rooms have humidity/condensation/mold problems. For consultation intent this is usually not required; only extract if clearly stated. null if not stated.
- Extract only facts the customer explicitly stated. Never guess, never fill from earlier conversations not shown here.
- Ignore greetings, questions about price/technology, thanks, and opinions.
- A field given in an earlier message stays valid: if a value is present in the input, extract it again.`;

async function extractWithLlm(input: ExtractInput): Promise<ExtractedFields> {
  const messages: ChatMessage[] = [
    { role: "system", content: SYSTEM },
    {
      role: "user",
      content: JSON.stringify({
        intent: input.intent,
        required_fields: requiredFields(input.intent),
        language: input.lang,
        customer_messages: input.messages.slice(-12),
      }),
    },
  ];
  const raw = await chatComplete(messages);
  const parsed = extractJson(raw);
  if (!parsed || typeof parsed !== "object") throw new Error("bad json");
  return sanitize(parsed);
}

function extractWithRegex(input: ExtractInput): ExtractedFields {
  const text = input.messages.join("\n");
  const out: ExtractedFields = {};

  // Phone: a digit-led run with separators, at least ~7 digits.
  const phoneMatch = text.match(/\+?[\d][\d\s\-().]{6,20}\d/);
  if (phoneMatch) {
    const digits = phoneMatch[0].replace(/[^\d+]/g, "");
    const bare = digits.replace(/\+/g, "");
    if (bare.length >= 7 && bare.length <= 15) out.phone = digits;
  }

  // Rooms: "3 camere", "camere: 3", "в 2 комнатах", "2 rooms".
  const rooms =
    text.match(/\b(\d{1,2})\s*(?:camer|room|комнат)/i) ||
    text.match(/(?:camer|room|комнат)[^\d]{0,15}(\d{1,2})/i);
  if (rooms) {
    const n = Number(rooms[1]);
    if (Number.isInteger(n) && n >= 1 && n <= 50) out.affected_rooms_count = n;
  }

  if (input.intent === "installation_request") {
    const addr = text.match(
      /(?:adres[ăa]|address|адрес|localitat[еe]|localitate)[^\n]{2,160}/i,
    )?.[0];
    const street = text.match(
      /\b(?:str(?:ada|\.)|bd\.|bulevard|bl\.|ap\.?|apt)[^\n]{2,160}/i,
    )?.[0];
    const candidate = (addr || street || "").trim();
    if (candidate.length >= 5) out.location_address = candidate.slice(0, 240);
  }

  // Name: explicit pattern first, else a short line that looks like a name
  // (2-4 capitalized words, no digits). Deliberately conservative: a missing
  // name is re-asked, a fabricated one would end up in the database.
  const explicit = text.match(
    /(?:nume(?:le)?\s*(?:este|:|=)?|my name is|меня зовут|мене звуть)\s*([^,\n.;]{3,60})/i,
  );
  if (explicit) {
    const name = explicit[1].replace(/\s+/g, " ").trim();
    const parts = name.split(" ").filter(Boolean);
    if (parts.length >= 2 && parts.length <= 6) out.full_name = name;
  } else {
    const firstLine = (input.messages[0] || "").split(/\n/)[0];
    const words = firstLine
      .replace(/[+\d][\d\s\-().]{6,20}\d/g, "")
      .replace(/[^\p{L}\s'-]/gu, " ")
      .replace(/\s+/g, " ")
      .trim()
      .split(" ")
      .filter((w) => w.length > 1);
    const looksLikeName =
      words.length >= 2 &&
      words.length <= 4 &&
      firstLine.length <= 60 &&
      !/\d/.test(firstLine) &&
      words.every((w) => /^\p{Lu}/u.test(w));
    if (looksLikeName) out.full_name = words.join(" ").slice(0, 120);
  }

  return out;
}

/**
 * LLM-first extraction over ALL messages the customer sent during this
 * capture (they may answer in one message or several). Deterministic
 * regex fallback keeps the flow moving if the model fails.
 */
export async function extractLeadFields(
  input: ExtractInput,
): Promise<ExtractResult> {
  try {
    const fields = await extractWithLlm(input);
    if (hasAny(fields)) return { fields, extractor: "llm" };
    // Model answered, but found nothing: double-check with the regex pass.
    const fallback = extractWithRegex(input);
    if (hasAny(fallback)) return { fields: fallback, extractor: "fallback" };
    return { fields: {}, extractor: "llm" };
  } catch (e) {
    console.error("[Lead] extraction failed, using regex fallback:", e);
    return { fields: extractWithRegex(input), extractor: "fallback" };
  }
}
