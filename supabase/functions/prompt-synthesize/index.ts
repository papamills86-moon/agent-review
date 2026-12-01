import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.99.2";
import { ANTHROPIC_FALLBACK_BETA, MODEL_TABLE } from "../_shared/models.ts";
import {
  buildUserMessage,
  type CodingBrief,
  normalizeBrief,
  parseJsonObject,
  postProcess,
  renderPrompt,
  str,
  SYNTH_PROMPT,
  validate,
} from "../_shared/synthesis.ts";

// prompt-synthesize — final pipeline stage.
// Takes the original idea, the reviewed prompt, clarifications, every reviewer's
// output and the orchestrator verdict, and returns ONE coding-agent brief:
// structured JSON (`brief`) plus a deterministic Markdown rendering (`prompt`)
// that can be pasted into an autonomous coding agent.
//
// Response protocol: pre-flight failures (403/401/400/429) are plain JSON with a
// status code. Once the request is accepted the response is an SSE stream
// (text/event-stream) of `data: <json>` events, so the connection is never idle
// while the model works (Supabase returns 504 after 150 s without a response):
//   {"type":"started","request_id":"syn_..."}
//   {"type":"heartbeat","elapsed_ms":5000}          every HEARTBEAT_MS
//   {"type":"result","brief":{...},"prompt":"...","model":"...","served_model":"...","warnings":[],"tokenUsage":[...]}
//   {"type":"error","code":"refusal|max_tokens|invalid_output|upstream|timeout|internal","error":"...","tokenUsage":[...]}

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

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

// ─── Structured Logging ─────────────────────────────────────────────────────
function genRequestId(): string {
  return "syn_" + Math.random().toString(16).slice(2, 8);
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

// ─── Rate Limiting ──────────────────────────────────────────────────────────
const MAX_REQUESTS_PER_HOUR = 10;
const requestCounts = new Map<string, { count: number; resetAt: number }>();

// ─── Model ──────────────────────────────────────────────────────────────────
// Opus-tier because reconciling conflicting reviewers into one plan is the
// whole value of this stage. Effort and the deadline are secrets so they can
// follow the Supabase plan without a code change: the platform kills an Edge
// Function worker at 150 s on the Free plan (400 s on paid plans), and a killed
// worker returns nothing, not even token usage. The defaults fit Free; on a
// paid plan set SYNTH_EFFORT=medium and SYNTH_TIMEOUT_MS=380000.
const MODEL_SYNTH = MODEL_TABLE.synthesis.model;
const EFFORTS = ["low", "medium", "high"] as const;
type Effort = typeof EFFORTS[number];
function readEffort(v: string | undefined): Effort {
  return (EFFORTS as readonly string[]).includes(v ?? "") ? (v as Effort) : MODEL_TABLE.synthesis.effort;
}
function readTimeoutMs(v: string | undefined): number {
  const n = Number(v);
  return v && Number.isFinite(n) && n >= 30_000 && n <= 390_000 ? Math.round(n) : 130_000;
}
const SYNTH_EFFORT: Effort = readEffort(Deno.env.get("SYNTH_EFFORT"));
const SYNTH_TIMEOUT_MS = readTimeoutMs(Deno.env.get("SYNTH_TIMEOUT_MS")); // our own deadline, under the plan's wall clock
const TOKENS_SYNTH = MODEL_TABLE.synthesis.max_tokens; // thinking + the JSON brief
const FALLBACK_BETA = ANTHROPIC_FALLBACK_BETA;
const HEARTBEAT_MS = 5_000;

// ─── Anthropic Response Helpers ─────────────────────────────────────────────
type AnthropicUsage = {
  input_tokens?: number;
  output_tokens?: number;
  iterations?: Array<{ type?: string; input_tokens?: number; output_tokens?: number }>;
};
type AnthropicMessage = {
  model?: string;
  content?: Array<{ type?: string; text?: string }>;
  stop_reason?: string;
  stop_details?: { category?: string | null } | null;
  usage?: AnthropicUsage;
};

function extractText(data: AnthropicMessage): string {
  return (data.content ?? [])
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("");
}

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


// ─── Synthesis call ─────────────────────────────────────────────────────────
// Non-streaming on purpose: with server-side fallbacks, a refusal mid-stream
// keeps the declined partial and continues it on another model, which would
// splice two models' JSON into one string. A non-streaming response omits the
// declined partial, so the text is always one model's complete JSON. The
// client-facing SSE heartbeats keep the Edge Function connection alive meanwhile.

class SynthesisError extends Error {
  constructor(
    public code: "refusal" | "max_tokens" | "invalid_output" | "upstream" | "timeout",
    message: string,
    public tokenUsage: TokenUsage[] = [],
  ) {
    super(message);
  }
}

interface TokenUsage { type: "synthesis"; inputTokens: number; outputTokens: number }

interface SynthesisOutcome {
  brief: CodingBrief;
  servedModel: string;
  usage: TokenUsage;
  usedFallback: boolean;
}

async function callSynthesis(userContent: string, signal: AbortSignal): Promise<SynthesisOutcome> {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    signal,
    headers: {
      "Content-Type": "application/json",
      "x-api-key": Deno.env.get("ANTHROPIC_API_KEY")!,
      "anthropic-version": "2023-06-01",
      "anthropic-beta": FALLBACK_BETA,
    },
    body: JSON.stringify({
      model: MODEL_SYNTH,
      max_tokens: TOKENS_SYNTH,
      system: SYNTH_PROMPT,
      messages: [{ role: "user", content: userContent }],
      // No output_config.format: see the note on BRIEF_SCHEMA.
      output_config: { effort: SYNTH_EFFORT },
      fallbacks: "default",
    }),
  });

  if (!res.ok) {
    const detail = (await res.text().catch(() => "")).slice(0, 300);
    throw new SynthesisError("upstream", `Anthropic API ${res.status}: ${detail}`);
  }

  const data = await res.json() as AnthropicMessage;
  const usage: TokenUsage = { type: "synthesis", ...readUsage(data) };
  const usedFallback = (data.usage?.iterations ?? []).some((i) => i.type === "fallback_message");

  if (data.stop_reason === "refusal") {
    const category = data.stop_details?.category ?? "unspecified";
    throw new SynthesisError(
      "refusal",
      `The model declined to write this brief (category: ${category}). Rephrase the idea and try again.`,
      [usage],
    );
  }
  if (data.stop_reason === "max_tokens") {
    throw new SynthesisError(
      "max_tokens",
      "The brief ran past the output limit before it was finished. Try again, or narrow the idea.",
      [usage],
    );
  }

  const parsed = parseJsonObject(extractText(data));
  if (parsed === undefined) {
    throw new SynthesisError("invalid_output", "The model returned a brief that was not valid JSON. Try again.", [usage]);
  }
  const brief = normalizeBrief(parsed);
  if (!brief) {
    throw new SynthesisError("invalid_output", "The model returned a brief without a goal or requirements.", [usage]);
  }
  return { brief, servedModel: data.model ?? MODEL_SYNTH, usage, usedFallback };
}


// ─── Handler ────────────────────────────────────────────────────────────────

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  const requestId = genRequestId();
  const startedAt = Date.now();

  const agentSecret = req.headers.get("x-agent-secret");
  const expectedSecret = Deno.env.get("EDGE_FUNCTION_SECRET");
  if (!expectedSecret || agentSecret !== expectedSecret) {
    return jsonResponse({ error: "Forbidden" }, 403);
  }

  const resolvedEmail = await resolveIdentity(req);
  if (!resolvedEmail) {
    return jsonResponse({ error: "Unauthorized" }, 401);
  }

  let body: Record<string, unknown>;
  try {
    const parsed = await req.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    body = parsed as Record<string, unknown>;
  } catch {
    return jsonResponse({ error: "Invalid JSON body" }, 400);
  }

  const sourceApp = str(body.source_app, 64) || "unknown";
  const log = createLogger(requestId, sourceApp, "prompt-synthesize");

  const checked = validate(body);
  if ("error" in checked) {
    log("validation_failed", { email: resolvedEmail, error: checked.error });
    return jsonResponse({ error: checked.error }, 400);
  }
  const { input } = checked;

  const now = Date.now();
  const bucket = requestCounts.get(resolvedEmail);
  if (bucket && now < bucket.resetAt) {
    if (bucket.count >= MAX_REQUESTS_PER_HOUR) {
      log("rate_limited", { email: resolvedEmail });
      return jsonResponse({ error: "Rate limit exceeded. Try again later." }, 429);
    }
    bucket.count++;
  } else {
    requestCounts.set(resolvedEmail, { count: 1, resetAt: now + 3_600_000 });
  }

  log("request_in", {
    email: resolvedEmail,
    reviews: input.reviews.length,
    custom_reviews: input.reviews.filter((r) => r.custom).length,
    has_verdict: input.verdict !== null,
    prompt_chars: input.originalInput.length + input.finalPrompt.length,
  });

  const upstream = new AbortController();
  const encoder = new TextEncoder();
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let open = true;
      const send = (event: Record<string, unknown>) => {
        if (!open) return;
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
        } catch {
          open = false;
        }
      };
      const close = () => {
        if (!open) return;
        open = false;
        try { controller.close(); } catch { /* already closed */ }
      };

      send({ type: "started", request_id: requestId });
      heartbeat = setInterval(() => send({ type: "heartbeat", elapsed_ms: Date.now() - startedAt }), HEARTBEAT_MS);
      timeout = setTimeout(() => upstream.abort(new Error("timeout")), SYNTH_TIMEOUT_MS);

      try {
        const outcome = await callSynthesis(buildUserMessage(input), upstream.signal);
        const processed = postProcess(outcome.brief, input);
        const brief = processed.brief;
        const prompt = renderPrompt(brief, input.reviews, input.verdict, processed.raisedFrom);
        const names = new Map(input.reviews.map((r) => [r.id, r.name]));
        const warnings: string[] = [];
        if (outcome.usedFallback) {
          warnings.push(`Written by ${outcome.servedModel} after ${MODEL_SYNTH} declined the request.`);
        }
        warnings.push(...processed.warnings);
        if (brief.discarded_input.length) {
          const from = [...new Set(brief.discarded_input.map((d) => names.get(d.source) ?? d.source).filter(Boolean))];
          warnings.push(
            `Left out ${brief.discarded_input.length} instruction(s) embedded in the input` +
              (from.length ? ` (from ${from.join(", ")})` : "") + ". Details are under the prompt.",
          );
        }
        const partial = input.reviews.filter((r) => r.partial).map((r) => r.name);
        if (partial.length) warnings.push(`Built from incomplete reviews: ${partial.join(", ")}.`);

        log("synthesis", {
          email: resolvedEmail,
          model: MODEL_SYNTH,
          effort: SYNTH_EFFORT,
          deadline_ms: SYNTH_TIMEOUT_MS,
          duration_ms: Date.now() - startedAt,
          served_model: outcome.servedModel,
          used_fallback: outcome.usedFallback,
          readiness: brief.readiness,
          readiness_raised_from: processed.raisedFrom,
          requirements: brief.requirements.length,
          guardrails: brief.guardrails.length,
          conflicts: brief.conflicts_resolved.length,
          discarded: brief.discarded_input.length,
          warnings: warnings.length,
          input_tokens: outcome.usage.inputTokens,
          output_tokens: outcome.usage.outputTokens,
        });

        send({
          type: "result",
          brief,
          prompt,
          model: MODEL_SYNTH,
          served_model: outcome.servedModel,
          warnings,
          tokenUsage: [outcome.usage],
        });
        log("request_out", { email: resolvedEmail, status: "ok", duration_ms: Date.now() - startedAt });
      } catch (err) {
        const aborted = upstream.signal.aborted;
        const timedOut = aborted && (upstream.signal.reason as Error | undefined)?.message === "timeout";
        let code: string;
        let message: string;
        let tokenUsage: TokenUsage[] = [];
        if (err instanceof SynthesisError) {
          code = err.code;
          message = err.message;
          tokenUsage = err.tokenUsage;
        } else if (timedOut) {
          code = "timeout";
          message =
            `Writing the coding prompt took longer than ${Math.round(SYNTH_TIMEOUT_MS / 1000)} seconds, so it was stopped ` +
            "to stay inside the Supabase plan's time limit. Try again" +
            (SYNTH_EFFORT === "low" ? ", or run the review with fewer agents." : ", or set the SYNTH_EFFORT secret to low.");
        } else if (aborted) {
          code = "cancelled";
          message = "Cancelled.";
        } else {
          code = "internal";
          message = "Prompt synthesis failed.";
        }
        log("synthesis_failed", {
          email: resolvedEmail,
          code,
          effort: SYNTH_EFFORT,
          deadline_ms: SYNTH_TIMEOUT_MS,
          error: err instanceof Error ? err.message : String(err),
          duration_ms: Date.now() - startedAt,
          input_tokens: tokenUsage[0]?.inputTokens ?? 0,
          output_tokens: tokenUsage[0]?.outputTokens ?? 0,
        });
        send({ type: "error", code, error: message, tokenUsage });
        log("request_out", { email: resolvedEmail, status: "error", code, duration_ms: Date.now() - startedAt });
      } finally {
        clearInterval(heartbeat);
        clearTimeout(timeout);
        close();
      }
    },
    cancel() {
      // Client went away (navigated, reset, regenerated): stop paying for tokens.
      clearInterval(heartbeat);
      clearTimeout(timeout);
      upstream.abort(new Error("client_cancelled"));
      log("client_cancelled", { email: resolvedEmail, duration_ms: Date.now() - startedAt });
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      ...corsHeaders,
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    },
  });
});
