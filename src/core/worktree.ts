/**
 * Pure parsing for `git worktree list --porcelain` output. Kept separate
 * from the `git` invocation itself (in `gather.ts`) so the parser is
 * testable with canned text — no live git required.
 */
export interface WorktreeEntry {
  /** Absolute path to the worktree, as reported by git. */
  path: string;
  /** Full SHA of the worktree's HEAD commit. */
  headSha: string;
  /** Checked-out branch name (`refs/heads/` prefix stripped); absent when
   * the worktree is at a detached HEAD. */
  branch?: string;
  bare?: boolean;
  locked?: boolean;
  prunable?: boolean;
}

/**
 * Parse the block-per-worktree, blank-line-separated porcelain format:
 *
 * ```
 * worktree /path/to/main
 * HEAD abc123...
 * branch refs/heads/main
 *
 * worktree /path/to/slot-1
 * HEAD def456...
 * detached
 * ```
 *
 * Unknown keys (e.g. future porcelain additions) are ignored rather than
 * rejected, so this stays forward-compatible with newer git versions.
 */
export function parseWorktreePorcelain(text: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = [];
  let current: Partial<WorktreeEntry> | undefined;

  const flush = () => {
    if (current?.path !== undefined && current.headSha !== undefined) {
      entries.push({
        path: current.path,
        headSha: current.headSha,
        branch: current.branch,
        bare: current.bare,
        locked: current.locked,
        prunable: current.prunable,
      });
    }
    current = undefined;
  };

  for (const rawLine of text.split("\n")) {
    const line = rawLine.trimEnd();
    if (line === "") {
      flush();
      continue;
    }
    const spaceIdx = line.indexOf(" ");
    const key = spaceIdx === -1 ? line : line.slice(0, spaceIdx);
    const value = spaceIdx === -1 ? "" : line.slice(spaceIdx + 1);

    if (key === "worktree") {
      flush();
      current = { path: value };
    } else if (current === undefined) {
      // Malformed input (a field before any "worktree" line) — ignore.
      continue;
    } else if (key === "HEAD") {
      current.headSha = value;
    } else if (key === "branch") {
      current.branch = value.replace(/^refs\/heads\//, "");
    } else if (key === "detached") {
      current.branch = undefined;
    } else if (key === "bare") {
      current.bare = true;
    } else if (key === "locked") {
      current.locked = true;
    } else if (key === "prunable") {
      current.prunable = true;
    }
  }
  flush();

  return entries;
}
