// User configuration: its shape, its checks and how it merges into the model
// table. Only the user's own config can choose the provider, the models, the
// base URL or how the key is found. Nothing in a project folder can, so a
// cloned repo cannot redirect your key to another server or pick an expensive
// model. Nothing here opens a file: reading it is config-file.ts, which the
// skill's key-free build does not contain.

import { isTierChoice, TIER_CHOICES, type TierChoice } from "../core/board.ts";
import type { Effort, ModelRole, ModelRoleConfig } from "../providers/types.ts";

export interface AnthropicSettings {
  /** A shell command that prints the key, e.g. a keychain lookup. Preferred over apiKey. */
  apiKeyCommand?: string;
  /** Plain-text key. Works, but keep the file private (chmod 600) or use apiKeyCommand. */
  apiKey?: string;
  baseURL?: string;
}

export type RoleOverride = Partial<Pick<ModelRoleConfig, "model" | "max_tokens" | "effort" | "thinking" | "fallbacks">>;

export interface UserConfig {
  anthropic?: AnthropicSettings;
  /** Per-role overrides merged onto the board's model table. */
  models?: Partial<Record<ModelRole, RoleOverride>>;
  /** Parallel model calls during a review. Lower it if a new key hits rate limits. */
  concurrency?: number;
  /** Load reviewers from <project>/.agent-review/agents/ without --project-agents. Default false; when loaded they are treated as untrusted custom reviewers. */
  projectAgents?: boolean;
  /** The review tier a new run gets without --tier: quick, standard, deep or auto. Default standard. */
  tier?: TierChoice;
}

export interface LoadedConfig {
  path: string;
  exists: boolean;
  config: UserConfig;
  /** File permissions allow other users to read it while it holds a key. */
  looseKeyPermissions: boolean;
  warnings: string[];
}

const ROLES: ModelRole[] = ["reviewer", "compress", "verdict", "enhance_specialist", "enhance_orchestrator", "synthesis", "ideation", "agent_generation"];
const EFFORTS: Effort[] = ["low", "medium", "high", "xhigh", "max"];

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function validateRoleOverride(role: string, raw: unknown): RoleOverride {
  if (!isRecord(raw)) throw new ConfigError(`models.${role} must be an object`);
  const out: RoleOverride = {};
  for (const [k, v] of Object.entries(raw)) {
    switch (k) {
      case "model":
        if (typeof v !== "string" || !v.trim()) throw new ConfigError(`models.${role}.model must be a non-empty string`);
        out.model = v.trim();
        break;
      case "max_tokens":
        if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 128000) throw new ConfigError(`models.${role}.max_tokens must be an integer from 1 to 128000`);
        out.max_tokens = v;
        break;
      case "effort":
        if (v !== null && !EFFORTS.includes(v as Effort)) throw new ConfigError(`models.${role}.effort must be one of ${EFFORTS.join(", ")} or null`);
        out.effort = v as Effort | null;
        break;
      case "thinking":
        if (v !== "disabled" && v !== "adaptive") throw new ConfigError(`models.${role}.thinking must be "disabled" or "adaptive"`);
        out.thinking = v;
        break;
      case "fallbacks":
        if (v === null || v === "default") out.fallbacks = v;
        else if (Array.isArray(v) && v.every((m) => typeof m === "string" && m.trim())) out.fallbacks = v as string[];
        else throw new ConfigError(`models.${role}.fallbacks must be "default", a list of model ids, or null`);
        break;
      default:
        throw new ConfigError(`models.${role}.${k} is not a setting (allowed: model, max_tokens, effort, thinking, fallbacks)`);
    }
  }
  return out;
}

export function validateConfig(raw: unknown): UserConfig {
  if (!isRecord(raw)) throw new ConfigError("config.json must hold a JSON object");
  const out: UserConfig = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k === "$schema" || k === "//") continue;
    switch (k) {
      case "anthropic": {
        if (!isRecord(v)) throw new ConfigError("anthropic must be an object");
        const a: AnthropicSettings = {};
        for (const [ak, av] of Object.entries(v)) {
          if (ak !== "apiKeyCommand" && ak !== "apiKey" && ak !== "baseURL") throw new ConfigError(`anthropic.${ak} is not a setting (allowed: apiKeyCommand, apiKey, baseURL)`);
          if (typeof av !== "string" || !av.trim()) throw new ConfigError(`anthropic.${ak} must be a non-empty string`);
          a[ak] = av.trim();
        }
        if (a.baseURL && !/^https:\/\//i.test(a.baseURL) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(a.baseURL)) {
          throw new ConfigError("anthropic.baseURL must be https:// (or http://localhost for a local proxy)");
        }
        out.anthropic = a;
        break;
      }
      case "models": {
        if (!isRecord(v)) throw new ConfigError("models must be an object keyed by role");
        const models: Partial<Record<ModelRole, RoleOverride>> = {};
        for (const [role, ov] of Object.entries(v)) {
          if (!ROLES.includes(role as ModelRole)) throw new ConfigError(`models.${role} is not a role (roles: ${ROLES.join(", ")})`);
          models[role as ModelRole] = validateRoleOverride(role, ov);
        }
        out.models = models;
        break;
      }
      case "concurrency":
        if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 16) throw new ConfigError("concurrency must be an integer from 1 to 16");
        out.concurrency = v;
        break;
      case "projectAgents":
        if (typeof v !== "boolean") throw new ConfigError("projectAgents must be true or false");
        out.projectAgents = v;
        break;
      case "tier":
        if (!isTierChoice(v)) throw new ConfigError(`tier must be one of ${TIER_CHOICES.join(", ")}`);
        out.tier = v;
        break;
      default:
        throw new ConfigError(`${k} is not a setting (allowed: anthropic, models, concurrency, projectAgents, tier)`);
    }
  }
  return out;
}

/** Applies overrides on top of a base table, role by role. The base table is never mutated. */
export function mergeModelTable(
  base: Record<ModelRole, ModelRoleConfig>,
  ...layers: Array<Partial<Record<ModelRole, RoleOverride>> | undefined>
): Record<ModelRole, ModelRoleConfig> {
  const out = {} as Record<ModelRole, ModelRoleConfig>;
  for (const role of ROLES) {
    const entry = base[role];
    if (!entry) throw new ConfigError(`The model table has no entry for role ${role}`);
    let merged: ModelRoleConfig = { ...entry };
    for (const layer of layers) {
      const ov = layer?.[role];
      if (ov) merged = { ...merged, ...ov };
    }
    out[role] = merged;
  }
  return out;
}

export const CONFIG_TEMPLATE = `{
  "//": "agent-review user config. Keys: anthropic, models, concurrency, projectAgents, tier. See the README.",
  "anthropic": {
    "apiKeyCommand": "security find-generic-password -s anthropic-api-key -w"
  },
  "models": {
    "synthesis": { "effort": "medium" }
  },
  "concurrency": 4
}
`;
