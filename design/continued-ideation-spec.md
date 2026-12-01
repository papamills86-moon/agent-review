# Spec: continued ideation as a second way to end a run

Status: specification, not built. The maintainer chose continued ideation as the first alternative outcome on 2026-12-01 ([run-outcomes.md](run-outcomes.md) compares it with the others). The instruction was to build it only if the spec came out small. It did not: see "Size" at the end.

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
