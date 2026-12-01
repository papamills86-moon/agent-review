// Anthropic adapter: one ModelTask -> one Messages API call through the
// official SDK. Applies a MODEL_TABLE entry exactly as the board defines it:
// thinking, effort, structured output and server-side refusal fallbacks.

import Anthropic from "@anthropic-ai/sdk";
import { redact } from "../core/redact.ts";
import {
  ProviderError,
  type ModelClient,
  type ModelResult,
  type ModelRoleConfig,
  type ModelTask,
  type ProviderErrorKind,
  type TokenUsage,
} from "./types.ts";

export const FALLBACK_BETA = "server-side-fallback-2026-07-01";

export interface AnthropicCredential {
  /** An explicit key (from config or a key command). When absent the SDK resolves its own chain: ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, then an `ant auth login` profile. */
  apiKey?: string;
  /** Only from the user's own config or environment, never from a project folder. */
  baseURL?: string;
}

// Minimal structural types for what we read off a response, so the adapter
// does not depend on beta type names that move between SDK releases.
interface ContentBlockLike { type: string; text?: string }
interface IterationLike { type?: string; input_tokens?: number; output_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number }
interface MessageLike {
  model: string;
  content: ContentBlockLike[];
  stop_reason: string | null;
  stop_details?: { type?: string; category?: string | null; explanation?: string | null } | null;
  usage?: (IterationLike & { iterations?: IterationLike[] | null }) | null;
}

function inputOf(u: IterationLike): number {
  return (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
}

/** With server-side fallbacks, top-level usage covers only the attempt that answered; iterations lists every billed attempt. */
export function readUsage(msg: MessageLike): TokenUsage {
  const iterations = msg.usage?.iterations;
  if (Array.isArray(iterations) && iterations.length > 0) {
    const inputTokens = iterations.reduce((s, i) => s + inputOf(i), 0);
    const outputTokens = iterations.reduce((s, i) => s + (i.output_tokens ?? 0), 0);
    if (inputTokens + outputTokens > 0) return { inputTokens, outputTokens };
  }
  return { inputTokens: msg.usage ? inputOf(msg.usage) : 0, outputTokens: msg.usage?.output_tokens ?? 0 };
}

/** Text blocks only, by type: thinking and fallback blocks can come first. */
export function readText(msg: MessageLike): string {
  return msg.content.filter((b) => b.type === "text" && typeof b.text === "string").map((b) => b.text).join("");
}

export function buildParams(task: ModelTask, cfg: ModelRoleConfig, withSchema: boolean): { params: Record<string, unknown>; betas: string[] } {
  const betas: string[] = [];
  const params: Record<string, unknown> = {
    model: cfg.model,
    max_tokens: task.maxTokens ?? cfg.max_tokens,
    system: task.system,
    messages: [{ role: "user", content: task.user }],
  };
  // "adaptive" leaves the model's default (adaptive on every current model), as
  // the shared anthropicParams() does; sending it explicitly would 400 on older models.
  if (cfg.thinking === "disabled") params.thinking = { type: "disabled" };
  const outputConfig: Record<string, unknown> = {};
  if (cfg.effort) outputConfig.effort = cfg.effort;
  if (withSchema && task.jsonSchema) outputConfig.format = { type: "json_schema", schema: task.jsonSchema };
  if (Object.keys(outputConfig).length > 0) params.output_config = outputConfig;
  if (cfg.fallbacks === "default") {
    params.fallbacks = "default";
    betas.push(FALLBACK_BETA);
  } else if (Array.isArray(cfg.fallbacks) && cfg.fallbacks.length > 0) {
    params.fallbacks = cfg.fallbacks.map((model) => ({ model }));
    betas.push(FALLBACK_BETA);
  }
  if (betas.length > 0) params.betas = betas;
  return { params, betas };
}

function errorMessage(err: unknown): string {
  if (err instanceof Anthropic.APIError) {
    const body = err.error as { error?: { message?: string } } | undefined;
    return body?.error?.message ?? err.message;
  }
  return err instanceof Error ? err.message : String(err);
}

const BILLING_RE = /credit balance|spend limit|usage limit|billing|purchase credits|quota/i;
const SCHEMA_REJECTED_RE = /grammar|schema|output_config|json_schema/i;

/** The error type inside an API error body, e.g. "overloaded_error" for an error event sent mid-stream. */
function errorType(err: unknown): string | null {
  if (!(err instanceof Anthropic.APIError)) return null;
  const body = err.error as { error?: { type?: unknown }; type?: unknown } | undefined;
  const t = body?.error?.type ?? body?.type;
  return typeof t === "string" ? t : null;
}

export function classify(err: unknown, model: string, usage: TokenUsage | null = null): ProviderError {
  const raw = redact(errorMessage(err));
  const kindOf = (kind: ProviderErrorKind, message: string, status: number | null = null) =>
    new ProviderError(kind, message, { status, usage });

  if (err instanceof Anthropic.APIUserAbortError) return kindOf("aborted", "Stopped.");
  if (err instanceof Anthropic.APIConnectionTimeoutError) return kindOf("timeout", `The call to ${model} timed out. Try again; if it keeps happening, lower the effort for this role.`);
  if (err instanceof Anthropic.APIConnectionError) return kindOf("network", `Could not reach the Anthropic API (${raw}). Check your connection or proxy.`);
  if (err instanceof Anthropic.AuthenticationError) {
    return kindOf("auth", "Anthropic rejected your credentials (401). The key is wrong, revoked or from another account. Check ANTHROPIC_API_KEY or your agent-review config, then run `agent-review-board doctor`.", 401);
  }
  if (err instanceof Anthropic.PaymentRequiredError) {
    return kindOf("billing", `Your Anthropic account cannot pay for this call (402): ${raw}. Add credit or raise the spend limit in the Anthropic Console.`, 402);
  }
  if (err instanceof Anthropic.PermissionDeniedError) {
    return kindOf("permission", `This key may not use ${model} (403): ${raw}. Pick a model your workspace allows in your agent-review config.`, 403);
  }
  if (err instanceof Anthropic.NotFoundError) {
    return kindOf("not_found", `Model ${model} was not found (404). It may be retired or misspelled; set a current model in your agent-review config.`, 404);
  }
  if (err instanceof Anthropic.RateLimitError) {
    if (BILLING_RE.test(raw)) return kindOf("billing", `Your Anthropic account hit a usage limit (429): ${raw}`, 429);
    return kindOf("rate_limit", `Rate limited by Anthropic (429) after retries: ${raw}. Lower --concurrency or wait a minute.`, 429);
  }
  if (err instanceof Anthropic.ContentTooLargeError) return kindOf("too_large", `The request was too large for ${model} (413).`, 413);
  if (err instanceof Anthropic.BadRequestError) {
    if (BILLING_RE.test(raw)) return kindOf("billing", `Your Anthropic account is out of credit or over its spend limit: ${raw}`, 400);
    return kindOf("bad_request", `Anthropic rejected the request for ${model} (400): ${raw}`, 400);
  }
  if (err instanceof Anthropic.APIError) {
    const status = typeof err.status === "number" ? err.status : null;
    // An error event inside a stream has no HTTP status; its body names the type.
    const type = errorType(err);
    if (status === 529 || (status !== null && status >= 500) || type === "overloaded_error" || type === "api_error") {
      return kindOf("overloaded", `Anthropic is overloaded or failing (${status ?? type}). Try again shortly.`, status);
    }
    if (type === "rate_limit_error") return kindOf("rate_limit", `Rate limited by Anthropic during the response: ${raw}. Lower --concurrency or wait a minute.`, status);
    return kindOf("unknown", `Anthropic error${status !== null ? ` ${status}` : ""}: ${raw}`, status);
  }
  if (/Could not resolve authentication method/i.test(raw)) {
    return kindOf("no_credentials", "No Anthropic credentials found. Set ANTHROPIC_API_KEY, run `ant auth login`, or add apiKeyCommand to your agent-review config. Run `agent-review-board doctor` to see what is picked up.");
  }
  return kindOf("unknown", raw);
}

/**
 * Usage of a stream that failed or was cancelled after the response started:
 * the snapshot holds the input tokens from message_start and the output count
 * from the last message_delta. Null when nothing was reported (no tokens billed
 * that we can see, e.g. a 4xx before the stream opened).
 */
export function partialUsage(stream: { readonly currentMessage: unknown } | null): TokenUsage | null {
  let snapshot: MessageLike | undefined;
  try {
    snapshot = stream?.currentMessage as MessageLike | undefined;
  } catch {
    return null;
  }
  if (!snapshot?.usage) return null;
  const u = readUsage(snapshot);
  return u.inputTokens + u.outputTokens > 0 ? u : null;
}

export class AnthropicClient implements ModelClient {
  readonly provider = "anthropic";
  private readonly client: Anthropic;

  constructor(cred: AnthropicCredential = {}, opts: { maxRetries?: number; timeoutMs?: number } = {}) {
    this.client = new Anthropic({
      ...(cred.apiKey ? { apiKey: cred.apiKey } : {}),
      ...(cred.baseURL ? { baseURL: cred.baseURL } : {}),
      maxRetries: opts.maxRetries ?? 3,
      ...(opts.timeoutMs ? { timeout: opts.timeoutMs } : {}),
    });
  }

  async complete(task: ModelTask, cfg: ModelRoleConfig, signal?: AbortSignal): Promise<ModelResult> {
    if (cfg.provider !== "anthropic") {
      throw new ProviderError("bad_request", `Role ${task.role} is configured for provider "${cfg.provider}", which this build cannot call yet. Only "anthropic" is supported.`);
    }
    // The stream in flight, so a failure can still report what it was billed.
    let current: { readonly currentMessage: unknown } | null = null;
    const send = async (withSchema: boolean): Promise<MessageLike> => {
      const { params } = buildParams(task, cfg, withSchema);
      // Streaming keeps long calls (synthesis at higher effort) clear of HTTP timeouts.
      const stream = this.client.beta.messages.stream(params as never, signal ? { signal } : undefined);
      current = stream;
      return (await stream.finalMessage()) as unknown as MessageLike;
    };

    let msg: MessageLike;
    try {
      try {
        msg = await send(true);
      } catch (err) {
        // A schema the API will not compile must not sink the call: the parser is lenient.
        if (task.jsonSchema && err instanceof Anthropic.BadRequestError && SCHEMA_REJECTED_RE.test(errorMessage(err))) {
          msg = await send(false);
        } else {
          throw err;
        }
      }
    } catch (err) {
      throw classify(err, cfg.model, partialUsage(current));
    }

    const fallbackUsed = (msg.usage?.iterations ?? []).some((i) => i.type === "fallback_message");
    const result: ModelResult = {
      text: readText(msg),
      stopReason: msg.stop_reason,
      usage: readUsage(msg),
      model: msg.model,
      fallbackUsed,
    };
    if (msg.stop_reason === "refusal") {
      result.refusal = { category: msg.stop_details?.category ?? null, explanation: msg.stop_details?.explanation ?? null };
    }
    return result;
  }

  /** Free credential check: lists one model. Proves the key is accepted, not that the account has credit. */
  async checkCredentials(signal?: AbortSignal): Promise<{ ok: true; model: string | null } | { ok: false; error: ProviderError }> {
    try {
      const page = await this.client.models.list({ limit: 1 }, signal ? { signal } : undefined);
      return { ok: true, model: page.data[0]?.id ?? null };
    } catch (err) {
      return { ok: false, error: classify(err, "models.list") };
    }
  }
}
