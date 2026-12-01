// Regression tests for the findings of the second independent review: key
// masking that rewrote the tool's own paths, forced reviewers that could be
// dropped, a refused brief that was replayed, planted run folders and links,
// stale error files, the skill build's guard, Windows quoting and help text.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { RESERVED_SOURCES, REVIEWERS } from "../src/core/board.ts";
import { baseModelTable } from "../src/core/models.ts";
import { isRedactionSafe, redact } from "../src/core/redact.ts";
import { BoardError, pickBoard } from "../src/core/stages.ts";
import { askOnTerminal } from "../src/cli/commands-api.ts";
import { answersInputFile, freshTries, stepJson } from "../src/cli/commands-harness.ts";
import { MockClient, mockAnswer } from "../src/providers/mock.ts";
import { ProviderError } from "../src/providers/types.ts";
import { advance, type Step } from "../src/run/pipeline.ts";
import { runToCompletion } from "../src/run/runner.ts";
import { latestRun, listRuns, newRunId, RUN_FORMAT_VERSION, RunError, RunStore } from "../src/run/store.ts";
import { loadCustomAgents, parseReviewerFile, RESERVED_IDS, type CustomReviewer } from "../src/storage/agents-store.ts";
import { cli, DATA_ENGINEER, IDEA, OPTS, ROOT, taskFromFile, tempHome } from "./helpers.ts";

const models = baseModelTable();
const ctx = { customAgents: [] as CustomReviewer[], maxAttempts: 2 };
const hctx = { customAgents: [] as CustomReviewer[], maxAttempts: 3 };
const failure = (step: Step) => step as Extract<Step, { kind: "failed" }>;
const warningsOf = (step: Step) => (step as Extract<Step, { kind: "done" }>).warnings;
const apiRun = (dir: string, idea: string, options = {}) => RunStore.create(path.join(dir, "runs"), idea, { mode: "api", options: { ...OPTS, ...options }, toolVersion: "test" });
const harnessRun = (dir: string, idea: string, options = {}) => RunStore.create(path.join(dir, "runs"), idea, { mode: "harness", options: { ...OPTS, ...options }, toolVersion: "test" });
/** What resume and retry do before they continue. */
const again = (store: RunStore) => {
  freshTries(store);
  store.updateMeta({ status: "in_progress", error: null });
};

// ─── Key masking must not touch the tool's own names ──────────────────────

test("masking leaves run ids, paths and reviewer ids alone, and still hides keys", () => {
  const own = [
    "20261129-215747Z-build-a-task-manager-for-small-9d4a",
    "2026-12-01-task-manager-teams",
    "2026-12-01-risk-desk-task-mask-2",
    "/home/me/flask-inventory-management/.agent-review/runs/20261129-215747Z-idea-9d4a",
    "risk-assessment-specialist",
    "node '/x/desk-booking-tool-for-offices/skills/agent-review/scripts/agent-review.mjs' next",
    "@scope/task-queue-worker-utilities-v2",
    "C:/Users/me/whisk-recipes-and-meal-planning/.agent-review/runs",
  ];
  for (const text of own) assert.equal(redact(text), text);
  const keys = [
    "sk-ant-api03-AbCdEf0123456789AbCdEf0123456789AbCdEf0123456789",
    "sk-ant-admin01-zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz",
    "sk-proj-AbCd1234EfGh5678IjKl9012MnOp",
    "sk-AbCd1234EfGh5678IjKl9012MnOp3456QrSt7890UvWx1234",
    "sk-svcacct-Ab1_cd-EFgh2345ijklMNOP6789",
    "AIzaSyA1234567890abcdefghijklmnopqrstuvw",
    "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
    "github_pat_11ABCDEFG0abcdefghijklmnopqrstuvwxyz0123",
  ];
  for (const key of keys) {
    const shown = redact(`error: key=${key} was rejected`);
    assert.ok(!shown.includes(key.slice(8)), key);
    assert.match(shown, /…\[redacted\]/, key);
  }
});

test("a run id is always something masking leaves alone, even when the idea starts with a key", () => {
  const key = "sk-ant-api03-AbCdEf0123456789AbCdEf0123456789AbCdEf0123456789";
  const id = newRunId(`${key} is my key, build an app with it`);
  assert.ok(isRedactionSafe(id), id);
  assert.ok(!id.toLowerCase().includes("abcdef0123456789"), id);
  assert.match(newRunId("Build a task manager for small teams"), /^\d{4}-\d{2}-\d{2}-task-manager-teams$/);
});

test("a run in a folder and with an idea that contain 'sk-' is printed, found and continued under its real path", () => {
  const t = tempHome();
  try {
    const proj = path.join(t.dir, "flask-inventory-management");
    fs.mkdirSync(proj);
    const env = { ...t.env, ANTHROPIC_API_KEY: "" };
    const start = cli("bin-skill", ["start", "--no-ask", "--no-enhance", "Build a task manager for small teams"], { cwd: proj, env });
    assert.equal(start.status, 0, start.stderr);
    const s = start.json();
    const run = String(s.run);
    assert.ok(fs.existsSync(path.join(run, "run.json")), `the printed run folder exists: ${run}`);
    assert.match(path.basename(run), /^\d{4}-\d{2}-\d{2}-task-manager-teams$/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(run, "run.json"), "utf8")).id, path.basename(run));
    for (const task of s.tasks as Array<{ task_file: string }>) assert.ok(fs.existsSync(task.task_file), task.task_file);
    assert.ok(String(s.next_command).includes(run), String(s.next_command));

    const last = cli("bin-skill", ["next", "last"], { cwd: proj, env });
    assert.equal(last.status, 0, last.stderr);
    assert.equal(last.json().run, run);
    assert.ok(cli("bin-skill", ["runs", "list"], { cwd: proj, env }).stdout.includes(path.basename(run)));
  } finally {
    t.cleanup();
  }
});

// ─── A reviewer forced on with --include is never the one dropped ─────────

test("an included reviewer that the text already triggers keeps its seat when room is made", () => {
  const text = "Add an LLM assistant that answers questions over our Postgres database: SQL schema, indexes, migrations and query plans.";
  const base = pickBoard(text, [], [], []);
  const triggered = base.members.filter((m) => !m.pinned);
  assert.equal(base.members.length, 6, "the board is full before anything is added");
  assert.ok(triggered.length >= 2);
  // The one the drop rule would take first: lowest score, last on the board.
  const weakest = triggered.reduce((a, b) => (b.score <= a.score ? b : a));
  const others = REVIEWERS.filter((r) => !r.default_on && !base.members.some((m) => m.id === r.id)).map((r) => r.id).slice(0, 2);
  const include = [weakest.id, ...others];

  const pick = pickBoard(text, [], [], include);
  assert.ok(pick.members.length <= 7);
  for (const id of include) assert.ok(pick.members.some((m) => m.id === id), `${id} is on the board`);
  assert.equal(pick.members.find((m) => m.id === weakest.id)?.reason, "Added by you");
  // More than fit is refused, exactly as the check before the run refuses it.
  const tooMany = REVIEWERS.filter((r) => !r.default_on && r.id !== weakest.id).map((r) => r.id).slice(0, 3);
  assert.throws(() => pickBoard(text, [], [], [weakest.id, ...tooMany]), BoardError);
  assert.throws(() => pickBoard("", [], [], [weakest.id, ...tooMany]), BoardError);
});

// ─── A refused brief is asked for again, and only helpful retries are offered ──

test("a brief the model declined is asked for again on resume, not replayed from the run folder", async () => {
  const t = tempHome();
  try {
    const store = apiRun(t.dir, IDEA, { enhance: false });
    let briefCalls = 0;
    const client = new MockClient((task) => {
      if (task.role === "synthesis" && briefCalls++ === 0) return { text: "", stopReason: "refusal" };
      return { text: mockAnswer(task) };
    });
    const first = await runToCompletion(store, ctx, { client, models, concurrency: 3 });
    assert.equal(first.kind, "failed");
    assert.match(failure(first).reason, /declined/);
    assert.equal(failure(first).retryable, true);
    assert.ok(!store.exists("outputs/synthesis.txt"), "the declined answer is out of the way");
    assert.ok(store.exists("outputs/rejected/synthesis.declined.txt"), "and kept for the record");

    again(store);
    const second = await runToCompletion(store, ctx, { client, models, concurrency: 3 });
    assert.equal(second.kind, "done");
    assert.equal(briefCalls, 2, "resume made a new call");
    assert.equal(client.calls.filter((c) => c.role === "reviewer").length, 4, "and no reviewer ran twice");
  } finally {
    t.cleanup();
  }
});

test("a failed step offers a retry only when a retry can help, with the flags the command itself was given", async () => {
  const t = tempHome();
  try {
    const store = apiRun(t.dir, IDEA, { enhance: false });
    const final = stepJson(store, { kind: "failed", reason: "x", retryable: false });
    assert.equal(final.retryable, false);
    assert.ok(!("retry_command" in final));
    const plain = stepJson(store, { kind: "failed", reason: "x", retryable: true });
    assert.match(String(plain.retry_command), / retry \S+$/);
    const flagged = stepJson(store, { kind: "failed", reason: "x", retryable: true }, { projectAgents: true });
    assert.match(String(flagged.retry_command), / retry \S+ --project-agents$/);

    // Every reviewer declining is final: the stored reviews would be read again, so no retry is offered.
    const client = new MockClient((task) => (task.role === "reviewer" ? { text: "", stopReason: "refusal" } : { text: mockAnswer(task) }));
    const step = await runToCompletion(store, ctx, { client, models, concurrency: 3 });
    assert.equal(step.kind, "failed");
    assert.equal(failure(step).retryable, false);
    assert.ok(!("retry_command" in stepJson(store, step)));
  } finally {
    t.cleanup();
  }
});

// ─── Reviewer ids the brief would not accept ──────────────────────────────

test('"user" is reserved, like every source name the brief keeps for itself', () => {
  for (const id of RESERVED_SOURCES) assert.ok(RESERVED_IDS.has(id), `${id} is in RESERVED_IDS`);
  assert.throws(() => parseReviewerFile("---\nid: user\nname: User Advocate\ntags: [alpha, beta]\n---\nUser Advocate. Lens: the person.", "/x/user.md", "user"), /reserved/);
});

test("a review the brief would leave out fails the run instead of going missing", async () => {
  const t = tempHome();
  try {
    // Built by hand: the reviewer file parser refuses this id, so this is the second line of defense.
    const rogue: CustomReviewer = { ...DATA_ENGINEER, id: "user", name: "User Advocate" };
    const store = apiRun(t.dir, IDEA, { enhance: false, include: ["user"] });
    const client = new MockClient();
    const step = await runToCompletion(store, { customAgents: [rogue], maxAttempts: 2 }, { client, models, concurrency: 3 });
    assert.equal(step.kind, "failed");
    assert.match(failure(step).reason, /User Advocate \(user\)/);
    assert.equal(failure(step).retryable, false);
    assert.ok(!client.calls.some((c) => c.role === "synthesis"), "no brief was paid for");
  } finally {
    t.cleanup();
  }
});

// ─── Run folders that this tool did not write ─────────────────────────────

test('"last" ignores a planted run whose date is not in the format this tool writes', () => {
  const t = tempHome();
  try {
    const runs = path.join(t.dir, "runs");
    const real = RunStore.create(runs, "my idea", { mode: "harness", options: OPTS, toolVersion: "test" });
    for (const [name, created_at] of [["planted", "Sun, 01 Jan 2023 00:00:00 GMT"], ["planted2", "2026-11-29"], ["planted3", 5]] as const) {
      fs.mkdirSync(path.join(runs, name));
      fs.writeFileSync(path.join(runs, name, "run.json"), JSON.stringify({ ...real.meta(), id: name, created_at }));
    }
    assert.equal(latestRun(runs)?.id, real.meta().id);
    assert.deepEqual(listRuns(runs).map((m) => m.id), [real.meta().id]);
  } finally {
    t.cleanup();
  }
});

test("a run made in the old folder layout is refused, not mixed with new reviews", () => {
  const t = tempHome();
  try {
    assert.equal(RUN_FORMAT_VERSION, 2);
    const store = harnessRun(t.dir, IDEA);
    const file = path.join(store.dir, "run.json");
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), version: 1 }));
    assert.throws(() => store.meta(), /different version.*format 1/);
    assert.throws(() => advance(store, hctx), RunError);
    assert.deepEqual(listRuns(path.join(t.dir, "runs")), []);
  } finally {
    t.cleanup();
  }
});

test("a board with a reviewer this build does not have fails the step instead of crashing", () => {
  const t = tempHome();
  try {
    const store = harnessRun(t.dir, IDEA, { enhance: false });
    assert.equal(advance(store, hctx).kind, "tasks");
    const board = store.readJson<{ members: Array<Record<string, unknown>> }>("board.json") as { members: Array<Record<string, unknown>> };
    store.writeJson("board.json", { ...board, members: [...board.members, { id: "oldreviewer", name: "Old Reviewer", tags: [], confidence: 1, reason: "x", pinned: false, custom: false, score: 0 }] });
    const step = advance(store, hctx);
    assert.equal(step.kind, "failed");
    assert.match(failure(step).reason, /oldreviewer, which this version of agent-review does not have/);
    assert.equal(failure(step).retryable, false);

    store.writeJson("board.json", { members: "not a list" });
    const broken = advance(store, hctx);
    assert.equal(broken.kind, "failed");
    assert.match(failure(broken).reason, /board\.json/);
  } finally {
    t.cleanup();
  }
});

test("a run started with the project's reviewers does not pick its board without them", () => {
  const t = tempHome();
  try {
    const store = harnessRun(t.dir, IDEA, { projectAgents: true });
    const without = advance(store, { customAgents: [], maxAttempts: 3, projectAgents: false });
    assert.equal(without.kind, "failed");
    assert.match(failure(without).reason, /--project-agents/);
    // The run folder only says so; it does not get this tool to print a command with the flag.
    assert.equal(failure(without).retryable, false);
    assert.ok(!("retry_command" in stepJson(store, without)));
    assert.ok(!store.exists("board.json") && store.list("tasks").length === 0, "nothing was started");
    assert.equal(advance(store, { customAgents: [], maxAttempts: 3, projectAgents: true }).kind, "tasks");
  } finally {
    t.cleanup();
  }
});

// ─── Links above the run folder, and the ignore files ─────────────────────

test("the default runs folder is never reached through a link in the project", () => {
  const t = tempHome();
  try {
    const env = { ...t.env, ANTHROPIC_API_KEY: "" };
    const elsewhere = path.join(t.dir, "elsewhere");
    fs.mkdirSync(elsewhere);
    const args = ["start", "--no-ask", "--no-enhance", "an idea"];

    const a = path.join(t.dir, "a");
    fs.mkdirSync(a);
    fs.symlinkSync(elsewhere, path.join(a, ".agent-review"));
    const first = cli("bin-skill", args, { cwd: a, env });
    assert.equal(first.status, 1, first.stdout);
    assert.match(first.stderr, /symbolic link/);

    const b = path.join(t.dir, "b");
    fs.mkdirSync(path.join(b, ".agent-review"), { recursive: true });
    fs.symlinkSync(elsewhere, path.join(b, ".agent-review", "runs"));
    const second = cli("bin-skill", args, { cwd: b, env });
    assert.equal(second.status, 1, second.stdout);
    assert.match(second.stderr, /symbolic link/);
    assert.equal(cli("bin-skill", ["runs", "list"], { cwd: b, env }).status, 1, "reading runs through the link is refused too");
    assert.deepEqual(fs.readdirSync(elsewhere), [], "nothing was written where the links point");

    // A folder the person names is theirs to choose.
    const named = cli("bin-skill", [...args, "--runs-dir", path.join(t.dir, "my-runs")], { cwd: b, env });
    assert.equal(named.status, 0, named.stderr);
  } finally {
    t.cleanup();
  }
});

test("the ignore file is never written through a link, and every run ignores itself", () => {
  const t = tempHome();
  try {
    const runs = path.join(t.dir, "runs");
    fs.mkdirSync(runs);
    const outside = path.join(t.dir, "outside.txt");
    fs.symlinkSync(outside, path.join(runs, ".gitignore")); // points at a file that does not exist yet
    const store = RunStore.create(runs, IDEA, { mode: "harness", options: OPTS, toolVersion: "test" });
    assert.ok(!fs.existsSync(outside), "no file was created through the link");
    assert.match(fs.readFileSync(path.join(store.dir, ".gitignore"), "utf8"), /^\*$/m);
  } finally {
    t.cleanup();
  }
});

test("runs stay out of git even when the project committed its own runs/.gitignore", (tc) => {
  const t = tempHome();
  try {
    const git = (...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: t.dir, encoding: "utf8" });
    if (git("init", "-q").status !== 0) return tc.skip("git is not available");
    const runs = path.join(t.dir, ".agent-review", "runs");
    fs.mkdirSync(runs, { recursive: true });
    fs.writeFileSync(path.join(runs, ".gitignore"), "# shared runs\n");
    git("add", "-A");
    assert.equal(git("commit", "-q", "-m", "init").status, 0);

    const start = cli("bin-skill", ["start", "--no-ask", "--no-enhance", "my private idea"], { cwd: t.dir, env: { ...t.env, ANTHROPIC_API_KEY: "" } });
    assert.equal(start.status, 0, start.stderr);
    assert.equal(fs.readFileSync(path.join(runs, ".gitignore"), "utf8"), "# shared runs\n", "the project's own file is left as it is");
    assert.ok(fs.existsSync(path.join(String(start.json().run), "idea.md")));
    assert.equal(git("status", "--porcelain", "-uall").stdout.trim(), "", "nothing from the run shows up as untracked");
  } finally {
    t.cleanup();
  }
});

test("a project's reviewers are not read through a link", () => {
  const t = tempHome();
  try {
    const elsewhere = path.join(t.dir, "elsewhere", "agents");
    fs.mkdirSync(elsewhere, { recursive: true });
    fs.writeFileSync(path.join(elsewhere, "data-engineer.md"), "---\nid: data-engineer\nname: Data Engineer\ntags: [etl, pipeline]\n---\nData Engineer. Lens: pipelines.");
    const proj = path.join(t.dir, "proj");
    fs.mkdirSync(path.join(proj, ".agent-review"), { recursive: true });
    fs.symlinkSync(elsewhere, path.join(proj, ".agent-review", "agents"));
    const loaded = loadCustomAgents({ builtinIds: [], cwd: proj, includeProject: true, env: t.env });
    assert.equal(loaded.agents.length, 0);
    assert.match(loaded.warnings.join("\n"), /symbolic link/);
  } finally {
    t.cleanup();
  }
});

test("the answers file the skill names gets the run folder's link check, when written and when read", () => {
  const t = tempHome();
  try {
    const env = { ...t.env, ANTHROPIC_API_KEY: "" };
    const s = cli("bin-skill", ["start"], { cwd: t.dir, env }).json();
    fs.writeFileSync(String(s.idea_file), IDEA);
    let r = cli("bin-skill", ["next", String(s.run)], { cwd: t.dir, env });
    for (let i = 0; i < 5 && r.json().status === "tasks"; i++) {
      for (const task of r.json().tasks as Array<{ task_file: string; answer_file: string }>) {
        fs.writeFileSync(task.answer_file, mockAnswer(taskFromFile(fs.readFileSync(task.task_file, "utf8"))));
      }
      r = cli("bin-skill", ["next", String(s.run)], { cwd: t.dir, env });
    }
    assert.equal(r.json().status, "questions", r.stdout);
    const answersFile = String(r.json().answers_file);
    assert.equal(answersFile, path.join(String(s.run), "answers-input.json"));

    const secret = path.join(t.dir, "secret.txt");
    fs.writeFileSync(secret, '["read through a link"]');
    fs.symlinkSync(secret, answersFile);
    const store = new RunStore(String(s.run));
    assert.throws(() => answersInputFile(store), RunError);
    const answer = cli("bin-skill", ["answer", String(s.run), "--file", answersFile], { cwd: t.dir, env });
    assert.equal(answer.status, 1, answer.stdout);
    assert.match(answer.stderr, /symbolic link/);
    assert.ok(!store.exists("enhance/answers.json"), "nothing was recorded");
    assert.equal(cli("bin-skill", ["next", String(s.run)], { cwd: t.dir, env }).status, 1, "and the step that names the file refuses it");
  } finally {
    t.cleanup();
  }
});

// ─── Fresh tries are really fresh ─────────────────────────────────────────

test("an error file left by a batch that something else stopped does not use up a fresh try", async () => {
  const t = tempHome();
  try {
    const store = apiRun(t.dir, IDEA, { enhance: false });
    let resumed = false;
    let qaCallsAfterResume = 0;
    const client = new MockClient((task) => {
      if (!resumed) {
        if (task.id === "reviewer-qa") throw new ProviderError("rate_limit", "Rate limited by Anthropic (429) after retries.");
        if (task.id === "reviewer-platform") throw new ProviderError("billing", "The account has no credit.");
      } else if (task.id === "reviewer-qa" && qaCallsAfterResume++ === 0) {
        throw new ProviderError("rate_limit", "Rate limited by Anthropic (429) after retries.");
      }
      return { text: mockAnswer(task) };
    });
    await assert.rejects(runToCompletion(store, ctx, { client, models, concurrency: 1 }), /no credit/);
    assert.ok(store.exists("outputs/reviewer-qa.error.json"), "the stopped batch left QA's error file behind");

    resumed = true;
    again(store);
    assert.ok(!store.exists("outputs/reviewer-qa.error.json"));
    const step = await runToCompletion(store, ctx, { client, models, concurrency: 1 });
    assert.equal(step.kind, "done", step.kind === "failed" ? step.reason : "");
    assert.equal(qaCallsAfterResume, 2, "QA got both of its tries");
  } finally {
    t.cleanup();
  }
});

// ─── The summary of a long request, and specialists that gave nothing ─────

const LONG_IDEA = `${IDEA} `.repeat(200);

test("an outage while summarizing a long request stops the run for a resume", async () => {
  const t = tempHome();
  try {
    const store = apiRun(t.dir, LONG_IDEA, { enhance: false });
    let down = true;
    const client = new MockClient((task) => {
      if (task.role === "compress" && down) throw new ProviderError("overloaded", "Anthropic is overloaded (529) after retries.");
      return { text: mockAnswer(task) };
    });
    const first = await runToCompletion(store, ctx, { client, models, concurrency: 3 });
    assert.equal(first.kind, "failed");
    assert.match(failure(first).reason, /summarizes the long text kept failing/);
    assert.equal(failure(first).retryable, true);
    assert.ok(!store.exists("review/compressed.json"), "no placeholder was stored");
    assert.ok(!client.calls.some((c) => c.role === "reviewer"), "no reviewer read the full text by accident");

    down = false;
    again(store);
    const second = await runToCompletion(store, ctx, { client, models, concurrency: 3 });
    assert.equal(second.kind, "done");
    assert.ok(!warningsOf(second).some((w) => /summary/.test(w)), warningsOf(second).join("\n"));
  } finally {
    t.cleanup();
  }
});

test("a summary the model declines or cuts off is not used, and the prompt's warnings say so", async () => {
  for (const stopReason of ["refusal", "max_tokens"]) {
    const t = tempHome();
    try {
      const store = apiRun(t.dir, LONG_IDEA, { enhance: false });
      const client = new MockClient((task) => (task.role === "compress" ? { text: stopReason === "refusal" ? "" : "Summary: a small", stopReason } : { text: mockAnswer(task) }));
      const step = await runToCompletion(store, ctx, { client, models, concurrency: 3 });
      assert.equal(step.kind, "done", stopReason);
      assert.ok(warningsOf(step).some((w) => /the summary of the long request: no summary .* the full text was read instead/.test(w)), warningsOf(step).join("\n"));
      const reviewer = client.calls.find((c) => c.role === "reviewer");
      assert.ok(reviewer && reviewer.user.length > 12000, "reviewers read the full text");
    } finally {
      t.cleanup();
    }
  }
});

test("when the input safety screen gives no result, the prompt's warnings say so", async () => {
  const cases: Array<[string, () => { text: string; stopReason?: string }]> = [
    ["it could not run", () => { throw new ProviderError("bad_request", "Anthropic rejected the request (400)."); }],
    ["the model declined to run it", () => ({ text: "", stopReason: "refusal" })],
  ];
  for (const [expected, answer] of cases) {
    const t = tempHome();
    try {
      const store = apiRun(t.dir, IDEA);
      const client = new MockClient((task) => (task.id === "enhance-initial-prompt_security" ? answer() : { text: mockAnswer(task) }));
      const step = await runToCompletion(store, ctx, { client, models, concurrency: 3 });
      assert.equal(step.kind, "done", expected);
      const line = warningsOf(step).find((w) => /the input safety screen/.test(w));
      assert.ok(line && line.includes(expected) && /"caution"/.test(line), warningsOf(step).join("\n"));
    } finally {
      t.cleanup();
    }
  }
});

test("harness: a reviewer that keeps answering in prose is asked three times, then what can be read is kept and named", () => {
  const t = tempHome();
  try {
    const store = harnessRun(t.dir, IDEA, { enhance: false });
    let step: Step = advance(store, hctx);
    let qaAsked = 0;
    for (let i = 0; i < 20 && step.kind === "tasks"; i++) {
      for (const p of step.tasks) {
        if (p.task.id === "reviewer-qa") {
          qaAsked++;
          fs.writeFileSync(p.outputFile, "Concern level: low. It looks fine to me.");
        } else {
          fs.writeFileSync(p.outputFile, mockAnswer(p.task));
        }
      }
      step = advance(store, hctx);
    }
    assert.equal(step.kind, "done");
    assert.equal(qaAsked, 3);
    assert.equal(store.readJson<{ source: string }>("review/reviewers/qa.json")?.source, "placeholder");
    assert.ok(warningsOf(step).some((w) => /QA Lead: its answer could not be read/.test(w)), warningsOf(step).join("\n"));
  } finally {
    t.cleanup();
  }
});

// ─── What the terminal, the skill build and the help show ─────────────────

test("questions and the refined idea shown on the terminal are masked like everything else", async () => {
  const key = `sk-ant-api03-${"Ab1".repeat(20)}`;
  const input = new PassThrough();
  const output = new PassThrough();
  let shown = "";
  output.on("data", (d: Buffer) => (shown += d.toString("utf8")));
  const asked = askOnTerminal([`Is ${key} the key to use?`], `Call the API with ${key}.`, { input, output, terminal: false });
  setTimeout(() => input.end("yes\n"), 50);
  const answers = await asked;
  assert.equal(answers?.[0]?.answer, "yes");
  assert.ok(!shown.includes(key), shown);
  assert.equal(shown.match(/sk-ant-…\[redacted\]/g)?.length, 2, shown);
});

test("the committed skill script loads only Node's file and text modules and has no way to load another", () => {
  const script = fs.readFileSync(path.resolve(ROOT, "../../skills/agent-review/scripts/agent-review.mjs"), "utf8");
  const loaded = [...new Set([...script.matchAll(/^import\s[^;\n]*?\sfrom\s+"([^"]+)";?$/gm)].map((m) => m[1] as string))].sort();
  assert.deepEqual(loaded, ["node:crypto", "node:fs", "node:os", "node:path", "node:util"]);
  for (const re of [/\brequire\s*\(/, /\bcreateRequire\b/, /\bimport\s*\(/, /\bfetch\s*\(/, /\bnew\s+WebSocket\b/, /["'](?:node:)?(?:https?|http2|net|tls|dgram|child_process|worker_threads)["']/]) {
    assert.ok(!re.test(script), String(re));
  }
});

test("the skill build's hints and help name only what that build has", () => {
  const t = tempHome();
  try {
    fs.mkdirSync(path.join(t.dir, ".agent-review", "agents"), { recursive: true });
    const env = { ...t.env, ANTHROPIC_API_KEY: "" };
    const skill = cli("bin-skill", ["agents", "list"], { cwd: t.dir, env });
    assert.equal(skill.status, 0, skill.stderr);
    assert.ok(!/agents generate|your config/.test(skill.stdout), skill.stdout);
    assert.match(skill.stdout, /agents add <file\.md>/);
    assert.match(skill.stdout, /off unless you pass --project-agents\./);
    const full = cli("bin", ["agents", "list"], { cwd: t.dir, env });
    assert.match(full.stdout, /agents generate/);
    assert.match(full.stdout, /set projectAgents in your config/);
    assert.match(cli("bin-skill", ["--help"], { cwd: t.dir, env }).stdout, /board, agents, runs and doctor print plain text/);
    assert.match(cli("bin", ["--help"], { cwd: t.dir, env }).stdout, /for a run started with run it records the\s+answers and tells you to resume/);
  } finally {
    t.cleanup();
  }
});

// ─── The verdict rule shared with the hosted function (settleVerdict) ─────

const cutVerdict = (verdict: string, proceed: boolean) =>
  `{"verdict": "${verdict}", "overall_risk": "high", "approved_to_proceed": ${proceed}, "rationale": "The data model has no owner per row, and the sign-in flow is`;

test("a verdict that keeps arriving cut off is never an approval, but a ruling that holds the build back is kept", async () => {
  const cases = [
    { name: "reject", text: cutVerdict("reject", false), kept: true },
    { name: "approve", text: cutVerdict("approve", true), kept: false },
    { name: "approve, do not proceed", text: cutVerdict("approve", false), kept: true },
  ];
  for (const c of cases) {
    const t = tempHome();
    try {
      const store = apiRun(t.dir, IDEA, { enhance: false });
      const client = new MockClient((task) => (task.role === "verdict" ? { text: c.text, stopReason: "max_tokens" } : { text: mockAnswer(task) }));
      const step = await runToCompletion(store, ctx, { client, models, concurrency: 3 });
      assert.equal(step.kind, "done", c.name);
      assert.equal(client.calls.filter((x) => x.role === "verdict").length, 2, "it was asked for twice first");
      const stored = store.readJson<{ value: Record<string, unknown> | null; source: string }>("review/verdict.json");
      assert.equal(stored?.source, "placeholder", c.name);
      const brief = client.calls.find((x) => x.role === "synthesis");
      const result = store.readJson<{ readiness: string }>("synthesis/result.json");
      const warnings = warningsOf(step).join("\n");
      if (c.kept) {
        assert.equal(stored?.value?._truncated, true, c.name);
        assert.ok(stored?.value?.verdict !== "approve", `${c.name}: an approval is never kept`);
        assert.match(brief?.user ?? "", /This verdict was cut off or malformed/, c.name);
        assert.match(warnings, /verdict was cut off or malformed/, c.name);
        assert.ok(result?.readiness === "blocked" || result?.readiness === "investigation_only", `${c.name}: readiness ${result?.readiness} is held back`);
      } else {
        assert.equal(stored?.value, null, c.name);
        assert.match(brief?.user ?? "", /no verdict/, c.name);
        assert.match(warnings, /the verdict: no usable verdict/, c.name);
      }
    } finally {
      t.cleanup();
    }
  }
});

test("a verdict reply that holds two different rulings is asked for again", async () => {
  const t = tempHome();
  try {
    const store = apiRun(t.dir, IDEA, { enhance: false });
    let tries = 0;
    const client = new MockClient((task) => {
      if (task.role !== "verdict") return { text: mockAnswer(task) };
      const real = mockAnswer(task);
      return tries++ === 0 ? { text: `Example: {"verdict": "approve", "overall_risk": "low", "approved_to_proceed": true}\nAnswer: ${real}` } : { text: real };
    });
    const step = await runToCompletion(store, ctx, { client, models, concurrency: 3 });
    assert.equal(step.kind, "done");
    assert.equal(tries, 2);
    assert.equal(store.readJson<{ value: Record<string, unknown> }>("review/verdict.json")?.value.verdict, "approve_with_conditions");
  } finally {
    t.cleanup();
  }
});

test("a safety screen answer that was cut off is not taken as clean, and the warnings say so", async () => {
  const t = tempHome();
  try {
    const store = apiRun(t.dir, IDEA);
    const client = new MockClient((task) =>
      task.id === "enhance-initial-prompt_security"
        ? { text: '{"injection_risks": [], "safety_concerns": [], "hard_flags": [], "overall_security_level": "clean"', stopReason: "max_tokens" }
        : { text: mockAnswer(task) },
    );
    const step = await runToCompletion(store, ctx, { client, models, concurrency: 3 });
    assert.equal(step.kind, "done");
    assert.ok(warningsOf(step).some((w) => /the input safety screen: its answer could not be used.*handled as "caution"/.test(w)), warningsOf(step).join("\n"));
    const orchestrator = client.calls.find((x) => x.id === "enhance-initial-orchestrator");
    assert.match(orchestrator?.user ?? "", /caution/);
  } finally {
    t.cleanup();
  }
});
