import { db } from "../db.js";
import { errInfo } from "../lib/utils.js";
import { looksLikeQuestion, hasLeadDataSignal } from "../lib/textHeuristics.js";
import {
  hasLeadCommitmentClaim,
  stripLeadCommitmentClaims,
  hasDanglingLeadQuestionPromise,
  stripDanglingLeadQuestionPromise,
} from "../lib/metaWebhook.js";
import { generateLeadAwareReply } from "../lib/leadReply.js";
import { assessLeadQuality } from "../lib/leadQuality.js";
import {
  appendMessage,
  getOrCreateSession,
  getSessionCustomerName,
} from "../lib/sessions.js";
import {
  sendTextMessage,
  sendQuickReplies,
  maskPsid,
} from "../lib/messengerSend.js";
import {
  applyLeadCaptureInput,
  promptForStep,
  missingReply,
} from "../lib/lead.js";
import type { LeadCaptureState } from "../lib/lead.js";
import {
  leadCaptures,
  leadContexts,
  clearLeadCapture,
} from "../state/messengerState.js";
import {
  getPendingSchedule,
  setPendingSchedule,
  clearPendingSchedule,
} from "../lib/pendingSchedule.js";
import { markLeadSubmitted } from "../lib/leadSubmission.js";
import { processTelegramPhaseQueue } from "../lib/telegramPhase.js";

/**
 * One lead-capture turn: extract EVERYTHING the customer has sent since the
 * capture started (one message or several), validate it in one pass, and
 * answer with only what is still missing or invalid. Once all data is
 * present, run the exact same funnel as before: quality check ->
 * lead_submissions -> confirmation.
 */
export async function handleLeadCaptureTurn(
  psid: string,
  sessionId: string,
  state: LeadCaptureState,
  text: string,
  opts?: { leadSubmitted?: boolean },
): Promise<boolean> {
  // markSeen/typing already sent by processMessengerBuffer.
  const before = {
    full_name: state.data.full_name,
    phone: state.data.phone,
    location_address: state.data.location_address,
    affected_rooms_count: state.data.affected_rooms_count,
    installation_rooms: state.data.installation_rooms,
    step: state.step,
    intent: state.intent,
  };
  const result = await applyLeadCaptureInput(state, text);
  state.updatedAt = Date.now();
  leadCaptures.set(sessionId, state);

  const progressed =
    result.done ||
    state.data.full_name !== before.full_name ||
    state.data.phone !== before.phone ||
    state.data.location_address !== before.location_address ||
    state.data.affected_rooms_count !== before.affected_rooms_count ||
    state.data.installation_rooms !== before.installation_rooms ||
    state.step !== before.step ||
    state.intent !== before.intent;
  const hasNewInvalid = (result.invalidFields?.length ?? 0) > 0;
  const questionLike = looksLikeQuestion(text);
  const dataLike = hasLeadDataSignal(text);

  const looksLikeShortName =
    /^[\p{L}][\p{L}'\-\s]{2,60}$/u.test(text.trim()) &&
    text.trim().split(/\s+/).length >= 2 &&
    text.trim().split(/\s+/).length <= 4 &&
    !/\d/.test(text);

  const shouldPassthrough =
    !result.done &&
    ((questionLike && !hasNewInvalid) ||
      (questionLike && hasNewInvalid && !dataLike) ||
      (!questionLike &&
        !progressed &&
        !hasNewInvalid &&
        !dataLike &&
        !looksLikeShortName));

  // If user asked a question (or sent non-data chatter) during capture, answer
  // conversationally instead of looping on the missing-data prompt.
  if (shouldPassthrough) {
    const customerName = await getSessionCustomerName(sessionId).catch(
      () => null,
    );
    await appendMessage(sessionId, "user", text, null).catch(() => {});
    const captured: string[] = [];
    if (state.data.full_name) captured.push(`name=${state.data.full_name}`);
    if (state.data.phone) captured.push(`phone=${state.data.phone}`);
    if (state.data.location_address)
      captured.push(`address=${state.data.location_address}`);
    if (typeof state.data.affected_rooms_count === "number")
      captured.push(`affected_rooms_count=${state.data.affected_rooms_count}`);
    if (state.data.installation_rooms)
      captured.push(`installation_rooms=${state.data.installation_rooms}`);
    const missing = result.missing ?? [];
    const extraFacts = [
      "Lead capture is in progress in this conversation.",
      captured.length
        ? `Data already captured (do not ask again): ${captured.join(", ")}.`
        : "No lead data captured yet.",
      missing.length
        ? `Data still missing (only ask for it if natural and needed, one clear question max, never repeat if already asked): ${missing.join(", ")}.`
        : "All required lead data is present.",
      "Answer the user's question first. Do not repeat the full data-request list.",
    ].join("\n");
    try {
      let safeReply = await generateLeadAwareReply({
        sessionId,
        cleaned: text,
        language: state.lang,
        customerName,
        leadSubmitted: !!opts?.leadSubmitted,
        leadIntent: state.intent,
        leadElapsedMinutes: null,
        leadCreatedAt: null,
        extraFacts,
      });
      if (hasDanglingLeadQuestionPromise(safeReply)) {
        safeReply = stripDanglingLeadQuestionPromise(safeReply) || safeReply;
        console.warn(
          "[Lead] dangling_promise_stripped_passthrough " +
            JSON.stringify({
              ts: new Date().toISOString(),
              psid: maskPsid(psid),
              sessionId,
            }),
        );
      }
      if (!opts?.leadSubmitted && hasLeadCommitmentClaim(safeReply)) {
        const stripped = stripLeadCommitmentClaims(safeReply);
        if (stripped) {
          safeReply = stripped;
        } else {
          // Whole reply was a commitment claim with no useful content.
          safeReply = promptForStep(state).reply;
        }
        console.warn(
          "[Lead] commitment_stripped_passthrough " +
            JSON.stringify({
              ts: new Date().toISOString(),
              psid: maskPsid(psid),
              sessionId,
              replacedWithPrompt: !stripped,
            }),
        );
      }
      // Ensure missing required fields are still asked, even during passthrough.
      const missingNow = result.missing ?? [];
      if (missingNow.length > 0) {
        const ask = missingReply(
          state.lang,
          missingNow,
          result.invalidFields ?? [],
        );
        safeReply = safeReply.trim() ? `${safeReply.trim()}\n\n${ask}` : ask;
      }
      await appendMessage(
        sessionId,
        "assistant",
        safeReply,
        process.env.CHAT_MODEL || null,
      ).catch(() => {});
      await sendTextMessage(psid, safeReply).catch((e) =>
        console.error("[Lead] capture passthrough reply failed", {
          psid: maskPsid(psid),
          sessionId,
          ...errInfo(e),
        }),
      );
      console.log(
        "[Lead] capture_passthrough_question",
        JSON.stringify({
          ts: new Date().toISOString(),
          psid: maskPsid(psid),
          sessionId,
          questionLike,
          dataLike,
          progressed,
          missing,
        }),
      );
    } catch (e) {
      console.error("[Lead] capture passthrough failed", {
        psid: maskPsid(psid),
        sessionId,
        ...errInfo(e),
      });
      return false;
    }
    return true;
  }

  // Save user message to history (capture-progress turns) so memory is preserved.
  await appendMessage(sessionId, "user", text, null).catch(() => {});

  if (result.done && result.submission) {
    const ctx = leadContexts.get(sessionId);
    console.log(
      "[Lead] form_submitted " +
        JSON.stringify({
          ts: new Date().toISOString(),
          channel: "messenger",
          psid: maskPsid(psid),
          sessionId,
          language: state.lang,
          ...result.submission,
          source: "messenger_chat",
        }),
    );

    // Medium validation (LLM) + store ALL leads in DB.
    // Duplicate phone check (same normalized number already in DB).
    let duplicatePhone = false;
    try {
      const { normalized } = (
        await import("../lib/moldovaValidators.js")
      ).validatePhone(result.submission.phone);
      const existing = await db
        .selectFrom("lead_submissions")
        .select("id")
        .where("phone_normalized", "=", normalized)
        .executeTakeFirst();
      duplicatePhone = !!existing;
    } catch (e) {
      console.error("[Lead] duplicate phone check failed:", e);
    }

    let quality;
    try {
      quality = await assessLeadQuality({
        ...result.submission,
        language: state.lang,
        trigger_user_text: ctx?.trigger_user_text,
        psid,
        duplicatePhone,
      });
    } catch (e) {
      quality = {
        verdict: "unknown" as const,
        confidence: null,
        reasons: ["quality_check_error"],
        signals: {},
        is_moldova_phone: false,
        phone_normalized: result.submission.phone,
        raw: e instanceof Error ? e.message : String(e),
      };
    }
    console.log(
      "[Lead] quality_check " +
        JSON.stringify({
          ts: new Date().toISOString(),
          psid: maskPsid(psid),
          sessionId,
          intent: result.submission.intent,
          verdict: quality.verdict,
          score: quality.score,
          hardFails: quality.hardFails,
          confidence: quality.confidence,
          is_real_quality: quality.verdict === "likely_real",
          is_moldova_phone: quality.is_moldova_phone,
          phone_normalized: quality.phone_normalized,
          signals: quality.signals,
          reasons: quality.reasons,
        }),
    );

    let leadSaved = false;
    try {
      const dbSessionId = await getOrCreateSession(
        sessionId,
        state.data.full_name || undefined,
      ).catch(() => null);
      const submittedPayload = {
        ts: new Date().toISOString(),
        channel: "messenger",
        psid,
        sessionId,
        session_db_id: dbSessionId,
        language: state.lang,
        customer_profile_name: await getSessionCustomerName(sessionId).catch(
          () => null,
        ),
        intent: result.submission.intent,
        full_name: result.submission.full_name,
        phone: result.submission.phone,
        phone_normalized: quality.phone_normalized,
        is_moldova_phone: quality.is_moldova_phone,
        address: result.submission.location_address ?? null,
        affected_rooms_count: result.submission.affected_rooms_count ?? null,
        installation_rooms: result.submission.installation_rooms ?? null,
        trigger_user_text: ctx?.trigger_user_text ?? null,
        trigger_reasons: ctx?.trigger_reasons ?? [],
        source: "messenger_chat",
        quality,
      };
      const inserted = await db
        .insertInto("lead_submissions")
        .values({
          session_id: dbSessionId,
          session_key: sessionId,
          channel: "messenger",
          psid,
          language: state.lang,
          customer_profile_name:
            (submittedPayload.customer_profile_name as string | null) ?? null,
          intent: result.submission.intent,
          full_name: result.submission.full_name,
          phone: result.submission.phone,
          phone_normalized: quality.phone_normalized,
          is_moldova_phone: quality.is_moldova_phone ? 1 : 0,
          address: result.submission.location_address ?? null,
          affected_rooms_count: result.submission.affected_rooms_count ?? null,
          preferred_install_date:
            result.submission.preferred_install_date ?? null,
          preferred_install_weekday:
            result.submission.preferred_install_weekday ?? null,
          preferred_install_time:
            result.submission.preferred_install_time ?? null,
          preferred_install_notes:
            result.submission.preferred_install_notes ?? null,
          preferred_install_updated_at:
            result.submission.preferred_install_date ||
            result.submission.preferred_install_time
              ? new Date().toISOString()
              : null,
          trigger_user_text: ctx?.trigger_user_text ?? null,
          trigger_reasons: JSON.stringify(ctx?.trigger_reasons ?? []),
          source: "messenger_chat",
          quality_verdict: quality.verdict,
          quality_score: quality.score,
          quality_confidence: quality.confidence,
          quality_reasons: JSON.stringify(quality.reasons),
          quality_signals: JSON.stringify(quality.signals),
          quality_raw: quality.raw,
          is_real_quality: quality.verdict === "likely_real" ? 1 : 0,
          submitted_payload: JSON.stringify({
            ...submittedPayload,
            preferred_install_schedule: {
              date: result.submission.preferred_install_date ?? null,
              weekday: result.submission.preferred_install_weekday ?? null,
              time: result.submission.preferred_install_time ?? null,
              notes: result.submission.preferred_install_notes ?? null,
            },
          }),
        } as any)
        .returning("id")
        .executeTakeFirst();
      console.log(
        "[Lead] db_saved " +
          JSON.stringify({
            ts: new Date().toISOString(),
            id: inserted?.id ?? null,
            psid: maskPsid(psid),
            sessionId,
            intent: result.submission.intent,
            verdict: quality.verdict,
            is_real_quality: quality.verdict === "likely_real",
          }),
      );
      markLeadSubmitted(sessionId);
      leadSaved = true;
      void processTelegramPhaseQueue(3).catch((e) =>
        console.error("[Lead] telegram phase process failed", e),
      );
    } catch (e) {
      console.error("[Lead] db_save_failed", {
        psid: maskPsid(psid),
        sessionId,
        intent: result.submission.intent,
        ...errInfo(e),
      });
    }

    if (!leadSaved) {
      const retryReply =
        state.lang === "ru"
          ? "Извините, произошла техническая ошибка, и я не смог сохранить заявку. Пожалуйста, отправьте номер телефона ещё раз одним сообщением — я сразу попробую снова."
          : state.lang === "en"
            ? "Sorry, there was a technical issue and I couldn't save your request. Please send your phone number again in one message and I'll try right away."
            : "Ne cerem scuze, a apărut o eroare tehnică și nu am putut salva solicitarea. Vă rog să trimiteți încă o dată numărul de telefon într-un mesaj, iar eu încerc din nou imediat.";
      await appendMessage(
        sessionId,
        "assistant",
        retryReply,
        process.env.CHAT_MODEL || null,
      ).catch(() => {});
      await sendTextMessage(psid, retryReply).catch((sendErr) =>
        console.error("[Lead] save-failed retry reply failed", {
          psid: maskPsid(psid),
          sessionId,
          ...errInfo(sendErr),
        }),
      );
      console.warn(
        "[Lead] confirmation_blocked_save_failed " +
          JSON.stringify({
            ts: new Date().toISOString(),
            psid: maskPsid(psid),
            sessionId,
            intent: result.submission.intent,
          }),
      );
      return true;
    }

    clearLeadCapture(sessionId);
    leadContexts.delete(sessionId);

    // Keep schedule follow-up alive after lead submission (installation only).
    if (
      result.submission?.intent === "installation_request" &&
      (result.scheduleFollowup === "clarify" ||
        result.scheduleFollowup === "ask")
    ) {
      const prev = getPendingSchedule(sessionId);
      setPendingSchedule(sessionId, {
        sessionId,
        leadSubmissionId: null, // resolved by getLatestLeadSubmission on next turn
        lang: state.lang,
        rawMessages:
          state.scheduleRawMessages && state.scheduleRawMessages.length > 0
            ? state.scheduleRawMessages.slice(-8)
            : prev?.rawMessages || [],
        lastResult: result.scheduleResult,
        updatedAt: Date.now(),
      });
    } else if (result.scheduleFollowup === "saved") {
      clearPendingSchedule(sessionId);
    }

    // If the customer bundled an extra question/note with the data that
    // completed capture, confirm the lead (deterministic) AND answer it.
    if (looksLikeQuestion(text)) {
      try {
        const customerName = await getSessionCustomerName(sessionId).catch(
          () => null,
        );
        let extraAnswer = await generateLeadAwareReply({
          sessionId,
          cleaned: text,
          language: state.lang,
          customerName,
          leadSubmitted: true,
          leadIntent: result.submission?.intent ?? state.intent,
          leadElapsedMinutes: 0,
          leadCreatedAt: new Date().toISOString(),
          extraFacts: [
            "The installation/consultation request details were just received and saved in this turn.",
            "Your confirmation that the data was received is already included; do not repeat it.",
            "Answer the customer's extra question/request from the same message directly and helpfully.",
            "Do not ask for contact details again. Do not repeat questions.",
          ].join("\n"),
        });
        if (hasDanglingLeadQuestionPromise(extraAnswer)) {
          extraAnswer =
            stripDanglingLeadQuestionPromise(extraAnswer) || extraAnswer;
        }
        if (extraAnswer.trim()) {
          result.reply = `${result.reply}\n\n${extraAnswer.trim()}`;
          console.log(
            "[Lead] capture_done_extra_question_answered " +
              JSON.stringify({
                ts: new Date().toISOString(),
                psid: maskPsid(psid),
                sessionId,
                intent: state.intent,
              }),
          );
        }
      } catch (e) {
        console.error("[Lead] capture_done extra-question answer failed", {
          psid: maskPsid(psid),
          sessionId,
          ...errInfo(e),
        });
        // Keep deterministic confirmation only.
      }
    }
  }

  await appendMessage(
    sessionId,
    "assistant",
    result.reply,
    process.env.CHAT_MODEL || null,
  ).catch(() => {});

  if (result.quickReplies?.length) {
    await sendQuickReplies(psid, result.reply, result.quickReplies).catch((e) =>
      console.error("[Lead] capture reply failed", {
        psid: maskPsid(psid),
        sessionId,
        step: state.step,
        ...errInfo(e),
      }),
    );
  } else {
    await sendTextMessage(psid, result.reply).catch((e) =>
      console.error("[Lead] capture reply failed", {
        psid: maskPsid(psid),
        sessionId,
        step: state.step,
        ...errInfo(e),
      }),
    );
  }

  console.log(
    "[Lead] capture_progress " +
      JSON.stringify({
        ts: new Date().toISOString(),
        psid: maskPsid(psid),
        sessionId,
        intent: state.intent,
        step: state.step,
        done: result.done,
        invalid: !!result.invalid,
        missing: result.missing ?? [],
        invalidFields: result.invalidFields ?? [],
        extractor: result.extractor ?? null,
        messageCount: state.rawMessages.length,
      }),
  );
  return true;
}
