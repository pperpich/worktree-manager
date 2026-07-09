/**
 * The impure counterpart to `doctor.ts` (mirrors how `gather.ts` is
 * `slot-state.ts`'s impure counterpart): every network probe, subprocess
 * call, and filesystem read `wtm doctor` needs lives here.
 * `gatherProjectDoctorInput` is the one entry point `cli/doctor.ts` calls per
 * scoped project — it produces a `ProjectDoctorInput` ready to hand to
 * `doctor.ts`'s pure `runProjectDoctorChecks`.
 */
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { canonicalizeIfExists, type ProjectConfig } from "./config.ts";
import type { AllowlistEnvInput, ClaimAgeInput, EnvDriftInput, ProjectDoctorInput, UrlProbeResult, WorktreeConsistencyInput } from "./doctor.ts";
import { gatherProjectSlots, listWorktrees, readClaimFile, slotPath, type GatherOptions } from "./gather.ts";
import type { SlotState } from "./slot-state.ts";

/** Real `doctor_urls` prober: a plain `fetch` with a short timeout (per
 * spec: "URL reachability checks need a short timeout ... and must degrade
 * to a finding, not a hang or crash"). Any status code counts as reachable —
 * "reachable" and "healthy" are deliberately different questions; only a
 * network-level failure (refused connection, timeout, DNS) counts as
 * unreachable. Never throws. */
export async function probeUrl(url: string, timeoutMs: number = 3000): Promise<UrlProbeResult> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    return { url, ok: true, detail: `HTTP ${res.status}` };
  } catch (err) {
    return { url, ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

async function readTextIfExists(path: string): Promise<string | undefined> {
  const file = Bun.file(path);
  if (!(await file.exists())) return undefined;
  return await file.text();
}

async function gatherAllowlistEnv(project: ProjectConfig): Promise<AllowlistEnvInput> {
  if (project.doctorEnv === undefined) return { fileContent: undefined };
  return { fileContent: await readTextIfExists(join(project.repo, project.doctorEnv.file)) };
}

async function gatherClaimAges(project: ProjectConfig): Promise<ClaimAgeInput[]> {
  const results = await Promise.all(
    Array.from({ length: project.poolMax }, (_, i) => i + 1).map(async (n) => {
      const claim = await readClaimFile(slotPath(project, n));
      return claim !== undefined ? { slot: n, ticket: claim.ticket, claimedAt: claim.claimedAt } : undefined;
    }),
  );
  return results.filter((c): c is ClaimAgeInput => c !== undefined);
}

/** Only diffs slots whose worktree dir actually exists (pool-growth
 * headroom has nothing to diff). */
async function gatherEnvDrift(project: ProjectConfig, existingSlots: number[]): Promise<EnvDriftInput[]> {
  const drift: EnvDriftInput[] = [];
  await Promise.all(
    existingSlots.flatMap((slot) =>
      project.envFiles.map(async (file) => {
        const [mainContent, slotContent] = await Promise.all([
          readTextIfExists(join(project.repo, file)),
          readTextIfExists(join(slotPath(project, slot), file)),
        ]);
        drift.push({ slot, file, mainContent, slotContent });
      }),
    ),
  );
  // `Promise.all` over `flatMap` doesn't guarantee push order across
  // concurrently-resolving tasks — sort for deterministic output/tests.
  drift.sort((a, b) => a.slot - b.slot || a.file.localeCompare(b.file));
  return drift;
}

async function gatherWorktreeConsistency(project: ProjectConfig): Promise<WorktreeConsistencyInput> {
  const [worktrees, canonicalRepo, canonicalPoolDir] = await Promise.all([
    listWorktrees(project.repo),
    canonicalizeIfExists(project.repo),
    canonicalizeIfExists(project.poolDir),
  ]);
  const registeredPaths = (await Promise.all(worktrees.map((w) => canonicalizeIfExists(w.path)))).filter(
    (p) => p !== canonicalRepo,
  );

  let poolDirEntries: string[] = [];
  try {
    const entries = await readdir(project.poolDir, { withFileTypes: true });
    poolDirEntries = await Promise.all(
      entries.filter((e) => e.isDirectory()).map((e) => canonicalizeIfExists(join(project.poolDir, e.name))),
    );
  } catch (err) {
    // pool_dir not created yet (fresh project, pool growth headroom only) —
    // that's not a consistency problem, just an empty pool.
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }

  const prune = await Bun.$`git -C ${project.repo} worktree prune --dry-run --verbose`.quiet().nothrow();
  const pruneDryRunOutput = (prune.stdout.toString() + prune.stderr.toString()).trim();

  return { poolDir: canonicalPoolDir, registeredPaths, poolDirEntries, pruneDryRunOutput };
}

export interface DoctorGatherOptions extends GatherOptions {
  /** Injectable for tests, so `doctor` tests never make real network calls. */
  probeUrl?: (url: string, timeoutMs?: number) => Promise<UrlProbeResult>;
  /** Timeout (ms) passed to the real prober; ignored when `probeUrl` is injected. */
  urlTimeoutMs?: number;
}

/**
 * Gather every fact one project's doctor checks need: slot states (via
 * `gatherProjectSlots`, reused so merged-branch/duplicate-ticket findings
 * are derived from the exact same state the rest of `wtm` sees), URL probes,
 * the allowlist env file, claim ages, env-file drift, and worktree/pool_dir
 * consistency — all fetched in parallel where independent.
 */
export async function gatherProjectDoctorInput(
  project: ProjectConfig,
  opts: DoctorGatherOptions = {},
): Promise<ProjectDoctorInput> {
  const probe = opts.probeUrl ?? probeUrl;

  const states = await gatherProjectSlots(project, opts);

  const [urlProbes, allowlistEnv, claims, worktreeConsistency] = await Promise.all([
    Promise.all((project.doctorUrls ?? []).map((url) => probe(url, opts.urlTimeoutMs))),
    gatherAllowlistEnv(project),
    gatherClaimAges(project),
    gatherWorktreeConsistency(project),
  ]);

  const existingSlots = states
    .filter((s): s is SlotState & { slot: number } => s.slot !== "main" && s.dirty !== undefined)
    .map((s) => s.slot);
  const envDrift = await gatherEnvDrift(project, existingSlots);

  return { project, states, urlProbes, allowlistEnv, claims, envDrift, worktreeConsistency };
}
