// @vitest-environment node
import { it, expect } from 'vitest'
import express from 'express'
import { createMemoryKnowledgeBaseProjectStore, bindingProjectIds } from '../server/knowledge-base-project-store.mjs'
import { createKnowledgeBaseProjectService, registerKnowledgeBaseProjectRoutes } from '../server/knowledge-base-projects.mjs'
import { createKnowledgeBaseProjectAccess, projectIdentityHash } from '../server/knowledge-base-project-access.mjs'

async function fixture() {
  const config = { openvikingUrl: 'https://storage.example' }
  const cards = [{ spaceId: 'a', name: '共享库', status: 'imported', resourceCheck: 'exists' }]
  const store = createMemoryKnowledgeBaseProjectStore({ spaces: cards, identityHash: projectIdentityHash(config) })
  const p = await store.create({ name: 'A项目' }), q = await store.create({ name: 'B项目' })
  const service = createKnowledgeBaseProjectService({ store, listCards: async () => cards })
  const access = createKnowledgeBaseProjectAccess({ store, getConfig: async () => config, getSigningSecret: async () => 'test', listSources: async () => [{ id: 'source-a', spaceId: 'a', state: 'ready', targetUri: 'viking://resources/a' }], checkResource: async () => true })
  return { store, p, q, service, access }
}
it('shares a library between projects and removes only the selected relationship, including deletion', async () => {
  const { store, p, q, service } = await fixture()
  expect(bindingProjectIds({ projectId: p.id })).toEqual([p.id])
  await store.bind({ spaceId: 'a', projectIds: [p.id, q.id], expectedRevision: 0 })
  const list = await service.list()
  expect(list.spaces).toHaveLength(1)
  expect(new Set(list.spaces[0].projectIds)).toEqual(new Set([p.id, q.id]))
  expect(list.projects.map(p => p.count)).toEqual([0, 1, 1])
  await expect(store.bind({ spaceId: 'a', projectIds: [q.id], expectedRevision: 0 })).rejects.toMatchObject({ statusCode: 409 })
  await store.remove(p.id, 1)
  expect((await store.snapshot()).bindings[0]).toMatchObject({ projectIds: [q.id], revision: 2 })
  expect((await service.list()).projects.map(p => p.count)).toEqual([0, 1])
  await store.bind({ spaceId: 'a', projectIds: [], expectedRevision: 2 })
  expect((await service.list()).projects.map(p => p.count)).toEqual([1, 0])
})
it('grants both project skills live access but revokes read/write access only for the removed project', async () => {
  const { store, p, q, access } = await fixture()
  await store.bind({ spaceId: 'a', projectIds: [p.id, q.id], expectedRevision: 0 })
  const authP = `Bearer ${await access.issue(p.id)}`, authQ = `Bearer ${await access.issue(q.id)}`
  const scopeP = await access.resolve(p.id, authP), scopeQ = await access.resolve(q.id, authQ)
  expect(access.requireMember(scopeP, 'a').readable).toBe(true)
  expect(access.requireMember(scopeQ, 'a').readable).toBe(true)
  expect((await access.resolve('general', null, { management: true })).members).toEqual([])
  await store.bind({ spaceId: 'a', projectIds: [q.id], expectedRevision: 1 })
  await expect(access.assertCurrent(scopeP)).rejects.toMatchObject({ statusCode: 409 })
  await expect(access.guardTarget(scopeP, 'a')).rejects.toMatchObject({ statusCode: 409 })
  expect((await access.resolve(p.id, authP)).members).toEqual([])
  const currentQ = await access.resolve(q.id, authQ)
  expect(access.requireMember(currentQ, 'a').writable).toBe(true)
  await access.guardTarget(currentQ, 'a')
  await store.remove(p.id, 1)
  expect((await access.resolve(q.id, authQ)).members).toHaveLength(1)
})
it('validates multi-selection HTTP input atomically and retains membership on invalid requests', async () => {
  const { store, p, q, service } = await fixture()
  const app = express(); app.use(express.json()); registerKnowledgeBaseProjectRoutes(app, { service })
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve))
  const put = body => fetch(`http://127.0.0.1:${server.address().port}/api/project-libraries/a/project`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  try {
    expect((await put({ projectIds: [p.id, q.id], expectedRevision: 0 })).status).toBe(200)
    for (const body of [{ projectIds: null }, { projectIds: [p.id, p.id] }, { projectIds: ['general'] }, { projectIds: [p.id, 'missing'] }, { projectIds: [], projectId: null }]) {
      expect((await put({ ...body, expectedRevision: 1 })).status).toBeGreaterThanOrEqual(400)
      expect((await store.snapshot()).bindings[0].projectIds).toHaveLength(2)
    }
    expect((await put({ projectIds: [q.id], expectedRevision: 1 })).status).toBe(200)
    expect((await service.cards())[0].projectIds).toEqual([q.id])
  } finally { await new Promise(resolve => server.close(resolve)) }
})
