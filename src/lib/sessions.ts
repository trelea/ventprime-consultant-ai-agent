import { db } from "../db.js";
import type { ChatMessage } from "../lib/chat.js";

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

export async function deleteSession(sessionKey: string): Promise<void> {
  const session = await db
    .selectFrom("chat_sessions")
    .select("id")
    .where("session_key", "=", sessionKey)
    .executeTakeFirst();
  if (!session) return;
  // Cascade in code (reliable even if PRAGMA foreign_keys is off)
  await db
    .deleteFrom("chat_messages")
    .where("session_id", "=", session.id)
    .execute();
  await db.deleteFrom("chat_sessions").where("id", "=", session.id).execute();
}

export async function appendMessage(
  sessionKey: string,
  role: ChatMessage["role"],
  content: string,
  modelUsed: string | null = null,
): Promise<void> {
  const sessionId = await getOrCreateSession(sessionKey);
  await db
    .insertInto("chat_messages")
    .values({
      session_id: sessionId,
      role,
      content,
      model_used: modelUsed,
      created_at: new Date().toISOString(),
    })
    .execute();
  await db
    .updateTable("chat_sessions")
    .set({ updated_at: new Date().toISOString() })
    .where("id", "=", sessionId)
    .execute();
}
