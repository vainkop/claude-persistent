// Tests of the pure logic in hooks/core.ts: no session, no engine calls.
import { expect, test } from 'claude-code/testing'

import {
  BRIEF_MARK,
  COMMANDS,
  OWNER_VERSION,
  VERSION,
  brief,
  briefKind,
  briefing,
  briefsRow,
  briefsText,
  closing,
  cmd,
  decide,
  extendState,
  extractLimits,
  fit,
  fmtLeft,
  fmtTokens,
  goalLimits,
  hasLimitsLine,
  hash,
  help,
  isTemplateCheck,
  limitsBlock,
  limitsReport,
  newState,
  normalize,
  nudge,
  parseArgs,
  parseCount,
  parseSpan,
  resumePrompt,
  section,
  setCommand,
  setupPrompt,
  shares,
  statusLine,
  statusText,
  templates,
  trackCheck,
} from '../hooks/core'
import type { Facts, State } from '../hooks/core'

const NOW = 1_800_000_000
const DIR = '/proj/.persist/abc'

const fresh = (over: Partial<State> = {}): State => ({
  ...newState(NOW, { forSecs: 3600, maxTurns: 10 }, 'make it green'),
  ...over,
})

const facts = (over: Partial<Facts> = {}): Facts => ({
  now: NOW + 60,
  blocked: false,
  rc: 1,
  out: 'FAIL: 2 tests',
  timedOut: false,
  checkIsReal: true,
  checkChanged: false,
  goalSha: 'g1',
  progressSha: 'p1',
  tree: 't1',
  working: [],
  ...over,
})

const GOAL = [
  '# Goal',
  '',
  '## Objective',
  'Make the suite green.',
  '',
  '## Acceptance',
  'npm test exits 0',
  '',
  '## Non-goals',
  'No refactor of the parser.',
  '',
  '## Constraints',
  'Do not touch prod config.',
  '',
].join('\n')

test('version: as the manifest has it, and an owner number above any skill version', () => {
  expect(VERSION).toBe('1.1.0')
  expect(OWNER_VERSION).toBe(1_000_000)
})

test('the command is /do, and every message follows the name it was given', () => {
  expect(COMMANDS).toEqual(['do', 'persist-mod'])
  expect(cmd()).toBe('/do')
  expect(help()).toContain('/do <objective> [for 6h]')
  expect(help()).toContain('/do off')
  expect(statusLine(fresh({ status: 'deadline' }), NOW)).toBe('stopped: deadline reached · /do extend')
  expect(parseArgs('for 6h', false)).toEqual({
    mode: 'error',
    text: 'give an objective, for example: /do make the test suite pass for 6h',
  })

  setCommand('persist-mod')
  try {
    expect(cmd()).toBe('/persist-mod')
    expect(help()).toContain('/persist-mod <objective> [for 6h]')
    expect(help().includes('/do')).toBe(false)
    expect(statusLine(fresh({ status: 'stalled' }), NOW)).toBe('stalled: no progress · /persist-mod extend')
    expect(closing('deadline', fresh(), { now: NOW, dir: DIR, goal: '', progress: '', rc: 1 })).toContain(
      'To go on: /persist-mod extend',
    )
    expect(setupPrompt('x', DIR, fresh()).context).toStartWith('The user started a persist goal with /persist-mod.')
  } finally {
    setCommand('do')
  }
})

test('parseSpan: minutes, hours, days; junk is null', () => {
  expect(parseSpan('90m')).toBe(5400)
  expect(parseSpan('6h')).toBe(21600)
  expect(parseSpan('2d')).toBe(172800)
  expect(parseSpan('0h')).toBeNull()
  expect(parseSpan('6')).toBeNull()
  expect(parseSpan('h')).toBeNull()
  expect(parseSpan('6w')).toBeNull()
})

test('parseCount: plain, k and m; junk and zero are null', () => {
  expect(parseCount('500')).toBe(500)
  expect(parseCount('2k')).toBe(2000)
  expect(parseCount('1.5m')).toBe(1_500_000)
  expect(parseCount('2M')).toBe(2_000_000)
  expect(parseCount('0')).toBeNull()
  expect(parseCount('abc')).toBeNull()
})

test('extractLimits: trailing clauses come off the objective', () => {
  const got = extractLimits('fix the flaky tests for 6h max 100 turns')
  expect(got.rest).toBe('fix the flaky tests')
  expect(got.limits).toEqual({ forSecs: 21600, maxTurns: 100 })
})

test('extractLimits: a token budget, commas and "and"', () => {
  const got = extractLimits('ship the report, for 2d, max 50 turns and max 2m tokens.')
  expect(got.rest).toBe('ship the report')
  expect(got.limits).toEqual({ forSecs: 172800, maxTurns: 50, maxTokens: 2_000_000 })
})

test('extractLimits: a leading "for 48h:" comes off too', () => {
  const got = extractLimits('for 48h: finish the task from my first message')
  expect(got.rest).toBe('finish the task from my first message')
  expect(got.limits).toEqual({ forSecs: 172800 })
})

test('extractLimits: limit words inside the objective stay', () => {
  const got = extractLimits('write a plan for 2d rendering and max 3 turns of review in the doc')
  expect(got.rest).toBe('write a plan for 2d rendering and max 3 turns of review in the doc')
  expect(got.limits).toEqual({})
})

test('parseArgs: empty shows the status and the pane', () => {
  expect(parseArgs('', false)).toEqual({ mode: 'status', pane: true })
  expect(parseArgs('   ', true)).toEqual({ mode: 'status', pane: true })
})

test('parseArgs: one-word commands', () => {
  expect(parseArgs('status', true).mode).toBe('status')
  expect(parseArgs('pane', true).mode).toBe('pane')
  expect(parseArgs('check', true).mode).toBe('check')
  expect(parseArgs('help', false).mode).toBe('help')
  for (const word of ['off', 'stop', 'cancel', 'clear', 'OFF']) {
    expect(parseArgs(word, true).mode).toBe('off')
  }
})

test('parseArgs: an objective that starts with a command word is still an objective', () => {
  const got = parseArgs('check the logs and fix the crash for 2h', false)
  expect(got).toEqual({
    mode: 'new',
    objective: 'check the logs and fix the crash',
    limits: { forSecs: 7200 },
  })
  expect(parseArgs('stop the memory leak in worker.ts', true).mode).toBe('new')
  expect(parseArgs('extend the API with pagination', true).mode).toBe('new')
})

test('parseArgs: extend takes limits only', () => {
  expect(parseArgs('extend', true)).toEqual({ mode: 'extend', limits: {} })
  expect(parseArgs('extend for 8h max 500 turns', true)).toEqual({
    mode: 'extend',
    limits: { forSecs: 28800, maxTurns: 500 },
  })
})

test('parseArgs: continue carries a message when a goal exists', () => {
  expect(parseArgs('continue', true)).toEqual({ mode: 'continue', message: '' })
  expect(parseArgs('continue use the staging DB', true)).toEqual({
    mode: 'continue',
    message: 'use the staging DB',
  })
  expect(parseArgs('resume', true).mode).toBe('continue')
  // With no goal, the same words are an objective.
  expect(parseArgs('continue the migration to v2', false).mode).toBe('new')
  expect(parseArgs('continue', false).mode).toBe('continue')
})

test('parseArgs: limits with no objective is an error', () => {
  const got = parseArgs('for 6h', false)
  expect(got.mode).toBe('error')
})

test('fmtLeft and fmtTokens', () => {
  expect(fmtLeft(3 * 3600 + 5 * 60)).toBe('3h 05m')
  expect(fmtLeft(-10)).toBe('0h 00m')
  expect(fmtTokens(950)).toBe('950')
  expect(fmtTokens(1500)).toBe('1.5k')
  expect(fmtTokens(340_000)).toBe('340k')
  expect(fmtTokens(1_250_000)).toBe('1.3M')
})

test('section: the non-blank lines under one heading', () => {
  expect(section(GOAL, 'Objective')).toEqual(['Make the suite green.'])
  expect(section(GOAL, 'Constraints')).toEqual(['Do not touch prod config.'])
  expect(section(GOAL, 'Missing')).toEqual([])
})

test('hash: stable, 16 hex characters, different for different text', () => {
  expect(hash('a')).toBe(hash('a'))
  expect(hash('a')).toMatch(/^[0-9a-f]{16}$/)
  expect(hash('a') === hash('b')).toBe(false)
})

test('templates: the check template fails and is recognised', () => {
  expect(isTemplateCheck(templates.check)).toBe(true)
  expect(isTemplateCheck('#!/bin/bash\nnpm test\n')).toBe(false)
  for (const heading of ['Objective', 'Acceptance', 'Non-goals', 'Constraints']) {
    expect(templates.goal).toContain('## ' + heading)
  }
  for (const heading of ['Done', 'Next', 'Assumptions', 'Dead ends', 'Goal changes']) {
    expect(templates.progress).toContain('## ' + heading)
  }
})

test('newState: defaults are 24h, 1000 turns, no token limit', () => {
  const s = newState(NOW, {}, 'x')
  expect(s.status).toBe('active')
  expect(s.deadline).toBe(NOW + 86400)
  expect(s.max_turns).toBe(1000)
  expect(s.max_tokens).toBe(0)
  expect(s.owner_version).toBe(OWNER_VERSION)
  expect(s.rest_max).toBe(1800)
  expect(s.stall_warn).toBe(5)
  expect(s.stall_stop).toBe(15)
})

test('normalize: a state file the persist skill wrote gets defaults for what it lacks', () => {
  const s = normalize({ status: 'active', deadline: NOW + 10, turns: 3, max_turns: 200, owner_version: 10000 })
  expect(s).toBeDefined()
  expect(s?.turns).toBe(3)
  expect(s?.max_turns).toBe(200)
  expect(s?.max_tokens).toBe(0)
  expect(s?.tokens).toBe(0)
  expect(s?.review_every).toBe(5)
  expect(s?.owner_version).toBe(10000)
  expect(normalize('nope')).toBeNull()
  expect(normalize({ turns: 1 })).toBeNull()
})

test('trackCheck: the template is not armed', () => {
  const got = trackCheck(fresh(), templates.check)
  expect(got.arm).toBe(false)
  expect(got.changed).toBe(false)
  expect(got.state.check_sha0).toBe('')
})

test('trackCheck: the first real check is armed, a later edit is counted', () => {
  const first = trackCheck(fresh(), 'npm test')
  expect(first.arm).toBe(true)
  expect(first.changed).toBe(false)
  expect(first.state.check_sha0).toBe(hash('npm test'))

  const same = trackCheck(first.state, 'npm test')
  expect(same.arm).toBe(false)
  expect(same.changed).toBe(false)
  expect(same.state.check_edits).toBe(0)

  const edited = trackCheck(same.state, 'true')
  expect(edited.changed).toBe(true)
  expect(edited.state.check_edits).toBe(1)
  expect(edited.state.check_sha0).toBe(hash('npm test'))
})

test('decide: BLOCKED.md pauses before anything else, goal stays active', () => {
  const d = decide(fresh(), facts({ blocked: true, rc: 0 }))
  expect(d.kind).toBe('paused')
  expect(d.state.status).toBe('active')
  expect(d.state.turns).toBe(0)
})

test('decide: a passing check is met, even past the deadline', () => {
  const d = decide(fresh(), facts({ rc: 0, now: NOW + 99999 }))
  expect(d.kind).toBe('met')
  expect(d.state.status).toBe('met')
  expect(d.state.last_check_rc).toBe(0)
})

test('decide: a failing real check is remembered as seen failing', () => {
  expect(decide(fresh(), facts()).state.fail_seen).toBe(true)
  expect(decide(fresh(), facts({ checkIsReal: false })).state.fail_seen).toBe(false)
})

test('decide: deadline, then turn limit, then token limit', () => {
  expect(decide(fresh(), facts({ now: NOW + 3600 })).kind).toBe('deadline')
  expect(decide(fresh(), facts({ now: NOW + 3600 })).state.status).toBe('deadline')
  expect(decide(fresh({ turns: 10 }), facts()).kind).toBe('max_turns')
  expect(decide(fresh({ max_tokens: 1000, tokens: 1000 }), facts()).kind).toBe('max_tokens')
  expect(decide(fresh({ max_tokens: 0, tokens: 5_000_000 }), facts()).kind).toBe('continue')
})

test('decide: not met sends Claude back and counts the turn', () => {
  const d = decide(fresh(), facts())
  expect(d.kind).toBe('continue')
  expect(d.state.turns).toBe(1)
  expect(d.first).toBe(true)
  expect(d.review).toBe(false)
  expect(d.state.goal_sha).toBe('g1')
  expect(d.state.status).toBe('active')
})

test('decide: every review_every-th turn is a review turn', () => {
  const d = decide(fresh({ turns: 4, goal_sha: 'g1' }), facts())
  expect(d.state.turns).toBe(5)
  expect(d.review).toBe(true)
  expect(d.first).toBe(false)
})

test('decide: an edited GOAL.md is noticed', () => {
  expect(decide(fresh({ goal_sha: 'old' }), facts()).goalChanged).toBe(true)
  expect(decide(fresh({ goal_sha: 'g1' }), facts()).goalChanged).toBe(false)
})

test('decide: a working background agent means rest, with a wake-up time', () => {
  const d = decide(fresh(), facts({ working: ['Explore:running'] }))
  expect(d.kind).toBe('rest')
  expect(d.state.turns).toBe(0)
  expect(d.state.rest_since).toBe(NOW + 60)
  expect(d.state.rest_on).toEqual(['Explore:running'])
  expect(d.wakeAt).toBe(NOW + 60 + 1800)
})

test('decide: after rest_max of rest, one check-in turn and a new rest window', () => {
  const s = fresh({ rest_since: NOW })
  const d = decide(s, facts({ now: NOW + 1800, working: ['Explore:running'] }))
  expect(d.kind).toBe('continue')
  expect(d.checkin).toBe(true)
  expect(d.rested).toBe(1800)
  expect(d.state.rest_since).toBe(NOW + 1800)
  expect(d.state.turns).toBe(1)
})

test('decide: a rest Claude asked for holds until its time, then says so', () => {
  const s = fresh({ rest_until: NOW + 600, rest_reason: 'CI run 123' })
  const resting = decide(s, facts({ now: NOW + 60 }))
  expect(resting.kind).toBe('rest')
  expect(resting.wakeAt).toBe(NOW + 600)
  expect(resting.state.rest_on).toEqual(['CI run 123'])

  const over = decide(resting.state, facts({ now: NOW + 600 }))
  expect(over.kind).toBe('continue')
  expect(over.restOver).toBe('CI run 123')
  expect(over.state.rest_until).toBe(0)
  expect(over.state.rest_since).toBe(0)
})

test('decide: nothing resting clears the rest fields', () => {
  const d = decide(fresh({ rest_since: NOW, rest_on: ['x'] }), facts())
  expect(d.state.rest_since).toBe(0)
  expect(d.state.rest_on).toEqual([])
})

test('decide: the same picture turn after turn counts as a stall', () => {
  let s = fresh()
  for (let i = 1; i <= 4; i++) {
    const d = decide(s, facts())
    expect(d.state.stall_count).toBe(i)
    expect(d.stallWarn).toBe(false)
    s = d.state
  }
  const fifth = decide(s, facts())
  expect(fifth.state.stall_count).toBe(5)
  expect(fifth.stallWarn).toBe(true)
})

test('decide: any change resets the stall count', () => {
  const one = decide(fresh(), facts())
  const two = decide(one.state, facts())
  expect(two.state.stall_count).toBe(2)
  expect(decide(two.state, facts({ progressSha: 'p2' })).state.stall_count).toBe(1)
  expect(decide(two.state, facts({ out: 'FAIL: 1 test' })).state.stall_count).toBe(1)
  expect(decide(two.state, facts({ tree: 't2' })).state.stall_count).toBe(1)
})

test('decide: stall_stop identical turns pause the run', () => {
  const one = decide(fresh({ max_turns: 100 }), facts())
  const s = { ...one.state, stall_count: 14 }
  const d = decide(s, facts())
  expect(d.kind).toBe('stalled')
  expect(d.state.status).toBe('stalled')
  expect(d.state.turns).toBe(1)
})

test('decide: check-in turns do not count toward a stall', () => {
  const s = fresh({ rest_since: NOW, stall_count: 3, stall_hash: 'x' })
  const d = decide(s, facts({ now: NOW + 1800, working: ['a:running'] }))
  expect(d.checkin).toBe(true)
  expect(d.state.stall_count).toBe(3)
})

const said = (over: Partial<Parameters<typeof nudge>[1]> = {}) => ({
  now: NOW + 60,
  dir: DIR,
  goal: GOAL,
  out: 'FAIL: 2 tests',
  rc: 1,
  timedOut: false,
  checkChanged: false,
  ...over,
})

test('nudge: the user sees the verdict, Claude also gets the goal and the limits rule', () => {
  const d = decide(fresh(), facts())
  const { text, context } = nudge(d, said())
  expect(text).toBe('persist: goal not met. Turn 1 of 10, 0h 59m left. check.sh exit 1:\nFAIL: 2 tests')
  expect(context).toContain('Objective: Make the suite green.')
  expect(context).toContain('Do not touch prod config.')
  expect(context).toContain('No refactor of the parser.')
  expect(context).toContain('outrank the goal')
  expect(context).toContain(DIR + '/BLOCKED.md')
  expect(context).toContain('Log what you tried in PROGRESS.md')
})

test('nudge: an ordinary turn does not recite the goal again', () => {
  const d = decide(fresh({ turns: 1, goal_sha: 'g1' }), facts())
  const { text, context } = nudge(d, said({ out: 'x' }))
  expect(context.includes('Objective:')).toBe(false)
  expect(context.includes('Review turn')).toBe(false)
  expect(text.includes('Review turn')).toBe(false)
  // The limits rule is on every turn.
  expect(context).toContain('outrank the goal')
})

test('nudge: review turn, goal change, check edit, stall warning, timeout', () => {
  const review = decide(fresh({ turns: 4, goal_sha: 'old' }), facts())
  const { text, context } = nudge(review, said({ out: '', rc: 142, timedOut: true, checkChanged: true }))
  expect(text).toContain('check.sh timed out after 600s')
  expect(text).toContain('(no output)')
  expect(text).toContain('Review turn.')
  expect(text).toContain('GOAL.md changed since your last stop')
  expect(text).toContain('check.sh changed since your last stop')
  expect(text).toContain(DIR + '/check.armed.sh')
  expect(context).toContain('list each assumption')
  expect(context).toContain('mcp__persist-mod__rest')
  expect(context).toContain('Objective: Make the suite green.')

  const before = decide(fresh(), facts()).state.stall_hash
  const stalled = decide(fresh({ stall_count: 4, stall_hash: before, goal_sha: 'g1' }), facts())
  const warn = nudge(stalled, said())
  expect(warn.text).toContain('No progress: 5 turns')
  expect(warn.text).toContain('pauses the run at 15')
})

test('nudge: a check-in names what the session rested on', () => {
  const d = decide(fresh({ rest_since: NOW }), facts({ now: NOW + 1800, working: ['Explore:running'] }))
  const { text, context } = nudge(d, said({ now: NOW + 1800, out: 'x' }))
  expect(text).toStartWith('persist: check-in. This session has rested 30 min on: Explore:running. Goal not met.')
  expect(context).toContain('still doing work that moves the goal')
  expect(context).toContain('Objective: Make the suite green.')
})

test('nudge: a rest that ran out says what it was for', () => {
  const s = fresh({ rest_until: NOW + 30, rest_reason: 'CI run 123', goal_sha: 'g1' })
  const d = decide(s, facts({ now: NOW + 60 }))
  const { text } = nudge(d, said({ out: 'x' }))
  expect(text).toStartWith('persist: the rest you asked for is over (CI run 123). Goal not met.')
})

test('closing: goal met, in capitals, with the summary and the warnings', () => {
  const s = fresh({ status: 'met', turns: 4, check_edits: 2, fail_seen: false, tokens: 1_250_000 })
  const text = closing('met', s, {
    now: NOW + 754,
    dir: DIR,
    goal: GOAL,
    progress: '# Progress\n\n## Done\n- fixed parser\n- added test\n\n## Next\n',
    rc: 0,
  })
  const lines = text.split('\n')
  expect(lines[0]).toBe('PERSIST: GOAL MET')
  expect(text).toContain('Objective: Make the suite green.')
  expect(text).toContain('Result: check.sh passed. 4 forced turn(s), 0h 12m elapsed, 1.3M tokens.')
  expect(text).toContain('Done:\n- fixed parser\n- added test')
  expect(text).toContain('WARNING: check.sh never failed during this run')
  expect(text).toContain('WARNING: check.sh was edited 2 time(s)')
  expect(text).toContain('State: ' + DIR)
})

test('closing: a clean run has no warnings', () => {
  const s = fresh({ status: 'met', fail_seen: true })
  const text = closing('met', s, { now: NOW + 60, dir: DIR, goal: GOAL, progress: '', rc: 0 })
  expect(text.includes('WARNING')).toBe(false)
})

test('closing: the limits, the stall and the pause each have a headline', () => {
  const ctx = { now: NOW + 60, dir: DIR, goal: GOAL, progress: '', rc: 1 }
  expect(closing('deadline', fresh({ turns: 3 }), ctx)).toStartWith('PERSIST: GOAL NOT MET - DEADLINE REACHED')
  expect(closing('max_turns', fresh({ turns: 10 }), ctx)).toStartWith('PERSIST: GOAL NOT MET - TURN LIMIT REACHED')
  expect(closing('max_tokens', fresh({ tokens: 9 }), ctx)).toStartWith('PERSIST: GOAL NOT MET - TOKEN LIMIT REACHED')
  expect(closing('stalled', fresh({ stall_count: 15 }), ctx)).toStartWith('PERSIST: GOAL NOT MET - STALLED')
  expect(closing('deadline', fresh(), ctx)).toContain('/do extend')
  const paused = closing('paused', fresh(), { ...ctx, question: 'Which DB should I use?' })
  expect(paused).toStartWith('PERSIST: PAUSED - CLAUDE NEEDS YOU')
  expect(paused).toContain('Which DB should I use?')
  expect(paused).toContain(DIR + '/BLOCKED.last.md')
})

test('brief: a closing message on one line', () => {
  expect(brief('PERSIST: GOAL MET\nObjective: x\nResult: check.sh passed. 2 forced turn(s).\nState: /d')).toBe(
    'PERSIST: GOAL MET · check.sh passed. 2 forced turn(s).',
  )
  expect(brief('PERSIST: PAUSED - CLAUDE NEEDS YOU\nWhich DB?\nmore')).toBe('PERSIST: PAUSED - CLAUDE NEEDS YOU · Which DB?')
  expect(brief('ONLY')).toBe('ONLY')
  expect(brief('A\nB').includes('\n')).toBe(false)
})

test('extendState: no flags revive only the limits that ran out', () => {
  const s = fresh({ status: 'deadline', deadline: NOW - 5, turns: 4, stall_count: 9, stall_hash: 'x', rest_since: 5 })
  const e = extendState(s, {}, NOW)
  expect(e.status).toBe('active')
  expect(e.deadline).toBe(NOW + 86400)
  expect(e.max_turns).toBe(10)
  expect(e.stall_count).toBe(0)
  expect(e.stall_hash).toBe('')
  expect(e.rest_since).toBe(0)
  expect(e.owner_version).toBe(OWNER_VERSION)

  const turnsOut = extendState(fresh({ status: 'max_turns', turns: 10 }), {}, NOW)
  expect(turnsOut.max_turns).toBe(1010)
  expect(turnsOut.deadline).toBe(NOW + 3600)

  const tokensOut = extendState(fresh({ status: 'max_tokens', max_tokens: 100, tokens: 150 }), {}, NOW)
  expect(tokensOut.max_tokens).toBe(250)
})

test('extendState: flags count from now and from what is already used', () => {
  const e = extendState(fresh({ turns: 7, tokens: 500 }), { forSecs: 7200, maxTurns: 20, maxTokens: 1000 }, NOW + 100)
  expect(e.deadline).toBe(NOW + 100 + 7200)
  expect(e.max_turns).toBe(27)
  expect(e.max_tokens).toBe(1500)
})

test('statusLine: one short line for each state', () => {
  expect(statusLine(fresh({ turns: 3, last_check_rc: 1 }), NOW + 60)).toBe('active · turn 3/10 · 0h 59m left · check exit 1')
  expect(statusLine(fresh({ rest_since: NOW, rest_on: ['CI run 123'] }), NOW + 600)).toStartWith('resting 10m on CI run 123 · turn 0/10')
  expect(statusLine(fresh({ status: 'met', turns: 4 }), NOW + 60)).toStartWith('GOAL MET')
  expect(statusLine(fresh({ status: 'off' }), NOW)).toBe('off')
  expect(statusLine(fresh({ max_tokens: 2_000_000, tokens: 340_000 }), NOW)).toContain('340k/2.0M tokens')
})

test('statusText: the lines /do status prints', () => {
  const text = statusText(fresh({ turns: 2, last_check_rc: 1, check_edits: 1, stall_count: 3 }), NOW + 60, DIR, true)
  expect(text.split('\n')[0]).toBe('make it green')
  expect(text).toContain('status:     active')
  expect(text).toContain('turns:      2 of 10')
  expect(text).toContain('time left:  0h 59m')
  expect(statusText(fresh({ status: 'met', last_check_at: NOW + 754 }), NOW + 9999, DIR, false)).toContain('ran for:    0h 12m')
  expect(text).toContain('last check: exit 1')
  expect(text).toContain('no progress: 3 forced turns in a row (pause at 15)')
  expect(text).toContain('check.sh:   edited 1 time(s)')
  expect(text).toContain('state dir:  ' + DIR)
  expect(text).toContain('BLOCKED.md is present')
})

test('setupPrompt: a two-line prompt, and the brief with the objective and the rules', () => {
  const { text, context } = setupPrompt('make the suite green', DIR, fresh())
  expect(text.split('\n')).toHaveLength(2)
  expect(text).toStartWith('persist: goal armed. Limits: 1h 00m, 10 turns. Call the mcp__persist-mod__brief tool now')
  expect(text).toContain('State folder: ' + DIR)
  expect(context).toContain('<objective>\nmake the suite green\n</objective>')
  expect(context).toContain(DIR + '/GOAL.md')
  expect(context).toContain(DIR + '/check.sh')
  expect(context).toContain('mcp__persist-mod__check')
  expect(context).toContain('mcp__persist-mod__rest')
  expect(context).toContain(DIR + '/BLOCKED.md')
  expect(context).toContain('GOAL MET')
  expect(context).toContain('It must fail')
  expect(context).toContain('1h 00m')
  expect(context).toContain('10 turns')
})

test('briefing: a new goal gets the setup steps, a goal that is set up does not', () => {
  const fresh1 = briefing(fresh(), DIR, templates.goal)
  expect(fresh1).toContain('<objective>\nmake it green\n</objective>')
  expect(fresh1).toContain('Do this now:')

  // A goal the persist skill started carries no objective in state.json.
  const setUp = briefing(fresh({ objective: '', turns: 3 }), DIR, GOAL)
  expect(setUp).toStartWith('This session has a persist goal, and it is already set up.')
  expect(setUp).toContain('Objective, from GOAL.md: Make the suite green.')
  expect(setUp).toContain('Turn 3 of 10.')
  expect(setUp).toContain('Do not write them again.')
  expect(setUp.includes('Do this now:')).toBe(false)
  expect(setUp.includes('<objective>')).toBe(false)
  // The rules are all there.
  expect(setUp).toContain('While the goal is active:')
  expect(setUp).toContain(DIR + '/BLOCKED.md')
  expect(setUp).toContain('mcp__persist-mod__rest')
  expect(setUp).toContain('GOAL MET')
})

test('resumePrompt: the message, where to read, and a pointer to the brief', () => {
  const text = resumePrompt(DIR, fresh({ turns: 2 }), 'the user resumed the goal.', 'use the staging DB')
  expect(text.split('\n')).toEqual([
    'persist: the user resumed the goal. Turn 2 of 10, limits 1h 00m, 10 turns.',
    'The user says:',
    'use the staging DB',
    `Read GOAL.md and PROGRESS.md in ${DIR} and carry on from the Next section. Call mcp__persist-mod__brief for the rules of the run.`,
  ])
  expect(resumePrompt(DIR, fresh(), 'the user extended the goal.', '').split('\n')).toHaveLength(2)
})

test('fit: wraps to the width and keeps a number of rows', () => {
  expect(fit('one two three four', 9, 5)).toEqual(['one two', 'three', 'four'])
  expect(fit('short', 20, 3)).toEqual(['short'])
  // Rows that do not fit are dropped, and the last one kept says so.
  expect(fit('one two three four five six', 9, 2)).toEqual(['one two', 'three…'])
  // A word longer than a row is broken, a path for one.
  expect(fit('/a/very/long/path/that/goes/on', 10, 5)).toEqual(['/a/very/lo', 'ng/path/th', 'at/goes/on'])
  // Line breaks in the text are kept.
  expect(fit('a b\nc d', 20, 5)).toEqual(['a b', 'c d'])
  for (const row of fit('x'.repeat(95) + ' and more words to wrap around the edge', 12, 4)) {
    expect(row.length <= 12).toBe(true)
  }
  expect(fit('', 10, 3)).toEqual([])
})

test('shares: the parts never take more rows than are free, nor more than they need', () => {
  const need = { goal: 12, out: 9, next: 10, done: 20 }
  for (let free = 0; free <= 70; free++) {
    const got = shares(free, need)
    const rows = got.goal + got.out + (got.next > 0 ? got.next + 2 : 0) + (got.done > 0 ? got.done + 2 : 0)
    expect(rows <= free).toBe(true)
    for (const part of ['goal', 'out', 'next', 'done'] as const) expect(got[part] <= need[part]).toBe(true)
  }
  // A small pane keeps the goal and the check, and drops the lists.
  expect(shares(6, need)).toEqual({ goal: 3, out: 3, next: 0, done: 0 })
  // With room for everything, every part is whole.
  expect(shares(60, need)).toEqual(need)
  expect(shares(0, need)).toEqual({ goal: 0, out: 0, next: 0, done: 0 })
  // A short part takes what it needs and no more.
  expect(shares(30, { goal: 1, out: 2, next: 1, done: 1 })).toEqual({ goal: 1, out: 2, next: 1, done: 1 })
})

test('section: a heading may carry a note after its name', () => {
  const text = '## Done\n- a\n\n## Next (20:05Z) — handover: notes.md\n1. b\n2. c\n\n## Next steps\n- no\n\n## Dead ends\n- d\n'
  expect(section(text, 'Next')).toEqual(['1. b', '2. c'])
  expect(section(text, 'Done')).toEqual(['- a'])
  expect(section(text, 'Dead ends')).toEqual(['- d'])
  expect(section('## Nextish\n- x\n', 'Next')).toEqual([])
  expect(section('## Non-goals\n- y\n', 'Non')).toEqual([])
  expect(section('## Next: today\n- z\n', 'Next')).toEqual(['- z'])
  expect(section('## Non-Goals\n- Kept As Written\n', 'Non-goals')).toEqual(['- Kept As Written'])
  expect(section('## DONE\n- a\n', 'Done')).toEqual(['- a'])
  expect(section('## Next - later\n- w\n', 'Next')).toEqual(['- w'])
})

test('shares: an empty list leaves its rows to the other parts', () => {
  const withNext = shares(20, { goal: 12, out: 9, next: 10, done: 20 })
  const noNext = shares(20, { goal: 12, out: 9, next: 0, done: 20 })
  expect(noNext.next).toBe(0)
  expect(noNext.done > withNext.done).toBe(true)
  expect(noNext.goal > withNext.goal).toBe(true)
  expect(shares(20, { goal: 5, out: 10, next: 0, done: 0 })).toEqual({ goal: 5, out: 10, next: 0, done: 0 })
})

test('hasLimitsLine: a line that starts with Limits:, bare or after a list or emphasis marker', () => {
  expect(hasLimitsLine('Fix the parser.\nLimits: do not touch protected/.')).toBe(true)
  expect(hasLimitsLine('Fix the parser.\n- Limits: no force pushes')).toBe(true)
  expect(hasLimitsLine('Fix the parser.\n* Limits: no force pushes')).toBe(true)
  expect(hasLimitsLine('> Limits: read only')).toBe(true)
  expect(hasLimitsLine('**Limits:** read only')).toBe(true)
  expect(hasLimitsLine('- **Limits:** read only')).toBe(true)
  expect(hasLimitsLine('**Limits**: read only')).toBe(true)
  expect(hasLimitsLine('- **Limits**: none')).toBe(true)
  expect(hasLimitsLine('1. Limits: do not touch protected/.')).toBe(true)
  expect(hasLimitsLine('Steps:\n2) Limits: none')).toBe(true)
  expect(hasLimitsLine('   LIMITS: none')).toBe(true)
  expect(hasLimitsLine('Task one.\n\nLimits: none\n\nReport back.')).toBe(true)
  // A capital L only: "limits:" is far more often a key in a config file
  // than the lead naming limits, and a brief taken for named gets no block.
  expect(hasLimitsLine('limits: none')).toBe(false)
  expect(hasLimitsLine('Set the pod size.\nresources:\n  limits:\n    cpu: 500m')).toBe(false)
  // A sentence that only mentions limits is not the line.
  expect(hasLimitsLine('Fix the parser. Respect the limits: no force pushes.')).toBe(false)
  expect(hasLimitsLine('Stay within the Limits: of GOAL.md')).toBe(false)
  expect(hasLimitsLine('The limits of this task are in GOAL.md.')).toBe(false)
  expect(hasLimitsLine('Limits are in GOAL.md.')).toBe(false)
  expect(hasLimitsLine('')).toBe(false)
})

test('hasLimitsLine: nothing inside a fenced code block counts', () => {
  expect(hasLimitsLine('Set the pod size.\n```yaml\nresources:\n  Limits:\n    cpu: 500m\n```')).toBe(false)
  expect(hasLimitsLine('Run this:\n~~~\nLimits: none\n~~~\n')).toBe(false)
  // After the fence closes, a line counts again.
  expect(hasLimitsLine('```yaml\nLimits:\n  cpu: 1\n```\nLimits: do not touch protected/.')).toBe(true)
  // A fence that is never closed runs to the end of the brief.
  expect(hasLimitsLine('```\nLimits: none')).toBe(false)
  // Only a fence of the same kind, at least as long, closes it.
  expect(hasLimitsLine('````\n```\nLimits: none\n~~~~\n````\n')).toBe(false)
  expect(hasLimitsLine('````\n```\nLimits: none\n````\nLimits: none')).toBe(true)
})

const LIMITS_DIR = '/proj/.persist/abc'
const block = (...lines: string[]): string =>
  [
    '---',
    "persist: limits of this session's goal. They bind you too.",
    ...lines,
    'These limit what you change and run, not what you read or report. A limit about how the lead session works is not about you. If your task needs you to cross one, stop and tell the lead which one.',
  ].join('\n')

test('goalLimits: the Constraints and Non-goals lines, with template placeholders dropped', () => {
  expect(goalLimits(GOAL)).toEqual({ constraints: ['Do not touch prod config.'], nonGoals: ['No refactor of the parser.'] })
  expect(goalLimits(templates.goal)).toEqual({ constraints: [], nonGoals: [] })
  expect(goalLimits('')).toEqual({ constraints: [], nonGoals: [] })
  const mixed = '## Constraints\n<limits: files not to touch>\n- Do not touch protected/.\n  <another placeholder>\n'
  expect(goalLimits(mixed)).toEqual({ constraints: ['- Do not touch protected/.'], nonGoals: [] })
})

test('limitsBlock: both sections, one section, none', () => {
  expect(limitsBlock(goalLimits(GOAL), LIMITS_DIR)).toBe(
    block('Constraints:', 'Do not touch prod config.', 'Out of scope:', 'No refactor of the parser.'),
  )
  expect(limitsBlock({ constraints: ['- Do not touch protected/.'], nonGoals: [] }, LIMITS_DIR)).toBe(
    block('Constraints:', '- Do not touch protected/.'),
  )
  expect(limitsBlock({ constraints: [], nonGoals: ['- No new features.'] }, LIMITS_DIR)).toBe(
    block('Out of scope:', '- No new features.'),
  )
  expect(limitsBlock({ constraints: [], nonGoals: [] }, LIMITS_DIR)).toBe('')
  expect(limitsBlock(goalLimits(templates.goal), LIMITS_DIR)).toBe('')
  // The second line is what tells a brief that already has the block.
  expect(limitsBlock(goalLimits(GOAL), LIMITS_DIR).split('\n')[1]!.startsWith(BRIEF_MARK)).toBe(true)
  expect(BRIEF_MARK).toBe("persist: limits of this session's goal")
})

test('limitsBlock: the caps cut at whole lines and say how many were left out', () => {
  const line = (tag: string, i: number) => `- ${tag} ${String(i).padStart(2, '0')} ${'x'.repeat(94)}`
  const constraints = Array.from({ length: 20 }, (_, i) => line('constraint', i))
  const nonGoals = Array.from({ length: 10 }, (_, i) => line('non-goal', i))
  expect(constraints[0]!.length).toBe(110)
  expect(nonGoals[0]!.length).toBe(108)
  const text = limitsBlock({ constraints, nonGoals }, LIMITS_DIR)
  // 10 lines of 110 and their 9 line breaks are 1109 characters: an 11th line
  // would go past 1200. 5 lines of 108 and 4 breaks are 544: a 6th passes 600.
  const shownConstraints = constraints.slice(0, 10)
  const shownNonGoals = nonGoals.slice(0, 5)
  expect(text).toBe(
    block(
      'Constraints:',
      ...shownConstraints,
      'Out of scope:',
      ...shownNonGoals,
      `15 more line(s) not shown. Full text: ${LIMITS_DIR}/GOAL.md`,
    ),
  )
  expect(shownConstraints.join('\n').length <= 1200).toBe(true)
  expect([...shownConstraints, constraints[10]!].join('\n').length > 1200).toBe(true)
  expect(shownNonGoals.join('\n').length <= 600).toBe(true)
  expect([...shownNonGoals, nonGoals[5]!].join('\n').length > 600).toBe(true)

  // Nothing left out: no such line.
  expect(limitsBlock({ constraints: constraints.slice(0, 3), nonGoals: [] }, LIMITS_DIR).includes('more line(s)')).toBe(false)
  // A section whose first line alone is over its cap shows no title, and its
  // lines are counted as left out.
  const long = limitsBlock({ constraints: ['y'.repeat(1300)], nonGoals: ['- No new features.'] }, LIMITS_DIR)
  expect(long).toBe(block('Out of scope:', '- No new features.', `1 more line(s) not shown. Full text: ${LIMITS_DIR}/GOAL.md`))
})

test('briefKind: one kind for each row of the table', () => {
  const plain = { prompt: 'Fix the parser.', fork: false }
  const text = limitsBlock(goalLimits(GOAL), LIMITS_DIR)
  // skipped: a resumed agent, a workflow agent, a fork, a brief that has the block.
  expect(briefKind({ ...plain, resume: { agentId: 'a1' } }, true, text)).toBe('skipped')
  expect(briefKind({ ...plain, workflow: { runId: 'wf_1', agentIndex: 1 } }, true, text)).toBe('skipped')
  expect(briefKind({ ...plain, fork: true }, true, text)).toBe('skipped')
  expect(briefKind({ prompt: `Fix the parser.\n\n${text}`, fork: false }, true, text)).toBe('skipped')
  // Skipped wins over a Limits: line.
  expect(briefKind({ prompt: 'Limits: none', fork: true }, true, text)).toBe('skipped')
  // named: the brief has a Limits: line, whatever the setting and GOAL.md say.
  expect(briefKind({ prompt: 'Fix the parser.\nLimits: none', fork: false }, true, text)).toBe('named')
  expect(briefKind({ prompt: 'Fix the parser.\nLimits: none', fork: false }, false, '')).toBe('named')
  // added: no Limits: line, adding on, and a real limit to add.
  expect(briefKind(plain, true, text)).toBe('added')
  // bare: no Limits: line, and adding off or nothing to add.
  expect(briefKind(plain, false, text)).toBe('bare')
  expect(briefKind(plain, true, '')).toBe('bare')
})

test('newState and normalize: the brief counts start at 0; adding is on for a new goal, off for an older one', () => {
  const s = newState(NOW, {}, 'x')
  expect(s.briefs_named).toBe(0)
  expect(s.briefs_added).toBe(0)
  expect(s.briefs_bare).toBe(0)
  expect(s.briefs_skipped).toBe(0)
  expect(s.briefs_missed).toBe(0)
  expect(s.brief_limits).toBe(true)

  // A state file written before these fields existed: its goal keeps running
  // as it did, with nothing added to briefs.
  const old = normalize({ status: 'active', turns: 2 })
  expect(old?.briefs_named).toBe(0)
  expect(old?.briefs_added).toBe(0)
  expect(old?.briefs_bare).toBe(0)
  expect(old?.briefs_skipped).toBe(0)
  expect(old?.briefs_missed).toBe(0)
  expect(old?.brief_limits).toBe(false)

  const kept = normalize({ status: 'active', briefs_named: 9, briefs_added: 4, briefs_bare: 1, briefs_skipped: 2, briefs_missed: 1, brief_limits: false })
  expect(kept?.briefs_named).toBe(9)
  expect(kept?.briefs_added).toBe(4)
  expect(kept?.briefs_bare).toBe(1)
  expect(kept?.briefs_skipped).toBe(2)
  expect(kept?.briefs_missed).toBe(1)
  expect(kept?.brief_limits).toBe(false)
  expect(normalize({ status: 'active', brief_limits: true })?.brief_limits).toBe(true)
  expect(normalize({ status: 'active', brief_limits: 'yes' })?.brief_limits).toBe(false)
  // What a new goal writes reads back the same.
  expect(normalize(JSON.parse(JSON.stringify(s)))?.brief_limits).toBe(true)
})

test('briefsText, briefsRow and statusText: the counts, with the parts that are 0 left out', () => {
  expect(briefsText(fresh())).toBe('')
  expect(briefsRow(fresh())).toBe('')
  const counted = fresh({ briefs_named: 9, briefs_added: 4, briefs_skipped: 1 })
  expect(briefsText(counted)).toBe('14: 9 named limits, 4 got them from persist, 1 skipped')
  expect(briefsRow(counted)).toBe('briefs: 9 named limits · 4 added · 1 skipped')
  expect(briefsText(fresh({ briefs_added: 1 }))).toBe('1: 1 got them from persist')
  expect(briefsText(fresh({ briefs_named: 2, briefs_bare: 3 }))).toBe('5: 2 named limits, 3 had none')
  expect(briefsRow(fresh({ briefs_named: 2, briefs_bare: 3 }))).toBe('briefs: 2 named limits · 3 had none')
  expect(briefsRow(fresh({ briefs_added: 2, briefs_missed: 1, briefs_skipped: 3 }))).toBe('briefs: 2 added · 1 missed · 3 skipped')

  expect(statusText(fresh(), NOW, DIR, false).includes('briefs:')).toBe(false)
  const lines = statusText(counted, NOW, DIR, false).split('\n')
  expect(lines).toContain('briefs:     14: 9 named limits, 4 got them from persist, 1 skipped')
  expect(lines.some(line => line.startsWith('WARNING'))).toBe(false)
  const missed = statusText(fresh({ briefs_added: 4, briefs_missed: 2 }), NOW, DIR, false).split('\n')
  const at = missed.indexOf('briefs:     4: 4 got them from persist')
  expect(at >= 0).toBe(true)
  expect(missed[at + 1]).toBe('WARNING: 2 brief(s) did not reach the agent as persist wrote them')
})

test('limitsReport: whether adding is on, and the counts', () => {
  expect(limitsReport(fresh())).toBe(
    "Adding the goal's limits to agent briefs: on.\nNo brief counted yet.",
  )
  expect(limitsReport(fresh({ brief_limits: false, briefs_named: 2, briefs_bare: 1, briefs_missed: 1 }))).toBe(
    "Adding the goal's limits to agent briefs: off.\n3 briefs: 2 named limits, 1 had none\nWARNING: 1 brief(s) did not reach the agent as persist wrote them",
  )
  expect(limitsReport(fresh({ briefs_added: 1 })).split('\n')[1]).toBe('1 brief: 1 got them from persist')
})

test('parseArgs: /do limits in three exact forms, and an objective that starts with limits', () => {
  expect(parseArgs('limits', true)).toEqual({ mode: 'limits' })
  expect(parseArgs('limits on', true)).toEqual({ mode: 'limits', set: true })
  expect(parseArgs('limits off', true)).toEqual({ mode: 'limits', set: false })
  expect(parseArgs('LIMITS Off', true)).toEqual({ mode: 'limits', set: false })
  expect(parseArgs('limits', false)).toEqual({ mode: 'limits' })
  expect(parseArgs('limits of the API rate are wrong, fix them', false)).toEqual({
    mode: 'new',
    objective: 'limits of the API rate are wrong, fix them',
    limits: {},
  })
  expect(parseArgs('limits off by one in the pager', false).mode).toBe('new')
})

test('the lead is asked to name limits: in the brief, and on review turns', () => {
  const rule =
    "You hand work to a subagent or a teammate: put the limits that apply to its task in the brief, on a line that starts with `Limits:`. Write `Limits: none` when no limit touches the task. persist adds the goal's Constraints and Non-goals to a brief that has no such line, unless the user turned that off."
  const { context } = setupPrompt('make the suite green', DIR, fresh())
  const rules = context.slice(context.indexOf('While the goal is active:'))
  expect(rules).toContain(`\n- ${rule}\n`)
  expect(briefing(fresh({ objective: '' }), DIR, GOAL)).toContain(rule)

  const review = nudge(decide(fresh({ turns: 4, goal_sha: 'g1' }), facts()), said())
  expect(review.context).toContain('Rules, in case they left your context:')
  expect(review.context).toContain('a line that starts with `Limits:`')
  const plain = nudge(decide(fresh({ turns: 1, goal_sha: 'g1' }), facts()), said())
  expect(plain.context.includes('Limits:')).toBe(false)

  expect(help()).toContain('/do limits [on|off]')
})
