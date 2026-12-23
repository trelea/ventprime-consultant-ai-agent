import { db } from "../db.js";
import type { ChatMessage } from "../lib/chat.js";
import { invalidateSubmittedLeadCache } from "./leadSubmission.js";
import { deleteIncomingObject } from "./storage.js";

/**
 * Canonical session key for a Messenger user. Used by BOTH the comment flow
 * (page comment -> private DM) and the direct Messenger flow, so a single
 * chat_sessions row represents one person across all entry points.
 */
export function messengerSessionKey(userId: string): string {
  return `messenger:${String(userId).trim()}`;
}

export async function getOrCreateSession(
  sessionKey: string,
  customerName?: string | null,
): Promise<number> {
  const existing = await db
    .selectFrom("chat_sessions")
    .select(["id", "customer_name"])
    .where("session_key", "=", sessionKey)
    .executeTakeFirst();

  if (existing) {
    const updates: { updated_at: string; customer_name?: string } = {
      updated_at: new Date().toISOString(),
    };
    if (customerName && !existing.customer_name) {
      updates.customer_name = customerName;
    }
    await db
      .updateTable("chat_sessions")
      .set(updates)
      .where("id", "=", existing.id)
      .execute();
    return existing.id;
  }

  const now = new Date().toISOString();
  const inserted = await db
    .insertInto("chat_sessions")
    .values({
      session_key: sessionKey,
      customer_name: customerName ?? null,
      created_at: now,
      updated_at: now,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return inserted.id;
}

export async function getSessionCustomerName(
  sessionKey: string,
): Promise<string | null> {
  const row = await db
    .selectFrom("chat_sessions")
    .select("customer_name")
    .where("session_key", "=", sessionKey)
    .executeTakeFirst();
  return row?.customer_name ?? null;
}

export async function loadThread(
  sessionKey: string,
  limit = 14,
): Promise<ChatMessage[]> {
  const session = await db
    .selectFrom("chat_sessions")
    .select("id")
    .where("session_key", "=", sessionKey)
    .executeTakeFirst();
  if (!session) return [];

  const rows = await db
    .selectFrom("chat_messages")
    .select(["role", "content"])
    .where("session_id", "=", session.id)
    .orderBy("id", "desc")
    .limit(limit)
    .execute();

  return rows.reverse().map((r) => ({
    role: r.role as ChatMessage["role"],
    content: r.content,
  }));
}

/**
 * Delete a session and everything that belongs to it — including its lead
 * submission. lead_submissions is 1:1 with chat_sessions (session_id
 * UNIQUE, ON DELETE CASCADE at DB level); the lead deletes here are done
 * in code as well so the cascade also holds when PRAGMA foreign_keys is
 * off on the connection doing the delete. Leads are matched by
 * session_key (how they are looked up) and by session_id.
 */
export async function deleteSession(sessionKey: string): Promise<void> {
  const session = await db
    .selectFrom("chat_sessions")
    .select("id")
    .where("session_key", "=", sessionKey)
    .executeTakeFirst();
  if (!session) return;

  // Collect content hashes first; objects are removed after the rows,
  // and only if no surviving row (identical audio, another session)
  // still references the same hash.
  const mediaHashes = await db
    .selectFrom("chat_message_media")
    .select("content_hash")
    .where("session_id", "=", session.id)
    .where("content_hash", "is not", null)
    .execute()
    .catch(() => [] as Array<{ content_hash: string | null }>);;

  await db.transaction().execute(async (trx) => {
    await trx
      .deleteFrom("lead_submissions")
      .where("session_key", "=", sessionKey)
      .execute();
    await trx
      .deleteFrom("lead_submissions")
      .where("session_id", "=", session.id)
      .execute();
    await trx
      .deleteFrom("chat_message_media")
      .where("session_id", "=", session.id)
      .execute();
    await trx
      .deleteFrom("chat_messages")
      .where("session_id", "=", session.id)
      .execute();
    await trx
      .deleteFrom("chat_session_media_sends")
      .where("session_id", "=", session.id)
      .execute();
    await trx
      .deleteFrom("chat_sessions")
      .where("id", "=", session.id)
      .execute();
  });

  const distinctHashes = [
    ...new Set(mediaHashes.map((r) => r.content_hash).filter(Boolean)),
  ] as string[];
  for (const hash of distinctHashes) {
    const survivor = await db
      .selectFrom("chat_message_media")
      .select("id")
      .where("content_hash", "=", hash)
      .limit(1)
      .executeTakeFirst()
      .catch(() => null);
    if (!survivor) await deleteIncomingObject(`incoming-media/${hash}`);
  }

  invalidateSubmittedLeadCache(sessionKey);
}

export async function appendMessage(
  sessionKey: string,
  role: ChatMessage["role"],
  content: string,
  modelUsed: string | null = null,
  isComment = false,
): Promise<number> {
  const sessionId = await getOrCreateSession(sessionKey);
  const inserted = await db
    .insertInto("chat_messages")
    .values({
      session_id: sessionId,
      role,
      content,
      model_used: modelUsed,
      is_comment: isComment ? 1 : 0,
      created_at: new Date().toISOString(),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await db
    .updateTable("chat_sessions")
    .set({ updated_at: new Date().toISOString() })
    .where("id", "=", sessionId)
    .execute();
  return inserted.id;
}
