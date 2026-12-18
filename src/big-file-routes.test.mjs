// @vitest-environment node
import { afterEach, expect, it } from 'vitest'
import express from 'express'
import multer from 'multer'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFileStore } from '../server/file-store.mjs'
import { createMemoryPanelStore, registerPanelRoutes } from '../server/panel.mjs'
import { registerProjectSkillRoutes } from '../server/knowledge-base-project-skill-routes.mjs'
import { createMemoryProjectOperationStore, createProjectOperations } from '../server/knowledge-base-project-operations.mjs'
import { createMessages, createMemoryMessageStore } from '../server/messages.mjs'

const waitReady = async store => { for (let i = 0; i < 100 && !store.available(); i++) await new Promise(resolve => setTimeout(resolve, 5)) }
const project = { id: 'personal', name: '李四的个人空间', client: '个人空间' }

async function panelFixture({ fileStoreEnabled = true } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'zy-panel-files-'))
  const fileStore = fileStoreEnabled ? createFileStore({ dir, maxBytes: 100, reserveBytes: 0, chunkBytes: 4 }) : null
  if (fileStore) await waitReady(fileStore)
  const app = express(), panelStore = createMemoryPanelStore(), files = new Map(), messages = new Map()
  const user = { id: 'u1', name: '李四' }
  const other = { id: 'u2', name: '王五' }
  const identity = {
    findToken: async token => token === 'personal' ? { user, tokenId: 'one' } : token === 'personal2' ? { user: other, tokenId: 'two' } : null,
    tokenActive: async (id, tokenId) => id === user.id && tokenId === 'one' || id === other.id && tokenId === 'two',
    getUser: async id => id === user.id ? user : id === other.id ? other : null,
    listUsers: async () => [other],
  }
  const scope = principal => ({ project, principal, config: {} })
  const policy = { accessible: async () => [{ project, role: 'owner', sources: [{ type: 'direct' }] }] }
  const context = {
    keepStoredFile: async (_scope, info) => {
      const fileId = info.id
      files.set(fileId, { ...info, fileId })
      return { fileId, fileName: info.name, fileSize: info.size }
    },
  }
  const messageApi = {
    async send(_scope, input) { const id = 'm1'; messages.set(id, input.files[0]); return { id, files: input.files } },
    async hasFile(_principal, id, fileId) { if (messages.get(id) !== fileId) throw Object.assign(new Error('missing'), { statusCode: 404 }); return true },
    async file(_principal, id, fileId) {
      if (messages.get(id) !== fileId || !files.has(fileId)) throw Object.assign(new Error('missing'), { statusCode: 404 })
      const saved = files.get(fileId), stored = await fileStore.open(saved.filePath)
      return { name: saved.name, mime: 'application/octet-stream', size: stored.size, path: stored.path }
    },
  }
  registerPanelRoutes(app, {
    store: panelStore, identity, policy, context, messages: messageApi, publicBase: () => 'http://127.0.0.1/api',
    scopeFor: async (_project, principal) => scope(principal), fileStore,
    fileMeta: async fileId => { const file = files.get(fileId); return file && { fileId, fileName: file.name, fileSize: file.size } },
    log: () => {},
  })
  const server = app.listen(0, '127.0.0.1')
  await new Promise(resolve => server.once('listening', resolve))
  const base = `http://127.0.0.1:${server.address().port}/api/kb-projects/panel/skill-api`
  // A panel that reads Chinese unless a test says otherwise: the words these tests check are the Chinese ones (docs/i18n.md).
  const call = async (method, path, { token, body, bytes, range, language = 'zh-CN' } = {}) => {
    const headers = { 'Accept-Language': language, ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(bytes ? { 'Content-Type': 'application/octet-stream' } : {}), ...(range ? { Range: range } : {}) }
    const response = await fetch(base + path, { method, headers, body: bytes ?? (body === undefined ? undefined : JSON.stringify(body)) })
    const text = await response.text()
    let data
    try { data = JSON.parse(text) } catch { data = text }
    return { response, data }
  }
  const close = () => new Promise(resolve => server.close(resolve))
  return { base, call, close, user }
}

async function skillFixture({ readOnly = false, project: home = project } = {}) {
  const project = home
  const dir = await mkdtemp(join(tmpdir(), 'zy-skill-files-'))
  const fileStore = createFileStore({ dir, maxBytes: 100, reserveBytes: 0, chunkBytes: 4 })
  await waitReady(fileStore)
  const app = express(), saved = new Map(), writeCalls = []
  const principal = { kind: 'user', id: 'u1', name: '李四', role: readOnly ? 'viewer' : 'member' }
  const scope = { project, principal, config: {} }
  const access = {
    authenticate: async () => scope,
    resolve: async () => scope,
    assertCurrent: async () => {},
    publicScope: value => value,
    requireWrite: value => { writeCalls.push(value); if (readOnly) throw Object.assign(new Error('只读成员不能写入'), { statusCode: 403 }) },
  }
  const context = {
    keepStoredFile: async (scope, info) => {
      const fileId = info.id
      saved.set(fileId, { ...info, fileId, projectId: scope.project.id })
      return { fileId, fileName: info.name, fileSize: info.size }
    },
    keepFile: async (scope, upload) => {
      const fileId = String(saved.size + 1).padStart(32, 'a')
      saved.set(fileId, { name: upload.name, fileId, projectId: scope.project.id })
      return { fileId, fileName: upload.name, fileSize: upload.size }
    },
  }
  const people = [principal, { id: 'u2', name: '赵六' }]
  const messages = createMessages({ store: createMemoryMessageStore(), identity: { getUser: async id => people.find(p => p.id === id) ?? null, listUsers: async ({ q }) => people.filter(p => p.name === q || p.id === q) },
    keptFile: async (scope, id) => { const file = saved.get(id); if (!file || file.projectId !== scope.project.id) throw Object.assign(new Error('附件不存在，请重新上传'), { statusCode: 404 }); return { fileId: id, fileName: file.name, fileSize: 1 } } })
  registerProjectSkillRoutes(app, { access, context, messages, fileStore, upload: multer({ dest: dir, limits: { files: 1 } }).single('file'), operations: createProjectOperations(createMemoryProjectOperationStore()), resources: { list: async () => ({ nodes: [] }) } })
  const server = app.listen(0, '127.0.0.1')
  await new Promise(resolve => server.once('listening', resolve))
  const base = `http://127.0.0.1:${server.address().port}/api/kb-projects/p/skill-api`
  const call = async (method, path, { body, bytes } = {}) => {
    // A command line that speaks Chinese: the refusals these cases check are the Chinese words (docs/i18n.md).
    const headers = { Authorization: 'Bearer skill', 'Accept-Language': 'zh-CN', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(bytes ? { 'Content-Type': 'application/octet-stream' } : {}) }
    const response = await fetch(base + path, { method, headers, body: bytes ?? (body === undefined ? undefined : JSON.stringify(body)) })
    return { response, data: await response.json() }
  }
  const upload = async (name, data) => {
    const form = new FormData()
    form.append('meta', JSON.stringify({ fileName: name }))
    form.append('file', new Blob([data]), 'upload.txt')
    const response = await fetch(base + '/context/messages/files', { method: 'POST', headers: { Authorization: 'Bearer skill', 'Accept-Language': 'zh-CN' }, body: form })
    return { response, data: await response.json() }
  }
  return { call, upload, saved, close: () => new Promise(resolve => server.close(resolve)), writeCalls }
}

const servers = []
afterEach(async () => { while (servers.length) await servers.pop()() })

it('panel chunk uploads are resumable, attachable, downloadable, and view links preserve headers', async () => {
  const fixture = await panelFixture(); servers.push(fixture.close)
  const { call } = fixture
  let result = await call('POST', '/ticket', { token: 'personal' })
  const ticket = result.data.url.split('#t=')[1]
  result = await call('POST', '/session', { body: { ticket } })
  const token = result.data.token
  result = await call('GET', '/api/messages/files/limits', { token })
  expect(result.data).toEqual({ maxBytes: 100, singleMaxBytes: 50 * 1024 * 1024, largeUploads: true, largeFrom: 20 * 1024 * 1024 })
  // Without object storage, starting a large file says it goes through 搭子 onto its disk, and where to.
  result = await call('POST', '/api/messages/files/uploads', { token, body: { fileName: 'note.md', size: 6 } })
  const { uploadId } = result.data
  expect(result.data).toEqual({ transport: 'relay', uploadId, size: 6, offset: 0, chunkBytes: 4, sha256: true, uploadPath: `messages/files/uploads/${uploadId}` })
  result = await call('POST', `/api/messages/files/uploads/${uploadId}/chunks?offset=1`, { token, bytes: Buffer.from('ab') })
  expect(result.response.status).toBe(409)
  expect(result.data).toMatchObject({ error: '分片位置不对', code: 'UPLOAD_OFFSET_WRONG', offset: 0 })
  // In English the same refusal, with the same code and offset.
  result = await call('POST', `/api/messages/files/uploads/${uploadId}/chunks?offset=1`, { token, bytes: Buffer.from('ab'), language: 'en' })
  expect(result.data).toEqual({ error: "This chunk doesn't start where the upload has got to.", code: 'UPLOAD_OFFSET_WRONG', offset: 0 })
  await call('POST', `/api/messages/files/uploads/${uploadId}/chunks?offset=0`, { token, bytes: Buffer.from('abc') })
  await call('POST', `/api/messages/files/uploads/${uploadId}/chunks?offset=3`, { token, bytes: Buffer.from('def') })
  result = await call('POST', `/api/messages/files/uploads/${uploadId}/complete`, { token, body: {} })
  const file = result.data
  expect(file.fileId).toBe(uploadId)
  expect(file.fileName).toBe('note.md')
  expect((await call('POST', `/api/messages/files/uploads/${uploadId}/complete`, { token, body: {} })).data).toEqual(file)
  result = await call('POST', '/api/messages', { token, body: { to: 'u2', body: '附件', files: [file.fileId] } })
  expect(result.response.status).toBe(200)
  const messageId = result.data.id
  const fullDownloadResponse = await fetch(`${fixture.base}/api/messages/${messageId}/files/${file.fileId}`, { headers: { Authorization: `Bearer ${token}` } })
  expect(fullDownloadResponse.status).toBe(200)
  expect(await fullDownloadResponse.text()).toBe('abcdef')
  const downloadResponse = await fetch(`${fixture.base}/api/messages/${messageId}/files/${file.fileId}`, { headers: { Authorization: `Bearer ${token}`, Range: 'bytes=1-3' } })
  expect(downloadResponse.status).toBe(206)
  expect(await downloadResponse.text()).toBe('bcd')
  result = await call('GET', `/api/messages/files/uploads/${uploadId}`, { token: 'personal' })
  expect(result.response.status).toBe(401)
  const otherTicket = (await call('POST', '/ticket', { token: 'personal2' })).data.url.split('#t=')[1]
  const otherToken = (await call('POST', '/session', { body: { ticket: otherTicket } })).data.token
  result = await call('GET', `/api/messages/files/uploads/${uploadId}`, { token: otherToken })
  expect(result.response.status).toBe(404)
  const view = await call('POST', `/api/messages/${messageId}/files/${file.fileId}/view`, { token })
  expect(view.response.status).toBe(200)
  const viewUrl = new URL(view.data.url)
  const inlineResponse = await fetch(`${new URL(fixture.base).origin}${viewUrl.pathname}?${viewUrl.searchParams}`)
  expect(inlineResponse.status).toBe(200)
  expect(inlineResponse.headers.get('content-type')).toMatch(/^text\/plain; charset=utf-8/)
  expect(inlineResponse.headers.get('content-disposition')).toMatch(/^inline;/)
  const viewResponse = await fetch(`${new URL(fixture.base).origin}${viewUrl.pathname}?${viewUrl.searchParams}&dl=1`)
  expect(viewResponse.status).toBe(200)
  expect(viewResponse.headers.get('content-type')).toMatch(/^text\/plain; charset=utf-8/)
  expect(viewResponse.headers.get('content-disposition')).toMatch(/^attachment;/)
  expect(viewResponse.headers.get('content-security-policy')).toContain('sandbox')
})

it('panel limits fall back to single-upload mode when file storage is not configured', async () => {
  const fixture = await panelFixture({ fileStoreEnabled: false }); servers.push(fixture.close)
  const { call } = fixture
  const ticket = (await call('POST', '/ticket', { token: 'personal' })).data.url.split('#t=')[1]
  const token = (await call('POST', '/session', { body: { ticket } })).data.token
  let result = await call('GET', '/api/messages/files/limits', { token })
  expect(result.data).toEqual({ maxBytes: 50 * 1024 * 1024, singleMaxBytes: 50 * 1024 * 1024, largeUploads: false, largeFrom: 20 * 1024 * 1024 })
  result = await call('POST', '/api/messages/files/uploads', { token, body: { fileName: 'a.bin', size: 1 } })
  expect(result.response.status).toBe(503)
  expect(result.data.error).toBe('大文件存储暂不可用，50 MB 以内的文件可以正常发送')
  expect(result.data.code).toBe('FILE_LARGE_UNAVAILABLE')
  result = await call('POST', '/api/messages/files/uploads', { token, body: { fileName: 'a.bin', size: 1 }, language: 'en' })
  expect(result.data).toEqual({ error: "Large-file storage isn't available right now. Files up to 50 MB can still be sent.", code: 'FILE_LARGE_UNAVAILABLE' })
})

it('skill chunk uploads require write access and complete once', async () => {
  const fixture = await skillFixture(); servers.push(fixture.close)
  const { call } = fixture
  let result = await call('POST', '/context/messages/files/uploads', { body: { fileName: 'a.bin', size: 3 } })
  expect(result.response.status).toBe(200)
  const id = result.data.uploadId
  expect(result.data).toMatchObject({ transport: 'relay', uploadPath: `messages/files/uploads/${id}` })
  await call('POST', `/context/messages/files/uploads/${id}/chunks?offset=0`, { bytes: Buffer.from('abc') })
  result = await call('POST', `/context/messages/files/uploads/${id}/complete`, { body: {} })
  expect(result.response.status).toBe(200)
  expect((await call('POST', `/context/messages/files/uploads/${id}/complete`, { body: {} })).data).toEqual(result.data)
  expect(fixture.writeCalls.length).toBeGreaterThanOrEqual(3)

  const readOnly = await skillFixture({ readOnly: true }); servers.push(readOnly.close)
  result = await readOnly.call('POST', '/context/messages/files/uploads', { body: { fileName: 'a.bin', size: 1 } })
  expect(result.response.status).toBe(403)
})


// The Skill picks the one project its person is in when they have no personal space yet (it is being made, or the
// person set no name): a file for a message must not land there, where everyone in the project could read it.
it('a message file from the Skill is kept in the sender\'s own space only: from a work project it is refused, the words still go', async () => {
  const work = await skillFixture({ project: { id: 'p1', name: '北山酒店', client: '北山' } }); servers.push(work.close)
  const refusal = '本次请求使用了项目「北山酒店」。消息附件只能保存在个人空间，请去掉 --project 再发。没带 --project 时请稍等个人空间准备好，正文可以先发。'
  let result = await work.upload('排期.txt', '私聊附件')
  expect(result.response.status).toBe(409)
  expect(result.data).toMatchObject({ error: refusal, code: 'PERSONAL_SPACE_REQUIRED' })
  result = await work.call('POST', '/context/messages/files/uploads', { body: { fileName: '排期.bin', size: 3 } })
  expect(result.response.status).toBe(409)
  expect(result.data.error).toBe(refusal)
  for (const path of ['/context/messages/files/uploads/x/chunks?offset=0', '/context/messages/files/uploads/x/complete']) {
    result = await work.call('POST', path, path.endsWith('complete') ? { body: {} } : { bytes: Buffer.from('abc') })
    expect(result.response.status).toBe(409)
  }
  // Nothing was kept in the project.
  expect([...work.saved.values()]).toEqual([])
  // The message itself goes to the colleague, from the same project.
  result = await work.call('POST', '/context/messages', { body: { to: '赵六', body: '排期我晚点发你' } })
  expect(result.response.status).toBe(200)
  expect(result.data).toMatchObject({ to: '赵六', body: '排期我晚点发你', fromAgent: 'Agent' })

  // From the personal space: kept there, and sent with the message.
  const own = await skillFixture(); servers.push(own.close)
  result = await own.upload('排期.txt', '私聊附件')
  expect(result.response.status).toBe(200)
  expect([...own.saved.values()].map(f => f.projectId)).toEqual(['personal'])
  const sent = await own.call('POST', '/context/messages', { body: { to: '赵六', body: '排期', files: [result.data.fileId] } })
  expect(sent.response.status).toBe(200)
  expect(sent.data.attachments.map(a => a.fileName)).toEqual(['排期.txt'])
})
