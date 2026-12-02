// @vitest-environment node
// Large originals in object storage (README「大文件存储」): sent there by the Skill before the import, or passed on there
// by 搭伙 when an older Skill still sends them through; fetched from there; taken away with their entry.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createProjectContext, fileMime } from '../server/context-api.mjs'
import { createFileStore } from '../server/file-store.mjs'
import { createMemoryContextFileStore } from '../server/context-files.mjs'
import { createMemoryContextImportStore } from '../server/context-imports.mjs'
import { createObjectStore } from '../server/object-store.mjs'
import { startFakeS3 } from './test/fake-s3.mjs'
import { errorMessage } from '../server/i18n/index.mjs'

/** A refusal as someone reading Chinese is told it (docs/i18n.md): its code and status, and its words in Chinese. */
async function refusal(promise) {
  const error = await promise.then(() => { throw new Error('expected a refusal') }, e => e)
  return Object.assign({ ...error }, { message: errorMessage(error, 'zh-CN') })
}

const project = { id: '11111111-2222-4333-8444-555555555555', name: '归档项目', client: '客户' }
const principal = { kind: 'user', id: 'u1', name: '张三', role: 'member' }
const scope = { project, principal, config: {} }
const cleanups = []
afterEach(async () => { while (cleanups.length) await cleanups.pop()() })

// imports: the requestId records, as in production (every push has one, its own or one made from its content).
async function fixture({ withDisk = true, imports = null } = {}) {
  const fake = await startFakeS3(); cleanups.push(fake.close)
  const objectStore = createObjectStore(fake.config, { partBytes: 1024, maxBytes: 1024 * 1024, mimeOf: fileMime })
  const dir = await mkdtemp(join(tmpdir(), 'zy-objectStore-import-')); cleanups.push(() => rm(dir, { recursive: true, force: true }))
  const fileStore = withDisk ? createFileStore({ dir, maxBytes: 1024 * 1024, reserveBytes: 0 }) : null
  for (let i = 0; fileStore && i < 100 && !fileStore.available(); i++) await new Promise(resolve => setTimeout(resolve, 2))
  const files = createMemoryContextFileStore()
  const addMarkdown = vi.fn(async (_config, input) => ({ root_uri: `${input.parent}/${input.fileName.replace(/\.md$/, '')}` }))
  const parseFile = vi.fn(() => { throw new Error('a large original is never parsed') })
  const viking = vi.fn(async () => ({}))
  const context = createProjectContext({ viking, addMarkdown, files, fileStore, objectStore, parseMaxBytes: 2048, parseFile, imports })
  const sendParts = async (started, data) => {
    for (const part of started.parts) {
      const body = data.subarray((part.partNumber - 1) * started.partBytes, part.partNumber * started.partBytes)
      expect((await fetch(part.url, { method: part.method, headers: part.headers, body })).status).toBe(200)
    }
  }
  return { fake, objectStore, dir, files, context, addMarkdown, parseFile, sendParts, viking, imports }
}
const keyOf = row => row.filePath.slice('s3://potluck-files-test/'.length)
const diskFiles = async dir => (await readdir(join(dir, 'files')).catch(() => [])).length

describe('large imports in object storage', () => {
  it('takes a file the Skill sent to object storage, keeps only its address, and gives it back by a signed address', async () => {
    const f = await fixture()
    const data = Buffer.alloc(5000, 66)
    expect(f.context.importUploadFrom()).toBe(2048)
    expect(await refusal(f.context.startImportUpload(scope, { fileName: 'small.mp4', size: 2048 }))).toMatchObject({ statusCode: 400, code: 'CONTEXT_UPLOAD_NOT_NEEDED', message: expect.stringContaining('直接用 import 上传') })
    await expect(f.context.startImportUpload(scope, { fileName: 'tool.exe', size: 5000 })).rejects.toMatchObject({ statusCode: 415 })
    const started = await f.context.startImportUpload(scope, { fileName: '发布会.mp4', size: data.length })
    expect(started.partCount).toBe(5)
    await f.sendParts(started, data)
    const result = await f.context.import(scope, { title: '发布会录像', type: '原料', author: '张三', summary: '双十二发布会全程', file: { upload: started.ticket } })
    expect(result).toMatchObject({ parsed: false, file: { storage: 's3', name: '发布会.mp4', size: 5000 } })
    const row = await f.files.meta(result.file.id)
    expect(row).toMatchObject({ storage: 's3', size: 5000, createdBy: '张三' })
    expect(row.filePath).toMatch(new RegExp(`^s3://potluck-files-test/potluck/test/projects/${project.id}/[0-9a-f]{32}$`))
    expect(f.parseFile).not.toHaveBeenCalled()
    expect(await diskFiles(f.dir)).toBe(0)
    const body = f.addMarkdown.mock.calls[0][1].content
    expect(body).toContain(`文件 ID \`${result.file.id}\``)
    expect(body).toContain('- 类型：视频（.mp4）')
    const original = await f.context.file(scope, result.file.id)
    expect(original).toMatchObject({ name: '发布会.mp4', size: 5000 })
    expect(original).not.toHaveProperty('path')
    const response = await fetch(await original.object.url({ disposition: 'attachment' }))
    expect(Buffer.from(await response.arrayBuffer())).toEqual(data)
    expect(response.headers.get('content-type')).toBe('video/mp4')
    // From another project no address is signed for it at all: the file is not there for them.
    const otherProject = { ...scope, project: { id: '99999999-2222-4333-8444-555555555555', name: '别的项目', client: '客户' } }
    await expect(f.context.file(otherProject, result.file.id)).rejects.toMatchObject({ statusCode: 404 })
    await expect(f.context.fileInfo(otherProject, result.file.id)).rejects.toMatchObject({ statusCode: 404 })
    // Someone else, or another project, cannot finish or reuse it.
    await expect(f.context.import({ ...scope, principal: { ...principal, id: 'u2' } }, { title: '别人的', type: '原料', author: '李四', summary: '说明', file: { upload: started.ticket } })).rejects.toMatchObject({ statusCode: 404 })
  })

  it('passes a large file that came through 搭伙 on to object storage, and nothing stays on the disk', async () => {
    const f = await fixture()
    const path = join(f.dir, 'upload'), data = Buffer.alloc(3000, 67)
    await writeFile(path, data)
    const result = await f.context.import(scope, { title: '旧版 Skill 传的大文件', type: '案例', author: '张三' }, { name: 'report.pdf', path, size: data.length, sha256: 'a'.repeat(64) })
    expect(result.file.storage).toBe('s3')
    const row = await f.files.meta(result.file.id)
    const key = row.filePath.slice('s3://potluck-files-test/'.length)
    expect(f.fake.objects.get(key).data).toEqual(data)
    expect(await diskFiles(f.dir)).toBe(0)
  })

  it('takes the original out of object storage when the entry is not written, and keeps it when that is not known', async () => {
    const f = await fixture()
    const data = Buffer.alloc(3000, 68)
    f.addMarkdown.mockRejectedValueOnce(new Error('entry failed'))
    const started = await f.context.startImportUpload(scope, { fileName: 'a.pdf', size: data.length })
    await f.sendParts(started, data)
    await expect(f.context.import(scope, { title: '条目失败', type: '案例', author: '张三', summary: '说明', file: { upload: started.ticket } })).rejects.toThrow('entry failed')
    expect(f.fake.objects.size).toBe(0)
    f.addMarkdown.mockRejectedValueOnce(Object.assign(new Error('timeout'), { code: 'OV_IMPORT_TIMEOUT', rootUri: 'viking://entry' }))
    const again = await f.context.startImportUpload(scope, { fileName: 'a.pdf', size: data.length })
    await f.sendParts(again, data)
    await expect(f.context.import(scope, { title: '结果未知', type: '案例', author: '张三', summary: '说明', file: { upload: again.ticket } })).rejects.toMatchObject({ code: 'IMPORT_UNCONFIRMED' })
    expect(f.fake.objects.size).toBe(1)
  })

  it('removes the original in object storage when its own note is deleted', async () => {
    const f = await fixture()
    const path = join(f.dir, 'upload'); await writeFile(path, 'x'.repeat(10))
    const address = await f.objectStore.uploadFile(path, { projectId: project.id, size: 10 })
    const saved = await f.files.save({ projectId: project.id, name: 'remove.mp4', mime: 'video/mp4', size: 10, storage: 's3', filePath: address, createdBy: '张三' })
    const uri = 'viking://resources/客户/客户/归档项目/沉淀/2026-11-26_待删'
    const imports = { results: async () => [{ uri, requestId: 'remove-1', by: 'u1', tags: ['来源人=张三'], file: { id: saved.id } }] }
    const context = createProjectContext({ viking: vi.fn(async () => ({})), addMarkdown: f.addMarkdown, files: f.files, objectStore: f.objectStore, imports })
    await context.removeOwnNote(scope, uri)
    expect(f.fake.objects.size).toBe(0)
    await expect(f.files.meta(saved.id)).resolves.toBeNull()
  })

  it('checks what names a file in object storage', async () => {
    const f = await fixture({ withDisk: false })
    expect(await refusal(f.context.import(scope, { title: 't', type: '案例', author: '张三', file: { upload: 'x', name: 'a.pdf' } }))).toMatchObject({ code: 'REQUEST_INVALID', message: 'file 传了 upload 时只能再带 sha256' })
    expect(await refusal(f.context.import(scope, { title: 't', type: '案例', author: '张三', file: { upload: 7 } }))).toMatchObject({ code: 'REQUEST_INVALID', message: 'file.upload 必须为开始上传时拿到的 ticket' })
    expect(await refusal(f.context.import(scope, { title: 't', type: '案例', author: '张三', file: { upload: 'x', sha256: 'abc' } }))).toMatchObject({ code: 'REQUEST_INVALID', message: 'file.sha256 必须为 64 位十六进制' })
    const plain = createProjectContext({ viking: vi.fn(), addMarkdown: f.addMarkdown, files: f.files, parseMaxBytes: 2048 })
    await expect(plain.import(scope, { title: 't', type: '案例', author: '张三', file: { upload: 'x' } })).rejects.toMatchObject({ statusCode: 503, code: 'STORAGE_UNAVAILABLE' })
    expect(plain.importUploadFrom()).toBe(0)
    await expect(f.context.startImportUpload({ ...scope, principal: undefined }, { fileName: 'a.pdf', size: 5000 })).rejects.toMatchObject({ statusCode: 403 })
  })
})

// A ticket names one original for one entry. Finishing its upload again answers with the same file, so handing it in
// once more used to make a second entry naming the first one's original, which then went with whichever was deleted or
// failed first.
describe('one upload, one entry', () => {
  const upload = async (f, name, data) => {
    const started = await f.context.startImportUpload(scope, { fileName: name, size: data.length })
    await f.sendParts(started, data)
    return started.ticket
  }

  it('refuses a ticket handed in again for another entry, and the first entry keeps its original', async () => {
    const f = await fixture({ imports: createMemoryContextImportStore() })
    const data = Buffer.alloc(3000, 71)
    const input = { title: '路演录像', type: '原料', author: '张三', summary: '路演全程', file: { upload: await upload(f, '路演.mp4', data) } }
    const first = await f.context.import(scope, input)
    const row = await f.files.meta(first.file.id)
    await expect(f.context.import(scope, { ...input, title: '路演录像（剪辑版）' })).rejects.toMatchObject({ statusCode: 409, code: 'UPLOAD_USED' })
    // Refused before anything was written, and nothing of the first entry's was touched.
    expect(f.addMarkdown).toHaveBeenCalledTimes(1)
    expect(await f.files.meta(first.file.id)).toEqual(row)
    expect(f.fake.objects.get(keyOf(row)).data).toEqual(data)
    // The very same push again is answered from its record, as before.
    expect(await f.context.import(scope, input)).toMatchObject({ replayed: true, file: { id: first.file.id } })
    expect(f.addMarkdown).toHaveBeenCalledTimes(1)
  })

  it('does not let a new version under the same requestId take the upload of the version it replaces', async () => {
    const f = await fixture({ imports: createMemoryContextImportStore() })
    const data = Buffer.alloc(3000, 72), ticket = await upload(f, '周会.mp4', data)
    const version = (summary, file) => ({ title: '周会录像', type: '原料', author: '张三', summary, requestId: 'weekly-video-0001', file })
    const v1 = await f.context.import(scope, version('第一版说明', { upload: ticket }))
    const key = keyOf(await f.files.meta(v1.file.id))
    await expect(f.context.import(scope, version('第二版说明', { upload: ticket }))).rejects.toMatchObject({ statusCode: 409, code: 'UPLOAD_USED' })
    // The earlier version is still there, entry and original, and its record still names them.
    expect(f.viking.mock.calls.filter(([, op]) => op === 'rm')).toEqual([])
    expect(f.fake.objects.get(key).data).toEqual(data)
    expect(await f.files.meta(v1.file.id)).toMatchObject({ storage: 's3', size: 3000 })
    expect((await f.imports.results(project.id)).find(r => r.requestId === 'weekly-video-0001')).toMatchObject({ uri: v1.uri, file: { id: v1.file.id } })
    // With an upload of its own the new version replaces the earlier one, and the earlier original goes with it.
    const newer = Buffer.alloc(3000, 73)
    const v2 = await f.context.import(scope, version('第二版说明', { upload: await upload(f, '周会.mp4', newer) }))
    expect(v2).toMatchObject({ replaced: v1.uri, file: { storage: 's3', size: 3000 } })
    expect(v2.file.id).not.toBe(v1.file.id)
    expect(f.fake.objects.has(key)).toBe(false)
    expect(await f.files.meta(v1.file.id)).toBeNull()
    expect(f.fake.objects.get(keyOf(await f.files.meta(v2.file.id))).data).toEqual(newer)
  })

  it('writes a push again with the original it kept when its answer never came back, and failing then takes nothing away', async () => {
    const f = await fixture({ imports: createMemoryContextImportStore() })
    const data = Buffer.alloc(3000, 74)
    const input = { title: '客户访谈', type: '原料', author: '张三', summary: '客户访谈录音', requestId: 'interview-audio-01', file: { upload: await upload(f, '访谈.mp3', data) } }
    const entry = 'viking://resources/客户/客户/归档项目/沉淀/2026-11-27_客户访谈'
    f.addMarkdown.mockRejectedValueOnce(Object.assign(new Error('timeout'), { code: 'OV_IMPORT_TIMEOUT', rootUri: entry }))
    const lost = await f.context.import(scope, input).catch(error => error)
    expect(lost).toMatchObject({ code: 'IMPORT_UNCONFIRMED' })
    const fileId = lost.unconfirmed.file.id, key = keyOf(await f.files.meta(fileId))
    // It did not get there after all, so the same push is written again; and that write fails too.
    f.viking.mockImplementation(async (_config, op, args) => { if (op === 'ls' && args.uri === entry) throw new Error('RESOURCE_NOT_FOUND'); return {} })
    f.addMarkdown.mockRejectedValueOnce(new Error('store refused'))
    await expect(f.context.import(scope, input)).rejects.toThrow('store refused')
    // The original was the first write's, which may still turn up: it stays, and the record still names it.
    expect(f.fake.objects.get(key).data).toEqual(data)
    expect(await f.files.meta(fileId)).toMatchObject({ storage: 's3', size: 3000 })
    expect((await f.imports.results(project.id)).find(r => r.requestId === 'interview-audio-01')).toMatchObject({ unconfirmed: true, uri: entry, file: { id: fileId } })
    // Once more, and in it goes, with that same original.
    expect(await f.context.import(scope, input)).toMatchObject({ replayed: false, file: { id: fileId, storage: 's3' } })
    expect(f.addMarkdown).toHaveBeenCalledTimes(3)
    expect(f.fake.objects.get(key).data).toEqual(data)
  })

  it('takes the same file pushed again the other way for the same push, and answers from its record', async () => {
    const f = await fixture({ imports: createMemoryContextImportStore() })
    const push = async (title, data, way) => {
      const sha256 = createHash('sha256').update(data).digest('hex'), input = { title, type: '原料', author: '张三', summary: '全程录像' }
      if (way === 'ticket') return f.context.import(scope, { ...input, file: { upload: await upload(f, '年会.mp4', data), sha256 } })
      const path = join(f.dir, `along-${title}`)
      await writeFile(path, data)
      return f.context.import(scope, input, { name: '年会.mp4', path, size: data.length, sha256 })
    }
    // Sent along with the import first (an older Skill, or one that could not ask how to send it), then straight to
    // object storage: the same push, answered from its record.
    const first = await push('年会录像', Buffer.alloc(3000, 76), 'along')
    expect(await push('年会录像', Buffer.alloc(3000, 76), 'ticket')).toMatchObject({ replayed: true, uri: first.uri, file: { id: first.file.id } })
    // And the other way round.
    const second = await push('答谢会录像', Buffer.alloc(3000, 77), 'ticket')
    expect(await push('答谢会录像', Buffer.alloc(3000, 77), 'along')).toMatchObject({ replayed: true, uri: second.uri, file: { id: second.file.id } })
    expect(f.addMarkdown).toHaveBeenCalledTimes(2)
  })

  it('calls off the upload of a push answered from the record of an earlier one that kept another original', async () => {
    const f = await fixture({ imports: createMemoryContextImportStore() })
    const push = (title, data, ticket) => f.context.import(scope, { title, type: '原料', author: '张三', summary: '全程录像', file: { upload: ticket, sha256: createHash('sha256').update(data).digest('hex') } })
    // The same file pushed again with an upload of its own, by a client that does not call that off itself (a Skill from
    // before 1.31.8, a script): answered from the record, and the new upload, never to be put together, does not wait in
    // the bucket.
    const data = Buffer.alloc(3000, 78), first = await upload(f, '复盘会.mp4', data)
    const stored = await push('复盘会录像', data, first)
    const kept = keyOf(await f.files.meta(stored.file.id))
    expect(await push('复盘会录像', data, await upload(f, '复盘会.mp4', data))).toMatchObject({ replayed: true, file: { id: stored.file.id } })
    expect(f.fake.uploads.size).toBe(0)
    // Answered so for its own first ticket, nothing is called off: that one was put together, and its original stays.
    expect(await push('复盘会录像', data, first)).toMatchObject({ replayed: true, file: { id: stored.file.id } })
    expect(f.fake.objects.get(kept).data).toEqual(data)
    // A push whose answer never came back, found stored after all when it comes again: the same.
    const other = Buffer.alloc(3000, 79)
    f.addMarkdown.mockRejectedValueOnce(Object.assign(new Error('timeout'), { code: 'OV_IMPORT_TIMEOUT', rootUri: 'viking://resources/客户/客户/归档项目/沉淀/2026-11-27_答谢会录像' }))
    const lost = await push('答谢会录像', other, await upload(f, '答谢会.mp4', other)).catch(error => error)
    expect(lost).toMatchObject({ code: 'IMPORT_UNCONFIRMED' })
    expect(await push('答谢会录像', other, await upload(f, '答谢会.mp4', other))).toMatchObject({ replayed: true, file: { id: lost.unconfirmed.file.id } })
    expect(f.fake.uploads.size).toBe(0)
    expect(f.addMarkdown).toHaveBeenCalledTimes(2)
  })

  it('keeps the upload of a push refused only for now, and the same ticket goes in when it comes again', async () => {
    const f = await fixture({ imports: createMemoryContextImportStore() })
    const video = (title, ticket, { sha256, ...more } = {}) => ({ title, type: '原料', author: '张三', summary: '全程录像', file: { upload: ticket, ...(sha256 ? { sha256 } : {}) }, ...more })
    // Sent back for its fields (400): kept, and put right it goes in with that same ticket.
    const t400 = await upload(f, '甲.mp4', Buffer.alloc(3000, 80))
    await expect(f.context.import(scope, video('甲/乙', t400))).rejects.toMatchObject({ statusCode: 400 })
    expect(f.fake.uploads.size).toBe(1)
    expect(await f.context.import(scope, video('甲录像', t400))).toMatchObject({ replayed: false, file: { storage: 's3', size: 3000 } })
    expect(f.fake.uploads.size).toBe(0)
    // Another push under its requestId still being written (409): kept, and in it goes once that one has given up.
    let giveUp
    f.addMarkdown.mockImplementationOnce(() => new Promise((_resolve, reject) => { giveUp = reject }))
    const busy = f.context.import(scope, video('乙录像', await upload(f, '乙.mp4', Buffer.alloc(3000, 81)), { requestId: 'concert-video-01' }))
    await vi.waitFor(() => expect(giveUp).toBeTypeOf('function'))
    const t409 = await upload(f, '乙.mp4', Buffer.alloc(3000, 82))
    await expect(f.context.import(scope, video('乙录像', t409, { requestId: 'concert-video-01' }))).rejects.toMatchObject({ statusCode: 409, code: 'IMPORT_IN_PROGRESS' })
    expect(f.fake.uploads.size).toBe(1)
    giveUp(new Error('store refused'))
    await expect(busy).rejects.toThrow('store refused')
    expect(await f.context.import(scope, video('乙录像', t409, { requestId: 'concert-video-01' }))).toMatchObject({ replayed: false, file: { storage: 's3', size: 3000 } })
    expect(f.fake.uploads.size).toBe(0)
    // Pushed again after an answer that never came back, while the store cannot say whether that one went in (503): kept,
    // and in it goes once the store says it did not.
    const data = Buffer.alloc(3000, 83), sha256 = createHash('sha256').update(data).digest('hex')
    const entry = 'viking://resources/客户/客户/归档项目/沉淀/2026-11-27_丙录像'
    f.addMarkdown.mockRejectedValueOnce(Object.assign(new Error('timeout'), { code: 'OV_IMPORT_TIMEOUT', rootUri: entry }))
    await expect(f.context.import(scope, video('丙录像', await upload(f, '丙.mp4', data), { sha256 }))).rejects.toMatchObject({ code: 'IMPORT_UNCONFIRMED' })
    const t503 = await upload(f, '丙.mp4', data)
    f.viking.mockImplementation(async (_config, op, args) => { if (op === 'ls' && args.uri === entry) throw new Error('connect ECONNREFUSED'); return {} })
    await expect(f.context.import(scope, video('丙录像', t503, { sha256 }))).rejects.toMatchObject({ statusCode: 503, code: 'IMPORT_UNCONFIRMED' })
    expect(f.fake.uploads.size).toBe(1)
    f.viking.mockImplementation(async (_config, op, args) => { if (op === 'ls' && args.uri === entry) throw new Error('RESOURCE_NOT_FOUND'); return {} })
    expect(await f.context.import(scope, video('丙录像', t503, { sha256 }))).toMatchObject({ replayed: false, file: { storage: 's3', size: 3000 } })
    expect(f.fake.uploads.size).toBe(0)
  })

  it('lets one of two imports handing in the same ticket at once have it, and the other takes nothing away', async () => {
    const f = await fixture({ imports: createMemoryContextImportStore() })
    const data = Buffer.alloc(3000, 75), ticket = await upload(f, '发布会.mp4', data)
    const outcomes = await Promise.allSettled(['发布会甲', '发布会乙'].map(title => f.context.import(scope, { title, type: '原料', author: '张三', summary: '发布会全程', file: { upload: ticket } })))
    const won = outcomes.filter(o => o.status === 'fulfilled').map(o => o.value), lost = outcomes.filter(o => o.status === 'rejected').map(o => o.reason)
    expect(won).toHaveLength(1)
    expect(lost).toMatchObject([{ statusCode: 409, code: 'UPLOAD_USED' }])
    expect(f.addMarkdown).toHaveBeenCalledTimes(1)
    expect(f.fake.objects.get(keyOf(await f.files.meta(won[0].file.id))).data).toEqual(data)
  })
})
