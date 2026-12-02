import { afterEach, expect, test, vi } from 'vitest'
import express from 'express'
import { createContextRepository, registerContextRoutes, registerScopedContextRoutes, validateContext } from '../server/context-cache.mjs'
import { authorizeBoundSkill, createBoundSkillToken } from '../server/skill-service-auth.mjs'
import { errorMessage } from '../server/i18n/index.mjs'
import { t } from './test/i18n.mjs'

// An error a call throws, as its code and its words in `locale` (an error's message is the default language's).
const refusal = (call, locale = 'zh-CN') => { try { call() } catch (error) { return { code: error.code, words: errorMessage(error, locale) } } return null }
const rejection = async (promise, locale = 'zh-CN') => promise.then(() => null, error => ({ code: error.code, words: errorMessage(error, locale) }))

const content = { title: '会话进度', project: '项目A', purpose: '恢复工作', tags: ['联调'], summary: '已经完成接口', content: '## 待办\n验证界面', labelsConfirmed: true }
const servers = []
afterEach(async () => { for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) } })

test('requires confirmed labels and rejects invalid or oversized context', () => {
  expect(refusal(() => validateContext({ ...content, labelsConfirmed: false }))).toEqual({ code: 'CACHE_LABELS_UNCONFIRMED', words: expect.stringContaining('询问用户') })
  expect(refusal(() => validateContext({ ...content, project: '' }))).toEqual({ code: 'CACHE_FIELD_INVALID', words: expect.stringContaining('所属项目') })
  expect(refusal(() => validateContext({ ...content, content: 'x'.repeat(500001) }))).toEqual({ code: 'CACHE_FIELD_INVALID', words: expect.stringContaining('上下文') })
  // The same refusals in English.
  expect(refusal(() => validateContext({ ...content, labelsConfirmed: false }), 'en')).toEqual({ code: 'CACHE_LABELS_UNCONFIRMED', words: 'Ask the user first and confirm the project, the purpose and the tags.' })
  expect(refusal(() => validateContext({ ...content, summary: ' ' }), 'en')).toEqual({ code: 'CACHE_FIELD_INVALID', words: t('en', 'admin.cache.field.summary', { max: 4000 }) })
  expect(validateContext({ ...content, tags: ['联调', '联调'], token: 'not-a-field' })).toEqual({ ...content, tags: ['联调'], labelsConfirmed: undefined, sessionRef: '' })
})

test('scoped cache endpoints reject cross-knowledge-base credentials and records', async () => {
  const repo = { list: vi.fn(async () => []), get: vi.fn(async (_id, spaceId) => spaceId === 'a' ? { ...content, spaceId, id: 'record' } : null), save: vi.fn(async (input, spaceId) => ({ ...input, id: 'record', spaceId })) }
  const app = express(); app.use(express.json())
  registerScopedContextRoutes(app, { repository: repo, base: '/api/project-libraries/:spaceId/context-caches', resolveScope: async req => { authorizeBoundSkill({ authorization: req.headers.authorization, secret: 'secret', spaceId: req.params.spaceId, targetUri: `viking://resources/${req.params.spaceId}` }); return req.params.spaceId } })
  const server = app.listen(0, '127.0.0.1'); servers.push(server)
  await new Promise(resolve => server.once('listening', resolve))
  const base = `http://127.0.0.1:${server.address().port}/api/project-libraries`
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${createBoundSkillToken('secret', { spaceId: 'a', targetUri: 'viking://resources/a' })}` }
  expect((await fetch(`${base}/b/context-caches`, { headers })).status).toBe(401)
  expect(repo.list).not.toHaveBeenCalled()
  await fetch(`${base}/a/context-caches?spaceId=b`, { headers })
  expect(repo.list).toHaveBeenCalledWith(expect.objectContaining({ spaceId: 'a' }))
  const saved = await fetch(`${base}/a/context-caches`, { method: 'POST', headers, body: JSON.stringify({ ...content, spaceId: 'b' }) })
  expect((await saved.json()).cache.spaceId).toBe('a')
  headers.Authorization = `Bearer ${createBoundSkillToken('secret', { spaceId: 'b', targetUri: 'viking://resources/b' })}`
  expect((await fetch(`${base}/b/context-caches/record`, { headers })).status).toBe(404)
})

test('repository isolates caches and protects against stale updates; deletion is recoverable', async () => {
  const query = vi.fn(async () => [{ affectedRows: 0 }])
  const repo = createContextRepository({ query })
  expect(await rejection(repo.save(content, 'a', 'id', 1))).toEqual({ code: 'CACHE_CONFLICT', words: expect.stringContaining('已被修改或删除') })
  expect(query.mock.calls[0][0]).toContain('space_id=? AND revision=? AND deleted_at IS NULL')
  query.mockResolvedValueOnce([{ affectedRows: 1 }])
  expect(await repo.remove('id', 'a')).toEqual({ removed: true, recoverable: true })
  expect(query.mock.calls[1][0]).toContain('SET deleted_at=')
})

test('the management routes say a missing cache or revision in the language of the request, with a code', async () => {
  const repo = { list: vi.fn(async () => []), get: vi.fn(async id => id === 'c1' ? { ...content, id: 'c1', spaceId: 'a' } : null), save: vi.fn(), remove: vi.fn() }
  const app = express(); app.use(express.json())
  registerContextRoutes(app, { repository: repo })
  const server = app.listen(0, '127.0.0.1'); servers.push(server)
  await new Promise(resolve => server.once('listening', resolve))
  const call = async (method, path, { body, language } = {}) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/context-caches${path}`, { method, headers: { 'Content-Type': 'application/json', ...(language ? { 'Accept-Language': language } : {}) }, body: body && JSON.stringify(body) })
    return { status: res.status, data: await res.json() }
  }
  expect(await call('GET', '/missing')).toEqual({ status: 404, data: { error: "There's no such cache.", code: 'CACHE_NOT_FOUND' } })
  expect(await call('GET', '/missing', { language: 'zh-CN' })).toEqual({ status: 404, data: { error: '缓存不存在', code: 'CACHE_NOT_FOUND' } })
  expect(await call('PUT', '/c1', { body: { ...content } })).toEqual({ status: 400, data: { error: t('en', 'admin.cache.revisionMissing'), code: 'CACHE_REVISION_MISSING' } })
  expect(await call('PUT', '/c1', { body: { ...content }, language: 'zh-CN' })).toEqual({ status: 400, data: { error: '缺少缓存版本，请重新读取', code: 'CACHE_REVISION_MISSING' } })
  expect(repo.save).not.toHaveBeenCalled()
})
