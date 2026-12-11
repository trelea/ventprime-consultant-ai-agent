import { errInfo } from "../lib/utils.js";
import { detectLanguageSmart } from "../lib/prompts.js";
import { type MessengerEvent } from "../lib/metaWebhook.js";
import {
  sendTextMessage,
  sendQuickReplies,
  maskPsid,
} from "../lib/messengerSend.js";
import {
  isCancelLeadCapture,
  cancelLeadCapture,
  startLeadCapture,
  promptForStep,
  intentChoiceQuickReplies,
  type LeadIntent,
} from "../lib/lead.js";
import {
  appendMessage,
  getOrCreateSession,
  getSessionCustomerName,
  loadThread,
  messengerSessionKey,
} from "../lib/sessions.js";
import {
  buildUserMediaBlock,
  mediaTextLimit,
  parseAttachments,
  processAudioMedia,
  processImageMedia,
  processVideoMedia,
  recordIncomingMedia,
  type ParsedAttachment,
} from "../lib/incomingMedia.js";
import {
  processedMids,
  getLeadCapture,
  clearLeadCapture,
  leadCaptures,
  getTurnCoordinator,
  type TurnCoordinator,
} from "../state/messengerState.js";
import { requeueLeadTelegramForSessionDbId } from "../lib/telegramPhase.js";
// Side-effect import: registers the turn fire handler with the coordinator.
import "./messengerBuffer.js";
import { handleLeadCaptureTurn } from "./messengerLeadCapture.js";

function getPageId(): string {
  return process.env.META_PAGE_ID || "";
}

/** The customer's button tap as a user message: the webhook echoes the
 * button title as message text; fall back to the canonical title. */
function resolveButtonText(
  evText: string | undefined,
  intent: "consultation" | "installation_request",
  lang: string,
): string {
  const t = evText?.trim();
  if (t) return t;
  const qr = intentChoiceQuickReplies(lang).find(
    (q) => q.content_type === "text" && q.payload === `lead:intent:${intent}`,
  );
  return (
    qr?.title ||
    (intent === "installation_request" ? "Cerere instalare" : "Consultație")
  );
}
/** Map with bounded concurrency, results in input order. */
async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  async function worker(): Promise<void> {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  }
  const workers = Math.max(1, Math.min(limit, items.length));
  await Promise.all(Array.from({ length: workers }, () => worker()));
  return results;
}

interface AttachmentOutcome {
  mediaType: ParsedAttachment["mediaType"];
  failed: boolean;
  transcript?: string;
  transcriptModel?: string;
  block?: string;
  visionModel?: string;
  mediaId?: number;
}

export async function handleMessengerEvent(
  ev: MessengerEvent,
  coordinator?: TurnCoordinator,
): Promise<void> {
  const psid = ev.sender?.id;
  const coord = coordinator ?? getTurnCoordinator();
  const mid = ev.message?.mid;
  const meta = {
    psid: maskPsid(psid),
    mid: mid ?? null,
    isEcho: !!ev.message?.is_echo,
    hasText: !!ev.message?.text,
    textLen: ev.message?.text?.trim().length ?? 0,
  };
  try {
    if (ev.message?.is_echo) {
      console.log("[Messenger] skip echo event", meta);
      return;
    }
    if (ev.sender?.id && ev.sender.id === getPageId()) {
      console.log("[Messenger] skip page-self event", meta);
      return;
    }

    if (!psid) {
      console.warn("[Messenger] skip event without sender psid", meta);
      return;
    }

    if (mid) {
      if (processedMids.has(mid)) {
        console.log("[Messenger] skip duplicate mid", meta);
        return;
      }
      processedMids.add(mid);
      if (processedMids.size > 5000) {
        const first = processedMids.values().next().value;
        if (first) processedMids.delete(first);
      }
    }

    const quickPayload = ev.message?.quick_reply?.payload;
    if (quickPayload && quickPayload.startsWith("lead:intent:")) {
      const intent: LeadIntent | null =
        quickPayload === "lead:intent:installation_request"
          ? "installation_request"
          : quickPayload === "lead:intent:consultation"
            ? "consultation"
            : null;
      if (intent) {
        const sessionId = messengerSessionKey(psid);
        // Button tap while data collection is already running for a chosen
        // intent: never reset the in-progress capture (partial data would be
        // lost). Same intent -> resend the current form prompt; the OTHER
        // intent -> change-of-mind switch (handled just below).
        const existingCapture = getLeadCapture(sessionId);
        if (existingCapture?.step === "collecting") {
          // Last choice wins: tapping the OTHER intent's button mid-capture
          // is a change of mind, not a stale tap. Route it through the
          // capture turn (same reply/completion logic as typed text, incl.
          // direct registration when name+phone are already known) with the
          // tapped intent as an explicit choice. Collected data is kept.
          if (
            (existingCapture.intent === "consultation" ||
              existingCapture.intent === "installation_request") &&
            intent !== existingCapture.intent
          ) {
            const langGuess = (await detectLanguageSmart(
              ev.message?.text?.trim() || "ro",
            ).catch(() => "ro")) as "ro" | "ru" | "en";
            const buttonText = resolveButtonText(
              ev.message?.text,
              intent,
              langGuess,
            );
            console.log(
              "[Lead] intent_switch_button " +
                JSON.stringify({
                  ts: new Date().toISOString(),
                  psid: maskPsid(psid),
                  sessionId,
                  fromIntent: existingCapture.intent,
                  toIntent: intent,
                }),
            );
            await handleLeadCaptureTurn(
              psid,
              sessionId,
              existingCapture,
              buttonText,
              {
                explicitIntent: intent,
              },
            ).catch((e) =>
              console.error("[Lead] intent switch capture turn failed", {
                psid: maskPsid(psid),
                sessionId,
                ...errInfo(e),
              }),
            );
            return;
          }
          const prompt = promptForStep(existingCapture);
          if (prompt.quickReplies?.length) {
            await sendQuickReplies(
              psid,
              prompt.reply,
              prompt.quickReplies,
            ).catch((e) =>
              console.error("[Lead] stale intent click form resend failed", {
                psid: maskPsid(psid),
                sessionId,
                ...errInfo(e),
              }),
            );
          } else {
            await sendTextMessage(psid, prompt.reply).catch((e) =>
              console.error("[Lead] stale intent click form resend failed", {
                psid: maskPsid(psid),
                sessionId,
                ...errInfo(e),
              }),
            );
          }
          console.log(
            "[Lead] intent_click_ignored_collecting " +
              JSON.stringify({
                ts: new Date().toISOString(),
                psid: maskPsid(psid),
                sessionId,
                clickedIntent: intent,
                activeIntent: existingCapture.intent,
              }),
          );
          return;
        }
        const lang = (await detectLanguageSmart(
          ev.message?.text?.trim() || "ro",
        ).catch(() => "ro")) as "ro" | "ru" | "en";
        const customerName = await getSessionCustomerName(sessionId).catch(
          () => null,
        );
        console.log(
          "[Lead] intent_selected " +
            JSON.stringify({
              ts: new Date().toISOString(),
              psid: maskPsid(psid),
              sessionId,
              intent,
              lang,
            }),
        );
        const thread = await loadThread(sessionId, 14).catch(() => []);
        const seedMessages = thread
          .filter((m: any) => m?.role === "user")
          .map((m: any) => String(m?.content ?? ""))
          .slice(-6);
        const started = startLeadCapture(
          intent,
          lang,
          customerName,
          seedMessages,
        );
        leadCaptures.set(sessionId, started.state);
        const prompt = promptForStep(started.state);
        // Persist the choice + form prompt in the thread, like the typed
        // path does via the buffer: later conversation context and the
        // lead summary are built from this history and must be able to see
        // the customer's button choice (append failures never block sending).
        await appendMessage(
          sessionId,
          "user",
          resolveButtonText(ev.message?.text, intent, lang),
          null,
        ).catch(() => {});
        await appendMessage(
          sessionId,
          "assistant",
          prompt.reply,
          process.env.CHAT_MODEL || null,
        ).catch(() => {});
        if (prompt.quickReplies?.length) {
          await sendQuickReplies(psid, prompt.reply, prompt.quickReplies).catch(
            (e) =>
              console.error("[Lead] capture prompt failed", {
                psid: maskPsid(psid),
                sessionId,
                ...errInfo(e),
              }),
          );
        } else {
          await sendTextMessage(psid, prompt.reply).catch((e) =>
            console.error("[Lead] capture prompt failed", {
              psid: maskPsid(psid),
              sessionId,
              ...errInfo(e),
            }),
          );
        }
        console.log(
          "[Lead] capture_started " +
            JSON.stringify({
              ts: new Date().toISOString(),
              psid: maskPsid(psid),
              sessionId,
              intent,
              step: started.state.step,
            }),
        );
        return;
      }
    }

    // Attachments: voice notes are downloaded, archived to the private
    // bucket, and transcribed; images and videos are downloaded, archived,
    // and described by a vision model. Transcripts/descriptions then flow
    // through the exact same text path below (debounce buffer, lead
    // capture, thread history). Generic files are only recorded.
    const attachments = parseAttachments(ev);
    let mediaIdsForText: number[] = [];
    let audioTranscriptionModel: string | null = null;
    let visionModelUsed: string | null = null;
    let mediaCountForLimit = 0;
    let effectiveText = ev.message?.text?.trim() ?? "";
    if (attachments.length > 0) {
      // Hold back a caption-only debounce timer (Meta usually delivers the
      // photo and its caption as separate events ~1s apart) until this
      // media finishes processing — otherwise the caption turn fires
      // blind and the photo becomes a second, contextless turn.
      await coord.incPendingMedia(psid);
      try {
        const numericSessionId = await getOrCreateSession(
          messengerSessionKey(psid),
        ).catch(() => null);
        if (numericSessionId) {
          const processOne = async (
            att: ParsedAttachment,
          ): Promise<AttachmentOutcome> => {
            try {
              if (att.mediaType === "audio") {
                const rec = await recordIncomingMedia({
                  sessionId: numericSessionId,
                  mid: mid ?? null,
                  mediaType: "audio",
                  url: att.url,
                });
                const processed = await processAudioMedia({
                  mediaId: rec.id,
                  url: att.url,
                  existingTranscript: rec.transcript,
                  existingContentHash: rec.contentHash,
                  existingTranscriptionModel: rec.transcriptionModel,
                });
                return {
                  mediaType: "audio",
                  failed: false,
                  transcript: processed.transcript,
                  transcriptModel: processed.model,
                  mediaId: rec.id,
                };
              }
              if (att.mediaType === "image") {
                const rec = await recordIncomingMedia({
                  sessionId: numericSessionId,
                  mid: mid ?? null,
                  mediaType: "image",
                  url: att.url,
                });
                const processed = await processImageMedia({
                  mediaId: rec.id,
                  url: att.url,
                  existingDescription: rec.description,
                  existingContentHash: rec.contentHash,
                  existingVisionModel: rec.visionModel,
                  existingVisibleText: rec.visibleText,
                  existingTags: rec.tags,
                  existingStructuredJson: rec.structuredJson,
                });
                return {
                  mediaType: "image",
                  failed: false,
                  block: buildUserMediaBlock({
                    mediaType: "image",
                    mediaId: rec.id,
                    description: processed.description,
                    visibleText: processed.visibleText,
                    structured: processed.structured,
                  }),
                  visionModel: processed.model,
                  mediaId: rec.id,
                };
              }
              if (att.mediaType === "video") {
                const rec = await recordIncomingMedia({
                  sessionId: numericSessionId,
                  mid: mid ?? null,
                  mediaType: "video",
                  url: att.url,
                });
                const processed = await processVideoMedia({
                  mediaId: rec.id,
                  url: att.url,
                  existingDescription: rec.description,
                  existingContentHash: rec.contentHash,
                  existingVisionModel: rec.visionModel,
                  existingVisibleText: rec.visibleText,
                  existingTags: rec.tags,
                  existingStructuredJson: rec.structuredJson,
                });
                return {
                  mediaType: "video",
                  failed: false,
                  block: buildUserMediaBlock({
                    mediaType: "video",
                    mediaId: rec.id,
                    description: processed.description,
                    visibleText: processed.visibleText,
                    structured: processed.structured,
                  }),
                  visionModel: processed.model,
                  mediaId: rec.id,
                };
              }
              const rec = await recordIncomingMedia({
                sessionId: numericSessionId,
                mid: mid ?? null,
                mediaType: att.mediaType,
                url: att.url,
                status: "stored",
              });
              return {
                mediaType: att.mediaType,
                failed: false,
                mediaId: rec.id,
              };
            } catch (e) {
              console.error("[IncomingMedia] attachment handling failed", {
                ...errInfo(e),
                mediaType: att.mediaType,
              });
              return { mediaType: att.mediaType, failed: true };
            }
          };

          // Bounded concurrency per type, groups run concurrently and
          // results are reassembled in attachment order below: images 3
          // (latency ≈ slowest call instead of the sum), audio 2, videos 1
          // (each can be 25MB of base64 in Worker memory), files trivial.
          const outcomes: AttachmentOutcome[] = new Array(attachments.length);
          const byType = (t: ParsedAttachment["mediaType"]) =>
            attachments
              .map((att, i) => ({ att, i }))
              .filter((x) => x.att.mediaType === t);
          await Promise.all([
            mapWithConcurrency(byType("image"), 3, async ({ att, i }) => {
              outcomes[i] = await processOne(att);
            }),
            mapWithConcurrency(byType("audio"), 2, async ({ att, i }) => {
              outcomes[i] = await processOne(att);
            }),
            mapWithConcurrency(byType("video"), 1, async ({ att, i }) => {
              outcomes[i] = await processOne(att);
            }),
            mapWithConcurrency(byType("file"), 8, async ({ att, i }) => {
              outcomes[i] = await processOne(att);
            }),
          ]);

          const transcripts: string[] = [];
          const mediaBlocks: string[] = [];
          let audioSeen = 0;
          let audioFailed = 0;
          let imageSeen = 0;
          let imageFailed = 0;
          let videoSeen = 0;
          let videoFailed = 0;
          for (const oc of outcomes) {
            if (oc.mediaType === "audio") {
              audioSeen++;
              if (oc.failed) audioFailed++;
              else {
                if (oc.transcript) transcripts.push(oc.transcript);
                if (!audioTranscriptionModel && oc.transcriptModel)
                  audioTranscriptionModel = oc.transcriptModel;
                if (oc.mediaId != null) mediaIdsForText.push(oc.mediaId);
              }
            } else if (oc.mediaType === "image") {
              imageSeen++;
              if (oc.failed) imageFailed++;
              else {
                if (oc.block) mediaBlocks.push(oc.block);
                if (!visionModelUsed && oc.visionModel)
                  visionModelUsed = oc.visionModel;
                if (oc.mediaId != null) mediaIdsForText.push(oc.mediaId);
              }
            } else if (oc.mediaType === "video") {
              videoSeen++;
              if (oc.failed) videoFailed++;
              else {
                if (oc.block) mediaBlocks.push(oc.block);
                if (!visionModelUsed && oc.visionModel)
                  visionModelUsed = oc.visionModel;
                if (oc.mediaId != null) mediaIdsForText.push(oc.mediaId);
              }
            } else if (!oc.failed && oc.mediaId != null) {
              mediaIdsForText.push(oc.mediaId);
            }
          }
          mediaCountForLimit = transcripts.length + mediaBlocks.length;
          // Late-photo follow-up: if this session's lead was already sent
          // to Telegram, re-queue it so the new photo follows as a reply.
          // Fires for any image seen (bytes are archived before vision, so
          // even a vision-failed photo may be deliverable); the queue/send
          // path itself decides what is still unsent. No-op when no lead
          // Telegram message exists yet.
          if (imageSeen > 0 && numericSessionId) {
            void requeueLeadTelegramForSessionDbId(numericSessionId).catch(
              (e) =>
                console.error(
                  "[TelegramPhase] late-photo requeue failed",
                  errInfo(e),
                ),
            );
          }
          if (transcripts.length > 0 || mediaBlocks.length > 0) {
            effectiveText = [effectiveText, ...transcripts, ...mediaBlocks]
              .filter(Boolean)
              .join("\n")
              .trim();
          } else if (
            audioSeen > 0 &&
            audioFailed === audioSeen &&
            !effectiveText
          ) {
            await sendTextMessage(
              psid,
              "Nu am putut transcrie mesajul vocal. Te rog trimite întrebarea ca text sau încearcă din nou cu un mesaj vocal mai clar.",
            ).catch(() => {});
            return;
          } else if (!effectiveText && audioSeen === 0) {
            const imageAllFailed = imageSeen > 0 && imageFailed === imageSeen;
            const videoAllFailed = videoSeen > 0 && videoFailed === videoSeen;
            if (imageAllFailed && videoAllFailed) {
              await sendTextMessage(
                psid,
                "Am primit fotografia și videoclipul, dar nu le-am putut vedea clar. Te rog trimite o fotografie mai clară, un clip mai scurt sau descrie pe scurt ce se vede în ele.",
              ).catch(() => {});
              return;
            }
            if (imageAllFailed) {
              await sendTextMessage(
                psid,
                "Am primit fotografia, dar nu am putut-o vedea clar. Te rog trimite o fotografie mai clară, mai de aproape, sau descrie ce se vede în ea.",
              ).catch(() => {});
              return;
            }
            if (videoAllFailed) {
              await sendTextMessage(
                psid,
                "Am primit videoclipul, dar nu l-am putut analiza. Te rog trimite un clip mai scurt și mai clar, o fotografie a zonei, sau descrie pe scurt ce vrei să știu.",
              ).catch(() => {});
              return;
            }
            await sendTextMessage(
              psid,
              "Am primit fișierul. Momentan pot procesa mesaje text, vocale și fotografii — te rog descrie pe scurt ce vrei să știu, trimite un mesaj vocal sau o fotografie.",
            ).catch(() => {});
            return;
          }
        }
      } finally {
        await coord.decPendingMedia(psid).catch(() => {});
      }
    }

    const text = effectiveText;
    if (!text) {
      console.log("[Messenger] non-text message received", meta);
      await sendTextMessage(
        psid,
        "I can only help with text, voice, or photo messages for now. Please send your question as text, as a voice message, or as a photo.",
      );
      return;
    }
    const cleaned = text.replace(/[\u0000-\u001F\u007F]/g, "").trim();
    const maxTextLen =
      mediaCountForLimit > 0 ? mediaTextLimit(mediaCountForLimit) : 2000;
    if (!cleaned || cleaned.length > maxTextLen) {
      console.warn("[Messenger] invalid text length", {
        ...meta,
        cleanedLen: cleaned.length,
      });
      await sendTextMessage(
        psid,
        `Please send a message between 1 and ${maxTextLen} characters.`,
      );
      return;
    }

    const sessionId = messengerSessionKey(psid);

    // In-chat lead capture (one-shot data collection): only "cancel" is
    // handled instantly here. All data messages go through the same 5-10s
    // debounce buffer, so a burst of messages is validated in ONE pass.
    const activeCapture = getLeadCapture(sessionId);
    const bufferText = activeCapture
      ? (quickPayload && !quickPayload.startsWith("lead:intent:")
          ? String(quickPayload)
          : cleaned
        ).trim()
      : cleaned;
    if (activeCapture && isCancelLeadCapture(bufferText)) {
      clearLeadCapture(sessionId);
      await sendTextMessage(psid, cancelLeadCapture(activeCapture.lang)).catch(
        (e) =>
          console.error("[Lead] cancel message failed", {
            psid: maskPsid(psid),
            sessionId,
            ...errInfo(e),
          }),
      );
      console.log(
        "[Lead] capture_cancelled " +
          JSON.stringify({
            ts: new Date().toISOString(),
            psid: maskPsid(psid),
            sessionId,
          }),
      );
      return;
    }

    // Buffer message and (re)arm the debounce timer (5-10s, humanized).
    // Each new message restarts the timer, so messages sent one by one
    // merge into a single buffered turn answered with ONE reply. The
    // coordinator owns the mechanics: in-memory timer on Node, Durable
    // Object alarm on Workers (survives isolate eviction; see
    // do/messengerTurn.ts). Deferral while sibling media is in flight is
    // handled inside the coordinator implementations.
    const delay = 5000 + Math.floor(Math.random() * 5000); // uniform 5-10s
    const bufferedBefore =
      (await coord.peekBuffer(psid))?.texts.length ?? 0;
    if (bufferedBefore > 0) {
      console.log("[Messenger] debounce reset, replacing pending buffer", {
        ...meta,
        bufferedBefore,
      });
    }
    console.log("[Messenger] buffered message", {
      ...meta,
      bufferedCount: bufferedBefore + 1,
      delayMs: delay,
    });
    return coord.enqueueText(
      psid,
      {
        text: bufferText,
        mediaIds: mediaIdsForText,
        transcriptionModel: audioTranscriptionModel,
        visionModel: visionModelUsed,
      },
      delay,
    );
  } catch (err) {
    console.error("[Messenger] handleMessengerEvent error", {
      ...meta,
      ...errInfo(err),
    });
    return;
  }
}
