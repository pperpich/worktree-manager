/**
 * Minimal shared flag parsing for subcommands. `main.ts` hands each command
 * its own argv slice (command name already stripped).
 */
import { WtmError } from "../core/errors.ts";

export interface ParsedArgs {
  positional: string[];
  /** Value of `-p`/`--project`, if given. */
  project?: string;
  /** Which of the caller-declared boolean flags were present. */
  flags: Set<string>;
}

/** Parse `argv` for `-p <name>`/`--project <name>` plus any boolean flags
 * named in `booleanFlags` (e.g. `["--all", "--fetch"]`); everything else
 * non-dash-prefixed is positional. Throws `WtmError` on an unrecognized
 * `-`-prefixed flag or a `-p` missing its value. */
export function parseArgs(argv: string[], booleanFlags: string[] = []): ParsedArgs {
  const positional: string[] = [];
  const flags = new Set<string>();
  let project: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-p" || arg === "--project") {
      const value = argv[i + 1];
      if (value === undefined) {
        throw new WtmError(`${arg} requires a value`);
      }
      project = value;
      i++;
    } else if (booleanFlags.includes(arg)) {
      flags.add(arg);
    } else if (arg.startsWith("-")) {
      throw new WtmError(`unknown flag '${arg}'`);
    } else {
      positional.push(arg);
    }
  }

  return { positional, project, flags };
}
