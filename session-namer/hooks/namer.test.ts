import { expect, mock, test } from 'claude-code/testing'

const START = Date.UTC(2026, 10, 30, 9, 12)

function local(ms: number): string {
  const d = new Date(ms)
  const p = (n: number) => String(n).padStart(2, '0')

  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

function world(on: any, opts: { transcript: string; branch?: string; modelTitle?: string }) {
  mock.clock(on, { now: START + 3600_000 })
  // Stands for the engine beneath: no settings hooks, an empty answer.
  on('classic.UserPromptSubmit', () => ({}) as never)
  on('vcs.detect', () => ({
    vcs: 'git',
    root: 'D:/repos/worktrees/acme-app/wt-x',
    mainRoot: 'D:/repos/acme-app',
    branch: opts.branch ?? 'main',
    defaultBranch: 'main',
    revision: null,
    remote: null,
  }) as never)
  on('fs.stat', () => ({ value: { size: opts.transcript.length } }) as never)
  on('fs.read', () => ({ value: opts.transcript }) as never)
  on('model.complete', () => ({
    value: opts.modelTitle
      ? { isAnswered: true, text: opts.modelTitle, usage: {} }
      : { isAnswered: false, reason: 'aborted', usage: {} },
  }) as never)
}

const head = `{"type":"user","timestamp":"${new Date(START).toISOString()}"}\n`

async function submit($: any, extra: Record<string, unknown>) {
  return $.classic.UserPromptSubmit({
    prompt: 'can you fix the login bug on the invite page please',
    cwd: 'D:/repos/worktrees/acme-app/wt-x',
    transcript_path: 'C:/t/s.jsonl',
    source: 'user',
    ...extra,
  })
}

test('first prompt: project from the main repo, a model-made name, the start time', async ($, on) => {
  world(on, { transcript: head, modelTitle: 'Fix invite login bug' })
  const r = await submit($, {})
  expect(r.sessionTitle).toBe(`acme-app · Fix invite login bug · ${local(START)}`)
})

test('no model: the first words of the prompt stand in', async ($, on) => {
  world(on, { transcript: head })
  const r = await submit($, {})
  expect(r.sessionTitle).toBe(`acme-app · can you fix the login bug · ${local(START)}`)
})

test("a non-default branch is shown; Claude's auto-title replaces the stand-in", async ($, on) => {
  world(on, {
    transcript: `${head}{"type":"ai-title","aiTitle":"Invite page login fix","sessionId":"s"}\n`,
    branch: 'fix/login',
  })
  const r = await submit($, {})
  expect(r.sessionTitle).toBe(`acme-app (fix/login) · Invite page login fix · ${local(START)}`)
})

test('a manual /rename is left alone from then on', async ($, on) => {
  world(on, { transcript: head, modelTitle: 'Fix invite login bug' })
  const first = await submit($, {})
  expect(first.sessionTitle).toBeDefined()
  const second = await submit($, { session_title: 'My own name' })
  expect(second.sessionTitle).toBeUndefined()
  const third = await submit($, { session_title: 'My own name' })
  expect(third.sessionTitle).toBeUndefined()
})
