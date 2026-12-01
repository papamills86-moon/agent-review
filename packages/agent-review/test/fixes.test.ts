// Regression tests for the findings of the first independent review: reserved
// reviewer ids, outages, usage of failed calls, Ctrl-C at the questions, board
// flags, run-folder trust, exit codes, assumptions, quoting and redaction.

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { baseModelTable } from "../src/core/models.ts";
import { askOnTerminal } from "../src/cli/commands-api.ts";
import { checkBoardFlags } from "../src/cli/commands-harness.ts";
import { shellQuote, UsageError } from "../src/cli/util.ts";
import { AnthropicClient } from "../src/providers/anthropic.ts";
import { MockClient, mockAnswer } from "../src/providers/mock.ts";
import { ProviderError, type ModelTask } from "../src/providers/types.ts";
import { advance, type Step } from "../src/run/pipeline.ts";
import { readUsage, runToCompletion, summarizeUsage } from "../src/run/runner.ts";
import { latestRun, listRuns, RunError, RunStore } from "../src/run/store.ts";
import { loadCustomAgents, parseReviewerFile, type CustomReviewer } from "../src/storage/agents-store.ts";
import { cli, DATA_ENGINEER, IDEA, OPTS, taskFromFile, tempHome } from "./helpers.ts";

const models = baseModelTable();
const ctx = { customAgents: [] as CustomReviewer[], maxAttempts: 2 };

// ─── Finding 1: reserved ids, and reviews in a folder of their own ─────────

test("a reviewer cannot take an id the board uses for its own steps", () => {
  const file = (id: string) => `---\nid: ${id}\nname: X\ntags: [alpha, beta]\n---\nX reviewer. Lens: things.`;
  for (const id of ["verdict", "compressed", "compress", "synthesis"]) {
    assert.throws(() => parseReviewerFile(file(id), `/x/${id}.md`, "user"), /reserved/, id);
  }
  const t = tempHome();
  try {
    const dir = path.join(t.env.AGENT_REVIEW_HOME as string, "agents");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "verdict.md"), file("verdict"));
    const loaded = loadCustomAgents({ builtinIds: ["security"], env: t.env });
    assert.equal(loaded.agents.length, 0);
    assert.match(loaded.warnings.join("\n"), /reserved/);
  } finally {
    t.cleanup();
  }
});

test("a custom reviewer's review is kept apart from the verdict", async () => {
  const t = tempHome();
  try {
    const store = RunStore.create(path.join(t.dir, "runs"), IDEA, { mode: "api", options: { ...OPTS, enhance: false, include: ["data-engineer"] }, toolVersion: "test" });
    const client = new MockClient();
    const step = await runToCompletion(store, { customAgents: [DATA_ENGINEER], maxAttempts: 2 }, { client, models, concurrency: 3 });
    assert.equal(step.kind, "done");
    assert.ok(store.exists("review/reviewers/data-engineer.json"));
    assert.ok(client.calls.some((c) => c.id === "reviewer-data-engineer"));
    assert.equal(client.calls.filter((c) => c.role === "verdict").length, 1, "the verdict step ran");
    const verdict = store.readJson<{ value: Record<string, unknown> }>("review/verdict.json");
    assert.equal(typeof verdict?.value.verdict, "string");
  } finally {
    t.cleanup();
  }
});

// ─── Finding 2: outages stop the run; resume redoes only what is missing ──

test("a full outage stops the run with nothing faked, and resume finishes it", async () => {
  const t = tempHome();
  try {
    const store = RunStore.create(path.join(t.dir, "runs"), IDEA, { mode: "api", options: OPTS, toolVersion: "test" });
    const down = {
      provider: "mock",
      async complete(): Promise<never> {
        throw new ProviderError("network", "Could not reach the Anthropic API (ECONNRESET).");
      },
    };
    const step = await runToCompletion(store, ctx, { client: down, models, concurrency: 3 });
    assert.equal(step.kind, "failed");
    assert.match((step as { reason: string }).reason, /kept failing/);
    assert.equal(store.meta().status, "failed");
    assert.ok(!store.exists("enhance/initial/clarity_analyst.json"), "no placeholder was stored");

    store.remove("state/attempts.json"); // what resume and retry do
    const done = await runToCompletion(store, ctx, { client: new MockClient(), models, concurrency: 3 });
    assert.equal(done.kind, "done");
    assert.deepEqual((done as { warnings: string[] }).warnings.filter((w) => /without a full answer/.test(w)), []);
  } finally {
    t.cleanup();
  }
});

test("a partial outage does not write the brief from fewer reviews; resume calls only the missing reviewers", async () => {
  const t = tempHome();
  try {
    const store = RunStore.create(path.join(t.dir, "runs"), IDEA, { mode: "api", options: { ...OPTS, enhance: false }, toolVersion: "test" });
    const flaky = new MockClient((task) => {
      if (task.id === "reviewer-qa" || task.id === "reviewer-scope") throw new ProviderError("rate_limit", "Rate limited by Anthropic (429).");
      return { text: mockAnswer(task) };
    });
    const step = await runToCompletion(store, ctx, { client: flaky, models, concurrency: 3 });
    assert.equal(step.kind, "failed");
    const reason = (step as { reason: string }).reason;
    assert.match(reason, /2 of \d+ reviewers kept failing/);
    assert.match(reason, /QA Lead/);
    assert.match(reason, /Scope Cutter/);
    assert.ok(store.exists("review/reviewers/security.json"));
    assert.ok(!store.exists("review/reviewers/qa.json"));
    assert.ok(!flaky.calls.some((c) => c.role === "verdict" || c.role === "synthesis"), "nothing was written from a partial board");

    store.remove("state/attempts.json");
    const healthy = new MockClient();
    const done = await runToCompletion(store, ctx, { client: healthy, models, concurrency: 3 });
    assert.equal(done.kind, "done");
    assert.deepEqual(healthy.calls.map((c) => c.id).sort(), ["reviewer-qa", "reviewer-scope", "synthesis", "verdict"]);
  } finally {
    t.cleanup();
  }
});

test("a call error that is not transient still becomes a marked placeholder, and the prompt says so", async () => {
  const t = tempHome();
  try {
    const store = RunStore.create(path.join(t.dir, "runs"), IDEA, { mode: "api", options: { ...OPTS, enhance: false }, toolVersion: "test" });
    const client = new MockClient((task) => {
      if (task.id === "reviewer-qa") throw new ProviderError("bad_request", "Anthropic rejected the request (400): prompt too long.");
      return { text: mockAnswer(task) };
    });
    const step = await runToCompletion(store, ctx, { client, models, concurrency: 3 });
    assert.equal(step.kind, "done");
    const warnings = (step as { warnings: string[] }).warnings;
    assert.ok(warnings.some((w) => /QA Lead: it could not run/.test(w)), warnings.join("\n"));
  } finally {
    t.cleanup();
  }
});

// ─── Finding 3: usage of billed calls that fail ───────────────────────────

function sse(res: http.ServerResponse, events: Array<[string, unknown]>): void {
  for (const [event, data] of events) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

const MESSAGE_START: [string, unknown] = [
  "message_start",
  { type: "message_start", message: { id: "msg_test", type: "message", role: "assistant", model: "claude-haiku-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1234, output_tokens: 1 } } },
];
const TEXT_START: [string, unknown] = ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }];
const TEXT_DELTA: [string, unknown] = ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: '{"concern' } }];

async function withServer(handler: (res: http.ServerResponse) => void, fn: (url: string) => Promise<void>): Promise<void> {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      handler(res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const PLAIN_TASK: ModelTask = { id: "reviewer-qa", role: "reviewer", usageType: "agent", system: "s", user: "u" };
const TEST_KEY = "sk-ant-test-000000000000000000000000";

test("a stream that errors after it started reports the tokens it was billed", async () => {
  await withServer(
    (res) => {
      sse(res, [MESSAGE_START, TEXT_START, TEXT_DELTA, ["error", { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }]]);
      res.end();
    },
    async (url) => {
      const client = new AnthropicClient({ apiKey: TEST_KEY, baseURL: url }, { maxRetries: 0 });
      await assert.rejects(client.complete(PLAIN_TASK, models.reviewer), (e: unknown) => {
        assert.ok(e instanceof ProviderError);
        assert.equal(e.kind, "overloaded");
        assert.deepEqual(e.usage, { inputTokens: 1234, outputTokens: 1 });
        return true;
      });
    },
  );
});

test("a stream cancelled mid-answer (Ctrl-C) reports the tokens it was billed", async () => {
  await withServer(
    (res) => sse(res, [MESSAGE_START, TEXT_START, TEXT_DELTA]), // then hangs
    async (url) => {
      const client = new AnthropicClient({ apiKey: TEST_KEY, baseURL: url }, { maxRetries: 0 });
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 300);
      await assert.rejects(client.complete(PLAIN_TASK, models.reviewer, ac.signal), (e: unknown) => {
        assert.ok(e instanceof ProviderError);
        assert.equal(e.kind, "aborted");
        assert.equal(e.usage?.inputTokens, 1234);
        return true;
      });
    },
  );
});

test("the runner writes a failed call's billed tokens to usage.jsonl, marked partial", async () => {
  const t = tempHome();
  try {
    const store = RunStore.create(path.join(t.dir, "runs"), IDEA, { mode: "api", options: { ...OPTS, enhance: false }, toolVersion: "test" });
    const client = {
      provider: "mock",
      async complete(): Promise<never> {
        throw new ProviderError("overloaded", "Overloaded.", { usage: { inputTokens: 50, outputTokens: 5 } });
      },
    };
    const step = await runToCompletion(store, ctx, { client, models, concurrency: 3 });
    assert.equal(step.kind, "failed");
    const lines = readUsage(store);
    assert.ok(lines.length > 0);
    assert.ok(lines.every((l) => l.partial === true && l.inputTokens === 50));
    assert.equal(summarizeUsage(lines).partialCalls, lines.length);
  } finally {
    t.cleanup();
  }
});

// ─── Finding 4: Ctrl-C at a follow-up question stops the run ──────────────

test("Ctrl-C at a question stops instead of running the board", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  output.resume();
  const asked = askOnTerminal(["Who are the users?", "Which platforms?"], "A to-do app.", { input, output, terminal: true });
  setTimeout(() => input.write("\x03"), 50);
  assert.equal(await asked, undefined);
});

test("end of input at a question keeps the answers so far", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  output.resume();
  const asked = askOnTerminal(["Who are the users?", "Which platforms?"], "A to-do app.", { input, output, terminal: true });
  setTimeout(() => {
    input.write("Just me\r");
    setTimeout(() => input.end(), 50);
  }, 50);
  assert.deepEqual(await asked, [{ question: "Who are the users?", answer: "Just me" }]);
});

test("the runner leaves a run waiting for answers when asking returns nothing", async () => {
  const t = tempHome();
  try {
    const store = RunStore.create(path.join(t.dir, "runs"), IDEA, { mode: "api", options: { ...OPTS, ask: true }, toolVersion: "test" });
    const client = new MockClient();
    const step = await runToCompletion(store, ctx, { client, models, concurrency: 3, ask: async () => undefined });
    assert.equal(step.kind, "questions");
    assert.equal(store.meta().status, "needs_answers");
    assert.ok(!client.calls.some((c) => c.role === "reviewer"), "no reviewer ran");
  } finally {
    t.cleanup();
  }
});

test("Ctrl-C between steps stops the run before the next step starts", async () => {
  const t = tempHome();
  try {
    const store = RunStore.create(path.join(t.dir, "runs"), IDEA, { mode: "api", options: OPTS, toolVersion: "test" });
    const client = new MockClient();
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(runToCompletion(store, ctx, { client, models, concurrency: 3, signal: ac.signal }), (e: unknown) => e instanceof ProviderError && e.kind === "aborted");
    assert.equal(client.calls.length, 0);
    assert.equal(store.meta().status, "failed");
  } finally {
    t.cleanup();
  }
});

// ─── Finding 5: board flags are checked before anything is created ────────

test("bad --include and --exclude are refused up front", () => {
  const opts = (include: string[], exclude: string[] = []) => ({ ...OPTS, include, exclude });
  assert.throws(() => checkBoardFlags(opts(["llm", "rollout", "compliance", "product"]), []), (e: unknown) => e instanceof UsageError && /at most 7/.test(e.message));
  assert.throws(() => checkBoardFlags(opts(["nope"]), []), (e: unknown) => e instanceof UsageError && /Unknown reviewer id/.test(e.message));
  assert.throws(() => checkBoardFlags(opts([], ["nope"]), []), /Unknown reviewer id/);
  assert.throws(() => checkBoardFlags(opts([], ["security"]), []), /cannot be excluded/);
  assert.throws(() => checkBoardFlags(opts(["llm"], ["llm"]), []), /both included and excluded/);
  checkBoardFlags(opts(["llm", "data-engineer"], ["qa"]), [DATA_ENGINEER]);
});

test("a board that cannot be built fails the run instead of crashing it", () => {
  const t = tempHome();
  try {
    const store = RunStore.create(path.join(t.dir, "runs"), IDEA, { mode: "harness", options: { ...OPTS, enhance: false, include: ["llm", "rollout", "compliance", "product"] }, toolVersion: "test" });
    const step = advance(store, { customAgents: [], maxAttempts: 3 });
    assert.equal(step.kind, "failed");
    assert.match((step as { reason: string }).reason, /at most 7/);
  } finally {
    t.cleanup();
  }
});

test("run with too many --include ids exits 2 and leaves no run behind", () => {
  const t = tempHome();
  try {
    const r = cli("bin", ["run", "--no-enhance", "--include", "llm,rollout,compliance,product,backend", "Build a thing"], { cwd: t.dir, env: { ...t.env, AGENT_REVIEW_PROVIDER: "mock" } });
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /at most 7/);
    assert.ok(!fs.existsSync(path.join(t.dir, ".agent-review", "runs")));
  } finally {
    t.cleanup();
  }
});

test("run with a key command that fails leaves no run behind", () => {
  const t = tempHome();
  try {
    const home = t.env.AGENT_REVIEW_HOME as string;
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ anthropic: { apiKeyCommand: "false" } }), { mode: 0o600 });
    const r = cli("bin", ["run", "--no-enhance", "Build a thing"], { cwd: t.dir, env: t.env });
    assert.equal(r.status, 1, r.stderr);
    assert.ok(!fs.existsSync(path.join(t.dir, ".agent-review", "runs")));
  } finally {
    t.cleanup();
  }
});

// ─── Finding 6: a run folder is not trusted ───────────────────────────────

test("a symbolic link anywhere in a run folder is refused", () => {
  const t = tempHome();
  try {
    const runs = path.join(t.dir, "runs");
    const outside = path.join(t.dir, "outside");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "secret.txt"), "not for the model");

    const a = RunStore.create(runs, IDEA, { mode: "harness", options: OPTS, toolVersion: "test" });
    fs.symlinkSync(outside, a.path("tasks"));
    assert.throws(() => advance(a, { customAgents: [], maxAttempts: 3 }), (e: unknown) => e instanceof RunError && /symbolic link/.test(e.message));
    assert.deepEqual(fs.readdirSync(outside), ["secret.txt"], "nothing was written outside the run");

    const b = RunStore.create(runs, "", { mode: "harness", options: OPTS, toolVersion: "test" });
    fs.symlinkSync(path.join(outside, "secret.txt"), b.path("idea.md"));
    assert.throws(() => b.readText("idea.md"), /symbolic link/);

    const link = path.join(runs, "linked-run");
    fs.symlinkSync(b.dir, link);
    assert.throws(() => new RunStore(link).meta(), /symbolic link/);
    assert.ok(!listRuns(runs).some((m) => m.id === "linked-run"));
  } finally {
    t.cleanup();
  }
});

test('"last" ignores a run dated in the future and a run.json copied from another run', () => {
  const t = tempHome();
  try {
    const runs = path.join(t.dir, "runs");
    const older = RunStore.create(runs, "first idea", { mode: "harness", options: OPTS, toolVersion: "test" });
    const newer = RunStore.create(runs, "second idea", { mode: "harness", options: OPTS, toolVersion: "test" });
    older.writeJson("run.json", { ...older.meta(), created_at: "2026-01-01T00:00:00.000Z" });
    newer.writeJson("run.json", { ...newer.meta(), created_at: "2026-01-02T00:00:00.000Z" });
    assert.equal(latestRun(runs)?.id, newer.meta().id);
    older.writeJson("run.json", { ...older.meta(), created_at: "2099-01-01T00:00:00.000Z" });
    assert.equal(latestRun(runs)?.id, newer.meta().id);
    const copy = path.join(runs, "copied");
    fs.mkdirSync(copy);
    fs.writeFileSync(path.join(copy, "run.json"), JSON.stringify({ ...newer.meta(), created_at: "2098-01-01T00:00:00.000Z" }));
    assert.ok(!listRuns(runs).some((m) => m.created_at.startsWith("2098")));
  } finally {
    t.cleanup();
  }
});

test("run.json cannot turn on a project's reviewers; the command must", () => {
  const t = tempHome();
  try {
    const store = RunStore.create(path.join(t.dir, "runs"), IDEA, { mode: "harness", options: { ...OPTS, enhance: false, include: ["data-engineer"], projectAgents: true }, toolVersion: "test" });
    const first = advance(store, { customAgents: [{ ...DATA_ENGINEER, source: "project" }], maxAttempts: 3, projectAgents: true });
    assert.equal(first.kind, "tasks");
    const later = advance(store, { customAgents: [], maxAttempts: 3, projectAgents: false });
    assert.equal(later.kind, "failed");
    assert.match((later as { reason: string }).reason, /data-engineer.*--project-agents/);
  } finally {
    t.cleanup();
  }
});

test("the skill carries --project-agents in the commands it prints, and refuses to continue without it", () => {
  const t = tempHome();
  try {
    const agents = path.join(t.dir, ".agent-review", "agents");
    fs.mkdirSync(agents, { recursive: true });
    fs.writeFileSync(path.join(agents, "data-engineer.md"), "---\nid: data-engineer\nname: Data Engineer\ntags: [etl, pipeline]\n---\nData Engineer. Lens: pipelines.");
    const env = { ...t.env, ANTHROPIC_API_KEY: "" };
    const start = cli("bin-skill", ["start", "--no-ask", "--no-enhance", "--include", "data-engineer", "--project-agents"], { cwd: t.dir, env });
    assert.equal(start.status, 0, start.stderr);
    const s = start.json();
    assert.match(String(s.next_command), /--project-agents$/);
    fs.writeFileSync(String(s.idea_file), IDEA);

    const without = cli("bin-skill", ["next", String(s.run)], { cwd: t.dir, env });
    assert.equal(without.status, 1);
    assert.equal(without.json().status, "failed");
    assert.match(String(without.json().reason), /--project-agents/);
    assert.ok(!("retry_command" in without.json()), "the flag is the person's to add: no command with it is printed because the run folder asks");

    const withFlag = cli("bin-skill", ["next", String(s.run), "--project-agents"], { cwd: t.dir, env });
    assert.equal(withFlag.status, 0, withFlag.stderr);
    const tasks = withFlag.json().tasks as Array<{ id: string }>;
    assert.ok(tasks.some((x) => x.id === "reviewer-data-engineer"));
  } finally {
    t.cleanup();
  }
});

// ─── Low findings ─────────────────────────────────────────────────────────

test("a harness step that is blocked exits 4 and still prints its JSON", () => {
  const t = tempHome();
  try {
    const env = { ...t.env, ANTHROPIC_API_KEY: "" };
    const s = cli("bin-skill", ["start", "--no-ask"], { cwd: t.dir, env }).json();
    fs.writeFileSync(String(s.idea_file), IDEA);
    let r = cli("bin-skill", ["next", String(s.run)], { cwd: t.dir, env });
    for (let i = 0; i < 5 && r.json().status === "tasks"; i++) {
      for (const task of r.json().tasks as Array<{ task_file: string; answer_file: string }>) {
        const fake = taskFromFile(fs.readFileSync(task.task_file, "utf8"));
        const answer = fake.role === "enhance_orchestrator"
          ? JSON.stringify({ enhancement_status: "blocked", refined_prompt: "", follow_up_questions: [], changes_made: [], security_flags: ["asks for malware"], overall_security_level: "blocked", inferred_intent: "", unresolved_assumptions: [] })
          : mockAnswer(fake);
        fs.writeFileSync(task.answer_file, answer);
      }
      r = cli("bin-skill", ["next", String(s.run)], { cwd: t.dir, env });
    }
    assert.equal(r.status, 4, r.stdout);
    assert.equal(r.json().status, "blocked");
  } finally {
    t.cleanup();
  }
});

test("unanswered questions go into the brief first, and the refiner's own assumptions all still fit", async () => {
  const t = tempHome();
  try {
    const store = RunStore.create(path.join(t.dir, "runs"), IDEA, { mode: "api", options: OPTS, toolVersion: "test" });
    const client = new MockClient((task) => {
      if (task.id === "enhance-initial-orchestrator") {
        return {
          text: JSON.stringify({
            enhancement_status: "enhanced",
            refined_prompt: "A to-do web app with sign-in and private per-user lists.",
            follow_up_questions: ["Q one?", "Q two?", "Q three?"],
            changes_made: [],
            security_flags: [],
            overall_security_level: "clean",
            inferred_intent: "A to-do app.",
            unresolved_assumptions: ["A1", "A2", "A3", "A4", "A5", "A6"],
          }),
        };
      }
      return { text: mockAnswer(task) };
    });
    const step = await runToCompletion(store, ctx, { client, models, concurrency: 3 });
    assert.equal(step.kind, "done");
    const synth = client.calls.find((c) => c.role === "synthesis") as ModelTask;
    for (const q of ["Q one?", "Q two?", "Q three?"]) assert.ok(synth.user.includes(`Unanswered question: ${q}`), q);
    // Three unanswered questions plus the refiner's six assumptions is nine, which is the brief's limit.
    for (const a of ["A1", "A2", "A3", "A4", "A5", "A6"]) assert.ok(synth.user.includes(a), `${a} reached the brief`);
    const warnings = (step as { warnings: string[] }).warnings;
    assert.ok(!warnings.some((w) => /did not fit/.test(w)), warnings.join("\n"));
  } finally {
    t.cleanup();
  }
});

test("printed commands quote paths for the shell they run in", () => {
  assert.equal(shellQuote("/home/me/run", "linux"), "/home/me/run");
  assert.equal(shellQuote("/home/me/my run", "linux"), "'/home/me/my run'");
  assert.equal(shellQuote("/home/me/it's", "linux"), "'/home/me/it'\\''s'");
  // Windows: forward slashes (a bare backslash is an escape in Git Bash), double quotes for spaces,
  // and single quotes when double quotes would let PowerShell or Git Bash expand the value.
  assert.equal(shellQuote("C:\\Users\\me\\run", "win32"), "C:/Users/me/run");
  assert.equal(shellQuote("C:\\Users\\Jo Ann\\run", "win32"), '"C:/Users/Jo Ann/run"');
  assert.equal(shellQuote("C:\\Users\\O'Neil\\run", "win32"), '"C:/Users/O\'Neil/run"');
  assert.equal(shellQuote("C:\\work\\app$(Start-Process calc)\\run", "win32"), "'C:/work/app$(Start-Process calc)/run'");
  assert.equal(shellQuote("C:\\work\\a`b\\run", "win32"), "'C:/work/a`b/run'");
  assert.equal(shellQuote("C:\\work\\$it's\\run", "win32"), "'C:/work/$it''s/run'");
});

test("everything printed is redacted, config show included", () => {
  const t = tempHome();
  try {
    const home = t.env.AGENT_REVIEW_HOME as string;
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ anthropic: { apiKeyCommand: "printf sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ" } }), { mode: 0o600 });
    const r = cli("bin", ["config", "show"], { cwd: t.dir, env: t.env });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!r.stdout.includes("ABCDEFGHIJKLMNOP"), r.stdout);
    assert.ok(!r.stderr.includes("ABCDEFGHIJKLMNOP"));
  } finally {
    t.cleanup();
  }
});

// ─── Reviewer answers with no JSON at all ─────────────────────────────────

test("harness: a reviewer answer in prose is sent back with the reason", () => {
  const t = tempHome();
  try {
    const store = RunStore.create(path.join(t.dir, "runs"), IDEA, { mode: "harness", options: { ...OPTS, enhance: false }, toolVersion: "test" });
    const hctx = { customAgents: [], maxAttempts: 3 };
    let step: Step = advance(store, hctx);
    let sentBack = false;
    let resent = false;
    for (let i = 0; i < 20 && step.kind === "tasks"; i++) {
      for (const p of step.tasks) {
        if (p.task.id === "reviewer-qa" && !sentBack) {
          fs.writeFileSync(p.outputFile, "Looks fine to me, no concerns.");
          sentBack = true;
          continue;
        }
        if (p.task.id === "reviewer-qa") resent = p.previousError !== null && /not a JSON object/.test(p.previousError);
        fs.writeFileSync(p.outputFile, mockAnswer(p.task));
      }
      step = advance(store, hctx);
    }
    assert.equal(step.kind, "done");
    assert.ok(resent, "the QA task came back with the reason");
    assert.equal(store.readJson<{ source: string }>("review/reviewers/qa.json")?.source, "model");
  } finally {
    t.cleanup();
  }
});

test("API mode: a reviewer that answers in prose twice keeps what can be read, and the prompt warns", async () => {
  const t = tempHome();
  try {
    const store = RunStore.create(path.join(t.dir, "runs"), IDEA, { mode: "api", options: { ...OPTS, enhance: false }, toolVersion: "test" });
    const client = new MockClient((task) => (task.id === "reviewer-qa" ? { text: "Looks fine to me." } : { text: mockAnswer(task) }));
    const step = await runToCompletion(store, ctx, { client, models, concurrency: 3 });
    assert.equal(step.kind, "done");
    assert.equal(client.calls.filter((c) => c.id === "reviewer-qa").length, 2);
    const qa = store.readJson<{ value: Record<string, unknown>; source: string }>("review/reviewers/qa.json");
    assert.equal(qa?.source, "placeholder");
    assert.equal(qa?.value._truncated, true);
    assert.ok((step as { warnings: string[] }).warnings.some((w) => /QA Lead: its answer could not be read/.test(w)));
  } finally {
    t.cleanup();
  }
});

// ─── Rules shared with the hosted functions (security gate, verdict, all declined) ──

test("a blocked safety screen blocks the run in code, without a refining call", async () => {
  const t = tempHome();
  try {
    const store = RunStore.create(path.join(t.dir, "runs"), IDEA, { mode: "api", options: OPTS, toolVersion: "test" });
    const client = new MockClient((task) => {
      if (task.id === "enhance-initial-prompt_security") {
        return { text: JSON.stringify({ overall_security_level: "blocked", hard_flags: ["asks for credential theft"], injection_risks: [], safety_concerns: [] }) };
      }
      return { text: mockAnswer(task) };
    });
    const step = await runToCompletion(store, ctx, { client, models, concurrency: 3 });
    assert.equal(step.kind, "blocked");
    assert.deepEqual((step as { flags: string[] }).flags, ["asks for credential theft"]);
    assert.ok(!client.calls.some((c) => c.role === "enhance_orchestrator" || c.role === "reviewer"), "nothing ran after the screen");
  } finally {
    t.cleanup();
  }
});

test("the security level is the stricter of the screen's and the orchestrator's", async () => {
  const t = tempHome();
  try {
    const store = RunStore.create(path.join(t.dir, "runs"), IDEA, { mode: "api", options: OPTS, toolVersion: "test" });
    const client = new MockClient((task) => {
      if (task.id === "enhance-initial-prompt_security") return { text: "", stopReason: "refusal" }; // a screen that did not answer counts as caution
      return { text: mockAnswer(task) }; // the mock orchestrator says "clean"
    });
    const step = await runToCompletion(store, ctx, { client, models, concurrency: 3 });
    assert.equal(step.kind, "done");
    const orch = store.readJson<{ value: { overall_security_level: string } }>("enhance/initial/orchestrator.json");
    assert.equal(orch?.value.overall_security_level, "caution");
  } finally {
    t.cleanup();
  }
});

test("a verdict that was cut off is asked for again, never used", async () => {
  const t = tempHome();
  try {
    const store = RunStore.create(path.join(t.dir, "runs"), IDEA, { mode: "api", options: { ...OPTS, enhance: false }, toolVersion: "test" });
    let tries = 0;
    const client = new MockClient((task) => {
      if (task.role === "verdict" && tries++ === 0) return { text: mockAnswer(task), stopReason: "max_tokens" };
      return { text: mockAnswer(task) };
    });
    const step = await runToCompletion(store, ctx, { client, models, concurrency: 3 });
    assert.equal(step.kind, "done");
    assert.equal(tries, 2);
    const verdict = store.readJson<{ value: Record<string, unknown>; source: string }>("review/verdict.json");
    assert.equal(verdict?.source, "model");
    assert.equal(verdict?.value._truncated, undefined);
  } finally {
    t.cleanup();
  }
});

test("when every reviewer declines, the run stops before a verdict is paid for", async () => {
  const t = tempHome();
  try {
    const store = RunStore.create(path.join(t.dir, "runs"), IDEA, { mode: "api", options: { ...OPTS, enhance: false }, toolVersion: "test" });
    const client = new MockClient((task) => (task.role === "reviewer" ? { text: "", stopReason: "refusal" } : { text: mockAnswer(task) }));
    const step = await runToCompletion(store, ctx, { client, models, concurrency: 3 });
    assert.equal(step.kind, "failed");
    assert.match((step as { reason: string }).reason, /Every reviewer declined, failed or gave an answer that could not be read/);
    assert.ok(!client.calls.some((c) => c.role === "verdict" || c.role === "synthesis"));
  } finally {
    t.cleanup();
  }
});
