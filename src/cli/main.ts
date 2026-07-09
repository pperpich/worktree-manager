import pkg from "../../package.json" with { type: "json" };
import { WtmError } from "../core/errors.ts";

const HELP = `wtm — Worktree Slot Manager

Usage:
  wtm --version, -v     Print the wtm version
  wtm --help, -h        Show this help

Slot management commands (new, ls, free, rm, sync-env, doctor, path, open)
are not implemented yet.`;

/**
 * Entry point logic for the `wtm` CLI. Parses argv, prints, and returns an
 * exit code — it never calls process.exit itself so it stays testable
 * in-process. `bin/wtm` is the thin executable that calls this and exits.
 */
export async function main(argv: string[]): Promise<number> {
  const [cmd] = argv;

  if (cmd === "--version" || cmd === "-v") {
    console.log(pkg.version);
    return 0;
  }

  if (cmd === undefined || cmd === "--help" || cmd === "-h") {
    console.log(HELP);
    return cmd === undefined ? 1 : 0;
  }

  try {
    // No subcommands are implemented yet (M3+); anything else is unknown.
    throw new WtmError(`unknown command '${cmd}'`);
  } catch (err) {
    if (err instanceof WtmError) {
      console.error(`wtm: ${err.message}`);
      console.error();
      console.error(HELP);
      return 1;
    }
    throw err;
  }
}
