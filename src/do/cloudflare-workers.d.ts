// Minimal ambient types for the "cloudflare:workers" runtime module.
// The project has no @cloudflare/workers-types dependency (esbuild bundles
// for workerd, tsc only typechecks our own code), so declare just the
// DurableObject base class used by messengerTurn.ts. Structural DO types
// (storage shape) live next to the class itself.
declare module "cloudflare:workers" {
  export class DurableObject {
    constructor(ctx: unknown, env: unknown);
  }
}
