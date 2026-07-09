import { resolve } from "node:path";
import { isPathInside, type WtmConfig } from "./config.ts";
import { WtmError } from "./errors.ts";

/**
 * Find the project whose `repo` or `pool_dir` contains `cwd` (a slot dir
 * inside `pool_dir` counts). Pure: takes cwd and config as plain data, does
 * no filesystem access, so it's testable without a real checkout. Returns
 * `undefined` if `cwd` isn't inside any configured project.
 *
 * If more than one project's repo/pool_dir claims `cwd` (e.g. nested pool
 * dirs in a pathological config), the first match in config declaration
 * order wins — `Object.entries` preserves TOML table insertion order.
 */
export function inferProjectName(cwd: string, config: WtmConfig): string | undefined {
  const absCwd = resolve(cwd);
  for (const [name, project] of Object.entries(config.projects)) {
    if (isPathInside(absCwd, project.repo) || isPathInside(absCwd, project.poolDir)) {
      return name;
    }
  }
  return undefined;
}

/**
 * Resolve the project to operate on: an explicit `-p <project>` override
 * always wins (validated against configured projects); otherwise infer from
 * `cwd`. Throws `WtmError` (never prints/exits) when the override is unknown
 * or inference fails.
 */
export function resolveProjectName(cwd: string, config: WtmConfig, override?: string): string {
  if (override !== undefined) {
    if (!(override in config.projects)) {
      const known = Object.keys(config.projects).join(", ") || "(none configured)";
      throw new WtmError(`unknown project '${override}' (-p override); configured projects: ${known}`);
    }
    return override;
  }

  const inferred = inferProjectName(cwd, config);
  if (inferred === undefined) {
    throw new WtmError(
      `could not infer project from cwd '${cwd}'; pass -p <project> or run from inside a configured project's repo or pool_dir`,
    );
  }
  return inferred;
}
