// cache-maxxing: draws the cache bar described in docs/RULES.md.
// All decisions live in ./logic.ts; this file only wires events, state and drawing.
import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Rec } from '../types'
import { assembleBrief, briefPrompt, extractFacts, handoffPath, isValidBrief, parseSkill, renderTranscript, savingsLine, seedLine, transcriptGuess } from './handoff'
import type { Numbers } from './handoff'
import { COMPACT_INSTRUCTIONS, JUDGE_CLOSING, JUDGE_SYSTEM, PRICES_DATE, WAITING, autoCompactDue, autoCompactNotice, newerReading, parseJudgment, isDevCopy, addStats, bundledPrices, costs, decide, fromSessionStart, haikuUsd, handoffSaving, newerVersion, priceOf, readSettings, sendWarning, setFreshStart, setPriceOverride, statsFromTranscript, statsText, sumStats, ttlFor, ttlFromUsage, validatePrices } from './logic'
import { DONT_SEND, GUARD_CLOSED, GUARD_NOT_SENT, PING_LEAD_MS, PING_PROMPT, badgedTitle, bareTitle, guardQuestion, isQuestionOpen, isWarmPing, keepWarmStep, keepWarmStopped, money, parseWarmArg, lastTitle, pingUsd, span, titleBadges, tokens, warmChoices, warmLine } from './logic'
import type { LimitReading, Settings, Stats, Warm } from './logic'

const KEEP_MS = 7 * 24 * 60 * 60 * 1000 // saved chats older than this are pruned; an older chat refills on resume
const STATS_KEEP_MS = 90 * 24 * 60 * 60 * 1000 // a chat's /cmaxx-stats counts (your call); then folded into st:retired
const TOMBSTONE_MS = 365 * 24 * 60 * 60 * 1000 // a retired chat's marker, so a resume doesn't read its history again
const DAY_MS = 24 * 60 * 60 * 1000
const MAX_READ = 4 * 1024 * 1024 // $.fs.read refuses bigger files
// This fork's own releases: /cmaxx-update reads the version from here. The price list stays upstream's,
// where it is maintained; it is the same table for both.
const FORK_RAW = 'https://raw.githubusercontent.com/Mixonn/cache-maxxing/main'
const PRICES_RAW = 'https://raw.githubusercontent.com/5m0k3/cache-maxxing/main'
const SEED_MS = 30_000 // a handoff line older than this is stale: a later /clear of your own gets an empty box
// An error for a reply: its message only, never a cut-off "Error: …" dump
const errText = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 200)
const SAME_REPLY_MS = 10 * 60_000 // an estimate this close after an exact record describes the same reply
const FRESH_SAMPLES = 20 // fresh chats' first cache writes kept for the handoff saving

// `shape` declines a record an older version stored in another form (no NaN:NaN).
const last = atom({ plugin: 'cache-maxxing', key: 'last' } as const, null, { shape: 'rec-2' })
const tick = atom({ plugin: 'cache-maxxing', key: 'tick' } as const, 0)
// Closed with the bar's ✕ for this chat; /cmaxx brings it back.
const hidden = atom({ plugin: 'cache-maxxing', key: 'hidden' } as const, false)
// The 🔴 bar's handoff button while its handoff is being written (Haiku may take a minute).
const writing = atom({ plugin: 'cache-maxxing', key: 'writing' } as const, false)
let isHandoffBusy = false // one handoff at a time, from the command or the button
// This chat's keepwarm window, or null (0.8.0). In memory only: a restart or /clear ends it.
const warm = atom({ plugin: 'cache-maxxing', key: 'warm' } as const, null as Warm | null)
let isWarmBusy = false // one judgment or ping at a time
let warmRetries = 0 // a busy API (429, 5xx) is tried again after 1, 2 and 4 minutes
let warmNextTryAt = 0
const WARM_RETRIES = 3
// The cold-send guard's question was closed for this reply: the resend pays, as cache-tax does.
let guardAckFor: number | undefined

// Module variables survive /clear ($.state does not): the handoff line waiting for the
// fresh chat, and the transcript path from the latest SessionStart.
let pendingSeed: { line: string; at: number } | undefined
let transcriptPath: string | undefined
let isNewChat = false // the next main reply is a fresh chat's first: its cache write is a fresh start's size
let savedFor: number | undefined // the expired cache a handoff saving was counted for: a second handoff of it saves nothing more

// Clipboard first; if that fails too, a toast shows the line to copy by hand.
async function copyOrSay($: EngineInterface, line: string) {
  const c = await $.ui.copy({ text: line }).catch(() => ({ isCopied: false }))
  $.ui.toast(c.isCopied ? `Handoff line copied. Paste it into a new chat: ${line}` : `Start a new chat and send: ${line}`)
}

// /clear is refused while the session is still busy right after the command (seen live at
// 23:31: rejected before queueing, while Claude Code started its own background request),
// so retry a few times before falling back. Every refusal reason goes to the debug log.
const CLEAR_RETRY_MS = [0, 500, 1_500, 3_000]
async function clearThenSeed($: EngineInterface, line: string) {
  for (const wait of CLEAR_RETRY_MS) {
    if (wait) await $.clock.sleep(wait)
    try {
      await $.command.run({ command: 'clear' })
      return // the clear SessionStart puts the line in the fresh chat's box
    } catch (err) {
      $.ui.log(`cache-maxxing: /clear refused after ${wait} ms: ${String(err)}`, { to: 'debug' })
    }
  }
  pendingSeed = undefined
  await copyOrSay($, line)
}

function isRec(v: unknown): v is Rec {
  const r = v as Rec | null
  return !!r && typeof r.at === 'number' && typeof r.prefix === 'number' && typeof r.ttlMin === 'number' && typeof r.model === 'string'
}

async function save($: EngineInterface, rec: Rec | null, sessionId?: string) {
  await update($, last, () => rec)
  // the store is only a backup: the bar runs from memory even when it can't be written
  const key = `cmx:${sessionId ?? (await $.session.id())}`
  await (rec ? $.store.set(key, rec) : $.store.delete(key)).catch(() => {})
}

// Keeps whichever record is newer: memory, store, or one filled in at session start.
async function adopt($: EngineInterface, candidate: Rec | null, sessionId?: string) {
  const kept = await read($, last)
  const stored = await $.store.get(`cmx:${sessionId ?? (await $.session.id())}`).catch(() => undefined)
  const now = await $.clock.now()
  // past the keep time it's as good as pruned (prune runs in the background, maybe later)
  const pool = [kept, isRec(stored) && now - stored.at <= KEEP_MS ? stored : null, candidate].filter(isRec)
  const [newest, ...rest] = pool.sort((a, b) => b.at - a.at)
  // an estimate dates from the reply's end, an exact record from its request's start: for the same
  // reply the exact one wins (issue #4). shortcut: a single request over 10 min still loses to its estimate
  const exact = rest.find(r => !r.isEstimate)
  const pick = newest?.isEstimate && exact && newest.at - exact.at < SAME_REPLY_MS ? exact : newest ?? null
  if (pick !== kept) await save($, pick, sessionId)
  return pick
}

// At most once a day, in the background (one store call per key): drops old bar records, folds
// chats untouched for 90 days into st:retired and leaves a marker, drops markers after a year.
async function prune($: EngineInterface) {
  const now = await $.clock.now()
  const last = await $.store.get('prunedAt')
  if (typeof last === 'number' && now - last < DAY_MS) return
  await $.store.set('prunedAt', now)
  for (const k of await $.store.keys()) {
    if (k.startsWith('cmx:')) {
      const r = await $.store.get(k)
      if (!isRec(r) || now - r.at > KEEP_MS) await $.store.delete(k)
    } else if (k.startsWith('st:') && k !== 'st:retired' && k !== 'st:all') {
      const s = (await $.store.get(k)) as (Stats & { at?: number }) | undefined
      if (typeof s?.at !== 'number') await $.store.delete(k)
      else if (s.retired) { if (now - s.at > TOMBSTONE_MS) await $.store.delete(k) }
      else if (now - s.at > STATS_KEEP_MS) {
        const x = addStats(s, {}, now)
        await $.store.set('st:retired', addStats(await $.store.get('st:retired'), { ...x, chats: x.replies > 0 ? 1 : 0 }, now))
        await $.store.set(k, { at: s.at, since: now, isFilled: true, retired: true })
      }
    }
  }
}

// /cmaxx-stats counters, per chat. A turn's counts wait in memory and are written once, at the
// turn's end (or when /cmaxx-stats asks); All chats is summed from these keys when asked.
// shortcut: a crash mid-turn loses that turn's counts; write per step if that ever matters.
const pending = new Map<string, Partial<Stats>>()
let isInteractive = true // claude -p, the SDK and observer sessions aren't counted

// The desktop app and VS Code drive Claude Code the way the SDK does: session.start says the
// session is not interactive and names no surface, and the app's window attaches right after
// (measured on 2.1.325; the handoff already relies on `surfaces()` listing 'desktop', F52). So a session is a chat when the engine says so, or once any surface is
// attached to draw it; claude -p and a bare SDK host never have one. A yes is kept for good.
async function isChat($: EngineInterface): Promise<boolean> {
  if (isInteractive) return true
  const surfaces = await $.session.surfaces().catch(() => [] as readonly string[])
  if (surfaces.length > 0) isInteractive = true
  return isInteractive
}

async function count($: EngineInterface, d: Partial<Stats>, sessionId?: string) {
  if (!(await isChat($))) return
  const key = `st:${sessionId ?? (await $.session.id())}`
  pending.set(key, addStats(pending.get(key), d, 0))
}

async function flush($: EngineInterface) {
  const now = await $.clock.now()
  for (const [key, d] of [...pending]) {
    pending.delete(key)
    try {
      const have = await $.store.get(key)
      // no record yet: counted from its first reply, so there's no history to read on a later resume (issue #6)
      await $.store.set(key, { ...addStats(have, d, now), at: now, ...(have ? {} : { isFilled: true }) })
    } catch {
      pending.set(key, addStats(pending.get(key), d, 0)) // a failed write keeps the counts for the next flush
    }
  }
}

// --- auto-compact (0.6.0) ----------------------------------------------------------
// The rate-limit windows: this chat's own last reading, and the newest any chat shared in
// $.store (`rl`). An idle chat's own reading is as old as its last reply.
const SHARED_READING_MS = 30_000 // how often an idle chat looks at the shared reading
const AUTO_RETRY_MS = 5_000 // between attempts: a refused compaction (a turn is running) is tried again
const JUDGE_MESSAGES = 30 // your call: the tail Haiku reads to judge "finished"; the handoff reads 120
const JUDGE_CHARS = 40_000
let ownReading: LimitReading | null = null
let reading: LimitReading | null = null
let readingAt = 0
let isAutoBusy = false
let autoTriedAt = 0

// Marks the live record, only while it is still the reply that was judged.
async function markAuto($: EngineInterface, at: number, patch: Partial<Rec>) {
  await update($, last, r => (r && r.at === at ? { ...r, ...patch } : r))
  const now = await read($, last)
  if (now && now.at === at) await $.store.set(`cmx:${await $.session.id()}`, now).catch(() => {})
  return now && now.at === at ? now : null
}

// Asks Haiku once per reply whether the work is finished: auto-compact and keepwarm share the answer
// on the record (`finished`). Marked null before the call, so an error or a restart never asks twice.
// Answers the verdict, or undefined when a newer reply replaced the one asked about.
// A question still out is shared: its null mark would otherwise read as "no judgment" to the other caller.
let judging: { at: number; p: Promise<boolean | null | undefined> } | undefined
function judgeWork($: EngineInterface, at: number): Promise<boolean | null | undefined> {
  if (judging?.at === at) return judging.p
  const p = askHaiku($, at).finally(() => { if (judging?.p === p) judging = undefined })
  judging = { at, p }
  return p
}
async function askHaiku($: EngineInterface, at: number): Promise<boolean | null | undefined> {
  if (!(await markAuto($, at, { finished: null }))) return undefined
  const r = await $.model.complete({
    model: 'haiku',
    system: JUDGE_SYSTEM,
    prompt: `${renderTranscript((await $.session.messages()).slice(-JUDGE_MESSAGES)).slice(-JUDGE_CHARS)}\n\n---\n\n${JUDGE_CLOSING}`,
    effort: 'low',
    maxTokens: 200,
    timeoutMs: 30_000,
  })
  const verdict = parseJudgment(r.isAnswered ? r.text : '')
  if (!verdict) $.ui.log(`cache-maxxing: no judgment of the work (${r.isAnswered ? 'unclear answer' : r.reason})`, { to: 'debug' })
  const finished = verdict ? verdict === 'finished' : null
  await markAuto($, at, { finished })
  return finished
}

const isWarming = async ($: EngineInterface) => !!(await read($, warm))

// Compacts an unfinished chat in place, once Haiku has judged it unfinished.
// Every way out leaves a mark on the record, so the ticker never asks twice about one reply.
async function autoCompact($: EngineInterface, rec: Rec, settings: Settings) {
  const log = (text: string) => $.ui.log(`cache-maxxing: auto-compact ${text}`, { to: 'debug' })
  if (rec.auto !== 'due') {
    // keepwarm may have asked already, for this same reply
    const finished = rec.finished === undefined || judging?.at === rec.at ? await judgeWork($, rec.at) : rec.finished
    if (finished === undefined) return
    if (finished !== false) {
      await markAuto($, rec.at, { auto: 'judged' })
      return log(finished ? 'skipped: the work looks finished' : 'skipped: no judgment')
    }
    if (!(await markAuto($, rec.at, { auto: 'due' }))) return
  }
  // Haiku took a while: only if this is still the same reply and its cache is still warm enough
  const live = await read($, last)
  const why = live && live.at === rec.at ? autoCompactDue(live, await $.clock.now(), settings, reading, await isWarming($)) : null
  if (!live || !why) return
  let res
  try {
    res = await $.session.compact({ instructions: COMPACT_INSTRUCTIONS })
  } catch (err) {
    return log(`refused, will retry: ${String(err)}`) // a turn is running: the record stays due
  }
  if (res.skip !== undefined) {
    await markAuto($, rec.at, { auto: 'judged' })
    return log(`vetoed: ${res.skip}`)
  }
  // classic.PostCompact has usually re-priced the record already; this holds either way
  const after = res.tokensAfter ?? (await read($, last))?.prefix
  const isSmaller = after !== undefined && after < live.prefix
  await markAuto($, rec.at, { auto: 'compacted', resetBy: 'compact', out: 0, warned: false, ...(isSmaller ? { prefix: after } : {}) })
  const text = autoCompactNotice(why, live.prefix, isSmaller ? after : undefined)
  $.ui.toast(text)
  // a notice row kept in the chat (the model never reads it): it is there when the user comes back
  await $.session.append({ message: { type: 'system', content: [{ type: 'text', text }] } }).catch(() => {})
  await count($, { autoCompacts: 1 }).catch(() => {})
  await flush($).catch(() => {})
}

// A chat this plugin hasn't counted from its start: read its history from the transcript once
// (4 MiB at most, $.fs.read's limit), adding only what live counting hasn't already. Too big to
// read: counted from now on, and /cmaxx-stats says "since <date>".
async function fillIn($: EngineInterface, sessionId: string, path: string | undefined, ttlMin: number, isFork: boolean) {
  if (!path || !(await isChat($))) return
  const key = `st:${sessionId}`
  const have = (await $.store.get(key)) as Stats | undefined
  if (have?.isFilled || have?.partialSince) return
  const now = await $.clock.now()
  // a fork's transcript copies its parent's rows: count it from its first reply instead
  if (isFork) return void (await $.store.set(key, { ...addStats(have, {}, now), isFilled: true, at: now }))
  const file = await $.fs.stat(path).catch(() => undefined)
  if (!file) return // nothing on disk yet (a new chat): counted from its first reply
  const isTooBig = (file.size ?? 0) > MAX_READ
  // the transcript holds everything counted live so far, so it replaces those counts
  const chat = isTooBig
    ? { ...addStats(have, {}, now), partialSince: have?.since ?? now }
    : { ...addStats(null, statsFromTranscript(String(await $.fs.read(path)), ttlMin), now), isFilled: true }
  await $.store.set(key, { ...chat, at: now })
}

// Prices /cmaxx-update saved, checked again on load: a bad or stale table is ignored.
async function loadPrices($: EngineInterface) {
  const v = validatePrices(await $.store.get('prices'), PRICES_DATE)
  // only a table newer than the bundled one: a release's corrected prices always win
  setPriceOverride('error' in v || v.sourceDate <= PRICES_DATE ? null : v.prices)
}

// /cmaxx-handoff and the 🔴 bar's button: Haiku writes the brief from the chat read locally. Never
// $.model.fork: it would resend this chat's prefix, the very rebuild a handoff exists to avoid.
// Answers the command's output: the text to show, or nothing when a notice row holds it.
async function runHandoff($: EngineInterface, settings: Settings): Promise<{ text?: string }> {
  try {
    $.ui.toast('cache-maxxing: writing the handoff…')
    const skill = parseSkill(String(await $.fs.read(`${$.plugin.root}/hooks/handoff-skill.md`)))
    const messages = await $.session.messages()
    const sessionId = await $.session.id()
    const now = await $.clock.now()
    const rec = await read($, last)
    const facts = extractFacts(messages)
    const nums: Numbers = rec ? { tokens: rec.prefix, window: rec.window, model: rec.model, bar: decide(rec, now, settings).text } : {}
    const r = await $.model.complete({
      model: 'haiku',
      system: skill.brief,
      prompt: briefPrompt(messages, facts, nums, skill.closing),
      effort: 'high',
      // the API's ceiling, not a budget. shortcut: no output cap yet; set one from a few real briefs
      maxTokens: 64_000,
      timeoutMs: 180_000, // your call: a slow API gets 3 minutes, then the facts-only file
    })
    const usable = r.isAnswered && r.text.trim() && isValidBrief(r.text) ? r.text : undefined
    // why a brief is facts only, with Haiku's token counts: out at the cap means it ran out of room
    const problem = usable ? undefined : !r.isAnswered ? `Haiku ${r.reason}` : `Haiku's reply had ${r.text.trim() ? 'none of the sections' : 'no text'}, in ${r.usage.input_tokens} / out ${r.usage.output_tokens} of 64000 tokens`
    const transcript = transcriptPath ?? transcriptGuess(await $.session.cwd(), sessionId, await $.env.get('CLAUDE_CONFIG_DIR').catch(() => undefined))
    const path = handoffPath(now, sessionId)
    await $.fs.write(path, assembleBrief({ sessionId, transcript, skill }, facts, nums, usable))
    // briefs quote the chat: the folder ignores itself so `git add -A` never picks them up
    const ignore = '.claude/handoffs/.gitignore'
    if (!(await $.fs.stat(ignore).catch(() => undefined))) await $.fs.write(ignore, '*\n').catch(() => {})
    const line = seedLine(path)
    const c = rec && costs(rec)
    const haiku = r.isAnswered ? { in: r.usage.input_tokens, out: r.usage.output_tokens, usd: haikuUsd(r.usage.input_tokens, r.usage.output_tokens) } : null
    const main = rec && c ? { model: rec.model, tokens: rec.prefix, cold: c.cold, isCold: ['red', 'orange'].includes(decide(rec, now, settings).light) } : null
    let text = savingsLine({ path, problem, haiku, main })
    // counted as the notice says it: a saving only when the cache had expired
    // once per expired cache: running it again, or carrying on in the old chat, saves nothing more (issue #3)
    const saved = main?.isCold && rec!.at !== savedFor ? handoffSaving(main.tokens, main.cold, haiku) : null
    if (saved) savedFor = rec!.at
    await count($, { handoffs: 1, ...(saved ? { savedTokens: saved.tokens, savedUsd: saved.usd } : {}) }, sessionId).catch(() => {})
    await flush($).catch(() => {}) // the old chat is about to be cleared: keep its handoff now
    if ((await $.session.surfaces()).includes('desktop')) {
      // desktop reuses the tab on /clear, so the old chat drops out of view, and its own
      // composer refuses a fill (live 00:12, F52): there the old chat stays put
      const c = await $.ui.copy({ text: line }).catch(() => ({ isCopied: false }))
      text += ` To continue, start a new chat and paste${c.isCopied ? ' (auto-copied)' : ''}: ${line}`
      $.ui.toast(text)
      // the desktop app doesn't draw a system notice row (live 00:31, F53): use the command's output
      return { text }
    } else {
      pendingSeed = { line, at: await $.clock.now() } // after Haiku: the call itself may take minutes
      // /clear is refused from inside this hook (measured), so it starts on a timer just
      // after the command returns; the clear SessionStart above puts the line in the new chat's box
      $.clock.after(0, () => void clearThenSeed($, line))
    }
    // a notice row kept in this chat's transcript (the model never reads it), so the line is
    // there whenever the user comes back; command output went unseen after the clear (00:01)
    const kept = await $.session.append({ message: { type: 'system', content: [{ type: 'text', text }] } }).catch(() => ({ deny: 'error' }))
    return kept.deny ? { text } : {}
  } catch (err) {
    return { text: `cache-maxxing: no handoff written (${String(err)}). This chat is untouched.` }
  }
}

// The button: the same handoff as the command. Its result shows as a pop-up, since a button has
// no command output; on desktop that pop-up says the line is on the clipboard.
async function pressHandoff($: EngineInterface, settings: Settings) {
  if (isHandoffBusy) return
  isHandoffBusy = true
  await update($, writing, () => true)
  try {
    const r = await runHandoff($, settings)
    if (r.text && !r.text.startsWith('Handoff saved to')) $.ui.toast(r.text) // an error; a saved one already popped up
  } catch (err) {
    $.ui.toast(`cache-maxxing: no handoff written (${String(err)}). This chat is untouched.`)
  } finally {
    isHandoffBusy = false
    await update($, writing, () => false).catch(() => {})
  }
}

// --- Amphetamine while keepwarm runs (0.9.0, setting keepAwake) ---------------------------
// A sleeping Mac sends no pings. scripts/amphetamine-sync.sh is amphetamine-keeper's script: this
// chat's "<id>.keepwarm" entry counts as busy for as long as the window runs, so Amphetamine stays on.
let isKeepAwake = false // the setting, read once in register
let awakeId: string | undefined // the entry this chat holds, dropped when keepwarm stops
let enginePid: string | undefined

async function amphetamine($: EngineInterface, args: string[]) {
  const run = await $.process.run(['/bin/bash', `${$.plugin.root}/scripts/amphetamine-sync.sh`, ...args], { timeoutMs: 20_000 })
  if (run.exitCode !== 0) $.ui.log(`cache-maxxing: amphetamine ${args[0]} exit ${run.exitCode}: ${run.stderr.slice(0, 200)}`, { to: 'debug' })
}

async function holdAwake($: EngineInterface) {
  if (!isKeepAwake || awakeId) return
  try {
    awakeId = `${await $.session.id()}.keepwarm`
    // the shell's parent is the engine: the entry dies with it, so a crash never keeps the Mac awake
    enginePid ??= (await $.process.run(['/bin/sh', '-c', 'echo $PPID'])).stdout.trim()
    await amphetamine($, ['set', awakeId, 'busy', enginePid])
  } catch (err) {
    $.ui.log(`cache-maxxing: amphetamine not held: ${String(err)}`, { to: 'debug' })
  }
}

async function releaseAwake($: EngineInterface) {
  const id = awakeId
  if (!id) return
  awakeId = undefined
  await amphetamine($, ['drop', id]).catch((err: unknown) => $.ui.log(`cache-maxxing: amphetamine not released: ${String(err)}`, { to: 'debug' }))
}

// --- session title badges (0.9.0, setting titleBadges) ------------------------------------
// 🔥 while keepwarm runs, 🟢/🟡 while the cache is warm/about to expire, in front of the chat's title.
// Renamed with Claude Code's own /rename, only when the badges change; the title itself is read from
// the transcript's end each time, so a rename of the user's own (or the app's) is kept.
const TITLE_TAIL = 1024 * 1024 // the title is written again every few turns: the last MiB holds it
const TITLE_RETRY_MS = 15_000 // no title yet, a question waiting for its answer, or /rename refused (a turn is starting): try again later
let titleShown: string | undefined // the badges on the title now, as this process last set them
let titleTriedAt = 0
let isTitleBusy = false
// The chat's own turn is running. A /rename sent now is queued and runs once the turn ends, after
// whatever it ended on: a question checked for before it was asked is closed by that late rename.
let isTurnRunning = false

async function transcriptTail($: EngineInterface): Promise<string> {
  const path = transcriptPath ?? transcriptGuess(await $.session.cwd(), await $.session.id(), await $.env.get('CLAUDE_CONFIG_DIR').catch(() => undefined))
  const size = (await $.fs.stat(path).catch(() => undefined))?.size ?? 0
  if (!size) return ''
  const offset = Math.max(0, size - TITLE_TAIL)
  return String(await $.fs.read(path, { offset, length: size - offset }))
}

/** Puts `badges` in front of the title; true once the title carries them. */
async function badgeTitle($: EngineInterface, badges: string): Promise<boolean> {
  const tail = await transcriptTail($)
  // the rename would close the app's question card before it is answered: wait for the answer
  if (isQuestionOpen(tail)) return false
  const title = lastTitle(tail)
  const bare = title && bareTitle(title)
  if (!title || !bare) return false // no title yet (a fresh chat): the next try picks it up
  const want = badgedTitle(bare, badges)
  if (want !== title) await $.command.run({ command: 'rename', args: want })
  return true
}

async function syncTitle($: EngineInterface, badges: string) {
  if (badges === titleShown || isTitleBusy || isTurnRunning) return // mid-turn: the tick after its end renames
  const now = await $.clock.now()
  if (now - titleTriedAt < TITLE_RETRY_MS) return
  isTitleBusy = true
  try {
    if (await badgeTitle($, badges)) {
      titleShown = badges
      titleTriedAt = 0
    } else titleTriedAt = now
  } catch (err) {
    titleTriedAt = now
    $.ui.log(`cache-maxxing: title not renamed: ${String(err)}`, { to: 'debug' })
  } finally {
    isTitleBusy = false
  }
}

// --- keepwarm (0.8.0) ------------------------------------------------------------------
// One tool-less fork of the chat (cache-tax's mechanism), ten minutes before the cache expires:
// it reads the cache, which restarts its hour. The only $.model.fork in this plugin.

// A ping's likely cost, from the chat's size: the read plus a few tokens each way.
const pingEstimate = (rec: Rec) => pingUsd(rec.model, { input_tokens: 20, output_tokens: 5, cache_read_input_tokens: rec.prefix, cache_creation_input_tokens: 0 })

/** Starts (or restarts) the window; answers the line to show. */
async function startWarm($: EngineInterface, ms: number, settings: Settings): Promise<string> {
  const rec = await read($, last)
  const now = await $.clock.now()
  if (!(await isChat($))) return 'cache-maxxing: keepwarm runs only in a chat.'
  if (!rec) return 'cache-maxxing: keepwarm starts after the first reply: there is no cache to keep warm yet.'
  if (rec.ttlMin < 60) return 'cache-maxxing: keepwarm needs the 1-hour cache; this chat writes the 5-minute one (Memory time in the settings).'
  if (rec.resetBy || rec.at + rec.ttlMin * 60_000 <= now) return 'cache-maxxing: the cache is already gone, so there is nothing to keep warm. Send a message, then start keepwarm.'
  const w: Warm = { until: now + ms, hours: Math.round((ms / 3_600_000) * 10) / 10, pings: 0, usd: 0 }
  // a window that would stop on its first tick (the usage limit) is not started at all
  const step = keepWarmStep({ ...rec, finished: false }, now, w, settings, reading)
  if (step && typeof step === 'object') return `cache-maxxing: keepwarm not started, ${step.stop}.`
  // an explicit start asks Haiku afresh: an earlier "finished" may be what the user disagrees with
  if (rec.finished === true) await markAuto($, rec.at, { finished: undefined })
  await update($, warm, () => w)
  warmRetries = 0
  warmNextTryAt = 0
  await holdAwake($)
  const usd = pingEstimate(rec)
  const each = usd !== null && settings.costStyle === 'dollars' ? `, each ≈ ${money(usd)}` : ''
  return `cache-maxxing: keepwarm on for ${span(ms)}. A ping ${span(PING_LEAD_MS)} before the cache expires keeps it warm${each}. It stops early when the work looks finished or your usage limit reaches ${settings.keepWarmLimitPercent}%.`
}

/** Ends the window; answers the notice (also shown as a pop-up unless `quiet`). */
async function stopWarm($: EngineInterface, reason: string, quiet = false): Promise<string | undefined> {
  const w = await read($, warm)
  if (!w) return undefined
  await update($, warm, () => null)
  warmRetries = 0
  warmNextTryAt = 0
  await releaseAwake($)
  const text = keepWarmStopped(reason, w)
  $.ui.log(text, { to: 'debug' })
  if (!quiet) $.ui.toast(text)
  return text
}

// One keepwarm step from the ticker: judge, ping, stop or nothing (keepWarmStep decides).
async function warmTick($: EngineInterface, w: Warm, rec: Rec, settings: Settings) {
  const sentAt = await $.clock.now()
  const step = keepWarmStep(rec, sentAt, w, settings, reading)
  if (!step) return
  if (typeof step === 'object') return void (await stopWarm($, step.stop))
  if (step === 'judge') return void (await judgeWork($, rec.at)) // the next tick acts on the verdict
  const sent = await $.model.fork({ prompt: PING_PROMPT }).then(reply => ({ reply }), (err: unknown) => ({ err }))
  // stopped meanwhile, or a reply of the user's own refreshed the cache: this ping's answer is moot
  const live = await read($, last)
  if (!(await read($, warm)) || !live || live.at !== rec.at) return
  if ('err' in sent) return void (await stopWarm($, `the ping failed (${errText(sent.err)})`))
  const reply = sent.reply
  if (!reply) return void (await stopWarm($, 'the engine did not send the ping'))
  if (!reply.isAnswered) {
    // a restarted app has no conversation to fork until its first turn
    if (reply.reason === 'nothing-to-fork') return void (await stopWarm($, 'there was nothing to fork yet; send a message and start it again'))
    const isBusy = reply.reason === 'api-error' && (reply.status === null || reply.status === 429 || reply.status >= 500)
    const left = rec.at + rec.ttlMin * 60_000 - sentAt
    const wait = 60_000 * 2 ** warmRetries
    if (isBusy && warmRetries < WARM_RETRIES && wait < left - 60_000) {
      warmRetries++
      warmNextTryAt = sentAt + wait
      return $.ui.log(`cache-maxxing: keepwarm ping refused (API busy), retry ${warmRetries} of ${WARM_RETRIES} in ${span(wait)}`, { to: 'debug' })
    }
    const why = reply.reason === 'api-error' ? `the API call failed${reply.status === null ? '' : ` (${reply.status})`}` : reply.reason === 'aborted' ? 'the ping was interrupted' : 'the ping returned nothing'
    return void (await stopWarm($, why))
  }
  const u = reply.usage
  const usd = pingUsd(rec.model, u) ?? 0
  await update($, warm, x => (x ? { ...x, pings: x.pings + 1, usd: x.usd + usd, lastPingUsd: usd } : x))
  await count($, { pings: 1, pingUsd: usd }).catch(() => {})
  await flush($).catch(() => {})
  if (!isWarmPing(u)) return void (await stopWarm($, `the ping found the cache gone (read ${tokens(u.cache_read_input_tokens)}, wrote ${tokens(u.cache_creation_input_tokens)})`))
  warmRetries = 0
  // the cache's hour restarts when the ping's request starts: the bar counts down from there
  await markAuto($, rec.at, { at: sentAt, warned: false })
}

// The bar's 🔥 button: Claude Code's own dialog asks for how long; ⏹ stops it.
async function pressWarm($: EngineInterface, settings: Settings) {
  if (await read($, warm)) return void (await stopWarm($, 'you stopped it'))
  const rec = await read($, last)
  const usd = rec && settings.costStyle === 'dollars' ? pingEstimate(rec) : null
  const choices = warmChoices(settings.keepWarmHours)
  let pick: string | null
  try {
    pick = await $.ui.ask(`Keep this chat's cache warm while you are away? A ping about every ${span(60 * 60_000 - PING_LEAD_MS)}${usd !== null ? `, each ≈ ${money(usd)} at list prices` : ''}. It stops early when the work looks finished or your usage limit reaches ${settings.keepWarmLimitPercent}%.`, { header: 'Keepwarm', options: choices })
  } catch {
    pick = null
  }
  if (pick === null) return // closed: nothing starts
  const p = parseWarmArg(pick, settings.keepWarmHours)
  if (typeof p === 'object' && 'ms' in p) $.ui.toast(await startWarm($, p.ms, settings))
}

export const register: Register = (on, options) => {
  const settings = readSettings(options as Record<string, unknown>)
  isKeepAwake = settings.keepAwake

  on('session.start', async ($, e, next) => {
    isInteractive = e.isInteractive !== false
    savedFor = undefined
    // commands and ticker first: a broken store must never cost the user the bar or the commands
    await $.command.register({ name: 'cmaxx', description: 'Show or hide the cache-maxxing bar' })
    await $.command.register({ name: 'cmaxx-handoff', description: 'Summarize this chat with Haiku (the expired cache is never resent) and start a fresh chat from it' })
    await $.command.register({ name: 'cmaxx-update', description: 'Update cache-maxxing to the latest version, or refresh its model prices (reads this plugin\'s GitHub files; sends nothing)' })
    await $.command.register({ name: 'cmaxx-stats', description: 'Show what cache-maxxing counted: handoff savings, cold rebuilds, cache hit rate, for this chat and all chats' })
    await $.command.register({ name: 'cmaxx-warm', description: 'Keep this chat\'s cache warm while you are away (8h by default, e.g. /cmaxx-warm 3h), or /cmaxx-warm off' })
    // Each second: redraw the bar (it computes from the wall clock, so sleep or a
    // paused timer can't drift it) and pop up once when a big chat's cache expires.
    $.clock.every(1000, () => {
      void (async () => {
        const rec = await read($, last)
        if (!rec) return
        await update($, tick, n => n + 1)
        const at = await $.clock.now()
        const v = decide(rec, at, settings)
        if (!rec.warned && v.shouldPopup && !(await read($, hidden))) {
          $.ui.toast(v.text) // the pop-up says exactly what the bar says
          // only mark the record we judged: a reply saved meanwhile stays untouched
          await update($, last, r => (r && r.at === rec.at ? { ...r, warned: true } : r))
          const now = await read($, last)
          if (now && now.at === rec.at) await $.store.set(`cmx:${await $.session.id()}`, now).catch(() => {})
        }
        const w = await read($, warm)
        if (settings.titleBadges && (await isChat($))) void syncTitle($, titleBadges(v.light, !!w))
        if ((!settings.autoCompact && !w) || !(await isChat($))) return
        if (at - readingAt >= SHARED_READING_MS) {
          readingAt = at
          reading = newerReading(ownReading, await $.store.get('rl').catch(() => undefined))
        }
        // keepwarm first: when it stops at the limit, auto-compact's limit trigger may act on the same tick
        if (w && !isWarmBusy && at >= warmNextTryAt) {
          isWarmBusy = true
          try {
            await warmTick($, w, rec, settings)
          } finally {
            isWarmBusy = false
          }
        }
        // auto-compact: a big unfinished chat, while its cache is still warm
        if (!settings.autoCompact || isAutoBusy) return
        if (!autoCompactDue(rec, at, settings, reading, await isWarming($)) || at - autoTriedAt < AUTO_RETRY_MS) return
        isAutoBusy = true
        autoTriedAt = at
        try {
          await autoCompact($, rec, settings)
        } finally {
          isAutoBusy = false
        }
      })().catch(() => {})
    })
    void prune($).catch(() => {}) // in the background: never holds up the first prompt
    await loadPrices($).catch(() => {})
    setFreshStart(await $.store.get('fresh').catch(() => undefined))
    await adopt($, null).catch(() => {}) // bring back this chat's saved record (app restart, reload)
    return next(e)
  })

  // Older chats and chats resumed inside a running app: Claude Code says how long
  // ago the last reply was and how big the chat is, so the bar can show at once.
  on('classic.SessionStart', async ($, e, next) => {
    if (e.transcript_path) transcriptPath = e.transcript_path
    isNewChat = (e.source === 'startup' || e.source === 'clear') && typeof e.seconds_since_last_response !== 'number'
    if (e.session_id) await fillIn($, e.session_id, e.transcript_path, ttlFor(settings.memoryMinutes), e.source === 'fork').catch(() => {})
    if (e.source === 'clear') {
      await save($, null, e.session_id)
      // the fresh chat a /cmaxx-handoff opened: put the line in its box; sending stays the user's
      const seed = pendingSeed
      pendingSeed = undefined
      if (seed && (await $.clock.now()) - seed.at < SEED_MS) {
        const line = seed.line
        void $.prompt.fill({ text: line })
          .then(f => (f.isFilled ? undefined : copyOrSay($, line)))
          .catch(() => copyOrSay($, line))
      }
    } else if (typeof e.seconds_since_last_response === 'number' && e.context_tokens) {
      const now = await $.clock.now()
      const prev = await read($, last)
      const candidate = fromSessionStart({
        secondsSince: e.seconds_since_last_response,
        contextTokens: e.context_tokens,
        model: e.model ?? (await $.session.model()),
        window: (await $.session.usage()).context.window || undefined,
      }, now, prev, settings)
      await adopt($, candidate, e.session_id)
    } else {
      await adopt($, null, e.session_id)
    }
    return next(e)
  }).catch(($, e, next) => next(e)) // fail open: never get in Claude Code's way

  on('turn.step', async function* ($, e, next) {
    const startedAt = await $.clock.now() // the cache is refreshed when the request starts
    const r = yield* next(e)
    if (!e.agentId && r.usage) {
      const u = r.usage
      const prev = await read($, last)
      const ttlMin = ttlFromUsage(settings.memoryMinutes, u, prev?.ttlMin)
      await save($, {
        at: startedAt,
        prefix: u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens + u.output_tokens,
        out: u.output_tokens,
        model: u.model,
        read: u.cache_read_input_tokens,
        write: u.cache_creation_input_tokens,
        ttlMin,
        miss5: 0,
        warned: false,
        window: (await $.session.usage()).context.window || prev?.window,
      })
      if (isNewChat) {
        isNewChat = false
        if (await isChat($)) {
          const had = await $.store.get('fresh').catch(() => undefined)
          const fresh = [...(Array.isArray(had) ? had : []), u.cache_creation_input_tokens].slice(-FRESH_SAMPLES)
          setFreshStart(fresh)
          await $.store.set('fresh', fresh).catch(() => {})
        }
      }
      // a reply sent after this chat's cache expired or was reset paid for a rebuild: its cache write.
      // Reading under half the last prefix while warm: something reset it with no event (effort, tools, cleared images; issue #5)
      const isRebuild = !!prev && (!!prev.resetBy || startedAt > prev.at + prev.ttlMin * 60_000 || u.cache_read_input_tokens < prev.prefix / 2)
      const p = priceOf(u.model, u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens)
      const writeUsd = p ? (u.cache_creation_input_tokens * p.input * (ttlMin >= 60 ? 2 : 1.25)) / 1e6 : 0
      await count($, {
        replies: 1, read: u.cache_read_input_tokens, write: u.cache_creation_input_tokens, input: u.input_tokens,
        ...(isRebuild ? { rebuilds: 1, rebuildTokens: u.cache_creation_input_tokens, rebuildUsd: writeUsd } : {}),
      }).catch(() => {})
    }
    return r
  })

  // A real model switch drops the cache at once: re-price on the new model now.
  // `resume` only restores the chat's own model, so its cache is untouched.
  on('classic.PostModelSwitch', async ($, e, next) => {
    const prev = await read($, last)
    if (prev && e.source !== 'resume' && e.from_model !== e.to_model) {
      await save($, {
        ...prev,
        model: e.to_model,
        prefix: e.context_tokens || prev.prefix,
        ttlMin: ttlFromUsage(settings.memoryMinutes, {}, prev.ttlMin),
        window: (await $.session.usage()).context.window || prev.window,
        resetBy: 'model',
        warned: false,
      })
    }
    return next(e)
  }).catch(($, e, next) => next(e)) // fail open: never get in Claude Code's way

  // /compact replaces the history with a summary: the old cache is useless and
  // the next request writes a much smaller one.
  on('classic.PostCompact', async ($, e, next) => {
    const prev = await read($, last)
    if (prev) {
      const measured = (await $.session.usage()).context.tokens
      // estimate when the engine has no figure yet: summary at ~4 chars/token plus the fixed system part
      // `||`: a 0 from the engine would price the rebuild as free (issue #5)
      const prefix = measured || Math.round(e.compact_summary.length / 4) + 20_000
      await save($, { ...prev, prefix, out: 0, resetBy: 'compact', warned: false })
    }
    return next(e)
  }).catch(($, e, next) => next(e)) // fail open: never get in Claude Code's way

  // A message typed into a 🔴 chat: asks Send anyway / Don't send first (sendGuard ask, 0.8.0), or
  // warns and sends (warn). Only the user's own composer messages; anything else always goes through.
  on('prompt.submit', async ($, e, next) => {
    if (e.origin.kind !== 'composer' || e.command) return next(e)
    const rec = await read($, last)
    if (!rec) return next(e)
    const now = await $.clock.now()
    if (settings.sendGuard === 'warn') {
      if (!(await read($, hidden)) && decide(rec, now, settings).light === 'red') $.ui.toast(sendWarning(rec))
      return next(e)
    }
    const q = guardQuestion(rec, now, settings)
    if (!q) return next(e)
    // the question for this reply was closed once: this resend pays, nobody is asked twice
    if (guardAckFor === rec.at) {
      guardAckFor = undefined
      return next(e)
    }
    let answer: string | null
    try {
      answer = await $.ui.ask(q.question, { header: 'cache-maxxing', options: [q.send, DONT_SEND] })
    } catch {
      answer = null
    }
    // the answer can take minutes: a /clear meanwhile means the message belongs to a chat that is gone
    const after = await read($, last)
    if (after?.at !== rec.at) return { drop: 'cache-maxxing: the chat changed while the question was open, so this was not sent. Send it again.' }
    if (answer === q.send) return next(e)
    if (answer !== null) return { drop: GUARD_NOT_SENT }
    guardAckFor = rec.at
    return { drop: GUARD_CLOSED }
  }).catch(($, e, next) => next(e)) // fail open: an error never holds a message

  // The account's rate-limit windows, shared with this plugin's idle chats: each knows only
  // what its own last reply reported, and the limit trigger needs the newest reading.
  on('session.measure', async ($, e, next) => {
    if (e.rateLimits?.length) {
      ownReading = { at: await $.clock.now(), limits: e.rateLimits.map(l => ({ kind: l.kind, percentUsed: l.percentUsed, ...(l.resetsAt ? { resetsAt: l.resetsAt } : {}) })) }
      reading = newerReading(ownReading, reading)
      await $.store.set('rl', ownReading).catch(() => {})
    }
    return next(e)
  }).catch(($, e, next) => next(e)) // fail open: never get in Claude Code's way

  on('session.end', async ($, e, next) => {
    // the chat is leaving this process (clear, resume into another, exit): drop the
    // in-memory record so the next chat never shows this one's; the store keeps it
    await update($, last, () => null)
    await stopWarm($, 'the chat ended', true).catch(() => {}) // a window belongs to its chat
    guardAckFor = undefined
    // the app closing or /exit: no badge is left behind that nobody keeps up to date. After /clear or a
    // resume the process already speaks for another chat, so a rename would land on that one.
    if (settings.titleBadges && titleShown && e.reason !== 'clear' && e.reason !== 'resume') {
      await Promise.race([badgeTitle($, '').catch(() => false), $.clock.sleep(2_000)])
    }
    titleShown = undefined
    titleTriedAt = 0
    await flush($).catch(() => {})
    return next(e)
  })

  on('command.run', { command: 'cmaxx-warm' }, async ($, e) => {
    const p = parseWarmArg(String((e as { args?: unknown }).args ?? ''), settings.keepWarmHours)
    if (p === 'off') return { text: (await stopWarm($, 'you stopped it', true)) ?? 'cache-maxxing: keepwarm is not on.' }
    if ('error' in p) return { text: `cache-maxxing: /cmaxx-warm takes ${p.error}.` }
    return { text: await startWarm($, p.ms, settings) }
  })

  // The title badges' own /rename leaves no "renamed" line in the chat; anyone else's rename is untouched.
  on('command.run', { command: 'rename' }, async ($, e, next) => {
    const r = await next(e)
    if (e.origin.kind !== 'plugin' || e.origin.name !== $.plugin.name) return r
    const { text: _shown, ...quiet } = r
    return quiet
  })

  // the title badges hold their /rename while the chat's own turn runs; a subagent's turn is not it
  on('turn.start', async ($, e, next) => {
    if (!e.agentId) isTurnRunning = true
    return next(e)
  })

  // a turn's /cmaxx-stats counts are written once, when it ends
  on('turn.complete', async ($, e, next) => {
    if (!e.agentId) isTurnRunning = false
    const r = await next(e)
    await flush($).catch(() => {})
    return r
  })

  on('command.run', { command: 'cmaxx' }, async $ => {
    const isHidden = !(await read($, hidden))
    await update($, hidden, () => isHidden)
    return { text: isHidden ? 'cache-maxxing bar hidden. Type /cmaxx to show it.' : 'cache-maxxing bar shown.' }
  })

  // /cmaxx-update: the plugin's only network use, and only when you run it. GETs of this
  // repo's own files; nothing is sent. A newer version is installed by Claude Code's own
  // updater where the plugin may run it (the terminal); otherwise the reply says how.
  on('command.run', { command: 'cmaxx-update' }, async $ => {
    const get = async (file: string) => {
      const r = await $.http.fetch(`${file === 'prices.json' ? PRICES_RAW : FORK_RAW}/${file}`).catch((err: unknown) => {
        $.ui.log(`cache-maxxing: /cmaxx-update fetch ${file}: ${String(err)}`, { to: 'debug' })
        throw new Error('GitHub not reachable (offline?)') // the raw error went to the debug log
      })
      if (!r.ok) throw new Error(`${file}: HTTP ${r.status}`)
      return JSON.parse(r.text) as unknown
    }
    const lines: string[] = []
    // each step reports on its own: a failed price download never hides a finished update
    try {
      const mine = String((JSON.parse(String(await $.fs.read(`${$.plugin.root}/.claude-plugin/plugin.json`))) as { version?: unknown }).version)
      const latest = String((await get('.claude-plugin/plugin.json') as { version?: unknown }).version)
      if (!newerVersion(latest, mine)) lines.push(`cache-maxxing ${mine} is the latest version.`)
      else if (isDevCopy($.plugin.name)) lines.push(`Version ${latest} is out (this is the dev copy, ${mine}: not updated).`)
      else {
        const run = await $.process.run(['claude', 'plugin', 'update', 'cache-maxxing@cache-maxxing'], { timeoutMs: 120_000 }).catch((err: unknown) => ({ exitCode: -1, stdout: '', stderr: String(err) }))
        $.ui.log(`cache-maxxing: plugin update exit ${run.exitCode}: ${run.stderr.slice(0, 300)}`, { to: 'debug' })
        // exit 0 also when nothing changed: Claude Code's marketplace copy is older than GitHub (F73)
        const isStale = run.exitCode === 0 && /already at the latest version/i.test(`${run.stdout} ${run.stderr}`)
        lines.push(isStale
          ? `Version ${latest} is out, but Claude Code's copy of the marketplace is behind (you have ${mine}). In a terminal run \`claude plugin marketplace update cache-maxxing\`, then /cmaxx-update again.`
          : run.exitCode === 0
          ? `Updated cache-maxxing ${mine} → ${latest}. Run /reload-plugins (or restart the app) to use it.`
          : `Version ${latest} is out (you have ${mine}). To update: in a terminal run \`claude plugin update cache-maxxing@cache-maxxing\`, or in the desktop app open + → Plugins → Manage plugins. Then run /reload-plugins. Tip: \`/plugin\` → Marketplaces → cache-maxxing → Enable auto-update keeps it current.`)
      }
    } catch (err) {
      lines.push(`Couldn't check for a new version: ${errText(err)}.`)
    }
    try {
      const v = validatePrices(await get('prices.json'), PRICES_DATE)
      const before = validatePrices(await $.store.get('prices').catch(() => undefined), PRICES_DATE)
      if ('error' in v) lines.push(`Prices not changed: the downloaded table was refused (${v.error}).`)
      // an older download never replaces newer prices saved earlier (issue #6)
      else if (!('error' in before) && before.sourceDate > v.sourceDate) lines.push(`Prices: up to date (${before.sourceDate}).`)
      else if (v.sourceDate <= PRICES_DATE) {
        // not newer than the prices built into this version: those win, and an older download is dropped
        await $.store.delete('prices').catch(() => {})
        setPriceOverride(null)
        lines.push(`Prices: up to date (${PRICES_DATE}).`)
      } else {
        const known = 'error' in before || before.sourceDate <= PRICES_DATE ? bundledPrices().prices : before.prices
        const added = Object.keys(v.prices).filter(k => !(k in known))
        const changed = added.length > 0 || JSON.stringify(v.prices) !== JSON.stringify(known)
        await $.store.set('prices', v).catch(() => {})
        setPriceOverride(v.prices)
        lines.push(changed ? `Prices updated to ${v.sourceDate}${added.length ? `: new ${added.map(k => `claude-${k}`).join(', ')}` : ''}.` : `Prices: up to date (${v.sourceDate}).`)
      }
    } catch (err) {
      lines.push(`Prices not checked: ${errText(err)}.`)
    }
    const isNothingChecked = lines.every(l => l.startsWith("Couldn't") || l.startsWith('Prices not checked'))
    // no "cache-maxxing:" of our own: Claude Code already names the plugin on its output
    return { text: isNothingChecked ? `${lines.join(' ')} Nothing changed.` : lines.join(' ') }
  })

  on('command.run', { command: 'cmaxx-stats' }, async $ => {
    await flush($).catch(() => {}) // include the turn in progress
    const get = (k: string) => $.store.get(k).catch(() => undefined)
    const now = await $.clock.now()
    const chat = addStats(await get(`st:${await $.session.id()}`), {}, now)
    const keys = (await $.store.keys().catch(() => [] as string[])).filter(k => k.startsWith('st:') && k !== 'st:retired' && k !== 'st:all')
    const all = sumStats(await Promise.all(keys.map(get)), await get('st:retired'), now)
    return { text: statsText(chat, all, settings) }
  })

  on('command.run', { command: 'cmaxx-handoff' }, async $ => {
    if (isHandoffBusy) return { text: 'cache-maxxing: a handoff is already being written.' }
    isHandoffBusy = true
    try {
      return await runHandoff($, settings)
    } finally {
      isHandoffBusy = false
    }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (await read($, hidden)) return next(e)
    const rec = await read($, last)
    await read($, tick) // subscribe so the bar redraws every second
    const now = await $.clock.now()
    const verdict = rec ? decide(rec, now, settings) : null
    const w = await read($, warm)
    const text = verdict ? (w ? `${verdict.text} · ${warmLine(w, now)}` : verdict.text) : WAITING
    const isWriting = await read($, writing)
    // 🔥 while the cache is warm and on its 1-hour lifetime; ⏹ for as long as a window runs
    const canWarm = !!rec && rec.ttlMin >= 60 && (verdict?.light === 'green' || verdict?.light === 'yellow')
    const { Box, Button, Text } = $.ui.resolve(e)
    // text wraps on the left; ✕ stays pinned top-right however many lines it takes.
    // nowrap + minWidth 0: VS Code's webview otherwise wraps the ✕ onto its own line (P2)
    return (
      <Box key="row" flexDirection="row" flexWrap="nowrap" alignItems="flex-start" gap={1}>
        <Box key="text" flexGrow={1} flexShrink={1} minWidth={0}>
          <Text>{text}</Text>
        </Box>
        {verdict?.light === 'red' || isWriting ? (
          <Button key="handoff" label={isWriting ? '⏳ Writing…' : '🔄 Handoff'} onPress={() => (isWriting ? undefined : pressHandoff($, settings))} />
        ) : null}
        {w || canWarm ? (
          <Button key="warm" label={w ? '⏹ Stop keepwarm' : '🔥 Keepwarm'} onPress={() => pressWarm($, settings)} />
        ) : null}
        <Button key="close" label="✕" plain dimColor onPress={() => update($, hidden, () => true)} />
      </Box>
    )
  })
}
