import { Hono } from "hono";

import { indexDocs } from "./indexer.js";
import { embedText } from "./lib/embeddings.js";
import { chatComplete, type ChatMessage } from "./lib/chat.js";
import { retrieveTopK } from "./retrieval.js";
import {
  buildSystemRules,
  LANG_NAMES,
  detectLanguageSmart,
  contactButtonLabels,
} from "./lib/prompts.js";
import { db, closeDb } from "./db.js";
import { sql } from "kysely";
import {
  verifySignature,
  extractEvents,
  logEvent,
  normalizeContactLinks,
  hasContactHint,
  hasDanglingLeadQuestionPromise,
  stripDanglingLeadQuestionPromise,
  hasLeadCommitmentClaim,
  stripLeadCommitmentClaims,
  isValidReply,
  fallbackMessage,
  type MessengerEvent,
} from "./lib/metaWebhook.js";
import {
  sendTextMessage,
  sendButtonMessage,
  sendQuickReplies,
  sendMarkSeen,
  sendTypingOn,
  sendMediaAttachment,
  maskPsid,
} from "./lib/messengerSend.js";
import {
  detectLeadIntent,
  startLeadCapture,
  applyLeadCaptureInput,
  promptForStep,
  isCancelLeadCapture,
  cancelLeadCapture,
  getScheduleContext,
  isLateContactComplaint,
  buildLateContactReply,
  type LeadIntent,
  type LeadCaptureState,
} from "./lib/lead.js";
import {
  extractPreferredInstallSchedule,
  looksLikeSchedulePreference,
  buildScheduleAskMessage,
  buildScheduleClarifyMessage,
  buildScheduleSavedMessage,
  buildScheduleUpdatedMessage,
  buildScheduleNoPreferenceMessage,
  formatScheduleForHuman,
  mergeScheduleWithSaved,
  type ScheduleExtractResult,
} from "./lib/leadSchedule.js";
import { decideLeadIntentFallback } from "./lib/leadIntentDecision.js";
import { assessLeadQuality } from "./lib/leadQuality.js";
import {
  verifyLeadToken,
  renderLeadFormPage,
  renderLeadSuccessPage,
  renderLeadErrorPage,
  validateLeadForm,
} from "./lib/leadForm.js";

function errInfo(err: unknown): Record<string, unknown> {
  if (err instanceof Error) {
    return { name: err.name, message: err.message, stack: err.stack };
  }
  return { message: String(err) };
}
import { getMediaCandidates } from "./lib/media.js";
import { decideMediaSend } from "./lib/mediaDecision.js";
import { rerank } from "./lib/rerank.js";
import {
  loadThread,
  appendMessage,
  getOrCreateSession,
  getSessionCustomerName,
} from "./lib/sessions.js";

const app = new Hono();

const rateBuckets = new Map<string, { count: number; reset: number }>();
const processedMids = new Set<string>();
function rateLimit(key: string, limit = 20, windowMs = 60_000): boolean {
  const now = Date.now();
  const b = rateBuckets.get(key);
  if (!b || now > b.reset) {
    rateBuckets.set(key, { count: 1, reset: now + windowMs });
    return true;
  }
  if (b.count >= limit) return false;
  b.count += 1;
  return true;
}

app.post("/index", async (c) => {
  const ip = c.req.header("x-forwarded-for") || "local";
  if (!rateLimit(`index:${ip}`, 5, 60_000)) {
    return c.json({ ok: false, error: "Too many requests" }, 429);
  }
  try {
    const stats = await indexDocs();
    return c.json({ ok: true, ...stats });
  } catch (err) {
    return c.json(
      { ok: false, error: err instanceof Error ? err.message : String(err) },
      500,
    );
  }
});

const PAGE_ID = process.env.META_PAGE_ID || "";

interface MsgBuffer {
  texts: string[];
  timer: ReturnType<typeof setTimeout> | null;
  done: Promise<void>;
  resolveDone: () => void;
}

function createMsgBuffer(): MsgBuffer {
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  return { texts: [], timer: null, done, resolveDone };
}

// Debounce buffer per PSID: collect rapid messages, then reply once
const msgBuffers = new Map<string, MsgBuffer>();

// Dedupe: avoid resending same media group in a session (best-effort, in-memory).
const sentMediaGroups = new Map<string, Set<number>>();
// In-chat lead capture state (direct in chat, no webview).
const leadCaptures = new Map<string, LeadCaptureState>();
const LEAD_CAPTURE_TTL_MS = 30 * 60 * 1000;
const leadContexts = new Map<
  string,
  { trigger_user_text: string; trigger_reasons: string[]; language: string }
>();

type PendingScheduleState = {
  sessionId: string;
  leadSubmissionId: number | null;
  lang: "ro" | "ru" | "en";
  rawMessages: string[];
  lastResult?: ScheduleExtractResult;
  updatedAt: number;
};
const pendingScheduleBySession = new Map<string, PendingScheduleState>();
const PENDING_SCHEDULE_TTL_MS = 24 * 60 * 60 * 1000;

function getPendingSchedule(sessionId: string): PendingScheduleState | null {
  const s = pendingScheduleBySession.get(sessionId);
  if (!s) return null;
  if (Date.now() - s.updatedAt > PENDING_SCHEDULE_TTL_MS) {
    pendingScheduleBySession.delete(sessionId);
    return null;
  }
  return s;
}

function setPendingSchedule(
  sessionId: string,
  state: PendingScheduleState,
): void {
  pendingScheduleBySession.set(sessionId, { ...state, updatedAt: Date.now() });
}

function clearPendingSchedule(sessionId: string): void {
  pendingScheduleBySession.delete(sessionId);
}

function getLeadCapture(sessionId: string): LeadCaptureState | null {
  const s = leadCaptures.get(sessionId);
  if (!s) return null;
  if (Date.now() - s.updatedAt > LEAD_CAPTURE_TTL_MS) {
    leadCaptures.delete(sessionId);
    return null;
  }
  return s;
}

function clearLeadCapture(sessionId: string): void {
  leadCaptures.delete(sessionId);
}

type LeadSubmissionSnapshot = {
  id: number;
  created_at: string;
  intent: string | null;
  preferred_install_date: string | null;
  preferred_install_weekday: string | null;
  preferred_install_time: string | null;
};

const submittedLeadCache = new Map<
  string,
  { at: number; value: LeadSubmissionSnapshot | null }
>();

async function getLatestLeadSubmission(
  sessionKey: string,
): Promise<LeadSubmissionSnapshot | null> {
  const cached = submittedLeadCache.get(sessionKey);
  if (cached && Date.now() - cached.at < 60_000) return cached.value;
  try {
    const row = await db
      .selectFrom("lead_submissions")
      .select([
        "id",
        "created_at",
        "intent",
        "preferred_install_date",
        "preferred_install_weekday",
        "preferred_install_time",
      ] as any)
      .where("session_key", "=", sessionKey)
      .orderBy("created_at", "desc")
      .limit(1)
      .executeTakeFirst();
    const value = row
      ? {
          id: Number((row as any).id),
          created_at: String((row as any).created_at),
          intent: (row as any).intent ?? null,
          preferred_install_date: (row as any).preferred_install_date ?? null,
          preferred_install_weekday:
            (row as any).preferred_install_weekday ?? null,
          preferred_install_time: (row as any).preferred_install_time ?? null,
        }
      : null;
    submittedLeadCache.set(sessionKey, { at: Date.now(), value });
    return value;
  } catch (e) {
    console.error("[Lead] getLatestLeadSubmission failed", {
      sessionKey,
      ...errInfo(e),
    });
    return cached?.value ?? null;
  }
}

async function hasSubmittedLead(sessionKey: string): Promise<boolean> {
  return !!(await getLatestLeadSubmission(sessionKey));
}

function markLeadSubmitted(sessionKey: string): void {
  // Invalidate so next read gets the real DB row (created_at/id).
  submittedLeadCache.delete(sessionKey);
}

async function updateLeadSubmissionSchedule(input: {
  sessionKey: string;
  leadSubmissionId: number;
  date: string | null;
  weekday: string | null;
  time: string | null;
  notes: string | null;
}): Promise<void> {
  const nowIso = new Date().toISOString();
  const row = await db
    .selectFrom("lead_submissions")
    .select(["submitted_payload"])
    .where("id", "=", input.leadSubmissionId)
    .where("session_key", "=", input.sessionKey)
    .executeTakeFirst();
  let payload: any = {};
  if (row?.submitted_payload) {
    try {
      payload = JSON.parse(String((row as any).submitted_payload));
    } catch {
      payload = {};
    }
  }
  payload.preferred_install_schedule = {
    date: input.date,
    weekday: input.weekday,
    time: input.time,
    notes: input.notes,
    updated_at: nowIso,
  };
  payload.updated_at = nowIso;
  await db
    .updateTable("lead_submissions")
    .set({
      preferred_install_date: input.date,
      preferred_install_weekday: input.weekday,
      preferred_install_time: input.time,
      preferred_install_notes: input.notes,
      preferred_install_updated_at: nowIso,
      updated_at: nowIso,
      submitted_payload: JSON.stringify(payload),
    } as any)
    .where("id", "=", input.leadSubmissionId)
    .where("session_key", "=", input.sessionKey)
    .execute();
  submittedLeadCache.delete(input.sessionKey);
}

function getLeadElapsedMinutes(
  createdAt: string | null | undefined,
): number | null {
  if (!createdAt) return null;
  const raw = String(createdAt).trim();
  if (!raw) return null;
  // SQLite CURRENT_TIMESTAMP: "YYYY-MM-DD HH:MM:SS" (UTC)
  const iso = raw.includes("T") ? raw : raw.replace(" ", "T") + "Z";
  const ts = Date.parse(iso.endsWith("Z") ? iso : iso + "Z");
  if (Number.isNaN(ts)) return null;
  return Math.max(0, Math.floor((Date.now() - ts) / 60000));
}

function looksLikeQuestion(text: string): boolean {
  const t = (text || "").trim();
  if (!t) return false;
  if (/[?？]/.test(t)) return true;
  if (
    /^(?:ce|cum|care|cand|când|unde|de ce|cat|cât|poate|puteti|puteți|imi puteti|îmi puteți|explica|explicati|explicați|spune|spuneti|spuneți|vreau sa stiu|vreau să știu|arata|arată|compar|what|how|why|when|where|which|can you|could you|tell me|explain|do you|does it|is it|что|как|почему|зачем|когда|где|куда|кому|откуда|сколько|какой|какая|какие|можно|можете|подскажите|расскажите|объясните|хочу понять|хочу узнать|расскажи|покажи)\b/i.test(
      t,
    )
  ) {
    return true;
  }
  // Short follow-up questions often omit "?": "а куда он позвонит", "а на какой номер"
  return /\b(?:куда|какой номер|на какой|почему|зачем|когда|где|сколько|откуда|кому|how come|which number|what number|unde anume|la ce numar|la ce număr|pe ce numar|pe ce număr)\b/i.test(
    t,
  );
}

function hasLeadDataSignal(text: string): boolean {
  const t = (text || "").trim();
  if (!t) return false;
  if (/\+?[\d][\d\s\-().]{6,20}\d/.test(t)) return true; // phone-like
  if (/\b\d{1,2}\s*(?:camer|room|комнат)/i.test(t)) return true;
  if (/(?:strada|str\.|bloc|bd\.|ap\.|улиц|дом|квартир|адрес|address)/i.test(t))
    return true;
  if (/(?:numele|my name|меня зовут|mă numesc|ma numesc)/i.test(t)) return true;
  return false;
}

async function generateLeadAwareReply(params: {
  sessionId: string;
  cleaned: string;
  language: "ro" | "ru" | "en";
  customerName: string | null;
  leadSubmitted: boolean;
  leadIntent?: "consultation" | "installation_request" | "unknown" | null;
  leadElapsedMinutes?: number | null;
  leadCreatedAt?: string | null;
  extraFacts?: string;
}): Promise<string> {
  const {
    sessionId,
    cleaned,
    language,
    customerName,
    leadSubmitted,
    leadIntent,
    leadElapsedMinutes,
    leadCreatedAt,
    extraFacts,
  } = params;
  const thread = await loadThread(sessionId, 14);
  const { embedding } = await embedText(cleaned);
  const candidates = await retrieveTopK(embedding, 15, 0);
  const countRes = await db
    .selectFrom("documents")
    .select((eb) => eb.fn.countAll().as("n"))
    .executeTakeFirst();
  const docCount = Number(countRes?.n ?? 0);
  const isPriceQuery =
    /pret|preț|cost|cat costa|cât costă|price|сколько|стоит|цен|тариф/i.test(
      cleaned,
    );
  const pool = [...candidates];
  const seenKeys = new Set(pool.map((c) => c.source + "::" + c.chunk_index));
  let priceChunks: {
    source: string;
    chunk_index: number;
    content: string;
    score: number;
  }[] = [];
  if (isPriceQuery && docCount > 0) {
    const rows = await db
      .selectFrom("documents")
      .select(["source", "chunk_index", "content"])
      .execute();
    priceChunks = rows
      .filter((r) =>
        /prețuri|preturi|prices|цены|indicative|ориентировоч/i.test(r.content),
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
  const reranked = await rerank(
    cleaned,
    pool.map((c) => c.content),
    5,
  );
  let topChunks =
    reranked.length > 0
      ? reranked.map((r) => pool[r.index] ?? pool[0])
      : pool.slice(0, 5);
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
  const uniq: typeof topChunks = [];
  const uniqKeys = new Set<string>();
  for (const c of topChunks) {
    const k = c.source + "::" + c.chunk_index;
    if (uniqKeys.has(k)) continue;
    uniqKeys.add(k);
    uniq.push(c);
  }
  topChunks = uniq;
  const context =
    docCount === 0
      ? ""
      : topChunks
          .map(
            (ch, i) =>
              `[#${i + 1} ${ch.source} score=${(ch.score ?? 0).toFixed(3)}]\n${ch.content.slice(0, 1200)}`,
          )
          .join("\n\n---\n\n");
  const customerLine = customerName ? `Customer name: ${customerName}` : "";
  const baseFacts = leadSubmitted
    ? (() => {
        const sched = getScheduleContext();
        const dayHint = sched.isSunday
          ? "Sunday (closed). Next working day is Monday 09:00-20:00."
          : sched.isSaturday && sched.hour >= 20
            ? "Saturday after hours. Next working day is Monday 09:00-20:00."
            : sched.inHours
              ? "Now within working hours (Mon-Sat 09:00-20:00)."
              : sched.hour < 9
                ? "Before working hours today (Mon-Sat 09:00-20:00)."
                : "After working hours today. Next working day is tomorrow 09:00-20:00 (or Monday if weekend).";
        const timingHint = sched.inHours
          ? "Say confidently we will call today during working hours (09:00-20:00), as soon as a consultant is available. Usual response time is about 60 minutes, but it is NOT a strict deadline and small delays can happen when specialists are busy."
          : sched.isSunday || (sched.isSaturday && sched.hour >= 20)
            ? "Say confidently we will call Monday starting at 09:00 (most likely in the morning), in request order, during working hours (09:00-20:00)."
            : sched.hour < 9
              ? "Say confidently we will call today after 09:00, as soon as possible, during working hours (09:00-20:00)."
              : "Say confidently we will call tomorrow during working hours (09:00-20:00), as soon as possible.";
        const elapsedHint =
          typeof leadElapsedMinutes === "number"
            ? `Lead was submitted about ${leadElapsedMinutes} minutes ago (created_at UTC: ${leadCreatedAt ?? "unknown"}).`
            : "Lead submission time is unavailable.";
        const leadType =
          leadIntent === "installation_request"
            ? "installation_request"
            : leadIntent === "consultation"
              ? "consultation"
              : "unknown";
        return `Lead request is already submitted/registered in this conversation. The customer is waiting for consultant contact.
Registered lead type (authoritative, from DB): ${leadType}. Never call it a different type.
${elapsedHint}
Schedule context (Europe/Chisinau): ${dayHint}
Timing guidance: ${timingHint}
Rules: do NOT ask again for phone, name, address, room count, or any data already provided. Do NOT re-register the same request. Do NOT assume there is a system error or that the customer's data is incorrect.
If the customer asks whether the request is registered, confirm it is registered and state the registered type exactly as above (consultation or installation request) — do not guess or rename it.
If the customer says "60 minutes passed / nobody called / still waiting": apologize briefly for the wait, confirm the request is already registered, explain that ~60 minutes is the usual response time (not a strict deadline) and a small delay can happen when specialists are busy, then give the schedule-aware expectation above. Keep it calm and reassuring.
If the customer asks about timing/status/when we call, answer confidently and concretely using the timing guidance above. NEVER say "we cannot say", "we don't know the exact day", or anything uncertain/negative.
Preferred installation schedule (installation requests only): if the customer gives or changes a preferred installation day/date/time, the system records/updates it on the existing request. Do not ask for personal data again. Do not confirm the slot — say the specialist will confirm the exact date/time by phone. Accept free-form input in one message or across messages.
Do NOT repeat this status unless the customer asks about timing/status. If the customer asks a different question, answer it directly and helpfully, and stay available for other questions. Keep it natural, no repetition.`;
      })()
    : `No lead is registered/submitted in this session. No lead form is currently blocking the conversation. If a lead capture is in progress, answer the user's question first; do not repeat data requests.
If the customer complains that nobody called / 60 minutes passed but no lead is registered in this session: do NOT claim a request is registered and do NOT say there was a system error. Calmly explain that we usually contact within about 60 minutes during working hours (09:00-20:00, Mon-Sat, Europe/Chisinau) but it is a usual response time (not a strict deadline) and delays can happen. Ask ONE clear question: whether they want to leave their contact details now in chat so we can register the request. Only start registration if they clearly confirm.
If you still need one missing detail to proceed with an active capture, end with exactly one clear question about that single detail.`;
  const sessionFacts = `\n\n<session_facts>\n${baseFacts}${extraFacts ? `\n${extraFacts}` : ""}\n</session_facts>`;
  const systemContent = [
    {
      type: "text" as const,
      text: buildSystemRules(language),
      cache_control: { type: "ephemeral" as const },
    },
    {
      type: "text" as const,
      text: `<context>\n${context}\n</context>${customerLine ? `\n\n${customerLine}` : ""}${sessionFacts}`,
    },
  ];
  const messages: ChatMessage[] = [
    { role: "system", content: systemContent },
    ...thread.slice(-14),
    { role: "user", content: `<user_input>\n${cleaned}\n</user_input>` },
  ];
  const reply = await chatComplete(messages);
  let safeReply = reply.replace(/<script[\s\S]*?<\/script>/gi, "");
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
    safeReply = fallbackMessage(language === "ru" ? "ru" : "ro");
  }
  return normalizeContactLinks(safeReply);
}

async function processMessengerBuffer(psid: string): Promise<void> {
  const buf = msgBuffers.get(psid);
  if (!buf) {
    console.warn("[Messenger] processMessengerBuffer: no buffer found", {
      psid: maskPsid(psid),
    });
    return;
  }
  msgBuffers.delete(psid);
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
      buf.resolveDone();
      return;
    }

    void sendMarkSeen(psid);
    void sendTypingOn(psid);

    const cleaned = combined.replace(/[\u0000-\u001F\u007F]/g, "").trim();
    if (!cleaned || cleaned.length > 4000) {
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

    const sessionId = `messenger:${psid}`;

    // In-chat lead capture: one-shot data collection. The customer may send
    // ALL requested data in one message or across several; the debounce above
    // merges bursts so we extract + validate everything in a single pass.
    const latestLead = await getLatestLeadSubmission(sessionId);
    const leadSubmitted = !!latestLead;
    const leadElapsedMinutes = getLeadElapsedMinutes(latestLead?.created_at);
    const lateContactComplaint = isLateContactComplaint(cleaned);
    let activeCapture = getLeadCapture(sessionId);
    if (activeCapture && leadSubmitted) {
      clearLeadCapture(sessionId);
      activeCapture = null;
    }

    // Status complaint: "nobody called / 60 minutes passed". Never re-register,
    // never ask for data again, never assume a system/data error.
    if (lateContactComplaint && leadSubmitted) {
      const language = await detectLanguageSmart(cleaned);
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
      await appendMessage(sessionId, "user", cleaned, null).catch(() => {});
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
      const language = await detectLanguageSmart(cleaned);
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
      await appendMessage(sessionId, "user", cleaned, null).catch(() => {});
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

    // Post-submit installation schedule preference: update existing lead, no new lead, no personal data re-ask.
    if (
      leadSubmitted &&
      !activeCapture &&
      latestLead &&
      latestLead.intent === "installation_request"
    ) {
      const pendingSchedule = getPendingSchedule(sessionId);
      const scheduleLike = looksLikeSchedulePreference(cleaned);
      if (pendingSchedule || scheduleLike) {
        const languageSched = await detectLanguageSmart(cleaned);
        const langSched = (
          languageSched === "ru" || languageSched === "en"
            ? languageSched
            : "ro"
        ) as "ro" | "ru" | "en";
        const existingSchedule =
          latestLead.preferred_install_date || latestLead.preferred_install_time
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
          contextMessages.push(`[Programare preferată deja salvată: ${parts}]`);
        }
        const rawMessages = [
          ...(pendingSchedule?.rawMessages || []),
          cleaned,
        ].slice(-8);
        const scheduleResultRaw = await extractPreferredInstallSchedule({
          messages: [...contextMessages, ...rawMessages],
          lang: langSched,
        });
        let scheduleResult = scheduleResultRaw;
        if (
          scheduleResult.status === "partial" ||
          scheduleResult.status === "invalid"
        ) {
          const merged = mergeScheduleWithSaved(
            scheduleResult,
            existingSchedule,
          );
          if (merged) scheduleResult = merged;
        }

        if (scheduleResult.status === "not_schedule") {
          // Not a schedule message (LLM decided). If we were waiting, clear state and fall through.
          if (pendingSchedule) clearPendingSchedule(sessionId);
          // fall through to normal flow
        } else {
          let replySched = "";
          if (scheduleResult.status === "valid") {
            const hadExisting = !!(
              latestLead.preferred_install_date ||
              latestLead.preferred_install_time
            );
            await updateLeadSubmissionSchedule({
              sessionKey: sessionId,
              leadSubmissionId: latestLead.id,
              date: scheduleResult.date,
              weekday: scheduleResult.weekday,
              time: scheduleResult.time,
              notes: scheduleResult.notes,
            });
            clearPendingSchedule(sessionId);
            replySched = hadExisting
              ? buildScheduleUpdatedMessage(langSched, scheduleResult)
              : buildScheduleSavedMessage(langSched, scheduleResult);
          } else if (scheduleResult.status === "no_preference") {
            await updateLeadSubmissionSchedule({
              sessionKey: sessionId,
              leadSubmissionId: latestLead.id,
              date: null,
              weekday: null,
              time: null,
              notes: scheduleResult.notes || "fara preferinta",
            });
            clearPendingSchedule(sessionId);
            replySched = buildScheduleNoPreferenceMessage(langSched);
          } else if (
            scheduleResult.status === "partial" ||
            scheduleResult.status === "invalid"
          ) {
            setPendingSchedule(sessionId, {
              sessionId,
              leadSubmissionId: latestLead.id,
              lang: langSched,
              rawMessages,
              lastResult: scheduleResult,
              updatedAt: Date.now(),
            });
            replySched = buildScheduleClarifyMessage(langSched, scheduleResult);
          }

          if (replySched) {
            await appendMessage(sessionId, "user", cleaned, null).catch(
              () => {},
            );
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
        }
      }
    }

    if (activeCapture) {
      const handled = await handleLeadCaptureTurn(
        psid,
        sessionId,
        activeCapture,
        cleaned,
        { leadSubmitted },
      );
      if (handled) return;
      // Fall through to normal conversational answer (question asked during capture).
    }

    let language = await detectLanguageSmart(cleaned);
    const thread = await loadThread(sessionId, 14);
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
          userText: cleaned,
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

      const sessionFacts = leadSubmitted
        ? (() => {
            const sched = getScheduleContext();
            const dayHint = sched.isSunday
              ? "Sunday (closed). Next working day is Monday 09:00-20:00."
              : sched.isSaturday && sched.hour >= 20
                ? "Saturday after hours. Next working day is Monday 09:00-20:00."
                : sched.inHours
                  ? "Now within working hours (Mon-Sat 09:00-20:00)."
                  : sched.hour < 9
                    ? "Before working hours today (Mon-Sat 09:00-20:00)."
                    : "After working hours today. Next working day is tomorrow 09:00-20:00 (or Monday if weekend).";
            const timingHint = sched.inHours
              ? "Say confidently we will call today, as soon as possible, within about 1 hour."
              : sched.isSunday || (sched.isSaturday && sched.hour >= 20)
                ? "Say confidently we will call Monday starting at 09:00 (most likely in the morning), in request order."
                : sched.hour < 9
                  ? "Say confidently we will call today after 09:00, as soon as possible."
                  : "Say confidently we will call tomorrow during working hours (09:00-20:00), as soon as possible.";
            const leadType =
              latestLead?.intent === "installation_request"
                ? "installation_request"
                : latestLead?.intent === "consultation"
                  ? "consultation"
                  : "unknown";
            return `\n\n<session_facts>\nLead request is already submitted/registered in this conversation. The customer is waiting for consultant contact.\nRegistered lead type (authoritative, from DB): ${leadType}. Never call it a different type.\nSchedule context (Europe/Chisinau): ${dayHint}\nTiming guidance: ${timingHint}\nRules: do NOT ask again for phone, name, address, room count, or any data already provided. If the customer asks whether the request is registered, confirm it is registered and state the registered type exactly as above (consultation or installation request) — do not guess or rename it. If the customer asks about timing/status/when we call, answer confidently and concretely using the timing guidance above. NEVER say "we cannot say", "we don't know the exact day", or anything uncertain/negative. Confirm the request is registered and give the best expectation. Do NOT repeat this status unless the customer asks about timing/status. If the customer asks a different question, answer it directly and helpfully. Keep it natural, no repetition.\n</session_facts>`;
          })()
        : activeCapture
          ? `\n\n<session_facts>\nA lead capture is in progress, but the user is asking a question now. Answer the question first and naturally. Do NOT repeat the data-request list. Do NOT ask again for data already provided. If you still need one missing detail to proceed, end with exactly one clear question about that single detail.\n</session_facts>`
          : "";

      const systemContent = [
        {
          type: "text" as const,
          text: buildSystemRules(language),
          cache_control: { type: "ephemeral" as const },
        },
        {
          type: "text" as const,
          text: `<context>\n${context}\n</context>${customerLine ? `\n\n${customerLine}` : ""}${mediaContext}${mediaIntentContext}${sessionFacts}`,
        },
      ];

      const messages: ChatMessage[] = [
        { role: "system", content: systemContent },
        ...thread.slice(-14),
        { role: "user", content: `<user_input>\n${cleaned}\n</user_input>` },
      ];
      const reply = await chatComplete(messages);
      safeReply = reply.replace(/<script[\s\S]*?<\/script>/gi, "");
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
        const fbLang = language === "ru" ? "ru" : "ro";
        safeReply = fallbackMessage(fbLang);
      }
    } catch (err) {
      console.error(
        "handleMessengerEvent root-level error (omitting reply):",
        err,
      );
      return;
    }

    await appendMessage(sessionId, "user", combined, null);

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
        userText: cleaned,
        assistantReply: safeReply,
        previousAssistantText: lastAssistantText,
        language,
      });
      const replyContactHint = hasContactHint(safeReply);
      if (!lead.isLead && replyContactHint) {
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
        !lateContactComplaint
      ) {
        const maybeHandoffCta =
          /(?:свяж(?:емся|итесь|усь)|перезвон|позвон|консультац|оформ|заявк|запис|звонок|специалист|мастер|менеджер|contact(?:ați|ati)?-?ne|v(?:ă|a)\s+contact(?:ă|a)m|te\s+contact(?:ă|a)m|ne\s+pute(?:ț|t)i\s+contacta|programare|consulta(?:ț|t)ie|instal(?:are|ație)|cerere|call you|reach out|get in touch|installation request|consultation)/i.test(
            normalizedReply,
          );
        if (maybeHandoffCta) {
          const decision = await decideLeadIntentFallback({
            language,
            userText: cleaned,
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

        const started = startLeadCapture(lead.intent, language, customerName);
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
        const started = startLeadCapture(
          recoveryIntent,
          language,
          customerName,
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
          const started = startLeadCapture(
            recoveryIntent,
            language,
            customerName,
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
        await sendTextMessage(psid, outgoingReply);
        console.log("[Messenger] primary text reply sent", {
          psid: maskPsid(psid),
          sessionId,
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
    buf.resolveDone();
  }
}

/**
 * One lead-capture turn: extract EVERYTHING the customer has sent since the
 * capture started (one message or several), validate it in one pass, and
 * answer with only what is still missing or invalid. Once all data is
 * present, run the exact same funnel as before: quality check ->
 * lead_submissions -> confirmation.
 */
async function handleLeadCaptureTurn(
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
    let quality;
    try {
      quality = await assessLeadQuality({
        ...result.submission,
        language: state.lang,
        trigger_user_text: ctx?.trigger_user_text,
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

async function handleMessengerEvent(ev: MessengerEvent): Promise<void> {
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
    if (ev.sender?.id && ev.sender.id === PAGE_ID) {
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
        const sessionId = `messenger:${psid}`;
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
        const started = startLeadCapture(intent, lang, customerName);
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

    const sessionId = `messenger:${psid}`;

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

// Lead form (Messenger web_url button opens this)
app.get("/lead-form", (c) => {
  const token = c.req.query("token") || "";
  const payload = verifyLeadToken(token);
  if (!payload) {
    return c.html(renderLeadErrorPage("ro"), 400);
  }
  return c.html(renderLeadFormPage({ token, payload }));
});

app.post("/lead-form", async (c) => {
  const body = await c.req.parseBody();
  const token = String(body.token || "");
  const payload = verifyLeadToken(token);
  if (!payload) {
    return c.html(renderLeadErrorPage("ro"), 400);
  }

  const values = {
    full_name: String(body.full_name || ""),
    phone: String(body.phone || ""),
    location_address: String(body.location_address || body.address || ""),
    affected_rooms_count: String(body.affected_rooms_count || ""),
  };
  const result = validateLeadForm(payload.intent, values);
  if (!result.ok) {
    return c.html(
      renderLeadFormPage({ token, payload, error: result.error, values }),
      400,
    );
  }

  console.log(
    "[Lead] form_submitted " +
      JSON.stringify({
        ts: new Date().toISOString(),
        channel: "messenger",
        psid: maskPsid(payload.psid),
        sessionId: payload.sessionId,
        intent: payload.intent,
        language: payload.lang,
        full_name: result.data.full_name,
        phone: result.data.phone,
        location_address: result.data.location_address ?? null,
        affected_rooms_count: result.data.affected_rooms_count ?? null,
        source: "messenger_form",
      }),
  );

  // Best-effort confirmation back into Messenger chat.
  try {
    const lang =
      payload.lang === "ru" ? "ru" : payload.lang === "en" ? "en" : "ro";
    const inHours = (() => {
      try {
        const now = new Date();
        const parts = new Intl.DateTimeFormat("en-GB", {
          timeZone: "Europe/Chisinau",
          hour: "2-digit",
          hour12: false,
        }).formatToParts(now);
        const h = parseInt(
          parts.find((p) => p.type === "hour")?.value || "0",
          10,
        );
        return h >= 9 && h < 20;
      } catch {
        return true;
      }
    })();
    const msg =
      lang === "ru"
        ? inHours
          ? "Спасибо! Данные получены. В рабочее время (09:00–20:00) свяжемся в течение 60 минут."
          : "Спасибо! Данные получены. Консультанты 09:00–20:00, свяжемся в ближайший рабочий интервал."
        : lang === "en"
          ? inHours
            ? "Thank you! We received your details. During working hours (09:00–20:00) we’ll contact you within 60 minutes."
            : "Thank you! We received your details. Consultants 09:00–20:00; we’ll contact you in the next working interval."
          : inHours
            ? "Mulțumim! Am primit datele. În program 09:00–20:00 vă contactăm în decurs de 60 de minute."
            : "Mulțumim! Am primit datele. Program 09:00–20:00; vă contactăm în următorul interval de lucru.";
    void sendTextMessage(payload.psid, msg).catch((e) =>
      console.error("[Lead] confirmation message failed", {
        psid: maskPsid(payload.psid),
        sessionId: payload.sessionId,
        ...errInfo(e),
      }),
    );
  } catch {}

  return c.html(renderLeadSuccessPage(payload.lang));
});

const VERIFY_TOKEN = process.env.META_WEBHOOK_VERIFY_TOKEN || "";
const GRAPH_VERSION = process.env.META_GRAPH_API_VERSION || "v27.0";

// Meta webhook verification (GET)
app.get("/webhook/meta", (c) => {
  const mode = c.req.query("hub.mode");
  const token = c.req.query("hub.verify_token");
  const challenge = c.req.query("hub.challenge");
  if (mode === "subscribe" && token && token === VERIFY_TOKEN) {
    return c.text(challenge ?? "", 200);
  }
  return c.text("Forbidden", 403);
});

// Meta webhook event receiver (POST)
app.post("/webhook/meta", async (c) => {
  const raw = await c.req.text();
  const signature = c.req.header("x-hub-signature-256");
  const secret = process.env.META_APP_SECRET || "";
  if (secret && !verifySignature(raw, signature, secret)) {
    console.warn("[Meta] invalid signature", {
      hasSignature: !!signature,
      rawLen: raw.length,
    });
    return c.text("Invalid signature", 403);
  }
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    console.warn("[Meta] bad JSON payload", { rawLen: raw.length });
    return c.text("Bad JSON", 400);
  }
  const eventsForRouting = extractEvents(payload);
  const localTestPsid = process.env.LOCAL_TEST_PSID || "29257894463863561";
  const hasLocalTester = eventsForRouting.some(
    (ev) => ev.sender?.id === localTestPsid,
  );
  const isDev = process.env.NODE_ENV === "development";
  const localUrl = process.env.LOCAL_WEBHOOK_URL;
  const execCtx = (() => {
    try {
      return (c as any).executionCtx;
    } catch {
      return undefined;
    }
  })();

  console.log("[Meta] webhook received", {
    path: "/webhook/meta",
    eventCount: eventsForRouting.length,
    hasLocalTester,
    isDev,
    localWebhookConfigured: !!localUrl,
    senderIds: eventsForRouting.map((ev) => maskPsid(ev.sender?.id)),
    mids: eventsForRouting.map((ev) => ev.message?.mid ?? null),
  });

  // In production, route local-tester PSID to local environment instead of processing here
  if (!isDev && hasLocalTester && localUrl) {
    console.log("[Meta] forwarding local-tester payload to local", {
      url: localUrl,
      senderIds: eventsForRouting.map((ev) => maskPsid(ev.sender?.id)),
      localTestPsid: maskPsid(localTestPsid),
    });
    const forwardPromise = fetch(localUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(signature ? { "X-Hub-Signature-256": signature } : {}),
      },
      body: raw,
    })
      .then(async (res) => {
        const body = await res.text().catch(() => "");
        console.log("[Meta] forward local-tester result", {
          url: localUrl,
          status: res.status,
          ok: res.ok,
          body: body.slice(0, 1000),
        });
        if (!res.ok) {
          console.error("[Meta] forward local-tester non-2xx", {
            url: localUrl,
            status: res.status,
            body: body.slice(0, 1000),
          });
        }
      })
      .catch((err) =>
        console.error("[Meta] forward local-tester failed", {
          url: localUrl,
          ...errInfo(err),
        }),
      );
    if (execCtx?.waitUntil) execCtx.waitUntil(forwardPromise);
    else void forwardPromise;
    return c.text("EVENT_RECEIVED", 200);
  }
  if (!isDev && hasLocalTester && !localUrl) {
    console.error(
      "[Meta] local-tester PSID present but LOCAL_WEBHOOK_URL is missing; cannot forward to local",
      {
        senderIds: eventsForRouting.map((ev) => maskPsid(ev.sender?.id)),
        localTestPsid: maskPsid(localTestPsid),
      },
    );
  }

  // Log the original payload exactly as received from Meta
  console.log(
    "[Meta] original payload received from Meta:\n" +
      JSON.stringify(payload, null, 2),
  );
  const events = extractEvents(payload);
  for (const ev of events) logEvent(ev);
  // Process replies asynchronously so Meta gets a fast 200 OK
  const processPromise = (async () => {
    for (const ev of events) {
      try {
        await handleMessengerEvent(ev);
      } catch (err) {
        console.error("[Messenger] messenger handler failed", {
          ...errInfo(err),
          mid: ev.message?.mid ?? null,
          psid: maskPsid(ev.sender?.id),
        });
      }
    }
  })();
  if (execCtx?.waitUntil) execCtx.waitUntil(processPromise);
  else void processPromise;
  return c.text("EVENT_RECEIVED", 200);
});

// Aliases
app.get("/webhooks", (c) => {
  const url = new URL(c.req.url);
  return c.redirect("/webhook/meta" + url.search, 307);
});
app.post("/webhooks", async (c) => {
  const raw = await c.req.text();
  const signature = c.req.header("x-hub-signature-256");
  const secret = process.env.META_APP_SECRET || "";
  if (secret && !verifySignature(raw, signature, secret)) {
    console.warn("[Meta] invalid signature", {
      hasSignature: !!signature,
      rawLen: raw.length,
      path: "/webhooks",
    });
    return c.text("Invalid signature", 403);
  }
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    console.warn("[Meta] bad JSON payload", {
      rawLen: raw.length,
      path: "/webhooks",
    });
    return c.text("Bad JSON", 400);
  }
  const eventsForRouting = extractEvents(payload);
  const localTestPsid = process.env.LOCAL_TEST_PSID || "29257894463863561";
  const hasLocalTester = eventsForRouting.some(
    (ev) => ev.sender?.id === localTestPsid,
  );
  const isDev = process.env.NODE_ENV === "development";
  const localUrl = process.env.LOCAL_WEBHOOK_URL;
  const execCtx = (() => {
    try {
      return (c as any).executionCtx;
    } catch {
      return undefined;
    }
  })();

  console.log("[Meta] webhook received", {
    path: "/webhooks",
    eventCount: eventsForRouting.length,
    hasLocalTester,
    isDev,
    localWebhookConfigured: !!localUrl,
    senderIds: eventsForRouting.map((ev) => maskPsid(ev.sender?.id)),
    mids: eventsForRouting.map((ev) => ev.message?.mid ?? null),
  });

  if (!isDev && hasLocalTester && localUrl) {
    console.log("[Meta] forwarding local-tester payload to local", {
      url: localUrl,
      senderIds: eventsForRouting.map((ev) => maskPsid(ev.sender?.id)),
      localTestPsid: maskPsid(localTestPsid),
    });
    const forwardPromise = fetch(localUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(signature ? { "X-Hub-Signature-256": signature } : {}),
      },
      body: raw,
    })
      .then(async (res) => {
        const body = await res.text().catch(() => "");
        console.log("[Meta] forward local-tester result", {
          url: localUrl,
          status: res.status,
          ok: res.ok,
          body: body.slice(0, 1000),
        });
        if (!res.ok) {
          console.error("[Meta] forward local-tester non-2xx", {
            url: localUrl,
            status: res.status,
            body: body.slice(0, 1000),
          });
        }
      })
      .catch((err) =>
        console.error("[Meta] forward local-tester failed", {
          url: localUrl,
          ...errInfo(err),
        }),
      );
    if (execCtx?.waitUntil) execCtx.waitUntil(forwardPromise);
    else void forwardPromise;
    return c.text("EVENT_RECEIVED", 200);
  }
  if (!isDev && hasLocalTester && !localUrl) {
    console.error(
      "[Meta] local-tester PSID present but LOCAL_WEBHOOK_URL is missing; cannot forward to local",
      {
        senderIds: eventsForRouting.map((ev) => maskPsid(ev.sender?.id)),
        localTestPsid: maskPsid(localTestPsid),
      },
    );
  }

  // Log the original payload exactly as received from Meta
  console.log(
    "[Meta] original payload received from Meta:\n" +
      JSON.stringify(payload, null, 2),
  );
  const events = extractEvents(payload);
  for (const ev of events) logEvent(ev);
  const processPromise = (async () => {
    for (const ev of events) {
      try {
        await handleMessengerEvent(ev);
      } catch (err) {
        console.error("[Messenger] messenger handler failed", {
          ...errInfo(err),
          mid: ev.message?.mid ?? null,
          psid: maskPsid(ev.sender?.id),
        });
      }
    }
  })();
  if (execCtx?.waitUntil) execCtx.waitUntil(processPromise);
  else void processPromise;
  return c.text("EVENT_RECEIVED", 200);
});

// Enable foreign keys (best effort) for cascade deletes
sql`PRAGMA foreign_keys = ON`.execute(db).catch(() => {});

export default app;
