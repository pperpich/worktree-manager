import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireLock, releaseLock, withLock, WtmLockError } from "../src/core/lock.ts";

describe("acquireLock / releaseLock", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "wtm-lock-test-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("acquires the lock and writes the current pid into the lockfile", async () => {
    const lock = await acquireLock(dir);
    expect(lock.path).toBe(join(dir, ".wtm.lock"));
    const text = await readFile(lock.path, "utf8");
    expect(Number(text.trim())).toBe(process.pid);
    await releaseLock(lock);
  });

  test("held by a live process: a second acquire throws WtmLockError naming the pid", async () => {
    const lock = await acquireLock(dir);
    try {
      await expect(acquireLock(dir)).rejects.toThrow(WtmLockError);
      await expect(acquireLock(dir)).rejects.toThrow(String(process.pid));
    } finally {
      await releaseLock(lock);
    }
  });

  test("releaseLock removes the lockfile; a subsequent acquire succeeds", async () => {
    const lock = await acquireLock(dir);
    await releaseLock(lock);
    const lock2 = await acquireLock(dir);
    await releaseLock(lock2);
  });

  test("releaseLock never throws when the lockfile is already gone", async () => {
    const lock = await acquireLock(dir);
    await releaseLock(lock);
    await expect(releaseLock(lock)).resolves.toBeUndefined();
  });

  test("stale lock (dead pid) is stolen automatically instead of throwing", async () => {
    // A pid essentially guaranteed not to exist on a normal machine/CI box.
    const deadPid = 999999;
    await writeFile(join(dir, ".wtm.lock"), String(deadPid));
    const lock = await acquireLock(dir);
    expect(lock.path).toBe(join(dir, ".wtm.lock"));
    const text = await readFile(lock.path, "utf8");
    expect(Number(text.trim())).toBe(process.pid);
    await releaseLock(lock);
  });

  test("malformed lockfile older than the grace period is treated as stale and stolen", async () => {
    const path = join(dir, ".wtm.lock");
    await writeFile(path, "not-a-pid");
    // Backdate mtime past the 5s unparsable-lock grace window.
    const tenSecondsAgo = new Date(Date.now() - 10_000);
    await utimes(path, tenSecondsAgo, tenSecondsAgo);
    const lock = await acquireLock(dir);
    const text = await readFile(lock.path, "utf8");
    expect(Number(text.trim())).toBe(process.pid);
    await releaseLock(lock);
  });

  test("a *fresh* malformed lockfile is treated as a competing acquirer mid-write, not stolen", async () => {
    // Simulates the open('wx')-then-write-pid gap of another process: the
    // file exists but its pid isn't written yet. Stealing it would break
    // mutual exclusion, so this must throw instead.
    const path = join(dir, ".wtm.lock");
    await writeFile(path, "");
    await expect(acquireLock(dir)).rejects.toThrow(WtmLockError);
    await expect(acquireLock(dir)).rejects.toThrow("retry");
    // The presumed-mid-write lockfile is left in place for its owner.
    expect(await readFile(path, "utf8")).toBe("");
  });

  test("creates pool_dir if it doesn't exist yet", async () => {
    const missing = join(dir, "does-not-exist-yet");
    const lock = await acquireLock(missing);
    expect(lock.path).toBe(join(missing, ".wtm.lock"));
    await releaseLock(lock);
  });
});

describe("withLock", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "wtm-withlock-test-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("releases the lock after fn resolves, returning fn's result", async () => {
    const result = await withLock(dir, async () => 42);
    expect(result).toBe(42);
    // Lock released => a fresh acquire succeeds immediately.
    const lock = await acquireLock(dir);
    await releaseLock(lock);
  });

  test("releases the lock even when fn throws, and rethrows fn's error", async () => {
    await expect(
      withLock(dir, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    const lock = await acquireLock(dir);
    await releaseLock(lock);
  });

  test("a concurrent withLock call while one is in flight is rejected", async () => {
    let releaseInner: (() => void) | undefined;
    const inFlight = withLock(dir, () => new Promise<void>((resolve) => (releaseInner = resolve)));
    // Give the first withLock a tick to actually acquire before racing the second.
    await new Promise((r) => setTimeout(r, 10));
    await expect(withLock(dir, async () => {})).rejects.toThrow(WtmLockError);
    releaseInner?.();
    await inFlight;
  });
});
