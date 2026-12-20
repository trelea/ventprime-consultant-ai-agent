import { errInfo } from "./utils.js";

const TELEGRAM_API = "https://api.telegram.org";

// Transient-failure retry for every Telegram call. A single dropped socket
// (observed live 2026-12-20: "TypeError: fetch failed" on sendMessage, lead
// delivered only via the 5-minute cron) used to fail the whole pass at once.
// Retries cover network throws, timeouts, HTTP 429 and 5xx only — definitive
// 4xx (bad token/chat, message too long, ...) surface immediately. Note the
// Telegram API has no idempotency key: if a request reached Telegram but the
// response was lost, a retry can duplicate the message — the same exposure
// the cron retry already had; a duplicate beats a missing lead.
const TELEGRAM_FETCH_ATTEMPTS = 3;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function backoffMs(attempt: number): number {
  return 500 * 2 ** (attempt - 1); // 500ms, 1000ms, ...
}

const TRANSIENT_ERROR_CODES = new Set([
  "ETIMEDOUT",
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_ABORTED",
]);

function isTransientFetchError(err: unknown): boolean {
  // Walk the cause chain: undici surfaces "fetch failed" as a TypeError
  // whose cause carries the actual code.
  let cur: any = err;
  const seen = new Set<unknown>();
  while (cur && typeof cur === "object" && !seen.has(cur)) {
    seen.add(cur);
    if (cur.name === "TimeoutError" || cur.name === "AbortError") return true;
    if (typeof cur.code === "string" && TRANSIENT_ERROR_CODES.has(cur.code)) {
      return true;
    }
    cur = cur.cause;
  }
  // Bare "TypeError: fetch failed" with no code attached is still network.
  return err instanceof TypeError;
}

async function retryDelayForResponse(
  res: Response,
  attempt: number,
): Promise<number> {
  // Telegram 429s carry parameters.retry_after (seconds); honor it (capped)
  // instead of the generic backoff.
  const body = await res.text().catch(() => "");
  try {
    const retryAfter = Number(
      (JSON.parse(body) as any)?.parameters?.retry_after,
    );
    if (Number.isFinite(retryAfter) && retryAfter > 0) {
      return Math.min(retryAfter * 1000, 10_000);
    }
  } catch {
    // Not JSON — fall through to backoff.
  }
  return backoffMs(attempt);
}

/**
 * fetch with transient-failure retries. `buildInit` is called fresh per
 * attempt so timeout signals and multipart bodies are never reused after a
 * consumed/failed attempt. Returns the first non-retryable response
 * (including final-attempt 429/5xx) for the caller's normal handling.
 */
async function fetchTelegram(
  label: string,
  url: string,
  buildInit: () => RequestInit,
  attempts = TELEGRAM_FETCH_ATTEMPTS,
): Promise<Response> {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const res = await fetch(url, buildInit());
      if ((res.status === 429 || res.status >= 500) && attempt < attempts) {
        const delay = await retryDelayForResponse(res, attempt);
        console.warn(
          `[Telegram] ${label} HTTP ${res.status} (attempt ${attempt}/${attempts}), retrying in ${delay}ms`,
        );
        await sleep(delay);
        continue;
      }
      return res;
    } catch (err) {
      if (!isTransientFetchError(err) || attempt >= attempts) throw err;
      const delay = backoffMs(attempt);
      console.warn(
        `[Telegram] ${label} fetch failed (attempt ${attempt}/${attempts}), retrying in ${delay}ms`,
        errInfo(err),
      );
      await sleep(delay);
    }
  }
  // Unreachable: the loop either returns or throws.
  throw new Error(`Telegram ${label}: exhausted retry attempts`);
}

function getBotToken(): string {
  return process.env.TELEGRAM_BOT_TOKEN || "";
}

function getChatId(): string {
  return process.env.TELEGRAM_CHAT_ID || "";
}

export function isTelegramEnabled(): boolean {
  return !!(getBotToken() && getChatId());
}

export async function sendTelegramMessage(
  text: string,
): Promise<string | null> {
  const token = getBotToken();
  const chatId = getChatId();
  if (!token || !chatId) {
    throw new Error("TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID is not set");
  }

  const trimmed = (text || "").slice(0, 4000);
  const res = await fetchTelegram(
    "sendMessage",
    `${TELEGRAM_API}/bot${token}/sendMessage`,
    () => ({
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text: trimmed,
        disable_web_page_preview: true,
      }),
      signal: AbortSignal.timeout(10_000),
    }),
  );

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(
      `Telegram send failed (${res.status}): ${body.slice(0, 500)}`,
    );
  }

  const json = (await res.json().catch(() => ({}))) as {
    result?: { message_id?: number };
  };
  return json.result?.message_id ? String(json.result.message_id) : null;
}
export async function editTelegramMessage(
  messageId: string,
  text: string,
): Promise<boolean> {
  const token = getBotToken();
  const chatId = getChatId();
  if (!token || !chatId) {
    throw new Error("TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID is not set");
  }
  if (!messageId) return false;

  const trimmed = (text || "").slice(0, 4000);
  const res = await fetchTelegram(
    "editMessageText",
    `${TELEGRAM_API}/bot${token}/editMessageText`,
    () => ({
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        message_id: Number(messageId),
        text: trimmed,
        disable_web_page_preview: true,
      }),
      signal: AbortSignal.timeout(10_000),
    }),
  );

  if (res.ok) return true;

  const body = await res.text().catch(() => "");
  // "message is not modified" is not a real failure.
  if (/message is not modified/i.test(body)) return true;
  // If the message no longer exists / cannot be edited, signal failure.
  throw new Error(
    `Telegram edit failed (${res.status}): ${body.slice(0, 500)}`,
  );
}

export interface TelegramUploadFile {
  bytes: Uint8Array;
  filename: string;
  contentType?: string;
}

const TELEGRAM_PHOTO_MAX_BYTES = 10_000_000;
const TELEGRAM_CAPTION_MAX = 1024;

function telegramCreds(): { token: string; chatId: string } {
  const token = getBotToken();
  const chatId = getChatId();
  if (!token || !chatId) {
    throw new Error("TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID is not set");
  }
  return { token, chatId };
}

/**
 * Multipart POST for file uploads; fetch sets the boundary itself.
 * `buildForm` is invoked fresh per retry attempt (a FormData body must not
 * be reused after a failed attempt).
 */
async function sendTelegramMultipart(
  method: string,
  buildForm: () => FormData,
): Promise<any> {
  const { token } = telegramCreds();
  const res = await fetchTelegram(method, `${TELEGRAM_API}/bot${token}/${method}`, () => ({
    method: "POST",
    body: buildForm(),
    // Photo/document uploads can be several MB; 10s (text) is too tight.
    signal: AbortSignal.timeout(60_000),
  }));
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(
      `Telegram ${method} failed (${res.status}): ${body.slice(0, 500)}`,
    );
  }
  const json = (await res.json().catch(() => ({}))) as { result?: any };
  return json.result;
}

function fileBlob(file: TelegramUploadFile): Blob {
  // Copy into a plain Uint8Array-backed Blob (Workers reject Buffer views
  // backed by a larger ArrayBuffer slab).
  const bytes = new Uint8Array(file.bytes.length);
  bytes.set(file.bytes);
  return new Blob([bytes], {
    type: file.contentType || "application/octet-stream",
  });
}

function appendCommonFields(
  form: FormData,
  chatId: string,
  opts?: { caption?: string; replyToMessageId?: string | null },
): void {
  form.append("chat_id", chatId);
  if (opts?.replyToMessageId) {
    form.append("reply_to_message_id", String(opts.replyToMessageId));
  }
  const caption = (opts?.caption || "").slice(0, TELEGRAM_CAPTION_MAX);
  if (caption) form.append("caption", caption);
}

/** Single photo upload. Returns the Telegram message_id. */
export async function sendTelegramPhoto(
  file: TelegramUploadFile,
  opts?: { caption?: string; replyToMessageId?: string | null },
): Promise<string> {
  if (file.bytes.length > TELEGRAM_PHOTO_MAX_BYTES) {
    throw new Error(
      `photo exceeds Telegram upload limit (${file.bytes.length} bytes)`,
    );
  }
  const { chatId } = telegramCreds();
  const result = await sendTelegramMultipart("sendPhoto", () => {
    const form = new FormData();
    appendCommonFields(form, chatId, opts);
    form.append("photo", fileBlob(file), file.filename);
    return form;
  });
  if (!result?.message_id) throw new Error("Telegram sendPhoto returned no message_id");
  return String(result.message_id);
}

/** Single document upload (fallback for photos >10MB, up to Telegram's 50MB). */
export async function sendTelegramDocument(
  file: TelegramUploadFile,
  opts?: { caption?: string; replyToMessageId?: string | null },
): Promise<string> {
  const { chatId } = telegramCreds();
  const result = await sendTelegramMultipart("sendDocument", () => {
    const form = new FormData();
    appendCommonFields(form, chatId, opts);
    form.append("document", fileBlob(file), file.filename);
    return form;
  });
  if (!result?.message_id)
    throw new Error("Telegram sendDocument returned no message_id");
  return String(result.message_id);
}

/**
 * Album upload (2-10 photos). Caption is carried by the first item only.
 * Returns the message_ids in the same order as `files`.
 */
export async function sendTelegramMediaGroup(
  files: TelegramUploadFile[],
  opts?: { caption?: string; replyToMessageId?: string | null },
): Promise<string[]> {
  if (files.length < 2 || files.length > 10) {
    throw new Error(`media group needs 2-10 items, got ${files.length}`);
  }
  for (const f of files) {
    if (f.bytes.length > TELEGRAM_PHOTO_MAX_BYTES) {
      throw new Error(
        `photo exceeds Telegram upload limit (${f.bytes.length} bytes)`,
      );
    }
  }
  const { chatId } = telegramCreds();
  const caption = (opts?.caption || "").slice(0, TELEGRAM_CAPTION_MAX);
  const media = files.map((_, i) => ({
    type: "photo",
    media: `attach://photo${i}`,
    ...(i === 0 && caption ? { caption } : {}),
  }));
  const result = await sendTelegramMultipart("sendMediaGroup", () => {
    const form = new FormData();
    form.append("chat_id", chatId);
    if (opts?.replyToMessageId) {
      form.append("reply_to_message_id", String(opts.replyToMessageId));
    }
    form.append("media", JSON.stringify(media));
    files.forEach((f, i) => {
      form.append(`photo${i}`, fileBlob(f), f.filename);
    });
    return form;
  });
  const arr = Array.isArray(result) ? result : [];
  return arr.map((m: any) => String(m?.message_id ?? ""));
}

/**
 * True only when Telegram definitively says the message to edit does not
 * exist / cannot be edited (HTTP 400; also triggered past Telegram's 48h
 * bot edit window). Transient failures — network errors
 * (`TypeError: fetch failed`), timeouts, 5xx, 429 — return false.
 * Callers use this to classify edit failures on the update path:
 * transient => retry the edit later; definitive => terminal, never resend.
 */
export function isTelegramMessageNotFoundError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return (
    /message to edit not found/i.test(msg) ||
    /message can't be edited/i.test(msg) ||
    /message can'?t be edited/i.test(msg) ||
    (/\b400\b/.test(msg) &&
      /not found|cannot be edited|can't be edited/i.test(msg))
  );
}
