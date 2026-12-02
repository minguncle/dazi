// @vitest-environment node
// Signing in, the device login, invitations and the account in both languages (docs/i18n.md): every answer has a
// stable code, its words are in the request's language, and the language a person picks is kept where it belongs.
import { expect, test } from 'vitest'
import express from 'express'
import { createMemoryIdentityStore } from '../server/identity-store.mjs'
import { createMemoryAccountStore } from '../server/account-store.mjs'
import { createMemorySessionStore, createWebSessions } from '../server/web-session.mjs'
import { registerIdentityRoutes } from '../server/identity-routes.mjs'
import { createPlatformManagementAuth, normalizePlatformPrefix, usesRouteOwnedSkillAuth } from '../server/platform-management-auth.mjs'
import { FAST_PASSWORD_PARAMS, hashPassword } from '../server/passwords.mjs'
import { createLoginLimiter } from '../server/login-limits.mjs'
import { i18nMiddleware } from '../server/i18n/index.mjs'
import { t } from './test/i18n.mjs'

async function world(t_, { oidc = null, loginLimits } = {}) {
  const identity = createMemoryIdentityStore(), accounts = createMemoryAccountStore({ identity })
  const sessions = createWebSessions({ store: createMemorySessionStore(), identity, publicUrl: () => '' })
  const app = express()
  app.use(i18nMiddleware())
  app.use(normalizePlatformPrefix)
  app.use(createPlatformManagementAuth({ sessions }))
  app.use((req, res, next) => usesRouteOwnedSkillAuth(req.path) ? next() : express.json()(req, res, next))
  registerIdentityRoutes(app, {
    store: identity, accounts, sessions, passwordParams: FAST_PASSWORD_PARAMS, oidc, loginLimiter: createLoginLimiter(loginLimits),
    projects: async () => [], publicBase: (req, { relative } = {}) => relative ? '/api/ov-platform' : `http://${req.get('host')}/api/ov-platform`,
  })
  const listener = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  t_.onTestFinished(() => listener.close())
  const origin = `http://127.0.0.1:${listener.address().port}`
  // A page of this site; `headers` say the language (or not: Node's own fetch then sends Accept-Language: *).
  const call = async (method, path, { body, headers = {} } = {}) => {
    const response = await fetch(`${origin}/api/ov-platform${path}`, { method, redirect: 'manual', headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    const text = await response.text()
    let data; try { data = JSON.parse(text) } catch { data = text }
    const setCookie = response.headers.getSetCookie()
    return { status: response.status, data, setCookie, headers: response.headers, session: setCookie.map(line => line.split(';')[0]).find(line => line.startsWith('potluck_session=zps_')) ?? null }
  }
  const make = async (login, extra = {}) => accounts.createAccount({ login, name: extra.name ?? login, passwordHash: await hashPassword(`${login}-password`, FAST_PASSWORD_PARAMS), ...extra })
  return { identity, accounts, call, make, origin }
}
const zh = { 'Accept-Language': 'zh-CN,zh;q=0.9' }, en = { 'Accept-Language': 'en-US,en;q=0.9' }

test('a failed sign-in: the same code in every language, the words in the request\'s', async t_ => {
  const w = await world(t_)
  await w.make('dana')
  const wrong = { login: 'dana', password: 'not-it' }
  expect((await w.call('POST', '/auth/login', { body: wrong, headers: zh })).data).toEqual({ error: '登录名或密码不对', code: 'LOGIN_FAILED' })
  expect((await w.call('POST', '/auth/login', { body: wrong, headers: en })).data).toEqual({ error: 'The login name or password is incorrect.', code: 'LOGIN_FAILED' })
  // No language at all (a command line): English.
  expect((await w.call('POST', '/auth/login', { body: wrong })).data).toEqual({ error: t('en', 'auth.error.LOGIN_FAILED'), code: 'LOGIN_FAILED' })
  // What the page says it shows beats the browser; the browser's own choice (the cookie) beats Accept-Language.
  expect((await w.call('POST', '/auth/login', { body: wrong, headers: { ...en, 'X-Potluck-Lang': 'zh-CN' } })).data.error).toBe('登录名或密码不对')
  expect((await w.call('POST', '/auth/login', { body: wrong, headers: { ...en, Cookie: 'potluck_lang=zh-CN' } })).data.error).toBe('登录名或密码不对')
  // The other refusals of the form, with their codes.
  expect((await w.call('POST', '/auth/login', { body: { login: 'dana', password: '' }, headers: en })).data).toEqual({ error: 'Enter your login name and password.', code: 'LOGIN_FIELDS_MISSING' })
  expect((await w.call('POST', '/auth/login', { body: { ...wrong, extra: 1 }, headers: zh })).data).toEqual({ error: '请求包含不支持的字段', code: 'REQUEST_FIELDS_UNSUPPORTED' })
  expect(await w.call('POST', '/auth/login', { body: wrong, headers: { ...en, 'Sec-Fetch-Site': 'cross-site' } })).toMatchObject({ status: 403, data: { code: 'REQUEST_CROSS_SITE', error: t('en', 'api.error.REQUEST_CROSS_SITE') } })
})

test('held back after too many tries: the wait is said in minutes, one or many', async t_ => {
  const w = await world(t_, { loginLimits: { ip: { limit: 50, windowMs: 60_000 }, account: { limit: 2, windowMs: 60_000 } } })
  await w.make('sam')
  for (let i = 0; i < 2; i++) await w.call('POST', '/auth/login', { body: { login: 'sam', password: 'guess' } })
  const held = await w.call('POST', '/auth/login', { body: { login: 'sam', password: 'sam-password' }, headers: en })
  expect(held.status).toBe(429)
  expect(held.data.code).toBe('LOGIN_RATE_LIMITED')
  const minutes = Math.ceil(Number(held.headers.get('retry-after')) / 60)
  expect(held.data.error).toBe(t('en', 'auth.error.LOGIN_RATE_LIMITED', { count: minutes }))
  expect(held.data.error).toMatch(minutes === 1 ? /in 1 minute\.$/ : /in \d+ minutes\.$/)
  expect((await w.call('POST', '/auth/login', { body: { login: 'sam', password: 'sam-password' }, headers: zh })).data.error).toBe(`失败次数太多，请 ${minutes} 分钟后再试`)
})

test('a password set by someone else, and the new one checked: codes, and words in each language', async t_ => {
  const w = await world(t_)
  await w.make('jo', { mustChange: true })
  expect((await w.call('POST', '/auth/login', { body: { login: 'jo', password: 'jo-password' }, headers: en })).data).toEqual({ error: t('en', 'auth.error.PASSWORD_CHANGE_REQUIRED'), code: 'PASSWORD_CHANGE_REQUIRED' })
  expect((await w.call('POST', '/auth/login', { body: { login: 'jo', password: 'jo-password', newPassword: 'short' }, headers: en })).data).toEqual({ error: 'The password must be at least 8 characters long.', code: 'PASSWORD_TOO_SHORT' })
  expect((await w.call('POST', '/auth/login', { body: { login: 'jo', password: 'jo-password', newPassword: 'jo-password' }, headers: zh })).data).toEqual({ error: '新密码不能和现在的一样', code: 'PASSWORD_UNCHANGED' })
  expect((await w.call('POST', '/auth/signup', { body: { login: 'x', name: 'x', password: 'long-enough-1' }, headers: en })).data).toEqual({ error: t('en', 'auth.error.SIGNUP_CLOSED'), code: 'SIGNUP_CLOSED' })
})

test('the device login and invitations: codes in every language, and a login without a label named in its starter\'s language', async t_ => {
  const w = await world(t_)
  for (const [headers, words] of [[en, 'This code doesn\'t exist or has expired.'], [zh, '验证码不存在或已过期']]) {
    expect(await w.call('GET', '/auth/device?code=BCDF-2345', { headers })).toMatchObject({ status: 404, data: { error: words, code: 'DEVICE_CODE_EXPIRED' } })
  }
  expect(await w.call('POST', '/auth/device/token', { body: { deviceCode: 'zyd_unknown' }, headers: en })).toMatchObject({ status: 404, data: { code: 'DEVICE_CODE_INVALID', error: t('en', 'auth.error.DEVICE_CODE_INVALID') } })
  expect(await w.call('POST', '/auth/invites/describe', { body: { token: 'zyi_nothing' }, headers: zh })).toMatchObject({ status: 404, data: { code: 'INVITE_INVALID', error: '邀请链接无效、已过期或已作废' } })
  const english = await w.call('POST', '/auth/device', { body: {}, headers: en }), chinese = await w.call('POST', '/auth/device', { body: {}, headers: zh })
  expect((await w.call('GET', `/auth/device?code=${english.data.userCode}`)).data).toMatchObject({ kind: 'cli', label: 'Command line' })
  expect((await w.call('GET', `/auth/device?code=${chinese.data.userCode}`)).data).toMatchObject({ kind: 'cli', label: '命令行登录' })
  // Approving needs someone signed in in this browser, said in English here.
  expect(await w.call('POST', '/auth/device/approve', { body: { userCode: english.data.userCode }, headers: en })).toMatchObject({ status: 401, data: { code: 'SIGN_IN_NEEDED', error: 'Please sign in to Potluck first.' } })
  // Approved, the token comes with the person's language setting, for the command line to follow from the start.
  const dana = await w.make('dana-cli')
  await w.identity.setLocale(dana.id, 'en')
  const browser = (await w.call('POST', '/auth/login', { body: { login: 'dana-cli', password: 'dana-cli-password' }, headers: zh })).session
  expect((await w.call('POST', '/auth/device/approve', { body: { userCode: chinese.data.userCode }, headers: { Cookie: browser } })).status).toBe(200)
  expect((await w.call('POST', '/auth/device/token', { body: { deviceCode: chinese.data.deviceCode } })).data).toMatchObject({ status: 'approved', token: expect.stringMatching(/^zyu_/), locale: 'en' })
})

test('the language setting: in the browser when signed out, with the account when signed in, and the command line reads it', async t_ => {
  const w = await world(t_)
  // Signed out: nothing chosen yet, and what that comes to is the browser's language.
  expect((await w.call('GET', '/auth/preferences', { headers: zh })).data).toEqual({ locale: 'auto', resolved: 'zh-CN', locales: ['zh-CN', 'en'] })
  const chosen = await w.call('PUT', '/auth/preferences', { body: { locale: 'en' }, headers: zh })
  expect(chosen.data).toEqual({ locale: 'en', resolved: 'en', locales: ['zh-CN', 'en'] })
  expect(chosen.setCookie).toEqual(['potluck_lang=en; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax'])
  expect((await w.call('GET', '/auth/preferences', { headers: { ...zh, Cookie: 'potluck_lang=en' } })).data).toMatchObject({ locale: 'en', resolved: 'en' })
  // Back to following the browser: the cookie goes.
  const auto = await w.call('PUT', '/auth/preferences', { body: { locale: 'auto' }, headers: { ...zh, Cookie: 'potluck_lang=en' } })
  expect(auto.data).toMatchObject({ locale: 'auto', resolved: 'zh-CN' })
  expect(auto.setCookie).toEqual(['potluck_lang=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax'])
  // Refused: a language there is not, a field there is not, and a change from another site's page.
  expect(await w.call('PUT', '/auth/preferences', { body: { locale: 'fr' }, headers: en })).toMatchObject({ status: 400, data: { code: 'LOCALE_INVALID' } })
  expect(await w.call('PUT', '/auth/preferences', { body: { locale: 'en', theme: 'dark' }, headers: en })).toMatchObject({ status: 400, data: { code: 'REQUEST_FIELDS_UNSUPPORTED' } })
  expect(await w.call('PUT', '/auth/preferences', { body: { locale: 'en' }, headers: { ...en, 'Sec-Fetch-Site': 'cross-site' } })).toMatchObject({ status: 403, setCookie: [] })

  // Signed in: kept with the account, and in this browser.
  const user = await w.make('lee')
  const session = (await w.call('POST', '/auth/login', { body: { login: 'lee', password: 'lee-password' }, headers: zh })).session
  const saved = await w.call('PUT', '/auth/preferences', { body: { locale: 'en' }, headers: { ...zh, Cookie: session } })
  expect(saved.data).toMatchObject({ locale: 'en', resolved: 'en' })
  expect(saved.setCookie).toEqual(['potluck_lang=en; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax'])
  expect((await w.identity.getUser(user.id)).locale).toBe('en')
  // Their answers are in their language now, whatever the browser says; a page that says what it shows still wins.
  const wrongCurrent = { currentPassword: 'nope', newPassword: 'a-new-password-1' }
  expect((await w.call('POST', '/auth/password', { body: wrongCurrent, headers: { ...zh, Cookie: session } })).data).toEqual({ error: 'The current password is incorrect.', code: 'WRONG_PASSWORD' })
  expect((await w.call('POST', '/auth/password', { body: wrongCurrent, headers: { ...zh, Cookie: session, 'X-Potluck-Lang': 'zh-CN' } })).data.error).toBe('现在的密码不对')

  // The command line: its token reads the setting (to follow it when POTLUCK_LANG says nothing) and may change it.
  const token = (await w.call('POST', '/auth/tokens', { body: { label: 'laptop' }, headers: { Cookie: session } })).data.token
  const bearer = { Authorization: `Bearer ${token}` }
  expect((await w.call('GET', '/auth/me', { headers: bearer })).data.locale).toBe('en')
  const fromCli = await w.call('PUT', '/auth/preferences', { body: { locale: 'zh-CN' }, headers: bearer })
  expect(fromCli).toMatchObject({ data: { locale: 'zh-CN', resolved: 'zh-CN' }, setCookie: [] })
  expect((await w.call('GET', '/auth/preferences', { headers: bearer })).data.locale).toBe('zh-CN')
  await w.call('PUT', '/auth/preferences', { body: { locale: 'auto' }, headers: bearer })
  expect((await w.identity.getUser(user.id)).locale).toBeUndefined()
  expect((await w.call('GET', '/auth/me', { headers: bearer })).data.locale).toBe('auto')
  // A token without a label is named in the language of whoever made it.
  expect((await w.call('POST', '/auth/tokens', { body: {}, headers: { ...zh, Cookie: session } })).data.label).toBe('个人令牌')
})

test('signing in keeps the language: a choice made before becomes the account\'s, and an account\'s reaches a browser without one', async t_ => {
  const w = await world(t_)
  const ann = await w.make('ann'), bo = await w.make('bo')
  // Picked English on the home page, then signed in: the account follows.
  const signedIn = await w.call('POST', '/auth/login', { body: { login: 'ann', password: 'ann-password' }, headers: { ...zh, Cookie: 'potluck_lang=en' } })
  expect(signedIn.status).toBe(200)
  expect((await w.identity.getUser(ann.id)).locale).toBe('en')
  expect(signedIn.setCookie.filter(line => line.startsWith('potluck_lang='))).toEqual([])
  // An account that has a language, in a browser that never chose: the browser is given it, after the session.
  await w.identity.setLocale(bo.id, 'zh-CN')
  const fresh = await w.call('POST', '/auth/login', { body: { login: 'bo', password: 'bo-password' }, headers: en })
  expect(fresh.setCookie[0]).toMatch(/^potluck_session=zps_/)
  expect(fresh.setCookie.slice(1)).toEqual(['potluck_lang=zh-CN; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax'])
})

test('the home page comes in the visitor\'s language: their account\'s, this browser\'s choice, then the browser\'s', async t_ => {
  const w = await world(t_)
  const page = async headers => {
    const response = await w.call('GET', '/auth/login', { headers })
    return { html: response.data, lang: /<html lang="([^"]+)"/.exec(response.data)?.[1], title: /<title[^>]*>([^<]*)</.exec(response.data)?.[1], contentLanguage: response.headers.get('content-language'), data: JSON.parse(/<script type="application\/json" id="potluck-i18n">([^<]*)<\/script>/.exec(response.data)[1]) }
  }
  const chinese = await page(zh)
  expect(chinese).toMatchObject({ lang: 'zh-CN', title: t('zh-CN', 'home.meta.title'), contentLanguage: 'zh-CN' })
  expect(chinese.data).toMatchObject({ locale: 'zh-CN', setting: 'auto' })
  expect(Object.keys(chinese.data.messages)).toEqual(['zh-CN', 'en'])
  expect(chinese.html).toContain(`<h1 class="enter" id="heroTitle" data-i18n="home.hero.title">${t('zh-CN', 'home.hero.title')}</h1>`)
  const english = await page(en)
  expect(english).toMatchObject({ lang: 'en', title: t('en', 'home.meta.title'), contentLanguage: 'en' })
  expect(english.html).toContain(`data-i18n="home.hero.title">${t('en', 'home.hero.title').replaceAll('\'', '&#39;')}</h1>`)
  expect((await page()).lang).toBe('en')
  expect((await page({ ...en, Cookie: 'potluck_lang=zh-CN' }))).toMatchObject({ lang: 'zh-CN', data: { setting: 'zh-CN' } })
  // Signed in with an account in English: English, whatever this browser chose before.
  const user = await w.make('kim')
  const session = (await w.call('POST', '/auth/login', { body: { login: 'kim', password: 'kim-password' } })).session
  await w.identity.setLocale(user.id, 'en')
  expect(await page({ ...zh, Cookie: `${session}; potluck_lang=zh-CN` })).toMatchObject({ lang: 'en', data: { locale: 'en', setting: 'en' } })
})

test('while there is no administrator the sign-in card says how to make the first one, and only then', async t_ => {
  const w = await world(t_)
  const config = async () => JSON.parse(/<script nonce="[^"]+" type="application\/json" id="zyLogin">([^<]*)<\/script>/.exec((await w.call('GET', '/auth/login')).data)[1])
  expect(await config()).toMatchObject({ firstAdmin: true })
  await w.make('root', { isAdmin: true })
  expect(await config()).not.toHaveProperty('firstAdmin')
})

test('the OIDC button says what the deployment set, or the default words in the viewer\'s language', async t_ => {
  const provider = label => ({ label, start: async () => new URL('https://idp.example/authorize'), finish: async () => { throw new Error('unused') } })
  const plain = await world(t_, { oidc: provider('') })
  for (const [headers, words] of [[en, 'Sign in with single sign-on'], [zh, '用单点登录账号登录']]) {
    expect((await plain.call('GET', '/auth/methods', { headers })).data.methods[1]).toMatchObject({ type: 'oidc', label: words })
  }
  // The home page is told nothing made up: it shows its own default, in whichever language it switches to.
  expect((await plain.call('GET', '/auth/login', { headers: en })).data).toContain('"oidc":{"label":""}')
  const named = await world(t_, { oidc: provider('Acme SSO') })
  expect((await named.call('GET', '/auth/methods', { headers: zh })).data.methods[1].label).toBe('Acme SSO')
})

test('the management guard answers in the request\'s language too', async t_ => {
  const w = await world(t_)
  expect(await w.call('GET', '/identity/users?q=', { headers: en })).toMatchObject({ status: 401, data: { code: 'SIGN_IN_NEEDED', error: 'Please sign in to Potluck first.' } })
  await w.make('pat')
  const session = (await w.call('POST', '/auth/login', { body: { login: 'pat', password: 'pat-password' } })).session
  expect(await w.call('GET', '/identity/users?q=', { headers: { ...zh, Cookie: session } })).toMatchObject({ status: 403, data: { code: 'ADMIN_ONLY', error: '只有搭伙管理员能进管理页' } })
  expect(await w.call('GET', '/identity/users?q=', { headers: { ...en, Cookie: session } })).toMatchObject({ status: 403, data: { code: 'ADMIN_ONLY', error: 'Only Potluck administrators can open the management page.' } })
  const bad = await fetch(`${w.origin}/api/ov-platform/a//b`, { headers: en })
  expect(await bad.json()).toEqual({ error: 'This request path isn\'t valid.', code: 'PATH_INVALID' })
})
