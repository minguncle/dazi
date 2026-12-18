// @vitest-environment node
import { afterEach, expect, test, vi } from 'vitest'
import { JSDOM, VirtualConsole } from 'jsdom'
import { randomUUID } from 'node:crypto'
import { openPanelFixture, PANEL } from './panel-open-fixture.mjs'
import { dutyTakenOver } from '../server/duty.mjs'

const PEOPLE = { lin: { id: 'u-lin', name: '林晓' }, chen: { id: 'u-chen', name: '陈屿' }, xu: { id: 'u-xu', name: '许安' } }
const principal = person => ({ kind: 'user', id: person.id, name: person.name })
const FALLBACK = '这件事没能交给 AI，先留在这里，你可以自己回'
const NOT_FOUND = { ok: false, reason: 'not_found', message: '这台电脑上没找到 Claude Code 或 Codex，这件事先留在面板里。' }
vi.setConfig({ testTimeout: 60000 })
afterEach(() => vi.useRealTimers())
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))

async function world(t) {
  const f = await openPanelFixture({ people: PEOPLE, duty: true })
  t.onTestFinished(f.close)
  const sessions = {}
  for (const word of Object.keys(PEOPLE)) sessions[word] = (await f.webSignIn(word)).session
  for (const person of Object.values(PEOPLE)) await f.identity.setLocale(person.id, 'zh-CN')
  const dm = async (word, to, body) => {
    const out = await f.call(sessions[word], 'POST', 'messages', { to: PEOPLE[to].id, body })
    if (out.status >= 300) throw new Error(`dm ${out.status} ${JSON.stringify(out.data)}`)
    return out.data
  }
  return { f, sessions, dm }
}

/** 同一台电脑上几个页面共用的跨页锁（照浏览器 navigator.locks 的样子）。drop(owner) 扮那个页面被关掉：它拿着的锁放掉。 */
function lockHub() {
  const held = new Map(), queue = []
  const grant = () => {
    for (const w of [...queue]) {
      if (held.has(w.name)) continue
      queue.splice(queue.indexOf(w), 1)
      held.set(w.name, w.owner)
      Promise.resolve().then(() => w.cb({ name: w.name, mode: 'exclusive' })).then(value => {
        if (held.get(w.name) === w.owner) { held.delete(w.name); grant() }
        w.resolve(value)
      }, error => {
        if (held.get(w.name) === w.owner) { held.delete(w.name); grant() }
        w.reject(error)
      })
    }
  }
  return {
    for: owner => ({
      request(name, opts, cb) {
        if (typeof opts === 'function') { cb = opts; opts = {} }
        if (opts?.ifAvailable && held.has(name)) return Promise.resolve().then(() => cb(null))
        return new Promise((resolve, reject) => {
          const w = { name, owner, cb, resolve, reject }
          opts?.signal?.addEventListener?.('abort', () => {
            const at = queue.indexOf(w)
            if (at >= 0) { queue.splice(at, 1); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })) }
          })
          queue.push(w)
          grant()
        })
      },
      query: async () => ({ held: [...held].map(([name, o]) => ({ name, clientId: o })), pending: queue.map(w => ({ name: w.name, clientId: w.owner })) }),
    }),
    drop(owner) {
      for (const [name, o] of [...held]) if (o === owner) held.delete(name)
      for (const w of [...queue]) if (w.owner === owner) queue.splice(queue.indexOf(w), 1)
      grant()
    },
    holder: name => held.get(name),
  }
}

/** 假的客户端入口。pick、dispatch 传 false 就是没有这个入口（老客户端）；传函数就照它回答。timeline 记先后。 */
function fakeShell({ pick, dispatch, timeline = [] } = {}) {
  const seen = { pick: [], dispatch: [], start: [] }
  const duty = {
    start: async (...args) => { seen.start.push(args); return { ok: true } },
    check: async () => null,
  }
  if (pick !== false) duty.pick = async threadKey => { seen.pick.push(threadKey); timeline.push('pick'); return (pick || (() => ({ ok: true, agent: 'claude' })))(threadKey) }
  if (dispatch !== false) duty.dispatch = async item => { seen.dispatch.push(JSON.parse(JSON.stringify(item))); timeline.push('dispatch'); return (dispatch || (i => ({ ok: true, agent: i.agent, how: 'new' })))(item) }
  return { seen, timeline, value: { duty } }
}

/**
 * 真的页面，照浏览器的样子启动（同 panel-duty.test.mjs 的 openPage，多三样）：长轮询的等待秒数改成 1 秒，免得用例
 * 一次等 25 秒；locks 给页面一个跨页锁；页面往控制台打的字记在 logs 里。answer(call, real) 可以换掉某个回答
 * （返回 { status, data }），也可以只偷看回答（读 real.clone()，返回空）。
 */
async function openPage(t, f, session, { shell = null, answer = null, beforeFetch = null, locks = null, storage = null } = {}) {
  const url = `${f.origin}${PANEL}/app`
  const virtualConsole = new VirtualConsole()
  virtualConsole.on('jsdomError', error => { if (!/navigation/i.test(String(error?.message))) console.error(error) })
  const dom = new JSDOM(await (await fetch(url, { headers: { 'Accept-Language': 'zh-CN' } })).text(), { url, runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole })
  const { window } = dom
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    window.dispatchEvent(new window.Event('pagehide'))
    window.fetch = () => new Promise(() => {})
    await pause(450)
    window.close()
  }
  t.onTestFinished(close)
  const errors = [], calls = [], logs = []
  window.addEventListener('error', event => errors.push(String(event.error?.message || event.message)))
  window.HTMLDialogElement.prototype.showModal ??= function () { this.open = true }
  window.HTMLDialogElement.prototype.close ??= function () { this.open = false }
  window.CSS ??= { escape: value => String(value).replace(/["\\]/g, '\\$&') }
  window.Element.prototype.scrollIntoView = function () {}
  window.Element.prototype.scrollTo ??= function () {}
  Object.defineProperty(window.navigator, 'clipboard', { configurable: true, value: { writeText: async () => {} } })
  if (locks) Object.defineProperty(window.navigator, 'locks', { configurable: true, value: locks })
  if (storage) Object.defineProperty(window, 'localStorage', { configurable: true, value: storage })
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    window.console[level] = (...args) => logs.push(args.map(a => { try { return typeof a === 'string' ? a : JSON.stringify(a) ?? String(a) } catch { return String(a) } }).join(' '))
  }
  // Node fetch only accepts Node's AbortSignal, including when called through the page's fetch stub.
  window.AbortController = AbortController
  window.AbortSignal = AbortSignal
  window.fetch = (path, init) => {
    let body
    try { body = init?.body ? JSON.parse(init.body) : undefined } catch { body = init?.body }
    const call = { method: init?.method || 'GET', path: String(path).split('/api/').pop().split('?')[0], query: String(path).split('?')[1] || '', body }
    calls.push(call)
    return (async () => {
      const early = await beforeFetch?.(call)
      if (early) return early
      const real = await fetch(new URL(path, url), init)
      const fake = answer && await answer(call, real)
      return fake ? new Response(JSON.stringify(fake.data), { status: fake.status ?? 200, headers: { 'Content-Type': 'application/json' } }) : real
    })()
  }
  const realTimeout = window.setTimeout.bind(window), realInterval = window.setInterval.bind(window)
  // 页面自己每 3 秒、20 秒看一次值守的那个钟不自动跑（同 panel-duty.test.mjs）。
  window.setTimeout = (fn, ms, ...rest) => fn?.name === 'dutyTick' ? -1 : realTimeout(fn, ms, ...rest)
  const realClear = window.clearTimeout.bind(window)
  window.clearTimeout = id => { if (id >= 0) realClear(id) }
  window.setInterval = (fn, ms, ...rest) => ms === 5000 ? 0 : realInterval(fn, ms, ...rest)
  if (shell) window.__zhiyuanShell = shell.value
  if (session) window.sessionStorage.setItem('dazi-panel-session', session)
  const script = window.document.querySelector('script[nonce]').textContent
  // 分发循环的长轮询秒数是页面里的一个常量，写成 DUTY_DISPATCH_WAIT_S = 25。
  expect(script).toContain('DUTY_DISPATCH_WAIT_S = 25')
  window.eval(script.replace('DUTY_DISPATCH_WAIT_S = 25', 'DUTY_DISPATCH_WAIT_S = 1')
    .replace('  start()\n})()', '  Object.assign(window, { __panel: { state, refreshDuty, renderSettings, show, openConversation } })\n  start()\n})()'))
  const doc = window.document, $ = id => doc.getElementById(id), panel = window.__panel
  await vi.waitFor(() => expect($('app').hidden).toBe(false), { timeout: 8000 })
  await vi.waitFor(() => expect(Boolean(panel.state.duty) || panel.state.dutyOff === true).toBe(true), { timeout: 8000 })
  const sent = (method, path) => calls.filter(call => call.method === method && call.path === path)
  const routes = () => calls.filter(call => call.method === 'POST' && /^duty\/items\/[^/]+\/route$/.test(call.path))
  const dutyCalls = () => calls.filter(call => call.path.startsWith('duty'))
  const button = (scope, text) => [...doc.querySelectorAll(`${scope} button`)].find(b => b.textContent.trim() === text)
  return { window, doc, $, panel, errors, calls, logs, sent, routes, dutyCalls, button, close }
}

const pill = page => page.$('duty-pill')
// 胶囊的字，不含服务端给了档位时后面跟的档位小标（.duty-pill-tier，档位另有用例）。
const pillLabel = page => [...pill(page).childNodes].filter(n => !n.classList?.contains('duty-beta')).map(n => n.textContent).join('')
async function startDuty(page) {
  pill(page).click()
  await vi.waitFor(() => expect(pillLabel(page)).toBe('值守中'))
}
async function openRecord(page) {
  page.panel.state.dutyTab = 'log'
  page.panel.state.settingsTab = 'duty'
  page.panel.show('settings')
  await vi.waitFor(() => expect(page.doc.querySelector('.duty-log')).not.toBeNull())
}
// 记录页上某件事那一行（按前 40 字找）。
const recordRow = (page, preview) => [...page.doc.querySelectorAll('.duty-log .duty-item')].find(row => row.textContent.includes(preview)) || null
// 偷看每次记账给的钥匙：按事项编号记下先后给过的每一把。
function keyRecorder(timeline = []) {
  const keys = new Map()
  const answer = async (call, real) => {
    const m = call.method === 'POST' && /^duty\/items\/([^/]+)\/route$/.exec(call.path)
    if (!m) return null
    timeline.push('route')
    const data = await real.clone().json()
    if (data?.itemKey) keys.set(m[1], [...(keys.get(m[1]) || []), data.itemKey])
    return null
  }
  return { keys, answer }
}
const noKeyAnywhere = (page, key) => {
  const stored = [page.window.localStorage, page.window.sessionStorage].flatMap(s => Object.keys(s).map(k => k + '=' + s.getItem(k))).join('\n')
  expect(stored).not.toContain(key)
  expect(page.doc.documentElement.outerHTML).not.toContain(key)
  expect(page.logs.join('\n')).not.toContain(key)
}

test('新客户端里点值守：直接开分发式，不弹老的打开卡；来一件事依次 pick、记账、dispatch，交出去的钥匙就是记账给的那把，不留在本地和页面上', async t => {
  const { f, sessions, dm } = await world(t)
  const timeline = []
  const shell = fakeShell({ timeline })
  const rec = keyRecorder(timeline)
  const page = await openPage(t, f, sessions.lin, { shell, answer: rec.answer })
  expect(pillLabel(page)).toBe('值守')
  pill(page).click()
  await vi.waitFor(() => expect(page.sent('POST', 'duty/dispatch/start')).toHaveLength(1))
  await vi.waitFor(() => expect(pillLabel(page)).toBe('值守中'))
  expect(page.$('duty-card').hidden).toBe(true)
  expect(page.sent('POST', 'duty/request')).toEqual([])
  expect(page.sent('GET', 'duty/settings')).toEqual([])
  expect((await f.duty.get(principal(PEOPLE.lin))).duty).toMatchObject({ state: 'on', mode: 'dispatch' })
  // 胶囊、状态行、轻提示里都没有「模式」「分发」这类字给人看。
  for (const id of ['duty-pill', 'duty-line', 'toast-host']) expect(page.$(id).textContent).not.toMatch(/分发|模式/)

  const sent = await dm('chen', 'lin', '周报模板在哪')
  await vi.waitFor(() => expect(shell.seen.dispatch).toHaveLength(1), { timeout: 10000 })
  expect(timeline).toEqual(['pick', 'route', 'dispatch'])
  const [route] = page.routes()
  // 记账带 pick 给的那家，会话号不带。
  const { dispatchEpoch } = (await f.duty.get(principal(PEOPLE.lin))).duty
  expect(dispatchEpoch).toMatch(/^[a-f0-9]{16}$/)
  expect(route.body).toEqual({ agent: 'claude', dispatchEpoch, device: page.sent('POST', 'duty/dispatch/start')[0].body.device })
  const item = shell.seen.dispatch[0]
  const itemId = route.path.split('/')[2]
  expect(shell.seen.pick).toEqual(['dm:' + itemId])
  expect(item).toMatchObject({ itemId, threadKey: 'dm:' + itemId, agent: 'claude', messageId: sent.id ?? sent.message?.id, preview: '周报模板在哪' })
  expect(typeof item.from === 'string' ? item.from : item.from?.name).toBe(PEOPLE.chen.name)
  expect(rec.keys.get(itemId)).toHaveLength(1)
  expect(item.itemKey).toBe(rec.keys.get(itemId)[0])
  // 服务端记下了：这件交出去了。
  const [row] = (await f.duty.items.list(principal(PEOPLE.lin))).items
  expect(row).toMatchObject({ id: itemId, state: 'claimed' })
  // 再等两轮也不会把同一件再交一次。
  await pause(2500)
  expect(shell.seen.pick).toHaveLength(1)
  expect(shell.seen.dispatch).toHaveLength(1)
  noKeyAnywhere(page, item.itemKey)
  expect(page.errors).toEqual([])
})

test('老客户端（没有 pick、dispatch）和浏览器里点值守：照旧弹打开卡，请求和现在一样，从头到尾不碰分发接口', async t => {
  const { f, sessions } = await world(t)
  for (const shell of [fakeShell({ pick: false, dispatch: false }), null]) {
    const page = await openPage(t, f, sessions.lin, { shell })
    const before = page.dutyCalls().length
    pill(page).click()
    await vi.waitFor(() => expect(page.$('duty-card').hidden).toBe(false))
    expect(page.dutyCalls().slice(before).map(c => `${c.method} ${c.path}`)).toEqual(['GET duty/settings'])
    await pause(1500)
    expect(page.calls.filter(c => c.path.includes('dispatch'))).toEqual([])
    if (shell) expect(shell.seen.start).toEqual([])
    expect(page.errors).toEqual([])
    await page.close()
  }
})

test('服务端还没有分发式（开分发式的接口 404）：新客户端也退回老办法，弹打开卡', async t => {
  const { f, sessions } = await world(t)
  const shell = fakeShell()
  const page = await openPage(t, f, sessions.lin, { shell, answer: async call => call.path.includes('dispatch') ? { status: 404, data: { error: 'Not found' } } : null })
  pill(page).click()
  await vi.waitFor(() => expect(page.$('duty-card').hidden).toBe(false))
  expect(page.routes()).toEqual([])
  expect(shell.seen.pick).toEqual([])
  expect(page.errors).toEqual([])
})

test('首脑式值守开着、或分发式开着但页面在浏览器里：页面都不取事', async t => {
  const { f, sessions } = await world(t)
  // 首脑式（老办法起的值守），页面在新客户端里。
  const me = principal(PEOPLE.lin)
  await f.duty.start(me, { agent: 'claude', session: 'lead-1', requestId: randomUUID(), gated: true })
  const capable = await openPage(t, f, sessions.lin, { shell: fakeShell() })
  await pause(1500)
  expect(capable.calls.filter(c => c.path.includes('dispatch'))).toEqual([])
  await capable.close()
  await f.duty.stop(me, {}, 'owner')
  // 分发式开着，页面在浏览器里：只显示在值守，不取事。
  await f.duty.dispatchStart(me)
  const browser = await openPage(t, f, sessions.lin)
  await vi.waitFor(() => expect(pillLabel(browser)).toBe('值守中'))
  await pause(1500)
  expect(browser.calls.filter(c => c.path === 'duty/dispatch/events')).toEqual([])
  expect(browser.errors).toEqual([])
})

test('客户端 pick 不行：这件不记账、留在面板，记录页那件事上是客户端给的那句话，不弹框，也不反复问；dispatch 不行又没给话：用兜底句；报错细节不带钥匙', async t => {
  const { f, sessions, dm } = await world(t)
  let pickAnswer = () => NOT_FOUND, dispatchAnswer = () => ({ ok: false, reason: 'failed' })
  const shell = fakeShell({ pick: k => pickAnswer(k), dispatch: i => dispatchAnswer(i) })
  const rec = keyRecorder()
  const page = await openPage(t, f, sessions.lin, { shell, answer: rec.answer })
  await startDuty(page)
  await dm('chen', 'lin', '周报模板在哪')
  await vi.waitFor(() => expect(shell.seen.pick).toHaveLength(1), { timeout: 10000 })
  await pause(2500)
  // 不记账，也不每轮再问一次。
  expect(page.routes()).toEqual([])
  expect(shell.seen.pick).toHaveLength(1)
  expect(shell.seen.dispatch).toEqual([])
  expect((await f.duty.items.list(principal(PEOPLE.lin))).items[0]).toMatchObject({ state: 'pending' })
  expect(page.doc.querySelector('dialog[open]')).toBeNull()
  expect(page.$('duty-card').hidden).toBe(true)
  await openRecord(page)
  await vi.waitFor(() => expect(recordRow(page, '周报模板在哪')?.textContent).toContain(NOT_FOUND.message))
  expect(page.doc.querySelector('.duty-orders')).toBeNull()
  expect(page.doc.querySelector('.duty-open-note')).toBeNull()

  await dm('lin', 'chen', '模板在知识库里')
  await openRecord(page)
  await vi.waitFor(() => expect(recordRow(page, '周报模板在哪')?.textContent).toContain('你回了'))
  expect(recordRow(page, '周报模板在哪').querySelector('.duty-dispatch-failure')).toBeNull()

  pickAnswer = () => ({ ok: true, agent: 'claude' })
  await dm('xu', 'lin', '下午的会挪到几点')
  await vi.waitFor(() => expect(shell.seen.dispatch).toHaveLength(1), { timeout: 10000 })
  const key = shell.seen.dispatch[0].itemKey
  await pause(2500)
  expect(shell.seen.dispatch).toHaveLength(1)
  await openRecord(page)
  await vi.waitFor(() => expect(recordRow(page, '下午的会挪到几点')?.textContent).toContain(FALLBACK))
  expect(page.doc.querySelector('dialog[open]')).toBeNull()
  noKeyAnywhere(page, key)
  expect(page.errors).toEqual([])
})

test('记了账 10 分钟没会话认领：重新记账、换新钥匙再交一次；同一件最多重试 3 次，之后留在面板', async t => {
  const { f, sessions, dm } = await world(t)
  const shell = fakeShell()
  const rec = keyRecorder()
  let target = null
  // 服务端说这件记了账没人认领、满 10 分钟了（stale）。时间是这一轮的，免得页面按同一个时间只认一次。
  const answer = async (call, real) => {
    await rec.answer(call, real)
    if (!(call.method === 'GET' && call.path === 'duty/dispatch/events') || !target) return null
    const data = await real.clone().json()
    data.events = [...(data.events || []).filter(e => !(e.type === 'duty-unclaimed' && e.itemId === target.itemId)),
      { type: 'duty-unclaimed', itemId: target.itemId, threadKey: target.threadKey, agent: 'claude', routedAt: new Date().toISOString(), stale: true }]
    return { status: 200, data }
  }
  const page = await openPage(t, f, sessions.lin, { shell, answer })
  await startDuty(page)
  await dm('chen', 'lin', '周报模板在哪')
  await vi.waitFor(() => expect(shell.seen.dispatch).toHaveLength(1), { timeout: 10000 })
  target = shell.seen.dispatch[0]
  await vi.waitFor(() => expect(shell.seen.dispatch).toHaveLength(4), { timeout: 20000 })
  await pause(3500)
  expect(shell.seen.dispatch).toHaveLength(4)
  const keys = rec.keys.get(target.itemId)
  expect(keys).toHaveLength(4)
  expect(new Set(keys).size).toBe(4)
  expect(shell.seen.dispatch.map(i => i.itemKey)).toEqual(keys)
  expect(shell.seen.dispatch.every(i => i.itemId === target.itemId && i.threadKey === target.threadKey)).toBe(true)
  await openRecord(page)
  await vi.waitFor(() => expect(recordRow(page, '周报模板在哪')?.textContent).toContain(FALLBACK))
  for (const key of keys) noKeyAnywhere(page, key)
  expect(page.errors).toEqual([])
})

test('本人答复了转给他的事：再问一次 pick、重新记账，按同一个归并键送回原线索', async t => {
  const { f, sessions, dm } = await world(t)
  const shell = fakeShell()
  const rec = keyRecorder()
  let routeCount = 0
  const beforeFetch = call => {
    if (call.method === 'POST' && /^duty\/items\/[^/]+\/route$/.test(call.path) && ++routeCount === 2) {
      return new Response(null, { status: 503 })
    }
  }
  const page = await openPage(t, f, sessions.lin, { shell, answer: rec.answer, beforeFetch })
  const me = principal(PEOPLE.lin)
  await startDuty(page)
  await dm('chen', 'lin', '周三开评审行不行')
  await vi.waitFor(() => expect(shell.seen.dispatch).toHaveLength(1), { timeout: 10000 })
  const first = shell.seen.dispatch[0]
  // 事项会话凭钥匙认领、转本人。
  await f.duty.items.act(me, first.itemId, 'escalate', { agent: 'claude', session: 's-1', ask: '定不定周三', suggest: '周三' }, { key: null, itemKey: first.itemKey })
  const answered = await f.call(sessions.lin, 'POST', `duty/items/${first.itemId}/answer`, { text: '可以，周三' })
  expect(answered.status).toBe(200)
  await vi.waitFor(() => expect(shell.seen.dispatch).toHaveLength(2), { timeout: 10000 })
  const back = shell.seen.dispatch[1]
  expect(shell.seen.pick).toEqual([first.threadKey, first.threadKey, first.threadKey])
  expect(back).toMatchObject({ itemId: first.itemId, threadKey: first.threadKey, agent: 'claude' })
  expect(rec.keys.get(first.itemId)).toHaveLength(2)
  expect(back.itemKey).toBe(rec.keys.get(first.itemId)[1])
  await pause(2500)
  expect(shell.seen.dispatch).toHaveLength(2)
  noKeyAnywhere(page, back.itemKey)
  expect(page.errors).toEqual([])
})

test('分发式按页面所示编号关值守；几秒内点撤回就重新开上、接着取事；关了以后不再取事', async t => {
  const { f, sessions, dm } = await world(t)
  const shell = fakeShell()
  const page = await openPage(t, f, sessions.lin, { shell })
  pill(page).click()
  await vi.waitFor(() => expect(pillLabel(page)).toBe('值守中'))
  const first = page.panel.state.duty.duty.id
  page.$('profile-trigger').click()
  page.$('duty-stop').click()
  await vi.waitFor(() => expect(page.sent('POST', 'duty/stop').map(call => call.body)).toEqual([{ dutyId: first }]))
  await vi.waitFor(() => expect(pillLabel(page)).toBe('值守'))
  expect((await f.duty.get(principal(PEOPLE.lin))).state).toBe('off')
  // 轻提示里有撤回，点了就再开。
  await vi.waitFor(() => expect(page.button('#toast-host', '撤回')).toBeTruthy())
  page.button('#toast-host', '撤回').click()
  await vi.waitFor(() => expect(page.sent('POST', 'duty/dispatch/start')).toHaveLength(2))
  await vi.waitFor(() => expect(pillLabel(page)).toBe('值守中'))
  const second = page.panel.state.duty.duty.id
  expect(second).not.toBe(first)
  await dm('chen', 'lin', '撤回之后来的')
  await vi.waitFor(() => expect(shell.seen.dispatch).toHaveLength(1), { timeout: 10000 })
  // 这回真关。
  page.$('profile-trigger').click()
  page.$('duty-stop').click()
  await vi.waitFor(() => expect(page.sent('POST', 'duty/stop').map(call => call.body)).toEqual([{ dutyId: first }, { dutyId: second }]))
  await vi.waitFor(() => expect(pillLabel(page)).toBe('值守'))
  await pause(1500)
  const polls = page.sent('GET', 'duty/dispatch/events').length
  await dm('xu', 'lin', '关了以后来的')
  await pause(3000)
  expect(shell.seen.pick).toHaveLength(1)
  expect(page.sent('GET', 'duty/dispatch/events').length).toBe(polls)
  expect(page.sent('POST', 'duty/dispatch/stop')).toEqual([])
  expect(page.errors).toEqual([])
})

test('同一个人开着两个面板：只有一个在取事；它关掉以后另一个接上', async t => {
  const { f, sessions, dm } = await world(t)
  const hub = lockHub()
  const shells = { a: fakeShell(), b: fakeShell() }
  const a = await openPage(t, f, sessions.lin, { shell: shells.a, locks: hub.for('a') })
  await startDuty(a)
  const pages = {
    a,
    b: await openPage(t, f, sessions.lin, { shell: shells.b, locks: hub.for('b'), storage: a.window.localStorage }),
  }
  await dm('chen', 'lin', '第一件')
  await vi.waitFor(() => expect(shells.a.seen.dispatch.length + shells.b.seen.dispatch.length).toBe(1), { timeout: 10000 })
  await pause(2500)
  expect(shells.a.seen.pick.length + shells.b.seen.pick.length).toBe(1)
  const holder = shells.a.seen.dispatch.length ? 'a' : 'b', other = holder === 'a' ? 'b' : 'a'
  // 另一个页面一次都没去取。
  expect(pages[other].sent('GET', 'duty/dispatch/events')).toEqual([])
  // 拿着的那个页面关掉。
  await pages[holder].close()
  hub.drop(holder)
  await dm('xu', 'lin', '第二件')
  await vi.waitFor(() => expect(shells[other].seen.dispatch).toHaveLength(1), { timeout: 15000 })
  expect(shells[other].seen.dispatch[0].preview).toBe('第二件')
  expect(shells[holder].seen.dispatch).toHaveLength(1)
  expect(pages[other].errors).toEqual([])
})

test('同一账号在另一台电脑上既不会自动取事，过期的打开按钮也不会接走已开的值守', async t => {
  const { f, sessions, dm } = await world(t)
  const a = fakeShell(), b = fakeShell()
  const owner = await openPage(t, f, sessions.lin, { shell: a })
  const other = await openPage(t, f, sessions.lin, { shell: b })
  expect(pillLabel(other)).toBe('值守')
  await startDuty(owner)
  await startDuty(other)
  expect(other.sent('POST', 'duty/dispatch/start')).toEqual([])
  await dm('chen', 'lin', '留在打开值守的电脑上')
  await vi.waitFor(() => expect(a.seen.dispatch).toHaveLength(1), { timeout: 10000 })
  expect(other.sent('GET', 'duty/dispatch/events')).toEqual([])
  expect(b.seen.pick).toEqual([])
})

test('另一个面板关掉又打开值守后，旧面板点关闭只会刷新到新一班', async t => {
  const { f, sessions } = await world(t)
  const active = await openPage(t, f, sessions.lin, { shell: fakeShell() })
  await startDuty(active)
  const stale = await openPage(t, f, sessions.lin, { shell: fakeShell() })
  expect(stale.sent('GET', 'duty/dispatch/events')).toEqual([])
  const first = stale.panel.state.duty.duty.id
  active.$('duty-stop').click()
  await vi.waitFor(() => expect(pillLabel(active)).toBe('值守'))
  await startDuty(active)
  const second = active.panel.state.duty.duty.id
  expect(second).not.toBe(first)
  expect(stale.panel.state.duty.duty.id).toBe(first)
  stale.$('duty-stop').click()
  await vi.waitFor(() => expect(stale.panel.state.duty.duty.id).toBe(second))
  expect(stale.sent('POST', 'duty/stop').map(call => call.body)).toEqual([{ dutyId: first }])
  expect((await f.duty.get(principal(PEOPLE.lin))).duty).toMatchObject({ id: second, state: 'on' })
  expect(stale.button('#toast-host', '撤回')).toBeUndefined()
})

test('分派请求断网、再遇到 503 时按退避重取事项，网络恢复后只交给 AI 一次', async t => {
  const { f, sessions, dm } = await world(t)
  const shell = fakeShell()
  const routeTimes = []
  const beforeFetch = call => {
    if (call.method !== 'POST' || !/^duty\/items\/[^/]+\/route$/.test(call.path)) return
    routeTimes.push({ at: Date.now(), call })
    if (routeTimes.length === 1) throw new TypeError('offline')
    if (routeTimes.length === 2) return new Response(null, { status: 503 })
  }
  const page = await openPage(t, f, sessions.lin, { shell, beforeFetch })
  await startDuty(page)
  await dm('chen', 'lin', '断网期间来的事项')
  await vi.waitFor(() => expect(routeTimes).toHaveLength(1), { timeout: 10000 })
  await openRecord(page)
  expect(recordRow(page, '断网期间来的事项').querySelector('.duty-dispatch-failure')).toBeNull()
  await vi.waitFor(() => expect(shell.seen.dispatch).toHaveLength(1), { timeout: 10000 })
  expect(routeTimes).toHaveLength(3)
  expect(routeTimes[1].at - routeTimes[0].at).toBeGreaterThanOrEqual(1000)
  expect(routeTimes[2].at - routeTimes[1].at).toBeGreaterThanOrEqual(2000)
  for (let index = 1; index < routeTimes.length; index++) {
    const start = page.calls.indexOf(routeTimes[index - 1].call)
    const end = page.calls.indexOf(routeTimes[index].call)
    expect(page.calls.slice(start + 1, end).some(call => call.path === 'duty/dispatch/events')).toBe(true)
  }
  expect(shell.seen.dispatch[0].preview).toBe('断网期间来的事项')
})

test('记账成功但响应丢失时，按服务端的未认领状态重派', async t => {
  const { f, sessions, dm } = await world(t)
  const shell = fakeShell()
  let routes = 0, sawUnclaimed = false, stale = false
  const answer = async (call, real) => {
    if (call.method === 'POST' && /^duty\/items\/[^/]+\/route$/.test(call.path) && ++routes === 1) {
      expect(real.ok).toBe(true)
      return { status: 503, data: {} }
    }
    if (call.path === 'duty/dispatch/events' && routes === 1) {
      const data = await real.clone().json()
      const unclaimed = data.events?.find(event => event.type === 'duty-unclaimed')
      if (unclaimed) {
        sawUnclaimed = true
        if (stale) {
          unclaimed.stale = true
          return { status: 200, data }
        }
      }
    }
  }
  const page = await openPage(t, f, sessions.lin, { shell, answer })
  await startDuty(page)
  await dm('chen', 'lin', '分派结果没回来')
  await vi.waitFor(() => expect(sawUnclaimed).toBe(true), { timeout: 10000 })
  expect(shell.seen.dispatch).toEqual([])
  expect(page.routes()).toHaveLength(1)
  stale = true
  await vi.waitFor(() => expect(shell.seen.dispatch).toHaveLength(1), { timeout: 10000 })
  expect(page.routes()).toHaveLength(2)
  expect(shell.seen.dispatch[0].preview).toBe('分派结果没回来')
})

// ---- 12-04 第二笔：服务端 84cfb22 之后的配合（Claude 先写，断言不许改） ----
const DEVICE = /^[\x21-\x7e]{1,128}$/
const deviceOf = call => new URLSearchParams(call.query).get('device')

test('开分发式带这台电脑的标识 device，取事件带同一个 device；同一台电脑再打开面板还是同一个', async t => {
  const { f, sessions, dm } = await world(t)
  const shell = fakeShell()
  const page = await openPage(t, f, sessions.lin, { shell })
  await startDuty(page)
  const [start] = page.sent('POST', 'duty/dispatch/start')
  expect(start.body?.device).toMatch(DEVICE)
  const device = start.body.device
  await dm('chen', 'lin', '周报模板在哪')
  await vi.waitFor(() => expect(shell.seen.dispatch).toHaveLength(1), { timeout: 10000 })
  const polls = page.sent('GET', 'duty/dispatch/events')
  expect(polls.length).toBeGreaterThan(0)
  for (const call of polls) expect(deviceOf(call)).toBe(device)
  // 这台电脑上再开一个面板（同一份本地存储）：标识不变。
  const again = await openPage(t, f, sessions.lin, { shell: fakeShell(), storage: page.window.localStorage })
  await page.close()
  await vi.waitFor(() => expect(again.sent('GET', 'duty/dispatch/events').length).toBeGreaterThan(0), { timeout: 10000 })
  expect(deviceOf(again.sent('GET', 'duty/dispatch/events')[0])).toBe(device)
  expect(page.errors).toEqual([])
})

test('值守在另一台电脑上打开后：这台立刻停止取事，状态行显示服务端那句话；在这台点重新开始就接回来', async t => {
  const { f, sessions, dm } = await world(t)
  const shell = fakeShell()
  const page = await openPage(t, f, sessions.lin, { shell })
  await startDuty(page)
  const mine = page.sent('POST', 'duty/dispatch/start')[0].body.device
  await dm('chen', 'lin', '第一件')
  await vi.waitFor(() => expect(shell.seen.dispatch).toHaveLength(1), { timeout: 10000 })
  // 另一台电脑打开了值守。
  await f.duty.dispatchStart(principal(PEOPLE.lin), { device: 'other-computer-01' })
  await vi.waitFor(() => expect(page.$('duty-line').textContent).toContain(dutyTakenOver('zh-CN')), { timeout: 10000 })
  await pause(1500)
  const polls = page.sent('GET', 'duty/dispatch/events').length
  await dm('xu', 'lin', '接管以后来的')
  await pause(3000)
  // 不再取事，也不把新来的交给这台的 AI。
  expect(page.sent('GET', 'duty/dispatch/events').length).toBe(polls)
  expect(shell.seen.pick).toHaveLength(1)
  expect(page.doc.querySelector('dialog[open]')).toBeNull()
  // 在这台重新打开：带这台的标识，接着取事。
  const again = page.button('#duty-line', '重新开始')
  expect(again).toBeTruthy()
  again.click()
  await vi.waitFor(() => expect(page.sent('POST', 'duty/dispatch/start').map(c => c.body?.device)).toEqual([mine, mine]))
  await vi.waitFor(() => expect(shell.seen.dispatch.map(i => i.preview)).toContain('接管以后来的'), { timeout: 10000 })
  expect(page.$('duty-line').textContent).not.toContain(dutyTakenOver('zh-CN'))
  expect(page.errors).toEqual([])
})

test('旧的接管提示只属于被接管的那一班，关掉或另开一班后刷新不会再出现', async t => {
  const { f, sessions } = await world(t)
  const me = principal(PEOPLE.lin)
  const page = await openPage(t, f, sessions.lin, { shell: fakeShell() })
  await startDuty(page)
  const storage = page.window.localStorage
  const { duty: first } = await f.duty.dispatchStart(me, { device: 'other-computer-01' })
  await vi.waitFor(() => expect(page.$('duty-line').textContent).toContain(dutyTakenOver('zh-CN')), { timeout: 10000 })
  await f.duty.dispatchStop(me)
  const off = await openPage(t, f, sessions.lin, { shell: fakeShell(), storage })
  expect(off.panel.state.duty).toMatchObject({ state: 'off', duty: { id: first.id, mode: 'dispatch' } })
  expect(off.$('duty-line').hidden).toBe(true)
  expect(off.$('duty-line').textContent).toBe('')

  const { duty: second } = await f.duty.dispatchStart(me, { device: 'other-computer-01' })
  expect(second.id).not.toBe(first.id)
  const reopened = await openPage(t, f, sessions.lin, { shell: fakeShell(), storage })
  expect(reopened.panel.state.duty).toMatchObject({ state: 'on', duty: { id: second.id } })
  expect(reopened.$('duty-line').textContent).toContain('代回 0')
  expect(reopened.$('duty-line').textContent).not.toContain(dutyTakenOver('zh-CN'))
})

test('交不出去的事：记录页标签写「没交出去」（琥珀的 no 样式），不再写「处理中」', async t => {
  const { f, sessions, dm } = await world(t)
  const shell = fakeShell({ dispatch: () => ({ ok: false, reason: 'failed' }) })
  const page = await openPage(t, f, sessions.lin, { shell })
  await startDuty(page)
  await dm('chen', 'lin', '下午的会挪到几点')
  await vi.waitFor(() => expect(shell.seen.dispatch).toHaveLength(1), { timeout: 10000 })
  await pause(500)
  await openRecord(page)
  await vi.waitFor(() => expect(recordRow(page, '下午的会挪到几点')?.textContent).toContain(FALLBACK))
  const tag = recordRow(page, '下午的会挪到几点').querySelector('.duty-tag')
  expect(tag.textContent).toBe('没交出去')
  expect(tag.classList.contains('no')).toBe(true)
  expect(recordRow(page, '下午的会挪到几点').textContent).not.toContain('处理中')
  expect(page.errors).toEqual([])
})

// ---- 12-04 客户端 9cc7c82：Claude 设成跳过所有确认时，本人确认一次再交（Claude 先写，断言不许改） ----
const WIDE = { ok: false, reason: 'wide_allow_unconfirmed', agent: 'claude', message: '你的 Claude 设成了跳过所有确认，开值守时确认一次才会替你开会话，这件事先留在面板里。' }

test('客户端说「宽放行没确认」：轻提示里问一句「照样开」，点了先 confirmWide 再把那件重新交一次；没点之前不反复问', async t => {
  const { f, sessions, dm } = await world(t)
  let confirmed = false
  const shell = fakeShell({ dispatch: i => confirmed ? { ok: true, agent: i.agent, how: 'new' } : WIDE })
  const confirms = []
  shell.value.duty.confirmWide = async () => { confirms.push(1); confirmed = true; return { ok: true, agent: 'claude' } }
  const rec = keyRecorder()
  const page = await openPage(t, f, sessions.lin, { shell, answer: rec.answer })
  await startDuty(page)
  await dm('chen', 'lin', '周报模板在哪')
  await vi.waitFor(() => expect(shell.seen.dispatch).toHaveLength(1), { timeout: 10000 })
  const itemId = shell.seen.dispatch[0].itemId
  await vi.waitFor(() => expect(page.button('#toast-host', '照样开')).toBeTruthy(), { timeout: 5000 })
  const asked = page.$('toast-host').textContent
  expect(asked).toMatch(/什么都能做/)
  expect(asked).not.toMatch(/bypass|Permissions|wide|allow/i)
  expect(page.doc.querySelector('dialog[open]')).toBeNull()
  await openRecord(page)
  await vi.waitFor(() => expect(recordRow(page, '周报模板在哪')?.textContent).toContain(WIDE.message))
  await dm('xu', 'lin', '下午的会挪到几点')
  await vi.waitFor(() => expect(shell.seen.dispatch).toHaveLength(2), { timeout: 10000 })
  await pause(1000)
  expect([...page.doc.querySelectorAll('#toast-host button')].filter(b => b.textContent.trim() === '照样开')).toHaveLength(1)
  page.button('#toast-host', '照样开').click()
  await vi.waitFor(() => expect(confirms).toHaveLength(1))
  await vi.waitFor(() => expect(shell.seen.dispatch).toHaveLength(4), { timeout: 10000 })
  const again = shell.seen.dispatch.slice(2)
  expect(again.map(i => i.itemId)).toContain(itemId)
  for (const i of again) expect(i.itemKey).toBe(rec.keys.get(i.itemId).at(-1))
  await openRecord(page)
  await vi.waitFor(() => expect(recordRow(page, '周报模板在哪')?.textContent).not.toContain(WIDE.message))
  expect(recordRow(page, '周报模板在哪').querySelector('.duty-tag').textContent).not.toBe('没交出去')
  await pause(2000)
  expect(shell.seen.dispatch).toHaveLength(4)
  expect(confirms).toHaveLength(1)
  expect(page.errors).toEqual([])
})

test('老客户端没有 confirmWide：不问，照旧标「没交出去」并写原因', async t => {
  const { f, sessions, dm } = await world(t)
  const shell = fakeShell({ dispatch: () => WIDE })
  const page = await openPage(t, f, sessions.lin, { shell })
  await startDuty(page)
  await dm('chen', 'lin', '周报模板在哪')
  await vi.waitFor(() => expect(shell.seen.dispatch).toHaveLength(1), { timeout: 10000 })
  await pause(1500)
  expect(page.button('#toast-host', '照样开')).toBeFalsy()
  await openRecord(page)
  await vi.waitFor(() => expect(recordRow(page, '周报模板在哪')?.textContent).toContain(WIDE.message))
  expect(recordRow(page, '周报模板在哪').querySelector('.duty-tag').textContent).toBe('没交出去')
  expect(page.errors).toEqual([])
})

test('桌面端通知系统休眠时立刻停轮询，即使服务端已断连，收到真唤醒通知后也立即恢复取事', async t => {
  const { f, sessions } = await world(t)
  const shell = fakeShell()
  const page = await openPage(t, f, sessions.lin, { shell })
  await startDuty(page)
  await vi.waitFor(() => expect(page.sent('GET', 'duty/dispatch/events').length).toBeGreaterThanOrEqual(1), { timeout: 8000 })

  // 桌面端通知进入睡眠：立刻中止当前轮询，不再发取事请求
  page.window.dispatchEvent(new page.window.CustomEvent('dazi-system-power', { detail: { sleeping: true, reason: 'sleep' } }))
  await new Promise(resolve => setTimeout(resolve, 120))
  const countWhileSleeping = page.sent('GET', 'duty/dispatch/events').length
  await new Promise(resolve => setTimeout(resolve, 1300))
  expect(page.sent('GET', 'duty/dispatch/events').length).toBe(countWhileSleeping)

  // 模拟睡眠期间服务端状态已变为 broken：收到原生亮屏唤醒通知后，应立刻重启轮询去恢复值守
  page.panel.state.duty = { ...page.panel.state.duty, state: 'broken' }
  page.window.dispatchEvent(new page.window.CustomEvent('dazi-system-power', { detail: { sleeping: false, reason: 'screen-wake' } }))
  await vi.waitFor(() => expect(page.sent('GET', 'duty/dispatch/events').length).toBeGreaterThan(countWhileSleeping), { timeout: 8000 })
  expect(page.errors).toEqual([])
})

test('老客户端无原生电源事件时，检测到超过 90 秒的时钟跳跃（暗唤醒）立刻暂停取事，不给服务端假续命', async t => {
  const { f, sessions } = await world(t)
  const shell = fakeShell()
  const page = await openPage(t, f, sessions.lin, { shell })
  await startDuty(page)
  await vi.waitFor(() => expect(page.sent('GET', 'duty/dispatch/events').length).toBeGreaterThanOrEqual(1), { timeout: 8000 })

  // 模拟电脑睡眠 15 分钟后发生短时 DarkWake：Date.now() 向前跳跃 15 分钟
  const realNow = page.window.Date.now.bind(page.window.Date)
  let offset = 0
  page.window.Date.now = () => realNow() + offset
  offset = 15 * 60_000
  const beforeJump = page.sent('GET', 'duty/dispatch/events').length
  await new Promise(resolve => setTimeout(resolve, 1500))
  // 捕获到时钟跳跃后立刻进入暗唤醒观察窗并停掉轮询，不再继续发请求
  expect(page.sent('GET', 'duty/dispatch/events').length).toBeLessThanOrEqual(beforeJump + 1)
  const settledCount = page.sent('GET', 'duty/dispatch/events').length
  await new Promise(resolve => setTimeout(resolve, 1300))
  expect(page.sent('GET', 'duty/dispatch/events').length).toBe(settledCount)
  expect(page.errors).toEqual([])
})
