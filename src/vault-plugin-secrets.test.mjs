// @vitest-environment node
import { expect, test, vi } from 'vitest'
import express from 'express'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createVaultPluginRegistry, keepPluginParams, maskPluginSecrets, pluginHasSecrets, prepareProjectPluginParams } from '../server/vault-plugins.mjs'
import { setProjectPlugin } from '../server/knowledge-base-project-store.mjs'
import { defaultPluginKeyFile } from '../server/plugin-secrets.mjs'
import { errorMessage } from '../server/i18n/index.mjs'

const setFixturePlugin = (pool, project, plugin, params, enabled) =>
  setProjectPlugin(pool, project, plugin, params, enabled, join(here, 'fixtures/plugin-manifests'))
const here = dirname(fileURLToPath(import.meta.url))
const metrics = JSON.parse(readFileSync(join(here, './fixtures/plugin-manifests/sample-metrics.json'), 'utf8'))
const project = { id: '11111111-2222-4333-8444-555555555555', name: '项目', client: '客户' }
const scope = { project, config: {} }
const key = randomBytes(32), getKey = async () => key
// A refusal, to look at what it carries and at its words as someone reading Chinese is told them (docs/i18n.md).
const refusal = promise => promise.then(() => { throw new Error('not refused') }, error => error)

async function manifests(t, list = [metrics]) {
  const parent = join(here, '../.codex_tmp/vault-plugin-tests')
  await mkdir(parent, { recursive: true })
  const dir = await mkdtemp(join(parent, 'secrets-'))
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }))
  for (const manifest of list) await writeFile(join(dir, `${manifest.id}.json`), JSON.stringify(manifest))
  return dir
}

async function upstream(t, handler) {
  const app = express(), requests = []
  app.use('/read', (req, res) => { requests.push({ path: req.path.slice(1), key: req.headers['x-api-key'], query: req.query }); handler(req, res) })
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  t.onTestFinished(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }))
  return { base: `http://127.0.0.1:${server.address().port}`, requests }
}

test('credentials are sealed before storage, masked in responses, and kept when left empty', async t => {
  const dir = await manifests(t), options = { manifestsDir: dir, getKey }
  expect(pluginHasSecrets('sample-metrics', dir)).toBe(true)
  const sealed = await prepareProjectPluginParams('sample-metrics', { projectId: 'p-1', apiKey: ' zyr_plain ' }, undefined, options)
  expect(sealed.projectId).toBe('p-1')
  expect(sealed.apiKey).toEqual({ $secret: expect.any(String) })
  expect(JSON.stringify(sealed)).not.toContain('zyr_plain')
  expect(maskPluginSecrets(sealed)).toEqual({ projectId: 'p-1', apiKey: { $secret: true } })
  // Resaving keeps the saved credential unless new text is given.
  // { $secret: true } is what a read returns in a credential's place: resubmitting it keeps the credential as well.
  for (const kept of [{ $keep: true }, { $secret: true }, '', undefined]) {
    const next = await prepareProjectPluginParams('sample-metrics', { projectId: 'p-2', ...(kept === undefined ? {} : { apiKey: kept }) }, sealed, options)
    expect(next).toEqual({ projectId: 'p-2', apiKey: sealed.apiKey })
  }
  // A stored binding resubmitted unchanged (switching it off from the system API) keeps the sealed credential.
  const resubmitted = keepPluginParams(sealed, { projectId: { type: 'string' }, apiKey: { type: 'string', secret: true } })
  expect(resubmitted).toEqual({ projectId: 'p-1', apiKey: { $keep: true } })
  expect(await prepareProjectPluginParams('sample-metrics', resubmitted, sealed, options)).toEqual(sealed)
  const replaced = await prepareProjectPluginParams('sample-metrics', { projectId: 'p-1', apiKey: 'zyr_new' }, sealed, options)
  expect(replaced.apiKey.$secret).not.toBe(sealed.apiKey.$secret)
  // Nothing to keep, malformed markers, and unknown fields are refused.
  for (const params of [{ projectId: 'p-1' }, { projectId: 'p-1', apiKey: { $keep: true } }, { projectId: 'p-1', apiKey: { $keep: true, extra: 1 } }, { projectId: 'p-1', apiKey: 3 }, { projectId: 'p-1', apiKey: 'k', extra: 1 }]) {
    await expect(prepareProjectPluginParams('sample-metrics', params, undefined, options)).rejects.toMatchObject({ statusCode: 400 })
  }
})

test('calls decrypt the chosen scope credential into the request header and never echo it', async t => {
  const dir = await manifests(t)
  const { base, requests } = await upstream(t, (req, res) => res.json({ notes: 3252, creator_count: 237, project_id: req.query.project_id, api_key_echo: 'x' }))
  const params = await prepareProjectPluginParams('sample-metrics', { scopes: [{ name: '样例项目', projectId: 'pa', apiKey: 'ka-secret' }, { name: '别的品牌', projectId: 'pb', apiKey: 'kb-secret' }] }, undefined, { manifestsDir: dir, getKey })
  const plugins = createVaultPluginRegistry({ manifestsDir: dir, env: { SAMPLE_METRICS_API_URL: base }, getKey, bindings: { list: async () => [{ pluginId: 'sample-metrics', params, enabled: true }] } })
  const log = vi.spyOn(console, 'info').mockImplementation(() => {})
  t.onTestFinished(() => log.mockRestore())
  const result = await plugins.call(scope, 'sample-metrics', 'get_overview', { scope: '别的品牌' })
  expect(requests).toEqual([{ path: 'overview', key: 'kb-secret', query: { project_id: 'pb' } }])
  expect(result).toMatchObject({ rows: [{ notes: 3252, creator_count: 237 }], source: { plugin: 'sample-metrics', scope: '别的品牌' } })
  const capabilities = JSON.stringify(await plugins.capabilities(scope, {}))
  for (const text of [JSON.stringify(result), capabilities, JSON.stringify(log.mock.calls)]) {
    expect(text).not.toMatch(/ka-secret|kb-secret/)
    expect(text).not.toContain(params.scopes[0].apiKey.$secret)
  }
  expect(capabilities).toContain('"scopes":["样例项目","别的品牌"]')
  // Resaving one scope with a kept credential keeps exactly that scope's ciphertext.
  const resaved = await prepareProjectPluginParams('sample-metrics', { scopes: [{ name: '样例项目', projectId: 'pa2', apiKey: { $keep: true } }, { name: '别的品牌', projectId: 'pb' }] }, params, { manifestsDir: dir, getKey })
  expect(resaved.scopes[0]).toEqual({ name: '样例项目', projectId: 'pa2', apiKey: params.scopes[0].apiKey })
  await expect(prepareProjectPluginParams('sample-metrics', { scopes: [{ name: '新范围', projectId: 'pc', apiKey: { $keep: true } }] }, params, { manifestsDir: dir, getKey })).rejects.toMatchObject({ statusCode: 400 })
  // A different server key cannot open the credential.
  const other = createVaultPluginRegistry({ manifestsDir: dir, env: { SAMPLE_METRICS_API_URL: base }, getKey: async () => randomBytes(32), bindings: { list: async () => [{ pluginId: 'sample-metrics', params, enabled: true }] } })
  const unreadable = await refusal(other.call(scope, 'sample-metrics', 'get_overview', { scope: '样例项目' }))
  expect(unreadable).toMatchObject({ statusCode: 503, code: 'PLUGIN_SECRET_UNREADABLE' })
  expect(errorMessage(unreadable, 'zh-CN')).toBe('插件凭据无法解密，请在项目插件设置里重新填写')
  expect(errorMessage(unreadable, 'en')).toBe("A plugin credential can't be decrypted. Please enter it again in the project's plugin settings.")
})

test('upstream rejections keep their status and short reason; auth failures point at the credential', async t => {
  const dir = await manifests(t)
  let reply = [409, { error: '正文已变化，请从头重读' }]
  const { base } = await upstream(t, (_req, res) => res.status(reply[0]).json(reply[1]))
  const params = await prepareProjectPluginParams('sample-metrics', { projectId: 'p-1', apiKey: 'k-secret' }, undefined, { manifestsDir: dir, getKey })
  const plugins = createVaultPluginRegistry({ manifestsDir: dir, env: { SAMPLE_METRICS_API_URL: base }, getKey, bindings: { list: async () => [{ pluginId: 'sample-metrics', params, enabled: true }] } })
  vi.spyOn(console, 'info').mockImplementation(() => {})
  const refused = await refusal(plugins.call(scope, 'sample-metrics', 'get_overview', {}))
  expect(refused).toMatchObject({ statusCode: 409, code: 'PLUGIN_UPSTREAM_REFUSED' })
  expect(errorMessage(refused, 'zh-CN')).toBe('插件上游拒绝请求（409）：正文已变化，请从头重读')
  // The upstream's own words go along as it said them, in either language.
  expect(errorMessage(refused, 'en')).toBe("The plugin's upstream refused the request (409): 正文已变化，请从头重读")
  reply = [401, { error: '需要项目专用只读凭据' }]
  const denied = await refusal(plugins.call(scope, 'sample-metrics', 'get_overview', {}))
  expect(denied).toMatchObject({ statusCode: 502, code: 'PLUGIN_UPSTREAM_DENIED' })
  expect(errorMessage(denied, 'zh-CN')).toBe('插件上游拒绝访问（401）：需要项目专用只读凭据；请检查项目插件的凭据、项目 ID，以及对方系统里的授权')
  reply = [500, { error: 'k-secret stack trace' }]
  const failed = await refusal(plugins.call(scope, 'sample-metrics', 'get_overview', {}))
  expect(failed).toMatchObject({ statusCode: 502, code: 'PLUGIN_UPSTREAM_FAILED' })
  expect(errorMessage(failed, 'zh-CN')).toBe('插件上游请求失败')
})

test('manifests may not default, echo or template credentials outside headers', async t => {
  const variants = [
    { ...structuredClone(metrics), id: 'with-default', projectParams: { ...metrics.projectParams, apiKey: { type: 'string', secret: true, default: 'x' } } },
    { ...structuredClone(metrics), id: 'secret-number', projectParams: { ...metrics.projectParams, apiKey: { type: 'integer', secret: true } } },
    { ...structuredClone(metrics), id: 'header-input', adapter: { ...metrics.adapter, headers: { 'X-Api-Key': '{{input.key}}' } } },
  ]
  const echo = structuredClone(metrics); echo.id = 'echo-secret'; echo.tools[0].output.scopeFields = ['apiKey']
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  t.onTestFinished(() => error.mockRestore())
  const dir = await manifests(t, [metrics, ...variants, echo])
  const plugins = createVaultPluginRegistry({ manifestsDir: dir, env: { SAMPLE_METRICS_API_URL: 'http://127.0.0.1:1' }, getKey })
  expect(plugins.catalog().map(plugin => plugin.id)).toEqual(['sample-metrics'])
  expect(plugins.catalog()[0].projectParams.apiKey).toMatchObject({ secret: true })
})

test('saving a credential plugin reads the previous binding and returns only a mask', async () => {
  const stored = { projectId: 'p-1', apiKey: { $secret: 'iv.tag.data' } }
  const pool = { query: vi.fn(async sql => sql.startsWith('SELECT params') ? [[{ params: JSON.stringify(stored) }]] : [[]]) }
  const binding = await setFixturePlugin(pool, project.id, 'sample-metrics', { projectId: 'p-2', apiKey: { $keep: true } }, true)
  expect(binding).toEqual({ pluginId: 'sample-metrics', params: { projectId: 'p-2', apiKey: { $secret: true } }, enabled: true })
  const insert = pool.query.mock.calls.find(([sql]) => sql.startsWith('INSERT'))
  expect(JSON.parse(insert[1][2])).toEqual({ projectId: 'p-2', apiKey: stored.apiKey })
  await expect(setFixturePlugin(pool, project.id, 'sample-metrics', { projectId: 'p-2', apiKey: { $keep: true } }, 'yes')).rejects.toMatchObject({ statusCode: 400 })
})

test('the plugin key can use a persistent file or the local default', () => {
  expect(defaultPluginKeyFile({ POTLUCK_PLUGIN_KEY_FILE: '/keys/plugin.key' })).toBe('/keys/plugin.key')
  expect(defaultPluginKeyFile({})).toBe(resolve('.codex_tmp/plugin-secrets.key'))
})
