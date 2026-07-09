import { describe, expect, test } from "bun:test";
import { runNew } from "../src/cli/new.ts";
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
    handoffMsg: "run /go {ticket}",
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

const freeStates: SlotState[] = [
  { slot: 1, port: 4001, path: "/pool/slot-1", state: "FREE", dirty: false, clearClaim: false },
  { slot: 2, port: 4002, path: "/pool/slot-2", state: "FREE", dirty: false, clearClaim: false },
  { slot: "main", port: 3000, path: "/repo/myapp", state: "FREE", clearClaim: false },
];

/** A `withLock` stand-in that just runs `fn` immediately — lock behavior
 * itself is covered by tests/lock.test.ts; these tests only verify command
 * orchestration. */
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

describe("runNew", () => {
  test("requires a ticket-number argument", async () => {
    await expect(runNew([], config(), "/home/tester/code/myapp", { withLock: passthroughLock })).rejects.toThrow(
      WtmError,
    );
  });

  test("rejects a non-numeric ticket argument", async () => {
    await expect(
      runNew(["abc"], config(), "/home/tester/code/myapp", { withLock: passthroughLock }),
    ).rejects.toThrow(WtmError);
  });

  test("rejects more than 2 positional arguments", async () => {
    await expect(
      runNew(["42", "slug", "extra"], config(), "/home/tester/code/myapp", { withLock: passthroughLock }),
    ).rejects.toThrow(WtmError);
  });

  test("prints the plan, asks for confirmation, executes on yes, and prints the handoff block", async () => {
    let confirmed = false;
    let executedSteps: PlanStep[] = [];
    const { code, out } = await captureOutput(() =>
      runNew(["42", "polish"], config(), "/home/tester/code/myapp", {
        withLock: passthroughLock,
        gather: async () => freeStates,
        confirm: async () => {
          confirmed = true;
          return true;
        },
        execute: async (steps) => {
          executedSteps = steps;
        },
      }),
    );
    expect(code).toBe(0);
    expect(confirmed).toBe(true);
    expect(executedSteps.length).toBeGreaterThan(0);
    expect(out).toContain("slot-1");
    expect(out).toContain("#42");
    expect(out).toContain("run /go 42");
  });

  test("declining confirmation aborts without executing, exit code 1", async () => {
    let executed = false;
    const { code, out } = await captureOutput(() =>
      runNew(["42"], config(), "/home/tester/code/myapp", {
        withLock: passthroughLock,
        gather: async () => freeStates,
        confirm: async () => false,
        execute: async () => {
          executed = true;
        },
      }),
    );
    expect(code).toBe(1);
    expect(executed).toBe(false);
    expect(out).toContain("Aborted");
  });

  test("-y skips the confirmation prompt entirely", async () => {
    let confirmCalled = false;
    const { code } = await captureOutput(() =>
      runNew(["42", "-y"], config(), "/home/tester/code/myapp", {
        withLock: passthroughLock,
        gather: async () => freeStates,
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

  test("--yes is accepted as a long-form alias", async () => {
    const { code } = await captureOutput(() =>
      runNew(["42", "--yes"], config(), "/home/tester/code/myapp", {
        withLock: passthroughLock,
        gather: async () => freeStates,
        execute: async () => {},
      }),
    );
    expect(code).toBe(0);
  });

  test("a planning refusal (ticket already active) propagates as WtmError before any lock work completes", async () => {
    const busyStates: SlotState[] = [
      { slot: 1, port: 4001, path: "/pool/slot-1", state: "BUSY", ticket: "42", branch: "dev/issue-42-x", dirty: false, clearClaim: false },
    ];
    await expect(
      runNew(["42"], config(), "/home/tester/code/myapp", {
        withLock: passthroughLock,
        gather: async () => busyStates,
      }),
    ).rejects.toThrow(WtmError);
  });

  test("MERGED reclaim: fetches the candidate's unpushed count and reclaims when it's 0", async () => {
    const mergedOnly: SlotState[] = [
      {
        slot: 1,
        port: 4001,
        path: "/pool/slot-1",
        state: "MERGED",
        ticket: "17",
        branch: "dev/issue-17-x",
        dirty: false,
        pr: { kind: "known", number: 5, state: "MERGED" },
        clearClaim: false,
      },
    ];
    const checkedPaths: string[] = [];
    const { code } = await captureOutput(() =>
      runNew(["42", "-y"], config(), "/home/tester/code/myapp", {
        withLock: passthroughLock,
        gather: async () => mergedOnly,
        execute: async () => {},
        unpushedCommitCount: async (path) => {
          checkedPaths.push(path);
          return 0;
        },
      }),
    );
    expect(code).toBe(0);
    expect(checkedPaths).toEqual(["/pool/slot-1"]);
  });

  test("MERGED reclaim: refuses when the candidate has unpushed commits", async () => {
    const mergedOnly: SlotState[] = [
      {
        slot: 1,
        port: 4001,
        path: "/pool/slot-1",
        state: "MERGED",
        ticket: "17",
        branch: "dev/issue-17-x",
        dirty: false,
        pr: { kind: "known", number: 5, state: "MERGED" },
        clearClaim: false,
      },
    ];
    await expect(
      runNew(["42", "-y"], config(), "/home/tester/code/myapp", {
        withLock: passthroughLock,
        gather: async () => mergedOnly,
        execute: async () => {},
        unpushedCommitCount: async () => 3,
      }),
    ).rejects.toThrow(WtmError);
  });

  test("a FREE slot available: never bothers checking unpushed counts", async () => {
    let checked = false;
    await captureOutput(() =>
      runNew(["42", "-y"], config(), "/home/tester/code/myapp", {
        withLock: passthroughLock,
        gather: async () => freeStates,
        execute: async () => {},
        unpushedCommitCount: async () => {
          checked = true;
          return 0;
        },
      }),
    );
    expect(checked).toBe(false);
  });

  test("passes the pool_dir (not repo) to withLock", async () => {
    const seenPoolDirs: string[] = [];
    await runNew(["42", "-y"], config(), "/home/tester/code/myapp", {
      withLock: async (poolDir, fn) => {
        seenPoolDirs.push(poolDir);
        return fn();
      },
      gather: async () => freeStates,
      execute: async () => {},
    });
    expect(seenPoolDirs).toEqual(["/home/tester/code/worktrees"]);
  });

  test("slot_files configured: reads templates for the pre-identified target slot and stamps them", async () => {
    const withSlotFiles: WtmConfig = {
      projects: {
        myapp: project({
          name: "myapp",
          repo: "/home/tester/code/myapp",
          poolDir: "/home/tester/code/worktrees",
          slotFiles: [{ path: ".vscode/settings.json", src: "/tpl/vscode-{slot}.json" }],
        }),
      },
    };
    const seenVars: { slot: number; port: number }[] = [];
    let executedSteps: PlanStep[] = [];
    await captureOutput(() =>
      runNew(["42", "-y"], withSlotFiles, "/home/tester/code/myapp", {
        withLock: passthroughLock,
        gather: async () => freeStates,
        execute: async (steps) => {
          executedSteps = steps;
        },
        readSlotFileTemplates: async (_p, vars) => {
          seenVars.push(vars);
          return [{ path: ".vscode/settings.json", src: `/tpl/vscode-${vars.slot}.json`, contents: "#{ticket}" }];
        },
      }),
    );
    // slot-1 is the lowest FREE slot — the same target planNew selects.
    expect(seenVars).toEqual([{ slot: 1, port: 4001 }]);
    const stamp = executedSteps.find((s) => s.kind === "write-file");
    expect(stamp?.kind === "write-file" && stamp.path).toBe("/pool/slot-1/.vscode/settings.json");
    expect(stamp?.kind === "write-file" && stamp.contents).toBe("#42");
  });

  test("no slot_files configured: never calls the template reader", async () => {
    let read = false;
    await captureOutput(() =>
      runNew(["42", "-y"], config(), "/home/tester/code/myapp", {
        withLock: passthroughLock,
        gather: async () => freeStates,
        execute: async () => {},
        readSlotFileTemplates: async () => {
          read = true;
          return [];
        },
      }),
    );
    expect(read).toBe(false);
  });
});
