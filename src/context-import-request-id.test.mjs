// @vitest-environment node
import { createHash } from 'node:crypto'
import { expect, test, vi } from 'vitest'
import { createProjectContext } from '../server/context-api.mjs'
import { createMemoryContextImportStore } from '../server/context-imports.mjs'
import { createMemoryContextFileStore } from '../server/context-files.mjs'
import { errorMessage } from '../server/i18n/index.mjs'

/** A refusal as someone reading Chinese is told it (docs/i18n.md): its code and status, and its words in Chinese. */
async function refusal(promise) {
  const error = await promise.then(() => { throw new Error('expected a refusal') }, e => e)
  return Object.assign({ ...error }, { message: errorMessage(error, 'zh-CN') })
}

const project = { id: '11111111-2222-4333-8444-555555555555', name: '示例咖啡试点', client: '示例咖啡', industry: '咖啡' }
const root = 'viking://resources/客户/示例咖啡/示例咖啡试点'
const scope = { project, config: { openvikingUrl: 'http://unused.invalid' }, principal: { kind: 'system', name: '示例分析' } }
const valid = { title: '9月评论分析', content: '结论：好评为主。', type: '案例', kind: '数据分析报告', author: '报告服务', requestId: 'example-report-0001' }
const conflict = { uri: `${root}/知识库/已有.md`, score: 0.9, abstract: '已有' }

function fixture({ hits = [], imports = createMemoryContextImportStore(), addMarkdown, addRawFile, files, promotions = null, fetchFile } = {}) {
  const viking = vi.fn(async () => ({ resources: hits }))
  addMarkdown ??= vi.fn(async (_config, input) => ({ root_uri: `${input.parent}/${input.fileName}` }))
  return { viking, addMarkdown, imports, context: createProjectContext({ viking, addMarkdown, addRawFile, imports, files, promotions, ...(fetchFile ? { fetchFile } : {}) }) }
}
const removed = viking => viking.mock.calls.filter(([, action]) => action === 'rm').map(([, , input]) => input.uri)

test('a resend with the same requestId returns the first response without writing again', async () => {
  const { context, addMarkdown } = fixture()
  const first = await context.import(scope, valid)
  expect(first).toMatchObject({ status: 'ok', requestId: valid.requestId, replayed: false })
  const again = await context.import(scope, { ...valid, tags: [] })
  expect(again).toEqual({ ...first, replayed: true })
  expect(addMarkdown).toHaveBeenCalledTimes(1)
})

test('the same requestId with new content replaces the earlier document', async () => {
  const { context, viking, addMarkdown } = fixture()
  const first = await context.import(scope, valid)
  const latest = await context.import(scope, { ...valid, content: '结论：差评变多。' })
  expect(latest).toMatchObject({ status: 'ok', requestId: valid.requestId, replayed: false, replaced: first.uri })
  expect(removed(viking)).toEqual([first.uri])
  expect(addMarkdown).toHaveBeenCalledTimes(2)
  expect(addMarkdown.mock.calls[1][1].content).toContain('差评变多')
  // Resending the latest version is still a replay, and going back to the first content replaces again.
  expect(await context.import(scope, { ...valid, content: '结论：差评变多。' })).toEqual({ ...latest, replayed: true })
  await expect(context.import(scope, valid)).resolves.toMatchObject({ replayed: false, replaced: latest.uri })
  expect(addMarkdown).toHaveBeenCalledTimes(3)
})

test('replacing also drops the earlier original file', async () => {
  const files = createMemoryContextFileStore()
  const fetchFile = vi.fn(async url => ({ name: url.endsWith('2') ? '报告2.pdf' : '报告1.pdf', size: 4, buffer: Buffer.from('%PDF') }))
  const { context } = fixture({ files, fetchFile })
  const first = await context.import(scope, { ...valid, file: { url: 'https://example.com/r1' } })
  expect(await files.get(first.file.id)).toBeTruthy()
  const latest = await context.import(scope, { ...valid, file: { url: 'https://example.com/r2' } })
  expect(await files.get(first.file.id)).toBeNull()
  expect(await files.get(latest.file.id)).toBeTruthy()
})

test('a version shared to a department or the company is not replaced automatically', async () => {
  const shares = []
  const promotions = { list: vi.fn(async () => shares), visibleFor: async () => ({ tags: [], entries: [] }) }
  const { context, viking, addMarkdown } = fixture({ promotions })
  const first = await context.import(scope, valid)
  shares.push({ uri: first.uri, status: 'approved', target: 'company' })
  await expect(context.import(scope, { ...valid, content: '结论：差评变多。' })).rejects.toMatchObject({ statusCode: 409, code: 'REQUEST_ID_SHARED' })
  expect(removed(viking)).toEqual([])
  shares[0].status = 'revoked'
  await expect(context.import(scope, { ...valid, content: '结论：差评变多。' })).resolves.toMatchObject({ replaced: first.uri })
  expect(addMarkdown).toHaveBeenCalledTimes(2)
})

test('if the earlier document cannot be removed nothing changes and the push can be retried', async () => {
  const { context, viking, addMarkdown } = fixture()
  const first = await context.import(scope, valid)
  viking.mockImplementationOnce(async () => { throw new Error('OV 超时') })
  await expect(context.import(scope, { ...valid, content: '结论：差评变多。' })).rejects.toThrow('OV 超时')
  expect(addMarkdown).toHaveBeenCalledTimes(1)
  expect(await context.import(scope, valid)).toEqual({ ...first, replayed: true })
  await expect(context.import(scope, { ...valid, content: '结论：差评变多。' })).resolves.toMatchObject({ replaced: first.uri })
})

test('a resend after the document was deleted writes it again instead of replaying a missing document', async () => {
  const deleted = new Set()
  // Writing a document makes it exist again, even at a path that was deleted before.
  const addMarkdown = vi.fn(async (_config, input) => { const uri = `${input.parent}/${input.fileName}`; deleted.delete(uri); return { root_uri: uri } })
  const { context, viking } = fixture({ addMarkdown })
  const first = await context.import(scope, valid)
  deleted.add(first.uri)
  viking.mockImplementation(async (_config, action, input) => {
    if (action === 'ls' && deleted.has(input.uri)) throw new Error('RESOURCE_NOT_FOUND')
    return { resources: [] }
  })
  await expect(context.import(scope, valid)).resolves.toMatchObject({ replayed: false })
  await expect(context.import(scope, valid)).resolves.toMatchObject({ replayed: true })
  expect(addMarkdown).toHaveBeenCalledTimes(2)
})

test('requestIds are separate per project', async () => {
  const { context, addMarkdown } = fixture()
  await context.import(scope, valid)
  const other = await context.import({ ...scope, project: { ...project, id: '99999999-2222-4333-8444-555555555555', name: '示例汽车甲', client: '示例汽车甲' } }, valid)
  expect(other.replayed).toBe(false)
  expect(addMarkdown).toHaveBeenCalledTimes(2)
})

test('a resend while the first import is still running is told to retry later', async () => {
  let finish
  const addMarkdown = vi.fn((_config, input) => new Promise(resolve => { finish = () => resolve({ root_uri: `${input.parent}/${input.fileName}` }) }))
  const { context } = fixture({ addMarkdown })
  const first = context.import(scope, valid)
  await vi.waitFor(() => expect(addMarkdown).toHaveBeenCalled())
  await expect(context.import(scope, valid)).rejects.toMatchObject({ statusCode: 409, code: 'IMPORT_IN_PROGRESS' })
  finish()
  await expect(first).resolves.toMatchObject({ replayed: false })
  await expect(context.import(scope, valid)).resolves.toMatchObject({ replayed: true })
})

test('a failed import releases the requestId so the same request can be retried', async () => {
  const addMarkdown = vi.fn()
    .mockRejectedValueOnce(new Error('OV 超时'))
    .mockImplementation(async (_config, input) => ({ root_uri: `${input.parent}/${input.fileName}` }))
  const { context } = fixture({ addMarkdown })
  await expect(context.import(scope, valid)).rejects.toThrow('OV 超时')
  await expect(context.import(scope, valid)).resolves.toMatchObject({ status: 'ok', replayed: false })
  expect(addMarkdown).toHaveBeenCalledTimes(2)
})

test('a request stopped by CONTEXT_CONFLICT can be confirmed with the same requestId', async () => {
  const { context, addMarkdown } = fixture({ hits: [conflict] })
  const decision = { ...valid, type: '决策' }
  await expect(context.import(scope, decision)).rejects.toMatchObject({ code: 'CONTEXT_CONFLICT' })
  await expect(context.import(scope, { ...decision, confirmConflicts: true })).resolves.toMatchObject({ status: 'ok', replayed: false })
  expect(addMarkdown).toHaveBeenCalledTimes(1)
})

test('a pending claim left by a crash can be taken over once it is stale', async () => {
  let now = 0
  const imports = createMemoryContextImportStore({ now: () => now, staleMs: 1000 })
  const { context } = fixture({ imports })
  await imports.claim(project.id, valid.requestId, 'x'.repeat(64))
  await expect(context.import(scope, valid)).rejects.toMatchObject({ code: 'IMPORT_IN_PROGRESS' })
  now = 2000
  await expect(context.import(scope, valid)).resolves.toMatchObject({ replayed: false })
})

test.each([['too short', 'abc'], ['bad characters', 'id with space'], ['too long', 'a'.repeat(129)], ['not a string', 12345678]])('requestId %s is rejected before any write', async (_label, requestId) => {
  const { context, addMarkdown } = fixture()
  await expect(context.import(scope, { ...valid, requestId })).rejects.toMatchObject({ statusCode: 400 })
  expect(addMarkdown).not.toHaveBeenCalled()
})

test('without a requestId store a requestId is refused, and imports without one still work', async () => {
  const addMarkdown = vi.fn(async (_config, input) => ({ root_uri: `${input.parent}/${input.fileName}` }))
  const context = createProjectContext({ viking: vi.fn(), addMarkdown })
  await expect(context.import(scope, valid)).rejects.toMatchObject({ statusCode: 503 })
  const { requestId: _omit, ...plain } = valid
  await expect(context.import(scope, plain)).resolves.toMatchObject({ status: 'ok' })
  expect((await context.import(scope, plain)).replayed).toBeUndefined()
})

test('internal retries recognize pre-nature records, including an unconfirmed import', async () => {
  const { context, imports, addMarkdown } = fixture()
  const user = { ...scope, principal: { kind: 'user', id: '1' } }
  const first = await context.import(user, valid)
  const tags = first.tags.filter(tag => !tag.startsWith('性质='))
  await imports.complete(project.id, valid.requestId, { ...first, tags, unconfirmed: true })
  expect(await context.import(user, valid, undefined, { nature: 'AI加工' })).toMatchObject({ uri: first.uri, tags, replayed: true })
  expect(addMarkdown).toHaveBeenCalledTimes(1)
})

test('changing only the internal nature replaces the stored version under the same request id', async () => {
  const { context, addMarkdown, imports } = fixture()
  const user = { ...scope, principal: { kind: 'user', id: '1' } }
  const push = nature => context.import(user, valid, undefined, { nature })
  const first = await push('AI加工')
  const second = await push('原始')
  expect(first.tags).toContain('性质=AI加工')
  expect(second).toMatchObject({ replaced: first.uri, replayed: false })
  expect(second.tags.filter(tag => tag.startsWith('性质='))).toEqual(['性质=原始'])
  expect((await imports.results(project.id))[0].tags).toEqual(second.tags)
  expect(await push('原始')).toEqual({ ...second, by: user.principal.id, replayed: true })
  expect(addMarkdown).toHaveBeenCalledTimes(2)
})

test('a write whose answer never came back says so, and the next push finds it instead of writing a second copy', async () => {
  const lost = Object.assign(new Error('已提交给 OpenViking，但没等到处理结果'), { code: 'OV_IMPORT_UNCONFIRMED', rootUri: `${root}/沉淀/2026-11-06_逐字稿` })
  const addMarkdown = vi.fn().mockRejectedValueOnce(lost).mockImplementation(async (_config, input) => ({ root_uri: `${input.parent}/${input.fileName}` }))
  const { context, viking } = fixture({ addMarkdown })
  const error = await context.import(scope, valid).catch(e => e)
  expect(error).toMatchObject({ statusCode: 503, code: 'IMPORT_UNCONFIRMED', uri: lost.rootUri })
  expect(errorMessage(error, 'zh-CN')).toContain('很可能已经存进去了')
  expect(errorMessage(error, 'zh-CN')).toContain(lost.rootUri)
  // The store is reachable again and the entry is there: the push returns it, nothing is written.
  viking.mockResolvedValue([{ uri: `${lost.rootUri}/x.md` }])
  const again = await context.import(scope, valid)
  expect(again).toMatchObject({ uri: lost.rootUri, replayed: true, requestId: valid.requestId })
  expect(again.tags).toContain('性质=原始')
  expect(again.unconfirmed).toBeUndefined()
  expect(addMarkdown).toHaveBeenCalledTimes(1)
  // Settled for good: a third push replays without asking again.
  await expect(context.import(scope, valid)).resolves.toMatchObject({ uri: lost.rootUri, replayed: true })
})

test('an unconfirmed write that never landed is written on the next push; an unreachable store writes nothing', async () => {
  const lost = Object.assign(new Error('x'), { code: 'OV_IMPORT_UNCONFIRMED', rootUri: `${root}/沉淀/2026-11-06_逐字稿` })
  const addMarkdown = vi.fn().mockRejectedValueOnce(lost).mockImplementation(async (_config, input) => ({ root_uri: `${input.parent}/${input.fileName}` }))
  const { context, viking } = fixture({ addMarkdown })
  await expect(context.import(scope, valid)).rejects.toMatchObject({ code: 'IMPORT_UNCONFIRMED' })
  viking.mockRejectedValue(Object.assign(new Error('OpenViking 连接失败（OV_CONNECTION）'), { code: 'OV_CONNECTION' }))
  await expect(context.import(scope, valid)).rejects.toMatchObject({ statusCode: 503, code: 'IMPORT_UNCONFIRMED', uri: lost.rootUri })
  expect(addMarkdown).toHaveBeenCalledTimes(1)
  viking.mockRejectedValue(new Error('RESOURCE_NOT_FOUND'))
  await expect(context.import(scope, valid)).resolves.toMatchObject({ replayed: false, status: 'ok' })
  expect(addMarkdown).toHaveBeenCalledTimes(2)
})

test('without a requestId the same content is still written once; other content and files by URL are written as before', async () => {
  const { context, addMarkdown } = fixture()
  const { requestId: _omit, ...plain } = valid
  const first = await context.import(scope, plain)
  expect(first).toMatchObject({ status: 'ok', replayed: false, requestId: expect.stringMatching(/^auto-[0-9a-f]{48}$/) })
  expect(await context.import(scope, plain)).toEqual({ ...first, replayed: true })
  expect(addMarkdown).toHaveBeenCalledTimes(1)
  await context.import(scope, { ...plain, content: '结论：差评变多。' })
  expect(addMarkdown).toHaveBeenCalledTimes(2)
  const files = createMemoryContextFileStore()
  const fetchFile = vi.fn(async () => ({ name: '报告.pdf', size: 4, buffer: Buffer.from('%PDF') }))
  const byUrl = fixture({ files, fetchFile })
  await byUrl.context.import(scope, { ...plain, file: { url: 'https://example.com/r1' } })
  await byUrl.context.import(scope, { ...plain, file: { url: 'https://example.com/r1' } })
  expect(byUrl.addMarkdown).toHaveBeenCalledTimes(2)
})

test('replacement removes the old entry and its media without waiting for directory summaries', async () => {
  const raw = root + '/原文件/clip.mp4'
  const { context, viking } = fixture({
    files: createMemoryContextFileStore(),
    fetchFile: async () => ({ name: 'clip.mp4', size: 1, buffer: Buffer.from('a') }),
    addRawFile: async () => ({ fileUri: raw }),
  })
  const first = await context.import(scope, { ...valid, file: { url: 'https://example.com/clip.mp4' } })
  viking.mockImplementation(async (_config, action, input) => {
    if (action === 'rm' && input.wait !== false) throw Object.assign(new Error('timeout'), { code: 'OV_TIMEOUT', retryable: true, openvikingError: true })
    return {}
  })
  expect(await context.import(scope, valid)).toMatchObject({ replaced: first.uri, replayed: false })
  expect(viking.mock.calls.filter(([, action]) => action === 'rm').map(([, , input]) => input)).toEqual([
    { uri: first.uri, wait: false }, { uri: raw, wait: false },
  ])
})

test('both media and entry tasks must finish before replay uses the final entry address', async () => {
  let entryStatus = 'running'
  const never = new Promise(() => {}), files = createMemoryContextFileStore()
  const { context, imports, viking } = fixture({
    files, fetchFile: async () => ({ name: 'clip.mp4', size: 1, buffer: Buffer.from('a') }),
    addRawFile: async () => ({ fileUri: root + '/original', settled: never, task_id: 'media' }),
    addMarkdown: async () => ({ root_uri: root + '/entry', settled: never, task_id: 'entry' }),
  })
  const input = { ...valid, file: { url: 'https://example.com/clip.mp4' } }
  await context.import(scope, input, undefined, { returnWhenStored: true })
  expect((await imports.results(project.id))[0].processingTasks).toEqual([{ id: 'media', entry: false }, { id: 'entry', entry: true }])
  viking.mockImplementation(async (_config, action, { id }) => action !== 'task' ? {} : id === 'media'
    ? { status: 'failed', error: 'media index failed' }
    : { status: entryStatus, result: { root_uri: root + '/entry_1' } })
  expect(await refusal(context.import(scope, valid))).toMatchObject({ code: 'IMPORT_IN_PROGRESS', message: expect.stringContaining('上一版刚存进来') })
  entryStatus = 'completed'
  // Now that both have ended the new version takes the mark off and is told to push once more; the record names the
  // final address and keeps what went wrong with the original file.
  expect(await refusal(context.import(scope, valid))).toMatchObject({ code: 'IMPORT_IN_PROGRESS', message: expect.stringContaining('再推一次') })
  expect(await context.import(scope, input)).toMatchObject({ uri: root + '/entry_1', processingError: 'media index failed', replayed: true })
})

test('of two new versions pushed at once one takes the record; the other is told to retry and leaves that record alone', async () => {
  const { context, addMarkdown } = fixture()
  const first = await context.import(scope, valid)
  const contents = ['结论：差评变多。', '结论：中评变多。']
  const pushes = await Promise.allSettled(contents.map(content => context.import(scope, { ...valid, content })))
  const won = pushes.findIndex(push => push.status === 'fulfilled'), lost = pushes.findIndex(push => push.status === 'rejected')
  expect([won, lost].sort()).toEqual([0, 1])
  expect(pushes[lost].reason).toMatchObject({ statusCode: 409, code: 'IMPORT_IN_PROGRESS' })
  expect(pushes[won].value).toMatchObject({ replaced: first.uri, replayed: false })
  expect(addMarkdown).toHaveBeenCalledTimes(2)
  // The record is the winner's and still there (the other push used to give it up as its own, so the winner's content
  // was written a second time on the next push): its content replays, the other content is a new version of it.
  await expect(context.import(scope, { ...valid, content: contents[won] })).resolves.toMatchObject({ uri: pushes[won].value.uri, replayed: true })
  expect(addMarkdown).toHaveBeenCalledTimes(2)
  await expect(context.import(scope, { ...valid, content: contents[lost] })).resolves.toMatchObject({ replaced: pushes[won].value.uri, replayed: false })
})

test('how the background parts ended: one unknown end keeps the mark whatever else is known; a known failure keeps the final address too', async () => {
  const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b }); return { promise, resolve, reject } }
  const tick = () => new Promise(resolve => setTimeout(resolve, 5))
  const failed = () => Object.assign(new Error('OpenViking 导入失败：media index failed'), { code: 'OV_IMPORT_FAILED' })
  const start = async () => {
    const media = deferred(), entry = deferred()
    const { context, imports } = fixture({
      files: createMemoryContextFileStore(), fetchFile: async () => ({ name: 'clip.mp4', size: 1, buffer: Buffer.from('a') }),
      addRawFile: async () => ({ fileUri: root + '/original', settled: media.promise, task_id: 'media' }),
      addMarkdown: async () => ({ root_uri: root + '/entry', settled: entry.promise, task_id: 'entry' }),
    })
    await context.import(scope, { ...valid, file: { url: 'https://example.com/clip.mp4' } }, undefined, { returnWhenStored: true })
    return { media, entry, record: async () => (await imports.results(project.id))[0] }
  }
  // The original file failed for certain, the entry's own task was lost touch with: nothing is known about the entry,
  // so the mark and the task ids stay for the next push to ask about.
  const unknown = await start()
  unknown.media.reject(failed())
  unknown.entry.reject(Object.assign(new Error('没等到处理结果'), { code: 'OV_IMPORT_UNCONFIRMED' }))
  await tick()
  expect(await unknown.record()).toMatchObject({ uri: root + '/entry', importId: expect.any(String), processingSince: expect.any(String), processingTasks: [{ id: 'media', entry: false }, { id: 'entry', entry: true }] })
  expect((await unknown.record()).processingError).toBeUndefined()
  // The original file failed, the entry ended under another name: both are kept.
  const renamed = await start()
  renamed.media.reject(failed())
  renamed.entry.resolve({ root_uri: root + '/entry_1' })
  await tick()
  const record = await renamed.record()
  expect(record).toMatchObject({ uri: root + '/entry_1', processingError: expect.stringContaining('media index failed') })
  expect(JSON.stringify(record)).not.toMatch(/importId|processingSince|processingTasks/)
})

test('v1.1 automatic request fingerprint replays before kind aliases are resolved', async () => {
  const { context, imports, addMarkdown } = fixture()
  const input = { title: '培训', content: '正文', type: '案例', kind: '会议记录', author: '甲' }
  const fingerprint = createHash('sha256').update(JSON.stringify({
    title: '培训', content: '正文', file: null, type: '案例', kind: '会议记录', author: '甲', tags: [],
  })).digest('hex')
  const id = 'auto-' + fingerprint.slice(0, 48)
  await imports.claim(project.id, id, fingerprint)
  await imports.complete(project.id, id, { uri: root + '/沉淀/2026-12-01_培训', tags: ['kind=会议记录'] })
  expect(await context.import(scope, input)).toMatchObject({ replayed: true, requestId: id, tags: ['kind=会议记录'] })
  expect(addMarkdown).not.toHaveBeenCalled()
  const fresh = await context.import(scope, { ...input, title: '培训二' })
  expect(fresh.tags).toEqual(expect.arrayContaining(['kind=会议纪要', 'type=案例']))
})
