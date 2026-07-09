import pkg from "../../package.json" with { type: "json" };
import { loadConfig } from "../core/config.ts";
import { WtmError } from "../core/errors.ts";
import { realCwd } from "./cwd.ts";
import { runLs } from "./ls.ts";
import { runPath } from "./path.ts";

const HELP = `wtm — Worktree Slot Manager

Usage:
  wtm --version, -v     Print the wtm version
  wtm --help, -h        Show this help
  wtm ls [-p <project>] [--all] [--fetch]
                         List slot states for the current (or -p) project;
                         --all lists every configured project, grouped
  wtm path <slot|NN> [-p <project>]
                         Print a slot's worktree path

Slot management commands (new, free, rm, sync-env, doctor, open) are not
implemented yet.`;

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
      default:
        // Remaining subcommands (new, free, rm, sync-env, doctor, open)
        // land in later milestones; anything else is unknown.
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
