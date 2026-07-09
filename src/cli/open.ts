/**
 * `wtm open <slot|NN> [name]`: run an open-command template with
 * `{path}`/`{port}`/`{slot}` substituted. No name runs the project's default
 * `open_cmd`; a name runs `open_cmds.<name>` — an exact-match lookup, so a
 * ticket number passed as `<slot|NN>` can never be mistaken for an action
 * name. Read-only w.r.t. the pool per spec — no lock, and slot resolution
 * reuses `path.ts`'s `resolveSlot` verbatim (including the main checkout via
 * a ticket match, same as `wtm path`) so the two commands can never drift
 * apart on what `<slot|NN>` means.
 */
import { gatherProjectSlots, type GatherOptions } from "../core/gather.ts";
import type { ProjectConfig, WtmConfig } from "../core/config.ts";
import { WtmError } from "../core/errors.ts";
import { renderOpenCmd } from "../core/open.ts";
import { resolveProjectName } from "../core/project.ts";
import type { SlotState } from "../core/slot-state.ts";
import { parseArgs } from "./args.ts";
import { resolveSlot } from "./path.ts";

export interface OpenCommandOptions {
  /** Injectable for tests, so `open` tests never shell out to real git/gh. */
  gather?: (project: ProjectConfig, opts?: GatherOptions) => Promise<SlotState[]>;
  /** Injectable for tests, so `open` tests never actually launch a terminal/browser. */
  runCmd?: (cmd: string) => Promise<void>;
}

async function runCmdReal(cmd: string): Promise<void> {
  const result = await Bun.$`sh -c ${cmd}`.nothrow();
  if (result.exitCode !== 0) {
    throw new WtmError(`open_cmd failed (exit ${result.exitCode}): ${cmd}`);
  }
}

/**
 * Build the "no such action" error for `wtm open`, always naming every
 * action that IS configured for this project — the default `open_cmd` (if
 * any) and every `open_cmds` key — so the config is discoverable straight
 * from the failure, per spec. `requestedName` is `undefined` for a bare
 * `wtm open <slot|NN>` that has no default to fall back to.
 */
function noSuchActionError(project: ProjectConfig, requestedName: string | undefined): WtmError {
  const names = Object.keys(project.openCmds ?? {});
  const hasDefault = project.openCmd !== undefined;

  if (!hasDefault && names.length === 0) {
    return new WtmError(
      `project '${project.name}' has no open_cmd or open_cmds configured — add one to config.toml to use 'wtm open'`,
    );
  }

  if (requestedName === undefined) {
    // hasDefault is false here (else runOpen would have used it), so
    // open_cmds must be non-empty for us to reach this branch.
    return new WtmError(
      `project '${project.name}' has no default open_cmd configured — pass one of the configured open_cmds names: ${names.map((n) => `'${n}'`).join(", ")}`,
    );
  }

  const configured = [...(hasDefault ? ["(default, no name)"] : []), ...names.map((n) => `'${n}'`)];
  return new WtmError(
    `project '${project.name}' has no open_cmds.'${requestedName}' configured — configured actions: ${configured.join(", ")}`,
  );
}

export async function runOpen(argv: string[], config: WtmConfig, cwd: string, opts: OpenCommandOptions = {}): Promise<number> {
  const gather = opts.gather ?? gatherProjectSlots;
  const runCmd = opts.runCmd ?? runCmdReal;

  const args = parseArgs(argv, []);
  const arg = args.positional[0];
  if (arg === undefined) {
    throw new WtmError("wtm open requires a <slot|NN> argument");
  }
  if (args.positional.length > 2) {
    throw new WtmError(`wtm open takes at most two arguments, <slot|NN> and an optional action name (got ${args.positional.length})`);
  }
  const name = args.positional[1];

  const projectName = resolveProjectName(cwd, config, args.project);
  const project = config.projects[projectName]!;

  const template = name === undefined ? project.openCmd : project.openCmds?.[name];
  if (template === undefined) {
    throw noSuchActionError(project, name);
  }

  const states = await gather(project);
  const target = resolveSlot(project, states, arg);

  // A slot whose worktree dir doesn't exist yet reads `dirty: undefined`
  // (see slot-state.ts — same contract sync-env checks). `wtm path`
  // printing such a path is fine (scripting), but `open` *executes*
  // the template against it, and a terminal/browser pointed at a missing
  // dir fails confusingly — refuse with a clear message instead.
  if (target.dirty === undefined) {
    throw new WtmError(
      `slot-${target.slot}'s worktree doesn't exist yet — nothing to open (it's created on 'wtm new')`,
    );
  }

  const cmd = renderOpenCmd(template, { path: target.path, port: target.port, slot: target.slot });
  console.log(cmd);
  await runCmd(cmd);
  return 0;
}
