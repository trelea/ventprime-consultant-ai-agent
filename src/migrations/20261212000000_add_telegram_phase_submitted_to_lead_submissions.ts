import { Kysely, sql } from "kysely";

export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .alterTable("lead_submissions")
    .addColumn("telegram_phase_submitted", "integer", (col) =>
      col.notNull().defaultTo(0),
    )
    .execute();

  // Backfill: don't spam historical leads on first run.
  await db
    .updateTable("lead_submissions")
    .set({ telegram_phase_submitted: 1 })
    .execute();
}

export async function down(db: Kysely<any>): Promise<void> {
  try {
    await db.schema
      .alterTable("lead_submissions")
      .dropColumn("telegram_phase_submitted")
      .execute();
  } catch {
    // Best-effort on SQLite.
  }
}
