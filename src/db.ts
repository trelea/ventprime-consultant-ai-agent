import "dotenv/config";

import { Kysely } from "kysely";
import type { Generated } from "kysely";
import { LibsqlDialect } from "@libsql/kysely-libsql";

export interface Database {
  documents: {
    id: Generated<number>;
    source: string;
    chunk_index: number;
    language: string | null;
    title: string | null;
    content: string;
    content_hash: string;
    embedding: string | null;
    embedding_model: string | null;
    embedding_dim: number | null;
    token_count: number | null;
    created_at: Generated<string>;
    updated_at: Generated<string>;
  };
  chat_sessions: {
    id: Generated<number>;
    session_key: string;
    customer_name: string | null;
    created_at: Generated<string>;
    updated_at: Generated<string>;
  };
  chat_messages: {
    id: Generated<number>;
    session_id: number;
    role: string;
    content: string;
    model_used: string | null;
    created_at: Generated<string>;
  };
}

const url = process.env.TURSO_DATABASE_URL as string;

export const db = new Kysely<Database>({
  dialect: new LibsqlDialect({
    url,
    authToken: process.env.TURSO_AUTH_TOKEN,
  }),
});

export async function closeDb(): Promise<void> {
  await db.destroy();
}
