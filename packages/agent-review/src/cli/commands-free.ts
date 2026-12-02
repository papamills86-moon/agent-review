// Free commands: board preview, reviewers, runs, doctor. None of them calls a
// model or reads a key. (config is in commands-config.ts, full CLI only.)

import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { MAX_REVIEWERS, NEVER_EXCLUDED, REVIEWER_BY_ID, REVIEWERS, TIERS, pickTier } from "../core/board.ts";
import { BoardError, closeReviewersHint, COVERAGE_HINT, noSpecialistMatched, pickBoard, type BoardPick } from "../core/stages.ts";
import { idList, listRuns, RunError } from "../run/store.ts";
import { parseReviewerFile, removeUserAgent, saveUserAgent, serializeReviewer } from "../storage/agents-store.ts";
import type { LoadedConfig } from "../storage/config.ts";
import { userAgentsDir, projectAgentsDir } from "../storage/paths.ts";
import { BUILTIN_IDS, customAgents, loadUserConfig, modelTable, parseTier, runsDirFrom, userConfigEnabled } from "./context.ts";
import { checkBoardFlags, usageLines } from "./commands-harness.ts";
import { csv, err, EXIT, n, out, printJson, readFile, readIdea, resolveRun, selfCommand, UsageError } from "./util.ts";
import { VERSION } from "./version.ts";

// ─── board ──────────────────────────────────────────────────────────────

function printBoard(board: BoardPick): void {
  out(`Board: ${board.members.length} reviewers (${board.code_mode ? "code" : "idea"} mode, cap ${board.cap}, at most ${MAX_REVIEWERS})`);
  for (const m of board.members) {
    out(`  ${m.id.padEnd(16)} ${m.name.padEnd(28)} ${m.reason}${m.custom ? "  [custom]" : ""}`);
  }
  if (board.passed_over.length) {
    out("Passed over (matched, but no seat):");
    for (const p of board.passed_over) out(`  ${p.id.padEnd(16)} score ${p.score}: ${p.matched.join(", ")}`);
  }
  if (board.unknown_includes.length) out(`Unknown reviewer ids ignored: ${board.unknown_includes.join(", ")}`);
}

export async function cmdBoard(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { file: { type: "string", short: "f" }, include: { type: "string", multiple: true }, exclude: { type: "string", multiple: true }, "project-agents": { type: "boolean" }, json: { type: "boolean" }, tier: { type: "string" } },
  });
  const idea = readIdea(positionals, values.file);
  const choice = parseTier(values.tier);
  const auto = choice === "auto" ? pickTier(idea) : null;
  const tier = auto ? auto.tier : (choice as Exclude<typeof choice, "auto">);
  const loaded = loadUserConfig();
  const projectAgents = values["project-agents"] === true || loaded.config.projectAgents === true;
  const agents = customAgents(projectAgents);
  for (const w of agents.warnings) err(`warning: ${w}`);
  // Same checks as run and start, so the preview fails where they would.
  checkBoardFlags({ enhance: false, ask: false, include: csv(values.include), exclude: csv(values.exclude), projectAgents }, agents.agents);
  let board: BoardPick;
  try {
    board = pickBoard(idea, agents.agents, csv(values.exclude), csv(values.include), tier);
  } catch (e) {
    if (e instanceof BoardError) throw new UsageError(e.message);
    throw e;
  }
  const bare = noSpecialistMatched(idea, board, csv(values.exclude));
  const close = closeReviewersHint(idea, board, csv(values.exclude));
  if (values.json) printJson({ ...board, coverage: bare ? "always_on_only" : "specialists", review_tier: tier, ...(auto ? { review_tier_reason: auto.reason } : {}) });
  else {
    out(`Tier: ${tier}${auto ? ` (auto: ${auto.reason})` : ""}: ${TIERS[tier].summary}`);
    printBoard(board);
    if (bare) err(`\n${COVERAGE_HINT}`);
    if (close) err(close);
    err("\nNo model was called. A full run picks the board from the refined idea, so it can differ.");
  }
  return EXIT.ok;
}

// ─── agents ─────────────────────────────────────────────────────────────

export type SubCommand = (argv: string[]) => Promise<number>;

/** `generate` is passed in by the full CLI; the skill's key-free build has none. */
export async function cmdAgents(argv: string[], generate?: SubCommand): Promise<number> {
  const [sub, ...rest] = argv;
  switch (sub) {
    case undefined:
    case "list":
      return agentsList(rest, generate !== undefined);
    case "show":
      return agentsShow(rest);
    case "add":
      return agentsAdd(rest);
    case "generate":
      if (!generate) throw new UsageError("agents generate calls a model with your own key, so it is only in the full CLI. Inside a coding agent, ask it to write the reviewer file (see the skill's reference) and run: agents add <file.md>");
      return generate(rest);
    case "remove":
      return agentsRemove(rest);
    case "path":
      out(userAgentsDir());
      return EXIT.ok;
    default:
      throw new UsageError(`Unknown agents command "${sub}". Use list, show, add, ${generate ? "generate, " : ""}remove or path.`);
  }
}

/** `fullCli`: the hints may name commands and the config file, which the skill's key-free build does not have. */
function agentsList(argv: string[], fullCli: boolean): number {
  const { values } = parseArgs({ args: argv, options: { "project-agents": { type: "boolean" }, json: { type: "boolean" } } });
  const loaded = loadUserConfig();
  const includeProject = values["project-agents"] === true || loaded.config.projectAgents === true;
  const custom = customAgents(includeProject);
  if (values.json) {
    printJson({
      builtin: REVIEWERS.map((r) => ({ id: r.id, name: r.name, tags: r.tags, always_on: r.default_on })),
      custom: custom.agents.map((a) => ({ id: a.id, name: a.name, tags: a.tags, source: a.source, file: a.file })),
      warnings: custom.warnings,
    });
    return EXIT.ok;
  }
  out("Built-in reviewers:");
  for (const r of REVIEWERS) out(`  ${r.id.padEnd(16)} ${r.name.padEnd(28)} ${r.default_on ? "always on" : "when the request calls for it"}`);
  out(`\nYour reviewers (${userAgentsDir()}):`);
  const mine = custom.agents.filter((a) => a.source === "user");
  if (!mine.length) out(fullCli ? "  none. Add one with: agents generate \"<profession>\" --save, or agents add <file.md>" : "  none. Add one with: agents add <file.md> (a Markdown file with id, name and tags, then the instructions)");
  for (const a of mine) out(`  ${a.id.padEnd(16)} ${a.name.padEnd(28)} tags: ${a.tags.join(", ")}${a.tags.length < 2 ? "  (fewer than 2 tags: only joins with --include)" : ""}`);
  if (includeProject) {
    out(`\nThis project's reviewers (${projectAgentsDir()}):`);
    const proj = custom.agents.filter((a) => a.source === "project");
    if (!proj.length) out("  none");
    for (const a of proj) out(`  ${a.id.padEnd(16)} ${a.name.padEnd(28)} tags: ${a.tags.join(", ")}`);
  } else if (fs.existsSync(projectAgentsDir())) {
    out(`\nThis project has reviewers in ${projectAgentsDir()}. They are off unless you pass --project-agents${fullCli ? " (or set projectAgents in your config)" : ""}.`);
  }
  for (const w of custom.warnings) err(`warning: ${w}`);
  return EXIT.ok;
}

function agentsShow(argv: string[]): number {
  const { positionals, values } = parseArgs({ args: argv, allowPositionals: true, options: { "project-agents": { type: "boolean" } } });
  const id = positionals[0];
  if (!id) throw new UsageError("Name the reviewer: agents show <id>");
  const builtin = REVIEWER_BY_ID.get(id);
  if (builtin) {
    out(`${builtin.name} (${builtin.id}, built in${builtin.default_on ? ", always on" : ""})\ntags: ${builtin.tags.join(", ")}\n\n${builtin.system_prompt}`);
    return EXIT.ok;
  }
  const c = customAgents(values["project-agents"] === true || loadUserConfig().config.projectAgents === true).agents.find((a) => a.id === id);
  if (!c) throw new UsageError(`No reviewer "${id}". See: agents list`);
  out(serializeReviewer(c));
  err(`(${c.file})`);
  return EXIT.ok;
}

function agentsAdd(argv: string[]): number {
  const { positionals, values } = parseArgs({ args: argv, allowPositionals: true, options: { force: { type: "boolean" } } });
  const file = positionals[0];
  if (!file) throw new UsageError("Give the reviewer file: agents add <file.md>");
  const r = parseReviewerFile(readFile(file), path.resolve(file), "user");
  const saved = saveUserAgent(r, { force: values.force === true, builtinIds: BUILTIN_IDS });
  out(`Saved ${r.id} to ${saved}`);
  if (r.tags.length < 2) err("warning: fewer than 2 tags, so the board only seats it when you pass --include " + r.id);
  return EXIT.ok;
}

function agentsRemove(argv: string[]): number {
  const id = argv[0];
  if (!id) throw new UsageError("Name the reviewer: agents remove <id>");
  if (REVIEWER_BY_ID.has(id)) throw new UsageError(NEVER_EXCLUDED.has(id) ? `"${id}" is built in and sits on every board; it cannot be removed or excluded.` : `"${id}" is built in. Leave it off a run with --exclude ${id}.`);
  try {
    out(`Removed ${removeUserAgent(id)}`);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new UsageError(`You have no reviewer "${id}" in ${userAgentsDir()}`);
    throw e;
  }
  return EXIT.ok;
}

// ─── runs ───────────────────────────────────────────────────────────────

export async function cmdRuns(argv: string[]): Promise<number> {
  const [sub, ...rest] = argv;
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { "runs-dir": { type: "string" }, json: { type: "boolean" } } });
  if (sub === undefined || sub === "list") {
    const runsDir = runsDirFrom(values["runs-dir"]);
    const runs = listRuns(runsDir);
    if (values.json) {
      printJson(runs.map((r) => ({ id: r.id, status: r.status, mode: r.mode, created_at: r.created_at, dir: path.join(runsDir, r.id) })));
      return EXIT.ok;
    }
    if (!runs.length) out(`No runs in ${runsDir}`);
    for (const r of runs) out(`${r.created_at.slice(0, 16).replace("T", " ")}  ${r.status.padEnd(13)} ${r.mode.padEnd(8)} ${r.id}`);
    return EXIT.ok;
  }
  if (sub === "show") {
    const store = resolveRun(positionals[0], () => runsDirFrom(values["runs-dir"]));
    const meta = store.meta();
    // Everything shown here is read back from the run folder: ids are shown only when they have the shape of
    // an id, the readiness only when it is one of the four words, and the JSON holds named fields, never the file as it is.
    const rawBoard = store.readJson<{ members?: unknown }>("board.json");
    const members = idList(Array.isArray(rawBoard?.members) ? rawBoard.members.map((m) => (m && typeof m === "object" ? (m as { id?: unknown }).id : null)) : []);
    const board = members.length ? { members: members.map((id) => ({ id })) } : null;
    const rawResult = store.readJson<{ readiness?: unknown }>("synthesis/result.json");
    const READINESS = new Set(["ready", "ready_with_assumptions", "blocked", "investigation_only"]);
    const result = rawResult && typeof rawResult.readiness === "string" && READINESS.has(rawResult.readiness) ? { readiness: rawResult.readiness } : null;
    if (values.json) {
      printJson({
        id: meta.id,
        dir: store.dir,
        status: meta.status,
        mode: meta.mode,
        created_at: meta.created_at,
        updated_at: meta.updated_at,
        tool_version: meta.tool_version,
        options: meta.options,
        error: meta.error ?? null,
        board: board?.members.map((m) => m.id) ?? null,
        readiness: result?.readiness ?? null,
        prompt_file: store.exists("prompt.md") ? store.path("prompt.md") : null,
        ideation_file: store.exists("ideation.md") ? store.path("ideation.md") : null,
        parent: meta.parent ?? null,
      });
      return EXIT.ok;
    }
    out(`Run      ${store.dir}\nStatus   ${meta.status} (${meta.mode} mode)\nCreated  ${meta.created_at}`);
    if (meta.error) out(`Error    ${meta.error.message}`);
    if (meta.parent) out(`Follows  ${meta.parent}`);
    out(`Options  ${meta.options.outcome === "ideation" ? "outcome ideation, " : ""}tier ${meta.options.tier ?? "standard"}, enhance ${meta.options.enhance ? "on" : "off"}, ask ${meta.options.ask ? "on" : "off"}${meta.options.include.length ? `, include ${meta.options.include.join(",")}` : ""}${meta.options.exclude.length ? `, exclude ${meta.options.exclude.join(",")}` : ""}`);
    if (board) out(`Board    ${board.members.map((m) => m.id).join(", ")}`);
    if (result) out(`Ready    ${result.readiness}`);
    if (store.exists("prompt.md")) out(`Prompt   ${store.path("prompt.md")}`);
    if (store.exists("ideation.md")) out(`Report   ${store.path("ideation.md")}`);
    for (const l of usageLines(store)) out(l);
    return EXIT.ok;
  }
  throw new UsageError(`Unknown runs command "${sub}". Use list or show.`);
}

// ─── doctor ─────────────────────────────────────────────────────────────

/** The full CLI passes a key check; it returns the number of problems found. */
export type KeyCheck = (loaded: LoadedConfig, offline: boolean) => Promise<number>;

export async function cmdDoctor(argv: string[], checkKey?: KeyCheck): Promise<number> {
  const { values } = parseArgs({ args: argv, options: { offline: { type: "boolean" } } });
  let problems = 0;
  const ok = (s: string) => out(`  ok    ${s}`);
  const bad = (s: string) => {
    problems++;
    out(`  FIX   ${s}`);
  };
  out(`agent-review-board ${VERSION}`);
  const major = Number(process.versions.node.split(".")[0]);
  if (major >= 20) ok(`Node ${process.versions.node}`);
  else bad(`Node ${process.versions.node}; version 20 or newer is required`);

  let loaded: LoadedConfig;
  try {
    loaded = loadUserConfig();
    if (!userConfigEnabled()) out("  info  Config: the skill build does not read your config file; it runs on flags alone");
    else ok(`Config ${loaded.exists ? loaded.path : `${loaded.path} (not created; defaults in use)`}`);
    for (const w of loaded.warnings) bad(w);
  } catch (e) {
    bad((e as Error).message);
    return EXIT.failed;
  }
  out(`  info  Your reviewers: ${userAgentsDir()}`);
  try {
    out(`  info  Runs for this folder: ${runsDirFrom(undefined)}`);
  } catch (e) {
    // The default runs folder sits behind a link: say so and keep checking the rest.
    if (!(e instanceof RunError)) throw e;
    bad(e.message);
  }
  const custom = customAgents(loaded.config.projectAgents === true);
  for (const w of custom.warnings) bad(w);

  if (checkKey) {
    const models = modelTable(loaded);
    out("  info  Models:");
    for (const [role, m] of Object.entries(models)) out(`          ${role.padEnd(21)} ${m.model}, effort ${m.effort ?? "default"}, up to ${n(m.max_tokens)} tokens`);
  }

  if (checkKey) problems += await checkKey(loaded, values.offline === true);
  else out("  info  This build has no model client: it runs inside a coding agent, which supplies the model. No key is read.");
  out(problems ? `\n${problems} thing(s) to fix.` : "\nReady. Try: " + `${selfCommand()} board "your idea"`);
  return problems ? EXIT.failed : EXIT.ok;
}

