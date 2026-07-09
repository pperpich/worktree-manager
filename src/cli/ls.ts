/**
 * `wtm ls` / `wtm ls --all` / `wtm ls --fetch`. Parses flags, resolves which
 * project(s) to show, gathers their slot states, and renders — the actual
 * gathering and rendering logic live in `core/gather.ts` and `cli/table.ts`
 * respectively so they're independently testable.
 */
import { gatherProjectSlots, fetchMain as gitFetchMain, type GatherOptions } from "../core/gather.ts";
import type { ProjectConfig, WtmConfig } from "../core/config.ts";
import { WtmError } from "../core/errors.ts";
import { resolveProjectName } from "../core/project.ts";
import type { SlotState } from "../core/slot-state.ts";
import { parseArgs } from "./args.ts";
import { renderGroup, renderTable } from "./table.ts";

export interface LsOptions {
  /** Injectable for tests, so `ls` tests never shell out to real git/gh. */
  gather?: (project: ProjectConfig, opts?: GatherOptions) => Promise<SlotState[]>;
  fetchMain?: (repoPath: string) => Promise<void>;
}

export async function runLs(argv: string[], config: WtmConfig, cwd: string, opts: LsOptions = {}): Promise<number> {
  const gather = opts.gather ?? gatherProjectSlots;
  const fetchMain = opts.fetchMain ?? gitFetchMain;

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
  for (const name of projectNames) {
    const project = config.projects[name]!;
    if (args.flags.has("--fetch")) {
      await fetchMain(project.repo);
    }
    const states = await gather(project);
    sections.push(isAllView ? renderGroup(name, project.repo, project.poolDir, states) : renderTable(states));
  }

  console.log(sections.join("\n\n"));
  return 0;
}
