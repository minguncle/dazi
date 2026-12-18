// @vitest-environment node
// 常驻提醒（口径第 32 条）：没开值守时，群里被 @、派给我、等你定，面板开着也留一张点掉才收的提醒。
// 真的页面跑在 JSDOM 里，后面是装在内存里的整套搭子（src/panel-open-fixture.mjs）。
// 验：前台在看别的会话时弹、后台照旧发系统通知也留一张、正看着那个群不弹（窗口没焦点但露在屏幕上也算在看）、窄屏回到
// 列表算没在看、开着值守不弹（本群不值守照弹）、在别处看过自动收、同一个群只留一张并换内容（处理掉一样就换回剩下那样）、
// 同群挂着旧的等你定时新 @ 写自己那句、点一下打开那个群并收掉、点 × 只收不打开（× 上按回车也不打开）、会话过期收掉、
// 客户端说它自己常驻或这一类静默时网页不另弹（原先那张也收掉）。
import { openPanelDom, runPanelScript } from './test/panel-dom.mjs'
import { expect, test, vi } from 'vitest'
import { VirtualConsole } from 'jsdom'
import { randomUUID } from 'node:crypto'
import { openPanelFixture, PANEL } from './panel-open-fixture.mjs'

const PEOPLE = { alex: { id: 'u-alex', name: 'Alex' }, wang: { id: 'u-wang', name: '王小明' }, xian: { id: 'u-xian', name: '陈小安' } }
const A = { kind: 'user', id: PEOPLE.alex.id, name: PEOPLE.alex.name }
const W = { kind: 'user', id: PEOPLE.wang.id, name: PEOPLE.wang.name }
const X = { kind: 'user', id: PEOPLE.xian.id, name: PEOPLE.xian.name }
vi.setConfig({ testTimeout: 30000 })
const waitFor = (fn, o) => vi.waitFor(fn, { timeout: 8000, interval: 20, ...o })

/** 设计群：Alex 让他的 AI 在群里 @陈小安（收在右侧那一道），另有一个不相干的群给小旭「正在看别的会话」用。 */
async function world(t) {
  const f = await openPanelFixture({ people: PEOPLE })
  t.onTestFinished(f.close)
  // 三个人都在网页登录过，才是搭子里的人。
  await f.webSignIn('alex'); await f.webSignIn('wang')
  const session = (await f.webSignIn('xian')).session
  const { group: { id } } = await f.groups.create(A, { name: '设计协作', memberIds: [W.id, X.id] })
  const { group: { id: other } } = await f.groups.create(W, { name: '搭子开发', memberIds: [X.id] })
  await f.groups.send(W, other, { body: '早', requestId: randomUUID() }, 'human')
  const at = (await f.groups.send(A, id, { body: '@陈小安 三号 12 篇设计终稿已分好可发', say: '设计终稿已分好', fromAgent: 'antigravity', mentions: [X.id], requestId: randomUUID() }, 'agent')).message
  expect(at.lane).toBe('side')
  return { f, id, other, session, at }
}

/** 真的页面。shell 扮搭子客户端的桥接（window.__zhiyuanShell）。 */
async function openPage(t, f, session, { shell = null } = {}) {
  const url = `${f.origin}${PANEL}/app`
  const virtualConsole = new VirtualConsole()
  virtualConsole.on('jsdomError', error => { if (!/navigation/i.test(String(error?.message))) console.error(error) })
  const dom = openPanelDom(t.onTestFinished, await (await fetch(url, { headers: { 'Accept-Language': 'zh-CN' } })).text(), { url, runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole }, { settleMs: 450 })
  const { window } = dom
  const errors = [], notes = []
  window.addEventListener('error', event => errors.push(String(event.error?.message || event.message)))
  window.HTMLDialogElement.prototype.showModal ??= function () { this.open = true }
  window.HTMLDialogElement.prototype.close ??= function () { this.open = false }
  window.CSS ??= { escape: value => String(value).replace(/["\\]/g, '\\$&') }
  window.Element.prototype.scrollIntoView = function () {}
  window.Element.prototype.scrollTo = function () {}
  if (shell) window.__zhiyuanShell = shell
  // JSDOM 不排版，offsetParent 一律是空；这里当「没藏起来的就摆在屏幕上」（窄屏回列表时对话区是藏着的）。
  Object.defineProperty(window.HTMLElement.prototype, 'offsetParent', { configurable: true, get() { return this.isConnected && !this.closest('[hidden]') ? this.parentElement : null } })
  window.fetch = (path, init) => fetch(new URL(path, url), init)
  window.sessionStorage.setItem('dazi-panel-session', session)
  const script = window.document.querySelector('script[nonce]').textContent
  runPanelScript(dom, script.replace('  start()\n})()', '  Object.assign(window, { __panel: { state, openGroup, openLaneReader, notifyArrivals, gate } })\n  start()\n})()'))
  const doc = window.document, $ = id => doc.getElementById(id)
  await waitFor(() => expect($('app').hidden).toBe(false), { timeout: 8000 })
  await waitFor(() => expect(window.__panel.state.groupsOn).toBe(true))
  // 系统通知：记下发了什么（网页开着、本人在别处时才发）。
  window.Notification = class { constructor(title, o) { notes.push({ title, body: o?.body }) } close() {} }
  window.Notification.permission = 'granted'
  let focused = true, hidden = false
  doc.hasFocus = () => focused
  Object.defineProperty(doc, 'hidden', { configurable: true, get: () => hidden })
  const setFocus = on => { focused = on; window.dispatchEvent(new window.Event(on ? 'focus' : 'blur')) }
  // 切到后台（别的标签页、最小化）：页面藏起来，也没焦点。
  const setHidden = on => { hidden = on; focused = !on; doc.dispatchEvent(new window.Event('visibilitychange')) }
  const reminds = () => [...doc.querySelectorAll('.remind-toast')]
  const group = gid => window.__panel.state.groups.find(g => g.id === gid)
  // 把群列表里某个群的数改一改，再跑一次「新来了什么」；before 是这个群上一次看到的数（没写的照现在的算），别的群都当没变。
  const counts = g => ({ unread: g.unread, calls: g.calls, mentions: g.mentions, openForMe: g.openForMe })
  const arrive = (gid, before, patch = {}) => {
    const was = new Map(window.__panel.state.groups.map(g => [g.id, counts(g)]))
    was.set(gid, { ...counts(group(gid)), ...before })
    Object.assign(group(gid), patch)
    window.__panel.notifyArrivals([], [], was)
  }
  return { window, doc, $, errors, notes, setFocus, setHidden, reminds, group, arrive, panel: window.__panel }
}

test('前台正看着别的会话：AI 发的 @ 也在右下角留一张提醒，写清哪个群、@ 了你、谁说了什么，不发系统通知', async t => {
  const { f, id, other, session } = await world(t)
  const page = await openPage(t, f, session)
  await page.panel.openGroup(other)
  expect(page.group(id).mentions).toBe(1)
  expect(page.group(id).remind).toMatchObject({ kind: 'mention', from: 'Alex' })
  page.arrive(id, { mentions: 0 })
  const [card] = page.reminds()
  expect(page.reminds()).toHaveLength(1)
  expect(card.parentElement.id).toBe('remind-host')
  expect(card.querySelector('.remind-toast-head strong').textContent).toBe('设计协作')
  expect(card.querySelector('.remind-toast-kind').textContent).toBe('@ 了你')
  expect(card.querySelector('.remind-toast-body').textContent).toContain('Alex：')
  expect(card.querySelector('.remind-toast-body').textContent).toContain('三号 12 篇设计终稿已分好可发')
  expect(card.getAttribute('role')).toBe('button')
  expect(page.notes).toEqual([])
  // 不会自己消失：过了普通提醒的几秒还在。
  await new Promise(resolve => setTimeout(resolve, 3600))
  expect(page.reminds()).toHaveLength(1)
  expect(card.isConnected).toBe(true)
  expect(page.errors).toEqual([])
})

test('点提醒打开那个群并收掉；点 × 只收掉，不打开', async t => {
  const { f, id, other, session } = await world(t)
  const page = await openPage(t, f, session)
  await page.panel.openGroup(other)
  page.arrive(id, { mentions: 0 })
  page.reminds()[0].querySelector('.remind-toast-x').click()
  await waitFor(() => expect(page.reminds()).toHaveLength(0))
  expect(page.panel.state.current).toBe(`group:${other}`)
  page.arrive(id, { mentions: 0 })
  expect(page.reminds()).toHaveLength(1)
  page.reminds()[0].click()
  await waitFor(() => expect(page.panel.state.current).toBe(`group:${id}`))
  await waitFor(() => expect(page.reminds()).toHaveLength(0))
  expect(page.errors).toEqual([])
})

test('面板在后台：照旧发系统通知，同时留一张提醒等本人回来；正看着那个群回到前台就收掉', async t => {
  const { f, id, session } = await world(t)
  const page = await openPage(t, f, session)
  await page.panel.openGroup(id)
  page.setHidden(true)
  page.arrive(id, { mentions: 0 }, { mentions: 1 })
  expect(page.notes).toEqual([{ title: '设计协作 · 有人 @ 你', body: expect.stringContaining('三号 12 篇设计终稿已分好可发') }])
  expect(page.reminds()).toHaveLength(1)
  page.setHidden(false)
  await waitFor(() => expect(page.reminds()).toHaveLength(0))
  expect(page.errors).toEqual([])
})

test('正在前台看着那个群：不弹（和现在一样）；窗口没焦点但还露在屏幕上也算看着（这时那个群照旧会被标已读）', async t => {
  const { f, id, session } = await world(t)
  const page = await openPage(t, f, session)
  await page.panel.openGroup(id)
  page.arrive(id, { mentions: 0 }, { mentions: 1 })
  expect(page.reminds()).toHaveLength(0)
  expect(page.notes).toEqual([])
  page.setFocus(false)
  page.arrive(id, { mentions: 0 }, { mentions: 1 })
  expect(page.reminds()).toHaveLength(0)
  expect(page.errors).toEqual([])
})

test('窄屏打开过那个群又回到列表：对话区藏着，不算在看，照弹', async t => {
  const { f, id, session } = await world(t)
  const page = await openPage(t, f, session)
  await page.panel.openGroup(id)
  page.doc.querySelector('.main').hidden = true
  page.arrive(id, { mentions: 0 }, { mentions: 1 })
  expect(page.reminds()).toHaveLength(1)
  expect(page.errors).toEqual([])
})

test('开着值守不弹；这个群设了「本群不值守」照弹', async t => {
  const { f, id, other, session } = await world(t)
  const page = await openPage(t, f, session)
  await page.panel.openGroup(other)
  page.panel.state.dutyOff = false
  page.panel.state.duty = { state: 'on', duty: { agent: 'claude' }, counts: {}, watchGroups: [], excludeGroups: [] }
  page.arrive(id, { mentions: 0 })
  expect(page.reminds()).toHaveLength(0)
  page.panel.state.duty = { ...page.panel.state.duty, excludeGroups: [id] }
  page.arrive(id, { mentions: 0 })
  expect(page.reminds()).toHaveLength(1)
  expect(page.errors).toEqual([])
})

test('在别处看过（@我 清零）就自己收掉；同一个群来了新的只留一张、换成新内容', async t => {
  const { f, id, other, session, at } = await world(t)
  const page = await openPage(t, f, session)
  await page.panel.openGroup(other)
  page.arrive(id, { mentions: 0 })
  expect(page.reminds()).toHaveLength(1)
  // 同一个群又来一件派给我的活：还是一张，标成派给你一件事，正文换成新的。
  page.arrive(id, { mentions: 1, openForMe: 0 }, { openForMe: 1, remind: { kind: 'task', key: 't9', from: '王小明', snippet: '帮看一下三号的封面' } })
  expect(page.reminds()).toHaveLength(1)
  expect(page.reminds()[0].querySelector('.remind-toast-kind').textContent).toBe('派给你一件事')
  expect(page.reminds()[0].querySelector('.remind-toast-body').textContent).toBe('王小明：帮看一下三号的封面')
  // 活在别处做完了，@ 还没看：还是那张，换回 @ 那一句，点了去 @ 那条。
  page.arrive(id, { mentions: 1, openForMe: 1 }, { openForMe: 0, remind: { kind: 'mention', key: 'm1', from: 'Alex', snippet: '三号 12 篇设计终稿已分好可发' } })
  expect(page.reminds()).toHaveLength(1)
  expect(page.reminds()[0].querySelector('.remind-toast-kind').textContent).toBe('@ 了你')
  expect(page.reminds()[0].querySelector('.remind-toast-body').textContent).toBe('Alex：三号 12 篇设计终稿已分好可发')
  // @ 也在别处读掉了（服务端真记成已读，下一次刷新也是 0）：收掉。
  await f.groups.update(X, id, 'read', { seq: at.seq }, 'human')
  page.arrive(id, { mentions: 1, openForMe: 0 }, { mentions: 0, remind: null })
  await waitFor(() => expect(page.reminds()).toHaveLength(0))
  expect(page.errors).toEqual([])
})

test('等你定标红「等你定」；派给我的活只要本人打开了那个群就算看到、收掉', async t => {
  const { f, id, other, session } = await world(t)
  const page = await openPage(t, f, session)
  await page.panel.openGroup(other)
  page.arrive(id, { calls: 0 }, { calls: 1, remind: { kind: 'call', key: 'c3', from: '你的 Claude', snippet: '现在发还是攒到晚上？' } })
  const [card] = page.reminds()
  expect(card.classList.contains('is-calls')).toBe(true)
  expect(card.querySelector('.remind-toast-kind').textContent).toBe('等你定')
  expect(card.querySelector('.remind-toast-body').textContent).toBe('你的 Claude：现在发还是攒到晚上？')
  card.querySelector('.remind-toast-x').click()
  await waitFor(() => expect(page.reminds()).toHaveLength(0))
  page.arrive(id, { openForMe: 0 }, { calls: 0, openForMe: 1, remind: { kind: 'task', key: 't2', from: '王小明', snippet: '帮看一下三号的封面' } })
  expect(page.reminds()[0].querySelector('.remind-toast-kind').textContent).toBe('派给你一件事')
  await page.panel.openGroup(id)
  await waitFor(() => expect(page.reminds()).toHaveLength(0))
  expect(page.errors).toEqual([])
})

test('同群还挂着一件旧的等你定，又有人 @：卡片写 @ 那一句，不拿旧的等你定的话和位置；点了打开这个群', async t => {
  const { f, id, other, session } = await world(t)
  const page = await openPage(t, f, session)
  await page.panel.openGroup(other)
  page.arrive(id, { calls: 1, mentions: 0 }, { calls: 1, mentions: 1, remind: { kind: 'call', key: 'c3', from: '你的 Claude', snippet: '现在发还是攒到晚上？', thread: 'nope', messageId: 'nope' } })
  const [card] = page.reminds()
  expect(card.querySelector('.remind-toast-kind').textContent).toBe('@ 了你')
  expect(card.querySelector('.remind-toast-body').textContent).not.toContain('攒到晚上')
  card.click()
  await waitFor(() => expect(page.panel.state.current).toBe(`group:${id}`))
  await waitFor(() => expect(page.reminds()).toHaveLength(0))
  expect(page.errors).toEqual([])
})

test('会话过期：登录遮罩出来时常驻提醒一起收掉；× 上按回车只收不打开', async t => {
  const { f, id, other, session } = await world(t)
  const page = await openPage(t, f, session)
  await page.panel.openGroup(other)
  page.arrive(id, { mentions: 0 })
  const x = page.reminds()[0].querySelector('.remind-toast-x')
  x.dispatchEvent(new page.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  expect(page.panel.state.current).toBe(`group:${other}`)
  expect(page.reminds()).toHaveLength(1)
  page.panel.gate('面板会话已过期，请重新打开。')
  // 当场拿掉，不放退场动画；失效前发出的群列表请求迟到回来，也不在登录页上再挂一张。
  expect(page.reminds()).toHaveLength(0)
  page.arrive(id, { mentions: 0 })
  expect(page.reminds()).toHaveLength(0)
  expect(page.errors).toEqual([])
})

test('同一次刷新来了 @ 和派给我：各用各的话；@ 处理掉以后剩下派给我，不拿 @ 的正文；开着「只看任务」不算在看', async t => {
  const { f, id, other, session } = await world(t)
  const page = await openPage(t, f, session)
  await page.panel.openGroup(other)
  const oldCall = { kind: 'call', key: 'c3', from: '你的 Claude', snippet: '现在发还是攒到晚上？' }
  page.arrive(id, { calls: 1, mentions: 0, openForMe: 0 }, { calls: 1, openForMe: 1, remind: oldCall })
  const card = () => page.reminds()[0]
  expect(card().querySelector('.remind-toast-kind').textContent).toBe('@ 了你')
  page.arrive(id, { calls: 1, mentions: 1, openForMe: 1 }, { mentions: 0 })
  expect(page.reminds()).toHaveLength(1)
  expect(card().querySelector('.remind-toast-kind').textContent).toBe('派给你一件事')
  expect(card().querySelector('.remind-toast-body').textContent).toBe('有新任务派给你，点开查看')
  // 正看着这个群、但切到「只看任务」：普通的 @ 不在眼前，面板也不标已读，照弹。
  await page.panel.openGroup(id)
  page.panel.state.groupViewFilter = 'tasks'
  page.arrive(id, { mentions: 0 }, { mentions: 1, remind: null })
  expect(page.reminds().filter(n => !n.classList.contains('is-leaving'))).toHaveLength(1)
  // 客户端读到的「正看着」和这里同一个口径。
  expect(page.window.__zhiyuanLookingAt(id)).toBe(false)
  page.panel.state.groupViewFilter = 'all'
  expect(page.window.__zhiyuanLookingAt(id)).toBe(true)
  expect(page.window.__zhiyuanLookingAt(other)).toBe(false)
  expect(page.errors).toEqual([])
})

test('悬浮条关着、客户端只把 @ 设成静默：同一次来的派给我照弹', async t => {
  const { f, id, other, session } = await world(t)
  const page = await openPage(t, f, session, { shell: { holdsReminds: false, remindQuiet: kind => kind === 'mentions' } })
  await page.panel.openGroup(other)
  page.arrive(id, { mentions: 0, openForMe: 0 }, { openForMe: 1, remind: null })
  expect(page.reminds()).toHaveLength(1)
  expect(page.reminds()[0].querySelector('.remind-toast-kind').textContent).toBe('派给你一件事')
  expect(page.errors).toEqual([])
})

test('搭子客户端说它的悬浮条会常驻（holdsReminds）：网页不另弹；老客户端没说，网页照弹', async t => {
  const { f, id, other, session } = await world(t)
  const page = await openPage(t, f, session, { shell: { holdsReminds: true } })
  await page.panel.openGroup(other)
  page.arrive(id, { mentions: 0 })
  expect(page.reminds()).toHaveLength(0)
  const shell = { holdsReminds: false, remindQuiet: kind => kind === 'mentions' }
  const quiet = await openPage(t, f, session, { shell })
  await quiet.panel.openGroup(other)
  // 悬浮条关着、客户端里 @ 这一类设成静默：网页也不弹；等你定没静默，照弹。
  quiet.arrive(id, { mentions: 0 })
  expect(quiet.reminds()).toHaveLength(0)
  quiet.arrive(id, { calls: 0 }, { calls: 1 })
  expect(quiet.reminds()).toHaveLength(1)
  // 悬浮条又打开了：这个群再来新的，交给悬浮条，网页原先那张也收掉。
  shell.holdsReminds = true
  quiet.arrive(id, { calls: 1 }, { calls: 2 })
  await waitFor(() => expect(quiet.reminds()).toHaveLength(0))
  const old = await openPage(t, f, session, { shell: {} })
  await old.panel.openGroup(other)
  old.arrive(id, { mentions: 0 })
  expect(old.reminds()).toHaveLength(1)
  expect(page.errors).toEqual([])
  expect(quiet.errors).toEqual([])
  expect(old.errors).toEqual([])
})

test('settings keeps Esc inside editors and returns to the previous tab on Esc or the settings button', async t => {
  const { f, session } = await world(t)
  const { window, $, doc, errors } = await openPage(t, f, session)
  const active = id => $(id).classList.contains('on')
  const esc = el => el.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  $('tab-directory').click()
  $('settings-trigger').click()
  expect(active('settings')).toBe(true)
  const editor = doc.createElement('textarea')
  $('settings').append(editor)
  esc(editor)
  expect(active('settings')).toBe(true)
  editor.remove()
  esc(doc.body)
  expect(active('directory')).toBe(true)
  $('settings-trigger').click()
  expect(active('settings')).toBe(true)
  $('settings-trigger').click()
  expect(active('directory')).toBe(true)
  expect(errors).toEqual([])
})

test('a person named in a group can take and release follow-up and reply to the sender from the thread', async t => {
  const { f, id, at, session } = await world(t)
  const page = await openPage(t, f, session)
  await page.panel.openGroup(id)
  page.panel.openLaneReader(id, at.thread)
  const button = name => [...page.$('lane-reader-messages').querySelectorAll('button')].find(el => el.textContent === name)
  expect(page.$('lane-reader').open).toBe(true)
  expect(page.$('lane-reader-reply').textContent).toContain(A.name)
  button('我来跟').click()
  await waitFor(() => expect(button('放手')).toBeDefined())
  const status = async () => (await f.groups.detail(X, id, { peek: '1' })).lineAcks[at.thread][A.id + '|antigravity']
  expect((await status()).claims[X.id].seq).toBe(at.seq)
  button('放手').click()
  await waitFor(() => expect(button('我来跟')).toBeDefined())
  expect((await status()).released[X.id].seq).toBe(at.seq)
  page.$('lane-reader-reply').click()
  expect(page.$('lane-reader').open).toBe(false)
  expect(page.errors).toEqual([])
})
