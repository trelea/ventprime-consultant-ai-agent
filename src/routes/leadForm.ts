import { Hono } from "hono";
import {
  verifyLeadToken,
  renderLeadFormPage,
  renderLeadSuccessPage,
  renderLeadErrorPage,
  validateLeadForm,
} from "../lib/leadForm.js";
import { sendTextMessage, maskPsid } from "../lib/messengerSend.js";
import { errInfo } from "../lib/utils.js";

export function registerLeadFormRoutes(app: Hono): void {
  app.get("/lead-form", (c) => {
    const token = c.req.query("token") || "";
    const payload = verifyLeadToken(token);
    if (!payload) {
      return c.html(renderLeadErrorPage("ro"), 400);
    }
    return c.html(renderLeadFormPage({ token, payload }));
  });

  app.post("/lead-form", async (c) => {
    const body = await c.req.parseBody();
    const token = String(body.token || "");
    const payload = verifyLeadToken(token);
    if (!payload) {
      return c.html(renderLeadErrorPage("ro"), 400);
    }

    const values = {
      full_name: String(body.full_name || ""),
      phone: String(body.phone || ""),
      location_address: String(body.location_address || body.address || ""),
      affected_rooms_count: String(body.affected_rooms_count || ""),
      preferred_day: String(body.preferred_day || ""),
    };
    const result = validateLeadForm(payload.intent, values);
    if (!result.ok) {
      return c.html(
        renderLeadFormPage({ token, payload, error: result.error, values }),
        400,
      );
    }

    console.log(
      "[Lead] form_submitted " +
        JSON.stringify({
          ts: new Date().toISOString(),
          channel: "messenger",
          psid: maskPsid(payload.psid),
          sessionId: payload.sessionId,
          intent: payload.intent,
          language: payload.lang,
          full_name: result.data.full_name,
          phone: result.data.phone,
          location_address: result.data.location_address ?? null,
          affected_rooms_count: result.data.affected_rooms_count ?? null,
          preferred_day: result.data.preferred_day ?? null,
          source: "messenger_form",
        }),
    );

    // Best-effort confirmation back into Messenger chat.
    try {
      const lang =
        payload.lang === "ru" ? "ru" : payload.lang === "en" ? "en" : "ro";
      const inHours = (() => {
        try {
          const now = new Date();
          const parts = new Intl.DateTimeFormat("en-GB", {
            timeZone: "Europe/Chisinau",
            hour: "2-digit",
            hour12: false,
          }).formatToParts(now);
          const h = parseInt(
            parts.find((p) => p.type === "hour")?.value || "0",
            10,
          );
          return h >= 9 && h < 20;
        } catch {
          return true;
        }
      })();
      const msg =
        lang === "ru"
          ? inHours
            ? "Спасибо! Данные получены. В рабочее время (09:00–20:00) свяжемся в течение 60 минут."
            : "Спасибо! Данные получены. Консультанты 09:00–20:00, свяжемся в ближайший рабочий интервал."
          : lang === "en"
            ? inHours
              ? "Thank you! We received your details. During working hours (09:00–20:00) we’ll contact you within 60 minutes."
              : "Thank you! We received your details. Consultants 09:00–20:00; we’ll contact you in the next working interval."
            : inHours
              ? "Mulțumim! Am primit datele. În program 09:00–20:00 vă contactăm în decurs de 60 de minute."
              : "Mulțumim! Am primit datele. Program 09:00–20:00; vă contactăm în următorul interval de lucru.";
      void sendTextMessage(payload.psid, msg).catch((e) =>
        console.error("[Lead] confirmation message failed", {
          psid: maskPsid(payload.psid),
          sessionId: payload.sessionId,
          ...errInfo(e),
        }),
      );
    } catch {}

    return c.html(renderLeadSuccessPage(payload.lang));
  });
}
