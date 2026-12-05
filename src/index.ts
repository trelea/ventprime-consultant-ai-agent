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
  getMessengerUserName,
  maskPsid,
} from "./lib/messengerSend.js";
import {
  detectLeadIntent,
  leadCtaLabels,
  leadClarifyLabels,
  type LeadIntent,
} from "./lib/lead.js";
import {
  signLeadToken,
  verifyLeadToken,
  buildLeadFormUrl,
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
// Dedupe: avoid spamming lead form CTA for same session+intent.
const sentLeadForms = new Map<string, number>();
const LEAD_FORM_DEDUPE_MS = 6 * 60 * 60 * 1000;

function shouldSendLeadForm(sessionId: string, intent: string): boolean {
  const key = `${sessionId}::${intent}`;
  const now = Date.now();
  const prev = sentLeadForms.get(key);
  if (prev && now - prev < LEAD_FORM_DEDUPE_MS) return false;
  sentLeadForms.set(key, now);
  return true;
}

function getPublicBaseUrl(reqUrl?: string): string {
  const envBase = process.env.PUBLIC_BASE_URL || process.env.APP_URL || "";
  if (envBase) return envBase.replace(/\/$/, "");
  if (reqUrl) {
    try {
      const u = new URL(reqUrl);
      return `${u.protocol}//${u.host}`;
    } catch {}
  }
  return "";
}

async function processMessengerBuffer(psid: string): Promise<void> {
  const buf = msgBuffers.get(psid);
  if (!buf) {
    console.warn("[Messenger] processMessengerBuffer: no buffer found", { psid: maskPsid(psid) });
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
      console.warn("[Messenger] processMessengerBuffer: empty combined text", { psid: maskPsid(psid) });
      buf.resolveDone();
      return;
    }

  void sendMarkSeen(psid);
  void sendTypingOn(psid);

  const cleaned = combined.replace(/[\u0000-\u001F\u007F]/g, "").trim();
  if (!cleaned || cleaned.length > 4000) {
    console.warn("[Messenger] processMessengerBuffer: invalid cleaned text length", {
      psid: maskPsid(psid),
      cleanedLen: cleaned.length,
    });
    await sendTextMessage(psid, "Te rog trimite un mesaj mai scurt.");
    return;
  }

  let language = await detectLanguageSmart(cleaned);
  const sessionId = `messenger:${psid}`;
  const thread = await loadThread(sessionId, 6);

  let customerName = await getSessionCustomerName(sessionId);
  if (!customerName) {
    customerName = await getMessengerUserName(psid);
    if (customerName) await getOrCreateSession(sessionId, customerName);
  }

  let safeReply: string;
  let approvedMedia: Array<{
    group_id: number;
    title: string;
    reason: string;
    score: number | null;
    assets: { id: number; public_url: string; media_type: "image" | "video" }[];
  }> = [];
  let mediaDecisionCaption = "";
  try {
    const { embedding } = await embedText(cleaned);

    // Retrieve candidate media (data only). LLM decides whether/what to send.
    try {
      const mediaCandidates = await getMediaCandidates({
        queryEmbedding: embedding,
        language,
        maxGroups: 4,
        maxAssetsPerGroup: 2,
      });

      const sent = sentMediaGroups.get(sessionId) ?? new Set<number>();
      try {
        const sentRows = await db
          .selectFrom("chat_session_media_sends")
          .innerJoin("chat_sessions", "chat_sessions.id", "chat_session_media_sends.session_id")
          .select("chat_session_media_sends.group_id")
          .where("chat_sessions.session_key", "=", sessionId)
          .execute();
        for (const r of sentRows) sent.add(r.group_id);
      } catch {}

      const unsentCandidates = mediaCandidates.filter((c) => !sent.has(c.group_id));

      const recentMedia: Array<{ title: string; reason: string | null }> = [];
      try {
        const rows = await db
          .selectFrom("chat_session_media_sends")
          .innerJoin("chat_sessions", "chat_sessions.id", "chat_session_media_sends.session_id")
          .select(["chat_session_media_sends.title", "chat_session_media_sends.reason"])
          .where("chat_sessions.session_key", "=", sessionId)
          .orderBy("chat_session_media_sends.created_at", "desc")
          .limit(5)
          .execute();
        recentMedia.push(...rows.map((r) => ({ title: r.title ?? "media", reason: r.reason ?? null })));
      } catch {}

      if (unsentCandidates.length > 0) {
        const decision = await decideMediaSend({
          language,
          userText: cleaned,
          assistantReply: "",
          recentMessages: thread.slice(-8).map((m) => ({
            role: (m.role === "assistant" ? "assistant" : "user") as "user" | "assistant",
            content: String(m.content ?? "").slice(0, 500),
          })),
          candidates: unsentCandidates.map((c) => ({
            group_id: c.group_id,
            slug: c.slug,
            title: c.title,
            description: c.description,
            score: c.score,
            assets: c.assets.map((a) => ({ id: a.id, media_type: a.media_type, language: a.language })),
          })),
          alreadySent: recentMedia,
        });
        console.log("[MediaDecision]", JSON.stringify(decision));

        if (decision.send_media) {
          const allowed = new Set(decision.group_ids);
          let remaining = Math.max(0, Math.min(decision.max_assets, 2));
          for (const c of unsentCandidates) {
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
      console.error("[Messenger] no indexed documents available", { psid: maskPsid(psid), sessionId });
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
    const seenKeys = new Set(pool.map((c) => c.source + "::" + c.chunk_index));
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
        .innerJoin("chat_sessions", "chat_sessions.id", "chat_session_media_sends.session_id")
        .select(["chat_session_media_sends.title", "chat_session_media_sends.reason", "chat_session_media_sends.created_at"])
        .where("chat_sessions.session_key", "=", sessionId)
        .orderBy("chat_session_media_sends.created_at", "desc")
        .limit(5)
        .execute();
      if (recentMedia.length > 0) {
        const lines = recentMedia
          .map((m) => `- ${m.title ?? "media"} (${m.reason ?? "sent"})`)
          .join("\n");
        mediaContext = `\n\n<media_already_sent>\n${lines}\nDo not resend the same media unless the user explicitly asks. If you mention previously sent examples, do it warmly and naturally (light, helpful tone), never strict or scolding. Only mention them when useful.\n</media_already_sent>`;
      }
    } catch (e) {
      console.error("media context load failed:", e);
    }

    let mediaIntentContext = "";
    if (approvedMedia.length > 0) {
      const titles = approvedMedia.map((m) => m.title).join(" | ");
      const captionHint = mediaDecisionCaption ? ` Suggested caption: ${mediaDecisionCaption}` : "";
      mediaIntentContext = `\n\n<media_to_attach>\nApproved media WILL be attached automatically after your reply: ${titles}.${captionHint}\nMention briefly and naturally what you are sending. Do not promise attachments unless listed here.\n</media_to_attach>`;
    }

    const systemContent = [
      {
        type: "text" as const,
        text: buildSystemRules(language),
        cache_control: { type: "ephemeral" as const },
      },
      {
        type: "text" as const,
        text: `<context>\n${context}\n</context>${customerLine ? `\n\n${customerLine}` : ""}${mediaContext}${mediaIntentContext}`,
      },
    ];

    const messages: ChatMessage[] = [
      { role: "system", content: systemContent },
      ...thread.slice(-6),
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
  await appendMessage(
    sessionId,
    "assistant",
    safeReply,
    process.env.CHAT_MODEL || null,
  );

  const normalizedReply = normalizeContactLinks(safeReply);
  // Log the assistant response sent back to the user
  console.log("[Assistant] response:\n" + normalizedReply);
  console.log("[Messenger] reply prepared", {
    psid: maskPsid(psid),
    sessionId,
    language,
    replyLen: normalizedReply.length,
    approvedMediaCount: approvedMedia.length,
  });
  try {
    await sendTextMessage(psid, normalizedReply);
    console.log("[Messenger] primary text reply sent", { psid: maskPsid(psid), sessionId });

    const shouldSendMedia = approvedMedia.length > 0;

    if (shouldSendMedia) {
      void sendTypingOn(psid);
      const sent = sentMediaGroups.get(sessionId) ?? new Set<number>();
      const dbSessionId = await getOrCreateSession(sessionId, customerName).catch((e) => {
        console.error("[Messenger] getOrCreateSession failed before media tracking", {
          psid: maskPsid(psid),
          sessionId,
          ...errInfo(e),
        });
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
                  asset_ids: JSON.stringify(candidate.assets.map((a) => a.id)),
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

    const lead = detectLeadIntent({
      userText: cleaned,
      assistantReply: safeReply,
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
    if (lead.isLead) {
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

      const baseUrl = getPublicBaseUrl();
      if (!baseUrl) {
        console.warn("[Lead] cannot send lead form: PUBLIC_BASE_URL/APP_URL missing", {
          psid: maskPsid(psid),
          sessionId,
          intent: lead.intent,
        });
      } else if (lead.intent === "unknown") {
        if (shouldSendLeadForm(sessionId, "clarify")) {
          const clarify = leadClarifyLabels(language);
          await sendQuickReplies(psid, clarify.text, [
            { content_type: "text", title: clarify.consultation, payload: "lead:intent:consultation" },
            { content_type: "text", title: clarify.installation, payload: "lead:intent:installation_request" },
          ]).catch((e) =>
            console.error("[Lead] clarify quick replies failed", {
              psid: maskPsid(psid),
              sessionId,
              ...errInfo(e),
            }),
          );
          console.log("[Lead] clarify_sent " + JSON.stringify({ ts: new Date().toISOString(), psid: maskPsid(psid), sessionId, language }));
        }
      } else {
        if (shouldSendLeadForm(sessionId, lead.intent)) {
          try {
            const token = signLeadToken({
              psid,
              sessionId,
              intent: lead.intent,
              lang: language,
              name: customerName ?? undefined,
            });
            const formUrl = buildLeadFormUrl(baseUrl, token);
            const cta = leadCtaLabels(language);
            await sendButtonMessage(psid, cta.text, [
              { type: "web_url", title: cta.button, url: formUrl },
            ]);
            console.log(
              "[Lead] form_link_sent " +
                JSON.stringify({
                  ts: new Date().toISOString(),
                  psid: maskPsid(psid),
                  sessionId,
                  language,
                  intent: lead.intent,
                  formUrlHost: new URL(formUrl).host,
                }),
            );
          } catch (e) {
            console.error("[Lead] form_link_send_failed", {
              psid: maskPsid(psid),
              sessionId,
              intent: lead.intent,
              ...errInfo(e),
            });
          }
        }
      }

      // Fallback: only if user explicitly asked for contacts and no form could be sent.
      if (lead.explicitContactRequest && !baseUrl) {
        const labels = contactButtonLabels(language);
        console.log("[Lead] explicit contact fallback (no form url)", { psid: maskPsid(psid), sessionId, language });
        await sendButtonMessage(psid, labels.text, [
          { type: "phone_number", title: labels.call, payload: "+37368487322" },
          { type: "web_url", title: labels.site, url: "https://ventprime.md" },
        ]).catch((e) => console.error("[Messenger] button send failed", { psid: maskPsid(psid), sessionId, ...errInfo(e) }));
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
    console.log("[Messenger] processMessengerBuffer done", { psid: maskPsid(psid) });
    buf.resolveDone();
  }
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
        const lang = await detectLanguageSmart(ev.message?.text?.trim() || "ro").catch(() => "ro");
        let customerName = await getSessionCustomerName(sessionId).catch(() => null);
        if (!customerName) {
          customerName = await getMessengerUserName(psid).catch(() => null);
          if (customerName) await getOrCreateSession(sessionId, customerName).catch(() => {});
        }
        console.log("[Lead] intent_selected " + JSON.stringify({ ts: new Date().toISOString(), psid: maskPsid(psid), sessionId, intent, lang }));
        const baseUrl = getPublicBaseUrl();
        if (!baseUrl) {
          console.warn("[Lead] cannot send lead form after intent selection: missing PUBLIC_BASE_URL/APP_URL", { psid: maskPsid(psid), sessionId, intent });
          return;
        }
        try {
          const token = signLeadToken({ psid, sessionId, intent, lang, name: customerName ?? undefined });
          const formUrl = buildLeadFormUrl(baseUrl, token);
          const cta = leadCtaLabels(lang);
          await sendButtonMessage(psid, cta.text, [{ type: "web_url", title: cta.button, url: formUrl }]);
          console.log("[Lead] form_link_sent " + JSON.stringify({ ts: new Date().toISOString(), psid: maskPsid(psid), sessionId, language: lang, intent, source: "quick_reply" }));
        } catch (e) {
          console.error("[Lead] form_link_send_failed_after_quick_reply", { psid: maskPsid(psid), sessionId, intent, ...errInfo(e) });
        }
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
      console.warn("[Messenger] invalid text length", { ...meta, cleanedLen: cleaned.length });
      await sendTextMessage(
        psid,
        "Please send a message between 1 and 2000 characters.",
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
    b.texts.push(cleaned);
    if (b.timer) clearTimeout(b.timer);
    const delay = 5000 + Math.floor(Math.random() * 3000);
    console.log("[Messenger] buffered message", {
      ...meta,
      bufferedCount: b.texts.length,
      delayMs: delay,
    });
    b.timer = setTimeout(() => {
      console.log("[Messenger] debounce timer fired", { psid: maskPsid(psid), bufferedCount: b.texts.length });
      processMessengerBuffer(psid).catch((e) =>
        console.error("[Messenger] processMessengerBuffer unhandled error", {
          psid: maskPsid(psid),
          ...errInfo(e),
        }),
      );
    }, delay);
    return b.done;
  } catch (err) {
    console.error("[Messenger] handleMessengerEvent error", { ...meta, ...errInfo(err) });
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
    address: String(body.address || ""),
    affected_rooms_count: String(body.affected_rooms_count || ""),
  };
  const result = validateLeadForm(payload.intent, values);
  if (!result.ok) {
    return c.html(renderLeadFormPage({ token, payload, error: result.error, values }), 400);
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
        address: result.data.address ?? null,
        affected_rooms_count: result.data.affected_rooms_count ?? null,
        source: "messenger_form",
      }),
  );

  // Best-effort confirmation back into Messenger chat.
  try {
    const lang = payload.lang === "ru" ? "ru" : payload.lang === "en" ? "en" : "ro";
    const msg =
      lang === "ru"
        ? "Спасибо! Мы получили ваши данные и скоро свяжемся с вами."
        : lang === "en"
          ? "Thank you! We received your details and will contact you soon."
          : "Mulțumim! Am primit datele dvs. și vă contactăm în curând.";
    void sendTextMessage(payload.psid, msg).catch((e) =>
      console.error("[Lead] confirmation message failed", { psid: maskPsid(payload.psid), sessionId: payload.sessionId, ...errInfo(e) }),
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
    console.warn("[Meta] invalid signature", { hasSignature: !!signature, rawLen: raw.length });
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
      .catch((err) => console.error("[Meta] forward local-tester failed", { url: localUrl, ...errInfo(err) }));
    if (execCtx?.waitUntil) execCtx.waitUntil(forwardPromise);
    else void forwardPromise;
    return c.text("EVENT_RECEIVED", 200);
  }
  if (!isDev && hasLocalTester && !localUrl) {
    console.error(
      "[Meta] local-tester PSID present but LOCAL_WEBHOOK_URL is missing; cannot forward to local",
      { senderIds: eventsForRouting.map((ev) => maskPsid(ev.sender?.id)), localTestPsid: maskPsid(localTestPsid) },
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
        console.error("[Messenger] messenger handler failed", { ...errInfo(err), mid: ev.message?.mid ?? null, psid: maskPsid(ev.sender?.id) });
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
    console.warn("[Meta] invalid signature", { hasSignature: !!signature, rawLen: raw.length, path: "/webhooks" });
    return c.text("Invalid signature", 403);
  }
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    console.warn("[Meta] bad JSON payload", { rawLen: raw.length, path: "/webhooks" });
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
      .catch((err) => console.error("[Meta] forward local-tester failed", { url: localUrl, ...errInfo(err) }));
    if (execCtx?.waitUntil) execCtx.waitUntil(forwardPromise);
    else void forwardPromise;
    return c.text("EVENT_RECEIVED", 200);
  }
  if (!isDev && hasLocalTester && !localUrl) {
    console.error(
      "[Meta] local-tester PSID present but LOCAL_WEBHOOK_URL is missing; cannot forward to local",
      { senderIds: eventsForRouting.map((ev) => maskPsid(ev.sender?.id)), localTestPsid: maskPsid(localTestPsid) },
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
        console.error("[Messenger] messenger handler failed", { ...errInfo(err), mid: ev.message?.mid ?? null, psid: maskPsid(ev.sender?.id) });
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
