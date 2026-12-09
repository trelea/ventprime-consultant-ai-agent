import { Kysely } from "kysely";

export async function up(db: Kysely<any>): Promise<void> {
  try {
    await db.schema
      .alterTable("lead_submissions")
      .addColumn("telegram_message_id", "text")
      .execute();
  } catch (e) {
    // Column may already exist (idempotent).
    console.warn("[Migration] add telegram_message_id skipped/failed:", e);
  }
}

export async function down(db: Kysely<any>): Promise<void> {
  try {
    await db.schema
      .alterTable("lead_submissions")
      .dropColumn("telegram_message_id")
      .execute();
  } catch {
    // Best-effort on SQLite.
  }
}
