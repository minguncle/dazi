import { createHash, timingSafeEqual } from 'node:crypto'
import { DEFAULT_LOCALE, adoptUserLocale, appError, cookieLocale, errorBody, localeOf, sendLangCookie, t, userLocale } from './i18n/index.mjs'
import { checkEmail, checkLogin, looksLikeEmail, normalizeLogin, publicCredential } from './account-store.mjs'
import { PASSWORD_MIN, PASSWORD_PARAMS, checkNewPassword, createDummyCheck, hashPassword, needsRehash, temporaryPassword, verifyPassword } from './passwords.mjs'
import { clientAddress, addressBucket } from './client-address.mjs'
import { createLoginLimiter } from './login-limits.mjs'
import { noteVisitLocale } from './system-events.mjs'

/**
 * Signing in with this instance's own accounts (and, where configured, an OpenID Connect provider), and the
 * administrators' account work. A sign-in that works opens the browser's session (web-session.mjs); everything after
 * that (device approvals, invitations, the panel, the management page) asks the session who is there.
 *
 * Under /api/auth (public, each route checks for itself):
 *   GET  methods                  which ways to sign in this instance offers
 *   POST login                    login name (or e-mail) and password; a password to change comes as newPassword
 *   POST logout                   ends this browser's session
 *   GET  session                  who is signed in (401 when nobody)
 *   POST password                 change one's own password (the current one is asked)
 *   POST password-link/describe   what a one-time set-password link is for
 *   POST password-link            set the password with such a link, and sign in
 *   POST signup                   make an account oneself, when POTLUCK_ALLOW_SIGNUP allows it
 *   GET  oidc/start, oidc/callback  the OpenID Connect round trip
 * Under /api/identity (behind the management guard, administrators only):
 *   POST users                    a new person: login name, name, and an initial password or a set-password link
 *   POST users/:id/password       reset: a temporary password, a set-password link, or "change it at next sign-in"
 */
const ENTRIES = ['home', 'cli', 'invite']
const SIGNUP_LIMIT = { limit: 10, windowMs: 60 * 60_000 }
const sha = value => createHash('sha256').update(String(value)).digest()
const sameSecret = (a, b) => timingSafeEqual(sha(a), sha(b))
const sameTime = (a, b) => Boolean(a && b && new Date(a).getTime() === new Date(b).getTime())

function bodyFields(body, fields) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(k => !fields.includes(k))) throw appError('REQUEST_FIELDS_UNSUPPORTED')
  return body
}
function countWindow({ limit, windowMs }, now = () => Date.now()) {
  const seen = new Map()
  return key => {
    const at = now(), entry = seen.get(key)
    if (entry && at - entry.since < windowMs) return ++entry.count <= limit
    seen.delete(key)
    if (seen.size >= 20_000) seen.delete(seen.keys().next().value)
    seen.set(key, { since: at, count: 1 })
    return true
  }
}

/**
 * `identity` and `accounts` are the stores; `sessions` the browser sessions; `oidc` an OpenID Connect client or null.
 * `signedIn(user, { entry, created, locale })` runs after every sign-in that works (the personal space, the notice);
 * `displayName(name)` checks a person's name the way the rest of Potluck does.
 */
export function registerLocalAuthRoutes(app, {
  identity, accounts, sessions, oidc = null, signup = { enabled: false, inviteCode: '' }, limiter = createLoginLimiter(),
  publicBase, clientKey = clientAddress(), passwordParams = PASSWORD_PARAMS,
  signedIn = async () => {}, displayName = name => String(name ?? '').trim(), log = line => console.info(line),
}) {
  const auth = '/api/auth'
  const dummy = createDummyCheck(passwordParams)
  const maySignUp = countWindow(SIGNUP_LIMIT), mayUseLink = countWindow({ limit: 30, windowMs: 60_000 })
  const audit = (event, detail) => { try { log(JSON.stringify({ event, ...detail })) } catch {} }
  const route = handler => async (req, res) => {
    res.set({ 'Cache-Control': 'no-store', Vary: 'Cookie' })
    try { res.json(await handler(req, res)) }
    catch (error) {
      const status = [400, 401, 403, 404, 409, 413, 429, 503].includes(error.statusCode) ? error.statusCode : 400
      res.status(status).json(errorBody(req, error))
    }
  }
  const notCrossSite = req => { if (sessions.crossSite(req)) throw appError('REQUEST_CROSS_SITE', 403) }
  const view = (user, credential) => ({ id: user.id, name: user.name, isAdmin: Boolean(user.isAdmin), needsName: !user.name || user.name === user.id || /^\d{6,}$/.test(user.name),
    ...(credential ? { login: credential.login } : {}) })
  /**
   * The language, once someone signs in (docs/i18n.md): a language chosen in this browser before signing in is the
   * person's latest choice, so it becomes the account's; with none, the browser takes the account's (and keeps it after
   * signing out). The sign-in stands whatever happens here.
   */
  const keepLanguage = async (req, res, user) => {
    try {
      const chosen = cookieLocale(req), own = userLocale(user)
      if (chosen && chosen !== own && typeof identity.setLocale === 'function') await identity.setLocale(user.id, chosen)
      else if (!chosen && own) sendLangCookie(req, res, own)
    } catch { /* the account keeps what it had */ }
  }
  /** The one place a sign-in is finished: a fresh session (an old one in this browser is ended first), the person's last sign-in, and what follows. */
  const finish = async (req, res, user, { entry = 'home', how, confirm }) => {
    const created = sameTime(user.createdAt, user.lastLoginAt)
    if (sessions.present(req)) await sessions.end(req, res)
    await sessions.issue(req, res, user, async () => {
      if (!await confirm()) return false
      await identity.touchLogin(user.id)
      return true
    })
    await keepLanguage(req, res, user)
    // The language this sign-in came to, for what is later sent to the person with no request (docs/i18n.md).
    noteVisitLocale(identity, user, req)
    // `locale`: this sign-in's language, for what is made for the person now (their personal space): the page's, the
    // choice this browser carried in, else the account's and then the browser's.
    const locale = cookieLocale(req) ? localeOf(req) : adoptUserLocale(req, user)
    try { await signedIn(user, { entry: ENTRIES.includes(entry) ? entry : 'home', created, locale }) } catch { /* the sign-in stands */ }
    audit('vault.login', { userId: user.id, via: how })
  }
  const current = async req => {
    const user = await sessions.user(req)
    if (!user) throw appError('SIGN_IN_NEEDED', 401)
    if (user.disabled) throw appError('ACCOUNT_DISABLED', 403)
    adoptUserLocale(req, user)
    return user
  }

  const passwordCurrent = (userId, expected) => async () => {
    const current = await accounts.credentialOf(userId)
    return Boolean(current) && Number(current.passwordChangedAt) === Number(expected) && !current.mustChange
  }
  const reserve = (res, address, key) => {
    const attempt = limiter.reserve(address, key)
    if (attempt.wait) {
      res.set('Retry-After', String(attempt.wait))
      throw appError('LOGIN_RATE_LIMITED', 429, { count: Math.ceil(attempt.wait / 60) })
    }
    return attempt
  }

  app.get(`${auth}/methods`, route(async req => ({
    // The button says what the deployment configured (OIDC_BUTTON_LABEL), otherwise our own words in the request's language.
    methods: [{ type: 'password' }, ...(oidc ? [{ type: 'oidc', label: oidc.label || t(localeOf(req), 'common.signIn.oidcDefault'), url: `${publicBase(req)}/auth/oidc/start` }] : [])],
    signup: { enabled: Boolean(signup.enabled), inviteCode: Boolean(signup.enabled && signup.inviteCode) },
    passwordMinLength: PASSWORD_MIN,
  })))

  app.post(`${auth}/login`, route(async (req, res) => {
    const { login, password, newPassword, entry } = bodyFields(req.body, ['login', 'password', 'newPassword', 'entry'])
    notCrossSite(req)
    const name = normalizeLogin(login), address = clientKey(req)
    if (!name || typeof password !== 'string' || !password) throw appError('LOGIN_FIELDS_MISSING')
    const credential = name.length <= 254 ? await accounts.findByLogin(name) : null
    const key = credential ? `user:${credential.userId}` : `login:${name.slice(0, 254)}`
    const attempt = reserve(res, address, key)
    let right = false
    try {
      right = credential?.passwordHash && password.length <= 1024 ? await verifyPassword(password, credential.passwordHash) : await dummy(password)
    } finally {
      attempt.finish(right)
    }
    const user = right ? await identity.getUser(credential.userId) : null
    if (!user) {
      audit('vault.login.failed', { via: 'password' })
      throw appError('LOGIN_FAILED', 401)
    }
    if (user.disabled) throw appError('ACCOUNT_DISABLED', 403)
    let expected = credential.passwordChangedAt
    if (credential.mustChange) {
      // Asked to choose a new password before anything else: no session until it is chosen.
      if (newPassword === undefined) throw appError('PASSWORD_CHANGE_REQUIRED', 403)
      const next = checkNewPassword(newPassword, { login: credential.login })
      if (next === password.normalize('NFC')) throw appError('PASSWORD_UNCHANGED')
      expected = await accounts.setPasswordIf(user.id, credential, await hashPassword(next, passwordParams))
      if (!expected) throw appError('LOGIN_FAILED', 401)
      await sessions.endAll(user.id)
      audit('vault.password.changed', { userId: user.id, by: 'self', at: 'login' })
    }
    await finish(req, res, user, { entry, how: 'password', confirm: passwordCurrent(user.id, expected) })
    if (!credential.mustChange && needsRehash(credential.passwordHash, passwordParams)) {
      // Stronger parameters than this hash was made with: made again now, while the password is at hand.
      hashPassword(password, passwordParams).then(stronger => accounts.rehash(user.id, credential.passwordHash, stronger)).catch(() => {})
    }
    return { user: view(user, credential) }
  }))

  app.post(`${auth}/logout`, route(async (req, res) => {
    bodyFields(req.body || {}, [])
    notCrossSite(req)
    await sessions.end(req, res)
    return { ok: true }
  }))

  app.get(`${auth}/session`, route(async req => {
    const user = await current(req)
    return { user: view(user, await accounts.credentialOf(user.id)), account: publicCredential(await accounts.credentialOf(user.id)) }
  }))

  app.post(`${auth}/password`, route(async (req, res) => {
    const user = await current(req)
    const { currentPassword, newPassword } = bodyFields(req.body, ['currentPassword', 'newPassword'])
    const credential = await accounts.credentialOf(user.id)
    if (!credential?.passwordHash) throw appError('PASSWORD_NOT_SET', 409)
    const attempt = reserve(res, clientKey(req), `user:${user.id}`)
    let right = false
    try {
      right = typeof currentPassword === 'string' && currentPassword.length <= 1024 && await verifyPassword(currentPassword, credential.passwordHash)
      if (!right) throw appError('WRONG_PASSWORD', 403)
      const next = checkNewPassword(newPassword, { login: credential.login })
      if (next === currentPassword.normalize('NFC')) throw appError('PASSWORD_UNCHANGED')
      if (!await accounts.setPasswordIf(user.id, credential, await hashPassword(next, passwordParams))) throw appError('WRONG_PASSWORD', 403)
    } finally {
      attempt.finish(right)
    }
    // Every other browser signed in as this person has to sign in again; this one stays.
    await sessions.endAll(user.id, { keep: sessions.hashOf(req) })
    audit('vault.password.changed', { userId: user.id, by: 'self' })
    return { changed: true }
  }))

  const linkOf = async token => typeof token === 'string' && token.length < 200 ? accounts.describePasswordLink(token) : null
  app.post(`${auth}/password-link/describe`, route(async req => {
    const { token } = bodyFields(req.body, ['token'])
    if (!mayUseLink(addressBucket(clientKey(req)))) throw appError('RATE_LIMITED', 429)
    const link = await linkOf(token)
    const user = link && await identity.getUser(link.userId)
    if (!user || user.disabled) throw appError('PASSWORD_LINK_INVALID', 404)
    return { login: link.login, name: user.name, expiresAt: link.expiresAt }
  }))
  app.post(`${auth}/password-link`, route(async (req, res) => {
    const { token, password } = bodyFields(req.body, ['token', 'password'])
    notCrossSite(req)
    if (!mayUseLink(addressBucket(clientKey(req)))) throw appError('RATE_LIMITED', 429)
    const link = await linkOf(token)
    const user = link && await identity.getUser(link.userId)
    if (!user || user.disabled) throw appError('PASSWORD_LINK_INVALID', 404)
    const value = checkNewPassword(password, { login: link.login })
    const hash = await hashPassword(value, passwordParams)
    const used = await accounts.usePasswordLink(token, hash, { withChangeTime: true })
    if (used?.userId !== user.id) throw appError('PASSWORD_LINK_INVALID', 404)
    await sessions.endAll(user.id)
    audit('vault.password.changed', { userId: user.id, by: 'link' })
    await finish(req, res, user, { how: 'password-link', confirm: passwordCurrent(user.id, used.changedAt) })
    return { user: view(user, link) }
  }))

  app.post(`${auth}/signup`, route(async (req, res) => {
    if (!signup.enabled) throw appError('SIGNUP_CLOSED', 404)
    const { login, name, password, email, inviteCode } = bodyFields(req.body, ['login', 'name', 'password', 'email', 'inviteCode'])
    notCrossSite(req)
    if (!maySignUp(addressBucket(clientKey(req)))) throw appError('SIGNUP_RATE_LIMITED', 429)
    if (signup.inviteCode && (typeof inviteCode !== 'string' || !sameSecret(inviteCode.trim(), signup.inviteCode))) throw appError('INVITE_CODE_WRONG', 403)
    const loginName = checkLogin(login)
    const mail = email ? checkEmail(email) : looksLikeEmail(loginName) ? loginName : null
    const value = checkNewPassword(password, { login: loginName })
    const hash = await hashPassword(value, passwordParams)
    const user = await accounts.createAccount({ login: loginName, email: mail, emailSource: mail ? 'signup' : null, name: displayName(name), passwordHash: hash })
    audit('vault.account.created', { userId: user.id, by: 'signup' })
    await finish(req, res, user, { how: 'signup', confirm: passwordCurrent(user.id, user.createdAt) })
    res.status(201)
    return { user: view(user, { login: loginName }) }
  }))

  if (oidc) {
    // Back to the sign-in page, which says what went wrong; never anywhere the request named.
    const fail = (req, res, code) => res.redirect(303, `${publicBase(req, { relative: true })}/auth/login?login_error=${encodeURIComponent(code)}`)
    app.get(`${auth}/oidc/start`, async (req, res) => {
      res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' })
      try { res.redirect(302, (await oidc.start(req, res, { next: req.query.next })).href) }
      catch (error) { audit('vault.login.oidc_unavailable', { error: String(error?.message ?? error).slice(0, 200) }); fail(req, res, 'oidc_unavailable') }
    })
    app.get(`${auth}/oidc/callback`, async (req, res) => {
      res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' })
      let result
      try { result = await oidc.finish(req, res) } catch (error) {
        audit('vault.login.failed', { via: 'oidc', code: error.code || 'oidc_failed', error: String(error?.cause?.code || error?.cause?.message || '').slice(0, 120) })
        return fail(req, res, error.code || 'oidc_failed')
      }
      try {
        const user = await oidcUser(result.claims, { locale: localeOf(req) })
        if (!user) return fail(req, res, 'oidc_not_linked')
        if (user.disabled) return fail(req, res, 'account_disabled')
        await finish(req, res, user, { how: 'oidc', confirm: async () => await accounts.findOidc(result.claims.issuer, result.claims.subject) === user.id })
        res.redirect(303, result.next)
      } catch (error) {
        audit('vault.login.failed', { via: 'oidc', code: 'oidc_account', error: String(error?.message ?? error).slice(0, 200) })
        fail(req, res, 'oidc_failed')
      }
    })
  }
  /**
   * Who an identity provider's sign-in is: whoever (issuer, subject) is bound to; else the account with that e-mail
   * address, if both the local record and the provider attest to it; else, with OIDC_AUTO_PROVISION, a new
   * account. Anyone else gets in nowhere. `locale` is the language of the sign-in, for a name made up when the provider gives none.
   */
  async function oidcUser({ issuer, subject, email, emailVerified, name, preferredUsername }, { locale = DEFAULT_LOCALE } = {}) {
    const bound = await accounts.findOidc(issuer, subject)
    if (bound) {
      const user = await identity.getUser(bound)
      if (!user) return null
      await accounts.touchOidc(issuer, subject)
      // A name that came from the provider follows it; one set by hand stays (identity-store's nameAfterLogin).
      if (!name) return user
      try { return await identity.upsertUser({ id: user.id, name: name.slice(0, 32) }) } catch { return user }
    }
    const verified = email && emailVerified && looksLikeEmail(email) ? email : null
    const byEmail = verified ? await accounts.findByEmail(verified) : null
    if (byEmail && await accounts.bindOidc(issuer, subject, byEmail.userId, verified, { requireTrustedEmail: true })) {
      audit('vault.oidc.bound', { userId: byEmail.userId, issuer })
      return identity.getUser(byEmail.userId)
    }
    if (!oidc.autoProvision) return null
    // A local login or unverified address can occupy this name without owning the mailbox.
    const freeEmail = verified && !await accounts.findByLogin(verified) ? verified : null
    const candidates = [freeEmail, preferredUsername && normalizeLogin(preferredUsername), `oidc-${createHash('sha256').update(`${issuer}\u0000${subject}`).digest('hex').slice(0, 10)}`].filter(Boolean)
    let lastError = null
    for (const candidate of candidates) {
      let login
      try { login = checkLogin(candidate) } catch { continue }
      try {
        const { user, created } = await accounts.createOidcAccount(issuer, subject, verified, { login, email: freeEmail, emailSource: freeEmail ? 'oidc' : null, name: providerName({ name, preferredUsername, email: verified }, locale), nameSource: 'login' })
        if (created) audit('vault.account.created', { userId: user.id, by: 'oidc', issuer })
        return user
      } catch (error) { if (error.statusCode !== 409) throw error; lastError = error }
    }
    throw lastError ?? appError('ACCOUNT_NOT_CREATED', 409)
  }
  const providerName = ({ name, preferredUsername, email }, locale) => {
    for (const candidate of [name, preferredUsername, email?.split('@')[0]]) {
      try { if (candidate) return displayName(String(candidate).slice(0, 32)) } catch { /* the next one */ }
    }
    return t(locale, 'auth.account.newColleague')
  }

  // ---- Administrators (behind the management guard) ----
  const actorOf = req => req.potluckAdmin?.id ?? 'admin'
  // The sign-in page at the address the rest of Potluck's links use (invitations, device logins); it opens the set-password card.
  const setupUrl = (req, token) => `${publicBase(req)}/auth/login?setup=${encodeURIComponent(token)}`
  app.post('/api/identity/users', route(async (req, res) => {
    const { login, name, email, password, link, isAdmin } = bodyFields(req.body, ['login', 'name', 'email', 'password', 'link', 'isAdmin'])
    if (isAdmin !== undefined && typeof isAdmin !== 'boolean') throw appError('IS_ADMIN_INVALID')
    const loginName = checkLogin(login)
    const mail = email ? checkEmail(email) : looksLikeEmail(loginName) ? loginName : null
    if ((password === undefined || password === '') === (link !== true)) throw appError('PASSWORD_OR_LINK')
    const passwordHash = link === true ? null : await hashPassword(checkNewPassword(password, { login: loginName }), passwordParams)
    // An initial password someone else chose is changed at the first sign-in.
    const user = await accounts.createAccount({ login: loginName, email: mail, emailSource: mail ? 'admin' : null, name: displayName(name), passwordHash, mustChange: Boolean(passwordHash), isAdmin: isAdmin === true })
    audit('vault.account.created', { userId: user.id, by: actorOf(req), isAdmin: user.isAdmin })
    const issued = link === true ? await accounts.createPasswordLink(user.id, { createdBy: `user:${actorOf(req)}` }) : null
    res.status(201)
    return { user: { ...user, account: publicCredential(await accounts.credentialOf(user.id)) }, ...(issued ? { setupUrl: setupUrl(req, issued.token), expiresAt: issued.expiresAt } : {}) }
  }))
  app.post('/api/identity/users/:id/password', route(async req => {
    const { mode, login, email } = bodyFields(req.body, ['mode', 'login', 'email'])
    if (!['temporary', 'link', 'force'].includes(mode)) throw appError('RESET_MODE_INVALID')
    const user = await identity.getUser(req.params.id)
    if (!user) throw appError('USER_NOT_FOUND', 404)
    let credential = await accounts.credentialOf(user.id)
    // Someone without a login name yet (from before local accounts, or made by an identity provider) is given one here.
    if (!credential) {
      if (login === undefined) throw appError('LOGIN_NAME_NEEDED')
      const loginName = checkLogin(login)
      credential = await accounts.addCredential(user.id, { login: loginName, email: email ? checkEmail(email) : looksLikeEmail(loginName) ? loginName : null, emailSource: email || looksLikeEmail(loginName) ? 'admin' : null })
    } else if (login !== undefined || email !== undefined) throw appError('LOGIN_NAME_KEPT')
    const by = actorOf(req)
    if (mode === 'force') {
      await accounts.setMustChange(user.id, true)
      audit('vault.password.reset', { userId: user.id, by, mode })
      return { mustChangePassword: true, account: publicCredential(await accounts.credentialOf(user.id)) }
    }
    if (mode === 'temporary') {
      const value = temporaryPassword()
      await accounts.setPassword(user.id, await hashPassword(value, passwordParams), { mustChange: true })
      await sessions.endAll(user.id)
      audit('vault.password.reset', { userId: user.id, by, mode })
      return { temporaryPassword: value, account: publicCredential(await accounts.credentialOf(user.id)) }
    }
    const issued = await accounts.createPasswordLink(user.id, { createdBy: `user:${by}` })
    await sessions.endAll(user.id)
    audit('vault.password.reset', { userId: user.id, by, mode })
    return { setupUrl: setupUrl(req, issued.token), expiresAt: issued.expiresAt, account: publicCredential(await accounts.credentialOf(user.id)) }
  }))

  return { oidcUser }
}

/**
 * What `node server/cli/create-admin.mjs` does: makes an administrator with this login name and password, or, when
 * the login name is taken, makes that person an administrator again (switched back on) with this new password and
 * signs them out everywhere. For an instance whose administrators are all gone or locked out.
 */
export async function createOrResetAdmin({ identity, accounts, login, password, name = '', locale = DEFAULT_LOCALE, endSessions = async () => {}, passwordParams = PASSWORD_PARAMS }) {
  const loginName = checkLogin(login)
  const value = checkNewPassword(password, { login: loginName })
  const passwordHash = await hashPassword(value, passwordParams)
  const existing = await accounts.findByLogin(loginName)
  if (!existing) {
    const user = await accounts.createAccount({ login: loginName, email: looksLikeEmail(loginName) ? loginName : null, emailSource: looksLikeEmail(loginName) ? 'admin' : null, name: String(name || '').trim().slice(0, 32) || t(locale, 'auth.firstAdmin.defaultName'), passwordHash, isAdmin: true })
    return { created: true, user }
  }
  const prior = await identity.getUser(existing.userId)
  if (!prior.isAdmin) {
    const revoked = await accounts.promoteToAdmin(existing.userId, passwordHash, endSessions)
    return { created: false, user: await identity.getUser(existing.userId), revoked }
  }
  await accounts.setPassword(existing.userId, passwordHash, { mustChange: false })
  const user = await identity.updateUser(existing.userId, { isAdmin: true, disabled: false })
  await endSessions(existing.userId)
  return { created: false, user }
}

/**
 * The first administrator, from POTLUCK_ADMIN_EMAIL and POTLUCK_ADMIN_PASSWORD: made only while no administrator
 * exists at all (one switched off counts), so changing or removing the variables later changes nothing. The password
 * is never written to the log. A login name someone already has is left alone. Without a `name` the administrator is
 * called by the default language's word for one; what is logged is for the people running the server, in English.
 */
export async function ensureFirstAdmin({ identity, accounts, email, password, name = t(DEFAULT_LOCALE, 'auth.firstAdmin.defaultName'), log = line => console.info(line), passwordParams = PASSWORD_PARAMS }) {
  const login = String(email ?? '').trim(), secret = String(password ?? '')
  if (!login && !secret) return { created: false, reason: 'not-configured' }
  if (!login || !secret) { log(JSON.stringify({ event: 'potluck.first_admin.skipped', reason: 'POTLUCK_ADMIN_EMAIL and POTLUCK_ADMIN_PASSWORD must be set together' })); return { created: false, reason: 'incomplete' } }
  if (await identity.hasAdmin()) return { created: false, reason: 'admin-exists' }
  let loginName
  try { loginName = checkLogin(login); checkNewPassword(secret, { login: loginName }) } catch (error) {
    log(JSON.stringify({ event: 'potluck.first_admin.skipped', reason: error.message, code: error.code }))
    return { created: false, reason: 'invalid' }
  }
  if (await accounts.findByLogin(loginName)) {
    log(JSON.stringify({ event: 'potluck.first_admin.skipped', reason: 'someone already has this login name; use node server/cli/create-admin.mjs to make an administrator' }))
    return { created: false, reason: 'login-taken' }
  }
  const user = await accounts.createAccount({ login: loginName, email: looksLikeEmail(loginName) ? loginName : null, emailSource: looksLikeEmail(loginName) ? 'admin' : null, name, passwordHash: await hashPassword(secret, passwordParams), isAdmin: true })
  log(JSON.stringify({ event: 'potluck.first_admin.created', userId: user.id, login: loginName }))
  return { created: true, user }
}
