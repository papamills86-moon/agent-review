# Contributing

Thanks for looking. This is a one-person project, so small, focused pull requests get reviewed fastest. For anything larger than a fix, open an issue first and say what you want to change.

## Where things live

| You want to change | Edit | Not |
|--------------------|------|-----|
| What the board does: reviewers, board selection, prompts, parsing, the model table | `packages/agent-review/src/board/` | anywhere else in the package (`src/` imports these files only through `src/core/board.ts` and `src/core/board-limits.ts` and never copies them) |
| The command-line tool, run folders, key handling, the skill's script | the rest of `packages/agent-review/src/` | `skills/agent-review/scripts/agent-review.mjs` (it is built, never edited by hand) |
| What the skill tells an agent to do | `skills/agent-review/SKILL.md` | |

Adding a built-in reviewer has its own steps and checks: see [design/adding-a-reviewer.md](design/adding-a-reviewer.md).

The files in `src/board/` must stay portable: no Node, network or npm imports, `.ts` import extensions, and only syntax that Node's type stripping accepts (no enums, namespaces or parameter properties). No check catches a `node:` import or `process.env` there, so look for them yourself.

## Before you open a pull request

Node.js 22.18 or newer. Nothing here calls a model or needs a key.

```bash
cd packages/agent-review
npm install
npm run check                      # board checks (selection, prompts, parsing), typecheck, tests, and "the committed skill script is current"
```

After any change to `packages/agent-review/src/`, rebuild and commit the skill's script, or the last check fails:

```bash
cd packages/agent-review
npm run build
git add ../../skills/agent-review/scripts/agent-review.mjs
```

To try the whole flow with canned answers and no key:

```bash
AGENT_REVIEW_PROVIDER=mock node dist/agent-review-board.mjs run "an idea"
```

## Ground rules

- Never commit a real key, also not in a test. Tests use made-up strings in a key's shape.
- The skill's script must not gain a network call, a key lookup or a new Node module. `build-guard.mjs` refuses the build for the files, modules and names it lists, but not for a plain read of an environment variable or a file, so check that yourself. Do not loosen the guard to make a change pass.
- Token usage is recorded for every model call. A change to the call path keeps that.
- Security problems go through private reporting, not an issue: see [SECURITY.md](SECURITY.md).

By sending a pull request you agree that your contribution is released under this repository's license.
