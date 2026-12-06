import { Kysely, sql } from "kysely";

export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable("lead_submissions")
    .addColumn("id", "integer", (col) => col.primaryKey().autoIncrement())
    .addColumn("created_at", "text", (col) =>
      col.notNull().defaultTo(sql`CURRENT_TIMESTAMP`),
    )
    .addColumn("updated_at", "text", (col) =>
      col.notNull().defaultTo(sql`CURRENT_TIMESTAMP`),
    )
    .addColumn("session_id", "integer", (col) =>
      col.references("chat_sessions.id").onDelete("set null"),
    )
    .addColumn("session_key", "text", (col) => col.notNull())
    .addColumn("channel", "text", (col) => col.notNull())
    .addColumn("psid", "text", (col) => col.notNull())
    .addColumn("language", "text")
    .addColumn("customer_profile_name", "text")
    .addColumn("intent", "text", (col) => col.notNull())
    .addColumn("full_name", "text", (col) => col.notNull())
    .addColumn("phone", "text", (col) => col.notNull())
    .addColumn("phone_normalized", "text")
    .addColumn("is_moldova_phone", "integer", (col) =>
      col.notNull().defaultTo(0),
    )
    .addColumn("address", "text")
    .addColumn("affected_rooms_count", "integer")
    .addColumn("trigger_user_text", "text")
    .addColumn("trigger_reasons", "text")
    .addColumn("source", "text", (col) => col.notNull())
    .addColumn("quality_verdict", "text", (col) =>
      col.notNull().defaultTo("unknown"),
    )
    .addColumn("quality_confidence", "real")
    .addColumn("quality_reasons", "text")
    .addColumn("quality_signals", "text")
    .addColumn("quality_raw", "text")
    .addColumn("is_real_quality", "integer", (col) =>
      col.notNull().defaultTo(0),
    )
    .addColumn("submitted_payload", "text", (col) => col.notNull())
    .execute();

  await db.schema
    .createIndex("lead_submissions_created_idx")
    .on("lead_submissions")
    .column("created_at")
    .execute();
  await db.schema
    .createIndex("lead_submissions_session_idx")
    .on("lead_submissions")
    .columns(["session_key", "created_at"])
    .execute();
  await db.schema
    .createIndex("lead_submissions_real_idx")
    .on("lead_submissions")
    .columns(["is_real_quality", "created_at"])
    .execute();
  await db.schema
    .createIndex("lead_submissions_intent_idx")
    .on("lead_submissions")
    .columns(["intent", "created_at"])
    .execute();
  await db.schema
    .createIndex("lead_submissions_phone_idx")
    .on("lead_submissions")
    .column("phone_normalized")
    .execute();
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable("lead_submissions").execute();
}
