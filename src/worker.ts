export default {
  async fetch(request: Request, env: Record<string, string>, ctx: any) {
    (globalThis as any).process = { env, cwd: () => "." };
    const { default: app } = await import("./index.js");
    return app.fetch(request, env, ctx);
  },
};
