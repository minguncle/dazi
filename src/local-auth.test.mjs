// @vitest-environment node
// Local accounts end to end over HTTP, put together as application.mjs does it: the management guard in front, the
// identity routes (with the local sign-in routes) behind it, sessions in memory.
import { expect, test, vi } from 'vitest'
import express from 'express'
import { createMemoryIdentityStore } from '../server/identity-store.mjs'
import { createMemoryAccountStore } from '../server/account-store.mjs'
import { createMemorySessionStore, createWebSessions } from '../server/web-session.mjs'
import { registerIdentityRoutes } from '../server/identity-routes.mjs'
import { createPlatformManagementAuth, normalizePlatformPrefix, usesRouteOwnedSkillAuth } from '../server/platform-management-auth.mjs'
import { clientAddress } from '../server/client-address.mjs'
import { createLoginLimiter } from '../server/login-limits.mjs'
import { createOrResetAdmin, ensureFirstAdmin } from '../server/local-auth.mjs'
import * as passwords from '../server/passwords.mjs'
import { FAST_PASSWORD_PARAMS, hashPassword, verifyPassword } from '../server/passwords.mjs'
import { t } from './test/i18n.mjs'

async function world(t, { signup, limiter, publicUrl = '', trustedProxies, loginLimits } = {}) {
  const identity = createMemoryIdentityStore(), accounts = createMemoryAccountStore({ identity })
  const sessionStore = createMemorySessionStore()
  const sessions = createWebSessions({ store: sessionStore, identity, publicUrl: () => publicUrl })
  const app = express(), told = []
  app.use(normalizePlatformPrefix)
  app.use(createPlatformManagementAuth({ sessions }))
  app.use((req, res, next) => usesRouteOwnedSkillAuth(req.path) ? next() : express.json()(req, res, next))
  registerIdentityRoutes(app, {
    store: identity, accounts, sessions, passwordParams: FAST_PASSWORD_PARAMS, signup, clientKey: trustedProxies === undefined ? undefined : clientAddress({ POTLUCK_TRUSTED_PROXIES: trustedProxies }), loginLimiter: limiter ?? createLoginLimiter(loginLimits),
    projects: async () => [], publicBase: (req, { relative } = {}) => relative ? '/api/ov-platform' : `http://${req.get('host')}/api/ov-platform`,
    notices: { signedIn: async (user, how) => { told.push([user.id, how]) } },
  })
  const listener = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  t.onTestFinished(() => listener.close())
  const origin = `http://127.0.0.1:${listener.address().port}`
  // A browser that reads Chinese: the words these tests check are the Chinese ones (docs/i18n.md).
  const call = async (method, path, { body, cookie, headers = {} } = {}) => {
    const response = await fetch(`${origin}/api/ov-platform${path}`, { method, redirect: 'manual', headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin', 'Accept-Language': 'zh-CN', ...(cookie ? { Cookie: cookie } : {}), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    const setCookie = response.headers.getSetCookie()
    return { status: response.status, data: await response.json().catch(() => null), setCookie, cookie: setCookie.map(line => line.split(';')[0]).find(line => /^potluck_session=zps_/.test(line)) ?? null, headers: response.headers }
  }
  const make = async (login, password, extra = {}) => accounts.createAccount({ login, name: extra.name ?? login, passwordHash: await hashPassword(password, FAST_PASSWORD_PARAMS), ...extra })
  const signIn = (login, password, extra = {}) => call('POST', '/auth/login', { body: { login, password, ...extra } })
  return { identity, accounts, sessions, sessionStore, call, make, signIn, told, origin }
}

test('signing in with a login name (or e-mail) and password opens the same kind of session as before, in an HttpOnly cookie; signing out ends it', async t => {
  const w = await world(t)
  const user = await w.make('zhang.san', 'zhang-password', { email: 'zhang@example.com', name: '张三' })
  const signed = await w.signIn('  Zhang.San ', 'zhang-password')
  expect(signed.status).toBe(200)
  expect(signed.data).toEqual({ user: { id: user.id, name: '张三', isAdmin: false, needsName: false, login: 'zhang.san' } })
  // The panel's own kind of session: zps_, a month long, only its hash kept.
  const [line] = signed.setCookie
  expect(line).toMatch(/^potluck_session=zps_[A-Za-z0-9_-]{43}; Path=\/; Max-Age=2592000; HttpOnly; SameSite=Lax$/)
  expect(signed.data).not.toHaveProperty('token')
  expect((await w.call('GET', '/auth/session', { cookie: signed.cookie })).data).toMatchObject({ user: { id: user.id, name: '张三' }, account: { login: 'zhang.san', email: 'zhang@example.com', hasPassword: true, mustChangePassword: false } })
  // By e-mail too.
  expect((await w.signIn('ZHANG@example.com', 'zhang-password')).status).toBe(200)
  // The first sign-in is told as one, made just now (the account was made by an administrator, never used).
  expect(w.told[0]).toEqual([user.id, { entry: 'home', created: true }])
  expect(w.told[1]).toEqual([user.id, { entry: 'home', created: false }])
  // Signing out: the cookie is cleared and the session is gone on the server too.
  const out = await w.call('POST', '/auth/logout', { body: {}, cookie: signed.cookie })
  expect(out.status).toBe(200)
  expect(out.setCookie[0]).toMatch(/^potluck_session=; Path=\/; Max-Age=0; HttpOnly; SameSite=Lax$/)
  expect((await w.call('GET', '/auth/session', { cookie: signed.cookie })).status).toBe(401)
})

test('a wrong password and an unknown login name get the same answer; nothing tells them apart', async t => {
  const w = await world(t)
  await w.make('li.si', 'li-password')
  const wrong = await w.signIn('li.si', 'not-it'), unknown = await w.signIn('nobody.here', 'not-it'), noPassword = await w.signIn('li.si', '')
  expect(wrong).toMatchObject({ status: 401, data: { error: '登录名或密码不对', code: 'LOGIN_FAILED' }, setCookie: [] })
  expect(unknown).toMatchObject({ status: 401, data: wrong.data, setCookie: [] })
  expect(noPassword.status).toBe(400)
  // A person with a login name but no password yet (waiting for a set-password link) cannot sign in with any password.
  const pending = await w.accounts.createAccount({ login: 'wang.wu', name: '王五' })
  expect((await w.signIn('wang.wu', '')).status).toBe(400)
  expect(await w.signIn('wang.wu', 'anything-at-all')).toMatchObject({ status: 401, data: wrong.data })
  expect(pending.id).toMatch(/^u[0-9a-f]{16}$/)
})

test('failed sign-ins are slowed per login name and per address, with Retry-After; a good one clears the name', async t => {
  const w = await world(t, { loginLimits: { ip: { limit: 6, windowMs: 60_000 }, account: { limit: 3, windowMs: 60_000 } } })
  await w.make('zhao.liu', 'zhao-password')
  for (let i = 0; i < 3; i++) expect((await w.signIn('zhao.liu', 'guess-' + i)).status).toBe(401)
  // Held back now, even with the right password, and an unknown name is held back the same way.
  const held = await w.signIn('zhao.liu', 'zhao-password')
  expect(held.status).toBe(429)
  expect(held.data.code).toBe('LOGIN_RATE_LIMITED')
  expect(Number(held.headers.get('retry-after'))).toBeGreaterThan(0)
  for (let i = 0; i < 3; i++) await w.signIn('ghost', 'guess-' + i)
  expect((await w.signIn('ghost', 'guess')).status).toBe(429)
  // The address has now used up its six failures: another name from it is held back too, from another address not.
  await w.make('qian.qi', 'qian-password')
  expect((await w.signIn('qian.qi', 'qian-password')).status).toBe(429)
  const fromElsewhere = await w.call('POST', '/auth/login', { body: { login: 'qian.qi', password: 'qian-password' }, headers: { 'X-Real-IP': '198.51.100.9' } })
  expect(fromElsewhere.status).toBe(200)
})

test('a sign-in or sign-out asked for from another site\'s page is refused; so is any change made with the cookie from there', async t => {
  const w = await world(t)
  await w.make('sun.ba', 'sun-password')
  for (const headers of [{ 'Sec-Fetch-Site': 'cross-site' }, { 'Sec-Fetch-Site': '', Origin: 'https://evil.example' }]) {
    const refused = await w.call('POST', '/auth/login', { body: { login: 'sun.ba', password: 'sun-password' }, headers })
    expect(refused.status).toBe(403)
    expect(refused.setCookie).toEqual([])
  }
  // A command line (no word from a browser either way) may sign in; a page of this site may.
  expect((await w.call('POST', '/auth/login', { body: { login: 'sun.ba', password: 'sun-password' }, headers: { 'Sec-Fetch-Site': '' } })).status).toBe(200)
  const { cookie } = await w.signIn('sun.ba', 'sun-password')
  // With the cookie, a change must come from this site: a tokens request from elsewhere is refused before anything happens.
  expect((await w.call('POST', '/auth/tokens', { body: { label: 'x' }, cookie, headers: { 'Sec-Fetch-Site': 'cross-site' } })).status).toBe(403)
  expect((await w.call('POST', '/auth/tokens', { body: { label: 'x' }, cookie, headers: { 'Sec-Fetch-Site': '' } })).status).toBe(403)
  expect(await w.identity.listTokens((await w.accounts.findByLogin('sun.ba')).userId)).toEqual([])
  expect((await w.call('POST', '/auth/tokens', { body: { label: 'x' }, cookie })).status).toBe(201)
})

test('the cookie is Secure where the site is served over HTTPS', async t => {
  const plain = await world(t)
  await plain.make('zhou.jiu', 'zhou-password')
  expect((await plain.signIn('zhou.jiu', 'zhou-password')).setCookie[0]).not.toContain('Secure')
  expect((await plain.call('POST', '/auth/login', { body: { login: 'zhou.jiu', password: 'zhou-password' }, headers: { 'X-Forwarded-Proto': 'https' } })).setCookie[0]).toMatch(/; Secure$/)
  const configured = await world(t, { publicUrl: 'https://potluck.example/api/ov-platform' })
  await configured.make('zhou.jiu', 'zhou-password')
  expect((await configured.signIn('zhou.jiu', 'zhou-password')).setCookie[0]).toMatch(/; HttpOnly; SameSite=Lax; Secure$/)
})

test('a password set by someone else is changed at the first sign-in, before any session is opened', async t => {
  const w = await world(t)
  const user = await w.make('wu.shi', 'given-password', { mustChange: true })
  const first = await w.signIn('wu.shi', 'given-password')
  expect(first).toMatchObject({ status: 403, data: { code: 'PASSWORD_CHANGE_REQUIRED' }, setCookie: [] })
  // The same password again, a short one, or a wrong old one: refused, still no session.
  expect((await w.signIn('wu.shi', 'given-password', { newPassword: 'given-password' })).status).toBe(400)
  expect((await w.signIn('wu.shi', 'given-password', { newPassword: 'short' })).status).toBe(400)
  expect((await w.signIn('wu.shi', 'wrong-password', { newPassword: 'my-own-password' })).status).toBe(401)
  const changed = await w.signIn('wu.shi', 'given-password', { newPassword: 'my-own-password' })
  expect(changed.status).toBe(200)
  expect(changed.cookie).toMatch(/^potluck_session=zps_/)
  expect((await w.accounts.credentialOf(user.id)).mustChange).toBe(false)
  expect((await w.signIn('wu.shi', 'given-password')).status).toBe(401)
  expect((await w.signIn('wu.shi', 'my-own-password')).status).toBe(200)
})

test('one\'s own password is changed with the current one; every other browser is signed out, this one stays', async t => {
  const w = await world(t)
  await w.make('zheng.yi', 'old-password-1')
  const here = (await w.signIn('zheng.yi', 'old-password-1')).cookie, elsewhere = (await w.signIn('zheng.yi', 'old-password-1')).cookie
  expect((await w.call('POST', '/auth/password', { body: { currentPassword: 'old-password-1', newPassword: 'new-password-1' } })).status).toBe(401)
  expect(await w.call('POST', '/auth/password', { body: { currentPassword: 'wrong', newPassword: 'new-password-1' }, cookie: here })).toMatchObject({ status: 403, data: { code: 'WRONG_PASSWORD' } })
  expect((await w.call('POST', '/auth/password', { body: { currentPassword: 'old-password-1', newPassword: 'zheng.yi' }, cookie: here })).status).toBe(400)
  expect((await w.call('POST', '/auth/password', { body: { currentPassword: 'old-password-1', newPassword: 'new-password-1' }, cookie: here })).data).toEqual({ changed: true })
  expect((await w.call('GET', '/auth/session', { cookie: here })).status).toBe(200)
  expect((await w.call('GET', '/auth/session', { cookie: elsewhere })).status).toBe(401)
  expect((await w.signIn('zheng.yi', 'old-password-1')).status).toBe(401)
  expect((await w.signIn('zheng.yi', 'new-password-1')).status).toBe(200)
})

test('the first administrator is made from the settings only while there is none, never twice, and the password is not logged', async () => {
  const identity = createMemoryIdentityStore(), accounts = createMemoryAccountStore({ identity }), lines = []
  const log = line => lines.push(line)
  const settings = { identity, accounts, email: 'Admin@Example.com', password: 'first-admin-password', log, passwordParams: FAST_PASSWORD_PARAMS }
  expect(await ensureFirstAdmin({ ...settings, email: '', password: '' })).toEqual({ created: false, reason: 'not-configured' })
  expect(await ensureFirstAdmin({ ...settings, password: '' })).toMatchObject({ created: false, reason: 'incomplete' })
  expect(await ensureFirstAdmin({ ...settings, password: 'short' })).toMatchObject({ created: false, reason: 'invalid' })
  const made = await ensureFirstAdmin(settings)
  // No name configured: the default language's word for an administrator.
  expect(made).toMatchObject({ created: true, user: { isAdmin: true, name: t('en', 'auth.firstAdmin.defaultName') } })
  expect(made.user.name).toBe('Administrator')
  const credential = await accounts.findByLogin('admin@example.com')
  expect(credential).toMatchObject({ userId: made.user.id, login: 'admin@example.com', email: 'admin@example.com', mustChange: false })
  expect(await verifyPassword('first-admin-password', credential.passwordHash)).toBe(true)
  // Started again with the same settings, or other ones: nothing more is made, even with the first one switched off.
  expect(await ensureFirstAdmin(settings)).toEqual({ created: false, reason: 'admin-exists' })
  await identity.updateUser(made.user.id, { disabled: true })
  expect(await ensureFirstAdmin({ ...settings, email: 'second@example.com' })).toEqual({ created: false, reason: 'admin-exists' })
  expect((await identity.listUsers()).filter(u => u.isAdmin)).toHaveLength(1)
  expect(lines.join('\n')).not.toContain('first-admin-password')
  expect(lines.map(line => JSON.parse(line).event)).toEqual(['potluck.first_admin.skipped', 'potluck.first_admin.skipped', 'potluck.first_admin.created'])
  // A login name somebody already has is never taken over by the settings.
  const other = createMemoryIdentityStore(), otherAccounts = createMemoryAccountStore({ identity: other })
  await otherAccounts.createAccount({ login: 'admin@example.com', name: '普通同事' })
  expect(await ensureFirstAdmin({ ...settings, identity: other, accounts: otherAccounts })).toMatchObject({ created: false, reason: 'login-taken' })
  expect(await other.hasAdmin()).toBe(false)
})

test('the command line makes an administrator, or makes one again with a new password, switched back on and signed out', async () => {
  const identity = createMemoryIdentityStore(), accounts = createMemoryAccountStore({ identity }), ended = []
  const first = await createOrResetAdmin({ identity, accounts, login: 'ops@example.com', password: 'ops-password-1', name: '运维', passwordParams: FAST_PASSWORD_PARAMS })
  expect(first).toMatchObject({ created: true, user: { isAdmin: true, name: '运维' } })
  await identity.updateUser(first.user.id, { isAdmin: false, disabled: true })
  const again = await createOrResetAdmin({ identity, accounts, login: 'OPS@example.com', password: 'ops-password-2', endSessions: async id => ended.push(id), passwordParams: FAST_PASSWORD_PARAMS })
  expect(again).toMatchObject({ created: false, user: { id: first.user.id, isAdmin: true, disabled: false } })
  expect(ended).toEqual([first.user.id, first.user.id, first.user.id])
  expect(await verifyPassword('ops-password-2', (await accounts.credentialOf(first.user.id)).passwordHash)).toBe(true)
  await expect(createOrResetAdmin({ identity, accounts, login: 'ops@example.com', password: 'short' })).rejects.toMatchObject({ statusCode: 400 })
  await expect(createOrResetAdmin({ identity, accounts, login: ' ', password: 'long-enough-1' })).rejects.toMatchObject({ statusCode: 400 })
})

test('administrators add people (an initial password or a set-password link), switch them off and reset passwords; nobody else may', async t => {
  const w = await world(t)
  const boss = await w.make('boss', 'boss-password', { isAdmin: true })
  const admin = (await w.signIn('boss', 'boss-password')).cookie
  await w.make('colleague', 'colleague-password')
  const colleague = (await w.signIn('colleague', 'colleague-password')).cookie
  const add = body => w.call('POST', '/identity/users', { body, cookie: admin })
  // Only an administrator signed in in this browser reaches these routes.
  expect((await w.call('POST', '/identity/users', { body: { login: 'x1', name: '甲', password: 'initial-pass' } })).status).toBe(401)
  expect((await w.call('POST', '/identity/users', { body: { login: 'x1', name: '甲', password: 'initial-pass' }, cookie: colleague })).status).toBe(403)
  expect((await w.call('POST', '/identity/users', { body: { login: 'x1', name: '甲', password: 'initial-pass' }, cookie: admin, headers: { 'Sec-Fetch-Site': 'cross-site' } })).status).toBe(403)
  // With an initial password: changed at the first sign-in.
  const withPassword = await add({ login: 'Xiao.Ming', name: '小明', password: 'initial-pass' })
  expect(withPassword.status).toBe(201)
  expect(withPassword.data.user).toMatchObject({ name: '小明', isAdmin: false, account: { login: 'xiao.ming', hasPassword: true, mustChangePassword: true } })
  expect(JSON.stringify(withPassword.data)).not.toContain('scrypt')
  expect((await w.signIn('xiao.ming', 'initial-pass')).data.code).toBe('PASSWORD_CHANGE_REQUIRED')
  // With a link: no password until the person sets one, once.
  const withLink = await add({ login: 'xiao.hong@example.com', name: '小红', link: true })
  expect(withLink.data.setupUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/api\/ov-platform\/auth\/login\?setup=zyp_[A-Za-z0-9_-]{32}$/)
  const token = new URL(withLink.data.setupUrl).searchParams.get('setup')
  expect((await w.call('POST', '/auth/password-link/describe', { body: { token } })).data).toMatchObject({ login: 'xiao.hong@example.com', name: '小红' })
  expect((await w.call('POST', '/auth/password-link', { body: { token, password: 'short' } })).status).toBe(400)
  const set = await w.call('POST', '/auth/password-link', { body: { token, password: 'hong-password' } })
  expect(set.status).toBe(200)
  expect(set.cookie).toMatch(/^potluck_session=zps_/)
  expect((await w.call('POST', '/auth/password-link', { body: { token, password: 'other-password' } })).status).toBe(404)
  expect((await w.signIn('xiao.hong@example.com', 'hong-password')).status).toBe(200)
  // Refused: both or neither of password and link, a taken login name or e-mail, bad names, unknown fields.
  for (const body of [{ login: 'y1', name: '乙' }, { login: 'y1', name: '乙', password: 'initial-pass', link: true }, { login: 'xiao.ming', name: '重名', password: 'initial-pass' },
    { login: 'y2', name: '乙', email: 'xiao.hong@example.com', password: 'initial-pass' }, { login: 'a b', name: '乙', password: 'initial-pass' }, { login: 'y3', name: '12345', password: 'initial-pass' },
    { login: 'y4', name: '搭伙', password: 'initial-pass' }, { login: 'y5', name: '乙', password: 'initial-pass', role: 'god' }]) {
    expect((await add(body)).status, JSON.stringify(body)).toBeGreaterThanOrEqual(400)
  }
  const hong = (await w.accounts.findByLogin('xiao.hong@example.com')).userId
  const hongBrowser = (await w.signIn('xiao.hong@example.com', 'hong-password')).cookie
  const token2 = (await w.call('POST', '/auth/tokens', { body: { label: '笔记本' }, cookie: hongBrowser })).data.token
  // Switched off: every browser is signed out, the password no longer opens anything, old tokens are refused.
  expect((await w.call('PATCH', `/identity/users/${hong}`, { body: { disabled: true }, cookie: admin })).data.user.disabled).toBe(true)
  expect((await w.call('GET', '/auth/session', { cookie: hongBrowser })).status).toBe(401)
  expect((await w.signIn('xiao.hong@example.com', 'hong-password'))).toMatchObject({ status: 403, setCookie: [] })
  expect((await w.call('GET', '/auth/me', { headers: { Authorization: `Bearer ${token2}` } })).status).toBe(403)
  // Switched back on, the same token works again; revoking it is as before.
  await w.call('PATCH', `/identity/users/${hong}`, { body: { disabled: false }, cookie: admin })
  expect((await w.call('GET', '/auth/me', { headers: { Authorization: `Bearer ${token2}` } })).status).toBe(200)
  // Resets: a temporary password shown once (and changed at sign-in), a link, or "change it next time".
  const ming = (await w.accounts.findByLogin('xiao.ming')).userId
  const reset = mode => w.call('POST', `/identity/users/${ming}/password`, { body: { mode }, cookie: admin })
  const temporary = await reset('temporary')
  expect(temporary.data.temporaryPassword).toMatch(/^[A-Za-z2-9]{16}$/)
  expect(temporary.data.account).toEqual({ login: 'xiao.ming', email: null, hasPassword: true, mustChangePassword: true })
  expect((await w.signIn('xiao.ming', temporary.data.temporaryPassword)).data.code).toBe('PASSWORD_CHANGE_REQUIRED')
  expect((await w.signIn('xiao.ming', temporary.data.temporaryPassword, { newPassword: 'ming-own-password' })).status).toBe(200)
  const signedInMing = (await w.signIn('xiao.ming', 'ming-own-password')).cookie
  const link = await reset('link')
  expect(link.data.setupUrl).toContain('?setup=zyp_')
  expect((await w.call('GET', '/auth/session', { cookie: signedInMing })).status).toBe(401)
  expect((await reset('force')).data).toMatchObject({ mustChangePassword: true })
  expect((await reset('other')).status).toBe(400)
  expect((await w.call('POST', '/identity/users/ghost/password', { body: { mode: 'temporary' }, cookie: admin })).status).toBe(404)
  // Someone without a login name (from before local accounts) is given one with the reset.
  await w.identity.upsertUser({ id: 'legacy-1', name: '老同事' })
  expect((await w.call('POST', '/identity/users/legacy-1/password', { body: { mode: 'temporary' }, cookie: admin })).status).toBe(400)
  const legacy = await w.call('POST', '/identity/users/legacy-1/password', { body: { mode: 'temporary', login: 'lao.tong' }, cookie: admin })
  expect(legacy.data.account).toMatchObject({ login: 'lao.tong', mustChangePassword: true })
  // The users list shows how each person signs in, never a hash.
  const listed = (await w.call('GET', '/identity/users?q=', { cookie: admin })).data.users
  expect(listed.find(u => u.id === boss.id).account).toEqual({ login: 'boss', email: null, hasPassword: true, mustChangePassword: false })
  expect(JSON.stringify(listed)).not.toMatch(/scrypt|passwordHash/)
})

test('making one\'s own account is off unless allowed, and then asks for the invitation code when one is set', async t => {
  const closed = await world(t)
  expect((await closed.call('POST', '/auth/signup', { body: { login: 'new.one', name: '新人', password: 'new-one-password' } })).status).toBe(404)
  expect((await closed.call('GET', '/auth/methods')).data).toEqual({ methods: [{ type: 'password' }], signup: { enabled: false, inviteCode: false }, passwordMinLength: 8 })
  const open = await world(t, { signup: { enabled: true, inviteCode: 'team-2026' } })
  expect((await open.call('GET', '/auth/methods')).data.signup).toEqual({ enabled: true, inviteCode: true })
  const body = { login: 'new.one', name: '新人', password: 'new-one-password' }
  expect((await open.call('POST', '/auth/signup', { body })).data.code).toBe('INVITE_CODE_WRONG')
  expect((await open.call('POST', '/auth/signup', { body: { ...body, inviteCode: 'team-2025' } })).status).toBe(403)
  const made = await open.call('POST', '/auth/signup', { body: { ...body, inviteCode: ' team-2026 ' } })
  expect(made.status).toBe(201)
  expect(made.cookie).toMatch(/^potluck_session=zps_/)
  expect(made.data.user).toMatchObject({ name: '新人', isAdmin: false, login: 'new.one' })
  expect((await open.call('POST', '/auth/signup', { body: { ...body, inviteCode: 'team-2026' } })).status).toBe(409)
  expect((await open.call('POST', '/auth/signup', { body: { ...body, login: 'other', inviteCode: 'team-2026' }, headers: { 'Sec-Fetch-Site': 'cross-site' } })).status).toBe(403)
  const free = await world(t, { signup: { enabled: true, inviteCode: '' } })
  expect((await free.call('POST', '/auth/signup', { body })).status).toBe(201)
})

test('a project invitation is accepted by a person signed in with a local account, and only then', async t => {
  const w = await world(t)
  await w.make('he.shi', 'he-password', { name: '何十' })
  const invite = await w.identity.createInvite('p1', { role: 'viewer', expiresInDays: 3, createdBy: 'admin' })
  // The project list stands in empty here: describing works for a project that exists, so use the store directly.
  expect((await w.call('POST', '/auth/invites/accept', { body: { token: invite.token } })).status).toBe(401)
  const cookie = (await w.signIn('he.shi', 'he-password', { entry: 'invite' })).cookie
  expect(w.told.at(-1)[1]).toEqual({ entry: 'invite', created: true })
  // No such project in this world: refused after the sign-in check, not before it.
  expect((await w.call('POST', '/auth/invites/accept', { body: { token: invite.token }, cookie })).status).toBe(404)
})

test('the session tells the panel and the management page who is there; a switched-off person is refused there too', async t => {
  const w = await world(t)
  const admin = await w.make('root', 'root-password', { isAdmin: true })
  const cookie = (await w.signIn('root', 'root-password')).cookie
  expect((await w.call('GET', '/identity/users?q=', { cookie })).status).toBe(200)
  expect((await w.call('GET', '/identity/users?q=')).status).toBe(401)
  await w.identity.updateUser(admin.id, { disabled: true })
  expect((await w.call('GET', '/identity/users?q=', { cookie })).status).toBe(403)
  expect((await w.call('GET', '/auth/session', { cookie })).status).toBe(403)
  vi.restoreAllMocks()
})

test('reserves hash slots across login aliases and ignores spoofed proxy headers', async t => {
  const w = await world(t, { trustedProxies: '', loginLimits: { account: { limit: 2, windowMs: 60000 }, ip: { limit: 2, windowMs: 60000 } } })
  await w.make('local.user', 'local-password', { email: 'alias@example.com' })
  const { promise, resolve } = Promise.withResolvers()
  const verify = vi.spyOn(passwords, 'verifyPassword').mockImplementation(() => promise)
  const pending = [w.signIn('local.user', 'wrong'), w.signIn('alias@example.com', 'wrong')]
  try {
    await vi.waitFor(() => expect(verify).toHaveBeenCalledTimes(2))
    const rejected = await Promise.all(['local.user', 'alias@example.com', 'unknown'].map(login =>
      w.call('POST', '/auth/login', { body: { login, password: 'wrong' }, headers: { 'X-Real-IP': '198.51.100.22' } })))
    expect(rejected.map(response => response.status)).toEqual([429, 429, 429])
    expect(verify).toHaveBeenCalledTimes(2)
  } finally {
    resolve(false)
    await Promise.all(pending)
    verify.mockRestore()
  }
})

for (const mustChange of [false, true]) {
  test(`promotion during password verification invalidates the pending login (mustChange=${mustChange})`, async t => {
    const w = await world(t)
    const user = await w.make('candidate', 'previous-password', { mustChange })
    const entered = Promise.withResolvers(), release = Promise.withResolvers()
    const original = passwords.verifyPassword
    const verify = vi.spyOn(passwords, 'verifyPassword').mockImplementationOnce(async (...args) => {
      entered.resolve()
      await release.promise
      return original(...args)
    })
    const put = vi.spyOn(w.sessionStore, 'put'), touchLogin = vi.spyOn(w.identity, 'touchLogin')
    const pending = w.signIn('candidate', 'previous-password', mustChange ? { newPassword: 'requested-password' } : {})
    try {
      await entered.promise
      await createOrResetAdmin({ ...w, login: 'candidate', password: 'promoted-password',
        endSessions: id => w.sessions.endAll(id), passwordParams: FAST_PASSWORD_PARAMS })
    } finally {
      release.resolve()
      verify.mockRestore()
    }
    const result = await pending
    expect(result).toMatchObject({ status: 401, data: { code: 'LOGIN_FAILED' }, cookie: null })
    expect(put).toHaveBeenCalledTimes(mustChange ? 0 : 1)
    expect(touchLogin).not.toHaveBeenCalled()
    for (const [key] of put.mock.calls) expect(await w.sessionStore.find(key)).toBeNull()
    expect(await verifyPassword('promoted-password', (await w.accounts.credentialOf(user.id)).passwordHash)).toBe(true)
  })
}

test('a concurrent successful login may upgrade the hash while another login is issuing its cookie', async t => {
  const w = await world(t), password = 'member-password'
  const weak = await hashPassword(password, { ...FAST_PASSWORD_PARAMS, r: 4 })
  const user = await w.make('member', password, { passwordHash: weak })
  const entered = Promise.withResolvers(), resume = Promise.withResolvers(), upgraded = Promise.withResolvers()
  const put = w.sessionStore.put.bind(w.sessionStore), rehash = w.accounts.rehash.bind(w.accounts)
  vi.spyOn(w.sessionStore, 'put').mockImplementationOnce(async (...args) => {
    entered.resolve()
    await resume.promise
    return put(...args)
  })
  vi.spyOn(w.accounts, 'rehash').mockImplementation(async (...args) => {
    await rehash(...args)
    upgraded.resolve()
  })
  const pending = w.signIn('member', password)
  try {
    await entered.promise
    expect((await w.signIn('member', password)).status).toBe(200)
    await upgraded.promise
    expect((await w.accounts.credentialOf(user.id)).passwordHash).not.toBe(weak)
  } finally { resume.resolve() }
  const result = await pending
  expect(result.status).toBe(200)
  expect((await w.call('GET', '/auth/session', { cookie: result.cookie })).data.user.id).toBe(user.id)
})

test('concurrent password changes share the account hash slots with sign-in', async t => {
  const w = await world(t)
  await w.make('member', 'member-password')
  const { cookie } = await w.signIn('member', 'member-password')
  const change = () => w.call('POST', '/auth/password', { cookie, body: { currentPassword: 'wrong', newPassword: 'replacement-password' } })
  const release = Promise.withResolvers()
  const verify = vi.spyOn(passwords, 'verifyPassword').mockImplementation(() => release.promise)
  const pending = Array.from({ length: 4 }, change)
  try {
    await vi.waitFor(() => expect(verify).toHaveBeenCalledTimes(4))
    for (const request of [change, () => w.signIn('member', 'wrong')]) {
      const rejected = await request()
      expect(rejected).toMatchObject({ status: 429, data: { code: 'LOGIN_RATE_LIMITED' } })
      expect(Number(rejected.headers.get('Retry-After'))).toBeGreaterThan(0)
    }
    expect(verify).toHaveBeenCalledTimes(4)
  } finally {
    release.resolve(false)
    const results = await Promise.all(pending)
    verify.mockRestore()
    expect(results.map(result => result.status)).toEqual([403, 403, 403, 403])
  }
  expect((await w.signIn('member', 'member-password')).status).toBe(200)
})

test('a trusted proxy chain stops at the nearest untrusted address', () => {
  const key = clientAddress({ POTLUCK_TRUSTED_PROXIES: '127.0.0.1,::1', POTLUCK_CLIENT_IP_HEADER: 'x-forwarded-for' })
  const req = { socket: { remoteAddress: '::ffff:127.0.0.1' }, get: h => h === 'x-forwarded-for' ? '198.51.100.9, 192.0.2.2, ::1' : '203.0.113.9' }
  expect(key(req)).toBe('192.0.2.2')
  expect(clientAddress({ POTLUCK_TRUSTED_PROXIES: '' })(req)).toBe('127.0.0.1')
})
