/**
 * Renders `SlotState[]` as the `wtm ls` table. Pure formatting only — no
 * subprocess/filesystem access — but lives in `cli/` (not `core/`) since
 * rendering is presentation, not derivation.
 */
import type { SlotState } from "../core/slot-state.ts";

const HEADERS = ["SLOT", "PORT", "STATE", "TICKET", "BRANCH", "PR", "DIRTY", "Δmain"];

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

function rowCells(s: SlotState): string[] {
  return [
    String(s.slot),
    String(s.port),
    s.state,
    formatTicket(s),
    s.branch ?? "—",
    formatPr(s),
    formatDirty(s),
    formatDelta(s),
  ];
}

/** Render one project's slots as an aligned, header-first table (no group
 * header — that's the caller's job for `--all`). */
export function renderTable(states: SlotState[]): string {
  const rows = states.map(rowCells);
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
export function renderGroup(name: string, repo: string, poolDir: string, states: SlotState[]): string {
  return `${renderGroupHeader(name, repo, poolDir)}\n${renderTable(states)}`;
}
