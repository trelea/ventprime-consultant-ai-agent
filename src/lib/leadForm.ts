import crypto from "node:crypto";
import { getScheduleContext, type LeadIntent } from "./lead.js";

const FORM_TTL_MS = 24 * 60 * 60 * 1000;

export interface LeadTokenPayload {
  psid: string;
  sessionId: string;
  intent: Exclude<LeadIntent, "unknown">;
  lang: string;
  name?: string;
  exp: number;
}

function getSecret(): string {
  return process.env.LEAD_FORM_SECRET || process.env.META_APP_SECRET || "";
}

function b64url(input: string | Buffer): string {
  return Buffer.from(input)
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

function unb64url(input: string): string {
  const pad = input.length % 4 === 0 ? "" : "=".repeat(4 - (input.length % 4));
  return Buffer.from(
    input.replace(/-/g, "+").replace(/_/g, "/") + pad,
    "base64",
  ).toString("utf8");
}

export function signLeadToken(
  payload: Omit<LeadTokenPayload, "exp"> & { exp?: number },
): string {
  const secret = getSecret();
  if (!secret)
    throw new Error("LEAD_FORM_SECRET or META_APP_SECRET is required");
  const body: LeadTokenPayload = {
    psid: payload.psid,
    sessionId: payload.sessionId,
    intent: payload.intent,
    lang: payload.lang,
    name: payload.name,
    exp: payload.exp ?? Date.now() + FORM_TTL_MS,
  };
  const data = b64url(JSON.stringify(body));
  const sig = b64url(crypto.createHmac("sha256", secret).update(data).digest());
  return `${data}.${sig}`;
}

export function verifyLeadToken(token: string): LeadTokenPayload | null {
  const secret = getSecret();
  if (!secret) return null;
  const [data, sig] = token.split(".");
  if (!data || !sig) return null;
  const expected = b64url(
    crypto.createHmac("sha256", secret).update(data).digest(),
  );
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(unb64url(data)) as LeadTokenPayload;
    if (!payload?.psid || !payload?.sessionId) return null;
    if (
      payload.intent !== "consultation" &&
      payload.intent !== "installation_request"
    )
      return null;
    if (!payload.exp || Date.now() > payload.exp) return null;
    return payload;
  } catch {
    return null;
  }
}

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

type Lang = "ro" | "ru" | "en";
function normLang(lang: string): Lang {
  if (lang === "ru" || lang === "en") return lang;
  return "ro";
}

const COPY = {
  ro: {
    consultationTitle: "Cerere consultație",
    installationTitle: "Cerere instalare",
    introConsultation: "Lăsați datele dvs. și vă contactăm pentru consultație.",
    introInstallation: "Lăsați datele dvs. pentru cererea de instalare.",
    fullName: "Numele (prenumele este suficient)",
    phone: "Număr de telefon",
    location_address: "Localitatea și adresa (opțional)",
    rooms: "Număr aproximativ de camere în care doriți ventilația (opțional)",
    preferredDay: "Ziua preferată (opțional, de exemplu: mâine, joi, săptămâna viitoare)",
    submit: "Trimite",
    required: "Completați toate câmpurile obligatorii.",
    invalidPhone: "Introduceți un număr de telefon valid.",
    invalidRooms: "Introduceți un număr valid de camere (minim 1).",
    successTitle: "Mulțumim!",
    successBody:
      "Am primit datele dvs. Programul consultanților: luni–sâmbătă, 09:00–20:00 (duminica nu lucrăm). De obicei vă contactăm în aproximativ 60 de minute (timp orientativ, pot exista mici întârzieri); dacă ați trimis solicitarea în afara programului, vă contactăm în următorul interval de lucru.",
    expiredTitle: "Link invalid sau expirat",
    expiredBody: "Vă rugăm să cereți un link nou în chat.",
  },
  ru: {
    consultationTitle: "Заявка на консультацию",
    installationTitle: "Заявка на установку",
    introConsultation:
      "Оставьте свои данные, и мы свяжемся с вами для консультации.",
    introInstallation: "Оставьте свои данные для заявки на установку.",
    fullName: "Имя (достаточно имени)",
    phone: "Номер телефона",
    location_address: "Населённый пункт и адрес (необязательно)",
    rooms: "Примерное число комнат, где нужна вентиляция (необязательно)",
    preferredDay: "Предпочтительный день (необязательно, например: завтра, четверг, на следующей неделе)",
    submit: "Отправить",
    required: "Пожалуйста, заполните все обязательные поля.",
    invalidPhone: "Введите корректный номер телефона.",
    invalidRooms: "Введите корректное количество комнат (минимум 1).",
    successTitle: "Спасибо!",
    successBody:
      "Мы получили ваши данные. График консультантов: понедельник–суббота, 09:00–20:00 (воскресенье — выходной). Обычно мы связываемся примерно в течение 60 минут (это ориентировочное время, возможна небольшая задержка); если заявка вне графика — в ближайший рабочий интервал.",
    expiredTitle: "Ссылка недействительна или истекла",
    expiredBody: "Пожалуйста, запросите новую ссылку в чате.",
  },
  en: {
    consultationTitle: "Consultation request",
    installationTitle: "Installation request",
    introConsultation:
      "Leave your details and we will contact you for a consultation.",
    introInstallation: "Leave your details for an installation request.",
    fullName: "Name (first name is enough)",
    phone: "Phone number",
    location_address: "City/locality and address (optional)",
    rooms: "Approximate number of rooms where you want ventilation (optional)",
    preferredDay: "Preferred day (optional, e.g.: tomorrow, Thursday, next week)",
    submit: "Send",
    required: "Please fill in all required fields.",
    invalidPhone: "Please enter a valid phone number.",
    invalidRooms: "Please enter a valid number of rooms (minimum 1).",
    successTitle: "Thank you!",
    successBody:
      "We received your details. Consultants’ working hours: Monday–Saturday, 09:00–20:00 (closed on Sunday). We usually contact you within about 60 minutes (a normal response time; small delays can happen); if submitted outside hours, we’ll contact you in the next working interval.",
    expiredTitle: "Invalid or expired link",
    expiredBody: "Please request a new link in the chat.",
  },
} as const;

export interface LeadFormData {
  full_name: string;
  phone: string;
  location_address?: string;
  affected_rooms_count?: number;
  preferred_day?: string;
}

export function validateLeadForm(
  intent: "consultation" | "installation_request",
  input: Record<string, unknown>,
):
  | { ok: true; data: LeadFormData }
  | { ok: false; error: "required" | "invalidPhone" | "invalidRooms" } {
  const full_name = String(input.full_name ?? "")
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, 120);
  const phone = String(input.phone ?? "")
    .trim()
    .slice(0, 40);
  const location_address = String(input.location_address ?? input.address ?? "")
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, 240);
  const roomsRaw = String(input.affected_rooms_count ?? "").trim();

  if (!full_name || !phone) return { ok: false, error: "required" };
  const phoneNorm = phone.replace(/[\s\-().]/g, "");
  if (!/^\+?[0-9]{7,15}$/.test(phoneNorm))
    return { ok: false, error: "invalidPhone" };

  const preferred_day = String(input.preferred_day ?? "")
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, 80);
  if (intent === "installation_request") {
    // Only name + phone are required. Address, approximate room count and
    // preferred day are OPTIONAL and never block submission; a room count
    // that WAS entered must still be a plausible number.
    let roomsCount: number | undefined;
    if (roomsRaw) {
      const n = Number(roomsRaw);
      if (!Number.isInteger(n) || n < 1 || n > 50)
        return { ok: false, error: "invalidRooms" };
      roomsCount = n;
    }
    return {
      ok: true,
      data: {
        full_name,
        phone: phoneNorm,
        ...(location_address ? { location_address } : {}),
        ...(roomsCount != null ? { affected_rooms_count: roomsCount } : {}),
        ...(preferred_day ? { preferred_day } : {}),
      },
    };
  }
  return { ok: true, data: { full_name, phone: phoneNorm } };
}

export function renderLeadFormPage(opts: {
  token: string;
  payload: LeadTokenPayload;
  error?: "required" | "invalidPhone" | "invalidRooms";
  values?: Record<string, string>;
}): string {
  const lang = normLang(opts.payload.lang);
  const t = COPY[lang];
  const isInstall = opts.payload.intent === "installation_request";
  const title = isInstall ? t.installationTitle : t.consultationTitle;
  const intro = isInstall ? t.introInstallation : t.introConsultation;
  const v = opts.values || {};
  const nameVal = esc(v.full_name ?? opts.payload.name ?? "");
  const phoneVal = esc(v.phone ?? "");
  const locVal = esc(v.location_address ?? v.address ?? "");
  const roomsVal = esc(v.affected_rooms_count ?? "");
  const errMsg = opts.error ? t[opts.error] : "";

  return `<!doctype html>
<html lang="${lang}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${esc(title)} - VentPrime</title>
  <style>
    body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#f6f7f9;margin:0;padding:24px;color:#1f2937}
    .card{max-width:560px;margin:0 auto;background:#fff;border-radius:14px;padding:24px;box-shadow:0 6px 24px rgba(0,0,0,.08)}
    h1{margin:0 0 8px;font-size:24px;color:#0f5132} p{margin:0 0 18px;line-height:1.45;color:#4b5563}
    label{display:block;margin:14px 0 6px;font-weight:600;font-size:14px}
    input{width:100%;box-sizing:border-box;padding:12px 14px;border:1px solid #d1d5db;border-radius:10px;font-size:16px}
    input:focus{outline:none;border-color:#1f8f5f;box-shadow:0 0 0 3px rgba(31,143,95,.12)}
    .err{background:#fef2f2;color:#b91c1c;padding:10px 12px;border-radius:8px;margin-bottom:12px;font-size:14px}
    button{margin-top:20px;width:100%;padding:13px 16px;border:0;border-radius:10px;background:#1f8f5f;color:#fff;font-size:16px;font-weight:700;cursor:pointer}
    button:hover{background:#18734d}
    .brand{margin-top:16px;font-size:12px;color:#6b7280;text-align:center}
  </style>
</head>
<body>
  <div class="card">
    <h1>${esc(title)}</h1>
    <p>${esc(intro)}</p>
    ${errMsg ? `<div class="err">${esc(errMsg)}</div>` : ""}
    <form method="post" action="/lead-form">
      <input type="hidden" name="token" value="${esc(opts.token)}" />
      <label for="full_name">${esc(t.fullName)} *</label>
      <input id="full_name" name="full_name" type="text" required maxlength="120" value="${nameVal}" autocomplete="name" />
      <label for="phone">${esc(t.phone)} *</label>
      <input id="phone" name="phone" type="tel" required maxlength="40" value="${phoneVal}" autocomplete="tel" placeholder="+373 ..." />
      ${
        isInstall
          ? `
      <label for="location_address">${esc(t.location_address)}</label>
      <input id="location_address" name="location_address" type="text" maxlength="240" value="${locVal}" autocomplete="street-address" />
      <label for="affected_rooms_count">${esc(t.rooms)}</label>
      <input id="affected_rooms_count" name="affected_rooms_count" type="number" min="1" max="50" value="${roomsVal}" />
      <label for="preferred_day">${esc(t.preferredDay)}</label>
      <input id="preferred_day" name="preferred_day" type="text" maxlength="80" value="${esc(v.preferred_day ?? "")}" />
      `
          : ""
      }
      <button type="submit">${esc(t.submit)}</button>
    </form>
    <div class="brand">VentPrime</div>
  </div>
</body>
</html>`;
}

function successBodyFor(lang: "ro" | "ru" | "en"): string {
  const s = getScheduleContext();
  if (lang === "ru") {
    if (s.inHours)
      return "Мы получили ваши данные. Передали команде — обычно в течение примерно 60 минут вам перезвонят для подтверждения (это ориентировочное время, возможна небольшая задержка).";
    if (s.isSunday)
      return "Мы получили ваши данные. Передали команде — в понедельник вам перезвонят для подтверждения.";
    if (s.isSaturday && s.hour >= 20)
      return "Мы получили ваши данные. Передали команде — в понедельник вам перезвонят для подтверждения.";
    if (s.hour >= 20)
      return "Мы получили ваши данные. Передали команде — завтра вам перезвонят для подтверждения.";
    return "Мы получили ваши данные. Передали команде — сегодня вам перезвонят, как только консультант будет на связи.";
  }
  if (lang === "en") {
    if (s.inHours)
      return "We received your details. We’ve passed them to the team, and we’ll usually call you within about 60 minutes to confirm (that’s a normal response time; a small delay is possible).";
    if (s.isSunday)
      return "We received your details. We’ve passed them to the team, and we’ll call you on Monday to confirm.";
    if (s.isSaturday && s.hour >= 20)
      return "We received your details. We’ve passed them to the team, and we’ll call you on Monday to confirm.";
    if (s.hour >= 20)
      return "We received your details. We’ve passed them to the team, and we’ll call you tomorrow to confirm.";
    return "We received your details. We’ve passed them to the team, and we’ll call you later today as soon as a consultant is available.";
  }
  if (s.inHours)
    return "Am primit datele dvs. Le-am transmis echipei și, de obicei, vă sunăm în aproximativ 60 de minute pentru confirmare (este un timp orientativ, pot apărea mici întârzieri).";
  if (s.isSunday)
    return "Am primit datele dvs. Le-am transmis echipei, iar luni vă sunăm pentru confirmare.";
  if (s.isSaturday && s.hour >= 20)
    return "Am primit datele dvs. Le-am transmis echipei, iar luni vă sunăm pentru confirmare.";
  if (s.hour >= 20)
    return "Am primit datele dvs. Le-am transmis echipei, iar mâine vă sunăm pentru confirmare.";
  return "Am primit datele dvs. Le-am transmis echipei și vă sunăm astăzi, de cum un consultant este disponibil.";
}

export function renderLeadSuccessPage(langInput: string): string {
  const lang = normLang(langInput);
  const t = COPY[lang];
  const body = successBodyFor(lang);
  return `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width, initial-scale=1"/>
  <title>${esc(t.successTitle)} - VentPrime</title>
  <style>body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#f6f7f9;margin:0;padding:24px;color:#1f2937}.card{max-width:560px;margin:0 auto;background:#fff;border-radius:14px;padding:28px;box-shadow:0 6px 24px rgba(0,0,0,.08);text-align:center}h1{margin:0 0 10px;color:#0f5132}p{margin:0;color:#4b5563;line-height:1.5}</style></head>
  <body><div class="card"><h1>${esc(t.successTitle)}</h1><p>${esc(body)}</p></div></body></html>`;
}

export function renderLeadErrorPage(langInput: string): string {
  const lang = normLang(langInput);
  const t = COPY[lang];
  return `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width, initial-scale=1"/>
  <title>${esc(t.expiredTitle)} - VentPrime</title>
  <style>body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#f6f7f9;margin:0;padding:24px;color:#1f2937}.card{max-width:560px;margin:0 auto;background:#fff;border-radius:14px;padding:28px;box-shadow:0 6px 24px rgba(0,0,0,.08);text-align:center}h1{margin:0 0 10px;color:#991b1b}p{margin:0;color:#4b5563;line-height:1.5}</style></head>
  <body><div class="card"><h1>${esc(t.expiredTitle)}</h1><p>${esc(t.expiredBody)}</p></div></body></html>`;
}

export function buildLeadFormUrl(baseUrl: string, token: string): string {
  const base = baseUrl.replace(/\/$/, "");
  return `${base}/lead-form?token=${encodeURIComponent(token)}`;
}
