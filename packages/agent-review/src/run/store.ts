// A run is a folder. Every step of the pipeline reads and writes files in it,
// so a run can stop and resume (after an answer, a fixed key, or a harness
// that works one task at a time) and every input to the final prompt can be
// inspected afterwards. Everything written here passes through redact().

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isRedactionSafe, redact, redactedJson, REDACTION_MARK, shield } from "../core/redact.ts";

/** 2: reviews moved to review/reviewers/<id>.json and reviewer task ids to reviewer-<id>. */
export const RUN_FORMAT_VERSION = 2;

export type RunMode = "api" | "harness";
export type RunStatus = "in_progress" | "needs_answers" | "done" | "failed";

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
}

export class RunError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunError";
  }
}

function slugify(text: string): string {
  const slug = text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\x20-\x7e]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .split("-")
    .slice(0, 6)
    .join("-")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return slug || "idea";
}

/** The idea without any word redact() masked something in, and without any word that has the generic key form at all. */
function withoutKeyWords(idea: string): string {
  return redact(idea)
    .split(/\s+/)
    .filter((w) => !w.includes(REDACTION_MARK) && !/sk-[A-Za-z0-9_-]{20,}/.test(w))
    .join(" ");
}

export function newRunId(idea: string, now: Date = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z").replace("T", "-");
  const tail = crypto.randomBytes(2).toString("hex");
  // The id names a folder and is printed in every command, so no part of a key may reach it. That is
  // decided on the idea itself, where case and separators are intact: a slug is lower case and joined
  // by hyphens, and a key in that form is no longer recognizable.
  const id = `${stamp}-${slugify(withoutKeyWords(idea))}-${tail}`;
  // And the finished id must be something redact() never rewrites, or printed commands would not find the folder.
  return isRedactionSafe(id) ? id : `${stamp}-idea-${tail}`;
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

/** The ids this tool makes: a UTC stamp, a slug, four hex digits. */
export const RUN_ID_RE = /^\d{8}-\d{6}Z-[a-z0-9]+(?:-[a-z0-9]+)*-[0-9a-f]{4}$/;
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
    };
  }

  updateMeta(patch: Partial<RunMeta>): RunMeta {
    const next = { ...this.meta(), ...patch, updated_at: new Date().toISOString() };
    this.writeJson("run.json", next);
    return next;
  }

  static create(runsDir: string, idea: string, init: { mode: RunMode; options: RunOptions; toolVersion: string }): RunStore {
    const root = path.resolve(runsDir);
    fs.mkdirSync(root, { recursive: true });
    // Runs hold the idea text and every review: keep them out of git unless the person opts in.
    writeIgnoreFile(path.join(root, ".gitignore"));
    const id = newRunId(idea);
    const store = new RunStore(path.join(root, id));
    fs.mkdirSync(store.dir, { recursive: false });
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
    };
    store.writeJson("run.json", meta);
    // With no idea yet (harness start), idea.md is left for the harness to create:
    // some agents' file tools refuse to overwrite a file they have not read.
    if (idea.trim()) store.writeText("idea.md", idea.trim() + "\n");
    return store;
  }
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
