import { chatComplete, type ChatMessage } from "./chat.js";
import { parseJsonObject } from "./jsonExtract.js";
import { errInfo } from "./utils.js";

export interface NormalizedAddress {
  normalized: string | null;
  city: string | null;
  sector: string | null;
  street: string | null;
  number: string | null;
  isMoldova: boolean;
  confidence: number;
  missing: Array<"city" | "street" | "number">;
}

const SYSTEM = `You normalize a customer's installation address for VentPrime, a Moldova ventilation company.
The customer may write in Romanian, Russian, or English, and may use informal/colloquial phrasing, abbreviations, or sector names.
Return ONLY valid JSON with this exact shape:
{"normalized":"full normalized address or null","city":"city/locality or null","sector":"sector/neighborhood or null","street":"street name or null","number":"house/apartment number or null","isMoldova":true,"confidence":0.0,"missing":["city"|"street"|"number"]}

Rules:
- Resolve colloquial inputs: "Ciocana", "Botanica", "Buiucani", "Riscani/Râșcani", "Centru" are sectors of Chișinău. If only a sector is given, city = "Chișinău".
- The customer may misspell the locality (hurried or elderly typists), e.g. "chisisnua" for Chișinău, "bubieci" for Bubuieci. Resolve to the nearest real Moldova locality/sector and reflect the typo uncertainty in confidence; a plausibly misspelled Moldova locality is NOT foreign.
- Normalize abbreviations: "str." -> "str.", "bd." -> "bd.", "ap." -> "ap.".
- Never invent a house/apartment number. If missing, put "number" in missing.
- If the input is clearly a foreign place (Dubai, London, Moscow, etc.), set isMoldova=false and confidence low.
- normalized should combine the parts you are confident about (city, sector, street, number) in a clean form, e.g. "Chișinău, sector Ciocana, str. Voluntarilor, nr. 12, ap. 5".
- confidence is 0..1 reflecting how sure you are the address is in Moldova and correctly parsed.
- missing lists only the pieces that are genuinely absent/ambiguous.`;

const cache = new Map<string, NormalizedAddress>();

function fallback(raw: string): NormalizedAddress {
  return {
    normalized: raw.trim() || null,
    city: null,
    sector: null,
    street: null,
    number: null,
    isMoldova: true,
    confidence: 0.3,
    missing: ["city", "street", "number"],
  };
}

export async function normalizeAddressWithLlm(
  raw: string,
  lang: string,
): Promise<NormalizedAddress> {
  const key = `${lang}::${raw.trim().toLowerCase()}`;
  const cached = cache.get(key);
  if (cached) return cached;

  const input = (raw || "").trim();
  if (!input) {
    const empty: NormalizedAddress = {
      normalized: null,
      city: null,
      sector: null,
      street: null,
      number: null,
      isMoldova: true,
      confidence: 0,
      missing: ["city", "street", "number"],
    };
    return empty;
  }

  try {
    const messages: ChatMessage[] = [
      { role: "system", content: SYSTEM },
      {
        role: "user",
        content: JSON.stringify({ language: lang, raw_address: input }),
      },
    ];
    const rawOut = await chatComplete(messages, {
      temperature: 0,
      max_tokens: 300,
      reasoning: null,
    });
    let parsed = parseJsonObject(rawOut);
    if (!parsed || typeof parsed !== "object") {
      // one retry
      const retry: ChatMessage[] = [
        ...messages,
        { role: "assistant", content: rawOut || "" },
        {
          role: "user",
          content:
            "Your previous output was not valid JSON. Return ONLY the JSON object with the exact shape, no prose, no markdown.",
        },
      ];
      const raw2 = await chatComplete(retry, {
        temperature: 0,
        max_tokens: 300,
        reasoning: null,
      });
      parsed = parseJsonObject(raw2);
      if (!parsed || typeof parsed !== "object") throw new Error("bad json");
    }

    const missingRaw = Array.isArray((parsed as any).missing)
      ? (parsed as any).missing
      : [];
    const missing = missingRaw.filter(
      (m: unknown) => m === "city" || m === "street" || m === "number",
    ) as Array<"city" | "street" | "number">;

    const result: NormalizedAddress = {
      normalized: (parsed as any).normalized
        ? String((parsed as any).normalized).trim() || null
        : null,
      city: (parsed as any).city ? String((parsed as any).city).trim() : null,
      sector: (parsed as any).sector
        ? String((parsed as any).sector).trim()
        : null,
      street: (parsed as any).street
        ? String((parsed as any).street).trim()
        : null,
      number: (parsed as any).number
        ? String((parsed as any).number).trim()
        : null,
      isMoldova:
        typeof (parsed as any).isMoldova === "boolean"
          ? (parsed as any).isMoldova
          : true,
      confidence:
        typeof (parsed as any).confidence === "number"
          ? Math.max(0, Math.min(1, (parsed as any).confidence))
          : 0.5,
      missing,
    };
    cache.set(key, result);
    return result;
  } catch (e) {
    console.error("[AddressNormalize] failed", { raw, ...errInfo(e) });
    const fb = fallback(input);
    cache.set(key, fb);
    return fb;
  }
}
