// @vitest-environment node
import { it, expect } from 'vitest'
import express from 'express'
import { createMemoryKnowledgeBaseProjectStore, topicDirsEnabled } from '../server/knowledge-base-project-store.mjs'
import { createKnowledgeBaseProjectService, createNoteCounts, registerKnowledgeBaseProjectRoutes } from '../server/knowledge-base-projects.mjs'
import { t } from './test/i18n.mjs'

it('ensures catalogue identity before reading either project counts or library cards', async () => {
  const store = createMemoryKnowledgeBaseProjectStore()
  let ensured = false
  const service = createKnowledgeBaseProjectService({ store,
    ensureCatalogue: async () => { ensured = true },
    listCards: async () => { expect(ensured).toBe(true); return [] },
  })
  await service.list()
  ensured = false
  await service.cards()
})

it('keeps personal spaces out of the management lists while they stay reachable by id', async () => {
  const store = createMemoryKnowledgeBaseProjectStore()
  const service = createKnowledgeBaseProjectService({ store, listCards: async () => [] })
  const app = express(); app.use(express.json()); registerKnowledgeBaseProjectRoutes(app, { service })
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve))
  const get = async path => (await fetch(`http://127.0.0.1:${server.address().port}/api${path}`)).json()
  try {
    const work = await store.create({ name: '客户项目', client: '示例咖啡' })
    const personal = await store.create({ name: '小李的个人空间', client: '个人空间' })
    expect((await get('/kb-projects')).projects.map(p => p.id)).toEqual(['general', work.id])
    expect((await get('/projects')).projects.map(p => p.id)).toEqual([work.id])
    expect((await service.list()).projects.map(p => p.id)).toContain(personal.id)
    expect((await store.listProjects()).map(p => p.id)).toContain(personal.id)
  } finally { await new Promise(resolve => server.close(resolve)) }
})

it('serves project CRUD, visible counts, card bindings and conflict responses without external writes', async () => {
  const cards = [{ spaceId: 'a', name: 'A', status: 'imported', resourceCheck: 'exists' }, { spaceId: 'b', name: 'B', status: 'unimported', resourceCheck: 'unknown' }]
  const store = createMemoryKnowledgeBaseProjectStore({ spaces: cards })
  const service = createKnowledgeBaseProjectService({ store, listCards: async () => cards })
  const app = express(); app.use(express.json()); registerKnowledgeBaseProjectRoutes(app, { service })
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve))
  // The management page says which language it shows (X-Dazi-Lang); nothing said is English.
  const request = async (path = '', method = 'GET', body, headers = {}) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, { method, headers: { 'Content-Type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    return { status: response.status, data: await response.json() }
  }
  const chinese = { 'X-Dazi-Lang': 'zh-CN' }
  try {
    const initial = await request('/kb-projects')
    expect(initial.data.projects[0]).toMatchObject({ id: 'general', name: 'General', description: 'Knowledge bases not bound to any project', count: 2, availableCount: 1 })
    expect((await request('/kb-projects', 'GET', undefined, chinese)).data.projects[0]).toMatchObject({ id: 'general', name: '通用项目', description: '未绑定项目的知识库' })
    // A project is kept under its client: one made without a client could never hold anything, so it is refused.
    for (const client of [undefined, '', '   ']) expect((await request('/kb-projects', 'POST', { name: '客户项目', client })).status).toBe(400)
    expect(await request('/kb-projects', 'POST', { name: '客户项目' })).toEqual({ status: 400, data: { error: t('en', 'projects.clientRequired.management'), code: 'PROJECT_CLIENT_REQUIRED' } })
    expect(await request('/kb-projects', 'POST', { name: '客户项目' }, chinese)).toEqual({ status: 400, data: { error: '客户必填：搭子按 客户/<客户>/<项目> 存放内容，没有客户的项目存不进任何东西', code: 'PROJECT_CLIENT_REQUIRED' } })
    // Neither language's name of a system category can be taken.
    for (const name of ['General', 'all', '通用项目']) expect((await request('/kb-projects', 'POST', { name, client: '某客户' })).data.code).toBe('PROJECT_NAME_INVALID')
    const created = await request('/kb-projects', 'POST', { name: '客户项目', client: '某客户' })
    expect(created.status).toBe(201)
    // Nor may its client be taken away afterwards.
    expect((await request(`/kb-projects/${created.data.project.id}`, 'PATCH', { client: ' ', expectedRevision: created.data.project.revision })).status).toBe(400)
    const p = created.data.project
    expect((await request('/project-libraries/b/project', 'PUT', { projectId: p.id, expectedRevision: 0 })).status).toBe(200)
    const list = (await request('/kb-projects')).data
    expect(list.projects.find(x => x.id === p.id)).toMatchObject({ count: 1, availableCount: 0 })
    expect((await service.cards('zh-CN'))[1]).toMatchObject({ projectId: p.id, projectName: '客户项目', bindingRevision: 1 })
    expect(await request('/project-libraries/b/project', 'PUT', { projectId: null, expectedRevision: 0 })).toEqual({ status: 409, data: { error: t('en', 'projects.error.REVISION_CONFLICT'), code: 'REVISION_CONFLICT' } })
    expect((await request(`/kb-projects/${p.id}/bindings`, 'POST', { bindings: [{ spaceId: 'a', expectedRevision: 0 }, { spaceId: 'b', expectedRevision: 1 }] })).status).toBe(409)
    expect((await service.cards())[0].projectId).toBeNull()
    expect((await request(`/kb-projects/${p.id}`, 'PATCH', { name: '项目新名', expectedRevision: 1 })).data.project.revision).toBe(2)
    expect(await request('/kb-projects/general', 'DELETE', { expectedRevision: 1 }, chinese)).toEqual({ status: 400, data: { error: '系统分类不能编辑或删除', code: 'PROJECT_CATEGORY_LOCKED' } })
    expect((await request(`/kb-projects/${p.id}`, 'DELETE', { expectedRevision: 2 })).data).toMatchObject({ deleted: true, released: 1 })
    expect((await service.cards('zh-CN'))[1]).toMatchObject({ projectId: null, projectName: '通用项目', bindingRevision: 2 })
    expect((await service.cards('en'))[1]).toMatchObject({ projectId: null, projectName: 'General' })
  } finally { await new Promise(resolve => server.close(resolve)) }
})

it('lists a project\'s plugins with its bindings and saves validated parameters', async () => {
  const store = createMemoryKnowledgeBaseProjectStore({ spaces: [] })
  const service = createKnowledgeBaseProjectService({ store, listCards: async () => [] })
  const saved = new Map()
  const plugins = {
    catalog: () => [{ id: 'project-board', name: '项目看板', projectParams: { appToken: { type: 'string' } }, available: true }],
    list: async id => [...saved.values()].filter(b => b.projectId === id),
    set: async (projectId, pluginId, params, enabled) => {
      if (typeof params?.appToken !== 'string') throw Object.assign(new Error('参数无效'), { statusCode: 400 })
      saved.set(`${projectId}/${pluginId}`, { projectId, pluginId, params, enabled }); return { pluginId, params, enabled }
    },
  }
  const app = express(); app.use(express.json()); registerKnowledgeBaseProjectRoutes(app, { service, plugins })
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve))
  const request = async (path, method = 'GET', body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    return { status: response.status, data: await response.json() }
  }
  try {
    const p = (await request('/kb-projects', 'POST', { name: '示例咖啡试点', client: '示例咖啡' })).data.project
    expect((await request(`/kb-projects/${p.id}/plugins`)).data.plugins).toEqual([expect.objectContaining({ id: 'project-board', binding: null })])
    expect((await request(`/kb-projects/${p.id}/plugins/project-board`, 'PUT', { params: { appToken: 'base' }, enabled: true })).status).toBe(200)
    expect((await request(`/kb-projects/${p.id}/plugins`)).data.plugins[0].binding).toEqual({ params: { appToken: 'base' }, enabled: true })
    // An error of a module from before (words, no code) keeps its words; the code falls back to PROJECT_ERROR.
    expect(await request(`/kb-projects/${p.id}/plugins/project-board`, 'PUT', { params: {}, enabled: true })).toEqual({ status: 400, data: { error: '参数无效', code: 'PROJECT_ERROR' } })
    expect((await request(`/kb-projects/${p.id}/plugins/project-board`, 'PUT', { params: { appToken: 'x' }, enabled: true, extra: 1 })).status).toBe(400)
    expect(await request(`/kb-projects/${p.id}/plugins/unknown`, 'PUT', { params: {}, enabled: true })).toEqual({ status: 404, data: { error: "There's no such plugin.", code: 'PROJECT_PLUGIN_NOT_FOUND' } })
    expect((await request('/kb-projects/missing/plugins')).status).toBe(404)
  } finally { server.close() }
})

it('lists and opens what was filed under 沉淀/ for a live project only', async () => {
  const store = createMemoryKnowledgeBaseProjectStore()
  const service = createKnowledgeBaseProjectService({ store, listCards: async () => [] })
  const seen = []
  const notes = {
    list: async project => { seen.push(['list', project.name]); return { entries: [{ uri: 'u1', title: '纪要' }], truncated: false } },
    read: async (project, uri) => { seen.push(['read', project.name, uri]); return { uri, content: '正文' } },
    remove: async (project, uri) => { seen.push(['remove', project.name, uri]) },
    classify: async (project, uri, kind) => { seen.push(['classify', project.name, uri, kind]); return { uri, kind } },
  }
  const owned = new Map()
  const app = express(); app.use(express.json()); registerKnowledgeBaseProjectRoutes(app, { service, notes, ownSpaces: async req => new Set(owned.get(req.headers['x-test-viewer']) ?? []) })
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve))
  // A management page that shows Chinese, unless a test says otherwise.
  const get = async (path, headers = {}) => { const r = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, { headers: { 'X-Dazi-Lang': 'zh-CN', ...headers } }); return { status: r.status, body: await r.json() } }
  try {
    const project = await store.create({ name: '示例居住公寓', client: '示例居住' })
    expect((await get(`/kb-projects/${project.id}/notes`)).body).toEqual({ entries: [{ uri: 'u1', title: '纪要' }], truncated: false })
    expect((await get(`/kb-projects/${project.id}/notes/read?uri=${encodeURIComponent('viking://x/沉淀/2026-11-06_纪要')}`)).body).toEqual({ uri: 'viking://x/沉淀/2026-11-06_纪要', content: '正文' })
    expect(seen).toEqual([['list', '示例居住公寓'], ['read', '示例居住公寓', 'viking://x/沉淀/2026-11-06_纪要']])
    expect((await get('/kb-projects/missing/notes')).status).toBe(404)
    const del = async (id, body) => { const r = await fetch(`http://127.0.0.1:${server.address().port}/api/kb-projects/${id}/notes`, { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() } }
    expect(await del(project.id, { uri: 'viking://x/沉淀/2026-11-06_纪要' })).toEqual({ status: 200, body: { removed: 'viking://x/沉淀/2026-11-06_纪要' } })
    expect(seen.at(-1)).toEqual(['remove', '示例居住公寓', 'viking://x/沉淀/2026-11-06_纪要'])
    expect((await del(project.id, {})).status).toBe(400)
    expect((await del('missing', { uri: 'viking://x/沉淀/2026-11-06_纪要' })).status).toBe(404)
    expect(seen.filter(([action]) => action === 'remove')).toHaveLength(1)
    const patch = async (id, body) => { const r = await fetch(`http://127.0.0.1:${server.address().port}/api/kb-projects/${id}/notes`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() } }
    expect(await patch(project.id, { uri: 'viking://x/沉淀/2026-11-06_纪要', kind: '会议纪要' })).toEqual({ status: 200, body: { uri: 'viking://x/沉淀/2026-11-06_纪要', kind: '会议纪要' } })
    expect(seen.at(-1)).toEqual(['classify', '示例居住公寓', 'viking://x/沉淀/2026-11-06_纪要', '会议纪要'])
    expect((await patch(project.id, { kind: '会议纪要' })).status).toBe(400)
    expect((await patch('missing', { uri: 'u', kind: '会议纪要' })).status).toBe(404)
    // A personal space is not managed from these pages, even by its id.
    const own = await store.create({ name: '某人的个人空间', client: '个人空间' })
    const before = seen.length
    expect((await get(`/kb-projects/${own.id}/notes`)).status).toBe(403)
    expect((await get(`/kb-projects/${own.id}/notes/read?uri=x`)).status).toBe(403)
    expect((await del(own.id, { uri: 'viking://x/沉淀/2026-11-06_纪要' })).status).toBe(403)
    expect((await patch(own.id, { uri: 'viking://x/沉淀/2026-11-06_纪要', kind: '会议纪要' })).status).toBe(403)
    expect(seen).toHaveLength(before)
    // Its owner, signed in as the same person, opens it and finds it in their own list; nobody else does.
    owned.set('zhao', [own.id])
    const asZhao = { 'X-Test-Viewer': 'zhao' }, asBoss = { 'X-Test-Viewer': 'boss' }
    expect((await get(`/kb-projects/${own.id}/notes`, asZhao)).status).toBe(200)
    expect((await get(`/kb-projects/${own.id}/notes`, asBoss)).status).toBe(403)
    expect((await get('/kb-projects', asZhao)).body.projects.map(p => p.name)).toContain('某人的个人空间')
    expect((await get('/kb-projects', asBoss)).body.projects.map(p => p.name)).not.toContain('某人的个人空间')
    expect((await get('/kb-projects')).body.projects.map(p => p.name)).not.toContain('某人的个人空间')
    // Its owner reading in English sees it named in English; the name it was made with is kept.
    expect((await get('/kb-projects', { ...asZhao, 'X-Dazi-Lang': 'en' })).body.projects.map(p => p.name)).toContain("某人's personal space")
    expect((await store.get(own.id)).name).toBe('某人的个人空间')
    expect(await get(`/kb-projects/${own.id}/notes`, { ...asBoss, 'X-Dazi-Lang': 'en' })).toEqual({ status: 403, body: { error: 'Only its owner can see a personal space.', code: 'PROJECT_PERSONAL_SPACE' } })
  } finally { await new Promise(resolve => server.close(resolve)) }
})

it('lists each project with how many entries it holds once counted, and keeps the last count when the store fails', async () => {
  const store = createMemoryKnowledgeBaseProjectStore()
  const a = await store.create({ name: '示例居住公寓', client: '示例居住' }), b = await store.create({ name: '新项目', client: '客户乙' })
  let fail = false
  const counts = createNoteCounts({ projects: () => store.listProjects(), count: async project => { if (fail) throw new Error('ov down'); return project.id === a.id ? 12 : 0 }, log: () => {} })
  const service = createKnowledgeBaseProjectService({ store, listCards: async () => [], noteCount: counts.get })
  const of = async () => Object.fromEntries((await service.list()).projects.map(p => [p.id, p.noteCount]))
  expect(await of()).toEqual({ general: null, [a.id]: null, [b.id]: null })
  await counts.refresh()
  expect(await of()).toEqual({ general: null, [a.id]: 12, [b.id]: 0 })
  fail = true
  await counts.refresh()
  expect(await of()).toMatchObject({ [a.id]: 12 })
})

it('edits the topic switch with the project revision and keeps the override across ordinary edits', async t => {
  const store = createMemoryKnowledgeBaseProjectStore(), service = createKnowledgeBaseProjectService({ store, listCards: async () => [] })
  const p = await store.create({ name: 'Company', client: '示例公司' })
  const app = express()
  app.use(express.json())
  registerKnowledgeBaseProjectRoutes(app, { service })
  const server = app.listen(0, '127.0.0.1')
  await new Promise(resolve => server.once('listening', resolve))
  t.onTestFinished(() => server.close())
  const patch = body => fetch(`http://127.0.0.1:${server.address().port}/api/kb-projects/${p.id}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  expect(topicDirsEnabled(p)).toBe(true)
  expect((await patch({ allowTopicDirs: 'false', expectedRevision: 1 })).status).toBe(400)
  expect((await (await patch({ allowTopicDirs: false, description: '专题测试', expectedRevision: 1 })).json()).project).toMatchObject({ allowTopicDirs: false, revision: 2 })
  expect((await patch({ allowTopicDirs: true, expectedRevision: 1 })).status).toBe(409)
  expect((await patch({ description: '修改说明', expectedRevision: 2 })).status).toBe(200)
  expect(topicDirsEnabled(await store.get(p.id))).toBe(false)
})

it('notifies onProjectRenamed only when a project name actually changes, and keeps the rename successful if sync fails', async t => {
  const store = createMemoryKnowledgeBaseProjectStore(), service = createKnowledgeBaseProjectService({ store, listCards: async () => [] })
  const p = await store.create({ name: '示例平台', client: '示例' })
  const calls = []
  let failNext = false
  const app = express()
  app.use(express.json())
  const onProjectRenamed = async (id, oldName, newName) => {
    calls.push([id, oldName, newName])
    if (failNext) throw new Error('sync boom')
  }
  registerKnowledgeBaseProjectRoutes(app, { service, onProjectRenamed })
  const server = app.listen(0, '127.0.0.1')
  await new Promise(resolve => server.once('listening', resolve))
  t.onTestFinished(() => server.close())
  const patch = body => fetch(`http://127.0.0.1:${server.address().port}/api/kb-projects/${p.id}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  // 只改说明不触发改名同步
  expect((await patch({ description: '只改说明', expectedRevision: 1 })).status).toBe(200)
  expect(calls).toEqual([])
  // 改项目名触发同步
  expect((await patch({ name: '示例千问kos', expectedRevision: 2 })).status).toBe(200)
  expect(calls).toEqual([[p.id, '示例平台', '示例千问kos']])
  // 带 allowTopicDirs 一并改名也会触发同步
  expect((await patch({ allowTopicDirs: false, name: '示例千问专题', expectedRevision: 3 })).status).toBe(200)
  expect(calls).toEqual([[p.id, '示例平台', '示例千问kos'], [p.id, '示例千问kos', '示例千问专题']])
  // 即使群名同步失败，项目改名本身仍返回成功
  failNext = true
  expect((await patch({ name: '示例千问二期', expectedRevision: 4 })).status).toBe(200)
  expect(calls).toEqual([[p.id, '示例平台', '示例千问kos'], [p.id, '示例千问kos', '示例千问专题'], [p.id, '示例千问专题', '示例千问二期']])
})
