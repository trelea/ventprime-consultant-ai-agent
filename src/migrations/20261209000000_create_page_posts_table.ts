import { Kysely, sql } from "kysely";

export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable("page_posts")
    .addColumn("id", "integer", (col) => col.primaryKey().autoIncrement())
    .addColumn("post_id", "text", (col) => col.notNull().unique())
    .addColumn("data", "text", (col) => col.notNull())
    .addColumn("fetched_at", "text", (col) =>
      col.defaultTo(sql`CURRENT_TIMESTAMP`).notNull(),
    )
    .addColumn("created_at", "text", (col) =>
      col.defaultTo(sql`CURRENT_TIMESTAMP`).notNull(),
    )
    .addColumn("updated_at", "text", (col) =>
      col.defaultTo(sql`CURRENT_TIMESTAMP`).notNull(),
    )
    .execute();

  await db.schema
    .createIndex("page_posts_post_id_uidx")
    .on("page_posts")
    .column("post_id")
    .unique()
    .execute();
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable("page_posts").execute();
}
