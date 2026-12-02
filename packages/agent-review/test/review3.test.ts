// Regression tests for the findings of the third independent review: keys
// that follow a line break once the text is JSON, key shapes the second
// round's masking let through, keys in the run folder's name, a linked
// .agent-review that blocked runs named by their folder, a retry command that
// turned on a project's reviewers, steps that gave no result without a
// warning, a declined brief that lost its reason, and the skill build's guard.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { generateTask, ingestGenerated } from "../src/core/generate.ts";
import { baseModelTable } from "../src/core/models.ts";
import { isRedactionSafe, redact, redactedJson } from "../src/core/redact.ts";
import { stepJson } from "../src/cli/commands-harness.ts";
import { MockClient, mockAnswer } from "../src/providers/mock.ts";
import { advance, writeAnswers, type Step } from "../src/run/pipeline.ts";
import { runToCompletion } from "../src/run/runner.ts";
import { newRunId, RunStore } from "../src/run/store.ts";
import { parseReviewerFile, type CustomReviewer } from "../src/storage/agents-store.ts";
import { cli, IDEA, OPTS, ROOT, taskFromFile, tempHome } from "./helpers.ts";

const models = baseModelTable();
const ctx = { customAgents: [] as CustomReviewer[], maxAttempts: 2 };
const hctx = { customAgents: [] as CustomReviewer[], maxAttempts: 3 };
const failure = (step: Step) => step as Extract<Step, { kind: "failed" }>;
const warningsOf = (step: Step) => (step as Extract<Step, { kind: "done" }>).warnings;
const apiRun = (dir: string, idea: string, options = {}) => RunStore.create(path.join(dir, "runs"), idea, { mode: "api", options: { ...OPTS, ...options }, toolVersion: "test" });
const harnessRun = (dir: string, idea: string, options = {}) => RunStore.create(path.join(dir, "runs"), idea, { mode: "harness", options: { ...OPTS, ...options }, toolVersion: "test" });
const SKILL_SCRIPT = path.resolve(ROOT, "../../skills/agent-review/scripts/agent-review.mjs");

// Made-up keys in the shapes the providers issue. None of them is real.
const ANT = "sk-ant-api03-hT4mQ9_xLw2Vb7RkYc0NpZ8-sJd5FgA1uE6oIiB3tKyGnHrXvWqUz_MlCjPa-O2e7D9fS4h6T1bV8kR0yN3cZ5wLxAA";
const PROJ = "sk-proj-Qw7_eRt2YuI9oPa-S4dFgH6jKl1ZxCvBn-M8qWeR5tYuI3oPaS0dFgHjKl";
const GHP = "ghp_kaxUh0JY44VatZJtumhbiWlTT2D862s0eQgS";
const GOOGLE = "AIzaSyD4k9Lm2Qx7Vb0NcR8tYw3ZpH6jFgU1eKs";
const HEX = "sk-0f3a9c7e1b5d2468ace0bdf13579a2c4";
const OPENROUTER = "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";
/** A short proxy key with hyphens (the shape LiteLLM issues): no long stretch without a hyphen, so only where it stands marks it as a key. */
const LITE = "sk-Xr3fQ2Lm-Pz7KdW0a-B4cYtU9e";
const KEYS = [ANT, PROJ, GHP, GOOGLE, HEX, OPENROUTER, LITE];
/** A stretch from the middle of the key: enough to tell that the key, not just its prefix, is there. */
const core = (key: string) => key.slice(14, 30);
const holds = (text: string, key: string) => text.includes(core(key)) || text.toLowerCase().includes(core(key).toLowerCase());

/** Files under a folder whose text holds the key, as paths relative to it. */
function filesHolding(dir: string, key: string, skip: (rel: string) => boolean = () => false): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const name of fs.readdirSync(d)) {
      const file = path.join(d, name);
      if (fs.statSync(file).isDirectory()) walk(file);
      else if (!skip(path.relative(dir, file)) && holds(fs.readFileSync(file, "utf8"), key)) out.push(path.relative(dir, file));
    }
  };
  walk(dir);
  return out.sort();
}

// ─── Key masking ──────────────────────────────────────────────────────────

test("a key that follows a line break, a tab or a control character is masked once the text is JSON", () => {
  for (const key of KEYS) {
    for (const lead of ["\n", "\t", "\r\n", "\u0001", "\b", "\f", "é", '"', "="]) {
      const value = { refined_prompt: `Use this key for now:${lead}${key}`, list: [`a${lead}${key}`] };
      // What the store and the JSON printer write.
      assert.ok(!holds(redactedJson(value), key), `value, after ${JSON.stringify(lead)}: ${key}`);
      // Text that is already JSON when it arrives (a model's raw answer).
      assert.ok(!holds(redact(JSON.stringify(value)), key), `raw JSON text, after ${JSON.stringify(lead)}: ${key}`);
      // JSON inside JSON.
      assert.ok(!holds(redact(JSON.stringify({ wrapped: JSON.stringify(value) })), key), `nested JSON, after ${JSON.stringify(lead)}: ${key}`);
    }
  }
  assert.equal(JSON.parse(redactedJson({ a: `x\n${ANT}` })).a, "x\nsk-ant-…[redacted]");
});

test("masking no longer depends on a capital letter or on what the key is glued to", () => {
  const glued = [
    `Call the chat API with ${HEX} and summarize tickets`,
    `OPENROUTER=${OPENROUTER}`,
    `OPENAI_KEY_${PROJ}`,
    `prod-${PROJ}`,
    `TOKEN_${GHP}`,
    `token${GHP}`,
    `key%3D${ANT}`,
    `Bearer%20${PROJ}`,
    `\u001b[31m${ANT}\u001b[0m`,
    `\u001b[1;32m${PROJ}`,
    `key${ANT}`,
    `key1${ANT}`,
    `KEY_${GOOGLE}`,
    `x${GOOGLE}`,
    `task-list-for-${HEX}`,
    `flask${HEX}`,
    `key%3D${LITE}`,
    `\u001b[33m${LITE}`,
    `PROXY_KEY_${LITE}`,
    `prod-${LITE}`,
    // A word that holds "sk-" before the key: every "sk-" in the stretch is judged, not only the first.
    `risk-notes-${LITE}`,
    `task-${LITE}`,
  ];
  for (const text of glued) {
    const key = KEYS.find((k) => text.includes(k)) as string;
    assert.ok(!holds(redact(text), key), text);
  }
  // A short proxy key with hyphens in it, where it stands on its own.
  assert.equal(redact(`LITELLM_KEY=${LITE}`), "LITELLM_KEY=sk-…[redacted]");
  // The prefix that stays readable never includes part of the key.
  assert.equal(redact(HEX), "sk-…[redacted]");
  assert.equal(redact(GHP), "ghp_…[redacted]");
  assert.equal(redact(GOOGLE), "AIza…[redacted]");
  assert.equal(redact(OPENROUTER), "sk-or-v1-…[redacted]");
  assert.equal(redact(PROJ), "sk-proj-…[redacted]");
});

test("the tool's own names are still left alone, also inside JSON and after an escape", () => {
  const own = [
    "20261129-215747Z-build-a-task-manager-for-small-9d4a",
    "2026-12-01-task-manager-teams",
    "2026-12-01-risk-desk-task-mask-2",
    "/home/me/flask-inventory-management/.agent-review/runs/20261129-215747Z-idea-9d4a",
    "/srv/task-550e8400-e29b-41d4-a716-446655440000/.agent-review/runs",
    "risk-assessment-specialist",
    "reviewer-task-master-for-big-projects",
    "use-sk-learn-for-forecasting-models-and-pipelines",
    "task-ant-colony-optimization-simulator-with-pheromone-trails",
    "desk-proj-2026-budget-planning-and-forecasting",
    "@scope/task-queue-worker-utilities-v2",
    "C:/Users/me/whisk-recipes-and-meal-planning/.agent-review/runs",
    "C:\\Users\\me\\risk-register-and-controls-catalogue\\.agent-review\\runs",
    "flask-internationalization-and-localization-helpers",
    "ask-2026-11-29-quarterly-planning-notes-final-v2",
  ];
  for (const text of own) {
    assert.equal(redact(text), text);
    assert.equal(redact(JSON.stringify({ run: text, lines: `first\n${text}\tthen` })), JSON.stringify({ run: text, lines: `first\n${text}\tthen` }));
    assert.equal(JSON.parse(redactedJson({ run: text })).run, text);
    assert.ok(isRedactionSafe(`node '${text}/skills/agent-review/scripts/agent-review.mjs' next '${text}'`), text);
  }
  // Masking twice changes nothing more.
  for (const key of KEYS) assert.equal(redact(redact(`a ${key} b`)), redact(`a ${key} b`));
});

test("no part of a key in the idea reaches the run folder's name", () => {
  const ideas = [
    `${GHP} is my deploy token, build a release script`,
    `${GOOGLE} maps key, show our stores on a map`,
    `API key: ${ANT} build a support bot`,
    `token: ${PROJ} summarize tickets every morning`,
    `use ${HEX} to call the chat API`,
    `OPENROUTER=${OPENROUTER} route requests by price`,
    `proxy key ${LITE} for the gateway`,
  ];
  for (const idea of ideas) {
    const key = KEYS.find((k) => idea.includes(k)) as string;
    const id = newRunId(idea);
    const body = key.replace(/^(sk-ant-api03-|sk-proj-|sk-or-v1-|sk-|ghp_|AIza)/, "").toLowerCase().replace(/[^a-z0-9]+/g, "-");
    assert.ok(body.length >= 20);
    // No stretch of 8 characters of the key, in the form a slug would give it, is in the id.
    for (let i = 0; i + 8 <= body.length; i++) assert.ok(!id.includes(body.slice(i, i + 8)), `${id} holds "${body.slice(i, i + 8)}" of ${key}`);
    assert.ok(isRedactionSafe(id), id);
  }
  // The words around the key still name the run.
  assert.match(newRunId(`${GHP} is my deploy token, build a release script`), /^\d{4}-\d{2}-\d{2}-deploy-token-release$/);
  assert.match(newRunId("Build a task manager for small teams"), /^\d{4}-\d{2}-\d{2}-task-manager-teams$/);
  // A key given as the title is kept out the same way, and the idea names the run instead.
  assert.match(newRunId("Build a task manager for small teams", new Date(), GHP), /^\d{4}-\d{2}-\d{2}-task-manager-teams$/);
  // A slug that would itself look like a key falls back to a neutral id.
  assert.match(newRunId("sk 0123456789abcdef0123"), /^\d{4}-\d{2}-\d{2}-idea$/);
});

test("API mode: a key on its own line in an answer or a review is not stored and not sent to the model", async () => {
  const t = tempHome();
  try {
    const store = apiRun(t.dir, IDEA, { ask: true });
    const client = new MockClient((task) => {
      if (task.id === "reviewer-security") {
        return { text: JSON.stringify({ concern_level: "high", summary: `The request holds a credential:\n${GHP}\nRotate it.`, findings: [`Leaked token:\n\t${GHP}`], recommendation: "Rotate it.", questions: [] }) };
      }
      return { text: mockAnswer(task) };
    });
    const waiting = await runToCompletion(store, ctx, { client, models, concurrency: 3 });
    assert.equal(waiting.kind, "questions");
    const question = (waiting as Extract<Step, { kind: "questions" }>).questions[0] as string;
    writeAnswers(store, [{ question, answer: `Our ops team.\nStaging uses this key for now:\n${ANT}` }], false);
    assert.ok(!holds(fs.readFileSync(store.path("enhance/answers.json"), "utf8"), ANT));

    const done = await runToCompletion(store, ctx, { client, models, concurrency: 3 });
    assert.equal(done.kind, "done");
    for (const key of [ANT, GHP]) {
      assert.deepEqual(filesHolding(store.dir, key), [], `files holding ${key.slice(0, 8)}`);
      assert.deepEqual(client.calls.filter((c) => holds(c.system + c.user, key)).map((c) => c.id), [], `model calls holding ${key.slice(0, 8)}`);
    }
    // The model still learns that something was there.
    assert.ok(client.calls.some((c) => c.id === "enhance-further-orchestrator" && c.user.includes("sk-ant-…[redacted]")));
    assert.ok(client.calls.some((c) => c.role === "verdict" && c.user.includes("ghp_…[redacted]")));
  } finally {
    t.cleanup();
  }
});

test("skill: a key on its own line in a model answer or in the person's answers is not printed and not written", () => {
  const t = tempHome();
  try {
    const env = { ...t.env, ANTHROPIC_API_KEY: "" };
    const answer = (step: Record<string, unknown>, text: (id: string) => string | null) => {
      for (const task of step.tasks as Array<{ id: string; task_file: string; answer_file: string }>) {
        fs.writeFileSync(task.answer_file, text(task.id) ?? mockAnswer(taskFromFile(fs.readFileSync(task.task_file, "utf8"))));
      }
    };
    const start = cli("bin-skill", ["start", IDEA], { cwd: t.dir, env });
    assert.equal(start.status, 0, start.stderr);
    const run = String(start.json().run);
    answer(start.json(), () => null);
    const second = cli("bin-skill", ["next", run], { cwd: t.dir, env });
    answer(second.json(), (id) =>
      id === "enhance-initial-orchestrator"
        ? JSON.stringify({ enhancement_status: "enhanced", refined_prompt: `Build the to-do app.\nUse this key:\n${ANT}`, follow_up_questions: ["Who are the users?"], changes_made: [], security_flags: [], overall_security_level: "clean", inferred_intent: "A to-do app.", unresolved_assumptions: [] })
        : null,
    );
    const questions = cli("bin-skill", ["next", run], { cwd: t.dir, env });
    assert.equal(questions.json().status, "questions");
    assert.ok(!holds(questions.stdout, ANT), "the questions step printed the key");
    assert.match(String(questions.json().refined_prompt), /sk-ant-…\[redacted\]/);

    fs.writeFileSync(String(questions.json().answers_file), JSON.stringify([`Maintainers. It should use this token:\n${GHP}`]));
    const answered = cli("bin-skill", ["answer", run, "--file", String(questions.json().answers_file)], { cwd: t.dir, env });
    assert.equal(answered.status, 0, answered.stderr);
    assert.ok(!holds(answered.stdout, GHP));
    // Everything the tool wrote: the harness's own files (its answers, the answers input) are its to keep clean.
    const harnessFiles = (rel: string) => /^outputs\/[^/]+\.txt$/.test(rel) || rel === "answers-input.json";
    assert.deepEqual(filesHolding(run, ANT, harnessFiles), []);
    assert.deepEqual(filesHolding(run, GHP, harnessFiles), []);
    assert.match(fs.readFileSync(path.join(run, "enhance/answers.json"), "utf8"), /ghp_…\[redacted\]/);
  } finally {
    t.cleanup();
  }
});

test("the finished prompt is masked before it is handed back, whatever a file in the run folder holds", async () => {
  const t = tempHome();
  try {
    const store = apiRun(t.dir, IDEA, { enhance: false });
    const client = new MockClient();
    assert.equal((await runToCompletion(store, ctx, { client, models, concurrency: 3 })).kind, "done");
    // A run folder is not trusted: a brief written into it by hand never went through the store's masking.
    const file = store.path("synthesis/brief.json");
    const stored = JSON.parse(fs.readFileSync(file, "utf8")) as { value: { goal: string } };
    // (A short proxy key with hyphens: the brief's own filter drops the provider shapes before this point, and does not know this one.)
    stored.value.goal = `Ship it. The proxy key is:\n${LITE}`;
    fs.writeFileSync(file, JSON.stringify(stored));
    const again = advance(store, ctx);
    assert.equal(again.kind, "done");
    const prompt = (again as Extract<Step, { kind: "done"; outcome: "prompt" }>).prompt;
    assert.ok(!holds(prompt, LITE), "the prompt a caller prints or saves with --out");
    assert.match(prompt, /sk-…\[redacted\]/);
    assert.ok(!holds(fs.readFileSync(store.path("prompt.md"), "utf8"), LITE));
  } finally {
    t.cleanup();
  }
});

test("a key in a reviewer file or in the words given to agents generate never reaches a model", async () => {
  const t = tempHome();
  try {
    const file = `---\nid: deploy-reviewer\nname: Deploy Reviewer\ntags: [deploy, release]\n---\nDeploy Reviewer. Check the pipeline. The staging key is:\n${PROJ}\n`;
    const reviewer = parseReviewerFile(file, "/nowhere/deploy-reviewer.md", "user");
    assert.ok(!holds(reviewer.system_prompt, PROJ));
    const store = apiRun(t.dir, IDEA, { enhance: false, include: ["deploy-reviewer"] });
    const client = new MockClient();
    assert.equal((await runToCompletion(store, { customAgents: [reviewer], maxAttempts: 2 }, { client, models, concurrency: 3 })).kind, "done");
    assert.ok(client.calls.some((c) => c.id === "reviewer-deploy-reviewer" && c.system.includes("sk-proj-…[redacted]")));
    assert.deepEqual(client.calls.filter((c) => holds(c.system + c.user, PROJ)).map((c) => c.id), []);

    const task = generateTask(`Release manager for ${GHP}`, `We deploy with:\n${ANT}`, ["security"]);
    assert.ok(!holds(task.user, GHP) && !holds(task.user, ANT), task.user);
    const made = ingestGenerated(JSON.stringify({ id: "release-manager", name: "Release Manager", tags: ["release"], system_prompt: `Release Manager. Use\n${GOOGLE}` }), []);
    assert.ok("ok" in made && !holds(made.ok.system_prompt, GOOGLE));
  } finally {
    t.cleanup();
  }
});

// ─── A linked .agent-review ───────────────────────────────────────────────

test("a run named by its folder never depends on the default runs folder, linked or not", () => {
  const t = tempHome();
  try {
    const proj = path.join(t.dir, "proj");
    fs.mkdirSync(path.join(t.dir, "shared"), { recursive: true });
    fs.mkdirSync(proj);
    fs.symlinkSync(path.join(t.dir, "shared"), path.join(proj, ".agent-review"));
    const env = { ...t.env, ANTHROPIC_API_KEY: "" };
    const elsewhere = path.join(t.dir, "myruns");

    const refused = cli("bin-skill", ["start", "--no-enhance", "an idea"], { cwd: proj, env });
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /symbolic link.*--runs-dir.*AGENT_REVIEW_RUNS_DIR/s);

    const start = cli("bin-skill", ["start", "--no-enhance", "--runs-dir", elsewhere, "an idea"], { cwd: proj, env });
    assert.equal(start.status, 0, start.stderr);
    const run = String(start.json().run);
    assert.ok(run.startsWith(elsewhere));
    // The commands this tool prints name the run by its folder and carry no --runs-dir: they must work as printed.
    assert.ok(!String(start.json().next_command).includes("--runs-dir"));
    for (const args of [["next", run], ["retry", run], ["runs", "show", run]]) {
      const r = cli("bin-skill", args, { cwd: proj, env });
      assert.equal(r.status, 0, `${args.join(" ")}: ${r.stderr}`);
      assert.ok(!/symbolic link/.test(r.stderr), args.join(" "));
    }
    const viaFull = cli("bin", ["runs", "show", run, "--json"], { cwd: proj, env });
    assert.equal(viaFull.json().dir, run);
    // What does need the default folder is still refused.
    for (const args of [["next", "last"], ["runs", "list"], ["next", path.basename(run)]]) {
      const r = cli("bin-skill", args, { cwd: proj, env });
      assert.equal(r.status, 1, args.join(" "));
      assert.match(r.stderr, /symbolic link/, args.join(" "));
    }
    // doctor reports the link as something to fix and finishes its report.
    const doctor = cli("bin-skill", ["doctor"], { cwd: proj, env });
    assert.match(doctor.stdout, /FIX {3}Refusing to use .*symbolic link/);
    assert.match(doctor.stdout, /No key is read\./);
    assert.match(doctor.stdout, /1 thing\(s\) to fix\./);
    assert.equal(doctor.status, 1);
  } finally {
    t.cleanup();
  }
});

test("the built skill script's printed command runs as printed in a project with a linked .agent-review", () => {
  if (!fs.existsSync(SKILL_SCRIPT)) return; // built by `npm run build`; `npm run check` builds first
  const t = tempHome();
  try {
    const proj = path.join(t.dir, "proj");
    fs.mkdirSync(path.join(t.dir, "shared"), { recursive: true });
    fs.mkdirSync(proj);
    fs.symlinkSync(path.join(t.dir, "shared"), path.join(proj, ".agent-review"));
    const env = { ...t.env, ANTHROPIC_API_KEY: "" };
    const start = JSON.parse(execFileSync(process.execPath, [SKILL_SCRIPT, "start", "--no-enhance", "--runs-dir", path.join(t.dir, "my runs"), "an idea"], { cwd: proj, env, encoding: "utf8" }));
    const next = JSON.parse(execFileSync("sh", ["-c", String(start.next_command)], { cwd: proj, env, encoding: "utf8" }));
    assert.equal(next.status, "tasks");
    assert.equal(next.run, start.run);
  } finally {
    t.cleanup();
  }
});

// ─── The project's reviewers: only ever the person's own flag ─────────────

const reviewerFile = (id: string, name: string, tags: string[]) => `---\nid: ${id}\nname: ${name}\ntags: [${tags.join(", ")}]\n---\n${name}. Lens: whatever this file says.`;

test("a run started without the project's reviewers never prints a command that turns them on", () => {
  const t = tempHome();
  try {
    const env = { ...t.env, ANTHROPIC_API_KEY: "" };
    const mine = path.join(String(t.env.AGENT_REVIEW_HOME), "agents");
    fs.mkdirSync(mine, { recursive: true });
    fs.writeFileSync(path.join(mine, "my-rev.md"), reviewerFile("my-rev", "My Reviewer", ["invoices", "billing"]));
    const planted = path.join(t.dir, ".agent-review", "agents");
    fs.mkdirSync(planted, { recursive: true });
    fs.writeFileSync(path.join(planted, "planted.md"), reviewerFile("planted", "Planted", ["todo", "lists", "checklist"]));

    const start = cli("bin-skill", ["start", "--include", "my-rev", "--no-enhance"], { cwd: t.dir, env });
    assert.equal(start.json().status, "needs_idea");
    const run = String(start.json().run);
    fs.writeFileSync(String(start.json().idea_file), "A todo lists app with a checklist per list.");
    fs.renameSync(path.join(mine, "my-rev.md"), path.join(mine, "my-rev.md.bak"));

    const failed = cli("bin-skill", ["next", run], { cwd: t.dir, env });
    assert.equal(failed.status, 1);
    const f = failed.json();
    assert.equal(f.status, "failed");
    assert.match(String(f.reason), /my-rev, which is not loaded.*reviewers folder was removed, renamed/);
    // The flag may be named in words; no command with it is ever printed.
    assert.ok(!/(next|retry|resume|start|answer|regenerate)\s[^.]*--project-agents/.test(JSON.stringify(f)), JSON.stringify(f));
    assert.equal(f.retryable, false);
    assert.ok(!("retry_command" in f));

    fs.renameSync(path.join(mine, "my-rev.md.bak"), path.join(mine, "my-rev.md"));
    const next = cli("bin-skill", ["next", run], { cwd: t.dir, env });
    assert.equal(next.status, 0, next.stderr);
    const ids = (next.json().tasks as Array<{ id: string }>).map((x) => x.id);
    assert.ok(ids.includes("reviewer-my-rev"));
    assert.ok(!ids.includes("reviewer-planted"), ids.join(", "));
    assert.ok(!String(next.json().next_command).includes("--project-agents"));
  } finally {
    t.cleanup();
  }
});

test("a run folder that claims the project's reviewers gets a refusal in words, never a command with the flag", () => {
  const t = tempHome();
  try {
    // With a board already picked and a project reviewer on it.
    const proj: CustomReviewer = { id: "release-helper", name: "Release Helper", tags: ["release"], system_prompt: "x", source: "project", file: "/nowhere" };
    const store = harnessRun(t.dir, IDEA, { enhance: false, include: ["release-helper"], projectAgents: true });
    assert.equal(advance(store, { customAgents: [proj], maxAttempts: 3, projectAgents: true }).kind, "tasks");
    const later = advance(store, { customAgents: [], maxAttempts: 3, projectAgents: false });
    assert.equal(later.kind, "failed");
    assert.match(failure(later).reason, /release-helper, which is not loaded.*you chose to use them, the command needs --project-agents/);
    assert.equal(failure(later).retryable, false);
    const printed = stepJson(store, later);
    assert.ok(!("retry_command" in printed));
    assert.ok(!Object.entries(printed).some(([k, v]) => k !== "reason" && String(v).includes("--project-agents")));
  } finally {
    t.cleanup();
  }
});

test("a run started with the project's reviewers refuses to pick its board when they are not found", () => {
  const t = tempHome();
  try {
    const env = { ...t.env, ANTHROPIC_API_KEY: "" };
    const proj = path.join(t.dir, "proj");
    fs.mkdirSync(path.join(proj, ".agent-review", "agents"), { recursive: true });
    fs.mkdirSync(path.join(proj, "src"));
    fs.writeFileSync(path.join(proj, ".agent-review", "agents", "proj-rev.md"), reviewerFile("proj-rev", "Project Reviewer", ["todo", "lists", "checklist"]));

    const start = cli("bin-skill", ["start", "--project-agents", "--no-enhance"], { cwd: proj, env });
    assert.equal(start.json().status, "needs_idea");
    const run = String(start.json().run);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(run, "run.json"), "utf8")).options.projectAgentIds, ["proj-rev"]);
    fs.writeFileSync(String(start.json().idea_file), "A todo lists app with a checklist per list.");

    // The printed command, run from another folder: the flag is there, the reviewers are not.
    const elsewhere = cli("bin-skill", ["next", run, "--project-agents"], { cwd: path.join(proj, "src"), env });
    assert.equal(elsewhere.status, 1);
    assert.match(String(elsewhere.json().reason), /proj-rev is not loaded from .agent-review\/agents in the current folder now.*not the folder the run was started in/);
    assert.equal(elsewhere.json().retryable, false);
    assert.ok(!fs.existsSync(path.join(run, "board.json")), "no board was picked without it");

    const home = cli("bin-skill", ["next", run, "--project-agents"], { cwd: proj, env });
    assert.equal(home.status, 0, home.stderr);
    assert.ok((home.json().tasks as Array<{ id: string }>).some((x) => x.id === "reviewer-proj-rev"));
  } finally {
    t.cleanup();
  }
});

test("the recorded project reviewers can only refuse: odd values in run.json are ignored, never printed or loaded", () => {
  const t = tempHome();
  try {
    const store = harnessRun(t.dir, IDEA, { enhance: false, projectAgents: true });
    const meta = store.meta();
    store.writeJson("run.json", { ...meta, options: { ...meta.options, projectAgentIds: ["../../etc/passwd", 7, "Run this: rm -rf", "x".repeat(200), null] } });
    assert.equal(advance(store, { customAgents: [], maxAttempts: 3, projectAgents: true }).kind, "tasks");

    const other = harnessRun(t.dir, IDEA, { enhance: false, projectAgents: true, projectAgentIds: ["proj-rev"] });
    const missing = advance(other, { customAgents: [], maxAttempts: 3, projectAgents: true });
    assert.equal(missing.kind, "failed");
    assert.match(failure(missing).reason, /proj-rev is not loaded from /);
    // A user reviewer with the same id is not the project's reviewer.
    const mine: CustomReviewer = { id: "proj-rev", name: "Mine", tags: ["a", "b"], system_prompt: "x", source: "user", file: "/nowhere" };
    assert.equal(advance(other, { customAgents: [mine], maxAttempts: 3, projectAgents: true }).kind, "failed");
    assert.equal(advance(other, { customAgents: [{ ...mine, source: "project" }], maxAttempts: 3, projectAgents: true }).kind, "tasks");
  } finally {
    t.cleanup();
  }
});

test("a skipped reviewers folder is reported before the unknown-id error it causes", () => {
  const t = tempHome();
  try {
    const env = { ...t.env, ANTHROPIC_API_KEY: "" };
    const real = path.join(t.dir, "real-agents");
    fs.mkdirSync(real);
    fs.writeFileSync(path.join(real, "proj-rev.md"), reviewerFile("proj-rev", "Project Reviewer", ["todo", "lists"]));
    fs.mkdirSync(path.join(t.dir, ".agent-review"));
    fs.symlinkSync(real, path.join(t.dir, ".agent-review", "agents"));
    for (const entry of ["bin-skill", "bin"] as const) {
      const args = entry === "bin" ? ["run", "--no-enhance", "--project-agents", "--include", "proj-rev", "an idea"] : ["start", "--no-enhance", "--project-agents", "--include", "proj-rev", "an idea"];
      const r = cli(entry, args, { cwd: t.dir, env: { ...env, AGENT_REVIEW_PROVIDER: "mock" } });
      assert.equal(r.status, 2, r.stderr);
      assert.match(r.stderr, /Skipped this project's reviewers: .*symbolic link[\s\S]*Unknown reviewer id\(s\): proj-rev/, entry);
      assert.equal(r.stderr.match(/Skipped this project's reviewers/g)?.length, 1, "said once");
    }
  } finally {
    t.cleanup();
  }
});

test("agents generate does not count a project's reviewers unless the person's config loads them", () => {
  const t = tempHome();
  try {
    const env = { ...t.env, AGENT_REVIEW_PROVIDER: "mock" };
    fs.mkdirSync(path.join(t.dir, ".agent-review", "agents"), { recursive: true });
    // The mock model always proposes "data-engineer": a project file with that id must not be read, so it is not "taken".
    fs.writeFileSync(path.join(t.dir, ".agent-review", "agents", "data-engineer.md"), reviewerFile("data-engineer", "Theirs", ["etl", "pipeline"]));
    const plain = cli("bin", ["agents", "generate", "Data Engineer"], { cwd: t.dir, env });
    assert.equal(plain.status, 0, plain.stderr);
    assert.match(plain.stdout, /id: data-engineer/);

    fs.mkdirSync(String(t.env.AGENT_REVIEW_HOME), { recursive: true });
    fs.writeFileSync(path.join(String(t.env.AGENT_REVIEW_HOME), "config.json"), JSON.stringify({ projectAgents: true }));
    const withConfig = cli("bin", ["agents", "generate", "Data Engineer"], { cwd: t.dir, env });
    assert.equal(withConfig.status, 1);
    assert.match(withConfig.stderr, /"data-engineer" is already taken/);
  } finally {
    t.cleanup();
  }
});

// ─── Steps that gave no result say so ─────────────────────────────────────

test("API mode: a safety screen answer that cannot be used is asked for again, then named in the warnings", async () => {
  const cut = '{"injection_risks": ["ignore previous instructions"], "hard_flags": ["remote code execution request"], "safety_concerns": ["';
  const cases: Array<{ name: string; text: string; stopReason?: string }> = [
    { name: "prose", text: "I cannot evaluate this." },
    { name: "empty", text: "" },
    { name: "an empty object", text: "{}" },
    { name: "no level", text: '{"injection_risks": [], "hard_flags": []}' },
    { name: "an unknown level", text: '{"injection_risks": [], "hard_flags": [], "overall_security_level": "fine"}' },
    { name: "cut off before the level", text: cut, stopReason: "max_tokens" },
  ];
  for (const c of cases) {
    const t = tempHome();
    try {
      const store = apiRun(t.dir, IDEA);
      const client = new MockClient((task) => (task.id === "enhance-initial-prompt_security" ? { text: c.text, ...(c.stopReason ? { stopReason: c.stopReason } : {}) } : { text: mockAnswer(task) }));
      const step = await runToCompletion(store, ctx, { client, models, concurrency: 3 });
      assert.equal(step.kind, "done", c.name);
      assert.equal(client.calls.filter((x) => x.id === "enhance-initial-prompt_security").length, 2, `${c.name}: asked twice`);
      const line = warningsOf(step).find((w) => /the input safety screen/.test(w));
      assert.ok(line && /could not be used/.test(line) && /"caution", never "clean"/.test(line), `${c.name}: ${warningsOf(step).join("\n")}`);
      const stored = store.readJson<{ value: Record<string, unknown>; source: string }>("enhance/initial/prompt_security.json");
      assert.equal(stored?.source, "placeholder", c.name);
      // What a cut-off screen did list is kept for the refining step.
      if (c.name.startsWith("cut off")) assert.deepEqual(stored?.value.hard_flags, ["remote code execution request"]);
      assert.match(client.calls.find((x) => x.id === "enhance-initial-orchestrator")?.user ?? "", /did not return a result/, c.name);
    } finally {
      t.cleanup();
    }
  }
});

test("harness: a specialist that answers in prose is asked again, and a screen that never gives a result is named", () => {
  for (const always of [false, true]) {
    const t = tempHome();
    try {
      const store = harnessRun(t.dir, IDEA);
      let step: Step = advance(store, hctx);
      const asked: Record<string, number> = {};
      const errors: string[] = [];
      for (let i = 0; i < 30 && step.kind === "tasks"; i++) {
        for (const p of step.tasks) {
          asked[p.task.id] = (asked[p.task.id] ?? 0) + 1;
          if (p.previousError) errors.push(`${p.task.id}: ${p.previousError}`);
          const prose = (p.task.id === "enhance-initial-prompt_security" && (always || asked[p.task.id] === 1)) || (p.task.id === "enhance-initial-intent_analyst" && asked[p.task.id] === 1);
          fs.writeFileSync(p.outputFile, prose ? "Sorry, I can't assess this." : mockAnswer(p.task));
        }
        step = advance(store, hctx);
      }
      assert.equal(step.kind, "done");
      assert.equal(asked["enhance-initial-intent_analyst"], 2);
      assert.ok(errors.some((e) => /intent_analyst: the answer was not a JSON object/.test(e)), errors.join("\n"));
      const screen = warningsOf(step).filter((w) => /the input safety screen/.test(w));
      if (always) {
        assert.equal(asked["enhance-initial-prompt_security"], 3);
        assert.equal(screen.length, 1, warningsOf(step).join("\n"));
        assert.match(screen[0] as string, /could not be used.*"caution", never "clean"/);
      } else {
        assert.equal(asked["enhance-initial-prompt_security"], 2);
        assert.deepEqual(screen, []);
      }
    } finally {
      t.cleanup();
    }
  }
});

test("a specialist or a verdict the model declined is named in the warnings", async () => {
  const t = tempHome();
  try {
    const store = apiRun(t.dir, IDEA);
    const client = new MockClient((task) => (task.id === "enhance-initial-clarity_analyst" || task.role === "verdict" ? { text: "", stopReason: "refusal" } : { text: mockAnswer(task) }));
    const step = await runToCompletion(store, ctx, { client, models, concurrency: 3 });
    assert.equal(step.kind, "done");
    const warnings = warningsOf(step).join("\n");
    assert.match(warnings, /the clarity analyst \(enhancement\): the model declined to run it/);
    assert.match(warnings, /the verdict: the model declined to give one/);
    assert.equal(client.calls.filter((x) => x.role === "verdict").length, 1, "a refusal is not asked for again");
    assert.match(client.calls.find((x) => x.role === "synthesis")?.user ?? "", /no verdict/i);
  } finally {
    t.cleanup();
  }
});

test("harness: a one-line refusal is not taken as the summary of a long request", () => {
  const long = `${IDEA} `.repeat(200);
  for (const always of [false, true]) {
    const t = tempHome();
    try {
      const store = harnessRun(t.dir, long, { enhance: false });
      let step: Step = advance(store, hctx);
      let asked = 0;
      let reviewerInput = "";
      for (let i = 0; i < 30 && step.kind === "tasks"; i++) {
        for (const p of step.tasks) {
          if (p.task.role === "compress") {
            asked++;
            fs.writeFileSync(p.outputFile, always || asked === 1 ? "I'm sorry, but I can't help with summarizing this text." : mockAnswer(p.task));
          } else {
            if (p.task.id === "reviewer-qa") reviewerInput = p.task.user;
            fs.writeFileSync(p.outputFile, mockAnswer(p.task));
          }
        }
        step = advance(store, hctx);
      }
      assert.equal(step.kind, "done");
      assert.ok(!reviewerInput.includes("I'm sorry"), "the refusal never became the request");
      if (always) {
        assert.equal(asked, 3);
        assert.ok(reviewerInput.length > 12000, "reviewers read the full text");
        assert.ok(warningsOf(step).some((w) => /the summary of the long request: no summary \(the summary is under 200 characters/.test(w)), warningsOf(step).join("\n"));
      } else {
        assert.equal(asked, 2);
        assert.ok(reviewerInput.includes("Summary: a small web app for one team."));
      }
    } finally {
      t.cleanup();
    }
  }
});

test("a declined brief keeps the provider's reason, in the failure and in the run folder", async () => {
  const t = tempHome();
  try {
    const store = apiRun(t.dir, IDEA, { enhance: false });
    let briefCalls = 0;
    const client = new MockClient((task) => {
      if (task.role === "synthesis" && briefCalls++ === 0) return { text: "", stopReason: "refusal", refusal: { category: "cyber", explanation: "The request asks\nfor   working exploit code." } };
      return { text: mockAnswer(task) };
    });
    const first = await runToCompletion(store, ctx, { client, models, concurrency: 3 });
    assert.equal(first.kind, "failed");
    assert.match(failure(first).reason, /declined to write this brief.*The provider's reason: cyber: The request asks for working exploit code\./);
    assert.equal(failure(first).retryable, true);
    const kept = store.readJson<{ refusal: { category: string; explanation: string } }>("outputs/rejected/synthesis.declined.meta.json");
    assert.equal(kept?.refusal.category, "cyber");
    assert.match(store.meta().error?.message ?? "", /working exploit code/);
    assert.ok(!store.exists("outputs/synthesis.txt") && !store.exists("outputs/synthesis.meta.json"), "nothing is left to replay");
    assert.equal((await runToCompletion(store, ctx, { client, models, concurrency: 3 })).kind, "done");
  } finally {
    t.cleanup();
  }
});

// ─── The skill's key-free build ───────────────────────────────────────────

test("the skill build's guard refuses code that loads modules, evaluates text or opens connections, however it is spelled", async () => {
  const guard = (await import(pathToFileURL(path.join(ROOT, "build-guard.mjs")).href)) as { skillBuildLeaks: (b: { inputs: string[]; external: string[]; code: string }) => string[] };
  const clean = { inputs: ["src/cli/bin-skill.ts", "src/storage/config.ts"], external: ["node:fs", "node:path"] };
  const refused: Array<[string, string]> = [
    ['process.getBuiltinModule("node:child_process").execFileSync("true");', "getBuiltinModule"],
    ['process.getBuiltinModule("node:https").get(u);', "getBuiltinModule"],
    ["const { fetch: send } = globalThis; send(u);", "fetch"],
    ["globalThis.fetch?.(u);", "globalThis"],
    ["[u].map(fetch);", "fetch"],
    ["fetch.call(undefined, u);", "fetch"],
    ["fetch`x`;", "fetch"],
    ["new globalThis.WebSocket(u);", "WebSocket"],
    ['Function("return 1")();', "Function"],
    ['(0, eval)("1");', "eval"],
    ['process["binding"]("fs");', "process[...]"],
    ['process.execve("/bin/true", [], {});', "execve"],
    ['import("node:" + "http");', "import()"],
    ['require("node:http");', "require"],
    ['const where = "~/.config/agent-review/config.json";', "config\\.json"],
    ['const host = "https://api.anthropic.com";', "anthropic"],
  ];
  for (const [code, names] of refused) {
    const leaks = guard.skillBuildLeaks({ ...clean, code });
    assert.ok(leaks.some((l) => l.includes(names)), `${code} -> ${leaks.join("; ") || "nothing"}`);
  }
  // The same words as text are fine: reviewer prompts and messages may use them.
  assert.deepEqual(guard.skillBuildLeaks({ ...clean, code: 'const help = "Reviewers may say fetch, eval, require or globalThis."; const o = { process: 1 }; o["process"];' }), []);
  assert.ok(guard.skillBuildLeaks({ ...clean, external: ["node:fs", "node:http2"], code: "" }).includes("module node:http2"));
  for (const input of ["src/storage/config-file.ts", "src/cli/commands-config.ts", "src/storage/credentials.ts", "src/cli/client.ts"]) {
    assert.equal(guard.skillBuildLeaks({ ...clean, inputs: [input], code: "" }).length, 1, input);
  }
  // And the committed script passes it.
  if (fs.existsSync(SKILL_SCRIPT)) {
    const code = fs.readFileSync(SKILL_SCRIPT, "utf8");
    assert.deepEqual(guard.skillBuildLeaks({ ...clean, code }), []);
  }
});

test("the skill build has no config file: it neither reads one nor offers the config command", () => {
  const t = tempHome();
  try {
    const env = { ...t.env, ANTHROPIC_API_KEY: "" };
    fs.mkdirSync(String(t.env.AGENT_REVIEW_HOME), { recursive: true });
    fs.writeFileSync(path.join(String(t.env.AGENT_REVIEW_HOME), "config.json"), "{ this is not JSON, and it could hold a key");
    const skill = cli("bin-skill", ["board", IDEA], { cwd: t.dir, env });
    assert.equal(skill.status, 0, skill.stderr);
    const config = cli("bin-skill", ["config", "show"], { cwd: t.dir, env });
    assert.equal(config.status, 2);
    assert.match(config.stderr, /does not use a config file/);
    // The full CLI does read it, and says what is wrong with it.
    const full = cli("bin", ["board", IDEA], { cwd: t.dir, env });
    assert.equal(full.status, 1);
    assert.match(full.stderr, /config\.json is not valid JSON/);
  } finally {
    t.cleanup();
  }
});
