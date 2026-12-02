// @vitest-environment node
import { test, onTestFinished } from 'vitest'
import assert from 'node:assert/strict'
import express from 'express'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { registerAdminPageRoutes, renderAdminPage } from '../server/admin-page.mjs'
import { t } from './test/i18n.mjs'

const login = { oidc: { label: '用公司账号登录' }, signup: { enabled: true, inviteCode: true } }

async function listen(app) {
  const server = createServer(app).listen(0, '127.0.0.1')
  await once(server, 'listening')
  onTestFinished(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }))
  return `http://127.0.0.1:${server.address().port}`
}
async function builtDirectory() {
  const directory = await mkdtemp(join(tmpdir(), 'potluck-admin-built-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  await mkdir(join(directory, 'assets'))
  await writeFile(join(directory, 'index.html'), '<!doctype html><html><head><title>搭伙管理</title></head><body><div id="app"></div><script type="module" src="/admin/assets/app.js"></script></body></html>')
  await writeFile(join(directory, 'assets/app.js'), 'window.adminLoaded=true')
  return directory
}
async function serve(options) {
  const app = express()
  registerAdminPageRoutes(app, options)
  app.use((_req, res) => res.status(418).send('fell through'))
  return listen(app)
}

test('the server sends the built admin page with the sign-in settings and a content security policy', async () => {
  const url = await serve({ distDir: await builtDirectory(), login })
  const seen = new Set()
  for (const path of ['/admin', '/admin/', '/admin/index.html']) {
    const response = await fetch(url + path, { redirect: 'manual' })
    const body = await response.text()
    assert.equal(response.status, 200, path)
    assert.match(response.headers.get('content-type'), /^text\/html/)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal(response.headers.get('x-frame-options'), 'DENY')
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
    const csp = response.headers.get('content-security-policy')
    const nonce = /script-src 'self' 'nonce-([^']+)'(?:;|$)/.exec(csp)?.[1]
    assert.ok(nonce, csp)
    seen.add(nonce)
    const directives = Object.fromEntries(csp.split('; ').map(part => [part.split(' ')[0], part.split(' ').slice(1).join(' ')]))
    assert.equal(directives['default-src'], "'none'")
    // Scripts come from the bundle and the nonce only: no inline, no eval, no other site (no sign-in SDK any more).
    assert.equal(directives['script-src'], `'self' 'nonce-${nonce}'`)
    // Requests go to this site only; the sign-in is a form posting to it.
    assert.equal(directives['connect-src'], "'self'")
    assert.equal(directives['style-src'], "'self' 'unsafe-inline' https://fonts.googleapis.com")
    assert.equal(directives['font-src'], "'self' data: https://fonts.gstatic.com")
    assert.equal(directives['base-uri'], "'none'")
    assert.equal(directives['frame-ancestors'], "'none'")
    assert.equal(directives['form-action'], "'self'")
    assert.doesNotMatch(csp, /unsafe-eval|script-src[^;]*unsafe-inline|script-src[^;]*https:(?:;| |$)/)
    // Every script the server adds carries the nonce; the settings are the home page's, and no credential is in the page.
    assert.equal(body.match(/<script nonce="/g).length, 1)
    assert.doesNotMatch(body, /<script nonce="[^"]*" src=/)
    assert.ok(body.includes(`<script nonce="${nonce}">window.__POTLUCK_LOGIN__={"oidc":{"label":"用公司账号登录"},"signup":{"enabled":true,"inviteCode":true}}</script>`))
    assert.ok(body.indexOf('__POTLUCK_LOGIN__') < body.indexOf('/admin/assets/app.js'))
  }
  assert.equal(seen.size, 3)
  const asset = await fetch(`${url}/admin/assets/app.js`)
  assert.equal(asset.status, 200)
  assert.equal(await asset.text(), 'window.adminLoaded=true')
  // Nothing else is reachable through the admin address, and nothing under it falls through to other routes.
  const absent = await fetch(`${url}/admin/assets/missing.js`, { headers: { 'Accept-Language': 'zh-CN' } })
  assert.equal(absent.status, 404)
  assert.match((await absent.json()).error, /没有这个文件/)
  assert.equal((await fetch(`${url}/admin/assets`, { redirect: 'manual' })).status, 404)
})

test('without a build the admin page answers 404 and says how to make one', async () => {
  const empty = await mkdtemp(join(tmpdir(), 'potluck-admin-missing-'))
  onTestFinished(() => rm(empty, { recursive: true, force: true }))
  const response = await fetch(`${await serve({ distDir: empty, login })}/admin`, { headers: { 'Accept-Language': 'zh-CN' } })
  assert.equal(response.status, 404)
  assert.match((await response.json()).error, /搭伙管理页未打包.*npm run build/)
  assert.equal(response.headers.get('content-security-policy'), null)
})

test('sign-in settings cannot break out of the page', () => {
  const page = renderAdminPage('<head></head>', { nonce: 'n', login: { oidc: { label: '</script><script>alert(2)//$&$1' }, signup: { enabled: false } } })
  assert.equal(page.match(/<script/g).length, 1)
  assert.ok(page.includes('"label":"\\u003c/script\\u003e\\u003cscript\\u003ealert(2)//$\\u0026$1"'))
  // Nothing configured: a password form, no OIDC button, no sign-up.
  assert.equal(renderAdminPage('<head></head>', { nonce: 'n', login: null }), '<head><script nonce="n">window.__POTLUCK_LOGIN__={"oidc":null,"signup":{"enabled":false,"inviteCode":false}}</script></head>')
})

// The page's own shell (index.html at the repository root), with the marks the server fills for the first paint.
const shell = () => readFile(join(dirname(fileURLToPath(import.meta.url)), '..', 'index.html'), 'utf8')
async function builtShell() {
  const directory = await mkdtemp(join(tmpdir(), 'potluck-admin-shell-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  await writeFile(join(directory, 'index.html'), await shell())
  return directory
}
const firstPaint = body => ({
  lang: /<html lang="([^"]*)"/.exec(body)?.[1],
  title: /<title[^>]*>([^<]*)<\/title>/.exec(body)?.[1],
  description: /<meta name="description" content="([^"]*)"/.exec(body)?.[1],
})

test('the page comes in the reader\'s language: <html lang>, title and description, said in Content-Language', async () => {
  const url = await serve({ distDir: await builtShell(), login })
  const cases = [
    [{}, 'en'],
    [{ 'Accept-Language': 'zh-CN,zh;q=0.9' }, 'zh-CN'],
    [{ 'Accept-Language': 'en-US,en;q=0.9' }, 'en'],
    [{ 'Accept-Language': 'zh-CN', Cookie: 'potluck_lang=en' }, 'en'],
    [{ 'Accept-Language': 'en', Cookie: 'potluck_lang=zh-CN' }, 'zh-CN'],
  ]
  for (const [headers, locale] of cases) {
    const response = await fetch(`${url}/admin`, { headers })
    const body = await response.text()
    assert.equal(response.headers.get('content-language'), locale, JSON.stringify(headers))
    assert.deepEqual(firstPaint(body), { lang: locale, title: t(locale, 'admin.page.title'), description: t(locale, 'admin.page.description') }, JSON.stringify(headers))
    // Still one nonce'd script, the sign-in settings with the OIDC words as configured.
    assert.equal(body.match(/<script nonce="/g).length, 1)
    assert.ok(body.includes('window.__POTLUCK_LOGIN__={"oidc":{"label":"用公司账号登录"}'))
  }
})

test('a signed-in person\'s own choice wins over the cookie and the browser; signed out or failing, the request\'s language', async () => {
  const people = { zh: { id: 'u1', name: 'Dana', locale: 'zh-CN' }, en: { id: 'u2', name: 'Lee', locale: 'en' }, auto: { id: 'u3', name: 'Sam', locale: null } }
  const url = await serve({ distDir: await builtShell(), login, userOf: async req => {
    const who = req.get('x-test-person')
    if (who === 'broken') throw new Error('session store unavailable')
    return people[who] ?? null
  } })
  const cases = [
    [{ 'X-Test-Person': 'zh', 'Accept-Language': 'en', Cookie: 'potluck_lang=en' }, 'zh-CN'],
    [{ 'X-Test-Person': 'en', 'Accept-Language': 'zh-CN', Cookie: 'potluck_lang=zh-CN' }, 'en'],
    [{ 'X-Test-Person': 'auto', 'Accept-Language': 'zh-CN' }, 'zh-CN'],
    [{ 'X-Test-Person': 'auto', 'Accept-Language': 'en', Cookie: 'potluck_lang=zh-CN' }, 'zh-CN'],
    [{ 'Accept-Language': 'zh-CN' }, 'zh-CN'],
    [{ 'X-Test-Person': 'broken', 'Accept-Language': 'zh-CN' }, 'zh-CN'],
    [{ 'X-Test-Person': 'broken' }, 'en'],
  ]
  for (const [headers, locale] of cases) {
    const response = await fetch(`${url}/admin`, { headers })
    assert.equal(response.status, 200)
    assert.equal(firstPaint(await response.text()).lang, locale, JSON.stringify(headers))
    assert.equal(response.headers.get('content-language'), locale)
  }
})

test('the admin page\'s own errors are in the request\'s language, English when it asks for none, with stable codes', async () => {
  const empty = await mkdtemp(join(tmpdir(), 'potluck-admin-missing-'))
  onTestFinished(() => rm(empty, { recursive: true, force: true }))
  const english = await fetch(`${await serve({ distDir: empty, login })}/admin`)
  assert.equal(english.status, 404)
  assert.deepEqual(await english.json(), { error: t('en', 'admin.error.ADMIN_PAGE_NOT_BUILT'), code: 'ADMIN_PAGE_NOT_BUILT' })
  assert.match(t('en', 'admin.error.ADMIN_PAGE_NOT_BUILT'), /npm run build/)
  const built = await serve({ distDir: await builtDirectory(), login })
  for (const locale of ['en', 'zh-CN']) {
    const absent = await fetch(`${built}/admin/assets/missing.js`, { headers: { 'Accept-Language': locale } })
    assert.equal(absent.status, 404)
    assert.deepEqual(await absent.json(), { error: t(locale, 'admin.error.ADMIN_FILE_NOT_FOUND'), code: 'ADMIN_FILE_NOT_FOUND' })
  }
})

test('the page sets <html lang> and its marked title and description for the language it is given', () => {
  const template = '<!doctype html><html lang="en"><head><meta name="description" content="x" data-i18n-content="admin.page.description" /><title data-i18n="admin.page.title">x</title></head><body></body></html>'
  const page = renderAdminPage(template, { nonce: 'n', login: null, locale: 'zh-CN' })
  assert.deepEqual(firstPaint(page), { lang: 'zh-CN', title: t('zh-CN', 'admin.page.title'), description: t('zh-CN', 'admin.page.description') })
  assert.equal(page.match(/<script/g).length, 1)
})
