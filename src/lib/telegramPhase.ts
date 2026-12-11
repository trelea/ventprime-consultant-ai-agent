import { db } from "../db.js";
import { chatComplete } from "./chat.js";
import type { ChatMessage } from "./chat.js";
import { errInfo } from "./utils.js";
import {
  sendTelegramMessage,
  editTelegramMessage,
  isTelegramEnabled,
  isTelegramMessageNotFoundError,
} from "./telegram.js";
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

export async function processTelegramPhaseQueue(
  limit = 5,
): Promise<{ processed: number; sent: number; failed: number }> {
  const result = { processed: 0, sent: 0, failed: 0 };
  if (!isTelegramEnabled()) {
    console.warn("[TelegramPhase] disabled (missing token/chat id)");
    return result;
  }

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
      const text = `${header} #${lead.id}\n\n${summary}`;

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
        await releaseClaim(lead.id, claimedAt);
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
