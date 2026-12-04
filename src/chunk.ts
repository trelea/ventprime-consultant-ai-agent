import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { chunkText } from "./lib/chunk.js";

const DOCS_ROOT = join(process.cwd(), "docs");

async function listMarkdownFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await listMarkdownFiles(full)));
    else if (entry.isFile() && entry.name.endsWith(".md")) out.push(full);
  }
  return out;
}

async function main() {
  const files = await listMarkdownFiles(DOCS_ROOT);
  let total = 0;
  for (const file of files) {
    const content = await readFile(file, "utf8");
    const chunks = chunkText(content);
    total += chunks.length;
    console.log(`${file}: ${chunks.length} chunk(s)`);
  }
  console.log(`Total: ${files.length} files, ${total} chunks`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
