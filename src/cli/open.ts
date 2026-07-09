/**
 * `wtm open <slot|NN>`: run the project's `open_cmd` template with
 * `{path}`/`{port}`/`{slot}` substituted. Read-only w.r.t. the pool per spec
 * — no lock, and slot resolution reuses `path.ts`'s `resolveSlot` verbatim
 * (including the main checkout via a ticket match, same as `wtm path`) so
 * the two commands can never drift apart on what `<slot|NN>` means.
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

export async function runOpen(argv: string[], config: WtmConfig, cwd: string, opts: OpenCommandOptions = {}): Promise<number> {
  const gather = opts.gather ?? gatherProjectSlots;
  const runCmd = opts.runCmd ?? runCmdReal;

  const args = parseArgs(argv, []);
  const arg = args.positional[0];
  if (arg === undefined) {
    throw new WtmError("wtm open requires a <slot|NN> argument");
  }
  if (args.positional.length > 1) {
    throw new WtmError(`wtm open takes exactly one argument (got ${args.positional.length})`);
  }

  const projectName = resolveProjectName(cwd, config, args.project);
  const project = config.projects[projectName]!;

  if (project.openCmd === undefined) {
    throw new WtmError(`project '${project.name}' has no open_cmd configured — add one to config.toml to use 'wtm open'`);
  }

  const states = await gather(project);
  const target = resolveSlot(project, states, arg);

  // A slot whose worktree dir doesn't exist yet reads `dirty: undefined`
  // (see slot-state.ts — same contract sync-env checks). `wtm path`
  // printing such a path is fine (scripting), but `open` *executes*
  // open_cmd against it, and a terminal/browser pointed at a missing dir
  // fails confusingly — refuse with a clear message instead.
  if (target.dirty === undefined) {
    throw new WtmError(
      `slot-${target.slot}'s worktree doesn't exist yet — nothing to open (it's created on 'wtm new')`,
    );
  }

  const cmd = renderOpenCmd(project.openCmd, { path: target.path, port: target.port, slot: target.slot });
  console.log(cmd);
  await runCmd(cmd);
  return 0;
}
