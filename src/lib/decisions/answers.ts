import type {
  BoxAnswer,
  ChoiceAnswer,
  DecisionAnswer,
  NoulAnswer,
  ScoreAnswer,
} from "./types.js";

/** Fail-closed helpers (per OpenRouter Decisions docs): refusal/missing/wrong type => not answered. */

export function isRefusal(
  answer: DecisionAnswer | undefined | null,
): answer is { type: "refusal" } {
  return answer?.type === "refusal";
}

export function isAnswered(
  answer: DecisionAnswer | undefined | null,
): answer is NoulAnswer | ChoiceAnswer | ScoreAnswer | BoxAnswer {
  return Boolean(answer && answer.type !== "refusal");
}

export function getNoul(
  answers: Record<string, DecisionAnswer> | undefined,
  key: string,
): NoulAnswer | null {
  const a = answers?.[key];
  return a?.type === "noul" && typeof a.noul === "number" ? a : null;
}

export function getChoice(
  answers: Record<string, DecisionAnswer> | undefined,
  key: string,
): ChoiceAnswer | null {
  const a = answers?.[key];
  return a?.type === "choice" && typeof a.choice === "string" ? a : null;
}

export function getScore(
  answers: Record<string, DecisionAnswer> | undefined,
  key: string,
): ScoreAnswer | null {
  const a = answers?.[key];
  return a?.type === "score" && typeof a.score === "number" ? a : null;
}

export function getBox(
  answers: Record<string, DecisionAnswer> | undefined,
  key: string,
): BoxAnswer | null {
  const a = answers?.[key];
  return a?.type === "box" && a.box && typeof a.box.top === "number" ? a : null;
}

export function answeredKeys(
  answers: Record<string, DecisionAnswer> | undefined,
): string[] {
  if (!answers) return [];
  return Object.keys(answers).filter((k) => isAnswered(answers[k]));
}

export function refusedKeys(
  answers: Record<string, DecisionAnswer> | undefined,
): string[] {
  if (!answers) return [];
  return Object.keys(answers).filter((k) => isRefusal(answers[k]));
}

/** Safe key for provider constraints (A-Z a-z 0-9 _ -), max 64 chars. */
export function toDecisionKey(raw: string, fallback = "q"): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
  return cleaned || fallback;
}
