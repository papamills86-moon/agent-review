import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.99.2";
import { selectBoard } from "../_shared/selection.ts";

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
const MAX_INPUT_CHARS = 100_000;
const MAX_REQUESTS_PER_HOUR = 30;
const requestCounts = new Map<string, { count: number; resetAt: number }>();

// ─── Selection ───────────────────────────────────────────────────────────
// The algorithm and the reviewer registry live in ../_shared (pure modules
// shared with the review step and the CLI). This function only adapts the
// request and response shapes the web app already uses.

function jsonResponse(body: unknown, status: number) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

// ─── Main Handler ────────────────────────────────────────────────────────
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

  try {
    const requestId = genRequestId();

    // Resolve JWT identity — required, no fallback
    const resolvedEmail = await resolveIdentity(req);
    if (!resolvedEmail) {
      return jsonResponse({ error: "Unauthorized" }, 401);
    }

    // Parse request body. input_category and complexity_score are accepted
    // for compatibility with older clients and ignored: selection v2 reads
    // the text itself.
    const body = (await req.json()) as {
      case_context?: string;
      input_category?: string;
      complexity_score?: number;
      excluded_agents?: string[];
      source_app?: string;
      custom_agents?: Array<{ id: string; name: string; tags: string[] }>;
    };

    const {
      case_context,
      excluded_agents = [],
      source_app: sourceApp = "unknown",
      custom_agents = [],
    } = body;

    const log = createLogger(requestId, sourceApp, "counsel-auto-select");
    log("request_in", { email: resolvedEmail, auth_mode: "jwt", input_length: case_context?.length ?? 0 });

    // Rate limit check (keyed to resolvedEmail — verified identity)
    const now = Date.now();
    const entry = requestCounts.get(resolvedEmail);

    if (entry && now < entry.resetAt) {
      if (entry.count >= MAX_REQUESTS_PER_HOUR) {
        return jsonResponse({ error: "Rate limit exceeded. Try again later." }, 429);
      }
      entry.count++;
    } else {
      requestCounts.set(resolvedEmail, { count: 1, resetAt: now + 60 * 60 * 1000 });
    }

    // ── Validation ────────────────────────────────────────────────────
    if (!case_context || typeof case_context !== "string") {
      return jsonResponse({ error: "Request must include 'case_context' (string)" }, 400);
    }
    // The same limit as the review itself: a longer request would be turned
    // away there anyway, and matching every trigger and custom tag against it
    // is this function's whole cost.
    if (case_context.length > MAX_INPUT_CHARS) {
      return jsonResponse({ error: `The request is too long (max ${MAX_INPUT_CHARS} characters)` }, 400);
    }

    const board = selectBoard({
      text: case_context,
      custom_agents: Array.isArray(custom_agents) ? custom_agents : [],
      excluded: Array.isArray(excluded_agents) ? excluded_agents.filter((x) => typeof x === "string") : [],
    });

    const selectedAgents = board.members.map((m) => ({
      id: m.id,
      name: m.name,
      expertise_tags: m.tags,
      confidence_score: m.confidence,
      selection_reason: m.reason,
    }));
    const highConfidenceCount = board.members.filter((m) => m.confidence >= 0.7).length;

    log("selection_complete", {
      email: resolvedEmail,
      selected: board.members.map((m) => m.id),
      passed_over: board.passed_over.map((p) => p.id),
      code_mode: board.code_mode,
      cap: board.cap,
      algorithm_version: board.version,
    });

    return jsonResponse({
      selected_agents: selectedAgents,
      seventh_slot_eligible: false,
      seventh_slot_reason: "Removed \u2014 dynamic selection",
      coverage_assessment: {
        high_confidence_count: highConfidenceCount,
        threshold_met: highConfidenceCount >= 4,
      },
      insufficient_pool: false,
      algorithm_version: board.version,
      selection_timestamp: new Date().toISOString(),
    }, 200);
  } catch (err) {
    console.error("counsel-auto-select unexpected error:", err);
    return jsonResponse({ error: "Internal server error" }, 500);
  }
});
