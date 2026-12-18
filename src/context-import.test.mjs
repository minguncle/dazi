// @vitest-environment node
import { expect, test, vi } from 'vitest'
import express from 'express'
import { execFile, spawn, spawnSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import JSZip from 'jszip'
import { programGenerated } from '../server/file-parse.mjs'
import { createProjectContext } from '../server/context-api.mjs'
import { registerProjectSkillRoutes } from '../server/knowledge-base-project-skill-routes.mjs'
import { createMemoryContextFileStore } from '../server/context-files.mjs'
import { createMemoryContextImportStore } from '../server/context-imports.mjs'
import { isolatedDaziEnv } from './test/dazi-env.mjs'
import { PYTHON_CHILD_TIMEOUT_MS } from './test/python-timeouts.mjs'
import { copySkillScripts } from './test/skill-scripts.mjs'
import { errorMessage } from '../server/i18n/index.mjs'

/** A refusal as someone reading Chinese (or `locale`) is told it (docs/i18n.md): its code and status, and its words. */
async function refusal(promise, locale = 'zh-CN') {
  const error = await promise.then(() => { throw new Error('expected a refusal') }, e => e)
  return Object.assign({ ...error }, { message: errorMessage(error, locale) })
}

const project = { id: '11111111-2222-4333-8444-555555555555', name: '示例咖啡试点', client: '示例咖啡', industry: '咖啡' }
const root = 'viking://resources/客户/示例咖啡/示例咖啡试点'
const parent = `${root}/沉淀`
const scope = { project, config: { openvikingUrl: 'http://unused.invalid' } }
const valid = { title: '早餐要求', content: '展示产品和早餐搭配。', type: '案例', author: '严七' }
const conflict = { uri: `${root}/知识库/已有要求.md`, score: 0.9, abstract: '已有早餐要求' }
const must = value => ({ op: 'must', field: 'search_tags', conds: [value] })
const excluded = { op: 'must_not', field: 'search_tags', conds: ['状态=已过期', '状态=已迁移'] }

function fixture(hits = []) {
  const viking = vi.fn(async () => ({ resources: hits }))
  const addMarkdown = vi.fn(async (_config, input) => ({ root_uri: `${input.parent}/${input.fileName}` }))
  return { viking, addMarkdown, context: createProjectContext({ viking, addMarkdown }) }
}

test.each([
  ['missing title', { title: undefined }], ['empty title', { title: '  ' }], ['non-string title', { title: 123 }],
  ['long title', { title: '题'.repeat(121) }], ['slash title', { title: 'a/b' }], ['backslash title', { title: 'a\\b' }],
  ['newline title', { title: 'a\nb' }], ['control title', { title: 'a\u007fb' }],
  ['missing content', { content: undefined }], ['empty content', { content: '' }], ['blank content', { content: ' \n' }],
  ['non-string content', { content: {} }], ['large UTF-8 content', { content: '中'.repeat(699051) }],
  ['missing type', { type: undefined }], ['unknown type', { type: '其他' }], ['structured data', { type: '数据' }],
  ['missing author', { author: undefined }], ['empty author', { author: ' ' }], ['long author', { author: '人'.repeat(41) }],
  ['non-string author', { author: [] }], ['empty kind', { kind: ' ' }], ['non-string kind', { kind: 1 }],
  ['non-boolean confirmation', { confirmConflicts: 'true' }],
  ['tags must be an array', { tags: '产品=标准版' }], ['too many tags', { tags: Array(11).fill('产品=标准版') }],
  ['non-string tag', { tags: [1] }], ['missing equals', { tags: ['产品'] }], ['extra equals', { tags: ['产品=黑=标'] }],
  ['empty tag value', { tags: ['产品= '] }], ['empty tag key', { tags: ['=标准版'] }], ['unknown key', { tags: ['部门=研发'] }],
  ['unknown status', { tags: ['状态=乱写'] }], ['unknown nature', { tags: ['性质=其他'] }],
  ...['type', '项目', '客户', '行业', '来源人', '敏感'].map(key => [`reserved ${key}`, { tags: [`${key}=其他`] }]),
  ['malformed date', { tags: ['日期=2026-1-01'] }], ['invalid date', { tags: ['日期=2026-02-30'] }],
  ['invalid month', { tags: ['日期=2026-13-01'] }], ['invalid leap day', { tags: ['日期=2025-02-29'] }],
  ['duplicate key', { tags: ['产品=标准版', '产品=基础版'] }], ['conflicting kind', { kind: 'brief', tags: ['kind=SOP'] }],
])('import rejects %s before any upstream call', async (_label, patch) => {
  const { context, addMarkdown, viking } = fixture()
  await expect(context.import(scope, { ...valid, ...patch })).rejects.toMatchObject({ statusCode: 400 })
  expect(addMarkdown).not.toHaveBeenCalled()
  expect(viking).not.toHaveBeenCalled()
})

test('import returns 503 when the writer is unavailable', async () => {
  const viking = vi.fn()
  expect(await refusal(createProjectContext({ viking }).import(scope, valid))).toMatchObject({ statusCode: 503, code: 'CONTEXT_IMPORT_UNAVAILABLE', message: '导入暂不可用' })
  expect(viking).not.toHaveBeenCalled()
})

test('a caller can set 状态 and an expired entry skips the conflict check', async () => {
  const { context, addMarkdown, viking } = fixture()
  await context.import(scope, { ...valid, type: '规范', tags: ['状态=已过期'] })
  expect(JSON.stringify(addMarkdown.mock.calls[0])).toContain('状态=已过期')
  expect(viking.mock.calls.filter(([, action]) => action === 'find')).toHaveLength(0)
})

test('a caller value for 范围 is ignored, not an error', async () => {
  const { context, addMarkdown } = fixture()
  await context.import(scope, { ...valid, tags: ['范围=公司'] })
  const call = JSON.stringify(addMarkdown.mock.calls[0])
  expect(call).toContain('范围=项目')
  expect(call).not.toContain('范围=公司')
})

test('import assembles ordered tags using current standard names and the project directory', async t => {
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-20T16:01:00Z'))
  t.onTestFinished(() => vi.restoreAllMocks())
  const { context, addMarkdown, viking } = fixture()
  const result = await context.import(scope, { ...valid, title: ' 早餐:搭配? ', kind: '复盘', tags: ['日期=2024-02-29', '场景=早餐', '产品=DemoCoffee标准版'] })
  const tags = ['type=案例', 'kind=复盘', '项目=示例咖啡试点', '客户=示例咖啡', '行业=咖啡', '产品=标准版', '场景=早餐', '日期=2024-02-29', '性质=AI加工', '来源人=严七', '范围=项目', '状态=有效']
  expect(result).toEqual({ uri: `${parent}/2026-10-21_早餐-搭配-.md`, parent, tags, status: 'ok', conflicts: [], natureReason: '直接提交了文字。' })
  // Kept whole: the store would otherwise cut it at its headings, and the parts carry no order of their own.
  expect(addMarkdown).toHaveBeenCalledExactlyOnceWith(scope.config, { content: `# 早餐:搭配?\n\n${valid.content}`, fileName: '2026-10-21_早餐-搭配-.md', parent, tags, parseMode: 'no_split' })
  expect(viking).not.toHaveBeenCalled()
})

test('known products are normalized; new or ambiguous names stay valid', async () => {
  const { context } = fixture()
  for (const [product, expected, status] of [
    ['DemoCoffee标准版', '标准版', '有效'], ['新品', '新品', '有效'], ['基础版和标准版', '基础版和标准版', '有效'], ['示例客服', '示例客服', '有效'],
  ]) {
    const result = await context.import(scope, { ...valid, tags: [`产品=${product}`] })
    expect(result.tags).toContain(`产品=${expected}`)
    expect(result.tags.at(-1)).toBe(`状态=${status}`)
  }
})

test('import normalizes every tag value and supports kind from tags without duplication', async () => {
  const { context } = fixture()
  const result = await context.import({ ...scope, project: { ...project, name: '项目,甲', client: '客户=甲', industry: '咖啡,饮品' } }, {
    ...valid, kind: '复盘,总结', author: ' 严七\t团队 ', tags: ['kind=复盘,总结', '产品=新品,特调', '场景=午后\t休息'],
  })
  expect(result.tags).toEqual(['type=案例', 'kind=复盘-总结', '项目=项目-甲', '客户=客户-甲', '行业=咖啡-饮品', '产品=新品-特调', '场景=午后-休息', '性质=AI加工', '来源人=严七-团队', '范围=项目', '状态=有效'])
  const taggedKind = await context.import(scope, { ...valid, tags: ['kind=复盘'] })
  expect(taggedKind.tags[1]).toBe('kind=复盘')
  const minimal = await context.import({ ...scope, project: { ...project, industry: '' } }, valid)
  expect(minimal.tags).toEqual(['type=案例', '项目=示例咖啡试点', '客户=示例咖啡', '性质=AI加工', '来源人=严七', '范围=项目', '状态=有效'])
})

test('import accepts inclusive size limits and preserves an existing Markdown heading', async () => {
  const { context, addMarkdown } = fixture()
  const content = '# 正文标题\n\n完整正文'
  await context.import(scope, { ...valid, title: '😀'.repeat(120), author: '人'.repeat(40), content })
  expect(addMarkdown.mock.calls[0][1].content).toBe(content)
  const maximum = '中'.repeat(699050) + 'ab'
  expect(Buffer.byteLength(maximum, 'utf8')).toBe(2 * 1024 * 1024)
  await expect(context.import(scope, { ...valid, content: maximum })).resolves.toMatchObject({ status: 'ok' })
})

test.each(['决策', '规范'])('%s checks conflicts using normalized lower-case must filters', async type => {
  const { context, viking, addMarkdown } = fixture([conflict])
  const input = { ...valid, type, kind: 'SOP', tags: ['产品=DemoCoffee标准版', '场景=Morning早餐', '日期=2026-10-20'] }
  await expect(context.import(scope, input)).rejects.toMatchObject({ statusCode: 409, code: 'CONTEXT_CONFLICT', candidates: [conflict] })
  expect(addMarkdown).not.toHaveBeenCalled()
  expect(viking).toHaveBeenCalledExactlyOnceWith(scope.config, 'find', { query: valid.title, targetUri: root, limit: 5,
    filter: { op: 'and', conds: [must(`type=${type}`), must('kind=sop'), must('产品=标准版'), must('场景=morning早餐'), excluded] },
  }, { timeoutMs: 30_000 })
  const confirmed = await context.import(scope, { ...input, confirmConflicts: true })
  expect(confirmed).toMatchObject({ status: 'ok', conflicts: [conflict] })
  expect(addMarkdown).toHaveBeenCalledTimes(1)
})

test('low-score and foreign hits do not block imports; the conflict threshold is inclusive', async () => {
  const { context, viking, addMarkdown } = fixture([{ ...conflict, score: 0.5 }, { ...conflict, uri: 'viking://resources/客户/其他/项目/x.md' }])
  await expect(context.import(scope, { ...valid, type: '决策' })).resolves.toMatchObject({ status: 'ok', conflicts: [] })
  expect(viking.mock.calls[0][2].filter).toEqual({ op: 'and', conds: [must('type=决策'), excluded] })
  viking.mockResolvedValue({ result: { resources: [{ ...conflict, score: 0.75 }] } })
  await expect(context.import(scope, { ...valid, type: '决策' })).rejects.toMatchObject({ candidates: [{ ...conflict, score: 0.75 }] })
  expect(addMarkdown).toHaveBeenCalledTimes(1)
})

test('a failed conflict lookup prevents writing, even with confirmation', async () => {
  const { context, viking, addMarkdown } = fixture()
  viking.mockRejectedValue(new Error('find unavailable'))
  await expect(context.import(scope, { ...valid, type: '规范', confirmConflicts: true })).rejects.toThrow('find unavailable')
  expect(addMarkdown).not.toHaveBeenCalled()
})

// ---- 端到端：真实 Express 路由 + Python CLI / MCP stdio，OV 使用假的实现 ----
const python = ['python3', 'python'].find(cmd => spawnSync(cmd, ['--version']).status === 0)
const platformRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const assets = join(platformRoot, 'server', 'skill-assets')
const temporaryRoot = join(platformRoot, '.codex_tmp')

async function platform(t, hits = []) {
  const fake = fixture(hits)
  const authenticate = async (_id, authorization) => {
    if (authorization !== 'Bearer project-token') throw Object.assign(new Error('凭证无效'), { statusCode: 401 })
    return scope
  }
  const access = { authenticate, resolve: authenticate, assertCurrent: vi.fn(async () => {}) }
  const app = express()
  registerProjectSkillRoutes(app, { access, context: fake.context })
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  let dir
  t.onTestFinished(async () => {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    if (dir) {
      await rm(dir, { recursive: true, force: true })
    }
  })
  await mkdir(temporaryRoot, { recursive: true })
  dir = await mkdtemp(join(temporaryRoot, 'zy-import-'))
  await mkdir(join(dir, 'scripts'))
  await copySkillScripts(join(dir, 'scripts'), ['dazi.py', 'dazi_mcp.py'])
  const url = `http://127.0.0.1:${server.address().port}`
  await writeFile(join(dir, 'config.json'), JSON.stringify({ projectId: project.id, platformApiBaseUrl: `${url}/api`, credential: 'project-token' }))
  return { ...fake, dir, access, endpoint: `${url}/api/kb-projects/${project.id}/skill-api/context/import` }
}

const request = (endpoint, body, authorization = 'Bearer project-token') => fetch(endpoint, {
  method: 'POST', headers: { ...(authorization ? { authorization } : {}), 'content-type': 'application/json' }, body: JSON.stringify(body),
})

test('import routes require a credential, reject unknown fields and return validation errors', async t => {
  const { endpoint, addMarkdown, access } = await platform(t)
  expect((await request(endpoint, valid, '')).status).toBe(401)
  expect((await request(endpoint, valid, 'Bearer wrong')).status).toBe(401)
  for (const body of [{}, { ...valid, type: '数据' }, { ...valid, nature: '原始' }, { ...valid, parent: 'viking://resources' }, { ...valid, tags: ['状态=乱写'] }, { ...valid, tags: ['日期=2026-02-30'] }]) {
    expect((await request(endpoint, body)).status).toBe(400)
  }
  const response = await request(endpoint, valid)
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ status: 'ok', parent, conflicts: [] })
  expect(addMarkdown).toHaveBeenCalledTimes(1)
  expect(access.assertCurrent).toHaveBeenCalledTimes(1)
})

test('route serializes conflicts through candidates and writes only after explicit confirmation', async t => {
  const { endpoint, addMarkdown } = await platform(t, [conflict])
  const body = { ...valid, type: '决策' }
  const blocked = await request(endpoint, body)
  expect(blocked.status).toBe(409)
  expect(await blocked.json()).toEqual({ error: expect.any(String), code: 'CONTEXT_CONFLICT', candidates: [conflict] })
  expect(addMarkdown).not.toHaveBeenCalled()
  const confirmed = await request(endpoint, { ...body, confirmConflicts: true })
  expect(confirmed.status).toBe(200)
  expect(await confirmed.json()).toMatchObject({ status: 'ok', conflicts: [conflict] })
  expect(addMarkdown).toHaveBeenCalledTimes(1)
})

// Multiple Python CLI invocations make the default test timeout sensitive to host load.
test.skipIf(!python)('dazi.py imports UTF-8 files and stdin, reports conflicts with exit 2 and confirms them', async t => {
  const { dir, addMarkdown } = await platform(t, [conflict])
  const file = join(dir, '记录.md')
  await writeFile(file, valid.content, 'utf8')
  const env = isolatedDaziEnv(dir)
  const run = (type, ...extra) => promisify(execFile)(python, [join(dir, 'scripts', 'dazi.py'), 'import', file, '--title', valid.title, '--type', type, '--author', valid.author, ...extra], { encoding: 'utf8', env })
  const success = await run('案例', '--kind', '复盘', '--tag', '产品=DemoCoffee标准版')
  expect(JSON.parse(success.stdout)).toMatchObject({ status: 'ok', parent, tags: expect.arrayContaining(['kind=复盘', '产品=标准版']) })
  expect(success.stderr).toBe('')
  await expect(run('决策')).rejects.toMatchObject({ code: 2, stdout: '', stderr: expect.stringContaining('确认后加 --confirm-conflicts 重试') })
  expect(addMarkdown).toHaveBeenCalledTimes(1)
  try { await run('规范') } catch (error) {
    expect(error.code).toBe(2)
    expect(error.stderr).toContain(conflict.uri)
    expect(error.stderr).toContain(conflict.abstract)
  }
  expect(JSON.parse((await run('决策', '--confirm-conflicts')).stdout).conflicts).toEqual([conflict])
  const stdin = promisify(execFile)(python, [join(dir, 'scripts', 'dazi.py'), 'import', '-', '--title', valid.title, '--type', '案例', '--author', valid.author], { encoding: 'utf8', env })
  stdin.child.stdin.end('# 已有标题\n\n来自标准输入。', 'utf8')
  expect(JSON.parse((await stdin).stdout).status).toBe('ok')
  expect(addMarkdown.mock.calls.at(-1)[1].content).toBe('# 已有标题\n\n来自标准输入。')
  await expect(run('数据')).rejects.toMatchObject({ code: 1 })
}, PYTHON_CHILD_TIMEOUT_MS)

test.skipIf(!python)('the shared Python client uses 900 seconds for import and 120 for queries', async t => {
  const { dir } = await platform(t)
  const env = isolatedDaziEnv(dir)
  const script = `import io, json, sys
sys.path.insert(0, sys.argv[1])
from dazi import ContextClient
client = ContextClient(sys.argv[2])
timeouts = []
class Opener:
    def open(self, request, timeout):
        timeouts.append(timeout)
        return io.BytesIO(b'{}')
client.opener = Opener()
client.import_content('title', 'content', 'type', 'author')
client.taxonomy()
print(json.dumps(timeouts))
`
  const result = await promisify(execFile)(python, ['-c', script, join(dir, 'scripts'), join(dir, 'config.json')], { encoding: 'utf8', env })
  expect(JSON.parse(result.stdout)).toEqual([900, 120])
})

test.skipIf(!python)('MCP context_import exposes confirmation guidance and returns success or conflicts over stdio', async t => {
  const { dir, addMarkdown } = await platform(t, [conflict])
  const child = spawn(python, [join(dir, 'scripts', 'dazi_mcp.py')], { stdio: ['pipe', 'pipe', 'inherit'], env: isolatedDaziEnv(dir) })
  t.onTestFinished(() => child.kill())
  const replies = []
  let buffer = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => { buffer += chunk; let i; while ((i = buffer.indexOf('\n')) >= 0) { replies.push(JSON.parse(buffer.slice(0, i))); buffer = buffer.slice(i + 1) } })
  const send = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
  const waitFor = async id => { for (let i = 0; i < 200 && !replies.find(r => r.id === id); i++) await new Promise(r => setTimeout(r, 50)); return replies.find(r => r.id === id) }
  send({ id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0' } } })
  expect((await waitFor(1)).result.serverInfo.name).toBe('dazi-context')
  send({ method: 'notifications/initialized' })
  send({ id: 2, method: 'tools/list' })
  const tool = (await waitFor(2)).result.tools.find(item => item.name === 'context_import')
  expect(tool.description).toContain('写入前先让用户确认分类和标签')
  expect(tool.inputSchema.required).toEqual(['title', 'content', 'type', 'author'])
  send({ id: 3, method: 'tools/call', params: { name: 'context_import', arguments: { ...valid, kind: '复盘', tags: ['产品=DemoCoffee标准版'] } } })
  const success = (await waitFor(3)).result
  expect(success.isError).toBeFalsy()
  expect(JSON.parse(success.content[0].text)).toMatchObject({ status: 'ok', parent, tags: expect.arrayContaining(['kind=复盘', '产品=标准版']) })
  send({ id: 4, method: 'tools/call', params: { name: 'context_import', arguments: { ...valid, type: '决策' } } })
  const blocked = (await waitFor(4)).result
  expect(blocked.isError).toBe(true)
  expect(blocked.content[0].text).toContain(conflict.uri)
  expect(blocked.content[0].text).toContain(conflict.abstract)
  expect(addMarkdown).toHaveBeenCalledTimes(1)
  send({ id: 5, method: 'tools/call', params: { name: 'context_import', arguments: { ...valid, type: '决策', confirmConflicts: true } } })
  const confirmed = (await waitFor(5)).result
  expect(confirmed.isError).toBeFalsy()
  expect(JSON.parse(confirmed.content[0].text).conflicts).toEqual([conflict])
  expect(addMarkdown).toHaveBeenCalledTimes(2)
})

test('a system key writes only into its own 系统/<系统名>/ and is recorded as the source', async () => {
  const { context, addMarkdown } = fixture()
  const result = await context.import({ ...scope, principal: { kind: 'system', id: 'abcd1234', name: 'AI审稿', role: 'member' } }, { ...valid, author: '随便写' })
  expect(addMarkdown.mock.calls[0][1].parent).toBe(`${root}/系统/AI审稿`)
  expect(result.tags).toContain('来源人=AI审稿')
  expect(result.tags).not.toContain('来源人=随便写')
  // People keep writing to 沉淀/ with their own source name.
  await context.import({ ...scope, principal: { kind: 'user', id: 'u1', name: '严七', role: 'member' } }, valid)
  expect(addMarkdown.mock.calls[1][1].parent).toBe(parent)
})

function fileFixture(overrides = {}) {
  const files = createMemoryContextFileStore()
  const addMarkdown = vi.fn(async (_config, input) => ({ root_uri: `${input.parent}/${input.fileName}` }))
  const addRawFile = vi.fn(async (_config, input) => ({ fileUri: `${input.parent}/${input.fileName.replace(/\.[^.]+$/, '')}/${input.fileName}` }))
  const downloadRaw = vi.fn(async () => new Response('raw-bytes'))
  const context = createProjectContext({ viking: vi.fn(), addMarkdown, addRawFile, downloadRaw, files, ...overrides })
  return { files, addMarkdown, addRawFile, downloadRaw, context }
}
const system = name => ({ ...scope, principal: { kind: 'system', id: 'x', name, role: 'member' } })
const b64 = text => Buffer.from(text).toString('base64')

test.each([
  ['system default', true, {}, undefined, '原始'],
  ['system explicit original', true, { tags: ['性质=原始'] }, undefined, '原始'],
  ['system explicit AI', true, { tags: ['性质=ai加工'] }, undefined, 'AI加工'],
  ['caller text', false, {}, undefined, 'AI加工'],
  ['parsed document', false, { file: 'a.pdf', content: undefined }, undefined, '原始'],
  ['caller text and document', false, { file: 'a.pdf' }, undefined, 'AI加工'],
  ['media with description', false, { file: 'a.mp3' }, undefined, '原始'],
  ['image with description', false, { file: 'a.png' }, undefined, '原始'],
  ['caller declares AI on a file', false, { file: 'a.mp3', tags: ['性质=AI加工'] }, undefined, 'AI加工'],
  ['internal option', false, { tags: ['性质=AI加工'] }, '原始', '原始'],
])('%s writes exactly one nature and replays it', async (_, asSystem, patch, nature, expected) => {
  const { context, addMarkdown } = fileFixture({ imports: createMemoryContextImportStore(), parseFile: async () => '解析正文' })
  const actor = asSystem ? system('同步') : scope
  const input = { ...valid, ...patch, requestId: 'test-nature', ...(patch.file && { file: { name: patch.file, contentBase64: b64('file') } }) }
  const first = await context.import(actor, input, undefined, { nature })
  expect(first.tags.filter(t => t.startsWith('性质='))).toEqual([`性质=${expected}`])
  expect(addMarkdown.mock.calls[0][1].tags).toEqual(first.tags)
  expect(await context.import(actor, input, undefined, { nature })).toMatchObject({ tags: first.tags, replayed: true })
  expect(addMarkdown).toHaveBeenCalledTimes(1)
})

test('rejects a caller claim to original or an unsupported internal nature before writing', async () => {
  const { context, addMarkdown } = fixture()
  await expect(context.import(scope, { ...valid, tags: ['性质=原始'] })).rejects.toMatchObject({ statusCode: 400,
    code: 'NOTE_ORIGINAL', message: 'Callers cannot specify 性质=原始. Dazi identifies originals from uploaded files. Omit the tag or use 性质=AI加工.' })
  await expect(context.import(scope, valid, undefined, { nature: '其他' })).rejects.toMatchObject({ statusCode: 400 })
  expect(addMarkdown).not.toHaveBeenCalled()
})

test('a web page is filed as its body under the entry\'s own title: headings, tables and links kept, the page itself kept for download', async () => {
  const page = '<!doctype html><html><head><title>收录预览</title><script>x()</script></head><body><h1>项目知识</h1><p>见 <a href="https://www.example.com/a">规范</a>和<a href="#doc1">目录</a>。</p>'
    + '<table><thead><tr><th rowspan="2">渠道</th><th colspan="2">消耗</th></tr><tr><th>本周</th><th>上周</th></tr></thead><tbody><tr><td>信息流</td><td>12</td><td>10</td></tr></tbody></table></body></html>'
  const { context, addMarkdown } = fileFixture()
  const result = await context.import({ ...scope, principal: { kind: 'user', id: 'u1', name: '严七', role: 'member' } }, { title: '项目知识稿', file: { name: '知识稿.html', contentBase64: b64(page) }, type: '原料', author: '严七' })
  const stored = addMarkdown.mock.calls[0][1].content
  expect(stored.startsWith(`# 项目知识稿\n\n> 原文件：知识稿.html（1 KB，文件 ID \`${result.file.id}\`，可用 \`dazi.py download ${result.file.id}\` 取回）\n\n# 项目知识\n\n`)).toBe(true)
  // One title and one line about the original: the page's file name and "源文件" no longer come along a second time.
  expect(stored).not.toContain('# 知识稿.html')
  expect(stored).not.toContain('源文件：')
  expect(stored).toContain('[规范](https://www.example.com/a)')
  expect(stored).not.toContain('链接未解析')
  expect(stored).toContain('| 渠道 | 消耗 / 本周 | 消耗 / 上周 |\n| --- | --- | --- |\n| 信息流 | 12 | 10 |')
  expect((await context.file(scope, result.file.id)).buffer.toString()).toBe(page)
})

test('a document is stored as searchable text and its original kept for download', async () => {
  const JSZip = (await import('jszip')).default
  const docx = new JSZip()
  docx.file('word/document.xml', '<w:document xmlns:w="w"><w:body><w:p><w:r><w:t>结论：标准版早餐场景互动率上升 12%</w:t></w:r></w:p></w:body></w:document>')
  const original = await docx.generateAsync({ type: 'nodebuffer' })
  const { context, addMarkdown, addRawFile } = fileFixture()
  const result = await context.import(system('示例分析'), { title: '示例分析 评论舆情周报 2026-W43', file: { name: '周报.docx', contentBase64: original.toString('base64') }, type: '案例', kind: '数据分析报告', author: '示例分析' })
  expect(result).toMatchObject({ parent: `${root}/系统/示例分析`, sourceFile: '周报.docx', file: { name: '周报.docx', size: original.length, storage: 'db' } })
  expect(addRawFile).not.toHaveBeenCalled()
  const stored = addMarkdown.mock.calls[0][1]
  expect(stored.content).toBe(`# 示例分析 评论舆情周报 2026-W43\n\n> 原文件：周报.docx（${Math.round(original.length / 1024) || 1} KB，文件 ID \`${result.file.id}\`，可用 \`dazi.py download ${result.file.id}\` 取回）\n\n结论：标准版早餐场景互动率上升 12%`)
  expect(stored.tags).toEqual(expect.arrayContaining(['kind=数据分析报告', '来源人=示例分析']))
  const back = await context.file(scope, result.file.id)
  expect(back).toMatchObject({ name: '周报.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', size: original.length })
  expect(Buffer.compare(back.buffer, original)).toBe(0)
  // Other projects cannot fetch it, even with a valid ID.
  await expect(context.file({ ...scope, project: { ...project, id: 'other' } }, result.file.id)).rejects.toMatchObject({ statusCode: 404 })
  await expect(context.file(scope, '../../etc/passwd')).rejects.toMatchObject({ statusCode: 404 })
})

test('audio, video and images are stored as-is in OpenViking and need a description to be found', async () => {
  const { context, addMarkdown, addRawFile, downloadRaw } = fileFixture()
  const push = input => context.import(system('示例检索'), { title: '周会录音 2026-10-23', type: '原料', author: '示例检索', ...input })
  // Its own code, which the command line acts on (it then sends the item's note as the description).
  expect(await refusal(push({ file: { name: '周会.mp3', contentBase64: b64('ID3audio') } }))).toMatchObject({ statusCode: 400, code: 'CONTEXT_MEDIA_NEEDS_TEXT', message: expect.stringMatching(/content 里写一段说明/) })
  expect(await refusal(push({ file: { name: '周会.mp3', contentBase64: b64('ID3audio') } }), 'en')).toMatchObject({ code: 'CONTEXT_MEDIA_NEEDS_TEXT', message: expect.stringMatching(/Write a description in content/) })
  const result = await push({ file: { name: '周会.mp3', contentBase64: b64('ID3audio') }, content: '10-23 部门周会录音，讨论示例咖啡续约提案和投放节奏。' })
  expect(result.file).toMatchObject({ name: '周会.mp3', size: 8, storage: 'ov' })
  const raw = addRawFile.mock.calls[0][1]
  expect(raw).toMatchObject({ parent: `${root}/系统/示例检索/原文件`, fileName: expect.stringMatching(/^\d{4}-\d{2}-\d{2}_周会\.mp3$/) })
  expect(raw.blob.type).toBe('audio/mpeg')
  expect(Buffer.from(await raw.blob.arrayBuffer()).toString()).toBe('ID3audio')
  expect(addMarkdown.mock.calls[0][1].content).toMatch(/> 原文件：周会\.mp3（1 KB，文件 ID `[0-9a-f]{32}`.*\n\n10-23 部门周会录音/)
  const back = await context.file(scope, result.file.id)
  expect(downloadRaw).toHaveBeenCalledWith(scope.config, `${root}/系统/示例检索/原文件/${raw.fileName.replace('.mp3', '')}/${raw.fileName}`)
  expect(await new Response(back.body).text()).toBe('raw-bytes')
})

test('file pushes are validated before anything is written', async () => {
  const parseFile = vi.fn(async (buffer, name) => name.endsWith('.csv') ? buffer.toString('utf8') : '')
  const { context, addMarkdown, files } = fileFixture({ parseFile })
  const save = vi.spyOn(files, 'save')
  const push = input => context.import(scope, { title: '投放周报', type: '案例', author: '示例投放', ...input })
  expect(await refusal(push({}))).toMatchObject({ message: expect.stringMatching(/至少传一个/) })
  await expect(push({ file: { name: 'a.exe', contentBase64: b64('x') } })).rejects.toMatchObject({ statusCode: 415 })
  expect(await refusal(push({ file: { name: '../a.csv', contentBase64: b64('x') } }))).toMatchObject({ message: expect.stringMatching(/不能含路径/) })
  expect(await refusal(push({ file: { name: 'a.csv', contentBase64: '不是base64' } }))).toMatchObject({ message: expect.stringMatching(/Base64/) })
  await expect(push({ file: { name: 'a.csv', contentBase64: 'A'.repeat(28 * 1024 * 1024) } })).rejects.toMatchObject({ statusCode: 413 })
  expect(await refusal(push({ file: { name: 'a.pdf', contentBase64: b64('x') } }))).toMatchObject({ statusCode: 422, message: expect.stringMatching(/扫描件/) })
  expect(addMarkdown).not.toHaveBeenCalled()
  expect(save).not.toHaveBeenCalled()
  // A document with the sender's own summary keeps the summary as text and still keeps the original.
  const own = await push({ file: { name: 'a.pdf', contentBase64: b64('%PDF') }, content: '自己写的摘要' })
  expect(addMarkdown.mock.calls[0][1].content).toMatch(/自己写的摘要$/)
  expect(own.file.storage).toBe('db')
  expect(parseFile).toHaveBeenCalledTimes(1) // the refused pdf above; the summary push is not parsed
  const noStore = createProjectContext({ viking: vi.fn(), addMarkdown })
  await expect(noStore.import(scope, { title: 'x', type: '案例', author: 'y', file: { name: 'a.csv', contentBase64: b64('a') } })).rejects.toMatchObject({ statusCode: 503 })
})

test('a file can be pushed by URL; the download never reaches private addresses', async () => {
  const { downloadPublicFile } = await import('../server/context-api.mjs')
  const { readFile: read, rm: remove } = await import('node:fs/promises')
  const publicLookup = async () => [{ address: '203.0.113.10' }]
  const ok = (body, headers = {}) => new Response(body, { status: 200, headers })
  // Name comes from Content-Disposition; extension from the content type when the name has none.
  const got = await downloadPublicFile('https://oss.example.com/r/abc?sig=1', { lookupFn: publicLookup, fetchFn: async () => ok('a,b\n1,2', { 'content-type': 'text/csv', 'content-disposition': "attachment; filename*=UTF-8''%E5%91%A8%E6%8A%A5" }) })
  expect(got).toMatchObject({ name: '周报', mimeExt: '.csv', size: 7 })
  expect((await read(got.path)).toString()).toBe('a,b\n1,2')
  await remove(got.dir, { recursive: true, force: true })
  expect(await refusal(downloadPublicFile('http://127.0.0.1/x.pdf', { lookupFn: publicLookup, fetchFn: vi.fn() }))).toMatchObject({ statusCode: 400, code: 'REQUEST_INVALID', message: expect.stringMatching(/本机或内网/) })
  expect(await refusal(downloadPublicFile('https://files.example.com/x.pdf', { lookupFn: async () => [{ address: '10.0.0.5' }], fetchFn: vi.fn() }))).toMatchObject({ message: expect.stringMatching(/内网/) })
  expect(await refusal(downloadPublicFile('https://files.example.com/x.pdf', { lookupFn: async () => [{ address: '::ffff:192.168.1.2' }], fetchFn: vi.fn() }))).toMatchObject({ message: expect.stringMatching(/内网/) })
  // A redirect into the internal network is re-checked and refused.
  const redirect = async () => new Response(null, { status: 302, headers: { location: 'http://10.0.0.5:1933/secret' } })
  expect(await refusal(downloadPublicFile('https://files.example.com/x.pdf', { lookupFn: publicLookup, fetchFn: redirect }))).toMatchObject({ message: expect.stringMatching(/内网/) })
  await expect(downloadPublicFile('https://files.example.com/x.mp4', { lookupFn: publicLookup, fetchFn: async () => ok('x', { 'content-length': String(501 * 1024 * 1024) }) })).rejects.toMatchObject({ statusCode: 413 })
  await expect(downloadPublicFile('https://files.example.com/x.mp4', { lookupFn: publicLookup, maxBytes: 4, fetchFn: async () => ok('12345') })).rejects.toMatchObject({ statusCode: 413 })
  await expect(downloadPublicFile('https://files.example.com/x.pdf', { lookupFn: publicLookup, fetchFn: async () => new Response('no', { status: 403 }) })).rejects.toMatchObject({ statusCode: 422 })

  const fetchFile = vi.fn(async () => ({ buffer: Buffer.from('日期,花费\n10-20,1000'), name: 'download', mimeExt: '.csv' }))
  const { context, addMarkdown } = fileFixture({ fetchFile })
  const url = 'https://oss.example.com/r/abc?sig=1'
  const result = await context.import(system('示例投放'), { title: '示例投放 投放周报 2026-W43', file: { url }, type: '案例', kind: '数据分析报告', author: '示例投放' })
  expect(fetchFile).toHaveBeenCalledWith(url)
  expect(result).toMatchObject({ parent: `${root}/系统/示例投放`, sourceFile: 'download.csv', sourceUrl: url, file: { storage: 'db' } })
  expect(addMarkdown.mock.calls[0][1].content).toMatch(new RegExp(`^# 示例投放 投放周报 2026-W43\\n\\n> 原文件：\\[download\\.csv\\]\\(${url.replace(/[.?]/g, '\\$&')}\\)（1 KB，文件 ID .*\\n\\n日期,花费\\n10-20,1000$`))
  // A large document by URL is refused; large media are fine.
  const big = fileFixture({ fetchFile: async () => ({ path: 'unused', size: 210 * 1024 * 1024, name: 'big.pdf', mimeExt: '' }) })
  await expect(big.context.import(system('示例投放'), { title: 'x', file: { url }, type: '案例', author: '示例投放' })).rejects.toMatchObject({ statusCode: 413 })
  expect(await refusal(context.import(system('示例投放'), { title: 'x', file: { url, contentBase64: 'eA==' }, type: '案例', author: '示例投放' }))).toMatchObject({ message: expect.stringMatching(/只能传一个/) })
  expect(await refusal(context.import(system('示例投放'), { title: 'x', file: { url: 'ftp://a/b.pdf' }, type: '案例', author: '示例投放' }))).toMatchObject({ message: expect.stringMatching(/file.url/) })
})

test('the original is downloaded through the project route with the same scope checks', async t => {
  const { context } = fileFixture()
  const pushed = await context.import(scope, { title: '数据', type: '案例', author: '示例投放', file: { name: '数据.csv', contentBase64: b64('a,b\n1,2') } })
  const access = { authenticate: async () => ({ principal: { kind: 'system', name: '示例投放' } }), resolve: async (id, auth) => { if (auth !== 'Bearer ok') throw Object.assign(new Error('无效'), { statusCode: 401 }); return scope }, assertCurrent: async s => s }
  const app = express()
  registerProjectSkillRoutes(app, { access, resources: {}, operations: {}, writeContent: async () => ({}), sync: {}, contextRepository: {}, strategyBridge: {}, chats: {}, context })
  const listener = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  t.onTestFinished(() => listener.close())
  const url = `http://127.0.0.1:${listener.address().port}/api/kb-projects/${project.id}/skill-api/context/files/${pushed.file.id}`
  const res = await fetch(url, { headers: { Authorization: 'Bearer ok' } })
  expect(res.status).toBe(200)
  expect(res.headers.get('content-type')).toMatch(/text\/csv/)
  expect(res.headers.get('content-disposition')).toContain(encodeURIComponent('数据.csv'))
  expect(await res.text()).toBe('a,b\n1,2')
  expect((await fetch(url, { headers: { Authorization: 'Bearer bad' } })).status).toBe(401)
  expect((await fetch(url.replace(pushed.file.id, '0'.repeat(32)), { headers: { Authorization: 'Bearer ok' } })).status).toBe(404)
})

test('large files come as multipart: no Base64 limit, documents kept in the database, media in OpenViking', async t => {
  const multer = (await import('multer')).default
  const dir = await mkdtemp(join(fileURLToPath(new URL('.', import.meta.url)), '.upload-'))
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const parsed = []
  // The blob is read while the request is open, as the real OpenViking upload does; the temp file is gone afterwards.
  const rawSizes = []
  const addRawFile = vi.fn(async (_config, input) => { rawSizes.push((await input.blob.arrayBuffer()).byteLength); return { fileUri: `${input.parent}/${input.fileName}` } })
  const { context, files } = fileFixture({ addRawFile, parseFile: async (buffer, name) => { parsed.push([name, buffer.length]); return '公司介绍：成立于 2017 年' } })
  const access = { authenticate: async () => ({ principal: { kind: 'user', name: '王小明' } }), resolve: async () => scope, assertCurrent: async s => s }
  const app = express()
  registerProjectSkillRoutes(app, { access, resources: {}, operations: {}, writeContent: async () => ({}), sync: {}, contextRepository: {}, strategyBridge: {}, chats: {}, context,
    upload: multer({ dest: dir, limits: { fileSize: 500 * 1024 * 1024, files: 1, fields: 4 } }).single('file') })
  const listener = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  t.onTestFinished(() => listener.close())
  const url = `http://127.0.0.1:${listener.address().port}/api/kb-projects/${project.id}/skill-api/context/import`
  const send = (meta, bytes) => {
    const form = new FormData()
    form.append('meta', JSON.stringify(meta))
    form.append('file', new Blob([bytes]), 'upload')
    return fetch(url, { method: 'POST', body: form })
  }
  const big = Buffer.alloc(30 * 1024 * 1024, 7)
  const res = await send({ title: '公司介绍', type: '实体', author: '王小明', fileName: '公司介绍.pptx' }, big)
  const body = await res.json()
  expect(res.status, JSON.stringify(body)).toBe(200)
  expect(parsed).toEqual([['公司介绍.pptx', big.length]])
  // OpenViking would parse a deck again (a vision call per picture), so documents stay in the database.
  expect(body.file).toMatchObject({ name: '公司介绍.pptx', size: big.length, storage: 'db' })
  expect(addRawFile).not.toHaveBeenCalled()
  expect((await files.get(body.file.id)).data.length).toBe(big.length)
  // The temporary upload is gone once the request is done.
  expect((await (await import('node:fs/promises')).readdir(dir))).toEqual([])
  // Media go to OpenViking as-is, read while the request is still open.
  const video = await (await send({ title: '周会录像', type: '原料', author: '王小明', fileName: '周会.mp4', content: '10-23 周会录像' }, Buffer.alloc(1024, 1))).json()
  expect(video.file).toMatchObject({ storage: 'ov', size: 1024 })
  expect(rawSizes).toEqual([1024])
  // JSON fields are checked the same way, and "file" cannot be smuggled into meta.
  expect((await send({ title: '小文件', type: '实体', author: '王小明', fileName: '小.pptx', file: { name: 'x.csv', contentBase64: 'eA==' } }, Buffer.from('pk'))).status).toBe(400)
  expect((await send({ title: '小文件', type: '数据', author: '王小明', fileName: '小.pptx' }, Buffer.from('pk'))).status).toBe(400)
  expect((await send({ title: '小文件', type: '实体', author: '王小明', fileName: '../小.pptx' }, Buffer.from('pk'))).status).toBe(400)
})

test('project names and history never include another project and cannot stop an import', async () => {
  const a = { ...scope, project: { ...scope.project, id: 'a', name: '项目甲', client: '客户甲', industry: '金融保险' } }
  const b = { ...scope, project: { ...scope.project, id: 'b', name: '项目乙', client: '客户乙' } }
  const imports = createMemoryContextImportStore()
  const productLines = async () => [{ projectId: 'b', name: '专属乙' }, { projectId: 'a', name: 'Blue' }]
  const context = createProjectContext({ ...fixture(), imports, productLines })
  await context.import(b, { ...valid, tags: ['产品=产品乙', '场景=场景乙'] })
  await context.import(a, { ...valid, tags: ['产品=blue', '场景=Event'] })
  const next = await context.import(a, { ...valid, kind: '会议纪要初稿', tags: ['产品=BLUE', '场景=event'] })
  expect(next.kindHint).toContain('会议纪要')
  expect(next.tags).toEqual(expect.arrayContaining(['kind=会议纪要初稿', '产品=Blue', '场景=Event', '行业=保险', '状态=有效']))
  const names = await context.taxonomy(a)
  expect(JSON.stringify(names)).not.toMatch(/项目乙|客户乙|产品乙|场景乙|专属乙/)
  const { tags } = await context.resolve(a, { text: '客户甲 项目甲 金融保险 BLUE event 客户乙 项目乙 产品乙 场景乙 专属乙' })
  expect(tags).toEqual(expect.arrayContaining(['客户=客户甲', '项目=项目甲', '行业=保险', '产品=Blue', '场景=Event']))
  expect(tags.join()).not.toContain('乙')
  expect(tags).not.toContain('行业=金融')
  expect((await context.resolve(a, { text: '美护 食饮 酒店公寓' })).tags.filter(t => t.startsWith('行业='))).toEqual(['行业=食品饮料', '行业=美妆个护', '行业=公寓'])
  imports.results = async () => { throw new Error('不可用') }
  const unknown = await context.import(a, { ...valid, kind: '自定义', tags: ['产品=新值'] })
  expect(unknown.kindHint).toContain('不在清单')
  expect(unknown.tags).toContain('产品=新值')
})

test.each([[[]], [['状态=有效']], [['性质=ai加工', '产品=现值']]])('editing kind and status preserves tags for %j', async (live) => {
  const uri = parent + '/2026-12-01_测试'
  const imports = { results: async () => [{ uri, tags: ['性质=AI加工', '产品=旧值', 'kind=资料', '状态=有效'] }] }
  const writes = []
  const context = createProjectContext({ imports, viking: async (_, action, input) => {
    if (action === 'attrs') return { attrs: { tags: live } }
    writes.push(input.tags)
  } })
  await context.setNoteKind(scope, uri, '审稿规范')
  await context.setNoteStatus(scope, uri, '已过期')
  expect(writes[0]).toContain('kind=审核规范')
  expect(writes[1]).toContain('状态=已过期')
  for (const tags of writes) {
    expect(tags.filter(t => t.startsWith('性质='))).toEqual([live.find(t => t.startsWith('性质=')) ?? '性质=AI加工'])
    expect(tags).toContain(live.includes('产品=现值') ? '产品=现值' : '产品=旧值')
  }
})

test('only explicit generator metadata counts and corrupt metadata is harmless', async () => {
  for (const [name, field, program, expected] of [
    ['a.docx', 'creator', 'python-docx', true], ['b.pptx', 'Application', 'PptxGenJS', true],
    ['c.docx', 'Application', 'Microsoft Office Word', false], ['d.pptx', 'Application', 'WPS Office', false],
  ]) {
    const zip = new JSZip()
    zip.file(field === 'creator' ? 'docProps/core.xml' : 'docProps/app.xml', '<' + field + '>' + program + '</' + field + '>')
    const buffer = await zip.generateAsync({ type: 'nodebuffer' })
    const { context } = fileFixture({ parseFile: async () => '正文' })
    const saved = await context.import(scope, { ...valid, content: undefined, file: { name, contentBase64: buffer.toString('base64') } })
    expect(saved.tags).toContain(expected ? '性质=AI加工' : '性质=原始')
    expect(saved.natureReason).toBeTruthy()
    expect(await programGenerated({ name, buffer, archive: true })).toBe(false)
  }
  expect(await programGenerated({ name: 'x.docx', buffer: Buffer.from('broken') })).toBe(false)
  for (const producer of ['ReportLab', 'HeadlessChrome/131', 'Chrome/131', 'LibreOffice']) {
    const buffer = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n3 0 obj\n<< /Producer (' + producer + ') >>\nendobj\ntrailer\n<< /Size 4 /Root 1 0 R /Info 3 0 R >>\n%%EOF')
    expect(await programGenerated({ name: 'x.pdf', buffer })).toBe(/ReportLab|Headless/.test(producer))
  }
})

test('edits never invent a missing nature', async () => {
  const uri = parent + '/2026-12-02_无性质'
  const writes = []
  const context = createProjectContext({
    imports: { results: async () => [{ uri, tags: ['产品=旧值'] }] },
    viking: async (_, action, input) => action === 'attrs' ? { attrs: { tags: [] } } : writes.push(input.tags),
  })
  await context.setNoteKind(scope, uri, 'ai 会话')
  await context.setNoteStatus(scope, uri, '有效')
  expect(writes).toEqual([['产品=旧值', 'kind=AI 会话'], ['产品=旧值', '状态=有效']])
})

test.each([
  ['a.md', '报告', 'AI加工'], ['a.txt', '聊天记录', '原始'], ['a.html', '邮件', '原始'],
  ['a.md', '录音转写', '原始'], ['a.md', '会议纪要原文', '原始'], ['a.txt', '会议记录', 'AI加工'],
  ['a.csv', '日报', '原始'], ['a.json', '参考资料', '原始'], ['a.xlsx', '日报', '原始'],
])('import nature for %s (%s) is %s', async (name, kind, expected) => {
  const { context } = fileFixture({ parseFile: async () => '文件内容' })
  const saved = await context.import(scope, { ...valid, kind, content: undefined, file: { name, contentBase64: b64('文件内容') } })
  expect(saved.tags).toContain('性质=' + expected)
  expect(saved.natureReason).toBeTruthy()
})

test('a person can say whether an entry is an original; that stands through a rename and the backfill', async () => {
  const { createTagBackfill } = await import('../server/tag-backfill.mjs')
  const { projectContextRoot } = await import('../server/context-api.mjs')
  const project = { id: 'p1', name: '测试项目', client: '客户甲' }, root = projectContextRoot(project), uri = `${root}/沉淀/2026-12-15_访谈`
  const scope = { project, config: {}, principal: { kind: 'user', id: 'u1', name: '王五', role: 'owner' } }
  const imports = createMemoryContextImportStore(), stored = new Map([[uri, ['type=原料', '性质=ai加工', '状态=有效']]])
  await imports.claim('p1', 'request-0001', 'f')
  await imports.complete('p1', 'request-0001', { uri, tags: ['type=原料', '性质=AI加工', '状态=有效'], file: { name: '访谈.md' }, by: 'u1', title: '访谈' })
  const viking = async (_config, action, args) => {
    if (action === 'attrs') return { attrs: { tags: stored.get(args.uri) ?? [] } }
    if (action === 'set_tags') return void stored.set(args.uri, args.tags)
    if (action === 'ls') return []
    if (action === 'read') return '正文'
    throw new Error(`unexpected ${action}`)
  }
  const context = createProjectContext({ viking, imports }), { rev } = await context.noteContent(scope, uri)
  expect(await context.setNoteNature(scope, uri, '原始', rev)).toEqual({ uri, nature: '原始' })
  expect(stored.get(uri)).toEqual(['type=原料', '状态=有效', '性质=原始'])
  // The kind is a record of its own: neither takes the other's place.
  await context.setNoteKind(scope, uri, '逐字稿')
  await context.setNoteKind(scope, uri, '参考资料')
  expect(stored.get(uri)).toEqual(['type=原料', '状态=有效', '性质=原始', 'kind=参考资料'])
  // A Markdown file would be taken for AI's by the rules; a person said otherwise.
  const tool = createTagBackfill({ projects: async () => [project], imports, viking, scopeFor: async () => scope, journal: { list: async () => [] } })
  expect((await tool.plan()).total).toBe(0)
  for (const [at, nature, statusCode] of [[uri, '未知', 400], [`${root}/知识库/2026-12-15_访谈`, '原始', 403], [`${root}/沉淀`, '原始', 403]]) {
    await expect(context.setNoteNature(scope, at, nature, rev)).rejects.toMatchObject({ statusCode })
  }
})
