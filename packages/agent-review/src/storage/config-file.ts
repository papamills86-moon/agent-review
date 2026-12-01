// The one place that opens the user's config file (~/.config/agent-review/
// config.json, see paths.ts). The file can hold an API key, so only the full
// CLI has this module: bin.ts hands loadConfig to context.ts, and build.mjs
// refuses to write the skill's script if this file is in its module graph.

import fs from "node:fs";
import { userConfigFile } from "./paths.ts";
import { ConfigError, validateConfig, type LoadedConfig } from "./config.ts";

export function loadConfig(file: string = userConfigFile()): LoadedConfig {
  const warnings: string[] = [];
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { path: file, exists: false, config: {}, looseKeyPermissions: false, warnings };
    throw new ConfigError(`Could not read ${file}: ${(err as Error).message}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new ConfigError(`${file} is not valid JSON: ${(err as Error).message}`);
  }
  const config = validateConfig(raw);
  let looseKeyPermissions = false;
  if (config.anthropic?.apiKey && process.platform !== "win32") {
    const mode = fs.statSync(file).mode;
    if ((mode & 0o077) !== 0) {
      looseKeyPermissions = true;
      warnings.push(`${file} holds an API key and other users can read it. Run: chmod 600 "${file}" (or switch to apiKeyCommand).`);
    }
  }
  return { path: file, exists: true, config, looseKeyPermissions, warnings };
}
