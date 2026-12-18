// Tests of the mod itself: events go through its hooks, and the stubs below
// stand for Claude Code (files, processes, the clock, the prompt queue).
import { expect, mock, test } from 'claude-code/testing'

import { OWNER_VERSION, templates } from '../hooks/core'

const ROOT = '/proj'
const SID = 'sess-1'
const DIR = `${ROOT}/.persist/${SID}`
const T0 = 1_800_000_000_000

type Opts = {
  // The usage windows the session reports.
  limits?: { kind: string; percentUsed: number; resetsAt?: string }[]
  // Something that happens while check.sh is running.
  duringCheck?: () => void
  // Why this session draws no pane, when it draws none.
  noPane?: string
  // Command names another command already holds in this session.
  taken?: string[]
  check?: { rc: number; out: string }
  agents?: { type: string; status: string }[]
  fail?: boolean
  // True where a surface draws rows in the transcript (an interactive terminal).
  rows?: boolean
}

// One fake machine: a file map, a check script whose result the test sets,
// and lists of everything the mod sent or showed.
function world(on: any, opts: Opts = {}) {
  const files = new Map<string, string>()
  const sent: string[] = []
  const toasts: string[] = []
  const logs: string[] = []
  const notified: string[] = []
  const consents: string[] = []
  const placed: string[] = []
  const status: (string | undefined)[] = []
  const w = {
    files,
    sent,
    toasts,
    logs,
    notified,
    consents,
    placed,
    status,
    check: opts.check ?? { rc: 1, out: 'FAIL: 2 tests' },
    agents: opts.agents ?? [],
    checkRuns: 0,
    commands: [] as string[],
    opened: 0,
    drop: undefined as string | undefined,
    clock: mock.clock(on, { now: T0 }),
    state: () => JSON.parse(files.get(`${DIR}/state.json`) ?? 'null'),
    setState: (patch: Record<string, unknown>) => {
      files.set(`${DIR}/state.json`, JSON.stringify({ ...JSON.parse(files.get(`${DIR}/state.json`)!), ...patch }))
    },
  }

  on('session.start', (_: unknown, e: any) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: SID }))
  on('session.root', () => ({ value: ROOT }))
  on('command.register', (_: unknown, e: any) => {
    if ((opts.taken ?? []).includes(e.name)) return { deny: `"/${e.name}" refused: it is the built-in /${e.name}` }
    w.commands.push(e.name)
    return { value: undefined }
  })
  on('tool.register', () => ({ value: undefined }))
  on('agent.list', () => ({ value: w.agents }))
  on('session.usage', () => ({ value: { startedAt: 0, context: {}, rateLimits: opts.limits ?? [] } }))
  on('fs.exists', (_: unknown, e: any) => ({ value: files.has(e.path) }))
  on('fs.read', (_: unknown, e: any) => (files.has(e.path) ? { value: files.get(e.path) } : { deny: 'ENOENT' }))
  on('fs.write', (_: unknown, e: any) => {
    files.set(e.path, e.text)
    return { value: undefined }
  })
  on('fs.rename', (_: unknown, e: any) => {
    files.set(e.to, files.get(e.from) ?? '')
    files.delete(e.from)
    return { value: undefined }
  })
  on('fs.list', () => ({ value: [] }))
  on('process.run', (_: unknown, e: any) => {
    if (e.argv[0] === 'git') return { value: { exitCode: 128, stdout: '', stderr: 'not a repository' } }
    w.checkRuns += 1
    opts.duringCheck?.()
    if (opts.fail) return { deny: 'persist: $.process.run(bash) aborted: still running after 600000ms' }
    return { value: { exitCode: w.check.rc, stdout: w.check.out + '\n', stderr: '' } }
  })
  on('prompt.submit', (_: unknown, e: any) => {
    if (w.drop !== undefined) return { drop: w.drop }
    if (e.consent !== undefined) consents.push(e.consent)
    sent.push(e.text)
    return { text: e.text }
  })
  on('turn.start', (_: unknown, e: any) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))
  on('session.end', (_: unknown, e: any) => ({ sessionId: e.sessionId }))
  on('tool.call', () => ({ result: 'beneath' }))
  on('ui.open', () => {
    w.opened += 1
    return { value: opts.noPane === undefined ? { isPlaced: true } : { isPlaced: false, reason: opts.noPane } }
  })
  on('ui.place', (_: unknown, e: any) => {
    if (!opts.rows) return { value: { isPlaced: false, reason: 'no attached surface draws placed rows yet' } }
    placed.push(e.id)
    return { value: { isPlaced: true, requestId: e.id } }
  })
  on('ui.status', (_: unknown, e: any) => {
    status.push(e.text)
    return { value: undefined }
  })
  on('ui.toast', (_: unknown, e: any) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('ui.log', (_: unknown, e: any) => {
    logs.push(e.text)
    return { value: undefined }
  })
  on('ui.notify', (_: unknown, e: any) => {
    notified.push(e.text)
    return { value: { isSent: true, channel: 'terminal_bell' } }
  })
  return w
}

const start = ($: any) => $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })

// Fire /do as the engine does. `typed` is the person's own Enter at the
// prompt; without it the command comes from an SDK host.
const persist = ($: any, args: string, typed = false) =>
  $.command.run({
    command: 'do',
    args,
    origin: { kind: typed ? 'composer' : 'sdk' },
    presentation: { isFullscreen: true, columns: 160 },
  })

const turnEnds = ($: any, over: Record<string, unknown> = {}) =>
  $.turn.complete({ turnId: 't1', reason: 'answer', answer: 'done for now', durationMs: 10, isAborted: false, ...over })

// Arm a goal and let the setup prompt go out; the check is written as real.
async function armed($: any, w: ReturnType<typeof world>, args = 'make the suite green for 2h max 10 turns') {
  await start($)
  const answer = await $.command.run({ command: 'do', args })
  await w.clock.advance(60)
  w.files.set(`${DIR}/check.sh`, '#!/bin/bash\nnpm test\n')
  return answer
}

const PANE = {
  plugin: 'persist-mod',
  component: 'Pane',
  requestId: 'persist',
  viewport: { columns: 120, rows: 40 },
  props: {
    title: 'persist',
    isFocused: false,
    bodyColumns: 48,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 30 },
    view: {},
  },
} as const

test('/do <objective> writes the state folder and hands the setup to Claude', async ($, on) => {
  const w = world(on)
  await start($)
  const answer = await persist($, 'make the suite green for 2h max 10 turns')

  expect(answer.text).toStartWith('armed: make the suite green')
  expect(answer.text).toContain('2h 00m, 10 turns')
  const s = w.state()
  expect(s.status).toBe('active')
  expect(s.deadline).toBe(T0 / 1000 + 7200)
  expect(s.max_turns).toBe(10)
  expect(s.owner_version).toBe(OWNER_VERSION)
  expect(w.files.get(`${DIR}/GOAL.md`)).toBe(templates.goal)
  expect(w.files.get(`${DIR}/PROGRESS.md`)).toBe(templates.progress)
  expect(w.files.get(`${DIR}/check.sh`)).toBe(templates.check)
  expect(w.files.get(`${DIR}/hook.log`)).toContain(' armed turn=0 rc=- agents=[]')

  // The prompt leaves once the command's hook has returned.
  expect(w.sent).toHaveLength(0)
  await w.clock.advance(60)
  expect(w.sent).toHaveLength(1)
  // The prompt is two lines; the objective and the rules come from the brief.
  expect(w.sent[0]).toStartWith('persist: goal armed. Limits: 2h 00m, 10 turns. Call the mcp__persist-mod__brief tool now')
  expect(w.sent[0]!.split('\n')).toHaveLength(2)
  const brief = await $.tool.call({ tool: 'mcp__persist-mod__brief' })
  expect(brief.result).toContain('<objective>\nmake the suite green\n</objective>')
  expect(brief.result).toContain(`${DIR}/check.sh`)
  expect(brief.result).toContain('Limits: 2h 00m, 10 turns.')
})

test('the brief tool with no goal says so', async ($, on) => {
  world(on)
  await start($)
  const brief = await $.tool.call({ tool: 'mcp__persist-mod__brief' })
  expect(brief.result).toBe('persist: no goal in this session.')
})

// A typed command may send its first prompt as the person's own act, and a
// session that will not take it from inside the command gets it from a timer.
// Either way the setup goes out exactly once.
test('the command is /do', async ($, on) => {
  const w = world(on)
  await start($)
  expect(w.commands).toEqual(['do'])
  expect(w.logs).toHaveLength(0)
})

test('where /do is taken the command is /persist-mod, and the messages say so', async ($, on) => {
  const w = world(on, { taken: ['do'] })
  await start($)
  expect(w.commands).toEqual(['persist-mod'])
  expect(w.logs[0]).toStartWith('/do is taken in this session, so the command is /persist-mod.')

  const run = (args: string) =>
    $.command.run({
      command: 'persist-mod',
      args,
      origin: { kind: 'sdk' },
      presentation: { isFullscreen: true, columns: 160 },
    })
  expect((await run('help')).text).toContain('/persist-mod <objective>')
  expect((await run('status')).text).toBe('no goal for this session. Start one with /persist-mod <objective>')

  const armedText = await run('make the suite green for 2h')
  expect(armedText.text).toStartWith('armed: make the suite green')
  await w.clock.advance(7200 * 1000)
  const result = await turnEnds($)
  expect(result.text).toContain('To go on: /persist-mod extend')
})

test('a typed /do delivers the setup exactly once', async ($, on) => {
  const w = world(on)
  await start($)
  await persist($, 'make the suite green for 2h', true)
  await w.clock.advance(60)
  await w.clock.advance(5000)
  expect(w.sent).toHaveLength(1)
  expect(w.sent[0]).toStartWith('persist: goal armed.')
})

test('a new goal keeps the old one under history', async ($, on) => {
  const w = world(on)
  await armed($, w)
  w.files.set(`${DIR}/GOAL.md`, '# Goal\n\n## Objective\nold one\n')
  await w.clock.advance(5000)
  await persist($, 'off')
  await persist($, 'a second goal')

  const kept = [...w.files.keys()].filter(path => path.startsWith(`${DIR}/history/`))
  expect(kept.some(path => path.endsWith('/GOAL.md'))).toBe(true)
  expect(kept.some(path => path.endsWith('/state.json'))).toBe(true)
  expect(w.files.get(`${DIR}/GOAL.md`)).toBe(templates.goal)
  expect(w.state().objective).toBe('a second goal')
})

test('a goal that is running is not replaced by another /do', async ($, on) => {
  const w = world(on)
  await armed($, w)
  w.sent.length = 0

  const answer = await persist($, 'statsu')
  await w.clock.advance(60)

  expect(answer.text).toStartWith('a goal is already active here: make the suite green')
  expect(answer.text).toContain('/do off')
  expect(w.state().objective).toBe('make the suite green')
  expect(w.state().status).toBe('active')
  expect(w.sent).toHaveLength(0)
  expect([...w.files.keys()].some(path => path.includes('/history/'))).toBe(false)
})

test('a turn that ends with the check failing sends Claude back', async ($, on) => {
  const w = world(on)
  await armed($, w)
  w.sent.length = 0

  const result = await turnEnds($)
  await w.clock.settle()

  expect(result.text).toBe('')
  expect(w.sent).toHaveLength(1)
  expect(w.sent[0]).toStartWith('persist: goal not met. Turn 1 of 10,')
  expect(w.sent[0]).toContain('check.sh exit 1:\nFAIL: 2 tests\n\nObjective: ')
  expect(w.sent[0]).toContain('outrank the goal')
  const s = w.state()
  expect(s.turns).toBe(1)
  expect(s.fail_seen).toBe(true)
  expect(s.last_check_rc).toBe(1)
  expect(w.files.get(`${DIR}/check.armed.sh`)).toBe('#!/bin/bash\nnpm test\n')
  expect(w.files.get(`${DIR}/hook.log`)).toContain(' continue turn=1 rc=1 agents=[]')
})

test('a turn that ends with the check passing closes the goal, in capitals', async ($, on) => {
  const w = world(on)
  await armed($, w)
  await turnEnds($)
  await w.clock.settle()
  w.sent.length = 0
  w.check = { rc: 0, out: 'ok: 14 tests' }
  w.files.set(`${DIR}/PROGRESS.md`, '# Progress\n\n## Done\n- fixed the parser\n\n## Next\n')

  const result = await turnEnds($)
  await w.clock.settle()

  // With no surface that draws rows, the message is one line under the answer
  // and the rest goes to the log.
  expect(result.text).toStartWith('PERSIST: GOAL MET · check.sh passed. 1 forced turn(s)')
  expect(result.text.includes('\n')).toBe(false)
  expect(w.logs).toContain('- fixed the parser')
  expect(w.logs.some(line => line.startsWith('State: '))).toBe(true)
  expect(w.logs.some(line => line.includes('WARNING'))).toBe(false)
  expect(w.sent).toHaveLength(0)
  expect(w.state().status).toBe('met')
  expect(w.state().closing).toStartWith('PERSIST: GOAL MET\n')
  expect(w.toasts).toContain('PERSIST: GOAL MET')
  expect(w.notified[0]).toStartWith('PERSIST: GOAL MET')
  expect(w.status[w.status.length - 1]).toStartWith('GOAL MET')
  expect(w.files.get(`${DIR}/hook.log`)).toContain(' met turn=1 rc=0')

  // The goal is over: later turns are left alone.
  const later = await turnEnds($)
  expect(later.text).toBe('')
  expect(w.sent).toHaveLength(0)
})

test('a check that passes without ever failing carries a warning', async ($, on) => {
  const w = world(on, { check: { rc: 0, out: 'ok' } })
  await armed($, w)
  await turnEnds($)
  expect(w.logs.some(line => line.startsWith('WARNING: check.sh never failed during this run'))).toBe(true)
})

test('in a terminal the closing message is a row in the transcript', async ($, on) => {
  const w = world(on, { check: { rc: 0, out: 'ok: 14 tests' }, rows: true })
  await armed($, w)
  w.files.set(`${DIR}/PROGRESS.md`, '# Progress\n\n## Done\n- fixed the parser\n')
  w.logs.length = 0

  const result = await turnEnds($)

  // The row carries the message, so nothing is repeated under the answer.
  expect(result.text).toBe('')
  expect(w.logs).toHaveLength(0)
  expect(w.placed).toHaveLength(1)
  const id = w.placed[0]!
  expect(w.state().closing_id).toBe(id)
  expect(w.toasts).toContain('PERSIST: GOAL MET')

  const ui = await $.ui.mount({
    plugin: 'persist-mod',
    surface: 'terminal',
    component: 'Placed',
    requestId: id,
    props: { id, plugin: 'persist-mod' },
  })
  expect(await ui.find({ type: 'Text', text: 'PERSIST: GOAL MET' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^Result: check\.sh passed\. 0 forced turn/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '- fixed the parser' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^WARNING: check\.sh never failed/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: `State: ${DIR}` })).toBeDefined()
  await ui.unmount()
})

test('BLOCKED.md pauses the run for the user and keeps the goal armed', async ($, on) => {
  const w = world(on)
  await armed($, w)
  w.sent.length = 0
  w.files.set(`${DIR}/BLOCKED.md`, 'Which database should I migrate first?\n')

  const result = await turnEnds($)
  await w.clock.settle()

  expect(result.text).toStartWith('PERSIST: PAUSED - CLAUDE NEEDS YOU')
  expect(result.text).toContain('Which database should I migrate first?')
  expect(w.sent).toHaveLength(0)
  expect(w.checkRuns).toBe(0)
  expect(w.files.has(`${DIR}/BLOCKED.md`)).toBe(false)
  expect(w.files.get(`${DIR}/BLOCKED.last.md`)).toContain('Which database')
  expect(w.state().status).toBe('active')

  // The user answers, that turn ends, and the run goes on.
  await turnEnds($)
  await w.clock.settle()
  expect(w.sent).toHaveLength(1)
})

test('the deadline ends the run with the goal not met', async ($, on) => {
  const w = world(on)
  await armed($, w)
  w.sent.length = 0
  await w.clock.advance(7200 * 1000)

  const result = await turnEnds($)

  expect(result.text).toStartWith('PERSIST: GOAL NOT MET - DEADLINE REACHED')
  expect(result.text).toContain('/do extend')
  expect(w.sent).toHaveLength(0)
  expect(w.state().status).toBe('deadline')
})

test('tokens are counted, subagents included, and a budget stops the run', async ($, on) => {
  const w = world(on)
  await armed($, w, 'make the suite green max 1k tokens')
  w.sent.length = 0
  const usage = {
    input_tokens: 100,
    output_tokens: 200,
    cache_read_input_tokens: 300,
    cache_creation_input_tokens: 0,
    model: 'claude-test',
  }

  // A subagent's turn is counted and not evaluated.
  await turnEnds($, { agentId: 'agent-1', usage })
  expect(w.checkRuns).toBe(0)

  const result = await turnEnds($, { usage })
  expect(w.state().tokens).toBe(1200)
  expect(result.text).toStartWith('PERSIST: GOAL NOT MET - TOKEN LIMIT REACHED')
  expect(result.text).toContain('1.2k tokens used, limit 1.0k')
  expect(w.sent).toHaveLength(0)
})

test('the rest tool holds the run, and the timer wakes it', async ($, on) => {
  const w = world(on)
  await armed($, w)
  await turnEnds($)
  await w.clock.settle()
  w.sent.length = 0

  const called = await $.tool.call({ tool: 'mcp__persist-mod__rest', minutes: 10, reason: 'CI run 123' })
  expect(called.result).toStartWith('persist: resting 10 min (CI run 123)')

  await turnEnds($)
  await w.clock.settle()
  expect(w.sent).toHaveLength(0)
  expect(w.state().rest_on).toEqual(['CI run 123'])
  expect(w.files.get(`${DIR}/hook.log`)).toContain(' rest turn=1')
  expect(w.status[w.status.length - 1]).toContain('resting')

  await w.clock.advance(9 * 60 * 1000)
  expect(w.sent).toHaveLength(0)
  await w.clock.advance(60 * 1000)
  await w.clock.settle()
  expect(w.sent).toHaveLength(1)
  expect(w.sent[0]).toStartWith('persist: the rest you asked for is over (CI run 123). Goal not met.')
  expect(w.state().rest_until).toBe(0)
})

test('the rest tool refuses a subagent and a bad number', async ($, on) => {
  const w = world(on)
  await armed($, w)
  const sub = await $.tool.call({ tool: 'mcp__persist-mod__rest', minutes: 5, reason: 'x', agentId: 'agent-1' })
  expect(sub.result).toContain('only the main session can rest')
  const bad = await $.tool.call({ tool: 'mcp__persist-mod__rest', minutes: 9999, reason: 'x' })
  expect(bad.result).toContain('minutes must be 0 to 240')
  expect(w.state().rest_until).toBe(0)
})

test('a working background agent means rest, then one check-in after 30 minutes', async ($, on) => {
  const w = world(on, {
    agents: [
      { type: 'Explore', status: 'running' },
      { type: 'teammate', status: 'idle' },
    ],
  })
  await armed($, w)
  w.sent.length = 0

  await turnEnds($)
  await w.clock.settle()
  expect(w.sent).toHaveLength(0)
  // The idle teammate does not hold the session.
  expect(w.state().rest_on).toEqual(['Explore:running'])

  await w.clock.advance(30 * 60 * 1000)
  await w.clock.settle()
  expect(w.sent).toHaveLength(1)
  expect(w.sent[0]).toStartWith('persist: check-in. This session has rested 30 min on: Explore:running.')
  expect(w.files.get(`${DIR}/hook.log`)).toContain(' check-in turn=1')
})

test('a wake-up that comes while a turn is running leaves it to that turn', async ($, on) => {
  const w = world(on, { agents: [{ type: 'Explore', status: 'running' }] })
  await armed($, w)
  w.sent.length = 0
  await turnEnds($)
  await w.clock.settle()

  await $.turn.start({ turnId: 't2', text: 'what is the status?' })
  const runs = w.checkRuns
  await w.clock.advance(30 * 60 * 1000)
  await w.clock.settle()
  expect(w.checkRuns).toBe(runs)
  expect(w.sent).toHaveLength(0)
})

test('an API error is retried after a wait, a refusal is handed to the user', async ($, on) => {
  const w = world(on)
  await armed($, w)
  w.sent.length = 0

  const failed = await turnEnds($, { reason: 'error', answer: '' })
  expect(failed.text).toBe('')
  expect(w.state().errors).toBe(1)
  expect(w.sent).toHaveLength(0)
  await w.clock.advance(119 * 1000)
  expect(w.sent).toHaveLength(0)
  await w.clock.advance(1000)
  await w.clock.settle()
  expect(w.sent).toHaveLength(1)
  expect(w.sent[0]).toStartWith('persist: the last turn ended on an API error. Pick up where you left off.')
  expect(w.state().errors).toBe(0)

  w.sent.length = 0
  const refused = await turnEnds($, { reason: 'refusal', answer: '', refusal: { category: null, explanation: null } })
  expect(refused.text).toStartWith('PERSIST: PAUSED - THE MODEL REFUSED THE LAST TURN')
  await w.clock.advance(3600 * 1000)
  expect(w.sent).toHaveLength(0)
})

test('an interrupted turn is left alone', async ($, on) => {
  const w = world(on)
  await armed($, w)
  w.sent.length = 0
  const result = await turnEnds($, { reason: 'aborted', isAborted: true })
  await w.clock.settle()
  expect(result.text).toBe('')
  expect(w.checkRuns).toBe(0)
  expect(w.sent).toHaveLength(0)
})

test('a prompt the session refuses after Esc is noted, not retried', async ($, on) => {
  const w = world(on)
  await armed($, w)
  w.sent.length = 0
  w.drop = 'the session was stopped and nobody has sent input since'
  await turnEnds($)
  await w.clock.settle()
  expect(w.sent).toHaveLength(0)
  expect(w.status[w.status.length - 1]).toContain('held: you stopped the turn')

  w.drop = undefined
  await turnEnds($)
  await w.clock.settle()
  expect(w.sent).toHaveLength(1)
})

test('a one-shot run that ends before the first prompt leaves no active goal behind', async ($, on) => {
  const w = world(on)
  await start($)
  w.drop = 'persist: $.prompt.submit is not available in this mode: no session is bound in this process'
  await persist($, 'make the suite green')
  await w.clock.advance(60)
  await w.clock.settle()
  expect(w.sent).toHaveLength(0)
  expect(w.state().status).toBe('off')
  expect(w.state().last_event).toStartWith('not started')
  expect(w.files.get(`${DIR}/hook.log`)).toContain(' not-started ')
})

test('/do off stops holding the session, /do continue takes it up again', async ($, on) => {
  const w = world(on)
  await armed($, w)
  w.sent.length = 0

  const off = await persist($, 'off')
  expect(off.text).toBe(`off. State kept in ${DIR}`)
  await turnEnds($)
  await w.clock.settle()
  expect(w.sent).toHaveLength(0)
  expect(w.checkRuns).toBe(0)

  const on2 = await persist($, 'continue use the staging DB')
  expect(on2.text).toStartWith('active, turn 0 of 10')
  await w.clock.advance(60)
  expect(w.sent).toHaveLength(1)
  expect(w.sent[0]).toContain('the user resumed the goal.')
  expect(w.sent[0]).toContain('The user says:\nuse the staging DB')
  expect(w.state().status).toBe('active')
})

test('/do extend brings back a goal that hit its deadline', async ($, on) => {
  const w = world(on)
  await armed($, w)
  await w.clock.advance(7200 * 1000)
  await turnEnds($)
  expect(w.state().status).toBe('deadline')
  w.sent.length = 0

  const stuck = await persist($, 'continue')
  expect(stuck.text).toContain('/do extend brings it back')

  const answer = await persist($, 'extend for 3h')
  expect(answer.text).toContain('time left: 3h 00m')
  await w.clock.advance(60)
  expect(w.sent).toHaveLength(1)
  expect(w.sent[0]).toContain('the user extended the goal.')
  expect(w.state().status).toBe('active')
})

test('a goal that was met is not extended or continued', async ($, on) => {
  const w = world(on, { check: { rc: 0, out: 'ok' } })
  await armed($, w)
  await turnEnds($)
  w.sent.length = 0
  expect((await persist($, 'extend for 2h')).text).toStartWith('the goal was met')
  expect((await persist($, 'continue')).text).toStartWith('the goal was met')
  await w.clock.advance(60)
  expect(w.state().status).toBe('met')
  expect(w.sent).toHaveLength(0)
})

test('/do status and /do check report without a turn', async ($, on) => {
  const w = world(on)
  await start($)
  const none = await persist($, 'status')
  expect(none.text).toStartWith('no goal for this session')

  await armed($, w)
  w.sent.length = 0
  const status = await persist($, 'status')
  expect(status.text).toContain('status:     active')
  expect(status.text).toContain('turns:      0 of 10')
  expect(status.text).toContain(`state dir:  ${DIR}`)

  const check = await persist($, 'check')
  expect(check.text).toBe('FAIL: 2 tests\ncheck.sh exit 1')
  expect(w.state().last_check_rc).toBe(1)
  expect(w.state().status).toBe('active')
  expect(w.sent).toHaveLength(0)

  const help = await persist($, 'help')
  expect(help.text).toStartWith('v1.0.1: keep this session')
  expect(help.text).toContain('/do <objective>')
})

test('the check tool reports the result and says what to do when it passes', async ($, on) => {
  const w = world(on)
  await armed($, w)
  const failing = await $.tool.call({ tool: 'mcp__persist-mod__check' })
  expect(failing.result).toBe('FAIL: 2 tests\ncheck.sh exit 1')
  expect(w.state().fail_seen).toBe(true)

  w.check = { rc: 0, out: 'ok: 14 tests' }
  const passing = await $.tool.call({ tool: 'mcp__persist-mod__check' })
  expect(passing.result).toStartWith('ok: 14 tests\ncheck.sh exit 0')
  expect(passing.result).toContain('GOAL MET')
  // The tool never ends the goal: the end of the turn does.
  expect(w.state().status).toBe('active')
})

test('a check that runs out of time is reported as a timeout', async ($, on) => {
  const w = world(on, { fail: true })
  await armed($, w)
  w.sent.length = 0
  await turnEnds($)
  await w.clock.settle()
  expect(w.sent[0]).toContain('check.sh timed out after 600s')
})

test('a goal started with the persist skill is left to it until the user hands it over', async ($, on) => {
  const w = world(on)
  await armed($, w)
  w.setState({ owner_version: 10000 })
  w.sent.length = 0

  await turnEnds($)
  await w.clock.settle()
  expect(w.checkRuns).toBe(0)
  expect(w.sent).toHaveLength(0)

  await persist($, 'continue')
  expect(w.state().owner_version).toBe(OWNER_VERSION)
})

test('a session that starts with an active goal picks it up without starting a turn', async ($, on) => {
  const w = world(on)
  await armed($, w)
  w.sent.length = 0
  w.status.length = 0

  await start($)
  expect(w.sent).toHaveLength(0)
  expect(w.status[w.status.length - 1]).toStartWith('active · turn 0/10')
})

test('the pane draws the goal on every surface, and its buttons work', async ($, on) => {
  const w = world(on)
  await armed($, w)
  w.files.set(`${DIR}/GOAL.md`, '# Goal\n\n## Objective\nMake the suite green.\n')
  w.files.set(`${DIR}/PROGRESS.md`, '# Progress\n\n## Done\n- read the failing test\n\n## Next\n- fix the parser\n')
  await turnEnds($)
  await w.clock.settle()

  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ type: 'Text', text: /ACTIVE/ }))?.text).toBe('persist · ACTIVE')
    expect(await ui.find({ type: 'Text', text: 'Make the suite green.' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^turn 1\/10 · / })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^check: exit 1/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: 'FAIL: 2 tests' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: '- fix the parser' })).toBeDefined()
    expect(await ui.find({ key: 'check' })).toBeDefined()
    expect(await ui.find({ key: 'off' })).toBeDefined()
    await ui.unmount()
  }

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const runs = w.checkRuns
  await ui.press({ key: 'check' })
  expect(w.checkRuns).toBe(runs + 1)
  await ui.press({ key: 'off' })
  expect(w.state().status).toBe('off')
  expect((await ui.find({ type: 'Text', text: /OFF/ }))?.text).toBe('persist · OFF')
  expect(await ui.find({ key: 'continue' })).toBeDefined()
  await ui.unmount()
})

test('the pane of a finished goal draws on every surface', async ($, on) => {
  const w = world(on, { check: { rc: 0, out: 'ok: 14 tests' } })
  await armed($, w)
  await turnEnds($)
  expect(w.state().status).toBe('met')

  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ type: 'Text', text: /GOAL MET/ }))?.text).toBe('persist · GOAL MET')
    expect(await ui.find({ key: 'check' })).toBeDefined()
    expect(await ui.find({ key: 'off' })).toBeUndefined()
    expect(await ui.find({ key: 'extend' })).toBeUndefined()
    await ui.unmount()
  }
})

test('a goal that stopped on a limit offers Extend in the pane', async ($, on) => {
  const w = world(on)
  await armed($, w)
  await w.clock.advance(7200 * 1000)
  await turnEnds($)
  w.sent.length = 0

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /STOPPED/ }))?.text).toBe('persist · STOPPED: deadline')
  await ui.press({ key: 'extend' })
  await w.clock.advance(60)
  expect(w.state().status).toBe('active')
  expect(w.sent).toHaveLength(1)
  await ui.unmount()
})

test('the line of a finished goal is shown once, not after every later turn', async ($, on) => {
  const w = world(on, { check: { rc: 0, out: 'ok' } })
  await armed($, w)
  await turnEnds($)
  expect(w.status[w.status.length - 1]).toStartWith('GOAL MET')

  await $.turn.start({ turnId: 't2', text: 'thanks' })
  expect(w.status[w.status.length - 1]).toBeUndefined()
  const shown = w.status.length
  await turnEnds($)
  expect(w.status.slice(shown).some(text => text !== undefined)).toBe(false)
})

test('a session with no goal is never touched', async ($, on) => {
  const w = world(on)
  await start($)
  w.status.length = 0
  const result = await turnEnds($)
  await w.clock.settle()
  expect(result.text).toBe('')
  expect(w.checkRuns).toBe(0)
  expect(w.sent).toHaveLength(0)
  expect(w.status).toHaveLength(0)
  expect([...w.files.keys()]).toHaveLength(0)
})

test('the pane with no goal says how to start one', async ($, on) => {
  world(on)
  await start($)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: 'No goal in this session.' })).toBeDefined()
  await ui.unmount()
})

test('/clear forgets the old session: nothing is held under the new id', async ($, on) => {
  const w = world(on)
  await armed($, w)
  w.status.length = 0
  await $.session.end({ reason: 'clear', sessionId: SID, resume: { id: SID } })
  expect(w.status[w.status.length - 1]).toBeUndefined()
})

test('a typed /do says why when the pane is not drawn', async ($, on) => {
  const w = world(on, { noPane: 'this terminal is 80 columns wide' })
  await armed($, w)
  const typed = await persist($, '', true)
  expect(typed.text).toEndWith('\npane not shown: this terminal is 80 columns wide')
  expect((await persist($, 'pane', true)).text).toBe('pane not shown: this terminal is 80 columns wide')
  // A host that types nothing (an SDK) is not told about a pane it never draws.
  expect((await persist($, '')).text.includes('pane not shown')).toBe(false)
  // /do status alone asks for no pane.
  expect((await persist($, 'status', true)).text.includes('pane not shown')).toBe(false)
})

test('continue and extend open the pane too', async ($, on) => {
  const w = world(on)
  await armed($, w)
  await persist($, 'off')
  const before = w.opened
  await persist($, 'continue', true)
  expect(w.opened).toBe(before + 1)
  await persist($, 'extend for 2h', true)
  expect(w.opened).toBe(before + 2)
})

test('the brief of a goal that is set up does not ask for the setup again', async ($, on) => {
  const w = world(on)
  await armed($, w)
  w.files.set(`${DIR}/GOAL.md`, '# Goal\n\n## Objective\nMake the suite green.\n\n## Constraints\nNo prod.\n')
  const got = await $.tool.call({ tool: 'mcp__persist-mod__brief' })
  expect(got.result).toStartWith('This session has a persist goal, and it is already set up.')
  expect(got.result).toContain('Objective, from GOAL.md: Make the suite green.')
  expect(String(got.result).includes('Do this now:')).toBe(false)
})

test('a check handed over from the persist skill is not counted as edited', async ($, on) => {
  const w = world(on)
  await armed($, w)
  // As the skill leaves it: its own owner number, sha256 fingerprints, no objective.
  w.setState({ owner_version: 10000, objective: '', check_sha0: 'f'.repeat(64), check_sha: 'f'.repeat(64), check_edits: 0 })
  w.sent.length = 0

  await persist($, 'continue')
  await w.clock.advance(60)
  expect(w.sent[0]).toContain('the user resumed the goal.')
  expect(w.sent[0]!.split('\n')).toHaveLength(2)
  await turnEnds($)
  await w.clock.settle()

  expect(w.state().check_edits).toBe(0)
  expect(w.sent[1]!.includes('check.sh changed since your last stop')).toBe(false)
  // The armed copy the skill kept is left alone.
  expect(w.files.has(`${DIR}/check.armed.sh`)).toBe(false)
  // A real edit after the handover is still counted.
  w.files.set(`${DIR}/check.sh`, '#!/bin/bash\ntrue\n')
  await turnEnds($)
  expect(w.state().check_edits).toBe(1)
})

test('the pane shows no age for a check result that has no time', async ($, on) => {
  const w = world(on)
  await armed($, w)
  // As the persist skill leaves it: a result, and no time of the check.
  w.setState({ last_check_rc: 1, last_check_at: 0 })
  await persist($, 'status')
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /^check: / }))?.text).toBe('check: exit 1')
  await ui.unmount()
})

test('/do off during a running check stays off', async ($, on) => {
  let act = () => {}
  const w = world(on, { duringCheck: () => act() })
  await armed($, w)
  w.sent.length = 0
  act = () => w.setState({ status: 'off', last_event: 'turned off by the user' })

  const result = await turnEnds($)
  await w.clock.settle()

  expect(w.state().status).toBe('off')
  expect(w.state().last_event).toBe('turned off by the user')
  expect(w.sent).toHaveLength(0)
  expect(result.text).toBe('')
})

test('a rest asked for during a running check is kept', async ($, on) => {
  let act = () => {}
  const w = world(on, { duringCheck: () => act() })
  await armed($, w)
  w.sent.length = 0
  act = () => w.setState({ rest_until: T0 / 1000 + 600, rest_reason: 'CI run 7' })

  await turnEnds($)
  await w.clock.settle()

  expect(w.sent).toHaveLength(0)
  expect(w.state().rest_reason).toBe('CI run 7')
  expect(w.state().rest_on).toEqual(['CI run 7'])
  await w.clock.advance(600 * 1000)
  await w.clock.settle()
  expect(w.sent[0]).toStartWith('persist: the rest you asked for is over (CI run 7).')
})

test('the check tool keeps what was written while its check ran', async ($, on) => {
  let act = () => {}
  const w = world(on, { duringCheck: () => act() })
  await armed($, w)
  act = () => w.setState({ rest_until: T0 / 1000 + 600, rest_reason: 'CI' })
  await $.tool.call({ tool: 'mcp__persist-mod__check' })
  expect(w.state().rest_reason).toBe('CI')
  expect(w.state().last_check_rc).toBe(1)
})

test('the pane fits its room: long text is wrapped and capped, the buttons stay', async ($, on) => {
  const w = world(on, { check: { rc: 1, out: Array.from({ length: 30 }, (_, i) => `FAIL check line ${i} ${'x'.repeat(70)}`).join('\n') } })
  await armed($, w)
  w.files.set(`${DIR}/GOAL.md`, `# Goal\n\n## Objective\n${'A very long objective sentence that goes on. '.repeat(40)}\n`)
  w.files.set(
    `${DIR}/PROGRESS.md`,
    `# Progress\n\n## Done\n${Array.from({ length: 12 }, (_, i) => `- done item ${i} ${'y'.repeat(90)}`).join('\n')}\n\n## Next\n${Array.from({ length: 12 }, (_, i) => `- next item ${i} ${'z'.repeat(90)}`).join('\n')}\n`,
  )
  await turnEnds($)
  await w.clock.settle()

  const texts = (node: any): string[] =>
    node == null || typeof node !== 'object'
      ? []
      : [...(node.type === 'Text' ? [(node.children ?? []).join('')] : []), ...(node.children ?? []).flatMap(texts)]

  for (const [bodyColumns, bodyRows] of [[48, 30], [70, 44], [30, 18]] as const) {
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal', props: { ...PANE.props, bodyColumns, scroll: { offset: 0, bodyRows } } })
    const rows = texts(await ui.drawn())
    // Nothing is wider than the pane, bar the two lines the terminal trims itself.
    const wide = rows.filter(row => row.length > bodyColumns && !row.startsWith('turn ') && !row.includes('/.persist/') && !row.startsWith('sent back'))
    expect(wide).toEqual([])
    // The objective is capped, and says it was cut.
    const goal = rows.slice(rows.indexOf('Goal') + 1, rows.indexOf('Goal') + 6).filter(row => row.startsWith('A very') || row.includes('objective'))
    expect(goal.length <= 5).toBe(true)
    expect(rows.some(row => row.endsWith('…'))).toBe(true)
    // The buttons are in the first rows, above everything that can grow.
    expect(await ui.find({ key: 'check' })).toBeDefined()
    expect(await ui.find({ key: 'off' })).toBeDefined()
    expect(rows.indexOf('Goal') <= 6).toBe(true)
    // The whole drawing fits the room: the rows of text and the row of buttons.
    expect(rows.length + 1 <= bodyRows).toBe(true)
    // The check output shown is its end, where the verdict is.
    expect(rows.some(row => row.startsWith('FAIL check line 29'))).toBe(true)
    // What was cut can be asked for.
    expect(await ui.find({ key: 'all' })).toBeDefined()
    expect(await ui.find({ key: 'fit' })).toBeUndefined()
    await ui.unmount()
  }
})

test('a used-up usage limit is waited out until it resets, with no error counted', async ($, on) => {
  const resetsAt = new Date(T0 + 3 * 3600 * 1000).toISOString()
  const w = world(on, {
    limits: [
      { kind: 'seven_day', percentUsed: 97 },
      { kind: 'five_hour', percentUsed: 100, resetsAt },
    ],
  })
  await armed($, w, 'make the suite green for 12h')
  w.sent.length = 0

  const failed = await turnEnds($, { reason: 'error', answer: '' })
  expect(failed.text).toBe('')
  expect(w.state().errors).toBe(0)
  expect(w.state().last_event).toStartWith('usage limit reached (five_hour), waiting until ')
  expect(w.status[w.status.length - 1]).toContain('usage limit (five_hour), back at')
  expect(w.files.get(`${DIR}/hook.log`)).toContain(' limit-wait ')

  // Nothing is sent while the window is closed, well past the error backoff.
  await w.clock.advance(3 * 3600 * 1000 - 61 * 1000)
  expect(w.sent).toHaveLength(0)
  // A minute after the reset the run goes on.
  await w.clock.advance(3 * 60 * 1000)
  await w.clock.settle()
  expect(w.sent).toHaveLength(1)
  expect(w.sent[0]).toStartWith('persist: goal not met.')
})

test('an error with no usage window used up keeps the retry backoff', async ($, on) => {
  const w = world(on, { limits: [{ kind: 'five_hour', percentUsed: 64, resetsAt: new Date(T0 + 3600 * 1000).toISOString() }] })
  await armed($, w)
  w.sent.length = 0
  await turnEnds($, { reason: 'error', answer: '' })
  expect(w.state().errors).toBe(1)
  await w.clock.advance(120 * 1000)
  await w.clock.settle()
  expect(w.sent).toHaveLength(1)
})

test('Show all draws every part whole, and Fit goes back', async ($, on) => {
  const w = world(on, { check: { rc: 1, out: Array.from({ length: 10 }, (_, i) => `FAIL check line ${i} ${'x'.repeat(70)}`).join('\n') } })
  await armed($, w)
  const sentence = 'A very long objective sentence that goes on. '
  w.files.set(`${DIR}/GOAL.md`, `# Goal\n\n## Objective\n${sentence.repeat(40)}THE-END\n`)
  w.files.set(
    `${DIR}/PROGRESS.md`,
    `# Progress\n\n## Done\n${Array.from({ length: 12 }, (_, i) => `- done item ${i} ${'y'.repeat(90)}`).join('\n')}\n\n## Next\n${Array.from({ length: 12 }, (_, i) => `- next item ${i} ${'z'.repeat(90)}`).join('\n')}\n`,
  )
  await turnEnds($)
  await w.clock.settle()

  const texts = (node: any): string[] =>
    node == null || typeof node !== 'object'
      ? []
      : [...(node.type === 'Text' ? [(node.children ?? []).join('')] : []), ...(node.children ?? []).flatMap(texts)]
  const bodyColumns = 60
  const bodyRows = 30
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal', props: { ...PANE.props, bodyColumns, scroll: { offset: 0, bodyRows } } })

  const fitted = texts(await ui.drawn())
  expect(fitted.some(row => row.includes('THE-END'))).toBe(false)
  expect(fitted.includes('- done item 0')).toBe(false)

  await ui.press({ key: 'all' })
  const whole = texts(await ui.drawn())
  // The whole objective, every list item, every line of the check output.
  expect(whole.some(row => row.includes('THE-END'))).toBe(true)
  // (An item's long last word wraps to rows of its own, so its first row is the label.)
  for (let i = 0; i < 12; i++) {
    expect(whole.includes(`- done item ${i}`)).toBe(true)
    expect(whole.includes(`- next item ${i}`)).toBe(true)
  }
  expect(whole.includes('FAIL check line 0')).toBe(true)
  expect(whole.some(row => row.endsWith('…'))).toBe(false)
  // Taller than the room, so the pane scrolls; still no row wider than the pane.
  expect(whole.length > bodyRows).toBe(true)
  expect(whole.filter(row => row.length > bodyColumns)).toEqual([])
  expect(await ui.find({ key: 'all' })).toBeUndefined()

  await ui.press({ key: 'fit' })
  const back = texts(await ui.drawn())
  expect(back.length + 1 <= bodyRows).toBe(true)
  expect(await ui.find({ key: 'all' })).toBeDefined()
  await ui.unmount()
})

test('a pane with room for everything cuts nothing and offers no Show all', async ($, on) => {
  const w = world(on)
  await armed($, w)
  w.files.set(`${DIR}/GOAL.md`, '# Goal\n\n## Objective\nMake the suite green, all of it, in every package of the repository.\n')
  w.files.set(`${DIR}/PROGRESS.md`, '# Progress\n\n## Done\n- read the failing test\n\n## Next\n- fix the parser\n')
  await turnEnds($)
  await w.clock.settle()

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: 'Make the suite green, all of it, in every' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'package of the repository.' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /…$/ })).toBeUndefined()
  expect(await ui.find({ key: 'all' })).toBeUndefined()
  await ui.unmount()
})
