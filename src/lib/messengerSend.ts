import { errInfo } from "./utils.js";

function getPageToken(): string {
  return (
    process.env.META_PAGE_ACCESS_TOKEN ||
    process.env.VENTPRIME_SYSTEM_USER_TOKEN ||
    ""
  );
}
function getGraphVersion(): string {
  return process.env.META_GRAPH_API_VERSION || "v27.0";
}

const userNameCache = new Map<string, string>();

export function maskPsid(psid: string | undefined | null): string {
  if (!psid) return "(none)";
  if (psid.length <= 6) return "***";
  return `${psid.slice(0, 2)}***${psid.slice(-4)}`;
}

export async function getMessengerUserName(
  psid: string,
): Promise<string | null> {
  if (userNameCache.has(psid)) return userNameCache.get(psid)!;
  if (!getPageToken()) {
    console.warn("[Messenger] getMessengerUserName skipped: missing token", {
      psid: maskPsid(psid),
    });
    return null;
  }
  try {
    const url = `https://graph.facebook.com/${getGraphVersion()}/${psid}?fields=name&access_token=${encodeURIComponent(getPageToken())}`;
    const res = await fetch(url);
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      console.error("[Messenger] getMessengerUserName failed", {
        psid: maskPsid(psid),
        status: res.status,
        body: body.slice(0, 1000),
      });
      return null;
    }
    const json = (await res.json()) as { name?: string };
    if (json.name) {
      userNameCache.set(psid, json.name);
      console.log("[Messenger] getMessengerUserName ok", {
        psid: maskPsid(psid),
        hasName: true,
      });
      return json.name;
    }
    console.log("[Messenger] getMessengerUserName ok but no name", {
      psid: maskPsid(psid),
    });
    return null;
  } catch (err) {
    console.error("[Messenger] getMessengerUserName error", {
      psid: maskPsid(psid),
      ...errInfo(err),
    });
    return null;
  }
}

async function sendAction(
  psid: string,
  action: "mark_seen" | "typing_on" | "typing_off",
): Promise<void> {
  if (!getPageToken()) {
    console.warn("[Messenger] sendAction skipped: missing token", {
      psid: maskPsid(psid),
      action,
    });
    return;
  }
  try {
    const res = await fetch(
      `https://graph.facebook.com/${getGraphVersion()}/me/messages`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${getPageToken()}`,
        },
        body: JSON.stringify({
          recipient: { id: psid },
          sender_action: action,
        }),
      },
    );
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      console.error("[Messenger] sendAction failed", {
        psid: maskPsid(psid),
        action,
        status: res.status,
        body: body.slice(0, 1000),
      });
      return;
    }
    console.log("[Messenger] sendAction ok", {
      psid: maskPsid(psid),
      action,
      status: res.status,
    });
  } catch (err) {
    console.error("[Messenger] sendAction error", {
      psid: maskPsid(psid),
      action,
      ...errInfo(err),
    });
  }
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
  if (!getPageToken())
    throw new Error(
      "META_PAGE_ACCESS_TOKEN (or VENTPRIME_SYSTEM_USER_TOKEN) is not set",
    );
  console.log("[Messenger] sendTextMessage start", {
    psid: maskPsid(psid),
    textLen: text.length,
  });
  const res = await fetch(`https://graph.facebook.com/${getGraphVersion()}/me/messages`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${getPageToken()}`,
    },
    body: JSON.stringify({
      recipient: { id: psid },
      message: { text },
      messaging_type: "RESPONSE",
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    console.error("[Messenger] sendTextMessage failed", {
      psid: maskPsid(psid),
      status: res.status,
      body: body.slice(0, 2000),
      textLen: text.length,
    });
    throw new Error(`Messenger send failed (${res.status}): ${body}`);
  }
  const body = await res.text().catch(() => "");
  console.log("[Messenger] sendTextMessage ok", {
    psid: maskPsid(psid),
    status: res.status,
    body: body.slice(0, 500),
  });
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
  if (!getPageToken())
    throw new Error(
      "META_PAGE_ACCESS_TOKEN (or VENTPRIME_SYSTEM_USER_TOKEN) is not set",
    );
  const btns = buttons.map((b) =>
    b.type === "phone_number"
      ? { type: "phone_number", title: b.title, payload: b.payload }
      : { type: "web_url", title: b.title, url: b.url },
  );
  console.log("[Messenger] sendButtonMessage start", {
    psid: maskPsid(psid),
    textLen: text.length,
    buttons: btns.map((b) => ({ type: b.type, title: b.title })),
  });
  const res = await fetch(`https://graph.facebook.com/${getGraphVersion()}/me/messages`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${getPageToken()}`,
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
    const body = await res.text().catch(() => "");
    console.error("[Messenger] sendButtonMessage failed", {
      psid: maskPsid(psid),
      status: res.status,
      body: body.slice(0, 2000),
    });
    throw new Error(`Messenger button send failed (${res.status}): ${body}`);
  }
  const body = await res.text().catch(() => "");
  console.log("[Messenger] sendButtonMessage ok", {
    psid: maskPsid(psid),
    status: res.status,
    body: body.slice(0, 500),
  });
}

export async function sendMediaAttachment(
  psid: string,
  type: "image" | "video",
  url: string,
): Promise<void> {
  if (!getPageToken())
    throw new Error(
      "META_PAGE_ACCESS_TOKEN (or VENTPRIME_SYSTEM_USER_TOKEN) is not set",
    );
  console.log("[Messenger] sendMediaAttachment start", {
    psid: maskPsid(psid),
    type,
    url,
  });
  const res = await fetch(`https://graph.facebook.com/${getGraphVersion()}/me/messages`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${getPageToken()}`,
    },
    body: JSON.stringify({
      recipient: { id: psid },
      messaging_type: "RESPONSE",
      message: {
        attachment: {
          type,
          payload: {
            url,
            is_reusable: false,
          },
        },
      },
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    console.error("[Messenger] sendMediaAttachment failed", {
      psid: maskPsid(psid),
      type,
      url,
      status: res.status,
      body: body.slice(0, 2000),
    });
    throw new Error(`Messenger media send failed (${res.status}): ${body}`);
  }
  const body = await res.text().catch(() => "");
  console.log("[Messenger] sendMediaAttachment ok", {
    psid: maskPsid(psid),
    type,
    url,
    status: res.status,
    body: body.slice(0, 500),
  });
}

export interface QuickReply {
  content_type: "text" | "user_phone_number" | "user_email";
  title?: string;
  payload?: string;
  image_url?: string;
}

export async function sendQuickReplies(
  psid: string,
  text: string,
  quickReplies: QuickReply[],
): Promise<void> {
  if (!getPageToken())
    throw new Error(
      "META_PAGE_ACCESS_TOKEN (or VENTPRIME_SYSTEM_USER_TOKEN) is not set",
    );
  console.log("[Messenger] sendQuickReplies start", {
    psid: maskPsid(psid),
    textLen: text.length,
    quickReplies: quickReplies.map((q) => ({
      content_type: q.content_type,
      title: q.title,
    })),
  });
  const res = await fetch(`https://graph.facebook.com/${getGraphVersion()}/me/messages`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${getPageToken()}`,
    },
    body: JSON.stringify({
      recipient: { id: psid },
      messaging_type: "RESPONSE",
      message: {
        text,
        quick_replies: quickReplies,
      },
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    console.error("[Messenger] sendQuickReplies failed", {
      psid: maskPsid(psid),
      status: res.status,
      body: body.slice(0, 2000),
    });
    throw new Error(
      `Messenger quick replies send failed (${res.status}): ${body}`,
    );
  }
  const body = await res.text().catch(() => "");
  console.log("[Messenger] sendQuickReplies ok", {
    psid: maskPsid(psid),
    status: res.status,
    body: body.slice(0, 500),
  });
}
