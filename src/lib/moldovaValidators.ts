/**
 * Deterministic, hard-truth validators for Moldova lead data.
 *
 * These are facts the model cannot be trusted to judge (phone prefixes,
 * locality existence, joke names). They run BEFORE the Decisions API and can
 * only lower the score / mark a field invalid. They never auto-approve.
 */

export interface PhoneValidation {
  normalized: string;
  isMoldova: boolean;
  /** True when the prefix is a real Moldovan mobile/landline prefix. */
  prefixValid: boolean;
  /** Extra deductions (pattern, etc.) as reasons. */
  reasons: string[];
  /** 0..100 contribution. */
  score: number;
}

// Moldovan mobile: 06x / 07x (after normalization +373 6x/7x)
// Landline: 02x (after normalization +373 2x)
const MD_MOBILE_RE = /^\+373[67]\d{7}$/;
const MD_LANDLINE_RE = /^\+3732\d{7}$/;

export function validatePhone(raw: string): PhoneValidation {
  const digits = (raw || "").replace(/[^\d+]/g, "");
  let normalized = digits;
  if (/^0\d{8}$/.test(digits)) normalized = "+373" + digits.slice(1);
  else if (/^373\d{8}$/.test(digits)) normalized = "+" + digits;
  else if (/^\+373\d{8}$/.test(digits)) normalized = digits;
  const isMoldova = /^\+373\d{8}$/.test(normalized);

  const reasons: string[] = [];
  let score = 0;

  if (!isMoldova) {
    // Foreign/unknown format: not a hard fail (diaspora), but not trusted.
    reasons.push("phone_not_moldova_format");
    return {
      normalized,
      isMoldova: false,
      prefixValid: false,
      reasons,
      score: 40,
    };
  }

  const prefixValid =
    MD_MOBILE_RE.test(normalized) || MD_LANDLINE_RE.test(normalized);
  if (!prefixValid) {
    reasons.push(`phone_md_prefix_invalid:${normalized.slice(0, 6)}`);
    score = 25; // hard-ish: impossible MD prefix
  } else {
    score = 90;
    // Pattern penalty: repeated/sequential digits.
    const tail = normalized.slice(4);
    if (/(\d)\1{3,}/.test(tail)) {
      reasons.push("phone_repeated_digits");
      score -= 20;
    }
    if (/0123|1234|2345|3456|4567|5678|6789|9876|8765/.test(tail)) {
      reasons.push("phone_sequential_digits");
      score -= 20;
    }
    // Mobile prefixes that are not commonly allocated (0/1/3/4/5/8/9 after +373) already caught by regex.
  }
  score = Math.max(0, Math.min(100, score));
  return { normalized, isMoldova: true, prefixValid, reasons, score };
}

// Words/phrases that make a "name" obviously fake/test/joke.
const JOKE_NAME_TOKENS = new Set([
  "baklajan",
  "баклажан",
  "test",
  "тест",
  "asdf",
  "qwerty",
  "admin",
  "user",
  "xxx",
  "abc",
  "sample",
  "demo",
  "fake",
  "null",
  "undefined",
  "foo",
  "bar",
  "baz",
  "lorem",
  "ipsum",
  "ventprime",
]);
const VOWELS_RE = /[aeiouăâîșțAEIOUĂÂÎȘȚаеёиоуыэюяАЕЁИОУЫЭЮЯ]/;

export interface NameValidation {
  plausible: boolean;
  reasons: string[];
  score: number;
}

export function validateName(raw: string): NameValidation {
  const name = (raw || "").trim().replace(/\s+/g, " ");
  const reasons: string[] = [];
  if (!name || name.length < 2) {
    return { plausible: false, reasons: ["name_empty"], score: 0 };
  }
  const lower = name.toLowerCase();
  const tokens = lower.split(/\s+/);
  let score = 85;

  // Dictionary hits (joke/test words).
  for (const t of tokens) {
    if (JOKE_NAME_TOKENS.has(t)) {
      reasons.push(`name_dictionary_hit:${t}`);
      score = 0;
      return { plausible: false, reasons, score };
    }
  }
  // Keyboard mash: no vowels or too few vowels.
  if (!VOWELS_RE.test(name)) {
    reasons.push("name_no_vowels");
    score -= 40;
  }
  const vowelCount = Array.from(name).filter((c) => VOWELS_RE.test(c)).length;
  if (
    name.replace(/\s/g, "").length > 4 &&
    vowelCount / name.replace(/\s/g, "").length < 0.2
  ) {
    reasons.push("name_low_vowel_ratio");
    score -= 25;
  }
  // Repeated identical token.
  if (tokens.length >= 2 && new Set(tokens).size === 1) {
    reasons.push("name_repeated_token");
    score -= 30;
  }
  // Length sanity.
  if (name.length > 60) {
    reasons.push("name_too_long");
    score -= 15;
  }
  // A single first name is enough (the capture form says so explicitly):
  // never penalize or flag first-name-only names.
  // Must start with capital letter (RO/RU/EN convention).
  if (!/^\p{Lu}/u.test(name)) {
    reasons.push("name_not_capitalized");
    score -= 10;
  }
  score = Math.max(0, Math.min(100, score));
  const plausible = score >= 50 && reasons.length === 0;
  // Allow minor deductions but still plausible if score decent.
  const plausibleFinal = score >= 60;
  return { plausible: plausibleFinal, reasons, score };
}

// Moldovan localities (RO/RU/EN) from the official CUATM-based dataset
// (@geomelon/moldova, 1681 localities). Cross-language: we store normalized
// forms for Romanian, Russian and English so a user can write in any of them.
import geomelon from "@geomelon/moldova";

function normalizeLocalityName(raw: string): string {
  return (raw || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9а-яё]/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const MD_LOCALITIES = new Set<string>();
try {
  // Shape-agnostic unwrap: CJS/ESM interop differs between Node (tsx dev)
  // and the Cloudflare Workers bundle; accept .cities on the module itself,
  // on .default, or as a plain array.
  const geomelonRoot: any = (geomelon as any)?.default ?? geomelon;
  const citiesOf = geomelonRoot?.cities;
  const cities =
    typeof citiesOf === "function"
      ? citiesOf({})
      : Array.isArray(citiesOf)
        ? citiesOf
        : [];
  for (const c of cities) {
    const names = new Set<string>();
    if (c?.name) names.add(c.name);
    const t = c?.translations || {};
    for (const k of ["ro", "ru", "en"]) {
      if (t[k]) names.add(t[k]);
    }
    for (const n of names) {
      const norm = normalizeLocalityName(n);
      if (norm) MD_LOCALITIES.add(norm);
      // Also add individual tokens (for multi-word localities like "Chișinău mun.").
      for (const tok of norm.split(" ")) {
        if (tok.length >= 3) MD_LOCALITIES.add(tok);
      }
    }
  }
} catch {
  // Fall back to empty set; structured-address fallback still works.
}
console.log(
  `[moldovaValidators] localities loaded: ${MD_LOCALITIES.size} entries`,
);

// Single-token localities bucketed by length for fuzzy (misspelling-tolerant)
// matching below. Full multi-word names stay in MD_LOCALITIES for exact hits.
const LOCALITY_TOKENS_BY_LENGTH = new Map<number, string[]>();
for (const entry of MD_LOCALITIES) {
  if (entry.includes(" ")) continue;
  const bucket = LOCALITY_TOKENS_BY_LENGTH.get(entry.length) ?? [];
  bucket.push(entry);
  LOCALITY_TOKENS_BY_LENGTH.set(entry.length, bucket);
}

const FOREIGN_CAPITAL_TOKENS = new Set([
  "dubai",
  "london",
  "paris",
  "berlin",
  "moscow",
  "moskva",
  "moscova",
  "rome",
  "roma",
  "madrid",
  "new",
  "york",
  "tokyo",
  "beijing",
  "istanbul",
]);

/** Optimal-string-alignment distance (adjacent transposition costs 1). */
function damerauDistance(a: string, b: string, maxDist: number): number {
  const al = a.length;
  const bl = b.length;
  if (Math.abs(al - bl) > maxDist) return maxDist + 1;
  const d: number[][] = Array.from({ length: al + 1 }, () =>
    Array.from({ length: bl + 1 }, () => 0),
  );
  for (let i = 0; i <= al; i++) d[i]![0] = i;
  for (let j = 0; j <= bl; j++) d[0]![j] = j;
  for (let i = 1; i <= al; i++) {
    let rowMin = Infinity;
    for (let j = 1; j <= bl; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let value = Math.min(
        d[i - 1]![j]! + 1,
        d[i]![j - 1]! + 1,
        d[i - 1]![j - 1]! + cost,
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        value = Math.min(value, d[i - 2]![j - 2]! + 1);
      }
      d[i]![j] = value;
      if (value < rowMin) rowMin = value;
    }
    if (rowMin > maxDist) return maxDist + 1;
  }
  return d[al]![bl]!;
}

/**
 * Misspelling-tolerant locality match for rushed/elderly typists:
 * 1 edit for 5-6 char tokens, 2 edits for >=7 chars (e.g. "chisinau" ->
 * "chisisnua", "bubuieci" -> "bubieci"), same first letter required.
 * Short tokens (<5) stay exact-only to avoid false matches.
 */
function fuzzyLocalityTokenMatch(token: string): boolean {
  const len = token.length;
  if (len < 5 || FOREIGN_CAPITAL_TOKENS.has(token)) return false;
  const maxDist = len >= 7 ? 2 : 1;
  for (let L = Math.max(5, len - maxDist); L <= len + maxDist; L++) {
    for (const cand of LOCALITY_TOKENS_BY_LENGTH.get(L) ?? []) {
      if (cand[0] !== token[0]) continue;
      if (damerauDistance(token, cand, maxDist) <= maxDist) return true;
    }
  }
  return false;
}

const STREET_MARKER_RE =
  /\b(str\.?|strada|bd\.?|bulevard|aleea|șos\.?|soseaua|ул\.?|улица|проспект|пр-т|дом|д\.|ap\.?|apartament)\b/i;
const NUMBER_RE = /\d{1,5}/;

export interface AddressValidation {
  plausible: boolean;
  reasons: string[];
  score: number;
  /** True if a Moldovan locality was matched. */
  localityMatched: boolean;
}

export function validateAddress(
  raw: string | undefined | null,
): AddressValidation {
  const addr = (raw || "").trim();
  if (!addr) {
    // Address not provided: not a fail for consultation; caller decides applicability.
    return { plausible: true, reasons: [], score: 70, localityMatched: false };
  }
  const reasons: string[] = [];
  const lower = addr.toLowerCase();
  // Normalize diacritics for matching.
  const norm = lower
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9а-яё\s]/gi, " ");
  const tokens = norm.split(/\s+/).filter(Boolean);

  let localityMatched = tokens.some(
    (t) => MD_LOCALITIES.has(t) || fuzzyLocalityTokenMatch(t),
  );
  const hasStreet = STREET_MARKER_RE.test(addr);
  const hasNumber = NUMBER_RE.test(addr);

  let score = 75;
  if (localityMatched) {
    score = 90;
  } else if (hasStreet && hasNumber) {
    // Village / unlisted locality but structured address — acceptable.
    score = 75;
    reasons.push("address_locality_unlisted_but_structured");
  } else {
    // No recognizable locality and no street/number structure.
    score = 20;
    reasons.push("address_foreign_or_unstructured");
  }

  // Extra: foreign-city heuristic — if first token is a known foreign capital.
  const foreignCapitals = FOREIGN_CAPITAL_TOKENS;
  if (tokens.length > 0 && foreignCapitals.has(tokens[0])) {
    score = Math.min(score, 15);
    reasons.push(`address_foreign_city:${tokens[0]}`);
    localityMatched = false;
  }

  // Gibberish check: very short or no letters.
  if (addr.length < 5 || !/[a-zăâîșțа-я]/i.test(addr)) {
    score = Math.min(score, 10);
    reasons.push("address_too_short_or_no_letters");
  }

  score = Math.max(0, Math.min(100, score));
  const plausible = score >= 50;
  return { plausible, reasons, score, localityMatched };
}

export interface LeadQualitySignals {
  name_realistic?: boolean;
  phone_plausible_moldova?: boolean;
  address_plausible?: boolean;
  rooms_plausible?: boolean;
}

export interface LeadQualityComputation {
  /** 0..100 composite. */
  score: number;
  /** Hard fails (deterministic). */
  hardFails: string[];
  /** All reasons. */
  reasons: string[];
  signals: LeadQualitySignals;
}

/**
 * Combine deterministic validators + Decisions-API boolean signals into a single
 * 0..100 score. Hard fails cap the score so the model can never override them.
 */
export function computeQualityScore(input: {
  phoneValidation: PhoneValidation;
  nameValidation: NameValidation;
  addressValidation: AddressValidation;
  roomsCount?: number | null;
  modelSignals?: LeadQualitySignals;
  modelVerdict?: "likely_real" | "suspicious" | "likely_fake";
  modelVerdictProb?: number;
  duplicatePhone?: boolean;
  isTestPsid?: boolean;
  /** Preferred installation schedule (engagement signal, never a penalty). */
  schedule?: {
    date?: string | null;
    time?: string | null;
    changed?: boolean;
    wasReschedule?: boolean;
  };
}): LeadQualityComputation {
  const hardFails: string[] = [];
  const reasons: string[] = [];

  // Phone
  if (!input.phoneValidation.prefixValid && input.phoneValidation.isMoldova) {
    hardFails.push(...input.phoneValidation.reasons);
  }
  if (!input.phoneValidation.isMoldova) {
    reasons.push("phone_not_moldova_format");
  }
  reasons.push(
    ...input.phoneValidation.reasons.filter((r) => !hardFails.includes(r)),
  );

  // Name
  if (!input.nameValidation.plausible) {
    hardFails.push(...input.nameValidation.reasons);
  } else {
    reasons.push(...input.nameValidation.reasons);
  }

  // Address
  if (!input.addressValidation.plausible) {
    hardFails.push(...input.addressValidation.reasons);
  } else {
    reasons.push(...input.addressValidation.reasons);
  }

  // Rooms
  const roomsOk =
    input.roomsCount == null ||
    (Number.isInteger(input.roomsCount) &&
      input.roomsCount >= 1 &&
      input.roomsCount <= 20);
  if (!roomsOk) {
    hardFails.push("rooms_implausible");
  }

  if (input.duplicatePhone) {
    reasons.push("duplicate_phone_in_db");
  }
  // test_psid is a soft signal only (see score deduction below): it must
  // not zero the score or count as a hard fail, otherwise every lead from
  // a test account scores ~29 regardless of field validity.

  // Base score: weighted average of deterministic components.
  let score =
    input.phoneValidation.score * 0.35 +
    input.nameValidation.score * 0.25 +
    input.addressValidation.score * 0.25 +
    (roomsOk ? 85 : 20) * 0.15;

  if (input.duplicatePhone) score -= 25;
  if (input.isTestPsid) {
    reasons.push("test_psid");
    score = Math.max(0, score - 15);
  }

  // Schedule engagement signal: a concrete preferred date+time is a small
  // positive. Rescheduling is normal customer behavior — recorded in
  // reasons for observability, never penalized.
  {
    const sched = input.schedule;
    const hasDate = !!(sched?.date && String(sched.date).trim());
    const hasTime = !!(sched?.time && String(sched.time).trim());
    if (hasDate && hasTime) {
      score = Math.min(100, score + 5);
      reasons.push(
        sched?.wasReschedule ? "schedule_rescheduled" : "schedule_set",
      );
    } else if (hasDate || hasTime) {
      score = Math.min(100, score + 2);
      reasons.push("schedule_partial");
    }
  }

  // Model verdict can only move the score within a band; it cannot lift a hard fail.
  if (
    input.modelVerdictProb != null &&
    Number.isFinite(input.modelVerdictProb)
  ) {
    const modelContrib = input.modelVerdictProb * 100;
    // Blend: 70% deterministic, 30% model.
    score = score * 0.7 + modelContrib * 0.3;
  }

  // Caps.
  if (hardFails.length >= 2) score = Math.min(score, 29);
  else if (hardFails.length === 1) score = Math.min(score, 49);

  // Model said likely_fake → cap at 39.
  if (input.modelVerdict === "likely_fake") score = Math.min(score, 39);

  score = Math.max(0, Math.min(100, Math.round(score)));

  // Surface hard-fail causes in reasons too (stored on the lead and shown
  // in Telegram), otherwise downstream summaries cannot see them.
  for (const hf of hardFails) {
    if (!reasons.includes(hf)) reasons.push(hf);
  }

  // Merge model boolean signals into reasons (only false ones).
  const ms = input.modelSignals || {};
  for (const [k, v] of Object.entries(ms)) {
    if (v === false) reasons.push(`model_signal_${k}_false`);
  }

  return {
    score,
    hardFails: Array.from(new Set(hardFails)),
    reasons: Array.from(new Set(reasons)),
    signals: {
      name_realistic: input.nameValidation.plausible,
      phone_plausible_moldova: input.phoneValidation.prefixValid,
      address_plausible: input.addressValidation.plausible,
      rooms_plausible: roomsOk,
    },
  };
}
