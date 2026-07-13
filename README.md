# worktree-manager

`wtm` — a computer-level CLI that manages a pool of reusable git worktree
**slots** so multiple concurrent agent/dev streams (e.g. one Claude Code
instance per checkout) can work one repo without colliding on ports, env
config, or checkouts.

A **slot** is a long-lived worktree directory with a fixed identity and port
(`slot-k` always serves on `port_base + k`). Tickets flow through slots;
slots are never named after tickets. That buys warm reuse (`node_modules`
and build caches survive across tickets), zero per-ticket port/allowlist
churn, and stable agent paths. See [SPEC.md](SPEC.md) for the full model.

- **Spec:** [SPEC.md](SPEC.md) — the contract for the v1 build.
- **Build plan:** [TASKS.md](TASKS.md) — milestone checklist (v1 complete).
- **Build report:** [BUILD-REPORT.md](BUILD-REPORT.md) — decisions and rationale.
- **Stack:** TypeScript on Bun, core/CLI split (a future web UI reuses the core).
- **Status:** v1 complete, plus PATH column (`wtm ls`), named open commands
  (`open_cmds`), and per-slot stamped files (`slot_files`) — 341 tests.

All project specifics live in `~/.config/wtm/config.toml`, never in the code —
adding a project is config-only.

## Setup

Requirements: [Bun](https://bun.sh), `git`, and (optional but recommended)
the [`gh` CLI](https://cli.github.com) authenticated for your repos — `wtm`
uses it to detect merged PRs. Without `gh` (or offline) everything still
works; PR state just shows as `?` and merged-branch cleanup gets conservative.

```sh
git clone <this repo> && cd worktree-manager
bun install
bun test                        # should be all green

# put `wtm` on your PATH (any dir on PATH works; ~/.local/bin shown)
ln -s "$(pwd)/bin/wtm" ~/.local/bin/wtm
wtm --version
```

There is no build step — `bin/wtm` runs the TypeScript directly under Bun.
Pulling a newer version of this repo is the whole upgrade.

## Configuring a new project

1. **Pick a port block.** Each project statically claims
   `[port_base+1, port_base+pool_max]` plus its `main_port`. `wtm` refuses
   to load a config where any two projects' claims overlap — pick a range
   nothing else on your machine uses.

2. **Add a block to `~/.config/wtm/config.toml`** (create the file if it's
   your first project):

   ```toml
   [projects.myapp]
   repo        = "~/code/myapp"              # main checkout
   pool_dir    = "~/code/worktrees"          # slots live here as slot-1..N
   pool_max    = 5                           # max slots (slot k → port_base + k)
   port_base   = 4000                        # slots serve on 4001..4005
   main_port   = 3000                        # main checkout's dev port (display only)
   default_ref = "origin/main"               # what FREE slots sit detached on
   ticket_re   = "issues?-([0-9]+)"          # branch name → ticket number
   env_files   = ["web/.env", "web/.env.local"]   # gitignored files to copy into slots
   setup_cmd   = "cd web && yarn install"    # run in the slot on every assignment

   # optional:
   open_cmd    = "open -a Terminal {path}"   # `wtm open` template — {path}/{port}/{slot}
   handoff_msg = "start an agent here → /start-ticket {ticket}"  # printed by `wtm new`
   doctor_urls = ["http://localhost:8080/health"]                # reachability checks
   doctor_env  = { file = "api/.env", var = "AUTHORIZED_PARTIES" }  # port allowlist audit

   [projects.myapp.open_cmds]                 # optional; named actions for `wtm open <slot|NN> <name>`
   code    = "code {path}"
   browser = 'open -na "Google Chrome" --args --profile-directory="wtm-slot-{slot}" http://localhost:{port}'

   [[projects.myapp.slot_files]]              # optional; files stamped into each slot by `wtm new` / `wtm sync-env`
   path = ".vscode/settings.json"             # destination, relative to the slot root (must be gitignored)
   src  = "~/.config/wtm/templates/myapp-vscode-{slot}.json"  # template; {slot}/{port} substituted in this path too
   ```

3. **Allowlist the pool's ports once.** If your backend restricts origins
   (CORS / authorized parties), add every pool port (`port_base+1` through
   `port_base+pool_max`) to that env var now — that's the one-time cost that
   makes every future ticket zero-churn. Point `doctor_env` at it so `wtm
   doctor` verifies coverage.

4. **Run `wtm doctor -p myapp`.** It audits the config against reality
   (ports vs allowlist, env drift, worktree consistency, URLs) and exits
   non-zero on findings. Pre-existing ad-hoc worktrees get flagged with
   adoption advice — fold them into slots or remove them after their PRs
   merge, at your leisure.

5. Done. Slots are created lazily — the first `wtm new` creates `slot-1`.

## Using it

Daily loop, from anywhere inside the project (or with `-p <project>`):

```sh
wtm new 333            # assign ticket #333 → lowest FREE slot:
                       #   fetch, detach at default_ref, claim, refresh env
                       #   files, stamp slot_files, run setup_cmd, print the
                       #   handoff block
wtm ls                 # SLOT/PORT/STATE/TICKET/BRANCH/PR/DIRTY/Δmain/PATH table
cd "$(wtm path 333)"   # jump to the slot (by ticket or slot number)
wtm open 333 [name]    # run open_cmd, or open_cmds.<name> if given

# ... work happens; your ticket workflow cuts the branch in the slot ...

wtm free 333           # PR merged? branch is deleted (gh-verified), slot
                       # returns to FREE — warm for the next ticket
```

Worth knowing:

- **State is derived, never stored** — `FREE` / `CLAIMED` / `BUSY` /
  `DIRTY-FREE` / `MERGED` are computed live from git, `gh`, and the
  `.wtm-claim` breadcrumb. There is no manifest to corrupt.
- **Mutating commands print their plan and ask first** (`-y` skips), and
  take an exclusive lock on the pool — concurrent `wtm new` calls can't
  race onto the same slot. Read-only commands (`ls`, `path`, `doctor`,
  `open`) never lock.
- **`free` refuses to lose work** — dirty trees and unpushed commits need
  `--force`, which prints exactly what would be discarded. Branch deletion
  only happens when `gh` confirms the PR merged (squash merges make git's
  own answer useless).
- **`wtm ls` never fetches** (Δmain is as fresh as your last fetch);
  `wtm ls --fetch` when accuracy matters. `wtm ls --all` shows every
  configured project, and running outside any project falls back to it.
- **`wtm sync-env`** re-copies `env_files` from the main checkout and
  re-stamps `slot_files`, for when `doctor` flags drift. **`wtm rm`** deletes
  a slot's directory entirely (shrinks the pool; rare).
- `wtm new` **doesn't cut branches** — that stays in your ticket-start
  workflow. The slot sits `CLAIMED` (detached + claim file) until a branch
  appears.

Full command reference: `wtm --help`. Full semantics: [SPEC.md](SPEC.md).

## Development

```sh
bun test               # full suite (fixture repos in temp dirs — no network,
                       #   never touches your real checkouts)
bunx tsc --noEmit      # typecheck
```

Layout — the split is the architecture:

```
bin/wtm            entry point (bun shebang)
src/core/          pure logic: config load/validation, state derivation,
                   planners (new/free/rm/sync-env), doctor checks, plus the
                   impure gather layers (git/gh/fs/network fact-fetching)
src/cli/           arg parsing, tables, plan printing, confirmations,
                   plan execution — the only place mutations actually run
tests/             one file per module, fixture-driven
```

Conventions that matter when contributing:

- **Planners are pure.** Mutating commands build a typed `PlanStep[]` from
  already-gathered state; `src/cli/execute.ts` is the single place steps run.
  New mutations = new step kind + planner logic + executor case + tests.
- **Nothing project-specific in code.** If a change needs to know a repo
  name, path, or port, it belongs in config.
- **Tests never touch real checkouts** — build throwaway fixture repos in
  temp dirs (see any existing test for the pattern).
- Commands are injectable (`gather`, `confirm`, `execute`, …) so CLI tests
  run without git, gh, prompts, or network.
