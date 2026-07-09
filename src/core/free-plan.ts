/**
 * Pure planners for `wtm free <slot|NN>` and `wtm rm <slot|NN>` — they share
 * the same safety checks (spec: "same safety checks as free, then git
 * worktree remove + git worktree prune"), so `checkFreeSafety` is the one
 * place that logic lives. Like `new-plan.ts`, these take already-gathered
 * `SlotState` plus a few detail strings the impure `gather.ts` layer fetched
 * ad hoc (raw dirty status, unpushed commit list) — fetching those requires
 * a subprocess call, which a pure planner must not make itself, but the
 * planner still needs the text to print "exactly what will be discarded".
 */
import type { ProjectConfig } from "./config.ts";
import { WtmError } from "./errors.ts";
import type { PlanStep } from "./plan.ts";
import type { SlotState } from "./slot-state.ts";

export interface FreeSafetyOptions {
  force: boolean;
  /** Raw `git status --porcelain` output; only needed (and only fetched by
   * the caller) when `target.dirty` is true. */
  dirtyDetail?: string;
  /** Commits on HEAD not on the branch's upstream; `undefined` means no
   * upstream configured at all — treated the same as "has unpushed commits". */
  unpushedCount?: number;
  /** Oneline subjects of those commits, for the --force discard message. */
  unpushedCommits?: string[];
}

export interface FreePlan {
  slot: number;
  path: string;
  steps: PlanStep[];
  warnings: string[];
}

function indent(text: string): string {
  return text
    .split("\n")
    .filter((l) => l.length > 0)
    .map((l) => `    ${l}`)
    .join("\n");
}

/** Refuse (throw `WtmError`) on dirty tree or unpushed commits unless
 * `force`; otherwise return the warnings to surface above the confirmation
 * prompt — "prints exactly what will be discarded" (spec) plus the
 * PR-not-merged / offline call-out. Shared by `planFree` and `planRm`. */
function checkFreeSafety(target: SlotState, opts: FreeSafetyOptions): string[] {
  const isDirty = target.dirty === true;
  // MERGED + no resolvable upstream is the *normal* post-merge shape, not a
  // safety problem: GitHub deletes the remote branch on merge and a pruning
  // fetch drops `@{u}` locally, while `gh` has already answered
  // authoritatively that the PR merged. Downgrade that one case to a
  // warning (below) instead of a refusal; a resolvable upstream with a
  // *positive* unpushed count is real local-only work and still refuses
  // even on a MERGED slot.
  const mergedUpstreamGone =
    target.state === "MERGED" && target.branch !== undefined && opts.unpushedCount === undefined;
  const hasUnpushed =
    target.branch !== undefined &&
    !mergedUpstreamGone &&
    (opts.unpushedCount === undefined || opts.unpushedCount > 0);

  if ((isDirty || hasUnpushed) && !opts.force) {
    const reasons: string[] = [];
    if (isDirty) reasons.push("has uncommitted changes");
    if (hasUnpushed) {
      reasons.push(
        opts.unpushedCount === undefined
          ? "has no upstream configured for its branch (local commits have no remote copy)"
          : `has ${opts.unpushedCount} unpushed commit(s)`,
      );
    }
    throw new WtmError(`slot-${target.slot} ${reasons.join(" and ")} — refusing without --force`);
  }

  const warnings: string[] = [];
  if (isDirty && opts.force) {
    warnings.push(
      `--force: will discard uncommitted changes in slot-${target.slot}:\n${indent(opts.dirtyDetail ?? "(detail unavailable)")}`,
    );
  }
  if (hasUnpushed && opts.force) {
    warnings.push(
      opts.unpushedCount === undefined
        ? `--force: slot-${target.slot}'s branch has no upstream — its local commits will become unreachable`
        : `--force: will discard ${opts.unpushedCount} unpushed commit(s) on slot-${target.slot}:\n${indent((opts.unpushedCommits ?? []).join("\n"))}`,
    );
  }

  if (mergedUpstreamGone) {
    warnings.push(
      `slot-${target.slot}'s upstream for '${target.branch}' is gone (likely pruned after merge); trusting gh's merged status`,
    );
  }

  if (target.branch !== undefined && target.state !== "MERGED") {
    warnings.push(
      target.pr?.kind === "unknown"
        ? `offline — PR state unknown for slot-${target.slot} ('${target.branch}'); local branch will be kept`
        : `slot-${target.slot}'s PR is not merged; local branch '${target.branch}' will be kept, not deleted`,
    );
  }

  return warnings;
}

/** Asserts `target` is a freeable pool slot (not the main checkout, not
 * already FREE) and narrows `target.slot` to `number` for the rest of the
 * calling function. */
function assertFreeable(target: SlotState): asserts target is SlotState & { slot: number } {
  if (target.slot === "main") {
    throw new WtmError("cannot free/remove the main checkout — it isn't a pool slot");
  }
  if (target.state === "FREE") {
    throw new WtmError(`slot-${target.slot} is already FREE`);
  }
}

/**
 * `wtm free`: detach-checkout `default_ref`, drop the claim file (a no-op
 * execute-time if none is present), and delete the local branch *only* when
 * `gh` confirmed its PR merged — never an unguarded `-D`, never `-d`
 * (spec: squash merges mean git itself can never tell the branch is merged).
 */
export function planFree(project: ProjectConfig, target: SlotState, opts: FreeSafetyOptions): FreePlan {
  assertFreeable(target);
  const warnings = checkFreeSafety(target, opts);
  warnings.push(`remember to update any external planning board/lease for slot-${target.slot} — wtm never writes it`);

  const steps: PlanStep[] = [
    {
      kind: "checkout-detach",
      path: target.path,
      ref: project.defaultRef,
      // Forced + followed by `git clean -fd` at execute time when --force
      // was given, so the "will discard uncommitted changes" warning above
      // is actually true afterward — see plan.ts's doc comment on this field.
      force: opts.force,
      label: `slot-${target.slot}: checkout ${project.defaultRef} (detached)`,
    },
    {
      kind: "remove-claim",
      path: target.path,
      label: `slot-${target.slot}: remove .wtm-claim (if present)`,
    },
  ];
  if (target.state === "MERGED" && target.branch !== undefined) {
    steps.push({
      kind: "delete-branch",
      repoPath: project.repo,
      branch: target.branch,
      label: `slot-${target.slot}: delete local branch '${target.branch}' (gh confirms its PR is merged)`,
    });
  }

  return { slot: target.slot, path: target.path, steps, warnings };
}

/**
 * `wtm rm`: same safety checks as `planFree`, then actually delete the
 * worktree directory (`git worktree remove`) and prune stale
 * `.git/worktrees` bookkeeping. Branch deletion (when merged) runs against
 * `project.repo`, not the about-to-be-removed slot path, and after the
 * worktree is gone — `git worktree remove` itself releases the checked-out
 * branch, so there's no separate "checkout detach first" step here the way
 * `planFree` needs one.
 */
export function planRm(project: ProjectConfig, target: SlotState, opts: FreeSafetyOptions): FreePlan {
  assertFreeable(target);
  const warnings = checkFreeSafety(target, opts);
  warnings.push(`remember to update any external planning board/lease for slot-${target.slot} — wtm never writes it`);

  const steps: PlanStep[] = [
    {
      kind: "worktree-remove",
      repoPath: project.repo,
      path: target.path,
      force: opts.force || target.dirty === true,
      label: `slot-${target.slot}: git worktree remove`,
    },
  ];
  if (target.state === "MERGED" && target.branch !== undefined) {
    steps.push({
      kind: "delete-branch",
      repoPath: project.repo,
      branch: target.branch,
      label: `slot-${target.slot}: delete local branch '${target.branch}' (gh confirms its PR is merged)`,
    });
  }
  steps.push({ kind: "worktree-prune", repoPath: project.repo, label: "git worktree prune" });

  return { slot: target.slot, path: target.path, steps, warnings };
}
