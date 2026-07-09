import { describe, expect, test } from "bun:test";
import { inferProjectName, resolveProjectName } from "../src/core/project.ts";
import { WtmError } from "../src/core/errors.ts";
import type { ProjectConfig, WtmConfig } from "../src/core/config.ts";

function project(overrides: Partial<ProjectConfig> & { name: string; repo: string; poolDir: string }): ProjectConfig {
  return {
    poolMax: 5,
    portBase: 4000,
    mainPort: 3000,
    defaultRef: "origin/main",
    ticketRe: "issue-([0-9]+)",
    envFiles: [],
    setupCmd: "true",
    doctorUrls: [],
    doctorEnv: { file: ".env", var: "X" },
    ...overrides,
  };
}

function twoProjectConfig(): WtmConfig {
  return {
    projects: {
      myapp: project({ name: "myapp", repo: "/home/tester/code/myapp", poolDir: "/home/tester/code/worktrees" }),
      otherapp: project({
        name: "otherapp",
        repo: "/home/tester/work/otherapp",
        poolDir: "/home/tester/work/otherapp-trees",
        portBase: 4100,
        mainPort: 3100,
      }),
    },
  };
}

describe("inferProjectName", () => {
  test("matches a cwd inside a project's repo", () => {
    const config = twoProjectConfig();
    expect(inferProjectName("/home/tester/code/myapp", config)).toBe("myapp");
    expect(inferProjectName("/home/tester/code/myapp/web/src", config)).toBe("myapp");
  });

  test("matches a cwd inside a project's pool_dir, including a slot subdir", () => {
    const config = twoProjectConfig();
    expect(inferProjectName("/home/tester/code/worktrees/slot-2", config)).toBe("myapp");
  });

  test("matches the other project when cwd is inside its tree", () => {
    const config = twoProjectConfig();
    expect(inferProjectName("/home/tester/work/otherapp-trees/slot-1", config)).toBe("otherapp");
  });

  test("returns undefined outside any configured project", () => {
    const config = twoProjectConfig();
    expect(inferProjectName("/home/tester/other-stuff", config)).toBeUndefined();
  });

  test("does not false-positive on a sibling dir with a shared prefix", () => {
    const config = twoProjectConfig();
    // "/home/tester/code/myapp2" starts with "/home/tester/code/myapp" as a
    // raw string but is not inside it as a path.
    expect(inferProjectName("/home/tester/code/myapp2", config)).toBeUndefined();
  });
});

describe("resolveProjectName", () => {
  test("an explicit override wins over inference", () => {
    const config = twoProjectConfig();
    expect(resolveProjectName("/home/tester/code/myapp", config, "otherapp")).toBe("otherapp");
  });

  test("throws WtmError for an unknown override", () => {
    const config = twoProjectConfig();
    expect(() => resolveProjectName("/home/tester/code/myapp", config, "nope")).toThrow(WtmError);
  });

  test("falls back to inference when no override is given", () => {
    const config = twoProjectConfig();
    expect(resolveProjectName("/home/tester/work/otherapp-trees/slot-1", config)).toBe("otherapp");
  });

  test("throws WtmError when inference fails and there is no override", () => {
    const config = twoProjectConfig();
    expect(() => resolveProjectName("/somewhere/else", config)).toThrow(WtmError);
  });
});
