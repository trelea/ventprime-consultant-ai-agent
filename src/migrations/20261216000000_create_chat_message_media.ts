import { Kysely, sql } from "kysely";

// Incoming user media (voice notes first). Distinct from media_assets /
// media_groups, which are the outgoing catalog the bot sends.
export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable("chat_message_media")
    .addColumn("id", "integer", (col) => col.primaryKey().autoIncrement())
    .addColumn("session_id", "integer", (col) =>
      col.notNull().references("chat_sessions.id").onDelete("cascade"),
    )
    .addColumn("chat_message_id", "integer", (col) =>
      col.references("chat_messages.id").onDelete("cascade"),
    )
    .addColumn("external_mid", "text")
    .addColumn("media_type", "text", (col) => col.notNull())
    .addColumn("source_url", "text", (col) => col.notNull())
    .addColumn("storage_key", "text")
    .addColumn("mime_type", "text")
    .addColumn("size_bytes", "integer")
    .addColumn("duration_seconds", "real")
    .addColumn("language", "text")
    .addColumn("transcript", "text")
    .addColumn("status", "text", (col) => col.notNull().defaultTo("pending"))
    .addColumn("error", "text")
    .addColumn("created_at", "text", (col) =>
      col.defaultTo(sql`CURRENT_TIMESTAMP`).notNull(),
    )
    .addColumn("updated_at", "text", (col) =>
      col.defaultTo(sql`CURRENT_TIMESTAMP`).notNull(),
    )
    .execute();

  await db.schema
    .createIndex("chat_message_media_session_idx")
    .on("chat_message_media")
    .columns(["session_id", "id"])
    .execute();

  await db.schema
    .createIndex("chat_message_media_mid_url_idx")
    .on("chat_message_media")
    .columns(["external_mid", "source_url"])
    .unique()
    .execute();

  await db.schema
    .createIndex("chat_message_media_status_idx")
    .on("chat_message_media")
    .columns(["status", "created_at"])
    .execute();
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable("chat_message_media").execute();
}
