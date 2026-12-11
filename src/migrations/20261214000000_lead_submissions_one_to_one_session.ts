import { Kysely, sql } from "kysely";

// Make lead_submissions 1:1 with chat_sessions:
//   session_id REFERENCES chat_sessions(id) ON DELETE CASCADE  (was SET NULL)
//   UNIQUE INDEX on session_id                                  (was none)
// Deleting a chat session now deletes its lead submission with it.
//
// Data handling before the rebuild (on the old table):
//   - Backfill session_id from chat_sessions via session_key where NULL.
//   - Dedupe: keep the latest row per session_id, delete older duplicates.
//   - Remaining NULL session_id rows (sessions already dropped in the past)
//     are preserved as-is: the column stays nullable (the insert path can
//     legitimately produce NULL when session creation fails) and SQLite
//     UNIQUE indexes allow multiple NULLs.
//
// Table definition below is the live schema (sqlite_master) with only the
// session_id FK clause changed. Rebuild pattern follows
// 20261204160000_add_fk_cascade_chat_messages.

const COLUMNS = [
  "id",
  "created_at",
  "updated_at",
  "session_id",
  "session_key",
  "channel",
  "psid",
  "language",
  "customer_profile_name",
  "intent",
  "full_name",
  "phone",
  "phone_normalized",
  "is_moldova_phone",
  "address",
  "affected_rooms_count",
  "trigger_user_text",
  "trigger_reasons",
  "source",
  "quality_verdict",
  "quality_confidence",
  "quality_reasons",
  "quality_signals",
  "quality_raw",
  "is_real_quality",
  "submitted_payload",
  "preferred_install_date",
  "preferred_install_weekday",
  "preferred_install_time",
  "preferred_install_notes",
  "preferred_install_updated_at",
  "quality_score",
  "telegram_phase_submitted",
  "telegram_message_id",
].join(", ");

const INDEXES = [
  `CREATE INDEX "lead_submissions_created_idx" on "lead_submissions" ("created_at")`,
  `CREATE INDEX "lead_submissions_intent_idx" on "lead_submissions" ("intent", "created_at")`,
  `CREATE INDEX "lead_submissions_phone_idx" on "lead_submissions" ("phone_normalized")`,
  `CREATE INDEX "lead_submissions_real_idx" on "lead_submissions" ("is_real_quality", "created_at")`,
  `CREATE INDEX "lead_submissions_session_idx" on "lead_submissions" ("session_key", "created_at")`,
];

function createTableSql(tableName: string, onDelete: string): string {
  return `CREATE TABLE "${tableName}" ("id" integer primary key autoincrement, "created_at" text default CURRENT_TIMESTAMP not null, "updated_at" text default CURRENT_TIMESTAMP not null, "session_id" integer references "chat_sessions" ("id") on delete ${onDelete}, "session_key" text not null, "channel" text not null, "psid" text not null, "language" text, "customer_profile_name" text, "intent" text not null, "full_name" text not null, "phone" text not null, "phone_normalized" text, "is_moldova_phone" integer default 0 not null, "address" text, "affected_rooms_count" integer, "trigger_user_text" text, "trigger_reasons" text, "source" text not null, "quality_verdict" text default 'unknown' not null, "quality_confidence" real, "quality_reasons" text, "quality_signals" text, "quality_raw" text, "is_real_quality" integer default 0 not null, "submitted_payload" text not null, "preferred_install_date" text, "preferred_install_weekday" text, "preferred_install_time" text, "preferred_install_notes" text, "preferred_install_updated_at" text, "quality_score" integer default 0 not null, "telegram_phase_submitted" integer default 0 not null, "telegram_message_id" text)`;
}

async function rebuild(
  db: Kysely<any>,
  onDelete: "cascade" | "set null",
  withUnique: boolean,
): Promise<void> {
  await sql`DROP TABLE IF EXISTS lead_submissions_new`.execute(db);
  await sql.raw(createTableSql("lead_submissions_new", onDelete)).execute(db);
  await sql
    .raw(
      `INSERT INTO lead_submissions_new (${COLUMNS}) SELECT ${COLUMNS} FROM lead_submissions`,
    )
    .execute(db);
  await sql`DROP TABLE lead_submissions`.execute(db);
  await sql`ALTER TABLE lead_submissions_new RENAME TO lead_submissions`.execute(
    db,
  );
  for (const indexSql of INDEXES) {
    await sql.raw(indexSql).execute(db);
  }
  if (withUnique) {
    await sql
      .raw(
        `CREATE UNIQUE INDEX "lead_submissions_session_id_unique_idx" on "lead_submissions" ("session_id")`,
      )
      .execute(db);
  }
}

export async function up(db: Kysely<any>): Promise<void> {
  // Backfill session_id from the session row matched by session_key.
  await sql`
    UPDATE lead_submissions
    SET session_id = (
      SELECT id FROM chat_sessions
      WHERE chat_sessions.session_key = lead_submissions.session_key
    )
    WHERE session_id IS NULL
      AND EXISTS (
        SELECT 1 FROM chat_sessions
        WHERE chat_sessions.session_key = lead_submissions.session_key
      )
  `.execute(db);

  // Dedupe: keep the latest submission per session, delete older ones.
  await sql`
    DELETE FROM lead_submissions
    WHERE session_id IS NOT NULL
      AND id NOT IN (
        SELECT MAX(id) FROM lead_submissions
        WHERE session_id IS NOT NULL
        GROUP BY session_id
      )
  `.execute(db);

  await rebuild(db, "cascade", true);
}

export async function down(db: Kysely<any>): Promise<void> {
  await rebuild(db, "set null", false);
}
