import { describe, expect, test } from "bun:test";
import { renderDoctorReport, runDoctor } from "../src/cli/doctor.ts";
import { WtmError } from "../src/core/errors.ts";
import type { DoctorFinding, ProjectDoctorInput } from "../src/core/doctor.ts";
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

function emptyDoctorInput(p: ProjectConfig): ProjectDoctorInput {
  return {
    project: p,
    states: [],
    urlProbes: [],
    allowlistEnv: { fileContent: undefined },
    claims: [],
    envDrift: [],
    worktreeConsistency: { poolDir: p.poolDir, registeredPaths: [], poolDirEntries: [], pruneDryRunOutput: "" },
  };
}

async function captureOutput(fn: () => Promise<number>): Promise<{ code: number; out: string; err: string }> {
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

describe("renderDoctorReport", () => {
  test("no findings renders a single clean-bill-of-health line", () => {
    expect(renderDoctorReport(["myapp"], [])).toBe("wtm doctor (myapp): no issues found.");
  });

  test("groups findings by project and includes a summary count", () => {
    const findings: DoctorFinding[] = [
      { check: "merged-branch", project: "myapp", message: "slot-2 is MERGED" },
      { check: "stale-claim", project: "otherapp", message: "slot-1 is stale" },
    ];
    const report = renderDoctorReport(["myapp", "otherapp"], findings);
    expect(report).toContain("myapp:");
    expect(report).toContain("otherapp:");
    expect(report).toContain("slot-2 is MERGED");
    expect(report).toContain("slot-1 is stale");
    expect(report).toContain("2 issue(s) found.");
    // myapp's section comes before otherapp's, matching scope order.
    expect(report.indexOf("myapp:")).toBeLessThan(report.indexOf("otherapp:"));
  });

  test("a project with zero findings in a multi-project report gets no header", () => {
    const findings: DoctorFinding[] = [{ check: "merged-branch", project: "myapp", message: "slot-2 is MERGED" }];
    const report = renderDoctorReport(["myapp", "otherapp"], findings);
    expect(report).not.toContain("otherapp:");
  });

  test("global (project-less) findings render under a global: section", () => {
    const findings: DoctorFinding[] = [{ check: "port-disjointness", message: "port 4002 collides" }];
    const report = renderDoctorReport(["myapp"], findings);
    expect(report).toContain("global:");
    expect(report).toContain("port 4002 collides");
  });
});

describe("runDoctor", () => {
  test("scopes to the inferred project by default and returns 0 with no findings", async () => {
    const seen: string[] = [];
    const { code, out } = await captureOutput(() =>
      runDoctor([], config(), "/home/tester/code/myapp", {
        gatherDoctorInput: async (p) => {
          seen.push(p.name);
          return emptyDoctorInput(p);
        },
      }),
    );
    expect(code).toBe(0);
    expect(seen).toEqual(["myapp"]);
    expect(out).toContain("no issues found");
  });

  test("-p overrides inference", async () => {
    const seen: string[] = [];
    await runDoctor(["-p", "otherapp"], config(), "/home/tester/code/myapp", {
      gatherDoctorInput: async (p) => {
        seen.push(p.name);
        return emptyDoctorInput(p);
      },
    });
    expect(seen).toEqual(["otherapp"]);
  });

  test("--all audits every configured project", async () => {
    const seen: string[] = [];
    await runDoctor(["--all"], config(), "/home/tester/code/myapp", {
      gatherDoctorInput: async (p) => {
        seen.push(p.name);
        return emptyDoctorInput(p);
      },
    });
    expect(seen.sort()).toEqual(["myapp", "otherapp"]);
  });

  test("falls back to --all when cwd is inside no configured project", async () => {
    const seen: string[] = [];
    await runDoctor([], config(), "/somewhere/unrelated", {
      gatherDoctorInput: async (p) => {
        seen.push(p.name);
        return emptyDoctorInput(p);
      },
    });
    expect(seen.sort()).toEqual(["myapp", "otherapp"]);
  });

  test("an explicit but unknown -p still throws instead of falling back", async () => {
    await expect(
      runDoctor(["-p", "nope"], config(), "/somewhere/unrelated", {
        gatherDoctorInput: async (p) => emptyDoctorInput(p),
      }),
    ).rejects.toThrow(WtmError);
  });

  test("-p and --all together is rejected", async () => {
    await expect(
      runDoctor(["-p", "myapp", "--all"], config(), "/home/tester/code/myapp", {
        gatherDoctorInput: async (p) => emptyDoctorInput(p),
      }),
    ).rejects.toThrow(WtmError);
  });

  test("exits non-zero when any check finds something", async () => {
    const dirtyInput: ProjectDoctorInput = {
      ...emptyDoctorInput(config().projects.myapp!),
      urlProbes: [{ url: "http://x/health", ok: false, detail: "refused" }],
    };
    const { code, out } = await captureOutput(() =>
      runDoctor([], config(), "/home/tester/code/myapp", { gatherDoctorInput: async () => dirtyInput }),
    );
    expect(code).toBe(1);
    expect(out).toContain("1 issue(s) found");
  });

  test("the global port-disjointness check runs even when scoped to a single project via -p", async () => {
    const overlapping: WtmConfig = {
      projects: {
        myapp: project({ name: "myapp", repo: "/r/myapp", poolDir: "/r/myapp-trees", portBase: 4000, poolMax: 5 }),
        otherapp: project({ name: "otherapp", repo: "/r/otherapp", poolDir: "/r/otherapp-trees", portBase: 4003, mainPort: 3100, poolMax: 2 }),
      },
    };
    const { code, out } = await captureOutput(() =>
      runDoctor(["-p", "myapp"], overlapping, "/r/myapp", { gatherDoctorInput: async (p) => emptyDoctorInput(p) }),
    );
    expect(code).toBe(1);
    expect(out).toContain("global:");
    expect(out).toContain("port");
  });

  test("a per-project gather failure is reported and makes the exit code non-zero, without aborting other projects", async () => {
    const { code, err, out } = await captureOutput(() =>
      runDoctor(["--all"], config(), "/home/tester/code/myapp", {
        gatherDoctorInput: async (p) => {
          if (p.name === "myapp") throw new Error("git worktree list failed");
          return emptyDoctorInput(p);
        },
      }),
    );
    expect(code).toBe(1);
    expect(err).toContain("myapp");
    expect(err).toContain("git worktree list failed");
    expect(out).toContain("no issues found");
  });

  test("rejects positional arguments", async () => {
    await expect(
      runDoctor(["bogus"], config(), "/home/tester/code/myapp", { gatherDoctorInput: async (p) => emptyDoctorInput(p) }),
    ).rejects.toThrow(WtmError);
  });

  test("threads an injected now through to stale-claim age findings", async () => {
    const withClaim: ProjectDoctorInput = {
      ...emptyDoctorInput(config().projects.myapp!),
      claims: [{ slot: 1, ticket: "9", claimedAt: "2020-01-01T00:00:00.000Z" }],
    };
    const { code, out } = await captureOutput(() =>
      runDoctor([], config(), "/home/tester/code/myapp", {
        gatherDoctorInput: async () => withClaim,
        now: new Date("2026-07-08T00:00:00.000Z"),
      }),
    );
    expect(code).toBe(1);
    expect(out).toContain("stale-claim");
  });
});

describe("runDoctor slots reflect merged/duplicate findings from already-gathered SlotState[]", () => {
  test("a MERGED slot and a duplicated ticket both surface as findings", async () => {
    const states: SlotState[] = [
      { slot: 1, port: 4001, path: "/pool/slot-1", state: "MERGED", ticket: "334", branch: "dev/issue-334-x", dirty: false, clearClaim: false },
      { slot: 2, port: 4002, path: "/pool/slot-2", state: "BUSY", ticket: "17", branch: "dev/issue-17-x", dirty: false, clearClaim: false },
      { slot: "main", port: 3000, path: "/repo/myapp", state: "BUSY", ticket: "17", branch: "dev/issue-17-x", dirty: false, clearClaim: false },
    ];
    const input: ProjectDoctorInput = { ...emptyDoctorInput(config().projects.myapp!), states };
    const { code, out } = await captureOutput(() =>
      runDoctor([], config(), "/home/tester/code/myapp", { gatherDoctorInput: async () => input }),
    );
    expect(code).toBe(1);
    expect(out).toContain("merged-branch");
    expect(out).toContain("duplicate-ticket");
  });
});
