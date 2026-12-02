// What every command needs: the user's config, the model table and the custom
// reviewers. Nothing here calls a model or reads a key (see client.ts).

import path from "node:path";
import { shield } from "../core/redact.ts";
import { DEFAULT_TIER, REVIEWERS, TIER_CHOICES, TIERS, isTierChoice, type ReviewTier, type TierChoice } from "../core/board.ts";
import { resolveModelTable } from "../core/models.ts";
import type { Effort, ModelRole, ModelRoleConfig } from "../providers/types.ts";
import { loadCustomAgents, type CustomReviewer } from "../storage/agents-store.ts";
import type { LoadedConfig, RoleOverride } from "../storage/config.ts";
import { defaultRunsDir } from "../storage/paths.ts";
import { refuseLinksBelow } from "../run/store.ts";
import { UsageError } from "./util.ts";

export const BUILTIN_IDS = REVIEWERS.map((r) => r.id);
const EFFORTS: Effort[] = ["low", "medium", "high", "xhigh", "max"];

export function parseEffort(v: string | undefined): Effort | undefined {
  if (v === undefined) return undefined;
  if (!(EFFORTS as string[]).includes(v)) throw new UsageError(`--synthesis-effort must be one of ${EFFORTS.join(", ")}`);
  return v as Effort;
}

/** --tier, or the user config's tier, or standard. A project folder cannot set it. */
export function parseTier(v: unknown): TierChoice {
  if (v === undefined) return loadUserConfig().config.tier ?? DEFAULT_TIER;
  if (!isTierChoice(v)) throw new UsageError(`--tier must be one of ${TIER_CHOICES.join(", ")}`);
  return v;
}

export function parseConcurrency(v: string | undefined, fallback: number): number {
  if (v === undefined) return fallback;
  const c = Number(v);
  if (!Number.isInteger(c) || c < 1 || c > 16) throw new UsageError("--concurrency must be a whole number from 1 to 16");
  return c;
}

let configReader: (() => LoadedConfig) | null = null;

/**
 * The full CLI hands in the reader of the user's config file. The skill build
 * never does: the file can hold a key, so that build runs on flags alone and
 * its bundle does not contain the code that opens the file (see build.mjs).
 */
export function setUserConfigReader(reader: () => LoadedConfig): void {
  configReader = reader;
}

export function userConfigEnabled(): boolean {
  return configReader !== null;
}

export function loadUserConfig(): LoadedConfig {
  if (!configReader) return { path: "(not read by the skill build)", exists: false, config: {}, looseKeyPermissions: false, warnings: [] };
  return configReader();
}

/**
 * The model table after the CLI defaults, the run's review tier, the config and the flags.
 * The person's own settings come after the tier, so a tier never replaces a model they chose.
 * xhigh and max need room to think.
 */
export function modelTable(loaded: LoadedConfig, synthesisEffort?: Effort, tier: ReviewTier = DEFAULT_TIER): Record<ModelRole, ModelRoleConfig> {
  const flags: Partial<Record<ModelRole, RoleOverride>> = {};
  if (synthesisEffort) flags.synthesis = { effort: synthesisEffort };
  const table = resolveModelTable(TIERS[tier].models, loaded.config.models, flags);
  const s = table.synthesis;
  if ((s.effort === "xhigh" || s.effort === "max") && s.max_tokens < 64000) table.synthesis = { ...s, max_tokens: 64000 };
  return table;
}

export function runsDirFrom(flag: string | undefined): string {
  const chosen = flag ?? process.env.AGENT_REVIEW_RUNS_DIR;
  if (chosen) {
    // The person's own choice of folder: printed in messages, so key masking must leave it alone.
    shield(chosen);
    shield(path.resolve(chosen));
    return chosen;
  }
  // The default sits inside the project, and a cloned project can carry links: never follow one there.
  const dir = defaultRunsDir();
  refuseLinksBelow(process.cwd(), dir);
  return dir;
}

export function customAgents(includeProject: boolean): { agents: CustomReviewer[]; warnings: string[] } {
  return loadCustomAgents({ builtinIds: BUILTIN_IDS, includeProject });
}
