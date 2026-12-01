// The model table this package runs with: the board's MODEL_TABLE, then this
// package's CLI defaults, then the user's config, then command-line flags.

import { MODEL_TABLE, type ModelEntry } from "./board.ts";
import { mergeModelTable, type RoleOverride } from "../storage/config.ts";
import type { ModelRole, ModelRoleConfig } from "../providers/types.ts";

export function fromModelEntry(e: ModelEntry): ModelRoleConfig {
  return {
    provider: e.provider,
    model: e.model,
    max_tokens: e.max_tokens,
    effort: e.effort,
    thinking: e.thinking,
    fallbacks: e.fallbacks ? "default" : null,
  };
}

export function baseModelTable(): Record<ModelRole, ModelRoleConfig> {
  const out = {} as Record<ModelRole, ModelRoleConfig>;
  for (const [role, entry] of Object.entries(MODEL_TABLE) as Array<[ModelRole, ModelEntry]>) out[role] = fromModelEntry(entry);
  return out;
}

/**
 * The hosted function runs synthesis at effort "low" with 16,000 tokens to fit
 * the Supabase Free plan's 150-second limit. A local run has no such limit, so
 * the brief gets Opus at "medium" (the API's own default for Opus 5.5) and room
 * for the longer thinking that comes with it. Streaming keeps it clear of HTTP
 * timeouts. Override with models.synthesis in the config or --synthesis-effort.
 */
export const CLI_DEFAULTS: Partial<Record<ModelRole, RoleOverride>> = {
  synthesis: { effort: "medium", max_tokens: 32000 },
};

export function resolveModelTable(
  ...layers: Array<Partial<Record<ModelRole, RoleOverride>> | undefined>
): Record<ModelRole, ModelRoleConfig> {
  return mergeModelTable(baseModelTable(), CLI_DEFAULTS, ...layers);
}

/** USD per million tokens, from Anthropic's pricing page on 2026-11-29. Estimates only: check current prices. */
export const PRICES_CHECKED_ON = "2026-11-29";
export const PRICES_USD_PER_MTOK: Readonly<Record<string, { input: number; output: number }>> = {
  "claude-haiku-5-5": { input: 0.1, output: 0.5 },
  "claude-haiku-4-5": { input: 1, output: 5 },
  "claude-haiku-4-5-20251001": { input: 1, output: 5 },
  "claude-sonnet-5-5": { input: 2, output: 10 },
  "claude-sonnet-5": { input: 2, output: 10 },
  "claude-opus-5-5": { input: 4, output: 20 },
  "claude-opus-5": { input: 5, output: 25 },
  "claude-opus-4-8": { input: 5, output: 25 },
};

export function estimateCostUsd(model: string, inputTokens: number, outputTokens: number): number | null {
  const p = PRICES_USD_PER_MTOK[model];
  if (!p) return null;
  return (inputTokens * p.input + outputTokens * p.output) / 1_000_000;
}
