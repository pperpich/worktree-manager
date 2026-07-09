/**
 * Resolve a `<slot|NN>` CLI argument — used by `free`, `rm`, `sync-env` — to
 * a numbered pool slot's `SlotState`. Mirrors `path.ts`'s `resolveSlotPath`
 * (ticket match first, since a ticket number is the documented common case;
 * fall back to a literal slot number 1..pool_max) with one difference: the
 * main checkout is never a valid match here. `free`/`rm`/`sync-env` mutate
 * pool slots, never the user's own seat, so excluding "main" up front means
 * a ticket that happens to be checked out in the main checkout can't ever
 * resolve to it by accident.
 */
import type { ProjectConfig } from "../core/config.ts";
import { WtmError } from "../core/errors.ts";
import type { SlotState } from "../core/slot-state.ts";

export function resolveSlotArg(project: ProjectConfig, states: SlotState[], arg: string): SlotState {
  const slotStates = states.filter((s) => s.slot !== "main");

  const ticketMatch = slotStates.find((s) => s.ticket === arg);
  if (ticketMatch !== undefined) return ticketMatch;

  const n = Number(arg);
  if (Number.isInteger(n) && n >= 1 && n <= project.poolMax) {
    const slotMatch = slotStates.find((s) => s.slot === n);
    if (slotMatch !== undefined) return slotMatch;
  }

  throw new WtmError(`no pool slot or ticket '${arg}' found in project '${project.name}'`);
}
