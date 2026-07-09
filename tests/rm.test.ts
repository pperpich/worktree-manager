import { describe, expect, test } from "bun:test";
import { runRm } from "../src/cli/rm.ts";
import { WtmError } from "../src/core/errors.ts";
import type { PlanStep } from "../src/core/plan.ts";
import type { ProjectConfig, WtmConfig } from "../src/core/config.ts";
import type { SlotState } from "../src/core/slot-state.ts";

function project(overrides: Partial<ProjectConfig> & { name: string; repo: string; poolDir: string }): ProjectConfig {
  return {
    poolMax: 2,
    portBase: 4000,
    mainPort: 3000,
    defaultRef: "origin/main",
    ticketRe: "issue-([0-9]+)",
    envFiles: [],
    setupCmd: "true",
    doctorUrls: [],
    doctorEnv: { file: ".env", var: "X" },
    ...overrides,
  };
}

function config(): WtmConfig {
  return {
    projects: {
      myapp: project({ name: "myapp", repo: "/home/tester/code/myapp", poolDir: "/home/tester/code/worktrees" }),
    },
  };
}

async function passthroughLock<T>(_poolDir: string, fn: () => Promise<T>): Promise<T> {
  return fn();
}

async function captureOutput(fn: () => Promise<number>): Promise<{ code: number; out: string }> {
  const orig = console.log;
  let out = "";
  console.log = (...args: unknown[]) => {
    out += args.join(" ") + "\n";
  };
  try {
    return { code: await fn(), out };
  } finally {
    console.log = orig;
  }
}

const mergedStates: SlotState[] = [
  {
    slot: 1,
    port: 4001,
    path: "/pool/slot-1",
    state: "MERGED",
    ticket: "42",
    branch: "dev/issue-42-x",
    dirty: false,
    pr: { kind: "known", number: 5, state: "MERGED" },
    clearClaim: false,
  },
];

const baseInjected = {
  withLock: passthroughLock,
  gitStatusPorcelain: async () => "",
  unpushedCommitCount: async () => 0,
  unpushedCommitLog: async () => [],
};

describe("runRm", () => {
  test("requires a <slot|NN> argument", async () => {
    await expect(runRm([], config(), "/home/tester/code/myapp", { withLock: passthroughLock })).rejects.toThrow(
      WtmError,
    );
  });

  test("plans worktree-remove + delete-branch + worktree-prune, prints, confirms, executes", async () => {
    let executedSteps: PlanStep[] = [];
    const { code, out } = await captureOutput(() =>
      runRm(["42"], config(), "/home/tester/code/myapp", {
        ...baseInjected,
        gather: async () => mergedStates,
        confirm: async () => true,
        execute: async (steps) => {
          executedSteps = steps;
        },
      }),
    );
    expect(code).toBe(0);
    expect(executedSteps.map((s) => s.kind)).toEqual(["worktree-remove", "delete-branch", "worktree-prune"]);
    expect(out).toContain("removed from the pool");
  });

  test("declining confirmation aborts without executing", async () => {
    let executed = false;
    const { code } = await captureOutput(() =>
      runRm(["42"], config(), "/home/tester/code/myapp", {
        ...baseInjected,
        gather: async () => mergedStates,
        confirm: async () => false,
        execute: async () => {
          executed = true;
        },
      }),
    );
    expect(code).toBe(1);
    expect(executed).toBe(false);
  });

  test("--force is threaded into the worktree-remove step when the slot is dirty", async () => {
    const dirtyMerged: SlotState[] = [{ ...mergedStates[0]!, state: "MERGED", dirty: true }];
    let executedSteps: PlanStep[] = [];
    await runRm(["42", "--force"], config(), "/home/tester/code/myapp", {
      ...baseInjected,
      gather: async () => dirtyMerged,
      confirm: async () => true,
      execute: async (steps) => {
        executedSteps = steps;
      },
    });
    const removeStep = executedSteps.find((s) => s.kind === "worktree-remove");
    expect(removeStep && removeStep.kind === "worktree-remove" && removeStep.force).toBe(true);
  });

  test("dirty without --force refuses", async () => {
    const dirtyMerged: SlotState[] = [{ ...mergedStates[0]!, state: "MERGED", dirty: true }];
    await expect(
      runRm(["42"], config(), "/home/tester/code/myapp", { ...baseInjected, gather: async () => dirtyMerged }),
    ).rejects.toThrow(WtmError);
  });
});
