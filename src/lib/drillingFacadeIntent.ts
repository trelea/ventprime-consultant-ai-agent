import { drillingFacadeMatcher } from "./prompt-rules/match.js";

// Broad, cheap pre-gate. Only used to decide whether an LLM classification
// call is worth making; false here means "definitely not this topic".
const PRE_GATE_RE =
  /(găur|gaur|drill|burge|burgh|perete|wall|fațad|fatad|facade|fasad|exterior|interior|hole|orific|отверст|дыр|сверл|metod|method|riscul|risk|risc|chip|crack|arăta|arata|look|выгляд|cum se|cum ar|what happen|how look|safe|sigur|deterior|integrit|față|fată)/i;

export function drillingFacadePreGate(text: string): boolean {
  return PRE_GATE_RE.test(text || "");
}

/**
 * LLM-based intent classification: does the customer ask about facade/wall
 * damage during drilling, whether the drill could chip the exterior facade,
 * what method is used to make the holes, or how the hole looks after drilling?
 *
 * Uses a temperature-0 JSON call. Falls back to the (regex) matcher on any
 * error so a classifier outage degrades to the previous behavior rather than
 * dropping the rule entirely.
 */
export async function classifyDrillingFacadeIntent(
  userText: string,
  historyText: string = "",
): Promise<boolean> {
  const combined = `${userText || ""}\n${historyText || ""}`.trim();
  if (!combined) return false;
  if (!drillingFacadePreGate(combined)) return false;

  try {
    const { chatComplete } = await import("./chat.js");
    const raw = await chatComplete(
      [
        {
          role: "system",
          content:
            'Classify the customer\'s intent. Return ONLY JSON: {"drilling_facade_intent": true|false}. True when the customer asks whether the wall/facade will be damaged during drilling, whether the drill bit could chip/break a piece of the facade on the outside, what method is used to make the holes, or how the hole looks after drilling. False for unrelated topics, for existing-hole compatibility/price questions, or when the intent is unclear. Consider the full conversation context provided.',
        },
        { role: "user", content: combined.slice(0, 1500) },
      ],
      { temperature: 0, max_tokens: 200, reasoning: null },
    );
    const mm = raw.match(/drilling_facade_intent"\s*:\s*(true|false)/i);
    if (mm) {
      return mm[1].toLowerCase() === "true";
    }
  } catch (e) {
    console.error("classifyDrillingFacadeIntent fallback:", e);
  }

  // Fallback to the regex-based matcher (previous behavior).
  return drillingFacadeMatcher({
    userText: userText || "",
    historyUserText: historyText || "",
  });
}
