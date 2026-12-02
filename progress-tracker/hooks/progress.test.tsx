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

function engine(on: any) {
  const clock = mock.clock(on, { now: 1_000_000 })
  opens = 0
  on('command.register', () => ({ value: { command: 'tracker' } }))
  on('tool.register', () => ({ value: { tool: TOOL } }))
  on('ui.open', () => {
    opens += 1

    return { value: { isPlaced: true } }
  })
  on('session.start', (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
  on('tool.call', () => ({ result: {} }))
  on('ui.status', () => ({ value: undefined }))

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
  on('session.stop', (_, e) => ({ isTurnRunning: e.isTurnRunning }) as never)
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
  expect((await ui.find({ type: 'Text', text: /Beta/ }))?.text).toBe('[◐] Beta — 0%')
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
  on('fs.exists', (_, e) => ({ value: (e as { path: string }).path in files }) as never)
  on('fs.read', (_, e) => ({ value: files[(e as { path: string }).path] }) as never)
  on('fs.write', (_, e) => {
    const { path, text } = e as { path: string; text: string }
    files[path] = text

    return { value: undefined } as never
  })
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
  const resetsAt = new Date(Date.now() + 3_600_000).toISOString()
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
  expect((await ui.find({ type: 'Text', text: /Usage limit/ }))?.text).toMatch(/^Usage limit reached: send a prompt after \d{2}:\d{2} to continue\.$/)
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
