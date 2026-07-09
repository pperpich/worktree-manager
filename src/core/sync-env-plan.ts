/**
 * Pure planner for `wtm sync-env [slot|NN]` — re-copy `env_files` from the
 * main checkout into one or more slots. The remedy for mid-ticket env
 * drift that `doctor` flags (`doctor` itself stays read-only per spec).
 */
import { join } from "node:path";
import type { ProjectConfig } from "./config.ts";
import type { PlanStep } from "./plan.ts";
import type { SlotState } from "./slot-state.ts";

export interface SyncEnvPlan {
  /** Slot numbers targeted, in the order copied. */
  slots: number[];
  steps: PlanStep[];
}

/**
 * Build the plan to refresh `project.envFiles` in every state of `targets`
 * from the main checkout. The caller resolves `targets`: a single slot for
 * `wtm sync-env <slot|NN>`, or every non-FREE numbered slot (the main
 * checkout is never a target — refreshing it from itself is meaningless)
 * for the no-argument default, per spec.
 */
export function planSyncEnv(project: ProjectConfig, targets: SlotState[]): SyncEnvPlan {
  const numbered = targets.filter((t): t is SlotState & { slot: number } => t.slot !== "main");

  const steps: PlanStep[] = [];
  for (const t of numbered) {
    for (const file of project.envFiles) {
      steps.push({
        kind: "copy-env-file",
        fromPath: join(project.repo, file),
        toPath: join(t.path, file),
        label: `slot-${t.slot}: refresh ${file} from the main checkout`,
      });
    }
  }

  return { slots: numbered.map((t) => t.slot), steps };
}
