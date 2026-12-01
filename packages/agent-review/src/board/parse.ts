// ─── Reading model replies ──────────────────────────────────────────────────
// Pure functions, no runtime APIs. A runner passes the reply's joined text
// blocks and its stop reason; these never see a provider response object.
//
// Flags added to the parsed object (reserved, never produced by a model; the
// coding-prompt synthesis reads them, so do not strip them):
//   _refused   the model declined (stop reason "refusal")
//   _truncated the reply hit the output cap, or only part of it was recovered
//   _repaired  the JSON was malformed and had to be closed by hand, or the
//              reply held a second, different object with some of the same
//              keys, so which of the two is the answer is a guess
// A model that writes one of these keys itself has it dropped.

function attempt(t: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(t);
    return v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

// How many later "{" are tried when looking for a second object: enough for
// any real reply, and a bound on the work for text that is full of braces.
const SECOND_OBJECT_TRIES = 40;

function has(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
  const x = a as Record<string, unknown>, y = b as Record<string, unknown>;
  const keys = Object.keys(x);
  return keys.length === Object.keys(y).length && keys.every((k) => has(y, k) && sameValue(x[k], y[k]));
}

/** True when two parsed JSON values hold the same thing, whatever the order of their keys. */
function sameJson(a: unknown, b: unknown): boolean {
  try {
    return sameValue(a, b);
  } catch {
    return false; // nested too deep to compare: not known to be the same
  }
}

/**
 * True when a second answer follows in `s` at or after `from`: another JSON
 * object that shares a key with `first` and says something else. The same
 * answer written twice is not a second answer, and neither is an unrelated
 * object quoted in a note ({"timeout": 30}).
 */
function hasAnotherObject(s: string, from: number, first: Record<string, unknown>): boolean {
  const firstKeys = Object.keys(first);
  let at = s.indexOf("{", from);
  for (let tries = 0; at >= 0 && tries < SECOND_OBJECT_TRIES; tries++) {
    const end = balancedEnd(s, at);
    const other = end > at ? attempt(s.slice(at, end + 1)) : null;
    if (other) {
      const related = firstKeys.length === 0 ? Object.keys(other).length > 0 : firstKeys.some((k) => has(other, k));
      if (related && !sameJson(other, first)) return true;
      at = s.indexOf("{", end + 1); // a whole object: what is nested in it is part of it
    } else {
      at = s.indexOf("{", at + 1);
    }
  }
  return false;
}

/**
 * The JSON object in the text, and whether a second answer follows it. With
 * two (an example before the answer, or a quoted one after it) the first is
 * returned, but nothing says it is the answer. Code fences around the object
 * need no stripping: only the text from the first "{" to its closing "}" is
 * parsed, so a fence marker inside a string value is left alone.
 */
function readObject(text: string): { value: Record<string, unknown> | null; ambiguous: boolean } {
  const cleaned = text.trim();
  const whole = attempt(cleaned);
  if (whole) return { value: whole, ambiguous: false };
  const start = cleaned.indexOf("{");
  if (start < 0) return { value: null, ambiguous: false };
  // The object that opens at the first brace, read with strings tracked, so a
  // note after it that happens to contain "}" does not spoil the parse.
  const end = balancedEnd(cleaned, start);
  const first = end > start ? attempt(cleaned.slice(start, end + 1)) : null;
  if (first) return { value: first, ambiguous: hasAnotherObject(cleaned, end + 1, first) };
  const last = cleaned.lastIndexOf("}");
  return { value: last > start ? attempt(cleaned.slice(start, last + 1)) : null, ambiguous: false };
}

/** A JSON object from the text, also when the model wrapped it in prose or a code fence. */
export function parseObject(text: string): Record<string, unknown> | null {
  return readObject(text).value;
}

/** Index of the bracket that closes the one at `start`, or -1 when it never closes. */
function balancedEnd(s: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === "{" || ch === "[") depth++;
    else if (ch === "}" || ch === "]") {
      depth--;
      if (depth === 0) return i;
      if (depth < 0) return -1;
    }
  }
  return -1;
}

/** Appended to a string that was cut in the middle, so a half sentence is not read as a whole one. */
export const CUT_MARKER = " [cut off]";

/**
 * Close `prefix` as JSON: finish an open string and close open arrays and
 * objects in the right order. Null when its brackets do not nest.
 */
function closeJson(prefix: string): string | null {
  const closers: string[] = [];
  let inString = false;
  let escaped = false;
  let stringStart = -1;
  for (let i = 0; i < prefix.length; i++) {
    const ch = prefix[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
      stringStart = i;
    } else if (ch === "{") closers.push("}");
    else if (ch === "[") closers.push("]");
    else if (ch === "}" || ch === "]") {
      if (closers.pop() !== ch) return null;
    }
  }
  let t = prefix;
  if (inString) {
    const body = escaped ? t.slice(stringStart + 1, -1) : t.slice(stringStart + 1);
    // A string cut before its first word holds nothing: drop it, so the
    // marker never stands alone as a value. Escaped whitespace ("\n\t")
    // counts as nothing too, so the test is on the text the string decodes to.
    let empty = body.trim() === "";
    if (!empty) {
      try {
        empty = String(JSON.parse(`"${body}"`)).trim() === "";
      } catch { /* a broken escape: the caller cuts back to the previous value */ }
    }
    t = empty ? t.slice(0, stringStart) : t.slice(0, stringStart + 1) + body + CUT_MARKER + '"';
  }
  // Drop trailing whitespace, commas and colons (a loop: a regex here is
  // quadratic on a long run of spaces inside the text).
  let end = t.length;
  while (end > 0 && (t[end - 1] === "," || t[end - 1] === ":" || t[end - 1].trim() === "")) end--;
  return t.slice(0, end) + closers.reverse().join("");
}

function endsInsideString(s: string): boolean {
  let inString = false;
  let escaped = false;
  for (const ch of s) {
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
  }
  return inString;
}

/** Where to cut `s` back to: just before its last comma, or just after its last opening bracket, outside strings. */
function lastBoundary(s: string): number {
  let inString = false;
  let escaped = false;
  let cut = -1;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === ",") cut = i;
    else if ((ch === "{" || ch === "[") && i + 1 < s.length) cut = i + 1;
  }
  return cut;
}

/**
 * Close a JSON object that was cut off mid-answer, keeping as much as parses:
 * a string cut in the middle is closed and marked with CUT_MARKER, then a
 * dangling key or partial value is dropped by cutting back to the previous
 * comma or bracket. Null when nothing can be saved. The caller decides
 * whether a partial object is usable: a partial review is; of a partial
 * verdict only what holds the work back is kept (settleVerdict in
 * reviewers.ts).
 */
export function repairJson(raw: string): Record<string, unknown> | null {
  let s = raw.trimEnd();
  // A number at the very end may be cut ("12" of "12.5"): drop it rather than
  // keep a changed value. A complete true or false is kept: nothing longer
  // starts with one, and "approved_to_proceed": false is often the last value.
  if (/[0-9.eE+-]$/.test(s) && !/[^A-Za-z0-9_](?:true|false)$/.test(s) && !endsInsideString(s)) {
    const cut = lastBoundary(s);
    if (cut <= 0) return null;
    s = s.slice(0, cut).trimEnd();
  }
  for (let attempt = 0; attempt < 40 && s.length > 0; attempt++) {
    const candidate = closeJson(s);
    if (candidate !== null) {
      try {
        const v = JSON.parse(candidate);
        if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
      } catch { /* cut back and try again */ }
    }
    const cut = lastBoundary(s);
    if (cut <= 0 || cut >= s.length) return null;
    s = s.slice(0, cut).trimEnd();
  }
  return null;
}

export interface ParseOptions {
  /** Object to return when nothing parses. Default: an empty object. */
  recover?: (raw: string) => Record<string, unknown>;
  /** Object to return when the model refused. Default: an empty object. */
  refused?: () => Record<string, unknown>;
}

const FLAG_KEYS = ["_refused", "_truncated", "_repaired", "_failed"] as const;

/** A copy without the reserved flag keys: only this module and the runner set them. */
function withoutFlags(obj: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...obj };
  for (const key of FLAG_KEYS) delete copy[key];
  return copy;
}

/**
 * Parse a model's JSON reply and flag how complete it is. Never throws.
 * `stopReason` is the provider's stop reason ("end_turn", "max_tokens",
 * "refusal", ...); pass "" when the runner has none.
 */
export function parseModelJson(
  text: string,
  stopReason: string,
  opts: ParseOptions = {},
): Record<string, unknown> {
  if (stopReason === "refusal") {
    return { ...(opts.refused ? opts.refused() : {}), _refused: true };
  }

  const read = readObject(text);
  let parsed: Record<string, unknown>;
  if (read.value) {
    parsed = withoutFlags(read.value);
    if (read.ambiguous) parsed._repaired = true;
  } else {
    const start = text.indexOf("{");
    const repaired = start >= 0 ? repairJson(text.slice(start)) : null;
    const kept = repaired ? withoutFlags(repaired) : {};
    // An empty object is nothing saved: let the caller's fallback read the text.
    parsed = Object.keys(kept).length > 0
      ? { ...kept, _repaired: true }
      : { ...(opts.recover ? opts.recover(text) : {}), _truncated: true };
  }
  // Hitting the cap means the answer is incomplete even if it parsed.
  if (stopReason === "max_tokens") parsed = { ...parsed, _truncated: true };
  return parsed;
}
