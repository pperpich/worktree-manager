import { describe, expect, test } from "bun:test";
import {
  checkAllowlistEnv,
  checkDoctorUrls,
  checkDuplicateTickets,
  checkEnvDrift,
  checkMergedBranches,
  checkPortDisjointnessFinding,
  checkStaleClaims,
  checkWorktreeConsistency,
  containsPort,
  parseEnvVar,
  runDoctorChecks,
  runProjectDoctorChecks,
  type ProjectDoctorInput,
} from "../src/core/doctor.ts";
import type { ProjectConfig, WtmConfig } from "../src/core/config.ts";
import type { SlotState } from "../src/core/slot-state.ts";

function project(overrides: Partial<ProjectConfig> = {}): ProjectConfig {
  return {
    name: "myapp",
    repo: "/repo/myapp",
    poolDir: "/repo/worktrees",
    poolMax: 3,
    portBase: 4000,
    mainPort: 3000,
    defaultRef: "origin/main",
    ticketRe: "issue-([0-9]+)",
    envFiles: ["web/.env"],
    setupCmd: "true",
    ...overrides,
  };
}

function slot(overrides: Partial<SlotState> & { slot: number | "main" }): SlotState {
  return {
    port: 4000,
    path: `/pool/slot-${overrides.slot}`,
    state: "BUSY",
    clearClaim: false,
    ...overrides,
  };
}

describe("checkDoctorUrls", () => {
  test("no findings when every probed url is reachable", () => {
    const findings = checkDoctorUrls("myapp", [
      { url: "http://localhost:8080/health", ok: true, detail: "HTTP 200" },
    ]);
    expect(findings).toEqual([]);
  });

  test("flags each unreachable url with its detail, tagged with the project", () => {
    const findings = checkDoctorUrls("myapp", [
      { url: "http://localhost:8080/health", ok: false, detail: "connection refused" },
      { url: "http://localhost:9090/health", ok: true },
    ]);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.check).toBe("doctor-url");
    expect(findings[0]!.project).toBe("myapp");
    expect(findings[0]!.message).toContain("http://localhost:8080/health");
    expect(findings[0]!.message).toContain("connection refused");
  });

  test("no doctor_urls configured (empty probe list) is not a finding", () => {
    expect(checkDoctorUrls("myapp", [])).toEqual([]);
  });
});

describe("checkPortDisjointnessFinding", () => {
  test("no findings for disjoint ranges", () => {
    const config: WtmConfig = {
      projects: {
        myapp: project(),
        otherapp: project({ name: "otherapp", portBase: 4100, mainPort: 3100 }),
      },
    };
    expect(checkPortDisjointnessFinding(config)).toEqual([]);
  });

  test("surfaces the same collision message checkPortDisjointness would throw, as a finding instead", () => {
    const config: WtmConfig = {
      projects: {
        myapp: project({ portBase: 4000, poolMax: 5 }),
        otherapp: project({ name: "otherapp", portBase: 4003, mainPort: 3100, poolMax: 2 }),
      },
    };
    const findings = checkPortDisjointnessFinding(config);
    expect(findings.length).toBeGreaterThan(0);
    expect(findings.every((f) => f.check === "port-disjointness")).toBe(true);
    expect(findings.every((f) => f.project === undefined)).toBe(true);
  });
});

describe("parseEnvVar", () => {
  test("extracts a plain KEY=value assignment", () => {
    expect(parseEnvVar("AUTHORIZED_PARTIES=http://localhost:4001\n", "AUTHORIZED_PARTIES")).toBe(
      "http://localhost:4001",
    );
  });

  test("strips matching double or single quotes", () => {
    expect(parseEnvVar('X="a,b,c"', "X")).toBe("a,b,c");
    expect(parseEnvVar("X='a,b,c'", "X")).toBe("a,b,c");
  });

  test("ignores comments and blank lines, finds the var among other assignments", () => {
    const content = "# comment\n\nFOO=bar\nAUTHORIZED_PARTIES=http://localhost:4001,http://localhost:4002\n";
    expect(parseEnvVar(content, "AUTHORIZED_PARTIES")).toBe("http://localhost:4001,http://localhost:4002");
  });

  test("returns undefined when the var is never assigned", () => {
    expect(parseEnvVar("FOO=bar\n", "AUTHORIZED_PARTIES")).toBeUndefined();
  });

  test("tolerates a shell-style leading 'export '", () => {
    expect(parseEnvVar('export AUTHORIZED_PARTIES="http://localhost:4001"\n', "AUTHORIZED_PARTIES")).toBe(
      "http://localhost:4001",
    );
    expect(parseEnvVar("export   X=1\n", "X")).toBe("1");
    // A var literally named "export" via "export=..." still parses.
    expect(parseEnvVar("export=1\n", "export")).toBe("1");
  });
});

describe("containsPort", () => {
  test("matches a port delimited by punctuation or whitespace", () => {
    expect(containsPort("http://localhost:4001,http://localhost:4002", 4001)).toBe(true);
    expect(containsPort("4001 4002 4003", 4002)).toBe(true);
  });

  test("does not match a port that's a substring of a larger number", () => {
    expect(containsPort("14001", 4001)).toBe(false);
    expect(containsPort("40010", 4001)).toBe(false);
  });
});

describe("checkAllowlistEnv", () => {
  test("skipped gracefully when doctor_env is not configured", () => {
    const p = project({ doctorEnv: undefined });
    expect(checkAllowlistEnv(p, { fileContent: undefined })).toEqual([]);
  });

  test("flags a missing doctor_env file", () => {
    const p = project({ doctorEnv: { file: "api/.env", var: "AUTHORIZED_PARTIES" } });
    const findings = checkAllowlistEnv(p, { fileContent: undefined });
    expect(findings).toHaveLength(1);
    expect(findings[0]!.message).toContain("api/.env");
    expect(findings[0]!.message).toContain("not found");
  });

  test("flags a var that's never assigned in the file", () => {
    const p = project({ doctorEnv: { file: "api/.env", var: "AUTHORIZED_PARTIES" } });
    const findings = checkAllowlistEnv(p, { fileContent: "FOO=bar\n" });
    expect(findings).toHaveLength(1);
    expect(findings[0]!.message).toContain("AUTHORIZED_PARTIES");
    expect(findings[0]!.message).toContain("not set");
  });

  test("flags missing pool ports, naming each one", () => {
    const p = project({ portBase: 4000, poolMax: 3, doctorEnv: { file: "api/.env", var: "X" } });
    const findings = checkAllowlistEnv(p, { fileContent: "X=http://localhost:4001,http://localhost:4002" });
    expect(findings).toHaveLength(1);
    expect(findings[0]!.message).toContain("4003");
    expect(findings[0]!.message).not.toContain("4001,");
  });

  test("no findings when every pool port is present", () => {
    const p = project({ portBase: 4000, poolMax: 2, doctorEnv: { file: "api/.env", var: "X" } });
    const findings = checkAllowlistEnv(p, { fileContent: "X=4001 4002" });
    expect(findings).toEqual([]);
  });

  test("main_port is not required to be in the allowlist (only pool ports)", () => {
    const p = project({ portBase: 4000, poolMax: 1, mainPort: 3000, doctorEnv: { file: "api/.env", var: "X" } });
    const findings = checkAllowlistEnv(p, { fileContent: "X=4001" });
    expect(findings).toEqual([]);
  });
});

describe("checkStaleClaims", () => {
  const now = new Date("2026-07-08T12:00:00.000Z");

  test("no findings for a claim younger than 24h", () => {
    const findings = checkStaleClaims("myapp", [{ slot: 1, ticket: "17", claimedAt: "2026-07-08T00:00:00.000Z" }], now);
    expect(findings).toEqual([]);
  });

  test("flags a claim older than 24h, naming the slot and ticket", () => {
    const findings = checkStaleClaims("myapp", [{ slot: 2, ticket: "42", claimedAt: "2026-07-01T00:00:00.000Z" }], now);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.check).toBe("stale-claim");
    expect(findings[0]!.message).toContain("slot-2");
    expect(findings[0]!.message).toContain("#42");
  });

  test("a malformed claimedAt timestamp is skipped defensively, not flagged", () => {
    const findings = checkStaleClaims("myapp", [{ slot: 1, ticket: "1", claimedAt: "not-a-date" }], now);
    expect(findings).toEqual([]);
  });

  test("exactly 24h is not yet stale (strictly greater-than)", () => {
    const findings = checkStaleClaims("myapp", [{ slot: 1, ticket: "1", claimedAt: "2026-07-07T12:00:00.000Z" }], now);
    expect(findings).toEqual([]);
  });
});

describe("checkEnvDrift", () => {
  test("no findings when slot content matches main", () => {
    const findings = checkEnvDrift("myapp", [{ slot: 1, file: "web/.env", mainContent: "A=1\n", slotContent: "A=1\n" }]);
    expect(findings).toEqual([]);
  });

  test("flags a slot file that differs from main", () => {
    const findings = checkEnvDrift("myapp", [{ slot: 1, file: "web/.env", mainContent: "A=1\n", slotContent: "A=2\n" }]);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.check).toBe("env-drift");
    expect(findings[0]!.message).toContain("slot-1");
    expect(findings[0]!.message).toContain("web/.env");
    expect(findings[0]!.message).toContain("wtm sync-env 1");
  });

  test("flags a file missing in the slot but present in main", () => {
    const findings = checkEnvDrift("myapp", [{ slot: 1, file: "web/.env", mainContent: "A=1\n", slotContent: undefined }]);
    expect(findings[0]!.message).toContain("missing in the slot");
  });

  test("flags a file present in the slot but missing in main", () => {
    const findings = checkEnvDrift("myapp", [{ slot: 1, file: "web/.env", mainContent: undefined, slotContent: "A=1\n" }]);
    expect(findings[0]!.message).toContain("not in the main checkout");
  });

  test("both sides missing is not a finding", () => {
    const findings = checkEnvDrift("myapp", [{ slot: 1, file: "web/.env", mainContent: undefined, slotContent: undefined }]);
    expect(findings).toEqual([]);
  });
});

describe("checkWorktreeConsistency", () => {
  test("no findings when pool_dir and git worktree list agree, and prune has nothing to say", () => {
    const findings = checkWorktreeConsistency("myapp", {
      poolDir: "/pool",
      registeredPaths: ["/pool/slot-1"],
      poolDirEntries: ["/pool/slot-1"],
      pruneDryRunOutput: "",
    });
    expect(findings).toEqual([]);
  });

  test("flags a pool_dir entry git doesn't know about", () => {
    const findings = checkWorktreeConsistency("myapp", {
      poolDir: "/pool",
      registeredPaths: [],
      poolDirEntries: ["/pool/rogue-dir"],
      pruneDryRunOutput: "",
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]!.message).toContain("rogue-dir");
    expect(findings[0]!.message).toContain("not registered");
  });

  test("flags a registered pool_dir worktree whose directory is gone from disk", () => {
    const findings = checkWorktreeConsistency("myapp", {
      poolDir: "/pool",
      registeredPaths: ["/pool/slot-2"],
      poolDirEntries: [],
      pruneDryRunOutput: "",
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]!.message).toContain("slot-2");
    expect(findings[0]!.message).toContain("missing on disk");
  });

  test("a registered worktree outside pool_dir is flagged as ad-hoc, never as missing on disk", () => {
    // The spec's "Adopting an existing repo" scenario: a pre-existing
    // per-ticket worktree the user hasn't folded into a slot yet. It exists
    // on disk (just not under pool_dir), so "missing on disk" would be a
    // false, misleading finding.
    const findings = checkWorktreeConsistency("myapp", {
      poolDir: "/pool",
      registeredPaths: ["/somewhere/else/issue-99-tree"],
      poolDirEntries: [],
      pruneDryRunOutput: "",
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]!.message).toContain("issue-99-tree");
    expect(findings[0]!.message).toContain("outside pool_dir");
    expect(findings[0]!.message).not.toContain("missing on disk");
  });

  test("pool_dir containment is a real path-prefix check, not raw startsWith (/pool vs /pool2)", () => {
    const findings = checkWorktreeConsistency("myapp", {
      poolDir: "/pool",
      registeredPaths: ["/pool2/slot-1"],
      poolDirEntries: [],
      pruneDryRunOutput: "",
    });
    // /pool2/slot-1 is outside /pool → the ad-hoc finding, not missing-on-disk.
    expect(findings).toHaveLength(1);
    expect(findings[0]!.message).toContain("outside pool_dir");
  });

  test("surfaces each non-empty prune --dry-run line as a finding suggesting git worktree prune", () => {
    const findings = checkWorktreeConsistency("myapp", {
      poolDir: "/pool",
      registeredPaths: [],
      poolDirEntries: [],
      pruneDryRunOutput: "Removing worktrees/slot-9: gitdir file points to non-existent location",
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]!.message).toContain("git worktree prune");
    expect(findings[0]!.message).toContain("slot-9");
  });
});

describe("checkMergedBranches", () => {
  test("no findings when nothing is MERGED", () => {
    const states = [slot({ slot: 1, state: "BUSY" }), slot({ slot: "main", state: "BUSY" })];
    expect(checkMergedBranches("myapp", states)).toEqual([]);
  });

  test("flags a MERGED slot, suggesting wtm free, and never flags the main checkout", () => {
    const states = [
      slot({ slot: 2, state: "MERGED", ticket: "334", branch: "dev/issue-334-x" }),
      slot({ slot: "main", state: "MERGED", ticket: "1", branch: "main" }),
    ];
    const findings = checkMergedBranches("myapp", states);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.message).toContain("slot-2");
    expect(findings[0]!.message).toContain("wtm free 2");
  });
});

describe("checkDuplicateTickets", () => {
  test("no findings when every ticket is unique", () => {
    const states = [slot({ slot: 1, ticket: "1" }), slot({ slot: 2, ticket: "2" })];
    expect(checkDuplicateTickets("myapp", states)).toEqual([]);
  });

  test("flags a ticket checked out in two slots, naming both", () => {
    const states = [
      slot({ slot: 1, ticket: "333", branch: "dev/issue-333-a" }),
      slot({ slot: 4, ticket: "333", branch: "dev/issue-333-b" }),
    ];
    const findings = checkDuplicateTickets("myapp", states);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.message).toContain("slot-1");
    expect(findings[0]!.message).toContain("slot-4");
  });

  test("flags a ticket duplicated between a pool slot and the main checkout", () => {
    const states = [slot({ slot: 1, ticket: "213" }), slot({ slot: "main", ticket: "213" })];
    const findings = checkDuplicateTickets("myapp", states);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.message).toContain("the main checkout");
  });
});

describe("runProjectDoctorChecks / runDoctorChecks (composition)", () => {
  function emptyProjectInput(overrides: Partial<ProjectDoctorInput> = {}): ProjectDoctorInput {
    return {
      project: project(),
      states: [],
      urlProbes: [],
      allowlistEnv: { fileContent: undefined },
      claims: [],
      envDrift: [],
      worktreeConsistency: { poolDir: "/repo/worktrees", registeredPaths: [], poolDirEntries: [], pruneDryRunOutput: "" },
      ...overrides,
    };
  }

  test("a fully clean project produces no findings", () => {
    expect(runProjectDoctorChecks(emptyProjectInput(), new Date())).toEqual([]);
  });

  test("findings from unrelated checks accumulate together", () => {
    const input = emptyProjectInput({
      urlProbes: [{ url: "http://x", ok: false, detail: "refused" }],
      claims: [{ slot: 1, ticket: "9", claimedAt: "2020-01-01T00:00:00.000Z" }],
      states: [slot({ slot: 2, state: "MERGED", ticket: "5", branch: "dev/issue-5-x" })],
    });
    const findings = runProjectDoctorChecks(input, new Date("2026-07-08T00:00:00.000Z"));
    const checks = findings.map((f) => f.check).sort();
    expect(checks).toEqual(["doctor-url", "merged-branch", "stale-claim"]);
  });

  test("runDoctorChecks combines the global port check with every scoped project's findings", () => {
    const config: WtmConfig = {
      projects: {
        myapp: project({ portBase: 4000, poolMax: 5, mainPort: 3000 }),
        otherapp: project({ name: "otherapp", portBase: 4003, mainPort: 3100, poolMax: 2 }),
      },
    };
    const findings = runDoctorChecks(
      { config, projects: [emptyProjectInput({ project: config.projects.myapp! })] },
      new Date(),
    );
    // Global port-disjointness collision is included even though only
    // myapp was scoped for per-project checks.
    expect(findings.some((f) => f.check === "port-disjointness" && f.project === undefined)).toBe(true);
  });
});
