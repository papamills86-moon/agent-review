# Design note: what a run could end in besides a coding-agent prompt

Status: comparison only. The maintainer chose A, continued ideation, on 2026-12-01; its spec is [continued-ideation-spec.md](continued-ideation-spec.md). Continued ideation was built on 2026-12-02; the other three are not, and in this round an outcome exists only as a document: none of them may write to a repository, publish or deploy.

## Where a run ends today

Refine the idea, pick the board, review, verdict, then one brief for a coding agent (`prompt.md`). The last step is the expensive one: one Opus call that reads every review. Everything before it is small calls. The person asked to "explore other actions besides providing a coding agent prompt, perhaps continued ideation or something different entirely" and chose nothing, so this note compares four candidates and recommends one.

Costs below are relative to today's run, because per-run cost has not been measured with a live key. As a rough guide from the price table (checked 2026-11-29), the final brief is most of a run's cost and the reviews are a small part.

## The candidates

### A. Continued ideation: an options-and-questions report

- **What the person receives.** `ideation.md`: three to five distinct directions the idea could take, each with what it would cost and what it gives up; the open questions grouped by who can answer them; the assumptions the board would not accept; and a suggested next request to run. No plan, no acceptance criteria, no "how to work" rules.
- **When it fits.** The idea is early. Today such a run ends in a brief marked `blocked` or `investigation_only`, which is a coding prompt apologising for itself.
- **What it reuses.** Refine, board, reviews and verdict unchanged. The reviewers already write questions with defaults, and the Scope Cutter already separates the first version from the rest. Only the last step differs: a different system prompt and a smaller shape, rendered by code as today.
- **Cost per run.** Lower than today if it replaces the brief (a shorter output from the same kind of call, and Sonnet would likely do). The same as today plus a small call if it is added beside the brief.
- **Risk.** Low. It is a document for a person. The injection rules that guard the brief (fenced input, links and commands filtered after the model) apply as they are.

### B. A decision memo: go, change or stop

- **What the person receives.** One page for whoever decides whether to build: the verdict in plain words, the three risks that matter, the conditions, what it would cost to run, and what was not reviewed.
- **When it fits.** The person running the board is not the person approving the work.
- **What it reuses.** Nearly everything already exists in the verdict (`rationale`, `required_actions`, `open_questions`, `overall_risk`). It could be rendered by code from the verdict and the reviews with no extra model call.
- **Cost per run.** If rendered by code: nothing beyond the reviews and the verdict, so a run that stops here skips the most expensive call.
- **Risk.** Low. The weakness is value: it restates the verdict, which the tool already prints.

### C. Issues instead of one prompt

- **What the person receives.** The brief split into tickets: one per requirement or plan step, each with its acceptance criteria and guardrails, as Markdown files or JSON that an issue tracker can import.
- **When it fits.** The work is too large for one agent session, or a team works from a tracker.
- **What it reuses.** The whole run including the brief; the split is code over `brief.json`. No model call.
- **Cost per run.** The same as today.
- **Risk.** Medium, and not from cost. A brief is written to be read whole: the guardrails and stop conditions apply to every step. Split into tickets, a ticket can be picked up without them. Each ticket would have to repeat the hard rules, and creating issues in a real tracker is a write to an outside system, which this round rules out. Files only.

### D. A test plan

- **What the person receives.** The acceptance criteria as a standalone checklist, grouped by main path, empty state, error state and permissions, with how to verify each.
- **When it fits.** The code already exists and the question is whether it is right.
- **What it reuses.** The QA Lead already writes "Given, when, then, verify by" findings on every board. Rendered by code from the reviews, or from `brief.json` when a brief exists.
- **Cost per run.** Nothing extra.
- **Risk.** Low. It is also the least new: the brief already has an acceptance-criteria section.

## Side by side

| | A. Ideation report | B. Decision memo | C. Issues | D. Test plan |
|---|---|---|---|---|
| New for the person | Yes: nothing today helps an early idea | Little: restates the verdict | Format only | Little: a section of the brief |
| Extra model call | One, replacing or beside the brief | None | None | None |
| Cost against today | Lower when it replaces the brief | Much lower | Same | Same |
| New trust question | None | None | Hard rules must travel with every ticket | None |
| Work to build | New prompt, shape, renderer, checks | A renderer | A splitter and a format choice | A renderer |
| Asked for by the person | Yes, by name | No | No | No |

## Recommendation

Specify **A, continued ideation**, first, as a separate ending the person chooses (`--outcome ideation`, default unchanged), not as something the tool switches to on its own. Three reasons:

1. It is the one the person named.
2. It is the only candidate that serves a case the tool handles badly today: an idea too early for a coding prompt. The dogfood run that produced this note was such an idea, and its brief was mostly open questions and deferred parts.
3. It reuses everything up to the verdict, costs less than a brief when it replaces one, and adds no power: the result is a file for a person to read.

B and D are cheap enough to add later as renderers over what a run already holds, if anyone asks. C should wait until someone has a real tracker to target, and then starts as files.

One rule to carry into any of them: a new outcome gets no ability the coding prompt lacks. It is rendered by code from a checked shape, passes the same post-processing (no pipe-to-shell commands, no links to hosts the person did not write, no credential-shaped strings), and never writes outside the run folder.

## Decisions for the maintainer

1. **Which outcome first?** Default: A.
2. **Does ideation replace the brief or sit beside it?** Default: replace, chosen by a flag. Beside doubles the cost of the last step.
3. **Should the tool ever choose the ending itself**, for example ideation when the verdict is `defer`? Default: no. It may suggest the flag in the warnings; the person picks.
4. **Which model writes the ideation report?** Default: the verdict's model at low effort, to be compared with the brief's model on the test ideas before it ships.
5. **Is "something different entirely" still wanted?** This note stays inside "documents a person reads". Anything that acts (opening issues, starting a coding agent) is a different kind of feature with a different risk, and should get its own board run.
