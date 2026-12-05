const TOKEN =
  process.env.META_PAGE_ACCESS_TOKEN ||
  process.env.VENTPRIME_SYSTEM_USER_TOKEN ||
  "";
const VERSION = process.env.META_GRAPH_API_VERSION || "v27.0";

const userNameCache = new Map<string, string>();

export async function getMessengerUserName(
  psid: string,
): Promise<string | null> {
  if (userNameCache.has(psid)) return userNameCache.get(psid)!;
  if (!TOKEN) return null;
  try {
    const res = await fetch(
      `https://graph.facebook.com/${VERSION}/${psid}?fields=name&access_token=${encodeURIComponent(TOKEN)}`,
    );
    if (!res.ok) return null;
    const json = (await res.json()) as { name?: string };
    if (json.name) {
      userNameCache.set(psid, json.name);
      return json.name;
    }
    return null;
  } catch {
    return null;
  }
}

async function sendAction(
  psid: string,
  action: "mark_seen" | "typing_on" | "typing_off",
): Promise<void> {
  if (!TOKEN) return;
  await fetch(`https://graph.facebook.com/${VERSION}/me/messages`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${TOKEN}`,
    },
    body: JSON.stringify({ recipient: { id: psid }, sender_action: action }),
  }).catch(() => {});
}

export async function sendMarkSeen(psid: string): Promise<void> {
  await sendAction(psid, "mark_seen");
}

export async function sendTypingOn(psid: string): Promise<void> {
  await sendAction(psid, "typing_on");
}

export async function sendTextMessage(
  psid: string,
  text: string,
): Promise<void> {
  if (!TOKEN)
    throw new Error(
      "META_PAGE_ACCESS_TOKEN (or VENTPRIME_SYSTEM_USER_TOKEN) is not set",
    );
  const res = await fetch(`https://graph.facebook.com/${VERSION}/me/messages`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${TOKEN}`,
    },
    body: JSON.stringify({
      recipient: { id: psid },
      message: { text },
      messaging_type: "RESPONSE",
    }),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Messenger send failed (${res.status}): ${body}`);
  }
}

export interface Button {
  type: "phone_number" | "web_url";
  title: string;
  payload?: string; // phone number for phone_number
  url?: string; // url for web_url
}

export async function sendButtonMessage(
  psid: string,
  text: string,
  buttons: Button[],
): Promise<void> {
  if (!TOKEN)
    throw new Error(
      "META_PAGE_ACCESS_TOKEN (or VENTPRIME_SYSTEM_USER_TOKEN) is not set",
    );
  const btns = buttons.map((b) =>
    b.type === "phone_number"
      ? { type: "phone_number", title: b.title, payload: b.payload }
      : { type: "web_url", title: b.title, url: b.url },
  );
  const res = await fetch(`https://graph.facebook.com/${VERSION}/me/messages`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${TOKEN}`,
    },
    body: JSON.stringify({
      recipient: { id: psid },
      message: {
        attachment: {
          type: "template",
          payload: {
            template_type: "button",
            text,
            buttons: btns,
          },
        },
      },
      messaging_type: "RESPONSE",
    }),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Messenger button send failed (${res.status}): ${body}`);
  }
}

export async function sendMediaAttachment(
  psid: string,
  type: "image" | "video",
  url: string,
): Promise<void> {
  if (!TOKEN)
    throw new Error(
      "META_PAGE_ACCESS_TOKEN (or VENTPRIME_SYSTEM_USER_TOKEN) is not set",
    );
  const res = await fetch(`https://graph.facebook.com/${VERSION}/me/messages`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${TOKEN}`,
    },
    body: JSON.stringify({
      recipient: { id: psid },
      messaging_type: "RESPONSE",
      message: {
        attachment: {
          type,
          payload: {
            url,
            is_reusable: true,
          },
        },
      },
    }),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Messenger media send failed (${res.status}): ${body}`);
  }
}
