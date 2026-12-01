# Agent Prompt Standards

## Agent JSON Output Contract

Every agent returns **only** this JSON structure — no markdown, no preamble, no extra keys:

```json
{
  "concern_level": "critical|high|medium|low|none",
  "summary": "one sentence",
  "findings": ["finding"],
  "recommendation": "one sentence",
  "questions": ["question if needed"]
}
```

| Field | Rule |
|-------|------|
| `concern_level` | Enum — exactly one of: `critical`, `high`, `medium`, `low`, `none` |
| `summary` | Always exactly one sentence |
| `findings` | Array of strings — each a distinct, specific finding. Never empty if concern_level ≠ none |
| `recommendation` | Always exactly one sentence |
| `questions` | Optional — omit or return `[]` if no open questions |

Never return partial JSON, nested objects, or keys outside this schema.

How it is enforced: `REVIEWER_PREAMBLE` in `supabase/functions/_shared/reviewers.ts` is prepended to every reviewer's system prompt, built-in and custom alike. It states the shape, asks for short answers (summary and recommendation under 35 words, at most 4 findings and 3 questions, every question ending with "Default: …"), and tells the reviewer to review any form of input (rough idea, design brief, spec, plan, code change) and never decline it as outside its domain or "not a code review"; a lens with little to add answers with concern_level `low` or `none`. Each call also sends `REVIEW_SCHEMA` as a structured output. If the API rejects that schema with a 400 mentioning the grammar or schema, the call is retried once without it (logged as `agent_schema_rejected`). Keep `REVIEW_SCHEMA` small and flat: the coding-brief schema in `prompt-synthesize` was rejected as "compiled grammar is too large" and now lives in the prompt instead.

Server-added flags are the exception: `multi-agent-review` annotates agent results with `_refused` (the model declined), `_failed` (the call threw), `_truncated` and `_repaired` (JSON recovery ran). `_truncated` is also set whenever a reviewer stopped at `max_tokens`. These are reserved and never produced by the model: `parseModelJson()` drops a flag key the model wrote itself, so a reply cannot mark itself repaired or refused. `prompt-synthesize` reads them to mark reviews as refused or partial. Do not strip them.

---

## Orchestrator JSON Output Contract

The orchestrator (Sonnet) returns **only** this JSON structure:

```json
{
  "verdict": "approve|approve_with_conditions|defer|reject",
  "overall_risk": "critical|high|medium|low",
  "rationale": "2-3 sentences",
  "required_actions": ["action"],
  "open_questions": ["question"],
  "approved_to_proceed": true
}
```

| Field | Rule |
|-------|------|
| `verdict` | Enum — exactly one of: `approve`, `approve_with_conditions`, `defer`, `reject` |
| `overall_risk` | Enum — exactly one of: `critical`, `high`, `medium`, `low` |
| `rationale` | 2–3 sentences max |
| `required_actions` | Array of strings — actionable steps before proceeding. `[]` if verdict is `approve` |
| `open_questions` | Array of strings — unresolved questions. `[]` if none |
| `approved_to_proceed` | Boolean — `true` for `approve` or `approve_with_conditions`, `false` for `defer` or `reject` |

A verdict that was cut off or had to be repaired is never treated as an approval. `settleVerdict()` in `reviewers.ts` keeps only what holds the work back (`reject`, `defer`, `approve_with_conditions`, or `approved_to_proceed: false`) together with its `_truncated` / `_repaired` flags; anything else becomes a placeholder with no `verdict`.

---

## Where Prompts Live

All board prompts live in `supabase/functions/_shared/`, in plain TypeScript the Edge Functions and the CLI both import. Never copy prompt text into the frontend.

| Prompt | Where |
|--------|-------|
| Built-in reviewers (prompt, name, tags, triggers, pinned flag) | `reviewers.ts` → `REVIEWERS` |
| Shared reviewer preamble and output schema | `reviewers.ts` → `REVIEWER_PREAMBLE`, `REVIEW_SCHEMA` |
| Verdict (review orchestrator) | `reviewers.ts` → `VERDICT_SYSTEM`; its input is built by `buildVerdictInput()` |
| Input compression | `reviewers.ts` → `COMPRESS_SYSTEM` |
| Enhancement specialists and orchestrator | `enhance.ts` → `SPECIALIST_PROMPTS`, `ENHANCE_ORCHESTRATOR_SYSTEM` |
| Coding-agent brief | `synthesis.ts` → `SYNTH_SYSTEM`, `BRIEF_SCHEMA`; the fixed "How to work" rules are in `renderPrompt()` |
| Agent generation | `generate-agent/index.ts` → `SYSTEM_PROMPT` (not shared; unused while gap analysis is off) |

Models and token caps for every role are in `models.ts` → `MODEL_TABLE`.

`src/data/agentRegistry.ts` holds display data only (name, abbreviation, colors, tags, `defaultOn`).

---

## Adding a New Agent

1. Add an entry to `REVIEWERS` in `supabase/functions/_shared/reviewers.ts`: `id` (lowercase, one word), `name`, `tags`, `default_on` (almost always `false`: four pinned reviewers is already the base cost of every run), `triggers` and `system_prompt`. On equal scores, more strong hits win, then the earlier place in this list.
2. Triggers decide when it sits on a board. `strong` terms score 2 and one is enough; `weak` terms score 1 and need a second hit. Use whole words or phrases a person would actually write. Generic words ("user", "data", "app") and stack names belong in `weak`, or the reviewer joins every board.
3. Write the prompt like the others: the lens in one or two sentences, what to check, what to leave to other reviewers, and prefixed findings if the coding prompt should pick them out (Scope uses `V1:` / `OUT:`, Platform uses `LIMIT:` / `STOP-IF:`). Do not restate the output shape: the preamble does that.
4. Add the display entry to `BUILTIN_AGENTS` in `src/data/agentRegistry.ts` with the same id, name, tags and `defaultOn`. Without it the UI marks the reviewer as custom.
5. Add a case to `eval/ideas/` or to `scripts/check-selection.ts` that should seat the reviewer (and one that should not), then run `npm run check`.
6. Redeploy the functions that import `reviewers.ts`, in the rollout order from CLAUDE.md: the three that accept old requests, then the frontend, then `counsel-auto-select`:
   ```bash
   npx supabase@3.4.0 functions deploy multi-agent-review prompt-enhance prompt-synthesize --remote=<project-ref> --no-verify-jwt --use-api
   # rebuild and deploy the frontend, then:
   npx supabase@3.4.0 functions deploy counsel-auto-select --remote=<project-ref> --no-verify-jwt --use-api
   ```

---

## Modifying an Agent Prompt

- Change it in `supabase/functions/_shared/` only.
- Any prompt change requires a **Sonnet reasoning pass** before writing the Claude Code prompt.
- Run `npm run check` (free). A change to selection triggers can move reviewers on or off the eval boards.
- Redeploy every function that imports the changed module: `reviewers.ts` → `counsel-auto-select`, `multi-agent-review`, `prompt-enhance` (it uses the compression prompt), `prompt-synthesize` (it takes built-in names from the table); `selection.ts` → `counsel-auto-select`, `multi-agent-review`; `enhance.ts` → `prompt-enhance`; `synthesis.ts` → `prompt-synthesize`; `parse.ts` → `generate-agent`, `multi-agent-review`, `prompt-enhance`; `models.ts` → every function except `counsel-auto-select`. When in doubt, deploy all five in the rollout order from CLAUDE.md (`counsel-auto-select` last, after the frontend).

---

## Input Compression Rules

- Compression runs on Haiku 5.5 with thinking off (`MODEL_TABLE.compress`, 1400 max tokens)
- Fires automatically when input length exceeds 12,000 characters (`COMPRESS_THRESHOLD_CHARS`); below that, reviewers read the request itself
- Compression directive (`COMPRESS_SYSTEM`): keep names, numbers, constraints, file names, endpoints, data involved and risk signals; remove filler
- Output: plain text only (no JSON, no markdown). A refused, cut-off, empty or failed summary falls back to the full input; requests over 100,000 characters are refused with a 400 before compression
- Token usage from the compress call must be logged as `{ type: "compress", inputTokens, outputTokens }`
- Never remove the compression step without an explicit architectural decision

---

## Model Routing for Prompt Work

| Task | Model |
|------|-------|
| Testing JSON schema compliance, boilerplate prompt scaffolding, output format iteration | **Haiku** |
| Evaluating agent lens coverage, identifying gaps between agents, orchestrator synthesis logic, adding new agents | **Sonnet** |
