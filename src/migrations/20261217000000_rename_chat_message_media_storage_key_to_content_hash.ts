import { Kysely } from "kysely";

// The R2 object for an incoming media row is named by its content hash
// (incoming-media/<sha256>), so the column is now just the hash itself.
export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .alterTable("chat_message_media")
    .renameColumn("storage_key", "content_hash")
    .execute();

  await db.schema
    .createIndex("chat_message_media_content_hash_idx")
    .on("chat_message_media")
    .column("content_hash")
    .execute();
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema
    .dropIndex("chat_message_media_content_hash_idx")
    .execute();
  await db.schema
    .alterTable("chat_message_media")
    .renameColumn("content_hash", "storage_key")
    .execute();
}
