import { chatComplete, type ChatMessage } from "./chat.js";

export type ScheduleStatus =
  | "valid"
  | "partial"
  | "invalid"
  | "no_preference"
  | "not_schedule";

export interface PreferredInstallSchedule {
  date: string | null; // YYYY-MM-DD
  weekday: string | null; // Romanian canonical: luni..duminica
  time: string | null; // normalized interval HH:MM-HH:MM or HH:MM
  notes: string | null;
}

export interface ScheduleExtractResult extends PreferredInstallSchedule {
  status: ScheduleStatus;
  missing: Array<"date" | "time">;
  reason: string | null;
  confidence: number | null;
}

export interface ScheduleExtractInput {
  messages: string[];
  lang: string;
  now?: Date;
}

const WEEKDAYS_RO = [
  "duminica",
  "luni",
  "marti",
  "miercuri",
  "joi",
  "vineri",
  "sambata",
] as const;

const WEEKDAYS_RO_DISPLAY = [
  "duminică",
  "luni",
  "marți",
  "miercuri",
  "joi",
  "vineri",
  "sâmbătă",
] as const;

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function getChisinauNowParts(now = new Date()): {
  isoDate: string;
  isoTime: string;
  weekday: string;
  weekdayIndex: number; // 0=Sunday
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
} {
  const fmt = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Chisinau",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    weekday: "long",
  });
  const parts = fmt.formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value || "";
  const year = Number(get("year"));
  const month = Number(get("month"));
  const day = Number(get("day"));
  const hour = Number(get("hour") === "24" ? "00" : get("hour"));
  const minute = Number(get("minute"));
  const weekdayLong = get("weekday").toLowerCase();
  const weekdayIndexMap: Record<string, number> = {
    sunday: 0,
    monday: 1,
    tuesday: 2,
    wednesday: 3,
    thursday: 4,
    friday: 5,
    saturday: 6,
  };
  const weekdayIndex = weekdayIndexMap[weekdayLong] ?? 0;
  return {
    isoDate: `${year}-${pad2(month)}-${pad2(day)}`,
    isoTime: `${pad2(hour)}:${pad2(minute)}`,
    weekday: WEEKDAYS_RO_DISPLAY[weekdayIndex],
    weekdayIndex,
    year,
    month,
    day,
    hour,
    minute,
  };
}

function normalizeWeekday(input: string | null | undefined): string | null {
  if (!input) return null;
  const s = input
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .replace(/[^a-zа-яё]/gi, "");
  const map: Record<string, string> = {
    luni: "luni",
    monday: "luni",
    понедельник: "luni",
    ponedelnik: "luni",
    marti: "marți",
    tuesday: "marți",
    вторник: "marți",
    vtornik: "marți",
    miercuri: "miercuri",
    wednesday: "miercuri",
    среда: "miercuri",
    sreda: "miercuri",
    joi: "joi",
    thursday: "joi",
    четверг: "joi",
    cetverg: "joi",
    vineri: "vineri",
    friday: "vineri",
    пятница: "vineri",
    piatnica: "vineri",
    pyatnica: "vineri",
    sambata: "sâmbătă",
    saturday: "sâmbătă",
    суббота: "sâmbătă",
    subbota: "sâmbătă",
    duminica: "duminică",
    sunday: "duminică",
    воскресенье: "duminică",
    voskresene: "duminică",
  };
  return map[s] ?? null;
}

function weekdayFromIsoDate(isoDate: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d, 12, 0, 0));
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== mo - 1 ||
    dt.getUTCDate() !== d
  ) {
    return null;
  }
  return WEEKDAYS_RO_DISPLAY[dt.getUTCDay()];
}

function isRealDate(isoDate: string): boolean {
  return weekdayFromIsoDate(isoDate) !== null;
}

function parseIsoDate(
  isoDate: string,
): { y: number; m: number; d: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!m) return null;
  return { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) };
}

function normalizeToIsoDate(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const s = raw.trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  let m = s.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/);
  if (m) return `${m[3]}-${pad2(Number(m[2]))}-${pad2(Number(m[1]))}`;
  m = s.match(/^(\d{4})[./-](\d{1,2})[./-](\d{1,2})$/);
  if (m) return `${m[1]}-${pad2(Number(m[2]))}-${pad2(Number(m[3]))}`;
  m = s.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{2})$/);
  if (m) {
    const yy = Number(m[3]);
    const year = yy >= 70 ? 1900 + yy : 2000 + yy;
    return `${year}-${pad2(Number(m[2]))}-${pad2(Number(m[1]))}`;
  }
  return null;
}

function normalizeTime(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let s = raw.trim().toLowerCase();
  if (!s) return null;
  // normalize separators
  s = s.replace(/[–—]/g, "-").replace(/\s+/g, " ").trim();
  // 10.00-12.00 / 10:00 - 12:00
  const range = s.match(
    /\b([01]?\d|2[0-3])[:.]([0-5]\d)\s*-\s*([01]?\d|2[0-3])[:.]([0-5]\d)\b/,
  );
  if (range) {
    const a = `${pad2(Number(range[1]))}:${range[2]}`;
    const b = `${pad2(Number(range[3]))}:${range[4]}`;
    if (a >= b) return null;
    return `${a}-${b}`;
  }
  // 10-12 / 10 - 12
  const shortRange = s.match(/\b([01]?\d|2[0-3])\s*-\s*([01]?\d|2[0-3])\b/);
  if (shortRange) {
    const aH = Number(shortRange[1]);
    const bH = Number(shortRange[2]);
    if (aH < 0 || aH > 23 || bH < 0 || bH > 23 || aH >= bH) return null;
    return `${pad2(aH)}:00-${pad2(bH)}:00`;
  }
  // single time 14:30
  const single = s.match(/\b([01]?\d|2[0-3])[:.]([0-5]\d)\b/);
  if (single) return `${pad2(Number(single[1]))}:${single[2]}`;
  // hour only "la 14", "14:00"? also "ora 10"
  const hourOnly = s.match(/\b(?:ora\s*)?([01]?\d|2[0-3])(?:\s*(?:00)?)\b/);
  if (hourOnly && /(?:ora|la|around|около|в|după|dupa)/i.test(s)) {
    return `${pad2(Number(hourOnly[1]))}:00`;
  }
  // keep a meaningful textual interval if LLM normalized it (e.g. "dupa 14:00")
  // but only when it contains a valid clock time.
  const hasClock = s.match(/\b([01]?\d|2[0-3])[:.]([0-5]\d)\b/);
  if (hasClock) return `${pad2(Number(hasClock[1]))}:${hasClock[2]}`;
  return null;
}

function extractFirstClock(
  time: string | null,
): { h: number; m: number } | null {
  if (!time) return null;
  const m = time.match(/\b([01]?\d|2[0-3]):([0-5]\d)\b/);
  if (!m) return null;
  return { h: Number(m[1]), m: Number(m[2]) };
}

function compareDateParts(
  a: { y: number; m: number; d: number },
  b: { y: number; m: number; d: number },
): number {
  if (a.y !== b.y) return a.y - b.y;
  if (a.m !== b.m) return a.m - b.m;
  return a.d - b.d;
}

export function isFutureOrToday(
  isoDate: string,
  time: string | null,
  now = new Date(),
): boolean {
  const d = parseIsoDate(isoDate);
  if (!d) return false;
  const nowP = getChisinauNowParts(now);
  const today = { y: nowP.year, m: nowP.month, d: nowP.day };
  const cmp = compareDateParts(d, today);
  if (cmp > 0) return true;
  if (cmp < 0) return false;
  // same day: require a time that is still in the future (with 15 min buffer)
  const clock = extractFirstClock(time);
  if (!clock) return false; // same-day without a concrete time is too risky
  const nowMinutes = nowP.hour * 60 + nowP.minute;
  const slotMinutes = clock.h * 60 + clock.m;
  return slotMinutes >= nowMinutes + 15;
}

function cleanText(v: unknown, max = 200): string | null {
  if (typeof v !== "string") return null;
  const s = v.replace(/\s+/g, " ").trim().slice(0, max);
  return s || null;
}

function extractJson(text: string): any | null {
  const cleaned = text
    .replace(/```json\s*/gi, "")
    .replace(/```\s*/g, "")
    .trim();
  const m = cleaned.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    return JSON.parse(m[0]);
  } catch {
    try {
      return JSON.parse(m[0].replace(/,\s*([}\]])/g, "$1"));
    } catch {
      return null;
    }
  }
}

const SCHEDULE_SYSTEM = `You extract a preferred installation appointment from a VentPrime chat.
The client may write in Romanian, Russian, English, or mixed; any date/time format; one message or several messages accumulated.
Return ONLY valid JSON with this exact shape:
{"status":"valid|partial|invalid|no_preference|not_schedule","date":"YYYY-MM-DD or null","weekday":"luni|marti|miercuri|joi|vineri|sambata|duminica or null","time":"HH:MM-HH:MM or HH:MM or null","notes":"short normalized note or null","missing":["date"|"time"],"reason":"past_date|invalid_calendar_date|ambiguous_date|ambiguous_time|missing_time|missing_date|nonsense|no_preference|not_schedule|null","confidence":0.0}

Rules:
- Use the provided now/context timezone Europe/Chisinau to resolve relative dates/times (azi/today, maine/tomorrow, poimaine, sambata asta, next Saturday, weekendul viitor, peste 2 ore/in 2 hours, peste 30 min, azi la 18:00 etc.).
- For relative moments (e.g. "peste 2 ore", "in 30 minutes", "azi la 18"), resolve to the exact calendar date and exact time in Europe/Chisinau.
- "date" must be the exact calendar date in YYYY-MM-DD. If you cannot determine an exact calendar date, set date=null and status=partial/invalid with reason.
- "weekday" must be the weekday of that exact date (lowercase Romanian without diacritics: luni,marti,miercuri,joi,vineri,sambata,duminica) or null.
- "time" must be a concrete time or interval (HH:MM or HH:MM-HH:MM, 24h). If only vague text is given (dupa masa, dimineata, seara) and no concrete interval, set time=null and missing includes "time".
- The messages array is chronological context. An earlier message may have already established an exact date/time, and a later message may change only one part.
- If the latest message changes only the time (e.g. "change to 13:00", "same day but at 13:00", "aceeași zi la 13:00", "tot atunci la 13:00", "тот же день в 13:00", "same day at 1pm") and an earlier message contains an exact date, KEEP that date and return status=valid with the updated time.
- If the latest message changes only the date and an earlier message contains an exact concrete time, KEEP that time and return status=valid with the updated date.
- If user refers to a previously mentioned date/time ("same day", "aceeași zi", "in aceeasi zi", "cum am zis", "ca mai devreme", "тот же день", "same date as before"), resolve it from earlier messages in the array.
- If user gives only a time/interval without date AND no date can be resolved from earlier messages, return status=partial, missing includes "date", keep the time.
- If user gives only a date/day without time/interval AND no time can be resolved from earlier messages, return status=partial, missing includes "time", keep the date.
- status=valid ONLY when exact date and concrete time/interval are both present and the request is in the future relative to now.
- status=partial when the user gave a schedule preference but date or time is missing/ambiguous and cannot be resolved from earlier messages; list missing.
- status=invalid for past dates/times, impossible calendar dates (2020-01-34), nonsense/random, or contradictory input.
- status=no_preference when user explicitly says no preference / any time is fine / whenever / oricand.
- status=not_schedule when message has no scheduling preference info.
- Never invent missing date/time. Never confirm booking.
- Prefer the latest explicit preference if user changed their mind.
- If messages contain both contact data and schedule, extract schedule.`;

function normalizeStatus(v: unknown): ScheduleStatus {
  const s = typeof v === "string" ? v.trim().toLowerCase() : "";
  if (
    s === "valid" ||
    s === "partial" ||
    s === "invalid" ||
    s === "no_preference" ||
    s === "not_schedule"
  ) {
    return s;
  }
  return "not_schedule";
}

function normalizeMissing(v: unknown): Array<"date" | "time"> {
  if (!Array.isArray(v)) return [];
  const out: Array<"date" | "time"> = [];
  for (const item of v) {
    if (item === "date" || item === "time") out.push(item);
  }
  return Array.from(new Set(out));
}

export async function extractPreferredInstallSchedule(
  input: ScheduleExtractInput,
): Promise<ScheduleExtractResult> {
  const now = input.now ?? new Date();
  const nowP = getChisinauNowParts(now);
  const messages = input.messages
    .map((m) => m.trim())
    .filter(Boolean)
    .slice(-12);
  if (messages.length === 0) {
    return {
      status: "not_schedule",
      date: null,
      weekday: null,
      time: null,
      notes: null,
      missing: [],
      reason: "not_schedule",
      confidence: 1,
    };
  }

  const userPayload = {
    timezone: "Europe/Chisinau",
    now_iso: now.toISOString(),
    now_local_date: nowP.isoDate,
    now_local_time: nowP.isoTime,
    now_local_weekday: nowP.weekday,
    language: input.lang,
    messages,
  };

  let llm: any = null;
  try {
    const raw = await chatComplete([
      { role: "system", content: SCHEDULE_SYSTEM },
      { role: "user", content: JSON.stringify(userPayload) },
    ] as ChatMessage[]);
    llm = extractJson(raw);
  } catch (e) {
    console.error("[LeadSchedule] LLM extract failed:", e);
  }

  if (!llm || typeof llm !== "object") {
    // Conservative fallback: if there's a date-like signal, ask for clarification; else not_schedule.
    const joined = messages.join(" \n ");
    const hasDateSignal =
      /(\b\d{1,2}[./-]\d{1,2}(?:[./-]\d{2,4})?\b|\b(?:luni|marti|miercuri|joi|vineri|sambata|duminica|monday|tuesday|wednesday|thursday|friday|saturday|sunday|понедельник|вторник|сред|четверг|пятниц|суббот|воскрес|maine|mâine|tomorrow|poimaine|poimâine|azi|today|сегодня|завтра)\b|\b(?:ianuarie|februarie|martie|aprilie|mai|iunie|iulie|august|septembrie|octombrie|noiembrie|decembrie|january|february|march|april|may|june|july|august|september|october|november|december|январ|феврал|март|апрел|мая|июн|июл|август|сентябр|октябр|ноябр|декабр)\b)/i.test(
        joined,
      );
    if (hasDateSignal) {
      return {
        status: "partial",
        date: null,
        weekday: null,
        time: null,
        notes: cleanText(joined, 240),
        missing: ["date", "time"],
        reason: "ambiguous_date",
        confidence: 0,
      };
    }
    return {
      status: "not_schedule",
      date: null,
      weekday: null,
      time: null,
      notes: null,
      missing: [],
      reason: "not_schedule",
      confidence: 0,
    };
  }

  const llmStatus = normalizeStatus(llm.status);
  const reason = cleanText(llm.reason, 80);
  const notes = cleanText(llm.notes, 240);
  const confidence =
    typeof llm.confidence === "number" && Number.isFinite(llm.confidence)
      ? Math.max(0, Math.min(1, llm.confidence))
      : null;

  if (llmStatus === "no_preference") {
    return {
      status: "no_preference",
      date: null,
      weekday: null,
      time: null,
      notes: notes ?? "fara preferinta",
      missing: [],
      reason: "no_preference",
      confidence,
    };
  }
  if (llmStatus === "not_schedule") {
    return {
      status: "not_schedule",
      date: null,
      weekday: null,
      time: null,
      notes,
      missing: [],
      reason: reason ?? "not_schedule",
      confidence,
    };
  }

  // Normalize LLM fields
  const rawDate = cleanText(llm.date, 20);
  const isoDate = normalizeToIsoDate(rawDate);
  const time = normalizeTime(cleanText(llm.time, 40));
  const weekday =
    weekdayFromIsoDate(isoDate || "") ||
    normalizeWeekday(cleanText(llm.weekday, 20));
  const missing = normalizeMissing(llm.missing);

  // Deterministic validation
  if (llmStatus === "invalid") {
    // preserve useful partials? no, invalid should not be saved
    return {
      status: "invalid",
      date: isoDate && isRealDate(isoDate) ? isoDate : null,
      weekday:
        isoDate && isRealDate(isoDate) ? weekdayFromIsoDate(isoDate) : null,
      time: null,
      notes,
      missing,
      reason: reason ?? "invalid_calendar_date",
      confidence,
    };
  }

  if (!isoDate || !isRealDate(isoDate)) {
    // Date missing or not a real calendar date
    const invalidDate = rawDate !== null && isoDate === null;
    return {
      status:
        invalidDate || reason === "invalid_calendar_date"
          ? "invalid"
          : "partial",
      date: null,
      weekday: null,
      time,
      notes,
      missing: Array.from(
        new Set([
          ...(missing.includes("date") ? ["date" as const] : []),
          ...(!isoDate ? ["date" as const] : []),
          ...(!time ? ["time" as const] : []),
        ]),
      ),
      reason: invalidDate
        ? "invalid_calendar_date"
        : (reason ?? "missing_date"),
      confidence,
    };
  }

  const computedWeekday = weekdayFromIsoDate(isoDate);
  if (!computedWeekday) {
    return {
      status: "invalid",
      date: null,
      weekday: null,
      time: null,
      notes,
      missing,
      reason: "invalid_calendar_date",
      confidence,
    };
  }

  // Future check
  if (!isFutureOrToday(isoDate, time, now)) {
    const d = parseIsoDate(isoDate)!;
    const nowP2 = getChisinauNowParts(now);
    const cmp = compareDateParts(d, {
      y: nowP2.year,
      m: nowP2.month,
      d: nowP2.day,
    });
    const sameDayNoTime = cmp === 0 && !extractFirstClock(time);
    if (sameDayNoTime) {
      return {
        status: "partial",
        date: isoDate,
        weekday: computedWeekday,
        time: null,
        notes,
        missing: Array.from(new Set([...missing, "time" as const])),
        reason: "missing_time",
        confidence,
      };
    }
    return {
      status: "invalid",
      date: isoDate,
      weekday: computedWeekday,
      time,
      notes,
      missing,
      reason: "past_date",
      confidence,
    };
  }

  if (!time) {
    return {
      status: "partial",
      date: isoDate,
      weekday: computedWeekday,
      time: null,
      notes,
      missing: Array.from(new Set([...missing, "time" as const])),
      reason: reason ?? "missing_time",
      confidence,
    };
  }

  // valid
  return {
    status: "valid",
    date: isoDate,
    weekday: computedWeekday,
    time,
    notes,
    missing: [],
    reason: null,
    confidence,
  };
}

export function formatScheduleForHuman(
  s: Pick<PreferredInstallSchedule, "date" | "weekday" | "time">,
  lang: string,
): string {
  const date = s.date ? s.date.split("-").reverse().join(".") : "";
  const weekday = s.weekday || "";
  const time = s.time || "";
  const parts = [weekday, date].filter(Boolean).join(", ");
  const when = [parts, time].filter(Boolean).join(", ora ");
  if (lang === "ru") {
    const wd: Record<string, string> = {
      luni: "понедельник",
      marți: "вторник",
      miercuri: "среда",
      joi: "четверг",
      vineri: "пятница",
      sâmbătă: "суббота",
      duminică: "воскресенье",
    };
    const weekdayRu = s.weekday ? wd[s.weekday] || s.weekday : "";
    const partsRu = [weekdayRu, date].filter(Boolean).join(", ");
    return [partsRu, time].filter(Boolean).join(", время ");
  }
  if (lang === "en") {
    const wd: Record<string, string> = {
      luni: "Monday",
      marți: "Tuesday",
      miercuri: "Wednesday",
      joi: "Thursday",
      vineri: "Friday",
      sâmbătă: "Saturday",
      duminică: "Sunday",
    };
    const weekdayEn = s.weekday ? wd[s.weekday] || s.weekday : "";
    const partsEn = [weekdayEn, date].filter(Boolean).join(", ");
    return [partsEn, time].filter(Boolean).join(", time ");
  }
  return when;
}

export function looksLikeSchedulePreference(text: string): boolean {
  const raw = (text || "").trim().toLowerCase();
  if (!raw) return false;
  // normalized (strip diacritics) for robust keyword matching
  const t = raw.normalize("NFD").replace(/\p{Diacritic}/gu, "");

  // explicit no preference
  if (
    /(?:oricand|orice zi|orice data|nu am preferinta|fara preferinta|candva|любой день|любое время|без предпочт|когда удобно|no preference|any day|any time|whenever)/i.test(
      t,
    )
  )
    return true;
  // strong date/time signals
  if (/\b\d{1,2}[./-]\d{1,2}(?:[./-]\d{2,4})?\b/.test(t)) return true;
  if (/\b\d{4}-\d{2}-\d{2}\b/.test(t)) return true;
  if (/\b([01]?\d|2[0-3])[:.][0-5]\d\b/.test(t)) return true;
  if (/\b\d{1,2}\s*-\s*\d{1,2}\b/.test(t)) return true;
  // month names
  if (
    /\b(?:ianuarie|februarie|martie|aprilie|mai|iunie|iulie|august|septembrie|octombrie|noiembrie|decembrie|january|february|march|april|june|july|august|september|october|november|december|январ|феврал|март|апрел|мая|июн|июл|август|сентябр|октябр|ноябр|декабр)\b/i.test(
      raw,
    )
  )
    return true;
  // relative day words (strong)
  if (
    /\b(?:maine|poimaine|azi|tomorrow|today|day after tomorrow|сегодня|завтра|послезавтра)\b/i.test(
      t,
    )
  )
    return true;
  // weekday names only when message also hints scheduling/install/time/come
  const hasWeekday =
    /\b(?:luni|marti|miercuri|joi|vineri|sambata|duminica|monday|tuesday|wednesday|thursday|friday|saturday|sunday|понедельник|вторник|среду|среда|четверг|пятниц|суббот|воскресень)\b/i.test(
      t,
    );
  const hasScheduleContext =
    /\b(?:ora|la\s+\d|dupa|after|before|around|in jur|около|после|до|data|date|cand|when|когда|program|instal|montaj|veniti|veni|venim|come|visit|saptamana|next|urmato|следующ|viitoare|disponibil|convenabil|prefer|puteti|putem|можно|можете|приехать|приезжайте)\b/i.test(
      t,
    );
  if (hasWeekday && hasScheduleContext) return true;
  // weekday alone is weak but common reply to our question ("sambata") - allow short replies
  if (hasWeekday && t.length <= 40) return true;
  if (
    /\b(?:ora|la ora|dupa|after|before|around|in jur|около|после|до)\b/i.test(
      t,
    ) &&
    /\b\d{1,2}\b/.test(t)
  )
    return true;
  return false;
}

export function buildScheduleAskMessage(lang: string): string {
  const l = lang === "ru" || lang === "en" ? lang : "ro";
  if (l === "ru") {
    return "Если вам удобно, напишите в одном сообщении предпочтительную дату и время для установки (например: `суббота, 16 мая 2026, 10:00-12:00`). Мы передадим это специалисту — точную дату и время он подтвердит по телефону.";
  }
  if (l === "en") {
    return "If you have a preferred installation day and time, please write it in one message (for example: `Saturday, 16 May 2026, 10:00-12:00`). We'll pass it to our specialist — they will confirm the exact date and time by phone.";
  }
  return "Dacă aveți o zi și un interval orar preferat pentru instalare, scrieți-le într-un singur mesaj (de exemplu: `sâmbătă, 16 mai 2026, 10:00-12:00`). Le transmitem specialistului — data și ora exactă vor fi confirmate telefonic.";
}

export function buildScheduleClarifyMessage(
  lang: string,
  result: ScheduleExtractResult,
): string {
  const l = lang === "ru" || lang === "en" ? lang : "ro";
  const gotDate = result.date
    ? formatScheduleForHuman(
        { date: result.date, weekday: result.weekday, time: null },
        l,
      )
    : "";
  const missingDate = result.missing.includes("date") || !result.date;
  const missingTime = result.missing.includes("time") || !result.time;
  const invalid = result.status === "invalid";

  if (l === "ru") {
    if (invalid && result.reason === "past_date") {
      return "Эта дата/время уже в прошлом. Напишите, пожалуйста, одним сообщением удобную будущую дату и время для установки (например: `16 мая 2026, 10:00-12:00`).";
    }
    if (invalid) {
      return "Не удалось распознать корректную дату. Напишите, пожалуйста, одним сообщением удобную будущую дату и время для установки (например: `16 мая 2026, 10:00-12:00`).";
    }
    if (missingDate && missingTime) {
      return "Напишите, пожалуйста, одним сообщением точную дату (день, месяц, год) и удобный интервал времени для установки (например: `16 мая 2026, 10:00-12:00`).";
    }
    if (missingTime) {
      return (
        `Я понял дату: ${gotDate}. Напишите, пожалуйста, одним сообщением удобный интервал времени для этой даты (например: ` +
        "`10:00-12:00`" +
        `).`
      );
    }
    if (missingDate) {
      const t = result.time ? ` (${result.time})` : "";
      return (
        `Я понял время${t}. Напишите, пожалуйста, одним сообщением точную дату (день, месяц, год) для установки (например: ` +
        "`16 мая 2026, " +
        "${result.time || '10:00-12:00'}`" +
        `).`
      );
    }
    return "Напишите, пожалуйста, одним сообщением точную дату установки (день, месяц, год) и удобный интервал времени (например: `16 мая 2026, 10:00-12:00`).";
  }
  if (l === "en") {
    if (invalid && result.reason === "past_date") {
      return "That date/time is in the past. Please send one message with a future preferred installation date and time window (for example: `16 May 2026, 10:00-12:00`).";
    }
    if (invalid) {
      return "I couldn't recognize a valid date. Please send one message with a future preferred installation date and time window (for example: `16 May 2026, 10:00-12:00`).";
    }
    if (missingDate && missingTime) {
      return "Please send one message with the exact date (day, month, year) and a convenient time window for installation (for example: `16 May 2026, 10:00-12:00`).";
    }
    if (missingTime) {
      return (
        `I noted the date: ${gotDate}. Please send one message with a convenient time window for that date (for example: ` +
        "`10:00-12:00`" +
        `).`
      );
    }
    if (missingDate) {
      const t = result.time ? ` (${result.time})` : "";
      return (
        `I noted the time${t}. Please send one message with the exact date (day, month, year) for that time (for example: ` +
        "`16 May 2026, " +
        (result.time || "10:00-12:00") +
        "`" +
        `).`
      );
    }
    return "Please send one message with the exact installation date (day, month, year) and a convenient time window (for example: `16 May 2026, 10:00-12:00`).";
  }
  if (invalid && result.reason === "past_date") {
    return "Data/ora indicată este în trecut. Scrieți-mi, vă rog, într-un singur mesaj o dată viitoare și un interval orar convenabil pentru instalare (de exemplu: `16 mai 2026, 10:00-12:00`).";
  }
  if (invalid) {
    return "Nu am putut recunoaște o dată validă. Scrieți-mi, vă rog, într-un singur mesaj data exactă (zi/lună/an) și intervalul orar convenabil pentru instalare (de exemplu: `16 mai 2026, 10:00-12:00`).";
  }
  if (missingDate && missingTime) {
    return "Scrieți-mi, vă rog, într-un singur mesaj data exactă (zi/lună/an) și intervalul orar convenabil pentru instalare (de exemplu: `16 mai 2026, 10:00-12:00`).";
  }
  if (missingTime) {
    return (
      `Am notat data: ${gotDate}. Scrieți-mi, vă rog, într-un singur mesaj intervalul orar convenabil pentru această dată (de exemplu: ` +
      "`10:00-12:00`" +
      `).`
    );
  }
  if (missingDate) {
    const t = result.time ? ` (${result.time})` : "";
    return (
      `Am notat intervalul orar${t}. Scrieți-mi, vă rog, într-un singur mesaj și data exactă (zi/lună/an) pentru instalare (de exemplu: ` +
      "`16 mai 2026, " +
      (result.time || "10:00-12:00") +
      "`" +
      `).`
    );
  }
  return "Scrieți-mi, vă rog, într-un singur mesaj data exactă pentru instalare (zi/lună/an) și intervalul orar convenabil (de exemplu: `16 mai 2026, 10:00-12:00`).";
}

export function mergeScheduleWithSaved(
  result: ScheduleExtractResult,
  saved:
    | { date?: string | null; weekday?: string | null; time?: string | null }
    | null
    | undefined,
  now = new Date(),
): ScheduleExtractResult | null {
  if (!saved) return null;
  if (result.status !== "partial" && result.status !== "invalid") return null;

  const savedDate = saved.date && isRealDate(saved.date) ? saved.date : null;
  const savedWeekday = savedDate ? weekdayFromIsoDate(savedDate) : null;
  const savedTime = normalizeTime(saved.time ?? null);

  const resultDate =
    result.date && isRealDate(result.date) ? result.date : null;
  const resultTime = normalizeTime(result.time ?? null);

  const missingDate = !resultDate;
  const missingTime = !resultTime;

  let mergedDate: string | null = resultDate;
  let mergedTime: string | null = resultTime;

  // Merge only the missing piece from a previously saved valid schedule.
  // Conservative: fill missing DATE when user gave a new concrete time (common "change only time" case).
  // Avoid filling missing time automatically when user gave only a new date, because they may be
  // trying to change time vaguely ("dimineața") and we would wrongly keep the old time.
  if (missingDate && !missingTime && savedDate) {
    mergedDate = savedDate;
  } else {
    return null;
  }

  if (!mergedDate || !mergedTime) return null;
  const weekday = weekdayFromIsoDate(mergedDate);
  if (!weekday) return null;
  if (!isFutureOrToday(mergedDate, mergedTime, now)) return null;

  return {
    status: "valid",
    date: mergedDate,
    weekday,
    time: mergedTime,
    notes: result.notes ?? null,
    missing: [],
    reason: null,
    confidence: result.confidence ?? null,
  };
}

export function buildScheduleSavedMessage(
  lang: string,
  result: ScheduleExtractResult,
): string {
  const l = lang === "ru" || lang === "en" ? lang : "ro";
  const when = formatScheduleForHuman(result, l);
  if (l === "ru") {
    return `Спасибо! Отметили ваше предпочтительное время установки: ${when}. Передали специалисту — он свяжется с вами по телефону, чтобы подтвердить точное время.`;
  }
  if (l === "en") {
    return `Thank you! I've noted your preferred installation time: ${when}. I've passed it to our specialist, who will call you to confirm the exact time.`;
  }
  return `Mulțumim! Am notat preferința dvs. pentru instalare: ${when}. Am transmis-o specialistului nostru, iar acesta vă va contacta telefonic pentru a confirma ora exactă.`;
}

export function buildScheduleUpdatedMessage(
  lang: string,
  result: ScheduleExtractResult,
): string {
  const l = lang === "ru" || lang === "en" ? lang : "ro";
  const when = formatScheduleForHuman(result, l);
  if (l === "ru") {
    return `Готово! Обновил предпочтительное время установки: ${when}. Передал изменение специалисту — он свяжется с вами по телефону, чтобы подтвердить точное время.`;
  }
  if (l === "en") {
    return `Done! I've updated your preferred installation time: ${when}. I've passed the change to our specialist, who will call you to confirm the exact time.`;
  }
  return `Gata! Am actualizat preferința pentru instalare: ${when}. Am transmis modificarea specialistului nostru, iar acesta vă va contacta telefonic pentru a confirma ora exactă.`;
}

export function buildScheduleNoPreferenceMessage(lang: string): string {
  const l = lang === "ru" || lang === "en" ? lang : "ro";
  if (l === "ru")
    return "Хорошо, без предпочтений по дате. Передам заявку специалисту — он свяжется с вами и согласует удобное время по телефону.";
  if (l === "en")
    return "Got it, no preferred date. I'll pass your request to our specialist — they will contact you and confirm a convenient time by phone.";
  return "Am înțeles, fără preferință de dată. Transmit solicitarea specialistului — vă va contacta și va confirma telefonic o oră convenabilă.";
}
