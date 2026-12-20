function describeError(err: unknown, depth: number, seen: Set<unknown>): Record<string, unknown> {
  if (!(err instanceof Error)) {
    return { message: String(err) };
  }
  const out: Record<string, unknown> = {
    name: err.name,
    message: err.message,
    stack: err.stack,
  };
  // undici/Workers put the real failure (socket reset, DNS, timeout code)
  // on err.cause — without it every network error logs identically as
  // "TypeError: fetch failed". Surface code + the cause chain (bounded).
  const anyErr = err as any;
  if (typeof anyErr.code === "string" && anyErr.code) out.code = anyErr.code;
  if (depth < 3 && anyErr.cause !== undefined && !seen.has(anyErr.cause)) {
    seen.add(anyErr.cause);
    out.cause = describeError(anyErr.cause, depth + 1, seen);
  }
  return out;
}

export function errInfo(err: unknown): Record<string, unknown> {
  return describeError(err, 0, new Set([err]));
}
