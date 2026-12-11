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
  getSessionCustomerName,
  loadThread,
  messengerSessionKey,
} from "../lib/sessions.js";
import {
  msgBuffers,
  processedMids,
  createMsgBuffer,
  getLeadCapture,
  clearLeadCapture,
  leadCaptures,
  type MsgBuffer,
} from "../state/messengerState.js";
import { processMessengerBuffer } from "./messengerBuffer.js";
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
export async function handleMessengerEvent(ev: MessengerEvent): Promise<void> {
  const psid = ev.sender?.id;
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
            await handleLeadCaptureTurn(psid, sessionId, existingCapture, buttonText, {
              explicitIntent: intent,
            }).catch((e) =>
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
        const started = startLeadCapture(intent, lang, customerName, seedMessages);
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

    const text = ev.message?.text?.trim();
    if (!text) {
      console.log("[Messenger] non-text message received", meta);
      await sendTextMessage(
        psid,
        "I can only help with text messages for now. Please send your question as text.",
      );
      return;
    }
    const cleaned = text.replace(/[\u0000-\u001F\u007F]/g, "").trim();
    if (!cleaned || cleaned.length > 2000) {
      console.warn("[Messenger] invalid text length", {
        ...meta,
        cleanedLen: cleaned.length,
      });
      await sendTextMessage(
        psid,
        "Please send a message between 1 and 2000 characters.",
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

    // Buffer message and reset debounce timer (5-10s, humanized). Each new
    // message restarts the timer, so messages sent one by one merge into a
    // single buffered turn answered with ONE reply.
    let buf = msgBuffers.get(psid);
    if (!buf) {
      buf = createMsgBuffer();
      msgBuffers.set(psid, buf);
    } else {
      if (buf.timer) clearTimeout(buf.timer);
      console.log("[Messenger] debounce reset, replacing pending buffer", {
        ...meta,
        bufferedBefore: buf.texts.length,
      });
      buf.resolveDone();
      let resolveDone!: () => void;
      const done = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      buf.done = done;
      buf.resolveDone = resolveDone;
    }
    const b = buf as MsgBuffer;
    b.texts.push(bufferText);
    if (b.timer) clearTimeout(b.timer);
    const delay = 5000 + Math.floor(Math.random() * 5000); // uniform 5-10s
    console.log("[Messenger] buffered message", {
      ...meta,
      bufferedCount: b.texts.length,
      delayMs: delay,
    });
    b.timer = setTimeout(() => {
      console.log("[Messenger] debounce timer fired", {
        psid: maskPsid(psid),
        bufferedCount: b.texts.length,
      });
      processMessengerBuffer(psid).catch((e) =>
        console.error("[Messenger] processMessengerBuffer unhandled error", {
          psid: maskPsid(psid),
          ...errInfo(e),
        }),
      );
    }, delay);
    return b.done;
  } catch (err) {
    console.error("[Messenger] handleMessengerEvent error", {
      ...meta,
      ...errInfo(err),
    });
    return;
  }
}
