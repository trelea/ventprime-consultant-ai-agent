import { db } from "../db.js";
import { embedText } from "./embeddings.js";
import { chatComplete, type ChatMessage } from "./chat.js";
import { retrieveTopK } from "../retrieval.js";
import {
  buildSystemRules,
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
} from "./prompts.js";
import {
  normalizeContactLinks,
  isValidReply,
  fallbackMessage,
} from "./metaWebhook.js";
import { rerank } from "./rerank.js";
import { loadThread } from "./sessions.js";
import { getScheduleContext } from "./lead.js";

export async function generateLeadAwareReply(params: {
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
  const hoodUserTextLR = [
    cleaned,
    ...thread
      .filter((m: any) => m?.role === "user")
      .map((m: any) => String(m?.content ?? "")),
  ].join(" ");
  if (!userMentionedKitchenHood(hoodUserTextLR)) {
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
  let reply = await chatComplete(messages);
  if (asksAboutWindowType(reply)) {
    reply = await regenerateWithoutWindowTypeQuestion(messages, reply);
  }
  const hoodUserTextGuardLR = [
    cleaned,
    ...thread
      .filter((m: any) => m?.role === "user")
      .map((m: any) => String(m?.content ?? "")),
  ].join(" ");
  if (
    (await userNeedsHoodTermClarification(hoodUserTextGuardLR)) &&
    !replyClarifiesHoodTerm(reply)
  ) {
    reply = await regenerateWithHoodClarification(messages, reply, language);
  }
  if (introducesUnpromptedKitchenHood(reply, hoodUserTextGuardLR)) {
    reply = await regenerateWithoutUnpromptedKitchenHood(
      messages,
      reply,
      language,
    );
  }
  let safeReply = normalizeDashes(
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
    safeReply = fallbackMessage(language === "ru" ? "ru" : "ro");
  }
  return normalizeContactLinks(safeReply);
}
