import { DurableObject } from "cloudflare:workers";

import { resetDb } from "../db.js";
import {
  handleMessengerEvent,
} from "../handlers/messengerEvents.js";
import { processMessengerBuffer } from "../handlers/messengerBuffer.js";
import { maskPsid } from "../lib/messengerSend.js";
import type { MessengerEvent } from "../lib/metaWebhook.js";
import { errInfo } from "../lib/utils.js";
import type {
  BufferEntry,
  SerializableBuffer,
  TakenBuffer,
  TurnCoordinator,
} from "../state/messengerState.js";

// Durable Object coordinator: same TurnCoordinator semantics as the
// in-memory one, but buffer + pending-media state live in DO storage and
// the debounce "timer" is a DO alarm — durable across isolate eviction,
// no 30s waitUntil guillotine, and single-threaded per PSID so a photo
// event and its caption event (~1s apart) serialize naturally instead of
// racing through separate isolates.

interface DOStorageLike {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<unknown>;
  setAlarm(scheduledTime: number): Promise<void>;
  getAlarm(): Promise<number | null>;
}

interface DOStateLike {
  storage: DOStorageLike;
  id: { name?: string };
}

const BUFFER_KEY = "buffer";
const QUEUE_KEY = "queue";
const PENDING_KEY = "pending";
const DEFER_CAP_MS = 90_000;
const DEFER_HOP_MS = 4000;

class DurableTurnCoordinator implements TurnCoordinator {
  constructor(
    private storage: DOStorageLike,
    private psid: string,
  ) {}

  async incPendingMedia(_psid?: string): Promise<void> {
    const n = (await this.storage.get<number>(PENDING_KEY)) ?? 0;
    await this.storage.put(PENDING_KEY, n + 1);
  }

  async decPendingMedia(_psid?: string): Promise<void> {
    try {
      const n = ((await this.storage.get<number>(PENDING_KEY)) ?? 0) - 1;
      if (n <= 0) await this.storage.delete(PENDING_KEY);
      else await this.storage.put(PENDING_KEY, n);
    } catch (e) {
      console.error("[DO] decPendingMedia failed", {
        psid: maskPsid(this.psid),
        ...errInfo(e),
      });
    }
  }

  async hasPendingMedia(_psid?: string): Promise<boolean> {
    return ((await this.storage.get<number>(PENDING_KEY)) ?? 0) > 0;
  }

  async peekBuffer(_psid?: string): Promise<SerializableBuffer | null> {
    return (await this.storage.get<SerializableBuffer>(BUFFER_KEY)) ?? null;
  }

  async enqueueText(
    _psid: string,
    entry: BufferEntry,
    delayMs: number,
  ): Promise<void> {
    const buf: SerializableBuffer =
      (await this.peekBuffer()) ?? {
        texts: [],
        mediaLinks: [],
        transcriptionModel: null,
        visionModel: null,
        createdAt: Date.now(),
      };
    buf.texts.push(entry.text);
    if (entry.mediaIds.length > 0) {
      const textIndex = buf.texts.length - 1;
      for (const mediaId of entry.mediaIds) {
        buf.mediaLinks.push({ textIndex, mediaId });
      }
    }
    if (entry.transcriptionModel)
      buf.transcriptionModel = entry.transcriptionModel;
    if (entry.visionModel) buf.visionModel = entry.visionModel;
    await this.storage.put(BUFFER_KEY, buf);
    await this.storage.setAlarm(Date.now() + delayMs);
  }

  async takeBuffer(_psid?: string): Promise<TakenBuffer | null> {
    const buf = await this.peekBuffer();
    if (!buf) return null;
    await this.storage.delete(BUFFER_KEY);
    return { snapshot: buf, settle: () => {} };
  }
}

export class MessengerTurnDO extends DurableObject {
  private coord: DurableTurnCoordinator;
  private psid: string;

  constructor(
    private ctx: DOStateLike,
    private env: Record<string, string>,
  ) {
    super(ctx, env);
    this.psid = ctx.id.name ?? "";
    this.coord = new DurableTurnCoordinator(ctx.storage, this.psid);
  }

  /** DO handlers don't pass through worker.ts fetch, so mirror its env
   * shim here (same pattern: handlers read process.env everywhere). */
  private activateEnv(): void {
    (globalThis as any).process = { env: this.env, cwd: () => "." };
    resetDb();
  }

  /** Webhook enqueue endpoint: persist only, return fast; the alarm does
   * the work (media processing + debounce + reply) with a 15min budget. */
  async fetch(request: Request): Promise<Response> {
    this.activateEnv();
    if (request.method !== "POST") {
      return new Response("Method not allowed", { status: 405 });
    }
    let ev: MessengerEvent | undefined;
    try {
      const body = (await request.json()) as { ev?: MessengerEvent };
      ev = body.ev;
    } catch {
      return Response.json({ ok: false, error: "bad json" }, { status: 400 });
    }
    if (!ev?.sender?.id) {
      return Response.json(
        { ok: false, error: "no sender" },
        { status: 400 },
      );
    }
    const queue = (await this.ctx.storage.get<MessengerEvent[]>(QUEUE_KEY)) ?? [];
    queue.push(ev);
    await this.ctx.storage.put(QUEUE_KEY, queue);
    const armed = await this.ctx.storage.getAlarm();
    if (armed == null || armed <= Date.now()) {
      await this.ctx.storage.setAlarm(Date.now() + 1);
    }
    console.log("[DO] event queued", {
      psid: maskPsid(this.psid),
      queueLen: queue.length,
    });
    return Response.json({ ok: true });
  }

  async alarm(): Promise<void> {
    this.activateEnv();
    // Loop: events arriving mid-drain land back in the storage queue and
    // must be picked up before returning (single-threaded per PSID makes
    // this race-free; the guard only bounds pathological ping-pong).
    for (let guard = 0; guard < 100; guard++) {
      const queue =
        (await this.ctx.storage.get<MessengerEvent[]>(QUEUE_KEY)) ?? [];
      if (queue.length > 0) {
        await this.ctx.storage.delete(QUEUE_KEY);
        for (const ev of queue) {
          try {
            await handleMessengerEvent(ev, this.coord);
          } catch (e) {
            console.error("[DO] handleMessengerEvent failed", {
              psid: maskPsid(this.psid),
              ...errInfo(e),
            });
          }
        }
        continue;
      }

      const buf = await this.coord.peekBuffer(this.psid);
      if (!buf) return;
      const armed = await this.ctx.storage.getAlarm();
      if (armed != null && armed > Date.now()) return; // debounce armed

      if (
        (await this.coord.hasPendingMedia(this.psid)) &&
        Date.now() - buf.createdAt < DEFER_CAP_MS
      ) {
        console.log("[DO] debounce deferred: media in flight", {
          psid: maskPsid(this.psid),
          bufferedCount: buf.texts.length,
          heldMs: Date.now() - buf.createdAt,
        });
        await this.ctx.storage.setAlarm(Date.now() + DEFER_HOP_MS);
        return;
      }

      console.log("[DO] debounce alarm fired", {
        psid: maskPsid(this.psid),
        bufferedCount: buf.texts.length,
      });
      await processMessengerBuffer(this.psid, this.coord).catch((e) =>
        console.error("[DO] processMessengerBuffer failed", {
          psid: maskPsid(this.psid),
          ...errInfo(e),
        }),
      );
      // Loop once more in case an event queued during processing.
    }
  }
}
