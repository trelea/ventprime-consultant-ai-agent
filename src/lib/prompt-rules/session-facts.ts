import { getScheduleContext } from "../lead.js";

// Shared <session_facts> builder for Messenger (messengerBuffer) and
// comment/Telegram replies (leadReply). It carries only dynamic DB facts
// (registered lead type, elapsed time, Europe/Chisinau schedule state);
// imperative behavior rules live once in the core prompt sections
// (anti-repetition, lead/data-collection, working-schedule, delay rules),
// not duplicated here.

export interface SessionFactsInput {
  state: "submitted" | "capture" | "none";
  /** "consultation" | "installation_request" | anything else => "unknown" */
  leadType?: string | null;
  elapsedMinutes?: number | null;
  leadCreatedAt?: string | null;
  extraFacts?: string;
}

function normalizeLeadType(v?: string | null): string {
  return v === "installation_request" || v === "consultation" ? v : "unknown";
}

export function buildSessionFacts(input: SessionFactsInput): string {
  const extra = (input.extraFacts || "").trim();
  if (input.state === "none") {
    if (!extra) return "";
    return `\n\n<session_facts>\nNo lead is registered/submitted in this session.\n${extra}\n</session_facts>`;
  }
  if (input.state === "capture") {
    const body =
      `A lead capture is in progress, but the user is asking a question now. The single form was already sent once: answer the question first and naturally, and do NOT ask for name, phone, address, room count or preferred day again — never repeat a missing-data list (the system collects silently across messages).` +
      (extra ? `\n${extra}` : "");
    return `\n\n<session_facts>\n${body}\n</session_facts>`;
  }
  const sched = getScheduleContext();
  const dayHint = sched.isSunday
    ? "Sunday (closed). Next working day is Monday 09:00-20:00."
    : sched.isSaturday && sched.hour >= 20
      ? "Saturday after hours. Next working day is Monday 09:00-20:00."
      : sched.inHours
        ? "Now within working hours (Mon-Sat 09:00-20:00)."
        : sched.hour < 9
          ? "Before working hours today (Mon-Sat 09:00-20:00)."
          : "After working hours today. Next working day is tomorrow 09:00-20:00 (or Monday if weekend).";
  const timingHint = sched.inHours
    ? "Say confidently we will call today during working hours (09:00-20:00), as soon as a consultant is available. Usual response time is about 60 minutes, but it is NOT a strict deadline and small delays can happen when specialists are busy."
    : sched.isSunday || (sched.isSaturday && sched.hour >= 20)
      ? "Say confidently we will call Monday starting at 09:00 (most likely in the morning), in request order, during working hours (09:00-20:00)."
      : sched.hour < 9
        ? "Say confidently we will call today after 09:00, as soon as possible, during working hours (09:00-20:00)."
        : "Say confidently we will call tomorrow during working hours (09:00-20:00), as soon as possible.";
  const elapsedHint =
    typeof input.elapsedMinutes === "number"
      ? `Lead was submitted about ${input.elapsedMinutes} minutes ago (created_at UTC: ${input.leadCreatedAt ?? "unknown"}).`
      : null;
  const lines = [
    "Lead request is already submitted/registered in this conversation. The customer is waiting for consultant contact.",
    `Registered lead type (authoritative, from DB): ${normalizeLeadType(input.leadType)}. Never call it a different type.`,
    ...(elapsedHint ? [elapsedHint] : []),
    `Schedule context (Europe/Chisinau): ${dayHint}`,
    `Timing guidance: ${timingHint}`,
    "If the customer asks whether the request is registered or about timing/status/when we call, confirm it is registered, state the registered type exactly as above, and give the schedule-based expectation confidently. If the customer asks a different question, answer it directly and helpfully.",
    ...(extra ? [extra] : []),
  ];
  return `\n\n<session_facts>\n${lines.join("\n")}\n</session_facts>`;
}
