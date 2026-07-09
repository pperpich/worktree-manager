import pkg from "../../package.json" with { type: "json" };
import { loadConfig } from "../core/config.ts";
import { WtmError } from "../core/errors.ts";
import { realCwd } from "./cwd.ts";
import { runDoctor } from "./doctor.ts";
import { runFree } from "./free.ts";
import { runLs } from "./ls.ts";
import { runNew } from "./new.ts";
import { runOpen } from "./open.ts";
import { runPath } from "./path.ts";
import { runRm } from "./rm.ts";
import { runSyncEnv } from "./sync-env.ts";

const HELP = `wtm — Worktree Slot Manager

Usage:
  wtm --version, -v     Print the wtm version
  wtm --help, -h        Show this help
  wtm ls [-p <project>] [--all] [--fetch]
                         List slot states for the current (or -p) project;
                         --all lists every configured project, grouped
  wtm path <slot|NN> [-p <project>]
                         Print a slot's worktree path
  wtm new <NN> [slug] [-p <project>] [-y|--yes]
                         Assign ticket NN to the lowest FREE (or reclaimed
                         MERGED) slot
  wtm free <slot|NN> [-p <project>] [--force] [-y|--yes]
                         Return a slot to the pool
  wtm rm <slot|NN> [-p <project>] [--force] [-y|--yes]
                         Delete a slot's worktree entirely (shrinks the pool)
  wtm sync-env [slot|NN] [-p <project>] [-y|--yes]
                         Re-copy env_files from the main checkout into a
                         slot (default: every non-FREE slot)
  wtm doctor [-p <project>] [--all]
                         Health + config audit (read-only); exits non-zero
                         on findings. --all audits every configured project;
                         default is the inferred (or -p) project, falling
                         back to --all when inference fails
  wtm open <slot|NN> [name] [-p <project>]
                         Run an open-command template ({path}/{port}/{slot})
                         against a slot: no name runs the default open_cmd,
                         a name runs open_cmds.<name>; an unknown action
                         errors listing the configured ones`;

/**
 * Entry point logic for the `wtm` CLI. Parses argv, prints, and returns an
 * exit code — it never calls process.exit itself so it stays testable
 * in-process. `bin/wtm` is the thin executable that calls this and exits.
 */
export async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;

  if (cmd === "--version" || cmd === "-v") {
    console.log(pkg.version);
    return 0;
  }

  if (cmd === "--help" || cmd === "-h") {
    console.log(HELP);
    return 0;
  }

  if (cmd === undefined) {
    // Missing command is a usage failure: help goes to stderr, exit 1.
    console.error(HELP);
    return 1;
  }

  try {
    switch (cmd) {
      case "ls": {
        const config = await loadConfig();
        return await runLs(rest, config, realCwd());
      }
      case "path": {
        const config = await loadConfig();
        return await runPath(rest, config, realCwd());
      }
      case "new": {
        const config = await loadConfig();
        return await runNew(rest, config, realCwd());
      }
      case "free": {
        const config = await loadConfig();
        return await runFree(rest, config, realCwd());
      }
      case "rm": {
        const config = await loadConfig();
        return await runRm(rest, config, realCwd());
      }
      case "sync-env": {
        const config = await loadConfig();
        return await runSyncEnv(rest, config, realCwd());
      }
      case "doctor": {
        const config = await loadConfig();
        return await runDoctor(rest, config, realCwd());
      }
      case "open": {
        const config = await loadConfig();
        return await runOpen(rest, config, realCwd());
      }
      default:
        console.error(`wtm: unknown command '${cmd}'`);
        console.error();
        console.error(HELP);
        return 1;
    }
  } catch (err) {
    // core/ never prints — this is the one place a WtmError (config errors
    // included, since WtmConfigError extends it) becomes a user-facing
    // message instead of a stack trace.
    if (err instanceof WtmError) {
      console.error(`wtm: ${err.message}`);
      return 1;
    }
    throw err;
  }
}
