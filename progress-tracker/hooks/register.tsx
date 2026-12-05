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
// earlier version stored, which outlives a reload. New fields here are all
// optional, so values stored by 0.4 still read.
const tracker = atom({ plugin: 'progress-tracker', key: 'tracker' } as const, EMPTY, {
  shape: 'tracker-1',
})
const collapsed = atom({ plugin: 'progress-tracker', key: 'isCollapsed' } as const, false)
const resync = atom({ plugin: 'progress-tracker', key: 'needsResync' } as const, false)
const tick = atom({ plugin: 'progress-tracker', key: 'tick' } as const, 0)
const runtime = atom({ plugin: 'progress-tracker', key: 'runtime' } as const, {} as TrackerRuntime)
const HELPERS_KEEP = 20
/** A finished helper with no open task stays this long, then leaves the pane. */
const HELPER_LINGER_MS = 5 * 60000
/** A running helper the agent list no longer knows is called stopped after this. */
const HELPER_GRACE_MS = 2 * 60000
/** Past this many tasks, finished ones fold into one row but the last few. */
const FOLD_AFTER = 10
const FOLD_KEEP_DONE = 2

const STATUSES: readonly TrackerStatus[] = ['pending', 'in_progress', 'completed', 'blocked']
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

// ---------- pure helpers ----------

function pad(n: number): string {
  return String(n).padStart(2, '0')
}

/**
 * "00:50" for a time later today, "Sat 14:00" within the week, "Dec 12 14:00"
 * beyond; local time. The raw text if it does not parse.
 */
export function clockTime(iso: string, now: number): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`
  const today = new Date(now)
  if (d.toDateString() === today.toDateString()) return hm
  if (d.getTime() - now < 6 * 86400000) return `${DAYS[d.getDay()]} ${hm}`

  return `${MONTHS[d.getMonth()]} ${d.getDate()} ${hm}`
}

/** When a usage limit still in force resets, as a person reads it; else undefined. */
export function activeLimit(r: TrackerRuntime, now: number): string | undefined {
  if (!r.limitResetsAt) return undefined
  const at = new Date(r.limitResetsAt).getTime()
  if (Number.isNaN(at)) return r.limitResetsAt

  return at > now ? clockTime(r.limitResetsAt, now) : undefined
}

/** "claude-opus-5-5[1m]" -> "Opus 5.5 (1M)"; "opus" -> "Opus"; anything else as given. */
export function modelLabel(id: string): string {
  const wide = /\[1m\]/i.test(id) ? ' (1M)' : ''
  const bare = id
    .replace(/\[[^\]]*\]/g, '')
    .replace(/^.*\//, '')
    .replace(/@.*$/, '') // Vertex: claude-sonnet-4-5@20250929
    .replace(/^(?:(?:us|eu|apac|global)\.)?anthropic\./, '') // Bedrock, with or without a region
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

/** One line of text: a title or note never breaks a pane row or a journal line. */
function oneLine(v: unknown): string | undefined {
  const s = asString(v)

  return s === undefined ? undefined : s.replace(/\s+/g, ' ')
}

function isActive(status: TrackerStatus): boolean {
  return status === 'in_progress' || status === 'blocked'
}

/** Builds one task from loose input, keeping what the previous version knew. */
function toTask(raw: Record<string, unknown>, prev: Map<string, TrackerTask>, now: number): TrackerTask | undefined {
  const title = oneLine(raw.title) ?? oneLine(raw.content) ?? oneLine(raw.subject)
  if (title === undefined) return undefined
  const id = asString(raw.id) ?? slug(title)
  const before = prev.get(id)
  const given = asString(raw.status)
  const status: TrackerStatus = STATUSES.includes(given as TrackerStatus)
    ? (given as TrackerStatus)
    : 'pending'
  const asked = asNumber(raw.progress)
  // A % carries over only from a task that was already under way with one.
  const carried =
    before && isActive(before.status) && !before.isProgressUnknown ? before.progress : undefined
  let progress: number
  let isProgressUnknown = false
  if (status === 'completed') progress = 100
  else if (status === 'pending') progress = 0
  else {
    // An in-progress task never reads 100% until it is marked completed.
    progress = clamp(Math.round(asked ?? carried ?? 0), 0, 99)
    isProgressUnknown = asked === undefined && carried === undefined
  }
  const weight = clamp(Math.round(asNumber(raw.weight) ?? before?.weight ?? 1), 1, 5)
  const note = oneLine(raw.note)

  return stamp(
    before,
    {
      id,
      title,
      status,
      progress,
      weight,
      ...(note ? { note } : {}),
      ...(isProgressUnknown ? { isProgressUnknown } : {}),
    },
    now,
  )
}

/** Carries start, finish and journal times across updates; sets them as status moves. */
function stamp(before: TrackerTask | undefined, task: TrackerTask, now: number): TrackerTask {
  const { startedAt: _s, finishedAt: _f, loggedAt: _l, ...rest } = task
  const startedAt = before?.startedAt ?? (task.status === 'in_progress' ? now : undefined)
  const finishedAt =
    task.status === 'completed' ? (before?.status === 'completed' ? before.finishedAt : now) : undefined
  const loggedAt = before?.loggedAt

  return {
    ...rest,
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(finishedAt !== undefined ? { finishedAt } : {}),
    ...(loggedAt !== undefined ? { loggedAt } : {}),
  }
}

/** Minutes as a person reads them: "<1m", "12m", "1h 05m". */
function duration(ms: number): string {
  const min = Math.floor(ms / 60000)
  if (min < 1) return '<1m'
  if (min < 60) return `${min}m`

  return `${Math.floor(min / 60)}h ${pad(min % 60)}m`
}

/** Working time of a task: its clock stops while the session is paused. */
function spentMs(task: TrackerTask, now: number, pausedAt: number | undefined): number {
  if (task.startedAt === undefined) return 0
  const end = task.finishedAt ?? Math.min(now, pausedAt ?? now)

  return Math.max(0, end - task.startedAt)
}

function taskTime(task: TrackerTask, now: number, pausedAt?: number): string | undefined {
  if (task.startedAt === undefined) return undefined
  const ms = spentMs(task, now, pausedAt)

  // Under a minute says nothing useful: leave the row clean.
  return ms < 60000 ? undefined : duration(ms)
}

/**
 * A rough time left: the pace of the tasks that were timed, applied to the work
 * still to do. Shown only once there is enough to go on (10%+ of the work done
 * on the clock, a minute+ spent).
 */
export function timeLeft(t: Tracker, now: number): string | undefined {
  const total = t.tasks.reduce((sum, task) => sum + task.weight, 0)
  if (total === 0) return undefined
  let spent = 0
  let timedDone = 0
  let done = 0
  for (const task of t.tasks) {
    const share = (task.weight * task.progress) / 100
    done += share
    if (task.startedAt === undefined) continue
    spent += spentMs(task, now, t.pausedAt)
    timedDone += share
  }
  const remaining = total - done
  if (timedDone / total < 0.1 || remaining <= 0 || spent < 60000) return undefined

  return `~${duration((spent / timedDone) * remaining)} left`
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

function isAllDone(t: Tracker): boolean {
  return t.tasks.length > 0 && t.tasks.every(task => task.status === 'completed')
}

/**
 * Completed work over total identified work, weighted by effort. Reads 100
 * only when every task is done: rounding never claims it early.
 */
export function overall(t: Tracker): number {
  const total = t.tasks.reduce((sum, task) => sum + task.weight, 0)
  if (total === 0) return 0
  const done = t.tasks.reduce((sum, task) => sum + (task.weight * task.progress) / 100, 0)
  const pct = Math.round((100 * done) / total)

  return pct >= 100 && !isAllDone(t) ? 99 : pct
}

function heading(t: Tracker): string {
  if (t.tasks.length === 0) return 'NO TASKS YET'
  if (isAllDone(t)) return 'COMPLETE'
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
    const pct = isActive(task.status) && !task.isProgressUnknown ? ` ${task.progress}%` : ''
    const note = task.note ? ` (${task.note})` : ''

    return `${MARK[task.status]} id=${task.id} w=${task.weight}${pct} ${task.title}${note}`
  })
  const blocker = t.blocker ? `\nWaiting on the person: ${t.blocker}` : ''
  const paused = t.isInterrupted ? '\nThe person interrupted the last turn while work was in progress.' : ''

  return `Session progress tracker (${heading(t)}, ${overall(t)}% overall):\n${lines.join('\n')}${blocker}${paused}`
}

// The model and effort stay in the pane: Claude Code's own footer already shows
// the effort, and a status entry with no tasks is noise. `limit` is the reset
// time of a usage limit still in force, as activeLimit gives it.
export function statusLine(t: Tracker, limit?: string): string | undefined {
  if (t.tasks.length === 0) return undefined
  const done = t.tasks.filter(task => task.status === 'completed').length
  const active = t.tasks.find(task => task.status === 'in_progress')
  const now = active ? ` · ${active.title}${active.isProgressUnknown ? '' : ` ${active.progress}%`}` : ''
  const flag = t.blocker ? ' · needs you' : ''
  const until = limit ? ` · usage limit until ${limit}` : ''

  return `◐ ${overall(t)}% · ${done}/${t.tasks.length}${now}${flag}${until}`
}

function isTracker(v: unknown): v is Tracker {
  return (
    v !== null &&
    typeof v === 'object' &&
    Array.isArray((v as Tracker).tasks) &&
    typeof (v as Tracker).updatedAt === 'number'
  )
}

/** Moves the clocks of unfinished tasks on past a pause, so idle time is not counted. */
function resumeClocks(t: Tracker, now: number): Tracker {
  if (t.pausedAt === undefined) return t
  const gap = Math.max(0, now - t.pausedAt)
  const { pausedAt: _p, ...rest } = t

  return {
    ...rest,
    tasks: t.tasks.map(task =>
      task.startedAt !== undefined && task.finishedAt === undefined
        ? { ...task, startedAt: Math.min(now, task.startedAt + gap) }
        : task,
    ),
  }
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

/** Redraws the status line from the tracker and any usage limit still in force. */
async function refreshStatus($: EngineInterface): Promise<void> {
  const t = await read($, tracker)
  const r = await read($, runtime)
  $.ui.status(statusLine(t, activeLimit(r, await $.clock.now())))
}

/**
 * Saves the list under the session's id for a resume. The store lists keys in
 * insertion order and a re-set keeps a key's place, so the current session's key
 * moves to the end before the oldest beyond STORE_KEEP go: a resumed old session
 * is never the one dropped.
 */
async function persist($: EngineInterface, t: Tracker): Promise<void> {
  await refreshStatus($)
  try {
    const key = STORE_PREFIX + (await $.session.id())
    const keys = (await $.store.keys()).filter(k => k.startsWith(STORE_PREFIX))
    if (keys.includes(key) && keys[keys.length - 1] !== key) await $.store.delete(key)
    await $.store.set(key, t)
    const ordered = [...keys.filter(k => k !== key), key]
    for (const old of ordered.slice(0, Math.max(0, ordered.length - STORE_KEEP))) await $.store.delete(old)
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
  let finished: TrackerTask[] = []
  await update($, tracker, t => {
    const next = change(t, now)
    const wasDone = new Set(t.tasks.filter(task => task.status === 'completed').map(task => task.id))
    finished = []
    // Each task's first completion is counted once: a reopened task is not journaled twice.
    const tasks = next.tasks.map(task => {
      if (task.status !== 'completed' || task.loggedAt !== undefined || wasDone.has(task.id)) return task
      const logged = { ...task, loggedAt: now }
      finished.push(logged)

      return logged
    })

    return { ...next, tasks, updatedAt: now }
  })
  const next = await read($, tracker)
  // The pane appears with the first task, not before: an empty one is noise.
  if (before.tasks.length === 0 && next.tasks.length > 0 && !(await read($, collapsed))) void openPane($)
  await persist($, next)
  await alert($, before, next)
  await journal($, finished, now)

  return next
}

/**
 * A desktop alert, only on a change worth leaving the desk for: a new question
 * for the person, or the moment every task is done. Never on routine updates.
 */
async function alert($: EngineInterface, before: Tracker, after: Tracker): Promise<void> {
  let text: string | undefined
  const n = after.tasks.length
  if (after.blocker && after.blocker !== before.blocker) text = `Claude needs you: ${after.blocker}`
  else if (isAllDone(after) && !isAllDone(before)) text = n === 1 ? 'The task is done.' : `All ${n} tasks done.`
  if (text === undefined) return
  try {
    await $.ui.notify(text, { title: 'Claude Code progress' })
  } catch {
    // Notifications off or unavailable: the pane still shows it.
  }
}

/** The plugin's options, read at each load. */
let isJournalOn = false
let isToolOn = true
/** Set by a /clear or a switch to another session: the next prompt looks for its stored list. */
let needsRestore = false
let ticker: { cancel: () => void } | undefined
/** The effort the person's settings name, read once a session starts. */
let settingsEffort: string | undefined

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
 *
 * Several sessions share the file, so each append is a versioned write that
 * retries when another session wrote first, instead of overwriting its lines.
 */
async function journal($: EngineInterface, finished: TrackerTask[], now: number): Promise<void> {
  if (finished.length === 0) return
  try {
    const dir = await journalDir($)
    if (dir === undefined) return
    const d = new Date(now)
    const day = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
    const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`
    const project = (await $.session.cwd()).split(/[\\/]/).filter(Boolean).pop() ?? 'unknown'
    const path = `${dir}/${day}.md`
    const added = finished
      .map(t => {
        const spent = taskTime(t, now)

        return `- ${time} · ${project} · ${t.title}${spent ? ` (${spent})` : ''}`
      })
      .join('\n')
    for (let attempt = 0; attempt < 5; attempt++) {
      const isThere = await $.fs.exists(path)
      const version = isThere ? (await $.fs.stat(path)).version : 0
      const existing = isThere ? await $.fs.read(path) : `# Claude progress journal — ${day}\n\n`
      const text = `${existing.replace(/\n*$/, '\n')}${added}\n`
      if (version === undefined) {
        // Nothing to condition on here: a plain write is the best on offer.
        await $.fs.write(path, text)

        return
      }
      if ((await $.fs.write(path, text, { ifVersion: version })).isSet) return
    }
  } catch {
    // The journal is a nice-to-have: the tracker keeps working without it.
  }
}

/**
 * The effort level the session starts at: CLAUDE_EFFORT where the engine sets
 * it, else the `effortLevel` of the settings files, the most specific winning
 * (user, then the project's shared, then its local settings).
 */
async function startingEffort($: EngineInterface, cwd: string): Promise<string | undefined> {
  try {
    const env = asString(await $.env.get('CLAUDE_EFFORT'))
    if (env) return env
  } catch {
    // No such variable here: try the settings.
  }
  const files: string[] = []
  try {
    const config = await $.env.get('CLAUDE_CONFIG_DIR')
    const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME'))
    const base = config ?? (home ? `${home}/.claude` : undefined)
    if (base !== undefined) files.push(`${base.replace(/[\\/]+$/, '')}/settings.json`)
  } catch {
    // No home known: the project's settings may still say.
  }
  const root = cwd.replace(/[\\/]+$/, '')
  files.push(`${root}/.claude/settings.json`, `${root}/.claude/settings.local.json`)
  let level: string | undefined
  for (const path of files) {
    try {
      if (!(await $.fs.exists(path))) continue
      const found = asString((JSON.parse(await $.fs.read(path)) as { effortLevel?: unknown }).effortLevel)
      if (found) level = found
    } catch {
      // Unreadable or not JSON: the others still count.
    }
  }

  return level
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

/**
 * Brings back the list stored for this session, when the pane has none: a
 * resumed session, or one switched to in this process. Helpers that were running
 * died with the process before, and the time since the last update is a pause.
 */
async function restore($: EngineInterface): Promise<boolean> {
  if ((await read($, tracker)).tasks.length > 0) return false
  try {
    const stored = await $.store.get(STORE_PREFIX + (await $.session.id()))
    if (!isTracker(stored) || stored.tasks.length === 0) return false
    await update($, tracker, () => ({
      ...stored,
      pausedAt: stored.pausedAt ?? stored.updatedAt,
      helpers: (stored.helpers ?? []).map(h =>
        h.status === 'running' ? { ...h, status: 'stopped' as const, finishedAt: stored.updatedAt } : h,
      ),
    }))
    await update($, resync, () => true)

    return true
  } catch {
    // Nothing stored, or the store is unavailable: start empty.
    return false
  }
}

/**
 * Settles helpers whose report never came: the agent list says how they ended;
 * one it no longer knows, past a grace period, is stopped.
 */
async function reconcileHelpers($: EngineInterface, now: number): Promise<void> {
  const running = ((await read($, tracker)).helpers ?? []).filter(h => h.status === 'running')
  if (running.length === 0) return
  let agents: { id: string; status: string }[]
  try {
    agents = await $.agent.list()
  } catch {
    return
  }
  const byId = new Map(agents.map(a => [a.id, a.status]))
  const ended = (h: TrackerHelper): TrackerHelper['status'] | undefined => {
    const status = byId.get(h.id)
    if (status === 'completed') return 'done'
    if (status === 'failed') return 'failed'
    if (status === 'killed') return 'stopped'
    if (status === undefined && now - h.startedAt > HELPER_GRACE_MS) return 'stopped'

    return undefined
  }
  if (!running.some(h => ended(h) !== undefined)) return
  await commit($, prev => ({
    ...prev,
    helpers: (prev.helpers ?? []).map(h => {
      const status = h.status === 'running' ? ended(h) : undefined

      return status ? { ...h, status, finishedAt: now } : h
    }),
  }))
}

/** Once a minute: settle helpers, end an expired usage limit, redraw running clocks. */
async function minute($: EngineInterface): Promise<void> {
  const now = await $.clock.now()
  await reconcileHelpers($, now)
  const r = await read($, runtime)
  if (r.limitResetsAt && activeLimit(r, now) === undefined) {
    await update($, runtime, ({ limitResetsAt: _l, ...rest }) => rest)
    await refreshStatus($)
  }
  const t = await read($, tracker)
  const busy =
    (t.pausedAt === undefined && t.tasks.some(task => task.status === 'in_progress')) ||
    (t.helpers ?? []).some(h => h.status === 'running')
  if (busy) await update($, tick, n => n + 1)
}

/** True when a mirrored task tool may write the list: Claude's own tool has not taken it. */
function isMirrorOwner(t: Tracker): boolean {
  return t.source !== 'tool' || t.tasks.length === 0
}

export const register: Register = (on, options) => {
  const opts = options as { journal?: unknown; instructions?: unknown } | undefined
  isJournalOn = opts?.journal === true
  isToolOn = opts?.instructions !== false

  on('session.start', async ($, e, next) => {
    if (isToolOn) {
      await $.tool.register({
        name: 'update_progress',
        description:
          "Updates the person's live Session Progress pane. Send the full ordered task list every call; see the system prompt's 'Session progress tracker' section.",
        inputSchema: SCHEMA,
        isDeferred: false,
      })
    }
    try {
      await $.command.register({
        name: 'tracker',
        description: 'Session progress pane: /tracker [show|hide|reset]',
        argumentHint: '[show|hide|reset]',
      })
    } catch {
      // A clashing command name must not stop the pane from opening.
    }

    // A resumed session gets its tracker back; a reload keeps $.state already.
    await restore($)
    let model: string | undefined
    try {
      model = await $.session.model()
    } catch {
      // Not known yet: the first model request fills it in.
    }
    settingsEffort = await startingEffort($, e.cwd)
    await update($, runtime, r => {
      const m = r.model ?? model
      const level = r.effort ?? settingsEffort

      return { ...r, ...(m ? { model: m } : {}), ...(level ? { effort: level } : {}) }
    })
    await refreshStatus($)
    if (e.isInteractive && !(await read($, collapsed)) && (await read($, tracker)).tasks.length > 0) void openPane($)
    // A reload runs this again: one timer, never a stack of them.
    ticker?.cancel()
    ticker = $.clock.every(60000, () => {
      void minute($)
    })

    return next(e)
  })

  // A /clear or a switch to another session ends this one in the same process,
  // and no session.start follows: the next session starts from its own list.
  on('session.end', async ($, e, next) => {
    if (e.reason === 'clear' || e.reason === 'resume') {
      const now = await $.clock.now()
      await update($, tracker, () => ({ ...EMPTY, updatedAt: now }))
      await update($, resync, () => false)
      await update($, runtime, ({ contextPercent: _c, ...r }) => r)
      try {
        await $.ui.close({ id: PANE })
      } catch {
        // Already closed.
      }
      $.ui.status(undefined)
      needsRestore = true
    }

    return next(e)
  })

  // Task clocks run only while the session works: idle, or waiting on the
  // person, they stop, and pick up where they were on the next busy spell.
  on('session.state', async ($, e, next) => {
    const t = await read($, tracker)
    if (t.tasks.length > 0) {
      if (e.status === 'busy' && t.pausedAt !== undefined) {
        await commit($, (prev, now) => resumeClocks(prev, now))
      } else if (e.status !== 'busy' && t.pausedAt === undefined && t.tasks.some(task => isActive(task.status))) {
        await commit($, (prev, now) => ({ ...prev, pausedAt: now }))
      }
    }

    return next(e)
  })

  // ---------- model and effort, as the main conversation's requests send them ----------

  on('turn.step', async function* ($, e, next) {
    if (e.agentId === undefined) {
      const was = await read($, runtime)
      // A step often carries no effort (a tool-result step, a model that paces
      // itself): keep what is known rather than blank it or go back to settings.
      const effort = e.effort !== undefined ? String(e.effort) : (was.effort ?? settingsEffort)
      if (was.model !== e.model || was.effort !== effort) {
        await update($, runtime, r => ({ ...r, model: e.model, ...(effort ? { effort } : {}) }))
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
      await refreshStatus($)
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
        await refreshStatus($)
        const t = await read($, tracker)
        if (t.tasks.some(task => task.status === 'in_progress')) {
          try {
            const at = clockTime(resetsAt, await $.clock.now())
            await $.ui.notify(`Usage limit reached: send a prompt after ${at} to continue.`, {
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
      // Claude is at work: any pause is over, and its own tool now owns the list.
      const live = resumeClocks(prev, now)

      return {
        ...live,
        tasks: fromList(input.tasks, live, now),
        ...(blocker ? { blocker } : { blocker: undefined }),
        isInterrupted: false,
        source: 'tool',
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
        label: oneLine(e.description) ?? 'Helper agent',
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
      const status: TrackerHelper['status'] =
        e.status === 'completed' ? 'done' : e.status === 'stopped' ? 'stopped' : 'failed'
      await commit($, (prev, now) => ({
        ...prev,
        helpers: (prev.helpers ?? []).map(h => (h.id === e.agentId ? { ...h, status, finishedAt: now } : h)),
      }))
    }

    return next(e)
  })

  // ---------- mirror Claude Code's own task tools, when the model uses them ----------

  // A subagent's TaskCreate and TaskUpdate write the session's one shared task
  // list, so those are mirrored from any agent; TodoWrite is each agent's own.
  // Once Claude uses update_progress, that list is the pane's and these stand aside.

  on('tool.call', { tool: 'TodoWrite' }, async ($, e, next) => {
    const ran = await next(e)
    if (e.tool === 'TodoWrite' && !e.agentId && !ran.isError && !('deny' in ran && ran.deny)) {
      if (isMirrorOwner(await read($, tracker))) {
        await commit($, (prev, now) => ({
          ...prev,
          tasks: fromList(e.todos, prev, now),
          isInterrupted: false,
          source: 'mirror',
        }))
      }
    }

    return ran
  })

  on('tool.call', { tool: 'TaskCreate' }, async ($, e, next) => {
    const ran = await next(e)
    if (e.tool === 'TaskCreate' && !ran.isError && ran.result) {
      const made = (ran.result as { task?: { id?: string; subject?: string } }).task
      const title = oneLine(made?.subject)
      if (made?.id && title && isMirrorOwner(await read($, tracker))) {
        await commit($, prev => ({
          ...prev,
          source: 'mirror',
          tasks: prev.tasks.some(t => t.id === made.id)
            ? prev.tasks
            : [...prev.tasks, { id: String(made.id), title, status: 'pending', progress: 0, weight: 1 }],
        }))
      }
    }

    return ran
  })

  on('tool.call', { tool: 'TaskUpdate' }, async ($, e, next) => {
    const ran = await next(e)
    if (e.tool === 'TaskUpdate' && !ran.isError && isMirrorOwner(await read($, tracker))) {
      await commit($, (prev, now) => ({
        ...prev,
        isInterrupted: false,
        source: 'mirror',
        tasks:
          e.status === 'deleted'
            ? prev.tasks.filter(t => t.id !== e.taskId)
            : prev.tasks.map(t => {
                if (t.id !== e.taskId) return t
                const status = STATUSES.includes(e.status as TrackerStatus) ? (e.status as TrackerStatus) : t.status
                const progress = status === 'completed' ? 100 : status === 'pending' ? 0 : t.progress
                // These tools never send a %: an open task's is unknown unless one was given before.
                const isProgressUnknown = isActive(status) && (t.isProgressUnknown === true || !isActive(t.status))
                const { isProgressUnknown: _u, ...rest } = t

                return stamp(
                  t,
                  {
                    ...rest,
                    status,
                    progress,
                    title: oneLine(e.subject) ?? t.title,
                    ...(isProgressUnknown ? { isProgressUnknown } : {}),
                  },
                  now,
                )
              }),
      }))
    }

    return ran
  })

  // ---------- keep Claude doing it, and keep it across compaction ----------

  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e)
    if (!isToolOn) return composed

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
    if (needsRestore) {
      needsRestore = false
      if (await restore($)) {
        await refreshStatus($)
        if (!(await read($, collapsed))) void openPane($)
      }
    }
    if (e.command || !(await read($, resync))) return next(e)
    const t = await read($, tracker)
    await update($, resync, () => false)
    if (t.tasks.length === 0) return next(e)
    const how = isToolOn ? ` and keep it updated with ${TOOL}` : ''

    return next({
      ...e,
      context: [
        ...(e.context ?? []),
        `${snapshot(t)}\nThis is the tracker's current state after a compaction or resume: continue from it${how}.`,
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
    if (arg !== '' && arg !== 'show' && arg !== 'expand') {
      return { text: `Unknown option "${arg}". Use /tracker, /tracker hide or /tracker reset.` }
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

    // A long list folds its older finished tasks into one row.
    const finishedOrder = t.tasks
      .filter(task => task.status === 'completed')
      .sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0))
    const folded = new Set(
      t.tasks.length > FOLD_AFTER
        ? finishedOrder.slice(0, Math.max(0, finishedOrder.length - FOLD_KEEP_DONE)).map(task => task.id)
        : [],
    )
    const byId = new Map(t.tasks.map(task => [task.id, task]))
    // A finished helper stays under an open task; under a finished task it goes,
    // and one with no task shows only for a few minutes after it ends.
    const isHelperShown = (h: TrackerHelper) => {
      if (h.status === 'running') return true
      const parent = h.parentId === undefined ? undefined : byId.get(h.parentId)
      if (parent) return parent.status !== 'completed'

      return now - (h.finishedAt ?? h.startedAt) < HELPER_LINGER_MS
    }
    const helperRows = (parentId: string | undefined) =>
      helpers
        .filter(helper =>
          parentId === undefined ? !helper.parentId || !byId.has(helper.parentId) : helper.parentId === parentId,
        )
        .filter(isHelperShown)
        .map(helper => {
          const time = duration((helper.finishedAt ?? now) - helper.startedAt)

          return (
            <Text key={`helper-${helper.id}`} dimColor wrap="truncate-end">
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
          {t.blocker ? <Text color="warning"> · needs you</Text> : null}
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
        {folded.size > 0 && (
          <Text key="folded" dimColor>
            {`${MARK.completed} ${folded.size} earlier task${folded.size === 1 ? '' : 's'} done`}
          </Text>
        )}
        {t.tasks.flatMap(task => {
          if (folded.has(task.id)) return []
          const time = taskTime(task, now, t.pausedAt)
          const note = task.note ? ` · ${task.note}` : ''
          let tail = ''
          if (task.status === 'in_progress') {
            const parts = [task.isProgressUnknown ? undefined : `${task.progress}%`, time].filter(Boolean)
            tail = parts.length > 0 ? ` — ${parts.join(' · ')}` : ''
          } else if (task.status === 'blocked') tail = ' — waiting on you'
          const row =
            task.status === 'completed' ? (
              <Text key={task.id} dimColor wrap="truncate-end">
                {MARK.completed} <Text strikethrough>{task.title}</Text>
                {time ? ` ${time}` : ''}
              </Text>
            ) : (
              <Text
                key={task.id}
                bold={task.status === 'in_progress'}
                dimColor={task.status === 'pending'}
                color={task.status === 'blocked' ? 'warning' : undefined}
                wrap="truncate-end"
              >
                {MARK[task.status]} {task.title}
                {tail}
                {note}
              </Text>
            )

          return [row, ...helperRows(task.id)]
        })}
        {helperRows(undefined)}
        {others.length > 0 && <Text dimColor>{`Agents at work (${others.length}):`}</Text>}
        {others.slice(0, 6).map(a => (
          <Text key={`agent-${a.id}`} dimColor wrap="truncate-end">
            {'    ↳ '}
            {a.label} · {a.status}
          </Text>
        ))}
        {others.length > 6 && <Text dimColor>{`    … and ${others.length - 6} more`}</Text>}
        {limit && (
          <Text bold color="warning">{`Usage limit reached: send a prompt after ${limit} to continue.`}</Text>
        )}
        {t.blocker && (
          <Text bold color="warning" maxLines={2}>
            Needs you: {t.blocker}
          </Text>
        )}
        {t.isInterrupted && <Text color="warning">Paused: the last turn was stopped.</Text>}
      </Box>
    )
  })
}
