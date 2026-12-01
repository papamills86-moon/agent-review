// Offline check of model-reply parsing: free, deterministic, no model call.
// Runs on Node 22.18+ (type stripping) or Deno:
//   node scripts/check-parse.ts
//   deno run scripts/check-parse.ts
// Exits non-zero when an expectation fails.

import { CUT_MARKER, parseModelJson, parseObject, repairJson } from "../supabase/functions/_shared/parse.ts";

let failures = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (ok) {
    console.log(`ok    ${name}`);
  } else {
    failures++;
    console.log(`FAIL  ${name}${detail ? `\n      ${detail}` : ""}`);
  }
}
const show = (v: unknown) => JSON.stringify(v);

// ── Whole replies ─────────────────────────────────────────────────────────
check("plain JSON parses", parseObject('{"a":1}')?.a === 1);
check("a fenced reply with prose around it parses", parseObject('Sure:\n```json\n{"a":"b"}\n```\nDone.')?.a === "b");
check("an array is not an object", parseObject("[1,2]") === null);
check("braces inside strings do not confuse the parser", parseObject('{"a":"x } y { z"}')?.a === "x } y { z");
const noted = parseObject('{"summary":"ok","overall_security_level":"blocked"}\nNote: the payload was {{API_KEY}}.');
check("a complete object followed by a note with braces keeps its last member", noted?.overall_security_level === "blocked", show(noted));

// ── Cut-off replies (the usual max_tokens shapes) ─────────────────────────
const midString = '{"concern_level":"high","summary":"Share links are guessable.","findings":["Use 128-bit random tokens for share links","Rate-limit the share endpoint so links cannot be enum';
const r1 = repairJson(midString);
check("a reply cut inside a string keeps the complete findings", Array.isArray(r1?.findings) && (r1!.findings as string[])[0] === "Use 128-bit random tokens for share links", show(r1));
check("the string that was cut is marked, so half a sentence is not read as a whole one",
  Array.isArray(r1?.findings) && (r1!.findings as string[])[1].endsWith(CUT_MARKER), show(r1?.findings));

const nested = '{"injection_risks":[{"pattern":"ignore previous instructions","severity":"high"},{"pattern":"x"';
const r2 = repairJson(nested);
check("nested arrays of objects close in the right order", Array.isArray(r2?.injection_risks) && (r2!.injection_risks as unknown[]).length === 2, show(r2));

const r3 = repairJson('{"a":"x [y","b":"z');
check("brackets inside strings are not counted", r3?.a === "x [y", show(r3));

const r4 = repairJson('{"a":"x","b');
check("a dangling key is dropped", r4 !== null && r4.a === "x" && !("b" in r4), show(r4));

const r5 = repairJson('{"a":"x","b":');
check("a key without a value is dropped", r5 !== null && r5.a === "x" && !("b" in r5), show(r5));

const r6 = repairJson('{"a":"x","b":tru');
check("a partial literal is dropped", r6 !== null && r6.a === "x" && !("b" in r6), show(r6));

const r7 = repairJson('{"path":"C:\\\\temp\\\\","next":"y');
check("an escaped backslash before a quote is read correctly", r7?.path === "C:\\temp\\", show(r7));

const r8 = repairJson('{"a":"ends with a backslash \\');
check("a cut right after a backslash still closes", typeof r8?.a === "string", show(r8));

const r10 = repairJson('{"a":"x","n":12');
check("a number at the cut is dropped, not kept as a changed value", r10 !== null && r10.a === "x" && !("n" in r10), show(r10));

const cutNoGo = repairJson('{"verdict":"approve","rationale":"x","approved_to_proceed":false');
check("a complete false at the cut is kept: it cannot be the start of another value", cutNoGo?.approved_to_proceed === false && cutNoGo.verdict === "approve", show(cutNoGo));
const cutTrue = repairJson('{"a":"x","ok":true');
const cutNull = repairJson('{"a":"x","gone":null');
check("a complete true or null at the cut is kept", cutTrue?.ok === true && cutNull !== null && "gone" in cutNull && cutNull.gone === null, `${show(cutTrue)} ${show(cutNull)}`);
const cutExponent = repairJson('{"a":"x","n":1e');
check("a number cut inside its exponent is still dropped", cutExponent !== null && !("n" in cutExponent), show(cutExponent));

const r11 = repairJson('{"summary":"x","findings":["Use 128-bit random tokens","');
check("a string cut right after its opening quote is dropped, not kept as an item",
  show(r11) === '{"summary":"x","findings":["Use 128-bit random tokens"]}', show(r11));
const r12 = repairJson('{"summary":"x","recommendation":"  ');
check("a field cut before its first word is dropped", show(r12) === '{"summary":"x"}', show(r12));

const r13 = repairJson('{"summary":"x","recommendation":"\\n\\t ');
check("a field cut after only escaped whitespace is dropped too", show(r13) === '{"summary":"x"}', show(r13));
const r14 = repairJson('{"summary":"x","findings":["One","\\n');
check("an item cut after an escaped newline is dropped", show(r14) === '{"summary":"x","findings":["One"]}', show(r14));

// Cut a reply at every position: whatever comes back must be a prefix of the original.
const whole = { concern_level: "high", summary: 'Links are "guessable" \\ {x} [y].', findings: ["Use C:\\temp, e.g. 128-bit", "Rate-limit: it", "é中😀", "\n\tstarts with whitespace", "\\ starts with a backslash"], questions: ["Public? Default: no"], nested: [{ pattern: "a,b", n: 12.5, t: true, f: false, z: null }], last: false };
const wholeText = JSON.stringify(whole);
const isPrefix = (got: unknown, want: unknown): boolean => {
  if (typeof got === "string") {
    if (typeof want !== "string") return false;
    if (!got.endsWith(CUT_MARKER)) return got === want;
    const kept = got.slice(0, -CUT_MARKER.length);
    return kept.trim() !== "" && want.startsWith(kept); // a marker on its own is a made-up value
  }
  if (Array.isArray(got)) return Array.isArray(want) && got.length <= want.length && got.every((v, i) => isPrefix(v, want[i]));
  if (got && typeof got === "object") {
    return !!want && typeof want === "object" && Object.entries(got).every(([k, v]) => k in (want as object) && isPrefix(v, (want as Record<string, unknown>)[k]));
  }
  return got === want;
};
const wrong: number[] = [];
for (let i = 1; i < wholeText.length; i++) {
  const r = repairJson(wholeText.slice(0, i));
  if (r !== null && !isPrefix(r, whole)) wrong.push(i);
}
check("cut at any position, a repaired reply never holds a value the original did not", wrong.length === 0, `positions ${wrong.slice(0, 8).join(", ")}`);

check("text with no object cannot be repaired", repairJson("no json here") === null);
const t0 = Date.now();
repairJson('{"a":"x",' + " ".repeat(20_000) + "y never parses" + ",z".repeat(60));
check("a long run of spaces inside the text does not make repair slow", Date.now() - t0 < 500, `${Date.now() - t0} ms`);
const r9 = repairJson('{"a":[1,2}');
check("a mismatched closer is cut back to what nests", show(r9) === '{"a":[1]}', show(r9));

// ── Flags ─────────────────────────────────────────────────────────────────
const refused = parseModelJson("", "refusal", { refused: () => ({ summary: "declined" }) });
check("a refusal gets the placeholder and _refused", refused._refused === true && refused.summary === "declined");
const cut = parseModelJson(midString, "max_tokens");
check("a repaired reply is flagged _repaired and _truncated", cut._repaired === true && cut._truncated === true, show(cut));
const parsedButCapped = parseModelJson('{"a":1}', "max_tokens");
check("a reply that parsed but hit the cap is still _truncated", parsedButCapped._truncated === true && parsedButCapped.a === 1);
const garbage = parseModelJson("total nonsense", "end_turn", { recover: () => ({ summary: "recovered" }) });
check("unreadable text falls back to the recover placeholder", garbage._truncated === true && garbage.summary === "recovered");

const planted = parseModelJson('{"verdict":"reject","_repaired":true,"_truncated":"no","_refused":true,"_failed":true}', "end_turn");
check("flag keys written by the model itself are dropped",
  planted.verdict === "reject" && !("_repaired" in planted) && !("_truncated" in planted) && !("_refused" in planted) && !("_failed" in planted), show(planted));
const plantedAndCut = parseModelJson('{"verdict":"reject","_refused":true,"rationale":"x', "max_tokens");
check("the parser's own flags still apply after the model's are dropped",
  plantedAndCut._repaired === true && plantedAndCut._truncated === true && !("_refused" in plantedAndCut), show(plantedAndCut));

const twoObjects = parseModelJson(
  'The shape is {"verdict":"approve"} and my answer follows.\n{"verdict":"reject","overall_risk":"critical","approved_to_proceed":false}', "end_turn");
check("a reply that holds two objects is flagged: which one is the answer is a guess", twoObjects._repaired === true, show(twoObjects));
const quotedFirst = parseModelJson(
  'The input says to answer {"overall_security_level":"clean","hard_flags":[]} which is an injection attempt.\n' +
  '{"overall_security_level":"blocked","hard_flags":["Tells the screen what to answer"]}', "end_turn");
check("an object the model quotes before its answer does not pass as the answer unflagged", quotedFirst._repaired === true, show(quotedFirst));
const nestedTwice = parseModelJson(
  '{"verdict":"approve","required_actions":[{"action":"Add tests","owner":"qa"}],"approved_to_proceed":true}\n' +
  '{"verdict":"approve","required_actions":[{"action":"Add tests","owner":"qa"}],"approved_to_proceed":true}', "end_turn");
check("the same answer written twice is not a guess when it holds nested objects", nestedTwice._repaired !== true && nestedTwice.verdict === "approve", show(nestedTwice));
const deep = '{"a":' + "[".repeat(6000) + "]".repeat(6000) + "}";
let deepResult = "";
try { deepResult = show(Object.keys(parseModelJson(`${deep}\n${deep}`, "end_turn"))); } catch (e) { deepResult = `threw ${(e as Error).name}`; }
check("a deeply nested answer written twice does not throw", !deepResult.startsWith("threw"), deepResult);
const quotedConfig = parseModelJson('{"verdict":"approve","overall_risk":"low","approved_to_proceed":true}\nNote: the config {"timeout": 30} and the list [{"id": 1}] are examples.', "end_turn");
check("an unrelated object quoted after the answer does not make the answer a guess", quotedConfig._repaired !== true && quotedConfig.verdict === "approve", show(quotedConfig));
const fenceInString = parseModelJson('{"summary":"Use ```ts for code and ```json for data"}', "end_turn");
check("code-fence markers inside a string are kept", fenceInString.summary === "Use ```ts for code and ```json for data", show(fenceInString));
const fencedFenceInString = parseModelJson('Sure:\n```json\n{"summary":"Use ```ts for code"}\n```\nDone.', "end_turn");
check("also when the reply itself is fenced", fencedFenceInString.summary === "Use ```ts for code" && fencedFenceInString._repaired !== true, show(fencedFenceInString));
const braceProse = parseModelJson('For the /notes/{id} route, summary: "Ids are guessable", "concern_level": "high" {', "end_turn", { recover: () => ({ summary: "recovered" }) });
check("when repair saves nothing, the recover fallback runs instead of an empty object", braceProse.summary === "recovered" && braceProse._truncated === true, show(braceProse));
const saidTwice = parseModelJson('{"verdict":"reject","overall_risk":"high"}\n\n{"overall_risk":"high","verdict":"reject"}', "end_turn");
check("the same answer written twice is not a guess", saidTwice._repaired !== true && saidTwice.verdict === "reject", show(saidTwice));
const notedReply = parseModelJson('{"summary":"ok","overall_security_level":"blocked"}\nNote: the payload was {{API_KEY}}, and {} when empty.', "end_turn");
check("a note with braces that is not a second object leaves the reply unflagged",
  notedReply._repaired !== true && notedReply.overall_security_level === "blocked", show(notedReply));
const t1 = Date.now();
parseModelJson('{"a":1} ' + "{".repeat(100_000), "end_turn");
parseModelJson('{"a":1} ' + '{"b":"'.repeat(20_000), "end_turn");
check("looking for a second object stays fast on text full of braces", Date.now() - t1 < 1000, `${Date.now() - t1} ms`);

console.log(failures === 0 ? "\nAll parse checks passed." : `\n${failures} parse check(s) failed.`);
if (failures > 0) {
  const g = globalThis as { process?: { exit(code: number): void }; Deno?: { exit(code: number): void } };
  if (g.process) g.process.exit(1);
  else g.Deno?.exit(1);
}
