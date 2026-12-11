import { Kysely } from "kysely";

// Telegram delivery tracking for incoming client photos: telegram_sent_at is
// stamped once the photo has been uploaded to the staff Telegram chat (or
// resolved as undeliverable, e.g. the R2 object is gone); telegram_message_id
// is the id of the Telegram message carrying it. Null until then, so the
// telegramPhase queue can find unsent photos per lead session.
export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .alterTable("chat_message_media")
    .addColumn("telegram_sent_at", "text")
    .execute();
  await db.schema
    .alterTable("chat_message_media")
    .addColumn("telegram_message_id", "text")
    .execute();
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema
    .alterTable("chat_message_media")
    .dropColumn("telegram_message_id")
    .execute();
  await db.schema
    .alterTable("chat_message_media")
    .dropColumn("telegram_sent_at")
    .execute();
}
