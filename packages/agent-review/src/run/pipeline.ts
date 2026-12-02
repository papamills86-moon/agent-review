// The pipeline as a state machine over a run folder. advance() reads what is
// already in the folder, ingests any answers that arrived, and returns the
// next step: model tasks to run, questions to ask, or the finished prompt.
// The CLI runs the tasks with your key; a harness runs them with its own
// model. Both go through the same ingestion, validation and rendering.

import { COMPRESS_THRESHOLD_CHARS, DEFAULT_TIER, MAX_REVIEWERS, REVIEWER_BY_ID, TIERS, isReviewTier, pickTier, specialistInput as sharedSpecialistInput, SPECIALIST_IDS, failedReview, type BoardMember, type CodingBrief, type IdeationReport, type ReviewTier, type SpecialistId, type SynthesisInput } from "../core/board.ts";
import {
  BoardError,
  compressTask,
  enhanceOrchestratorTask,
  finishIdeation,
  finishPrompt,
  heldBack,
  IDEATION_HINT,
  ideationTask,
  ingestBrief,
  ingestIdeation,
  ingestEnhanceOrchestrator,
  ingestReviewAnswer,
  ingestSpecialistAnswer,
  recoveredSpecialist,
  screenHasLevel,
  recoveredReview,
  ingestVerdict,
  salvageVerdict,
  pickBoard,
  COVERAGE_HINT,
  closeReviewersHint,
  noSpecialistMatched,
  screenBlock,
  screenOnlyResult,
  reviewerTask,
  specialistTask,
  synthesisInput,
  synthesisTask,
  verdictTask,
  type BoardPick,
  type Clarification,
  type EnhanceResult,
  type EnhanceStage,
  type SynthesisBody,
} from "../core/stages.ts";
import { redact } from "../core/redact.ts";
import { isTransientKind, type ModelTask, type ModelRole } from "../providers/types.ts";
import type { CustomReviewer } from "../storage/agents-store.ts";
import { renderTaskFile } from "./task-file.ts";
import { AGENT_ID, oneLine, type Outcome as Ending, type RunStore } from "./store.ts";

/** The files each ending leaves in a run folder. A folder may hold both: regenerate writes either from the same reviews. */
export const ENDING: Record<Ending, { task: string; artifact: string; result: string; file: string }> = {
  prompt: { task: "synthesis", artifact: "synthesis/brief.json", result: "synthesis/result.json", file: "prompt.md" },
  ideation: { task: "ideation", artifact: "synthesis/ideation.json", result: "synthesis/ideation-result.json", file: "ideation.md" },
};

export type Phase = "enhance" | "review" | "synthesis";

export interface PendingTask {
  task: ModelTask;
  /** Absolute path of the Markdown task file (harness mode reads it). */
  promptFile: string;
  /** Absolute path the answer must be written to. */
  outputFile: string;
  attempt: number;
  previousError: string | null;
}

export type Step =
  | { kind: "tasks"; phase: Phase; title: string; tasks: PendingTask[] }
  | { kind: "questions"; questions: string[]; answersFile: string; refinedPrompt: string }
  | { kind: "blocked"; reason: string; flags: string[] }
  /**
   * `retryable`: resume (or retry) can get past it, because it gives the unfinished steps fresh tries.
   * False when only a new run, or a change outside the run (a flag, a reviewer's file), can: the reason
   * says which, and no command is printed for it.
   */
  | { kind: "failed"; reason: string; retryable: boolean }
  | { kind: "done"; outcome: "prompt"; promptFile: string; prompt: string; readiness: string; warnings: string[] }
  /** The other ending: a report for the person. No readiness word, and no file that passes for a coding prompt. */
  | { kind: "done"; outcome: "ideation"; reportFile: string; report: string; warnings: string[] };

export interface PipelineContext {
  /** Custom reviewers available to this run (user folder, plus the project's if allowed). */
  customAgents: CustomReviewer[];
  /** Tries per task before a placeholder or a failed run. A harness gets more because its model writes files by hand. */
  maxAttempts: number;
  /** Whether this invocation loaded the project's reviewers (never taken from the run folder itself). */
  projectAgents?: boolean;
}

/** What the CLI writes next to an answer: absent in harness mode. */
export interface OutputMeta {
  stopReason: string | null;
  model: string;
  fallbackUsed: boolean;
  refusal?: { category: string | null; explanation: string | null } | null;
  usage: { inputTokens: number; outputTokens: number };
}

/** A non-fatal call failure, written by the CLI instead of an answer. */
export interface OutputError {
  kind: string;
  message: string;
}

interface Stored<T> {
  value: T;
  source: "model" | "placeholder";
  note?: string;
}

interface Answers {
  answers: Clarification[];
  skipped?: boolean;
  reason?: string;
}

type Outcome<T> = { ok: T } | { retry: string } | { fatal: string };
/** A finished step carries `note` when its value is a placeholder rather than a model answer. */
type Resolved<T> = { value: T; note?: string } | { pending: PendingTask } | { fail: string };

/** A failed step that fresh tries can get past: every failure resolve() reports is one. */
const failedRetry = (reason: string): Step => ({ kind: "failed", reason, retryable: true });
/** A failed step that only a new run (or a fix outside the run) gets past. */
const failedFinal = (reason: string): Step => ({ kind: "failed", reason, retryable: false });

/** Why a task ran out of tries: the last reason, whether it was a call failure that may pass, and the last rejected answer. */
interface GiveUp {
  lastError: string;
  /** The call kept failing in a way that says nothing about the task (network, rate limit, overload, timeout). */
  transient: boolean;
  rejectedText: string | null;
}

interface AttemptRecord {
  count: number;
  lastError: string;
  /** Provider error kind when the last try was a failed call, absent when an answer was rejected. */
  lastKind?: string;
}

export function outputPath(taskId: string): string {
  return `outputs/${taskId}.txt`;
}

/** Where a reviewer's review is kept. Reviewers get their own folder so no reviewer id can land on another step's file. */
export function reviewPath(reviewerId: string): string {
  return `review/reviewers/${reviewerId}.json`;
}

/** state/attempts.json, rebuilt: its text is shown to whoever answers the task again, so it is kept to one short line. */
function attempts(store: RunStore): Record<string, AttemptRecord> {
  const raw = store.readJson<Record<string, unknown>>("state/attempts.json");
  const out: Record<string, AttemptRecord> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [id, value] of Object.entries(raw)) {
    if (!value || typeof value !== "object") continue;
    const r = value as Record<string, unknown>;
    const count = typeof r.count === "number" && Number.isInteger(r.count) && r.count >= 0 ? Math.min(r.count, 100) : 0;
    out[id] = { count, lastError: oneLine(r.lastError, 400), ...(typeof r.lastKind === "string" ? { lastKind: oneLine(r.lastKind, 40) } : {}) };
  }
  return out;
}

const transientNote = (what: string, g: GiveUp) =>
  `${what} kept failing (${g.lastError}). Finished steps are saved; resume the run to try again.`;

function pendingFor(store: RunStore, task: ModelTask, attempt: number, previousError: string | null): PendingTask {
  const outputFile = store.path(outputPath(task.id));
  store.mkdir("outputs");
  const promptRel = `tasks/${task.id}.md`;
  store.writeText(promptRel, renderTaskFile({ task, outputFile, attempt, previousError }));
  return { task, promptFile: store.path(promptRel), outputFile, attempt, previousError };
}

/**
 * One task's life cycle: done (artifact exists), answered (ingest it), failed
 * (placeholder or retry), or still to run.
 */
function resolve<T>(
  store: RunStore,
  ctx: PipelineContext,
  task: ModelTask,
  artifact: string,
  ingest: (raw: string, stopReason: string) => Outcome<T>,
  onGiveUp: (g: GiveUp) => { value: T; note: string } | { fail: string },
): Resolved<T> {
  const done = store.readJson<Stored<T>>(artifact);
  // The note is read back from the run folder and ends up in the warnings: one short line.
  if (done) return done.source === "placeholder" ? { value: done.value, note: oneLine(done.note, 300) || "a placeholder" } : { value: done.value };

  const tries = attempts(store);
  const record: AttemptRecord = tries[task.id] ?? { count: 0, lastError: "" };
  const giveUp = (): Resolved<T> => {
    const rejectedText = store.readText(`outputs/rejected/${task.id}.${record.count}.txt`);
    const g = onGiveUp({ lastError: record.lastError, transient: record.lastKind !== undefined && isTransientKind(record.lastKind), rejectedText });
    if ("fail" in g) return { fail: g.fail };
    store.writeJson(artifact, { value: g.value, source: "placeholder", note: g.note } satisfies Stored<T>);
    return { value: g.value, note: g.note };
  };
  const reject = (reason: string, rejectedRel: string | null, kind?: string): Resolved<T> => {
    record.count += 1;
    // One short line, whatever it was built from (an error file in the run folder, a model's words).
    reason = oneLine(reason, 400);
    record.lastError = reason;
    if (kind) record.lastKind = kind;
    else delete record.lastKind;
    tries[task.id] = record;
    store.writeJson("state/attempts.json", tries);
    if (rejectedRel) {
      const text = store.readText(rejectedRel);
      if (text !== null) store.writeText(`outputs/rejected/${task.id}.${record.count}.txt`, text);
      store.remove(rejectedRel);
    }
    store.remove(`outputs/${task.id}.meta.json`);
    store.remove(`outputs/${task.id}.error.json`);
    if (record.count >= ctx.maxAttempts) return giveUp();
    return { pending: pendingFor(store, task, record.count + 1, reason) };
  };

  const err = store.readJson<OutputError>(`outputs/${task.id}.error.json`);
  if (err) return reject(`the call failed: ${err.message}`, null, typeof err.kind === "string" ? err.kind : "unknown");

  const out = outputPath(task.id);
  const raw = store.readText(out);
  if (raw !== null) {
    const meta = store.readJson<OutputMeta>(`outputs/${task.id}.meta.json`);
    const outcome = ingest(raw, meta?.stopReason ?? "");
    if ("ok" in outcome) {
      store.writeJson(artifact, { value: outcome.ok, source: "model" } satisfies Stored<T>);
      return { value: outcome.ok };
    }
    if ("fatal" in outcome) {
      // Keep the answer and what the provider said about it for the record, but out of the way: left
      // in place, every resume or retry would read it again and fail the same way without asking the model.
      store.writeText(`outputs/rejected/${task.id}.declined.txt`, raw);
      if (meta) store.writeJson(`outputs/rejected/${task.id}.declined.meta.json`, meta);
      store.remove(out);
      store.remove(`outputs/${task.id}.meta.json`);
      return { fail: outcome.fatal + refusalDetail(meta) };
    }
    return reject(outcome.retry, out);
  }
  if (record.count >= ctx.maxAttempts) return giveUp();
  return { pending: pendingFor(store, task, record.count + 1, record.count > 0 ? record.lastError : null) };
}

/** The provider's own words on a refusal, when it gave any: they tell the person what to rephrase. */
function refusalDetail(meta: OutputMeta | null): string {
  const r = meta?.refusal;
  const said = [r?.category, r?.explanation]
    .filter((x): x is string => typeof x === "string" && x.trim() !== "")
    .map((x) => x.replace(/\s+/g, " ").trim().slice(0, 300));
  return said.length ? ` The provider's reason: ${said.join(": ")}.` : "";
}

/** A summary this short cannot stand in for a text of over 12,000 characters (the target is about 600 words). */
const MIN_SUMMARY_CHARS = 200;

function resolveCompress(store: RunStore, ctx: PipelineContext, id: string, text: string): Resolved<string> {
  return resolve<string>(
    store,
    ctx,
    compressTask(id, text),
    `${id.startsWith("enhance") ? "enhance" : "review"}/compressed.json`,
    (raw, stop) => {
      // As in the hosted function: a summary that was declined, cut off or empty is not used.
      if (stop === "refusal") return { retry: "the model declined to summarize it" };
      if (stop === "max_tokens") return { retry: "the summary was cut off at the output cap" };
      if (!raw.trim()) return { retry: "the summary was empty" };
      // A harness has no stop reason to report: a one-line "I can't summarize this" would otherwise become the request every reviewer reads.
      if (raw.trim().length < MIN_SUMMARY_CHARS) return { retry: `the summary is under ${MIN_SUMMARY_CHARS} characters, too short to stand in for the text` };
      return { ok: raw.trim() };
    },
    // An outage is worth a resume (the summary keeps every reviewer call small). A summary the model
    // would not or could not write is not worth stopping for: read the full text instead.
    (g) => (g.transient ? { fail: transientNote("The call that summarizes the long text", g) } : { value: text, note: `no summary (${g.lastError}), so the full text was read instead` }),
  );
}

function resolveEnhancePass(
  store: RunStore,
  ctx: PipelineContext,
  stage: EnhanceStage,
  idea: string,
  specialistInput: string,
  clarifications: Clarification[],
  notes: Set<string>,
  /** "screen": the safety screen alone, no rewrite and no questions (a quick review). */
  depth: "screen" | "full" = "full",
): { step: Step } | { result: EnhanceResult } {
  // Specialists only read the idea, never the answers, so the second pass reuses the first pass's analyses.
  const specialists: Partial<Record<SpecialistId, Record<string, unknown>>> = {};
  const pending: PendingTask[] = [];
  const failed: string[] = [];
  const ids = depth === "screen" ? SPECIALIST_IDS.filter((sid) => sid === "prompt_security") : SPECIALIST_IDS;
  for (const sid of ids) {
    const r = resolve<Record<string, unknown>>(
      store,
      ctx,
      // The safety screen always reads the person's full text, never the summary (the shared rule).
      specialistTask("initial", sid, sharedSpecialistInput(sid, idea, specialistInput)),
      `enhance/initial/${sid}.json`,
      (raw, stop) => ingestSpecialistAnswer(sid, raw, stop),
      (g) => {
        if (g.transient) return { fail: transientNote(`The ${sid} specialist's call`, g) };
        // An answer that was never usable: keep what can be read from it (a cut-off screen may still list its flags), marked incomplete.
        if (g.rejectedText !== null) return { value: recoveredSpecialist(g.rejectedText), note: `its answer could not be used (${g.lastError})` };
        return { value: { _failed: true }, note: `it could not run (${g.lastError})` };
      },
    );
    if ("pending" in r) pending.push(r.pending);
    else if ("fail" in r) failed.push(r.fail);
    else {
      specialists[sid] = r.value;
      // Say so whenever a specialist gave no result: its call failed, the model declined, or the answer was never usable.
      const why = r.note ?? (r.value._refused === true ? "the model declined to run it" : r.value._failed === true ? "it could not run" : null);
      if (sid !== "prompt_security") {
        if (why) notes.add(`the ${sid.replace(/_/g, " ")} (enhancement): ${why}`);
      } else if (why || !screenHasLevel(r.value)) {
        // The safety screen matters most. Without a level the shared rules handle the idea as "caution"; the prompt must say why.
        notes.add(`the input safety screen: ${why ?? "its answer had no result"}, so the idea was handled as "caution", never "clean"`);
      } else if (r.value._truncated === true || r.value._repaired === true) {
        notes.add('the input safety screen: its answer was cut off or malformed, so it was handled as "caution" at least');
      }
    }
  }
  if (pending.length) {
    return { step: { kind: "tasks", phase: "enhance", title: depth === "screen" ? "Screen the idea (input safety check)" : "Analyze the idea (3 specialists)", tasks: pending } };
  }
  if (failed.length) return { step: failedRetry(failed.join(" ")) };
  // A blocked safety screen blocks in code: no refining call is made, and no orchestrator answer can undo it.
  const blocked = screenBlock(specialists);
  if (blocked) return { result: blocked };
  // A quick review stops here: the idea is reviewed as written, with the screen's level and flags.
  if (depth === "screen") return { result: screenOnlyResult(specialists) };

  const orch = resolve<EnhanceResult>(
    store,
    ctx,
    enhanceOrchestratorTask(stage, idea, specialists, clarifications),
    `enhance/${stage}/orchestrator.json`,
    (raw, stop) => ingestEnhanceOrchestrator(raw, stop, specialists),
    (g) => ({
      fail: g.transient
        ? transientNote("Refining the idea", g)
        : `The enhancement step failed (${g.lastError}). Run again with --no-enhance to review the idea as written.`,
    }),
  );
  if ("pending" in orch) {
    return { step: { kind: "tasks", phase: "enhance", title: stage === "initial" ? "Refine the idea" : "Refine the idea with your answers", tasks: [orch.pending] } };
  }
  if ("fail" in orch) return { step: failedRetry(orch.fail) };
  return { result: orch.value };
}

function validClarifications(a: Answers | null): Clarification[] {
  if (!a || !Array.isArray(a.answers)) return [];
  return a.answers
    .filter((c) => c && typeof c.question === "string" && typeof c.answer === "string" && c.answer.trim() !== "")
    .map((c) => ({ question: c.question.trim(), answer: c.answer.trim() }))
    .slice(0, 12);
}

export const ANSWERS_FILE = "enhance/answers.json";

export function writeAnswers(store: RunStore, answers: Clarification[], skipped: boolean, reason?: string): void {
  store.writeJson(ANSWERS_FILE, { answers, skipped, ...(reason ? { reason } : {}) } satisfies Answers);
}

const CONCERN_LEVELS = new Set(["critical", "high", "medium", "low", "none"]);

/** board.json is read back from the run folder, so check its shape before trusting it. */
function readBoard(store: RunStore): BoardPick | null | "unreadable" {
  const board = store.readJson<BoardPick>("board.json");
  if (!board) return null;
  const ok =
    Array.isArray(board.members) &&
    board.members.length > 0 &&
    // Never more reviewers than a board can hold, and never one twice: each member is a model call.
    board.members.length <= MAX_REVIEWERS &&
    new Set(board.members.map((m) => (m ? m.id : ""))).size === board.members.length &&
    board.members.every((m) => m && typeof m.id === "string" && AGENT_ID.test(m.id) && typeof m.name === "string" && typeof m.custom === "boolean");
  if (!ok) return "unreadable";
  // Names are printed in reasons and warnings: a built-in's name comes from this build, a custom one is cut to one short line.
  const members = board.members.map((m) => ({ ...m, name: (m.custom ? "" : REVIEWER_BY_ID.get(m.id)?.name) || oneLine(m.name, 80) || m.id }));
  return { ...board, members };
}

/** Where a run started with "auto" keeps the tier it picked, so a later command (or a later build) reviews it the same way. */
export const TIER_FILE = "state/tier.json";

export interface RunTier {
  tier: ReviewTier;
  /** The tier was picked from the idea's text, not named by the person. */
  auto: boolean;
  /** Why "auto" picked it. Fixed words and counts from this build, never text from the run folder. */
  reason: string;
}

/**
 * The tier a run is reviewed at. A named tier comes from run.json. "auto" is picked from the idea's
 * own text the first time and stored; only one of the three tier words is ever read back.
 */
export function runTier(store: RunStore): RunTier {
  const choice = store.meta().options.tier ?? DEFAULT_TIER;
  if (choice !== "auto") return { tier: choice, auto: false, reason: "" };
  const kept = store.readJson<{ tier?: unknown }>(TIER_FILE);
  if (kept && isReviewTier(kept.tier)) return { tier: kept.tier, auto: true, reason: "picked when the run started" };
  const pick = pickTier((store.readText("idea.md") ?? "").trim());
  store.writeJson(TIER_FILE, { tier: pick.tier, reason: pick.reason, signals: pick.signals });
  return { tier: pick.tier, auto: true, reason: pick.reason };
}

export function advance(store: RunStore, ctx: PipelineContext): Step {
  try {
    return advanceRun(store, ctx);
  } catch (e) {
    // A board problem found late (for example in a run folder that was edited) is a failed step like any other:
    // the caller prints it and records it, instead of the command dying without a word.
    if (e instanceof BoardError) return failedFinal(`${e.message}. Start a new run.`);
    throw e;
  }
}

function advanceRun(store: RunStore, ctx: PipelineContext): Step {
  const meta = store.meta();
  const opts = meta.options;
  const idea = (store.readText("idea.md") ?? "").trim();
  if (!idea) return failedFinal("The run has no idea text (idea.md is empty).");

  let board = readBoard(store);
  if (board === "unreadable") return failedFinal("This run's board.json is not a board this tool wrote. Start a new run.");
  // run.json can ask for less than the command allows, never more: it cannot turn the project's reviewers on,
  // and nothing it says is put into a command this tool prints. But a run that was started with them must
  // not quietly pick its board without them.
  if (!board && opts.projectAgents === true) {
    if (!ctx.projectAgents) {
      return failedFinal(
        "This run says it was started with the project's reviewers (--project-agents), and this command did not load them. If you started it that way, run the same command again with --project-agents added; otherwise start a new run.",
      );
    }
    // The flag alone loads whatever the current folder holds. From another folder that is nothing, so check the ids the run recorded.
    const loaded = new Set(ctx.customAgents.filter((c) => c.source === "project").map((c) => c.id));
    const recorded = opts.projectAgentIds ?? [];
    const absent = recorded.filter((id) => !loaded.has(id));
    if (absent.length > 0) {
      return failedFinal(
        `This run was started with this project's reviewers, and ${absent.join(", ")} ${absent.length === 1 ? "is" : "are"} not loaded from .agent-review/agents in the current folder now. Either this is not the folder the run was started in, or the file was removed or can no longer be read, or a reviewer with the same id now exists in your own reviewers folder. Fix that and run the same command again, or start a new run.`,
      );
    }
  }
  /** What the finished prompt was written without: placeholders for steps that gave no usable answer. */
  const placeholders = new Set<string>();

  let request = idea;
  let enhancement: EnhanceResult | null = null;
  let clarifications: Clarification[] = [];
  const tier = runTier(store).tier;
  const refine = TIERS[tier].refine;

  if (opts.enhance) {
    let specialistInput = idea;
    // The safety screen reads the full text, so a screen-only pass needs no summary.
    if (refine === "full" && idea.length > COMPRESS_THRESHOLD_CHARS) {
      const c = resolveCompress(store, ctx, "enhance-compress", idea);
      if ("pending" in c) return { kind: "tasks", phase: "enhance", title: "Summarize the long idea", tasks: [c.pending] };
      if ("fail" in c) return failedRetry(c.fail);
      specialistInput = c.value;
      if (c.note) placeholders.add(`the summary of the long idea: ${c.note}`);
    }
    const first = resolveEnhancePass(store, ctx, "initial", idea, specialistInput, [], placeholders, refine);
    if ("step" in first) return first.step;
    enhancement = first.result;
    if (enhancement.enhancement_status === "blocked") {
      return { kind: "blocked", reason: "The input safety screen blocked this idea.", flags: enhancement.security_flags };
    }

    let answers = store.readJson<Answers>(ANSWERS_FILE);
    if (!answers) {
      if (enhancement.follow_up_questions.length === 0) {
        writeAnswers(store, [], false, "no questions");
      } else if (opts.ask) {
        return { kind: "questions", questions: enhancement.follow_up_questions, answersFile: store.path(ANSWERS_FILE), refinedPrompt: enhancement.refined_prompt };
      } else {
        writeAnswers(store, [], true, "not asked; the questions are carried as unconfirmed assumptions");
      }
      answers = store.readJson<Answers>(ANSWERS_FILE);
    }
    clarifications = validClarifications(answers);
    const asked = enhancement.follow_up_questions;
    if (clarifications.length > 0) {
      const second = resolveEnhancePass(store, ctx, "further", idea, specialistInput, clarifications, placeholders);
      if ("step" in second) return second.step;
      enhancement = second.result;
      if (enhancement.enhancement_status === "blocked") {
        return { kind: "blocked", reason: "The input safety screen blocked this idea after your answers.", flags: enhancement.security_flags };
      }
    }
    // Questions nobody answered must not vanish: carry them into the brief as unconfirmed.
    // They go first; the brief's own limit decides how many fit, and a warning says if any did not.
    const answered = new Set(clarifications.map((c) => c.question));
    const unanswered = asked.filter((q) => !answered.has(q));
    if (unanswered.length > 0) {
      enhancement = {
        ...enhancement,
        unresolved_assumptions: [
          ...unanswered.map((q) => `Unanswered question: ${q}`),
          ...enhancement.unresolved_assumptions,
        ],
      };
    }
    request = enhancement.refined_prompt || idea;
  }
  if (store.readText("request.md")?.trim() !== request) store.writeText("request.md", request + "\n");

  // ── Board (free, no model call) ──
  // A reviewer the run needs is not there. No retry is offered: the same command would fail the same way until
  // the cause outside the run is fixed, and the flag is the person's to add, never this tool's to print.
  const notLoaded = (ids: string[], what: string): Step => {
    const back = "put it back and run the same command again, or start a new run";
    // Only what the code knows: where the reviewer came from is not recorded, so no cause is asserted.
    const hint = ctx.projectAgents
      ? `Its file was removed, renamed or can no longer be read: ${back}.`
      : `It is not among the reviewers this command loaded. If it is one of this project's reviewers and you chose to use them, the command needs --project-agents. Otherwise its file in your reviewers folder was removed, renamed or can no longer be read: ${back}.`;
    // Only strings with the shape of an id are printed: these come from files in the run folder.
    const shown = ids.filter((id) => AGENT_ID.test(id)).slice(0, 10);
    return failedFinal(`${what} ${shown.length ? shown.join(", ") : "a reviewer"}, which is not loaded. ${hint}`);
  };
  if (!board) {
    let pick: BoardPick;
    try {
      pick = pickBoard(request, ctx.customAgents, opts.exclude, opts.include, tier);
    } catch (e) {
      if (e instanceof BoardError) return failedFinal(`${e.message} Start a new run with fewer --include ids.`);
      throw e;
    }
    // run.json's ids were cut down to id-shaped strings when it was read; one that is unknown now is a reviewer this command did not load.
    if (pick.unknown_includes.length > 0) return notLoaded(pick.unknown_includes, "This run asked for");
    store.writeJson("board.json", pick);
    board = pick;
  }
  const customById = new Map(ctx.customAgents.map((c) => [c.id, c]));
  // A custom reviewer on the board must still be loaded: never review without it silently.
  const missing = board.members.filter((m) => m.custom && !customById.has(m.id) && !store.exists(reviewPath(m.id))).map((m) => m.id);
  if (missing.length > 0) return notLoaded(missing, "This run's board includes");
  // A built-in this build does not have (a run from another version, or an edited board): same rule, never review without it silently.
  const gone = board.members.filter((m) => !m.custom && !REVIEWER_BY_ID.has(m.id) && !store.exists(reviewPath(m.id))).map((m) => m.id);
  if (gone.length > 0) return failedFinal(`This run's board includes ${gone.join(", ")}, which this version of agent-review does not have. Start a new run.`);

  // ── Reviews ──
  let reviewInput = request;
  if (request.length > COMPRESS_THRESHOLD_CHARS) {
    const c = resolveCompress(store, ctx, "review-compress", request);
    if ("pending" in c) return { kind: "tasks", phase: "review", title: "Summarize the long request for the reviewers", tasks: [c.pending] };
    if ("fail" in c) return failedRetry(c.fail);
    reviewInput = c.value;
    if (c.note) placeholders.add(`the summary of the long request: ${c.note}`);
  }
  const pending: PendingTask[] = [];
  const failedReviewers: string[] = [];
  const reviews: Array<{ member: BoardMember; result: Record<string, unknown>; placeholder: boolean }> = [];
  for (const member of board.members) {
    const custom = member.custom ? customById.get(member.id) : undefined;
    if (member.custom ? !custom : !REVIEWER_BY_ID.has(member.id)) {
      // Its instructions are not available. Only reached when the review was already finished (see the checks above): reuse it.
      const kept = store.readJson<Stored<Record<string, unknown>>>(reviewPath(member.id));
      if (kept) {
        reviews.push({ member, result: kept.value, placeholder: kept.source === "placeholder" });
        if (kept.source === "placeholder") placeholders.add(`${member.name}: ${oneLine(kept.note, 300) || "a placeholder"}`);
        else if (kept.value._refused === true) placeholders.add(`${member.name}: the model declined to review it`);
      }
      continue;
    }
    const r = resolve<Record<string, unknown>>(
      store,
      ctx,
      // The person's own words go to the Scope Cutter only when the safety screen was clean (or never ran):
      // under "caution" the original still holds the text the refined request left out. Same rule as the web app.
      reviewerTask(member, reviewInput, !enhancement || enhancement.overall_security_level === "clean" ? idea : undefined, custom),
      reviewPath(member.id),
      ingestReviewAnswer,
      (g) => {
        if (g.transient) return { fail: `${member.name}: ${g.lastError}` };
        // An answer that never parsed: keep whatever can be read from it, marked incomplete.
        if (g.rejectedText !== null) return { value: recoveredReview(g.rejectedText), note: `its answer could not be read (${g.lastError})` };
        return { value: failedReview(), note: `it could not run (${g.lastError})` };
      },
    );
    if ("pending" in r) pending.push(r.pending);
    else if ("fail" in r) failedReviewers.push(r.fail);
    else {
      reviews.push({ member, result: r.value, placeholder: r.note !== undefined });
      if (r.note) placeholders.add(`${member.name}: ${r.note}`);
      else if (r.value._refused === true) placeholders.add(`${member.name}: the model declined to review it`);
    }
  }
  if (pending.length) return { kind: "tasks", phase: "review", title: `Review (${pending.length} of ${board.members.length} reviewers)`, tasks: pending };
  if (failedReviewers.length) {
    return failedRetry(
      `The model calls for ${failedReviewers.length} of ${board.members.length} reviewers kept failing, so the brief was not written from a partial board. ${failedReviewers.join("; ")}. The other reviews are saved; resume the run to try these again.`,
    );
  }

  // A verdict needs at least one real review (the hosted function stops here too).
  // A placeholder with no concern level is an answer nothing could be read from (in harness mode a model that
  // declines writes prose, and there is no stop reason to say so).
  // Judged by content: an answer without one of the five concern levels holds no review ("{}", a decline
  // written as JSON, the shell kept of an unreadable answer), whether or not it was stored as a placeholder.
  const nothingIn = (r: { result: Record<string, unknown> }): boolean =>
    r.result._refused === true || r.result._failed === true || typeof r.result.concern_level !== "string" || !CONCERN_LEVELS.has(r.result.concern_level);
  if (reviews.every(nothingIn) && !store.exists("review/verdict.json")) {
    return failedFinal("Every reviewer declined, failed or gave an answer that could not be read, so there is nothing to base a verdict on. Rephrase the idea and start a new run.");
  }
  const named = reviews.map((r) => ({ name: r.member.name, result: r.result, custom: r.member.custom }));
  const v = resolve<Record<string, unknown> | null>(
    store,
    ctx,
    verdictTask(reviewInput, named),
    "review/verdict.json",
    ingestVerdict,
    (g) => {
      if (g.transient) return { fail: transientNote("The board's verdict call", g) };
      // An answer that never came whole is never an approval, but a ruling that holds the build back is kept.
      const kept = g.rejectedText !== null ? salvageVerdict(g.rejectedText) : null;
      if (kept) return { value: kept, note: "its answer was cut off or malformed; the ruling was kept, but conditions may be missing" };
      return { value: null, note: "no usable verdict; the brief is written from the reviews alone" };
    },
  );
  if ("pending" in v) return { kind: "tasks", phase: "review", title: "Write the board's verdict", tasks: [v.pending] };
  if ("fail" in v) return failedRetry(v.fail);
  const verdict = v.value;
  // No verdict at all: the model declined to give one, or no answer was usable. A kept ruling gets its
  // warning from the brief's own checks instead (the verdict is marked partial there).
  if (verdict === null) placeholders.add(`the verdict: ${v.note ?? "the model declined to give one; the brief is written from the reviews alone"}`);

  // ── Synthesis ──
  const body: SynthesisBody = {
    original_input: idea,
    final_prompt: request,
    clarifications,
    enhancement: enhancement
      ? {
          inferred_intent: enhancement.inferred_intent,
          changes_made: enhancement.changes_made,
          security_flags: enhancement.security_flags,
          unresolved_assumptions: enhancement.unresolved_assumptions,
        }
      : null,
    agent_reviews: reviews.map((r) => ({ id: r.member.id, name: r.member.name, custom: r.member.custom, result: r.result })),
    verdict,
  };
  const checked = synthesisInput(body);
  if ("retry" in checked) {
    const why = placeholders.size ? ` (${[...placeholders].join("; ")})` : "";
    return failedFinal(`The reviews cannot be turned into a ${opts.outcome === "ideation" ? "report" : "brief"}: ${checked.retry}${why}. Start a new run once the cause is fixed.`);
  }
  const input: SynthesisInput = checked.ok;
  // The brief's input check drops a review whose id it does not accept. A reviewer that was asked for and
  // answered must never go missing without a word.
  const keptIds = new Set(input.reviews.map((r) => r.id));
  const dropped = body.agent_reviews.filter((r) => !keptIds.has(r.id)).map((r) => `${r.name} (${r.id})`);
  if (dropped.length > 0) {
    return failedFinal(`The brief cannot use the review from ${dropped.join(", ")}: that reviewer id is not accepted there. Rename the reviewer (its file's id) and start a new run.`);
  }

  // What every ending says about the run it was written from.
  const runWarnings = (what: string): string[] => {
    const w: string[] = [];
    for (const p of placeholders) w.push(`Written without a full answer from ${p}.`);
    const passed = body.enhancement?.unresolved_assumptions.length ?? 0;
    const kept = input.enhancement?.unresolved_assumptions.length ?? 0;
    if (kept < passed) w.push(`${passed - kept} of ${passed} unconfirmed assumptions (unanswered questions first) did not fit the ${what}'s limit and were left out; see enhance/ in the run folder.`);
    // The hint is about the board, for the person, and never part of the file itself.
    if (noSpecialistMatched(request, board, opts.exclude)) {
      w.push(COVERAGE_HINT);
      const close = closeReviewersHint(request, board, opts.exclude);
      if (close) w.push(close);
    }
    return w;
  };

  // ── The ending the person chose: a report for themselves, or (the default) a brief for a coding agent ──
  if ((opts.outcome ?? "prompt") === "ideation") {
    const end = ENDING.ideation;
    const r = resolve<IdeationReport>(
      store,
      ctx,
      ideationTask(input),
      end.artifact,
      ingestIdeation,
      (g) => ({ fail: `Writing the ideation report failed (${g.lastError}). Retry it (resume with your key, or retry inside a coding agent).` }),
    );
    if ("pending" in r) return { kind: "tasks", phase: "synthesis", title: "Write the ideation report", tasks: [r.pending] };
    if ("fail" in r) return failedRetry(r.fail);
    const finished = finishIdeation(r.value, input);
    const report = redact(finished.text);
    const warnings = [...finished.warnings, ...runWarnings("report")];
    if (store.readText(end.file) !== report) store.writeText(end.file, report);
    store.writeJson(end.result, { warnings, report: finished.report });
    return { kind: "done", outcome: "ideation", reportFile: store.path(end.file), report, warnings };
  }

  const b = resolve<CodingBrief>(
    store,
    ctx,
    synthesisTask(input),
    ENDING.prompt.artifact,
    ingestBrief,
    (g) => ({ fail: `Writing the coding-agent prompt failed (${g.lastError}). Retry it (resume with your key, or retry inside a coding agent).` }),
  );
  if ("pending" in b) return { kind: "tasks", phase: "synthesis", title: "Write the coding-agent prompt", tasks: [b.pending] };
  if ("fail" in b) return failedRetry(b.fail);

  const finished = finishPrompt(b.value, input);
  // Masked here, not only where it is written: the caller may print it or save it to a file of the person's.
  const prompt = redact(finished.prompt);
  const warnings = [...finished.warnings, ...runWarnings("brief")];
  // The tool never picks the ending. It may say, once, that the other one exists.
  if (heldBack(finished.readiness)) warnings.push(IDEATION_HINT);
  if (store.readText("prompt.md") !== prompt) store.writeText("prompt.md", prompt);
  store.writeJson("synthesis/result.json", { readiness: finished.readiness, raised_from: finished.raisedFrom, warnings, brief: finished.brief });
  return { kind: "done", outcome: "prompt", promptFile: store.path("prompt.md"), prompt, readiness: finished.readiness, warnings };
}

/** Phase a role's usage counts toward. The last call of a run is the "final step", whichever ending it writes. */
export function phaseOf(role: ModelRole, taskId: string): "enhancement" | "review" | "final step" | "generation" {
  if (taskId.startsWith("enhance")) return "enhancement";
  if (role === "synthesis" || role === "ideation") return "final step";
  if (role === "agent_generation") return "generation";
  return "review";
}
