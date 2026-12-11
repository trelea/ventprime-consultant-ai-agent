import { Kysely } from "kysely";

// Short, worker-readable conclusion of the whole conversation up to lead
// conversion, stored in all three languages. Generated once when the lead
// is saved; NULL when generation failed or for leads created before this
// migration. The Telegram notification displays one of the three columns.
export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .alterTable("lead_submissions")
    .addColumn("conversation_summary_ro", "text")
    .execute();
  await db.schema
    .alterTable("lead_submissions")
    .addColumn("conversation_summary_ru", "text")
    .execute();
  await db.schema
    .alterTable("lead_submissions")
    .addColumn("conversation_summary_en", "text")
    .execute();
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema
    .alterTable("lead_submissions")
    .dropColumn("conversation_summary_en")
    .execute();
  await db.schema
    .alterTable("lead_submissions")
    .dropColumn("conversation_summary_ru")
    .execute();
  await db.schema
    .alterTable("lead_submissions")
    .dropColumn("conversation_summary_ro")
    .execute();
}
