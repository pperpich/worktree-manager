import { describe, expect, test } from "bun:test";
import { deriveSlotState, extractTicket, type SlotGatherInput } from "../src/core/slot-state.ts";

const TICKET_RE = "issues?-([0-9]+)";

function baseInput(overrides: Partial<SlotGatherInput> = {}): SlotGatherInput {
  return {
    slot: 1,
    port: 4001,
    path: "/pool/slot-1",
    git: { exists: true, dirty: false },
    ...overrides,
  };
}

describe("deriveSlotState — one case per state-table row", () => {
  test("FREE: detached at (or behind) default_ref, clean tree, no claim", () => {
    const input = baseInput({
      git: { exists: true, dirty: false, aheadBehind: { ahead: 0, behind: 3 } },
    });
    const state = deriveSlotState(input, TICKET_RE);
    expect(state.state).toBe("FREE");
    expect(state.branch).toBeUndefined();
    expect(state.ticket).toBeUndefined();
    expect(state.clearClaim).toBe(false);
  });

  test("FREE: a slot whose worktree dir doesn't exist yet (pool growth headroom)", () => {
    const input = baseInput({ git: { exists: false } });
    const state = deriveSlotState(input, TICKET_RE);
    expect(state.state).toBe("FREE");
    expect(state.dirty).toBeUndefined();
    expect(state.aheadBehind).toBeUndefined();
  });

  test("CLAIMED: detached + .wtm-claim present, branch not yet cut", () => {
    const input = baseInput({
      git: { exists: true, dirty: false, aheadBehind: { ahead: 0, behind: 0 } },
      claim: { ticket: "17", claimedAt: "2026-07-01T00:00:00.000Z" },
    });
    const state = deriveSlotState(input, TICKET_RE);
    expect(state.state).toBe("CLAIMED");
    expect(state.ticket).toBe("17");
    expect(state.branch).toBeUndefined();
    expect(state.clearClaim).toBe(false);
  });

  test("BUSY: a branch is checked out", () => {
    const input = baseInput({
      git: {
        exists: true,
        branch: "dev/alice/issue-333-polish",
        dirty: false,
        aheadBehind: { ahead: 0, behind: 2 },
      },
      pr: { kind: "known", number: 141, state: "OPEN" },
    });
    const state = deriveSlotState(input, TICKET_RE);
    expect(state.state).toBe("BUSY");
    expect(state.ticket).toBe("333");
    expect(state.branch).toBe("dev/alice/issue-333-polish");
    expect(state.pr).toEqual({ kind: "known", number: 141, state: "OPEN" });
  });

  test("DIRTY-FREE: detached with uncommitted files", () => {
    const input = baseInput({
      git: { exists: true, dirty: true, aheadBehind: { ahead: 0, behind: 0 } },
    });
    const state = deriveSlotState(input, TICKET_RE);
    expect(state.state).toBe("DIRTY-FREE");
  });

  test("DIRTY-FREE: detached but with local commits ahead of default_ref", () => {
    const input = baseInput({
      git: { exists: true, dirty: false, aheadBehind: { ahead: 2, behind: 0 } },
    });
    const state = deriveSlotState(input, TICKET_RE);
    expect(state.state).toBe("DIRTY-FREE");
  });

  test("MERGED: checked-out branch's PR is merged", () => {
    const input = baseInput({
      git: {
        exists: true,
        branch: "dev/alice/issue-334-cleanup",
        dirty: false,
        aheadBehind: { ahead: 4, behind: 0 },
      },
      pr: { kind: "known", number: 142, state: "MERGED" },
    });
    const state = deriveSlotState(input, TICKET_RE);
    expect(state.state).toBe("MERGED");
    expect(state.ticket).toBe("334");
  });

  test("offline/unknown PR state is treated conservatively as not-merged (BUSY, not MERGED)", () => {
    const input = baseInput({
      git: { exists: true, branch: "dev/issue-9-x", dirty: false },
      pr: { kind: "unknown" },
    });
    const state = deriveSlotState(input, TICKET_RE);
    expect(state.state).toBe("BUSY");
    expect(state.pr).toEqual({ kind: "unknown" });
  });

  test("no PR exists for the branch (gh answered authoritatively) is also not-merged (BUSY, not MERGED)", () => {
    const input = baseInput({
      git: { exists: true, branch: "dev/issue-213-routing", dirty: false },
      pr: { kind: "none" },
    });
    const state = deriveSlotState(input, TICKET_RE);
    expect(state.state).toBe("BUSY");
    expect(state.pr).toEqual({ kind: "none" });
  });
});

describe("deriveSlotState — claim cleanup signal", () => {
  test("clearClaim is true when a branch is checked out and a stale claim file is present", () => {
    const input = baseInput({
      git: { exists: true, branch: "dev/issue-333-x", dirty: false },
      claim: { ticket: "333", claimedAt: "2026-07-01T00:00:00.000Z" },
    });
    const state = deriveSlotState(input, TICKET_RE);
    expect(state.state).toBe("BUSY");
    expect(state.clearClaim).toBe(true);
  });

  test("clearClaim is false when no claim file is present", () => {
    const input = baseInput({ git: { exists: true, branch: "dev/issue-333-x", dirty: false } });
    expect(deriveSlotState(input, TICKET_RE).clearClaim).toBe(false);
  });

  test("clearClaim is false for a CLAIMED slot (branch not cut yet)", () => {
    const input = baseInput({
      git: { exists: true, dirty: false },
      claim: { ticket: "333", claimedAt: "2026-07-01T00:00:00.000Z" },
    });
    expect(deriveSlotState(input, TICKET_RE).clearClaim).toBe(false);
  });
});

describe("extractTicket", () => {
  test("pulls the first capture group out of a branch name", () => {
    expect(extractTicket("dev/alice/issue-333-polish", TICKET_RE)).toBe("333");
    expect(extractTicket("dev/alice/issues-42-fix", TICKET_RE)).toBe("42");
  });

  test("returns undefined when the branch doesn't match", () => {
    expect(extractTicket("main", TICKET_RE)).toBeUndefined();
  });

  test("returns undefined (never throws) for an invalid regex", () => {
    expect(extractTicket("issue-1", "(unterminated")).toBeUndefined();
  });
});
