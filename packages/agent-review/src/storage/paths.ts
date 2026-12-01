// Where agent-review keeps files. No server, no database: the user's config
// and their own reviewers live in the user config folder; runs live next to
// the project they are about, so a coding agent can read the prompt.

import os from "node:os";
import path from "node:path";

export const APP_DIR_NAME = "agent-review";
/** Folder inside a project. Holds runs/ and optionally agents/ shared with the repo. */
export const PROJECT_DIR_NAME = ".agent-review";

/** $AGENT_REVIEW_HOME, else $XDG_CONFIG_HOME/agent-review, else ~/.config/agent-review (also on macOS, like most dev CLIs), else %APPDATA%\agent-review on Windows. */
export function userConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.AGENT_REVIEW_HOME) return path.resolve(env.AGENT_REVIEW_HOME);
  if (env.XDG_CONFIG_HOME) return path.join(env.XDG_CONFIG_HOME, APP_DIR_NAME);
  if (process.platform === "win32" && env.APPDATA) return path.join(env.APPDATA, APP_DIR_NAME);
  return path.join(os.homedir(), ".config", APP_DIR_NAME);
}

export function userConfigFile(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(userConfigDir(env), "config.json");
}

export function userAgentsDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(userConfigDir(env), "agents");
}

export function projectDir(cwd: string = process.cwd()): string {
  return path.join(cwd, PROJECT_DIR_NAME);
}

export function projectAgentsDir(cwd: string = process.cwd()): string {
  return path.join(projectDir(cwd), "agents");
}

export function defaultRunsDir(cwd: string = process.cwd()): string {
  return path.join(projectDir(cwd), "runs");
}
