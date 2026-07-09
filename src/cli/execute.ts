/**
 * Executes a `PlanStep[]` produced by a `core/` planner. Per the spec's
 * core/CLI split ("cli/ ... executes plans"), this is the one place a
 * mutating command actually shells out or touches the filesystem beyond
 * gathering — every planner itself stays pure. Steps run strictly in order;
 * the first failure throws `WtmError` and stops execution. There is no
 * rollback: earlier steps in the same plan already happened (e.g. `fetch`
 * before a failing `run-setup`), so the thrown message says which step
 * failed and lets the user inspect/retry (often just re-running the same
 * command, since most steps are idempotent).
 */
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { deleteClaimFile, fetchMain, writeClaimFile } from "../core/gather.ts";
import { WtmError } from "../core/errors.ts";
import type { PlanStep } from "../core/plan.ts";

async function gitCmd(cwd: string, args: string[], label: string): Promise<void> {
  const result = await Bun.$`git -C ${cwd} ${args}`.quiet().nothrow();
  if (result.exitCode !== 0) {
    throw new WtmError(`${label} failed: ${result.stderr.toString().trim() || `exit code ${result.exitCode}`}`);
  }
}

export async function executeStep(step: PlanStep): Promise<void> {
  switch (step.kind) {
    case "fetch":
      await fetchMain(step.repoPath);
      return;

    case "worktree-add":
      await gitCmd(step.repoPath, ["worktree", "add", "-q", "--detach", step.path, step.ref], "git worktree add");
      return;

    case "checkout-detach": {
      const args = ["checkout", "-q", "--detach"];
      if (step.force) args.push("--force");
      args.push(step.ref);
      await gitCmd(step.path, args, "git checkout --detach");
      if (step.force) {
        // A forced checkout discards conflicting tracked modifications, but
        // never removes untracked files — clean those up too so a "will
        // discard uncommitted changes" warning is actually true afterward.
        await gitCmd(step.path, ["clean", "-fd"], "git clean");
      }
      return;
    }

    case "write-claim":
      await writeClaimFile(step.path, step.ticket);
      return;

    case "remove-claim":
      await deleteClaimFile(step.path);
      return;

    case "copy-env-file": {
      const src = Bun.file(step.fromPath);
      if (!(await src.exists())) {
        console.error(`wtm: warning: ${step.fromPath} does not exist in the main checkout — skipped`);
        return;
      }
      await mkdir(dirname(step.toPath), { recursive: true });
      await Bun.write(step.toPath, src);
      return;
    }

    case "write-file":
      // slot_files stamping — contents were fully substituted at plan time,
      // so this is a plain overwrite; the destination's parent dirs may not
      // exist yet in a fresh worktree (e.g. .vscode/), same as copy-env-file.
      await mkdir(dirname(step.path), { recursive: true });
      await Bun.write(step.path, step.contents);
      return;

    case "run-setup": {
      const result = await Bun.$`sh -c ${step.cmd}`.cwd(step.cwd).nothrow();
      if (result.exitCode !== 0) {
        throw new WtmError(`setup_cmd failed (exit ${result.exitCode}) in ${step.cwd}: ${step.cmd}`);
      }
      return;
    }

    case "delete-branch":
      await gitCmd(step.repoPath, ["branch", "-D", step.branch], "git branch -D");
      return;

    case "worktree-remove":
      await gitCmd(
        step.repoPath,
        step.force ? ["worktree", "remove", "--force", step.path] : ["worktree", "remove", step.path],
        "git worktree remove",
      );
      return;

    case "worktree-prune":
      await gitCmd(step.repoPath, ["worktree", "prune"], "git worktree prune");
      return;
  }
}

/** Run every step in `steps`, in order. Exported separately from
 * `executeStep` so commands can inject a fake at the whole-plan granularity
 * in tests, and so a future retry/dry-run mode has a single seam. */
export async function executePlan(steps: PlanStep[]): Promise<void> {
  for (const step of steps) {
    await executeStep(step);
  }
}
