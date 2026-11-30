// End-to-end tests through the real hooks: a reply, a model switch, a compact, an
// older chat, /clear, an app restart. Each draws the bar on every surface and expects
// the SAME text, so a change made for VS Code or the terminal can't silently break desktop.
import { expect, mock, test } from 'claude-code/testing'

import { GUARD_CLOSED, GUARD_NOT_SENT, PRICES_DATE, autoCompactNotice } from '../hooks/logic'

const SURFACES = ['desktop', 'vscode', 'terminal'] as const
const MIN = 60_000
const T0 = 1_800_000_000_000
const HIDDEN = '(engine)' // what Claude Code draws when the plugin shows nothing
const WAITING = '⚪️ cache-maxxing will start after you send a message'
const BAR = { plugin: 'cache-maxxing', component: 'AbovePrompt', props: { hasSurvey: false, isCollapsed: false, isWorking: false } as never } as const // the kit fills the rest of the band's props

type Body = Extract<Parameters<typeof test>[1], (...args: never[]) => unknown>
type On = Parameters<Body>[1]
type Dollar = Parameters<Body>[0]
type Usage = { read: number; write: number; out?: number; model?: string; ttl?: 5 | 60 } // ttl: the lifetime the write reports

// The engine beneath the plugin (one chat, Opus 5.5, 1M window). Every stand-in is
// registered here, before the test's first call on $, as the kit requires.
function engine(on: On, opts: { store?: Record<string, unknown>; sets?: { key: string; value: unknown }[]; state?: unknown; streamMs?: number; brokenStore?: boolean; now?: number; contextTokens?: number; surfaces?: string[] } = {}) {
  const clock = mock.clock(on, { now: opts.now ?? T0 })
  // the surfaces drawing the chat; the desktop app and VS Code attach theirs after session.start
  if (opts.surfaces) { const surfaces = opts.surfaces; on('session.surfaces', () => ({ value: surfaces }) as never) }
  if (opts.brokenStore) for (const k of ['store.get', 'store.set', 'store.delete', 'store.keys'] as const) on(k, () => { throw new Error('store broken') })
  else if (opts.sets) {
    // a store in memory that also records every write (mock.store hands nothing back)
    const kept = new Map<string, unknown>(Object.entries(opts.store ?? {}))
    const sets = opts.sets
    on('store.get', (_, e) => ({ value: kept.get((e as { key: string }).key) }) as never)
    on('store.set', (_, e) => { const { key, value } = e as { key: string; value: unknown }; kept.set(key, value); sets.push({ key, value }); return { value: undefined } as never })
    on('store.delete', (_, e) => { kept.delete((e as { key: string }).key); return { value: undefined } as never })
    on('store.keys', () => ({ value: [...kept.keys()] }) as never)
  } else mock.store(on, opts.store)
  const toasts: string[] = []
  let usage: Usage = { read: 0, write: 0 }
  const steps = { n: 0 } // main-model requests the engine saw
  on('session.id', () => ({ value: 'chat-1' }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.usage', () => ({ value: { startedAt: T0, context: { window: 1_000_000, ...(opts.contextTokens !== undefined ? { tokens: opts.contextTokens } : {}) } } }) as never)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  on('classic.SessionStart', () => ({}))
  on('classic.PostModelSwitch', () => ({}))
  on('classic.PostCompact', () => ({}))
  const commands: string[] = []
  on('command.register', (_, e) => { commands.push((e as { name: string }).name); return { value: { command: 'cmaxx' } } as never })
  on('ui.toast', (_, e) => { toasts.push(JSON.stringify(e)); return { value: undefined } })
  on('ui.render', ($, e) => { const { Text } = $.ui.resolve(e); return <Text>{HIDDEN}</Text> })
  if (opts.state !== undefined) on('state.get', () => ({ value: { value: opts.state, version: 1 } }))
  on('turn.step', async function* () {
    steps.n++
    if (opts.streamMs) await clock.advance(opts.streamMs)
    return {
      turnId: 't', index: 0, answer: '', toolUses: [], stopReason: 'end_turn',
      usage: { input_tokens: 0, output_tokens: usage.out ?? 0, cache_read_input_tokens: usage.read, cache_creation_input_tokens: usage.write, model: usage.model ?? 'claude-opus-5-5',
        ...(usage.ttl ? { ephemeral_5m_input_tokens: usage.ttl === 5 ? usage.write : 0, ephemeral_1h_input_tokens: usage.ttl === 60 ? usage.write : 0 } : {}) },
    }
  })
  return {
    clock,
    toasts,
    commands,
    steps,
    async reply($: Dollar, u: Usage, agentId?: string) {
      usage = u
      const s = $.turn.step({ turnId: 't', index: 0, model: u.model ?? 'claude-opus-5-5', messageCount: 2, ...(agentId ? { agentId } : {}) })
      for await (const _ of s) { /* drain */ }
    },
  }
}

async function bars($: Dollar) {
  const out: (string | null)[] = []
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...BAR, surface })
    out.push((await ui.find({ type: 'Text' }))?.text ?? null)
    await ui.unmount()
  }
  return out
}

async function expectBar($: Dollar, text: string) {
  expect(await bars($)).toEqual(SURFACES.map(() => text))
}

async function start($: Dollar, surface: (typeof SURFACES)[number] = 'desktop') {
  await $.session.start({ cwd: '/', surface, isInteractive: true })
}

test('no reply yet: the waiting line on every surface', async ($, on) => {
  engine(on)
  await start($)
  await expectBar($, WAITING)
})

test('after a reply: green with the countdown, identical on desktop, vscode, terminal', async ($, on) => {
  const w = engine(on)
  await start($)
  await w.reply($, { read: 45_000, write: 5_000 })
  await w.clock.advance(10 * MIN)
  await expectBar($, '🟢 50 min left · next message ≈ $0.01 · 50K / 1M · ✅ Keep going')
})

test('countdown starts at the request, not the end of a 3-minute reply', async ($, on) => {
  const w = engine(on, { streamMs: 3 * MIN })
  await start($)
  await w.reply($, { read: 50_000, write: 0 })
  await expectBar($, '🟢 57 min left · next message ≈ $0.01 · 50K / 1M · ✅ Keep going')
})

test('subagent steps do not move the clock', async ($, on) => {
  const w = engine(on)
  await start($)
  await w.reply($, { read: 50_000, write: 0 })
  await w.clock.advance(30 * MIN)
  await w.reply($, { read: 900_000, write: 0 }, 'agent-7')
  await expectBar($, '🟢 30 min left · next message ≈ $0.01 · 50K / 1M · ✅ Keep going')
})

test('ticks to yellow, then red, with exactly one pop-up', async ($, on) => {
  const w = engine(on)
  await start($)
  await w.reply($, { read: 228_000, write: 0 })
  await w.clock.advance(57 * MIN)
  await expectBar($, '🟡 3:00 min left · next message ≈ $0.05, later ≈ $1.82 (40× more) · 228K / 1M · ⏳ Reply soon or try /cmaxx-handoff')
  await w.clock.advance(15 * MIN)
  await expectBar($, '🔴 cache expired · next message ≈ $1.82 (40× more) · 228K / 1M · 🔄 Try /cmaxx-handoff to save 170K tokens | $1.71')
  await w.clock.advance(5 * MIN)
  // the pop-up says exactly what the bar says
  expect(w.toasts.filter(t => t.includes('🔴 cache expired · next message ≈ $1.82 (40× more) · 228K / 1M · 🔄 Try /cmaxx-handoff to save 170K tokens | $1.71')).length).toBe(1)
})

test('model switch re-prices at once; a resume "switch" does not', async ($, on) => {
  const w = engine(on)
  await start($)
  await w.reply($, { read: 228_000, write: 0 })
  const sw = { requested_model: null, context_tokens: 228_000, prompt_cache_warm: true, cache_ttl: '1h', estimated_cache_write_usd: 1, pricing: 'catalog' }
  await $.classic.PostModelSwitch({ ...sw, from_model: 'claude-sonnet-5-5', to_model: 'claude-opus-5-5', source: 'resume' } as never)
  expect((await bars($))[0]?.startsWith('🟢')).toBe(true)
  await $.classic.PostModelSwitch({ ...sw, from_model: 'claude-opus-5-5', to_model: 'claude-sonnet-5-5', source: 'command' } as never)
  await expectBar($, '🔴 cache reset (model changed) · next message ≈ $0.91 (40× more) · 228K / 1M · 🔄 Try /cmaxx-handoff to save 170K tokens | $0.85')
})

// Seen live 2026-11-16: /model switches then /compact left the next reply's countdown at 5:00.
test('after model switches and a compact, the next reply counts down from a full hour', async ($, on) => {
  const w = engine(on)
  await start($)
  await w.reply($, { read: 228_000, write: 0 })
  const sw = { requested_model: 'haiku', context_tokens: 228_000, prompt_cache_warm: true, cache_ttl: '5m', estimated_cache_write_usd: 1, pricing: 'catalog', source: 'command' }
  await $.classic.PostModelSwitch({ ...sw, from_model: 'claude-opus-5-5', to_model: 'claude-haiku-5-5' } as never)
  await $.classic.PostModelSwitch({ ...sw, from_model: 'claude-haiku-5-5', to_model: 'claude-opus-5-5' } as never)
  await $.classic.PostCompact({ trigger: 'manual', compact_summary: 'x'.repeat(40_000) } as never)
  await w.clock.advance(20 * MIN)
  await $.classic.SessionStart({ source: 'compact', session_id: 'chat-1', seconds_since_last_response: 1200, context_tokens: 30_000, prompt_cache_likely_expired: true, model: 'claude-opus-5-5' } as never)
  await w.reply($, { read: 0, write: 30_000 })
  await expectBar($, '🟢 60 min left · next message ≈ <$0.01 · 30K / 1M · ✅ Keep going')
})

test('compact resets the cache at once', async ($, on) => {
  const w = engine(on)
  await start($)
  await w.reply($, { read: 228_000, write: 0 })
  await $.classic.PostCompact({ trigger: 'manual', compact_summary: 'x'.repeat(40_000) } as never)
  await expectBar($, '🟠 cache reset (chat compacted) · next message ≈ $0.24 (40× more) · 30K / 1M · Small chat, fine to keep going')
})

test('older chat: filled in on resume, no reply needed', async ($, on) => {
  engine(on)
  await start($)
  await $.classic.SessionStart({ source: 'resume', session_id: 'chat-1', seconds_since_last_response: 7200, context_tokens: 290_000, prompt_cache_likely_expired: true, model: 'claude-opus-5-5' } as never)
  await expectBar($, '🔴 cache expired · next message ≈ $2.32 (40× more) · 290K / 1M · 🔄 Try /cmaxx-handoff to save 232K tokens | $2.21')
})

test('/clear goes back to the waiting line', async ($, on) => {
  const w = engine(on)
  await start($)
  await w.reply($, { read: 50_000, write: 0 })
  await $.session.end({ reason: 'clear', sessionId: 'chat-1', resume: {} } as never)
  await expectBar($, WAITING)
})

test('app restart: the saved record brings the bar back before any reply', async ($, on) => {
  const saved = { at: T0 - 10 * MIN, prefix: 50_000, out: 0, model: 'claude-opus-5-5', read: 50_000, write: 0, ttlMin: 60, miss5: 0, warned: false, window: 1_000_000 }
  engine(on, { store: { 'cmx:chat-1': saved } })
  await start($)
  await expectBar($, '🟢 50 min left · next message ≈ $0.01 · 50K / 1M · ✅ Keep going')
})

test('a malformed record from an older version is ignored, never NaN', async ($, on) => {
  engine(on, { store: { 'cmx:chat-1': { at: 'x' } }, state: { at: 1, prefix: 5 } })
  await start($)
  const out = await bars($)
  expect(out.some(t => t?.includes('NaN'))).toBe(false)
})

test('the close button hides the bar on every surface; /cmaxx brings it back', async ($, on) => {
  const w = engine(on)
  await start($)
  await w.reply($, { read: 50_000, write: 0 })
  const ui = await $.ui.mount({ ...BAR, surface: 'desktop' })
  await ui.press({ key: 'close' })
  await ui.unmount()
  await expectBar($, HIDDEN)
  await $.command.run({ command: 'cmaxx', args: '' } as never)
  expect((await bars($))[0]?.startsWith('🟢')).toBe(true)
})

// VS Code's own case: its ✕ is pressed inside the extension's webview, a different
// drawing from desktop's, so press it there too.
test('vscode: the ✕ sits beside the text, and pressing it hides the bar everywhere', async ($, on) => {
  const w = engine(on)
  await start($)
  await w.reply($, { read: 50_000, write: 0 })
  const ui = await $.ui.mount({ ...BAR, surface: 'vscode' })
  expect((await ui.find({ type: 'Button', key: 'close' }))?.text).toBe('✕')
  await ui.press({ key: 'close' })
  await ui.unmount()
  await expectBar($, HIDDEN)
  await $.command.run({ command: 'cmaxx', args: '' } as never)
  expect((await bars($)).every(t => t?.startsWith('🟢'))).toBe(true)
})

// VS Code's webview wrapped the ✕ below the text (seen 2026-11-16). The kit can't measure
// layout, so pin the props that keep it top-right.
test('vscode: the ✕ row never wraps and the text column can shrink', async ($, on) => {
  const w = engine(on)
  await start($)
  await w.reply($, { read: 50_000, write: 0 })
  const ui = await $.ui.mount({ ...BAR, surface: 'vscode' })
  expect((await ui.find({ type: 'Box', key: 'row' }))?.props).toMatchObject({ flexDirection: 'row', flexWrap: 'nowrap' })
  expect((await ui.find({ type: 'Box', key: 'text' }))?.props).toMatchObject({ flexShrink: 1, minWidth: 0 })
  await ui.unmount()
})

test('a closed bar also stops the pop-up', async ($, on) => {
  const w = engine(on)
  await start($)
  await w.reply($, { read: 228_000, write: 0 })
  const ui = await $.ui.mount({ ...BAR, surface: 'desktop' })
  await ui.press({ key: 'close' })
  await ui.unmount()
  await w.clock.advance(80 * MIN)
  expect(w.toasts.length).toBe(0)
})

// --- /cmaxx-handoff -------------------------------------------------------------
// Everything outside the plugin is a stand-in: the chat, Haiku, the disk, /clear, the box.
const BRIEF = '## Handoff Confidence\nHigh: all there.\n\n## Last Request from the User\nship it\nStatus: Answered\n\n## Next Steps\n1. Release.'

function handoffEngine(on: On, opts: { reply?: string | null; clearRefusals?: number; fillRefused?: boolean; noticeRefused?: boolean; surface?: (typeof SURFACES)[number] } = {}) {
  const w = engine(on)
  const calls = { model: [] as { model: string; system?: unknown; prompt: unknown; effort?: string; maxTokens?: number }[], writes: [] as { path: string; text: string }[], clears: 0, fills: [] as string[], copies: [] as string[], notices: [] as string[] }
  // the kit has no disk: the skill file's three parts, with real section names
  on('fs.read', (_, e) => {
    if (!String((e as { path: string }).path).endsWith('/hooks/handoff-skill.md')) throw new Error('unexpected read')
    return { value: '# Final brief\nRole.\n\n## Handoff Confidence\nx\n\n## What Was Tried and Why It Failed\nx\n\n# Closing line\nWrite it now.\n\n# Next-chat instructions\n## Instructions\nGo.' }
  })
  on('session.messages', () => ({ value: [
    { role: 'user', text: 'ship it', toolUses: [] },
    { role: 'assistant', text: 'done', toolUses: [{ tool_use_id: 'a', tool: 'Edit', input: { file_path: 'hooks/register.tsx' }, text: 'ok' }] },
  ] }))
  on('session.cwd', () => ({ value: '/Users/x/proj' }))
  on('session.surfaces', () => ({ value: [opts.surface ?? 'terminal'] }) as never)
  on('session.append', (_, e, next) => {
    const m = (e as unknown as { message: { type: string; content: { text: string }[] } }).message
    if (opts.noticeRefused) return { deny: 'no' } as never
    if (m.type === 'system') calls.notices.push(m.content[0]!.text)
    return next(e)
  })
  on('ui.log', () => ({ value: undefined }))
  on('model.complete', (_, e) => {
    calls.model.push(e as never)
    return { value: opts.reply === null
      ? { isAnswered: false, reason: 'api-error', text: '' }
      : { isAnswered: true, text: opts.reply ?? BRIEF, usage: { input_tokens: 40_000, output_tokens: 1_500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } } as never
  })
  on('fs.write', (_, e) => { calls.writes.push(e as never); return { value: undefined } })
  on('command.run', { command: 'clear' }, () => { calls.clears++; if (calls.clears <= (opts.clearRefusals ?? 0)) throw new Error("busy"); return { text: '' } })
  on('prompt.fill', (_, e) => { calls.fills.push((e as { text: string }).text); return { isFilled: !opts.fillRefused } as never })
  on('ui.copy', (_, e) => { calls.copies.push((e as { text: string }).text); return { value: { isCopied: true } } })
  return { ...w, calls }
}

async function handoff($: Dollar) {
  return $.command.run({ command: 'cmaxx-handoff', args: '' } as never)
}

test('handoff: Haiku writes it from the chat read locally; the main model never runs', async ($, on) => {
  const h = handoffEngine(on)
  await start($, 'terminal')
  const r = await handoff($)
  expect(h.steps.n).toBe(0)
  expect(h.calls.model.length).toBe(1)
  expect(h.calls.model[0]).toMatchObject({ model: 'haiku', effort: 'high', maxTokens: 64_000 }) // no cap yet: the API's ceiling
  expect(h.calls.model[0]).toMatchObject({ timeoutMs: 180_000 }) // your call: 3 minutes, then facts only
  expect(String(h.calls.model[0]!.system)).toContain('## What Was Tried and Why It Failed') // the real skill file
  expect(String(h.calls.model[0]!.prompt)).toContain('# Extracted Facts')
  expect(h.calls.writes.length).toBe(2) // the brief, then the folder's .gitignore
  expect(h.calls.writes[0]!.path).toMatch(/\/\.claude\/handoffs\/\d{4}-\d\d-\d\d-\d{6}-chat-1\.md$/)
  expect(h.calls.writes[0]!.text).toContain('## Handoff Confidence')
  expect(h.calls.writes[0]!.text).toContain('- hooks/register.tsx')
  // the line is a notice kept in the old chat, not command output that goes unseen after the clear
  expect(r.text).toBe(undefined)
  expect(h.calls.notices.length).toBe(1)
  expect(h.calls.notices[0]).toMatch(/^Handoff saved to \.claude\/handoffs\/.+\. This command never resent the chat to the main model: no cache read, no rebuild\.$/)
})

test('handoff: it clears to a fresh chat and puts the line in its box, unsent', async ($, on) => {
  const h = handoffEngine(on)
  await start($, 'terminal')
  await handoff($)
  await h.clock.advance(1) // /clear starts on a timer once the command has returned
  await w8()
  expect(h.calls.copies).toEqual([])
  expect(h.calls.clears).toBe(1)
  await $.classic.SessionStart({ source: 'clear', session_id: 'chat-2', model: 'claude-opus-5-5' } as never)
  await w8()
  expect(h.calls.fills.length).toBe(1)
  expect(h.calls.fills[0]).toMatch(/^Read \.claude\/handoffs\/.+-chat-1\.md and continue from where we left off\.$/)
  await expectBar($, WAITING)
})

// Seen live at 23:31 in VS Code: /clear refused right after the command, the session still busy.
test('handoff: /clear refused at first is retried, and the fresh chat still opens', async ($, on) => {
  const h = handoffEngine(on, { clearRefusals: 2 })
  await start($, 'terminal')
  await handoff($)
  await settle(h)
  expect(h.calls.clears).toBe(3)
  expect(h.calls.copies).toEqual([])
  await $.classic.SessionStart({ source: 'clear', session_id: 'chat-2', model: 'claude-opus-5-5' } as never)
  await w8()
  expect(h.calls.fills.length).toBe(1)
})

test('handoff: /clear refused every time → the line goes to the clipboard and nothing is cleared', async ($, on) => {
  const h = handoffEngine(on, { clearRefusals: 99 })
  await start($, 'terminal')
  await handoff($)
  await settle(h)
  expect(h.calls.clears).toBe(4)
  expect(h.calls.copies.length).toBe(1)
  expect(h.calls.fills.length).toBe(0)
})

// runs out the clear retries (0, 0.5, 1.5, 3 s) on the test clock
async function settle(h: { clock: { advance: (ms: number) => Promise<unknown> } }) {
  for (const ms of [1, 500, 1_500, 3_000, 1]) {
    await h.clock.advance(ms)
    await w8()
  }
}

test('handoff: Haiku fails → a facts-only file is still written', async ($, on) => {
  const h = handoffEngine(on, { reply: null })
  await start($, 'terminal')
  const r = await handoff($)
  expect(h.calls.writes[0]!.text).toContain('Haiku did not return a usable brief')
  expect(h.calls.writes[0]!.text).toContain('## Last Real User Message (verbatim)\nship it')
  expect(h.calls.notices[0]).toContain('facts only')
})

test('handoff: a reply with no sections is not used as a brief', async ($, on) => {
  const h = handoffEngine(on, { reply: 'Sure! Here is a summary of the chat.' })
  await start($, 'terminal')
  const r = await handoff($)
  expect(h.calls.writes[0]!.text.includes('Sure!')).toBe(false)
  // the reason, with Haiku's counts: out at the cap would mean it ran out of room
  expect(h.calls.notices[0]).toContain("(facts only: Haiku's reply had none of the sections, in 40000 / out 1500 of 64000 tokens)")
  expect(h.calls.notices[0]).toContain('This command never resent the chat to the main model: no cache read, no rebuild.') // no reply yet, so no bar record
})

// lets fire-and-forget promises (fill, copy) settle
// the kit runs on a real event loop: let queued work settle
const w8 = () => new Promise(r => (globalThis as unknown as { setTimeout: (f: (v: unknown) => void, ms: number) => void }).setTimeout(r, 20))

test('handoff: the box refuses the line → it goes to the clipboard', async ($, on) => {
  const h = handoffEngine(on, { fillRefused: true })
  await start($, 'terminal')
  await handoff($)
  await h.clock.advance(1)
  await w8()
  await $.classic.SessionStart({ source: 'clear', session_id: 'chat-2', model: 'claude-opus-5-5' } as never)
  await w8()
  expect(h.calls.fills.length).toBe(1)
  expect(h.calls.copies).toEqual(h.calls.fills)
})

test('handoff: on an expired cache the old chat sees the approx saving, net of Haiku', async ($, on) => {
  const h = handoffEngine(on)
  await start($, 'terminal')
  await h.reply($, { read: 228_000, write: 0 })
  await h.clock.advance(70 * MIN)
  const r = await handoff($)
  // rebuild 228K on Opus 1h = $1.824; Haiku 40K in + 1.5K out = $0.00475; tokens 228,000 - 41,500
  expect(h.calls.notices[0]!.endsWith('You saved approx 174K tokens and $1.72.')).toBe(true)
})

test('handoff: a refused notice falls back to the command output, so the line is never lost', async ($, on) => {
  const h = handoffEngine(on, { noticeRefused: true })
  await start($, 'terminal')
  const r = await handoff($)
  expect(r.text).toMatch(/^Handoff saved to /)
})

// Seen live at 00:12 on desktop: /clear reused the tab (old chat out of view) and the box stayed empty (F52).
test('handoff on desktop: no /clear; the command output and a pop-up carry the line, copied', async ($, on) => {
  const h = handoffEngine(on, { surface: 'desktop' })
  await start($, 'desktop')
  const r = await handoff($)
  await settle(h)
  expect(h.calls.clears).toBe(0)
  expect(h.calls.fills.length).toBe(0)
  expect(h.calls.copies.length).toBe(1)
  expect(h.calls.copies[0]).toMatch(/^Read \.claude\/handoffs\/.+-chat-1\.md and continue from where we left off\.$/)
  expect(h.calls.notices).toEqual([]) // the desktop app doesn't draw a notice row (F53)
  expect(r.text).toMatch(/To continue, start a new chat and paste \(auto-copied\): Read \.claude\/handoffs\/.+-chat-1\.md and continue from where we left off\.$/)
})

// VS Code clears and fills like the terminal; its notice row is kept but not drawn (F70, F71).
test('handoff in VS Code: clears to a fresh chat with the line in its box, unsent', async ($, on) => {
  const h = handoffEngine(on, { surface: 'vscode' })
  await start($, 'vscode')
  const r = await handoff($)
  await h.clock.advance(1)
  await w8()
  expect(r.text).toBe(undefined)
  expect(h.calls.clears).toBe(1)
  await $.classic.SessionStart({ source: 'clear', session_id: 'chat-2', model: 'claude-opus-5-5' } as never)
  await w8()
  expect(h.calls.copies).toEqual([])
  expect(h.calls.fills[0]).toMatch(/^Read \.claude\/handoffs\/.+-chat-1\.md and continue from where we left off\.$/)
})

// Only the terminal clears: the line goes in the fresh chat's box, the notice stays in the old chat.
test('handoff in the terminal: clears to a fresh chat, line in its box, notice kept in the old chat', async ($, on) => {
  const h = handoffEngine(on, { surface: 'terminal' })
  await start($, 'terminal')
  const r = await handoff($)
  await h.clock.advance(1)
  await w8()
  expect(r.text).toBe(undefined)
  expect(h.calls.notices.length).toBe(1)
  expect(h.calls.clears).toBe(1)
  await $.classic.SessionStart({ source: 'clear', session_id: 'chat-2', model: 'claude-opus-5-5' } as never)
  await w8()
  expect(h.calls.copies).toEqual([])
  expect(h.calls.fills[0]).toMatch(/^Read \.claude\/handoffs\/.+-chat-1\.md and continue from where we left off\.$/)
})

// With sendGuard warn, sending into an expired big chat warns once and never blocks; checked on the terminal.
test('send warning in the terminal (sendGuard warn): a red chat warns, the message still goes through unchanged', { options: { sendGuard: 'warn' } }, async ($, on) => {
  const w = engine(on)
  on('prompt.submit', (_, e) => ({ text: (e as { text: string }).text }) as never)
  await start($, 'terminal')
  await $.classic.SessionStart({ source: 'resume', session_id: 'chat-1', seconds_since_last_response: 7200, context_tokens: 290_000, prompt_cache_likely_expired: true, model: 'claude-opus-5-5' } as never)
  const r = await $.prompt.submit({ text: 'carry on', wait: false, origin: { kind: 'composer' } } as never)
  expect((r as { text: string; drop?: unknown }).text).toBe('carry on')
  expect((r as { drop?: unknown }).drop).toBe(undefined)
  expect(w.toasts.filter(t => t.includes('Heads-up: ')).length).toBe(1)
  // the engine's own turns (claude -p) never warn
  await $.prompt.submit({ text: 'x', wait: false, origin: { kind: 'sdk' } } as never)
  expect(w.toasts.filter(t => t.includes('Heads-up: ')).length).toBe(1)
})

// --- review fixes (2026-11-17) ----------------------------------------------------
test('a broken store never costs the commands, the bar or the pop-up', async ($, on) => {
  const w = engine(on, { brokenStore: true })
  await start($)
  expect(w.commands).toEqual(['cmaxx', 'cmaxx-handoff', 'cmaxx-update', 'cmaxx-stats', 'cmaxx-warm'])
  await w.reply($, { read: 290_000, write: 0 })
  await w.clock.advance(MIN)
  await expectBar($, '🟢 59 min left · next message ≈ $0.06 · 290K / 1M · ✅ Keep going')
  await w.clock.advance(61 * MIN)
  expect(w.toasts.filter(t => t.includes('🔴 cache expired')).length).toBe(1)
})

test('weeks away: an 8-day-old record is pruned (7-day rule), and a resume still fills the bar', async ($, on) => {
  const old = { at: T0 - 8 * 24 * 60 * MIN, prefix: 50_000, out: 0, model: 'claude-opus-5-5', read: 50_000, write: 0, ttlMin: 60, miss5: 0, warned: false, window: 1_000_000 }
  engine(on, { store: { 'cmx:chat-1': old } })
  await start($)
  await expectBar($, WAITING) // pruned: kept, it would show its expired record
  await $.classic.SessionStart({ source: 'resume', session_id: 'chat-1', seconds_since_last_response: 30 * 24 * 3600, context_tokens: 290_000, prompt_cache_likely_expired: true, model: 'claude-opus-5-5' } as never)
  await expectBar($, '🔴 cache expired · next message ≈ $2.32 (40× more) · 290K / 1M · 🔄 Try /cmaxx-handoff to save 232K tokens | $2.21')
})

test('clock set back: a record from the "future" still gives a valid bar', async ($, on) => {
  const saved = { at: T0 + 10 * MIN, prefix: 50_000, out: 0, model: 'claude-opus-5-5', read: 50_000, write: 0, ttlMin: 60, miss5: 0, warned: false, window: 1_000_000 }
  engine(on, { store: { 'cmx:chat-1': saved } })
  await start($)
  const out = await bars($)
  expect(out.some(t => !t || /NaN|-\d/.test(t))).toBe(false)
})

test('handoff: the folder gets a .gitignore once, so briefs never reach git', async ($, on) => {
  const h = handoffEngine(on)
  let exists = false
  on('fs.stat', (_, e) => { if (exists && String((e as { path: string }).path).endsWith('.gitignore')) return { value: { kind: 'file' } } as never; throw new Error('missing') })
  await start($, 'vscode')
  await handoff($)
  expect(h.calls.writes[1]!.path.endsWith('/.claude/handoffs/.gitignore')).toBe(true)
  expect(h.calls.writes[1]!.text).toBe('*\n')
  exists = true
  await handoff($)
  expect(h.calls.writes.filter(w => w.path.endsWith('.gitignore')).length).toBe(1)
})

test('handoff: a /clear more than 30 s later (your own) gets an empty box, not the old line', async ($, on) => {
  const h = handoffEngine(on)
  await start($, 'vscode')
  await handoff($)
  await h.clock.advance(1) // the clear is queued, but its fresh chat never opens (you sent a message first)
  await w8()
  expect(h.calls.clears).toBe(1)
  await h.clock.advance(31_000)
  await w8()
  await $.classic.SessionStart({ source: 'clear', session_id: 'chat-2', model: 'claude-opus-5-5' } as never)
  await w8()
  expect(h.calls.fills).toEqual([])
})

// --- /cmaxx-stats (0.3.0) --------------------------------------------------------
async function stats($: Dollar) {
  return String((await $.command.run({ command: 'cmaxx-stats', args: '' } as never)).text)
}

test('stats: replies, a cold rebuild after expiry, and all chats adding up', async ($, on) => {
  const retired = { since: T0 - 60 * 24 * 60 * MIN, replies: 5, read: 0, write: 0, input: 0, rebuilds: 0, rebuildTokens: 0, rebuildUsd: 0, handoffs: 0, savedTokens: 0, savedUsd: 0, haikuUsd: 0, chats: 1 }
  const w = engine(on, { store: { 'st:retired': retired } }) // chats pruned earlier
  await start($)
  await w.reply($, { read: 0, write: 228_000 }) // first reply: no earlier record, so not a rebuild
  await w.clock.advance(70 * MIN)
  await w.reply($, { read: 0, write: 228_000 }) // after the hour: a rebuild, priced as the 1h write
  await w.clock.advance(5 * MIN)
  await w.reply($, { read: 228_000, write: 0 }) // warm: not a rebuild
  const t = await stats($)
  expect(t).toContain('| Cold rebuilds paid | 1 (228K tokens, $1.82) | 1 (228K tokens, $1.82) |')
  expect(t).toContain('| Replies | 3 | 8 |')
  expect(t).toContain('| Chats | – | 2 |')
  expect(t).toContain('| Cache hit rate | 33% | 33% |')
})

test('stats: a handoff on an expired chat counts the notice\'s saving and Haiku\'s cost', async ($, on) => {
  const h = handoffEngine(on)
  await start($, 'vscode')
  await h.reply($, { read: 228_000, write: 0 })
  await h.clock.advance(70 * MIN)
  await handoff($)
  const t = await stats($)
  expect(t).toContain('| Handoffs | 1 | 1 |')
  expect(t).toContain('| Auto-compacts | 0 | 0 |')
  // Haiku in the stand-in used 40,000 in / 1,500 out, and the fresh chat's start is 13K:
  // 228K - 41.5K - 13K = 173.5K; $1.824 - $0.00475 - $0.104 = $1.715
  expect(t).toContain('| Tokens saved | 174K | 174K |')
  expect(t).toContain('| Saved by handoffs | $1.72 | $1.72 |')
  expect(h.calls.notices[0]).toContain('You saved approx 174K tokens and $1.72.')
})

test('stats: a broken store still answers /cmaxx-stats, with zeros', async ($, on) => {
  engine(on, { brokenStore: true })
  await start($)
  expect(await stats($)).toContain('| Replies | 0 | 0 |')
})

// --- 0.4.0: stats fill-in, /cmaxx-update -----------------------------------------------
const TRANSCRIPT = [
  JSON.stringify({ type: 'assistant', timestamp: '2026-11-17T10:00:00Z', message: { id: 'a1', model: 'claude-opus-5-5', usage: { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 228_000, output_tokens: 0 } } }),
  JSON.stringify({ type: 'assistant', timestamp: '2026-11-17T12:00:00Z', message: { id: 'a2', model: 'claude-opus-5-5', usage: { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 228_000, output_tokens: 0 } } }),
].join('\n')

function onDisk(on: On, size: number) {
  const reads = { n: 0 }
  on('fs.stat', () => ({ value: { kind: 'file', size } }) as never)
  on('fs.read', () => { reads.n++; return { value: TRANSCRIPT } as never })
  return reads
}
const resume = ($: Dollar) => $.classic.SessionStart({ source: 'resume', session_id: 'chat-1', transcript_path: '/t/chat-1.jsonl', model: 'claude-opus-5-5' } as never)

test('stats fill-in: an older chat\'s history is read once from its transcript, then counted live', async ($, on) => {
  const w = engine(on)
  const reads = onDisk(on, 1_000)
  await start($)
  await resume($)
  await resume($) // already filled: not read again
  expect(reads.n).toBe(1)
  expect(await stats($)).toContain('| Cold rebuilds paid | 1 (228K tokens, $1.82) | 1 (228K tokens, $1.82) |')
  await w.reply($, { read: 228_000, write: 0 })
  const t = await stats($)
  expect(t).toContain('| Replies | 3 | 3 |')
  expect(t).toContain('| Chats | – | 1 |')
})

test('stats fill-in: a transcript over 4 MiB is not read; the column says since when it was counted', async ($, on) => {
  const w = engine(on)
  const reads = onDisk(on, 5 * 1024 * 1024)
  await start($)
  await resume($)
  await w.reply($, { read: 228_000, write: 0 })
  expect(reads.n).toBe(0)
  const t = await stats($)
  expect(t).toContain('| | This chat (since 2027-01-15) | All chats |')
  expect(t).toContain('| Replies | 1 | 1 |')
})

function updateEngine(on: On, o: { latest?: string; prices?: unknown; processExit?: number; processOut?: string; offline?: boolean; pricesFail?: boolean; store?: Record<string, unknown> } = {}) {
  const w = engine(on, { store: o.store })
  const calls = { argv: [] as string[][], urls: [] as string[] }
  on('fs.read', (_, e) => {
    if (String((e as { path: string }).path).endsWith('/.claude-plugin/plugin.json')) return { value: JSON.stringify({ name: 'cache-maxxing', version: '0.4.0' }) } as never
    throw new Error('unexpected read')
  })
  on('http.fetch', (_, e) => {
    const url = (e as { url: string }).url
    calls.urls.push(url)
    if (o.offline || (o.pricesFail && url.endsWith('prices.json'))) throw new Error('ENOTFOUND')
    const body = url.endsWith('plugin.json') ? { version: o.latest ?? '0.4.0' } : (o.prices ?? { sourceDate: '2026-12-02', prices: { 'opus-5-5': [4, 0.2], 'opus-6': [5, 0.5] } })
    return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(body) } } as never
  })
  on('process.run', (_, e) => {
    calls.argv.push([...(e as { argv: string[] }).argv])
    if (o.processExit === undefined) throw new Error('not available on this surface')
    return { value: { exitCode: o.processExit, stdout: o.processOut ?? '', stderr: '' } } as never
  })
  on('ui.log', () => ({ value: undefined }))
  return { ...w, calls }
}
const runUpdate = async ($: Dollar) => String((await $.command.run({ command: 'cmaxx-update', args: '' } as never)).text)

test('update, same version: only this repo\'s files are read, and a new model is priced at once', async ($, on) => {
  const u = updateEngine(on)
  await start($)
  const t = await runUpdate($)
  expect(t).toBe('cache-maxxing 0.4.0 is the latest version. Prices updated to 2026-12-02: new claude-opus-6.')
  expect(u.calls.argv).toEqual([])
  // the version from this fork, the price list from upstream, where it is maintained
  expect(u.calls.urls).toEqual(['https://raw.githubusercontent.com/Mixonn/cache-maxxing/main/.claude-plugin/plugin.json', 'https://raw.githubusercontent.com/5m0k3/cache-maxxing/main/prices.json'])
  await u.reply($, { read: 50_000, write: 0, model: 'claude-opus-6' })
  await expectBar($, '🟢 60 min left · next message ≈ $0.03 · 50K / 1M · ✅ Keep going')
  expect(await runUpdate($)).toContain('Prices: up to date (2026-12-02).')
})

test('update, newer version: Claude Code\'s updater runs where it may; elsewhere the reply says how', async ($, on) => {
  const u = updateEngine(on, { latest: '0.5.0', processExit: 0 })
  await start($)
  expect(await runUpdate($)).toContain('Updated cache-maxxing 0.4.0 → 0.5.0. Run /reload-plugins')
  expect(u.calls.argv).toEqual([['claude', 'plugin', 'update', 'cache-maxxing@cache-maxxing']])
})

test('update, newer version but the updater is refused: manual steps, and prices still refreshed', async ($, on) => {
  updateEngine(on, { latest: '0.5.0' })
  await start($)
  const t = await runUpdate($)
  expect(t).toContain('Version 0.5.0 is out (you have 0.4.0). To update:')
  expect(t).toContain('Enable auto-update')
  expect(t).toContain('Prices updated to 2026-12-02')
})

test('update: offline or a bad table changes nothing', async ($, on) => {
  updateEngine(on, { offline: true })
  await start($)
  expect(await runUpdate($)).toBe("Couldn't check for a new version: GitHub not reachable (offline?). Prices not checked: GitHub not reachable (offline?). Nothing changed.")
})

test('update: a refused price table leaves the prices as they were', async ($, on) => {
  const u = updateEngine(on, { prices: { sourceDate: '2026-12-02', prices: { 'opus-5-5': [4, 9] } } })
  await start($)
  expect(await runUpdate($)).toContain('Prices not changed: the downloaded table was refused (bad price for opus-5-5).')
  await u.reply($, { read: 50_000, write: 0 })
  await expectBar($, '🟢 60 min left · next message ≈ $0.01 · 50K / 1M · ✅ Keep going')
})

test('prices saved by an earlier /cmaxx-update are used after a restart', async ($, on) => {
  const w = engine(on, { store: { prices: { sourceDate: '2026-12-02', prices: { 'opus-6': [5, 0.5] } } } })
  await start($)
  await w.reply($, { read: 50_000, write: 0, model: 'claude-opus-6' })
  await expectBar($, '🟢 60 min left · next message ≈ $0.03 · 50K / 1M · ✅ Keep going')
})

// --- final-review fixes ------------------------------------------------------------
test('a session that never gets a reply is not a chat; a non-interactive one is never counted', async ($, on) => {
  const w = engine(on)
  on('fs.stat', () => { throw new Error('ENOENT') }) // a new chat: no transcript yet
  await start($)
  await $.classic.SessionStart({ source: 'startup', session_id: 'chat-1', transcript_path: '/t/chat-1.jsonl', model: 'claude-opus-5-5' } as never)
  expect(await stats($)).toContain('| Chats | – | 0 |')
  await w.reply($, { read: 0, write: 50_000 })
  expect(await stats($)).toContain('| Chats | – | 1 |')
})

test('claude -p and other non-interactive sessions are not counted', async ($, on) => {
  const w = engine(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: false })
  await w.reply($, { read: 0, write: 50_000 })
  expect(await stats($)).toContain('| Replies | 0 | 0 |')
})

// The desktop app and VS Code drive Claude Code the way the SDK does: session.start says the
// session is not interactive and names no surface; the app's window attaches right after.
const desktopStart = ($: Dollar) => $.session.start({ cwd: '/', isInteractive: false } as never)

test('desktop app: not interactive at session.start, but its window is attached: the chat is counted', async ($, on) => {
  const w = engine(on, { surfaces: ['desktop'] })
  await desktopStart($)
  await w.reply($, { read: 0, write: 50_000 })
  expect(await stats($)).toContain('| Replies | 1 | 1 |')
})

test('a fork does not read its transcript (the parent\'s rows): counted from its first reply', async ($, on) => {
  const w = engine(on)
  const reads = onDisk(on, 1_000)
  await start($)
  await $.classic.SessionStart({ source: 'fork', session_id: 'chat-1', transcript_path: '/t/chat-1.jsonl', model: 'claude-opus-5-5' } as never)
  await w.reply($, { read: 228_000, write: 0 })
  expect(reads.n).toBe(0)
  expect(await stats($)).toContain('| Replies | 1 | 1 |')
})

test('after 90 days a chat is retired into the totals; resumed, it is not read or counted again', async ($, on) => {
  const old = { since: T0 - 100 * 24 * 60 * MIN, at: T0 - 100 * 24 * 60 * MIN, replies: 2, read: 0, write: 0, input: 0, rebuilds: 0, rebuildTokens: 0, rebuildUsd: 0, handoffs: 0, savedTokens: 0, savedUsd: 0, isFilled: true }
  engine(on, { store: { 'st:chat-1': old } })
  const reads = onDisk(on, 1_000)
  await start($)
  await w8() // prune runs in the background
  await resume($)
  expect(reads.n).toBe(0)
  const t = await stats($)
  expect(t).toContain('| Replies | 0 | 2 |')
  expect(t).toContain('| Chats | – | 1 |')
})

test('update: a failed price download never hides a finished update', async ($, on) => {
  updateEngine(on, { latest: '0.5.0', processExit: 0, pricesFail: true })
  await start($)
  const t = await runUpdate($)
  expect(t).toContain('Updated cache-maxxing 0.4.0 → 0.5.0. Run /reload-plugins')
  expect(t).toContain('Prices not checked: GitHub not reachable (offline?).')
  expect(t.includes('Nothing changed')).toBe(false)
})

test('a downloaded table dated like the built-in one never overrides it', async ($, on) => {
  const same = { sourceDate: PRICES_DATE, prices: { 'opus-5-5': [9, 0.9] } }
  const u = updateEngine(on, { store: { prices: same }, prices: same })
  await start($)
  await u.reply($, { read: 50_000, write: 0 })
  await expectBar($, '🟢 60 min left · next message ≈ $0.01 · 50K / 1M · ✅ Keep going') // bundled $4/$0.20, not $9
  expect(await runUpdate($)).toContain(`Prices: up to date (${PRICES_DATE}).`)
})

// --- 0.4.x: GitHub issues #3, #4, #5, #6 -----------------------------------------------
test('API key or usage credits: a reply that wrote the 5m cache counts down 5 minutes (issue #4)', async ($, on) => {
  const w = engine(on)
  await start($)
  await w.reply($, { read: 0, write: 50_000, ttl: 5 })
  await expectBar($, '🟢 5 min left · next message ≈ $0.01 · 50K / 1M · ✅ Keep going')
  await w.clock.advance(2 * MIN)
  await w.reply($, { read: 50_000, write: 0 }) // wrote nothing: keeps the 5 minutes
  await w.clock.advance(6 * MIN)
  await expectBar($, '🟠 cache expired · next message ≈ $0.25 (25× more) · 50K / 1M · Small chat, fine to keep going')
})

test('resume: the exact record beats the session-start estimate of the same reply (issue #4)', async ($, on) => {
  const w = engine(on, { streamMs: 3 * MIN })
  await start($)
  await w.reply($, { read: 45_000, write: 5_000 }) // started at T0, ended 3 min later
  await $.classic.SessionStart({ source: 'resume', session_id: 'chat-1', seconds_since_last_response: 0, context_tokens: 50_000, model: 'claude-opus-5-5' } as never)
  await expectBar($, '🟢 57 min left · next message ≈ $0.01 · 50K / 1M · ✅ Keep going')
})

test('the 🔴 saving uses the size of your own fresh chats, learned from their first replies (issue #3)', async ($, on) => {
  const w = engine(on, { store: { fresh: [40_000, 44_000] } })
  on('fs.stat', () => { throw new Error('ENOENT') })
  await start($)
  await $.classic.SessionStart({ source: 'startup', session_id: 'chat-1', transcript_path: '/t/chat-1.jsonl', model: 'claude-opus-5-5' } as never)
  await w.reply($, { read: 0, write: 42_000 })
  await w.reply($, { read: 42_000, write: 186_000 })
  await w.clock.advance(70 * MIN)
  // 228K - 45K Haiku estimate - (42K median of 40K, 44K and this chat's 42K + 4K brief) = 137K; two samples would fall back to 13K: 170K
  expect((await bars($))[0]).toContain('🔄 Try /cmaxx-handoff to save 137K tokens')
})

test('stats: a second handoff of the same expired chat counts no second saving (issue #3)', async ($, on) => {
  const h = handoffEngine(on)
  await start($, 'vscode')
  await h.reply($, { read: 228_000, write: 0 })
  await h.clock.advance(70 * MIN)
  await handoff($)
  await handoff($)
  const t = await stats($)
  expect(t).toContain('| Handoffs | 2 | 2 |')
  expect(t).toContain('| Tokens saved | 174K | 174K |')
})

test('compact: a 0 from the engine is not a free rebuild (issue #5)', async ($, on) => {
  const w = engine(on, { contextTokens: 0 })
  await start($)
  await w.reply($, { read: 228_000, write: 0 })
  await $.classic.PostCompact({ trigger: 'manual', compact_summary: 'x'.repeat(40_000) } as never)
  await expectBar($, '🟠 cache reset (chat compacted) · next message ≈ $0.24 (40× more) · 30K / 1M · Small chat, fine to keep going')
})

test('stats: a warm reply that read under half the chat paid for a rebuild with no event (issue #5)', async ($, on) => {
  const w = engine(on)
  await start($)
  await w.reply($, { read: 228_000, write: 0 })
  await w.clock.advance(5 * MIN)
  await w.reply($, { read: 0, write: 228_000 }) // effort or tools changed, old images cleared: the cache was dropped
  expect(await stats($)).toContain('| Cold rebuilds paid | 1 (228K tokens, $1.82) |')
})

test('update: an older download never replaces newer prices saved earlier (issue #6)', async ($, on) => {
  const newer = { sourceDate: '2026-12-05', prices: { 'opus-5-5': [4, 0.2], 'opus-6': [8, 0.8] } } // the download says [5, 0.5]
  const u = updateEngine(on, { store: { prices: newer } }) // the download is dated 2026-12-02
  await start($)
  expect(await runUpdate($)).toContain('Prices: up to date (2026-12-05).')
  await u.reply($, { read: 50_000, write: 0, model: 'claude-opus-6' })
  await expectBar($, '🟢 60 min left · next message ≈ $0.04 · 50K / 1M · ✅ Keep going')
})

test('update: when Claude Code says it is already at the latest, the reply never claims "Updated" (F73)', async ($, on) => {
  updateEngine(on, { latest: '0.5.0', processExit: 0, processOut: '✔ cache-maxxing is already at the latest version (0.4.0).' })
  await start($)
  const t = await runUpdate($)
  expect(t.includes('Updated')).toBe(false)
  expect(t).toContain('claude plugin marketplace update cache-maxxing')
})

// --- auto-compact (0.6.0) ----------------------------------------------------------
// The chat, Haiku and the engine's compaction are stand-ins; the ticker and the gate are real.
function autoEngine(on: On, opts: { judgment?: string | null; compactRejects?: number; veto?: boolean; store?: Record<string, unknown>; sets?: { key: string; value: unknown }[]; surfaces?: string[] } = {}) {
  const w = engine(on, { store: opts.store, sets: opts.sets, surfaces: opts.surfaces })
  const calls = { judgments: [] as { model: string; system?: unknown; prompt: unknown; effort?: string; maxTokens?: number }[], compacts: [] as { instructions?: string }[], notices: [] as string[] }
  on('session.messages', () => ({ value: [
    { role: 'user', text: 'make the tests pass', toolUses: [] },
    { role: 'assistant', text: 'two still fail; next I will fix the parser', toolUses: [] },
  ] }))
  on('ui.log', () => ({ value: undefined }))
  on('model.complete', (_, e) => {
    calls.judgments.push(e as never)
    return { value: opts.judgment === null
      ? { isAnswered: false, reason: 'api-error', text: '' }
      : { isAnswered: true, text: opts.judgment ?? 'UNFINISHED', usage: { input_tokens: 900, output_tokens: 3, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } } as never
  })
  on('session.compact', (_, e) => {
    calls.compacts.push(e as never)
    if (calls.compacts.length <= (opts.compactRejects ?? 0)) throw new Error('a turn is running')
    return (opts.veto ? { skip: 'a hook said no' } : { messages: [{ role: 'user', text: 'summary of the chat', toolUses: [] }], tokensBefore: 300_000, tokensAfter: 31_000 }) as never
  })
  on('session.append', (_, e, next) => {
    const m = (e as unknown as { message: { type: string; content: { text: string }[] } }).message
    if (m.type === 'system') calls.notices.push(m.content[0]!.text)
    return next(e)
  })
  return { ...w, calls }
}

test('auto-compact: an unfinished chat is compacted once, 5 minutes before its cache expires', async ($, on) => {
  const a = autoEngine(on)
  await start($)
  await a.reply($, { read: 300_000, write: 0 })
  await a.clock.advance(54 * MIN)
  expect(a.calls.judgments.length).toBe(0) // 6 minutes left: not yet
  await a.clock.advance(MIN + 2_000)
  expect(a.steps.n).toBe(1) // the plugin itself never sends the chat to the main model
  expect(a.calls.judgments.length).toBe(1)
  expect(a.calls.judgments[0]).toMatchObject({ model: 'haiku', effort: 'low', maxTokens: 200 })
  expect(String(a.calls.judgments[0]!.prompt)).toContain('two still fail')
  expect(a.calls.compacts.length).toBe(1)
  expect(String(a.calls.compacts[0]!.instructions)).toContain('exact next steps')
  expect(a.calls.notices).toEqual([autoCompactNotice('cache', 300_000, 31_000)])
  expect(a.toasts.some(t => t.includes('compacted this chat on its own'))).toBe(true)
  await expectBar($, '🟠 cache reset (chat compacted) · next message ≈ $0.25 (40× more) · 31K / 1M · Small chat, fine to keep going')
  await a.clock.advance(2 * MIN)
  expect(a.calls.judgments.length).toBe(1)
  expect(a.calls.compacts.length).toBe(1)
  expect(String((await $.command.run({ command: 'cmaxx-stats', args: '' } as never)).text)).toContain('| Auto-compacts | 1 | 1 |')
})

test('auto-compact: works in the desktop app, where session.start says not interactive', async ($, on) => {
  const a = autoEngine(on, { surfaces: ['desktop'] })
  await desktopStart($)
  await a.reply($, { read: 300_000, write: 0 })
  await a.clock.advance(55 * MIN + 2_000)
  expect(a.calls.judgments.length).toBe(1)
  expect(a.calls.compacts.length).toBe(1)
})

test('auto-compact: never in claude -p or a bare SDK host (not interactive, nothing attached)', async ($, on) => {
  const a = autoEngine(on, { surfaces: [] })
  await desktopStart($)
  await a.reply($, { read: 300_000, write: 0 })
  await a.clock.advance(55 * MIN + 2_000)
  expect(a.calls.judgments.length).toBe(0)
  expect(a.calls.compacts.length).toBe(0)
})

test('auto-compact: a finished chat is left alone, and judged only once', async ($, on) => {
  const a = autoEngine(on, { judgment: 'FINISHED' })
  await start($)
  await a.reply($, { read: 300_000, write: 0 })
  await a.clock.advance(58 * MIN)
  expect(a.calls.judgments.length).toBe(1)
  expect(a.calls.compacts.length).toBe(0)
  expect(a.calls.notices).toEqual([])
})

for (const [name, judgment] of [['Haiku is down', null], ['Haiku answers in prose', 'hard to say']] as const) {
  test(`auto-compact: no usable judgment (${name}) means no compaction and no second question`, async ($, on) => {
    const a = autoEngine(on, { judgment })
    await start($)
    await a.reply($, { read: 300_000, write: 0 })
    await a.clock.advance(58 * MIN)
    expect(a.calls.judgments.length).toBe(1)
    expect(a.calls.compacts.length).toBe(0)
  })
}

test('auto-compact: a refused compaction (a turn is running) is retried without asking Haiku again', async ($, on) => {
  const a = autoEngine(on, { compactRejects: 1 })
  await start($)
  await a.reply($, { read: 300_000, write: 0 })
  await a.clock.advance(55 * MIN + 2_000)
  expect(a.calls.compacts.length).toBe(1)
  expect(a.calls.notices).toEqual([])
  await a.clock.advance(10_000)
  expect(a.calls.compacts.length).toBe(2)
  expect(a.calls.judgments.length).toBe(1)
  expect(a.calls.notices.length).toBe(1)
})

test('auto-compact: a vetoed compaction is not tried again', async ($, on) => {
  const a = autoEngine(on, { veto: true })
  await start($)
  await a.reply($, { read: 300_000, write: 0 })
  await a.clock.advance(58 * MIN)
  expect(a.calls.compacts.length).toBe(1)
  expect(a.calls.notices).toEqual([])
})

test('auto-compact: a small chat is never judged (its rebuild is cheap anyway)', async ($, on) => {
  const a = autoEngine(on)
  await start($)
  await a.reply($, { read: 30_000, write: 0 })
  await a.clock.advance(70 * MIN)
  expect(a.calls.judgments.length).toBe(0)
})

test("auto-compact: another chat's limit reading (94% of the 5-hour window) compacts this idle chat early", async ($, on) => {
  const a = autoEngine(on, { store: { rl: { at: T0, limits: [{ kind: 'five_hour', percentUsed: 94 }] } } })
  await start($)
  await a.reply($, { read: 300_000, write: 0 })
  await a.clock.advance(40_000)
  expect(a.calls.compacts.length).toBe(1)
  expect(a.calls.notices).toEqual([autoCompactNotice('limit', 300_000, 31_000)])
})

test('auto-compact: a reply\'s rate-limit reading is shared with the other chats', async ($, on) => {
  const sets: { key: string; value: unknown }[] = []
  const a = autoEngine(on, { sets })
  on('session.measure', (_, e) => ({ changed: e.changed }))
  await start($)
  await $.session.measure({ context: { window: 1_000_000 }, rateLimits: [{ kind: 'seven_day', percentUsed: 95, resetsAt: '2030-01-01T00:00:00Z' }], changed: ['rateLimits'] } as never)
  expect(sets.find(x => x.key === 'rl')?.value).toEqual({ at: T0, limits: [{ kind: 'seven_day', percentUsed: 95, resetsAt: '2030-01-01T00:00:00Z' }] })
  await a.reply($, { read: 300_000, write: 0 })
  await a.clock.advance(40_000)
  expect(a.calls.compacts.length).toBe(1)
})

test('auto-compact: claude -p and other non-interactive sessions are never compacted', async ($, on) => {
  const a = autoEngine(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: false })
  await a.reply($, { read: 300_000, write: 0 })
  await a.clock.advance(58 * MIN)
  expect(a.calls.judgments.length).toBe(0)
})

// --- the handoff button (0.7.0) ----------------------------------------------------
// One click on the 🔴 bar does what /cmaxx-handoff does. On desktop the fresh chat is the user's
// Cmd+N and paste: the line is on the clipboard and the old chat stays put.
async function pressHandoff($: Dollar, surface: (typeof SURFACES)[number]) {
  const ui = await $.ui.mount({ ...BAR, surface })
  await ui.press({ key: 'handoff' })
  await ui.unmount()
}

test('handoff button: only on the 🔴 bar, on every surface', async ($, on) => {
  const h = handoffEngine(on)
  await start($)
  await h.reply($, { read: 228_000, write: 0 })
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...BAR, surface })
    expect(await ui.find({ type: 'Button', key: 'handoff' })).toBe(undefined) // 🟢: nothing to save yet
    await ui.unmount()
  }
  await h.clock.advance(70 * MIN)
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...BAR, surface })
    expect((await ui.find({ type: 'Button', key: 'handoff' }))?.text).toBe('🔄 Handoff')
    await ui.unmount()
  }
})

test('handoff button: not on a small expired chat (🟠), where a rebuild is cheap', async ($, on) => {
  const h = handoffEngine(on)
  await start($)
  await h.reply($, { read: 30_000, write: 0 })
  await h.clock.advance(70 * MIN)
  const ui = await $.ui.mount({ ...BAR, surface: 'desktop' })
  expect(await ui.find({ type: 'Button', key: 'handoff' })).toBe(undefined)
  await ui.unmount()
})

test('handoff button on desktop: Haiku writes the brief, the line is copied, the old chat stays, the main model never runs', async ($, on) => {
  const h = handoffEngine(on, { surface: 'desktop' })
  await start($)
  await h.reply($, { read: 228_000, write: 0 })
  await h.clock.advance(70 * MIN)
  await pressHandoff($, 'desktop')
  expect(h.steps.n).toBe(1) // only the reply above: the expired chat was never resent
  expect(h.calls.model.filter(c => c.effort === 'high').length).toBe(1) // the handoff; auto-compact's own judgment ran too, at 5 minutes left
  expect(h.calls.writes[0]!.path).toMatch(/\/\.claude\/handoffs\/.+-chat-1\.md$/)
  expect(h.calls.copies.length).toBe(1)
  expect(h.calls.copies[0]).toMatch(/^Read \.claude\/handoffs\/.+-chat-1\.md and continue from where we left off\.$/)
  expect(h.calls.clears).toBe(0)
  expect(h.toasts.some(t => t.includes('start a new chat and paste (auto-copied)'))).toBe(true)
  expect(await stats($)).toContain('| Handoffs | 1 | 1 |')
})

test('handoff button in the terminal: clears to a fresh chat with the line in its box, as the command does', async ($, on) => {
  const h = handoffEngine(on, { surface: 'terminal' })
  await start($, 'terminal')
  await h.reply($, { read: 228_000, write: 0 })
  await h.clock.advance(70 * MIN)
  await pressHandoff($, 'terminal')
  await h.clock.advance(1)
  expect(h.calls.model.filter(c => c.effort === 'high').length).toBe(1) // the handoff; auto-compact's own judgment ran too, at 5 minutes left
  expect(h.calls.clears).toBe(1)
})

test('handoff button: Haiku unavailable still writes the facts-only brief and copies the line', async ($, on) => {
  const h = handoffEngine(on, { surface: 'desktop', reply: null })
  await start($)
  await h.reply($, { read: 228_000, write: 0 })
  await h.clock.advance(70 * MIN)
  await pressHandoff($, 'desktop')
  expect(h.calls.writes.length >= 1).toBe(true)
  expect(h.calls.copies.length).toBe(1)
})

// --- the cold-send guard (0.8.0) ----------------------------------------------------------
// Claude Code's dialog beneath the plugin: answers with a label, or null to close it, and records each question.
function answering(on: On, answer: string | null | (() => string | null)) {
  const asked: { question: string; options: string[] }[] = []
  on('tool.call', { tool: 'AskUserQuestion' }, (_, e) => {
    const q = (e as unknown as { questions: { question: string; options: { label: string }[] }[] }).questions[0]!
    asked.push({ question: q.question, options: q.options.map(o => o.label) })
    const a = typeof answer === 'function' ? answer() : answer
    if (a === null) return { deny: 'dismissed' } as never
    return { result: { questions: (e as unknown as { questions: unknown[] }).questions, answers: { [q.question]: a } } } as never
  })
  return asked
}

async function redChat($: Dollar, on: On) {
  on('prompt.submit', (_, e) => ({ text: (e as { text: string }).text }) as never)
  await start($, 'terminal')
  await $.classic.SessionStart({ source: 'resume', session_id: 'chat-1', seconds_since_last_response: 7200, context_tokens: 290_000, prompt_cache_likely_expired: true, model: 'claude-opus-5-5' } as never)
}
const send = ($: Dollar, text = 'carry on', kind = 'composer') => $.prompt.submit({ text, wait: false, origin: { kind } } as never) as Promise<{ text?: string; drop?: string }>

test('guard: a 🔴 chat asks first; Send anyway sends the message unchanged', async ($, on) => {
  engine(on)
  const asked = answering(on, 'Send anyway ($2.32)')
  await redChat($, on)
  const r = await send($)
  expect(r.drop).toBe(undefined)
  expect(r.text).toBe('carry on')
  expect(asked.length).toBe(1)
  expect(asked[0]!.options).toEqual(['Send anyway ($2.32)', "Don't send"])
  expect(asked[0]!.question).toMatch(/^cache-maxxing: this chat's cache expired 1h 00m ago, so this message rewrites 290K tokens ≈ \$2\.32/)
})

test("guard: Don't send drops the message, and the next send is asked again", async ($, on) => {
  engine(on)
  const asked = answering(on, "Don't send")
  await redChat($, on)
  expect((await send($)).drop).toBe(GUARD_NOT_SENT)
  expect((await send($)).drop).toBe(GUARD_NOT_SENT)
  expect(asked.length).toBe(2)
})

test('guard: a closed question drops once; the resend goes through unasked', async ($, on) => {
  engine(on)
  const asked = answering(on, null)
  await redChat($, on)
  expect((await send($)).drop).toBe(GUARD_CLOSED)
  const r = await send($)
  expect(r.drop).toBe(undefined)
  expect(r.text).toBe('carry on')
  expect(asked.length).toBe(1)
})

test('guard: never asks a warm chat, a slash command or a prompt nobody typed', async ($, on) => {
  const w = engine(on)
  const asked = answering(on, "Don't send")
  on('prompt.submit', (_, e) => ({ text: (e as { text: string }).text }) as never)
  await start($)
  await w.reply($, { read: 290_000, write: 0 })
  await w.clock.advance(30 * MIN)
  expect((await send($)).drop).toBe(undefined)
  await w.clock.advance(60 * MIN)
  expect((await send($, 'x', 'sdk')).drop).toBe(undefined)
  expect((await $.prompt.submit({ text: '/cmaxx', command: 'cmaxx', wait: false, origin: { kind: 'composer' } } as never) as { drop?: string }).drop).toBe(undefined)
  expect(asked.length).toBe(0)
})

// --- keepwarm (0.8.0) ------------------------------------------------------------------------
// The fork beneath the plugin: each ping reads the chat's cache unless told otherwise.
type ForkReply = { read?: number; write?: number; busy?: number } | 'nothing'
function warmEngine(on: On, opts: { judgment?: string | null; forks?: ForkReply[]; store?: Record<string, unknown>; answer?: string | null } = {}) {
  const a = autoEngine(on, { judgment: opts.judgment, store: opts.store })
  const forks: { prompt?: string }[] = []
  on('model.fork', (_, e) => {
    forks.push(e as never)
    const f = opts.forks?.[forks.length - 1] ?? {}
    if (f === 'nothing') return { value: { isAnswered: false, reason: 'nothing-to-fork' } } as never
    if (f.busy) return { value: { isAnswered: false, reason: 'api-error', status: f.busy } } as never
    return { value: { isAnswered: true, text: 'warm', usage: { input_tokens: 20, output_tokens: 5, cache_read_input_tokens: f.read ?? 300_000, cache_creation_input_tokens: f.write ?? 500 } } } as never
  })
  const asked = answering(on, opts.answer === undefined ? '8h' : opts.answer)
  return { ...a, forks, asked }
}
const warmCmd = async ($: Dollar, args = '') => String((await $.command.run({ command: 'cmaxx-warm', args } as never)).text)

test('keepwarm: /cmaxx-warm pings 10 minutes before expiry, Haiku judges first, the hour restarts', async ($, on) => {
  const k = warmEngine(on)
  await start($)
  await k.reply($, { read: 300_000, write: 0 })
  expect(await warmCmd($)).toBe('cache-maxxing: keepwarm on for 8h 00m. A ping 10 min before the cache expires keeps it warm, each ≈ $0.06. It stops early when the work looks finished or your usage limit reaches 93%.')
  await k.clock.advance(49 * MIN)
  expect(k.forks.length).toBe(0)
  expect(k.calls.judgments.length).toBe(0)
  await k.clock.advance(MIN + 2_000)
  expect(k.calls.judgments.length).toBe(1)
  expect(k.forks.length).toBe(1)
  expect(k.forks[0]!.prompt).toBe('Reply with the single word: warm')
  expect(k.steps.n).toBe(1) // a fork, never a main-model request
  await expectBar($, '🟢 60 min left · next message ≈ $0.06 · 300K / 1M · 🔄 Try /cmaxx-handoff or a new chat · 🔥 keepwarm 7h 09m left · 1 ping $0.06')
  expect(await stats($)).toContain('| Keepwarm pings | 1 ($0.06) | 1 ($0.06) |')
})

test('keepwarm: holds the cache for hours, judging once per reply; auto-compact stays out of its way', async ($, on) => {
  const k = warmEngine(on)
  await start($)
  await k.reply($, { read: 300_000, write: 0 })
  await warmCmd($)
  for (let i = 0; i < 18; i++) await k.clock.advance(10 * MIN)
  expect(k.forks.length).toBe(3) // minutes 50, 100, 150
  expect(k.calls.judgments.length).toBe(1)
  expect(k.calls.compacts.length).toBe(0)
  expect((await bars($))[0]).toMatch(/^🟢 [23][0-9] min left .* · 🔥 keepwarm 5h 00m left · 3 pings \$0\.19$/)
})

test('keepwarm: stops when Haiku judges the work finished, before any ping', async ($, on) => {
  const k = warmEngine(on, { judgment: 'FINISHED' })
  await start($)
  await k.reply($, { read: 300_000, write: 0 })
  await warmCmd($)
  await k.clock.advance(52 * MIN)
  expect(k.forks.length).toBe(0)
  expect(k.toasts.some(t => t.includes('keepwarm stopped, the work looks finished (no pings)'))).toBe(true)
  expect(k.calls.compacts.length).toBe(0)
  expect((await bars($))[0]!.includes('🔥')).toBe(false)
})

test('keepwarm: stops at the usage limit, and auto-compact then compacts the unfinished chat', async ($, on) => {
  const k = warmEngine(on)
  on('session.measure', (_, e) => ({ changed: e.changed }))
  await start($)
  await k.reply($, { read: 300_000, write: 0 })
  await warmCmd($)
  await k.clock.advance(51 * MIN)
  expect(k.forks.length).toBe(1)
  await $.session.measure({ context: { window: 1_000_000 }, rateLimits: [{ kind: 'seven_day', percentUsed: 95 }], changed: ['rateLimits'] } as never)
  await k.clock.advance(2_000)
  expect(k.toasts.some(t => t.includes('keepwarm stopped, your weekly usage limit is at 95% (1 ping, $0.06)'))).toBe(true)
  expect(k.calls.compacts.length).toBe(1)
  await k.reply($, { read: 30_000, write: 1_000 }) // the compacted chat's next reply
  expect(await warmCmd($)).toBe('cache-maxxing: keepwarm not started, your weekly usage limit is at 95%.')
})

test('keepwarm: a window ends on time; a ping that finds the cache gone stops it', async ($, on) => {
  const k = warmEngine(on, { forks: [{}, { read: 0, write: 300_000 }] })
  await start($)
  await k.reply($, { read: 300_000, write: 0 })
  expect(await warmCmd($, '90m')).toMatch(/^cache-maxxing: keepwarm on for 1h 30m\./)
  for (let i = 0; i < 10; i++) await k.clock.advance(10 * MIN + 6_000)
  expect(k.forks.length).toBe(1) // minute 101 is past the 90-minute window
  expect(k.toasts.some(t => t.includes('keepwarm stopped, its 1.5h window ended (1 ping'))).toBe(true)
  await warmCmd($, '2h')
  await k.clock.advance(50 * MIN)
  expect(k.forks.length).toBe(2)
  expect(k.toasts.some(t => t.includes('keepwarm stopped, the ping found the cache gone (read 0, wrote 300K)'))).toBe(true)
})

test('keepwarm: a busy API is retried a minute later; nothing to fork stops it with a reason', async ($, on) => {
  const k = warmEngine(on, { forks: [{ busy: 529 }, {}, 'nothing'] })
  await start($)
  await k.reply($, { read: 300_000, write: 0 })
  await warmCmd($)
  await k.clock.advance(50 * MIN + 2_000)
  expect(k.forks.length).toBe(1)
  await k.clock.advance(MIN)
  expect(k.forks.length).toBe(2)
  expect((await bars($))[0]).toContain('🔥 keepwarm')
  await k.clock.advance(50 * MIN)
  expect(k.forks.length).toBe(3)
  expect(k.toasts.some(t => t.includes('keepwarm stopped, there was nothing to fork yet'))).toBe(true)
})

test('keepwarm: the bar button asks for how long (8h first), then turns into Stop', async ($, on) => {
  const k = warmEngine(on, { answer: '4h' })
  await start($)
  const before = await $.ui.mount({ ...BAR, surface: 'desktop' })
  expect(await before.find({ type: 'Button', key: 'warm' })).toBe(undefined) // no reply, no cache yet
  await before.unmount()
  await k.reply($, { read: 300_000, write: 0 })
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...BAR, surface })
    expect((await ui.find({ type: 'Button', key: 'warm' }))?.text).toBe('🔥 Keepwarm')
    await ui.unmount()
  }
  let ui = await $.ui.mount({ ...BAR, surface: 'desktop' })
  await ui.press({ key: 'warm' })
  await ui.unmount()
  expect(k.asked[0]!.options).toEqual(['8h', '2h', '4h', '12h'])
  expect(k.asked[0]!.question).toContain('each ≈ $0.06 at list prices')
  await expectBar($, '🟢 60 min left · next message ≈ $0.06 · 300K / 1M · 🔄 Try /cmaxx-handoff or a new chat · 🔥 keepwarm 4h 00m left')
  ui = await $.ui.mount({ ...BAR, surface: 'terminal' })
  expect((await ui.find({ type: 'Button', key: 'warm' }))?.text).toBe('⏹ Stop keepwarm')
  await ui.press({ key: 'warm' })
  await ui.unmount()
  expect(k.toasts.some(t => t.includes('keepwarm stopped, you stopped it (no pings)'))).toBe(true)
  expect(k.asked.length).toBe(1)
})

test('keepwarm: a closed dialog starts nothing; no button on an expired chat or the 5-minute cache', async ($, on) => {
  const k = warmEngine(on, { answer: null })
  await start($)
  await k.reply($, { read: 299_000, write: 1_000, ttl: 5 })
  expect(await warmCmd($)).toBe('cache-maxxing: keepwarm needs the 1-hour cache; this chat writes the 5-minute one (Memory time in the settings).')
  let ui = await $.ui.mount({ ...BAR, surface: 'desktop' })
  expect(await ui.find({ type: 'Button', key: 'warm' })).toBe(undefined)
  await ui.unmount()
  await k.reply($, { read: 299_000, write: 1_000, ttl: 60 })
  ui = await $.ui.mount({ ...BAR, surface: 'desktop' })
  await ui.press({ key: 'warm' })
  await ui.unmount()
  expect((await bars($))[0]!.includes('🔥')).toBe(false)
  await k.clock.advance(70 * MIN)
  expect(await warmCmd($)).toBe('cache-maxxing: the cache is already gone, so there is nothing to keep warm. Send a message, then start keepwarm.')
  expect(await warmCmd($, 'off')).toBe('cache-maxxing: keepwarm is not on.')
  expect(await warmCmd($, '5m')).toBe('cache-maxxing: /cmaxx-warm takes a window from 30m to 48h, or off.')
})

test('keepwarm: /clear ends the window with its chat', async ($, on) => {
  const k = warmEngine(on)
  await start($)
  await k.reply($, { read: 300_000, write: 0 })
  await warmCmd($)
  await $.session.end({ sessionId: 'chat-1', reason: 'clear' } as never)
  await k.clock.advance(55 * MIN)
  expect(k.forks.length).toBe(0)
})

// --- session title badges and Amphetamine (0.9.0) -------------------------------------------
// The transcript on disk (its title rows), Claude Code's /rename, and the shell beneath Amphetamine.
const TITLED_TRANSCRIPT = '/Users/x/.claude/projects/p/chat-1.jsonl'
function titleEngine(on: On, opts: { title?: string | null; renameRefusals?: number } = {}) {
  const k = warmEngine(on)
  let file = ['{"type":"user","message":"make the tests pass"}', ...(opts.title === null ? [] : [JSON.stringify({ type: 'custom-title', customTitle: opts.title ?? 'Fix the parser', sessionId: 'chat-1' })])].join('\n') + '\n'
  const renames: string[] = []
  const shell: string[][] = []
  on('fs.stat', (_, e) => {
    if ((e as { path: string }).path !== TITLED_TRANSCRIPT) throw new Error('no such file')
    return { value: { size: file.length, isFile: true, isDirectory: false } } as never
  })
  on('fs.read', (_, e) => {
    const { path, offset = 0, length } = e as { path: string; offset?: number; length?: number }
    if (path !== TITLED_TRANSCRIPT) throw new Error('unexpected read')
    return { value: file.slice(offset, length === undefined ? undefined : offset + length) } as never
  })
  on('command.run', { command: 'rename' }, (_, e) => {
    if (renames.length < (opts.renameRefusals ?? 0) && renames.push('(refused)')) throw new Error('busy')
    const title = (e as { args: string }).args
    renames.push(title)
    file += JSON.stringify({ type: 'custom-title', customTitle: title, sessionId: 'chat-1' }) + '\n'
    return { text: `Session renamed to: ${title}` }
  })
  on('turn.start', (_, e) => ({ turnId: (e as { turnId: string }).turnId }))
  on('turn.complete', (_, e) => ({ text: (e as { answer: string }).answer }))
  on('process.run', (_, e) => {
    const argv = (e as { argv: string[] }).argv
    shell.push(argv)
    return { value: { exitCode: 0, stdout: argv[0] === '/bin/sh' ? '4242\n' : '', stderr: '' } } as never
  })
  return {
    ...k,
    renames: () => renames.filter(r => r !== '(refused)'),
    shell,
    setTitle(title: string) { file += JSON.stringify({ type: 'custom-title', customTitle: title, sessionId: 'chat-1' }) + '\n' },
    append(row: object) { file += JSON.stringify(row) + '\n' },
  }
}
async function startWithTranscript($: Dollar) {
  await start($)
  await $.classic.SessionStart({ source: 'startup', session_id: 'chat-1', transcript_path: TITLED_TRANSCRIPT } as never)
}

test('title badges: 🟢 after a reply, 🟡 before expiry, nothing once expired; renamed only when they change', async ($, on) => {
  const t = titleEngine(on)
  await startWithTranscript($)
  await t.clock.advance(5_000)
  expect(t.renames()).toEqual([]) // no reply yet: no badge
  await t.reply($, { read: 100_000, write: 0 })
  await t.clock.advance(2_000)
  expect(t.renames()).toEqual(['🟢 Fix the parser'])
  await t.clock.advance(44 * MIN) // still green: no second rename
  expect(t.renames()).toEqual(['🟢 Fix the parser'])
  await t.clock.advance(2 * MIN)
  expect(t.renames()).toEqual(['🟢 Fix the parser', '🟡 Fix the parser'])
  await t.clock.advance(15 * MIN)
  expect(t.renames()).toEqual(['🟢 Fix the parser', '🟡 Fix the parser', 'Fix the parser'])
})

test('title badges: no /rename while the app\'s question card waits for its answer; renamed once it is answered', async ($, on) => {
  const t = titleEngine(on)
  await startWithTranscript($)
  // the reply ends on a question with buttons: a /rename now would close the card
  t.append({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'w1', name: 'mcp__ccd_turn__wrap_up', input: { recap: 'Three mock-ups.', ask: 'Which one?', actions: [{ label: 'A' }] } }] } })
  t.append({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'w1', content: 'shown' }] } })
  await t.reply($, { read: 100_000, write: 0 })
  await t.clock.advance(40_000)
  expect(t.renames()).toEqual([])
  t.append({ type: 'user', message: { role: 'user', content: 'A' } }) // the button pressed
  await t.clock.advance(16_000)
  expect(t.renames()).toEqual(['🟢 Fix the parser'])
})

test('title badges: no /rename while a turn runs (it would be queued and land on the question card shown at its end)', async ($, on) => {
  const t = titleEngine(on)
  await startWithTranscript($)
  // a /rename sent mid-turn waits for the turn to end and then runs, after any question it ended on
  await $.turn.start({ text: 'can the invoice be made after the fact?', turnId: 't1' })
  await t.reply($, { read: 100_000, write: 0 })
  await t.clock.advance(40_000)
  expect(t.renames()).toEqual([])
  // a subagent's turn ending is not the chat's turn ending
  await $.turn.start({ text: 'look around', turnId: 'a1', agentId: 'sub-1' })
  await $.turn.complete({ answer: 'found it', durationMs: 1, isAborted: false, turnId: 'a1', agentId: 'sub-1', reason: 'answer' })
  await t.clock.advance(16_000)
  expect(t.renames()).toEqual([])
  t.append({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'w1', name: 'mcp__ccd_turn__wrap_up', input: { recap: 'Read it.', ask: 'What about the spent part?', actions: [{ label: 'Only the rest' }] } }] } })
  t.append({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'w1', content: 'shown' }] } })
  await $.turn.complete({ answer: 'Yes, but…', durationMs: 90_000, isAborted: false, turnId: 't1', reason: 'answer' })
  await t.clock.advance(40_000)
  expect(t.renames()).toEqual([]) // the turn ended on a question: still held
  t.append({ type: 'user', message: { role: 'user', content: 'Only the rest' } })
  await t.clock.advance(16_000)
  expect(t.renames()).toEqual(['🟢 Fix the parser'])
})

test('title badges: renamed within seconds of a turn that ends without a question', async ($, on) => {
  const t = titleEngine(on)
  await startWithTranscript($)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await t.reply($, { read: 100_000, write: 0 })
  await t.clock.advance(20_000)
  expect(t.renames()).toEqual([])
  await $.turn.complete({ answer: 'Done.', durationMs: 20_000, isAborted: false, turnId: 't1', reason: 'answer' })
  await t.clock.advance(2_000)
  expect(t.renames()).toEqual(['🟢 Fix the parser'])
})

test('title badges: keepwarm puts 🔥 in front, and taking it off leaves the cache badge', async ($, on) => {
  const t = titleEngine(on)
  await startWithTranscript($)
  await t.reply($, { read: 300_000, write: 0 })
  await t.clock.advance(2_000)
  await warmCmd($)
  await t.clock.advance(2_000)
  expect(t.renames().at(-1)).toBe('🔥🟢 Fix the parser')
  await warmCmd($, 'off')
  await t.clock.advance(2_000)
  expect(t.renames().at(-1)).toBe('🟢 Fix the parser')
})

test('title badges: a rename of the user\'s own is kept; no title yet or a refused /rename is tried again later', async ($, on) => {
  const t = titleEngine(on, { title: null, renameRefusals: 1 })
  await startWithTranscript($)
  await t.reply($, { read: 100_000, write: 0 })
  await t.clock.advance(2_000)
  expect(t.renames()).toEqual([]) // a fresh chat has no title yet
  t.setTitle('Parser work')
  await t.clock.advance(16_000) // the title appears; the first /rename is refused
  expect(t.renames()).toEqual([])
  await t.clock.advance(16_000)
  expect(t.renames()).toEqual(['🟢 Parser work'])
  t.setTitle('🟢 Parser, round two') // the user renamed it, badge and all
  await t.clock.advance(46 * MIN)
  expect(t.renames().at(-1)).toBe('🟡 Parser, round two')
})

test('title badges: closing the chat takes them off; /clear does not rename the chat that follows', async ($, on) => {
  const t = titleEngine(on)
  await startWithTranscript($)
  await t.reply($, { read: 100_000, write: 0 })
  await t.clock.advance(2_000)
  await $.session.end({ sessionId: 'chat-1', reason: 'clear' } as never)
  expect(t.renames()).toEqual(['🟢 Fix the parser'])
  await start($)
  await $.classic.SessionStart({ source: 'resume', session_id: 'chat-1', transcript_path: TITLED_TRANSCRIPT } as never)
  await t.reply($, { read: 100_000, write: 0 })
  await t.clock.advance(2_000)
  await $.session.end({ sessionId: 'chat-1', reason: 'prompt_input_exit' } as never)
  expect(t.renames().at(-1)).toBe('Fix the parser')
})

test('title badges off: the title is never touched', { options: { titleBadges: 'off' } }, async ($, on) => {
  const t = titleEngine(on)
  await startWithTranscript($)
  await t.reply($, { read: 100_000, write: 0 })
  await t.clock.advance(70 * MIN)
  expect(t.renames()).toEqual([])
})

test('Amphetamine: off by default, keepwarm runs no shell at all', async ($, on) => {
  const t = titleEngine(on)
  await startWithTranscript($)
  await t.reply($, { read: 300_000, write: 0 })
  await warmCmd($)
  await warmCmd($, 'off')
  expect(t.shell).toEqual([])
})

test('Amphetamine on: keepwarm holds the Mac awake for its window and lets go when it stops', { options: { keepAwake: 'on' } }, async ($, on) => {
  const t = titleEngine(on)
  await startWithTranscript($)
  await t.reply($, { read: 300_000, write: 0 })
  await warmCmd($)
  const script = (argv: string[]) => argv.slice(2)
  expect(t.shell.filter(a => a[0] === '/bin/bash').map(script)).toEqual([['set', 'chat-1.keepwarm', 'busy', '4242']])
  expect(t.shell.find(a => a[0] === '/bin/bash')![1]).toMatch(/\/scripts\/amphetamine-sync\.sh$/)
  await warmCmd($) // a restarted window holds nothing twice
  await warmCmd($, 'off')
  expect(t.shell.filter(a => a[0] === '/bin/bash').map(script)).toEqual([['set', 'chat-1.keepwarm', 'busy', '4242'], ['drop', 'chat-1.keepwarm']])
})

test('Amphetamine on: the chat ending lets go too', { options: { keepAwake: 'on' } }, async ($, on) => {
  const t = titleEngine(on)
  await startWithTranscript($)
  await t.reply($, { read: 300_000, write: 0 })
  await warmCmd($)
  await $.session.end({ sessionId: 'chat-1', reason: 'clear' } as never)
  expect(t.shell.filter(a => a[0] === '/bin/bash').map(a => a[2])).toEqual(['set', 'drop'])
})
