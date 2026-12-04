import { Kysely, sql } from "kysely";

export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable("documents_new")
    .addColumn("id", "integer", (col) => col.primaryKey().autoIncrement())
    .addColumn("source", "text", (col) => col.notNull())
    .addColumn("chunk_index", "integer", (col) => col.notNull().defaultTo(0))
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
    .addUniqueConstraint("documents_source_chunk_unique", ["source", "chunk_index"])
    .execute();

  await db
    .insertInto("documents_new")
    .columns([
      "source",
      "chunk_index",
      "language",
      "title",
      "content",
      "content_hash",
      "embedding",
      "embedding_model",
      "embedding_dim",
      "token_count",
      "created_at",
      "updated_at",
    ])
    .expression((eb) =>
      eb
        .selectFrom("documents")
        .select([
          "source",
          sql<number>`0`.as("chunk_index"),
          "language",
          "title",
          "content",
          "content_hash",
          "embedding",
          "embedding_model",
          "embedding_dim",
          "token_count",
          "created_at",
          "updated_at",
        ]),
    )
    .execute();

  await db.schema.dropTable("documents").execute();
  await db.schema.alterTable("documents_new").renameTo("documents").execute();
}

export async function down(db: Kysely<any>): Promise<void> {
  // Recreate original single-chunk table (best effort).
  await db.schema
    .createTable("documents_old")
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

  await db
    .insertInto("documents_old")
    .columns([
      "source",
      "language",
      "title",
      "content",
      "content_hash",
      "embedding",
      "embedding_model",
      "embedding_dim",
      "token_count",
      "created_at",
      "updated_at",
    ])
    .expression((eb) =>
      eb
        .selectFrom("documents")
        .select([
          "source",
          "language",
          "title",
          "content",
          "content_hash",
          "embedding",
          "embedding_model",
          "embedding_dim",
          "token_count",
          "created_at",
          "updated_at",
        ])
        .where("chunk_index", "=", 0),
    )
    .execute();

  await db.schema.dropTable("documents").execute();
  await db.schema.alterTable("documents_old").renameTo("documents").execute();
}
