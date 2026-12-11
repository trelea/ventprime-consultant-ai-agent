import {
  extractLeadFields,
  requiredFields,
  type ExtractedFields,
  type ExtractIntent,
  type LeadField,
} from "./leadExtract.js";
import { validatePhone, validateName } from "./moldovaValidators.js";
import {
  extractPreferredInstallSchedule,
  formatScheduleForHuman,
  looksLikeSchedulePreference,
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

// The customer explicitly asks what data to send ("ce să vă scriu?", "ce date
// vă trebuie?"). That question IS the lead-ready signal: the form itself is
// the answer, so it must never be suppressed as informational.
const ASKS_WHAT_DATA_RE =
  /(?:ce\s+v[ăa]\s+trebuie|ce\s+date\s+(?:v[ăa]\s+trebuie|trebuie\b|s[ăa]\s+v[ăa]\b|ave[țt]i\s+nevoie|sunt\s+necesare|necesare|ar\s+trebui)|ce\s+date\s*\?|spune(?:ți|ti)[-\s]mi\s+ce\b|ce\s+s[ăa]\s+v[ăa]\s+(?:scriu|trimit|dau|pun|ofer)|ce\s+s[ăa]\s+(?:scriu|trimit)[-\s]v[ăa]|ce\s+informa[țt]ii[^.?!]{0,30}trebuie|v[ăa]\s+trebuie[^.?!]{0,40}(?:date|informa[țt]ii|de\s+la\s+mine|pentru)|что\s+вам\s+нужно|какие\s+данные|что\s+(?:написать|отправить|указать)|скажите[^.?!]{0,40}какие\s+данные|what\s+(?:do\s+you\s+need|details?\b[^.?!]{0,40}(?:send|write|provide|from\s+me)|data\b[^.?!]{0,40}(?:send|write|provide)|information\b[^.?!]{0,40}(?:send|write|provide)|should\s+i\s+(?:send|write|provide)))/i;

export function asksWhatDataToSend(text: string): boolean {
  return ASKS_WHAT_DATA_RE.test(text || "");
}

// Explicit commitment to one funnel option in the customer's own words
// ("merg pe instalare", "aș merge direct pe instalare", "aleg consultația").
// Unlike topic words alone, this is a choice made now.
const EXPLICIT_CHOICE_RE =
  /(?:aș\s+merge|as\s+merge|merg|mergeți|mergeti|aleg|alegem|optez|doresc|vreau|aș\s+vrea|as\s+vrea|hai\s+s[ăa]|direct\s+pe)\b[^.?!]{0,40}?\b(?:instal|montaj|consult)|(?:готов(?:а|ы)?|хочу|выбираю|давайте|оформите|запишите\s+меня)\b[^.?!]{0,40}?\b(?:установк|монтаж|консультац|заявк)|(?:i'?ll\s+go\s+with|go\s+with|choose|choosing|i\s+want|i'?d\s+like|let'?s\s+do)\b[^.?!]{0,40}?\b(?:installation|consultation)/i;

export function hasExplicitIntentChoice(text: string): boolean {
  return EXPLICIT_CHOICE_RE.test(text || "");
}

/**
 * Classify a free-text consultation-vs-installation choice.
 * Returns null when neither side is mentioned or both are mentioned without
 * an explicit choice verb ("consultație sau instalare?").
 */
export function classifyIntentChoice(
  text: string,
): "consultation" | "installation_request" | null {
  const t = text || "";
  // Explicit rejection of one option ("nu vreau instalare, vreau
  // consultație") chooses the other. The negation scope stops at a clause
  // boundary (comma/semicolon) so it cannot leak into the second choice.
  const negInstall =
    /(?:\bnu\b|\bfără\b|\bfara\b)[^.;,?!]{0,30}?\b(?:instal|montaj)|\bnot\b[^.;,?!]{0,30}?\binstallation|не\b[^.;,?!]{0,30}?(?:установк|монтаж)/i.test(
      t,
    );
  const negConsult =
    /(?:\bnu\b|\bfără\b|\bfara\b)[^.;,?!]{0,30}?\b(?:consult|консультац)|\bnot\b[^.;,?!]{0,30}?\bconsultation|не\b[^.;,?!]{0,30}?(?:консультац)/i.test(
      t,
    );
  if (negInstall && !negConsult) return "consultation";
  if (negConsult && !negInstall) return "installation_request";
  const hasConsult = /consult|консультац/i.test(t);
  const hasInstall = /instal|montaj|установ|монтаж/i.test(t);
  if (hasConsult && hasInstall) {
    const installChoice =
      /(?:merg|aleg|vreau|doresc|optez|direct\s+pe|go\s+with|choose|i\s+want|i'?d\s+like|выбираю|хочу|готов)[^.?!]{0,30}?instal|(?:установк|монтаж)[^.?!]{0,20}?(?:выбираю|хочу)/i.test(
        t,
      );
    const consultChoice =
      /(?:merg|aleg|vreau|doresc|optez|direct\s+pe|go\s+with|choose|i\s+want|i'?d\s+like|выбираю|хочу|готов)[^.?!]{0,30}?consult|консультац[^.?!]{0,20}?(?:выбираю|хочу)/i.test(
        t,
      );
    if (installChoice && !consultChoice) return "installation_request";
    if (consultChoice && !installChoice) return "consultation";
    return null;
  }
  if (hasConsult) return "consultation";
  if (hasInstall) return "installation_request";
  if (/заявк/i.test(t)) return "installation_request";
  return null;
}

/**
 * Mid-capture change of mind: the customer explicitly chooses the OTHER
 * intent ("vreau doar consultație" after choosing installation). Returns the
 * new intent, or null. Stricter than classifyIntentChoice: a mere topic
 * mention or an informational question ("vreau să știu cât costă
 * instalarea") never switches an already-chosen intent.
 */
export function detectIntentSwitch(
  current: LeadIntent,
  text: string,
): "consultation" | "installation_request" | null {
  if (current !== "consultation" && current !== "installation_request") {
    return null;
  }
  const v = text || "";
  if (!hasExplicitIntentChoice(v)) return null;
  if (INFO_PRICE_RE.test(v)) return null;
  if (/\?/.test(v) && SEEK_INFO_QUESTION_RE.test(v)) return null;
  const choice = classifyIntentChoice(v);
  return choice && choice !== current ? choice : null;
}

/**
 * True when an outgoing assistant reply asks the customer to choose between
 * consultation and installation, so the message gets intent quick-replies.
 */
export function isIntentChoiceOffer(text: string): boolean {
  const t = text || "";
  const hasConsult = /consult|консультац/i.test(t);
  const hasInstall = /instal|montaj|установ|монтаж/i.test(t);
  if (!hasConsult || !hasInstall) return false;
  return /\?|doriți|doriti|vreți|vreti|ce\s+aveți\s+nevoie|ce\s+ai\s+nevoie|alegeți|alegere|выберите|что\s+вам\s+нужно|хотите|would\s+you\s+like|what\s+do\s+you\s+need|choose/i.test(
    t,
  );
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

  // Full-sentence choice after an offer ("merg pe instalare.") and explicit
  // questions about what data to send ("ce să vă scriu?") are lead-ready
  // signals, even when phrased as questions: the form itself answers them.
  const dataAsk = asksWhatDataToSend(user);
  const explicitChoice = hasExplicitIntentChoice(user);
  const explicitChoiceAfterOffer =
    explicitChoice && (prevOfferedConsult || prevOfferedInstall);
  if (dataAsk) reasons.push("asks_for_required_data");
  if (explicitChoice) reasons.push("explicit_choice");
  if (intent === "unknown" && (dataAsk || explicitChoiceAfterOffer)) {
    if (prevOfferedInstall && !prevOfferedConsult) {
      intent = "installation_request";
    } else if (prevOfferedConsult && !prevOfferedInstall) {
      intent = "consultation";
    }
    // Both options were offered and the customer only asked what data to
    // send: keep intent unknown so capture asks with the intent buttons.
  }

  // Informational-question guard: a price/possibility/details question must
  // be answered first (the LLM reply is replaced by the capture form when
  // capture starts, so starting here would swallow the answer). Explicit
  // booking/contact requests, confirmations of a previous offer, explicit
  // choices and questions about which data to send are never suppressed.
  const explicitBookingNow =
    has(RE.contactRequest, user) || EXPLICIT_BOOKING_RE.test(user);
  const seeksInformation =
    (/\?/.test(user) && SEEK_INFO_QUESTION_RE.test(user)) ||
    INFO_PRICE_RE.test(user);
  // An explicit choice only bypasses the guard right after the bot offered
  // the choice and only when the message is not really a price/info
  // question ("vreau să știu cât costă instalarea" must get a price answer
  // first). Asking what data to send always bypasses: the form IS the answer.
  const explicitChoiceBypassesGuard =
    explicitChoiceAfterOffer && !INFO_PRICE_RE.test(user);
  const infoQuestionOnly =
    !affirmativeToOffer &&
    !explicitBookingNow &&
    !explicitContactRequest &&
    !dataAsk &&
    !explicitChoiceBypassesGuard &&
    seeksInformation;

  const isLeadRaw =
    affirmativeToOffer ||
    dataAsk ||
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
      affirmativeToOffer ||
      dataAsk)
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
  /**
   * The single canonical form has been sent (or is about to be sent by the
   * caller that started the capture). The form is sent exactly once per
   * capture; later partial data is collected silently.
   */
  initialPromptSent?: boolean;
  /**
   * The one short reminder for the single missing REQUIRED field has been
   * sent. At most one such reminder per capture.
   */
  missingRequiredReminderSent?: boolean;
  /**
   * The installation form was re-sent once after a mid-capture switch TO
   * installation. Reset when switching back to consultation, so a later
   * switch to installation sends it once again.
   */
  installFormResentOnSwitch?: boolean;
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
    location_address?: string | null;
    affected_rooms_count?: number | null;
    installation_rooms?: string;
    preferred_install_date?: string | null;
    preferred_install_weekday?: string | null;
    preferred_install_time?: string | null;
    preferred_install_notes?: string | null;
  };
  scheduleResult?: ScheduleExtractResult;
  scheduleFollowup?: "ask" | "clarify" | "saved" | "none";
  /** The customer changed intent this turn; state.intent already updated. */
  intentSwitched?: boolean;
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
    // The caller sends promptForStep(state) immediately for a known intent,
    // so the single form counts as sent from the start.
    initialPromptSent: intent !== "unknown",
    missingRequiredReminderSent: false,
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
    full_name: "numele (prenumele este suficient)",
    phone: "numărul de telefon",
    location_address: "localitatea și adresa",
    affected_rooms_count:
      "numărul aproximativ de camere în care doriți ventilația",
  },
  ru: {
    full_name: "имя (достаточно имени)",
    phone: "номер телефона",
    location_address: "населённый пункт и адрес",
    affected_rooms_count:
      "примерное количество комнат, где нужна вентиляция",
  },
  en: {
    full_name: "your name (first name is enough)",
    phone: "your phone number",
    location_address: "your city/locality and address",
    affected_rooms_count:
      "approximate number of rooms where you want ventilation",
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
        ? "Хорошо. Как нам записать ваше имя? Достаточно имени."
        : l === "en"
          ? "Sure. What name should we note? First name is enough."
          : "Bine. Cum vă putem nota numele? Prenumele este suficient.";
    }
    if (f === "affected_rooms_count") {
      return l === "ru"
        ? "Понял. В скольких комнатах, примерно, нужна вентиляция?"
        : l === "en"
          ? "Got it. In approximately how many rooms do you want ventilation?"
          : "Am înțeles. În câte camere, aproximativ, doriți ventilația?";
    }
    if (f === "location_address") {
      return l === "ru"
        ? "Хорошо. Укажите, пожалуйста, населённый пункт и полный адрес для установки."
        : l === "en"
          ? "Sure. What is your city/locality and full installation address?"
          : "Bine. Care este localitatea și adresa completă pentru instalare?";
    }
  }

  // Multiple fields: only the two REQUIRED fields are ever asked together
  // (address / rooms / day are optional and are never chased). Keep it short.
  void FIELD_LABELS;
  return l === "ru"
    ? "Хорошо, могу это оформить прямо здесь. Напишите, пожалуйста, имя (достаточно имени) и номер телефона — одним сообщением или по частям."
    : l === "en"
      ? "Sure, I can arrange that right here. Please send your name (first name is enough) and phone number, in one message or in parts."
      : "Sigur, putem face asta chiar aici. Scrieți-mi, vă rog, numele (prenumele este suficient) și numărul de telefon, într-un singur mesaj sau pe rând.";
}

/**
 * Short reply for missing/invalid REQUIRED data only (name + phone).
 * Never lists optional fields (address / rooms / day are never chased).
 * Callers send this at most once per capture (invalid-value corrections
 * excepted); partial data is otherwise collected silently.
 */
export function missingReply(
  l: "ro" | "ru" | "en",
  missing: LeadField[],
  invalid: LeadField[],
): string {
  const parts: string[] = [];
  for (const f of invalid) {
    parts.push(invalidFieldMessage(l, f));
  }
  // Exactly one required field still missing (and not the invalid one just
  // corrected above): one short question about that single field.
  const stillMissing = missing.filter((f) => !invalid.includes(f));
  if (stillMissing.length === 1) {
    parts.push(fieldListMessage(l, stillMissing));
  } else if (stillMissing.length > 1 && parts.length === 0) {
    parts.push(fieldListMessage(l, stillMissing));
  }
  return parts.join("\n\n");
}

/** The ONE canonical form per intent/language. Sent exactly once per capture
 * (resent only when the customer explicitly asks what data to send). */
export function leadFormMessage(
  l: "ro" | "ru" | "en",
  intent: "consultation" | "installation_request",
): string {
  if (l === "ru") {
    return intent === "installation_request"
      ? "Для установки напишите, пожалуйста, по возможности одним сообщением:\n\n1. Имя (достаточно имени) *\n2. Номер телефона *\n3. Адрес (необязательно)\n4. В скольких комнатах нужна вентиляция (необязательно)\n5. Удобный день, например «завтра» или «на следующей неделе» (необязательно)\n\n* Обязательно только имя и номер телефона. Остальные детали обсудим по телефону."
      : "Для консультации напишите, пожалуйста, по возможности одним сообщением:\n• имя (достаточно имени);\n• номер телефона.\nМожно одним сообщением или по частям.";
  }
  if (l === "en") {
    return intent === "installation_request"
      ? "For installation, please write, preferably in one message:\n\n1. Your name (first name is enough) *\n2. Phone number *\n3. Address (optional)\n4. In how many rooms you want ventilation (optional)\n5. A day that suits you, e.g. \"tomorrow\" or \"next week\" (optional)\n\n* Only name and phone number are required. We can agree the other details by phone."
      : "For a consultation, please write, preferably in one message:\n• your name (first name is enough);\n• your phone number.\nYou can send it in one message or in parts.";
  }
  return intent === "installation_request"
    ? "Pentru instalare, scrieți-ne vă rog, de preferat într-un singur mesaj:\n\n1. Numele (prenumele ajunge) *\n2. Numărul de telefon *\n3. Adresa (opțional)\n4. În câte camere doriți ventilație (opțional)\n5. Ziua care v-ar conveni, de ex. „mâine” sau „săptămâna viitoare” (opțional)\n\n* Sunt obligatorii doar numele și telefonul. Celelalte detalii le putem stabili la telefon."
    : "Pentru consultație, scrieți-ne vă rog, de preferat într-un singur mesaj:\n• numele (prenumele ajunge);\n• numărul de telefon.\nLe puteți trimite într-un singur mesaj sau pe rând.";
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

/** Consultation / installation choice buttons (single source for titles +
 * payloads; used by the awaiting-intent prompt and attached to a free-form
 * assistant offer so the customer can tap instead of typing the choice). */
export function intentChoiceQuickReplies(
  lang: string,
): NonNullable<LeadCaptureResult["quickReplies"]> {
  const l = normLang(lang);
  return [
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
  ];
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
      quickReplies: intentChoiceQuickReplies(l),
    };
  }

  // collecting: the single canonical form (sent once per capture by callers).
  // Consultation mentions no day/date/time; installation lists optional
  // address / room count / preferred day in the same form.
  const intent: ExtractIntent =
    state.intent === "installation_request"
      ? "installation_request"
      : "consultation";
  return {
    reply: leadFormMessage(l, intent),
    done: false,
    quickReplies: !state.data.phone ? phoneQuickReply() : undefined,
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
    ? "Напишите, пожалуйста, имя. Достаточно имени."
    : lang === "en"
      ? "Please write your name. First name is enough."
      : "Scrieți, vă rog, numele. Prenumele este suficient.";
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
 * One calm line noting a volunteered preferred day, or null when nothing
 * usable was stored. Never asks for a date/time and never insists: the
 * specialist agrees the exact details by phone.
 */
function notedPreferredDayLine(
  l: "ro" | "ru" | "en",
  state: LeadCaptureState,
): string | null {
  const date = state.data.preferred_install_date ?? null;
  const weekday = state.data.preferred_install_weekday ?? null;
  const time = state.data.preferred_install_time ?? null;
  const notes = state.data.preferred_install_notes ?? null;
  if (!date && !weekday && !time && !notes) return null;
  if (notes === "fara preferinta") return null;
  const display =
    formatScheduleForHuman({ date, weekday, time }, l) || notes || "";
  const shown = display.trim();
  if (!shown) return null;
  return l === "ru"
    ? `Отметили ваш предпочтительный день: ${shown}. Остальные детали обсудим по телефону.`
    : l === "en"
      ? `Noted your preferred day: ${shown}. We'll agree the details by phone.`
      : `Am notat ziua preferată menționată: ${shown}. Detaliile le stabilim împreună la telefon.`;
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
  opts?: {
    /** Intent picked via a UI control whose label alone is not an explicit
     * typed choice (quick-reply button); treated as an explicit choice. */
    explicitIntent?: "consultation" | "installation_request";
  },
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
    // Free-text choice ("merg pe instalare", "aleg consultația") counts just
    // like the intent buttons; mentioning both options without choosing does
    // not resolve the intent.
    const choice = classifyIntentChoice(v);
    if (choice) state.intent = choice;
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

  // Last choice wins: an explicit mid-capture change of mind updates the
  // intent (collected name/phone stay valid for both intents). Detection is
  // before extraction so this turn already completes / asks under the NEW
  // intent — if name+phone are known, the completion below registers
  // directly with no form re-send.
  let intentSwitched = false;
  if (state.step === "collecting") {
    const explicit = opts?.explicitIntent;
    const switched =
      explicit && explicit !== state.intent
        ? explicit
        : detectIntentSwitch(state.intent, v);
    if (switched) {
      state.intent = switched;
      intentSwitched = true;
      if (switched === "consultation") {
        state.installFormResentOnSwitch = false;
      }
    }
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
  // Optional address (installation only): store as written when it is
  // usable text; NEVER blocks registration and never marks invalid.
  // Missing/odd optional data is simply not chased.
  if (fields.location_address && intent === "installation_request") {
    const a = fields.location_address.trim().replace(/\s+/g, " ");
    if (a.length >= 5 && a.length <= 240) state.data.location_address = a;
  }
  // Optional approximate room count: store when in range, otherwise ignore
  // silently. Never blocks registration, never marks the lead invalid.
  if (typeof fields.affected_rooms_count === "number") {
    const n = fields.affected_rooms_count;
    if (Number.isInteger(n) && n >= 1 && n <= 50)
      state.data.affected_rooms_count = n;
  }
  // Optional: rooms where the system should be installed, if stated.
  // Never blocks lead completion and never marks the lead invalid.
  if (fields.installation_rooms) {
    const rooms = fields.installation_rooms.trim().replace(/\s+/g, " ");
    if (rooms.length >= 2 && rooms.length <= 240)
      state.data.installation_rooms = rooms;
  }

  // Installation-only, OPTIONAL preferred day (and time only if the
  // customer volunteers one): stored opportunistically, as flexible as the
  // customer wrote it. Never required, never clarified, never chased:
  // "partial" (relative day without time, vague wording) counts as noted;
  // invalid/unrecognized input is ignored silently.
  let scheduleResult: ScheduleExtractResult | undefined;
  let scheduleFollowup: LeadCaptureResult["scheduleFollowup"] = "none";
  let scheduleAcceptedThisTurn = false;
  if (intent === "installation_request") {
    const scheduleSignal =
      looksLikeSchedulePreference(v) || state.scheduleRawMessages.length > 0;
    if (v && scheduleSignal) {
      // accumulate schedule messages (keep small)
      state.scheduleRawMessages.push(v.slice(0, 500));
      if (state.scheduleRawMessages.length > 8)
        state.scheduleRawMessages = state.scheduleRawMessages.slice(-8);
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
          scheduleAcceptedThisTurn = true;
        } else if (scheduleResult.status === "no_preference") {
          state.data.preferred_install_date = undefined;
          state.data.preferred_install_weekday = undefined;
          state.data.preferred_install_time = undefined;
          state.data.preferred_install_notes =
            scheduleResult.notes || "fara preferinta";
          scheduleFollowup = "saved"; // explicit no-preference is a resolved state
        } else if (scheduleResult.status === "partial") {
          // Accept whatever usable day/time pieces arrived, fill gaps from a
          // previously saved preference, and NEVER ask for the missing part.
          if (
            scheduleResult.date ||
            scheduleResult.weekday ||
            scheduleResult.time ||
            scheduleResult.notes
          ) {
            state.data.preferred_install_date =
              scheduleResult.date || state.data.preferred_install_date;
            state.data.preferred_install_weekday =
              scheduleResult.weekday || state.data.preferred_install_weekday;
            state.data.preferred_install_time =
              scheduleResult.time || state.data.preferred_install_time;
            state.data.preferred_install_notes =
              scheduleResult.notes || state.data.preferred_install_notes;
            scheduleFollowup = "saved";
            scheduleAcceptedThisTurn = true;
          }
        }
        // "invalid" / "not_schedule": ignore silently (optional field,
        // no correction request, no clarification).
      }
    }
  }

  // Only name + phone are required, for both intents. Missing required data
  // never "times out" into a completion: the lead registers exactly when
  // name and phone are present and valid.
  const required = requiredFields(intent);
  const missing = required.filter(
    (f) => !state.data[f] && !invalid.includes(f),
  );

  if (!missing.length && !invalid.length) {
    const done = complete(state);
    if (intent === "installation_request") {
      const noted = notedPreferredDayLine(l, state);
      if (noted) done.reply = `${done.reply}\n\n${noted}`;
      done.scheduleFollowup =
        scheduleAcceptedThisTurn || noted ? "saved" : "none";
      done.scheduleResult = scheduleResult;
    }
    return { ...done, extractor, intentSwitched };
  }

  // Hybrid collection: the single form was already sent once at capture
  // start. Send at most ONE short reminder for the single missing required
  // field (first time exactly one of name/phone is present), short
  // corrections for invalid required values, or the form itself if it was
  // never sent — otherwise collect SILENTLY (empty reply = send nothing)
  // and never repeat the form or list missing data.
  let reply = "";
  let sendPhoneQuickReply = false;
  if (invalid.length) {
    reply = missingReply(l, missing, invalid);
    state.missingRequiredReminderSent = true;
    sendPhoneQuickReply = invalid.includes("phone") || missing.includes("phone");
  } else if (intentSwitched && intent === "consultation") {
    // Switch to consultation with data missing: ask ONLY for the missing
    // required field(s) now, even if the one-reminder budget was already
    // spent under the old intent.
    reply = fieldListMessage(l, missing);
    state.missingRequiredReminderSent = true;
    sendPhoneQuickReply = missing.includes("phone");
  } else if (
    intentSwitched &&
    intent === "installation_request" &&
    !state.installFormResentOnSwitch
  ) {
    // Switch to installation with data missing: send the installation form
    // exactly once for this switch, even though a (consultation) form was
    // already sent at capture start.
    reply = leadFormMessage(l, "installation_request");
    state.installFormResentOnSwitch = true;
    sendPhoneQuickReply = missing.includes("phone");
  } else if (
    required.filter((f) => state.data[f]).length === 1 &&
    missing.length === 1 &&
    !state.missingRequiredReminderSent
  ) {
    reply = fieldListMessage(l, missing);
    state.missingRequiredReminderSent = true;
    sendPhoneQuickReply = missing.includes("phone");
  } else if (!state.initialPromptSent) {
    reply = promptForStep(state).reply;
    state.initialPromptSent = true;
    sendPhoneQuickReply = missing.includes("phone");
  }
  return {
    reply,
    done: false,
    invalid: invalid.length > 0,
    missing,
    invalidFields: invalid,
    extractor,
    quickReplies:
      sendPhoneQuickReply && reply ? phoneQuickReply() : undefined,
    scheduleResult,
    scheduleFollowup,
    intentSwitched,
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
    // Optional fields stay null when not provided (never 0 / "").
    affected_rooms_count: state.data.affected_rooms_count ?? null,
    ...(state.data.installation_rooms
      ? { installation_rooms: state.data.installation_rooms }
      : {}),
    ...(intent === "installation_request"
      ? {
          location_address: state.data.location_address ?? null,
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
