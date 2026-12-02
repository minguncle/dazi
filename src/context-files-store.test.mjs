// @vitest-environment node
import { expect, test } from 'vitest'
import { createProjectContext } from '../server/context-api.mjs'
import { createMemoryContextFileStore } from '../server/context-files.mjs'
import { errorMessage } from '../server/i18n/index.mjs'

test('fs context files use metadata and paths without reading data', async () => {
  const row = { id: 'a'.repeat(32), projectId: 'p', name: 'big.bin', mime: 'application/octet-stream', size: 3, storage: 'fs', filePath: 'files/aa/file', data: null }
  let savedInput
  const files = {
    async save(input) { savedInput = input; return { id: row.id, storage: 'fs' } },
    async meta() { return { ...row } },
    async get() { throw new Error('get(data) must not be called') },
  }
  const context = createProjectContext({ files, fileStore: { available: () => true, open: async path => ({ path: `/tmp/${path}`, size: 3 }), remove: async () => {} }, viking: async () => [] })
  const scope = { project: { id: 'p', name: 'P', client: 'C' }, config: {}, principal: { kind: 'user', id: 'u', name: 'U' } }
  expect(await context.keepStoredFile(scope, { id: row.id, name: row.name, size: row.size, filePath: row.filePath })).toMatchObject({ fileId: row.id, fileSize: 3 })
  expect(savedInput.id).toBe(row.id)
  expect(await context.file(scope, row.id)).toEqual({ name: row.name, mime: row.mime, size: 3, path: '/tmp/files/aa/file' })
  expect(await context.keptFile(scope, row.id)).toEqual({ fileId: row.id, fileName: row.name, fileSize: 3 })
})

test('memory context file store makes an explicit idempotent record idempotent', async () => {
  const store = createMemoryContextFileStore(), id = 'b'.repeat(32)
  const input = { id, projectId: 'p', name: 'big.bin', mime: 'application/octet-stream', size: 3, storage: 'fs', filePath: 'files/bb/file' }
  await expect(store.save(input)).resolves.toEqual({ id, storage: 'fs' })
  await expect(store.save(input)).resolves.toEqual({ id, storage: 'fs', existed: true })
  await expect(store.meta(id)).resolves.toMatchObject({ id, projectId: 'p', filePath: input.filePath })
  // The conflict has a code of its own, and its words in Chinese for someone who reads Chinese (docs/i18n.md).
  const conflict = await store.save({ ...input, projectId: 'other' }).catch(error => error)
  expect(conflict).toMatchObject({ statusCode: 409, code: 'CONTEXT_FILE_RECORD_CONFLICT' })
  expect(errorMessage(conflict, 'zh-CN')).toBe('文件记录冲突')
  const moved = await store.save({ ...input, filePath: 'files/cc/file' }).catch(error => error)
  expect(moved).toMatchObject({ statusCode: 409, code: 'CONTEXT_FILE_RECORD_CONFLICT' })
  expect(errorMessage(moved, 'zh-CN')).toBe('文件记录冲突')
  expect(errorMessage(moved, 'en')).toBe('This file record conflicts with an existing one.')
  await expect(store.save({ ...input, id: 'B'.repeat(32) })).rejects.toMatchObject({ statusCode: 400, code: 'REQUEST_INVALID' })
})
