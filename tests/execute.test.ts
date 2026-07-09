import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executePlan, executeStep } from "../src/cli/execute.ts";
import { listWorktrees, readClaimFile } from "../src/core/gather.ts";
import { WtmError } from "../src/core/errors.ts";
import type { PlanStep } from "../src/core/plan.ts";

/** Fixture repos are real `git init`-ed checkouts + worktrees in a temp dir
 * — never a live project checkout, matching the rest of the test suite
 * (see tests/gather.test.ts). */
async function git(cwd: string, ...args: string[]): Promise<void> {
  const result = await Bun.$`git -C ${cwd} ${args}`.quiet().nothrow();
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} (in ${cwd}) failed: ${result.stderr.toString()}`);
  }
}

async function headSha(cwd: string): Promise<string> {
  return (await Bun.$`git -C ${cwd} rev-parse HEAD`.quiet()).stdout.toString().trim();
}

describe("executeStep (fixture git repos)", () => {
  let tmp: string;
  let repo: string;
  let poolDir: string;

  beforeAll(async () => {
    tmp = await realpath(await mkdtemp(join(tmpdir(), "wtm-execute-test-")));
    repo = join(tmp, "repo");
    poolDir = join(tmp, "worktrees");
    await mkdir(repo, { recursive: true });
    await mkdir(poolDir, { recursive: true });

    await git(repo, "init", "-q", "-b", "main");
    await git(repo, "config", "user.email", "test@example.com");
    await git(repo, "config", "user.name", "Test");
    await writeFile(join(repo, "README.md"), "hello\n");
    await mkdir(join(repo, "web"), { recursive: true });
    await writeFile(join(repo, "web", ".env"), "SECRET=1\n");
    await git(repo, "add", "README.md", "web/.env");
    await git(repo, "commit", "-q", "-m", "initial");
  });

  afterAll(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  test("fetch: delegates to `git fetch` and doesn't throw with no remote configured", async () => {
    await executeStep({ kind: "fetch", repoPath: repo, label: "fetch" });
  });

  test("worktree-add: creates a detached worktree at the given ref", async () => {
    const path = join(poolDir, "slot-1");
    await executeStep({ kind: "worktree-add", repoPath: repo, path, ref: "main", label: "add" });
    expect(existsSync(path)).toBe(true);
    const entries = await listWorktrees(repo);
    const entry = entries.find((e) => e.path === path);
    expect(entry).toBeDefined();
    expect(entry?.branch).toBeUndefined();
  });

  test("checkout-detach: moves a worktree's HEAD to a new ref, staying detached", async () => {
    const path = join(poolDir, "slot-2");
    await executeStep({ kind: "worktree-add", repoPath: repo, path, ref: "main", label: "add" });
    const before = await headSha(path);

    await writeFile(join(repo, "second.txt"), "x\n");
    await git(repo, "add", "second.txt");
    await git(repo, "commit", "-q", "-m", "second");

    await executeStep({ kind: "checkout-detach", path, ref: "main", force: false, label: "checkout" });
    const after = await headSha(path);
    expect(after).not.toBe(before);
    expect(after).toBe(await headSha(repo));

    const entries = await listWorktrees(repo);
    expect(entries.find((e) => e.path === path)?.branch).toBeUndefined();
  });

  test("checkout-detach with force: true actually discards tracked modifications and untracked files (not just moves HEAD)", async () => {
    const path = join(poolDir, "slot-2a");
    await executeStep({ kind: "worktree-add", repoPath: repo, path, ref: "main", label: "add" });

    // Dirty the worktree: a tracked-file modification plus an untracked file.
    await writeFile(join(path, "README.md"), "modified locally\n");
    await writeFile(join(path, "scratch.txt"), "wip\n");
    expect((await Bun.$`git -C ${path} status --porcelain`.quiet()).stdout.toString().trim()).not.toBe("");

    await executeStep({ kind: "checkout-detach", path, ref: "main", force: true, label: "checkout --force" });

    // Tracked file back to committed content, untracked file gone, tree clean.
    expect(await readFile(join(path, "README.md"), "utf8")).toBe("hello\n");
    expect(existsSync(join(path, "scratch.txt"))).toBe(false);
    expect((await Bun.$`git -C ${path} status --porcelain`.quiet()).stdout.toString().trim()).toBe("");
  });

  test("write-claim then remove-claim round-trips through readClaimFile", async () => {
    const path = join(poolDir, "slot-3");
    await mkdir(path, { recursive: true });

    await executeStep({ kind: "write-claim", path, ticket: "42", label: "claim" });
    const claim = await readClaimFile(path);
    expect(claim?.ticket).toBe("42");
    expect(typeof claim?.claimedAt).toBe("string");

    await executeStep({ kind: "remove-claim", path, label: "unclaim" });
    expect(await readClaimFile(path)).toBeUndefined();
  });

  test("remove-claim on a slot with no claim file is a no-op, not a throw", async () => {
    const path = join(poolDir, "slot-3");
    await executeStep({ kind: "remove-claim", path, label: "unclaim" });
  });

  test("copy-env-file: copies content and creates missing parent directories", async () => {
    const toPath = join(poolDir, "slot-4", "web", ".env");
    await executeStep({
      kind: "copy-env-file",
      fromPath: join(repo, "web", ".env"),
      toPath,
      label: "copy",
    });
    expect(await readFile(toPath, "utf8")).toBe("SECRET=1\n");
  });

  test("copy-env-file: overwrites an existing destination (drift resets on every assignment)", async () => {
    const toPath = join(poolDir, "slot-4", "web", ".env");
    await writeFile(toPath, "STALE=1\n");
    await executeStep({
      kind: "copy-env-file",
      fromPath: join(repo, "web", ".env"),
      toPath,
      label: "copy",
    });
    expect(await readFile(toPath, "utf8")).toBe("SECRET=1\n");
  });

  test("copy-env-file: a missing source is skipped (warning), not a throw", async () => {
    const toPath = join(poolDir, "slot-4", "web", ".env.local");
    const origError = console.error;
    let warned = "";
    console.error = (...args: unknown[]) => {
      warned += args.join(" ");
    };
    try {
      await executeStep({
        kind: "copy-env-file",
        fromPath: join(repo, "web", ".env.local"),
        toPath,
        label: "copy",
      });
    } finally {
      console.error = origError;
    }
    expect(existsSync(toPath)).toBe(false);
    expect(warned).toContain("skipped");
  });

  test("write-file: writes plan-time contents and creates missing parent directories", async () => {
    const path = join(poolDir, "slot-4", ".vscode", "settings.json");
    await executeStep({ kind: "write-file", path, contents: '{"title": "slot 4"}', label: "stamp" });
    expect(await readFile(path, "utf8")).toBe('{"title": "slot 4"}');
  });

  test("write-file: overwrites an existing destination (slot_files re-stamp on every assignment)", async () => {
    const path = join(poolDir, "slot-4", ".vscode", "settings.json");
    await writeFile(path, "STALE");
    await executeStep({ kind: "write-file", path, contents: "FRESH", label: "stamp" });
    expect(await readFile(path, "utf8")).toBe("FRESH");
  });

  test("run-setup: runs the shell command in the given cwd", async () => {
    const path = join(poolDir, "slot-5");
    await mkdir(path, { recursive: true });
    await executeStep({ kind: "run-setup", cwd: path, cmd: "echo hi > marker.txt", label: "setup" });
    expect(await readFile(join(path, "marker.txt"), "utf8")).toBe("hi\n");
  });

  test("run-setup: a failing command throws WtmError", async () => {
    const path = join(poolDir, "slot-5");
    await expect(executeStep({ kind: "run-setup", cwd: path, cmd: "exit 3", label: "setup" })).rejects.toThrow(
      WtmError,
    );
  });

  test("delete-branch: deletes a local branch that isn't checked out anywhere", async () => {
    await git(repo, "branch", "dev/issue-99-x", "main");
    await executeStep({ kind: "delete-branch", repoPath: repo, branch: "dev/issue-99-x", label: "del" });
    const list = await Bun.$`git -C ${repo} branch --list dev/issue-99-x`.quiet();
    expect(list.stdout.toString().trim()).toBe("");
  });

  test("delete-branch: a nonexistent branch throws WtmError (never silently succeeds)", async () => {
    await expect(
      executeStep({ kind: "delete-branch", repoPath: repo, branch: "nope/does-not-exist", label: "del" }),
    ).rejects.toThrow(WtmError);
  });

  test("worktree-remove (not forced): removes a clean worktree", async () => {
    const path = join(poolDir, "slot-6");
    await executeStep({ kind: "worktree-add", repoPath: repo, path, ref: "main", label: "add" });
    await executeStep({ kind: "worktree-remove", repoPath: repo, path, force: false, label: "remove" });
    expect(existsSync(path)).toBe(false);
  });

  test("worktree-remove (not forced): refuses a dirty worktree", async () => {
    const path = join(poolDir, "slot-7");
    await executeStep({ kind: "worktree-add", repoPath: repo, path, ref: "main", label: "add" });
    await writeFile(join(path, "dirty.txt"), "wip\n");
    await expect(
      executeStep({ kind: "worktree-remove", repoPath: repo, path, force: false, label: "remove" }),
    ).rejects.toThrow(WtmError);
    expect(existsSync(path)).toBe(true);
  });

  test("worktree-remove (forced): removes a dirty worktree anyway", async () => {
    const path = join(poolDir, "slot-7");
    await executeStep({ kind: "worktree-remove", repoPath: repo, path, force: true, label: "remove" });
    expect(existsSync(path)).toBe(false);
  });

  test("worktree-prune: clears stale bookkeeping left by an out-of-band rm -rf", async () => {
    const path = join(poolDir, "slot-8");
    await executeStep({ kind: "worktree-add", repoPath: repo, path, ref: "main", label: "add" });
    await rm(path, { recursive: true, force: true });

    const before = await listWorktrees(repo);
    expect(before.find((e) => e.path === path)?.prunable).toBe(true);

    await executeStep({ kind: "worktree-prune", repoPath: repo, label: "prune" });

    const after = await listWorktrees(repo);
    expect(after.find((e) => e.path === path)).toBeUndefined();
  });
});

describe("executePlan", () => {
  let tmp: string;
  let repo: string;

  beforeAll(async () => {
    tmp = await realpath(await mkdtemp(join(tmpdir(), "wtm-execute-plan-test-")));
    repo = join(tmp, "slot");
    await mkdir(repo, { recursive: true });
  });

  afterAll(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  test("runs steps strictly in order", async () => {
    const steps: PlanStep[] = [
      { kind: "run-setup", cwd: repo, cmd: "echo 1 > order.txt", label: "1" },
      { kind: "run-setup", cwd: repo, cmd: "echo 2 >> order.txt", label: "2" },
    ];
    await executePlan(steps);
    expect(await readFile(join(repo, "order.txt"), "utf8")).toBe("1\n2\n");
  });

  test("stops at the first failing step; later steps never run", async () => {
    const steps: PlanStep[] = [
      { kind: "run-setup", cwd: repo, cmd: "exit 1", label: "fails" },
      { kind: "run-setup", cwd: repo, cmd: "echo should-not-run > never.txt", label: "never" },
    ];
    await expect(executePlan(steps)).rejects.toThrow(WtmError);
    expect(existsSync(join(repo, "never.txt"))).toBe(false);
  });
});
