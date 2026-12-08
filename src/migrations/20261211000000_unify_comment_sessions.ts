import { Kysely, sql } from "kysely";

/**
 * Unify comment-flow sessions with Messenger sessions.
 *
 * Before this migration, a comment created a chat_sessions row keyed by the
 * bare commenter id (e.g. "29257894463863561"), while a DM created one keyed
 * by "messenger:<id>". Same person -> two rows, split history.
 *
 * After unification (code now always uses "messenger:<id>"), merge the old bare
 * rows into their messenger twin (or rename orphan bare rows).
 */
export async function up(db: Kysely<any>): Promise<void> {
  // Counts before.
  const beforeBare = await db
    .selectFrom("chat_sessions")
    .select((eb) => eb.fn.countAll().as("n"))
    .where("session_key", "not like", "messenger:%")
    .executeTakeFirst();
  const beforeMessenger = await db
    .selectFrom("chat_sessions")
    .select((eb) => eb.fn.countAll().as("n"))
    .where("session_key", "like", "messenger:%")
    .executeTakeFirst();
  console.log(
    `[unify] before: bare=${beforeBare?.n ?? 0} messenger=${beforeMessenger?.n ?? 0}`,
  );

  // 1. Merge bare rows that have a messenger twin.
  // Find bare keys that are pure numeric (the only bare producer was comments).
  const bareRows = await db
    .selectFrom("chat_sessions")
    .select(["id", "session_key", "customer_name", "updated_at"])
    .where("session_key", "not like", "messenger:%")
    .execute();

  let merged = 0;
  let renamed = 0;
  for (const bare of bareRows) {
    const key = bare.session_key;
    // Only handle numeric bare keys (comment flow). Skip anything else.
    if (!/^\d+$/.test(key)) continue;

    const twinKey = `messenger:${key}`;
    const twin = await db
      .selectFrom("chat_sessions")
      .select(["id", "customer_name", "updated_at"])
      .where("session_key", "=", twinKey)
      .executeTakeFirst();

    if (twin) {
      const twinId = twin.id;
      const bareId = bare.id;
      // Move messages.
      await db
        .updateTable("chat_messages")
        .set({ session_id: twinId })
        .where("session_id", "=", bareId)
        .execute();
      // Move media sends.
      try {
        await db
          .updateTable("chat_session_media_sends")
          .set({ session_id: twinId })
          .where("session_id", "=", bareId)
          .execute();
      } catch {
        // table may not exist in older DBs; ignore
      }
      // Move lead submissions (session_id set null on delete; update here).
      try {
        await db
          .updateTable("lead_submissions")
          .set({ session_id: twinId })
          .where("session_id", "=", bareId)
          .execute();
      } catch {
        // ignore
      }
      // Merge customer_name + updated_at.
      const mergedName = twin.customer_name || bare.customer_name || null;
      const mergedUpdated =
        (bare.updated_at || "") > (twin.updated_at || "")
          ? bare.updated_at
          : twin.updated_at;
      await db
        .updateTable("chat_sessions")
        .set({
          customer_name: mergedName,
          updated_at: mergedUpdated || new Date().toISOString(),
        })
        .where("id", "=", twinId)
        .execute();
      // Delete bare row (now empty).
      await db.deleteFrom("chat_sessions").where("id", "=", bareId).execute();
      merged++;
    } else {
      // Orphan bare row: rename so future DM lands on it.
      await db
        .updateTable("chat_sessions")
        .set({ session_key: twinKey })
        .where("id", "=", bare.id)
        .execute();
      renamed++;
    }
  }

  const afterBare = await db
    .selectFrom("chat_sessions")
    .select((eb) => eb.fn.countAll().as("n"))
    .where("session_key", "not like", "messenger:%")
    .executeTakeFirst();
  const afterMessenger = await db
    .selectFrom("chat_sessions")
    .select((eb) => eb.fn.countAll().as("n"))
    .where("session_key", "like", "messenger:%")
    .executeTakeFirst();
  console.log(
    `[unify] merged=${merged} renamed=${renamed} after: bare=${afterBare?.n ?? 0} messenger=${afterMessenger?.n ?? 0}`,
  );
}

export async function down(db: Kysely<any>): Promise<void> {
  // A merge cannot be cleanly reversed. No-op; counts were logged in `up`.
  console.log("[unify] down: no-op (merge is not reversible)");
}
