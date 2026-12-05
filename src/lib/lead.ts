export type LeadIntent = "consultation" | "installation_request" | "unknown";

export interface LeadDecision {
  isLead: boolean;
  intent: LeadIntent;
  reasons: string[];
  explicitContactRequest: boolean;
}

const RE = {
  // explicit ask for our contact details (fallback allowed)
  explicitContact: /(?:contacte?|contactati|contactați|telefonul|numarul de telefon|numărul de telefon|emailul|adresa voastra|adresa voastră|site-?ul|pagina voastra|pagina voastră|cum va contactez|cum vă contactez|your phone|your number|your email|your website|phone number\??|контакт|телефон|номер телефона|ваш номер|ваш сайт|ваша почта|как связаться)/i,
  // wants booking / call / consultation
  consultation: /(?:consultatie|consultație|consultare|consiliere|\bsfat\b|vreau.*consult|programare|programeaza|programează|sunati-?ma|suna-?ma|sună-mă|sunați-mă|\bapel\b|\bcallback\b|call back|call me|book(?: a)? call|\bconsultation\b|\badvice\b|oferta|ofertă|cotatie|cotație|deviz|позвон|консультац|созвон|перезвоните|записаться|хочу совет|предложен)/i,
  // wants installation / offer / service request
  installation: /(?:instalare|instalarea|\bmontaj\b|montare|instalez|instalati|instalați|monteaza|montează|cerere.*(?:instal|montaj)|oferta.*(?:instal|montaj)|vreau.*(?:instal|montaj|ventilatie|ventilație)|comanda|comandă|solicit(?:are)?|\binstallation\b|\binstall\b|\bquote\b|\boffer\b|установк|монтаж|заявк|хочу установить|нужна установка)/i,
  // problem signals that often mean installation/visit lead
  problem: /(?:mucegai|condens|umiditate|umezeala|umezeală|miros|aer greu|\bmold\b|\bcondensation\b|\bhumidity\b|\bdamp\b|плесен|конденсат|влажност|сырост|запах)/i,
  rooms: /(?:camere?|camera|dormitor|bucatarie|bucătărie|\bbaie\b|\bliving\b|sufragerie|\bbedroom\b|\bkitchen\b|\bbathroom\b|\brooms?\b|комнат|спальн|кухн|ванн|гостин)/i,
  address: /(?:adresa|adresă|\bstrada\b|\bstr\.|\bbloc\b|apartament|\bap\.|\baddress\b|\bstreet\b|адрес|улиц|дом|квартир)/i,
  // near-final commitment / interest
  intent: /(?:\bvreau\b|\bdoresc\b|ma intereseaza|mă interesează|sunt interesat|sunt interesata|interesat|interesata|as dori|aș dori|cum procedam|cum procedăm|pasii urmatori|pașii următori|\bwhen can\b|\bi want\b|\bi need\b|\bwe need\b|\binterested\b|\bready\b|let's do it|хочу|мне нужно|интересует|готов|как заказать|как записаться)/i,
  // generic contact request (not necessarily asking for our number, but asking to be contacted / to contact)
  contactRequest: /(?:contactati-?ma|contacteaza-?ma|contactează-mă|contactați-mă|vreau sa fiu contactat|vreau să fiu contactat|luati legatura|luați legătura|contact me|get in touch|reach me|свяжитесь со мной|свяжитесь|напишите мне)/i,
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

  // classify intent
  let intent: LeadIntent = "unknown";
  const consultScore = (has(RE.consultation, user) ? 2 : 0) + (has(RE.contactRequest, user) ? 1 : 0);
  const installScore =
    (has(RE.installation, user) ? 2 : 0) +
    (has(RE.address, user) ? 1 : 0) +
    (has(RE.rooms, user) ? 1 : 0) +
    (has(RE.problem, user) && has(RE.intent, user) ? 1 : 0);

  if (installScore > consultScore && installScore >= 2) intent = "installation_request";
  else if (consultScore >= 2) intent = "consultation";
  else if (installScore >= 2) intent = "installation_request";
  else if (has(RE.consultation, user) || has(RE.contactRequest, user)) intent = "consultation";
  else if (has(RE.installation, user)) intent = "installation_request";

  // lead decision: clear contact/booking/install request, or explicit consultation/install intent
  const isLead =
    has(RE.contactRequest, user) ||
    has(RE.consultation, user) ||
    has(RE.installation, user) ||
    (has(RE.intent, user) && (has(RE.problem, user) || has(RE.rooms, user) || has(RE.address, user))) ||
    explicitContactRequest;

  if (!isLead) {
    return { isLead: false, intent: "unknown", reasons, explicitContactRequest };
  }

  // If clearly lead but intent unknown, keep unknown (caller will clarify)
  if (intent === "unknown" && (has(RE.contactRequest, user) || explicitContactRequest || has(RE.intent, user))) {
    reasons.push("lead_intent_needs_clarification");
  }

  return { isLead, intent, reasons, explicitContactRequest };
}

export function leadCtaLabels(language: string): { text: string; button: string } {
  switch (language) {
    case "ru":
      return { text: "Чтобы мы могли помочь дальше, заполните короткую форму.", button: "Заполнить форму" };
    case "en":
      return { text: "So we can help you further, please fill out a short form.", button: "Fill out form" };
    default:
      return { text: "Ca să te putem ajuta mai departe, completează un formular scurt.", button: "Completează formularul" };
  }
}

export function leadClarifyLabels(language: string): { text: string; consultation: string; installation: string } {
  switch (language) {
    case "ru":
      return { text: "Что вам нужно?", consultation: "Консультация", installation: "Заявка на установку" };
    case "en":
      return { text: "What do you need?", consultation: "Consultation", installation: "Installation request" };
    default:
      return { text: "Ce aveți nevoie?", consultation: "Consultație", installation: "Cerere instalare" };
  }
}
