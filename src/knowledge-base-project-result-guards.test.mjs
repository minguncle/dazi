// @vitest-environment node
import { it, expect, vi } from 'vitest'
import express from 'express'
import { registerProjectSkillRoutes } from '../server/knowledge-base-project-skill-routes.mjs'
import { createMemoryProjectOperationStore, createProjectOperations } from '../server/knowledge-base-project-operations.mjs'

it('does not disclose task results if access is revoked while awaiting them', async () => {
  let revoked = false
  const check = async () => { if (revoked) throw Object.assign(new Error('已失去项目授权'), { statusCode: 403 }); return scope }
  const member = { spaceId: 'a', readable: true, source: { id: 'a', state: 'ready', targetUri: 'viking://resources/a' } }
  const scope = { project: { id: 'p', name: '项目' }, identityHash: 'identity', members: [member], config: {} }
  const result = { resourceUri: 'viking://resources/a/secret-doc' }
  const finish = async () => { revoked = true; return result }
  const access = { authenticate: check, resolve: check, assertCurrent: check, guardTarget: check, requireMember: () => member }
  const operations = createProjectOperations(createMemoryProjectOperationStore())
  operations.get = finish
  const app = express()
  registerProjectSkillRoutes(app, { access, operations })
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/kb-projects/p/skill-api/tasks/task-id`, {
      method: 'GET',
      headers: { Authorization: 'Bearer valid', 'Content-Type': 'application/json' },
    })
    expect(response.status).toBe(403)
    expect(await response.text()).not.toContain('secret-')
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
})

it('replays an original partial creation even when the source is no longer readable', async () => {
  let readable = true
  const member = { spaceId: 'a', source: { id: 'a', state: 'ready', targetUri: 'viking://resources/a' } }
  const scope = { project: { id: 'p', name: '项目' }, identityHash: 'identity', members: [member], config: {} }
  const writeContent = vi.fn(async (_input, _source, config) => {
    await config.onCreated({ openviking: {resourceUri: 'viking://resources/a/document'} })
    readable = false
    throw new Error('OV unavailable')
  })
  const access = { authenticate: async () => scope, resolve: async () => scope, guardTarget: async () => {}, requireMember: (_scope, _id, options) => {
    if (!readable && !options?.forSync) throw Object.assign(new Error('不可用'), { statusCode: 403 })
    return member
  } }
  const app = express()
  registerProjectSkillRoutes(app, { access, operations: createProjectOperations(createMemoryProjectOperationStore()), writeContent })
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  const request = key => fetch(`http://127.0.0.1:${server.address().port}/api/kb-projects/p/skill-api/add-resource`, { method: 'POST', headers: { Authorization: 'Bearer valid', 'Content-Type': 'application/json' }, body: JSON.stringify({ spaceId: 'a', idempotencyKey: key, title: '文档', content: '正文' }) })
  try {
    expect(await (await request('original-key')).json()).toMatchObject({ state: 'partial' })
    expect(await (await request('original-key')).json()).toMatchObject({ state: 'partial', replayed: true })
    expect((await request('different-key')).status).toBe(403)
    expect(writeContent).toHaveBeenCalledTimes(1)
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
})
