import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ModelTask } from "../src/providers/types.ts";
import type { CustomReviewer } from "../src/storage/agents-store.ts";

/** A fresh temp folder, used as both the user config home and the project. */
export function tempHome(): { dir: string; env: NodeJS.ProcessEnv; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-review-test-"));
  const env: NodeJS.ProcessEnv = { ...process.env, AGENT_REVIEW_HOME: path.join(dir, "home") };
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;
  return { dir, env, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

export const OPTS = { enhance: true, ask: false, exclude: [] as string[], include: [] as string[], projectAgents: false };

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TSX = pathToFileURL(path.join(ROOT, "node_modules/tsx/dist/loader.mjs")).href;

export const IDEA = "Build a to-do web app with sign-in and per-user lists. Users must never see each other's lists.";

export const DATA_ENGINEER: CustomReviewer = {
  id: "data-engineer",
  name: "Data Engineer",
  tags: ["etl", "pipeline"],
  system_prompt: "Data Engineer. Lens: pipelines, backfills and schema changes.",
  source: "user",
  file: "/nowhere/data-engineer.md",
};

/** Runs the CLI from source (bin.ts, or bin-skill.ts for the key-free build). */
export function cli(entry: "bin" | "bin-skill", args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }) {
  const r = spawnSync(process.execPath, ["--import", TSX, path.join(ROOT, `src/cli/${entry}.ts`), ...args], { cwd: opts.cwd, env: opts.env, encoding: "utf8" });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, json: () => JSON.parse(r.stdout) as Record<string, unknown> };
}

/** Rebuilds a task from its task file's header, enough for mockAnswer(). */
export function taskFromFile(md: string): ModelTask {
  const id = /# agent-review task: (\S+)/.exec(md)?.[1] ?? "";
  const role = id.startsWith("reviewer-") ? "reviewer" : id === "verdict" ? "verdict" : id === "synthesis" ? "synthesis" : id === "ideation" ? "ideation" : id.endsWith("orchestrator") ? "enhance_orchestrator" : id.endsWith("compress") ? "compress" : "enhance_specialist";
  return { id, role, usageType: "agent", system: "", user: "" } as ModelTask;
}
