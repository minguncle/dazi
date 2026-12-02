// @vitest-environment node
// The management page's platform calls (server/platform-api.mjs, registered by application.mjs): refusals in the
// request's language with a stable code; what other parts throw without a status keeps its words, as the page showed them.
import { expect, it } from 'vitest'
import express from 'express'
import { registerPlatformApiRoutes } from '../server/platform-api.mjs'
import { appError } from '../server/i18n/index.mjs'

async function serve(t, { model = false, viking = null } = {}) {
  const app = express()
  app.use(express.json())
  const calls = []
  registerPlatformApiRoutes(app, {
    config: async () => ({ openvikingUrl: 'https://ov.example', userApiKey: 'user-key', modelProxyUrl: 'https://model.example', modelApiKey: 'model-key', modelName: 'm1' }),
    viking: viking ?? (async (_config, action, payload) => {
      calls.push([action, payload])
      return action === 'ls' ? [{ uri: 'viking://resources', name: 'root' }, { uri: 'viking://resources/a', name: 'a', isDir: true, modTime: 't1' }] : { done: action }
    }),
    resourceSettings: { get: async uri => ({ uri, intervalMinutes: 5 }), save: async (uri, minutes) => { calls.push(['save', uri, minutes]) } },
    chat: { libraries: async () => [{ id: 'l1' }], chat: async () => ({ answer: '好' }) },
    modelReady: () => model,
  })
  const server = await new Promise(resolve => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)) })
  t.onTestFinished(() => server.close())
  const origin = `http://127.0.0.1:${server.address().port}`
  const call = async (method, path, { body, headers = {} } = {}) => {
    const response = await fetch(origin + path, { method, headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    return { status: response.status, data: await response.json().catch(() => null) }
  }
  return { call, calls }
}

const refusals = [
  ['PUT', '/api/config', undefined, 409, 'PLATFORM_CONFIG_READ_ONLY', 'Change the deployment settings and restart the service.', '请修改部署配置后重启服务'],
  ['GET', '/api/resources/stat', undefined, 400, 'PLATFORM_RESOURCE_URI_INVALID', 'A valid resource URI is missing.', '缺少有效资源 URI'],
  ['GET', '/api/resources/content?uri=viking://elsewhere', undefined, 400, 'PLATFORM_RESOURCE_URI_INVALID', 'A valid resource URI is missing.', '缺少有效资源 URI'],
  ['POST', '/api/resources/find', { query: '  ' }, 400, 'PLATFORM_QUERY_MISSING', 'Please enter a search term.', '请输入检索词'],
  ['POST', '/api/resources/search', {}, 400, 'PLATFORM_QUERY_MISSING', 'Please enter a search term.', '请输入检索词'],
  ['GET', '/api/resource-settings', undefined, 400, 'PLATFORM_RESOURCE_URI_MISSING', 'The resource URI is missing.', '缺少资源 URI'],
  ['PUT', '/api/resource-settings', { uri: 'viking://resources/a', intervalMinutes: 0 }, 400, 'PLATFORM_RESOURCE_SETTINGS_INVALID', 'Please enter a valid resource URI and number of minutes.', '请输入有效的资源 URI 与分钟数'],
  ['POST', '/api/chat', { question: 'x' }, 503, 'PLATFORM_MODEL_UNAVAILABLE', "The model isn't enabled.", '模型未启用'],
]

it('refuses in the request\'s language, English by default, with a stable code', async t => {
  const { call, calls } = await serve(t)
  for (const [method, path, body, status, code, english, chinese] of refusals) {
    expect([path, await call(method, path, { body, headers: { 'Accept-Language': 'en' } })]).toEqual([path, { status, data: { error: english, code } }])
    expect([path, await call(method, path, { body, headers: { 'Accept-Language': 'zh-CN' } })]).toEqual([path, { status, data: { error: chinese, code } }])
    expect([path, (await call(method, path, { body })).data.error]).toEqual([path, english])
  }
  // Nothing refused was passed on.
  expect(calls).toEqual([])
})

it('answers what it always answered, and hides the keys', async t => {
  const { call, calls } = await serve(t, { model: true })
  expect((await call('GET', '/api/config')).data).toEqual({ config: { openvikingUrl: 'https://ov.example', userApiKey: '', modelProxyUrl: 'https://model.example', modelApiKey: '', modelName: 'm1', hasUserApiKey: true, hasModelApiKey: true } })
  expect((await call('GET', '/api/resources')).data).toEqual({ resources: [{ uri: 'viking://resources/a', name: 'a', isDir: true, updated: 't1' }] })
  expect((await call('PUT', '/api/resource-settings', { body: { uri: 'viking://resources/a', intervalMinutes: 30 } })).data).toEqual({ ok: true })
  expect((await call('POST', '/api/chat', { body: { question: 'x' } })).data).toEqual({ answer: '好' })
  expect(calls).toEqual([['ls', undefined], ['save', 'viking://resources/a', 30]])
})

it('what another part throws: its own words when it has no status, in the request\'s language when it is a coded error', async t => {
  const plain = await serve(t, { viking: async () => { throw new Error('OpenViking 连接失败（OV_CONNECTION），请检查服务地址和网络连接。') } })
  expect(await plain.call('GET', '/api/resources', { headers: { 'Accept-Language': 'en' } })).toEqual({ status: 400, data: { error: 'OpenViking 连接失败（OV_CONNECTION），请检查服务地址和网络连接。' } })
  const coded = await serve(t, { viking: async () => { throw appError('FILE_STORAGE_UNAVAILABLE', 503) } })
  expect(await coded.call('GET', '/api/resources', { headers: { 'Accept-Language': 'en' } })).toEqual({ status: 503, data: { error: "File storage isn't available right now.", code: 'FILE_STORAGE_UNAVAILABLE' } })
  expect(await coded.call('GET', '/api/resources', { headers: { 'X-Potluck-Lang': 'zh-CN' } })).toEqual({ status: 503, data: { error: '文件存储暂不可用', code: 'FILE_STORAGE_UNAVAILABLE' } })
})
