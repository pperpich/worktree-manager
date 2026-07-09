# wtm — build report, sessions 4–6 (M4–M6)

Written at the end of the overnight run that completed the v1 build plan
([TASKS.md](TASKS.md)). Covers what was built in each session, every decision
that wasn't already dictated by [SPEC.md](SPEC.md), and why it was decided
that way. Sessions 4–6 were implemented by a Sonnet subagent, reviewed by the
orchestrating (Fable) session, with all review findings — including trivial
ones — fixed before each commit.

Commits: `e664b05` (M4), `f5e1bea` (M5), `7bec7e8` (M6 + fix).
Final state: **294 tests passing, typecheck clean, all milestones complete**
(one M6 checklist item deliberately left to the user, see below).

---

## Session 4 — M4: mutating commands (`e664b05`)

### What was built

- `src/core/plan.ts` — a shared `PlanStep` discriminated union (10 step
  kinds), the "typed list of steps" the spec's planner pattern calls for.
- `src/core/new-plan.ts`, `free-plan.ts`, `sync-env-plan.ts` — pure planners
  for `wtm new` / `free` / `rm` / `sync-env`: they take gathered
  `SlotState[]` + config and return steps, warnings, and refusals without
  executing or printing anything.
- `src/core/lock.ts` — exclusive `pool_dir/.wtm.lock` (pid-in-file, atomic
  `wx` create, stale-lock stealing) held across gather→plan→confirm→execute
  in every mutating command.
- `src/cli/execute.ts` — the single place a plan's steps actually shell out;
  `plan-ui.ts` (print plan + confirm, `-y/--yes` to skip), `slot-arg.ts`
  (shared `<slot|NN>` resolution), and the four command wirings.
- 9 new test files; suite grew 94 → 208 tests.

### Decisions and why

- **MERGED-slot reclaim is folded into `wtm new`'s own plan** rather than a
  nested "run `wtm free` first?" prompt. The spec says "offer to free it
  first"; one plan with the release/delete steps prepended and a single
  confirmation *is* that offer, without a two-prompt flow. A dirty MERGED
  slot refuses instead (never silently discard).
- **"Unpushed" is measured against the branch's upstream (`@{u}`), not
  `default_ref`.** Comparing to `default_ref` would false-positive on every
  normal open branch (its commits aren't on main yet by definition). No
  upstream at all counts as unpushed — there's no remote copy either way.
- **`--force` really discards.** Live E2E testing during the session caught
  that a plain `git checkout --detach` carries non-conflicting modifications
  forward and never removes untracked files, so a forced free left slots
  DIRTY-FREE despite warning "will discard". The `checkout-detach` step
  gained a `force` flag → `git checkout --force --detach` + `git clean -fd`.
- **Lock staleness = dead pid** (`process.kill(pid, 0)` probe), with `EPERM`
  counting as alive — a lock is only stolen when its owner is provably gone.
  A crash never wedges the pool shut; a live conflict names the pid.
- **`slug` goes only into the handoff block.** `wtm` never cuts branches, so
  there is nowhere else for it to go.
- **No rollback in `executePlan`.** Steps run strictly in order and the
  first failure stops with a named step; earlier steps (fetch, claim write)
  are idempotent or harmless to re-run, so "inspect and re-run" beats a
  half-correct compensating-actions scheme.

### Review findings (all fixed pre-commit)

1. **Bug:** `wtm new`'s auto-reclaim planned `git branch -D` without the
   unpushed-commit guard `wtm free` enforces — never-pushed commits on top
   of a merged branch would have been silently discarded. Fix: the CLI
   pre-identifies the reclaim candidate and feeds its unpushed facts to the
   planner, which refuses when there's real local-only work.
2. **Bug:** `wtm sync-env <slot>` against a not-yet-created slot created a
   plain directory at the slot path, which would later break
   `git worktree add` (refuses on existing non-empty dirs). Now refused with
   a clear error; sweeps skip nonexistent slots.
3. **Usability:** freeing a MERGED slot whose remote branch was pruned after
   merge demanded `--force` (missing `@{u}` read as "unpushed"). Now: when
   `gh` authoritatively says merged and the upstream is gone, warn ("trusting
   gh's merged status") instead of refusing — that's the *normal* post-merge
   shape. A positive unpushed count still refuses.
4. **Race:** between creating the lockfile and writing the pid, a competing
   acquirer could read an empty file, deem it malformed, and steal a live
   lock. Unparsable lockfiles are now only stolen past a 5-second mtime
   grace period.
5. **Cosmetic:** empty `sync-env` printed both "(nothing to do)" and
   "Nothing to sync."
6. **Follow-up (found reviewing the fixes):** fixes 1 and 3 together made
   `new`-reclaim and `free` judge the identical pruned-upstream state
   oppositely. Aligned: reclaim also proceeds with the same warning when the
   upstream is gone and the PR is verified merged.

The reasoning behind 3/6: squash merges mean git alone can never prove a
branch merged, so `gh`'s answer is the spec's designated source of truth;
once it says MERGED, a *missing* upstream is expected aftermath, while
*countable* unpushed commits remain hard evidence of unsaved work.

---

## Session 5 — M5: doctor & open (`f5e1bea`)

### What was built

- `src/core/doctor.ts` — pure findings derivation, one exported function per
  spec check: doctor_urls reachability, global port disjointness, allowlist
  env coverage, stale (>24 h) claims, env drift, worktree/pool_dir
  consistency (incl. `git worktree prune --dry-run`), merged-PR branches,
  duplicate tickets.
- `src/core/doctor-gather.ts` — the impure counterpart (URL probes with a
  3 s timeout, env file reads, claim ages, worktree listing), mirroring the
  existing `slot-state.ts` / `gather.ts` split.
- `src/cli/doctor.ts` — scoping identical to `ls` (inferred/`-p` project,
  `--all`, inference failure falls back to `--all`); grouped report; exits
  non-zero on any finding or gather failure. Read-only, never locks.
- `src/core/open.ts` + `src/cli/open.ts` — `{path}`/`{port}`/`{slot}`
  template substitution over `open_cmd`; slot resolution reuses `path.ts`'s
  (extracted `resolveSlot`) so `path` and `open` can never drift.
- `doctor_urls` / `doctor_env` became **optional** config fields (absent ⇒
  that check is skipped); malformed-when-present still errors.
- Suite grew to 292 tests.

### Decisions and why

- **"Reachable" ≠ "healthy".** Any HTTP response counts as reachable; only
  network-level failure (refused, timeout, DNS) is a finding. Doctor is
  report-only and must not encode per-project health semantics.
- **Port disjointness always runs globally** regardless of `-p` scope —
  ranges are claimed across all projects at once. It's documented as a
  near-always-passing audit item (config load already enforces it) kept per
  the spec's "surfaced here too".
- **Port matching in the allowlist uses digit-boundary lookarounds**, so
  `4001` never matches inside `14001`/`40010`.
- **Stale-claim ages are read directly from claim files** after
  `gatherProjectSlots` runs (which clears claims obsoleted by a cut branch),
  rather than widening the M3 `SlotState` surface for one consumer.
- **Unrecognized `{...}` placeholders in `open_cmd` are left untouched** —
  configs written against a future wtm shouldn't have variables silently
  vanish.
- **`now` is a parameter** of the pure check layer, keeping stale-claim
  logic deterministic in tests.

### Review findings (all fixed pre-commit)

1. **Bug:** registered worktrees living *outside* `pool_dir` (exactly the
   spec's "adopting an existing repo" scenario) were reported as "registered
   but missing on disk" — the check compared them against pool-dir entries
   only. Now partitioned with a separator-safe path-containment check
   (`/pool` can't claim `/pool2`): outside-pool worktrees get an accurate
   "ad-hoc; consider folding into a slot" finding, which is genuinely useful
   during adoption.
2. **Minor:** `parseEnvVar` missed `export VAR=...` lines — a common .env
   idiom — producing false "var not set" findings. The key side now strips a
   leading `export`.
3. **UX:** `wtm open` on a pool-growth slot whose worktree doesn't exist yet
   would execute `open_cmd` against a nonexistent directory. Now a clear
   refusal (printing the path is fine for `wtm path`/scripting; *executing*
   against it is not).

---

## Session 6 — M6: first real project goes live (`7bec7e8`)

Personal specifics live in the untracked `LOCAL.md`; this section records the
generic outcomes and the one code change.

### What was done

- The real `[projects.*]` config block was written to
  `~/.config/wtm/config.toml` (first real config on this machine).
- Read-only verification against the live repo: `wtm ls`, `wtm path`, and
  `wtm doctor`. Doctor's allowlist check passed against the project's real
  authorized-parties env var; its one finding (a dev-server URL unreachable)
  was independently confirmed correct with `curl` — the service really was
  down. Pre-existing ad-hoc worktrees were left untouched.
- **End-to-end smoke test:** `wtm new` claimed slot-1 from nothing (worktree
  add, fetch, detach, claim, env copy, cold `yarn install`), `ls` showed
  `CLAIMED`/not-dirty, `wtm free` returned it to FREE without `--force`, and
  slot-1 was left in place as a **warm slot** — the pool's steady state.
- The personal ticket-start workflow's worktree note now references `wtm`
  slots instead of the old one-shot script (wording-only edit; the old
  script stays on disk until the user retires it).

### The bug going live exposed (and the fix committed with M6)

The spec calls `.wtm-claim` "gitignored", but adoption is config-only
("adding a project must never require touching the code") — and the real
repo, predictably, did not ignore it. `isDirty` counted untracked files, so
every CLAIMED slot read DIRTY and `wtm free` wrongly demanded `--force`.

**Decision:** fix it in wtm rather than require a `.gitignore` edit in every
adopted repo. `isDirty` and `gitStatusPorcelain` now filter exactly the
top-level `?? .wtm-claim` porcelain entry — nothing nested, nothing else —
so the claim file neither dirties a slot nor appears in "what `--force`
would discard". This keeps adoption config-only, which the spec ranks above
literal adherence to the word "gitignored". Verified live: the smoke test's
`free` succeeded without `--force`.

### Deliberately left to the user

- **Folding/removing the pre-existing ad-hoc worktrees** (M6 item 2,
  unchecked in TASKS.md): their PRs haven't merged, removal is destructive,
  and the spec's adoption guidance says "after their PRs merge". Doctor's
  new outside-pool finding will keep surfacing them.
- **Deleting the old one-shot worktree script**: kept until the pool proves
  itself in real ticket work.

---

## Process notes

- Implementation was delegated to Sonnet per session; the orchestrating
  session reviewed every diff and sent findings back (14 across the three
  sessions, all fixed and re-verified before committing — including a
  finding *about the interaction of two fixes*, which is an argument for
  re-reviewing after fixes land, not just once).
- Each session's tests were run independently by the reviewer before commit;
  Sonnet's M4 session additionally built a live fixture project and
  E2E-tested against real git, which caught the `--force`-doesn't-discard
  bug that pure unit tests had missed.
- Milestone-per-commit kept `main` green at every step: 208 → 292 → 294
  tests.
