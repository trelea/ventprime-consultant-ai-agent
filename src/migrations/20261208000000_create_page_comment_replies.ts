import { Kysely, sql } from "kysely";

export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable("page_comment_replies")
    .addColumn("id", "integer", (col) => col.primaryKey().autoIncrement())
    .addColumn("comment_id", "text", (col) => col.notNull().unique())
    .addColumn("post_id", "text")
    .addColumn("from_id", "text")
    .addColumn("language", "text")
    .addColumn("reply_text", "text")
    .addColumn("sent_at", "text", (col) =>
      col.defaultTo(sql`CURRENT_TIMESTAMP`).notNull(),
    )
    .execute();

  await db.schema
    .createIndex("page_comment_replies_comment_id_uidx")
    .on("page_comment_replies")
    .column("comment_id")
    .unique()
    .execute();
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable("page_comment_replies").execute();
}
