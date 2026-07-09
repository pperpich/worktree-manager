/**
 * Exclusive lockfile in `pool_dir`, held for the duration of gather+plan+
 * execute in every mutating command (`new`, `free`, `rm`, `sync-env`) — the
 * whole point of the pool is concurrent `wtm` instances, so two simultaneous
 * `wtm new` calls must not race onto the same FREE slot. Read-only commands
 * (`ls`, `path`, `doctor`) never lock, per spec.
 *
 * The lockfile (`pool_dir/.wtm.lock`) is created with the `wx` flag (fails
 * if it already exists), which is what makes acquisition atomic across
 * processes, and holds the locking process's pid as plain text.
 *
 * Stale-lock handling: if a lockfile already exists, its pid is probed with
 * `process.kill(pid, 0)` (sends no signal, just checks reachability). A dead
 * pid (the owning `wtm` crashed, or was killed, before reaching
 * `releaseLock`) means the lock is stale — it's deleted and re-acquired
 * automatically, so a crash never wedges the pool shut. A live pid is a real
 * conflict and raises `WtmLockError` naming the pid so a human can decide
 * whether to wait or intervene. A lockfile whose contents can't be read as
 * a pid is only stolen once it's older than a short grace period —
 * create-then-write-pid isn't atomic, so a *fresh* empty/garbled file most
 * likely belongs to a competing acquirer mid-write and is treated as live.
 */
import { mkdir, open, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { WtmError } from "./errors.ts";

export class WtmLockError extends WtmError {}

export interface Lock {
  path: string;
}

const LOCK_FILE_NAME = ".wtm.lock";

/** How old an unparsable lockfile must be before it's deemed abandoned
 * rather than mid-write. Comfortably longer than the open→write-pid gap
 * (microseconds), comfortably shorter than any human retry. */
const UNPARSABLE_LOCK_GRACE_MS = 5_000;

function lockPath(poolDir: string): string {
  return join(poolDir, LOCK_FILE_NAME);
}

/** True if `pid` names a still-reachable process. Any outcome other than
 * "no such process" (e.g. `EPERM` — exists, owned by someone else) counts as
 * alive, so a lock is only ever stolen when we're sure its owner is gone. */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function readLockPid(path: string): Promise<number | undefined> {
  try {
    const text = await Bun.file(path).text();
    const pid = Number(text.trim());
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

/** Whether an unparsable lockfile at `path` is old enough to be deemed
 * abandoned (vs a competing acquirer between `open` and its pid write). A
 * vanished file counts as "old" — the holder released it, so retrying the
 * acquire is right either way. */
async function isPastGrace(path: string): Promise<boolean> {
  try {
    const { mtimeMs } = await stat(path);
    return Date.now() - mtimeMs > UNPARSABLE_LOCK_GRACE_MS;
  } catch {
    return true;
  }
}

/**
 * Acquire the exclusive `pool_dir` lock, stealing a stale one (dead pid, or
 * an unreadable/malformed lockfile past the grace period) automatically.
 * Throws `WtmLockError` if a live process holds it. Callers must always
 * release via `releaseLock` in a `finally` — `withLock` below does this for
 * the common case.
 */
export async function acquireLock(poolDir: string): Promise<Lock> {
  await mkdir(poolDir, { recursive: true });
  const path = lockPath(poolDir);

  // One retry covers the steal case; a second EEXIST after stealing means
  // another process won the race in between, which is rare enough to just
  // surface as a lock error rather than retrying indefinitely.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await open(path, "wx");
      try {
        await handle.writeFile(String(process.pid));
      } finally {
        await handle.close();
      }
      return { path };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;

      const existingPid = await readLockPid(path);
      if (existingPid !== undefined && isProcessAlive(existingPid)) {
        throw new WtmLockError(
          `pool is locked by another wtm process (pid ${existingPid}, ${path}) — wait for it to finish, or remove the lockfile yourself if you're sure it's stale`,
        );
      }
      if (existingPid === undefined && !(await isPastGrace(path))) {
        // Fresh but unparsable: almost certainly a competing acquirer that
        // won the `wx` race and hasn't finished writing its pid yet. That's
        // a live lock, not a stale one — stealing here would break mutual
        // exclusion.
        throw new WtmLockError(
          `pool lock at ${path} is being acquired by another wtm process — retry in a moment`,
        );
      }
      // Dead pid, or an unparsable lockfile old enough that no writer is
      // still mid-acquisition — stale. Steal it.
      await rm(path, { force: true });
    }
  }
  throw new WtmLockError(`failed to acquire lock at ${path} after stealing a stale lock`);
}

/** Release the `pool_dir` lock. Never throws — "already gone" is fine, and
 * a release must never itself be the reason an error path fails to clean up. */
export async function releaseLock(lock: Lock): Promise<void> {
  await rm(lock.path, { force: true }).catch(() => {});
}

/** Run `fn` with the `pool_dir` lock held, releasing it (even on error)
 * before returning/rethrowing. The convenience wrapper every mutating
 * command uses to bracket gather+plan+execute. */
export async function withLock<T>(poolDir: string, fn: () => Promise<T>): Promise<T> {
  const lock = await acquireLock(poolDir);
  try {
    return await fn();
  } finally {
    await releaseLock(lock);
  }
}
