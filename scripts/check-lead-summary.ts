import { readFileSync } from "node:fs";

import {
  appendConversationSummarySection,
  buildSummaryTranscript,
  parseConversationSummaries,
  pickConversationSummary,
  sanitizeConversationSummary,
  telegramConversationSummary,
} from "../src/lib/leadSummary.js";

// Regression checks for the stored conversation summary (ro/ru/en columns):
// sanitization, trilingual JSON parsing with per-language failures, the
// notification fallback chain, and the migration shape.
// Run: npm run check:lead-summary

let failures = 0;
function check(name: string, ok: boolean, detail?: string): void {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
}

// --- sanitizeConversationSummary ---------------------------------------------
check(
  "valid summary preserved",
  sanitizeConversationSummary(
    "Clientul are condens pe geamuri și mucegai în dormitor. A ales instalarea ventilației în două camere.",
  )?.startsWith("Clientul are condens") === true,
);
check(
  "markdown stripped",
  sanitizeConversationSummary(
    "## Rezumatul conversației: **Clientul** are `condens` pe geamuri în dormitor și a ales instalarea.",
  )?.includes("*") === false,
);
const phoneStripped = sanitizeConversationSummary(
  "Clientul a lăsat numărul +373 68 487 322 și cere instalarea ventilației în dormitor.",
);
check(
  "phone number removed",
  phoneStripped !== null &&
    !phoneStripped.includes("373") &&
    !phoneStripped.includes("487"),
  phoneStripped ?? "null",
);
const qualityFiltered = sanitizeConversationSummary(
  "Clientul are condens pe geamuri în dormitor. Quality score: 91. A ales instalarea în două camere.",
);
check(
  "quality sentence removed, facts kept",
  qualityFiltered !== null &&
    !qualityFiltered.toLowerCase().includes("quality") &&
    qualityFiltered.includes("condens") &&
    qualityFiltered.includes("instalarea"),
  qualityFiltered ?? "null",
);
check("too short -> null", sanitizeConversationSummary("Client ok.") === null);
check("non-string -> null", sanitizeConversationSummary(42) === null);
check("null -> null", sanitizeConversationSummary(null) === null);
const long = sanitizeConversationSummary(
  "Clientul are probleme cu condensul. ".repeat(40),
);
check(
  "length capped at 600",
  long !== null && long.length <= 600,
  `len=${long?.length}`,
);
const fourSentences = sanitizeConversationSummary(
  "Clientul are condens în dormitor. A întrebat de preț. I s-a propus ventilația naturală cu supape. A cerut instalarea în două camere.",
);
const fourParts =
  fourSentences?.split(/(?<=[.!?])\s+/).filter(Boolean) ?? [];
check(
  ">3 sentences -> first 2 + last (decision kept)",
  fourSentences !== null &&
    fourParts.length === 3 &&
    fourParts[0]?.includes("condens") === true &&
    fourParts[1]?.includes("preț") === true &&
    fourParts[2]?.includes("instalarea") === true &&
    !fourSentences.includes("supape"),
  fourSentences ?? "null",
);
check(
  "exactly 3 sentences unchanged",
  sanitizeConversationSummary(
    "Clientul are condens în dormitor. A întrebat de preț. A cerut instalarea.",
  ) ===
    "Clientul are condens în dormitor. A întrebat de preț. A cerut instalarea.",
);

// --- parseConversationSummaries ----------------------------------------------
const parsed = parseConversationSummaries(
  "```json\n" +
    JSON.stringify({
      ro: "Clientul are condens pe geamuri și mucegai în dormitor. A ales instalarea în două camere.",
      ru: "У клиента конденсат на окнах и плесень в спальне. Он выбрал установку в двух комнатах.",
      en: null,
    }) +
    "\n```",
);
check("parse: ro present", !!parsed.ro && parsed.ro.includes("condens"));
check("parse: ru present", !!parsed.ru && parsed.ru.includes("конденсат"));
check("parse: en null stays null, others unaffected", parsed.en === null);
const garbage = parseConversationSummaries("not json at all");
check(
  "parse: garbage -> all null",
  garbage.ro === null && garbage.ru === null && garbage.en === null,
);

// --- pickConversationSummary fallback chain -----------------------------------
const S = {
  ro: "Clientul are condens în dormitor și a ales instalarea.",
  ru: "У клиента конденсат в спальне, он выбрал установку.",
  en: null,
};
check(
  "pick: preferred ru wins",
  pickConversationSummary(S, "ru") === S.ru,
);
check(
  "pick: preferred en missing -> fallback ro (client lang)",
  pickConversationSummary(S, "en", ["ro"]) === S.ro,
);
check(
  "pick: all null -> null",
  pickConversationSummary({ ro: null, ru: null, en: null }, "ru") === null,
);

// --- telegramConversationSummary: RU column ONLY ------------------------------
check(
  "telegram: RU column returned",
  telegramConversationSummary({
    conversation_summary_ru:
      "У клиента конденсат в спальне, он выбрал установку.",
  })?.startsWith("У клиента конденсат") === true,
);
const rowRoEnOnly: Record<string, string | null> = {
  conversation_summary_ru: null,
  conversation_summary_ro: "Clientul are condens în dormitor și a ales instalarea.",
  conversation_summary_en: "The customer has condensation and chose installation.",
};
check(
  "telegram: RU null + RO/EN present -> null (no fallback)",
  telegramConversationSummary(rowRoEnOnly) === null,
);
check(
  "telegram: RU unsanitizable (phone only) -> null",
  telegramConversationSummary({ conversation_summary_ru: "+373 68 487 322" }) ===
    null,
);
const telegramSanitized = telegramConversationSummary({
  conversation_summary_ru:
    "У клиента конденсат в спальне. Quality score: 91. Он выбрал установку.",
});
check(
  "telegram: RU sanitized (quality sentence dropped)",
  telegramSanitized !== null &&
    telegramSanitized.startsWith("У клиента конденсат") &&
    !telegramSanitized.toLowerCase().includes("quality"),
  telegramSanitized ?? "null",
);

// --- appendConversationSummarySection -----------------------------------------
const withSection = appendConversationSummarySection(
  "👤 Клиент: Ana\n📞 Телефон: +373...",
  "У клиента конденсат в спальне, он выбрал установку в двух комнатах.",
  "Резюме разговора",
);
check(
  "append: section added at end with heading",
  withSection.endsWith("выбрал установку в двух комнатах.") &&
    withSection.includes("\n\n📝 Резюме разговора:\n"),
);
check(
  "append: no summary -> text unchanged",
  appendConversationSummarySection("👤 Клиент: Ana", null, "Резюме разговора") ===
    "👤 Клиент: Ana",
);

// --- buildSummaryTranscript ----------------------------------------------------
const transcript = buildSummaryTranscript([
  { role: "user", content: "Am condens pe geamuri." },
  { role: "assistant", content: "Vă instalăm supape de ventilație." },
  { role: "user", content: "Vreau instalare în dormitor." },
]);
check(
  "transcript labels client/assistant in order",
  transcript.startsWith("Client: Am condens") &&
    transcript.includes("Asistent: Vă instalăm") &&
    transcript.endsWith("Client: Vreau instalare în dormitor."),
);

// --- migration shape -----------------------------------------------------------
const migration = readFileSync(
  "src/migrations/20261215000000_add_conversation_summary_to_lead_submissions.ts",
  "utf8",
);
for (const col of [
  "conversation_summary_ro",
  "conversation_summary_ru",
  "conversation_summary_en",
]) {
  check(
    `migration adds ${col} (up) and drops it (down)`,
    migration.split(col).length - 1 >= 2,
  );
}

if (failures > 0) {
  console.error(`\n${failures} lead-summary check(s) failed`);
  process.exit(1);
}
console.log("\nAll lead-summary checks passed.");
