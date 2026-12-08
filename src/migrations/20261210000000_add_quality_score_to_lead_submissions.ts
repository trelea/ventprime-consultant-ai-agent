import { Kysely } from "kysely";

export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .alterTable("lead_submissions")
    .addColumn("quality_score", "integer", (col) => col.notNull().defaultTo(0))
    .execute();
}

export async function down(db: Kysely<any>): Promise<void> {
  // SQLite/Kysely: best-effort; leave column in place on downgrade.
}
