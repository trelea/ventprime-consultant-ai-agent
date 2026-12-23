import "dotenv/config";
import crypto from "node:crypto";
import app from "../src/index.js";
import {
  friendlySendError,
  paginationWindow,
  renderMessagesPage,
} from "../src/lib/metaAdminViews.js";
import {
  isOutsideWindow,
  loadRecentRecipients,
} from "../src/lib/metaAdmin.js";

// Checks for the Meta admin console (App Review demo surface):
// - disabled (503) without META_ADMIN_SECRET
// - login form shown unauthenticated; wrong password rejected
// - correct password sets the cookie and unlocks the console
// - console shows the Page selected via pages_show_list, the subscribe
//   action, recent events and the send form — without leaking any token
// - mutating endpoints reject unauthenticated requests
// Read-only against Meta/DB: never subscribes or sends.
// Run: npx tsx scripts/check-meta-admin.ts

let failures = 0;
function check(name: string, ok: boolean, detail?: string): void {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
}

const realSecret = process.env.META_ADMIN_SECRET || "";
const systemToken = process.env.VENTPRIME_SYSTEM_USER_TOKEN || "";
const pageToken = process.env.META_PAGE_ACCESS_TOKEN || "";
const pageId = process.env.META_PAGE_ID || "";

// --- disabled without secret -------------------------------------------------
delete process.env.META_ADMIN_SECRET;
const disabled = await app.request("/admin/meta");
check("503 when META_ADMIN_SECRET unset", disabled.status === 503, `got ${disabled.status}`);
process.env.META_ADMIN_SECRET = realSecret;
check("secret configured for remaining checks", realSecret.length >= 8);

// --- unauthenticated ---------------------------------------------------------
const loginPage = await app.request("/admin/meta");
const loginHtml = await loginPage.text();
check("login page shown when unauthenticated", loginPage.status === 200 && loginHtml.includes('name="password"'));

const wrong = await app.request("/admin/meta/login", {
  method: "POST",
  body: new URLSearchParams({ password: "wrong-password" }),
});
check("wrong password rejected (401)", wrong.status === 401, `got ${wrong.status}`);

const unauthSubscribe = await app.request("/admin/meta/subscribe", { method: "POST" });
check("subscribe requires auth (401)", unauthSubscribe.status === 401, `got ${unauthSubscribe.status}`);

const unauthSend = await app.request("/admin/meta/send-test", {
  method: "POST",
  body: new URLSearchParams({ psid: "123", text: "hi" }),
});
check("send-test requires auth (401)", unauthSend.status === 401, `got ${unauthSend.status}`);

// --- login + console ---------------------------------------------------------
const login = await app.request("/admin/meta/login", {
  method: "POST",
  body: new URLSearchParams({ password: realSecret }),
});
const setCookie = login.headers.get("set-cookie") ?? "";
check("correct password redirects with cookie", login.status === 303 && setCookie.includes("vp_admin="), `got ${login.status}`);
const cookie = setCookie.split(";")[0];

async function authedGet(path: string) {
  const res = await app.request(path, { headers: { cookie } });
  return { status: res.status, html: await res.text() };
}
function ariaCurrentCount(html: string): number {
  return (html.match(/aria-current="page"/g) ?? []).length;
}

const overview = await authedGet("/admin/meta");
check("overview renders (200)", overview.status === 200, `got ${overview.status}`);
check(
  "sidebar nav links present on overview",
  ["/admin/meta/page", "/admin/meta/webhooks", "/admin/meta/events", "/admin/meta/messages"].every((h) =>
    overview.html.includes(`href="${h}"`),
  ),
);
check("one active nav link per nav (sidebar+mobile) (overview)", ariaCurrentCount(overview.html) === 2);
check("overview shows selected Page ID", pageId.length > 0 && overview.html.includes(pageId), pageId || "META_PAGE_ID unset");
check("overview shows subscribed fields", overview.html.includes("messages") && overview.html.includes("feed"));

const pagePage = await authedGet("/admin/meta/page");
check("connected page renders (200)", pagePage.status === 200, `got ${pagePage.status}`);
check("pages_show_list evidence on Connected Page", pagePage.html.includes("pages_show_list") && pagePage.html.includes("Connected Page"));
check("one active nav link per nav (sidebar+mobile) (page)", ariaCurrentCount(pagePage.html) === 2);

const webhooksPage = await authedGet("/admin/meta/webhooks");
check("webhooks page renders (200)", webhooksPage.status === 200, `got ${webhooksPage.status}`);
check("pages_manage_metadata subscribe action on Webhooks", webhooksPage.html.includes("pages_manage_metadata") && webhooksPage.html.includes("Subscribe Page to webhooks"));
check("webhooks page has no auto-refresh", !webhooksPage.html.includes('http-equiv="refresh"'));
check("one active nav link per nav (sidebar+mobile) (webhooks)", ariaCurrentCount(webhooksPage.html) === 2);

const eventsPage = await authedGet("/admin/meta/events");
check("events page renders (200)", eventsPage.status === 200, `got ${eventsPage.status}`);
check("webhook logs manual-only (no auto-refresh anywhere)", eventsPage.html.includes("Webhook Logs") && !eventsPage.html.includes('http-equiv="refresh"') && !eventsPage.html.includes("vp-log-scroll") && !eventsPage.html.includes("<script"));
// Events has a third aria-current: the current pagination page number.
check("aria-current = sidebar + mobile + pagination (events)", ariaCurrentCount(eventsPage.html) === 3);
check(
  "webhook logs show inbound events only (webhook-shaped columns)",
  eventsPage.html.includes("Incoming webhook events") &&
    eventsPage.html.includes(">Received</th>") &&
    eventsPage.html.includes(">Channel / Event</th>") &&
    eventsPage.html.includes(">From</th>") &&
    eventsPage.html.includes(">Reference</th>") &&
    eventsPage.html.includes(">Payload</th>") &&
    eventsPage.html.includes("Outbound replies sent by the app are not webhooks") &&
    !eventsPage.html.includes(">Who</th>") &&
    !eventsPage.html.includes(">Type</th>"),
);
check("pagination links present", eventsPage.html.includes("/admin/meta/events?page=") && /Rows \d+–\d+ of \d+/.test(eventsPage.html));

const clamped = await authedGet("/admin/meta/events?page=999999");
check("out-of-range page clamps (200, no page=999999 link)", clamped.status === 200 && !clamped.html.includes("page=999999"));

const messagesPage = await authedGet("/admin/meta/messages");
check("messages page renders (200)", messagesPage.status === 200, `got ${messagesPage.status}`);
check("pages_messaging textarea composer on Messages", messagesPage.html.includes("pages_messaging") && messagesPage.html.includes("<textarea") && messagesPage.html.includes('name="psid"'));
check("composer starts empty (no pre-filled greeting)", !messagesPage.html.includes("Hello from the VentPrime admin console"));
check("messages page has no auto-refresh", !messagesPage.html.includes('http-equiv="refresh"'));
check("one active nav link per nav (sidebar+mobile) (messages)", ariaCurrentCount(messagesPage.html) === 2);

const unauthPage = await app.request("/admin/meta/page");
const unauthPageHtml = await unauthPage.text();
check("subpage requires auth (login shown)", unauthPageHtml.includes('name="password"') && !unauthPageHtml.includes("pages_show_list"));

check(
  "no access token leaked into HTML",
  (systemToken.length === 0 ||
    (!overview.html.includes(systemToken) && !messagesPage.html.includes(systemToken))) &&
    (pageToken.length === 0 ||
      (!overview.html.includes(pageToken) && !messagesPage.html.includes(pageToken))),
);

// --- 100dvh app shell (locked height, internal scroll, pinned controls) -------
check("shell locked to viewport height (h-dvh, no doc scroll)", loginHtml.includes("h-dvh") && overview.html.includes("h-dvh") && overview.html.includes("overflow-hidden"));
check("main scrolls internally", overview.html.includes("overflow-y-auto") && overview.html.includes("min-h-0"));
check(
  "events table scrolls internally with sticky header (manual refresh only)",
  eventsPage.html.includes('id="log-scroll"') &&
    eventsPage.html.includes("overflow-auto") &&
    eventsPage.html.includes("sticky top-0 bg-white") &&
    !eventsPage.html.includes("vp-log-scroll"),
);
check(
  "messages composer pinned (shrink-0) + thread/list internal scroll",
  messagesPage.html.includes("shrink-0 border-t") && messagesPage.html.includes("lg:overflow-y-auto"),
);
check(
  "chat auto-scroll + optimistic send script present",
  messagesPage.html.includes('id="thread-scroll"') &&
    messagesPage.html.includes('id="send-form"') &&
    messagesPage.html.includes('id="send-btn"') &&
    messagesPage.html.includes("thread.scrollTop=thread.scrollHeight") &&
    messagesPage.html.includes("Sending…"),
);
check(
  "chat polling script present (5s, visibility-gated)",
  messagesPage.html.includes("/admin/meta/messages/poll") &&
    messagesPage.html.includes("setInterval(poll,5000)") &&
    messagesPage.html.includes("visibilitychange") &&
    messagesPage.html.includes("data-message-id"),
);

// --- DB-only polling endpoint ----------------------------------------------------
const unauthPoll = await app.request("/admin/meta/messages/poll?psid=111&afterId=0");
check("poll requires auth (401)", unauthPoll.status === 401, `got ${unauthPoll.status}`);
const unknownPoll = await app.request("/admin/meta/messages/poll?psid=999999999999&afterId=0", {
  headers: { cookie },
});
const unknownJson: any = await unknownPoll.json().catch(() => null);
check(
  "poll unknown PSID -> no messages, outside window",
  unknownPoll.status === 200 && Array.isArray(unknownJson?.messages) && unknownJson.messages.length === 0 && unknownJson.outsideWindow === true,
);
const topRecipients = await loadRecentRecipients(1);
if (topRecipients.length > 0) {
  const topPsid = topRecipients[0].psid;
  const firstPoll = await app.request(
    `/admin/meta/messages/poll?psid=${topPsid}&afterId=0`,
    { headers: { cookie } },
  );
  const firstJson: any = await firstPoll.json().catch(() => null);
  const ids: number[] = (firstJson?.messages ?? []).map((m: any) => m.id);
  const ascending = ids.every((v: number, i: number) => i === 0 || v > ids[i - 1]);
  const lastId = ids.length ? ids[ids.length - 1] : 0;
  const secondPoll = await app.request(
    `/admin/meta/messages/poll?psid=${topPsid}&afterId=${lastId}`,
    { headers: { cookie } },
  );
  const secondJson: any = await secondPoll.json().catch(() => null);
  check(
    "poll returns ascending rows then empty after lastId",
    firstPoll.status === 200 && ascending && Array.isArray(secondJson?.messages) && secondJson.messages.length === 0,
    `${ids.length} rows`,
  );
}

check(
  "sidebar nav renders icons + sign out icon",
  messagesPage.html.includes('aria-hidden="true" focusable="false"') &&
    messagesPage.html.includes("<svg") &&
    messagesPage.html.includes(">Overview</span>") &&
    messagesPage.html.includes(">Connected Page</span>") &&
    messagesPage.html.includes(">Webhooks</span>") &&
    messagesPage.html.includes(">Webhook Logs</span>") &&
    messagesPage.html.includes(">Messages</span>") &&
    messagesPage.html.includes(">Sign out</span>") &&
    // spot-check actual icon shapes rendered
    messagesPage.html.includes('d="M22 17a2 2 0 0 1-2 2H6.828') && // message-square
    messagesPage.html.includes('d="m16 17 5-5-5-5"'), // log-out
);

// --- Tailwind styling (build-time generated, inlined, no CDN) ------------------
const styleBlock = messagesPage.html.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? "";
check(
  "Tailwind utilities present in markup + CSS",
  messagesPage.html.includes("bg-emerald-600") && styleBlock.includes(".bg-emerald-600") && styleBlock.includes(".hover\\:bg-emerald-700"),
);
check("no Tailwind CDN reference", !messagesPage.html.includes("cdn.tailwindcss.com"));
check("legacy custom classes gone", !messagesPage.html.includes('class="card"') && !messagesPage.html.includes('class="hint"') && !messagesPage.html.includes('style="'));
check("inlined CSS under 20 KiB", styleBlock.length > 0 && styleBlock.length < 20 * 1024, `${(styleBlock.length / 1024).toFixed(1)} KiB`);

// --- daily-expire cookie -------------------------------------------------------
check("cookie Max-Age is one day (86400)", setCookie.includes("Max-Age=86400"), setCookie.split(";").find((p) => p.includes("Max-Age"))?.trim());

function b64url(input: Buffer): string {
  return input.toString("base64").replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}
function forgedCookie(expiresAtSec: number): string {
  const sig = b64url(
    crypto.createHmac("sha256", realSecret).update(`ventprime-admin-v1.${expiresAtSec}`).digest(),
  );
  return `vp_admin=${expiresAtSec}.${sig}`;
}

// Tampered signature (flip last char of the valid cookie's signature).
const validValue = cookie.split("=").slice(1).join("=");
const tamperedValue = validValue.slice(0, -1) + (validValue.endsWith("A") ? "B" : "A");
const tampered = await app.request("/admin/meta", {
  headers: { cookie: `vp_admin=${tamperedValue}` },
});
const tamperedHtml = await tampered.text();
check("tampered cookie rejected", tamperedHtml.includes('name="password"') && !tamperedHtml.includes("Connected Page"));

// Correctly signed but already expired (proves expiry is enforced, not just Max-Age).
const expired = await app.request("/admin/meta", {
  headers: { cookie: forgedCookie(Math.floor(Date.now() / 1000) - 10) },
});
const expiredHtml = await expired.text();
check("expired (but correctly signed) cookie rejected", expiredHtml.includes('name="password"') && !expiredHtml.includes("Connected Page"));

// --- login rate limiting (failure-only, per IP) --------------------------------
const RL_IP = "198.51.100.23";
async function loginAttempt(ip: string, password: string) {
  return app.request("/admin/meta/login", {
    method: "POST",
    headers: { "cf-connecting-ip": ip },
    body: new URLSearchParams({ password }),
  });
}
let rlStatuses: number[] = [];
for (let i = 0; i < 5; i++) {
  rlStatuses.push((await loginAttempt(RL_IP, "wrong-password")).status);
}
check("first 5 wrong passwords get 401", rlStatuses.every((s) => s === 401), rlStatuses.join(","));
const sixth = await loginAttempt(RL_IP, "wrong-password");
check("6th wrong password gets 429", sixth.status === 429, `got ${sixth.status}`);
const limitedCorrect = await loginAttempt(RL_IP, realSecret);
check("correct password while limited also gets 429", limitedCorrect.status === 429, `got ${limitedCorrect.status}`);
const otherIp = await loginAttempt("192.0.2.1", realSecret);
check("different IP unaffected (303)", otherIp.status === 303, `got ${otherIp.status}`);

// --- friendly send errors + 24h-window warning ---------------------------------
const windowErr = friendlySendError(
  new Error(
    'Messenger send failed (400): {"error":{"message":"(#10) This message is sent outside of allowed window.","type":"OAuthException","code":10,"error_subcode":2018278}}',
  ),
);
check(
  "outside-window error is friendly (no raw JSON/code)",
  windowErr.includes("24 hours") && !windowErr.includes("2018278") && !windowErr.includes("{"),
  windowErr,
);
const genericErr = friendlySendError(
  new Error('Messenger send failed (400): {"error":{"message":"(#100) Invalid parameter","code":100}}'),
);
check(
  "other Meta errors surface message text only",
  genericErr.includes("(#100) Invalid parameter") && !genericErr.includes("{"),
  genericErr,
);

const threeDaysAgo = new Date(Date.now() - 3 * 24 * 3600 * 1000).toISOString();
const justNow = new Date(Date.now() - 5 * 60 * 1000).toISOString();
const rendered = renderMessagesPage({
  recipients: [
    { psid: "111", name: "Stale User", updatedAt: threeDaysAgo, lastUserMessageAt: threeDaysAgo, outsideWindow: true },
    { psid: "222", name: "Fresh User", updatedAt: justNow, lastUserMessageAt: justNow, outsideWindow: false },
  ],
  selectedPsid: "222",
  thread: [],
  sendResult: null,
  initialText: "hello test",
});
check(
  "stale recipient shows outside-window warning",
  rendered.includes("outside 24h window") && rendered.includes("3 days ago"),
);
check(
  "fresh recipient shows no warning",
  // Warning appears once for the stale recipient (conversation list), never for the fresh one.
  (rendered.match(/outside 24h window/g) ?? []).length === 1 && rendered.includes("5 minutes ago"),
);

// Disabled composer when the selected conversation is outside the window.
const staleSelected = renderMessagesPage({
  recipients: [
    { psid: "111", name: "Stale User", updatedAt: threeDaysAgo, lastUserMessageAt: threeDaysAgo, outsideWindow: true },
  ],
  selectedPsid: "111",
  thread: [],
  sendResult: null,
  initialText: "hi",
});
check(
  "composer disabled outside window (textarea + Send)",
  /<textarea[^>]*\sdisabled>/.test(staleSelected) &&
    staleSelected.includes("disabled>Send") &&
    staleSelected.includes("within 24 hours of the customer"),
);
check("fresh composer enabled", !/<textarea[^>]*\sdisabled>/.test(rendered) && !rendered.includes("disabled>Send"));
check(
  "no recipient select (hidden psid instead)",
  !staleSelected.includes("<select") && staleSelected.includes('name="psid"'),
);
check("unknown PSID resolves outside window", (await isOutsideWindow("999999999999")) === true);

// --- pagination window helper ----------------------------------------------------
check("paginationWindow single page", JSON.stringify(paginationWindow(1, 1)) === "[1]");
const wFirst = paginationWindow(2, 20);
check("paginationWindow near start", wFirst.includes(1) && wFirst.includes(2) && wFirst.includes(3) && wFirst.includes(20) && wFirst.includes("…"), JSON.stringify(wFirst));
const wMid = paginationWindow(10, 20);
check(
  "paginationWindow middle has two gaps",
  wMid.includes(1) && wMid.includes(9) && wMid.includes(10) && wMid.includes(11) && wMid.includes(20) &&
    wMid.filter((x) => x === "…").length === 2,
  JSON.stringify(wMid),
);
const wLast = paginationWindow(20, 20);
check("paginationWindow last page", wLast[0] === 1 && wLast.includes(19) && wLast[wLast.length - 1] === 20, JSON.stringify(wLast));

console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) FAILED.`);
process.exit(failures === 0 ? 0 : 1);
