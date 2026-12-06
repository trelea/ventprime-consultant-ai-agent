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
    /(?:\bvreau\b|\bdoresc\b|ma intereseaza|mă interesează|sunt interesat|sunt interesata|interesat|interesata|as dori|aș dori|cum procedam|cum procedăm|pasii urmatori|pașii următori|\bwhen can\b|\bi want\b|\bi need\b|\bwe need\b|\binterested\b|\bready\b|let's do it|хочу|мне нужно|интересует|готов|как заказать|как записаться)/i,
  contactRequest:
    /(?:contactati-?ma|contacteaza-?ma|contactează-mă|contactați-mă|vreau sa fiu contactat|vreau să fiu contactat|luati legatura|luați legătura|contact me|get in touch|reach me|свяжитесь со мной|свяжитесь|напишите мне)/i,
};

function has(re: RegExp, text: string): boolean {
  return re.test(text);
}

export function detectLeadIntent(input: {
  userText: string;
  assistantReply?: string;
  language?: string;
}): LeadDecision {
  const user = (input.userText || "").trim();
  const reply = (input.assistantReply || "").trim();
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

  const isLead =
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
      has(RE.intent, user))
  ) {
    reasons.push("lead_intent_needs_clarification");
  }
  return { isLead, intent, reasons, explicitContactRequest };
}

export type CaptureStep =
  | "awaiting_intent"
  | "awaiting_name"
  | "awaiting_phone"
  | "awaiting_address"
  | "awaiting_rooms";

export interface LeadCaptureState {
  intent: LeadIntent;
  step: CaptureStep;
  lang: "ro" | "ru" | "en";
  data: {
    full_name?: string;
    phone?: string;
    address?: string;
    affected_rooms_count?: number;
  };
  startedAt: number;
  updatedAt: number;
}

export interface LeadCaptureResult {
  reply: string;
  done: boolean;
  invalid?: boolean;
  quickReplies?: Array<{
    content_type: "text" | "user_phone_number";
    title?: string;
    payload?: string;
  }>;
  submission?: {
    intent: "consultation" | "installation_request";
    full_name: string;
    phone: string;
    address?: string;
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
    step: intent === "unknown" ? "awaiting_intent" : "awaiting_name",
    lang: l,
    data: {},
    startedAt: Date.now(),
    updatedAt: Date.now(),
  };
  if (existingName && intent !== "unknown") {
    state.data.full_name = existingName.trim().slice(0, 120);
  }
  return { state, prompt: promptForStep(state) };
}

export function promptForStep(state: LeadCaptureState): LeadCaptureResult {
  const l = state.lang;
  if (state.step === "awaiting_intent") {
    return {
      reply:
        l === "ru"
          ? "Что вам нужно?"
          : l === "en"
            ? "What do you need?"
            : "Ce aveți nevoie?",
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
  if (state.step === "awaiting_name") {
    return {
      reply:
        l === "ru"
          ? "Как вас зовут? (имя и фамилия)"
          : l === "en"
            ? "What is your full name?"
            : "Cum vă numiți? (nume și prenume)",
      done: false,
    };
  }
  if (state.step === "awaiting_phone") {
    return {
      reply:
        l === "ru"
          ? "Какой у вас номер телефона?"
          : l === "en"
            ? "What is your phone number?"
            : "Care este numărul dvs. de telefon?",
      done: false,
      quickReplies: [{ content_type: "user_phone_number" }],
    };
  }
  if (state.step === "awaiting_address") {
    return {
      reply:
        l === "ru"
          ? "По какому адресу нужна установка?"
          : l === "en"
            ? "What is the installation address?"
            : "La ce adresă este necesară instalarea?",
      done: false,
    };
  }
  return {
    reply:
      l === "ru"
        ? "В скольких комнатах есть проблемы с влажностью, конденсатом или плесенью?"
        : l === "en"
          ? "How many rooms have humidity, condensation, or mold problems?"
          : "În câte camere există probleme cu umiditatea, condensul sau mucegaiul?",
    done: false,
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
function invalidAddress(lang: "ro" | "ru" | "en"): string {
  return lang === "ru"
    ? "Напишите, пожалуйста, адрес установки."
    : lang === "en"
      ? "Please write the installation address."
      : "Scrieți, vă rog, adresa pentru instalare.";
}

export function applyLeadCaptureInput(
  state: LeadCaptureState,
  text: string,
): LeadCaptureResult {
  const l = state.lang;
  const v = (text || "").trim().replace(/\s+/g, " ");
  state.updatedAt = Date.now();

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
    state.step = "awaiting_name";
    return promptForStep(state);
  }

  if (state.step === "awaiting_name") {
    if (v.length < 2 || v.length > 120)
      return { reply: invalidName(l), done: false, invalid: true };
    state.data.full_name = v;
    state.step = "awaiting_phone";
    return promptForStep(state);
  }

  if (state.step === "awaiting_phone") {
    const phoneNorm = v.replace(/[\s\-().]/g, "");
    if (!/^\+?[0-9]{7,15}$/.test(phoneNorm))
      return {
        reply: invalidPhone(l),
        done: false,
        invalid: true,
        quickReplies: [{ content_type: "user_phone_number" }],
      };
    state.data.phone = phoneNorm;

    if (state.intent === "installation_request") {
      state.step = "awaiting_address";
      return promptForStep(state);
    }

    return complete(state);
  }

  if (state.step === "awaiting_address") {
    if (v.length < 5 || v.length > 240)
      return { reply: invalidAddress(l), done: false, invalid: true };
    state.data.address = v;
    state.step = "awaiting_rooms";
    return promptForStep(state);
  }

  // awaiting_rooms
  const n = Number(v.match(/\d+/)?.[0] ?? "");
  if (!Number.isInteger(n) || n < 1 || n > 50)
    return { reply: invalidRooms(l), done: false, invalid: true };
  state.data.affected_rooms_count = n;
  return complete(state);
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
    ...(intent === "installation_request"
      ? {
          address: state.data.address || "",
          affected_rooms_count: state.data.affected_rooms_count || 0,
        }
      : {}),
  };
  const reply =
    l === "ru"
      ? "Спасибо! Данные получили. Наш консультант свяжется с вами в ближайшее время."
      : l === "en"
        ? "Thank you! We received your details. Our consultant will contact you shortly."
        : "Mulțumim! Am primit datele. Un consultant VentPrime vă va contacta în curând.";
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
