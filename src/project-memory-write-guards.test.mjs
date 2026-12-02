// @vitest-environment node
import { it, expect, vi } from 'vitest'
import express from 'express'
import { registerProjectSkillRoutes } from '../server/knowledge-base-project-skill-routes.mjs'

it('checks permission again after awaiting the current cache revision', async () => {
  let revoked = false
  const authenticate = async () => { if (revoked) throw Object.assign(new Error('revoked'), { statusCode: 401 }); return { project: { id: 'p', name: '项目' }, identityHash: 'user' } }
  const save = vi.fn(), repo = { get: async () => { revoked = true; return { revision: 1 } }, save }
  const app = express(); registerProjectSkillRoutes(app, { access: { authenticate }, contextRepository: repo })
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/kb-projects/p/skill-api/contexts/c`, { method: 'PUT', headers: { Authorization: 'Bearer valid', 'Content-Type': 'application/json' }, body: JSON.stringify({ title: '缓存', purpose: '恢复', tags: ['标签'], summary: '摘要', content: '正文', labelsConfirmed: true, revision: 1 }) })
    expect(response.status).toBe(401); expect(save).not.toHaveBeenCalled()
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
})
