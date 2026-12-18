// @vitest-environment node
import { it, expect, vi } from 'vitest'
import { createProjectContentWriter } from '../server/knowledge-base-project-content.mjs'

it('pure OV add uses only the selected root and saves its mapping after a guarded creation', async () => {
  const order = [], source = { id: 'source-b', spaceId: 'b', targetUri: 'viking://resources/b' }
  const addMarkdown = vi.fn(async (_config, input) => { order.push('write'); return { root_uri: input.targetUri } })
  const saveMapping = vi.fn(async () => { order.push('mapping') })
  const content = createProjectContentWriter({ addMarkdown, saveMapping, verifyContent: async () => { order.push('verify') } })
  const result = await content({ kind: 'ov-add', title: '材料', content: '正文' }, source, { authorizationGuard: async () => { order.push('guard') }, onCreated: async () => { order.push('created') } })
  expect(order).toEqual(['guard', 'write', 'created', 'guard', 'mapping', 'verify', 'guard'])
  expect(addMarkdown.mock.calls[0][1]).toMatchObject({ parent: source.targetUri, content: '正文', tags: ['性质=AI加工'] })
  expect(saveMapping.mock.calls[0][0]).toBe('source-b')
  expect(saveMapping.mock.calls[0][2]).toBe(result.openviking.resourceUri)
  expect(result.openviking).toMatchObject({ state: 'ready', targetUri: source.targetUri })
  expect(result.openviking.resourceUri).toMatch(/^viking:\/\/resources\/b\/project-upload-/)
})

it('records a known creation but does not perform later mapping writes after revocation', async () => {
  let revoked = false
  const saveMapping = vi.fn(), onCreated = vi.fn(async () => { revoked = true })
  const content = createProjectContentWriter({ addMarkdown: async () => ({ root_uri: 'viking://resources/b/new' }), saveMapping })
  await expect(content({ kind: 'ov-add', title: '材料', content: '正文' }, { id: 'b', targetUri: 'viking://resources/b' }, { onCreated, authorizationGuard: async () => { if (revoked) throw new Error('revoked') } })).rejects.toThrow('revoked')
  expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({ openviking: expect.objectContaining({ resourceUri: 'viking://resources/b/new' }) }))
  expect(saveMapping).not.toHaveBeenCalled()
})
