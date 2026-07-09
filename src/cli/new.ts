/**
 * `wtm new <NN> [slug]`: assign a ticket to a slot. Parses args, resolves
 * the project, holds the pool_dir lock across gather+plan+execute (mutating
 * commands never skip this — see `core/lock.ts`), prints the plan, confirms,
 * executes, then prints the handoff block. All the actual policy (slot
 * selection, refusals, MERGED-slot reclaim) lives in the pure
 * `core/new-plan.ts`; this file only wires it up and performs I/O.
 */
import { gatherProjectSlots, unpushedCommitCount, type GatherOptions } from "../core/gather.ts";
import type { ProjectConfig, WtmConfig } from "../core/config.ts";
import { WtmError } from "../core/errors.ts";
import { withLock as realWithLock } from "../core/lock.ts";
import { planNew, selectFreeSlot, selectMergedSlot, type NewPlan, type ReclaimInfo } from "../core/new-plan.ts";
import type { PlanStep } from "../core/plan.ts";
import { resolveProjectName } from "../core/project.ts";
import {
  readSlotFileTemplates as realReadSlotFileTemplates,
  type SlotFileSrcVars,
  type SlotFileTemplate,
} from "../core/slot-files.ts";
import type { SlotState } from "../core/slot-state.ts";
import { parseArgs } from "./args.ts";
import { executePlan } from "./execute.ts";
import { confirm as realConfirm, printPlan } from "./plan-ui.ts";

export interface NewCommandOptions {
  /** Injectable for tests, so command tests never shell out to real git/gh. */
  gather?: (project: ProjectConfig, opts?: GatherOptions) => Promise<SlotState[]>;
  withLock?: <T>(poolDir: string, fn: () => Promise<T>) => Promise<T>;
  confirm?: (question?: string) => Promise<boolean>;
  execute?: (steps: PlanStep[]) => Promise<void>;
  unpushedCommitCount?: (worktreePath: string) => Promise<number | undefined>;
  readSlotFileTemplates?: (project: ProjectConfig, vars: SlotFileSrcVars) => Promise<SlotFileTemplate[]>;
}

function printHandoff(h: NewPlan["handoff"]): void {
  console.log();
  console.log(`slot-${h.slot} assigned to ticket #${h.ticket}${h.slug !== undefined ? ` (${h.slug})` : ""}`);
  console.log(`  path: ${h.path}`);
  console.log(`  dev server: http://localhost:${h.port}`);
  if (h.handoffMsg !== undefined) {
    console.log(`  ${h.handoffMsg.replaceAll("{ticket}", h.ticket)}`);
  }
}

export async function runNew(argv: string[], config: WtmConfig, cwd: string, opts: NewCommandOptions = {}): Promise<number> {
  const gather = opts.gather ?? gatherProjectSlots;
  const withLock = opts.withLock ?? realWithLock;
  const confirm = opts.confirm ?? realConfirm;
  const execute = opts.execute ?? executePlan;
  const unpushedCount = opts.unpushedCommitCount ?? unpushedCommitCount;
  const readTemplates = opts.readSlotFileTemplates ?? realReadSlotFileTemplates;

  const args = parseArgs(argv, ["-y", "--yes"]);
  const [ticket, slug] = args.positional;
  if (ticket === undefined) {
    throw new WtmError("wtm new requires a <NN> ticket-number argument");
  }
  if (args.positional.length > 2) {
    throw new WtmError(`wtm new takes at most 2 positional arguments (NN, slug); got ${args.positional.length}`);
  }
  if (!/^[0-9]+$/.test(ticket)) {
    throw new WtmError(`wtm new's first argument must be a ticket number (got '${ticket}')`);
  }
  const skipConfirm = args.flags.has("-y") || args.flags.has("--yes");

  const projectName = resolveProjectName(cwd, config, args.project);
  const project = config.projects[projectName]!;

  return await withLock(project.poolDir, async () => {
    const states = await gather(project);

    // When the plan would reclaim a MERGED slot (no FREE slot exists), the
    // planner must apply the same unpushed-commit guard `wtm free` does
    // before it plans a `git branch -D` — pre-identify the candidate with
    // the same selectors `planNew` uses, and fetch the fact it can't fetch
    // itself (pure planners never shell out).
    const freeCandidate = selectFreeSlot(states);
    const mergedCandidate = freeCandidate === undefined ? selectMergedSlot(states) : undefined;
    let reclaimInfo: ReclaimInfo | undefined;
    if (mergedCandidate !== undefined) {
      reclaimInfo = { unpushedCount: await unpushedCount(mergedCandidate.path) };
    }

    // slot_files templates are another fact the pure planner can't read
    // itself, and their src paths can be per-slot — so gather them for the
    // same pre-identified target the reclaim guard uses. When neither
    // candidate exists, planNew refuses (pool full) before needing them.
    const candidate = freeCandidate ?? mergedCandidate;
    let slotFileTemplates: SlotFileTemplate[] | undefined;
    if (candidate !== undefined && (project.slotFiles ?? []).length > 0) {
      slotFileTemplates = await readTemplates(project, { slot: candidate.slot, port: candidate.port });
    }

    const plan = planNew(project, states, ticket, slug, reclaimInfo, slotFileTemplates);

    printPlan(`wtm new #${ticket} -> slot-${plan.slot}`, plan.steps, plan.warnings);
    if (!skipConfirm && !(await confirm())) {
      console.log("Aborted.");
      return 1;
    }

    await execute(plan.steps);
    printHandoff(plan.handoff);
    return 0;
  });
}
