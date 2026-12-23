// Module: Meta admin console — the operator-facing surface of the
// (server-to-server, system-user) Meta app. Used to demonstrate, for App
// Review and for day-to-day operation:
//   1. pages_show_list      — GET /me/accounts (system user) lists the Page
//   2. pages_manage_metadata — POST /{page}/subscribed_apps + webhook events
//   3. pages_messaging      — Send API test send (sendTextMessage)
//
// Auth: dedicated META_ADMIN_SECRET (password form -> HMAC cookie). The
// console is disabled (503) when the secret is not configured. Access tokens
// are used server-side only and are never rendered.

import crypto from "node:crypto";
import { db } from "../db.js";
import { sendTextMessage, maskPsid } from "./messengerSend.js";
import { appendMessage, messengerSessionKey } from "./sessions.js";
import { errInfo } from "./utils.js";

export const ADMIN_COOKIE = "vp_admin";

// Admin sessions last 24 hours (rolling, from login). The cookie carries
// its own expiry: "<exp>.<hmac>" — the server rejects it after exp even
// though the signature remains mathematically valid.
export const ADMIN_SESSION_TTL_SEC = 24 * 60 * 60;

// Fields this app actually consumes: Messenger messages/postbacks
// (src/lib/metaWebhook.ts) and Page feed comments (src/lib/metaPageComments.ts).
export const SUBSCRIBED_FIELDS = "messages,feed,messaging_postbacks";

// ---------------------------------------------------------------- auth

function getAdminSecret(): string {
  return process.env.META_ADMIN_SECRET || "";
}

export function isAdminConfigured(): boolean {
  return getAdminSecret().length >= 8;
}

function b64url(input: Buffer): string {
  return input
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

function cookieSignature(expiresAtSec: string): string {
  const secret = getAdminSecret();
  return b64url(
    crypto
      .createHmac("sha256", secret)
      .update(`ventprime-admin-v1.${expiresAtSec}`)
      .digest(),
  );
}

function sessionCookieValue(expiresAtSec: number): string {
  return `${expiresAtSec}.${cookieSignature(String(expiresAtSec))}`;
}

export function checkAdminPassword(password: string): boolean {
  const secret = getAdminSecret();
  if (!secret || !password) return false;
  const a = Buffer.from(password);
  const b = Buffer.from(secret);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function isAdminAuthed(cookieHeader: string | undefined): boolean {
  if (!isAdminConfigured() || !cookieHeader) return false;
  const raw = cookieHeader
    .split(";")
    .map((p) => p.trim())
    .find((p) => p.startsWith(`${ADMIN_COOKIE}=`));
  if (!raw) return false;
  const value = raw.slice(ADMIN_COOKIE.length + 1);
  const dot = value.indexOf(".");
  if (dot <= 0) return false;
  const expStr = value.slice(0, dot);
  const sig = value.slice(dot + 1);
  if (!/^[0-9]+$/.test(expStr)) return false;
  // Expired sessions are rejected even with a valid signature.
  if (Number(expStr) <= Math.floor(Date.now() / 1000)) return false;
  const expected = cookieSignature(expStr);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function adminCookieHeader(isHttps: boolean): string {
  const expiresAtSec =
    Math.floor(Date.now() / 1000) + ADMIN_SESSION_TTL_SEC;
  const parts = [
    `${ADMIN_COOKIE}=${sessionCookieValue(expiresAtSec)}`,
    "HttpOnly",
    "Path=/admin",
    "SameSite=Lax",
    `Max-Age=${ADMIN_SESSION_TTL_SEC}`,
  ];
  if (isHttps) parts.push("Secure");
  return parts.join("; ");
}

export function clearAdminCookieHeader(): string {
  return `${ADMIN_COOKIE}=; HttpOnly; Path=/admin; SameSite=Lax; Max-Age=0`;
}

// ---------------------------------------------------------------- Meta Graph

function getGraphVersion(): string {
  return process.env.META_GRAPH_API_VERSION || "v27.0";
}

// Listing Pages must use the system user token: /me/accounts is scoped to
// the token owner, and the system user owns/manages the VentPrime Page.
function getSystemUserToken(): string {
  return process.env.VENTPRIME_SYSTEM_USER_TOKEN || "";
}

function getConfiguredPageId(): string {
  return process.env.META_PAGE_ID || "";
}

export interface ManagedPage {
  id: string;
  name: string;
  tasks: string[];
  hasAccessToken: boolean;
}

interface AccountsResult {
  pages: ManagedPage[];
  // Page access tokens keyed by Page ID — server-side only, never rendered.
  pageTokens: Map<string, string>;
  error: string | null;
}

async function graphFetch(
  method: string,
  path: string,
  token: string,
  body?: Record<string, string>,
): Promise<{ status: number; json: any }> {
  const res = await fetch(
    `https://graph.facebook.com/${getGraphVersion()}${path}`,
    {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
      },
      ...(body ? { body: new URLSearchParams(body).toString() } : {}),
    },
  );
  const json = (await res.json().catch(() => ({}))) as any;
  return { status: res.status, json };
}

function graphErrorText(json: any): string {
  const err = json?.error;
  if (err && typeof err === "object") {
    return `${err.message ?? "Graph error"} (code ${err.code ?? "?"}, type ${err.type ?? "?"})`;
  }
  return "Unexpected Graph response";
}

// /me/accounts counts against the app-level Graph quota, and every admin
// page view used to fetch it (twice, on some pages). Cache successful
// responses briefly per isolate; errors are never cached.
const ACCOUNTS_CACHE_MS = 60_000;
let accountsCache: {
  token: string;
  at: number;
  result: AccountsResult;
} | null = null;

/** pages_show_list: list Pages for the system user via GET /me/accounts. */
export async function listManagedPages(): Promise<AccountsResult> {
  const token = getSystemUserToken();
  if (
    token &&
    accountsCache &&
    accountsCache.token === token &&
    Date.now() - accountsCache.at < ACCOUNTS_CACHE_MS
  ) {
    return accountsCache.result;
  }
  if (!token) {
    return {
      pages: [],
      pageTokens: new Map(),
      error:
        "VENTPRIME_SYSTEM_USER_TOKEN is not set — cannot list managed Pages.",
    };
  }
  try {
    const { status, json } = await graphFetch(
      "GET",
      `/me/accounts?fields=name,id,access_token,tasks&limit=25`,
      token,
    );
    if (status !== 200 || json?.error) {
      return { pages: [], pageTokens: new Map(), error: graphErrorText(json) };
    }
    const pages: ManagedPage[] = [];
    const pageTokens = new Map<string, string>();
    for (const row of json?.data ?? []) {
      if (!row?.id) continue;
      pages.push({
        id: String(row.id),
        name: String(row.name ?? ""),
        tasks: Array.isArray(row.tasks) ? row.tasks.map(String) : [],
        hasAccessToken: Boolean(row.access_token),
      });
      if (row.access_token) pageTokens.set(String(row.id), String(row.access_token));
    }
    const result: AccountsResult = { pages, pageTokens, error: null };
    accountsCache = { token, at: Date.now(), result };
    return result;
  } catch (e) {
    return {
      pages: [],
      pageTokens: new Map(),
      error: `GET /me/accounts failed: ${errInfo(e).error ?? e}`,
    };
  }
}

/** Page access token for subscribe calls: from /me/accounts, else env token. */
function resolvePageToken(
  pageId: string,
  pageTokens: Map<string, string>,
): string {
  const fromAccounts = pageTokens.get(pageId);
  if (fromAccounts) return fromAccounts;
  // Fall back to the configured Page token only when it belongs to this Page.
  if (getConfiguredPageId() === pageId) {
    return process.env.META_PAGE_ACCESS_TOKEN || "";
  }
  return "";
}

export interface SubscribeResult {
  ok: boolean;
  status: number;
  detail: string;
  fields: string[];
}

/** pages_manage_metadata: subscribe the Page to this app's webhook fields. */
export async function subscribePageToWebhooks(): Promise<SubscribeResult> {
  const pageId = getConfiguredPageId();
  if (!pageId) {
    return { ok: false, status: 0, detail: "META_PAGE_ID is not set.", fields: [] };
  }
  const accounts = await listManagedPages();
  const pageToken = resolvePageToken(pageId, accounts.pageTokens);
  if (!pageToken) {
    return {
      ok: false,
      status: 0,
      detail:
        "No Page access token available for this Page (checked /me/accounts and META_PAGE_ACCESS_TOKEN).",
      fields: [],
    };
  }
  try {
    const { status, json } = await graphFetch(
      "POST",
      `/${encodeURIComponent(pageId)}/subscribed_apps`,
      pageToken,
      { subscribed_fields: SUBSCRIBED_FIELDS },
    );
    if (status !== 200 || json?.error) {
      return {
        ok: false,
        status,
        detail: graphErrorText(json),
        fields: SUBSCRIBED_FIELDS.split(","),
      };
    }
    return {
      ok: true,
      status,
      detail: `Meta accepted the subscription (success=${String(json?.success)}).`,
      fields: SUBSCRIBED_FIELDS.split(","),
    };
  } catch (e) {
    return {
      ok: false,
      status: 0,
      detail: `POST /subscribed_apps failed: ${errInfo(e).error ?? e}`,
      fields: SUBSCRIBED_FIELDS.split(","),
    };
  }
}

/**
 * Current webhook fields the Page is subscribed with (for display).
 * Pass pageTokens from an already-fetched listManagedPages() result to
 * avoid a second /me/accounts call in the same request.
 */
export async function getSubscribedFields(
  knownPageTokens?: Map<string, string>,
): Promise<string[] | null> {
  const pageId = getConfiguredPageId();
  if (!pageId) return null;
  const pageTokens =
    knownPageTokens ?? (await listManagedPages()).pageTokens;
  const pageToken = resolvePageToken(pageId, pageTokens);
  if (!pageToken) return null;
  try {
    const { status, json } = await graphFetch(
      "GET",
      `/${encodeURIComponent(pageId)}/subscribed_apps`,
      pageToken,
    );
    if (status !== 200) return null;
    const fields = json?.data?.[0]?.subscribed_fields;
    return Array.isArray(fields) ? fields.map(String) : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- DB panels

export interface RecentRecipient {
  psid: string;
  name: string;
  updatedAt: string;
  // Latest inbound (role='user') message time — drives the 24h RESPONSE
  // window check. Null when the customer has never sent a message we stored.
  lastUserMessageAt: string | null;
  // True when a RESPONSE send would be rejected by Meta right now.
  outsideWindow: boolean;
}

// Inbound webhook event (customer/user message only; no assistant rows).
// isComment distinguishes Page feed comment webhooks from Messenger messages.
export interface RecentEvent {
  when: string;
  who: string;
  psid: string;
  text: string;
  isComment: boolean;
}

function psidFromSessionKey(sessionKey: string): string {
  return sessionKey.startsWith("messenger:")
    ? sessionKey.slice("messenger:".length)
    : sessionKey;
}

export async function loadRecentRecipients(limit = 10): Promise<RecentRecipient[]> {
  try {
    const rows = await db
      .selectFrom("chat_sessions")
      .select(["id", "session_key", "customer_name", "updated_at"])
      .orderBy("updated_at", "desc")
      .limit(limit)
      .execute();
    const candidates = rows
      .map((r) => ({ ...r, psid: psidFromSessionKey(r.session_key) }))
      .filter((r) => /^[0-9]+$/.test(r.psid));
    return await Promise.all(
      candidates.map(async (r) => {
        let lastUserMessageAt: string | null = null;
        try {
          const m = await db
            .selectFrom("chat_messages")
            .select("created_at")
            .where("session_id", "=", r.id)
            .where("role", "=", "user")
            .orderBy("id", "desc")
            .limit(1)
            .executeTakeFirst();
          lastUserMessageAt = m?.created_at ?? null;
        } catch {
          lastUserMessageAt = null;
        }
        const lastTs = lastUserMessageAt ? Date.parse(lastUserMessageAt) : NaN;
        return {
          psid: r.psid,
          name: r.customer_name ?? "",
          updatedAt: r.updated_at,
          lastUserMessageAt,
          outsideWindow:
            Number.isNaN(lastTs) || Date.now() - lastTs > 24 * 60 * 60 * 1000,
        };
      }),
    );
  } catch (e) {
    console.warn("[MetaAdmin] recent recipients failed", errInfo(e));
    return [];
  }
}

export async function loadRecentEvents(
  limit = 15,
  offset = 0,
): Promise<RecentEvent[]> {
  try {
    const rows = await db
      .selectFrom("chat_messages as m")
      .innerJoin("chat_sessions as s", "s.id", "m.session_id")
      .select([
        "m.created_at as created_at",
        "m.content as content",
        "m.is_comment as is_comment",
        "s.customer_name as customer_name",
        "s.session_key as session_key",
      ])
      .where("m.role", "=", "user")
      .orderBy("m.id", "desc")
      .limit(limit)
      .offset(offset)
      .execute();
    return rows.map((r) => {
      const psid = psidFromSessionKey(r.session_key);
      return {
        when: r.created_at,
        who: r.customer_name || maskPsid(psid),
        psid,
        text: r.content,
        isComment: Number((r as any).is_comment) === 1,
      };
    });
  } catch (e) {
    // Backward compat: DB not migrated yet (is_comment column missing).
    try {
      const rows = await db
        .selectFrom("chat_messages as m")
        .innerJoin("chat_sessions as s", "s.id", "m.session_id")
        .select([
          "m.created_at as created_at",
          "m.content as content",
          "s.customer_name as customer_name",
          "s.session_key as session_key",
        ])
        .where("m.role", "=", "user")
        .orderBy("m.id", "desc")
        .limit(limit)
        .offset(offset)
        .execute();
      return rows.map((r) => {
        const psid = psidFromSessionKey(r.session_key);
        return {
          when: r.created_at,
          who: r.customer_name || maskPsid(psid),
          psid,
          text: r.content,
          isComment: false,
        };
      });
    } catch (e2) {
      console.warn("[MetaAdmin] recent events failed", errInfo(e2));
      return [];
    }
  }
}


export interface WebhookLogRow {
  when: string;
  channel: "Messenger" | "Page feed";
  event: "message" | "comment";
  from: string;
  /** Reference ID (masked PSID / comment+post). */
  reference: string;
  text: string;
}

export interface WebhookLogPage {
  rows: WebhookLogRow[];
  total: number;
  page: number;
  perPage: number;
  totalPages: number;
}

/**
 * One merged, newest-first log of INCOMING webhook events (Messenger messages
 * and Page feed comments). Source of truth is chat_messages role='user';
 * is_comment distinguishes Page comment webhooks from Messenger messages.
 * Outbound assistant/admin replies are intentionally excluded.
 */
export async function loadWebhookLogPage(
  page = 1,
  perPage = 20,
): Promise<WebhookLogPage> {
  const safePerPage = Math.min(100, Math.max(1, Math.floor(perPage) || 20));
  const safePage = Math.max(1, Math.floor(page) || 1);
  try {
    const totalRow = await db
      .selectFrom("chat_messages")
      .select((eb) => eb.fn.countAll().as("c"))
      .where("role", "=", "user")
      .executeTakeFirst();
    const total = Number(totalRow?.c ?? 0);
    const totalPages = Math.max(1, Math.ceil(total / safePerPage));
    const effectivePage = Math.min(safePage, totalPages);
    const offset = (effectivePage - 1) * safePerPage;

    const events = await loadRecentEvents(safePerPage, offset);
    const rows: WebhookLogRow[] = events.map((e) => ({
      when: e.when,
      channel: e.isComment ? "Page feed" : "Messenger",
      event: e.isComment ? "comment" : "message",
      from: e.who,
      reference: maskPsid(e.psid),
      text: e.text,
    }));

    return {
      rows,
      total,
      page: effectivePage,
      perPage: safePerPage,
      totalPages,
    };
  } catch (e) {
    console.warn("[MetaAdmin] webhook log page failed", errInfo(e));
    return { rows: [], total: 0, page: 1, perPage: safePerPage, totalPages: 1 };
  }
}

export interface ConversationMessage {
  id?: number;
  role: string;
  text: string;
  when: string;
}

/** Latest `limit` messages of one conversation, oldest first for display. */
export async function loadConversation(
  psid: string,
  limit = 100,
): Promise<ConversationMessage[]> {
  if (!/^[0-9]+$/.test(psid)) return [];
  try {
    const session = await db
      .selectFrom("chat_sessions")
      .select("id")
      .where("session_key", "=", `messenger:${psid}`)
      .executeTakeFirst();
    if (!session) return [];
    const rows = await db
      .selectFrom("chat_messages")
      .select(["id", "role", "content", "created_at"])
      .where("session_id", "=", session.id)
      .orderBy("id", "desc")
      .limit(limit)
      .execute();
    return rows.reverse().map((r) => ({
      id: r.id,
      role: r.role,
      text: r.content,
      when: r.created_at,
    }));
  } catch (e) {
    console.warn("[MetaAdmin] load conversation failed", errInfo(e));
    return [];
  }
}

/**
 * Messages newer than `afterId` for one conversation (oldest first).
 * Powers the Messages page's DB-only polling — no Graph API calls.
 */
export async function loadConversationAfter(
  psid: string,
  afterId: number,
  limit = 50,
): Promise<ConversationMessage[]> {
  if (!/^[0-9]+$/.test(psid)) return [];
  try {
    const session = await db
      .selectFrom("chat_sessions")
      .select("id")
      .where("session_key", "=", `messenger:${psid}`)
      .executeTakeFirst();
    if (!session) return [];
    const rows = await db
      .selectFrom("chat_messages")
      .select(["id", "role", "content", "created_at"])
      .where("session_id", "=", session.id)
      .where("id", ">", afterId)
      .orderBy("id", "asc")
      .limit(limit)
      .execute();
    return rows.map((r) => ({
      id: r.id,
      role: r.role,
      text: r.content,
      when: r.created_at,
    }));
  } catch (e) {
    console.warn("[MetaAdmin] load conversation after failed", errInfo(e));
    return [];
  }
}

export async function isKnownRecipient(psid: string): Promise<boolean> {
  if (!/^[0-9]+$/.test(psid)) return false;
  const row = await db
    .selectFrom("chat_sessions")
    .select("id")
    .where("session_key", "=", `messenger:${psid}`)
    .executeTakeFirst();
  return Boolean(row);
}

/** Latest inbound (role='user') message time for a PSID, or null. */
export async function getLastUserMessageAt(
  psid: string,
): Promise<string | null> {
  if (!/^[0-9]+$/.test(psid)) return null;
  try {
    const session = await db
      .selectFrom("chat_sessions")
      .select("id")
      .where("session_key", "=", `messenger:${psid}`)
      .executeTakeFirst();
    if (!session) return null;
    const m = await db
      .selectFrom("chat_messages")
      .select("created_at")
      .where("session_id", "=", session.id)
      .where("role", "=", "user")
      .orderBy("id", "desc")
      .limit(1)
      .executeTakeFirst();
    return m?.created_at ?? null;
  } catch {
    return null;
  }
}

/** True when a RESPONSE send to this PSID would be rejected by Meta now. */
export async function isOutsideWindow(psid: string): Promise<boolean> {
  const last = await getLastUserMessageAt(psid);
  if (!last) return true;
  const ts = Date.parse(last);
  return Number.isNaN(ts) || Date.now() - ts > 24 * 60 * 60 * 1000;
}

export async function sendAdminTestMessage(psid: string, text: string): Promise<void> {
  await sendTextMessage(psid, text);
  // Persist the manual send into the thread so the console shows it like a
  // Business Suite inbox would. Best-effort: the message is already
  // delivered, a DB failure here must not turn the send into an error.
  try {
    await appendMessage(messengerSessionKey(psid), "assistant", text, null);
  } catch (e) {
    console.warn("[MetaAdmin] persist sent message failed", errInfo(e));
  }
}
