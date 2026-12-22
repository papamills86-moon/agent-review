# agent-review-board

The review board as a command-line tool. A board of expert reviewers reads an idea, spec or change, and the result is one prompt a coding agent can execute: requirements, guardrails, a plan, acceptance criteria, assumptions to check and open questions.

It runs two ways:

- **With your own Anthropic key** (`run`): this tool calls the API and prints the prompt.
- **Inside a coding agent** (`start` / `next`): this tool calls no model. The agent answers each step with its own model. This is what the skill in [`skills/agent-review`](../../skills/agent-review/SKILL.md) uses, and that copy of the script is built without any model client.

Nothing is hosted. There is no account, no server and no database: configuration and your own reviewers live in your user config folder, and each run is a folder in the project you run it from.

## Install

Node.js 20 or newer. Until the package is published, install from a clone:

```bash
git clone https://github.com/papamills86-moon/agent-review.git
cd agent-review/packages/agent-review
npm install        # also builds dist/agent-review-board.mjs
npm link           # puts agent-review-board on your PATH
agent-review-board doctor
```

The build is one file with no runtime dependencies, so `node dist/agent-review-board.mjs ...` works without `npm link` too.

## Your key

The key is read on your machine and sent only to the Anthropic API. It is never written to a run folder, printed or logged; everything the tool writes or prints passes through a filter that masks key-shaped strings (Anthropic, other `sk-` keys, Google, GitHub), and your own reviewer files are masked before they reach a model. The filter is a pattern match, not a guarantee: a secret in a shape it does not know passes through, so keep secrets out of ideas and reviewer files. It errs toward hiding, so in an idea a name such as `flask-` followed by 32 random characters is masked too. The folders the tool itself works in (the project folder, the runs folder, its own script) are never rewritten, whatever they are called. The first match wins:

1. `ANTHROPIC_API_KEY` in the environment.
2. `anthropic.apiKeyCommand` in your config: a command that prints the key, such as a keychain lookup. Preferred for everyday use.
3. `anthropic.apiKey` in your config (the tool warns if the file is readable by other users).
4. The SDK's own lookup: `ANTHROPIC_AUTH_TOKEN`, then a profile from `ant auth login`.

`agent-review-board config init` writes a starter config (mode 600) with a key command for your platform:

| Platform | Example `apiKeyCommand` |
|----------|-------------------------|
| macOS | `security find-generic-password -s anthropic-api-key -w` (store it with `security add-generic-password -s anthropic-api-key -a "$USER" -w`) |
| Linux | `secret-tool lookup service anthropic-api-key` |
| 1Password | `op read op://Private/Anthropic/credential` |
| Windows | `powershell -NoProfile -Command "(Get-Secret -Name anthropic-api-key -AsPlainText)"` |

Use a key with a spend limit set in the Anthropic Console. `doctor` shows which source the key came from (masked) and makes one free API call to confirm the key is accepted; that call does not prove the account has credit.

Only your user config can set the provider, the models, the base URL or the key lookup. Nothing in a project folder can, so a cloned repository cannot point your key at another server or pick an expensive model.

## Use

```bash
agent-review-board board "Shareable weekly meal plans for our recipe app"   # free: which reviewers would sit
agent-review-board run "Shareable weekly meal plans for our recipe app"     # review and write the prompt
agent-review-board run --file idea.md --out prompt.md
```

`run` refines the idea, asks up to three follow-up questions when you are on a terminal (Enter skips one), picks the board, runs the reviewers in parallel, writes the board's verdict and then the coding-agent prompt. The prompt goes to standard output and to `prompt.md` in the run folder; progress, token counts and the estimated cost go to standard error.

| Flag | Effect |
|------|--------|
| `--title "<a few words>"` | Name the run folder yourself (`run` and `start`). Without it the folder is named from the idea's own first telling words |
| `--outcome prompt\|ideation` | What the run ends in: a coding-agent prompt (default), or an ideation report for you (see below) |
| `--tier quick\|standard\|deep\|auto` | How much review the idea gets (default `standard`, or `tier` in your config); see the tiers table in the [project README](../../README.md#how-much-review-tiers) |
| `--no-enhance` | Skip the refine-and-ask step and review the idea as written |
| `--ask` / `--no-ask` | Ask the follow-up questions or carry them into the prompt as open assumptions (default: ask when on a terminal) |
| `--include ids`, `--exclude ids` | Force reviewers on or off (comma-separated; Security cannot be excluded) |
| `--project-agents` | Also use reviewers from `./.agent-review/agents/` |
| `--synthesis-effort low\|medium\|high\|xhigh\|max` | How hard the model thinks while writing the prompt (default medium). It does not change the ideation report |
| `--json` | Print a JSON summary instead of the prompt |
| `--concurrency N` | Parallel calls (default 5; lower it if a new key hits rate limits) |

Other commands:

| Command | What it does |
|---------|--------------|
| `resume <run>` | Continue a run that stopped (Ctrl-C, a bad key, no credit, a network failure). Finished calls are never repeated |
| `regenerate <run> [--outcome prompt\|ideation]` | Write the run's ending again from the same reviews, or its other ending: one call, and the old file is kept in `history/` |
| `continue <run> [--direction N] [--note "..."]` | Another round: a new run from a finished one (see below) |
| `answer <run> --file answers.json` | Answer a waiting run's questions (a JSON array of strings), then `resume` |
| `runs list`, `runs show <run>` | Past runs, with per-phase tokens and cost |
| `agents list`, `agents show <id>` | The built-in reviewers and yours |
| `agents add <file.md>`, `agents remove <id>` | Manage your own reviewers |
| `agents generate "<profession>" --why "..." --save` | Have a model write a reviewer for you (one small paid call) |
| `config init\|show\|path`, `doctor` | Set up and check |

`<run>` is a run folder, its id, or `last` (the newest run, ignoring any dated in the future or dated later than its own `run.json` file, which is what a run folder that came with a cloned repository looks like; a run folder dated in the past that arrives later with a pull can still be the newest, so name your run by id in a repository you do not trust). Exit codes: 0 done, 1 failed, 2 bad usage, 3 waiting for answers, 4 blocked by the input safety screen. The harness commands (`start`, `next`, `retry`, and `answer` for a run made with `start`) print JSON and exit 0 whenever it names a next step; a refusal (a symbolic link, a run folder this tool did not write) is JSON too, with `status: "failed"` and exit 1.

When a model call keeps failing for a reason that may pass (network, rate limit, overload, timeout), the run stops instead of writing the prompt from a partial board; `resume` tries those calls again and keeps everything that finished. Ctrl-C works the same way, at a question too. Unknown or conflicting `--include` and `--exclude` ids are refused before anything is created or paid for. A failure that another try cannot fix (every reviewer declined or gave nothing readable, a reviewer the board needs is gone) says so and does not point you at `resume`; in the harness JSON such a step has `retryable: false` and no `retry_command`. If the model declines to write the coding prompt, `resume` asks it again.

### An ideation report instead of a prompt

```bash
agent-review-board run --outcome ideation "Something like a habit tracker, but for teams"
agent-review-board regenerate last --outcome ideation      # from a finished run's reviews: one call
agent-review-board continue last --direction 2 --note "iOS only"   # another round, on one direction
```

For an idea that is too early to hand to a coding agent. Refine, questions, board, reviews and verdict are the same; only the last call differs. It writes `ideation.md` (and no `prompt.md`): where the idea stands, three to five directions with what each gives up and its size, the questions to decide first with who can answer each and a default, what the board would not accept, one small next step, and "Run this next", a request for the recommended direction. Code renders it from a checked shape through the same filters as the prompt (no pipe-to-shell commands, no credential-shaped strings, no links to hosts you did not write, citations only to reviewers that sat), and adds a fixed header saying it is not a coding prompt. There is no readiness word, plan or acceptance criteria.

You choose the ending; the tool never does. When a coding prompt comes back blocked or investigation only, one warning line says the report exists, and `regenerate <run> --outcome ideation` then writes it from the reviews you already paid for. A run folder can hold both files; `regenerate` without the flag rewrites whichever the run ended in last.

`continue <run>` starts the next round as a new run, next to the finished one, with `-2`, `-3` on the folder name when the title is the same. Its idea is built by code, with no model call: the report's "Run this next" text; or, with `--direction N`, the request the finished run reviewed, narrowed to that direction; in both cases followed by your `--note`. A run that ended in a prompt has no directions and continues on `--note` alone. The new run takes the usual flags (`--title`, `--outcome`, `--tier`, `--include`, `--exclude`, `--ask`), ends in a coding prompt unless you say `--outcome ideation`, and records the run it follows (`runs show`). It has no `--no-enhance`: part of its request was written by a model from reviewer text, so it always passes the input safety screen like any new idea. Read `idea.md` in the new run folder if you want to see exactly what it started from.

Continue only runs you created. A run folder is plain files and everything in it goes into the prompt, so a command never follows a symbolic link inside one, and a run's own `run.json` cannot turn on a project's reviewers: pass `--project-agents` again to `resume`, `regenerate`, `continue`, `answer` or `next` for a run that uses them (a run started with the flag refuses to pick its board without it, or when one of the project reviewers it started with is not loaded now). The commands the tool prints carry the flag only when you passed it yourself, never because a run folder asks for it. Project reviewers are read from `.agent-review/agents/` in the current folder, so continue such a run from the folder it was started in. The default runs folder is refused when `.agent-review` or `.agent-review/runs` is a symbolic link, because a cloned project can carry one; name the folder yourself with `--runs-dir` (or `AGENT_REVIEW_RUNS_DIR`) if you really keep runs elsewhere. A run you name by its own folder path is never looked up through the default folder, so it keeps working, and `doctor` reports the link instead of stopping. A run made by an earlier build with a different folder layout is refused with a message: start a new run.

Windows has not been tested. Printed commands use forward slashes and are quoted for PowerShell and Git Bash; a path that contains `$`, a backtick or `%` is not safe to paste into cmd.exe.

## Cost

Every call's tokens go to `usage.jsonl` in the run folder, including calls that failed or were cancelled after the response started (marked `partial`; their output count is what had been reported when they stopped, so it can be lower than the bill). The end of each run prints tokens and an estimated cost per phase (enhancement, review, final step) from a price table checked on 2026-11-29. Prices change; the estimate is not a bill.

Models come from the board's shared table: Haiku 5.5 for the reviewers and small steps, Sonnet 5.5 at effort low for the two verdicts, and Opus 5.5 for the coding prompt. The table's own setting for the coding prompt is effort low; this tool defaults to medium with a 32,000-token cap (64,000 at `xhigh` or `max`). From earlier token counts a run should cost roughly $0.25 to $0.40 at medium and about $0.18 at `--synthesis-effort low`. Those figures are estimates, not measurements; the end-of-run line shows the real numbers.

The ideation report is written by Sonnet 5.5 at effort low with a 6,000-token cap (`models.ideation` in the config changes it), so a run that ends in a report skips the Opus call, which is most of a normal run's cost. From the price table that last call should come to a few cents; that too is an estimate, and whether Sonnet's report is as good as Opus's has not been compared on live runs.

## Where files live

| What | Where |
|------|-------|
| Config | `$AGENT_REVIEW_HOME/config.json`, else `$XDG_CONFIG_HOME/agent-review/`, else `%APPDATA%\agent-review\` on Windows, else `~/.config/agent-review/` |
| Your reviewers | `agents/` next to the config |
| A project's reviewers | `.agent-review/agents/` in the project (used only with `--project-agents`, or `projectAgents: true` in your config) |
| Runs | `.agent-review/runs/<id>/` in the folder you run from (`--runs-dir` or `AGENT_REVIEW_RUNS_DIR` to move them). The id is the date and a short title, such as `2026-12-01-task-manager-teams`: at most four words and 24 characters, taken from `--title` or from the idea, with `-2`, `-3` added when the name is taken that day. Every run folder gets its own `.gitignore` of `*` (and `runs/` gets one when it has none), so runs stay out of git unless you delete those files |

A run folder holds the idea, every task and answer, the board, the reviews, the verdict, and its ending: the brief and `prompt.md`, or the report and `ideation.md`, or both. Delete a run folder to delete everything about that run.

## Reviewers

When a request of some length (40 words or more) seats only the four always-on reviewers, `board` and the end of a run say so in one line: the board may have no reviewer for that field. It is a hint, computed from the request and the board with no model call and nothing stored, and it never changes the board. Add a reviewer of your own if you want that field covered.

A reviewer is a Markdown file with an id, a name and tags, then its instructions. Ids the board uses for its own steps or sources (`verdict`, `synthesis`, `user`, `compress` and a few more) are refused. The format is in [`skills/agent-review/references/reviewers.md`](../../skills/agent-review/references/reviewers.md). A custom reviewer is eligible when two of its tags appear in the request and takes a seat only if one is left after the built-in reviewers that qualify; `--include` always seats it. Custom reviewers cannot take a built-in id, and the coding prompt trusts them less than the built-in board. A project's reviewers are off by default because a cloned repository should not get to put text in front of the board, or in front of a coding agent's subagents, without your say.

## Development

```bash
npm run typecheck
npm test            # node:test through tsx, with a mock model; no network
npm run build       # dist/ and the skill's copy of the script
npm run check:board # five offline scripts over src/board (selection, prompts, parsing, the brief, the ideation report); plain Node 22.18+
npm run check       # all of the above, plus a check that the committed skill script is current
```

`AGENT_REVIEW_PROVIDER=mock` swaps in canned answers, so you can run the whole flow with no key and no network.

The reviewers, board selection, model table, prompts and parsing live in `src/board/`, and the rest of the package reaches them only through `src/core/board.ts` and `src/core/board-limits.ts`. After any change under `src/`, run `npm run build` and commit `skills/agent-review/scripts/agent-review.mjs`; `npm run check` fails until you do.
