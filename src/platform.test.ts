import { expect, test } from 'vitest'
import { setLocale } from './admin/i18n'
import { createChatErrorMessage } from './admin/ov-platform/chat-error'
import { nextStoredSecretState, secretPlaceholder } from './admin/ov-platform/secret-state'
import { createOpenVikingError, normalizeOpenVikingUrl } from '../server/openviking.mjs'
import zhViking from '../server/i18n/locales/zh-CN/viking.json'
import { classifyRequiredUniqueIndex } from '../server/database-policy.mjs'
import { authorizeBoundSkill, createBoundSkillToken, resolvePlatformApiBaseUrl } from '../server/skill-service-auth.mjs'

// An OpenViking refusal's words in Chinese, from the dictionary its key is in (these take no params, docs/i18n.md).
const zhWords = (error: unknown) => (zhViking as Record<string, string>)[(error as { i18nKey?: string } | null)?.i18nKey ?? '']

test('normalizes a bare OpenViking host before requests build API URLs', () => {
  expect(normalizeOpenVikingUrl('edge.example.com:8443')).toBe('https://edge.example.com:8443')
  expect(normalizeOpenVikingUrl('http://localhost:1933/')).toBe('http://localhost:1933')
  let refused: unknown = null
  try { normalizeOpenVikingUrl('ftp://example.com') } catch (error) { refused = error }
  expect(refused).toMatchObject({ code: 'VIKING_URL_INVALID' })
  expect(zhWords(refused)).toContain('OpenViking 地址')
})


test('binds a Skill service token to one knowledge base and resolves the public gateway URL', () => {
  const token = createBoundSkillToken('server-secret', {
    spaceId: 'space-1', targetUri: 'viking://resources/知识库一',
  })
  expect(() => authorizeBoundSkill({
    authorization: `Bearer ${token}`,
    secret: 'server-secret',
    spaceId: 'space-1',
    targetUri: 'viking://resources/知识库一',
  })).not.toThrow()
  expect(() => authorizeBoundSkill({
    authorization: `Bearer ${token}`,
    secret: 'server-secret',
    spaceId: 'space-2',
    targetUri: 'viking://resources/知识库二',
  })).toThrow('不匹配')
  expect(resolvePlatformApiBaseUrl({
    referer: 'http://localhost:5173/#/ov-platform',
  })).toBe('http://localhost:5173/api/ov-platform')
  expect(resolvePlatformApiBaseUrl({
    configuredUrl: 'https://potluck.example/api/ov-platform/',
  })).toBe('https://potluck.example/api/ov-platform')
})


test('accepts an equivalent full-column unique index under a legacy name', () => {
  expect(classifyRequiredUniqueIndex([{
    indexName: 'legacy_target_unique', nonUnique: 0, seqInIndex: 1, columnName: 'target_uri', subPart: null,
  }], { indexName: 'uq_lark_sources_target_uri', column: 'target_uri' })).toEqual({
    status: 'satisfied', indexName: 'legacy_target_unique',
  })
})


test('does not treat a legacy prefix unique index as full-column uniqueness', () => {
  expect(classifyRequiredUniqueIndex([{
    indexName: 'legacy_target_prefix', nonUnique: 0, seqInIndex: 1, columnName: 'target_uri', subPart: 191,
  }], { indexName: 'uq_lark_sources_target_uri', column: 'target_uri' })).toEqual({ status: 'missing' })
})


test('reports a conflicting desired unique-index definition instead of adding over it', () => {
  const result = classifyRequiredUniqueIndex([
    { indexName: 'uq_lark_sources_target_uri', nonUnique: 0, seqInIndex: 1, columnName: 'target_uri', subPart: 191 },
  ], { indexName: 'uq_lark_sources_target_uri', column: 'target_uri' })

  expect(result.status).toBe('conflict')
  if (result.status !== 'conflict') throw new Error('expected an index-definition conflict')
  expect(result).toMatchObject({ indexName: 'uq_lark_sources_target_uri' })
  expect(result.definition).toContain('target_uri(191)')
})


test('reports wrong uniqueness and ordered composite columns in desired-index conflicts', () => {
  const result = classifyRequiredUniqueIndex([
    { indexName: 'uq_resources_space_id', nonUnique: 1, seqInIndex: 2, columnName: 'target_uri', subPart: null },
    { indexName: 'uq_resources_space_id', nonUnique: 1, seqInIndex: 1, columnName: 'space_id', subPart: null },
  ], { indexName: 'uq_resources_space_id', column: 'space_id' })

  expect(result).toEqual({
    status: 'conflict',
    indexName: 'uq_resources_space_id',
    definition: 'NON_UNIQUE (space_id, target_uri)',
  })
})


test('keeps a failed chat request visible as an assistant message', () => {
  setLocale('zh-CN')
  expect(createChatErrorMessage(new Error('模型服务超时'))).toEqual({
    role: 'assistant',
    content: '请求失败：模型服务超时，请检查配置后重试。',
    failed: true,
  })
})


test('shows that a redacted secret is still stored', () => {
  setLocale('zh-CN')
  expect(secretPlaceholder(true, '请输入 API Key')).toBe('已保存；留空保持不变，输入新值可替换')
})


test('keeps the stored indicator after saving a new secret', () => {
  expect(nextStoredSecretState(false, 'new-secret')).toBe(true)
})


test('reports an invalid remote OpenViking key explicitly', () => {
  const error = createOpenVikingError('UnauthenticatedError: Invalid API Key')
  expect(error).toMatchObject({ code: 'OV_UNAUTHORIZED' })
  expect(zhWords(error)).toBe('OpenViking API Key 无效，请重新填写远程服务的 User API Key。')
})
