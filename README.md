# worktree-manager

`wtm` — a personal, computer-level CLI that manages a pool of reusable git
worktree **slots** so multiple concurrent Claude/dev streams can work one
repo without colliding on ports, env config, or checkouts.

- **Spec:** [SPEC.md](SPEC.md) — the contract for the v1 build.
- **Status:** spec'd, not yet built.
- **First configured project:** `sifly-cloud-services` (all project specifics
  live in `~/.config/wtm/config.toml`, never in the script).

Predecessor: the one-shot `wt.sh` beside the Sifly repo, kept until `wtm`'s
pool works end-to-end.
