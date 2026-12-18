// persist: keep a Claude Code session working toward a goal until its check
// script passes, a limit is reached, or Claude asks for the user.
//
// A mod (a hooks module). What it does, by event:
//   session.start   adds the /do command, picks an active goal of this session back up
//   command.run     /do <objective> | status | pane | check | continue | extend | off
//   turn.complete   the main loop finished a turn: run check.sh and decide
//   tool.call       the three tools Claude gets while a goal is active
//   agent.spawn     adds the goal's limits to a brief that names none, and counts briefs
//   turn.start      an agent's first turn shows whether the limits reached it
//   ui.render       the pane
//
// A user's mod cannot block a stop through classic.Stop where an organization
// manages Claude Code (the built-in guard passes over that hook), so the run
// is held the other way: when a turn ends and the check still fails, persist
// submits the next prompt itself.
//
// The decisions live in core.ts as plain functions. This file reads, writes
// and draws. State is in <project>/.persist/<session id>/, as files the user
// can read and edit.
import type { EngineInterface, Register, Timer } from 'claude-code'

import {
  BRIEF_MARK,
  COMMANDS,
  OWNER_VERSION,
  brief,
  briefKind,
  briefing,
  briefsRow,
  closing,
  cmd,
  decide,
  extendState,
  fit,
  fmtLeft,
  fmtTokens,
  goalLimits,
  hash,
  help,
  isTemplateCheck,
  limitsBlock,
  limitsReport,
  limitsSet,
  limitsText,
  newState,
  normalize,
  nudge,
  parseArgs,
  resumePrompt,
  section,
  setCommand,
  shares,
  setupPrompt,
  statusLine,
  statusText,
  templates,
  trackCheck,
} from './core'
import type { BriefKind, Decision, Facts, GoalLimits, Limits, State } from './core'

type Engine = EngineInterface

const PANE = 'persist'
const TOOL_CHECK = 'mcp__persist-mod__check'
const TOOL_REST = 'mcp__persist-mod__rest'
const TOOL_BRIEF = 'mcp__persist-mod__brief'
const GOAL_FILES = ['GOAL.md', 'PROGRESS.md', 'check.sh', 'check.armed.sh', 'state.json', 'BLOCKED.md', 'BLOCKED.last.md']
// Seconds to wait before trying again after a turn that ended on an API error.
const RETRY_AFTER = [120, 300, 900, 1800, 3600, 3600]
const REST_MINUTES_MAX = 240

type Place = { sid: string; root: string; dir: string }

// What the pane and the status line draw, read from the state folder.
type View = {
  dir: string
  state: State | null
  objective: string
  next: string[]
  done: string[]
  blocked: boolean
  now: number
  note: string
  // The goal's Constraints and Non-goals, for the agent.spawn hook, which
  // reads no file.
  limits: GoalLimits
}

// These start over when the module reloads; everything that must last is in
// the state folder.
let view: View | null = null
let evaluating = false
let turnRunning = false
let toolsReady = false
let wake: Timer | null = null
let ticker: Timer | null = null
// Tokens seen since the last time they were written to state.json.
let unsaved = 0
let note = ''
// True once the line of a run that ended has been cleared by the next turn,
// so it is not put back after every later turn.
let endSeen = false
// The pane fits its room by default and cuts what does not fit. True after the
// person pressed "Show all": everything is drawn whole and the pane scrolls.
let showAll = false
// The closing messages shown as rows in the transcript, by row id.
const rows = new Map<string, string>()
let rowCount = 0

// Agent briefs counted since the last write to state.json, by kind. They are
// written with the tokens, so the agent.spawn hook writes no file.
type BriefCounts = Record<BriefKind | 'missed', number>
const NO_BRIEFS: BriefCounts = { named: 0, added: 0, bare: 0, skipped: 0, missed: 0 }
let briefs: BriefCounts = { ...NO_BRIEFS }
// Agents whose brief got the block and whose first turn has not started: that
// turn's prompt shows whether the block reached them.
const unchecked = new Set<string>()
// An agent's first turn may start before its spawn resolves with the agent's
// id. While a spawn with the block is in flight, the first turn of an agent
// nobody waits for yet is kept here, with whether its prompt had the block.
let spawning = 0
const early = new Map<string, boolean>()

const message = (err: unknown): string => String((err as { message?: unknown } | null)?.message ?? err)

async function nowSecs($: Engine): Promise<number> {
  return Math.floor((await $.clock.now()) / 1000)
}

// The session id becomes a directory name. Keep it to one safe path segment.
async function where($: Engine): Promise<Place | null> {
  const sid = await $.session.id()
  const root = await $.session.root()
  if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(sid) || root === '') return null
  return { sid, root, dir: `${root}/.persist/${sid}` }
}

// A file's text, or null when it is missing or cannot be read.
async function readText($: Engine, path: string): Promise<string | null> {
  try {
    if (!(await $.fs.exists(path))) return null
    return (await $.fs.read(path)) as string
  } catch {
    return null
  }
}

async function loadState($: Engine, dir: string): Promise<State | null> {
  const text = await readText($, `${dir}/state.json`)
  if (text === null) return null
  try {
    return normalize(JSON.parse(text))
  } catch {
    return null
  }
}

async function saveState($: Engine, dir: string, s: State): Promise<void> {
  await $.fs.write(`${dir}/state.json`, JSON.stringify(s, null, 2) + '\n')
}

// One line per decision in hook.log, so a long unattended run can be read
// back later: when, what persist decided, and the background agents it saw.
async function logEvent($: Engine, dir: string, decision: string, s: State, working: string[]): Promise<void> {
  try {
    const stamp = new Date(await $.clock.now()).toISOString().replace(/\.\d+Z$/, 'Z')
    const line = `${stamp} ${decision} turn=${s.turns} rc=${s.last_check_rc ?? '-'} agents=[${working.join(',')}]`
    const old = (await readText($, `${dir}/hook.log`)) ?? ''
    const lines = (old + line).split('\n')
    await $.fs.write(`${dir}/hook.log`, (lines.length > 2000 ? lines.slice(-1500) : lines).join('\n') + '\n')
  } catch {
    // The log is a convenience: a failed write must not stop a decision.
  }
}

type CheckRun = { rc: number; out: string; timedOut: boolean; text: string | null }

// Run check.sh from the project root with a time limit. Its output comes back
// as one stream, in the order it was written.
async function runCheck($: Engine, place: Place, timeoutSecs: number): Promise<CheckRun> {
  const path = `${place.dir}/check.sh`
  const text = await readText($, path)
  if (text === null) {
    return {
      rc: 1,
      out: `check.sh is missing from ${place.dir}. Write it: it must exit 0 only when the goal in GOAL.md is met.`,
      timedOut: false,
      text,
    }
  }
  try {
    const ran = await $.process.run(['bash', '-c', 'exec bash "$0" 2>&1 < /dev/null', path], {
      cwd: place.root,
      timeoutMs: timeoutSecs * 1000,
    })
    return { rc: ran.exitCode, out: (ran.stdout + ran.stderr).trimEnd(), timedOut: false, text }
  } catch (err) {
    // $.process.run rejects when the command cannot start or is still running
    // at the time limit.
    const why = message(err)
    const timedOut = /still running after|timed? ?out/i.test(why)
    return { rc: timedOut ? 142 : 127, out: timedOut ? '' : `check.sh could not run: ${why}`, timedOut, text }
  }
}

// Git HEAD and a fingerprint of the working tree's status; "" outside a
// repository. Part of what tells work from repetition.
async function treeOf($: Engine, root: string): Promise<string> {
  try {
    const inside = await $.process.run(['git', '-C', root, 'rev-parse', '--git-dir'], { timeoutMs: 10_000 })
    if (inside.exitCode !== 0) return ''
    const head = await $.process.run(['git', '-C', root, 'rev-parse', 'HEAD'], { timeoutMs: 10_000 })
    const status = await $.process.run(['git', '-C', root, 'status', '--porcelain'], { timeoutMs: 20_000 })
    return `${head.stdout.trim()} ${hash(status.stdout)}`
  } catch {
    return ''
  }
}

// Background agents that are doing work now. An idle teammate stays listed for
// the life of the session and would hold the run in rest for good, so only
// the working states count.
async function workingAgents($: Engine): Promise<string[]> {
  try {
    const list = await $.agent.list()
    return list
      .filter(a => a.status === 'running' || a.status === 'pending' || a.status === 'waiting')
      .map(a => `${a.type}:${a.status}`)
  } catch {
    return []
  }
}

function stopTimers(): void {
  wake?.cancel()
  wake = null
  ticker?.cancel()
  ticker = null
}

// Read the state folder again and redraw. Called after every change, and on a
// timer while a goal is active so the time left stays current.
async function refresh($: Engine): Promise<void> {
  try {
    const place = await where($)
    if (place === null) {
      view = null
      return
    }
    const state = await loadState($, place.dir)
    const goal = state === null ? '' : ((await readText($, `${place.dir}/GOAL.md`)) ?? '')
    const progress = state === null ? '' : ((await readText($, `${place.dir}/PROGRESS.md`)) ?? '')
    const objective = section(goal, 'Objective').join(' ')
    const now = await nowSecs($)
    view = {
      dir: place.dir,
      state,
      objective: objective === '' || objective.startsWith('<') ? (state?.objective ?? '') : objective,
      next: section(progress, 'Next').slice(0, 30),
      done: section(progress, 'Done').slice(-40),
      blocked: state !== null && (await $.fs.exists(`${place.dir}/BLOCKED.md`).catch(() => false)),
      now,
      note,
      limits: goalLimits(goal),
    }
    const mine = state !== null && state.owner_version >= OWNER_VERSION
    if (state === null || state.status === 'off' || !mine || (state.status !== 'active' && endSeen)) {
      $.ui.status(undefined)
    } else {
      $.ui.status(statusLine(state, now) + (note ? ` · ${note}` : ''))
    }
    if (state?.status !== 'active' || !mine) {
      ticker?.cancel()
      ticker = null
    }
    $.ui.invalidate('ui.render')
  } catch {
    // Drawing is never worth failing a hook for.
  }
}

function startTicker($: Engine): void {
  if (ticker !== null) return
  ticker = $.clock.every(30_000, () => {
    void refresh($)
  })
}

// The three tools Claude gets while a goal is active. Registered when a goal is
// armed or picked up, so a session with no goal carries no extra tools.
async function ensureTools($: Engine): Promise<void> {
  if (toolsReady) return
  try {
    await $.tool.register({
      name: 'check',
      title: 'persist check',
      description:
        "Run the persist goal's check.sh the way persist does at the end of every turn, and return its output and exit code. Exit 0 means the goal is met. Use it to see where you stand and before you report the goal as met. It changes nothing.",
      inputSchema: { type: 'object', properties: {} },
      isDeferred: false,
      isReadOnly: true,
    })
    await $.tool.register({
      name: 'brief',
      title: 'persist brief',
      description:
        "Return the objective and the rules of this session's persist goal: what to set up, what to do when you need the user or have to wait, and how to close. Call it when persist asks you to, and again whenever the rules have left your context. It changes nothing.",
      inputSchema: { type: 'object', properties: {} },
      isDeferred: false,
      isReadOnly: true,
    })
    await $.tool.register({
      name: 'rest',
      title: 'persist rest',
      description:
        'Tell persist you are waiting on outside work (CI, a deploy, a long job) and should not be sent back to work yet. After calling it, end your turn: persist wakes you when the minutes are up, and uses no tokens until then. minutes: 1 to 240, or 0 to cancel a rest. reason: what you are waiting for.',
      inputSchema: {
        type: 'object',
        properties: {
          minutes: { type: 'number', description: 'How long to rest, 1 to 240. 0 cancels a rest.' },
          reason: { type: 'string', description: 'What you are waiting for, in a few words.' },
        },
        required: ['minutes', 'reason'],
      },
      isDeferred: false,
    })
    toolsReady = true
  } catch {
    // Without the tools Claude can still run check.sh itself; the run goes on.
  }
}

// Start a turn with a message from persist. A prompt the session refuses (the
// user pressed Esc and has typed nothing since, or a headless run reached a
// limit) is not retried: the next turn that ends is evaluated afresh.
function send($: Engine, text: string): void {
  const refused = (why: string) => {
    // A one-shot headless run (claude -p "/do ...") ends before a prompt
    // can be sent. Leave no goal behind that claims to be active.
    if (/no session is bound|not available in this mode/.test(why)) {
      void neverStarted($)
      return
    }
    note = /session was stopped|removed from the queue/.test(why)
      ? 'held: you stopped the turn, persist goes on after your next message'
      : `held: ${why.slice(0, 80)}`
    void refresh($)
  }
  void $.prompt.submit({ text }).then(
    sent => {
      if (sent.drop !== undefined) refused(sent.drop)
    },
    err => refused(message(err)),
  )
}

async function neverStarted($: Engine): Promise<void> {
  try {
    const place = await where($)
    const s = place === null ? null : await loadState($, place.dir)
    if (place === null || s === null || s.status !== 'active') return
    await saveState($, place.dir, {
      ...s,
      status: 'off',
      last_event: 'not started: the session ended before persist could send its first prompt',
    })
    await logEvent($, place.dir, 'not-started', s, [])
    stopTimers()
  } catch {
    // The session is going away; there is nobody left to tell.
  }
}

// Start a turn from the command or from a button. Where the person typed the
// command or pressed the button, the turn counts as theirs. From an SDK host
// the engine refuses a prompt submitted inside the command's own hook, so it
// goes out from a timer once the hook has returned.
function kick($: Engine, text: string, consent: string | null): void {
  const later = () => {
    $.clock.after(50, () => send($, text))
  }
  if (consent === null) {
    later()
    return
  }
  void $.prompt.submit({ text, consent }).then(sent => {
    if (sent.drop !== undefined) later()
  }, later)
}

// Tell the user a run ended or paused. The message goes into the transcript
// as a row of its own, which keeps its line breaks and stays where the run
// ended, and out as a toast and a native notification for someone who is not
// looking. Where no surface draws rows (a headless host, an older build), the
// caller gets the message on one line and the rest goes to the log.
// Resolves to the text for the line under Claude's answer, or null.
async function conclude($: Engine, place: Place, s: State, text: string, fromTurn: boolean): Promise<string | null> {
  const headline = text.split('\n')[0] ?? text
  $.ui.toast(headline, { timeoutMs: 10_000 })
  void $.ui.notify(text.split('\n').slice(0, 3).join('\n'), { title: 'persist' }).catch(() => undefined)

  rowCount += 1
  const id = `persist-${s.started}-${await nowSecs($)}-${rowCount}`
  rows.set(id, text)
  let isPlaced = false
  try {
    isPlaced = (await $.ui.place({ id })).isPlaced
  } catch {
    isPlaced = false
  }
  await saveState($, place.dir, { ...s, closing: text, closing_id: isPlaced ? id : '' }).catch(() => undefined)
  if (isPlaced) return null

  rows.delete(id)
  const line = brief(text)
  const rest = text.split('\n').filter(part => part.trim() !== '')
  for (const part of fromTurn ? rest.slice(1) : rest) {
    if (fromTurn && line.endsWith(part.replace(/^Result: /, ''))) continue
    $.ui.log(part)
  }
  return fromTurn ? line : null
}

function armWake($: Engine, atSecs: number, now: number): void {
  wake?.cancel()
  const ms = Math.max(1, atSecs - now) * 1000
  wake = $.clock.after(ms, () => {
    wake = null
    // A turn that is running now ends in its own evaluation.
    if (turnRunning) return
    void evaluate($, false).catch(() => undefined)
  })
}

// Run the check and decide what happens next. `fromTurn` is true when a turn
// of the main loop just ended: the text this returns is then shown under
// Claude's answer. From a timer the text goes to the transcript as a log line.
async function evaluate($: Engine, fromTurn: boolean): Promise<string | null> {
  if (evaluating) return null
  evaluating = true
  let acted = false
  try {
    const place = await where($)
    if (place === null) return null
    let s = await loadState($, place.dir)
    // Every path that is not "goal active and ours" does nothing, so a broken
    // or missing state can never hold a session.
    if (s === null || s.status !== 'active' || s.owner_version < OWNER_VERSION) return null
    acted = true
    // A resumed session may reach this point with no session.start of its own.
    await ensureTools($)
    startTicker($)

    wake?.cancel()
    wake = null
    note = ''
    const { dir } = place
    const goal = (await readText($, `${dir}/GOAL.md`)) ?? ''
    const progress = (await readText($, `${dir}/PROGRESS.md`)) ?? ''

    // 1. Claude asked for the user. Let the session stop once; the goal stays armed.
    const question = await readText($, `${dir}/BLOCKED.md`)
    if (question !== null) {
      await $.fs.rename(`${dir}/BLOCKED.md`, `${dir}/BLOCKED.last.md`)
      const now = await nowSecs($)
      const d = decide(withTokens(s), { ...NO_FACTS, now, blocked: true })
      await saveState($, dir, d.state)
      await logEvent($, dir, 'paused', d.state, [])
      return conclude(
        $,
        place,
        d.state,
        closing('paused', d.state, {
          now,
          dir,
          goal,
          progress,
          rc: 0,
          question: question.split('\n').slice(0, 8).join('\n').slice(0, 600),
        }),
        fromTurn,
      )
    }

    // 2. Run the acceptance check.
    $.ui.status('running check.sh')
    const check = await runCheck($, place, s.check_timeout)
    const tree = await treeOf($, place.root)
    const working = await workingAgents($)

    // The check can run for minutes. Meanwhile the person may have turned the
    // goal off, or Claude may have asked for a rest. Read the state again and
    // decide on that, so nothing written during the check is undone.
    const latest = await loadState($, dir)
    if (latest === null || latest.status !== 'active' || latest.owner_version < OWNER_VERSION) return null
    s = withTokens(latest)
    const now = await nowSecs($)
    const afterError = s.errors > 0
    const tracked = trackCheck(s, check.text)
    if (tracked.arm && check.text !== null) await $.fs.write(`${dir}/check.armed.sh`, check.text)
    const facts: Facts = {
      now,
      blocked: false,
      rc: check.rc,
      out: check.out,
      timedOut: check.timedOut,
      checkIsReal: check.text !== null && !isTemplateCheck(check.text),
      checkChanged: tracked.changed,
      goalSha: hash(goal),
      progressSha: hash(progress),
      tree,
      working,
    }
    const d: Decision = decide(tracked.state, facts)
    await saveState($, dir, d.state)

    if (d.kind === 'rest') {
      await logEvent($, dir, 'rest', d.state, facts.working)
      armWake($, d.wakeAt, now)
      return null
    }
    if (d.kind === 'continue') {
      await logEvent($, dir, d.checkin ? 'check-in' : 'continue', d.state, facts.working)
      const prompt = nudge(d, {
        now,
        dir,
        goal,
        out: check.out,
        rc: check.rc,
        timedOut: check.timedOut,
        checkChanged: tracked.changed,
      })
      const text = `${prompt.text}\n\n${prompt.context}`
      send($, afterError ? `persist: the last turn ended on an API error. Pick up where you left off.\n${text}` : text)
      return null
    }
    await logEvent($, dir, d.kind, d.state, facts.working)
    if (d.kind === 'paused') return null
    return conclude($, place, d.state, closing(d.kind, d.state, { now, dir, goal, progress, rc: check.rc }), fromTurn)
  } finally {
    evaluating = false
    if (acted) await refresh($)
  }
}

// Add the tokens and the agent briefs seen since the last write to a state
// that is about to be saved.
function withTokens(s: State): State {
  const counted = withBriefs({ ...s, tokens: s.tokens + unsaved })
  unsaved = 0
  briefs = { ...NO_BRIEFS }
  return counted
}

// A state with the brief counts not yet written added, for what is shown.
function withBriefs(s: State): State {
  return {
    ...s,
    briefs_named: s.briefs_named + briefs.named,
    briefs_added: s.briefs_added + briefs.added,
    briefs_bare: s.briefs_bare + briefs.bare,
    briefs_skipped: s.briefs_skipped + briefs.skipped,
    briefs_missed: s.briefs_missed + briefs.missed,
  }
}

// What a spawn under the goal becomes: the event to pass on and its kind, or
// null kind for a spawn this mod leaves alone. Reads the view only.
function briefSpawn<E extends { prompt: string; resume?: unknown; workflow?: unknown; fork?: boolean }>(
  e: E,
): { out: E; kind: BriefKind | null } {
  const v = view
  const s = v?.state ?? null
  // No goal, or one that is off, over or the persist skill's: untouched.
  if (v === null || s === null || s.status !== 'active' || s.owner_version < OWNER_VERSION) return { out: e, kind: null }
  const block = limitsBlock(v.limits, v.dir)
  const kind = briefKind(e, s.brief_limits, block)
  return { out: kind === 'added' ? { ...e, prompt: `${e.prompt}\n\n${block}` } : e, kind }
}

// A spawn whose brief got the block resolved: wait for the agent's first turn,
// or judge it now if that turn already started.
function awaitFirstTurn(agentId: string | undefined): void {
  if (agentId === undefined) return
  const reached = early.get(agentId)
  if (reached === undefined) unchecked.add(agentId)
  else if (!reached) briefs.missed += 1
  early.delete(agentId)
}

// An agent's turn starts. Its first prompt is its brief as the agent.spawn
// hooks left it: one persist added to must still carry the block. A run whose
// steps no hook sees, and a continued turn, start with "": that says nothing
// about the brief, so the agent is forgotten and nothing is counted.
function firstTurn(agentId: string, text: string): void {
  const reached = typeof text !== 'string' || text === '' || text.includes(BRIEF_MARK)
  if (unchecked.has(agentId)) {
    unchecked.delete(agentId)
    if (!reached) briefs.missed += 1
  } else if (spawning > 0 && !early.has(agentId)) {
    early.set(agentId, reached)
  }
}

const NO_FACTS: Facts = {
  now: 0,
  blocked: false,
  rc: 1,
  out: '',
  timedOut: false,
  checkIsReal: false,
  checkChanged: false,
  goalSha: '',
  progressSha: '',
  tree: '',
  working: [],
}

// A turn of the main loop ended on an API error or a refusal. An error is
// usually passing (a rate limit, an overloaded API), so wait and try again,
// a little longer each time. A refusal is not, so hand it to the user.
async function turnFailed($: Engine, reason: 'error' | 'refusal'): Promise<string | null> {
  const place = await where($)
  if (place === null) return null
  const s = await loadState($, place.dir)
  if (s === null || s.status !== 'active' || s.owner_version < OWNER_VERSION) return null
  const now = await nowSecs($)
  wake?.cancel()
  wake = null
  if (reason === 'refusal') {
    const next: State = { ...s, last_event: 'paused: the model refused the last turn' }
    await logEvent($, place.dir, 'refusal', next, [])
    return conclude(
      $,
      place,
      next,
      `PERSIST: PAUSED - THE MODEL REFUSED THE LAST TURN\nThe goal stays armed. Change the request or the goal, then ${cmd()} continue.\nState: ${place.dir}`,
      true,
    )
  }
  // A usage limit that is used up (the five-hour or the weekly window) is not
  // an error to retry against: wait until the window resets, then go on.
  const reset = await limitReset($, now)
  if (reset !== null) {
    const at = new Date(reset.at * 1000).toISOString().slice(11, 16) + 'Z'
    const next: State = { ...s, last_event: `usage limit reached (${reset.kind}), waiting until ${at}` }
    await saveState($, place.dir, next)
    await logEvent($, place.dir, 'limit-wait', next, [])
    note = `usage limit (${reset.kind}), back at ${at}`
    armWake($, reset.at + 60, now)
    return null
  }
  const errors = s.errors + 1
  const delay = RETRY_AFTER[errors - 1]
  if (delay === undefined) {
    const next: State = { ...s, errors, last_event: `paused: ${errors} API errors in a row` }
    await logEvent($, place.dir, 'error-paused', next, [])
    return conclude(
      $,
      place,
      next,
      `PERSIST: PAUSED - ${errors} API ERRORS IN A ROW\nThe goal stays armed. When the API is back: ${cmd()} continue\nState: ${place.dir}`,
      true,
    )
  }
  await saveState($, place.dir, {
    ...s,
    errors,
    last_event: `API error ${errors}, retry in ${Math.round(delay / 60)} min`,
  })
  await logEvent($, place.dir, 'error-retry', s, [])
  note = `API error, retry in ${Math.round(delay / 60)}m`
  armWake($, now + delay, now)
  return null
}

// When the usage windows that are used up reset, as epoch seconds: the latest
// of them, since every one has to reset before a request goes through. Null
// when none is used up, or when the session cannot say.
async function limitReset($: Engine, now: number): Promise<{ kind: string; at: number } | null> {
  try {
    const usage = await $.session.usage()
    let latest: { kind: string; at: number } | null = null
    for (const window of usage.rateLimits ?? []) {
      if (window.percentUsed < 100 || window.resetsAt === undefined) continue
      const at = Math.floor(Date.parse(window.resetsAt) / 1000)
      if (!Number.isFinite(at) || at <= now) continue
      if (latest === null || at > latest.at) latest = { kind: window.kind, at }
    }
    return latest
  } catch {
    return null
  }
}

// The check tool, the check command and the pane's button: run the check the way
// an evaluation does and record the result. It never ends the goal.
async function checkNow($: Engine): Promise<{ text: string; rc: number } | null> {
  const place = await where($)
  if (place === null) return null
  const before = await loadState($, place.dir)
  if (before === null) return null
  const check = await runCheck($, place, before.check_timeout)
  // Record the result on the state as it is now: see evaluate.
  const s = (await loadState($, place.dir)) ?? before
  const tracked = trackCheck(s, check.text)
  if (tracked.arm && check.text !== null) await $.fs.write(`${place.dir}/check.armed.sh`, check.text)
  const real = check.text !== null && !isTemplateCheck(check.text)
  await saveState($, place.dir, {
    ...tracked.state,
    last_check_rc: check.rc,
    last_check_at: await nowSecs($),
    last_check_out: check.out.split('\n').slice(-14).join('\n').slice(-1500),
    fail_seen: tracked.state.fail_seen || (check.rc !== 0 && real),
  })
  await refresh($)
  const verdict = check.timedOut ? `check.sh timed out after ${s.check_timeout}s` : `check.sh exit ${check.rc}`
  const out = check.out.split('\n').slice(-40).join('\n').slice(-2500).trim()
  return { text: `${out || '(no output)'}\n${verdict}`, rc: check.rc }
}

// Open the pane. Resolves to a line that says why when it is not drawn, so a
// person who asked for it is not left looking for it.
async function openPane($: Engine): Promise<string> {
  await refresh($)
  try {
    const opened = await $.ui.open({ id: PANE, title: 'persist', closeOnEscape: true })
    return opened.isPlaced ? '' : `pane not shown: ${opened.reason}`
  } catch (err) {
    return `pane not shown: ${message(err)}`
  }
}

async function setOff($: Engine): Promise<string> {
  const place = await where($)
  const s = place === null ? null : await loadState($, place.dir)
  if (place === null || s === null) return 'no goal for this session'
  // The counts kept in memory are written now, as an evaluation would: no turn
  // of a goal that is off is evaluated, and the next goal starts from 0. A goal
  // that was not running under the mod gets none, as it gets none from evaluate.
  const live = s.status === 'active' && s.owner_version >= OWNER_VERSION
  await saveState($, place.dir, { ...(live ? withTokens(s) : s), status: 'off', last_event: 'turned off by the user' })
  stopTimers()
  note = ''
  await refresh($)
  return `off. State kept in ${place.dir}`
}

// The continue command, and the pane's Continue button.
async function goOn($: Engine, text: string, consent: string | null): Promise<string> {
  const place = await where($)
  const s = place === null ? null : await loadState($, place.dir)
  if (place === null || s === null) return `no goal for this session. Start one with ${cmd()} <objective>`
  if (s.status === 'met') return `the goal was met. Start a new one with ${cmd()} <objective>`
  if (s.status !== 'active' && s.status !== 'off') {
    return `the goal ended on ${s.status.replace('_', ' ')}. ${cmd()} extend brings it back.`
  }
  const next: State = {
    ...s,
    status: 'active',
    owner_version: OWNER_VERSION,
    // A goal handed over from the persist skill carries its check's fingerprint
    // in the skill's hash. Forget the last one seen, so the first look here
    // records the check instead of counting an edit that never happened.
    check_sha: s.owner_version < OWNER_VERSION ? '' : s.check_sha,
    rest_since: 0,
    rest_until: 0,
    rest_on: [],
    errors: 0,
    last_event: 'resumed by the user',
  }
  await saveState($, place.dir, next)
  await ensureTools($)
  startTicker($)
  note = ''
  endSeen = false
  await refresh($)
  kick($, resumePrompt(place.dir, next, 'the user resumed the goal.', text), consent)
  return `active, turn ${next.turns} of ${next.max_turns}, ${fmtLeft(next.deadline - (await nowSecs($)))} left`
}

// The extend command, and the pane's Extend button.
async function extend($: Engine, limits: Limits, consent: string | null): Promise<string> {
  const place = await where($)
  const s = place === null ? null : await loadState($, place.dir)
  if (place === null || s === null) return `no goal for this session. Start one with ${cmd()} <objective>`
  if (s.status === 'met') return `the goal was met. Start a new one with ${cmd()} <objective>`
  const now = await nowSecs($)
  const next = extendState(s, limits, now)
  await saveState($, place.dir, next)
  await ensureTools($)
  startTicker($)
  note = ''
  endSeen = false
  await refresh($)
  kick($, resumePrompt(place.dir, next, 'the user extended the goal.', ''), consent)
  const tokens = next.max_tokens > 0 ? `, ${fmtTokens(next.tokens)} of ${fmtTokens(next.max_tokens)} tokens` : ''
  return `active again\ntime left: ${fmtLeft(next.deadline - now)}\nturns:     ${next.turns} used, limit ${next.max_turns}${tokens}`
}

// A new goal: write the state folder and hand the setup to Claude.
async function arm($: Engine, objective: string, limits: Limits, consent: string | null): Promise<string> {
  const place = await where($)
  if (place === null) return 'this session has no usable id or project folder'
  const { dir, root } = place
  const now = await nowSecs($)

  // A goal that is running is not replaced by a slip of the keyboard: a
  // mistyped "/do statsu" would otherwise end it.
  const running = await loadState($, dir)
  if (running !== null && running.status === 'active') {
    const what = running.objective.length > 80 ? running.objective.slice(0, 80) + '...' : running.objective
    return `a goal is already active here: ${what}\nTo steer it, type the change as a normal message. To replace it, run ${cmd()} off first.`
  }

  // A new goal replaces one that ended. Keep the old files for reference.
  if (await $.fs.exists(`${dir}/state.json`)) {
    for (const file of GOAL_FILES) {
      if (await $.fs.exists(`${dir}/${file}`)) await $.fs.rename(`${dir}/${file}`, `${dir}/history/${now}/${file}`)
    }
  }
  const s = newState(now, limits, objective)
  await saveState($, dir, s)
  await $.fs.write(`${dir}/GOAL.md`, templates.goal)
  await $.fs.write(`${dir}/PROGRESS.md`, templates.progress)
  await $.fs.write(`${dir}/check.sh`, templates.check)

  // Keep session state out of commits without touching the tracked .gitignore.
  try {
    const git = await $.process.run(['git', '-C', root, 'rev-parse', '--git-path', 'info/exclude'], {
      timeoutMs: 10_000,
    })
    if (git.exitCode === 0 && git.stdout.trim() !== '') {
      const rel = git.stdout.trim()
      const path = rel.startsWith('/') ? rel : `${root}/${rel}`
      const old = (await readText($, path)) ?? ''
      if (!old.split('\n').includes('.persist/')) {
        await $.fs.write(path, old + (old === '' || old.endsWith('\n') ? '' : '\n') + '.persist/\n')
      }
    }
  } catch {
    // Not a repository, or git is missing: nothing to exclude.
  }

  unsaved = 0
  // A new goal counts its own briefs.
  briefs = { ...NO_BRIEFS }
  unchecked.clear()
  note = ''
  endSeen = false
  await ensureTools($)
  startTicker($)
  await logEvent($, dir, 'armed', s, [])
  await refresh($)
  kick($, setupPrompt(objective, dir, s).text, consent)
  return `armed: ${objective.length > 140 ? objective.slice(0, 140) + '...' : objective}\nlimits: ${limitsText(s)}\nstate:  ${dir}`
}

async function runCommand($: Engine, args: string, typed: boolean): Promise<string> {
  const place = await where($)
  const s = place === null ? null : await loadState($, place.dir)
  const parsed = parseArgs(args, s !== null)
  const consent = typed ? `Typed ${cmd()} ${args}`.slice(0, 4000) : null
  switch (parsed.mode) {
    case 'help':
      return help()
    case 'error':
      return parsed.text
    case 'pane': {
      const why = await openPane($)
      return [...(typed && why ? [why] : []), ...(s === null ? [`no goal for this session yet. Start one with ${cmd()} <objective>`] : [])].join('\n')
    }
    case 'status': {
      const why = parsed.pane ? await openPane($) : ''
      const tail = typed && why ? `\n${why}` : ''
      if (place === null || s === null) {
        const others = place === null ? [] : await $.fs.list(`${place.root}/.persist`).catch(() => [])
        const names = others.filter(entry => entry.kind === 'dir').map(entry => entry.name)
        return [
          `no goal for this session. Start one with ${cmd()} <objective>`,
          ...(names.length > 0 ? ['other sessions with state in this project:', ...names] : []),
        ].join('\n') + tail
      }
      await refresh($)
      return statusText(withBriefs(s), await nowSecs($), place.dir, view?.blocked ?? false) + tail
    }
    case 'limits': {
      if (place === null || s === null) return `no goal for this session. Start one with ${cmd()} <objective>`
      if (parsed.set === undefined) return limitsReport(withBriefs(s))
      await saveState($, place.dir, { ...s, brief_limits: parsed.set })
      await refresh($)
      return limitsSet(parsed.set)
    }
    case 'off':
      return setOff($)
    case 'check': {
      const ran = await checkNow($)
      return ran === null ? 'no goal for this session' : ran.text
    }
    case 'continue':
      if (s !== null) void $.ui.open({ id: PANE, title: 'persist', closeOnEscape: true }).catch(() => undefined)
      return goOn($, parsed.message, consent)
    case 'extend':
      if (s !== null) void $.ui.open({ id: PANE, title: 'persist', closeOnEscape: true }).catch(() => undefined)
      return extend($, parsed.limits, consent)
    case 'new':
      // The pane opens here because the person asked for the goal: a pane
      // opened by their own command is placed at any terminal width.
      if (s?.status !== 'active') {
        void $.ui.open({ id: PANE, title: 'persist', closeOnEscape: true }).catch(() => undefined)
      }
      return arm($, parsed.objective, parsed.limits, consent)
  }
}

const usageTotal = (
  u:
    | {
        input_tokens?: number
        output_tokens?: number
        cache_read_input_tokens?: number
        cache_creation_input_tokens?: number
      }
    | undefined,
): number =>
  u === undefined
    ? 0
    : (u.input_tokens ?? 0) +
      (u.output_tokens ?? 0) +
      (u.cache_read_input_tokens ?? 0) +
      (u.cache_creation_input_tokens ?? 0)

// The command, under whichever of its names this session gave it.
async function answer($: Engine, e: { args: string; origin?: { kind: string } }): Promise<{ text?: string }> {
  try {
    const text = await runCommand($, e.args, e.origin?.kind === 'composer')
    return text === '' ? {} : { text }
  } catch (err) {
    return { text: `failed: ${message(err)}` }
  }
}

// A tool of persist's whose hook failed still answers Claude, so the turn goes on.
const toolFailed = () => ({
  result: 'persist: this tool failed. The state folder is under .persist/ in the project root; run check.sh there with bash.',
})

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    try {
      const place = await where($)
      const s = place === null ? null : await loadState($, place.dir)
      if (s !== null && s.status === 'active') {
        if (s.owner_version < OWNER_VERSION) {
          $.ui.toast(`this goal was started with the persist skill (/persist:persist). ${cmd()} continue hands it to persist-mod.`, {
            timeoutMs: 10_000,
          })
        } else {
          // An active goal of this session: a resume, or the module reloaded.
          // The run goes on after the next turn; nothing starts by itself.
          await ensureTools($)
          startTicker($)
          const now = await nowSecs($)
          if (s.rest_until > now) armWake($, s.rest_until, now)
        }
      }
      await refresh($)
    } catch (err) {
      $.ui.log(`persist did not start: ${message(err)}`)
    }
    // Last, so a refused name leaves the rest of this hook done. Claude Code
    // refuses a name another command holds: take the first one that is free.
    let refusal = ''
    for (const name of COMMANDS) {
      try {
        await $.command.register({
          name,
          description: 'Keep this session on a goal until its check passes',
          argumentHint: '[objective [for 6h] [max 100 turns] | status | check | continue | extend | off]',
          immediate: true,
        })
        setCommand(name)
        if (refusal !== '') $.ui.log(`/${COMMANDS[0]} is taken in this session, so the command is /${name}. ${refusal}`)
        refusal = ''
        break
      } catch (err) {
        refusal = message(err)
      }
    }
    if (refusal !== '') $.ui.log(`no command could be added: ${refusal}`)
    return next(e)
  })

  // A /clear ends the conversation and the process goes on under a new
  // session id, with no session.start: forget what belonged to the old one.
  on('session.end', ($, e, next) => {
    if (e.reason === 'clear') {
      stopTimers()
      view = null
      note = ''
      unsaved = 0
      turnRunning = false
      endSeen = false
      rows.clear()
      showAll = false
      briefs = { ...NO_BRIEFS }
      unchecked.clear()
      early.clear()
      $.ui.status(undefined)
      $.ui.invalidate('ui.render')
    }
    return next(e)
  })

  on('command.run', { command: 'do' }, answer)
  on('command.run', { command: 'persist-mod' }, answer)

  on('turn.start', ($, e, next) => {
    if (e.agentId === undefined) {
      turnRunning = true
      // The line of a run that ended stays until the next turn starts.
      if (view?.state != null && view.state.status !== 'active') {
        endSeen = true
        $.ui.status(undefined)
      }
    } else {
      try {
        firstTurn(e.agentId, e.text)
      } catch {
        // The self-check is a count: it never holds an agent's turn.
      }
    }
    return next(e)
  })

  // Limits in agent briefs. A spawn under an active goal of this mod's is
  // counted by its kind, and a brief that names no limits gets the goal's
  // appended. The hook reads only the view refresh() keeps and writes
  // nothing, so a session with no goal sees no change and no file access.
  // Whatever fails here, the spawn goes on with its own prompt.
  on('agent.spawn', async ($, e, next) => {
    let out = e
    let kind: BriefKind | null = null
    try {
      const got = briefSpawn(e)
      out = got.out
      kind = got.kind
      if (kind !== null) briefs[kind] += 1
    } catch {
      out = e
      kind = null
    }
    if (kind !== 'added') return next(out)
    // The agent's first turn may start at any point until the id is booked,
    // so the spawn counts as in flight until then, whatever happens.
    spawning += 1
    try {
      const started = await next(out)
      try {
        awaitFirstTurn(started.deny === undefined ? started.agentId : undefined)
      } catch {
        // The self-check is a count: it never holds a spawn.
      }
      return started
    } finally {
      spawning -= 1
      if (spawning === 0) early.clear()
    }
  }).catch(($, e, next) => next(e))

  on('turn.complete', async ($, e, next) => {
    unsaved += usageTotal(e.usage)
    // A subagent's turn: only its tokens matter here.
    if (e.agentId !== undefined) return next(e)
    turnRunning = false
    let text: string | null = null
    try {
      if (e.reason === 'answer') {
        text = await evaluate($, true)
      } else if (e.reason === 'error' || e.reason === 'refusal') {
        text = await turnFailed($, e.reason)
        await refresh($)
      }
      // An interrupted turn (Esc) is left alone: the session refuses a prompt
      // until the person types again, and that turn's end is evaluated.
    } catch (err) {
      $.ui.log(`persist could not evaluate this turn: ${message(err)}`)
    }
    const beneath = await next(e)
    return text === null ? beneath : { ...beneath, text }
  })

  on('tool.call', { tool: TOOL_CHECK }, async $ => {
    const ran = await checkNow($)
    if (ran === null) return { result: 'persist: no goal in this session.' }
    const tail =
      ran.rc === 0
        ? '\nThe check passes. End your turn with the closing report (GOAL MET, Changed, Proof, Left open). persist runs the check itself when the turn ends.'
        : ''
    return { result: ran.text + tail }
  }).catch(toolFailed)

  on('tool.call', { tool: TOOL_BRIEF }, async $ => {
    const place = await where($)
    const s = place === null ? null : await loadState($, place.dir)
    if (place === null || s === null) return { result: 'persist: no goal in this session.' }
    return { result: briefing(s, place.dir, (await readText($, `${place.dir}/GOAL.md`)) ?? '') }
  }).catch(toolFailed)

  on('tool.call', { tool: TOOL_REST }, async ($, e) => {
    const input = e as unknown as { minutes?: unknown; reason?: unknown; agentId?: string }
    if (input.agentId !== undefined) {
      return { result: 'persist: only the main session can rest. Report back to it instead.' }
    }
    const place = await where($)
    const s = place === null ? null : await loadState($, place.dir)
    if (place === null || s === null || s.status !== 'active') return { result: 'persist: no active goal in this session.' }
    const minutes = Math.floor(Number(input.minutes))
    if (!Number.isFinite(minutes) || minutes < 0 || minutes > REST_MINUTES_MAX) {
      return { result: `persist: minutes must be 0 to ${REST_MINUTES_MAX}.` }
    }
    const reason = String(input.reason ?? 'waiting').replace(/\s+/g, ' ').slice(0, 120)
    const now = await nowSecs($)
    if (minutes === 0) {
      await saveState($, place.dir, { ...s, rest_until: 0, rest_reason: '', rest_since: 0, rest_on: [] })
      await refresh($)
      return { result: 'persist: rest cancelled.' }
    }
    await saveState($, place.dir, { ...s, rest_until: now + minutes * 60, rest_reason: reason })
    await refresh($)
    return {
      result: `persist: resting ${minutes} min (${reason}). End your turn now. persist wakes you when the time is up, with a check-in every ${Math.round(s.rest_max / 60)} min.`,
    }
  }).catch(toolFailed)

  // A closing message, as a row in the transcript where the run ended.
  on('ui.render', { component: 'Placed' }, async ($, e, next) => {
    if (e.props.plugin !== $.plugin.name) return next(e)
    if (!rows.has(e.props.id) && view === null) await refresh($)
    // After a reload the last row is drawn again from what state.json kept.
    const text = rows.get(e.props.id) ?? (view?.state?.closing_id === e.props.id ? view.state.closing : undefined)
    if (text === undefined || text === '') return next(e)
    const { Box, Text } = $.ui.resolve(e)
    const lines = text.split('\n')
    const head = lines[0] ?? ''
    const color = head.includes('GOAL MET') ? 'green' : head.includes('PAUSED') ? 'yellow' : 'red'
    return (
      <Box flexDirection="column" borderStyle="round" borderColor={color} paddingX={1}>
        <Text bold color={color}>
          {head}
        </Text>
        {lines.slice(1).map(line =>
          line.startsWith('WARNING') ? (
            <Text color="yellow" wrap="wrap">
              {line}
            </Text>
          ) : /^(State|Question file): /.test(line) ? (
            <Text dimColor wrap="wrap">
              {line}
            </Text>
          ) : (
            <Text wrap="wrap">{line}</Text>
          ),
        )}
      </Box>
    )
  })

  // The pane. Everything is sized to the room the pane has: text is wrapped to
  // its width, each part gets a share of its rows, and what matters most comes
  // first, so nothing runs off the right edge and the buttons are never pushed
  // out of sight. What does not fit ends in an ellipsis, and "Show all" draws
  // it whole: the pane then scrolls with the arrow and page keys.
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    if (view === null) await refresh($)
    const v = view
    const s = v?.state ?? null
    if (v === null || s === null) {
      return (
        <Box flexDirection="column">
          <Text bold>persist</Text>
          <Text dimColor>No goal in this session.</Text>
          <Text>{cmd()} &lt;objective&gt; for 6h</Text>
        </Box>
      )
    }

    const cols = Math.max(20, (e.props.bodyColumns ?? 48) - 1)
    const room = Math.max(16, e.props.scroll?.bodyRows ?? e.viewport?.rows ?? 30)
    const active = s.status === 'active'
    const resting = active && s.rest_since > 0
    const headline =
      s.status === 'met'
        ? 'GOAL MET'
        : !active
          ? s.status === 'off'
            ? 'OFF'
            : `STOPPED: ${s.status.replace('_', ' ')}`
          : v.blocked
            ? 'PAUSED: Claude needs you'
            : resting
              ? 'RESTING'
              : 'ACTIVE'
    const color = s.status === 'met' ? 'green' : !active ? 'red' : resting || v.blocked ? 'yellow' : 'cyan'
    const limits = [
      `turn ${s.turns}/${s.max_turns}`,
      active ? `${fmtLeft(s.deadline - v.now)} left` : `${fmtLeft(v.now - s.started)} elapsed`,
      s.max_tokens > 0 ? `${fmtTokens(s.tokens)}/${fmtTokens(s.max_tokens)} tokens` : `${fmtTokens(s.tokens)} tokens`,
    ].join(' · ')
    // A goal handed over from the persist skill has a result with no time.
    const checked =
      s.last_check_rc === null
        ? 'check: not run yet'
        : s.last_check_at > 0
          ? `check: exit ${s.last_check_rc}, ${fmtLeft(Math.max(0, v.now - s.last_check_at))} ago`
          : `check: exit ${s.last_check_rc}`

    // One row once any brief was counted: how the briefs carried the limits.
    const counted = withBriefs(s)
    const agents = briefsRow(counted)
    const agentRows = agents === '' ? [] : fit(agents, cols, 1)
    const restRows = resting ? fit(`resting on: ${s.rest_on.join(', ')}`, cols, 2) : []
    const noteRows = v.note !== '' ? fit(v.note, cols, 2) : []
    const objective = v.objective || '(objective not written yet)'
    const out = s.last_check_out.split('\n').filter(line => line.trim() !== '')

    // Every part whole, wrapped to the pane's width: what "Show all" draws,
    // and the measure of what the fitted view leaves out.
    const whole = {
      goal: fit(objective, cols, 400),
      out: out.flatMap(line => fit(line, cols, 20)),
      next: v.next.flatMap(line => fit(line, cols, 20)),
      done: v.done.flatMap(line => fit(line, cols, 20)),
    }
    // The fitted view: a list item takes two rows at most, and each part gets a
    // share of the rows the pane has. `fromEnd` keeps the last items.
    const listed = (items: string[], share: number, fromEnd = false): string[] => {
      const groups: string[][] = []
      let used = 0
      for (const item of fromEnd ? [...items].reverse() : items) {
        const wrapped = fit(item, cols, 2)
        if (used + wrapped.length > share) break
        used += wrapped.length
        groups.push(wrapped)
      }
      return (fromEnd ? groups.reverse() : groups).flat()
    }
    const rowsCapped = (items: string[]): number => items.reduce((n, item) => n + fit(item, cols, 2).length, 0)
    // Rows that are always there: headline, limits, buttons, a blank, the Goal
    // title, a blank, the check title, a blank, the last event and the folder.
    // The agents, rest and note rows are fixed too while they show.
    const share = shares(room - 10 - agentRows.length - restRows.length - noteRows.length, {
      goal: whole.goal.length,
      out: rowsCapped(out),
      next: rowsCapped(v.next),
      done: rowsCapped(v.done),
    })
    const fitted = {
      goal: fit(objective, cols, share.goal),
      out: listed(out, share.out, true),
      next: listed(v.next, share.next),
      done: listed(v.done, share.done, true),
    }
    const isCut = (['goal', 'out', 'next', 'done'] as const).some(part => fitted[part].length < whole[part].length)
    const shown = showAll ? whole : fitted
    const goalRows = shown.goal
    const outRows = shown.out
    const nextRows = shown.next
    const doneRows = shown.done
    const short = cols < 40
    const consent = (label: string) => `Pressed ${label} in the persist pane`

    return (
      <Box flexDirection="column">
        <Text bold color={color}>
          persist · {headline}
        </Text>
        <Text dimColor wrap="truncate-end">
          {limits}
        </Text>
        {agentRows.map(row =>
          counted.briefs_missed > 0 ? <Text color="yellow">{row}</Text> : <Text dimColor>{row}</Text>,
        )}
        {restRows.map(row => (
          <Text color="yellow">{row}</Text>
        ))}
        {noteRows.map(row => (
          <Text color="yellow">{row}</Text>
        ))}
        <Box flexDirection="row" columnGap={2}>
          <Button
            key="check"
            label={short ? 'Check' : 'Run check'}
            onPress={async () => {
              await checkNow($)
            }}
          />
          {active ? (
            <Button
              key="off"
              label="Off"
              onPress={async () => {
                await setOff($)
              }}
            />
          ) : s.status === 'off' ? (
            <Button
              key="continue"
              label="Continue"
              onPress={async () => {
                await goOn($, '', consent('Continue'))
              }}
            />
          ) : s.status !== 'met' ? (
            <Button
              key="extend"
              label="Extend"
              onPress={async () => {
                await extend($, {}, consent('Extend'))
              }}
            />
          ) : null}
          {showAll ? (
            <Button
              key="fit"
              label="Fit (a)"
              hotkey="a"
              onPress={() => {
                showAll = false
                $.ui.invalidate('ui.render')
              }}
            />
          ) : isCut ? (
            <Button
              key="all"
              label={short ? 'All (a)' : 'Show all (a)'}
              hotkey="a"
              onPress={() => {
                showAll = true
                $.ui.invalidate('ui.render')
              }}
            />
          ) : null}
        </Box>
        <Text> </Text>
        <Text bold>Goal</Text>
        {goalRows.map(row => (
          <Text>{row}</Text>
        ))}
        <Text> </Text>
        <Text bold color={s.last_check_rc === 0 ? 'green' : undefined}>
          {checked}
        </Text>
        {outRows.map(row => (
          <Text dimColor>{row}</Text>
        ))}
        {nextRows.length > 0 && <Text> </Text>}
        {nextRows.length > 0 && <Text bold>Next</Text>}
        {nextRows.map(row => (
          <Text>{row}</Text>
        ))}
        {doneRows.length > 0 && <Text> </Text>}
        {doneRows.length > 0 && <Text bold>Done</Text>}
        {doneRows.map(row => (
          <Text dimColor>{row}</Text>
        ))}
        <Text> </Text>
        {showAll ? (
          fit(s.last_event, cols, 6).map(row => <Text dimColor>{row}</Text>)
        ) : (
          <Text dimColor wrap="truncate-end">
            {s.last_event}
          </Text>
        )}
        {showAll ? (
          fit(v.dir, cols, 6).map(row => <Text dimColor>{row}</Text>)
        ) : (
          <Text dimColor wrap="truncate-start">
            {v.dir}
          </Text>
        )}
      </Box>
    )
  })
}
