// A run is a folder. Every step of the pipeline reads and writes files in it,
// so a run can stop and resume (after an answer, a fixed key, or a harness
// that works one task at a time) and every input to the final prompt can be
// inspected afterwards. Everything written here passes through redact().

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isTierChoice, type TierChoice } from "../core/board.ts";
import { isRedactionSafe, redact, redactedJson, REDACTION_MARK, shield } from "../core/redact.ts";

/** 2: reviews moved to review/reviewers/<id>.json and reviewer task ids to reviewer-<id>. */
export const RUN_FORMAT_VERSION = 2;

export type RunMode = "api" | "harness";
export type RunStatus = "in_progress" | "needs_answers" | "done" | "failed";

/** What a run ends in: one prompt for a coding agent, or an ideation report for the person. */
export const OUTCOMES = ["prompt", "ideation"] as const;
export type Outcome = typeof OUTCOMES[number];

export interface RunOptions {
  enhance: boolean;
  /** Stop and ask the clarifying questions (TTY or harness); otherwise carry them as open assumptions. */
  ask: boolean;
  /** Reviewer ids to leave off the board. */
  exclude: string[];
  /** Reviewer ids to force onto the board. */
  include: string[];
  projectAgents: boolean;
  /**
   * The project's reviewers that were loaded when the run started. Only ever used to refuse: a later
   * command that does not load one of them (another folder, a removed file) must not pick the board
   * without it. Nothing in run.json can load a reviewer.
   */
  projectAgentIds?: string[];
  /** The ending the person chose. Absent in runs made before there was a choice: those end in a coding prompt. */
  outcome?: Outcome;
  /**
   * How much review the run gets: a tier by name, or "auto" (picked from the idea's text when the run
   * first advances, then kept in state/tier.json). Absent in runs from before tiers: standard.
   */
  tier?: TierChoice;
}

export interface RunMeta {
  version: number;
  id: string;
  created_at: string;
  updated_at: string;
  mode: RunMode;
  status: RunStatus;
  tool_version: string;
  options: RunOptions;
  error?: { kind: string; message: string } | null;
  /** The run this one continues (the continue command). A label for listings: nothing is read from that run again. */
  parent?: string;
}

export class RunError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunError";
  }
}

/** The longest title part of a run id, and the most words in it. A run folder's name is typed, printed in every command and shown in file trees. */
const TITLE_MAX_CHARS = 24;
const TITLE_MAX_WORDS = 4;

/**
 * Words that say nothing about which idea a run was for: grammar, and the words every request is
 * phrased with ("build", "want", "please", "app"). Left out of a folder name that has room for four words.
 */
const FILLER = new Set(
  (
    "a an the this that these those and or but nor so if then than as at by for from in into of off on onto out over to up with without via per about " +
    "i me my mine we us our ours you your yours he she it its they them their who whom whose which what when where why how " +
    "is am are was were be been being do does did done have has had having will would shall should can could may might must " +
    "not no yes also just only very really more most some any each every all both either such own same other another there here " +
    "want wants wanted need needs needed like likes please help let lets get gets got see seeing make makes making made build builds building built " +
    "create creates creating created add adds adding added implement implements implementing implemented write writes writing use uses using used " +
    "new simple basic small little better best good great nice able way thing things something anything idea ideas app apps application " +
    "allow allows allowing give gives given try trying named called few many lot lots one"
  ).split(" "),
);

function words(text: string): string[] {
  return text
    .toLowerCase()
    .normalize("NFKD")
    // A line break or a tab ends a word; any other character outside ASCII is dropped (an accent leaves its letter).
    .replace(/\s+/g, " ")
    .replace(/[^\x20-\x7e]/g, "")
    // "user's" is "user", "I'd" is "i" and "doesn't" is "does", not a stray "s", "d" or "doesn".
    .replace(/n't\b/g, "")
    .replace(/'[a-z]{0,2}\b/g, "")
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** The first words that fit: at most TITLE_MAX_WORDS, at most TITLE_MAX_CHARS with their hyphens, never a word cut in the middle unless it is the only one. */
function fit(list: string[]): string {
  const kept: string[] = [];
  let length = 0;
  for (const w of list) {
    if (kept.length === TITLE_MAX_WORDS) break;
    const next = length + w.length + (kept.length ? 1 : 0);
    if (next > TITLE_MAX_CHARS) {
      if (!kept.length) kept.push(w.slice(0, TITLE_MAX_CHARS));
      break;
    }
    kept.push(w);
    length = next;
  }
  return kept.join("-");
}

/**
 * A short title for a run folder, from the text alone: the first few words that carry meaning.
 * "Build a task manager for small teams" is "task-manager-small-teams". No model is asked; a
 * title someone chose (--title) is passed with `keepAll` and keeps every word.
 */
export function titleSlug(text: string, keepAll = false): string {
  // The start of a request names it; a long spec's later pages do not.
  const all = words(text.slice(0, 2000));
  if (keepAll) return fit(all);
  const telling = all.filter((w) => !FILLER.has(w) && !/^\d+$/.test(w));
  // A request made only of filler ("make it better") still gets its own words rather than nothing.
  return fit(telling.length ? telling : all);
}

/** The text without any word redact() masked something in, and without any word that has the generic key form at all. */
function withoutKeyWords(idea: string): string {
  return redact(idea)
    .split(/\s+/)
    .filter((w) => !w.includes(REDACTION_MARK) && !/sk-[A-Za-z0-9_-]{20,}/.test(w))
    .join(" ");
}

/**
 * The id of a new run, which is also its folder name: the local date and a short title, such as
 * "2026-12-01-task-manager-small-teams". The title is the one given (--title) or, without one, the
 * idea's own first telling words; with neither it is "idea". RunStore.create() adds "-2", "-3", ...
 * when the folder exists already. The exact time is in run.json (created_at), not in the name.
 */
export function newRunId(idea: string, now: Date = new Date(), title = ""): string {
  const two = (x: number): string => String(x).padStart(2, "0");
  const day = `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
  // The id names a folder and is printed in every command, so no part of a key may reach it. That is
  // decided on the text itself, where case and separators are intact: a slug is lower case and joined
  // by hyphens, and a key in that form is no longer recognizable.
  const slug = titleSlug(withoutKeyWords(title), true) || titleSlug(withoutKeyWords(idea)) || "idea";
  const id = `${day}-${slug}`;
  // And the finished id must be something redact() never rewrites, or printed commands would not find the folder.
  return isRedactionSafe(id) ? id : `${day}-idea`;
}

/** The shape of every reviewer id. Ids read back from a run folder are checked against it before they are used or printed. */
export const AGENT_ID = /^[a-z][a-z0-9-]{0,63}$/;

/** The strings of a list that have the shape of a reviewer id; anything else in a file read back from a run folder is dropped. */
export function idList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((x): x is string => typeof x === "string" && AGENT_ID.test(x)).slice(0, 50);
}

/** Free text read back from a run folder, as one short line. */
export function oneLine(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  // eslint-disable-next-line no-control-regex
  const flat = value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
  return flat.length > max ? flat.slice(0, max) + "…" : flat;
}

/**
 * The ids this tool makes: a date and a short title ("2026-12-01-task-manager", with "-2" and up when
 * the name was taken). Runs made before the names were shortened carry a UTC stamp, a longer slug and four hex digits
 * ("20261129-215747Z-build-a-task-manager-for-small-9d4a") and are still read.
 */
export const RUN_ID_RE = /^(?=.{1,80}$)(?:\d{4}-\d{2}-\d{2}|\d{8}-\d{6}Z)-[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** The created_at this tool writes (Date.prototype.toISOString). */
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/**
 * Refuses a symbolic link at any step below `base`, down to `target`. Used for
 * the default runs folder, which sits inside the project: a cloned project can
 * carry links, and following one would put runs (and this tool's .gitignore)
 * somewhere the person did not choose. `base` itself is theirs and is not checked.
 */
export function refuseLinksBelow(base: string, target: string): void {
  const from = path.resolve(base);
  const to = path.resolve(target);
  if (to !== from && !to.startsWith(from + path.sep)) return;
  let cur = from;
  for (const segment of path.relative(from, to).split(path.sep).filter(Boolean)) {
    cur = path.join(cur, segment);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new RunError(`Refusing to use ${cur}: it is a symbolic link, so runs would be read from or written to another place. Remove the link, or name the folder you mean with --runs-dir (or the AGENT_REVIEW_RUNS_DIR variable).`);
    }
  }
}

const IGNORE_ALL = "# agent-review: a run holds the idea, every review and the prompt. Delete this file to commit it.\n*\n";

/** Creates a .gitignore only when nothing is there. "wx" never writes through a link, not even one that points nowhere. */
function writeIgnoreFile(file: string): void {
  try {
    fs.writeFileSync(file, IGNORE_ALL, { encoding: "utf8", flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
}

/** Writes via a temp file and rename, so a crash never leaves half a file that a resume would trust. */
export function writeFileAtomic(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, content, "utf8");
  fs.renameSync(tmp, file);
}

export class RunStore {
  readonly dir: string;

  constructor(dir: string) {
    this.dir = path.resolve(dir);
    // Printed in every command and written into task files: masking must never rewrite it.
    shield(this.dir);
  }

  /**
   * Resolves a path inside the run and refuses anything that escapes it, by
   * name or through a symbolic link. This tool never makes links in a run, so
   * a link (the run folder itself, a subfolder or a file) means the folder came
   * from somewhere else, and following it could read or write outside the run.
   */
  path(...parts: string[]): string {
    const p = path.resolve(this.dir, ...parts);
    const label = parts.join("/") || ".";
    if (p !== this.dir && !p.startsWith(this.dir + path.sep)) throw new RunError(`Refusing a path outside the run folder: ${label}`);
    let cur = this.dir;
    const segments = p === this.dir ? [] : path.relative(this.dir, p).split(path.sep);
    for (let i = -1; i < segments.length; i++) {
      if (i >= 0) cur = path.join(cur, segments[i] as string);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(cur);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") break;
        throw err;
      }
      if (st.isSymbolicLink()) {
        throw new RunError(`Refusing to follow a symbolic link in the run folder (${i < 0 ? this.dir : label}). Runs never contain links; only continue runs this tool created.`);
      }
    }
    return p;
  }

  exists(rel: string): boolean {
    return fs.existsSync(this.path(rel));
  }

  readText(rel: string): string | null {
    try {
      return fs.readFileSync(this.path(rel), "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }

  writeText(rel: string, content: string): void {
    writeFileAtomic(this.path(rel), redact(content));
  }

  readJson<T>(rel: string): T | null {
    const text = this.readText(rel);
    if (text === null) return null;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new RunError(`${this.path(rel)} is not valid JSON. Delete it to redo that step.`);
    }
  }

  writeJson(rel: string, value: unknown): void {
    this.writeText(rel, redactedJson(value) + "\n");
  }

  /** Creates a folder inside the run (a harness may not create parent folders when it writes an answer). */
  mkdir(rel: string): void {
    fs.mkdirSync(this.path(rel), { recursive: true });
  }

  remove(rel: string): void {
    fs.rmSync(this.path(rel), { force: true });
  }

  /** File names in a folder of the run; empty when the folder does not exist. */
  list(rel: string): string[] {
    try {
      return fs.readdirSync(this.path(rel));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
  }

  appendLine(rel: string, line: string): void {
    const file = this.path(rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, redact(line) + "\n", "utf8");
  }

  /**
   * run.json, rebuilt field by field. The file is read back from a folder that someone else may have
   * written, and its values end up in failure reasons and listings: only the fields this tool writes
   * are kept, ids must have the shape of an id, and free text is cut to one short line.
   */
  meta(): RunMeta {
    const raw = this.readJson<Record<string, unknown>>("run.json");
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new RunError(`${this.dir} is not an agent-review run (no run.json)`);
    if (raw.version !== RUN_FORMAT_VERSION) {
      const theirs = typeof raw.version === "number" && Number.isFinite(raw.version) ? String(raw.version) : "unknown";
      throw new RunError(`${this.dir} was made by a different version of agent-review (format ${theirs}, this build reads ${RUN_FORMAT_VERSION})`);
    }
    const notOurs = (): never => {
      throw new RunError(`${this.dir} holds a run.json this tool did not write. Start a new run.`);
    };
    const o = raw.options && typeof raw.options === "object" && !Array.isArray(raw.options) ? (raw.options as Record<string, unknown>) : notOurs();
    if (typeof raw.id !== "string" || !RUN_ID_RE.test(raw.id)) notOurs();
    if (typeof raw.created_at !== "string" || !ISO_RE.test(raw.created_at) || !Number.isFinite(Date.parse(raw.created_at))) notOurs();
    if (raw.mode !== "api" && raw.mode !== "harness") notOurs();
    if (raw.status !== "in_progress" && raw.status !== "needs_answers" && raw.status !== "done" && raw.status !== "failed") notOurs();
    const e = raw.error && typeof raw.error === "object" ? (raw.error as Record<string, unknown>) : null;
    const options: RunOptions = {
      enhance: o.enhance === true,
      ask: o.ask === true,
      exclude: idList(o.exclude),
      include: idList(o.include),
      projectAgents: o.projectAgents === true,
      ...(Array.isArray(o.projectAgentIds) ? { projectAgentIds: idList(o.projectAgentIds) } : {}),
      // One of the two words, or the run is not one this build can finish: an ending is never guessed.
      outcome: o.outcome === undefined ? "prompt" : o.outcome === "prompt" || o.outcome === "ideation" ? o.outcome : notOurs(),
      // One of the four words this tool writes, or the run is not ours. A tier never turns the safety screen off, so no value here can.
      ...(o.tier === undefined ? {} : { tier: isTierChoice(o.tier) ? o.tier : notOurs() }),
    };
    return {
      version: RUN_FORMAT_VERSION,
      id: raw.id as string,
      created_at: raw.created_at as string,
      updated_at: typeof raw.updated_at === "string" && ISO_RE.test(raw.updated_at) ? raw.updated_at : (raw.created_at as string),
      mode: raw.mode as RunMode,
      status: raw.status as RunStatus,
      tool_version: typeof raw.tool_version === "string" ? oneLine(raw.tool_version, 40) : "",
      options,
      error: e ? { kind: oneLine(e.kind, 40), message: oneLine(e.message, 600) } : null,
      ...(typeof raw.parent === "string" && RUN_ID_RE.test(raw.parent) ? { parent: raw.parent } : {}),
    };
  }

  updateMeta(patch: Partial<RunMeta>): RunMeta {
    const next = { ...this.meta(), ...patch, updated_at: new Date().toISOString() };
    this.writeJson("run.json", next);
    return next;
  }

  static create(runsDir: string, idea: string, init: { mode: RunMode; options: RunOptions; toolVersion: string; title?: string; parent?: string }): RunStore {
    const root = path.resolve(runsDir);
    fs.mkdirSync(root, { recursive: true });
    // Runs hold the idea text and every review: keep them out of git unless the person opts in.
    writeIgnoreFile(path.join(root, ".gitignore"));
    const id = claimRunFolder(root, newRunId(idea, new Date(), init.title ?? ""));
    const store = new RunStore(path.join(root, id));
    // The run ignores itself too: a project may have committed its own runs/.gitignore, and that one is not ours to change.
    writeIgnoreFile(path.join(store.dir, ".gitignore"));
    const now = new Date().toISOString();
    const meta: RunMeta = {
      version: RUN_FORMAT_VERSION,
      id,
      created_at: now,
      updated_at: now,
      mode: init.mode,
      status: "in_progress",
      tool_version: init.toolVersion,
      options: init.options,
      error: null,
      ...(init.parent && RUN_ID_RE.test(init.parent) ? { parent: init.parent } : {}),
    };
    store.writeJson("run.json", meta);
    // With no idea yet (harness start), idea.md is left for the harness to create:
    // some agents' file tools refuse to overwrite a file they have not read.
    if (idea.trim()) store.writeText("idea.md", idea.trim() + "\n");
    return store;
  }
}

/** How many runs one day can hold under one title before the tool stops counting. */
const MAX_SAME_NAME = 500;

/**
 * Makes the run's folder and returns the id it got: the wanted one, or the first of "-2", "-3", ...
 * that is free. mkdir fails on a name that exists (a folder, a file or a link), so two commands
 * started together never share a folder.
 */
function claimRunFolder(root: string, wanted: string): string {
  for (let n = 1; n <= MAX_SAME_NAME; n++) {
    const id = n === 1 ? wanted : `${wanted}-${n}`;
    if (!RUN_ID_RE.test(id) || !isRedactionSafe(id)) continue;
    try {
      fs.mkdirSync(path.join(root, id), { recursive: false });
      return id;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
  throw new RunError(`${root} already holds ${MAX_SAME_NAME} runs named ${wanted}. Start the run with another --title, or clear old runs.`);
}

/** Rounding on the clock. */
const TIME_SLACK_MS = 5000;
/** How far a file's time may lag the clock that wrote the date (a network or shared folder stamps files with its own clock). */
const FILE_LAG_MS = 60 * 1000;

/**
 * The newest run that could have been made here: "last" ignores a run dated in the future, and one
 * whose date is later than its own run.json file. The date is a value inside the folder; the file
 * time is not. A run folder that came with a cloned repository has the time of the clone, so a date
 * ahead of that can never make it "last", today or later.
 */
export function latestRun(runsDir: string, now: Date = new Date()): RunMeta | undefined {
  return listRuns(runsDir).find((m) => {
    const made = Date.parse(m.created_at);
    if (made > now.getTime() + TIME_SLACK_MS) return false;
    try {
      return made <= fs.lstatSync(path.join(runsDir, m.id, "run.json")).mtimeMs + FILE_LAG_MS;
    } catch {
      return false;
    }
  });
}

export function listRuns(runsDir: string): RunMeta[] {
  let names: string[];
  try {
    names = fs.readdirSync(runsDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const out: RunMeta[] = [];
  for (const name of names) {
    const store = new RunStore(path.join(runsDir, name));
    try {
      const meta = store.meta();
      // The id names the folder, and the date is in the one format this tool writes: anything else was
      // copied or edited, and a date in another format would sort wrongly.
      if (meta.id === name && typeof meta.created_at === "string" && ISO_RE.test(meta.created_at) && Number.isFinite(Date.parse(meta.created_at))) out.push(meta);
    } catch {
      /* not a run folder, another format version, or a link (refused) */
    }
  }
  return out.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id.localeCompare(a.id));
}
