# claude-mods

Small mods for [Claude Code](https://claude.com/claude-code) that change its interface and habits.

## progress-tracker

A live **Session Progress** pane that Claude keeps up to date as it works, so you never have to ask "where are we?".

```
IN PROGRESS                               45% Overall
Opus 5.5 · high effort · context 62%
2 of 6 done · ~12m left                       ▾ hide
[x] Inspect UI 4m
[x] Write mod 18m
[◐] Add tests — 65% · 6m
    ↳ Search code · running 2m
[ ] Validate
[ ] Docs
[!] Pick DB — waiting on you
Needs you: Which database should I use?
```

- The model, effort level and how full the context is (with a "compact soon" hint from 80%) show under the heading, and follow `/model` and `/effort`.
- The pane opens with the first task, so an idle session stays clear.
- Agents still at work that no task row shows (background agents, teammates) are listed under the tasks.
- When a usage limit stops the work, the pane and status line say until when, and a notification fires if a task was in progress.
- Done tasks are ticked and crossed out; the task in progress shows its %; `[!]` waits on you.
- Overall % is finished work over all work found so far, weighted by each task's effort.
- Time per task and a rough time left; helper agents appear under the task they serve.
- `▾ hide` removes the whole pane; a small `▸ 45%` stays beside the prompt. `/tracker` brings it back (`/tracker hide|reset` too).
- A desktop notification when Claude needs your input or finishes everything.
- Survives context compaction and resumed sessions.
- Optional daily journal of finished tasks, `~/.claude/progress-journal/YYYY-MM-DD.md`, for standups (off by default).

Full details, options and what it stores: [progress-tracker/README.md](progress-tracker/README.md).
- The pane docks on the right in Claude Code's fullscreen layout (`/tui`, or `CLAUDE_CODE_NO_FLICKER=1`); otherwise it sits above the prompt.

## session-namer

Names every session `Project · Name · YYYY-MM-DD HH:mm`, for example:

```
acme-app · Fix invite login bug · 2026-11-30 14:05
acme-app (fix/login) · Invite page login fix · 2026-11-30 09:12
```

- **Project** is the repository's name (the main repository for a worktree), plus the branch when it is not a default one.
- **Name** follows Claude's own auto-title as it changes; before that exists, a short name is made from your first prompt.
- **Date** is when the session started, in your local time.
- Rename a session yourself with `/rename` and the mod leaves it alone.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install progress-tracker --marketplace SalmanslK/claude-mods
/plugin install session-namer --marketplace SalmanslK/claude-mods
```

Answer `y` to add the marketplace, then choose the user scope. From a shell:

```
claude plugin install progress-tracker --marketplace SalmanslK/claude-mods
claude plugin install session-namer --marketplace SalmanslK/claude-mods
```

In the desktop app: click **+** next to the prompt box, then **Plugins**, **Add marketplace** with `SalmanslK/claude-mods`, then **Add plugin**.

## Develop

Each mod has its tests beside its code: `claude plugin test <mod folder>`; `claude plugin validate <mod folder>` checks it as Claude Code will load it.

## Licence

MIT. See [LICENSE](LICENSE).
