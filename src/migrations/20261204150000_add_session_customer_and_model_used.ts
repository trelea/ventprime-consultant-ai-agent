import { Kysely } from "kysely";

export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .alterTable("chat_sessions")
    .addColumn("customer_name", "text")
    .execute();

  await db.schema
    .alterTable("chat_messages")
    .addColumn("model_used", "text")
    .execute();
}

export async function down(db: Kysely<any>): Promise<void> {
  // SQLite/libsql doesn't support DROP COLUMN easily; leave as-is
}
