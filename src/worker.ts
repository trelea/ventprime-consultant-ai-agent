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
};
