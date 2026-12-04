import "dotenv/config";

import { serve } from "@hono/node-server";
import app from "./index.js";
import { closeDb } from "./db.js";

const port = Number(process.env.PORT) || 3000;

const server = serve({ fetch: app.fetch, port }, (info) => {
  console.log(`Server is running on http://localhost:${info.port}`);
});

const shutdown = async () => {
  try {
    await closeDb();
  } catch {}
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
