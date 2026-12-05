export type TrackerStatus = 'pending' | 'in_progress' | 'completed' | 'blocked'

export type TrackerTask = {
  id: string
  title: string
  status: TrackerStatus
  /** 0-100; meaningful for in_progress, 100 for completed. */
  progress: number
  /** Relative effort, 1-5; overall % is weighted by it. */
  weight: number
  note?: string
  /** When it first went in_progress (ms since epoch). */
  startedAt?: number
  /** When it was marked completed (ms since epoch). */
  finishedAt?: number
  /** True while in progress with no % given (mirrored tools never send one). */
  isProgressUnknown?: boolean
  /** When its first completion was counted (and journaled); a reopened task is not counted twice. */
  loggedAt?: number
}

/** A helper agent Claude started, shown under the task it was working on. */
export type TrackerHelper = {
  id: string
  label: string
  parentId?: string
  status: 'running' | 'done' | 'failed' | 'stopped'
  startedAt: number
  finishedAt?: number
}

export type Tracker = {
  tasks: TrackerTask[]
  helpers?: TrackerHelper[]
  /** Something waiting on the person's input; absent when nothing is. */
  blocker?: string
  /** True after the person stopped a turn while a task was in progress. */
  isInterrupted: boolean
  /** Set while the session sits idle or waits on the person: task clocks stop. */
  pausedAt?: number
  /** Who owns the list: Claude's update_progress tool, or a mirrored TodoWrite/task tool. */
  source?: 'tool' | 'mirror'
  updatedAt: number
}

/** The main conversation's model and effort, as its last request sent them. */
export type TrackerRuntime = {
  model?: string
  effort?: string
  /** How full the context window is, 0-100, after the main loop's last response. */
  contextPercent?: number
  /** Set while a usage limit stopped the work: when it resets (ISO 8601). */
  limitResetsAt?: string
}

declare module 'claude-code' {
  interface PluginState {
    'progress-tracker': {
      tracker: Shaped<Tracker>
      isCollapsed: boolean
      needsResync: boolean
      /** Bumped each minute while work runs, so elapsed times redraw. */
      tick: number
      runtime: TrackerRuntime
    }
  }
}
