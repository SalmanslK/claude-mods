# Progress Tracker for Claude Code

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

## What it shows

- Each task in order: done tasks ticked and crossed out, the one in progress with its %, `[!]` when it waits on you.
- Overall %: finished work over all work found so far, weighted by each task's effort.
- Time per task and a rough time left.
- Helper agents under the task they serve, and any other agents still at work.
- The model, effort level and how full the context is, with a "compact soon" hint from 80%.
- When a usage limit stops the work: until when, in the pane and the status line.

The pane opens with the first task, so an idle session stays clear. It docks on the right in Claude Code's fullscreen layout (`/tui`); otherwise it sits above the prompt.

## Using it

- `▾ hide` removes the pane; a small `▸ 45%` stays beside the prompt.
- `/tracker` brings it back; `/tracker hide` hides it; `/tracker reset` clears the list.
- A desktop notification when Claude needs your input, finishes everything, or hits a usage limit mid-task.
- The list survives context compaction and resumed sessions.

Claude fills the pane through a tool this plugin adds, `update_progress`, and the plugin also mirrors Claude Code's own `TodoWrite` and task tools. A short section in the system prompt asks Claude to keep the list current.

## Install

```
/plugin install progress-tracker --marketplace SalmanslK/claude-mods
```

## Options

| Option | Default | What it does |
| --- | --- | --- |
| Daily journal (`journal`) | off | Writes each finished task to `~/.claude/progress-journal/YYYY-MM-DD.md` as `- 14:32 · <project> · <task> (12m)`, as notes for a standup. |

Set it from Claude Code's plugin settings. Setting the environment variable `CLAUDE_PROGRESS_JOURNAL` to a folder also turns the journal on, writing there.

## Privacy and data

- Everything stays on your machine. The plugin makes no network requests and sends nothing anywhere.
- It stores the current task list in Claude Code's local plugin store, so a resumed session gets it back; it keeps the last 30 sessions' lists.
- It reads your Claude Code `settings.json` only for `effortLevel`, to show the effort before the first reply.
- It writes files only when you turn the daily journal on, and then only to the journal folder.
- It reads the session's own model, effort, context and usage-limit figures, and the list of running agents, to draw the pane.

## Licence

MIT. See [LICENSE](LICENSE).
