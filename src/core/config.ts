import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, resolve, sep } from "node:path";
import { WtmError } from "./errors.ts";

/** Raised for any structural/type/value problem in `config.toml`, or for
 * port-range collisions found on every config load. Always carries a
 * human-readable message naming the offending project(s)/field(s)/port(s). */
export class WtmConfigError extends WtmError {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(
      issues.length === 1
        ? issues[0]!
        : `invalid wtm config (${issues.length} issues):\n` +
            issues.map((issue) => `  - ${issue}`).join("\n"),
    );
    this.name = "WtmConfigError";
    this.issues = issues;
  }
}

export interface DoctorEnvConfig {
  /** Path (relative to repo root) of the env file that holds the allowlist var. */
  file: string;
  /** Name of the env var holding the comma/space-separated allowlist. */
  var: string;
}

/** One `[[projects.<name>.slot_files]]` entry: a file stamped into each
 * slot by `wtm new` / `wtm sync-env` (see `core/slot-files.ts`). */
export interface SlotFileConfig {
  /** Destination, relative to the slot root. Must be gitignored in the
   * repo — a tracked destination would make every slot read DIRTY. */
  path: string;
  /** Template file path, `~` expanded; {slot}/{port} are substituted in
   * this path too, so per-slot content is one template file per slot. */
  src: string;
}

export interface ProjectConfig {
  /** Key under [projects.<name>] — not stored in the TOML value itself. */
  name: string;
  /** Absolute path to the main checkout, `~` expanded. */
  repo: string;
  /** Absolute path to the directory holding slot worktrees, `~` expanded. */
  poolDir: string;
  /** Max number of slots; slot k lives at pool_dir/slot-k, port port_base+k. */
  poolMax: number;
  /** Slot k's dev-server port is portBase + k. */
  portBase: number;
  /** Dev-server port of the main checkout (display only, still port-checked). */
  mainPort: number;
  /** Ref new slots are checked out against, e.g. "origin/main". */
  defaultRef: string;
  /** Regex (as source text) used to pull a ticket number out of a branch name. */
  ticketRe: string;
  /** Gitignored env files refreshed from the main checkout on `wtm new`. */
  envFiles: string[];
  /** Shell command run in a freshly-assigned slot, e.g. "cd web && yarn install". */
  setupCmd: string;
  /** Optional template for `wtm open`; supports {path}/{port}/{slot}. */
  openCmd?: string;
  /** Optional named templates for `wtm open <slot|NN> <name>`; each shares
   * `open_cmd`'s {path}/{port}/{slot} substitution. Independent of and
   * alongside `open_cmd` — either, both, or neither may be configured. */
  openCmds?: Record<string, string>;
  /** Optional; files stamped into each slot by `wtm new` (step 7) and
   * re-stamped by `wtm sync-env`. Numbered slots only, never main. */
  slotFiles?: SlotFileConfig[];
  /** Optional message printed by `wtm new` after handoff. */
  handoffMsg?: string;
  /** Optional; URLs `wtm doctor` checks for reachability. Omitted => that
   * check is skipped for this project. */
  doctorUrls?: string[];
  /** Optional; where/what env var `wtm doctor` checks the pool's ports are
   * allowlisted in. Omitted => that check is skipped for this project. */
  doctorEnv?: DoctorEnvConfig;
}

export interface WtmConfig {
  projects: Record<string, ProjectConfig>;
  /** Optional reserved port for the future web UI; validated for disjointness too. */
  uiPort?: number;
}

const MIN_PORT = 1;
const MAX_PORT = 65535;

/** Expand a leading `~` (or `~/...`) to `home` and normalize to an absolute
 * path. Callers must only pass absolute or `~`-prefixed paths —
 * `isConfigPathShape` enforces that during validation; anything else is
 * returned unchanged. Pure: no filesystem access. */
export function expandPath(p: string, home: string = homedir()): string {
  let expanded = p;
  if (expanded === "~") {
    expanded = home;
  } else if (expanded.startsWith("~/")) {
    expanded = home + expanded.slice(1);
  }
  return isAbsolute(expanded) ? resolve(expanded) : expanded;
}

/** Config paths must be absolute or `~`-prefixed — never cwd-relative, so
 * parsing stays independent of where `wtm` happens to be invoked from. */
function isConfigPathShape(p: string): boolean {
  return p === "~" || p.startsWith("~/") || isAbsolute(p);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isPositiveInt(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v > 0;
}

function isPort(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= MIN_PORT && v <= MAX_PORT;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === "string");
}

/** Pull a required string field, recording an issue (and returning
 * undefined) if it's missing or the wrong type. */
function reqString(
  obj: Record<string, unknown>,
  key: string,
  prefix: string,
  issues: string[],
): string | undefined {
  const v = obj[key];
  if (!isNonEmptyString(v)) {
    issues.push(`${prefix}.${key} must be a non-empty string (got ${describe(v)})`);
    return undefined;
  }
  return v;
}

function reqPort(
  obj: Record<string, unknown>,
  key: string,
  prefix: string,
  issues: string[],
): number | undefined {
  const v = obj[key];
  if (!isPort(v)) {
    issues.push(
      `${prefix}.${key} must be an integer port in [${MIN_PORT}, ${MAX_PORT}] (got ${describe(v)})`,
    );
    return undefined;
  }
  return v;
}

function reqPositiveInt(
  obj: Record<string, unknown>,
  key: string,
  prefix: string,
  issues: string[],
): number | undefined {
  const v = obj[key];
  if (!isPositiveInt(v)) {
    issues.push(`${prefix}.${key} must be a positive integer (got ${describe(v)})`);
    return undefined;
  }
  return v;
}

function reqStringArray(
  obj: Record<string, unknown>,
  key: string,
  prefix: string,
  issues: string[],
): string[] | undefined {
  const v = obj[key];
  if (!isStringArray(v)) {
    issues.push(`${prefix}.${key} must be an array of strings (got ${describe(v)})`);
    return undefined;
  }
  return v;
}

function optString(obj: Record<string, unknown>, key: string, prefix: string, issues: string[]): string | undefined {
  const v = obj[key];
  if (v === undefined) return undefined;
  if (!isNonEmptyString(v)) {
    issues.push(`${prefix}.${key} must be a non-empty string when present (got ${describe(v)})`);
    return undefined;
  }
  return v;
}

function describe(v: unknown): string {
  if (v === undefined) return "undefined";
  if (v === null) return "null";
  if (Array.isArray(v)) return "an array";
  if (typeof v === "object") return "a table";
  return JSON.stringify(v);
}

function optStringArray(
  obj: Record<string, unknown>,
  key: string,
  prefix: string,
  issues: string[],
): string[] | undefined {
  const v = obj[key];
  if (v === undefined) return undefined;
  if (!isStringArray(v)) {
    issues.push(`${prefix}.${key} must be an array of strings when present (got ${describe(v)})`);
    return undefined;
  }
  return v;
}

/** `doctor_env` is optional (absent => `wtm doctor` skips the allowlist-env
 * check for this project), but when present it must be well-formed. */
function parseDoctorEnv(
  obj: Record<string, unknown>,
  prefix: string,
  issues: string[],
): DoctorEnvConfig | undefined {
  const v = obj.doctor_env;
  if (v === undefined) return undefined;
  if (!isPlainObject(v)) {
    issues.push(`${prefix}.doctor_env must be a table with 'file' and 'var' string keys (got ${describe(v)})`);
    return undefined;
  }
  const file = reqString(v, "file", `${prefix}.doctor_env`, issues);
  const varName = reqString(v, "var", `${prefix}.doctor_env`, issues);
  if (file === undefined || varName === undefined) return undefined;
  return { file, var: varName };
}

/** `open_cmds` is optional (absent => `wtm open <slot|NN>` only has the
 * default `open_cmd` action, if that's configured), but when present it must
 * be a table of name -> non-empty command string. Every value is validated —
 * one bad entry doesn't silently drop the rest, it's a loud config error like
 * everything else in this file. */
function parseOpenCmds(
  obj: Record<string, unknown>,
  prefix: string,
  issues: string[],
): Record<string, string> | undefined {
  const v = obj.open_cmds;
  if (v === undefined) return undefined;
  if (!isPlainObject(v)) {
    issues.push(`${prefix}.open_cmds must be a table of name -> command string (got ${describe(v)})`);
    return undefined;
  }
  const openCmds: Record<string, string> = {};
  for (const [name, value] of Object.entries(v)) {
    if (!isNonEmptyString(value)) {
      issues.push(`${prefix}.open_cmds.${name} must be a non-empty string (got ${describe(value)})`);
      continue;
    }
    openCmds[name] = value;
  }
  return openCmds;
}

/** `slot_files` is optional (absent => nothing extra is stamped into
 * slots), but when present it must be an array of { path, src } tables.
 * Every entry is validated — one bad entry doesn't silently drop the rest,
 * same policy as open_cmds. `src` gets the same absolute-or-`~` shape check
 * as repo/pool_dir (it's read at plan time, so it must not depend on cwd)
 * and is `~`-expanded here; {slot}/{port} placeholders survive expansion
 * untouched and are resolved per slot at plan time. */
function parseSlotFiles(
  obj: Record<string, unknown>,
  prefix: string,
  home: string,
  issues: string[],
): SlotFileConfig[] | undefined {
  const v = obj.slot_files;
  if (v === undefined) return undefined;
  if (!Array.isArray(v)) {
    issues.push(`${prefix}.slot_files must be an array of { path, src } tables (got ${describe(v)})`);
    return undefined;
  }
  const entries: SlotFileConfig[] = [];
  for (let i = 0; i < v.length; i++) {
    const entryPrefix = `${prefix}.slot_files[${i}]`;
    const entry = v[i];
    if (!isPlainObject(entry)) {
      issues.push(`${entryPrefix} must be a table with 'path' and 'src' string keys (got ${describe(entry)})`);
      continue;
    }
    const path = reqString(entry, "path", entryPrefix, issues);
    const src = reqString(entry, "src", entryPrefix, issues);
    if (src !== undefined && !isConfigPathShape(src)) {
      issues.push(`${entryPrefix}.src must be an absolute path or start with '~' (got ${JSON.stringify(src)})`);
      continue;
    }
    if (path === undefined || src === undefined) continue;
    entries.push({ path, src: expandPath(src, home) });
  }
  return entries;
}

function parseProject(
  name: string,
  raw: unknown,
  home: string,
  issues: string[],
): ProjectConfig | undefined {
  const prefix = `projects.${name}`;
  if (!isPlainObject(raw)) {
    issues.push(`${prefix} must be a table`);
    return undefined;
  }

  const before = issues.length;

  const repoRaw = reqString(raw, "repo", prefix, issues);
  const poolDirRaw = reqString(raw, "pool_dir", prefix, issues);
  const poolMax = reqPositiveInt(raw, "pool_max", prefix, issues);
  const portBase = reqPort(raw, "port_base", prefix, issues);
  const mainPort = reqPort(raw, "main_port", prefix, issues);
  const defaultRef = reqString(raw, "default_ref", prefix, issues);
  const ticketRe = reqString(raw, "ticket_re", prefix, issues);
  const envFiles = reqStringArray(raw, "env_files", prefix, issues);
  const setupCmd = reqString(raw, "setup_cmd", prefix, issues);
  const doctorUrls = optStringArray(raw, "doctor_urls", prefix, issues);
  const doctorEnv = parseDoctorEnv(raw, prefix, issues);
  const openCmd = optString(raw, "open_cmd", prefix, issues);
  const openCmds = parseOpenCmds(raw, prefix, issues);
  const slotFiles = parseSlotFiles(raw, prefix, home, issues);
  const handoffMsg = optString(raw, "handoff_msg", prefix, issues);

  for (const [key, value] of [["repo", repoRaw], ["pool_dir", poolDirRaw]] as const) {
    if (value !== undefined && !isConfigPathShape(value)) {
      issues.push(
        `${prefix}.${key} must be an absolute path or start with '~' (got ${JSON.stringify(value)})`,
      );
    }
  }

  if (ticketRe !== undefined) {
    try {
      new RegExp(ticketRe);
    } catch (err) {
      issues.push(`${prefix}.ticket_re is not a valid regular expression: ${(err as Error).message}`);
    }
  }

  if (portBase !== undefined && poolMax !== undefined && portBase + poolMax > MAX_PORT) {
    issues.push(
      `${prefix}: port_base (${portBase}) + pool_max (${poolMax}) exceeds the maximum valid port ${MAX_PORT}`,
    );
  }

  // If anything above failed, bail out for this project rather than
  // constructing a partially-valid record.
  if (issues.length > before) return undefined;

  return {
    name,
    repo: expandPath(repoRaw!, home),
    poolDir: expandPath(poolDirRaw!, home),
    poolMax: poolMax!,
    portBase: portBase!,
    mainPort: mainPort!,
    defaultRef: defaultRef!,
    ticketRe: ticketRe!,
    envFiles: envFiles!,
    setupCmd: setupCmd!,
    openCmd,
    openCmds,
    slotFiles,
    handoffMsg,
    doctorUrls,
    doctorEnv,
  };
}

export interface ParseConfigOptions {
  /** Home directory used to expand `~` in paths; defaults to the real home
   * dir. Tests should override this to avoid depending on (or touching) the
   * real filesystem. */
  home?: string;
}

/** Pure validation/transformation of an already-TOML-parsed value into a
 * `WtmConfig`. Throws `WtmConfigError` (never prints, never exits) on any
 * structural, type, or value problem — including port overlap, which this
 * always checks before returning. */
export function parseConfig(raw: unknown, opts: ParseConfigOptions = {}): WtmConfig {
  const home = opts.home ?? homedir();
  const issues: string[] = [];

  if (!isPlainObject(raw)) {
    throw new WtmConfigError(["config root must be a TOML table"]);
  }

  const rawProjects = raw.projects;
  if (!isPlainObject(rawProjects) || Object.keys(rawProjects).length === 0) {
    throw new WtmConfigError([
      "config must define at least one [projects.<name>] block",
    ]);
  }

  const projects: Record<string, ProjectConfig> = {};
  for (const name of Object.keys(rawProjects)) {
    const project = parseProject(name, rawProjects[name], home, issues);
    if (project !== undefined) {
      projects[name] = project;
    }
  }

  let uiPort: number | undefined;
  const rawGlobal = raw.global;
  if (rawGlobal !== undefined) {
    if (!isPlainObject(rawGlobal)) {
      issues.push(`global must be a table (got ${describe(rawGlobal)})`);
    } else if (rawGlobal.ui_port !== undefined) {
      uiPort = reqPort(rawGlobal, "ui_port", "global", issues);
    }
  }

  if (issues.length > 0) {
    throw new WtmConfigError(issues);
  }

  const config: WtmConfig = { projects, uiPort };
  checkPortDisjointness(config);
  return config;
}

interface PortClaim {
  port: number;
  owner: string;
  kind: string;
}

/** Every project statically claims `[port_base+1, port_base+pool_max]` plus
 * its `main_port`; `[global].ui_port` claims one more. This verifies all
 * claimed ports — across every project — are pairwise disjoint, and throws a
 * `WtmConfigError` naming every colliding project/port if not. Exported so
 * `wtm doctor` (M5) can run the same check ad hoc, per spec. */
export function checkPortDisjointness(config: WtmConfig): void {
  const claims: PortClaim[] = [];

  for (const [name, project] of Object.entries(config.projects)) {
    for (let slot = 1; slot <= project.poolMax; slot++) {
      claims.push({ port: project.portBase + slot, owner: name, kind: `slot ${slot}` });
    }
    claims.push({ port: project.mainPort, owner: name, kind: "main_port" });
  }

  if (config.uiPort !== undefined) {
    claims.push({ port: config.uiPort, owner: "global", kind: "ui_port" });
  }

  const byPort = new Map<number, PortClaim[]>();
  for (const claim of claims) {
    const list = byPort.get(claim.port);
    if (list) {
      list.push(claim);
    } else {
      byPort.set(claim.port, [claim]);
    }
  }

  const issues: string[] = [];
  for (const port of [...byPort.keys()].sort((a, b) => a - b)) {
    const claimants = byPort.get(port)!;
    if (claimants.length > 1) {
      const desc = claimants.map((c) => `${c.owner} (${c.kind})`).join(" and ");
      issues.push(`port ${port} is claimed by more than one source: ${desc}`);
    }
  }

  if (issues.length > 0) {
    throw new WtmConfigError(issues);
  }
}

export const DEFAULT_CONFIG_PATH = "~/.config/wtm/config.toml";

/** Canonicalize a path via realpath when it exists (resolving symlinks, e.g.
 * /tmp -> /private/tmp on macOS); return it unchanged when it doesn't —
 * config may legitimately predate directory creation (pool growth). Exported
 * so `gather.ts` can canonicalize `git worktree list` entries and lookup
 * targets the same way `loadConfig` canonicalizes `repo`/`pool_dir`, keeping
 * both sides of the worktree-path comparison symlink-safe. */
export async function canonicalizeIfExists(p: string): Promise<string> {
  try {
    return await realpath(p);
  } catch {
    return p;
  }
}

/** Read + parse + validate the config file at `path` (default
 * `~/.config/wtm/config.toml`), then canonicalize each project's repo and
 * pool_dir via realpath (when they exist) so path-containment checks like
 * `inferProjectName` aren't fooled by symlinks. The filesystem boundary for
 * config — `parseConfig`/`inferProjectName` stay pure. */
export async function loadConfig(path: string = expandPath(DEFAULT_CONFIG_PATH)): Promise<WtmConfig> {
  const file = Bun.file(path);
  if (!(await file.exists())) {
    throw new WtmConfigError([`config file not found: ${path}`]);
  }

  const text = await file.text();
  let raw: unknown;
  try {
    raw = Bun.TOML.parse(text);
  } catch (err) {
    throw new WtmConfigError([`failed to parse TOML at ${path}: ${(err as Error).message}`]);
  }

  const config = parseConfig(raw);
  for (const project of Object.values(config.projects)) {
    project.repo = await canonicalizeIfExists(project.repo);
    project.poolDir = await canonicalizeIfExists(project.poolDir);
  }
  return config;
}

/** Path helpers shared with `core/project.ts`. */
export function isPathInside(candidate: string, root: string): boolean {
  const normalizedRoot = root.endsWith(sep) ? root : root + sep;
  return candidate === root || candidate.startsWith(normalizedRoot);
}
