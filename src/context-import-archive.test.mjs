// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createProjectContext } from '../server/context-api.mjs'
import { createFileStore } from '../server/file-store.mjs'
import { createMemoryContextFileStore } from '../server/context-files.mjs'
import { errorMessage } from '../server/i18n/index.mjs'

const project = { id: '11111111-2222-4333-8444-555555555555', name: '归档项目', client: '客户' }
const scope = { project, config: {} }

const ready = async store => { for (let i = 0; i < 100 && !store.available(); i++) await new Promise(resolve => setTimeout(resolve, 2)) }
async function fixture({ parseMaxBytes = 1024, fileStore = true, parseFile = vi.fn(async () => '解析正文'), addRawFile = vi.fn(async () => ({ fileUri: 'viking://raw' })) } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'zy-archive-'))
  const files = createMemoryContextFileStore()
  const store = fileStore ? createFileStore({ dir, maxBytes: 1024 * 1024, reserveBytes: 0 }) : null
  if (store) await ready(store)
  const addMarkdown = vi.fn(async (_config, input) => ({ root_uri: `${input.parent}/${input.fileName}` }))
  const context = createProjectContext({ viking: vi.fn(), addMarkdown, addRawFile, files, fileStore: store, parseMaxBytes, parseFile })
  return { dir, files, store, addMarkdown, addRawFile, parseFile, context, close: () => rm(dir, { recursive: true, force: true }) }
}
async function source(dir, name, data) {
  const path = join(dir, name)
  await writeFile(path, data)
  return { name, path, size: Buffer.byteLength(data) }
}
async function finalFiles(dir) {
  const prefixes = await readdir(join(dir, 'files')).catch(() => [])
  const result = []
  for (const prefix of prefixes) result.push(...await readdir(join(dir, 'files', prefix)).catch(() => []))
  return result
}

describe('large knowledge-base imports are archived without parsing', () => {
  it('stores a large document in fs and writes searchable metadata without reading it for parsing', async () => {
    const f = await fixture({ parseFile: vi.fn(() => { throw new Error('parseFile must not be called') }), addRawFile: vi.fn(() => { throw new Error('addRawFile must not be called') }) })
    try {
      const upload = await source(f.dir, 'report.pdf', Buffer.alloc(2048, 65))
      const result = await f.context.import(scope, { title: '大文件报告', type: '案例', author: '张三' }, upload)
      expect(result).toMatchObject({ parsed: false, file: { storage: 'fs', name: 'report.pdf', size: 2048 } })
      expect(result.tags).toContain('性质=原始')
      expect(result.note).toContain('只保存了原件')
      const body = f.addMarkdown.mock.calls[0][1].content
      expect(body).toContain('- 文件名：report.pdf')
      expect(body).toContain('- 类型：文档（.pdf）')
      expect(body).toContain('- 大小：2 KB')
      expect(body).toContain('- 上传人：张三')
      expect(body).toContain('- 存入日期：')
      const row = await f.files.meta(result.file.id)
      expect(row.storage).toBe('fs')
      const original = await f.context.file(scope, result.file.id)
      expect(original).toHaveProperty('path')
      expect(await readFile(original.path)).toEqual(Buffer.alloc(2048, 65))
      expect(f.parseFile).not.toHaveBeenCalled()
      expect(f.addRawFile).not.toHaveBeenCalled()
    } finally { await f.close() }
  })

  it('allows a large media file without content and honors content before summary', async () => {
    const f = await fixture()
    try {
      const upload = await source(f.dir, 'meeting.mp4', Buffer.alloc(2048, 66))
      const result = await f.context.import(scope, { title: '大视频', type: '原料', author: '张三' }, upload)
      expect(result).toMatchObject({ parsed: false, file: { storage: 'fs' } })
      expect(f.addRawFile).not.toHaveBeenCalled()
      const withBoth = await source(f.dir, 'both.txt', Buffer.alloc(2048, 67))
      const contentResult = await f.context.import(scope, { title: '正文优先', type: '案例', author: '张三', content: '正文说明', summary: '备用说明' }, withBoth)
      expect(contentResult.tags).toContain('性质=AI加工')
      expect(f.addMarkdown.mock.calls.find(([_, input]) => input.content.includes('# 正文优先'))[1].content).toContain('正文说明')
      expect(contentResult.parsed).toBe(false)
      const onlySummary = await source(f.dir, 'summary.txt', Buffer.alloc(2048, 68))
      await f.context.import(scope, { title: '摘要说明', type: '案例', author: '张三', summary: '摘要说明文字' }, onlySummary)
      expect(f.addMarkdown.mock.calls.at(-1)[1].content).toContain('摘要说明文字')
    } finally { await f.close() }
  })

  it('keeps the old parsing and media error behavior below the threshold', async () => {
    const parseFile = vi.fn(async () => '解析出的正文'), f = await fixture({ parseMaxBytes: 4096, parseFile })
    try {
      const doc = await source(f.dir, 'small.txt', 'small')
      const parsed = await f.context.import(scope, { title: '小文档', type: '案例', author: '张三' }, doc)
      expect(parsed.file.storage).toBe('db')
      expect(parseFile).toHaveBeenCalled()
      const parsedWithSummary = await source(f.dir, 'small-summary.txt', 'small')
      await f.context.import(scope, { title: '小文档忽略摘要', type: '案例', author: '张三', summary: '不应使用' }, parsedWithSummary)
      expect(f.addMarkdown.mock.calls.at(-1)[1].content).toContain('解析出的正文')
      expect(f.addMarkdown.mock.calls.at(-1)[1].content).not.toContain('不应使用')
      const media = await source(f.dir, 'small.mp4', 'media')
      const refused = await f.context.import(scope, { title: '小视频', type: '原料', author: '张三' }, media).catch(error => error)
      expect(refused).toMatchObject({ statusCode: 400, code: 'CONTEXT_MEDIA_NEEDS_TEXT' })
      expect(errorMessage(refused, 'zh-CN')).toContain('转不出文字')
      const summarized = await f.context.import(scope, { title: '小视频有说明', type: '原料', author: '张三', summary: '视频说明' }, media)
      expect(summarized.file.storage).toBe('ov')
      expect(f.addRawFile).toHaveBeenCalled()
    } finally { await f.close() }
  })

  it('does not apply the threshold when the file store is unavailable or parseMaxBytes is zero', async () => {
    const unavailable = await fixture({ fileStore: false, parseMaxBytes: 1, parseFile: vi.fn(async () => '正文') })
    const disabled = await fixture({ parseMaxBytes: 0, parseFile: vi.fn(async () => '正文') })
    try {
      const first = await source(unavailable.dir, 'large.txt', Buffer.alloc(2048, 69))
      expect((await unavailable.context.import(scope, { title: '无文件库', type: '案例', author: '张三' }, first)).file.storage).toBe('db')
      const second = await source(disabled.dir, 'large.txt', Buffer.alloc(2048, 70))
      expect((await disabled.context.import(scope, { title: '关闭阈值', type: '案例', author: '张三' }, second)).file.storage).toBe('db')
    } finally { await unavailable.close(); await disabled.close() }
  })

  it('removes an archived original when its own note is deleted', async () => {
    const f = await fixture()
    try {
      const upload = await source(f.dir, 'remove.pdf', Buffer.alloc(2048, 71)), filePath = await f.store.adopt(upload.path)
      const saved = await f.files.save({ projectId: project.id, name: upload.name, mime: 'application/pdf', size: upload.size, storage: 'fs', filePath, createdBy: '张三' })
      const uri = 'viking://resources/客户/客户/归档项目/沉淀/2026-11-20_待删'
      const imports = { results: async () => [{ uri, requestId: 'remove-1', by: 'u1', tags: ['来源人=张三'], file: { id: saved.id } }] }
      const viking = vi.fn(async () => ({}))
      const context = createProjectContext({ viking, addMarkdown: f.addMarkdown, files: f.files, fileStore: f.store, imports })
      await context.removeOwnNote({ ...scope, principal: { kind: 'user', id: 'u1', name: '张三' } }, uri)
      await expect(f.store.open(filePath)).rejects.toMatchObject({ statusCode: 404 })
    } finally { await f.close() }
  })

  it('removes an adopted file when saving its record fails', async () => {
    const f = await fixture()
    try {
      f.files.save = vi.fn(() => { throw new Error('record failed') })
      const upload = await source(f.dir, 'save-failure.pdf', Buffer.alloc(2048, 72))
      await expect(f.context.import(scope, { title: '记录失败', type: '案例', author: '张三' }, upload)).rejects.toThrow('record failed')
      expect(await finalFiles(f.dir)).toEqual([])
    } finally { await f.close() }
  })

  it('removes an adopted file and record when writing the entry fails', async () => {
    const f = await fixture()
    try {
      const save = f.files.save.bind(f.files), saved = []
      f.files.save = vi.fn(async input => { const result = await save(input); saved.push(result.id); return result })
      f.addMarkdown.mockRejectedValue(new Error('entry failed'))
      const upload = await source(f.dir, 'entry-failure.pdf', Buffer.alloc(2048, 73))
      await expect(f.context.import(scope, { title: '条目失败', type: '案例', author: '张三' }, upload)).rejects.toThrow('entry failed')
      expect(await finalFiles(f.dir)).toEqual([])
      await expect(f.files.meta(saved[0])).resolves.toBeNull()
    } finally { await f.close() }
  })

  it('keeps the adopted file and record when the entry result is unknown', async () => {
    const f = await fixture()
    try {
      const save = f.files.save.bind(f.files), saved = []
      f.files.save = vi.fn(async input => { const result = await save(input); saved.push(result.id); return result })
      f.addMarkdown.mockRejectedValue(Object.assign(new Error('timeout'), { code: 'OV_IMPORT_TIMEOUT', rootUri: 'viking://entry' }))
      const upload = await source(f.dir, 'unknown.pdf', Buffer.alloc(2048, 74))
      await expect(f.context.import(scope, { title: '结果未知', type: '案例', author: '张三' }, upload)).rejects.toMatchObject({ code: 'IMPORT_UNCONFIRMED' })
      expect(await finalFiles(f.dir)).toHaveLength(1)
      await expect(f.files.meta(saved[0])).resolves.toMatchObject({ storage: 'fs' })
    } finally { await f.close() }
  })
})
