import { createHash, randomBytes } from 'node:crypto'
import { appError } from './i18n/index.mjs'

/**
 * The browser's session: one sign-in for the home page, the panel and the management page. A successful local or
 * OIDC sign-in is handed the same kind of session a person's own sign-in has always opened in the panel (kind
 * `psession` in kb_panel_sessions, a month long, only its hash kept), carried in an HttpOnly cookie instead of the
 * tab. The panel still takes the same token as a bearer token (the desktop client keeps one), and personal tokens
 * and device logins are untouched.
 *
 * A request authenticated by the cookie that changes something must come from a page of this site: the browser's
 * Sec-Fetch-Site says so, or else Origin (or Referer) names this host. SameSite=Lax already keeps the cookie off
 * cross-site posts in current browsers; the check is for the rest.
 */
export const SESSION_COOKIE = 'potluck_session', SESSION_PREFIX = 'zps_', PROVEN_SESSION = 'psession'
export const SESSION_TTL_MS = 30 * 24 * 60 * 60_000
const hash = value => createHash('sha256').update(String(value)).digest('hex')
const SAFE = new Set(['GET', 'HEAD', 'OPTIONS'])

/** Cookie header → { name: value }, the first of each name. Nothing is decoded but %XX. */
export function parseCookies(header) {
  const out = {}
  for (const part of String(header ?? '').split(';')) {
    const at = part.indexOf('=')
    if (at < 1) continue
    const name = part.slice(0, at).trim()
    if (!name || name in out) continue
    let value = part.slice(at + 1).trim()
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1)
    try { out[name] = decodeURIComponent(value) } catch { out[name] = value }
  }
  return out
}

const hostOf = value => { try { return new URL(value).host.toLowerCase() } catch { return '' } }
const first = value => String(value ?? '').split(',')[0].trim().toLowerCase()

/** The hosts a page of this site may be served from: the one asked for, the one a proxy names, the configured one. */
function ownHosts(req, publicUrl) {
  return new Set([first(req.get?.('host') ?? req.headers?.host), first(req.get?.('x-forwarded-host') ?? req.headers?.['x-forwarded-host']), hostOf(publicUrl)].filter(Boolean))
}
const header = (req, name) => req.get?.(name) ?? req.headers?.[name]

/** Whether the browser says this request came from a page of this site. Missing proof is a no. */
export function sameOriginRequest(req, { publicUrl = '' } = {}) {
  const site = header(req, 'sec-fetch-site')
  if (site) return site === 'same-origin'
  const origin = header(req, 'origin')
  const from = origin && origin !== 'null' ? hostOf(origin) : hostOf(header(req, 'referer'))
  return Boolean(from) && ownHosts(req, publicUrl).has(from)
}
/** Whether the browser says this request came from another site. No word either way (a command line) is not. */
export function crossSiteRequest(req, { publicUrl = '' } = {}) {
  const site = header(req, 'sec-fetch-site')
  if (site) return site !== 'same-origin' && site !== 'none'
  const origin = header(req, 'origin')
  if (!origin) return false
  return origin === 'null' || !ownHosts(req, publicUrl).has(hostOf(origin))
}

/** Sessions in memory, with the panel store's contract (put / find / drop / dropUser): for tests and a bare setup. */
export function createMemorySessionStore({ now = () => Date.now() } = {}) {
  const rows = new Map()
  return {
    async put(secretHash, kind, userId, ttlMs) { rows.set(secretHash, { kind, userId, expiresAt: now() + ttlMs }) },
    async find(secretHash, kind = 'session') { const row = rows.get(secretHash); return row && (row.kind === kind || (kind === 'session' && row.kind === PROVEN_SESSION)) && row.expiresAt > now() ? row.userId : null },
    async drop(secretHash) { rows.delete(secretHash) },
    async dropUser(userId, keep = '') { for (const [key, row] of rows) if (row.userId === userId && key !== keep) rows.delete(key) },
  }
}

/**
 * `store` is the panel's session store (createPanelStore / createMemoryPanelStore); `identity` finds people.
 * `publicUrl()` is the configured public address, which also says whether the cookie must be Secure.
 */
export function createWebSessions({ store, identity, publicUrl = () => process.env.POTLUCK_PUBLIC_URL || '', ttlMs = SESSION_TTL_MS } = {}) {
  const secure = req => req.secure === true || first(header(req, 'x-forwarded-proto')) === 'https' || String(publicUrl() || '').startsWith('https:')
  const cookie = (req, value, maxAge) => [`${SESSION_COOKIE}=${value}`, 'Path=/', `Max-Age=${maxAge}`, 'HttpOnly', 'SameSite=Lax', ...(secure(req) ? ['Secure'] : [])].join('; ')
  const tokenOf = req => {
    const value = parseCookies(header(req, 'cookie'))[SESSION_COOKIE] ?? ''
    return value.startsWith(SESSION_PREFIX) && value.length < 200 ? value : ''
  }
  const sessions = {
    cookieName: SESSION_COOKIE,
    /** Opens a session for this person and hands it to the browser. */
    async issue(req, res, user, confirm) {
      const token = SESSION_PREFIX + randomBytes(32).toString('base64url')
      const key = hash(token)
      await store.put(key, PROVEN_SESSION, user.id, ttlMs)
      // Revokers commit their change before dropping sessions. Recheck after insertion to cover a later insert.
      if (confirm) {
        try {
          if (!await confirm()) throw appError('LOGIN_FAILED', 401)
        } catch (error) {
          await store.drop(key)
          throw error
        }
      }
      res.append('Set-Cookie', cookie(req, token, Math.floor(ttlMs / 1000)))
      return token
    },
    /** Whether the request carries a session cookie at all (valid or not). */
    present: req => Boolean(tokenOf(req)),
    /**
     * The person whose session the cookie carries, or null. A request that changes something is refused (403) unless
     * it comes from this site. The answer is kept on the request, so a route may ask more than once.
     */
    async user(req) {
      if (req._webSession !== undefined) return req._webSession?.user ?? null
      const token = tokenOf(req)
      if (!token) { req._webSession = null; return null }
      if (!SAFE.has(String(req.method).toUpperCase()) && !sameOriginRequest(req, { publicUrl: publicUrl() })) throw appError('REQUEST_CROSS_SITE', 403)
      const userId = await store.find(hash(token), PROVEN_SESSION)
      const user = userId ? await identity.getUser(userId) : null
      req._webSession = user ? { user, hash: hash(token) } : null
      return user
    },
    /** The stored hash of the cookie's session, for dropping it. */
    hashOf: req => { const token = tokenOf(req); return token ? hash(token) : '' },
    /** Ends this browser's session, whatever state it is in, and tells the browser to forget it. */
    async end(req, res) {
      const token = tokenOf(req)
      if (token) await store.drop(hash(token)).catch(() => {})
      res.append('Set-Cookie', cookie(req, '', 0))
      req._webSession = null
    },
    /** Ends every session of a person (a password changed or reset, an account switched off), but `keep`. */
    async endAll(userId, { keep = '' } = {}) { if (store.dropUser) await store.dropUser(userId, keep) },
    clear(req, res) { res.append('Set-Cookie', cookie(req, '', 0)) },
    sameOrigin: req => sameOriginRequest(req, { publicUrl: publicUrl() }),
    crossSite: req => crossSiteRequest(req, { publicUrl: publicUrl() }),
  }
  return sessions
}
