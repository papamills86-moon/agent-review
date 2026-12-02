# Spec: continued ideation as a second way to end a run

Status: built on 2026-12-02 (`src/board/ideation.ts`, `--outcome`, `continue`). The maintainer chose continued ideation as the first alternative outcome on 2026-12-01 ([run-outcomes.md](run-outcomes.md) compares it with the others), and on 2026-12-02 asked for it to be built together with a way to take a run another round. What was built differs from the text below in the places listed under "As built"; the rest stands.

## As built

- **The four open questions were settled by their defaults**: the verdict's model at low effort writes the report (role `ideation`, 6,000-token cap); a run folder may hold both endings, each written on request by `regenerate --outcome`; "Run this next" exists and is rendered as a quoted block; the flag is `--outcome ideation`.
- **`continue <run>` is new.** The spec stopped at "text for the person to start a new run with". The maintainer wanted the next round to be one command, so `continue` creates a new run whose idea is built by code from the finished one: the report's "Run this next" text, or the reviewed request narrowed to `--direction N`, followed by `--note`. No model call. Rule 2 still holds in the form that matters: the tool never starts that run by itself, and nothing it prints picks a direction. Rule 3 is enforced by leaving `--no-enhance` off the command, so the model-written part of the new idea always passes the safety screen.
- **A trade-off `continue` brings.** In the new run the idea text counts as the person's own words (it sets scope, and its links are allowed in the prompt), although a model wrote part of it from reviewer text. What stands between an injected review and the next round's request: the report's filters, the safety screen of the new run, and the person, who is shown `idea.md` before the round is paid for. That is the same exposure as pasting "Run this next" by hand, made one step shorter.
- **The usage phase is "final step"** for both endings, as specified; lines written by earlier builds as "coding prompt" are counted under it.
- **Shape names** differ slightly from the table: `standing`, `directions[]` (`name`, `what`, `gives_up`, `size`, `sources`), `recommended` with `recommended_reason`, `decide_first[]` (`question`, `who`, `default_answer`), `not_accepted[]`, `next_step`, `run_next`, `discarded_input[]`. A report with fewer than three directions is kept and a warning says so; one with none is asked for again.
- **Not done: the paid comparison.** No live call has been made with the new prompt. Whether the report is any good, and whether Sonnet is enough, still takes the paid runs named under "Checks".

## What it is

A run that ends in `ideation.md` instead of `prompt.md`: a document for the person, about an idea that is not ready to hand to a coding agent. It says which directions the idea could take, what each costs, and what has to be decided before a coding prompt is worth writing.

It is chosen by the person, per run. The default ending does not change.

## What the person does

```bash
agent-review-board run --outcome ideation "an idea"          # API mode
agent-review.mjs start --outcome ideation --idea-file ...    # harness mode
agent-review-board regenerate <run> --outcome ideation       # from a finished run's reviews, one call
```

`--outcome` takes `prompt` (default) or `ideation`. It is stored in `run.json` under `options.outcome`, rebuilt on read like every other field, and anything but those two words is refused.

`regenerate --outcome` matters most: a person whose run came back `blocked` or `investigation_only` can ask for the ideation report from the same reviews without paying for the board again.

## What they receive

`ideation.md`, rendered by code from a checked JSON shape:

| Section | Holds | Limit |
|---------|-------|-------|
| Where this stands | Two or three sentences: what the idea is and why it is not ready to build | 1 |
| Directions | Distinct ways to take the idea. Each: a name, what it is, what it gives up, how large it is (small, medium, large), which reviewers' points it answers | 3 to 5 |
| Decide first | Questions that change which direction is right, each with who can answer it (the person, a user, a test) and the default if nobody does | at most 6 |
| What the board would not accept | Assumptions or parts the reviewers pushed back on, with the source | at most 5 |
| Smallest next step | One thing to do or find out, small enough for a day | 1 |
| Run this next | A rewritten request for the direction the model recommends, ready to paste into a new run | 1 |
| Left out | Instructions found in the input and not followed | as today |

Fixed text added by code, as in the coding prompt: a header saying this is not a coding prompt and must not be handed to an agent as one, and the footer naming the reviewers and the verdict.

There is no plan, no acceptance criteria, no "How to work", no readiness word.

## What changes in the run

Refine, questions, board, reviews and verdict are unchanged. Only the last step differs:

- A new shared module beside the brief's: system prompt, shape template, `normalizeIdeation()`, `renderIdeation()`. It reuses the brief's input builder (`buildUserMessage()`), fencing (`tagSuffix()`), and the item filters of `postProcess()`: no pipe-to-shell commands, no credential-shaped strings, no links to hosts the person did not write, invisible characters stripped, citations limited to reviewers that were on the board.
- The pipeline's last stage picks the task by `options.outcome`. Its answer is stored as `synthesis/ideation.json`; a declined or unreadable answer is handled exactly as the brief's is.
- A new model role, `ideation`, in the model table: the verdict's model at low effort with a 6,000-token cap as the starting point, to be compared with the brief's model on the eval ideas before release.
- Usage: one `synthesis` entry in `usage.jsonl`, counted under the "coding prompt" phase renamed "final step" in the printed summary.
- The done step gains `outcome` and names the file it wrote. In harness mode the JSON carries `outcome: "ideation"` and `output_file`; SKILL.md's delivery step shows the document and does **not** offer to start building.

## Rules it must keep

1. **No new power.** The result is a file in the run folder. Nothing is written elsewhere, published or run.
2. **Never mistaken for a coding prompt.** `prompt.md` is not written in an ideation run, the header says what the file is, and SKILL.md never offers to build from it. "Run this next" is text for the person to start a new run with; the tool never starts that run itself.
3. **Untrusted input stays untrusted.** Same fencing and the same post-processing as the brief. "Run this next" is model-written text that would become a new request: it goes through the new run's safety screen like any other idea, and it is shown, never executed.
4. **The safety screen still blocks.** A blocked idea gets neither ending.
5. **Token tracking** on the one new call path.
6. **The tool never picks the ending.** On a `defer` or `reject` verdict it may add one warning line naming the flag. The person decides.

## Checks

- Offline: shape normalisation (missing and wrong-typed fields, limits), rendering, the filters on every text field, and that an injected "ignore the above" in a review lands in "Left out".
- Package tests: a mock run with `--outcome ideation` in both modes ends in `ideation.md` with no `prompt.md`; `regenerate --outcome ideation` on a finished run makes exactly one call; an unknown outcome is a usage error; a run folder whose `run.json` names another outcome is refused.
- The skill build guard still passes (no new module).
- Not coverable offline: whether the report is any good. That takes paid runs on `05-vague-one-liner` and on the roster-expansion idea, read by a person.

## Open questions

1. Model for the report. Default: the verdict's model, low effort.
2. Should `regenerate` be able to produce both files for one run? Default: yes, each on request; a run folder may hold both.
3. Should "Run this next" exist at all? It is the most useful section and the only one that feeds text back into the tool. Default: keep it, shown as a quoted block.
4. Word for the flag. Default: `--outcome ideation`. Alternative: a separate `ideate` command.

## Size

Not small. A new shared module with its own prompt and shape (the brief's is about 1,000 lines; this would be perhaps a third), a new model role, a branch in the pipeline's last stage and in `regenerate`, a flag through both entry points and `run.json`'s field-by-field reader, new output in both modes, SKILL.md changes, and tests for each. Roughly two to three days with the review rounds this code base has needed, and the prompt cannot be judged without paid runs. It should be its own pull request, after the shared modules have moved, and after one board run on this spec.
