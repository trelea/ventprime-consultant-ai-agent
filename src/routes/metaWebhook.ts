import { Hono } from "hono";
import {
  verifySignature,
  extractEvents,
  logEvent,
} from "../lib/metaWebhook.js";
import {
  extractPageCommentEvents,
  handlePageCommentEvent,
  hasLocalTestCommenter,
  isIncomingCommentOnOurPost,
} from "../lib/metaPageComments.js";
import { handleMessengerEvent } from "../handlers/messengerEvents.js";
import { maskPsid } from "../lib/messengerSend.js";
import { errInfo } from "../lib/utils.js";

export function registerMetaRoutes(app: Hono): void {
  // Meta webhook verification (GET)
  app.get("/webhook/meta", (c) => {
    const VERIFY_TOKEN = process.env.META_WEBHOOK_VERIFY_TOKEN || "";
    const mode = c.req.query("hub.mode");
    const token = c.req.query("hub.verify_token");
    const challenge = c.req.query("hub.challenge");
    if (mode === "subscribe" && token && token === VERIFY_TOKEN) {
      return c.text(challenge ?? "", 200);
    }
    return c.text("Forbidden", 403);
  });

  // Meta webhook event receiver (POST)
  app.post("/webhook/meta", async (c) => {
    const raw = await c.req.text();
    const signature = c.req.header("x-hub-signature-256");
    const secret = process.env.META_APP_SECRET || "";
    if (secret && !verifySignature(raw, signature, secret)) {
      console.warn("[Meta] invalid signature", {
        hasSignature: !!signature,
        rawLen: raw.length,
      });
      return c.text("Invalid signature", 403);
    }
    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      console.warn("[Meta] bad JSON payload", { rawLen: raw.length });
      return c.text("Bad JSON", 400);
    }
    const eventsForRouting = extractEvents(payload);
    const localTestPsid = process.env.LOCAL_TEST_PSID || "29257894463863561";
    const hasLocalTester =
      eventsForRouting.some((ev) => ev.sender?.id === localTestPsid) ||
      hasLocalTestCommenter(payload, localTestPsid);
    const isDev = process.env.NODE_ENV === "development";
    const localUrl = process.env.LOCAL_WEBHOOK_URL;
    const execCtx = (() => {
      try {
        return (c as any).executionCtx;
      } catch {
        return undefined;
      }
    })();

    console.log("[Meta] webhook received", {
      path: "/webhook/meta",
      eventCount: eventsForRouting.length,
      hasLocalTester,
      isDev,
      localWebhookConfigured: !!localUrl,
      senderIds: eventsForRouting.map((ev) => maskPsid(ev.sender?.id)),
      mids: eventsForRouting.map((ev) => ev.message?.mid ?? null),
    });

    // In production, route local-tester PSID to local environment instead of processing here
    if (!isDev && hasLocalTester && localUrl) {
      console.log("[Meta] forwarding local-tester payload to local", {
        url: localUrl,
        senderIds: eventsForRouting.map((ev) => maskPsid(ev.sender?.id)),
        localTestPsid: maskPsid(localTestPsid),
      });
      const forwardPromise = fetch(localUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(signature ? { "X-Hub-Signature-256": signature } : {}),
        },
        body: raw,
      })
        .then(async (res) => {
          const body = await res.text().catch(() => "");
          console.log("[Meta] forward local-tester result", {
            url: localUrl,
            status: res.status,
            ok: res.ok,
            body: body.slice(0, 1000),
          });
          if (!res.ok) {
            console.error("[Meta] forward local-tester non-2xx", {
              url: localUrl,
              status: res.status,
              body: body.slice(0, 1000),
            });
          }
        })
        .catch((err) =>
          console.error("[Meta] forward local-tester failed", {
            url: localUrl,
            ...errInfo(err),
          }),
        );
      if (execCtx?.waitUntil) execCtx.waitUntil(forwardPromise);
      else void forwardPromise;
      return c.text("EVENT_RECEIVED", 200);
    }
    if (!isDev && hasLocalTester && !localUrl) {
      console.error(
        "[Meta] local-tester PSID present but LOCAL_WEBHOOK_URL is missing; cannot forward to local",
        {
          senderIds: eventsForRouting.map((ev) => maskPsid(ev.sender?.id)),
          localTestPsid: maskPsid(localTestPsid),
        },
      );
    }

    // Log the original payload exactly as received from Meta
    console.log(
      "[Meta] original payload received from Meta:\n" +
        JSON.stringify(payload, null, 2),
    );
    const events = extractEvents(payload);
    for (const ev of events) logEvent(ev);
    const commentEvents = extractPageCommentEvents(payload).filter((ev) =>
      isIncomingCommentOnOurPost(ev),
    );
    // Process replies asynchronously so Meta gets a fast 200 OK
    const processPromise = (async () => {
      for (const ev of events) {
        // Durable Object path (Workers prod): hand the event to the
        // per-PSID DO, which persists it and processes it from its alarm
        // (debounce buffer + pending-media coordination survive isolate
        // eviction and the 30s waitUntil limit). Any DO failure falls back
        // to inline handling so a broken DO deploy can't eat messages.
        const doBinding = (c as any).env?.MESSENGER_DO;
        const evPsid = ev.sender?.id;
        let handedOff = false;
        if (doBinding && evPsid) {
          try {
            const stub = doBinding.get(doBinding.idFromName(evPsid));
            const res = await stub.fetch("https://messenger-do/enqueue", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ ev }),
            });
            if (!res.ok) throw new Error(`DO enqueue failed (${res.status})`);
            handedOff = true;
          } catch (err) {
            console.error(
              "[Meta] DO enqueue failed, falling back to inline handling",
              { ...errInfo(err), psid: maskPsid(evPsid) },
            );
          }
        }
        if (!handedOff) {
          try {
            await handleMessengerEvent(ev);
          } catch (err) {
            console.error("[Messenger] messenger handler failed", {
              ...errInfo(err),
              mid: ev.message?.mid ?? null,
              psid: maskPsid(ev.sender?.id),
            });
          }
        }
      }
      for (const ev of commentEvents) {
        try {
          await handlePageCommentEvent(ev);
        } catch (err) {
          console.error("[Meta][PageComment] handler failed", {
            ...errInfo(err),
            commentId: ev.commentId ?? null,
            psid: maskPsid(ev.from?.id),
          });
        }
      }
    })();
    if (execCtx?.waitUntil) execCtx.waitUntil(processPromise);
    else void processPromise;
    return c.text("EVENT_RECEIVED", 200);
  });

  // Aliases
  app.get("/webhooks", (c) => {
    const url = new URL(c.req.url);
    return c.redirect("/webhook/meta" + url.search, 307);
  });
  app.post("/webhooks", async (c) => {
    const raw = await c.req.text();
    const signature = c.req.header("x-hub-signature-256");
    const secret = process.env.META_APP_SECRET || "";
    if (secret && !verifySignature(raw, signature, secret)) {
      console.warn("[Meta] invalid signature", {
        hasSignature: !!signature,
        rawLen: raw.length,
        path: "/webhooks",
      });
      return c.text("Invalid signature", 403);
    }
    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      console.warn("[Meta] bad JSON payload", {
        rawLen: raw.length,
        path: "/webhooks",
      });
      return c.text("Bad JSON", 400);
    }
    const eventsForRouting = extractEvents(payload);
    const localTestPsid = process.env.LOCAL_TEST_PSID || "29257894463863561";
    const hasLocalTester =
      eventsForRouting.some((ev) => ev.sender?.id === localTestPsid) ||
      hasLocalTestCommenter(payload, localTestPsid);
    const isDev = process.env.NODE_ENV === "development";
    const localUrl = process.env.LOCAL_WEBHOOK_URL;
    const execCtx = (() => {
      try {
        return (c as any).executionCtx;
      } catch {
        return undefined;
      }
    })();

    console.log("[Meta] webhook received", {
      path: "/webhooks",
      eventCount: eventsForRouting.length,
      hasLocalTester,
      isDev,
      localWebhookConfigured: !!localUrl,
      senderIds: eventsForRouting.map((ev) => maskPsid(ev.sender?.id)),
      mids: eventsForRouting.map((ev) => ev.message?.mid ?? null),
    });

    if (!isDev && hasLocalTester && localUrl) {
      console.log("[Meta] forwarding local-tester payload to local", {
        url: localUrl,
        senderIds: eventsForRouting.map((ev) => maskPsid(ev.sender?.id)),
        localTestPsid: maskPsid(localTestPsid),
      });
      const forwardPromise = fetch(localUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(signature ? { "X-Hub-Signature-256": signature } : {}),
        },
        body: raw,
      })
        .then(async (res) => {
          const body = await res.text().catch(() => "");
          console.log("[Meta] forward local-tester result", {
            url: localUrl,
            status: res.status,
            ok: res.ok,
            body: body.slice(0, 1000),
          });
          if (!res.ok) {
            console.error("[Meta] forward local-tester non-2xx", {
              url: localUrl,
              status: res.status,
              body: body.slice(0, 1000),
            });
          }
        })
        .catch((err) =>
          console.error("[Meta] forward local-tester failed", {
            url: localUrl,
            ...errInfo(err),
          }),
        );
      if (execCtx?.waitUntil) execCtx.waitUntil(forwardPromise);
      else void forwardPromise;
      return c.text("EVENT_RECEIVED", 200);
    }
    if (!isDev && hasLocalTester && !localUrl) {
      console.error(
        "[Meta] local-tester PSID present but LOCAL_WEBHOOK_URL is missing; cannot forward to local",
        {
          senderIds: eventsForRouting.map((ev) => maskPsid(ev.sender?.id)),
          localTestPsid: maskPsid(localTestPsid),
        },
      );
    }

    // Log the original payload exactly as received from Meta
    console.log(
      "[Meta] original payload received from Meta:\n" +
        JSON.stringify(payload, null, 2),
    );
    const events = extractEvents(payload);
    for (const ev of events) logEvent(ev);
    const commentEvents = extractPageCommentEvents(payload).filter((ev) =>
      isIncomingCommentOnOurPost(ev),
    );
    const processPromise = (async () => {
      for (const ev of events) {
        // Durable Object dispatch (see the /webhook/meta handler above).
        const doBinding = (c as any).env?.MESSENGER_DO;
        const evPsid = ev.sender?.id;
        let handedOff = false;
        if (doBinding && evPsid) {
          try {
            const stub = doBinding.get(doBinding.idFromName(evPsid));
            const res = await stub.fetch("https://messenger-do/enqueue", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ ev }),
            });
            if (!res.ok) throw new Error(`DO enqueue failed (${res.status})`);
            handedOff = true;
          } catch (err) {
            console.error(
              "[Meta] DO enqueue failed, falling back to inline handling",
              { ...errInfo(err), psid: maskPsid(evPsid) },
            );
          }
        }
        if (!handedOff) {
          try {
            await handleMessengerEvent(ev);
          } catch (err) {
            console.error("[Messenger] messenger handler failed", {
              ...errInfo(err),
              mid: ev.message?.mid ?? null,
              psid: maskPsid(ev.sender?.id),
            });
          }
        }
      }
      for (const ev of commentEvents) {
        try {
          await handlePageCommentEvent(ev);
        } catch (err) {
          console.error("[Meta][PageComment] handler failed", {
            ...errInfo(err),
            commentId: ev.commentId ?? null,
            psid: maskPsid(ev.from?.id),
          });
        }
      }
    })();
    if (execCtx?.waitUntil) execCtx.waitUntil(processPromise);
    else void processPromise;
    return c.text("EVENT_RECEIVED", 200);
  });
}
