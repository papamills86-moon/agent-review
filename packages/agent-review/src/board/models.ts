// ─── Model table ────────────────────────────────────────────────────────────
// Pure data, shared by the Edge Functions and any other runner (CLI, skill).
// No Deno, Node, fetch or environment access in this file: a runner that
// brings its own model (BYOM) or its own key (BYOK) reads the table, or
// replaces it, and maps an entry to its provider's request.
//
// Why each choice (checked against Anthropic's docs on 2026-11-29):
// - Haiku 5.5 does the many small calls (reviewers, enhancement specialists,
//   compression, agent generation). Thinking is off so the small output caps
//   hold the answer, not reasoning: Haiku 5.5 accepts thinking "disabled" only
//   at effort low, medium or high. Its tokenizer counts about 30% more tokens
//   than Haiku 4.5 for the same text, so the caps are about 30% higher than
//   the old ones. It has safety classifiers that can refuse (stop_reason
//   "refusal") and NO server-side fallback: never send `fallbacks` to it.
// - Sonnet 5.5 writes both verdicts (review board, enhancement). Its thinking
//   cannot be disabled, so effort "low" keeps it short; max_tokens leaves room
//   for thinking. Refusals fall back server-side.
// - Opus 5.5 writes the coding-agent brief. Its thinking cannot be disabled
//   either; effort is the runner's choice (the hosted function reads it from
//   SYNTH_EFFORT, default low, to fit the Free plan's 150 s limit).

export type ModelRole =
  | "reviewer"
  | "compress"
  | "verdict"
  | "enhance_specialist"
  | "enhance_orchestrator"
  | "synthesis"
  | "ideation"
  | "agent_generation";

export type Effort = "low" | "medium" | "high";

export interface ModelEntry {
  provider: "anthropic";
  model: string;
  /** Output cap. Thinking counts against it on every model listed here. */
  max_tokens: number;
  effort: Effort;
  /** "disabled" sends thinking {type:"disabled"}; "adaptive" leaves the model default. */
  thinking: "disabled" | "adaptive";
  /** Opt into the server-side refusal fallback (not available for Haiku 5.5). */
  fallbacks: boolean;
}

export const MODEL_TABLE: Readonly<Record<ModelRole, ModelEntry>> = {
  // 2048 on Haiku 4.5; the reviewer preamble asks for a short answer.
  reviewer:             { provider: "anthropic", model: "claude-haiku-5-5",  max_tokens: 2700,  effort: "medium", thinking: "disabled", fallbacks: false },
  // Only inputs over COMPRESS_THRESHOLD_CHARS are compressed.
  // The summary is asked for in under 600 words, which Haiku 5.5's tokenizer
  // counts at about 1,000 tokens, so 1400 leaves room instead of cutting it off.
  compress:             { provider: "anthropic", model: "claude-haiku-5-5",  max_tokens: 1400,  effort: "medium", thinking: "disabled", fallbacks: false },
  verdict:              { provider: "anthropic", model: "claude-sonnet-5-5", max_tokens: 4000,  effort: "low",    thinking: "adaptive", fallbacks: true },
  // 450 on Haiku 4.5.
  enhance_specialist:   { provider: "anthropic", model: "claude-haiku-5-5",  max_tokens: 600,   effort: "medium", thinking: "disabled", fallbacks: false },
  // Base budget; see enhanceOrchestratorBudget() in enhance.ts.
  enhance_orchestrator: { provider: "anthropic", model: "claude-sonnet-5-5", max_tokens: 4000,  effort: "low",    thinking: "adaptive", fallbacks: true },
  synthesis:            { provider: "anthropic", model: "claude-opus-5-5",   max_tokens: 16000, effort: "low",    thinking: "adaptive", fallbacks: true },
  // The ideation report (ideation.ts): a person reads it, no agent executes it, so it is short (about 900
  // output tokens asked for) and the verdict's model writes it. The cap leaves room for Sonnet's thinking.
  // Not compared with Opus on live runs yet.
  ideation:             { provider: "anthropic", model: "claude-sonnet-5-5", max_tokens: 6000,  effort: "low",    thinking: "adaptive", fallbacks: true },
  // 600 on Haiku 4.5.
  agent_generation:     { provider: "anthropic", model: "claude-haiku-5-5",  max_tokens: 800,   effort: "medium", thinking: "disabled", fallbacks: false },
};

/** Inputs longer than this are summarized once before reviewers and specialists read them. */
export const COMPRESS_THRESHOLD_CHARS = 12_000;

/** Beta header that enables `fallbacks` on the Messages API. */
export const ANTHROPIC_FALLBACK_BETA = "server-side-fallback-2026-07-01";

/**
 * Request fields for one Anthropic Messages call (everything except system and
 * messages). Pass `overrides` to change the cap or effort for one call.
 */
export function anthropicParams(
  entry: ModelEntry,
  overrides: { max_tokens?: number; effort?: Effort } = {},
): Record<string, unknown> {
  return {
    model: entry.model,
    max_tokens: overrides.max_tokens ?? entry.max_tokens,
    ...(entry.thinking === "disabled" ? { thinking: { type: "disabled" } } : {}),
    output_config: { effort: overrides.effort ?? entry.effort },
    ...(entry.fallbacks ? { fallbacks: "default" } : {}),
  };
}

/** Extra headers an entry needs on the Anthropic API (the fallback beta). */
export function anthropicHeaders(entry: ModelEntry): Record<string, string> {
  return entry.fallbacks ? { "anthropic-beta": ANTHROPIC_FALLBACK_BETA } : {};
}
