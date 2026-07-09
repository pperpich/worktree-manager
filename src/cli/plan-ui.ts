/**
 * Shared "print the plan, ask for confirmation" UI for every mutating
 * command, per spec: "All mutating commands print the plan (the planner's
 * steps) before acting." `-y`/`--yes` (parsed per-command in each `run*`)
 * skips the interactive prompt for scripting/CI use — added consistently
 * across `new`/`free`/`rm`/`sync-env`.
 */
import { createInterface } from "node:readline/promises";

interface Labeled {
  label: string;
}

/** Print `title`, then any warnings (each on its own `!`-prefixed line),
 * then the numbered step list — or "(nothing to do)" when there are no
 * steps, so callers can skip confirming an empty plan. */
export function printPlan(title: string, steps: Labeled[], warnings: string[]): void {
  console.log(title);
  for (const warning of warnings) {
    for (const line of warning.split("\n")) {
      console.log(`  ! ${line}`);
    }
  }
  if (steps.length === 0) {
    console.log("  (nothing to do)");
    return;
  }
  steps.forEach((step, i) => console.log(`  ${i + 1}. ${step.label}`));
}

/** Ask an interactive yes/no question on stdin/stdout; default answer is
 * "no" on anything but an explicit y/yes. */
export async function confirm(question: string = "Proceed?"): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(`${question} [y/N] `);
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}
