import { afterEach, expect, test, vi } from 'vitest'
import { natureOf, inferNature, buildContextTags, inferDocumentKind, normalizeTagValue, projectTagsForSpace } from '../server/context-tags.mjs'
import { addMarkdownResource, callOpenViking } from '../server/openviking.mjs'

const config = { openvikingUrl: 'https://ov.example', userApiKey: 'test-secret' }
const ok = result => new Response(JSON.stringify({ status: 'ok', result }), { status: 200 })
const fast = { pollIntervalMs: 0 }
afterEach(() => vi.unstubAllGlobals())

test('derives the default type from the document kind, most specific rule first', () => {
  expect(inferDocumentKind('示例咖啡审核规范 v3')).toEqual({ kind: '审核规范', type: '规范' })
  expect(inferDocumentKind('冻干咖啡 Brief')).toEqual({ kind: 'brief', type: '规范' })
  expect(inferDocumentKind('10-14 会议纪要')).toEqual({ kind: '会议纪要', type: '决策' })
  expect(inferDocumentKind('Q3 复盘')).toEqual({ kind: '复盘', type: '案例' })
  expect(inferDocumentKind('随手记')).toBeNull()
})

test('builds complete tags and marks incomplete ones for confirmation instead of guessing', () => {
  expect(buildContextTags({ type: '规范', kind: 'brief', project: '示例咖啡试点', source: '王小明' }))
    .toEqual(['type=规范', 'kind=brief', '项目=示例咖啡试点', '性质=原始', '来源人=王小明', '范围=项目', '状态=有效'])
  expect(buildContextTags({ source: '王小明' })).toEqual(['type=原料', '性质=原始', '来源人=王小明', '范围=项目', '状态=待确认'])
  expect(buildContextTags({ type: '规范', project: '示例咖啡试点', source: '王小明', scope: '宇宙' })).toContain('范围=项目')
})

test('nature is canonical on read, and older entries use only the source path or import record', () => {
  const root = 'viking://resources/客户/示例/项目'
  expect(natureOf(['性质=ai加工'])).toBe('AI加工')
  expect(natureOf(['性质=原始'])).toBe('原始')
  expect(natureOf(['性质=其他'])).toBe('')
  expect(buildContextTags({ nature: 'AI加工' })).toContain('性质=AI加工')
  for (const folder of ['群聊', '邮件', '会议', '知识库']) {
    const uri = root + '/' + folder + '/内容'
    expect(inferNature({ root, uri, record: {} })).toBe('原始')
    expect(inferNature({ root, uri, tags: ['性质=ai加工'] })).toBe('AI加工')
  }
  expect(inferNature({ root, uri: root + '/其他/会议/内容' })).toBe('未标注')
  expect(inferNature({ record: { file: { id: 'file' } } })).toBe('原始')
  expect(inferNature({ record: { requestId: 'mem-123', file: { id: 'file' } } })).toBe('AI加工')
  expect(inferNature({ record: {} })).toBe('AI加工')
})

test('keeps separators out of tag values so one value never splits into two tags', () => {
  expect(normalizeTagValue(' a=b,c\nd ')).toBe('a-b-c-d')
  expect(normalizeTagValue('x'.repeat(80))).toHaveLength(64)
})

test('tags a space with its single bound project and leaves shared spaces for a person', () => {
  const snapshot = {
    projects: [{ id: 'p1', name: '示例咖啡试点' }, { id: 'p2', name: '北山' }, { id: 'p3', name: '已删除', deletedAt: '2026-01-01' }],
    bindings: [{ spaceId: 's1', projectIds: ['p1'] }, { spaceId: 's2', projectIds: ['p1', 'p2'] }, { spaceId: 's3', projectIds: ['p3'] }],
  }
  expect(projectTagsForSpace(snapshot, 's1')).toEqual({ project: '示例咖啡试点' })
  expect(projectTagsForSpace(snapshot, 's2')).toEqual({})
  expect(projectTagsForSpace(snapshot, 's3')).toEqual({})
  expect(projectTagsForSpace(snapshot, 'unbound')).toEqual({})
})

test('submits waited imports asynchronously and returns only after the task completes', async () => {
  const fetcher = vi.fn()
    .mockResolvedValueOnce(ok({ temp_file_id: 'tmp-1' }))
    .mockResolvedValueOnce(ok({ status: 'success', task_id: 'task-1', root_uri: 'viking://resources/demo/a' }))
    .mockResolvedValueOnce(ok({ task_id: 'task-1', status: 'running' }))
    .mockResolvedValueOnce(ok({ task_id: 'task-1', status: 'completed', result: { status: 'success', root_uri: 'viking://resources/demo/a' } }))
  vi.stubGlobal('fetch', fetcher)
  const result = await addMarkdownResource(config, { content: '# a', fileName: 'a.md', parent: 'viking://resources/demo', tags: ['type=规范', 'bad tag', '项目=示例咖啡试点'] }, fast)
  expect(result).toMatchObject({ root_uri: 'viking://resources/demo/a', task_id: 'task-1' })
  const body = JSON.parse(fetcher.mock.calls[1][1].body)
  expect(body).toMatchObject({ wait: false, tags: ['type=规范', '项目=示例咖啡试点'] })
  expect(String(fetcher.mock.calls[2][0])).toContain('/api/v1/tasks/task-1')
  expect(fetcher).toHaveBeenCalledTimes(4)
})

test('a failed import task is reported as a failure, not as an imported resource', async () => {
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(ok({ temp_file_id: 'tmp-1' }))
    .mockResolvedValueOnce(ok({ task_id: 'task-1', root_uri: 'viking://resources/demo/a' }))
    .mockResolvedValueOnce(ok({ task_id: 'task-1', status: 'failed', error: 'parse error' })))
  await expect(addMarkdownResource(config, { content: '# a', fileName: 'a.md' }, fast)).rejects.toThrow('parse error')
})

test('an expired task falls back to the resource itself', async () => {
  const fetcher = vi.fn()
    .mockResolvedValueOnce(ok({ temp_file_id: 'tmp-1' }))
    .mockResolvedValueOnce(ok({ task_id: 'task-1', root_uri: 'viking://resources/demo/a' }))
    .mockResolvedValueOnce(new Response('{"status":"error","error":{"code":"NOT_FOUND"}}', { status: 404 }))
    .mockResolvedValueOnce(ok({ uri: 'viking://resources/demo/a' }))
  vi.stubGlobal('fetch', fetcher)
  await expect(addMarkdownResource(config, { content: '# a', fileName: 'a.md' }, fast)).resolves.toMatchObject({ root_uri: 'viking://resources/demo/a' })
  expect(String(fetcher.mock.calls[3][0])).toContain('/api/v1/fs/stat')
})

test('stops polling at the import deadline with a distinct, non-retryable error', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url) => String(url).includes('/tasks/')
    ? ok({ task_id: 'task-1', status: 'running' })
    : ok({ task_id: 'task-1', root_uri: 'viking://resources/demo/a' })))
  const error = await callOpenViking(config, 'add', { path: 'https://example.test/doc', parent: 'viking://resources/demo' }, { importTimeoutMs: 30, pollIntervalMs: 10 }).catch(e => e)
  expect(error.code).toBe('OV_IMPORT_TIMEOUT')
  expect(error.taskId).toBe('task-1')
})

test('watch imports keep their original single-request semantics', async () => {
  const fetcher = vi.fn(async () => ok({ root_uri: 'viking://resources/demo/a' }))
  vi.stubGlobal('fetch', fetcher)
  await callOpenViking(config, 'add', { path: 'https://example.test/doc', parent: 'viking://resources/demo', watchInterval: 5 })
  expect(fetcher).toHaveBeenCalledTimes(1)
  expect(JSON.parse(fetcher.mock.calls[0][1].body)).toMatchObject({ wait: true, watch_interval: 5 })
})

test('carries client and industry from projects, and scopes shared spaces to what their projects have in common', () => {
  const snapshot = {
    projects: [
      { id: 'p1', name: '示例咖啡试点', client: '示例咖啡', industry: '咖啡' },
      { id: 'p2', name: '示例咖啡二期', client: '示例咖啡', industry: '咖啡' },
      { id: 'p3', name: '示例食品试点', client: '示例食品', industry: '咖啡' },
      { id: 'p4', name: '北山', client: '北山', industry: '酒店' },
    ],
    bindings: [
      { spaceId: 'one', projectIds: ['p1'] }, { spaceId: 'sameClient', projectIds: ['p1', 'p2'] },
      { spaceId: 'sameIndustry', projectIds: ['p1', 'p3'] }, { spaceId: 'mixed', projectIds: ['p1', 'p4'] },
    ],
  }
  expect(projectTagsForSpace(snapshot, 'one')).toEqual({ project: '示例咖啡试点', client: '示例咖啡', industry: '咖啡' })
  expect(projectTagsForSpace(snapshot, 'sameClient')).toEqual({ client: '示例咖啡', industry: '咖啡', scope: '客户' })
  expect(projectTagsForSpace(snapshot, 'sameIndustry')).toEqual({ industry: '咖啡', scope: '行业' })
  expect(projectTagsForSpace(snapshot, 'mixed')).toEqual({})
  expect(buildContextTags({ type: '规范', client: '示例咖啡', scope: '客户', source: '王小明' }))
    .toEqual(['type=规范', '客户=示例咖啡', '性质=原始', '来源人=王小明', '范围=客户', '状态=有效'])
})
