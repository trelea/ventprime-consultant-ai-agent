import { db } from "../db.js";
import { embedText } from "./embeddings.js";
import { chatComplete, type ChatMessage } from "./chat.js";
import { retrieveTopK } from "../retrieval.js";
import {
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
// Direct import (bypasses the prompts.ts re-export barrel).
import { buildRuleBlocks, buildSessionFacts } from "./prompt-rules/index.js";
import {
  normalizeContactLinks,
  isValidReply,
  fallbackMessage,
} from "./metaWebhook.js";
import { rerank } from "./rerank.js";
import { loadThread } from "./sessions.js";
import { isLateContactComplaint } from "./lead.js";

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
  const sessionFacts = buildSessionFacts({
    state: leadSubmitted ? "submitted" : "capture",
    leadType: leadIntent,
    elapsedMinutes: leadElapsedMinutes,
    leadCreatedAt: leadCreatedAt ?? null,
    extraFacts: extraFacts || undefined,
  });
  const ruleHistoryUserText = thread
    .filter((m: any) => m?.role === "user")
    .map((m: any) => String(m?.content ?? ""))
    .join(" ");
  const ruleBlocks = buildRuleBlocks(language, {
    userText: cleaned,
    historyUserText: ruleHistoryUserText,
    isPriceQuery,
    leadSubmitted,
    captureActive: !leadSubmitted,
    lateContactComplaint: isLateContactComplaint(cleaned),
    leadIntent: leadIntent ?? null,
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
    console.warn("[LeadReply] reply rejected by isValidReply, using fallback", {
      language,
      replyLen: safeReply.length,
      replyPreview: safeReply.slice(0, 200),
    });
    safeReply = fallbackMessage(language === "ru" ? "ru" : "ro");
  }
  return normalizeContactLinks(safeReply);
}
