import { Kysely, sql } from "kysely";

export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable("chat_session_media_sends")
    .addColumn("id", "integer", (col) => col.primaryKey().autoIncrement())
    .addColumn("session_id", "integer", (col) =>
      col.notNull().references("chat_sessions.id").onDelete("cascade"),
    )
    .addColumn("group_id", "integer", (col) =>
      col.notNull().references("media_groups.id").onDelete("cascade"),
    )
    .addColumn("asset_ids", "text")
    .addColumn("title", "text")
    .addColumn("reason", "text")
    .addColumn("score", "real")
    .addColumn("created_at", "text", (col) =>
      col.defaultTo(sql`CURRENT_TIMESTAMP`).notNull(),
    )
    .execute();

  await db.schema
    .createIndex("chat_session_media_sends_session_idx")
    .on("chat_session_media_sends")
    .columns(["session_id", "created_at"])
    .execute();

  await db.schema
    .createIndex("chat_session_media_sends_session_group_idx")
    .on("chat_session_media_sends")
    .columns(["session_id", "group_id"])
    .execute();
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable("chat_session_media_sends").execute();
}
