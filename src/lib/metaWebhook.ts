import crypto from "node:crypto";

function getAppSecret(): string {
  return process.env.META_APP_SECRET || "";
}

export function verifySignature(
  rawBody: string,
  header: string | undefined,
  secret: string = getAppSecret(),
): boolean {
  if (!secret) return true; // allow dev without secret, but warn
  if (!header || !header.startsWith("sha256=")) return false;
  const expected =
    "sha256=" +
    crypto.createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
  const a = Buffer.from(expected);
  const b = Buffer.from(header);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export interface MessengerAttachment {
  type?: string;
  payload?: { url?: string };
}

export interface MessengerEvent {
  sender?: { id: string };
  recipient?: { id: string };
  timestamp?: number;
  message?: {
    mid: string;
    text?: string;
    attachments?: MessengerAttachment[];
    quick_reply?: { payload: string };
    is_echo?: boolean;
    sticker_id?: number;
  };
  postback?: { title: string; payload: string; mid?: string };
  delivery?: unknown;
  read?: unknown;
}

export function extractEvents(payload: unknown): MessengerEvent[] {
  const out: MessengerEvent[] = [];
  const p = payload as { object?: string; entry?: any[] };
  if (p?.object !== "page") return out;
  for (const entry of p.entry ?? []) {
    for (const m of entry.messaging ?? []) out.push(m as MessengerEvent);
  }
  return out;
}

export function hasContactHint(text: string): boolean {
  return /contact|phone|telefon|email|mail|website|site|web|tel:|mailto:/i.test(
    text,
  );
}

const DANGLING_LEAD_PROMISE_RE =
  /(?:întreb(?:ă|a)ri(?:le)?\s+care\s+vor\s+ap(?:ă|a)rea|sistemul\s+v(?:ă|a)\s+va\s+(?:întreba|intreba|pune|adresa).{0,30}întreb(?:ă|a)ri|sistemul\s+va\s+(?:întreba|pune|adresa).{0,30}întreb(?:ă|a)ri|vor\s+ap(?:ă|a)rea\s+în\s+chat|вопрос(?:ы|ов),?\s+котор(?:ые|ых)\s+появ(?:ятс|ит)|систем(?:а|ой)\s+(?:задаст|спросит|задать|отправит).{0,30}вопрос|появ(?:ятс|ит)ся\s+в\s+чат(?:е)?|questions?\s+(?:that\s+)?will\s+appear|system\s+will\s+ask\s+(?:you\s+)?(?:the\s+)?(?:required\s+)?questions?)/i;

export function hasDanglingLeadQuestionPromise(text: string): boolean {
  return DANGLING_LEAD_PROMISE_RE.test(text || "");
}

export function stripDanglingLeadQuestionPromise(text: string): string {
  const raw = (text || "").trim();
  if (!raw) return raw;
  if (!hasDanglingLeadQuestionPromise(raw)) return raw;

  const parts = raw
    .split(/(?<=[.!?])\s+|\n+/)
    .map((p) => p.trim())
    .filter(Boolean);
  const kept = parts.filter((p) => !DANGLING_LEAD_PROMISE_RE.test(p));
  if (kept.length > 0) return kept.join(" ").trim();

  // Fallback: remove the matched clause and clean up punctuation/whitespace.
  return raw
    .replace(DANGLING_LEAD_PROMISE_RE, "")
    .replace(/\s{2,}/g, " ")
    .replace(/\s+([,.!?])/g, "$1")
    .trim();
}

// Safety-net invariant: when no lead is persisted, the bot must never claim the
// request is registered/accepted or promise a callback/contact as a done deal.
// This is a guardrail (not the primary intent detector). It may catch extra cases;
// false positives are safer than false confirmations.
const B = "(?<![\\p{L}\\p{N}_])"; // unicode-safe word boundary start
const E = "(?![\\p{L}\\p{N}_])"; // unicode-safe word boundary end
const W = "[\\p{L}\\p{N}_]"; // unicode word char
const LEAD_COMMITMENT_CLAIM_RE = new RegExp(
  [
    // RO: request registered/accepted/submitted
    `${B}(?:cerer(?:ea|e)|solicitar(?:ea|e)|programar(?:ea|e))(?:[\\s\\S]{0,60}?)(?:a\\s+fost\\s+)?(?:înregistrat[ăa]?|inregistrat[ăa]?|trimis[ăa]?|acceptat[ăa]?|preluat[ăa]?)${E}`,
    `${B}(?:v-?am\\s+înregistrat|v-?am\\s+inregistrat|am\\s+înregistrat|am\\s+inregistrat|am\\s+preluat|v-?am\\s+preluat|am\\s+primit)${E}`,
    `${B}(?:înregistrăm|inregistram|o\\s+înregistrăm|o\\s+inregistram|vom\\s+înregistra|vom\\s+inregistra|preluăm|preluam)(?:[\\s\\S]{0,60}?)(?:cerer|solicit|consulta|program|datele)${E}`,
    // RO: specialist/team will call/contact
    `${B}(?:specialist(?:ul)?|consultant(?:ul)?|echipa|coleg(?:ul|a)|manager(?:ul)?)(?:[\\s\\S]{0,40}?)(?:v(?:ă|a)\\s+)?(?:va\\s+)?(?:suna|contacta|apela|reveni)${E}`,
    `${B}(?:v(?:ă|a)\\s+)?(?:sunăm|sunam|contactăm|contactam|apelăm|apelam|revenim)(?:[\\s\\S]{0,60}?)(?:în\\s+curând|curand|astăzi|astazi|mâine|maine|luni|în\\s+\\d+|in\\s+\\d+|60\\s*min|program|la\\s+număr|la\\s+numar)${E}`,
    `${B}(?:o\\s+să\\s+v(?:ă|a)\\s+sunăm|o\\s+sa\\s+va\\s+sunam)${E}`,
    // RU: request accepted/registered/arranged
    `${B}заявк${W}*(?:[\\s\\S]{0,60}?)(?:принят${W}*|оформлен${W}*|зарегистрирован${W}*|передан${W}*|создан${W}*)${E}`,
    `${B}(?:принял[аи]?|оформил[аи]?|зарегистрировал[аи]?|передал[аи]?)(?:[\\s\\S]{0,40}?)заявк`,
    `${B}(?:оформля(?:ем|ю)|регистрир(?:уем|ую)|принима(?:ем|ю)|переда(?:ём|ем|ю))(?:[\\s\\S]{0,60}?)(?:консультац|заявк|запрос)`,
    // RU: specialist/team will call/contact
    `${B}(?:специалист|консультант|менеджер|мастер|сотрудник)(?:[\\s\\S]{0,40}?)(?:вам\\s+)?(?:позвонит|свяжется|перезвонит|набер[её]т)${E}`,
    `${B}(?:мы\\s+)?(?:вам\\s+)?(?:позвоним|перезвоним|свяжемся|набер[её]м)${E}`,
    // EN: request registered/submitted + callback promise
    `${B}request(?:[\\s\\S]{0,60}?)(?:registered|submitted|received|accepted|created)${E}`,
    `${B}(?:we(?:'ve| have)?\\s+)?(?:registered|submitted|received|accepted)(?:[\\s\\S]{0,40}?)(?:your\\s+)?(?:request|consultation|booking)${E}`,
    `${B}(?:specialist|consultant|team|manager)(?:[\\s\\S]{0,40}?)will(?:[\\s\\S]{0,30}?)(?:call|contact|reach\\s+out)${E}`,
    `${B}we(?:[\\s\\S]{0,20}?)will(?:[\\s\\S]{0,20}?)(?:call|contact)\\s+you${E}`,
  ].join("|"),
  "iu",
);

export function hasLeadCommitmentClaim(text: string): boolean {
  return LEAD_COMMITMENT_CLAIM_RE.test(text || "");
}

export function stripLeadCommitmentClaims(text: string): string {
  const raw = (text || "").trim();
  if (!raw) return raw;
  if (!hasLeadCommitmentClaim(raw)) return raw;
  const parts = raw
    .split(/(?<=[.!?])\s+|\n+/)
    .map((p) => p.trim())
    .filter(Boolean);
  const kept = parts.filter((p) => !LEAD_COMMITMENT_CLAIM_RE.test(p));
  if (kept.length > 0) return kept.join(" ").trim();
  return raw
    .replace(LEAD_COMMITMENT_CLAIM_RE, "")
    .replace(/\s{2,}/g, " ")
    .replace(/\s+([,.!?])/g, "$1")
    .trim();
}

export function normalizeContactLinks(text: string): string {
  // Messenger does not render Markdown; convert [label](url) to "label (url)" so the raw scheme stays tappable
  let out = text.replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1 ($2)");
  // Ensure website is linked if mentioned as bare domain
  out = out.replace(
    /(?<!https?:\/\/|@)ventprime\.md\b/g,
    "https://ventprime.md",
  );
  // Add spacing around schemes to help Messenger auto-link
  out = out.replace(/(tel:\+[0-9]+)/g, " $1 ");
  out = out.replace(/(mailto:[^\s]+)/g, " $1 ");
  out = out.replace(/(https:\/\/[^\s]+)/g, " $1 ");
  return out;
}

export function fallbackMessage(lang: string): string {
  if (lang === "ru") {
    return "Не совсем понял вопрос. Пожалуйста, уточните, чем могу помочь.";
  }
  if (lang === "en") {
    return "I didn't quite understand. Please rephrase your question and I'll help.";
  }
  return "Nu am înțeles exact întrebarea. Te rog reformulează și te ajut cu plăcere.";
}

// Short acknowledgements the prompt explicitly allows as whole replies
// (1-4 words, customer's language). Compared diacritic-insensitively.
const MICRO_REPLY_RE =
  /^(clar|perfect|notat|bine|ok|da|nu|am inteles|inteles|понял|хорошо)$/i;

// Romanian content/function markers, matched on diacritic-stripped text.
// Deliberately excludes words that are also common English ("contact",
// "are", "in", "la") so an English sentence cannot pass on them alone.
// Global flag: used for RO-vs-EN marker scoring below.
const RO_MARKER_RE =
  /\b(sunt|este|aveti|avem|faceti|puteti|poti|vreau|vrem|multumesc|buna|salut|rog|mai|multe|detalii|despre|pentru|care|cum|ce|nu|va|vom|sun|aerisire|ventilatie|natural|supapa|supape|clapeta|clapene|gaura|guri|perete|mucegai|condens|umiditate|fotografii|fotografia|poze|pozele|vazut|vad|instalate|instalata|instalare|montaj|camere|camera|probleme|problema|ferestre|servicii|preturi|recomand|putem|discutam|inteles|perfect|clar|notat|bine|maine|dimineata|echipa)\b|telefon\w*|specialist\w*|coleg\w*|suna\w*|apel\w*|reveni\w*/gi;

const EN_MARKER_RE =
  /\b(the|and|is|are|you|we|can|could|would|please|your|our|thanks|what|how|this|that|with|from|for|about|will)\b/gi;

function stripDiacritics(text: string): string {
  return text.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

export function isValidReply(reply: string, detectedLang: string): boolean {
  const r = (reply || "").trim();
  if (!r) return false;
  const normalized = stripDiacritics(r);
  if (MICRO_REPLY_RE.test(normalized)) return true;
  if (r.length < 5) return false;
  // Russian expected but no Cyrillic -> likely English/hallucination
  if (detectedLang === "ru" && !/[а-яА-ЯёЁ]/.test(r)) return false;
  if (detectedLang !== "en") {
    const hasRoRuChars = /[ăâîșțĂÂÎȘȚа-яА-ЯёЁ]/.test(r);
    // ASCII-only text (no diacritics/Cyrillic) is ambiguous: correct
    // Romanian without diacritics (very common in Moldova) looks exactly
    // like English to a charset check — the previous version rejected ALL
    // of it. Score Romanian vs English markers instead: ASCII text passes
    // only when Romanian markers strictly outnumber English ones. Replies
    // carrying real diacritics/Cyrillic skip this entirely.
    const asciiOnly =
      /^[A-Za-z0-9\s.,!?'"()\-:;/@]+$/.test(normalized) &&
      /[A-Za-z]{4,}/.test(normalized);
    if (asciiOnly && !hasRoRuChars) {
      const roScore = (normalized.match(RO_MARKER_RE) || []).length;
      const enScore = (normalized.match(EN_MARKER_RE) || []).length;
      return roScore > enScore;
    }
  }
  return true;
}

export function logEvent(ev: MessengerEvent) {
  console.log(
    "[Meta]\n" +
      JSON.stringify(
        {
          source: "meta",
          channel: "messenger",
          senderId: ev.sender?.id,
          recipientId: ev.recipient?.id,
          timestamp: ev.timestamp,
          messageId: ev.message?.mid,
          text: ev.message?.text,
          attachments: ev.message?.attachments,
          quickReply: ev.message?.quick_reply?.payload,
          postback: ev.postback,
          isEcho: ev.message?.is_echo,
        },
        null,
        2,
      ),
  );
}
