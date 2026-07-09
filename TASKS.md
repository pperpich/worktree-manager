# wtm — build plan (v1)

Ordered milestones against [SPEC.md](SPEC.md); each milestone ends with
something usable. Check items off as they land. A fresh session should read
SPEC.md + this file and pick up the next unchecked item.

**Session plan** (one implementation session per line, run in order, commit
and check off items before ending each session):
- Session A: M1 + M2
- Session B: M3
- Session C: M4
- Session D: M5 + M6

Sessions are sequential on `main` — no worktrees needed for this repo (single
stream, no ports/env to isolate). M3's tests must use fixture repos in temp
dirs, never live project checkouts.

## M1 — Scaffold
- [x] `bun init`: tsconfig, `src/core/` + `src/cli/` layout, `wtm` bin entry
- [x] symlink `wtm` onto PATH; `wtm --version` works
- [x] `bun test` wired with one real test

## M2 — Config
- [x] TOML loader for `~/.config/wtm/config.toml` + schema validation
- [x] port disjointness check (all projects' ranges + `main_port`s + `ui_port`),
      loud error on overlap
- [x] project inference from cwd; `-p <project>` override
- [x] tests: valid config, overlapping ranges, missing/bad fields

## M3 — Read-only core (state derivation)
- [x] input gathering: `git worktree list`, per-slot status/branch/ahead-behind,
      `.wtm-claim` files
- [x] parallel `gh pr view` lookups with offline degradation (unknown = not-merged)
- [x] `SlotState[]` derivation: FREE / CLAIMED / BUSY / DIRTY-FREE / MERGED
- [x] `wtm ls` (+ `--fetch`), including the main-checkout row
- [x] `wtm ls --all` (grouped by project, header shows repo + pool_dir paths);
      no-inference cwd falls back to `--all`
- [x] `wtm path <slot|NN>`
- [x] tests: one case per state-table row, driven by fixture inputs (no live git)

## M4 — Mutating commands
- [x] exclusive lockfile in `pool_dir` around all mutating commands
- [x] planner pattern: plan (list of steps) → print → confirm → execute
- [x] `wtm new` (claim file, env refresh, `setup_cmd`, handoff block)
- [x] `wtm free` (dirty/unpushed refusals, `--force`, claim removal,
      `git branch -D` gated on `gh` merged status)
- [x] `wtm rm` (+ `git worktree prune`)
- [x] `wtm sync-env [slot|NN]`

## M5 — Doctor & open
- [x] `wtm doctor`: all checks from the spec, read-only, non-zero exit on findings
- [x] `wtm open` via `open_cmd` template

## M6 — First real project goes live
- [x] write the real `[projects.*]` config block; `wtm doctor` verifies slot
      ports against the allowlist env var
- [ ] fold existing ad-hoc worktrees into slots (or remove after their PRs
      merge)
- [x] point the project's ticket-start workflow at `wtm new`; retire the old
      one-shot worktree script (workflow now points at `wtm new`; `wt.sh` is
      intentionally kept on disk until the pool proves itself further, per
      `LOCAL.md` — retirement is a user decision, not blocking this item)
- [ ] (personal specifics for the first migration live in the untracked
      `LOCAL.md`)

## M7 — PATH column in `wtm ls`
- [x] `tildify(path, home)` pure helper in `cli/table.ts` (`$HOME` prefix →
      `~`; non-prefix paths unchanged; exact-`$HOME` path → `~`)
- [x] `PATH` as the last column in `renderTable`/`renderGroup`, threaded from
      `cli/ls.ts` via `os.homedir()` so the renderer stays pure/testable
- [x] SPEC.md + README examples updated (SPEC already done)
- [x] tests: tildify edge cases; table includes PATH; `wtm path` output
      unchanged (absolute, no tilde)

## M8 — Named open commands
- [x] `open_cmds` table in config schema (name → template), validated at load;
      independent of (and alongside) the existing `open_cmd`
- [x] `wtm open <slot|NN> [name]`: no name → `open_cmd`; name → `open_cmds.<name>`;
      unknown name / bare open with no `open_cmd` → error listing configured names
- [x] SPEC.md config example + open section updated (done)
- [x] tests: named lookup, default fallback, unknown-name error text lists names,
      missing-everything error, existing open behavior unchanged

## M9 — slot_files (per-slot stamped files)
- [x] `slot_files` array in config schema ({path, src}), validated at load
- [x] pure planner step: resolve src ({slot}/{port} in path), substitute
      {slot}/{port}/{path}/{ticket} in contents, unresolved placeholders untouched
- [x] stamped in `wtm new` (step 7, after env refresh); re-stamped in `wtm sync-env`
- [x] missing resolved src = loud plan-time error; numbered slots only, never main
- [x] SPEC.md updated (done)
- [x] tests: substitution (incl. {ticket} present/absent), per-slot src templates,
      missing src error, new/sync-env integration via planner steps
