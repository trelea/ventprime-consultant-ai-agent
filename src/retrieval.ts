import { db } from "./db.js";

export interface RetrievedChunk {
  source: string;
  chunk_index: number;
  content: string;
  score: number;
}

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

export async function retrieveTopK(
  queryEmbedding: number[],
  k = 5,
  minScore = 0,
): Promise<RetrievedChunk[]> {
  const rows = await db
    .selectFrom("documents")
    .select(["source", "chunk_index", "content", "embedding"])
    .execute();

  const scored: RetrievedChunk[] = [];
  for (const row of rows) {
    if (!row.embedding) continue;
    let vec: number[];
    try {
      vec = JSON.parse(row.embedding) as number[];
    } catch {
      continue;
    }
    const score = cosine(queryEmbedding, vec);
    if (score < minScore) continue;
    scored.push({
      source: row.source,
      chunk_index: row.chunk_index,
      content: row.content,
      score,
    });
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, k);
}
