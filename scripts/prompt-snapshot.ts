import { createHash } from "node:crypto";

import { buildSystemRules } from "../src/lib/prompts.js";

// Golden-snapshot helper for prompt refactors: prints sha256 + length of
// buildSystemRules per language. Usage:
//   npx tsx scripts/prompt-snapshot.ts            (print hashes)
//   npx tsx scripts/prompt-snapshot.ts --write    (record golden file)
// A refactor that must not change behavior passes when the printed hashes
// still match scripts/prompt-snapshot.golden.json.
const GOLDEN = new URL("./prompt-snapshot.golden.json", import.meta.url);

function snapshot(): Record<string, { sha256: string; chars: number }> {
  const out: Record<string, { sha256: string; chars: number }> = {};
  for (const lang of ["ro", "ru", "en"]) {
    const text = buildSystemRules(lang);
    out[lang] = {
      sha256: createHash("sha256").update(text).digest("hex"),
      chars: text.length,
    };
  }
  return out;
}

async function main() {
  const current = snapshot();
  if (process.argv.includes("--write")) {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(GOLDEN, JSON.stringify(current, null, 2) + "\n");
    console.log("golden written:", JSON.stringify(current));
    return;
  }
  console.log(JSON.stringify(current, null, 2));
  try {
    const { readFile } = await import("node:fs/promises");
    const golden = JSON.parse(await readFile(GOLDEN, "utf8"));
    let ok = true;
    for (const lang of ["ro", "ru", "en"]) {
      const match = golden[lang]?.sha256 === current[lang].sha256;
      if (!match) ok = false;
      console.log(`${match ? "MATCH" : "DIFF"} ${lang}`);
    }
    process.exitCode = ok ? 0 : 1;
  } catch {
    console.log("(no golden file yet — run with --write to record one)");
  }
}

main();
