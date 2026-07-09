import { realpathSync } from "node:fs";

/**
 * The process cwd with symlinks resolved (e.g. /tmp -> /private/tmp on
 * macOS), falling back to the raw cwd if realpath fails. Pass this — not
 * `process.cwd()` directly — to `inferProjectName`, which compares paths
 * structurally; `loadConfig` canonicalizes the config side the same way.
 */
export function realCwd(): string {
  const cwd = process.cwd();
  try {
    return realpathSync(cwd);
  } catch {
    return cwd;
  }
}
