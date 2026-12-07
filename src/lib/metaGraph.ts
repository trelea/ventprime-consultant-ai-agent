import { errInfo } from "./utils.js";
import { db } from "../db.js";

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

export interface PostMedia {
  type: "image" | "video";
  url: string;
  title?: string;
  description?: string;
}

export interface PostContext {
  postId: string;
  text: string;
  media: PostMedia[];
  permalinkUrl?: string;
  statusType?: string;
}

interface RawAttachment {
  type?: string;
  media_type?: string;
  title?: string;
  description?: string;
  url?: string;
  media?: { source?: string; image?: { src?: string } };
  subattachments?: { data?: RawAttachment[] };
}

function collectMediaFromAttachment(
  att: RawAttachment,
  out: PostMedia[],
): void {
  const type =
    att.media_type === "video" || att.type === "video" ? "video" : "image";
  const url = att.media?.source || att.media?.image?.src || att.url || "";
  if (url) {
    out.push({
      type,
      url,
      title: att.title,
      description: att.description,
    });
  }
  const subs = att.subattachments?.data ?? [];
  for (const s of subs) collectMediaFromAttachment(s, out);
}

const POST_CACHE_TTL_MS =
  Number(process.env.META_POST_CACHE_TTL_MS) || 24 * 60 * 60 * 1000;

interface CachedPostRow {
  post_id: string;
  data: string;
  fetched_at: string;
}

function buildPostContextFromRaw(
  postId: string,
  basic: any,
  attachments: RawAttachment[] | null,
): PostContext {
  const json = basic || {};
  const media: PostMedia[] = [];
  if (json.picture) {
    media.push({ type: "image", url: json.picture });
  }
  for (const att of attachments || []) {
    collectMediaFromAttachment(att, media);
  }

  // de-dupe by url
  const seen = new Set<string>();
  const deduped: PostMedia[] = [];
  for (const m of media) {
    if (!m.url || seen.has(m.url)) continue;
    seen.add(m.url);
    deduped.push(m);
  }

  const textParts: string[] = [];
  if (json.message) textParts.push(json.message);
  if (json.story) textParts.push(json.story);
  for (const m of deduped) {
    if (m.title && m.title !== json.message) textParts.push(m.title);
    if (m.description && m.description !== json.message)
      textParts.push(m.description);
  }

  return {
    postId,
    text: textParts.join("\n").trim(),
    media: deduped,
    permalinkUrl: json.permalink_url,
    statusType: json.status_type || json.type,
  };
}

async function readCachedPost(postId: string): Promise<CachedPostRow | null> {
  try {
    const row = await db
      .selectFrom("page_posts")
      .selectAll()
      .where("post_id", "=", postId)
      .executeTakeFirst();
    return (row as CachedPostRow) || null;
  } catch (e) {
    console.warn("[MetaGraph] page_posts cache read failed", errInfo(e));
    return null;
  }
}

async function writeCachedPost(postId: string, data: unknown): Promise<void> {
  const now = new Date().toISOString();
  const payload = JSON.stringify(data);
  try {
    const existing = await db
      .selectFrom("page_posts")
      .select("id")
      .where("post_id", "=", postId)
      .executeTakeFirst();
    if (existing) {
      await db
        .updateTable("page_posts")
        .set({ data: payload, fetched_at: now, updated_at: now })
        .where("post_id", "=", postId)
        .execute();
    } else {
      await db
        .insertInto("page_posts")
        .values({
          post_id: postId,
          data: payload,
          fetched_at: now,
          updated_at: now,
        })
        .execute();
    }
  } catch (e) {
    console.warn("[MetaGraph] page_posts cache write failed", errInfo(e));
  }
}

function tryBuildFromCache(
  row: CachedPostRow,
  postId: string,
): PostContext | null {
  try {
    const raw = JSON.parse(row.data) as {
      basic?: any;
      attachments?: RawAttachment[] | null;
    };
    return buildPostContextFromRaw(postId, raw.basic, raw.attachments ?? null);
  } catch (e) {
    console.warn("[MetaGraph] cached post parse failed", errInfo(e));
    return null;
  }
}

export async function fetchPostContext(postId: string): Promise<PostContext> {
  const cached = await readCachedPost(postId);
  const cachedAge =
    cached && cached.fetched_at
      ? Date.now() - Date.parse(cached.fetched_at)
      : Number.NaN;
  const cacheFresh =
    !Number.isNaN(cachedAge) && cachedAge >= 0 && cachedAge < POST_CACHE_TTL_MS;

  if (cached && cacheFresh) {
    const ctx = tryBuildFromCache(cached, postId);
    if (ctx) {
      console.log("[MetaGraph] post context cache hit", { postId });
      return ctx;
    }
  }

  const token = getPageToken();
  if (!token) throw new Error("META_PAGE_ACCESS_TOKEN is not set");

  const basicFields =
    "message,story,picture,permalink_url,status_type,created_time";
  const url = `https://graph.facebook.com/${getGraphVersion()}/${encodeURIComponent(
    postId,
  )}?fields=${encodeURIComponent(basicFields)}&access_token=${encodeURIComponent(token)}`;

  try {
    const res = await fetch(url);
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(
        `Graph fetch post failed (${res.status}): ${body.slice(0, 500)}`,
      );
    }
    const json = (await res.json()) as {
      message?: string;
      story?: string;
      picture?: string;
      permalink_url?: string;
      type?: string;
      status_type?: string;
    };

    // Fetch attachments via dedicated edge (avoids deprecated aggregated fields).
    let attachments: RawAttachment[] | null = null;
    try {
      const attUrl = `https://graph.facebook.com/${getGraphVersion()}/${encodeURIComponent(
        postId,
      )}/attachments?fields=type,media,title,description,url,subattachments&access_token=${encodeURIComponent(
        token,
      )}`;
      const attRes = await fetch(attUrl);
      if (attRes.ok) {
        const attJson = (await attRes.json()) as { data?: RawAttachment[] };
        attachments = attJson.data ?? [];
      } else {
        const body = await attRes.text().catch(() => "");
        console.warn("[MetaGraph] attachments fetch non-ok", {
          status: attRes.status,
          body: body.slice(0, 300),
        });
      }
    } catch (e) {
      console.warn("[MetaGraph] attachments fetch failed", errInfo(e));
    }

    const raw = { basic: json, attachments };
    await writeCachedPost(postId, raw);
    return buildPostContextFromRaw(postId, json, attachments);
  } catch (e) {
    // Fall back to stale cache if available.
    if (cached) {
      const ctx = tryBuildFromCache(cached, postId);
      if (ctx) {
        console.warn("[MetaGraph] using stale cached post context", { postId });
        return ctx;
      }
    }
    throw e;
  }
}

export async function sendPrivateReply(
  commentId: string,
  text: string,
): Promise<void> {
  const token = getPageToken();
  if (!token) throw new Error("META_PAGE_ACCESS_TOKEN is not set");
  const pageId = process.env.META_PAGE_ID || "";
  const endpoint = pageId
    ? `https://graph.facebook.com/${getGraphVersion()}/${pageId}/messages`
    : `https://graph.facebook.com/${getGraphVersion()}/me/messages`;

  console.log("[MetaGraph] sendPrivateReply start", {
    commentId,
    textLen: text.length,
  });
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      recipient: { comment_id: commentId },
      message: { text },
      messaging_type: "RESPONSE",
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    console.error("[MetaGraph] sendPrivateReply failed", {
      commentId,
      status: res.status,
      body: body.slice(0, 2000),
    });
    throw new Error(`Private reply failed (${res.status}): ${body}`);
  }
  const body = await res.text().catch(() => "");
  console.log("[MetaGraph] sendPrivateReply ok", {
    commentId,
    status: res.status,
    body: body.slice(0, 500),
  });
}

export async function sendPublicReply(
  commentId: string,
  text: string,
): Promise<void> {
  const token = getPageToken();
  if (!token) throw new Error("META_PAGE_ACCESS_TOKEN is not set");
  const url = `https://graph.facebook.com/${getGraphVersion()}/${encodeURIComponent(
    commentId,
  )}/comments?access_token=${encodeURIComponent(token)}`;
  console.log("[MetaGraph] sendPublicReply start", {
    commentId,
    textLen: text.length,
  });
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message: text }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    console.error("[MetaGraph] sendPublicReply failed", {
      commentId,
      status: res.status,
      body: body.slice(0, 2000),
    });
    throw new Error(`Public reply failed (${res.status}): ${body}`);
  }
  const body = await res.text().catch(() => "");
  console.log("[MetaGraph] sendPublicReply ok", {
    commentId,
    status: res.status,
    body: body.slice(0, 500),
  });
}
