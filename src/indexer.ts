import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";

import { db } from "./db.js";
import { embedText } from "./lib/embeddings.js";
import { chunkText } from "./lib/chunk.js";

const DOCS_ROOT = join(process.cwd(), "docs");

export interface IndexStats {
  totalFiles: number;
  totalChunks: number;
  indexed: number;
  updated: number;
  skipped: number;
  errors: { source: string; chunk: number; message: string }[];
}

async function listMarkdownFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await listMarkdownFiles(full)));
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      out.push(full);
    }
  }
  return out;
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function languageFromPath(rel: string): string | null {
  const parts = rel.split(sep);
  const first = parts[0];
  if (first === "ro" || first === "ru" || first === "en") return first;
  return null;
}

function titleFromContent(content: string): string | null {
  const m = content.match(/^#\s+(.+)$/m);
  return m ? m[1].trim() : null;
}

export async function indexDocs(): Promise<IndexStats> {
  const files = await listMarkdownFiles(DOCS_ROOT);
  const stats: IndexStats = {
    totalFiles: files.length,
    totalChunks: 0,
    indexed: 0,
    updated: 0,
    skipped: 0,
    errors: [],
  };

  for (const file of files) {
    const source = relative(process.cwd(), file);
    try {
      const content = await readFile(file, "utf8");
      const title = titleFromContent(content);
      const language = languageFromPath(relative(DOCS_ROOT, file));
      const chunks = chunkText(content);
      stats.totalChunks += chunks.length;

      // remove stale chunks beyond new count
      await db
        .deleteFrom("documents")
        .where("source", "=", source)
        .where("chunk_index", ">=", chunks.length)
        .execute();

      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i];
        const hash = sha256(chunk);

        const existing = await db
          .selectFrom("documents")
          .selectAll()
          .where("source", "=", source)
          .where("chunk_index", "=", i)
          .executeTakeFirst();

        if (existing && existing.content_hash === hash) {
          stats.skipped += 1;
          continue;
        }

        const { embedding, tokens } = await embedText(chunk);

        await db
          .insertInto("documents")
          .values({
            source,
            chunk_index: i,
            language,
            title,
            content: chunk,
            content_hash: hash,
            embedding: JSON.stringify(embedding),
            embedding_model: "openai/text-embedding-3-small",
            embedding_dim: embedding.length,
            token_count: tokens,
          })
          .onConflict((oc) =>
            oc.columns(["source", "chunk_index"]).doUpdateSet({
              language: (eb) => eb.ref("excluded.language"),
              title: (eb) => eb.ref("excluded.title"),
              content: (eb) => eb.ref("excluded.content"),
              content_hash: (eb) => eb.ref("excluded.content_hash"),
              embedding: (eb) => eb.ref("excluded.embedding"),
              embedding_model: (eb) => eb.ref("excluded.embedding_model"),
              embedding_dim: (eb) => eb.ref("excluded.embedding_dim"),
              token_count: (eb) => eb.ref("excluded.token_count"),
              updated_at: new Date().toISOString(),
            }),
          )
          .execute();

        if (existing) stats.updated += 1;
        else stats.indexed += 1;
      }
    } catch (err) {
      stats.errors.push({
        source,
        chunk: -1,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return stats;
}
