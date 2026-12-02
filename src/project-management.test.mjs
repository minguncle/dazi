// @vitest-environment node
import { it, expect, vi } from 'vitest'
import express from 'express'
import { createMemoryKnowledgeBaseProjectStore } from '../server/knowledge-base-project-store.mjs'
import { createKnowledgeBaseProjectService, registerKnowledgeBaseProjectRoutes } from '../server/knowledge-base-projects.mjs'

it('keeps project management available during catalogue failures', async () => {
  const store = createMemoryKnowledgeBaseProjectStore()
  const unavailable = vi.fn(async () => { throw new Error('upstream unavailable') })
  const service = createKnowledgeBaseProjectService({ store, ensureCatalogue: unavailable, listCards: unavailable })
  const app = express(); app.use(express.json()); registerKnowledgeBaseProjectRoutes(app, { service })
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve))
  async function request(path, method = 'GET', body) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })
    return { status: response.status, data: await response.json().catch(() => null) }
  }
  try {
    const p = (await request('/kb-projects', 'POST', { name: '验收项目', client: '某客户' })).data.project
    expect((await request('/projects')).status).toBe(200)
    expect(unavailable).not.toHaveBeenCalled()
    expect((await request(`/kb-projects/${p.id}`, 'DELETE', { expectedRevision: 1 })).status).toBe(200)
    expect((await request('/kb-projects')).status).toBe(503)
  } finally { await new Promise(resolve => server.close(resolve)) }
})
