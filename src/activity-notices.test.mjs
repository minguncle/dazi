// @vitest-environment node
import { createMemoryAccountStore } from '../server/account-store.mjs'
import { FAST_PASSWORD_PARAMS, hashPassword } from '../server/passwords.mjs'
import { expect, test, vi } from 'vitest'
import express from 'express'
import { execFile, spawn, spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createAlerts } from '../server/alerts.mjs'
import { activityNoticesOn, createActivityNotices, createMemoryActivityNoticeStore } from '../server/activity-notices.mjs'
import { createAgentProfiles, createMemoryAgentProfileStore } from '../server/agent-profiles.mjs'
import { createMemoryIdentityStore } from '../server/identity-store.mjs'
import { registerIdentityRoutes } from '../server/identity-routes.mjs'
import { registerProjectSkillRoutes } from '../server/knowledge-base-project-skill-routes.mjs'

const HOUR = 3_600_000, DAY = 24 * HOUR
const WEBHOOK = 'https://hooks.example/events/test-only'
const AGENTS = ['claude', 'codex', 'dsh', 'antigravity']
const zhang = { id: 'zs', name: '张三', enterprise: '示例组织' }

/** An alert channel whose webhook is a fake fetch, and a clock moved by hand. */
// `net.down` throws like a timeout or a dropped connection; `net.refuse` is the bot answering with an error code.
// The channel is set to Chinese (POTLUCK_ALERT_LANG=zh-CN) unless a test says otherwise: the words checked are the Chinese ones.
function setup({ webhook = WEBHOOK, enabled = true, fail = false, store = createMemoryActivityNoticeStore(), clock = { at: Date.parse('2026-11-23T07:20:00Z') }, users = [zhang], burst, burstMs, locale = 'zh-CN', environment = '生产' } = {}) {
  const sent = [], claims = [], logs = [], tried = [], net = { down: fail, refuse: false }
  const fetchFn = async (_url, init) => {
    const text = JSON.parse(init.body).text
    tried.push(text)
    if (net.down) throw new Error('飞书连不上')
    if (net.refuse) return new Response('', { status: 429 })
    sent.push(text)
    return new Response(JSON.stringify({ code: 0 }))
  }
  const alerts = createAlerts({ webhookUrl: webhook, environment, locale, fetchFn, log: () => {} })
  const counted = new Proxy(store, { get: (target, name) => name === 'claim' ? (...args) => { claims.push(args[0]); return target.claim(...args) } : target[name] })
  const identity = { getUser: async id => users.find(u => u.id === id) ?? null }
  const notices = createActivityNotices({ alerts, store: counted, identity, enabled, now: () => clock.at, log: line => logs.push(line), ...(burst ? { burst } : {}), ...(burstMs ? { burstMs } : {}) })
  return { notices, alerts, sent, tried, claims, logs, net, clock, store, advance: ms => { clock.at += ms } }
}

test('the switch is on unless set to off', () => {
  expect([undefined, '', 'on', '1', 'yes'].map(activityNoticesOn)).toEqual([true, true, true, true, true])
  expect(['off', 'OFF', ' off ', 'false', '0', 'no'].map(activityNoticesOn)).toEqual([false, false, false, false, false, false])
})

test('a new colleague is told once, with name, company, entry and time, and that sign-in is not told again as a login', async () => {
  const { notices, sent, advance } = setup()
  await notices.signedIn(zhang, { entry: 'home', created: true })
  expect(sent).toEqual(['【搭伙·生产】新同事加入：张三（示例组织）· 从首页登录 · 11-23 15:20'])
  // The same sign-in seen again, and a login within half a day, add nothing.
  await notices.signedIn(zhang, { entry: 'home', created: true })
  advance(HOUR); await notices.signedIn(zhang, { entry: 'cli' })
  expect(sent).toHaveLength(1)
  advance(12 * HOUR); await notices.signedIn(zhang, { entry: 'cli' })
  expect(sent.at(-1)).toBe('【搭伙·生产】张三 登录了（命令行） · 11-24 04:20')
  // No company: just the name.
  await notices.signedIn({ id: 'ls', name: '李四' }, { entry: 'invite', created: true })
  expect(sent.at(-1)).toBe('【搭伙·生产】新同事加入：李四 · 从邀请链接登录 · 11-24 04:20')
})

test('a login is told at most once in twelve hours per person; a call with no entry is never a login', async () => {
  const { notices, sent, advance } = setup()
  await notices.signedIn(zhang, { entry: 'home' })
  advance(2 * HOUR); await notices.signedIn(zhang, { entry: 'home' })
  advance(9 * HOUR); await notices.signedIn(zhang, { entry: 'cli' })
  expect(sent).toEqual(['【搭伙·生产】张三 登录了（首页） · 11-23 15:20'])
  advance(HOUR); await notices.signedIn(zhang, { entry: 'cli' })
  expect(sent).toEqual(['【搭伙·生产】张三 登录了（首页） · 11-23 15:20', '【搭伙·生产】张三 登录了（命令行） · 11-24 03:20'])
  advance(13 * HOUR); await notices.signedIn(zhang, {}); await notices.signedIn(zhang, { entry: 'web' })
  expect(sent).toHaveLength(2)
})

test('an agent coming on is told the first time and again only after a month; nothing about tokens, links or prompts', async () => {
  const { notices, sent, advance } = setup()
  await notices.connected('zs', 'codex')
  await notices.connected('zs', 'claude')
  advance(29 * DAY); await notices.connected('zs', 'codex', { again: true })
  expect(sent).toEqual(['【搭伙·生产】张三 的 Codex 接上了 · 11-23 15:20', '【搭伙·生产】张三 的 Claude 接上了 · 11-23 15:20'])
  advance(DAY); await notices.connected('zs', 'codex', { again: true })
  expect(sent.at(-1)).toBe('【搭伙·生产】张三 的 Codex 隔了一个多月又接上了 · 12-23 15:20')
  // A token handed out without naming the agent; unknown kinds are the same.
  await notices.connected(zhang, ''); await notices.connected(zhang, 'gpt')
  expect(sent.at(-1)).toBe('【搭伙·生产】张三 用命令行登录接上了搭伙 · 12-23 15:20')
  expect(sent).toHaveLength(4)
  for (const text of sent) expect(text).not.toMatch(/https?:|zyu_|Bearer|\d+\.\d+\.\d+\.\d+/)
})

test('a name cannot carry markup the bot would read, such as mentioning everyone', async () => {
  const { notices, sent } = setup()
  await notices.signedIn({ id: 'x', name: '<at user_id="all">所有人</at>', enterprise: '<b>示例组织</b>' }, { entry: 'home', created: true })
  expect(sent).toHaveLength(1)
  expect(sent[0]).not.toMatch(/[<>]/)
})

test('disabled people and unknown ids are never told', async () => {
  const { notices, sent } = setup({ users: [zhang, { id: 'gone', name: '离职', disabled: true }] })
  await notices.signedIn({ id: 'gone', name: '离职', disabled: true }, { entry: 'home', created: true })
  await notices.connected('gone', 'codex'); await notices.connected('nobody', 'codex')
  expect(sent).toEqual([])
})

test('without a webhook, or with the switch off, nothing is sent and nothing is claimed, so turning it on later still tells', async () => {
  const store = createMemoryActivityNoticeStore(), clock = { at: Date.parse('2026-11-23T07:20:00Z') }
  for (const options of [{ webhook: '' }, { webhook: 'not-a-webhook' }, { enabled: false }]) {
    const { notices, sent, claims } = setup({ ...options, store, clock })
    expect(notices.on).toBe(false)
    await notices.signedIn(zhang, { entry: 'home', created: true })
    await notices.signedIn(zhang, { entry: 'cli' })
    await notices.connected('zs', 'codex')
    expect(sent).toEqual([]); expect(claims).toEqual([])
  }
  const { notices, sent } = setup({ store, clock })
  await notices.signedIn(zhang, { entry: 'home', created: true })
  await notices.connected('zs', 'codex')
  expect(sent).toHaveLength(2)
})

test('two instances on one store tell each thing once', async () => {
  const store = createMemoryActivityNoticeStore(), clock = { at: Date.parse('2026-11-23T07:20:00Z') }
  const a = setup({ store, clock }), b = setup({ store, clock })
  await Promise.all([a.notices.signedIn(zhang, { entry: 'home', created: true }), b.notices.signedIn(zhang, { entry: 'home', created: true })])
  await Promise.all([a.notices.connected('zs', 'codex'), b.notices.connected('zs', 'codex')])
  clock.at += 13 * HOUR
  await Promise.all([a.notices.signedIn(zhang, { entry: 'cli' }), b.notices.signedIn(zhang, { entry: 'cli' })])
  expect([...a.sent, ...b.sent].sort()).toEqual([
    '【搭伙·生产】张三 的 Codex 接上了 · 11-23 15:20',
    '【搭伙·生产】张三 登录了（命令行） · 11-24 04:20',
    '【搭伙·生产】新同事加入：张三（示例组织）· 从首页登录 · 11-23 15:20',
  ].sort())
})

test('a webhook that fails or a store that throws never rejects', async () => {
  const failing = setup({ fail: true })
  await expect(failing.notices.signedIn(zhang, { entry: 'home', created: true })).resolves.toBe('missed')
  const broken = setup({ store: { claim: async () => { throw new Error('库连不上') }, owed: async () => { throw new Error('库连不上') } } })
  await expect(broken.notices.connected('zs', 'codex')).resolves.toBe('missed')
  await expect(broken.notices.signedIn(zhang, { entry: 'cli' })).resolves.toBe('missed')
  await expect(broken.notices.visited('zs')).resolves.toBe('missed')
  expect(broken.sent).toEqual([])
  // A state that cannot be saved is only logged.
  const stuck = setup({ fail: true, store: { claim: async () => true, settle: async () => { throw new Error('库连不上') } } })
  await expect(stuck.notices.connected('zs', 'codex')).resolves.toBe('missed')
  expect(stuck.logs.some(line => line.includes('not saved'))).toBe(true)
})

// The channel's language is the deployment's (POTLUCK_ALERT_LANG), English unless it says otherwise.
test('in English: joinings, sign-ins and agents, with Beijing time; an owed one goes out in the language of the moment, one kept from before as it was', async () => {
  const { notices, sent, net, advance, store } = setup({ locale: 'en', environment: 'production', users: [zhang, { id: 'x', name: '' }] })
  await notices.signedIn(zhang, { entry: 'home', created: true })
  advance(13 * HOUR); await notices.signedIn(zhang, { entry: 'cli' })
  await notices.connected('zs', 'codex')
  await notices.connected(zhang, '')
  await notices.signedIn({ id: 'x', name: '' }, { entry: 'invite', created: true })
  expect(sent.map(text => text.replace(/ · [^·]+$/, ''))).toEqual([
    '[Potluck · production] New colleague: 张三 (示例组织) · signed in from the home page',
    '[Potluck · production] 张三 signed in from the command line',
    "[Potluck · production] 张三's Codex connected",
    '[Potluck · production] 张三 connected to Potluck by signing in on the command line',
    '[Potluck · production] New colleague: A colleague · signed in from an invitation link',
  ])
  expect(sent[0]).toMatch(/ · Nov 23, 3:20\sPM GMT\+8$/)
  // Owed while the channel was down: kept as what happened, so it is said in the channel's language when it goes out.
  net.down = true
  await notices.connected('zs', 'claude')
  const [owed] = await store.owed('zs')
  expect(owed.event).toMatchObject({ type: 'health.event.agentConnected', params: { name: '张三', agent: 'Claude' } })
  expect(owed.body).toBe("[Potluck · production] 张三's Claude connected")
  net.down = false
  const later = setup({ locale: 'zh-CN', store, clock: { at: Date.parse('2026-11-24T08:30:00Z') } })
  await later.notices.visited('zs')
  expect(later.sent).toEqual(['【搭伙·production】张三 的 Claude 接上了 · 11-24 04:20（补发）'])
  // A row from before, with only its words, goes out as it was.
  const old = createMemoryActivityNoticeStore()
  await old.claim('legacy', { kind: 'agent', subject: 'zs', body: '【搭伙·生产】张三 的 Codex 接上了', at: new Date(Date.parse('2026-11-23T07:20:00Z')) })
  const english = setup({ locale: 'en', store: old, clock: { at: Date.parse('2026-11-23T07:40:00Z') } })
  await english.notices.visited('zs')
  expect(english.sent).toEqual([expect.stringMatching(/^【搭伙·生产】张三 的 Codex 接上了 · Nov 23, 3:20\sPM GMT\+8 \(sent late\)$/)])
})

/** Agent cards with arrivals and visits going to the notices; several instances may share the stores. */
function agentsOn(store, notices, clock) {
  return createAgentProfiles({ store, identity: { getUser: async () => null, listUsers: async () => [] }, org: {}, agents: AGENTS, now: () => clock.at,
    arrived: (userId, agent, options) => notices.connected(userId, agent, options), visited: userId => notices.visited(userId) })
}

test('a failed login is let go: it holds no quiet time, is not owed, and the next sign-in is told', async () => {
  const { notices, sent, tried, net, advance } = setup()
  net.refuse = true
  await expect(notices.signedIn(zhang, { entry: 'cli' })).resolves.toBe('missed')
  net.refuse = false
  // Nothing comes of it on a visit; the next sign-in, ten minutes on, is told as itself.
  advance(30 * 60_000); await notices.visited('zs')
  expect(tried).toHaveLength(1)
  await expect(notices.signedIn(zhang, { entry: 'home' })).resolves.toBe('sent')
  expect(sent).toEqual(['【搭伙·生产】张三 登录了（首页） · 11-23 15:50'])
})

test('an agent whose notice did not go out is owed in the store: another instance sends it at the next visit, once, saying when it happened', async () => {
  const store = createMemoryAgentProfileStore(), notes = createMemoryActivityNoticeStore(), clock = { at: Date.parse('2026-11-23T07:20:00Z') }
  const a = setup({ store: notes, clock })
  a.net.down = true
  await agentsOn(store, a.notices, clock).seen('zs', 'codex')
  expect(a.tried).toHaveLength(1)
  // Two other instances, nothing owed in their memory, the person comes by on both at once.
  const b = setup({ store: notes, clock }), c = setup({ store: notes, clock })
  clock.at += 11 * 60_000
  await Promise.all([agentsOn(store, b.notices, clock).seen('zs', 'codex'), agentsOn(store, c.notices, clock).seen('zs', 'codex')])
  expect([...b.sent, ...c.sent]).toEqual(['【搭伙·生产】张三 的 Codex 接上了 · 11-23 15:20（补发）'])
  // Out now: later visits and sign-ins send nothing more.
  clock.at += 11 * 60_000
  await agentsOn(store, b.notices, clock).seen('zs', 'codex')
  await b.notices.signedIn(zhang, {})
  expect([...a.sent, ...b.sent, ...c.sent]).toHaveLength(1)
})

test('an owed notice is tried at most three times, ten minutes apart, then given up and logged', async () => {
  const { notices, tried, net, logs, advance } = setup()
  net.down = true
  await notices.connected('zs', 'codex')
  // Within ten minutes of the last try nothing is tried.
  advance(5 * 60_000); await notices.visited('zs')
  expect(tried).toHaveLength(1)
  advance(5 * 60_000); await notices.visited('zs')
  advance(10 * 60_000); await notices.visited('zs')
  expect(tried).toHaveLength(3)
  expect(logs.some(line => line.includes('given up'))).toBe(true)
  net.down = false
  advance(10 * 60_000); await notices.visited('zs'); await notices.signedIn(zhang, { entry: 'cli' })
  expect(tried.filter(text => text.includes('Codex'))).toHaveLength(3)
})

test('an owed notice more than a day late is given up, not sent', async () => {
  const { notices, sent, tried, net, logs, advance } = setup()
  net.down = true
  await notices.connected('zs', 'codex')
  net.down = false
  advance(DAY); await notices.visited('zs')
  expect(tried).toHaveLength(1)
  expect(sent).toEqual([])
  expect(logs.some(line => line.includes('more than a day late'))).toBe(true)
})

test('one instance says at most 30 in ten minutes; the rest are held back untried, logged, and owed until the window has passed', async () => {
  const users = Array.from({ length: 35 }, (_, i) => ({ id: `u${i}`, name: `同事${i}` }))
  const { notices, alerts, sent, tried, logs, store, advance } = setup({ users })
  const results = await Promise.all(users.map(user => notices.connected(user.id, 'codex')))
  expect(results.filter(r => r === 'sent')).toHaveLength(30)
  expect(results.filter(r => r === 'missed')).toHaveLength(5)
  expect(tried).toHaveLength(30)
  expect(logs.filter(line => line.includes('held back'))).toHaveLength(5)
  // Outage alerts are not held back.
  await expect(alerts.report('ov', 'OV 服务异常', '超时')).resolves.toBe(true)
  // Still within the window: held back again, and that is not a try.
  for (let round = 0; round < 4; round++) { advance(60_000); await notices.visited('u31') }
  expect(tried).toHaveLength(31)
  expect(await store.owed('u31')).toEqual([expect.objectContaining({ kind: 'agent', tries: 0, triedAt: null })])
  advance(6 * 60_000)
  // Something already said gives its place back; the five held back go out when their people come by.
  expect(await Promise.all(users.slice(0, 30).map(user => notices.connected(user.id, 'codex')))).toEqual(Array(30).fill('skipped'))
  await Promise.all(users.slice(30).map(user => notices.visited(user.id)))
  expect(sent.filter(text => text.includes('接上了'))).toHaveLength(35)
  expect(sent.filter(text => text.endsWith('（补发）'))).toHaveLength(5)
})

test('an agent is new when never seen for the person, or not for a month; daily use stays quiet', async () => {
  const { notices, sent, clock, advance } = setup()
  const agents = agentsOn(createMemoryAgentProfileStore(), notices, clock)
  await agents.seen('zs', 'Codex')
  expect(sent).toEqual(['【搭伙·生产】张三 的 Codex 接上了 · 11-23 15:20'])
  // Used every day for six weeks: still the one notice.
  for (let day = 0; day < 42; day++) { advance(DAY); await agents.seen('zs', 'codex') }
  expect(sent).toHaveLength(1)
  // Away for 31 days, then back.
  advance(31 * DAY); await agents.seen('zs', 'codex')
  expect(sent.at(-1)).toMatch(/^【搭伙·生产】张三 的 Codex 隔了一个多月又接上了 · /)
  expect(sent).toHaveLength(2)
  // A new login writes at once, without waiting out the ten minutes, and is quiet when the agent was just seen.
  advance(60_000); await agents.seen('zs', 'codex', { fresh: true })
  expect(sent).toHaveLength(2)
})

test('two instances sharing the stores tell an agent arriving once', async () => {
  const store = createMemoryAgentProfileStore(), notes = createMemoryActivityNoticeStore(), clock = { at: Date.parse('2026-11-23T07:20:00Z') }
  const a = setup({ store: notes, clock }), b = setup({ store: notes, clock })
  const first = agentsOn(store, a.notices, clock), second = agentsOn(store, b.notices, clock)
  await Promise.all([first.seen('zs', 'claude'), second.seen('zs', 'claude')])
  clock.at += 40 * DAY
  await Promise.all([first.seen('zs', 'claude'), second.seen('zs', 'claude')])
  expect([...a.sent, ...b.sent]).toHaveLength(2)
})

test('when nobody listens for arrivals, seeing an agent reads nothing more than before', async () => {
  const store = createMemoryAgentProfileStore(), reads = vi.spyOn(store, 'seenBy')
  const agents = createAgentProfiles({ store, identity: {}, org: {}, agents: AGENTS, now: () => 0 })
  await agents.seen('zs', 'codex')
  expect(reads).not.toHaveBeenCalled()
})

async function listen(t, app) {
  const listener = await new Promise(resolve => { const server = app.listen(0, '127.0.0.1', () => resolve(server)) })
  t.onTestFinished(() => listener.close())
  return `http://127.0.0.1:${listener.address().port}`
}

/** The identity routes as the service registers them, with notices and agent cards wired the same way. */
async function identityServer(t, options = {}) {
  const store = createMemoryIdentityStore(), app = express(), seen = []
  const bed = setup(options)
  const agents = agentsOn(createMemoryAgentProfileStore(), bed.notices, bed.clock)
  const people = { 'sh-zs': { id: 'zs', name: '张三', enterprise: '示例组织' }, 'sh-gone': { id: 'gone', name: '离职' } }
  // Recorded before any route answers: every request, with only what a check needs.
  if (options.asked) app.use((req, _res, next) => { options.asked.push({ path: req.path, agent: req.headers['x-potluck-agent'] ?? null }); next() })
  app.use(express.json())
  const accounts = createMemoryAccountStore({ identity: store })
  registerIdentityRoutes(app, {
    store, accounts, passwordParams: FAST_PASSWORD_PARAMS, policy: { accessible: async () => [] }, projects: async () => [], publicBase: req => `http://${req.get('host')}/api`,
    panelLink: async (_req, userId) => `/app#t=${userId}`,
    notices: bed.notices,
    agentSeen: (userId, agent, opts) => { seen.push([userId, agent, opts ?? null]); return agents.seen(userId, agent, opts) },
    knownAgent: agent => AGENTS.includes(agent),
    ...options.routes,
  })
  const base = `${await listen(t, app)}/api/auth`
  const post = (path, body, headers = {}) => fetch(`${base}/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })
  // Signing in on the home page with the person's local account (made here the first time, the person as they are in
  // the store): a fresh session each time, which every later call of that browser carries.
  const cookies = {}
  const signIn = async (word, entry) => {
    const person = people[word], login = `login-${person.id}`, password = `${person.id}-password`
    if (!await accounts.credentialOf(person.id)) {
      if (!await store.getUser(person.id)) await store.upsertUser(person)
      await accounts.addCredential(person.id, { login })
      await accounts.setPassword(person.id, await hashPassword(password, FAST_PASSWORD_PARAMS))
    }
    const response = await post('login', { login, password, ...(entry ? { entry } : {}) }, { 'Sec-Fetch-Site': 'same-origin' })
    const cookie = response.headers.getSetCookie().map(line => line.split(';')[0]).find(line => line.startsWith('potluck_session='))
    if (cookie) cookies[word] = cookie
    return response
  }
  const as = word => cookies[word] ? { Cookie: cookies[word], 'Sec-Fetch-Site': 'same-origin' } : {}
  return { ...bed, store, accounts, seen, base, post, signIn, as, settle: () => bed.notices.settled() }
}

test('signing in from the home page, approving a command-line login and taking the token each tell the group', async t => {
  const s = await identityServer(t)
  // First time on the home page: one "joined", not also "logged in" (opening the panel right after is the same sign-in).
  expect((await s.signIn('sh-zs')).status).toBe(200)
  expect((await s.post('panel-ticket', {}, s.as('sh-zs'))).status).toBe(200)
  await s.settle()
  expect(s.sent).toEqual(['【搭伙·生产】新同事加入：张三（示例组织）· 从首页登录 · 11-23 15:20'])
  // Half a day later, a command-line login approved in the browser.
  s.advance(13 * HOUR)
  const device = await (await s.post('device', { label: '测试机' }, { 'X-Potluck-Agent': 'codex' })).json()
  expect((await s.post('device/approve', { userCode: device.userCode }, s.as('sh-zs'))).status).toBe(200)
  await s.settle()
  expect(s.sent.at(-1)).toBe('【搭伙·生产】张三 登录了（命令行） · 11-24 04:20')
  // The token goes to Codex: that is Codex coming on.
  const token = await s.post('device/token', { deviceCode: device.deviceCode }, { 'X-Potluck-Agent': 'codex' })
  expect((await token.json()).token).toMatch(/^zyu_/)
  await s.settle()
  expect(s.seen).toEqual([['zs', 'codex', { fresh: true }]])
  expect(s.sent.at(-1)).toBe('【搭伙·生产】张三 的 Codex 接上了 · 11-24 04:20')
  expect(s.sent).toHaveLength(3)
})

test('a token taken without naming the agent is told as the command line coming on, once a month', async t => {
  const s = await identityServer(t)
  await s.signIn('sh-zs')
  for (let i = 0; i < 2; i++) {
    const device = await (await s.post('device', {})).json()
    await s.post('device/approve', { userCode: device.userCode }, s.as('sh-zs'))
    expect((await s.post('device/token', { deviceCode: device.deviceCode })).status).toBe(200)
  }
  await s.settle()
  expect(s.seen).toEqual([])
  expect(s.sent.filter(text => text.includes('接上了'))).toEqual(['【搭伙·生产】张三 用命令行登录接上了搭伙 · 11-23 15:20'])
})

test('every personal-token call naming its agent counts it as seen; without the header, nothing changes', async t => {
  const s = await identityServer(t)
  await s.store.upsertUser({ id: 'zs', name: '张三' })
  const { token } = await s.store.createToken('zs', '测试')
  const me = headers => fetch(`${s.base}/me`, { headers: { Authorization: `Bearer ${token}`, ...headers } })
  const plain = await me({})
  expect(plain.status).toBe(200)
  expect(s.seen).toEqual([])
  expect((await me({ 'X-Potluck-Agent': 'Claude' })).status).toBe(200)
  expect(s.seen).toEqual([['zs', 'claude', null]])
  // A bad token is refused before anything is noted.
  expect((await fetch(`${s.base}/me`, { headers: { Authorization: 'Bearer zyu_bad', 'X-Potluck-Agent': 'codex' } })).status).toBe(401)
  expect(s.seen).toHaveLength(1)
  await s.settle()
  expect(s.sent).toEqual(['【搭伙·生产】张三 的 Claude 接上了 · 11-23 15:20'])
})

test('a webhook that fails, or a notice that throws, leaves the sign-in as it was; a disabled account is refused and not told', async t => {
  const failing = await identityServer(t, { fail: true })
  expect((await failing.signIn('sh-zs')).status).toBe(200)
  const ticket = await failing.post('panel-ticket', {}, failing.as('sh-zs'))
  expect(ticket.status).toBe(200)
  expect(await ticket.json()).toEqual({ url: '/app#t=zs', expiresIn: 120 })
  const throwing = await identityServer(t, { routes: { notices: { signedIn: () => { throw new Error('boom') }, connected: () => Promise.reject(new Error('boom')) } } })
  expect((await throwing.signIn('sh-zs')).status).toBe(200)
  expect((await throwing.post('panel-ticket', {}, throwing.as('sh-zs'))).status).toBe(200)
  const device = await (await throwing.post('device', {})).json()
  expect((await throwing.post('device/approve', { userCode: device.userCode }, throwing.as('sh-zs'))).status).toBe(200)
  expect((await throwing.post('device/token', { deviceCode: device.deviceCode })).status).toBe(200)

  const s = await identityServer(t)
  await s.store.upsertUser({ id: 'gone', name: '离职' }); await s.store.updateUser('gone', { disabled: true })
  // The right password, but the account is switched off: no session, and nothing is said.
  const refused = await s.signIn('sh-gone')
  expect(refused.status).toBe(403)
  expect(refused.headers.getSetCookie()).toEqual([])
  expect((await s.post('panel-ticket', {}, s.as('sh-gone'))).status).toBe(401)
  await s.settle()
  expect(s.sent).toEqual([])
})

test('a new colleague whose joining did not go out is told as joining at their next real sign-in, once', async t => {
  const s = await identityServer(t)
  s.net.down = true
  expect((await s.signIn('sh-zs')).status).toBe(200)
  await s.settle()
  expect(s.tried).toEqual(['【搭伙·生产】新同事加入：张三（示例组织）· 从首页登录 · 11-23 15:20'])
  // Half a day on, a command-line login: the account is no longer new, and the joining is what goes out.
  s.net.down = false
  s.advance(13 * HOUR)
  const device = await (await s.post('device', {})).json()
  expect((await s.post('device/approve', { userCode: device.userCode }, s.as('sh-zs'))).status).toBe(200)
  await s.settle()
  expect(s.sent).toEqual(['【搭伙·生产】新同事加入：张三（示例组织）· 从首页登录 · 11-23 15:20（补发）'])
  // From then on, sign-ins are sign-ins.
  s.advance(13 * HOUR)
  await s.signIn('sh-zs')
  await s.settle()
  expect(s.sent).toEqual(['【搭伙·生产】新同事加入：张三（示例组织）· 从首页登录 · 11-23 15:20（补发）', '【搭伙·生产】张三 登录了（首页） · 11-24 17:20'])
})

test('someone who has been here all along is never told as a new colleague', async t => {
  const s = await identityServer(t)
  // An account made long before notices existed: nothing about it in the notice store.
  await s.store.upsertUser({ id: 'zs', name: '张三', enterprise: '示例组织' })
  const get = s.store.getUser.bind(s.store)
  s.store.getUser = async id => { const user = await get(id); return user && { ...user, createdAt: new Date('2025-01-01T00:00:00Z') } }
  await s.signIn('sh-zs')
  s.advance(DAY)
  await s.signIn('sh-zs')
  await s.settle()
  expect(s.sent).toEqual(['【搭伙·生产】张三 登录了（首页） · 11-23 15:20', '【搭伙·生产】张三 登录了（首页） · 11-24 15:20'])
})

/** The Skill API behind its authentication, with three kinds of caller. */
async function skillServer(t, agents) {
  const app = express()
  const principals = { 'Bearer user': { kind: 'user', id: 'zs', name: '张三', role: 'member' }, 'Bearer system': { kind: 'system', id: 'sys1', name: '示例检索', role: 'member' }, 'Bearer project': { kind: 'project', id: 'p1', name: '项目凭证', role: 'member' } }
  const who = async (_id, auth) => { if (!principals[auth]) throw Object.assign(new Error('denied'), { statusCode: 401 }); return { project: { id: 'p1' }, members: [], principal: principals[auth] } }
  const memory = { spaces: async () => [], recall: async () => ({ memories: [] }) }
  registerProjectSkillRoutes(app, { access: { resolve: who, authenticate: who, assertCurrent: async () => {}, publicScope: s => ({ libraries: s.members }) }, context: {}, memory, agents })
  const base = `${await listen(t, app)}/api/kb-projects/p1/skill-api`
  return (path, auth, headers = {}, body) => fetch(`${base}/${path}`, { method: body ? 'POST' : 'GET', headers: { Authorization: auth, 'Content-Type': 'application/json', ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) })
}

test('any Skill call on a personal token naming its agent counts it as seen; systems, project credentials and no header do not', async t => {
  const agents = { seen: vi.fn(async () => {}) }
  const call = await skillServer(t, agents)
  expect((await call('libraries', 'Bearer user', { 'X-Potluck-Agent': 'codex' })).status).toBe(200)
  expect(agents.seen.mock.calls).toEqual([['zs', 'codex']])
  for (const auth of ['Bearer system', 'Bearer project']) expect((await call('libraries', auth, { 'X-Potluck-Agent': 'codex' })).status).toBe(200)
  expect((await call('libraries', 'Bearer user')).status).toBe(200)
  expect((await call('libraries', 'Bearer nobody', { 'X-Potluck-Agent': 'codex' })).status).toBe(401)
  expect(agents.seen).toHaveBeenCalledTimes(1)
})

test('an older Skill without the header is seen through the recall it already makes, as before', async t => {
  const agents = { seen: vi.fn(async () => {}) }
  const call = await skillServer(t, agents)
  const recalled = await call('context/memories/recall', 'Bearer user', {}, { query: '提示词', agent: 'claude' })
  expect(recalled.status).toBe(200)
  expect(agents.seen.mock.calls).toEqual([['zs', 'claude']])
})

test('noting the agent never fails the call, whether it throws or rejects', async t => {
  for (const seen of [() => { throw new Error('boom') }, async () => { throw new Error('boom') }]) {
    const call = await skillServer(t, { seen })
    expect((await call('libraries', 'Bearer user', { 'X-Potluck-Agent': 'codex' })).status).toBe(200)
  }
})

const python = ['python3', 'python'].find(cmd => spawnSync(cmd, ['--version']).status === 0)
const vault = join(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'skill-assets', 'potluck.py')
// Whatever runs these tests may itself be an agent; each run below says which agent it is, or none.
const agentFree = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:CLAUDE|CODEX_|ANTIGRAVITY_|DSH_)/.test(key)))

test.skipIf(!python)('the Skill names its agent on every request and nothing more; with no agent it sends no header', async t => {
  const asked = []
  const s = await identityServer(t, { asked })
  const base = s.base.slice(0, -"/auth".length)
  const home = await mkdtemp(join(tmpdir(), 'potluck-home-'))
  t.onTestFinished(() => rm(home, { recursive: true, force: true }))
  const env = { ...agentFree(), POTLUCK_HOME: home, POTLUCK_TOKEN: '', POTLUCK_PROJECT: '', POTLUCK_URL: '' }

  const child = spawn(python, [vault, 'login', '--url', base, '--no-browser', '--label', '测试机'], { env: { ...env, CODEX_THREAD_ID: 'thread-1' } })
  let stderr = ''
  const code = await new Promise((resolve, reject) => {
    child.stderr.on('data', d => { stderr += d; const m = /验证码：([A-Z0-9]{4}-[A-Z0-9]{4})/.exec(stderr); if (m) resolve(m[1]) })
    child.on('exit', () => reject(new Error(stderr)))
  })
  // The person opens the link, signs in there (for the command line) and approves.
  expect((await s.signIn('sh-zs', 'cli')).status).toBe(200)
  expect((await s.post('device/approve', { userCode: code }, s.as('sh-zs'))).status).toBe(200)
  expect(await new Promise(resolve => child.on('exit', resolve)), stderr).toBe(0)
  await promisify(execFile)(python, [vault, 'whoami'], { env: { ...env, CODEX_THREAD_ID: 'thread-1' }, encoding: 'utf8' })
  expect(asked.length).toBeGreaterThanOrEqual(3)
  // The approval (and the sign-in before it) is the browser's, not the Skill's.
  expect(asked.filter(r => !['/api/auth/device/approve', '/api/auth/login'].includes(r.path) && r.agent !== 'codex')).toEqual([])
  expect(asked.map(r => r.path)).toEqual(expect.arrayContaining(['/api/auth/device', '/api/auth/device/token', '/api/auth/me']))
  await s.settle()
  expect(s.sent).toEqual(['【搭伙·生产】新同事加入：张三（示例组织）· 从命令行登录 · 11-23 15:20', '【搭伙·生产】张三 的 Codex 接上了 · 11-23 15:20'])

  // Not in any agent: the same commands carry no header at all.
  asked.length = 0
  await promisify(execFile)(python, [vault, 'whoami'], { env, encoding: 'utf8' })
  expect(asked).toEqual([{ path: '/api/auth/me', agent: null }])
}, 60000)
