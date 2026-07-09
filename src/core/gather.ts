/**
 * The impure counterpart to `slot-state.ts` (mirrors how `config.ts` splits
 * pure `parseConfig` from impure `loadConfig`): every git/`gh` subprocess
 * call and filesystem read/write for slot-state gathering lives here. Every
 * function returns plain data — `gatherProjectSlots` is the only place that
 * calls the pure `deriveSlotState` and performs the spec's one sanctioned
 * write (deleting a stale `.wtm-claim` once its branch is observed).
 */
import { join } from "node:path";
import { canonicalizeIfExists, type ProjectConfig } from "./config.ts";
import { WtmError } from "./errors.ts";
import {
  deriveSlotState,
  type AheadBehind,
  type ClaimFile,
  type PrLookup,
  type SlotGatherInput,
  type SlotState,
  type WorktreeFacts,
} from "./slot-state.ts";
import { parseWorktreePorcelain, type WorktreeEntry } from "./worktree.ts";

const CLAIM_FILE_NAME = ".wtm-claim";

/** The exact `git status --porcelain` line for an untracked slot-root
 * `.wtm-claim` file. Filtered out of both `isDirty` and
 * `gitStatusPorcelain`: the spec calls the claim file "gitignored", but
 * adoption is config-only ("adding a project must never require touching
 * the code"), so an adopted repo may not actually ignore it — a CLAIMED
 * slot (claim written, no branch cut yet) must not read DIRTY, and a
 * `--force` free/rm must never list it as something that would be
 * discarded. Only this exact top-level entry is filtered; a same-named
 * file nested in a subdirectory (unrelated to wtm) is untouched. */
const CLAIM_FILE_PORCELAIN_LINE = `?? ${CLAIM_FILE_NAME}`;

/** Strips the untracked slot-root `.wtm-claim` line from raw
 * `git status --porcelain` output, if present. See
 * `CLAIM_FILE_PORCELAIN_LINE`. */
function filterClaimFileEntry(porcelain: string): string {
  return porcelain
    .split("\n")
    .filter((line) => line !== CLAIM_FILE_PORCELAIN_LINE)
    .join("\n");
}

/** Slot `n`'s worktree dir, e.g. `pool_dir/slot-3`. */
export function slotPath(project: ProjectConfig, n: number): string {
  return join(project.poolDir, `slot-${n}`);
}

/** `git worktree list --porcelain` in the main checkout, parsed into plain
 * entries. Throws `WtmError` if git itself fails (e.g. `project.repo` isn't
 * a git checkout at all) — that's a real config/environment problem, not a
 * "slot doesn't exist yet" case. */
export async function listWorktrees(repoPath: string): Promise<WorktreeEntry[]> {
  const result = await Bun.$`git -C ${repoPath} worktree list --porcelain`.quiet().nothrow();
  if (result.exitCode !== 0) {
    throw new WtmError(
      `'git worktree list' failed in ${repoPath}: ${result.stderr.toString().trim() || `exit code ${result.exitCode}`}`,
    );
  }
  return parseWorktreePorcelain(result.stdout.toString());
}

/** Whether `worktreePath` has uncommitted changes (tracked or untracked).
 * An untracked slot-root `.wtm-claim` (see `CLAIM_FILE_PORCELAIN_LINE`)
 * never counts — a CLAIMED slot with no branch cut yet must read clean.
 * Throws `WtmError` if git itself fails (e.g. a corrupted worktree, or a
 * `.git` file pointing nowhere) — a failure here must not silently read as
 * "clean", which could make a broken worktree look `FREE`. */
export async function isDirty(worktreePath: string): Promise<boolean> {
  const result = await Bun.$`git -C ${worktreePath} status --porcelain`.quiet().nothrow();
  if (result.exitCode !== 0) {
    throw new WtmError(
      `'git status' failed in ${worktreePath}: ${result.stderr.toString().trim() || `exit code ${result.exitCode}`}`,
    );
  }
  return filterClaimFileEntry(result.stdout.toString()).trim().length > 0;
}

/** Ahead/behind of HEAD vs `defaultRef`. Returns undefined if it can't be
 * computed (e.g. `defaultRef` hasn't been fetched locally yet) rather than
 * throwing — `ls` never fetches, so a stale/missing ref is expected, not an
 * error. */
export async function computeAheadBehind(
  worktreePath: string,
  defaultRef: string,
): Promise<AheadBehind | undefined> {
  const result = await Bun.$`git -C ${worktreePath} rev-list --left-right --count ${defaultRef}...HEAD`
    .quiet()
    .nothrow();
  if (result.exitCode !== 0) return undefined;
  const parts = result.stdout.toString().trim().split(/\s+/);
  const behind = Number(parts[0]);
  const ahead = Number(parts[1]);
  if (!Number.isFinite(behind) || !Number.isFinite(ahead)) return undefined;
  return { ahead, behind };
}

/** `git fetch` in the main checkout, for `wtm ls --fetch`. Throws
 * `WtmError` on failure (e.g. offline) — the caller decides whether that
 * should abort `ls` or degrade. */
export async function fetchMain(repoPath: string): Promise<void> {
  const result = await Bun.$`git -C ${repoPath} fetch`.quiet().nothrow();
  if (result.exitCode !== 0) {
    throw new WtmError(`git fetch failed in ${repoPath}: ${result.stderr.toString().trim() || "unknown error"}`);
  }
}

/** Read + parse `.wtm-claim` in `dirPath`. Returns undefined when absent
 * *or* malformed — a corrupt claim file degrades to "no claim" rather than
 * crashing `ls`. */
export async function readClaimFile(dirPath: string): Promise<ClaimFile | undefined> {
  const file = Bun.file(join(dirPath, CLAIM_FILE_NAME));
  if (!(await file.exists())) return undefined;
  try {
    const data = (await file.json()) as Partial<ClaimFile>;
    if (typeof data.ticket !== "string" || typeof data.claimedAt !== "string") return undefined;
    return { ticket: data.ticket, claimedAt: data.claimedAt };
  } catch {
    return undefined;
  }
}

/** Delete `.wtm-claim` in `dirPath`, ignoring "already gone". */
export async function deleteClaimFile(dirPath: string): Promise<void> {
  try {
    await Bun.file(join(dirPath, CLAIM_FILE_NAME)).delete();
  } catch {
    // Already gone, or dir vanished underneath us — nothing to clean up.
  }
}

/** Write `.wtm-claim` (ticket + timestamp) into `dirPath` — the one write
 * `wtm new` performs before any git-visible artifact (a cut branch) exists,
 * per the spec's claim-breadcrumb mechanism. `claimedAt` is injectable for
 * tests; defaults to the real current time. Grouped here with
 * `readClaimFile`/`deleteClaimFile` since all three share the claim file's
 * name and JSON shape. */
export async function writeClaimFile(
  dirPath: string,
  ticket: string,
  claimedAt: string = new Date().toISOString(),
): Promise<void> {
  const claim: ClaimFile = { ticket, claimedAt };
  await Bun.write(join(dirPath, CLAIM_FILE_NAME), JSON.stringify(claim));
}

/** Raw `git status --porcelain` text for `worktreePath` — used by `free`/`rm`
 * to show exactly what a `--force` run would discard, per spec. An
 * untracked slot-root `.wtm-claim` is filtered out (see `isDirty`) so it's
 * never listed as something `--force` would discard. Kept separate from
 * `isDirty` (which only needs the boolean) so `ls`'s gather path never pays
 * for text it doesn't use. Throws `WtmError` on git failure, matching
 * `isDirty`'s convention. */
export async function gitStatusPorcelain(worktreePath: string): Promise<string> {
  const result = await Bun.$`git -C ${worktreePath} status --porcelain`.quiet().nothrow();
  if (result.exitCode !== 0) {
    throw new WtmError(
      `'git status' failed in ${worktreePath}: ${result.stderr.toString().trim() || `exit code ${result.exitCode}`}`,
    );
  }
  return filterClaimFileEntry(result.stdout.toString());
}

/** Count of commits on HEAD not present on the branch's upstream (`@{u}`) —
 * the genuinely-unpushed work `free`/`rm` must not silently discard. Returns
 * `undefined` when there's no upstream configured at all (never fetched/
 * pushed), which callers should treat the same as "has unpushed commits":
 * there's no remote copy to fall back on either way. */
export async function unpushedCommitCount(worktreePath: string): Promise<number | undefined> {
  const upstream = await Bun.$`git -C ${worktreePath} rev-parse --abbrev-ref --symbolic-full-name @{u}`
    .quiet()
    .nothrow();
  if (upstream.exitCode !== 0) return undefined;
  const result = await Bun.$`git -C ${worktreePath} rev-list --count @{u}..HEAD`.quiet().nothrow();
  if (result.exitCode !== 0) return undefined;
  const n = Number(result.stdout.toString().trim());
  return Number.isFinite(n) ? n : undefined;
}

/** Oneline subjects of the commits `unpushedCommitCount` counts — for
 * printing exactly what a `--force` free/rm would strand. Empty when there's
 * no upstream or the lookup fails (the count already degrades the same way;
 * this just has nothing to list). */
export async function unpushedCommitLog(worktreePath: string): Promise<string[]> {
  const result = await Bun.$`git -C ${worktreePath} log --oneline @{u}..HEAD`.quiet().nothrow();
  if (result.exitCode !== 0) return [];
  return result.stdout
    .toString()
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

/** True when `gh pr view`'s stderr says — authoritatively — that no PR
 * exists for the branch, as opposed to any other failure (offline, no `gh`
 * binary, auth error, ...). Matched loosely (case-insensitive substring, gh
 * phrases it e.g. `no pull requests found for branch "foo"`) so it stays
 * robust to minor wording changes across `gh` versions. Exported purely so
 * it's unit-testable without shelling out to a real `gh`. */
export function isNoPrFoundError(stderr: string): boolean {
  return /no pull requests? found/i.test(stderr);
}

/** `gh pr view <branch> --json number,state` run from inside the worktree
 * (so `gh` infers the remote). Never throws: no `gh` binary or network
 * degrades to `{ kind: "unknown" }` (offline semantics — unknown PR state is
 * always treated as not-merged), but "no PR for this branch" is a real,
 * offline-independent answer from `gh` and is reported distinctly as
 * `{ kind: "none" }` so it doesn't render the same `?` as "can't tell". */
export async function lookupPr(worktreePath: string, branch: string): Promise<PrLookup> {
  try {
    const result = await Bun.$`gh pr view ${branch} --json number,state`.cwd(worktreePath).quiet().nothrow();
    if (result.exitCode !== 0) {
      return isNoPrFoundError(result.stderr.toString()) ? { kind: "none" } : { kind: "unknown" };
    }
    const data = JSON.parse(result.stdout.toString()) as { number?: unknown; state?: unknown };
    if (
      typeof data.number !== "number" ||
      (data.state !== "OPEN" && data.state !== "CLOSED" && data.state !== "MERGED")
    ) {
      return { kind: "unknown" };
    }
    return { kind: "known", number: data.number, state: data.state };
  } catch {
    return { kind: "unknown" };
  }
}

export interface GatherOptions {
  /** Injectable for tests so they never shell out to the real `gh`. A thrown
   * error is caught by `gatherProjectSlots` and degraded to
   * `{ kind: "unknown" }`, matching the real `lookupPr`'s never-throw
   * contract — implementations don't need their own try/catch. */
  lookupPr?: (worktreePath: string, branch: string) => Promise<PrLookup>;
}

interface GatherTarget {
  slot: number | "main";
  port: number;
  path: string;
}

/**
 * Gather every slot's `SlotState` (1..pool_max, plus the main checkout) for
 * one project: `git worktree list` once, then per-worktree git facts and
 * claim files in parallel, then `gh pr view` lookups in parallel for every
 * checked-out branch. Performs the spec's one sanctioned write — deleting a
 * `.wtm-claim` the first time its branch is observed checked out — after
 * deriving states, so callers always see already-cleaned-up state.
 */
export async function gatherProjectSlots(project: ProjectConfig, opts: GatherOptions = {}): Promise<SlotState[]> {
  const lookup = opts.lookupPr ?? lookupPr;

  const worktrees = await listWorktrees(project.repo);
  // `git worktree list` entries may have been recorded through a symlinked
  // path (e.g. a worktree added via a symlink into pool_dir); config's
  // repo/poolDir are already realpath-canonicalized by `loadConfig`. Both
  // sides of the lookup must be canonical or a symlinked worktree reads as
  // nonexistent => FREE. `canonicalizeIfExists` falls back to the raw path
  // when realpath fails, e.g. a prunable worktree whose dir is gone.
  const byPath = new Map(
    await Promise.all(worktrees.map(async (w) => [await canonicalizeIfExists(w.path), w] as const)),
  );

  const canonicalRepo = await canonicalizeIfExists(project.repo);
  if (!byPath.has(canonicalRepo)) {
    throw new WtmError(`main checkout not reported by 'git worktree list' at ${project.repo}`);
  }

  const targets: GatherTarget[] = [];
  for (let n = 1; n <= project.poolMax; n++) {
    targets.push({ slot: n, port: project.portBase + n, path: slotPath(project, n) });
  }
  targets.push({ slot: "main", port: project.mainPort, path: project.repo });

  const factsList = await Promise.all(
    targets.map(async (target) => {
      const entry = byPath.get(await canonicalizeIfExists(target.path));
      if (entry === undefined) {
        const git: WorktreeFacts = { exists: false };
        return { target, git, claim: undefined as ClaimFile | undefined };
      }
      const [dirty, aheadBehind, claim] = await Promise.all([
        isDirty(entry.path),
        computeAheadBehind(entry.path, project.defaultRef),
        readClaimFile(entry.path),
      ]);
      const git: WorktreeFacts = { exists: true, branch: entry.branch, dirty, aheadBehind };
      return { target, git, claim };
    }),
  );

  const prList = await Promise.all(
    factsList.map(async (f) => {
      if (!f.git.exists || f.git.branch === undefined) return undefined;
      try {
        return await lookup(f.target.path, f.git.branch);
      } catch {
        // Injected test lookups aren't guaranteed to honor the real
        // `lookupPr`'s never-throw contract; degrade the same way it does.
        return { kind: "unknown" } as PrLookup;
      }
    }),
  );

  const inputs: SlotGatherInput[] = factsList.map((f, i) => ({
    slot: f.target.slot,
    port: f.target.port,
    path: f.target.path,
    git: f.git,
    claim: f.claim,
    pr: prList[i],
  }));

  const states = inputs.map((input) => deriveSlotState(input, project.ticketRe));

  await Promise.all(states.filter((s) => s.clearClaim).map((s) => deleteClaimFile(s.path)));

  return states;
}
