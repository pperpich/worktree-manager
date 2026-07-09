import { describe, expect, test } from "bun:test";
import { planFree, planRm } from "../src/core/free-plan.ts";
import { WtmError } from "../src/core/errors.ts";
import type { ProjectConfig } from "../src/core/config.ts";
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
    setupCmd: "yarn install",
    doctorUrls: [],
    doctorEnv: { file: ".env", var: "X" },
    ...overrides,
  };
}

function slot(overrides: Partial<SlotState> & { slot: number | "main" }): SlotState {
  return {
    port: 4000 + (typeof overrides.slot === "number" ? overrides.slot : 0),
    path: `/pool/slot-${overrides.slot}`,
    state: "BUSY",
    clearClaim: false,
    ...overrides,
  };
}

describe("planFree — refusals", () => {
  test("refuses on the main checkout", () => {
    const target = slot({ slot: "main", state: "BUSY", branch: "dev/issue-1-x", dirty: false });
    expect(() => planFree(project(), target, { force: false })).toThrow(WtmError);
  });

  test("refuses an already-FREE slot", () => {
    const target = slot({ slot: 1, state: "FREE", dirty: false });
    expect(() => planFree(project(), target, { force: false })).toThrow(WtmError);
  });

  test("refuses a dirty tree without --force", () => {
    const target = slot({ slot: 1, state: "DIRTY-FREE", dirty: true });
    expect(() => planFree(project(), target, { force: false })).toThrow(WtmError);
  });

  test("refuses unpushed commits (no upstream) without --force", () => {
    const target = slot({ slot: 1, state: "BUSY", branch: "dev/issue-1-x", dirty: false });
    expect(() =>
      planFree(project(), target, { force: false, unpushedCount: undefined }),
    ).toThrow(WtmError);
  });

  test("refuses unpushed commits (positive count) without --force", () => {
    const target = slot({ slot: 1, state: "BUSY", branch: "dev/issue-1-x", dirty: false });
    expect(() => planFree(project(), target, { force: false, unpushedCount: 2 })).toThrow(WtmError);
  });

  test("does not refuse when up to date with upstream (count 0) and clean", () => {
    const target = slot({ slot: 1, state: "BUSY", branch: "dev/issue-1-x", dirty: false });
    expect(() => planFree(project(), target, { force: false, unpushedCount: 0 })).not.toThrow();
  });

  test("a CLAIMED slot (no branch yet) is freeable without any dirty/unpushed refusal", () => {
    const target = slot({ slot: 1, state: "CLAIMED", ticket: "9", dirty: false });
    const plan = planFree(project(), target, { force: false });
    expect(plan.steps.map((s) => s.kind)).toEqual(["checkout-detach", "remove-claim"]);
  });
});

describe("planFree — --force warnings", () => {
  test("dirty --force includes the discard detail as a warning, not a throw", () => {
    const target = slot({ slot: 1, state: "DIRTY-FREE", dirty: true });
    const plan = planFree(project(), target, { force: true, dirtyDetail: " M web/.env\n?? scratch.txt" });
    expect(plan.warnings.some((w) => w.includes("scratch.txt"))).toBe(true);
  });

  test("unpushed --force includes the commit list as a warning", () => {
    const target = slot({ slot: 1, state: "BUSY", branch: "dev/issue-1-x", dirty: false });
    const plan = planFree(project(), target, {
      force: true,
      unpushedCount: 2,
      unpushedCommits: ["abc123 fix thing", "def456 more fix"],
    });
    expect(plan.warnings.some((w) => w.includes("abc123 fix thing"))).toBe(true);
  });

  test("no-upstream --force warns distinctly (no commit list to show)", () => {
    const target = slot({ slot: 1, state: "BUSY", branch: "dev/issue-1-x", dirty: false });
    const plan = planFree(project(), target, { force: true, unpushedCount: undefined });
    expect(plan.warnings.some((w) => w.includes("no upstream"))).toBe(true);
  });
});

describe("planFree — PR-not-merged warning and branch deletion gating", () => {
  test("BUSY (PR open) warns and does not delete the branch", () => {
    const target = slot({
      slot: 1,
      state: "BUSY",
      branch: "dev/issue-1-x",
      dirty: false,
      pr: { kind: "known", number: 5, state: "OPEN" },
    });
    const plan = planFree(project(), target, { force: false, unpushedCount: 0 });
    expect(plan.warnings.some((w) => w.includes("not merged"))).toBe(true);
    expect(plan.steps.some((s) => s.kind === "delete-branch")).toBe(false);
  });

  test("offline (PR state unknown) warns distinctly and does not delete the branch", () => {
    const target = slot({
      slot: 1,
      state: "BUSY",
      branch: "dev/issue-1-x",
      dirty: false,
      pr: { kind: "unknown" },
    });
    const plan = planFree(project(), target, { force: false, unpushedCount: 0 });
    expect(plan.warnings.some((w) => w.includes("offline"))).toBe(true);
    expect(plan.steps.some((s) => s.kind === "delete-branch")).toBe(false);
  });

  test("MERGED with a pruned/gone upstream (unpushedCount undefined) warns instead of refusing — gh's merged answer wins", () => {
    const target = slot({
      slot: 1,
      state: "MERGED",
      branch: "dev/issue-1-x",
      dirty: false,
      pr: { kind: "known", number: 5, state: "MERGED" },
    });
    const plan = planFree(project(), target, { force: false, unpushedCount: undefined });
    expect(plan.warnings.some((w) => w.includes("pruned after merge"))).toBe(true);
    // The branch still gets deleted — gh confirmed the merge.
    expect(plan.steps.some((s) => s.kind === "delete-branch")).toBe(true);
  });

  test("MERGED with a *positive* unpushed count still refuses without --force (real local-only work)", () => {
    const target = slot({
      slot: 1,
      state: "MERGED",
      branch: "dev/issue-1-x",
      dirty: false,
      pr: { kind: "known", number: 5, state: "MERGED" },
    });
    expect(() => planFree(project(), target, { force: false, unpushedCount: 2 })).toThrow(WtmError);
  });

  test("MERGED deletes the branch via git branch -D, gated on gh's answer, and warns nothing about merge status", () => {
    const target = slot({
      slot: 1,
      state: "MERGED",
      branch: "dev/issue-1-x",
      ticket: "1",
      dirty: false,
      pr: { kind: "known", number: 5, state: "MERGED" },
    });
    const plan = planFree(project(), target, { force: false, unpushedCount: 0 });
    const deleteStep = plan.steps.find((s) => s.kind === "delete-branch");
    expect(deleteStep).toBeDefined();
    expect(deleteStep && deleteStep.kind === "delete-branch" && deleteStep.branch).toBe("dev/issue-1-x");
    expect(plan.warnings.some((w) => w.includes("not merged"))).toBe(false);
  });

  test("always includes checkout-detach to default_ref and remove-claim", () => {
    const target = slot({
      slot: 1,
      state: "MERGED",
      branch: "dev/issue-1-x",
      dirty: false,
      pr: { kind: "known", number: 5, state: "MERGED" },
    });
    const plan = planFree(project({ defaultRef: "origin/main" }), target, { force: false, unpushedCount: 0 });
    const checkout = plan.steps.find((s) => s.kind === "checkout-detach");
    expect(checkout && checkout.kind === "checkout-detach" && checkout.ref).toBe("origin/main");
    expect(plan.steps.some((s) => s.kind === "remove-claim")).toBe(true);
  });

  test("checkout-detach's force flag mirrors opts.force, so --force actually discards (see plan.ts)", () => {
    const target = slot({ slot: 1, state: "DIRTY-FREE", dirty: true });
    const forced = planFree(project(), target, { force: true });
    const unforced = planFree(project(), slot({ slot: 1, state: "CLAIMED", ticket: "9", dirty: false }), {
      force: false,
    });
    const forcedCheckout = forced.steps.find((s) => s.kind === "checkout-detach");
    const unforcedCheckout = unforced.steps.find((s) => s.kind === "checkout-detach");
    expect(forcedCheckout && forcedCheckout.kind === "checkout-detach" && forcedCheckout.force).toBe(true);
    expect(unforcedCheckout && unforcedCheckout.kind === "checkout-detach" && unforcedCheckout.force).toBe(false);
  });

  test("always warns to update the external board", () => {
    const target = slot({ slot: 1, state: "CLAIMED", ticket: "9", dirty: false });
    const plan = planFree(project(), target, { force: false });
    expect(plan.warnings.some((w) => w.includes("external planning board"))).toBe(true);
  });
});

describe("planRm", () => {
  test("plans worktree-remove + (delete-branch when merged) + worktree-prune, no checkout-detach", () => {
    const target = slot({
      slot: 1,
      state: "MERGED",
      branch: "dev/issue-1-x",
      dirty: false,
      pr: { kind: "known", number: 5, state: "MERGED" },
    });
    const plan = planRm(project(), target, { force: false, unpushedCount: 0 });
    expect(plan.steps.map((s) => s.kind)).toEqual(["worktree-remove", "delete-branch", "worktree-prune"]);
  });

  test("BUSY (not merged) skips delete-branch", () => {
    const target = slot({
      slot: 1,
      state: "BUSY",
      branch: "dev/issue-1-x",
      dirty: false,
      pr: { kind: "known", number: 5, state: "OPEN" },
    });
    const plan = planRm(project(), target, { force: false, unpushedCount: 0 });
    expect(plan.steps.map((s) => s.kind)).toEqual(["worktree-remove", "worktree-prune"]);
  });

  test("worktree-remove is forced when the slot is dirty (already confirmed via --force)", () => {
    const target = slot({ slot: 1, state: "DIRTY-FREE", dirty: true });
    const plan = planRm(project(), target, { force: true });
    const removeStep = plan.steps.find((s) => s.kind === "worktree-remove");
    expect(removeStep && removeStep.kind === "worktree-remove" && removeStep.force).toBe(true);
  });

  test("worktree-remove is not forced for a clean, up-to-date slot", () => {
    const target = slot({ slot: 1, state: "CLAIMED", ticket: "9", dirty: false });
    const plan = planRm(project(), target, { force: false });
    const removeStep = plan.steps.find((s) => s.kind === "worktree-remove");
    expect(removeStep && removeStep.kind === "worktree-remove" && removeStep.force).toBe(false);
  });

  test("delete-branch runs against project.repo, not the (about to be removed) slot path", () => {
    const target = slot({
      slot: 1,
      state: "MERGED",
      branch: "dev/issue-1-x",
      dirty: false,
      pr: { kind: "known", number: 5, state: "MERGED" },
    });
    const plan = planRm(project({ repo: "/repo/myapp" }), target, { force: false, unpushedCount: 0 });
    const deleteStep = plan.steps.find((s) => s.kind === "delete-branch");
    expect(deleteStep && deleteStep.kind === "delete-branch" && deleteStep.repoPath).toBe("/repo/myapp");
  });

  test("refuses the main checkout and an already-FREE slot, same as planFree", () => {
    expect(() => planRm(project(), slot({ slot: "main", state: "BUSY", branch: "x", dirty: false }), { force: false })).toThrow(
      WtmError,
    );
    expect(() => planRm(project(), slot({ slot: 1, state: "FREE", dirty: false }), { force: false })).toThrow(WtmError);
  });
});
