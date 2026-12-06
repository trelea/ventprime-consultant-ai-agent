import { Kysely } from "kysely";

export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .alterTable("lead_submissions")
    .addColumn("preferred_install_date", "text")
    .execute();
  await db.schema
    .alterTable("lead_submissions")
    .addColumn("preferred_install_weekday", "text")
    .execute();
  await db.schema
    .alterTable("lead_submissions")
    .addColumn("preferred_install_time", "text")
    .execute();
  await db.schema
    .alterTable("lead_submissions")
    .addColumn("preferred_install_notes", "text")
    .execute();
  await db.schema
    .alterTable("lead_submissions")
    .addColumn("preferred_install_updated_at", "text")
    .execute();
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema
    .alterTable("lead_submissions")
    .dropColumn("preferred_install_updated_at")
    .execute();
  await db.schema
    .alterTable("lead_submissions")
    .dropColumn("preferred_install_notes")
    .execute();
  await db.schema
    .alterTable("lead_submissions")
    .dropColumn("preferred_install_time")
    .execute();
  await db.schema
    .alterTable("lead_submissions")
    .dropColumn("preferred_install_weekday")
    .execute();
  await db.schema
    .alterTable("lead_submissions")
    .dropColumn("preferred_install_date")
    .execute();
}
