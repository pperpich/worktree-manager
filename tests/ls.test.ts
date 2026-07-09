import { describe, expect, test } from "bun:test";
import { runLs } from "../src/cli/ls.ts";
import { WtmError } from "../src/core/errors.ts";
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

const HOME = "/home/tester";

function fakeStates(projectName: string): SlotState[] {
  return [
    { slot: 1, port: 4001, path: `${HOME}/pool/${projectName}/slot-1`, state: "BUSY", ticket: "333", branch: "dev/issue-333-x", pr: { kind: "known", number: 141, state: "OPEN" }, dirty: false, aheadBehind: { ahead: 0, behind: 2 }, clearClaim: false },
    { slot: 2, port: 4002, path: `${HOME}/pool/${projectName}/slot-2`, state: "FREE", clearClaim: false },
    { slot: "main", port: 3000, path: `/repo/${projectName}`, state: "FREE", clearClaim: false },
  ];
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

/** Like `captureOutput`, but also stubs `console.error` so tests can assert
 * on warnings/error notes without them leaking to the real terminal. */
async function captureOutputAndErrors(
  fn: () => Promise<number>,
): Promise<{ code: number; out: string; err: string }> {
  const origLog = console.log;
  const origErr = console.error;
  let out = "";
  let err = "";
  console.log = (...args: unknown[]) => {
    out += args.join(" ") + "\n";
  };
  console.error = (...args: unknown[]) => {
    err += args.join(" ") + "\n";
  };
  try {
    return { code: await fn(), out, err };
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}

describe("runLs", () => {
  test("scoped to the inferred project: renders a bare table, no group header", async () => {
    const calls: string[] = [];
    const gather = async (p: ProjectConfig) => {
      calls.push(p.name);
      return fakeStates(p.name);
    };
    const { code, out } = await captureOutput(() =>
      runLs([], config(), "/home/tester/code/myapp", { gather, home: HOME }),
    );
    expect(code).toBe(0);
    expect(calls).toEqual(["myapp"]);
    expect(out).toContain("SLOT");
    expect(out).toContain("BUSY");
    expect(out).not.toContain("pool:");
    // PATH column: the injected `home` tildifies matching paths...
    expect(out).toContain("PATH");
    expect(out).toContain("~/pool/myapp/slot-1");
    // ...and leaves paths outside home (the main checkout here) unabbreviated.
    expect(out).toContain("/repo/myapp");
  });

  test("-p overrides inference", async () => {
    const calls: string[] = [];
    const gather = async (p: ProjectConfig) => {
      calls.push(p.name);
      return fakeStates(p.name);
    };
    await runLs(["-p", "otherapp"], config(), "/home/tester/code/myapp", { gather, home: HOME });
    expect(calls).toEqual(["otherapp"]);
  });

  test("--all lists every project, grouped, with a header per group", async () => {
    const gather = async (p: ProjectConfig) => fakeStates(p.name);
    const { out } = await captureOutput(() => runLs(["--all"], config(), "/home/tester/code/myapp", { gather, home: HOME }));
    expect(out).toContain("myapp");
    expect(out).toContain("/home/tester/code/myapp");
    expect(out).toContain("pool: /home/tester/code/worktrees");
    expect(out).toContain("otherapp");
    expect(out).toContain("pool: /home/tester/work/otherapp-trees");
  });

  test("cwd outside any configured project, no -p: falls back to --all instead of erroring", async () => {
    const calls: string[] = [];
    const gather = async (p: ProjectConfig) => {
      calls.push(p.name);
      return fakeStates(p.name);
    };
    const { code, out } = await captureOutput(() => runLs([], config(), "/somewhere/unrelated", { gather, home: HOME }));
    expect(code).toBe(0);
    expect(calls.sort()).toEqual(["myapp", "otherapp"]);
    expect(out).toContain("pool:");
  });

  test("an explicit but unknown -p still throws rather than falling back to --all", async () => {
    const gather = async (p: ProjectConfig) => fakeStates(p.name);
    await expect(runLs(["-p", "nope"], config(), "/somewhere/unrelated", { gather, home: HOME })).rejects.toThrow(WtmError);
  });

  test("combining -p with --all is rejected", async () => {
    const gather = async (p: ProjectConfig) => fakeStates(p.name);
    await expect(
      runLs(["-p", "myapp", "--all"], config(), "/home/tester/code/myapp", { gather, home: HOME }),
    ).rejects.toThrow(WtmError);
  });

  test("--fetch fetches the main checkout before gathering", async () => {
    const fetched: string[] = [];
    const gather = async (p: ProjectConfig) => fakeStates(p.name);
    const fetchMain = async (repoPath: string) => {
      fetched.push(repoPath);
    };
    await runLs(["--fetch"], config(), "/home/tester/code/myapp", { gather, fetchMain, home: HOME });
    expect(fetched).toEqual(["/home/tester/code/myapp"]);
  });

  test("without --fetch, fetchMain is never called", async () => {
    let called = false;
    const gather = async (p: ProjectConfig) => fakeStates(p.name);
    const fetchMain = async () => {
      called = true;
    };
    await runLs([], config(), "/home/tester/code/myapp", { gather, fetchMain, home: HOME });
    expect(called).toBe(false);
  });

  test("rejects stray positional arguments", async () => {
    const gather = async (p: ProjectConfig) => fakeStates(p.name);
    await expect(runLs(["bogus"], config(), "/home/tester/code/myapp", { gather, home: HOME })).rejects.toThrow(WtmError);
  });

  test("--fetch: a fetchMain failure degrades to stale data instead of aborting ls", async () => {
    const gather = async (p: ProjectConfig) => fakeStates(p.name);
    const fetchMain = async () => {
      throw new Error("network unreachable");
    };
    const { code, out, err } = await captureOutputAndErrors(() =>
      runLs(["--fetch"], config(), "/home/tester/code/myapp", { gather, fetchMain, home: HOME }),
    );
    expect(code).toBe(0);
    expect(out).toContain("SLOT");
    expect(out).toContain("BUSY");
    expect(err).toContain("wtm: warning:");
    expect(err).toContain("myapp");
    expect(err).toContain("network unreachable");
  });

  test("--all: one project's gather failure doesn't hide the others, and exit code is 1", async () => {
    const gather = async (p: ProjectConfig) => {
      if (p.name === "myapp") throw new Error("git worktree list failed: not a git repo");
      return fakeStates(p.name);
    };
    const { code, out, err } = await captureOutputAndErrors(() =>
      runLs(["--all"], config(), "/home/tester/code/myapp", { gather, home: HOME }),
    );
    expect(code).toBe(1);
    // The broken project still gets its header line...
    expect(out).toContain("myapp");
    expect(out).toContain("pool: /home/tester/code/worktrees");
    // ...but no table rows for it, while the healthy project's table is intact.
    expect(out).toContain("otherapp");
    expect(out).toContain("pool: /home/tester/work/otherapp-trees");
    expect(out).toContain("BUSY");
    expect(err).toContain("wtm: error:");
    expect(err).toContain("myapp");
    expect(err).toContain("git worktree list failed: not a git repo");
  });
});
