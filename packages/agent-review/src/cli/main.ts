// Command dispatch shared by the full CLI (bin.ts) and the skill build (bin-skill.ts).

import { AgentFileError } from "../storage/agents-store.ts";
import { ConfigError } from "../storage/config.ts";
import { RunError } from "../run/store.ts";
import { ProviderError } from "../providers/types.ts";
import { BoardError } from "../core/stages.ts";
import { redact, shield } from "../core/redact.ts";
import { userConfigDir } from "../storage/paths.ts";
import { cmdAnswer, cmdNext, cmdRetry, cmdStart } from "./commands-harness.ts";
import { cmdAgents, cmdBoard, cmdDoctor, cmdRuns, type KeyCheck, type SubCommand } from "./commands-free.ts";
import { err, EXIT, out, printJson, UsageError } from "./util.ts";
import { VERSION } from "./version.ts";

export const FULL_HELP = `agent-review-board ${VERSION}

A board of expert reviewers reads your idea, spec or change, and the result is
one prompt a coding agent can execute: requirements, guardrails, a plan,
acceptance criteria and the open questions. Everything stays on your machine:
your key is read locally and sent only to the model provider.

Your own key (Anthropic):
  run "<idea>" | --file idea.md | -      Review an idea and write the prompt (prints it)
      --title "a few words"              Name the run folder (default: from the idea's own words)
      --outcome prompt|ideation          What the run ends in: a coding-agent prompt (default), or an
                                         ideation report for you (directions, what to decide first)
      --tier quick|standard|deep|auto    How much review (default standard; auto picks from the idea's text)
                                         quick: safety screen only, 5 reviewers, a cheaper model writes the prompt
                                         deep: a full board of 7, more effort on the verdict and the prompt
      --no-enhance                       Skip the refine-and-ask step
      --ask / --no-ask                   Ask the follow-up questions (default: when on a terminal)
      --include ids  --exclude ids       Force reviewers on or off (comma-separated)
      --project-agents                   Also load reviewers from ./.agent-review/agents/
      --synthesis-effort low|medium|high|xhigh|max   Default medium (coding prompt only)
      --out FILE  --json  --quiet  --concurrency N  --runs-dir DIR
  resume <run>                           Continue a stopped or failed run
  regenerate <run> [--outcome ...]       Write the run's ending again from the same reviews, or its
                                         other ending: one call, the reviews are not paid for twice
  continue <run> [--direction N] [--note "..."] [run flags]
                                         Another round: a new run from a finished one. Starts from the
                                         report's "Run this next" request, or from direction N of the
                                         report, plus your note. Ends in a coding prompt by default
  answer <run> --file answers.json | --skip   Record answers to a waiting run's questions

Inside a coding agent (Claude Code, Codex, Cursor, ...), no key needed:
  start [--file idea.md] [run flags]     Create a run; prints the first step as JSON
  next <run>                             Read the answers written so far; prints the next step
  retry <run>                            Give the unfinished steps of a failed run fresh tries

Commands that continue a run take --project-agents again if the run uses the
project's reviewers; the run folder alone never turns them on.

Free, no model call:
  board "<idea>" [--tier ...]            Preview the tier and which reviewers would sit
  agents list | show <id> | add <file.md> | remove <id> | path
  runs list | show <run>
  config init | show | path
  doctor [--offline]                     Check Node, config, key and API access

Paid, one small call:
  agents generate "<profession>" [--why "..."] [--save]

<run> is a run folder, its id, or "last" (the newest run). Runs live in
./.agent-review/runs/. Continue only runs you created: a run's files go into
the prompt.
Exit codes: 0 done, 1 failed, 2 bad usage, 3 waiting for answers (run, resume),
4 blocked. start, next and retry (and continue on a run a coding agent made) print JSON and exit 0 whenever it names a
next step, 1 when the run failed, 4 when it is blocked. answer does the same
for a run started with start; for a run started with run it records the
answers and tells you to resume.
`;

/** The commands that differ between the full CLI and the skill's key-free build. */
export interface Edition {
  help: string;
  run?: SubCommand;
  resume?: SubCommand;
  regenerate: SubCommand;
  continue: SubCommand;
  generate?: SubCommand;
  config?: SubCommand;
  checkKey?: KeyCheck;
}

export async function dispatch(argv: string[], ed: Edition): Promise<number> {
  const [cmd, ...rest] = argv;
  // The folders this machine supplies are printed in commands and task files; key masking must not rewrite them.
  try {
    shield(process.cwd());
    shield(userConfigDir());
  } catch {
    /* a working folder that no longer exists needs no shield, and --version must still answer */
  }
  // The harness commands promise one JSON object on standard output. A refusal (a symbolic link, a run from
  // another build, a reviewer file that will not load) or any other error (a folder that cannot be written) keeps that promise: it is a failed step no retry can fix.
  const step = async (run: () => number | Promise<number>): Promise<number> => {
    try {
      return await run();
    } catch (e) {
      // A usage error (exit 2) stays a plain message. Everything else that ends the command with exit 1 is a failed step.
      if (e instanceof UsageError || (e instanceof TypeError && "code" in e && String((e as { code: unknown }).code).startsWith("ERR_PARSE_ARGS"))) throw e;
      printJson({ status: "failed", reason: e instanceof Error ? e.message : String(e), retryable: false });
      return report(e);
    }
  };
  const needsKey = (name: string): never => {
    throw new UsageError(`${name} calls a model with your own key, so it is only in the full CLI (npm package agent-review-board). Inside a coding agent use start and next.`);
  };
  switch (cmd) {
    case undefined:
    case "help":
    case "--help":
    case "-h":
      out(ed.help);
      return EXIT.ok;
    case "--version":
    case "-v":
    case "version":
      out(VERSION);
      return EXIT.ok;
    case "run":
      return ed.run ? ed.run(rest) : needsKey("run");
    case "resume":
      return ed.resume ? ed.resume(rest) : needsKey("resume");
    case "regenerate":
      // In the skill this is a harness command like the four below; in the full CLI it may call a model and print text.
      return ed.run ? ed.regenerate(rest) : step(() => ed.regenerate(rest));
    case "continue":
      // As regenerate: a harness command in the skill, a command that may call a model in the full CLI.
      return ed.run ? ed.continue(rest) : step(() => ed.continue(rest));
    case "start":
      return step(() => cmdStart(rest));
    case "next":
      return step(() => cmdNext(rest));
    case "answer":
      return step(() => cmdAnswer(rest, ed.resume !== undefined));
    case "retry":
      return step(() => cmdRetry(rest));
    case "board":
      return cmdBoard(rest);
    case "agents":
      return cmdAgents(rest, ed.generate);
    case "runs":
      return cmdRuns(rest);
    case "config":
      if (!ed.config) throw new UsageError("The skill build does not use a config file. The full CLI (npm package agent-review-board) does.");
      return ed.config(rest);
    case "doctor":
      return cmdDoctor(rest, ed.checkKey);
    default:
      throw new UsageError(`Unknown command "${cmd}". Run with --help to see the commands.`);
  }
}

export function report(e: unknown): number {
  const message = redact(e instanceof Error ? e.message : String(e));
  if (e instanceof UsageError || (e instanceof TypeError && "code" in e && String((e as { code: unknown }).code).startsWith("ERR_PARSE_ARGS"))) {
    err(`agent-review-board: ${message}`);
    return EXIT.usage;
  }
  if (e instanceof ConfigError || e instanceof AgentFileError || e instanceof RunError || e instanceof ProviderError || e instanceof BoardError) {
    err(`agent-review-board: ${message}`);
    return EXIT.failed;
  }
  err(`agent-review-board: unexpected error: ${message}`);
  if (process.env.AGENT_REVIEW_DEBUG && e instanceof Error && e.stack) err(redact(e.stack));
  return EXIT.failed;
}
