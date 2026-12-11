import { Kysely } from "kysely";

// Which STT model produced (or attempted) this row's transcript. Mirrored
// into chat_messages.model_used on the transcript message at append time.
export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .alterTable("chat_message_media")
    .addColumn("transcription_model", "text")
    .execute();
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema
    .alterTable("chat_message_media")
    .dropColumn("transcription_model")
    .execute();
}
