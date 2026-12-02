// @vitest-environment node
import { test, onTestFinished } from 'vitest'
import assert from 'node:assert/strict'
import express from 'express'
import { createServer, request } from 'node:http'
import { once } from 'node:events'
import { createPlatformManagementAuth, normalizePlatformPrefix, usesRouteOwnedSkillAuth } from '../server/platform-management-auth.mjs'
import { authorizeBoundSkill, createBoundSkillToken } from '../server/skill-service-auth.mjs'
import { createMemoryIdentityStore } from '../server/identity-store.mjs'
import { signedInBrowsers } from './test/web-session.mjs'

async function listen(t, handler) {
  const server = createServer(handler).listen(0, '127.0.0.1')
  await once(server, 'listening')
  onTestFinished(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }))
  return `http://127.0.0.1:${server.address().port}`
}
// Browsers signed in as: an administrator, an ordinary colleague, and an administrator since switched off.
async function people() {
  const store = createMemoryIdentityStore()
  const browsers = await signedInBrowsers(store, { admin: { id: 'admin', name: '管理员' }, member: { id: 'member', name: '同事' }, former: { id: 'former', name: '前管理员' } })
  await store.updateUser('admin', { isAdmin: true })
  await store.updateUser('former', { isAdmin: true, disabled: true })
  return { store, ...browsers }
}
async function fixture(t, options = {}) {
  const { sessions, as, cookies } = await people()
  const seen = []
  const app = express()
  app.use(normalizePlatformPrefix)
  app.use(createPlatformManagementAuth({ sessions, ...options }))
  app.use((req, res, next) => usesRouteOwnedSkillAuth(req.path) ? next() : express.json()(req, res, next))
  app.use((req, res) => { seen.push(req.potluckAdmin?.id ?? null); res.json({ path: req.path, parsed: req.body !== undefined }) })
  return { url: await listen(t, app), as, cookies, seen }
}

test('management APIs refuse a request without a signed-in browser before JSON parsing, whatever header it brings instead', async t => {
  const { url, seen } = await fixture(t)
  assert.equal((await fetch(url + '/api/resources')).status, 401)
  for (const path of ['/api/config', '/api/context-caches', '/api/kb-projects', '/api/identity/users', '/api/system-clients']) {
    assert.equal((await fetch(url + path)).status, 401, path)
    // A personal or project token, another login service's header or a made-up session cookie are not a session here.
    for (const headers of [{ authorization: 'Bearer zyu_project-only' }, { 'sh-authorization': 'session' }, { 'x-token': 'management' }, { cookie: 'potluck_session=zps_not-a-session' }]) {
      const response = await fetch(url + path, { method: 'POST', headers: { ...headers, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' }, body: '{broken' })
      assert.equal(response.status, 401, `${path} ${Object.keys(headers)[0]}`)
      assert.equal((await response.json()).code, 'SIGN_IN_NEEDED')
    }
  }
  assert.deepEqual(seen, [])
})

test('only an enabled administrator signed in in this browser passes; the guard names them to the routes behind it', async t => {
  const { url, as, seen } = await fixture(t)
  const res = await fetch(`${url}/api/ov-platform/kb-projects?verifyUrl=http://attacker`, { method: 'POST', headers: { ...as('admin'), 'content-type': 'application/json' }, body: '{}' })
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { path: '/api/kb-projects', parsed: true })
  assert.deepEqual(seen, ['admin'])
  assert.equal(res.headers.get('cache-control'), 'no-store')
  for (const [who, status] of [['member', 403], ['former', 403], ['nobody', 401]]) {
    // A browser that reads Chinese gets the words in Chinese; the code says the same in any language.
    const refused = await fetch(`${url}/api/ov-platform/config`, { headers: { ...as(who), 'accept-language': 'zh-CN' } })
    assert.equal(refused.status, status, who)
    const answer = await refused.json()
    if (status === 403) { assert.match(answer.error, /只有搭伙管理员/); assert.equal(answer.code, 'ADMIN_ONLY') }
    else assert.equal(answer.code, 'SIGN_IN_NEEDED')
  }
  assert.deepEqual(seen, ['admin'])
})

test('a change asked for with the cookie must come from a page of this site: another site, or no word at all, is refused', async t => {
  const { url, cookies, seen } = await fixture(t)
  const post = headers => fetch(`${url}/api/ov-platform/config`, { method: 'PUT', headers: { cookie: cookies.admin, 'content-type': 'application/json', ...headers }, body: '{}' })
  assert.equal((await post({ 'sec-fetch-site': 'cross-site' })).status, 403)
  assert.equal((await post({ 'sec-fetch-site': 'same-site' })).status, 403)
  assert.equal((await post({ origin: 'https://evil.example' })).status, 403)
  assert.equal((await post({ origin: 'null' })).status, 403)
  assert.equal((await post({ referer: 'https://evil.example/page' })).status, 403)
  assert.equal((await post({})).status, 403)
  assert.deepEqual(seen, [])
  // From this site's own page: the browser says so, or the Origin is this host.
  assert.equal((await post({ 'sec-fetch-site': 'same-origin' })).status, 200)
  assert.equal((await post({ origin: url })).status, 200)
  // Behind a reverse proxy the Host is rewritten; the public host the proxy names, or the configured one, still counts.
  assert.equal((await post({ origin: 'https://potluck.example', 'x-forwarded-host': 'potluck.example' })).status, 200)
  // A read sends nothing anywhere and is answered to the page only (no CORS): it needs no such proof.
  assert.equal((await fetch(`${url}/api/ov-platform/config`, { headers: { cookie: cookies.admin } })).status, 200)
  assert.deepEqual(seen, ['admin', 'admin', 'admin', 'admin'])
})

test('the guard fails closed: no session service, one that fails, or an answer whose isAdmin is not exactly true', async t => {
  const serve = async options => {
    const app = express()
    app.use(normalizePlatformPrefix)
    app.use(createPlatformManagementAuth(options))
    app.use((_req, res) => res.send('ok'))
    return listen(t, app)
  }
  const status = async url => (await fetch(`${url}/api/ov-platform/config`, { headers: { cookie: 'potluck_session=zps_x' } })).status
  assert.equal(await status(await serve({})), 503)
  assert.equal(await status(await serve({ sessions: { user: async () => { throw new Error('connect ECONNREFUSED') } } })), 503)
  assert.equal(await status(await serve({ sessions: { user: async () => ({ id: 'truthy', isAdmin: 1, disabled: false }) } })), 403)
  assert.equal(await status(await serve({ sessions: { user: async () => ({ id: 'x', isAdmin: 'yes' }) } })), 403)
  assert.equal(await status(await serve({ sessions: { user: async () => null } })), 401)
})

test('nothing of the session is written to the log', async t => {
  const logs = []
  const originals = { info: console.info, log: console.log, error: console.error }
  for (const name of Object.keys(originals)) console[name] = (...args) => logs.push(args.join(' '))
  onTestFinished(() => Object.assign(console, originals))
  const { url, cookies } = await fixture(t)
  for (const who of ['admin', 'member']) await fetch(`${url}/api/ov-platform/config`, { headers: { cookie: cookies[who] } })
  const values = Object.values(cookies).map(cookie => cookie.split('=')[1])
  assert.equal(logs.some(line => values.some(value => line.includes(value))), false)
})

test('only health is public among the APIs; similar and unknown scoped paths remain management', async t => {
  const { url } = await fixture(t)
  for (const path of ['/api/health', '/api/ov-platform/health']) {
    assert.equal((await fetch(url + path)).status, 200, path)
  }
  for (const path of ['/api/health/more', '/api/healthcheck', '/api/kb-projects/p1/skill-api-other', '/api/drive/skill-api-other', '/API/OV-PLATFORM/config/']) {
    assert.equal((await fetch(url + path)).status, 401, path)
  }
})

// The pages a person opens before signing in pass this gate; it once knew only `/` and `/app`, and the desktop
// client's `/client` answered 503 in production while every page test (which renders without this gate) passed.
test('the home page, the panel shell and the desktop client entry are public to read; nothing near them is', async t => {
  const { url } = await fixture(t)
  for (const path of ['/', '/app', '/app/', '/client', '/client/', '/client?x=1']) assert.equal((await fetch(url + path)).status, 200, path)
  for (const path of ['/client/x', '/clients', '/client.json', '/apps', '/app/x']) assert.equal((await fetch(url + path)).status, 401, path)
  for (const path of ['/', '/app', '/client']) assert.equal((await fetch(url + path, { method: 'POST' })).status, 401, `POST ${path}`)
})

// The client's download and update addresses are asked for before anyone has signed in (the home page's download
// button, the client's update check). They pass this gate to read; what is beside them, and writing, do not.
test('the desktop client download and update addresses are public to read, and only those', async t => {
  const { url } = await fixture(t)
  const open = ['/client/releases.json', '/client/download/0.5.0/potluck_0.5.0_x64-setup.exe', '/client/download/0.5.0/%E6%90%AD%E4%BC%99.app.tar.gz', '/client/update/windows/x86_64/0.5.0', '/client/update/darwin/aarch64/0.4.9?x=1']
  for (const path of open) assert.notEqual((await fetch(url + path)).status, 401, path)
  for (const path of ['/client/releases', '/client/releases.json/x', '/client/download', '/client/download/0.5.0', '/client/download/0.5.0/a/b', '/client/update/windows/x86_64', '/client/update/windows/x86_64/0.5.0/x', '/client/upload/0.5.0/a']) {
    assert.equal((await fetch(url + path)).status, 401, path)
  }
  for (const path of open) assert.equal((await fetch(url + path.split('?')[0], { method: 'POST' })).status, 401, `POST ${path}`)
})

test('ambiguous path encodings are rejected before routing', async t => {
  const { url } = await fixture(t)
  for (const path of ['/api/ov-platform/kb-projects/a%2fb/documents', '/api/ov-platform/%2e%2e/config', '/api//config', '/api/%5cconfig', '/api/%zz']) {
    const status = await new Promise(resolve => {
      const req = request(url, { path }, res => { res.resume(); resolve(res.statusCode) }); req.end()
    })
    assert.equal(status, 400, path)
  }
})

test('route-owned skill namespaces reach dedicated guard without consuming JSON or multipart', async t => {
  const app = express()
  app.use(normalizePlatformPrefix)
  app.use(createPlatformManagementAuth())
  app.use((req, res, next) => usesRouteOwnedSkillAuth(req.path) ? next() : express.json()(req, res, next))
  app.use((_req, res) => res.status(401).json({ error: 'dedicated auth rejected' }))
  const url = await listen(t, app)
  for (const path of ['/api/ov-platform/kb-projects/p1/skill-api/import-file']) {
    for (const contentType of ['application/json', 'multipart/form-data; boundary=bad']) {
      const res = await fetch(url + path, { method: 'POST', headers: { 'content-type': contentType }, body: '{broken' })
      assert.equal(res.status, 401)
      assert.deepEqual(await res.json(), { error: 'dedicated auth rejected' })
    }
  }
})

test('the admin page and its assets are public to read; a write there still needs an administrator', async t => {
  const serve = async () => {
    const { sessions, as } = await people()
    const app = express()
    app.use(normalizePlatformPrefix)
    app.use(createPlatformManagementAuth({ sessions }))
    app.use((_req, res) => res.send('ok'))
    return { url: await listen(t, app), as }
  }
  const own = await serve()
  for (const path of ['/', '/app', '/client', '/admin', '/admin/', '/admin/assets/index.js']) assert.equal((await fetch(own.url + path)).status, 200, `own ${path}`)
  assert.equal((await fetch(`${own.url}/admin`, { method: 'POST' })).status, 401)
  assert.equal((await fetch(`${own.url}/administrator`)).status, 401)
  assert.equal((await fetch(`${own.url}/admin`, { method: 'POST', headers: own.as('member') })).status, 403)
  assert.equal((await fetch(`${own.url}/admin`, { method: 'POST', headers: own.as('admin') })).status, 200)
  assert.equal((await fetch(`${own.url}/api/ov-platform/config`)).status, 401)
  assert.equal((await fetch(`${own.url}/api/ov-platform/config`, { headers: own.as('admin') })).status, 200)
})
