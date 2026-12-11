import { Hono } from "hono";

import { db } from "../db.js";
import { verifyMediaToken } from "../lib/incomingMedia.js";
import { getIncomingObject } from "../lib/storage.js";
import { errInfo } from "../lib/utils.js";

// Signed playback proxy for incoming media (voice notes live in the R2
// bucket under incoming-media/<sha256> keys; this route is the intended
// way to reach them). Tokens are
// HMAC-signed, scoped to one media id, and expire after 15 minutes —
// the same pattern as the lead-form links. Staff links are minted locally
// with scripts/media-link.ts; nothing public is ever stored.
export function registerIncomingMediaRoutes(app: Hono): void {
  app.get("/media/:id", async (c) => {
    const id = Number(c.req.param("id"));
    const token = c.req.query("t") || "";
    if (!Number.isInteger(id) || id <= 0) return c.text("Not found", 404);
    if (verifyMediaToken(token) !== id) return c.text("Forbidden", 403);

    try {
      const row = await db
        .selectFrom("chat_message_media")
        .select(["id", "content_hash", "mime_type", "media_type"])
        .where("id", "=", id)
        .executeTakeFirst();
      if (!row?.content_hash) return c.text("Not found", 404);

      const obj = await getIncomingObject(`incoming-media/${row.content_hash}`);
      if (!obj?.body) return c.text("Not found", 404);

      console.log("[IncomingMedia] playback", { mediaId: id });
      return new Response(obj.body as any, {
        headers: {
          "Content-Type":
            obj.contentType || row.mime_type || "application/octet-stream",
          "Cache-Control": "private, no-store",
          "Content-Disposition": "inline",
        },
      });
    } catch (e) {
      console.error("[IncomingMedia] playback failed", {
        mediaId: id,
        ...errInfo(e),
      });
      return c.text("Internal error", 500);
    }
  });
}
