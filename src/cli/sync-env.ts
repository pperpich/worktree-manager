/**
 * `wtm sync-env [slot|NN]`: re-copy `env_files` from the main checkout into
 * the given slot, or every non-FREE numbered slot when no argument is
 * given (per spec), and re-stamp `slot_files`. Same lock/plan/confirm/
 * execute shape as the other mutating commands.
 */
import { gatherProjectSlots, type GatherOptions } from "../core/gather.ts";
import type { ProjectConfig, WtmConfig } from "../core/config.ts";
import { WtmError } from "../core/errors.ts";
import { withLock as realWithLock } from "../core/lock.ts";
import type { PlanStep } from "../core/plan.ts";
import { resolveProjectName } from "../core/project.ts";
import {
  readSlotFileTemplates as realReadSlotFileTemplates,
  type SlotFileSrcVars,
  type SlotFileTemplate,
} from "../core/slot-files.ts";
import type { SlotState } from "../core/slot-state.ts";
import { planSyncEnv } from "../core/sync-env-plan.ts";
import { parseArgs } from "./args.ts";
import { executePlan } from "./execute.ts";
import { confirm as realConfirm, printPlan } from "./plan-ui.ts";
import { resolveSlotArg } from "./slot-arg.ts";

export interface SyncEnvCommandOptions {
  gather?: (project: ProjectConfig, opts?: GatherOptions) => Promise<SlotState[]>;
  withLock?: <T>(poolDir: string, fn: () => Promise<T>) => Promise<T>;
  confirm?: (question?: string) => Promise<boolean>;
  execute?: (steps: PlanStep[]) => Promise<void>;
  readSlotFileTemplates?: (project: ProjectConfig, vars: SlotFileSrcVars) => Promise<SlotFileTemplate[]>;
}

export async function runSyncEnv(
  argv: string[],
  config: WtmConfig,
  cwd: string,
  opts: SyncEnvCommandOptions = {},
): Promise<number> {
  const gather = opts.gather ?? gatherProjectSlots;
  const withLock = opts.withLock ?? realWithLock;
  const confirm = opts.confirm ?? realConfirm;
  const execute = opts.execute ?? executePlan;
  const readTemplates = opts.readSlotFileTemplates ?? realReadSlotFileTemplates;

  const args = parseArgs(argv, ["-y", "--yes"]);
  if (args.positional.length > 1) {
    throw new WtmError(`wtm sync-env takes at most one argument (got ${args.positional.length})`);
  }
  const arg = args.positional[0];
  const skipConfirm = args.flags.has("-y") || args.flags.has("--yes");

  const projectName = resolveProjectName(cwd, config, args.project);
  const project = config.projects[projectName]!;

  return await withLock(project.poolDir, async () => {
    const states = await gather(project);
    // A slot whose worktree dir doesn't exist yet reads `dirty: undefined`
    // (see slot-state.ts). Copying env files into it would create a plain
    // directory at the slot path, which later breaks `git worktree add`
    // (it refuses on an existing non-empty dir) — so an explicit
    // nonexistent target is a refusal, and the default sweep skips them
    // (they're always FREE anyway; the extra check keeps that invariant
    // load-bearing here rather than incidental).
    let targets: SlotState[];
    if (arg !== undefined) {
      const target = resolveSlotArg(project, states, arg);
      if (target.dirty === undefined) {
        throw new WtmError(
          `slot-${target.slot}'s worktree doesn't exist yet — nothing to sync (it's created on 'wtm new')`,
        );
      }
      targets = [target];
    } else {
      targets = states.filter((s) => s.slot !== "main" && s.state !== "FREE" && s.dirty !== undefined);
    }

    // slot_files srcs can be per-slot template files, so gather each
    // target's set before planning — a missing resolved src is a plan-time
    // refusal per spec, and the pure planner can't read files itself.
    let slotFileTemplates: Map<number, SlotFileTemplate[]> | undefined;
    if ((project.slotFiles ?? []).length > 0) {
      slotFileTemplates = new Map();
      for (const t of targets) {
        if (t.slot === "main") continue;
        slotFileTemplates.set(t.slot, await readTemplates(project, { slot: t.slot, port: t.port }));
      }
    }

    const plan = planSyncEnv(project, targets, slotFileTemplates);

    if (plan.steps.length === 0) {
      console.log("Nothing to sync.");
      return 0;
    }
    const title = `wtm sync-env (slot${plan.slots.length === 1 ? "" : "s"}: ${plan.slots.join(", ")})`;
    printPlan(title, plan.steps, []);
    if (!skipConfirm && !(await confirm())) {
      console.log("Aborted.");
      return 1;
    }

    await execute(plan.steps);
    const what = slotFileTemplates === undefined ? "env files refreshed" : "env files refreshed and slot_files re-stamped";
    console.log(`${what} for slot(s): ${plan.slots.join(", ")}.`);
    return 0;
  });
}
