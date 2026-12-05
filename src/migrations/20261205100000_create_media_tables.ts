import { Kysely, sql } from "kysely";

export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable("media_groups")
    .addColumn("id", "integer", (col) => col.primaryKey().autoIncrement())
    .addColumn("slug", "text", (col) => col.notNull().unique())
    .addColumn("service_slug", "text")
    .addColumn("created_at", "text", (col) =>
      col.defaultTo(sql`CURRENT_TIMESTAMP`).notNull(),
    )
    .addColumn("updated_at", "text", (col) =>
      col.defaultTo(sql`CURRENT_TIMESTAMP`).notNull(),
    )
    .execute();

  await db.schema
    .createTable("media_group_i18n")
    .addColumn("id", "integer", (col) => col.primaryKey().autoIncrement())
    .addColumn("group_id", "integer", (col) =>
      col.notNull().references("media_groups.id").onDelete("cascade"),
    )
    .addColumn("language", "text", (col) => col.notNull())
    .addColumn("title", "text", (col) => col.notNull())
    .addColumn("description", "text", (col) => col.notNull())
    .addColumn("tags", "text")
    .addColumn("content_hash", "text", (col) => col.notNull())
    .addColumn("embedding", "text")
    .addColumn("embedding_model", "text")
    .addColumn("embedding_dim", "integer")
    .addColumn("created_at", "text", (col) =>
      col.defaultTo(sql`CURRENT_TIMESTAMP`).notNull(),
    )
    .addColumn("updated_at", "text", (col) =>
      col.defaultTo(sql`CURRENT_TIMESTAMP`).notNull(),
    )
    .execute();

  await db.schema
    .createIndex("media_group_i18n_group_lang_uidx")
    .on("media_group_i18n")
    .columns(["group_id", "language"])
    .unique()
    .execute();

  await db.schema
    .createIndex("media_group_i18n_lang_idx")
    .on("media_group_i18n")
    .column("language")
    .execute();

  await db.schema
    .createTable("media_assets")
    .addColumn("id", "integer", (col) => col.primaryKey().autoIncrement())
    .addColumn("group_id", "integer", (col) =>
      col.notNull().references("media_groups.id").onDelete("cascade"),
    )
    .addColumn("sha256", "text", (col) => col.notNull().unique())
    .addColumn("asset_key", "text", (col) => col.notNull().unique())
    .addColumn("public_url", "text", (col) => col.notNull())
    .addColumn("media_type", "text", (col) => col.notNull())
    .addColumn("mime_type", "text")
    .addColumn("language", "text")
    .addColumn("created_at", "text", (col) =>
      col.defaultTo(sql`CURRENT_TIMESTAMP`).notNull(),
    )
    .addColumn("updated_at", "text", (col) =>
      col.defaultTo(sql`CURRENT_TIMESTAMP`).notNull(),
    )
    .execute();

  await db.schema
    .createIndex("media_assets_group_id_idx")
    .on("media_assets")
    .column("group_id")
    .execute();
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable("media_assets").execute();
  await db.schema.dropTable("media_group_i18n").execute();
  await db.schema.dropTable("media_groups").execute();
}
