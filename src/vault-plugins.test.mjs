// @vitest-environment node
import { expect, test, vi } from 'vitest'
import express from 'express'
import { execFile, spawn, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { bindingHasKey, createVaultPluginRegistry, validatePluginInput } from '../server/vault-plugins.mjs'
import { createProjectContext } from '../server/context-api.mjs'
import { registerProjectSkillRoutes } from '../server/knowledge-base-project-skill-routes.mjs'
import { listProjectPlugins, setProjectPlugin, migrateKnowledgeBaseProjects } from '../server/knowledge-base-project-store.mjs'
import { isolatedPotluckEnv } from './test/potluck-env.mjs'
import { errorMessage } from '../server/i18n/index.mjs'
import { PYTHON_CHILD_TIMEOUT_MS } from './test/python-timeouts.mjs'
import { copySkillScripts } from './test/skill-scripts.mjs'

const setFixturePlugin = (pool, project, plugin, params, enabled) =>
  setProjectPlugin(pool, project, plugin, params, enabled, join(here, 'fixtures/plugin-manifests'))
const here = dirname(fileURLToPath(import.meta.url))
const assets = join(here, '../server/skill-assets')
const note = JSON.parse(readFileSync(join(here, './fixtures/plugin-manifests/example-notes.json'), 'utf8'))
const board = JSON.parse(readFileSync(join(here, './fixtures/plugin-manifests/example-tasks.json'), 'utf8'))
const project = { id: '11111111-2222-4333-8444-555555555555', name: '项目', client: '客户' }
const scope = { project, config: {} }
// Someone who reads Chinese: what the plugins tell an agent, and their refusals, are in the language of the person it
// works for (docs/i18n.md). The scope above has no person, so what it is told is in the default language.
const chinese = { ...scope, principal: { kind: 'user', id: 'u1', name: '甲', role: 'member', locale: 'zh-CN' } }
const refusal = promise => promise.then(() => { throw new Error('not refused') }, error => error)
const noteBinding = { pluginId: 'example-notes', params: { tenantId: 12, applicationId: 34 }, enabled: true }
const boardBinding = { pluginId: 'example-tasks', params: { appToken: 'app-test', tableId: 'table-test', viewId: 'view-test' }, enabled: true }
const python = ['python3', 'python'].find(cmd => spawnSync(cmd, ['--version']).status === 0)

async function temp(t) {
  const parent = join(here, '../.codex_tmp/vault-plugin-tests')
  await mkdir(parent, { recursive: true })
  const dir = await mkdtemp(join(parent, 'vault-plugins-'))
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function registry(t, { manifests = [note, board], bindings = [noteBinding, boardBinding], env = { EXAMPLE_NOTES_URL: 'http://127.0.0.1:1' }, adapters = {} } = {}) {
  const dir = await temp(t)
  for (const manifest of manifests) await writeFile(join(dir, `${manifest.id}.json`), JSON.stringify(manifest))
  return createVaultPluginRegistry({ manifestsDir: dir, env, adapters, bindings: { list: async id => id === project.id ? bindings : [] } })
}

async function listen(t, app) {
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  t.onTestFinished(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }))
  return `http://127.0.0.1:${server.address().port}`
}

function context(plugins, overrides = {}) {
  return createProjectContext({ plugins, viking: async (_config, action) => action === 'find' ? { resources: [] } : action === 'ls' ? [] : '正文', ...overrides })
}

test('loading skips invalid manifests, keeps missing-env plugins unavailable, and never exposes headers', async t => {
  const bad = { ...note, id: 'bad', tools: undefined }
  const duplicate = { ...note, id: 'duplicate', tools: [note.tools[0], note.tools[0]] }
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  t.onTestFinished(() => error.mockRestore())
  const plugins = await registry(t, { manifests: [note, board, bad, duplicate], env: {}, bindings: [noteBinding, boardBinding, { ...noteBinding, pluginId: 'bad' }, { ...noteBinding, pluginId: 'duplicate' }] })
  const capability = await context(plugins).capabilities(chinese)
  expect(capability.documents).toMatchObject({ root: 'viking://resources/客户/客户/项目', company: 'viking://resources/公司', types: expect.any(Array), tagKeys: expect.any(Object) })
  expect(capability.plugins.map(plugin => plugin.id)).toEqual(['vault-docs', 'example-notes', 'example-tasks'])
  expect(capability.plugins[1]).toMatchObject({ available: false, reason: '缺少环境变量 EXAMPLE_NOTES_URL', tools: [{ name: 'list_notes', input: note.tools[0].input, examples: note.tools[0].examples }, { name: 'get_note' }] })
  expect(capability.plugins[1]).not.toHaveProperty('adapter')
  expect(error).toHaveBeenCalledTimes(2)
  expect(error.mock.calls.map(([line]) => JSON.parse(line).event)).toEqual(['vault.plugin.invalid', 'vault.plugin.invalid'])
  const unavailable = await refusal(plugins.call(chinese, 'example-notes', 'list_notes', {}))
  expect(unavailable).toMatchObject({ statusCode: 503, code: 'PLUGIN_UNAVAILABLE' })
  expect(errorMessage(unavailable, 'zh-CN')).toBe('缺少环境变量 EXAMPLE_NOTES_URL')
  // The same in English: why it is off, as the agent and the management page are told it.
  expect((await context(plugins).capabilities(scope)).plugins[1].reason).toBe('The environment variable EXAMPLE_NOTES_URL is missing.')
  expect(plugins.catalog('en').find(item => item.id === 'example-notes')).toMatchObject({ available: false, reason: 'The environment variable EXAMPLE_NOTES_URL is missing.' })
  expect(plugins.catalog('zh-CN').find(item => item.id === 'example-notes').reason).toBe('缺少环境变量 EXAMPLE_NOTES_URL')
  expect(errorMessage(unavailable, 'en')).toBe('The environment variable EXAMPLE_NOTES_URL is missing.')
})

test('what an agent reads about the plugins, and why one refuses, is in the language of the person it works for', async t => {
  const plugins = await registry(t, { env: {} })
  const english = await context(plugins).capabilities(scope), inChinese = await context(plugins).capabilities(chinese)
  expect(english.plugins[0]).toMatchObject({ id: 'vault-docs', name: 'Project documents', keywords: ['documents', 'guidelines', 'knowledge base'],
    tools: [{ name: 'search', description: "Search this project's documents and the company's shared ones.", examples: [{ ask: 'Find the review guidelines', input: { query: 'review guidelines' } }] }, { name: 'browse' }, { name: 'read' }, { name: 'import' }] })
  expect(inChinese.plugins[0]).toMatchObject({ id: 'vault-docs', name: '项目文档', description: '本项目与公司通用文档', keywords: ['文档', '规范', '知识库'],
    tools: [{ name: 'search', description: '检索本项目和公司通用文档', examples: [{ ask: '查找审核规范', input: { query: '审核规范' } }] }, { name: 'browse', description: '浏览目录与摘要' }, { name: 'read' }, { name: 'import' }] })
  // The tools' inputs are the same in both: only words change.
  expect(english.plugins[0].tools.map(tool => tool.input)).toEqual(inChinese.plugins[0].tools.map(tool => tool.input))
  expect(english.plugins[1].tools[0].input.properties.fields.description).toMatch(/Top-level fields: [a-z]+, /)
  // A refusal of a tool's arguments: one code, the words of the case, in either language.
  const tooLong = await refusal(plugins.call(scope, 'vault-docs', 'search', { query: 1 }, {}))
  expect(tooLong).toMatchObject({ statusCode: 400, code: 'PLUGIN_INPUT_INVALID' })
  expect(errorMessage(tooLong, 'en')).toBe('input.query must be of type string.')
  expect(errorMessage(tooLong, 'zh-CN')).toBe('input.query 必须为 string')
  const missing = await refusal(plugins.call(scope, 'example-notes', 'nope', {}))
  expect(missing).toMatchObject({ statusCode: 404, code: 'PLUGIN_TOOL_NOT_FOUND' })
  expect(errorMessage(missing, 'en')).toBe("There's no such tool.")
})

test('schema applies defaults and coerces primitives and validates nested objects and arrays', () => {
  const schema = { type: 'object', additionalProperties: false, required: ['count'], properties: {
    count: { type: 'integer', minimum: 1, maximum: 50, default: 5 }, score: { type: 'number' }, active: { type: 'boolean' },
    status: { type: 'string', enum: ['FAILED', 'PASSED'] }, list: { type: 'array', items: { type: 'integer' } },
    nested: { type: 'object', additionalProperties: false, required: ['name'], properties: { name: { type: 'string' } } },
  } }
  expect(validatePluginInput(schema, { score: '2.5', active: 'false', list: ['3'], nested: { name: '甲' } })).toEqual({ count: 5, score: 2.5, active: false, list: [3], nested: { name: '甲' } })
  for (const value of [{ count: 51 }, { count: 0 }, { count: 1.5 }, { count: 'no' }, { count: null }, { status: 'other' }, { status: 1 }, { active: 'yes' }, { score: true }, { score: Infinity }, { extra: 1 }, { list: {} }, { list: [true] }, { nested: {} }, { nested: { name: 'x', extra: 1 } }, [], null]) {
    expect(() => validatePluginInput(schema, value)).toThrow(expect.objectContaining({ statusCode: 400 }))
  }
  expect(validatePluginInput({ type: 'object', properties: {} }, { extra: 1 })).toEqual({ extra: 1 })
})

test('project parameters are validated and cannot be supplied by callers even when allowed by the input schema', async t => {
  const manifest = structuredClone(note)
  manifest.tools[0].input.properties.tenantId = { type: 'integer' }
  const http = vi.fn(async () => ({ items: [] }))
  const plugins = await registry(t, { manifests: [manifest], bindings: [{ ...noteBinding, params: { tenantId: '12', applicationId: '34' } }], adapters: { http } })
  await plugins.call(scope, 'example-notes', 'list_notes', { size: '5' })
  expect(http.mock.calls[0][0]).toMatchObject({ project: { tenantId: 12, applicationId: 34 }, input: { page: 1, size: 5 } })
  for (const input of [{ tenantId: 12 }, { applicationId: 34 }, { size: 51 }, { unexpected: true }, null]) {
    await expect(plugins.call(scope, 'example-notes', 'list_notes', input)).rejects.toMatchObject({ statusCode: 400 })
  }
  await expect(plugins.call(scope, 'example-notes', 'get_note', {})).rejects.toMatchObject({ statusCode: 400 })
  const invalid = await registry(t, { bindings: [{ ...noteBinding, params: { tenantId: 12 } }] })
  expect((await context(invalid).capabilities(chinese)).plugins[1]).toMatchObject({ available: false, reason: '项目绑定参数无效' })
  await expect(invalid.call(scope, 'example-notes', 'list_notes', {})).rejects.toMatchObject({ statusCode: 503 })
  expect(http).toHaveBeenCalledTimes(1)
})

test('HTTP adapter injects scope, omits undefined query values, resolves paths and checks detail ownership', async t => {
  const app = express(), calls = []
  app.get('/api/example-notes', (req, res) => { calls.push({ path: req.path, query: req.query }); res.json({ items: [{ id: 7, title: '标题', secret: 'hidden' }] }) })
  app.get('/api/example-notes/:id', (req, res) => { calls.push({ path: req.path, query: req.query }); res.json({ note: { id: Number(req.params.id), title: '详情', tenantId: req.params.id === '8' ? 99 : 12, applicationId: 34 } }) })
  const url = await listen(t, app), plugins = await registry(t, { env: { EXAMPLE_NOTES_URL: url } })
  const list = await plugins.call(scope, 'example-notes', 'list_notes', { status: 'FAILED', size: '5', workflowId: 20 })
  expect(calls[0]).toEqual({ path: '/api/example-notes', query: { tenantId: '12', applicationId: '34', status: 'FAILED', size: '5', page: '1', workflowId: '20' } })
  expect(list).toEqual({ rows: [{ id: 7, title: '标题' }], count: 1, truncated: false, source: { plugin: 'example-notes', tool: 'list_notes', fetchedAt: expect.any(String) } })
  expect((await plugins.call(scope, 'example-notes', 'get_note', { id: 7 })).rows).toEqual([{ id: 7, title: '详情' }])
  expect(calls[1]).toMatchObject({ path: '/api/example-notes/7', query: { tenantId: '12', applicationId: '34' } })
  await expect(plugins.call(scope, 'example-notes', 'get_note', { id: 8 })).rejects.toMatchObject({ statusCode: 404 })
})

test('HTTP timeouts return 504; failures and malformed responses return 502 without authentication data', async t => {
  const app = express()
  app.get('/api/example-notes', (req, res) => {
    if (req.query.status === 'slow') return
    if (req.query.status === 'shape') return res.json({ wrong: [] })
    res.status(500).json({ error: req.headers.authorization })
  })
  const url = await listen(t, app), manifest = structuredClone(note)
  manifest.limits.timeoutMs = 80
  manifest.adapter.headers.Authorization = '${UPSTREAM_AUTH}'
  const plugins = await registry(t, { manifests: [manifest], env: { EXAMPLE_NOTES_URL: url, UPSTREAM_AUTH: 'Bearer upstream-secret' } })
  const log = vi.spyOn(console, 'info').mockImplementation(() => {})
  t.onTestFinished(() => log.mockRestore())
  await expect(plugins.call(scope, 'example-notes', 'list_notes', { status: 'slow' })).rejects.toMatchObject({ statusCode: 504 })
  // 80 ms 只是为了让「慢」那一条尽快超时。失败和格式不对这两条要等到上游真的回了话，
  // 机器忙时本机回一个 500 也可能超过 80 ms，那样拿到的是 504，测不到要测的东西。
  manifest.limits.timeoutMs = 5000
  const patient = await registry(t, { manifests: [manifest], env: { EXAMPLE_NOTES_URL: url, UPSTREAM_AUTH: 'Bearer upstream-secret' } })
  const failed = await refusal(patient.call(scope, 'example-notes', 'list_notes', { status: 'fail' }))
  expect(failed).toMatchObject({ statusCode: 502, code: 'PLUGIN_UPSTREAM_FAILED' })
  expect(errorMessage(failed, 'zh-CN')).toBe('插件上游请求失败')
  await expect(patient.call(scope, 'example-notes', 'list_notes', { status: 'shape' })).rejects.toMatchObject({ statusCode: 502 })
  expect(JSON.stringify(log.mock.calls)).not.toContain('upstream-secret')
  expect(log.mock.calls.map(([line]) => JSON.parse(line))).toEqual(Array(3).fill(expect.objectContaining({ ok: false, rows: 0, inputKeys: ['status'] })))
})

test('output uses dotted rows paths, an allowlist, recursive case-insensitive redaction, and maxRows', async t => {
  const manifest = structuredClone(note)
  manifest.limits.maxRows = 1
  manifest.tools[0].output = { rows: 'data.records', fields: ['title', 'Phone', 'profile', 'list'] }
  const payload = { data: { records: [{ title: '甲', Phone: 'secret-phone', ignored: 3, profile: { COST: 5, public: { WeChat: 'secret-wechat', keep: 2 } }, list: [{ Price: 1, keep: 'yes' }] }, { title: '乙' }] } }
  const plugins = await registry(t, { manifests: [manifest], adapters: { http: async () => payload } })
  const log = vi.spyOn(console, 'info').mockImplementation(() => {})
  t.onTestFinished(() => log.mockRestore())
  const result = await plugins.call(scope, 'example-notes', 'list_notes', { status: 'sensitive-argument' })
  expect(result).toMatchObject({ rows: [{ title: '甲', profile: { public: { keep: 2 } }, list: [{ keep: 'yes' }] }], count: 1, truncated: true })
  expect(payload.data.records[0].Phone).toBe('secret-phone')
  expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({ event: 'vault.plugin.call', projectId: project.id, plugin: 'example-notes', tool: 'list_notes', rows: 1, ms: expect.any(Number), ok: true, inputKeys: ['status'] })
  expect(log.mock.calls[0][0]).not.toContain('sensitive-argument')
})

test('a caller may ask for only some fields of the answer: nested ones by path, through lists, and never more than the plugin shows', async t => {
  const manifest = structuredClone(note)
  manifest.tools[0].output = { rows: 'items', fields: ['id', 'title', 'trend', 'data', 'a.b', 'Phone'] }
  const payload = { items: [
    { id: 1, title: '甲', hidden: 'not listed', Phone: 'secret-phone', 'a.b': '带点的字段名',
      trend: { name: '咸芝士', note_ids: ['n1', 'n2'], refs: [{ title: '榜一', score: 9 }, { title: '榜二', score: 7 }], wechat: 'secret-wechat' },
      data: { total_count: 1, data_list: [{ fee: '10.5', time: '2026-11-16', data_map: { x: 1 } }], aggregation_data: { fee: '10.5', click: '3' } } },
    { id: 2, title: '乙', trend: { name: '秋桂', note_ids: [], refs: [] }, data: { total_count: 0, data_list: [] } },
  ] }
  let fetched = 0
  const plugins = await registry(t, { manifests: [manifest], adapters: { http: async () => { fetched += 1; return payload } } })
  const log = vi.spyOn(console, 'info').mockImplementation(() => {})
  t.onTestFinished(() => log.mockRestore())
  const call = fields => plugins.call(scope, 'example-notes', 'list_notes', { status: 'DONE', ...(fields === undefined ? {} : { fields }) })

  // The tool says it can be asked for less, and which fields come back at the top.
  const listed = (await plugins.capabilities(chinese, {})).plugins.find(p => p.id === 'example-notes').tools[0].input
  expect(listed.properties.fields).toMatchObject({ type: 'string', description: expect.stringContaining('顶层字段：id、title、trend、data、a.b、Phone') })
  expect(listed.required ?? []).not.toContain('fields')

  // Text set apart by commas (either kind) or a list; the rows keep their number and their order.
  const some = await call('id, trend.name，data.data_list.fee')
  expect(some.rows).toEqual([{ id: 1, trend: { name: '咸芝士' }, data: { data_list: [{ fee: '10.5' }] } }, { id: 2, trend: { name: '秋桂' }, data: { data_list: [] } }])
  expect(some).toMatchObject({ count: 2, truncated: false, fields: { requested: ['id', 'trend.name', 'data.data_list.fee'] } })
  expect(some.fields.missing).toBeUndefined()
  expect((await call(['title', 'trend.refs.title'])).rows).toEqual([{ title: '甲', trend: { refs: [{ title: '榜一' }, { title: '榜二' }] } }, { title: '乙', trend: { refs: [] } }])
  // A field asked for whole comes whole, whatever else is asked for under it; a name with a dot in it is a field too.
  expect((await call('trend.name,trend,a.b')).rows[0]).toEqual({ trend: { name: '咸芝士', note_ids: ['n1', 'n2'], refs: [{ title: '榜一', score: 9 }, { title: '榜二', score: 7 }] }, 'a.b': '带点的字段名' })
  // A path nothing sits at is said, not answered with silence; a row that has none of what was asked stays, empty.
  const typo = await call('titel,data.aggregation_data.fee')
  expect(typo.rows).toEqual([{ data: { aggregation_data: { fee: '10.5' } } }, {}])
  expect(typo.fields).toEqual({ requested: ['titel', 'data.aggregation_data.fee'], missing: ['titel'] })
  // A path that goes on past a list of plain values finds nothing there; a list that was empty stays an empty list.
  const past = await call('trend.note_ids.x')
  expect(past.rows).toEqual([{}, { trend: { note_ids: [] } }])
  expect(past.fields.missing).toEqual(['trend.note_ids.x'])
  // What the plugin does not show cannot be asked back in: not a field off its list, not one it always drops.
  const denied = await call('hidden,Phone,trend.wechat,id')
  expect(denied.rows).toEqual([{ id: 1 }, { id: 2 }])
  expect(denied.fields.missing).toEqual(['hidden', 'Phone', 'trend.wechat'])
  expect(JSON.stringify(denied)).not.toContain('secret-')
  // Asking for nothing in particular trims nothing, and says nothing about fields.
  for (const none of [undefined, '', ' , ', []]) {
    const whole = await call(none)
    expect(whole.rows[0]).toMatchObject({ id: 1, title: '甲', 'a.b': '带点的字段名' })
    expect(whole.fields).toBeUndefined()
  }
  // Names taken from an object's own machinery are only names: nothing is found and nothing outside the answer changes.
  expect((await call('__proto__.polluted,constructor.prototype.polluted,id')).rows).toEqual([{ id: 1 }, { id: 2 }])
  expect({}.polluted).toBeUndefined()
  // Malformed asks are refused before anything is fetched.
  const before = fetched
  for (const bad of [5, { a: 1 }, ['id', 3], 'a..b', '.a', 'a.', Array.from({ length: 51 }, (_x, i) => `f${i}`).join(','), 'x'.repeat(201)]) {
    await expect(call(bad)).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('fields') })
  }
  expect(fetched).toBe(before)
  // The tool's own arguments are still checked as before, and `fields` is not one of them.
  await expect(plugins.call(scope, 'example-notes', 'list_notes', { nope: 1, fields: 'id' })).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('nope') })
})

test('a tool may not name an argument scope or fields: on every call those are 搭伙\'s own', async t => {
  for (const reserved of ['scope', 'fields']) {
    const manifest = structuredClone(note)
    manifest.tools[0].input.properties[reserved] = { type: 'string' }
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const plugins = await registry(t, { manifests: [manifest] })
    expect(plugins.catalog()).toEqual([])
    expect(error.mock.calls[0][0]).toContain('vault.plugin.invalid')
    error.mockRestore()
  }
})

test('binding persistence scopes reads and validates writes before SQL, and migration is idempotent DDL', async () => {
  const pool = { query: vi.fn(async sql => sql.startsWith('SELECT plugin_id') ? [[{ pluginId: 'example-notes', params: '{"tenantId":12,"applicationId":34}', enabled: 1 }]] : [[]]) }
  expect(await listProjectPlugins(pool, project.id)).toEqual([noteBinding])
  expect(pool.query.mock.calls[0][1]).toEqual([project.id])
  expect(await setFixturePlugin(pool, project.id, 'example-notes', { tenantId: '12', applicationId: 34 }, true)).toEqual(noteBinding)
  expect(pool.query.mock.calls[1][1].slice(0, 4)).toEqual([project.id, 'example-notes', '{"tenantId":12,"applicationId":34}', true])
  for (const params of [undefined, null, { tenantId: 12 }, { tenantId: 12, applicationId: 34, extra: true }]) await expect(setFixturePlugin(pool, project.id, 'example-notes', params, true)).rejects.toMatchObject({ statusCode: 400 })
  await expect(setFixturePlugin(pool, project.id, 'example-notes', noteBinding.params, 'false')).rejects.toMatchObject({ statusCode: 400 })
  expect(pool.query).toHaveBeenCalledTimes(2)
  await migrateKnowledgeBaseProjects(pool)
  await migrateKnowledgeBaseProjects(pool)
  const ddl = pool.query.mock.calls.filter(([sql]) => sql.includes('CREATE TABLE IF NOT EXISTS kb_project_plugins'))
  expect(ddl).toHaveLength(2)
  expect(ddl[0][0]).toContain('PRIMARY KEY(project_id, plugin_id)')
})

async function platform(t, options = {}) {
  const app = express(), calls = [], imports = []
  const plugins = await registry(t, { adapters: { http: async ({ input }) => { calls.push(input); return { items: [{ id: 1, title: '测试笔记', poolStatus: input.status }] } }, listBitableRecords: async () => ({ items: [], has_more: false }) }, ...options })
  const ctx = context(plugins, { addMarkdown: async (_config, input) => { imports.push(input); return { root_uri: 'viking://resources/客户/客户/项目/沉淀/test.md' } } })
  const access = {
    authenticate: async (_id, auth) => { if (auth !== 'Bearer project-token') throw Object.assign(new Error('凭证无效'), { statusCode: 401 }); return options.scope ?? scope },
    resolve: async (_id, auth) => access.authenticate(_id, auth), assertCurrent: vi.fn(async () => {}),
  }
  if (options.failCapabilities) app.get(`/api/kb-projects/${project.id}/skill-api/context/capabilities`, (_req, res) => res.status(503).json({ error: '暂不可用' }))
  registerProjectSkillRoutes(app, { access, context: ctx })
  const url = await listen(t, app), base = `${url}/api/kb-projects/${project.id}/skill-api/context`
  const headers = { authorization: 'Bearer project-token', 'content-type': 'application/json' }
  const post = (path, body) => fetch(`${base}/${path}`, { method: 'POST', headers, body: JSON.stringify(body) })
  const dir = await temp(t)
  await mkdir(join(dir, 'scripts'))
  await copySkillScripts(join(dir, 'scripts'), ['potluck.py', 'potluck_mcp.py'])
  await writeFile(join(dir, 'config.json'), JSON.stringify({ projectId: project.id, platformApiBaseUrl: `${url}/api`, credential: 'project-token' }))
  return { base, headers, post, dir, calls, imports, access, ctx }
}

test('routes authenticate, expose only enabled bindings and enforce errors; builtin tools delegate to context', async t => {
  const { base, headers, post, imports, access } = await platform(t, { bindings: [noteBinding, { ...boardBinding, enabled: false }] })
  expect((await fetch(`${base}/capabilities`)).status).toBe(401)
  expect((await fetch(`${base}/tools/example-notes/list_notes`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(401)
  const capabilities = await (await fetch(`${base}/capabilities`, { headers })).json()
  expect(capabilities.plugins.map(plugin => plugin.id)).toEqual(['vault-docs', 'example-notes'])
  // A credential with no person behind it: what the tools say of themselves is in the default language, English.
  expect(capabilities.plugins[0]).toMatchObject({ name: 'Project documents', tools: [{ name: 'search', description: "Search this project's documents and the company's shared ones." }, { name: 'browse' }, { name: 'read' }, { name: 'import' }] })
  expect((await post('tools/example-tasks/list_tasks', {})).status).toBe(404)
  expect((await post('tools/missing/list_tasks', {})).status).toBe(404)
  expect((await post('tools/example-notes/missing', {})).status).toBe(404)
  expect((await post('tools/example-notes/list_notes', { tenantId: 999 })).status).toBe(400)
  expect((await post('tools/example-notes/list_notes', { size: 51 })).status).toBe(400)
  expect((await post('tools/example-notes/list_notes', { extra: 1 })).status).toBe(400)
  expect((await post('tools/example-notes/list_notes', {})).status).toBe(200)
  expect((await (await post('tools/vault-docs/search', { query: '规范' })).json()).resources).toEqual([])
  expect((await (await post('tools/vault-docs/browse', {})).json()).entries).toEqual([])
  expect((await (await post('tools/vault-docs/read', { uri: 'viking://resources/客户/客户/项目/test.md' })).json()).content).toBe('正文')
  expect((await post('tools/vault-docs/read', { uri: 'viking://resources/客户/别的/项目/x.md' })).status).toBe(403)
  expect((await post('tools/vault-docs/import', { title: '已确认记录', content: '正文', type: '案例', author: '来源人' })).status).toBe(200)
  expect(imports).toHaveLength(1)
  expect(access.assertCurrent).toHaveBeenCalled()
})

test('search suggests keyword and example matches, limits to three, and excludes unbound or disabled plugins', async t => {
  const extra = structuredClone(board); extra.id = 'extra-board'
  const plugins = await registry(t, { manifests: [note, board, extra], bindings: [noteBinding, boardBinding, { ...boardBinding, pluginId: 'extra-board' }] })
  const result = await context(plugins).search(chinese, { query: '笔记任务进度' })
  expect(result.suggestedTools).toHaveLength(3)
  expect(result.suggestedTools).toEqual([
    { plugin: 'example-notes', tool: 'list_notes', reason: '命中关键词：笔记' },
    { plugin: 'example-notes', tool: 'get_note', reason: '命中关键词：笔记' },
    { plugin: 'example-tasks', tool: 'list_tasks', reason: '命中关键词：进度' },
  ])
  const examplesOnly = structuredClone(note); examplesOnly.keywords = []
  const only = await registry(t, { manifests: [examplesOnly, board], bindings: [noteBinding, { ...boardBinding, enabled: false }] })
  expect((await context(only).search(chinese, { query: '最近没过审的笔记' })).suggestedTools).toEqual([{ plugin: 'example-notes', tool: 'list_notes', reason: '匹配示例：最近没过审的笔记' }])
  expect((await context(only).search(chinese, { query: '任务进度' })).suggestedTools).toEqual([])
  // Unbound: example-notes stays out, while the shared board is on for every project (autoEnable).
  const unbound = await registry(t, { bindings: [] })
  expect((await context(unbound).search(chinese, { query: '笔记任务' })).suggestedTools).toEqual([{ plugin: 'example-tasks', tool: 'list_tasks', reason: '命中关键词：任务' }])
  // For someone who reads English, the same suggestion says why in English.
  expect((await context(unbound).search(scope, { query: '笔记任务' })).suggestedTools).toEqual([{ plugin: 'example-tasks', tool: 'list_tasks', reason: 'Matches the keyword: 任务' }])
})

// Python child processes start several times in this integration test. The timeout covers startup under a busy CI worker.
test.skipIf(!python)('potluck.py tools and calls use live capabilities and convert arguments using the schema', async t => {
  const manifest = structuredClone(note)
  Object.assign(manifest.tools[0].input.properties, { ratio: { type: 'number' }, active: { type: 'boolean' } })
  const { dir, calls } = await platform(t, { manifests: [manifest, board] })
  const env = isolatedPotluckEnv(dir)
  const run = async (...args) => (await promisify(execFile)(python, [join(dir, 'scripts/potluck.py'), ...args], { encoding: 'utf8', env })).stdout
  expect(await run('tools')).toContain('example-notes\tlist_notes\t示例笔记\t可用')
  expect(JSON.parse(await run('tools', 'example-notes')).tools[0]).toMatchObject({ input: manifest.tools[0].input, examples: manifest.tools[0].examples })
  expect(JSON.parse(await run('call', 'example-notes.list_notes', '--arg', 'status=FAILED', '--arg', 'size=5', '--arg', 'ratio=2.5', '--arg', 'active=false')).rows[0].title).toBe('测试笔记')
  expect(calls[0]).toEqual({ status: 'FAILED', page: 1, size: 5, ratio: 2.5, active: false })
  await run('call', 'example-notes.list_notes', '--json', '{"status":"PASSED","size":3}', '--arg', 'size=4')
  expect(calls[1]).toEqual({ status: 'PASSED', page: 1, size: 4 })
  await expect(run('call', 'example-notes.list_notes', '--arg', 'active=yes')).rejects.toThrow()
  await expect(run('call', 'example-notes.list_notes', '--json', '{"tenantId":999}')).rejects.toThrow()
  await expect(run('call', 'example-notes.list_notes', '--arg', 'size=51')).rejects.toThrow()
  expect(calls).toHaveLength(2)
}, PYTHON_CHILD_TIMEOUT_MS)

async function mcp(t, dir) {
  const child = spawn(python, [join(dir, 'scripts/potluck_mcp.py')], { stdio: ['pipe', 'pipe', 'pipe'], env: isolatedPotluckEnv(dir) })
  t.onTestFinished(() => child.kill())
  const replies = [], errors = []
  let buffer = '', seq = 0
  child.stderr.on('data', chunk => errors.push(String(chunk)))
  child.stdout.on('data', chunk => {
    buffer += chunk
    let index
    while ((index = buffer.indexOf('\n')) >= 0) { replies.push(JSON.parse(buffer.slice(0, index))); buffer = buffer.slice(index + 1) }
  })
  return async (method, params) => {
    const id = ++seq
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    for (let n = 0; n < 200; n++) {
      const reply = replies.find(reply => reply.id === id)
      if (reply) return reply
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    throw new Error('MCP response missing: ' + errors.join(''))
  }
}

test.skipIf(!python)('MCP discovers dynamic schemas and calls plugin tools through the unified route', async t => {
  // The tools' descriptions are in the language of the person whose token it is: here Chinese.
  const { dir, calls } = await platform(t, { scope: chinese }), request = await mcp(t, dir)
  expect((await request('initialize', { protocolVersion: '2024-11-05' })).result.serverInfo.name).toBe('potluck-context')
  const tools = (await request('tools/list')).result.tools
  expect(tools.map(tool => tool.name)).toEqual(expect.arrayContaining(['context_search', 'context_import', 'vault_docs__search', 'example_notes__list_notes', 'example_notes__get_note', 'example_tasks__list_tasks']))
  // The tool's own arguments as its manifest gives them, and one more that every data tool has: which fields to keep.
  expect(tools.find(tool => tool.name === 'example_notes__list_notes').inputSchema).toEqual({ ...note.tools[0].input,
    properties: { ...note.tools[0].input.properties, fields: { type: 'string', description: expect.stringContaining('顶层字段：id、title、') } } })
  const result = await request('tools/call', { name: 'example_notes__list_notes', arguments: { status: 'FAILED', size: 5 } })
  expect(result.result.isError).toBeUndefined()
  expect(JSON.parse(result.result.content[0].text).rows).toEqual([{ id: 1, title: '测试笔记', poolStatus: 'FAILED' }])
  expect(calls).toEqual([{ status: 'FAILED', page: 1, size: 5 }])
  // Asked for less, it answers with less; the upstream is asked the same as before and is not told about `fields`.
  const trimmed = JSON.parse((await request('tools/call', { name: 'example_notes__list_notes', arguments: { status: 'FAILED', size: 5, fields: 'title' } })).result.content[0].text)
  expect(trimmed.rows).toEqual([{ title: '测试笔记' }])
  expect(trimmed).toMatchObject({ count: 1, fields: { requested: ['title'] } })
  expect(calls[1]).toEqual({ status: 'FAILED', page: 1, size: 5 })
  expect((await request('tools/call', { name: 'example_notes__list_notes', arguments: { applicationId: 1 } })).result.isError).toBe(true)
  expect((await request('tools/call', { name: 'example_tasks__list_tasks', arguments: {} })).result.isError).toBeUndefined()
})

test.skipIf(!python)('MCP capability failures fall back to fixed tools and leave them callable', async t => {
  const { dir } = await platform(t, { failCapabilities: true }), request = await mcp(t, dir)
  // The plugin tools are replaced by one notice that says why they are missing; asking it says what to do about it.
  const tools = (await request('tools/list')).result.tools
  expect(tools.map(tool => tool.name)).toEqual(['context_search', 'context_browse', 'context_read', 'context_taxonomy', 'context_resolve', 'context_import', 'context_plugins'])
  expect(tools.at(-1).description).toMatch(/没有加载出来，原因：.+/)
  const notice = await request('tools/call', { name: 'context_plugins', arguments: {} })
  expect(notice.result.isError).toBeUndefined()
  expect(JSON.parse(notice.result.content[0].text)).toMatchObject({ loaded: false, fix: expect.stringContaining('POTLUCK_PROJECT') })
  expect((await request('tools/call', { name: 'context_search', arguments: { query: '规范' } })).result.isError).toBeUndefined()
})

test.skipIf(!python)('MCP started by someone in several projects with no default says so instead of showing no plugin tools', async t => {
  const dir = await temp(t), home = await temp(t)
  await mkdir(join(dir, 'scripts'))
  await copySkillScripts(join(dir, 'scripts'), ['potluck.py', 'potluck_mcp.py'])
  const app = express()
  app.get('/api/auth/me', (_req, res) => res.json({ user: { id: 'u1', name: '李四' }, projects: [{ id: 'p1', name: '北山酒店' }, { id: 'p2', name: '青山大学EMBA' }] }))
  const base = await listen(t, app)
  const child = spawn(python, [join(dir, 'scripts/potluck_mcp.py')], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, POTLUCK_HOME: home, POTLUCK_TOKEN: 'zyp_' + 'a'.repeat(40), POTLUCK_URL: `${base}/api`, POTLUCK_PROJECT: '' } })
  t.onTestFinished(() => child.kill())
  let out = '', err = ''
  child.stdout.on('data', chunk => { out += chunk }); child.stderr.on('data', chunk => { err += chunk })
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n')
  for (let n = 0; n < 400 && !out.includes('\n'); n++) await new Promise(resolve => setTimeout(resolve, 25))
  const tools = JSON.parse(out.split('\n')[0]).result.tools
  expect(tools.map(tool => tool.name)).toContain('context_plugins')
  expect(tools.find(tool => tool.name === 'context_plugins').description).toContain('你在多个项目里')
  expect(err).toContain('搭伙插件工具没有加载')
})

// {{potluck.*}}: the project itself (docs/plugins.md), with no binding parameter for it.
test('{{potluck.projectId}}, {{potluck.projectName}} and {{potluck.client}} are filled from the project, in the path, the query and a header', async t => {
  const seen = []
  const app = express()
  app.get('/projects/:id/items', (req, res) => { seen.push({ id: req.params.id, query: req.query, header: req.get('x-project') }); res.json({ items: [{ name: 'a', secret: 'x' }] }) })
  const url = await listen(t, app)
  const manifest = {
    id: 'project-echo', version: 1, name: '项目回声', description: '把项目自己的字段带给上游', owner: '测试', type: '数据', keywords: ['项目'],
    adapter: { kind: 'http', baseUrl: '${PROJECT_ECHO_URL}', headers: { 'X-Project': '{{potluck.client}}' } },
    projectParams: {}, limits: { maxRows: 20, timeoutMs: 5000 }, sensitive: { dropFields: [] },
    tools: [{ name: 'list_items', description: '列出这个项目的条目', request: { method: 'GET', path: '/projects/{{potluck.projectId}}/items', query: { name: '{{potluck.projectName}}' } },
      input: { type: 'object', additionalProperties: false, properties: {} }, output: { rows: 'items', fields: ['name'] }, examples: [{ ask: '列一下这个项目的条目', input: {} }] }],
  }
  const plugins = await registry(t, { manifests: [manifest], bindings: [{ pluginId: 'project-echo', params: {}, enabled: true }], env: { PROJECT_ECHO_URL: url } })
  // A header carries the client's name as it is, so this project's client is plain ASCII.
  const result = await plugins.call({ project: { ...project, client: 'acme' }, config: {} }, 'project-echo', 'list_items', {})
  expect(seen).toEqual([{ id: project.id, query: { name: project.name }, header: 'acme' }])
  expect(result.rows).toEqual([{ name: 'a' }])
  // A field the project does not have is a manifest that does not load.
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  t.onTestFinished(() => error.mockRestore())
  const broken = { ...manifest, id: 'project-echo-broken', tools: [{ ...manifest.tools[0], request: { ...manifest.tools[0].request, path: '/projects/{{potluck.secret}}/items' } }] }
  const loaded = await registry(t, { manifests: [broken], bindings: [{ pluginId: 'project-echo-broken', params: {}, enabled: true }], env: { PROJECT_ECHO_URL: url } })
  expect(loaded.catalog().map(item => item.id)).not.toContain('project-echo-broken')
})

test('a manifest\'s words may be one per language; a plain string is the same in every language; anything else is no manifest', async t => {
  const twoLanguages = { ...note, id: 'example-words', name: { 'zh-CN': '示例笔记', en: 'Example notes' }, description: { 'zh-CN': '项目的笔记', en: "The project's notes" }, owner: { en: 'Ops' },
    projectParams: { ...note.projectParams, tenantId: { ...note.projectParams.tenantId, title: { 'zh-CN': '租户', en: 'Tenant' }, description: { 'zh-CN': '笔记服务的租户编号', en: 'The tenant in the notes service' } } },
    tools: [{ ...note.tools[0], description: { 'zh-CN': '按状态查笔记', en: 'Notes by status' }, input: { ...note.tools[0].input, properties: { ...note.tools[0].input.properties, status: { type: 'string', description: { 'zh-CN': '笔记状态', en: 'The note\'s status' } } } } }, note.tools[1]] }
  const broken = [
    { id: 'words-empty', name: { 'zh-CN': '', en: 'Empty' } },
    { id: 'words-french', description: { fr: 'Des notes' } },
    { id: 'words-none', owner: {} },
    { id: 'words-number', projectParams: { ...note.projectParams, tenantId: { ...note.projectParams.tenantId, title: 12 } } },
    { id: 'words-tool', tools: [{ ...note.tools[0], description: { en: '' } }, note.tools[1]] },
  ].map(changes => ({ ...note, ...changes }))
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  t.onTestFinished(() => error.mockRestore())
  const plugins = await registry(t, { manifests: [note, twoLanguages, ...broken], bindings: [noteBinding, { ...noteBinding, pluginId: 'example-words' }] })
  // Only the two good ones load; each broken one is skipped and logged.
  expect(plugins.catalog().map(item => item.id).sort()).toEqual(['example-notes', 'example-words'])
  expect(error).toHaveBeenCalledTimes(broken.length)
  const words = locale => plugins.catalog(locale).find(item => item.id === 'example-words')
  expect(words('zh-CN')).toMatchObject({ name: '示例笔记', description: '项目的笔记', owner: 'Ops', nameIn: { 'zh-CN': '示例笔记', en: 'Example notes' }, ownerIn: { 'zh-CN': 'Ops', en: 'Ops' } })
  expect(words('en').projectParams.tenantId).toMatchObject({ type: 'integer', title: 'Tenant', description: 'The tenant in the notes service', titleIn: { 'zh-CN': '租户', en: 'Tenant' } })
  // A manifest of plain strings: the same words whatever the language, as always.
  expect(plugins.catalog('en').find(item => item.id === 'example-notes')).toMatchObject({ name: '示例笔记', nameIn: { 'zh-CN': '示例笔记', en: '示例笔记' } })
  // What an agent reads, in its person's language.
  const told = async who => (await context(plugins).capabilities(who)).plugins.find(item => item.id === 'example-words')
  expect((await told(chinese)).tools[0]).toMatchObject({ description: '按状态查笔记', input: { properties: { status: { description: '笔记状态' } } } })
  expect((await told(scope)).tools[0]).toMatchObject({ description: 'Notes by status', input: { properties: { status: { description: "The note's status" } } } })
  expect((await told(scope)).name).toBe('Example notes')
})
