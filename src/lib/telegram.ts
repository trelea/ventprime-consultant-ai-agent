const TELEGRAM_API = "https://api.telegram.org";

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
  const res = await fetch(`${TELEGRAM_API}/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text: trimmed,
      disable_web_page_preview: true,
    }),
    signal: AbortSignal.timeout(10_000),
  });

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
  const res = await fetch(`${TELEGRAM_API}/bot${token}/editMessageText`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      message_id: Number(messageId),
      text: trimmed,
      disable_web_page_preview: true,
    }),
    signal: AbortSignal.timeout(10_000),
  });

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

/** Multipart POST for file uploads; fetch sets the boundary itself. */
async function sendTelegramMultipart(
  method: string,
  form: FormData,
): Promise<any> {
  const { token } = telegramCreds();
  const res = await fetch(`${TELEGRAM_API}/bot${token}/${method}`, {
    method: "POST",
    body: form,
    // Photo/document uploads can be several MB; 10s (text) is too tight.
    signal: AbortSignal.timeout(60_000),
  });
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
  const form = new FormData();
  appendCommonFields(form, chatId, opts);
  form.append("photo", fileBlob(file), file.filename);
  const result = await sendTelegramMultipart("sendPhoto", form);
  if (!result?.message_id) throw new Error("Telegram sendPhoto returned no message_id");
  return String(result.message_id);
}

/** Single document upload (fallback for photos >10MB, up to Telegram's 50MB). */
export async function sendTelegramDocument(
  file: TelegramUploadFile,
  opts?: { caption?: string; replyToMessageId?: string | null },
): Promise<string> {
  const { chatId } = telegramCreds();
  const form = new FormData();
  appendCommonFields(form, chatId, opts);
  form.append("document", fileBlob(file), file.filename);
  const result = await sendTelegramMultipart("sendDocument", form);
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
  const form = new FormData();
  form.append("chat_id", chatId);
  if (opts?.replyToMessageId) {
    form.append("reply_to_message_id", String(opts.replyToMessageId));
  }
  form.append("media", JSON.stringify(media));
  files.forEach((f, i) => {
    form.append(`photo${i}`, fileBlob(f), f.filename);
  });
  const result = await sendTelegramMultipart("sendMediaGroup", form);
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
