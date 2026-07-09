import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  planSlotFileSteps,
  readSlotFileTemplates,
  renderSlotFileContents,
  resolveSlotFileSrc,
  type SlotFileTemplate,
} from "../src/core/slot-files.ts";
import { WtmError } from "../src/core/errors.ts";
import type { ProjectConfig } from "../src/core/config.ts";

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
    envFiles: [],
    setupCmd: "true",
    ...overrides,
  };
}

const target = { slot: 1, port: 4001, path: "/pool/slot-1" };

describe("resolveSlotFileSrc", () => {
  test("substitutes {slot} and {port} in the src path", () => {
    expect(resolveSlotFileSrc("/tpl/vscode-{slot}-{port}.json", { slot: 1, port: 4001 })).toBe(
      "/tpl/vscode-1-4001.json",
    );
  });

  test("leaves {path}, {ticket}, and unknown placeholders untouched (contents-only vars)", () => {
    expect(resolveSlotFileSrc("/tpl/{path}-{ticket}-{nope}.json", { slot: 1, port: 4001 })).toBe(
      "/tpl/{path}-{ticket}-{nope}.json",
    );
  });

  test("a src with no placeholders is a shared template, returned as-is", () => {
    expect(resolveSlotFileSrc("/tpl/shared.json", { slot: 2, port: 4002 })).toBe("/tpl/shared.json");
  });
});

describe("renderSlotFileContents", () => {
  test("substitutes {slot}, {port}, {path}, and {ticket}", () => {
    const out = renderSlotFileContents("slot {slot} port {port} at {path} on #{ticket}", {
      slot: 1,
      port: 4001,
      path: "/pool/slot-1",
      ticket: "333",
    });
    expect(out).toBe("slot 1 port 4001 at /pool/slot-1 on #333");
  });

  test("no ticket leaves {ticket} literal", () => {
    const out = renderSlotFileContents("#{ticket}", { slot: 1, port: 4001, path: "/pool/slot-1" });
    expect(out).toBe("#{ticket}");
  });

  test("unrecognized placeholders are left untouched, same rule as open_cmd", () => {
    const out = renderSlotFileContents("{slot} {unknown}", {
      slot: 1,
      port: 4001,
      path: "/pool/slot-1",
      ticket: "333",
    });
    expect(out).toBe("1 {unknown}");
  });

  test("substitutes every occurrence when a placeholder repeats", () => {
    const out = renderSlotFileContents("{slot}{slot}", { slot: 2, port: 4002, path: "/pool/slot-2" });
    expect(out).toBe("22");
  });
});

describe("planSlotFileSteps", () => {
  const slotFiles = [{ path: ".vscode/settings.json", src: "/tpl/vscode-{slot}.json" }];

  test("no slot_files configured produces no steps (plans stay byte-identical)", () => {
    expect(planSlotFileSteps(project(), target, "42", undefined)).toEqual([]);
    expect(planSlotFileSteps(project({ slotFiles: [] }), target, "42", undefined)).toEqual([]);
  });

  test("emits one write-file step per template, destination joined under the slot root", () => {
    const templates: SlotFileTemplate[] = [
      { path: ".vscode/settings.json", src: "/tpl/vscode-1.json", contents: "title=slot {slot} #{ticket}" },
    ];
    const steps = planSlotFileSteps(project({ slotFiles }), target, "42", templates);
    expect(steps).toEqual([
      {
        kind: "write-file",
        path: "/pool/slot-1/.vscode/settings.json",
        contents: "title=slot 1 #42",
        label: "slot-1: stamp .vscode/settings.json (slot_files)",
      },
    ]);
  });

  test("no ticket leaves {ticket} literal in the stamped contents", () => {
    const templates: SlotFileTemplate[] = [
      { path: "a.txt", src: "/tpl/a-1.txt", contents: "#{ticket}" },
    ];
    const steps = planSlotFileSteps(project({ slotFiles }), target, undefined, templates);
    expect(steps[0]!.kind === "write-file" && steps[0]!.contents).toBe("#{ticket}");
  });

  test("a missing resolved src refuses at plan time, naming the template and the config key", () => {
    const templates: SlotFileTemplate[] = [
      { path: ".vscode/settings.json", src: "/tpl/vscode-1.json", contents: undefined },
    ];
    try {
      planSlotFileSteps(project({ slotFiles }), target, "42", templates);
      throw new Error("expected planSlotFileSteps to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(WtmError);
      const message = (err as WtmError).message;
      expect(message).toContain("/tpl/vscode-1.json");
      expect(message).toContain("projects.myapp.slot_files");
    }
  });

  test("configured slot_files with no gathered templates is a caller bug, refused", () => {
    expect(() => planSlotFileSteps(project({ slotFiles }), target, "42", undefined)).toThrow(WtmError);
  });
});

describe("readSlotFileTemplates (real files in a temp dir)", () => {
  test("resolves per-slot srcs and reads contents; missing srcs come back undefined", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wtm-slot-files-test-"));
    try {
      await mkdir(join(dir, "tpl"));
      await writeFile(join(dir, "tpl", "vscode-1.json"), '{"title": "slot {slot}"}');

      const proj = project({
        slotFiles: [
          { path: ".vscode/settings.json", src: join(dir, "tpl", "vscode-{slot}.json") },
          { path: "missing.txt", src: join(dir, "tpl", "nope-{slot}.txt") },
        ],
      });
      const templates = await readSlotFileTemplates(proj, { slot: 1, port: 4001 });
      expect(templates).toEqual([
        {
          path: ".vscode/settings.json",
          src: join(dir, "tpl", "vscode-1.json"),
          contents: '{"title": "slot {slot}"}',
        },
        { path: "missing.txt", src: join(dir, "tpl", "nope-1.txt"), contents: undefined },
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("no slot_files configured reads nothing", async () => {
    expect(await readSlotFileTemplates(project(), { slot: 1, port: 4001 })).toEqual([]);
  });
});
