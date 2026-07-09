import { describe, expect, test } from "bun:test";
import { renderOpenCmd } from "../src/core/open.ts";
import { runOpen } from "../src/cli/open.ts";
import { WtmError } from "../src/core/errors.ts";
import type { ProjectConfig, WtmConfig } from "../src/core/config.ts";
import type { SlotState } from "../src/core/slot-state.ts";

describe("renderOpenCmd", () => {
  test("substitutes {path}, {port}, and {slot}", () => {
    const cmd = renderOpenCmd("open -a Terminal {path} on {port} (slot {slot})", {
      path: "/pool/slot-1",
      port: 4001,
      slot: 1,
    });
    expect(cmd).toBe("open -a Terminal /pool/slot-1 on 4001 (slot 1)");
  });

  test("supports the main checkout's slot label", () => {
    const cmd = renderOpenCmd("{slot}", { path: "/repo/myapp", port: 3000, slot: "main" });
    expect(cmd).toBe("main");
  });

  test("substitutes every occurrence when a placeholder repeats", () => {
    const cmd = renderOpenCmd("{path} {path}", { path: "/pool/slot-1", port: 4001, slot: 1 });
    expect(cmd).toBe("/pool/slot-1 /pool/slot-1");
  });

  test("leaves unrecognized placeholders untouched", () => {
    const cmd = renderOpenCmd("{path} {unknown}", { path: "/pool/slot-1", port: 4001, slot: 1 });
    expect(cmd).toBe("/pool/slot-1 {unknown}");
  });

  test("a template with no placeholders is returned as-is", () => {
    expect(renderOpenCmd("true", { path: "/pool/slot-1", port: 4001, slot: 1 })).toBe("true");
  });
});

function project(overrides: Partial<ProjectConfig> & { name: string; repo: string; poolDir: string }): ProjectConfig {
  return {
    poolMax: 3,
    portBase: 4000,
    mainPort: 3000,
    defaultRef: "origin/main",
    ticketRe: "issue-([0-9]+)",
    envFiles: [],
    setupCmd: "true",
    ...overrides,
  };
}

function config(openCmd?: string, openCmds?: Record<string, string>): WtmConfig {
  return {
    projects: {
      myapp: project({
        name: "myapp",
        repo: "/home/tester/code/myapp",
        poolDir: "/home/tester/code/worktrees",
        openCmd,
        openCmds,
      }),
    },
  };
}

const states: SlotState[] = [
  { slot: 1, port: 4001, path: "/pool/slot-1", state: "BUSY", ticket: "333", branch: "dev/issue-333-x", dirty: false, clearClaim: false },
  { slot: 2, port: 4002, path: "/pool/slot-2", state: "FREE", clearClaim: false },
  { slot: "main", port: 3000, path: "/home/tester/code/myapp", state: "BUSY", ticket: "213", branch: "dev/issue-213-routing", dirty: false, clearClaim: false },
];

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

describe("runOpen", () => {
  test("renders and runs the open_cmd template for a slot number", async () => {
    let ranCmd: string | undefined;
    const { code, out } = await captureOutput(() =>
      runOpen(["1"], config("open -a Terminal {path}"), "/home/tester/code/myapp", {
        gather: async () => states,
        runCmd: async (cmd) => {
          ranCmd = cmd;
        },
      }),
    );
    expect(code).toBe(0);
    expect(ranCmd).toBe("open -a Terminal /pool/slot-1");
    expect(out).toContain("open -a Terminal /pool/slot-1");
  });

  test("resolves a ticket number the same way wtm path does", async () => {
    let ranCmd: string | undefined;
    await runOpen(["333"], config("echo {port}"), "/home/tester/code/myapp", {
      gather: async () => states,
      runCmd: async (cmd) => {
        ranCmd = cmd;
      },
    });
    expect(ranCmd).toBe("echo 4001");
  });

  test("resolves the main checkout via a ticket match, mirroring path.ts", async () => {
    let ranCmd: string | undefined;
    await runOpen(["213"], config("echo {slot}:{path}"), "/home/tester/code/myapp", {
      gather: async () => states,
      runCmd: async (cmd) => {
        ranCmd = cmd;
      },
    });
    expect(ranCmd).toBe("echo main:/home/tester/code/myapp");
  });

  test("errors clearly when the project has no open_cmd configured", async () => {
    await expect(
      runOpen(["1"], config(undefined), "/home/tester/code/myapp", {
        gather: async () => states,
        runCmd: async () => {},
      }),
    ).rejects.toThrow(/open_cmd/);
  });

  test("a name argument runs open_cmds.<name> instead of the default open_cmd", async () => {
    let ranCmd: string | undefined;
    await runOpen(
      ["1", "code"],
      config("open -a Terminal {path}", { code: "code {path}", browser: "open -a Browser {path}" }),
      "/home/tester/code/myapp",
      {
        gather: async () => states,
        runCmd: async (cmd) => {
          ranCmd = cmd;
        },
      },
    );
    expect(ranCmd).toBe("code /pool/slot-1");
  });

  test("an unknown name errors, listing the configured open_cmds names", async () => {
    await expect(
      runOpen(
        ["1", "nope"],
        config("open -a Terminal {path}", { code: "code {path}", browser: "open -a Browser {path}" }),
        "/home/tester/code/myapp",
        { gather: async () => states, runCmd: async () => {} },
      ),
    ).rejects.toThrow(/'code'.*'browser'|'browser'.*'code'/);
  });

  test("a bare 'wtm open' with open_cmds but no default open_cmd errors, listing names", async () => {
    await expect(
      runOpen(["1"], config(undefined, { code: "code {path}", browser: "open -a Browser {path}" }), "/home/tester/code/myapp", {
        gather: async () => states,
        runCmd: async () => {},
      }),
    ).rejects.toThrow(/'code'.*'browser'|'browser'.*'code'/);
  });

  test("neither open_cmd nor open_cmds configured mentions both keys in the error", async () => {
    await expect(
      runOpen(["1"], config(undefined, undefined), "/home/tester/code/myapp", {
        gather: async () => states,
        runCmd: async () => {},
      }),
    ).rejects.toThrow(/open_cmd.*open_cmds|open_cmds.*open_cmd/);
  });

  test("requires an argument", async () => {
    await expect(
      runOpen([], config("echo {path}"), "/home/tester/code/myapp", { gather: async () => states, runCmd: async () => {} }),
    ).rejects.toThrow(WtmError);
  });

  test("rejects three or more positional arguments", async () => {
    await expect(
      runOpen(["1", "code", "extra"], config("echo {path}"), "/home/tester/code/myapp", {
        gather: async () => states,
        runCmd: async () => {},
      }),
    ).rejects.toThrow(/at most two arguments/);
  });

  test("throws when the slot/ticket can't be resolved", async () => {
    await expect(
      runOpen(["999"], config("echo {path}"), "/home/tester/code/myapp", {
        gather: async () => states,
        runCmd: async () => {},
      }),
    ).rejects.toThrow(WtmError);
  });

  test("refuses a slot whose worktree doesn't exist yet instead of launching open_cmd at a missing dir", async () => {
    // slot-2's SlotState has dirty: undefined — the worktree dir was never
    // created (pool-growth headroom), the same contract sync-env refuses on.
    let ran = false;
    await expect(
      runOpen(["2"], config("open -a Terminal {path}"), "/home/tester/code/myapp", {
        gather: async () => states,
        runCmd: async () => {
          ran = true;
        },
      }),
    ).rejects.toThrow(/doesn't exist yet/);
    expect(ran).toBe(false);
  });

  test("-p disambiguates the project", async () => {
    const twoProjects: WtmConfig = {
      projects: {
        myapp: project({ name: "myapp", repo: "/home/tester/code/myapp", poolDir: "/home/tester/code/worktrees", openCmd: "echo myapp {path}" }),
        otherapp: project({ name: "otherapp", repo: "/home/tester/work/otherapp", poolDir: "/home/tester/work/otherapp-trees", portBase: 4100, mainPort: 3100, openCmd: "echo otherapp {path}" }),
      },
    };
    const seen: string[] = [];
    let ranCmd: string | undefined;
    await runOpen(["1", "-p", "otherapp"], twoProjects, "/home/tester/code/myapp", {
      gather: async (p) => {
        seen.push(p.name);
        return states;
      },
      runCmd: async (cmd) => {
        ranCmd = cmd;
      },
    });
    expect(seen).toEqual(["otherapp"]);
    expect(ranCmd).toBe("echo otherapp /pool/slot-1");
  });

  test("does not lock, and never calls a lock function (read-only w.r.t. the pool)", async () => {
    // runOpen's options don't even accept a withLock override — this test
    // documents that by construction: the command runs to completion with
    // only gather/runCmd injected, so there's no lock seam to bypass.
    const { code } = await captureOutput(() =>
      runOpen(["1"], config("true"), "/home/tester/code/myapp", { gather: async () => states, runCmd: async () => {} }),
    );
    expect(code).toBe(0);
  });

  test("propagates a runCmd failure (e.g. open_cmd exiting non-zero) as a WtmError", async () => {
    await expect(
      runOpen(["1"], config("false"), "/home/tester/code/myapp", {
        gather: async () => states,
        runCmd: async () => {
          throw new WtmError("open_cmd failed (exit 1): false");
        },
      }),
    ).rejects.toThrow(WtmError);
  });
});

describe("runOpen with the real (uninjected) runCmd — actually shells out, no fixture repo needed", () => {
  test("a successful open_cmd (exit 0) does not throw", async () => {
    const { code } = await captureOutput(() =>
      runOpen(["1"], config("true"), "/home/tester/code/myapp", { gather: async () => states }),
    );
    expect(code).toBe(0);
  });

  test("a failing open_cmd (non-zero exit) surfaces as a WtmError naming the command", async () => {
    await expect(
      runOpen(["1"], config("exit 7"), "/home/tester/code/myapp", { gather: async () => states }),
    ).rejects.toThrow(/exit 7/);
  });
});
