import {
  asksWhatDataToSend,
  classifyIntentChoice,
  detectIntentSwitch,
  detectLeadIntent,
  intentChoiceQuickReplies,
  isIntentChoiceOffer,
  leadFormMessage,
} from "../src/lib/lead.js";
import { validateName } from "../src/lib/moldovaValidators.js";

// Regression checks for the lead-capture flow fixes:
// - explicit choice / "what data should I send?" must start capture with the
//   canonical form (session 36, turns 810-811);
// - price/info questions must NOT start capture;
// - the installation form is the exact 5-field numbered list (required:
//   name + phone only); the consultation form has only name + phone.
// Run: npx tsx scripts/check-lead-flow.ts

let failures = 0;
function check(name: string, ok: boolean, detail?: string): void {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
}

const PREV_OFFER =
  "Putem lua detaliile chiar aici în chat. Doriți o consultație sau direct o cerere de instalare?";
const PREV_MERGEM_PE_INSTALARE =
  "Perfect, mergem pe instalare.\n\nLuăm detaliile chiar aici în chat, pentru două supape în dormitor și una în bucătărie. Ziua și ora exactă le stabiliți apoi cu specialistul, la telefon.";
const PREV_AWAITING =
  "Ce aveți nevoie — o consultație sau o cerere de instalare?";
const PREV_ROOMS_QUESTION =
  "Soluția noastră sunt supapele de ventilație montate în perete. În câte camere doriți să instalați ventilația?";

// --- Installation form: exact text -------------------------------------------
const EXPECTED_INSTALL_RO = `Pentru instalare, scrieți-ne vă rog, de preferat într-un singur mesaj:

1. Numele (prenumele ajunge) *
2. Numărul de telefon *
3. Adresa (opțional)
4. În câte camere doriți ventilație (opțional)
5. Ziua care v-ar conveni, de ex. „mâine” sau „săptămâna viitoare” (opțional)

* Sunt obligatorii doar numele și telefonul. Celelalte detalii le putem stabili la telefon.`;
check(
  "ro installation form exact text",
  leadFormMessage("ro", "installation_request") === EXPECTED_INSTALL_RO,
);

const EXPECTED_CONSULT_RO = `Pentru consultație, scrieți-ne vă rog, de preferat într-un singur mesaj:
• numele (prenumele ajunge);
• numărul de telefon.
Le puteți trimite într-un singur mesaj sau pe rând.`;
const consultRo = leadFormMessage("ro", "consultation");
check("ro consultation form exact text", consultRo === EXPECTED_CONSULT_RO);
check(
  "ro consultation form has only name+phone",
  !consultRo.includes("Adresa") &&
    !consultRo.toLowerCase().includes("camere") &&
    !consultRo.includes("Ziua"),
);

for (const lang of ["ru", "en"] as const) {
  const msg = leadFormMessage(lang, "installation_request");
  const idx = [1, 2, 3, 4, 5].map((n) => msg.indexOf(`\n${n}.`));
  const ordered = idx.every((v, i) => v >= 0 && (i === 0 || v > idx[i - 1]));
  check(
    `${lang} installation form numbered 1-5 in order`,
    ordered && msg.includes("*"),
  );
}

// --- asksWhatDataToSend -------------------------------------------------------
for (const [text, expected] of [
  ["Cred că aș merge direct pe instalare. Ce vă trebuie de la mine?", true],
  [
    "Bine, dar ce să vă scriu? Spuneți-mi ce date vă trebuie, ca să vi le trimit pe toate odată.",
    true,
  ],
  ["Ce să vă scriu?", true],
  ["Какие данные нужно написать?", true],
  ["What details should I send?", true],
  ["Cam cât ar costa o supapă cu tot cu montare?", false],
  ["Ce date tehnice are supapa?", false],
  ["Ce servicii oferiți?", false],
] as const) {
  check(
    `asksWhatDataToSend(${JSON.stringify(text.slice(0, 40))}) === ${expected}`,
    asksWhatDataToSend(text) === expected,
  );
}

// --- isIntentChoiceOffer ------------------------------------------------------
check("choice offer detected (turn 809)", isIntentChoiceOffer(PREV_OFFER));
check("choice offer detected (awaiting prompt)", isIntentChoiceOffer(PREV_AWAITING));
check(
  "install-only mention is not a choice offer",
  !isIntentChoiceOffer("Vă putem instala ventilația în dormitor."),
);
check(
  "consultation-only statement is not a choice offer",
  !isIntentChoiceOffer("Consultația este gratuită."),
);

// --- intentChoiceQuickReplies -------------------------------------------------
const qr = intentChoiceQuickReplies("ro") ?? [];
check(
  "intent buttons ro titles+payloads",
  qr.length === 2 &&
    qr[0]?.title === "Consultație" &&
    qr[0]?.payload === "lead:intent:consultation" &&
    qr[1]?.title === "Cerere instalare" &&
    qr[1]?.payload === "lead:intent:installation_request",
);

// --- classifyIntentChoice -----------------------------------------------------
for (const [text, expected] of [
  ["merg pe instalare", "installation_request"],
  ["Aleg consultația", "consultation"],
  ["Cerere instalare", "installation_request"],
  ["Vreau o consultație", "consultation"],
  ["consultație sau instalare?", null],
  ["Ce îmi recomandați?", null],
  ["nu vreau instalare, vreau consultație", "consultation"],
  ["nu vreau consultație, vreau instalare", "installation_request"],
  ["vreau doar consultație", "consultation"],
  ["nu instalare", "consultation"],
] as const) {
  check(
    `classifyIntentChoice(${JSON.stringify(text)}) === ${expected}`,
    classifyIntentChoice(text) === expected,
  );
}

// --- detectLeadIntent ---------------------------------------------------------
function expectLead(
  name: string,
  userText: string,
  previousAssistantText: string,
  expected: { isLead: boolean; intent?: string; reasonIncludes?: string },
): void {
  const d = detectLeadIntent({ userText, previousAssistantText });
  const ok =
    d.isLead === expected.isLead &&
    (expected.intent === undefined || d.intent === expected.intent) &&
    (expected.reasonIncludes === undefined ||
      d.reasons.includes(expected.reasonIncludes));
  check(name, ok, JSON.stringify(d));
}

// Session 36, turn 810: choice + data question in one message.
expectLead(
  "turn 810: choice + what-data question -> installation capture",
  "Cred că aș merge direct pe instalare. Ce vă trebuie de la mine?",
  PREV_OFFER,
  {
    isLead: true,
    intent: "installation_request",
    reasonIncludes: "asks_for_required_data",
  },
);
// Follow-up (no intent word) after the bot already said "mergem pe instalare".
expectLead(
  "follow-up what-to-write after mergem pe instalare -> installation",
  "Bine, dar ce să vă scriu? Spuneți-mi ce date vă trebuie, ca să vi le trimit pe toate odată.",
  PREV_MERGEM_PE_INSTALARE,
  { isLead: true, intent: "installation_request" },
);
// Data question after a both-options offer, no choice yet -> unknown (buttons).
expectLead(
  "what-to-write after both-options offer -> unknown intent",
  "Ce să vă scriu?",
  PREV_OFFER,
  { isLead: true, intent: "unknown" },
);
expectLead(
  "what-to-write after awaiting prompt -> unknown intent",
  "Ce să vă scriu?",
  PREV_AWAITING,
  { isLead: true, intent: "unknown" },
);
// Free-text choices.
expectLead("merg pe instalare", "merg pe instalare", PREV_OFFER, {
  isLead: true,
  intent: "installation_request",
});
expectLead("vreau o consultație", "Vreau o consultație", PREV_OFFER, {
  isLead: true,
  intent: "consultation",
});
expectLead("Consultație (buton ca text)", "Consultație", PREV_OFFER, {
  isLead: true,
  intent: "consultation",
});
// Negatives: informational questions must not start capture.
expectLead(
  "price question (turn 806) -> no capture",
  "Cam cât ar costa o supapă cu tot cu montare?",
  PREV_ROOMS_QUESTION,
  { isLead: false },
);
expectLead(
  "cold/draft question (turn 808) -> no capture",
  "Iarna nu trage frig prin ele? Dormim chiar lângă perete și mi-e să nu fie curent.",
  PREV_ROOMS_QUESTION,
  { isLead: false },
);
expectLead(
  "price inquiry with choice verb after offer -> answer first, no capture",
  "Vreau să știu cât costă instalarea",
  PREV_OFFER,
  { isLead: false },
);
expectLead(
  "choice + price question after offer -> answer first, no capture",
  "Aș merge pe instalare, dar cât costă?",
  PREV_OFFER,
  { isLead: false },
);

// --- detectIntentSwitch (last choice wins mid-capture) -----------------------
for (const [current, text, expected] of [
  ["installation_request", "vreau doar consultație", "consultation"],
  ["consultation", "vreau instalare", "installation_request"],
  [
    "installation_request",
    "nu vreau instalare, vreau consultație",
    "consultation",
  ],
  [
    "consultation",
    "nu vreau consultație, vreau instalare",
    "installation_request",
  ],
  ["installation_request", "vreau instalare", null],
  ["consultation", "vreau să știu cât costă instalarea", null],
  ["installation_request", "cât costă consultația?", null],
  ["installation_request", "ce părere aveți despre consultație?", null],
  ["unknown", "vreau consultație", null],
] as const) {
  check(
    `detectIntentSwitch(${current}, ${JSON.stringify(text)}) === ${expected}`,
    detectIntentSwitch(current, text) === expected,
    JSON.stringify(detectIntentSwitch(current, text)),
  );
}

// --- validateName: a single first name is enough -----------------------------
const firstNameOnly = validateName("Marius");
check(
  "single first name: plausible, no penalty, no name_single_token",
  firstNameOnly.plausible === true &&
    firstNameOnly.score === 85 &&
    !firstNameOnly.reasons.includes("name_single_token"),
  JSON.stringify(firstNameOnly),
);
check(
  "full name unchanged",
  validateName("Marius Popescu").score === 85 &&
    validateName("Marius Popescu").reasons.length === 0,
);
check("joke name still rejected", validateName("test").plausible === false);

if (failures > 0) {
  console.error(`\n${failures} lead-flow check(s) failed`);
  process.exit(1);
}
console.log("\nAll lead-flow checks passed.");
