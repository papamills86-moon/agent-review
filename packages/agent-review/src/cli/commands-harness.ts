// Harness mode: this process never calls a model. It prints the next step as
// JSON; the harness (Claude Code, Codex, Cursor, ...) answers each task file
// with its own model and calls `next` again. Nothing in this file reads a key
// or opens a network connection.

import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { MAX_PROMPT_CHARS } from "../core/board-limits.ts";
import { NEVER_EXCLUDED } from "../core/board.ts";
import { PRICES_CHECKED_ON } from "../core/models.ts";
import { BoardError, pickBoard, type Clarification, type EnhanceResult } from "../core/stages.ts";
import { advance, ANSWERS_FILE, runTier, writeAnswers, type PipelineContext, type Step } from "../run/pipeline.ts";
import { readUsage, summarizeUsage } from "../run/runner.ts";
import { RunStore, type RunMode, type RunOptions } from "../run/store.ts";
import { suggestedTier } from "../run/task-file.ts";
import { BUILTIN_IDS, customAgents, loadUserConfig, parseTier, runsDirFrom } from "./context.ts";
import type { CustomReviewer } from "../storage/agents-store.ts";
import { csv, err, EXIT, n, printJson, readFile, readIdea, resolveRun, selfCommand, shellQuote, UsageError, usd, warnOnce } from "./util.ts";
import { VERSION } from "./version.ts";

const HARNESS_ATTEMPTS = 3;

export const RUN_OPTIONS = {
  file: { type: "string", short: "f" },
  title: { type: "string" },
  "no-enhance": { type: "boolean" },
  ask: { type: "boolean" },
  "no-ask": { type: "boolean" },
  include: { type: "string", multiple: true },
  exclude: { type: "string", multiple: true },
  "project-agents": { type: "boolean" },
  "runs-dir": { type: "string" },
  tier: { type: "string" },
} as const;

export function runOptions(values: Record<string, unknown>, defaultAsk: boolean, projectAgentsDefault: boolean): RunOptions {
  if (values.ask && values["no-ask"]) throw new UsageError("Use --ask or --no-ask, not both.");
  return {
    enhance: !values["no-enhance"],
    ask: values.ask ? true : values["no-ask"] ? false : defaultAsk,
    exclude: csv(values.exclude as string[] | undefined),
    include: csv(values.include as string[] | undefined),
    projectAgents: values["project-agents"] === true || projectAgentsDefault,
    tier: parseTier(values.tier),
  };
}

/**
 * Whether this command loads the project's reviewers: its own flag, or the
 * user's config in the full CLI. Never the run folder's run.json, which is a
 * file anyone could have written into a cloned repository.
 */
export function projectAgentsFor(values: Record<string, unknown>): boolean {
  return values["project-agents"] === true || loadUserConfig().config.projectAgents === true;
}

/** Checks --include and --exclude before a run exists, so a typo costs nothing and leaves no run behind. */
export function checkBoardFlags(options: RunOptions, agents: CustomReviewer[]): void {
  const known = new Set([...BUILTIN_IDS, ...agents.map((a) => a.id)]);
  const unknown = [...new Set([...options.include, ...options.exclude])].filter((id) => !known.has(id));
  if (unknown.length) {
    const hint = options.projectAgents ? "" : " A project's own reviewers need --project-agents.";
    throw new UsageError(`Unknown reviewer id(s): ${unknown.join(", ")}. See the ids with: agents list.${hint}`);
  }
  const locked = options.exclude.filter((id) => NEVER_EXCLUDED.has(id));
  if (locked.length) throw new UsageError(`${locked.join(", ")} sits on every board and cannot be excluded.`);
  const both = options.include.filter((id) => options.exclude.includes(id));
  if (both.length) throw new UsageError(`${both.join(", ")} is both included and excluded.`);
  try {
    // The cap only depends on the always-on and added reviewers, so an empty request checks it.
    pickBoard("", agents, options.exclude, options.include);
  } catch (e) {
    if (e instanceof BoardError) throw new UsageError(e.message);
    throw e;
  }
}

/**
 * The reviewers a new run starts with. Says first what was skipped (a bad file, a linked folder), so an
 * "unknown reviewer" error that follows is explained, and records which of the project's reviewers were
 * loaded, so a later command cannot pick the board without them unnoticed.
 */
export function loadRunAgents(options: RunOptions): CustomReviewer[] {
  const loaded = customAgents(options.projectAgents);
  for (const w of loaded.warnings) warnOnce(w);
  if (options.projectAgents) options.projectAgentIds = loaded.agents.filter((a) => a.source === "project").map((a) => a.id);
  return loaded.agents;
}

function createRun(idea: string, mode: RunMode, options: RunOptions, runsDir: string, title: string | undefined): RunStore {
  return RunStore.create(runsDir, idea, { mode, options, toolVersion: VERSION, title });
}

export function usageLines(store: RunStore): string[] {
  const s = summarizeUsage(readUsage(store));
  if (s.total.calls === 0) return ["Tokens: no model calls recorded."];
  const lines = ["Tokens (estimated cost at prices checked " + PRICES_CHECKED_ON + "):"];
  for (const p of s.byPhase) lines.push(`  ${p.phase.padEnd(14)} ${n(p.inputTokens).padStart(9)} in ${n(p.outputTokens).padStart(8)} out  ${String(p.calls).padStart(3)} calls  ${usd(p.costUsd)}`);
  lines.push(`  ${"total".padEnd(14)} ${n(s.total.inputTokens).padStart(9)} in ${n(s.total.outputTokens).padStart(8)} out  ${String(s.total.calls).padStart(3)} calls  ${usd(s.total.costUsd)}`);
  if (s.partialCalls > 0) lines.push(`  (${s.partialCalls} of these calls failed or were stopped mid-answer; their output tokens may be undercounted)`);
  return lines;
}

export function statusFor(step: Step): "in_progress" | "needs_answers" | "done" | "failed" {
  if (step.kind === "done") return "done";
  if (step.kind === "questions") return "needs_answers";
  if (step.kind === "tasks") return "in_progress";
  return "failed";
}

/** Removes the brief so the next pass writes a new one from the same reviews. The old prompt is kept. */
export function resetSynthesis(store: RunStore): void {
  const old = store.readText("prompt.md");
  if (old !== null) {
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
    store.writeText(`history/prompt-${stamp}.md`, old);
  }
  for (const rel of ["prompt.md", "synthesis/brief.json", "synthesis/result.json", "outputs/synthesis.txt", "outputs/synthesis.meta.json", "outputs/synthesis.error.json", "tasks/synthesis.md"]) store.remove(rel);
  const tries = store.readJson<Record<string, unknown>>("state/attempts.json");
  if (tries && "synthesis" in tries) {
    delete tries.synthesis;
    store.writeJson("state/attempts.json", tries);
  }
}

export interface HarnessFlags {
  /** Carried into every printed command, so the run keeps the reviewers it started with. */
  projectAgents: boolean;
}

/** Where the harness writes the person's answers. Inside the run, so it gets the run's link check. */
export function answersInputFile(store: RunStore): string {
  return store.path("answers-input.json");
}

/**
 * A fresh set of tries for every unfinished step: the attempt counts, and the
 * error files of calls that failed in a batch something else stopped (left in
 * place, each would be read as a used-up try).
 */
export function freshTries(store: RunStore): void {
  store.remove("state/attempts.json");
  for (const name of store.list("outputs")) {
    if (name.endsWith(".error.json")) store.remove(`outputs/${name}`);
  }
}

export function stepJson(store: RunStore, step: Step, flags: HarnessFlags = { projectAgents: false }): Record<string, unknown> {
  const cli = selfCommand();
  const run = store.dir;
  const pa = flags.projectAgents ? " --project-agents" : "";
  const next = `${cli} next ${shellQuote(run)}${pa}`;
  switch (step.kind) {
    case "tasks":
      return {
        status: "tasks",
        run,
        phase: step.phase,
        title: step.title,
        review_tier: runTier(store).tier,
        tasks: step.tasks.map((t) => ({
          id: t.task.id,
          tier: suggestedTier(t.task),
          task_file: t.promptFile,
          answer_file: t.outputFile,
          attempt: t.attempt,
          ...(t.previousError ? { previous_error: t.previousError } : {}),
        })),
        next_command: next,
      };
    case "questions": {
      const file = answersInputFile(store);
      return {
        status: "questions",
        run,
        questions: step.questions,
        refined_prompt: step.refinedPrompt,
        answers_file: file,
        answers_format: 'A JSON array with one string per question, in order. Use "" for a question the person skipped.',
        answer_command: `${cli} answer ${shellQuote(run)} --file ${shellQuote(file)}${pa}`,
        skip_command: `${cli} answer ${shellQuote(run)} --skip${pa}`,
      };
    }
    case "blocked":
      return { status: "blocked", run, reason: step.reason, flags: step.flags };
    case "failed":
      // retry_command only when a retry can get past the failure. Like every printed command it carries the
      // flags this command was given, never one the run folder asks for.
      return {
        status: "failed",
        run,
        reason: step.reason,
        retryable: step.retryable,
        ...(step.retryable ? { retry_command: `${cli} retry ${shellQuote(run)}${pa}` } : {}),
      };
    case "done":
      return { status: "done", run, review_tier: runTier(store).tier, prompt_file: step.promptFile, readiness: step.readiness, warnings: step.warnings };
  }
}

function harnessContext(flags: HarnessFlags): PipelineContext {
  const agents = customAgents(flags.projectAgents);
  for (const w of agents.warnings) warnOnce(w);
  return { customAgents: agents.agents, maxAttempts: HARNESS_ATTEMPTS, projectAgents: flags.projectAgents };
}

/**
 * Prints the next step as JSON. Exit 0 whenever there is something to act on
 * (tasks, questions, the idea to write, the finished prompt), 1 failed, 4
 * blocked. The JSON is printed in every case.
 */
export function printStep(store: RunStore, flags: HarnessFlags): number {
  const idea = (store.readText("idea.md") ?? "").trim();
  if (!idea) {
    printJson({
      status: "needs_idea",
      run: store.dir,
      idea_file: store.path("idea.md"),
      instructions: "Write the person's idea, exactly as they gave it, to idea_file. Then run next_command.",
      next_command: `${selfCommand()} next ${shellQuote(store.dir)}${flags.projectAgents ? " --project-agents" : ""}`,
    });
    return EXIT.ok;
  }
  if (idea.length > MAX_PROMPT_CHARS) {
    printJson({ status: "failed", run: store.dir, reason: `The idea is ${idea.length} characters; the limit is ${MAX_PROMPT_CHARS}. Start a new run with a shorter idea.`, retryable: false });
    return EXIT.failed;
  }
  const step = advance(store, harnessContext(flags));
  const status = statusFor(step);
  store.updateMeta({
    status,
    error: step.kind === "failed" ? { kind: "pipeline", message: step.reason } : step.kind === "blocked" ? { kind: "blocked", message: step.reason } : null,
  });
  printJson(stepJson(store, step, flags));
  return step.kind === "failed" ? EXIT.failed : step.kind === "blocked" ? EXIT.blocked : EXIT.ok;
}

/** Options for commands that continue an existing run. */
export const CONTINUE_OPTIONS = { "runs-dir": { type: "string" }, "project-agents": { type: "boolean" } } as const;

export async function cmdStart(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: RUN_OPTIONS });
  const idea = readIdea(positionals, values.file, false);
  const loaded = loadUserConfig();
  const options = runOptions(values, true, loaded.config.projectAgents === true);
  const agents = loadRunAgents(options);
  checkBoardFlags(options, agents);
  const store = createRun(idea, "harness", options, runsDirFrom(values["runs-dir"]), values.title);
  return printStep(store, { projectAgents: options.projectAgents });
}

export async function cmdNext(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: CONTINUE_OPTIONS });
  const store = resolveRun(positionals[0], () => runsDirFrom(values["runs-dir"]));
  return printStep(store, { projectAgents: projectAgentsFor(values) });
}

function parseAnswers(text: string, questions: string[]): Clarification[] {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new UsageError(`The answers are not valid JSON: ${(e as Error).message}`);
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw) && Array.isArray((raw as { answers?: unknown }).answers)) raw = (raw as { answers: unknown[] }).answers;
  if (!Array.isArray(raw)) throw new UsageError("The answers must be a JSON array.");
  if (raw.every((a) => typeof a === "string")) {
    if (raw.length > questions.length) throw new UsageError(`There are ${raw.length} answers for ${questions.length} questions.`);
    return raw
      .map((a, i) => ({ question: questions[i] ?? "", answer: (a as string).trim() }))
      .filter((c) => c.question && c.answer);
  }
  return raw.map((a, i) => {
    if (!a || typeof a !== "object" || typeof (a as Clarification).answer !== "string") throw new UsageError(`Answer ${i + 1} must be a string or {"question", "answer"}.`);
    const c = a as Partial<Clarification>;
    return { question: typeof c.question === "string" && c.question.trim() ? c.question.trim() : questions[i] ?? "", answer: (c.answer ?? "").trim() };
  }).filter((c) => c.question && c.answer);
}

/** The answers come from standard input, a file of the person's, or a file inside the run (then with the run's link check). */
function readAnswersFile(store: RunStore, file: string): string {
  if (file === "-") return fs.readFileSync(0, "utf8");
  const abs = path.resolve(file);
  if (!abs.startsWith(store.dir + path.sep)) return readFile(file);
  const text = store.readText(path.relative(store.dir, abs));
  if (text === null) throw new UsageError(`Could not read ${file}: no such file.`);
  return text;
}

export async function cmdAnswer(argv: string[], hasResume = true): Promise<number> {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { file: { type: "string", short: "f" }, skip: { type: "boolean" }, ...CONTINUE_OPTIONS } });
  const flags: HarnessFlags = { projectAgents: projectAgentsFor(values) };
  const store = resolveRun(positionals[0], () => runsDirFrom(values["runs-dir"]));
  const meta = store.meta();
  if (store.exists(ANSWERS_FILE)) throw new UsageError("Answers are already recorded for this run. Start a new run to answer differently.");
  const first = store.readJson<{ value: EnhanceResult }>("enhance/initial/orchestrator.json");
  const questions = first?.value.follow_up_questions ?? [];
  if (!questions.length) throw new UsageError("This run has no questions waiting for answers.");
  if (values.skip && values.file) throw new UsageError("Use --file or --skip, not both.");
  if (values.skip) {
    writeAnswers(store, [], true, "skipped by the person");
  } else {
    if (!values.file) throw new UsageError("Give the answers with --file answers.json (or --file - for standard input), or --skip.");
    const answers = parseAnswers(readAnswersFile(store, values.file), questions);
    writeAnswers(store, answers, answers.length === 0, answers.length === 0 ? "no answers given" : undefined);
  }
  store.updateMeta({ status: "in_progress" });
  // A build without "resume" (the skill) must not print it: it prints the next step instead.
  if (meta.mode === "harness" || !hasResume) return printStep(store, flags);
  err(`Recorded. Continue with:\n  ${selfCommand()} resume ${shellQuote(store.dir)}${flags.projectAgents ? " --project-agents" : ""}`);
  return EXIT.ok;
}

/** Writes the coding prompt again from the same reviews; the harness answers the new task. */
export async function cmdRegenerateHarness(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: CONTINUE_OPTIONS });
  const store = resolveRun(positionals[0], () => runsDirFrom(values["runs-dir"]));
  if (!store.exists("review/verdict.json")) throw new UsageError("This run has not finished its review yet; use next instead.");
  resetSynthesis(store);
  store.updateMeta({ status: "in_progress", error: null });
  return printStep(store, { projectAgents: projectAgentsFor(values) });
}

/** Gives every unfinished step a fresh set of tries and prints the next step. */
export async function cmdRetry(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: CONTINUE_OPTIONS });
  const store = resolveRun(positionals[0], () => runsDirFrom(values["runs-dir"]));
  freshTries(store);
  store.updateMeta({ status: "in_progress", error: null });
  return printStep(store, { projectAgents: projectAgentsFor(values) });
}
