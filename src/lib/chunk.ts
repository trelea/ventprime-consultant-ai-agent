const MAX_CHARS = 1500;
const OVERLAP = 200;

export function chunkText(text: string): string[] {
  const trimmed = text.trim();
  if (trimmed.length <= MAX_CHARS) return [trimmed];

  const chunks: string[] = [];
  let start = 0;
  while (start < trimmed.length) {
    let end = Math.min(start + MAX_CHARS, trimmed.length);
    if (end < trimmed.length) {
      const window = trimmed.slice(start, end);
      const lastBreak = Math.max(
        window.lastIndexOf("\n\n"),
        window.lastIndexOf("\n"),
      );
      if (lastBreak > MAX_CHARS * 0.5) {
        end = start + lastBreak;
      }
    }
    const chunk = trimmed.slice(start, end).trim();
    if (chunk) chunks.push(chunk);
    if (end >= trimmed.length) break;
    start = Math.max(end - OVERLAP, start + 1);
  }
  return chunks;
}
