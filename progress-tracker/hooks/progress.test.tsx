import { expect, mock, test } from 'claude-code/testing'

const TOOL = 'mcp__progress-tracker__update_progress'

const PANE = {
  plugin: 'progress-tracker',
  component: 'Pane',
  requestId: 'session-progress',
  props: {
    title: 'Session Progress',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 20 },
    view: {},
  },
} as const

const PLAN = [
  { id: 't1', title: 'Inspect UI', status: 'completed' },
  { id: 't2', title: 'Write mod', status: 'completed' },
  { id: 't3', title: 'Add tests', status: 'in_progress', progress: 65 },
  { id: 't4', title: 'Validate', status: 'pending' },
  { id: 't5', title: 'Docs', status: 'pending' },
  { id: 't6', title: 'Ship', status: 'pending' },
]

let opens = 0
let toolRegistrations = 0
let sid = 'sess-1'
let statuses: string[] = []

/** A file system in memory with versions, as $.fs answers them. */
function fakeFs(on: any, files: Record<string, string>, onWrite?: (path: string, ifVersion?: number) => boolean) {
  const versions: Record<string, number> = {}
  // The engine hands hooks native paths: on Windows, with backslashes.
  const norm = (p: string) => p.split('\\').join('/')
  on('fs.exists', (_: unknown, e: { path: string }) => ({ value: norm(e.path) in files }))
  on('fs.read', (_: unknown, e: { path: string }) => ({ value: files[norm(e.path)] }))
  on('fs.stat', (_: unknown, e: { path: string }) => ({
    value: { kind: 'file', size: (files[norm(e.path)] ?? '').length, mtimeMs: 0, isLink: false, version: versions[norm(e.path)] ?? 1 },
  }))
  on('fs.write', (_: unknown, e: { path: string; text: string; ifVersion?: number }) => {
    const path = norm(e.path)
    const current = path in files ? (versions[path] ?? 1) : 0
    if ((onWrite && !onWrite(path, e.ifVersion)) || (e.ifVersion !== undefined && e.ifVersion !== current)) {
      return { value: { isSet: false, version: versions[path] ?? 1 } }
    }
    files[path] = e.text
    versions[path] = (versions[path] ?? 1) + 1

    return { value: e.ifVersion === undefined ? undefined : { isSet: true, version: versions[path] } }
  })

  return versions
}

/** A store in memory that keeps insertion order, as the engine's does. */
function fakeStore(on: any, entries: Record<string, unknown> = {}) {
  const data = new Map<string, unknown>(Object.entries(entries))
  on('store.get', (_: unknown, e: { key: string }) => ({ value: data.get(e.key) }))
  on('store.set', (_: unknown, e: { key: string; value: unknown }) => {
    data.set(e.key, e.value)

    return { value: undefined }
  })
  on('store.delete', (_: unknown, e: { key: string }) => {
    data.delete(e.key)

    return { value: undefined }
  })
  on('store.keys', () => ({ value: [...data.keys()] }))

  return data
}

/** A stored tracker as an earlier session saved it. */
function storedTracker(tasks: { id: string; title: string; status: string; progress?: number }[], extra: object = {}) {
  return {
    tasks: tasks.map(t => ({ weight: 1, progress: t.status === 'completed' ? 100 : 0, ...t })),
    isInterrupted: false,
    updatedAt: 500_000,
    ...extra,
  }
}

function engine(on: any) {
  const clock = mock.clock(on, { now: 1_000_000 })
  opens = 0
  toolRegistrations = 0
  sid = 'sess-1'
  on('session.id', () => ({ value: sid }))
  on('session.end', (_: unknown, e: { sessionId: string }) => ({ sessionId: e.sessionId }))
  on('session.state', (_: unknown, e: { status: string }) => ({ status: e.status }))
  on('session.stop', (_: unknown, e: { isTurnRunning: boolean }) => ({ isTurnRunning: e.isTurnRunning }) as never)
  on('command.register', () => ({ value: { command: 'tracker' } }))
  on('tool.register', () => {
    toolRegistrations += 1

    return { value: { tool: TOOL } }
  })
  on('ui.open', () => {
    opens += 1

    return { value: { isPlaced: true } }
  })
  on('session.start', (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
  on('tool.call', () => ({ result: {} }))
  statuses = []
  on('ui.status', (_: unknown, e: unknown) => {
    statuses.push(JSON.stringify(e ?? null))

    return { value: undefined }
  })

  return clock
}

test('tool updates drive the pane: done, partial, new tasks, overall %', async ($, on) => {
  engine(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const ran = await $.tool.call({ tool: TOOL, tasks: PLAN } as never)
  // (2 + 0.65) / 6 = 44%
  expect(String((ran as { result?: unknown }).result)).toContain('44% overall')

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ type: 'Text', text: /Overall/ }))?.text).toBe('44% Overall')
    expect((await ui.find({ type: 'Text', text: /Add tests/ }))?.text).toBe('[◐] Add tests — 65%')
    expect((await ui.find({ type: 'Text', text: /Inspect UI/ }))?.text).toContain('[x]')
    await ui.unmount()
  }

  // A newly discovered task lowers overall; finishing t3 raises it.
  await $.tool.call({
    tool: TOOL,
    tasks: [...PLAN.slice(0, 2), { ...PLAN[2], status: 'completed' }, ...PLAN.slice(3), { id: 't7', title: 'Fix edge case', status: 'pending' }],
  } as never)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /Overall/ }))?.text).toBe('43% Overall') // 3/7
  expect((await ui.find({ type: 'Text', text: /Fix edge case/ }))?.text).toBe('[ ] Fix edge case')
  await ui.unmount()
})

test('blocker and interruption show without extra headings', async ($, on) => {
  engine(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: TOOL, tasks: PLAN, blocker: 'Which DB should I use?' } as never)
  await $.session.stop({ isTurnRunning: true } as never)

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /Needs you/ }))?.text).toBe('Needs you: Which DB should I use?')
  expect((await ui.find({ type: 'Text', text: /PAUSED/ }))?.text).toContain('PAUSED')
  await ui.unmount()
})

test('hide removes the whole pane; a cell by the prompt keeps the %', async ($, on) => {
  engine(on)
  let closed = 0
  on('ui.close', () => {
    closed++

    return { value: undefined } as never
  })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: TOOL, tasks: PLAN } as never)

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /of 6 done/ }))?.text).toBe('2 of 6 done')
  await ui.press({ key: 'toggle' })
  await ui.unmount()
  expect(closed).toBe(1)

  for (const surface of ['terminal', 'desktop'] as const) {
    const cell = await $.ui.mount({
      plugin: 'progress-tracker',
      surface,
      component: 'BesidePrompt',
      props: { maxColumns: 40 },
    } as never)
    expect((await cell.find({ type: 'Text' }))?.text).toBe('▸ 44% · /tracker')
    await cell.unmount()
  }
})

test('TodoWrite is mirrored into the pane', async ($, on) => {
  engine(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({
    tool: 'TodoWrite',
    todos: [
      { content: 'Alpha', status: 'completed', activeForm: 'Doing alpha' },
      { content: 'Beta', status: 'in_progress', activeForm: 'Doing beta' },
    ],
  })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  // A mirrored tool sends no %: the row shows none rather than a stuck 0%.
  expect((await ui.find({ type: 'Text', text: /Beta/ }))?.text).toBe('[◐] Beta')
  await ui.unmount()
})

test('after compaction the next prompt carries the tracker to the model', async ($, on) => {
  engine(on)
  let seen: readonly string[] = []
  on('session.compact', (_, e) => ({ messages: e.messages }) as never)
  on('prompt.submit', (_: unknown, e: { text: string; context?: readonly string[] }) => {
    seen = e.context ?? []

    return { text: e.text, context: e.context }
  })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: TOOL, tasks: PLAN } as never)
  await $.session.compact({ trigger: 'auto', messages: [{ role: 'user', text: 'hi', toolUses: [] }] } as never)
  await $.prompt.submit({ text: 'continue' } as never)
  expect(seen.join('\n')).toContain('id=t3 w=1 65% Add tests')
})

test('alerts fire only for a new question and when all tasks finish', async ($, on) => {
  engine(on)
  const sent: string[] = []
  on('ui.notify', (_, e) => {
    sent.push(String((e as { text?: unknown }).text))

    return { value: { isSent: true, channel: 'auto' } } as never
  })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: TOOL, tasks: PLAN } as never)
  expect(sent.length).toBe(0)
  await $.tool.call({ tool: TOOL, tasks: PLAN, blocker: 'Which DB?' } as never)
  await $.tool.call({ tool: TOOL, tasks: PLAN, blocker: 'Which DB?' } as never)
  expect(sent).toEqual(['Claude needs you: Which DB?'])
  const done = PLAN.map(t => ({ ...t, status: 'completed' }))
  await $.tool.call({ tool: TOOL, tasks: done, blocker: '' } as never)
  await $.tool.call({ tool: TOOL, tasks: done } as never)
  expect(sent).toEqual(['Claude needs you: Which DB?', 'All 6 tasks done.'])
})

test('time per task and time left use real start and finish times', async ($, on) => {
  const clock = engine(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: TOOL, tasks: [{ id: 'a', title: 'Alpha', status: 'in_progress', progress: 50 }, { id: 'b', title: 'Beta', status: 'pending' }] } as never)
  await clock.advance(10 * 60000)
  await $.tool.call({ tool: TOOL, tasks: [{ id: 'a', title: 'Alpha', status: 'completed' }, { id: 'b', title: 'Beta', status: 'pending' }] } as never)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /Alpha/ }))?.text).toBe('[x] Alpha 10m')
  // 10m spent for 50% done: about 10m left.
  expect((await ui.find({ type: 'Text', text: /left/ }))?.text).toBe('1 of 2 done · ~10m left')
  await ui.unmount()
})

test('a helper agent shows under its task until it reports back', async ($, on) => {
  on('tool.call', { tool: 'Agent' }, () => ({ result: { status: 'async_launched', agentId: 'ag1', description: 'Search code' } }) as never)
  engine(on)
  on('agent.report', (_, e) => ({ text: e.text }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: TOOL, tasks: PLAN } as never)
  await $.tool.call({ tool: 'Agent', description: 'Search code', prompt: 'find it' })
  let ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /Search code/ }))?.text).toBe('    ↳ Search code · running <1m')
  await ui.unmount()
  await $.agent.report({ agentId: 'ag1', subagentType: 'Explore', status: 'completed', text: 'done', provider: { kind: 'builtin' } } as never)
  ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /Search code/ }))?.text).toBe('    ↳ Search code · done <1m')
  await ui.unmount()
})

test('a helper agent cannot overwrite the main task list', async ($, on) => {
  engine(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: TOOL, tasks: PLAN } as never)
  await $.tool.call({ tool: TOOL, agentId: 'ag9', tasks: [{ title: 'Other', status: 'pending' }] } as never)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /Add tests/ }))?.text).toBe('[◐] Add tests — 65%')
  expect(await ui.find({ type: 'Text', text: /Other/ })).toBeUndefined()
  await ui.unmount()
})

test('finished tasks are written to the private journal, once each', { options: { journal: true } }, async ($, on) => {
  engine(on)
  const files: Record<string, string> = {}
  const env: Record<string, string> = { CLAUDE_CONFIG_DIR: 'C:/cfg-secondary', USERPROFILE: 'C:/Users/me' }
  on('env.get', (_, e) => ({ value: env[(e as { name: string }).name] }) as never)
  on('session.cwd', () => ({ value: 'D:/repos/Acme' }) as never)
  fakeFs(on, files)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: TOOL, tasks: PLAN } as never)
  await $.tool.call({ tool: TOOL, tasks: PLAN } as never)
  const [path] = Object.keys(files)
  expect(String(path).split('\\').join('/')).toMatch(/^C:\/Users\/me\/\.claude\/progress-journal\/\d{4}-\d{2}-\d{2}\.md$/)
  const lines = (files[path ?? ''] ?? '').split('\n').filter(l => l.startsWith('- '))
  expect(lines.length).toBe(2)
  expect(lines[0]).toMatch(/^- \d{2}:\d{2} · Acme · Inspect UI$/)
})

test('the pane and status line show the model and effort the main loop sends', async ($, on) => {
  engine(on)
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('turn.step', async function* (_: unknown, e: { turnId: string; index: number }) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: null } as never
  })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const step = $.turn.step({ turnId: 't', index: 0, model: 'claude-sonnet-5-5[1m]', effort: 'xhigh', messageCount: 1 } as never)
  for await (const _ of step as AsyncIterable<unknown>) {
    // drain
  }
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /effort/ }))?.text).toBe('Sonnet 5.5 (1M) · xhigh effort')
})

test('a step without effort keeps the level already known', async ($, on) => {
  engine(on)
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('turn.step', async function* (_: unknown, e: { turnId: string; index: number }) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: null } as never
  })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  for (const step of [
    { index: 0, effort: 'high' },
    { index: 1 },
  ]) {
    for await (const _ of $.turn.step({ turnId: 't', model: 'claude-opus-5-5', messageCount: 1, ...step } as never) as AsyncIterable<unknown>) {
      // drain
    }
  }
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /effort/ }))?.text).toBe('Opus 5.5 · high effort')
})

const STEP_DONE = async function* (_: unknown, e: { turnId: string; index: number }) {
  return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: null } as never
}

async function drain(stream: unknown): Promise<void> {
  for await (const _ of stream as AsyncIterable<unknown>) {
    // drain
  }
}

test('the pane waits for the first task instead of opening empty', async ($, on) => {
  engine(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect(opens).toBe(0)
  await $.tool.call({ tool: TOOL, tasks: PLAN } as never)
  expect(opens).toBeGreaterThan(0)
})

test('the context figure follows the last response and warns near the limit', async ($, on) => {
  engine(on)
  let percent = 41
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.usage', () => ({ value: { startedAt: 0, context: { window: 200000, percent }, rateLimits: [] } }) as never)
  on('turn.step', STEP_DONE)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await drain($.turn.step({ turnId: 't', index: 0, model: 'claude-opus-5-5', effort: 'high', messageCount: 1 } as never))
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /context/ }))?.text).toBe('Opus 5.5 · high effort · context 41%')
  await ui.unmount()
  percent = 86
  await drain($.turn.step({ turnId: 't', index: 1, model: 'claude-opus-5-5', effort: 'high', messageCount: 3 } as never))
  const again = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await again.find({ type: 'Text', text: /context/ }))?.text).toBe('Opus 5.5 · high effort · context 86% (compact soon)')
})

test('a turn stopped by a full usage window shows the pause until the next turn', async ($, on) => {
  engine(on)
  const resetsAt = new Date(1_000_000 + 3_600_000).toISOString()
  on('session.usage', () => ({
    value: { startedAt: 0, context: { window: 200000 }, rateLimits: [{ kind: 'five_hour', percentUsed: 100, resetsAt }] },
  }) as never)
  on('turn.complete', (_: unknown, e: { answer: string }) => ({ text: e.answer }) as never)
  on('turn.start', (_: unknown, e: { turnId: string }) => ({ turnId: e.turnId }) as never)
  on('ui.notify', () => ({ value: { isSent: true, channel: 'terminal_bell' } }) as never)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: TOOL, tasks: PLAN } as never)
  await $.turn.complete({ turnId: 't', reason: 'error', answer: '', durationMs: 1, isAborted: false } as never)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /Usage limit/ }))?.text).toMatch(/^Usage limit reached: send a prompt after (?:\w{3} )?\d{2}:\d{2} to continue\.$/)
  await ui.unmount()
  await $.turn.start({ turnId: 't2', text: 'go on' } as never)
  const after = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await after.find({ type: 'Text', text: /Usage limit/ })).toBeUndefined()
})

test('agents at work that no task shows are listed', async ($, on) => {
  engine(on)
  on('agent.list', () => ({
    value: [
      { id: 'a1', description: 'Search the docs', type: 'Explore', status: 'running', kind: 'local_agent', taskStatus: 'running', label: 'x', startTime: 0, cwd: '/' },
      { id: 'a2', description: 'Old job', type: 'Explore', status: 'completed', kind: 'local_agent', taskStatus: 'completed', label: 'x', startTime: 0, cwd: '/' },
    ],
  }) as never)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: TOOL, tasks: PLAN } as never)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /Agents at work/ }))?.text).toBe('Agents at work (1):')
  expect((await ui.find({ type: 'Text', text: /Search the docs/ }))?.text).toBe('    ↳ Search the docs · running')
  expect(await ui.find({ type: 'Text', text: /Old job/ })).toBeUndefined()
})

test('the journal is off unless the person turns it on', async ($, on) => {
  engine(on)
  let writes = 0
  on('env.get', (_, e) => ({ value: (e as { name: string }).name === 'USERPROFILE' ? 'C:/Users/me' : undefined }) as never)
  on('fs.exists', () => ({ value: false }) as never)
  on('fs.write', () => {
    writes += 1

    return { value: undefined } as never
  })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: TOOL, tasks: PLAN } as never)
  expect(writes).toBe(0)
})

// ---------- fixes from the review ----------

test('the store keeps a resumed old session when it drops the oldest lists', async ($, on) => {
  engine(on)
  const entries: Record<string, unknown> = { 'session:old': storedTracker([{ id: 'a', title: 'Old work', status: 'pending' }]) }
  for (let i = 0; i < 30; i++) entries[`session:s${i}`] = storedTracker([{ id: 'x', title: 'X', status: 'pending' }])
  const data = fakeStore(on, entries)
  sid = 'old'
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: TOOL, tasks: PLAN } as never)
  expect(data.has('session:old')).toBe(true)
  expect(data.size).toBe(30)
  expect([...data.keys()].pop()).toBe('session:old')
  expect(data.has('session:s0')).toBe(false)
})

test('a resumed session gets its list back, its old helpers marked stopped', async ($, on) => {
  engine(on)
  fakeStore(on, {
    'session:sess-1': storedTracker(PLAN, {
      helpers: [{ id: 'h1', label: 'Search code', parentId: 't3', status: 'running', startedAt: 400_000 }],
    }),
  })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /Add tests/ }))?.text).toBe('[◐] Add tests — 65%')
  expect((await ui.find({ type: 'Text', text: /Search code/ }))?.text).toContain('Search code · stopped')
  await ui.unmount()
})

test('/clear starts the next session empty, and a switched-to session gets its own list', async ($, on) => {
  engine(on)
  fakeStore(on, { 'session:two': storedTracker([{ id: 'x', title: 'Other work', status: 'pending' }]) })
  on('ui.close', () => ({ value: undefined }) as never)
  on('prompt.submit', (_: unknown, e: { text: string; context?: readonly string[] }) => ({ text: e.text, context: e.context }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: TOOL, tasks: PLAN } as never)
  await $.session.end({ reason: 'clear', sessionId: 'sess-1', resume: {} } as never)
  let ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /NO TASKS/ }))?.text).toBe('NO TASKS YET')
  await ui.unmount()
  sid = 'two'
  await $.prompt.submit({ text: 'hi' } as never)
  ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /Other work/ }))?.text).toBe('[ ] Other work')
  await ui.unmount()
})

test('effort set in the session wins over settings when a step carries none', async ($, on) => {
  engine(on)
  mock.env(on, { USERPROFILE: 'C:/u' })
  fakeFs(on, { 'C:/u/.claude/settings.json': '{"effortLevel":"low"}' })
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('turn.step', STEP_DONE)
  await $.session.start({ cwd: 'D:/proj', surface: 'terminal', isInteractive: true })
  let ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /effort/ }))?.text).toBe('Opus 5.5 · low effort')
  await ui.unmount()
  await drain($.turn.step({ turnId: 't', index: 0, model: 'claude-opus-5-5', effort: 'xhigh', messageCount: 1 } as never))
  await drain($.turn.step({ turnId: 't', index: 1, model: 'claude-opus-5-5', messageCount: 2 } as never))
  ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /effort/ }))?.text).toBe('Opus 5.5 · xhigh effort')
  await ui.unmount()
})

test('the project settings name the effort over the user settings', async ($, on) => {
  engine(on)
  mock.env(on, { USERPROFILE: 'C:/u' })
  fakeFs(on, {
    'C:/u/.claude/settings.json': '{"effortLevel":"low"}',
    'D:/proj/.claude/settings.local.json': '{"effortLevel":"high"}',
  })
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  await $.session.start({ cwd: 'D:/proj', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /effort/ }))?.text).toBe('Opus 5.5 · high effort')
})

test('a change of model keeps the context figure', async ($, on) => {
  engine(on)
  let reads = 0
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.usage', () => {
    reads += 1
    if (reads > 1) throw new Error('no reading')

    return { value: { startedAt: 0, context: { window: 200000, percent: 41 }, rateLimits: [] } } as never
  })
  on('turn.step', STEP_DONE)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await drain($.turn.step({ turnId: 't', index: 0, model: 'claude-opus-5-5', effort: 'high', messageCount: 1 } as never))
  await drain($.turn.step({ turnId: 't', index: 1, model: 'claude-sonnet-5-5', effort: 'high', messageCount: 2 } as never))
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /effort/ }))?.text).toBe('Sonnet 5.5 · high effort · context 41%')
})

test('the status line keeps the usage limit through later updates; a far reset names its day', async ($, on) => {
  engine(on)
  const resetsAt = new Date(1_000_000 + 3 * 86400000).toISOString()
  on('session.usage', () => ({
    value: { startedAt: 0, context: { window: 200000 }, rateLimits: [{ kind: 'seven_day', percentUsed: 100, resetsAt }] },
  }) as never)
  on('turn.complete', (_: unknown, e: { answer: string }) => ({ text: e.answer }) as never)
  on('ui.notify', () => ({ value: { isSent: true, channel: 'auto' } }) as never)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: TOOL, tasks: PLAN } as never)
  await $.turn.complete({ turnId: 't', reason: 'error', answer: '', durationMs: 1, isAborted: false } as never)
  await $.session.stop({ isTurnRunning: true } as never)
  expect(statuses[statuses.length - 1]).toMatch(/usage limit until [A-Z][a-z]{2} \d{2}:\d{2}/)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /Usage limit/ }))?.text).toMatch(/after [A-Z][a-z]{2} \d{2}:\d{2} to continue/)
})

test('a helper whose report never comes is marked stopped', async ($, on) => {
  on('tool.call', { tool: 'Agent' }, () => ({ result: { status: 'async_launched', agentId: 'ag1', description: 'Search code' } }) as never)
  const clock = engine(on)
  on('agent.list', () => ({ value: [] }) as never)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: TOOL, tasks: PLAN } as never)
  await $.tool.call({ tool: 'Agent', description: 'Search code', prompt: 'find it' })
  await clock.advance(3 * 60000)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /Search code/ }))?.text).toContain('Search code · stopped')
})

test('journal appends keep another session\'s lines and log a reopened task once', { options: { journal: true } }, async ($, on) => {
  engine(on)
  const files: Record<string, string> = {}
  let raced = false
  mock.env(on, { USERPROFILE: 'C:/Users/me' })
  on('session.cwd', () => ({ value: 'D:/repos/Acme' }) as never)
  // Another session appends between this one's read and write, once.
  fakeFs(on, files, (path, ifVersion) => {
    if (raced || ifVersion === undefined || !path.includes('progress-journal')) return true
    raced = true
    files[path] = `${files[path] ?? '# x\n\n'}- 09:00 · Other · Their task\n`

    return false
  })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: TOOL, tasks: PLAN } as never)
  const reopened = PLAN.map(t => (t.id === 't1' ? { ...t, status: 'in_progress' } : t))
  await $.tool.call({ tool: TOOL, tasks: reopened } as never)
  await $.tool.call({ tool: TOOL, tasks: PLAN } as never)
  const path = Object.keys(files).find(k => k.includes('progress-journal')) ?? ''
  const lines = (files[path] ?? '').split('\n').filter(l => l.startsWith('- '))
  expect(lines.some(l => l.includes('Their task'))).toBe(true)
  expect(lines.filter(l => l.includes('Inspect UI')).length).toBe(1)
  expect(lines.length).toBe(3)
})

test('overall never reads 100% while a task is open', async ($, on) => {
  engine(on)
  const tasks = Array.from({ length: 200 }, (_, i) => ({ id: `k${i}`, title: `Task ${i}`, status: i === 199 ? 'pending' : 'completed' }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: TOOL, tasks } as never)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /Overall/ }))?.text).toBe('99% Overall')
})

test('a long list folds its older finished tasks into one row', async ($, on) => {
  engine(on)
  const tasks = Array.from({ length: 12 }, (_, i) => ({ id: `k${i}`, title: `Step ${i}`, status: i < 8 ? 'completed' : 'pending' }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: TOOL, tasks } as never)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /earlier/ }))?.text).toBe('[x] 6 earlier tasks done')
  expect(await ui.find({ type: 'Text', text: /Step 0$/ })).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: /Step 7/ }))?.text).toContain('[x]')
})

test('idle time does not count toward a task', async ($, on) => {
  const clock = engine(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.session.state({ status: 'busy' } as never)
  await $.tool.call({ tool: TOOL, tasks: [{ id: 'a', title: 'Alpha', status: 'in_progress', progress: 50 }] } as never)
  await clock.advance(2 * 60000)
  await $.session.state({ status: 'idle' } as never)
  await clock.advance(60 * 60000)
  let ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /Alpha/ }))?.text).toBe('[◐] Alpha — 50% · 2m')
  await ui.unmount()
  await $.session.state({ status: 'busy' } as never)
  await clock.advance(3 * 60000)
  ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /Alpha/ }))?.text).toBe('[◐] Alpha — 50% · 5m')
})

test('time left is not skewed by tasks finished off the clock', async ($, on) => {
  const clock = engine(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({
    tool: TOOL,
    tasks: [
      { id: 'z', title: 'Done before', status: 'completed' },
      { id: 'a', title: 'Alpha', status: 'in_progress', progress: 50 },
      { id: 'b', title: 'Beta', status: 'pending' },
    ],
  } as never)
  await clock.advance(10 * 60000)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  // Alpha's pace: 10m per half task; 1.5 tasks left is 30m.
  expect((await ui.find({ type: 'Text', text: /left/ }))?.text).toBe('1 of 3 done · ~30m left')
})

test('titles stay on one line; notes and the blocker show; one task reads as one', async ($, on) => {
  engine(on)
  const sent: string[] = []
  on('ui.notify', (_, e) => {
    sent.push(String((e as { text?: unknown }).text))

    return { value: { isSent: true, channel: 'auto' } } as never
  })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({
    tool: TOOL,
    tasks: [
      { id: 'a', title: 'Fix\nthe   bug', status: 'pending' },
      { id: 'd', title: 'Deploy', status: 'blocked', note: 'needs\ncredentials' },
    ],
    blocker: 'Which host?',
  } as never)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /Fix/ }))?.text).toBe('[ ] Fix the bug')
  expect((await ui.find({ type: 'Text', text: /Deploy/ }))?.text).toBe('[!] Deploy — waiting on you · needs credentials')
  expect((await ui.find({ type: 'Text', text: /Needs you/ }))?.text).toBe('Needs you: Which host?')
  await ui.unmount()
  await $.tool.call({ tool: TOOL, tasks: [{ id: 'a', title: 'Fix the bug', status: 'completed' }], blocker: '' } as never)
  expect(sent[sent.length - 1]).toBe('The task is done.')
})

test('/tracker answers an unknown option with its usage', async ($, on) => {
  engine(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const res = await $.command.run({ command: 'tracker', args: 'bogus' } as never)
  expect(String((res as { text?: unknown }).text)).toContain('Use /tracker, /tracker hide or /tracker reset')
})

test('with Claude\'s instructions off there is no tool and no prompt section', { options: { instructions: false } }, async ($, on) => {
  engine(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect(toolRegistrations).toBe(0)
})

test('once update_progress owns the list, TodoWrite does not replace it', async ($, on) => {
  engine(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: TOOL, tasks: PLAN } as never)
  await $.tool.call({ tool: 'TodoWrite', todos: [{ content: 'Other', status: 'pending', activeForm: 'x' }] })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /Add tests/ }))?.text).toBe('[◐] Add tests — 65%')
  expect(await ui.find({ type: 'Text', text: /Other/ })).toBeUndefined()
})

test('TaskCreate and TaskUpdate are mirrored: start, delete, finish', async ($, on) => {
  let n = 0
  on('tool.call', { tool: 'TaskCreate' }, (_: unknown, e: { subject: string }) => ({ result: { task: { id: String(++n), subject: e.subject } } }) as never)
  engine(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'TaskCreate', subject: 'Alpha', description: 'a' } as never)
  await $.tool.call({ tool: 'TaskCreate', subject: 'Beta', description: 'b' } as never)
  await $.tool.call({ tool: 'TaskUpdate', taskId: '1', status: 'in_progress' } as never)
  await $.tool.call({ tool: 'TaskUpdate', taskId: '2', status: 'deleted' } as never)
  let ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /Alpha/ }))?.text).toBe('[◐] Alpha')
  expect(await ui.find({ type: 'Text', text: /Beta/ })).toBeUndefined()
  await ui.unmount()
  await $.tool.call({ tool: 'TaskUpdate', taskId: '1', status: 'completed' } as never)
  ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /Alpha/ }))?.text).toBe('[x] Alpha')
})

test('model names from Bedrock and Vertex read plainly', async ($, on) => {
  engine(on)
  on('turn.step', STEP_DONE)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  for (const [id, label] of [
    ['anthropic.claude-opus-5-5-v1:0', 'Opus 5.5'],
    ['us.anthropic.claude-sonnet-5-5-20260101-v1:0', 'Sonnet 5.5'],
    ['claude-haiku-5-5@20260101', 'Haiku 5.5'],
  ] as const) {
    await drain($.turn.step({ turnId: 't', index: 0, model: id, effort: 'high', messageCount: 1 } as never))
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    expect((await ui.find({ type: 'Text', text: /effort/ }))?.text).toBe(`${label} · high effort`)
    await ui.unmount()
  }
})
