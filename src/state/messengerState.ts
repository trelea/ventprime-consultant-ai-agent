import type { LeadCaptureState } from "../lib/lead.js";

export interface MsgBuffer {
  texts: string[];
  // chat_message_media ids produced by texts[textIndex] (voice transcripts
  // and stored attachments); linked to the appended chat_messages row when
  // the buffered turn is persisted.
  mediaLinks: Array<{ textIndex: number; mediaId: number }>;
  // STT model that produced this turn's voice transcript, mirrored into
  // chat_messages.model_used when the user turn is appended (null for text).
  transcriptionModel: string | null;
  // Vision model that described this turn's image(s), mirrored the same way
  // when no STT model applies (transcriptionModel ?? visionModel).
  visionModel: string | null;
  timer: ReturnType<typeof setTimeout> | null;
  done: Promise<void>;
  resolveDone: () => void;
  // Buffer creation time (first text of the turn). The debounce deferral
  // for in-flight media is capped relative to this so a leaked counter can
  // never hold a turn hostage.
  createdAt: number;
}

export function createMsgBuffer(): MsgBuffer {
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  return {
    texts: [],
    mediaLinks: [],
    transcriptionModel: null,
    visionModel: null,
    timer: null,
    done,
    resolveDone,
    createdAt: Date.now(),
  };
}

export const rateBuckets = new Map<string, { count: number; reset: number }>();

export function rateLimit(key: string, limit = 20, windowMs = 60_000): boolean {
  const now = Date.now();
  const b = rateBuckets.get(key);
  if (!b || now > b.reset) {
    rateBuckets.set(key, { count: 1, reset: now + windowMs });
    return true;
  }
  if (b.count >= limit) return false;
  b.count += 1;
  return true;
}

/** Peek: has this key exhausted its failure budget in the current window? */
export function isRateLimited(
  key: string,
  limit = 5,
  windowMs = 5 * 60_000,
): boolean {
  const b = rateBuckets.get(key);
  if (!b || Date.now() > b.reset) return false;
  void windowMs;
  return b.count >= limit;
}

/** Record one failed attempt against the key (starts a window if needed). */
export function recordRateFailure(key: string, windowMs = 5 * 60_000): void {
  const now = Date.now();
  const b = rateBuckets.get(key);
  if (!b || now > b.reset) {
    rateBuckets.set(key, { count: 1, reset: now + windowMs });
    return;
  }
  b.count += 1;
}

/** Forget all recorded failures for the key (e.g. after a successful login). */
export function clearRateFailures(key: string): void {
  rateBuckets.delete(key);
}

export const processedMids = new Set<string>();

export const msgBuffers = new Map<string, MsgBuffer>();

// Media attachments currently being downloaded/analyzed per PSID. Meta
// usually delivers a photo and its caption as two webhook events ~1s
// apart; the caption's debounce timer must not fire while the photo is
// still in flight, or the agent answers the caption blind and the photo
// becomes a second, contextless turn. Incremented before processing,
// decremented in a finally (see messengerEvents).
export const pendingMedia = new Map<string, number>();

export function incPendingMedia(psid: string): void {
  pendingMedia.set(psid, (pendingMedia.get(psid) ?? 0) + 1);
}

export function decPendingMedia(psid: string): void {
  const next = (pendingMedia.get(psid) ?? 0) - 1;
  if (next <= 0) pendingMedia.delete(psid);
  else pendingMedia.set(psid, next);
}

export function hasPendingMedia(psid: string): boolean {
  return (pendingMedia.get(psid) ?? 0) > 0;
}

export const sentMediaGroups = new Map<string, Set<number>>();

export const leadCaptures = new Map<string, LeadCaptureState>();

export const LEAD_CAPTURE_TTL_MS = 30 * 60 * 1000;

export const leadContexts = new Map<
  string,
  { trigger_user_text: string; trigger_reasons: string[]; language: string }
>();

export function getLeadCapture(sessionId: string): LeadCaptureState | null {
  const s = leadCaptures.get(sessionId);
  if (!s) return null;
  if (Date.now() - s.updatedAt > LEAD_CAPTURE_TTL_MS) {
    leadCaptures.delete(sessionId);
    return null;
  }
  return s;
}

export function clearLeadCapture(sessionId: string): void {
  leadCaptures.delete(sessionId);
}

// ---------------------------------------------------------------------------
// Turn coordination: debounce buffer + pending-media tracking behind an
// interface with two implementations — MemoryTurnCoordinator (Node dev
// server: in-process maps + setTimeout) and the Durable Object coordinator
// (Cloudflare Workers prod: DO storage + alarms, see do/messengerTurn.ts).
// On Workers the in-memory version is best-effort only: waitUntil is
// cancelled after 30s and isolates are evictable/not affinity-guaranteed,
// so timers and maps can silently vanish mid-turn. The DO version makes
// the same semantics durable. SerializableBuffer is the persisted shape;
// MsgBuffer (above) additionally carries the live timer/done promise.
export interface SerializableBuffer {
  texts: string[];
  mediaLinks: Array<{ textIndex: number; mediaId: number }>;
  transcriptionModel: string | null;
  visionModel: string | null;
  createdAt: number;
}

export interface BufferEntry {
  text: string;
  mediaIds: number[];
  transcriptionModel?: string | null;
  visionModel?: string | null;
}

export interface TakenBuffer {
  snapshot: SerializableBuffer;
  settle: () => void;
}

export interface TurnCoordinator {
  incPendingMedia(psid: string): Promise<void>;
  decPendingMedia(psid: string): Promise<void>;
  hasPendingMedia(psid: string): Promise<boolean>;
  peekBuffer(psid: string): Promise<SerializableBuffer | null>;
  /** Append a text entry, (re)arm the debounce, resolve when the turn has
   * been processed (memory) or persisted with alarm armed (DO). */
  enqueueText(
    psid: string,
    entry: BufferEntry,
    delayMs: number,
  ): Promise<void>;
  /** Atomically remove and return the buffered turn, if any. */
  takeBuffer(psid: string): Promise<TakenBuffer | null>;
}

export type TurnFireHandler = (
  psid: string,
  coord: TurnCoordinator,
) => Promise<void>;

let turnFireHandler: TurnFireHandler | null = null;

/** Registered by messengerBuffer (avoids a state -> handlers import cycle). */
export function setTurnFireHandler(fn: TurnFireHandler): void {
  turnFireHandler = fn;
}

function maskPsidLocal(psid: string): string {
  return psid.length > 6 ? `${psid.slice(0, 2)}***${psid.slice(-4)}` : "***";
}

function serializeBuffer(b: MsgBuffer): SerializableBuffer {
  return {
    texts: [...b.texts],
    mediaLinks: b.mediaLinks.map((m) => ({ ...m })),
    transcriptionModel: b.transcriptionModel,
    visionModel: b.visionModel,
    createdAt: b.createdAt,
  };
}

class MemoryTurnCoordinator implements TurnCoordinator {
  async incPendingMedia(psid: string): Promise<void> {
    incPendingMedia(psid);
  }

  async decPendingMedia(psid: string): Promise<void> {
    decPendingMedia(psid);
  }

  async hasPendingMedia(psid: string): Promise<boolean> {
    return hasPendingMedia(psid);
  }

  async peekBuffer(psid: string): Promise<SerializableBuffer | null> {
    const b = msgBuffers.get(psid);
    return b ? serializeBuffer(b) : null;
  }

  async enqueueText(
    psid: string,
    entry: BufferEntry,
    delayMs: number,
  ): Promise<void> {
    let b = msgBuffers.get(psid);
    if (!b) {
      b = createMsgBuffer();
      msgBuffers.set(psid, b);
    } else {
      // New message while a turn is pending: resolve the previous done
      // (its waiter — the webhook waitUntil — must not hang) and re-arm.
      if (b.timer) clearTimeout(b.timer);
      b.resolveDone();
      let resolveDone!: () => void;
      const done = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      b.done = done;
      b.resolveDone = resolveDone;
    }
    b.texts.push(entry.text);
    if (entry.mediaIds.length > 0) {
      const textIndex = b.texts.length - 1;
      for (const mediaId of entry.mediaIds) {
        b.mediaLinks.push({ textIndex, mediaId });
      }
    }
    if (entry.transcriptionModel) b.transcriptionModel = entry.transcriptionModel;
    if (entry.visionModel) b.visionModel = entry.visionModel;
    if (b.timer) clearTimeout(b.timer);
    const buf: MsgBuffer = b;
    const fire = (): void => {
      // Sibling event (photo/caption ~1s apart) may still be processing
      // its media: defer in 4s hops, capped at 90s from first text.
      if (hasPendingMedia(psid) && Date.now() - buf.createdAt < 90_000) {
        console.log("[Messenger] debounce deferred: media in flight", {
          psid: maskPsidLocal(psid),
          bufferedCount: buf.texts.length,
          heldMs: Date.now() - buf.createdAt,
        });
        buf.timer = setTimeout(fire, 4000);
        return;
      }
      console.log("[Messenger] debounce timer fired", {
        psid: maskPsidLocal(psid),
        bufferedCount: buf.texts.length,
      });
      turnFireHandler?.(psid, this).catch((e) =>
        console.error("[Messenger] processMessengerBuffer unhandled error", {
          psid: maskPsidLocal(psid),
          error: e instanceof Error ? e.message : String(e),
        }),
      );
    };
    buf.timer = setTimeout(fire, delayMs);
    return buf.done;
  }

  async takeBuffer(psid: string): Promise<TakenBuffer | null> {
    const b = msgBuffers.get(psid);
    if (!b) return null;
    msgBuffers.delete(psid);
    return { snapshot: serializeBuffer(b), settle: () => b.resolveDone() };
  }
}

let memoryCoordinator: TurnCoordinator | null = null;

/** Default (in-memory) coordinator used by the Node dev server and as the
 * fallback when no Durable Object binding is present. */
export function getTurnCoordinator(): TurnCoordinator {
  if (!memoryCoordinator) memoryCoordinator = new MemoryTurnCoordinator();
  return memoryCoordinator;
}
