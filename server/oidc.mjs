import { createHmac, timingSafeEqual } from 'node:crypto'
import * as client from 'openid-client'

/**
 * Optional sign-in through any OpenID Connect provider: the authorization code flow with PKCE (S256), a `state` and
 * a `nonce` per try, and the ID token's signature checked against the provider's published keys. The protocol work
 * (discovery, the token request, issuer, audience, expiry, nonce and signature checks) is openid-client's (MIT, by
 * the author of jose); nothing of it is written here.
 *
 * What one try needs to remember between leaving for the provider and coming back (state, nonce, PKCE verifier and
 * where to go afterwards) is kept in a short-lived HttpOnly cookie of its own, signed with a secret of this instance,
 * so any instance can finish what another started and the browser that started it is the only one that can.
 */
export const OIDC_COOKIE = 'zy_oidc'
export const OIDC_TTL_MS = 10 * 60_000
const DEFAULT_SCOPES = 'openid email profile'

const truthy = value => /^(1|true|yes|on)$/i.test(String(value ?? '').trim())
// A sign-in that did not work: `code` is what the sign-in page is sent back with (?login_error=), which says it in the
// visitor's language; the message is for the log only and never shown.
const failure = (code, message, cause) => Object.assign(new Error(message), { statusCode: 400, code, ...(cause ? { cause } : {}) })
/** The OIDC settings from the environment; `enabled` only when issuer, client id and secret are all there. */
export function oidcConfigFromEnv(env = process.env) {
  const issuer = String(env.OIDC_ISSUER ?? '').trim(), clientId = String(env.OIDC_CLIENT_ID ?? '').trim(), clientSecret = String(env.OIDC_CLIENT_SECRET ?? '')
  const given = [issuer, clientId, clientSecret.trim()].filter(Boolean).length
  const scopes = String(env.OIDC_SCOPES ?? '').trim() || DEFAULT_SCOPES
  const config = {
    enabled: given === 3, issuer, clientId, clientSecret,
    scopes: /(^|\s)openid(\s|$)/.test(scopes) ? scopes : `openid ${scopes}`,
    // The deployment's own words for the button. Left empty, every page shows its default in the viewer's language
    // (common.signIn.oidcDefault).
    label: String(env.OIDC_BUTTON_LABEL ?? '').trim().slice(0, 40),
    autoProvision: truthy(env.OIDC_AUTO_PROVISION),
  }
  if (given > 0 && given < 3) config.problem = 'OIDC_ISSUER、OIDC_CLIENT_ID、OIDC_CLIENT_SECRET 要一起配置，OIDC 登录没有开'
  else if (config.enabled) {
    try { const url = new URL(issuer); if (!['https:', 'http:'].includes(url.protocol)) throw new Error() } catch { Object.assign(config, { enabled: false, problem: 'OIDC_ISSUER 不是有效地址，OIDC 登录没有开' }) }
  }
  return config
}

/** A relative path on this site to go back to, or '/' for anything else (another site, `//host`, a backslash trick). */
export function safeNext(value) {
  const next = String(value ?? '')
  if (!next.startsWith('/') || next.startsWith('//') || next.startsWith('/\\') || next.length > 512 || /[\u0000-\u001f\u007f\\]/.test(next)) return '/'
  return next
}

const b64 = value => Buffer.from(value).toString('base64url')

/**
 * `secret()` gives this instance's signing secret; `redirectUri(req)` the callback address registered with the
 * provider. `insecure` lets plain-http providers in (tests and a local test provider only; never from configuration).
 */
export function createOidc({ issuer, clientId, clientSecret, scopes = DEFAULT_SCOPES, label = '', autoProvision = false, redirectUri, secret, insecure = false, now = () => Date.now(), timeoutMs = 10_000 }) {
  let pending = null, discovered = null, discoveredAt = 0
  const extras = config => {
    // The ID token comes from the token endpoint over TLS, which openid-client accepts on its own; its signature is
    // checked anyway, against the provider's JWKS.
    client.enableNonRepudiationChecks(config)
    if (insecure) client.allowInsecureRequests(config)
    config.timeout = Math.ceil(timeoutMs / 1000)
  }
  /** The provider's settings, found once an hour at most; a failed lookup is tried again on the next sign-in. */
  async function configuration() {
    if (discovered && now() - discoveredAt < 60 * 60_000) return discovered
    pending ??= (async () => {
      const found = await client.discovery(new URL(issuer), clientId, clientSecret, undefined, { execute: insecure ? [client.allowInsecureRequests] : [], timeout: Math.ceil(timeoutMs / 1000) })
      const server = found.serverMetadata()
      // client_secret_basic is what OpenID Connect assumes when a provider says nothing; post only when it is the one offered.
      const methods = server.token_endpoint_auth_methods_supported
      const auth = Array.isArray(methods) && !methods.includes('client_secret_basic') && methods.includes('client_secret_post') ? client.ClientSecretPost(clientSecret) : client.ClientSecretBasic(clientSecret)
      const config = new client.Configuration(server, clientId, clientSecret, auth)
      extras(config)
      discovered = config; discoveredAt = now()
      return config
    })().finally(() => { pending = null })
    return pending
  }
  const sign = async payload => createHmac('sha256', await secret()).update(`oidc\n${payload}`).digest('base64url')
  const seal = async data => { const payload = b64(JSON.stringify(data)); return `${payload}.${await sign(payload)}` }
  const open = async value => {
    const [payload, mac] = String(value ?? '').split('.')
    if (!payload || !mac) return null
    const expected = Buffer.from(await sign(payload)), given = Buffer.from(mac)
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null
    try {
      const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
      return data && typeof data === 'object' && Number(data.e) > now() ? data : null
    } catch { return null }
  }
  const secureCookie = req => req.secure === true || String(req.get?.('x-forwarded-proto') ?? '').split(',')[0].trim() === 'https' || String(redirectUri(req)).startsWith('https:')
  const cookie = (req, value, maxAge) => [`${OIDC_COOKIE}=${value}`, 'Path=/', `Max-Age=${maxAge}`, 'HttpOnly', 'SameSite=Lax', ...(secureCookie(req) ? ['Secure'] : [])].join('; ')
  const cookieOf = req => {
    for (const part of String(req.get?.('cookie') ?? req.headers?.cookie ?? '').split(';')) {
      const [name, ...rest] = part.trim().split('=')
      if (name === OIDC_COOKIE) return rest.join('=')
    }
    return ''
  }

  return {
    enabled: true, label, autoProvision, issuer,
    /** Where to send the browser to sign in; the try is remembered in its own cookie. */
    async start(req, res, { next = '/' } = {}) {
      const config = await configuration()
      const state = client.randomState(), nonce = client.randomNonce(), verifier = client.randomPKCECodeVerifier()
      const url = client.buildAuthorizationUrl(config, {
        redirect_uri: redirectUri(req), scope: scopes, response_type: 'code', state, nonce,
        code_challenge: await client.calculatePKCECodeChallenge(verifier), code_challenge_method: 'S256',
      })
      res.append('Set-Cookie', cookie(req, await seal({ s: state, n: nonce, v: verifier, r: safeNext(next), e: now() + OIDC_TTL_MS }), Math.floor(OIDC_TTL_MS / 1000)))
      return url
    },
    /**
     * The provider sent the browser back. The try's cookie is used up whatever happens. Gives the provider's claims
     * for this person and where to go next; a state, nonce, PKCE or signature that does not match is an error.
     */
    async finish(req, res) {
      const kept = await open(cookieOf(req))
      res.append('Set-Cookie', cookie(req, '', 0))
      if (!kept) throw failure('oidc_state', 'This sign-in expired or was not started in this browser')
      const current = new URL(req.originalUrl || req.url, redirectUri(req))
      // The address the provider redirected to, as registered: only its query string is this request's.
      const callback = new URL(redirectUri(req))
      callback.search = current.search
      if (callback.searchParams.get('error')) throw failure('oidc_denied', 'The sign-in was cancelled or refused')
      let tokens
      try {
        tokens = await client.authorizationCodeGrant(await configuration(), callback, { pkceCodeVerifier: kept.v, expectedState: kept.s, expectedNonce: kept.n, idTokenExpected: true })
      } catch (error) {
        throw failure('oidc_failed', 'The sign-in did not pass its checks', error)
      }
      const claims = tokens.claims()
      if (!claims?.sub || !claims?.iss) throw failure('oidc_failed', 'The sign-in did not pass its checks')
      return {
        next: safeNext(kept.r),
        claims: {
          issuer: String(claims.iss), subject: String(claims.sub),
          email: typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : null,
          emailVerified: claims.email_verified === true,
          name: typeof claims.name === 'string' ? claims.name : '',
          preferredUsername: typeof claims.preferred_username === 'string' ? claims.preferred_username : '',
        },
      }
    },
  }
}
