/**
 * `wtm rm <slot|NN>`: shrink the pool by actually deleting a slot's
 * worktree directory. Same safety checks and args as `free.ts` (they share
 * `core/free-plan.ts`'s `checkFreeSafety`), but plans `git worktree remove`
 * + `git worktree prune` instead of a detach-checkout. Rarely used, per spec.
 */
import {
  gatherProjectSlots,
  gitStatusPorcelain,
  unpushedCommitCount,
  unpushedCommitLog,
  type GatherOptions,
} from "../core/gather.ts";
import type { ProjectConfig, WtmConfig } from "../core/config.ts";
import { planRm } from "../core/free-plan.ts";
import { WtmError } from "../core/errors.ts";
import { withLock as realWithLock } from "../core/lock.ts";
import type { PlanStep } from "../core/plan.ts";
import { resolveProjectName } from "../core/project.ts";
import type { SlotState } from "../core/slot-state.ts";
import { parseArgs } from "./args.ts";
import { executePlan } from "./execute.ts";
import { confirm as realConfirm, printPlan } from "./plan-ui.ts";
import { resolveSlotArg } from "./slot-arg.ts";

export interface RmCommandOptions {
  gather?: (project: ProjectConfig, opts?: GatherOptions) => Promise<SlotState[]>;
  withLock?: <T>(poolDir: string, fn: () => Promise<T>) => Promise<T>;
  confirm?: (question?: string) => Promise<boolean>;
  execute?: (steps: PlanStep[]) => Promise<void>;
  gitStatusPorcelain?: (worktreePath: string) => Promise<string>;
  unpushedCommitCount?: (worktreePath: string) => Promise<number | undefined>;
  unpushedCommitLog?: (worktreePath: string) => Promise<string[]>;
}

export async function runRm(argv: string[], config: WtmConfig, cwd: string, opts: RmCommandOptions = {}): Promise<number> {
  const gather = opts.gather ?? gatherProjectSlots;
  const withLock = opts.withLock ?? realWithLock;
  const confirm = opts.confirm ?? realConfirm;
  const execute = opts.execute ?? executePlan;
  const statusDetail = opts.gitStatusPorcelain ?? gitStatusPorcelain;
  const unpushedCount = opts.unpushedCommitCount ?? unpushedCommitCount;
  const unpushedLog = opts.unpushedCommitLog ?? unpushedCommitLog;

  const args = parseArgs(argv, ["--force", "-y", "--yes"]);
  const arg = args.positional[0];
  if (arg === undefined) {
    throw new WtmError("wtm rm requires a <slot|NN> argument");
  }
  if (args.positional.length > 1) {
    throw new WtmError(`wtm rm takes exactly one argument (got ${args.positional.length})`);
  }
  const force = args.flags.has("--force");
  const skipConfirm = args.flags.has("-y") || args.flags.has("--yes");

  const projectName = resolveProjectName(cwd, config, args.project);
  const project = config.projects[projectName]!;

  return await withLock(project.poolDir, async () => {
    const states = await gather(project);
    const target = resolveSlotArg(project, states, arg);

    const dirtyDetail = target.dirty ? await statusDetail(target.path) : undefined;
    const count = target.branch !== undefined ? await unpushedCount(target.path) : undefined;
    const unpushedCommits =
      target.branch !== undefined && (count === undefined || count > 0) ? await unpushedLog(target.path) : undefined;

    const plan = planRm(project, target, { force, dirtyDetail, unpushedCount: count, unpushedCommits });

    printPlan(`wtm rm slot-${plan.slot}`, plan.steps, plan.warnings);
    if (!skipConfirm && !(await confirm())) {
      console.log("Aborted.");
      return 1;
    }

    await execute(plan.steps);
    console.log(`slot-${plan.slot} removed from the pool.`);
    return 0;
  });
}
