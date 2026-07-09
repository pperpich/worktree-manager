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
- [ ] `bun init`: tsconfig, `src/core/` + `src/cli/` layout, `wtm` bin entry
- [ ] symlink `wtm` onto PATH; `wtm --version` works
- [ ] `bun test` wired with one real test

## M2 — Config
- [ ] TOML loader for `~/.config/wtm/config.toml` + schema validation
- [ ] port disjointness check (all projects' ranges + `main_port`s + `ui_port`),
      loud error on overlap
- [ ] project inference from cwd; `-p <project>` override
- [ ] tests: valid config, overlapping ranges, missing/bad fields

## M3 — Read-only core (state derivation)
- [ ] input gathering: `git worktree list`, per-slot status/branch/ahead-behind,
      `.wtm-claim` files
- [ ] parallel `gh pr view` lookups with offline degradation (unknown = not-merged)
- [ ] `SlotState[]` derivation: FREE / CLAIMED / BUSY / DIRTY-FREE / MERGED
- [ ] `wtm ls` (+ `--fetch`), including the main-checkout row
- [ ] `wtm ls --all` (grouped by project, header shows repo + pool_dir paths);
      no-inference cwd falls back to `--all`
- [ ] `wtm path <slot|NN>`
- [ ] tests: one case per state-table row, driven by fixture inputs (no live git)

## M4 — Mutating commands
- [ ] exclusive lockfile in `pool_dir` around all mutating commands
- [ ] planner pattern: plan (list of steps) → print → confirm → execute
- [ ] `wtm new` (claim file, env refresh, `setup_cmd`, handoff block)
- [ ] `wtm free` (dirty/unpushed refusals, `--force`, claim removal,
      `git branch -D` gated on `gh` merged status)
- [ ] `wtm rm` (+ `git worktree prune`)
- [ ] `wtm sync-env [slot|NN]`

## M5 — Doctor & open
- [ ] `wtm doctor`: all checks from the spec, read-only, non-zero exit on findings
- [ ] `wtm open` via `open_cmd` template

## M6 — First real project goes live
- [ ] write the real `[projects.*]` config block; `wtm doctor` verifies slot
      ports against the allowlist env var
- [ ] fold existing ad-hoc worktrees into slots (or remove after their PRs
      merge)
- [ ] point the project's ticket-start workflow at `wtm new`; retire the old
      one-shot worktree script
- [ ] (personal specifics for the first migration live in the untracked
      `LOCAL.md`)
