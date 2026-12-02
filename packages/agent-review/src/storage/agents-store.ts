// Custom reviewers as Markdown files with a small frontmatter block, replacing
// the shared custom_agents table. User reviewers live in the user config
// folder; a project can ship its own in .agent-review/agents/. Both are
// "custom": synthesis trusts them less than the built-in board, and neither
// can replace a built-in reviewer.

import fs from "node:fs";
import path from "node:path";
import { isRedactionSafe, redact, shield } from "../core/redact.ts";
import { projectAgentsDir, userAgentsDir } from "./paths.ts";

export type AgentSource = "user" | "project";

/**
 * A reviewer file is three fields and the instructions:
 *
 *   ---
 *   id: data-engineer
 *   name: Data Engineer
 *   tags: [pipeline, etl, warehouse, schema]
 *   ---
 *   Data Engineer. Lens: ...
 *
 * A custom reviewer is eligible when two of its tags appear in the
 * request as whole words (it sits if a seat is left), or always with --include.
 */
export interface CustomReviewer {
  id: string;
  name: string;
  tags: string[];
  system_prompt: string;
  source: AgentSource;
  file: string;
}

const ALLOWED_KEYS = new Set(["id", "name", "tags"]);

export const AGENT_ID_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

/**
 * Names the pipeline uses for its own steps and files. Reviews are stored in a
 * folder of their own, so these could not collide any more, but a reviewer
 * called "verdict" or "synthesis" would still read as one of the board's steps.
 */
export const RESERVED_IDS: ReadonlySet<string> = new Set([
  "board", "compress", "compressed", "enhance", "idea", "ideation", "orchestrator", "prompt", "request",
  "review", "reviewer", "reviewers", "summary", "synthesis", "verdict",
  // The brief cites its sources by id, and "user" there means the person: a review under that id is dropped
  // (RESERVED_SOURCES in the shared synthesis module; a test keeps the two lists in step).
  "user",
]);
export const MAX_PROMPT_CHARS = 8000;
const MAX_TAGS = 16;

export class AgentFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentFileError";
  }
}

// ─── Frontmatter (a strict YAML subset: scalars, booleans, inline [a, b] lists, "- item" lists) ──

function unquote(v: string): string {
  const t = v.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    if (t.startsWith('"')) {
      try {
        return JSON.parse(t) as string;
      } catch {
        return t.slice(1, -1);
      }
    }
    return t.slice(1, -1).replace(/''/g, "'");
  }
  return t;
}

function splitInlineList(body: string): string[] {
  const items: string[] = [];
  let cur = "";
  let quote: string | null = null;
  for (const ch of body) {
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === ",") {
      items.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) items.push(cur);
  return items.map(unquote).map((s) => s.trim()).filter(Boolean);
}

export type FrontmatterValue = string | boolean | string[];

export function parseFrontmatter(text: string): { data: Record<string, FrontmatterValue>; body: string } {
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) throw new AgentFileError("missing frontmatter (the file must start with a --- line)");
  const end = normalized.indexOf("\n---", 4);
  if (end === -1) throw new AgentFileError("frontmatter is not closed with a --- line");
  const head = normalized.slice(4, end);
  const afterFence = normalized.indexOf("\n", end + 1);
  const body = afterFence === -1 ? "" : normalized.slice(afterFence + 1);
  const data: Record<string, FrontmatterValue> = {};
  let listKey: string | null = null;
  for (const rawLine of head.split("\n")) {
    const line = rawLine;
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const item = /^\s+-\s+(.*)$/.exec(line) ?? /^-\s+(.*)$/.exec(line);
    if (item && listKey) {
      (data[listKey] as string[]).push(unquote(item[1] ?? ""));
      continue;
    }
    const kv = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(line);
    if (!kv) throw new AgentFileError(`cannot read frontmatter line: ${rawLine.trim()}`);
    const key = kv[1] as string;
    const value = (kv[2] ?? "").trim();
    listKey = null;
    if (value === "") {
      data[key] = [];
      listKey = key;
    } else if (value.startsWith("[") && value.endsWith("]")) {
      data[key] = splitInlineList(value.slice(1, -1));
    } else if (value === "true" || value === "false") {
      data[key] = value === "true";
    } else {
      data[key] = unquote(value);
    }
  }
  return { data, body };
}

function yamlScalar(s: string): string {
  return /^[A-Za-z0-9][A-Za-z0-9 ._/+()-]*$/.test(s) && !/^(true|false)$/i.test(s) ? s : JSON.stringify(s);
}

function yamlList(items: string[]): string {
  return `[${items.map(yamlScalar).join(", ")}]`;
}

// ─── Reviewer files ─────────────────────────────────────────────────────

function strList(v: FrontmatterValue | undefined, field: string): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new AgentFileError(`${field} must be a list`);
  return v.map((s) => s.trim()).filter(Boolean);
}

export function parseReviewerFile(text: string, file: string, source: AgentSource): CustomReviewer {
  const { data, body } = parseFrontmatter(text);
  const unknown = Object.keys(data).filter((k) => !ALLOWED_KEYS.has(k));
  if (unknown.length) throw new AgentFileError(`unknown field(s) ${unknown.join(", ")}; a reviewer file has only id, name and tags`);
  const id = typeof data.id === "string" ? data.id.trim() : path.basename(file, ".md");
  if (!AGENT_ID_RE.test(id) || id.length > 48) throw new AgentFileError(`id "${id}" must be lowercase words joined by hyphens, at most 48 characters`);
  if (RESERVED_IDS.has(id)) throw new AgentFileError(`id "${id}" is reserved for the board's own steps; use another id, for example "${id}-reviewer"`);
  // The id names files and is printed in commands; key masking must leave it alone, alone and as a task id.
  if (!isRedactionSafe(id) || !isRedactionSafe(`reviewer-${id}`)) {
    // The id itself would be masked in this message, so it is named by how it starts.
    throw new AgentFileError(
      `the id (it starts with "${id.slice(0, 10)}" and is ${id.length} characters long) looks like a key to this tool's key masking. An id must not start with "sk-" and run on for 23 characters or more with a digit in it, and must not hold "sk-" followed by 16 or more letters and digits in a row. Use a shorter id.`,
    );
  }
  const name = typeof data.name === "string" ? data.name.trim() : "";
  if (!name || name.length > 80) throw new AgentFileError("name is required (at most 80 characters)");
  // Names and tags are printed in listings; a control character there could redraw the terminal.
  // eslint-disable-next-line no-control-regex
  const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
  if (CONTROL.test(name)) throw new AgentFileError("name must not contain control characters or line breaks");
  const tags = [...new Set(strList(data.tags, "tags").map((t) => t.toLowerCase()))].slice(0, MAX_TAGS);
  if (tags.some((t) => t.length > 40)) throw new AgentFileError("each tag must be at most 40 characters");
  if (tags.some((t) => CONTROL.test(t))) throw new AgentFileError("tags must not contain control characters or line breaks");
  const prompt = body.trim();
  if (!prompt) throw new AgentFileError("the reviewer's instructions (the text after the frontmatter) are empty");
  if (prompt.length > MAX_PROMPT_CHARS) throw new AgentFileError(`the instructions are ${prompt.length} characters; the limit is ${MAX_PROMPT_CHARS}`);
  // A reviewer's text goes into prompts, task files and the board: it gets the same masking as the idea, at the door.
  return { id, name: redact(name), tags: tags.map(redact), system_prompt: redact(prompt), source, file };
}

export function serializeReviewer(r: Omit<CustomReviewer, "source" | "file">): string {
  const lines = [
    "---",
    `id: ${r.id}`,
    `name: ${yamlScalar(r.name)}`,
    `tags: ${yamlList(r.tags)}`,
    "---",
    "",
    r.system_prompt.trim(),
    "",
  ];
  return lines.join("\n");
}

function isLink(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

export interface LoadAgentsResult {
  agents: CustomReviewer[];
  warnings: string[];
}

function readDir(dir: string, source: AgentSource, warnings: string[]): CustomReviewer[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith(".md")).sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    warnings.push(`Could not read ${dir}: ${(err as Error).message}`);
    return [];
  }
  const out: CustomReviewer[] = [];
  for (const name of names) {
    const file = path.join(dir, name);
    // Named in warnings; a file name is not a secret and must be readable there.
    shield(file);
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile()) continue; // no symlinks or directories
      if (stat.size > 64 * 1024) {
        warnings.push(`Skipped ${file}: larger than 64 KB`);
        continue;
      }
      out.push(parseReviewerFile(fs.readFileSync(file, "utf8"), file, source));
    } catch (err) {
      warnings.push(`Skipped ${file}: ${(err as Error).message}`);
    }
  }
  return out;
}

/**
 * Loads custom reviewers. Built-in ids always win; a user reviewer wins over a
 * project reviewer with the same id. Project reviewers load only when asked
 * (includeProject: true): a cloned repo should not get to put text in front of
 * the model, or of a harness's subagents, without the person opting in.
 */
export function loadCustomAgents(opts: { builtinIds: Iterable<string>; cwd?: string; includeProject?: boolean; env?: NodeJS.ProcessEnv }): LoadAgentsResult {
  const warnings: string[] = [];
  const builtin = new Set(opts.builtinIds);
  const seen = new Map<string, CustomReviewer>();
  const layers: CustomReviewer[][] = [readDir(userAgentsDir(opts.env), "user", warnings)];
  if (opts.includeProject === true) {
    // A cloned project can carry links: its reviewers are read from the project itself or not at all.
    const dir = projectAgentsDir(opts.cwd);
    const link = [path.dirname(dir), dir].find(isLink);
    if (link) warnings.push(`Skipped this project's reviewers: ${link} is a symbolic link.`);
    else layers.push(readDir(dir, "project", warnings));
  }
  for (const layer of layers) {
    for (const a of layer) {
      if (builtin.has(a.id)) {
        warnings.push(`Skipped ${a.file}: "${a.id}" is a built-in reviewer's id and cannot be replaced. Use another id.`);
        continue;
      }
      if (seen.has(a.id)) {
        warnings.push(`Skipped ${a.file}: "${a.id}" is already defined in ${seen.get(a.id)?.file}`);
        continue;
      }
      seen.set(a.id, a);
    }
  }
  return { agents: [...seen.values()], warnings };
}

export function saveUserAgent(r: Omit<CustomReviewer, "source" | "file">, opts: { force?: boolean; env?: NodeJS.ProcessEnv; builtinIds: Iterable<string> }): string {
  if (new Set(opts.builtinIds).has(r.id)) throw new AgentFileError(`"${r.id}" is a built-in reviewer's id. Pick another id.`);
  // Validate by round-tripping through the parser.
  const text = serializeReviewer(r);
  const dir = userAgentsDir(opts.env);
  const file = path.join(dir, `${r.id}.md`);
  parseReviewerFile(text, file, "user");
  fs.mkdirSync(dir, { recursive: true });
  try {
    fs.writeFileSync(file, text, { encoding: "utf8", flag: opts.force ? "w" : "wx" });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new AgentFileError(`A reviewer "${r.id}" already exists (${file}). To replace it, run the command again with --force.`);
    throw e;
  }
  return file;
}

export function removeUserAgent(id: string, env?: NodeJS.ProcessEnv): string {
  if (!AGENT_ID_RE.test(id)) throw new AgentFileError(`"${id}" is not a valid reviewer id`);
  const file = path.join(userAgentsDir(env), `${id}.md`);
  fs.unlinkSync(file);
  return file;
}
