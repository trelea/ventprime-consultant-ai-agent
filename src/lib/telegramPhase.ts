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
  phone_not_moldova_format: "telefon în format non-Moldova",
  phone_md_prefix_invalid: "prefix telefon invalid",
  phone_repeated_digits: "cifre repetate în telefon",
  phone_sequential_digits: "cifre secvențiale în telefon",
  name_empty: "nume gol",
  name_no_vowels: "nume fără vocale",
  name_low_vowel_ratio: "nume cu raport de vocale scăzut",
  name_repeated_token: "token repetat în nume",
  name_too_long: "nume prea lung",
  name_single_token: "doar un singur token în nume",
  name_not_capitalized: "nume fără majusculă inițială",
  address_foreign_or_unstructured: "adresă nestructurată/suspectă",
  address_locality_unlisted_but_structured: "localitate nerecunoscută, dar adresă structurată",
  address_foreign_city: "oraș străin detectat",
  address_too_short_or_no_letters: "adresă prea scurtă",
  duplicate_phone_in_db: "telefon duplicat în DB",
  test_psid: "PSID de test",
  rooms_implausible: "număr de camere implauzibil",
  signal_address_plausible_false: "adresa nu a fost recunoscută de model",
  signal_name_realistic_false: "numele nu pare real pentru model",
  signal_phone_plausible_moldova_false: "telefonul nu pare moldovenesc pentru model",
  signal_rooms_plausible_false: "numărul de camere nu pare plauzibil pentru model",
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
  const langName = leadLanguageName(lead.language);
  const system = `You are an assistant for the VentPrime sales team. Summarize a lead for a Telegram group. Output in ${langName}. Each detail on its own line with an icon:
👤 Client: <name>
📞 Telefon: <phone>
🛠️ Serviciu: <installation/consultation>
📍 Adresă: <address or nespecificată>
🏠 Număr de camere: <n or nespecificat>
📅 Data: <date or nespecificată>
🕙 Ora: <time or nespecificată>
🌐 Limbă: <🇷🇴 Română / 🇬🇧 English / 🇷🇺 Русский>
⚠️ Calitatea lead-ului: <verdict>
📊 Scor de încredere: <score>/100
📝 Concluzie: <short reason why real/suspicious/fake/spam, citing quality_reasons/signals>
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
            ? "Lead pare real."
            : lead.quality_verdict === "likely_fake"
              ? "Lead suspect de fals/spam."
              : "Lead necesită verificare.";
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
    lead.language === "ru" ? "🇷🇺 Русский" : lead.language === "en" ? "🇬🇧 English" : "🇷🇴 Română";
  const intentLabel =
    lead.intent === "installation_request" ? "Instalare ventilație" : "Consultație";
  const lines: string[] = [];
  lines.push(`👤 Client: ${lead.full_name}`);
  lines.push(`📞 Telefon: ${lead.phone}`);
  lines.push(`🛠️ Serviciu: ${intentLabel}`);
  lines.push(`📍 Adresă: ${lead.address || "nespecificată"}`);
  lines.push(
    `🏠 Număr de camere: ${lead.affected_rooms_count != null ? lead.affected_rooms_count : "nespecificat"}`,
  );
  lines.push(`📅 Data: ${lead.preferred_install_date || "nespecificată"}`);
  lines.push(`🕙 Ora: ${lead.preferred_install_time || "nespecificată"}`);
  lines.push(`🌐 Limbă: ${langIcon}`);
  lines.push("");
  lines.push(`⚠️ Calitatea lead-ului: ${lead.quality_verdict}`);
  lines.push(`📊 Scor de încredere: ${lead.quality_score}/100`);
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
        ? "Lead pare real."
        : lead.quality_verdict === "likely_fake"
          ? "Lead suspect de fals/spam."
          : "Lead necesită verificare."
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
          ? "🆕 Lead nou"
          : "✏️ Lead actualizat";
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