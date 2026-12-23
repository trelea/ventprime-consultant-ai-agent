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
    // 1 when the inbound user message came from a Page comment webhook (not Messenger).
    is_comment: Generated<number>;
    created_at: Generated<string>;
  };
  // Incoming user media (voice notes first). content_hash is the SHA-256
  // of the file bytes; the R2 object is named incoming-media/<hash>.
  chat_message_media: {
    id: Generated<number>;
    session_id: number;
    chat_message_id: number | null;
    external_mid: string | null;
    media_type: string;
    source_url: string;
    content_hash: string | null;
    mime_type: string | null;
    size_bytes: number | null;
    duration_seconds: number | null;
    language: string | null;
    transcription_model: string | null;
    transcript: string | null;
    // Vision analysis (images first). embedding is a text embedding of
    // description (JSON number[]), same convention as documents.embedding.
    description: string | null;
    visible_text: string | null;
    tags: string | null;
    structured_json: string | null;
    vision_model: string | null;
    embedding: string | null;
    embedding_model: string | null;
    embedding_dim: number | null;
    width: number | null;
    height: number | null;
    status: Generated<string>;
    error: string | null;
    // Telegram delivery of this client photo (see telegramPhase.ts); null
    // until the photo was uploaded to the staff chat or resolved undeliverable.
    telegram_sent_at: string | null;
    telegram_message_id: string | null;
    created_at: Generated<string>;
    updated_at: Generated<string>;
  };
  media_groups: {
    id: Generated<number>;
    slug: string;
    service_slug: string | null;
    created_at: Generated<string>;
    updated_at: Generated<string>;
  };
  media_group_i18n: {
    id: Generated<number>;
    group_id: number;
    language: string;
    title: string;
    description: string;
    tags: string | null;
    content_hash: string;
    embedding: string | null;
    embedding_model: string | null;
    embedding_dim: number | null;
    created_at: Generated<string>;
    updated_at: Generated<string>;
  };
  media_assets: {
    id: Generated<number>;
    group_id: number;
    sha256: string;
    asset_key: string;
    public_url: string;
    media_type: string;
    mime_type: string | null;
    language: string | null;
    created_at: Generated<string>;
    updated_at: Generated<string>;
  };
  chat_session_media_sends: {
    id: Generated<number>;
    session_id: number;
    group_id: number;
    asset_ids: string | null;
    title: string | null;
    reason: string | null;
    score: number | null;
    created_at: Generated<string>;
  };
  lead_submissions: {
    id: Generated<number>;
    created_at: Generated<string>;
    updated_at: Generated<string>;
    session_id: number | null;
    session_key: string;
    channel: string;
    psid: string;
    language: string | null;
    customer_profile_name: string | null;
    intent: string;
    full_name: string;
    phone: string;
    phone_normalized: string | null;
    is_moldova_phone: number;
    address: string | null;
    affected_rooms_count: number | null;
    trigger_user_text: string | null;
    trigger_reasons: string | null;
    source: string;
    quality_verdict: string;
    quality_score: number;
    quality_confidence: number | null;
    quality_reasons: string | null;
    quality_signals: string | null;
    quality_raw: string | null;
    is_real_quality: number;
    submitted_payload: string;
    preferred_install_date: string | null;
    preferred_install_weekday: string | null;
    preferred_install_time: string | null;
    preferred_install_notes: string | null;
    preferred_install_updated_at: string | null;
    conversation_summary_ro: string | null;
    conversation_summary_ru: string | null;
    conversation_summary_en: string | null;
    telegram_phase_submitted: Generated<number>;
    telegram_message_id: string | null;
  };
  page_comment_replies: {
    id: Generated<number>;
    comment_id: string;
    post_id: string | null;
    from_id: string | null;
    language: string | null;
    reply_text: string | null;
    sent_at: Generated<string>;
  };
  page_posts: {
    id: Generated<number>;
    post_id: string;
    data: string;
    fetched_at: Generated<string>;
    created_at: Generated<string>;
    updated_at: Generated<string>;
  };
}

function createDb(): Kysely<Database> {
  return new Kysely<Database>({
    dialect: new LibsqlDialect({
      url: process.env.TURSO_DATABASE_URL as string,
      authToken: process.env.TURSO_AUTH_TOKEN,
    }),
  });
}

let realDb: Kysely<Database> | null = null;

function ensureDb(): Kysely<Database> {
  if (!realDb) realDb = createDb();
  return realDb;
}

// Lazy proxy: importing this module must not require the Turso env to exist
// yet. The Workers entry statically exports the Durable Object class, whose
// import graph includes this module — eager client creation at import time
// crashed worker startup before any fetch handler could set process.env.
// First property access creates the real client from the then-current env.
export const db: Kysely<Database> = new Proxy({} as Kysely<Database>, {
  get(_target, prop) {
    const real = ensureDb();
    const value = Reflect.get(real, prop, real);
    return typeof value === "function" ? value.bind(real) : value;
  },
});

// Cloudflare Workers reuse module scope across requests; libsql keeps request-bound
// internal promises, so recreate the client per request to avoid cross-request errors.
export function resetDb(): void {
  realDb = null;
}

export async function closeDb(): Promise<void> {
  if (realDb) await realDb.destroy();
}
