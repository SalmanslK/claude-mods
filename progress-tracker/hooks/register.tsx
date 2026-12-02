import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Tracker, TrackerHelper, TrackerRuntime, TrackerStatus, TrackerTask } from '../types'

const PANE = 'session-progress'
const TITLE = 'Session Progress'
const TOOL = 'mcp__progress-tracker__update_progress'
const STORE_PREFIX = 'session:'
const STORE_KEEP = 30

const EMPTY: Tracker = { tasks: [], isInterrupted: false, updatedAt: 0 }

// Change the shape tag when Tracker's fields change: it declines what an
// earlier version stored, which outlives a reload.
const tracker = atom({ plugin: 'progress-tracker', key: 'tracker' } as const, EMPTY, {
  shape: 'tracker-1',
})
const collapsed = atom({ plugin: 'progress-tracker', key: 'isCollapsed' } as const, false)
const resync = atom({ plugin: 'progress-tracker', key: 'needsResync' } as const, false)
const tick = atom({ plugin: 'progress-tracker', key: 'tick' } as const, 0)
const runtime = atom({ plugin: 'progress-tracker', key: 'runtime' } as const, {} as TrackerRuntime)
const HELPERS_KEEP = 20

const STATUSES: readonly TrackerStatus[] = ['pending', 'in_progress', 'completed', 'blocked']

// ---------- pure helpers ----------

/** "00:50" for an ISO time, in local time; the raw text if it does not parse. */
function clockTime(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso

  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** The reset time of a usage limit still in force, else undefined. */
export function activeLimit(r: TrackerRuntime, now: number): string | undefined {
  if (!r.limitResetsAt) return undefined
  const at = new Date(r.limitResetsAt).getTime()

  return Number.isNaN(at) || at > now ? clockTime(r.limitResetsAt) : undefined
}

/** "claude-opus-5-5[1m]" -> "Opus 5.5 (1M)"; "opus" -> "Opus"; anything else as given. */
export function modelLabel(id: string): string {
  const wide = /\[1m\]/i.test(id) ? ' (1M)' : ''
  const bare = id.replace(/\[[^\]]*\]/g, '').replace(/^.*\//, '').replace(/^(us|eu|apac|global)\.anthropic\./, '')
  const m = /^(?:claude-)?([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(?:-v\d.*)?$/i.exec(bare)
  const cap = (w: string) => w.charAt(0).toUpperCase() + w.slice(1)
  if (m) return `${cap(m[1]!)} ${m[2]}${m[3] ? `.${m[3]}` : ''}${wide}`
  if (/^[a-z]+$/i.test(bare)) return `${cap(bare)}${wide}`

  return id
}

/** "Opus 5.5 · high effort · context 62%", or undefined before anything is known. */
export function runtimeLabel(r: TrackerRuntime): string | undefined {
  const ctx =
    r.contextPercent === undefined
      ? undefined
      : `context ${r.contextPercent}%${r.contextPercent >= 80 ? ' (compact soon)' : ''}`
  const parts = [r.model ? modelLabel(r.model) : undefined, r.effort ? `${r.effort} effort` : undefined, ctx]
  const known = parts.filter(Boolean)

  return known.length > 0 ? known.join(' · ') : undefined
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n))
}

function slug(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'task'
  )
}

function asNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

function asString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined
}

/** Builds one task from loose input, keeping what the previous version knew. */
function toTask(raw: Record<string, unknown>, prev: Map<string, TrackerTask>, now: number): TrackerTask | undefined {
  const title = asString(raw.title) ?? asString(raw.content) ?? asString(raw.subject)
  if (title === undefined) return undefined
  const id = asString(raw.id) ?? slug(title)
  const before = prev.get(id)
  const given = asString(raw.status)
  const status: TrackerStatus = STATUSES.includes(given as TrackerStatus)
    ? (given as TrackerStatus)
    : 'pending'
  const asked = asNumber(raw.progress)
  let progress: number
  if (status === 'completed') progress = 100
  else if (status === 'pending') progress = 0
  // An in-progress task never reads 100% until it is marked completed.
  else progress = clamp(Math.round(asked ?? before?.progress ?? 0), 0, 99)
  const weight = clamp(Math.round(asNumber(raw.weight) ?? before?.weight ?? 1), 1, 5)
  const note = asString(raw.note)

  return stamp(before, { id, title, status, progress, weight, ...(note ? { note } : {}) }, now)
}

/** Carries start and finish times across updates; sets them as status moves. */
function stamp(before: TrackerTask | undefined, task: TrackerTask, now: number): TrackerTask {
  const { startedAt: _s, finishedAt: _f, ...rest } = task
  const startedAt = before?.startedAt ?? (task.status === 'in_progress' ? now : undefined)
  const finishedAt =
    task.status === 'completed' ? (before?.status === 'completed' ? before.finishedAt : now) : undefined

  return {
    ...rest,
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(finishedAt !== undefined ? { finishedAt } : {}),
  }
}

/** Minutes as a person reads them: "<1m", "12m", "1h 05m". */
function duration(ms: number): string {
  const min = Math.floor(ms / 60000)
  if (min < 1) return '<1m'
  if (min < 60) return `${min}m`

  return `${Math.floor(min / 60)}h ${String(min % 60).padStart(2, '0')}m`
}

function taskTime(task: TrackerTask, now: number): string | undefined {
  if (task.startedAt === undefined) return undefined
  const ms = (task.finishedAt ?? now) - task.startedAt

  // Under a minute says nothing useful: leave the row clean.
  return ms < 60000 ? undefined : duration(ms)
}

/**
 * A rough time left: time spent so far scaled by the share still to do.
 * Shown only once there is enough to go on (10%+ done, a minute+ spent).
 */
export function timeLeft(t: Tracker, now: number): string | undefined {
  const spent = t.tasks.reduce(
    (sum, task) => sum + (task.startedAt === undefined ? 0 : (task.finishedAt ?? now) - task.startedAt),
    0,
  )
  const f = overall(t) / 100
  if (f < 0.1 || f >= 1 || spent < 60000) return undefined

  return `~${duration((spent * (1 - f)) / f)} left`
}

function fromList(list: unknown, previous: Tracker, now: number): TrackerTask[] {
  if (!Array.isArray(list)) return previous.tasks
  const prev = new Map(previous.tasks.map(t => [t.id, t]))
  const seen = new Set<string>()
  const out: TrackerTask[] = []
  for (const raw of list) {
    if (raw === null || typeof raw !== 'object') continue
    const task = toTask(raw as Record<string, unknown>, prev, now)
    if (task === undefined || seen.has(task.id)) continue
    seen.add(task.id)
    out.push(task)
  }

  return out
}

/** Completed work over total identified work, weighted by effort. */
export function overall(t: Tracker): number {
  const total = t.tasks.reduce((sum, task) => sum + task.weight, 0)
  if (total === 0) return 0
  const done = t.tasks.reduce((sum, task) => sum + (task.weight * task.progress) / 100, 0)

  return Math.round((100 * done) / total)
}

function heading(t: Tracker): string {
  if (t.tasks.length === 0) return 'NO TASKS YET'
  if (t.tasks.every(task => task.status === 'completed')) return 'COMPLETE'
  if (t.isInterrupted) return 'PAUSED'
  const active = t.tasks.some(task => task.status === 'in_progress')
  if (!active && (t.blocker || t.tasks.some(task => task.status === 'blocked'))) return 'BLOCKED'

  return 'IN PROGRESS'
}

const MARK: Record<TrackerStatus, string> = {
  completed: '[x]',
  in_progress: '[◐]',
  pending: '[ ]',
  blocked: '[!]',
}

/** The tracker as the model reads it: in tool results and after compaction. */
function snapshot(t: Tracker): string {
  if (t.tasks.length === 0) return 'Session progress tracker: no tasks recorded yet.'
  const lines = t.tasks.map(task => {
    const pct = task.status === 'in_progress' || task.status === 'blocked' ? ` ${task.progress}%` : ''
    const note = task.note ? ` (${task.note})` : ''

    return `${MARK[task.status]} id=${task.id} w=${task.weight}${pct} ${task.title}${note}`
  })
  const blocker = t.blocker ? `\nWaiting on the person: ${t.blocker}` : ''
  const paused = t.isInterrupted ? '\nThe person interrupted the last turn while work was in progress.' : ''

  return `Session progress tracker (${heading(t)}, ${overall(t)}% overall):\n${lines.join('\n')}${blocker}${paused}`
}

// The model and effort stay in the pane: Claude Code's own footer already shows
// the effort, and a status entry with no tasks is noise.
function statusLine(t: Tracker, limitResetsAt?: string): string | undefined {
  if (t.tasks.length === 0) return undefined
  const done = t.tasks.filter(task => task.status === 'completed').length
  const active = t.tasks.find(task => task.status === 'in_progress')
  const now = active ? ` · ${active.title} ${active.progress}%` : ''
  const flag = t.blocker ? ' · needs you' : ''

  const limit = limitResetsAt ? ` · usage limit until ${clockTime(limitResetsAt)}` : ''

  return `◐ ${overall(t)}% · ${done}/${t.tasks.length}${now}${flag}${limit}`
}

function isTracker(v: unknown): v is Tracker {
  return (
    v !== null &&
    typeof v === 'object' &&
    Array.isArray((v as Tracker).tasks) &&
    typeof (v as Tracker).updatedAt === 'number'
  )
}

// ---------- the prompt section that keeps Claude updating the pane ----------

const GUIDANCE = `# Session progress tracker
The person watches a live "Session Progress" pane instead of asking for status. Keep it accurate with ${TOOL}, which takes the FULL ordered task list each call (it replaces the previous list).
- When a request needs 2 or more steps, first break it into concrete tasks in execution order (dependencies and priority first) and call the tool.
- Call it again at every meaningful milestone, not only when a task finishes: a task starts, its progress moves, it completes, new work is discovered (add it), a task is reprioritized, dropped (omit it) or blocked.
- progress (0-99) on an in_progress task is an honest estimate of implementation AND verification done; mark it completed only once verified.
- weight (1-5) is the task's relative effort; overall % is weighted by it, so set it realistically.
- When you need the person's input, set that task to blocked and put the question in blocker (clear it with an empty string once answered).
- Keep exactly one task in_progress unless work truly runs in parallel. Reuse each task's id across calls.
- Do not write conversational progress updates that the pane already shows. Skip the tool for single-step questions.`

const SCHEMA = {
  type: 'object',
  properties: {
    tasks: {
      type: 'array',
      description: 'The full, ordered task list. Omitted tasks are removed.',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Stable short id; reuse it across calls.' },
          title: { type: 'string', description: 'Short imperative title.' },
          status: { type: 'string', enum: STATUSES },
          progress: { type: 'number', description: '0-99, for in_progress or blocked tasks.' },
          weight: { type: 'number', description: 'Relative effort 1-5 (default 1).' },
          note: { type: 'string', description: 'Optional short note, e.g. why blocked.' },
        },
        required: ['title', 'status'],
      },
    },
    blocker: {
      type: 'string',
      description: 'What you need from the person right now; empty string clears it.',
    },
  },
  required: ['tasks'],
}

async function persist($: EngineInterface, t: Tracker): Promise<void> {
  $.ui.status(statusLine(t))
  try {
    const id = await $.session.id()
    await $.store.set(STORE_PREFIX + id, t)
    const keys = (await $.store.keys()).filter(k => k.startsWith(STORE_PREFIX))
    for (const old of keys.slice(0, Math.max(0, keys.length - STORE_KEEP))) await $.store.delete(old)
  } catch {
    // Persistence is best effort: the pane keeps working from $.state.
  }
}

async function commit(
  $: EngineInterface,
  change: (t: Tracker, now: number) => Tracker,
): Promise<Tracker> {
  const before = await read($, tracker)
  const now = await $.clock.now()
  await update($, tracker, t => ({ ...change(t, now), updatedAt: now }))
  const next = await read($, tracker)
  // The pane appears with the first task, not before: an empty one is noise.
  if (before.tasks.length === 0 && next.tasks.length > 0 && !(await read($, collapsed))) void openPane($)
  await persist($, next)
  await alert($, before, next)
  await journal($, before, next, now)

  return next
}

function isAllDone(t: Tracker): boolean {
  return t.tasks.length > 0 && t.tasks.every(task => task.status === 'completed')
}

/**
 * A desktop alert, only on a change worth leaving the desk for: a new question
 * for the person, or the moment every task is done. Never on routine updates.
 */
async function alert($: EngineInterface, before: Tracker, after: Tracker): Promise<void> {
  let text: string | undefined
  if (after.blocker && after.blocker !== before.blocker) text = `Claude needs you: ${after.blocker}`
  else if (isAllDone(after) && !isAllDone(before)) text = `All ${after.tasks.length} tasks done.`
  if (text === undefined) return
  try {
    await $.ui.notify(text, { title: 'Claude Code progress' })
  } catch {
    // Notifications off or unavailable: the pane still shows it.
  }
}

function pad(n: number): string {
  return String(n).padStart(2, '0')
}

/** The `journal` option: off unless the person turns it on. */
let isJournalOn = false

/**
 * The private journal folder, never in a repository, or undefined while the
 * journal is off. On with the `journal` option or by naming a folder in
 * CLAUDE_PROGRESS_JOURNAL; by default one for every Claude account on the
 * machine (`~/.claude/progress-journal`), whichever CLAUDE_CONFIG_DIR a
 * session runs under, so a day's work reads in one file.
 */
async function journalDir($: EngineInterface): Promise<string | undefined> {
  const own = asString(await $.env.get('CLAUDE_PROGRESS_JOURNAL'))
  if (own) return own.replace(/[\\/]+$/, '')
  if (!isJournalOn) return undefined
  const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME'))

  return home ? `${home.replace(/[\\/]+$/, '')}/.claude/progress-journal` : undefined
}

/**
 * Appends each task that just finished to today's journal file, one line each:
 * `- 14:32 · <project> · <task> (12m)`. Evidence for a standup, not the log itself.
 */
async function journal($: EngineInterface, before: Tracker, after: Tracker, now: number): Promise<void> {
  const wasDone = new Set(before.tasks.filter(t => t.status === 'completed').map(t => t.id))
  const finished = after.tasks.filter(t => t.status === 'completed' && !wasDone.has(t.id))
  if (finished.length === 0) return
  try {
    const dir = await journalDir($)
    if (dir === undefined) return
    const d = new Date()
    const day = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
    const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`
    const project = (await $.session.cwd()).split(/[\\/]/).filter(Boolean).pop() ?? 'unknown'
    const path = `${dir}/${day}.md`
    const existing = (await $.fs.exists(path)) ? await $.fs.read(path) : `# Claude progress journal — ${day}\n\n`
    const lines = finished.map(t => {
      const spent = taskTime(t, now)

      return `- ${time} · ${project} · ${t.title}${spent ? ` (${spent})` : ''}`
    })
    await $.fs.write(path, `${existing.replace(/\n*$/, '\n')}${lines.join('\n')}\n`)
  } catch {
    // The journal is a nice-to-have: the tracker keeps working without it.
  }
}

/**
 * The session's effort level when a request does not say: CLAUDE_EFFORT where
 * the engine sets it, else the `effortLevel` in the person's settings.
 */
async function currentEffort($: EngineInterface): Promise<string | undefined> {
  try {
    const env = asString(await $.env.get('CLAUDE_EFFORT'))
    if (env) return env
  } catch {
    // No such variable here: try the settings.
  }
  try {
    const config = await $.env.get('CLAUDE_CONFIG_DIR')
    const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME'))
    const base = config ?? (home ? `${home}/.claude` : undefined)
    if (base === undefined) return undefined
    const path = `${base.replace(/[\\/]+$/, '')}/settings.json`
    if (!(await $.fs.exists(path))) return undefined
    const level = (JSON.parse(await $.fs.read(path)) as { effortLevel?: unknown }).effortLevel

    return asString(level)
  } catch {
    return undefined
  }
}

/** Transparent: the surface paints no fill under the body, so what is behind shows through. */
function openPane($: EngineInterface) {
  return $.ui.open({ id: PANE, title: TITLE, backgroundColor: 'transparent' })
}

/** Collapsing removes the whole pane; the state stays for /tracker to bring back. */
async function collapse($: EngineInterface): Promise<void> {
  await update($, collapsed, () => true)
  await $.ui.close({ id: PANE })
}

export const register: Register = (on, options) => {
  isJournalOn = (options as { journal?: unknown } | undefined)?.journal === true

  on('session.start', async ($, e, next) => {
    await $.tool.register({
      name: 'update_progress',
      description:
        "Updates the person's live Session Progress pane. Send the full ordered task list every call; see the system prompt's 'Session progress tracker' section.",
      inputSchema: SCHEMA,
      isDeferred: false,
    })
    try {
      await $.command.register({
        name: 'tracker',
        description: 'Session progress pane: /tracker [show|collapse|expand|reset]',
        argumentHint: '[show|collapse|expand|reset]',
      })
    } catch {
      // A clashing command name must not stop the pane from opening.
    }

    // A resumed session gets its tracker back; a reload keeps $.state already.
    const current = await read($, tracker)
    if (current.tasks.length === 0) {
      try {
        const stored = await $.store.get(STORE_PREFIX + (await $.session.id()))
        if (isTracker(stored) && stored.tasks.length > 0) {
          await update($, tracker, () => stored)
          await update($, resync, () => true)
        }
      } catch {
        // Nothing stored, or the store is unavailable: start empty.
      }
    }
    let model: string | undefined
    try {
      model = await $.session.model()
    } catch {
      // Not known yet: the first model request fills it in.
    }
    const effort = await currentEffort($)
    await update($, runtime, r => {
      const m = r.model ?? model
      const level = r.effort ?? effort

      return { ...(m ? { model: m } : {}), ...(level ? { effort: level } : {}) }
    })
    $.ui.status(statusLine(await read($, tracker)))
    if (e.isInteractive && !(await read($, collapsed)) && (await read($, tracker)).tasks.length > 0) void openPane($)
    // Elapsed times move on their own: redraw once a minute, only while something runs.
    $.clock.every(60000, () => {
      void (async () => {
        const now = await read($, tracker)
        const busy =
          now.tasks.some(task => task.status === 'in_progress') ||
          (now.helpers ?? []).some(h => h.status === 'running')
        if (busy) await update($, tick, n => n + 1)
      })()
    })

    return next(e)
  })

  // ---------- model and effort, as the main conversation's requests send them ----------

  on('turn.step', async function* ($, e, next) {
    if (e.agentId === undefined) {
      const was = await read($, runtime)
      // A step often carries no effort (a tool-result step, a model that paces
      // itself): keep what is known rather than blank it.
      const effort = e.effort !== undefined ? String(e.effort) : ((await currentEffort($)) ?? was.effort)
      if (was.model !== e.model || was.effort !== effort) {
        await update($, runtime, () => ({ model: e.model, ...(effort ? { effort } : {}) }))
        $.ui.status(statusLine(await read($, tracker)))
      }
    }

    const result = yield* next(e)
    if (e.agentId === undefined) {
      try {
        const percent = (await $.session.usage()).context.percent
        if (percent !== undefined && Math.round(percent) !== (await read($, runtime)).contextPercent) {
          await update($, runtime, r => ({ ...r, contextPercent: Math.round(percent) }))
        }
      } catch {
        // No reading yet: the pane leaves the context figure out.
      }
    }

    return result
  })

  // A new main turn means work goes on: any usage-limit pause is over.
  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined && (await read($, runtime)).limitResetsAt) {
      await update($, runtime, ({ limitResetsAt: _l, ...r }) => r)
      $.ui.status(statusLine(await read($, tracker)))
    }

    return next(e)
  })

  // A main turn that died on an error while a usage window is full: the work
  // waits for that window to reset, so say so instead of looking busy.
  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId !== undefined || e.reason !== 'error') return result
    try {
      const full = (await $.session.usage()).rateLimits
        .filter(l => l.percentUsed >= 100 && l.resetsAt)
        .sort((a, b) => String(b.resetsAt).localeCompare(String(a.resetsAt)))[0]
      if (full?.resetsAt) {
        const resetsAt = full.resetsAt
        await update($, runtime, r => ({ ...r, limitResetsAt: resetsAt }))
        const t = await read($, tracker)
        $.ui.status(statusLine(t, resetsAt))
        if (t.tasks.some(task => task.status === 'in_progress')) {
          try {
            await $.ui.notify(`Usage limit reached: send a prompt after ${clockTime(resetsAt)} to continue.`, {
              title: 'Claude Code progress',
            })
          } catch {
            // Notifications off: the pane says it.
          }
        }
      }
    } catch {
      // No usage reading: nothing to add.
    }

    return result
  })

  // ---------- the model's own tool ----------

  // Answered at tool.call so the person is never asked to permit it.
  // The engine types a mod's own MCP tool only once the mod has loaded
  // (.claude-plugin/types/claude-code-mcp), so the name, the input and the
  // answer are typed here by hand, in this one place.
  type UpdateInput = { tasks?: unknown; blocker?: unknown; agentId?: string }
  const answer = (text: string) => ({ result: text }) as never
  on('tool.call', { tool: TOOL as never }, async ($, e) => {
    const input = e as unknown as UpdateInput
    // A helper agent has a task list of its own: only the main conversation's is the person's.
    if (input.agentId) return answer('Ignored: only the main conversation updates the progress tracker.')
    const t = await commit($, (prev, now) => {
      const blocker =
        typeof input.blocker === 'string' ? asString(input.blocker) : prev.blocker

      return {
        ...prev,
        tasks: fromList(input.tasks, prev, now),
        ...(blocker ? { blocker } : { blocker: undefined }),
        isInterrupted: false,
      }
    })
    if (!(await read($, collapsed))) void openPane($)

    return answer(`Tracker updated. ${snapshot(t)}`)
  })

  // ---------- helper agents, shown under the task they serve ----------

  on('tool.call', { tool: 'Agent' }, async ($, e, next) => {
    const ran = await next(e)
    if (e.tool !== 'Agent' || e.agentId || ran.isError || !ran.result) return ran
    const res = ran.result as { agentId?: string; status?: string }
    if (!res.agentId) return ran
    await commit($, (prev, now) => {
      const parent = prev.tasks.find(t => t.status === 'in_progress')
      const isDone = res.status === 'completed'
      const helper: TrackerHelper = {
        id: String(res.agentId),
        label: e.description,
        ...(parent ? { parentId: parent.id } : {}),
        status: isDone ? 'done' : 'running',
        startedAt: now,
        ...(isDone ? { finishedAt: now } : {}),
      }
      const others = (prev.helpers ?? []).filter(h => h.id !== helper.id)

      return { ...prev, helpers: [...others, helper].slice(-HELPERS_KEEP) }
    })

    return ran
  })

  // Agents come and go: redraw so the pane's agent rows follow.
  on('agent.spawn', async ($, e, next) => {
    const result = await next(e)
    await update($, tick, n => n + 1)

    return result
  })

  on('agent.report', async ($, e, next) => {
    await update($, tick, n => n + 1)
    const t = await read($, tracker)
    if ((t.helpers ?? []).some(h => h.id === e.agentId && h.status === 'running')) {
      await commit($, (prev, now) => ({
        ...prev,
        helpers: (prev.helpers ?? []).map(h =>
          h.id === e.agentId
            ? { ...h, status: e.status === 'completed' ? 'done' : 'failed', finishedAt: now }
            : h,
        ),
      }))
    }

    return next(e)
  })

  // ---------- mirror Claude Code's own task tools, when the model uses them ----------

  on('tool.call', { tool: 'TodoWrite' }, async ($, e, next) => {
    const ran = await next(e)
    if (e.tool === 'TodoWrite' && !e.agentId && !ran.isError && !('deny' in ran && ran.deny)) {
      await commit($, (prev, now) => ({ ...prev, tasks: fromList(e.todos, prev, now), isInterrupted: false }))
    }

    return ran
  })

  on('tool.call', { tool: 'TaskCreate' }, async ($, e, next) => {
    const ran = await next(e)
    if (e.tool === 'TaskCreate' && !ran.isError && ran.result) {
      const made = (ran.result as { task?: { id?: string; subject?: string } }).task
      if (made?.id && made.subject) {
        await commit($, prev => ({
          ...prev,
          tasks: prev.tasks.some(t => t.id === made.id)
            ? prev.tasks
            : [...prev.tasks, { id: String(made.id), title: String(made.subject), status: 'pending', progress: 0, weight: 1 }],
        }))
      }
    }

    return ran
  })

  on('tool.call', { tool: 'TaskUpdate' }, async ($, e, next) => {
    const ran = await next(e)
    if (e.tool === 'TaskUpdate' && !ran.isError) {
      await commit($, (prev, now) => ({
        ...prev,
        isInterrupted: false,
        tasks:
          e.status === 'deleted'
            ? prev.tasks.filter(t => t.id !== e.taskId)
            : prev.tasks.map(t => {
                if (t.id !== e.taskId) return t
                const status = (e.status as TrackerStatus | undefined) ?? t.status
                const progress = status === 'completed' ? 100 : status === 'pending' ? 0 : t.progress

                return stamp(t, { ...t, status, progress, title: e.subject ?? t.title }, now)
              }),
      }))
    }

    return ran
  })

  // ---------- keep Claude doing it, and keep it across compaction ----------

  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e)

    return {
      sections: [
        ...composed.sections,
        { id: 'progress-tracker:guidance', text: GUIDANCE, scope: 'session' as const },
      ],
    }
  })

  on('session.compact', async ($, e, next) => {
    const t = await read($, tracker)
    if (t.tasks.length === 0 || e.trigger === 'precompute') return next(e)
    const keep = `Keep this task tracker verbatim in the summary, with each task's id:\n${snapshot(t)}`
    const result = await next({
      ...e,
      instructions: e.instructions ? `${e.instructions}\n\n${keep}` : keep,
    })
    if (!('skip' in result && result.skip)) await update($, resync, () => true)

    return result
  })

  on('prompt.submit', async ($, e, next) => {
    if (e.command || !(await read($, resync))) return next(e)
    const t = await read($, tracker)
    await update($, resync, () => false)
    if (t.tasks.length === 0) return next(e)

    return next({
      ...e,
      context: [
        ...(e.context ?? []),
        `${snapshot(t)}\nThis is the tracker's current state after a compaction or resume: continue from it and keep it updated with ${TOOL}.`,
      ],
    })
  })

  // The person pressed Stop mid-task: show the pane as paused until the next update.
  on('session.stop', async ($, e, next) => {
    const t = await read($, tracker)
    if (e.isTurnRunning && t.tasks.some(task => task.status === 'in_progress')) {
      await commit($, prev => ({ ...prev, isInterrupted: true }))
    }

    return next(e)
  })

  // ---------- /tracker ----------

  on('command.run', { command: 'tracker' }, async ($, e) => {
    const arg = e.args.trim().toLowerCase()
    if (arg === 'reset') {
      await commit($, () => EMPTY)

      return { text: 'Progress tracker cleared.' }
    }
    if (arg === 'collapse' || arg === 'hide') {
      await collapse($)

      return { text: 'Progress pane hidden. /tracker brings it back.' }
    }
    await update($, collapsed, () => false)
    const opened = await openPane($)
    if (!opened.isPlaced) {
      return { text: `Progress pane could not be placed (${opened.reason}). ${snapshot(await read($, tracker))}` }
    }

    return { text: 'Progress pane shown.' }
  })

  // ---------- the pane ----------

  // The person closed the pane with its own close mark: treat it as collapsed,
  // so updates stop reopening it until they ask with /tracker.
  on('ui.close', async ($, e, next) => {
    if (e.id === PANE && e.origin.kind === 'person') await update($, collapsed, () => true)

    return next(e)
  })

  // Collapsed: the whole pane is gone; one small cell right of the prompt keeps
  // the overall % in view (fullscreen terminal and desktop), the status line elsewhere.
  on('ui.render', { component: 'BesidePrompt' }, async ($, e, next) => {
    const t = await read($, tracker)
    if (!(await read($, collapsed)) || t.tasks.length === 0) return next(e)
    const { Text } = $.ui.resolve(e)
    const flag = t.blocker ? ' · needs you' : ''
    const full = `▸ ${overall(t)}%${flag} · /tracker`
    const short = `▸ ${overall(t)}%`
    if (e.props.maxColumns < short.length) return next(e)

    return <Text dimColor>{full.length <= e.props.maxColumns ? full : short}</Text>
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const t = await read($, tracker)
    const rtState = await read($, runtime)
    const rt = runtimeLabel(rtState)
    await read($, tick) // redraws elapsed times each minute
    const now = await $.clock.now()
    const pct = overall(t)
    const done = t.tasks.filter(task => task.status === 'completed').length
    const left = timeLeft(t, now)
    const helpers = t.helpers ?? []
    const limit = activeLimit(rtState, now)
    // Agents still at work that no task row shows: background ones, teammates,
    // ones started before the tracker had tasks.
    let others: { id: string; label: string; status: string }[] = []
    try {
      const shown = new Set(helpers.filter(h => h.status === 'running').map(h => h.id))
      others = (await $.agent.list())
        .filter(a => ['pending', 'running', 'waiting'].includes(a.status) && !shown.has(a.id))
        .map(a => ({ id: a.id, label: a.description || a.type, status: a.status }))
    } catch {
      // No agent list here: the task rows still show their helpers.
    }
    const taskIds = new Set(t.tasks.map(task => task.id))
    const helperRows = (parentId: string | undefined) =>
      helpers
        .filter(helper =>
          parentId === undefined
            ? !helper.parentId || !taskIds.has(helper.parentId)
            : helper.parentId === parentId,
        )
        .map(helper => {
          const time = duration((helper.finishedAt ?? now) - helper.startedAt)

          return (
            <Text dimColor wrap="truncate-end">
              {'    ↳ '}
              {helper.label} · {helper.status} {time}
            </Text>
          )
        })

    if (e.props.placement === 'widget') {
      return (
        <Box flexDirection="row">
          <Text bold>{heading(t)}</Text>
          <Text> {pct}%</Text>
          {t.blocker ? <Text dimColor> · needs you</Text> : null}
        </Box>
      )
    }

    return (
      <Box flexDirection="column">
        <Box flexDirection="row" justifyContent="space-between">
          <Text bold>{heading(t)}</Text>
          {t.tasks.length > 0 ? <Text bold>{pct}% Overall</Text> : null}
        </Box>
        {rt && (
          <Text dimColor wrap="truncate-end">
            {rt}
          </Text>
        )}
        <Box flexDirection="row" justifyContent="space-between">
          <Text dimColor>
            {t.tasks.length > 0 ? `${done} of ${t.tasks.length} done${left ? ` · ${left}` : ''}` : ''}
          </Text>
          <Button key="toggle" plain label="▾ hide" onPress={() => collapse($)} />
        </Box>
        {t.tasks.length === 0 && (
          <Text dimColor>Claude adds tasks here as soon as work starts.</Text>
        )}
        {t.tasks.flatMap(task => {
          const time = taskTime(task, now)
          const pctText =
            task.status === 'in_progress'
              ? ` — ${task.progress}%${time ? ` · ${time}` : ''}`
              : task.status === 'blocked'
                ? ' — waiting on you'
                : ''
          const row =
            task.status === 'completed' ? (
              <Text dimColor wrap="truncate-end">
                {MARK.completed} <Text strikethrough>{task.title}</Text>
                {time ? ` ${time}` : ''}
              </Text>
            ) : (
              <Text bold={task.status === 'in_progress'} dimColor={task.status === 'pending'} wrap="truncate-end">
                {MARK[task.status]} {task.title}
                {pctText}
              </Text>
            )

          return [row, ...helperRows(task.id)]
        })}
        {helperRows(undefined)}
        {others.length > 0 && <Text dimColor>{`Agents at work (${others.length}):`}</Text>}
        {others.slice(0, 6).map(a => (
          <Text key={a.id} dimColor wrap="truncate-end">
            {'    ↳ '}
            {a.label} · {a.status}
          </Text>
        ))}
        {others.length > 6 && <Text dimColor>{`    … and ${others.length - 6} more`}</Text>}
        {limit && <Text bold>{`Usage limit reached: send a prompt after ${limit} to continue.`}</Text>}
        {t.blocker && (
          <Text dimColor maxLines={2}>
            Needs you: {t.blocker}
          </Text>
        )}
        {t.isInterrupted && <Text dimColor>Paused: the last turn was stopped.</Text>}
      </Box>
    )
  })
}
