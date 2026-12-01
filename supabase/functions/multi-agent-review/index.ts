import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.99.2";
import { anthropicHeaders, anthropicParams, COMPRESS_THRESHOLD_CHARS, MODEL_TABLE, type ModelEntry } from "../_shared/models.ts";
import { parseModelJson } from "../_shared/parse.ts";
import {
  buildVerdictInput,
  COMPRESS_SYSTEM,
  failedReview,
  recoverReview,
  refusedReview,
  REVIEW_SCHEMA,
  REVIEWER_BY_ID,
  REVIEWER_PREAMBLE,
  reviewerUserContent,
  settleVerdict,
  VERDICT_SYSTEM,
} from "../_shared/reviewers.ts";
import { MAX_REVIEWERS } from "../_shared/selection.ts";

// ─── Supabase Admin (module-scope — reused across warm isolate invocations) ──
// Prefer the new secret key (SUPABASE_SECRET_KEYS, a JSON object keyed by key
// name; new projects only have these). The legacy SUPABASE_SERVICE_ROLE_KEY is
// read for older projects, where Supabase is retiring it.
function serverKey(): string {
  try {
    const keys = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}") as Record<string, unknown>;
    const key = keys.default ?? Object.values(keys)[0];
    if (typeof key === "string" && key) return key;
  } catch { /* fall back to the legacy key */ }
  const legacy = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (legacy) return legacy;
  throw new Error("No Supabase server key: SUPABASE_SECRET_KEYS has no key and SUPABASE_SERVICE_ROLE_KEY is unset");
}

const supabaseAdmin = createClient(
  Deno.env.get("SUPABASE_URL")!,
  serverKey(),
  { auth: { autoRefreshToken: false, persistSession: false } },
);

async function resolveIdentity(req: Request): Promise<string | null> {
  try {
    const authHeader = req.headers.get("Authorization") ?? "";
    if (!authHeader.startsWith("Bearer ")) return null;
    const token = authHeader.slice(7);
    const { data: { user }, error } = await supabaseAdmin.auth.getUser(token);
    if (error || !user?.email) return null;
    return user.email.toLowerCase();
  } catch {
    return null;
  }
}

// ─── CORS ────────────────────────────────────────────────────────────────────
const corsHeaders = {
  "Access-Control-Allow-Origin": Deno.env.get("ALLOWED_ORIGIN") ?? "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-agent-secret",
};

// ─── Structured Logging ─────────────────────────────────────────────────
function genRequestId(): string {
  return "agt_" + Math.random().toString(16).slice(2, 8);
}

function createLogger(requestId: string, sourceApp: string, fnName: string) {
  return function log(phase: string, extra: Record<string, unknown> = {}) {
    console.log(JSON.stringify({
      ts: new Date().toISOString(),
      request_id: requestId,
      source_app: sourceApp,
      fn: fnName,
      phase,
      ...extra,
    }));
  };
}

// ─── Rate Limiting ───────────────────────────────────────────────────────
const MAX_REQUESTS_PER_HOUR = 10;
const requestCounts = new Map<string, { count: number; resetAt: number }>();

// ─── Models and prompts ──────────────────────────────────────────────────────
// Model ids, caps, effort and thinking come from ../_shared/models.ts; the
// reviewer prompts, the verdict prompt and the reply parsing from the other
// _shared modules, which the CLI uses too.
const TOKENS_ORCH_GAP = 5000;       // verdict + recommended_professions

// Gap analysis asks the verdict model for new professions to add to the pool.
// Off until generated agents can actually be saved (the web app never saves
// them today), so the board does not pay for suggestions that go nowhere.
const GAP_ANALYSIS_ENABLED = false;

/** A refusal is billed, so the error carries the usage for the error response. */
class RefusalError extends Error {
  inputTokens: number;
  outputTokens: number;
  constructor(message: string, inputTokens: number, outputTokens: number) {
    super(message);
    this.inputTokens = inputTokens;
    this.outputTokens = outputTokens;
  }
}

// ─── Anthropic Response Helpers ──────────────────────────────────────────────
type AnthropicUsage = {
  input_tokens?: number;
  output_tokens?: number;
  iterations?: Array<{ input_tokens?: number; output_tokens?: number }>;
};
type AnthropicMessage = {
  content?: Array<{ type?: string; text?: string }>;
  stop_reason?: string;
  stop_details?: { category?: string | null } | null;
  usage?: AnthropicUsage;
};

// Join every text block. Models with thinking can return thinking blocks
// (empty text under the default display) before the text, so content[0] is
// not reliably the answer.
function extractText(data: AnthropicMessage): string {
  return (data.content ?? [])
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("");
}

// With server-side fallbacks, top-level usage covers only the attempt that
// produced the message; usage.iterations lists every billed attempt.
function readUsage(data: AnthropicMessage): { inputTokens: number; outputTokens: number } {
  const iterations = data.usage?.iterations;
  if (Array.isArray(iterations) && iterations.length > 0) {
    const inputTokens = iterations.reduce((s, i) => s + (i.input_tokens ?? 0), 0);
    const outputTokens = iterations.reduce((s, i) => s + (i.output_tokens ?? 0), 0);
    if (inputTokens + outputTokens > 0) return { inputTokens, outputTokens };
  }
  return {
    inputTokens: data.usage?.input_tokens ?? 0,
    outputTokens: data.usage?.output_tokens ?? 0,
  };
}

// ─── Anthropic API Helper ────────────────────────────────────────────────────
interface ModelReply {
  text: string;
  stopReason: string;
  refusalCategory: string;
  inputTokens: number;
  outputTokens: number;
}

/**
 * One Messages call for a model-table entry. With `schema`, the reply is
 * constrained to it; a 400 that names the grammar or schema retries once
 * without it, so a rejected schema never sinks the board.
 */
async function callModel(
  entry: ModelEntry,
  system: string,
  userContent: string,
  opts: { maxTokens?: number; schema?: Record<string, unknown> } = {},
): Promise<ModelReply> {
  const apiKey = Deno.env.get("ANTHROPIC_API_KEY");
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY not set");

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "x-api-key": apiKey,
    "anthropic-version": "2023-06-01",
    ...anthropicHeaders(entry),
  };

  const send = (schema?: Record<string, unknown>) => {
    const params = anthropicParams(entry, { max_tokens: opts.maxTokens });
    const outputConfig = {
      ...(params.output_config as Record<string, unknown>),
      ...(schema ? { format: { type: "json_schema", schema } } : {}),
    };
    return fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers,
      body: JSON.stringify({
        ...params,
        output_config: outputConfig,
        system,
        messages: [{ role: "user", content: userContent }],
      }),
    });
  };

  let res = await send(opts.schema);
  if (!res.ok && res.status === 400 && opts.schema) {
    const errText = await res.text();
    if (!/grammar|schema/i.test(errText)) throw new Error(`Anthropic API ${res.status}: ${errText}`);
    console.log(JSON.stringify({ event: "agent_schema_rejected", model: entry.model, detail: errText.slice(0, 300) }));
    res = await send();
  }

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Anthropic API ${res.status}: ${errText}`);
  }

  const data = (await res.json()) as AnthropicMessage;
  const { inputTokens, outputTokens } = readUsage(data);
  return {
    text: extractText(data),
    stopReason: data.stop_reason ?? "unknown",
    refusalCategory: data.stop_details?.category ?? "",
    inputTokens,
    outputTokens,
  };
}

// ─── Input Compression ──────────────────────────────────────────────────────
/**
 * Summarize a long request once for all reviewers. A refused, cut-off or
 * failed summary is not used: reviewers then read the full request, which
 * MAX_INPUT_CHARS keeps to about 30K tokens, so that costs a little more but
 * loses nothing.
 */
async function compressInput(
  input: string,
): Promise<{ compressed: string; inputTokens: number; outputTokens: number; stopReason: string }> {
  let reply: ModelReply;
  try {
    reply = await callModel(MODEL_TABLE.compress, COMPRESS_SYSTEM, input);
  } catch (err) {
    // An API error is not billed; fall back rather than fail the whole review.
    return { compressed: input, inputTokens: 0, outputTokens: 0, stopReason: `error: ${err instanceof Error ? err.message.slice(0, 200) : String(err)}` };
  }
  const usable = reply.stopReason !== "refusal" && reply.stopReason !== "max_tokens" && reply.text.trim() !== "";
  return {
    compressed: usable ? reply.text : input,
    inputTokens: reply.inputTokens,
    outputTokens: reply.outputTokens,
    stopReason: reply.stopReason,
  };
}

/**
 * Longest request accepted. It matches what prompt-synthesize accepts, so a
 * review cannot succeed only for its coding prompt to be refused, and it keeps
 * every call below the long-context price tier.
 */
const MAX_INPUT_CHARS = 100_000;
/** Longest custom-agent system prompt used (custom agents come from the shared pool). */
const MAX_CUSTOM_PROMPT_CHARS = 4_000;
const BUILTIN_NAMES = new Set([...REVIEWER_BY_ID.values()].map((r) => r.name.toLowerCase()));

/** A custom agent's display name: one line, short, and never a built-in reviewer's name. */
function customName(name: unknown, id: string): string {
  const clean = (typeof name === "string" ? name : "").replace(/\s+/g, " ").trim().slice(0, 60) || id;
  return BUILTIN_NAMES.has(clean.toLowerCase()) ? `${clean} (custom)` : clean;
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === "string");
}

// ─── Main Handler ────────────────────────────────────────────────────────────
Deno.serve(async (req) => {
  // Handle CORS preflight
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  // Verify shared secret
  const secret = req.headers.get("x-agent-secret");
  if (secret !== Deno.env.get("EDGE_FUNCTION_SECRET")) {
    return new Response(JSON.stringify({ error: "Forbidden" }), {
      status: 403,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  // Declared outside the try so error responses can still report spent tokens.
  const tokenUsage: Array<{
    type: string;
    id?: string;
    inputTokens: number;
    outputTokens: number;
  }> = [];

  try {
    const tRequest = performance.now();
    const requestId = genRequestId();

    // Resolve JWT identity — required, no fallback
    const resolvedEmail = await resolveIdentity(req);
    if (!resolvedEmail) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Parse request body
    const {
      input,
      agents,
      original_input: originalInput,
      source_app: sourceApp = "unknown",
      custom_agents: customAgents = [],
      coverage_insufficient = false,
    } = (await req.json()) as {
      input: string;
      agents: string[];
      original_input?: string;
      source_app?: string;
      custom_agents?: Array<{ id: string; name: string; system_prompt: string }>;
      coverage_insufficient?: boolean;
    };

    const log = createLogger(requestId, sourceApp, "multi-agent-review");
    log("request_in", { email: resolvedEmail, auth_mode: "jwt", agent_count: Array.isArray(agents) ? agents.length : 0 });

    // Rate limit check (keyed to resolvedEmail — verified identity)
    const now = Date.now();
    const entry = requestCounts.get(resolvedEmail);

    if (entry && now < entry.resetAt) {
      if (entry.count >= MAX_REQUESTS_PER_HOUR) {
        return new Response(
          JSON.stringify({ error: "Rate limit exceeded. Try again later." }),
          { status: 429, headers: { ...corsHeaders, "Content-Type": "application/json" } },
        );
      }
      entry.count++;
    } else {
      requestCounts.set(resolvedEmail, { count: 1, resetAt: now + 60 * 60 * 1000 });
    }

    if (!input || typeof input !== "string" || !isStringArray(agents) || agents.length === 0) {
      return new Response(
        JSON.stringify({ error: "Request must include 'input' (string) and 'agents' (string[])" }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }
    if (input.length > MAX_INPUT_CHARS) {
      return new Response(
        JSON.stringify({ error: `The request is too long (max ${MAX_INPUT_CHARS} characters)` }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }

    // Accept built-in or custom agent ids, each once, at most MAX_REVIEWERS.
    const customAgentMap = new Map(
      (Array.isArray(customAgents) ? customAgents : [])
        .filter((a) => a && typeof a.id === "string" && typeof a.system_prompt === "string" && !REVIEWER_BY_ID.has(a.id))
        .map((a) => [a.id, a]),
    );
    const requestedIds = [...new Set(agents)].filter((id) => REVIEWER_BY_ID.has(id) || customAgentMap.has(id));
    const validAgentIds = requestedIds.slice(0, MAX_REVIEWERS);
    if (!validAgentIds.length) {
      return new Response(
        JSON.stringify({ error: `No valid agent IDs. Available: ${[...REVIEWER_BY_ID.keys()].join(", ")}` }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }
    if (requestedIds.length > validAgentIds.length) {
      log("agents_capped", { requested: requestedIds.length, kept: validAgentIds.length });
    }

    // Step 1 — Compress input if long
    let reviewInput = input;
    if (input.length > COMPRESS_THRESHOLD_CHARS) {
      const tCompress = performance.now();
      log("compress", { status: "start", input_length: input.length });
      const { compressed, inputTokens, outputTokens, stopReason } = await compressInput(input);
      reviewInput = compressed;
      if (!stopReason.startsWith("error")) tokenUsage.push({ type: "compress", inputTokens, outputTokens });
      log("compress", {
        status: compressed === input ? "unused" : "ok",
        stop_reason: stopReason,
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        duration_ms: Math.round(performance.now() - tCompress),
      });
    }
    const original = typeof originalInput === "string" ? originalInput : undefined;

    // Step 2 — Parallel reviewer calls. One failing reviewer gets a
    // placeholder instead of failing the board; if all fail, the request fails.
    let firstError: unknown = null;
    const agentPromises = validAgentIds.map(async (id) => {
      const tAgent = performance.now();
      const builtin = REVIEWER_BY_ID.get(id);
      const custom = builtin ? undefined : customAgentMap.get(id)!;
      const systemPrompt = builtin?.system_prompt ?? custom!.system_prompt.slice(0, MAX_CUSTOM_PROMPT_CHARS);
      const agentName = builtin?.name ?? customName(custom?.name, id);
      try {
        const reply = await callModel(
          MODEL_TABLE.reviewer,
          REVIEWER_PREAMBLE + systemPrompt,
          reviewerUserContent(id, reviewInput, original),
          { schema: REVIEW_SCHEMA as unknown as Record<string, unknown> },
        );
        const parsed = parseModelJson(reply.text, reply.stopReason, { recover: recoverReview, refused: refusedReview });
        tokenUsage.push({ type: "agent", id, inputTokens: reply.inputTokens, outputTokens: reply.outputTokens });
        log("agent", {
          agent_id: id,
          status: "ok",
          stop_reason: reply.stopReason,
          ...(reply.refusalCategory ? { refusal_category: reply.refusalCategory } : {}),
          input_tokens: reply.inputTokens,
          output_tokens: reply.outputTokens,
          duration_ms: Math.round(performance.now() - tAgent),
        });
        return { id, name: agentName, custom: !builtin, result: parsed, ok: true };
      } catch (err) {
        firstError ??= err;
        log("agent", {
          agent_id: id,
          status: "error",
          message: err instanceof Error ? err.message.slice(0, 300) : String(err),
          duration_ms: Math.round(performance.now() - tAgent),
        });
        return { id, name: agentName, custom: !builtin, result: failedReview(), ok: false };
      }
    });

    const allResults = await Promise.all(agentPromises);
    if (allResults.every((r) => !r.ok)) throw firstError ?? new Error("Every reviewer failed");
    // A verdict needs at least one real review. When every reviewer declined
    // (Haiku 5.5's safety classifiers tend to trip on all of them at once),
    // stop here instead of paying for a verdict nobody informed.
    if (allResults.every((r) => !r.ok || r.result._refused === true)) {
      throw new Error("Every reviewer declined or failed, so there is nothing to base a verdict on. Rephrase the idea or try again.");
    }

    const agentResults: Record<string, Record<string, unknown>> = {};
    for (const { id, result } of allResults) {
      agentResults[id] = result;
    }

    // Step 3 — Verdict
    const orchInput = buildVerdictInput(reviewInput, allResults);
    let orchSystem = VERDICT_SYSTEM;
    let orchMaxTokens = MODEL_TABLE.verdict.max_tokens;
    if (GAP_ANALYSIS_ENABLED && coverage_insufficient) {
      orchSystem += `\n\nPOOL GAP ANALYSIS: The review board had insufficient expert coverage for this topic (fewer than 4 specialists with >70% relevance). In addition to your verdict, recommend 3-5 new professional roles NOT already in the current pool that would provide better coverage for this specific review. For each, include: title, rationale (why this role is needed for this review), and suggested_expertise_tags (3-5 tags). Return these in a "recommended_professions" array in your JSON response.`;
      orchMaxTokens = TOKENS_ORCH_GAP;
    }

    const tOrch = performance.now();
    const verdictReply = await callModel(MODEL_TABLE.verdict, orchSystem, orchInput, { maxTokens: orchMaxTokens });
    if (verdictReply.stopReason === "refusal") {
      throw new RefusalError(
        `Anthropic refusal (${verdictReply.refusalCategory || "uncategorized"}) for model ${MODEL_TABLE.verdict.model}`,
        verdictReply.inputTokens,
        verdictReply.outputTokens,
      );
    }
    // The call is paid for whatever happens to its text, so it is counted
    // before the text is parsed: a failure below still reports these tokens.
    tokenUsage.push({ type: "orch", inputTokens: verdictReply.inputTokens, outputTokens: verdictReply.outputTokens });
    // A verdict that was cut off or had to be repaired is never reported as an
    // approval ("approve_with_conditions" may have lost its conditions). What
    // it still holds back is kept: a reject, a defer, conditions, or an
    // explicit "do not proceed". Otherwise it becomes a placeholder with no
    // verdict, the web app shows "Verdict unavailable" and synthesis runs
    // without one.
    const orchestratorResult = settleVerdict(
      parseModelJson(verdictReply.text, verdictReply.stopReason, { recover: recoverReview }),
    );
    log("orchestrator", {
      status: "ok",
      stop_reason: verdictReply.stopReason,
      input_tokens: verdictReply.inputTokens,
      output_tokens: verdictReply.outputTokens,
      duration_ms: Math.round(performance.now() - tOrch),
    });

    // Log final metrics
    const totalTokens = tokenUsage.reduce(
      (s, t) => s + t.inputTokens + t.outputTokens, 0
    );
    log("request_out", {
      status: "ok",
      total_tokens: totalTokens,
      total_duration_ms: Math.round(performance.now() - tRequest),
    });

    // Return combined payload
    return new Response(
      JSON.stringify({ agentResults, orchestratorResult, tokenUsage }),
      { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json", "x-auth-mode": "jwt" } },
    );
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    if (err instanceof RefusalError) {
      tokenUsage.push({ type: "orch", inputTokens: err.inputTokens, outputTokens: err.outputTokens });
    }
    // Best-effort structured error log — log/requestId may not exist if parse failed
    try {
      console.log(JSON.stringify({
        ts: new Date().toISOString(),
        fn: "multi-agent-review",
        phase: "error",
        status: "error",
        message: errMsg,
        token_usage: tokenUsage,
      }));
    } catch { /* logging must never throw */ }
    const message = err instanceof Error ? err.message : "Internal server error";
    return new Response(
      JSON.stringify({ error: message, tokenUsage }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } },
    );
  }
});
