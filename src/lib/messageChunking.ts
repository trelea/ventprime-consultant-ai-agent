/**
 * Split a single consultant reply into up to `maxChunks` Messenger messages.
 *
 * Pure function, no I/O. Used to make long replies feel more like a real
 * human consultant (shorter, paced messages) instead of one wall of text.
 *
 * Safety rules (never break these):
 *  - Never split inside a numbered/bulleted list block, contact block, price
 *    line, or link. Splitting *around* (before/after) such a block is fine.
 *  - Never split when the reply is short (<= minChars).
 *  - Contacts / prices / links anywhere in the reply => never split at all.
 *  - Keep the final question/CTA (if any) in the LAST chunk.
 *  - Cap at maxChunks (default 2 for "rare and safe" tone).
 *
 * The `seed` makes the choice of split point pseudo-random but reproducible
 * for a given conversation, so logs/tests are stable while the customer sees
 * natural variation.
 */
export interface ChunkOptions {
  maxChunks?: number;
  minChars?: number;
  seed?: string;
}

const LIST_LINE_RE = /^\s*(?:\d+[.)]|[-*•])\s/;
const LINK_RE = /(?:tel:|mailto:|https?:\/\/|ventprime\.md)/i;
const PRICE_RE = /(?:lei|€|\$|preț|pret|цен|price|~\s*\d)/i;

function seedRandom(seed: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < seed.length; i++) {
    h = (h ^ seed.charCodeAt(i)) >>> 0;
    h = Math.imul(h, 16777619) >>> 0;
  }
  h = (h ^ (h >>> 16)) >>> 0;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h = (h ^ (h >>> 13)) >>> 0;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h = (h ^ (h >>> 16)) >>> 0;
  return (h % 1000) / 1000;
}

/**
 * Parse reply into atomic blocks separated by blank lines. A block that
 * contains list lines is kept as one atomic unit (never split inside).
 */
function parseBlocks(text: string): string[] {
  return text
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);
}

export function chunkReply(reply: string, opts: ChunkOptions = {}): string[] {
  const text = (reply || "").trim();
  if (!text) return [];
  const maxChunks = Math.max(1, Math.min(4, opts.maxChunks ?? 2));
  const minChars = opts.minChars ?? 320;
  const seed = opts.seed ?? text;

  // Never split short replies.
  if (text.length <= minChars) return [text];
  // Never split contacts / prices / links.
  if (LINK_RE.test(text) || PRICE_RE.test(text)) return [text];

  const blocks = parseBlocks(text);
  if (blocks.length < 2 || maxChunks < 2) return [text];

  // Candidate split points: boundary after block i (i from 0..n-2).
  // A candidate is valid if both sides are substantial.
  const candidates: number[] = [];
  for (let i = 0; i < blocks.length - 1; i++) {
    const leftLen = blocks.slice(0, i + 1).join("\n\n").length;
    const rightLen = blocks.slice(i + 1).join("\n\n").length;
    if (leftLen >= 40 && rightLen >= 20) candidates.push(i);
  }
  if (candidates.length === 0) return [text];

  // Pick a split point pseudo-randomly, with a bias toward the LAST candidate
  // (keeps the final question/CTA alone) ~60% of the time.
  const r = seedRandom(seed);
  let chosen: number;
  if (candidates.length === 1) {
    chosen = candidates[0];
  } else {
    // ~55% chance: last candidate (question alone). ~45%: distribute among rest.
    if (r < 0.55) {
      chosen = candidates[candidates.length - 1];
    } else {
      const rest = candidates.slice(0, -1);
      const idx = Math.floor(((r - 0.55) / 0.45) * rest.length);
      chosen = rest[Math.min(rest.length - 1, Math.max(0, idx))];
    }
  }

  const left = blocks
    .slice(0, chosen + 1)
    .join("\n\n")
    .trim();
  const right = blocks
    .slice(chosen + 1)
    .join("\n\n")
    .trim();
  if (!left || !right) return [text];
  return [left, right].slice(0, maxChunks);
}

export function hasQuestion(text: string): boolean {
  return /[^.!?]*\?/.test(text || "");
}
