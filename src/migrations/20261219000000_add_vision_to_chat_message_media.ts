import { Kysely } from "kysely";

// Vision analysis for incoming images (mirrors transcript/transcription_model
// for audio). description is the machine description injected into the chat
// as <user_media> text; embedding is a TEXT embedding of that description
// (same model/dim convention as documents.embedding), not an image embedding.
export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .alterTable("chat_message_media")
    .addColumn("description", "text")
    .execute();
  await db.schema
    .alterTable("chat_message_media")
    .addColumn("visible_text", "text")
    .execute();
  await db.schema
    .alterTable("chat_message_media")
    .addColumn("tags", "text")
    .execute();
  await db.schema
    .alterTable("chat_message_media")
    .addColumn("structured_json", "text")
    .execute();
  await db.schema
    .alterTable("chat_message_media")
    .addColumn("vision_model", "text")
    .execute();
  await db.schema
    .alterTable("chat_message_media")
    .addColumn("embedding", "text")
    .execute();
  await db.schema
    .alterTable("chat_message_media")
    .addColumn("embedding_model", "text")
    .execute();
  await db.schema
    .alterTable("chat_message_media")
    .addColumn("embedding_dim", "integer")
    .execute();
  await db.schema
    .alterTable("chat_message_media")
    .addColumn("width", "integer")
    .execute();
  await db.schema
    .alterTable("chat_message_media")
    .addColumn("height", "integer")
    .execute();
}

export async function down(db: Kysely<any>): Promise<void> {
  for (const col of [
    "height",
    "width",
    "embedding_dim",
    "embedding_model",
    "embedding",
    "vision_model",
    "structured_json",
    "tags",
    "visible_text",
    "description",
  ]) {
    await db.schema.alterTable("chat_message_media").dropColumn(col).execute();
  }
}
