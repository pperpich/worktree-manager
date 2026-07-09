import { describe, expect, test } from "bun:test";
import { renderGroup, renderGroupHeader, renderTable } from "../src/cli/table.ts";
import type { SlotState } from "../src/core/slot-state.ts";

function busyState(overrides: Partial<SlotState> = {}): SlotState {
  return {
    slot: 1,
    port: 4001,
    path: "/pool/slot-1",
    state: "BUSY",
    ticket: "213",
    branch: "dev/issue-213-routing",
    dirty: false,
    aheadBehind: { ahead: 1, behind: 0 },
    clearClaim: false,
    ...overrides,
  };
}

describe("renderTable — PR column", () => {
  test("pr: { kind: 'none' } (gh: no PR for this branch) renders '—', not '?'", () => {
    const out = renderTable([busyState({ pr: { kind: "none" } })]);
    const dataRow = out.split("\n")[1]!;
    const cells = dataRow.trim().split(/\s{2,}/);
    // SLOT PORT STATE TICKET BRANCH PR DIRTY Δmain
    expect(cells[5]).toBe("—");
  });

  test("pr: { kind: 'unknown' } (offline — PR state unknown) renders '?'", () => {
    const out = renderTable([busyState({ pr: { kind: "unknown" } })]);
    const dataRow = out.split("\n")[1]!;
    const cells = dataRow.trim().split(/\s{2,}/);
    expect(cells[5]).toBe("?");
  });

  test("pr: undefined (no active branch, e.g. FREE) renders '—'", () => {
    const out = renderTable([
      { slot: 2, port: 4002, path: "/pool/slot-2", state: "FREE", clearClaim: false },
    ]);
    const dataRow = out.split("\n")[1]!;
    const cells = dataRow.trim().split(/\s{2,}/);
    expect(cells[5]).toBe("—");
  });

  test("pr: { kind: 'known', ... } renders '#N STATE'", () => {
    const out = renderTable([busyState({ pr: { kind: "known", number: 141, state: "OPEN" } })]);
    const dataRow = out.split("\n")[1]!;
    const cells = dataRow.trim().split(/\s{2,}/);
    expect(cells[5]).toBe("#141 OPEN");
  });
});

describe("renderGroupHeader / renderGroup", () => {
  test("renderGroup's first line matches renderGroupHeader's output", () => {
    const states = [busyState()];
    const header = renderGroupHeader("myapp", "/code/myapp", "/code/worktrees");
    const group = renderGroup("myapp", "/code/myapp", "/code/worktrees", states);
    expect(group.split("\n")[0]).toBe(header);
    expect(group).toContain(renderTable(states));
  });
});
