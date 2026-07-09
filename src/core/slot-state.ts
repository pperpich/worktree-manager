/**
 * Pure derivation of a slot's `SlotState` from already-gathered facts —
 * implements the spec's "Slot state" table exactly. No filesystem or
 * subprocess access here; `gather.ts` is the impure layer that produces the
 * `SlotGatherInput` this consumes, which is what keeps the state-table logic
 * testable without live git.
 */

export type StateKind = "FREE" | "CLAIMED" | "BUSY" | "DIRTY-FREE" | "MERGED";

export interface AheadBehind {
  /** Local commits not yet in `default_ref`. */
  ahead: number;
  /** `default_ref` commits not yet in HEAD. */
  behind: number;
}

/** Result of a `gh pr view` lookup for a checked-out branch.
 * - `known`: `gh` answered with a real PR and its state.
 * - `none`: `gh` answered authoritatively that no PR exists for the branch
 *   — a real (not degraded) result, distinct from `unknown`.
 * - `unknown`: every degraded case per spec — offline, no `gh` binary, or
 *   any other lookup failure.
 *
 * `none` and `unknown` both count as "not merged" for state derivation, but
 * render differently (`—` vs `?`) — `unknown` alone means "offline, PR
 * state unknown" per the spec's offline semantics. */
export type PrLookup =
  | { kind: "known"; number: number; state: "OPEN" | "CLOSED" | "MERGED" }
  | { kind: "none" }
  | { kind: "unknown" };

/** Parsed contents of a `.wtm-claim` file. */
export interface ClaimFile {
  ticket: string;
  claimedAt: string;
}

/** Git facts about one worktree (a numbered slot, or the main checkout),
 * gathered but not yet interpreted. `exists: false` means the slot's
 * worktree directory hasn't been created yet (headroom for pool growth);
 * every other field is meaningless in that case. */
export interface WorktreeFacts {
  exists: boolean;
  /** Absent => detached HEAD (or the worktree doesn't exist). */
  branch?: string;
  dirty?: boolean;
  /** vs the project's `default_ref`; absent if it couldn't be computed
   * (e.g. `default_ref` not present locally — never fetched yet). */
  aheadBehind?: AheadBehind;
}

export interface SlotGatherInput {
  slot: number | "main";
  port: number;
  path: string;
  git: WorktreeFacts;
  /** Present => a `.wtm-claim` file was found in the slot dir. */
  claim?: ClaimFile;
  /** Only looked up when `git.branch` is set; absent otherwise. */
  pr?: PrLookup;
}

export interface SlotState {
  slot: number | "main";
  port: number;
  path: string;
  state: StateKind;
  ticket?: string;
  branch?: string;
  pr?: PrLookup;
  /** Undefined only when the worktree dir doesn't exist yet — there's no
   * git status to report. */
  dirty?: boolean;
  aheadBehind?: AheadBehind;
  /** True when a claim file was observed alongside a checked-out branch —
   * the spec's one-time cleanup trigger ("deleted the first time any wtm
   * command observes a branch checked out in the slot"). This function only
   * *signals* it; deleting the file is the gather layer's job, keeping this
   * function side-effect-free. */
  clearClaim: boolean;
}

/** Pull the first capture group of `ticketRe` out of `branch`, or undefined
 * if it doesn't match. `ticketRe` is validated as a real regex at config
 * load time, but this stays defensive (returns undefined rather than
 * throwing) since it's on the read-only `ls`/`path` path. */
export function extractTicket(branch: string, ticketRe: string): string | undefined {
  try {
    return new RegExp(ticketRe).exec(branch)?.[1];
  } catch {
    return undefined;
  }
}

/**
 * Implements the spec's slot-state table:
 *
 * | State        | Definition                                                        |
 * |--------------|--------------------------------------------------------------------|
 * | `FREE`       | detached HEAD at (or behind) `default_ref`, clean tree, no claim   |
 * | `CLAIMED`    | detached + `.wtm-claim` present (branch not yet cut)                |
 * | `BUSY`       | a branch is checked out                                            |
 * | `DIRTY-FREE` | detached but dirty, or local commits ahead of `default_ref`        |
 * | `MERGED`     | checked-out branch's PR is merged                                  |
 *
 * A missing worktree dir (`git.exists === false`) is reported as `FREE`
 * with no further data — pool growth headroom, not yet claimed by anyone.
 */
export function deriveSlotState(input: SlotGatherInput, ticketRe: string): SlotState {
  const { slot, port, path, git, claim, pr } = input;

  if (!git.exists) {
    return { slot, port, path, state: "FREE", clearClaim: false };
  }

  const dirty = git.dirty;
  const aheadBehind = git.aheadBehind;

  if (git.branch !== undefined) {
    const merged = pr?.kind === "known" && pr.state === "MERGED";
    return {
      slot,
      port,
      path,
      state: merged ? "MERGED" : "BUSY",
      ticket: extractTicket(git.branch, ticketRe),
      branch: git.branch,
      pr,
      dirty,
      aheadBehind,
      // Branch is cut => any claim breadcrumb for this slot is now stale.
      clearClaim: claim !== undefined,
    };
  }

  // Detached HEAD from here down.
  if (claim !== undefined) {
    return {
      slot,
      port,
      path,
      state: "CLAIMED",
      ticket: claim.ticket,
      dirty,
      aheadBehind,
      clearClaim: false,
    };
  }

  const ahead = aheadBehind?.ahead ?? 0;
  if (dirty || ahead > 0) {
    return { slot, port, path, state: "DIRTY-FREE", dirty, aheadBehind, clearClaim: false };
  }

  return { slot, port, path, state: "FREE", dirty, aheadBehind, clearClaim: false };
}
