// Context for conditional prompt-rule sections (Phase 3). Handlers compute
// these flags from the current turn + thread and pass them to
// buildSystemRules / buildRuleBlocks. Matchers are keyword-based and
// fail-open: the composer includes a section whenever the context is
// missing or empty, and whenever a matcher is uncertain.

export interface RuleContext {
  /** Current user message (raw, before <user_input> wrapping). */
  userText: string;
  /** Earlier user messages in this thread, joined. */
  historyUserText?: string;
  isPriceQuery?: boolean;
  leadSubmitted?: boolean;
  captureActive?: boolean;
  lateContactComplaint?: boolean;
  /** "consultation" | "installation_request" | "unknown" | null */
  leadIntent?: string | null;
}

function combined(ctx: RuleContext): string {
  return `${ctx.userText || ""}\n${ctx.historyUserText || ""}`;
}

// Hood-specific terms. Deliberately narrower than the broad candidate gate
// in prompts.ts userNeedsHoodTermClarification (which contains "ventilat"
// and therefore matches plain "ventilație/ventilation"): the regeneration
// guard there still runs independently in the handlers as a safety net.
const HOOD_SPECIFIC_RE = /(вытяж|hot[ăa]|extractor|hood)/i;
const HOOD_TERM_CANDIDATE_RE =
  /(вытяж|hot[ăa]|extrac|extractor|hood|aerisire)/i;
const KITCHEN_RE = /(buc[ăa]t|kitchen|кухн)/i;
const EXISTING_HOLE_RE = /(gaur|găur|orific|отверсти|existing holes?)/i;
const GAS_RE = /(central[ăa]|centrala|boiler|газов|кот[её]л|котельн|\bgaz\b)/i;
const RECUPERATOR_RE =
  /(recuperator|рекуператор|hrv|erv|heat recovery|recuperare de c[ăa]ldur)/i;
const PHOTOS_TOPIC_RE =
  /(mold|mucegai|condens|umid|kiv|kiy|gaur|găur|drill|hole|montaj|instal|плес|конденсат|влаж|клапан|сверл|отверсти)/i;
const INSTALL_TOPIC_RE = /(instal|montaj|установ|монтаж|заявк)/i;
const DELAY_RE =
  /(sunat|apel|a[șs]tept|trecut|60\s*(?:de\s*)?min|минут|позвон|не позвонили|никто не|ждать|still waiting|nobody called|didn'?t call|haven'?t[^.]{0,20}call)/i;
const SCHEDULE_RE =
  /(cand|când|cat mai a[șs]tept|a[șs]tept|trecut|azi|ast[ăa]zi|m[âa]ine|program|orar|when|how long|сколько ждать|когда|сегодня|завтра|позвон|60\s*(?:de\s*)?min|минут|lucra[țt]i|deschi[șs]|închis|inchis)/i;

export const hoodTermMatcher = (ctx: RuleContext): boolean =>
  HOOD_TERM_CANDIDATE_RE.test(combined(ctx));

export const kitchenMatcher = (ctx: RuleContext): boolean =>
  KITCHEN_RE.test(combined(ctx)) || HOOD_SPECIFIC_RE.test(combined(ctx));

export const hoodServiceMatcher = (ctx: RuleContext): boolean =>
  HOOD_SPECIFIC_RE.test(combined(ctx));

export const existingHoleMatcher = (ctx: RuleContext): boolean =>
  EXISTING_HOLE_RE.test(combined(ctx));

export const gasBoilerMatcher = (ctx: RuleContext): boolean =>
  GAS_RE.test(combined(ctx));

export const recuperatorMatcher = (ctx: RuleContext): boolean =>
  RECUPERATOR_RE.test(combined(ctx));

export const photosMatcher = (ctx: RuleContext): boolean =>
  Boolean(ctx.isPriceQuery) ||
  combined(ctx).includes("<user_media") ||
  PHOTOS_TOPIC_RE.test(combined(ctx));

export const preferredInstallDateMatcher = (ctx: RuleContext): boolean =>
  // Installation only: never inject the preferred-day rule for a plain
  // consultation capture (captureActive alone is not enough).
  ctx.leadIntent === "installation_request" ||
  INSTALL_TOPIC_RE.test(combined(ctx));

export const delayNoCallMatcher = (ctx: RuleContext): boolean =>
  Boolean(ctx.lateContactComplaint) || DELAY_RE.test(combined(ctx));

export const workingScheduleMatcher = (ctx: RuleContext): boolean =>
  Boolean(ctx.leadSubmitted) ||
  Boolean(ctx.captureActive) ||
  SCHEDULE_RE.test(combined(ctx));
