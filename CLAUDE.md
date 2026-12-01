# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

See `.github/instructions/copilot-instructions.md` for full engineering standards.
See `.github/instructions/edge-functions.instructions.md` for Edge Function patterns.

---

## Build & Dev Commands

```bash
npm run dev          # Start Vite dev server (React frontend)
npm run build        # TypeScript check + Vite production build
npm run lint         # ESLint
npm run preview      # Preview production build locally

# Supabase CLI: pin the version (v2 and v3 differ: in v3 `db push` targets a
# LOCAL stack unless you pass --remote). Run from the repo root after
# `npx supabase@3.4.0 login`. Name the project explicitly on every remote
# command; an exported SUPABASE_PROJECT_ID would otherwise override the link.
npx supabase@3.4.0 db push --remote=<project-ref>     # apply supabase/migrations/
# Functions, in rollout order (see below). 1: the four that accept the old web app's requests.
npx supabase@3.4.0 functions deploy generate-agent multi-agent-review prompt-enhance prompt-synthesize --remote=<project-ref> --no-verify-jwt --use-api
# 2: rebuild and deploy the frontend (npm run build). 3: the function that hands out the board.
npx supabase@3.4.0 functions deploy counsel-auto-select --remote=<project-ref> --no-verify-jwt --use-api
```

Always name the function (a bare `functions deploy` deploys every folder, including the deprecated `validate-email`), never pass `--prune`, and never drop `--no-verify-jwt`. There is no `supabase/config.toml`, on purpose: `db push` and `functions deploy` work without it. Never run `supabase config push`: with a config file it would overwrite whatever Auth settings the file declares. Every remote command asks `<action> on <project>?` first: read the project ref in that prompt, and never pass `--yes`.

Rollout order (it matters whenever reviewers are added or renamed, and costs nothing otherwise): deploy `generate-agent multi-agent-review prompt-enhance prompt-synthesize` first (they accept the old web app's requests), then rebuild and deploy the frontend, then deploy `counsel-auto-select` last (it is the one that puts new reviewer ids in front of the web app), then reload open tabs, which keep the old bundle until then. An old bundle that meets a new board runs the new reviewers but does not show their cards.

No test framework exists in the web app — no `.test.ts` or `.spec.ts` files. `npm run check` runs four offline scripts (board selection, coding-prompt post-processing, reply parsing, prompt builders) with plain Node; they make no model call. The portable package has its own tests (`packages/agent-review/test/*.test.ts`, Node's built-in `node:test` run through `tsx`, mock model, no network).

```bash
# Portable CLI and skill (run inside packages/agent-review)
npm install          # also builds dist/agent-review-board.mjs and the skill's script
npm run check        # typecheck + tests + "the committed skill script is current"
npm run build        # rebuild after ANY change to src/ here or to supabase/functions/_shared/, then commit skills/agent-review/scripts/agent-review.mjs
AGENT_REVIEW_PROVIDER=mock node dist/agent-review-board.mjs run "an idea"   # whole flow, canned answers, no key
```

---

## Portable board: CLI and skill (`packages/agent-review`, `skills/agent-review`)

The direction is open source, installed as an Agent Skill or run as a CLI, with no Supabase. The web app and Edge Functions stay as they are until the person decides to retire them.

- **One board, three runners.** The package imports `supabase/functions/_shared/` read-only through `src/core/board.ts` (and `board-limits.ts`); it never copies reviewers, prompts or the model table. Board behavior changes belong in `_shared/`, not here.
- **A run is a folder** (`.agent-review/runs/<id>/`, which gets a `.gitignore` of `*`; `RUN_FORMAT_VERSION` is 2, and a run in another layout is refused). `src/run/pipeline.ts` `advance()` reads the folder, ingests answers and returns the next step: `tasks`, `questions`, `blocked`, `failed` or `done`. Both modes go through it. Reviews live in `review/reviewers/<id>.json` and reviewer task ids start with `reviewer-`, so a reviewer id can never land on another step's file; ids the board uses for its own steps (`RESERVED_IDS`, which must contain every `RESERVED_SOURCES` id of `_shared/synthesis.ts`; a test checks it) are refused, and a review the brief's input check would drop fails the run instead of going missing.
- **A run folder is untrusted input.** `RunStore.path()` refuses any symbolic link from the run folder down, the default runs folder is refused when `.agent-review` or `.agent-review/runs` is a link (`refuseLinksBelow()`; an explicit `--runs-dir` is the person's choice), ignore files are written with `wx` so never through a link, `last` ignores runs dated in the future, dated later than their own `run.json` file (the date is a value in the folder, the file time is not, so a run that came with a clone and is dated ahead never becomes `last`) or in any date format but the one this tool writes, `board.json` is shape-checked when read back (id-shaped ids, at most `MAX_REVIEWERS`, none twice), `run.json` and `state/attempts.json` are rebuilt field by field when read (`RunStore.meta()`, `idList()`, `oneLine()`: only the fields this tool writes, ids that have the shape of an id, free text as one short line, anything else refused with fixed words) and so are stored notes, board member names (a built-in's name comes from this build) and the text of `outputs/*.error.json`, so text planted there comes out as one short line at most, never as headings or a block in a task file. It is cut, not removed: a reason can still quote a short planted sentence, which is why the rule stays "continue only runs you created". A run dated in the past that arrives later (a pull, an unpacked archive) can still be `last`; only a record outside the project could prevent that, and there is none, `runs show --json` prints named fields and never the file as it is, and nothing in `run.json` can turn on a project's reviewers: that comes only from the command's `--project-agents` or the user config. A printed command carries the flag only when the command that printed it had it; no failure reason and nothing in a run folder adds it. `run.json` can refuse, never enable: a run started with the flag will not pick its board without it, nor when a project reviewer it recorded at the start (`options.projectAgentIds`, a refuse-only list) is not loaded now. The default runs folder is resolved lazily (`resolveRun(ref, () => runsDirFrom(flag))`): a run named by its own folder never touches it, so a linked `.agent-review` blocks only `last`, a bare id and new runs, and `doctor` reports the link instead of dying.
- **API mode** (`run`, `resume`, `regenerate`, `agents generate`): `src/run/runner.ts` executes tasks with the person's own key through `src/providers/anthropic.ts` (official SDK, streaming, `usage.iterations` summed, schema retry on a grammar 400, refusal handled). Synthesis defaults to effort medium with 32,000 tokens (`CLI_DEFAULTS` in `src/core/models.ts`), because there is no 150 s limit here. Only the small reviewer schema is sent as a structured output; the brief's schema stays in the prompt (the API rejects it as a grammar).
- **Failures.** A call that keeps failing for a reason that may pass (network, rate limit, overload, timeout, unknown) fails the step and stores nothing, so `resume` or `retry` redoes exactly what is missing; the brief is never written from a partial board. Only a non-transient call error or an unreadable answer becomes a placeholder, and the prompt's warnings name it (reviewers, the verdict, also one the model declined, the summary of a long request, the enhancement specialists and above all the input safety screen, whose answer is retried until it holds a level and counts as `caution` at least when it never does). A specialist answer that is not a JSON object is retried like any other (`ingestSpecialistAnswer()`), and a summary under 200 characters is retried instead of standing in for a long request. Key-level errors (auth, billing, permission, model not found) stop the run at once. A `failed` step carries `retryable`: the resume hint and the harness `retry_command` are printed only when another try alone can get past it. A reviewer that is not loaded is not retryable; its reason names only what the code knows (the flag in words, never in a command). A reviewer the model declined is named in the warnings, and a board where no review has one of the five concern levels (declined, failed, unreadable, `{}`) stops before the verdict in both modes. A brief the model declined is moved to `outputs/rejected/` (with the provider's reason, which the failure message quotes) so a resume asks again instead of replaying it. `resume` and `retry` go through `freshTries()`, which clears the attempt counts and any stale `outputs/*.error.json`.
- **Harness mode** (`start`, `next`, `answer`, `retry`, and `regenerate` in the skill): no model call. Any error that ends one of them with exit 1 (a refusal, a folder that cannot be written) is printed as a failed step too, `{status: "failed", retryable: false}`; only a usage error (exit 2) prints no JSON. Each task becomes `tasks/<id>.md`; the coding agent writes `outputs/<id>.txt`. A rejected answer moves to `outputs/rejected/` and the task is re-issued with the reason (3 tries in harness mode, 2 in API mode). The run commands print one JSON object (`board`, `agents`, `runs` and `doctor` print text); exit 0 when it names a next step, 1 failed, 4 blocked.
- **Rules shared with the hosted functions** are applied in code here too: `applySecurityGate()` (a blocked safety screen blocks without a refining call), a cut-off verdict is asked for again and, when the tries run out, goes through the shared `settleVerdict()` (`salvageVerdict()`): never an approval, but a `reject`, `defer`, `approve_with_conditions` or `approved_to_proceed: false` is kept and the warnings say the verdict was incomplete; a board where every reviewer declined stops before the verdict; the Scope Cutter gets the person's original words only when the safety screen was clean or never ran; and for a long idea the safety screen reads the full text while the other specialists read the summary (`specialistInput()`). A safety screen answer that is damaged, or says `blocked` without string reasons in `hard_flags`, is asked for again before the shared rules get to count it as `caution`, and a refining answer that holds two different objects is asked for again.
- **Key handling** (`src/storage/credentials.ts`): `ANTHROPIC_API_KEY`, then `anthropic.apiKeyCommand`, then `anthropic.apiKey` in the user config, then the SDK's own chain. Never write, print or log a key; everything written or printed goes through `redact()` (`src/core/redact.ts`). Two rules pull against each other in `redact()` and both have been broken once. It must never rewrite what the tool itself builds (run ids, paths, reviewer ids contain "sk-" inside words like "task-"), and it must not decide by the character before a key (in JSON text a key on its own line follows backslash + n, which leaked whole keys). So provider-specific shapes (`sk-ant-api03-`, `AIza`, `ghp_`, `github_pat_`) are masked wherever they stand, and the generic `sk-` form is judged by makeup first (a run of 16+ letters and digits that mixes both is a key even inside a word) and by position second (JSON, percent and ANSI escapes do not count as a word). JSON is masked value by value before it is serialized (`redactedJson()`), reviewer files and `agents generate` text are masked before they reach a model, the finished prompt is masked before it is written or handed back, and `newRunId()` builds its slug from the masked idea. Standing on its own, an `sk-` run of 20+ characters is a key when it has a digit or a capital anywhere (lower-case UUID groups, base64 without digits); only all-lower-case hyphenated prose is left. It errs toward hiding: a name like `flask-<32 hex>` in an idea is rewritten. Because no rule can tell such a name from a key, the paths the tool itself builds are not left to the patterns: `shield()` registers the working folder, the config folder, the runs folder, every run folder, the script path and reviewer file names (each also as it looks inside single quotes and inside a JSON string), and `redact()` splits the text on those paths and masks only what lies between them, so nothing in the text can switch it off (a project in `task-<32 hex>` broke every printed command before that). Reviewer ids that masking would rewrite are refused when the file is read. Only shield paths the person's own machine supplies, never text from an idea, a model or a run folder's files. Only the user config (never a project folder) may set the provider, models, base URL or key lookup.
- **The skill build** (`src/cli/bin-skill.ts`) excludes the model client, the key lookup and the config file: the file reader (`src/storage/config-file.ts`) and the `config` command (`src/cli/commands-config.ts`) are wired in only by `bin.ts` (`setUserConfigReader()`), so they are absent from the skill's bundle, not just switched off. `build-guard.mjs` (`skillBuildLeaks()`) refuses the build if its module graph contains the SDK, `anthropic.ts`, `credentials.ts`, `config-file.ts`, `client.ts`, `commands-api.ts` or `commands-config.ts`, if it loads any Node module outside an allowlist (`crypto`, `fs`, `os`, `path`, `util`), if its text names the API host or `config.json`, or if its parsed code uses `fetch`, `globalThis`, `eval`, `Function`, `require`, `createRequire`, a dynamic `import()`, `process[...]`, `process.binding`, `getBuiltinModule` or a network global as an identifier. It is a tripwire against an accidental import, not a sandbox: code written to dodge it can. The skill build gets no `require` at all. Keep it that way; add a module to the allowlist only on purpose.
- **Custom reviewers** are Markdown files (`id`, `name`, `tags`, then instructions) in the user config folder; a project's `.agent-review/agents/` load only with `--project-agents`. Built-in and reserved ids cannot be used. `--include` and `--exclude` are checked before a run exists, and an included reviewer is pinned even when the request's text already seated it, so making room never drops it. Printed commands are quoted by `shellQuote()`; its Windows branch (forward slashes, double quotes, single quotes for `$` and backticks) has never run on Windows.
- **Coverage hint.** When a request of 40 words or more (or 300 characters) seats only always-on reviewers, `board` prints `COVERAGE_HINT` and a finished run carries it in `warnings` (`noSpecialistMatched()` in `src/core/stages.ts`). Fixed text, no model call, nothing stored, never in `prompt.md`, never changes the board, silent when the person used `--include` or excluded a specialist. It must stay that way: no command with a flag in it, no text from the request.
- **Token tracking** applies here too: every API call is appended to the run's `usage.jsonl`, including calls that failed or were cancelled after the stream started (marked `partial`), and runs print per-phase tokens and an estimated cost (`PRICES_USD_PER_MTOK`, checked 2026-11-29).

---

## Architecture

**Stack:** React 19 + Vite 8 (TypeScript), Supabase Edge Functions (Deno), Anthropic Claude API, Supabase Postgres (custom_agents table).
No component library, no routing library, no state management library — inline styles, single-page, `useState`/`useReducer` only.

### Unified Workflow (single linear pipeline)

```
App.tsx (LoginGate: Supabase magic-link auth)
  └── UnifiedWorkflow.tsx (orchestrator, wrapped in ErrorBoundary)
        ├── useUnifiedWorkflow hook (reducer state machine)
        ├── Steps:
        │     PromptInput → EnhancementReview → FinalPromptReview
        │     → BoardPreview → ReviewResults (+ CodingPromptPanel; GapRecommendations is unused while gap analysis is off)
        └── Edge Functions:
              prompt-enhance → counsel-auto-select → multi-agent-review
              → prompt-synthesize (coding-agent prompt, runs automatically)
              → generate-agent (pool expansion, on demand)
```

**Phase flow:** `idle → enhancing → clarifying → enhanced → selecting → board_preview → reviewing → complete → [generating]`

Users can skip enhancement and go directly from idle → selecting via "Skip to Review".

Synthesis is tracked outside `phase` (`synthesisStatus: idle | running | done | error`, plus a run id that discards stale responses), so the review stays on screen while the coding-agent prompt is written, and a synthesis failure never wipes the review.

### Shared board modules (`supabase/functions/_shared/`)

What the board does lives in plain TypeScript modules with no Deno, Supabase, HTTP or npm imports: they build prompts and parse model text, and the caller makes the model call. The Edge Functions import them (`../_shared/x.ts`), and the planned CLI and skill import the same files. Keep them portable: `.ts` import extensions, erasable syntax only (no enums, namespaces or parameter properties), no `Deno.env` or `fetch`. They must type-check under both `deno check` and Node 22.18+ type stripping.

| Module | Holds |
|--------|-------|
| `models.ts` | `MODEL_TABLE`: model, `max_tokens`, effort, thinking and fallbacks per role, plus `anthropicParams()` / `anthropicHeaders()`. The one place model ids live |
| `reviewers.ts` | The 19 built-in reviewers (prompt, tags, triggers, `default_on`), the shared preamble, `REVIEW_SCHEMA`, placeholders (`refusedReview`, `failedReview`), the compression and verdict prompts, `buildVerdictInput()`, `settleVerdict()` (what is kept of a cut-off verdict), and the fencing helpers `tagSuffix()` (the random ending every section tag of one message carries) and `tagFence()` |
| `selection.ts` | `selectBoard()`: deterministic board selection, no model call |
| `enhance.ts` | The three enhancement specialists, the orchestrator prompt, `specialistInput()` (the safety screen reads the full text, the others the summary), `normalizeSpecialists()`, `applySecurityGate()`, `mergeUnresolvedAssumptions()` |
| `synthesis.ts` | The coding-agent brief: prompt, `validate()`, `buildUserMessage()`, `normalizeBrief()`, `postProcess()`, `renderPrompt()` |
| `parse.ts` | `parseObject()`, `repairJson()` (string-aware: closes a cut string and open brackets in order, drops a dangling key and a string cut before its first character), `parseModelJson()` (refusal, truncation and repair flags; flag keys the model wrote itself are dropped; a reply holding two different answers is flagged `_repaired`; `opts.recover` runs when the repair saved nothing) |

Offline checks, free and with no model call: `npm run check` (or `check:selection`, `check:synthesis`, `check:parse`, `check:prompts`). `eval/ideas/*.json` holds ten test ideas (new app, feature for an existing app, LLM feature, regulated data, a vague one-liner, then one per reviewer added in batch one) with the board each should get and what a good coding prompt covers; `check:selection` asserts the boards (the first five exactly, through `expect.board_is`, so a new reviewer cannot move them unnoticed), and a paid end-to-end run belongs to the CLI.

### Agent Registry

Reviewer prompts, triggers and the pinned set live in `supabase/functions/_shared/reviewers.ts`. `src/data/agentRegistry.ts` exports `BUILTIN_AGENTS`, the display copy (name, abbreviation, colors, tags, `defaultOn`) of the first 14 reviewers (the five added in batch one are not in it: the web app is retired, and it would show them as custom agents), plus helpers to merge custom agents from the `custom_agents` Supabase table. Keep the two in step: an id the UI does not know shows as a custom agent.

Custom agents: AI-generated via `generate-agent` Edge Function, persisted in shared Supabase table, loaded on mount via `src/lib/agentDb.ts`.

### Review Pipeline (multi-agent-review)

1. **Input compression** — requests over 100,000 characters get a 400 (`MAX_INPUT_CHARS`; prompt-enhance has the same limit, and prompt-synthesize accepts 100,000 per field and 200,000 for the idea plus the reviewed prompt, so a request that passes the review also passes synthesis). Above 12,000 chars, Haiku summarizes the request (`COMPRESS_SYSTEM`); below that, reviewers read the request itself. If compression is refused, cut off, empty or its call fails, reviewers get the full input
2. **Parallel agent calls** — at most 7 reviewers (`MAX_REVIEWERS`; extra ids are dropped and logged as `agents_capped`) run concurrently on Haiku, built-in and custom alike; a custom agent cannot take a built-in id, its prompt is cut to 4,000 characters, and a custom name equal to a built-in's gets "(custom)"; the verdict input marks every custom reviewer. Each call sends the small reviewer schema as a structured output; on a 400 that mentions the grammar or schema it retries once without it, and the parser accepts JSON wrapped in prose. A shared preamble (`REVIEWER_PREAMBLE`, also applied to custom agents) tells every reviewer to review any form of input and never decline it as outside its domain, and to end every question with "Default: …". The Scope Cutter also sees the person's own words (`original_input`, fenced as data), so it judges scope against what was asked, not the enhanced rewrite; the web app sends it only when the enhancement safety screen came back `clean`, because under `caution` the original still holds the text the refined request left out. A call that throws becomes a `failedReview()` placeholder (`_failed`). When every reviewer failed or declined, the request fails with its token usage instead of paying for a verdict built on nothing
3. **Verdict** — Sonnet produces the verdict from the reviews (`VERDICT_SYSTEM`, `buildVerdictInput()`); a refusal fails the request with its token usage, and a verdict that was cut off or repaired goes through `settleVerdict()` (see JSON recovery below)
4. **Gap analysis is off** (`GAP_ANALYSIS_ENABLED = false`): generated agents are never saved, so its recommendations led nowhere. The `coverage_insufficient` field is accepted and ignored
5. All steps return `tokenUsage` array; UI surfaces per-phase and session totals

### Agent Selection (counsel-auto-select)

`selectBoard()` in `_shared/selection.ts` (version 2.0), deterministic and free. The function rejects a request over 100,000 characters with a 400, like the other functions:

- Security, QA, Scope Cutter and Platform & Run Cost are pinned on every board. Security can never be excluded.
- Every other built-in scores 2 per strong trigger and 1 per weak trigger found as a whole word or phrase (so "ui" does not match "build"; singular and plural, and hyphen, space and joined spellings ("real-time", "real time", "realtime") count once; a word inside a matched phrase does not count again; text and terms are compared in Unicode NFC). A trigger written in capitals only ("CI", "EU") matches only in capitals, so Italian "ci" and French "ci-dessous" do not seat DevOps. What counts as a word edge depends on the term's own script: a Latin, Greek or Cyrillic term must not touch a digit or a letter of those scripts (a combining accent continues the letter before it; an emoji, its variation selector or a zero-width joiner is not a letter), so "rag" does not match inside "ragù" while "用LLM做", "GDPR을" and "LLMका" still match; a term in another script that puts spaces between words (Arabic, Hebrew, Devanagari) must not touch a letter of any such script; a term in a script without spaces (Han, kana, Hangul, Thai) matches anywhere. Custom agents score 1 per expertise tag found, capped at 2, so a shared-pool agent only takes a seat no eligible built-in wants; only their first 8 tags count, and tags under 3 characters, without a letter or too generic ("the", "app", "users") are ignored; hyphens and spaces around a tag are trimmed, and a tag in capitals is matched in any case. At most 50 custom agents are considered. A score of 2 makes a reviewer eligible.
- Eligible reviewers fill the remaining seats by score: 6 seats in all for an idea, 7 when the request contains code (a fence, a diff, or a file path such as `utils/format.ts`). Web addresses are taken out first (with a scheme, or a bare host such as `example.com/...`, `localhost:5173/...` or an IP address; a `file://` address keeps its path). A path is then a name with a source extension that starts with `./`, `../`, `~/`, `@/` or `/`, or has a usual source folder (`src`, `lib`, `utils`, `components`, ...) somewhere in it, and that starts where a path can start: after a space, a quote or an opening bracket, not after a word, a closing bracket or a symbol, so "React (frontend)/Node.js (backend)", "C#/Node.js" and "前端/Vue.js" are prose. Route files count (`pages/posts/[slug].tsx`, `src/routes/+page.svelte`, `app/routes/posts.$id.tsx`). A stack named in prose ("React/Next.js", "HTML/CSS/JS/Node.js", "Python/discord.py") is not code, and neither is a `.js` name of a well-known library under a single folder (`lib/react.js`, `vendor/jquery.js`; `src/lib/react.js`, `./chart.js` and `components/Chart.tsx` do count). Known misses, accepted: Windows backslash paths, a bare file name (`server.js`), files under a folder the list does not know (`MyApp/index.js`, `css/style.css`, `blog/views.py`), and a library the list does not know written like a path ("REST API/Fastify.js"). Also accepted in matching: "ai" inside French "j'ai" still counts for the LLM reviewer, a lowercase custom tag does not match Turkish text with a dotted capital I, and variants such as "postgres"/"postgresql" or "hosted"/"hosting" count twice.
- `input_category` and `complexity_score` are accepted and ignored. The response keeps its old shape (`selected_agents`, `coverage_assessment`, `algorithm_version`), with confidence from 0 to 1.

Version 1 matched substrings, gave Security and Backend a bonus for long input and dropped anyone under 67% of the top score, so boards were two to four reviewers picked mostly by accident.

### Prompt Enhancement (prompt-enhance)

Two-stage flow: 3 specialists (`clarity_analyst`, `prompt_security`, `intent_analyst`) → orchestrator. Supports `stage: "initial"` (returns follow-up questions) and `stage: "further"` (incorporates user clarifications). The input is treated as a product idea, not as a prompt for a model: the refined request is a clearer statement of the idea, with no personas or output formats. The safety screen always reads the person's full text, also above 12,000 characters where the other two specialists read the summary (`specialistInput()`), and it writes its level first so a cut-off reply keeps it. A refused or failed safety screen counts as `caution`, never `clean`, and so does a `clean` screen whose reply was cut off or repaired. The security gate is enforced in code (`applySecurityGate()`): the result's level is the stricter of the orchestrator's and the screen's (an orchestrator level that is not one of the three counts as `caution`; a missing one takes the screen's), and a block from either side, the screen's level or the orchestrator's own `blocked` status, clears the result: no refined prompt, no questions, and at least one reason in `security_flags`. Without a block, the screen's hard flags are still added to `security_flags`, so they are shown even when the orchestrator left them out or the screen's level was lost. The web app shows a block as an error on the first pass and on the second (`stage: "further"`), with the tokens it spent. The response adds `unresolved_assumptions` (at most 6): what the refined request relies on that the person has not confirmed. The UI shows them and passes them to `prompt-synthesize`, which must turn each into an assumption or an open question.

### Coding-Agent Prompt Synthesis (prompt-synthesize)

The final stage. Turns the idea, the reviewed prompt, clarifications, every reviewer's output and the verdict into ONE brief a coding agent (Claude Code, Codex, Cursor) can execute.

- Called by the hook right after `multi-agent-review` succeeds; Regenerate / Try again re-run it from the review on screen.
- Opus 5.5 returns the brief as JSON. `BRIEF_SCHEMA` is rendered into the system prompt as a template, not sent as `output_config.format`: on the first live run (2026-11-29) the API rejected it with 400 "The compiled grammar is too large". The reply is parsed leniently (Markdown fences and text around the object are dropped) and `normalizeBrief()` enforces the shape: a missing or wrong-typed field becomes empty or its default, and only unparseable JSON or a brief without a goal or requirements fails, with code `invalid_output`. The brief covers: goal, scope, requirements (must/should/could, with sources), guardrails (hard/soft), plan, acceptance criteria, assumptions (with how to check them), open questions (blocking or with a default), stop conditions, conflicts the board disagreed on and how they were settled, ideas beyond the ask, and instructions found in the input and left out.
- Code, not the model, renders the Markdown prompt (`renderPrompt()`), including the fixed "How to work" rules and the report-back list, so injected text cannot remove them. One of those rules: never deploy, run migrations, or change data or configuration on a remote or production system; prepare the change and the commands and leave running them to a human.
- `postProcess()` runs after the model: drops items containing pipe-to-shell commands or credential-shaped strings (the prefixed key shapes need a capital letter in the key part, so a kebab-case name such as `sk-admin-dashboard-redesign-2026` is left alone), removes links to hosts the user did not write, strips zero-width/bidi characters and HTML comments (the two joiners U+200C and U+200D stay between two non-ASCII characters, where Persian, Indic scripts and emoji need them), filters citations to reviewers that were in the request, and raises readiness to the verdict's floor (approve_with_conditions → ready_with_assumptions, defer or approved_to_proceed=false → blocked, reject → investigation_only; a partial verdict, one that was cut off or repaired, floors at blocked whatever word it kept, because its `approved_to_proceed` is the last key and is the first thing a cut loses).
- Review text is untrusted: input is fenced in section tags that end in a random suffix drawn for each message (`tagSuffix()`, redrawn until no input text contains it), and the system prompt tells the model that only tags with that ending open or close a section, so input cannot imitate a tag however it spells it (spaces, invisible characters, look-alike letters). On top of that `fence()` turns the `<` of a plain copy of a tag name into `&lt;`. Everything else reaches the model byte for byte: `i < reviews.length`, emoji and invisible characters inside code. The Scope Cutter's `original_idea` block uses the same suffix scheme. Whether a model honours the suffix rule has not been tested with a live call; custom (shared-pool) reviewers are flagged and trusted less.
- Response is an SSE stream (see Edge Function Patterns). A failed run still returns its `tokenUsage`.

### Agent Generation (generate-agent)

Generates new agent definitions from profession title + rationale using Haiku. Nothing in the UI calls it while gap analysis is off. Returns `{id, name, abbr, system_prompt, expertise_tags, group}` (snake_case) with auto-assigned colors. Known gap: the UI never saves the result (`onSaveAgent` is not called and the shape is not mapped to `CustomAgent`), so generated agents do not reach `custom_agents` today.

### Models

Set in `MODEL_TABLE` (`supabase/functions/_shared/models.ts`), the one place model ids and caps live.

| Role | Model | Max tokens | Effort / thinking |
|------|-------|------------|-------------------|
| Reviewer calls | `claude-haiku-5-5` | 2700 | medium, thinking off |
| Input compression | `claude-haiku-5-5` | 1400 (only above 12,000 chars; the 600-word summary is about 1,000 tokens) | medium, thinking off |
| Enhancement specialists | `claude-haiku-5-5` | 600 | medium, thinking off |
| Verdict | `claude-sonnet-5-5` | 4000 | low, adaptive, server-side fallbacks |
| Enhance orchestrator | `claude-sonnet-5-5` | 4000 + input chars / 3, capped at 16000 | low, adaptive, server-side fallbacks |
| Coding-agent prompt synthesis | `claude-opus-5-5` | 16000 | `SYNTH_EFFORT` (default low), adaptive, server-side fallbacks |
| Agent generation | `claude-haiku-5-5` | 800 | medium, thinking off |

`claude-sonnet-4-20250514` was retired on 2026-06-15 and returns 404. Sonnet 5.5 and Opus 5.5 think by default and cannot turn it off: thinking counts against max_tokens, responses can start with a thinking block (read text blocks by type, never `content[0]`), and `stop_reason` can be `"refusal"`. Verdict, enhance-orchestrator and synthesis calls opt into server-side fallbacks (`fallbacks: "default"` + `anthropic-beta: server-side-fallback-2026-07-01`). Haiku 5.5 replaced Haiku 4.5 with `thinking: {type: "disabled"}` (allowed at effort low, medium or high), caps raised about 30% because it writes more tokens for the same answer. It can also return `stop_reason: "refusal"`, and it has no server-side fallback, so never send `fallbacks` on a Haiku call.

### 19 Built-in Agent IDs

Pinned on every board: `security`, `qa` (writes the acceptance criteria), `scope` (Scope Cutter: the smallest first version), `platform` (Platform & Run Cost: hosting limits and what a run costs).

Picked by triggers: `llm`, `rollout` (Rollout & Data Safety: existing users and data), `compliance`, `product`, `backend`, `frontend`, `db`, `devops`, `api`, `googleplay`, and the software specialties of batch one: `mobile`, `accessibility`, `performance`, `payments`, `devtools` (Dev Tools & Distribution: CLIs, SDKs, plugins, packages). Batch one sits at the end of `REVIEWERS`, so on an equal score an earlier reviewer keeps its seat. How to add another: `design/adding-a-reviewer.md`. Design notes: `design/recommending-reviewers.md` (only the coverage hint is built), `design/run-outcomes.md` and `design/continued-ideation-spec.md` (nothing built; the board keeps two specialist seats for an idea, decided 2026-12-01).

Custom agents from the shared pool compete for the triggered seats, but only for seats no eligible built-in wants (their score is capped at the eligibility threshold).

---

## Auth Model

### Current (Supabase Magic Link OTP)
- Supabase Auth: `signInWithOtp` magic link (the user clicks the emailed link; no code entry)
- Session managed by @supabase/supabase-js — signed JWT (asymmetric signing keys on new projects), 1hr expiry, auto-refresh
- OTP verification is the sole auth gate — if you can verify email ownership via OTP,
  you're in. No allowlist, no ALLOWED_EMAILS env var.
- All protected Edge Function calls carry: x-agent-secret + Authorization: Bearer <jwt>
- Server-side identity resolved from JWT via supabaseAdmin.auth.getUser() — not from
  request body
- `src/lib/auth.ts` provides `getAuthHeaders()` — shared by all Edge Function callers

### Deprecated — do not use
- validate-email Edge Function: still deployed, no longer called. Do not delete until
  confirmed unused in production logs. Do not add new callers.

### Permanent deployment constraints (never override these)

All Edge Functions deploy WITH --no-verify-jwt:
  Gateway JWT validation causes "invalid jwt" errors; code-level auth
  via resolveIdentity() is the sole JWT gate (defense-in-depth via
  x-agent-secret header remains).

### Standing rules
- x-agent-secret header is kept on all protected functions as defense-in-depth — never remove
- resolvedEmail from JWT must flow into: rate limit key, all log calls
- Token tracking is untouched by auth changes — always verify it survives any auth PR
- If session is null at fetch time: catch the 401, call supabase.auth.signOut(),
  redirect to login — never pass an empty Bearer token silently

---

## Edge Function Patterns

Every Edge Function follows the same execution order:
1. OPTIONS preflight → CORS headers
2. x-agent-secret verification → 403
3. JWT identity via resolveIdentity() → 401
4. Body parsing + field validation → 400
5. Rate limit check (in-memory, per-email) → 429
6. Business logic

Each function has its own `resolveIdentity()`, CORS block, rate limiter, and structured logger (duplicated on purpose). The board logic itself (prompts, selection, parsing, the model table) is shared from `_shared/`; whether the `--use-api` deploy bundles `_shared/` has not been verified on this project, so check the first deploy's output.

JSON recovery: `repairJson()` closes a truncated response (a string cut in the middle, open arrays and objects in order, a dangling key dropped); `recoverReview()` regex-extracts the concern level and summary as a last resort. Both tag recovered output with `_repaired` / `_truncated` flags, and a reviewer that stopped at `max_tokens` is tagged `_truncated` even when its JSON parsed; refused reviewer calls get a placeholder tagged `_refused`, and a reviewer call that throws gets one tagged `_failed`. Agent logs carry `stop_reason`. `prompt-synthesize` reads all four, so do not strip them. A string cut in the middle ends with " [cut off]". A string cut before its first character is dropped instead. Flag keys are the parser's alone: one the model wrote into its JSON is dropped. A reply that holds two different answers (an example before the answer, a quoted one after it) returns the first, flagged `_repaired`, because which one is the answer is a guess; a second object counts as another answer only when it shares a key with the first, so a note that quotes `{"timeout": 30}` after the answer changes nothing, and the same object written twice is not flagged (compared by value, nested objects included). Known limit: with an example first and a `reject` second, the reject is not read; the verdict becomes unavailable rather than strict. A complete `true` or `false` at the cut is kept (so `approved_to_proceed: false` survives a missing closing brace); a cut number or word is dropped. Code fences are not stripped from the text: only the object from the first `{` to its closing `}` is parsed, so three backticks inside a string value stay. When the repair saved nothing, `opts.recover` (the regex fallback) runs. A partial review is still used. A verdict that was cut off or repaired is never an approval ("approve_with_conditions" cut after "approve" would read as one), but what it holds back is kept (`settleVerdict()`): a `reject`, `defer` or `approve_with_conditions` word, or `approved_to_proceed: false`, stays with its flags, and a damaged `approve` or `approved_to_proceed: true` is removed. With nothing strict left, multi-agent-review returns the recovery placeholder, which has no `verdict`. The UI shows "Verdict incomplete: <ruling>" or "Verdict unavailable"; the hook (`verdictForSynthesis()`) sends only a whole verdict or a strict partial one, and `cleanVerdict()` marks the latter `partial`, so the brief is blocked at least and says the verdict was incomplete (run the review again for a whole one). A whole verdict whose word is not one of the four but says `approved_to_proceed: false` is sent the same way. The recovery placeholder says whether the verdict was cut off or malformed.

Streaming exception: `prompt-synthesize` can outlast the 150 s idle timeout, so once pre-flight checks pass it returns `text/event-stream` with `data: <json>` events: `started`, `heartbeat` every 5 s, then one `result` or `error` (both carry `tokenUsage`). Pre-flight failures are plain JSON. Client disconnect aborts the upstream call. The platform kills a worker at its wall clock, 150 s on Free and 400 s on paid plans, and a killed worker sends nothing (no `error` event, no token usage). So the function stops the upstream call itself at `SYNTH_TIMEOUT_MS` (default 130 s) and sends an `error` event with code `timeout`; the client reports a stream that closes without a final event as a likely timeout. The defaults fit the Free plan; on a paid plan set `SYNTH_EFFORT=medium` and `SYNTH_TIMEOUT_MS=380000`. Durations have not been measured: the `synthesis` and `synthesis_failed` logs carry `duration_ms`, `effort` and `deadline_ms` for that.

---

## Database

### Supabase project
agent-review has its own Supabase project (created for this move in late November 2026, on the Free plan). Its ref is not written in this repo: `<project-ref>` in the commands above stands for it, and the maintainer reads it from the Supabase dashboard (Project Settings > General). Free projects pause after 7 days of low database activity; while paused, sign-in and every function fail. Supabase emails a warning about a week before; opening the project in the dashboard or using the app counts as activity. Resume it from the dashboard (organization > the paused project > Resume project); that works for 90 days after the pause, after which only the backup file can be downloaded. Transferring the project to a Pro org (Project Settings > General) stops pausing and raises the Edge Function wall clock to 400 s, at about $10 a month for an extra project there. It used to live inside a Supabase project that belongs to another production app. **Never link, deploy, push, reset or run SQL against any project but agent-review's own from this repo.** `supabase/.temp/` (the CLI's link state) is gitignored, so each clone runs `supabase link` itself and commands fail instead of guessing a project.

### custom_agents table
Shared pool of AI-generated agents. All authenticated users can read/write. `001` left the policy without a `TO` clause (so the anon role had access too); `002_custom_agents_authenticated_only.sql` restricts it to `authenticated`. Sign-up is open, so any signed-in user can still plant an agent whose text reaches reviews and the coding-agent prompt.

Schema: `id (PK), name, abbr, group, accent_color, bg_color, expertise_tags[], system_prompt, created_by, created_at, active`

Migrations: `supabase/migrations/001_custom_agents.sql`, `002_custom_agents_authenticated_only.sql`, `003_custom_agents_grants.sql` (explicit grants to `authenticated` and `service_role`: projects created since 2026-05-30 no longer auto-grant new public tables to the API roles, and without the grants the app silently shows no custom agents)

---

## Token Tracking — First-Class Feature

Token tracking is **never optional and never removed.**

- Every Anthropic API call logs: `{ type: "compress"|"agent"|"orch"|"generation"|"synthesis", id?, inputTokens, outputTokens }` (the UI also accepts the legacy `"orchestrator"`)
- When a fallback model answered, tokens are summed from `usage.iterations` (every attempt is billed)
- `tokenUsage` array returned in every Edge Function response (for prompt-synthesize, in the final SSE event, including on errors)
- UI must surface per-phase token counts (enhancement, review, generation, coding prompt) and combined total; coding-prompt tokens accumulate across regenerations. A failed or blocked enhancement or a failed review still reports what it spent: the tokens are added to that phase, and the error banner shows the failed request's count plus the session total when earlier steps spent more
- Any code change that touches the API call path must preserve token logging

---

## Naming Conventions

| Thing | Convention |
|-------|-----------|
| Built-in agent IDs | lowercase single-word (`security`, `compliance`, `backend`, etc.) |
| Custom agent IDs | lowercase hyphenated (`data-engineer`, `ml-ops`) |
| Env vars | `SCREAMING_SNAKE_CASE` |
| Component files | `PascalCase.tsx` |
| Step components | `src/components/steps/PascalCase.tsx` |
| Supabase function directories | `kebab-case` |
| Util functions / hooks | `camelCase` |

---

## Required Env Vars

| Var | Where |
|-----|-------|
| `ANTHROPIC_API_KEY` | Edge Function secret, set by hand |
| `EDGE_FUNCTION_SECRET` | Edge Function secret, set by hand; must equal `VITE_EDGE_FUNCTION_SECRET` |
| `ALLOWED_ORIGIN` | Edge Function secret, optional. One exact origin (scheme, host, port; no path or trailing slash). Unset means `*`, which is the default here: auth is a bearer JWT plus a header that ships in the bundle, so `*` costs little, and a fixed origin breaks `npm run dev` and preview deploys against the hosted functions |
| `SUPABASE_URL`, `SUPABASE_SECRET_KEYS` | Edge Function, injected by Supabase. `serverKey()` reads the `default` secret key and falls back to the legacy `SUPABASE_SERVICE_ROLE_KEY`, which new projects do not have and Supabase is retiring (its docs say end of 2026 to early 2027). Names starting with `SUPABASE_` cannot be set by hand |
| `SYNTH_EFFORT` | Edge Function secret, optional: `low` (default), `medium` or `high` for prompt-synthesize. Higher effort thinks longer and probably needs a paid plan's longer wall clock (not measured) |
| `SYNTH_TIMEOUT_MS` | Edge Function secret, optional: prompt-synthesize's own deadline, 30000 to 390000, default 130000 (fits the Free plan's 150 s wall clock) |
| `VITE_SUPABASE_URL` | Frontend (build time) |
| `VITE_SUPABASE_PUBLISHABLE_KEY` | Frontend (build time): the `sb_publishable_...` key (Settings > API Keys). `VITE_SUPABASE_ANON_KEY` is still read as a fallback for older setups |
| `VITE_EDGE_FUNCTION_SECRET` | Frontend (build time). It ships in the bundle, so it is a speed bump, not a secret |

Vite bakes `VITE_*` values in at build time: change them on the host, then rebuild and redeploy.

Auth settings (dashboard, Authentication > URL Configuration): Site URL is the production app URL; Redirect URLs add `http://localhost:5173/**`. The login passes `emailRedirectTo: <origin>/`. Production passes because it matches the Site URL's scheme, host and port; any other origin must match a Redirect URLs glob, otherwise Supabase tries the Referer and then falls back to the Site URL.

Email: without custom SMTP, a new project's built-in mailer only delivers to members of the Supabase org's team and allows about 2 auth emails per hour. The login screen shows Supabase's error text (e.g. "Email address not authorized"). For anyone else to sign in, set up custom SMTP (Authentication > Emails > SMTP).

---

## Legacy Files (archived, not active)

- `src/components/MultiAgentReview.tsx` — deleted; replaced by UnifiedWorkflow + step components
- `src/components/PromptEnhancer.tsx` — deleted; replaced by UnifiedWorkflow enhancement steps
- `src/components/ReviewerSelectionPanel.tsx` — deleted; replaced by BoardPreview (read-only)
- `src/hooks/useCounsel.ts` — deleted; replaced by useUnifiedWorkflow
- `src/components/CounselResultsPanel.tsx` — dead code (not imported); source of most pre-existing lint errors
- `src/api/multi-agent-review-v2.jsx` — dev/demo artifact, never import

---

## What Does Not Exist (do not add without discussion)

- No design token system — inline styles are intentional
- No test framework in the web app (the portable package uses the built-in `node:test`)
- No Capacitor, no service worker, no PWA manifest
- No Gemini API — Anthropic only
- No routing library — single-page app
