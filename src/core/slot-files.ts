/**
 * `slot_files` — per-slot stamped files (spec: "a slot's identity
 * accumulates derived files beyond env"). The pure pieces here — src-path
 * resolution, content substitution, and the planner that turns gathered
 * templates into `write-file` steps — serve both `wtm new` (step 7, after
 * the env refresh) and `wtm sync-env`. The one impure function is
 * `readSlotFileTemplates`, the filesystem boundary (same pure/impure
 * pairing as `parseConfig`/`loadConfig` in `config.ts`): a missing resolved
 * src must be a loud *plan-time* error per spec, so template contents are
 * gathered before planning and handed to the planner as plain facts.
 */
import { join } from "node:path";
import type { ProjectConfig } from "./config.ts";
import { WtmError } from "./errors.ts";
import { renderOpenCmd } from "./open.ts";
import type { PlanStep } from "./plan.ts";

/** Variables available in a slot_files entry's `src` path. Deliberately
 * only {slot}/{port} — {path}/{ticket} belong to template *contents*. */
export interface SlotFileSrcVars {
  slot: number;
  port: number;
}

/** A slot_files entry with its template gathered for one specific slot:
 * `src` is the entry's src after {slot}/{port} substitution, `contents` is
 * that file's text — or undefined when it doesn't exist, which the planner
 * turns into the spec's loud plan-time error. */
export interface SlotFileTemplate {
  /** The entry's destination, relative to the slot root (as configured). */
  path: string;
  /** The resolved (per-slot) template path — kept for error messages. */
  src: string;
  contents: string | undefined;
}

/** Substitute `{slot}`/`{port}` in a slot_files entry's `src` path — the
 * spec's "one template file per slot" mechanism. Anything else in braces
 * is left untouched, same rule as template contents below. */
export function resolveSlotFileSrc(src: string, vars: SlotFileSrcVars): string {
  return src.replaceAll("{slot}", String(vars.slot)).replaceAll("{port}", String(vars.port));
}

export interface SlotFileContentVars {
  slot: number;
  port: number;
  /** The slot's worktree path. */
  path: string;
  /** Substituted only when present (claim or checked-out branch at sync
   * time; the ticket being assigned at `wtm new` time). */
  ticket?: string;
}

/** Substitute `{slot}`/`{port}`/`{path}`/`{ticket}` in template contents.
 * Unresolved placeholders are left untouched — the spec pins this to the
 * same rule as `open_cmd`, so the first three go through `renderOpenCmd`
 * itself rather than a parallel implementation that could drift. */
export function renderSlotFileContents(text: string, vars: SlotFileContentVars): string {
  const rendered = renderOpenCmd(text, { path: vars.path, port: vars.port, slot: vars.slot });
  return vars.ticket === undefined ? rendered : rendered.replaceAll("{ticket}", vars.ticket);
}

/**
 * Turn one slot's gathered templates into `write-file` steps — pure, shared
 * by `planNew` and `planSyncEnv`. No slot_files configured => no steps, so
 * plans stay byte-identical to the pre-slot_files ones. A configured
 * project whose templates weren't gathered is a caller bug (the pure
 * planner can't read files itself), refused rather than silently skipped —
 * same posture as `planNew`'s unverified-reclaim guard. A gathered-but-
 * missing template is the spec's "the config is wrong" plan-time error.
 */
export function planSlotFileSteps(
  project: ProjectConfig,
  target: { slot: number; port: number; path: string },
  ticket: string | undefined,
  templates: readonly SlotFileTemplate[] | undefined,
): PlanStep[] {
  if ((project.slotFiles ?? []).length === 0) return [];
  if (templates === undefined) {
    throw new WtmError(
      `slot-${target.slot}'s slot_files templates were not gathered before planning — cannot stamp without them`,
    );
  }

  const steps: PlanStep[] = [];
  for (const t of templates) {
    if (t.contents === undefined) {
      throw new WtmError(
        `slot_files template not found: ${t.src} (wanted for slot-${target.slot}'s ${t.path}) — fix projects.${project.name}.slot_files in config.toml`,
      );
    }
    steps.push({
      kind: "write-file",
      path: join(target.path, t.path),
      contents: renderSlotFileContents(t.contents, {
        slot: target.slot,
        port: target.port,
        path: target.path,
        ticket,
      }),
      label: `slot-${target.slot}: stamp ${t.path} (slot_files)`,
    });
  }
  return steps;
}

/** Read the project's slot_files templates for one slot — the impure
 * gathering step callers run before planning. Resolves each entry's src for
 * this slot and reads it; a nonexistent src comes back with `contents:
 * undefined` so the *planner* raises the error (keeping the refusal at plan
 * time, before anything is printed or confirmed). */
export async function readSlotFileTemplates(
  project: ProjectConfig,
  vars: SlotFileSrcVars,
): Promise<SlotFileTemplate[]> {
  const templates: SlotFileTemplate[] = [];
  for (const entry of project.slotFiles ?? []) {
    const src = resolveSlotFileSrc(entry.src, vars);
    const file = Bun.file(src);
    templates.push({
      path: entry.path,
      src,
      contents: (await file.exists()) ? await file.text() : undefined,
    });
  }
  return templates;
}
