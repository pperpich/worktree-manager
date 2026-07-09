/**
 * Pure template substitution for `wtm open`'s `open_cmd` — the whole
 * mechanism per spec ("the mechanism is core; what gets opened is config").
 * No execution here; `cli/open.ts` is the impure layer that actually runs
 * the rendered command.
 */

export interface OpenCmdVars {
  path: string;
  port: number;
  slot: number | "main";
}

/** Substitute `{path}`/`{port}`/`{slot}` in `template`. Unrecognized
 * `{...}` placeholders are left untouched — future template variables
 * shouldn't silently vanish if a config predates them. */
export function renderOpenCmd(template: string, vars: OpenCmdVars): string {
  return template.replaceAll("{path}", vars.path).replaceAll("{port}", String(vars.port)).replaceAll("{slot}", String(vars.slot));
}
