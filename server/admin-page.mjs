/**
 * Potluck's management page: the page built from src/admin (`npm run build` -> dist/), served at /admin.
 * The page holds no credential: it signs in with the same form as the home page (login name and password, and the
 * configured OIDC provider), into the same browser session, and every management call it makes is checked by
 * platform-management-auth.mjs.
 */
import express from 'express'
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { loginSettings } from './home-page.mjs'
import { DEFAULT_LOCALE, adoptUserLocale, appError, errorBody, localeOf, renderMarks } from './i18n/index.mjs'

// JSON inside a <script> block: nothing in it may close the block or open a comment.
const safeScriptJson = value => JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')

/**
 * The built page in `locale`, the language of its first paint (docs/i18n.md): `<html lang>`, which the bundle starts
 * in, and the marked title and description; then the sign-in settings the server holds (never a secret: the same
 * values any visitor sees). An OIDC button the deployment gave no words gets the default ones in `locale`.
 */
export function renderAdminPage(template, { login, nonce, locale = DEFAULT_LOCALE }) {
  const scripts = `<script nonce="${nonce}">window.__POTLUCK_LOGIN__=${safeScriptJson(loginSettings(login, { locale }))}</script>`
  const page = renderMarks(template, locale).replace(/<html lang="[^"]*"/, () => `<html lang="${locale}"`)
  // A function, so nothing in the settings is read as a replacement pattern.
  return page.replace('</head>', () => `${scripts}</head>`)
}

/**
 * `userOf(req)`: who the browser's session says is there (or null). With it the page comes in that person's own
 * language from the first paint; without it, in the request's (the cookie's, then the browser's).
 */
export function registerAdminPageRoutes(app, { distDir, login, readFileFn = readFile, userOf } = {}) {
  const directory = distDir || join(process.cwd(), 'dist')
  const pageLocale = async req => {
    try {
      const user = typeof userOf === 'function' ? await userOf(req) : null
      if (user) return adoptUserLocale(req, user)
    } catch { /* the request's own language */ }
    return localeOf(req)
  }
  const send = async (req, res) => {
    let template
    try { template = await readFileFn(join(directory, 'index.html'), 'utf8') } catch {
      return res.status(404).json(errorBody(req, appError('ADMIN_PAGE_NOT_BUILT', 404)))
    }
    const nonce = randomBytes(16).toString('base64')
    const locale = await pageLocale(req)
    res.set({
      'Cache-Control': 'no-store', 'Content-Type': 'text/html; charset=utf-8', 'Content-Language': locale,
      'X-Frame-Options': 'DENY', 'Referrer-Policy': 'strict-origin-when-cross-origin', 'X-Content-Type-Options': 'nosniff',
      // Scripts: the built bundle and the nonce'd settings, nothing else. Styles allow inline ones because the page
      // (Element Plus) sets them, and the web fonts the pages were drawn with. Requests go to this site only.
      'Content-Security-Policy': [
        "default-src 'none'", `script-src 'self' 'nonce-${nonce}'`,
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com", "img-src 'self' data: blob: https:", "font-src 'self' data: https://fonts.gstatic.com", "media-src 'self' blob:",
        "connect-src 'self'", "frame-src 'self'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'",
      ].join('; '),
    })
    return res.send(renderAdminPage(template, { login, nonce, locale }))
  }
  // The bundle's asset addresses are absolute (/admin/assets/...), so the page works with or without the slash.
  app.get('/admin', send)
  app.get('/admin/index.html', send)
  app.use('/admin', express.static(directory, { index: false, redirect: false }))
  app.use('/admin', (req, res) => res.status(404).json(errorBody(req, appError('ADMIN_FILE_NOT_FOUND', 404))))
}
