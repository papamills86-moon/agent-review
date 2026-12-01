// The config command: where the user's config file is, what it holds (key
// masked) and a starter file. Full CLI only: the skill's key-free build has no
// config file and its bundle does not contain this module (see build.mjs).

import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { maskKey } from "../core/redact.ts";
import { CONFIG_TEMPLATE } from "../storage/config.ts";
import { loadConfig } from "../storage/config-file.ts";
import { userConfigFile } from "../storage/paths.ts";
import { err, EXIT, out, printJson, UsageError } from "./util.ts";

function configTemplate(): string {
  // A key-lookup example for this platform; ANTHROPIC_API_KEY in the environment still wins.
  const command =
    process.platform === "darwin"
      ? "security find-generic-password -s anthropic-api-key -w"
      : process.platform === "win32"
        ? "powershell -NoProfile -Command \"(Get-Secret -Name anthropic-api-key -AsPlainText)\""
        : "secret-tool lookup service anthropic-api-key";
  return CONFIG_TEMPLATE.replace("security find-generic-password -s anthropic-api-key -w", command.replace(/"/g, '\\"'));
}

export async function cmdConfig(argv: string[]): Promise<number> {
  const [sub, ...rest] = argv;
  const file = userConfigFile();
  switch (sub) {
    case "path":
      out(file);
      return EXIT.ok;
    case undefined:
    case "show": {
      const loaded = loadConfig(file);
      const shown = JSON.parse(JSON.stringify(loaded.config)) as { anthropic?: { apiKey?: string } };
      if (shown.anthropic?.apiKey) shown.anthropic.apiKey = maskKey(shown.anthropic.apiKey);
      out(loaded.exists ? `${file}:` : `${file} does not exist; using defaults.`);
      if (loaded.exists) printJson(shown);
      for (const w of loaded.warnings) err(`warning: ${w}`);
      return EXIT.ok;
    }
    case "init": {
      const { values } = parseArgs({ args: rest, options: { force: { type: "boolean" } } });
      if (fs.existsSync(file) && !values.force) throw new UsageError(`${file} already exists. Pass --force to replace it.`);
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, configTemplate(), { encoding: "utf8", mode: 0o600 });
      if (process.platform !== "win32") fs.chmodSync(file, 0o600);
      out(`Wrote ${file}`);
      err("Edit apiKeyCommand to match where you keep the key, or delete it and set ANTHROPIC_API_KEY instead.");
      return EXIT.ok;
    }
    default:
      throw new UsageError(`Unknown config command "${sub}". Use path, show or init.`);
  }
}
