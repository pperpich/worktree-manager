import { describe, expect, test } from "bun:test";
import { resolveSlotPath, runPath } from "../src/cli/path.ts";
import { WtmError } from "../src/core/errors.ts";
import type { ProjectConfig, WtmConfig } from "../src/core/config.ts";
import type { SlotState } from "../src/core/slot-state.ts";

function project(overrides: Partial<ProjectConfig> & { name: string; repo: string; poolDir: string }): ProjectConfig {
  return {
    poolMax: 3,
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
      otherapp: project({
        name: "otherapp",
        repo: "/home/tester/work/otherapp",
        poolDir: "/home/tester/work/otherapp-trees",
        portBase: 4100,
        mainPort: 3100,
      }),
    },
  };
}

const states: SlotState[] = [
  { slot: 1, port: 4001, path: "/pool/slot-1", state: "BUSY", ticket: "333", branch: "dev/issue-333-x", dirty: false, clearClaim: false },
  { slot: 2, port: 4002, path: "/pool/slot-2", state: "CLAIMED", ticket: "17", dirty: false, clearClaim: false },
  { slot: 3, port: 4003, path: "/pool/slot-3", state: "FREE", clearClaim: false },
  { slot: "main", port: 3000, path: "/repo/main", state: "BUSY", ticket: "213", branch: "dev/issue-213-routing", dirty: false, clearClaim: false },
];

describe("resolveSlotPath", () => {
  const p = config().projects.myapp!;

  test("resolves a ticket checked out on a branch", () => {
    expect(resolveSlotPath(p, states, "333")).toBe("/pool/slot-1");
  });

  test("resolves a ticket from a CLAIMED slot's .wtm-claim", () => {
    expect(resolveSlotPath(p, states, "17")).toBe("/pool/slot-2");
  });

  test("resolves a ticket checked out in the main checkout", () => {
    expect(resolveSlotPath(p, states, "213")).toBe("/repo/main");
  });

  test("falls back to a literal slot number when no ticket matches", () => {
    expect(resolveSlotPath(p, states, "3")).toBe("/pool/slot-3");
  });

  test("a ticket match takes precedence over reading the argument as a slot number", () => {
    // A slot numbered 3 already exists (FREE) in `states`; add a *different*
    // slot whose ticket happens to also be "3" and confirm the ticket match
    // wins, per resolveSlotPath's documented precedence.
    const collision: SlotState[] = [
      ...states,
      { slot: 99, port: 4099, path: "/pool/slot-99-ticket-3", state: "BUSY", ticket: "3", branch: "dev/issue-3-x", dirty: false, clearClaim: false },
    ];
    expect(resolveSlotPath(p, collision, "3")).toBe("/pool/slot-99-ticket-3");
  });

  test("throws WtmError when neither a ticket nor a valid slot number matches", () => {
    expect(() => resolveSlotPath(p, states, "999")).toThrow(WtmError);
  });

  test("throws for an out-of-range slot number", () => {
    expect(() => resolveSlotPath(p, states, "50")).toThrow(WtmError);
  });
});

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

describe("runPath", () => {
  test("prints the resolved path for a ticket number and exits 0", async () => {
    const gather = async () => states;
    const { code, out } = await captureOutput(() =>
      runPath(["333"], config(), "/home/tester/code/myapp", { gather }),
    );
    expect(code).toBe(0);
    expect(out.trim()).toBe("/pool/slot-1");
  });

  test("prints the resolved path for a bare slot number", async () => {
    const gather = async () => states;
    const { out } = await captureOutput(() => runPath(["3"], config(), "/home/tester/code/myapp", { gather }));
    expect(out.trim()).toBe("/pool/slot-3");
  });

  test("-p disambiguates the project across configured projects", async () => {
    const seen: string[] = [];
    const gather = async (p: ProjectConfig) => {
      seen.push(p.name);
      return states;
    };
    await runPath(["333", "-p", "otherapp"], config(), "/home/tester/code/myapp", { gather });
    expect(seen).toEqual(["otherapp"]);
  });

  test("requires an argument", async () => {
    const gather = async () => states;
    await expect(runPath([], config(), "/home/tester/code/myapp", { gather })).rejects.toThrow(WtmError);
  });

  test("throws when the ticket/slot can't be resolved in the project", async () => {
    const gather = async () => states;
    await expect(runPath(["999"], config(), "/home/tester/code/myapp", { gather })).rejects.toThrow(WtmError);
  });

  test("does not fall back to --all when project inference fails", async () => {
    const gather = async () => states;
    await expect(runPath(["333"], config(), "/somewhere/unrelated", { gather })).rejects.toThrow(WtmError);
  });
});
