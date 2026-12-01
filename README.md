# Agent Review Board

Describe what you want built. A board of expert reviewers (security, QA, scope, platform cost, plus the specialists your request calls for) reviews it, and you get back one prompt a coding agent can execute: the goal, scope, requirements, guardrails, a plan, acceptance criteria, assumptions to check, open questions and when to stop and ask.

It runs on your machine. There is no account, no hosted service and no database.

- **As a skill inside your coding agent.** The agent does the model work with its own model, so you need no API key. The skill's script makes no network calls and never reads a key.
- **As a command-line tool with your own Anthropic key.** See [packages/agent-review](packages/agent-review/README.md).

## Install the skill

The skill is the folder [`skills/agent-review`](skills/agent-review/SKILL.md). It needs Node.js 20 or newer on the machine.

**Claude Code**, as a plugin:

```
/plugin marketplace add papamills86-moon/agent-review
/plugin install agent-review@agent-review
```

**Any agent that reads Agent Skills**, with the cross-agent installer (it needs Node 22.20+ and asks which agents to install for). This command has not been tried against this repository yet; if it fails, copy the folder by hand as shown below:

```bash
npx skills add papamills86-moon/agent-review --skill agent-review
```

**By hand**: copy the folder into the skills folder your agent reads.

```bash
git clone https://github.com/papamills86-moon/agent-review.git
cp -R agent-review/skills/agent-review ~/.agents/skills/    # Codex, Cursor, GitHub Copilot, Gemini CLI, OpenCode, goose, Amp, Zed, Devin/Windsurf, Kilo
cp -R agent-review/skills/agent-review ~/.claude/skills/    # Claude Code (also read by Copilot, Cursor, OpenCode, goose, Amp and Cline)
```

Then ask your agent to review an idea, for example: "Run the agent review board on this: shareable weekly meal plans for our recipe app."

### Which agents this has been tried in

| Agent | Status |
|-------|--------|
| Claude Code | The full flow was run from the skill's script, by Claude Code following SKILL.md, to a finished prompt. The plugin passes `claude plugin validate`, and adding the marketplace from GitHub and installing it (2026-11-30) puts the skill in place, and its script runs. A copy of the skill folder placed by hand also runs |
| Codex, GitHub Copilot (CLI and VS Code), Cursor, Gemini CLI, OpenCode, goose, Amp, Zed, Devin/Windsurf, Cline, Kilo | Not tried. Each vendor's current docs say it reads `SKILL.md` folders from the paths above and can run scripts |
| claude.ai chat and Claude Desktop chat | Not supported yet: whether the chat sandbox has Node 20 is not documented |
| Aider | Has no skill support |

## What a run looks like

1. **Refine.** Three specialists read the idea (clarity, intent, an input safety screen) and a fourth merges them into a refined request with up to three questions for you. Skip with `--no-enhance`.
2. **Pick the board.** Four reviewers always sit: Security, QA, Scope Cutter, and Platform and Run Cost. Others join when the request mentions their area (databases, rollout of a live app, APIs, front end, LLM features, compliance, app store policy, mobile apps, accessibility, performance, payments, developer tools, and more; `agents list` shows all of them): six seats for an idea, seven when the request contains code. This step is free and deterministic; `board "<idea>"` previews it.
3. **Review.** The reviewers work in parallel, each through its own lens, then a verdict merges them.
4. **Write the prompt.** One brief for a coding agent, reconciled across the reviews, with fixed rules that code adds after the model: never deploy or migrate a remote system, never run downloaded code, stop and report when an assumption is false.

Each run is a folder under `.agent-review/runs/` in the project (each run folder ignores itself in git) holding every step's input and output, so you can read why the prompt says what it says.

## Your own reviewers

Add a reviewer as a small Markdown file (an id, a name, tags and its instructions). See [skills/agent-review/references/reviewers.md](skills/agent-review/references/reviewers.md).

## Repository layout

| Path | What |
|------|------|
| `skills/agent-review/` | The skill: `SKILL.md`, a reviewer reference, and the bundled key-free script |
| `packages/agent-review/` | The CLI and the code the skill's script is built from |
| `supabase/functions/_shared/` | The board itself: reviewers, board selection, model table, prompts and parsing, shared by everything above and by the web app |
| `.claude-plugin/` | Claude Code plugin and marketplace manifests |
| `src/`, `supabase/functions/*/`, `supabase/migrations/` | Legacy: the original hosted web app (React, Supabase Edge Functions). Nothing above needs it and there is no public instance. Running it means your own Supabase project and Anthropic key; see `CLAUDE.md` |
| `eval/ideas/` | Ten test ideas with the board each should get |
| `design/` | How to add a built-in reviewer, and design notes for things not built yet |

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md) for the checks to run before a pull request, and [SECURITY.md](SECURITY.md) for how to report a security problem in private.

## License

[MIT](LICENSE).
