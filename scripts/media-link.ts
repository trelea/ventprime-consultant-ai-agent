import "dotenv/config";

import { signMediaToken } from "../src/lib/incomingMedia.js";

// Print a short-lived signed playback link for a chat_message_media row.
// Usage: npx tsx scripts/media-link.ts <mediaId> [ttlMinutes]
// Requires APP_PUBLIC_URL (worker base URL) in prod; defaults to localhost.
const id = Number(process.argv[2]);
const ttlMinutes = Number(process.argv[3]) || 15;
if (!Number.isInteger(id) || id <= 0) {
  console.error("Usage: npx tsx scripts/media-link.ts <mediaId> [ttlMinutes]");
  process.exit(1);
}

const base = (process.env.APP_PUBLIC_URL || "http://localhost:3000").replace(/\/$/, "");
const token = signMediaToken(id, ttlMinutes * 60 * 1000);
console.log(`${base}/media/${id}?t=${token}`);
process.exit(0);
