// @vitest-environment node
// The desktop client signs in through the system browser: a device login of kind 'client', approved by the person in
// their own browser (signed in there with their local account), handed a one-time panel link (never a personal
// token). The welcome page (/client) and the panel keep the session in the client's own storage so reopening the
// client needs no new sign-in.
import { expect, test, vi } from 'vitest'
import express from 'express'
import { JSDOM, VirtualConsole } from 'jsdom'
import { readFile } from 'node:fs/promises'
import { createMemoryIdentityStore, CLIENT_LOGIN_TTL_MS } from '../server/identity-store.mjs'
import { createRateWindow, registerIdentityRoutes } from '../server/identity-routes.mjs'
import { renderHomePage, sendHomePage } from '../server/home-page.mjs'
import { usesRouteOwnedSkillAuth } from '../server/platform-management-auth.mjs'
import { createMemoryAccountStore } from '../server/account-store.mjs'
import { FAST_PASSWORD_PARAMS } from '../server/passwords.mjs'
import { localBrowsers } from './test/web-session.mjs'
import { panelTemplate, t } from './test/i18n.mjs'

const people = { 'sh-wang': { id: 'u1', name: '王小明', enterprise: '示例组织' } }

async function app(t, store, extra = {}) {
  const server = express(), links = [], told = [], accounts = createMemoryAccountStore({ identity: store })
  registerIdentityRoutes(server, {
    store, accounts, passwordParams: FAST_PASSWORD_PARAMS,
    projects: async () => [{ id: 'p1', name: '示例咖啡', client: '示例咖啡' }],
    publicBase: () => 'https://dazi.test/api',
    panelLink: async (_req, userId) => { links.push(userId); return `https://dazi.test/app#t=ticket-${links.length}` },
    notices: { connected: async (...args) => { told.push(['connected', ...args]) }, signedIn: async (...args) => { told.push(['signedIn', ...args]) } },
    ...extra,
  })
  const listener = await new Promise(resolve => { const s = server.listen(0, '127.0.0.1', () => resolve(s)) })
  t.onTestFinished(() => listener.close())
  const base = `http://127.0.0.1:${listener.address().port}/api`
  // `sh` names whose browser the call comes from: signed in there with that person's local account (a word nobody has is a browser not signed in).
  const browsers = localBrowsers({ store, accounts, base, people })
  // A browser that reads Chinese, as the words these tests check are the Chinese ones (docs/i18n.md).
  const call = async (method, path, { body, sh, ip } = {}) => {
    const response = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', 'Accept-Language': 'zh-CN,zh;q=0.9', ...(sh ? await browsers.as(sh) : {}), ...(ip ? { 'X-Real-IP': ip } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    return { status: response.status, data: await response.json().catch(() => null) }
  }
  return { call, links, told }
}

test('the device-login addresses are public on the own domain, as the command line already needs them to be', () => {
  for (const path of ['/api/auth/device', '/api/auth/device/approve', '/api/auth/device/token', '/api/auth/login', '/api/auth/client-login', '/api/auth/client-login/token']) expect(usesRouteOwnedSkillAuth(path)).toBe(true)
})

test('a client device login: five minutes, approved in the browser, then one panel link and never a personal token', async t => {
  // Polls are spaced by the server's wall clock (sooner than the interval is slow_down). A real wait let a clock set
  // back in between, as Docker's VM clock is corrected, make a poll look too soon; so the clock is moved here instead.
  // Only Date is faked: the server and fetch run on real timers.
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-27T10:00:00Z') })
  t.onTestFinished(() => vi.useRealTimers())
  const store = createMemoryIdentityStore(), { call, links, told } = await app(t, store)
  const started = await call('POST', '/auth/device', { body: { label: '搭子桌面客户端', kind: 'client' } })
  expect(started.status).toBe(201)
  expect(started.data).toMatchObject({ expiresIn: 300, interval: 3 })
  expect(started.data.deviceCode).toMatch(/^zyd_/)
  expect(started.data.userCode).toMatch(/^[BCDFGHJKLMNPQRSTVWXZ2-9]{4}-[BCDFGHJKLMNPQRSTVWXZ2-9]{4}$/)
  expect(started.data.verificationUri).toBe(`https://dazi.test/api/auth/login?code=${started.data.userCode}`)
  // Not approved yet: nothing is handed out, and the browser card is told what kind of login this is.
  const waiting = await call('POST', '/auth/device/token', { body: { deviceCode: started.data.deviceCode } })
  expect(waiting).toEqual({ status: 202, data: { status: 'pending' } })
  expect((await call('GET', `/auth/device?code=${started.data.userCode}`)).data).toMatchObject({ userCode: started.data.userCode, kind: 'client', label: '搭子桌面客户端' })
  expect(links).toEqual([])
  // Only the person, signed in, can approve; nothing approves it on its own.
  expect((await call('POST', '/auth/device/approve', { body: { userCode: started.data.userCode } })).status).toBe(401)
  expect((await call('POST', '/auth/device/approve', { body: { userCode: started.data.userCode }, sh: 'sh-wang' })).data).toEqual({ approved: true, kind: 'client', user: { id: 'u1', name: '王小明' } })
  vi.advanceTimersByTime(2600)
  const done = await call('POST', '/auth/device/token', { body: { deviceCode: started.data.deviceCode } })
  expect(done).toEqual({ status: 200, data: { status: 'approved', url: 'https://dazi.test/app#t=ticket-1', expiresIn: 120 } })
  expect(links).toEqual(['u1'])
  // No personal token was made, and nobody was told an AI assistant came on.
  expect(await store.listTokens('u1')).toEqual([])
  expect(told.filter(([kind]) => kind === 'connected')).toEqual([])
  // The sign-in in the browser and the approval both count as signing in on the web, never as the command line.
  expect(told.filter(([kind]) => kind === 'signedIn').map(([, user, how]) => [user.id, how.entry])).toEqual([['u1', 'home'], ['u1', 'home']])
  // The link is handed out once.
  vi.advanceTimersByTime(2600)
  expect(await call('POST', '/auth/device/token', { body: { deviceCode: started.data.deviceCode } })).toEqual({ status: 410, data: { status: 'consumed' } })
  expect(links).toEqual(['u1'])
}, 30_000)

test('without a kind, or with any other, it is the command-line login it always was', async t => {
  const store = createMemoryIdentityStore(), { call, links, told } = await app(t, store)
  for (const body of [{ label: 'Claude Code' }, { label: 'Claude Code', kind: 'cli' }, { label: 'Claude Code', kind: 'something-else' }, {}]) {
    const started = await call('POST', '/auth/device', { body })
    expect(started.status).toBe(201)
    expect(started.data).toMatchObject({ expiresIn: 600, interval: 3 })
    expect((await call('GET', `/auth/device?code=${started.data.userCode}`)).data).toMatchObject({ kind: 'cli', label: body.label ?? '命令行登录' })
  }
  const started = await call('POST', '/auth/device', { body: { label: 'Claude Code' } })
  expect((await call('POST', '/auth/device/approve', { body: { userCode: started.data.userCode }, sh: 'sh-wang' })).data).toMatchObject({ approved: true, kind: 'cli' })
  const done = await call('POST', '/auth/device/token', { body: { deviceCode: started.data.deviceCode } })
  expect(done.status).toBe(200)
  expect(done.data).toMatchObject({ status: 'approved', user: { id: 'u1', name: '王小明' } })
  expect(done.data.token).toMatch(/^zyu_/)
  expect(done.data.url).toBeUndefined()
  expect(links).toEqual([])
  expect(await store.listTokens('u1')).toHaveLength(1)
  expect(told.filter(([kind]) => kind === 'connected')).toHaveLength(1)
  // Unknown fields are still refused.
  expect((await call('POST', '/auth/device', { body: { label: 'x', extra: 1 } })).status).toBe(400)
})

test('a client device login runs out after five minutes, a command-line one after ten; an account switched off gets no link', async () => {
  vi.useFakeTimers({ now: new Date('2026-11-25T10:00:00Z') })
  try {
    const store = createMemoryIdentityStore()
    await store.upsertUser({ id: 'u1', name: '甲' })
    const client = await store.createDevice({ kind: 'client' }), cli = await store.createDevice({})
    expect([client.expiresIn, cli.expiresIn]).toEqual([300, 600])
    // Made with no name of its own (the routes always give one, in the language of whoever started it): the default
    // language's words, as nobody said another.
    expect(await store.describeDevice(client.userCode)).toMatchObject({ kind: 'client', label: t('en', 'auth.device.label.client') })
    expect(await store.describeDevice(cli.userCode)).toMatchObject({ kind: 'cli', label: t('en', 'auth.device.label.cli') })
    expect((await store.describeDevice(client.userCode)).label).toBe('Dazi desktop client')
    vi.advanceTimersByTime(5 * 60 * 1000 + 1000)
    expect(await store.pollDevice(client.deviceCode)).toEqual({ status: 'expired' })
    expect(await store.describeDevice(client.userCode)).toBeNull()
    await expect(store.approveDevice(client.userCode, 'u1')).rejects.toMatchObject({ statusCode: 404 })
    expect(await store.pollDevice(cli.deviceCode)).toEqual({ status: 'pending' })
    // Approved and polled: the store hands back who it is, and no token.
    const next = await store.createDevice({ kind: 'client' })
    expect(await store.approveDevice(next.userCode, 'u1')).toEqual({ approved: true, kind: 'client' })
    const done = await store.pollDevice(next.deviceCode)
    expect(done).toEqual({ status: 'approved', kind: 'client', user: expect.objectContaining({ id: 'u1' }) })
    expect(await store.listTokens('u1')).toEqual([])
    vi.advanceTimersByTime(3000)
    expect(await store.pollDevice(next.deviceCode)).toEqual({ status: 'consumed' })
  } finally { vi.useRealTimers() }
})

test('an account switched off between approval and the next poll is refused, and the approval is spent', async t => {
  const store = createMemoryIdentityStore(), { call, links } = await app(t, store)
  const started = await call('POST', '/auth/device', { body: { kind: 'client' } })
  await call('POST', '/auth/device/approve', { body: { userCode: started.data.userCode }, sh: 'sh-wang' })
  await store.updateUser('u1', { disabled: true })
  expect((await call('POST', '/auth/device/token', { body: { deviceCode: started.data.deviceCode } })).status).toBe(403)
  expect(links).toEqual([])
})

test('a client device login is not started where there is no panel to open', async t => {
  const store = createMemoryIdentityStore(), { call } = await app(t, store, { panelLink: undefined })
  expect((await call('POST', '/auth/device', { body: { kind: 'client' } })).status).toBe(503)
  expect((await call('POST', '/auth/device', { body: {} })).status).toBe(201)
})

test('each source address may start and poll only so many device logins a minute', async t => {
  const store = createMemoryIdentityStore(), { call } = await app(t, store, { deviceLimits: { create: 3, poll: 4 } })
  const made = []
  for (let i = 0; i < 3; i++) made.push(await call('POST', '/auth/device', { body: {}, ip: '203.0.113.7' }))
  expect(made.map(r => r.status)).toEqual([201, 201, 201])
  const refused = await call('POST', '/auth/device', { body: {}, ip: '203.0.113.7' })
  expect(refused).toEqual({ status: 429, data: { error: '登录请求太频繁，请一分钟后再试', code: 'DEVICE_RATE_LIMITED' } })
  // Someone else is not held back by it.
  expect((await call('POST', '/auth/device', { body: {}, ip: '203.0.113.8' })).status).toBe(201)
  // Polling too often is answered as slow_down, which the command line and the welcome page both take as "wait longer".
  const polls = []
  for (let i = 0; i < 5; i++) polls.push(await call('POST', '/auth/device/token', { body: { deviceCode: made[0].data.deviceCode }, ip: '203.0.113.7' }))
  expect(polls.map(r => r.status)).toEqual([202, 202, 202, 202, 429])
  expect(polls[4].data).toMatchObject({ status: 'slow_down' })
  expect((await call('POST', '/auth/device/token', { body: { deviceCode: made[0].data.deviceCode }, ip: '203.0.113.8' })).status).toBe(202)
})

test('the count starts again when the window has passed, and never grows without bound', () => {
  let at = 0
  const may = createRateWindow({ limit: 2, windowMs: 1000, now: () => at, maxKeys: 3 })
  expect([may('a'), may('a'), may('a')]).toEqual([true, true, false])
  at = 1000
  expect(may('a')).toBe(true)
  for (const key of ['b', 'c', 'd', 'e']) expect(may(key)).toBe(true)
  expect(may('e')).toBe(true)
})

// ---- signing in through the browser with a return to this machine ----
const STATE = 'client-made-state-0123456789abcdefghijklmnop', OTHER_STATE = 'another-clients-state-0123456789abcdefghij'

test('a browser that is signed in is handed a one-time code for the client\'s state; code and state together open the panel, once', async t => {
  const store = createMemoryIdentityStore(), { call, links, told } = await app(t, store)
  // Only someone signed in gets a code.
  expect((await call('POST', '/auth/client-login', { body: { state: STATE, port: 50123 } })).status).toBe(401)
  expect((await call('POST', '/auth/client-login', { body: { state: STATE, port: 50123 }, sh: 'forged' })).status).toBe(401)
  const issued = await call('POST', '/auth/client-login', { body: { state: STATE, port: 50123 }, sh: 'sh-wang' })
  expect(issued.status).toBe(200)
  expect(Object.keys(issued.data).sort()).toEqual(['code', 'expiresIn'])
  expect(issued.data.code).toMatch(/^zyl_[A-Za-z0-9_-]{43}$/)
  expect(issued.data.expiresIn).toBe(120)
  expect(links).toEqual([])
  // The code alone is worth nothing: another state, no state, or a wrong code all get the same answer, and do not use it up.
  const gone = { status: 410, data: { error: '这次登录已失效，再点一次登录', code: 'CLIENT_LOGIN_EXPIRED' } }
  for (const body of [{ code: issued.data.code, state: OTHER_STATE }, { code: issued.data.code, state: 'short' }, { code: issued.data.code }, { code: 'zyl_' + 'x'.repeat(43), state: STATE }, { state: STATE }, { code: 7, state: STATE }]) {
    expect(await call('POST', '/auth/client-login/token', { body })).toEqual(gone)
  }
  expect(links).toEqual([])
  // With the state it was made for: a panel link, no credential of any other kind.
  const done = await call('POST', '/auth/client-login/token', { body: { code: issued.data.code, state: STATE } })
  expect(done).toEqual({ status: 200, data: { url: 'https://dazi.test/app#t=ticket-1', expiresIn: 120 } })
  expect(links).toEqual(['u1'])
  // Once.
  expect(await call('POST', '/auth/client-login/token', { body: { code: issued.data.code, state: STATE } })).toEqual(gone)
  expect(links).toEqual(['u1'])
  // No personal token, nobody told an AI assistant came on; it counts as signing in on the web (the sign-in, then the code).
  expect(await store.listTokens('u1')).toEqual([])
  expect(told.filter(([kind]) => kind === 'connected')).toEqual([])
  expect(told.filter(([kind]) => kind === 'signedIn').map(([, user, how]) => [user.id, how.entry])).toEqual([['u1', 'home'], ['u1', 'home']])
  // It cannot be turned into a device login either: not polled for a personal token, not found or approved by a user code.
  const again = await call('POST', '/auth/client-login', { body: { state: STATE, port: 50123 }, sh: 'sh-wang' })
  for (const deviceCode of [again.data.code, `loopback\u0000${again.data.code}\u0000${STATE}`]) expect((await call('POST', '/auth/device/token', { body: { deviceCode } })).status).toBe(404)
  expect(await store.listTokens('u1')).toEqual([])
})

test('a code is made only for a state and a port such as a client sends, and no address is ever taken from the request', async t => {
  const store = createMemoryIdentityStore(), { call } = await app(t, store)
  for (const body of [{ state: 'too-short', port: 50123 }, { state: STATE + '!', port: 50123 }, { state: 'x'.repeat(129), port: 50123 }, { state: STATE, port: 80 }, { state: STATE, port: 65536 },
    { state: STATE, port: '50123' }, { state: STATE, port: 50123.5 }, { state: STATE }, { port: 50123 }, { state: STATE, port: 50123, host: 'evil.example' }, { state: STATE, port: 50123, redirect: 'https://evil.example/' }]) {
    expect((await call('POST', '/auth/client-login', { body, sh: 'sh-wang' })).status, JSON.stringify(body)).toBe(400)
  }
  // What comes back is a code and how long it lasts: never an address to go to.
  expect(Object.keys((await call('POST', '/auth/client-login', { body: { state: STATE, port: 1024 }, sh: 'sh-wang' })).data).sort()).toEqual(['code', 'expiresIn'])
})

test('a code runs out after two minutes, and one made for an account since switched off opens nothing', async t => {
  const store = createMemoryIdentityStore()
  await store.upsertUser({ id: 'u1', name: '甲' })
  vi.useFakeTimers({ now: new Date('2026-11-26T10:00:00Z') })
  try {
    expect(CLIENT_LOGIN_TTL_MS).toBe(120_000)
    const late = await store.createClientLogin('u1', STATE)
    vi.advanceTimersByTime(CLIENT_LOGIN_TTL_MS + 1)
    expect(await store.redeemClientLogin(late.code, STATE)).toBeNull()
    const fine = await store.createClientLogin('u1', STATE)
    vi.advanceTimersByTime(CLIENT_LOGIN_TTL_MS - 1000)
    expect(await store.redeemClientLogin(fine.code, OTHER_STATE)).toBeNull()
    expect(await store.redeemClientLogin(fine.code, STATE)).toMatchObject({ id: 'u1' })
    expect(await store.redeemClientLogin(fine.code, STATE)).toBeNull()
  } finally { vi.useRealTimers() }
  const { call, links } = await app(t, store)
  const issued = await call('POST', '/auth/client-login', { body: { state: STATE, port: 50123 }, sh: 'sh-wang' })
  await store.updateUser('u1', { disabled: true })
  expect((await call('POST', '/auth/client-login/token', { body: { code: issued.data.code, state: STATE } })).status).toBe(410)
  expect(links).toEqual([])
})

test('codes are held to the same limits as device logins, and there are none where there is no panel to open', async t => {
  const store = createMemoryIdentityStore(), { call } = await app(t, store, { deviceLimits: { create: 2, poll: 3 } })
  const body = { state: STATE, port: 50123 }
  expect((await call('POST', '/auth/client-login', { body, sh: 'sh-wang', ip: '203.0.113.7' })).status).toBe(200)
  expect((await call('POST', '/auth/client-login', { body, sh: 'sh-wang', ip: '203.0.113.7' })).status).toBe(200)
  expect(await call('POST', '/auth/client-login', { body, sh: 'sh-wang', ip: '203.0.113.7' })).toEqual({ status: 429, data: { error: '登录请求太频繁，请一分钟后再试', code: 'DEVICE_RATE_LIMITED' } })
  expect((await call('POST', '/auth/client-login', { body, sh: 'sh-wang', ip: '203.0.113.8' })).status).toBe(200)
  const tries = []
  for (let i = 0; i < 4; i++) tries.push((await call('POST', '/auth/client-login/token', { body: { code: 'zyl_guess', state: STATE }, ip: '203.0.113.7' })).status)
  expect(tries).toEqual([410, 410, 410, 429])
  const bare = await app(t, createMemoryIdentityStore(), { panelLink: undefined })
  expect((await bare.call('POST', '/auth/client-login', { body, sh: 'sh-wang' })).status).toBe(404)
  expect((await bare.call('POST', '/auth/client-login/token', { body: { code: 'zyl_guess', state: STATE } })).status).toBe(404)
})

test('the client\'s page is told where the sign-in page is, and the page may go back to this machine', async () => {
  const config = html => JSON.parse(/<script[^>]*id="zyLogin"[^>]*>([\s\S]*?)<\/script>/.exec(html)[1])
  const url = 'https://dazi.test/api/auth/login'
  expect(config(await renderHomePage({ nonce: 'n', client: true, login, clientLoginUrl: url })).clientLoginUrl).toBe(url)
  // The ordinary home page has no use for it.
  expect(config(await renderHomePage({ nonce: 'n', login, clientLoginUrl: url }))).not.toHaveProperty('clientLoginUrl')
  // Nothing in the page's policy stops the browser going on to http://127.0.0.1:<port> (no navigate-to; form-action is about forms).
  const headers = {}
  await sendHomePage({ set: values => Object.assign(headers, values), send: () => {} }, { login })
  expect(headers['Content-Security-Policy']).not.toMatch(/navigate-to/)
})

// ---- the welcome page (/client) and the sign-in cards ----
const login = { oidc: null, signup: { enabled: false } }
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve)) }
const DEVICE = { deviceCode: 'zyd_fixture-device-code-0123456789', userCode: 'BCDF-2345', verificationUri: 'https://dazi.example/api/auth/login?code=BCDF-2345', expiresIn: 300, interval: 3 }
const USER = { id: 'u1', name: '王小明', isAdmin: false }

/**
 * The home page in JSDOM, against a stand-in for the server: `signedIn` says whether this browser's session cookie is
 * good (a right password, 'right-password', signs it in). Timers of a second or more are held in `timers` and run by
 * hand; navigations JSDOM cannot do are counted.
 */
async function home({ url = 'https://dazi.example/client', client = true, shell, signedIn = false, tokens = [], kept = null, device = () => json(DEVICE, 201), redeem = null, clientLoginUrl = 'https://dazi.example/api/auth/login', stored = null, routes = {}, locale = 'zh-CN' } = {}) {
  const html = await renderHomePage({ nonce: 'n', client, login, clientLoginUrl, locale })
  const navigations = [], virtualConsole = new VirtualConsole()
  virtualConsole.on('jsdomError', error => { if (/navigation/i.test(error.message)) navigations.push(error.message) })
  const dom = new JSDOM(html, { url, runScripts: 'outside-only', virtualConsole })
  const { window } = dom, timers = [], requests = [], server = { signedIn }
  // Only the waits of a second or more are held (the poll); JSDOM's own zero-delay work is let through.
  const realSetTimeout = window.setTimeout.bind(window)
  window.setTimeout = (fn, ms, ...rest) => { if (!(ms >= 1000)) return realSetTimeout(fn, ms, ...rest); timers.push(fn); return -timers.length }
  window.clearTimeout = () => {}
  if (kept) window.localStorage.setItem('dazi-panel-session', kept)
  if (stored) for (const [key, value] of Object.entries(stored)) window.sessionStorage.setItem(key, JSON.stringify(value))
  if (shell) window.__zhiyuanShell = shell
  window.fetch = vi.fn(async (path, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null
    requests.push({ path, body, credentials: init.credentials, headers: { ...(init.headers || {}) } })
    if (routes[path]) return routes[path](body, server)
    if (path === '/api/auth/session') return server.signedIn ? json({ user: USER }) : json({ error: '请先登录搭子', code: 'SIGN_IN_NEEDED' }, 401)
    if (path === '/api/auth/logout') { server.signedIn = false; return json({ ok: true }) }
    if (path === '/api/auth/login') {
      if (body.password !== 'right-password') return json({ error: '登录名或密码不对', code: 'LOGIN_FAILED' }, 401)
      server.signedIn = true
      return json({ user: USER })
    }
    if (path === '/api/auth/device' && init.method === 'POST') return device()
    if (path === '/api/auth/device/token') return tokens.shift()?.() ?? json({ status: 'pending' }, 202)
    if (path === '/api/auth/client-login/token' && redeem) return redeem()
    if (String(path).startsWith('/api/auth/device?')) return json({ userCode: 'BCDF-2345', label: '搭子桌面客户端', kind: new URL(path, url).searchParams.get('code') === 'BCDF-2345' ? 'client' : 'cli' })
    throw new Error(`unexpected request ${path}`)
  })
  const script = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].map(match => match[1]).find(text => text.includes('function signIn'))
  window.eval(script)
  // What the page set going for its own animations is not what these tests step through.
  await flush()
  timers.length = 0
  const $ = id => window.document.getElementById(id)
  const tick = async () => { const fn = timers.shift(); fn?.(); await flush() }
  // Types into the sign-in form on the card and sends it.
  const signInWith = async (name, password) => {
    $('loginName').value = name; $('loginPassword').value = password
    $('loginForm').dispatchEvent(new window.Event('submit', { cancelable: true })); await flush()
  }
  const paths = () => requests.map(r => r.path)
  return { window, document: window.document, $, requests, paths, server, timers, tick, navigations, html, signInWith, close: () => window.close() }
}

test('in a client that can open the system browser, 登录 asks for a client device login, shows the code, and goes in once approved', async t => {
  const opened = []
  const p = await home({ shell: { openSignIn: vi.fn(async url => { opened.push(url) }) }, tokens: [
    () => json({ status: 'pending' }, 202), () => json({ status: 'slow_down' }, 202), () => json({ status: 'slow_down', error: '请求太频繁' }, 429),
    () => json({ status: 'approved', url: 'https://dazi.example/client#t=one-time', expiresIn: 120 }),
  ] }); t.onTestFinished(p.close)
  expect(p.$('clientGo').textContent).toBe('登录')
  // The mark the client reads: signing in here is the person's to do in their browser, not the client's to press.
  expect(p.document.documentElement.getAttribute('data-client-login')).toBe('browser')
  p.$('clientGo').click(); await flush()
  expect(p.requests.map(r => ({ path: r.path, body: r.body }))).toEqual([{ path: '/api/auth/device', body: { label: '搭子桌面客户端', kind: 'client' } }])
  expect(opened).toEqual([DEVICE.verificationUri])
  const wait = p.$('clientWait')
  expect(wait.querySelector('.client-title').textContent).toBe('去浏览器里点一下确认')
  expect(wait.querySelector('.client-sub').textContent).toBe('已在浏览器里打开登录页，在那里点一下确认。')
  expect(wait.querySelector('.client-code-note').textContent).toBe('浏览器里的验证码和这个一样才确认。')
  // Welcome, waiting and timed out all sit in one area of a set height, so the card does not jump between them.
  expect(wait.parentElement.className).toBe('client-lower')
  expect(p.$('clientGo').parentElement).toBe(wait.parentElement)
  expect(p.html).toMatch(/\.client-lower \{ min-height: \d+px;/)
  expect(p.$('clientCode').textContent).toBe('BCDF-2345')
  expect([...wait.querySelectorAll('button')].map(b => b.textContent)).toEqual(['重新打开浏览器', '在这里登录'])
  expect(p.$('clientGo').hidden).toBe(true)
  expect(p.$('clientTitle').hidden).toBe(true)
  expect(p.$('sheet').hidden).toBe(true)
  // The device code stays in memory: not in the address, not in either storage, not anywhere on the page.
  expect(p.window.location.href).toBe('https://dazi.example/client')
  expect(JSON.stringify([{ ...p.window.localStorage }, { ...p.window.sessionStorage }])).not.toContain('zyd_')
  expect(p.document.documentElement.outerHTML).not.toContain(DEVICE.deviceCode)
  p.$('clientReopen').click(); await flush()
  expect(opened).toEqual([DEVICE.verificationUri, DEVICE.verificationUri])
  // pending, slow_down (twice, once as a 429), then approved: the page moves to the link it was handed.
  for (let i = 0; i < 4; i++) await p.tick()
  expect(p.paths().slice(1)).toEqual(Array(4).fill('/api/auth/device/token'))
  expect(p.requests[1].body).toEqual({ deviceCode: DEVICE.deviceCode })
  expect(p.window.location.hash).toBe('#t=one-time')
  expect(p.timers).toHaveLength(0)
})

test('when the login runs out the welcome card comes back with its button and says so', async t => {
  const p = await home({ shell: { openSignIn: async () => {} }, tokens: [() => json({ status: 'expired' }, 410)] }); t.onTestFinished(p.close)
  p.$('clientGo').click(); await flush()
  expect(p.$('clientWait')).not.toBeNull()
  await p.tick()
  expect(p.$('clientWait')).toBeNull()
  expect(p.$('clientMsg').textContent).toBe('登录超时了，再点一次登录')
  expect(p.$('clientGo').hidden).toBe(false)
  expect(p.$('clientGo').disabled).toBe(false)
  expect(p.$('clientTitle').hidden).toBe(false)
  expect(p.timers).toHaveLength(0)
})

test('在这里登录 stops waiting, signs out whoever this window still holds, and only then asks for the login name and password', async t => {
  const p = await home({ shell: { openSignIn: async () => {} }, signedIn: true,
    routes: { '/api/auth/panel-ticket': () => json({ url: 'https://dazi.example/client#t=from-form', expiresIn: 120 }) } }); t.onTestFinished(p.close)
  p.$('clientGo').click(); await flush()
  p.$('clientHere').click(); await flush()
  expect(p.$('clientWait')).toBeNull()
  // The one held in this window is signed out first: who signs in is who types the password now.
  expect(p.paths().slice(1)).toEqual(['/api/auth/logout'])
  expect(p.server.signedIn).toBe(false)
  expect(p.$('sheetCard').querySelector('h2').textContent).toBe('登录搭子客户端')
  expect(p.$('loginForm')).not.toBeNull()
  // A wrong password says so and stays; the right one opens the panel with a link the client can keep.
  await p.signInWith('wang', 'wrong')
  expect(p.$('msg').textContent).toBe('登录名或密码不对')
  expect(p.window.location.hash).toBe('')
  await p.signInWith('wang', 'right-password')
  expect(p.paths().slice(-2)).toEqual(['/api/auth/login', '/api/auth/panel-ticket'])
  expect(p.requests.at(-2).body).toEqual({ login: 'wang', password: 'right-password', entry: 'home' })
  expect(p.window.location.hash).toBe('#t=from-form')
  // The poll that was waiting does nothing more.
  const before = p.requests.length
  await p.tick()
  expect(p.requests).toHaveLength(before)
})

// The client's WebView may still hold a session: the account from before the person changed accounts. It is never
// used to sign in on its own: who signs in is who confirms in the browser.
test('a session the client window still holds is not used: 登录 always goes through the system browser', async t => {
  const openSignIn = vi.fn(async () => {})
  const p = await home({ shell: { openSignIn }, signedIn: true }); t.onTestFinished(p.close)
  // Opening the page signs nobody in and asks nothing.
  expect(p.requests).toEqual([])
  expect(p.navigations).toEqual([])
  p.$('clientGo').click(); await flush()
  expect(p.paths()).toEqual(['/api/auth/device'])
  expect(openSignIn).toHaveBeenCalledWith(DEVICE.verificationUri)
  expect(p.$('clientWait')).not.toBeNull()
  expect(p.window.location.hash).toBe('')
})

test('a client that cannot open the browser, or a login that cannot be started, says so and leaves 在这里登录 for the person to choose', async t => {
  const refused = await home({ shell: { openSignIn: async () => { throw new Error('refused') } } }); t.onTestFinished(refused.close)
  refused.$('clientGo').click(); await flush()
  expect(refused.$('clientWait')).toBeNull()
  expect(refused.$('clientMsg').textContent).toBe('没能打开浏览器，再点一次登录')
  expect(refused.$('clientGo').disabled).toBe(false)
  expect(refused.timers).toHaveLength(0)
  // Nothing is signed in behind the person's back: the form comes only when they press for it.
  expect(refused.paths()).toEqual(['/api/auth/device'])
  refused.$('clientHereIdle').click(); await flush()
  expect(refused.paths()).toEqual(['/api/auth/device', '/api/auth/logout'])
  expect(refused.$('loginForm')).not.toBeNull()
  expect(refused.$('clientAlt')).toBeNull()
  const limited = await home({ shell: { openSignIn: vi.fn(async () => {}) }, device: () => json({ error: '登录请求太频繁，请一分钟后再试' }, 429) }); t.onTestFinished(limited.close)
  limited.$('clientGo').click(); await flush()
  expect(limited.window.__zhiyuanShell.openSignIn).not.toHaveBeenCalled()
  expect(limited.$('clientMsg').textContent).toBe('登录请求太频繁，请一分钟后再试')
  expect(limited.$('clientHereIdle').textContent).toBe('在这里登录')
  // Pressing 登录 again starts over, without a second way out piling up.
  limited.$('clientGo').click(); await flush()
  expect(limited.document.querySelectorAll('#clientHereIdle')).toHaveLength(1)
})

test('an older client, or a browser opening /client, signs in on the page itself, after signing out whoever was there', async t => {
  for (const shell of [undefined, {}, { openSignIn: 'not a function' }]) {
    const p = await home({ shell, signedIn: true }); t.onTestFinished(p.close)
    expect(p.$('clientGo').textContent).toBe('登录')
    expect(p.document.documentElement.hasAttribute('data-client-login')).toBe(false)
    p.$('clientGo').click(); await flush()
    expect(p.paths()).toEqual(['/api/auth/logout'])
    expect(p.$('loginForm')).not.toBeNull()
  }
  // The shell only counts on the client's own page: on the ordinary home page 登录 is the page's own sign-in, and a
  // browser already signed in goes straight into the panel.
  const web = await home({ url: 'https://dazi.example/', client: false, shell: { openSignIn: vi.fn() }, signedIn: true }); t.onTestFinished(web.close)
  web.document.querySelector('.js-login:not(#clientGo)').click(); await flush()
  expect(web.paths()).toEqual(['/api/auth/session'])
  expect(web.navigations).toHaveLength(1)
})

test('reopened with a kept session the welcome page goes straight to /app; with none it stays, so there is no going back and forth', async t => {
  const kept = await home({ shell: { openSignIn: async () => {} }, kept: 'zps_kept-session-token' }); t.onTestFinished(kept.close)
  expect(kept.navigations).toHaveLength(1)
  expect(kept.html).toContain("location.replace('/app')")
  expect(kept.requests).toEqual([])
  const none = await home({ shell: { openSignIn: async () => {} } }); t.onTestFinished(none.close)
  expect(none.navigations).toEqual([])
  expect(none.$('clientGate').hidden).toBe(false)
  // The ordinary home page never looks at it.
  const web = await home({ url: 'https://dazi.example/', client: false, kept: 'zps_kept-session-token' }); t.onTestFinished(web.close)
  expect(web.navigations).toEqual([])
})

// ---- the card in the person's own browser ----
const CONFIRM_URL = 'https://dazi.example/api/auth/login?code=BCDF-2345'
const approved = () => json({ approved: true, kind: 'client', user: { id: 'u1', name: '王小明' } })

test('the card in the browser says it is the desktop client asking, and waits for the person to press', async t => {
  const p = await home({ url: CONFIRM_URL, client: false, signedIn: true, routes: { '/api/auth/device/approve': approved } }); t.onTestFinished(p.close)
  await flush()
  const card = p.$('sheetCard')
  expect(card.querySelector('h2').textContent).toBe('搭子桌面客户端在申请登录')
  expect(card.querySelector('.code-big').textContent).toBe('BCDF-2345')
  expect(p.$('go').textContent).toBe('是我，登录客户端')
  expect(card.querySelector('.note-line.is-strong').textContent).toBe('和客户端里显示的一样才继续；不是你点的登录就关掉。')
  // Nothing is approved until the button is pressed.
  expect(p.paths()).toEqual(['/api/auth/device?code=BCDF-2345'])
  p.$('go').click(); await flush()
  expect(p.requests.slice(1).map(r => [r.path, r.body])).toEqual([['/api/auth/session', null], ['/api/auth/device/approve', { userCode: 'BCDF-2345' }]])
  // The session is the browser's cookie: the page sends no credential of its own.
  for (const request of p.requests) { expect(request.credentials).toBe('same-origin'); expect(Object.keys(request.headers)).toEqual(['Content-Type', 'X-Dazi-Lang']); expect(request.headers['X-Dazi-Lang']).toBe('zh-CN') }
  expect(card.querySelector('h2').textContent).toBe('已确认，可以回到搭子客户端了')
  expect(card.querySelector('#open-panel')).toBeNull()
  expect(card.querySelector('.mark')).not.toBeNull()
  expect(card.querySelector('.done-slot .ok-badge')).not.toBeNull()
  expect(card.querySelector('.sheet-foot')).not.toBeNull()
  // A command-line code keeps its own words.
  const cli = await home({ url: 'https://dazi.example/api/auth/login?code=WXZ2-3456', client: false }); t.onTestFinished(cli.close)
  await flush()
  expect(cli.$('sheetCard').querySelector('h2').textContent).toBe('你的 AI 助手在申请登录')
  expect(cli.$('go').textContent).toBe('是我，确认登录')
})

test('pressing 是我 in a browser not signed in shows it is working, asks for the password, then confirms the same code without another press', async t => {
  const p = await home({ url: CONFIRM_URL, client: false, routes: { '/api/auth/device/approve': approved } }); t.onTestFinished(p.close)
  await flush()
  p.$('go').click(); await flush()
  // Nothing was approved: the card asks for the sign-in first and says which code it is for.
  expect(p.paths()).not.toContain('/api/auth/device/approve')
  expect(p.$('sheetCard').querySelector('h2').textContent).toBe('先登录，再确认')
  expect(p.$('sheetCard').querySelector('.sub').textContent).toBe('要确认的验证码：BCDF-2345')
  await p.signInWith('wang', 'wrong')
  expect(p.$('msg').textContent).toBe('登录名或密码不对')
  expect(p.paths()).not.toContain('/api/auth/device/approve')
  await p.signInWith('wang', 'right-password')
  expect(p.requests.filter(r => r.path === '/api/auth/login').at(-1).body).toEqual({ login: 'wang', password: 'right-password', entry: 'home' })
  expect(p.requests.filter(r => r.path === '/api/auth/device/approve').map(r => r.body)).toEqual([{ userCode: 'BCDF-2345' }])
  expect(p.$('sheetCard').querySelector('h2').textContent).toBe('已确认，可以回到搭子客户端了')
  // Nothing about the sign-in is kept in the tab.
  expect({ ...p.window.localStorage }).toEqual({})
  expect(JSON.stringify({ ...p.window.sessionStorage })).not.toContain('right-password')
})

test('a confirmation that fails says so and leaves 再试一次; a command-line code asks to sign in for the command line', async t => {
  let answer = () => json({ error: '搭子暂时连不上，请稍后重试' }, 503)
  const p = await home({ url: CONFIRM_URL, client: false, signedIn: true, routes: { '/api/auth/device/approve': () => answer() } }); t.onTestFinished(p.close)
  await flush()
  p.$('go').click(); await flush()
  expect(p.$('msg').textContent).toBe('搭子暂时连不上，请稍后重试')
  expect(p.$('go').textContent).toBe('再试一次')
  expect(p.$('go').disabled).toBe(false)
  answer = approved
  p.$('go').click(); await flush()
  expect(p.$('sheetCard').querySelector('h2').textContent).toBe('已确认，可以回到搭子客户端了')
  const cli = await home({ url: 'https://dazi.example/api/auth/login?code=WXZ2-3456', client: false, routes: { '/api/auth/device/approve': () => json({ approved: true, kind: 'cli', user: USER }) } }); t.onTestFinished(cli.close)
  await flush()
  cli.$('go').click(); await flush()
  await cli.signInWith('wang', 'right-password')
  expect(cli.requests.find(r => r.path === '/api/auth/login').body.entry).toBe('cli')
  expect(cli.$('sheetCard').querySelector('h2').textContent).toBe('已确认')
})

test('a client login that ran out, or was used, sends the person back to the client instead of offering a retry that cannot work', async t => {
  for (const [status, title] of [[404, '这次登录已过期'], [409, '这个验证码已经用过了']]) {
    const p = await home({ url: CONFIRM_URL, client: false, signedIn: true, routes: { '/api/auth/device/approve': () => json({ error: 'x' }, status) } }); t.onTestFinished(p.close)
    await flush()
    p.$('go').click(); await flush()
    expect(p.$('sheetCard').querySelector('h2').textContent).toBe(title)
    expect(p.$('go')).toBeNull()
  }
})

test('back from the OIDC provider (oidc=1), the code that was pressed for is confirmed without a second press, once', async t => {
  const intent = { 'dazi-login-intent': { what: 'confirm:BCDF-2345', at: Date.now() - 5000 } }
  const back = await home({ url: CONFIRM_URL + '&oidc=1', client: false, signedIn: true, stored: intent, routes: { '/api/auth/device/approve': approved } }); t.onTestFinished(back.close)
  await flush(); await flush()
  expect(back.paths().filter(path => path === '/api/auth/device/approve')).toHaveLength(1)
  expect(back.$('sheetCard').querySelector('h2').textContent).toBe('已确认，可以回到搭子客户端了')
  expect(back.window.sessionStorage.getItem('dazi-login-intent')).toBeNull()
  // The mark is taken out of the address.
  expect(back.window.location.search).toBe('?code=BCDF-2345')
  // Without the mark, too old, or pressed for another code: the person presses for themselves.
  for (const [url, what, at] of [[CONFIRM_URL, 'confirm:BCDF-2345', Date.now()], [CONFIRM_URL + '&oidc=1', 'confirm:BCDF-2345', Date.now() - 11 * 60_000], [CONFIRM_URL + '&oidc=1', 'confirm:WXZ2-3456', Date.now()]]) {
    const other = await home({ url, client: false, signedIn: true, stored: { 'dazi-login-intent': { what, at } }, routes: { '/api/auth/device/approve': approved } }); t.onTestFinished(other.close)
    await flush(); await flush()
    expect(other.paths()).not.toContain('/api/auth/device/approve')
    expect(other.$('go').textContent).toBe('是我，登录客户端')
  }
})

// ---- signing in through the browser with a return to this machine ----
const LOGIN_URL = 'https://dazi.example/api/auth/login'
const BROWSER_PAGE = `${LOGIN_URL}?client_port=50123&client_state=${STATE}`
const issue = () => json({ code: 'zyl_issued-code-0123456789', expiresIn: 120 })

test('with signInWithBrowser, 登录 hands the client the sign-in address, waits, and goes in with what comes back', async t => {
  const handed = []
  const p = await home({ shell: { signInWithBrowser: vi.fn(async url => { handed.push(url); return { code: 'zyl_from-browser', state: STATE } }) },
    redeem: () => json({ url: 'https://dazi.example/client#t=from-browser', expiresIn: 120 }) }); t.onTestFinished(p.close)
  expect(p.$('clientGo').textContent).toBe('登录')
  expect(p.document.documentElement.getAttribute('data-client-login')).toBe('browser')
  p.$('clientGo').click(); await flush()
  expect(handed).toEqual(['https://dazi.example/api/auth/login'])
  expect(p.requests.map(r => [r.path, r.body])).toEqual([['/api/auth/client-login/token', { code: 'zyl_from-browser', state: STATE }]])
  expect(p.window.location.hash).toBe('#t=from-browser')
  // No device login, no sign-in on this page, nothing kept.
  expect(JSON.stringify([{ ...p.window.localStorage }, { ...p.window.sessionStorage }])).not.toContain('zyl_')
})

test('重新打开浏览器 starts over: what the earlier try comes back with is not used', async t => {
  const tries = []
  const p = await home({ shell: { signInWithBrowser: () => new Promise(resolve => tries.push(resolve)) }, redeem: () => json({ url: 'https://dazi.example/client#t=second', expiresIn: 120 }) }); t.onTestFinished(p.close)
  p.$('clientGo').click(); await flush()
  expect(p.$('clientWait').querySelector('.client-title').textContent).toBe('去浏览器里登录')
  expect([...p.$('clientWait').querySelectorAll('button')].map(b => b.textContent)).toEqual(['重新打开浏览器', '在这里登录'])
  p.$('clientReopen').click(); await flush()
  tries[0]({ code: 'zyl_first', state: STATE }); await flush()
  expect(p.requests).toEqual([])
  tries[1]({ code: 'zyl_second', state: STATE }); await flush()
  expect(p.requests.map(r => r.body)).toEqual([{ code: 'zyl_second', state: STATE }])
  expect(p.window.location.hash).toBe('#t=second')
})

test('a sign-in that does not come back, or a code the server will not take, returns to the welcome card with why', async t => {
  const failed = await home({ shell: { signInWithBrowser: async () => { throw new Error('浏览器那边没有完成登录') } } }); t.onTestFinished(failed.close)
  failed.$('clientGo').click(); await flush()
  expect(failed.$('clientWait')).toBeNull()
  expect(failed.$('clientMsg').textContent).toBe('浏览器那边没有完成登录')
  expect(failed.$('clientHereIdle').textContent).toBe('在这里登录')
  const refused = await home({ shell: { signInWithBrowser: async () => ({ code: 'zyl_x', state: STATE }) }, redeem: () => json({ error: '这次登录已失效，再点一次登录' }, 410) }); t.onTestFinished(refused.close)
  refused.$('clientGo').click(); await flush()
  expect(refused.$('clientMsg').textContent).toBe('这次登录已失效，再点一次登录')
  expect(refused.window.location.hash).toBe('')
})

test('a client with openSignIn only (0.5.10 to 0.5.14) keeps the device login and its code', async t => {
  const p = await home({ shell: { openSignIn: vi.fn(async () => {}) } }); t.onTestFinished(p.close)
  p.$('clientGo').click(); await flush()
  expect(p.paths()).toEqual(['/api/auth/device'])
  expect(p.$('clientCode').textContent).toBe('BCDF-2345')
})

test('in a browser already signed in the sign-in page asks for nothing: a code is made and the browser goes back to this machine', async t => {
  const p = await home({ url: BROWSER_PAGE, client: false, signedIn: true, routes: { '/api/auth/client-login': issue } }); t.onTestFinished(p.close)
  await flush(); await flush()
  expect(p.requests.map(r => [r.path, r.body])).toEqual([['/api/auth/session', null], ['/api/auth/client-login', { state: STATE, port: 50123 }]])
  expect(p.$('loginForm')).toBeNull()
  // Off to http://127.0.0.1:50123 (a navigation JSDOM does not carry out).
  expect(p.navigations).toHaveLength(1)
  expect(p.html).toContain("location.replace('http://127.0.0.1:' + Number(port) + '/zhiyuan-login?code='")
})

test('not signed in, the page asks for the login name and password; signed in, it goes on by itself', async t => {
  const p = await home({ url: BROWSER_PAGE, client: false, routes: { '/api/auth/client-login': issue } }); t.onTestFinished(p.close)
  await flush(); await flush()
  expect(p.$('sheetCard').querySelector('h2').textContent).toBe('登录搭子客户端')
  expect(p.paths()).toEqual(['/api/auth/session'])
  expect(p.navigations).toEqual([])
  await p.signInWith('wang', 'right-password')
  expect(p.paths()).toEqual(['/api/auth/session', '/api/auth/login', '/api/auth/client-login'])
  expect(p.navigations).toHaveLength(1)
})

test('a code that fails is said in words, with 再试一次', async t => {
  let answer = () => json({ error: '登录请求太频繁，请一分钟后再试' }, 429)
  const p = await home({ url: BROWSER_PAGE, client: false, signedIn: true, routes: { '/api/auth/client-login': () => answer() } }); t.onTestFinished(p.close)
  await flush(); await flush()
  expect(p.$('msg').textContent).toBe('登录请求太频繁，请一分钟后再试')
  expect(p.$('go').textContent).toBe('再试一次')
  expect(p.navigations).toEqual([])
  answer = issue
  p.$('go').click(); await flush(); await flush()
  expect(p.navigations).toHaveLength(1)
})

test.each([
  ['?client_port=80&client_state=' + STATE], ['?client_port=70000&client_state=' + STATE], ['?client_port=50123x&client_state=' + STATE], ['?client_port=&client_state=' + STATE],
  ['?client_state=' + STATE], ['?client_port=50123'], ['?client_port=50123&client_state=too-short'], ['?client_port=50123&client_state=' + STATE + '%2F..'],
  ['?client_port=evil.example%3A80&client_state=' + STATE], ['?client_port=50123%40evil.example&client_state=' + STATE],
])('a sign-in link that is not what a client makes (%s) is refused before anything is asked or signed in', async query => {
  const p = await home({ url: LOGIN_URL + query, client: false, signedIn: true })
  try {
    await flush()
    expect(p.$('sheetCard').querySelector('h2').textContent).toBe('这个登录链接不对')
    expect(p.$('sheetCard').querySelector('.sub').textContent).toBe('回搭子客户端再点一次登录。')
    expect(p.$('go')).toBeNull()
    expect(p.requests).toEqual([])
    expect(p.navigations).toEqual([])
  } finally { p.close() }
})

// ---- the panel (/app) ----
const KEY = 'dazi-panel-session'
/** The panel page in JSDOM, started for real. `me` answers /api/me; anything after it is left hanging. */
async function panel(t, { url = 'http://127.0.0.1/app', shell, session = null, local = null, me, diagnostics, expose = '' } = {}) {
  const html = (await panelTemplate({ locale: 'zh-CN' }))
    .replaceAll('__NONCE__', 'n').replaceAll('__AVATARS__', 'v').replaceAll('__PANEL_VERSION__', 'v').replaceAll('__TAB_ICONS__', '')
  const navigations = [], virtualConsole = new VirtualConsole()
  virtualConsole.on('jsdomError', error => { if (/navigation/i.test(error.message)) navigations.push(error.message) })
  const dom = new JSDOM(html, { url, runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole })
  t.onTestFinished(() => dom.window.close())
  const { window } = dom, sent = []
  if (session) window.sessionStorage.setItem(KEY, session)
  if (local) window.localStorage.setItem(KEY, local)
  if (shell) window.__zhiyuanShell = shell
  window.fetch = async (path, init = {}) => {
    sent.push({ path: String(path), authorization: init.headers?.Authorization ?? new window.Headers(init.headers).get('Authorization'), body: typeof init.body === 'string' ? JSON.parse(init.body) : null })
    if (String(path).endsWith('/session')) return json({ token: 'zps_fresh-session-token', expiresIn: 1, user: { name: '王小明' } })
    if (String(path).endsWith('/api/me')) return me ? me() : new Promise(() => {})
    if (String(path).endsWith('/api/report')) return json({ id: 'aaaaaaaa-0000-4000-8000-000000000001' })
    if (String(path).endsWith('/api/logout')) return json({ ok: true })
    if (String(path).includes('/api/people?q=')) return json({ people: decodeURIComponent(String(path).split('q=')[1]) === '赵' ? [{ id: 'zhao', name: '赵六' }, { id: 'zhao6', name: '赵六' }] : [] })
    return new Promise(() => {})
  }
  window.Element.prototype.scrollIntoView ??= function () {}
  window.CSS ??= { escape: value => String(value) }
  window.HTMLDialogElement.prototype.showModal ??= function () { this.open = true }
  window.HTMLDialogElement.prototype.close ??= function () { this.open = false }
  const script = window.document.querySelector('script[nonce]').textContent
  expect(script).toContain('  start()\n})()')
  window.eval(expose ? script.replace('  start()\n})()', `  start()\n  Object.assign(window, { ${expose} })\n})()`) : diagnostics ? script.replace('  start()\n})()', '  Object.assign(window, { submitReport, setToken: value => { token = value; reportTo = { id: \'boss\', name: \'王小明\' } } })\n})()') : script)
  await flush()
  return { window, sent, navigations, $: id => window.document.getElementById(id) }
}
const stored = window => [window.sessionStorage.getItem(KEY), window.localStorage.getItem(KEY)]
// A case that opens the panel more than twice. Every time it is the whole page, about 1.2 MB since both languages'
// words are written into it (docs/i18n.md), parsed by JSDOM and started: some 0.2 s on an idle machine, several times
// that while the suite runs on every core. The five seconds a case gets ran out on the CI's Linux machine for the two
// cases about 提交日志 (seven panels each) and then for the client tab's icons (four); such cases are given as long as
// the cases that open the real page get (src/panel-i18n.test.mjs).
const PANELS_MS = 30000

test('in the desktop client the panel session is kept in localStorage too; in a browser it stays in the tab', async t => {
  const client = await panel(t, { url: 'http://127.0.0.1/app#t=one-time', shell: {} })
  expect(client.sent[0]).toMatchObject({ path: '/api/kb-projects/panel/skill-api/session', body: { ticket: 'one-time' } })
  expect(stored(client.window)).toEqual(['zps_fresh-session-token', 'zps_fresh-session-token'])
  expect(client.window.location.hash).toBe('')
  const browser = await panel(t, { url: 'http://127.0.0.1/app#t=one-time' })
  expect(stored(browser.window)).toEqual(['zps_fresh-session-token', null])
})

test('the client reopened: the kept session is used; a browser never reads it', async t => {
  const client = await panel(t, { shell: {}, local: 'zps_kept-session-token' })
  expect(client.sent.map(r => [r.path, r.authorization])).toEqual([['/api/kb-projects/panel/skill-api/api/me', 'Bearer zps_kept-session-token']])
  expect(client.navigations).toEqual([])
  // No shell, so this is a browser: nothing kept is read. It asks with the browser's own sign-in (the cookie, no
  // token of the page's), and goes to the web home page to sign in only when that is not signed in either.
  const browser = await panel(t, { local: 'zps_kept-session-token' })
  expect(browser.sent.map(r => [r.path, r.authorization ?? null])).toEqual([['/api/kb-projects/panel/skill-api/api/me', null]])
  expect(browser.navigations).toEqual([])
  const signedOut = await panel(t, { local: 'zps_kept-session-token', me: () => json({ error: '请先登录' }, 401) })
  expect(signedOut.sent.map(r => [r.path, r.authorization ?? null])).toEqual([['/api/kb-projects/panel/skill-api/api/me', null]])
  expect(signedOut.navigations).toHaveLength(1)
}, PANELS_MS)

test('a kept session that has ended is forgotten in both places and the client goes back to its welcome page', async t => {
  const client = await panel(t, { shell: {}, session: 'zps_old', local: 'zps_old', me: () => json({ error: '面板链接已过期' }, 401) })
  expect(stored(client.window)).toEqual([null, null])
  expect(client.navigations).toHaveLength(1)
  expect(client.$('gate').hidden).toBe(true)
  // In a browser the same thing shows the usual notice, and the tab's copy is gone.
  const browser = await panel(t, { session: 'zps_old', me: () => json({ error: '面板链接已过期' }, 401) })
  expect(stored(browser.window)).toEqual([null, null])
  expect(browser.navigations).toEqual([])
  expect(browser.$('gate').hidden).toBe(false)
  // With no session at all the client is sent to /client, not to the web home page.
  const page = await readFile(new URL('../server/skill-assets/panel.html', import.meta.url), 'utf8')
  expect(page).toContain("const signInPage = () => inClient() ? '/client' : signInUrl")
  expect(page).toContain('if (!token && inClient()) return location.replace(signInPage())')
  expect(page).toContain('if (err instanceof Expired && !token) return location.replace(signInPage())')
})

test('退出登录 in the client: a wipe that fails, or an older client without signOut, goes back to /client from the page', async t => {
  const me = () => json({ user: { id: 'u1', name: '王小明' }, projects: [] })
  // A shell that cannot complete cleanup falls back to the page navigation.
  const failed = await panel(t, { shell: { signOut: vi.fn(async () => { throw new Error('清理失败') }) }, session: 'zps_live', local: 'zps_live', me })
  failed.$('logout').click(); await flush()
  expect(stored(failed.window)).toEqual([null, null])
  expect(failed.navigations).toHaveLength(1)
  // Older clients have no signOut and keep the old navigation fallback.
  const old = await panel(t, { shell: {}, session: 'zps_live', local: 'zps_live', me })
  old.$('logout').click(); await flush()
  expect(stored(old.window)).toEqual([null, null])
  expect(old.navigations).toHaveLength(1)
})

test('退出登录 in the client clears the session and delegates full cleanup to the new shell', async t => {
  const me = () => json({ user: { id: 'u1', name: '王小明' }, projects: [] })
  const signOut = vi.fn(async () => {})
  const client = await panel(t, { shell: { signOut }, session: 'zps_live', local: 'zps_live', me })
  expect(client.navigations).toEqual([])
  client.$('logout').click(); await flush()
  expect(client.sent.some(r => r.path.endsWith('/api/logout') && r.authorization === 'Bearer zps_live')).toBe(true)
  expect(stored(client.window)).toEqual([null, null])
  expect(signOut).toHaveBeenCalledTimes(1)
  expect(client.navigations).toEqual([])
  expect(client.$('gate').hidden).toBe(true)
  const page = await readFile(new URL('../server/skill-assets/panel.html', import.meta.url), 'utf8')
  expect(page).toContain("if (typeof window.__zhiyuanShell.signOut === 'function')")
  // Back on /client with nothing kept, and the window still holding a sign-in cookie: the page stays where it is and asks nothing.
  const back = await home({ shell: { openSignIn: vi.fn(async () => {}) }, signedIn: true }); t.onTestFinished(back.close)
  expect(back.navigations).toEqual([])
  expect(back.requests).toEqual([])
  expect(back.$('clientGate').hidden).toBe(false)
  // In a browser it is the notice it always was, and the tab's copy is gone.
  const browser = await panel(t, { session: 'zps_live', me })
  browser.$('logout').click(); await flush()
  expect(stored(browser.window)).toEqual([null, null])
  expect(browser.navigations).toEqual([])
  expect(browser.$('gate').hidden).toBe(false)
  expect(browser.$('gate-text').textContent).toBe('已退出登录。')
})

test('提交日志 asks who it is for: any colleague, found by name; nobody picked, nothing handed in; from a conversation, that colleague is picked', async t => {
  const me = () => json({ user: { id: 'u1', name: '李四' }, projects: [] })
  const open = async (current, options = {}) => {
    const p = await panel(t, { session: 'zps_live', me, expose: 'state, openReportDialog, submitReport', ...options })
    if (current) p.window.state.current = current
    if (options.inbox) p.window.state.inbox = options.inbox
    p.window.openReportDialog()
    const type = async value => { p.$('report-to-search').value = value; p.$('report-to-search').dispatchEvent(new p.window.Event('input')); await flush() }
    return { ...p, type, tag: () => p.$('report-to-tag').textContent, offered: () => [...p.$('report-to-suggestions').querySelectorAll('button')].map(b => b.textContent) }
  }
  const p = await open()
  expect(p.$('report-to-label').textContent).toBe('发给谁')
  expect(p.$('report-to-search').getAttribute('placeholder')).toBe('搜同事的名字')
  // The search box the page has for colleagues, not a native list and not a row of buttons.
  expect(p.$('report-dialog').querySelector('select, .seg')).toBeNull()
  expect(p.$('report-to').className).toContain('recipient-box')
  expect(p.tag()).toBe('')
  expect(p.$('report-to-hint').textContent).toBe('选一个接收的人')
  expect(p.$('report-submit').disabled).toBe(true)
  await p.window.submitReport()
  expect(p.sent.some(r => r.path.endsWith('/api/report'))).toBe(false)
  // Typing a name asks the search the page already uses for colleagues: anyone, not administrators only.
  await p.type('赵')
  expect(p.sent.at(-1).path).toBe(`/api/kb-projects/panel/skill-api/api/people?q=${encodeURIComponent('赵')}`)
  expect(p.offered()).toEqual(['赵六', '赵六'])
  expect(p.$('report-to-suggestions').hidden).toBe(false)
  expect(p.$('report-submit').disabled).toBe(true)
  p.$('report-to-suggestions').querySelector('button').click()
  expect(p.tag()).toBe('赵六')
  expect(p.$('report-to-search').hidden).toBe(true)
  expect(p.$('report-to-suggestions').hidden).toBe(true)
  expect(p.$('report-to-hint').textContent).toBe('')
  expect(p.$('report-submit').disabled).toBe(false)
  p.$('report-note').value = '发不出消息'
  await p.window.submitReport()
  expect(p.sent.find(r => r.path.endsWith('/api/report')).body).toMatchObject({ note: '发不出消息', to: 'zhao' })
  // The x on the name takes the pick back.
  p.$('report-to-tag').querySelector('button').click()
  expect(p.tag()).toBe('')
  expect(p.$('report-to-search').hidden).toBe(false)
  expect(p.$('report-submit').disabled).toBe(true)
  // A name nobody has is said so.
  await p.type('查无此人')
  expect(p.offered()).toEqual([])
  expect(p.$('report-to-hint').textContent).toBe('没找到「查无此人」，对方要先登录过搭子')
  // Opened again, nobody is picked: the last choice is not carried over.
  p.window.openReportDialog()
  expect(p.tag()).toBe('')
  // From a conversation with a colleague, that colleague is picked already, administrator or not.
  const withZhao = await open('person:zhao', { inbox: [{ id: 'm1', fromId: 'zhao', from: '赵六', toId: 'u1', to: '李四', body: '在吗', sentAt: '2026-11-26T02:00:00Z' }] })
  expect(withZhao.tag()).toBe('赵六')
  expect(withZhao.$('report-submit').disabled).toBe(false)
  await withZhao.window.submitReport()
  expect(withZhao.sent.find(r => r.path.endsWith('/api/report')).body.to).toBe('zhao')
  // From the hand-over to one's own agents, or a conversation known by name only, nobody is.
  for (const current of ['self', 'person:self', 'person:name:某人', 'person:someone-the-page-has-no-name-for', 'group:g1']) {
    const other = await open(current)
    expect(other.tag(), current).toBe('')
    expect(other.$('report-submit').disabled).toBe(true)
  }
}, PANELS_MS)

// The Mac client's WebView is an older WebKit (Safari 16). What it needs spelled out is kept spelled out.
test('the pages keep what an older WebKit needs: dialogs that do not collapse, and prefixed twins', async () => {
  const css = async name => [...(await readFile(new URL(`../server/skill-assets/${name}`, import.meta.url), 'utf8')).matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map(m => m[1]).join('\n')
  const panelCss = await css('panel.html'), homeCss = await css('home.html')
  // A bare `flex:1` on the scrolling part of a dialog came out zero high there (the agent card showed only its title and buttons).
  const content = /dialog \.content\{([^}]*)\}/.exec(panelCss)[1].split(';')
  expect(content).toContain('flex:1 1 auto')
  expect(content).toContain('min-height:0')
  expect(content).toContain('overflow-y:auto')
  expect(content).not.toContain('flex:1')
  expect(panelCss).toContain('dialog .head,dialog .foot{flex:none}')
  expect(panelCss).toContain('#agent-preview{height:auto}')
  expect(panelCss).toMatch(/dialog\{[^}]*max-height:90vh/)
  for (const [name, text] of [['panel', panelCss], ['home', homeCss]]) {
    const rules = text.match(/[^{}]*\{[^{}]*\}/g)
    for (const rule of rules) {
      if (/(?<![-\w])backdrop-filter\s*:/.test(rule)) expect(rule, name).toMatch(/-webkit-backdrop-filter\s*:/)
      if (/(?<![-\w])user-select\s*:\s*none/.test(rule)) expect(rule, name).toMatch(/-webkit-user-select\s*:\s*none/)
      if (/place-items\s*:\s*safe center/.test(rule)) expect(rule, name).toMatch(/place-items\s*:\s*center;/)
      if (/color-mix\(/.test(rule)) expect(rule, name).toMatch(/background\s*:\s*var\(--surface\);\s*background\s*:\s*color-mix\(/)
      const hidden = /([^{}]*)\{[^{}]*scrollbar-width\s*:\s*none/.exec(rule)
      if (hidden) for (const selector of hidden[1].split(',')) expect(text, name).toContain(`${selector.trim()}::-webkit-scrollbar`)
    }
  }
})

test('a log handed in from the desktop client carries what the client knows of itself; a slow or failing client holds nothing back', async t => {
  const desktop = { version: '0.3.0', platform: 'windows', arch: 'x86_64', update: ['2026-11-25 checked'], wake: [{ at: '2026-11-25T01:00:00Z', agent: 'claude' }] }
  const report = async shell => {
    const p = await panel(t, { shell, diagnostics: true })
    p.window.setToken('zps_session')
    await p.window.submitReport()
    return p.sent.find(r => r.path.endsWith('/api/report')).body
  }
  expect((await report({ diagnostics: async () => desktop })).client.desktop).toEqual(desktop)
  expect((await report({ diagnostics: async () => desktop })).to).toBe('boss')
  expect((await report({ diagnostics: async () => { throw new Error('no') } })).client).not.toHaveProperty('desktop')
  expect((await report({ diagnostics: async () => 'not an object' })).client).not.toHaveProperty('desktop')
  expect((await report({})).client).not.toHaveProperty('desktop')
  expect((await report(undefined)).client).toMatchObject({ page: 'v', events: expect.any(Array) })
  // Three seconds at most.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const p = await panel(t, { shell: { diagnostics: () => new Promise(() => {}) }, diagnostics: true })
    p.window.setToken('zps_session')
    const done = p.window.submitReport()
    await vi.advanceTimersByTimeAsync(3100)
    await done
    expect(p.sent.find(r => r.path.endsWith('/api/report')).body.client).not.toHaveProperty('desktop')
  } finally { vi.useRealTimers() }
  // The dialog says so, in the page as it is sent in Chinese (its words are in the dictionaries, docs/i18n.md).
  const page = await panelTemplate({ locale: 'zh-CN' })
  expect(page).toContain('在桌面客户端里提交，会一并带上客户端的版本、系统和最近的更新、叫醒记录（不含交给 AI 的话）。')
}, PANELS_MS)

// ---- 客户端: the desktop client's own settings, as a tab of the panel's 设置 ----
// A stand-in for the client's settings bridge: what it is asked, and values that change as they are written.
function clientSettingsShell({ update = { status: 'idle' }, wake = null, values = {}, platform = 'windows' } = {}) {
  const kept = { autostart: false, close_action: 'tray', shortcut: 'Alt+Shift+KeyZ', handoff_agent: 'claude', island_enabled: true, notify_sound: true, clock_reminders: true, island_fun: true,
    notify_confirm: 'strong', notify_personal: 'normal', notify_other: 'silent', wake_enabled: true, wake_claude: true, wake_codex: true, wake_antigravity: false, wake_interval_secs: 60, wake_dry_run: false, ...values }
  const settings = {
    read: vi.fn(async () => ({ values: { ...kept }, platform, version: '0.5.18', update })),
    write: vi.fn(async (key, value) => { kept[key] = value === 'true' ? true : value === 'false' ? false : key === 'wake_interval_secs' ? Number(value) : value }),
    checkUpdate: vi.fn(async () => {}), installUpdate: vi.fn(async () => {}),
    wake: vi.fn(async () => wake ?? { enabled: true, paused: false, dry_run_forced: false, last_check_utc: '2026-11-29 12:00:00', seats: [{ agent: 'claude', verdict: '在等活' }],
      recent: [{ at_utc: '2026-11-29 11:50:00', agent: 'codex', reason: '掉线', result: '已叫醒', command: 'codex exec resume not-for-the-page', dry_run: false }] }),
    wakeNow: vi.fn(async () => {}), ready: vi.fn(async () => {}),
  }
  return { shell: { clientSettings: settings }, settings, kept }
}
const meForSettings = () => json({ user: { id: 'u1', name: '王小明' }, projects: [] })
const openClientSettings = async (p, detail = 'client') => { p.window.dispatchEvent(new p.window.CustomEvent('zhiyuan-open-settings', { detail })); await flush() }
const clientTab = p => p.window.document.querySelector('[data-settings-tab="client"]')
const setting = (p, key) => p.$('settings-content').querySelector(`[data-client-setting="${key}"]`)

test('客户端分页只在带设置桥的客户端里有；浏览器和老客户端没有，叫开设置的事件也不理', async t => {
  const browser = await panel(t, { session: 'zps_live', me: meForSettings })
  expect(clientTab(browser).hidden).toBe(true)
  await openClientSettings(browser)
  expect(browser.$('settings').classList.contains('on')).toBe(false)
  const older = await panel(t, { session: 'zps_live', local: 'zps_live', me: meForSettings, shell: {} })
  expect(clientTab(older).hidden).toBe(true)
  await openClientSettings(older)
  expect(older.$('settings').classList.contains('on')).toBe(false)
  const { shell, settings } = clientSettingsShell()
  const client = await panel(t, { session: 'zps_live', local: 'zps_live', me: meForSettings, shell })
  expect(clientTab(client).hidden).toBe(false)
  // The page tells the client it has the tab, once, so the client's own 设置 buttons lead here.
  expect(settings.ready).toHaveBeenCalledTimes(1)
  expect(settings.read).not.toHaveBeenCalled()
}, PANELS_MS)

test('客户端分页的图标：0.5.19 起的客户端报了现在用哪款才有这一行，四款并排，选一款只写这一项；老客户端没有这一行', async t => {
  const older = clientSettingsShell()
  const before = await panel(t, { session: 'zps_live', local: 'zps_live', me: meForSettings, shell: older.shell })
  await openClientSettings(before)
  expect(setting(before, 'close_action')).not.toBeNull()
  expect(setting(before, 'icon')).toBeNull()
  expect(before.$('settings-content').textContent).not.toContain('搭子图标')

  const { shell, settings } = clientSettingsShell({ values: { icon: 'pill' } })
  const p = await panel(t, { session: 'zps_live', local: 'zps_live', me: meForSettings, shell })
  await openClientSettings(p)
  const picks = () => [...setting(p, 'icon').querySelectorAll('button')]
  expect(picks().map(b => [b.textContent, b.getAttribute('aria-pressed')])).toEqual([['灵动岛', 'true'], ['折角小签', 'false'], ['掀盖小匣', 'false'], ['双晶出水', 'false']])
  // Each has its own picture, carried in the page (nothing is fetched for it).
  const pictures = picks().map(b => b.querySelector('img').getAttribute('src'))
  expect(pictures.every(src => src.startsWith('data:image/webp;base64,'))).toBe(true)
  expect(new Set(pictures).size).toBe(4)
  expect(p.$('settings-content').textContent).toContain('安装包、桌面快捷方式和开始菜单里的图标不变，一直是灵动岛。')
  const sent = p.sent.length
  picks()[3].click(); await flush()
  expect(settings.write).toHaveBeenCalledTimes(1)
  expect(settings.write).toHaveBeenLastCalledWith('icon', 'crystal')
  expect(picks().map(b => b.getAttribute('aria-pressed'))).toEqual(['false', 'false', 'false', 'true'])
  expect(p.sent.slice(sent)).toEqual([])
  // On a Mac the row speaks of the Dock, the menu bar and the Finder.
  const onMac = clientSettingsShell({ values: { icon: 'note' }, platform: 'macos' })
  const m = await panel(t, { session: 'zps_live', local: 'zps_live', me: meForSettings, shell: onMac.shell })
  await openClientSettings(m)
  expect([...setting(m, 'icon').querySelectorAll('button')].map(b => b.getAttribute('aria-pressed'))).toEqual(['false', 'true', 'false', 'false'])
  expect(m.$('settings-content').textContent).toContain('程序坞、菜单栏和窗口左上角用哪一款')
  expect(m.$('settings-content').textContent).toContain('访达里和没打开时程序坞上的图标不变，一直是灵动岛。')
  expect(m.$('settings-content').textContent).not.toContain('开始菜单')
  // A mark this page does not know (a later client's) leaves none of the four chosen rather than a wrong one.
  const later = clientSettingsShell({ values: { icon: 'something-new' } })
  const q = await panel(t, { session: 'zps_live', local: 'zps_live', me: meForSettings, shell: later.shell })
  await openClientSettings(q)
  expect([...setting(q, 'icon').querySelectorAll('button')].map(b => b.getAttribute('aria-pressed'))).toEqual(['false', 'false', 'false', 'false'])
}, PANELS_MS)

test('强力拍一拍设置单独显示，按客户端存的动效、声音和会议模式渲染', async t => {
  const { shell } = clientSettingsShell({ values: { poke_enter_style: 'shake', poke_sound_enabled: true, poke_meeting_mode: false } })
  const p = await panel(t, { session: 'zps_live', local: 'zps_live', me: meForSettings, shell })
  await openClientSettings(p)
  expect(p.$('client-settings-strong-poke').textContent).toBe('强力拍一拍')
  expect([...setting(p, 'poke_enter_style').querySelectorAll('button')].map(b => b.getAttribute('aria-pressed'))).toEqual(['false', 'true'])
  expect(setting(p, 'poke_sound_enabled').getAttribute('aria-checked')).toBe('true')
  expect(setting(p, 'poke_meeting_mode').getAttribute('aria-checked')).toBe('false')
}, PANELS_MS)

test('客户端里点设置：打开设置的客户端分页，按客户端存的值画；改一项只经客户端写这一项，不找服务器', async t => {
  const { shell, settings } = clientSettingsShell()
  const p = await panel(t, { session: 'zps_live', local: 'zps_live', me: meForSettings, shell })
  const before = p.sent.length
  await openClientSettings(p)
  expect(p.$('settings').classList.contains('on')).toBe(true)
  expect(clientTab(p).getAttribute('aria-selected')).toBe('true')
  expect(setting(p, 'autostart').getAttribute('aria-checked')).toBe('false')
  expect(setting(p, 'island_enabled').getAttribute('aria-checked')).toBe('true')
  expect([...setting(p, 'close_action').querySelectorAll('button')].map(b => [b.textContent, b.getAttribute('aria-pressed')])).toEqual([['收到托盘', 'true'], ['直接退出', 'false']])
  expect([...setting(p, 'notify_other').querySelectorAll('button')].map(b => b.getAttribute('aria-pressed'))).toEqual(['false', 'false', 'true'])
  expect(p.$('settings-content').textContent).toContain('Alt + Shift + Z')
  setting(p, 'autostart').click(); await flush()
  expect(settings.write).toHaveBeenLastCalledWith('autostart', 'true')
  expect(setting(p, 'autostart').getAttribute('aria-checked')).toBe('true')
  setting(p, 'close_action').querySelectorAll('button')[1].click(); await flush()
  expect(settings.write).toHaveBeenLastCalledWith('close_action', 'quit')
  setting(p, 'notify_other').querySelectorAll('button')[0].click(); await flush()
  expect(settings.write).toHaveBeenLastCalledWith('notify_other', 'strong')
  setting(p, 'wake_interval_secs').querySelectorAll('button')[3].click(); await flush()
  expect(settings.write).toHaveBeenLastCalledWith('wake_interval_secs', '300')
  setting(p, 'handoff_agent').querySelectorAll('button')[1].click(); await flush()
  expect(settings.write).toHaveBeenLastCalledWith('handoff_agent', 'codex')
  expect(settings.write).toHaveBeenCalledTimes(5)
  // None of it is asked of the server.
  expect(p.sent.slice(before)).toEqual([])
  // From the floating bar's 消息提醒: the same tab, at the reminders.
  const scrolled = vi.fn()
  p.window.Element.prototype.scrollIntoView = scrolled
  await openClientSettings(p, 'client:notify')
  expect(scrolled.mock.contexts.map(node => node.id)).toEqual(['client-settings-notify'])
})

const later = () => { let resolve; const promise = new Promise(done => { resolve = done }); return { promise, resolve } }
const pressKey = (p, init) => { const event = new p.window.KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }); p.window.document.dispatchEvent(event); return event }

test('快捷键在面板里录：要带 Ctrl、Alt 或 Win 键；只按一个键、只带 Shift 都不算，Esc 不改', async t => {
  const { shell, settings } = clientSettingsShell()
  const p = await panel(t, { session: 'zps_live', local: 'zps_live', me: meForSettings, shell })
  await openClientSettings(p)
  const press = init => pressKey(p, init)
  setting(p, 'shortcut').click(); await flush()
  expect(setting(p, 'shortcut').textContent).toBe('请按组合键…（Esc 取消）')
  press({ key: 'x', code: 'KeyX' }); await flush()
  press({ key: 'Shift', code: 'ShiftLeft', shiftKey: true }); await flush()
  // Shift alone is typing a capital, taken from every other program if it were the shortcut.
  press({ key: 'A', code: 'KeyA', shiftKey: true }); await flush()
  expect(settings.write).not.toHaveBeenCalled()
  expect(setting(p, 'shortcut').textContent).toBe('请按组合键…（Esc 取消）')
  press({ key: 'Escape', code: 'Escape' }); await flush()
  expect(setting(p, 'shortcut').textContent).toBe('改')
  expect(settings.write).not.toHaveBeenCalled()
  setting(p, 'shortcut').click(); await flush()
  press({ key: 'X', code: 'KeyX', altKey: true, shiftKey: true }); await flush()
  expect(settings.write).toHaveBeenCalledWith('shortcut', 'Alt+Shift+KeyX')
  expect(p.$('settings-content').textContent).toContain('Alt + Shift + X')
  // Not recording: keys are the page's own again.
  expect(press({ key: 'Y', code: 'KeyY', altKey: true }).defaultPrevented).toBe(false); await flush()
  expect(settings.write).toHaveBeenCalledTimes(1)
})

test('录快捷键时切到别的分页或离开设置：不再录，按键照常归页面；回来是「改」', async t => {
  const { shell, settings } = clientSettingsShell()
  const p = await panel(t, { session: 'zps_live', local: 'zps_live', me: meForSettings, shell })
  const tab = name => p.window.document.querySelector(`[data-settings-tab="${name}"]`)
  await openClientSettings(p)
  setting(p, 'shortcut').click(); await flush()
  tab('preferences').click(); await flush()
  expect(pressKey(p, { key: 'q', code: 'KeyQ', altKey: true }).defaultPrevented).toBe(false); await flush()
  clientTab(p).click(); await flush()
  expect(setting(p, 'shortcut').textContent).toBe('改')
  // Out of 设置 altogether, to the conversations.
  setting(p, 'shortcut').click(); await flush()
  p.$('tab-messages').click(); await flush()
  expect(pressKey(p, { key: 'q', code: 'KeyQ', altKey: true }).defaultPrevented).toBe(false); await flush()
  await openClientSettings(p)
  expect(setting(p, 'shortcut').textContent).toBe('改')
  expect(settings.write).not.toHaveBeenCalled()
})

test('客户端那边做完得晚：人已切到别的分页或离开设置，不把页面拽回「客户端」，也不再去读', async t => {
  const { shell, settings } = clientSettingsShell()
  const p = await panel(t, { session: 'zps_live', local: 'zps_live', me: meForSettings, shell })
  const tab = name => p.window.document.querySelector(`[data-settings-tab="${name}"]`)
  const checking = later(), writing = later(), leaving = later()
  settings.checkUpdate.mockImplementationOnce(() => checking.promise)
  settings.write.mockImplementationOnce(() => writing.promise).mockImplementationOnce(() => leaving.promise)
  await openClientSettings(p)
  p.$('settings-content').querySelector('[data-client-action="check-update"]').click(); await flush()
  setting(p, 'autostart').click(); await flush()
  tab('preferences').click(); await flush()
  const reads = settings.read.mock.calls.length
  checking.resolve(); writing.resolve(); await flush()
  expect(tab('preferences').getAttribute('aria-selected')).toBe('true')
  expect(clientTab(p).getAttribute('aria-selected')).toBe('false')
  expect(setting(p, 'autostart')).toBeNull()
  expect(settings.read).toHaveBeenCalledTimes(reads)
  // The same when 设置 itself was left.
  await openClientSettings(p)
  setting(p, 'notify_sound').click(); await flush()
  p.$('tab-messages').click(); await flush()
  const readsAfter = settings.read.mock.calls.length
  leaving.resolve(); await flush()
  expect(p.$('messages').classList.contains('on')).toBe(true)
  expect(settings.read).toHaveBeenCalledTimes(readsAfter)
})

test('客户端不肯改时说出它给的原因，值还是原来的；读不到时这一页说读不到', async t => {
  const { shell, settings } = clientSettingsShell()
  const p = await panel(t, { session: 'zps_live', local: 'zps_live', me: meForSettings, shell })
  await openClientSettings(p)
  // A client command that fails says why in words, not as an Error.
  settings.write.mockImplementationOnce(async () => { throw '设置文件写不进去' })
  setting(p, 'autostart').click(); await flush()
  expect(p.$('toast-host').textContent).toContain('设置文件写不进去')
  expect(setting(p, 'autostart').getAttribute('aria-checked')).toBe('false')
  expect(clientTab(p).getAttribute('aria-selected')).toBe('true')
  // A shortcut the client will not take: said, and the row is back to 改 with the shortcut it had.
  settings.write.mockImplementationOnce(async () => { throw '快捷键要带 Ctrl、Alt 或 Win/⌘ 中的一个' })
  setting(p, 'shortcut').click(); await flush()
  pressKey(p, { key: 'q', code: 'KeyQ', altKey: true }); await flush()
  expect(p.$('toast-host').textContent).toContain('快捷键要带 Ctrl、Alt 或 Win/⌘ 中的一个')
  expect(setting(p, 'shortcut').textContent).toBe('改')
  expect(p.$('settings-content').textContent).toContain('Alt + Shift + Z')
  // Not read at all: the tab says why, instead of a blank page.
  settings.read.mockImplementationOnce(async () => { throw '客户端设置读不出来' })
  await openClientSettings(p)
  expect(p.$('settings-content').textContent).toContain('客户端设置读不出来')
})

test('更新和主动唤起都经客户端：检查更新、重启更新、现在查一次；唤起记录不显示命令行', async t => {
  const latest = clientSettingsShell({ update: { status: 'none' } })
  const p = await panel(t, { session: 'zps_live', local: 'zps_live', me: meForSettings, shell: latest.shell })
  await openClientSettings(p)
  const text = () => p.$('settings-content').textContent
  expect(text()).toContain('当前版本 0.5.18')
  expect(text()).toContain('已经是最新版本。')
  p.$('settings-content').querySelector('[data-client-action="check-update"]').click(); await flush()
  expect(latest.settings.checkUpdate).toHaveBeenCalledTimes(1)
  expect(text()).toContain('claude：在等活')
  expect(text()).toContain('掉线')
  expect(text()).not.toContain('not-for-the-page')
  p.$('settings-content').querySelector('[data-client-action="wake-now"]').click(); await flush()
  expect(latest.settings.wakeNow).toHaveBeenCalledTimes(1)
  expect(setting(p, 'wake_dry_run').getAttribute('aria-checked')).toBe('false')
  expect(setting(p, 'wake_dry_run').disabled).toBe(false)
  // 演练模式 forced on by the client's environment: shown on, and not switched from here.
  const forced = clientSettingsShell({ wake: { enabled: true, paused: false, dry_run_forced: true, seats: [], recent: [] } })
  const f = await panel(t, { session: 'zps_live', local: 'zps_live', me: meForSettings, shell: forced.shell })
  await openClientSettings(f)
  expect(setting(f, 'wake_dry_run').getAttribute('aria-checked')).toBe('true')
  expect(setting(f, 'wake_dry_run').disabled).toBe(true)
  setting(f, 'wake_dry_run').click(); await flush()
  expect(forced.settings.write).not.toHaveBeenCalled()
  const ready = clientSettingsShell({ update: { status: 'ready', ready: true, version: '0.5.19', notes: '修了两处小问题' } })
  const q = await panel(t, { session: 'zps_live', local: 'zps_live', me: meForSettings, shell: ready.shell })
  await openClientSettings(q)
  expect(q.$('settings-content').textContent).toContain('新版本 0.5.19 已准备好')
  expect(q.$('settings-content').textContent).toContain('修了两处小问题')
  const go = q.$('settings-content').querySelector('[data-client-action="install-update"]')
  expect(go.textContent).toBe('重启更新')
  go.click(); await flush()
  expect(ready.settings.installUpdate).toHaveBeenCalledTimes(1)
  // While one is being looked for, 检查更新 waits.
  const busy = clientSettingsShell({ update: { status: 'checking' } })
  const r = await panel(t, { session: 'zps_live', local: 'zps_live', me: meForSettings, shell: busy.shell })
  await openClientSettings(r)
  expect(r.$('settings-content').querySelector('[data-client-action="check-update"]').disabled).toBe(true)
  expect(r.$('settings-content').textContent).toContain('正在检查…')
}, PANELS_MS)

test('偏好和账号在客户端里的说法：提醒去客户端分页设，退出说的是这台电脑上的客户端；浏览器里照旧', async t => {
  const { shell } = clientSettingsShell()
  const client = await panel(t, { session: 'zps_live', local: 'zps_live', me: meForSettings, shell })
  const tab = (p, name) => p.window.document.querySelector(`[data-settings-tab="${name}"]`)
  tab(client, 'preferences').click(); await flush()
  expect(client.$('settings-content').textContent).toContain('消息提醒')
  expect(client.$('settings-content').textContent).not.toContain('浏览器弹一条提醒')
  ;[...client.$('settings-content').querySelectorAll('button')].find(b => b.textContent === '去设置').click(); await flush()
  expect(clientTab(client).getAttribute('aria-selected')).toBe('true')
  expect(client.$('settings-content').querySelector('[data-client-setting="autostart"]')).not.toBeNull()
  tab(client, 'account').click(); await flush()
  expect(client.$('settings-content').textContent).toContain('退出这台电脑上的搭子客户端')
  const browser = await panel(t, { session: 'zps_live', me: meForSettings })
  tab(browser, 'preferences').click(); await flush()
  expect(browser.$('settings-content').textContent).toContain('浏览器弹一条提醒')
  tab(browser, 'account').click(); await flush()
  expect(browser.$('settings-content').textContent).toContain('只退出这个浏览器')
})
