import type { LeadCaptureState } from "../lib/lead.js";

export interface MsgBuffer {
  texts: string[];
  timer: ReturnType<typeof setTimeout> | null;
  done: Promise<void>;
  resolveDone: () => void;
}

export function createMsgBuffer(): MsgBuffer {
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  return { texts: [], timer: null, done, resolveDone };
}

export const rateBuckets = new Map<string, { count: number; reset: number }>();

export function rateLimit(key: string, limit = 20, windowMs = 60_000): boolean {
  const now = Date.now();
  const b = rateBuckets.get(key);
  if (!b || now > b.reset) {
    rateBuckets.set(key, { count: 1, reset: now + windowMs });
    return true;
  }
  if (b.count >= limit) return false;
  b.count += 1;
  return true;
}

export const processedMids = new Set<string>();

export const msgBuffers = new Map<string, MsgBuffer>();

export const sentMediaGroups = new Map<string, Set<number>>();

export const leadCaptures = new Map<string, LeadCaptureState>();

export const LEAD_CAPTURE_TTL_MS = 30 * 60 * 1000;

export const leadContexts = new Map<
  string,
  { trigger_user_text: string; trigger_reasons: string[]; language: string }
>();

export function getLeadCapture(sessionId: string): LeadCaptureState | null {
  const s = leadCaptures.get(sessionId);
  if (!s) return null;
  if (Date.now() - s.updatedAt > LEAD_CAPTURE_TTL_MS) {
    leadCaptures.delete(sessionId);
    return null;
  }
  return s;
}

export function clearLeadCapture(sessionId: string): void {
  leadCaptures.delete(sessionId);
}
