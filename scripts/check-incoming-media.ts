import "dotenv/config";

import { db } from "../src/db.js";
import {
  contentHashOf,
  parseAttachments,
  processAudioMedia,
  recordIncomingMedia,
  signMediaToken,
  verifyMediaToken,
} from "../src/lib/incomingMedia.js";
import { transcribeAudio } from "../src/lib/transcription.js";
import type { MessengerEvent } from "../src/lib/metaWebhook.js";

// Smoke checks for the incoming-media module without calling real APIs:
//  1. attachment parsing/classification
//  2. idempotent DB insert on (external_mid, source_url)
//  3. signed media-token roundtrip + expiry/tamper rejection
//  4. transcription request/response shaping with a stubbed fetch
// Run: npx tsx scripts/check-incoming-media.ts

let failures = 0;
function check(name: string, ok: boolean, detail?: string): void {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
}

async function main(): Promise<void> {
  // 1. Parsing
  const ev = {
    message: {
      mid: "mid.test.1",
      attachments: [
        { type: "audio", payload: { url: "https://cdn.example/voice.m4a" } },
        { type: "image", payload: { url: "https://cdn.example/photo.jpg" } },
        { type: "sticker", payload: { url: "https://cdn.example/sticker.png" } },
        { type: "video", payload: {} },
      ],
    },
  } as unknown as MessengerEvent;
  const parsed = parseAttachments(ev);
  check(
    "parseAttachments classifies audio/image, ignores sticker + url-less",
    parsed.length === 2 &&
      parsed[0].mediaType === "audio" &&
      parsed[1].mediaType === "image",
    JSON.stringify(parsed),
  );
  check(
    "parseAttachments empty on text-only event",
    parseAttachments({ message: { mid: "m", text: "salut" } } as MessengerEvent).length === 0,
  );

  // 2. Idempotent insert (real DB row, cleaned up afterwards)
  const stamp = `check-${Date.now()}`;
  const url = `https://cdn.example/${stamp}.m4a`;
  const mid = `mid.${stamp}`;
  const first = await recordIncomingMedia({
    sessionId: 0,
    mid,
    mediaType: "audio",
    url,
  }).catch(async () => {
    // session_id 0 violates FK only when FKs are enforced; create a real session if needed.
    const { getOrCreateSession } = await import("../src/lib/sessions.js");
    const sid = await getOrCreateSession(`messenger:check-${stamp}`);
    return recordIncomingMedia({ sessionId: sid, mid, mediaType: "audio", url });
  });
  const second = await recordIncomingMedia({
    sessionId: first.id, // unused on the idempotent path
    mid,
    mediaType: "audio",
    url,
  });
  check("recordIncomingMedia is idempotent on (mid,url)", first.id === second.id, `id=${first.id}`);
  await db.deleteFrom("chat_message_media").where("id", "=", first.id).execute();

  // 3. Token roundtrip
  const token = signMediaToken(42);
  check("media token roundtrip", verifyMediaToken(token) === 42);
  check("media token rejects tamper", verifyMediaToken(token.slice(0, -2) + "xx") === null);
  const expired = signMediaToken(42, -1000);
  check("media token rejects expired", verifyMediaToken(expired) === null);

  // 4. Transcription shaping + content-hash dedupe with stubbed fetch
  const realFetch = globalThis.fetch;
  const fakeAudio = Buffer.from("fake-voice-note-bytes-for-dedupe-test");
  let seenModel = "";
  let seenFileName = "";
  let sttCalls = 0;
  globalThis.fetch = (async (input: any, init: any) => {
    const u = String(input);
    if (u.includes("cdn.example")) {
      const ab = new Uint8Array(fakeAudio.length);
      ab.set(fakeAudio);
      return {
        ok: true,
        status: 200,
        headers: { get: (n: string) => (n.toLowerCase() === "content-type" ? "audio/mp4" : null) },
        arrayBuffer: async () => ab.buffer,
      } as Response;
    }
    if (u.includes("openrouter.ai")) {
      sttCalls++;
      const form = init.body as FormData;
      seenModel = String(form.get("model"));
      const file = form.get("file") as File;
      seenFileName = file?.name ?? "";
      return {
        ok: true,
        status: 200,
        json: async () => ({
          text: "Salut, am mucegai în dormitor.",
          usage: { seconds: 3.2, cost: 0.001 },
        }),
        text: async () => "",
      } as Response;
    }
    return realFetch(input, init);
  }) as any;
  const savedBucket = process.env.R2_BUCKET;
  try {
    const res = await transcribeAudio(Buffer.from("fake-audio-bytes"), "audio/mp4");
    check(
      "transcribeAudio parses text + duration",
      res.text.includes("mucegai") && res.durationSeconds === 3.2,
      JSON.stringify(res),
    );
    check(
      "transcribeAudio sends configured model + .m4a file for audio/mp4",
      seenModel === (process.env.TRANSCRIPTION_MODEL || "microsoft/mai-transcribe-2.5") &&
        seenFileName.endsWith(".m4a"),
      `model=${seenModel} file=${seenFileName}`,
    );
    check(
      "transcribeAudio result carries the model used",
      res.model === seenModel && res.model.length > 0,
      `result.model=${res.model}`,
    );

    // 5. Hash dedupe: identical bytes in a second row reuse the first
    // transcript without a second STT call, and share the content_hash.
    // Storage is disabled for this section so nothing touches real R2.
    delete process.env.R2_BUCKET;
    const { getOrCreateSession, deleteSession } = await import("../src/lib/sessions.js");
    const dedupeKey = `messenger:check-dedupe-${stamp}`;
    const dedupeSessionId = await getOrCreateSession(dedupeKey);
    const urlA = `https://cdn.example/${stamp}-a.m4a`;
    const urlB = `https://cdn.example/${stamp}-b.m4a`;
    const rowA = await recordIncomingMedia({
      sessionId: dedupeSessionId,
      mid: `mid.${stamp}.a`,
      mediaType: "audio",
      url: urlA,
    });
    const rowB = await recordIncomingMedia({
      sessionId: dedupeSessionId,
      mid: `mid.${stamp}.b`,
      mediaType: "audio",
      url: urlB,
    });
    const sttBefore = sttCalls;
    const pA = await processAudioMedia({ mediaId: rowA.id, url: urlA });
    const pB = await processAudioMedia({ mediaId: rowB.id, url: urlB });
    check(
      "hash dedupe: identical audio transcribed once, reused for 2nd row",
      pA.transcript === pB.transcript && sttCalls === sttBefore + 1,
      `sttCalls=${sttCalls - sttBefore} transcript=${JSON.stringify(pA.transcript)}`,
    );
    check(
      "hash dedupe: reused row reports the producing model",
      pB.model === pA.model && pB.model.length > 0,
      `model=${pB.model}`,
    );
    const dbRows = await db
      .selectFrom("chat_message_media")
      .select(["id", "content_hash", "status", "transcription_model"])
      .where("id", "in", [rowA.id, rowB.id])
      .orderBy("id", "asc")
      .execute();
    const expectedHash = contentHashOf(fakeAudio);
    check(
      "hash dedupe: both rows share content_hash=<sha256>, status transcribed, model stored",
      dbRows.length === 2 &&
        dbRows.every(
          (r) =>
            r.content_hash === expectedHash &&
            r.status === "transcribed" &&
            r.transcription_model === pA.model,
        ),
      JSON.stringify(dbRows),
    );
    await deleteSession(dedupeKey).catch(() => {});
  } finally {
    globalThis.fetch = realFetch;
    if (savedBucket !== undefined) process.env.R2_BUCKET = savedBucket;
  }

  await db.destroy();
  if (failures > 0) {
    console.error(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log("\nAll incoming-media checks passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
