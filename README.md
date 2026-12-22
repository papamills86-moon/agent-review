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

The plugin declares no version, so it follows this repository's commits: `/plugin marketplace update agent-review` (or turning on auto-update for the marketplace under **Marketplaces** in `/plugin`) brings in the latest.

**Claude Code, declared in a repository.** Commit this as `.claude/settings.json` in a repository (merge it into the file if there is one) and everyone who works there gets the marketplace registered, with auto-update on, once they trust the folder:

```json
{
  "extraKnownMarketplaces": {
    "agent-review": {
      "source": { "source": "github", "repo": "papamills86-moon/agent-review" },
      "autoUpdate": true
    }
  },
  "enabledPlugins": {
    "agent-review@agent-review": true
  }
}
```

This does less than it looks like, on purpose: Claude Code does not let a repository install a plugin on someone's machine by itself.

- **On your own machine**, the file registers the marketplace but does not fetch the plugin. Run this once per clone. From then on it loads at startup, and the marketplace is registered with auto-update on (an update arriving that way has not been watched happen yet):

  ```bash
  claude plugin install agent-review@agent-review --scope project
  ```

- **In Claude Code cloud sessions** (claude.ai/code), the file does nothing: a cloud session does not add the marketplaces a repository declares. Either add the plugin to your claude.ai account, or put these two lines in your cloud environment's setup script, which installs the current version from GitHub when each session starts (the commands were run in a cloud container and the skill loaded in the next session there; running them from a setup script has not been tried):

  ```bash
  claude plugin marketplace add papamills86-moon/agent-review || true
  claude plugin install agent-review@agent-review || true
  ```

This repository carries the same `.claude/settings.json`, so a session here loads the published skill from `main`, not the copy in your working tree.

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
| Claude Code | The full flow was run from the skill's script, by Claude Code following SKILL.md, to a finished prompt. The plugin passes `claude plugin validate`. Adding the marketplace from GitHub and installing it (2026-11-30, Claude Code 2.1.333 on Linux) puts the skill in place, its script runs, and a new session lists the `agent-review` skill and picks it for a review request. A copy of the skill folder placed by hand also runs |
| Codex, GitHub Copilot (CLI and VS Code), Cursor, Gemini CLI, OpenCode, goose, Amp, Zed, Devin/Windsurf, Cline, Kilo | Not tried. Each vendor's current docs say it reads `SKILL.md` folders from the paths above and can run scripts |
| claude.ai chat and Claude Desktop chat | Not supported yet: whether the chat sandbox has Node 20 is not documented |
| Aider | Has no skill support |

## What a run looks like

1. **Refine.** Three specialists read the idea (clarity, intent, an input safety screen) and a fourth merges them into a refined request with up to three questions for you. Skip with `--no-enhance`.
2. **Pick the board.** Four reviewers always sit: Security, QA, Scope Cutter, and Platform and Run Cost. Others join when the request mentions their area (databases, rollout of a live app, APIs, front end, LLM features, compliance, app store policy, mobile apps, accessibility, performance, payments, developer tools, and beyond the code: flow and wording, privacy and telemetry, licences and legal terms, support and operations, metrics and experiments; `agents list` shows all of them): six seats for an idea, seven when the request contains code. This step is free and deterministic; `board "<idea>"` previews it.
3. **Review.** The reviewers work in parallel, each through its own lens, then a verdict merges them.
4. **Write the prompt.** One brief for a coding agent, reconciled across the reviews, with fixed rules that code adds after the model: never deploy or migrate a remote system, never run downloaded code, stop and report when an assumption is false.

### How much review: tiers

`--tier` on `run`, `start`, `continue` and `board` sets how much review an idea gets. Without it a run is `standard`, which is the flow described above.

| Tier | Refine step | Board | Verdict and prompt, with your own key | Tasks inside a coding agent |
|------|-------------|-------|----------------------------------------|-----------------------------|
| `quick` | The input safety screen only: no rewrite, no questions | 5 seats: the four always-on reviewers and the best-matching specialist | The prompt is written by the verdict's model (Sonnet 5.5, effort medium) | About 7 |
| `standard` | Full | 6 seats for an idea, 7 for code | Opus 5.5 writes the prompt at effort medium | 12 to 16 |
| `deep` | Full | 7 seats | Verdict at effort medium, prompt at effort high | 13 to 17 |
| `auto` | Picks one of the three from the idea's text, with no model call: `quick` for a request under 25 words with no code and at most one matching specialist, `deep` when four or more specialists match, otherwise `standard`. The tier and the reason are printed, and `board --tier auto "<idea>"` previews the pick for free | | | |

What a tier never does: turn the safety screen off (only your own `--no-enhance` skips it), change who is always on the board, or replace a model you set yourself (`models.synthesis` in your config and `--synthesis-effort` come after the tier). `"tier": "auto"` in the config makes it the default for new runs with your key.

Where the money goes, with your own key: the reviewers run on the smallest model and together cost about half a cent, while the prompt is about four fifths of a standard run. So the tiers differ mostly in the model and effort that write the prompt, not in the number of reviewers. Estimated from the real prompt sizes with assumed answer lengths (not measured against the API): about $0.14 for `quick`, $0.32 for `standard` and $0.50 for `deep`. Every run prints its real token counts and cost at the end, so one run per tier on your own idea gives you true numbers. Inside a coding agent the cost is the agent's own usage, and there a tier changes the number of tasks.

The thresholds `auto` uses are guesses. Its known weak spot: a vague one-liner is what the clarifying questions are for, and it is also what `auto` sends to `quick`, which asks none. The prompt still lists what it assumed.

### When the idea is too early for a prompt

A run can end in an ideation report instead, if you ask for it (`--outcome ideation`, or tell your agent you want to explore the idea rather than build it). The same board reviews the idea, and the last step writes `ideation.md` for you instead of `prompt.md` for an agent: three to five directions the idea could take with what each gives up and how large it is, the questions to settle first and who can answer them, what the board would not accept, one small next step, and a request for the recommended direction. It is cheaper than a prompt (a smaller model and a short answer), and `regenerate <run> --outcome ideation` writes it from a finished run's reviews without running the board again.

`continue <run>` then takes it another round: a new run that starts from the report's suggested request, or from the direction you pick (`--direction 2`), plus anything you add (`--note "..."`). The tool never starts a round on its own and never picks the ending for you; a prompt the board held back only says, once, that the report exists.

A tier applies to a run with either ending: it sets the refine step, the board and the verdict as in the table above. The report itself is written the same way at every tier. A `continue` round does not inherit the tier of the run it follows; give it `--tier` if you want something other than the default.

Each run is a folder under `.agent-review/runs/` in the project (each run folder ignores itself in git) holding every step's input and output, so you can read why the prompt says what it says.

## Your own reviewers

Add a reviewer as a small Markdown file (an id, a name, tags and its instructions). See [skills/agent-review/references/reviewers.md](skills/agent-review/references/reviewers.md).

## Repository layout

| Path | What |
|------|------|
| `skills/agent-review/` | The skill: `SKILL.md`, a reviewer reference, and the bundled key-free script |
| `packages/agent-review/` | The CLI and the code the skill's script is built from |
| `packages/agent-review/src/board/` | The board itself: reviewers, board selection, model table, prompts and parsing |
| `.claude-plugin/` | Claude Code plugin and marketplace manifests |
| `.claude/settings.json` | Declares that marketplace and plugin for people working in this repository |
| `eval/ideas/` | Fifteen test ideas with the board each should get |
| `design/` | How to add a built-in reviewer, and design notes (each says at the top what is built) |

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md) for the checks to run before a pull request, and [SECURITY.md](SECURITY.md) for how to report a security problem in private.

## License

[MIT](LICENSE).
