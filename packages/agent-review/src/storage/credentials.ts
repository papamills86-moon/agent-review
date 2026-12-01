// Bring your own key. The key is read on your machine and sent only to the
// provider's API. It is never written to a run folder, printed or logged.
//
// Order (first match wins):
//   1. ANTHROPIC_API_KEY in the environment
//   2. anthropic.apiKeyCommand in the user config (keychain, 1Password, pass, ...)
//   3. anthropic.apiKey in the user config (file should be chmod 600)
//   4. the SDK's own chain: ANTHROPIC_AUTH_TOKEN, then an `ant auth login` profile

import { execFileSync } from "node:child_process";
import { maskKey, redact } from "../core/redact.ts";
import type { AnthropicCredential } from "../providers/anthropic.ts";
import { ProviderError } from "../providers/types.ts";
import type { UserConfig } from "./config.ts";

export type CredentialSource = "env:ANTHROPIC_API_KEY" | "config:apiKeyCommand" | "config:apiKey" | "sdk-default";

export interface ResolvedCredential {
  credential: AnthropicCredential;
  source: CredentialSource;
  /** Masked key for display, or a description when the SDK resolves it. */
  display: string;
}

const KEY_SHAPE = /^[A-Za-z0-9_\-.]{20,400}$/;

function checkShape(key: string, where: string): string {
  const k = key.trim();
  if (!KEY_SHAPE.test(k)) {
    throw new ProviderError("no_credentials", `The key from ${where} does not look like an API key (expected one line of letters, digits, "-", "_" or "."). Nothing was sent.`);
  }
  return k;
}

export function runKeyCommand(command: string, env: NodeJS.ProcessEnv = process.env): string {
  try {
    const shell = process.platform === "win32" ? (env.ComSpec ?? "cmd.exe") : "/bin/sh";
    const args = process.platform === "win32" ? ["/d", "/s", "/c", command] : ["-c", command];
    const out = execFileSync(shell, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 15000, env });
    return out.trim();
  } catch (err) {
    const e = err as { status?: number; stderr?: string; message?: string };
    const detail = redact((e.stderr || e.message || "").toString().trim()).slice(0, 300);
    throw new ProviderError("no_credentials", `anthropic.apiKeyCommand failed${e.status != null ? ` (exit ${e.status})` : ""}: ${detail || "no output"}`);
  }
}

export function resolveAnthropicCredential(config: UserConfig, env: NodeJS.ProcessEnv = process.env): ResolvedCredential {
  const baseURL = config.anthropic?.baseURL;
  const withBase = (c: AnthropicCredential): AnthropicCredential => (baseURL ? { ...c, baseURL } : c);

  const envKey = env.ANTHROPIC_API_KEY?.trim();
  if (envKey) {
    const key = checkShape(envKey, "ANTHROPIC_API_KEY");
    return { credential: withBase({ apiKey: key }), source: "env:ANTHROPIC_API_KEY", display: maskKey(key) };
  }
  const command = config.anthropic?.apiKeyCommand;
  if (command) {
    const key = checkShape(runKeyCommand(command, env), "anthropic.apiKeyCommand");
    return { credential: withBase({ apiKey: key }), source: "config:apiKeyCommand", display: maskKey(key) };
  }
  const fileKey = config.anthropic?.apiKey;
  if (fileKey) {
    const key = checkShape(fileKey, "anthropic.apiKey in your config");
    return { credential: withBase({ apiKey: key }), source: "config:apiKey", display: maskKey(key) };
  }
  const desc = env.ANTHROPIC_AUTH_TOKEN ? "ANTHROPIC_AUTH_TOKEN (via the SDK)" : "the SDK's own lookup (an `ant auth login` profile, if any)";
  return { credential: withBase({}), source: "sdk-default", display: desc };
}
