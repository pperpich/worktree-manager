/**
 * `wtm path <slot|NN>`: print a slot's path for `cd "$(wtm path 333)"`.
 * Unlike `ls`, this always requires a resolved single project — there's no
 * `--all` equivalent, `-p` is the disambiguator across projects (per spec).
 */
import { gatherProjectSlots, type GatherOptions } from "../core/gather.ts";
import type { ProjectConfig, WtmConfig } from "../core/config.ts";
import { WtmError } from "../core/errors.ts";
import { resolveProjectName } from "../core/project.ts";
import type { SlotState } from "../core/slot-state.ts";
import { parseArgs } from "./args.ts";

export interface PathOptions {
  /** Injectable for tests, so `path` tests never shell out to real git/gh. */
  gather?: (project: ProjectConfig, opts?: GatherOptions) => Promise<SlotState[]>;
}

/**
 * Resolve `<slot|NN>` against a project's already-gathered slot states.
 * A ticket number is tried first — matched against a slot's (or the main
 * checkout's) current ticket, sourced from its checked-out branch via
 * `ticket_re`, or from `.wtm-claim` while `CLAIMED` — since `wtm path 333`
 * (a ticket number) is the documented common case. Only when no ticket
 * matches does the argument fall back to being read as a literal slot
 * number (1..pool_max), so `wtm path 1` still resolves a slot whose
 * worktree doesn't exist yet or currently has no ticket.
 */
export function resolveSlotPath(project: ProjectConfig, states: SlotState[], arg: string): string {
  const ticketMatch = states.find((s) => s.ticket === arg);
  if (ticketMatch !== undefined) return ticketMatch.path;

  const n = Number(arg);
  if (Number.isInteger(n) && n >= 1 && n <= project.poolMax) {
    const slotMatch = states.find((s) => s.slot === n);
    if (slotMatch !== undefined) return slotMatch.path;
  }

  throw new WtmError(`no slot or ticket '${arg}' found in project '${project.name}'`);
}

export async function runPath(argv: string[], config: WtmConfig, cwd: string, opts: PathOptions = {}): Promise<number> {
  const gather = opts.gather ?? gatherProjectSlots;

  const args = parseArgs(argv, []);
  const arg = args.positional[0];
  if (arg === undefined) {
    throw new WtmError("wtm path requires a <slot|NN> argument");
  }
  if (args.positional.length > 1) {
    throw new WtmError(`wtm path takes exactly one argument (got ${args.positional.length})`);
  }

  const projectName = resolveProjectName(cwd, config, args.project);
  const project = config.projects[projectName]!;
  const states = await gather(project);

  console.log(resolveSlotPath(project, states, arg));
  return 0;
}
