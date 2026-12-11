import { chatComplete, type ChatMessage } from "./chat.js";
import { parseJsonObject } from "./jsonExtract.js";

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
  /** Optional: rooms where the customer wants the system installed, as written. */
  installation_rooms?: string;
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

/**
 * Required fields for BOTH funnel options: name (first name is enough) + phone.
 * Address, approximate room count and preferred day are OPTIONAL for
 * installation and must never block registration.
 */
export function requiredFields(intent: ExtractIntent): LeadField[] {
  void intent;
  return ["full_name", "phone"];
}

function extractJson(text: string): Record<string, unknown> | null {
  const parsed = parseJsonObject(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  return parsed as Record<string, unknown>;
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
  installation_rooms?: unknown;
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
  const installRooms = cleanStr(input.installation_rooms, 240);
  if (installRooms) out.installation_rooms = installRooms;
  return out;
}

function hasAny(fields: ExtractedFields): boolean {
  return (
    Boolean(fields.full_name) ||
    Boolean(fields.phone) ||
    Boolean(fields.location_address) ||
    typeof fields.affected_rooms_count === "number" ||
    Boolean(fields.installation_rooms)
  );
}

const SYSTEM = `You extract lead contact details from a customer chat for VentPrime, a Moldova ventilation company.
The customer may send ALL details in ONE message, or spread them across SEVERAL messages. All their messages are concatenated below.
Language can be Romanian (incl. Latin transcription), Russian, or English.
Return ONLY valid JSON, no markdown, no commentary, with this exact shape:
{"full_name":null,"phone":null,"location_address":null,"affected_rooms_count":null,"installation_rooms":null}

Field rules:
- full_name: the customer's own name AS THEY WROTE IT. A single first name (e.g. "Ion") is complete and valid — never require a surname, and never return null just because only the first name was given. null only if no name was given at all.
- phone: the phone number as typed (digits, optional leading +). null if not given. Never invent.
- location_address: for installation_request, the full location+address combined in ONE field (locality/city + street/address as the customer wrote it). Optional. Use ONLY when intent is "installation_request", otherwise null. null if not given.
- affected_rooms_count: integer between 1 and 50 = the APPROXIMATE number of rooms where the customer wants ventilation installed, as stated ("3 camere", "în 2 camere", "2 rooms"). Extract it whenever a room count is stated in connection with the installation request; do not require it. null if not stated.
- installation_rooms: which rooms the customer wants the ventilation system installed in, as they wrote it (e.g. "dormitor și living", "bedroom and kitchen", "в спальне и гостиной"). Extract only if clearly stated in connection with installing/wanting the system; do not confuse rooms mentioned only as having a problem. Optional, never required. null if not stated.
- Never extract the customer's window type/material — it is not a lead field and must be ignored.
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
  const raw = await chatComplete(messages, {
    temperature: 0,
    max_tokens: 300,
    reasoning: null,
  });
  let parsed = extractJson(raw);
  if (!parsed || typeof parsed !== "object") {
    console.error(
      "[Lead] extraction bad json, raw slice:",
      (raw || "").slice(0, 500),
    );
    // One corrective retry.
    const retryMessages: ChatMessage[] = [
      ...messages,
      { role: "assistant", content: raw || "" },
      {
        role: "user",
        content:
          "Your previous output was not valid JSON. Return ONLY the JSON object with the exact shape, no prose, no markdown.",
      },
    ];
    const raw2 = await chatComplete(retryMessages, {
      temperature: 0,
      max_tokens: 300,
      reasoning: null,
    });
    parsed = extractJson(raw2);
    if (!parsed || typeof parsed !== "object") {
      console.error(
        "[Lead] extraction retry bad json, raw slice:",
        (raw2 || "").slice(0, 500),
      );
      throw new Error("bad json");
    }
  }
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

  // Installation rooms (optional, conservative): a segment tied to an
  // install verb that also names a known room. Problems-only mentions
  // ("probleme în dormitor") must not be captured as installation rooms.
  const roomNoun =
    /(dormitor|camera copil|bucătăr|bucatar|baie|livingroom|living|sufragerie|hol|balcon|bedroom|kitchen|bathroom|children'?s room|living room|hallway|спальн|кухн|ванн|гостин|детск)/i;
  const installRoomsMatch =
    text.match(
      /(?:camere?[^\n.;]{0,40}instalare\s*[:\-–]\s*)([^\n.;]{3,120})/i,
    )?.[1] ||
    text.match(
      /(?:instala(?:ți|ti|re|m|a)|monta(?:ți|ti|re|m|a)|dori(?:ți|ti) să instala(?:ți|ti)|vreau instalarea|instalăm în|instalez în|устанавливать|установить в|хотим установить|want to install|install in|installation in|install)\s*(?:în|in|в|to)?\s*([^\n.;]{3,120})/i,
    )?.[1];
  if (installRoomsMatch) {
    const segment = installRoomsMatch.replace(/\s+/g, " ").trim();
    if (roomNoun.test(segment)) out.installation_rooms = segment.slice(0, 240);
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

  // Name: explicit pattern first (a single first name is enough), else a
  // short line that looks like a name (1-4 capitalized words, no digits).
  // Deliberately conservative for greetings/common words: a missing name is
  // re-asked once, a fabricated one would end up in the database.
  const explicit = text.match(
    /(?:nume(?:le)?\s*(?:este|:|=)?|my name is|меня зовут|мене звуть)\s*([^,\n.;]{2,60})/i,
  );
  const GREETING_WORDS = new Set([
    "salut",
    "bună",
    "buna",
    "da",
    "ok",
    "bine",
    "perfect",
    "clar",
    "sigur",
    "mulțumesc",
    "multumesc",
    "mersi",
    "hello",
    "hi",
    "privet",
    "привет",
    "здравствуйте",
  ]);
  if (explicit) {
    const name = explicit[1].replace(/\s+/g, " ").trim();
    const parts = name.split(" ").filter(Boolean);
    if (
      parts.length >= 1 &&
      parts.length <= 6 &&
      parts.every((w) => /^[\p{L}'-]+$/u.test(w)) &&
      !GREETING_WORDS.has(parts[0].toLowerCase())
    )
      out.full_name = name;
  } else {
    // Scan EVERY message/line (customers send name and phone in separate
    // messages, or combined like "Ion, 069000000"): strip phone-like runs,
    // then accept 1-4 capitalized words with no remaining digits. Street /
    // address lines are excluded from the multi-word case.
    const STREET_MARKER =
      /(strada|str\.|bulevard|bd\.|bloc|apartament|\bap\.|address|street|улиц|дом|квартир|адрес)/i;
    let foundName: string | undefined;
    outer: for (const rawMsg of input.messages) {
      for (const lineRaw of String(rawMsg || "").split(/\n/)) {
        const noPhone = lineRaw.replace(/\+?[\d][\d\s\-().]{6,20}\d/g, " ");
        if (/\d/.test(noPhone)) continue;
        if (noPhone.trim().length > 80) continue;
        const words = noPhone
          .replace(/[^\p{L}\s'-]/gu, " ")
          .replace(/\s+/g, " ")
          .trim()
          .split(" ")
          .filter((w) => w.length > 1);
        if (words.length < 1 || words.length > 4) continue;
        if (!words.every((w) => /^\p{Lu}/u.test(w))) continue;
        if (GREETING_WORDS.has(words[0].toLowerCase())) continue;
        if (words.length >= 2 && STREET_MARKER.test(lineRaw)) continue;
        foundName = words.join(" ").slice(0, 120);
        break outer;
      }
    }
    if (foundName) out.full_name = foundName;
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
