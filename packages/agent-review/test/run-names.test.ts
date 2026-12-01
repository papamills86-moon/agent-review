// Run folders are named by a date and a short title of the idea.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { isRedactionSafe } from "../src/core/redact.ts";
import { listRuns, newRunId, RUN_ID_RE, RunStore, titleSlug } from "../src/run/store.ts";
import { cli, OPTS, tempHome } from "./helpers.ts";

const INIT = { mode: "harness" as const, options: OPTS, toolVersion: "test" };
const DAY = /^\d{4}-\d{2}-\d{2}-/;

test("a run's title is the idea's first telling words, at most four and at most 24 characters", () => {
  const cases: Array<[string, string]> = [
    ["Build a task manager for small teams", "task-manager-teams"],
    ["I would like to see the agent-review folders created for each review be named with a title", "agent-review-folders"],
    ["Add Stripe subscriptions to our existing Next.js app", "stripe-subscriptions"],
    ["# Expert roster expansion\n\nWe want more reviewers on the board.", "expert-roster-expansion"],
    ["Let users export their data as CSV (GDPR)", "users-export-data-csv"],
    ["The user's dashboard doesn't load", "user-dashboard-load"],
    // Only filler: its own words rather than nothing.
    ["make it better", "make-it-better"],
    // One word longer than the limit is cut; it is never dropped.
    ["internationalization-and-localization", "internationalization"],
    ["pneumonoultramicroscopicsilicovolcanoconiosis", "pneumonoultramicroscopic"],
    // Text with no Latin letters or digits has no title.
    ["客服机器人", ""],
    ["", ""],
  ];
  for (const [idea, want] of cases) {
    const got = titleSlug(idea);
    assert.equal(got, want, idea);
    assert.ok(got.length <= 24 && got.split("-").length <= 5, got);
  }
});

test("a run id is the local date and the title, and a given title wins over the idea", () => {
  const day = new Date(2026, 11, 1, 23, 30);
  assert.equal(newRunId("Build a task manager for small teams", day), "2026-12-01-task-manager-teams");
  assert.equal(newRunId("Build a task manager for small teams", day, "Expert roster"), "2026-12-01-expert-roster");
  // A chosen title keeps its words, filler too, within the same limits.
  assert.equal(newRunId("x", day, "The new app for all of the people in it"), "2026-12-01-the-new-app-for");
  // A title with nothing usable in it falls back to the idea, and no idea at all to "idea".
  assert.equal(newRunId("Build a task manager", day, "客服"), "2026-12-01-task-manager");
  assert.equal(newRunId("", day), "2026-12-01-idea");
  for (const id of [newRunId("Build a task manager for small teams", day), newRunId("", day)]) {
    assert.match(id, RUN_ID_RE);
    assert.ok(isRedactionSafe(id), id);
    assert.ok(id.length <= 35, id);
  }
});

test("a second run with the same title on the same day gets -2, and both are listed", () => {
  const t = tempHome();
  try {
    const runs = path.join(t.dir, "runs");
    const a = RunStore.create(runs, "Build a task manager for small teams", INIT);
    const b = RunStore.create(runs, "Build a task manager for small teams", INIT);
    const c = RunStore.create(runs, "anything", { ...INIT, title: "task manager teams" });
    assert.match(path.basename(a.dir), /^\d{4}-\d{2}-\d{2}-task-manager-teams$/);
    assert.equal(path.basename(b.dir), path.basename(a.dir) + "-2");
    assert.equal(path.basename(c.dir), path.basename(a.dir) + "-3");
    // A name taken by something that is not a run (a file here) is skipped, never written into.
    const taken = path.join(runs, newRunId("Offline maps"));
    fs.writeFileSync(taken, "not a run");
    const d = RunStore.create(runs, "Offline maps", INIT);
    assert.equal(d.dir, taken + "-2");
    assert.equal(fs.readFileSync(taken, "utf8"), "not a run");
    assert.equal(listRuns(runs).length, 4);
    for (const s of [a, b, c, d]) assert.equal(s.meta().id, path.basename(s.dir));
  } finally {
    t.cleanup();
  }
});

test("a run folder in the earlier naming is still read, listed and found by its id", () => {
  const t = tempHome();
  try {
    const runs = path.join(t.dir, ".agent-review", "runs");
    const made = RunStore.create(runs, "Build a task manager for small teams", INIT);
    const oldId = "20261129-215747Z-build-a-task-manager-for-small-9d4a";
    const oldDir = path.join(runs, oldId);
    fs.renameSync(made.dir, oldDir);
    const file = path.join(oldDir, "run.json");
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), id: oldId }));
    assert.equal(new RunStore(oldDir).meta().id, oldId);
    assert.deepEqual(listRuns(runs).map((m) => m.id), [oldId]);
    const shown = cli("bin-skill", ["runs", "show", "20261129", "--json"], { cwd: t.dir, env: t.env });
    assert.equal(shown.status, 0, shown.stderr);
    assert.equal(shown.json().id, oldId);
  } finally {
    t.cleanup();
  }
});

test("run.json with an id that is not a run id is refused, in either naming", () => {
  for (const id of ["2026-12-01", "2026-12-01-", "2026-12-01-Task", "2026-12-01-a b", "2026-12-01-../x", "20261201-task", "2026-12-01-" + "a".repeat(80)]) assert.doesNotMatch(id, RUN_ID_RE, id);
  for (const id of ["2026-12-01-idea", "2026-12-01-idea-2", "2026-12-01-task-manager-teams", "20261129-215747Z-idea-9d4a"]) assert.match(id, RUN_ID_RE, id);
});

test("skill start: --title names the folder before the idea is written, and the printed commands carry it", () => {
  const t = tempHome();
  try {
    const start = cli("bin-skill", ["start", "--title", "Expert roster", "--no-enhance"], { cwd: t.dir, env: t.env });
    assert.equal(start.status, 0, start.stderr);
    const s = start.json();
    assert.equal(s.status, "needs_idea");
    assert.match(path.basename(String(s.run)), /^\d{4}-\d{2}-\d{2}-expert-roster$/);
    assert.ok(String(s.next_command).includes(String(s.run)), String(s.next_command));
    // Without a title and without an idea there is nothing to name it by.
    const bare = cli("bin-skill", ["start"], { cwd: t.dir, env: t.env });
    assert.match(path.basename(String(bare.json().run)), /^\d{4}-\d{2}-\d{2}-idea$/);
    // The full CLI takes the same flag.
    const run = cli("bin", ["run", "--title", "roster v2", "--no-enhance", "--quiet", "--json", "Add five reviewers"], { cwd: t.dir, env: { ...t.env, AGENT_REVIEW_PROVIDER: "mock" } });
    assert.equal(run.status, 0, run.stderr);
    assert.match(path.basename(String(run.json().run)), DAY);
    assert.ok(path.basename(String(run.json().run)).endsWith("-roster-v2"), String(run.json().run));
  } finally {
    t.cleanup();
  }
});
