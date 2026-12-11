import { db } from "../db.js";
import { errInfo } from "./utils.js";
import { assessLeadQuality } from "./leadQuality.js";
import { validatePhone } from "./moldovaValidators.js";
import {
  resetTelegramPhase,
  processTelegramPhaseQueue,
} from "./telegramPhase.js";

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

/** Drop any cached snapshot for a key (e.g. after purging its leads). */
export function invalidateSubmittedLeadCache(sessionKey: string): void {
  submittedLeadCache.delete(sessionKey);
}

export async function updateLeadSubmission(input: {
  sessionKey: string;
  leadSubmissionId: number;
  full_name?: string | null;
  phone?: string | null;
  address?: string | null;
  affected_rooms_count?: number | null;
  intent?: string | null;
  date?: string | null;
  weekday?: string | null;
  time?: string | null;
  notes?: string | null;
  recomputeQuality?: boolean;
}): Promise<void> {
  const nowIso = new Date().toISOString();
  const row = await db
    .selectFrom("lead_submissions")
    .selectAll()
    .where("id", "=", input.leadSubmissionId)
    .where("session_key", "=", input.sessionKey)
    .executeTakeFirst();
  if (!row) return;

  const r = row as any;
  const merged = {
    full_name: input.full_name !== undefined ? input.full_name : r.full_name,
    phone: input.phone !== undefined ? input.phone : r.phone,
    address: input.address !== undefined ? input.address : r.address,
    affected_rooms_count:
      input.affected_rooms_count !== undefined
        ? input.affected_rooms_count
        : r.affected_rooms_count,
    intent: input.intent !== undefined ? input.intent : r.intent,
  };

  const dataChanged =
    input.full_name !== undefined ||
    input.phone !== undefined ||
    input.address !== undefined ||
    input.affected_rooms_count !== undefined ||
    input.intent !== undefined;

  const scheduleProvided =
    input.date !== undefined ||
    input.weekday !== undefined ||
    input.time !== undefined ||
    input.notes !== undefined;

  const newDate =
    input.date !== undefined
      ? input.date
      : scheduleProvided
        ? r.preferred_install_date
        : r.preferred_install_date;
  const newWeekday =
    input.weekday !== undefined
      ? input.weekday
      : scheduleProvided
        ? r.preferred_install_weekday
        : r.preferred_install_weekday;
  const newTime =
    input.time !== undefined
      ? input.time
      : scheduleProvided
        ? r.preferred_install_time
        : r.preferred_install_time;
  const newNotes =
    input.notes !== undefined
      ? input.notes
      : scheduleProvided
        ? r.preferred_install_notes
        : r.preferred_install_notes;

  // Parse existing payload.
  let payload: any = {};
  if (r.submitted_payload) {
    try {
      payload = JSON.parse(String(r.submitted_payload));
    } catch {
      payload = {};
    }
  }

  // Quality recompute if data changed.
  const set: Record<string, unknown> = {
    full_name: merged.full_name,
    phone: merged.phone,
    address: merged.address,
    affected_rooms_count: merged.affected_rooms_count,
    intent: merged.intent,
    updated_at: nowIso,
  };

  if (scheduleProvided) {
    set.preferred_install_date = newDate;
    set.preferred_install_weekday = newWeekday;
    set.preferred_install_time = newTime;
    set.preferred_install_notes = newNotes;
    set.preferred_install_updated_at = nowIso;
  }

  // Schedule set/reschedule counts as an update too: a schedule-only change
  // re-runs the full assessment (schedule is an engagement signal).
  // Quality is recalculated on EVERY lead-data change and kept only in the
  // DB columns (+ payload.quality snapshot below) — never sent to Telegram.
  let qualityResult: Awaited<ReturnType<typeof assessLeadQuality>> | null =
    null;
  if (dataChanged || scheduleProvided || input.recomputeQuality) {
    // Duplicate phone check if phone changed.
    let duplicatePhone = false;
    if (input.phone !== undefined && input.phone !== r.phone) {
      try {
        const { normalized } = validatePhone(String(merged.phone));
        const existing = await db
          .selectFrom("lead_submissions")
          .select("id")
          .where("phone_normalized", "=", normalized)
          .where("id", "!=", input.leadSubmissionId)
          .executeTakeFirst();
        duplicatePhone = !!existing;
      } catch (e) {
        console.error("[Lead] duplicate phone check failed:", e);
      }
    }
    try {
      const quality = await assessLeadQuality({
        intent: (merged.intent as any) || r.intent,
        full_name: String(merged.full_name || ""),
        phone: String(merged.phone || ""),
        address: merged.address ?? undefined,
        affected_rooms_count: merged.affected_rooms_count ?? undefined,
        language: r.language || undefined,
        trigger_user_text: r.trigger_user_text || undefined,
        psid: r.psid,
        duplicatePhone,
        preferred_install_date: newDate ?? undefined,
        preferred_install_time: newTime ?? undefined,
        scheduleChanged: scheduleProvided,
        wasReschedule: scheduleProvided && !!r.preferred_install_date,
      });
      qualityResult = quality;
      set.quality_verdict = quality.verdict;
      set.quality_score = quality.score;
      set.quality_confidence = quality.confidence;
      set.quality_reasons = JSON.stringify(quality.reasons);
      set.quality_signals = JSON.stringify(quality.signals);
      set.quality_raw = quality.raw;
      set.is_real_quality = quality.verdict === "likely_real" ? 1 : 0;
      set.phone_normalized = quality.phone_normalized;
      set.is_moldova_phone = quality.is_moldova_phone ? 1 : 0;
    } catch (e) {
      console.error("[Lead] quality recompute failed", {
        leadSubmissionId: input.leadSubmissionId,
        ...errInfo(e),
      });
    }
  }

  // Update payload.
  payload.full_name = merged.full_name;
  payload.phone = merged.phone;
  payload.address = merged.address;
  payload.affected_rooms_count = merged.affected_rooms_count;
  payload.intent = merged.intent;
  if (scheduleProvided) {
    payload.preferred_install_schedule = {
      date: newDate,
      weekday: newWeekday,
      time: newTime,
      notes: newNotes,
      updated_at: nowIso,
    };
  }
  // Keep the payload snapshot consistent with the recalculated columns:
  // previously payload.quality stayed frozen at insert-time values.
  if (qualityResult) payload.quality = qualityResult;
  payload.updated_at = nowIso;
  set.submitted_payload = JSON.stringify(payload);

  // Mark as needing (re)send to Telegram group, but keep message id for in-place edit.
  set.telegram_phase_submitted = 0;

  await db
    .updateTable("lead_submissions")
    .set(set as any)
    .where("id", "=", input.leadSubmissionId)
    .where("session_key", "=", input.sessionKey)
    .execute();

  submittedLeadCache.delete(input.sessionKey);

  void resetTelegramPhase(input.leadSubmissionId)
    .then(() => processTelegramPhaseQueue(3))
    .catch((e) =>
      console.error("[Lead] telegram phase process failed", errInfo(e)),
    );
}

export async function updateLeadSubmissionSchedule(input: {
  sessionKey: string;
  leadSubmissionId: number;
  date: string | null;
  weekday: string | null;
  time: string | null;
  notes: string | null;
}): Promise<void> {
  await updateLeadSubmission({
    sessionKey: input.sessionKey,
    leadSubmissionId: input.leadSubmissionId,
    date: input.date,
    weekday: input.weekday,
    time: input.time,
    notes: input.notes,
  });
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
