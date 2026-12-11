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
  loadThread,
} from "../lib/sessions.js";
import { generateConversationSummaries } from "../lib/leadSummary.js";
import {
  sendTextMessage,
  sendQuickReplies,
  maskPsid,
} from "../lib/messengerSend.js";
import {
  applyLeadCaptureInput,
  asksWhatDataToSend,
  leadFormMessage,
  promptForStep,
} from "../lib/lead.js";
import type { LeadCaptureState } from "../lib/lead.js";
import {
  leadCaptures,
  leadContexts,
  clearLeadCapture,
} from "../state/messengerState.js";
import { markLeadSubmitted } from "../lib/leadSubmission.js";
import { linkMediaToMessage } from "../lib/incomingMedia.js";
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
  opts?: {
    leadSubmitted?: boolean;
    /** Intent picked via a UI control (quick-reply button) mid-capture. */
    explicitIntent?: "consultation" | "installation_request";
    /** chat_message_media ids from this turn's voice/image attachments. */
    mediaIds?: number[];
    /** STT model for this turn's voice transcript (mirrored to model_used). */
    transcriptionModel?: string | null;
  },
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
    initialPromptSent: !!state.initialPromptSent,
  };
  const result = await applyLeadCaptureInput(
    state,
    text,
    opts?.explicitIntent
      ? { explicitIntent: opts.explicitIntent }
      : undefined,
  );
  state.updatedAt = Date.now();
  leadCaptures.set(sessionId, state);

  const appendUser = async (t: string): Promise<void> => {
    const id = await appendMessage(
      sessionId,
      "user",
      t,
      opts?.transcriptionModel ?? null,
    ).catch(() => null);
    if (id && opts?.mediaIds?.length) {
      for (const mediaId of opts.mediaIds) {
        await linkMediaToMessage(mediaId, id).catch(() => {});
      }
    }
  };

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

  // A single first name ("Ion") counts as lead data, like a 2-4 word name.
  const trimmedText = text.trim();
  const wordCount = trimmedText.split(/\s+/).filter(Boolean).length;
  const looksLikeShortName =
    /^[\p{L}][\p{L}'\-\s]{2,60}$/u.test(trimmedText) &&
    wordCount >= 1 &&
    wordCount <= 4 &&
    !/\d/.test(text) &&
    !/^(salut|bună|buna|da|ok|bine|perfect|clar|sigur|mulțumesc|multumesc|mersi|hello|hi|privet|привет|здравствуйте|хорошо|ладно|конечно|ага|угу)$/i.test(
      trimmedText,
    );

  const shouldPassthrough =
    !result.done &&
    ((questionLike && !hasNewInvalid) ||
      (questionLike && hasNewInvalid && !dataLike) ||
      (!questionLike &&
        !progressed &&
        !hasNewInvalid &&
        !dataLike &&
        !looksLikeShortName));

  // Deterministic: the customer explicitly asks what data to send. In
  // "collecting" answer with the canonical form for the chosen intent
  // (resent only on this explicit ask; collected data is preserved); in
  // "awaiting_intent" answer with the choice prompt + intent buttons.
  // Never the free-form LLM, which is instructed not to list fields.
  if (asksWhatDataToSend(text) && !result.done && !hasNewInvalid) {
    const deterministicReply =
      state.step === "awaiting_intent"
        ? promptForStep(state).reply
        : leadFormMessage(
            state.lang,
            state.intent === "installation_request"
              ? "installation_request"
              : "consultation",
          );
    const deterministicQuickReplies = promptForStep(state).quickReplies;
    await appendUser(text);
    await appendMessage(
      sessionId,
      "assistant",
      deterministicReply,
      process.env.CHAT_MODEL || null,
    ).catch(() => {});
    if (deterministicQuickReplies?.length) {
      await sendQuickReplies(
        psid,
        deterministicReply,
        deterministicQuickReplies,
      ).catch((e) =>
        console.error("[Lead] data-asked form quick replies failed", {
          psid: maskPsid(psid),
          sessionId,
          ...errInfo(e),
        }),
      );
    } else {
      await sendTextMessage(psid, deterministicReply).catch((e) =>
        console.error("[Lead] data-asked form send failed", {
          psid: maskPsid(psid),
          sessionId,
          ...errInfo(e),
        }),
      );
    }
    console.log(
      "[Lead] capture_data_asked_form_sent " +
        JSON.stringify({
          ts: new Date().toISOString(),
          psid: maskPsid(psid),
          sessionId,
          intent: state.intent,
          step: state.step,
          initialPromptSentBefore: before.initialPromptSent,
        }),
    );
    return true;
  }

  // A reply built this turn because the intent was just resolved (canonical
  // form, or the single missing-field reminder) must not be dropped by the
  // conversational passthrough below: append it to the free-form answer.
  const pendingReply =
    !result.done &&
    result.reply?.trim() &&
    ((before.step === "awaiting_intent" && state.step === "collecting") ||
      // Mid-capture intent switch: the forced ask/form built this turn must
      // ride along with the conversational answer, not be dropped.
      result.intentSwitched)
      ? result.reply
      : null;

  // If user asked a question (or sent non-data chatter) during capture, answer
  // conversationally instead of looping on the missing-data prompt.
  if (shouldPassthrough) {
    const customerName = await getSessionCustomerName(sessionId).catch(
      () => null,
    );
    await appendUser(text);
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
      ...(state.intent !== "unknown"
        ? [
            `Intent already chosen: ${state.intent}. Do NOT ask again whether the customer wants a consultation or an installation request.`,
          ]
        : []),
      captured.length
        ? `Data already captured (do not ask again): ${captured.join(", ")}.`
        : "No lead data captured yet.",
      missing.length
        ? `Required contact data is still incomplete (${missing.join(", ")}), but the single form was already sent once: do NOT ask for name, phone, address, room count or day again, and do not repeat any missing-data list.`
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
        } else if (!state.initialPromptSent) {
          // Form never sent yet: sending it now is still correct.
          safeReply = promptForStep(state).reply;
          state.initialPromptSent = true;
        } else {
          // Whole reply was a commitment claim and the single form was
          // already sent: never resend the form, just acknowledge shortly.
          safeReply =
            state.lang === "ru"
              ? "Понял. Если есть вопросы, я здесь."
              : state.lang === "en"
                ? "Got it. If you have questions, I’m here."
                : "Am înțeles. Dacă aveți întrebări, sunt aici.";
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
      // The single form was already sent once at capture start: never append
      // a missing-data list (or any data request) to a conversational answer.
      // Exception: a reply built THIS turn when the intent was just resolved
      // (pendingReply) has not been sent yet, so append it now or it is lost.
      if (pendingReply && !safeReply.includes(pendingReply)) {
        safeReply = safeReply.trim()
          ? `${safeReply.trim()}\n\n${pendingReply}`
          : pendingReply;
      }
      await appendMessage(
        sessionId,
        "assistant",
        safeReply,
        process.env.CHAT_MODEL || null,
      ).catch(() => {});
      if (pendingReply && result.quickReplies?.length) {
        await sendQuickReplies(psid, safeReply, result.quickReplies).catch(
          (e) =>
            console.error("[Lead] capture passthrough quick replies failed", {
              psid: maskPsid(psid),
              sessionId,
              ...errInfo(e),
            }),
        );
      } else {
        await sendTextMessage(psid, safeReply).catch((e) =>
          console.error("[Lead] capture passthrough reply failed", {
            psid: maskPsid(psid),
            sessionId,
            ...errInfo(e),
          }),
        );
      }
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
  await appendUser(text);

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
        // submission uses location_address; the quality engine reads
        // `address` — map explicitly so address plausibility is scored
        // at insert time too (previously always evaluated as missing).
        address: result.submission.location_address ?? undefined,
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
      // Worker-readable conclusion of the whole conversation up to this
      // conversion, in all three languages. Generated once here and frozen
      // in its own columns; any failure degrades to nulls and must never
      // block the lead save below.
      const submissionFacts = result.submission;
      const conversationSummaries = await loadThread(sessionId, 40)
        .then((thread) =>
          generateConversationSummaries({
            messages: thread,
            facts: {
              intent: submissionFacts.intent,
              language: state.lang,
              affected_rooms_count:
                submissionFacts.affected_rooms_count ?? null,
              installation_rooms:
                submissionFacts.installation_rooms ?? null,
              address: submissionFacts.location_address ?? null,
              preferred_day:
                submissionFacts.preferred_install_weekday ||
                submissionFacts.preferred_install_date ||
                submissionFacts.preferred_install_notes ||
                null,
            },
          }),
        )
        .catch(() => ({ ro: null, ru: null, en: null }));
      console.log(
        "[Lead] conversation_summary_generated " +
          JSON.stringify({
            ts: new Date().toISOString(),
            psid: maskPsid(psid),
            sessionId,
            intent: result.submission.intent,
            has_ro: !!conversationSummaries.ro,
            has_ru: !!conversationSummaries.ru,
            has_en: !!conversationSummaries.en,
            lengths: {
              ro: conversationSummaries.ro?.length ?? 0,
              ru: conversationSummaries.ru?.length ?? 0,
              en: conversationSummaries.en?.length ?? 0,
            },
          }),
      );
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
        conversation_summary: conversationSummaries,
      };
      const leadValues = {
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
        conversation_summary_ro: conversationSummaries.ro,
        conversation_summary_ru: conversationSummaries.ru,
        conversation_summary_en: conversationSummaries.en,
        submitted_payload: JSON.stringify({
          ...submittedPayload,
          preferred_install_schedule: {
            date: result.submission.preferred_install_date ?? null,
            weekday: result.submission.preferred_install_weekday ?? null,
            time: result.submission.preferred_install_time ?? null,
            notes: result.submission.preferred_install_notes ?? null,
          },
        }),
      } as any;
      // lead_submissions is 1:1 with chat_sessions (UNIQUE index on
      // session_id): a repeat submit for the same session updates the
      // existing row instead of inserting a duplicate.
      const existingLead =
        dbSessionId != null
          ? await db
              .selectFrom("lead_submissions")
              .select("id")
              .where("session_id", "=", dbSessionId)
              .orderBy("id", "desc")
              .limit(1)
              .executeTakeFirst()
          : undefined;
      const inserted = existingLead
        ? await db
            .updateTable("lead_submissions")
            .set({
              ...leadValues,
              updated_at: new Date().toISOString(),
            })
            .where("id", "=", existingLead.id)
            .returning("id")
            .executeTakeFirst()
        : await db
            .insertInto("lead_submissions")
            .values(leadValues)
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
    // No schedule follow-up state: a preferred day is optional, stored when
    // volunteered, and never chased after submission.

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

  // Silent collection: an empty reply means "data noted, send nothing"
  // (form already sent once; no repeated lists while the customer sends
  // name/phone/etc. across separate messages).
  const hasReply = !!result.reply?.trim();
  if (hasReply) {
    await appendMessage(
      sessionId,
      "assistant",
      result.reply,
      process.env.CHAT_MODEL || null,
    ).catch(() => {});
  }

  if (hasReply && result.quickReplies?.length) {
    await sendQuickReplies(psid, result.reply, result.quickReplies).catch((e) =>
      console.error("[Lead] capture reply failed", {
        psid: maskPsid(psid),
        sessionId,
        step: state.step,
        ...errInfo(e),
      }),
    );
  } else if (hasReply) {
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
        silent: !hasReply,
      }),
  );
  return true;
}
