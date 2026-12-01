import fs from "node:fs";
import path from "node:path";
import { MAX_PROMPT_CHARS } from "../core/board-limits.ts";
import { redact, redactedJson, shield } from "../core/redact.ts";
import { latestRun, listRuns, RunStore } from "../run/store.ts";

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

/** Exit codes: 0 finished or a harness step printed, 1 failed, 2 bad usage, 3 waiting for answers, 4 blocked by the safety screen. */
export const EXIT = { ok: 0, failed: 1, usage: 2, waiting: 3, blocked: 4 } as const;

// Everything this tool prints goes through redact(), so a key that reached an
// error message, a config value or a model answer is never shown in full.
export function err(line = ""): void {
  process.stderr.write(redact(line) + "\n");
}

const warned = new Set<string>();

/** A warning on standard error, once per process: the reviewers are loaded more than once in a command. */
export function warnOnce(message: string): void {
  if (warned.has(message)) return;
  warned.add(message);
  err(`warning: ${message}`);
}

export function out(text: string): void {
  const safe = redact(text);
  process.stdout.write(safe.endsWith("\n") ? safe : safe + "\n");
}

export function printJson(value: unknown): void {
  out(redactedJson(value));
}

/**
 * Quotes a path or argument for the commands this tool prints. Plain values
 * stay bare; elsewhere POSIX single quotes.
 *
 * On Windows the command may be pasted into PowerShell, Git Bash or cmd.exe,
 * which agree on little, so: backslashes become forward slashes (Node reads
 * both, and a bare backslash is an escape in Git Bash); a value with spaces
 * gets double quotes, which all three read; a value holding $, a backtick or a
 * double quote gets single quotes, literal in PowerShell and Git Bash, because
 * inside double quotes those two would expand it. cmd.exe does not read single
 * quotes and expands %NAME% everywhere, so such paths need another shell.
 * Not tested on Windows.
 */
export function shellQuote(s: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") {
    const v = s.replace(/\\/g, "/");
    if (/^[A-Za-z0-9_\-./:=@,+]+$/.test(v)) return v;
    if (!/[$`"]/.test(v)) return `"${v}"`;
    return `'${v.replace(/'/g, "''")}'`;
  }
  if (/^[A-Za-z0-9_\-./:=@,+]+$/.test(s)) return s;
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** How to call this CLI again, for the commands printed in harness steps. */
export function selfCommand(): string {
  const script = process.argv[1] ? path.resolve(process.argv[1]) : "agent-review-board";
  shield(script);
  if (/\.(mjs|js|cjs)$/.test(script)) return `node ${shellQuote(script)}`;
  return "agent-review-board";
}

export function csv(values: string[] | undefined): string[] {
  return (values ?? [])
    .flatMap((v) => v.split(","))
    .map((s) => s.trim())
    .filter(Boolean);
}

function readStdin(): string {
  try {
    return fs.readFileSync(0, "utf8");
  } catch (e) {
    throw new UsageError(`Could not read the idea from standard input: ${(e as Error).message}`);
  }
}

/** The idea comes from the words after the command, --file, or standard input ("-" or --file -). */
export function readIdea(positionals: string[], file: string | undefined, required = true): string {
  let text = "";
  if (file) {
    if (positionals.length) throw new UsageError("Give the idea as text or with --file, not both.");
    text = file === "-" ? readStdin() : readFile(file);
  } else if (positionals.length === 1 && positionals[0] === "-") {
    text = readStdin();
  } else {
    text = positionals.join(" ");
  }
  text = text.trim();
  if (!text && required) throw new UsageError('No idea given. Pass it in quotes, with --file idea.md, or on standard input with "-".');
  if (text.length > MAX_PROMPT_CHARS) throw new UsageError(`The idea is ${text.length.toLocaleString()} characters; the limit is ${MAX_PROMPT_CHARS.toLocaleString()}.`);
  return text;
}

export function readFile(file: string): string {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (e) {
    throw new UsageError(`Could not read ${file}: ${(e as Error).message}`);
  }
}

/**
 * A run is named by its folder, its id inside the runs folder, or "last".
 * `runsDir` is only called when the runs folder is needed: a run named by its
 * folder never depends on the default folder (which is refused when it sits
 * behind a link), so the commands this tool prints work wherever the run is.
 */
export function resolveRun(ref: string | undefined, runsDir: () => string): RunStore {
  if (!ref) throw new UsageError("Name the run: its folder, its id, or last.");
  if (ref === "last" || ref === "latest") {
    const dir = runsDir();
    const latest = latestRun(dir);
    if (!latest) {
      const all = listRuns(dir).length;
      throw new UsageError(all ? `None of the ${all} run(s) in ${dir} can be "last": each is dated in the future or later than its own files (a copied or cloned run folder, or a folder whose clock is behind). Name the run by its id (runs list).` : `No runs in ${dir}`);
    }
    return new RunStore(path.join(dir, latest.id));
  }
  const direct = path.resolve(ref);
  if (fs.existsSync(path.join(direct, "run.json"))) return new RunStore(direct);
  const dir = runsDir();
  const inRuns = path.join(dir, ref);
  if (!ref.includes("/") && !ref.includes("\\") && fs.existsSync(path.join(inRuns, "run.json"))) return new RunStore(inRuns);
  const matches = listRuns(dir).filter((m) => m.id.startsWith(ref));
  if (matches.length === 1 && matches[0]) return new RunStore(path.join(dir, matches[0].id));
  if (matches.length > 1) throw new UsageError(`"${ref}" matches ${matches.length} runs; give more of the id.`);
  throw new UsageError(`No run found at ${direct} or in ${dir}`);
}

export function n(x: number): string {
  return x.toLocaleString("en-US");
}

export function usd(x: number | null): string {
  if (x === null) return "unknown";
  return x < 0.01 ? `$${x.toFixed(4)}` : `$${x.toFixed(2)}`;
}
