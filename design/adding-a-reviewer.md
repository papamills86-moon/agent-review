# Adding a built-in reviewer

How the first batch of software specialties (mobile, accessibility, performance, payments, developer tools) was added, written so the next batch, or a field outside software, follows the same steps. The second batch (ux, privacy, legal, support, analytics: lenses on a software idea that are not about its code) followed them. Nothing here calls a model or needs a key.

A reviewer you only want for yourself does not need any of this: write a Markdown file and run `agents add` (see [skills/agent-review/references/reviewers.md](../skills/agent-review/references/reviewers.md)). This page is for reviewers that ship with the board.

## What a reviewer is

One entry in `REVIEWERS` in `packages/agent-review/src/board/reviewers.ts`. That file is the only place a built-in reviewer is defined; the command-line tool and the skill's script are built from it and never copy it.

| Field | Rule |
|-------|------|
| `id` | Lowercase, one word, letters and digits (`payments`, `devtools`). Not an existing id, and not a name the board uses for its own steps (`RESERVED_IDS` in `packages/agent-review/src/storage/agents-store.ts`). |
| `name` | The title shown on the board and cited in the verdict. Keep it under 28 characters so `agents list` stays aligned. |
| `tags` | Three to five words shown on the board. They do not seat a built-in reviewer; triggers do. |
| `default_on` | `false`. Four reviewers are always seated already, and each seat is a model call on every run. |
| `group` | `engineering` for how the software is built and run, `product` for what is built, for whom and under which obligations. (`core` is the four always-on reviewers.) Selection by triggers does not read it; it is there for anything that picks reviewers by kind, and the coverage hint lists `product` reviewers first. |
| `triggers` | The words that seat it. See below. |
| `system_prompt` | The lens. See below. |

## Before you write one

1. Check that the lens is not already covered. Run `agents list` and read the prompts of the nearest reviewers with `agents show <id>`. A new reviewer earns its place when it would write findings none of the existing ones would.
2. Check the id against people's own reviewers. A built-in id always wins: someone who already has a custom reviewer with the same id keeps their file, but it is skipped with a warning from then on. Pick a word people are unlikely to have used, and name the new ids in the release notes.

## Triggers: the words that seat it

`selectBoard()` in `selection.ts` scores every reviewer that is not always on: 2 for each `strong` term found in the request and 1 for each `weak` term. A score of 2 makes it eligible. Eligible reviewers then compete for the seats left after the four that are always on: two seats for an idea, three when the request contains code. Highest score wins; on a tie, more strong hits, then the earlier place in `REVIEWERS`.

That leaves three rules for writing triggers:

- **A strong term must be enough on its own.** Use a word or phrase that only someone asking about this field would write: `wcag`, `stripe`, `p95`, `react native`, `npm package`. One hit seats the reviewer when a seat is free.
- **Two weak terms are also enough, so no everyday word goes in `weak`.** `swift`, `blind`, `fast`, `price`, `library` and `cursor` were all left out of the first batch because a sentence about something else can hold two of them ("blind spots", "a library app"). If a word is needed, use the phrase that pins its meaning (`blind users`, `load time`) and make it strong.
- **List both the singular and the plural.** A term matches as a whole word, so `refund` does not match "refunds". Both forms count once. Hyphens and spaces match each other (`command-line` matches "command line"). A term written in capitals (`VAT`) matches only in capitals.

- **Check each strong term in its other senses.** Batch two moved `license`, `incident`, `error message` and `tooltip` to `weak` after "a driver's license upload", "an incident log for a building site" and "send the error message to Claude" seated the wrong reviewer.
- **Do not claim a field you do not review.** `etl` and `data pipeline` were taken out of the analytics reviewer: its lens is whether a number can be trusted, not how data is moved, and with them it took the seat of people's own data-engineering reviewers.

Add new reviewers at the end of `REVIEWERS`. On a tie the earlier reviewer wins, so a board that was seated before the new reviewer existed changes only when the new one scores higher.

## The prompt

Write it like the others: the title, then the lens in one or two sentences, then what to check. `REVIEWER_PREAMBLE` adds the output shape and the rule to never decline an input, so do not restate either.

- If the coding prompt should be able to pick out kinds of finding, give them prefixes (`"TARGET:"`, `"VERIFY:"`, `"STOP-IF:"`), as the Platform and Scope reviewers do.
- Say what belongs to another reviewer ("Leave pricing strategy to the Product Manager").
- End with what to answer when the lens does not apply: one short finding with `concern_level` "none". A reviewer that was seated by a stray word should cost little and say so.
- The reviewer sees only the request text, never the repository. Ask for assumptions to check, not facts about the code.
- Anything that touches a live system, real money or production data is a `STOP-IF:` for a human.

## Checks it must pass

Write these first and watch them fail.

1. **An idea that seats it.** Add `eval/ideas/NN-<name>.json` with an idea in the field, `expect.board_includes` naming the new id and `expect.board_excludes` naming the reviewers that must stay off. `what_good_looks_like` lists what a good coding prompt for that idea covers.
2. **Sentences that must not seat it.** In `packages/agent-review/scripts/check-selection.ts`, add to `nearMisses` the everyday sentences that use its words in another sense, and to `directHits` one plain sentence in its field.
3. **The boards that must not move.** The original ideas carry `expect.board_is`, the exact board in order. If one changes, either narrow the triggers or explain the change in the pull request.
4. **The refused ids.** Add the id to the list in the `reviewer files` test in `packages/agent-review/test/unit.test.ts`.

Then:

```bash
cd packages/agent-review
npm run check:board                # selection, prompts, parsing, the brief; needs no install
npm install
npm run build                      # rebuilds the skill's script from src/
npm run check                      # board checks, typecheck, tests, "the committed skill script is current"
git add ../../skills/agent-review/scripts/agent-review.mjs
```

Preview a board and run the whole flow with canned answers:

```bash
node dist/agent-review-board.mjs board "Add paid plans with Stripe and refunds"
AGENT_REVIEW_PROVIDER=mock node dist/agent-review-board.mjs run --no-enhance "Add paid plans with Stripe and refunds"
```

The mock run proves the reviewer is seated, reviewed, cited in the prompt's footer and recorded in `usage.jsonl`. It does not prove the prompt is any good: the mock answers are canned. Judging a new reviewer's findings takes a paid run with a real key, which a maintainer does by hand.

## What does not change

- The seat caps (`BOARD_CAP_IDEA`, `BOARD_CAP_CODE`, `MAX_REVIEWERS`), the four always-on reviewers, the reviewer model and its token cap. A larger roster means more competition for the same seats, not a larger board.
- How input and reviews are fenced as data, and how custom reviewers are marked and trusted less.
- Token tracking. A reviewer is one more `agent` call in the same path; nothing new to wire.

## What a larger roster costs

Nothing per run: the board is still six seats for an idea and seven for code, so a run makes the same number of reviewer calls. What grows is the competition. After batch two, twenty reviewers compete for the two specialist seats of an idea, and `board` lists the ones that matched and got no seat under "Passed over". A person who wants one of those names it with `--include`.

The word matcher runs every term of every reviewer over the request, so the roster's size is also its cost in time. `check:selection` ends with a timing check on long odd input; run it after adding a batch.

## A field outside software

The same steps apply. Two things to decide first, both of which are the maintainer's call:

- Whether reviewers for that field belong in the built-in roster at all, or in a set people opt into. Every built-in competes for the same two or three seats.
- Whether the four always-on reviewers still fit. Security, QA, Scope Cutter and Platform & Run Cost assume the result is a brief for a coding agent.
