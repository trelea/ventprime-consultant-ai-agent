import crypto from "node:crypto";

const APP_SECRET = process.env.META_APP_SECRET || "";

export function verifySignature(
  rawBody: string,
  header: string | undefined,
  secret: string = APP_SECRET,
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

export interface MessengerEvent {
  sender?: { id: string };
  recipient?: { id: string };
  timestamp?: number;
  message?: {
    mid: string;
    text?: string;
    attachments?: unknown[];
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
  const hasContact = hasContactHint(out);
  if (hasContact) {
    const footerLines: string[] = [];
    if (!/tel:\+37368487322/.test(out)) footerLines.push("tel:+37368487322");
    if (!/mailto:contact@ventprime\.md/.test(out))
      footerLines.push("mailto:contact@ventprime.md");
    if (!/https:\/\/ventprime\.md/.test(out))
      footerLines.push("https://ventprime.md");
    if (footerLines.length > 0) {
      out = out.trimEnd() + "\n\n" + footerLines.join(" | ");
    }
  }
  return out;
}

export function fallbackMessage(lang: string): string {
  if (lang === "ru") {
    return "Не понял вопрос. Переформулируйте, пожалуйста, или свяжитесь с нами: +373 68 487 322 / contact@ventprime.md.";
  }
  return "Nu am înțeles întrebarea. Te rog reformulează sau contactează-ne la +373 68 487 322 / contact@ventprime.md.";
}

export function isValidReply(reply: string, detectedLang: string): boolean {
  const r = (reply || "").trim();
  if (r.length < 5) return false;
  // Russian expected but no Cyrillic -> likely English/hallucination
  if (detectedLang === "ru" && !/[а-яА-ЯёЁ]/.test(r)) return false;
  // Romanian expected but looks English-only
  if (detectedLang === "ro") {
    const hasRoMarkers =
      /[ăâîșțĂÂÎȘȚ]/.test(r) ||
      /\b(sunt|pot|ajuta|servicii|pret|preț|contact|ventilatie|ventilație|rezolva|problema|probleme|ferestre|casa|apartament|aer|mucegai|condens|umiditate|supapa|instalare|montaj|proiectare)\b/i.test(
        r,
      );
    const looksEnglish =
      /\b(the|and|is|are|you|we|can|help|please)\b/i.test(r) &&
      !/[ăâîșțĂÂÎȘȚ]/.test(r) &&
      !/\b(sunt|pot|ajuta|servicii|rezolva|problema|ferestre|casa|aer|mucegai)\b/i.test(
        r,
      );
    if (!hasRoMarkers && looksEnglish) return false;
  }
  // For non-English input, reject English-only replies
  if (detectedLang !== "en") {
    const englishOnly =
      /^[A-Za-z0-9\s.,!?'"()\-:;/@]+$/.test(r) && /[A-Za-z]{4,}/.test(r);
    const hasRoOrRu = /[ăâîșțĂÂÎȘȚа-яА-ЯёЁ]/.test(r);
    if (englishOnly && !hasRoOrRu) return false;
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
