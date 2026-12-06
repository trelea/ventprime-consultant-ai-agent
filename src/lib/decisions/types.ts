/**
 * Spec-faithful types for OpenRouter Decisions API.
 * Source: https://openrouter.ai/docs/guides/features/decisions
 *         https://openrouter.ai/docs/guides/features/decisions-schema
 */

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonObject | JsonValue[];
export interface JsonObject {
  [key: string]: JsonValue;
}

export type DecisionTextPart = { type: "text"; text: string };
export type DecisionImagePart = {
  type: "image_url";
  image_url: { url: string; detail?: string };
};
export type DecisionInputAudioPart = {
  type: "input_audio";
  input_audio: { data: string; format: string };
};
export type DecisionVideoPart = {
  type: "video_url";
  video_url: { url: string };
};
export type DecisionFilePart = {
  type: "file";
  file: { filename?: string; file_data: string };
};
export type DecisionContentPart =
  | DecisionTextPart
  | DecisionImagePart
  | DecisionInputAudioPart
  | DecisionVideoPart
  | DecisionFilePart;

export type DecisionState =
  | string
  | JsonObject
  | Array<string | JsonObject | DecisionContentPart>;

export interface NoulQuestion {
  type: "noul";
  instructions: string;
  criteria?: {
    true: string;
    false: string;
  };
}

export interface ChoiceQuestion {
  type: "choice";
  instructions: string;
  criteria: Record<string, string>;
}

export interface ScoreQuestion {
  type: "score";
  instructions: string;
  /** Ordered levels from minimum to maximum (0-indexed in response). */
  criteria: string[];
}

export interface BoxQuestion {
  type: "box";
  instructions: string;
}

export type DecisionQuestion =
  | NoulQuestion
  | ChoiceQuestion
  | ScoreQuestion
  | BoxQuestion;

export interface DecisionAsset {
  type?: "image";
  format: "png" | "jpg" | "jpeg";
  data_base64: string;
}

export interface DecisionProviderPreferences {
  order?: string[];
  only?: string[];
  ignore?: string[];
  allow_fallbacks?: boolean;
  [key: string]: unknown;
}

export interface DecisionTrace {
  trace_id?: string;
  trace_name?: string;
  span_name?: string;
  generation_name?: string;
  parent_span_id?: string;
}

export interface DecisionsRequest {
  model: string;
  state: DecisionState;
  questions: Record<string, DecisionQuestion>;
  assets?: Record<string, DecisionAsset>;
  provider?: DecisionProviderPreferences;
  session_id?: string;
  trace?: DecisionTrace;
  user?: string;
}

export interface NoulAnswer {
  type: "noul";
  noul: number;
  confidence?: number;
}

export interface ChoiceAnswer {
  type: "choice";
  choice: string;
  probabilities?: Record<string, number>;
  confidence?: number;
}

export interface ScoreAnswer {
  type: "score";
  score: number;
  probabilities?: Record<string, number>;
  legend?: Record<string, string>;
  confidence?: number;
}

export interface BoxAnswer {
  type: "box";
  box: { top: number; bottom: number; left: number; right: number };
  confidence?: number;
}

export interface RefusalAnswer {
  type: "refusal";
}

export type DecisionAnswer =
  | NoulAnswer
  | ChoiceAnswer
  | ScoreAnswer
  | BoxAnswer
  | RefusalAnswer;

export interface DecisionUsage {
  input_tokens: number;
  output_tokens: number;
  cost?: number;
  is_byok?: boolean;
  input_tokens_details?: { cached_tokens?: number };
  cost_details?: {
    upstream_inference_cost?: number;
    upstream_inference_prompt_cost?: number;
    upstream_inference_completions_cost?: number;
  } | null;
}

export interface DecisionAnnotation {
  type: "url_citation";
  url_citation: {
    url: string;
    title?: string;
    content?: string;
  };
}

export interface DecisionsResponse {
  id?: string;
  model: string;
  provider?: string;
  answers: Record<string, DecisionAnswer>;
  annotations?: DecisionAnnotation[];
  usage: DecisionUsage;
}

export type DecisionsErrorBody = {
  error?: { message?: string; code?: number | string; metadata?: unknown };
  message?: string;
};
