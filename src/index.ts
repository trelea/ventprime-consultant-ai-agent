import { Hono } from "hono";

import { indexDocs } from "./indexer.js";
import { db } from "./db.js";
import { sql } from "kysely";
import { rateLimit } from "./state/messengerState.js";
import { registerLeadFormRoutes } from "./routes/leadForm.js";
import { registerMetaRoutes } from "./routes/metaWebhook.js";
import { registerIncomingMediaRoutes } from "./routes/incomingMedia.js";
import { registerMetaAdminRoutes } from "./routes/metaAdmin.js";

const app = new Hono();

app.post("/index", async (c) => {
  const ip = c.req.header("x-forwarded-for") || "local";
  if (!rateLimit(`index:${ip}`, 5, 60_000)) {
    return c.json({ ok: false, error: "Too many requests" }, 429);
  }
  try {
    const stats = await indexDocs();
    return c.json({ ok: true, ...stats });
  } catch (err) {
    return c.json(
      { ok: false, error: err instanceof Error ? err.message : String(err) },
      500,
    );
  }
});

registerLeadFormRoutes(app);
registerMetaRoutes(app);
registerIncomingMediaRoutes(app);
registerMetaAdminRoutes(app);

// Enable foreign keys (best effort) for cascade deletes
sql`PRAGMA foreign_keys = ON`.execute(db).catch(() => {});

export default app;
