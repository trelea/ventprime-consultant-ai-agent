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
- Todo: download/archive them and feed image content to the model (vision).
