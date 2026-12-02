// ─── Board selection ────────────────────────────────────────────────────────
// Deterministic and free: no model call. Pure functions, no runtime APIs.
//
// Algorithm (v2):
// 1. Reviewers with default_on are pinned: always on the board, confidence 1.
//    Security can never be excluded.
// 2. Every other built-in reviewer scores 2 per strong trigger and 1 per weak
//    trigger found in the request as a whole word or phrase (so "ui" does not
//    match "build"; singular and plural count once). Custom agents score 1
//    per expertise tag found, capped at 2: anyone signed in can add one to
//    the shared pool, so a custom agent only takes a seat that no eligible
//    built-in wants. A score of 2 or more makes a reviewer eligible.
// 3. Eligible reviewers fill the remaining seats by score (ties: more strong
//    hits, then built-ins in registry order, then custom agents). The board
//    holds 6 for an idea and 7 when the request contains code (a fence, a
//    diff or file paths), because code review needs more specialist lenses.
//
// Version 1 matched substrings, gave Security and Backend a bonus for long
// input and then dropped anyone under 67% of the top score, so boards came out
// as two to four reviewers picked mostly by accident.

import { REVIEWERS, type ReviewerDef } from "./reviewers.ts";

export const SELECTION_VERSION = "2.0";
export const BOARD_CAP_IDEA = 6;
export const BOARD_CAP_CODE = 7;
/** Most reviewers one review may run, whatever the caller asks for. */
export const MAX_REVIEWERS = 7;
export const TRIGGER_THRESHOLD = 2;
/** Built-in reviewers that cannot be excluded. */
export const NEVER_EXCLUDED: ReadonlySet<string> = new Set(["security"]);

/** Limits on custom agents, which come from the request (the shared pool). */
export const MAX_CUSTOM_AGENTS = 50;
export const MAX_CUSTOM_TAGS = 8;
export const MAX_CUSTOM_TAG_CHARS = 40;
/** Highest score a custom agent can reach: enough to be eligible, never enough to outrank a built-in. */
export const CUSTOM_SCORE_CAP = TRIGGER_THRESHOLD;
/** Tags too generic to say anything about a request (compared with their plurals). */
const GENERIC_TAG_WORDS: readonly string[] = [
  "the", "and", "for", "with", "from", "this", "that", "these", "those", "you", "your", "our", "they", "them",
  "are", "was", "can", "will", "would", "should", "could", "have", "has", "not", "but", "all", "any", "some",
  "more", "most", "very", "just", "also", "like", "want", "need", "get", "make", "build", "use", "using",
  "work", "way", "one", "two", "who", "what", "when", "where", "how", "why", "people", "person", "someone",
  "app", "user", "data", "online", "web", "site", "new", "good", "easy", "simple", "tool", "system",
  "thing", "stuff", "help", "general", "review", "reviewer", "idea", "project", "product", "feature",
];

export interface CustomAgentInput {
  id: string;
  name: string;
  tags: readonly string[];
}

export interface BoardMember {
  id: string;
  name: string;
  tags: string[];
  /** 0 to 1. Pinned reviewers are 1; triggered ones grow with their score. */
  confidence: number;
  reason: string;
  pinned: boolean;
  custom: boolean;
  score: number;
}

export interface BoardSelection {
  members: BoardMember[];
  code_mode: boolean;
  cap: number;
  /** Eligible reviewers that did not get a seat, best first. */
  passed_over: Array<{ id: string; score: number; matched: string[] }>;
  version: string;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}

// Compiled matchers, reused across calls. Custom tags come from requests, so
// the cache is cleared when it grows past a bound instead of growing forever.
const termCache = new Map<string, TermMatcher>();
const TERM_CACHE_MAX = 2_000;

// Where a term may start and end. What continues a word depends on the
// script of the term's own first or last character:
// - Latin, Greek or Cyrillic (every built-in trigger): a letter of those
//   scripts (with any accents on it) or a digit continues it. So "rag" is not
//   found inside "ragù", while a term written straight against another script
//   still matches ("用LLM做", "GDPR을", "LLMका"). A mark counts only on such a
//   letter: an emoji's variation selector or a keycap before the term
//   ("🛡️GDPR") and a zero-width non-joiner after it (Persian "LLM‌ها") do not.
// - another script that puts spaces between words (Arabic, Hebrew, Hindi, ...):
//   any letter, mark or digit of a spaced script continues it, so a tag is
//   not found inside a longer word.
// - a script written without spaces (Chinese, Japanese, Thai, ...) or Korean,
//   whose particles attach to the word: nothing continues it.
const UNSPACED_SCRIPTS = ["Han", "Hiragana", "Katakana", "Hangul", "Thai", "Lao", "Khmer", "Myanmar", "Tibetan"]
  .map((name) => String.raw`\p{Script_Extensions=${name}}`).join("");
const UNSPACED_CHAR = new RegExp(`[${UNSPACED_SCRIPTS}]`, "u");
const WESTERN = String.raw`[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}]`;
const WESTERN_LETTER = new RegExp(WESTERN, "u");
const WESTERN_EDGE = {
  before: String.raw`(?<!${WESTERN}\p{M}*)(?<!\p{N})`,
  after: String.raw`(?!${WESTERN}|\p{N}|\p{M})`,
};
const SPACED_WORD_CHAR = String.raw`(?![${UNSPACED_SCRIPTS}])[\p{L}\p{M}\p{N}]`;
const SPACED_EDGE = { before: `(?<!${SPACED_WORD_CHAR})`, after: `(?!${SPACED_WORD_CHAR})` };
const NO_EDGE = { before: "", after: "" };

/** The patterns that keep a match from starting or ending inside a longer word, for `edge`, the term's first or last character. */
function wordEdge(edge: string | undefined): { before: string; after: string } {
  if (edge === undefined) return WESTERN_EDGE;
  if (UNSPACED_CHAR.test(edge)) return NO_EDGE;
  if (/[\p{L}\p{M}]/u.test(edge) && !WESTERN_LETTER.test(edge)) return SPACED_EDGE;
  return WESTERN_EDGE;
}

/** True for a term written in capitals ("CI", "EU"): it matches only in capitals. */
function capitalsOnly(term: string): boolean {
  return /\p{Lu}/u.test(term) && term === term.toUpperCase();
}

/**
 * A whole-word matcher. Hyphens and spaces in a term match either. Matching
 * ignores case, except for a term written in capitals: "ci" and "eu" are
 * everyday words in Italian, French and Portuguese, the acronyms are not.
 * The term is compared in NFC, the form selectBoard() puts the text in.
 *
 * Two patterns per term. `body` finds the places where the term's own
 * characters stand; `whole` is the term with its word edges, anchored (sticky)
 * so it is tried only at those places. One pattern that starts with the edge
 * check has to look back over every run of accents from every position when
 * the engine does not skip ahead to the term's first letter, and whether it
 * skips is the engine's choice: with enough terms loaded, Node 22 stopped
 * doing it and 100,000 accents took minutes (found when the roster passed
 * twenty reviewers).
 */
interface TermMatcher {
  body: RegExp;
  whole: RegExp;
}

function termMatcher(term: string): TermMatcher {
  let m = termCache.get(term);
  if (!m) {
    const plain = term.normalize("NFC").trim();
    const chars = Array.from(plain);
    const { before } = wordEdge(chars[0]);
    const { after } = wordEdge(chars[chars.length - 1]);
    const body = escapeRegExp(plain).replace(/[-\s]+/g, "[-\\s]+");
    const flags = capitalsOnly(plain) ? "u" : "iu";
    m = { body: new RegExp(body, `g${flags}`), whole: new RegExp(`${before}${body}${after}`, `y${flags}`) };
    if (termCache.size >= TERM_CACHE_MAX) termCache.clear();
    termCache.set(term, m);
  }
  return m;
}

/** True when `term` stands in `text` as a whole word. Both are in NFC. */
function hasTerm(term: string, text: string): boolean {
  const { body, whole } = termMatcher(term);
  if (plainTerm(term) === "") return false;
  body.lastIndex = 0;
  for (let found = body.exec(text); found; found = body.exec(text)) {
    whole.lastIndex = found.index;
    if (whole.test(text)) return true;
    // Every place the term's characters start is tried, also one inside the last find.
    body.lastIndex = found.index + (text.codePointAt(found.index)! > 0xffff ? 2 : 1);
  }
  return false;
}

function plainTerm(term: string): string {
  return term.normalize("NFC").trim();
}

/**
 * The forms under which a term counts as the same word: itself (lower case,
 * hyphens as spaces), what it may be in the singular, and each of those
 * written as one word ("sign up" and "signup", "soc 2" and "soc2"). Two terms
 * are the same word when they share a form. One guessed singular per term
 * does not work: "releases" and "indexes" drop different endings.
 */
function termForms(term: string): string[] {
  const t = term.normalize("NFC").toLowerCase().trim().replace(/[-\s]+/g, " ");
  const forms = [t];
  if (t.length > 3 && t.endsWith("s") && !t.endsWith("ss")) forms.push(t.slice(0, -1));   // users -> user, releases -> release
  if (t.length > 4 && /(?:s|x|z|ch|sh)es$/.test(t)) forms.push(t.slice(0, -2));           // indexes -> index, buses -> bus
  if (t.length > 4 && t.endsWith("ies")) forms.push(t.slice(0, -3) + "y");                // queries -> query
  return t.includes(" ") ? [...forms, ...forms.map((f) => f.replace(/ /g, ""))] : forms;
}

function sharesForm(forms: readonly string[], known: ReadonlySet<string>): boolean {
  return forms.some((f) => known.has(f));
}

const GENERIC_TAGS: ReadonlySet<string> = new Set(GENERIC_TAG_WORDS.flatMap(termForms));

/** True when `inner` is a whole-word part of `outer` ("not break" in "must not break"), not the same word. */
function isPartOf(inner: string, outer: string): boolean {
  const a = termForms(inner);
  const b = termForms(outer);
  if (a.some((f) => b.includes(f))) return false;
  return a.some((x) => b.some((y) => hasTerm(x, y)));
}

/**
 * The terms found in `text` as whole words. Singular and plural count once,
 * and a term that is part of a longer matched term (or of one in `also`)
 * does not count again.
 */
export function matchTerms(text: string, terms: readonly string[], also: readonly string[] = []): string[] {
  return findTerms(oneForm(text), terms, also);
}

/**
 * One Unicode form for the text, as for the terms: an accented letter typed
 * as one character and the same letter as letter plus accent are the same
 * word. Anything that is not a string reads as no text.
 */
function oneForm(text: unknown): string {
  return typeof text === "string" ? text.normalize("NFC") : "";
}

/** matchTerms() on text that is already in NFC. */
function findTerms(text: string, terms: readonly string[], also: readonly string[] = []): string[] {
  const seen = new Set<string>();
  const found: string[] = [];
  for (const term of terms) {
    const forms = termForms(term);
    if (sharesForm(forms, seen) || !hasTerm(term, text)) continue;
    for (const f of forms) seen.add(f);
    found.push(term);
  }
  return found.filter((t) => !found.some((o) => isPartOf(t, o)) && !also.some((o) => isPartOf(t, o)));
}

const CODE_SIGNALS: readonly RegExp[] = [
  /```/,
  /^diff --git /m,
  /^@@ -\d+(?:,\d+)? \+\d+/m,
  /^(?:\+\+\+|---) [ab]\//m,
];

const SOURCE_EXTENSIONS: ReadonlySet<string> = new Set([
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "go", "rb", "java", "kt", "kts", "swift", "rs", "php", "cs", "sql", "vue", "svelte",
  "css", "scss", "sass", "less", "html", "dart", "c", "cc", "cpp", "h", "hpp", "sh", "scala", "ex", "exs", "lua", "sol",
]);
// Folder names that mark a path as source code wherever they sit in it.
const SOURCE_DIRS: ReadonlySet<string> = new Set([
  "src", "app", "lib", "pages", "components", "server", "api", "test", "tests", "scripts", "packages", "supabase",
  "utils", "hooks", "routes", "models", "controllers", "services", "cmd", "internal", "pkg", "styles", "config", "public",
  "helpers", "handlers", "middleware", "plugins", "migrations", "views", "templates", "functions", "modules", "store",
  "core", "shared", "db", "bin", "js", "backend", "frontend", "client",
]);
// Libraries people name with a ".js" suffix in prose ("a React app/Next.js front").
const JS_LIBRARIES: ReadonlySet<string> = new Set([
  "next", "node", "nuxt", "vue", "react", "express", "nest", "three", "d3", "chart", "ember", "backbone",
  "alpine", "solid", "svelte", "angular", "koa", "vite", "leaflet", "mapbox", "p5", "anime", "moment",
]);

// Web addresses are taken out before paths are looked for. One with a scheme
// (the scheme's length is bounded so the search stays linear on long runs of
// letters), and one without: "localhost", an IP address, "www." or a name
// that ends in a usual top-level domain, then an optional port, a slash and
// the rest up to the next space ("example.com:8080/app/index.html",
// "example.com/search?q=src/main.py"). The list of endings is short on
// purpose: "MyApp.Api/Controllers/UsersController.cs" is a folder, not a host.
// A file:// address is a path on disk, so only its scheme is dropped.
const FILE_SCHEME_RE = /\bfile:\/\/(?:localhost(?=\/))?/gi;
const URL_RE = /[a-z][a-z0-9+.-]{0,20}:\/\/\S*/gi;
const HOST_ENDINGS = "com|org|net|io|dev|app|co|ai|edu|gov|uk|de|fr|nl|eu|ca|au|jp|cn|br|es|ru|ch|se|info|biz|xyz|tech|cloud|site|online|test|local|example";
const BARE_URL_RE = new RegExp(
  String.raw`(?<![\w.@~/-])(?:localhost|\d{1,3}(?:\.\d{1,3}){3}|www\.[\w-]+(?:\.[\w-]+)*|(?:[\w-]+\.)+(?:${HOST_ENDINGS}))(?::\d+)?\/\S*`,
  "gi",
);
// A run of path characters. Framework route files put a bracket, a group, a
// plus or a dollar sign at the start of a segment ("pages/posts/[slug].tsx",
// "app/(marketing)/page.tsx", "routes/+page.svelte", "posts.$id.tsx"), so
// those are part of the run there and nowhere else: in "[text](src/a.ts)" and
// "require(lib/db.ts)" the brackets are not part of the path.
const PATH_CHARS = String.raw`[\w.@~/-]`;
const PATH_TOKEN_RE = new RegExp(
  String.raw`${PATH_CHARS}+(?:(?:(?<=\/)(?:\[{1,2}[\w.-]+\]{1,2}|\([\w.-]+\)|\+)|(?<=[./])\$)${PATH_CHARS}*)*`,
  "g",
);
// What may stand right before a path that starts with /, ./, ../, ~/ or @/:
// a space, a quote, an opening bracket or a separator. After anything else
// ("React (frontend)/Node.js", "C#/Node.js", "前端/Vue.js") the slash joins
// two names and starts nothing.
const BEFORE_PATH_RE = /[\s"'`<>=:,;|*\p{Ps}\p{Pi}\uFF1A\uFF0C\uFF1B]/u;
const PATH_LEAD_RE = /^(?:\.\.?\/|[~@]\/|\/)/;
const QUOTE_RE = /["'`*]/;
const WORD_END_RE = /[\p{L}\p{N}\p{M})\]}]/u;

/** True when a path may start at `at`: see BEFORE_PATH_RE. A quote or an asterisk that closes a word ('"frontend"/Next.js') opens nothing. */
function opensPath(text: string, at: number): boolean {
  if (at === 0) return true;
  if (!BEFORE_PATH_RE.test(text[at - 1])) return false;
  let i = at - 1;
  while (i >= 0 && QUOTE_RE.test(text[i])) i--;
  return i === at - 1 || i < 0 || !WORD_END_RE.test(text[i]);
}

/**
 * True when one run of path characters names a source file in a folder.
 * `opensHere` says whether a path may start where the run starts.
 */
function isFilePath(token: string, opensHere: boolean): boolean {
  let end = token.length;
  while (end > 0 && (token[end - 1] === "." || token[end - 1] === "-")) end--;   // "see lib/db.ts."
  const t = token.slice(0, end);
  const lead = PATH_LEAD_RE.exec(t)?.[0] ?? "";
  const rest = t.slice(lead.length);
  const slash = rest.lastIndexOf("/");
  const file = rest.slice(slash + 1);
  const dot = file.lastIndexOf(".");
  if (dot <= 0) return false;
  const ext = file.slice(dot + 1).toLowerCase();
  if (!SOURCE_EXTENSIONS.has(ext)) return false;
  // "@" and "~" only start a path; inside one it is an address or a handle.
  if (rest.includes("@") || rest.includes("~") || rest.includes("//") || rest.startsWith("/")) return false;
  if (lead && opensHere) return true;
  if (slash < 0) return false;
  const dirs = rest.slice(0, slash).split("/");
  if (!dirs.some((d) => SOURCE_DIRS.has(d.toLowerCase()))) return false;
  // A library named in prose ("app/Next.js", "REST API/Node.js",
  // "Frontend/Backend/Node.js") is a file only deeper in a tree, under a
  // source folder written the way folders are: "src/lib/react.js".
  if (ext === "js" && JS_LIBRARIES.has(file.slice(0, dot).toLowerCase())) {
    return dirs.length >= 2 && dirs.some((d) => SOURCE_DIRS.has(d));
  }
  return true;
}

/**
 * True when the text names a source file by its path: one that starts with
 * ./, ../, ~/, @/ or /, or that has a usual source folder in it ("lib/db.ts",
 * "MyProject/src/App.tsx"). A stack written with slashes ("React/Next.js",
 * "Python/discord.py") and a web address are not paths.
 */
function hasFilePath(text: string): boolean {
  const cleaned = text.replace(FILE_SCHEME_RE, " ").replace(URL_RE, " ").replace(BARE_URL_RE, " ");
  for (const m of cleaned.matchAll(PATH_TOKEN_RE)) {
    if (!m[0].includes("/")) continue;
    if (isFilePath(m[0], opensPath(cleaned, m.index ?? 0))) return true;
  }
  return false;
}

/** True when the request contains code: a fence, a diff or file paths with directories. */
export function looksLikeCode(text: string): boolean {
  if (typeof text !== "string") return false;
  return CODE_SIGNALS.some((re) => re.test(text)) || hasFilePath(text);
}

function confidenceFor(score: number): number {
  return Math.min(0.95, Math.round((0.5 + 0.1 * score) * 100) / 100);
}

interface Candidate {
  id: string;
  name: string;
  tags: string[];
  custom: boolean;
  order: number;
  score: number;
  strongHits: number;
  matched: string[];
}

function scoreBuiltin(r: ReviewerDef, text: string, order: number): Candidate {
  const strong = findTerms(text, r.triggers.strong);
  // A weak term that is also strong (singular or plural), or part of a matched
  // strong phrase, does not count again.
  const strongForms = new Set(r.triggers.strong.flatMap(termForms));
  const weak = findTerms(text, r.triggers.weak.filter((t) => !sharesForm(termForms(t), strongForms)), strong);
  return {
    id: r.id,
    name: r.name,
    tags: [...r.tags],
    custom: false,
    order,
    score: 2 * strong.length + weak.length,
    strongHits: strong.length,
    matched: [...strong, ...weak],
  };
}

/** The tags of a custom agent that can count: specific words, at most MAX_CUSTOM_TAGS. */
function usableTags(tags: readonly unknown[]): string[] {
  return tags
    .filter((t): t is string => typeof t === "string")
    // Hyphens and spaces at either end say nothing, and a pattern that starts
    // with a run of them is slow on a long run of spaces. A tag in capitals
    // ("HIPAA") is meant as the word, not as capitals only.
    .map((t) => t.normalize("NFC").replace(/^[-\s]+|[-\s]+$/g, ""))
    .map((t) => (capitalsOnly(t) ? t.toLowerCase() : t))
    .filter((t) => t.length >= 3 && t.length <= MAX_CUSTOM_TAG_CHARS && /\p{L}/u.test(t) && !sharesForm(termForms(t), GENERIC_TAGS))
    .slice(0, MAX_CUSTOM_TAGS);
}

function scoreCustom(a: CustomAgentInput, text: string, order: number): Candidate {
  const tags = usableTags(a.tags);
  const matched = findTerms(text, tags);
  const score = Math.min(matched.length, CUSTOM_SCORE_CAP);
  return { id: a.id, name: a.name, tags, custom: true, order, score, strongHits: 0, matched };
}

/** A caller's seat cap: a whole number from 1 to MAX_REVIEWERS, or the default when it is anything else. */
function seatCap(asked: unknown, fallback: number): number {
  if (typeof asked !== "number" || !Number.isInteger(asked) || asked < 1) return fallback;
  return Math.min(asked, MAX_REVIEWERS);
}

/**
 * Built-in reviewers that found something in the text but less than a seat
 * takes (one weak word), so they are not candidates and not in `passed_over`.
 * Product lenses first, then the order of REVIEWERS. Reports only: nothing
 * here changes a board.
 */
export function closeReviewers(text: string, excluded: readonly string[] = []): Array<{ id: string; name: string }> {
  const form = oneForm(text);
  const out = new Set(excluded);
  return REVIEWERS
    .filter((r) => !r.default_on && !out.has(r.id))
    .map((r, i) => ({ r, c: scoreBuiltin(r, form, i) }))
    .filter(({ c }) => c.score > 0 && c.score < TRIGGER_THRESHOLD)
    .sort((a, b) => Number(b.r.group === "product") - Number(a.r.group === "product") || a.c.order - b.c.order)
    .map(({ r }) => ({ id: r.id, name: r.name }));
}

/**
 * Pick the review board for a request. `excluded` removes reviewers (except
 * Security); `custom_agents` adds shared-pool agents as candidates.
 */
export function selectBoard(input: {
  text: string;
  custom_agents?: readonly CustomAgentInput[];
  excluded?: readonly string[];
  /** Seats for an idea and for a request with code (a review tier's, see tiers.ts). Left out: 6 and 7. Never above MAX_REVIEWERS. */
  caps?: { idea: number; code: number };
}): BoardSelection {
  const text = oneForm(input.text);
  const excluded = new Set((input.excluded ?? []).filter((id) => !NEVER_EXCLUDED.has(id)));
  const codeMode = looksLikeCode(text);
  const cap = seatCap(codeMode ? input.caps?.code : input.caps?.idea, codeMode ? BOARD_CAP_CODE : BOARD_CAP_IDEA);

  const pinned: BoardMember[] = REVIEWERS
    .filter((r) => r.default_on && !excluded.has(r.id))
    .map((r) => ({
      id: r.id,
      name: r.name,
      tags: [...r.tags],
      confidence: 1,
      reason: "Always on",
      pinned: true,
      custom: false,
      score: 0,
    }));

  const builtinIds = new Set(REVIEWERS.map((r) => r.id));
  const candidates: Candidate[] = [
    ...REVIEWERS
      .filter((r) => !r.default_on && !excluded.has(r.id))
      .map((r, i) => scoreBuiltin(r, text, i)),
    ...(input.custom_agents ?? [])
      .slice(0, MAX_CUSTOM_AGENTS)
      .filter((a) => a && typeof a.id === "string" && typeof a.name === "string" && Array.isArray(a.tags))
      .filter((a) => !builtinIds.has(a.id) && !excluded.has(a.id))
      .filter((a, i, all) => all.findIndex((b) => b.id === a.id) === i)
      .map((a, i) => scoreCustom(a, text, REVIEWERS.length + i)),
  ]
    .filter((c) => c.score >= TRIGGER_THRESHOLD)
    .sort((a, b) => b.score - a.score || b.strongHits - a.strongHits || a.order - b.order);

  const seats = Math.max(0, cap - pinned.length);
  const chosen = candidates.slice(0, seats);
  const triggered: BoardMember[] = chosen.map((c) => ({
    id: c.id,
    name: c.name,
    tags: c.tags,
    confidence: confidenceFor(c.score),
    reason: `Triggered by: ${c.matched.slice(0, 4).join(", ")}`,
    pinned: false,
    custom: c.custom,
    score: c.score,
  }));

  return {
    members: [...pinned, ...triggered],
    code_mode: codeMode,
    cap,
    passed_over: candidates.slice(seats).map((c) => ({ id: c.id, score: c.score, matched: c.matched })),
    version: SELECTION_VERSION,
  };
}
