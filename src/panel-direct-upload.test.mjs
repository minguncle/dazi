// @vitest-environment node
// The real panel page, in a simulated browser, sending a large file the way starting it says: straight to object
// storage and fetching it back, or through 搭伙 onto its disk.
import { expect, test, vi } from 'vitest'
import { JSDOM } from 'jsdom'
import { createObjectStore } from '../server/object-store.mjs'
import { createFileStore, sendStoredFile } from '../server/file-store.mjs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openPanelFixture, PANEL } from './panel-open-fixture.mjs'
import { startFakeS3 } from './test/fake-s3.mjs'

const PEOPLE = { li: { id: 'u-li', name: '李四' } }
const MB = 1024 * 1024

async function openPage(t, f, session) {
  const url = `${f.origin}${PANEL}/app`
  const dom = new JSDOM(await (await fetch(url, { headers: { 'Accept-Language': 'zh-CN' } })).text(), { url, runScripts: 'outside-only', pretendToBeVisual: true })
  const { window } = dom
  t.onTestFinished(async () => { window.fetch = () => new Promise(() => {}); await new Promise(resolve => setTimeout(resolve, 300)); window.close() })
  const sent = []
  // The simulated browser has no network of its own: its requests go out through Node's, bodies made Node's own.
  window.fetch = async (path, init = {}) => {
    const target = new URL(path, url)
    const body = init.body instanceof window.Blob ? Buffer.from(await init.body.arrayBuffer()) : init.body
    sent.push({ method: init.method ?? 'GET', url: target.href, headers: { ...(init.headers ?? {}) }, credentials: init.credentials, bytes: body?.length ?? 0 })
    return fetch(target, { ...init, body, signal: init.signal })
  }
  window.HTMLDialogElement.prototype.showModal ??= function () { this.open = true }
  window.HTMLDialogElement.prototype.close ??= function () { this.open = false }
  window.CSS ??= { escape: value => String(value).replace(/["\\]/g, '\\$&') }
  window.sessionStorage.setItem('potluck-panel-session', session)
  const script = window.document.querySelector('script[nonce]').textContent
  window.eval(script.replace('  start()\n})()', '  Object.assign(window, { __panel: { state, addLocalFiles, newTray, api } })\n  start()\n})()'))
  await vi.waitFor(() => expect(window.document.getElementById('app').hidden).toBe(false), { timeout: 8000 })
  return { window, sent, panel: window.__panel }
}

// 里面要等页面起来（8 秒）、等 21 MB 分三片传完（20 秒），整条用例的上限不能还是默认的 5 秒。
test('the panel sends a large file to object storage in parts, with no credential of ours going there, and gets it back', async t => {
  const fake = await startFakeS3()
  t.onTestFinished(fake.close)
  const objectStore = createObjectStore(fake.config, { partBytes: 8 * MB })
  const kept = new Map()
  const context = { keepObjectFile: async (scope, info) => { kept.set(info.id, { ...info, projectId: scope.project.id }); return { fileId: info.id, fileName: info.name, fileSize: info.size } } }
  // A download route the way the panel's own are made (sendStoredFile), for the file once it is in.
  const route = app => app.get(`${PANEL}/api/test-file`, async (req, res) => {
    const [file] = kept.values()
    await sendStoredFile(req, res, { name: file.name, mime: 'video/mp4', size: file.size, object: { url: options => objectStore.downloadUrl(file.address, options) } }, { 'Content-Type': 'video/mp4', 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}` })
  })
  const f = await openPanelFixture({ people: PEOPLE, objectStore, context, before: route })
  t.onTestFinished(f.close)
  const { session } = await f.webSignIn('li')
  const page = await openPage(t, f, session)
  await vi.waitFor(() => expect(page.panel.state.fileLimits?.largeUploads).toBe(true), { timeout: 8000 })

  const data = Buffer.alloc(21 * MB)
  for (let i = 0; i < data.length; i += 4096) data.writeUInt32BE(i, i)
  const tray = page.panel.newTray(), redraws = []
  page.panel.addLocalFiles(tray, [new page.window.File([data], '季度复盘.mp4', { type: 'video/mp4' })], () => redraws.push(tray.files[0]?.progress))
  await vi.waitFor(() => expect(tray.files[0].state).toBe('ready'), { timeout: 20000 })

  const item = tray.files[0], [file] = kept.values()
  expect(item).toMatchObject({ fileId: file.id, size: 21 * MB })
  expect(file).toMatchObject({ name: '季度复盘.mp4', size: 21 * MB, address: expect.stringMatching(/^s3:\/\/potluck-files-test\/potluck\/test\/projects\//) })
  // Three parts, each a PUT to the bucket with the agreed header only: no token of ours, no cookie.
  const puts = page.sent.filter(r => r.method === 'PUT')
  expect(puts.map(r => r.bytes).sort((a, b) => a - b)).toEqual([5 * MB, 8 * MB, 8 * MB])
  for (const put of puts) {
    expect(put.url.startsWith(`${fake.endpoint}/potluck-files-test/`)).toBe(true)
    expect(put.headers).toEqual({ 'Content-Type': 'application/octet-stream' })
    expect(put.credentials).toBe('omit')
  }
  // Nothing of the file went through 搭伙.
  expect(page.sent.filter(r => r.url.startsWith(f.origin)).every(r => r.bytes < 4096)).toBe(true)
  const key = file.address.slice('s3://potluck-files-test/'.length)
  expect(fake.objects.get(key).data.equals(data)).toBe(true)
  expect(item.progress).toBe(1)

  // Fetching it back: the page asks 搭伙 for the address, then takes the file from the bucket, again without our token.
  const response = await page.panel.api('test-file', { raw: true })
  expect(Buffer.from(await response.arrayBuffer()).equals(data)).toBe(true)
  // The page keeps polling for changes meanwhile, so the fetch from the bucket is found by where it went.
  const asked = page.sent.find(r => r.url.endsWith('/api/test-file')), taken = page.sent.find(r => r.method === 'GET' && r.url.startsWith(`${fake.endpoint}/`))
  expect(asked.headers['X-Potluck-Link']).toBe('1')
  expect(taken.url.startsWith(`${fake.endpoint}/potluck-files-test/${key}?`)).toBe(true)
  expect(taken.headers).toEqual({})
  expect(taken.credentials).toBe('omit')
}, 30_000)

test('without object storage the panel sends a large file to 搭伙 in chunks, where starting it says, and nothing goes elsewhere', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'panel-relay-'))
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const fileStore = createFileStore({ dir, maxBytes: 100 * MB, reserveBytes: 0, chunkBytes: 8 * MB })
  await vi.waitFor(() => expect(fileStore.available()).toBe(true))
  const kept = new Map()
  const context = { keepStoredFile: async (scope, info) => { kept.set(info.id, { ...info, projectId: scope.project.id }); return { fileId: info.id, fileName: info.name, fileSize: info.size } } }
  const f = await openPanelFixture({ people: PEOPLE, fileStore, context })
  t.onTestFinished(f.close)
  const { session } = await f.webSignIn('li')
  const page = await openPage(t, f, session)
  await vi.waitFor(() => expect(page.panel.state.fileLimits?.largeUploads).toBe(true), { timeout: 8000 })

  const data = Buffer.alloc(21 * MB)
  for (let i = 0; i < data.length; i += 4096) data.writeUInt32BE(i, i)
  const tray = page.panel.newTray()
  page.panel.addLocalFiles(tray, [new page.window.File([data], '季度复盘.mp4', { type: 'video/mp4' })], () => {})
  await vi.waitFor(() => expect(tray.files[0].state).toBe('ready'), { timeout: 20000 })
  const [file] = kept.values()
  expect(tray.files[0]).toMatchObject({ fileId: file.id, size: 21 * MB })
  expect(file).toMatchObject({ name: '季度复盘.mp4', size: 21 * MB, projectId: expect.any(String) })
  // Started once; then three chunks to the address the start gave, each with the panel's own credential, nowhere else.
  const started = page.sent.filter(r => r.method === 'POST' && r.url.endsWith('/api/messages/files/uploads'))
  expect(started).toHaveLength(1)
  const chunks = page.sent.filter(r => r.url.includes(`/api/messages/files/uploads/${file.id}/chunks?offset=`))
  expect(chunks.map(r => r.bytes)).toEqual([8 * MB, 8 * MB, 5 * MB])
  expect(chunks.every(r => r.headers.Authorization === `Bearer ${session}`)).toBe(true)
  expect(page.sent.every(r => r.url.startsWith(f.origin))).toBe(true)
  expect((await readFile(join(dir, file.filePath))).equals(data)).toBe(true)
}, 30_000)
