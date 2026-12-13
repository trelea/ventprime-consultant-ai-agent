import {
  FORMATTING_RULE,
  OPENING_RULE,
  toneRule,
  UNPROMPTED_HOOD_RULE,
} from "./core.js";
import {
  ANTI_REPETITION_RULE,
  CONVERSATION_PRIORITIES_RULE,
  DISCOVERY_RULE,
  SALES_FLOW_RULE,
} from "./flow.js";
import {
  DELAY_NO_CALL_RULE,
  leadDataCollectionRule,
  PREFERRED_INSTALL_DATE_RULE,
  WORKING_SCHEDULE_RULE,
} from "./lead.js";
import {
  delayNoCallMatcher,
  drillingFacadeMatcher,
  existingHoleMatcher,
  gasBoilerMatcher,
  hoodServiceMatcher,
  hoodTermMatcher,
  kitchenMatcher,
  photosMatcher,
  preferredInstallDateMatcher,
  recuperatorMatcher,
  workingScheduleMatcher,
  type RuleContext,
} from "./match.js";
import { EXISTING_HOLE_RULE } from "./topics/existing-hole.js";
import { DRILLING_FACADE_RULE } from "./topics/drilling-facade.js";
import { GAS_BOILER_RULE } from "./topics/gas-boiler.js";
import {
  HOOD_EXHAUST_RULE,
  KITCHEN_VALVE_COUNT_RULE,
  TERM_CLARIFICATION_RULE,
} from "./topics/hood.js";
import { PHOTOS_RULE } from "./topics/photos.js";
import { RECUPERATOR_RULE } from "./topics/recuperator.js";

export type { RuleContext } from "./match.js";
export { buildSessionFacts, type SessionFactsInput } from "./session-facts.js";

export const LANG_NAMES: Record<string, string> = {
  ro: "Romanian",
  ru: "Russian",
  en: "English",
  auto: "the language of the user's message",
};

interface RuleSection {
  id: string;
  /** Always-included core sections. Conditional sections match on ctx. */
  always: boolean;
  when?: (ctx: RuleContext) => boolean;
  /** Separator before this section in the full (all-sections) composition. */
  sepBefore: string;
  render: (langName: string) => string;
}

const staticText = (text: string) => () => text;

// Order and separators reproduce the original single-template composition;
// sections were extracted mechanically (see scripts/prompt-snapshot.ts).
const SECTIONS: RuleSection[] = [
  {
    id: "opening",
    always: true,
    sepBefore: "",
    render: staticText(OPENING_RULE),
  },
  { id: "tone", always: true, sepBefore: "\n\n", render: (l) => toneRule(l) },
  {
    id: "formatting",
    always: true,
    sepBefore: "\n\n",
    render: staticText(FORMATTING_RULE),
  },
  {
    id: "termClarification",
    always: false,
    when: hoodTermMatcher,
    sepBefore: "\n\n",
    render: staticText(TERM_CLARIFICATION_RULE),
  },
  {
    id: "kitchenValveCount",
    always: false,
    when: kitchenMatcher,
    sepBefore: "\n",
    render: staticText(KITCHEN_VALVE_COUNT_RULE),
  },
  {
    id: "hoodExhaust",
    always: false,
    when: hoodServiceMatcher,
    sepBefore: "\n",
    render: staticText(HOOD_EXHAUST_RULE),
  },
  {
    id: "existingHole",
    always: false,
    when: existingHoleMatcher,
    sepBefore: "\n",
    render: staticText(EXISTING_HOLE_RULE),
  },
  {
    id: "drillingFacade",
    always: false,
    when: drillingFacadeMatcher,
    sepBefore: "\n",
    render: staticText(DRILLING_FACADE_RULE),
  },
  {
    id: "gasBoiler",
    always: false,
    when: gasBoilerMatcher,
    sepBefore: "\n",
    render: staticText(GAS_BOILER_RULE),
  },
  {
    id: "unpromptedHood",
    always: true,
    sepBefore: "\n",
    render: staticText(UNPROMPTED_HOOD_RULE),
  },
  {
    id: "photos",
    always: false,
    when: photosMatcher,
    sepBefore: "\n\n",
    render: staticText(PHOTOS_RULE),
  },
  {
    id: "recuperator",
    always: false,
    when: recuperatorMatcher,
    sepBefore: "\n",
    render: staticText(RECUPERATOR_RULE),
  },
  {
    id: "conversationPriorities",
    always: true,
    sepBefore: "\n",
    render: staticText(CONVERSATION_PRIORITIES_RULE),
  },
  {
    id: "discovery",
    always: true,
    sepBefore: "\n",
    render: staticText(DISCOVERY_RULE),
  },
  {
    id: "salesFlow",
    always: true,
    sepBefore: "\n",
    render: staticText(SALES_FLOW_RULE),
  },
  {
    id: "antiRepetition",
    always: true,
    sepBefore: "\n",
    render: staticText(ANTI_REPETITION_RULE),
  },
  {
    id: "workingSchedule",
    always: false,
    when: workingScheduleMatcher,
    sepBefore: "\n",
    render: staticText(WORKING_SCHEDULE_RULE),
  },
  {
    id: "preferredInstallDate",
    always: false,
    when: preferredInstallDateMatcher,
    sepBefore: "\n",
    render: staticText(PREFERRED_INSTALL_DATE_RULE),
  },
  {
    id: "delayNoCall",
    always: false,
    when: delayNoCallMatcher,
    sepBefore: "\n",
    render: staticText(DELAY_NO_CALL_RULE),
  },
  {
    id: "leadDataCollection",
    always: true,
    sepBefore: "\n",
    render: (l) => leadDataCollectionRule(l),
  },
];

function conditionalEnabled(): boolean {
  return process.env.RULES_CONDITIONAL !== "false";
}

function sectionIncluded(section: RuleSection, ctx?: RuleContext): boolean {
  // Fail-open: no context, empty context, or kill-switch => include all.
  if (!ctx || (!ctx.userText && !ctx.historyUserText)) return true;
  if (!conditionalEnabled()) return true;
  if (section.always) return true;
  return section.when ? section.when(ctx) : true;
}

function compose(
  language: string,
  ctx: RuleContext | undefined,
  mode: "all" | "core" | "conditional",
): string {
  const langName = LANG_NAMES[language] ?? "the language of the user's message";
  const parts: string[] = [];
  for (const section of SECTIONS) {
    if (mode === "core" && !section.always) continue;
    if (mode === "conditional" && section.always) continue;
    if (!sectionIncluded(section, ctx)) continue;
    const text = section.render(langName);
    parts.push(parts.length === 0 ? text : section.sepBefore + text);
  }
  return parts.join("");
}

/**
 * Full system rules. With no ctx (or RULES_CONDITIONAL=false) every section
 * is included — identical to the pre-refactor single template. Handlers pass
 * a RuleContext to enable conditional topical sections.
 */
export function buildSystemRules(language: string, ctx?: RuleContext): string {
  return compose(language, ctx, "all");
}

/**
 * Split composition for prompt caching: `core` is byte-stable per language
 * (cache_control prefix), `conditional` contains only matched topical
 * sections (may be empty when ctx matches nothing conditional — with no
 * ctx it contains all conditional sections, fail-open).
 */
export function buildRuleBlocks(
  language: string,
  ctx?: RuleContext,
): { core: string; conditional: string } {
  return {
    core: compose(language, ctx, "core"),
    conditional: compose(language, ctx, "conditional"),
  };
}
