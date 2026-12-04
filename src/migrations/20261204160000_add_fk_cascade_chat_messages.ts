import { Kysely, sql } from "kysely";

export async function up(db: Kysely<any>): Promise<void> {
  // Clean up any leftover from a previous failed run
  await sql`DROP TABLE IF EXISTS chat_messages_new`.execute(db);

  await sql`
    CREATE TABLE chat_messages_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id INTEGER NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      model_used TEXT,
      created_at TEXT NOT NULL
    )
  `.execute(db);

  // Remove orphaned messages (sessions that no longer exist)
  await sql`
    DELETE FROM chat_messages WHERE session_id NOT IN (SELECT id FROM chat_sessions)
  `.execute(db);

  await sql`
    INSERT INTO chat_messages_new (id, session_id, role, content, model_used, created_at)
    SELECT id, session_id, role, content, model_used, created_at FROM chat_messages
  `.execute(db);

  await sql`DROP TABLE chat_messages`.execute(db);
  await sql`ALTER TABLE chat_messages_new RENAME TO chat_messages`.execute(db);

  await sql`CREATE INDEX idx_chat_messages_session ON chat_messages(session_id, id)`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  // No-op
}
