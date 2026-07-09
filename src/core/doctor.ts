/**
 * Pure findings derivation for `wtm doctor` — mirrors how `slot-state.ts`
 * splits pure state derivation from `gather.ts`'s impure fact-gathering.
 * Every check here takes already-gathered facts (network probes, file
 * contents, `git worktree list`/`prune --dry-run` output, already-derived
 * `SlotState[]`) and returns `DoctorFinding[]`; no filesystem, subprocess, or
 * network access happens in this file. `core/doctor-gather.ts` is the impure
 * counterpart that builds the inputs these functions consume.
 *
 * Scoping (per the build plan's M5 design note): every check here is
 * per-project except `checkPortDisjointness` (re-exported by name via
 * `checkPortDisjointnessFinding`), which is inherently global — port ranges
 * are claimed across *all* configured projects at once, so it runs once
 * against the whole `WtmConfig` regardless of which project(s) `wtm doctor`
 * was scoped to. In practice `loadConfig` already throws on overlap before
 * any command (including `doctor`) can run, so this call is normally a
 * no-op pass — it's kept here anyway so the audit surfaces it explicitly per
 * spec ("port ranges ... pairwise disjoint ... surfaced here too") and so a
 * future caller that loads config more leniently still gets the check.
 */
import { checkPortDisjointness, isPathInside, WtmConfigError, type ProjectConfig, type WtmConfig } from "./config.ts";
import type { SlotState } from "./slot-state.ts";

export type DoctorCheck =
  | "doctor-url"
  | "port-disjointness"
  | "allowlist-env"
  | "stale-claim"
  | "env-drift"
  | "worktree-consistency"
  | "merged-branch"
  | "duplicate-ticket";

export interface DoctorFinding {
  check: DoctorCheck;
  /** Undefined only for the one global check (port disjointness). */
  project?: string;
  message: string;
}

const STALE_CLAIM_MS = 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// doctor_urls reachability
// ---------------------------------------------------------------------------

export interface UrlProbeResult {
  url: string;
  ok: boolean;
  /** Human-readable detail (status code, error message); always present on
   * failure, optional on success. */
  detail?: string;
}

/** Report-only per spec ("never starts/restarts services") — this only
 * turns already-probed results into findings; the probe itself lives in
 * `doctor-gather.ts`. */
export function checkDoctorUrls(project: string, results: UrlProbeResult[]): DoctorFinding[] {
  return results
    .filter((r) => !r.ok)
    .map((r) => ({
      check: "doctor-url",
      project,
      message: `${r.url} is not reachable${r.detail !== undefined ? ` (${r.detail})` : ""}`,
    }));
}

// ---------------------------------------------------------------------------
// port disjointness (global)
// ---------------------------------------------------------------------------

/** Re-runs the same disjointness check `loadConfig` already enforces (see
 * this module's doc comment for why that makes it a near-always-passing
 * audit item in practice), surfacing any issue as findings instead of
 * throwing. */
export function checkPortDisjointnessFinding(config: WtmConfig): DoctorFinding[] {
  try {
    checkPortDisjointness(config);
    return [];
  } catch (err) {
    if (err instanceof WtmConfigError) {
      return err.issues.map((issue) => ({ check: "port-disjointness" as const, message: issue }));
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// allowlist env (doctor_env)
// ---------------------------------------------------------------------------

/** Parse a `KEY=value` line for `varName` out of raw `.env`-style text —
 * skips blank lines/`#` comments, tolerates a leading `export ` (shell-style
 * env files are common), strips one layer of matching quotes. Returns
 * undefined when the var is never assigned. Exported for direct unit
 * testing (parsing edge cases are easiest to pin down in isolation). */
export function parseEnvVar(content: string, varName: string): string | undefined {
  for (const rawLine of content.split("\n")) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim().replace(/^export\s+/, "");
    if (key !== varName) continue;
    let value = line.slice(eq + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    return value;
  }
  return undefined;
}

/** Whether `port` appears in `value` as a delimited number — e.g. matches
 * "http://localhost:4001,http://localhost:4002" and "4001 4002" but not a
 * substring of a larger number like "14001" or "40010". */
export function containsPort(value: string, port: number): boolean {
  return new RegExp(`(?<![0-9])${port}(?![0-9])`).test(value);
}

export interface AllowlistEnvInput {
  /** Raw text of `project.doctorEnv.file`; undefined when the file doesn't
   * exist in the main checkout. */
  fileContent: string | undefined;
}

/** Skips gracefully (no findings) when `project.doctorEnv` is unset, per
 * spec ("doctor_urls and doctor_env are optional config fields"). */
export function checkAllowlistEnv(project: ProjectConfig, input: AllowlistEnvInput): DoctorFinding[] {
  if (project.doctorEnv === undefined) return [];

  if (input.fileContent === undefined) {
    return [
      {
        check: "allowlist-env",
        project: project.name,
        message: `doctor_env file '${project.doctorEnv.file}' not found in the main checkout`,
      },
    ];
  }

  const value = parseEnvVar(input.fileContent, project.doctorEnv.var);
  if (value === undefined) {
    return [
      {
        check: "allowlist-env",
        project: project.name,
        message: `${project.doctorEnv.var} is not set in ${project.doctorEnv.file}`,
      },
    ];
  }

  const missing: number[] = [];
  for (let n = 1; n <= project.poolMax; n++) {
    const port = project.portBase + n;
    if (!containsPort(value, port)) missing.push(port);
  }
  if (missing.length === 0) return [];
  return [
    {
      check: "allowlist-env",
      project: project.name,
      message: `${project.doctorEnv.var} in ${project.doctorEnv.file} is missing pool port(s): ${missing.join(", ")}`,
    },
  ];
}

// ---------------------------------------------------------------------------
// stale .wtm-claim files
// ---------------------------------------------------------------------------

export interface ClaimAgeInput {
  slot: number;
  ticket: string;
  claimedAt: string;
}

/** Claims older than 24h per spec ("claimed but never started"). Malformed
 * `claimedAt` timestamps are skipped defensively rather than flagged — a
 * corrupt claim file degrading silently matches `gather.ts`'s
 * `readClaimFile` convention of treating malformed claims as "no claim". */
export function checkStaleClaims(project: string, claims: ClaimAgeInput[], now: Date): DoctorFinding[] {
  const findings: DoctorFinding[] = [];
  for (const claim of claims) {
    const claimedAt = new Date(claim.claimedAt);
    if (Number.isNaN(claimedAt.getTime())) continue;
    const ageMs = now.getTime() - claimedAt.getTime();
    if (ageMs > STALE_CLAIM_MS) {
      const ageHours = Math.floor(ageMs / (60 * 60 * 1000));
      findings.push({
        check: "stale-claim",
        project,
        message: `slot-${claim.slot} has been CLAIMED (ticket #${claim.ticket}) for ${ageHours}h — assigned but never started`,
      });
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------
// env drift
// ---------------------------------------------------------------------------

export interface EnvDriftInput {
  slot: number;
  file: string;
  /** undefined => the file is missing on that side. */
  mainContent: string | undefined;
  slotContent: string | undefined;
}

/** Diffs each slot's `env_files` against the main checkout's, per spec —
 * `wtm sync-env` is the remedy this check points at; `doctor` itself never
 * writes. */
export function checkEnvDrift(project: string, inputs: EnvDriftInput[]): DoctorFinding[] {
  const findings: DoctorFinding[] = [];
  for (const d of inputs) {
    if (d.mainContent === d.slotContent) continue;
    let detail: string;
    if (d.mainContent === undefined) detail = "present in the slot but not in the main checkout";
    else if (d.slotContent === undefined) detail = "missing in the slot (present in the main checkout)";
    else detail = "differs from the main checkout";
    findings.push({
      check: "env-drift",
      project,
      message: `slot-${d.slot}: ${d.file} ${detail} — run 'wtm sync-env ${d.slot}' to refresh`,
    });
  }
  return findings;
}

// ---------------------------------------------------------------------------
// git worktree list vs pool_dir consistency
// ---------------------------------------------------------------------------

export interface WorktreeConsistencyInput {
  /** Canonicalized `pool_dir` (config canonicalizes it via realpath at load
   * time), so path-containment checks against the equally-canonicalized
   * `registeredPaths` below are symlink-safe. */
  poolDir: string;
  /** Canonicalized worktree paths `git worktree list` reports, excluding
   * the main checkout itself. May include worktrees living *outside*
   * `pool_dir` — ad-hoc per-ticket worktrees from before adoption, per the
   * spec's "Adopting an existing repo" flow. */
  registeredPaths: string[];
  /** Canonicalized directory entries actually present under `pool_dir`. */
  poolDirEntries: string[];
  /** Raw `git worktree prune --dry-run --verbose` output; empty when
   * there's nothing stale to prune. */
  pruneDryRunOutput: string;
}

export function checkWorktreeConsistency(project: string, input: WorktreeConsistencyInput): DoctorFinding[] {
  const findings: DoctorFinding[] = [];
  const registered = new Set(input.registeredPaths);
  const onDisk = new Set(input.poolDirEntries);

  for (const dir of input.poolDirEntries) {
    if (!registered.has(dir)) {
      findings.push({
        check: "worktree-consistency",
        project,
        message: `${dir} exists under pool_dir but is not registered as a git worktree`,
      });
    }
  }
  for (const path of input.registeredPaths) {
    // Only worktrees under pool_dir can be judged against poolDirEntries —
    // a registered worktree living elsewhere isn't "missing on disk", it's
    // an ad-hoc worktree (the spec's adoption scenario) worth its own,
    // accurate call-out. isPathInside (not plain startsWith) so /pool
    // never claims /pool2's worktrees.
    if (!isPathInside(path, input.poolDir)) {
      findings.push({
        check: "worktree-consistency",
        project,
        message: `${path} is a registered git worktree outside pool_dir (ad-hoc; consider folding it into a slot or removing it after its PR merges)`,
      });
      continue;
    }
    if (!onDisk.has(path)) {
      findings.push({
        check: "worktree-consistency",
        project,
        message: `${path} is registered as a git worktree but its directory is missing on disk`,
      });
    }
  }
  const pruneLines = input.pruneDryRunOutput
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  for (const line of pruneLines) {
    findings.push({
      check: "worktree-consistency",
      project,
      message: `stale worktree bookkeeping: ${line} — run 'git worktree prune'`,
    });
  }
  return findings;
}

// ---------------------------------------------------------------------------
// merged branches / duplicate tickets (derived straight from SlotState[])
// ---------------------------------------------------------------------------

export function checkMergedBranches(project: string, states: SlotState[]): DoctorFinding[] {
  return states
    .filter((s) => s.slot !== "main" && s.state === "MERGED")
    .map((s) => ({
      check: "merged-branch" as const,
      project,
      message: `slot-${s.slot} (#${s.ticket ?? "?"}, '${s.branch}') has a merged PR — run 'wtm free ${s.slot}' to reclaim it`,
    }));
}

export function checkDuplicateTickets(project: string, states: SlotState[]): DoctorFinding[] {
  const byTicket = new Map<string, SlotState[]>();
  for (const s of states) {
    if (s.ticket === undefined) continue;
    const list = byTicket.get(s.ticket);
    if (list) {
      list.push(s);
    } else {
      byTicket.set(s.ticket, [s]);
    }
  }

  const findings: DoctorFinding[] = [];
  for (const [ticket, list] of byTicket) {
    if (list.length > 1) {
      const where = list.map((s) => (s.slot === "main" ? "the main checkout" : `slot-${s.slot}`)).join(", ");
      findings.push({
        check: "duplicate-ticket",
        project,
        message: `ticket #${ticket} is checked out in multiple places: ${where}`,
      });
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------
// composition
// ---------------------------------------------------------------------------

export interface ProjectDoctorInput {
  project: ProjectConfig;
  states: SlotState[];
  urlProbes: UrlProbeResult[];
  allowlistEnv: AllowlistEnvInput;
  claims: ClaimAgeInput[];
  envDrift: EnvDriftInput[];
  worktreeConsistency: WorktreeConsistencyInput;
}

/** Every per-project check, concatenated. */
export function runProjectDoctorChecks(input: ProjectDoctorInput, now: Date): DoctorFinding[] {
  const name = input.project.name;
  return [
    ...checkDoctorUrls(name, input.urlProbes),
    ...checkAllowlistEnv(input.project, input.allowlistEnv),
    ...checkStaleClaims(name, input.claims, now),
    ...checkEnvDrift(name, input.envDrift),
    ...checkWorktreeConsistency(name, input.worktreeConsistency),
    ...checkMergedBranches(name, input.states),
    ...checkDuplicateTickets(name, input.states),
  ];
}

export interface DoctorInput {
  /** Full config (every configured project) — needed by the one global
   * check even when `projects` below is scoped to fewer of them. */
  config: WtmConfig;
  /** The project(s) `wtm doctor` was scoped to run per-project checks for. */
  projects: ProjectDoctorInput[];
}

/** Every finding across the global check plus every scoped project's
 * per-project checks — the top-level entry point `cli/doctor.ts` calls after
 * gathering. `now` is threaded through explicitly (rather than defaulted to
 * `new Date()`) so this stays pure/deterministic for tests. */
export function runDoctorChecks(input: DoctorInput, now: Date): DoctorFinding[] {
  return [
    ...checkPortDisjointnessFinding(input.config),
    ...input.projects.flatMap((p) => runProjectDoctorChecks(p, now)),
  ];
}
