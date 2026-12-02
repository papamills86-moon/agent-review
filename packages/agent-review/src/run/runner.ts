// CLI mode: drive advance() to the end, running each model task with your own
// key. Token usage is recorded for every call, including failed or cancelled
// ones that the provider still billed (marked partial).

import { estimateCostUsd } from "../core/models.ts";
import type { Clarification } from "../core/stages.ts";
import { ProviderError, type ModelClient, type ModelRole, type ModelRoleConfig } from "../providers/types.ts";
import { advance, outputPath, phaseOf, writeAnswers, type OutputMeta, type PendingTask, type PipelineContext, type Step } from "./pipeline.ts";
import type { RunStore } from "./store.ts";

export interface UsageLine {
  at: string;
  task: string;
  role: ModelRole;
  type: string;
  phase: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  fallbackUsed: boolean;
  /** The call failed or was cancelled after it started: these are the tokens reported up to then. */
  partial?: true;
}

export type RunnerEvent =
  | { type: "step"; title: string; count: number }
  | { type: "task_done"; task: string; model: string; inputTokens: number; outputTokens: number; note?: string }
  | { type: "task_failed"; task: string; message: string };

export interface RunnerDeps {
  client: ModelClient;
  models: Record<ModelRole, ModelRoleConfig>;
  concurrency: number;
  /**
   * Answers to the follow-up questions. Return [] or null to skip them; return
   * undefined to stop and leave the run waiting for answers.
   */
  ask?: (questions: string[], refinedPrompt: string) => Promise<Clarification[] | null | undefined>;
  onEvent?: (e: RunnerEvent) => void;
  signal?: AbortSignal;
}

function recordUsage(store: RunStore, task: PendingTask["task"], model: string, usage: { inputTokens: number; outputTokens: number }, fallbackUsed: boolean, partial = false): void {
  const line: UsageLine = {
    at: new Date().toISOString(),
    task: task.id,
    role: task.role,
    type: task.usageType,
    phase: phaseOf(task.role, task.id),
    model,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    fallbackUsed,
    ...(partial ? { partial: true as const } : {}),
  };
  store.appendLine("usage.jsonl", JSON.stringify(line));
}

async function pool<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const item = items[next++] as T;
      await fn(item);
    }
  });
  await Promise.all(workers);
}

async function executeTasks(store: RunStore, tasks: PendingTask[], deps: RunnerDeps): Promise<void> {
  const local = new AbortController();
  const onAbort = () => local.abort();
  deps.signal?.addEventListener("abort", onAbort, { once: true });
  let fatal: ProviderError | null = null;
  try {
    await pool(tasks, deps.concurrency, async ({ task }) => {
      if (fatal || local.signal.aborted) return;
      const cfg = deps.models[task.role];
      try {
        const result = await deps.client.complete(task, cfg, local.signal);
        recordUsage(store, task, result.model, result.usage, result.fallbackUsed);
        const meta: OutputMeta = {
          stopReason: result.stopReason,
          model: result.model,
          fallbackUsed: result.fallbackUsed,
          refusal: result.refusal ?? null,
          usage: result.usage,
        };
        store.writeJson(`outputs/${task.id}.meta.json`, meta);
        store.writeText(outputPath(task.id), result.text);
        const note = result.stopReason === "refusal" ? "declined" : result.stopReason === "max_tokens" ? "cut off at the cap" : result.fallbackUsed ? `answered by fallback ${result.model}` : undefined;
        deps.onEvent?.({ type: "task_done", task: task.id, model: result.model, inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens, ...(note ? { note } : {}) });
      } catch (err) {
        const e = err instanceof ProviderError ? err : new ProviderError("unknown", err instanceof Error ? err.message : String(err));
        if (e.usage) recordUsage(store, task, cfg.model, e.usage, false, true);
        if (e.fatal) {
          fatal = fatal ?? e;
          local.abort();
          return;
        }
        store.writeJson(`outputs/${task.id}.error.json`, { kind: e.kind, message: e.message });
        deps.onEvent?.({ type: "task_failed", task: task.id, message: e.message });
      }
    });
  } finally {
    deps.signal?.removeEventListener("abort", onAbort);
  }
  if (fatal) throw fatal;
  if (deps.signal?.aborted) throw new ProviderError("aborted", "Stopped.");
}

/** Runs the pipeline until it is done, blocked, failed or waiting for answers. */
export async function runToCompletion(store: RunStore, ctx: PipelineContext, deps: RunnerDeps): Promise<Step> {
  for (let guard = 0; guard < 100; guard++) {
    // Ctrl-C between steps (after the calls in flight finished) still stops the run.
    if (deps.signal?.aborted) {
      store.updateMeta({ status: "failed", error: { kind: "aborted", message: "Stopped." } });
      throw new ProviderError("aborted", "Stopped.");
    }
    const step = advance(store, ctx);
    if (step.kind === "tasks") {
      deps.onEvent?.({ type: "step", title: step.title, count: step.tasks.length });
      try {
        await executeTasks(store, step.tasks, deps);
      } catch (err) {
        const e = err instanceof ProviderError ? err : new ProviderError("unknown", String(err));
        store.updateMeta({ status: "failed", error: { kind: e.kind, message: e.message } });
        throw e;
      }
      continue;
    }
    if (step.kind === "questions") {
      const answers = deps.ask ? await deps.ask(step.questions, step.refinedPrompt) : undefined;
      if (answers === undefined) {
        store.updateMeta({ status: "needs_answers" });
        return step;
      }
      const list = answers ?? [];
      writeAnswers(store, list, list.length === 0, list.length === 0 ? "skipped by the person" : undefined);
      store.updateMeta({ status: "in_progress" });
      continue;
    }
    if (step.kind === "done") store.updateMeta({ status: "done", error: null });
    else if (step.kind === "failed") store.updateMeta({ status: "failed", error: { kind: "pipeline", message: step.reason } });
    else if (step.kind === "blocked") store.updateMeta({ status: "failed", error: { kind: "blocked", message: step.reason } });
    return step;
  }
  throw new Error("The pipeline did not settle after 100 steps; this is a bug. The run folder shows where it stopped.");
}

export interface UsageSummary {
  byPhase: Array<{ phase: string; inputTokens: number; outputTokens: number; calls: number; costUsd: number | null }>;
  total: { inputTokens: number; outputTokens: number; calls: number; costUsd: number | null };
  /** Calls that failed or were cancelled mid-response; their output tokens may be undercounted. */
  partialCalls: number;
}

export function readUsage(store: RunStore): UsageLine[] {
  const text = store.readText("usage.jsonl");
  if (!text) return [];
  const out: UsageLine[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as UsageLine);
    } catch {
      /* skip a torn line */
    }
  }
  return out;
}

export function summarizeUsage(lines: UsageLine[]): UsageSummary {
  const order = ["enhancement", "review", "final step", "generation"];
  // Runs made before the ideation report existed call the last phase "coding prompt".
  const phase = (l: UsageLine): string => (l.phase === "coding prompt" ? "final step" : l.phase);
  const map = new Map<string, { inputTokens: number; outputTokens: number; calls: number; costUsd: number | null }>();
  let costKnown = true;
  for (const l of lines) {
    const row = map.get(phase(l)) ?? { inputTokens: 0, outputTokens: 0, calls: 0, costUsd: 0 };
    row.inputTokens += l.inputTokens;
    row.outputTokens += l.outputTokens;
    row.calls += 1;
    const c = estimateCostUsd(l.model, l.inputTokens, l.outputTokens);
    if (c === null) {
      row.costUsd = null;
      costKnown = false;
    } else if (row.costUsd !== null) {
      row.costUsd += c;
    }
    map.set(phase(l), row);
  }
  const byPhase = [...map.entries()]
    .sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0]))
    .map(([phase, r]) => ({ phase, ...r }));
  const total = byPhase.reduce(
    (t, r) => ({ inputTokens: t.inputTokens + r.inputTokens, outputTokens: t.outputTokens + r.outputTokens, calls: t.calls + r.calls, costUsd: t.costUsd === null || r.costUsd === null ? null : t.costUsd + r.costUsd }),
    { inputTokens: 0, outputTokens: 0, calls: 0, costUsd: costKnown ? 0 : null } as UsageSummary["total"],
  );
  return { byPhase, total, partialCalls: lines.filter((l) => l.partial === true).length };
}
