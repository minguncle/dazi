import { adoptUserLocale, appError, errorBody } from './i18n/index.mjs'

/** Reject ambiguous routing spellings before selecting any credential boundary. */
export function normalizePlatformPrefix(req, res, next) {
  const path = req.url.split('?')[0]
  try {
    if (path.includes('//') || path.split('/').some(segment => {
      const decoded = decodeURIComponent(segment)
      return decoded === '.' || decoded === '..' || /[/\\\x00-\x1f\x7f]/.test(decoded)
    })) return res.status(400).json(errorBody(req, appError('PATH_INVALID')))
  } catch { return res.status(400).json(errorBody(req, appError('PATH_INVALID'))) }
  req.url = req.url.replace(/^\/api\/ov-platform(?=\/|\?|$)/i, '/api')
  next()
}

/** These namespaces install their dedicated guard and body parser in their route module. */
export function usesRouteOwnedSkillAuth(path) {
  return /^\/api\/kb-projects\/[^/]+\/skill-api(?:\/|$)/i.test(path)
    // Sign-in, session and personal-token routes check the person themselves (identity-routes.mjs, local-auth.mjs).
    || /^\/api\/auth(?:\/|$)/i.test(path)
}

/**
 * The management guard. Every management request has to come from a browser signed in to Potluck (the session cookie
 * a local or OIDC sign-in opened, web-session.mjs) as an administrator who is not switched off; a request that
 * changes something has to come from a page of this site as well. Looking the person up never creates or changes an
 * account, and nothing of the request is forwarded anywhere. The administrator is left on the request
 * (`req.potluckAdmin`) for the routes that record who did what.
 */
export function createPlatformManagementAuth({ sessions } = {}) {
  return async (req, res, next) => {
    const path = req.path
    const read = req.method === 'GET' || req.method === 'HEAD'
    // The pages anyone may open before signing in: the home page, the panel shell and the desktop client's way in.
    if (read && /^\/(?:app|client)?\/?$/i.test(path)) return next()
    // The desktop client's installers and update check: read-only files anyone may fetch, as the client asks before sign-in.
    if (read && /^\/client\/(?:releases\.json|download\/[^/]+\/[^/]+|update\/[^/]+\/[^/]+\/[^/]+)$/.test(path)) return next()
    // The admin page and its built assets carry no data; every API call they make is checked below.
    if (read && /^\/admin(?:\/|$)/i.test(path)) return next()
    if (read && /^\/api\/health\/?$/i.test(path)) return next()
    if (usesRouteOwnedSkillAuth(path)) return next()
    res.set({ 'Cache-Control': 'no-store', Vary: 'Cookie' })
    if (!sessions || typeof sessions.user !== 'function') return res.status(503).json(errorBody(req, appError('AUTH_UNAVAILABLE', 503)))
    let user
    try { user = await sessions.user(req) } catch (error) {
      // A change asked for from another site's page.
      if (error?.statusCode === 403) return res.status(403).json(errorBody(req, error))
      return res.status(503).json(errorBody(req, appError('AUTH_UNAVAILABLE', 503)))
    }
    if (!user) return res.status(401).json(errorBody(req, appError('SIGN_IN_NEEDED', 401)))
    if (user.disabled || user.isAdmin !== true) return res.status(403).json(errorBody(req, appError('ADMIN_ONLY', 403)))
    adoptUserLocale(req, user)
    req.potluckAdmin = user
    next()
  }
}
