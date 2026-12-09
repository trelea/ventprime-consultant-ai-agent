import { db } from "../db.js";
import { chatComplete } from "./chat.js";
import type { ChatMessage } from "./chat.js";
import { errInfo } from "./utils.js";
import { sendTelegramMessage, editTelegramMessage, isTelegramEnabled } from "./telegram.js";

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
  phone_normalized: string | null;
  is_moldova_phone: number;
  address: string | null;
  affected_rooms_count: number | null;
  trigger_user_text: string | null;
  trigger_reasons: string | null;
  source: string;
  quality_verdict: string;
  quality_score: number;
  quality_confidence: number | null;
  quality_reasons: string | null;
  quality_signals: string | null;
  quality_raw: string | null;
  is_real_quality: number;
  submitted_payload: string;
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

const REASON_LABELS: Record<string, string> = {
  phone_not_moldova_format: "телефон в не-Moldova формате",
  phone_md_prefix_invalid: "неверный префикс телефона",
  phone_repeated_digits: "повторяющиеся цифры в телефоне",
  phone_sequential_digits: "последовательные цифры в телефоне",
  name_empty: "пустое имя",
  name_no_vowels: "имя без гласных",
  name_low_vowel_ratio: "низкая доля гласных в имени",
  name_repeated_token: "повторяющийся токен в имени",
  name_too_long: "имя слишком длинное",
  name_single_token: "только один токен в имени",
  name_not_capitalized: "имя без заглавной буквы",
  address_foreign_or_unstructured: "адрес неструктурированный/подозрительный",
  address_locality_unlisted_but_structured: "неизвестный населённый пункт, но адрес структурирован",
  address_foreign_city: "обнаружен иностранный город",
  address_too_short_or_no_letters: "адрес слишком короткий",
  duplicate_phone_in_db: "дубликат телефона в БД",
  test_psid: "тестовый PSID",
  rooms_implausible: "неправдоподобное количество комнат",
  signal_address_plausible_false: "адрес не распознан моделью",
  signal_name_realistic_false: "имя не выглядит реальным для модели",
  signal_phone_plausible_moldova_false: "телефон не выглядит moldovenesc для модели",
  signal_rooms_plausible_false: "количество комнат не выглядит правдоподобным для модели",
};

function humanizeReasons(reasons: string[]): string {
  const out: string[] = [];
  for (const r of reasons) {
    if (r.startsWith("verdict_probs:")) {
      out.push("modelul a evaluat leadul ca suspect (probabilitate ridicată)");
      continue;
    }
    if (r.startsWith("model_signal_")) {
      const key = r.replace("model_signal_", "").replace("_false", "");
      const label = REASON_LABELS[`signal_${key}_false`] || null;
      out.push(label || `semnal model: ${key}`);
      continue;
    }
    const key = r.split(":")[0];
    out.push(REASON_LABELS[key] || REASON_LABELS[r] || r);
  }
  return Array.from(new Set(out)).join(", ");
}

export async function summarizeLeadForTelegram(
  lead: LeadRow,
  eventType: "insert" | "update",
): Promise<string> {
const langName = "Russian";
  const system = `You are an assistant for the VentPrime sales team. Summarize a lead for a Telegram group. Output in Russian. Each detail on its own line with an icon:
👤 Клиент: <name>
📞 Телефон: <phone>
🛠️ Услуга: <установка вентиляции/консультация>
📍 Адрес: <address or не указан>
🏠 Количество комнат: <n or не указано>
📅 Дата: <date or не указана>
🕙 Время: <time or не указано>
🌐 Язык: <🇷🇴 Румынский / 🇬🇧 Английский / 🇷🇺 Русский>
⚠️ Качество лида: <verdict>
📊 Оценка доверия: <score>/100
📝 Заключение: <short reason why real/suspicious/fake/spam, citing quality_reasons/signals>
Be concise, no fluff, max 900 characters.`;
  const user = `Event: ${eventType}\nLead JSON:\n${JSON.stringify(lead)}`;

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
      let out = text.trim();
      // Drop stray lone emoji lines and collapse excessive blank lines.
      out = out.replace(/^\s*📝\s*$/gm, "").replace(/\n{3,}/g, "\n\n").trim();
      // Ensure a blank line before the quality section.
      out = out.replace(/\n⚠️/, "\n\n⚠️");

      // Extract any LLM-provided conclusion (possibly partial).
      const conclMatch = out.match(/📝\s*Concluzie:\s*([\s\S]*)$/i);
      const llmConcl = conclMatch ? conclMatch[1].trim() : "";
      // Remove conclusion from the body.
      out = out.replace(/\n*📝\s*Concluzie:[\s\S]*$/i, "").trim();

      // Use LLM conclusion only if it looks complete; otherwise use a clean human one.
      let finalConcl = llmConcl;
      if (
        !finalConcl ||
        finalConcl.length < 15 ||
        /,\s*$/.test(finalConcl) ||
        /suspicious 0/i.test(finalConcl)
      ) {
        let reasons: string[] = [];
        try {
          const parsed = JSON.parse(String(lead.quality_reasons || "[]"));
          if (Array.isArray(parsed)) reasons = parsed.map((x) => String(x));
        } catch {
          reasons = [];
        }
        const reasonText = reasons.length
          ? ` Motive: ${humanizeReasons(reasons)}.`
          : "";
        const verdictText =
          lead.quality_verdict === "likely_real"
            ? "Лид выглядит реальным."
            : lead.quality_verdict === "likely_fake"
              ? "Лид подозрителен на фальш/спам."
              : "Лид требует проверки.";
        finalConcl = `${verdictText}${reasonText}`;
      }

      out = `${out}\n\n📝 Concluzie: ${finalConcl}`;
      return out;
    }
  } catch (e) {
    console.error("[TelegramPhase] summarize failed", errInfo(e));
  }

  // Deterministic fallback.
  const langIcon =
    lead.language === "ru" ? "🇷🇺 Русский" : lead.language === "en" ? "🇬🇧 Английский" : "🇷🇴 Румынский";
  const intentLabel =
    lead.intent === "installation_request" ? "Установка вентиляции" : "Консультация";
  const lines: string[] = [];
  lines.push(`👤 Клиент: ${lead.full_name}`);
  lines.push(`📞 Телефон: ${lead.phone}`);
  lines.push(`🛠️ Услуга: ${intentLabel}`);
  lines.push(`📍 Адрес: ${lead.address || "не указан"}`);
  lines.push(
    `🏠 Количество комнат: ${lead.affected_rooms_count != null ? lead.affected_rooms_count : "не указано"}`,
  );
  lines.push(`📅 Дата: ${lead.preferred_install_date || "не указана"}`);
  lines.push(`🕙 Время: ${lead.preferred_install_time || "не указано"}`);
  lines.push(`🌐 Язык: ${langIcon}`);
  lines.push("");
  lines.push(`⚠️ Качество лида: ${lead.quality_verdict}`);
  lines.push(`📊 Оценка доверия: ${lead.quality_score}/100`);
  let reasons: string[] = [];
  try {
    const parsed = JSON.parse(String(lead.quality_reasons || "[]"));
    if (Array.isArray(parsed)) reasons = parsed.map((x) => String(x));
  } catch {
    reasons = [];
  }
  const reasonText = reasons.length ? ` Motive: ${humanizeReasons(reasons)}.` : "";
  lines.push("");
  lines.push(
    `📝 Concluzie: ${
      lead.quality_verdict === "likely_real"
        ? "Лид выглядит реальным."
        : lead.quality_verdict === "likely_fake"
          ? "Лид подозрителен на фальш/спам."
          : "Лид требует проверки."
    }${reasonText}`,
  );
  return lines.join("\n");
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

export async function resetTelegramPhase(leadSubmissionId: number): Promise<void> {
  try {
    await db
      .updateTable("lead_submissions")
      .set({ telegram_phase_submitted: 0, updated_at: new Date().toISOString() } as any)
      .where("id", "=", leadSubmissionId)
      .execute();
  } catch (e) {
    console.error("[TelegramPhase] reset failed", { leadSubmissionId, ...errInfo(e) });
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
    result.processed++;
    // If a Telegram message already exists for this lead, update it in place
    // instead of sending a new one.
    const hasExistingMessage = !!lead.telegram_message_id;
    const eventType: "insert" | "update" = hasExistingMessage
      ? "update"
      : "insert";
    try {
      const summary = await summarizeLeadForTelegram(lead, eventType);
      const header =
        eventType === "insert" || !hasExistingMessage
          ? "🆕 Новый лид"
          : "✏️ Лид обновлён";
      const text = `${header} #${lead.id}\n\n${summary}`;

      let messageId: string | null = lead.telegram_message_id ?? null;
      if (messageId) {
        try {
          await editTelegramMessage(messageId, text);
        } catch (editErr) {
          console.warn("[TelegramPhase] edit failed, falling back to send", {
            leadId: lead.id,
            messageId,
            ...errInfo(editErr),
          });
          // Edit failed (e.g. message deleted) - send a new one and store its id.
          const newId = await sendTelegramMessage(text);
          if (newId) messageId = newId;
        }
      } else {
        const newId = await sendTelegramMessage(text);
        if (newId) messageId = newId;
      }

      const updateSet: Record<string, unknown> = {
        telegram_phase_submitted: 1,
        updated_at: new Date().toISOString(),
      };
      if (messageId) updateSet.telegram_message_id = messageId;
      await db
        .updateTable("lead_submissions")
        .set(updateSet as any)
        .where("id", "=", lead.id)
        .execute();
      result.sent++;
    } catch (e) {
      result.failed++;
      console.error("[TelegramPhase] send failed", {
        leadId: lead.id,
        ...errInfo(e),
      });
      // Leave flag 0 so it retries next run.
    }
  }

  return result;
}