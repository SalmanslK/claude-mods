import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { NamerState } from '../types'

const namer = atom({ plugin: 'session-namer', key: 'namer' } as const, { isManual: false } as NamerState, {
  shape: 'namer-1',
})

/** Branches that say nothing about the work: left out of the name. */
const DEFAULT_BRANCHES = new Set(['main', 'master', 'dev', 'develop', 'development', 'qa', 'uat', 'staging', 'trunk'])
const SEP = ' · '
const NAME_MAX = 60
const TAIL_BYTES = 512 * 1024
const HEAD_BYTES = 64 * 1024

function pad(n: number): string {
  return String(n).padStart(2, '0')
}

export function formatStart(ms: number): string {
  const d = new Date(ms)

  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** A name part: one line, no separator dots, at most NAME_MAX characters. */
export function clean(text: string): string {
  const one = text.replace(/\s+/g, ' ').replace(/·/g, '-').trim()

  return one.length <= NAME_MAX ? one : `${one.slice(0, NAME_MAX - 1).trimEnd()}…`
}

export function compose(project: string, name: string, started: string): string {
  return [project, clean(name), started].join(SEP)
}

function baseName(path: string): string {
  const parts = path.split(/[\\/]+/).filter(Boolean)
  const last = parts[parts.length - 1] ?? path
  // A drive root ("D:") reads as its letter.
  return /^[A-Za-z]:$/.test(last) ? last.charAt(0).toUpperCase() : last
}

/** The repository's name (the main one for a worktree), plus a non-default branch. */
async function projectOf($: EngineInterface, cwd: string): Promise<string> {
  try {
    const copy = await $.vcs.detect({ path: cwd })
    if (copy) {
      const name = baseName(copy.mainRoot ?? copy.root)
      const branch = copy.branch ?? undefined
      const isDefault = !branch || DEFAULT_BRANCHES.has(branch) || branch === copy.defaultBranch

      return isDefault ? name : `${name} (${branch})`
    }
  } catch {
    // No version control answer: fall back to the folder's name.
  }

  return baseName(cwd)
}

/** Reads a byte range of the transcript as text; '' when it cannot. */
async function readRange($: EngineInterface, path: string, fromEnd: boolean, bytes: number): Promise<string> {
  try {
    const { size } = await $.fs.stat(path)
    const offset = fromEnd ? Math.max(0, size - bytes) : 0

    return String(await $.fs.read(path, { offset, length: Math.min(bytes, size) }))
  } catch {
    return ''
  }
}

/** Claude's own latest auto-title, from the end of the transcript. */
export function lastAiTitle(tail: string): string | undefined {
  let found: string | undefined
  for (const line of tail.split('\n')) {
    if (!line.includes('"ai-title"')) continue
    try {
      const row = JSON.parse(line) as { type?: string; aiTitle?: string }
      if (row.type === 'ai-title' && row.aiTitle) found = row.aiTitle
    } catch {
      // A line cut by the range: skip it.
    }
  }

  return found
}

/** When the session started: the first timestamp in the transcript. */
export function firstTimestamp(head: string): number | undefined {
  const m = head.match(/"timestamp":"([^"]+)"/)
  const ms = m?.[1] ? Date.parse(m[1]) : NaN

  return Number.isFinite(ms) ? ms : undefined
}

/** A short name for the first prompt, before Claude's auto-title exists. */
async function nameFromPrompt($: EngineInterface, prompt: string): Promise<string> {
  const words = prompt.replace(/\s+/g, ' ').trim().split(' ').slice(0, 6).join(' ')
  try {
    const r = await $.model.complete({
      model: 'haiku',
      prompt: `Write a 3-6 word title for this request. Reply with the title only, no quotes or punctuation at the end.\n\nRequest:\n${prompt.slice(0, 2000)}`,
      maxTokens: 30,
      timeoutMs: 8000,
    })
    if (r.isAnswered && r.text.trim()) return r.text.trim().replace(/^["']|["'.]$/g, '')
  } catch {
    // No model call: the prompt's first words will do.
  }

  return words || 'Untitled'
}

/**
 * The title for this moment, or undefined to leave the session as it is
 * (the person renamed it by hand).
 */
async function titleFor(
  $: EngineInterface,
  e: { cwd: string; transcript_path: string; session_title?: string; prompt?: string },
): Promise<string | undefined> {
  const s = await read($, namer)
  if (s.isManual) return undefined
  // A title that is neither ours nor Claude's auto-title is the person's own.
  const tail = await readRange($, e.transcript_path, true, TAIL_BYTES)
  const ai = lastAiTitle(tail)
  if (s.lastTitle && e.session_title && e.session_title !== s.lastTitle && e.session_title !== ai) {
    await update($, namer, prev => ({ ...prev, isManual: true }))

    return undefined
  }

  const project = s.project ?? (await projectOf($, e.cwd))
  let started = s.started
  if (!started) {
    const head = await readRange($, e.transcript_path, false, HEAD_BYTES)
    started = formatStart(firstTimestamp(head) ?? (await $.clock.now()))
  }
  let name = ai
  let fallbackName = s.fallbackName
  if (!name && e.session_title && e.session_title !== s.lastTitle) name = e.session_title
  if (!name) {
    if (!fallbackName && e.prompt) fallbackName = await nameFromPrompt($, e.prompt)
    name = fallbackName
  }
  if (!name) return undefined
  const title = compose(project, name, started)
  await update($, namer, prev => ({ ...prev, project, started, fallbackName, lastTitle: title }))

  return title
}

export const register: Register = on => {
  on('classic.UserPromptSubmit', async ($, e, next) => {
    const result = await next(e)
    if (e.source && e.source !== 'user' && e.source !== 'sdk') return result
    try {
      const title = await titleFor($, e)
      if (title && title !== e.session_title) return { ...result, sessionTitle: title }
    } catch {
      // Naming must never get in the way of a prompt.
    }

    return result
  }).catch(($, e, next) => next(e))

  // A resumed session gets its name back at once, before the next prompt.
  on('classic.SessionStart', async ($, e, next) => {
    const result = await next(e)
    if (e.source !== 'resume') return result
    try {
      const title = await titleFor($, e)
      if (title && title !== e.session_title) return { ...result, sessionTitle: title }
    } catch {
      // Leave the session's name as it is.
    }

    return result
  }).catch(($, e, next) => next(e))
}
