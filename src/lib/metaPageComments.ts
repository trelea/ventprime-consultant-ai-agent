// Module: receive + log Meta (Facebook Page) feed comment events.
//
// Whenever someone comments on a Facebook Page post, Meta delivers a webhook
// payload (object: "page", entry[].changes[] with field: "feed" and
// value.item === "comment"). This module extracts those events, logs them,
// and (for incoming comments on our posts) triggers a short private reply
// to the commenter plus a short public reply.

import { db } from "../db.js";
import { detectLanguageSmart } from "./prompts.js";
import { errInfo } from "./utils.js";
import {
  getOrCreateSession,
  appendMessage,
  messengerSessionKey,
} from "./sessions.js";
import {
  fetchPostContext,
  sendPrivateReply,
  sendPublicReply,
} from "./metaGraph.js";
import { generateCommentReply, generatePublicReply } from "./commentReply.js";

export interface PageCommentFrom {
  id?: string;
  name?: string;
}

export interface PageCommentEvent {
  pageId?: string;
  time?: number;
  field?: string;
  item?: string;
  verb?: string;
  action?: string;
  from?: PageCommentFrom;
  commentId?: string;
  postId?: string;
  parentId?: string;
  message?: string;
  createdTime?: number;
  editedTime?: unknown;
  permalinkUrl?: string;
  isHidden?: boolean;
  raw: unknown;
}

export type MetaPageCommentEvent = PageCommentEvent;
export type FacebookCommentEvent = PageCommentEvent;
export type CommentEvent = PageCommentEvent;

function asRecord(v: unknown): Record<string, any> | null {
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, any>)
    : null;
}

export function extractPageCommentEvents(payload: unknown): PageCommentEvent[] {
  const out: PageCommentEvent[] = [];
  const p = asRecord(payload);
  if (!p || p.object !== "page") return out;

  const entries = Array.isArray(p.entry) ? p.entry : [];
  for (const entry of entries) {
    const e = asRecord(entry);
    if (!e) continue;
    const changes = Array.isArray(e.changes) ? e.changes : [];
    for (const change of changes) {
      const c = asRecord(change);
      if (!c || c.field !== "feed") continue;
      const v = asRecord(c.value);
      if (!v || v.item !== "comment") continue;

      const fromRaw = asRecord(v.from);
      const from: PageCommentFrom | undefined = fromRaw
        ? {
            id: fromRaw.id != null ? String(fromRaw.id) : undefined,
            name: fromRaw.name,
          }
        : v.from_id != null || v.from_name != null
          ? {
              id: v.from_id != null ? String(v.from_id) : undefined,
              name: v.from_name,
            }
          : undefined;

      out.push({
        pageId: e.id != null ? String(e.id) : undefined,
        time: typeof e.time === "number" ? e.time : undefined,
        field: "feed",
        item: "comment",
        verb: v.verb != null ? String(v.verb) : undefined,
        action: v.action != null ? String(v.action) : undefined,
        from,
        commentId: v.comment_id != null ? String(v.comment_id) : undefined,
        postId: v.post_id != null ? String(v.post_id) : undefined,
        parentId: v.parent_id != null ? String(v.parent_id) : undefined,
        message: typeof v.message === "string" ? v.message : undefined,
        createdTime:
          typeof v.created_time === "number" ? v.created_time : undefined,
        editedTime: v.edited_time,
        permalinkUrl:
          typeof v.permalink_url === "string" ? v.permalink_url : undefined,
        isHidden: typeof v.is_hidden === "boolean" ? v.is_hidden : undefined,
        raw: change,
      });
    }
  }
  return out;
}

export const extractCommentEvents = extractPageCommentEvents;
export const extractComments = extractPageCommentEvents;
export const extractPageComments = extractPageCommentEvents;
export const extractFeedCommentEvents = extractPageCommentEvents;
export const getPageCommentEvents = extractPageCommentEvents;

export function hasLocalTestCommenter(
  payload: unknown,
  userId: string | undefined | null,
): boolean {
  if (!userId) return false;
  return extractPageCommentEvents(payload).some(
    (ev) => ev.from?.id === String(userId),
  );
}

export function isCommentByTestUser(
  payload: unknown,
  userId: string | undefined | null,
): boolean {
  return hasLocalTestCommenter(payload, userId);
}

export function hasLocalTesterInComments(
  payload: unknown,
  userId: string | undefined | null,
): boolean {
  return hasLocalTestCommenter(payload, userId);
}

export function isIncomingCommentOnOurPost(
  event: PageCommentEvent,
  pageId: string = process.env.META_PAGE_ID || "",
): boolean {
  if (pageId && event.pageId && event.pageId !== pageId) return false;
  if (pageId && (!event.postId || !event.postId.startsWith(`${pageId}_`)))
    return false;
  // Ignore our own Page's comments/replies (only incoming from others).
  if (pageId && event.from?.id && String(event.from.id) === String(pageId))
    return false;
  // Only newly added comments, not edits/deletes.
  if (event.verb && event.verb !== "add") return false;
  return true;
}

export async function handlePageCommentEvent(
  event: PageCommentEvent,
): Promise<void> {
  console.log(
    "[Meta][PageComment] incoming\n" + JSON.stringify(event.raw, null, 2),
  );

  const commentId = event.commentId;
  const postId = event.postId;
  const fromId = event.from?.id;
  const commentText = event.message || "";
  console.log("[Meta][PageComment] commenter id (compare with DM sender.id):", {
    fromId,
    fromName: event.from?.name,
  });

  if (!commentId || !postId) {
    console.warn("[Meta][PageComment] skip: missing commentId/postId", {
      commentId,
      postId,
    });
    return;
  }

  // Skip very short / empty comments to avoid spamming.
  if (commentText.trim().length < 3) {
    console.log("[Meta][PageComment] skip: comment too short", { commentId });
    return;
  }

  // Dedup: only one reply per comment.
  try {
    const existing = await db
      .selectFrom("page_comment_replies")
      .select("id")
      .where("comment_id", "=", commentId)
      .executeTakeFirst();
    if (existing) {
      console.log("[Meta][PageComment] skip: already replied", { commentId });
      return;
    }
  } catch (e) {
    console.error("[Meta][PageComment] dedup check failed", {
      commentId,
      ...errInfo(e),
    });
  }

  // 1. Fetch post context.
  let postText = "";
  let media: {
    type: string;
    url: string;
    title?: string;
    description?: string;
  }[] = [];
  try {
    const ctx = await fetchPostContext(postId);
    postText = ctx.text;
    media = ctx.media;
    console.log("[Meta][PageComment] post context fetched", {
      commentId,
      postId,
      textLen: postText.length,
      mediaCount: media.length,
    });
  } catch (e) {
    console.error("[Meta][PageComment] fetchPostContext failed", {
      commentId,
      postId,
      ...errInfo(e),
    });
    // Fallback: use comment text only.
    postText = commentText;
  }

  // 2. Detect language.
  const lang = (await detectLanguageSmart(
    commentText || postText || "ro",
  ).catch(() => "ro")) as "ro" | "ru" | "en";

  // 3. Generate short DM.
  let dmText = "";
  try {
    dmText = await generateCommentReply({
      lang,
      postText,
      media,
      commentText,
      commenterName: event.from?.name,
    });
    console.log("[Meta][PageComment] dm generated", {
      commentId,
      text: dmText,
    });
  } catch (e) {
    console.error("[Meta][PageComment] generateCommentReply failed", {
      commentId,
      ...errInfo(e),
    });
    return;
  }
  if (!dmText) {
    console.warn("[Meta][PageComment] empty generated reply", { commentId });
    return;
  }

  // 3b. Generate short public reply (LLM, very short, varied).
  let publicText = "";
  try {
    publicText = await generatePublicReply({
      lang,
      postText,
      media,
      commentText,
      commenterName: event.from?.name,
    });
    console.log("[Meta][PageComment] public reply generated", {
      commentId,
      text: publicText,
    });
  } catch (e) {
    console.error("[Meta][PageComment] generatePublicReply failed", {
      commentId,
      ...errInfo(e),
    });
  }

  // 4. Dedup insert (atomic-ish). If insert fails (duplicate), skip sending.
  let inserted = false;
  try {
    await db
      .insertInto("page_comment_replies")
      .values({
        comment_id: commentId,
        post_id: postId,
        from_id: fromId ?? null,
        language: lang,
        reply_text: dmText,
      })
      .execute();
    inserted = true;
  } catch (e) {
    // likely unique constraint violation -> already replied
    console.log("[Meta][PageComment] skip: already replied (insert)", {
      commentId,
      ...errInfo(e),
    });
    return;
  }

  if (!inserted) return;

  // 4b. Start/keep a chat session for this commenter (one per user across comments/posts).
  const sessionKey = fromId ? messengerSessionKey(String(fromId)) : null;
  if (sessionKey) {
    try {
      await getOrCreateSession(sessionKey, event.from?.name);
      if (commentText.trim()) {
        // Mark as comment so Webhook Logs can classify this inbound webhook event.
        await appendMessage(sessionKey, "user", commentText, null, true);
      }
      await appendMessage(
        sessionKey,
        "assistant",
        dmText,
        process.env.CHAT_MODEL || null,
      );
      console.log("[Meta][PageComment] session tracked", {
        commentId,
        sessionKey,
      });
    } catch (e) {
      console.error("[Meta][PageComment] session tracking failed", {
        commentId,
        ...errInfo(e),
      });
    }
  }

  // 5. FIRST: reply to the comment (public).
  if (publicText) {
    try {
      await sendPublicReply(commentId, publicText);
      console.log("[Meta][PageComment] public reply sent", { commentId });
    } catch (e) {
      console.error("[Meta][PageComment] sendPublicReply failed", {
        commentId,
        ...errInfo(e),
      });
    }
  }

  // 6. THEN: send message over chat (private DM).
  try {
    await sendPrivateReply(commentId, dmText);
    console.log("[Meta][PageComment] private reply sent", { commentId });
  } catch (e) {
    console.error("[Meta][PageComment] sendPrivateReply failed", {
      commentId,
      ...errInfo(e),
    });
  }
}

export const handlePageComment = handlePageCommentEvent;
export const handleComment = handlePageCommentEvent;
export const handleCommentEvent = handlePageCommentEvent;
export const processPageComment = handlePageCommentEvent;
export const processPageCommentEvent = handlePageCommentEvent;
export const logPageComment = handlePageCommentEvent;
