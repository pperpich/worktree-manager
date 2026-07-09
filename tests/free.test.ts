import { describe, expect, test } from "bun:test";
import { runFree } from "../src/cli/free.ts";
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

const cleanBusyStates: SlotState[] = [
  {
    slot: 1,
    port: 4001,
    path: "/pool/slot-1",
    state: "BUSY",
    ticket: "42",
    branch: "dev/issue-42-x",
    dirty: false,
    pr: { kind: "known", number: 5, state: "OPEN" },
    clearClaim: false,
  },
];

const dirtyBusyStates: SlotState[] = [
  {
    slot: 1,
    port: 4001,
    path: "/pool/slot-1",
    state: "DIRTY-FREE",
    dirty: true,
    clearClaim: false,
  },
];

const baseInjected = {
  withLock: passthroughLock,
  gitStatusPorcelain: async () => " M file.txt",
  unpushedCommitCount: async () => 0,
  unpushedCommitLog: async () => [],
};

describe("runFree", () => {
  test("requires a <slot|NN> argument", async () => {
    await expect(runFree([], config(), "/home/tester/code/myapp", { withLock: passthroughLock })).rejects.toThrow(
      WtmError,
    );
  });

  test("resolves by ticket number, prints the plan, confirms, and executes", async () => {
    let executedSteps: PlanStep[] = [];
    const { code, out } = await captureOutput(() =>
      runFree(["42"], config(), "/home/tester/code/myapp", {
        ...baseInjected,
        gather: async () => cleanBusyStates,
        confirm: async () => true,
        execute: async (steps) => {
          executedSteps = steps;
        },
      }),
    );
    expect(code).toBe(0);
    expect(executedSteps.some((s) => s.kind === "checkout-detach")).toBe(true);
    expect(out).toContain("slot-1");
    expect(out).toContain("FREE");
  });

  test("resolves by literal slot number too", async () => {
    const { code } = await captureOutput(() =>
      runFree(["1"], config(), "/home/tester/code/myapp", {
        ...baseInjected,
        gather: async () => cleanBusyStates,
        confirm: async () => true,
        execute: async () => {},
      }),
    );
    expect(code).toBe(0);
  });

  test("dirty tree without --force: refuses (WtmError), execute never called", async () => {
    let executed = false;
    await expect(
      runFree(["1"], config(), "/home/tester/code/myapp", {
        ...baseInjected,
        gather: async () => dirtyBusyStates,
        execute: async () => {
          executed = true;
        },
      }),
    ).rejects.toThrow(WtmError);
    expect(executed).toBe(false);
  });

  test("dirty tree with --force: warns, confirms once, and executes", async () => {
    let confirmCount = 0;
    const { code, out } = await captureOutput(() =>
      runFree(["1", "--force"], config(), "/home/tester/code/myapp", {
        ...baseInjected,
        gather: async () => dirtyBusyStates,
        confirm: async () => {
          confirmCount++;
          return true;
        },
        execute: async () => {},
      }),
    );
    expect(code).toBe(0);
    expect(confirmCount).toBe(1);
    expect(out).toContain("--force");
  });

  test("declining confirmation aborts, exit code 1", async () => {
    const { code, out } = await captureOutput(() =>
      runFree(["42"], config(), "/home/tester/code/myapp", {
        ...baseInjected,
        gather: async () => cleanBusyStates,
        confirm: async () => false,
        execute: async () => {},
      }),
    );
    expect(code).toBe(1);
    expect(out).toContain("Aborted");
  });

  test("-y skips confirmation", async () => {
    let confirmCalled = false;
    const { code } = await captureOutput(() =>
      runFree(["42", "-y"], config(), "/home/tester/code/myapp", {
        ...baseInjected,
        gather: async () => cleanBusyStates,
        confirm: async () => {
          confirmCalled = true;
          return false;
        },
        execute: async () => {},
      }),
    );
    expect(code).toBe(0);
    expect(confirmCalled).toBe(false);
  });

  test("an unresolvable slot/ticket argument throws WtmError", async () => {
    await expect(
      runFree(["999"], config(), "/home/tester/code/myapp", { ...baseInjected, gather: async () => cleanBusyStates }),
    ).rejects.toThrow(WtmError);
  });

  test("cannot free the main checkout", async () => {
    const withMain: SlotState[] = [
      ...cleanBusyStates,
      { slot: "main", port: 3000, path: "/repo/myapp", state: "BUSY", ticket: "213", branch: "dev/issue-213-x", dirty: false, clearClaim: false },
    ];
    await expect(
      runFree(["213"], config(), "/home/tester/code/myapp", { ...baseInjected, gather: async () => withMain }),
    ).rejects.toThrow(WtmError);
  });
});
