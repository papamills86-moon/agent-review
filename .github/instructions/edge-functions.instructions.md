---
applyTo: "supabase/functions/**/*.ts"
---

# Edge Function Standards — supabase/functions/

## Pre-Deploy Checklist (every function, every deploy)

- [ ] Handles `OPTIONS` preflight and returns correct CORS headers
- [ ] Verifies `x-agent-secret` header — returns 403 if missing or incorrect
- [ ] Resolves identity from the JWT with `resolveIdentity()` — returns 401 if missing or invalid
- [ ] Validates all required request body fields — returns 400 on missing or malformed input
- [ ] Returns `Content-Type: application/json` on all non-preflight responses. Exception: `prompt-synthesize` answers pre-flight failures (403/401/400/429) as JSON, then streams `text/event-stream` once the request is accepted (see "Streaming responses" below)
- [ ] Never logs or returns the value of `ANTHROPIC_API_KEY`
- [ ] Token usage logged for every Anthropic API call (compress, agent, orch, generation, synthesis), including calls that end in an error

---

## Required CORS Pattern

Use exactly this in every function — do not modify field names or structure:

```typescript
const corsHeaders = {
  "Access-Control-Allow-Origin": Deno.env.get("ALLOWED_ORIGIN") ?? "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-agent-secret",
};

if (req.method === "OPTIONS") {
  return new Response("ok", { headers: corsHeaders });
}
```

---

## Required Secret Verification Pattern

Use exactly this immediately after the OPTIONS check — before any other logic:

```typescript
const secret = req.headers.get("x-agent-secret");
if (secret !== Deno.env.get("EDGE_FUNCTION_SECRET")) {
  return new Response(JSON.stringify({ error: "Forbidden" }), {
    status: 403,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}
```

---

## Required Request Execution Order

Every function that accepts a request body must execute in this order:

1. OPTIONS preflight check
2. Secret verification (`x-agent-secret`) → 403
3. JWT identity via `resolveIdentity()` → 401
4. Body parsing + field validation → 400
5. Rate limit check, keyed by the email resolved from the JWT → 429
6. Business logic

Never reorder steps 2–5. Identity always comes from the JWT, never from the request body. There is no email allowlist: verifying the email by OTP is the auth gate.

---

## Anthropic API Call Pattern

Orchestrators run on `claude-sonnet-5-5` and synthesis on `claude-opus-5-5`. Both think by default, so:

- A response can start with a thinking block. Never read `content[0].text`; join every `type: "text"` block (`extractText()`).
- Thinking counts against `max_tokens`. Budget several thousand tokens for a JSON answer and set `output_config: { effort }` explicitly. Never send `thinking: { type: "disabled" }` (400 on these models).
- Check `stop_reason` before parsing: `"refusal"` is an HTTP 200 with no usable content, `"max_tokens"` means the JSON is cut off.
- Orchestrator and synthesis calls opt into server-side fallbacks: header `anthropic-beta: server-side-fallback-2026-07-01` and body `fallbacks: "default"`. The top-level `model` in the response names the model that actually answered.
- Haiku 5.5 calls (reviewers, enhancement specialists, compression, agent generation) send `thinking: { type: "disabled" }`, which Haiku 5.5 accepts at effort low, medium or high. Haiku 5.5 has no server-side fallback: never send `fallbacks` on a Haiku call. It can still return `stop_reason: "refusal"`.
- Build request params from `MODEL_TABLE` with `anthropicParams()` and `anthropicHeaders()` (`_shared/models.ts`) instead of writing model ids or caps inline.

```typescript
const apiKey = Deno.env.get("ANTHROPIC_API_KEY");
if (!apiKey) throw new Error("ANTHROPIC_API_KEY not set");

const res = await fetch("https://api.anthropic.com/v1/messages", {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    "x-api-key": apiKey,
    "anthropic-version": "2023-06-01",
  },
  body: JSON.stringify({
    model,
    max_tokens: maxTokens,
    system,
    messages: [{ role: "user", content: userContent }],
  }),
});

if (!res.ok) {
  const errText = await res.text();
  throw new Error(`Anthropic API ${res.status}: ${errText}`);
}

const data = await res.json();
if (data.stop_reason === "refusal") { /* throw or return a flagged placeholder */ }
const raw: string = extractText(data) || "{}";   // joins all text blocks
```

Parse model JSON with `parseModelJson()` from `_shared/parse.ts`, never with a bare `JSON.parse`: it reads the object out of prose or a code fence, repairs a cut-off reply and sets the `_refused` / `_truncated` / `_repaired` flags.

```typescript
const parsed = parseModelJson(reply.text, reply.stopReason);
```

---

## Token Logging Pattern (required on every Anthropic call)

```typescript
tokenUsage.push({
  type: "compress" | "agent" | "orch" | "generation" | "synthesis",
  id: agentId,   // include only for agent calls
  ...readUsage(data), // { inputTokens, outputTokens }
});
```

`readUsage()` sums `usage.iterations` when present (a fallback ran: every attempt is billed) and otherwise reads the top-level `usage`.

`tokenUsage` is returned in the function response body under the key `tokenUsage`. The frontend reads this and populates `tokenLog` state. Never omit this from the response.

---

## Rate Limiting Pattern

```typescript
const MAX_REQUESTS_PER_HOUR = 10;
const requestCounts = new Map<string, { count: number; resetAt: number }>();

const normalizedEmail = email.trim().toLowerCase();
const now = Date.now();
const entry = requestCounts.get(normalizedEmail);

if (entry && now < entry.resetAt) {
  if (entry.count >= MAX_REQUESTS_PER_HOUR) {
    return new Response(
      JSON.stringify({ error: "Rate limit exceeded. Try again later." }),
      { status: 429, headers: { ...corsHeaders, "Content-Type": "application/json" } },
    );
  }
  entry.count++;
} else {
  requestCounts.set(normalizedEmail, { count: 1, resetAt: now + 60 * 60 * 1000 });
}
```

---

## Identity Pattern

```typescript
async function resolveIdentity(req: Request): Promise<string | null> {
  const authHeader = req.headers.get("Authorization") ?? "";
  if (!authHeader.startsWith("Bearer ")) return null;
  const { data: { user }, error } = await supabaseAdmin.auth.getUser(authHeader.slice(7));
  if (error || !user?.email) return null;
  return user.email.toLowerCase();
}
```

The resolved email keys the rate limiter and goes into every log line. The old `ALLOWED_EMAILS` allowlist and the `validate-email` function are deprecated; do not add callers.

---

## Streaming responses (prompt-synthesize)

`prompt-synthesize` can run longer than the 150 s idle timeout, so after the pre-flight checks it returns `text/event-stream` and writes one `data: <json>\n\n` event at a time: `started`, a `heartbeat` every 5 s, then exactly one `result` or `error`. Both final events carry `tokenUsage`. When the client disconnects, the stream's `cancel()` aborts the upstream Anthropic request. Keep CORS headers and `Cache-Control: no-cache` on the stream response.

---

## Deploy Command

```bash
npx supabase@3.4.0 functions deploy <function-name> --no-verify-jwt --use-api
```

- Always use `npx supabase@<pinned version>` — never the scoop shim
- Always include `--no-verify-jwt` — never remove this flag (there is no `supabase/config.toml`; the flag is the only setting)
- Always name the function; never run a bare deploy or pass `--prune`
- Never target any Supabase project but agent-review's own; it once shared a project with another production app

---

## Deno Import Rules

- Type declarations: `import "jsr:@supabase/functions-js/edge-runtime.d.ts";`
- Deno std: pinned at `0.224.0` — never upgrade without an explicit decision
- No third-party Deno modules without prior approval
