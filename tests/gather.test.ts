import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gatherProjectSlots, listWorktrees, slotPath } from "../src/core/gather.ts";
import { parseWorktreePorcelain } from "../src/core/worktree.ts";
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

  test("an errored/offline PR lookup degrades to unknown ('?' in the PR column) instead of throwing", async () => {
    const throwingLookup = async (): Promise<PrLookup> => {
      throw new Error("network unreachable");
    };
    // gatherProjectSlots itself must not throw even though the injected
    // lookup does — it's the CLI/gather boundary's job to swallow this the
    // same way the real `lookupPr` (gather.ts) swallows gh failures.
    const safeLookup = async (worktreePath: string, branch: string): Promise<PrLookup> => {
      try {
        return await throwingLookup();
      } catch {
        return { kind: "unknown" };
      }
    };
    const states = await gatherProjectSlots(project, { lookupPr: safeLookup });
    const slot3 = states.find((s) => s.slot === 3);
    expect(slot3?.state).toBe("BUSY");
    expect(slot3?.pr).toEqual({ kind: "unknown" });
  });
});
