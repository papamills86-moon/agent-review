// API mode: this process calls the model with your key until the prompt is
// written (run, resume, regenerate), plus the other paid command (agents
// generate) and the key check in doctor.

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { parseArgs } from "node:util";
import { generateTask, ingestGenerated } from "../core/generate.ts";
import { estimateCostUsd, PRICES_CHECKED_ON } from "../core/models.ts";
import { redact } from "../core/redact.ts";
import type { Clarification } from "../core/stages.ts";
import { AnthropicClient } from "../providers/anthropic.ts";
import { ProviderError, type Effort } from "../providers/types.ts";
import { ENDING, runTier, type PipelineContext, type Step } from "../run/pipeline.ts";
import { readUsage, runToCompletion, summarizeUsage, type RunnerEvent } from "../run/runner.ts";
import { RunStore } from "../run/store.ts";
import { saveUserAgent, serializeReviewer } from "../storage/agents-store.ts";
import type { LoadedConfig } from "../storage/config.ts";
import { makeClient, type ClientInfo } from "./client.ts";
import { answersInputFile, checkBoardFlags, CONTINUE_OPTIONS, createNextRound, freshTries, loadRunAgents, NEXT_ROUND_OPTIONS, nextRoundInfo, parseOutcome, printStep, projectAgentsFor, regenerateOutcome, resetSynthesis, RUN_OPTIONS, runOptions, usageLines } from "./commands-harness.ts";
import { BUILTIN_IDS, customAgents, loadUserConfig, modelTable, parseConcurrency, parseEffort, runsDirFrom } from "./context.ts";
import { err, EXIT, n, out, printJson, readIdea, resolveRun, selfCommand, shellQuote, UsageError, usd, warnOnce } from "./util.ts";
import { VERSION } from "./version.ts";

const API_ATTEMPTS = 2;

const API_OPTIONS = {
  out: { type: "string", short: "o" },
  json: { type: "boolean" },
  "synthesis-effort": { type: "string" },
  concurrency: { type: "string" },
  quiet: { type: "boolean", short: "q" },
  "runs-dir": { type: "string" },
} as const;

function interactive(): boolean {
  return Boolean(process.stdin.isTTY && process.stderr.isTTY);
}

function indent(text: string, by = "  "): string {
  return text.split("\n").map((l) => by + l).join("\n");
}

/**
 * Asks the follow-up questions on the terminal. Enter skips one; end of input
 * (Ctrl-D) keeps what was answered and goes on. Ctrl-C returns undefined: the
 * run stops and waits for answers instead of spending the review on a guess.
 */
export async function askOnTerminal(
  questions: string[],
  refinedPrompt: string,
  io: { input: NodeJS.ReadableStream; output: NodeJS.WritableStream; terminal?: boolean } = { input: process.stdin, output: process.stderr },
): Promise<Clarification[] | undefined> {
  // Model text goes to the terminal here, so it gets the same masking as everything else this tool prints.
  const say = (line: string) => io.output.write(redact(line) + "\n");
  say("\nThe refined idea:\n");
  say(indent(refinedPrompt.trim()));
  say("\nA few questions sharpen the brief. Press Enter to skip one (skipped questions go into the brief as open assumptions); Ctrl-C stops here.");
  const rl = readline.createInterface({ input: io.input, output: io.output, ...(io.terminal !== undefined ? { terminal: io.terminal } : {}) });
  let interrupted = false;
  // A pending rl.question() never settles when the interface closes (Node 22), so closing aborts it.
  const ac = new AbortController();
  // On a terminal, readline takes Ctrl-C itself: without this listener the question just closes and the run carries on.
  rl.on("SIGINT", () => {
    interrupted = true;
    ac.abort();
    rl.close();
  });
  rl.on("close", () => ac.abort());
  const answers: Clarification[] = [];
  try {
    for (const [i, q] of questions.entries()) {
      const a = (await rl.question(redact(`\n${i + 1}. ${q}\n> `), { signal: ac.signal })).trim();
      if (a) answers.push({ question: q, answer: a });
    }
  } catch {
    /* input closed (Ctrl-D) or interrupted (Ctrl-C) */
  } finally {
    rl.close();
  }
  return interrupted ? undefined : answers;
}

function printEvent(e: RunnerEvent): void {
  if (e.type === "step") err(`\n> ${e.title}`);
  else if (e.type === "task_done") err(`  done  ${e.task}  ${e.model}  ${n(e.inputTokens)} in / ${n(e.outputTokens)} out${e.note ? `  (${e.note})` : ""}`);
  else err(`  FAIL  ${e.task}: ${e.message}`);
}

interface ApiFlags {
  out?: string;
  json?: boolean;
  quiet?: boolean;
  effort?: Effort;
  concurrency?: string;
  /** From this command's flag or the user config, never from the run folder. */
  projectAgents: boolean;
  /** Already resolved (run resolves the key before it creates a run). */
  clientInfo?: ClientInfo;
}

function apiFlags(values: { out?: string; json?: boolean; quiet?: boolean; concurrency?: string; "synthesis-effort"?: string }, projectAgents: boolean): ApiFlags {
  const effort = parseEffort(values["synthesis-effort"]);
  return {
    ...(values.out ? { out: values.out } : {}),
    json: values.json === true,
    quiet: values.quiet === true,
    ...(effort ? { effort } : {}),
    ...(values.concurrency ? { concurrency: values.concurrency } : {}),
    projectAgents,
  };
}

async function executeApi(store: RunStore, flags: ApiFlags): Promise<number> {
  const loaded = loadUserConfig();
  for (const w of loaded.warnings) err(`warning: ${w}`);
  // Read before any call: "auto" is picked from the idea's text here and kept for the rest of the run.
  const reviewTier = runTier(store);
  const models = modelTable(loaded, flags.effort, reviewTier.tier);
  const concurrency = parseConcurrency(flags.concurrency, loaded.config.concurrency ?? 5);
  const { client, describe } = flags.clientInfo ?? makeClient(loaded);
  const agents = customAgents(flags.projectAgents);
  for (const w of agents.warnings) warnOnce(w);
  const cli = selfCommand();
  const runRef = shellQuote(store.dir) + (flags.projectAgents ? " --project-agents" : "");

  if (!flags.quiet) {
    err(`Run folder: ${store.dir}`);
    err(`Review tier: ${reviewTier.tier}${reviewTier.auto ? ` (auto: ${reviewTier.reason})` : ""}.`);
    const ideation = store.meta().options.outcome === "ideation";
    const last = ideation ? models.ideation : models.synthesis;
    err(`Calling the API with ${describe}. ${ideation ? "Ideation report" : "Coding prompt"}: ${last.model}, effort ${last.effort ?? "default"}.`);
  }
  const ctx: PipelineContext = { customAgents: agents.agents, maxAttempts: API_ATTEMPTS, projectAgents: flags.projectAgents };
  const ac = new AbortController();
  const onSigint = () => {
    err("\nStopping after the calls in flight are cancelled...");
    ac.abort();
  };
  process.once("SIGINT", onSigint);
  let step: Step;
  let stoppedAtQuestions = false;
  const ask = async (questions: string[], refined: string) => {
    const answers = await askOnTerminal(questions, refined);
    if (answers === undefined) stoppedAtQuestions = true;
    return answers;
  };
  try {
    step = await runToCompletion(store, ctx, {
      client,
      models,
      concurrency,
      ...(interactive() ? { ask } : {}),
      ...(flags.quiet ? {} : { onEvent: printEvent }),
      signal: ac.signal,
    });
  } catch (e) {
    if (!(e instanceof ProviderError)) throw e;
    err(`\n${e.kind === "aborted" ? "Stopped." : `Error: ${e.message}`}`);
    for (const l of usageLines(store)) err(l);
    err(`\nNothing is lost: finished calls are saved in the run folder. Continue with:\n  ${cli} resume ${runRef}`);
    if (flags.json) printJson({ status: "failed", run: store.dir, error: { kind: e.kind, message: e.message } });
    return EXIT.failed;
  } finally {
    process.off("SIGINT", onSigint);
  }

  if (!flags.quiet) {
    err("");
    for (const l of usageLines(store)) err(l);
  }
  const usage = summarizeUsage(readUsage(store));

  switch (step.kind) {
    case "done": {
      if (step.outcome === "ideation") {
        if (flags.out) fs.writeFileSync(path.resolve(flags.out), step.report, "utf8");
        if (flags.json) {
          printJson({ status: "done", outcome: "ideation", run: store.dir, review_tier: reviewTier.tier, output_file: step.reportFile, warnings: step.warnings, usage: usage.total, ...(flags.out ? { out: path.resolve(flags.out) } : {}) });
        } else {
          out(step.report);
        }
        err("");
        for (const w of step.warnings) err(`warning: ${w}`);
        err(`Report saved to ${step.reportFile}${flags.out ? ` and ${path.resolve(flags.out)}` : ""}`);
        err("It is for you to read, not a prompt for a coding agent.");
        err(`For another round on the request it suggests (that round ends in a coding prompt unless you add --outcome ideation):\n  ${cli} continue ${runRef}`);
        err(`Or on one of its directions, by number, with a note of your own if you like:\n  ${cli} continue ${runRef} --direction 1 --note "..."`);
        return EXIT.ok;
      }
      if (flags.out) fs.writeFileSync(path.resolve(flags.out), step.prompt, "utf8");
      if (flags.json) {
        printJson({ status: "done", outcome: "prompt", run: store.dir, review_tier: reviewTier.tier, prompt_file: step.promptFile, output_file: step.promptFile, readiness: step.readiness, warnings: step.warnings, usage: usage.total, ...(flags.out ? { out: path.resolve(flags.out) } : {}) });
      } else {
        out(step.prompt);
      }
      err(`\nReadiness: ${step.readiness}`);
      for (const w of step.warnings) err(`warning: ${w}`);
      err(`Prompt saved to ${step.promptFile}${flags.out ? ` and ${path.resolve(flags.out)}` : ""}`);
      err("Read it before you hand it to a coding agent: it is a plan, not a guarantee.");
      return EXIT.ok;
    }
    case "questions": {
      // Reached without a terminal, or after Ctrl-C at a question: the run waits for answers.
      const answersHint = answersInputFile(store);
      if (flags.json) {
        printJson({ status: "questions", run: store.dir, questions: step.questions, answer_command: `${cli} answer ${runRef} --file ${shellQuote(answersHint)}` });
      }
      if (stoppedAtQuestions) err(`\nStopped. No reviewer has run yet. To be asked again on this terminal:\n  ${cli} resume ${runRef}`);
      err("\nThe run is waiting for answers to these questions:");
      step.questions.forEach((q, i) => err(`  ${i + 1}. ${q}`));
      err(`\nWrite a JSON array of answers (one string per question, "" to skip one) to a file, then:\n  ${cli} answer ${runRef} --file ${shellQuote(answersHint)}\n  ${cli} resume ${runRef}`);
      err(`Or skip them all: ${cli} answer ${runRef} --skip`);
      return EXIT.waiting;
    }
    case "blocked":
      if (flags.json) printJson({ status: "blocked", run: store.dir, reason: step.reason, flags: step.flags });
      err(`\nBlocked: ${step.reason}`);
      for (const f of step.flags) err(`  - ${f}`);
      return EXIT.blocked;
    case "failed": {
      if (flags.json) printJson({ status: "failed", run: store.dir, reason: step.reason, retryable: step.retryable });
      err(`\nFailed: ${step.reason}`);
      // Only point at resume when a resume can get past it. The command carries the flags this one was given.
      if (step.retryable) err(`Finished steps are saved. To try the unfinished ones again:\n  ${cli} resume ${runRef}`);
      return EXIT.failed;
    }
    case "tasks":
      throw new Error("unreachable: the runner returned with tasks pending");
  }
}

export async function cmdRun(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { ...RUN_OPTIONS, ...API_OPTIONS } });
  const idea = readIdea(positionals, values.file);
  const loaded = loadUserConfig();
  const options = runOptions(values, interactive(), loaded.config.projectAgents === true);
  const flags = apiFlags(values, options.projectAgents);
  parseConcurrency(values.concurrency, 1);
  checkBoardFlags(options, loadRunAgents(options));
  // Resolve the key before the run exists: a missing key command or a malformed key leaves nothing behind.
  const clientInfo = makeClient(loaded);
  const store = RunStore.create(runsDirFrom(values["runs-dir"]), idea, { mode: "api", options, toolVersion: VERSION, title: values.title });
  return executeApi(store, { ...flags, clientInfo });
}

const RESUME_OPTIONS = { ...API_OPTIONS, ...CONTINUE_OPTIONS } as const;

export async function cmdResume(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: RESUME_OPTIONS });
  const store = resolveRun(positionals[0], () => runsDirFrom(values["runs-dir"]));
  const meta = store.meta();
  const flags = apiFlags(values, projectAgentsFor(values));
  if (meta.status === "done") {
    const ideation = meta.options.outcome === "ideation";
    err(`This run is finished: ${store.path(ENDING[ideation ? "ideation" : "prompt"].file)}\nTo write the ${ideation ? "report" : "coding prompt"} again: ${selfCommand()} regenerate ${shellQuote(store.dir)}`);
    return EXIT.ok;
  }
  // A resume is a fresh try for every step that has not finished yet.
  freshTries(store);
  store.updateMeta({ status: "in_progress", error: null });
  return executeApi(store, flags);
}

export async function cmdRegenerate(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { ...RESUME_OPTIONS, outcome: { type: "string" } } });
  parseOutcome(values.outcome);
  const store = resolveRun(positionals[0], () => runsDirFrom(values["runs-dir"]));
  const meta = store.meta();
  const flags = apiFlags(values, projectAgentsFor(values));
  if (!store.exists("review/verdict.json")) throw new UsageError("This run has not finished its review yet; use resume (or next) instead.");
  resetSynthesis(store, regenerateOutcome(store, values.outcome));
  store.updateMeta({ status: "in_progress", error: null });
  if (meta.mode === "harness") return printStep(store, { projectAgents: flags.projectAgents });
  return executeApi(store, flags);
}

/** Another round with your key: a new run from a finished one (see createNextRound), run to its end. */
export async function cmdContinue(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { ...NEXT_ROUND_OPTIONS, ...API_OPTIONS } });
  parseConcurrency(values.concurrency, 1);
  const flagsFor = (projectAgents: boolean) => apiFlags(values, projectAgents);
  flagsFor(false);
  const loaded = loadUserConfig();
  // A run that a coding agent made continues there: no key is needed, and none is looked up.
  const parentMode = resolveRun(positionals[0], () => runsDirFrom(values["runs-dir"])).meta().mode;
  if (parentMode === "harness") {
    const round = createNextRound(values, positionals[0], "harness", true);
    return printStep(round.store, { projectAgents: round.options.projectAgents }, nextRoundInfo(round));
  }
  // Resolve the key before the run exists, as run does.
  const clientInfo = makeClient(loaded);
  const round = createNextRound(values, positionals[0], "api", interactive());
  if (!values.quiet) err(`Continuing ${round.parent.dir}\nThis round's request is in ${round.store.path("idea.md")}`);
  return executeApi(round.store, { ...flagsFor(round.options.projectAgents), clientInfo });
}

// ─── Paid extras ─────────────────────────────────────────────────────────

export async function cmdGenerate(argv: string[]): Promise<number> {
  const { positionals, values } = parseArgs({ args: argv, allowPositionals: true, options: { why: { type: "string" }, save: { type: "boolean" }, force: { type: "boolean" } } });
  const profession = positionals.join(" ").trim();
  if (!profession) throw new UsageError('Name the profession: agents generate "Data Engineer" --why "the idea moves data between systems"');
  if (profession.length > 200 || (values.why ?? "").length > 2000) throw new UsageError("Keep the profession under 200 characters and --why under 2,000.");
  const loaded = loadUserConfig();
  const models = modelTable(loaded);
  const { client, describe } = makeClient(loaded);
  // The ids already taken go to the model. A project's reviewers count only when the person's config loads them:
  // a cloned repository's file names are not sent anywhere on their own.
  const existing = [...BUILTIN_IDS, ...customAgents(loaded.config.projectAgents === true).agents.map((a) => a.id)];
  err(`Calling the API with ${describe}.`);
  const task = generateTask(profession, values.why ?? "", existing);
  const cfg = models.agent_generation;
  let result;
  try {
    result = await client.complete(task, cfg);
  } catch (e) {
    if (e instanceof ProviderError) {
      err(`Error: ${e.message}`);
      return EXIT.failed;
    }
    throw e;
  }
  const cost = estimateCostUsd(result.model, result.usage.inputTokens, result.usage.outputTokens);
  err(`Tokens: ${n(result.usage.inputTokens)} in / ${n(result.usage.outputTokens)} out, ${usd(cost)} (prices checked ${PRICES_CHECKED_ON})`);
  const parsed = ingestGenerated(result.text, existing);
  if ("error" in parsed) {
    err(`The model's answer was not usable: ${parsed.error}. Try again, or write the file yourself (see agents add).`);
    return EXIT.failed;
  }
  const text = serializeReviewer(parsed.ok);
  out(text);
  if (values.save) {
    const file = saveUserAgent(parsed.ok, { force: values.force === true, builtinIds: BUILTIN_IDS });
    err(`Saved to ${file}. Edit it freely; it is a plain Markdown file.`);
  } else {
    err("Not saved. Run again with --save, or put the text above in a file and run: agents add <file.md>");
  }
  return EXIT.ok;
}

/** doctor's key check: resolves the key (masked) and makes one free API call. */
export async function checkKey(loaded: LoadedConfig, offline: boolean): Promise<number> {
  const ok = (s: string) => out(`  ok    ${s}`);
  let problems = 0;
  const bad = (s: string) => {
    problems++;
    out(`  FIX   ${s}`);
  };
  if (process.env.AGENT_REVIEW_PROVIDER === "mock") {
    ok("Provider: mock (AGENT_REVIEW_PROVIDER=mock); no key needed and nothing is sent");
    return problems;
  }
  let info;
  try {
    info = makeClient(loaded);
    // "sdk-default" means no key was found in the environment variable or the config; the SDK may still find a token of its own.
    const found = info.credential?.source !== "sdk-default" || Boolean(process.env.ANTHROPIC_AUTH_TOKEN);
    if (found) ok(`Key: ${info.describe}`);
    else if (offline) bad("No key found in ANTHROPIC_API_KEY or your config (run: config init). Not checked against the API (--offline).");
    else out("  info  No key in ANTHROPIC_API_KEY or your config; trying the SDK's own lookup");
  } catch (e) {
    bad(e instanceof ProviderError ? e.message : String(e));
    return problems;
  }
  if (offline) {
    out("  info  Skipped the API check (--offline)");
  } else if (info.client instanceof AnthropicClient) {
    const check = await info.client.checkCredentials();
    if (check.ok) ok("The API accepted the key (listing models is free; it does not prove the account has credit)");
    else bad(check.error.message);
  }
  return problems;
}
