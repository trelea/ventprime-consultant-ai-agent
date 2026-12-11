import "dotenv/config";

import { db } from "../src/db.js";
import {
  buildUserMediaBlock,
  contentHashOf,
  mediaTextLimit,
  parseAttachments,
  processAudioMedia,
  processImageMedia,
  processVideoMedia,
  recordIncomingMedia,
  signMediaToken,
  stripUserMediaBlocks,
  verifyMediaToken,
} from "../src/lib/incomingMedia.js";
import { transcribeAudio } from "../src/lib/transcription.js";
import {
  analyzeImage,
  analyzeVideo,
  getVideoModel,
  getVisionModel,
} from "../src/lib/vision.js";
import { getEmbeddingModel } from "../src/lib/embeddings.js";
import type { MessengerEvent } from "../src/lib/metaWebhook.js";
import {
  getTurnCoordinator,
  setTurnFireHandler,
  type TakenBuffer,
} from "../src/state/messengerState.js";

// Smoke checks for the incoming-media module without calling real APIs:
//  1. attachment parsing/classification
//  2. idempotent DB insert on (external_mid, source_url)
//  3. signed media-token roundtrip + expiry/tamper rejection
//  4. transcription request/response shaping with a stubbed fetch
//  5. vision request shaping, image hash dedupe + persistence, failure path
//  6. video_url shaping, video hash dedupe + persistence, failure path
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
        { type: "video", payload: { url: "https://cdn.example/clip.mp4" } },
        {
          type: "sticker",
          payload: { url: "https://cdn.example/sticker.png" },
        },
        { type: "video", payload: {} },
      ],
    },
  } as unknown as MessengerEvent;
  const parsed = parseAttachments(ev);
  check(
    "parseAttachments classifies audio/image/video, ignores sticker + url-less",
    parsed.length === 3 &&
      parsed[0].mediaType === "audio" &&
      parsed[1].mediaType === "image" &&
      parsed[2].mediaType === "video",
    JSON.stringify(parsed),
  );
  check(
    "parseAttachments empty on text-only event",
    parseAttachments({ message: { mid: "m", text: "salut" } } as MessengerEvent)
      .length === 0,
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
    return recordIncomingMedia({
      sessionId: sid,
      mid,
      mediaType: "audio",
      url,
    });
  });
  const second = await recordIncomingMedia({
    sessionId: first.id, // unused on the idempotent path
    mid,
    mediaType: "audio",
    url,
  });
  check(
    "recordIncomingMedia is idempotent on (mid,url)",
    first.id === second.id,
    `id=${first.id}`,
  );
  await db
    .deleteFrom("chat_message_media")
    .where("id", "=", first.id)
    .execute();

  // 3. Token roundtrip
  const token = signMediaToken(42);
  check("media token roundtrip", verifyMediaToken(token) === 42);
  check(
    "media token rejects tamper",
    verifyMediaToken(token.slice(0, -2) + "xx") === null,
  );
  const expired = signMediaToken(42, -1000);
  check("media token rejects expired", verifyMediaToken(expired) === null);

  // 4. Transcription shaping + content-hash dedupe with stubbed fetch
  const realFetch = globalThis.fetch;
  const fakeAudio = Buffer.from("fake-voice-note-bytes-for-dedupe-test");
  const fakeImage = Buffer.from("fake-jpeg-bytes-for-vision-test");
  const fakeImageFail = Buffer.from("fake-jpeg-bytes-that-fail-vision");
  const fakeVideo = Buffer.from("fake-mp4-bytes-for-video-test");
  const fakeVideoFail = Buffer.from("fake-mp4-bytes-that-fail-vision");
  let seenModel = "";
  let seenFileName = "";
  let sttCalls = 0;
  let visionCalls = 0;
  let visionShouldFail = false;
  let visionFailStatus = 500;
  let seenVisionBody: any = null;
  const visionPayload = {
    description:
      "Black mold patches cover the upper corner of the bedroom wall near the ceiling, spreading down toward the window frame. The paint is peeling around the affected area.",
    visible_text: "",
    tags: ["mold", "corner", "bedroom"],
    scene_type: "moldy_corner",
    facts: {
      mold_present: true,
      mold_location: "upper wall corner near ceiling",
      mold_extent: "moderate patch",
      mold_severity: "moderate",
    },
    image_quality: "good",
    uncertainty: [] as string[],
  };
  globalThis.fetch = (async (input: any, init: any) => {
    const u = String(input);
    if (u.includes("cdn.example")) {
      const isImage = /\.jpe?g|fail\.jpg/.test(u);
      const isVideo = /\.mp4$/.test(u);
      const bytes = u.includes("fail.jpg")
        ? fakeImageFail
        : u.includes("fail.mp4")
          ? fakeVideoFail
          : isVideo
            ? fakeVideo
            : isImage
              ? fakeImage
              : fakeAudio;
      const ab = new Uint8Array(bytes.length);
      ab.set(bytes);
      return {
        ok: true,
        status: 200,
        headers: {
          get: (n: string) =>
            n.toLowerCase() === "content-type"
              ? isVideo
                ? "video/mp4"
                : isImage
                  ? "image/jpeg"
                  : "audio/mp4"
              : null,
        },
        arrayBuffer: async () => ab.buffer,
      } as Response;
    }
    if (u.includes("openrouter.ai") && u.includes("/embeddings")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [{ embedding: [0.1, 0.2, 0.3], index: 0 }],
          usage: { total_tokens: 5 },
        }),
        text: async () => "",
      } as Response;
    }
    if (u.includes("openrouter.ai") && u.includes("/chat/completions")) {
      visionCalls++;
      seenVisionBody = JSON.parse(String(init.body));
      if (visionShouldFail) {
        return {
          ok: false,
          status: visionFailStatus,
          json: async () => ({}),
          text: async () => "vision boom",
        } as Response;
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content: JSON.stringify(visionPayload) } }],
          usage: { prompt_tokens: 10, completion_tokens: 20 },
        }),
        text: async () => "",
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
    const res = await transcribeAudio(
      Buffer.from("fake-audio-bytes"),
      "audio/mp4",
    );
    check(
      "transcribeAudio parses text + duration",
      res.text.includes("mucegai") && res.durationSeconds === 3.2,
      JSON.stringify(res),
    );
    check(
      "transcribeAudio sends configured model + .m4a file for audio/mp4",
      seenModel ===
        (process.env.TRANSCRIPTION_MODEL || "microsoft/mai-transcribe-2.5") &&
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
    const { getOrCreateSession, deleteSession } =
      await import("../src/lib/sessions.js");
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

    // 6. Vision request shaping + JSON normalization
    const visionRes = await analyzeImage(fakeImage, "image/jpeg");
    const visionContent = seenVisionBody?.messages?.[0]?.content ?? [];
    check(
      "analyzeImage parses description/tags/quality from JSON",
      visionRes.description.includes("mold") &&
        visionRes.tags.includes("mold") &&
        visionRes.structured.image_quality === "good" &&
        (visionRes.structured.facts as any)?.mold_severity === "moderate",
      JSON.stringify(visionRes).slice(0, 200),
    );
    check(
      "analyzeImage sends configured model + image_url data URL (detail high)",
      seenVisionBody?.model === getVisionModel() &&
        visionContent[0]?.type === "text" &&
        String(visionContent[0]?.text ?? "").includes("mold") &&
        visionContent[1]?.type === "image_url" &&
        String(visionContent[1]?.image_url?.url ?? "").startsWith(
          "data:image/jpeg;base64,",
        ) &&
        visionContent[1]?.image_url?.detail === "high" &&
        Number(seenVisionBody?.max_tokens) >= 4000,
      `model=${seenVisionBody?.model} max_tokens=${seenVisionBody?.max_tokens}`,
    );

    // 7. Image hash dedupe: identical bytes analyzed once, description +
    // text embedding persisted on both rows; reuse path never re-pays.
    delete process.env.R2_BUCKET;
    const imgKey = `messenger:check-vision-${stamp}`;
    const imgSessionId = await getOrCreateSession(imgKey);
    const urlIA = `https://cdn.example/${stamp}-ia.jpg`;
    const urlIB = `https://cdn.example/${stamp}-ib.jpg`;
    const rowIA = await recordIncomingMedia({
      sessionId: imgSessionId,
      mid: `mid.${stamp}.ia`,
      mediaType: "image",
      url: urlIA,
    });
    const rowIB = await recordIncomingMedia({
      sessionId: imgSessionId,
      mid: `mid.${stamp}.ib`,
      mediaType: "image",
      url: urlIB,
    });
    const visionBefore = visionCalls;
    const pIA = await processImageMedia({ mediaId: rowIA.id, url: urlIA });
    const pIB = await processImageMedia({ mediaId: rowIB.id, url: urlIB });
    check(
      "hash dedupe: identical image analyzed once, reused for 2nd row",
      pIA.description === pIB.description &&
        pIA.model === pIB.model &&
        visionCalls === visionBefore + 1,
      `visionCalls=${visionCalls - visionBefore} model=${pIB.model}`,
    );
    const imgRows = await db
      .selectFrom("chat_message_media")
      .select([
        "id",
        "content_hash",
        "status",
        "vision_model",
        "description",
        "embedding",
        "embedding_model",
        "embedding_dim",
        "structured_json",
        "tags",
      ])
      .where("id", "in", [rowIA.id, rowIB.id])
      .orderBy("id", "asc")
      .execute();
    const expectedImgHash = contentHashOf(fakeImage);
    check(
      "hash dedupe: both rows analyzed, share hash/description, embedding stored",
      imgRows.length === 2 &&
        imgRows.every(
          (r) =>
            r.content_hash === expectedImgHash &&
            r.status === "analyzed" &&
            r.vision_model === pIA.model &&
            (r.description ?? "").includes("mold") &&
            JSON.parse(r.embedding ?? "[]").length === 3 &&
            r.embedding_model === getEmbeddingModel() &&
            r.embedding_dim === 3,
        ),
      JSON.stringify(
        imgRows.map((r) => ({
          id: r.id,
          status: r.status,
          dim: r.embedding_dim,
        })),
      ),
    );
    const callsBeforeReuse = visionCalls;
    const reused = await processImageMedia({
      mediaId: rowIA.id,
      url: urlIA,
      existingDescription: pIA.description,
      existingContentHash: expectedImgHash,
      existingVisionModel: pIA.model,
      existingVisibleText: pIA.visibleText,
      existingTags: JSON.stringify(pIA.tags),
      existingStructuredJson: JSON.stringify(pIA.structured),
    });
    check(
      "existing description reuse: no second vision call",
      reused.description === pIA.description &&
        visionCalls === callsBeforeReuse,
    );

    // 8. <user_media> block builder: shape, quality flag, truncation
    const block = buildUserMediaBlock({
      mediaType: "image",
      mediaId: rowIA.id,
      description: pIA.description,
      visibleText: pIA.visibleText,
      structured: pIA.structured,
    });
    check(
      "buildUserMediaBlock wraps description in <user_media>",
      block.includes(`<user_media type="image" media_id="${rowIA.id}">`) &&
        block.includes("Description: Black mold") &&
        block.trimEnd().endsWith("</user_media>"),
    );
    const poorBlock = buildUserMediaBlock({
      mediaType: "image",
      mediaId: rowIA.id,
      description: "x".repeat(3000),
      structured: {
        image_quality: "blurry",
        uncertainty: ["extent of mold"],
      },
    });
    check(
      "buildUserMediaBlock flags poor quality + uncertainty, truncates",
      poorBlock.includes("Image quality: blurry") &&
        poorBlock.includes("Not determinable") &&
        poorBlock.length < 1600,
      `len=${poorBlock.length}`,
    );
    check(
      "stripUserMediaBlocks removes description, keeps caption (photo-only -> empty)",
      stripUserMediaBlocks(`vreau instalare ${block}`).trim() ===
        "vreau instalare" && stripUserMediaBlocks(block).trim() === "",
    );
    check(
      "mediaTextLimit scales per media item and caps at 12000",
      mediaTextLimit(0) === 4000 &&
        mediaTextLimit(1) === 4000 &&
        mediaTextLimit(3) === 6600 &&
        mediaTextLimit(20) === 12000,
      `1->${mediaTextLimit(1)} 3->${mediaTextLimit(3)} 20->${mediaTextLimit(20)}`,
    );
    const longUncertaintyBlock = buildUserMediaBlock({
      mediaType: "image",
      mediaId: 1,
      description: "x",
      structured: { uncertainty: ["u".repeat(600)] },
    });
    check(
      "buildUserMediaBlock caps the uncertainty line at 300 chars",
      !longUncertaintyBlock.includes("u".repeat(301)),
      `len=${longUncertaintyBlock.length}`,
    );

    // 9. Vision failure: row marked failed with vision: error, throws
    const urlIF = `https://cdn.example/${stamp}-fail.jpg`;
    const rowIF = await recordIncomingMedia({
      sessionId: imgSessionId,
      mid: `mid.${stamp}.ifail`,
      mediaType: "image",
      url: urlIF,
    });
    visionShouldFail = true;
    let visionThrew = false;
    try {
      await processImageMedia({ mediaId: rowIF.id, url: urlIF });
    } catch {
      visionThrew = true;
    }
    visionShouldFail = false;
    const failRow = await db
      .selectFrom("chat_message_media")
      .select(["status", "error", "vision_model"])
      .where("id", "=", rowIF.id)
      .executeTakeFirst();
    check(
      "vision failure marks row failed (vision: error, model persisted)",
      visionThrew &&
        failRow?.status === "failed" &&
        String(failRow?.error ?? "").startsWith("vision:") &&
        failRow?.vision_model === getVisionModel(),
      JSON.stringify(failRow),
    );
    await deleteSession(imgKey).catch(() => {});

    // 10. Video: request shaping (video_url data URL) + hash dedupe +
    // persistence + reuse + failure (mirrors sections 6-9 for images)
    seenVisionBody = null;
    const videoRes = await analyzeVideo(fakeVideo, "video/mp4");
    const videoContent = seenVisionBody?.messages?.[0]?.content ?? [];
    check(
      "analyzeVideo parses description/tags/quality from JSON",
      videoRes.description.includes("mold") &&
        videoRes.tags.includes("mold") &&
        (videoRes.structured.facts as any)?.mold_severity === "moderate",
      JSON.stringify(videoRes).slice(0, 200),
    );
    check(
      "analyzeVideo sends configured video model + video_url data URL",
      seenVisionBody?.model === getVideoModel() &&
        videoContent[0]?.type === "text" &&
        videoContent[1]?.type === "video_url" &&
        String(videoContent[1]?.video_url?.url ?? "").startsWith(
          "data:video/mp4;base64,",
        ) &&
        Number(seenVisionBody?.max_tokens) >= 4000,
      `model=${seenVisionBody?.model} max_tokens=${seenVisionBody?.max_tokens}`,
    );

    delete process.env.R2_BUCKET;
    const vidKey = `messenger:check-video-${stamp}`;
    const vidSessionId = await getOrCreateSession(vidKey);
    const urlVA = `https://cdn.example/${stamp}-va.mp4`;
    const urlVB = `https://cdn.example/${stamp}-vb.mp4`;
    const rowVA = await recordIncomingMedia({
      sessionId: vidSessionId,
      mid: `mid.${stamp}.va`,
      mediaType: "video",
      url: urlVA,
    });
    const rowVB = await recordIncomingMedia({
      sessionId: vidSessionId,
      mid: `mid.${stamp}.vb`,
      mediaType: "video",
      url: urlVB,
    });
    const visionBeforeVid = visionCalls;
    const pVA = await processVideoMedia({ mediaId: rowVA.id, url: urlVA });
    const pVB = await processVideoMedia({ mediaId: rowVB.id, url: urlVB });
    check(
      "hash dedupe: identical video analyzed once, reused for 2nd row",
      pVA.description === pVB.description &&
        pVA.model === pVB.model &&
        visionCalls === visionBeforeVid + 1,
      `visionCalls=${visionCalls - visionBeforeVid} model=${pVB.model}`,
    );
    const vidRows = await db
      .selectFrom("chat_message_media")
      .select([
        "id",
        "content_hash",
        "status",
        "vision_model",
        "description",
        "embedding",
        "embedding_model",
        "embedding_dim",
      ])
      .where("id", "in", [rowVA.id, rowVB.id])
      .orderBy("id", "asc")
      .execute();
    const expectedVidHash = contentHashOf(fakeVideo);
    check(
      "hash dedupe: both video rows analyzed, share hash/description, embedding stored",
      vidRows.length === 2 &&
        vidRows.every(
          (r) =>
            r.content_hash === expectedVidHash &&
            r.status === "analyzed" &&
            r.vision_model === pVA.model &&
            (r.description ?? "").includes("mold") &&
            JSON.parse(r.embedding ?? "[]").length === 3 &&
            r.embedding_model === getEmbeddingModel() &&
            r.embedding_dim === 3,
        ),
      JSON.stringify(
        vidRows.map((r) => ({
          id: r.id,
          status: r.status,
          dim: r.embedding_dim,
        })),
      ),
    );
    const vidCallsBeforeReuse = visionCalls;
    const reusedVid = await processVideoMedia({
      mediaId: rowVA.id,
      url: urlVA,
      existingDescription: pVA.description,
      existingContentHash: expectedVidHash,
      existingVisionModel: pVA.model,
      existingVisibleText: pVA.visibleText,
      existingTags: JSON.stringify(pVA.tags),
      existingStructuredJson: JSON.stringify(pVA.structured),
    });
    check(
      "existing video description reuse: no second vision call",
      reusedVid.description === pVA.description &&
        visionCalls === vidCallsBeforeReuse,
    );
    const vidBlock = buildUserMediaBlock({
      mediaType: "video",
      mediaId: rowVA.id,
      description: pVA.description,
      visibleText: "MUCEGAI",
      structured: pVA.structured,
    });
    check(
      "buildUserMediaBlock labels video blocks + video visible-text line",
      vidBlock.includes(`<user_media type="video" media_id="${rowVA.id}">`) &&
        vidBlock.includes("[Video sent by the user.") &&
        vidBlock.includes("Visible text in video: MUCEGAI"),
    );

    // 11. Video failure: row marked failed with vision: error, throws
    const urlVF = `https://cdn.example/${stamp}-fail.mp4`;
    const rowVF = await recordIncomingMedia({
      sessionId: vidSessionId,
      mid: `mid.${stamp}.vfail`,
      mediaType: "video",
      url: urlVF,
    });
    visionShouldFail = true;
    let videoThrew = false;
    try {
      await processVideoMedia({ mediaId: rowVF.id, url: urlVF });
    } catch {
      videoThrew = true;
    }
    visionShouldFail = false;
    const vidFailRow = await db
      .selectFrom("chat_message_media")
      .select(["status", "error", "vision_model"])
      .where("id", "=", rowVF.id)
      .executeTakeFirst();
    check(
      "video failure marks row failed (vision: error, model persisted)",
      videoThrew &&
        vidFailRow?.status === "failed" &&
        String(vidFailRow?.error ?? "").startsWith("vision:") &&
        vidFailRow?.vision_model === getVideoModel(),
      JSON.stringify(vidFailRow),
    );
    // 12. 402 billing errors are NOT retried: an immediate retry can never
    // pass the balance gate, it only doubles log noise (500s still retry once)
    visionFailStatus = 402;
    visionShouldFail = true;
    const callsBefore402Vid = visionCalls;
    let threw402Vid = false;
    try {
      await analyzeVideo(fakeVideoFail, "video/mp4");
    } catch {
      threw402Vid = true;
    }
    const vid402Calls = visionCalls - callsBefore402Vid;
    const callsBefore402Img = visionCalls;
    let threw402Img = false;
    try {
      await analyzeImage(fakeImageFail, "image/jpeg");
    } catch {
      threw402Img = true;
    }
    const img402Calls = visionCalls - callsBefore402Img;
    visionShouldFail = false;
    visionFailStatus = 500;
    check(
      "402 billing error: no retry for video or image (exactly 1 call each)",
      threw402Vid && vid402Calls === 1 && threw402Img && img402Calls === 1,
      `videoCalls=${vid402Calls} imageCalls=${img402Calls}`,
    );
    await deleteSession(vidKey).catch(() => {});

    // 13. Memory turn coordinator (Node dev path): two enqueues merge into
    // one buffered turn, the fire handler takes it once, both done
    // promises settle (first on reset, second on take)
    const coord = getTurnCoordinator();
    let firedTaken: TakenBuffer | null = null;
    setTurnFireHandler(async (psid, c) => {
      firedTaken = await c.takeBuffer(psid);
      firedTaken?.settle();
    });
    const done1 = coord.enqueueText(
      "psid-coord-test",
      { text: "unu", mediaIds: [11] },
      15,
    );
    const done2 = coord.enqueueText(
      "psid-coord-test",
      { text: "doi", mediaIds: [22] },
      15,
    );
    const peeked = await coord.peekBuffer("psid-coord-test");
    await done1;
    await new Promise((r) => setTimeout(r, 120));
    await done2;
    check(
      "memory coordinator: burst merges, fires once, settles both waiters",
      peeked?.texts.join(" ") === "unu doi" &&
        peeked?.mediaLinks.length === 2 &&
        firedTaken?.snapshot.texts.join(" ") === "unu doi" &&
        (await coord.peekBuffer("psid-coord-test")) === null,
      `texts=${JSON.stringify(firedTaken?.snapshot.texts)}`,
    );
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
