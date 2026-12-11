### **1. Voice message support in private chats** ✅ done

- Integrate voice message support into private chats.
- Use a transcription model to convert voice messages into text.
  (`microsoft/mai-transcribe-2.5` via OpenRouter, `src/lib/transcription.ts`)
- Store the transcribed text as a regular message within the corresponding chat session.
- Original audio archived in R2 named by content hash (`incoming-media/<sha256>`,
  hash in `chat_message_media.content_hash`), played back via signed `/media/:id` links; 90-day retention purge.

### **2. Media support in private chats** (partial)

- Add support for sending and receiving media files in private chats, including images and videos.
- Done: image/video/file attachments are recorded in `chat_message_media`.
- Done (images): downloaded, archived in R2 by content hash, and analyzed by a
  vision model (`VISION_MODEL`, Flash-class via OpenRouter, `src/lib/vision.ts`).
  Description/OCR/tags/structured facts + a text embedding of the description are
  stored on `chat_message_media` (migration `20261219000000`), and the description
  is injected into the chat as a `<user_media>` block — the same text path as
  voice transcripts (history, lead capture, retrieval). Photo-only messages now
  get a real answer; poor-quality photos trigger a retake request.
- Done (videos): same pipeline with native `video_url` analysis
  (`analyzeVideo`, `VIDEO_MODEL`/`VIDEO_MAX_BYTES`/`VIDEO_TIMEOUT_MS` env,
  25 MB / 120s defaults). Description injected as a `<user_media type="video">`
  block; video-only messages now get a real answer, failed/oversized clips get
  a specific retry message. Audio soundtrack of videos is not transcribed.
  Generic files remain recorded only.
- Done (multi-media bursts): attachments in one message are processed with
  bounded concurrency per type (images 3, audio 2, video 1, files 8; results
  reassembled in attachment order), and the debounce timer defers while media
  for the PSID is still in flight (`pendingMedia`, 90s cap), so Meta's
  separate photo/caption events (~1s apart) merge into ONE turn answered
  with the photo seen. Turn length budget scales per media item
  (`mediaTextLimit`: 4000 + 1300/item, cap 12000) in both length gates.
- Done (Workers durability): turn coordination sits behind a
  `TurnCoordinator` — in-memory implementation for the Node dev server,
  Durable Object per PSID (`src/do/messengerTurn.ts`, SQLite storage +
  alarms) when the `MESSENGER_DO` binding is present; the webhook route
  enqueues to the DO and falls back to inline handling on any DO failure.
  `db` is a lazy proxy so the statically exported DO class cannot crash
  worker startup before env is set.
- Deliberately NOT used on the live path: the OpenRouter Batch API
  (`:batch` models) — async turnaround (minutes to 24h) vs conversational
  latency, for ~50% of ~1¢/item. Candidate only for future offline backfill.
