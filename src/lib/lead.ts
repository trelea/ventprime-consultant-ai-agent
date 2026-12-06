import {
  extractLeadFields,
  requiredFields,
  type ExtractedFields,
  type ExtractIntent,
  type LeadField,
} from "./leadExtract.js";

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
    /(?:consultatie|consultație|consultare|consiliere|\bsfat\b|vreau.*consult|programare|programeaza|programează|sunati-?ma|suna-?ma|sună-mă|sunați-mă|\bapel\b|\bcallback\b|call back|call me|book(?: a)? call|\bconsultation\b|\badvice\b|oferta|ofertă|cotatie|cotație|deviz|позвон|консультац|созвон|перезвоните|записаться|хочу совет|предложен)/i,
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
    /^(?:da|dap|daa|daaa|ok|okay|okey|sigur|bine|desigur|perfect|super|hai|hai sa|hai să|hai sa continuam|hai să continuăm|continuam|continuăm|mergem|mergem mai departe|vreau|da vreau|da sigur|da hai|da hai sa continuam|da hai să continuăm|yes|yeah|yep|sure|go ahead|let'?s do it|let'?s continue|continue|да|ок|хорошо|конечно|давай|продолжим|хочу|ага)\b[!.,\s]*$/i,
  assistantOfferConsultation:
    /(?:consultatie|consultație|consultare|programare|consultation|консультац|запис)/i,
  assistantOfferInstallation:
    /(?:instalare|montaj|cerere.*instal|installation request|установк|монтаж|заявк)/i,
  assistantOfferNextStep:
    /(?:mergem mai departe|continuam|continuăm|dori[țt]i|doriti|vrei|vreti|vreți|program|consulta|instal|next step|shall we|would you like|хотите|давайте|перейд)/i,
};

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
      intent =
        prevOfferedInstall && !prevOfferedConsult
          ? "installation_request"
          : "consultation";
    }
  }

  const isLead =
    affirmativeToOffer ||
    has(RE.contactRequest, user) ||
    has(RE.consultation, user) ||
    has(RE.installation, user) ||
    (has(RE.intent, user) &&
      (has(RE.problem, user) ||
        has(RE.rooms, user) ||
        has(RE.address, user))) ||
    explicitContactRequest;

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
  };
  /** Every message the customer sent during this capture (used for extraction). */
  rawMessages: string[];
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
  };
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

export function startLeadCapture(
  intent: LeadIntent,
  lang: string,
  existingName?: string | null,
): { state: LeadCaptureState; prompt: LeadCaptureResult } {
  const l = normLang(lang);
  const state: LeadCaptureState = {
    intent,
    step: intent === "unknown" ? "awaiting_intent" : "collecting",
    lang: l,
    data: {},
    rawMessages: [],
    startedAt: Date.now(),
    updatedAt: Date.now(),
  };
  if (existingName && intent !== "unknown") {
    state.data.full_name = existingName.trim().slice(0, 120);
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
        ? "Понял. В скольких комнатах есть проблема?"
        : l === "en"
          ? "Got it. How many rooms are affected?"
          : "Am înțeles. În câte camere este problema?";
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
      ? "Можете написать всё одним сообщением?"
      : l === "en"
        ? "Could you send everything in one message?"
        : "Mi le puteți trimite într-un singur mesaj?";
  const numbered = fields.map((f, i) => `${i + 1}. ${FIELD_LABELS[l][f]}`).join("\n");
  return `${intro}\n\n${numbered}\n\n${outro}`;
}

function missingReply(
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
      ? "Можете написать это одним сообщением?"
      : l === "en"
        ? "Could you send it in one message?"
        : "Mi le puteți trimite într-un singur mesaj?";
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
    if (name.length >= 2 && name.length <= 120) state.data.full_name = name;
    else if (!state.data.full_name) invalid.push("full_name");
  }
  if (fields.phone) {
    const norm = fields.phone.replace(/[\s\-().]/g, "");
    if (/^\+?[0-9]{7,15}$/.test(norm)) state.data.phone = norm;
    else if (!state.data.phone) invalid.push("phone");
  }
  if (fields.location_address && intent === "installation_request") {
    const a = fields.location_address.trim().replace(/\s+/g, " ");
    if (a.length >= 5 && a.length <= 240) state.data.location_address = a;
    else if (!state.data.location_address) invalid.push("location_address");
  }
  if (typeof fields.affected_rooms_count === "number") {
    const n = fields.affected_rooms_count;
    if (Number.isInteger(n) && n >= 1 && n <= 50)
      state.data.affected_rooms_count = n;
    else if (typeof state.data.affected_rooms_count !== "number")
      invalid.push("affected_rooms_count");
  }

  const required = requiredFields(intent);
  const missing = required.filter(
    (f) => !state.data[f] && !invalid.includes(f),
  );

  if (!missing.length && !invalid.length) {
    const done = complete(state);
    return { ...done, extractor };
  }

  return {
    reply: missingReply(l, missing, invalid),
    done: false,
    invalid: invalid.length > 0,
    missing,
    invalidFields: invalid,
    extractor,
    quickReplies:
      missing.includes("phone") || invalid.includes("phone")
        ? phoneQuickReply()
        : undefined,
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
    ...(intent === "installation_request"
      ? {
          location_address: state.data.location_address || "",
        }
      : {}),
  };
  const sched = getScheduleContext();
  let reply: string;

  if (l === "ru") {
    if (sched.inHours) {
      reply =
        "Спасибо! Данные получили. Передали команде — в течение 60 минут вам перезвонят для подтверждения.";
    } else if (sched.isSunday) {
      reply =
        "Спасибо! Данные получили. Передали команде — в понедельник вам перезвонят для подтверждения.";
    } else if (sched.isSaturday && sched.hour >= 20) {
      reply =
        "Спасибо! Данные получили. Передали команде — в понедельник вам перезвонят для подтверждения.";
    } else if (sched.hour >= 20) {
      reply =
        "Спасибо! Данные получили. Передали команде — завтра вам перезвонят для подтверждения.";
    } else {
      reply =
        "Спасибо! Данные получили. Передали команде — сегодня вам перезвонят, как только консультант будет на связи.";
    }
  } else if (l === "en") {
    if (sched.inHours) {
      reply =
        "Thank you! We got your details. We’ve passed them to the team, and we’ll give you a call within 60 minutes to confirm.";
    } else if (sched.isSunday) {
      reply =
        "Thank you! We got your details. We’ve passed them to the team, and we’ll give you a call on Monday to confirm.";
    } else if (sched.isSaturday && sched.hour >= 20) {
      reply =
        "Thank you! We got your details. We’ve passed them to the team, and we’ll give you a call on Monday to confirm.";
    } else if (sched.hour >= 20) {
      reply =
        "Thank you! We got your details. We’ve passed them to the team, and we’ll give you a call tomorrow to confirm.";
    } else {
      reply =
        "Thank you! We got your details. We’ve passed them to the team, and we’ll give you a call later today as soon as a consultant is available.";
    }
  } else {
    if (sched.inHours) {
      reply =
        "Mulțumim! Am primit datele. Le-am transmis echipei și vă sunăm în decurs de 60 de minute pentru confirmare.";
    } else if (sched.isSunday) {
      reply =
        "Mulțumim! Am primit datele. Le-am transmis echipei, iar luni vă sunăm pentru confirmare.";
    } else if (sched.isSaturday && sched.hour >= 20) {
      reply =
        "Mulțumim! Am primit datele. Le-am transmis echipei, iar luni vă sunăm pentru confirmare.";
    } else if (sched.hour >= 20) {
      reply =
        "Mulțumim! Am primit datele. Le-am transmis echipei, iar mâine vă sunăm pentru confirmare.";
    } else {
      reply =
        "Mulțumim! Am primit datele. Le-am transmis echipei și vă sunăm astăzi, de cum un consultant este disponibil.";
    }
  }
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
