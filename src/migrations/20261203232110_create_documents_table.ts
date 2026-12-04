import { Kysely, sql } from "kysely";

export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable("documents")
    .addColumn("id", "integer", (col) => col.primaryKey().autoIncrement())
    .addColumn("source", "text", (col) => col.notNull().unique())
    .addColumn("language", "text")
    .addColumn("title", "text")
    .addColumn("content", "text", (col) => col.notNull())
    .addColumn("content_hash", "text", (col) => col.notNull())
    .addColumn("embedding", "text")
    .addColumn("embedding_model", "text")
    .addColumn("embedding_dim", "integer")
    .addColumn("token_count", "integer")
    .addColumn("created_at", "text", (col) =>
      col.defaultTo(sql`CURRENT_TIMESTAMP`).notNull(),
    )
    .addColumn("updated_at", "text", (col) =>
      col.defaultTo(sql`CURRENT_TIMESTAMP`).notNull(),
    )
    .execute();
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable("documents").execute();
}
