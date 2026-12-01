// Last line of defense: anything this tool prints or writes to a run folder
// goes through redact(), so a key that ends up in an error message, an idea
// file or a model answer is never echoed back in full.
//
// Two ways to get this wrong, and both have happened:
//   - masking what the tool itself builds (run ids, paths, reviewer ids):
//     "task-", "risk-" and "flask-" all contain "sk-", and a rewritten path
//     makes every printed command point at a folder that does not exist;
//   - deciding by the character before the key: in JSON text a key on its own
//     line follows the two characters backslash + n, so "not after a letter"
//     let every such key through.
// So the provider-specific shapes (which no word or path has) are masked
// wherever they stand, and only the generic "sk-" form is judged, by what the
// candidate is made of first and by where it stands second.
//
// The two pull against each other, and a rule strict enough to catch keys also
// matches some folder names ("task-<32 hex>" is what CI workspaces are called).
// So the paths this tool itself builds are not left to the patterns at all:
// shield() registers them, and redact() never rewrites a shielded path.

/** What a masked key ends with. newRunId() looks for it. */
export const REDACTION_MARK = "…[redacted]";

/** A stretch of 16 or more letters and digits, with no hyphen or underscore, that mixes both. Words, slugs, dates and UUIDs with hyphens never have one; random keys nearly always do. */
function hasTokenRun(body: string): boolean {
  for (const run of body.split(/[^A-Za-z0-9]+/)) {
    if (run.length >= 16 && /[0-9]/.test(run) && /[A-Za-z]/.test(run)) return true;
  }
  return false;
}

/** A digit or a capital letter anywhere. Ordinary hyphenated prose ("sk-learn-based-...") has neither; keys written in lower-case groups (a UUID, base32) have digits, and base64 keys have capitals. */
function looksRandom(body: string): boolean {
  return /[0-9A-Z]/.test(body);
}

/**
 * True when the text before `at` does not continue a word into the candidate:
 * the start, punctuation, a space, a hyphen or underscore, or an escape that
 * only looks like a letter (JSON's \n \t \r \b \f and \uXXXX, a percent
 * escape, a terminal colour code).
 */
function startsClean(text: string, at: number): boolean {
  if (at === 0) return true;
  if (!/[A-Za-z0-9]/.test(text.charAt(at - 1))) return true;
  const before = text.slice(Math.max(0, at - 12), at);
  // eslint-disable-next-line no-control-regex
  return /\\[nrtbf]$/.test(before) || /\\u[0-9a-fA-F]{4}$/.test(before) || /%[0-9A-Fa-f]{2}$/.test(before) || /\x1b\[[0-9;]*[A-Za-z]$/.test(before);
}

/** How much of a run is looked at to judge one candidate. No key is longer, and it keeps the work linear on a long run of key characters. */
const JUDGE_CHARS = 300;

const SK_PREFIXES = ["sk-ant-", "sk-proj-", "sk-svcacct-", "sk-admin-", "sk-or-v1-"];

/** Whether a candidate "sk-..." (at least 20 characters after the "sk-") is a key. */
function isSkKey(candidate: string, clean: boolean): boolean {
  const body = candidate.slice(3);
  // Inside a word ("task-...", "flask-...") only the makeup of the candidate can make it a key.
  if (hasTokenRun(body)) return true;
  if (!clean) return false;
  return looksRandom(body) || (candidate.startsWith("sk-ant-") && candidate.length >= 40);
}

/** Masks the generic "sk-" form. One run of key characters can hold more than one "sk-", so each start is judged. */
function redactSk(text: string): string {
  return text.replace(/sk-[A-Za-z0-9_-]{20,}/g, (run: string, offset: number) => {
    let from = 0;
    while (run.length - from >= 23) {
      const candidate = run.slice(from, from + JUDGE_CHARS);
      if (isSkKey(candidate, startsClean(text, offset + from))) {
        const prefix = SK_PREFIXES.find((p) => candidate.startsWith(p)) ?? "sk-";
        return run.slice(0, from) + prefix + REDACTION_MARK;
      }
      const next = run.indexOf("sk-", from + 3);
      if (next < 0) break;
      from = next;
    }
    return run;
  });
}

/** Shapes no word, slug or path has: masked wherever they stand. `keep` is how much of the prefix stays readable. */
const FIXED_SHAPES: Array<{ re: RegExp; keep: number }> = [
  // Anthropic: API keys, admin keys, session and OAuth tokens.
  { re: /sk-ant-(?:api|admin|sid|oat|ort)\d{2}-[A-Za-z0-9_-]{8,}/g, keep: 7 },
  // Google API keys.
  { re: /AIza[0-9A-Za-z_-]{30,}/g, keep: 4 },
  // GitHub tokens.
  { re: /gh[pousr]_[A-Za-z0-9]{30,}/g, keep: 4 },
  { re: /github_pat_[A-Za-z0-9_]{30,}/g, keep: 11 },
];

function mask(text: string): string {
  let out = text;
  for (const { re, keep } of FIXED_SHAPES) out = out.replace(re, (m) => m.slice(0, keep) + REDACTION_MARK);
  return redactSk(out);
}

// Paths this tool builds and prints (the folder it runs in, a run folder, its own script). Only the
// ones the patterns would rewrite are kept, so the list is empty on nearly every machine.
const shielded: string[] = [];
let shieldedRe: RegExp | null = null;

/**
 * Registers a path the tool itself builds, so that redact() leaves it as it is
 * wherever it appears, also in the two other spellings the tool prints it in
 * (inside single quotes in a command, and inside a JSON string). Without this,
 * a project in a folder such as "task-<32 hex>" gets every printed command
 * pointed at a folder that does not exist. Only for paths the person's own
 * machine supplies (the working folder, --runs-dir, the script's location,
 * file names in a reviewers folder), never for text from an idea, a model or
 * a run folder's files.
 */
export function shield(pathText: string): void {
  if (pathText.length < 8 || mask(pathText) === pathText) return;
  const spellings = [pathText, pathText.replace(/'/g, "'\\''"), JSON.stringify(pathText).slice(1, -1), pathText.replace(/\\/g, "/")];
  let added = false;
  for (const s of spellings) {
    if (shielded.includes(s)) continue;
    shielded.push(s);
    added = true;
  }
  if (!added) return;
  shielded.sort((x, y) => y.length - x.length);
  shieldedRe = new RegExp(`(${shielded.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "g");
}

export function redact(text: string): string {
  if (!shieldedRe) return mask(text);
  // Split on the shielded paths and mask only what lies between them: no marker is put into the text, so nothing in the text can switch this off.
  return text
    .split(shieldedRe)
    .map((piece, i) => (i % 2 === 1 ? piece : mask(piece)))
    .join("");
}

/** True when redact() would leave the text exactly as it is. */
export function isRedactionSafe(text: string): boolean {
  return redact(text) === text;
}

/**
 * JSON text for a value, with every string in it masked before it is
 * serialized. Masking the finished JSON text alone is not enough: there a key
 * that follows a line break sits behind an escape. The result still passes
 * through redact() wherever it is written or printed.
 */
export function redactedJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => (typeof v === "string" ? redact(v) : v), 2);
}

/** Shows which key is in use without revealing it: "sk-ant-…a1b2". */
export function maskKey(key: string): string {
  const trimmed = key.trim();
  if (trimmed.length < 12) return "…[hidden]";
  return `${trimmed.slice(0, 7)}…${trimmed.slice(-4)}`;
}
