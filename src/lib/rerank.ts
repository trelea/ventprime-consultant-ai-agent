import { openRouterAttributionHeaders } from "./openrouter.js";

const RERANK_URL = "https://openrouter.ai/api/v1/rerank";
const RERANK_MODEL = "cohere/rerank-v3.5";

export interface RerankResult {
  index: number;
  relevance_score: number;
  document: { text: string };
}

export async function rerank(
  query: string,
  documents: string[],
  topN = 3,
): Promise<RerankResult[]> {
  if (documents.length === 0) return [];
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) throw new Error("OPENROUTER_API_KEY is not set");

  const res = await fetch(RERANK_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      ...openRouterAttributionHeaders(),
    },
    body: JSON.stringify({
      model: RERANK_MODEL,
      query,
      documents,
      top_n: Math.min(topN, documents.length),
    }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`OpenRouter rerank failed (${res.status}): ${body}`);
  }

  const json = (await res.json()) as { results?: RerankResult[] };
  return json.results ?? [];
}
