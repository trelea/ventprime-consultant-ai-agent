import "dotenv/config";

import { db } from "../src/db.js";
import {
  editTelegramMessage,
  sendTelegramDocument,
  sendTelegramMediaGroup,
  sendTelegramMessage,
  sendTelegramPhoto,
} from "../src/lib/telegram.js";
import {
  reclaimStaleTelegramClaims,
  sendUnsentLeadImages,
} from "../src/lib/telegramPhase.js";
import { errInfo } from "../src/lib/utils.js";
import { contentHashOf, objectKeyForHash } from "../src/lib/incomingMedia.js";
import {
  deleteIncomingObject,
  isIncomingStorageEnabled,
  putIncomingObject,
} from "../src/lib/storage.js";
import { deleteSession, getOrCreateSession } from "../src/lib/sessions.js";

// Smoke checks for Telegram client-photo delivery:
//  1. sendPhoto/sendMediaGroup/sendDocument request shaping (stubbed fetch)
//  2. >10MB photo guard in telegram.ts
//  3. sendUnsentLeadImages integration against the real DB with test objects
//     in R2: album of distinct photos, duplicate-hash rows marked once,
//     second pass sends nothing, missing-bytes row resolved without sending.
//  4. Transient-failure retry (fetch TypeError / HTTP 500 retried, HTTP 401
//     not retried, exhaustion after 3 attempts) + edit "not modified".
//  5. errInfo surfaces err.cause code.
//  6. Stale-claim reclaim: claimed rows older than 15min -> pending again.
// Run: npx tsx scripts/check-telegram-media.ts   (needs migrate:up applied)

let failures = 0;
function check(name: string, ok: boolean, detail?: string): void {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
}

interface CapturedCall {
  url: string;
  form: FormData | null;
}

const calls: CapturedCall[] = [];
let nextMessageId = 1000;
// Failure injection for the retry checks (section 4).
let failFetchesLeft = 0;
let failStatusLeft = 0;
let failStatusCode = 500;
let failStatusBody = "";

async function main(): Promise<void> {
  const savedToken = process.env.TELEGRAM_BOT_TOKEN;
  const savedChat = process.env.TELEGRAM_CHAT_ID;
  process.env.TELEGRAM_BOT_TOKEN = "test-token";
  process.env.TELEGRAM_CHAT_ID = "12345";

  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init: any) => {
    const url = String(input);
    if (!url.includes("api.telegram.org")) return realFetch(input, init);
    const form = init?.body instanceof FormData ? (init.body as FormData) : null;
    calls.push({ url, form });
    if (failFetchesLeft > 0) {
      failFetchesLeft--;
      const cause: any = new Error("socket hang up");
      cause.code = "UND_ERR_SOCKET";
      throw Object.assign(new TypeError("fetch failed"), { cause });
    }
    if (failStatusLeft > 0) {
      failStatusLeft--;
      return {
        ok: false,
        status: failStatusCode,
        json: async () => ({ ok: false, error_code: failStatusCode }),
        text: async () => failStatusBody,
      } as Response;
    }
    const method = url.split("/").pop();
    let result: any = { message_id: nextMessageId++ };
    if (method === "sendMediaGroup" && form) {
      const media = JSON.parse(String(form.get("media") || "[]"));
      result = media.map(() => ({ message_id: nextMessageId++ }));
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, result }),
      text: async () => "",
    } as Response;
  }) as any;

  const jpegA = Buffer.from("fake-jpeg-bytes-A-for-telegram-test");
  const jpegB = Buffer.from("fake-jpeg-bytes-B-for-telegram-test");
  const fileOf = (form: FormData | null, name: string) =>
    form?.get(name) as File | null;

  try {
    // 1. Single photo shaping
    calls.length = 0;
    const photoMid = await sendTelegramPhoto(
      { bytes: new Uint8Array(jpegA), filename: "photo-1.jpg", contentType: "image/jpeg" },
      { caption: "cap one", replyToMessageId: "4242" },
    );
    const photoForm = calls[0]?.form;
    check(
      "sendPhoto: chat/caption/reply/photo file, returns message_id",
      calls.length === 1 &&
        calls[0].url.endsWith("/sendPhoto") &&
        String(photoForm?.get("chat_id")) === "12345" &&
        String(photoForm?.get("caption")) === "cap one" &&
        String(photoForm?.get("reply_to_message_id")) === "4242" &&
        fileOf(photoForm, "photo")?.name === "photo-1.jpg" &&
        fileOf(photoForm, "photo")?.size === jpegA.length &&
        !!photoMid,
      `mid=${photoMid}`,
    );

    // 2. Media group shaping
    calls.length = 0;
    const groupMids = await sendTelegramMediaGroup(
      [
        { bytes: new Uint8Array(jpegA), filename: "a.jpg", contentType: "image/jpeg" },
        { bytes: new Uint8Array(jpegB), filename: "b.jpg", contentType: "image/jpeg" },
      ],
      { caption: "album cap", replyToMessageId: "4242" },
    );
    const groupForm = calls[0]?.form;
    const mediaJson = JSON.parse(String(groupForm?.get("media") || "[]"));
    check(
      "sendMediaGroup: attach:// items, caption on first only, ordered ids",
      calls.length === 1 &&
        calls[0].url.endsWith("/sendMediaGroup") &&
        mediaJson.length === 2 &&
        mediaJson[0].media === "attach://photo0" &&
        mediaJson[0].caption === "album cap" &&
        mediaJson[1].media === "attach://photo1" &&
        !("caption" in mediaJson[1]) &&
        fileOf(groupForm, "photo0")?.size === jpegA.length &&
        fileOf(groupForm, "photo1")?.size === jpegB.length &&
        groupMids.length === 2 &&
        groupMids[0] !== groupMids[1],
      JSON.stringify(mediaJson),
    );

    // 3. >10MB guard + document fallback shaping
    let guardThrew = false;
    try {
      await sendTelegramPhoto({
        bytes: new Uint8Array(10_000_001),
        filename: "big.jpg",
        contentType: "image/jpeg",
      });
    } catch {
      guardThrew = true;
    }
    calls.length = 0;
    const docMid = await sendTelegramDocument(
      { bytes: new Uint8Array(10_000_001), filename: "big.jpg", contentType: "image/jpeg" },
      { caption: "big doc" },
    );
    check(
      "sendPhoto rejects >10MB before fetch; sendDocument carries it",
      guardThrew &&
        calls.length === 1 &&
        calls[0].url.endsWith("/sendDocument") &&
        fileOf(calls[0].form, "document")?.size === 10_000_001 &&
        !!docMid,
    );

    // 4. Integration: sendUnsentLeadImages against real DB (+ real R2 bytes)
    if (!isIncomingStorageEnabled()) {
      check("integration section", true, "skipped — R2 storage not configured");
    } else {
      const stamp = Date.now();
      const sessionKey = `messenger:check-tgmedia-${stamp}`;
      const sessionDbId = await getOrCreateSession(sessionKey);
      const hashA = contentHashOf(jpegA);
      const hashB = contentHashOf(jpegB);
      const hashMissing = contentHashOf(Buffer.from(`missing-${stamp}`));
      await putIncomingObject(objectKeyForHash(hashA), jpegA, "image/jpeg");
      await putIncomingObject(objectKeyForHash(hashB), jpegB, "image/jpeg");
      await deleteIncomingObject(objectKeyForHash(hashMissing));
      let ids: number[] = [];
      try {
        const insertImage = async (hash: string, mid: string) => {
          const row = await db
            .insertInto("chat_message_media")
            .values({
              session_id: sessionDbId,
              chat_message_id: null,
              external_mid: mid,
              media_type: "image",
              source_url: `https://cdn.example/${mid}.jpg`,
              content_hash: hash,
              mime_type: "image/jpeg",
              size_bytes: jpegA.length,
              status: "analyzed",
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            } as any)
            .returning("id")
            .executeTakeFirstOrThrow();
          ids.push(Number(row.id));
          return Number(row.id);
        };
        await insertImage(hashA, `mid.tg.${stamp}.a`);
        await insertImage(hashA, `mid.tg.${stamp}.dup`); // duplicate bytes
        await insertImage(hashB, `mid.tg.${stamp}.b`);
        await insertImage(hashMissing, `mid.tg.${stamp}.missing`);

        const fakeLead: any = {
          id: 999_999,
          session_id: sessionDbId,
          session_key: sessionKey,
          full_name: "Test Client",
          phone: "+37360000000",
        };

        calls.length = 0;
        const sent1 = await sendUnsentLeadImages(fakeLead, {
          replyToMessageId: "4242",
        });
        const groupCalls = calls.filter((c) => c.url.endsWith("/sendMediaGroup"));
        const albumMedia = groupCalls[0]?.form
          ? JSON.parse(String(groupCalls[0].form.get("media") || "[]"))
          : [];
        check(
          "integration: 2 distinct photos as one album (dup hash sent once), missing resolved",
          sent1 === 2 &&
            groupCalls.length === 1 &&
            calls.length === 1 &&
            albumMedia.length === 2 &&
            String(albumMedia[0]?.caption || "").includes("Lead #999999") &&
            String(groupCalls[0].form?.get("reply_to_message_id")) === "4242",
          `sent=${sent1} calls=${calls.length} media=${JSON.stringify(albumMedia)}`,
        );

        const marked = await db
          .selectFrom("chat_message_media")
          .select(["id", "telegram_sent_at", "telegram_message_id"])
          .where("id", "in", ids)
          .execute();
        check(
          "integration: all rows marked telegram_sent_at (missing row resolved, no message_id)",
          marked.length === 4 &&
            marked.every((r) => !!r.telegram_sent_at) &&
            marked.filter((r) => !!r.telegram_message_id).length === 3,
          JSON.stringify(marked),
        );

        calls.length = 0;
        const sent2 = await sendUnsentLeadImages(fakeLead, {
          replyToMessageId: "4242",
        });
        check(
          "integration: second pass sends nothing (idempotent)",
          sent2 === 0 && calls.length === 0,
          `sent=${sent2} calls=${calls.length}`,
        );
      } finally {
        await deleteSession(sessionKey).catch(() => {});
        await deleteIncomingObject(objectKeyForHash(hashA)).catch(() => {});
        await deleteIncomingObject(objectKeyForHash(hashB)).catch(() => {});
      }
    }

    // 4. Transient-failure retry (2026-12-20 "fetch failed" incident)
    try {
      calls.length = 0;
      failFetchesLeft = 1;
      const retryMid = await sendTelegramMessage("retry me");
      check(
        "retry: fetch TypeError once, then success -> message_id, 2 calls",
        calls.length === 2 && calls[1].url.endsWith("/sendMessage") && !!retryMid,
        `calls=${calls.length} mid=${retryMid}`,
      );

      calls.length = 0;
      failStatusLeft = 1;
      failStatusCode = 500;
      failStatusBody = "upstream error";
      const after500 = await sendTelegramMessage("retry on 500");
      check(
        "retry: HTTP 500 once, then success -> 2 calls",
        calls.length === 2 && !!after500,
        `calls=${calls.length}`,
      );

      calls.length = 0;
      failStatusLeft = 5;
      failStatusCode = 401;
      failStatusBody = "Unauthorized";
      let threw401 = false;
      try {
        await sendTelegramMessage("do not retry me");
      } catch (e) {
        threw401 = /401/.test(e instanceof Error ? e.message : String(e));
      } finally {
        failStatusLeft = 0;
      }
      check(
        "retry: HTTP 401 is definitive -> throws immediately, 1 call",
        threw401 && calls.length === 1,
        `calls=${calls.length}`,
      );

      calls.length = 0;
      failFetchesLeft = 99;
      let exhausted = false;
      try {
        await sendTelegramMessage("always fails");
      } catch {
        exhausted = true;
      } finally {
        failFetchesLeft = 0;
      }
      check(
        "retry: persistent fetch failure -> throws after 3 attempts",
        exhausted && calls.length === 3,
        `calls=${calls.length}`,
      );

      calls.length = 0;
      failStatusLeft = 1;
      failStatusCode = 400;
      failStatusBody =
        '{"ok":false,"error_code":400,"description":"Bad Request: message is not modified"}';
      const notModified = await editTelegramMessage("777", "same text");
      check(
        "edit: 'message is not modified' still treated as success, 1 call",
        notModified === true && calls.length === 1,
        `calls=${calls.length}`,
      );
    } finally {
      failFetchesLeft = 0;
      failStatusLeft = 0;
    }

    // 5. errInfo surfaces the cause code (was: opaque "fetch failed")
    {
      const cause: any = new Error("socket hang up");
      cause.code = "UND_ERR_SOCKET";
      const wrapped = Object.assign(new TypeError("fetch failed"), { cause });
      const info = errInfo(wrapped) as any;
      check(
        "errInfo: cause name/message/code included",
        info.cause?.code === "UND_ERR_SOCKET" &&
          info.cause?.message === "socket hang up",
        JSON.stringify(info.cause ?? null),
      );
    }

    // 6. Stale-claim reclaim against the real DB (cloned lead rows, cleaned up)
    {
      const existing: any = await db
        .selectFrom("lead_submissions")
        .selectAll()
        .orderBy("id", "desc")
        .limit(1)
        .executeTakeFirst();
      if (!existing) {
        check("stale-claim reclaim", true, "skipped — no lead rows in DB");
      } else {
        const stamp = Date.now();
        const base = { ...existing };
        delete base.id;
        const claimedIds: number[] = [];
        const insertClaim = async (label: string, updatedAt: string) => {
          const row: any = await db
            .insertInto("lead_submissions")
            .values({
              ...base,
              session_id: null,
              session_key: `messenger:check-reclaim-${stamp}-${label}`,
              telegram_phase_submitted: 2,
              created_at: new Date().toISOString(),
              updated_at: updatedAt,
            } as any)
            .returning("id")
            .executeTakeFirstOrThrow();
          claimedIds.push(Number(row.id));
          return Number(row.id);
        };
        const oldId = await insertClaim(
          "old",
          new Date(Date.now() - 60 * 60_000).toISOString(),
        );
        const freshId = await insertClaim(
          "fresh",
          new Date().toISOString(),
        );
        try {
          await reclaimStaleTelegramClaims();
          const rows = await db
            .selectFrom("lead_submissions")
            .select(["id", "telegram_phase_submitted"])
            .where("id", "in", claimedIds)
            .execute();
          const byId = new Map(rows.map((r: any) => [Number(r.id), Number(r.telegram_phase_submitted)]));
          check(
            "stale-claim reclaim: 60min-old claim -> pending (0), fresh claim kept (2)",
            byId.get(oldId) === 0 && byId.get(freshId) === 2,
            JSON.stringify(rows),
          );
        } finally {
          await db
            .deleteFrom("lead_submissions")
            .where("id", "in", claimedIds)
            .execute()
            .catch(() => {});
        }
      }
    }
  } finally {
    globalThis.fetch = realFetch;
    if (savedToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = savedToken;
    if (savedChat === undefined) delete process.env.TELEGRAM_CHAT_ID;
    else process.env.TELEGRAM_CHAT_ID = savedChat;
  }

  await db.destroy();
  if (failures > 0) {
    console.error(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log("\nAll telegram-media checks passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
