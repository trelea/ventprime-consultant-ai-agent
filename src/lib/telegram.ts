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
