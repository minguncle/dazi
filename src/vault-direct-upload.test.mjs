// @vitest-environment node
// potluck.py itself (spawned as the Skill runs it) against the Skill's real routes and a stand-in bucket: large files for
// messages and imports go straight to object storage, downloads come from there, and what goes wrong on the way is
// taken up again without starting over.
import { afterEach, expect, test } from 'vitest'
import express from 'express'
import multer from 'multer'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { registerProjectSkillRoutes } from '../server/knowledge-base-project-skill-routes.mjs'
import { createMemoryProjectOperationStore, createProjectOperations } from '../server/knowledge-base-project-operations.mjs'
import { createMessages, createMemoryMessageStore } from '../server/messages.mjs'
import { createObjectStore } from '../server/object-store.mjs'
import { fileMime } from '../server/context-api.mjs'
import { startFakeS3 } from './test/fake-s3.mjs'

const python = ['python3', 'python'].find(cmd => spawnSync(cmd, ['--version']).status === 0)
const vault = join(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'skill-assets', 'potluck.py')
const project = '11111111-2222-4333-8444-555555555555'
const MB = 1024 * 1024
const cleanups = []
afterEach(async () => { while (cleanups.length) await cleanups.pop()() })

// limits: what answers the Skill's question how to send a file, in place of the real route (a gateway's error, say).
async function setup({ importFrom = 6 * MB, limits = null } = {}) {
  const fake = await startFakeS3(); cleanups.push(fake.close)
  const objectStore = createObjectStore(fake.config, { partBytes: 4 * MB, mimeOf: fileMime })
  const app = express(), saved = new Map(), imports = [], received = [], seen = [], pushed = new Map()
  app.use((req, _res, next) => { seen.push({ method: req.method, path: req.path, bytes: Number(req.headers['content-length'] ?? 0) }); next() })
  if (limits) app.get(/\/context\/messages\/files\/limits$/, limits)
  app.get('/api/auth/me', (_req, res) => res.json({ user: { id: 'u1', name: '甲' }, projects: [{ id: project, name: '甲的个人空间', personal: true, role: 'owner' }] }))
  const principal = { kind: 'user', id: 'u1', name: '甲', role: 'owner' }
  const scope = { project: { id: project, name: '甲的个人空间', client: '个人空间' }, principal, config: {} }
  const ownerOf = s => ({ ownerKind: s.principal.kind, ownerId: s.principal.id, projectId: s.project.id })
  const access = { authenticate: async () => scope, resolve: async () => scope, assertCurrent: async () => {}, publicScope: value => value, requireWrite: () => {} }
  const context = {
    capabilities: async () => ({}),
    keepObjectFile: async (_s, info) => { saved.set(info.id, info); return { fileId: info.id, fileName: info.name, fileSize: info.size } },
    importUploadFrom: () => importFrom,
    startImportUpload: async (s, { fileName, size }) => objectStore.startUpload({ owner: ownerOf(s), purpose: 'import', name: fileName, size }),
    // What import does with a file it is named by: finishes the upload and keeps the address (context-import-object.test.mjs).
    // One sent with the import itself (multipart, the way from before object storage) is taken as it came. The same file
    // pushed again is answered from the first push's record, as 搭伙 does, and its new upload goes unused.
    import: async (s, fields, upload) => {
      imports.push(fields)
      if (upload) { received.push({ name: upload.name, size: upload.size, sha256: upload.sha256 }); return { uri: 'viking://imported', file: { id: 'f'.repeat(32), storage: 's3', size: upload.size } } }
      if (pushed.has(fields.file.sha256)) return { ...pushed.get(fields.file.sha256), replayed: true }
      const done = await objectStore.finishUpload(fields.file.upload, ownerOf(s), 'import'); saved.set(done.id, done)
      const result = { uri: 'viking://imported', file: { id: done.id, storage: 's3', size: done.size } }
      if (fields.file.sha256) pushed.set(fields.file.sha256, result)
      return result
    },
    file: async (_s, id) => { const row = saved.get(id); if (!row) throw Object.assign(new Error('文件不存在'), { statusCode: 404 }); return { name: row.name, mime: fileMime(row.name), size: row.size, object: { url: options => objectStore.downloadUrl(row.address, options) } } },
  }
  const people = [principal, { id: 'u2', name: '乙' }]
  const messages = createMessages({ store: createMemoryMessageStore(), identity: { getUser: async id => people.find(p => p.id === id) ?? null, listUsers: async ({ q }) => people.filter(p => p.name === q || p.id === q) },
    keptFile: async (_s, id) => { const file = saved.get(id); if (!file) throw Object.assign(new Error('附件不存在，请重新上传'), { statusCode: 404 }); return { fileId: id, fileName: file.name, fileSize: file.size } } })
  const work = await mkdtemp(join(tmpdir(), 'vault-objectStore-')); cleanups.push(() => rm(work, { recursive: true, force: true }))
  registerProjectSkillRoutes(app, { access, context, messages, objectStore, upload: multer({ dest: work, limits: { files: 1 } }).single('file'), operations: createProjectOperations(createMemoryProjectOperationStore()), resources: { list: async () => ({ nodes: [] }) } })
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) }); cleanups.push(() => new Promise(resolve => server.close(resolve)))
  const base = `http://127.0.0.1:${server.address().port}/api`, home = join(work, 'home'), config = join(work, 'config.json')
  await writeFile(config, JSON.stringify({ platformApiBaseUrl: base, credential: 'test-token', projectId: project }))
  const env = { ...process.env, POTLUCK_HOME: home, POTLUCK_TOKEN: 'test-token', POTLUCK_URL: base, POTLUCK_RETRY_SCALE: '0.001' }
  const run = args => new Promise(resolve => { const child = spawn(python, [vault, '--config', config, ...args], { cwd: work, env }); let stdout = '', stderr = ''; child.stdout.on('data', b => { stdout += b }); child.stderr.on('data', b => { stderr += b }); child.on('close', code => resolve({ code, stdout, stderr })) })
  const file = async (name, size) => { const data = Buffer.alloc(size); for (let i = 0; i + 4 <= size; i += 4096) data.writeUInt32BE(i, i); const path = join(work, name); await writeFile(path, data); return { path, data } }
  return { fake, objectStore, run, file, saved, imports, received, seen, work }
}
const toBucket = (fake, method) => fake.requests.filter(r => r.method === method && 'partNumber' in r.query)

test.skipIf(!python)('一份大附件直接传到对象存储：分片并发、失败重试、地址过期补签，字节不经过搭伙', async () => {
  const s = await setup()
  const { path, data } = await s.file('发布会录像.mp4', 21 * MB)
  s.fake.faults.part.push(500, 403, 'reset', 'damaged')
  const result = await s.run(['send', '乙', '录像发你', '--file', path])
  expect(result.code, result.stderr).toBe(0)
  const sent = JSON.parse(result.stdout)
  expect(sent.attachments.map(a => a.fileName)).toEqual(['发布会录像.mp4'])
  const [kept] = s.saved.values()
  expect(kept).toMatchObject({ name: '发布会录像.mp4', size: 21 * MB })
  const key = kept.address.slice('s3://potluck-files-test/'.length)
  expect(s.fake.objects.get(key)).toMatchObject({ contentType: 'video/mp4' })
  // The bucket is private: the object is read only on an address 搭伙 signed.
  expect((await fetch(`${s.fake.endpoint}/potluck-files-test/${key}`)).status).toBe(403)
  expect(s.fake.objects.get(key).data.equals(data)).toBe(true)
  // Six parts, four that failed once (one arrived damaged and the bucket said so) and went again; none of them carries
  // anything of ours, and every one carries its MD5 for the bucket to check.
  const parts = toBucket(s.fake, 'PUT')
  expect(new Set(parts.map(r => r.query.partNumber)).size).toBe(6)
  expect(parts.length).toBe(10)
  for (const part of parts) {
    expect(part.headers.authorization).toBeUndefined()
    expect(part.headers['x-potluck-agent']).toBeUndefined()
    expect(part.headers['content-type']).toBe('application/octet-stream')
    expect(part.query['X-Amz-SignedHeaders'].split(';')).toEqual(expect.arrayContaining(['content-length', 'content-md5']))
    expect(part.headers['content-md5']).toMatch(/^[A-Za-z0-9+/]{22}==$/)
  }
  // The expired address was signed again with the ticket; nothing of the file went to 搭伙.
  expect(s.seen.some(r => r.path.endsWith('/context/files/direct-uploads/parts'))).toBe(true)
  expect(Math.max(...s.seen.map(r => r.bytes))).toBeLessThan(64 * 1024)
  expect(result.stderr).toContain('上传中 100%')
})

test.skipIf(!python)('文件在上传过程中被改了：停下、取消这次上传，不留半个文件', async () => {
  const s = await setup()
  const { path } = await s.file('会改的.bin', 21 * MB)
  let changed = false
  s.fake.faults.onPart = async () => { if (!changed) { changed = true; await writeFile(path, Buffer.alloc(21 * MB, 1)) } }
  const result = await s.run(['send', '乙', '这个会变', '--file', path])
  expect(result.code).not.toBe(0)
  expect(result.stderr).toContain('文件在上传过程中被修改了')
  expect(s.saved.size).toBe(0)
  expect(s.fake.uploads.size).toBe(0)
  expect(s.fake.objects.size).toBe(0)
})

test.skipIf(!python)('导入一个大原件：先直传，import 里只带 ticket；下载从对象存储取，断了续传、地址过期再要', async () => {
  const s = await setup()
  const { path, data } = await s.file('季度会议.mp4', 7 * MB)
  const result = await s.run(['import', path, '--title', '季度会议录像', '--type', '原料', '--author', '甲', '--note', '第三季度复盘会全程'])
  expect(result.code, result.stderr).toBe(0)
  expect(JSON.parse(result.stdout)).toMatchObject({ uri: 'viking://imported', file: { storage: 's3', size: 7 * MB } })
  const [fields] = s.imports
  expect(fields).toMatchObject({ title: '季度会议录像', type: '原料', author: '甲', content: '第三季度复盘会全程', file: { upload: expect.any(String), sha256: createHash('sha256').update(data).digest('hex') } })
  // No multipart import: the file itself never went to 搭伙.
  expect(s.seen.filter(r => r.path.endsWith('/context/import')).every(r => r.bytes < 64 * 1024)).toBe(true)
  const fileId = JSON.parse(result.stdout).file.id

  s.fake.faults.get.push('cut', 403)
  const out = join(s.work, 'out')
  await mkdir(out)
  const download = await s.run(['download', fileId, '--out', out])
  expect(download.code, download.stderr).toBe(0)
  expect(JSON.parse(download.stdout)).toMatchObject({ id: fileId, size: 7 * MB })
  expect((await readFile(join(out, '季度会议.mp4'))).equals(data)).toBe(true)
  const gets = s.fake.requests.filter(r => r.method === 'GET' && !('uploadId' in r.query))
  expect(gets.length).toBe(3)
  // The second went on from where the first stopped; none carried our token.
  expect(gets.some(r => /^bytes=\d+-$/.test(r.headers.range ?? ''))).toBe(true)
  for (const get of gets) expect(get.headers.authorization).toBeUndefined()
  // The address was asked for twice: at the start, and again once it had run out.
  expect(s.seen.filter(r => r.path.endsWith(`/context/files/${fileId}`)).length).toBe(2)
})

test.skipIf(!python)('下载时本地已有同名的 .part（上回另一份没下完）：这回从头取，不接在旧内容后面', async () => {
  const s = await setup()
  const { path, data } = await s.file('合同.pdf', 3 * MB)
  const id = 'c'.repeat(32)
  s.saved.set(id, { id, name: '合同.pdf', size: data.length, address: await s.objectStore.uploadFile(path, { size: data.length, name: '合同.pdf' }) })
  const out = join(s.work, 'out')
  await mkdir(out)
  // Left by an earlier run, of an older file of this name: shorter than this one, so going on after it would have
  // made a file of the right size whose first megabyte is not this file's.
  await writeFile(join(out, '合同.pdf.part'), Buffer.alloc(MB, 7))
  const download = await s.run(['download', id, '--out', out])
  expect(download.code, download.stderr).toBe(0)
  expect(JSON.parse(download.stdout)).toMatchObject({ id, size: 3 * MB })
  expect((await readFile(join(out, '合同.pdf'))).equals(data)).toBe(true)
  // One fetch from the bucket, from the start.
  const gets = s.fake.requests.filter(r => r.method === 'GET' && !('uploadId' in r.query))
  expect(gets.length).toBe(1)
  expect(gets[0].headers.range).toBeUndefined()
})

test.skipIf(!python)('问怎么传大文件那一下出错（不是 404）：照旧把文件随 import 一起传，导入不因此失败', async () => {
  // First a gateway's error page, then an answer that is not JSON at all.
  const answers = [res => res.status(502).type('html').send('<html><body>502 Bad Gateway</body></html>'), res => res.status(200).type('html').send('<html>登录</html>')]
  let answer = 0
  const s = await setup({ limits: (_req, res) => answers[answer](res) })
  const { path, data } = await s.file('访谈录音.mp3', 7 * MB)
  const sha256 = createHash('sha256').update(data).digest('hex')
  for (answer = 0; answer < answers.length; answer++) {
    const result = await s.run(['import', path, '--title', '客户访谈录音', '--type', '原料', '--author', '甲', '--note', '客户访谈全程'])
    expect(result.code, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({ uri: 'viking://imported' })
    expect(s.received.at(-1)).toEqual({ name: '访谈录音.mp3', size: 7 * MB, sha256 })
  }
  // Asked each time, and the file went up with the import as before: nothing was begun in the bucket.
  expect(s.seen.filter(r => r.path.endsWith('/context/messages/files/limits')).length).toBe(2)
  expect(s.seen.filter(r => r.path.endsWith('/context/import')).every(r => r.bytes > 7 * MB)).toBe(true)
  expect(s.imports.map(fields => fields.file)).toEqual([undefined, undefined])
  expect(s.fake.requests.length).toBe(0)
})

test.skipIf(!python)('问怎么传大文件时被拒为 401、403：直接报错，不再把文件随 import 传上去', async () => {
  const answers = [[401, '登录已过期，请重新运行 potluck.py login'], [403, '你是这个项目的只读成员，不能写入']]
  let answer = 0
  const s = await setup({ limits: (_req, res) => res.status(answers[answer][0]).json({ error: answers[answer][1] }) })
  const { path } = await s.file('访谈录音.mp3', 7 * MB)
  for (answer = 0; answer < answers.length; answer++) {
    const result = await s.run(['import', path, '--title', '客户访谈录音', '--type', '原料', '--author', '甲', '--note', '客户访谈全程'])
    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain(`HTTP ${answers[answer][0]}`)
    expect(result.stderr).toContain(answers[answer][1])
  }
  // Nothing went up: no import, no upload begun.
  expect(s.seen.filter(r => r.path.endsWith('/context/import'))).toEqual([])
  expect(s.received).toEqual([])
  expect(s.fake.requests.length).toBe(0)
})

test.skipIf(!python)('同一个大文件连着重推十一次：每次拿到答复就撤掉这次的上传，名额都还回来，桶里不留没合并的', async () => {
  const s = await setup()
  const { path } = await s.file('季度会议.mp4', 7 * MB)
  const args = ['import', path, '--title', '季度会议录像', '--type', '原料', '--author', '甲', '--note', '第三季度复盘会全程']
  for (let i = 0; i < 11; i++) {
    const result = await s.run(args)
    expect(result.code, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({ uri: 'viking://imported', ...(i ? { replayed: true } : {}) })
  }
  // Each upload was called off once its import had answered: the first had been put together (calling it off did
  // nothing to it), the other ten went unused. None of them waits in the bucket.
  expect(s.seen.filter(r => r.path.endsWith('/context/files/direct-uploads/abort')).length).toBe(11)
  expect(s.fake.uploads.size).toBe(0)
  expect(s.fake.objects.size).toBe(1)
  // Nothing of this person's counts as under way any more: ten may start, the eleventh not.
  const owner = { ownerKind: 'user', ownerId: 'u1', projectId: project }
  for (let i = 0; i < 10; i++) await s.objectStore.startUpload({ owner, purpose: 'message', name: 'a.bin', size: 3 })
  await expect(s.objectStore.startUpload({ owner, purpose: 'message', name: 'a.bin', size: 3 })).rejects.toMatchObject({ statusCode: 429 })
}, 120_000)

test.skipIf(!python)('服务端没配对象存储时照旧：大附件走原来的分片上传', async () => {
  const s = await setup()
  const app = express()
  let started = 0
  app.get('/api/auth/me', (_req, res) => res.json({ user: { id: 'u1', name: '甲' }, projects: [{ id: project, name: '甲的个人空间' }] }))
  app.get(/\/messages\/files\/limits$/, (_req, res) => res.json({ maxBytes: 500 * MB, singleMaxBytes: 50 * MB, largeUploads: true, largeFrom: 20 * MB }))
  app.post(/\/messages\/files\/uploads$/, (_req, res) => { started++; res.status(503).json({ error: '大文件存储暂不可用，50 MB 以内的文件可以正常发送' }) })
  const server = await new Promise(resolve => { const srv = app.listen(0, '127.0.0.1', () => resolve(srv)) }); cleanups.push(() => new Promise(resolve => server.close(resolve)))
  const base = `http://127.0.0.1:${server.address().port}/api`
  const config = join(s.work, 'old-config.json')
  await writeFile(config, JSON.stringify({ platformApiBaseUrl: base, credential: 'test-token', projectId: project }))
  const { path } = await s.file('大文件.bin', 21 * MB)
  const result = await new Promise(resolve => { const child = spawn(python, [vault, '--config', config, 'send', '乙', '旧服务端', '--file', path], { cwd: s.work, env: { ...process.env, POTLUCK_HOME: join(s.work, 'home2'), POTLUCK_TOKEN: 'test-token', POTLUCK_URL: base, POTLUCK_RETRY_SCALE: '0.001' } }); let stderr = ''; child.stderr.on('data', b => { stderr += b }); child.on('close', code => resolve({ code, stderr })) })
  expect(result.code).not.toBe(0)
  expect(started).toBe(1)
  expect(result.stderr).toContain('大文件存储暂不可用')
  expect(s.fake.requests.length).toBe(0)
})
