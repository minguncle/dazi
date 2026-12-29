// node --test scripts/panel-bridge.test.mjs
// Runs src/panel-bridge.js against a made-up page: no network, no real panel, made-up messages.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const source = fs.readFileSync(new URL('../src/panel-bridge.js', import.meta.url), 'utf8')
const panelHost = 'panel.example.test'
const loginHost = 'login.example.test'
const ID = n => `0b9d2c1e-5a4f-4c3b-9e2d-1f0a8b7c6d${String(n).padStart(2, '0')}`
const BASE = '/api/kb-projects/panel/skill-api'

function boot({ fetch, updatesEnabled = true, origin = 'https://' + panelHost, host = panelHost, protocol = 'https:', answers = {}, invokeFails = false, invokeResults = {}, framed = false, path = '/app', status, theme = {}, nodes = {}, readyState, session = new Map(), now } = {}) {
  theme = { attr: 'light', ...theme }
  const calls = [], themed = [], readied = [], timers = [], intervals = [], asked = [], rows = [], replaced = []
  const location = { protocol, hostname: host, origin: `${protocol}//${host}`, href: `${protocol}//${host}${path}`, pathname: path, replace: to => replaced.push(to) }
  const performance = { getEntriesByType: kind => (kind === 'navigation' && status !== undefined ? [{ responseStatus: status }] : []) }
  const pageFetch = async (input, init) => {
    asked.push({ input: String(input?.url || input), init })
    const path = new URL(String(input?.url || input), location.href).pathname + new URL(String(input?.url || input), location.href).search
    const hit = answers[`${String(init?.method || 'GET').toUpperCase()} ${path}`]
    const body = hit?.body ?? {}
    const response = { ok: hit ? hit.ok !== false : false, status: hit ? 200 : 404, json: async () => body, clone() { return response } }
    return response
  }
  const window = {
    location,
    fetch: fetch ? (input, init) => input === "/api/auth/methods" ? pageFetch(input, init) : fetch(input, init) : pageFetch,
    // Copied out of the page's own realm, so the values compare as plain data.
    // (Theme reports, and the word that the page is there, are kept apart from the other calls to the shell.)
    __TAURI_INTERNALS__: { invoke: (cmd, args) => { (cmd === 'panel_report_theme' ? themed : cmd === 'panel_ready' ? readied : calls).push({ cmd, args: args === undefined ? undefined : JSON.parse(JSON.stringify(args)) }); return invokeFails ? Promise.reject(new Error('refused')) : Promise.resolve(invokeResults[cmd]) } },
  }
  const opened = []
  window.open = function () { opened.push([...arguments]); return { closed: false } }
  // What the script says to the page itself (its own events on the window), in order.
  const dispatched = []
  window.dispatchEvent = event => { dispatched.push(event); return true }
  window.window = window
  window.top = framed ? {} : window
  // A page with a theme: <html data-theme>, the stored mode, the page's own switch (if it has one), the system's.
  const listeners = {}, listenedWith = {}, stored = new Map(Object.entries(theme.stored ? { 'zhiyuan.panel.themeMode': theme.stored } : {}))
  // An <html> element: a write to its data-theme is seen only by whoever is watching that very element.
  const makeRoot = shown => { const own = { 'data-theme': shown }, watchers = new Set(); return { attrs: own, watchers, getAttribute: name => own[name] ?? null, setAttribute: (name, value) => { own[name] = String(value); for (const w of watchers) w() } } }
  const root = makeRoot(theme.attr), attrs = root.attrs
  const media = { matches: Boolean(theme.systemDark), addEventListener: (_, fn) => { media.changed = fn } }
  const ownSwitch = theme.switchId ? { clicks: 0, click() { this.clicks++; if (theme.switchBroken) return; const next = attrs['data-theme'] === 'dark' || (attrs['data-theme'] === 'auto' && media.matches) ? 'light' : 'dark'; stored.set('zhiyuan.panel.themeMode', next); root.setAttribute('data-theme', next) } } : null
  const document = {
    querySelectorAll: () => rows,
    querySelector: selector => nodes[selector] ?? null,
    documentElement: theme.late ? null : root,
    readyState,
    getElementById: id => (id === theme.switchId ? ownSwitch : nodes['#' + id] ?? null),
    // With how it was asked for (capture or not), so a test can tell which phase a listener hears the key in.
    addEventListener: (name, fn, options) => { listeners[name] = fn; listenedWith[name] = options },
  }
  let observeCalls = 0
  class MutationObserver { constructor(fn) { this.fn = fn; this.on = [] } observe(node) { observeCalls++; node.watchers.add(this.fn); this.on.push(node) } disconnect() { for (const node of this.on.splice(0)) node.watchers.delete(this.fn) } }
  const localStorage = { getItem: k => { if (theme.storageOff) throw new Error('storage is off'); return stored.has(k) ? stored.get(k) : null }, setItem: (k, v) => { stored.set(k, String(v)) } }
  // What the page keeps for as long as the view is open (it outlives going from one page to the next).
  const sessionStorage = { getItem: k => (session.has(k) ? session.get(k) : null), setItem: (k, v) => { session.set(k, String(v)) } }
  const clock = now === undefined ? Date : { now: () => typeof now === 'function' ? now() : now }
  // Several may listen for the same thing on the window: they are called in the order they asked.
  window.addEventListener = (name, fn) => { const key = `window:${name}`, earlier = listeners[key]; listeners[key] = earlier ? (...args) => { earlier(...args); fn(...args) } : fn }
  const context = vm.createContext({
    window, location, document, URL, Promise, console, performance, MutationObserver, localStorage, sessionStorage, Date: clock, JSON, Number, Boolean, String, CustomEvent, matchMedia: () => media,
    setTimeout: (fn, ms) => { timers.push({ fn, ms, live: true }); return timers.length },
    clearTimeout: id => { if (timers[id - 1]) timers[id - 1].live = false },
    setInterval: (fn, ms) => { intervals.push({ fn, ms, live: true }); return intervals.length },
    clearInterval: id => { if (intervals[id - 1]) intervals[id - 1].live = false },
  })
  context.AbortSignal = AbortSignal
  vm.runInContext(source.replace('__DAZI_BRIDGE_LABELS__', JSON.stringify({ message: '有新消息', login: '请在面板页中登录', dispatchUnavailable: '搭子客户端没接上，这件事先留在面板里。' })).replace('__UPDATES_ENABLED__', String(updatesEnabled)).replace('__CONFIGURED_ORIGIN__', JSON.stringify(origin)), context)
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)) }
  // Runs the timers that are due (the debounce), like the page would after a moment.
  const runTimers = async () => { await settle(); for (const t of timers.splice(0)) if (t.live) t.fn(); await settle() }
  // Theme reports are kept apart from the other calls to the shell.
  const themeReports = () => themed.map(c => { assert.deepEqual(Object.keys(c.args), ['theme', 'mode']); return c.args })
  const themeCalls = () => themeReports().map(args => args.theme)
  return { window, calls, readied, timers, intervals, asked, rows, settle, runTimers, pageFetch, replaced, root, attrs, stored, localStorage, media, ownSwitch, listeners, listenedWith, document, themeCalls, themeReports, makeRoot, observeCalls: () => observeCalls, opened, session, dispatched }
}

test('download completion dispatches only the four public fields', () => {
  const { window, dispatched } = boot()
  const shell = window.__zhiyuanShell
  assert.ok(Object.isFrozen(shell.downloads))
  const name = '"\\\n</script>.pdf'
  shell.downloaded({ id: 'a', name, ok: 1, canOpen: 1, path: 'private' })
  shell.downloaded({ id: 'b', name: '', ok: false })
  const events = dispatched.filter(event => event.type === 'zhiyuan-download')
  assert.deepEqual(JSON.parse(JSON.stringify(events.map(event => event.detail))), [
    { id: 'a', name, ok: true, canOpen: true },
    { id: 'b', name: '', ok: false, canOpen: false },
  ])
})

test('malformed download completions are ignored', () => {
  const { window, dispatched } = boot()
  for (const info of [null, undefined, false, 'file', [], {}, { id: 1, name: 'x' }, { id: 'a', name: null }]) {
    assert.doesNotThrow(() => window.__zhiyuanShell.downloaded(info))
  }
  assert.ok(!dispatched.some(event => event.type === 'zhiyuan-download'))
})

test('download actions pass only the id and reject with the native error message', async () => {
  const { window, calls } = boot()
  const { downloads } = window.__zhiyuanShell
  await downloads.open('first')
  await downloads.reveal('second')
  assert.deepEqual(calls, [
    { cmd: 'panel_download_open', args: { id: 'first' } },
    { cmd: 'panel_download_reveal', args: { id: 'second' } },
  ])
  const reason = '文件已经不在原来的位置了'
  window.__TAURI_INTERNALS__.invoke = () => Promise.reject(reason)
  for (const action of [downloads.open, downloads.reveal]) {
    await assert.rejects(action('missing'), error => Object.prototype.toString.call(error) === '[object Error]' && error.message === reason)
  }
})

const inboxAnswer = {
  inbox: [
    { id: ID(1), from: '张三', fromId: 'u1', body: '> 李四：上周说的\n\n周报发我一下，\n谢谢' + '啊'.repeat(60), sentAt: '2026-11-24T02:00:00Z', read: false, risk: ['付款'] },
    { id: ID(2), from: '王五', fromId: 'u2', body: '已读的', sentAt: '2026-11-24T03:00:00Z', read: true },
    { id: ID(3), from: '我', fromId: 'me', body: '自己给自己', sentAt: '2026-11-24T03:00:00Z', read: false, toSelf: true },
    { id: ID(4), from: '赵六', fromId: 'u4', body: '', sentAt: '2026-11-24T04:00:00Z', read: false, pat: { name: '我' } },
    { id: ID(5), from: '名'.repeat(60), fromId: 'u5', body: '晚一点的', sentAt: '2026-11-24T05:00:00Z', read: false },
    { id: 'not a number!', from: '坏编号', body: 'x', sentAt: '2026-11-24T06:00:00Z', read: false },
  ],
  sent: [{ id: ID(9), to: '张三', body: '我发出的', mine: true }],
  agents: { u1: { name: '小张助手' } },
}
const groupsAnswer = {
  available: true,
  groups: [
    { id: 'g-quiet', name: '没动静的群', unread: 0 },
    { id: 'g-new', name: '项目群', unread: 3, lastSnippet: '明天上线' },
    { id: 'g-muted', name: '免打扰的群', unread: 9, muted: true },
    { id: 'g-ask', name: '等我定的群', unread: 0, calls: 1, muted: true, lastSnippet: '' },
  ],
}

test('installs only on the configured top-level origin', () => {
  for (const options of [{ host: loginHost }, { path: '/auth/login' }, { host: 'old-panel.example.test' }, { host: panelHost + ':9443' },
    { host: panelHost + '.evil.test' }, { protocol: 'http:' }, { framed: true }]) {
    const page = boot(options)
    assert.equal(page.window.fetch, page.pageFetch)
    assert.equal(page.window.__zhiyuanShell, undefined)
  }
  const local = boot({ origin: 'http://localhost:3100', protocol: 'http:', host: 'localhost:3100' })
  assert.equal(local.window.__zhiyuanShell.version, 1)
})

test('a missing welcome route falls back to the same-origin root', () => {
  assert.deepEqual(boot({ path: '/client', status: 404 }).replaced, ['/'])
  assert.deepEqual(boot({ path: '/app', status: 404 }).replaced, [])
  assert.deepEqual(boot({ path: '/client', status: 200 }).replaced, [])
})

test('值守: duty.start names the agent to the shell and hands its answer back as it is', async () => {
  // Every answer the shell has, given back untouched (the very object, nothing added or dropped).
  for (const answer of [
    { ok: true },
    { ok: false, reason: 'unsupported' },
    { ok: false, reason: 'not_found' },
    { ok: false, reason: 'untrusted' },
    { ok: false, reason: 'failed', detail: '退出码 1：boom' },
    { ok: false, reason: 'dry_run' },
    { ok: false, reason: 'busy' },
    { ok: false, reason: 'wide_allow', detail: 'Bash(python:*)' },
  ]) {
    const page = boot({ invokeResults: { panel_duty_start: answer } })
    const { duty } = page.window.__zhiyuanShell
    assert.equal(await duty.start('claude'), answer, JSON.stringify(answer))
    assert.deepEqual(page.calls, [{ cmd: 'panel_duty_start', args: { agent: 'claude' } }])
  }
  // The agent's name is all that goes to the shell: no words of the page's own, whatever it passes along.
  const page = boot({ invokeResults: { panel_duty_start: { ok: false, reason: 'unsupported' } } })
  const { duty } = page.window.__zhiyuanShell
  assert.deepEqual(Object.keys(duty), ['start', 'pick', 'dispatch', 'cancel', 'confirmWide'])
  assert.ok(Object.isFrozen(duty) && Object.isFrozen(page.window.__zhiyuanShell))
  assert.deepEqual(await duty.start('codex', '开始别的事', { prompt: 'x' }), { ok: false, reason: 'unsupported' })
  await duty.start()
  await duty.start({ agent: 'claude', prompt: 'x' })
  assert.deepEqual(page.calls, [
    { cmd: 'panel_duty_start', args: { agent: 'codex' } },
    { cmd: 'panel_duty_start', args: { agent: 'undefined' } },
    { cmd: 'panel_duty_start', args: { agent: '[object Object]' } },
  ])
  // A shell that cannot be asked (or refuses the page) is a failure in the same shape, the reason cut to 200.
  const refused = boot({ invokeFails: true }).window.__zhiyuanShell.duty
  assert.deepEqual(JSON.parse(JSON.stringify(await refused.start('claude'))), { ok: false, reason: 'failed', detail: 'refused' })
  const long = boot()
  long.window.__TAURI_INTERNALS__.invoke = () => Promise.reject('字'.repeat(500))
  const failed = await long.window.__zhiyuanShell.duty.start('claude')
  assert.equal(failed.ok, false)
  assert.equal(failed.reason, 'failed')
  assert.equal(failed.detail, '字'.repeat(200))
  long.window.__TAURI_INTERNALS__.invoke = () => { throw new Error('no shell') }
  assert.equal((await long.window.__zhiyuanShell.duty.start('claude')).detail, 'no shell')
})

test('值守: after wide_allow, the person going ahead is passed on as acceptWide, and only a true counts', async () => {
  const page = boot({ invokeResults: { panel_duty_start: { ok: true } } })
  const { duty } = page.window.__zhiyuanShell
  assert.deepEqual(await duty.start('claude', { acceptWide: true }), { ok: true })
  assert.deepEqual(page.calls, [{ cmd: 'panel_duty_start', args: { agent: 'claude', acceptWide: true } }])
  // Left out, or anything but true: called the way it always was, with the agent alone. Nothing else of the
  // second argument goes along.
  page.calls.length = 0
  for (const opts of [undefined, null, {}, { acceptWide: false }, { acceptWide: 'true' }, { acceptWide: 1 }, { acceptwide: true }, true, 'acceptWide', { acceptWide: true, prompt: 'x' }]) {
    await duty.start('claude', opts)
  }
  assert.deepEqual(page.calls.map(call => call.args), [
    { agent: 'claude' }, { agent: 'claude' }, { agent: 'claude' }, { agent: 'claude' }, { agent: 'claude' },
    { agent: 'claude' }, { agent: 'claude' }, { agent: 'claude' }, { agent: 'claude' }, { agent: 'claude', acceptWide: true },
  ])
  await duty.start('claude')
  assert.deepEqual(page.calls.at(-1), { cmd: 'panel_duty_start', args: { agent: 'claude' } })
})

test('值守: the duty the page asked for goes along as dutyId when it is a string, and nothing else of it', async () => {
  const page = boot({ invokeResults: { panel_duty_start: { ok: true } } })
  const { duty } = page.window.__zhiyuanShell
  for (const opts of [{ dutyId: 'd0700000-0000-4000-8000-0000000000a5' }, { dutyId: 'd-1', acceptWide: true }, { dutyId: 7 }, { dutyId: null }, { dutyid: 'd-1' }, { dutyId: ['d-1'] }]) {
    await duty.start('claude', opts)
  }
  // The shell checks its form (letters, digits and -, at most 64): the bridge only passes a string on.
  assert.deepEqual(page.calls.map(call => call.args), [
    { agent: 'claude', dutyId: 'd0700000-0000-4000-8000-0000000000a5' }, { agent: 'claude', acceptWide: true, dutyId: 'd-1' },
    { agent: 'claude' }, { agent: 'claude' }, { agent: 'claude' }, { agent: 'claude' },
  ])
})

test('值守: a page that is not the panel gets no duty at all', () => {
  for (const options of [{ host: 'example.com' }, { host: loginHost }, { host: panelHost + '.evil.test' }, { path: '/auth/login' }, { protocol: 'http:' }, { framed: true }]) {
    assert.equal(boot(options).window.__zhiyuanShell, undefined, JSON.stringify(options))
  }
  for (const options of [{}, { origin: 'http://localhost:3100', protocol: 'http:', host: 'localhost:3100' }]) {
    assert.equal(typeof boot(options).window.__zhiyuanShell.duty.start, 'function', JSON.stringify(options))
  }
})

test('tells the shell which theme the page shows, once per change', async () => {
  const page = boot({ theme: { attr: 'dark' } })
  assert.deepEqual(page.themeCalls(), ['dark'])
  // Written again with the same value, or the page finishing to load: nothing new to say.
  page.root.setAttribute('data-theme', 'dark')
  page.listeners['window:load']()
  assert.deepEqual(page.themeCalls(), ['dark'])
  page.root.setAttribute('data-theme', 'light')
  page.root.setAttribute('data-theme', 'light')
  assert.deepEqual(page.themeCalls(), ['dark', 'light'])
  // The panel's `auto` is reported as what it comes to; the shell only ever hears light or dark.
  page.media.matches = true
  page.root.setAttribute('data-theme', 'auto')
  assert.deepEqual(page.themeCalls(), ['dark', 'light', 'dark'])
  // The system switches while the page follows it: reported; and said again even when the page stays as it is,
  // so a shell that follows the system can line up with the page.
  page.media.matches = false
  page.media.changed()
  assert.deepEqual(page.themeCalls(), ['dark', 'light', 'dark', 'light'])
  page.root.setAttribute('data-theme', 'dark')
  page.media.changed()
  assert.deepEqual(page.themeCalls(), ['dark', 'light', 'dark', 'light', 'dark', 'dark'])
  // A value the page should never have is read as following the system.
  page.root.setAttribute('data-theme', 'sepia')
  assert.equal(page.themeCalls().at(-1), 'light')
  // A shell that did not take the report is told again at the next occasion; one that took it is not.
  const refused = boot({ invokeFails: true, theme: { attr: 'dark' } })
  assert.deepEqual(refused.themeCalls(), ['dark'])
  await refused.settle()
  refused.listeners['window:load']()
  assert.deepEqual(refused.themeCalls(), ['dark', 'dark'])
  await page.settle()
  const before = page.themeCalls().length
  page.listeners['window:load']()
  page.listeners['window:storage']?.()
  assert.equal(page.themeCalls().length, before)
  // A page whose <html> is not there yet when the script starts.
  const late = boot({ theme: { attr: 'dark', late: true } })
  assert.deepEqual(late.themeCalls(), [])
  late.document.documentElement = late.root
  late.listeners.DOMContentLoaded()
  assert.deepEqual(late.themeCalls(), ['dark'])
  // The <html> the script first saw is replaced by the page's own (it happens while a page is read in): the
  // watch moves to the new one, and the old one is let go.
  const swapped = boot({ theme: { attr: 'light' } })
  const fresh = swapped.makeRoot('light')
  swapped.document.documentElement = fresh
  fresh.setAttribute('data-theme', 'dark')
  assert.deepEqual(swapped.themeCalls(), ['light'], 'nobody is watching the new one yet')
  swapped.listeners.DOMContentLoaded()
  assert.deepEqual(swapped.themeCalls(), ['light', 'dark'])
  fresh.setAttribute('data-theme', 'light')
  assert.deepEqual(swapped.themeCalls(), ['light', 'dark', 'light'])
  swapped.root.setAttribute('data-theme', 'dark')
  assert.deepEqual(swapped.themeCalls(), ['light', 'dark', 'light'])
  assert.deepEqual([fresh.watchers.size, swapped.root.watchers.size, swapped.observeCalls()], [1, 0, 2])
  swapped.listeners['window:load']()
  swapped.listeners['window:storage']?.()
  assert.deepEqual([fresh.watchers.size, swapped.observeCalls()], [1, 2], 'watched once, however often it is looked at')
  // Not on other hosts.
  assert.deepEqual(boot({ host: loginHost, theme: { attr: 'dark' } }).themeCalls(), [])
})

test('reports the stored mode, falling back to the page attribute and then the shown theme', () => {
  for (const stored of ['auto', 'light', 'dark']) {
    const page = boot({ theme: { stored, attr: 'auto', systemDark: true } })
    assert.deepEqual(page.themeReports(), [{ theme: 'dark', mode: stored }])
  }
  for (const stored of [undefined, '', 'invalid', 'system', 'Auto']) {
    for (const attr of ['auto', 'light', 'dark', 'invalid']) {
      const page = boot({ theme: { stored, attr, systemDark: true } })
      const theme = attr === 'light' ? 'light' : 'dark'
      assert.deepEqual(page.themeReports(), [{ theme, mode: attr === 'auto' ? 'auto' : theme }])
    }
  }
  assert.deepEqual(boot({ theme: { attr: 'auto', storageOff: true } }).themeReports(), [{ theme: 'light', mode: 'auto' }])
  assert.deepEqual(boot({ theme: { attr: 'dark', storageOff: true } }).themeReports(), [{ theme: 'dark', mode: 'dark' }])
})

test('reports mode changes with the same colour and the real system colour after unpinning', () => {
  const page = boot({ theme: { stored: 'dark', attr: 'dark', systemDark: true } })
  page.window.__zhiyuanShell.setTheme('auto')
  assert.deepEqual(page.themeReports(), [{ theme: 'dark', mode: 'dark' }, { theme: 'dark', mode: 'auto' }])
  page.listeners['window:load']()
  assert.equal(page.themeReports().length, 2)
  // An old installation already stored auto in the page, but its WebView still starts pinned to dark.
  const old = boot({ theme: { stored: 'auto', attr: 'auto', systemDark: true } })
  assert.deepEqual(old.themeReports(), [{ theme: 'dark', mode: 'auto' }])
  old.media.matches = false
  old.media.changed()
  assert.deepEqual(old.themeReports(), [{ theme: 'dark', mode: 'auto' }, { theme: 'light', mode: 'auto' }])
  old.stored.set('zhiyuan.panel.themeMode', 'light')
  old.listeners['window:storage']()
  assert.deepEqual(old.themeReports().at(-1), { theme: 'light', mode: 'light' })
})

test('switches the page when the theme is changed in the client', () => {
  // The home and welcome pages: through the page's own switch, which remembers the choice itself.
  const home = boot({ path: '/client', status: 200, theme: { attr: 'light', switchId: 'themeToggle' } })
  assert.equal(home.window.__zhiyuanShell.setTheme('dark'), true)
  assert.equal(home.ownSwitch.clicks, 1)
  assert.deepEqual([home.attrs['data-theme'], home.stored.get('zhiyuan.panel.themeMode')], ['dark', 'dark'])
  assert.deepEqual(home.themeCalls(), ['light', 'dark'])
  // Already there: the switch is not pressed again, nothing is reported again.
  home.window.__zhiyuanShell.setTheme('dark')
  assert.equal(home.ownSwitch.clicks, 1)
  assert.deepEqual(home.themeCalls(), ['light', 'dark'])
  // Following the system: stored as auto, shown as what the system has; the switch cannot do that and is left alone.
  home.media.matches = false
  home.window.__zhiyuanShell.setTheme('auto')
  assert.equal(home.ownSwitch.clicks, 1)
  assert.deepEqual([home.attrs['data-theme'], home.stored.get('zhiyuan.panel.themeMode')], ['light', 'auto'])
  assert.deepEqual(home.themeCalls(), ['light', 'dark', 'light'])
  // The panel: its own switch too; following the system it keeps `auto` on <html>, as the panel itself writes it.
  const panel = boot({ theme: { attr: 'auto', systemDark: true, switchId: 'theme-cycle' } })
  assert.deepEqual(panel.themeCalls(), ['dark'])
  panel.window.__zhiyuanShell.setTheme('light')
  assert.equal(panel.ownSwitch.clicks, 1)
  assert.deepEqual([panel.attrs['data-theme'], panel.stored.get('zhiyuan.panel.themeMode')], ['light', 'light'])
  panel.window.__zhiyuanShell.setTheme('auto')
  assert.deepEqual([panel.attrs['data-theme'], panel.stored.get('zhiyuan.panel.themeMode'), panel.ownSwitch.clicks], ['auto', 'auto', 1])
  assert.deepEqual(panel.themeCalls(), ['dark', 'light', 'dark'])
  // Dark asked for while the page follows a dark system: no flip, but the choice is written so that it stays.
  panel.window.__zhiyuanShell.setTheme('dark')
  assert.deepEqual([panel.attrs['data-theme'], panel.stored.get('zhiyuan.panel.themeMode'), panel.ownSwitch.clicks], ['dark', 'dark', 1])
  // A page without a switch, or one whose switch does nothing: written directly.
  for (const theme of [{ attr: 'light' }, { attr: 'light', switchId: 'themeToggle', switchBroken: true }]) {
    const page = boot({ theme })
    page.window.__zhiyuanShell.setTheme('dark')
    assert.deepEqual([page.attrs['data-theme'], page.stored.get('zhiyuan.panel.themeMode')], ['dark', 'dark'])
    assert.deepEqual(page.themeCalls(), ['light', 'dark'])
  }
  // Only the three modes.
  const page = boot({ theme: { attr: 'light' } })
  for (const bad of ['', 'system', 'Dark', 'blue', undefined, null]) assert.equal(page.window.__zhiyuanShell.setTheme(bad), false)
  assert.deepEqual([page.attrs['data-theme'], page.stored.size, page.themeCalls()], ['light', 0, ['light']])
})

test('reports unread messages from the panel\'s own requests, and only the agreed fields', async () => {
  const page = boot({ answers: { [`GET ${BASE}/api/messages`]: { body: inboxAnswer }, [`GET ${BASE}/api/groups?all=1`]: { body: groupsAnswer } } })
  const init = { headers: { Authorization: 'Bearer SECRET-TOKEN' }, cache: 'no-store' }
  const answer = await page.window.fetch(`${BASE}/api/messages`, init)
  // The panel gets its own answer back untouched, and its request went out exactly as it made it.
  assert.deepEqual(await answer.json(), inboxAnswer)
  assert.equal(page.asked[0].init, init)
  await page.window.fetch(`${BASE}/api/groups?all=1`, init)
  await page.runTimers()
  assert.equal(page.calls.length, 1, 'the two lists arriving together make one report')
  const { cmd, args } = page.calls[0]
  assert.equal(cmd, 'panel_report_inbox')
  assert.deepEqual(Object.keys(args).sort(), ['count', 'items'])
  assert.equal(args.count, 4)
  assert.deepEqual(args.items.map(i => i.id), [ID(5), ID(1), 'group:g-new:3:0:0:0', 'group:g-ask:0:1:0:0'])
  for (const item of args.items) assert.deepEqual(Object.keys(item).sort(), ['at', 'confirm', 'from', 'hold', 'id', 'kind', 'preview'])
  assert.deepEqual(args.items.map(i => i.at), [Date.parse('2026-11-24T05:00:00Z'), Date.parse('2026-11-24T02:00:00Z'), 0, 0])
  const first = args.items[1]
  assert.equal(first.from, '张三')
  assert.equal(first.confirm, true)
  assert.equal(Array.from(first.preview).length, 40)
  assert.ok(first.preview.startsWith('周报发我一下， 谢谢啊'), first.preview)
  assert.equal(Array.from(args.items[0].from).length, 40)
  assert.equal(args.items[0].confirm, false)
  assert.deepEqual(args.items.map(i => i.kind), ['direct', 'direct', 'group', 'group'])
  assert.deepEqual(args.items[2], { id: 'group:g-new:3:0:0:0', from: '项目群', preview: '明天上线', confirm: false, kind: 'group', at: 0, hold: false })
  // 等你定：没开值守、没在看这个群，悬浮条常驻到处理完（第 32 条）。私聊不在这三类里。
  assert.deepEqual(args.items[3], { id: 'group:g-ask:0:1:0:0', from: '等我定的群', preview: '有新消息', confirm: true, kind: 'group', at: 0, hold: true })
  assert.deepEqual(args.items.slice(0, 2).map(i => i.hold), [false, false])
  assert.ok(!JSON.stringify(page.calls).includes('SECRET'), 'nothing of the sign-in state leaves the page')
  // It asked the server nothing of its own, and marked nothing as read.
  assert.deepEqual(page.asked.filter(a => a.input !== '/api/auth/methods').map(a => a.input), [`${BASE}/api/messages`, `${BASE}/api/groups?all=1`])
  // No idle interval polling: nothing is re-sent on a timer while no new server responses arrive.
  assert.deepEqual(page.intervals.map(i => i.ms), [])
})

test('says which kind each entry is, newest first whatever it is', async () => {
  const page = boot({ answers: {
    [`GET ${BASE}/api/messages`]: { body: { inbox: [
      { id: ID(1), from: '张三', body: '早的私聊', sentAt: '2026-11-24T01:00:00Z', read: false },
      { id: ID(2), from: '李四', body: '晚的私聊', sentAt: '2026-11-24T05:00:00Z', read: false, risk: ['付款'] },
    ] } },
    [`GET ${BASE}/api/groups?all=1`]: { body: { available: true, groups: [
      { id: 'g-at', name: '点名的群', unread: 2, mentions: 1, lastAt: '2026-11-24T03:00:00Z' },
      { id: 'g-task', name: '派活的群', unread: 0, openForMe: 1, muted: true, lastAt: Date.parse('2026-11-24T02:00:00Z') },
      { id: 'g-plain', name: '普通的群', unread: 1, lastAt: '2026-11-24T06:00:00Z' },
      { id: 'g-ask', name: '等我定的群', unread: 1, calls: 1, mentions: 1, lastAt: '2026-11-24T04:00:00Z' },
    ] } },
  } })
  await page.window.fetch(`${BASE}/api/messages`)
  await page.window.fetch(`${BASE}/api/groups?all=1`)
  await page.runTimers()
  assert.deepEqual(page.calls[0].args.items.map(i => [i.from, i.kind, i.confirm]), [
    ['普通的群', 'group', false],
    ['李四', 'direct', true],
    ['等我定的群', 'mention', true],
    ['点名的群', 'mention', false],
    ['派活的群', 'mention', false],
    ['张三', 'direct', false],
  ])
})

test('leaves every other request alone and survives a refused report', async () => {
  const page = boot({ invokeFails: true, answers: {
    [`GET ${BASE}/api/messages`]: { body: { inbox: [] } },
    [`GET ${BASE}/api/messages?box=sent`]: { body: inboxAnswer },
    [`POST ${BASE}/api/messages`]: { body: inboxAnswer },
    [`GET ${BASE}/api/messages/${ID(1)}/files`]: { body: inboxAnswer },
    [`GET ${BASE}/api/me`]: { body: inboxAnswer },
    // Another site answering at a look-alike path.
    ['GET /api/messages']: { body: inboxAnswer },
  } })
  await page.window.fetch(`${BASE}/api/messages?box=sent`)
  await page.window.fetch(`${BASE}/api/messages`, { method: 'POST', body: '{}' })
  await page.window.fetch(`${BASE}/api/messages/${ID(1)}/files`)
  await page.window.fetch(`${BASE}/api/me`)
  await page.window.fetch('https://elsewhere.example/api/messages')
  await page.window.fetch(`${BASE}/api/groups?all=1`) // answered 404 here: not taken in
  await page.runTimers()
  assert.equal(page.calls.length, 0)
  // An empty inbox is a report too (it is the baseline), and a refused report schedules a retry without breaking the page.
  await page.window.fetch(`${BASE}/api/messages`)
  await page.runTimers()
  assert.deepEqual(page.calls.map(c => c.args), [{ count: 0, items: [] }])
  // Because invoke failed, a single 30s retry timer is scheduled and re-attempts once.
  await page.runTimers()
  assert.equal(page.calls.length, 2)
})

test('locate presses the row of the conversation that message is in', async () => {
  const page = boot({ answers: { [`GET ${BASE}/api/messages`]: { body: inboxAnswer } } })
  await page.window.fetch(`${BASE}/api/messages`)
  await page.runTimers()
  const clicked = []
  const row = name => ({ querySelector: () => ({ textContent: ` ${name} ` }), click: () => clicked.push(name) })
  page.rows.push(row('王五'), row('小张助手'), row('张三'))
  assert.equal(page.window.__zhiyuanShell.locate(ID(1)), true)
  assert.deepEqual(clicked, ['小张助手'])
  assert.equal(page.window.__zhiyuanShell.locate(ID(2)), false, 'a read message is not something to go to')
  assert.equal(page.window.__zhiyuanShell.locate('nope'), false)
  assert.deepEqual(clicked, ['小张助手'])
})

test('browser callback is offered only when the instance supports it', async () => {
  for (const manifest of [null, { version: 2, methods: ['browser'] }, {}, { version: 1, methods: [] }]) {
    const page = boot({ answers: manifest ? { 'GET /api/auth/methods': { body: manifest } } : {} })
    assert.deepEqual(Array.from(await page.window.__zhiyuanShell.authMethods()), ['panel'])
    await assert.rejects(page.window.__zhiyuanShell.signInWithBrowser('/auth/login'))
    assert.equal(page.calls.length, 0)
  }
  const page = boot({ answers: { 'GET /api/auth/methods': { body: { version: 1, methods: ['browser'] } } } })
  await page.window.__zhiyuanShell.signInWithBrowser('https://' + panelHost + '/auth/login')
  assert.equal(page.calls.at(-1).cmd, 'panel_sign_in_with_browser')
})

test('asked by the floating bar, presses the panel\'s own 转给 AI for that message', async () => {
  const id = ID(1)
  const pressed = []
  const item = agent => ({ click: () => pressed.push('pick ' + agent) })
  const menu = { hidden: true, offered: ['claude', 'codex'], querySelector(selector) { const named = /^\[data-agent="(\w+)"\]$/.exec(selector)?.[1]; const agent = named ? (this.offered.includes(named) ? named : null) : this.offered[0]; return agent ? item(agent) : null } }
  const nodes = { '#agent-pick-menu': menu }
  const page = boot({ nodes })
  const every150 = () => page.intervals.filter(i => i.ms === 150 && i.live)
  // Only a message number and one of the three agents.
  for (const [badId, badAgent] of [['group:g-1:3:0:1:0', 'claude'], [id + 'x', 'claude'], [id, 'other'], [id, ''], ['', 'claude']]) assert.equal(page.window.__zhiyuanShell.handoff(badId, badAgent), false)
  assert.equal(every150().length, 0)
  // The conversation is not drawn yet: it keeps looking; then the button is there, and it is pressed once.
  assert.equal(page.window.__zhiyuanShell.handoff(id, 'codex'), true)
  every150()[0].fn(); every150()[0].fn()
  assert.deepEqual(pressed, [])
  nodes[`[data-act-key="dm:${id}"] .agent-trigger`] = { click: () => { pressed.push('转给 AI'); menu.hidden = false } }
  every150()[0].fn()
  assert.deepEqual(pressed, ['转给 AI'])
  assert.equal(every150().length, 0, 'it stops looking')
  // The panel asks which agent: the one of the client's setting.
  await page.runTimers()
  assert.deepEqual(pressed, ['转给 AI', 'pick codex'])
  // The panel does not offer that one: the first it offers (the panel's choice is what the server records).
  pressed.length = 0; menu.hidden = true; menu.offered = ['claude']
  page.window.__zhiyuanShell.handoff(id, 'antigravity'); every150()[0].fn(); await page.runTimers()
  assert.deepEqual(pressed, ['转给 AI', 'pick claude'])
  // No menu (the panel has one agent and goes straight on): nothing more to press.
  pressed.length = 0; nodes[`[data-act-key="dm:${id}"] .agent-trigger`] = { click: () => pressed.push('转给 AI') }; menu.hidden = true
  page.window.__zhiyuanShell.handoff(id, 'claude'); every150()[0].fn(); await page.runTimers()
  assert.deepEqual(pressed, ['转给 AI'])
  // The button never appears (the message is gone, the panel looks different): it gives up after a few seconds
  // without pressing anything, and the shell starts the agent on its own.
  pressed.length = 0; delete nodes[`[data-act-key="dm:${id}"] .agent-trigger`]
  page.window.__zhiyuanShell.handoff(id, 'claude')
  for (let i = 0; i < 30 && every150().length; i++) every150()[0].fn()
  assert.equal(every150().length, 0)
  assert.deepEqual(pressed, [])
  // Nothing of this goes to the shell by itself: the panel's own request does (see the next test).
  assert.deepEqual(page.calls, [])
})

test('tells the shell of a hand-over the server took, and of nothing else', async () => {
  const taken = `${BASE}/api/messages/${ID(1)}/handoff`
  const page = boot({ answers: {
    [`POST ${taken}`]: { body: { ok: true } },
    [`POST ${BASE}/api/messages/not-a-number/handoff`]: { body: {} },
    [`POST ${BASE}/api/groups/g1/messages/${ID(1)}/handoff`]: { body: {} },
    [`GET ${taken}`]: { body: {} },
    [`POST /api/messages/${ID(1)}/handoff`]: { body: {} },
  } })
  const post = agent => ({ method: 'POST', headers: { Authorization: 'Bearer SECRET-TOKEN' }, body: JSON.stringify({ agent }) })
  const answer = await page.window.fetch(taken, post('codex'))
  assert.equal(answer.ok, true)
  assert.deepEqual(await answer.json(), { ok: true })
  // Told by the time the panel has its answer: only the number and the agent.
  assert.deepEqual(page.calls, [{ cmd: 'panel_handoff', args: { messageId: ID(1), agent: 'codex' } }])
  assert.ok(!JSON.stringify(page.calls).includes('SECRET'))
  // Refused by the server, an agent the client does not start, another address, another method, another site.
  await page.window.fetch(`${BASE}/api/messages/${ID(2)}/handoff`, post('claude'))
  await page.window.fetch(taken, post('unsupported'))
  await page.window.fetch(taken, post(42))
  await page.window.fetch(taken, { method: 'POST', body: 'not json' })
  await page.window.fetch(`${BASE}/api/messages/not-a-number/handoff`, post('claude'))
  await page.window.fetch(`${BASE}/api/groups/g1/messages/${ID(1)}/handoff`, post('claude'))
  await page.window.fetch(taken, { body: JSON.stringify({ agent: 'claude' }) })
  await page.window.fetch(`https://elsewhere.example/api/messages/${ID(1)}/handoff`, post('claude'))
  await page.runTimers()
  assert.equal(page.calls.length, 1)
  // No agent named by the panel: only the number goes, and the client uses its own default.
  for (const body of ['{}', '{"agent":""}', '{"agent":null}']) {
    const bare = boot({ answers: { [`POST ${taken}`]: { body: { ok: true } } } })
    await bare.window.fetch(taken, { method: 'POST', body })
    assert.deepEqual(bare.calls, [{ cmd: 'panel_handoff', args: { messageId: ID(1) } }], body)
  }
  const structured = boot({ answers: { [`POST ${taken}`]: { body: { ok: true } } } })
  await structured.window.fetch(taken, { method: 'POST', body: JSON.stringify({ agent: 'codex', note: 'Keep {id} verbatim' }) })
  assert.deepEqual(structured.calls[0].args, { messageId: ID(1), agent: 'codex', note: 'Keep {id} verbatim' })
  // A shell that refuses does not break the panel's own hand-over.
  const refusing = boot({ invokeFails: true, answers: { [`POST ${taken}`]: { body: { ok: true } } } })
  assert.equal((await refusing.window.fetch(taken, post('claude'))).ok, true)
  assert.equal(refusing.calls.length, 1)
})

test('tells the shell when the page is there, so the start screen can give way', async () => {
  // Already read in when the script starts: said at once, once, with nothing attached.
  const there = boot({ readyState: 'interactive' })
  await there.settle()
  assert.deepEqual(there.readied, [{ cmd: 'panel_ready', args: undefined }])
  // Still being read in: said when it has been, not before (there would be nothing to look at).
  const loading = boot({ readyState: 'loading' })
  await loading.settle()
  assert.deepEqual(loading.readied, [])
  loading.listeners['window:DOMContentLoaded']()
  await loading.settle()
  assert.equal(loading.readied.length, 1)
  // The shell did not take it (too early, say): said again a few times, and then no more.
  const refused = boot({ readyState: 'complete', invokeFails: true })
  for (let i = 0; i < 12; i++) await refused.runTimers()
  assert.equal(refused.readied.length, 8)
  // A page the server answered with an error does not say it: the start screen offers to try again instead.
  for (const status of [400, 404, 500, 502, 503]) {
    const error = boot({ readyState: 'complete', status })
    await error.settle()
    assert.deepEqual(error.readied, [], String(status))
  }
  for (const status of [200, 204, 304, 0, undefined]) {
    const fine = boot({ readyState: 'complete', status })
    await fine.settle()
    assert.equal(fine.readied.length, 1, String(status))
  }
  // The welcome page answered with an error is left for the panel root: that page says it, not this one.
  const gone = boot({ path: '/client', status: 404, readyState: 'complete' })
  await gone.settle()
  assert.deepEqual([gone.replaced.length, gone.readied.length], [1, 0])
  const unmarked = boot({ path: '/client', readyState: 'loading' })
  unmarked.listeners['window:DOMContentLoaded']()
  await unmarked.settle()
  assert.deepEqual([unmarked.replaced.length, unmarked.readied.length], [0, 1])
  // Not on other hosts, where the script does nothing at all.
  const elsewhere = boot({ host: loginHost, readyState: 'complete' })
  await elsewhere.settle()
  assert.deepEqual(elsewhere.readied, [])
})

test('fades the page in when the shell asks, with the page\'s own animation call', () => {
  const page = boot()
  const played = []
  page.root.animate = (frames, options) => { played.push({ frames, options }) }
  assert.equal(page.window.__zhiyuanShell.reveal(), true)
  assert.equal(played.length, 1)
  assert.deepEqual(JSON.parse(JSON.stringify(played[0].frames)), [{ opacity: 0 }, { opacity: 1 }])
  assert.ok(played[0].options.duration > 0 && played[0].options.duration <= 400)
  // A WebView without it: the page is simply there.
  const old = boot()
  assert.equal(old.window.__zhiyuanShell.reveal(), false)
})

test('never uses a remembered unified-login session on the welcome page', async () => {
  const config = { textContent: JSON.stringify({ environment: 'production', clientId: 'example-client', from: 'pc_client_made_up' }) }
  const welcome = ({ token, button = true, session = new Map() } = {}) => {
    const pressed = [], asked = []
    const page = boot({ path: '/client', readyState: 'loading', session, nodes: { '#zyLogin': config, ...(button ? { '.client-go.js-login': { click: () => pressed.push(1) } } : {}) } })
    page.root.setAttribute('data-client', '1')
    page.window.ExampleAuth = { getSession: options => { asked.push(options); return token ? { token } : null } }
    page.listeners['window:DOMContentLoaded']()
    return { page, pressed, asked }
  }
  const kept = welcome({ token: 'old' })
  await kept.page.settle()
  assert.equal(kept.pressed.length, 0)
  assert.deepEqual(kept.asked, [])
  assert.equal(kept.page.session.has('zhiyuan.shell.wentOn'), false)
  assert.deepEqual(kept.page.readied, [{ cmd: 'panel_ready', args: undefined }])
  assert.deepEqual(kept.page.timers.filter(t => t.live).map(t => t.ms), [])
  const fresh = welcome({})
  await fresh.page.settle()
  assert.deepEqual([fresh.pressed.length, fresh.asked.length, fresh.page.readied.length], [0, 0, 1])
  const noComponent = boot({ path: '/client', readyState: 'loading', nodes: { '.client-go.js-login': { click: () => { throw new Error('must not be pressed') } } } })
  noComponent.root.setAttribute('data-client', '1')
  noComponent.listeners['window:DOMContentLoaded']()
  await noComponent.settle()
  assert.deepEqual(noComponent.readied, [{ cmd: 'panel_ready', args: undefined }])
})

test('exposes frozen sign-out commands without arguments', async () => {
  const page = boot()
  assert.equal(Object.isFrozen(page.window.__zhiyuanShell), true)
  await page.window.__zhiyuanShell.signOut()
  await page.window.__zhiyuanShell.forgetSignIn()
  assert.deepEqual(page.calls, [
    { cmd: 'panel_sign_out', args: undefined },
    { cmd: 'panel_forget_sign_in', args: undefined },
  ])
})

test('客户端 in the panel\'s 设置: the client\'s settings are read and written through a frozen set of its own commands', async () => {
  const page = boot()
  const settings = page.window.__zhiyuanShell.clientSettings
  assert.equal(Object.isFrozen(settings), true)
  assert.deepEqual(Object.keys(settings).sort(), ['checkUpdate', 'installUpdate', 'read', 'ready', 'wake', 'wakeNow', 'write'])
  await settings.read()
  // Written as text, whatever the page gives: the shell checks each value itself.
  await settings.write('autostart', true)
  await settings.write('wake_interval_secs', 300)
  await settings.checkUpdate()
  await settings.installUpdate()
  await settings.wake()
  await settings.wakeNow()
  await settings.ready()
  assert.deepEqual(page.calls, [
    { cmd: 'panel_client_settings', args: undefined },
    { cmd: 'panel_set_client_setting', args: { key: 'autostart', value: 'true' } },
    { cmd: 'panel_set_client_setting', args: { key: 'wake_interval_secs', value: '300' } },
    { cmd: 'panel_update_check', args: undefined },
    { cmd: 'panel_update_install', args: undefined },
    { cmd: 'panel_wake_status', args: undefined },
    { cmd: 'panel_wake_check_now', args: undefined },
    { cmd: 'panel_settings_ready', args: undefined },
  ])
})

test('Ctrl+, / ⌘, in the page opens 设置 on the 客户端 tab, unless the page took the key first', () => {
  const page = boot()
  const asked = () => page.dispatched.filter(e => e.type === 'zhiyuan-open-settings')
  // A key pressed in the page, as it reaches the script's listener on the way back up. `taken`: the page's own
  // listener had it first and kept it (as the shortcut recorder in that tab does with every key).
  const press = (key, mods = {}, taken = false) => {
    const event = { type: 'keydown', key, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, repeat: false, isComposing: false, defaultPrevented: taken, prevented: 0, ...mods, preventDefault() { this.prevented++; this.defaultPrevented = true } }
    page.listeners.keydown(event)
    return event
  }
  // Heard on the way back up, not captured: the recorder, which captures, has the key before this does.
  assert.equal(typeof page.listeners.keydown, 'function')
  const options = page.listenedWith.keydown
  assert.ok(options !== true && !options?.capture, 'not a capture-phase listener')
  // Ctrl+, (Windows) and ⌘, (Mac): the tab is asked for once each, the way the shell asks for it, and the key
  // goes no further.
  for (const mods of [{ ctrlKey: true }, { metaKey: true }]) {
    const before = asked().length
    const event = press(',', mods)
    const now = asked().slice(before)
    assert.equal(now.length, 1, JSON.stringify(mods))
    assert.ok(now[0] instanceof CustomEvent)
    assert.equal(now[0].detail, 'client')
    assert.equal(event.defaultPrevented, true)
  }
  // Not the shortcut, a key the page already took, or a key still being composed by an input method: nothing.
  const before = page.dispatched.length
  const plain = press(',')
  const dot = press('.', { ctrlKey: true })
  const taken = press(',', { ctrlKey: true }, true)
  const composing = press(',', { ctrlKey: true, isComposing: true })
  assert.equal(page.dispatched.length, before)
  assert.deepEqual([plain, dot, taken, composing].map(e => e.prevented), [0, 0, 0, 0])
  assert.deepEqual([plain.defaultPrevented, dot.defaultPrevented, composing.defaultPrevented], [false, false, false])
  assert.equal(asked().length, 2)
  // With Alt (AltGr arrives as Ctrl+Alt, and some layouts type , with it; ⌘+Option on a Mac), or a key held down
  // (the repeats): nothing, and the key goes on as typed.
  const altGr = press(',', { ctrlKey: true, altKey: true })
  const option = press(',', { metaKey: true, altKey: true })
  const held = press(',', { ctrlKey: true, repeat: true })
  const heldMac = press(',', { metaKey: true, repeat: true })
  assert.equal(page.dispatched.length, before)
  assert.deepEqual([altGr, option, held, heldMac].map(e => e.prevented), [0, 0, 0, 0])
  assert.deepEqual([altGr, option, held, heldMac].map(e => e.defaultPrevented), [false, false, false, false])
  // Ctrl+, and ⌘, pressed again still open it, once each.
  for (const mods of [{ ctrlKey: true }, { metaKey: true }]) {
    const event = press(',', mods)
    assert.equal(event.defaultPrevented, true, JSON.stringify(mods))
  }
  assert.equal(asked().length, 4)
  // Not on other hosts, where the script does nothing at all.
  assert.equal(boot({ host: loginHost }).listeners.keydown, undefined)
})

test('主题色: the page tells the shell which preset it shows; the shell can set it, and is not told back', async () => {
  const page = boot({ theme: { attr: 'light' } })
  const accentCalls = () => page.calls.filter(c => c.cmd === 'panel_report_accent').map(c => c.args.accent)
  // A page without 主题色 (an older panel) says nothing: the shell keeps its own.
  page.listeners['window:load']()
  assert.deepEqual(accentCalls(), [])
  // What the page shows from memory before the shell has given its setting is not reported: a choice made in the
  // client while the page was not there would be undone.
  page.root.setAttribute('data-accent', 'teal')
  assert.deepEqual(accentCalls(), [])
  assert.equal(page.window.__zhiyuanShell.setAccent('blue'), true)
  assert.equal(page.attrs['data-accent'], 'blue')
  assert.deepEqual(accentCalls(), [])
  // From then on a change in the page is the person's own and is reported.
  page.root.setAttribute('data-accent', 'violet')
  page.root.setAttribute('data-accent', 'violet')
  page.root.setAttribute('data-accent', 'sepia')
  assert.deepEqual(accentCalls(), ['violet'])
  page.root.setAttribute('data-accent', 'teal')
  assert.deepEqual(accentCalls(), ['violet', 'teal'])
  // Set from the client's settings: shown on <html>, kept the page's way, and not reported back to the shell.
  const shell = page.window.__zhiyuanShell
  assert.equal(shell.setAccent('olive'), true)
  assert.equal(page.attrs['data-accent'], 'olive')
  assert.equal(page.stored.get('zhiyuan.panel.accent'), 'olive')
  assert.deepEqual(accentCalls(), ['violet', 'teal'])
  // Anything but the five presets is refused.
  assert.equal(shell.setAccent('#2F6FF2'), false)
  assert.equal(page.attrs['data-accent'], 'olive')
})

test('missing groups do not disable messages or prevent readiness', async () => {
  const page = boot({ readyState: 'complete', answers: {
    'GET /api/messages': { body: inboxAnswer },
  } })
  await page.window.fetch('/api/messages')
  await page.window.fetch('/api/groups')
  await page.runTimers()
  assert.deepEqual({ ...page.window.__zhiyuanShell.capabilities() }, { messages: true, groups: false, handoff: false })
  assert.equal(page.calls.find(c => c.cmd === 'panel_report_inbox').args.count, 2)
  assert.equal(page.readied.length, 1)
  assert.ok(page.asked.some(a => a.input === '/api/auth/methods'))
})

test('a build without the updater public key exposes no update controls', () => {
  const settings = boot({ updatesEnabled: false }).window.__zhiyuanShell.clientSettings
  assert.equal(settings.checkUpdate, undefined)
  assert.equal(settings.installUpdate, undefined)
  assert.equal(typeof settings.read, 'function')
})

test('值守分发: duty.pick 只把归并键交给客户端，答复原样交回；客户端问不到时是同一个形状的失败', async () => {
  const answer = { ok: true, agent: 'codex' }
  const page = boot({ invokeResults: { panel_duty_pick: answer } })
  const { duty } = page.window.__zhiyuanShell
  assert.equal(await duty.pick('dm:u2'), answer)
  await duty.pick({ threadKey: 'dm:u2', prompt: 'x' })
  assert.deepEqual(page.calls, [
    { cmd: 'panel_duty_pick', args: { threadKey: 'dm:u2' } },
    { cmd: 'panel_duty_pick', args: { threadKey: '[object Object]' } },
  ])
  const refused = JSON.parse(JSON.stringify(await boot({ invokeFails: true }).window.__zhiyuanShell.duty.pick('dm:u2')))
  assert.deepEqual(Object.keys(refused).sort(), ['message', 'ok', 'reason'])
  assert.equal(refused.ok, false)
  assert.equal(refused.reason, 'failed')
  assert.match(refused.message, /留在面板/)
  assert.ok(!refused.message.includes('refused'), '报错原文不给页面')
})

test('值守分发: duty.dispatch 只交事项编号、钥匙、归并键、来源消息、哪家、发件人和前 40 字，别的一概不交', async () => {
  const answer = { ok: true, agent: 'claude', how: 'new' }
  const key = 'a'.repeat(64)
  const page = boot({ invokeResults: { panel_duty_dispatch: answer } })
  const { duty } = page.window.__zhiyuanShell
  const event = { type: 'duty', itemId: 'it-1', threadKey: 'dm:u2', messageId: ID(1), from: { id: 'u2', name: '阿青' }, preview: '周报模板在哪', source: 'dm', why: 'dm' }
  assert.equal(await duty.dispatch({ ...event, itemKey: key, agent: 'claude', prompt: '别的话', command: 'rm -rf ~' }), answer)
  assert.deepEqual(page.calls, [{ cmd: 'panel_duty_dispatch', args: { item: { itemId: 'it-1', itemKey: key, threadKey: 'dm:u2', messageId: ID(1), agent: 'claude', from: '阿青', preview: '周报模板在哪' } } }])
  // 发件人可以直接给名字；名字和前 40 字最多 40 个字；没有来源消息、没有发件人就不带这两样。
  const long = boot({ invokeResults: { panel_duty_dispatch: answer } })
  await long.window.__zhiyuanShell.duty.dispatch({ itemId: 'it-2', itemKey: key, threadKey: 'task:t1', agent: 'codex', from: '名'.repeat(60), preview: '字'.repeat(90) })
  await long.window.__zhiyuanShell.duty.dispatch({ itemId: 'it-3', itemKey: key, threadKey: 'task:t1', agent: 'codex' })
  assert.deepEqual(long.calls, [
    { cmd: 'panel_duty_dispatch', args: { item: { itemId: 'it-2', itemKey: key, threadKey: 'task:t1', agent: 'codex', from: '名'.repeat(40), preview: '字'.repeat(40) } } },
    { cmd: 'panel_duty_dispatch', args: { item: { itemId: 'it-3', itemKey: key, threadKey: 'task:t1', agent: 'codex' } } },
  ])
})

test('值守分发: 客户端问不到时 dispatch 也是同一个形状的失败，一句人话，不带报错原文', async () => {
  const page = boot({ invokeFails: true })
  const failed = JSON.parse(JSON.stringify(await page.window.__zhiyuanShell.duty.dispatch({ itemId: 'it-1', itemKey: 'a'.repeat(64), threadKey: 'dm:u2', agent: 'claude' })))
  assert.deepEqual(Object.keys(failed).sort(), ['message', 'ok', 'reason'])
  assert.equal(failed.ok, false)
  assert.equal(failed.reason, 'failed')
  assert.match(failed.message, /留在面板/)
  assert.ok(!JSON.stringify(failed).includes('refused'), '报错原文不给页面')
  assert.ok(!JSON.stringify(failed).includes('a'.repeat(64)), '钥匙不回到页面')
})

test('值守分发: duty.confirmWide 只告诉客户端本人确认过「照样开」，什么都不多带，答复原样交回', async () => {
  const answer = { ok: true }
  const page = boot({ invokeResults: { panel_duty_confirm_wide: answer } })
  const { duty } = page.window.__zhiyuanShell
  assert.equal(await duty.confirmWide({ rule: 'Bash(*)', prompt: 'x' }), answer)
  assert.deepEqual(page.calls, [{ cmd: 'panel_duty_confirm_wide', args: {} }])
  const refused = JSON.parse(JSON.stringify(await boot({ invokeFails: true }).window.__zhiyuanShell.duty.confirmWide()))
  assert.deepEqual(Object.keys(refused).sort(), ['message', 'ok', 'reason'])
  assert.equal(refused.ok, false)
  assert.equal(refused.reason, 'failed')
  assert.match(refused.message, /留在面板/)
})
test('duty reports immediately without an inbox, ignores stale answers and recovers from sign-out', async () => {
  const pending = []
  const page = boot({ fetch: () => new Promise(resolve => pending.push(resolve)) })
  const read = () => page.window.fetch(BASE + '/api/duty')
  const reply = (status, state) => ({ status, ok: status === 200, clone: () => ({ json: async () => ({ state }) }) })
  const old = read(), fresh = read()
  pending.pop()(reply(200, 'on'))
  await fresh
  pending.pop()(reply(200, 'off'))
  await old
  await page.settle()
  assert.deepEqual(page.calls, [{ cmd: 'panel_report_duty', args: { on: true } }])
  for (const [status, state] of [[200, 'on'], [503], [401], [200, 'on'], [404]]) {
    const answer = read()
    pending.pop()(reply(status, state))
    await answer
    await page.settle()
  }
  assert.deepEqual(page.calls.map(c => c.args.on), [true, false, true, false])
})
test('常驻（第 32 条）：被 @、派给我、等你定标 hold；开着值守（本群不值守的除外）、正看着那个群时不标；悬浮条关了让面板自己弹', async () => {
  const groups = { available: true, groups: [
    { id: 'g-at', name: '示例群', unread: 0, mentions: 1, lastAt: '2026-12-08T08:56:00Z', remind: { kind: 'mention', key: 'm71', from: 'Alex', snippet: '@李小明 三号 12 篇养号终稿已分好可发' } },
    { id: 'g-task', name: '派活的群', unread: 0, openForMe: 1, lastAt: '2026-12-08T08:00:00Z' },
    { id: 'g-plain', name: '普通的群', unread: 2, lastAt: '2026-12-08T07:00:00Z' },
  ] }
  let duty = { state: 'off', excludeGroups: [] }
  const answers = {
    [`GET ${BASE}/api/groups?all=1`]: { body: groups },
    [`GET ${BASE}/api/duty`]: { get body() { return duty } },
    [`PUT ${BASE}/api/duty/settings`]: { body: { watchGroups: [], excludeGroups: ['g-at'] } },
  }
  const page = boot({ answers })
  const holds = async () => {
    await page.window.fetch(`${BASE}/api/groups?all=1`)
    await page.runTimers()
    return Object.fromEntries(page.calls.at(-1).args.items.map(i => [i.from, i.hold]))
  }
  assert.deepEqual(await holds(), { 示例群: true, 派活的群: true, 普通的群: false })
  // 开着值守：照旧（只露几秒）；这个群设了本群不值守：照常驻。
  duty = { state: 'on', excludeGroups: ['g-task'] }
  await page.window.fetch(`${BASE}/api/duty`)
  assert.deepEqual(await holds(), { 示例群: false, 派活的群: true, 普通的群: false })
  duty = { state: 'off', excludeGroups: [] }
  await page.window.fetch(`${BASE}/api/duty`)
  // 正看着那个群（面板在前台、对话页、对话区摆在屏幕上、左栏当前是它）：照旧。窗口没焦点但露在屏幕上也算看着
  // （那时面板照旧把这个群标成已读）。
  let view = { messages: true, main: true, dialog: false }
  page.document.hidden = false
  page.document.hasFocus = () => true
  page.document.getElementById = id => (id === 'messages' ? { classList: { contains: c => c === 'on' && view.messages } } : null)
  page.document.querySelector = selector => ({
    '.conv-btn[aria-current="true"]': { getAttribute: name => (name === 'data-target' ? 'group:g-at' : null) },
    '.main': { offsetParent: view.main ? {} : null },
    'dialog[open]': view.dialog ? {} : null,
  })[selector] ?? null
  assert.deepEqual(await holds(), { 示例群: false, 派活的群: true, 普通的群: false })
  page.document.hasFocus = () => false
  assert.deepEqual(await holds(), { 示例群: false, 派活的群: true, 普通的群: false })
  // 切到设置页、窄屏回到列表（对话区藏着）、弹窗盖着、页面藏到后台：都不算在看。
  for (const [label, next] of [['设置页', { messages: false }], ['窄屏回列表', { main: false }], ['弹窗', { dialog: true }]]) {
    view = { messages: true, main: true, dialog: false, ...next }
    assert.deepEqual(await holds(), { 示例群: true, 派活的群: true, 普通的群: false }, label)
  }
  view = { messages: true, main: true, dialog: false }
  page.document.hidden = true
  assert.deepEqual(await holds(), { 示例群: true, 派活的群: true, 普通的群: false })
  page.document.hidden = false
  page.document.querySelector = selector => (selector === '.main' ? { offsetParent: {} } : null)
  // 值守开着时，在面板里把示例群改成「本群不值守」：改完的名单当场就算数，不等下一次查值守。
  duty = { state: 'on', excludeGroups: [] }
  await page.window.fetch(`${BASE}/api/duty`)
  assert.deepEqual(await holds(), { 示例群: false, 派活的群: false, 普通的群: false })
  await page.window.fetch(`${BASE}/api/duty/settings`, { method: 'PUT', body: '{}' })
  assert.deepEqual(await holds(), { 示例群: true, 派活的群: false, 普通的群: false })
  // 服务端说没有值守（404）：当没开，不沿用上一次的「开着」。
  delete answers[`GET ${BASE}/api/duty`]
  await page.window.fetch(`${BASE}/api/duty`)
  assert.deepEqual(await holds(), { 示例群: true, 派活的群: true, 普通的群: false })
  // 面板是否另弹，跟悬浮条开没开走：没听客户端说过时当开着；客户端回「关了」就让面板自己弹。
  const shell = page.window.__zhiyuanShell
  assert.equal(shell.holdsReminds, true)
  assert.equal(shell.remindQuiet('mentions'), false)
  page.calls.length = 0
  assert.equal(Object.isFrozen(shell), true)
  // 客户端照它存着的设置回答：悬浮条开没开、「私聊我或点名我的」是不是静默。
  const client = { island: false, personal: true }
  page.window.__TAURI_INTERNALS__.invoke = (cmd, args) => {
    page.calls.push({ cmd, args })
    if (cmd === 'panel_set_client_setting' && args.key === 'island_enabled') client.island = args.value === 'true'
    if (cmd === 'panel_set_client_setting' && args.key === 'notify_personal') client.personal = args.value === 'silent'
    return Promise.resolve(cmd === 'panel_report_inbox' ? { island: client.island, quiet: { confirm: false, personal: client.personal } } : undefined)
  }
  await holds()
  await page.settle()
  assert.equal(shell.holdsReminds, false)
  // 客户端说「私聊我或点名我的」此刻静默（或开着勿扰）：@ 和派给我面板也不弹；等你定没静默。
  assert.deepEqual([shell.remindQuiet('mentions'), shell.remindQuiet('openForMe'), shell.remindQuiet('calls')], [true, true, false])
  await shell.island.set(true)
  assert.equal(shell.holdsReminds, true)
  // 在设置页的「客户端」里关掉悬浮条：写成了马上算数，不等下一次上报的回答。
  await shell.clientSettings.write('island_enabled', 'false')
  assert.equal(shell.holdsReminds, false)
  await shell.clientSettings.write('notify_sound', 'false')
  assert.equal(shell.holdsReminds, false)
  await shell.clientSettings.write('island_enabled', 'true')
  assert.equal(shell.holdsReminds, true)
  // 档位改了：存成以后马上再问客户端一次，下一条 @ 就照新档位走，不等下一次轮询。
  await shell.clientSettings.write('island_enabled', 'false')
  await page.settle()
  assert.equal(shell.remindQuiet('mentions'), true)
  page.calls.length = 0
  await shell.clientSettings.write('notify_personal', 'normal')
  await page.settle()
  assert.equal(page.calls.filter(c => c.cmd === 'panel_report_inbox').length, 1)
  assert.equal(shell.remindQuiet('mentions'), false)
})
test('常驻（第 32 条，第 2 轮）：设置存之前问出去的上报回答不盖掉新开关；面板给了「正看着」的判断就用它；值守回答没带名单时沿用上一次的', async () => {
  const groups = { available: true, groups: [
    { id: 'g-at', name: '示例群', unread: 0, mentions: 1, lastAt: '2026-12-08T08:56:00Z' },
    { id: 'g-task', name: '派活的群', unread: 0, openForMe: 1, lastAt: '2026-12-08T08:00:00Z' },
  ] }
  let duty = { state: 'on', excludeGroups: ['g-at'] }
  const page = boot({ answers: {
    [`GET ${BASE}/api/groups?all=1`]: { body: groups },
    [`GET ${BASE}/api/duty`]: { get body() { return duty } },
  } })
  const shell = page.window.__zhiyuanShell
  // 一份上报的回答迟迟不回；这期间本人在设置里关掉了悬浮条。
  let answerLate
  const client = { island: true }
  page.window.__TAURI_INTERNALS__.invoke = (cmd, args) => {
    page.calls.push({ cmd, args })
    if (cmd === 'panel_set_client_setting') { client.island = args.value === 'true'; return Promise.resolve(true) }
    if (cmd === 'panel_report_inbox' && !answerLate) return new Promise(resolve => { answerLate = resolve })
    return Promise.resolve(cmd === 'panel_report_inbox' ? { island: client.island, quiet: { confirm: false, personal: false } } : undefined)
  }
  const holds = async () => {
    await page.window.fetch(`${BASE}/api/groups?all=1`)
    await page.runTimers()
    return Object.fromEntries(page.calls.filter(c => c.cmd === 'panel_report_inbox').at(-1).args.items.map(i => [i.from, i.hold]))
  }
  await page.window.fetch(`${BASE}/api/duty`)
  // 值守开着，示例群设了本群不值守：只有它常驻。
  assert.deepEqual(await holds(), { 示例群: true, 派活的群: false })
  await shell.clientSettings.write('island_enabled', 'false')
  await page.settle()
  assert.equal(shell.holdsReminds, false)
  answerLate({ island: true, quiet: { confirm: false, personal: false } })
  await page.settle()
  assert.equal(shell.holdsReminds, false, '改设置之前问的回答不算数')
  // 值守的回答一时没带名单：沿用上一次的「示例群本群不值守」，不当成清空。
  duty = { state: 'on' }
  await page.window.fetch(`${BASE}/api/duty`)
  assert.deepEqual(await holds(), { 示例群: true, 派活的群: false })
  // 面板给了自己的判断（它挂常驻提醒用的同一个，连「只看任务」、预览、暂缓已读都算上）：照它，不再自己看页面。
  duty = { state: 'off', excludeGroups: [] }
  await page.window.fetch(`${BASE}/api/duty`)
  page.window.__zhiyuanLookingAt = gid => gid === 'g-task'
  assert.deepEqual(await holds(), { 示例群: true, 派活的群: false })
  page.window.__zhiyuanLookingAt = () => false
  assert.deepEqual(await holds(), { 示例群: true, 派活的群: true })
})
test('recording only sends state and keeps the latest command for ten seconds', async () => {
  let now = 100
  const { window, calls } = boot({ now: () => now })
  const { recording, recordingCommand } = window.__zhiyuanShell
  assert.ok(Object.isFrozen(recording))
  const state = { phase: 'quiet', level: 0.2 }
  await recording.report(state)
  assert.deepEqual(calls.slice(-1), [
    { cmd: 'panel_report_recording', args: { state } },
  ])
  const seen = []
  const listen = () => recording.onCommand(({ action }) => seen.push(action))
  recordingCommand({ action: 'stop' })
  recordingCommand({ action: 'toggle' })
  now += 9999
  const cancel = listen()
  assert.deepEqual(seen, [])
  await recording.available(true)
  await recording.showWindow()
  assert.deepEqual(calls.slice(-2), [
    { cmd: 'panel_recording_available', args: { on: true } },
    { cmd: 'panel_recording_show_window', args: undefined },
  ])
  for (const action of ['discard', 'continue', 'retry', 'open', 'bad']) recordingCommand({ action })
  cancel()
  recordingCommand({ action: 'stop' })
  now += 10001
  listen()
  assert.deepEqual(seen, ['toggle', 'discard', 'continue', 'retry', 'open'])
})
test('recording retains the requested id even when delivery waits for a listener', async () => {
  const { window, calls } = boot({ now: () => now })
  const { recording, recordingCommand } = boot().window.__zhiyuanShell
  const id = 'Az0-'.repeat(16)
  const seen = []
  recordingCommand({ action: 'stop', id })
  recording.onCommand(command => seen.push({ ...command }))
  recordingCommand({ action: 'continue', id: 'second-2' })
  recordingCommand({ action: 'open' })
  recordingCommand({ action: 'retry', id: 'bad_id' })
  recordingCommand({ action: 'discard', id: id + 'x' })
  await recording.available(true)
  recordingCommand({ action: 'toggle', id })
  assert.deepEqual(seen, [
    { action: 'stop', id },
    { action: 'continue', id: 'second-2' },
    { action: 'open', id: '' },
    { action: 'retry', id: '' },
    { action: 'discard', id: '' },
    { action: 'toggle' },
  ])
})
test('recording waits for both availability and a listener without restarting the ten-second clock', async () => {
  let now = 100
  const { window, calls } = boot({ now: () => now })
  const { recording, recordingCommand } = window.__zhiyuanShell
  const toggle = () => recordingCommand({ action: 'toggle' })
  const seen = []
  toggle()
  now += 9000
  await recording.available(true)
  now += 1001
  recording.onCommand(({ action }) => seen.push(action))
  assert.deepEqual(seen, [])
  toggle()
  await recording.available(false)
  assert.deepEqual(calls.at(-1), { cmd: 'panel_recording_available', args: { on: false } })
  toggle()
  toggle()
  assert.deepEqual(seen, ['toggle'])
  now += 10000
  await recording.available(true)
  await recording.available(true)
  assert.deepEqual(seen, ['toggle', 'toggle'])
})
test('a cancelled or rejected availability request cannot release a pending toggle', async () => {
  for (const invokeFails of [false, true]) {
    const { window, calls } = boot({ now: () => now })
  const { recording, recordingCommand } = boot({ invokeFails }).window.__zhiyuanShell
    const seen = []
    recording.onCommand(({ action }) => seen.push(action))
    recordingCommand({ action: 'toggle' })
    const enabling = recording.available(true)
    if (invokeFails) await assert.rejects(enabling)
    else await Promise.all([enabling, recording.available(false)])
    assert.deepEqual(seen, [])
  }
})
test('same-page localStorage themeMode switch reports updated mode without polling or attribute change', async () => {
  const page = boot({ theme: { attr: 'light', stored: 'auto', systemDark: false } })
  assert.deepEqual(page.themeReports(), [{ theme: 'light', mode: 'auto' }])
  assert.equal(page.intervals.length, 0)
  // Legacy panel switches from auto -> fixed light while system is light: data-theme stays 'light', only localStorage changes.
  page.localStorage.setItem('zhiyuan.panel.themeMode', 'light')
  await page.settle()
  assert.deepEqual(page.themeReports(), [
    { theme: 'light', mode: 'auto' },
    { theme: 'light', mode: 'light' },
  ])
})

test('zoom keys affect only the visible signed-in panel and respect captured shortcuts', () => {
  const app = { hidden: true, watchers: new Set() }
  const page = boot({ nodes: { 'body > .app#app': app } })
  const press = (key, mods = {}) => page.listeners.keydown({
    key, ctrlKey: true, preventDefault() {}, stopImmediatePropagation() {}, ...mods,
  })
  press('+')
  app.hidden = false
  for (const watch of app.watchers) watch()
  press('+', { defaultPrevented: true })
  press('=', { altKey: true })
  press('+')
  press('-')
  press('0')
  assert.deepEqual(page.calls.filter(c => c.cmd === 'panel_zoom_step').map(c => c.args.action), ['in', 'out', 'reset'])
  assert.ok(page.calls.some(c => c.cmd === 'panel_report_zoom_ready' && c.args.ready))
})
