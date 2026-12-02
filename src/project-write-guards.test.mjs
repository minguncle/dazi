import { expect, it, vi } from 'vitest'
import { createProjectContentWriter } from '../server/knowledge-base-project-content.mjs'
import { errorMessage } from '../server/i18n/index.mjs'

const source = { id: 'library', targetUri: 'viking://resources/project' }
const input = { kind: 'ov-add', title: 'Note', content: 'Text' }
const uri = source.targetUri + '/note'
it('records creation before checking continued access and never registers a revoked write', async () => {
  let revoked = false
  const saveMapping = vi.fn(), verifyContent = vi.fn()
  const addMarkdown = vi.fn(async () => { revoked = true; return { root_uri: uri } })
  const write = createProjectContentWriter({ addMarkdown, saveMapping, verifyContent })
  const config = {
    authorizationGuard: async () => { if (revoked) throw new Error('revoked') },
    onCreated: vi.fn(),
  }
  await expect(write(input, source, config)).rejects.toThrow('revoked')
  expect(config.onCreated).toHaveBeenCalledWith({title: 'Note', openviking: {state:'created', resourceUri: uri, targetUri: source.targetUri}})
  await expect(write(input, source, config)).rejects.toThrow('revoked')
  expect(addMarkdown).toHaveBeenCalledTimes(1)
  expect(saveMapping).not.toHaveBeenCalled()
  expect(verifyContent).not.toHaveBeenCalled()
})
it('registers and verifies only the created resource in the chosen library', async () => {
  const saveMapping = vi.fn(), verifyContent = vi.fn(), config = {}
  const addMarkdown = vi.fn().mockResolvedValueOnce({uri}).mockResolvedValueOnce({uri:'viking://resources/other'})
  const write = createProjectContentWriter({ addMarkdown, saveMapping, verifyContent })
  expect(await write(input, source, config)).toMatchObject({ openviking: { state: 'ready', resourceUri: uri } })
  expect(saveMapping).toHaveBeenCalledWith(source.id, expect.any(String), uri)
  expect(verifyContent).toHaveBeenCalledWith(uri, config)
  const refused = await write(input, source, config).catch(e => e)
  // Its words in Chinese for someone who reads Chinese (docs/i18n.md), and a code of its own.
  expect(refused).toMatchObject({ code: 'VIKING_RESOURCE_URI_INVALID' })
  expect(errorMessage(refused, 'zh-CN')).toContain('无效')
  expect(saveMapping).toHaveBeenCalledTimes(1)
})
