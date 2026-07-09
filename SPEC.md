# `wtm` — Worktree Slot Manager (spec)

**Computer-level** CLI for running multiple concurrent agent/dev streams
(e.g. one Claude Code instance per checkout) against a repo via a managed
pool of reusable git worktrees. Lives in this repo with the `wtm` executable
symlinked onto `PATH`. Project-agnostic: everything repo-specific lives in
config — adding a project must never require touching the code.

## Problem

Parallel agent work needs N checkouts, but ad-hoc worktree scripts usually
only cover creation. Missing: status ("what's live where, on which port,
which PR"), teardown, reuse (a cold dependency install per ticket is slow),
port collisions (naive ticket-derived schemes like `base + NN % 100` map
tickets #326 and #426 to the same port), auth-allowlist churn (every new port
must be added to an authorized-origins env var and the backend restarted),
and env-file drift after a one-time copy.

## Core model: slots, not tickets

A **slot** is a long-lived worktree directory with a **fixed identity and
port**. Tickets flow through slots; slots are never named after tickets.

```
~/code/                                # project root (from config)
├── myapp/                             # main checkout (user's own seat)
└── worktrees/
    ├── slot-1/                        # port 4001
    ├── slot-2/                        # port 4002
    └── slot-…N                        # port_base + N   (pool_max caps N)
```

Why slots win over per-ticket worktrees:

- **Warm reuse.** `node_modules`, package/build caches, and IDE indexes
  persist across tickets → assigning a slot is a `git checkout` + incremental
  install, not a cold build.
- **Fixed ports.** Slot k always serves the dev server on `port_base + k`.
  Put the whole range in the backend's auth allowlist (CORS /
  authorized-origins / authorized-parties env var) **once** → zero backend
  config churn per ticket, no restart, no redirect loop. Growing the pool is
  the one case that touches that env var again (one-time, verified by
  `wtm doctor`).
- **No collisions by construction.** Ports and paths derive from slot number;
  ticket numbers never enter the mapping.
- **Stable agent project paths.** Claude Code keys its per-project state to
  the cwd path; a stable `slot-k` path accumulates state across tickets
  instead of orphaning it per ticket dir.

## Configuration (what makes it computer-level)

`~/.config/wtm/config.toml`, one block per project; commands take
`-p <project>` or infer the project from cwd:

```toml
[projects.myapp]
repo        = "~/code/myapp"
pool_dir    = "~/code/worktrees"
pool_max    = 5
port_base   = 4000                     # slot k → port_base + k
main_port   = 3000                     # dev-server port of the main checkout (display only)
default_ref = "origin/main"
ticket_re   = "issues?-([0-9]+)"       # branch → ticket extraction
env_files   = ["web/.env", "web/.env.local"]
setup_cmd   = "cd web && yarn install"
open_cmd    = "open -a Terminal {path}"   # optional; default action for `wtm open` — {path}/{port}/{slot}
handoff_msg = "open an agent here → /start-ticket {ticket}"   # optional; printed by `wtm new`
doctor_urls = ["http://localhost:8080/health"]
doctor_env  = { file = "api/.env", var = "AUTHORIZED_PARTIES" }

[projects.myapp.open_cmds]            # optional; named actions for `wtm open <slot|NN> <name>`
code    = "code {path}"
browser = 'open -na "Google Chrome" --args --profile-directory="wtm-slot-{slot}" http://localhost:{port}'

[[projects.myapp.slot_files]]         # optional; files stamped into each slot by `wtm new` / `wtm sync-env`
path = ".vscode/settings.json"        # destination, relative to the slot root
src  = "~/.config/wtm/templates/myapp-vscode-{slot}.json"  # template; {slot}/{port} substituted in this path too
```

Nothing project-specific may appear in the code — adding a second repo must
be config-only.

### Ports are static, validated at config load

Each project statically claims the range `[port_base+1, port_base+pool_max]`,
plus its `main_port`. On every config load `wtm` verifies all claimed ports
across all projects are pairwise disjoint and errors loudly on overlap —
cross-project collisions are impossible by construction, and there is **no
runtime port allocation** (fixed ports are load-bearing: allowlist entries,
browser sessions, muscle memory). An optional `[global] ui_port` reserves a
port for the future web UI and is validated the same way. No runtime port
scanning (`lsof` etc.) — if an unrelated process ever squats a slot port,
handle it ad hoc.

### Slot state (derived, never stored)

No manifest file. A slot's state is computed from git + `gh` at command time:

| State | Definition |
|-------|------------|
| `FREE` | detached HEAD at (or behind) `default_ref`, clean tree, no claim file |
| `CLAIMED` | detached + `.wtm-claim` present (assigned by `wtm new`, branch not yet cut) |
| `BUSY` | a branch is checked out |
| `DIRTY-FREE` | detached but uncommitted files or local commits ahead of `default_ref` (needs attention) |
| `MERGED` | checked-out branch's PR is merged (`gh pr view --json state`) → reclaimable |

**The claim breadcrumb.** Assignment happens before any git-visible artifact
exists (branch cutting belongs to the user's ticket-start workflow), so
`wtm new` writes a gitignored `.wtm-claim` file (ticket number + timestamp)
into the slot. Without it the slot would read `FREE` during the handoff
window and a second `wtm new` could grab it. The file is deleted the first
time any `wtm` command observes a branch checked out in the slot, and by
`wtm free`; `doctor` flags claims older than 24 h (assignment never followed
by a branch). State remains derived — the claim file is one more input, not
a manifest.

**Offline semantics.** `MERGED` requires `gh`; without network, unknown PR
state is treated conservatively as not-merged: `ls` shows `?` in the PR
column, `wtm new` won't offer to reclaim, and `wtm free` warns and asks. Say
"offline — PR state unknown" rather than guessing.

Ticket identity is parsed from the branch name via `ticket_re` (or from
`.wtm-claim` while `CLAIMED`). Any external planning board (lanes, leases,
ticket docs) remains **human**-owned and is never machine-written by `wtm`.

## Commands

### `wtm new <NN> [slug]`
Assign ticket `<NN>` to a slot.
1. Refuse if `<NN>` is already checked out **or claimed** in any slot or the
   main checkout.
2. Pick the lowest `FREE` slot; if none but a `MERGED` slot exists, offer to
   `wtm free` it first; if pool is full of `BUSY`/`CLAIMED`, print `wtm ls`
   and stop.
3. If the slot dir doesn't exist yet (pool growth): `git worktree add --detach`.
4. `git fetch` + `git checkout --detach <default_ref>`.
5. Write the `.wtm-claim` marker (ticket, timestamp) so the slot reads
   `CLAIMED #NN` until the branch is cut.
6. Refresh gitignored `env_files` from the main checkout — overwrite, don't
   skip, so drift resets on every assignment.
7. Stamp `slot_files` (see below) — overwrite, same rationale as env_files.
8. Run `setup_cmd` (incremental on a warm slot).
9. Print the handoff block: slot path, port, dev-server command, and the
   project's `handoff_msg` (e.g. which agent skill to run).

Branch cutting stays OUT of `wtm` — the user's ticket-start workflow owns it
(planning-board checks belong there, and that workflow should be
detached-HEAD-aware).

### `wtm ls`
One table, derived live:

```
SLOT  PORT  STATE   TICKET  BRANCH                          PR          DIRTY  Δmain  PATH
1     4001  BUSY    #333    dev/alice/issue-333-polish      #141 OPEN   no     0↑ 2↓  ~/code/worktrees/myapp-1
2     4002  MERGED  #334    dev/alice/issue-334-cleanup     #142 MERGED no     —      ~/code/worktrees/myapp-2
main  3000  BUSY    #213    dev/alice/issue-213-routing     —           no     1↑ 0↓  ~/code/myapp
```

`PATH` is the row's worktree directory, with `$HOME` abbreviated to `~`
(shells expand `~` on paste, so `code <PATH>` / `cd <PATH>` work as-is; a
path outside `$HOME` renders unabbreviated). It's the last column so the one
variable-width, always-present field can't disturb alignment of the data
columns before it.

Include the main checkout as a read-only row (it's a seat too; its port is
`main_port` from config). `gh` calls run in parallel; degrade gracefully (PR
column = `?`) when offline. `ls` never fetches — Δmain is as fresh as the last
fetch; `wtm ls --fetch` fetches first when accuracy matters.

Scope: `ls` shows the inferred (or `-p`) project only. `wtm ls --all` lists
every configured project, **grouped by project** with a header line per group
showing the project name, repo path, and `pool_dir`. Each row still carries
its own `PATH` — slightly redundant with the header, but the point of the
column is eyeball-to-clipboard convenience, and making it disappear in one
view breaks the habit. When cwd is inside no configured project, `ls` falls
back to the `--all` view instead of erroring on inference. For scripting
(`cd "$(wtm path 333)"`), `wtm path` (with `-p` to disambiguate ticket
numbers across projects) remains the tool — it prints the absolute path,
never tilde-abbreviated.

```
myapp     ~/code/myapp          pool: ~/code/worktrees
SLOT  PORT  STATE    TICKET  BRANCH                          PR          DIRTY  Δmain  PATH
1     4001  BUSY     #333    dev/alice/issue-333-polish      #141 OPEN   no     0↑ 2↓  ~/code/worktrees/myapp-1
2     4002  MERGED   #334    dev/alice/issue-334-cleanup     #142 MERGED no     —      ~/code/worktrees/myapp-2
main  3000  BUSY     #213    dev/alice/issue-213-routing     —           no     1↑ 0↓  ~/code/myapp

otherapp  ~/work/otherapp      pool: ~/work/otherapp-trees
SLOT  PORT  STATE    TICKET  BRANCH                          PR          DIRTY  Δmain  PATH
1     4101  CLAIMED  #17     —                               —           no     —      ~/work/otherapp-trees/otherapp-1
2     4102  FREE     —       —                               —           —      —      ~/work/otherapp-trees/otherapp-2
```

### `wtm free <slot|NN>`
Return a slot to the pool.
1. Refuse if tree is dirty or the branch has unpushed commits — unless
   `--force` (which prints exactly what will be discarded and asks once).
2. If the PR isn't merged, warn and require confirmation.
3. `git checkout --detach <default_ref>`, remove `.wtm-claim` if present, and
   delete the local branch if `gh` reports its PR merged. Squash merges mean
   git itself can never tell the branch is merged, so this is `git branch -D`
   gated on `gh`'s answer — never an unguarded `-D`, and never `-d` (it would
   always refuse).
4. Remind: update any external board/lease row (human step, not automated).

### `wtm rm <slot>`
Actually delete the worktree dir (shrink the pool). Same safety checks as
`free`, then `git worktree remove` + `git worktree prune`. Rarely used.

### `wtm sync-env [slot|NN]`
Re-copy `env_files` from the main checkout into the given slot (default: all
non-FREE slots), and re-stamp `slot_files`. The remedy for mid-ticket env
drift that `doctor` flags — `doctor` itself stays read-only.

### `slot_files` — per-slot stamped files
A slot's identity accumulates derived files beyond env (editor settings with
per-slot window titles/colors, etc.). `slot_files` makes wtm own them so they
survive slot creation instead of being hand-provisioned: each entry names a
destination `path` (relative to the slot root) and a `src` template file.
- `{slot}`/`{port}` are substituted in the `src` path itself, so per-slot
  content (e.g. a distinct color per slot) is "one template file per slot"
  rather than logic in wtm; a shared template is just a `src` with no
  placeholders.
- Template *contents* get `{slot}`/`{port}`/`{path}`/`{ticket}` substituted.
  `{ticket}` only when the slot has one (claim or checked-out branch);
  unresolved placeholders are left untouched, same rule as `open_cmd`.
- Stamped by `wtm new` (step 7) and re-stamped by `wtm sync-env` — always
  overwrite; content is derived from config, so drift resets like env_files.
- Numbered slots only — wtm never mutates the main checkout.
- A missing resolved `src` is a loud plan-time error (the config is wrong),
  not a skip.
- Destinations must be gitignored in the repo, like `env_files` — a
  non-ignored destination would make every slot read DIRTY.

### `wtm doctor`
Health + config audit, read-only, exits non-zero on findings:
- `doctor_urls` reachable (report only — **never starts/restarts services**);
- port ranges (all projects' `port_base` ranges, `main_port`s, `ui_port`)
  pairwise disjoint — same check as config load, surfaced here too;
- every pool port present in the configured allowlist env var (`doctor_env`);
- `.wtm-claim` files older than 24 h (claimed but never started);
- env drift: diff each slot's `env_files` against the main checkout's;
- `git worktree list` vs pool dir consistency; stale `.git/worktrees` entries
  (`git worktree prune --dry-run`);
- local branches whose PRs merged (suggest `wtm free` / branch deletion);
- duplicate ticket checked out in two places.

### `wtm path <slot|NN>` / `wtm open <slot|NN> [name]`
Print the slot path (for `cd "$(wtm path 333)"`); `open` runs an open-command
template with `{path}`/`{port}`/`{slot}` substituted — a terminal profile, a
per-slot browser profile, whatever the config says. The mechanism is core;
what gets opened is config. No auto-launching of agents — starting an agent
stays a deliberate user action.

Which template: `wtm open <slot|NN>` with no name runs `open_cmd` (the
default action); `wtm open <slot|NN> <name>` runs `open_cmds.<name>`. An
unknown name — or a bare `wtm open` when no `open_cmd` is configured — errors
listing the names that ARE configured, so the config is discoverable from the
failure. `open_cmd` and `open_cmds` are independently optional; both share
the same substitution and the same refusals (e.g. worktree dir doesn't exist
yet). Name resolution is exact-match only — `<slot|NN>` stays the first
positional, `[name]` the second, so a ticket number can never be mistaken for
an action name.

## Implementation notes

- **TypeScript on Bun.** Bun is the complete runtime (not a layer on Node):
  runs TS directly, native TOML import for the config, `Bun.$` for subprocess
  orchestration, built-in test runner, and `Bun.serve` covers the future web
  UI with the same runtime and core. Everything is plain TypeScript, so Node
  remains a cheap escape hatch if Bun compatibility ever bites. External
  deps: `git`, `gh`, plus whatever `setup_cmd` needs. `bun build --compile`
  can produce a standalone binary for zero-dependency distribution.
- **core/CLI split from day one.** `core/` is pure: it gathers inputs (git
  status, `git worktree list`, `gh` JSON, config, claim files) into
  `SlotState[]`, and each mutating command is a *planner* that returns a list
  of steps without executing or printing. `cli/` parses args, renders tables,
  asks confirmations, and executes plans. A later browser UI is a thin
  `Bun.serve` wrapper over the same core. The "print a plan before acting"
  rule falls out of planners returning steps.
- **Locking.** Mutating commands take an exclusive lockfile in `pool_dir` —
  the whole point is concurrent instances, so two simultaneous `wtm new`
  calls must not race onto the same `FREE` slot. Read-only commands
  (`ls`, `doctor`, `path`) never lock.
- Never touches: external planning boards, backend processes, the allowlist
  env var (doctor *verifies*, the user edits+restarts).
- All mutating commands print the plan (the planner's steps) before acting.

## Adopting an existing repo

1. Add a `[projects.<name>]` block to `~/.config/wtm/config.toml`; run
   `wtm doctor` — it verifies the slot ports are in the allowlist env var and
   audits any existing worktrees.
2. Existing ad-hoc per-ticket worktrees: after their PRs merge,
   `git worktree remove` them (or `git worktree move` into `slot-k` sooner if
   warm reuse is wanted immediately).
3. Point the project's ticket-start workflow at `wtm new`; retire any old
   one-shot worktree script.

## Non-goals / deferred

- **Backend isolation** (per-slot API + DB): out of scope while concurrent
  streams can share one backend behind a stable API contract. Extension hook:
  a per-slot compose project name + port block, decided when
  backend-changing branches need to run concurrently.
- **Agent orchestration**: one interactive agent per slot remains the model;
  `wtm` manages checkouts, not agents.
- **Machine-writing planning boards**: leases/lanes stay human-maintained.

## Open questions

1. **Agent auto-memory bridging.** Claude Code's memory dir is keyed to the
   checkout path, so slot instances don't see the main checkout's accumulated
   memory. Options: (a) accept it — slots build their own memory over time
   (stable paths make this viable); (b) symlink each slot's memory dir to the
   main one — shared knowledge, but concurrent writers can race on MEMORY.md.
   Leaning (a) to start.
2. **Pool size.** 5 slots assumed; confirm against realistic concurrency
   (2–3 streams today) and the width of the allowlisted port range.
3. **Browser profiles.** Cookies are host-scoped, so parallel authenticated
   sessions still want one browser profile per slot. Mechanism is resolved —
   `open_cmd` is a config template, so a per-slot browser profile is one
   config line, not a core feature. Deferred until parallel sessions actually
   collide.
