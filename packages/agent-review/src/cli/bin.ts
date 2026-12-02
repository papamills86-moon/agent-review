// Entry point for the full CLI: harness commands plus the ones that call a
// model with your own key (dist/agent-review-board.mjs).
import { loadConfig } from "../storage/config-file.ts";
import { checkKey, cmdContinue, cmdGenerate, cmdRegenerate, cmdResume, cmdRun } from "./commands-api.ts";
import { cmdConfig } from "./commands-config.ts";
import { setUserConfigReader } from "./context.ts";
import { dispatch, FULL_HELP, report } from "./main.ts";

setUserConfigReader(loadConfig);

dispatch(process.argv.slice(2), { help: FULL_HELP, run: cmdRun, resume: cmdResume, regenerate: cmdRegenerate, continue: cmdContinue, generate: cmdGenerate, config: cmdConfig, checkKey }).then(
  (code) => {
    process.exitCode = code;
  },
  (e: unknown) => {
    process.exitCode = report(e);
  },
);
