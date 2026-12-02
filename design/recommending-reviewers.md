# Design note: recommending new expert reviewers based on use

Status: a second line was added to the hint on 2026-12-02 (see "Built-in reviewers that came close" below). The first signal is built (the maintainer said yes to it on 2026-12-01): `noSpecialistMatched()` and `COVERAGE_HINT` in `packages/agent-review/src/core/stages.ts`, printed by `board` and added to a finished run's warnings. Everything else in this note is design only. It was asked for by the board's review of the roster-expansion idea (2026-12-01), which approved hand-written reviewers and held this part back until a person decided.

## The problem

The built-in roster covers a fixed set of fields. When someone's idea is about a field no reviewer covers, the board seats the four always-on reviewers and nobody else, and says nothing about what it missed. The person asked for "a way to recommend the creation of new expert agents based on use".

## Fixed rules

These came out of the review and are not open in this design:

1. **Signals stay on the person's machine.** Nothing about what people ask is sent anywhere, counted centrally or pooled.
2. **A suggestion costs no model call.** It is computed from text the tool already has.
3. **A suggested reviewer is never seated or sent to a model until a person has read and approved it.** No path turns model-written or usage-derived text into a reviewer on its own.
4. **An approved reviewer is private to that person.** It lives in their own reviewer folder.
5. **Its text is untrusted, like any custom reviewer.** It is marked as custom on the board, masked like everything stored, and the coding prompt trusts it less than the built-in board.

Why this strict: a reviewer's instructions become instruction text in every later review it is seated on, and its findings flow into a prompt for a coding agent with shell access. Usage, meanwhile, is the person's unreleased ideas.

## What the tool already has

- `selectBoard()` returns `passed_over`: reviewers that qualified and got no seat, with their matched words.
- Every run folder holds the idea (`idea.md`, `request.md`) and the board (`board.json`). Run folders are local and already ignored by git.
- `agents generate "<profession>" --why "..."` has a model write a reviewer file and prints it; it is saved only with `--save`. `agents add <file.md>` saves a hand-written one. Both end in the person's own folder, and both refuse built-in and reserved ids.
- In the skill, the coding agent the person is already talking to can write a reviewer file when asked, and `agents add` validates it.

So the write-and-approve half exists. What is missing is the half that notices a gap.

## Proposed design: suggest only, per run, local

### The signal

A run has a coverage gap when the request is substantial and almost nothing on the roster recognised it. Concretely, after the board is picked:

- **No specialist seated.** The board is only the four always-on reviewers, and the request is longer than a one-liner (say, 40 words). The vague one-liner "an app for my band" is not a gap; a 200-word idea about warehouse robotics that seats nobody is.
- **Optionally, repeated terms.** Across the person's own past runs in this project, noun phrases that keep appearing in requests and match no built-in trigger and no custom tag. This needs reading old run folders, which today's rules treat as untrusted input, so it is the second step, not the first.

The first signal needs no stored state at all: it is a function of one request and one board. That is the version worth building first.

### What the person sees

One line after the board is printed, in both modes:

```
No specialist on this board matched your request. If a field is missing, you can add a reviewer for it:
  agent-review-board agents generate "<profession>" --why "<what it should catch>"      (one small paid call, prints a draft)
  or write one by hand: see references/reviewers.md
```

As built, the line is fixed text that names no command with a flag, and it reaches both modes the same way: as one entry in the finished run's `warnings`, which SKILL.md already tells the coding agent to relay. `board --json` carries `coverage: "always_on_only"`. SKILL.md tells the coding agent to mention it once and offer to draft a reviewer file. The draft is written by the harness's own model, which the person is already paying for, so the script still makes no call.

The tool does not name the profession. Guessing "you need a logistics expert" from text takes a model, and a wrong guess presented with confidence is worse than a plain "nothing matched".

### Built-in reviewers that came close

Added with the second reviewer batch (2026-12-02). When the hint fires, a built-in reviewer may still have found one weak word of its own in the request: a score of 1, where a seat takes 2. `closeReviewersHint()` names up to three of them in a second line, by name and id, reviewers of the `product` group first and then in roster order:

```
Built-in reviewers that came closest, each one matching word short of a seat: UX & Content Design (ux), Privacy & Data Use (privacy). If one of them fits, ask for it by its id and run it again.
```

The rules of the first line hold: no model call, nothing stored, never in `prompt.md`, never a change to the board, no command with a flag, and no text from the request (a name and an id come from the build; the matched word is not printed). A reviewer the person excluded is not suggested back.

Known limits. One weak word is thin evidence: "private" or "today" is enough, so the line is a list of candidates to consider, not a recommendation, and it says "came closest", not "missing". It fires only together with the first line, so a board with one specialist never gets it, although a second reviewer one word short may be just as relevant there. Whether it helps or nags is unmeasured.

### The approval step

Unchanged from today, and that is the point:

1. A draft exists only as text on screen or a file the person can open.
2. The person reads it and runs `agents add <file.md>` (or `agents generate ... --save`) themselves, or tells their coding agent to.
3. `parseReviewerFile()` validates it: id shape, no built-in or reserved id, no unknown fields, instructions under 8,000 characters, key-shaped strings masked.
4. From then on it is a custom reviewer: eligible when two of its tags appear, seated only if a seat is left after the built-ins that qualify, marked as custom in the verdict input and the brief.

The suggestion never writes into the reviewer folder, never passes `--save`, and never adds `--include` to a printed command.

### Where things are stored

| Thing | Where | Leaves the machine |
|-------|-------|--------------------|
| The gap signal for one run | Not stored; computed from the request and the board | No |
| Repeated-term counts (second step, if built) | A file in the user config folder, next to `agents/`, holding terms and counts, never request text | No |
| A draft reviewer | The screen, or a file the person chose | Only if they used `agents generate`, which sends the profession and the reason they typed to the model provider, as it does today |
| An approved reviewer | The person's own `agents/` folder | No |

### What it costs

Zero model calls for the suggestion. A draft through `agents generate` is one Haiku call the person starts on purpose (well under a cent at the prices in `PRICES_USD_PER_MTOK`). Seating the approved reviewer costs one reviewer call per run it sits on, inside the existing seat cap.

## Alternatives considered

- **Have a model name the missing experts after every run.** This is the old gap analysis, switched off in the hosted version because its recommendations led nowhere. It costs a call per run and produces instruction text nobody asked for. It could return as an opt-in command (`agents suggest <run>`), never as a default step.
- **Pool usage across all users to find missing experts.** Better signal, and it is how the built-in roster should eventually grow. It needs a server, consent, a retention rule and a decision about what a "usage signal" is when the usage is confidential ideas. The tool has no server now, on purpose. The honest substitute today is a GitHub issue template: "the board had no reviewer for my field".
- **Seat a suggested reviewer for one run to try it.** Rejected: that is model-written text reaching the board without a person reading it.
- **Share approved reviewers between people.** A project can already ship reviewers in `.agent-review/agents/`, off unless the person passes `--project-agents`. Anything wider is a shared pool, and anyone who can add to a shared pool can shape other people's boards.

## Risks

- **Nagging.** If the line prints on every short idea it becomes noise. The length threshold and "once per run" keep it down; whether 40 words is right is a guess until someone uses it.
- **A draft the person approves without reading.** The rules make approval a deliberate command, but cannot make anyone read. The draft should be short enough to read (the generator asks for two to five sentences).
- **Reading old runs.** The repeated-terms signal reads run folders, which can arrive with a clone. It must count only runs this machine created and treat every term as data: never print one as a command, never put one in a prompt.
- **Selection stays deterministic.** A suggestion must not change which reviewers sit. It reports on the board; it does not edit it.

## Recommendation

Build the first signal only: after the board is picked, when no specialist was seated on a request of real length, say so in one line and point at the existing way to add a reviewer. No stored state, no model call, no new write path. This is now built. It stays silent when the person shaped the board themselves (`--include`, or a specialist left off with `--exclude`) and when one of their own reviewers took a seat. Known limit: it fires only when nobody matched, so an idea in an uncovered field that happens to mention "database" seats the Database Architect and gets no hint.

## Decisions for the maintainer

1. **What counts as use?** Decided for now: one request and its board, nothing remembered. Counting terms across local runs stays unbuilt.
2. **May any signal ever leave the machine?** Default: no. If yes later, it needs explicit opt-in and a written retention rule first.
3. **Who approves, and who sees an approved reviewer?** Default: the person who ran the tool, and only them.
4. **Should the tool ever name the missing field itself?** Default: no; that takes a model call. An opt-in `agents suggest` command is the place for it.
5. **Is a missing built-in field a bug report?** If yes, add an issue template so gaps reach the roster without telemetry.
