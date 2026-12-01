import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { baseModelTable } from "../src/core/models.ts";
import { MockClient, mockAnswer } from "../src/providers/mock.ts";
import { ProviderError, type ModelTask } from "../src/providers/types.ts";
import { advance, writeAnswers, type Step } from "../src/run/pipeline.ts";
import { readUsage, runToCompletion, summarizeUsage } from "../src/run/runner.ts";
import { RunStore } from "../src/run/store.ts";
import { OPTS, tempHome } from "./helpers.ts";

const models = baseModelTable();
const ctx = { customAgents: [], maxAttempts: 2 };
const IDEA = "Build a to-do web app with sign-in and per-user lists. Users must never see each other's lists.";

test("API mode: the whole pipeline runs to a prompt, every call is in usage.jsonl", async () => {
  const t = tempHome();
  try {
    const store = RunStore.create(path.join(t.dir, "runs"), IDEA, { mode: "api", options: OPTS, toolVersion: "test" });
    const client = new MockClient();
    const step = await runToCompletion(store, ctx, { client, models, concurrency: 3 });
    assert.equal(step.kind, "done");
    assert.equal(store.meta().status, "done");
    const prompt = store.readText("prompt.md") ?? "";
    assert.match(prompt, /## How to work/);
    assert.match(prompt, /Never deploy/);
    const usage = readUsage(store);
    assert.equal(usage.length, client.calls.length);
    const phases = summarizeUsage(usage).byPhase.map((p) => p.phase);
    assert.deepEqual(phases, ["enhancement", "review", "coding prompt"]);
    // Questions were not asked, so they are carried into the brief as unconfirmed.
    const synthTask = client.calls.find((c) => c.role === "synthesis") as ModelTask;
    assert.match(synthTask.user, /Unanswered question: Who are the users\?/);
    // The runs folder keeps itself out of git.
    assert.equal(fs.readFileSync(path.join(t.dir, "runs", ".gitignore"), "utf8").trim().split("\n").pop(), "*");
  } finally {
    t.cleanup();
  }
});

test("a key-level error stops the run at once and the run resumes later", async () => {
  const t = tempHome();
  try {
    const store = RunStore.create(path.join(t.dir, "runs"), IDEA, { mode: "api", options: OPTS, toolVersion: "test" });
    let calls = 0;
    const failing = {
      provider: "mock",
      async complete(): Promise<never> {
        calls++;
        throw new ProviderError("auth", "The API rejected the key.");
      },
    };
    await assert.rejects(runToCompletion(store, ctx, { client: failing, models, concurrency: 3 }), /rejected the key/);
    assert.ok(calls <= 3, `stopped after ${calls} calls`);
    assert.equal(store.meta().status, "failed");
    const step = await runToCompletion(store, ctx, { client: new MockClient(), models, concurrency: 3 });
    assert.equal(step.kind, "done");
  } finally {
    t.cleanup();
  }
});

test("an invalid answer is retried once, then the reviewer becomes a placeholder", async () => {
  const t = tempHome();
  try {
    const store = RunStore.create(path.join(t.dir, "runs"), IDEA, { mode: "api", options: { ...OPTS, enhance: false }, toolVersion: "test" });
    let verdictTries = 0;
    const client = new MockClient((task) => {
      if (task.role === "verdict" && verdictTries++ === 0) return { text: "not json at all" };
      if (task.id === "reviewer-qa") return { text: "", stopReason: "refusal" };
      return { text: mockAnswer(task) };
    });
    const step = await runToCompletion(store, ctx, { client, models, concurrency: 2 });
    assert.equal(step.kind, "done");
    assert.equal(verdictTries, 2);
    assert.ok(store.exists("outputs/rejected/verdict.1.txt"));
    const qa = store.readJson<{ value: Record<string, unknown> }>("review/reviewers/qa.json");
    assert.equal(qa?.value._refused, true);
  } finally {
    t.cleanup();
  }
});

test("asked questions wait for answers; answered ones reach the second pass", async () => {
  const t = tempHome();
  try {
    const store = RunStore.create(path.join(t.dir, "runs"), IDEA, { mode: "api", options: { ...OPTS, ask: true }, toolVersion: "test" });
    const client = new MockClient();
    const waiting = await runToCompletion(store, ctx, { client, models, concurrency: 3 });
    assert.equal(waiting.kind, "questions");
    assert.equal(store.meta().status, "needs_answers");
    writeAnswers(store, [{ question: "Who are the users?", answer: "Just me and my partner." }], false);
    const done = await runToCompletion(store, ctx, { client, models, concurrency: 3 });
    assert.equal(done.kind, "done");
    const further = client.calls.find((c) => c.id === "enhance-further-orchestrator");
    assert.ok(further && further.user.includes("Just me and my partner."));
    // Specialists ran once: the second pass reuses their analyses.
    assert.equal(client.calls.filter((c) => c.role === "enhance_specialist").length, 3);
  } finally {
    t.cleanup();
  }
});

test("harness mode: task files in, answer files out, a bad answer is sent back with the reason", () => {
  const t = tempHome();
  try {
    const store = RunStore.create(path.join(t.dir, "runs"), IDEA, { mode: "harness", options: { ...OPTS, ask: false }, toolVersion: "test" });
    const hctx = { customAgents: [], maxAttempts: 3 };
    let step: Step = advance(store, hctx);
    let rounds = 0;
    let sentBack = false;
    while (step.kind === "tasks" && rounds++ < 20) {
      for (const p of step.tasks) {
        const file = fs.readFileSync(p.promptFile, "utf8");
        assert.match(file, /This is a writing task/);
        assert.ok(file.includes(p.outputFile));
        if (p.task.role === "verdict" && !sentBack) {
          fs.writeFileSync(p.outputFile, "I think it is fine.");
          sentBack = true;
        } else {
          if (p.task.role === "verdict") assert.match(file, /Your previous answer was rejected/);
          fs.writeFileSync(p.outputFile, mockAnswer(p.task));
        }
      }
      step = advance(store, hctx);
    }
    assert.equal(step.kind, "done");
    assert.ok(sentBack);
    assert.equal(readUsage(store).length, 0, "harness mode records no API usage");
  } finally {
    t.cleanup();
  }
});

test("the skill script drives a run with JSON steps and never needs a key", () => {
  const t = tempHome();
  const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../skills/agent-review/scripts/agent-review.mjs");
  if (!fs.existsSync(script)) return; // built by `npm run build`; `npm run check` builds first
  try {
    const env = { ...t.env, ANTHROPIC_API_KEY: "" };
    const run = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [script, ...args], { cwd: t.dir, env, encoding: "utf8" }));
    const first = run("start", "--no-ask");
    assert.equal(first.status, "needs_idea");
    fs.writeFileSync(first.idea_file, IDEA);
    let step = run("next", first.run);
    let rounds = 0;
    while (step.status === "tasks" && rounds++ < 20) {
      for (const task of step.tasks) {
        const md = fs.readFileSync(task.task_file, "utf8");
        const role = /# agent-review task: (\S+)/.exec(md)?.[1] ?? "";
        const fake = { id: role, role: role.startsWith("reviewer-") ? "reviewer" : role === "verdict" ? "verdict" : role === "synthesis" ? "synthesis" : role.endsWith("orchestrator") ? "enhance_orchestrator" : role.endsWith("compress") ? "compress" : "enhance_specialist" } as ModelTask;
        fs.writeFileSync(task.answer_file, mockAnswer(fake));
      }
      step = run("next", step.run);
    }
    assert.equal(step.status, "done");
    assert.ok(fs.readFileSync(step.prompt_file, "utf8").includes("## Goal"));
  } finally {
    t.cleanup();
  }
});
