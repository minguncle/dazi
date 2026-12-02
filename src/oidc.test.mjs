// @vitest-environment node
// OpenID Connect sign-in against a provider of our own on 127.0.0.1: discovery, a JWKS, and a token endpoint that
// checks the client, the redirect address and the PKCE verifier, and signs the ID token. What is checked on our side
// (state, nonce, PKCE, signature, issuer) is openid-client's work; these tests make sure each check is really on.
import { expect, test, vi } from 'vitest'
import express from 'express'
import { createHash, createSign, generateKeyPairSync, randomBytes } from 'node:crypto'
import { createMemoryIdentityStore } from '../server/identity-store.mjs'
import { createMemoryAccountStore } from '../server/account-store.mjs'
import { createMemorySessionStore, createWebSessions } from '../server/web-session.mjs'
import { registerIdentityRoutes } from '../server/identity-routes.mjs'
import { createOidc, oidcConfigFromEnv, safeNext } from '../server/oidc.mjs'
import { createOrResetAdmin } from '../server/local-auth.mjs'
import { FAST_PASSWORD_PARAMS } from '../server/passwords.mjs'

const b64 = value => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url')
const keyPair = () => generateKeyPairSync('rsa', { modulusLength: 2048 })
const signJwt = (claims, privateKey, kid = 'k1') => {
  const head = b64({ alg: 'RS256', typ: 'JWT', kid }), body = b64(claims)
  return `${head}.${body}.${createSign('RSA-SHA256').update(`${head}.${body}`).sign(privateKey).toString('base64url')}`
}
async function listen(t, app) {
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  t.onTestFinished(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve) }))
  return `http://127.0.0.1:${server.address().port}`
}

/** A provider. `claims` is who signs in at the next authorization; `tamper` changes what the token endpoint does. */
async function provider(t, { clientId = 'potluck', clientSecret = 'provider-secret' } = {}) {
  const keys = keyPair(), stranger = keyPair(), codes = new Map(), seen = []
  const app = express()
  app.use(express.urlencoded({ extended: false }))
  const idp = { claims: { sub: 'sub-1', email: 'zhang@example.com', email_verified: true, name: '张三' }, tamper: {}, seen }
  app.get('/.well-known/openid-configuration', (_req, res) => res.json({
    issuer: idp.tamper.issuer ?? idp.issuer, authorization_endpoint: `${idp.issuer}/authorize`, token_endpoint: `${idp.issuer}/token`, jwks_uri: `${idp.issuer}/jwks`,
    response_types_supported: ['code'], subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['RS256'],
    code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['client_secret_basic'],
  }))
  app.get('/jwks', (_req, res) => res.json({ keys: [{ ...keys.publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' }] }))
  app.post('/token', (req, res) => {
    const [id, secret] = Buffer.from(String(req.get('authorization') ?? '').replace(/^Basic /, ''), 'base64').toString().split(':').map(decodeURIComponent)
    const grant = codes.get(req.body.code)
    seen.push({ verifier: req.body.code_verifier, challenge: grant?.challenge, redirectUri: req.body.redirect_uri })
    if (id !== clientId || secret !== clientSecret) return res.status(401).json({ error: 'invalid_client' })
    if (!grant || grant.used || req.body.redirect_uri !== grant.redirectUri) return res.status(400).json({ error: 'invalid_grant' })
    // PKCE: the verifier sent now has to be the one the challenge was made from.
    if (createHash('sha256').update(String(req.body.code_verifier ?? '')).digest('base64url') !== grant.challenge) return res.status(400).json({ error: 'invalid_grant', error_description: 'PKCE' })
    grant.used = true
    const now = Math.floor(Date.now() / 1000)
    const claims = { iss: idp.tamper.tokenIssuer ?? idp.issuer, aud: clientId, iat: now, exp: now + 300, nonce: idp.tamper.nonce ?? grant.nonce, ...grant.claims }
    res.json({ access_token: 'at-' + randomBytes(4).toString('hex'), token_type: 'Bearer', expires_in: 300, id_token: signJwt(claims, idp.tamper.wrongKey ? stranger.privateKey : keys.privateKey) })
  })
  idp.issuer = await listen(t, app)
  /** The person signs in at the provider: a code for this authorization request, and back to the callback with it. */
  idp.authorize = (location, claims = idp.claims) => {
    const url = new URL(location), params = url.searchParams
    const code = 'code-' + randomBytes(8).toString('hex')
    codes.set(code, { challenge: params.get('code_challenge'), nonce: params.get('nonce'), redirectUri: params.get('redirect_uri'), claims })
    const back = new URL(params.get('redirect_uri'))
    back.searchParams.set('code', code)
    back.searchParams.set('state', params.get('state'))
    return back
  }
  return idp
}

async function potluck(t, idp, { autoProvision = false, signup } = {}) {
  const identity = createMemoryIdentityStore(), accounts = createMemoryAccountStore({ identity })
  const sessionStore = createMemorySessionStore()
  const sessions = createWebSessions({ store: sessionStore, identity })
  const app = express()
  app.use((req, _res, next) => { req.url = req.url.replace(/^\/api\/ov-platform(?=\/|\?|$)/, '/api'); next() })
  let origin = ''
  const oidc = createOidc({ issuer: idp.issuer, clientId: 'potluck', clientSecret: 'provider-secret', label: '用公司账号登录', autoProvision, insecure: true,
    redirectUri: () => `${origin}/api/ov-platform/auth/oidc/callback`, secret: async () => 'state-signing-secret' })
  registerIdentityRoutes(app, { store: identity, accounts, sessions, oidc, signup, passwordParams: FAST_PASSWORD_PARAMS, projects: async () => [], publicBase: (_req, { relative } = {}) => relative ? '/api/ov-platform' : `${origin}/api/ov-platform` })
  origin = await listen(t, app)
  const get = async (url, cookie) => {
    const response = await fetch(url, { redirect: 'manual', headers: cookie ? { Cookie: cookie } : {} })
    return { status: response.status, location: response.headers.get('location'), setCookie: response.headers.getSetCookie() }
  }
  const cookieOf = (lines, name) => lines.map(line => line.split(';')[0]).find(line => line.startsWith(`${name}=`) && line.length > name.length + 1) ?? null
  /** Leaves for the provider: where it is sent, and the cookie this try is remembered in. */
  const start = async (next = '/admin/') => {
    const started = await get(`${origin}/api/ov-platform/auth/oidc/start?next=${encodeURIComponent(next)}`)
    return { ...started, tryCookie: cookieOf(started.setCookie, 'zy_oidc'), params: new URL(started.location, origin).searchParams }
  }
  /** The whole round trip, as the browser does it. */
  const roundTrip = async (claims, next) => {
    const started = await start(next)
    const back = await get(idp.authorize(started.location, claims), started.tryCookie)
    return { started, back, session: cookieOf(back.setCookie, 'potluck_session') }
  }
  return { identity, accounts, sessions, sessionStore, origin, get, start, roundTrip, cookieOf }
}

test('the authorization request carries state, nonce and an S256 PKCE challenge, all fresh each time, and remembers them in an HttpOnly cookie', async t => {
  const idp = await provider(t), z = await potluck(t, idp)
  const one = await z.start(), two = await z.start()
  expect(one.status).toBe(302)
  expect(one.location.startsWith(`${idp.issuer}/authorize?`)).toBe(true)
  const p = one.params
  expect(p.get('response_type')).toBe('code')
  expect(p.get('client_id')).toBe('potluck')
  expect(p.get('redirect_uri')).toBe(`${z.origin}/api/ov-platform/auth/oidc/callback`)
  expect(p.get('scope')).toBe('openid email profile')
  expect(p.get('code_challenge_method')).toBe('S256')
  for (const name of ['state', 'nonce', 'code_challenge']) {
    expect(p.get(name)).toMatch(/^[A-Za-z0-9_-]{40,}$/)
    expect(two.params.get(name)).not.toBe(p.get(name))
  }
  const line = one.setCookie.find(cookie => cookie.startsWith('zy_oidc='))
  expect(line).toMatch(/; Path=\/; Max-Age=600; HttpOnly; SameSite=Lax$/)
  // What is remembered does not show the verifier in the address.
  expect(one.location).not.toContain(z.cookieOf(one.setCookie, 'zy_oidc').split('=')[1].split('.')[0])
})

test('a provider-verified e-mail binds the existing local account; from then on the subject alone signs in', async t => {
  const idp = await provider(t), z = await potluck(t, idp)
  const user = await z.accounts.createAccount({ emailSource: 'admin', login: 'zhang', email: 'zhang@example.com', name: '张三（本地）' })
  const first = await z.roundTrip({ sub: 'sub-1', email: 'zhang@example.com', email_verified: true, name: '张三' })
  expect(first.back.status).toBe(303)
  expect(first.back.location).toBe('/admin/')
  expect(first.session).toMatch(/^potluck_session=zps_/)
  expect(first.back.setCookie.find(line => line.startsWith('zy_oidc='))).toMatch(/^zy_oidc=; Path=\/; Max-Age=0/)
  expect(await z.accounts.findOidc(idp.issuer, 'sub-1')).toBe(user.id)
  expect((await z.sessions.user({ method: 'GET', headers: { cookie: first.session } })).id).toBe(user.id)
  // PKCE really went to the provider: the verifier sent is the one the challenge came from.
  const sent = idp.seen.at(-1)
  expect(createHash('sha256').update(sent.verifier).digest('base64url')).toBe(sent.challenge)
  // Another e-mail at the provider later, unverified even: the binding by subject still signs the same person in.
  const later = await z.roundTrip({ sub: 'sub-1', email: 'zhang.new@example.com', email_verified: false, name: '张三' })
  expect((await z.sessions.user({ method: 'GET', headers: { cookie: later.session } })).id).toBe(user.id)
  // A name set by hand here is kept.
  expect((await z.identity.getUser(user.id)).name).toBe('张三（本地）')
})

test('without auto provisioning, nobody else gets in: an unknown subject, or an e-mail the provider has not verified', async t => {
  const idp = await provider(t), z = await potluck(t, idp)
  await z.accounts.createAccount({ emailSource: 'admin', login: 'li', email: 'li@example.com', name: '李四' })
  for (const claims of [{ sub: 'sub-x', email: 'nobody@example.com', email_verified: true }, { sub: 'sub-y', email: 'li@example.com', email_verified: false }, { sub: 'sub-z', email: 'li@example.com', email_verified: 'true' }, { sub: 'sub-w' }]) {
    const { back, session } = await z.roundTrip(claims)
    expect(back.status).toBe(303)
    expect(back.location).toBe('/api/ov-platform/auth/login?login_error=oidc_not_linked')
    expect(session).toBeNull()
  }
  expect(await z.accounts.findOidc(idp.issuer, 'sub-y')).toBeNull()
  expect((await z.identity.listUsers()).map(u => u.name)).toEqual(['李四'])
})

test('with auto provisioning, a first sign-in makes the account, named after the provider, and binds it', async t => {
  const idp = await provider(t), z = await potluck(t, idp, { autoProvision: true })
  const { back, session } = await z.roundTrip({ sub: 'sub-new', email: 'Wang.Wu@Example.com', email_verified: true, name: '王五', preferred_username: 'wangwu' }, '/app')
  expect(back.location).toBe('/app')
  expect(session).toMatch(/^potluck_session=zps_/)
  const userId = await z.accounts.findOidc(idp.issuer, 'sub-new')
  expect(await z.identity.getUser(userId)).toMatchObject({ name: '王五', nameSource: 'login', isAdmin: false })
  expect(await z.accounts.credentialOf(userId)).toMatchObject({ login: 'wang.wu@example.com', email: 'wang.wu@example.com', passwordHash: null })
  // An unverified e-mail is not taken as the login name or bound as an e-mail.
  const second = await z.roundTrip({ sub: 'sub-other', email: 'zhao@example.com', email_verified: false, preferred_username: 'Zhao.Liu' })
  const other = await z.accounts.findOidc(idp.issuer, 'sub-other')
  expect(second.session).not.toBeNull()
  expect(await z.accounts.credentialOf(other)).toMatchObject({ login: 'zhao.liu', email: null })
  // Signing in again makes nothing more.
  await z.roundTrip({ sub: 'sub-new', email: 'wang.wu@example.com', email_verified: true, name: '王五' })
  expect(await z.identity.listUsers()).toHaveLength(2)
})

test('a callback cannot keep a session after its binding is removed during sign-in', async t => {
  const idp = await provider(t), z = await potluck(t, idp)
  const user = await z.accounts.createAccount({ login: 'member', name: 'Member' })
  await z.accounts.bindOidc(idp.issuer, 'sub-1', user.id)
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const original = z.sessionStore.put.bind(z.sessionStore)
  const insert = vi.spyOn(z.sessionStore, 'put').mockImplementationOnce(async (...args) => {
    entered.resolve()
    await release.promise
    return original(...args)
  })
  const pending = z.roundTrip({ sub: 'sub-1' })
  try {
    await entered.promise
    await createOrResetAdmin({ ...z, login: 'member', password: 'promoted-password',
      endSessions: id => z.sessions.endAll(id), passwordParams: FAST_PASSWORD_PARAMS })
    expect(await z.accounts.findOidc(idp.issuer, 'sub-1')).toBeNull()
  } finally { release.resolve() }
  const result = await pending
  expect(result.session).toBeNull()
  expect(result.back.location).toContain('login_error=oidc_failed')
  expect(await z.sessionStore.find(insert.mock.calls[0][0])).toBeNull()
})

test('two first callbacks for the same subject sign in as one bound account', async t => {
  const idp = await provider(t), z = await potluck(t, idp, { autoProvision: true })
  const both = Promise.withResolvers(), provision = z.accounts.createOidcAccount.bind(z.accounts)
  let arrivals = 0
  vi.spyOn(z.accounts, 'createOidcAccount').mockImplementation(async (...args) => {
    if (++arrivals === 2) both.resolve()
    await both.promise
    return provision(...args)
  })
  const callbacks = await Promise.all([z.roundTrip({ sub: 'new-subject' }), z.roundTrip({ sub: 'new-subject' })])
  const users = await z.identity.listUsers()
  expect(users).toHaveLength(1)
  const userId = users[0].id
  expect((await z.accounts.oidcOf([userId])).get(userId)).toHaveLength(1)
  expect(await z.accounts.findOidc(idp.issuer, 'new-subject')).toBe(userId)
  for (const result of callbacks) {
    expect(result.back.location).toBe('/admin/')
    expect((await z.sessions.user({ method: 'GET', headers: { cookie: result.session } })).id).toBe(userId)
  }
})

test('state: a callback whose state is not this try\'s, or that comes without the try\'s cookie, or with one tampered with, signs nobody in', async t => {
  const idp = await provider(t), z = await potluck(t, idp, { autoProvision: true })
  const started = await z.start()
  const back = idp.authorize(started.location)
  const forged = new URL(back); forged.searchParams.set('state', 'not-the-state-' + 'x'.repeat(30))
  expect((await z.get(forged, started.tryCookie)).location).toBe('/api/ov-platform/auth/login?login_error=oidc_failed')
  // Login CSRF: a callback address from someone else's try, opened in a browser that did not start it.
  const other = await z.start()
  expect((await z.get(idp.authorize(other.location), null)).location).toBe('/api/ov-platform/auth/login?login_error=oidc_state')
  const [payload, mac] = other.tryCookie.split('=')[1].split('.')
  const changed = JSON.parse(Buffer.from(payload, 'base64url')); changed.r = '//evil.example'
  expect((await z.get(idp.authorize(other.location), `zy_oidc=${b64(changed)}.${mac}`)).location).toBe('/api/ov-platform/auth/login?login_error=oidc_state')
  expect(await z.identity.listUsers()).toEqual([])
})

test('nonce: an ID token carrying another nonce is refused', async t => {
  const idp = await provider(t), z = await potluck(t, idp, { autoProvision: true })
  idp.tamper.nonce = 'some-other-nonce'
  const { back, session } = await z.roundTrip()
  expect(back.location).toBe('/api/ov-platform/auth/login?login_error=oidc_failed')
  expect(session).toBeNull()
  expect(await z.identity.listUsers()).toEqual([])
})

test('PKCE: a code made for another try\'s challenge is refused by the provider, so nobody is signed in', async t => {
  const idp = await provider(t), z = await potluck(t, idp, { autoProvision: true })
  const mine = await z.start(), theirs = await z.start()
  // Their code, with my state put on it, comes back to my browser: the verifier I send does not fit their challenge.
  const back = idp.authorize(theirs.location)
  back.searchParams.set('state', mine.params.get('state'))
  const answer = await z.get(back, mine.tryCookie)
  expect(answer.location).toBe('/api/ov-platform/auth/login?login_error=oidc_failed')
  expect(z.cookieOf(answer.setCookie, 'potluck_session')).toBeNull()
  const sent = idp.seen.at(-1)
  expect(createHash('sha256').update(sent.verifier).digest('base64url')).not.toBe(sent.challenge)
  expect(await z.identity.listUsers()).toEqual([])
})

test('signature: an ID token signed with a key the provider does not publish is refused; so is one from another issuer', async t => {
  const idp = await provider(t), z = await potluck(t, idp, { autoProvision: true })
  idp.tamper.wrongKey = true
  expect((await z.roundTrip()).back.location).toBe('/api/ov-platform/auth/login?login_error=oidc_failed')
  idp.tamper = { tokenIssuer: 'http://127.0.0.1:1/someone-else' }
  expect((await z.roundTrip()).back.location).toBe('/api/ov-platform/auth/login?login_error=oidc_failed')
  idp.tamper = {}
  expect((await z.roundTrip()).session).toMatch(/^potluck_session=zps_/)
})

test('a provider whose discovery names another issuer is not used at all', async t => {
  const idp = await provider(t)
  idp.tamper.issuer = 'https://impostor.example'
  const z = await potluck(t, idp)
  const started = await z.start()
  expect(started.status).toBe(303)
  expect(started.location).toBe('/api/ov-platform/auth/login?login_error=oidc_unavailable')
})

test('a person switched off is not signed in through the provider either', async t => {
  const idp = await provider(t), z = await potluck(t, idp)
  const user = await z.accounts.createAccount({ emailSource: 'admin', login: 'gone', email: 'zhang@example.com', name: '离职' })
  await z.identity.updateUser(user.id, { disabled: true })
  const { back, session } = await z.roundTrip()
  expect(back.location).toBe('/api/ov-platform/auth/login?login_error=account_disabled')
  expect(session).toBeNull()
})

test('where to go afterwards is only ever a path on this site', async t => {
  for (const [given, kept] of [['/admin/#/users', '/admin/#/users'], ['/api/ov-platform/auth/login?code=ABCD-EFGH&oidc=1', '/api/ov-platform/auth/login?code=ABCD-EFGH&oidc=1'], ['//evil.example/x', '/'], ['https://evil.example/', '/'], ['/\\evil.example', '/'], ['', '/'], [undefined, '/'], ['/a\nb', '/']]) expect(safeNext(given)).toBe(kept)
  const idp = await provider(t), z = await potluck(t, idp, { autoProvision: true })
  expect((await z.roundTrip(undefined, '//evil.example/')).back.location).toBe('/')
})

test('the settings: on only with issuer, client id and secret together; openid always asked for; the button has words', () => {
  expect(oidcConfigFromEnv({})).toMatchObject({ enabled: false })
  expect(oidcConfigFromEnv({ OIDC_ISSUER: 'https://idp.example', OIDC_CLIENT_ID: 'c' })).toMatchObject({ enabled: false, problem: expect.stringContaining('要一起配置') })
  expect(oidcConfigFromEnv({ OIDC_ISSUER: 'not a url', OIDC_CLIENT_ID: 'c', OIDC_CLIENT_SECRET: 's' })).toMatchObject({ enabled: false, problem: expect.stringContaining('OIDC_ISSUER') })
  expect(oidcConfigFromEnv({ OIDC_ISSUER: 'https://idp.example', OIDC_CLIENT_ID: 'c', OIDC_CLIENT_SECRET: 's', OIDC_SCOPES: 'email profile', OIDC_BUTTON_LABEL: '用公司账号登录', OIDC_AUTO_PROVISION: 'true' }))
    .toEqual({ enabled: true, issuer: 'https://idp.example', clientId: 'c', clientSecret: 's', scopes: 'openid email profile', label: '用公司账号登录', autoProvision: true })
  // No words of the deployment's own: none are made up here; each page says its default in the viewer's language.
  expect(oidcConfigFromEnv({ OIDC_ISSUER: 'https://idp.example', OIDC_CLIENT_ID: 'c', OIDC_CLIENT_SECRET: 's' })).toMatchObject({ scopes: 'openid email profile', label: '', autoProvision: false })
})

test('the sign-in methods say OIDC is there, with its words and where it starts', async t => {
  const idp = await provider(t), z = await potluck(t, idp)
  const methods = await (await fetch(`${z.origin}/api/ov-platform/auth/methods`)).json()
  expect(methods.methods).toEqual([{ type: 'password' }, { type: 'oidc', label: '用公司账号登录', url: `${z.origin}/api/ov-platform/auth/oidc/start` }])
})

for (const autoProvision of [false, true]) test(`a verified provider address cannot claim an unverified local account (autoProvision=${autoProvision})`, async t => {
  const idp = await provider(t), z = await potluck(t, idp, { autoProvision, signup: { enabled: true } })
  const email = 'shared@example.com'
  const registered = await fetch(`${z.origin}/api/auth/signup`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ login: email, name: 'Local', password: 'local-only-password' }),
  })
  expect(registered.status).toBe(201)
  const { user: existing } = await registered.json()
  expect((await z.accounts.credentialOf(existing.id)).emailSource).toBe('signup')
  const { session } = await z.roundTrip({ sub: 'verified-person', email, email_verified: true })
  const linked = await z.accounts.findOidc(idp.issuer, 'verified-person')
  if (autoProvision) {
    expect(session).toBeTruthy()
    expect(linked).toBeTruthy()
    expect(linked).not.toBe(existing.id)
    expect((await z.accounts.credentialOf(linked)).email).toBeNull()
  } else {
    expect(session).toBeNull()
    expect(linked).toBeNull()
  }
})
