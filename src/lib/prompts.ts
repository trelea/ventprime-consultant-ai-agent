import {
  buildRuleBlocks,
  buildSessionFacts,
  buildSystemRules,
  LANG_NAMES,
} from "./prompt-rules/index.js";

export { buildRuleBlocks, buildSessionFacts, buildSystemRules, LANG_NAMES };
export type { RuleContext, SessionFactsInput } from "./prompt-rules/index.js";

export interface ContactButtonLabels {
  text: string;
  call: string;
  site: string;
}

export function contactButtonLabels(language: string): ContactButtonLabels {
  switch (language) {
    case "ru":
      return { text: "Свяжитесь с нами:", call: "Позвонить", site: "Сайт" };
    case "en":
      return { text: "Contact us:", call: "Call", site: "Website" };
    default:
      return { text: "Contactează-ne:", call: "Sună", site: "Site" };
  }
}

export function detectLanguageHeuristic(text: string): {
  lang: "ro" | "ru" | "en";
  confidence: "high" | "low";
} {
  const cleaned = text;
  if (/[а-яА-ЯёЁ]/.test(cleaned)) return { lang: "ru", confidence: "high" };
  if (/[ăâîșțĂÂÎȘȚ]/.test(cleaned)) return { lang: "ro", confidence: "high" };
  // Russian transliteration markers
  if (
    /\b(mne|nada|comnatah|aeresiere|zdravstvuyte|privet|spasibo|pozhaluysta|ventilyaciya|skolko|stoit|klapany|plesen|kondensat|vlagi|kvartira|remont|montazh|ustanovka)\b/i.test(
      cleaned,
    )
  )
    return { lang: "ru", confidence: "high" };

  const hasRo =
    /\b(ce|cum|cat|cati|cate|poti|puteti|imi|mi-a|iti|ti|noua|nou|dai|da-mi|arata|aratati|mai|multe|despre|pentru|este|sunt|aveti|avem|faceti|facem|lucrari|lucreaza|functioneaza|functioneaz[aă]|salut|buna|noroc|multumesc|rog|as|dori|doresc|tocmai|unde|cand|care|voi|dumneavoastra|cu|la|si|sau|din|pe|in|un|o|am|ai|are|nevoie|vreau|vrem|doar|spune|spuneti|explic|explicati|exemplu|exemple)\b/i.test(
      cleaned,
    ) ||
    /mucegai|condens|umiditate|supap|clapet|gaurire|gaur[aă]|gauri|central[aă]|fereastr|perete|montaj|instalare|instalati|instalam|pret|costa|servici|oferiti|oferim|proiect|imagin|aerisire|bucatar|baie|umezeal|miros|consultatie|vizita|ventila[tț]ie|ventila[tț]ii|ventilare|natural[aă]/i.test(
      cleaned,
    );

  const hasEn =
    /\b(the|and|is|are|you|your|we|our|can|could|would|please|what|how|price|cost|hello|hi|hey|show|image|images|project|projects|details|need|want|work|works|install|installation|boiler|mold|condensation|service|services|about|with|for|from|this|that|it|do|does|have|has)\b/i.test(
      cleaned,
    );

  if (hasRo && hasEn) {
    const roOnly =
      /\b(ce|cum|poti|puteti|imi|dai|da-mi|arata|aratati|detalii|despre|vreau|nevoie|aveti|avem|faceti|facem|sunt|este|buna|salut|noroc|multumesc|rog|supape|supapele|oferiti|servicii|proiecte|lucrari|lucreaza|bucatarie|perete)\b/i.test(
        cleaned,
      );
    if (roOnly) return { lang: "ro", confidence: "high" };
    const enOnly =
      /\b(the|your|our|please|what|how much|could|would|does|have|this|that)\b/i.test(
        cleaned,
      );
    if (enOnly) return { lang: "en", confidence: "high" };
    return { lang: "ro", confidence: "low" };
  }

  if (hasRo) return { lang: "ro", confidence: "high" };
  if (hasEn) return { lang: "en", confidence: "high" };

  // Ambiguous Latin script in Moldova-first context (RO/RU primary).
  return { lang: "ro", confidence: "low" };
}

export function detectLanguage(text: string): string {
  return detectLanguageHeuristic(text).lang;
}

export async function detectLanguageSmart(text: string): Promise<string> {
  const h = detectLanguageHeuristic(text);
  if (h.confidence === "high") return h.lang;

  try {
    const { chatComplete } = await import("./chat.js");
    const raw = await chatComplete([
      {
        role: "system",
        content:
          'Detect the language of the user message. Return ONLY JSON: {"language":"ro|ru|en"}. Rules: Romanian or Moldovan Latin -> ro. Russian or Cyrillic or Russian translit -> ru. English -> en. If mixed/unclear in Moldova context prefer ro.',
      },
      { role: "user", content: text.slice(0, 500) },
    ]);
    const m = raw.match(/\{[\s\S]*\}/);
    if (m) {
      const parsed = JSON.parse(m[0]) as { language?: string };
      if (
        parsed.language === "ro" ||
        parsed.language === "ru" ||
        parsed.language === "en"
      ) {
        return parsed.language;
      }
    }
  } catch (e) {
    console.error("detectLanguageSmart fallback:", e);
  }
  return h.lang;
}

const WINDOW_WORD_RE = /(fere|window|geam|окн)/i;
const WINDOW_TYPE_RE =
  /(tip|fel|material|pvc|lemn|alumini|wooden|\bwood\b|aluminium|aluminum|\btype\b|\bkind\b|материал|пвх|деревян|алюминиев)/i;

/**
 * True if a reply segment ending in "?" asks the customer about the type or
 * material of their windows (RO/RU/EN). Window type is irrelevant for our
 * wall-mounted valves, so such a question must never reach the customer;
 * callers regenerate once via regenerateWithoutWindowTypeQuestion.
 * Statements like "indiferent de ferestre" are not flagged (no "?").
 */
export function asksAboutWindowType(text: string): boolean {
  if (!text) return false;
  const questions = text.match(/[^.!?\n]*\?/g) ?? [];
  return questions.some(
    (q) => WINDOW_WORD_RE.test(q) && WINDOW_TYPE_RE.test(q),
  );
}

type GuardMessage = { role: "system" | "user" | "assistant"; content: any };

/**
 * One corrective regeneration: same conversation, but the bad reply is
 * replaced by a rewrite that never asks about window type and instead asks
 * about the rooms (problems / installation) when a question is needed.
 * Returns the original reply on any failure.
 */
export async function regenerateWithoutWindowTypeQuestion(
  messages: GuardMessage[],
  badReply: string,
): Promise<string> {
  try {
    const { chatComplete } = await import("./chat.js");
    const rewritten = await chatComplete([
      ...messages,
      { role: "assistant", content: badReply },
      {
        role: "user",
        content:
          "Rewrite your previous reply in the same language and style, keeping all useful content, but REMOVE any question about the type/material of the customer's windows (PVC/wood/aluminium/etc.). Window type is irrelevant to our wall-mounted valves and must never be asked. If a question is needed to move forward, ask instead only the approximate number of rooms where the customer wants ventilation installed, if that is still unknown — or ask no question. Never ask which kinds of rooms they are. Never use em dash, en dash, double hyphen, or dash as punctuation; use commas or periods. Output only the rewritten reply.",
      },
    ]);
    const clean = (rewritten || "").trim();
    return clean && !asksAboutWindowType(clean) ? clean : badReply;
  } catch (e) {
    console.error("regenerateWithoutWindowTypeQuestion fallback:", e);
    return badReply;
  }
}

const USER_HOOD_TERM_RE =
  /(hota|hood|кухонн\w*\s*вытяж|вытяж\w*\s*над\s*плит|range\s*hood|extractor\s*over\s*the\s*stove|вытяжк\w*\s*на\s*кухн|kitchen\s*hood)/i;
const REPLY_HOOD_TERM_RE =
  /(hota|hood|кухонн\w*\s*вытяж|вытяж\w*\s*над\s*плит|range\s*hood|extractor\s*over\s*the\s*stove|вытяжк\w*\s*на\s*кухн|kitchen\s*hood|recirculare.*hota|tub.*evacuare.*hota|monta\w*\s*hota|montaj\w*\s*hota)/i;

/**
 * True if the reply introduces the kitchen-hood / cooking-exhaust topic on its
 * own, while the user (conversation history) has not mentioned it. In that case
 * the reply must be regenerated without the hood topic.
 */
export function introducesUnpromptedKitchenHood(
  reply: string,
  userText: string,
): boolean {
  if (!reply) return false;
  if (replyClarifiesHoodTerm(reply)) return false;
  if (USER_HOOD_TERM_RE.test(userText || "")) return false;
  return REPLY_HOOD_TERM_RE.test(reply);
}

export async function regenerateWithoutUnpromptedKitchenHood(
  messages: GuardMessage[],
  badReply: string,
  language: string,
): Promise<string> {
  try {
    const { chatComplete } = await import("./chat.js");
    const rewritten = await chatComplete([
      ...messages,
      { role: "assistant", content: badReply },
      {
        role: "user",
        content:
          "Rewrite your previous reply in the same language and style, keeping all useful content, but REMOVE any mention of the kitchen hood / cooking extractor / kitchen exhaust / recirculation / hood installation or ducting. The customer did not ask about the kitchen hood. Do not introduce the hood topic. Keep the reply short, simple and relevant to the customer's actual problem and rooms. If a question is needed to move forward, ask only the approximate number of rooms where the customer wants ventilation installed, if that is still unknown — or ask no question. Never ask which kinds of rooms they are. Never use em dash, en dash, double hyphen, or dash as punctuation; use commas or periods. Output only the rewritten reply.",
      },
    ]);
    const clean = (rewritten || "").trim();
    return clean && !introducesUnpromptedKitchenHood(clean, "")
      ? clean
      : badReply;
    // note: empty userText means any hood mention counts as unprompted; but we only call when original was unprompted, so accept if no hood terms
  } catch (e) {
    console.error("regenerateWithoutUnpromptedKitchenHood fallback:", e);
    return badReply;
  }
}

export function userMentionedKitchenHood(text: string): boolean {
  return USER_HOOD_TERM_RE.test(text || "");
}

/**
 * LLM-based detection of an ambiguous hood/extraction term in the user's
 * message (or combined conversation text). Returns true only when the term is
 * used ambiguously and the intent is not already clear from context.
 */
export async function userNeedsHoodTermClarification(
  text: string,
): Promise<boolean> {
  const combined = (text || "").trim();
  if (!combined) return false;
  // Broad candidate gate to avoid unnecessary LLM calls; classification is LLM.
  if (
    !/(вытяж|hotă|hota|extracț|extractor|hood|aerisire|ventilaț|ventilat)/i.test(
      combined,
    )
  ) {
    return false;
  }
  try {
    const { chatComplete } = await import("./chat.js");
    const raw = await chatComplete(
      [
        {
          role: "system",
          content:
            'Classify whether the user message uses an ambiguous term for ventilation/extraction (e.g. "вытяжка", "hotă", "extracție", "hood", "extractor") where it is unclear whether they mean (a) a kitchen hood above the stove (cooking extractor) or (b) wall ventilation valves / the ventilation system. Consider the conversation context provided. Return ONLY JSON: {"ambiguous": true|false}. True only if the term is used ambiguously and intent is not already clear. If the user clearly means a kitchen hood (e.g. "hota de bucatarie", "вытяжка над плитой", "kitchen hood") or clearly means valves/ventilation, return false. If the message is about humidity/condensation/mold in rooms, return false.',
        },
        { role: "user", content: combined.slice(0, 1500) },
      ],
      { temperature: 0, max_tokens: 40 },
    );
    const m = raw.match(/\{[\s\S]*\}/);
    if (m) {
      const parsed = JSON.parse(m[0]) as { ambiguous?: boolean };
      return parsed.ambiguous === true;
    }
  } catch (e) {
    console.error("userNeedsHoodTermClarification fallback:", e);
  }
  return false;
}

/**
 * True if the reply already contains the clarification question mentioning both
 * the kitchen hood and our wall ventilation valves.
 */
export function replyClarifiesHoodTerm(text: string): boolean {
  if (!text) return false;
  if (!/\?/.test(text)) return false;
  const low = text.toLowerCase();
  const hasHood =
    /hota|hood|кухонн|вытяж.*плит|range hood|extractor over|extractor above/i.test(
      low,
    );
  const hasValve = /supap|valv|клапан|ventilaț|ventilat/i.test(low);
  return hasHood && hasValve;
}

/**
 * One corrective regeneration: rewrite the reply so it FIRST clarifies in one
 * short message with exactly one question whether the user means (1) a kitchen
 * hood above the stove or (2) our passive wall ventilation valves. Returns the
 * original reply on failure.
 */
export async function regenerateWithHoodClarification(
  messages: GuardMessage[],
  badReply: string,
  language: string,
): Promise<string> {
  try {
    const { chatComplete } = await import("./chat.js");
    const rewritten = await chatComplete([
      ...messages,
      { role: "assistant", content: badReply },
      {
        role: "user",
        content:
          "Rewrite your previous reply in the same language and style. The customer used an ambiguous ventilation/extraction term. FIRST clarify in one short message with exactly one question: do they mean (1) a kitchen hood above the stove (cooking extractor), or (2) our passive wall ventilation valves (no electricity) that reduce humidity/condensation? Do not assume and do not quote valve prices/solution until intent is clear. Keep it short. If context already makes it clear it is about humidity/condensation/mold in rooms, briefly confirm they mean our wall valves and guide to the valve solution. Never use em dash, en dash, double hyphen, or dash as punctuation; use commas or periods. Output only the rewritten reply.",
      },
    ]);
    const clean = (rewritten || "").trim();
    return clean && replyClarifiesHoodTerm(clean) ? clean : badReply;
  } catch (e) {
    console.error("regenerateWithHoodClarification fallback:", e);
    return badReply;
  }
}

export function isKitchenHoodChunk(content: string): boolean {
  if (!content) return false;
  return /Hotă de bucătărie|Кухонная вытяжка|Kitchen range hood|monta\w*\s*hota|montaj\w*\s*hota|fit a hood|core-drill an opening and run ducting|установ\w*\s*вытяжк|прокладку воздуховода/i.test(
    content,
  );
}

export function normalizeDashes(text: string): string {
  if (!text) return text;
  let out = text;
  // Replace em/en dashes and double hyphens with a comma-space (or period when followed by capital).
  out = out.replace(/\s*[—–]\s*/g, (m) => {
    return ", ";
  });
  out = out.replace(/\s*--\s*/g, ", ");
  // Remove stray " - " separators.
  out = out.replace(/\s+-\s+/g, ", ");
  // Clean up ",," and spaces before punctuation.
  out = out.replace(/,\s*,/g, ",");
  out = out.replace(/\s+,/g, ",");
  out = out.replace(/,\s*\./g, ".");
  return out.trim();
}

export function buildSystemPrompt(language: string, context: string): string {
  return `${buildSystemRules(language)}

<context>
${context}
</context>`;
}
