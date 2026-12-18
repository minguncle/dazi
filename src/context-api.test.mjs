// @vitest-environment node
import { describe, expect, onTestFinished, test, vi } from 'vitest'
import express from 'express'
import { execFile, spawn } from 'node:child_process'
import { spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile, copyFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { COMPANY_ROOT, createProjectContext, projectContextRoot, projectOfUri, resolveStandardNames } from '../server/context-api.mjs'
import { registerProjectSkillRoutes } from '../server/knowledge-base-project-skill-routes.mjs'
import { createMemoryContextImportStore } from '../server/context-imports.mjs'
import { createFactConflictService } from '../server/fact-conflicts.mjs'
import { callOpenViking } from '../server/openviking.mjs'
import { createMemoryContextFileStore } from '../server/context-files.mjs'
import { isolatedDaziEnv } from './test/dazi-env.mjs'
import { PYTHON_CHILD_TIMEOUT_MS } from './test/python-timeouts.mjs'
import { copySkillScripts } from './test/skill-scripts.mjs'
import { errorBody, errorMessage } from '../server/i18n/index.mjs'
import { t } from './test/i18n.mjs'

const project = { id: '11111111-2222-4333-8444-555555555555', name: '示例咖啡试点', client: '示例咖啡' }
const root = 'viking://resources/客户/示例咖啡/示例咖啡试点'
// Someone who reads Chinese (docs/i18n.md): the words these tests check are the Chinese ones.
const zh = { locale: 'zh-CN' }
/** A refusal as someone reading `locale` is told it: its code and status, and its words in that language. */
async function refusal(promise, locale = 'zh-CN') {
  const error = await promise.then(() => { throw new Error('expected a refusal') }, e => e)
  return Object.assign({ ...error }, { message: errorMessage(error, locale) })
}

describe('projectOfUri', () => {
  const projects = [
    { id: 'p-example', name: '示例项目', client: '' },
    { id: 'p-test1', name: '测试项目1', client: '' },
    { id: 'p-demo', name: '演示项目·咖啡新品上市', client: '演示客户' },
  ]
  const uri = 'viking://resources/客户/演示客户/演示项目·咖啡新品上市/沉淀/2026-12-01_客户偏好与禁忌_品牌部何经理/2026-12-01_客户偏好与禁忌品牌部何经理.md'

  test('finds an entry after projects without clients', () => {
    expect(projectOfUri(projects, uri)).toBe(projects[2])
  })

  test('skips a project whose name contains a slash', () => {
    expect(projectOfUri([{ name: 'a/b', client: '演示客户' }, projects[2]], uri)).toBe(projects[2])
  })

  test('returns null for company content even with unmapped projects', () => {
    expect(projectOfUri(projects, 'viking://resources/公司/制度/x')).toBeNull()
  })

  test('finds a department space without a client', () => {
    const space = { name: '策划部', departmentId: 'd1', client: '' }
    expect(projectOfUri([space], 'viking://resources/部门空间/策划部/x')).toBe(space)
  })

  test('finds a moved personal space by its old directory', () => {
    const space = { id: 'p1', name: '新名字', client: '个人空间', storageName: 'p1', storageAlias: '旧名字' }
    expect(projectOfUri([space], 'viking://resources/客户/个人空间/旧名字/x')).toBe(space)
  })

  test('returns null for a valid address when there are no projects', () => {
    expect(projectOfUri([], uri)).toBeNull()
  })

  test('rejects an invalid address even when there are no projects', () => {
    expect(() => projectOfUri([], 'viking://resources/../x')).toThrow(expect.objectContaining({ statusCode: 403 }))
  })

  test('propagates an unexpected error before a matching project', () => {
    const error = new TypeError('cannot read project name')
    const broken = { get name() { throw error } }
    expect(() => projectOfUri([broken, projects[2]], uri)).toThrow(expect.toBeOneOf([error]))
  })

  test.each(['viking://resources/../x', 42])('rejects an invalid address %s', uri => {
    expect(() => projectOfUri(projects, uri)).toThrow(expect.objectContaining({ statusCode: 403 }))
  })
})

function fakeViking() {
  const calls = []
  const viking = async (_config, action, payload) => {
    calls.push({ action, ...payload })
    if (action === 'find') {
      return payload.targetUri === root
        ? { resources: [{ uri: `${root}/知识库/a/a.md`, score: 0.6, abstract: '项目' }, { uri: 'viking://resources/客户/别的/项目/x.md', score: 0.99 }] }
        : { resources: [{ uri: `${COMPANY_ROOT}/方法/sop/sop.md`, score: 0.8, abstract: '公司' }] }
    }
    if (action === 'ls') return [{ uri: `${payload.uri}/知识库`, isDir: true, abstract: '知识库摘要' }, { uri: `${payload.uri}/.abstract.md` }]
    if (action === 'read') return payload.uri.endsWith('.abstract.md') ? '目录摘要' : '正文'
    if (action === 'attrs') {
      if (payload.uri.includes('故障')) throw new Error('ov down')
      return { attrs: { tags: payload.uri.includes('北山专题') ? ['范围=客户', '客户=北山酒店'] : payload.uri.includes('旧版') ? ['范围=公司', '状态=已过期'] : payload.uri.endsWith('sop') ? ['范围=公司'] : [] } }
    }
    throw new Error(action)
  }
  return { calls, viking }
}

test('company content scoped to a client or retired stays out of browse and read', async () => {
  const { viking } = fakeViking()
  const listing = [`${COMPANY_ROOT}/产品/示例客服`, `${COMPANY_ROOT}/产品/北山专题`, `${COMPANY_ROOT}/产品/旧版`].map(uri => ({ uri, isDir: true }))
  const context = createProjectContext({ viking: async (config, action, payload, options) => action === 'ls' && payload.uri === `${COMPANY_ROOT}/产品` ? listing : viking(config, action, payload, options) })
  const scope = { project, config: {} }
  // Untagged structural folders stay visible; client-scoped and expired ones are hidden.
  expect((await context.browse(scope, { uri: `${COMPANY_ROOT}/产品` })).entries.map(e => e.uri)).toEqual([`${COMPANY_ROOT}/产品/示例客服`])
  // A hidden folder also hides what is inside it, for both browse and read.
  await expect(context.read(scope, { uri: `${COMPANY_ROOT}/产品/北山专题/方案/方案.md` })).rejects.toMatchObject({ statusCode: 403 })
  await expect(context.browse(scope, { uri: `${COMPANY_ROOT}/产品/北山专题` })).rejects.toMatchObject({ statusCode: 403 })
  await expect(context.read(scope, { uri: `${COMPANY_ROOT}/产品/旧版/x.md` })).rejects.toMatchObject({ statusCode: 403 })
  expect((await context.read(scope, { uri: `${COMPANY_ROOT}/方法/sop/sop.md` })).content).toBe('正文')
  // When the scope cannot be checked, reading fails closed.
  await expect(context.read(scope, { uri: `${COMPANY_ROOT}/故障/x.md` })).rejects.toMatchObject({ statusCode: 503 })
  // This project's own content is never checked against company rules.
  expect((await context.read(scope, { uri: `${root}/知识库/北山专题/a.md` })).content).toBe('正文')
})

test('the project root comes from the project settings and refuses unmapped projects', async () => {
  expect(projectContextRoot(project)).toBe(root)
  const unmapped = async project => refusal((async () => projectContextRoot(project))())
  expect(await unmapped({ name: '无客户' })).toMatchObject({ statusCode: 409, code: 'PROJECT_CONTEXT_UNMAPPED', message: expect.stringContaining('客户') })
  expect(await unmapped({ name: 'a/b', client: '示例咖啡' })).toMatchObject({ statusCode: 409, code: 'PROJECT_CONTEXT_UNMAPPED', message: expect.stringContaining('名称') })
  // In English, the same refusals in English words.
  expect((await refusal((async () => projectContextRoot({ name: '无客户' }))(), 'en')).message).toBe(t('en', 'context.error.PROJECT_CONTEXT_UNMAPPED'))
})

test('a renamed project keeps reading and writing the directory it was created with', async () => {
  const space = { id: 'ps', name: 'alice的个人空间', storageName: '安福杰尼的个人空间', client: '个人空间' }
  const kept = 'viking://resources/客户/个人空间/安福杰尼的个人空间'
  expect(projectContextRoot(space)).toBe(kept)
  expect(projectContextRoot({ ...space, storageName: null })).toBe('viking://resources/客户/个人空间/alice的个人空间')
  expect(projectContextRoot({ id: 'd', name: '新部门名', storageName: '策划部', departmentId: 'd1' })).toBe('viking://resources/部门空间/策划部')
  const calls = [], added = []
  const context = createProjectContext({
    viking: async (_config, action, payload) => { calls.push({ action, ...payload }); return action === 'find' ? { resources: [{ uri: `${kept}/沉淀/偏好/2026-11-01_旧条目.md`, score: 0.9, abstract: '旧' }] } : [] },
    addMarkdown: async (_config, input) => { added.push(input); return { root_uri: `${input.parent}/${input.fileName}` } },
  })
  const scope = { config: {}, project: space, principal: { kind: 'user', id: 'u1', name: 'alice' } }
  // What was saved before the rename is still found, under the old directory.
  const found = await context.search(scope, { query: '旧条目', company: false })
  expect(calls.find(c => c.action === 'find').targetUri).toBe(kept)
  expect(found.resources.map(r => r.uri)).toEqual([`${kept}/沉淀/偏好/2026-11-01_旧条目.md`])
  // New entries go next to the old ones, and carry the project's current name as a tag.
  const saved = await context.import(scope, { title: '新条目', content: '正文', type: '原料', author: 'alice' })
  expect(saved.uri.startsWith(`${kept}/沉淀/`)).toBe(true)
  expect(added[0].tags).toContain('项目=alice的个人空间')
})

test('search covers this project plus company-wide content, filters by tags and drops excluded states and foreign hits', async () => {
  const { calls, viking } = fakeViking()
  const context = createProjectContext({ viking })
  const result = await context.search({ project, config: {} }, { query: '审核口径', tags: ['type=规范', '产品=标准版'], limit: 5 })
  expect(result.resources.map(r => [r.origin, r.uri])).toEqual([['公司通用', `${COMPANY_ROOT}/方法/sop/sop.md`], ['本项目', `${root}/知识库/a/a.md`]])
  const [own, company] = calls
  expect(own.targetUri).toBe(root)
  expect(own.filter).toEqual({ op: 'and', conds: [
    { op: 'and', conds: [{ op: 'must', field: 'search_tags', conds: ['type=规范'] }, { op: 'must', field: 'search_tags', conds: ['产品=标准版'] }] },
    { op: 'must_not', field: 'search_tags', conds: ['状态=已过期', '状态=已迁移'] }] })
  expect(company.targetUri).toBe(COMPANY_ROOT)
  expect(company.filter.conds[0]).toEqual({ op: 'must', field: 'search_tags', conds: ['范围=公司'] })
  calls.length = 0
  await context.search({ project, config: {} }, { query: 'x', company: false })
  expect(calls.map(call => call.action)).toEqual(['find', 'attrs'])
  await expect(context.search({ project, config: {} }, { query: 'x', tags: ['坏标签'] })).rejects.toMatchObject({ statusCode: 400 })
})

test('search and both read paths keep available tags and infer older entries when attrs is unavailable', async () => {
  const scope = { project, config: {} }
  const file = root + '/沉淀/2026-12-01_原件', part = file + '/正文.md'
  const source = root + '/会议/逐字稿', known = root + '/知识库/已标注'
  const unknown = root + '/其他/无记录'
  const tags = ['type=原料', '性质=ai加工', '来源人=Agent']
  const imports = { results: vi.fn(async () => [
    { uri: file, file: { id: 'file' }, tags: ['kind=文档'], requestId: 'old-file' },
    { uri: file, tags: ['kind=资料'], requestId: 'classify:123' },
  ]) }
  const viking = vi.fn(async (_config, action, { uri }, options) => {
    if (action === 'find') return { resources: [
      { uri: known, tags, provenance: { source: 'storage' } }, { uri: part }, { uri: source }, { uri: unknown },
    ] }
    if (action === 'attrs') {
      expect(options.timeoutMs).toBe(5000)
      if (uri === known) return { result: { attrs: { tags } } }
      throw new Error('attrs unavailable')
    }
    if (action === 'ls') return [{ uri: part, isDir: false }]
    if (action === 'read') return '正文'
  })
  const context = createProjectContext({ imports, viking })
  const { resources } = await context.search(scope, { query: '资料', company: false })
  expect(resources.map(r => [r.uri, r.nature, r.tags])).toEqual([
    // 会议/逐字稿 has no record and its tags could not be read: where it is filed is not enough to call it an original.
    [known, 'AI加工', tags], [part, '原始', ['kind=资料']], [source, '未标注', []], [unknown, '未标注', []],
  ])
  expect(resources[0].provenance).toEqual({ source: 'storage' })
  expect(viking.mock.calls.filter(([, action]) => action === 'attrs').map(([, , { uri }]) => uri)).toEqual([part, source, unknown])
  expect(imports.results).toHaveBeenCalledTimes(1)
  for (const uri of [file, part]) {
    expect(await context.read(scope, { uri })).toEqual({ uri, nature: '原始', tags: ['kind=资料'], content: '正文' })
  }
  expect(await context.read(scope, { uri: known })).toEqual({ uri: known, nature: 'AI加工', tags, content: '正文' })
  expect(await context.read(scope, { uri: unknown })).toEqual({ uri: unknown, nature: '未标注', tags: [], content: '正文' })
})

test('search reads attributes for at most eight hits at a time', async () => {
  let active = 0, peak = 0
  const uris = Array.from({ length: 19 }, (_, i) => root + '/资料/' + i)
  const context = createProjectContext({ viking: async (_, action) => {
    if (action === 'find') return { resources: uris.map(uri => ({ uri })) }
    peak = Math.max(peak, ++active)
    await new Promise(resolve => setImmediate(resolve))
    active--
    return { attrs: { tags: ['性质=原始'] } }
  } })
  const { resources } = await context.search({ project, config: {} }, { query: '资料', company: false, limit: 19 })
  expect(peak).toBe(8)
  expect(resources.map(r => [r.uri, r.tags, r.nature])).toEqual(uris.map(uri => [uri, ['性质=原始'], '原始']))
})

test('browse and read stay inside this project and company content', async () => {
  const { viking } = fakeViking()
  const context = createProjectContext({ viking })
  const scope = { project, config: {} }
  expect(await context.browse(scope, {})).toEqual({ uri: root, abstract: '目录摘要', entries: [{ uri: `${root}/知识库`, isDir: true, abstract: '知识库摘要' }] })
  expect((await context.browse(scope, { uri: `${COMPANY_ROOT}/方法` })).uri).toBe(`${COMPANY_ROOT}/方法`)
  await expect(context.browse(scope, { uri: 'viking://resources/客户/别的/项目' })).rejects.toMatchObject({ statusCode: 403 })
  await expect(context.read(scope, { uri: `${root}/../../别的/项目/x.md` })).rejects.toMatchObject({ statusCode: 403 })
  expect(await context.read(scope, { uri: `${root}/知识库/a/a.md` })).toEqual({ uri: `${root}/知识库/a/a.md`, content: '正文', tags: [], nature: '原始' })
})

test('a project with nothing stored yet browses as empty, while a missing sub-folder is still an error', async () => {
  const missing = Object.assign(new Error('RESOURCE_NOT_FOUND'), { code: 'OV_NOT_FOUND' })
  const context = createProjectContext({ viking: async (_config, action) => { if (action === 'ls') throw missing; return '' } })
  const scope = { project, config: {}, principal: { kind: 'user', id: 'u', name: '读者', role: 'member', ...zh } }
  expect(await context.browse(scope, {})).toEqual({ uri: root, abstract: '', entries: [], empty: true, note: expect.stringContaining('还没有存入内容') })
  // Someone who reads English is told the same in English.
  expect((await context.browse({ ...scope, principal: { ...scope.principal, locale: 'en' } }, {})).note).toBe(t('en', 'context.browse.empty'))
  await expect(context.browse(scope, { uri: `${root}/沉淀/不存在` })).rejects.toBe(missing)
})

test('free text maps to confirmed standard names and aliases', () => {
  const { tags } = resolveStandardNames('DemoCoffee 标准版 早餐，组合装也要')
  expect(tags).toEqual(expect.arrayContaining(['客户=示例咖啡', '产品=标准版', '产品=组合装']))
  expect(() => resolveStandardNames('')).toThrow()
})

// ---- 端到端：搭子路由 + 打包的 dazi.py / dazi_mcp.py ----
const python = ['python3', 'python'].find(cmd => spawnSync(cmd, ['--version']).status === 0)
const assets = join(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'skill-assets')

async function platform(t) {
  const { calls, viking } = fakeViking()
  const access = {
    authenticate: async (_id, authorization) => { if (authorization !== 'Bearer project-token') throw Object.assign(new Error('凭证无效'), { statusCode: 401 }); return { project } },
    resolve: async (_id, authorization) => { if (authorization !== 'Bearer project-token') throw Object.assign(new Error('凭证无效'), { statusCode: 401 }); return { project, config: {} } },
    assertCurrent: async () => {},
  }
  const app = express()
  registerProjectSkillRoutes(app, { access, context: createProjectContext({ viking }) })
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  const dir = await mkdtemp(join(tmpdir(), 'zy-'))
  t.onTestFinished(async () => { server.close(); await rm(dir, { recursive: true, force: true }) })
  await mkdir(join(dir, 'scripts'))
  await copySkillScripts(join(dir, 'scripts'), ['dazi.py', 'dazi_mcp.py'])
  await writeFile(join(dir, 'config.json'), JSON.stringify({ schemaVersion: 1, projectId: project.id, platformApiBaseUrl: `http://127.0.0.1:${server.address().port}/api`, credential: 'project-token' }))
  return { dir, calls, url: `http://127.0.0.1:${server.address().port}` }
}

test('routes need the project credential', async t => {
  const { url } = await platform(t)
  const base = `${url}/api/kb-projects/${project.id}/skill-api/context`
  expect((await fetch(`${base}/taxonomy`)).status).toBe(401)
  expect((await fetch(`${base}/taxonomy`, { headers: { authorization: 'Bearer project-token' } })).status).toBe(200)
  expect((await fetch(`${base}/search`, { method: 'POST', headers: { authorization: 'Bearer project-token', 'content-type': 'application/json' }, body: JSON.stringify({ query: 'x', targetUri: 'viking://resources' }) })).status).toBe(400)
})

// Several CLI child processes are started here, so the limit covers machine-load-sensitive startup time.
test.skipIf(!python)('dazi.py searches, browses, reads and resolves through 搭子', async t => {
  const { dir, calls } = await platform(t)
  const env = isolatedDaziEnv(dir)
  const run = async (...args) => JSON.parse((await promisify(execFile)(python, [join(dir, 'scripts', 'dazi.py'), ...args], { encoding: 'utf8', env })).stdout)
  const found = await run('search', '审核口径', '--tag', 'type=规范', '--limit', '5')
  expect(found.resources[0]).toMatchObject({ origin: '公司通用' })
  expect(calls.find(c => c.action === 'find').filter.conds[0]).toEqual({ op: 'must', field: 'search_tags', conds: ['type=规范'] })
  expect((await run('browse')).uri).toBe(root)
  expect((await run('read', `${root}/知识库/a/a.md`)).content).toBe('正文')
  expect((await run('resolve', 'DemoCoffee 标准版')).tags).toEqual(expect.arrayContaining(['客户=示例咖啡', '产品=标准版']))
  expect((await run('taxonomy')).types.map(t => t.value)).toContain('规范')
  await expect(run('search', 'x', '--tag', '坏标签')).rejects.toThrow()
}, PYTHON_CHILD_TIMEOUT_MS)

test.skipIf(!python)('dazi_mcp speaks MCP over stdio with the same tools', async t => {
  const { dir } = await platform(t)
  const child = spawn(python, [join(dir, 'scripts', 'dazi_mcp.py')], { stdio: ['pipe', 'pipe', 'inherit'], env: isolatedDaziEnv(dir) })
  t.onTestFinished(() => child.kill())
  const replies = []
  let buffer = ''
  child.stdout.on('data', chunk => { buffer += chunk; let i; while ((i = buffer.indexOf('\n')) >= 0) { replies.push(JSON.parse(buffer.slice(0, i))); buffer = buffer.slice(i + 1) } })
  const send = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
  const waitFor = async id => { for (let i = 0; i < 200 && !replies.find(r => r.id === id); i++) await new Promise(r => setTimeout(r, 50)); return replies.find(r => r.id === id) }
  send({ id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0' } } })
  expect((await waitFor(1)).result.serverInfo.name).toBe('dazi-context')
  send({ method: 'notifications/initialized' })
  send({ id: 2, method: 'tools/list' })
  expect((await waitFor(2)).result.tools.map(tool => tool.name)).toEqual(['context_search', 'context_browse', 'context_read', 'context_taxonomy', 'context_resolve', 'context_import', 'vault_docs__search', 'vault_docs__browse', 'vault_docs__read', 'vault_docs__import'])
  send({ id: 3, method: 'tools/call', params: { name: 'context_search', arguments: { query: '审核口径', tags: ['type=规范'] } } })
  const called = await waitFor(3)
  expect(called.result.isError).toBeFalsy()
  expect(JSON.parse(called.result.content[0].text).root).toBe(root)
  send({ id: 4, method: 'tools/call', params: { name: 'context_browse', arguments: { uri: 'viking://resources/客户/别的/项目' } } })
  expect((await waitFor(4)).result.isError).toBe(true)
  send({ id: 5, method: 'nope' })
  expect((await waitFor(5)).error.code).toBe(-32601)
})

test('files a note under 沉淀 by kind and domain, and rejects any other folder', async () => {
  const added = []
  const context = createProjectContext({ viking: async () => ({}), addMarkdown: async (_config, input) => { added.push(input); return { root_uri: 'viking://x' } } })
  const scope = { config: {}, project: { id: 'p', name: '项目', client: '客户' }, principal: { kind: 'user', id: 'u', name: '小明', role: 'member' } }
  await context.import(scope, { title: '某卡点', content: '正文', type: '案例', kind: '卡点', author: '小明', directory: '卡点/投放' })
  expect(added[0].parent).toBe('viking://resources/客户/客户/项目/沉淀/卡点/投放')
  await context.import(scope, { title: '某文档', content: '正文', type: '案例', author: '小明' })
  expect(added[1].parent).toBe('viking://resources/客户/客户/项目/沉淀')
  for (const directory of ['知识库', '卡点/../知识库', '卡点/瞎编', '/卡点']) await expect(context.import(scope, { title: '某卡点', content: '正文', type: '案例', author: '小明', directory })).rejects.toMatchObject({ statusCode: 400 })
})

// Left to itself the store cuts a long text at its headings and names each part after the heading it starts with, so
// the parts carry no order: read back sorted by name, a document numbered 一、二、三 came out 九…五…一. Kept whole, it
// reads in the order it was written.
test('a document is stored whole, so it reads back in the order it was written', async () => {
  const added = []
  const context = createProjectContext({ viking: async () => ({}), addMarkdown: async (_config, input) => { added.push(input); return { root_uri: 'viking://x' } } })
  const scope = { config: {}, project: { id: 'p', name: '项目', client: '客户' }, principal: { kind: 'user', id: 'u', name: '小明', role: 'member' } }
  await context.import(scope, { title: '某长文', content: '## 一、开头\n\n正文'.repeat(40), type: '案例', kind: '会议纪要', author: '小明' })
  expect(added[0].parseMode).toBe('no_split')
})

test('removeNote reaches a filed entry but not the folder holding it', async () => {
  const viking = async () => ({})
  const context = createProjectContext({ viking, addMarkdown: async () => ({ root_uri: 'x' }) })
  const scope = { config: {}, project: { id: 'p', name: '项目', client: '客户' } }
  const root = 'viking://resources/客户/客户/项目'
  await context.removeNote(scope, `${root}/沉淀/卡点/投放/2026-11-06_某卡点`)
  await expect(context.removeNote(scope, `${root}/沉淀/卡点/投放`)).rejects.toMatchObject({ statusCode: 403 })
  await expect(context.removeNote(scope, `${root}/沉淀/别的/2026-11-06_某卡点`)).rejects.toMatchObject({ statusCode: 403 })
})

test('setAside takes an entry out of the project, out of every searched tree, with its shares', async () => {
  const calls = [], withdrawn = []
  const context = createProjectContext({ viking: async (_config, action, input) => { calls.push([action, input]); return {} }, addMarkdown: async () => ({ root_uri: 'x' }),
    promotions: { withdraw: async (_scope, uri) => withdrawn.push(uri) } })
  const scope = { config: {}, project: { id: 'p', name: '项目', client: '客户' } }
  const root = 'viking://resources/客户/客户/项目'
  const { uri } = await context.setAside(scope, `${root}/沉淀/进展/2026-12-14_北山切回`, 'say-m1')
  expect(uri).toBe('viking://resources/.已撤回/p/say-m1_2026-12-14_北山切回')
  for (const searched of [root, COMPANY_ROOT]) expect(uri.startsWith(searched)).toBe(false)
  expect(calls.find(([action]) => action === 'mv')[1]).toEqual({ fromUri: `${root}/沉淀/进展/2026-12-14_北山切回`, toUri: uri })
  expect(withdrawn).toEqual([`${root}/沉淀/进展/2026-12-14_北山切回`])
  expect(calls.some(([action]) => action === 'rm')).toBe(false)
  await expect(context.setAside(scope, `${root}/沉淀/进展`, 'say-m1')).rejects.toMatchObject({ statusCode: 403 })
})

test('setAside done once already, its answer lost: done, not an error', async () => {
  const at = 'viking://resources/客户/客户/项目/沉淀/进展/2026-12-14_北山切回'
  const context = createProjectContext({ addMarkdown: async () => ({ root_uri: 'x' }), viking: async (_config, action, input) => {
    if (action === 'mv') throw Object.assign(new Error('timeout'), { retryable: true })
    if (action === 'ls' && input.uri === at) throw new Error('RESOURCE_NOT_FOUND')
    return { isDir: true }
  } })
  const scope = { config: {}, project: { id: 'p', name: '项目', client: '客户' } }
  expect(await context.setAside(scope, at, 'say-m1')).toEqual({ uri: 'viking://resources/.已撤回/p/say-m1_2026-12-14_北山切回', from: at })
})

test('reading an entry by its own address returns its text, part by part, instead of failing on a folder', async () => {
  const calls = []
  const viking = async (_config, action, payload) => {
    calls.push([action, payload.uri])
    if (action === 'ls') return [{ uri: `${root}/沉淀/2026-11-11_投放SOP/第2段.md`, isDir: false }, { uri: `${root}/沉淀/2026-11-11_投放SOP/第1段.md`, isDir: false }, { uri: `${root}/沉淀/2026-11-11_投放SOP/.abstract.md`, isDir: false }]
    if (action === 'read') return payload.uri.endsWith('第1段.md') ? '一' : payload.uri.endsWith('第2段.md') ? '二' : '原样'
    if (action === 'attrs') return { attrs: { tags: [] } }
  }
  const context = createProjectContext({ viking })
  const scope = { project, config: {}, principal: { kind: 'user', id: 'u', role: 'member' } }
  expect(await context.read(scope, { uri: `${root}/沉淀/2026-11-11_投放SOP` })).toEqual({ uri: `${root}/沉淀/2026-11-11_投放SOP`, tags: [], nature: '未标注', content: ['一', '二'].join(String.fromCharCode(10, 10)) })
  // A file is still read as it is, and so is a slice of anything.
  expect((await context.read(scope, { uri: `${root}/沉淀/2026-11-11_投放SOP/第1段.md` })).content).toBe('一')
  expect((await context.read(scope, { uri: `${root}/沉淀/2026-11-11_投放SOP`, offset: 0, limit: 10 })).content).toBe('原样')
})

// A page keeps the listing it was opened with: an entry updated, renamed or deleted elsewhere leaves it holding an
// address the store no longer answers. Reported as a page out of date, which it can put right by itself, rather than as
// a failure it can only show until someone reopens the whole thing.
test('an address the store no longer answers is reported as a page out of date, not as a failure', async () => {
  const viking = async (_config, action) => {
    if (action === 'ls') throw Object.assign(new Error('RESOURCE_NOT_FOUND'), { code: 'OV_NOT_FOUND', httpStatus: 404 })
    if (action === 'read') throw Object.assign(new Error('OpenViking 服务请求失败（HTTP 400）'), { code: 'OV_HTTP_ERROR', httpStatus: 400 })
    return {}
  }
  const context = createProjectContext({ viking })
  const scope = { project, config: {}, principal: { kind: 'user', id: 'u', role: 'member' } }
  // An entry's own address: the folder behind it is gone.
  await expect(context.read(scope, { uri: `${root}/沉淀/2026-11-11_已改名` })).rejects.toMatchObject({ statusCode: 404, code: 'NOTE_MOVED' })
  // An address where a document was kept but now holds a folder the store will not read.
  await expect(context.read(scope, { uri: `${root}/沉淀/2026-11-11_已改名/某文档` })).rejects.toMatchObject({ statusCode: 404, code: 'NOTE_MOVED' })
  // The panel opens an entry through noteContent, not read: the same stale address is said the same way there.
  await expect(context.noteContent(scope, `${root}/沉淀/2026-11-11_已改名`)).rejects.toMatchObject({ statusCode: 404, code: 'NOTE_MOVED' })
})

test('setNoteKind retags one entry, keeps its other tags and makes the list show the new kind', async () => {
  const calls = [], imports = createMemoryContextImportStore()
  const viking = async (_config, action, payload) => {
    calls.push({ action, ...payload })
    if (action === 'attrs') return { attrs: { tags: ['type=原料', 'kind=会议纪要', '来源人=李小安'] } }
    if (action === 'ls') return [{ uri: `${root}/沉淀/2026-11-05_某纪要`, isDir: true, modTime: '2026-11-05T00:00:00Z' }]
  }
  const context = createProjectContext({ viking, imports })
  const scope = { project, config: {} }
  expect(await context.setNoteKind(scope, `${root}/沉淀/2026-11-05_某纪要`, ' 逐字稿 ')).toEqual({ uri: `${root}/沉淀/2026-11-05_某纪要`, kind: '逐字稿' })
  expect(calls.find(call => call.action === 'set_tags')).toMatchObject({ uri: `${root}/沉淀/2026-11-05_某纪要`, tags: ['type=原料', '来源人=李小安', 'kind=逐字稿'], mode: 'replace' })
  expect((await context.noteIndex(scope)).entries[0].kind).toBe('逐字稿')
  // A second change replaces the first; folders, other trees and odd values are refused before anything is written.
  await context.setNoteKind(scope, `${root}/沉淀/2026-11-05_某纪要`, '项目脉络')
  expect((await context.noteIndex(scope)).entries[0].kind).toBe('项目脉络')
  const writes = calls.filter(call => call.action === 'set_tags').length
  await expect(context.setNoteKind(scope, `${root}/沉淀`, '逐字稿')).rejects.toMatchObject({ statusCode: 403 })
  await expect(context.setNoteKind(scope, `${root}/知识库/2026-11-05_x`, '逐字稿')).rejects.toMatchObject({ statusCode: 403 })
  for (const bad of ['', 'a=b', '两 个', 'x'.repeat(21)]) await expect(context.setNoteKind(scope, `${root}/沉淀/2026-11-05_某纪要`, bad)).rejects.toMatchObject({ statusCode: 400 })
  expect(calls.filter(call => call.action === 'set_tags')).toHaveLength(writes)
})

test('a person manages what they pushed: lists it, deletes it with its original file, and cannot delete a colleague\'s', async () => {
  const calls = [], imports = createMemoryContextImportStore(), removed = []
  const live = new Set()
  const viking = async (_config, action, payload) => {
    calls.push({ action, ...payload })
    if (action === 'ls') return [...live].map(uri => ({ uri, isDir: true, modTime: '2026-11-12T00:00:00Z' }))
    if (action === 'rm') live.delete(payload.uri)
    if (action === 'find') return { resources: [] }
    return {}
  }
  const files = { save: async record => ({ id: 'f1', storage: 'db', ...record }), get: async id => ({ id }), remove: async (id, projectId) => { removed.push([id, projectId]) } }
  const context = createProjectContext({ viking, imports, files, addMarkdown: async (_config, { fileName, parent }) => { const uri = `${parent}/${fileName.replace(/\.md$/, '')}`; live.add(uri); return { root_uri: uri } }, parseFile: async () => ({ markdown: '表格正文' }) })
  const as = (id, name, role = 'member') => ({ project, config: {}, principal: { kind: 'user', id, name, role } })
  const li = as('li', '李四'), zhao = as('zhao', '赵敏'), boss = as('wang', '王五', 'owner')
  const mine = await context.import(li, { title: '投放日报', file: { name: '日报.csv', contentBase64: Buffer.from('a,b').toString('base64') }, type: '原料', author: '李四', requestId: 'req-li-0001' })
  const hers = await context.import(zhao, { title: '达人名单', content: '正文', type: '原料', author: '赵敏', requestId: 'req-zhao-0001' })
  // From before the pusher was recorded: it goes by the name it was filed under.
  const old = `${root}/沉淀/2026-10-01_旧纪要`; live.add(old)
  await imports.claim(project.id, 'r-old', 'x'); await imports.complete(project.id, 'r-old', { uri: old, tags: ['type=原料', '来源人=李四'] })

  expect((await context.myNotes(li)).entries.map(e => [e.title, e.mine])).toEqual(expect.arrayContaining([['投放日报', true], ['旧纪要', true]]))
  expect((await context.myNotes(li)).entries).toHaveLength(2)
  expect((await context.myNotes(li)).entries.find(e => e.uri === old)).toMatchObject({ nature: 'AI加工', tags: ['type=原料', '来源人=李四'] })
  expect((await context.myNotes(zhao)).entries.map(e => e.title)).toEqual(['达人名单'])
  // Whoever owns the space sees all of it, marked with whose it is.
  expect(await context.myNotes(boss)).toMatchObject({ all: true, entries: expect.arrayContaining([expect.objectContaining({ title: '达人名单', mine: false, author: '赵敏' })]) })

  await expect(context.removeOwnNote(zhao, mine.uri)).rejects.toMatchObject({ statusCode: 403, code: 'NOT_YOUR_NOTE' })
  await expect(context.removeOwnNote(zhao, old)).rejects.toMatchObject({ statusCode: 403 })
  // Carrying a colleague's name does not make their recorded entries yours.
  await expect(context.removeOwnNote(as('eve', '赵敏'), hers.uri)).rejects.toMatchObject({ statusCode: 403 })
  await expect(context.removeOwnNote({ project, config: {}, principal: { kind: 'system', id: 's', name: '李四', role: 'member' } }, mine.uri)).rejects.toMatchObject({ statusCode: 403 })
  expect(calls.filter(call => call.action === 'rm')).toHaveLength(0)

  expect(await context.removeOwnNote(li, mine.uri)).toEqual({ uri: mine.uri, deleted: true })
  expect(removed).toEqual([['f1', project.id]])
  await context.removeOwnNote(li, old)
  await context.removeOwnNote(boss, hers.uri)
  expect(live.size).toBe(0)
  // Only dated entries under 沉淀/, as for every delete.
  await expect(context.removeOwnNote(boss, `${root}/沉淀`)).rejects.toMatchObject({ statusCode: 403 })
})

test('removeNote deletes one entry directly under 沉淀 and nothing else', async () => {
  const calls = []
  const context = createProjectContext({ viking: async (_config, action, payload) => { calls.push({ action, ...payload }) } })
  const scope = { project, config: {} }
  await context.removeNote(scope, `${root}/沉淀/2026-11-05_某规则`)
  expect(calls.filter(call => call.action === 'rm').map(call => call.uri)).toEqual([`${root}/沉淀/2026-11-05_某规则`])
  // Returns once the entry is gone, without waiting for the folder summary to be regenerated.
  expect(calls.find(call => call.action === 'rm').wait).toBe(false)
  await expect(context.removeNote(scope, `${root}/沉淀`)).rejects.toMatchObject({ statusCode: 403 })
  await expect(context.removeNote(scope, `${root}/沉淀/a/b.md`)).rejects.toMatchObject({ statusCode: 403 })
  await expect(context.removeNote(scope, `${root}/知识库/a`)).rejects.toMatchObject({ statusCode: 403 })
  await expect(context.removeNote(scope, `${root}/沉淀/../知识库`)).rejects.toThrow()
  expect(calls.filter(call => call.action === 'rm')).toHaveLength(1)
})

test('the project page lists dated entries under 沉淀/ wherever they are filed, newest first, and opens one in full', async () => {
  const base = 'viking://resources/客户/示例居住/示例居住公寓/沉淀'
  const tree = [
    { uri: `${base}/2026-11-06_项目脉络`, isDir: true, modTime: '2026-11-06T05:26:42Z' },
    { uri: `${base}/2026-11-06_项目脉络/2026-11-06_项目脉络.md`, isDir: false, modTime: '2026-11-06T05:24:02Z' },
    { uri: `${base}/卡点`, isDir: true }, { uri: `${base}/卡点/投放`, isDir: true },
    { uri: `${base}/卡点/投放/2026-11-08_含今天报502`, isDir: true, modTime: '2026-11-08T03:00:00Z' },
    { uri: `${base}/2026-11-06_逐字稿`, isDir: true, modTime: '2026-11-06T11:13:33Z' },
    { uri: `${base}/2026-11-06_逐字稿/逐字稿`, isDir: true },
    { uri: `${base}/原文件`, isDir: true }, { uri: `${base}/别的/2026-11-01_不该出现`, isDir: true },
  ]
  const parts = [`${base}/2026-11-06_逐字稿/逐字稿/.abstract.md`, `${base}/2026-11-06_逐字稿/逐字稿/逐字稿_10.md`, `${base}/2026-11-06_逐字稿/逐字稿/逐字稿_2.md`, `${base}/2026-11-06_逐字稿/逐字稿/逐字稿_1.md`]
  const viking = async (_config, action, input) => {
    if (action === 'ls') return input.uri === base ? tree : parts.map(uri => ({ uri, isDir: false }))
    if (action === 'read') return `[${input.uri.split('/').pop()}]`
    if (action === 'attrs') return { attrs: { tags: ['type=原料', '来源人=李小安'] } }
    return {}
  }
  // What kind of document each entry is comes from what its import answered; an entry with no record has none.
  const imports = { results: async projectId => projectId === 'p' ? [
    { uri: `${base}/2026-11-06_项目脉络`, tags: ['type=状态', 'kind=项目脉络'] }, { uri: `${base}/2026-11-06_逐字稿`, tags: ['type=原料'] }, { tags: [] },
  ] : [] }
  const context = createProjectContext({ viking, imports })
  const scope = { config: {}, project: { id: 'p', name: '示例居住公寓', client: '示例居住' } }
  const { entries, truncated } = await context.noteIndex(scope)
  expect(truncated).toBe(false)
  expect(entries.map(e => [e.title, e.directory, e.date])).toEqual([['含今天报502', '卡点/投放', '2026-11-08'], ['逐字稿', '', '2026-11-06'], ['项目脉络', '', '2026-11-06']])
  expect(entries.map(e => [e.nature, e.tags])).toEqual([
    ['未标注', []], ['AI加工', ['type=原料']], ['AI加工', ['type=状态', 'kind=项目脉络']],
  ])
  expect(entries.map(e => e.kind)).toEqual(['', '原料', '项目脉络'])
  expect(await context.noteCount(scope)).toBe(3)
  expect((await createProjectContext({ viking, imports: { results: async () => { throw new Error('db down') } } }).noteIndex(scope)).entries).toHaveLength(3)
  const note = await context.noteContent(scope, `${base}/2026-11-06_逐字稿`)
  expect(note).toMatchObject({ title: '逐字稿', tags: ['type=原料', '来源人=李小安'], truncated: false })
  expect(note.content).toBe('[逐字稿_1.md]\n\n[逐字稿_2.md]\n\n[逐字稿_10.md]')
  for (const uri of [`${base}/卡点/投放`, `${base}/别的/2026-11-01_不该出现`, 'viking://resources/客户/别家/项目/沉淀/2026-11-06_x', `${base}/2026-11-06_逐字稿/../../受限/2026-11-06_x`]) {
    await expect(context.noteContent(scope, uri)).rejects.toMatchObject({ statusCode: 403 })
  }
  const empty = createProjectContext({ viking: async () => { throw new Error('RESOURCE_NOT_FOUND') } })
  expect(await empty.noteIndex(scope)).toEqual({ entries: [], truncated: false })
  expect(await empty.noteCount(scope)).toBe(0)
})

test('the page shows where each entry is shared, and a department or company space what was shared into it', async () => {
  const space = { id: 'sp', name: 'AI解决方案技术部门', client: '', departmentId: 'd1' }
  const base = `${projectContextRoot(space)}/沉淀`
  const own = `${base}/经验/工具/2026-11-08_发布后核镜像`
  const fromHotel = 'viking://resources/客户/北山酒店/北山酒店/沉淀/卡点/投放/2026-11-07_含今天报502'
  const fromWeekly = 'viking://resources/客户/示例组织/示例组织周会/沉淀/2026-11-08_CSV编码/CSV编码.md'
  const approved = [
    { projectId: 'sp', projectName: 'AI解决方案技术部门', uri: own, title: '发布后核镜像', target: 'company', departmentId: null, departmentName: null, status: 'approved' },
    { projectId: 'p3', projectName: '北山酒店', uri: fromHotel, title: '含今天报502', target: 'department', departmentId: 'd1', departmentName: 'AI解决方案技术部门', status: 'approved', requestedBy: { name: '李四' }, decidedAt: '2026-11-08T02:00:00Z' },
    { projectId: 'p4', projectName: '示例组织周会', uri: fromWeekly, title: 'CSV编码', target: 'company', departmentId: null, status: 'approved', decidedAt: '2026-11-08T03:00:00Z' },
    { projectId: 'p5', projectName: '别的部门', uri: 'viking://resources/客户/x/y/沉淀/2026-11-08_别人的', title: '别人的', target: 'department', departmentId: 'd2', status: 'approved' },
  ]
  const promotions = { list: async ({ projectId, status } = {}) => approved.filter(p => (!projectId || p.projectId === projectId) && (!status || p.status === status)) }
  const viking = async (_config, action, input) => {
    if (action === 'ls') return input.uri === base ? [{ uri: own, isDir: true, modTime: '2026-11-08T01:00:00Z' }] : [{ uri: `${input.uri}/正文.md`, isDir: false }]
    if (action === 'read') return `[${input.uri.split('/').slice(-2).join('/')}]`
    if (action === 'attrs') return { attrs: { tags: ['来源人=李四'] } }
    return {}
  }
  const context = createProjectContext({ viking, promotions })
  const department = await context.noteIndex({ config: {}, project: space })
  expect(department.entries[0]).toMatchObject({ title: '发布后核镜像', shares: [{ target: 'company', departmentName: null }] })
  expect(department.sharedIn).toEqual([{ tags: [], nature: '未标注', uri: fromHotel, title: '含今天报502', date: '2026-11-07', from: '北山酒店', requestedBy: '李四', sharedAt: '2026-11-08T02:00:00Z' }])
  expect(await context.noteContent({ config: {}, project: space }, fromHotel)).toMatchObject({ title: '含今天报502', from: '北山酒店', content: '[2026-11-07_含今天报502/正文.md]', tags: ['来源人=李四'] })
  await expect(context.noteContent({ config: {}, project: space }, fromWeekly)).rejects.toMatchObject({ statusCode: 403 })

  // The company-wide space lists company shares from everywhere, a shared single file read as it is; a client project lists none.
  const companySpace = { id: 'co', name: 'Company', client: '示例组织' }
  const company = await context.noteIndex({ config: {}, project: companySpace }, { companyWide: true })
  expect(company.sharedIn.map(e => [e.title, e.from, e.date])).toEqual([['发布后核镜像', 'AI解决方案技术部门', '2026-11-08'], ['CSV编码', '示例组织周会', '2026-11-08']])
  expect((await context.noteContent({ config: {}, project: companySpace }, fromWeekly, { companyWide: true })).content).toBe('[2026-11-08_CSV编码/CSV编码.md]')
  expect((await context.noteIndex({ config: {}, project: { id: 'p3', name: '北山酒店', client: '北山酒店' } })).sharedIn).toBeUndefined()
})

test('returns one hit per document: the text rather than folder summaries, and no summary of a category folder', async () => {
  const root = 'viking://resources/客户/示例组织/示例组织周会', entry = `${root}/沉淀/2026-11-07_周会纪要_05-15`
  const asked = []
  const hits = {
    [root]: [
      { uri: `${root}/沉淀/卡点/.abstract.md`, score: 0.75, abstract: '卡点目录' },
      { uri: `${entry}/原文/.abstract.md`, score: 0.74, abstract: '目录摘要' },
      { uri: `${entry}/.abstract.md`, score: 0.738, abstract: '目录摘要' },
      { uri: `${entry}/原文/原文_3.md`, score: 0.735, abstract: '卡士酸奶方案' },
      { uri: `${entry}/原文/原文_1.md`, score: 0.72, abstract: '另一段' },
      { uri: `${root}/沉淀/2026-11-07_周会纪要_04-03/原文/.abstract.md`, score: 0.71, abstract: '只有摘要命中' },
    ],
    'viking://resources/公司': [
      { uri: 'viking://resources/公司/产品/示例服务/现状/.abstract.md', score: 0.7, abstract: '文件夹摘要' },
      { uri: 'viking://resources/公司/产品/示例服务/现状/现状_2.md', score: 0.69, abstract: '正文' },
      { uri: 'viking://resources/公司/制度/.abstract.md', score: 0.6, abstract: '只命中了摘要的文件夹' },
    ],
  }
  const context = createProjectContext({ viking: async (_config, action, input) => { if (action !== 'find') return {}; asked.push(input.limit); return { resources: hits[input.targetUri] ?? [] } } })
  const found = await context.search({ config: {}, project: { id: 'p', name: '示例组织周会', client: '示例组织' } }, { query: '本周风险和卡点', limit: 5 })
  expect(found.resources.map(r => [r.uri, r.score])).toEqual([
    [`${entry}/原文/原文_3.md`, 0.74],
    [`${root}/沉淀/2026-11-07_周会纪要_04-03/原文/.abstract.md`, 0.71],
    ['viking://resources/公司/产品/示例服务/现状/现状_2.md', 0.69],
    ['viking://resources/公司/制度/.abstract.md', 0.6],
  ])
  // Several hits collapse into one, so more are asked for than will be returned.
  expect(asked).toEqual([15, 15])
})

// A store for the early-answer tests: entries are folders of parts; `arrive(uri, text)` decides what an import leaves
// there before its task is done, and `finish` ends that task.
// The store finishing what it was still working on: the marks that hold the next change come off.
const storeDone = async store => { store.tasks.splice(0).forEach(task => task.resolve({})); await new Promise(resolve => setTimeout(resolve, 0)) }

function slowStore({ taskId, task } = {}) {
  const parts = new Map(), asked = [], tasks = []
  const viking = async (_config, action, payload, options) => {
    if (action === 'task' && task) return task(payload.id, options)
    if (action === 'ls') {
      const inside = [...parts.keys()].filter(uri => uri === payload.uri || uri.startsWith(`${payload.uri}/`))
      if (!inside.length) throw new Error('RESOURCE_NOT_FOUND')
      return inside.filter(uri => uri !== payload.uri).map(uri => ({ uri, isDir: !uri.endsWith('/part.md') }))
    }
    if (action === 'read') return parts.get(payload.uri) ?? ''
    if (action === 'find') return { resources: [] }
    if (action === 'rm') { for (const uri of [...parts.keys()]) if (uri === payload.uri || uri.startsWith(`${payload.uri}/`)) parts.delete(uri) }
    return {}
  }
  const store = { parts, asked, tasks, viking, arrive: (uri, text) => { parts.set(uri, ''); parts.set(`${uri}/part.md`, text) } }
  store.addMarkdown = async (_config, { fileName, parent, content }, options = {}) => {
    asked.push(options)
    const uri = `${parent}/${fileName.replace(/\.md$/, '')}`
    store.arrive(uri, content)
    if (!options.stored || !await options.stored({ root_uri: uri })) return { root_uri: uri }
    return { root_uri: uri, ...(taskId ? { task_id: taskId } : {}), processing: true, settled: new Promise((resolve, reject) => tasks.push({ resolve, reject })) }
  }
  return store
}
const tick = () => new Promise(resolve => setTimeout(resolve, 5))
const longText = '这是一段足够长的正文，用来核对存进去的内容确实是自己这一份，而不是别人放在同一个地址上的另一份。'

test('an import answers once its text can be read back; the record keeps a mark until the store is done', async () => {
  const imports = createMemoryContextImportStore(), store = slowStore()
  const context = createProjectContext({ viking: store.viking, imports, addMarkdown: store.addMarkdown, now: () => Date.parse('2026-11-18T02:00:00Z') })
  const scope = { project, config: {}, principal: { kind: 'user', id: 'u1', name: '王小明', ...zh } }
  const input = { title: '投放复盘', content: longText, type: '案例', author: '王小明', requestId: 'req-00001' }
  // Only a caller that asks gets the early answer; everything else (memory mirror, roster) waits as before.
  await context.import(scope, { ...input, title: '照旧等完', requestId: 'req-00000' })
  expect(store.asked[0]).toEqual({})
  const first = await context.import(scope, input, undefined, { returnWhenStored: true })
  expect(first).toMatchObject({ status: 'ok', processing: true, replayed: false })
  expect(first.note).toContain('已存好')
  expect(JSON.stringify(first)).not.toMatch(/settled|importId|processingSince/)
  // The same push again is the same answer; a new version waits until the store has finished with this one.
  expect(await context.import(scope, input, undefined, { returnWhenStored: true })).toMatchObject({ uri: first.uri, processing: true, replayed: true })
  await expect(context.import(scope, { ...input, content: `${longText}第二版` }, undefined, { returnWhenStored: true })).rejects.toMatchObject({ code: 'IMPORT_IN_PROGRESS' })
  store.tasks[0].resolve({})
  await tick()
  const after = await context.import(scope, input, undefined, { returnWhenStored: true })
  expect(after).toMatchObject({ replayed: true })
  expect(after.processing).toBeUndefined()
  expect(after.note).toBeUndefined()
  expect(JSON.stringify(await imports.results(project.id))).not.toMatch(/importId|processingSince/)
  // The address is taken now, so another note of the same name waits for the whole task: the store renames at its end.
  await context.import(scope, { ...input, content: `${longText}另一份`, requestId: 'req-00002' }, undefined, { returnWhenStored: true })
  expect(store.asked.at(-1)).toEqual({})
})

test('the early answer needs this text, whole: not someone else\'s note at the address, not a note still arriving', async () => {
  for (const [what, leaves] of [['another note', () => '别人同名的另一份内容，和这次推的完全不是一回事，只是碰巧落在了同一个地址上而已。'], ['half of it', text => text.slice(0, text.length / 2)], ['no parts yet', () => null]]) {
    const imports = createMemoryContextImportStore(), store = slowStore()
    store.arrive = (uri, text) => { store.parts.set(uri, ''); const left = leaves(text); if (left !== null) store.parts.set(`${uri}/part.md`, left) }
    const context = createProjectContext({ viking: store.viking, imports, addMarkdown: store.addMarkdown })
    const saved = await context.import({ project, config: {} }, { title: '周会纪要', content: longText.repeat(3), type: '案例', author: '王小明', requestId: 'req-00003' }, undefined, { returnWhenStored: true })
    expect(typeof store.asked[0].stored, what).toBe('function')
    expect(saved.processing, what).toBeUndefined()
  }
})

test('how the rest of the task ended: a known failure is kept, not knowing leaves the mark to run out, an old task never touches a later write', async () => {
  const imports = createMemoryContextImportStore(), store = slowStore()
  let clock = Date.parse('2026-11-18T02:00:00Z')
  const context = createProjectContext({ viking: store.viking, imports, addMarkdown: store.addMarkdown, now: () => clock })
  const scope = { project, config: {} }, early = { returnWhenStored: true }
  const input = { title: '周会纪要', content: longText, type: '案例', author: '王小明', requestId: 'req-00004' }
  // Lost touch with the task: the mark stays, and a new version is still refused.
  expect((await context.import(scope, input, undefined, early)).processing).toBe(true)
  store.tasks[0].reject(Object.assign(new Error('没等到处理结果'), { code: 'OV_IMPORT_UNCONFIRMED' }))
  await tick()
  expect((await context.import(scope, input, undefined, early)).processing).toBe(true)
  await expect(context.import(scope, { ...input, content: `${longText}改` }, undefined, early)).rejects.toMatchObject({ code: 'IMPORT_IN_PROGRESS' })
  // Half an hour on (the store's own limit) the mark has run out and the new version goes in.
  clock += 31 * 60_000
  expect((await context.import(scope, input, undefined, early)).processing).toBeUndefined()
  const second = await context.import(scope, { ...input, content: `${longText}改` }, undefined, early)
  expect(second).toMatchObject({ processing: true, replayed: false })
  // The first task reporting now is about a write that is no longer the record's.
  store.tasks[0].reject(new Error('late'))
  await imports.settle(project.id, 'req-00004', 'not-this-write', 'late')
  await tick()
  expect((await imports.results(project.id)).at(-1)).toMatchObject({ uri: second.uri })
  expect((await imports.results(project.id)).at(-1).processingError).toBeUndefined()
  expect((await context.import(scope, { ...input, content: `${longText}改` }, undefined, early)).processing).toBe(true)
  // The second task fails for certain: the mark comes off and the reason stays with the record.
  store.tasks[1].reject(Object.assign(new Error('OpenViking 导入失败：summary failed'), { code: 'OV_IMPORT_FAILED' }))
  await tick()
  const record = (await imports.results(project.id)).at(-1)
  expect(record.processingError).toContain('summary failed')
  expect(record.processingSince).toBeUndefined()
})

test('a system files what it pushes where it says inside the project; people keep the 沉淀 categories', async () => {
  const added = []
  const context = createProjectContext({ viking: async () => ({ resources: [] }), addMarkdown: async (_config, input) => { added.push(input); return { root_uri: `${input.parent}/${input.fileName}` } } })
  const system = { project, config: {}, principal: { kind: 'system', id: 'k1', name: '群聊入库' } }
  const input = { title: '11-18 群聊记录', content: '正文', type: '原料', author: '谁都行' }
  await context.import(system, input)
  await context.import(system, { ...input, directory: ' 群聊 / 青禾科技社交平台 ' })
  await context.import(system, { ...input, directory: '沉淀/经验' })
  expect(added.map(item => item.parent)).toEqual([`${root}/系统/群聊入库`, `${root}/群聊/青禾科技社交平台`, `${root}/沉淀/经验`])
  expect(added.every(item => item.tags.includes('来源人=群聊入库'))).toBe(true)
  for (const bad of ['', '/群聊', '群聊/', '../别的项目', '群聊/../..', '.隐藏', '受限', '受限/合同', 'a/b/c/d/e/f/g', '群聊/a\\b', '群聊/a:b', 'x'.repeat(81), 7]) {
    await expect(context.import(system, { ...input, directory: bad }), String(bad)).rejects.toMatchObject({ statusCode: 400 })
  }
  // A person's directory is still one of the 沉淀 categories.
  const person = { project, config: {}, principal: { kind: 'user', id: 'u1', name: '王小明' } }
  await expect(context.import(person, { ...input, type: '案例', directory: '群聊/青禾科技社交平台' })).rejects.toMatchObject({ statusCode: 400 })
  expect(added).toHaveLength(3)
})

test('of two notes of one name pushed together only one answers early, and a name the store changes in the end is kept', async () => {
  const imports = createMemoryContextImportStore(), store = slowStore()
  // Both pushes find the address free before either has written: the second one's text is not there yet when it asks.
  const context = createProjectContext({ viking: store.viking, imports, addMarkdown: store.addMarkdown })
  const scope = { project, config: {} }, early = { returnWhenStored: true }
  const twin = { title: '周会纪要', content: longText, type: '案例', author: '王小明' }
  const [a, b] = await Promise.all([context.import(scope, { ...twin, requestId: 'req-0000a' }, undefined, early), context.import(scope, { ...twin, requestId: 'req-0000b' }, undefined, early)])
  expect([a, b].filter(saved => saved.processing)).toHaveLength(1)
  expect(store.asked.filter(options => options.stored)).toHaveLength(1)
  // The store finishes the early one under another name: the record follows, and the address claim is given back.
  const which = a.processing ? 'req-0000a' : 'req-0000b'
  store.arrive(`${a.uri}_1`, longText)
  store.tasks[0].resolve({ root_uri: `${a.uri}_1` })
  await tick()
  expect((await context.import(scope, { ...twin, requestId: which }, undefined, early)).processing).toBeUndefined()
  expect((await imports.results(project.id)).map(record => record.uri)).toContain(`${a.uri}_1`)
  store.parts.clear()
  expect((await context.import(scope, { ...twin, title: '周会纪要', requestId: 'req-0000c' }, undefined, early)).processing).toBe(true)
  // A note deleted while the store was still working on it is written again, not answered as "there".
  store.parts.clear()
  expect(await context.import(scope, { ...twin, requestId: 'req-0000c' }, undefined, early)).toMatchObject({ replayed: false })
})

test('an entry kept with a web page names it, so the panel can show the page as it looks', async () => {
  const imports = createMemoryContextImportStore(), store = slowStore(), files = createMemoryContextFileStore()
  const context = createProjectContext({ viking: store.viking, imports, files, addMarkdown: store.addMarkdown })
  const scope = { project, config: {}, principal: { kind: 'user', id: 'u1', name: '王小明', role: 'member' } }
  const page = Buffer.from('<html><body><h1>项目知识</h1><p>正文一段</p></body></html>')
  const saved = await context.import(scope, { title: '知识稿', file: { name: '知识稿.html', contentBase64: page.toString('base64') }, type: '原料', author: '王小明', requestId: 'req-html-1' })
  expect((await context.noteContent(scope, saved.uri)).original).toEqual({ id: saved.file.id, name: '知识稿.html', size: page.length, preview: true, edited: false })
  // What the file is can be asked without reading it, and only from its own project.
  expect(await context.fileInfo(scope, saved.file.id)).toEqual({ name: '知识稿.html', mime: 'text/html', size: page.length, storage: 'db' })
  await expect(context.fileInfo({ ...scope, project: { ...project, id: 'another-project' } }, saved.file.id)).rejects.toMatchObject({ statusCode: 404 })
  // Another kind of original is named too, but is not one the panel can show as a page.
  const sheet = await context.import(scope, { title: '名单', file: { name: '名单.csv', contentBase64: Buffer.from('姓名,城市').toString('base64') }, type: '原料', author: '王小明', requestId: 'req-html-2' })
  expect((await context.noteContent(scope, sheet.uri)).original).toMatchObject({ id: sheet.file.id, name: '名单.csv', preview: false })
  const plain = await context.import(scope, { title: '纯文字', content: longText, type: '原料', author: '王小明', requestId: 'req-html-3' })
  expect((await context.noteContent(scope, plain.uri)).original).toBeUndefined()
})

test('a note too long to read back whole waits for the store as before', async () => {
  const store = slowStore()
  const context = createProjectContext({ viking: store.viking, imports: createMemoryContextImportStore(), addMarkdown: store.addMarkdown })
  await context.import({ project, config: {} }, { title: '逐字稿', content: '长'.repeat(260_000), type: '原料', author: '王小明', requestId: 'req-0000d' }, undefined, { returnWhenStored: true })
  expect(store.asked[0]).toEqual({})
})

test('editable imported notes keep ownership, tags, revisions and survive same-title replacement', async () => {
  const imports = createMemoryContextImportStore(), store = slowStore()
  const context = createProjectContext({ viking: store.viking, imports, addMarkdown: store.addMarkdown })
  const scope = { project, config: {}, principal: { kind: 'user', id: 'u1', name: '王小明', role: 'member' } }
  const saved = await context.import(scope, { title: '可编辑', content: '旧正文', type: '案例', kind: '复盘', author: '王小明', requestId: 'req-edit-1' })
  const before = await context.noteContent(scope, saved.uri)
  const updated = await context.updateNote(scope, saved.uri, { content: '新正文', rev: before.rev })
  // Answered as soon as it can be read; it is the person's to change again once the store is done with it.
  expect(updated).toMatchObject({ uri: saved.uri, content: '# 可编辑\n\n新正文', editable: false })
  await storeDone(store)
  expect((await context.noteContent(scope, saved.uri)).editable).toBe(true)
  expect(updated.rev).not.toBe(before.rev)
  expect((await context.myNotes(scope)).entries.map(entry => entry.uri)).toContain(saved.uri)
  await expect(context.updateNote(scope, saved.uri, { content: '覆盖', rev: before.rev })).rejects.toMatchObject({ code: 'NOTE_CHANGED' })
  // A new title moves the entry and its heading; the kind given since it was pushed goes along, and so does its owner.
  await context.setNoteKind(scope, saved.uri, '会议纪要')
  const renamed = await context.updateNote(scope, saved.uri, { title: '改名', content: updated.content + '\n\n再补一句', rev: updated.rev })
  await storeDone(store)
  // The day in an entry's address is the day it was stored: taken from the entry, not written down here.
  expect(renamed.uri).toBe(`${root}/沉淀/${saved.uri.split('/').pop().slice(0, 10)}_改名`)
  await expect(context.noteContent(scope, saved.uri)).rejects.toMatchObject({ statusCode: 404, code: 'NOTE_MOVED' })
  expect((await context.noteContent(scope, renamed.uri)).content).toBe('# 改名\n\n新正文\n\n再补一句')
  const mine = (await context.myNotes(scope)).entries.find(entry => entry.uri === renamed.uri)
  expect(mine.tags).toContain('性质=AI加工')
  expect(mine).toMatchObject({ title: '改名', nature: 'AI加工', kind: '会议纪要', author: '王小明', mine: true })
  expect((await context.myNotes(scope)).entries.map(entry => entry.uri)).not.toContain(saved.uri)
  // And again from where it is now: the record went with it.
  const again = await context.updateNote(scope, renamed.uri, { content: '没有标题的正文', rev: renamed.rev })
  expect(again).toMatchObject({ uri: renamed.uri, content: '# 改名\n\n没有标题的正文' })
  await storeDone(store)
  expect((await context.noteContent(scope, renamed.uri)).editable).toBe(true)
  expect((await context.myNotes(scope)).entries.find(entry => entry.uri === renamed.uri)).toMatchObject({ kind: '会议纪要', mine: true })
})

test('a rename that cannot be written, or cannot let go of the old entry, leaves the old entry as it was', async () => {
  const imports = createMemoryContextImportStore(), store = slowStore(), originalAdd = store.addMarkdown
  let failAdd = false, failRemove = ''
  const context = createProjectContext({ imports,
    viking: async (config, operation, payload, ...rest) => {
      if (operation === 'rm' && failRemove && payload.uri === failRemove) throw new Error('rm failed')
      return store.viking(config, operation, payload, ...rest)
    },
    addMarkdown: async (...args) => { if (failAdd) { failAdd = false; throw new Error('write failed') } return originalAdd(...args) } })
  const scope = { project, config: {}, principal: { kind: 'user', id: 'u1', name: '王小明', role: 'member' } }
  const saved = await context.import(scope, { title: '原名', content: '原正文', type: '案例', author: '王小明', requestId: 'req-edit-7' })
  const before = await context.noteContent(scope, saved.uri), next = `${root}/沉淀/${saved.uri.split('/').pop().slice(0, 10)}_新名`
  const untouched = async () => {
    expect((await context.noteContent(scope, saved.uri))).toMatchObject({ content: '# 原名\n\n原正文', rev: before.rev, editable: true })
    await expect(context.noteContent(scope, next)).rejects.toThrow()
    expect((await context.myNotes(scope)).entries.map(entry => [entry.uri, entry.mine])).toEqual([[saved.uri, true]])
  }
  failAdd = true
  await expect(context.updateNote(scope, saved.uri, { title: '新名', content: '新正文', rev: before.rev })).rejects.toThrow('write failed')
  await untouched()
  // The new text is in, the old one will not go: the new one is taken out again and the record put back.
  failRemove = saved.uri
  await expect(context.updateNote(scope, saved.uri, { title: '新名', content: '新正文', rev: before.rev })).rejects.toThrow('rm failed')
  await untouched()
  failRemove = ''
  expect((await context.updateNote(scope, saved.uri, { title: '新名', content: '新正文', rev: before.rev })).uri).toBe(next)
})

test('failed same-title replacement restores the original note', async () => {
  const imports = createMemoryContextImportStore(), store = slowStore(), originalAdd = store.addMarkdown
  let failNext = false
  const context = createProjectContext({ viking: store.viking, imports, addMarkdown: async (...args) => {
    if (failNext) { failNext = false; throw new Error('write failed') }
    return originalAdd(...args)
  } })
  const scope = { project, config: {}, principal: { kind: 'user', id: 'u1', name: '王小明', role: 'member' } }
  const saved = await context.import(scope, { title: '回滚', content: '原正文', type: '案例', author: '王小明', requestId: 'req-edit-2' })
  const before = await context.noteContent(scope, saved.uri)
  failNext = true
  await expect(context.updateNote(scope, saved.uri, { content: '新正文', rev: before.rev })).rejects.toThrow('write failed')
  expect((await context.noteContent(scope, saved.uri)).content).toBe('# 回滚\n\n原正文')
  expect((await context.noteOwners(scope)).get(saved.uri).author).toBe('王小明')
})

test('only the note owner or project owner may edit, while viewers are blocked', async () => {
  const imports = createMemoryContextImportStore(), store = slowStore()
  const context = createProjectContext({ viking: store.viking, imports, addMarkdown: store.addMarkdown })
  const owner = { project, config: {}, principal: { kind: 'user', id: 'u1', name: '王小明', role: 'member' } }
  const saved = await context.import(owner, { title: '归属', content: '正文', type: '案例', author: '王小明', requestId: 'req-edit-3' })
  const rev = (await context.noteContent(owner, saved.uri)).rev
  const other = { project, config: {}, principal: { kind: 'user', id: 'u2', name: '赵六', role: 'member' } }
  await expect(context.updateNote(other, saved.uri, { content: '越权', rev })).rejects.toMatchObject({ statusCode: 403 })
  const manager = { project, config: {}, principal: { kind: 'user', id: 'u2', name: '赵六', role: 'owner' } }
  expect((await context.updateNote(manager, saved.uri, { content: '负责人改', rev })).content).toBe('# 归属\n\n负责人改')
  await storeDone(store)
  // Changed by whoever owns the space, it is still its author's.
  expect((await context.myNotes(owner)).entries.find(entry => entry.uri === saved.uri)).toMatchObject({ mine: true, author: '王小明' })
  const viewer = { project, config: {}, principal: { kind: 'user', id: 'u1', name: '王小明', role: 'viewer', ...zh } }
  const blocked = await context.noteContent(viewer, saved.uri)
  expect(blocked).toMatchObject({ editable: false, editBlocked: '你是只读成员' })
  await expect(context.updateNote(viewer, saved.uri, { content: '只读改', rev: blocked.rev })).rejects.toMatchObject({ statusCode: 403 })
})

test('notes still being processed are visible but locked for editing', async () => {
  const imports = createMemoryContextImportStore(), store = slowStore()
  const context = createProjectContext({ viking: store.viking, imports, addMarkdown: store.addMarkdown })
  const scope = { project, config: {}, principal: { kind: 'user', id: 'u1', name: '王小明', role: 'member', ...zh } }
  const saved = await context.import(scope, { title: '处理中', content: longText, type: '案例', author: '王小明', requestId: 'req-edit-4' }, undefined, { returnWhenStored: true })
  const note = await context.noteContent(scope, saved.uri)
  expect(note).toMatchObject({ editable: false, editBlocked: '这条刚存进来，搭子还在处理，稍后再改' })
  await expect(context.updateNote(scope, saved.uri, { content: '改不了', rev: note.rev })).rejects.toMatchObject({ statusCode: 409, code: 'NOTE_LOCKED' })
})

test('a promoted note is locked with a visible sharing reason', async () => {
  const imports = createMemoryContextImportStore(), store = slowStore()
  const context = createProjectContext({ viking: store.viking, imports, addMarkdown: store.addMarkdown, promotions: { list: async () => [] } })
  const scope = { project, config: {}, principal: { kind: 'user', id: 'u1', name: '王小明', role: 'member', ...zh } }
  const saved = await context.import(scope, { title: '已分享', content: '正文', type: '案例', author: '王小明', requestId: 'req-edit-5' })
  const promoted = createProjectContext({ viking: store.viking, imports, addMarkdown: store.addMarkdown, promotions: { list: async () => [{ projectId: project.id, uri: saved.uri, status: 'approved', target: 'department' }] } })
  const note = await promoted.noteContent(scope, saved.uri)
  expect(note).toMatchObject({ editable: false, editBlocked: '这条已经分享到部门或公司，先撤回分享再改' })
  await expect(promoted.updateNote(scope, saved.uri, { content: '改不了', rev: note.rev })).rejects.toMatchObject({ statusCode: 409, code: 'NOTE_LOCKED' })
})

// The text turned out of an original is the person's to correct too. The original stays as it was pushed;
// once the text has been changed, it is the version from before.
test('the text turned out of an original is corrected by whoever pushed it or the space owner, and its original is then the version from before', async () => {
  const imports = createMemoryContextImportStore(), store = slowStore(), files = createMemoryContextFileStore()
  const context = createProjectContext({ viking: store.viking, imports, files, addMarkdown: store.addMarkdown })
  const as = (id, name, role) => ({ project, config: {}, principal: { kind: 'user', id, name, role, ...zh } })
  const uploader = as('u1', '王小明', 'member'), lead = as('u2', '负责人', 'owner'), colleague = as('u3', '张三', 'member'), reader = as('u4', '李四', 'viewer')
  const saved = await context.import(uploader, { title: '原件解析', content: '解析说明', file: { name: '原件.txt', contentBase64: 'YQ==' }, type: '案例', author: '王小明', requestId: 'req-edit-6' })
  const before = await context.noteContent(uploader, saved.uri)
  expect(before).toMatchObject({ editable: true, editBlocked: '', original: { id: saved.file.id, name: '原件.txt', edited: false } })
  // Not someone else's to change, nor a reader's.
  expect(await context.noteContent(colleague, saved.uri)).toMatchObject({ editable: false, editBlocked: '只能修改自己存的条目，或由空间负责人修改' })
  await expect(context.updateNote(colleague, saved.uri, { content: '改不了', rev: before.rev })).rejects.toMatchObject({ statusCode: 403 })
  expect(await context.noteContent(reader, saved.uri)).toMatchObject({ editable: false, editBlocked: '只能修改自己存的条目，或由空间负责人修改' })
  expect(await refusal(context.updateNote(reader, saved.uri, { content: '改不了', rev: before.rev }))).toMatchObject({ statusCode: 403, code: 'PROJECT_READ_ONLY', message: '你是只读成员' })
  // Whoever pushed it, made a reader of the space since, may not either.
  const demoted = as('u1', '王小明', 'viewer')
  expect(await context.noteContent(demoted, saved.uri)).toMatchObject({ editable: false, editBlocked: '你是只读成员' })
  expect(await refusal(context.updateNote(demoted, saved.uri, { content: '改不了', rev: before.rev }))).toMatchObject({ statusCode: 403, code: 'PROJECT_READ_ONLY', message: '你是只读成员' })
  // Whoever pushed it corrects the text: the answer already says the original is the version from before.
  const corrected = await context.updateNote(uploader, saved.uri, { content: '# 原件解析\n\n改过的说明', rev: before.rev })
  expect(corrected).toMatchObject({ uri: saved.uri, content: '# 原件解析\n\n改过的说明', original: { id: saved.file.id, name: '原件.txt', edited: true } })
  await storeDone(store)
  // The original is still there as it was pushed, still named by the entry, and still the uploader's entry.
  expect((await context.file(uploader, saved.file.id)).buffer.toString()).toBe('a')
  expect((await context.myNotes(uploader)).entries.find(entry => entry.uri === saved.uri)).toMatchObject({ mine: true, fileId: saved.file.id })
  // The space owner may correct it too.
  const again = await context.noteContent(lead, saved.uri)
  expect(again).toMatchObject({ editable: true, original: { edited: true } })
  expect(await context.updateNote(lead, saved.uri, { content: '# 原件解析\n\n负责人再改一次', rev: again.rev })).toMatchObject({ content: '# 原件解析\n\n负责人再改一次', original: { edited: true } })
  await storeDone(store)
  // Still not the colleague's, after all that.
  expect(await context.noteContent(colleague, saved.uri)).toMatchObject({ editable: false, original: { edited: true } })
})

test('the text of an original saved as it was, or only given a new title, leaves the original as it was', async () => {
  const imports = createMemoryContextImportStore(), store = slowStore(), files = createMemoryContextFileStore()
  const context = createProjectContext({ viking: store.viking, imports, files, addMarkdown: store.addMarkdown })
  const scope = { project, config: {}, principal: { kind: 'user', id: 'u1', name: '王小明', role: 'member' } }
  const saved = await context.import(scope, { title: '原件解析', content: '解析说明\n\n第二段', file: { name: '原件.txt', contentBase64: 'YQ==' }, type: '案例', author: '王小明', requestId: 'req-edit-8' })
  const before = await context.noteContent(scope, saved.uri)
  // Saved as it was, the blank lines laid out anew: nothing in it has changed.
  const same = await context.updateNote(scope, saved.uri, { content: `${before.content.replace('\n\n第二段', '\n\n\n第二段')}\n`, rev: before.rev })
  expect(same).toMatchObject({ uri: saved.uri, original: { id: saved.file.id, edited: false } })
  await storeDone(store)
  // Only a new title: the heading follows it, the text is the same.
  const renamed = await context.updateNote(scope, saved.uri, { title: '原件解析新标题', content: same.content, rev: same.rev })
  expect(renamed).toMatchObject({ content: same.content.replace('# 原件解析\n', '# 原件解析新标题\n'), original: { id: saved.file.id, edited: false } })
  await storeDone(store)
  // A change to the text itself makes the original the version from before,
  const changed = await context.updateNote(scope, renamed.uri, { content: renamed.content.replace('第二段', '改过的第二段'), rev: renamed.rev })
  expect(changed).toMatchObject({ uri: renamed.uri, original: { edited: true } })
  await storeDone(store)
  // and it stays that, whatever is saved after.
  const resaved = await context.updateNote(scope, changed.uri, { title: '原件解析', content: changed.content, rev: changed.rev })
  expect(resaved).toMatchObject({ content: changed.content.replace('# 原件解析新标题\n', '# 原件解析\n'), original: { edited: true } })
  await storeDone(store)
  expect((await context.noteContent(scope, resaved.uri)).original).toMatchObject({ id: saved.file.id, edited: true })
})

test('the other locks stay on an entry with an original: shared, still being worked on', async () => {
  const imports = createMemoryContextImportStore(), store = slowStore(), files = createMemoryContextFileStore()
  const scope = { project, config: {}, principal: { kind: 'user', id: 'u1', name: '王小明', role: 'member', ...zh } }
  const context = createProjectContext({ viking: store.viking, imports, files, addMarkdown: store.addMarkdown })
  const saved = await context.import(scope, { title: '已分享原件', content: '解析说明', file: { name: '原件.txt', contentBase64: 'YQ==' }, type: '案例', author: '王小明', requestId: 'req-edit-7' })
  const promoted = createProjectContext({ viking: store.viking, imports, files, addMarkdown: store.addMarkdown, promotions: { list: async () => [{ projectId: project.id, uri: saved.uri, status: 'approved', target: 'department' }] } })
  const note = await promoted.noteContent(scope, saved.uri)
  expect(note).toMatchObject({ editable: false, editBlocked: '这条已经分享到部门或公司，先撤回分享再改', original: { edited: false } })
  await expect(promoted.updateNote(scope, saved.uri, { content: '改不了', rev: note.rev })).rejects.toMatchObject({ statusCode: 409, code: 'NOTE_LOCKED' })
})

test('a save answers once the new text can be read, holds the next change while the store works, then lets it through', async () => {
  const imports = createMemoryContextImportStore(), store = slowStore()
  let early = false, finish
  const context = createProjectContext({ viking: store.viking, imports, addMarkdown: async (config, input, options) => {
    const written = await store.addMarkdown(config, input)
    if (!early) return written
    // What the store is asked: is the text that was sent the text that can be read.
    expect(await options.stored(written)).toBe(true)
    return { ...written, processing: true, settled: new Promise(resolve => { finish = resolve }) }
  } })
  const scope = { project, config: {}, principal: { kind: 'user', id: 'u1', name: '王小明', role: 'member', ...zh } }
  const saved = await context.import(scope, { title: '先答后算', content: '旧正文', type: '案例', author: '王小明', requestId: 'req-edit-9' })
  const before = await context.noteContent(scope, saved.uri)
  early = true
  const updated = await context.updateNote(scope, saved.uri, { content: '新正文', rev: before.rev })
  expect(updated).toMatchObject({ uri: saved.uri, content: '# 先答后算\n\n新正文', editable: false })
  expect(updated.editBlocked).toContain('还在处理')
  await expect(context.updateNote(scope, saved.uri, { content: '再改', rev: updated.rev })).rejects.toMatchObject({ statusCode: 409, code: 'NOTE_LOCKED' })
  // Nor is it deleted from under the store's work: the person is told to wait, and how long.
  expect(await refusal(context.removeOwnNote(scope, saved.uri))).toMatchObject({ statusCode: 409, code: 'NOTE_LOCKED', message: '这条刚存进来，搭子还在处理，过一两分钟再删' })
  // The store is done: the entry is this person's to change again, and still theirs.
  finish({})
  await new Promise(resolve => setTimeout(resolve, 0))
  const after = await context.noteContent(scope, saved.uri)
  expect(after).toMatchObject({ editable: true, rev: updated.rev })
  early = false
  expect(await context.updateNote(scope, saved.uri, { content: '再改', rev: after.rev })).toMatchObject({ content: '# 先答后算\n\n再改', editable: true })
  expect((await context.myNotes(scope)).entries.find(entry => entry.uri === saved.uri)).toMatchObject({ mine: true })
  expect(await context.removeOwnNote(scope, saved.uri)).toEqual({ uri: saved.uri, deleted: true })
})

function trackedImport(task, { now } = {}) {
  const imports = createMemoryContextImportStore(), store = slowStore({ taskId: 'entry-1', task })
  const context = createProjectContext({ imports, viking: store.viking, addMarkdown: store.addMarkdown, ...(now ? { now } : {}) })
  const scope = { project, config: {}, principal: { kind: 'user', id: 'u1', role: 'member', name: '甲' } }
  const input = { title: '任务核对', content: longText, type: '案例', author: '甲', requestId: 'req-task-01' }
  const push = (content, early = false) => context.import(scope, { ...input, content }, undefined, { returnWhenStored: early })
  const record = async () => (await imports.results(project.id)).find(row => row.requestId === input.requestId)
  return { push, record, scope, context, store, imports }
}

test.each(['completed', 'failed', 'cancelled'])('a disconnected import releases its mark when the task is %s', async status => {
  const { push, record, store } = trackedImport((id, options) => {
    expect(id).toBe('entry-1')
    expect(options).toEqual({ timeoutMs: 10_000 })
    return { status, ...(status === 'failed' ? { error: 'index failed' } : {}) }
  })
  const first = await push(longText, true)
  expect(JSON.stringify(first)).not.toContain('processingTasks')
  expect((await record()).processingTasks).toEqual([{ id: 'entry-1', entry: true }])
  store.tasks[0].reject(Object.assign(new Error('lost'), { code: 'OV_IMPORT_UNCONFIRMED' }))
  await tick()
  // The same content pushed again is answered as it always was, mark and all; nobody is asked.
  expect(await push(longText)).toMatchObject({ replayed: true, processing: true })
  // A new version asks the store, takes the mark off and is told to push once more.
  expect(await refusal(push('新版'))).toMatchObject({ statusCode: 409, code: 'IMPORT_IN_PROGRESS', message: expect.stringContaining('再推一次') })
  const replay = await push(longText)
  expect(replay.replayed).toBe(true)
  expect(replay.processing).toBeUndefined()
  expect(JSON.stringify(replay)).not.toContain('processingTasks')
  expect(JSON.stringify(await record())).not.toMatch(/importId|processingSince|processingTasks/)
  expect((await record()).processingError).toBe(status === 'failed' ? 'index failed' : status === 'cancelled' ? status : undefined)
  expect(await push('新版')).toMatchObject({ replaced: first.uri })
})

test.each(['running', 'unreachable', 'unknown to the store'])('a task that is %s keeps its import record intact', async status => {
  const { push, record } = trackedImport(() => {
    if (status === 'unreachable') throw Object.assign(new Error('offline'), { code: 'OV_CONNECTION' })
    // Not found is not proof that it ended: the store keeps ended tasks far longer than a mark lasts.
    if (status === 'unknown to the store') throw new Error('RESOURCE_NOT_FOUND')
    return { status }
  })
  await push(longText, true)
  const before = await record()
  const replay = await push(longText)
  expect(replay.processing).toBe(true)
  expect(JSON.stringify(replay)).not.toContain('processingTasks')
  expect(await refusal(push('新版'))).toMatchObject({ code: 'IMPORT_IN_PROGRESS', message: expect.stringContaining('上一版刚存进来') })
  expect(await record()).toEqual(before)
})

test('replacement uses the final address reported by the entry task', async () => {
  let uri
  const { push, record, store } = trackedImport(() => ({ status: 'completed', result: { root_uri: uri } }))
  const first = await push(longText, true)
  uri = first.uri + '_1'
  store.arrive(uri, longText)
  // The push that found the task ended only takes the mark off; it is told to push once more.
  expect(await refusal(push('新版'))).toMatchObject({ statusCode: 409, code: 'IMPORT_IN_PROGRESS', message: expect.stringContaining('再推一次') })
  expect(store.parts.has(uri)).toBe(true)
  expect(await push('新版')).toMatchObject({ replaced: uri })
  expect(store.parts.has(uri)).toBe(false)
})

test.each(['edit', 'delete'])('%s checks the task before changing a recently stored note', async action => {
  let status = 'running'
  const { context, push, scope } = trackedImport(() => ({ status }))
  const first = await push(longText, true)
  const { rev } = await context.noteContent(scope, first.uri)
  const change = () => action === 'edit' ? context.updateNote(scope, first.uri, { content: '修改正文', rev }) : context.removeOwnNote(scope, first.uri)
  await expect(change()).rejects.toMatchObject({ code: 'NOTE_LOCKED' })
  status = 'completed'
  // The call that found the task ended only takes the mark off and asks for a reload; the next one goes through.
  await expect(change()).rejects.toMatchObject({ code: 'NOTE_CHANGED' })
  await expect(change()).resolves.toMatchObject(action === 'edit' ? { content: expect.stringContaining('修改正文') } : { deleted: true })
})

test('delete leaves the old address alone when reconciliation moves the entry', async () => {
  let uri
  const { push, context, scope, store, record } = trackedImport(() => ({ status: 'completed', result: { root_uri: uri } }))
  const saved = await push(longText, true)
  uri = saved.uri + '_1'
  await expect(context.removeOwnNote(scope, saved.uri)).rejects.toMatchObject({ code: 'NOTE_CHANGED' })
  expect((await record()).uri).toBe(uri)
  expect(store.parts.has(saved.uri)).toBe(true)
})

test('edit asks for a reload too when asking the store moved the entry', async () => {
  let uri
  const { push, context, scope, store, record } = trackedImport(() => ({ status: 'completed', result: { root_uri: uri } }))
  const saved = await push(longText, true)
  const { rev } = await context.noteContent(scope, saved.uri)
  uri = saved.uri + '_1'
  await expect(context.updateNote(scope, saved.uri, { content: '修改正文', rev })).rejects.toMatchObject({ code: 'NOTE_CHANGED' })
  expect((await record()).uri).toBe(uri)
  expect(store.parts.get(`${saved.uri}/part.md`)).toContain(longText)
})

test('a delete goes by what the store said even when asking it ran past the time the mark lasts', async () => {
  let clock = Date.parse('2026-11-23T06:00:00Z'), uri
  // The answer comes back after the half hour is over: the record has moved all the same, and the old address is left alone.
  const { push, context, scope, store, record } = trackedImport(() => { clock += 2 * 60_000; return { status: 'completed', result: { root_uri: uri } } }, { now: () => clock })
  const saved = await push(longText, true)
  uri = saved.uri + '_1'
  clock += 29 * 60_000
  await expect(context.removeOwnNote(scope, saved.uri)).rejects.toMatchObject({ code: 'NOTE_CHANGED' })
  expect((await record()).uri).toBe(uri)
  expect(store.parts.has(saved.uri)).toBe(true)
})

test('a mark that ran out with nobody asking the store does not stand in the way of a delete', async () => {
  let clock = Date.parse('2026-11-23T06:00:00Z'), asked = 0
  const { push, context, scope, store } = trackedImport(() => { asked += 1; return { status: 'running' } }, { now: () => clock })
  const saved = await push(longText, true)
  await expect(context.removeOwnNote(scope, saved.uri)).rejects.toMatchObject({ code: 'NOTE_LOCKED' })
  expect(asked).toBe(1)
  clock += 31 * 60_000
  await expect(context.removeOwnNote(scope, saved.uri)).resolves.toMatchObject({ deleted: true })
  expect(asked).toBe(1)
  expect(store.parts.has(saved.uri)).toBe(false)
})

test.each(['still being worked on', 'done with'])('a delete touches nothing when another write of the record, %s, went in at that address while the store was being asked', async state => {
  let later
  const { push, context, scope, store, imports, record } = trackedImport(async () => { await later(); return { status: 'completed' } })
  const saved = await push(longText, true)
  later = async () => {
    const first = await record()
    await imports.settle(project.id, first.requestId, first.importId)
    const { requestId: _requestId, ...settled } = await record()
    await imports.complete(project.id, first.requestId, { ...settled, excerpt: '后一次写入', ...(state === 'done with' ? {} : { importId: 'ffffffffffffffff', processingSince: new Date().toISOString() }) })
  }
  await expect(context.removeOwnNote(scope, saved.uri)).rejects.toMatchObject({ code: 'NOTE_CHANGED' })
  expect(store.parts.has(saved.uri)).toBe(true)
  expect((await record()).excerpt).toBe('后一次写入')
})

test('a new version that finds the last one done with only takes the mark off; whatever came in meanwhile is not touched', async () => {
  let later
  // While the store is asked about the first write another new version is pushed and written at the same address.
  const { push, store, imports, record } = trackedImport(async () => { await later?.(); return { status: 'completed' } })
  const first = await push(longText, true)
  later = async () => {
    later = null
    const { requestId, importId } = await record()
    await imports.settle(project.id, requestId, importId)
    await push('别人推的新版')
  }
  await expect(push('我推的新版')).rejects.toMatchObject({ statusCode: 409, code: 'IMPORT_IN_PROGRESS' })
  expect(store.parts.get(`${first.uri}/part.md`)).toContain('别人推的新版')
  // Pushed once more it replaces what is there now, as any new version does.
  expect(await push('我推的新版')).toMatchObject({ replaced: first.uri, replayed: false })
  expect(store.parts.get(`${first.uri}/part.md`)).toContain('我推的新版')
})

test('what the store said when asked is what counts: a mark that runs out while it is being asked still holds the new version off', async () => {
  let clock = Date.parse('2026-11-23T06:00:00Z')
  // Asked a second before the half hour is over, answered two minutes later: still running.
  const { push, store } = trackedImport(() => { clock += 2 * 60_000; return { status: 'running' } }, { now: () => clock })
  const first = await push(longText, true)
  clock += 30 * 60_000 - 1000
  expect(await refusal(push('新版'))).toMatchObject({ statusCode: 409, code: 'IMPORT_IN_PROGRESS', message: expect.stringContaining('上一版刚存进来') })
  expect(store.parts.get(`${first.uri}/part.md`)).toContain(longText)
})

// docs/i18n.md: what is said to a person, and what is written into an entry for them, follows their language; codes,
// tags, folders and the `origin` of a result stay what programs compare.
test('someone who reads English is answered and filed for in English, with the same codes', async ctx => {
  const imports = createMemoryContextImportStore(), store = slowStore(), files = createMemoryContextFileStore()
  const context = createProjectContext({ viking: store.viking, imports, files, addMarkdown: store.addMarkdown })
  const reader = { project, config: {}, principal: { kind: 'user', id: 'u1', name: 'Dana', role: 'member', locale: 'en' } }
  // The line about the original is written in the storing person's language; the folder and the tags are not.
  const saved = await context.import(reader, { title: 'Weekly sync', content: 'Notes', file: { name: 'sync.txt', contentBase64: 'YQ==' }, type: '案例', author: 'Dana', requestId: 'req-en-0001' })
  const body = [...store.parts.entries()].find(([uri]) => uri.startsWith(saved.uri) && uri.endsWith('part.md'))[1]
  expect(body).toBe(`# Weekly sync\n\n> Original file: sync.txt (1 KB, file ID \`${saved.file.id}\`; get it back with \`dazi.py download ${saved.file.id}\`)\n\nNotes`)
  expect(saved.uri.startsWith(`${root}/沉淀/`)).toBe(true)
  expect(saved.tags).toEqual(expect.arrayContaining(['来源人=Dana', '状态=有效']))
  // An answer given before the store is done says so in English.
  expect((await context.import(reader, { title: 'Early', content: longText, type: '案例', author: 'Dana', requestId: 'req-en-0002' }, undefined, { returnWhenStored: true })).note).toBe(t('en', 'context.note.processing'))
  // Why an entry cannot be edited, and a refusal: English words, the code it always had.
  const viewer = { ...reader, principal: { ...reader.principal, role: 'viewer' } }
  expect((await context.noteContent(viewer, saved.uri)).editBlocked).toBe("You're a read-only member.")
  expect(await refusal(context.updateNote(viewer, saved.uri, { content: 'x', rev: 'x' }), 'en')).toMatchObject({ statusCode: 403, code: 'PROJECT_READ_ONLY', message: "You're a read-only member." })
  const missing = await context.read(reader, {}).catch(e => e)
  expect(missing).toMatchObject({ statusCode: 400, code: 'REQUEST_INVALID' })
  // A route says a refusal in the request's language: English for an English browser, Chinese for a Chinese one.
  expect(errorBody({ headers: { 'accept-language': 'en' } }, missing)).toEqual({ error: 'Please give the uri to read.', code: 'REQUEST_INVALID' })
  expect(errorBody({ headers: { 'accept-language': 'zh-CN' } }, missing)).toEqual({ error: '请提供要读取的 uri', code: 'REQUEST_INVALID' })
  // Through the Skill's routes: the code and the fields an answer always carried.
  const access = { authenticate: async () => reader, resolve: async () => reader, assertCurrent: async () => {} }
  const app = express()
  registerProjectSkillRoutes(app, { access, context })
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  ctx.onTestFinished(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }))
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/kb-projects/${project.id}/skill-api/context/search`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query: 'x', limit: 99 }) })
  expect(response.status).toBe(400)
  expect(await response.json()).toMatchObject({ code: 'REQUEST_INVALID', error: 'limit must be a whole number from 1 to 50.' })
})

test('topic names respect project overrides, category rules, reserved folders and both segment limits', async () => {
  const store = slowStore()
  const context = createProjectContext({ viking: store.viking, addMarkdown: store.addMarkdown })
  const input = { type: '原料', title: '探针', content: '正文', author: '李小明' }
  const enabled = { project: { ...project, allowTopicDirs: true } }
  const disabled = { project: { ...project, name: 'Company', allowTopicDirs: false } }
  const error = { code: 'REQUEST_INVALID', message: 'directory must be a category folder under 沉淀, such as 卡点/投放.' }
  for (const directory of ['原文件', '专题/原文件', '.隐藏', '/专题', '专题/', '专题//子', '专题/多/层', '经验/专题', '产物/专题', '偏好/专题', '专题/！', '专题/ ', '2026-12-08_标题', '专题/2026-12-08_条目', '专题/' + '长'.repeat(21), '岗位 导览', '专题/1 按岗位看']) {
    await expect(context.import(enabled, { ...input, directory })).rejects.toMatchObject(error)
  }
  await expect(context.import(disabled, { ...input, directory: '专题' })).rejects.toMatchObject(error)
  expect((await context.taxonomy(disabled)).directories).toMatchObject({ topicDirsEnabled: false, topicDirs: [] })
  for (const directory of ['一'.repeat(20), 'B站-3C_资料/1·按岗位看', '卡点/投放']) {
    expect((await context.import(enabled, { ...input, directory })).parent).toBe(root + '/沉淀/' + directory)
  }
  expect((await context.import(disabled, { ...input, directory: '卡点/投放' })).parent).toBe(projectContextRoot(disabled.project) + '/沉淀/卡点/投放')
})

describe('empty topic folders', () => {
  const base = root + '/沉淀', leaf = '2026-12-08_手册'
  const scope = { project: { ...project, allowTopicDirs: true }, principal: { kind: 'user', role: 'owner' },
    config: { openvikingUrl: 'https://ov.invalid', userApiKey: 'unit-test' } }

  // Exercise the HTTP adapter, including its hidden-file filter and recursive rm.
  function setup(paths, beforeMutation = () => {}) {
    const nodes = new Map([[base, true]])
    for (const path of paths) {
      let parent = base
      for (const name of path.split('/')) {
        parent += '/' + name
        nodes.set(parent, !name.endsWith('.md'))
      }
    }
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
      const query = url.searchParams, uri = query.get('uri')
      const missing = () => Response.json({}, { status: 404 })
      const ok = result => Response.json({ status: 'ok', result })
      if (url.pathname.endsWith('/stat')) return nodes.has(uri) ? ok({ isDir: nodes.get(uri) }) : missing()
      if (url.pathname.endsWith('/mkdir')) { nodes.set(JSON.parse(options.body).uri, true); return ok({}) }
      if (url.pathname.endsWith('/read')) return ok('')
      if (url.pathname.endsWith('/ls')) {
        if (!nodes.has(uri)) return missing()
        const hidden = query.get('show_all_hidden') === 'true'
        const rows = [...nodes].filter(([path]) => path.slice(0, path.lastIndexOf('/')) === uri &&
          (hidden || !path.split('/').pop().startsWith('.')))
        return ok(rows.slice(0, Number(query.get('node_limit'))).map(([uri, isDir]) => ({ uri, isDir })))
      }
      const move = url.pathname.endsWith('/mv')
      const { from_uri: from, to_uri: to } = move ? JSON.parse(options.body) : { from_uri: uri }
      if (!move && options.method !== 'DELETE') throw Error('unexpected ' + url.pathname)
      if (!nodes.has(from)) return missing()
      if (beforeMutation({ from, to, nodes }) === false) return Response.json({}, { status: 409 })
      if (to && nodes.has(to)) return Response.json({}, { status: 409 })
      for (const [path, isDir] of [...nodes]) if (path === from || path.startsWith(from + '/')) {
        nodes.delete(path)
        if (to) nodes.set(to + path.slice(from.length), isDir)
      }
      return ok({})
    })
    onTestFinished(() => fetch.mockRestore())
    const api = createProjectContext({ viking: callOpenViking })
    return { nodes, remove: path => api.removeOwnNote(scope, base + '/' + path),
      move: (path, directory) => api.move(scope, { uri: base + '/' + path, directory }),
      topics: async () => (await api.taxonomy(scope)).directories.topicDirs,
      listed: async () => (await api.browse(scope, { uri: base })).entries.map(row => row.uri) }
  }

  test('deleting the last note removes both topic levels and hides a pre-existing empty topic', async () => {
    const path = '媒体/岗位/' + leaf
    const { nodes, topics, listed, remove } = setup([path, '历史空专题/.abstract.md'])
    expect(await topics()).toEqual(['媒体'])
    expect(await listed()).toEqual([base + '/媒体'])
    expect(await remove(path)).toEqual({ deleted: true, uri: base + '/' + path })
    expect([...nodes.keys()]).toEqual([base, base + '/历史空专题', base + '/历史空专题/.abstract.md'])
    expect(await topics()).toEqual([])
    expect(await listed()).toEqual([])
  })

  test.each(['2026-12-08_另一条', '原文件', '未知.md', '.隐藏.md'])('a remaining child %s keeps its topic', async child => {
    const { nodes, topics, remove } = setup(['媒体/' + leaf, '媒体/' + child])
    await remove('媒体/' + leaf)
    expect(nodes.has(base + '/媒体/' + child)).toBe(true)
    expect(await topics()).toEqual(['媒体'])
  })

  test('moving the last note prunes the source subtopic, then its parent when empty', async () => {
    const path = '媒体/岗位/' + leaf
    const { nodes, topics, move } = setup([path])
    expect((await move(path, '媒体/资料')).uri).toBe(base + '/媒体/资料/' + leaf)
    expect(nodes.has(base + '/媒体/岗位')).toBe(false)
    expect(await topics()).toEqual(['媒体'])
    expect((await move('媒体/资料/' + leaf, '')).uri).toBe(base + '/' + leaf)
    expect([...nodes.keys()]).toEqual([base, base + '/' + leaf])
    expect(await topics()).toEqual([])
  })

  test.each(['', '经验', '卡点/投放', '决策', '产物', '进展', '偏好', '边界'])('preserves the empty fixed directory "%s"', async directory => {
    const path = [directory, leaf].filter(Boolean).join('/')
    const { nodes, remove } = setup([path])
    const folders = [...nodes.keys()].slice(0, -1)
    await remove(path)
    expect([...nodes.keys()]).toEqual(folders)
  })

  test('a child arriving during cleanup is preserved at its original address', async () => {
    const topic = base + '/媒体'
    const { nodes, topics, remove } = setup(['媒体/' + leaf], ({ from, nodes }) => {
      if (from === topic) nodes.set(topic + '/新资料.md', false)
    })
    await remove('媒体/' + leaf)
    expect([...nodes.keys()]).toEqual([base, topic, topic + '/新资料.md'])
    expect(await topics()).toEqual(['媒体'])
  })

  test.each(['delete', 'move'])('a failed cleanup only logs after a successful %s', async action => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    onTestFinished(() => warn.mockRestore())
    const path = '媒体/' + leaf
    const { nodes, topics, remove, move } = setup([path], ({ from, to }) => to || !from.includes('/.topic-cleanup-'))
    if (action === 'move') expect((await move(path, '')).uri).toBe(base + '/' + leaf)
    else expect((await remove(path)).deleted).toBe(true)
    expect(warn).toHaveBeenCalledOnce()
    expect(nodes.has(base + '/媒体')).toBe(true)
    expect(await topics()).toEqual([])
  })
})

test('moving a dated note retains ownership and references, refuses collisions and rolls back failed reference writes', async () => {
  const store = slowStore(), imports = createMemoryContextImportStore(), rewrites = [], reads = []
  const track = vi.fn(), distill = vi.fn()
  const factConflicts = createFactConflictService({ imports, viking: store.viking, llm: { distill }, track, mode: 'on', context: () => context })
  let failReferences = false, busy = false, loseResponse = false
  const context = createProjectContext({
    imports, addMarkdown: store.addMarkdown,
    storageReferences: { rewrite: async replacement => {
      // Storage has already moved. A simultaneous retry of the original push must
      // wait rather than recreating its old address.
      if (replacement.from === uri) await expect(context.import(scope, input)).rejects.toMatchObject({ code: 'IMPORT_IN_PROGRESS' })
      if (failReferences) throw Error('database unavailable')
      rewrites.push(replacement)
    } },
    factConflicts,
    viking: async (config, action, input) => {
      if (action === 'read') reads.push(input.uri)
      if (action === 'stat') {
        if (!store.parts.has(input.uri)) throw Error('RESOURCE_NOT_FOUND')
        return { isDir: true }
      }
      if (action === 'mv') {
        if (busy) throw Object.assign(Error('RESOURCE_PROCESSING'), { code: 'OV_PROCESSING' })
        for (const [uri, value] of [...store.parts]) if (uri === input.fromUri || uri.startsWith(input.fromUri + '/')) {
          store.parts.delete(uri)
          store.parts.set(input.toUri + uri.slice(input.fromUri.length), value)
        }
        if (loseResponse) throw Object.assign(Error('lost response'), { retryable: true, code: 'OV_CONNECTION' })
        return
      }
      return store.viking(config, action, input)
    },
  })
  const scope = { project: { ...project, allowTopicDirs: true }, config: {}, principal: { kind: 'user', id: 'u', name: '李小明', role: 'member' } }
  const input = { title: '旧标题', content: '正文', type: '原料', author: '李小明', requestId: 'topic-move-01' }
  const { uri } = await context.import(scope, input)
  const ticket = await factConflicts.store.create({ projectId: project.id, object: '口径', newUri: uri, newTitle: input.title,
    newAuthorId: scope.principal.id, newAuthorName: input.author, existingUri: root + '/沉淀/2026-11-10_对照', existingTitle: '对照' })
  const directory = '业务专题/组一', target = root + '/沉淀/' + directory + '/' + uri.split('/').pop().slice(0, 11) + '新标题'
  const organizer = { ...scope, principal: { kind: 'user', id: 'organizer', name: '整理人', role: 'owner' } }
  const move = () => context.move(organizer, { uri, directory, title: '新标题' })
  for (const source of [root + '/系统/2026-12-08_测试', root + '/沉淀/原文件/2026-12-08_原件', uri.replace(root, root + '其他')]) {
    await expect(context.move(scope, { uri: source, directory })).rejects.toMatchObject({ statusCode: 403 })
  }
  for (const title of ['', '越/界', '过'.repeat(121)]) await expect(context.move(scope, { uri, directory, title })).rejects.toMatchObject({ statusCode: 400 })
  await expect(context.move(scope, { uri, directory: '../../etc' })).rejects.toMatchObject({ statusCode: 400 })
  await expect(context.move({ ...scope, project: { ...project, allowTopicDirs: false } }, { uri, directory })).rejects.toMatchObject({ code: 'REQUEST_INVALID' })
  store.arrive(target, '独立条目')
  await expect(move()).rejects.toMatchObject({ statusCode: 409 })
  expect((await context.read(scope, { uri: target })).content).toBe('独立条目')
  await store.viking({}, 'rm', { uri: target })
  busy = true
  await expect(move()).rejects.toMatchObject({ statusCode: 409, code: 'OV_PROCESSING' })
  busy = false
  const [record] = await imports.results(project.id)
  await imports.complete(project.id, record.requestId, { ...record, processingSince: new Date().toISOString() })
  await expect(move()).rejects.toMatchObject({ statusCode: 409, code: 'OV_PROCESSING' })
  await imports.complete(project.id, record.requestId, record)
  failReferences = true
  await expect(move()).rejects.toThrow('database unavailable')
  expect(store.parts.has(uri)).toBe(true)
  expect(store.parts.has(target)).toBe(false)
  expect((await imports.results(project.id))[0].uri).toBe(uri)
  failReferences = false
  vi.spyOn(factConflicts.store, 'moved').mockRejectedValueOnce(Error('conflict store unavailable'))
  await expect(move()).rejects.toThrow('conflict store unavailable')
  expect(store.parts.has(uri)).toBe(true)
  expect(store.parts.has(target)).toBe(false)
  expect((await imports.results(project.id))[0].uri).toBe(uri)
  expect(rewrites.splice(0)).toEqual([{ projectId: project.id, from: uri, to: target }, { projectId: project.id, from: target, to: uri }])
  loseResponse = true
  reads.length = 0
  expect(await move()).toEqual({ from: uri, uri: target })
  expect(rewrites).toEqual([{ projectId: project.id, from: uri, to: target }])
  expect(await factConflicts.store.listOpen(project.id)).toMatchObject([{ id: ticket.id, newUri: target, newTitle: '新标题',
    newAuthorId: scope.principal.id, newAuthorName: input.author }])
  expect(track).not.toHaveBeenCalled()
  expect(distill).not.toHaveBeenCalled()
  expect(reads).toEqual([])
  expect(await context.import(scope, input)).toMatchObject({ uri: target, parent: root + '/沉淀/' + directory, requestId: input.requestId, replayed: true })
  const note = await context.noteContent(scope, target)
  expect(note).toMatchObject({ editable: true, title: '新标题', directory })
  expect((await context.updateNote(scope, target, { rev: note.rev, content: '改后的正文' })).content).toContain('改后的正文')
  await storeDone(store)
  expect(await context.removeOwnNote(scope, target)).toMatchObject({ uri: target, deleted: true })
})

test('a listing marks which dated entries an AI put together, from import records alone', async () => {
  const scope = { project, config: {} }
  const notes = root + '/沉淀', ai = notes + '/2026-12-10_周会纪要', raw = notes + '/2026-12-10_周会逐字稿', old = notes + '/2026-10-01_没有记录'
  const imports = { results: vi.fn(async () => [
    { uri: ai, tags: ['kind=会议纪要', '性质=AI加工'], requestId: 'r-ai' },
    { uri: raw, file: { id: 'f1' }, tags: ['kind=逐字稿'], requestId: 'r-raw' },
  ]) }
  const viking = vi.fn(async (_config, action) => {
    if (action === 'ls') return [{ uri: notes + '/经验', isDir: true }, { uri: ai, isDir: true }, { uri: raw, isDir: true }, { uri: old, isDir: true }]
    if (action === 'read') return ''
  })
  const context = createProjectContext({ imports, viking })
  const listed = await context.browse(scope, { uri: notes })
  expect(listed.entries.map(e => [e.uri, e.nature])).toEqual([[notes + '/经验', undefined], [ai, 'AI加工'], [raw, '原始'], [old, '未标注']])
  expect(viking.mock.calls.some(([, action]) => action === 'attrs')).toBe(false)
  // A folder with no dated entries asks for no records.
  imports.results.mockClear()
  viking.mockImplementation(async (_config, action) => action === 'ls' ? [{ uri: root + '/知识库', isDir: true }] : '')
  expect((await context.browse(scope, {})).entries).toEqual([{ uri: root + '/知识库', isDir: true, abstract: '' }])
  expect(imports.results).not.toHaveBeenCalled()
})

test('a search that is told not to ask for tags asks the store for none, and one that waits gives up after three seconds', async () => {
  const hit = root + '/知识库/某文档'
  const viking = vi.fn(async (_config, action) => {
    if (action === 'find') return { resources: [{ uri: hit }] }
    if (action === 'attrs') return new Promise(() => {})
  })
  const context = createProjectContext({ imports: { results: async () => [] }, viking })
  const quick = await context.search({ project, config: {} }, { query: 'x', company: false, attrs: false })
  expect(quick.resources.map(r => [r.uri, r.nature])).toEqual([[hit, '未标注']])
  expect(viking.mock.calls.some(([, action]) => action === 'attrs')).toBe(false)
  vi.useFakeTimers()
  try {
    const slow = context.search({ project, config: {} }, { query: 'x', company: false })
    await vi.advanceTimersByTimeAsync(3_100)
    expect((await slow).resources.map(r => [r.uri, r.nature])).toEqual([[hit, '未标注']])
  } finally { vi.useRealTimers() }
})

test('who says an entry is an original is remembered with that push: through edits and moves, not for a new version, and without touching what the archive goes by', async () => {
  const { createRewriteArchive } = await import('../server/hidden-notes.mjs')
  const imports = createMemoryContextImportStore(), store = slowStore(), tags = new Map()
  // The store answers a moment later, so two calls made together really overlap.
  const viking = async (config, action, payload, options) => {
    if (action === 'attrs') { const now = [...(tags.get(payload.uri) ?? [])]; await new Promise(resolve => setTimeout(resolve, 5)); return { attrs: { tags: now } } }
    if (action === 'set_tags') { await new Promise(resolve => setTimeout(resolve, 5)); return void tags.set(payload.uri, payload.tags) }
    return store.viking(config, action, payload, options)
  }
  const addMarkdown = async (config, input, options) => { const stored = await store.addMarkdown(config, input, options); tags.set(stored.root_uri, input.tags); return stored }
  const context = createProjectContext({ viking, imports, addMarkdown })
  const scope = { project, config: {}, principal: { kind: 'user', id: 'u1', name: '王小明', role: 'owner' } }
  const push = (title, extra = {}) => context.import(scope, { title, content: '客户说预算不变', type: '原料', kind: '日报', author: '王小明', requestId: 'req-judged-1', ...extra })
  const saved = await push('访谈')
  const revOf = async uri => (await context.noteContent(scope, uri)).rev
  await Promise.all([context.setNoteNature(scope, saved.uri, '原始', await revOf(saved.uri)), context.setNoteKind(scope, saved.uri, '逐字稿'), context.setNoteStatus(scope, saved.uri, '待确认')])
  expect(tags.get(saved.uri)).toEqual(expect.arrayContaining(['性质=原始', 'kind=逐字稿', '状态=待确认']))
  expect(tags.get(saved.uri)).not.toContain('性质=AI加工')
  const listed = async uri => (await context.myNotes(scope)).entries.find(entry => entry.uri === uri)
  expect(await listed(saved.uri)).toMatchObject({ nature: '原始', kind: '逐字稿' })
  const before = await context.noteContent(scope, saved.uri)
  const renamed = await context.updateNote(scope, saved.uri, { title: '改名', content: before.content, rev: before.rev })
  await storeDone(store)
  expect(tags.get(renamed.uri)).toContain('性质=原始')
  expect(await listed(renamed.uri)).toMatchObject({ nature: '原始' })
  // What it was pushed as stays on the record.
  expect((await imports.results(project.id)).find(row => row.requestId === 'req-judged-1')).toMatchObject({ judged: '原始', tags: expect.arrayContaining(['性质=AI加工']) })
  // A correction, an edit and a new version at once: whichever is last, the store and the record say the same.
  const read0 = await context.noteContent(scope, renamed.uri)
  const [, , , again] = await Promise.all([
    context.setNoteNature(scope, renamed.uri, 'AI加工', read0.rev),
    context.updateNote(scope, renamed.uri, { content: '边改边标', rev: read0.rev }).then(() => storeDone(store)),
    context.setNoteNature(scope, renamed.uri, '原始', read0.rev).catch(error => expect(error.code).toMatch(/NOTE_/)),
    push('改名', { content: 'AI 重写的一版' }).catch(async () => { await storeDone(store); return push('改名', { content: 'AI 重写的一版' }) }),
  ])
  await storeDone(store)
  expect(tags.get(again.uri)).toContain('性质=AI加工')
  expect((await imports.results(project.id)).find(row => row.requestId === 'req-judged-1').judged).toBeUndefined()
  expect(await listed(again.uri)).toMatchObject({ nature: 'AI加工' })

  // An old rewrite pushed before natures were kept is not picked up by the archive for having been looked at and edited.
  const id = 'mem-0a1b2c3d-0000-4000-8000-000000000001', old = await push('旧提炼', { requestId: id })
  const row = (await imports.results(project.id)).find(item => item.requestId === id)
  await imports.complete(project.id, id, { ...row, tags: row.tags.filter(tag => !tag.startsWith('性质=')) })
  const archive = createRewriteArchive({ hidden: { among: async () => () => false, batches: async () => [] }, projects: async () => [project], imports })
  expect((await archive.plan()).total).toBe(0)
  await context.setNoteNature(scope, old.uri, 'AI加工', await revOf(old.uri))
  const read = await context.noteContent(scope, old.uri)
  await context.updateNote(scope, old.uri, { content: '改过的正文', rev: read.rev })
  await storeDone(store)
  expect((await archive.plan()).total).toBe(0)
})

test('a call held up too long is told to try again, and an entry whose tags cannot be read is not given new ones', async () => {
  const imports = createMemoryContextImportStore(), store = slowStore()
  let stuck = true, release, tags = ['type=原料', '性质=AI加工', '状态=已过期']
  const viking = async (config, action, payload, options) => {
    if (action === 'attrs') { if (stuck) { stuck = false; return new Promise(resolve => { release = resolve }) } return { attrs: { tags } } }
    if (action === 'set_tags') return void (tags = payload.tags)
    return store.viking(config, action, payload, options)
  }
  const context = createProjectContext({ viking, imports, addMarkdown: store.addMarkdown, turnMs: 20 })
  const scope = { project, config: {}, principal: { kind: 'user', id: 'u1', name: '王小明', role: 'owner' } }
  const { uri } = await context.import(scope, { title: '卡住', content: '客户说预算不变', type: '原料', author: '王小明', requestId: 'req-turns-1' })
  const first = context.setNoteKind(scope, uri, '日报')
  await expect(context.setNoteKind(scope, uri, '逐字稿')).rejects.toMatchObject({ statusCode: 409, code: 'NOTE_BUSY' })
  // Trying again at once is no way past the slow one either.
  await expect(context.setNoteKind(scope, uri, '逐字稿')).rejects.toMatchObject({ code: 'NOTE_BUSY' })
  await expect(context.import(scope, { title: '卡住', content: '新的一版', type: '原料', author: '王小明', requestId: 'req-turns-1' })).rejects.toMatchObject({ code: 'NOTE_BUSY' })
  expect((await context.noteContent(scope, uri)).content).toContain('客户说预算不变')
  expect(tags).toEqual(['type=原料', '性质=AI加工', '状态=已过期'])
  release({ attrs: { tags } })
  await first
  expect(await context.setNoteKind(scope, uri, '日报')).toEqual({ uri, kind: '日报' })
  expect(tags).toEqual(['type=原料', '性质=AI加工', '状态=已过期', 'kind=日报'])
  tags = []
  const { rev } = await context.noteContent(scope, uri)
  await expect(context.setNoteNature(scope, uri, '原始', 'other')).rejects.toMatchObject({ code: 'NOTE_CHANGED' })
  await expect(context.setNoteNature(scope, uri, '原始', rev)).rejects.toMatchObject({ statusCode: 503 })
  expect(tags).toEqual([])
  // Nor does a kind put back a state the entry may have lost since.
  await context.setNoteKind(scope, uri, '日报')
  expect(tags).toContain('性质=AI加工')
  expect(tags.some(tag => tag.startsWith('状态='))).toBe(false)
})
