# worktree-manager

`wtm` — a computer-level CLI that manages a pool of reusable git worktree
**slots** so multiple concurrent agent/dev streams (e.g. one Claude Code
instance per checkout) can work one repo without colliding on ports, env
config, or checkouts.

- **Spec:** [SPEC.md](SPEC.md) — the contract for the v1 build.
- **Build plan:** [TASKS.md](TASKS.md) — milestone checklist; pick up the next unchecked item.
- **Stack:** TypeScript on Bun, core/CLI split (a future web UI reuses the core).
- **Status:** spec'd, not yet built.

All project specifics live in `~/.config/wtm/config.toml`, never in the code —
adding a project is config-only.
