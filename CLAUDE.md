# CLAUDE.md

The Agent Review Board turns an idea into one prompt a coding agent can execute, by way of a board of expert reviewers. It ships two ways: an Agent Skill (also a Claude Code plugin) that uses the coding agent's own model, and a CLI that uses the person's own Anthropic key.

## Commands

The repository root has no `package.json`: run everything in `packages/agent-review`. Development needs Node 22.18 or newer; the built scripts run on Node 20+.

```bash
npm install            # also builds dist/ and the skill's script
npm run check          # what CI runs: board checks, typecheck, tests, "the committed skill script is current"
npm run check:board    # the five offline board scripts alone; needs no install
npm run build          # after any change to src/; commit skills/agent-review/scripts/agent-review.mjs with it
AGENT_REVIEW_PROVIDER=mock node dist/agent-review-board.mjs run "an idea"   # the whole flow, canned answers
```

None of these calls a model or needs a key. A paid end-to-end run is the CLI with a real key.

## Where a change goes

- What the board does (reviewers, selection, tiers, prompts, parsing, model table): `packages/agent-review/src/board/`, which has its own CLAUDE.md. The rest of `src/` imports it only through `src/core/board.ts` and `src/core/board-limits.ts` and never copies it.
- `skills/agent-review/scripts/agent-review.mjs` is built. Never edit it by hand.
- Everything in `skills/agent-review/` is installed on users' machines with the plugin. Keep development notes out of it.
- The JSON the harness commands print, the flags and the exit codes are what `skills/agent-review/SKILL.md` tells agents to rely on, and no test compares them. Change them together with SKILL.md, the help texts in `src/cli/main.ts` and `src/cli/bin-skill.ts`, and both READMEs.
- A built-in reviewer: follow `design/adding-a-reviewer.md`. The other files in `design/` say in their Status line what is built.
- A session in this repository loads the published skill from `main`, not your working tree. To try a change, run the built script by its path; for a change to SKILL.md, read the working-tree file and follow it instead of invoking the skill.

## Rules that must hold

The comments in the files named here explain them, and most have tests.

- **Keys.** Never write, print or log a key. Output goes through `out()`, `err()` or `printJson()` (`src/cli/util.ts`), and run files through `RunStore`, because those mask it. Read the header of `src/core/redact.ts` before touching a pattern: masking too little has leaked keys, and masking too much has broken every printed path. `shield()` takes only paths the person's own machine supplies, never text from an idea, a model or a run folder.
- **Only the user config** sets the provider, models, base URL or key lookup. Nothing in a project folder can.
- **A run folder is untrusted input.** Read and write it only through `RunStore`, which refuses links. Rebuild what you read field by field, and print its text as one short line (`oneLine()`). A value in it may make the tool refuse, never enable something or lower a check (known gaps: a planted `run.json` whose `options.enhance` is not `true` skips the safety screen, and a planted result file of a finished step, such as a `clean` screen, is used as it is). A project's reviewers load only from the command's `--project-agents` or the user config, and a printed command carries that flag only when the command that printed it loaded them.
- **The skill's script** makes no network call and reads no key or config file. `build-guard.mjs` fails the build on the files, modules and names it lists. It is a tripwire, not a sandbox: a plain `process.env.ANTHROPIC_API_KEY` or a file read passes it, so check those yourself. Never loosen it to make a change pass; add a Node module to its allowlist only on purpose.
- **The safety screen** is skipped only by the person's own `--no-enhance`. No tier turns it off, and `continue` has no `--no-enhance` because a model wrote part of its idea. The screen reads the person's full text, never the summary. A screen that was refused, failed, cut off or repaired counts as `caution` at least, never `clean`. The Scope Cutter gets the person's original words only when the screen was clean or never ran.
- **Nothing is faked.** A call that failed for a reason that may pass leaves no result, so `resume` or `retry` redoes it, and the brief is never written from a partial board. Any placeholder is named in the warnings.
- **The person chooses** the tier, the ending (`--outcome`), whether there is another round and on which direction. The tool may mention an option (in `board` output, the warnings or `continue_usage`), in fixed words and names from this build, never with text from the request, never in `prompt.md` and never with a `--direction` filled in.
- **Token tracking** is never optional and never removed. Every API call is recorded, also one that failed or was cancelled after the stream started: in a run it goes to `usage.jsonl` (marked `partial`). `agents generate` has no run and only prints its tokens; a failed call there prints none yet, which is a gap to fix, not a pattern to copy.

## Do not add without discussion

- A hosted service, web app, database, account system or Supabase. The hosted version was removed on purpose.
- A provider other than Anthropic in API mode.
- A test framework beyond `node:test`, or a root `package.json`.
