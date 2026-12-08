/**
 * Balanced JSON object extraction + repair. Shared by leadExtract and leadSchedule
 * so there is a single, testable implementation instead of two fragile copies.
 */

/**
 * Find the first complete JSON object in `text` using balanced brace scanning
 * (respecting string literals and escapes). Returns the substring or null.
 * Unlike a greedy /\{[\s\S]*\}/, this ignores trailing prose/extra braces.
 */
export function extractJsonObject(text: string): string | null {
  if (!text) return null;
  // Strip markdown fences first.
  let s = text
    .replace(/```json\s*/gi, "")
    .replace(/```\s*/g, "")
    .trim();
  const start = s.indexOf("{");
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inString) {
      if (escape) {
        escape = false;
      } else if (ch === "\\") {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) {
        return s.slice(start, i + 1);
      }
    }
  }
  return null;
}

/**
 * Parse the first JSON object from `text`. Returns null on failure.
 * Applies a trailing-comma repair as a last resort.
 */
export function parseJsonObject(text: string): any | null {
  const candidate = extractJsonObject(text);
  if (!candidate) return null;
  try {
    return JSON.parse(candidate);
  } catch {
    try {
      return JSON.parse(candidate.replace(/,\s*([}\]])/g, "$1"));
    } catch {
      return null;
    }
  }
}

/**
 * Log-friendly: returns the raw slice we attempted to parse (for diagnostics).
 */
export function jsonParseDebugSlice(text: string, max = 500): string {
  return (text || "").slice(0, max);
}
