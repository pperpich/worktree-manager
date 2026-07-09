/**
 * Shared step vocabulary every mutating-command planner (`new-plan.ts`,
 * `free-plan.ts`, `sync-env-plan.ts`) emits. This is the "typed list of
 * steps" the spec's planner pattern calls for: planners build `PlanStep[]`
 * as plain data — no execution, no printing — and `cli/execute.ts` is the
 * only place that interprets a step's `kind` to actually run it. Every
 * variant carries a human-readable `label` because planners are the only
 * layer that knows *why* a step exists; `cli/` prints `label` verbatim
 * rather than re-deriving wording from the execution fields.
 */

export type PlanStep =
  | { kind: "fetch"; repoPath: string; label: string }
  | { kind: "worktree-add"; repoPath: string; path: string; ref: string; label: string }
  // `force: true` (only ever set by `planFree`'s --force path) makes
  // execution use `git checkout --force --detach` + `git clean -fd`, so a
  // "will discard uncommitted changes" warning is actually true afterward —
  // a plain (unforced) `git checkout` can otherwise carry non-conflicting
  // local modifications forward instead of discarding them, and refuses
  // outright on conflicting ones instead of erroring the way the caller
  // already checked for.
  | { kind: "checkout-detach"; path: string; ref: string; force: boolean; label: string }
  | { kind: "write-claim"; path: string; ticket: string; label: string }
  | { kind: "remove-claim"; path: string; label: string }
  | { kind: "copy-env-file"; fromPath: string; toPath: string; label: string }
  // slot_files stamping: `contents` is fully substituted at plan time (the
  // planner is the only layer that knows the slot's ticket/port/path vars —
  // see `core/slot-files.ts`), so execution is a plain overwrite-write.
  | { kind: "write-file"; path: string; contents: string; label: string }
  | { kind: "run-setup"; cwd: string; cmd: string; label: string }
  | { kind: "delete-branch"; repoPath: string; branch: string; label: string }
  | { kind: "worktree-remove"; repoPath: string; path: string; force: boolean; label: string }
  | { kind: "worktree-prune"; repoPath: string; label: string };
