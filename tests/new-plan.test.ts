import { describe, expect, test } from "bun:test";
import { findActiveTicket, planNew, selectFreeSlot, selectMergedSlot } from "../src/core/new-plan.ts";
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
    handoffMsg: "start with /go {ticket}",
    ...overrides,
  };
}

function slot(overrides: Partial<SlotState> & { slot: number | "main" }): SlotState {
  return {
    port: 4000 + (typeof overrides.slot === "number" ? overrides.slot : 0),
    path: `/pool/slot-${overrides.slot}`,
    state: "FREE",
    clearClaim: false,
    ...overrides,
  };
}

describe("findActiveTicket", () => {
  test("matches a branch-derived ticket", () => {
    const states = [slot({ slot: 1, state: "BUSY", ticket: "333", branch: "dev/issue-333-x" })];
    expect(findActiveTicket(states, "333")).toBe(states[0]);
  });

  test("matches a claim-derived ticket", () => {
    const states = [slot({ slot: 1, state: "CLAIMED", ticket: "17" })];
    expect(findActiveTicket(states, "17")).toBe(states[0]);
  });

  test("matches a ticket checked out in the main checkout", () => {
    const states = [slot({ slot: "main", state: "BUSY", ticket: "213", branch: "dev/issue-213-x" })];
    expect(findActiveTicket(states, "213")).toBe(states[0]);
  });

  test("returns undefined when no state carries the ticket", () => {
    expect(findActiveTicket([slot({ slot: 1 })], "333")).toBeUndefined();
  });
});

describe("selectFreeSlot / selectMergedSlot", () => {
  test("selectFreeSlot picks the lowest-numbered FREE slot, never main", () => {
    const states = [
      slot({ slot: 1, state: "BUSY", branch: "dev/issue-1-x" }),
      slot({ slot: 2, state: "FREE" }),
      slot({ slot: 3, state: "FREE" }),
      slot({ slot: "main", state: "FREE" }),
    ];
    expect<SlotState | undefined>(selectFreeSlot(states)).toBe(states[1]);
  });

  test("selectMergedSlot picks the lowest-numbered MERGED slot", () => {
    const states = [
      slot({ slot: 1, state: "BUSY", branch: "dev/issue-1-x" }),
      slot({ slot: 2, state: "MERGED", branch: "dev/issue-2-x", ticket: "2" }),
      slot({ slot: 3, state: "MERGED", branch: "dev/issue-3-x", ticket: "3" }),
    ];
    expect<SlotState | undefined>(selectMergedSlot(states)).toBe(states[1]);
  });
});

describe("planNew", () => {
  test("refuses when the ticket is already checked out elsewhere", () => {
    const states = [
      slot({ slot: 1, state: "BUSY", ticket: "333", branch: "dev/issue-333-x" }),
      slot({ slot: 2, state: "FREE" }),
    ];
    expect(() => planNew(project(), states, "333", undefined)).toThrow(WtmError);
  });

  test("refuses when the ticket is claimed", () => {
    const states = [slot({ slot: 1, state: "CLAIMED", ticket: "17" }), slot({ slot: 2, state: "FREE" })];
    expect(() => planNew(project(), states, "17", undefined)).toThrow(WtmError);
  });

  test("refuses when the ticket is checked out in the main checkout", () => {
    const states = [
      slot({ slot: 1, state: "FREE" }),
      slot({ slot: "main", state: "BUSY", ticket: "213", branch: "dev/issue-213-x" }),
    ];
    expect(() => planNew(project(), states, "213", undefined)).toThrow(WtmError);
  });

  test("assigns to the lowest FREE slot: worktree exists, no worktree-add step", () => {
    const states = [
      slot({ slot: 1, state: "BUSY", branch: "dev/issue-1-x" }),
      slot({ slot: 2, state: "FREE", dirty: false, aheadBehind: { ahead: 0, behind: 1 } }),
      slot({ slot: 3, state: "FREE", dirty: false }),
    ];
    const plan = planNew(project(), states, "42", undefined);
    expect(plan.slot).toBe(2);
    expect(plan.steps.map((s) => s.kind)).toEqual([
      "fetch",
      "checkout-detach",
      "write-claim",
      "copy-env-file",
      "run-setup",
    ]);
    expect(plan.warnings).toEqual([]);
    expect(plan.handoff).toEqual({
      slot: 2,
      path: "/pool/slot-2",
      port: 4002,
      ticket: "42",
      slug: undefined,
      handoffMsg: "start with /go {ticket}",
    });
  });

  test("pool growth: FREE slot whose worktree dir doesn't exist yet gets a worktree-add step first", () => {
    // dirty undefined => dir doesn't exist, per slot-state.ts's documented contract.
    const states = [slot({ slot: 1, state: "FREE" })];
    const plan = planNew(project({ poolMax: 1 }), states, "42", undefined);
    expect(plan.steps.map((s) => s.kind)).toEqual([
      "worktree-add",
      "fetch",
      "checkout-detach",
      "write-claim",
      "copy-env-file",
      "run-setup",
    ]);
    const addStep = plan.steps[0]!;
    expect(addStep.kind === "worktree-add" && addStep.ref).toBe("origin/main");
  });

  test("carries slug through to the handoff block only", () => {
    const states = [slot({ slot: 1, state: "FREE", dirty: false })];
    const plan = planNew(project({ poolMax: 1 }), states, "42", "polish-thing");
    expect(plan.handoff.slug).toBe("polish-thing");
    expect(plan.steps.some((s) => JSON.stringify(s).includes("polish-thing"))).toBe(false);
  });

  test("no FREE slot but a MERGED one (fully pushed): reclaims it (release branch, delete branch) then proceeds", () => {
    const states = [
      slot({ slot: 1, state: "BUSY", branch: "dev/issue-1-x", dirty: false }),
      slot({
        slot: 2,
        state: "MERGED",
        ticket: "17",
        branch: "dev/issue-17-x",
        dirty: false,
        pr: { kind: "known", number: 5, state: "MERGED" },
      }),
    ];
    const plan = planNew(project(), states, "42", undefined, { unpushedCount: 0 });
    expect(plan.slot).toBe(2);
    expect(plan.steps.map((s) => s.kind)).toEqual([
      "checkout-detach",
      "delete-branch",
      "fetch",
      "checkout-detach",
      "write-claim",
      "copy-env-file",
      "run-setup",
    ]);
    const deleteStep = plan.steps.find((s) => s.kind === "delete-branch");
    expect(deleteStep && deleteStep.kind === "delete-branch" && deleteStep.branch).toBe("dev/issue-17-x");
    expect(plan.warnings.some((w) => w.includes("reclaimed"))).toBe(true);
  });

  test("refuses to reclaim a dirty MERGED slot (would silently discard work)", () => {
    const states = [
      slot({
        slot: 1,
        state: "MERGED",
        ticket: "17",
        branch: "dev/issue-17-x",
        dirty: true,
        pr: { kind: "known", number: 5, state: "MERGED" },
      }),
    ];
    expect(() => planNew(project({ poolMax: 1 }), states, "42", undefined, { unpushedCount: 0 })).toThrow(WtmError);
  });

  test("refuses to reclaim a MERGED slot whose branch has unpushed commits (same guard as wtm free)", () => {
    const states = [
      slot({
        slot: 1,
        state: "MERGED",
        ticket: "17",
        branch: "dev/issue-17-x",
        dirty: false,
        pr: { kind: "known", number: 5, state: "MERGED" },
      }),
    ];
    try {
      planNew(project({ poolMax: 1 }), states, "42", undefined, { unpushedCount: 2 });
      throw new Error("expected planNew to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(WtmError);
      expect((err as WtmError).message).toContain("2 unpushed commit(s)");
      expect((err as WtmError).message).toContain("wtm free 1 --force");
    }
  });

  test("reclaims a MERGED slot with a pruned/gone upstream (unpushedCount undefined) with a warning — same judgment as wtm free", () => {
    const states = [
      slot({
        slot: 1,
        state: "MERGED",
        ticket: "17",
        branch: "dev/issue-17-x",
        dirty: false,
        pr: { kind: "known", number: 5, state: "MERGED" },
      }),
    ];
    const plan = planNew(project({ poolMax: 1 }), states, "42", undefined, { unpushedCount: undefined });
    expect(plan.slot).toBe(1);
    expect(plan.warnings.some((w) => w.includes("pruned after merge"))).toBe(true);
    expect(plan.warnings.some((w) => w.includes("trusting gh's merged status"))).toBe(true);
    // The branch still gets deleted — gh confirmed the merge.
    expect(plan.steps.some((s) => s.kind === "delete-branch")).toBe(true);
  });

  test("a fully-pushed reclaim (unpushedCount 0) does not get the upstream-gone warning", () => {
    const states = [
      slot({
        slot: 1,
        state: "MERGED",
        ticket: "17",
        branch: "dev/issue-17-x",
        dirty: false,
        pr: { kind: "known", number: 5, state: "MERGED" },
      }),
    ];
    const plan = planNew(project({ poolMax: 1 }), states, "42", undefined, { unpushedCount: 0 });
    expect(plan.warnings.some((w) => w.includes("pruned after merge"))).toBe(false);
  });

  test("refuses to reclaim when reclaimInfo was never supplied at all (unverified = unsafe)", () => {
    const states = [
      slot({
        slot: 1,
        state: "MERGED",
        ticket: "17",
        branch: "dev/issue-17-x",
        dirty: false,
        pr: { kind: "known", number: 5, state: "MERGED" },
      }),
    ];
    try {
      planNew(project({ poolMax: 1 }), states, "42", undefined);
      throw new Error("expected planNew to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(WtmError);
      expect((err as WtmError).message).toContain("not verified");
      // Suggests plain `wtm free` — free itself handles the gone-upstream
      // case without --force now, so the suggestion mustn't demand it.
      expect((err as WtmError).message).toContain("wtm free 1");
      expect((err as WtmError).message).not.toContain("--force");
    }
  });

  test("pool full (no FREE, no MERGED) refuses, mentioning wtm ls", () => {
    const states = [
      slot({ slot: 1, state: "BUSY", branch: "dev/issue-1-x" }),
      slot({ slot: 2, state: "CLAIMED", ticket: "9" }),
    ];
    try {
      planNew(project({ poolMax: 2 }), states, "42", undefined);
      throw new Error("expected planNew to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(WtmError);
      expect((err as WtmError).message).toContain("wtm ls");
    }
  });

  test("no env_files configured produces no copy-env-file steps", () => {
    const states = [slot({ slot: 1, state: "FREE", dirty: false })];
    const plan = planNew(project({ poolMax: 1, envFiles: [] }), states, "42", undefined);
    expect(plan.steps.some((s) => s.kind === "copy-env-file")).toBe(false);
  });

  test("slot_files: stamp steps land after the env refresh and before setup, with {ticket} substituted", () => {
    const states = [slot({ slot: 2, state: "FREE", dirty: false })];
    const proj = project({ slotFiles: [{ path: ".vscode/settings.json", src: "/tpl/vscode-{slot}.json" }] });
    const templates = [
      { path: ".vscode/settings.json", src: "/tpl/vscode-2.json", contents: "slot {slot} port {port} at {path} on #{ticket}" },
    ];
    const plan = planNew(proj, states, "42", undefined, undefined, templates);
    expect(plan.steps.map((s) => s.kind)).toEqual([
      "fetch",
      "checkout-detach",
      "write-claim",
      "copy-env-file",
      "write-file",
      "run-setup",
    ]);
    const step = plan.steps.find((s) => s.kind === "write-file")!;
    expect(step.kind === "write-file" && step.path).toBe("/pool/slot-2/.vscode/settings.json");
    expect(step.kind === "write-file" && step.contents).toBe("slot 2 port 4002 at /pool/slot-2 on #42");
  });

  test("slot_files: a missing resolved src template refuses at plan time", () => {
    const states = [slot({ slot: 1, state: "FREE", dirty: false })];
    const proj = project({ poolMax: 1, slotFiles: [{ path: "a.txt", src: "/tpl/a-{slot}.txt" }] });
    const templates = [{ path: "a.txt", src: "/tpl/a-1.txt", contents: undefined }];
    try {
      planNew(proj, states, "42", undefined, undefined, templates);
      throw new Error("expected planNew to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(WtmError);
      expect((err as WtmError).message).toContain("/tpl/a-1.txt");
    }
  });
});
