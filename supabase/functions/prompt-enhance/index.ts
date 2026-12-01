import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.99.2";
import {
  buildEnhanceOrchestratorInput,
  enhanceOrchestratorBudget,
  enhanceOrchestratorSystem,
  applySecurityGate,
  mergeUnresolvedAssumptions,
  normalizeSpecialists,
  SPECIALIST_IDS,
  SPECIALIST_PROMPTS,
  type SpecialistId,
  specialistInput,
  specialistUserContent,
} from "../_shared/enhance.ts";
import { anthropicHeaders, anthropicParams, COMPRESS_THRESHOLD_CHARS, MODEL_TABLE, type ModelEntry } from "../_shared/models.ts";
import { parseModelJson, parseObject } from "../_shared/parse.ts";
import { COMPRESS_SYSTEM } from "../_shared/reviewers.ts";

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
const MAX_REQUESTS_PER_HOUR = 20;
const requestCounts = new Map<string, { count: number; resetAt: number }>();

// ─── Models and prompts ──────────────────────────────────────────────────────
/** Longest input accepted: the same ceiling as multi-agent-review and prompt-synthesize. */
const MAX_INPUT_CHARS = 100_000;

// Model ids, caps, effort and thinking come from ../_shared/models.ts; the
// specialist and orchestrator prompts from ../_shared/enhance.ts, which the
// CLI uses too. The input is treated as an idea, not as an LLM prompt.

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

async function callModel(
  entry: ModelEntry,
  system: string,
  userContent: string,
  maxTokens?: number,
): Promise<ModelReply> {
  const apiKey = Deno.env.get("ANTHROPIC_API_KEY");
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY not set");

  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      ...anthropicHeaders(entry),
    },
    body: JSON.stringify({
      ...anthropicParams(entry, { max_tokens: maxTokens }),
      system,
      messages: [{ role: "user", content: userContent }],
    }),
  });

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

    // Parse request body — single req.json() call for all fields
    const {
      input,
      source_app: sourceApp = "unknown",
      stage,
      clarifications,
    } = (await req.json()) as {
      input: string;
      source_app?: string;
      stage?: "initial" | "further";
      clarifications?: { question: string; answer: string }[];
    };

    const log = createLogger(requestId, sourceApp, "prompt-enhance");
    log("request_in", { email: resolvedEmail, auth_mode: "jwt", input_length: input?.length ?? 0, stage: stage ?? "legacy" });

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

    if (!input || typeof input !== "string") {
      return new Response(
        JSON.stringify({ error: "Request must include 'input' (string)" }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }
    // Same ceiling as multi-agent-review and prompt-synthesize.
    if (input.length > MAX_INPUT_CHARS) {
      return new Response(
        JSON.stringify({ error: `The request is too long (max ${MAX_INPUT_CHARS} characters)` }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }

    // Requests without a stage (older clients) run the same pipeline without
    // the first-pass follow-up instruction.

    // Step 1 — Compress input if long. A refused, cut-off or failed summary
    // is not used; the specialists then read the full input.
    let enhanceInput = input;
    if (input.length > COMPRESS_THRESHOLD_CHARS) {
      const tCompress = performance.now();
      log("compress", { status: "start", input_length: input.length });
      try {
        const reply = await callModel(MODEL_TABLE.compress, COMPRESS_SYSTEM, input);
        const usable = reply.stopReason !== "refusal" && reply.stopReason !== "max_tokens" && reply.text.trim() !== "";
        if (usable) enhanceInput = reply.text;
        tokenUsage.push({ type: "compress", inputTokens: reply.inputTokens, outputTokens: reply.outputTokens });
        log("compress", {
          status: usable ? "ok" : "unused",
          stop_reason: reply.stopReason,
          input_tokens: reply.inputTokens,
          output_tokens: reply.outputTokens,
          duration_ms: Math.round(performance.now() - tCompress),
        });
      } catch (err) {
        // An API error is not billed; fall back rather than fail the enhancement.
        log("compress", {
          status: "error",
          message: err instanceof Error ? err.message.slice(0, 300) : String(err),
          duration_ms: Math.round(performance.now() - tCompress),
        });
      }
    }

    // Step 2 — Parallel specialist calls. A declined, cut-off or failed
    // specialist is flagged (_refused / _truncated / _failed) so the
    // orchestrator can tell it apart from "nothing found".
    let firstError: unknown = null;
    const agentPromises = SPECIALIST_IDS.map(async (id) => {
      const tAgent = performance.now();
      try {
        const reply = await callModel(MODEL_TABLE.enhance_specialist, SPECIALIST_PROMPTS[id], specialistUserContent(specialistInput(id, input, enhanceInput)));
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
        return { id, result: parseModelJson(reply.text, reply.stopReason), ok: true };
      } catch (err) {
        firstError ??= err;
        log("agent", {
          agent_id: id,
          status: "error",
          message: err instanceof Error ? err.message.slice(0, 300) : String(err),
          duration_ms: Math.round(performance.now() - tAgent),
        });
        return { id, result: { _failed: true } as Record<string, unknown>, ok: false };
      }
    });

    const allResults = await Promise.all(agentPromises);
    if (allResults.every((r) => !r.ok)) throw firstError ?? new Error("Every enhancement specialist failed");

    // Step 3 — Normalize specialist outputs (a missing safety screen counts as caution)
    const specialists = normalizeSpecialists(
      Object.fromEntries(allResults.map(({ id, result }) => [id, result])) as Partial<Record<SpecialistId, Record<string, unknown>>>,
    );

    // Step 4 — Orchestrator
    const orchInput = buildEnhanceOrchestratorInput({
      input,
      specialists,
      clarifications: stage === "further" && Array.isArray(clarifications) ? clarifications : [],
    });

    const tOrch = performance.now();
    const orch = await callModel(
      MODEL_TABLE.enhance_orchestrator,
      enhanceOrchestratorSystem(stage),
      orchInput,
      enhanceOrchestratorBudget(input.length),
    );
    if (orch.stopReason === "refusal") {
      throw new RefusalError(
        `Anthropic refusal (${orch.refusalCategory || "uncategorized"}) for model ${MODEL_TABLE.enhance_orchestrator.model}`,
        orch.inputTokens,
        orch.outputTokens,
      );
    }
    tokenUsage.push({ type: "orchestrator", inputTokens: orch.inputTokens, outputTokens: orch.outputTokens });

    const parsed = parseObject(orch.text);
    if (!parsed) {
      log("orchestrator", {
        status: "invalid_json",
        stop_reason: orch.stopReason,
        input_tokens: orch.inputTokens,
        output_tokens: orch.outputTokens,
      });
      return new Response(
        JSON.stringify({ error: "Orchestrator produced invalid JSON", tokenUsage }),
        { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }
    // The security gate is enforced here, not left to the orchestrator's word.
    const gated = applySecurityGate(parsed, specialists);
    const enhancementResult: Record<string, unknown> = {
      ...gated,
      unresolved_assumptions: mergeUnresolvedAssumptions(gated, specialists),
    };

    log("orchestrator", {
      status: "ok",
      stop_reason: orch.stopReason,
      input_tokens: orch.inputTokens,
      output_tokens: orch.outputTokens,
      duration_ms: Math.round(performance.now() - tOrch),
    });

    const totalTokens = tokenUsage.reduce(
      (s, t) => s + t.inputTokens + t.outputTokens, 0
    );
    log("request_out", {
      status: "ok",
      total_tokens: totalTokens,
      total_duration_ms: Math.round(performance.now() - tRequest),
    });

    return new Response(
      JSON.stringify({ enhancementResult, tokenUsage }),
      { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json", "x-auth-mode": "jwt" } },
    );
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    if (err instanceof RefusalError) {
      tokenUsage.push({ type: "orchestrator", inputTokens: err.inputTokens, outputTokens: err.outputTokens });
    }
    try {
      console.log(JSON.stringify({
        ts: new Date().toISOString(),
        fn: "prompt-enhance",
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
