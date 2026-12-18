/**
 * Dazi's home page: install, sign in, approve a command-line login and accept an invitation, all on one page.
 * Served at `/` and at `/api/auth/login` (the long address under the API base: device-login and invitation links
 * point there, and the desktop client's browser sign-in takes an address ending in /auth/login). Signing in is a form on this page (login name and password,
 * and a button for the configured OIDC provider); the session it opens is an HttpOnly cookie the page never sees.
 * The page is in Chinese or English (docs/i18n.md): the server sends it in the visitor's language, with both
 * languages' strings, so the switch at the top changes it in place.
 */
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tabIcons } from './brand.mjs'
import { DEFAULT_LOCALE, adoptUserLocale, cookieLocale, createPageLocalizer, scriptJson, t, userSetting } from './i18n/index.mjs'

let template
const homeTemplate = async () => template ??= await readFile(join(dirname(fileURLToPath(import.meta.url)), 'skill-assets', 'home.html'), 'utf8')
// The page's own strings (home.json) and the shared ones (common.json), written into it per language once.
const localizer = createPageLocalizer(homeTemplate, ['common', 'home'])

const attr = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
// A node the page fills again when it changes language: its text now, and the key it is filled from.
const marked = (locale, key, params) => `<span data-i18n="${key}"${params ? ` data-i18n-params="${attr(JSON.stringify(params))}"` : ''}>${attr(t(locale, key, params))}</span>`

const DOWNLOAD_BUTTONS = [['windows-x86_64', 'home.download.windows'], ['darwin-aarch64', 'home.download.mac']]

/**
 * The desktop client's download card, or nothing when no installer is published. `download` is
 * `{ version, platforms: { 'windows-x86_64': { url }, ... } }`; only this site's own `/client/download/` paths are linked.
 */
export function clientDownloadCard(download, locale = DEFAULT_LOCALE) {
  if (!download || typeof download !== 'object') return ''
  const buttons = DOWNLOAD_BUTTONS.flatMap(([key, label]) => {
    const url = download.platforms?.[key]?.url
    return typeof url === 'string' && /^\/client\/download\/[^/?#]+\/[^/?#]+$/.test(url) ? [`<a class="bypass-btn" href="${attr(url)}">${marked(locale, label)}<span class="arr" aria-hidden="true">↓</span></a>`] : []
  })
  if (!buttons.length) return ''
  const mac = download.platforms?.['darwin-aarch64']?.url
  const universal = mac && download.platforms?.['darwin-x86_64']?.url === mac
  const note = `${marked(locale, 'home.download.version', { version: String(download.version ?? '') })}${mac ? ` · ${marked(locale, universal ? 'home.download.macUniversal' : 'home.download.macNote')}` : ''}`
  return `      <!-- The desktop client: this card only when an installer is published -->
      <div class="panel-bypass client-dl enter enter-3">
        <div class="bypass-copy">
          <strong data-i18n="home.download.title">${attr(t(locale, 'home.download.title'))}</strong>
          <span data-i18n="home.download.text">${attr(t(locale, 'home.download.text'))}</span>
          <span class="dl-note">${note}</span>
        </div>
        <div class="dl-btns">${buttons.join('')}</div>
      </div>`
}

/**
 * The page as sent, with the sign-in settings the server holds (never a secret: the same values any visitor sees).
 * `login` is `{ oidc: { label } | null, signup: { enabled, inviteCode } }`: whether to show the OIDC button and with
 * what words, and whether people may make their own account (and need an invitation code for it). A label the
 * deployment did not set stays empty for the pages, which show their own default in the viewer's language; given a
 * `locale`, the default in that language is filled in (the management page, which has no dictionaries yet).
 * `needsAdmin` says the instance has no administrator yet, so the sign-in card tells how to make the first one.
 */
export function loginSettings(login, { client = false, clientLoginUrl = null, locale = null, needsAdmin = false } = {}) {
  const label = String(login?.oidc?.label ?? '').trim().slice(0, 40)
  return {
    oidc: login?.oidc ? { label: label || (locale ? t(locale, 'common.signIn.oidcDefault') : '') } : null,
    signup: { enabled: Boolean(login?.signup?.enabled), inviteCode: Boolean(login?.signup?.enabled && login?.signup?.inviteCode) },
    ...(needsAdmin ? { firstAdmin: true } : {}),
    // The desktop client's page only: the sign-in page the client opens in the system browser. It comes from the
    // server's own public address, so the page never puts an address together itself.
    ...(client && clientLoginUrl ? { clientLoginUrl: String(clientLoginUrl) } : {}),
  }
}

/**
 * Whether the sign-in card should say how to make the first administrator: only while this instance has none. Once
 * one exists the answer stays no, and the database is not asked again.
 */
export function firstAdminCheck(identity) {
  let exists = false
  return async () => {
    if (exists || typeof identity?.hasAdmin !== 'function') return false
    try { exists = Boolean(await identity.hasAdmin()) } catch { return false }
    return !exists
  }
}

/**
 * The page in `locale` ('zh-CN' or 'en'; English by default). `setting` is the visitor's own choice (`auto`, `zh-CN`
 * or `en`), kept for the page's language switch.
 */
export async function renderHomePage({ login = null, nonce, client = false, download = null, clientLoginUrl = null, locale = DEFAULT_LOCALE, setting = 'auto', needsAdmin = false }) {
  const settings = loginSettings(login, { client, clientLoginUrl, needsAdmin })
  // The desktop client's way in (`/client`): the same page and the same sign-in, shown as one card with one button.
  const page = await localizer.render(locale, setting)
  return (client ? page.replace(/<html lang="([^"]*)" data-theme="light">/, (_, lang) => `<html lang="${lang}" data-theme="light" data-client="1">`) : page)
    .replaceAll('__NONCE__', () => nonce)
    .replace('__TAB_ICONS__', () => tabIcons)
    .replace('__LOGIN_CONFIG__', () => scriptJson(settings))
    .replace('<!--__CLIENT_DOWNLOAD__-->', () => (client ? '' : clientDownloadCard(download, locale)))
}

/**
 * Sends the page in the language of the request (`req`, with `user` when the browser is signed in: their own choice
 * comes first). Everything it talks to is this site: no other origin is let in for scripts, requests or frames.
 * Same-origin requests keep their Referer.
 */
export async function sendHomePage(res, { req = null, user = null, login = null, client = false, download = null, clientLoginUrl = null, needsAdmin = false } = {}) {
  const nonce = randomBytes(16).toString('base64')
  const locale = adoptUserLocale(req, user)
  const setting = user ? userSetting(user) : cookieLocale(req) ?? 'auto'
  res.set({
    'Cache-Control': 'no-store', 'Content-Type': 'text/html; charset=utf-8', 'Content-Language': locale, 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'strict-origin-when-cross-origin', 'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': [
      "default-src 'none'", `script-src 'nonce-${nonce}'`, `style-src 'nonce-${nonce}'`,
      "img-src 'self' data:", "connect-src 'self'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'",
    ].join('; '),
  })
  res.send(await renderHomePage({ login, nonce, client, download, clientLoginUrl, locale, setting, needsAdmin }))
}
