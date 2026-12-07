// Module: receive + log Meta (Facebook Page) feed comment events.
//
// Whenever someone comments on a Facebook Page post, Meta delivers a webhook
// payload (object: "page", entry[].changes[] with field: "feed" and
// value.item === "comment"). This module only extracts those events and logs
// their full details to the console. It does NOT reply, call the Graph API,
// or persist anything.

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
  // Log only the incoming comment payload; no further processing.
  console.log(
    "[Meta][PageComment] incoming\n" + JSON.stringify(event.raw, null, 2),
  );
}

export const handlePageComment = handlePageCommentEvent;
export const handleComment = handlePageCommentEvent;
export const handleCommentEvent = handlePageCommentEvent;
export const processPageComment = handlePageCommentEvent;
export const processPageCommentEvent = handlePageCommentEvent;
export const logPageComment = handlePageCommentEvent;
