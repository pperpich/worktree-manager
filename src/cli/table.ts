/**
 * Renders `SlotState[]` as the `wtm ls` table. Pure formatting only — no
 * subprocess/filesystem access — but lives in `cli/` (not `core/`) since
 * rendering is presentation, not derivation.
 */
import type { SlotState } from "../core/slot-state.ts";

const HEADERS = ["SLOT", "PORT", "STATE", "TICKET", "BRANCH", "PR", "DIRTY", "Δmain", "PATH"];

function formatTicket(s: SlotState): string {
  return s.ticket !== undefined ? `#${s.ticket}` : "—";
}

function formatPr(s: SlotState): string {
  if (s.pr === undefined) return "—";
  if (s.pr.kind === "none") return "—";
  if (s.pr.kind === "unknown") return "?";
  return `#${s.pr.number} ${s.pr.state}`;
}

function formatDirty(s: SlotState): string {
  if (s.dirty === undefined) return "—";
  return s.dirty ? "yes" : "no";
}

/** Δmain is only shown for states where "commits vs default_ref" is
 * meaningful and trustworthy — `BUSY` and `DIRTY-FREE`. It's suppressed for
 * `MERGED` (squash merges make git's own ahead-count misleading once a PR
 * has landed) and for `FREE`/`CLAIMED` (no active branch work to compare). */
function formatDelta(s: SlotState): string {
  if (s.state !== "BUSY" && s.state !== "DIRTY-FREE") return "—";
  if (s.aheadBehind === undefined) return "—";
  return `${s.aheadBehind.ahead}↑ ${s.aheadBehind.behind}↓`;
}

/** Abbreviate `$HOME` to `~` for paste-ability: shells expand `~` on paste,
 * so a copied PATH cell still works as `cd <PATH>` / `code <PATH>`, and the
 * column stays narrow instead of repeating the full home prefix on every
 * row. Only abbreviates on a path-boundary match — `/Users/alice2/x` must
 * not be treated as inside `/Users/alice` — and never abbreviates against a
 * degenerate `home` (`""` or `"/"`, after trimming a trailing slash) since
 * that would turn every absolute path into a `~`-prefixed one. */
export function tildify(path: string, home: string): string {
  const trimmedHome = home.endsWith("/") ? home.slice(0, -1) : home;
  if (trimmedHome === "" || trimmedHome === "/") return path;
  if (path === trimmedHome) return "~";
  if (path.startsWith(`${trimmedHome}/`)) return `~${path.slice(trimmedHome.length)}`;
  return path;
}

function rowCells(s: SlotState, home: string): string[] {
  return [
    String(s.slot),
    String(s.port),
    s.state,
    formatTicket(s),
    s.branch ?? "—",
    formatPr(s),
    formatDirty(s),
    formatDelta(s),
    tildify(s.path, home),
  ];
}

/** Render one project's slots as an aligned, header-first table (no group
 * header — that's the caller's job for `--all`). `home` is threaded in from
 * the caller (`os.homedir()`) rather than read here, so this stays pure and
 * testable without touching the environment. */
export function renderTable(states: SlotState[], home: string): string {
  const rows = states.map((s) => rowCells(s, home));
  const widths = HEADERS.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  const formatRow = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i]!)).join("  ").trimEnd();
  return [formatRow(HEADERS), ...rows.map(formatRow)].join("\n");
}

/** The `--all` view's per-group header line (project name, repo path,
 * pool_dir). Exported on its own so `ls` can render it standalone when a
 * project's gather fails — the group still gets a header, just no table. */
export function renderGroupHeader(name: string, repo: string, poolDir: string): string {
  return `${name}  ${repo}  pool: ${poolDir}`;
}

/** Render the `--all` view: one header line (project name, repo path,
 * pool_dir) followed by that project's table, per group, blank-line
 * separated. */
export function renderGroup(name: string, repo: string, poolDir: string, states: SlotState[], home: string): string {
  return `${renderGroupHeader(name, repo, poolDir)}\n${renderTable(states, home)}`;
}
