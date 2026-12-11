import { createHash } from "node:crypto";

import { openRouterAttributionHeaders } from "./openrouter.js";

const OPENROUTER_URL = "https://openrouter.ai/api/v1/embeddings";
const MODEL = "openai/text-embedding-3-small";

export function getEmbeddingModel(): string {
  return MODEL;
}

// In-memory embedding cache (embeddings are deterministic for identical text)
const cache = new Map<string, number[]>();

function hashText(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export interface EmbeddingResult {
  embedding: number[];
  tokens: number;
}

export async function embedText(text: string): Promise<EmbeddingResult> {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    throw new Error("OPENROUTER_API_KEY is not set");
  }

  const key = hashText(text);
  const cached = cache.get(key);
  if (cached) {
    return { embedding: cached, tokens: 0 };
  }

  const res = await fetch(OPENROUTER_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      ...openRouterAttributionHeaders(),
    },
    body: JSON.stringify({
      model: MODEL,
      input: text,
      encoding_format: "float",
    }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`OpenRouter embeddings failed (${res.status}): ${body}`);
  }

  const json = (await res.json()) as {
    data: { embedding: number[]; index: number }[];
    usage?: { total_tokens?: number };
  };

  if (!json.data?.[0]?.embedding) {
    throw new Error("OpenRouter embeddings returned no data");
  }

  const embedding = json.data[0].embedding;
  cache.set(key, embedding);
  return {
    embedding,
    tokens: json.usage?.total_tokens ?? 0,
  };
}

// Batch helper for indexing (not used at query time)
export async function embedTexts(texts: string[]): Promise<number[][]> {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) throw new Error("OPENROUTER_API_KEY is not set");

  // Check cache first
  const result: (number[] | null)[] = texts.map(
    (t) => cache.get(hashText(t)) ?? null,
  );
  const toFetch: { idx: number; text: string }[] = [];
  texts.forEach((t, i) => {
    if (!result[i]) toFetch.push({ idx: i, text: t });
  });

  if (toFetch.length > 0) {
    const res = await fetch(OPENROUTER_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        ...openRouterAttributionHeaders(),
      },
      body: JSON.stringify({
        model: MODEL,
        input: toFetch.map((x) => x.text),
        encoding_format: "float",
      }),
    });
    if (!res.ok) {
      const body = await res.text();
      throw new Error(`OpenRouter embeddings failed (${res.status}): ${body}`);
    }
    const json = (await res.json()) as {
      data: { embedding: number[]; index: number }[];
    };
    for (const item of json.data) {
      const originalIdx = toFetch[item.index].idx;
      result[originalIdx] = item.embedding;
      cache.set(hashText(toFetch[item.index].text), item.embedding);
    }
  }

  return result as number[][];
}
