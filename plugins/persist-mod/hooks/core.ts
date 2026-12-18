// core.ts: the logic of persist with no engine calls, so it can be tested as
// plain functions. register.tsx does the reading, writing and drawing.

// Keep in step with "version" in .claude-plugin/plugin.json (a test checks it).
export const VERSION = '1.1.0'

// Who drives a goal. The persist skill (the sibling plugin with a shell Stop
// hook) writes its own version here as a number, 10000 for 1.0.0, and stands
// down when the file carries a higher one. This number is above any version
// the skill can have, so a goal the mod armed is left to the mod, and the mod
// leaves alone a goal that carries less.
export const OWNER_VERSION = 1_000_000

// The command's name. /do by default. Where another command already holds
// that name the mod registers the next one, and every message that names the
// command follows.
export const COMMANDS = ['do', 'persist-mod'] as const
let command: string = COMMANDS[0]
export const setCommand = (name: string): void => {
  command = name
}
// The command as the person types it, with its slash.
export const cmd = (): string => `/${command}`

export type Status = 'active' | 'met' | 'deadline' | 'max_turns' | 'max_tokens' | 'stalled' | 'off'

export type Limits = { forSecs?: number; maxTurns?: number; maxTokens?: number }

// state.json. Times are epoch seconds.
export type State = {
  status: Status
  objective: string
  started: number
  deadline: number
  max_turns: number
  turns: number
  // Tokens the session processed since the goal was armed (input, output and
  // cache, subagents included), and the budget; 0 is no budget.
  max_tokens: number
  tokens: number
  review_every: number
  check_timeout: number
  last_check_rc: number | null
  last_check_at: number
  last_check_out: string
  last_event: string
  // Rest: seconds of unbroken rest before one check-in turn, when the rest
  // began, what it waits on, and the rest Claude asked for with its reason.
  rest_max: number
  rest_since: number
  rest_on: string[]
  rest_until: number
  rest_reason: string
  // Stall: forced turns with no visible progress before a warning, and before
  // the run is paused.
  stall_warn: number
  stall_stop: number
  stall_count: number
  stall_hash: string
  check_edits: number
  check_sha0: string
  check_sha: string
  goal_sha: string
  fail_seen: boolean
  // API errors in a row, for the retry backoff.
  errors: number
  // The last message a run ended or paused with, and the id of the transcript
  // row that shows it.
  closing: string
  closing_id: string
  owner_version: number
  // Spawns while the goal was active, by what their brief carried: a Limits:
  // line of the lead's own, the goal's limits that persist added, neither, or
  // a spawn left alone. `missed` counts added briefs that reached their agent
  // without the block. `brief_limits` false stops the adding.
  briefs_named: number
  briefs_added: number
  briefs_bare: number
  briefs_skipped: number
  briefs_missed: number
  brief_limits: boolean
}

export const CHECK_TIMEOUT_MAX = 600

const TEMPLATE_MARK = 'check.sh has not been written yet'

export const templates = {
  goal: `# Goal

## Objective
<one or two sentences: the result that must exist when this is done>

## Acceptance
<what check.sh verifies, one line per condition>

## Non-goals
<what stays out of scope, so the work does not grow>

## Constraints
<limits: files or systems not to touch, approvals needed, style rules>
`,
  progress: `# Progress

## Done

## Next

## Assumptions
<what the current approach relies on; mark the ones proven wrong>

## Dead ends

## Goal changes
<time, what the user changed, what was edited in GOAL.md or check.sh>
`,
  check: `#!/bin/bash
# Acceptance check. Runs from the project root. Exit 0 only when the goal is met.
echo "${TEMPLATE_MARK}"
exit 1
`,
}

export const isTemplateCheck = (text: string): boolean => text.includes(TEMPLATE_MARK)

// "90m" / "6h" / "2d" -> seconds, or null.
export function parseSpan(text: string): number | null {
  const m = /^(\d+)([mhd])$/i.exec(text.trim())
  if (!m) return null
  const n = Number(m[1])
  if (!(n > 0)) return null
  const unit = m[2]!.toLowerCase()
  return n * (unit === 'm' ? 60 : unit === 'h' ? 3600 : 86400)
}

// "500" / "2k" / "1.5m" -> a whole number above zero, or null.
export function parseCount(text: string): number | null {
  const m = /^(\d+(?:\.\d+)?)([km]?)$/i.exec(text.trim())
  if (!m) return null
  const unit = m[2]!.toLowerCase()
  const n = Math.round(Number(m[1]) * (unit === 'k' ? 1e3 : unit === 'm' ? 1e6 : 1))
  return n > 0 ? n : null
}

const CLAUSE = String.raw`(?:for\s+(\d+[mhd])|max\s+(\d+(?:\.\d+)?[km]?)\s+(turns?|tokens?))`
const TAIL = new RegExp(String.raw`(?:^|[\s,;]+)(?:and\s+)?${CLAUSE}\s*[.!]?\s*$`, 'i')
const HEAD = new RegExp(String.raw`^\s*${CLAUSE}\s*[:,]\s*`, 'i')

// Take the limit clauses off an objective: "for 6h", "max 100 turns",
// "max 2m tokens". Only at the end, or at the start before a colon or comma,
// so the same words inside the sentence stay part of it.
export function extractLimits(text: string): { rest: string; limits: Limits } {
  const limits: Limits = {}
  let rest = text.trim()
  const take = (m: RegExpExecArray): boolean => {
    if (m[1] !== undefined) {
      const secs = parseSpan(m[1])
      if (secs === null) return false
      limits.forSecs = secs
      return true
    }
    const n = parseCount(m[2] ?? '')
    if (n === null) return false
    if ((m[3] ?? '').toLowerCase().startsWith('turn')) limits.maxTurns = n
    else limits.maxTokens = n
    return true
  }
  for (;;) {
    const m = TAIL.exec(rest)
    if (!m || !take(m)) break
    rest = rest.slice(0, m.index).trim()
  }
  for (;;) {
    const m = HEAD.exec(rest)
    if (!m || !take(m)) break
    rest = rest.slice(m[0].length).trim()
  }
  return { rest, limits }
}

export type Parsed =
  | { mode: 'status'; pane?: true }
  | { mode: 'pane' }
  | { mode: 'check' }
  | { mode: 'help' }
  | { mode: 'off' }
  | { mode: 'limits'; set?: boolean }
  | { mode: 'extend'; limits: Limits }
  | { mode: 'continue'; message: string }
  | { mode: 'new'; objective: string; limits: Limits }
  | { mode: 'error'; text: string }

// What the text after the command asks for. A command word counts only when it
// is the whole text (or, for extend, followed by limits alone), so an
// objective such as "check the logs and fix the crash" is still an objective.
export function parseArgs(args: string, goalExists: boolean): Parsed {
  const text = args.trim()
  if (text === '') return { mode: 'status', pane: true }
  const lower = text.toLowerCase()
  if (lower === 'status') return { mode: 'status' }
  if (lower === 'pane' || lower === 'panel' || lower === 'show') return { mode: 'pane' }
  if (lower === 'check') return { mode: 'check' }
  if (lower === 'help' || lower === '?') return { mode: 'help' }
  if (lower === 'off' || lower === 'stop' || lower === 'cancel' || lower === 'clear') return { mode: 'off' }
  // Three forms only: an objective may start with the word "limits".
  const limits = /^limits(?:\s+(on|off))?$/.exec(lower)
  if (limits) return limits[1] === undefined ? { mode: 'limits' } : { mode: 'limits', set: limits[1] === 'on' }

  const word = /^(\S+)\s*([\s\S]*)$/.exec(text)!
  const first = word[1]!.toLowerCase()
  const after = word[2]!.trim()
  if (first === 'extend') {
    const got = extractLimits(after)
    if (got.rest === '') return { mode: 'extend', limits: got.limits }
  }
  if (first === 'continue' || first === 'resume') {
    if (goalExists || after === '') return { mode: 'continue', message: after }
  }

  const got = extractLimits(text)
  if (got.rest === '') {
    return { mode: 'error', text: `give an objective, for example: ${cmd()} make the test suite pass for 6h` }
  }
  return { mode: 'new', objective: got.rest, limits: got.limits }
}

// Wrap text to `cols` columns and keep at most `maxRows` rows, so a drawing can
// say how many rows it takes. A word longer than a row is broken. When rows
// are dropped the last one kept ends in an ellipsis.
export function fit(text: string, cols: number, maxRows: number): string[] {
  const width = Math.max(8, Math.floor(cols))
  const rows: string[] = []
  for (const para of text.split('\n')) {
    let line = ''
    for (const word of para.split(/\s+/).filter(w => w !== '')) {
      let rest = word
      while (rest.length > width) {
        if (line !== '') {
          rows.push(line)
          line = ''
        }
        rows.push(rest.slice(0, width))
        rest = rest.slice(width)
      }
      if (line === '') line = rest
      else if (line.length + 1 + rest.length <= width) line += ' ' + rest
      else {
        rows.push(line)
        line = rest
      }
    }
    if (line !== '') rows.push(line)
  }
  if (rows.length <= maxRows) return rows
  const kept = rows.slice(0, Math.max(1, maxRows))
  const last = kept[kept.length - 1]!
  kept[kept.length - 1] = (last.length >= width ? last.slice(0, width - 1) : last) + '…'
  return kept
}

// How the pane's free rows are shared between its parts that can grow: the
// goal, the check output, and the Next and Done lists. `need` is the rows each
// part takes when shown whole, and no part gets more than that, so a pane with
// room cuts nothing. Each number is rows of content; a list that gets any also
// costs two more, for its blank line and its title. A small pane drops Done
// first, then Next.
export type Shares = { goal: number; out: number; next: number; done: number }
export function shares(free: number, need: Shares): Shares {
  const got: Shares = { goal: 0, out: 0, next: 0, done: 0 }
  let left = Math.max(0, Math.floor(free))
  const give = (key: keyof Shares, rows: number, extra = 0): void => {
    const n = Math.min(rows, need[key])
    if (n <= 0 || left < n + extra) return
    got[key] += n
    left -= n + extra
  }
  give('goal', 2)
  give('out', 2)
  give('next', 1, 2)
  give('done', 1, 2)
  for (let grown = true; grown && left > 0; ) {
    grown = false
    for (const key of ['goal', 'out', 'next', 'done'] as const) {
      if (left > 0 && got[key] > 0 && got[key] < need[key]) {
        got[key] += 1
        left -= 1
        grown = true
      }
    }
  }
  return got
}

// seconds -> "3h 05m"
export function fmtLeft(secs: number): string {
  const s = Math.max(0, Math.floor(secs))
  return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`
}

export function fmtTokens(n: number): string {
  if (n < 1000) return String(n)
  if (n < 10_000) return (n / 1000).toFixed(1) + 'k'
  if (n < 1_000_000) return Math.round(n / 1000) + 'k'
  return (n / 1_000_000).toFixed(1) + 'M'
}

// The non-blank lines under one "## Heading" of a markdown file.
export function section(text: string, heading: string): string[] {
  const out: string[] = []
  let on = false
  const head = ('## ' + heading).toLowerCase()
  for (const line of text.split('\n')) {
    // "## Non-Goals" is the same heading as "## Non-goals".
    const t = line.trim().toLowerCase()
    // The heading itself, or the heading with a note after it, as in
    // "## Next (20:05Z)" or "## Next: today". "## Next steps" and
    // "## Non-goals" are other headings.
    if (t === head || (t.startsWith(head) && /^(:|\s+[^\sA-Za-z0-9])/.test(t.slice(head.length)))) {
      on = true
      continue
    }
    if (/^## /.test(line)) on = false
    if (on && line.trim() !== '') out.push(line)
  }
  return out
}

// A 64-bit fingerprint as 16 hex characters (two FNV-1a passes). It tells
// "the same as last time" from "changed"; it is not a security hash.
export function hash(text: string): string {
  let a = 0x811c9dc5
  let b = 0x01000193
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    a = Math.imul(a ^ c, 0x01000193)
    b = Math.imul(b ^ c, 0x85ebca6b) ^ (b >>> 13)
  }
  const hex = (n: number) => (n >>> 0).toString(16).padStart(8, '0')
  return hex(a) + hex(b)
}

export function newState(now: number, limits: Limits, objective: string): State {
  return {
    status: 'active',
    objective,
    started: now,
    deadline: now + (limits.forSecs ?? 86400),
    max_turns: limits.maxTurns ?? 1000,
    turns: 0,
    max_tokens: limits.maxTokens ?? 0,
    tokens: 0,
    review_every: 5,
    check_timeout: CHECK_TIMEOUT_MAX,
    last_check_rc: null,
    last_check_at: 0,
    last_check_out: '',
    last_event: 'armed',
    rest_max: 1800,
    rest_since: 0,
    rest_on: [],
    rest_until: 0,
    rest_reason: '',
    stall_warn: 5,
    stall_stop: 15,
    stall_count: 0,
    stall_hash: '',
    check_edits: 0,
    check_sha0: '',
    check_sha: '',
    goal_sha: '',
    fail_seen: false,
    errors: 0,
    closing: '',
    closing_id: '',
    owner_version: OWNER_VERSION,
    briefs_named: 0,
    briefs_added: 0,
    briefs_bare: 0,
    briefs_skipped: 0,
    briefs_missed: 0,
    brief_limits: true,
  }
}

// A state file can lack a field (the persist skill wrote it, or someone edited it),
// so every field has a default. Returns null for what is no state at all.
export function normalize(raw: unknown): State | null {
  if (typeof raw !== 'object' || raw === null) return null
  const r = raw as Record<string, unknown>
  if (typeof r.status !== 'string') return null
  const base = newState(0, {}, '')
  const num = (key: keyof State, positive = false): number => {
    const v = r[key]
    const fallback = base[key] as number
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return fallback
    return positive && v === 0 ? fallback : v
  }
  const str = (key: keyof State): string => (typeof r[key] === 'string' ? (r[key] as string) : '')
  return {
    status: r.status as Status,
    objective: str('objective'),
    started: num('started'),
    deadline: num('deadline'),
    max_turns: num('max_turns', true),
    turns: num('turns'),
    max_tokens: num('max_tokens'),
    tokens: num('tokens'),
    review_every: num('review_every', true),
    check_timeout: Math.min(num('check_timeout', true), CHECK_TIMEOUT_MAX),
    last_check_rc: typeof r.last_check_rc === 'number' ? r.last_check_rc : null,
    last_check_at: num('last_check_at'),
    last_check_out: str('last_check_out'),
    last_event: str('last_event'),
    rest_max: num('rest_max', true),
    rest_since: num('rest_since'),
    rest_on: Array.isArray(r.rest_on) ? r.rest_on.filter((x): x is string => typeof x === 'string') : [],
    rest_until: num('rest_until'),
    rest_reason: str('rest_reason'),
    stall_warn: num('stall_warn', true),
    stall_stop: num('stall_stop', true),
    stall_count: num('stall_count'),
    stall_hash: str('stall_hash'),
    check_edits: num('check_edits'),
    check_sha0: str('check_sha0'),
    check_sha: str('check_sha'),
    goal_sha: str('goal_sha'),
    fail_seen: r.fail_seen === true,
    errors: num('errors'),
    closing: str('closing'),
    closing_id: str('closing_id'),
    owner_version: typeof r.owner_version === 'number' ? r.owner_version : 0,
    briefs_named: num('briefs_named'),
    briefs_added: num('briefs_added'),
    briefs_bare: num('briefs_bare'),
    briefs_skipped: num('briefs_skipped'),
    briefs_missed: num('briefs_missed'),
    // A goal armed before 1.1.0 has no such field, and keeps running as it
    // did: nothing is added to its briefs until /do limits on. newState sets
    // it on for every goal armed since.
    brief_limits: r.brief_limits === true,
  }
}

// Record what check.sh looks like, so an edit during the run is visible later.
// `arm` is true the first time a real check is seen: the caller then keeps a
// copy as check.armed.sh. `changed` is true when it differs from last time.
export function trackCheck(state: State, text: string | null): { state: State; arm: boolean; changed: boolean } {
  // The template that arming writes is not a check yet.
  if (text === null || isTemplateCheck(text)) return { state, arm: false, changed: false }
  const sha = hash(text)
  const s = { ...state }
  let arm = false
  let changed = false
  if (s.check_sha0 === '') {
    s.check_sha0 = sha
    arm = true
  } else if (s.check_sha !== '' && s.check_sha !== sha) {
    s.check_edits += 1
    changed = true
  }
  s.check_sha = sha
  return { state: s, arm, changed }
}

// What one evaluation found.
export type Facts = {
  now: number
  blocked: boolean
  rc: number
  out: string
  timedOut: boolean
  // False for the template and for a missing check.sh.
  checkIsReal: boolean
  checkChanged: boolean
  goalSha: string
  progressSha: string
  // Git HEAD and the working tree's status, "" outside a repository.
  tree: string
  // Background agents that are doing work now, as "type:status".
  working: string[]
}

export type DecisionKind = 'paused' | 'met' | 'deadline' | 'max_turns' | 'max_tokens' | 'rest' | 'stalled' | 'continue'

export type Decision = {
  kind: DecisionKind
  state: State
  // rest: when to look again.
  wakeAt: number
  // continue: what the message to Claude should carry.
  first: boolean
  review: boolean
  checkin: boolean
  goalChanged: boolean
  stallWarn: boolean
  rested: number
  restOn: string[]
  // The reason of a rest Claude asked for that has just run out.
  restOver?: string
}

const tailOf = (out: string, lines: number, chars: number): string =>
  out.split('\n').slice(-lines).join('\n').slice(-chars)

// Order of decisions, first match wins:
//   1. BLOCKED.md exists          -> pause, goal stays armed
//   2. check.sh exits 0           -> met
//   3. deadline, turn or token limit -> stop, goal not met
//   4. work is running elsewhere  -> rest (one check-in turn per rest_max)
//   5. no progress for too long   -> stalled
//   6. otherwise                  -> send Claude back to work
export function decide(state: State, f: Facts): Decision {
  const s: State = { ...state }
  const d = (kind: DecisionKind, more: Partial<Decision> = {}): Decision => ({
    kind,
    state: s,
    wakeAt: 0,
    first: false,
    review: false,
    checkin: false,
    goalChanged: false,
    stallWarn: false,
    rested: 0,
    restOn: [],
    ...more,
  })

  // 1. Claude asked for the user.
  if (f.blocked) {
    s.last_event = 'paused: waiting for the user'
    return d('paused')
  }

  s.last_check_rc = f.rc
  s.last_check_at = f.now
  s.last_check_out = tailOf(f.out, 14, 1500)
  // A gate that was never seen closed proves nothing, and the template failing
  // is not the gate.
  if (f.rc !== 0 && f.checkIsReal) s.fail_seen = true
  s.errors = 0

  // 2. Met.
  if (f.rc === 0) {
    s.status = 'met'
    s.rest_since = 0
    s.rest_until = 0
    s.rest_on = []
    s.last_event = 'goal met: check.sh passed'
    return d('met')
  }

  // 3. Hard limits.
  if (f.now >= s.deadline) {
    s.status = 'deadline'
    s.last_event = 'deadline reached, goal not met'
    return d('deadline')
  }
  if (s.turns >= s.max_turns) {
    s.status = 'max_turns'
    s.last_event = 'turn limit reached, goal not met'
    return d('max_turns')
  }
  if (s.max_tokens > 0 && s.tokens >= s.max_tokens) {
    s.status = 'max_tokens'
    s.last_event = 'token limit reached, goal not met'
    return d('max_tokens')
  }

  // 4. Resting. Something that is still working will wake this session, or
  //    Claude asked to be woken at a time, so let it idle.
  const askedRest = s.rest_until > f.now
  const restOver = !askedRest && s.rest_until > 0 ? s.rest_reason || 'waiting' : undefined
  const restOn = [...f.working, ...(askedRest ? [s.rest_reason || 'waiting'] : [])]
  let checkin = false
  let rested = 0
  if (!askedRest) {
    s.rest_until = 0
    s.rest_reason = ''
  }
  if (restOn.length > 0) {
    const since = s.rest_since > 0 ? s.rest_since : f.now
    rested = f.now - since
    if (rested < s.rest_max) {
      s.rest_since = since
      s.rest_on = restOn
      s.last_event = 'resting until a wake-up or background task'
      return d('rest', { wakeAt: Math.min(since + s.rest_max, askedRest ? s.rest_until : Infinity), restOn })
    }
    // Rested a full rest_max with nothing changing the picture. Spend one turn
    // to confirm the work it waits for is alive, then start a new rest window.
    checkin = true
    s.rest_since = f.now
    s.rest_on = restOn
  } else {
    s.rest_since = 0
    s.rest_on = []
  }

  // 5. Stall. The same failure, the same notes and the same tree, turn after
  //    turn, means more turns will not help. Check-in turns are waiting, not
  //    stalling, so they are left out.
  if (!checkin) {
    const fingerprint = hash([f.rc, f.out, f.progressSha, f.goalSha, f.tree].join('\n'))
    if (fingerprint === s.stall_hash) {
      s.stall_count += 1
    } else {
      s.stall_count = 1
      s.stall_hash = fingerprint
    }
    if (s.stall_count >= s.stall_stop) {
      s.status = 'stalled'
      s.last_event = 'stalled: no progress, goal not met'
      return d('stalled')
    }
  }

  // 6. Not met: send Claude back to work.
  s.turns += 1
  const first = s.goal_sha === ''
  const goalChanged = s.goal_sha !== '' && s.goal_sha !== f.goalSha
  s.goal_sha = f.goalSha
  s.last_event = checkin ? 'check-in turn after a long rest' : 'sent back: check failed'
  return d('continue', {
    first,
    review: s.turns % s.review_every === 0,
    checkin,
    goalChanged,
    stallWarn: !checkin && s.stall_count >= s.stall_warn && (s.stall_count - s.stall_warn) % s.stall_warn === 0,
    rested,
    restOn,
    restOver,
  })
}

export type NudgeContext = {
  now: number
  dir: string
  goal: string
  out: string
  rc: number
  timedOut: boolean
  checkChanged: boolean
}

// A message from persist to Claude in two parts: `text` is what changed (the
// verdict, the check output, a warning) and `context` is the standing part (the
// goal read back, the rules). Both are sent, one after the other.
export type Prompt = { text: string; context: string }

// The message that sends Claude back to work.
export function nudge(d: Decision, c: NudgeContext): Prompt {
  const s = d.state
  const verdict = c.timedOut ? `check.sh timed out after ${s.check_timeout}s` : `check.sh exit ${c.rc}`
  const lead = d.checkin
    ? `persist: check-in. This session has rested ${Math.floor(d.rested / 60)} min on: ${d.restOn.join(', ')}. Goal not met.`
    : d.restOver !== undefined
      ? `persist: the rest you asked for is over (${d.restOver}). Goal not met.`
      : 'persist: goal not met.'
  const show = [
    `${lead} Turn ${s.turns} of ${s.max_turns}, ${fmtLeft(s.deadline - c.now)} left. ${verdict}:`,
    tailOf(c.out, 40, 2500).trim() || '(no output)',
  ]
  const hidden: string[] = []

  // The goal and its limits go back to the end of the context on the first
  // forced turn, on review turns, after a change and on check-ins. Saying them
  // on every turn would turn them into noise; never saying them lets them fade.
  if (d.first || d.review || d.goalChanged || d.checkin) {
    const objective = section(c.goal, 'Objective').join(' ').slice(0, 300)
    const constraints = section(c.goal, 'Constraints').join('\n').slice(0, 600)
    const nonGoals = section(c.goal, 'Non-goals').join('\n').slice(0, 400)
    if (objective) hidden.push(`Objective: ${objective}`)
    if (constraints) hidden.push('Constraints:', constraints)
    if (nonGoals) hidden.push('Out of scope:', nonGoals)
  }

  if (d.goalChanged) show.push(`GOAL.md changed since your last stop: re-read ${c.dir}/GOAL.md.`)
  if (c.checkChanged) {
    show.push(
      `check.sh changed since your last stop. Only the user decides what counts as done: note who asked for the change under Goal changes in PROGRESS.md, or restore ${c.dir}/check.armed.sh.`,
    )
  }

  hidden.push(
    `The limits in GOAL.md and any denied permission outrank the goal. If the next step would cross one, write the question to ${c.dir}/BLOCKED.md and stop.`,
  )

  if (d.checkin) {
    hidden.push(
      'Check that each thing you are waiting for is still doing work that moves the goal. If one is idle or finished, take the next step yourself or give it new work. If you are still waiting, note what for in PROGRESS.md and stop again.',
    )
  } else {
    hidden.push('Log what you tried in PROGRESS.md, then take the next step.')
  }

  if (d.stallWarn) {
    show.push(
      `No progress: ${s.stall_count} turns with the same check output and no change in PROGRESS.md or the working tree. Stop repeating the approach. Write what failed under Dead ends and try a different one, or write BLOCKED.md if you are out of options. persist pauses the run at ${s.stall_stop}.`,
    )
  }

  if (d.review) {
    show.push('Review turn.')
    hidden.push(
      'Review turn: before more work, list each assumption your current approach relies on, test the weakest one, and change approach if it fails.',
      `Rules, in case they left your context: change check.sh or the Acceptance section only on the user's word. When you hand work to a subagent or a teammate, put the limits that apply to its task in the brief on a line that starts with \`Limits:\` (\`Limits: none\` when no limit touches it). When you need the user (decision, credentials, approval, a denied permission), write the question to ${c.dir}/BLOCKED.md and stop. When you wait on outside work, call the mcp__persist-mod__rest tool with the minutes and the reason, then stop. Run mcp__persist-mod__check when you think you are done. mcp__persist-mod__brief returns the rules in full.`,
    )
  }

  return { text: show.join('\n'), context: hidden.join('\n') }
}

export type ClosingContext = {
  now: number
  dir: string
  goal: string
  progress: string
  rc: number
  question?: string
}

// The message for the user when a run ends or pauses: a headline nobody can
// miss, then a short summary.
export function closing(kind: Exclude<DecisionKind, 'rest' | 'continue'>, s: State, c: ClosingContext): string {
  const state = `State: ${c.dir}`
  if (kind === 'paused') {
    return [
      'PERSIST: PAUSED - CLAUDE NEEDS YOU',
      (c.question ?? '').trim(),
      'The goal stays armed: answer in this session and the run goes on.',
      `Question file: ${c.dir}/BLOCKED.last.md`,
    ]
      .filter(line => line !== '')
      .join('\n')
  }
  if (kind === 'met') {
    const lines = ['PERSIST: GOAL MET']
    const objective = (section(c.goal, 'Objective').join(' ') || s.objective).slice(0, 240)
    if (objective) lines.push(`Objective: ${objective}`)
    const tokens = s.tokens > 0 ? `, ${fmtTokens(s.tokens)} tokens` : ''
    lines.push(`Result: check.sh passed. ${s.turns} forced turn(s), ${fmtLeft(c.now - s.started)} elapsed${tokens}.`)
    const done = section(c.progress, 'Done').slice(0, 6).join('\n').slice(0, 500)
    if (done) lines.push('Done:', done)
    if (!s.fail_seen) {
      lines.push('WARNING: check.sh never failed during this run, so it may not test anything.')
    }
    if (s.check_edits > 0) {
      lines.push(
        `WARNING: check.sh was edited ${s.check_edits} time(s) during the run. The armed version is ${c.dir}/check.armed.sh: compare the two before you trust this result.`,
      )
    }
    lines.push(state)
    return lines.join('\n')
  }
  const goOn = `To go on: ${cmd()} extend`
  if (kind === 'deadline') {
    return [
      'PERSIST: GOAL NOT MET - DEADLINE REACHED',
      `check.sh exit ${c.rc} after ${s.turns} forced turn(s). ${goOn}`,
      state,
    ].join('\n')
  }
  if (kind === 'max_turns') {
    return [
      'PERSIST: GOAL NOT MET - TURN LIMIT REACHED',
      `check.sh exit ${c.rc} after ${s.turns} forced turns. ${goOn}`,
      state,
    ].join('\n')
  }
  if (kind === 'max_tokens') {
    return [
      'PERSIST: GOAL NOT MET - TOKEN LIMIT REACHED',
      `${fmtTokens(s.tokens)} tokens used, limit ${fmtTokens(s.max_tokens)}. check.sh exit ${c.rc} after ${s.turns} forced turn(s). ${goOn}`,
      state,
    ].join('\n')
  }
  return [
    'PERSIST: GOAL NOT MET - STALLED',
    `${s.stall_count} forced turns in a row with the same check output and no change in PROGRESS.md or the working tree. ${goOn}`,
    state,
  ].join('\n')
}

// A closing message on one line, for the places that draw no line breaks: the
// headline and the line that says how it went.
export function brief(text: string): string {
  const lines = text.split('\n').filter(line => line.trim() !== '')
  const head = lines[0] ?? ''
  const result = lines.find(line => line.startsWith('Result: '))
  const pick = result !== undefined ? result.slice('Result: '.length) : lines[1]
  return (pick === undefined ? head : `${head} · ${pick}`).slice(0, 300)
}

// Bring back a goal that ended on a limit or a stall, or give a live one more
// room. A duration counts from now; turns and tokens are that many more than
// already used. With no limits given, only a limit that ran out is raised: the
// deadline by 24h, the turns by 1000, the tokens by the old budget again.
export function extendState(state: State, limits: Limits, now: number): State {
  const s = { ...state }
  if (limits.forSecs !== undefined) s.deadline = now + limits.forSecs
  else if (s.deadline <= now) s.deadline = now + 86400
  if (limits.maxTurns !== undefined) s.max_turns = s.turns + limits.maxTurns
  else if (s.turns >= s.max_turns) s.max_turns = s.turns + 1000
  if (limits.maxTokens !== undefined) s.max_tokens = s.tokens + limits.maxTokens
  else if (s.max_tokens > 0 && s.tokens >= s.max_tokens) s.max_tokens = s.tokens + s.max_tokens
  s.status = 'active'
  s.stall_count = 0
  s.stall_hash = ''
  s.rest_since = 0
  s.rest_until = 0
  s.rest_on = []
  s.errors = 0
  s.owner_version = OWNER_VERSION
  s.last_event = 'extended by the user'
  return s
}

const stopped = (status: string): string => {
  const again = `${cmd()} extend`
  switch (status) {
    case 'deadline':
      return `stopped: deadline reached · ${again}`
    case 'max_turns':
      return `stopped: turn limit reached · ${again}`
    case 'max_tokens':
      return `stopped: token limit reached · ${again}`
    case 'stalled':
      return `stalled: no progress · ${again}`
    default:
      return status
  }
}

// One short line for the status line under the prompt.
export function statusLine(s: State, now: number): string {
  if (s.status === 'met') return `GOAL MET · ${s.turns} forced turn(s) · ${fmtLeft(now - s.started)}`
  if (s.status !== 'active') return stopped(s.status)
  const tail = [`turn ${s.turns}/${s.max_turns}`, `${fmtLeft(s.deadline - now)} left`]
  if (s.max_tokens > 0) tail.push(`${fmtTokens(s.tokens)}/${fmtTokens(s.max_tokens)} tokens`)
  if (s.rest_since > 0) {
    return [`resting ${Math.floor((now - s.rest_since) / 60)}m on ${s.rest_on.join(', ')}`, ...tail].join(' · ')
  }
  if (s.last_check_rc !== null) tail.push(`check exit ${s.last_check_rc}`)
  return ['active', ...tail].join(' · ')
}

// What the status command prints. The transcript puts the plugin's name before
// the first line, so that line is the objective and the table starts under it.
export function statusText(s: State, now: number, dir: string, blocked: boolean): string {
  const lines = [
    s.objective === '' ? 'goal' : s.objective.length > 100 ? s.objective.slice(0, 100) + '...' : s.objective,
    `status:     ${s.status}`,
    `turns:      ${s.turns} of ${s.max_turns}`,
    s.status === 'active' ? `time left:  ${fmtLeft(s.deadline - now)}` : `ran for:    ${fmtLeft(s.last_check_at > 0 ? s.last_check_at - s.started : 0)}`,
    `tokens:     ${fmtTokens(s.tokens)}${s.max_tokens > 0 ? ` of ${fmtTokens(s.max_tokens)}` : ''}`,
    `last check: ${s.last_check_rc === null ? 'not run' : `exit ${s.last_check_rc}`}`,
    `last event: ${s.last_event}`,
  ]
  if (s.rest_since > 0) {
    lines.push(`resting on: ${s.rest_on.join(', ')} (for ${Math.floor((now - s.rest_since) / 60)} min)`)
  }
  if (s.stall_count > 1) {
    lines.push(`no progress: ${s.stall_count} forced turns in a row (pause at ${s.stall_stop})`)
  }
  if (s.check_edits > 0) {
    lines.push(`check.sh:   edited ${s.check_edits} time(s) since armed, armed copy is check.armed.sh`)
  }
  const briefs = briefsText(s)
  if (briefs !== '') {
    lines.push(`briefs:     ${briefs}`)
    if (s.briefs_missed > 0) lines.push(missedText(s))
  }
  lines.push(`state dir:  ${dir}`)
  if (blocked) lines.push('BLOCKED.md is present: the session is waiting for the user')
  return lines.join('\n')
}

export const limitsText = (s: State): string =>
  [
    fmtLeft(s.deadline - s.started),
    `${s.max_turns} turns`,
    ...(s.max_tokens > 0 ? [`${fmtTokens(s.max_tokens)} tokens`] : []),
  ].join(', ')

// The first message to Claude after a goal is started, and the brief it
// points to. `text` is the prompt: two lines in the transcript. `context` is
// what the brief tool returns: the objective and the rules of the run, which
// the transcript shows as one tool row the user can open. The system prompt is
// out of a user mod's reach where an organization manages Claude Code, so the
// rules travel this way and come back in short on review turns.
export function setupPrompt(objective: string, dir: string, s: State): Prompt {
  const text = `persist: goal armed. Limits: ${limitsText(s)}. Call the mcp__persist-mod__brief tool now: it returns the objective and the rules of this run. Then set the goal up and start working.
State folder: ${dir}`
  const context = `The user started a persist goal with ${cmd()}. The objective, in their words:

<objective>
${objective}
</objective>

Limits: ${limitsText(s)}. State folder: ${dir}

persist keeps this session on the goal. Each time you finish a turn it runs ${dir}/check.sh. While the check fails it sends you back with the output. It stops when the check passes, at a limit, or when you ask for the user.

The goal never outranks its limits. The Constraints and Non-goals in GOAL.md, and any permission that was denied, come first. Stopping to ask the user is a correct outcome of a run. Crossing a limit to finish is a failed run, even when the check passes.

Do this now:
1. Fill in ${dir}/GOAL.md: Objective, Acceptance, Non-goals, Constraints. Keep those four headings as they are: persist reads them back to you by name. Copy every limit the user stated into Constraints in the user's own words. Write Non-goals even when the user gave none: name the nearby work you will leave alone.
2. Write ${dir}/check.sh. It decides when you are done, so it must:
   - exit 0 only when every Acceptance line holds, and print why when it fails (you are shown the last 40 lines);
   - run real commands from the project root: tests, a build, a linter, a request to a running service, a grep on an output file;
   - finish inside 10 minutes and change nothing, because it runs after every turn;
   - for an outcome no command can verify (research, a document), require the deliverable files to exist with content and every "- [ ]" box in the Acceptance section to be ticked.
3. Call the mcp__persist-mod__check tool once. It must fail, and for the reason you expect: this run is the record that the check can fail. If it passes, the goal already holds or the check is too weak: fix the check or tell the user.
4. Tell the user the objective, the acceptance lines and the limits in a short message, then start working. Do not wait for a reply.

While the goal is active:
- Limits first. Before a step that touches something GOAL.md restricts, or that a permission prompt refused, write the question to ${dir}/BLOCKED.md and stop. persist lets that stop through and keeps the goal armed for the reply. A denied permission is an answer: leave it denied and ask.
- You need the user for anything else (a decision, a credential, an approval, an action that cannot be undone): the same way, BLOCKED.md, then stop.
- You hand work to a subagent or a teammate: put the limits that apply to its task in the brief, on a line that starts with \`Limits:\`. Write \`Limits: none\` when no limit touches the task. persist adds the goal's Constraints and Non-goals to a brief that has no such line, unless the user turned that off.
- Progress log. After each step that changes what you know, update ${dir}/PROGRESS.md: Done, Next, Assumptions, Dead ends. Keep it under 100 lines by merging old entries. persist reads this file to tell work from repetition.
- The user changes direction: edit GOAL.md to match, edit check.sh if the acceptance changed, add a dated line under Goal changes in PROGRESS.md, and continue in the same run.
- Acceptance belongs to the user. Change your plan as often as the evidence requires. Change the Acceptance section or check.sh only when the user asked for that change. persist keeps the first version as check.armed.sh, counts every edit, and reports the count to the user when the goal is met.
- You are waiting on outside work (CI, a deploy, a long job): call the mcp__persist-mod__rest tool with the minutes and the reason, then end your turn. persist wakes you when the time is up and uses no tokens until then. It also lets the session rest while a background agent is working.
- "No progress" from persist means the check output, PROGRESS.md and the working tree have not changed for several turns. Write what failed under Dead ends and switch approach, or write BLOCKED.md.
- The goal cannot be met: write the evidence to BLOCKED.md and stop.

Closing message. Call mcp__persist-mod__check when you think you are done. When it passes, your last message is the closing report, in exactly this shape:

GOAL MET
Changed: <what now exists or works, one line>
Proof: <the line of check output that shows it>
Left open: <what you did not do, or "nothing">

The first line is GOAL MET in capitals with nothing else on it. After that message persist runs the check itself and tells the user. If its check fails instead, it sends you back: the goal was not met, so carry on.`
  return { text, context }
}

// What the brief tool returns. A new goal gets the objective, the setup steps
// and the rules. A goal that is already set up (Claude is coming back to it
// after a resume, a handover from the persist skill, or a long run) gets the
// objective as GOAL.md has it and the rules, with nothing that asks for the
// setup again.
export function briefing(s: State, dir: string, goal: string): string {
  const full = setupPrompt(s.objective, dir, s).context
  const objective = section(goal, 'Objective').join(' ')
  if (objective === '' || objective.startsWith('<')) return full
  const rules = full.slice(full.indexOf('While the goal is active:'))
  return `This session has a persist goal, and it is already set up.

Objective, from GOAL.md: ${objective}

Limits: ${limitsText(s)}. Turn ${s.turns} of ${s.max_turns}. State folder: ${dir}

GOAL.md and check.sh stand as they are: read them, and read PROGRESS.md for where the work is. Do not write them again. persist runs ${dir}/check.sh each time you finish a turn. While the check fails it sends you back with the output. It stops when the check passes, at a limit, or when you ask for the user.

The goal never outranks its limits. The Constraints and Non-goals in GOAL.md, and any permission that was denied, come first. Stopping to ask the user is a correct outcome of a run. Crossing a limit to finish is a failed run, even when the check passes.

${rules}`
}

// The message for the continue and extend commands.
export function resumePrompt(dir: string, s: State, why: string, message: string): string {
  return [
    `persist: ${why} Turn ${s.turns} of ${s.max_turns}, limits ${limitsText(s)}.`,
    ...(message ? ['The user says:', message] : []),
    `Read GOAL.md and PROGRESS.md in ${dir} and carry on from the Next section. Call mcp__persist-mod__brief for the rules of the run.`,
  ].join('\n')
}

export function help(): string {
  const c = cmd()
  const row = (usage: string, what: string): string => `${`${c} ${usage}`.trimEnd().padEnd(c.length + 22)}${what}`
  return [
    `v${VERSION}: keep this session on a goal until its check passes.`,
    `${c} <objective> [for 6h] [max 100 turns] [max 2m tokens]   start a goal (defaults: 24h, 1000 turns)`,
    row('', 'status and the pane'),
    row('status | pane', 'one of the two'),
    row('check', 'run check.sh now'),
    row('continue [message]', 'send Claude back to the goal, after a pause or a resume'),
    `${c} extend [for 8h] [max 500 turns] [max 1m tokens]   bring back a goal that hit a limit or stalled`,
    row('limits [on|off]', "the goal's limits in agent briefs: the counts, or turn the adding on or off"),
    row('off', 'stop holding the session (state files are kept)'),
  ].join('\n')
}

// Limits in agent briefs. The lead is asked to write the limits that apply
// to an agent's task on a "Limits:" line of its brief. A brief without one
// gets the goal's Constraints and Non-goals appended as the block below, so an
// agent the lead spawns is bound by them too.

// The start of the block's second line. A brief that already holds it got the
// block before (a copy, a retry) and is left alone.
export const BRIEF_MARK = "persist: limits of this session's goal"

// Characters of each section the block carries, cut at whole lines. GOAL.md
// has the rest, and the block says where.
const BRIEF_CAP_CONSTRAINTS = 1200
const BRIEF_CAP_NON_GOALS = 600

// The real lines of the two sections an agent must keep to. A line that starts
// with "<" is the template's placeholder, not a limit.
export type GoalLimits = { constraints: string[]; nonGoals: string[] }
export function goalLimits(goal: string): GoalLimits {
  const real = (heading: string): string[] =>
    section(goal, heading)
      .map(line => line.trimEnd())
      .filter(line => !line.trimStart().startsWith('<'))
  return { constraints: real('Constraints'), nonGoals: real('Non-goals') }
}

// A line whose first characters, after a list, quote or numbered marker and
// bold, are "Limits:" or "LIMITS:". "Limits: none" counts: the lead looked and
// found none. A sentence that mentions limits further in is not the line.
// Lowercase "limits:" does not count, and neither does a line inside a fenced
// code block: both are far more often a key of a config file, and a brief
// wrongly taken for one that names its limits leaves the agent without them.
const LIMITS_LINE = /^[ \t]*(?:(?:[-+*>]|\d+[.)])[ \t]*)?(?:\*\*)?(?:Limits|LIMITS)(?:\*\*)?:/
const FENCE = /^[ \t]*(`{3,}|~{3,})/
export function hasLimitsLine(prompt: string): boolean {
  // The fence that opened the code block the line is in, "" outside one. Only
  // a fence of the same character, at least as long, with nothing after it
  // closes the block, and one never closed runs to the end.
  let fence = ''
  for (const line of prompt.split('\n')) {
    const f = FENCE.exec(line)
    if (fence !== '') {
      if (f !== null && f[1]![0] === fence[0] && f[1]!.length >= fence.length && line.trim() === f[1]) fence = ''
      continue
    }
    if (f !== null) fence = f[1]!
    else if (LIMITS_LINE.test(line)) return true
  }
  return false
}

// The block appended to a brief, or "" when GOAL.md holds no real limit.
export function limitsBlock(g: GoalLimits, dir: string): string {
  let left = 0
  const take = (lines: string[], cap: number): string[] => {
    const kept: string[] = []
    let used = 0
    for (const line of lines) {
      // The lines and the breaks between them.
      const cost = kept.length === 0 ? line.length : used + 1 + line.length
      if (cost > cap) break
      kept.push(line)
      used = cost
    }
    left += lines.length - kept.length
    return kept
  }
  const constraints = take(g.constraints, BRIEF_CAP_CONSTRAINTS)
  const nonGoals = take(g.nonGoals, BRIEF_CAP_NON_GOALS)
  if (g.constraints.length === 0 && g.nonGoals.length === 0) return ''
  return [
    '---',
    `${BRIEF_MARK}. They bind you too.`,
    ...(constraints.length > 0 ? ['Constraints:', ...constraints] : []),
    ...(nonGoals.length > 0 ? ['Out of scope:', ...nonGoals] : []),
    ...(left > 0 ? [`${left} more line(s) not shown. Full text: ${dir}/GOAL.md`] : []),
    'These limit what you change and run, not what you read or report. A limit about how the lead session works is not about you. If your task needs you to cross one, stop and tell the lead which one.',
  ].join('\n')
}

export type BriefKind = 'skipped' | 'named' | 'added' | 'bare'

// What an agent.spawn needs for the decision: its prompt, and the marks of a
// spawn whose prompt a rewrite does not reach or should not change.
export type SpawnFacts = { prompt: string; resume?: unknown; workflow?: unknown; fork?: boolean }

// Which kind a spawn under an active goal is. A rewrite is ignored on a
// resume, a workflow agent may run a placeholder prompt, and a fork already
// holds the lead's context, so those are skipped, as is a brief that has the
// block. `adding` is the user's setting, `block` what limitsBlock built.
export function briefKind(e: SpawnFacts, adding: boolean, block: string): BriefKind {
  if (e.resume !== undefined || e.workflow !== undefined || e.fork === true || e.prompt.includes(BRIEF_MARK)) {
    return 'skipped'
  }
  if (hasLimitsLine(e.prompt)) return 'named'
  return adding && block !== '' ? 'added' : 'bare'
}

// Briefs are counted when the spawn hook decides, before the engine starts the
// agent, so the counts are of briefs: a spawn that is refused later is one.
const briefTotal = (s: State): number => s.briefs_named + s.briefs_added + s.briefs_bare + s.briefs_skipped

// The counts by kind, a kind that is 0 left out.
const briefParts = (s: State): string =>
  [
    ...(s.briefs_named > 0 ? [`${s.briefs_named} named limits`] : []),
    ...(s.briefs_added > 0 ? [`${s.briefs_added} got them from persist`] : []),
    ...(s.briefs_bare > 0 ? [`${s.briefs_bare} had none`] : []),
    ...(s.briefs_skipped > 0 ? [`${s.briefs_skipped} skipped`] : []),
  ].join(', ')

// The counts for the briefs: line of /do status, "" before any brief was
// counted.
export function briefsText(s: State): string {
  const total = briefTotal(s)
  return total === 0 ? '' : `${total}: ${briefParts(s)}`
}

// The same counts as the pane's row, "" before any brief was counted. The row
// is cut at the pane's width, so the missed count comes before the parts that
// matter less.
export function briefsRow(s: State): string {
  if (briefTotal(s) === 0) return ''
  const parts = [
    ...(s.briefs_named > 0 ? [`${s.briefs_named} named limits`] : []),
    ...(s.briefs_added > 0 ? [`${s.briefs_added} added`] : []),
    ...(s.briefs_missed > 0 ? [`${s.briefs_missed} missed`] : []),
    ...(s.briefs_bare > 0 ? [`${s.briefs_bare} had none`] : []),
    ...(s.briefs_skipped > 0 ? [`${s.briefs_skipped} skipped`] : []),
  ]
  return `briefs: ${parts.join(' · ')}`
}

const missedText = (s: State): string =>
  `WARNING: ${s.briefs_missed} brief(s) did not reach the agent as persist wrote them`

const addingText = (on: boolean): string => `Adding the goal's limits to agent briefs: ${on ? 'on' : 'off'}.`

// What /do limits on and /do limits off answer.
export const limitsSet = (on: boolean): string => addingText(on)

// What /do limits prints: whether adding is on, and the counts.
export function limitsReport(s: State): string {
  const total = briefTotal(s)
  return [
    addingText(s.brief_limits),
    total === 0 ? 'No brief counted yet.' : `${total} brief${total === 1 ? '' : 's'}: ${briefParts(s)}`,
    ...(s.briefs_missed > 0 ? [missedText(s)] : []),
  ].join('\n')
}
