export { MessengerTurnDO } from "./do/messengerTurn.js";

export default {
  async fetch(request: Request, env: Record<string, string>, ctx: any) {
    (globalThis as any).process = { env, cwd: () => "." };
    const [{ default: app }, { resetDb }] = await Promise.all([
      import("./index.js"),
      import("./db.js"),
    ]);
    // Fresh DB client per request (avoids CF Workers cross-request libsql promise errors).
    resetDb();
    return app.fetch(request, env, ctx);
  },
  async scheduled(event: any, env: Record<string, string>, ctx: any) {
    (globalThis as any).process = { env, cwd: () => "." };
    const [
      { resetDb },
      { processTelegramPhaseQueue, requeueLeadsWithUnsentImages },
      { purgeExpiredIncomingMedia },
    ] = await Promise.all([
      import("./db.js"),
      import("./lib/telegramPhase.js"),
      import("./lib/incomingMedia.js"),
    ]);
    resetDb();
    ctx.waitUntil(
      (async () => {
        // Safety net: a photo that arrived after its lead was already sent
        // to Telegram requeues the lead, then the normal queue delivers it.
        await requeueLeadsWithUnsentImages(10).catch((e) =>
          console.error("[TelegramPhase] unsent-photo sweep failed", e),
        );
        await processTelegramPhaseQueue(10).catch((e) =>
          console.error("[TelegramPhase] scheduled run failed", e),
        );
        await purgeExpiredIncomingMedia(100).catch((e) =>
          console.error("[IncomingMedia] retention purge failed", e),
        );
      })(),
    );
  },
};
