import express from 'express'
import { isReservedName, notReserved } from './system-identity.mjs'
import { PERSONAL_SPACE_CLIENT, isPersonalSpaceName, listIn, personalSpaceLabel, personalSpaceName } from './knowledge-base-project-store.mjs'
import { ROLES, canRead, canWrite, confirmIssued, normalizeUserCode } from './identity-store.mjs'
import { createMemoryOrgStore } from './org-store.mjs'
import { createAccessPolicy, placementFields } from './access-policy.mjs'
import { createPromotions } from './promotions.mjs'
import { keepPluginParams, maskBindingParams } from './vault-plugins.mjs'
import { firstAdminCheck, sendHomePage } from './home-page.mjs'
import { registerLocalAuthRoutes } from './local-auth.mjs'
import { createMemoryAccountStore, publicCredential } from './account-store.mjs'
import { createMemorySessionStore, createWebSessions } from './web-session.mjs'
import { PASSWORD_PARAMS } from './passwords.mjs'
import { clientAddress, addressBucket } from './client-address.mjs'
import { createLoginLimiter } from './login-limits.mjs'
import { adoptUserLocale, appError, cookieLocale, errorBody, languageAnswer, LOCALE_SETTINGS, localeForUser, localeOf, sendLangCookie, t, userSetting } from './i18n/index.mjs'
import { skillLocale } from './knowledge-base-project-skill.mjs'

function bodyFields(body, fields) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(k => !fields.includes(k))) throw appError('REQUEST_FIELDS_UNSUPPORTED')
  return body
}
/** What marks a personal space (knowledge-base-project-store.mjs keeps the name helpers). */
export const PERSONAL_CLIENT = PERSONAL_SPACE_CLIENT
/**
 * At most `limit` calls per key in each window, counted in this process only (each instance has its own count, and a
 * restart forgets it). Answers whether this call is within the limit.
 */
export function createRateWindow({ limit, windowMs = 60_000, now = () => Date.now(), maxKeys = 20_000 } = {}) {
  const seen = new Map()
  return key => {
    const at = now(), entry = seen.get(key)
    if (entry && at - entry.since < windowMs) return ++entry.count <= limit
    seen.delete(key)
    if (seen.size >= maxKeys) seen.delete(seen.keys().next().value)
    seen.set(key, { since: at, count: 1 })
    return true
  }
}
// Starting and polling a device login need no credential, so each source address gets only so many a minute. A whole
// office can sit behind one address: thirty people polling every three seconds is 600 a minute.
export const DEVICE_LIMITS = Object.freeze({ create: 20, poll: 600, windowMs: 60_000 })
const bearer = authorization => /^Bearer\s+(.+)$/i.exec(String(authorization ?? '').trim())?.[1]?.trim() ?? ''

/**
 * Public routes under /api/auth (own authentication) and admin routes under the management guard.
 * `projects()` returns the live project list; `publicBase(req)` the user-facing API root.
 */
/**
 * `sessions` are the browser sessions (web-session.mjs) a sign-in opens; `accounts` the local accounts
 * (account-store.mjs). `oidc` is an OpenID Connect client or null; `signup` says whether people may make their own
 * account (`{ enabled, inviteCode }`). Left out, each is made in memory, which is what most tests want.
 */
export function registerIdentityRoutes(app, { tagBackfill = null, noteArchive = null, store, org = createMemoryOrgStore(), policy, promotions, projects, publicBase, buildGenericSkill, createProject, renameProject, removeProject, attachDepartment, writeRoster, memories, memoryList, memoryAct, projectPlugins, panelLink, notices = null, agentSeen = null, knownAgent = null, deviceLimits = DEVICE_LIMITS,
  accounts = createMemoryAccountStore({ identity: store }), sessions = createWebSessions({ store: createMemorySessionStore(), identity: store }),
  oidc = null, signup = { enabled: false, inviteCode: '' }, loginLimiter = createLoginLimiter(), passwordParams = PASSWORD_PARAMS,
  // Whose request this counts as, the same way as the client downloads: the entry in front of the own domain rewrites X-Real-IP.
  clientKey = clientAddress() }) {
  policy ??= createAccessPolicy({ identity: store, org, projects })
  promotions ??= createPromotions({ org, identity: store, policy, projects, viking: async () => { throw appError('PROJECT_KNOWLEDGE_BASE_UNAVAILABLE', 503) }, getConfig: async () => ({}) })
  const auth = '/api/auth'
  app.use(auth, express.json({ limit: '64kb' }))
  const route = handler => async (req, res) => {
    res.set({ 'Cache-Control': 'no-store', Vary: 'Authorization, Cookie' })
    try { res.json(await handler(req, res)) }
    catch (error) {
      const status = [400, 401, 403, 404, 409, 413, 429, 503].includes(error.statusCode) ? error.statusCode : 400
      res.status(status).json(errorBody(req, error))
    }
  }
  // Said in the alert group on the side (activity-notices.mjs); never waited for, never fails the request.
  const tell = (method, ...args) => { try { notices?.[method]?.(...args)?.catch?.(() => {}) } catch {} }
  // The Skill names the agent it runs in (X-Dazi-Agent) on every call; that alone counts as the agent having come.
  const agentOf = req => String(req.get?.('X-Dazi-Agent') ?? req.headers?.['x-dazi-agent'] ?? '').trim().toLowerCase().slice(0, 32)
  const noteAgent = (userId, agent, options) => { if (!agent) return; try { agentSeen?.(userId, agent, options)?.catch?.(() => {}) } catch {} }
  /**
   * The person signed in in this browser (the session cookie a local or OIDC sign-in opened). `entry` (home / cli /
   * invite) is what they came to do; every such request also lets what is still owed to them go out (activity-notices.mjs).
   * Being signed in is the only way in here: no header from any other login service counts.
   */
  // Re-read the cookie using a fresh request context; sessions.user caches its first lookup on the request.
  const browserStillSignedIn = (req, userId) => async () => {
    const current = await sessions.user({ method: req.method, headers: req.headers })
    return current?.id === userId && !current.disabled
  }
  const signedIn = async (req, entry) => {
    const user = await sessions.user(req)
    if (!user) throw appError('SIGN_IN_NEEDED', 401)
    if (user.disabled) throw appError('ACCOUNT_DISABLED', 403)
    adoptUserLocale(req, user)
    tell('signedIn', user, { entry })
    return user
  }
  /**
   * The language to make words in for a person on their own request: the request's when it says one (the caller's
   * X-Dazi-Lang, the person's own choice, the browser's), otherwise the one their last visit came to (the command line
   * sends none yet), else the default.
   */
  const personLocale = (req, user) => { const locale = adoptUserLocale(req, user); return req?.localeSource === 'default' ? localeForUser(user) : locale }
  // A request with a personal token is the Skill's; one without is a page's, signed in through the session.
  const hasBearer = req => /^Bearer\s+\S/i.test(String(req.headers.authorization ?? ''))
  const personal = async req => {
    const found = await store.findToken(bearer(req.headers.authorization))
    if (!found) throw appError('TOKEN_INVALID', 401)
    if (found.user.disabled) throw appError('ACCOUNT_DISABLED', 403)
    adoptUserLocale(req, found.user)
    noteAgent(found.user.id, agentOf(req))
    return found
  }
  // A personal token handed out is an agent coming on: the one named on the request, or "the command line" if none is.
  const tokenIssued = (req, user) => {
    const agent = agentOf(req)
    if (agent && agentSeen && knownAgent?.(agent)) noteAgent(user.id, agent, { fresh: true })
    else tell('connected', user, '')
  }
  const projectNames = async () => new Map((await projects()).map(p => [p.id, p]))
  // What a person can open: direct grants, their departments' grants, client grants and their department spaces.
  // A personal space is listed for, and reachable by, its owner only; administrators included.
  // A parent project read through a child project is listed too (role viewer, `inherited`), and each project says
  // where it stands (`parent`, `children`); being listed that way is not membership. Names are for a reader in `locale`:
  // their own personal space in their words (personalSpaceLabel), whatever language it was made in.
  const accessible = async (user, locale = localeForUser(user)) => (await policy.accessible(user, { inherited: true, locale }))
    .filter(r => r.project.client !== PERSONAL_CLIENT || r.sources.some(s => s.type === 'direct'))
    // company: one of the deployment's company-wide projects (DAZI_COMPANY_PROJECTS), which everyone signed in reads;
    // the command line and the Skill find the company's shared knowledge by this mark, never by a name.
    .map(r => ({ id: r.project.id, name: personalSpaceLabel(r.project, locale, user.name), client: r.project.client || '', role: r.role, ...(r.project.departmentId ? { departmentSpace: true } : {}), ...(r.project.client === PERSONAL_CLIENT ? { personalSpace: true } : {}), ...(r.sources?.some(s => s.type === 'company') ? { company: true } : {}), ...placementFields(r) }))

  // The generic Skill carries no credential, so anyone may download it; access starts with dazi.py login.
  // It comes in the downloader's language (skillLocale): their own setting when the request says who they are.
  if (buildGenericSkill) app.get(`${auth}/skill`, async (req, res) => {
    try {
      let user = null
      try { user = hasBearer(req) ? (await store.findToken(bearer(req.headers.authorization)))?.user ?? null : await sessions.user(req) } catch { user = null }
      const locale = skillLocale(req, user?.disabled ? null : user)
      const archive = await buildGenericSkill({ platformApiBaseUrl: publicBase(req), locale })
      res.set({ 'Content-Type': 'application/zip', 'Cache-Control': 'no-store', 'Content-Language': locale, Vary: 'Accept-Language, Cookie, Authorization, X-Dazi-Lang', 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(archive.fileName)}` }).send(archive.buffer)
    } catch { res.status(503).json(errorBody(req, appError('SKILL_PACKAGE_UNAVAILABLE', 503))) }
  })
  // No page of its own any more: the home page, which opens the sign-in, command-line or invitation card from
  // ?panel=1 / ?code= / ?invite=. The address stays, since links the Skill and invitations handed out point here.
  // What the sign-in card offers (never a secret: the same any visitor sees, and what GET methods answers).
  const login = { oidc: oidc ? { label: oidc.label } : null, signup: { enabled: Boolean(signup.enabled), inviteCode: Boolean(signup.enabled && signup.inviteCode) } }
  const needsAdmin = firstAdminCheck(store)
  app.get(`${auth}/login`, async (req, res) => {
    try { await sendHomePage(res, { req, login, user: await sessions.user(req).catch(() => null), needsAdmin: await needsAdmin() }) } catch { res.status(503).json(errorBody(req, appError('PAGE_UNAVAILABLE', 503))) }
  })
  // Local accounts and OIDC: sign-in, sign-out, passwords, and the administrators' account work.
  const localAuth = registerLocalAuthRoutes(app, {
    identity: store, accounts, sessions, oidc, signup, limiter: loginLimiter, publicBase, clientKey, passwordParams,
    displayName: name => displayName(name),
    // A sign-in that works is enough to use Dazi: the personal space is made here too, and the sign-in is told.
    signedIn: async (user, { entry, created, locale }) => { tell('signedIn', user, { entry, created }); await personalSpace(user, locale)?.catch(() => null) },
  })
  // Device login: the CLI gets a secret device code; the person approves the short user code in a browser.
  // `kind: 'client'` is the desktop client's welcome page asking: the same approval in the system browser, but what it
  // is handed afterwards is a one-time panel link, never a personal token. Anything else is the command line, as before.
  const limits = { ...DEVICE_LIMITS, ...(deviceLimits || {}) }
  const mayCreateDevice = createRateWindow({ limit: limits.create, windowMs: limits.windowMs })
  const mayPollDevice = createRateWindow({ limit: limits.poll, windowMs: limits.windowMs })
  app.post(`${auth}/device`, route(async (req, res) => {
    const { label, kind } = bodyFields(req.body || {}, ['label', 'kind'])
    if (!mayCreateDevice(addressBucket(clientKey(req)))) throw appError('DEVICE_RATE_LIMITED', 429)
    if (kind === 'client' && !panelLink) throw appError('PANEL_UNAVAILABLE', 503)
    // Without a label of its own, the login is named in the language of whoever started it.
    const named = String(label ?? '').trim() ? label : t(localeOf(req), kind === 'client' ? 'auth.device.label.client' : 'auth.device.label.cli')
    const device = await store.createDevice({ label: named, kind })
    const verificationUri = `${publicBase(req)}/auth/login?code=${encodeURIComponent(device.userCode)}`
    res.status(201)
    return { ...device, verificationUri }
  }))
  app.get(`${auth}/device`, route(async req => {
    const device = await store.describeDevice(req.query.code)
    if (!device) throw appError('DEVICE_CODE_EXPIRED', 404)
    return { userCode: device.userCode, label: device.label, kind: device.kind === 'client' ? 'client' : 'cli', expiresAt: device.expiresAt }
  }))
  app.post(`${auth}/device/approve`, route(async req => {
    const { userCode } = bodyFields(req.body, ['userCode'])
    const code = normalizeUserCode(userCode)
    // Approving the desktop client is signing in to the panel, like the home page's own sign-in; the rest is the command line.
    const client = (await store.describeDevice(code))?.kind === 'client'
    const user = await signedIn(req, client ? 'home' : 'cli')
    const approved = await store.approveDevice(code, user.id, browserStillSignedIn(req, user.id))
    // As with the web sign-in: the personal space is made here too, and the approval stands even if that fails.
    if (approved?.kind === 'client') await personalSpace(user, localeOf(req))?.catch(() => null)
    console.info(JSON.stringify({ event: 'vault.login.approved', userId: user.id, ...(approved?.kind === 'client' ? { kind: 'client' } : {}) }))
    return { approved: true, kind: approved?.kind === 'client' ? 'client' : 'cli', user: { id: user.id, name: user.name } }
  }))
  app.post(`${auth}/device/token`, route(async (req, res) => {
    const { deviceCode } = bodyFields(req.body, ['deviceCode'])
    // Said as slow_down, which every poller already answers by waiting longer, so a login under way is not lost to it.
    if (!mayPollDevice(addressBucket(clientKey(req)))) { res.status(429); return { status: 'slow_down', ...errorBody(req, appError('RATE_LIMITED', 429)) } }
    const result = await store.pollDevice(String(deviceCode ?? ''))
    if (result.status !== 'approved') { res.status(result.status === 'pending' || result.status === 'slow_down' ? 202 : 410); return { status: result.status } }
    if (result.kind === 'client') {
      // The approval is used up either way: an account switched off in between gets no link, and no second try.
      if (!panelLink || !result.user || result.user.disabled) throw appError('ACCOUNT_DISABLED', 403)
      console.info(JSON.stringify({ event: 'panel.login.ticket', userId: result.user.id, via: 'client' }))
      req.confirmPanelTicket = () => store.consumedDevice(result.user.id, deviceCode)
      return { status: 'approved', url: await panelLink(req, result.user.id), expiresIn: 120 }
    }
    if (!result.user.disabled) tokenIssued(req, result.user)
    // `locale`: the person's language setting, so the command line can follow it from the first command (docs/i18n.md).
    return { status: 'approved', token: result.token, user: { id: result.user.id, name: result.user.name, enterprise: result.user.enterprise }, projects: await accessible(result.user, personLocale(req, result.user)), locale: userSetting(result.user) }
  }))
  // The desktop client signing in through the system browser, with a return to this machine. The client opens a
  // listener on 127.0.0.1 and the sign-in page in the browser, with a `state` it made up. The page, signed in, asks
  // here for a one-time code and sends the browser to http://127.0.0.1:<port> with it; the client then trades code
  // and state for a panel link. Nothing here ever redirects anywhere, and no host is taken from the request: the page
  // only ever goes back to 127.0.0.1. A code is worth nothing without the state its client made up, is good once and
  // for two minutes, and is never written to a log. No personal token is made and no agent is said to have come on.
  const CLIENT_STATE = /^[A-Za-z0-9_-]{32,128}$/
  if (panelLink) app.post(`${auth}/client-login`, route(async req => {
    const { state, port } = bodyFields(req.body, ['state', 'port'])
    if (typeof state !== 'string' || !CLIENT_STATE.test(state) || !Number.isInteger(port) || port < 1024 || port > 65535) throw appError('CLIENT_LOGIN_INVALID')
    if (!mayCreateDevice(addressBucket(clientKey(req)))) throw appError('DEVICE_RATE_LIMITED', 429)
    const user = await signedIn(req, 'home')
    // As with the web sign-in: the personal space is made here too, and signing in goes on even if that fails.
    await personalSpace(user, localeOf(req))?.catch(() => null)
    const issued = await store.createClientLogin(user.id, state)
    await confirmIssued(browserStillSignedIn(req, user.id), () => store.dropClientLogin(user.id, issued.code, state))
    console.info(JSON.stringify({ event: 'panel.login.client_code', userId: user.id }))
    return { code: issued.code, expiresIn: issued.expiresIn }
  }))
  if (panelLink) app.post(`${auth}/client-login/token`, route(async (req, res) => {
    const { code, state } = bodyFields(req.body, ['code', 'state'])
    if (!mayPollDevice(addressBucket(clientKey(req)))) throw appError('RATE_LIMITED', 429)
    // Unknown, used, run out, made for another state, or its person switched off: one answer for all of them.
    const user = typeof code === 'string' && typeof state === 'string' && CLIENT_STATE.test(state) ? await store.redeemClientLogin(code, state) : null
    if (!user || user.disabled) { res.status(410); return errorBody(req, appError('CLIENT_LOGIN_EXPIRED', 410)) }
    console.info(JSON.stringify({ event: 'panel.login.ticket', userId: user.id, via: 'client-loopback' }))
    req.confirmPanelTicket = () => store.consumedDevice(user.id, code, state)
    return { url: await panelLink(req, user.id), expiresIn: 120 }
  }))
  // Who is signed in in this browser, with their tokens and projects (the management page asks this first).
  app.post(`${auth}/session`, route(async req => {
    bodyFields(req.body || {}, [])
    const user = await signedIn(req)
    return { user: { id: user.id, name: user.name, enterprise: user.enterprise, isAdmin: user.isAdmin }, tokens: await store.listTokens(user.id), projects: await accessible(user, localeOf(req)) }
  }))
  if (panelLink) app.post(`${auth}/panel-ticket`, route(async req => {
    bodyFields(req.body || {}, [])
    const user = await signedIn(req, 'home')
    // Signing in on the web is enough to use Dazi: the personal space is made here too, not only by the Skill's login.
    // It is the same lookup as everywhere (found by ownership, made once); the panel opens even if this fails.
    await personalSpace(user, localeOf(req))?.catch(() => null)
    console.info(JSON.stringify({ event: 'panel.login.ticket', userId: user.id }))
    req.confirmPanelTicket = browserStillSignedIn(req, user.id)
    return { url: await panelLink(req, user.id), expiresIn: 120 }
  }))
  app.post(`${auth}/tokens`, route(async (req, res) => {
    const { label } = bodyFields(req.body || {}, ['label'])
    const user = await signedIn(req)
    res.status(201)
    const issued = await store.createToken(user.id, String(label ?? '').trim() ? label : t(localeOf(req), 'auth.token.label'))
    await confirmIssued(browserStillSignedIn(req, user.id), () => store.discardToken(user.id, issued.id))
    tokenIssued(req, user)
    return issued
  }))
  app.delete(`${auth}/tokens/:id`, route(async req => {
    // Either the browser session or a personal token of the same user may revoke.
    const user = hasBearer(req) ? (await personal(req)).user : await signedIn(req)
    return store.revokeToken(user.id, req.params.id)
  }))
  // A name that is just the account number means the login gave none; the person is asked to set it.
  const needsName = user => !user.name || user.name === user.id || /^\d{6,}$/.test(user.name)
  // Everyone who has signed in and set a name gets a private space (only they and admins can open it),
  // so a newcomer with no department or project can still keep notes, like an onboarding assistant.
  // It is found by ownership, not by name, so renaming the person later does not create a second one.
  // The space is called after its owner and follows a change of name. Its content is stored under the space's id
  // (one created earlier keeps its old directory until personal-space-storage has moved it), so renaming moves nothing.
  // It is named in its owner's language when it is made (or renamed after the person was): `locale`, the language of
  // the request that makes it, or the person's own. A name of theirs in either language stays as it is.
  const creating = new Map()
  const spaceNumber = user => String(user.id).slice(-4)
  const spaceNames = (user, locale) => [personalSpaceName(locale, user.name), personalSpaceName(locale, user.name, spaceNumber(user))]
  const spaceDescription = (user, locale) => t(locale, 'projects.personalSpace.description', { name: user.name })
  // Someone else may hold the name, or still keep their content under it from before their own rename.
  const taken = (names, name, ownId) => [...names.values()].some(p => p.id !== ownId && (sameName(p.name, name) || (p.storageName && sameName(p.storageName, name))))
  // Also brings a space whose owner was renamed earlier in line, the next time that person shows up.
  const followName = async (user, space, names, locale = localeForUser(user)) => {
    if (!renameProject || isPersonalSpaceName(space.name, user.name, spaceNumber(user))) return space
    const [base, numbered] = spaceNames(user, locale)
    try {
      const name = taken(names, base, space.id) ? numbered : base
      const renamed = await renameProject(space.id, { name, description: spaceDescription(user, locale) })
        .catch(error => error.statusCode === 409 && name !== numbered ? renameProject(space.id, { name: numbered, description: spaceDescription(user, locale) }) : Promise.reject(error))
      audit('vault.personal_space.renamed', user, { projectId: space.id, from: space.name, name: renamed.name })
      return renamed
    } catch (error) {
      // The old name still works; signing in and reading must not depend on the rename.
      console.error(JSON.stringify({ event: 'vault.personal_space.rename_failed', userId: user.id, projectId: space.id, error: error.message }))
      return space
    }
  }
  // The space a person already has, without creating one.
  const ownedSpace = async user => {
    const names = await projectNames()
    const space = (await store.projectsOf(user.id)).filter(m => m.role === 'owner').map(m => names.get(m.projectId)).find(p => p?.client === PERSONAL_CLIENT)
    return space ? { space, names } : null
  }
  const displayName = name => {
    const value = typeof name === 'string' ? name.normalize('NFC').trim() : ''
    if (!value || [...value].length > 32 || /^\d+$/.test(value)) throw appError('NAME_INVALID')
    if (isReservedName(value)) throw appError('NAME_RESERVED')
    return notReserved(value)
  }
  // Made under a lock the store holds for this person: across instances on one database (each serves sign-ins) only
  // one of two first sign-ins makes the space, the other finds it. A store without the
  // lock (an older test double) keeps the in-process check only.
  const lockedForSpace = (userId, work) => store.withPersonalSpaceLock ? store.withPersonalSpaceLock(userId, work) : work(true)
  // A clean-up step after a failed write, which must not stop half way: asked again shortly while the database gives
  // no answer, and done once there is nothing left to remove (a try that went through with only its answer lost
  // leaves the next one a 404). A real answer (changed meanwhile, not allowed) is not asked again. Gives back why it
  // did not go through, or null once done.
  const settle = async step => {
    let failure = null
    for (const wait of [0, 100, 400]) {
      if (wait) await new Promise(resolve => setTimeout(resolve, wait))
      try { await step(); return null } catch (error) {
        if (error?.statusCode === 404) return null
        failure = error
        if (error?.statusCode >= 400 && error.statusCode < 500) break
      }
    }
    return failure
  }
  const personalSpace = (user, locale = localeForUser(user)) => {
    if (!createProject || needsName(user)) return null
    if (!creating.has(user.id)) creating.set(user.id, (async () => {
      // The usual case, someone who has one: read only, no lock, nothing written (bar following a changed name).
      const known = await ownedSpace(user)
      if (known) return followName(user, known.space, known.names, locale)
      return lockedForSpace(user.id, async locked => {
        const again = await ownedSpace(user)
        if (again) return followName(user, again.space, again.names, locale)
        // Not had the lock in time: another instance is making it. Nothing is made here; the next call finds it.
        if (!locked) return null
        const names = await projectNames()
        const [base, numbered] = spaceNames(user, locale)
        const name = taken(names, base) ? numbered : base
        // Stored under its id, never under the name, so a later rename has nothing to move.
        const project = await createProject({ name, client: PERSONAL_CLIENT, industry: '', description: spaceDescription(user, locale), storageById: true })
        try {
          await store.setMember(project.id, user.id, 'owner', 'system:personal-space')
        } catch (error) {
          if (removeProject) {
            // Without its owner the space is nobody's: no one can open it, and it keeps the name, so the next sign-in
            // would make a second one beside it under the numbered name. Taken back, that sign-in starts from nothing.
            const kept = await settle(() => removeProject(project.id, project.revision))
            if (kept) console.error(JSON.stringify({ event: 'vault.personal_space.orphaned', userId: user.id, projectId: project.id, error: kept.message }))
            else {
              // The owner row may have been written after all, with only the answer lost: once the space is gone, so is
              // it. While the space stays, so does the row: the space is then still this person's, found next time.
              const left = await settle(() => store.removeMember(project.id, user.id))
              if (left) console.error(JSON.stringify({ event: 'vault.personal_space.member_left', userId: user.id, projectId: project.id, error: left.message }))
            }
          }
          throw error
        }
        audit('vault.personal_space.created', user, { projectId: project.id, name })
        return project
      })
    })().finally(() => creating.delete(user.id)))
    return creating.get(user.id)
  }
  app.get(`${auth}/me`, route(async req => {
    const { user, tokenId } = await personal(req)
    const words = personLocale(req, user)
    const space = await personalSpace(user, words)?.catch(() => null)
    // `locale`: the person's own language setting (auto, zh-CN or en); the command line follows it when DAZI_LANG is not set.
    return { user: { id: user.id, name: user.name, enterprise: user.enterprise, isAdmin: user.isAdmin, needsName: needsName(user) }, tokenId, projects: await accessible(user, words), ...(space ? { personalSpace: space.id } : {}), locale: userSetting(user) }
  }))
  app.patch(`${auth}/me`, route(async req => {
    const { user } = await personal(req)
    const { name, title, intro } = bodyFields(req.body, ['name', 'title', 'intro'])
    const value = displayName(String(name ?? '')), post = String(title ?? '').trim(), about = String(intro ?? '').trim()
    if (post.length > 64 || about.length > 2000) throw appError('PROFILE_TOO_LONG')
    const updated = await store.updateUser(user.id, { name: value })
    audit('vault.user.renamed', updated, { userId: user.id })
    // The personal space is named after the person, so it is renamed (or, for a first name, created) right away.
    // A lookup already running still carries the old name; let it finish first.
    await creating.get(user.id)?.catch(() => null)
    const words = personLocale(req, updated)
    const space = await personalSpace(updated, words)?.catch(() => null)
    // Name, post and projects together make the person's 花名册 entry in the company knowledge base, in their language.
    const roster = post || about ? await writeRoster?.(updated, { title: post, intro: about, locale: words }) ?? null : null
    return { user: { id: updated.id, name: updated.name, needsName: false }, ...(space ? { personalSpace: { id: space.id, name: personalSpaceLabel(space, words, updated.name) } } : {}), ...(roster ? { roster } : {}) }
  }))
  // Systems find the project to push into, or create it, on their own: list/search, then create when nothing matches.
  const systemClient = async req => {
    const client = await store.findSystemClient(bearer(req.headers.authorization))
    if (!client) throw appError('SYSTEM_KEY_INVALID', 401)
    return client
  }
  const systemView = (client, p) => ({ id: p.id, name: p.name, client: p.client || '', industry: p.industry || '', writable: canWrite(client, p.id) })
  const sameName = (a, b) => String(a).normalize('NFC').trim().toLowerCase() === String(b).normalize('NFC').trim().toLowerCase()
  app.get(`${auth}/system/projects`, route(async req => {
    const client = await systemClient(req)
    const q = String(req.query.q ?? '').normalize('NFC').trim().toLowerCase()
    const matches = p => !q || [p.name, p.client, p.industry].some(v => String(v || '').normalize('NFC').toLowerCase().includes(q))
    // ?plugin=<id>&key=<its own project id>: the Dazi project(s) a system already bound under its own id, e.g. a a spaceId.
    const pluginId = req.query.plugin, key = req.query.key
    if ((pluginId === undefined) !== (key === undefined)) throw appError('SYSTEM_QUERY_PLUGIN_KEY')
    let bound = null
    if (pluginId !== undefined) {
      const plugin = projectPlugins?.catalog().find(p => p.id === String(pluginId))
      if (!plugin) throw appError('PROJECT_PLUGIN_NOT_FOUND', 404)
      if (!(plugin.systems ?? []).includes(client.name)) throw appError('SYSTEM_KEY_PLUGIN_FORBIDDEN', 403, { plugin: plugin.name })
      if (!plugin.projectKey) throw appError('SYSTEM_PLUGIN_NO_PROJECT_KEY', 400, { plugin: plugin.name })
      if (typeof key !== 'string' || !key.trim()) throw appError('SYSTEM_QUERY_KEY_EMPTY')
      bound = new Set((await projectPlugins.findByKey(plugin.id, plugin.projectKey, key.trim())).map(b => b.projectId))
    }
    return { system: client.name, projects: [...(await projectNames()).values()].filter(p => canRead(client, p.id) && matches(p) && (!bound || bound.has(p.id))).map(p => systemView(client, p)) }
  }))
  /** The person a system names to run a project it creates: a Dazi user id, or a name only one active person has. */
  const ownerNamed = async (wanted, locale) => {
    const term = typeof wanted === 'string' ? wanted.normalize('NFC').trim() : ''
    if (!term) throw appError('PROJECT_OWNER_MISSING')
    const found = (await store.listUsers({ q: term })).filter(u => !u.disabled && (u.id === term || u.name === term))
    if (!found.length) throw appError('PROJECT_OWNER_NOT_FOUND', 404, { name: term })
    if (found.length > 1) throw appError('PROJECT_OWNER_AMBIGUOUS', 400, { name: term, ids: listIn(locale, found.map(u => u.id)) })
    return found[0]
  }
  if (createProject) app.post(`${auth}/system/projects`, route(async (req, res) => {
    const client = await systemClient(req)
    if (client.writeProjects !== '*') throw appError('SYSTEM_KEY_CANNOT_CREATE', 403)
    const { name, client: customer, industry, description, owner } = bodyFields(req.body, ['name', 'client', 'industry', 'description', 'owner'])
    if (typeof customer !== 'string' || !customer.trim()) throw appError('PROJECT_CLIENT_REQUIRED', 400, null, { key: 'projects.clientRequired.system' })
    // Asking twice for the same project must not create two.
    const existing = [...(await projectNames()).values()].find(p => sameName(p.name, name))
    if (existing) return { created: false, project: systemView(client, existing) }
    // Checked before anything is created, so a wrong name leaves no project without anyone to run it.
    const runner = owner === undefined || owner === null || owner === '' ? null : await ownerNamed(owner, localeOf(req))
    let project
    try {
      project = await createProject({ name, client: customer, industry: industry ?? '', description: description ?? t(localeOf(req), 'projects.createdBy', { name: client.name }) })
    } catch (error) {
      const raced = error.statusCode === 409 && [...(await projectNames()).values()].find(p => sameName(p.name, name))
      if (!raced) throw error
      return { created: false, project: systemView(client, raced) }
    }
    // The person named runs it: colleagues ask them to be let in, instead of an administrator.
    if (runner) await store.setMember(project.id, runner.id, 'owner', `system:${client.id}`)
    console.info(JSON.stringify({ event: 'vault.project.created', projectId: project.id, name: project.name, by: { kind: 'system', id: client.id, name: client.name }, ...(runner ? { owner: runner.id } : {}) }))
    res.status(201)
    return { created: true, project: systemView(client, project), ...(runner ? { owner: { id: runner.id, name: runner.name } } : {}) }
  }))
  // A system reads or connects its own plugin; the plugin manifest (`systems`) and project scope remain authoritative.
  if (projectPlugins) app.get(`${auth}/system/projects/:projectId/plugins/:pluginId`, route(async req => {
    const client = await systemClient(req)
    const plugin = projectPlugins.catalog(localeOf(req)).find(p => p.id === req.params.pluginId)
    if (!plugin) throw appError('PROJECT_PLUGIN_NOT_FOUND', 404)
    if (!(plugin.systems ?? []).includes(client.name)) throw appError('SYSTEM_KEY_PLUGIN_FORBIDDEN', 403, { plugin: plugin.name })
    const project = (await projectNames()).get(req.params.projectId)
    if (!project || !canRead(client, project.id)) throw appError('PROJECT_NOT_FOUND', 404, null, { key: 'projects.notFound.plain' })
    const binding = (await projectPlugins.list(project.id)).find(b => b.pluginId === plugin.id)
    if (!binding) return { pluginId: plugin.id, bound: false, enabled: false, available: plugin.available }
    return { pluginId: plugin.id, bound: true, enabled: binding.enabled === true || binding.enabled === 1, available: plugin.available,
      ...(plugin.reason ? { reason: plugin.reason } : {}), params: maskBindingParams(binding.params, plugin.projectParams) }
  }))
  if (projectPlugins) app.put(`${auth}/system/projects/:projectId/plugins/:pluginId`, route(async req => {
    const client = await systemClient(req)
    const plugin = projectPlugins.catalog().find(p => p.id === req.params.pluginId)
    if (!plugin) throw appError('PROJECT_PLUGIN_NOT_FOUND', 404)
    if (!(plugin.systems ?? []).includes(client.name)) throw appError('SYSTEM_KEY_PLUGIN_FORBIDDEN', 403, { plugin: plugin.name }, { key: 'admin.systemKey.pluginConfigure' })
    const project = (await projectNames()).get(req.params.projectId)
    if (!project || !canRead(client, project.id)) throw appError('PROJECT_NOT_FOUND', 404, null, { key: 'projects.notFound.plain' })
    if (!canWrite(client, project.id)) throw appError('SYSTEM_KEY_READ_ONLY', 403, null, { key: 'admin.systemKey.cannotWrite' })
    const { params, enabled } = bodyFields(req.body, ['params', 'enabled'])
    if (typeof enabled !== 'boolean') throw appError('SYSTEM_PLUGIN_ENABLED_INVALID')
    const previous = (await projectPlugins.list(project.id)).find(b => b.pluginId === plugin.id)
    let saved
    if (params !== undefined) saved = await projectPlugins.set(project.id, plugin.id, params, enabled)
    // Switching off (or back on) without parameters keeps what is stored; credentials stay sealed where they are.
    else if (previous) saved = await projectPlugins.set(project.id, plugin.id, keepPluginParams(previous.params, plugin.projectParams), enabled)
    else if (enabled) throw appError('SYSTEM_PLUGIN_PARAMS_REQUIRED')
    else return { pluginId: plugin.id, bound: false, enabled: false, available: plugin.available }
    console.info(JSON.stringify({ event: 'vault.plugin.bound', projectId: project.id, plugin: plugin.id, enabled, by: { kind: 'system', id: client.id, name: client.name } }))
    return { pluginId: plugin.id, bound: true, enabled: saved.enabled, available: plugin.available, ...(plugin.reason ? { reason: plugin.reason } : {}), params: saved.params }
  }))
  app.post(`${auth}/invites/describe`, route(async req => {
    const { token } = bodyFields(req.body, ['token'])
    const invite = await store.findInvite(String(token ?? ''))
    const project = invite && (await projectNames()).get(invite.projectId)
    if (!project) throw appError('INVITE_INVALID', 404)
    return { projectName: project.name, role: invite.role, expiresAt: invite.expiresAt }
  }))
  app.post(`${auth}/invites/accept`, route(async req => {
    const { token } = bodyFields(req.body, ['token'])
    const user = await signedIn(req, 'invite')
    const invite = await store.findInvite(String(token ?? ''))
    const project = invite && (await projectNames()).get(invite.projectId)
    if (!project) throw appError('INVITE_INVALID', 404)
    if (project.client === PERSONAL_CLIENT) throw appError('INVITE_PERSONAL_SPACE', 403)
    const result = await store.acceptInvite(String(token), user.id)
    console.info(JSON.stringify({ event: 'vault.invite.accepted', projectId: result.projectId, userId: user.id, role: result.role }))
    return { projectId: result.projectId, projectName: project.name, role: result.role }
  }))

  // The language a person reads Dazi in (docs/i18n.md): `auto` (follow the browser), `zh-CN` or `en`. Signed in
  // (the browser's session or a personal token), it is the account's; asked from a browser it is also kept in the
  // dazi_lang cookie, which is all there is for someone not signed in. `resolved` is the language that comes of it.
  const languageOwner = async (req, { change = false } = {}) => {
    if (hasBearer(req)) return { user: (await personal(req)).user, browser: false }
    // Not signed in, a change still has to come from a page of this site; signed in, the session checks that itself.
    if (change && sessions.crossSite(req)) throw appError('REQUEST_CROSS_SITE', 403)
    const user = await sessions.user(req)
    if (user?.disabled) throw appError('ACCOUNT_DISABLED', 403)
    if (user) adoptUserLocale(req, user)
    return { user, browser: true }
  }
  app.get(`${auth}/preferences`, route(async req => {
    const { user, browser } = await languageOwner(req)
    const cookie = browser ? cookieLocale(req) : null
    return languageAnswer(req, user ? userSetting(user) : cookie ?? 'auto', { cookie })
  }))
  app.put(`${auth}/preferences`, route(async (req, res) => {
    // Who it is first, so that a mistake is said in their own language.
    const { user, browser } = await languageOwner(req, { change: true })
    const { locale } = bodyFields(req.body, ['locale'])
    if (!LOCALE_SETTINGS.includes(locale)) throw appError('LOCALE_INVALID')
    if (user) await store.setLocale(user.id, locale === 'auto' ? null : locale)
    if (browser) sendLangCookie(req, res, locale)
    return languageAnswer(req, locale, { cookie: browser && locale !== 'auto' ? locale : null })
  }))

  // Project owners (and heads of a department the project is granted to) manage members, from a signed-in page
  // or the Skill (personal token); admins count as owners of every project.
  const caller = async req => hasBearer(req) ? (await personal(req)).user : signedIn(req)
  // Department heads look after their department and every group below it without being admins.
  const headed = async user => {
    const [tree, memberships] = await Promise.all([policy.tree(), org.membershipsOf(user.id)])
    return { tree, ids: new Set(memberships.filter(m => m.role === 'head' && tree.byId.has(m.departmentId)).flatMap(m => tree.descendants(m.departmentId))) }
  }
  // A project granted to a department the caller heads may have its members managed by that head; content access still follows roles.
  const headsGrantedDepartment = async (user, projectId) => {
    const { ids } = await headed(user)
    return ids.size > 0 && (await org.listGrants({ resourceType: 'project', resourceId: projectId })).some(g => g.subjectType === 'department' && ids.has(g.subjectId))
  }
  const ownedProject = async (req, user) => {
    const project = (await projectNames()).get(req.params.id)
    if (!project) throw appError('PROJECT_NOT_FOUND', 404)
    if (project.client === PERSONAL_CLIENT) throw appError('PROJECT_PERSONAL_SPACE', 403)
    if (!user.isAdmin && (await policy.roleOf(user, project.id))?.role !== 'owner' && !await headsGrantedDepartment(user, project.id)) throw appError('PROJECT_OWNER_ONLY', 403)
    return project
  }
  const inviteView = async invite => {
    const match = /^user:(.+)$/.exec(String(invite.createdBy ?? ''))
    const creator = match ? await store.getUser(match[1]) : null
    const { createdBy, ...rest } = invite
    const name = String(creator?.name ?? '').trim()
    return name && name !== String(creator.id) ? { ...rest, createdBy: name } : rest
  }
  const projectInvites = async projectId => Promise.all((await store.listInvites(projectId)).map(inviteView))
  const audit = (event, user, detail) => console.info(JSON.stringify({ event, by: { id: user.id, name: user.name }, ...detail }))
  // A project always keeps at least one owner, so nobody can lock everyone out of it.
  const keepsAnOwner = async (projectId, userId, nextRole) => {
    if (await store.roleOf(projectId, userId) !== 'owner' || nextRole === 'owner') return
    if ((await store.listMembers(projectId)).filter(m => m.role === 'owner').length <= 1) throw appError('PROJECT_LAST_OWNER', 409)
  }
  const inviteUrl = (req, token) => `${publicBase(req)}/auth/login?invite=${encodeURIComponent(token)}`
  app.get(`${auth}/projects/:id/members`, route(async req => {
    const user = await caller(req), project = await ownedProject(req, user)
    return { project: { id: project.id, name: project.name, client: project.client || '' }, members: await store.listMembers(project.id), invites: await projectInvites(project.id) }
  }))
  app.put(`${auth}/projects/:id/members/:userId`, route(async req => {
    const user = await caller(req), project = await ownedProject(req, user)
    const { role } = bodyFields(req.body, ['role'])
    if (!ROLES.includes(role)) throw appError('PROJECT_ROLE_INVALID', 400, null, { key: 'projects.role.explained' })
    await keepsAnOwner(project.id, req.params.userId, role)
    const member = await store.setMember(project.id, req.params.userId, role, `user:${user.id}`)
    audit('vault.member.set', user, { projectId: project.id, userId: req.params.userId, role })
    return { member }
  }))
  app.delete(`${auth}/projects/:id/members/:userId`, route(async req => {
    const user = await caller(req), project = await ownedProject(req, user)
    await keepsAnOwner(project.id, req.params.userId, null)
    const result = await store.removeMember(project.id, req.params.userId)
    audit('vault.member.removed', user, { projectId: project.id, userId: req.params.userId })
    return result
  }))
  app.post(`${auth}/projects/:id/invites`, route(async (req, res) => {
    const user = await caller(req), project = await ownedProject(req, user)
    const { role, expiresInDays, maxUses } = bodyFields(req.body || {}, ['role', 'expiresInDays', 'maxUses'])
    const invite = await store.createInvite(project.id, { role, expiresInDays, maxUses: maxUses ?? null, createdBy: `user:${user.id}` })
    audit('vault.invite.created', user, { projectId: project.id, inviteId: invite.id, role: invite.role })
    res.status(201)
    return { ...invite, projectName: project.name, url: inviteUrl(req, invite.token) }
  }))
  app.delete(`${auth}/projects/:id/invites/:inviteId`, route(async req => {
    const user = await caller(req), project = await ownedProject(req, user)
    return store.revokeInvite(project.id, req.params.inviteId)
  }))
  // Department self-service for heads (and admins): people, sub-groups and project grants of their own department tree.
  // Top-level departments, deleting departments and data integration stay in the admin console.
  const DEPT_ROLES = ['head', 'member']
  const headedDepartment = async (req, user, id = req.params.id) => {
    const { tree, ids } = await headed(user)
    if (!tree.byId.has(id)) throw appError('DEPARTMENT_NOT_FOUND', 404)
    if (!user.isAdmin && !ids.has(id)) throw appError('DEPARTMENT_HEAD_ONLY', 403)
    return { department: tree.byId.get(id), tree }
  }
  app.get(`${auth}/departments`, route(async req => {
    const user = await caller(req)
    const { tree, ids } = await headed(user)
    const visible = user.isAdmin ? [...tree.byId.keys()] : [...ids]
    const [list, all] = await Promise.all([projects(), org.allDepartmentMembers()])
    const people = new Map()
    for (const m of all) if (!people.has(m.userId)) people.set(m.userId, (await store.getUser(m.userId))?.name ?? m.userId)
    const departments = await Promise.all(visible.map(async id => {
      const d = tree.byId.get(id), grants = await org.listGrants({ subjectType: 'department', subjectId: id })
      return { id, name: d.name, path: tree.path(id), parentId: d.parentId,
        members: all.filter(m => m.departmentId === id).map(m => ({ userId: m.userId, name: people.get(m.userId), role: m.role })),
        groups: [...tree.byId.values()].filter(x => x.parentId === id).map(x => ({ id: x.id, name: x.name })),
        space: list.find(p => p.departmentId === id)?.name ?? null,
        projects: grants.filter(g => g.resourceType === 'project').map(g => ({ id: g.resourceId, name: list.find(p => p.id === g.resourceId)?.name ?? t(localeOf(req), 'projects.deleted'), role: g.role })) }
    }))
    return { departments }
  }))
  if (createProject) app.post(`${auth}/departments`, route(async (req, res) => {
    const user = await caller(req)
    const { name, parentId } = bodyFields(req.body, ['name', 'parentId'])
    if (!parentId && !user.isAdmin) throw appError('DEPARTMENT_TOP_LEVEL', 403)
    if (parentId) await headedDepartment(req, user, String(parentId))
    const department = await org.createDepartment({ name, parentId })
    const space = await createProject({ name: department.name, client: '', industry: '', description: t(localeOf(req), 'org.departmentSpace.description', { name: department.name }), departmentId: department.id })
    audit('vault.department.created', user, { departmentId: department.id, parentId: department.parentId, spaceProjectId: space.id })
    res.status(201)
    return { department: { id: department.id, name: department.name, parentId: department.parentId }, space: { id: space.id, name: space.name } }
  }))
  app.put(`${auth}/departments/:id/members/:userId`, route(async req => {
    const user = await caller(req), { department } = await headedDepartment(req, user)
    const { role } = bodyFields(req.body, ['role'])
    if (!DEPT_ROLES.includes(role)) throw appError('DEPARTMENT_ROLE_INVALID')
    if (!await store.getUser(req.params.userId)) throw appError('DEPARTMENT_USER_NOT_SIGNED_IN', 404)
    if (role === 'member') await keepsAHead(department.id, req.params.userId)
    const member = await org.setDepartmentMember(department.id, req.params.userId, role)
    audit('vault.department.member.set', user, { departmentId: department.id, userId: req.params.userId, role })
    return { member }
  }))
  app.delete(`${auth}/departments/:id/members/:userId`, route(async req => {
    const user = await caller(req), { department } = await headedDepartment(req, user)
    await keepsAHead(department.id, req.params.userId)
    const result = await org.removeDepartmentMember(department.id, req.params.userId)
    audit('vault.department.member.removed', user, { departmentId: department.id, userId: req.params.userId })
    return result
  }))
  app.post(`${auth}/departments/:id/grants`, route(async (req, res) => {
    const user = await caller(req), { department } = await headedDepartment(req, user)
    const { projectId, role } = bodyFields(req.body, ['projectId', 'role'])
    if (!ROLES.includes(role)) throw appError('PROJECT_ROLE_INVALID', 400, null, { key: 'projects.role.explained' })
    const project = (await projectNames()).get(String(projectId))
    if (!project) throw appError('PROJECT_NOT_FOUND', 404)
    if (project.client === PERSONAL_CLIENT) throw appError('PROJECT_PERSONAL_SPACE', 403, null, { key: 'projects.personal.noDepartmentGrant' })
    if (!user.isAdmin && (await policy.roleOf(user, project.id))?.role !== 'owner') throw appError('DEPARTMENT_GRANT_OWNER_ONLY', 403)
    const grant = await org.setGrant({ subjectType: 'department', subjectId: department.id, resourceType: 'project', resourceId: project.id, role, createdBy: `user:${user.id}` })
    audit('vault.department.grant', user, { departmentId: department.id, projectId: project.id, role })
    res.status(201)
    return { grant: { departmentId: department.id, department: department.name, projectId: project.id, project: project.name, role: grant.role } }
  }))
  // A department always keeps at least one head, so it never ends up unmanaged.
  const keepsAHead = async (departmentId, userId) => {
    const current = await org.listDepartmentMembers(departmentId)
    if (current.find(m => m.userId === userId)?.role !== 'head') return
    if (current.filter(m => m.role === 'head').length <= 1) throw appError('DEPARTMENT_LAST_HEAD', 409)
  }

  // People who have signed in at least once; anyone else joins through an invitation link.
  // Owning only a personal space still counts here: the Skill resolves names through this route when anyone starts a
  // group or invites a seat, and everyone who has installed it owns one. Adding members is refused separately.
  app.get(`${auth}/users`, route(async req => {
    const user = await caller(req)
    if (!user.isAdmin && !(await accessible(user)).some(p => p.role === 'owner') && !(await headed(user)).ids.size) throw appError('PROJECT_USERS_FORBIDDEN', 403)
    const q = String(req.query.q ?? '').trim()
    if (!q) throw appError('PROJECT_USER_QUERY_MISSING')
    return { users: (await store.listUsers({ q })).filter(u => !u.disabled).slice(0, 20).map(u => ({ id: u.id, name: u.name, enterprise: u.enterprise })) }
  }))
  // Owners and department heads decide shares (晋升) of their projects and departments; admins decide everything.
  app.get(`${auth}/promotions`, route(async req => {
    const user = await caller(req)
    const status = ['pending', 'approved', 'rejected', 'revoked'].includes(req.query.status) ? req.query.status : 'pending'
    return { promotions: await promotions.decidable(user, status, localeOf(req)) }
  }))
  for (const [action, status] of [['approve', 'approved'], ['reject', 'rejected'], ['revoke', 'revoked']]) {
    app.post(`${auth}/promotions/:id/${action}`, route(async req => {
      const user = await caller(req)
      const { note } = bodyFields(req.body || {}, ['note'])
      const promotion = await promotions.decide(user, req.params.id, status, note ?? '', localeOf(req))
      audit(`vault.promotion.${status}`, user, { promotionId: promotion.id, projectId: promotion.projectId, target: promotion.target, departmentId: promotion.departmentId })
      return { promotion }
    }))
  }
  // The same project creation operation is used by the signed-in pages and the panel session.
  // Keeping validation here prevents the two entry points from drifting apart. `locale`: whoever starts it, for the
  // description a project gets when none is given.
  const createUserProject = async (user, rawBody, locale = localeForUser(user)) => {
    // Any signed-in person can start a project and owns it; only admins create on someone else's behalf.
    // Departments stay with admins, and data sources and plugins are configured by the platform team.
    const { name, client: customer, industry, description, ownerId } = bodyFields(rawBody, ['name', 'client', 'industry', 'description', 'ownerId'])
    if (typeof customer !== 'string' || !customer.trim()) throw appError('PROJECT_CLIENT_REQUIRED')
    if (customer.trim() === PERSONAL_CLIENT) throw appError('PROJECT_PERSONAL_CLIENT')
    if (ownerId !== undefined && !user.isAdmin) throw appError('PROJECT_CREATE_FOR_OTHERS', 403)
    if (ownerId !== undefined && !await store.getUser(String(ownerId))) throw appError('PROJECT_OWNER_NOT_SIGNED_IN', 404)
    const existing = typeof name === 'string' && [...(await projectNames()).values()].find(p => sameName(p.name, name))
    if (existing) throw appError('PROJECT_EXISTS', 409, { name: existing.name })
    const project = await createProject({ name, client: customer, industry: industry ?? '', description: description ?? t(locale, 'projects.createdBy', { name: user.name }) })
    const owner = ownerId !== undefined ? String(ownerId) : user.isAdmin ? null : user.id
    if (owner) await store.setMember(project.id, owner, 'owner', `user:${user.id}`)
    audit('vault.project.created', user, { projectId: project.id, name: project.name, ownerId: owner })
    return { project: { id: project.id, name: project.name, client: project.client || '', industry: project.industry || '' } }
  }
  if (createProject) app.post(`${auth}/projects`, route(async (req, res) => {
    const result = await createUserProject(await caller(req), req.body, localeOf(req))
    res.status(201)
    return result
  }))

  // Management (behind the platform management guard): members, invitations, users and system keys.
  const admin = route
  const projectOf = async id => {
    const project = (await projectNames()).get(id)
    if (!project) throw appError('PROJECT_NOT_FOUND', 404)
    return project
  }
  const managedProjectOf = async id => {
    const project = await projectOf(id)
    if (project.client === PERSONAL_CLIENT) throw appError('PROJECT_PERSONAL_SPACE', 403)
    return project
  }
  app.get('/api/kb-projects/:id/members', admin(async req => { await managedProjectOf(req.params.id); return { members: await store.listMembers(req.params.id), invites: await projectInvites(req.params.id) } }))
  app.put('/api/kb-projects/:id/members/:userId', admin(async req => {
    await managedProjectOf(req.params.id)
    const { role } = bodyFields(req.body, ['role'])
    if (!ROLES.includes(role)) throw appError('PROJECT_ROLE_INVALID')
    return { member: await store.setMember(req.params.id, req.params.userId, role, 'admin') }
  }))
  app.delete('/api/kb-projects/:id/members/:userId', admin(async req => { await managedProjectOf(req.params.id); return store.removeMember(req.params.id, req.params.userId) }))
  app.post('/api/kb-projects/:id/invites', admin(async (req, res) => {
    await managedProjectOf(req.params.id)
    const { role, expiresInDays, maxUses } = bodyFields(req.body || {}, ['role', 'expiresInDays', 'maxUses'])
    const invite = await store.createInvite(req.params.id, { role, expiresInDays, maxUses: maxUses ?? null, createdBy: 'admin' })
    res.status(201)
    return { ...invite, url: `${publicBase(req)}/auth/login?invite=${encodeURIComponent(invite.token)}` }
  }))
  app.delete('/api/kb-projects/:id/invites/:inviteId', admin(async req => { await managedProjectOf(req.params.id); return store.revokeInvite(req.params.id, req.params.inviteId) }))
  // The permission model: departments (a tree; people belong as head or member), grants of a role on a project or
  // client to a person or a department, and the effective access that results (org-store.mjs, access-policy.mjs).
  // `locale`: the language of the sources' labels, the administrator's who looks.
  const managedReach = async (user, locale) => (await policy.accessible(user, locale ? { locale } : {})).filter(r => r.project.client !== PERSONAL_CLIENT)
  const userView = async user => {
    const [memberships, departments, reach, credential] = await Promise.all([org.membershipsOf(user.id), org.listDepartments(), managedReach(user), accounts.credentialOf(user.id)])
    const names = new Map(departments.map(d => [d.id, d.name]))
    // How the person signs in: login name, e-mail, whether a password is set or must be changed (never the hash).
    return { ...user, account: publicCredential(credential),
      departments: memberships.filter(m => names.has(m.departmentId)).map(m => ({ id: m.departmentId, name: names.get(m.departmentId), role: m.role })),
      projects: reach.map(r => ({ id: r.project.id, name: r.project.name, role: r.role, direct: r.sources.some(s => s.type === 'direct') }))
        .sort((a, b) => ROLES.indexOf(a.role) - ROLES.indexOf(b.role)) }
  }
  const userOf = async id => { const user = await store.getUser(id); if (!user) throw appError('USER_NOT_FOUND', 404); return user }
  const departmentOf = async id => { const d = await org.getDepartment(id); if (!d) throw appError('DEPARTMENT_NOT_FOUND', 404); return d }
  app.get('/api/identity/users', admin(async req => {
    const q = String(req.query.q ?? '').trim().toLowerCase()
    let users
    if (typeof req.query.departmentId === 'string' && req.query.departmentId) {
      await departmentOf(req.query.departmentId)
      const within = new Set((await policy.tree()).descendants(req.query.departmentId))
      const ids = [...new Set((await org.allDepartmentMembers()).filter(m => within.has(m.departmentId)).map(m => m.userId))]
      users = (await Promise.all(ids.map(id => store.getUser(id)))).filter(Boolean)
        .filter(u => !q || [u.name, u.id, u.enterprise].some(v => String(v ?? '').toLowerCase().includes(q)))
    } else {
      users = await store.listUsers({ q: req.query.q })
      if (req.query.noDepartment === '1') {
        const placed = new Set((await org.allDepartmentMembers()).map(m => m.userId))
        users = users.filter(u => !placed.has(u.id))
      }
    }
    return { users: await Promise.all(users.slice(0, 200).map(userView)) }
  }))
  app.patch('/api/identity/users/:id', admin(async req => {
    const { name, ...flags } = bodyFields(req.body, ['isAdmin', 'disabled', 'name'])
    // Switched off: every browser signed in as this person is signed out now (tokens are refused on each use).
    const signOut = async user => { if (flags.disabled === true) await sessions.endAll(user.id); return user }
    if (name === undefined) return { user: await userView(await signOut(await store.updateUser(req.params.id, flags))) }
    // An administrator names someone: like the person's own rename it sticks across logins, and the personal space follows.
    const before = await userOf(req.params.id)
    const updated = await signOut(await store.updateUser(before.id, { ...flags, name: displayName(name) }))
    console.info(JSON.stringify({ event: 'vault.user.renamed', userId: updated.id, by: 'admin' }))
    // Renamed in the person's own language: the request is the administrator's.
    if (updated.name !== before.name) await ownedSpace(updated).then(found => found && followName(updated, found.space, found.names, localeForUser(updated))).catch(() => null)
    return { user: await userView(updated) }
  }))
  app.put('/api/identity/users/:id/departments', admin(async req => {
    const user = await userOf(req.params.id)
    const { departmentIds } = bodyFields(req.body, ['departmentIds'])
    if (!Array.isArray(departmentIds) || departmentIds.length > 50 || departmentIds.some(id => typeof id !== 'string' || !id)) throw appError('DEPARTMENT_IDS_INVALID')
    await org.setUserDepartments(user.id, departmentIds)
    return { user: await userView(user) }
  }))
  app.get('/api/identity/users/:id/access', admin(async req => {
    const reach = await managedReach(await userOf(req.params.id), localeOf(req))
    return { access: reach.map(r => ({ project: { id: r.project.id, name: r.project.name, client: r.project.client || '', departmentId: r.project.departmentId || null }, role: r.role, sources: r.sources })) }
  }))
  // How much work memory one person has (counts, hits, last change), so an administrator can follow adoption. What the
  // rules say is that person's alone and is not returned. Looks the personal space up without creating one.
  app.get('/api/identity/users/:id/memories', admin(async req => {
    const user = await userOf(req.params.id)
    if (!memories) throw appError('ADMIN_MEMORY_UNAVAILABLE', 503)
    const names = await projectNames()
    const space = (await store.projectsOf(user.id)).filter(m => m.role === 'owner').map(m => names.get(m.projectId)).find(p => p?.client === PERSONAL_CLIENT)
    const summary = space ? await memories(space.id) : { counts: {}, hits: 0, latest: null }
    // The page's session says who is looking, the same user id the Skill signs in as: one's own rules are shown in
    // full, anyone else's stay counts.
    let viewer = null
    try { viewer = (await sessions.user(req))?.id ?? null } catch { /* not signed in that way: counts only */ }
    const own = Boolean(space && memoryList && viewer && viewer === user.id)
    return { hasSpace: Boolean(space), summary, own, ...(own ? { memories: await memoryList(space.id), editable: Boolean(memoryAct) } : {}) }
  }))
  // A person corrects or forgets one of their own rules from that page. Whose rule it is is decided here, by the
  // session the request carries: an administrator looking at someone else's row is refused like anyone else.
  // A rule already written into a project (published) has a copy there that only the person's own agent can reach,
  // so it is changed from the agent, never half-way from here.
  app.post('/api/identity/users/:id/memories/:memoryId', admin(async req => {
    const user = await userOf(req.params.id)
    const { action, title, body } = bodyFields(req.body, ['action', 'title', 'body'])
    let viewer = null
    try { viewer = (await sessions.user(req))?.id ?? null } catch { /* refused below */ }
    if (!viewer || viewer !== user.id) throw appError('ADMIN_MEMORY_NOT_OWN', 403)
    if (!memoryAct || !memoryList) throw appError('ADMIN_MEMORY_UNAVAILABLE', 503)
    if (!['update', 'forget'].includes(action)) throw appError('ADMIN_MEMORY_ACTION_INVALID')
    const found = await ownedSpace(user)
    const memory = found && (await memoryList(found.space.id)).find(m => m.id === req.params.memoryId)
    if (!memory) throw appError('ADMIN_MEMORY_NOT_FOUND', 404)
    if (!['active', 'pending'].includes(memory.status)) throw appError(memory.status === 'published' ? 'ADMIN_MEMORY_PUBLISHED' : 'ADMIN_MEMORY_FORGOTTEN', 409)
    if (action === 'update' && (typeof title !== 'string' || typeof body !== 'string')) throw appError('ADMIN_MEMORY_INCOMPLETE')
    const result = await memoryAct(found.space, user, memory.id, action === 'update' ? { action, title, body } : { action })
    console.info(JSON.stringify({ event: 'vault.memory.self_service', userId: user.id, memoryId: memory.id, action }))
    // Read back what was stored (the service trims and caps the text) rather than echoing the request.
    const saved = (await memoryList(found.space.id)).find(m => m.id === memory.id) ?? { ...memory, status: result.status }
    return { memory: saved, summary: await memories?.(found.space.id) ?? null }
  }))

  app.get('/api/identity/departments', admin(async () => {
    const [departments, members, list] = await Promise.all([org.listDepartments(), org.allDepartmentMembers(), projects()])
    const heads = new Map()
    for (const m of members.filter(m => m.role === 'head')) heads.set(m.departmentId, [...(heads.get(m.departmentId) ?? []), m.userId])
    const people = new Map((await Promise.all([...new Set(members.filter(m => m.role === 'head').map(m => m.userId))].map(id => store.getUser(id)))).filter(Boolean).map(u => [u.id, u.name]))
    return { departments: departments.map(d => ({ id: d.id, name: d.name, parentId: d.parentId,
      memberCount: members.filter(m => m.departmentId === d.id).length,
      heads: (heads.get(d.id) ?? []).map(id => ({ id, name: people.get(id) ?? id })),
      spaceProjectId: list.find(p => p.departmentId === d.id)?.id ?? null })) }
  }))
  app.post('/api/identity/departments', admin(async (req, res) => {
    const { name, parentId } = bodyFields(req.body, ['name', 'parentId'])
    res.status(201)
    return { department: await org.createDepartment({ name, parentId }) }
  }))
  app.patch('/api/identity/departments/:id', admin(async req => ({ department: await org.updateDepartment(req.params.id, bodyFields(req.body, ['name', 'parentId'])) })))
  app.delete('/api/identity/departments/:id', admin(async req => {
    const department = await departmentOf(req.params.id)
    if ((await projects()).some(p => p.departmentId === department.id)) throw appError('DEPARTMENT_HAS_SPACE', 409)
    return org.deleteDepartment(department.id)
  }))
  app.get('/api/identity/departments/:id/members', admin(async req => {
    await departmentOf(req.params.id)
    const members = await org.listDepartmentMembers(req.params.id)
    return { members: await Promise.all(members.map(async m => { const u = await store.getUser(m.userId); return { userId: m.userId, role: m.role, user: { id: m.userId, name: u?.name ?? m.userId, enterprise: u?.enterprise ?? null } } })) }
  }))
  app.put('/api/identity/departments/:id/members/:userId', admin(async req => {
    await userOf(req.params.userId)
    const { role } = bodyFields(req.body, ['role'])
    return { member: await org.setDepartmentMember(req.params.id, req.params.userId, role) }
  }))
  app.delete('/api/identity/departments/:id/members/:userId', admin(async req => org.removeDepartmentMember(req.params.id, req.params.userId)))
  // A department space is a project tied to the department (content under 部门空间/<部门>); an existing project of that name becomes it.
  app.post('/api/identity/departments/:id/space', admin(async (req, res) => {
    bodyFields(req.body || {}, [])
    const department = await departmentOf(req.params.id), list = await projects()
    const existing = list.find(p => p.departmentId === department.id)
    if (existing) return { project: { id: existing.id, name: existing.name } }
    const sameName = list.find(p => p.name === department.name && !p.departmentId)
    const project = sameName ? await attachDepartment(sameName.id, department.id) : await createProject({ name: department.name, client: '', industry: '', description: t(localeOf(req), 'org.departmentSpace.description', { name: department.name }), departmentId: department.id })
    res.status(sameName ? 200 : 201)
    return { project: { id: project.id, name: project.name } }
  }))

  // Grants. Person × project lives in the project members table (id member:<project>:<person>); the rest in kb_grants.
  const memberGrantId = (projectId, userId) => `member:${projectId}:${userId}`
  const grantView = async (g, list = null, locale) => {
    const catalogue = list ?? await projects()
    const subjectName = g.subjectType === 'user' ? (await store.getUser(g.subjectId))?.name ?? g.subjectId : (await policy.tree()).path(g.subjectId) || g.subjectId
    const resourceName = g.resourceType === 'project' ? catalogue.find(p => p.id === g.resourceId)?.name ?? t(locale, 'projects.deleted') : g.resourceId
    return { id: g.id, subjectType: g.subjectType, subjectId: g.subjectId, subjectName, resourceType: g.resourceType, resourceId: g.resourceId, resourceName, role: g.role, createdAt: g.createdAt }
  }
  const memberAsGrant = (projectId, m) => ({ id: memberGrantId(projectId, m.userId), subjectType: 'user', subjectId: m.userId, resourceType: 'project', resourceId: projectId, role: m.role, createdAt: m.createdAt })
  app.get('/api/identity/grants', admin(async req => {
    const { resourceType, resourceId, subjectType, subjectId } = req.query, list = await projects()
    if (resourceType === 'project' && resourceId) {
      const project = await managedProjectOf(resourceId)
      const own = [...(await store.listMembers(project.id)).map(m => memberAsGrant(project.id, m)), ...await org.listGrants({ resourceType: 'project', resourceId: project.id })]
      const inherited = project.client ? await org.listGrants({ resourceType: 'client', resourceId: project.client }) : []
      return { grants: await Promise.all(own.map(g => grantView(g, list, localeOf(req)))), inherited: await Promise.all(inherited.map(g => grantView(g, list, localeOf(req)))) }
    }
    if ((subjectType === 'department' || subjectType === 'user') && subjectId) {
      const own = await org.listGrants({ subjectType, subjectId })
      const direct = subjectType === 'user' ? (await store.projectsOf(subjectId))
        .filter(m => list.find(p => p.id === m.projectId)?.client !== PERSONAL_CLIENT)
        .map(m => memberAsGrant(m.projectId, { userId: subjectId, role: m.role, createdAt: null })) : []
      return { grants: await Promise.all([...direct, ...own].map(g => grantView(g, list, localeOf(req)))), inherited: [] }
    }
    throw appError('GRANT_QUERY_INVALID')
  }))
  app.post('/api/identity/grants', admin(async (req, res) => {
    const { subjectType, subjectId, resourceType, resourceId, role } = bodyFields(req.body, ['subjectType', 'subjectId', 'resourceType', 'resourceId', 'role'])
    if (!ROLES.includes(role)) throw appError('PROJECT_ROLE_INVALID')
    if (subjectType === 'user') await userOf(subjectId)
    else if (subjectType === 'department') await departmentOf(subjectId)
    else throw appError('GRANT_SUBJECT_INVALID', 400, null, { key: 'org.grant.subjectExplained' })
    const list = await projects()
    if (resourceType === 'project') await managedProjectOf(resourceId)
    else if (resourceType === 'client') {
      if (String(resourceId) === PERSONAL_CLIENT) throw appError('PROJECT_PERSONAL_SPACE', 403, null, { key: 'projects.personal.noClientGrant' })
      if (!list.some(p => p.client && p.client === resourceId)) throw appError('GRANT_CLIENT_NOT_FOUND', 404)
    }
    else throw appError('GRANT_RESOURCE_INVALID', 400, null, { key: 'org.grant.resourceExplained' })
    res.status(201)
    if (subjectType === 'user' && resourceType === 'project') {
      const member = await store.setMember(resourceId, subjectId, role, 'admin')
      return { grant: await grantView(memberAsGrant(resourceId, { ...member, createdAt: new Date() }), list, localeOf(req)) }
    }
    return { grant: await grantView(await org.setGrant({ subjectType, subjectId, resourceType, resourceId, role, createdBy: 'admin' }), list, localeOf(req)) }
  }))
  app.delete('/api/identity/grants/:id', admin(async req => {
    const member = /^member:([^:]+):(.+)$/.exec(req.params.id)
    if (member) { await managedProjectOf(member[1]); return store.removeMember(member[1], member[2]) }
    return org.removeGrant(req.params.id)
  }))

  // Promotions: admins see and decide all of them here; owners and department heads use /api/auth/promotions.
  // Who decides, as the share records it: an administrator, named in the language of the one deciding.
  const adminActor = req => ({ id: 'admin', name: t(localeOf(req), 'admin.actor'), isAdmin: true })
  app.get('/api/identity/promotions', admin(async req => ({ promotions: await promotions.list({ status: typeof req.query.status === 'string' && req.query.status ? req.query.status : undefined }, localeOf(req)) })))
  for (const [action, status] of [['approve', 'approved'], ['reject', 'rejected'], ['revoke', 'revoked']]) {
    app.post(`/api/identity/promotions/:id/${action}`, admin(async req => {
      const { note } = bodyFields(req.body || {}, ['note'])
      return { promotion: await promotions.decide(adminActor(req), req.params.id, status, note ?? '', localeOf(req)) }
    }))
  }
  // Entries the model rewrote before the switch to excerpts: what there is, out of sight as one batch, and back again.
  if (noteArchive) {
    app.get('/api/identity/note-archive', admin(async () => noteArchive.plan()))
    for (const [action, fields] of [['apply', ['batch', 'expected']], ['tag', ['batch', 'limit']], ['restore', ['batch', 'projectId', 'limit']]]) {
      app.post(`/api/identity/note-archive/${action}`, admin(async req => {
        const result = await noteArchive[action](bodyFields(req.body || {}, fields))
        console.info(JSON.stringify({ event: 'vault.note_archive', action, ...result }))
        return result
      }))
    }
  }
  // The tags of spec v1.2 on entries from before it: started here, it runs on in the background; GET says how far it is.
  if (tagBackfill) {
    app.get('/api/identity/tag-backfill', admin(async () => tagBackfill.status()))
    for (const [action, fields] of [['plan', []], ['apply', ['expected', 'limit']], ['restore', ['limit']]]) {
      app.post(`/api/identity/tag-backfill/${action}`, admin(async (req, res) => { res.status(202); return tagBackfill.start(action, bodyFields(req.body || {}, fields)) }))
    }
  }
  app.get('/api/system-clients', admin(async () => ({ clients: await store.listSystemClients() })))
  app.post('/api/system-clients', admin(async (req, res) => { res.status(201); return { client: await store.createSystemClient(bodyFields(req.body, ['name', 'readProjects', 'writeProjects'])) } }))
  app.patch('/api/system-clients/:id', admin(async req => ({ client: await store.updateSystemClient(req.params.id, bodyFields(req.body, ['readProjects', 'writeProjects', 'enabled'])) })))
  app.post('/api/system-clients/:id/rotate', admin(async req => { bodyFields(req.body || {}, []); return { client: await store.rotateSystemClient(req.params.id) } }))

  // Panel sessions use these operations after their own session has been checked by panel.mjs.
  // The project and member checks above remain the single authorization implementation.
  return {
    sessions, accounts, oidcUser: localAuth.oidcUser,
    projects: async (user, locale) => accessible(user, locale ?? localeForUser(user)),
    // The person's own space, made now if they have a name and none yet; null when it cannot be made.
    ensurePersonalSpace: async (user, locale) => (await personalSpace(user, locale ?? localeForUser(user))?.catch(() => null)) ?? null,
    createProject: (user, body, locale) => createUserProject(user, body, locale ?? localeForUser(user)),
    projectMembers: async (user, id) => {
      const project = await ownedProject({ params: { id } }, user)
      return { project: { id: project.id, name: project.name, client: project.client || '' }, members: await store.listMembers(project.id), invites: await projectInvites(project.id) }
    },
    setMember: async (user, id, userId, body) => {
      const project = await ownedProject({ params: { id } }, user)
      const { role } = bodyFields(body, ['role'])
      if (!ROLES.includes(role)) throw appError('PROJECT_ROLE_INVALID', 400, null, { key: 'projects.role.explained' })
      await keepsAnOwner(project.id, userId, role)
      const member = await store.setMember(project.id, userId, role, `user:${user.id}`)
      audit('vault.member.set', user, { projectId: project.id, userId, role })
      return { member }
    },
    removeMember: async (user, id, userId) => {
      const project = await ownedProject({ params: { id } }, user)
      await keepsAnOwner(project.id, userId, null)
      const result = await store.removeMember(project.id, userId)
      audit('vault.member.removed', user, { projectId: project.id, userId })
      return result
    },
    createInvite: async (user, req, id, body) => {
      const project = await ownedProject({ params: { id } }, user)
      const { role, expiresInDays, maxUses } = bodyFields(body || {}, ['role', 'expiresInDays', 'maxUses'])
      const invite = await store.createInvite(project.id, { role, expiresInDays, maxUses: maxUses ?? null, createdBy: `user:${user.id}` })
      audit('vault.invite.created', user, { projectId: project.id, inviteId: invite.id, role: invite.role })
      return { ...invite, projectName: project.name, url: inviteUrl(req, invite.token) }
    },
    revokeInvite: async (user, id, inviteId) => {
      const project = await ownedProject({ params: { id } }, user)
      return store.revokeInvite(project.id, inviteId)
    },
    users: async (user, q) => {
      if (!user.isAdmin && !(await accessible(user)).some(p => p.role === 'owner' && p.client !== PERSONAL_CLIENT) && !(await headed(user)).ids.size) throw appError('PROJECT_USERS_FORBIDDEN', 403)
      if (!q) throw appError('PROJECT_USER_QUERY_MISSING')
      return { users: (await store.listUsers({ q })).filter(u => !u.disabled).slice(0, 20).map(u => ({ id: u.id, name: u.name, enterprise: u.enterprise })) }
    },
  }
}
