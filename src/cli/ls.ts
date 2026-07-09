/**
 * `wtm ls` / `wtm ls --all` / `wtm ls --fetch`. Parses flags, resolves which
 * project(s) to show, gathers their slot states, and renders — the actual
 * gathering and rendering logic live in `core/gather.ts` and `cli/table.ts`
 * respectively so they're independently testable.
 */
import { homedir } from "node:os";
import { gatherProjectSlots, fetchMain as gitFetchMain, type GatherOptions } from "../core/gather.ts";
import type { ProjectConfig, WtmConfig } from "../core/config.ts";
import { WtmError } from "../core/errors.ts";
import { resolveProjectName } from "../core/project.ts";
import type { SlotState } from "../core/slot-state.ts";
import { parseArgs } from "./args.ts";
import { renderGroup, renderGroupHeader, renderTable } from "./table.ts";

/** Best-effort human message for an unknown-shaped caught error. */
function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export interface LsOptions {
  /** Injectable for tests, so `ls` tests never shell out to real git/gh. */
  gather?: (project: ProjectConfig, opts?: GatherOptions) => Promise<SlotState[]>;
  fetchMain?: (repoPath: string) => Promise<void>;
  /** Injectable for tests, so PATH-column tests don't depend on the real
   * `$HOME`. Defaults to `os.homedir()`. */
  home?: string;
}

export async function runLs(argv: string[], config: WtmConfig, cwd: string, opts: LsOptions = {}): Promise<number> {
  const gather = opts.gather ?? gatherProjectSlots;
  const fetchMain = opts.fetchMain ?? gitFetchMain;
  const home = opts.home ?? homedir();

  const args = parseArgs(argv, ["--all", "--fetch"]);
  if (args.positional.length > 0) {
    throw new WtmError(`wtm ls takes no positional arguments (got '${args.positional[0]}')`);
  }

  const explicitAll = args.flags.has("--all");
  if (explicitAll && args.project !== undefined) {
    throw new WtmError("cannot combine -p with --all");
  }

  let projectNames: string[];
  let isAllView: boolean;

  if (explicitAll) {
    projectNames = Object.keys(config.projects);
    isAllView = true;
  } else {
    try {
      projectNames = [resolveProjectName(cwd, config, args.project)];
      isAllView = false;
    } catch (err) {
      // An explicit -p that's wrong should still fail loudly; only a failed
      // *inference* (no -p given) falls back to the --all view, per spec:
      // "When cwd is inside no configured project, ls falls back to the
      // --all view instead of erroring on inference."
      if (args.project !== undefined || !(err instanceof WtmError)) throw err;
      projectNames = Object.keys(config.projects);
      isAllView = true;
    }
  }

  const sections: string[] = [];
  let hadFailure = false;
  for (const name of projectNames) {
    const project = config.projects[name]!;

    if (args.flags.has("--fetch")) {
      // A fetch failure (offline, etc.) must not abort `ls` — degrade to
      // stale Δmain data and warn on stderr, per spec ("say offline rather
      // than guessing", "degrade gracefully").
      try {
        await fetchMain(project.repo);
      } catch (err) {
        console.error(`wtm: warning: git fetch failed for ${name} (${errorMessage(err)}); Δmain may be stale`);
      }
    }

    if (isAllView) {
      // One broken project must not hide every other group in --all: render
      // its header, note the failure on stderr, and keep going. The scoped
      // (single-project) view below still throws — there's nothing else to
      // show there.
      try {
        const states = await gather(project);
        sections.push(renderGroup(name, project.repo, project.poolDir, states, home));
      } catch (err) {
        hadFailure = true;
        sections.push(renderGroupHeader(name, project.repo, project.poolDir));
        console.error(`wtm: error: failed to gather slots for ${name}: ${errorMessage(err)}`);
      }
    } else {
      const states = await gather(project);
      sections.push(renderTable(states, home));
    }
  }

  console.log(sections.join("\n\n"));
  return hadFailure ? 1 : 0;
}
