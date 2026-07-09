/**
 * Pure planner for `wtm new <NN> [slug]` — implements the spec's 8 steps as
 * a `PlanStep[]` plus the handoff-block data `cli/new.ts` prints after
 * execution. Takes already-gathered `SlotState[]` (from `gather.ts`, called
 * under the pool_dir lock) and returns a plan; it never touches git/fs
 * itself, so it's testable with plain fixture data.
 */
import { join } from "node:path";
import type { ProjectConfig } from "./config.ts";
import { WtmError } from "./errors.ts";
import type { PlanStep } from "./plan.ts";
import { planSlotFileSteps, type SlotFileTemplate } from "./slot-files.ts";
import type { SlotState } from "./slot-state.ts";

export interface NewPlan {
  slot: number;
  path: string;
  steps: PlanStep[];
  /** Non-fatal call-outs surfaced above the step list before confirmation —
   * currently just "reclaiming a MERGED slot" when that path is taken. */
  warnings: string[];
  /** Printed by `cli/new.ts` after execution succeeds — step 8 of the spec
   * ("print the handoff block: slot path, port, dev-server command, and the
   * project's handoff_msg"). */
  handoff: {
    slot: number;
    path: string;
    port: number;
    ticket: string;
    slug?: string;
    handoffMsg?: string;
  };
}

/** Step 1: find the ticket already checked out or claimed anywhere — any
 * slot, or the main checkout. `SlotState.ticket` already merges both
 * branch-derived and claim-derived tickets (see `deriveSlotState`), so a
 * single equality scan covers both cases from the spec. Exported for
 * testability. */
export function findActiveTicket(states: SlotState[], ticket: string): SlotState | undefined {
  return states.find((s) => s.ticket === ticket);
}

/** The lowest-numbered FREE slot, or undefined. `states` is produced by
 * `gatherProjectSlots` in slot-number order (1..pool_max, then "main"), so
 * the first match here is already the lowest. */
export function selectFreeSlot(states: SlotState[]): (SlotState & { slot: number }) | undefined {
  return states.find((s): s is SlotState & { slot: number } => s.slot !== "main" && s.state === "FREE");
}

/** The lowest-numbered MERGED slot, or undefined — the reclaim-offer
 * candidate when no FREE slot exists. */
export function selectMergedSlot(states: SlotState[]): (SlotState & { slot: number }) | undefined {
  return states.find((s): s is SlotState & { slot: number } => s.slot !== "main" && s.state === "MERGED");
}

/** Unpushed-work facts about the MERGED reclaim candidate, fetched by
 * `cli/new.ts` (only when no FREE slot exists — see `selectFreeSlot`/
 * `selectMergedSlot` above, which the CLI uses to pre-identify the
 * candidate) the same way `cli/free.ts` fetches them, since the pure
 * planner can't shell out itself. */
export interface ReclaimInfo {
  /** Commits on the merged branch not on its upstream; `undefined` means no
   * upstream resolves. For a MERGED slot that's the *normal* post-merge
   * shape (GitHub deletes the remote branch on merge, a pruning fetch drops
   * `@{u}`), so — matching `checkFreeSafety`'s judgment of the identical
   * state — reclaim proceeds with a warning rather than refusing; only a
   * *positive* count (real local-only work) refuses. */
  unpushedCount: number | undefined;
}

/**
 * Build the plan for assigning `ticket` (and optional `slug`, carried
 * through to the handoff block only — `wtm` never cuts branches, so `slug`
 * has no other destination here) to a slot.
 *
 * Slot selection (spec step 2): lowest FREE slot; if none, the lowest
 * MERGED slot is reclaimed automatically as part of this same plan (its
 * free-equivalent steps — release the branch, delete it — are prepended)
 * rather than via a separate nested `wtm free` prompt, so the whole
 * operation is still a single print-plan-then-confirm-once flow. A dirty
 * MERGED slot — or one whose branch has unpushed commits, or whose
 * `reclaimInfo` was never supplied (unverified) — refuses instead of
 * silently discarding local work: `wtm new`'s reclaim plans a
 * `git branch -D`, so it must make the same judgments `wtm free`'s
 * `checkFreeSafety` makes on the identical state. That includes the
 * lenient case: a fetched-but-gone upstream (`reclaimInfo.unpushedCount`
 * undefined) proceeds with the same "trusting gh's merged status" warning
 * `free` prints, rather than refusing. Refusals point at `wtm free --force`
 * for the deliberate-discard path. If neither a FREE nor a MERGED slot
 * exists, refuses (pool full).
 *
 * `slotFileTemplates` is the gathered-facts input for slot_files stamping
 * (spec step 7) — read by `cli/new.ts` for the pre-identified target slot,
 * the same shape as `reclaimInfo`, since the pure planner can't read the
 * template files itself. Only required when the project configures
 * slot_files; see `planSlotFileSteps`.
 */
export function planNew(
  project: ProjectConfig,
  states: SlotState[],
  ticket: string,
  slug: string | undefined,
  reclaimInfo?: ReclaimInfo,
  slotFileTemplates?: SlotFileTemplate[],
): NewPlan {
  const active = findActiveTicket(states, ticket);
  if (active !== undefined) {
    const where = active.slot === "main" ? "the main checkout" : `slot-${active.slot}`;
    const how = active.state === "CLAIMED" ? "claimed" : "checked out";
    throw new WtmError(`ticket #${ticket} is already ${how} in ${where}`);
  }

  let target = selectFreeSlot(states);
  let reclaim = false;
  if (target === undefined) {
    target = selectMergedSlot(states);
    if (target === undefined) {
      throw new WtmError("pool is full (no FREE or MERGED slots available) — run 'wtm ls' to see current state");
    }
    if (target.dirty) {
      throw new WtmError(
        `slot-${target.slot} is MERGED but has uncommitted changes — run 'wtm free ${target.slot} --force' first, then retry 'wtm new'`,
      );
    }
    if (target.branch !== undefined) {
      if (reclaimInfo === undefined) {
        // The caller never fetched unpushed-commit facts for the candidate —
        // can't verify safety, so don't plan a `git branch -D`. `cli/new.ts`
        // always fetches when a reclaim is possible; this is the safety
        // default for any other caller.
        throw new WtmError(
          `slot-${target.slot} is MERGED but its unpushed-commit state was not verified — run 'wtm free ${target.slot}' first, then retry 'wtm new'`,
        );
      }
      if (reclaimInfo.unpushedCount !== undefined && reclaimInfo.unpushedCount > 0) {
        // Real local-only work; `wtm free` would refuse without --force on
        // this same state, so the suggested command keeps the flag.
        throw new WtmError(
          `slot-${target.slot} is MERGED but its branch has ${reclaimInfo.unpushedCount} unpushed commit(s) — run 'wtm free ${target.slot} --force' first, then retry 'wtm new'`,
        );
      }
      // unpushedCount === undefined (upstream gone) falls through: warned
      // about below, matching checkFreeSafety's post-merge-prune leniency.
    }
    reclaim = true;
  }

  const slotNumber = target.slot;
  const steps: PlanStep[] = [];
  const warnings: string[] = [];

  if (reclaim && target.branch !== undefined) {
    warnings.push(`slot-${slotNumber} is being reclaimed from a MERGED PR (was ticket #${target.ticket ?? "?"})`);
    if (reclaimInfo?.unpushedCount === undefined) {
      // Same wording checkFreeSafety uses for this state in `wtm free`.
      warnings.push(
        `slot-${slotNumber}'s upstream for '${target.branch}' is gone (likely pruned after merge); trusting gh's merged status`,
      );
    }
    steps.push({
      kind: "checkout-detach",
      path: target.path,
      ref: project.defaultRef,
      force: false,
      label: `slot-${slotNumber}: checkout ${project.defaultRef} (detached), releasing merged branch '${target.branch}'`,
    });
    steps.push({
      kind: "delete-branch",
      repoPath: project.repo,
      branch: target.branch,
      label: `slot-${slotNumber}: delete local branch '${target.branch}' (gh confirms its PR is merged)`,
    });
  }

  // A FREE slot's `dirty` field is only undefined when the worktree dir
  // doesn't exist yet (see slot-state.ts) — pool-growth headroom needing
  // `git worktree add` before anything else can happen in it.
  if (!reclaim && target.dirty === undefined) {
    steps.push({
      kind: "worktree-add",
      repoPath: project.repo,
      path: target.path,
      ref: project.defaultRef,
      label: `slot-${slotNumber}: create worktree (detached at ${project.defaultRef}) — pool growth`,
    });
  }

  steps.push({ kind: "fetch", repoPath: project.repo, label: `git fetch (refresh ${project.defaultRef})` });
  steps.push({
    kind: "checkout-detach",
    path: target.path,
    ref: project.defaultRef,
    force: false,
    label: `slot-${slotNumber}: checkout ${project.defaultRef} (detached)`,
  });
  steps.push({
    kind: "write-claim",
    path: target.path,
    ticket,
    label: `slot-${slotNumber}: write .wtm-claim (ticket #${ticket})`,
  });
  for (const file of project.envFiles) {
    steps.push({
      kind: "copy-env-file",
      fromPath: join(project.repo, file),
      toPath: join(target.path, file),
      label: `slot-${slotNumber}: refresh ${file} from the main checkout`,
    });
  }
  // Spec step 7: stamp slot_files after the env refresh, before setup_cmd.
  // The assigned ticket is known here, so {ticket} always resolves.
  steps.push(
    ...planSlotFileSteps(
      project,
      { slot: slotNumber, port: target.port, path: target.path },
      ticket,
      slotFileTemplates,
    ),
  );
  steps.push({
    kind: "run-setup",
    cwd: target.path,
    cmd: project.setupCmd,
    label: `slot-${slotNumber}: run setup_cmd ('${project.setupCmd}')`,
  });

  return {
    slot: slotNumber,
    path: target.path,
    steps,
    warnings,
    handoff: {
      slot: slotNumber,
      path: target.path,
      port: target.port,
      ticket,
      slug,
      handoffMsg: project.handoffMsg,
    },
  };
}
