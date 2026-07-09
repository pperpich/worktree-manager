# `wtm` — Worktree Slot Manager (spec)

Personal, **computer-level** CLI for running multiple concurrent Claude/dev
streams against a repo via a managed pool of reusable git worktrees. Successor
to the one-shot `wt.sh` that lives beside `sifly-cloud-services`. Lives in this
repo (`~/Documents/apps/worktree-manager/`) with the `wtm` executable
symlinked onto `PATH`. Project-agnostic: everything Sifly-specific is config,
with `sifly-cloud-services` as the first configured project.

## Problem

Parallel agent work needs N checkouts, but the current tooling (`wt.sh`) only
covers creation. Missing: status ("what's live where, on which port, which
PR"), teardown, reuse (cold `yarn install` per ticket is slow), port
collisions (`5300 + NN % 100` maps #326 and #426 to the same port), the Clerk
authorized-parties trap on every new port, and env-file drift after the
one-time copy.

## Core model: slots, not tickets

A **slot** is a long-lived worktree directory with a **fixed identity and
port**. Tickets flow through slots; slots are never named after tickets.

```
~/Documents/apps/-SiflyCompanyReps/          # project root (from config)
├── sifly-cloud-services/                    # main checkout (user's own seat)
└── worktrees/
    ├── slot-1/                              # port 5331
    ├── slot-2/                              # port 5332
    └── slot-…N                              # port 5330+N   (pool max 5 for now)
```

Why slots win over per-ticket worktrees:

- **Warm reuse.** `node_modules`, yarn/Gradle caches, and IDE indexes persist
  across tickets → assigning a slot is a `git checkout` + incremental
  `yarn install`, not a cold build.
- **Fixed ports.** Slot k always serves the dev server on `port_base + k`
  (Sifly: 5331–5335). All five are inside the `5325–5335` range already
  present in `CLERK_AUTHORIZED_PARTIES` (`sifly-apps/api/.env`) → **zero
  backend config churn per ticket, no restart, no redirect loop.** Growing
  the pool past 5 is the one case that touches that env var again (one-time,
  verified by `wtm doctor`).
- **No collisions by construction.** Ports and paths derive from slot number;
  ticket numbers never enter the mapping.
- **Stable Claude project paths.** Claude keys its per-project state to the
  cwd path; a stable `slot-k` path accumulates state across tickets instead
  of orphaning it per ticket dir.

## Configuration (what makes it computer-level)

`~/.config/wtm/config.toml`, one block per project; commands take
`-p <project>` or infer the project from cwd:

```toml
[projects.sifly]
repo        = "~/Documents/apps/-SiflyCompanyReps/sifly-cloud-services"
pool_dir    = "~/Documents/apps/-SiflyCompanyReps/worktrees"
pool_max    = 5
port_base   = 5330                     # slot k → port_base + k
default_ref = "origin/main"
ticket_re   = "sifly-cloud-issues-([0-9]+)"   # branch → ticket extraction
env_files   = ["sifly-frontend/.env", "sifly-frontend/.env.local"]
setup_cmd   = "cd sifly-frontend && yarn install"
doctor_urls = ["http://localhost:8080/actuator/health", "http://localhost:8081"]
doctor_env  = { file = "sifly-apps/api/.env", var = "CLERK_AUTHORIZED_PARTIES" }
```

Nothing project-specific may appear in the script body — adding a second repo
must be config-only.

### Slot state (derived, never stored)

No manifest file. A slot's state is computed from git + `gh` at command time:

| State | Definition |
|-------|------------|
| `FREE` | detached HEAD at (or behind) `default_ref`, clean tree |
| `BUSY` | a branch is checked out |
| `DIRTY-FREE` | detached but uncommitted files present (needs attention) |
| `MERGED` | checked-out branch's PR is merged (`gh pr view --json state`) → reclaimable |

Ticket identity is parsed from the branch name via `ticket_re`. The Sifly
board (`.notes/frontend/tickets/BOARD.md` in that repo) remains the *human*
plan/lane/lease board and is never machine-written by `wtm`.

## Commands

### `wtm new <NN> [slug]`
Assign ticket `<NN>` to a slot.
1. Refuse if `<NN>` is already checked out in any slot or the main checkout.
2. Pick the lowest `FREE` slot; if none but a `MERGED` slot exists, offer to
   `wtm free` it first; if pool is full of `BUSY`, print `wtm ls` and stop.
3. If the slot dir doesn't exist yet (pool growth): `git worktree add --detach`.
4. `git fetch` + `git checkout --detach <default_ref>`.
5. Refresh gitignored `env_files` from the main checkout — overwrite, don't
   skip, so drift resets on every assignment.
6. Run `setup_cmd` (incremental on a warm slot).
7. Print the handoff block: slot path, port, dev-server command,
   "open a Claude instance here → `/sifly-personal-start-board-ticket <NN>`".

Branch cutting stays OUT of `wtm` — `/sifly-personal-start-board-ticket` owns
it (board lease + lane check must happen first, and the skill is already
detached-HEAD-aware).

### `wtm ls`
One table, derived live:

```
SLOT  PORT  STATE   TICKET  BRANCH                                     PR          DIRTY  Δmain
1     5331  BUSY    #333    dev/peter/…-333-mission-management-polish  #141 OPEN   no     0↑ 2↓
2     5332  MERGED  #334    dev/peter/…-334-roles-permissions-cleanup  #142 MERGED no     —
main  5173  BUSY    #213    dev/peter/…-213-invite-session-routing     —           no     1↑ 0↓
```

Include the main checkout as a read-only row (it's a seat too). `gh` calls run
in parallel; degrade gracefully (PR column = `?`) when offline.

### `wtm free <slot|NN>`
Return a slot to the pool.
1. Refuse if tree is dirty or the branch has unpushed commits — unless
   `--force` (which prints exactly what will be discarded and asks once).
2. If the PR isn't merged, warn and require confirmation.
3. `git checkout --detach <default_ref>`, delete the local branch if its PR
   is merged, `git worktree prune`.
4. Remind: update the board lease row (human step, not automated).

### `wtm rm <slot>`
Actually delete the worktree dir (shrink the pool). Same safety checks as
`free`. Rarely used.

### `wtm doctor`
Health + config audit, read-only, exits non-zero on findings:
- `doctor_urls` reachable (report only — **never starts/restarts services**);
- every pool port present in the configured authorized-parties env var;
- env drift: diff each slot's `env_files` against the main checkout's;
- `git worktree list` vs pool dir consistency; stale `.git/worktrees` entries
  (`git worktree prune --dry-run`);
- local branches whose PRs merged (suggest `wtm free` / `git branch -d`);
- duplicate ticket checked out in two places.

### `wtm path <slot|NN>` / `wtm open <slot|NN>`
Print the slot path (for `cd "$(wtm path 333)"`); `open` may additionally
spawn the user's terminal profile there. No auto-launching of Claude —
starting an agent stays a deliberate user action.

## Implementation notes

- Single bash script, `set -euo pipefail`, deps: `git`, `gh`, `jq`, plus
  whatever `setup_cmd` needs. Config parsing may use a tiny embedded parser or
  switch config to a `.conf`/env format if TOML-in-bash is more trouble than
  it's worth — parser choice is an implementation detail, the config *schema*
  above is the contract.
- Never touches: the board, backend processes, `CLERK_AUTHORIZED_PARTIES`
  (doctor *verifies*, the user edits+restarts).
- All mutating commands print a plan line before acting.

## Migration from today

1. Build `wtm` in this repo, symlink onto `PATH`; keep the old `wt.sh` until
   the pool works, then delete it.
2. Existing `worktrees/sifly-333` / `sifly-334`: after their PRs merge,
   `git worktree remove` them (or `git worktree move` into `slot-1/-2` sooner
   if reuse is wanted immediately).
3. Update `/sifly-personal-start-board-ticket`'s worktree note to reference
   `wtm new` instead of `wt.sh`.
4. Verify slot ports 5331–5335 really are in `CLERK_AUTHORIZED_PARTIES`
   (`wtm doctor` does this).

## Non-goals / deferred

- **Backend isolation** (per-slot API + DB): out of scope while work is
  FE-only with a stable OpenAPI contract. Extension hook: a per-slot compose
  project name + port block, decided when API-changing branches need to run
  concurrently.
- **Agent orchestration**: one interactive Claude per slot remains the model;
  `wtm` manages checkouts, not agents.
- **Machine-writing the board**: leases stay human-maintained.

## Open questions

1. **Claude auto-memory bridging.** Claude's memory dir is keyed to the
   checkout path, so slot instances don't see the main checkout's accumulated
   memory. Options: (a) accept it — slots build their own memory over time
   (stable paths make this viable); (b) symlink each slot's memory dir to the
   main one — shared knowledge, but concurrent writers can race on MEMORY.md.
   Leaning (a) to start.
2. **Pool size.** 5 slots / ports 5331–5335 assumed; confirm against realistic
   concurrency (2–3 streams today) and the authorized-parties range.
3. **Browser profiles.** Cookies are host-scoped, so parallel Clerk sessions
   still want one browser profile per slot; should `wtm open` also launch a
   per-slot Chrome profile, or is that overreach?
