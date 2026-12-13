import { db } from "../db.js";
import { errInfo } from "../lib/utils.js";
import { looksLikeQuestion } from "../lib/textHeuristics.js";
import {
  mentionsVentilationProblem,
  getProblemWelcomeMessage,
  getProblemWelcomePriceAppend,
  isPriceQueryText,
  INITIAL_PROBLEM_MEDIA_SLUGS,
} from "../lib/problemWelcome.js";
import { embedText } from "../lib/embeddings.js";
import { chatComplete, type ChatMessage } from "../lib/chat.js";
import { retrieveTopK } from "../retrieval.js";
import {
  detectLanguageSmart,
  asksAboutWindowType,
  regenerateWithoutWindowTypeQuestion,
  introducesUnpromptedKitchenHood,
  regenerateWithoutUnpromptedKitchenHood,
  userMentionedKitchenHood,
  isKitchenHoodChunk,
  normalizeDashes,
  userNeedsHoodTermClarification,
  replyClarifiesHoodTerm,
  regenerateWithHoodClarification,
} from "../lib/prompts.js";
// Direct import (bypasses the prompts.ts re-export barrel).
import {
  buildRuleBlocks,
  buildSessionFacts,
} from "../lib/prompt-rules/index.js";
import { isDrillingFacadeQuery } from "../lib/prompt-rules/match.js";
import { classifyDrillingFacadeIntent } from "../lib/drillingFacadeIntent.js";
import { chunkReply } from "../lib/messageChunking.js";
import {
  decideMessageStyle,
  isStyleDecisionEnabled,
  styleMaxChunks,
  styleSplitMinChars,
} from "../lib/messageStyleDecision.js";
import {
  normalizeContactLinks,
  hasContactHint,
  hasDanglingLeadQuestionPromise,
  stripDanglingLeadQuestionPromise,
  hasLeadCommitmentClaim,
  stripLeadCommitmentClaims,
  isValidReply,
  fallbackMessage,
} from "../lib/metaWebhook.js";
import {
  sendTextMessage,
  sendQuickReplies,
  sendMarkSeen,
  sendTypingOn,
  sendMediaAttachment,
  maskPsid,
} from "../lib/messengerSend.js";
import {
  detectLeadIntent,
  intentChoiceQuickReplies,
  isIntentChoiceOffer,
  startLeadCapture,
  promptForStep,
  isLateContactComplaint,
  buildLateContactReply,
  type LeadIntent,
} from "../lib/lead.js";
import { extractLeadFields } from "../lib/leadExtract.js";
import {
  extractPreferredInstallSchedule,
  looksLikeSchedulePreference,
  formatScheduleForHuman,
  buildScheduleSavedMessage,
  buildScheduleUpdatedMessage,
  buildScheduleNoPreferenceMessage,
} from "../lib/leadSchedule.js";
import { decideLeadIntentFallback } from "../lib/leadIntentDecision.js";
import { getMediaCandidates } from "../lib/media.js";
import { decideMediaSend } from "../lib/mediaDecision.js";
import { rerank } from "../lib/rerank.js";
import {
  loadThread,
  appendMessage,
  getOrCreateSession,
  getSessionCustomerName,
  messengerSessionKey,
} from "../lib/sessions.js";
import {
  leadCaptures,
  sentMediaGroups,
  leadContexts,
  getLeadCapture,
  clearLeadCapture,
  getTurnCoordinator,
  setTurnFireHandler,
  type TurnCoordinator,
} from "../state/messengerState.js";
import {
  getLatestLeadSubmission,
  getLeadElapsedMinutes,
  updateLeadSubmissionSchedule,
  updateLeadSubmission,
} from "../lib/leadSubmission.js";
import { handleLeadCaptureTurn } from "./messengerLeadCapture.js";
import {
  linkMediaToMessage,
  mediaTextLimit,
  stripUserMediaBlocks,
} from "../lib/incomingMedia.js";
// Debounce timers (memory coordinator) and DO alarms route here.
setTurnFireHandler((psid, coord) => processMessengerBuffer(psid, coord));

export async function processMessengerBuffer(
  psid: string,
  coordinator?: TurnCoordinator,
): Promise<void> {
  const coord = coordinator ?? getTurnCoordinator();
  const taken = await coord.takeBuffer(psid);
  if (!taken) {
    console.warn("[Messenger] processMessengerBuffer: no buffer found", {
      psid: maskPsid(psid),
    });
    return;
  }
  const buf = taken.snapshot;
  const settle = taken.settle;
  console.log("[Messenger] processMessengerBuffer start", {
    psid: maskPsid(psid),
    textCount: buf.texts.length,
    totalChars: buf.texts.reduce((n, t) => n + t.length, 0),
  });
  try {
    const combined = buf.texts.join(" ").trim();
    if (!combined) {
      console.warn("[Messenger] processMessengerBuffer: empty combined text", {
        psid: maskPsid(psid),
      });
      settle();
      return;
    }

    void sendMarkSeen(psid);
    void sendTypingOn(psid);

    const cleaned = combined.replace(/[\u0000-\u001F\u007F]/g, "").trim();
    // Same media-scaled budget as the per-event gate (messengerEvents):
    // a multi-photo turn legitimately exceeds the old flat 4000 here too.
    const textLimit = buf.mediaLinks?.length
      ? mediaTextLimit(buf.mediaLinks.length)
      : 4000;
    if (!cleaned || cleaned.length > textLimit) {
      console.warn(
        "[Messenger] processMessengerBuffer: invalid cleaned text length",
        {
          psid: maskPsid(psid),
          cleanedLen: cleaned.length,
        },
      );
      await sendTextMessage(psid, "Te rog trimite un mesaj mai scurt.");
      return;
    }

    const sessionId = messengerSessionKey(psid);

    // Link this turn's incoming-media rows (voice transcripts etc.) to the
    // chat_messages row written for the user turn — whichever branch below
    // appends it. The link is best-effort: the transcript text itself is
    // already persisted as the message content.
    let mediaLinked = false;
    const linkPendingMedia = async (
      messageId: number | null,
    ): Promise<void> => {
      if (mediaLinked || !messageId || !buf.mediaLinks?.length) return;
      mediaLinked = true;
      for (const link of buf.mediaLinks) {
        await linkMediaToMessage(link.mediaId, messageId).catch(() => {});
      }
    };

    // Model that produced this turn's non-text content (voice transcript
    // and/or image description), mirrored into chat_messages.model_used.
    const turnModel = buf.transcriptionModel ?? buf.visionModel;
    // Customer's own words only (no <user_media> machine descriptions).
    // Used for language detection and every keyword heuristic / lead
    // sub-call below; the full text (with descriptions) still goes to the
    // main prompt, retrieval, and chat history.
    const cleanedForLang = stripUserMediaBlocks(cleaned)
      .replace(/\s+/g, " ")
      .trim();

    // In-chat lead capture: one-shot data collection. The customer may send
    // ALL requested data in one message or across several; the debounce above
    // merges bursts so we extract + validate everything in a single pass.
    const latestLead = await getLatestLeadSubmission(sessionId);
    const leadSubmitted = !!latestLead;
    const leadElapsedMinutes = getLeadElapsedMinutes(latestLead?.created_at);
    const lateContactComplaint = isLateContactComplaint(cleanedForLang);
    let activeCapture = getLeadCapture(sessionId);
    if (activeCapture && leadSubmitted) {
      clearLeadCapture(sessionId);
      activeCapture = null;
    }

    // Status complaint: "nobody called / 60 minutes passed". Never re-register,
    // never ask for data again, never assume a system/data error.
    if (lateContactComplaint && leadSubmitted) {
      const language = await detectLanguageSmart(cleanedForLang || cleaned);
      const reply = buildLateContactReply({
        lang: language,
        leadSubmitted: true,
        elapsedMinutes: leadElapsedMinutes,
      });
      console.log(
        "[Lead] late_contact_complaint_handled " +
          JSON.stringify({
            ts: new Date().toISOString(),
            psid: maskPsid(psid),
            sessionId,
            language,
            elapsedMinutes: leadElapsedMinutes,
            createdAt: latestLead?.created_at ?? null,
          }),
      );
      const _uid = await appendMessage(
        sessionId,
        "user",
        cleaned,
        turnModel,
      ).catch(() => null);
      await linkPendingMedia(_uid);
      await appendMessage(
        sessionId,
        "assistant",
        reply,
        process.env.CHAT_MODEL || null,
      ).catch(() => {});
      await sendTextMessage(psid, reply).catch((e) =>
        console.error("[Lead] late-contact reply failed", {
          psid: maskPsid(psid),
          sessionId,
          ...errInfo(e),
        }),
      );
      return;
    }

    if (lateContactComplaint && !leadSubmitted && !activeCapture) {
      const language = await detectLanguageSmart(cleanedForLang || cleaned);
      const reply = buildLateContactReply({
        lang: language,
        leadSubmitted: false,
        elapsedMinutes: null,
      });
      console.log(
        "[Lead] late_contact_complaint_no_lead " +
          JSON.stringify({
            ts: new Date().toISOString(),
            psid: maskPsid(psid),
            sessionId,
            language,
          }),
      );
      const _uid = await appendMessage(
        sessionId,
        "user",
        cleaned,
        turnModel,
      ).catch(() => null);
      await linkPendingMedia(_uid);
      await appendMessage(
        sessionId,
        "assistant",
        reply,
        process.env.CHAT_MODEL || null,
      ).catch(() => {});
      await sendTextMessage(psid, reply).catch((e) =>
        console.error("[Lead] late-contact no-lead reply failed", {
          psid: maskPsid(psid),
          sessionId,
          ...errInfo(e),
        }),
      );
      return;
    }

    // Post-submit data correction: user may correct name/phone/address/rooms after submission.
    if (
      leadSubmitted &&
      !activeCapture &&
      latestLead &&
      cleanedForLang &&
      !looksLikeQuestion(cleanedForLang)
    ) {
      try {
        const langCorr = await detectLanguageSmart(cleanedForLang || cleaned);
        const langNorm = (
          langCorr === "ru" || langCorr === "en" ? langCorr : "ro"
        ) as "ro" | "ru" | "en";
        const extracted = await extractLeadFields({
          intent: (latestLead.intent === "installation_request"
            ? "installation_request"
            : "consultation") as any,
          lang: langNorm,
          messages: [cleanedForLang],
        });
        const f = extracted.fields || {};
        const hasCorrection =
          !!f.full_name ||
          !!f.phone ||
          !!f.location_address ||
          typeof f.affected_rooms_count === "number";
        if (hasCorrection) {
          // A preferred day volunteered in the same message ("săptămâna
          // viitoare, 3 camere") is stored on the SAME request too, as
          // flexibly as written — no clarification, no new request.
          let scheduleFields: {
            date?: string | null;
            weekday?: string | null;
            time?: string | null;
            notes?: string | null;
          } = {};
          if (
            latestLead.intent === "installation_request" &&
            looksLikeSchedulePreference(cleanedForLang)
          ) {
            try {
              const sr = await extractPreferredInstallSchedule({
                messages: [cleanedForLang],
                lang: langNorm,
              });
              if (sr.status === "valid" || sr.status === "partial") {
                scheduleFields = {
                  date: sr.date ?? undefined,
                  weekday: sr.weekday ?? undefined,
                  time: sr.time ?? undefined,
                  notes: sr.notes ?? undefined,
                };
              } else if (sr.status === "no_preference") {
                scheduleFields = { notes: sr.notes || "fara preferinta" };
              }
              // invalid / not_schedule: ignore silently (optional field)
            } catch (e) {
              console.error("[Lead] correction schedule capture failed", {
                psid: maskPsid(psid),
                sessionId,
                ...errInfo(e),
              });
            }
          }
          await updateLeadSubmission({
            sessionKey: sessionId,
            leadSubmissionId: latestLead.id,
            full_name: f.full_name ?? undefined,
            phone: f.phone ?? undefined,
            address: f.location_address ?? undefined,
            affected_rooms_count: f.affected_rooms_count ?? undefined,
            ...scheduleFields,
          });
          const reply =
            langNorm === "ru"
              ? "Готово, обновил данные вашей заявки. Специалист свяжется с вами по телефону."
              : langNorm === "en"
                ? "Done, I've updated your request details. Our specialist will contact you by phone."
                : "Gata, am actualizat datele solicitării. Specialistul vă va contacta telefonic.";
          const _uid = await appendMessage(
            sessionId,
            "user",
            cleaned,
            turnModel,
          ).catch(() => null);
          await linkPendingMedia(_uid);
          await appendMessage(
            sessionId,
            "assistant",
            reply,
            process.env.CHAT_MODEL || null,
          ).catch(() => {});
          await sendTextMessage(psid, reply).catch((e) =>
            console.error("[Lead] correction reply failed", {
              psid: maskPsid(psid),
              sessionId,
              ...errInfo(e),
            }),
          );
          return;
        }
      } catch (e) {
        console.error("[Lead] correction detection failed", {
          psid: maskPsid(psid),
          sessionId,
          ...errInfo(e),
        });
      }
    }

    // Post-submit preferred day: only when the customer volunteers one.
    // Stored on the existing lead as flexibly as written (a relative day
    // without time is complete). No pending state, no clarification, no
    // insistence: invalid/not_schedule falls through to normal conversation.
    if (
      leadSubmitted &&
      !activeCapture &&
      latestLead &&
      cleanedForLang &&
      latestLead.intent === "installation_request" &&
      looksLikeSchedulePreference(cleanedForLang)
    ) {
      try {
        const languageSched = await detectLanguageSmart(
          cleanedForLang || cleaned,
        );
        const langSched = (
          languageSched === "ru" || languageSched === "en"
            ? languageSched
            : "ro"
        ) as "ro" | "ru" | "en";
        const existingSchedule =
          latestLead.preferred_install_date ||
          latestLead.preferred_install_weekday ||
          latestLead.preferred_install_time
            ? {
                date: latestLead.preferred_install_date,
                weekday: latestLead.preferred_install_weekday,
                time: latestLead.preferred_install_time,
              }
            : null;
        const contextMessages: string[] = [];
        if (existingSchedule) {
          const parts = [
            existingSchedule.weekday,
            existingSchedule.date,
            existingSchedule.time,
          ]
            .filter(Boolean)
            .join(" ");
          contextMessages.push(`[Preferință deja salvată: ${parts}]`);
        }
        const scheduleResult = await extractPreferredInstallSchedule({
          messages: [...contextMessages, cleanedForLang],
          lang: langSched,
        });

        let replySched = "";
        if (
          scheduleResult.status === "valid" ||
          scheduleResult.status === "partial"
        ) {
          const hasUsable =
            scheduleResult.date ||
            scheduleResult.weekday ||
            scheduleResult.time ||
            scheduleResult.notes;
          if (hasUsable) {
            await updateLeadSubmission({
              sessionKey: sessionId,
              leadSubmissionId: latestLead.id,
              date: scheduleResult.date ?? undefined,
              weekday: scheduleResult.weekday ?? undefined,
              time: scheduleResult.time ?? undefined,
              notes: scheduleResult.notes ?? undefined,
            });
            const whenDisplay = formatScheduleForHuman(
              {
                date: scheduleResult.date,
                weekday: scheduleResult.weekday,
                time: scheduleResult.time,
              },
              langSched,
            ).trim();
            replySched = whenDisplay
              ? existingSchedule
                ? buildScheduleUpdatedMessage(langSched, scheduleResult)
                : buildScheduleSavedMessage(langSched, scheduleResult)
              : langSched === "ru"
                ? `Отметили: ${scheduleResult.notes}. Остальные детали обсудим по телефону.`
                : langSched === "en"
                  ? `Noted: ${scheduleResult.notes}. We’ll agree the details by phone.`
                  : `Am notat: ${scheduleResult.notes}. Detaliile le stabilim împreună la telefon.`;
          }
        } else if (scheduleResult.status === "no_preference") {
          await updateLeadSubmissionSchedule({
            sessionKey: sessionId,
            leadSubmissionId: latestLead.id,
            date: null,
            weekday: null,
            time: null,
            notes: scheduleResult.notes || "fara preferinta",
          });
          replySched = buildScheduleNoPreferenceMessage(langSched);
        }
        // invalid / not_schedule: fall through silently (optional field).

        if (replySched) {
          const _uid = await appendMessage(
            sessionId,
            "user",
            cleaned,
            turnModel,
          ).catch(() => null);
          await linkPendingMedia(_uid);
          await appendMessage(
            sessionId,
            "assistant",
            replySched,
            process.env.CHAT_MODEL || null,
          ).catch(() => {});
          await sendTextMessage(psid, replySched).catch((e) =>
            console.error("[Lead] schedule update reply failed", {
              psid: maskPsid(psid),
              sessionId,
              leadSubmissionId: latestLead.id,
              ...errInfo(e),
            }),
          );
          console.log(
            "[Lead] schedule_update " +
              JSON.stringify({
                ts: new Date().toISOString(),
                psid: maskPsid(psid),
                sessionId,
                leadSubmissionId: latestLead.id,
                status: scheduleResult.status,
                date: scheduleResult.date,
                weekday: scheduleResult.weekday,
                time: scheduleResult.time,
                reason: scheduleResult.reason,
              }),
          );
          return;
        }
      } catch (e) {
        console.error("[Lead] post-submit schedule capture failed", {
          psid: maskPsid(psid),
          sessionId,
          ...errInfo(e),
        });
        // fall through to normal conversation
      }
    }

    if (activeCapture) {
      const handled = await handleLeadCaptureTurn(
        psid,
        sessionId,
        activeCapture,
        cleaned,
        {
          leadSubmitted,
          mediaIds: buf.mediaLinks.map((l) => l.mediaId),
          transcriptionModel: turnModel,
        },
      );
      if (handled) return;
      // Fall through to normal conversational answer (question asked during capture).
    }

    const thread = await loadThread(sessionId, 14);

    // Photo-only turn: no customer words to detect from — fall back to the
    // last user thread text (also stripped of media blocks), else RO.
    const langSource =
      cleanedForLang ||
      stripUserMediaBlocks(
        String(
          [...thread].reverse().find((m) => m.role === "user")?.content ?? "",
        ),
      ).trim();
    let language = langSource ? await detectLanguageSmart(langSource) : "ro";

    // LLM-classified intent for drilling/facade integrity (robust to paraphrases).
    // Computed once per turn and reused for prompt rules + media override.
    const historyForDrilling = thread
      .map((m: any) => String(m?.content ?? ""))
      .join(" ");
    const drillingFacadeIntent = await classifyDrillingFacadeIntent(
      cleanedForLang || cleaned,
      historyForDrilling,
    );

    // Customer-requested exact welcome message on the first turn when the
    // client mentions condensation/humidity/mold/lack of fresh air.
    // Deterministic guard: bypasses the LLM so the wording stays verbatim.
    // Language-specific text (ro/ru/en) selected from problemWelcome map.
    // Send the welcome message on EVERY first interaction of a new session.
    const isFirstTurn = thread.length === 0;
    if (isFirstTurn) {
      let welcomeText = getProblemWelcomeMessage(language);
      if (isPriceQueryText(cleanedForLang || cleaned)) {
        welcomeText = `${welcomeText}\n\n${getProblemWelcomePriceAppend(language)}`;
      }

      const _uid = await appendMessage(
        sessionId,
        "user",
        cleaned,
        turnModel,
      ).catch(() => null);
      await linkPendingMedia(_uid);
      await appendMessage(
        sessionId,
        "assistant",
        welcomeText,
        process.env.CHAT_MODEL || null,
      ).catch(() => {});
      await sendTextMessage(psid, welcomeText).catch((e) =>
        console.error("[Messenger] problem welcome send failed", {
          psid: maskPsid(psid),
          sessionId,
          ...errInfo(e),
        }),
      );

      // Automatically send the two initial photos (problem + installed result),
      // unless they were already sent in this session.
      try {
        void sendTypingOn(psid);
        const custName = await getSessionCustomerName(sessionId);
        const dbSessionId = await getOrCreateSession(
          sessionId,
          custName,
        ).catch(() => null);
        const sent = sentMediaGroups.get(sessionId) ?? new Set<number>();
        for (const slug of INITIAL_PROBLEM_MEDIA_SLUGS) {
          const group = await db
            .selectFrom("media_groups")
            .select(["id", "slug"])
            .where("slug", "=", slug)
            .executeTakeFirst();
          if (!group) continue;

          // Skip if already sent in this session.
          let alreadySent = sent.has(group.id);
          if (!alreadySent && dbSessionId) {
            const existing = await db
              .selectFrom("chat_session_media_sends")
              .select("id")
              .where("session_id", "=", dbSessionId)
              .where("group_id", "=", group.id)
              .executeTakeFirst();
            if (existing) alreadySent = true;
          }
          if (alreadySent) continue;

          const i18n = await db
            .selectFrom("media_group_i18n")
            .select(["title"])
            .where("group_id", "=", group.id)
            .where("language", "=", language)
            .executeTakeFirst();
          const title = i18n?.title ?? slug;

          const assets = await db
            .selectFrom("media_assets")
            .select(["id", "public_url", "media_type"])
            .where("group_id", "=", group.id)
            .orderBy("id", "asc")
            .execute();

          let sentAny = false;
          for (const a of assets.slice(0, 2)) {
            try {
              await sendMediaAttachment(
                psid,
                a.media_type === "video" ? "video" : "image",
                a.public_url,
              );
              sentAny = true;
            } catch (e) {
              console.error("[Messenger] initial problem media send failed", {
                psid: maskPsid(psid),
                sessionId,
                groupId: group.id,
                assetId: a.id,
                ...errInfo(e),
              });
            }
          }

          if (sentAny) {
            sent.add(group.id);
            sentMediaGroups.set(sessionId, sent);
            if (dbSessionId) {
              try {
                await db
                  .insertInto("chat_session_media_sends")
                  .values({
                    session_id: dbSessionId,
                    group_id: group.id,
                    asset_ids: JSON.stringify(assets.map((a) => a.id)),
                    title,
                    reason: "initial_problem_welcome",
                    score: 0,
                  })
                  .execute();
              } catch (e) {
                console.error(
                  "[Messenger] initial problem media tracking failed",
                  {
                    psid: maskPsid(psid),
                    sessionId,
                    groupId: group.id,
                    ...errInfo(e),
                  },
                );
              }
            }
            // Small humanized delay between the two photos.
            await new Promise((r) => setTimeout(r, 700));
          }
        }
      } catch (mediaErr) {
        console.error("[Messenger] initial problem media flow failed", {
          psid: maskPsid(psid),
          sessionId,
          ...errInfo(mediaErr),
        });
      }

      return;
    }

    const lastAssistantText = [...thread]
      .reverse()
      .find((m) => m.role === "assistant")?.content
      ? String(
          [...thread].reverse().find((m) => m.role === "assistant")?.content ??
            "",
        ).slice(0, 800)
      : "";

    const customerName = await getSessionCustomerName(sessionId);

    let safeReply: string;
    let styleDecisionResult: Awaited<
      ReturnType<typeof decideMessageStyle>
    > | null = null;
    let approvedMedia: Array<{
      group_id: number;
      title: string;
      reason: string;
      score: number | null;
      assets: {
        id: number;
        public_url: string;
        media_type: "image" | "video";
      }[];
    }> = [];
    let mediaDecisionCaption = "";
    try {
      const { embedding } = await embedText(cleaned);

      // Retrieve candidate media (data only). LLM decides whether/what to send.
      try {
        // Skip media during lead capture / consultation-request stage (final funnel step).
        const earlyLead = detectLeadIntent({
          userText: cleanedForLang,
          previousAssistantText: lastAssistantText,
          language,
        });
        const activeLeadCapture = getLeadCapture(sessionId);
        const skipMediaForLead = Boolean(activeLeadCapture) || earlyLead.isLead;
        if (skipMediaForLead) {
          console.log(
            "[Media] skipped (lead stage)",
            JSON.stringify({
              psid: maskPsid(psid),
              sessionId,
              isLead: earlyLead.isLead,
              intent: earlyLead.intent,
              reasons: earlyLead.reasons,
              hasActiveCapture: Boolean(activeLeadCapture),
            }),
          );
        } else {
          // Build a context-aware media query so follow-ups like "da, arată" still match the topic.
          const recentForMedia = thread
            .slice(-4)
            .map((m) => `${m.role}: ${String(m.content ?? "").slice(0, 240)}`)
            .join("\n");
          const mediaQueryText = [recentForMedia, `user: ${cleaned}`]
            .filter(Boolean)
            .join("\n")
            .slice(0, 1200);
          let mediaEmbedding = embedding;
          if (mediaQueryText && mediaQueryText !== cleaned) {
            try {
              mediaEmbedding = (await embedText(mediaQueryText)).embedding;
            } catch (e) {
              console.error(
                "[Media] context embedding failed, using message embedding:",
                e,
              );
            }
          }

          const mediaCandidates = await getMediaCandidates({
            queryEmbedding: mediaEmbedding,
            queryText: mediaQueryText,
            language,
            maxGroups: 4,
            maxAssetsPerGroup: 2,
          });

          const sent = sentMediaGroups.get(sessionId) ?? new Set<number>();
          try {
            const sentRows = await db
              .selectFrom("chat_session_media_sends")
              .innerJoin(
                "chat_sessions",
                "chat_sessions.id",
                "chat_session_media_sends.session_id",
              )
              .select("chat_session_media_sends.group_id")
              .where("chat_sessions.session_key", "=", sessionId)
              .execute();
            for (const r of sentRows) sent.add(r.group_id);
          } catch {}

          const candidatesForDecision = mediaCandidates.map((c) => ({
            ...c,
            already_sent: sent.has(c.group_id),
          }));

          const recentMedia: Array<{ title: string; reason: string | null }> =
            [];
          try {
            const rows = await db
              .selectFrom("chat_session_media_sends")
              .innerJoin(
                "chat_sessions",
                "chat_sessions.id",
                "chat_session_media_sends.session_id",
              )
              .select([
                "chat_session_media_sends.title",
                "chat_session_media_sends.reason",
              ])
              .where("chat_sessions.session_key", "=", sessionId)
              .orderBy("chat_session_media_sends.created_at", "desc")
              .limit(5)
              .execute();
            recentMedia.push(
              ...rows.map((r) => ({
                title: r.title ?? "media",
                reason: r.reason ?? null,
              })),
            );
          } catch {}

          if (candidatesForDecision.length > 0) {
            const lastAssistant = [...thread]
              .reverse()
              .find((m) => m.role === "assistant");
            const contextForDecision = [
              ...thread
                .slice(-4)
                .map(
                  (m) => `${m.role}: ${String(m.content ?? "").slice(0, 220)}`,
                ),
              `user: ${cleaned}`,
            ]
              .join("\n")
              .slice(0, 1200);

            const decision = await decideMediaSend({
              language,
              userText: contextForDecision,
              assistantReply: lastAssistant
                ? String(lastAssistant.content ?? "").slice(0, 500)
                : "",
              recentMessages: thread.slice(-8).map((m) => ({
                role: (m.role === "assistant" ? "assistant" : "user") as
                  | "user"
                  | "assistant",
                content: String(m.content ?? "").slice(0, 500),
              })),
              candidates: candidatesForDecision.map((c) => ({
                group_id: c.group_id,
                slug: c.slug,
                title: c.title,
                description: c.description,
                score: c.score,
                already_sent: c.already_sent,
                assets: c.assets.map((a) => ({
                  id: a.id,
                  media_type: a.media_type,
                  language: a.language,
                })),
              })),
              alreadySent: recentMedia,
            });
            console.log("[MediaDecision]", JSON.stringify(decision));

            if (decision.send_media) {
              const allowed = new Set(decision.group_ids);
              let remaining = Math.max(0, Math.min(decision.max_assets, 2));
              for (const c of candidatesForDecision) {
                if (!allowed.has(c.group_id) || remaining <= 0) continue;
                const take = Math.max(0, Math.min(c.assets.length, remaining));
                if (take <= 0) continue;
                remaining -= take;
                approvedMedia.push({
                  group_id: c.group_id,
                  title: c.title,
                  reason: decision.reason,
                  score: c.score,
                  assets: c.assets.slice(0, take).map((a) => ({
                    id: a.id,
                    public_url: a.public_url,
                    media_type: a.media_type,
                  })),
                });
              }
              mediaDecisionCaption = decision.user_caption || "";
            }
          }
          // Deterministic override: drilling/facade-integrity questions always
          // get the clean core-drilling group (inside + outside) photos,
          // regardless of the LLM media decision.
          try {
            if (drillingFacadeIntent) {
              const combinedDrillingText = `${cleaned} ${(thread as any[])
                .slice(-3)
                .map((m: any) => String(m?.content ?? ""))
                .join(" ")}`;
              const wantsExteriorDrilling = /exterior|afară|afara|snaруж|outside|fațad|fatad|fasad|фасад/i.test(
                combinedDrillingText,
              );
              const wantsInteriorDrilling = /interior|înăuntru|inăuntru|vnutr|inside|din cameră|din camera/i.test(
                combinedDrillingText,
              );
              const explicitImageDrillingRequest = /poz[aă]|imagine|foto|photo|picture|detali/i.test(
                combinedDrillingText,
              );
              const photoGroup = await db
                .selectFrom("media_groups")
                .selectAll()
                .where("slug", "=", "5_clean_core_drilling_wall_facade")
                .executeTakeFirst();
              const videoGroup = await db
                .selectFrom("media_groups")
                .selectAll()
                .where("slug", "=", "8_clean_drilling_interior_to_exterior")
                .executeTakeFirst();
              if (photoGroup) {
                const photoI18n = await db
                  .selectFrom("media_group_i18n")
                  .selectAll()
                  .where("group_id", "=", photoGroup.id)
                  .where("language", "=", ["ro", "ru", "en"].includes(language)
                    ? language
                    : "ro")
                  .executeTakeFirst();
                const photoAssets = await db
                  .selectFrom("media_assets")
                  .selectAll()
                  .where("group_id", "=", photoGroup.id)
                  .orderBy("id", "asc")
                  .execute();
                const videoAlreadySelected = videoGroup
                  ? approvedMedia.some((c) => c.group_id === videoGroup.id)
                  : false;
                if (videoAlreadySelected && videoGroup && photoAssets.length > 0) {
                  // When the media decision already found the process video relevant,
                  // send one key drilling photo together with that video instead of
                  // the two static photos, so the user also sees the real process.
                  const videoI18n = await db
                    .selectFrom("media_group_i18n")
                    .selectAll()
                    .where("group_id", "=", videoGroup.id)
                    .where("language", "=", ["ro", "ru", "en"].includes(language)
                      ? language
                      : "ro")
                    .executeTakeFirst();
                  const videoAssets = await db
                    .selectFrom("media_assets")
                    .selectAll()
                    .where("group_id", "=", videoGroup.id)
                    .orderBy("id", "asc")
                    .execute();
                  const photoIndex =
                    wantsExteriorDrilling && photoAssets.length > 1 ? 1 : 0;
                  const chosenPhoto = photoAssets[photoIndex];
                  const pickedPhoto = chosenPhoto
                    ? [
                        {
                          id: chosenPhoto.id,
                          public_url: chosenPhoto.public_url,
                          media_type: (chosenPhoto.media_type === "video"
                            ? "video"
                            : "image") as "image" | "video",
                        },
                      ]
                    : [];
                  const pickedVideo = videoAssets.slice(0, 1).map((a) => ({
                    id: a.id,
                    public_url: a.public_url,
                    media_type: (a.media_type === "video"
                      ? "video"
                      : "image") as "image" | "video",
                  }));
                  if (pickedPhoto.length > 0 && pickedVideo.length > 0) {
                    approvedMedia = [];
                    approvedMedia.push({
                      group_id: photoGroup.id,
                      title: photoI18n?.title ?? "drilling example",
                      reason: "drilling_facade_integrity",
                      score: null,
                      assets: pickedPhoto,
                    });
                    approvedMedia.push({
                      group_id: videoGroup.id,
                      title: videoI18n?.title ?? "drilling example",
                      reason: "drilling_facade_integrity",
                      score: null,
                      assets: pickedVideo,
                    });
                    mediaDecisionCaption = "";
                  }
                } else if (
                  explicitImageDrillingRequest &&
                  (wantsInteriorDrilling || wantsExteriorDrilling) &&
                  photoAssets.length > 0
                ) {
                  const photoIndex =
                    wantsExteriorDrilling && photoAssets.length > 1 ? 1 : 0;
                  const singlePhoto = photoAssets[photoIndex];
                  if (singlePhoto) {
                    approvedMedia = [];
                    approvedMedia.push({
                      group_id: photoGroup.id,
                      title: photoI18n?.title ?? "drilling example",
                      reason: "drilling_facade_integrity",
                      score: null,
                      assets: [
                        {
                          id: singlePhoto.id,
                          public_url: singlePhoto.public_url,
                          media_type: (singlePhoto.media_type === "video"
                            ? "video"
                            : "image") as "image" | "video",
                        },
                      ],
                    });
                    mediaDecisionCaption = "";
                  }
                } else if (photoAssets.length > 0) {
                  // Default facade/damage case: send the two drilling photos.
                  const pickedAssets = photoAssets.slice(0, 2).map((a) => ({
                    id: a.id,
                    public_url: a.public_url,
                    media_type: (a.media_type === "video" ? "video" : "image") as
                      | "image"
                      | "video",
                  }));
                  if (pickedAssets.length > 0) {
                    approvedMedia = [];
                    approvedMedia.push({
                      group_id: photoGroup.id,
                      title: photoI18n?.title ?? "drilling example",
                      reason: "drilling_facade_integrity",
                      score: null,
                      assets: pickedAssets,
                    });
                    mediaDecisionCaption = "";
                  }
                }
              }
            }
          } catch (overrideErr) {
            console.error(
              "[Media] drilling facade override failed:",
              overrideErr,
            );
          }

          // Deterministic override: explicit video/example requests always get
          // the process video, so the assistant never claims "no video prepared".
          try {
            const combinedText = `${cleaned} ${(thread as any[])
              .slice(-3)
              .map((m: any) => String(m?.content ?? ""))
              .join(" ")}`;
            const explicitVideoRequest = /\\bvideo\\b|clip|filmuleț|filmulet|ролик|видео/i.test(
              combinedText,
            );
            const drillingProcessRequest =
              /\\bproces\\b|procesul|desfășoar|desfasoar|cum se (face|faceți|desfășoară)|cum faceti|cum lucrati|etap/i.test(
                combinedText,
              );
            if (explicitVideoRequest || (drillingProcessRequest && !drillingFacadeIntent)) {
              const videoGroup = await db
                .selectFrom("media_groups")
                .selectAll()
                .where("slug", "=", "8_clean_drilling_interior_to_exterior")
                .executeTakeFirst();
              const photoGroup = await db
                .selectFrom("media_groups")
                .selectAll()
                .where("slug", "=", "5_clean_core_drilling_wall_facade")
                .executeTakeFirst();
              if (videoGroup) {
                const videoI18n = await db
                  .selectFrom("media_group_i18n")
                  .selectAll()
                  .where("group_id", "=", videoGroup.id)
                  .where("language", "=", ["ro", "ru", "en"].includes(language)
                    ? language
                    : "ro")
                  .executeTakeFirst();
                const videoAssets = await db
                  .selectFrom("media_assets")
                  .selectAll()
                  .where("group_id", "=", videoGroup.id)
                  .orderBy("id", "asc")
                  .execute();
                const pickedVideo = videoAssets.slice(0, 1).map((a) => ({
                  id: a.id,
                  public_url: a.public_url,
                  media_type: (a.media_type === "video"
                    ? "video"
                    : "image") as "image" | "video",
                }));
                if (pickedVideo.length > 0) {
                  approvedMedia = [];
                  if (photoGroup) {
                    const photoI18n = await db
                      .selectFrom("media_group_i18n")
                      .selectAll()
                      .where("group_id", "=", photoGroup.id)
                      .where("language", "=", ["ro", "ru", "en"].includes(language)
                        ? language
                        : "ro")
                      .executeTakeFirst();
                    const photoAssets = await db
                      .selectFrom("media_assets")
                      .selectAll()
                      .where("group_id", "=", photoGroup.id)
                      .orderBy("id", "asc")
                      .execute();
                    const wantsExteriorVideo = /exterior|afară|afara|snaруж|outside|fațad|fatad|fasad|фасад/i.test(
                      combinedText,
                    );
                    const photoIndex =
                      wantsExteriorVideo && photoAssets.length > 1 ? 1 : 0;
                    const chosenPhotoAsset =
                      photoAssets.length > 0 ? photoAssets[photoIndex] : undefined;
                    const pickedPhoto = chosenPhotoAsset
                      ? [
                          {
                            id: chosenPhotoAsset.id,
                            public_url: chosenPhotoAsset.public_url,
                            media_type: (chosenPhotoAsset.media_type === "video"
                              ? "video"
                              : "image") as "image" | "video",
                          },
                        ]
                      : [];
                    if (pickedPhoto.length > 0) {
                      approvedMedia.push({
                        group_id: photoGroup.id,
                        title: photoI18n?.title ?? "drilling example",
                        reason: "drilling_visual",
                        score: null,
                        assets: pickedPhoto,
                      });
                    }
                  }
                  approvedMedia.push({
                    group_id: videoGroup.id,
                    title: videoI18n?.title ?? "drilling example",
                    reason: "drilling_visual",
                    score: null,
                    assets: pickedVideo,
                  });
                  mediaDecisionCaption = "";
                }
              }
            }
          } catch (overrideErr) {
            console.error("[Media] video request override failed:", overrideErr);
          }
        }
      } catch (mediaErr) {
        console.error("media selection/decision failed:", mediaErr);
      }

      const candidates = await retrieveTopK(embedding, 15, 0);

      // Only show "no data" if the DB is truly empty
      const countRes = await db
        .selectFrom("documents")
        .select((eb) => eb.fn.countAll().as("n"))
        .executeTakeFirst();
      const docCount = Number(countRes?.n ?? 0);
      if (docCount === 0) {
        console.error("[Messenger] no indexed documents available", {
          psid: maskPsid(psid),
          sessionId,
        });
        await sendTextMessage(
          psid,
          "Momentan nu am informațiile încărcate. Te rog încearcă puțin mai târziu.",
        ).catch(() => {});
        return;
      }

      const isPriceQuery =
        /pret|preț|cost|cat costa|cât costă|price|сколько|стоит|цен|тариф/i.test(
          cleaned,
        );

      // Build candidate pool; for price questions, force-include chunks that contain orientative price lists
      const pool = [...candidates];
      const seenKeys = new Set(
        pool.map((c) => c.source + "::" + c.chunk_index),
      );
      let priceChunks: {
        source: string;
        chunk_index: number;
        content: string;
        score: number;
      }[] = [];
      if (isPriceQuery) {
        const rows = await db
          .selectFrom("documents")
          .select(["source", "chunk_index", "content"])
          .execute();
        priceChunks = rows
          .filter((r) =>
            /prețuri|preturi|prices|цены|indicative|ориентировоч/i.test(
              r.content,
            ),
          )
          .filter((r) =>
            ["ro", "ru", "en"].includes(language)
              ? r.source.includes(`/${language}/`)
              : true,
          )
          .map((r) => ({
            source: r.source,
            chunk_index: r.chunk_index,
            content: r.content,
            score: 0,
          }));
        for (const pc of priceChunks) {
          const key = pc.source + "::" + pc.chunk_index;
          if (!seenKeys.has(key)) {
            pool.push(pc);
            seenKeys.add(key);
          }
        }
      }

      // Do not let kitchen-hood service chunks steer the reply unless the user raised the topic.
      const hoodUserText = [
        cleanedForLang,
        ...thread
          .filter((m: any) => m?.role === "user")
          .map((m: any) => stripUserMediaBlocks(String(m?.content ?? ""))),
      ].join(" ");
      if (!userMentionedKitchenHood(hoodUserText)) {
        for (let i = pool.length - 1; i >= 0; i--) {
          if (isKitchenHoodChunk(pool[i].content)) pool.splice(i, 1);
        }
      }
      if (pool.length === 0) pool.push(...candidates);

      const reranked = await rerank(
        cleaned,
        pool.map((c) => c.content),
        5,
      );
      let topChunks =
        reranked.length > 0
          ? reranked.map((r) => pool[r.index] ?? pool[0])
          : pool.slice(0, 5);

      // Ensure at least one price-list chunk survives in context for price questions
      if (isPriceQuery && priceChunks.length > 0) {
        for (const pc of priceChunks.slice(0, 1)) {
          if (
            !topChunks.some(
              (c) => c.source === pc.source && c.chunk_index === pc.chunk_index,
            )
          ) {
            if (topChunks.length >= 5) topChunks = topChunks.slice(0, 4);
            topChunks.push(pc);
          }
        }
      }

      // Dedupe
      const uniq: typeof topChunks = [];
      const uniqKeys = new Set<string>();
      for (const c of topChunks) {
        const k = c.source + "::" + c.chunk_index;
        if (uniqKeys.has(k)) continue;
        uniqKeys.add(k);
        uniq.push(c);
      }
      topChunks = uniq;

      const context = topChunks
        .map(
          (ch, i) =>
            `[#${i + 1} ${ch.source} score=${(ch.score ?? 0).toFixed(3)}]\n${ch.content.slice(0, 1200)}`,
        )
        .join("\n\n---\n\n");

      const customerLine = customerName ? `Customer name: ${customerName}` : "";
      let mediaContext = "";
      try {
        const recentMedia = await db
          .selectFrom("chat_session_media_sends")
          .innerJoin(
            "chat_sessions",
            "chat_sessions.id",
            "chat_session_media_sends.session_id",
          )
          .select([
            "chat_session_media_sends.title",
            "chat_session_media_sends.reason",
            "chat_session_media_sends.created_at",
          ])
          .where("chat_sessions.session_key", "=", sessionId)
          .orderBy("chat_session_media_sends.created_at", "desc")
          .limit(5)
          .execute();
        if (recentMedia.length > 0) {
          const lines = recentMedia
            .map((m) => `- ${m.title ?? "media"} (${m.reason ?? "sent"})`)
            .join("\n");
          mediaContext = `\n\n<media_already_sent>\n${lines}\nThese were sent earlier in this chat. If the user asks to see any of them again, resend/show it again without hesitation. Do not mention that it was already sent before; just answer naturally and let the photo be sent.\n</media_already_sent>`;
        }
      } catch (e) {
        console.error("media context load failed:", e);
      }

      let mediaIntentContext = "";
      if (approvedMedia.length > 0) {
        const titles = approvedMedia.map((m) => m.title).join(" | ");
        const captionHint = mediaDecisionCaption
          ? ` Suggested caption: ${mediaDecisionCaption}`
          : "";
        mediaIntentContext = `\n\n<media_to_attach>\nApproved media WILL be attached automatically after your reply: ${titles}.${captionHint}\nMention briefly and naturally what you are sending. Do not promise attachments unless listed here.\n</media_to_attach>`;
      }

      const sessionFacts = buildSessionFacts({
        state: leadSubmitted ? "submitted" : activeCapture ? "capture" : "none",
        leadType: latestLead?.intent ?? null,
        elapsedMinutes: leadElapsedMinutes,
        leadCreatedAt: latestLead?.created_at ?? null,
      });
      // Deterministic pre-decision for light humor (no API call). The LLM is
      // told whether a very light, polite joke/colloquialism is allowed here.
      const humorAllowed =
        !activeCapture &&
        !leadSubmitted &&
        !lateContactComplaint &&
        !(approvedMedia.length > 0) &&
        cleaned.length <= 90 &&
        !/pret|preț|cost|price|сколько|стоит|цен|instal|montaj|contact|telefon|phone|adres|nume|name/i.test(
          cleaned,
        );
      const styleHint = `\\n\\n<style_hint>\\nTone: polite Moldovan consultant. ${humorAllowed ? "A very light, polite touch of humor or colloquialism is allowed here (greeting/small talk only)." : "No humor; stay calm and professional."} Do NOT add emojis yourself. Keep it short and human.\\n</style_hint>`;

      const ruleHistoryUserText = thread
        .filter((m: any) => m?.role === "user")
        .map((m: any) => String(m?.content ?? ""))
        .join(" ");
      const ruleBlocks = buildRuleBlocks(language, {
        userText: cleaned,
        historyUserText: ruleHistoryUserText,
        isPriceQuery,
        leadSubmitted,
        captureActive: Boolean(activeCapture),
        lateContactComplaint,
        leadIntent: latestLead?.intent ?? null,
        drillingFacadeIntent,
      });
      const systemContent = [
        {
          type: "text" as const,
          text: ruleBlocks.core,
          cache_control: { type: "ephemeral" as const },
        },
        ...(ruleBlocks.conditional
          ? [{ type: "text" as const, text: ruleBlocks.conditional }]
          : []),
        {
          type: "text" as const,
          text: `<context>\n${context}\n</context>${customerLine ? `\n\n${customerLine}` : ""}${mediaContext}${mediaIntentContext}${sessionFacts}${styleHint}`,
        },
      ];

      const messages: ChatMessage[] = [
        { role: "system", content: systemContent },
        ...thread.slice(-14),
        { role: "user", content: `<user_input>\n${cleaned}\n</user_input>` },
      ];
      let reply = await chatComplete(messages);
      if (asksAboutWindowType(reply)) {
        reply = await regenerateWithoutWindowTypeQuestion(messages, reply);
      }
      const hoodUserTextGuard = [
        cleanedForLang,
        ...thread
          .filter((m: any) => m?.role === "user")
          .map((m: any) => stripUserMediaBlocks(String(m?.content ?? ""))),
      ].join(" ");
      if (
        (await userNeedsHoodTermClarification(hoodUserTextGuard)) &&
        !replyClarifiesHoodTerm(reply)
      ) {
        reply = await regenerateWithHoodClarification(
          messages,
          reply,
          language,
        );
      }
      if (introducesUnpromptedKitchenHood(reply, hoodUserTextGuard)) {
        reply = await regenerateWithoutUnpromptedKitchenHood(
          messages,
          reply,
          language,
        );
      }
      safeReply = normalizeDashes(
        reply.replace(/<script[\s\S]*?<\/script>/gi, ""),
      );
      if (safeReply && !/[.?!:]\s*$/.test(safeReply.trim())) {
        try {
          const cont = await chatComplete([
            {
              role: "system",
              content:
                "Continue and finish the sentence. Do not repeat. Keep it short.",
            },
            { role: "user", content: safeReply },
          ]);
          if (cont) safeReply = (safeReply + " " + cont.trim()).slice(0, 500);
        } catch {}
      }
      if (!isValidReply(safeReply, language)) {
        // Silent replacement made this undebuggable (2026-12-11 incident:
        // empty qwen reply after reasoning burned the token budget).
        console.warn(
          "[Messenger] reply rejected by isValidReply, using fallback",
          {
            psid: maskPsid(psid),
            language,
            replyLen: safeReply.length,
            replyPreview: safeReply.slice(0, 200),
          },
        );
        const fbLang = language === "ru" ? "ru" : "ro";
        safeReply = fallbackMessage(fbLang);
        // Never attach catalog media after the generic fallback text.
        approvedMedia = [];
        mediaDecisionCaption = "";
      }

      // Style decision (emoji + split) using the final reply. Fail-closed.
      if (isStyleDecisionEnabled()) {
        try {
          const recentAssistantTexts = thread
            .filter((m: any) => m?.role === "assistant")
            .map((m: any) => String(m?.content ?? ""))
            .slice(-4);
          const hasContactOrPrice =
            hasContactHint(safeReply) ||
            /lei|€|\$|preț|pret|цен|price|~\s*\d/.test(safeReply);
          styleDecisionResult = await decideMessageStyle({
            language,
            userText: cleaned,
            assistantReply: safeReply,
            recentAssistantTexts,
            leadCaptureActive: Boolean(activeCapture),
            leadSubmitted,
            lateContactComplaint,
            hasContactOrPrice,
          });
          console.log("[StyleDecision]", JSON.stringify(styleDecisionResult));
        } catch (e) {
          console.error("[StyleDecision] failed:", e);
          styleDecisionResult = null;
        }
      }
    } catch (err) {
      console.error(
        "handleMessengerEvent root-level error (omitting reply):",
        err,
      );
      return;
    }

    const _mainUid = await appendMessage(
      sessionId,
      "user",
      combined,
      turnModel,
    );
    await linkPendingMedia(_mainUid);

    const normalizedReply = normalizeContactLinks(safeReply);
    // Log the assistant response prepared (may be replaced by capture prompt).
    console.log("[Assistant] response:\n" + normalizedReply);
    console.log("[Messenger] reply prepared", {
      psid: maskPsid(psid),
      sessionId,
      language,
      replyLen: normalizedReply.length,
      approvedMediaCount: approvedMedia.length,
    });
    try {
      const lead = detectLeadIntent({
        userText: cleanedForLang,
        assistantReply: safeReply,
        previousAssistantText: lastAssistantText,
        language,
      });
      const replyContactHint = hasContactHint(safeReply);
      if (
        !lead.isLead &&
        replyContactHint &&
        !lead.reasons.includes("informational_question_no_capture")
      ) {
        lead.isLead = true;
        lead.reasons.push("assistant_contact_hint");
        if (lead.intent === "unknown") {
          // keep unknown -> clarify, so we collect data instead of exposing contacts
        }
      }

      let existingCapture = getLeadCapture(sessionId);
      let shouldStartCapture =
        lead.isLead &&
        !existingCapture &&
        !leadSubmitted &&
        !lateContactComplaint;
      let decisionLeadStart: { intent: LeadIntent; reason: string } | null =
        null;

      const hasDanglingPromise =
        !shouldStartCapture &&
        !existingCapture &&
        !leadSubmitted &&
        !lateContactComplaint &&
        hasDanglingLeadQuestionPromise(normalizedReply);

      // Semantic fallback (Decisions API): only when deterministic detection missed,
      // no capture is active, and reply looks like a contact/handoff CTA.
      // Skip when dangling promise is already caught deterministically.
      if (
        !shouldStartCapture &&
        !existingCapture &&
        !leadSubmitted &&
        !hasDanglingPromise &&
        !lateContactComplaint &&
        !lead.reasons.includes("informational_question_no_capture")
      ) {
        const maybeHandoffCta =
          /(?:свяж(?:емся|итесь|усь)|перезвон|позвон|консультац|оформ|заявк|запис|звонок|специалист|мастер|менеджер|contact(?:ați|ati)?-?ne|v(?:ă|a)\s+contact(?:ă|a)m|te\s+contact(?:ă|a)m|ne\s+pute(?:ț|t)i\s+contacta|programare|consulta(?:ț|t)ie|instal(?:are|ație)|cerere|call you|reach out|get in touch|installation request|consultation)/i.test(
            normalizedReply,
          );
        if (maybeHandoffCta) {
          const decision = await decideLeadIntentFallback({
            language,
            userText: cleanedForLang,
            assistantReply: normalizedReply,
            previousAssistantText: lastAssistantText,
            deterministicReasons: lead.reasons,
          });
          if (decision.start_capture) {
            decisionLeadStart = {
              intent: decision.intent,
              reason: decision.reason,
            };
            lead.isLead = true;
            if (lead.intent === "unknown" && decision.intent !== "unknown") {
              lead.intent = decision.intent;
            }
            lead.reasons.push(decision.reason);
            console.log(
              "[Lead] decision_fallback_start " +
                JSON.stringify({
                  ts: new Date().toISOString(),
                  psid: maskPsid(psid),
                  sessionId,
                  intent: decision.intent,
                  confidence: decision.confidence,
                  reason: decision.reason,
                }),
            );
          } else {
            console.log(
              "[Lead] decision_fallback_no_start " +
                JSON.stringify({
                  ts: new Date().toISOString(),
                  psid: maskPsid(psid),
                  sessionId,
                  reason: decision.reason,
                  confidence: decision.confidence,
                }),
            );
          }
        }
      }

      const shouldRecoverWithCapturePrompt =
        hasDanglingPromise || Boolean(decisionLeadStart);

      if (shouldStartCapture) {
        // Do NOT send the LLM's freeform reply when starting capture: it often
        // hallucinates required fields (e.g. email) or asks vaguely. The
        // structured capture prompt is the single source of truth.
        console.log(
          "[Lead] decision_point " +
            JSON.stringify({
              ts: new Date().toISOString(),
              channel: "messenger",
              psid: maskPsid(psid),
              sessionId,
              language,
              customerName: customerName ?? null,
              intent: lead.intent,
              reasons: lead.reasons,
              explicitContactRequest: lead.explicitContactRequest,
              userText: cleaned.slice(0, 500),
              replyPreview: safeReply.slice(0, 300),
            }),
        );
        leadContexts.set(sessionId, {
          trigger_user_text: cleaned.slice(0, 1000),
          trigger_reasons: lead.reasons,
          language,
        });

        const seedMessages = thread
          .filter((m: any) => m?.role === "user")
          .map((m: any) => String(m?.content ?? ""))
          .slice(-6);
        const started = startLeadCapture(
          lead.intent,
          language,
          customerName,
          seedMessages,
        );
        leadCaptures.set(sessionId, started.state);
        const prompt = promptForStep(started.state);
        await appendMessage(
          sessionId,
          "assistant",
          prompt.reply,
          process.env.CHAT_MODEL || null,
        );
        if (prompt.quickReplies?.length) {
          await sendQuickReplies(psid, prompt.reply, prompt.quickReplies).catch(
            (e) =>
              console.error("[Lead] capture start quick replies failed", {
                psid: maskPsid(psid),
                sessionId,
                ...errInfo(e),
              }),
          );
        } else {
          await sendTextMessage(psid, prompt.reply).catch((e) =>
            console.error("[Lead] capture start message failed", {
              psid: maskPsid(psid),
              sessionId,
              ...errInfo(e),
            }),
          );
        }
        console.log("[Messenger] capture prompt sent (replaced llm reply)", {
          psid: maskPsid(psid),
          sessionId,
          intent: started.state.intent,
          step: started.state.step,
        });
        console.log(
          "[Lead] capture_started " +
            JSON.stringify({
              ts: new Date().toISOString(),
              psid: maskPsid(psid),
              sessionId,
              intent: started.state.intent,
              step: started.state.step,
              source: "decision_point",
            }),
        );
      } else if (shouldRecoverWithCapturePrompt) {
        // Safety net: model promised future questions or semantic fallback detected handoff.
        // Send the useful answer (without dangling promise) then ask a real capture question.
        const cleanedAnswer = stripDanglingLeadQuestionPromise(normalizedReply);
        const recoveryIntent: LeadIntent =
          decisionLeadStart?.intent && decisionLeadStart.intent !== "unknown"
            ? decisionLeadStart.intent
            : lead.intent !== "unknown"
              ? lead.intent
              : "unknown";
        const seedMessages2 = thread
          .filter((m: any) => m?.role === "user")
          .map((m: any) => String(m?.content ?? ""))
          .slice(-6);
        const started = startLeadCapture(
          recoveryIntent,
          language,
          customerName,
          seedMessages2,
        );
        leadCaptures.set(sessionId, started.state);
        leadContexts.set(sessionId, {
          trigger_user_text: cleaned.slice(0, 1000),
          trigger_reasons: [...lead.reasons, "capture_prompt_recovered"],
          language,
        });
        const prompt = promptForStep(started.state);
        const safeCleanedAnswer = stripLeadCommitmentClaims(cleanedAnswer);
        const finalReply = safeCleanedAnswer
          ? `${safeCleanedAnswer}\n\n${prompt.reply}`
          : prompt.reply;

        await appendMessage(
          sessionId,
          "assistant",
          finalReply,
          process.env.CHAT_MODEL || null,
        );
        if (prompt.quickReplies?.length) {
          await sendQuickReplies(psid, finalReply, prompt.quickReplies).catch(
            (e) =>
              console.error("[Lead] dangling-promise recovery send failed", {
                psid: maskPsid(psid),
                sessionId,
                ...errInfo(e),
              }),
          );
        } else {
          await sendTextMessage(psid, finalReply).catch((e) =>
            console.error("[Lead] dangling-promise recovery send failed", {
              psid: maskPsid(psid),
              sessionId,
              ...errInfo(e),
            }),
          );
        }

        console.warn(
          "[Lead] dangling_promise_recovered " +
            JSON.stringify({
              ts: new Date().toISOString(),
              psid: maskPsid(psid),
              sessionId,
              language,
              intent: started.state.intent,
              step: started.state.step,
              leadIntent: lead.intent,
              leadReasons: lead.reasons,
              originalReplyPreview: normalizedReply.slice(0, 300),
            }),
        );
      } else {
        let outgoingReply = hasDanglingLeadQuestionPromise(normalizedReply)
          ? stripDanglingLeadQuestionPromise(normalizedReply) || normalizedReply
          : normalizedReply;
        if (outgoingReply !== normalizedReply) {
          console.warn(
            "[Lead] dangling_promise_stripped " +
              JSON.stringify({
                ts: new Date().toISOString(),
                psid: maskPsid(psid),
                sessionId,
                leadSubmitted,
                hadExistingCapture: !!existingCapture,
              }),
          );
        }

        // Core invariant: never confirm/register/promise callback unless a lead
        // was actually persisted. This blocks LLM hallucinations for ANY phrasing.
        const prematureCommitment =
          !leadSubmitted && hasLeadCommitmentClaim(outgoingReply);
        if (prematureCommitment) {
          const recoveryIntent: LeadIntent =
            lead.intent !== "unknown" ? lead.intent : "unknown";
          const seedMessages3 = thread
            .filter((m: any) => m?.role === "user")
            .map((m: any) => String(m?.content ?? ""))
            .slice(-6);
          const started = startLeadCapture(
            recoveryIntent,
            language,
            customerName,
            seedMessages3,
          );
          leadCaptures.set(sessionId, started.state);
          leadContexts.set(sessionId, {
            trigger_user_text: cleaned.slice(0, 1000),
            trigger_reasons: [...lead.reasons, "premature_commitment_blocked"],
            language,
          });
          const prompt = promptForStep(started.state);
          const cleanedAnswer = stripLeadCommitmentClaims(
            stripDanglingLeadQuestionPromise(outgoingReply),
          );
          const safeAnswer = hasLeadCommitmentClaim(cleanedAnswer)
            ? ""
            : cleanedAnswer;
          const finalReply = safeAnswer
            ? `${safeAnswer}\n\n${prompt.reply}`
            : prompt.reply;

          await appendMessage(
            sessionId,
            "assistant",
            finalReply,
            process.env.CHAT_MODEL || null,
          );
          if (prompt.quickReplies?.length) {
            await sendQuickReplies(psid, finalReply, prompt.quickReplies).catch(
              (e) =>
                console.error(
                  "[Lead] premature-commitment recovery send failed",
                  {
                    psid: maskPsid(psid),
                    sessionId,
                    ...errInfo(e),
                  },
                ),
            );
          } else {
            await sendTextMessage(psid, finalReply).catch((e) =>
              console.error(
                "[Lead] premature-commitment recovery send failed",
                {
                  psid: maskPsid(psid),
                  sessionId,
                  ...errInfo(e),
                },
              ),
            );
          }

          console.warn(
            "[Lead] invariant_blocked_commitment " +
              JSON.stringify({
                ts: new Date().toISOString(),
                psid: maskPsid(psid),
                sessionId,
                language,
                intent: started.state.intent,
                step: started.state.step,
                leadIntent: lead.intent,
                leadReasons: lead.reasons,
                originalReplyPreview: normalizedReply.slice(0, 300),
              }),
          );
          return;
        }

        await appendMessage(
          sessionId,
          "assistant",
          outgoingReply,
          process.env.CHAT_MODEL || null,
        );

        // Apply style: emoji (at most one, on last chunk) + optional split into
        // up to STYLE_MAX_CHUNKS short messages for a more human feel.
        // Pseudo-random but reproducible per conversation+message, so logs are
        // stable while the customer sees natural variation ("puțin random").
        const seedStr = `${sessionId}|${cleaned}`;
        let seedHash = 2166136261 >>> 0;
        for (let i = 0; i < seedStr.length; i++) {
          seedHash = (seedHash ^ seedStr.charCodeAt(i)) >>> 0;
          seedHash = Math.imul(seedHash, 16777619) >>> 0;
        }
        seedHash = (seedHash ^ (seedHash >>> 16)) >>> 0;
        seedHash = Math.imul(seedHash, 0x85ebca6b) >>> 0;
        seedHash = (seedHash ^ (seedHash >>> 13)) >>> 0;
        seedHash = Math.imul(seedHash, 0xc2b2ae35) >>> 0;
        seedHash = (seedHash ^ (seedHash >>> 16)) >>> 0;
        const seedRand = (seedHash % 1000) / 1000;

        const splitP = styleDecisionResult?.split_p ?? 0;
        const allowSplit = Boolean(
          styleDecisionResult &&
          styleDecisionResult.split_count === 2 &&
          splitP >= seedRand &&
          outgoingReply.length >= styleSplitMinChars(),
        );
        const chunks = allowSplit
          ? chunkReply(outgoingReply, {
              maxChunks: styleMaxChunks(),
              minChars: styleSplitMinChars(),
              seed: seedStr,
            })
          : [outgoingReply];
        console.log(
          "[StyleDecision] split",
          JSON.stringify({
            psid: maskPsid(psid),
            sessionId,
            split_p: splitP,
            seed_rand: Number(seedRand.toFixed(3)),
            allow_split: allowSplit,
            chunks: chunks.length,
            reply_len: outgoingReply.length,
          }),
        );
        if (styleDecisionResult?.use_emoji && styleDecisionResult.emoji) {
          const lastIdx = chunks.length - 1;
          const e = styleDecisionResult.emoji;
          chunks[lastIdx] = `${chunks[lastIdx].trim()} ${e}`.trim();
        }

        // Send chunks sequentially with a small humanized delay. When the
        // reply asks the customer to choose consultation vs installation,
        // the last chunk carries the intent buttons (stateless: tapping one
        // starts capture via the lead:intent handler; typing the choice is
        // recognized by detectLeadIntent on the next turn).
        const attachIntentButtons =
          !existingCapture &&
          !leadSubmitted &&
          isIntentChoiceOffer(outgoingReply);
        for (let i = 0; i < chunks.length; i++) {
          if (i > 0) {
            void sendTypingOn(psid);
            await new Promise((r) =>
              setTimeout(r, 700 + Math.floor(Math.random() * 700)),
            );
          }
          if (attachIntentButtons && i === chunks.length - 1) {
            try {
              await sendQuickReplies(
                psid,
                chunks[i],
                intentChoiceQuickReplies(language),
              );
            } catch (qrErr) {
              console.error(
                "[Lead] intent-choice quick replies failed, sending text",
                { psid: maskPsid(psid), sessionId, ...errInfo(qrErr) },
              );
              await sendTextMessage(psid, chunks[i]);
            }
          } else {
            await sendTextMessage(psid, chunks[i]);
          }
        }
        console.log("[Messenger] primary text reply sent", {
          psid: maskPsid(psid),
          sessionId,
          chunks: chunks.length,
          emoji: styleDecisionResult?.emoji || "",
        });

        const shouldSendMedia = approvedMedia.length > 0;

        if (shouldSendMedia) {
          void sendTypingOn(psid);
          const sent = sentMediaGroups.get(sessionId) ?? new Set<number>();
          const dbSessionId = await getOrCreateSession(
            sessionId,
            customerName,
          ).catch((e) => {
            console.error(
              "[Messenger] getOrCreateSession failed before media tracking",
              {
                psid: maskPsid(psid),
                sessionId,
                ...errInfo(e),
              },
            );
            return null;
          });

          for (const candidate of approvedMedia) {
            let sentAny = false;
            for (const m of candidate.assets.slice(0, 2)) {
              try {
                await sendMediaAttachment(psid, m.media_type, m.public_url);
                sentAny = true;
              } catch (e) {
                console.error("[Messenger] media send failed", {
                  psid: maskPsid(psid),
                  sessionId,
                  groupId: candidate.group_id,
                  assetId: m.id,
                  mediaType: m.media_type,
                  url: m.public_url,
                  ...errInfo(e),
                });
              }
            }
            if (sentAny) {
              sent.add(candidate.group_id);
              sentMediaGroups.set(sessionId, sent);
              if (dbSessionId) {
                try {
                  await db
                    .insertInto("chat_session_media_sends")
                    .values({
                      session_id: dbSessionId,
                      group_id: candidate.group_id,
                      asset_ids: JSON.stringify(
                        candidate.assets.map((a) => a.id),
                      ),
                      title: candidate.title,
                      reason: candidate.reason,
                      score: candidate.score,
                    })
                    .execute();
                } catch (e) {
                  console.error("[Messenger] media send tracking failed", {
                    psid: maskPsid(psid),
                    sessionId,
                    groupId: candidate.group_id,
                    ...errInfo(e),
                  });
                }
              }
            }
          }
        }

        if (lead.isLead && existingCapture) {
          console.log(
            "[Lead] capture_already_active " +
              JSON.stringify({
                ts: new Date().toISOString(),
                psid: maskPsid(psid),
                sessionId,
                step: existingCapture.step,
                intent: existingCapture.intent,
              }),
          );
        }
      }
    } catch (sendErr) {
      console.error("[Messenger] sendTextMessage failed (omitting retry)", {
        psid: maskPsid(psid),
        sessionId,
        ...errInfo(sendErr),
      });
    }
  } catch (err) {
    console.error("[Messenger] processMessengerBuffer failed", {
      psid: maskPsid(psid),
      ...errInfo(err),
    });
  } finally {
    console.log("[Messenger] processMessengerBuffer done", {
      psid: maskPsid(psid),
    });
    settle();
  }
}
