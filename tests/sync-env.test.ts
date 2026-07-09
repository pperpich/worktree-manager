import { describe, expect, test } from "bun:test";
import { runSyncEnv } from "../src/cli/sync-env.ts";
import { WtmError } from "../src/core/errors.ts";
import type { PlanStep } from "../src/core/plan.ts";
import type { ProjectConfig, WtmConfig } from "../src/core/config.ts";
import type { SlotState } from "../src/core/slot-state.ts";

function project(overrides: Partial<ProjectConfig> & { name: string; repo: string; poolDir: string }): ProjectConfig {
  return {
    poolMax: 3,
    portBase: 4000,
    mainPort: 3000,
    defaultRef: "origin/main",
    ticketRe: "issue-([0-9]+)",
    envFiles: ["web/.env"],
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

const mixedStates: SlotState[] = [
  { slot: 1, port: 4001, path: "/pool/slot-1", state: "BUSY", ticket: "42", branch: "dev/issue-42-x", dirty: false, clearClaim: false },
  { slot: 2, port: 4002, path: "/pool/slot-2", state: "FREE", dirty: false, clearClaim: false },
  { slot: 3, port: 4003, path: "/pool/slot-3", state: "CLAIMED", ticket: "9", dirty: false, clearClaim: false },
  { slot: "main", port: 3000, path: "/repo/myapp", state: "BUSY", ticket: "213", branch: "dev/issue-213-x", dirty: false, clearClaim: false },
];

describe("runSyncEnv", () => {
  test("no argument: defaults to every non-FREE numbered slot, excluding main", async () => {
    let executedSteps: PlanStep[] = [];
    const { code, out } = await captureOutput(() =>
      runSyncEnv([], config(), "/home/tester/code/myapp", {
        withLock: passthroughLock,
        gather: async () => mixedStates,
        confirm: async () => true,
        execute: async (steps) => {
          executedSteps = steps;
        },
      }),
    );
    expect(code).toBe(0);
    // slot 1 (BUSY) and slot 3 (CLAIMED) get synced; slot 2 (FREE) and main don't.
    expect(executedSteps).toHaveLength(2);
    expect(executedSteps.every((s) => s.kind === "copy-env-file")).toBe(true);
    expect(out).toContain("1, 3");
  });

  test("explicit slot argument syncs only that slot", async () => {
    let executedSteps: PlanStep[] = [];
    await runSyncEnv(["42"], config(), "/home/tester/code/myapp", {
      withLock: passthroughLock,
      gather: async () => mixedStates,
      confirm: async () => true,
      execute: async (steps) => {
        executedSteps = steps;
      },
    });
    expect(executedSteps).toHaveLength(1);
    expect(executedSteps[0]?.kind === "copy-env-file" && executedSteps[0].toPath).toBe("/pool/slot-1/web/.env");
  });

  test("an unresolvable explicit slot throws WtmError", async () => {
    await expect(
      runSyncEnv(["999"], config(), "/home/tester/code/myapp", { withLock: passthroughLock, gather: async () => mixedStates }),
    ).rejects.toThrow(WtmError);
  });

  test("nothing to sync: prints a message and returns 0 without confirming", async () => {
    let confirmCalled = false;
    const allFree: SlotState[] = [{ slot: 1, port: 4001, path: "/pool/slot-1", state: "FREE", dirty: false, clearClaim: false }];
    const { code, out } = await captureOutput(() =>
      runSyncEnv([], config(), "/home/tester/code/myapp", {
        withLock: passthroughLock,
        gather: async () => allFree,
        confirm: async () => {
          confirmCalled = true;
          return true;
        },
        execute: async () => {},
      }),
    );
    expect(code).toBe(0);
    expect(confirmCalled).toBe(false);
    expect(out).toContain("Nothing to sync");
    // Exactly one message — the plan header/"(nothing to do)" line is
    // skipped entirely for an empty plan.
    expect(out).not.toContain("nothing to do");
    expect(out).not.toContain("wtm sync-env (");
  });

  test("explicitly naming a slot whose worktree doesn't exist yet refuses (would leave a plain dir that breaks worktree add)", async () => {
    // dirty undefined => worktree dir doesn't exist, per slot-state.ts.
    const withGrowthSlot: SlotState[] = [
      mixedStates[0]!,
      { slot: 2, port: 4002, path: "/pool/slot-2", state: "FREE", clearClaim: false },
    ];
    let executed = false;
    await expect(
      runSyncEnv(["2"], config(), "/home/tester/code/myapp", {
        withLock: passthroughLock,
        gather: async () => withGrowthSlot,
        execute: async () => {
          executed = true;
        },
      }),
    ).rejects.toThrow(WtmError);
    expect(executed).toBe(false);
  });

  test("the default sweep skips slots whose worktrees don't exist, even if they read non-FREE", async () => {
    // Shouldn't happen per the state table (a nonexistent worktree is always
    // FREE), but the sweep guards on existence directly rather than relying
    // on that invariant.
    const oddStates: SlotState[] = [
      { slot: 1, port: 4001, path: "/pool/slot-1", state: "BUSY", ticket: "42", branch: "dev/issue-42-x", dirty: false, clearClaim: false },
      { slot: 2, port: 4002, path: "/pool/slot-2", state: "CLAIMED", ticket: "9", clearClaim: false },
    ];
    let executedSteps: PlanStep[] = [];
    await runSyncEnv(["-y"], config(), "/home/tester/code/myapp", {
      withLock: passthroughLock,
      gather: async () => oddStates,
      execute: async (steps) => {
        executedSteps = steps;
      },
    });
    expect(executedSteps).toHaveLength(1);
    expect(executedSteps[0]?.kind === "copy-env-file" && executedSteps[0].toPath).toBe("/pool/slot-1/web/.env");
  });

  test("-y skips confirmation", async () => {
    let confirmCalled = false;
    const { code } = await captureOutput(() =>
      runSyncEnv(["-y"], config(), "/home/tester/code/myapp", {
        withLock: passthroughLock,
        gather: async () => mixedStates,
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

  test("declining confirmation aborts, exit code 1", async () => {
    const { code, out } = await captureOutput(() =>
      runSyncEnv([], config(), "/home/tester/code/myapp", {
        withLock: passthroughLock,
        gather: async () => mixedStates,
        confirm: async () => false,
        execute: async () => {},
      }),
    );
    expect(code).toBe(1);
    expect(out).toContain("Aborted");
  });

  test("rejects more than one positional argument", async () => {
    await expect(
      runSyncEnv(["1", "2"], config(), "/home/tester/code/myapp", { withLock: passthroughLock, gather: async () => mixedStates }),
    ).rejects.toThrow(WtmError);
  });

  test("slot_files configured: reads each target's templates and re-stamps, ticket from state", async () => {
    const withSlotFiles: WtmConfig = {
      projects: {
        myapp: project({
          name: "myapp",
          repo: "/home/tester/code/myapp",
          poolDir: "/home/tester/code/worktrees",
          slotFiles: [{ path: "a.txt", src: "/tpl/a-{slot}.txt" }],
        }),
      },
    };
    const seenVars: { slot: number; port: number }[] = [];
    let executedSteps: PlanStep[] = [];
    const { out } = await captureOutput(() =>
      runSyncEnv(["-y"], withSlotFiles, "/home/tester/code/myapp", {
        withLock: passthroughLock,
        gather: async () => mixedStates,
        execute: async (steps) => {
          executedSteps = steps;
        },
        readSlotFileTemplates: async (_p, vars) => {
          seenVars.push(vars);
          return [{ path: "a.txt", src: `/tpl/a-${vars.slot}.txt`, contents: "t=#{ticket}" }];
        },
      }),
    );
    // slot 1 (BUSY, ticket 42) and slot 3 (CLAIMED, ticket 9); never main.
    expect(seenVars).toEqual([
      { slot: 1, port: 4001 },
      { slot: 3, port: 4003 },
    ]);
    const stamps = executedSteps.filter((s) => s.kind === "write-file");
    expect(stamps).toHaveLength(2);
    expect(stamps[0]!.kind === "write-file" && stamps[0]!.contents).toBe("t=#42");
    expect(stamps[1]!.kind === "write-file" && stamps[1]!.contents).toBe("t=#9");
    expect(out).toContain("slot_files re-stamped");
  });

  test("no slot_files configured: never calls the template reader, message unchanged", async () => {
    let read = false;
    const { out } = await captureOutput(() =>
      runSyncEnv(["-y"], config(), "/home/tester/code/myapp", {
        withLock: passthroughLock,
        gather: async () => mixedStates,
        execute: async () => {},
        readSlotFileTemplates: async () => {
          read = true;
          return [];
        },
      }),
    );
    expect(read).toBe(false);
    expect(out).toContain("env files refreshed for slot(s)");
    expect(out).not.toContain("slot_files");
  });
});
