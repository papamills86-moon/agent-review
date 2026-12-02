// Entry point for the copy that ships inside the skill folder. It has no model
// client and no reader for the user's config file: the coding agent running
// the skill supplies the model, so this script never reads an API key and
// makes no network connections.
import { cmdContinueHarness, cmdRegenerateHarness } from "./commands-harness.ts";
import { dispatch, report } from "./main.ts";
import { VERSION } from "./version.ts";

const SKILL_HELP = `agent-review (skill build) ${VERSION}

Runs the review board inside a coding agent. This build calls no model and
reads no key: the agent answers each task file with its own model.

  start [--title "a few words"] [--file idea.md] [--tier quick|standard|deep|auto]
        [--no-enhance] [--no-ask] [--include ids] [--exclude ids]
        [--project-agents] [--runs-dir DIR] [--outcome prompt|ideation]
                                                Create a run; prints the first step as JSON
                                                --tier: how much review (default standard).
                                                quick: safety screen only, 5 reviewers.
                                                deep: a full board of 7. auto: picked from
                                                the idea's text, no model call
                                                --outcome ideation ends in a report for the
                                                person (directions, what to decide first)
                                                instead of a coding prompt
  next <run> [--project-agents]                 Read written answers; prints the next step
  answer <run> --file answers.json | --skip     Record the person's answers to the questions
  retry <run>                                   Give the unfinished steps of a failed run fresh tries
  regenerate <run> [--outcome prompt|ideation]  Write the run's ending again from the same reviews,
                                                or its other ending (one task, no new reviews)
  continue <run> [--direction N] [--note "..."] [--outcome ...] [--tier ...] [--title "..."]
                                                Another round: a new run from a finished one. Starts
                                                from the report's "Run this next" request, or from
                                                direction N of the report, plus the person's note
  board "<idea>" [--tier ...]                   Preview the tier and which reviewers would sit
  agents list | show <id> | add <file.md> | remove <id> | path
  runs list | show <run>
  doctor

<run> is a run folder, its id, or "last". Runs live in ./.agent-review/runs/,
in a folder named by the date and --title (two to four words for the idea).
start, next, answer, retry, regenerate and continue print one JSON object, also when
they exit 1 (failed) or 4 (blocked); the commands in it carry the flags the
run needs, and a failed step has retry_command only when a retry can help.
board, agents, runs and doctor print plain text.
`;

dispatch(process.argv.slice(2), { help: SKILL_HELP, regenerate: cmdRegenerateHarness, continue: cmdContinueHarness }).then(
  (code) => {
    process.exitCode = code;
  },
  (e: unknown) => {
    process.exitCode = report(e);
  },
);
