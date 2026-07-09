import { describe, expect, test } from "bun:test";
import { parseWorktreePorcelain } from "../src/core/worktree.ts";

describe("parseWorktreePorcelain", () => {
  test("parses a branch checkout and a detached one, blank-line separated", () => {
    const text = `worktree /repo/main
HEAD aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
branch refs/heads/main

worktree /repo/worktrees/slot-1
HEAD bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
detached
`;
    const entries = parseWorktreePorcelain(text);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toEqual({
      path: "/repo/main",
      headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      branch: "main",
      bare: undefined,
      locked: undefined,
      prunable: undefined,
    });
    expect(entries[1]?.path).toBe("/repo/worktrees/slot-1");
    expect(entries[1]?.branch).toBeUndefined();
  });

  test("strips the refs/heads/ prefix from branch names", () => {
    const text = `worktree /repo/slot-2
HEAD cccccccccccccccccccccccccccccccccccccccc
branch refs/heads/dev/alice/issue-333-polish
`;
    const [entry] = parseWorktreePorcelain(text);
    expect(entry?.branch).toBe("dev/alice/issue-333-polish");
  });

  test("flags locked and prunable worktrees", () => {
    const text = `worktree /repo/slot-3
HEAD dddddddddddddddddddddddddddddddddddddddd
detached
locked
prunable
`;
    const [entry] = parseWorktreePorcelain(text);
    expect(entry?.locked).toBe(true);
    expect(entry?.prunable).toBe(true);
  });

  test("returns an empty array for empty input", () => {
    expect(parseWorktreePorcelain("")).toEqual([]);
  });

  test("handles missing trailing blank line after the last entry", () => {
    const text = `worktree /repo/main
HEAD aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
branch refs/heads/main`;
    expect(parseWorktreePorcelain(text)).toHaveLength(1);
  });
});
