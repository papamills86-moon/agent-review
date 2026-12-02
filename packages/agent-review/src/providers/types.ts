// The model seam. The core builds provider-neutral tasks; a ModelClient turns a
// task into one model call. The CLI uses a real client (your own key); as a
// skill, the harness's own model runs the task and there is no client at all.

/** The roles the board uses, matching the keys of MODEL_TABLE. */
export type ModelRole =
  | "reviewer"
  | "compress"
  | "verdict"
  | "enhance_specialist"
  | "enhance_orchestrator"
  | "synthesis"
  | "ideation"
  | "agent_generation";

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

/** One MODEL_TABLE entry: which model serves a role and how it is called. */
export interface ModelRoleConfig {
  provider: string;
  model: string;
  max_tokens: number;
  effort?: Effort | null;
  thinking: "disabled" | "adaptive";
  /** "default" lets the API pick a fallback model on a refusal; a list names them. */
  fallbacks?: "default" | string[] | null;
}

/** Token-tracking type, as the web app reports it. */
export type UsageType = "compress" | "agent" | "orch" | "generation" | "synthesis";

export interface ModelTask {
  /** Stable id within a run, e.g. "reviewer:security". Used for usage tracking and file names. */
  id: string;
  role: ModelRole;
  usageType: UsageType;
  system: string;
  user: string;
  /** JSON Schema for structured output. Providers that cannot enforce it ignore it; the parser is lenient either way. */
  jsonSchema?: Record<string, unknown>;
  /** Overrides the role's max_tokens. */
  maxTokens?: number;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface ModelResult {
  text: string;
  /** end_turn | max_tokens | refusal | stop_sequence | ... (provider-specific values are mapped to these where possible) */
  stopReason: string | null;
  refusal?: { category: string | null; explanation: string | null };
  usage: TokenUsage;
  /** The model that produced the answer. Differs from the requested one when a fallback served it. */
  model: string;
  fallbackUsed: boolean;
}

export interface ModelClient {
  readonly provider: string;
  complete(task: ModelTask, cfg: ModelRoleConfig, signal?: AbortSignal): Promise<ModelResult>;
}

/**
 * Why a call failed. Key-level kinds (auth, permission, billing) are fatal:
 * every later call with the same key fails the same way, so the run stops
 * with one clear message instead of turning into a board of placeholders.
 */
export type ProviderErrorKind =
  | "no_credentials"
  | "auth"
  | "permission"
  | "billing"
  | "rate_limit"
  | "overloaded"
  | "not_found"
  | "bad_request"
  | "too_large"
  | "timeout"
  | "network"
  | "aborted"
  | "unknown";

const FATAL_KINDS: ReadonlySet<ProviderErrorKind> = new Set([
  "no_credentials", "auth", "permission", "billing", "not_found", "aborted",
]);

/**
 * Failures that say nothing about the task: the next try may well work. A step
 * that keeps failing this way stops the run (resume tries it again) instead of
 * turning into a placeholder that a later resume would never redo.
 */
const TRANSIENT_KINDS: ReadonlySet<string> = new Set(["rate_limit", "overloaded", "timeout", "network", "unknown"]);

export function isTransientKind(kind: string): boolean {
  return TRANSIENT_KINDS.has(kind);
}

export class ProviderError extends Error {
  readonly kind: ProviderErrorKind;
  readonly status: number | null;
  readonly fatal: boolean;
  /**
   * Tokens billed before the failure, if the provider reported any (a stream
   * that was cut off or cancelled after it started). The output count is what
   * had been reported when it stopped, so it can be lower than the bill.
   */
  readonly usage: TokenUsage | null;

  constructor(kind: ProviderErrorKind, message: string, opts: { status?: number | null; usage?: TokenUsage | null } = {}) {
    super(message);
    this.name = "ProviderError";
    this.kind = kind;
    this.status = opts.status ?? null;
    this.fatal = FATAL_KINDS.has(kind);
    this.usage = opts.usage ?? null;
  }
}
