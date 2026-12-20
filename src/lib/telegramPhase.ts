import { db } from "../db.js";
import { chatComplete } from "./chat.js";
import type { ChatMessage } from "./chat.js";
import { errInfo } from "./utils.js";
import {
  sendTelegramMessage,
  editTelegramMessage,
  sendTelegramPhoto,
  sendTelegramMediaGroup,
  sendTelegramDocument,
  isTelegramEnabled,
  isTelegramMessageNotFoundError,
} from "./telegram.js";
import { getIncomingObjectBytes } from "./storage.js";
import { objectKeyForHash } from "./incomingMedia.js";
import {
  appendConversationSummarySection,
  conversationSummaryHeading,
  telegramConversationSummary,
} from "./leadSummary.js";

type LeadRow = {
  id: number;
  created_at: string;
  updated_at: string;
  session_key: string;
  channel: string;
  psid: string;
  language: string | null;
  customer_profile_name: string | null;
  intent: string;
  session_id: number | null;
  full_name: string;
  phone: string;
  // Quality data (verdict/score/reasons/signals, phone_normalized,
  // is_moldova_phone, is_real_quality) intentionally NOT part of this view:
  // it lives only in the DB columns and is never emitted to Telegram.
  address: string | null;
  affected_rooms_count: number | null;
  trigger_user_text: string | null;
  trigger_reasons: string | null;
  source: string;
  submitted_payload: string;
  conversation_summary_ro: string | null;
  conversation_summary_ru: string | null;
  conversation_summary_en: string | null;
  preferred_install_date: string | null;
  preferred_install_weekday: string | null;
  preferred_install_time: string | null;
  preferred_install_notes: string | null;
  preferred_install_updated_at: string | null;
  telegram_phase_submitted: number;
  telegram_message_id: string | null;
};

function leadLanguageName(lang: string | null | undefined): string {
  if (lang === "ru") return "Russian";
  if (lang === "en") return "English";
  return "Romanian";
}

// --- Client photos (images only) attached to the lead notification --------
// Photos live in R2 under incoming-media/<sha256> (see incomingMedia.ts);
// sending them means uploading the bytes to Telegram. telegram_sent_at on
// chat_message_media marks each row as handled, so lead updates/edits/cron
// retries never resend a photo. Rows whose bytes are gone (R2 purged after
// 90 days, or the upload to R2 failed at receive time) are stamped as
// resolved without a message_id — terminal, logged, never retried.
const TELEGRAM_PHOTO_MAX_BYTES = 10_000_000;

interface LeadImageRow {
  id: number;
  content_hash: string | null;
  mime_type: string | null;
  status: string;
}

interface ReadyLeadImage {
  rowIds: number[];
  bytes: Uint8Array;
  filename: string;
  contentType: string;
}

async function resolveLeadSessionId(
  lead: LeadRow,
): Promise<number | null> {
  if (lead.session_id != null) return Number(lead.session_id);
  const row = await db
    .selectFrom("chat_sessions")
    .select("id")
    .where("session_key", "=", lead.session_key)
    .executeTakeFirst();
  return row ? Number(row.id) : null;
}

async function countLeadImages(sessionDbId: number): Promise<number> {
  // Must mirror sendUnsentLeadImages' eligibility filter: only images that
  // are actually sendable right now (archived/analyzed, not still pending)
  // are counted. Pending rows (content_hash may already be set mid-pipeline)
  // are delivered later via the late-photo requeue, which edits this count.
  const rows = await db
    .selectFrom("chat_message_media")
    .select("id")
    .where("session_id", "=", sessionDbId)
    .where("media_type", "=", "image")
    .where("content_hash", "is not", null)
    .where("status", "!=", "pending")
    .execute();
  return rows.length;
}

function photoExtension(mimeType: string | null): string {
  switch ((mimeType || "").toLowerCase()) {
    case "image/png":
      return "png";
    case "image/webp":
      return "webp";
    case "image/gif":
      return "gif";
    case "image/bmp":
      return "bmp";
    default:
      return "jpg";
  }
}

async function markLeadImages(
  rowIds: number[],
  atIso: string,
  messageId: string | null,
): Promise<void> {
  if (rowIds.length === 0) return;
  await db
    .updateTable("chat_message_media")
    .set({
      telegram_sent_at: atIso,
      telegram_message_id: messageId,
      updated_at: atIso,
    } as any)
    .where("id", "in", rowIds)
    .execute();
}

/**
 * Upload every not-yet-sent client image of the lead's session to Telegram:
 * albums of up to 10 (single photo via sendPhoto), photos over Telegram's
 * 10MB photo limit as documents, in original order. Identical bytes sent
 * twice in one session are uploaded once (all duplicate rows marked).
 * Returns the number of distinct photos delivered. Throws on a Telegram
 * upload failure so the caller releases the lead claim and a later pass
 * retries only the still-unsent photos.
 */
export async function sendUnsentLeadImages(
  lead: LeadRow,
  opts?: { replyToMessageId?: string | null },
): Promise<number> {
  const sessionDbId = await resolveLeadSessionId(lead);
  if (!sessionDbId) return 0;
  const replyToMessageId = opts?.replyToMessageId ?? null;

  // Hash-less rows (download failed / never archived) can never be sent.
  const resolvedAt = new Date().toISOString();
  await db
    .updateTable("chat_message_media")
    .set({ telegram_sent_at: resolvedAt, updated_at: resolvedAt } as any)
    .where("session_id", "=", sessionDbId)
    .where("media_type", "=", "image")
    .where("telegram_sent_at", "is", null)
    .where("content_hash", "is", null)
    .execute()
    .catch((e) =>
      console.warn("[TelegramPhase] resolve hash-less images failed", {
        leadId: lead.id,
        ...errInfo(e),
      }),
    );

  const rows = (await db
    .selectFrom("chat_message_media")
    .select(["id", "content_hash", "mime_type", "status"])
    .where("session_id", "=", sessionDbId)
    .where("media_type", "=", "image")
    .where("telegram_sent_at", "is", null)
    .where("content_hash", "is not", null)
    .where("status", "!=", "pending")
    .orderBy("id", "asc")
    .execute()) as unknown as LeadImageRow[];
  if (rows.length === 0) return 0;

  // Dedupe identical bytes within the session, keep first-seen order.
  const byHash = new Map<string, LeadImageRow[]>();
  for (const row of rows) {
    const hash = row.content_hash as string;
    const group = byHash.get(hash);
    if (group) group.push(row);
    else byHash.set(hash, [row]);
  }

  const ready: ReadyLeadImage[] = [];
  for (const [hash, group] of byHash) {
    let bytes: Uint8Array | null;
    try {
      bytes = await getIncomingObjectBytes(objectKeyForHash(hash));
    } catch (e) {
      // Transient storage error: leave unsent for a later pass.
      console.warn("[TelegramPhase] photo bytes fetch failed, skipping", {
        leadId: lead.id,
        mediaId: group[0].id,
        ...errInfo(e),
      });
      continue;
    }
    if (!bytes || bytes.length === 0) {
      console.warn("[TelegramPhase] photo bytes missing in R2, resolving", {
        leadId: lead.id,
        mediaId: group[0].id,
      });
      await markLeadImages(
        group.map((r) => r.id),
        new Date().toISOString(),
        null,
      ).catch(() => {});
      continue;
    }
    const rep = group[0];
    ready.push({
      rowIds: group.map((r) => r.id),
      bytes,
      filename: `photo-${rep.id}.${photoExtension(rep.mime_type)}`,
      contentType: rep.mime_type || "image/jpeg",
    });
  }
  if (ready.length === 0) return 0;

  const caption = `📷 Fotografii client — Lead #${lead.id}\n${lead.full_name} • ${lead.phone}`;

  let sent = 0;
  const sendAsDocuments = async (
    items: ReadyLeadImage[],
  ): Promise<number> => {
    let ok = 0;
    let firstErr: unknown = null;
    for (const item of items) {
      try {
        const mid = await sendTelegramDocument(
          { bytes: item.bytes, filename: item.filename, contentType: item.contentType },
          { caption, replyToMessageId },
        );
        await markLeadImages(item.rowIds, new Date().toISOString(), mid);
        ok++;
      } catch (e) {
        if (!firstErr) firstErr = e;
        console.error("[TelegramPhase] photo document fallback failed", {
          leadId: lead.id,
          mediaId: item.rowIds[0],
          ...errInfo(e),
        });
      }
    }
    if (firstErr) throw firstErr;
    return ok;
  };

  const flushAlbum = async (items: ReadyLeadImage[]): Promise<void> => {
    if (items.length === 0) return;
    try {
      if (items.length === 1) {
        const item = items[0];
        const mid = await sendTelegramPhoto(
          { bytes: item.bytes, filename: item.filename, contentType: item.contentType },
          { caption, replyToMessageId },
        );
        await markLeadImages(item.rowIds, new Date().toISOString(), mid);
      } else {
        const mids = await sendTelegramMediaGroup(
          items.map((item) => ({
            bytes: item.bytes,
            filename: item.filename,
            contentType: item.contentType,
          })),
          { caption, replyToMessageId },
        );
        for (let i = 0; i < items.length; i++) {
          await markLeadImages(
            items[i].rowIds,
            new Date().toISOString(),
            mids[i] || null,
          );
        }
      }
      sent += items.length;
    } catch (e) {
      console.warn("[TelegramPhase] photo album failed, trying documents", {
        leadId: lead.id,
        count: items.length,
        ...errInfo(e),
      });
      sent += await sendAsDocuments(items);
    }
  };

  let buffer: ReadyLeadImage[] = [];
  for (const item of ready) {
    if (item.bytes.length > TELEGRAM_PHOTO_MAX_BYTES) {
      await flushAlbum(buffer);
      buffer = [];
      sent += await sendAsDocuments([item]);
      continue;
    }
    buffer.push(item);
    if (buffer.length === 10) {
      await flushAlbum(buffer);
      buffer = [];
    }
  }
  await flushAlbum(buffer);
  console.log("[TelegramPhase] lead photos sent", {
    leadId: lead.id,
    sent,
  });
  return sent;
}

/**
 * Late-photo follow-up: a photo arrived in a session whose lead was already
 * sent to Telegram. Re-queue the lead so the next pass edits the text (photo
 * count) and uploads only the new photo as a reply to the lead message.
 * No-op when the lead's Telegram message has not been sent yet — the normal
 * queue trigger will include the photo.
 */
export async function requeueLeadTelegramForSessionDbId(
  sessionDbId: number,
): Promise<boolean> {
  const lead = await db
    .selectFrom("lead_submissions")
    .select(["id", "telegram_message_id"])
    .where("session_id", "=", sessionDbId)
    .orderBy("id", "desc")
    .limit(1)
    .executeTakeFirst();
  if (!lead?.id || !lead.telegram_message_id) return false;
  await resetTelegramPhase(Number(lead.id));
  await processTelegramPhaseQueue(3).catch((e) =>
    console.error("[TelegramPhase] late-photo pass failed", errInfo(e)),
  );
  return true;
}

/**
 * Cron safety net: leads already marked done whose session gained an unsent
 * image (e.g. the late-photo hook was missed) are reset to pending so the
 * next queue pass delivers the photo.
 */
export async function requeueLeadsWithUnsentImages(
  limit = 10,
): Promise<number> {
  const mediaRows = await db
    .selectFrom("chat_message_media")
    .select("session_id")
    .where("media_type", "=", "image")
    .where("telegram_sent_at", "is", null)
    .where("content_hash", "is not", null)
    .where("status", "!=", "pending")
    .limit(200)
    .execute()
    .catch((e) => {
      console.warn("[TelegramPhase] unsent-image sweep failed", errInfo(e));
      return [] as { session_id: number }[];
    });
  const sessionIds = [...new Set(mediaRows.map((r) => Number(r.session_id)))];
  if (sessionIds.length === 0) return 0;
  const leads = await db
    .selectFrom("lead_submissions")
    .select(["id"])
    .where("session_id", "in", sessionIds)
    .where("telegram_phase_submitted", "=", 1)
    .where("telegram_message_id", "is not", null)
    .limit(limit)
    .execute();
  for (const lead of leads) {
    await resetTelegramPhase(Number(lead.id));
  }
  if (leads.length > 0) {
    console.log("[TelegramPhase] requeued leads with unsent photos", {
      count: leads.length,
    });
  }
  return leads.length;
}

export async function summarizeLeadForTelegram(
  lead: LeadRow,
  eventType: "insert" | "update",
): Promise<string> {
  // Telegram receives ONLY factual lead data. Quality verdict / score /
  // conclusion are stored exclusively in the DB (quality_* columns,
  // recalculated on every lead change) and are never emitted here.
  const telegramLead = {
    full_name: lead.full_name,
    phone: lead.phone,
    intent: lead.intent,
    address: lead.address,
    affected_rooms_count: lead.affected_rooms_count,
    preferred_install_weekday: lead.preferred_install_weekday,
    preferred_install_date: lead.preferred_install_date,
    preferred_install_time: lead.preferred_install_time,
    preferred_install_notes: lead.preferred_install_notes,
    language: lead.language,
  };
  // The stored conversation conclusion (generated at lead conversion, in
  // ro/ru/en) is appended deterministically AFTER the factual lines below.
  // Telegram receives ONLY the Russian version (conversation_summary_ru):
  // the ro/en columns stay in the DB and are never sent, and there is no
  // fallback to them when the RU column is empty. Factual chat content,
  // not a quality verdict, so the quality-line filter below does not apply.
  const withSummary = (text: string): string =>
    appendConversationSummarySection(
      text,
      telegramConversationSummary(lead),
      conversationSummaryHeading("ru"),
    );
  const system = `You are an assistant for the VentPrime sales team. Summarize a lead for a Telegram group. Output in Russian. Include ONLY the factual lines below, in this order, each detail on its own line with an icon — nothing else (no quality, no score, no conclusion, no explanations):
👤 Клиент: <name>
📞 Телефон: <phone>
🛠️ Услуга: <установка вентиляции/консультация>
📍 Адрес: <address or не указан>
🏠 Количество комнат (примерно): <n or не указано>
📅 День: <weekday/date/notes or не указан>
🕙 Время (если указал клиент): <time or не указано>
🌐 Язык: <🇷🇴 Румынский / 🇬🇧 Английский / 🇷🇺 Русский>
Be concise, no fluff, max 900 characters.`;
  const user = `Event: ${eventType}\nLead: ${JSON.stringify(telegramLead)}`;

  try {
    const messages: ChatMessage[] = [
      { role: "system", content: system },
      { role: "user", content: user },
    ];
    const text = await chatComplete(messages, {
      max_tokens: 600,
      temperature: 0.2,
      reasoning: null,
    });
    if (text && text.trim()) {
      let out = text.trim().replace(/\n{3,}/g, "\n\n").trim();
      // Hard guarantee: drop any quality/score/conclusion line the model
      // added anyway — such data lives only in the DB.
      out = out
        .split("\n")
        .filter(
          (line) =>
            !/(Качество|Оценка доверия|Заключение|Concluzie|quality|score)/i.test(
              line,
            ),
        )
        .join("\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
      if (out) return withSummary(out);
    }
  } catch (e) {
    console.error("[TelegramPhase] summarize failed", errInfo(e));
  }

  // Deterministic fallback: factual lines only.
  const langIcon =
    lead.language === "ru"
      ? "🇷🇺 Русский"
      : lead.language === "en"
        ? "🇬🇧 Английский"
        : "🇷🇴 Румынский";
  const intentLabel =
    lead.intent === "installation_request"
      ? "Установка вентиляции"
      : "Консультация";
  const dayText = [
    lead.preferred_install_weekday,
    lead.preferred_install_date,
    !lead.preferred_install_date && !lead.preferred_install_weekday
      ? lead.preferred_install_notes || null
      : null,
  ]
    .filter(Boolean)
    .join(" ");
  const lines: string[] = [];
  lines.push(`👤 Клиент: ${lead.full_name}`);
  lines.push(`📞 Телефон: ${lead.phone}`);
  lines.push(`🛠️ Услуга: ${intentLabel}`);
  lines.push(`📍 Адрес: ${lead.address || "не указан"}`);
  lines.push(
    `🏠 Количество комнат (примерно): ${lead.affected_rooms_count != null ? lead.affected_rooms_count : "не указано"}`,
  );
  lines.push(`📅 День: ${dayText || "не указан"}`);
  lines.push(`🕙 Время: ${lead.preferred_install_time || "не указано"}`);
  lines.push(`🌐 Язык: ${langIcon}`);
  return withSummary(lines.join("\n"));
}

export async function getPendingLeads(limit = 10): Promise<LeadRow[]> {
  const rows = await db
    .selectFrom("lead_submissions")
    .selectAll()
    .where((eb) =>
      eb.or([
        eb("telegram_phase_submitted", "=", 0),
        eb("telegram_phase_submitted", "is", null),
      ]),
    )
    .orderBy("created_at", "asc")
    .limit(limit)
    .execute();
  return rows as unknown as LeadRow[];
}

export async function resetTelegramPhase(
  leadSubmissionId: number,
): Promise<void> {
  try {
    await db
      .updateTable("lead_submissions")
      .set({
        telegram_phase_submitted: 0,
        updated_at: new Date().toISOString(),
      } as any)
      .where("id", "=", leadSubmissionId)
      .execute();
  } catch (e) {
    console.error("[TelegramPhase] reset failed", {
      leadSubmissionId,
      ...errInfo(e),
    });
  }
}

// Claim states: 0/null = pending, 2 = claimed by a running queue pass,
// 1 = done. Claiming is a single conditional UPDATE, so concurrent passes
// (post-save trigger, post-update trigger, cron) cannot process the same
// lead twice — only the pass that flips 0 -> 2 owns the row.
async function claimLead(leadId: number): Promise<string | null> {
  const claimedAt = new Date().toISOString();
  const row = await db
    .updateTable("lead_submissions")
    .set({ telegram_phase_submitted: 2, updated_at: claimedAt } as any)
    .where("id", "=", leadId)
    .where((eb) =>
      eb.or([
        eb("telegram_phase_submitted", "=", 0),
        eb("telegram_phase_submitted", "is", null),
      ]),
    )
    .returning("id")
    .executeTakeFirst();
  return row ? claimedAt : null;
}

async function releaseClaim(leadId: number, claimedAt: string): Promise<void> {
  try {
    await db
      .updateTable("lead_submissions")
      .set({ telegram_phase_submitted: 0 } as any)
      .where("id", "=", leadId)
      .where("telegram_phase_submitted", "=", 2)
      .where("updated_at", "=", claimedAt)
      .execute();
  } catch (e) {
    console.error("[TelegramPhase] release claim failed", {
      leadId,
      ...errInfo(e),
    });
  }
}

/**
 * Unconditional claim release for the completion-check failure path: the row
 * changed under our claim (updated_at != claimedAt), so releaseClaim's
 * updated_at guard would no-op and leave telegram_phase_submitted stuck at
 * 2 (never picked up again — pending only selects 0/null). Force it back to
 * pending regardless of the current updated_at; the next pass reprocesses
 * with the fresh row. Harmless when the external change already reset it.
 */
async function forceReleaseClaim(leadId: number): Promise<void> {
  try {
    await db
      .updateTable("lead_submissions")
      .set({ telegram_phase_submitted: 0 } as any)
      .where("id", "=", leadId)
      .where("telegram_phase_submitted", "=", 2)
      .execute();
  } catch (e) {
    console.error("[TelegramPhase] force release claim failed", {
      leadId,
      ...errInfo(e),
    });
  }
}

// A claim (state 2) stamps updated_at at claim time and nothing updates it
// while processing, so a row claimed for longer than this was abandoned
// mid-pass (isolate evicted / runtime killed between claim and the catch
// block's releaseClaim). getPendingLeads only selects 0/null, so without a
// sweeper such a lead would never be retried. 15min exceeds any legitimate
// pass (LLM summary + photo uploads) yet bounds the loss.
const TELEGRAM_CLAIM_STALE_MS = 15 * 60_000;

export async function reclaimStaleTelegramClaims(): Promise<void> {
  try {
    const cutoff = new Date(Date.now() - TELEGRAM_CLAIM_STALE_MS).toISOString();
    const res = await db
      .updateTable("lead_submissions")
      .set({ telegram_phase_submitted: 0 } as any)
      .where("telegram_phase_submitted", "=", 2)
      .where("updated_at", "<", cutoff)
      .execute();
    const updated = (res as any)?.[0];
    const n = Number(updated?.numUpdatedRows ?? updated?.numChangedRows ?? 0);
    if (n > 0) {
      console.warn("[TelegramPhase] reclaimed stale claims", {
        count: n,
        olderThan: cutoff,
      });
    }
  } catch (e) {
    console.error("[TelegramPhase] reclaim stale claims failed", errInfo(e));
  }
}

export async function processTelegramPhaseQueue(
  limit = 5,
): Promise<{ processed: number; sent: number; failed: number }> {
  const result = { processed: 0, sent: 0, failed: 0 };
  if (!isTelegramEnabled()) {
    console.warn("[TelegramPhase] disabled (missing token/chat id)");
    return result;
  }

  await reclaimStaleTelegramClaims();

  let pending: LeadRow[] = [];
  try {
    pending = await getPendingLeads(limit);
  } catch (e) {
    console.error("[TelegramPhase] getPendingLeads failed", errInfo(e));
    return result;
  }

  for (const lead of pending) {
    let claimedAt: string | null = null;
    try {
      claimedAt = await claimLead(lead.id);
    } catch (e) {
      console.error("[TelegramPhase] claim failed", {
        leadId: lead.id,
        ...errInfo(e),
      });
      continue;
    }
    if (!claimedAt) continue; // another pass owns this lead
    result.processed++;

    try {
      // If a Telegram message already exists for this lead, update it in place
      // instead of sending a new one.
      const hasExistingMessage = !!lead.telegram_message_id;
      const eventType: "insert" | "update" = hasExistingMessage
        ? "update"
        : "insert";
      const summary = await summarizeLeadForTelegram(lead, eventType);
      const header =
        eventType === "insert" || !hasExistingMessage
          ? "🆕 Новый лид"
          : "✏️ Лид обновлён";
      // Deterministic photo-count line (photos themselves follow as replies
      // below); on a late photo this line changes, so the edit bumps it.
      let photoCount = 0;
      try {
        const sessionDbId = await resolveLeadSessionId(lead);
        if (sessionDbId) photoCount = await countLeadImages(sessionDbId);
      } catch (e) {
        console.warn("[TelegramPhase] photo count failed", {
          leadId: lead.id,
          ...errInfo(e),
        });
      }
      const text = `${header} #${lead.id}\n\n${summary}${
        photoCount > 0 ? `\n\n📷 Fotografii client: ${photoCount}` : ""
      }`;

      let messageId: string | null = lead.telegram_message_id ?? null;
      // Persist a freshly sent message id immediately, so a crash/failure
      // afterwards retries as an edit instead of a duplicate send. The
      // claimed updated_at is kept so the completion check below still
      // detects external changes (e.g. resetTelegramPhase).
      const persistMessageId = async (newId: string): Promise<void> => {
        messageId = newId;
        await db
          .updateTable("lead_submissions")
          .set({ telegram_message_id: newId, updated_at: claimedAt } as any)
          .where("id", "=", lead.id)
          .execute();
      };

      // Tracks whether anything was actually delivered (edit or initial
      // send) so a terminal no-resend completion does not count as sent.
      let delivered = false;
      if (messageId) {
        // Update path (data corrections, scheduling, rescheduling, ...):
        // edit the already-sent message in place. NEVER send a new message
        // here — updates must not spam the group with duplicates.
        try {
          await editTelegramMessage(messageId, text);
          delivered = true;
        } catch (editErr) {
          if (!isTelegramMessageNotFoundError(editErr)) {
            // Transient (fetch failed, timeout, 5xx): rethrow so the claim
            // is released and a later run retries the edit.
            throw editErr;
          }
          // Definitive (message deleted in Telegram, or beyond the 48h bot
          // edit limit): terminal — complete below WITHOUT resending and
          // without retrying forever on the cron. The stale message id is
          // kept; the next update will try the edit once and again land here.
          console.warn(
            "[TelegramPhase] edit not found, marking done without resend",
            {
              leadId: lead.id,
              messageId,
              ...errInfo(editErr),
            },
          );
        }
      } else {
        const newId = await sendTelegramMessage(text);
        if (!newId) throw new Error("Telegram send returned no message_id");
        await persistMessageId(newId);
        delivered = true;
      }

      // Client photos follow the text as replies to the lead message. Only
      // unsent rows are uploaded (telegram_sent_at), so edits/retries never
      // duplicate them. A photo failure rethrows: the claim is released and
      // a later pass retries just the still-unsent photos (the text edit is
      // idempotent / "not modified" is treated as success). Skipped when the
      // text could not be delivered at all (terminal edit-not-found).
      if (delivered) {
        await sendUnsentLeadImages(lead, { replyToMessageId: messageId });
      }

      // Complete only if nobody touched the row while we were processing
      // (updated_at still equals our claim stamp). Otherwise release the
      // claim so the next run reprocesses with the fresh row.
      const completed = await db
        .updateTable("lead_submissions")
        .set({
          telegram_phase_submitted: 1,
          updated_at: claimedAt,
          ...(messageId ? { telegram_message_id: messageId } : {}),
        } as any)
        .where("id", "=", lead.id)
        .where("telegram_phase_submitted", "=", 2)
        .where("updated_at", "=", claimedAt)
        .returning("id")
        .executeTakeFirst();
      if (!completed) {
        await forceReleaseClaim(lead.id);
        continue;
      }
      if (delivered) result.sent++;
    } catch (e) {
      result.failed++;
      console.error("[TelegramPhase] send failed", {
        leadId: lead.id,
        ...errInfo(e),
      });
      // Release the claim so a later run retries (e.g. edit after a
      // transient fetch failure).
      await releaseClaim(lead.id, claimedAt);
    }
  }

  return result;
}
