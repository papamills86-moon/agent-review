import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { anthropicParams, MODEL_TABLE, REVIEWERS } from "../src/core/board.ts";
import { baseModelTable } from "../src/core/models.ts";
import { maskKey, redact } from "../src/core/redact.ts";
import { buildParams, readText, readUsage } from "../src/providers/anthropic.ts";
import type { ModelRole } from "../src/providers/types.ts";
import { loadCustomAgents, parseReviewerFile, saveUserAgent } from "../src/storage/agents-store.ts";
import { ConfigError, validateConfig } from "../src/storage/config.ts";
import { resolveAnthropicCredential } from "../src/storage/credentials.ts";
import { tempHome } from "./helpers.ts";

const KEY = "sk-ant-api03-" + "x".repeat(40) + "WXYZ";

test("redact hides key-shaped strings and keeps a short prefix", () => {
  const out = redact(`error: key ${KEY} rejected; also ghp_${"a".repeat(36)}`);
  assert.ok(!out.includes(KEY));
  assert.match(out, /sk-ant-…\[redacted\]/);
  assert.match(out, /ghp_…\[redacted\]/);
  assert.equal(maskKey(KEY), "sk-ant-…WXYZ");
  assert.equal(maskKey("short"), "…[hidden]");
});

test("config: unknown keys and unsafe base URLs are rejected", () => {
  assert.throws(() => validateConfig({ anthropc: {} }), ConfigError);
  assert.throws(() => validateConfig({ anthropic: { baseURL: "http://evil.example" } }), ConfigError);
  assert.throws(() => validateConfig({ models: { reviewer: { effort: "huge" } } }), ConfigError);
  assert.throws(() => validateConfig({ concurrency: 99 }), ConfigError);
  const ok = validateConfig({ anthropic: { baseURL: "http://localhost:8080" }, models: { synthesis: { effort: "high" } }, concurrency: 3 });
  assert.equal(ok.concurrency, 3);
});

test("buildParams sends what the shared anthropicParams() sends, for every role", () => {
  const table = baseModelTable();
  for (const role of Object.keys(MODEL_TABLE) as ModelRole[]) {
    const { params, betas } = buildParams({ id: "t", role, usageType: "agent", system: "s", user: "u" }, table[role], false);
    const shared = anthropicParams(MODEL_TABLE[role]);
    for (const [k, v] of Object.entries(shared)) assert.deepEqual(params[k], v, `${role}.${k}`);
    assert.equal(params.thinking === undefined, MODEL_TABLE[role].thinking !== "disabled", `${role} thinking`);
    assert.equal(betas.length > 0, MODEL_TABLE[role].fallbacks, `${role} fallback beta`);
  }
});

test("a JSON schema goes in output_config.format only when asked", () => {
  const cfg = baseModelTable().reviewer;
  const task = { id: "t", role: "reviewer" as const, usageType: "agent" as const, system: "s", user: "u", jsonSchema: { type: "object" } };
  assert.deepEqual((buildParams(task, cfg, true).params.output_config as { format: unknown }).format, { type: "json_schema", schema: { type: "object" } });
  assert.equal((buildParams(task, cfg, false).params.output_config as { format?: unknown }).format, undefined);
});

test("usage sums every billed fallback attempt; text skips thinking blocks", () => {
  const msg = {
    model: "m",
    stop_reason: "end_turn",
    content: [{ type: "thinking" }, { type: "text", text: "a" }, { type: "text", text: "b" }],
    usage: { input_tokens: 5, output_tokens: 1, iterations: [{ type: "fallback_message", input_tokens: 100, output_tokens: 10 }, { type: "message", input_tokens: 5, output_tokens: 1, cache_read_input_tokens: 2 }] },
  };
  assert.deepEqual(readUsage(msg), { inputTokens: 107, outputTokens: 11 });
  assert.equal(readText(msg), "ab");
});

test("credentials: environment wins, then the key command, then the config file", () => {
  const cfg = { anthropic: { apiKeyCommand: `echo ${KEY.replace("x", "c")}`, apiKey: KEY.replace("x", "f") } };
  const env = { PATH: process.env.PATH ?? "" };
  assert.equal(resolveAnthropicCredential(cfg, { ...env, ANTHROPIC_API_KEY: KEY }).source, "env:ANTHROPIC_API_KEY");
  const fromCmd = resolveAnthropicCredential(cfg, env);
  assert.equal(fromCmd.source, "config:apiKeyCommand");
  assert.ok(!fromCmd.display.includes("xxxx"));
  assert.equal(resolveAnthropicCredential({ anthropic: { apiKey: KEY } }, env).source, "config:apiKey");
  assert.equal(resolveAnthropicCredential({}, env).source, "sdk-default");
});

test("a failing key command reports without echoing a key", () => {
  assert.throws(
    () => resolveAnthropicCredential({ anthropic: { apiKeyCommand: `echo ${KEY} >&2; exit 3` } }, { PATH: process.env.PATH ?? "" }),
    (e: Error) => e.message.includes("exit 3") && !e.message.includes(KEY),
  );
  assert.throws(() => resolveAnthropicCredential({ anthropic: { apiKeyCommand: "echo not a key" } }, { PATH: process.env.PATH ?? "" }), /does not look like an API key/);
});

test("reviewer files: three fields, no built-in ids, project files only on request", () => {
  const t = tempHome();
  try {
    const good = "---\nid: data-engineer\nname: Data Engineer\ntags: [etl, warehouse, Pipeline]\n---\nData Engineer. Lens: pipelines.\n";
    const r = parseReviewerFile(good, "x.md", "user");
    assert.deepEqual(r.tags, ["etl", "warehouse", "pipeline"]);
    assert.throws(() => parseReviewerFile(good.replace("tags:", "default_on: true\ntags:"), "x.md", "user"), /unknown field/);
    assert.throws(() => saveUserAgent({ ...r, id: "security" }, { builtinIds: REVIEWERS.map((x) => x.id), env: t.env }), /built-in/);

    const projectAgents = path.join(t.dir, ".agent-review", "agents");
    fs.mkdirSync(projectAgents, { recursive: true });
    fs.writeFileSync(path.join(projectAgents, "planted.md"), good.replace("data-engineer", "planted"));
    fs.writeFileSync(path.join(projectAgents, "security.md"), good.replace("data-engineer", "security"));
    const ids = REVIEWERS.map((x) => x.id);
    assert.equal(loadCustomAgents({ builtinIds: ids, cwd: t.dir, env: t.env }).agents.length, 0);
    const withProject = loadCustomAgents({ builtinIds: ids, cwd: t.dir, env: t.env, includeProject: true });
    assert.deepEqual(withProject.agents.map((a) => a.id), ["planted"]);
    assert.ok(withProject.warnings.some((w) => w.includes("built-in")));

    // The reviewers added after the first fourteen are built-ins like any other: their ids cannot be taken or saved over,
    // and a file that already uses one is skipped with a warning that names it, never deleted or rewritten.
    for (const id of ["mobile", "accessibility", "performance", "payments", "devtools", "ux", "privacy", "legal", "support", "analytics"]) {
      assert.ok(ids.includes(id), `${id} is a built-in reviewer`);
      assert.throws(() => saveUserAgent({ ...r, id }, { builtinIds: ids, env: t.env }), /built-in/);
      const file = path.join(projectAgents, `${id}.md`);
      const text = good.replace("data-engineer", id);
      fs.writeFileSync(file, text);
      const loaded = loadCustomAgents({ builtinIds: ids, cwd: t.dir, env: t.env, includeProject: true });
      assert.ok(!loaded.agents.some((a) => a.id === id));
      assert.ok(loaded.warnings.some((w) => w.includes(`"${id}" is a built-in reviewer's id`)), loaded.warnings.join(" | "));
      assert.equal(fs.readFileSync(file, "utf8"), text);
    }
  } finally {
    t.cleanup();
  }
});

test("SKILL.md keeps to the portable frontmatter fields and limits", () => {
  const dir = path.resolve(import.meta.dirname, "../../../skills/agent-review");
  const text = fs.readFileSync(path.join(dir, "SKILL.md"), "utf8");
  const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
  assert.ok(m, "frontmatter");
  const fields = Object.fromEntries((m[1] ?? "").split("\n").map((l) => [l.slice(0, l.indexOf(":")), l.slice(l.indexOf(":") + 1).trim()]));
  const allowed = new Set(["name", "description", "license", "compatibility", "metadata", "allowed-tools"]);
  for (const k of Object.keys(fields)) assert.ok(allowed.has(k), `field ${k} is not portable`);
  assert.equal(fields.name, path.basename(dir));
  assert.match(fields.name ?? "", /^[a-z0-9]+(-[a-z0-9]+)*$/);
  assert.ok(!/claude|anthropic/.test(fields.name ?? ""), "reserved word in name");
  assert.ok((fields.description ?? "").length > 0 && (fields.description ?? "").length <= 1024);
  assert.ok((fields.compatibility ?? "").length <= 500);
  assert.ok(text.split("\n").length < 500);
  assert.ok(!/<[a-z]/i.test(fields.description ?? ""), "no tags in description");
});
