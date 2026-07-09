import { describe, expect, test } from "bun:test";
import { planSyncEnv } from "../src/core/sync-env-plan.ts";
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
    envFiles: ["web/.env", "web/.env.local"],
    setupCmd: "yarn install",
    doctorUrls: [],
    doctorEnv: { file: ".env", var: "X" },
    ...overrides,
  };
}

function slot(overrides: Partial<SlotState> & { slot: number | "main" }): SlotState {
  return {
    port: 4000,
    path: `/pool/slot-${overrides.slot}`,
    state: "BUSY",
    clearClaim: false,
    ...overrides,
  };
}

describe("planSyncEnv", () => {
  test("one copy-env-file step per (slot, env file) pair", () => {
    const targets = [slot({ slot: 1 }), slot({ slot: 2 })];
    const plan = planSyncEnv(project(), targets);
    expect(plan.slots).toEqual([1, 2]);
    expect(plan.steps).toHaveLength(4);
    expect(plan.steps.every((s) => s.kind === "copy-env-file")).toBe(true);
  });

  test("copies from the main checkout's repo path into each slot's own path", () => {
    const plan = planSyncEnv(project(), [slot({ slot: 1 })]);
    const step = plan.steps[0]!;
    expect(step.kind === "copy-env-file" && step.fromPath).toBe("/repo/myapp/web/.env");
    expect(step.kind === "copy-env-file" && step.toPath).toBe("/pool/slot-1/web/.env");
  });

  test("excludes the main checkout even if passed in targets", () => {
    const targets = [slot({ slot: 1 }), slot({ slot: "main" })];
    const plan = planSyncEnv(project(), targets);
    expect(plan.slots).toEqual([1]);
  });

  test("no env_files configured produces no steps", () => {
    const plan = planSyncEnv(project({ envFiles: [] }), [slot({ slot: 1 })]);
    expect(plan.steps).toEqual([]);
    expect(plan.slots).toEqual([1]);
  });

  test("no targets produces no steps and no slots", () => {
    const plan = planSyncEnv(project(), []);
    expect(plan.steps).toEqual([]);
    expect(plan.slots).toEqual([]);
  });

  test("slot_files: re-stamped per slot after its env copies, ticket from the slot's state", () => {
    const proj = project({ slotFiles: [{ path: "a.txt", src: "/tpl/a-{slot}.txt" }] });
    const targets = [slot({ slot: 1, ticket: "333" }), slot({ slot: 2 })];
    const templates = new Map([
      [1, [{ path: "a.txt", src: "/tpl/a-1.txt", contents: "t=#{ticket}" }]],
      [2, [{ path: "a.txt", src: "/tpl/a-2.txt", contents: "t=#{ticket}" }]],
    ]);
    const plan = planSyncEnv(proj, targets, templates);
    expect(plan.steps.map((s) => s.kind)).toEqual([
      "copy-env-file",
      "copy-env-file",
      "write-file",
      "copy-env-file",
      "copy-env-file",
      "write-file",
    ]);
    const stamps = plan.steps.filter((s) => s.kind === "write-file");
    // slot-1 has a ticket -> substituted; slot-2 has none -> left literal.
    expect(stamps[0]!.kind === "write-file" && stamps[0]!.contents).toBe("t=#333");
    expect(stamps[0]!.kind === "write-file" && stamps[0]!.path).toBe("/pool/slot-1/a.txt");
    expect(stamps[1]!.kind === "write-file" && stamps[1]!.contents).toBe("t=#{ticket}");
  });

  test("slot_files: not configured means no write-file steps and no template requirement", () => {
    const plan = planSyncEnv(project(), [slot({ slot: 1 })]);
    expect(plan.steps.some((s) => s.kind === "write-file")).toBe(false);
  });
});
