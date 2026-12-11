import {
  extractLeadFields,
  requiredFields,
  type ExtractedFields,
  type ExtractIntent,
  type LeadField,
} from "./leadExtract.js";
import {
  validatePhone,
  validateName,
  validateAddress,
} from "./moldovaValidators.js";
import { normalizeAddressWithLlm } from "./addressNormalize.js";
import {
  extractPreferredInstallSchedule,
  formatScheduleForHuman,
  buildScheduleAskMessage,
  buildScheduleClarifyMessage,
  buildScheduleSavedMessage,
  buildScheduleNoPreferenceMessage,
  looksLikeSchedulePreference,
  mergeScheduleWithSaved,
  type ScheduleExtractResult,
} from "./leadSchedule.js";

export type LeadIntent = "consultation" | "installation_request" | "unknown";

export interface LeadDecision {
  isLead: boolean;
  intent: LeadIntent;
  reasons: string[];
  explicitContactRequest: boolean;
}

const RE = {
  explicitContact:
    /(?:contacte?|contactati|contactați|telefonul|numarul de telefon|numărul de telefon|emailul|adresa voastra|adresa voastră|site-?ul|pagina voastra|pagina voastră|cum va contactez|cum vă contactez|your phone|your number|your email|your website|phone number\??|контакт|телефон|номер телефона|ваш номер|ваш сайт|ваша почта|как связаться)/i,
  consultation:
    /(?:consultatie|consultație|consultare|consiliere|\bsfat\b|vreau.*consult|programare|programeaza|programează|sunati-?ma|suna-?ma|sună-mă|sunați-mă|\bapel\b|\bcallback\b|call back|call me|book(?: a)? call|\bconsultation\b|\badvice\b|oferta|ofertă|cotatie|cotație|deviz|позвон|консультац|созвон|перезвоните|записаться|записать|хочу совет|предложен|переговор|поговори|поговорить|связать|свяжите|мастер|специалист|менеджер)/i,
  installation:
    /(?:instalare|instalarea|\bmontaj\b|montare|instalez|instalati|instalați|monteaza|montează|cerere.*(?:instal|montaj)|oferta.*(?:instal|montaj)|vreau.*(?:instal|montaj|ventilatie|ventilație)|comanda|comandă|solicit(?:are)?|\binstallation\b|\binstall\b|\bquote\b|\boffer\b|установк|монтаж|заявк|хочу установить|нужна установка)/i,
  problem:
    /(?:mucegai|condens|umiditate|umezeala|umezeală|miros|aer greu|\bmold\b|\bcondensation\b|\bhumidity\b|\bdamp\b|плесен|конденсат|влажност|сырост|запах)/i,
  rooms:
    /(?:camere?|camera|dormitor|bucatarie|bucătărie|\bbaie\b|\bliving\b|sufragerie|\bbedroom\b|\bkitchen\b|\bbathroom\b|\brooms?\b|комнат|спальн|кухн|ванн|гостин)/i,
  address:
    /(?:adresa|adresă|\bstrada\b|\bstr\.|\bbloc\b|apartament|\bap\.|\baddress\b|\bstreet\b|адрес|улиц|дом|квартир)/i,
  intent:
    /(?:\bvreau\b|\bdoresc\b|ma intereseaza|mă interesează|sunt interesat|sunt interesata|interesat|interesata|as dori|aș dori|as vrea|aș vrea|cum procedam|cum procedăm|pasii urmatori|pașii următori|\bwhen can\b|\bi want\b|\bi need\b|\bi would like\b|\bwe need\b|\binterested\b|\bready\b|let's do it|хочу|хотел|хотела|хотели|хотим|мне нужно|интересует|готов|как заказать|как записаться)/i,
  contactRequest:
    /(?:contactati-?ma|contacteaza-?ma|contactează-mă|contactați-mă|vreau sa fiu contactat|vreau să fiu contactat|luati legatura|luați legătura|contact me|get in touch|reach me|свяжитесь со мной|свяжитесь|напишите мне)/i,
  // Short affirmative/continue replies (used only with conversation context).
  affirmative:
    /^(?:da|dap|daa|daaa|ok|okay|okey|okei|sigur|bine|desigur|perfect|super|hai|hai sa|hai să|hai sa continuam|hai să continuăm|continuam|continuăm|mergem|mergem mai departe|vreau|da vreau|da sigur|da hai|da hai sa continuam|da hai să continuăm|yes|yeah|yep|yup|sure|go ahead|let'?s do it|let'?s continue|continue|да|даа|ок|окей|хорошо|ладно|конечно|давай|давайте|продолжим|хочу|ага|угу|дам|можно|подходит|согласен|согласна|да хочу|хочу да)\b[!.,\s]*$/i,
  assistantOfferConsultation:
    /(?:consultatie|consultație|consultare|programare|consultation|консультац|запис|перезвон|созвон|связ)/i,
  assistantOfferInstallation:
    /(?:instalare|montaj|cerere.*instal|installation request|установк|монтаж|заявк)/i,
  assistantOfferNextStep:
    /(?:mergem mai departe|continuam|continuăm|dori[țt]i|doriti|vrei|vreti|vreți|program|consulta|instal|next step|shall we|would you like|хотите|давайте|перейд|оформ)/i,
};

// Explicit "act now" requests (be contacted / booked / consultation /
// installation request). Topic words alone ("instalare", "ofertă",
// "specialist") are NOT explicit: a customer asking an informational
// question must get an answer first, not the data-collection form.
const EXPLICIT_BOOKING_RE =
  /(?:contactati-?ma|contacta[țt]i-m[ăa]|contacteaz[ăa]-?m[ăa]|vreau\s+s[ăa]\s+fiu\s+contactat|lua[țt]i\s+leg[ăa]tura|sunati-?ma|suna[țt]i-m[ăa]|sun[ăa]-m[ăa]|programeaz[ăa]-?m[ăa]|programa[țt]i-m[ăa]|programare|vreau\s+(o\s+)?consult|doresc\s+(o\s+)?consult|cerere\s+de\s+instalare|solicit\s+(o\s+)?instal|comand[ăa]\s+(o\s+)?instal|call\s+me|callback|book\s+(a\s+)?(call|consultation|appointment)|schedule\s+(a\s+)?(call|installation|appointment)|installation\s+request|перезвоните|позвоните\s+мне|запишите\s+меня|заявк[ауи]\s+на\s+установку|хочу\s+консультацию|оформите\s+заявку)/i;

// Price/info requests, with or without a question mark.
const INFO_PRICE_RE =
  /(?:cat\s+cost[ăa]|cât\s+cost[ăa]|care\s+este\s+(?:pretul|prețul|tariful|oferta|ofer|tare)|spun.{0,30}?(?:pret|preț|cost)|vreau\s+(?:detalii|informatii|informații|pretul|prețul)|ma\s+intereseaza\s+(?:pretul|prețul|detalii)|how\s+much|what\s+(?:is\s+)?the\s+(?:price|cost|offer)|tell\s+me\s+the\s+(?:price|cost)|сколько\s+стоит|какая\s+цена|скажите\s+цену|хочу\s+узнать\s+(?:цену|подробности)|уточните\s+цену)/i;

// Interrogative openers (only applied when the message contains "?").
const SEEK_INFO_QUESTION_RE =
  /(?:\b(cat|cât|cate|câte|care|ce|cum|puteti|puteți|putem|se\s+poate|este\s+posibil|oferiti|oferiți|faceti|faceți|aveti|aveți)\b|сколько|какая|какое|какой|как|можно\s+ли|можете\s+ли|делаете\s+ли|устанавливаете\s+ли|how\s+much|how\s+do|what\s+(?:is|are|does)|which|can\s+you|could\s+you|do\s+you)/i;

function has(re: RegExp, text: string): boolean {
  return re.test(text);
}

export function detectLeadIntent(input: {
  userText: string;
  assistantReply?: string;
  /** Previous assistant message in the thread (before current turn). */
  previousAssistantText?: string;
  language?: string;
}): LeadDecision {
  const user = (input.userText || "").trim();
  const reply = (input.assistantReply || "").trim();
  const prevAssistant = (input.previousAssistantText || "").trim();
  const both = `${user}\n${reply}`;
  const reasons: string[] = [];

  const explicitContactRequest = has(RE.explicitContact, user);
  if (explicitContactRequest) reasons.push("explicit_contact_request");
  if (has(RE.contactRequest, user)) reasons.push("contact_request");
  if (has(RE.consultation, user)) reasons.push("consultation_intent");
  if (has(RE.installation, user)) reasons.push("installation_intent");
  if (has(RE.problem, both)) reasons.push("problem_signal");
  if (has(RE.rooms, user)) reasons.push("rooms_signal");
  if (has(RE.address, user)) reasons.push("address_signal");
  if (has(RE.intent, user)) reasons.push("interest_signal");

  let intent: LeadIntent = "unknown";
  const consultScore =
    (has(RE.consultation, user) ? 2 : 0) +
    (has(RE.contactRequest, user) ? 1 : 0);
  const installScore =
    (has(RE.installation, user) ? 2 : 0) +
    (has(RE.address, user) ? 1 : 0) +
    (has(RE.rooms, user) ? 1 : 0) +
    (has(RE.problem, user) && has(RE.intent, user) ? 1 : 0);

  if (installScore > consultScore && installScore >= 2)
    intent = "installation_request";
  else if (consultScore >= 2) intent = "consultation";
  else if (installScore >= 2) intent = "installation_request";
  else if (has(RE.consultation, user) || has(RE.contactRequest, user))
    intent = "consultation";
  else if (has(RE.installation, user)) intent = "installation_request";

  // Context-aware confirmation: user said "da/ok/continuăm" right after the
  // assistant offered a consultation/installation/next step. This must start
  // capture (the LLM must not improvise the data request).
  const prevOfferedConsult =
    !!prevAssistant && has(RE.assistantOfferConsultation, prevAssistant);
  const prevOfferedInstall =
    !!prevAssistant && has(RE.assistantOfferInstallation, prevAssistant);
  const prevOfferedNextStep =
    !!prevAssistant && has(RE.assistantOfferNextStep, prevAssistant);
  const isAffirmative = has(RE.affirmative, user);
  const affirmativeToOffer =
    isAffirmative &&
    (prevOfferedConsult || prevOfferedInstall || prevOfferedNextStep);
  if (affirmativeToOffer) {
    reasons.push("affirmative_to_offer");
    if (intent === "unknown") {
      if (prevOfferedInstall && !prevOfferedConsult) {
        intent = "installation_request";
      } else if (prevOfferedConsult && !prevOfferedInstall) {
        intent = "consultation";
      }
      // mixed/generic next-step offer: keep intent unknown so capture asks
      // the user to pick consultation vs installation (human-factor safe).
    }
  }

  // Informational-question guard: a price/possibility/details question must
  // be answered first (the LLM reply is replaced by the capture form when
  // capture starts, so starting here would swallow the answer). Explicit
  // booking/contact requests and confirmations of a previous offer are
  // never suppressed.
  const explicitBookingNow =
    has(RE.contactRequest, user) || EXPLICIT_BOOKING_RE.test(user);
  const seeksInformation =
    (/\?/.test(user) && SEEK_INFO_QUESTION_RE.test(user)) ||
    INFO_PRICE_RE.test(user);
  const infoQuestionOnly =
    !affirmativeToOffer &&
    !explicitBookingNow &&
    !explicitContactRequest &&
    seeksInformation;

  const isLeadRaw =
    affirmativeToOffer ||
    has(RE.contactRequest, user) ||
    has(RE.consultation, user) ||
    has(RE.installation, user) ||
    (has(RE.intent, user) &&
      (has(RE.problem, user) ||
        has(RE.rooms, user) ||
        has(RE.address, user))) ||
    explicitContactRequest;
  const isLead = !infoQuestionOnly && isLeadRaw;
  if (infoQuestionOnly && isLeadRaw)
    reasons.push("informational_question_no_capture");

  if (!isLead)
    return {
      isLead: false,
      intent: "unknown",
      reasons,
      explicitContactRequest,
    };
  if (
    intent === "unknown" &&
    (has(RE.contactRequest, user) ||
      explicitContactRequest ||
      has(RE.intent, user) ||
      affirmativeToOffer)
  ) {
    reasons.push("lead_intent_needs_clarification");
  }
  return { isLead, intent, reasons, explicitContactRequest };
}

// One-shot capture: after the intent is known we ask for ALL data at once and
// accept it in one message or across several messages.
export type CaptureStep = "awaiting_intent" | "collecting";

export interface LeadCaptureState {
  intent: LeadIntent;
  step: CaptureStep;
  lang: "ro" | "ru" | "en";
  data: {
    full_name?: string;
    phone?: string;
    location_address?: string;
    affected_rooms_count?: number;
    /** Optional, opportunistic: rooms where the customer wants the system installed (as written). Never required to complete a lead. */
    installation_rooms?: string;
    preferred_install_date?: string;
    preferred_install_weekday?: string;
    preferred_install_time?: string;
    preferred_install_notes?: string;
  };
  /** Every message the customer sent during this capture (used for extraction). */
  rawMessages: string[];
  /** Per-field re-ask attempt counter for deterministic validation. */
  fieldAttempts?: Partial<Record<LeadField, number>>;
  /** Messages that may contain schedule preference (accumulated across turns). */
  scheduleRawMessages: string[];
  startedAt: number;
  updatedAt: number;
}

export interface LeadCaptureResult {
  reply: string;
  done: boolean;
  invalid?: boolean;
  /** Required fields still not provided. */
  missing?: LeadField[];
  /** Fields provided but rejected by validation. */
  invalidFields?: LeadField[];
  extractor?: "llm" | "fallback";
  quickReplies?: Array<{
    content_type: "text" | "user_phone_number";
    title?: string;
    payload?: string;
  }>;
  submission?: {
    intent: "consultation" | "installation_request";
    full_name: string;
    phone: string;
    location_address?: string;
    affected_rooms_count?: number;
    installation_rooms?: string;
    preferred_install_date?: string | null;
    preferred_install_weekday?: string | null;
    preferred_install_time?: string | null;
    preferred_install_notes?: string | null;
  };
  scheduleResult?: ScheduleExtractResult;
  scheduleFollowup?: "ask" | "clarify" | "saved" | "none";
}

function normLang(lang: string): "ro" | "ru" | "en" {
  if (lang === "ru" || lang === "en") return lang;
  return "ro";
}

export function isCancelLeadCapture(text: string): boolean {
  return /^(anuleaza|anulează|cancel|stop|renunta|renunță|отмена|стоп|отменить)$/i.test(
    text.trim(),
  );
}

export function isLateContactComplaint(text: string): boolean {
  const t = (text || "").trim().toLowerCase();
  if (!t) return false;

  const mentionsNoContact =
    /(?:nu\s+m[- ]?a\s+sunat|nu\s+m-a\s+contactat|nimeni\s+nu\s+(?:m[- ]?a\s+sunat|a\s+sunat|m[- ]?a\s+contactat|a\s+contactat)|n-?a\s+sunat\s+nimeni|nu\s+am\s+primit\s+(?:un\s+)?apel|nu\s+am\s+fost\s+contactat|никто\s+не\s+(?:позвонил|звонил|связался)|не\s+позвонили|мне\s+не\s+позвонили|не\s+перезвонили|я\s+не\s+дождал(?:ся|ась)|no\s+one\s+called|nobody\s+called|didn'?t\s+call\s+me|haven'?t\s+(?:been\s+called|received\s+a\s+call)|not\s+contacted)/i.test(
      t,
    );
  const mentionsWaitOrDelay =
    /(?:60\s*(?:de\s*)?(?:min(?:ute)?|минут|minutes?)|(?:a|au)\s+trecut\s+\d+\s*(?:de\s*)?min|прошл(?:о|и)\s+\d+\s*минут|passed\s+\d+\s*minutes?|more\s+than\s+(?:an\s+hour|1\s*hour|60\s*minutes?)|over\s+an\s+hour|tot\s+aștept|inca\s+astept|încă\s+aștept|все\s+еще\s+жду|всё\s+ещё\s+жду|до\s+сих\s+пор\s+не|still\s+waiting)/i.test(
      t,
    );
  const explicitTimingQuestion =
    /(?:c[aâ]t\s+mai\s+a[șs]tept|cand\s+ma\s+sun|când\s+mă\s+sun|когда\s+позвон|сколько\s+ещ[её]\s+ждать|when\s+will\s+you\s+call|when\s+will\s+someone\s+call)/i.test(
      t,
    );

  // "Nobody called" is enough. "60 min/passed/waiting" is enough when it's a status complaint.
  return (
    mentionsNoContact ||
    (mentionsWaitOrDelay &&
      (explicitTimingQuestion ||
        mentionsNoContact ||
        /(?:sunat|apel|call|звон|contact)/i.test(t))) ||
    (mentionsWaitOrDelay && /\?/.test(t))
  );
}

export function buildLateContactReply(input: {
  lang: string;
  leadSubmitted: boolean;
  elapsedMinutes?: number | null;
}): string {
  const l = normLang(input.lang);
  const sched = getScheduleContext();
  const elapsed =
    typeof input.elapsedMinutes === "number" &&
    Number.isFinite(input.elapsedMinutes)
      ? Math.max(0, Math.floor(input.elapsedMinutes))
      : null;
  const passed60 = elapsed != null ? elapsed >= 60 : true;

  const when = (() => {
    if (l === "ru") {
      if (sched.isSunday || (sched.isSaturday && sched.hour >= 20)) {
        return "Свяжемся с вами в понедельник, начиная с 09:00, в рабочее время (09:00–20:00).";
      }
      if (sched.inHours) {
        return "Свяжемся с вами сегодня в рабочее время (09:00–20:00), как только консультант освободится.";
      }
      if (sched.hour < 9) {
        return "Свяжемся с вами сегодня после 09:00, в рабочее время (09:00–20:00).";
      }
      return "Свяжемся с вами завтра в рабочее время (09:00–20:00).";
    }
    if (l === "en") {
      if (sched.isSunday || (sched.isSaturday && sched.hour >= 20)) {
        return "We’ll contact you on Monday starting at 09:00, during our working hours (09:00–20:00).";
      }
      if (sched.inHours) {
        return "We’ll contact you today during our working hours (09:00–20:00), as soon as a consultant is available.";
      }
      if (sched.hour < 9) {
        return "We’ll contact you today after 09:00, during our working hours (09:00–20:00).";
      }
      return "We’ll contact you tomorrow during our working hours (09:00–20:00).";
    }
    if (sched.isSunday || (sched.isSaturday && sched.hour >= 20)) {
      return "Vă contactăm luni, începând cu ora 09:00, în programul nostru de lucru (09:00–20:00).";
    }
    if (sched.inHours) {
      return "Vă contactăm astăzi, în programul nostru de lucru (09:00–20:00), de îndată ce un consultant este disponibil.";
    }
    if (sched.hour < 9) {
      return "Vă contactăm astăzi, după ora 09:00, în programul nostru de lucru (09:00–20:00).";
    }
    return "Vă contactăm mâine, în programul nostru de lucru (09:00–20:00).";
  })();

  if (!input.leadSubmitted) {
    if (l === "ru") {
      return `Понимаю вас. Обычно мы связываемся примерно в течение 60 минут — это ориентировочное время, иногда возможна небольшая задержка, если консультант занят. Если вы уже оставляли заявку, переживать не нужно: команда обязательно свяжется с вами в рабочее время (09:00–20:00). Если заявку ещё не оставляли, могу принять данные прямо здесь в чате. Хотите оставить заявку сейчас?`;
    }
    if (l === "en") {
      return `I understand. We usually get in touch within about 60 minutes — that’s a normal response time, not a strict deadline, and small delays can happen when a consultant is busy. If you’ve already left a request, no worries: our team will definitely contact you during working hours (09:00–20:00). If you haven’t left your details yet, I can take them right here in chat. Would you like to leave a request now?`;
    }
    return `Vă înțeleg. De obicei, revenim cu un apel în aproximativ 60 de minute — este un timp obișnuit de răspuns, nu un termen-limită strict, iar uneori pot apărea mici întârzieri dacă specialistul este ocupat. Dacă ați lăsat deja o solicitare, nu trebuie să vă faceți griji: echipa noastră vă va contacta în programul de lucru (09:00–20:00). Dacă nu ați lăsat încă datele, le putem prelua chiar aici în chat. Doriți să lăsați o solicitare acum?`;
  }

  const earlyHint = elapsed != null && elapsed < 60;
  if (l === "ru") {
    const timing = earlyHint
      ? `С момента заявки прошло около ${elapsed} мин., поэтому мы ещё в обычном интервале ответа.`
      : "Извините за ожидание.";
    return `${timing} Ваша заявка уже зарегистрирована, повторно отправлять её не нужно. Обычно мы связываемся примерно в течение 60 минут — это ориентировочное время, а не строгий срок: иногда консультант может быть занят. ${when} Если у вас есть другие вопросы, я на связи и готов помочь.`;
  }
  if (l === "en") {
    const timing = earlyHint
      ? `It’s been about ${elapsed} minutes since your request, so we’re still within the usual response window.`
      : "Sorry for the wait.";
    return `${timing} Your request is already registered — there’s no need to submit it again. We usually contact customers within about 60 minutes; that’s a normal response time, not a strict deadline, and small delays can happen when a consultant is busy. ${when} If you have any other questions, I’m here to help.`;
  }
  const timing = earlyHint
    ? `Au trecut aproximativ ${elapsed} minute de la solicitare, deci suntem încă în intervalul obișnuit de răspuns.`
    : "Ne cerem scuze pentru întârziere.";
  return `${timing} Solicitarea dumneavoastră este deja înregistrată — nu este nevoie să o trimiteți din nou. De obicei, specialiștii noștri contactează clienții în aproximativ 60 de minute, însă acesta este un timp obișnuit de răspuns, nu un termen-limită strict; uneori pot apărea mici întârzieri dacă specialistul este ocupat. ${when} Dacă aveți și alte întrebări, rămân la dispoziție.`;
}

export function startLeadCapture(
  intent: LeadIntent,
  lang: string,
  existingName?: string | null,
  seedMessages?: string[] | null,
): { state: LeadCaptureState; prompt: LeadCaptureResult } {
  const l = normLang(lang);
  const state: LeadCaptureState = {
    intent,
    step: intent === "unknown" ? "awaiting_intent" : "collecting",
    lang: l,
    data: {},
    rawMessages: [],
    fieldAttempts: {},
    scheduleRawMessages: [],
    startedAt: Date.now(),
    updatedAt: Date.now(),
  };
  if (existingName && intent !== "unknown") {
    state.data.full_name = existingName.trim().slice(0, 120);
  }
  // Seed with recent user messages from the conversation so facts already
  // stated (rooms, address, phone) are not re-asked.
  if (seedMessages && seedMessages.length) {
    const cleaned = seedMessages
      .map((m) => (m || "").trim().replace(/\s+/g, " ").slice(0, 2000))
      .filter((m) => m.length > 0)
      .slice(-8);
    state.rawMessages = cleaned;
  }
  return { state, prompt: promptForStep(state) };
}

const FIELD_LABELS: Record<"ro" | "ru" | "en", Record<LeadField, string>> = {
  ro: {
    full_name: "numele și prenumele",
    phone: "numărul de telefon",
    location_address: "localitatea și adresa (complet)",
    affected_rooms_count:
      "numărul de camere cu probleme (umiditate/condens/mucegai)",
  },
  ru: {
    full_name: "имя и фамилию",
    phone: "номер телефона",
    location_address: "населённый пункт и адрес (полностью)",
    affected_rooms_count:
      "количество комнат с проблемой (влажность/конденсат/плесень)",
  },
  en: {
    full_name: "your full name",
    phone: "your phone number",
    location_address: "your city/locality and full address",
    affected_rooms_count:
      "number of rooms with problems (humidity/condensation/mold)",
  },
};

function fieldListMessage(l: "ro" | "ru" | "en", fields: LeadField[]): string {
  // Keep it short and end with one clear ask.
  if (fields.length === 1) {
    const f = fields[0];
    if (f === "phone") {
      return l === "ru"
        ? "Отлично. Какой номер телефона для связи?"
        : l === "en"
          ? "Great. What phone number can we reach you at?"
          : "Perfect. La ce număr de telefon vă putem contacta?";
    }
    if (f === "full_name") {
      return l === "ru"
        ? "Хорошо. Как вас зовут (имя и фамилия)?"
        : l === "en"
          ? "Sure. What is your full name?"
          : "Bine. Cum vă numiți (nume și prenume)?";
    }
    if (f === "affected_rooms_count") {
      return l === "ru"
        ? "Понял. Во скольких комнатах у вас есть проблемы с влажностью, конденсатом или плесенью?"
        : l === "en"
          ? "Got it. In how many rooms do you have problems with humidity, condensation or mold?"
          : "Am înțeles. În câte camere aveți probleme cu umiditatea, condensul sau mucegaiul?";
    }
    if (f === "location_address") {
      return l === "ru"
        ? "Хорошо. Укажите, пожалуйста, населённый пункт и полный адрес для установки."
        : l === "en"
          ? "Sure. What is your city/locality and full installation address?"
          : "Bine. Care este localitatea și adresa completă pentru instalare?";
    }
  }

  const intro =
    l === "ru"
      ? "Хорошо, могу это оформить прямо здесь. Напишите, пожалуйста:"
      : l === "en"
        ? "Sure, I can arrange that right here. Please send:"
        : "Sigur, putem face asta chiar aici. Scrieți-mi, vă rog:";
  const outro =
    l === "ru"
      ? "Можете написать всё в одном сообщении или по частям."
      : l === "en"
        ? "You can send everything in one message or in separate messages."
        : "Le puteți trimite într-un singur mesaj sau pe rând.";
  const numbered = fields
    .map((f, i) => `${i + 1}. ${FIELD_LABELS[l][f]}`)
    .join("\n");
  return `${intro}\n\n${numbered}\n\n${outro}`;
}

export function missingReply(
  l: "ro" | "ru" | "en",
  missing: LeadField[],
  invalid: LeadField[],
): string {
  // Prefer one clear question when only one thing is missing and nothing invalid.
  if (!invalid.length && missing.length === 1) {
    return fieldListMessage(l, missing);
  }

  const parts: string[] = [];
  if (invalid.length) {
    const head =
      l === "ru"
        ? "Проверьте, пожалуйста, эти данные:"
        : l === "en"
          ? "Please check these details:"
          : "Verificați, vă rog, aceste date:";
    parts.push(head);
    invalid.forEach((f, i) => {
      parts.push(`${i + 1}. ${invalidFieldMessage(l, f)}`);
    });
  }
  if (missing.length) {
    if (parts.length > 0) parts.push("");
    const head =
      l === "ru"
        ? "Ещё нужно:"
        : l === "en"
          ? "I still need:"
          : "Mai am nevoie de:";
    parts.push(head);
    missing.forEach((f, i) => {
      parts.push(`${i + 1}. ${FIELD_LABELS[l][f]}`);
    });
  }
  const outro =
    l === "ru"
      ? "Можете написать это одним сообщением или по частям."
      : l === "en"
        ? "You can send it in one message or in separate messages."
        : "Le puteți trimite într-un singur mesaj sau pe rând.";
  return `${parts.join("\n")}\n\n${outro}`;
}

function invalidFieldMessage(l: "ro" | "ru" | "en", f: LeadField): string {
  if (f === "phone") return invalidPhone(l);
  if (f === "affected_rooms_count") return invalidRooms(l);
  if (f === "location_address") return invalidLocationAddress(l);
  return invalidName(l);
}

function phoneQuickReply(): NonNullable<LeadCaptureResult["quickReplies"]> {
  return [{ content_type: "user_phone_number" }];
}

export function promptForStep(state: LeadCaptureState): LeadCaptureResult {
  const l = state.lang;
  if (state.step === "awaiting_intent") {
    return {
      reply:
        l === "ru"
          ? "Что вам нужно — консультация или заявка на установку?"
          : l === "en"
            ? "What do you need — a consultation or an installation request?"
            : "Ce aveți nevoie — o consultație sau o cerere de instalare?",
      done: false,
      quickReplies: [
        {
          content_type: "text",
          title:
            l === "ru"
              ? "Консультация"
              : l === "en"
                ? "Consultation"
                : "Consultație",
          payload: "lead:intent:consultation",
        },
        {
          content_type: "text",
          title:
            l === "ru"
              ? "Заявка на установку"
              : l === "en"
                ? "Installation request"
                : "Cerere instalare",
          payload: "lead:intent:installation_request",
        },
      ],
    };
  }

  // collecting: ask for EVERYTHING in a single message.
  const intent: ExtractIntent =
    state.intent === "installation_request"
      ? "installation_request"
      : "consultation";
  const missing = requiredFields(intent).filter((f) => !state.data[f]);
  return {
    reply: fieldListMessage(l, missing),
    done: false,
    quickReplies: missing.includes("phone") ? phoneQuickReply() : undefined,
  };
}

function invalidPhone(lang: "ro" | "ru" | "en"): string {
  return lang === "ru"
    ? "Номер телефона не выглядит правильным. Отправьте, пожалуйста, номер в формате +373..."
    : lang === "en"
      ? "That phone number doesn't look valid. Please send it in +373... format."
      : "Numărul de telefon nu pare valid. Trimiteți, vă rog, numărul în format +373...";
}
function invalidRooms(lang: "ro" | "ru" | "en"): string {
  return lang === "ru"
    ? "Укажите, пожалуйста, число комнат (например: 2)."
    : lang === "en"
      ? "Please enter the number of rooms (for example: 2)."
      : "Indicați, vă rog, numărul de camere (de exemplu: 2).";
}
function invalidName(lang: "ro" | "ru" | "en"): string {
  return lang === "ru"
    ? "Напишите, пожалуйста, имя и фамилию."
    : lang === "en"
      ? "Please write your full name."
      : "Scrieți, vă rog, numele și prenumele.";
}
function invalidLocationAddress(lang: "ro" | "ru" | "en"): string {
  return lang === "ru"
    ? "Напишите, пожалуйста, населённый пункт и полный адрес."
    : lang === "en"
      ? "Please write your city/locality and full address."
      : "Scrieți, vă rog, localitatea și adresa completă.";
}
function invalidAddress(lang: "ro" | "ru" | "en"): string {
  return lang === "ru"
    ? "Напишите, пожалуйста, адрес установки."
    : lang === "en"
      ? "Please write the installation address."
      : "Scrieți, vă rog, adresa pentru instalare.";
}

async function extractFor(
  state: LeadCaptureState,
  intent: ExtractIntent,
): Promise<{ fields: ExtractedFields; extractor: "llm" | "fallback" }> {
  try {
    return await extractLeadFields({
      intent,
      lang: state.lang,
      messages: state.rawMessages,
    });
  } catch (e) {
    console.error("[Lead] extraction error:", e);
    return { fields: {}, extractor: "fallback" };
  }
}

/**
 * One-shot validation: the customer may send ALL the requested data in one
 * message or spread across several messages. Everything collected so far is
 * extracted in a single pass, validated, and answered with only what is
 * still missing/invalid.
 */
export async function applyLeadCaptureInput(
  state: LeadCaptureState,
  text: string,
): Promise<LeadCaptureResult> {
  const l = state.lang;
  const v = (text || "").trim().replace(/\s+/g, " ");
  state.updatedAt = Date.now();
  if (v) {
    state.rawMessages.push(v.slice(0, 2000));
    if (state.rawMessages.length > 12) {
      state.rawMessages = state.rawMessages.slice(-12);
    }
  }

  if (state.step === "awaiting_intent") {
    const low = v.toLowerCase();
    if (/consult|консульта/.test(low)) state.intent = "consultation";
    else if (/instal|montaj|установ|монтаж|заяв/.test(low))
      state.intent = "installation_request";
    else {
      return {
        reply:
          l === "ru"
            ? "Пожалуйста, выберите: консультация или заявка на установку."
            : l === "en"
              ? "Please choose: consultation or installation request."
              : "Alegeți, vă rog: consultație sau cerere de instalare.",
        done: false,
        invalid: true,
        quickReplies: promptForStep({ ...state, step: "awaiting_intent" })
          .quickReplies,
      };
    }
    // Intent known: this very message may already contain data -> fall through.
    state.step = "collecting";
  }

  const intent: ExtractIntent =
    state.intent === "installation_request"
      ? "installation_request"
      : "consultation";

  const { fields, extractor } = await extractFor(state, intent);
  const invalid: LeadField[] = [];

  if (fields.full_name) {
    const name = fields.full_name.trim().replace(/\s+/g, " ");
    if (name.length >= 2 && name.length <= 120) {
      const nv = validateName(name);
      const attempts = state.fieldAttempts?.full_name ?? 0;
      if (nv.plausible || attempts >= 2) {
        state.data.full_name = name;
      } else {
        if (!state.data.full_name) invalid.push("full_name");
        state.fieldAttempts = {
          ...(state.fieldAttempts || {}),
          full_name: attempts + 1,
        };
      }
    } else if (!state.data.full_name) invalid.push("full_name");
  }
  if (fields.phone) {
    const norm = fields.phone.replace(/[\s\-().]/g, "");
    if (/^\+?[0-9]{7,15}$/.test(norm)) {
      const pv = validatePhone(norm);
      const attempts = state.fieldAttempts?.phone ?? 0;
      if (pv.prefixValid || pv.isMoldova === false || attempts >= 2) {
        // Accept foreign-format numbers (diaspora) and after 2 attempts.
        state.data.phone = norm;
      } else {
        if (!state.data.phone) invalid.push("phone");
        state.fieldAttempts = {
          ...(state.fieldAttempts || {}),
          phone: attempts + 1,
        };
      }
    } else if (!state.data.phone) invalid.push("phone");
  }
  if (fields.location_address && intent === "installation_request") {
    const a = fields.location_address.trim().replace(/\s+/g, " ");
    if (a.length >= 5 && a.length <= 240) {
      const av = validateAddress(a);
      const attempts = state.fieldAttempts?.location_address ?? 0;
      if (av.plausible || attempts >= 2) {
        state.data.location_address = a;
      } else {
        // LLM-assisted normalization for flexible/colloquial addresses.
        let accepted = false;
        let normalizedValue = a;
        let missingNumber = false;
        try {
          const norm = await normalizeAddressWithLlm(a, state.lang);
          if (norm.isMoldova && norm.confidence >= 0.6) {
            accepted = true;
            if (norm.normalized) normalizedValue = norm.normalized;
            if (norm.missing.includes("number") && !norm.number) missingNumber = true;
          }
        } catch (e) {
          // fall back to deterministic behavior below
        }
        if (accepted) {
          // If only the house number is missing, accept the normalized
          // address but mark location as needing the number on first attempt.
          if (missingNumber && attempts === 0 && !state.data.location_address) {
            state.data.location_address = normalizedValue;
            invalid.push("location_address");
            state.fieldAttempts = {
              ...(state.fieldAttempts || {}),
              location_address: attempts + 1,
            };
            // stash the partial normalized address for a targeted prompt
            (state as any)._addressMissingNumber = true;
          } else {
            state.data.location_address = normalizedValue;
          }
        } else {
          if (!state.data.location_address) invalid.push("location_address");
          state.fieldAttempts = {
            ...(state.fieldAttempts || {}),
            location_address: attempts + 1,
          };
        }
      }
    } else if (!state.data.location_address) invalid.push("location_address");
  }
  if (typeof fields.affected_rooms_count === "number") {
    const n = fields.affected_rooms_count;
    if (Number.isInteger(n) && n >= 1 && n <= 50)
      state.data.affected_rooms_count = n;
    else if (typeof state.data.affected_rooms_count !== "number")
      invalid.push("affected_rooms_count");
  }
  // Optional: rooms where the system should be installed, if stated.
  // Never blocks lead completion and never marks the lead invalid.
  if (fields.installation_rooms) {
    const rooms = fields.installation_rooms.trim().replace(/\s+/g, " ");
    if (rooms.length >= 2 && rooms.length <= 240)
      state.data.installation_rooms = rooms;
  }

  // Installation-only: capture preferred date/time (optional, but validated when present).
  let scheduleResult: ScheduleExtractResult | undefined;
  let scheduleFollowup: LeadCaptureResult["scheduleFollowup"] = "none";
  if (intent === "installation_request") {
    const scheduleSignal =
      looksLikeSchedulePreference(v) || state.scheduleRawMessages.length > 0;
    if (v && (scheduleSignal || looksLikeSchedulePreference(v))) {
      // accumulate schedule messages (keep small)
      if (scheduleSignal) {
        state.scheduleRawMessages.push(v.slice(0, 500));
        if (state.scheduleRawMessages.length > 8)
          state.scheduleRawMessages = state.scheduleRawMessages.slice(-8);
      }
    }
    if (state.scheduleRawMessages.length > 0 || scheduleSignal) {
      const msgs =
        state.scheduleRawMessages.length > 0
          ? state.scheduleRawMessages
          : v
            ? [v]
            : [];
      if (msgs.length > 0) {
        try {
          scheduleResult = await extractPreferredInstallSchedule({
            messages: msgs,
            lang: l,
          });
        } catch (e) {
          console.error("[Lead] schedule extraction failed:", e);
        }
      }
      if (scheduleResult) {
        if (scheduleResult.status === "valid") {
          state.data.preferred_install_date = scheduleResult.date || undefined;
          state.data.preferred_install_weekday =
            scheduleResult.weekday || undefined;
          state.data.preferred_install_time = scheduleResult.time || undefined;
          state.data.preferred_install_notes =
            scheduleResult.notes || undefined;
          scheduleFollowup = "saved";
        } else if (scheduleResult.status === "no_preference") {
          state.data.preferred_install_date = undefined;
          state.data.preferred_install_weekday = undefined;
          state.data.preferred_install_time = undefined;
          state.data.preferred_install_notes =
            scheduleResult.notes || "fara preferinta";
          scheduleFollowup = "saved"; // explicit no-preference is a resolved state
        } else if (
          scheduleResult.status === "partial" ||
          scheduleResult.status === "invalid"
        ) {
          // Try merge with previously saved schedule (e.g. user changed only the time).
          const merged = mergeScheduleWithSaved(scheduleResult, {
            date: state.data.preferred_install_date ?? null,
            weekday: state.data.preferred_install_weekday ?? null,
            time: state.data.preferred_install_time ?? null,
          });
          if (merged) {
            state.data.preferred_install_date = merged.date || undefined;
            state.data.preferred_install_weekday = merged.weekday || undefined;
            state.data.preferred_install_time = merged.time || undefined;
            state.data.preferred_install_notes = merged.notes || undefined;
            scheduleResult = merged;
            scheduleFollowup = "saved";
          } else {
            // keep partial date if deterministically valid in result (it may be set), but don't mark saved
            if (scheduleResult.date && scheduleResult.weekday) {
              state.data.preferred_install_date = scheduleResult.date;
              state.data.preferred_install_weekday = scheduleResult.weekday;
            }
            if (scheduleResult.time)
              state.data.preferred_install_time = scheduleResult.time;
            scheduleFollowup = "clarify";
          }
        } else {
          // not_schedule: ignore
          scheduleFollowup = "none";
        }
      }
    }
  }

  const required = requiredFields(intent);

  // Track re-ask attempts per missing field so a stubborn/unclear value does
  // not loop forever: after MAX_ATTEMPTS we stop requiring that field and let
  // the lead complete (marked suspicious by the quality score later).
  const MAX_ATTEMPTS = 2;
  for (const f of required) {
    if (!state.data[f]) {
      const attempts = state.fieldAttempts?.[f] ?? 0;
      state.fieldAttempts = {
        ...(state.fieldAttempts || {}),
        [f]: attempts + 1,
      };
    }
  }
  const missing = required.filter((f) => {
    if (state.data[f]) return false;
    if (invalid.includes(f)) return false;
    const attempts = state.fieldAttempts?.[f] ?? 0;
    if (attempts > MAX_ATTEMPTS) return false;
    return true;
  });

  if (!missing.length && !invalid.length) {
    const done = complete(state);
    // Attach schedule follow-up. Lead is still submitted (do not block on schedule).
    if (intent === "installation_request") {
      if (scheduleFollowup === "saved" && scheduleResult?.status === "valid") {
        done.reply = `${done.reply}\n\n${buildScheduleSavedMessage(l, scheduleResult)}`;
        done.scheduleFollowup = "saved";
        done.scheduleResult = scheduleResult;
      } else if (
        scheduleFollowup === "saved" &&
        scheduleResult?.status === "no_preference"
      ) {
        done.reply = `${done.reply}\n\n${buildScheduleNoPreferenceMessage(l)}`;
        done.scheduleFollowup = "saved";
        done.scheduleResult = scheduleResult;
      } else if (scheduleFollowup === "clarify" && scheduleResult) {
        done.reply = `${done.reply}\n\n${buildScheduleClarifyMessage(l, scheduleResult)}`;
        done.scheduleFollowup = "clarify";
        done.scheduleResult = scheduleResult;
      } else {
        // no schedule provided -> proactive ask
        done.reply = `${done.reply}\n\n${buildScheduleAskMessage(l)}`;
        done.scheduleFollowup = "ask";
        done.scheduleResult = scheduleResult;
      }
    }
    return { ...done, extractor };
  }

  // Required fields still missing. If user gave schedule info in same message, keep it (already accumulated)
  // and gently include schedule clarification only when relevant; otherwise focus on missing contact fields.
  let reply = missingReply(l, missing, invalid);
  if (
    intent === "installation_request" &&
    scheduleFollowup === "clarify" &&
    scheduleResult
  ) {
    reply = `${reply}\n\n${buildScheduleClarifyMessage(l, scheduleResult)}`;
  }
  return {
    reply,
    done: false,
    invalid: invalid.length > 0,
    missing,
    invalidFields: invalid,
    extractor,
    quickReplies:
      missing.includes("phone") || invalid.includes("phone")
        ? phoneQuickReply()
        : undefined,
    scheduleResult,
    scheduleFollowup,
  };
}

type ScheduleContext = {
  inHours: boolean;
  isSunday: boolean;
  isSaturday: boolean;
  hour: number;
};

export function getScheduleContext(): ScheduleContext {
  try {
    const now = new Date();
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "Europe/Chisinau",
      hour: "2-digit",
      hour12: false,
      weekday: "short",
    }).formatToParts(now);
    const hourStr = parts.find((p) => p.type === "hour")?.value || "0";
    const weekday = (
      parts.find((p) => p.type === "weekday")?.value || ""
    ).toLowerCase();
    const hour = parseInt(hourStr, 10);
    const isSunday = weekday.startsWith("sun");
    const isSaturday = weekday.startsWith("sat");
    const inHours = !isSunday && hour >= 9 && hour < 20;
    return { inHours, isSunday, isSaturday, hour };
  } catch {
    return { inHours: true, isSunday: false, isSaturday: false, hour: 12 };
  }
}

function isWithinBusinessHours(): boolean {
  return getScheduleContext().inHours;
}

function complete(state: LeadCaptureState): LeadCaptureResult {
  const l = state.lang;
  const intent: "consultation" | "installation_request" =
    state.intent === "installation_request"
      ? "installation_request"
      : "consultation";
  const submission: LeadCaptureResult["submission"] = {
    intent,
    full_name: state.data.full_name || "",
    phone: state.data.phone || "",
    affected_rooms_count: state.data.affected_rooms_count || 0,
    ...(state.data.installation_rooms
      ? { installation_rooms: state.data.installation_rooms }
      : {}),
    ...(intent === "installation_request"
      ? {
          location_address: state.data.location_address || "",
          preferred_install_date: state.data.preferred_install_date ?? null,
          preferred_install_weekday:
            state.data.preferred_install_weekday ?? null,
          preferred_install_time: state.data.preferred_install_time ?? null,
          preferred_install_notes: state.data.preferred_install_notes ?? null,
        }
      : {}),
  };
  const sched = getScheduleContext();
  let reply: string;
  const typeLabel =
    l === "ru"
      ? intent === "installation_request"
        ? "заявку на установку"
        : "заявку на консультацию"
      : l === "en"
        ? intent === "installation_request"
          ? "installation request"
          : "consultation request"
        : intent === "installation_request"
          ? "cererea de instalare"
          : "cererea de consultație";

  if (l === "ru") {
    if (sched.inHours) {
      reply = `Спасибо! Мы получили данные и зарегистрировали ${typeLabel}. Передали команде — обычно в течение примерно 60 минут вам перезвонят для подтверждения (это ориентировочное время, иногда возможна небольшая задержка).`;
    } else if (sched.isSunday) {
      reply = `Спасибо! Мы получили данные и зарегистрировали ${typeLabel}. Передали команде — в понедельник вам перезвонят для подтверждения.`;
    } else if (sched.isSaturday && sched.hour >= 20) {
      reply = `Спасибо! Мы получили данные и зарегистрировали ${typeLabel}. Передали команде — в понедельник вам перезвонят для подтверждения.`;
    } else if (sched.hour >= 20) {
      reply = `Спасибо! Мы получили данные и зарегистрировали ${typeLabel}. Передали команде — завтра вам перезвонят для подтверждения.`;
    } else {
      reply = `Спасибо! Мы получили данные и зарегистрировали ${typeLabel}. Передали команде — сегодня вам перезвонят, как только консультант будет на связи.`;
    }
  } else if (l === "en") {
    if (sched.inHours) {
      reply = `Thank you! We got your details and registered your ${typeLabel}. We’ve passed it to the team, and we’ll usually call you within about 60 minutes to confirm (that’s a normal response time, so a small delay is possible).`;
    } else if (sched.isSunday) {
      reply = `Thank you! We got your details and registered your ${typeLabel}. We’ve passed it to the team, and we’ll give you a call on Monday to confirm.`;
    } else if (sched.isSaturday && sched.hour >= 20) {
      reply = `Thank you! We got your details and registered your ${typeLabel}. We’ve passed it to the team, and we’ll give you a call on Monday to confirm.`;
    } else if (sched.hour >= 20) {
      reply = `Thank you! We got your details and registered your ${typeLabel}. We’ve passed it to the team, and we’ll give you a call tomorrow to confirm.`;
    } else {
      reply = `Thank you! We got your details and registered your ${typeLabel}. We’ve passed it to the team, and we’ll give you a call later today as soon as a consultant is available.`;
    }
  } else {
    if (sched.inHours) {
      reply = `Mulțumim! Am primit datele și am înregistrat ${typeLabel}. Le-am transmis echipei și, de obicei, vă sunăm în aproximativ 60 de minute pentru confirmare (este un timp orientativ, pot apărea mici întârzieri).`;
    } else if (sched.isSunday) {
      reply = `Mulțumim! Am primit datele și am înregistrat ${typeLabel}. Le-am transmis echipei, iar luni vă sunăm pentru confirmare.`;
    } else if (sched.isSaturday && sched.hour >= 20) {
      reply = `Mulțumim! Am primit datele și am înregistrat ${typeLabel}. Le-am transmis echipei, iar luni vă sunăm pentru confirmare.`;
    } else if (sched.hour >= 20) {
      reply = `Mulțumim! Am primit datele și am înregistrat ${typeLabel}. Le-am transmis echipei, iar mâine vă sunăm pentru confirmare.`;
    } else {
      reply = `Mulțumim! Am primit datele și am înregistrat ${typeLabel}. Le-am transmis echipei și vă sunăm astăzi, imediat ce un consultant este disponibil.`;
    }
  }
  const privacyUrl =
    l === "ru"
      ? "https://ventprime.md/ru/politika-konfidencialnosti"
      : l === "en"
        ? "https://ventprime.md/en/privacy-policy"
        : "https://ventprime.md/ro/confidentialitate";
  const privacyLabel =
    l === "ru"
      ? "Политика конфиденциальности"
      : l === "en"
        ? "Privacy Policy"
        : "Politica de confidențialitate";
  reply = `${reply}\n\n${privacyLabel}: ${privacyUrl}`;
  return { reply, done: true, submission };
}

export function cancelLeadCapture(lang: string): string {
  const l = normLang(lang);
  return l === "ru"
    ? "Хорошо, остановил. Если понадобится, просто напишите."
    : l === "en"
      ? "Okay, stopped. If you need help, just write me."
      : "Bine, am oprit. Dacă aveți nevoie, scrieți-mi.";
}
