// @vitest-environment node
// The panel's and the Skill's ways of sending a large file straight to object storage (S3-compatible, a stand-in that
// checks the signatures), and of fetching one from there.
import { afterEach, expect, it } from 'vitest'
import express from 'express'
import multer from 'multer'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMemoryPanelStore, registerPanelRoutes } from '../server/panel.mjs'
import { registerProjectSkillRoutes } from '../server/knowledge-base-project-skill-routes.mjs'
import { createMemoryProjectOperationStore, createProjectOperations } from '../server/knowledge-base-project-operations.mjs'
import { createMessages, createMemoryMessageStore } from '../server/messages.mjs'
import { createFileStore, UPGRADE_TEXT } from '../server/file-store.mjs'
import { createObjectStore } from '../server/object-store.mjs'
import { fileMime } from '../server/context-api.mjs'
import { startFakeS3 } from './test/fake-s3.mjs'
import { t } from './test/i18n.mjs'

const personal = { id: 'personal', name: '李四的个人空间', client: '个人空间' }
const cleanups = []
afterEach(async () => { while (cleanups.length) await cleanups.pop()() })
const listen = async app => {
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve))
  cleanups.push(() => new Promise(resolve => server.close(resolve)))
  return `http://127.0.0.1:${server.address().port}`
}
async function storage() {
  const fake = await startFakeS3(); cleanups.push(fake.close)
  const objectStore = createObjectStore(fake.config, { partBytes: 4, maxBytes: 100, mimeOf: fileMime })
  const dir = await mkdtemp(join(tmpdir(), 'zy-objectStore-routes-')); cleanups.push(() => rm(dir, { recursive: true, force: true }))
  const fileStore = createFileStore({ dir, maxBytes: 100, reserveBytes: 0, chunkBytes: 4 })
  for (let i = 0; i < 100 && !fileStore.available(); i++) await new Promise(resolve => setTimeout(resolve, 5))
  return { fake, objectStore, dir, fileStore }
}
const json = async response => { const text = await response.text(); try { return JSON.parse(text) } catch { return text } }
// What the page and the Skill do with what start answers: each part sent to its own address, with the method and the
// headers given for it.
const sendParts = (started, data) => Promise.all(started.parts.map(part => fetch(part.url, { method: part.method, headers: part.headers, body: data.subarray((part.partNumber - 1) * started.partBytes, part.partNumber * started.partBytes) })))

async function panelFixture() {
  const { fake, objectStore, fileStore } = await storage()
  const app = express(), files = new Map(), messages = new Map(), remembered = []
  const user = { id: 'u1', name: '李四' }
  const identity = { findToken: async token => token === 'personal' ? { user, tokenId: 'personal-id' } : null, tokenActive: async (id, tokenId) => id === user.id && tokenId === 'personal-id', getUser: async id => id === user.id ? user : null, listUsers: async () => [] }
  const context = {
    keepObjectFile: async (scope, info) => { files.set(info.id, { ...info, projectId: scope.project.id, by: scope.principal.name }); return { fileId: info.id, fileName: info.name, fileSize: info.size } },
  }
  const stored = fileId => { const saved = files.get(fileId); return saved && { name: saved.name, mime: 'application/pdf', size: saved.size, object: { url: options => objectStore.downloadUrl(saved.address, options) } } }
  const messageApi = {
    async send(_scope, input) { messages.set('m1', input.files[0]); return { id: 'm1', files: input.files } },
    async hasFile(_principal, id, fileId) { if (messages.get(id) !== fileId) throw Object.assign(new Error('missing'), { statusCode: 404 }); return true },
    async file(_principal, id, fileId) {
      if (messages.get(id) !== fileId || !files.has(fileId)) throw Object.assign(new Error('missing'), { statusCode: 404 })
      return stored(fileId)
    },
  }
  // A group's file is fetched through the group routes, the panel's own (registerGroupRoutes with 'human').
  const groups = { remember: async (userId, fileId) => { remembered.push([userId, fileId]) }, file: async (_me, _gid, fileId) => stored(fileId) ?? Promise.reject(Object.assign(new Error('missing'), { statusCode: 404 })) }
  registerPanelRoutes(app, {
    store: createMemoryPanelStore(), identity, policy: { accessible: async () => [{ project: personal, role: 'owner', sources: [{ type: 'direct' }] }] },
    context, messages: messageApi, groups, publicBase: () => 'http://127.0.0.1/api',
    scopeFor: async (project, principal) => ({ project, principal, config: {} }), fileStore, objectStore, fileMeta: async () => null, log: () => {},
  })
  const origin = await listen(app), base = `${origin}/api/kb-projects/panel/skill-api`
  // A page that reads Chinese unless a test says otherwise: the words these tests check are the Chinese ones (docs/i18n.md).
  const call = async (method, path, { token, body, headers = {} } = {}) => {
    const response = await fetch(base + path, { method, redirect: 'manual', headers: { 'Accept-Language': 'zh-CN', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) })
    return { response, data: await json(response) }
  }
  const ticket = (await call('POST', '/ticket', { token: 'personal' })).data.url.split('#t=')[1]
  const token = (await call('POST', '/session', { body: { ticket } })).data.token
  return { fake, objectStore, fileStore, base, call, token, files, remembered }
}

it('the panel sends a large file straight to object storage and gets it back by a signed address', async () => {
  const f = await panelFixture()
  const { call, token } = f
  let result = await call('GET', '/api/messages/files/limits', { token })
  expect(result.data).toEqual({ maxBytes: 100, singleMaxBytes: 50 * 1024 * 1024, largeUploads: true, largeFrom: 20 * 1024 * 1024 })
  // The page may talk to the bucket, and only to it besides 搭伙.
  const page = await fetch(`${f.base}/app`)
  expect(page.headers.get('content-security-policy')).toContain(`connect-src 'self' ${f.fake.endpoint};`)
  const data = Buffer.from('abcdefghij')
  // Starting it says how it goes up: straight to the bucket, an address, a method and headers per part. Nothing of it
  // is written to the disk.
  const started = (await call('POST', '/api/messages/files/uploads', { token, body: { fileName: '方案/终版.pdf', size: data.length } })).data
  expect(started).toMatchObject({ transport: 'direct', partCount: 3, partBytes: 4 })
  expect(started.parts.map(part => part.method)).toEqual(['PUT', 'PUT', 'PUT'])
  expect(started.parts.every(part => part.url.startsWith(`${f.fake.endpoint}/potluck-files-test/potluck/test/projects/personal/`))).toBe(true)
  expect(await f.fileStore.countActive({ ownerKind: 'user', ownerId: 'u1', projectId: 'personal' })).toBe(0)
  result = await call('POST', '/api/messages/files/direct-uploads/complete', { token, body: { ticket: started.ticket } })
  expect(result.response.status).toBe(409)
  expect(result.data).toEqual({ error: '文件还没传完', code: 'UPLOAD_INCOMPLETE', missing: [1, 2, 3] })
  // The same in English: the words change, the code and what it carries do not.
  result = await call('POST', '/api/messages/files/direct-uploads/complete', { token, body: { ticket: started.ticket }, headers: { 'Accept-Language': 'en' } })
  expect(result.data).toEqual({ error: "The file hasn't been fully uploaded yet.", code: 'UPLOAD_INCOMPLETE', missing: [1, 2, 3] })
  expect((await sendParts(started, data)).map(r => r.status)).toEqual([200, 200, 200])
  result = await call('POST', '/api/messages/files/direct-uploads/complete', { token, body: { ticket: started.ticket } })
  expect(result.response.status).toBe(200)
  const file = result.data
  expect(file).toMatchObject({ fileName: '方案 终版.pdf', fileSize: 10 })
  expect(f.files.get(file.fileId)).toMatchObject({ projectId: 'personal', by: '李四', address: expect.stringMatching(/^s3:\/\/potluck-files-test\/potluck\/test\/projects\//) })
  expect(f.remembered).toEqual([['u1', file.fileId]])
  expect((await call('POST', '/api/messages', { token, body: { to: 'u2', body: '附件', files: [file.fileId] } })).response.status).toBe(200)

  // The page asks for the address, then fetches the file from the bucket itself.
  result = await call('GET', `/api/messages/m1/files/${file.fileId}`, { token, headers: { 'X-Potluck-Link': '1' } })
  expect(result.response.status).toBe(200)
  expect(result.response.headers.get('x-potluck-file-link')).toBe('1')
  expect(result.response.headers.get('cache-control')).toBe('no-store')
  expect(result.data).toMatchObject({ name: '方案 终版.pdf', size: 10, mime: 'application/pdf' })
  const fetched = await fetch(result.data.url)
  expect(await fetched.text()).toBe('abcdefghij')
  expect(fetched.headers.get('content-disposition')).toBe(`attachment; filename*=UTF-8''${encodeURIComponent('方案 终版.pdf')}`)
  // Asked with the credential but not for the address (a page from before, never reloaded): told to reload, in the
  // panel's own words, and no address to follow with the credential along.
  result = await call('GET', `/api/messages/m1/files/${file.fileId}`, { token })
  expect(result.response.status).toBe(409)
  expect(result.response.headers.get('location')).toBeNull()
  expect(result.data).toEqual({ error: t('zh-CN', UPGRADE_TEXT.panelDownload), code: 'CLIENT_UPGRADE_REQUIRED' })
  expect(result.data.error).toBe('这个文件存在对象存储里，请刷新页面后再下载')
  // An English page is told the same in English.
  result = await call('GET', `/api/messages/m1/files/${file.fileId}`, { token, headers: { 'Accept-Language': 'en' } })
  expect(result.data).toEqual({ error: 'This file is kept in object storage. Please refresh the page, then download it again.', code: 'CLIENT_UPGRADE_REQUIRED' })
  // A group's file the same way.
  result = await call('GET', `/api/groups/g1/files/${file.fileId}`, { token, headers: { 'X-Potluck-Link': '1' } })
  expect(result.response.headers.get('x-potluck-file-link')).toBe('1')
  expect(await (await fetch(result.data.url)).text()).toBe('abcdefghij')
  result = await call('GET', `/api/groups/g1/files/${file.fileId}`, { token })
  expect(result.response.status).toBe(409)
  expect(result.response.headers.get('location')).toBeNull()
  expect(result.data).toEqual({ error: t('zh-CN', UPGRADE_TEXT.panelDownload), code: 'CLIENT_UPGRADE_REQUIRED' })
  // Opening it in a tab, which carries no credential: the view link sends the tab there, to be shown inline.
  const view = (await call('POST', `/api/messages/m1/files/${file.fileId}/view`, { token })).data
  const tab = await fetch(`${new URL(f.base).origin}${new URL(view.url).pathname}${new URL(view.url).search}`, { redirect: 'manual' })
  expect(tab.status).toBe(302)
  expect(tab.headers.get('location')).toBe(new URL(tab.headers.get('location')).href)
  expect(tab.headers.get('location').startsWith(`${f.fake.endpoint}/potluck-files-test/potluck/test/projects/personal/`)).toBe(true)
  const shown = await fetch(tab.headers.get('location'))
  expect(shown.headers.get('content-disposition')).toMatch(/^inline;/)
  expect(shown.headers.get('content-type')).toBe('application/pdf')
})

async function skillFixture({ project = personal, role = 'member' } = {}) {
  const { fake, objectStore, dir, fileStore } = await storage()
  // importEnds: how each import ends, in turn (an error to throw, or an answer); past them, answered from its record.
  const app = express(), saved = new Map(), imports = [], importEnds = []
  // Its role may change while an upload is under way (principal.role).
  const principal = { kind: 'user', id: 'u1', name: '李四', role }
  const scope = { project, principal, config: {} }
  const access = {
    authenticate: async () => scope, resolve: async () => scope, assertCurrent: async () => {}, publicScope: value => value,
    requireWrite: () => { if (principal.role === 'viewer') throw Object.assign(new Error('只读成员不能写入'), { statusCode: 403 }) },
  }
  const context = {
    keepObjectFile: async (s, info) => { saved.set(info.id, { ...info, projectId: s.project.id }); return { fileId: info.id, fileName: info.name, fileSize: info.size } },
    keepStoredFile: async (s, info) => { saved.set(info.id, { ...info, storage: 'fs', projectId: s.project.id }); return { fileId: info.id, fileName: info.name, fileSize: info.size } },
    importUploadFrom: () => 50,
    startImportUpload: async (s, input) => { imports.push(input); return objectStore.startUpload({ owner: { ownerKind: s.principal.kind, ownerId: s.principal.id, projectId: s.project.id }, purpose: 'import', name: input.fileName, size: input.size }) },
    file: async (_s, id) => { const row = saved.get(id); return { name: row.name, mime: 'video/mp4', size: row.size, object: { url: options => objectStore.downloadUrl(row.address, options) } } },
    // What import itself does with a ticket is in context-import-object.test.mjs; here only how it ends.
    import: async () => { const end = importEnds.shift(); if (end instanceof Error) throw end; return end ?? { uri: 'viking://imported', replayed: true } },
  }
  const people = [principal, { id: 'u2', name: '赵六' }]
  const messages = createMessages({ store: createMemoryMessageStore(), identity: { getUser: async id => people.find(p => p.id === id) ?? null, listUsers: async ({ q }) => people.filter(p => p.name === q || p.id === q) },
    keptFile: async (_s, id) => { const file = saved.get(id); if (!file) throw Object.assign(new Error('附件不存在，请重新上传'), { statusCode: 404 }); return { fileId: id, fileName: file.name, fileSize: file.size } },
    openFile: async id => context.file(scope, id) })
  // A group's file goes through the group routes, the Skill's own (registerGroupRoutes with 'agent').
  const groups = { remember: async () => {}, file: async (_me, _gid, fileId) => context.file(scope, fileId) }
  registerProjectSkillRoutes(app, { access, context, messages, groups, fileStore, objectStore, upload: multer({ dest: dir, limits: { files: 1 } }).single('file'), operations: createProjectOperations(createMemoryProjectOperationStore()), resources: { list: async () => ({ nodes: [] }) } })
  const base = `${await listen(app)}/api/kb-projects/p/skill-api`
  // A command line on a system that reads Chinese, which says so with Accept-Language (docs/i18n.md).
  const call = async (method, path, { body, bytes, headers = {} } = {}) => {
    const response = await fetch(base + path, { method, redirect: 'manual', headers: { Authorization: 'Bearer skill', 'Accept-Language': 'zh-CN', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(bytes ? { 'Content-Type': 'application/octet-stream' } : {}), ...headers }, body: bytes ?? (body === undefined ? undefined : JSON.stringify(body)) })
    return { response, data: await json(response) }
  }
  return { fake, objectStore, call, saved, imports, importEnds, fileStore, principal }
}

it('an upload begun the old way, through the disk, before object storage was switched on still finishes', async () => {
  const f = await skillFixture()
  // Started by an older Skill before this release: its record is already on the disk.
  const started = await f.fileStore.start({ ownerKind: 'user', ownerId: 'u1', projectId: 'personal' }, '旧版传了一半.bin', 6)
  let result = await f.call('POST', `/context/messages/files/uploads/${started.uploadId}/chunks?offset=0`, { bytes: Buffer.from('abc') })
  expect(result.data).toEqual({ offset: 3 })
  expect((await f.call('GET', `/context/messages/files/uploads/${started.uploadId}`)).data).toMatchObject({ offset: 3, size: 6 })
  await f.call('POST', `/context/messages/files/uploads/${started.uploadId}/chunks?offset=3`, { bytes: Buffer.from('def') })
  result = await f.call('POST', `/context/messages/files/uploads/${started.uploadId}/complete`, { body: {} })
  expect(result.response.status).toBe(200)
  expect(result.data).toMatchObject({ fileId: started.uploadId, fileName: '旧版传了一半.bin', fileSize: 6 })
  expect(f.saved.get(started.uploadId)).toMatchObject({ storage: 'fs', projectId: 'personal' })
  // A new one goes straight to the bucket now; nothing is begun on the disk for it.
  expect(f.fake.requests.length).toBe(0)
  result = await f.call('POST', '/context/messages/files/uploads', { body: { fileName: '新的.bin', size: 6 } })
  expect(result.data).toMatchObject({ transport: 'direct', partCount: 2 })
  expect(f.fake.uploads.size).toBe(1)
  expect(await f.fileStore.countActive({ ownerKind: 'user', ownerId: 'u1', projectId: 'personal' })).toBe(0)
})

it('the Skill sends a large file for a message straight to object storage, from its own space only', async () => {
  const f = await skillFixture()
  let result = await f.call('GET', '/context/messages/files/limits')
  expect(result.data).toEqual({ maxBytes: 100, singleMaxBytes: 50 * 1024 * 1024, largeUploads: true, largeFrom: 20 * 1024 * 1024, importDirectFrom: 50 })
  // Starting a file for a message the way every large one starts: the answer says it goes straight to the bucket.
  result = await f.call('POST', '/context/messages/files/uploads', { body: { fileName: 'a.bin', size: 6 } })
  expect(result.response.status).toBe(200)
  expect(result.data).toMatchObject({ transport: 'direct', partCount: 2 })
  expect((await f.call('POST', '/context/files/direct-uploads/abort', { body: { ticket: result.data.ticket } })).data).toEqual({ aborted: true })

  const data = Buffer.from('0123456789')
  result = await f.call('POST', '/context/files/direct-uploads', { body: { fileName: 'demo.mp4', size: 10 } })
  expect(result.response.status).toBe(200)
  const started = result.data
  expect(started).toMatchObject({ transport: 'direct', partCount: 3 })
  // An address that ran out is asked for again with the ticket.
  result = await f.call('POST', '/context/files/direct-uploads/parts', { body: { ticket: started.ticket, parts: [2] } })
  expect(result.data.parts.map(p => p.partNumber)).toEqual([2])
  await sendParts(started, data)
  result = await f.call('POST', '/context/files/direct-uploads/complete', { body: { ticket: started.ticket } })
  expect(result.data).toMatchObject({ fileName: 'demo.mp4', fileSize: 10 })
  const fileId = result.data.fileId
  expect([...f.saved.values()].map(file => file.projectId)).toEqual(['personal'])
  const sent = await f.call('POST', '/context/messages', { body: { to: '赵六', body: '录像', files: [fileId] } })
  expect(sent.data.attachments.map(a => a.fileName)).toEqual(['demo.mp4'])
  // The current Skill asks for the address. An older one, or any script with the token, is told to update and given no
  // address: urllib follows a redirect with every header it was given, the token too, to the bucket.
  result = await f.call('GET', `/context/files/${fileId}`, { headers: { 'X-Potluck-Link': '1' } })
  expect(result.response.headers.get('x-potluck-file-link')).toBe('1')
  expect(await (await fetch(result.data.url)).text()).toBe('0123456789')
  result = await f.call('GET', `/context/files/${fileId}`)
  expect(result.response.status).toBe(409)
  expect(result.response.headers.get('location')).toBeNull()
  expect(result.data).toEqual({ error: t('zh-CN', UPGRADE_TEXT.download), code: 'CLIENT_UPGRADE_REQUIRED' })
  expect(result.data.error).toBe('这个文件存在对象存储里，这个版本的搭伙 Skill 下载不了：先运行 python scripts/potluck.py update 更新，再下载')
  // A command line on an English system is told the same in English.
  result = await f.call('GET', `/context/files/${fileId}`, { headers: { 'Accept-Language': 'en-US' } })
  expect(result.data).toEqual({ error: "This file is kept in object storage, which this version of the Potluck Skill can't download from. Run python scripts/potluck.py update first, then download it again.", code: 'CLIENT_UPGRADE_REQUIRED' })
  // A file of a message the same way, and a group's, in the Skill's words.
  result = await f.call('GET', `/context/messages/${sent.data.id}/files/${fileId}`, { headers: { 'X-Potluck-Link': '1' } })
  expect(result.response.headers.get('x-potluck-file-link')).toBe('1')
  expect(await (await fetch(result.data.url)).text()).toBe('0123456789')
  result = await f.call('GET', `/context/messages/${sent.data.id}/files/${fileId}`)
  expect(result.response.status).toBe(409)
  expect(result.response.headers.get('location')).toBeNull()
  expect(result.data).toEqual({ error: t('zh-CN', UPGRADE_TEXT.download), code: 'CLIENT_UPGRADE_REQUIRED' })
  result = await f.call('GET', `/context/groups/g1/files/${fileId}`, { headers: { 'X-Potluck-Link': '1' } })
  expect(result.response.headers.get('x-potluck-file-link')).toBe('1')
  expect(await (await fetch(result.data.url)).text()).toBe('0123456789')
  result = await f.call('GET', `/context/groups/g1/files/${fileId}`)
  expect(result.response.status).toBe(409)
  expect(result.response.headers.get('location')).toBeNull()
  expect(result.data).toEqual({ error: t('zh-CN', UPGRADE_TEXT.download), code: 'CLIENT_UPGRADE_REQUIRED' })
  // An upload for an import is finished by import itself, not here.
  const forImport = (await f.call('POST', '/context/files/direct-uploads', { body: { fileName: '发布会.mp4', size: 60, purpose: 'import' } })).data
  result = await f.call('POST', '/context/files/direct-uploads/complete', { body: { ticket: forImport.ticket } })
  expect(result.response.status).toBe(400)
  expect(result.data).toEqual({ error: '这个文件是为导入传的，要随 import 一起交', code: 'UPLOAD_PURPOSE' })
  // Aborted: what went up is taken away.
  expect((await f.call('POST', '/context/files/direct-uploads/abort', { body: { ticket: forImport.ticket } })).data).toEqual({ aborted: true })
  expect(f.fake.uploads.size).toBe(0)
})

it('refuses a message file from a work project or a read-only member, and hands imports to the import rules', async () => {
  const work = await skillFixture({ project: { id: 'p1', name: '北山酒店', client: '北山' } })
  let result = await work.call('POST', '/context/files/direct-uploads', { body: { fileName: 'a.bin', size: 3 } })
  expect(result.response.status).toBe(409)
  expect(result.data.code).toBe('PERSONAL_SPACE_REQUIRED')
  expect(work.fake.uploads.size).toBe(0)
  // A large original for an import is the project's: from the work project, under the import's own rules.
  result = await work.call('POST', '/context/files/direct-uploads', { body: { fileName: '发布会.mp4', size: 60, purpose: 'import' } })
  expect(result.response.status).toBe(200)
  expect(work.imports).toEqual([{ fileName: '发布会.mp4', size: 60 }])
  result = await work.call('POST', '/context/files/direct-uploads', { body: { fileName: 'a.bin', size: 3, purpose: 'other' } })
  expect(result.data.error).toBe('purpose 只能是 message 或 import')
  result = await work.call('POST', '/context/files/direct-uploads', { body: { fileName: 'a.bin', size: 3, extra: 1 } })
  expect(result.data.error).toBe('请求包含不支持的字段')

  const viewer = await skillFixture({ role: 'viewer' })
  result = await viewer.call('POST', '/context/files/direct-uploads', { body: { fileName: 'a.bin', size: 3 } })
  expect(result.response.status).toBe(403)
  expect(viewer.fake.uploads.size).toBe(0)
})

it('lets one person have ten large files under way at once, from the panel and from the Skill alike', async () => {
  // The panel: the eleventh is refused the way the uploads through the disk were, and nothing is begun for it.
  const f = await panelFixture()
  const start = () => f.call('POST', '/api/messages/files/uploads', { token: f.token, body: { fileName: 'a.bin', size: 3 } })
  const tickets = []
  for (let i = 0; i < 10; i++) tickets.push((await start()).data.ticket)
  let result = await start()
  expect(result.response.status).toBe(429)
  expect(result.data).toEqual({ error: '同时在传的文件太多，请等前面的传完', code: 'UPLOAD_TOO_MANY' })
  expect(f.fake.uploads.size).toBe(10)
  // One called off: room for one more, and no more than that.
  await f.call('POST', '/api/messages/files/direct-uploads/abort', { token: f.token, body: { ticket: tickets[0] } })
  expect((await start()).response.status).toBe(200)
  expect((await start()).response.status).toBe(429)

  // The Skill: files for messages and for imports count together; one finished makes room as well.
  const s = await skillFixture()
  const started = []
  for (let i = 0; i < 10; i++) started.push((await s.call('POST', '/context/files/direct-uploads', { body: i < 5 ? { fileName: 'a.bin', size: 3 } : { fileName: '发布会.mp4', size: 60, purpose: 'import' } })).data)
  result = await s.call('POST', '/context/files/direct-uploads', { body: { fileName: 'a.bin', size: 3 } })
  expect(result.response.status).toBe(429)
  expect(result.data).toEqual({ error: '同时在传的文件太多，请等前面的传完', code: 'UPLOAD_TOO_MANY' })
  result = await s.call('POST', '/context/files/direct-uploads', { body: { fileName: '发布会.mp4', size: 60, purpose: 'import' } })
  expect(result.response.status).toBe(429)
  expect(s.fake.uploads.size).toBe(10)
  await sendParts(started[0], Buffer.from('abc'))
  expect((await s.call('POST', '/context/files/direct-uploads/complete', { body: { ticket: started[0].ticket } })).response.status).toBe(200)
  expect((await s.call('POST', '/context/files/direct-uploads', { body: { fileName: 'a.bin', size: 3 } })).response.status).toBe(200)
})

it('gives an import\'s upload its place back once the import is over, however it ended, and calls it off when refused as read-only', async () => {
  const s = await skillFixture({ project: { id: 'p1', name: '北山酒店', client: '北山' } })
  const startImport = () => s.call('POST', '/context/files/direct-uploads', { body: { fileName: '发布会.mp4', size: 60, purpose: 'import' } })
  const tickets = []
  for (let i = 0; i < 10; i++) tickets.push((await startImport()).data.ticket)
  expect((await startImport()).response.status).toBe(429)
  const fields = ticket => ({ title: '发布会录像', type: '原料', author: '李四', summary: '发布会全程', file: { upload: ticket } })
  // Answered from the record of an earlier push of the same file: the new upload went unused (import itself calls it off
  // then, where the record kept another original: context-import-object.test.mjs).
  let result = await s.call('POST', '/context/import', { body: fields(tickets[0]) })
  expect(result.data).toEqual({ uri: 'viking://imported', replayed: true })
  // Refused while another push of it is being written, and for its fields by import itself.
  s.importEnds.push(Object.assign(new Error('同一份内容正在写入，请稍后再推一次'), { statusCode: 409, code: 'IMPORT_IN_PROGRESS' }))
  result = await s.call('POST', '/context/import', { body: fields(tickets[1]) })
  expect(result.response.status).toBe(409)
  expect(result.data.code).toBe('IMPORT_IN_PROGRESS')
  s.importEnds.push(Object.assign(new Error('title 必须为 1–120 字，不能含斜杠、换行或控制字符'), { statusCode: 400 }))
  expect((await s.call('POST', '/context/import', { body: fields(tickets[2]) })).response.status).toBe(400)
  // Refused before import is asked at all: a field the route does not take, a member made read-only meanwhile.
  result = await s.call('POST', '/context/import', { body: { ...fields(tickets[3]), extra: 1 } })
  expect(result.response.status).toBe(400)
  expect(result.data.error).toBe('请求包含不支持的字段')
  s.principal.role = 'viewer'
  expect((await s.call('POST', '/context/import', { body: fields(tickets[4]) })).response.status).toBe(403)
  s.principal.role = 'member'
  // Five places back, no more: the other five are still under way.
  for (let i = 0; i < 5; i++) expect((await startImport()).response.status).toBe(200)
  expect((await startImport()).response.status).toBe(429)
  // Refused as read-only, the upload can be of no more use here and is called off; the rest are only no longer counted.
  expect(s.fake.uploads.size).toBe(14)
  const owner = { ownerKind: 'user', ownerId: 'u1', projectId: 'p1' }
  await expect(s.objectStore.finishUpload(tickets[4], owner, 'import')).rejects.toMatchObject({ statusCode: 404, code: 'UPLOAD_EXPIRED' })
  // Refused while another push was being written or for its fields: the same import may still come with the ticket.
  // Its parts are signed again, sent, and the upload is put together.
  const data = Buffer.alloc(60, 9)
  for (const ticket of tickets.slice(1, 4)) {
    result = await s.call('POST', '/context/files/direct-uploads/parts', { body: { ticket } })
    expect(result.response.status).toBe(200)
    expect((await sendParts({ parts: result.data.parts, partBytes: 4 }, data)).map(r => r.status)).toEqual(Array(15).fill(200))
    expect(await s.objectStore.finishUpload(ticket, owner, 'import')).toMatchObject({ name: '发布会.mp4', size: 60 })
  }

  // A file for a message named in an import is not the import's to give back, and nonsense is passed over.
  const own = await skillFixture()
  const forMessage = []
  for (let i = 0; i < 10; i++) forMessage.push((await own.call('POST', '/context/files/direct-uploads', { body: { fileName: 'a.bin', size: 3 } })).data.ticket)
  own.importEnds.push(Object.assign(new Error('这个文件是为消息传的，不能拿来导入'), { statusCode: 400, code: 'UPLOAD_PURPOSE' }))
  expect((await own.call('POST', '/context/import', { body: fields(forMessage[0]) })).response.status).toBe(400)
  expect((await own.call('POST', '/context/import', { body: fields('nonsense') })).response.status).toBe(200)
  expect((await own.call('POST', '/context/files/direct-uploads', { body: { fileName: 'a.bin', size: 3 } })).response.status).toBe(429)
})

it('signs more parts on the rights the upload\'s purpose needs, as when it was begun', async () => {
  // An import begun by a member of a work project: more parts while a member, none once made read-only.
  const work = await skillFixture({ project: { id: 'p1', name: '北山酒店', client: '北山' } })
  const forImport = (await work.call('POST', '/context/files/direct-uploads', { body: { fileName: '发布会.mp4', size: 60, purpose: 'import' } })).data
  let result = await work.call('POST', '/context/files/direct-uploads/parts', { body: { ticket: forImport.ticket, parts: [2] } })
  expect(result.response.status).toBe(200)
  expect(result.data.parts.map(p => p.partNumber)).toEqual([2])
  work.principal.role = 'viewer'
  result = await work.call('POST', '/context/files/direct-uploads/parts', { body: { ticket: forImport.ticket, parts: [2] } })
  expect(result.response.status).toBe(403)
  expect(result.data).toEqual({ error: '只读成员不能写入' })
  // A file for a message, by the messages' rules: the same.
  const own = await skillFixture()
  const forMessage = (await own.call('POST', '/context/files/direct-uploads', { body: { fileName: 'a.bin', size: 10 } })).data
  own.principal.role = 'viewer'
  result = await own.call('POST', '/context/files/direct-uploads/parts', { body: { ticket: forMessage.ticket, parts: [1] } })
  expect(result.response.status).toBe(403)
  expect(result.data).toEqual({ error: '只读成员不能写入' })
  // The panel only ever sends files for messages, and signs no more parts for anything else.
  const panel = await panelFixture()
  const mine = (await panel.call('POST', '/api/messages/files/uploads', { token: panel.token, body: { fileName: 'a.bin', size: 10 } })).data
  result = await panel.call('POST', '/api/messages/files/direct-uploads/parts', { token: panel.token, body: { ticket: mine.ticket, parts: [3] } })
  expect(result.data.parts.map(p => p.partNumber)).toEqual([3])
  const imported = await panel.objectStore.startUpload({ owner: { ownerKind: 'user', ownerId: 'u1', projectId: 'personal' }, purpose: 'import', name: '发布会.mp4', size: 60 })
  result = await panel.call('POST', '/api/messages/files/direct-uploads/parts', { token: panel.token, body: { ticket: imported.ticket, parts: [1] } })
  expect(result.response.status).toBe(400)
  expect(result.data).toEqual({ error: '这个文件是为导入传的，要随 import 一起交', code: 'UPLOAD_PURPOSE' })
})
