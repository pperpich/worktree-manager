import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gatherProjectDoctorInput, probeUrl } from "../src/core/doctor-gather.ts";
import { checkWorktreeConsistency } from "../src/core/doctor.ts";
import { slotPath } from "../src/core/gather.ts";
import type { ProjectConfig } from "../src/core/config.ts";
import type { PrLookup } from "../src/core/slot-state.ts";

/** Fixture repos are real `git init`-ed checkouts + `git worktree add`
 * worktrees in a temp dir, matching gather.test.ts's convention. `gh` and
 * the network are never touched: `lookupPr`/`probeUrl` are always injected. */

async function git(cwd: string, ...args: string[]): Promise<void> {
  const result = await Bun.$`git -C ${cwd} ${args}`.quiet().nothrow();
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} (in ${cwd}) failed: ${result.stderr.toString()}`);
  }
}

function baseProjectConfig(overrides: Partial<ProjectConfig>): ProjectConfig {
  return {
    name: "fixture",
    repo: "",
    poolDir: "",
    poolMax: 1,
    portBase: 4000,
    mainPort: 3000,
    defaultRef: "main",
    ticketRe: "issue-([0-9]+)",
    envFiles: ["web/.env"],
    setupCmd: "true",
    ...overrides,
  };
}

const fakeLookup = async (): Promise<PrLookup> => ({ kind: "unknown" });

describe("gatherProjectDoctorInput (fixture git repo)", () => {
  let tmp: string;
  let repo: string;
  let poolDir: string;
  let project: ProjectConfig;

  beforeAll(async () => {
    tmp = await realpath(await mkdtemp(join(tmpdir(), "wtm-doctor-gather-test-")));
    repo = join(tmp, "repo");
    poolDir = join(tmp, "worktrees");
    await mkdir(repo, { recursive: true });
    await mkdir(poolDir, { recursive: true });

    await git(repo, "init", "-q", "-b", "main");
    await git(repo, "config", "user.email", "test@example.com");
    await git(repo, "config", "user.name", "Test");
    await mkdir(join(repo, "web"), { recursive: true });
    await mkdir(join(repo, "api"), { recursive: true });
    await writeFile(join(repo, "README.md"), "hello\n");
    await writeFile(join(repo, "web", ".env"), "MAIN=1\n");
    await writeFile(join(repo, "api", ".env"), "AUTHORIZED_PARTIES=http://localhost:4001\n");
    await git(repo, "add", "-A");
    await git(repo, "commit", "-q", "-m", "initial");

    project = baseProjectConfig({
      repo,
      poolDir,
      poolMax: 2,
      doctorEnv: { file: "api/.env", var: "AUTHORIZED_PARTIES" },
      doctorUrls: ["http://example.invalid/health"],
    });

    // slot-1: exists, drifted env file (differs from main).
    await git(repo, "worktree", "add", "-q", "--detach", slotPath(project, 1), "main");
    await writeFile(join(slotPath(project, 1), "web", ".env"), "MAIN=drifted\n");

    // slot-2: left absent — pool growth headroom.
  });

  afterAll(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  test("gathers slot states, allowlist env content, env drift, and worktree consistency facts", async () => {
    const probed: string[] = [];
    const result = await gatherProjectDoctorInput(project, {
      lookupPr: fakeLookup,
      probeUrl: async (url) => {
        probed.push(url);
        return { url, ok: false, detail: "fixture: unreachable by design" };
      },
    });

    expect(result.project).toBe(project);
    expect(result.states).toHaveLength(3); // slot-1, slot-2, main

    // URL probe was invoked with the configured doctor_urls.
    expect(probed).toEqual(["http://example.invalid/health"]);
    expect(result.urlProbes).toEqual([
      { url: "http://example.invalid/health", ok: false, detail: "fixture: unreachable by design" },
    ]);

    // Allowlist env file content was read from the main checkout.
    expect(result.allowlistEnv.fileContent).toBe("AUTHORIZED_PARTIES=http://localhost:4001\n");

    // Claim ages: none present in this fixture.
    expect(result.claims).toEqual([]);

    // Env drift: only slot-1 exists, so only it's diffed.
    expect(result.envDrift).toEqual([
      { slot: 1, file: "web/.env", mainContent: "MAIN=1\n", slotContent: "MAIN=drifted\n" },
    ]);

    // Worktree consistency: slot-1 registered and on disk; slot-2 never created.
    expect(result.worktreeConsistency.poolDir).toBe(poolDir);
    const registered = result.worktreeConsistency.registeredPaths;
    expect(registered).toHaveLength(1);
    expect(registered[0]).toContain("slot-1");
    const onDisk = result.worktreeConsistency.poolDirEntries;
    expect(onDisk).toHaveLength(1);
    expect(onDisk[0]).toContain("slot-1");
    expect(result.worktreeConsistency.pruneDryRunOutput).toBe("");
  });

  test("no doctor_urls configured means no probes are made", async () => {
    const urlLessProject = baseProjectConfig({ repo, poolDir, poolMax: 1 });
    let probeCalled = false;
    const result = await gatherProjectDoctorInput(urlLessProject, {
      lookupPr: fakeLookup,
      probeUrl: async (url) => {
        probeCalled = true;
        return { url, ok: true };
      },
    });
    expect(probeCalled).toBe(false);
    expect(result.urlProbes).toEqual([]);
  });

  test("no doctor_env configured means the allowlist file is never read", async () => {
    const envLessProject = baseProjectConfig({ repo, poolDir, poolMax: 1 });
    const result = await gatherProjectDoctorInput(envLessProject, { lookupPr: fakeLookup });
    expect(result.allowlistEnv.fileContent).toBeUndefined();
  });
});

describe("gatherProjectDoctorInput (claim ages, extra pool_dir entry, stale worktree bookkeeping)", () => {
  let tmp: string;
  let repo: string;
  let poolDir: string;
  let project: ProjectConfig;

  beforeAll(async () => {
    tmp = await realpath(await mkdtemp(join(tmpdir(), "wtm-doctor-gather-claims-test-")));
    repo = join(tmp, "repo");
    poolDir = join(tmp, "worktrees");
    await mkdir(repo, { recursive: true });
    await mkdir(poolDir, { recursive: true });

    await git(repo, "init", "-q", "-b", "main");
    await git(repo, "config", "user.email", "test@example.com");
    await git(repo, "config", "user.name", "Test");
    await writeFile(join(repo, "README.md"), "hello\n");
    await git(repo, "add", "README.md");
    await git(repo, "commit", "-q", "-m", "initial");

    project = baseProjectConfig({ repo, poolDir, poolMax: 1 });

    // slot-1: CLAIMED, old claim (stale-claim finding material).
    await git(repo, "worktree", "add", "-q", "--detach", slotPath(project, 1), "main");
    await writeFile(
      join(slotPath(project, 1), ".wtm-claim"),
      JSON.stringify({ ticket: "17", claimedAt: "2020-01-01T00:00:00.000Z" }),
    );

    // A rogue directory under pool_dir that git doesn't know about.
    await mkdir(join(poolDir, "not-a-worktree"), { recursive: true });

    // An ad-hoc worktree *outside* pool_dir — the spec's pre-adoption
    // per-ticket worktree scenario. It must never read as "missing on disk".
    await git(repo, "worktree", "add", "-q", "--detach", join(tmp, "adhoc-issue-99"), "main");
  });

  afterAll(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  test("surfaces the claim's age and flags the untracked pool_dir entry", async () => {
    const result = await gatherProjectDoctorInput(project, { lookupPr: fakeLookup });
    expect(result.claims).toEqual([{ slot: 1, ticket: "17", claimedAt: "2020-01-01T00:00:00.000Z" }]);

    const onDisk = result.worktreeConsistency.poolDirEntries;
    expect(onDisk.some((p) => p.endsWith("not-a-worktree"))).toBe(true);
    const registered = result.worktreeConsistency.registeredPaths;
    expect(registered.some((p) => p.endsWith("not-a-worktree"))).toBe(false);
  });

  test("an ad-hoc worktree outside pool_dir surfaces as the ad-hoc finding, never as missing on disk", async () => {
    const result = await gatherProjectDoctorInput(project, { lookupPr: fakeLookup });

    // Gather reports it among the registered worktrees...
    const registered = result.worktreeConsistency.registeredPaths;
    expect(registered.some((p) => p.endsWith("adhoc-issue-99"))).toBe(true);

    // ...and the pure check turns it into the accurate ad-hoc call-out,
    // with no false "missing on disk" finding for it.
    const findings = checkWorktreeConsistency(project.name, result.worktreeConsistency);
    const adhoc = findings.filter((f) => f.message.includes("adhoc-issue-99"));
    expect(adhoc).toHaveLength(1);
    expect(adhoc[0]!.message).toContain("outside pool_dir");
    expect(adhoc[0]!.message).not.toContain("missing on disk");
  });
});

describe("gatherProjectDoctorInput (pool_dir doesn't exist yet)", () => {
  test("a fresh project with no pool_dir created yet degrades to an empty pool_dir listing, not an error", async () => {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), "wtm-doctor-gather-fresh-test-")));
    try {
      const repo = join(tmp, "repo");
      const poolDir = join(tmp, "does-not-exist-yet");
      await mkdir(repo, { recursive: true });
      await git(repo, "init", "-q", "-b", "main");
      await git(repo, "config", "user.email", "test@example.com");
      await git(repo, "config", "user.name", "Test");
      await writeFile(join(repo, "README.md"), "hello\n");
      await git(repo, "add", "README.md");
      await git(repo, "commit", "-q", "-m", "initial");

      const project = baseProjectConfig({ repo, poolDir, poolMax: 2 });
      const result = await gatherProjectDoctorInput(project, { lookupPr: fakeLookup });
      expect(result.worktreeConsistency.poolDirEntries).toEqual([]);
      expect(result.worktreeConsistency.registeredPaths).toEqual([]);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("probeUrl (real prober, network mocked out)", () => {
  test("degrades to ok: false with a detail message instead of throwing when fetch rejects", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error("connection refused");
    }) as unknown as typeof fetch;
    try {
      const result = await probeUrl("http://localhost:9/health", 1000);
      expect(result).toEqual({ url: "http://localhost:9/health", ok: false, detail: "connection refused" });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("ok: true with the HTTP status in detail when fetch resolves", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(null, { status: 200 })) as unknown as typeof fetch;
    try {
      const result = await probeUrl("http://localhost:9/health", 1000);
      expect(result).toEqual({ url: "http://localhost:9/health", ok: true, detail: "HTTP 200" });
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
