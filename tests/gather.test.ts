import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  gatherProjectSlots,
  gitStatusPorcelain,
  isDirty,
  isNoPrFoundError,
  listWorktrees,
  slotPath,
} from "../src/core/gather.ts";
import { parseWorktreePorcelain } from "../src/core/worktree.ts";
import { WtmError } from "../src/core/errors.ts";
import type { ProjectConfig } from "../src/core/config.ts";
import type { PrLookup } from "../src/core/slot-state.ts";

/** Fixture repos are real `git init`-ed checkouts + `git worktree add`
 * worktrees in a temp dir — never a live project checkout, per the build
 * plan. `gh` is never shelled out to: every gather call injects a fake
 * `lookupPr`. */

async function git(cwd: string, ...args: string[]): Promise<void> {
  const result = await Bun.$`git -C ${cwd} ${args}`.quiet().nothrow();
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} (in ${cwd}) failed: ${result.stderr.toString()}`);
  }
}

function baseProjectConfig(overrides: Partial<ProjectConfig>): ProjectConfig {
  return {
    name: "fixture",
    repo: "",
    poolDir: "",
    poolMax: 1,
    portBase: 4000,
    mainPort: 3000,
    defaultRef: "main",
    ticketRe: "issue-([0-9]+)",
    envFiles: [],
    setupCmd: "true",
    doctorUrls: [],
    doctorEnv: { file: ".env", var: "X" },
    ...overrides,
  };
}

describe("gatherProjectSlots (fixture git repos)", () => {
  let tmp: string;
  let repo: string;
  let poolDir: string;
  let project: ProjectConfig;

  beforeAll(async () => {
    tmp = await realpath(await mkdtemp(join(tmpdir(), "wtm-gather-test-")));
    repo = join(tmp, "repo");
    poolDir = join(tmp, "worktrees");
    await mkdir(repo, { recursive: true });
    await mkdir(poolDir, { recursive: true });

    await git(repo, "init", "-q", "-b", "main");
    await git(repo, "config", "user.email", "test@example.com");
    await git(repo, "config", "user.name", "Test");
    await writeFile(join(repo, "README.md"), "hello\n");
    await git(repo, "add", "README.md");
    await git(repo, "commit", "-q", "-m", "initial");

    project = baseProjectConfig({ repo, poolDir, poolMax: 6 });

    // slot-1: FREE — detached at main, clean, no claim.
    await git(repo, "worktree", "add", "-q", "--detach", slotPath(project, 1), "main");

    // slot-2: CLAIMED — detached at main, clean, .wtm-claim present.
    await git(repo, "worktree", "add", "-q", "--detach", slotPath(project, 2), "main");
    await writeFile(
      join(slotPath(project, 2), ".wtm-claim"),
      JSON.stringify({ ticket: "17", claimedAt: "2026-07-01T00:00:00.000Z" }),
    );

    // slot-3: BUSY — a branch is checked out.
    await git(repo, "worktree", "add", "-q", "-b", "dev/issue-333-polish", slotPath(project, 3), "main");

    // slot-4: MERGED once the injected PR lookup says so — also carries a
    // stale claim file to exercise the cleanup-on-observed-branch rule.
    await git(repo, "worktree", "add", "-q", "-b", "dev/issue-334-cleanup", slotPath(project, 4), "main");
    await writeFile(
      join(slotPath(project, 4), ".wtm-claim"),
      JSON.stringify({ ticket: "334", claimedAt: "2026-07-01T00:00:00.000Z" }),
    );

    // slot-5: DIRTY-FREE — detached at main with an uncommitted file.
    await git(repo, "worktree", "add", "-q", "--detach", slotPath(project, 5), "main");
    await writeFile(join(slotPath(project, 5), "scratch.txt"), "wip\n");

    // slot-6: left absent entirely — pool growth headroom, should read FREE.

    // Main checkout: switch off `main` onto its own feature branch so the
    // main-checkout row exercises BUSY too, per the spec's example table.
    await git(repo, "checkout", "-q", "-b", "dev/issue-213-routing");
  });

  afterAll(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  function fakeLookup(prByBranch: Record<string, PrLookup>) {
    return async (_worktreePath: string, branch: string): Promise<PrLookup> => {
      return prByBranch[branch] ?? { kind: "unknown" };
    };
  }

  test("git worktree list --porcelain reports every real worktree", async () => {
    const entries = await listWorktrees(repo);
    // main + 5 created worktrees (slot-6 was never created).
    expect(entries).toHaveLength(6);
    const parsedAgain = parseWorktreePorcelain(
      (await Bun.$`git -C ${repo} worktree list --porcelain`.quiet()).stdout.toString(),
    );
    expect(parsedAgain).toEqual(entries);
  });

  test("derives every state-table row end-to-end from real git facts", async () => {
    const states = await gatherProjectSlots(project, {
      lookupPr: fakeLookup({
        "dev/issue-333-polish": { kind: "known", number: 141, state: "OPEN" },
        "dev/issue-334-cleanup": { kind: "known", number: 142, state: "MERGED" },
        "dev/issue-213-routing": { kind: "unknown" },
      }),
    });

    const bySlot = new Map(states.map((s) => [s.slot, s]));

    expect(bySlot.get(1)?.state).toBe("FREE");
    expect(bySlot.get(1)?.dirty).toBe(false);

    expect(bySlot.get(2)?.state).toBe("CLAIMED");
    expect(bySlot.get(2)?.ticket).toBe("17");

    expect(bySlot.get(3)?.state).toBe("BUSY");
    expect(bySlot.get(3)?.ticket).toBe("333");
    expect(bySlot.get(3)?.pr).toEqual({ kind: "known", number: 141, state: "OPEN" });

    expect(bySlot.get(4)?.state).toBe("MERGED");
    expect(bySlot.get(4)?.ticket).toBe("334");

    expect(bySlot.get(5)?.state).toBe("DIRTY-FREE");
    expect(bySlot.get(5)?.dirty).toBe(true);

    expect(bySlot.get(6)?.state).toBe("FREE");
    expect(bySlot.get(6)?.dirty).toBeUndefined();

    const main = bySlot.get("main");
    expect(main?.state).toBe("BUSY");
    expect(main?.ticket).toBe("213");
    expect(main?.port).toBe(3000);
    expect(main?.pr).toEqual({ kind: "unknown" });
  });

  test("deletes the stale .wtm-claim file the first time its branch is observed checked out", async () => {
    const claimPath = join(slotPath(project, 4), ".wtm-claim");
    // Re-create it in case a prior test run already cleared it away.
    await writeFile(claimPath, JSON.stringify({ ticket: "334", claimedAt: "2026-07-01T00:00:00.000Z" }));
    expect(existsSync(claimPath)).toBe(true);

    await gatherProjectSlots(project, {
      lookupPr: fakeLookup({ "dev/issue-334-cleanup": { kind: "known", number: 142, state: "MERGED" } }),
    });

    expect(existsSync(claimPath)).toBe(false);

    // slot-2's claim is untouched — its branch was never cut.
    expect(existsSync(join(slotPath(project, 2), ".wtm-claim"))).toBe(true);
  });

  test("a lookupPr that actually throws still degrades to unknown ('?' in the PR column) instead of rejecting gatherProjectSlots", async () => {
    // No try/catch here on purpose: `gatherProjectSlots` itself must guard
    // the injected lookup (it's on an unguarded Promise.all internally), not
    // the caller/test. A throwing lookup used to reject the whole gather.
    const throwingLookup = async (): Promise<PrLookup> => {
      throw new Error("network unreachable");
    };
    const states = await gatherProjectSlots(project, { lookupPr: throwingLookup });
    const slot3 = states.find((s) => s.slot === 3);
    expect(slot3?.state).toBe("BUSY");
    expect(slot3?.pr).toEqual({ kind: "unknown" });
  });

  test("a PrLookup of kind 'none' (gh: no PR for this branch) is distinct from 'unknown' and still reads BUSY", async () => {
    const states = await gatherProjectSlots(project, {
      lookupPr: fakeLookup({ "dev/issue-333-polish": { kind: "none" } }),
    });
    const slot3 = states.find((s) => s.slot === 3);
    expect(slot3?.state).toBe("BUSY");
    expect(slot3?.pr).toEqual({ kind: "none" });
  });
});

describe("isDirty", () => {
  test("throws WtmError when git itself fails (not a worktree)", async () => {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), "wtm-isdirty-test-")));
    try {
      await expect(isDirty(tmp)).rejects.toThrow(WtmError);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("isDirty / gitStatusPorcelain and the untracked .wtm-claim exclusion", () => {
  // Adoption is config-only ("adding a project must never require touching
  // the code"), so a project's real repo may not gitignore `.wtm-claim` even
  // though the spec calls it "gitignored". A CLAIMED slot (claim written,
  // branch not yet cut) leaves it untracked — it must never count as dirty,
  // nor show up in a --force discard listing.
  let tmp: string;
  let repo: string;
  let worktree: string;

  beforeAll(async () => {
    tmp = await realpath(await mkdtemp(join(tmpdir(), "wtm-claim-dirty-test-")));
    repo = join(tmp, "repo");
    worktree = join(tmp, "worktree");
    await mkdir(repo, { recursive: true });

    await git(repo, "init", "-q", "-b", "main");
    await git(repo, "config", "user.email", "test@example.com");
    await git(repo, "config", "user.name", "Test");
    await writeFile(join(repo, "README.md"), "hello\n");
    await git(repo, "add", "README.md");
    await git(repo, "commit", "-q", "-m", "initial");

    await git(repo, "worktree", "add", "-q", "--detach", worktree, "main");
  });

  afterAll(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  test("a worktree whose only untracked file is .wtm-claim reads clean, not dirty", async () => {
    await writeFile(
      join(worktree, ".wtm-claim"),
      JSON.stringify({ ticket: "999", claimedAt: "2026-07-01T00:00:00.000Z" }),
    );
    expect(await isDirty(worktree)).toBe(false);
    expect((await gitStatusPorcelain(worktree)).trim()).toBe("");
  });

  test("a worktree with .wtm-claim plus another untracked file reads dirty, and the porcelain detail excludes .wtm-claim", async () => {
    await writeFile(join(worktree, "scratch.txt"), "wip\n");
    expect(await isDirty(worktree)).toBe(true);
    const detail = await gitStatusPorcelain(worktree);
    expect(detail).toContain("scratch.txt");
    expect(detail).not.toContain(".wtm-claim");
    await rm(join(worktree, "scratch.txt"));
  });
});

describe("isNoPrFoundError", () => {
  test("matches gh's real 'no pull requests found' wording, case-insensitively", () => {
    expect(isNoPrFoundError(`no pull requests found for branch "dev/issue-9-x"`)).toBe(true);
    expect(isNoPrFoundError(`No Pull Requests Found for branch "dev/issue-9-x"`)).toBe(true);
    expect(isNoPrFoundError(`No pull request found for branch "dev/issue-9-x"`)).toBe(true);
  });

  test("does not match unrelated gh failures", () => {
    expect(isNoPrFoundError("HTTP 401: Bad credentials")).toBe(false);
    expect(isNoPrFoundError("dial tcp: lookup github.com: no such host")).toBe(false);
    expect(isNoPrFoundError("")).toBe(false);
  });
});

describe("gatherProjectSlots (symlinked worktree paths)", () => {
  let tmp: string;
  let repo: string;
  let realPoolDir: string;
  let symlinkPoolDir: string;
  let project: ProjectConfig;

  beforeAll(async () => {
    tmp = await realpath(await mkdtemp(join(tmpdir(), "wtm-gather-symlink-test-")));
    repo = join(tmp, "repo");
    realPoolDir = join(tmp, "worktrees-real");
    symlinkPoolDir = join(tmp, "worktrees-link");
    await mkdir(repo, { recursive: true });
    await mkdir(realPoolDir, { recursive: true });
    await symlink(realPoolDir, symlinkPoolDir);

    await git(repo, "init", "-q", "-b", "main");
    await git(repo, "config", "user.email", "test@example.com");
    await git(repo, "config", "user.name", "Test");
    await writeFile(join(repo, "README.md"), "hello\n");
    await git(repo, "add", "README.md");
    await git(repo, "commit", "-q", "-m", "initial");

    // The worktree is added *through the symlink* — git records this exact
    // (non-canonical) path in `git worktree list --porcelain`.
    await git(repo, "worktree", "add", "-q", "-b", "dev/issue-777-symlinked", join(symlinkPoolDir, "slot-1"), "main");

    // Config's poolDir is the realpath-canonicalized form, as `loadConfig`
    // would produce via `canonicalizeIfExists` — this is exactly the
    // mismatch that used to make the slot read FREE (nonexistent).
    project = baseProjectConfig({ repo, poolDir: realPoolDir, poolMax: 1 });
  });

  afterAll(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  test("a worktree added through a symlinked pool_dir path is still matched, not FREE/nonexistent", async () => {
    const states = await gatherProjectSlots(project, { lookupPr: async () => ({ kind: "unknown" }) });
    const slot1 = states.find((s) => s.slot === 1);
    expect(slot1?.state).toBe("BUSY");
    expect(slot1?.ticket).toBe("777");
    expect(slot1?.dirty).toBe(false);

    // Sanity: the main-checkout match (also going through `canonicalizeIfExists`
    // now) still works — it would throw "main checkout not reported" if the
    // fix broke that side of the comparison.
    const main = states.find((s) => s.slot === "main");
    expect(main?.state).toBe("BUSY");
    expect(main?.branch).toBe("main");
  });
});
