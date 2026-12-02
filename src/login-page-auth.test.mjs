// @vitest-environment node
import { expect, test, vi } from 'vitest'
import { JSDOM, VirtualConsole } from 'jsdom'
import { readFile } from 'node:fs/promises'
import { renderHomePage } from '../server/home-page.mjs'
import { INTERNAL_TOOLS, unwantedWordsOr } from './test/unwanted-words.mjs'

// Signing in, approving a command-line login, accepting an invitation and setting a password all happen on the home
// page: the old /auth/login address serves it, and so does / of the own domain. Signing in is the page's own form
// (login name and password, and the OIDC button where the server has one); the session is a cookie the page never sees.
const USER = { id: 'fixture-user', name: 'fixture', isAdmin: false }
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve)) }
const LOGIN_PATH = 'https://workspace.test/api/ov-platform/auth/login'
const AUTH = '/api/ov-platform/auth/'

/**
 * The page in JSDOM against a stand-in server. `signedIn` is whether the browser's cookie is good; a password of
 * 'right-password' signs in (and `mustChange` asks for a new one first). `routes` answers the rest by path.
 */
async function page({ url = LOGIN_PATH, query = '', login = null, signedIn = false, mustChange = false, routes = {}, prepare, client = false, locale = 'zh-CN', needsAdmin = false } = {}) {
  // The page in the language the test asserts in (docs/i18n.md): Chinese unless a test says otherwise.
  const html = await renderHomePage({ nonce: 'fixture-nonce', client, login, locale, needsAdmin })
  const navigations = [], virtualConsole = new VirtualConsole()
  virtualConsole.on('jsdomError', error => { if (/navigation/i.test(error.message)) navigations.push(error.message) })
  const dom = new JSDOM(html, { url: url + query, runScripts: 'outside-only', virtualConsole })
  prepare?.(dom.window)
  const base = new URL(url).pathname.endsWith('/auth/login') ? AUTH : '/api/auth/'
  const server = { signedIn, mustChange }, requests = []
  dom.window.fetch = vi.fn(async (path, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null
    requests.push({ path, method: init.method ?? 'GET', body, credentials: init.credentials, headers: { ...(init.headers ?? {}) } })
    const short = String(path).startsWith(base) ? String(path).slice(base.length) : null
    if (short === null) throw new Error(`request outside the sign-in API: ${path}`)
    if (routes[short]) return routes[short](body, server)
    if (short === 'session') return server.signedIn ? json({ user: USER }) : json({ error: '请先登录搭伙', code: 'SIGN_IN_NEEDED' }, 401)
    if (short === 'logout') { server.signedIn = false; return json({ ok: true }) }
    if (short === 'login') {
      if (body.password !== 'right-password') return json({ error: '登录名或密码不对', code: 'LOGIN_FAILED' }, 401)
      if (server.mustChange && body.newPassword === undefined) return json({ error: '请先设一个新密码', code: 'PASSWORD_CHANGE_REQUIRED' }, 403)
      server.signedIn = true
      return json({ user: USER })
    }
    if (short.startsWith('device?')) return json({ label: 'fixture-cli', userCode: 'ABCD-EFGH', kind: 'cli' })
    if (short === 'invites/describe') return json({ projectName: 'fixture-project', role: 'member', expiresAt: '2027-01-01T00:00:00Z' })
    if (short === 'preferences') return json({ locale: body.locale, resolved: body.locale === 'auto' ? 'en' : body.locale, locales: ['zh-CN', 'en'] })
    throw new Error(`unexpected request ${path}`)
  })
  const script = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].map(match => match[1]).find(text => text.includes('function signIn'))
  dom.window.eval(script)
  await flush()
  const $ = id => dom.window.document.getElementById(id)
  const fill = async (form, values) => {
    for (const [id, value] of Object.entries(values)) $(id).value = value
    $(form).dispatchEvent(new dom.window.Event('submit', { cancelable: true })); await flush()
  }
  const signInWith = (name, password) => fill('loginForm', { loginName: name, loginPassword: password })
  const paths = () => requests.map(r => r.path.slice(base.length))
  return { dom, html, script, server, requests, paths, navigations, fill, signInWith, window: dom.window, document: dom.window.document, $, close: () => dom.window.close() }
}

for (const [query, confirmPath] of [['?code=ABCD-EFGH', 'device/approve'], ['?invite=fixture-invite', 'invites/accept']]) test(`public bootstrap stays public; the confirmation needs a sign-in and sends only the browser's session (${query})`, async t => {
  const p = await page({ query, routes: { [confirmPath]: () => json(confirmPath === 'device/approve' ? { approved: true, kind: 'cli', user: USER } : { projectName: 'fixture-project', role: 'member' }) } }); t.onTestFinished(p.close)
  expect(p.paths()).toEqual([query.startsWith('?code') ? 'device?code=ABCD-EFGH' : 'invites/describe'])
  // The card opens over the home page; it is not a page of its own.
  expect(p.$('sheet').hidden).toBe(false)
  expect(p.$('install')).not.toBeNull()
  p.$('go').click(); await flush()
  // Not signed in: nothing is confirmed, the sign-in form is shown instead.
  expect(p.paths()).not.toContain(confirmPath)
  expect(p.$('loginForm')).not.toBeNull()
  await p.signInWith('fixture', 'right-password')
  expect(p.paths().filter(path => path === confirmPath)).toHaveLength(1)
  for (const request of p.requests) {
    expect(request.credentials).toBe('same-origin')
    // Only the type of the body and the language the page is in (the server answers in it); never a credential.
    expect(Object.keys(request.headers)).toEqual(['Content-Type', 'X-Potluck-Lang'])
    expect(request.headers['X-Potluck-Lang']).toBe('zh-CN')
  }
  expect(JSON.stringify(p.requests)).not.toMatch(/Authorization/i)
})

test('the command-line card shows the code to compare and what is asking', async t => {
  const p = await page({ query: '?code=ABCD-EFGH' }); t.onTestFinished(p.close)
  const card = p.$('sheetCard').textContent
  expect(card).toContain('你的 AI 助手在申请登录')
  expect(card).toContain('fixture-cli')
  expect(p.document.querySelector('.code-big').textContent).toBe('ABCD-EFGH')
  expect(p.$('go').textContent).toBe('是我，确认登录')
})

test('the invitation card names the project and role; closing it leaves the plain home page', async t => {
  const p = await page({ query: '?invite=fixture-invite' }); t.onTestFinished(p.close)
  expect(p.$('sheetCard').textContent).toContain('fixture-project')
  expect(p.$('sheetCard').textContent).toContain('成员')
  expect(p.$('go').textContent).toBe('登录并加入')
  p.document.querySelector('.sheet-close').click()
  expect(p.$('sheet').hidden).toBe(true)
  expect(p.window.location.search).toBe('')
})

const intent = what => window => window.sessionStorage.setItem('potluck-login-intent', JSON.stringify({ what, at: Date.now() }))

test('点过「加入」去单点登录、整页回来的（地址带 oidc=1）：接着加入，不用再点一次', async t => {
  const accepted = () => json({ projectName: 'fixture-project', role: 'member' })
  const p = await page({ query: '?invite=fixture-invite&oidc=1', signedIn: true, prepare: intent('invite:fixture-invite'), routes: { 'invites/accept': accepted } })
  t.onTestFinished(p.close)
  await flush()
  expect(p.paths().filter(path => path === 'invites/accept')).toHaveLength(1)
  expect(p.$('sheetCard').textContent).toContain('已加入「fixture-project」')
  expect(p.window.sessionStorage.getItem('potluck-login-intent')).toBeNull()
  // 没点过加入（只是带着标记回来），或点的是别的邀请：等人自己点，不替刚登录的人加入
  for (const prepare of [undefined, intent('invite:another-invite')]) {
    const other = await page({ query: '?invite=fixture-invite&oidc=1', signedIn: true, prepare, routes: { 'invites/accept': accepted } }); t.onTestFinished(other.close)
    await flush()
    expect(other.paths()).not.toContain('invites/accept')
    expect(other.$('go').textContent).toBe('登录并加入')
  }
  // A mark left from earlier, without coming back from the provider now, is not acted on.
  const stale = await page({ query: '?invite=fixture-invite', signedIn: true, prepare: intent('invite:fixture-invite'), routes: { 'invites/accept': accepted } }); t.onTestFinished(stale.close)
  await flush()
  expect(stale.paths()).not.toContain('invites/accept')
})

for (const query of ['?invite=fixture-invite', '?code=ABCD-EFGH']) test(`成功页上点「进面板」去单点登录、回来的：进面板，不加入邀请、不再确认验证码（${query}）`, async t => {
  const p = await page({ query: query + '&oidc=1', signedIn: true, prepare: intent('panel') })
  t.onTestFinished(p.close)
  await flush()
  // The card is not even opened: neither the code nor the invitation is asked about.
  expect(p.paths()).toEqual(['session'])
  // Off to the panel with the same sign-in (a navigation JSDOM does not carry out).
  expect(p.navigations).toHaveLength(1)
})

for (const [query, confirmPath, confirmBody] of [
  ['?code=ABCD-EFGH', 'device/approve', { approved: true, user: USER }],
  ['?invite=fixture-invite', 'invites/accept', { projectName: 'fixture-project' }],
]) test(`确认后可以打开面板（${query}）`, async t => {
  const p = await page({ query, signedIn: true, routes: { [confirmPath]: () => json(confirmBody) } })
  t.onTestFinished(p.close)
  p.$('go').click(); await flush()
  const open = p.$('open-panel')
  expect(open).not.toBeNull()
  open.click(); await flush()
  // In a browser the panel uses the same sign-in: no one-time ticket is asked for.
  expect(p.paths()).not.toContain('panel-ticket')
  expect(p.navigations).toHaveLength(1)
})

test('opened for the panel and signed in, the page goes straight to the panel at its own address', async t => {
  for (const [url, panel] of [['https://potluck.example/', '/app'], [LOGIN_PATH, '/api/ov-platform/kb-projects/panel/skill-api/app']]) {
    const p = await page({ url, query: '?panel=1', signedIn: true }); t.onTestFinished(p.close)
    expect(p.paths()).toEqual(['session'])
    expect(p.navigations).toHaveLength(1)
    expect(p.script).toContain("authBase.replace(/auth\\/$/, 'kb-projects/panel/skill-api/app') : '/app'")
    expect(panel.endsWith('/app')).toBe(true)
  }
})

test('opened for the panel and not signed in, the page asks for the login name and password; a wrong one says so and lets the person try again', async t => {
  const p = await page({ query: '?panel=1' }); t.onTestFinished(p.close)
  expect(p.$('sheetCard').querySelector('h2').textContent).toBe('登录搭伙')
  expect(p.$('loginName').getAttribute('autocomplete')).toBe('username')
  expect(p.$('loginPassword').getAttribute('type')).toBe('password')
  expect(p.$('loginPassword').getAttribute('autocomplete')).toBe('current-password')
  // Nothing typed: said, and nothing sent.
  await p.fill('loginForm', {})
  expect(p.$('msg').textContent).toBe('请填写登录名和密码')
  expect(p.paths()).toEqual(['session'])
  await p.signInWith('fixture', 'wrong')
  expect(p.$('msg').textContent).toBe('登录名或密码不对')
  expect(p.$('go').disabled).toBe(false)
  expect(p.$('go').textContent).toBe('登录')
  expect(p.navigations).toEqual([])
  await p.signInWith(' fixture ', 'right-password')
  expect(p.requests.filter(r => r.path.endsWith('login')).map(r => r.body)).toEqual([{ login: 'fixture', password: 'wrong', entry: 'home' }, { login: 'fixture', password: 'right-password', entry: 'home' }])
  expect(p.$('sheetCard').querySelector('h2').textContent).toBe('已登录，正在进面板…')
  expect(p.navigations).toHaveLength(1)
  // The password is never kept by the page.
  expect(JSON.stringify([{ ...p.window.localStorage }, { ...p.window.sessionStorage }])).not.toContain('right-password')
})

test('首页右上「登录」在本页盖一层登录卡，登录后直接进面板', async t => {
  const p = await page({ url: 'https://potluck.example/' }); t.onTestFinished(p.close)
  expect(p.$('sheet').hidden).toBe(true)
  expect(p.requests).toEqual([])
  p.$('topLogin').click(); await flush()
  expect(p.$('sheet').hidden).toBe(false)
  expect(p.$('sheetCard').querySelector('h2').textContent).toBe('登录搭伙')
  await p.signInWith('fixture', 'right-password')
  expect(p.$('sheetCard').querySelector('h2').textContent).toBe('已登录，正在进面板…')
  expect(p.navigations).toHaveLength(1)
})

test('a password an administrator chose is changed before anything else, and only then is the person signed in', async t => {
  const p = await page({ query: '?panel=1', mustChange: true }); t.onTestFinished(p.close)
  await p.signInWith('fixture', 'right-password')
  expect(p.$('sheetCard').querySelector('h2').textContent).toBe('先设一个新密码')
  expect(p.server.signedIn).toBe(false)
  await p.fill('changeForm', { newPassword: 'my-own-password', repeatPassword: 'not-the-same' })
  expect(p.$('msg').textContent).toBe('两次输入的新密码不一样')
  await p.fill('changeForm', { newPassword: 'my-own-password', repeatPassword: 'my-own-password' })
  expect(p.requests.filter(r => r.path.endsWith('login')).at(-1).body).toEqual({ login: 'fixture', password: 'right-password', newPassword: 'my-own-password', entry: 'home' })
  expect(p.navigations).toHaveLength(1)
})

test('with an OIDC provider the card has its button; it remembers what it was for and leaves for the provider', async t => {
  const p = await page({ query: '?code=ABCD-EFGH', login: { oidc: { label: '用公司账号登录' }, signup: { enabled: false } } }); t.onTestFinished(p.close)
  p.$('go').click(); await flush()
  expect(p.$('oidcGo').textContent).toBe('用公司账号登录')
  p.$('oidcGo').click(); await flush()
  expect(JSON.parse(p.window.sessionStorage.getItem('potluck-login-intent'))).toMatchObject({ what: 'confirm:ABCD-EFGH' })
  expect(p.navigations).toHaveLength(1)
  // The provider's round trip comes back to this very card, marked as such.
  expect(p.script).toContain("location.assign(authBase + 'oidc/start?next=' + encodeURIComponent(backHere()))")
  // Without a provider there is no such button.
  const plain = await page({ query: '?panel=1' }); t.onTestFinished(plain.close)
  expect(plain.$('oidcGo')).toBeNull()
})

test('back from the provider with an error, the sign-in card says what went wrong in words', async t => {
  for (const [code, words] of [['oidc_not_linked', '这个外部账号还没有开通搭伙，请联系管理员'], ['account_disabled', '你的搭伙账号已停用，请联系管理员'], ['oidc_state', '这次登录没接上，再登录一次就好'], ['whatever', '登录没有成功，请再试一次']]) {
    const p = await page({ query: `?login_error=${code}`, login: { oidc: { label: '用公司账号登录' } } }); t.onTestFinished(p.close)
    expect(p.$('loginForm')).not.toBeNull()
    expect(p.$('msg').textContent).toBe(words)
  }
})

test('sign-up shows only where the server allows it, with the invitation code it asks for', async t => {
  const closed = await page({ query: '?panel=1' }); t.onTestFinished(closed.close)
  expect(closed.$('signupGo')).toBeNull()
  expect(closed.$('sheetCard').textContent).toContain('还没有账号的，请找管理员开一个')
  const open = await page({ query: '?panel=1', login: { oidc: null, signup: { enabled: true, inviteCode: true } }, routes: { signup: (body, server) => { server.signedIn = true; return json({ user: USER }, 201) } } }); t.onTestFinished(open.close)
  open.$('signupGo').click(); await flush()
  expect(open.$('signupCode')).not.toBeNull()
  await open.fill('signupForm', { signupLogin: 'new.person', signupName: '新同事', signupPassword: 'a-long-password', signupCode: 'invite-123' })
  expect(open.requests.find(r => r.path.endsWith('signup')).body).toEqual({ login: 'new.person', name: '新同事', password: 'a-long-password', inviteCode: 'invite-123' })
  expect(open.navigations).toHaveLength(1)
})

test('a one-time set-password link: the card names the login, sets the password and signs in; a used one says so', async t => {
  const routes = { 'password-link/describe': body => body.token === 'zyp_good' ? json({ login: 'zhang.san', name: '张三', expiresAt: '2027-01-01T00:00:00Z' }) : json({ error: 'x' }, 404), 'password-link': (_body, server) => { server.signedIn = true; return json({ user: USER }) } }
  const p = await page({ query: '?setup=zyp_good', routes }); t.onTestFinished(p.close)
  expect(p.$('sheetCard').querySelector('h2').textContent).toBe('设置登录密码')
  expect(p.$('sheetCard').textContent).toContain('zhang.san')
  await p.fill('setupForm', { newPassword: 'my-own-password', repeatPassword: 'different' })
  expect(p.$('msg').textContent).toBe('两次输入的新密码不一样')
  await p.fill('setupForm', { newPassword: 'my-own-password', repeatPassword: 'my-own-password' })
  expect(p.requests.find(r => r.path.endsWith('auth/password-link')).body).toEqual({ token: 'zyp_good', password: 'my-own-password' })
  expect(p.$('sheetCard').querySelector('h2').textContent).toBe('密码设好了，已登录')
  const used = await page({ query: '?setup=zyp_used', routes }); t.onTestFinished(used.close)
  expect(used.$('sheetCard').querySelector('h2').textContent).toBe('这个链接无效、已用过或已过期')
})

test('changing one\'s own password asks for the current one, after signing in', async t => {
  const p = await page({ url: 'https://potluck.example/', query: '?password=1', routes: { password: body => body.currentPassword === 'right-password' ? json({ changed: true }) : json({ error: '现在的密码不对', code: 'WRONG_PASSWORD' }, 403) } }); t.onTestFinished(p.close)
  expect(p.$('sheetCard').querySelector('h2').textContent).toBe('先登录，再改密码')
  await p.signInWith('fixture', 'right-password')
  expect(p.$('sheetCard').querySelector('h2').textContent).toBe('修改密码')
  await p.fill('passwordForm', { currentPassword: 'wrong', newPassword: 'a-new-password', repeatPassword: 'a-new-password' })
  expect(p.$('msg').textContent).toBe('现在的密码不对')
  await p.fill('passwordForm', { currentPassword: 'right-password', newPassword: 'a-new-password', repeatPassword: 'a-new-password' })
  expect(p.$('sheetCard').querySelector('h2').textContent).toBe('密码改好了')
})

// A clock the test turns by hand: the page's timers and its "now" both read it, so a beat that takes eight seconds
// on screen takes none here. The document is said to be showing, as jsdom calls every page hidden.
// What a person can read on the page: the body without its scripts.
function shown(document) {
  const body = document.body.cloneNode(true)
  body.querySelectorAll('script').forEach(node => node.remove())
  return body.textContent
}

function handClock(window, { reducedMotion = false } = {}) {
  let now = 0, seq = 0
  const due = new Map()
  window.setTimeout = (fn, ms = 0) => { due.set(++seq, { at: now + Math.max(0, Number(ms) || 0), fn, seq }); return seq }
  window.clearTimeout = id => { due.delete(id) }
  Object.defineProperty(window, 'performance', { value: { now: () => now }, configurable: true })
  Object.defineProperty(window.document, 'hidden', { get: () => false, configurable: true })
  window.matchMedia = query => ({ matches: reducedMotion && /prefers-reduced-motion/.test(query), addEventListener() {}, removeEventListener() {} })
  return {
    advance(ms) {
      const until = now + ms
      for (;;) {
        const next = [...due.values()].filter(t => t.at <= until).sort((x, y) => x.at - y.at || x.seq - y.seq)[0]
        if (!next) break
        due.delete(next.seq); now = next.at; next.fn()
      }
      now = until
    },
  }
}

// Installing has one way: words to paste to one's own AI assistant. They carry the download address (no credential),
// the page's own address and the Skill's first-run check. Nothing about a zip to unpack by hand, an internal tool or tokens.
for (const [where, url, download, home] of [
  ['own domain', 'https://potluck.example/', 'https://potluck.example/api/auth/skill?lang=zh-CN', 'https://potluck.example/'],
  ['long address', LOGIN_PATH, 'https://workspace.test/api/ov-platform/auth/skill?lang=zh-CN', LOGIN_PATH],
]) test(`安装只有一条路：复制给 AI 助手的那段话带下载地址、首页地址和自检（${where}）`, async t => {
  const p = await page({ url }); t.onTestFinished(p.close)
  const prompt = p.$('installPrompt').textContent
  const lines = prompt.split('\n')
  expect(lines).toHaveLength(7)
  // The person is not technical: the assistant finds the cause, fixes and retries by itself. It comes to the person
  // for two things only, a sign-in to confirm in the browser and a yes or no.
  expect(lines[0]).toContain('遇到报错你自己查原因、自己修、自己重试，不要把报错发给我让我处理')
  expect(lines[0]).toContain('只有两种事找我：要我在浏览器里登录确认，或者问我一句「是」还是「否」')
  expect(prompt).not.toMatch(/原始报错|原样发给我[^，。]*报错|我在自己的终端/)
  expect(lines[1]).toMatch(/^1\. .*python --version.*python3/)
  // No Python yet: the assistant installs it first, on either system, instead of stopping there.
  expect(lines[1]).toContain('winget install -e --id Python.Python.3.12')
  expect(lines[1]).toContain('brew install python')
  expect(lines[1]).toContain('python.org')
  expect(lines[2]).toMatch(/^2\. /)
  expect(lines[2].endsWith(`：${download}`)).toBe(true)
  expect(lines[2]).toContain('连不上搭伙')
  expect(lines[3]).toMatch(/^3\. .*skills 目录.*potluck 目录/)
  // The check is the Skill's own first-run command, the one SKILL.md names; no other command is made up here.
  expect(lines[4]).toMatch(/^4\. 运行 python scripts\/potluck\.py start。这是搭伙的首次自检/)
  expect(lines[4]).toContain('不要向我要密码')
  // The end is every check passing, automatic memory included, not just a report of what failed.
  expect(lines[5]).toMatch(/^5\. 跑完后逐项确认都通过：登录.*项目.*试查.*自动记忆/)
  expect(lines[5]).toContain('python scripts/potluck.py hooks status')
  // Not on yet (the check stopped early, say for someone with no project): `hooks ensure` turns it on for the
  // assistants on this machine only, leaves alone one the person turned off, and says "blocked" instead of failing
  // when the assistant may not write its settings. Only then does the person run an install, for this assistant alone.
  expect(lines[5]).toContain('不是就运行 python scripts/potluck.py hooks ensure 再看一次')
  // Off because the person turned it off: asked first, left off on a no. Either way it is turned on by the person,
  // in their own terminal, for this assistant alone, and looked at again afterwards.
  expect(lines[5]).toContain('哪项没过，照它给的处理办法自己修，修完再核对，最多三轮')
  expect(lines[5]).toMatch(/回 off 是我以前自己关的，回 blocked 是写配置被拦了：这两种都只问我一句「要不要打开自动记忆」，我说否就算了，我说是你就运行/)
  expect(lines[5]).toContain('python scripts/potluck.py hooks install --client claude')
  expect(lines[5]).toContain('弹出授权时提醒我点允许，然后再看一次')
  // What is left unfixed is said in plain words, never as a pasted error.
  expect(lines[5]).toContain('只说哪一项没开、不影响什么，不要贴报错')
  expect(lines[5]).not.toMatch(/hooks install(?! --client)/)
  expect(lines[6]).toBe(`搭伙首页：${home}`)
  // Only commands the Skill really has: start, and hooks with its status, ensure and install actions and the clients named.
  expect([...prompt.matchAll(/python[^\s，。]* scripts\/potluck\.py (\w[\w-]*)( \w+)?/g)].map(m => m[1] + (m[2] || ''))).toEqual(['start', 'hooks status', 'hooks ensure', 'hooks install'])
  const skill = name => readFile(new URL(`../server/skill-assets/${name}`, import.meta.url), 'utf8')
  expect(await skill('potluck.py')).toContain("sub.add_parser('start'")
  const hooks = await skill('potluck_hooks.py')
  for (const action of ['status', 'ensure', 'install']) expect(hooks).toMatch(new RegExp(`hooks\\.add_argument\\('action', choices=\\[[^\\]]*'${action}'`))
  for (const client of ['claude', 'codex', 'antigravity']) expect(hooks).toMatch(new RegExp(`hooks\\.add_argument\\('--client', choices=\\[[^\\]]*'${client}'`))
  const copied = []
  Object.defineProperty(p.window.navigator, 'clipboard', { value: { writeText: async text => { copied.push(text) } }, configurable: true })
  p.$('copyPrompt').click()
  expect(copied).toEqual([prompt])
  // No second way on the page: no download button, no table of folders, no link to the package.
  const text = shown(p.document)
  expect(text).toContain(prompt)
  expect(text.replace(prompt, '')).not.toMatch(/下载安装包|安装包|手动解压|放到哪|\.zip/)
  expect(p.$('downloadSkill')).toBeNull()
  expect(p.document.querySelector('a[download], a[href$="/skill"], details, table')).toBeNull()
  expect(p.document.querySelectorAll('#install button')).toHaveLength(3) // copy, unfold the words, and the phone-only way into the panel
  expect(text).not.toMatch(unwantedWordsOr('[!！]'))
  expect(text).not.toMatch(/\p{Extended_Pictographic}/u)
  expect([...p.document.querySelectorAll('a[href]')].filter(a => INTERNAL_TOOLS.test(a.getAttribute('href')))).toEqual([])
})

test('复制成功：按钮、那段话的边框和底下那行一起变，过一会儿按钮还原', async t => {
  let clock
  const p = await page({ url: 'https://potluck.example/', prepare: window => { clock = handClock(window) } }); t.onTestFinished(p.close)
  const button = p.$('copyPrompt'), label = p.$('copyPromptLabel'), card = p.$('installPrompt'), bar = p.$('nextStepBar')
  expect(label.textContent).toBe('复制安装指令')
  expect(bar.textContent).toContain('装好后点开助手发给你的链接')
  // Once after loading the button draws the eye; it does not keep doing so.
  expect(button.classList.contains('is-hint')).toBe(false)
  clock.advance(1200)
  expect(button.classList.contains('is-hint')).toBe(true)
  button.click()
  expect(button.classList.contains('is-hint')).toBe(false)
  expect(button.classList.contains('is-copied')).toBe(true)
  expect(label.textContent).toBe('已复制，去发给 AI 助手')
  expect(card.classList.contains('is-copied')).toBe(true)
  expect(card.classList.contains('is-flash')).toBe(true)
  clock.advance(200)
  expect(bar.classList.contains('is-active')).toBe(true)
  expect(bar.textContent).toContain('接下来')
  expect(bar.textContent).toContain('切到你的 AI 助手窗口粘贴发送')
  clock.advance(3200)
  expect(button.classList.contains('is-copied')).toBe(false)
  expect(label.textContent).toBe('复制安装指令')
  expect(card.classList.contains('is-copied')).toBe(false)
  expect(bar.classList.contains('is-active')).toBe(true) // what to do next stays
})

test('减少动效时复制成功只换样式，不闪、不引人注意地动', async t => {
  let clock
  const p = await page({ url: 'https://potluck.example/', prepare: window => { clock = handClock(window, { reducedMotion: true }) } }); t.onTestFinished(p.close)
  expect(p.document.documentElement.classList.contains('rm')).toBe(true)
  clock.advance(2000)
  expect(p.$('copyPrompt').classList.contains('is-hint')).toBe(false)
  p.$('copyPrompt').click()
  expect(p.$('copyPrompt').classList.contains('is-copied')).toBe(true)
  expect(p.$('installPrompt').classList.contains('is-copied')).toBe(true)
  expect(p.$('installPrompt').classList.contains('is-flash')).toBe(false)
  expect(p.$('nextStepBar').classList.contains('is-active')).toBe(true)
})

// Four features under the install card: a tab shows its own panel, and left alone the next one comes up every 9 seconds,
// in full motion and with motion reduced alike (reduced only drops the movement and the countdown line).
for (const [mode, options, query] of [
  ['正常', {}, ''],
  ['系统设了减少动效', { reducedMotion: true }, ''],
  ['地址强制减少动效', {}, '?motion=off'],
]) test(`四个功能点标签切换、没人碰时自己轮着换（${mode}）`, async t => {
  let clock
  const p = await page({ url: 'https://potluck.example/', query, prepare: window => { clock = handClock(window, options) } }); t.onTestFinished(p.close)
  const tabs = [0, 1, 2, 3].map(i => p.$('ftTab' + i)), panels = [...p.document.querySelectorAll('.ft-item')]
  const shown = () => panels.map(panel => panel.classList.contains('is-active'))
  expect(p.html.indexOf('id="install"')).toBeLessThan(p.html.indexOf('id="features"')) // installing comes first
  expect(tabs.map(tab => tab.querySelector('b').textContent)).toEqual(['团队记忆', '私信和群', '任务', '目标和值守'])
  expect(panels.map(panel => panel.id)).toEqual(['ft-share', 'ft-message', 'ft-task', 'ft-goal'])
  expect(tabs.map(tab => tab.getAttribute('aria-controls'))).toEqual(panels.map(panel => panel.id))
  expect(p.document.querySelectorAll('.ft-mock-tag')).toHaveLength(4)
  expect(p.window.__stage).toBeUndefined()
  expect(p.document.documentElement.classList.contains('rm')).toBe(mode !== '正常')
  expect(p.window.__features.state()).toEqual({ at: 0, playing: true, beat: 0 })
  expect(shown()).toEqual([true, false, false, false])
  // The picture beside it plays its steps one after another: nothing lit yet, then the first words, then the rest.
  const lit = panel => [...panel.querySelectorAll('.b.on')].length
  const now = panel => [...panel.querySelectorAll('.ft-flow li.is-now')].map(li => li.textContent)
  expect(lit(panels[0])).toBe(0)
  clock.advance(600)
  expect(p.window.__features.state().beat).toBe(1)
  expect(now(panels[0])).toEqual(['你说一句'])
  expect(panels[0].querySelector('.m-doc.is-new').classList.contains('on')).toBe(false)
  clock.advance(2600)
  expect(p.window.__features.state().beat).toBe(3)
  expect(panels[0].querySelector('.m-doc.is-new').classList.contains('on')).toBe(true) // confirmed, so it is in the project
  expect(now(panels[0])).toEqual(['确认后存进项目'])
  clock.advance(5700)
  expect(p.window.__features.state()).toMatchObject({ at: 0, beat: 5 })
  expect(now(panels[0])).toEqual(['同事的 AI 查得到'])
  clock.advance(200)
  expect(p.window.__features.state().beat).toBe(0) // the next one starts from its first step
  expect(lit(panels[0])).toBe(0)
  expect(shown()).toEqual([false, true, false, false])
  expect(tabs.map(tab => tab.getAttribute('aria-selected'))).toEqual(['false', 'true', 'false', 'false'])
  expect(tabs.map(tab => tab.tabIndex)).toEqual([-1, 0, -1, -1])
  // One place, several looks in turn: the message's state walks 未读 → 已读 → 处理中 → 已完成, one at a time.
  clock.advance(8800)
  expect([...panels[1].querySelectorAll('.m-card-h .sw .on')].map(n => n.textContent)).toEqual(['小陈 已完成'])
  clock.advance(100 + 9000 * 2) // 100 ms short of the next turn above
  expect(p.window.__features.state().at).toBe(0) // and round again

  tabs[3].click()
  expect(shown()).toEqual([false, false, false, true])
  expect(tabs[3].classList.contains('is-run')).toBe(true)
  clock.advance(8900) // a click starts the nine seconds over
  expect(p.window.__features.state().at).toBe(3)
  // A pointer resting on it holds it there; leaving lets it go on.
  p.$('ftStage').dispatchEvent(new p.window.Event('mouseenter'))
  expect(p.window.__features.state().playing).toBe(false)
  expect(p.$('ftTabs').classList.contains('is-paused')).toBe(true)
  clock.advance(30000)
  expect(p.window.__features.state().at).toBe(3)
  p.$('ftStage').dispatchEvent(new p.window.Event('mouseleave'))
  expect(p.$('ftTabs').classList.contains('is-paused')).toBe(false)
  clock.advance(9100)
  expect(p.window.__features.state().at).toBe(0)
  // The arrow keys walk the tabs.
  tabs[0].dispatchEvent(new p.window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))
  expect(p.window.__features.state().at).toBe(3)
  expect(p.document.activeElement).toBe(tabs[3])
})

test('原型里的演示条和假登录不在真页面上；定格入口没有可见的地方', async t => {
  const p = await page({ url: 'https://potluck.example/' }); t.onTestFinished(p.close)
  expect(p.document.querySelector('.demo, #demoDock, #simPopup, .sim-popup')).toBeNull()
  expect(shown(p.document)).not.toMatch(/演示|模拟/)
  expect(p.html).not.toMatch(/nodemo|FOLLOW_SYSTEM_MOTION|data-st=/)
  expect(p.html).not.toMatch(/\sstyle="/) // the page's CSP lets in no inline style attribute
  for (const link of p.document.querySelectorAll('a[href]')) expect(link.getAttribute('href')).toBe('#top')
})

test('页面脚本里没有同名的函数顶在一起', async t => {
  const p = await page({ url: 'https://potluck.example/' }); t.onTestFinished(p.close)
  const names = [...p.script.matchAll(/^  function (\w+)\(/gm)].map(m => m[1])
  expect(names.length).toBeGreaterThan(10)
  expect(names.filter((name, i) => names.indexOf(name) !== i)).toEqual([])
  expect(p.script).not.toContain('initStory')
})

// The words are for the assistant, so the card shows their opening lines only until asked; what is copied is always all of them.
test('安装指令默认只露开头，点「展开全文」才全显示；复制出去的始终是全文', async t => {
  const p = await page({ url: 'https://potluck.example/' }); t.onTestFinished(p.close)
  const fold = p.$('promptFold'), button = p.$('promptFoldBtn')
  expect(fold.classList.contains('is-folded')).toBe(true)
  expect(button.getAttribute('aria-expanded')).toBe('false')
  expect(p.$('promptFoldLabel').textContent).toBe('展开全文')
  const copied = []
  Object.defineProperty(p.window.navigator, 'clipboard', { value: { writeText: async text => { copied.push(text) } }, configurable: true })
  p.$('copyPrompt').click()
  expect(copied).toEqual([p.$('installPrompt').textContent])
  expect(copied[0].split('\n')).toHaveLength(7)
  button.click()
  expect(fold.classList.contains('is-folded')).toBe(false)
  expect(button.getAttribute('aria-expanded')).toBe('true')
  expect(p.$('promptFoldLabel').textContent).toBe('收起')
  button.click()
  expect(fold.classList.contains('is-folded')).toBe(true)
})

// The desktop client opens /client: the same page and the same sign-in, shown as one card with one button.
test('客户端入口 /client 只有一张欢迎卡：一个按钮走同一套登录，首页其余部分不出现', async t => {
  const p = await page({ url: 'https://potluck.example/client', client: true, signedIn: true }); t.onTestFinished(p.close)
  expect(p.document.documentElement.getAttribute('data-client')).toBe('1')
  const gate = p.$('clientGate')
  expect(gate.hidden).toBe(false)
  // No logo on it: four pieces of movable type setting three phrases in turn, read out as one image.
  expect(gate.querySelector('svg, img')).toBeNull()
  const press = gate.querySelector('.press')
  expect(press.getAttribute('role')).toBe('img')
  expect(press.getAttribute('aria-label')).toBe('消息即达；一键交办；随时待命')
  const type = [...press.querySelectorAll('.type')]
  expect(type).toHaveLength(4)
  expect([0, 1, 2].map(n => type.map(x => x.children[n].textContent).join(''))).toEqual(['消息即达', '一键交办', '随时待命'])
  // Around the type, for the eye only: the case the pieces are picked from (each piece of every phrase is in it), and an ink roller, all inside one frame.
  const typecase = [...gate.querySelectorAll('.typecase i')]
  expect(typecase).toHaveLength(36)
  for (const n of [1, 2, 3]) expect(typecase.filter(x => x.classList.contains('p' + n)).map(x => x.textContent).sort()).toEqual([...['消息即达', '一键交办', '随时待命'][n - 1]].sort())
  for (const part of ['.typecase', '.press-roller']) expect(gate.querySelector(part).getAttribute('aria-hidden')).toBe('true')
  expect(gate.querySelector('.rig').contains(gate.querySelector('.typecase')) && gate.querySelector('.rig').contains(press)).toBe(true)
  expect(gate.querySelector('.proof')).toBeNull()
  // Nothing under the button: no line about whose sign-in this is.
  expect(gate.textContent).not.toMatch(/统一登录|飞书|扫码/)
  expect(gate.querySelectorAll('button')).toHaveLength(1)
  expect(gate.querySelector('button').textContent).toBe('登录')
  expect(gate.textContent).not.toMatch(/安装|Skill|python/i)
  // The rest of the home page is hidden by the stylesheet, on this attribute alone.
  expect(p.html).toMatch(/html\[data-client\] :is\(\.topbar, main, \.footer\) \{ display: none; \}/)
  // Opening the page asks nothing; the button signs out whoever the window still holds, then shows the form.
  expect(p.requests).toEqual([])
  gate.querySelector('button').click()
  await flush()
  expect(p.paths()).toEqual(['logout'])
  expect(p.$('sheet').hidden).toBe(false)
  expect(p.$('loginForm')).not.toBeNull()
})

test('平时的首页不带客户端入口：那张卡在页面里但不显示', async t => {
  const p = await page({ url: 'https://potluck.example/' }); t.onTestFinished(p.close)
  expect(p.document.documentElement.hasAttribute('data-client')).toBe(false)
  expect(p.$('clientGate').hidden).toBe(true)
})
