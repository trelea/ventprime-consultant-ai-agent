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

export async function sendTelegramMessage(text: string): Promise<string | null> {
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
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Telegram send failed (${res.status}): ${body.slice(0, 500)}`);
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
  });

  if (res.ok) return true;

  const body = await res.text().catch(() => "");
  // "message is not modified" is not a real failure.
  if (/message is not modified/i.test(body)) return true;
  // If the message no longer exists / cannot be edited, signal failure.
  throw new Error(`Telegram edit failed (${res.status}): ${body.slice(0, 500)}`);
}
