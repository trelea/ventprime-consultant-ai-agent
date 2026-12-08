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
  type LeadIntent,
} from "../lib/lead.js";
import {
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

function getPageId(): string {
  return process.env.META_PAGE_ID || "";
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
    // handled instantly here. All data messages go through the same 5-8s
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

    // Buffer message and reset debounce timer (5-8s, humanized)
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
    const delay = 5000 + Math.floor(Math.random() * 3000);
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
