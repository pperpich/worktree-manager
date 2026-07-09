/**
 * `wtm doctor [-p <project>] [--all]`: health + config audit, read-only,
 * exits non-zero on findings (per spec). Scoping mirrors `wtm ls`: the
 * inferred (or `-p`) project by default, `--all` for every configured
 * project, and inference failure (cwd outside any configured project) falls
 * back to `--all` rather than erroring — same "don't error on inference,
 * degrade to --all" rule `ls` uses. The one exception is the port-
 * disjointness check, which is inherently global (port ranges are claimed
 * across every configured project at once, per `core/doctor.ts`'s doc
 * comment) and always runs against the full config regardless of scope.
 */
import type { ProjectConfig, WtmConfig } from "../core/config.ts";
import { runDoctorChecks, type DoctorFinding, type ProjectDoctorInput } from "../core/doctor.ts";
import { gatherProjectDoctorInput, type DoctorGatherOptions } from "../core/doctor-gather.ts";
import { WtmError } from "../core/errors.ts";
import { resolveProjectName } from "../core/project.ts";
import { parseArgs } from "./args.ts";

/** Best-effort human message for an unknown-shaped caught error. */
function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Render every finding, grouped: a `global:` section for the project-less
 * port-disjointness check (only when it has anything to say), then one
 * section per scoped project in `projectNames` order (only for projects
 * that actually have findings — a clean project isn't worth a header).
 * Exported for direct unit testing of the report format. */
export function renderDoctorReport(projectNames: string[], findings: DoctorFinding[]): string {
  if (findings.length === 0) {
    return `wtm doctor (${projectNames.join(", ")}): no issues found.`;
  }

  const sections: string[] = [];

  const global = findings.filter((f) => f.project === undefined);
  if (global.length > 0) {
    sections.push(["global:", ...global.map((f) => `  - [${f.check}] ${f.message}`)].join("\n"));
  }

  for (const name of projectNames) {
    const projectFindings = findings.filter((f) => f.project === name);
    if (projectFindings.length === 0) continue;
    sections.push([`${name}:`, ...projectFindings.map((f) => `  - [${f.check}] ${f.message}`)].join("\n"));
  }

  const count = findings.length;
  return `wtm doctor (${projectNames.join(", ")}):\n\n${sections.join("\n\n")}\n\n${count} issue(s) found.`;
}

export interface DoctorCommandOptions {
  /** Injectable for tests, so `doctor` tests never shell out to real git/gh/network. */
  gatherDoctorInput?: (project: ProjectConfig, opts?: DoctorGatherOptions) => Promise<ProjectDoctorInput>;
  /** Injected "now" for stale-claim age computation; defaults to the real current time. */
  now?: Date;
}

export async function runDoctor(argv: string[], config: WtmConfig, cwd: string, opts: DoctorCommandOptions = {}): Promise<number> {
  const gatherDoctorInput = opts.gatherDoctorInput ?? gatherProjectDoctorInput;
  const now = opts.now ?? new Date();

  const args = parseArgs(argv, ["--all"]);
  if (args.positional.length > 0) {
    throw new WtmError(`wtm doctor takes no positional arguments (got '${args.positional[0]}')`);
  }

  const explicitAll = args.flags.has("--all");
  if (explicitAll && args.project !== undefined) {
    throw new WtmError("cannot combine -p with --all");
  }

  let projectNames: string[];
  if (explicitAll) {
    projectNames = Object.keys(config.projects);
  } else {
    try {
      projectNames = [resolveProjectName(cwd, config, args.project)];
    } catch (err) {
      // Same rule as `ls`: an explicit -p that's wrong still fails loudly;
      // only a failed *inference* (no -p given) falls back to --all.
      if (args.project !== undefined || !(err instanceof WtmError)) throw err;
      projectNames = Object.keys(config.projects);
    }
  }

  const projects: ProjectDoctorInput[] = [];
  let hadGatherFailure = false;
  for (const name of projectNames) {
    const project = config.projects[name]!;
    try {
      projects.push(await gatherDoctorInput(project));
    } catch (err) {
      hadGatherFailure = true;
      console.error(`wtm: error: failed to gather doctor facts for ${name}: ${errorMessage(err)}`);
    }
  }

  const findings = runDoctorChecks({ config, projects }, now);

  console.log(renderDoctorReport(projectNames, findings));
  return findings.length > 0 || hadGatherFailure ? 1 : 0;
}
