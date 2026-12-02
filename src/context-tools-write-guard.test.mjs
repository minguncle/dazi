// @vitest-environment node
import { it, expect, vi } from 'vitest'
import express from 'express'
import { registerProjectSkillRoutes } from '../server/knowledge-base-project-skill-routes.mjs'
import { createKnowledgeBaseProjectAccess, projectIdentityHash } from '../server/knowledge-base-project-access.mjs'
import { createMemoryKnowledgeBaseProjectStore } from '../server/knowledge-base-project-store.mjs'
import { createMemoryIdentityStore } from '../server/identity-store.mjs'
import { createVaultPluginRegistry } from '../server/vault-plugins.mjs'
import { appError, errorMessage } from '../server/i18n/index.mjs'

// The real access check, identity store, route and plugin dispatch; only what the built-in tools finally do is a spy.
async function served(t) {
  const config = { openvikingUrl: 'https://storage.example' }
  const store = createMemoryKnowledgeBaseProjectStore({ spaces: [{ spaceId: 'a', name: 'A' }], identityHash: projectIdentityHash(config) })
  const project = await store.create({ name: '项目 A' })
  await store.bind({ spaceId: 'a', projectId: project.id, expectedRevision: 0 })
  const sources = [{ id: 'source-a', spaceId: 'a', state: 'ready', targetUri: 'viking://resources/a' }]
  const identity = createMemoryIdentityStore()
  const token = async (id, role) => {
    await identity.upsertUser({ id, name: id })
    // People who read Chinese (docs/i18n.md): a refusal to one of them is said in Chinese.
    await identity.setLocale(id, 'zh-CN')
    await identity.setMember(project.id, id, role, 'admin')
    return (await identity.createToken(id)).token
  }
  const credentials = {
    viewer: await token('u-viewer', 'viewer'),
    member: await token('u-member', 'member'),
    readOnlySystem: (await identity.createSystemClient({ name: '只读系统', readProjects: [project.id] })).key,
    writingSystem: (await identity.createSystemClient({ name: '可写系统', writeProjects: [project.id] })).key,
  }
  const access = createKnowledgeBaseProjectAccess({ store, identity, getConfig: async () => config, getSigningSecret: async () => 'test-signing-secret', listSources: async () => sources, checkResource: async () => true })
  credentials.project = await access.issue(project.id)
  const plugins = createVaultPluginRegistry()
  const written = vi.fn(async () => ({ uri: 'viking://resources/x.md' })), searched = vi.fn(async () => ({ resources: [] }))
  const context = { import: written, search: searched, browse: searched, read: searched, callTool: (scope, pluginId, toolName, input) => plugins.call(scope, pluginId, toolName, input, context) }
  const app = express()
  app.use(express.json())
  registerProjectSkillRoutes(app, { access, context })
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  t.onTestFinished(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) })
  // Asked in Chinese: refusals come in the language of the request (docs/i18n.md), with their code.
  const call = (credential, tool, body) => fetch(`http://127.0.0.1:${server.address().port}/api/kb-projects/${project.id}/skill-api/context/tools/vault-docs/${tool}`, { method: 'POST', headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json', 'Accept-Language': 'zh-CN' }, body: JSON.stringify(body) })
  return { credentials, call, written, searched }
}

const note = { title: '标题', content: '正文', type: '规范', author: '测试' }

it('a read-only member cannot write through the built-in import tool', async t => {
  const { credentials, call, written } = await served(t)
  const response = await call(credentials.viewer, 'import', note)
  expect(response.status).toBe(403)
  const body = await response.json()
  expect(body).toMatchObject({ code: 'PROJECT_READ_ONLY' })
  expect(body.error).toContain('只读成员')
  expect(written).not.toHaveBeenCalled()
})

it('a read-only system key cannot write through the built-in import tool', async t => {
  const { credentials, call, written } = await served(t)
  const response = await call(credentials.readOnlySystem, 'import', note)
  expect(response.status).toBe(403)
  // A system key has no language of its own: the refusal is in the request's, with its code.
  const body = await response.json()
  expect(body).toMatchObject({ code: 'SYSTEM_KEY_READ_ONLY' })
  expect(body.error).toContain('只读')
  expect(body.error).toBe(errorMessage(appError('SYSTEM_KEY_READ_ONLY', 403), 'zh-CN'))
  expect(written).not.toHaveBeenCalled()
})

it('members and writing system keys still import through the tool', async t => {
  const { credentials, call, written } = await served(t)
  expect((await call(credentials.member, 'import', note)).status).toBe(200)
  expect((await call(credentials.writingSystem, 'import', note)).status).toBe(200)
  expect((await call(credentials.project, 'import', note)).status).toBe(200)
  expect(written).toHaveBeenCalledTimes(3)
})

it('read-only callers still search through the tool', async t => {
  const { credentials, call, searched } = await served(t)
  expect((await call(credentials.viewer, 'search', { query: '审核规范' })).status).toBe(200)
  expect((await call(credentials.readOnlySystem, 'search', { query: '审核规范' })).status).toBe(200)
  expect((await call(credentials.viewer, 'browse', {})).status).toBe(200)
  expect((await call(credentials.viewer, 'read', { uri: 'viking://resources/x.md' })).status).toBe(200)
  expect(searched).toHaveBeenCalledTimes(4)
})

it('a read-only member reaches nothing else of the context through a tool name', async t => {
  const { credentials, call, written } = await served(t)
  for (const tool of ['Import', 'IMPORT', 'constructor', '__proto__', 'callTool', '不存在']) expect((await call(credentials.viewer, tool, note)).status, tool).toBe(403)
  expect(written).not.toHaveBeenCalled()
})
