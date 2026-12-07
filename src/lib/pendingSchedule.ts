import type { ScheduleExtractResult } from "./leadSchedule.js";

export type PendingScheduleState = {
  sessionId: string;
  leadSubmissionId: number | null;
  lang: "ro" | "ru" | "en";
  rawMessages: string[];
  lastResult?: ScheduleExtractResult;
  updatedAt: number;
};

const pendingScheduleBySession = new Map<string, PendingScheduleState>();
const PENDING_SCHEDULE_TTL_MS = 24 * 60 * 60 * 1000;

export function getPendingSchedule(
  sessionId: string,
): PendingScheduleState | null {
  const s = pendingScheduleBySession.get(sessionId);
  if (!s) return null;
  if (Date.now() - s.updatedAt > PENDING_SCHEDULE_TTL_MS) {
    pendingScheduleBySession.delete(sessionId);
    return null;
  }
  return s;
}

export function setPendingSchedule(
  sessionId: string,
  state: PendingScheduleState,
): void {
  pendingScheduleBySession.set(sessionId, { ...state, updatedAt: Date.now() });
}

export function clearPendingSchedule(sessionId: string): void {
  pendingScheduleBySession.delete(sessionId);
}
