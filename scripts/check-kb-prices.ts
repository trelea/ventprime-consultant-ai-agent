import { readFileSync } from "node:fs";

import { PRICES } from "../src/lib/prompt-rules/facts.js";

// Asserts the prices hardcoded in prompt rules (PRICES) match the published
// knowledge base in all three languages. Exits 1 on any drift.
// Run: npm run check:kb

function normalize(text: string): string {
  return text
    .replace(/(\d)[.,](\d{3})(?!\d)/g, "$1$2") // 1.500 / 1,500 -> 1500
    .replace(/(\d)\s(\d{3})(?!\d)/g, "$1$2"); // 1 500 -> 1500
}

function hasValue(text: string, value: number): boolean {
  return new RegExp(`(?<!\\d)${value}(?!\\d)`).test(normalize(text));
}

const expectations: { file: string; values: number[] }[] = [];
for (const lang of ["ro", "ru", "en"]) {
  expectations.push(
    {
      file: `docs/${lang}/edge-cases.md`,
      values: [PRICES.existingHoleMdl, PRICES.gasNewDrillingMdl],
    },
    {
      file: `docs/${lang}/services.md`,
      values: [
        PRICES.existingHoleMdl,
        PRICES.newDrillingFromMdl,
        PRICES.concreteMdl,
      ],
    },
    {
      file: `docs/${lang}/faq.md`,
      values: [PRICES.existingHoleMdl, PRICES.gasNewDrillingMdl],
    },
  );
}

let failures = 0;
for (const { file, values } of expectations) {
  const text = readFileSync(file, "utf8");
  for (const v of values) {
    const ok = hasValue(text, v);
    if (!ok) failures++;
    console.log(`${ok ? "PASS" : "FAIL"} ${file} contains ${v}`);
  }
}
if (failures > 0) {
  console.error(`\n${failures} price drift(s) between PRICES and docs/`);
  process.exit(1);
}
console.log("\nAll KB prices match PRICES constants.");
