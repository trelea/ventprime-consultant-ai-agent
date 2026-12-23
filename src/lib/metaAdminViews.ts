// Module: server-rendered views for the Meta admin console.
// Layout: sidebar (desktop) / top bar (narrow screens) + one topic per page:
// Overview, Connected Page, Webhooks, Webhook Logs, Messages.
// Styling: Tailwind utilities; generated CSS in ./metaAdminStyles.ts
// (regenerate with `npm run css:admin` after changing any class below).
// Data/auth logic lives in ./metaAdmin.ts; this module only renders.

import { ADMIN_CSS } from "./metaAdminStyles.js";
import { maskPsid } from "./messengerSend.js";
import type {
  ConversationMessage,
  ManagedPage,
  RecentRecipient,
  SubscribeResult,
  WebhookLogRow,
} from "./metaAdmin.js";

// --------------------------------------------------------------- helpers

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function truncate(s: string, n: number): string {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > n ? `${flat.slice(0, n)}…` : flat;
}

function formatAge(iso: string): string {
  const diffMs = Date.now() - Date.parse(iso);
  if (Number.isNaN(diffMs) || diffMs < 0) return iso;
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} minute${mins === 1 ? "" : "s"} ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}

/**
 * Operator-facing send error: never dump raw Meta JSON into the console.
 * The 24h-window rejection (#10 / subcode 2018278) gets an actionable
 * explanation; other Meta errors surface just their message text.
 */
export function friendlySendError(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e);
  if (/2018278|outside of allowed window/i.test(raw)) {
    return "This customer last messaged the Page more than 24 hours ago, so Meta rejects RESPONSE messages outside that window. Ask the customer to send any message to the Page first, then retry.";
  }
  const m = raw.match(/"message"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  if (m) {
    try {
      return `Send failed: Meta: ${JSON.parse(`"${m[1]}"`)}`;
    } catch {
      // fall through to truncated raw text
    }
  }
  return `Send failed: ${truncate(raw.replace(/\s+/g, " ").trim(), 300)}`;
}

// --------------------------------------------------------------- classes

const BODY = "bg-gray-100 text-gray-800 font-sans antialiased h-dvh overflow-hidden";
const CARD = "bg-white rounded-2xl shadow p-5 sm:p-6 mb-4";
const H1 = "text-2xl font-bold text-emerald-900";
const H2 = "text-lg font-bold mb-1";
const SUB = "text-gray-600 mt-1 mb-5 leading-relaxed";
const PERM = "text-gray-500 text-[13px] mb-3";
const HINT = "text-gray-500 text-[13px] leading-relaxed";
const LABEL = "block mt-3 mb-1.5 font-semibold text-sm";
const INPUT =
  "w-full box-border px-3.5 py-3 border border-gray-300 rounded-lg text-base bg-white focus:outline-none focus:border-emerald-600 focus:ring-2 focus:ring-emerald-600/20";
const BTN =
  "mt-3.5 px-5 py-3 rounded-lg bg-emerald-600 text-white text-[15px] font-bold cursor-pointer hover:bg-emerald-700";
const BTN_SECONDARY =
  "mt-3.5 px-5 py-3 rounded-lg bg-gray-700 text-white text-[15px] font-bold cursor-pointer hover:bg-gray-800";
const BTN_SMALL =
  "inline-block px-4 py-2 rounded-lg bg-gray-700 text-white text-sm font-semibold hover:bg-gray-800";
const OK_BOX = "bg-emerald-50 text-emerald-900 px-3.5 py-3 rounded-lg mb-3 text-sm";
const ERR_BOX = "bg-red-50 text-red-800 px-3.5 py-3 rounded-lg mb-3 text-sm";
const BADGE =
  "inline-block bg-emerald-50 text-emerald-900 rounded-full px-2.5 py-0.5 text-xs font-bold";
const MONO = "font-mono text-[13px]";
const TABLE = "w-full border-collapse text-sm";
const TH =
  "text-left px-2 py-1.5 border-b border-gray-100 text-gray-500 font-semibold text-xs uppercase tracking-wide";
const TD = "px-2 py-1.5 border-b border-gray-100 align-top";
const TD_HINT = `${TD} text-gray-500 text-[13px]`;
const NAV_LINK = "flex items-center gap-2.5 px-3 py-2 rounded-lg text-gray-700 hover:bg-gray-100 font-medium";
const NAV_ACTIVE = "flex items-center gap-2.5 px-3 py-2 rounded-lg bg-emerald-600 text-white font-semibold";
const NAV_LINK_SM = "inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-sm text-gray-700 hover:bg-gray-100 font-medium";
const NAV_ACTIVE_SM = "inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-sm bg-emerald-600 text-white font-semibold";
const STAT_LABEL = "text-gray-500 text-[13px] uppercase tracking-wide font-semibold";
const STAT_VALUE = "text-lg font-semibold mt-1";
const CARD_LINK = "text-emerald-700 font-semibold text-sm";
const CONV_LINK = "block px-3 py-2.5 rounded-lg hover:bg-gray-100";
const CONV_ACTIVE = "block px-3 py-2.5 rounded-lg bg-emerald-50 border border-emerald-200";
const BADGE_GRAY =
  "inline-block rounded-full px-2.5 py-0.5 text-xs font-semibold bg-gray-100 text-gray-700";
const PAGE_LINK =
  "px-3 py-2 rounded-lg bg-gray-100 text-gray-700 text-sm font-semibold hover:bg-gray-200";
const PAGE_ACTIVE =
  "px-3 py-2 rounded-lg bg-emerald-600 text-white text-sm font-semibold";
const LOG_CARD =
  "bg-white rounded-2xl shadow p-5 sm:p-6 flex flex-col flex-1 min-h-0";
const MSG_CARD =
  "bg-white rounded-2xl shadow p-5 sm:p-6 flex flex-col min-h-0";
const BUBBLE_IN =
  "self-start max-w-[75%] bg-white border border-gray-200 rounded-2xl px-3.5 py-2.5";
const BUBBLE_OUT =
  "self-end max-w-[75%] bg-emerald-600 text-white rounded-2xl px-3.5 py-2.5";
const BUBBLE_TIME_IN = "text-xs text-gray-400 mt-1";
const BUBBLE_TIME_OUT = "text-xs text-emerald-100 mt-1";
const BTN_COMPOSER =
  "px-5 py-3 rounded-lg bg-emerald-600 text-white text-[15px] font-bold cursor-pointer hover:bg-emerald-700 shrink-0 disabled:opacity-50 disabled:cursor-not-allowed";

// --------------------------------------------------------------- icons
// Lucide (ISC) SVG path data, inlined so the console stays zero-dependency
// and server-rendered (no CDN). Source: lucide-static v1.96.0.

const ICONS = {
  overview: `<rect width="7" height="7" x="3" y="3" rx="1" /><rect width="7" height="7" x="14" y="3" rx="1" /><rect width="7" height="7" x="14" y="14" rx="1" /><rect width="7" height="7" x="3" y="14" rx="1" />`,
  page: `<circle cx="12" cy="12" r="10" /><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20" /><path d="M2 12h20" />`,
  webhooks: `<path d="M18 16.98h-5.99c-1.1 0-1.95.94-2.48 1.9A4 4 0 0 1 2 17c.01-.7.2-1.4.57-2" /><path d="m6 17 3.13-5.78c.53-.97.1-2.18-.5-3.1a4 4 0 1 1 6.89-4.06" /><path d="m12 6 3.13 5.73C15.66 12.7 16.9 13 18 13a4 4 0 0 1 0 8" />`,
  logs: `<path d="M15 12h-5" /><path d="M15 8h-5" /><path d="M19 17V5a2 2 0 0 0-2-2H4" /><path d="M8 21h12a2 2 0 0 0 2-2v-1a1 1 0 0 0-1-1H11a1 1 0 0 0-1 1v1a2 2 0 1 1-4 0V5a2 2 0 1 0-4 0v2a1 1 0 0 0 1 1h3" />`,
  messages: `<path d="M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z" />`,
  logout: `<path d="m16 17 5-5-5-5" /><path d="M21 12H9" /><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />`,
} as const;

function icon(name: keyof typeof ICONS, cls = "w-5 h-5 shrink-0"): string {
  return `<svg class="${cls}" xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${ICONS[name]}</svg>`;
}

// --------------------------------------------------------------- layout

export const NAV_ITEMS = [
  { key: "overview", href: "/admin/meta", label: "Overview", icon: "overview" },
  { key: "page", href: "/admin/meta/page", label: "Connected Page", icon: "page" },
  { key: "webhooks", href: "/admin/meta/webhooks", label: "Webhooks", icon: "webhooks" },
  { key: "events", href: "/admin/meta/events", label: "Webhook Logs", icon: "logs" },
  { key: "messages", href: "/admin/meta/messages", label: "Messages", icon: "messages" },
] as const satisfies ReadonlyArray<{
  key: string;
  href: string;
  label: string;
  icon: keyof typeof ICONS;
}>;

export type NavKey = (typeof NAV_ITEMS)[number]["key"];

function sidebarLink(item: (typeof NAV_ITEMS)[number], active: string): string {
  const isActive = item.key === active;
  return `<a href="${item.href}" class="${isActive ? NAV_ACTIVE : NAV_LINK}"${isActive ? ' aria-current="page"' : ""}>${icon(item.icon)}<span>${esc(item.label)}</span></a>`;
}

function mobileLink(item: (typeof NAV_ITEMS)[number], active: string): string {
  const isActive = item.key === active;
  return `<a href="${item.href}" class="${isActive ? NAV_ACTIVE_SM : NAV_LINK_SM}"${isActive ? ' aria-current="page"' : ""}>${icon(item.icon, "w-4 h-4 shrink-0")}<span>${esc(item.label)}</span></a>`;
}

function layout(
  active: NavKey,
  content: string,
  opts?: { wide?: boolean; fill?: boolean },
): string {
  const nav = NAV_ITEMS.map((i) => sidebarLink(i, active)).join("");
  const mobileNav = NAV_ITEMS.map((i) => mobileLink(i, active)).join("");
  // App shell is locked to the viewport height: the document never scrolls;
  // the main area (and specific regions inside it) scroll internally.
  const mainClass = opts?.wide && opts?.fill
    ? "flex flex-col w-full flex-1 min-h-0 overflow-hidden px-4 py-6 sm:px-6"
    : opts?.wide
      ? "flex flex-col w-full flex-1 min-h-0 overflow-hidden px-4 py-6 sm:px-6"
      : opts?.fill
      ? "flex flex-col flex-1 min-h-0 overflow-y-auto lg:overflow-hidden mx-auto w-full max-w-5xl px-4 py-6 sm:px-6"
      : "mx-auto w-full max-w-5xl px-4 py-6 sm:px-6 flex-1 min-h-0 overflow-y-auto";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>VentPrime — Meta Admin Console</title><style>${ADMIN_CSS}</style></head>
<body class="${BODY}"><div class="flex h-dvh">
<aside class="hidden md:flex w-64 shrink-0 flex-col bg-white border-r border-gray-200 h-full overflow-y-auto">
<div class="px-5 py-5 border-b border-gray-100 shrink-0"><div class="text-lg font-bold text-emerald-900">VentPrime</div><div class="text-sm text-gray-500">Meta Admin Console</div></div>
<nav class="flex-1 px-3 py-4 space-y-1" aria-label="Admin">${nav}</nav>
<div class="px-3 py-4 border-t border-gray-100 shrink-0"><form method="post" action="/admin/meta/logout"><button class="${BTN_SECONDARY} w-full mt-0 inline-flex items-center justify-center gap-2" type="submit">${icon("logout", "w-4 h-4 shrink-0")}<span>Sign out</span></button></form></div>
</aside>
<div class="flex-1 min-w-0 flex flex-col h-full min-h-0">
<header class="md:hidden bg-white border-b border-gray-200 px-4 py-3 shrink-0">
<div class="font-bold text-emerald-900">VentPrime <span class="font-normal text-gray-500 text-sm">Meta Admin Console</span></div>
<nav class="flex flex-wrap gap-1 mt-2" aria-label="Admin">${mobileNav}</nav>
</header>
<main class="${mainClass}">${content}</main>
</div>
</div></body></html>`;
}

export function renderAdminLoginPage(error?: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>VentPrime — Meta Admin Console</title><style>${ADMIN_CSS}</style></head>
<body class="${BODY}"><div class="h-full overflow-y-auto"><div class="min-h-full flex items-center justify-center px-4 py-10"><div class="w-full max-w-md bg-white rounded-2xl shadow-lg p-6 sm:p-8">
<h1 class="${H1} mb-2">Meta Admin Console</h1>
<p class="text-gray-600 mb-4 leading-relaxed">VentPrime Page operator sign-in.</p>
${error ? `<div class="${ERR_BOX}">${esc(error)}</div>` : ""}
<form method="post" action="/admin/meta/login">
<label class="${LABEL}" for="password">Admin password</label>
<input class="${INPUT}" id="password" name="password" type="password" required autocomplete="current-password" />
<button class="${BTN} w-full" type="submit">Sign in</button>
</form>
</div></div></div></body></html>`;
}

// --------------------------------------------------------------- shared bits

function pageHeading(title: string, sub: string): string {
  return `<h1 class="${H1}">${esc(title)}</h1><p class="${SUB}">${sub}</p>`;
}

// --------------------------------------------------------------- Overview

export interface OverviewData {
  pages: ManagedPage[];
  accountsError: string | null;
  configuredPageId: string;
  subscribedFields: string[] | null;
  lastEventAt: string | null;
  staleRecipientCount: number;
  totalConversations: number;
}

export function renderOverviewPage(d: OverviewData): string {
  const selected =
    d.pages.find((p) => p.id === d.configuredPageId) ?? d.pages[0] ?? null;
  const fieldsText = d.subscribedFields?.length
    ? d.subscribedFields.join(", ")
    : "(could not be read)";
  const content = `
${pageHeading("Overview", `VentPrime’s Page, webhook subscription, recent activity and conversations — at a glance. Access is held by a Meta <strong>system user</strong> token (server-to-server app), so there is no public “Login with Facebook” in the product; the Page owner operates it here.`)}
${d.accountsError ? `<div class="${ERR_BOX}">${esc(d.accountsError)}</div>` : ""}
<div class="grid gap-4 sm:grid-cols-2">
<div class="${CARD} mb-0">
<div class="${STAT_LABEL}">Connected Page</div>
<div class="${STAT_VALUE}">${esc(selected?.name || "—")}</div>
<p class="${HINT} mt-1">Page ID <span class="${MONO}">${esc(selected?.id || "—")}</span></p>
<p class="mt-2"><a class="${CARD_LINK}" href="/admin/meta/page">View Connected Page →</a></p>
</div>
<div class="${CARD} mb-0">
<div class="${STAT_LABEL}">Webhook subscription</div>
<div class="${STAT_VALUE}">Subscribed to:</div>
<p class="${MONO} mt-1">${esc(fieldsText)}</p>
<p class="mt-2"><a class="${CARD_LINK}" href="/admin/meta/webhooks">Manage webhooks →</a></p>
</div>
<div class="${CARD} mb-0">
<div class="${STAT_LABEL}">Last webhook event</div>
<div class="${STAT_VALUE}">${d.lastEventAt ? esc(formatAge(d.lastEventAt)) : "—"}</div>
<p class="${HINT} mt-1">${d.lastEventAt ? esc(d.lastEventAt) : "No events recorded yet."}</p>
<p class="mt-2"><a class="${CARD_LINK}" href="/admin/meta/events">Open Webhook Logs →</a></p>
</div>
<div class="${CARD} mb-0">
<div class="${STAT_LABEL}">Conversations</div>
<div class="${STAT_VALUE}">${d.totalConversations} recent</div>
<p class="mt-1 text-sm ${d.staleRecipientCount > 0 ? "text-red-700 font-semibold" : "text-emerald-700"}">${d.staleRecipientCount > 0 ? `${d.staleRecipientCount} outside the 24h reply window` : "All within the 24h reply window"}</p>
<p class="mt-2"><a class="${CARD_LINK}" href="/admin/meta/messages">Open Messages →</a></p>
</div>
</div>`;
  return layout("overview", content);
}

// --------------------------------------------------------------- Connected Page

export interface ConnectedPageData {
  pages: ManagedPage[];
  accountsError: string | null;
  configuredPageId: string;
}

export function renderConnectedPagePage(d: ConnectedPageData): string {
  const pageRows = d.pages.length
    ? d.pages
        .map(
          (p) => `<tr>
            <td class="${TD}"><strong>${esc(p.name || "(unnamed)")}</strong></td>
            <td class="${TD} ${MONO}">${esc(p.id)}</td>
            <td class="${TD}">${p.id === d.configuredPageId ? `<span class="${BADGE}">Selected Page</span>` : ""}</td>
            <td class="${TD_HINT}">${esc(p.tasks.join(", ") || "—")}</td>
          </tr>`,
        )
        .join("")
    : `<tr><td colspan="4" class="${TD_HINT}">No Pages returned.</td></tr>`;

  const content = `
${pageHeading("Connected Page", `The Facebook Page this assistant operates. Customer conversations arrive at the webhook and are answered by the app automatically.`)}
<div class="${CARD}">
<h2 class="${H2}">Page managed by the system user</h2>
<p class="${PERM}">Permission: <span class="${MONO}">pages_show_list</span> — Pages managed by the system user, listed via <span class="${MONO}">GET /me/accounts</span>. Exactly one Page is selected for this app.</p>
${d.accountsError ? `<div class="${ERR_BOX}">${esc(d.accountsError)}</div>` : ""}
<div class="overflow-x-auto"><table class="${TABLE}"><tr><th class="${TH}">Page</th><th class="${TH}">Page ID</th><th class="${TH}">Selection</th><th class="${TH}">System-user tasks</th></tr>${pageRows}</table></div>
<p class="${HINT} mt-3">Access was granted by assigning this Page to the app’s system user in Meta Business Settings. The app never asks customers for credentials, and there is no public Facebook login in the product.</p>
</div>`;
  return layout("page", content);
}

// --------------------------------------------------------------- Webhooks

export interface WebhooksData {
  pageName: string;
  pageId: string;
  subscribedFields: string[] | null;
  subscribeResult: SubscribeResult | null;
}

export function renderWebhooksPage(d: WebhooksData): string {
  const fieldsText = d.subscribedFields?.length
    ? d.subscribedFields.join(", ")
    : "(could not be read)";
  const subscribeBanner = d.subscribeResult
    ? `<div class="${d.subscribeResult.ok ? OK_BOX : ERR_BOX}">${esc(d.subscribeResult.detail)} Fields: <span class="${MONO}">${esc(d.subscribeResult.fields.join(", "))}</span></div>`
    : "";

  const content = `
${pageHeading("Webhooks", `Subscribing the Page tells Meta which events to deliver to this app: Messenger <span class="${MONO}">messages</span> and Page <span class="${MONO}">feed</span> comments.`)}
<div class="${CARD}">
<h2 class="${H2}">Subscription for ${esc(d.pageName || "the selected Page")}</h2>
<p class="${PERM}">Permission: <span class="${MONO}">pages_manage_metadata</span> — subscribes the selected Page to this app’s webhook events via <span class="${MONO}">POST /{page}/subscribed_apps</span>.</p>
${subscribeBanner}
<p class="mb-1">Page ID: <span class="${MONO}">${esc(d.pageId || "(not configured)")}</span></p>
<p class="mb-1">Currently subscribed fields: <span class="${MONO}">${esc(fieldsText)}</span></p>
<p class="mb-1">Webhook callback (configured in the Meta app dashboard): <span class="${MONO}">/webhook/meta</span></p>
<form method="post" action="/admin/meta/subscribe">
<button class="${BTN}" type="submit">Subscribe Page to webhooks</button>
</form>
<p class="${HINT} mt-2">Subscribing is idempotent — running it again returns success and keeps the same fields. Events for this Page then arrive in <a class="${CARD_LINK}" href="/admin/meta/events">Webhook Logs</a>.</p>
</div>`;
  return layout("webhooks", content);
}

// --------------------------------------------------------------- Webhook Logs

export interface EventsData {
  rows: WebhookLogRow[];
  page: number;
  perPage: number;
  total: number;
  totalPages: number;
  pageId: string;
}

/** Page numbers to render, with "…" filling gaps (max ~7 slots). */
export function paginationWindow(
  page: number,
  totalPages: number,
): Array<number | "…"> {
  const total = Math.max(1, totalPages);
  if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1);
  const wanted = [1, total, page - 1, page, page + 1]
    .filter((n) => n >= 1 && n <= total)
    .sort((a, b) => a - b);
  const unique = [...new Set(wanted)];
  const out: Array<number | "…"> = [];
  unique.forEach((n, i) => {
    if (i > 0 && n - unique[i - 1] > 1) out.push("…");
    out.push(n);
  });
  return out;
}

export function renderEventsPage(d: EventsData): string {
  const start = d.rows.length ? (d.page - 1) * d.perPage + 1 : 0;
  const end = start + d.rows.length - 1;

  const rows = d.rows.length
    ? d.rows
        .map((r) => {
          const channelBadge =
            r.channel === "Messenger"
              ? `<span class="${BADGE}">Messenger</span>`
              : `<span class="${BADGE_GRAY}">Page feed</span>`;
          const eventBadge =
            r.event === "message"
              ? `<span class="inline-block rounded-full px-2.5 py-0.5 text-xs font-semibold bg-blue-50 text-blue-800">message</span>`
              : `<span class="inline-block rounded-full px-2.5 py-0.5 text-xs font-semibold bg-amber-50 text-amber-800">comment</span>`;
          return `<tr>
            <td class="${TD_HINT}"><div>${esc(r.when)}</div><div class="text-gray-400">${esc(formatAge(r.when))}</div></td>
            <td class="${TD}"><div>${channelBadge}</div><div class="mt-1">${eventBadge}</div></td>
            <td class="${TD} font-medium"><div class="break-words">${esc(r.from)}</div></td>
            <td class="${TD}"><div class="${MONO} text-gray-600 break-all">${esc(r.reference)}</div></td>
            <td class="${TD}"><div class="break-words whitespace-pre-wrap">${esc(r.text)}</div></td>
          </tr>`;
        })
        .join("")
    : `<tr><td colspan="5" class="${TD_HINT}">No incoming webhook events recorded yet.</td></tr>`;

  const pageLinks = paginationWindow(d.page, d.totalPages)
    .map((p) =>
      p === "…"
        ? `<span class="px-1 text-gray-400">…</span>`
        : p === d.page
          ? `<span class="${PAGE_ACTIVE}" aria-current="page">${p}</span>`
          : `<a class="${PAGE_LINK}" href="/admin/meta/events?page=${p}">${p}</a>`,
    )
    .join("");

  const content = `
${pageHeading("Webhook Logs", `Incoming webhook events delivered by Meta to this app for Page <span class="${MONO}">${esc(d.pageId || "(not configured)")}</span> — Messenger messages and Page feed comments (newest first). Outbound replies sent by the app are not webhooks and are shown in Messages. Click Refresh to load new events.`)}
<div class="${LOG_CARD}">
<div class="flex flex-wrap items-center justify-between gap-2 mb-3 shrink-0">
<h2 class="${H2} mb-0">Incoming webhook events</h2>
<a class="${BTN_SMALL}" href="/admin/meta/events?page=${d.page}">Refresh</a>
</div>
<div id="log-scroll" class="flex-1 min-h-0 overflow-auto"><table class="${TABLE} table-fixed"><colgroup><col class="w-44"/><col class="w-36"/><col class="w-44"/><col class="w-56"/><col/></colgroup><thead><tr><th class="${TH} sticky top-0 bg-white">Received</th><th class="${TH} sticky top-0 bg-white">Channel / Event</th><th class="${TH} sticky top-0 bg-white">From</th><th class="${TH} sticky top-0 bg-white">Reference</th><th class="${TH} sticky top-0 bg-white">Payload</th></tr></thead><tbody>${rows}</tbody></table></div>
<div class="flex flex-wrap items-center justify-between gap-3 mt-4 shrink-0">
<p class="${HINT}">Rows ${d.rows.length ? `${start}–${end}` : "0"} of ${d.total} · Page ${d.page} of ${d.totalPages}</p>
<nav class="flex flex-wrap items-center gap-1.5" aria-label="Log pages">
${d.page > 1 ? `<a class="${BTN_SMALL}" href="/admin/meta/events?page=${d.page - 1}">← Prev</a>` : ""}
${pageLinks}
${d.page < d.totalPages ? `<a class="${BTN_SMALL}" href="/admin/meta/events?page=${d.page + 1}">Next →</a>` : ""}
</nav>
</div>
</div>`;
  return layout("events", content, { wide: true, fill: true });
}

// --------------------------------------------------------------- Messages

export interface MessagesData {
  recipients: RecentRecipient[];
  selectedPsid: string | null;
  thread: ConversationMessage[];
  sendResult: { ok: boolean; detail: string } | null;
  initialText: string;
}

export function renderMessagesPage(d: MessagesData): string {
  const selected =
    d.recipients.find((r) => r.psid === d.selectedPsid) ?? d.recipients[0] ?? null;

  const conversationLinks = d.recipients.length
    ? d.recipients
        .map((r) => {
          const isActive = selected !== null && r.psid === selected.psid;
          return `<a href="/admin/meta/messages?psid=${esc(r.psid)}" class="${isActive ? CONV_ACTIVE : CONV_LINK}"><span class="font-semibold">${esc(r.name || maskPsid(r.psid))}</span><br/><span class="text-[13px] ${r.outsideWindow ? "text-red-700 font-semibold" : "text-gray-500"}">${esc(
            r.outsideWindow
              ? `⚠️ outside 24h window — last message ${r.lastUserMessageAt ? formatAge(r.lastUserMessageAt) : "none recorded"}`
              : `last message ${r.lastUserMessageAt ? formatAge(r.lastUserMessageAt) : "—"}`,
          )}</span></a>`;
        })
        .join("")
    : `<p class="${HINT} px-3 py-2">No recent conversations yet. Ask a customer to message the Page first.</p>`;

  const threadRows = d.thread.length
    ? d.thread
        .map((m) => {
          const isUser = m.role === "user";
          return `<div${m.id ? ` data-message-id="${m.id}"` : ""} class="${isUser ? BUBBLE_IN : BUBBLE_OUT}"><div class="whitespace-pre-wrap break-words">${esc(m.text)}</div><div class="${isUser ? BUBBLE_TIME_IN : BUBBLE_TIME_OUT}">${isUser ? "Customer" : "Page"} · ${esc(m.when)}</div></div>`;
        })
        .join("")
    : `<p class="${HINT}">No messages recorded for this conversation yet.</p>`;

  // Outside the 24h RESPONSE window the composer is disabled (and the
  // server re-checks before calling Meta — see the send-test route).
  const composerDisabled = !selected || selected.outsideWindow;
  const disabledAttr = composerDisabled ? "disabled" : "";
  const lastMsgAge = selected?.lastUserMessageAt
    ? formatAge(selected.lastUserMessageAt)
    : "none recorded";
  const windowStatus = !selected
    ? ""
    : selected.outsideWindow
      ? `<p id="window-status" class="text-sm font-semibold text-red-700 mb-3">⚠️ Outside the 24h reply window — last customer message ${esc(lastMsgAge)}. Sending is disabled until the customer messages the Page again.</p>`
      : `<p id="window-status" class="text-sm font-semibold text-emerald-700 mb-3">✓ Within the 24h reply window — last customer message ${esc(lastMsgAge)}.</p>`;
  const composerPlaceholder = composerDisabled
    ? "You can only reply within 24 hours of the customer's last message. Ask the customer to send a new message to the Page first."
    : "Type your reply to the customer…";

  const sendBanner = d.sendResult
    ? `<div class="${d.sendResult.ok ? OK_BOX : ERR_BOX}">${esc(d.sendResult.detail)}</div>`
    : "";

  // Progressive enhancement (Messages page only): scroll the thread to the
  // newest message on open, append the operator's bubble optimistically on
  // submit, and poll the DB-only endpoint every 5s (visible tab only, and
  // never while a send is in flight) so incoming customer messages and AI
  // replies appear without a reload. Without JS the plain form POST works.
  const chatScript = `<script>(function(){
var thread=document.getElementById('thread-scroll');
function scrollBottom(){if(thread){thread.scrollTop=thread.scrollHeight;}}
scrollBottom();
var form=document.getElementById('send-form');
if(!form||!thread)return;
var textarea=document.getElementById('text');
var sendBtn=document.getElementById('send-btn');
var sending=false;
var lastId=0;
thread.querySelectorAll('[data-message-id]').forEach(function(el){var v=parseInt(el.getAttribute('data-message-id'),10);if(!isNaN(v)&&v>lastId)lastId=v;});
function fmtAge(iso){var diff=Date.now()-Date.parse(iso);if(isNaN(diff)||diff<0)return iso;var mins=Math.floor(diff/60000);if(mins<1)return 'just now';if(mins<60)return mins+(mins===1?' minute ago':' minutes ago');var h=Math.floor(mins/60);if(h<24)return h+(h===1?' hour ago':' hours ago');var d=Math.floor(h/24);return d+(d===1?' day ago':' days ago');}
function appendBubble(isUser,text,whenText,messageId){
  var bubble=document.createElement('div');
  bubble.className=isUser?"${BUBBLE_IN}":"${BUBBLE_OUT}";
  if(messageId){bubble.setAttribute('data-message-id',String(messageId));}
  var body=document.createElement('div');
  body.className='whitespace-pre-wrap break-words';
  body.textContent=text;
  var meta=document.createElement('div');
  meta.className=isUser?"${BUBBLE_TIME_IN}":"${BUBBLE_TIME_OUT}";
  meta.textContent=whenText;
  bubble.appendChild(body);bubble.appendChild(meta);
  thread.appendChild(bubble);
  return bubble;
}
function applyWindowState(data){
  var outside=!!data.outsideWindow;
  textarea.disabled=outside;
  sendBtn.disabled=outside;
  textarea.placeholder=outside?"You can only reply within 24 hours of the customer's last message. Ask the customer to send a new message to the Page first.":'Type your reply to the customer…';
  var status=document.getElementById('window-status');
  if(status){
    var age=data.lastUserMessageAt?fmtAge(data.lastUserMessageAt):'none recorded';
    if(outside){status.className='text-sm font-semibold text-red-700 mb-3';status.textContent='⚠️ Outside the 24h reply window — last customer message '+age+'. Sending is disabled until the customer messages the Page again.';}
    else{status.className='text-sm font-semibold text-emerald-700 mb-3';status.textContent='✓ Within the 24h reply window — last customer message '+age+'.';}
  }
}
var polling=false;
function poll(){
  if(polling||sending||document.hidden)return;
  var psidInput=form.querySelector('input[name="psid"]');
  var psid=psidInput?psidInput.value:'';
  if(!psid)return;
  polling=true;
  fetch('/admin/meta/messages/poll?psid='+encodeURIComponent(psid)+'&afterId='+lastId,{credentials:'same-origin',headers:{Accept:'application/json'}})
    .then(function(resp){if(!resp.ok)throw new Error('poll failed');return resp.json();})
    .then(function(data){
      polling=false;
      var msgs=data.messages||[];
      if(msgs.length){
        var nearBottom=(thread.scrollHeight-thread.scrollTop-thread.clientHeight)<80;
        var hasCustomer=false;
        msgs.forEach(function(m){
          if(m.id&&m.id>lastId)lastId=m.id;
          if(m.role==='user')hasCustomer=true;
          appendBubble(m.role==='user',m.text,(m.role==='user'?'Customer':'Page')+' · '+m.when,m.id);
        });
        if(nearBottom||hasCustomer)scrollBottom();
      }
      applyWindowState(data);
    })
    .catch(function(){polling=false;});
}
setInterval(poll,5000);
document.addEventListener('visibilitychange',function(){if(!document.hidden)poll();});
form.addEventListener('submit',function(ev){
  var value=(textarea.value||'').trim();
  if(!value)return;
  ev.preventDefault();
  var fd=new FormData(form);
  sending=true;
  var bubble=appendBubble(false,value,'Sending…',null);
  scrollBottom();
  var originalBtnText=sendBtn.textContent;
  textarea.value='';
  textarea.disabled=true;
  sendBtn.disabled=true;
  sendBtn.textContent='Sending…';
  function rollback(message){
    sending=false;
    bubble.remove();
    textarea.disabled=false;
    textarea.value=value;
    sendBtn.disabled=false;
    sendBtn.textContent=originalBtnText;
    var err=document.createElement('div');
    err.className="${ERR_BOX}";
    err.textContent=message;
    form.parentNode.insertBefore(err,form);
    scrollBottom();
  }
  fetch(form.action,{method:'POST',body:fd,credentials:'same-origin'})
    .then(function(resp){return resp.text();})
    .then(function(html){document.open();document.write(html);document.close();})
    .catch(function(){rollback('Send failed: network error. Your message was not sent — check your connection and try again.');});
});
})();</script>`;

  const content = `
${pageHeading("Messages", `Conversations with customers who messaged the connected Page, and sending through the Messenger Send API as that Page.`)}
<div class="flex flex-col gap-4 lg:grid lg:grid-cols-[320px_1fr] lg:flex-1 lg:min-h-0">
<div class="${MSG_CARD}">
<h2 class="${H2}">Conversations</h2>
<div class="space-y-1 mt-2 lg:flex-1 lg:min-h-0 lg:overflow-y-auto">${conversationLinks}</div>
</div>
<div class="${MSG_CARD}">
<h2 class="${H2}">${esc(selected ? `${selected.name || maskPsid(selected.psid)}` : "Conversation")}</h2>
<p class="${PERM}">Permission: <span class="${MONO}">pages_messaging</span> — sends through the Messenger Send API (<span class="${MONO}">POST /me/messages</span>) as the connected Page.</p>
${windowStatus}
<div id="thread-scroll" class="flex flex-col gap-3 mb-4 lg:flex-1 lg:min-h-0 lg:overflow-y-auto">${threadRows}</div>
<div class="shrink-0 border-t border-gray-100 pt-2">
${sendBanner}
<form id="send-form" method="post" action="/admin/meta/send-test">
<input type="hidden" name="psid" value="${esc(selected?.psid ?? "")}" />
<label class="${LABEL}" for="text">Message</label>
<div class="flex gap-2 items-end">
<textarea class="${INPUT} resize-none flex-1 disabled:bg-gray-50 disabled:text-gray-400" id="text" name="text" rows="4" maxlength="2000" placeholder="${esc(composerPlaceholder)}" ${disabledAttr}>${esc(d.initialText)}</textarea>
<button id="send-btn" class="${BTN_COMPOSER}" type="submit" ${disabledAttr}>Send</button>
</div>
</form>
<p class="${HINT} mt-2">The recipient must have messaged the Page within the last 24 hours (Messenger RESPONSE window). The delivered message appears in that customer’s Messenger thread.</p>
</div>
</div>
</div>
${chatScript}`;
  return layout("messages", content, { wide: true, fill: true });
}
