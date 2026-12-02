import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { baseModelTable } from "../src/core/models.ts";
import { closeReviewersHint, COVERAGE_CLOSE_MAX, COVERAGE_HINT, noSpecialistMatched, pickBoard } from "../src/core/stages.ts";
import { MockClient } from "../src/providers/mock.ts";
import { runToCompletion } from "../src/run/runner.ts";
import { RunStore } from "../src/run/store.ts";
import { cli, DATA_ENGINEER, OPTS, tempHome } from "./helpers.ts";

// An idea of real length in a field the roster has no reviewer for: no trigger of any built-in appears in it.
const UNCOVERED =
  "Our family runs a small vineyard and we want to plan the yearly work better. Each plot has a grape variety, a planting year " +
  "and a slope, and each season we decide when to prune, when to thin the leaves and when to pick, based on the weather of the last " +
  "weeks and on sugar readings we take by hand. We keep all of this in paper notebooks, and every spring we argue about what we did " +
  "the year before. We want one place where we write down what was done on which plot and what the harvest was.";
const COVERED = UNCOVERED + " It needs a Postgres database with a schema per vineyard.";

const gap = (text: string, exclude: string[] = [], include: string[] = [], custom = [] as typeof DATA_ENGINEER[]) =>
  noSpecialistMatched(text, pickBoard(text, custom, exclude, include), exclude);

test("the coverage hint: only for a request of real length that seated no specialist", () => {
  assert.equal(gap(UNCOVERED), true);
  // A specialist sits: no hint.
  assert.equal(gap(COVERED), false);
  // A vague one-liner seats nobody either, and that is not a gap in the roster.
  assert.equal(gap("an app for my band"), false);
  assert.equal(gap("A habit tracker for me and a few friends. Nothing fancy, it just has to work."), false);
  // Text without spaces between words is measured by its length.
  assert.equal(gap("葡萄园".repeat(120)), true);
  assert.equal(gap("葡萄园".repeat(20)), false);
  // The person shaped the board themselves: adding a reviewer, or leaving a specialist off, is not a gap.
  assert.equal(gap(UNCOVERED, [], ["db"]), false);
  assert.equal(gap(COVERED, ["db"]), false);
  // Leaving an always-on reviewer off does not hide a real gap.
  assert.equal(gap(UNCOVERED, ["qa"]), true);
  // One of the person's own reviewers took a seat: covered.
  const viticulture = { ...DATA_ENGINEER, id: "viticulture", name: "Viticulturist", tags: ["vineyard", "harvest", "grape"] };
  assert.equal(gap(UNCOVERED, [], [], [viticulture]), false);
  // The hint is fixed text: no command with a flag, nothing from the request.
  assert.doesNotMatch(COVERAGE_HINT, /--|vineyard/);
});

// The same idea with one word of two product lenses in it: one short of a seat for each.
const NEARLY = UNCOVERED + " The notebooks are private, and the wording on the labels has to stay as it is.";
const closeLine = (text: string, exclude: string[] = [], include: string[] = []) =>
  closeReviewersHint(text, pickBoard(text, [], exclude, include), exclude);

test("the hint's second line names built-in reviewers one word short of a seat, from this build only", () => {
  const line = closeLine(NEARLY);
  assert.ok(line, "expected a second line");
  assert.match(line, /UX & Content Design \(ux\)/);
  assert.match(line, /Privacy & Data Use \(privacy\)/);
  // No command, no flag, nothing from the request.
  assert.doesNotMatch(line, /--|vineyard|notebook|wording|private\b/);
  // Nobody came close: no second line. A specialist sits, or the person shaped the board: no hint at all.
  assert.equal(closeLine(UNCOVERED), undefined);
  assert.equal(closeLine(COVERED), undefined);
  assert.equal(closeLine(NEARLY, [], ["db"]), undefined);
  // A reviewer the person left off is never suggested back.
  assert.equal(closeLine(NEARLY, ["ux"]), undefined);
  // At most a few names, product lenses before engineering ones.
  const many = closeLine(NEARLY + " We also want to see trends over the years, keep the contract with each buyer and note the complaints we get.");
  assert.ok(many);
  assert.equal(many.split(": ")[1].split(". ")[0].split(", ").length, COVERAGE_CLOSE_MAX);
  assert.match(many, /\(ux\), .*\(privacy\), .*\(legal\)/);
  // It never changes the board.
  assert.deepEqual(pickBoard(NEARLY, [], [], []).members.map((m) => m.id), ["security", "qa", "scope", "platform"]);
});

test("a run that seated no specialist says so once, in its warnings and nowhere in the prompt", async () => {
  const t = tempHome();
  try {
    const run = async (idea: string) => {
      const store = RunStore.create(path.join(t.dir, "runs"), idea, { mode: "api", options: { ...OPTS, enhance: false }, toolVersion: "test" });
      const client = new MockClient();
      const step = await runToCompletion(store, { customAgents: [], maxAttempts: 2 }, { client, models: baseModelTable(), concurrency: 3 });
      assert.equal(step.kind, "done");
      return { step: step as Extract<typeof step, { kind: "done" }>, store, calls: client.calls.length };
    };
    const bare = await run(UNCOVERED);
    assert.equal(bare.step.warnings.filter((w) => w === COVERAGE_HINT).length, 1);
    assert.ok(!(bare.store.readText("prompt.md") ?? "").includes(COVERAGE_HINT));
    // Free: four reviewers, a verdict and the brief, and not one call more.
    assert.equal(bare.calls, 6);
    const covered = await run(COVERED);
    assert.ok(!covered.step.warnings.includes(COVERAGE_HINT));
    // With a reviewer one word short, the second line follows the first, and stays out of the prompt too.
    const nearly = await run(NEARLY);
    const at = nearly.step.warnings.indexOf(COVERAGE_HINT);
    assert.equal(nearly.step.warnings[at + 1], closeLine(NEARLY));
    assert.ok(!(nearly.store.readText("prompt.md") ?? "").includes("came closest"));
    assert.equal(nearly.calls, 6);
  } finally {
    t.cleanup();
  }
});

test("the board preview prints the hint, in the full tool and in the skill's script", () => {
  const t = tempHome();
  try {
    for (const entry of ["bin", "bin-skill"] as const) {
      const bare = cli(entry, ["board", UNCOVERED], { cwd: t.dir, env: t.env });
      assert.equal(bare.status, 0, bare.stderr);
      assert.ok(bare.stderr.includes(COVERAGE_HINT), bare.stderr);
      assert.ok(!bare.stderr.includes("came closest"), bare.stderr);
      assert.ok(cli(entry, ["board", NEARLY], { cwd: t.dir, env: t.env }).stderr.includes(closeLine(NEARLY)!));
      const covered = cli(entry, ["board", COVERED], { cwd: t.dir, env: t.env });
      assert.ok(!covered.stderr.includes(COVERAGE_HINT));
      const asJson = cli(entry, ["board", "--json", UNCOVERED], { cwd: t.dir, env: t.env });
      assert.equal(asJson.json().coverage, "always_on_only");
      assert.equal(cli(entry, ["board", "--json", COVERED], { cwd: t.dir, env: t.env }).json().coverage, "specialists");
    }
  } finally {
    t.cleanup();
  }
});
