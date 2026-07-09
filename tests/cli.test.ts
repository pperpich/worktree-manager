import { describe, expect, test } from "bun:test";
import pkg from "../package.json" with { type: "json" };
import { main } from "../src/cli/main.ts";

/** Capture console.log/console.error output around an async callback. */
async function captureOutput(fn: () => Promise<number>): Promise<{ code: number; out: string; err: string }> {
  const origLog = console.log;
  const origErr = console.error;
  let out = "";
  let err = "";
  console.log = (...args: unknown[]) => {
    out += args.join(" ") + "\n";
  };
  console.error = (...args: unknown[]) => {
    err += args.join(" ") + "\n";
  };
  try {
    const code = await fn();
    return { code, out, err };
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}

describe("wtm CLI", () => {
  test("--version prints the package version and exits 0", async () => {
    const { code, out } = await captureOutput(() => main(["--version"]));
    expect(code).toBe(0);
    expect(out.trim()).toBe(pkg.version);
  });

  test("-v is an alias for --version", async () => {
    const { code, out } = await captureOutput(() => main(["-v"]));
    expect(code).toBe(0);
    expect(out.trim()).toBe(pkg.version);
  });

  test("--help prints usage and exits 0", async () => {
    const { code, out } = await captureOutput(() => main(["--help"]));
    expect(code).toBe(0);
    expect(out).toContain("Worktree Slot Manager");
    expect(out).toContain("wtm --version");
    expect(out).toContain("wtm open <slot|NN> [name]");
  });

  test("no args prints usage to stderr and exits 1", async () => {
    const { code, out, err } = await captureOutput(() => main([]));
    expect(code).toBe(1);
    expect(err).toContain("Worktree Slot Manager");
    expect(out).toBe("");
  });

  test("an unknown command exits 1 with an error naming it", async () => {
    const { code, err } = await captureOutput(() => main(["bogus"]));
    expect(code).toBe(1);
    expect(err).toContain("bogus");
  });
});
