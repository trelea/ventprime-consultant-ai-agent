import { db } from "../db.js";
import { errInfo } from "./utils.js";

export type LeadSubmissionSnapshot = {
  id: number;
  created_at: string;
  intent: string | null;
  preferred_install_date: string | null;
  preferred_install_weekday: string | null;
  preferred_install_time: string | null;
};

const submittedLeadCache = new Map<
  string,
  { at: number; value: LeadSubmissionSnapshot | null }
>();

export async function getLatestLeadSubmission(
  sessionKey: string,
): Promise<LeadSubmissionSnapshot | null> {
  const cached = submittedLeadCache.get(sessionKey);
  if (cached && Date.now() - cached.at < 60_000) return cached.value;
  try {
    const row = await db
      .selectFrom("lead_submissions")
      .select([
        "id",
        "created_at",
        "intent",
        "preferred_install_date",
        "preferred_install_weekday",
        "preferred_install_time",
      ] as any)
      .where("session_key", "=", sessionKey)
      .orderBy("created_at", "desc")
      .limit(1)
      .executeTakeFirst();
    const value = row
      ? {
          id: Number((row as any).id),
          created_at: String((row as any).created_at),
          intent: (row as any).intent ?? null,
          preferred_install_date: (row as any).preferred_install_date ?? null,
          preferred_install_weekday:
            (row as any).preferred_install_weekday ?? null,
          preferred_install_time: (row as any).preferred_install_time ?? null,
        }
      : null;
    submittedLeadCache.set(sessionKey, { at: Date.now(), value });
    return value;
  } catch (e) {
    console.error("[Lead] getLatestLeadSubmission failed", {
      sessionKey,
      ...errInfo(e),
    });
    return cached?.value ?? null;
  }
}

export async function hasSubmittedLead(sessionKey: string): Promise<boolean> {
  return !!(await getLatestLeadSubmission(sessionKey));
}

export function markLeadSubmitted(sessionKey: string): void {
  // Invalidate so next read gets the real DB row (created_at/id).
  submittedLeadCache.delete(sessionKey);
}

export async function updateLeadSubmissionSchedule(input: {
  sessionKey: string;
  leadSubmissionId: number;
  date: string | null;
  weekday: string | null;
  time: string | null;
  notes: string | null;
}): Promise<void> {
  const nowIso = new Date().toISOString();
  const row = await db
    .selectFrom("lead_submissions")
    .select(["submitted_payload"])
    .where("id", "=", input.leadSubmissionId)
    .where("session_key", "=", input.sessionKey)
    .executeTakeFirst();
  let payload: any = {};
  if (row?.submitted_payload) {
    try {
      payload = JSON.parse(String((row as any).submitted_payload));
    } catch {
      payload = {};
    }
  }
  payload.preferred_install_schedule = {
    date: input.date,
    weekday: input.weekday,
    time: input.time,
    notes: input.notes,
    updated_at: nowIso,
  };
  payload.updated_at = nowIso;
  await db
    .updateTable("lead_submissions")
    .set({
      preferred_install_date: input.date,
      preferred_install_weekday: input.weekday,
      preferred_install_time: input.time,
      preferred_install_notes: input.notes,
      preferred_install_updated_at: nowIso,
      updated_at: nowIso,
      submitted_payload: JSON.stringify(payload),
    } as any)
    .where("id", "=", input.leadSubmissionId)
    .where("session_key", "=", input.sessionKey)
    .execute();
  submittedLeadCache.delete(input.sessionKey);
}

export function getLeadElapsedMinutes(
  createdAt: string | null | undefined,
): number | null {
  if (!createdAt) return null;
  const raw = String(createdAt).trim();
  if (!raw) return null;
  // SQLite CURRENT_TIMESTAMP: "YYYY-MM-DD HH:MM:SS" (UTC)
  const iso = raw.includes("T") ? raw : raw.replace(" ", "T") + "Z";
  const ts = Date.parse(iso.endsWith("Z") ? iso : iso + "Z");
  if (Number.isNaN(ts)) return null;
  return Math.max(0, Math.floor((Date.now() - ts) / 60000));
}
