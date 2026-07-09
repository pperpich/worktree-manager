import pkg from "../../package.json" with { type: "json" };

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

  if (cmd === "--help" || cmd === "-h") {
    console.log(HELP);
    return 0;
  }

  if (cmd === undefined) {
    // Missing command is a usage failure: help goes to stderr, exit 1.
    console.error(HELP);
    return 1;
  }

  // No subcommands are implemented yet (M3+); anything else is unknown.
  console.error(`wtm: unknown command '${cmd}'`);
  console.error();
  console.error(HELP);
  return 1;
}
