import { Hono } from "hono";
import {
  adminCookieHeader,
  checkAdminPassword,
  clearAdminCookieHeader,
  getLastUserMessageAt,
  getSubscribedFields,
  isAdminAuthed,
  isAdminConfigured,
  isKnownRecipient,
  isOutsideWindow,
  listManagedPages,
  loadConversation,
  loadConversationAfter,
  loadRecentEvents,
  loadRecentRecipients,
  loadWebhookLogPage,
  sendAdminTestMessage,
  subscribePageToWebhooks,
} from "../lib/metaAdmin.js";
import {
  friendlySendError,
  renderAdminLoginPage,
  renderConnectedPagePage,
  renderEventsPage,
  renderMessagesPage,
  renderOverviewPage,
  renderWebhooksPage,
} from "../lib/metaAdminViews.js";
import { errInfo } from "../lib/utils.js";
import {
  clearRateFailures,
  isRateLimited,
  recordRateFailure,
} from "../state/messengerState.js";

// Brute-force guard for the admin login: 5 failed passwords per IP per
// 5 minutes. Only failures count; a successful login clears the bucket.
const LOGIN_RL_LIMIT = 5;
const LOGIN_RL_WINDOW_MS = 5 * 60_000;

function getClientIp(c: any): string {
  const cfIp = c.req.header("cf-connecting-ip");
  if (cfIp) return cfIp.trim();
  const forwarded = c.req.header("x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0].trim();
  return "local";
}

function isHttpsRequest(c: any): boolean {
  try {
    if (c.req.header("x-forwarded-proto") === "https") return true;
    return new URL(c.req.url).protocol === "https:";
  } catch {
    return false;
  }
}

const EVENTS_PER_PAGE = 20;

export function registerMetaAdminRoutes(app: Hono): void {
  const disabled = (c: any) =>
    c.text("Admin console disabled: META_ADMIN_SECRET is not set.", 503);

  // Returns a Response when the request must not proceed (503/401 login),
  // or null when authenticated. `isPost` renders 401 instead of the bare
  // login page for mutating endpoints.
  const guard = (c: any, isPost = false): Response | null => {
    if (!isAdminConfigured()) return disabled(c);
    if (!isAdminAuthed(c.req.header("cookie"))) {
      return c.html(renderAdminLoginPage(), isPost ? 401 : 200);
    }
    return null;
  };

  app.get("/admin/meta", async (c) => {
    const blocked = guard(c);
    if (blocked) return blocked;
    const configuredPageId = process.env.META_PAGE_ID || "";
    const accounts = await listManagedPages();
    const [subscribedFields, recipients, lastEvents] = await Promise.all([
      getSubscribedFields(accounts.pageTokens).catch(() => null),
      loadRecentRecipients(),
      loadRecentEvents(1).catch(() => []),
    ]);
    return c.html(
      renderOverviewPage({
        pages: accounts.pages,
        accountsError: accounts.error,
        configuredPageId,
        subscribedFields,
        lastEventAt: lastEvents[0]?.when ?? null,
        staleRecipientCount: recipients.filter((r) => r.outsideWindow).length,
        totalConversations: recipients.length,
      }),
    );
  });

  app.get("/admin/meta/page", async (c) => {
    const blocked = guard(c);
    if (blocked) return blocked;
    const accounts = await listManagedPages();
    return c.html(
      renderConnectedPagePage({
        pages: accounts.pages,
        accountsError: accounts.error,
        configuredPageId: process.env.META_PAGE_ID || "",
      }),
    );
  });

  app.get("/admin/meta/webhooks", async (c) => {
    const blocked = guard(c);
    if (blocked) return blocked;
    return c.html(await renderWebhooks(c));
  });

  app.post("/admin/meta/subscribe", async (c) => {
    const blocked = guard(c, true);
    if (blocked) return blocked;
    const subscribeResult = await subscribePageToWebhooks();
    console.log("[MetaAdmin] subscribed_apps", {
      ok: subscribeResult.ok,
      status: subscribeResult.status,
      fields: subscribeResult.fields,
    });
    return c.html(await renderWebhooks(c, subscribeResult));
  });

  app.get("/admin/meta/events", async (c) => {
    const blocked = guard(c);
    if (blocked) return blocked;
    const rawPage = Number(c.req.query("page") ?? 1);
    const page =
      Number.isInteger(rawPage) && rawPage > 0 ? rawPage : 1;
    const logs = await loadWebhookLogPage(page, EVENTS_PER_PAGE);
    return c.html(
      renderEventsPage({
        rows: logs.rows,
        page: logs.page,
        perPage: logs.perPage,
        total: logs.total,
        totalPages: logs.totalPages,
        pageId: process.env.META_PAGE_ID || "",
      }),
    );
  });

  app.get("/admin/meta/messages", async (c) => {
    const blocked = guard(c);
    if (blocked) return blocked;
    return c.html(await renderMessages(c));
  });

  // DB-only polling fragment for the open conversation: new messages since
  // `afterId` + current 24h-window state. No Graph API calls.
  app.get("/admin/meta/messages/poll", async (c) => {
    if (!isAdminConfigured()) {
      return c.json({ error: "disabled" }, 503);
    }
    if (!isAdminAuthed(c.req.header("cookie"))) {
      return c.json({ error: "unauthorized" }, 401);
    }
    const psid = String(c.req.query("psid") ?? "").trim();
    if (!/^[0-9]+$/.test(psid)) {
      return c.json({ messages: [], lastUserMessageAt: null, outsideWindow: true });
    }
    const rawAfter = Number(c.req.query("afterId") ?? 0);
    const afterId =
      Number.isInteger(rawAfter) && rawAfter > 0 ? rawAfter : 0;
    const [messages, lastUserMessageAt] = await Promise.all([
      loadConversationAfter(psid, afterId, 50),
      getLastUserMessageAt(psid),
    ]);
    const lastTs = lastUserMessageAt ? Date.parse(lastUserMessageAt) : NaN;
    const outsideWindow =
      Number.isNaN(lastTs) || Date.now() - lastTs > 24 * 60 * 60 * 1000;
    c.header("Cache-Control", "no-store");
    return c.json({ messages, lastUserMessageAt, outsideWindow });
  });

  app.post("/admin/meta/send-test", async (c) => {
    const blocked = guard(c, true);
    if (blocked) return blocked;
    const body = await c.req.parseBody().catch(() => ({}));
    const psid = String((body as any)?.psid ?? "").trim();
    const text = String((body as any)?.text ?? "").trim().slice(0, 2000);

    type SendResult = { ok: boolean; detail: string };
    let sendResult: SendResult;
    let initialText = "";
    if (!/^[0-9]+$/.test(psid) || !text) {
      sendResult = {
        ok: false,
        detail: "Select a recipient and enter a message first.",
      };
      initialText = text;
    } else if (!(await isKnownRecipient(psid).catch(() => false))) {
      sendResult = {
        ok: false,
        detail:
          "Recipient not found among recent conversations. Ask the customer to message the Page first.",
      };
      initialText = text;
    } else if (await isOutsideWindow(psid).catch(() => true)) {
      // Server-side enforcement of the 24h RESPONSE window (the composer
      // is also disabled in the UI): never spend a Graph call Meta will
      // reject.
      sendResult = {
        ok: false,
        detail:
          "This customer last messaged the Page more than 24 hours ago, so Meta rejects RESPONSE messages outside that window. Ask the customer to send any message to the Page first, then retry.",
      };
      initialText = text;
    } else {
      try {
        await sendAdminTestMessage(psid, text);
        sendResult = {
          ok: true,
          detail: `Message sent to the selected customer. It now appears in their Messenger thread with the Page. Text: “${text}”`,
        };
        console.log("[MetaAdmin] test message sent", { textLen: text.length });
      } catch (e) {
        console.error("[MetaAdmin] test message failed", errInfo(e));
        sendResult = { ok: false, detail: friendlySendError(e) };
        initialText = text;
      }
    }
    return c.html(await renderMessages(c, psid, sendResult, initialText));
  });

  app.post("/admin/meta/login", async (c) => {
    if (!isAdminConfigured()) return disabled(c);
    const rlKey = `admin-login:${getClientIp(c)}`;
    if (isRateLimited(rlKey, LOGIN_RL_LIMIT, LOGIN_RL_WINDOW_MS)) {
      console.warn("[MetaAdmin] login rate-limited", { ip: getClientIp(c) });
      return c.html(
        renderAdminLoginPage(
          "Too many failed attempts. Try again in a few minutes.",
        ),
        429,
      );
    }
    const body = await c.req.parseBody().catch(() => ({}));
    const password = String((body as any)?.password ?? "");
    if (!checkAdminPassword(password)) {
      recordRateFailure(rlKey, LOGIN_RL_WINDOW_MS);
      console.warn("[MetaAdmin] failed login", { ip: getClientIp(c) });
      return c.html(renderAdminLoginPage("Incorrect password."), 401);
    }
    clearRateFailures(rlKey);
    c.header("Set-Cookie", adminCookieHeader(isHttpsRequest(c)));
    return c.redirect("/admin/meta", 303);
  });

  app.post("/admin/meta/logout", async (c) => {
    c.header("Set-Cookie", clearAdminCookieHeader());
    return c.redirect("/admin/meta", 303);
  });

  async function renderWebhooks(
    c: any,
    subscribeResult?: Awaited<ReturnType<typeof subscribePageToWebhooks>>,
  ): Promise<string> {
    const configuredPageId = process.env.META_PAGE_ID || "";
    const accounts = await listManagedPages();
    const subscribedFields = await getSubscribedFields(
      accounts.pageTokens,
    ).catch(() => null);
    const page =
      accounts.pages.find((p) => p.id === configuredPageId) ??
      accounts.pages[0] ??
      null;
    return renderWebhooksPage({
      pageName: page?.name ?? "",
      pageId: page?.id ?? configuredPageId,
      subscribedFields,
      subscribeResult: subscribeResult ?? null,
    });
  }

  async function renderMessages(
    c: any,
    requestedPsid?: string,
    sendResult?: { ok: boolean; detail: string },
    initialText?: string,
  ): Promise<string> {
    const recipients = await loadRecentRecipients();
    const queryPsid = c.req.query("psid");
    const wanted =
      requestedPsid && /^[0-9]+$/.test(requestedPsid)
        ? requestedPsid
        : typeof queryPsid === "string" && /^[0-9]+$/.test(queryPsid)
          ? queryPsid
          : null;
    const selectedPsid =
      wanted && recipients.some((r) => r.psid === wanted)
        ? wanted
        : (recipients[0]?.psid ?? wanted);
    const thread = selectedPsid ? await loadConversation(selectedPsid) : [];
    return renderMessagesPage({
      recipients,
      selectedPsid,
      thread,
      sendResult: sendResult ?? null,
      initialText: initialText ?? "",
    });
  }
}
