// @vitest-environment node
// The example plugins shipped in server/plugins, each against a local fake of its upstream: how the request is built,
// what the project binding injects, that credentials never come back, how answers are trimmed, and how errors read.
import { afterEach, expect, test, vi } from 'vitest'
import express from 'express'
import { execFile, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createVaultPluginRegistry, maskPluginSecrets, prepareProjectPluginParams, validatePluginInput, validateProjectPluginParams } from '../server/vault-plugins.mjs'
import { createProjectContext } from '../server/context-api.mjs'
import { registerProjectSkillRoutes } from '../server/knowledge-base-project-skill-routes.mjs'
import { isolatedPotluckEnv } from './test/potluck-env.mjs'
import { PYTHON_CHILD_TIMEOUT_MS } from './test/python-timeouts.mjs'
import { copySkillScripts } from './test/skill-scripts.mjs'
import { errorMessage } from '../server/i18n/index.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const shipped = join(here, '../server/plugins')
const manifest = id => JSON.parse(readFileSync(join(shipped, `${id}.json`), 'utf8'))
const project = { id: '11111111-2222-4333-8444-555555555555', name: '项目', client: '客户' }
const scope = { project, config: {} }
const key = randomBytes(32), getKey = async () => key
const python = ['python3', 'python'].find(cmd => spawnSync(cmd, ['--version']).status === 0)
let logs
afterEach(() => logs?.mockRestore())

async function temp(t) {
  const parent = join(here, '../.codex_tmp/vault-plugin-tests')
  await mkdir(parent, { recursive: true })
  const dir = await mkdtemp(join(parent, 'examples-'))
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }))
  return dir
}
async function listen(t, app) {
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  t.onTestFinished(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }))
  return `http://127.0.0.1:${server.address().port}`
}
/** A registry over the shipped manifests (or edited copies), with one project's bindings. */
async function registry(t, { manifests = ['github-issues', 'open-meteo-weather', 'ics-calendar'].map(manifest), bindings = [], env = {} } = {}) {
  const dir = await temp(t)
  for (const item of manifests) await writeFile(join(dir, `${item.id}.json`), JSON.stringify(item))
  const plugins = createVaultPluginRegistry({ manifestsDir: dir, env, getKey, bindings: { list: async id => id === project.id ? bindings : [] } })
  return { plugins, dir, seal: (pluginId, params, previous) => prepareProjectPluginParams(pluginId, params, previous, { manifestsDir: dir, getKey }) }
}
const quiet = () => { logs = vi.spyOn(console, 'info').mockImplementation(() => {}); return logs }
// A refusal, to look at what it carries and at its words as someone reading Chinese is told them (docs/i18n.md).
const refusal = promise => promise.then(() => { throw new Error('not refused') }, error => error)
const zh = error => errorMessage(error, 'zh-CN')

test('the shipped examples load, are available without configuration, and say what each project must fill in', () => {
  expect(readdirSync(shipped).filter(file => file.endsWith('.json')).sort()).toEqual(['github-issues.json', 'ics-calendar.json', 'open-meteo-weather.json'])
  const catalog = createVaultPluginRegistry({ env: {} }).catalog()
  expect(catalog.map(p => [p.id, p.available])).toEqual([['github-issues', true], ['ics-calendar', true], ['open-meteo-weather', true]])
  const byId = Object.fromEntries(catalog.map(p => [p.id, p]))
  expect(byId['github-issues'].projectParams.token).toMatchObject({ type: 'string', secret: true, optional: true })
  expect(byId['ics-calendar'].projectParams.calendarUrl).toMatchObject({ type: 'string', secret: true })
  expect(byId['ics-calendar'].projectParams.calendarUrl.optional).toBeUndefined()
  expect(byId['open-meteo-weather'].projectParams).toMatchObject({ latitude: { type: 'number', minimum: -90, maximum: 90 }, timezone: { default: 'auto' } })
  // No example turns itself on: each needs a project's own values first.
  expect(catalog.every(p => p.autoEnable === false)).toBe(true)
  // Every example says what it reads, in English and in Chinese, each in its own words and none of the other's.
  for (const p of catalog) {
    expect(p.description).toBe(p.descriptionIn.en)
    expect(p.descriptionIn.en).toMatch(/^Read-only/)
    expect(p.descriptionIn['zh-CN']).toMatch(/^只读/)
    expect([p.descriptionIn.en, p.ownerIn.en].join(' ')).not.toMatch(/[一-鿿]/)
    expect(p.ownerIn).toEqual({ 'zh-CN': '搭伙示例插件', en: 'Potluck examples' })
  }
})

test('the examples\' words come in both languages: the management page gets the request\'s and every language\'s, an agent its person\'s', async () => {
  const registry = createVaultPluginRegistry({ env: {}, bindings: { list: async () => [{ pluginId: 'open-meteo-weather', params: { latitude: 31.23, longitude: 121.47 }, enabled: true }] } })
  const weather = locale => registry.catalog(locale).find(p => p.id === 'open-meteo-weather')
  expect(weather('zh-CN')).toMatchObject({ name: 'Open-Meteo 天气', owner: '搭伙示例插件', nameIn: { 'zh-CN': 'Open-Meteo 天气', en: 'Open-Meteo Weather' } })
  expect(weather('en')).toMatchObject({ name: 'Open-Meteo Weather', owner: 'Potluck examples' })
  // A parameter's title and description: in the request's language, and in every language beside.
  expect(weather('zh-CN').projectParams.latitude).toMatchObject({ type: 'number', title: '纬度', description: '项目所在地的纬度，如 31.23', titleIn: { 'zh-CN': '纬度', en: 'Latitude' }, descriptionIn: { en: "Latitude of the project's site, e.g. 31.23." } })
  // The GitHub example's name is the same in both: one string.
  expect(registry.catalog('zh-CN').find(p => p.id === 'github-issues')).toMatchObject({ name: 'GitHub Issues', nameIn: { 'zh-CN': 'GitHub Issues', en: 'GitHub Issues' } })
  // What an agent reads, in its person's language: the plugin, its tools and their inputs.
  const read = async locale => (await registry.capabilities({ project: { id: 'p1' }, principal: { id: 'u1', locale } }, [])).plugins.find(p => p.id === 'open-meteo-weather')
  const [inChinese, inEnglish] = [await read('zh-CN'), await read('en')]
  expect(inChinese.name).toBe('Open-Meteo 天气')
  expect(inChinese.tools.find(tool => tool.name === 'daily_forecast')).toMatchObject({ description: expect.stringMatching(/^按天预报/), input: { properties: { days: { description: '从今天起预报几天（1–16）' } } } })
  expect(inEnglish.tools.find(tool => tool.name === 'daily_forecast')).toMatchObject({ description: expect.stringMatching(/^Forecast by day/), input: { properties: { days: { description: 'Days from today (1-16).' } } } })
  expect(JSON.stringify(inEnglish)).not.toMatch(/"(?:name|description|title)":"[^"]*[一-鿿]/)
})

test('binding parameters are constrained: GitHub names, coordinates, time zones; the GitHub token may be left out', () => {
  const check = (id, params) => validateProjectPluginParams(id, params, shipped)
  expect(check('github-issues', { owner: 'octo-org', repo: 'hello.world' })).toEqual({ owner: 'octo-org', repo: 'hello.world' })
  for (const params of [{ owner: 'octo/evil', repo: 'x' }, { owner: '-octo', repo: 'x' }, { owner: 'octo', repo: '..' }, { owner: 'octo', repo: 'a/b' }, { owner: 'octo' }, { owner: 'octo', repo: 'x', extra: 1 }]) {
    expect(() => check('github-issues', params), JSON.stringify(params)).toThrow(expect.objectContaining({ statusCode: 400 }))
  }
  expect(check('open-meteo-weather', { latitude: '31.23', longitude: '121.47' })).toEqual({ latitude: 31.23, longitude: 121.47, timezone: 'auto' })
  for (const params of [{ latitude: 91, longitude: 0 }, { latitude: 0, longitude: -181 }, { latitude: 'north', longitude: 0 }, { latitude: 0, longitude: 0, timezone: 'Asia/Shanghai?x=1' }]) {
    expect(() => check('open-meteo-weather', params), JSON.stringify(params)).toThrow(expect.objectContaining({ statusCode: 400 }))
  }
  expect(() => check('ics-calendar', { timezone: 'UTC' })).toThrow(expect.objectContaining({ statusCode: 400, message: expect.stringContaining('calendarUrl') }))
})

test('schema keywords for text: minLength, maxLength and pattern, counted in characters', () => {
  const schema = { type: 'string', minLength: 2, maxLength: 3, pattern: '^[a-z😀]+$' }
  expect(validatePluginInput(schema, 'ab')).toBe('ab')
  expect(validatePluginInput(schema, 'a😀😀')).toBe('a😀😀')
  for (const value of ['a', 'abcd', 'AB']) expect(() => validatePluginInput(schema, value)).toThrow(expect.objectContaining({ statusCode: 400 }))
})

async function github(t, { bindingParams = { owner: 'octo', repo: 'demo' }, edit = m => m } = {}) {
  const app = express(), requests = []
  const issue = n => ({ number: n, title: `Issue ${n}`, state: 'open', node_id: 'I_kw', body: 'long body', reactions: { total_count: 2 }, author_association: 'MEMBER',
    user: { login: 'octocat', id: 1, avatar_url: 'https://avatars/x', email: 'octocat@example.org', html_url: 'https://github.com/octocat', site_admin: false },
    labels: [{ id: 9, node_id: 'L_kw', url: 'https://api/labels/bug', name: 'bug', color: 'd73a4a' }], assignees: [], comments: 1,
    created_at: '2026-11-01T00:00:00Z', updated_at: '2026-11-02T00:00:00Z', closed_at: null, html_url: `https://github.com/octo/demo/issues/${n}` })
  app.use((req, _res, next) => { requests.push({ path: req.path, query: { ...req.query }, authorization: req.headers.authorization, accept: req.headers.accept, agent: req.headers['user-agent'] }); next() })
  app.get('/repos/octo/demo/issues', (req, res) => res.json(Array.from({ length: Number(req.query.per_page) === 50 ? 55 : 2 }, (_x, i) => issue(i + 1))))
  app.get('/repos/octo/demo/issues/:number', (req, res) => req.params.number === '404' ? res.status(404).json({ message: 'Not Found', documentation_url: 'https://docs' }) : res.json(issue(Number(req.params.number))))
  app.get('/repos/octo/demo/pulls', (_req, res) => res.json([{ number: 7, title: 'Fix', state: 'open', draft: false, user: { login: 'dev', gravatar_id: '' },
    head: { ref: 'fix', sha: 'abc', repo: { full_name: 'dev/demo', private: false, owner: { login: 'dev' } } }, base: { ref: 'main', repo: { full_name: 'octo/demo' } },
    html_url: 'https://github.com/octo/demo/pull/7', diff_url: 'https://github.com/octo/demo/pull/7.diff', merged_at: null }]))
  app.get('/search/issues', (req, res) => req.query.q.includes('ratelimit')
    ? res.status(403).json({ message: 'API rate limit exceeded for 203.0.113.9.' })
    : res.json({ total_count: 1, incomplete_results: false, items: [issue(3)] }))
  const url = await listen(t, app)
  // ${GITHUB_API_URL:-https://api.github.com}: the environment points the example at another API (a test, or GitHub Enterprise).
  const env = { GITHUB_API_URL: url }
  const made = await registry(t, { manifests: [edit(manifest('github-issues'))], env })
  const params = await made.seal('github-issues', bindingParams)
  const ready = await registry(t, { manifests: [edit(manifest('github-issues'))], env, bindings: [{ pluginId: 'github-issues', params, enabled: true }] })
  return { ...ready, requests, params }
}

test('GitHub: requests are built from the binding, unauthenticated without a token, and the answer keeps only listed fields', async t => {
  const log = quiet(), { plugins, requests } = await github(t)
  const list = await plugins.call(scope, 'github-issues', 'list_issues', {})
  expect(requests[0]).toEqual({ path: '/repos/octo/demo/issues', query: { state: 'open', sort: 'updated', direction: 'desc', per_page: '20', page: '1' },
    authorization: undefined, accept: 'application/vnd.github+json', agent: 'potluck-plugin-github-issues' })
  expect(list).toMatchObject({ count: 2, truncated: false, source: { plugin: 'github-issues', tool: 'list_issues' } })
  // Top-level allowlist, and the noise and personal data inside nested objects dropped at every depth.
  expect(list.rows[0]).toEqual({ number: 1, title: 'Issue 1', state: 'open', user: { login: 'octocat', id: 1, html_url: 'https://github.com/octocat' },
    labels: [{ id: 9, name: 'bug', color: 'd73a4a' }], assignees: [], comments: 1, created_at: '2026-11-01T00:00:00Z', updated_at: '2026-11-02T00:00:00Z',
    closed_at: null, html_url: 'https://github.com/octo/demo/issues/1' })
  expect(JSON.stringify(list)).not.toMatch(/octocat@example|long body|avatars/)
  await plugins.call(scope, 'github-issues', 'list_issues', { state: 'closed', labels: 'bug,help wanted', page: 2, limit: 5 })
  expect(requests[1].query).toEqual({ state: 'closed', labels: 'bug,help wanted', sort: 'updated', direction: 'desc', per_page: '5', page: '2' })
  // At most maxRows (50) rows leave, and the answer says it was cut.
  expect(await plugins.call(scope, 'github-issues', 'list_issues', { limit: 50 })).toMatchObject({ count: 50, truncated: true })
  // The caller narrows further with fields.
  expect((await plugins.call(scope, 'github-issues', 'list_issues', { fields: 'number,labels.name' })).rows[0]).toEqual({ number: 1, labels: [{ name: 'bug' }] })
  const detail = await plugins.call(scope, 'github-issues', 'get_issue', { number: 12 })
  expect(requests.at(-1).path).toBe('/repos/octo/demo/issues/12')
  expect(detail.rows).toEqual([expect.objectContaining({ number: 12, body: 'long body' })])
  const pulls = await plugins.call(scope, 'github-issues', 'list_pulls', { state: 'all' })
  expect(pulls.rows[0]).toEqual({ number: 7, title: 'Fix', state: 'open', draft: false, user: { login: 'dev' }, head: { ref: 'fix', sha: 'abc' }, base: { ref: 'main' },
    html_url: 'https://github.com/octo/demo/pull/7', merged_at: null })
  expect(log.mock.calls.every(([line]) => JSON.parse(line).event === 'vault.plugin.call')).toBe(true)
})

test('GitHub: search is pinned to the bound repository; the binding cannot be overridden by the caller', async t => {
  quiet()
  const { plugins, requests } = await github(t)
  await plugins.call(scope, 'github-issues', 'search_issues', { query: 'login timeout label:bug' })
  expect(requests[0]).toMatchObject({ path: '/search/issues', query: { q: 'repo:octo/demo is:issue login timeout label:bug', per_page: '20', page: '1' } })
  await plugins.call(scope, 'github-issues', 'search_issues', { query: 'export', type: 'pr' })
  expect(requests[1].query.q).toBe('repo:octo/demo is:pr export')
  const before = requests.length
  for (const body of [{ query: 'repo:someone/private secrets' }, { query: 'x REPO:a/b' }, { query: 'org:acme' }, { query: 'user :octocat' }, { query: '' }, { query: 'x'.repeat(201) },
    { query: 'x', type: 'discussion' }, {}, { query: 'x', owner: 'someone' }, { query: 'x', repo: 'other' }]) {
    await expect(plugins.call(scope, 'github-issues', 'search_issues', body), JSON.stringify(body)).rejects.toMatchObject({ statusCode: 400 })
  }
  expect(requests).toHaveLength(before)
})

test('GitHub: a saved token is sent as a bearer header, never returned, masked when read, and can be cleared', async t => {
  const log = quiet()
  const { plugins, requests, params, seal } = await github(t, { bindingParams: { owner: 'octo', repo: 'demo', token: ' ghp_secretvalue ' } })
  expect(params.token).toEqual({ $secret: expect.any(String) })
  expect(JSON.stringify(params)).not.toContain('ghp_secretvalue')
  expect(maskPluginSecrets(params)).toEqual({ owner: 'octo', repo: 'demo', token: { $secret: true } })
  const result = await plugins.call(scope, 'github-issues', 'list_issues', {})
  expect(requests[0].authorization).toBe('Bearer ghp_secretvalue')
  expect(JSON.stringify(result)).not.toContain('ghp_secretvalue')
  expect(JSON.stringify((await plugins.capabilities(scope, {})).plugins)).not.toContain('ghp_')
  expect(JSON.stringify(log.mock.calls)).not.toContain('ghp_secretvalue')
  // Resubmitting keeps the token; null clears an optional one (the next requests go unauthenticated).
  expect(await seal('github-issues', { owner: 'octo', repo: 'demo', token: { $keep: true } }, params)).toEqual(params)
  expect(await seal('github-issues', { owner: 'octo', repo: 'demo', token: null }, params)).toEqual({ owner: 'octo', repo: 'demo' })
})

test('GitHub: upstream refusals keep GitHub\'s short reason and nothing else', async t => {
  quiet()
  const { plugins } = await github(t)
  const missing = await refusal(plugins.call(scope, 'github-issues', 'get_issue', { number: 404 }))
  expect(missing).toMatchObject({ statusCode: 404, code: 'PLUGIN_UPSTREAM_REFUSED' })
  expect(zh(missing)).toBe('插件上游拒绝请求（404）：Not Found')
  const limited = await refusal(plugins.call(scope, 'github-issues', 'search_issues', { query: 'ratelimit' }))
  expect(limited).toMatchObject({ statusCode: 502, code: 'PLUGIN_UPSTREAM_DENIED' })
  expect(zh(limited)).toBe('插件上游拒绝访问（403）：API rate limit exceeded for 203.0.113.9.；请检查项目插件的凭据、项目 ID，以及对方系统里的授权')
  expect(errorMessage(limited, 'en')).toBe("The plugin's upstream refused access (403): API rate limit exceeded for 203.0.113.9.; please check the project plugin's credentials and project ID, and the authorization in the other system.")
  await expect(plugins.call(scope, 'github-issues', 'get_issue', { number: 0 })).rejects.toMatchObject({ statusCode: 400 })
  // Unreachable upstream: the generic failure, without the address.
  const down = await registry(t, { manifests: [manifest('github-issues')], env: { GITHUB_API_URL: 'http://127.0.0.1:1' }, bindings: [{ pluginId: 'github-issues', params: { owner: 'octo', repo: 'demo' }, enabled: true }] })
  const down502 = await refusal(down.plugins.call(scope, 'github-issues', 'list_issues', {}))
  expect(down502).toMatchObject({ statusCode: 502, code: 'PLUGIN_UPSTREAM_FAILED' })
  expect(zh(down502)).toBe('插件上游请求失败')
})

async function weather(t, { maxRows, params = { latitude: 31.23, longitude: 121.47, timezone: 'auto' } } = {}) {
  const app = express(), requests = []
  app.get('/v1/forecast', (req, res) => {
    requests.push({ ...req.query, authorization: req.headers.authorization })
    if (req.query.latitude === '0') return res.status(400).json({ error: true, reason: 'Latitude must be in range of -90 to 90°.' })
    const n = Number(req.query.forecast_days || req.query.forecast_hours || 1)
    const columns = names => Object.fromEntries(names.split(',').map(name => [name, Array.from({ length: n }, (_x, i) => name === 'time' ? `2026-12-${String(i + 1).padStart(2, '0')}` : i)]))
    res.json({ latitude: 31.25, longitude: 121.5, elevation: 5, generationtime_ms: 0.1, timezone: 'Asia/Shanghai',
      ...(req.query.current ? { current: { time: '2026-12-01T12:00', interval: 900, latitude: 31.25, ...columns(req.query.current), temperature_2m: 12.3 } } : {}),
      ...(req.query.daily ? { daily_units: { temperature_2m_max: '°C' }, daily: columns(`time,${req.query.daily}`) } : {}),
      ...(req.query.hourly ? { hourly: columns(`time,${req.query.hourly}`) } : {}) })
  })
  const url = await listen(t, app), item = manifest('open-meteo-weather')
  if (maxRows) item.limits.maxRows = maxRows
  const made = await registry(t, { manifests: [item], env: { OPEN_METEO_URL: url }, bindings: [{ pluginId: 'open-meteo-weather', params, enabled: true }] })
  return { ...made, requests, url }
}

test('Open-Meteo: the project\'s location is injected, column answers become rows, and nothing beyond the listed fields leaves', async t => {
  quiet()
  const { plugins, requests } = await weather(t)
  const daily = await plugins.call(scope, 'open-meteo-weather', 'daily_forecast', { days: 3 })
  expect(requests[0]).toEqual({ latitude: '31.23', longitude: '121.47', timezone: 'auto', forecast_days: '3', temperature_unit: 'celsius', wind_speed_unit: 'kmh',
    daily: 'weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,precipitation_probability_max,wind_speed_10m_max,sunrise,sunset', authorization: undefined })
  expect(daily).toMatchObject({ count: 3, truncated: false })
  expect(daily.rows[0]).toEqual({ time: '2026-12-01', weather_code: 0, temperature_2m_max: 0, temperature_2m_min: 0, precipitation_sum: 0, precipitation_probability_max: 0, wind_speed_10m_max: 0, sunrise: 0, sunset: 0 })
  expect((await plugins.call(scope, 'open-meteo-weather', 'daily_forecast', { fields: 'time,temperature_2m_max' })).rows[6]).toEqual({ time: '2026-12-07', temperature_2m_max: 6 })
  // The location is the project's; neither the caller nor the answer touches it.
  const now = await plugins.call(scope, 'open-meteo-weather', 'current_weather', { temperatureUnit: 'fahrenheit' })
  expect(requests.at(-1)).toMatchObject({ temperature_unit: 'fahrenheit', current: expect.stringContaining('temperature_2m') })
  expect(now.rows).toEqual([expect.objectContaining({ time: '2026-12-01T12:00', temperature_2m: 12.3 })])
  expect(Object.keys(now.rows[0])).not.toEqual(expect.arrayContaining(['latitude']))
  expect(JSON.stringify(now)).not.toMatch(/31\.2|121\.4|interval/)
  for (const body of [{ latitude: 0 }, { days: 17 }, { days: 0 }, { temperatureUnit: 'kelvin' }]) {
    await expect(plugins.call(scope, 'open-meteo-weather', 'daily_forecast', body), JSON.stringify(body)).rejects.toMatchObject({ statusCode: 400 })
  }
})

test('Open-Meteo: hourly answers stop at maxRows, and the API\'s own reason comes through on a refusal', async t => {
  quiet()
  const { plugins } = await weather(t, { maxRows: 10 })
  expect(await plugins.call(scope, 'open-meteo-weather', 'hourly_forecast', { hours: 24 })).toMatchObject({ count: 10, truncated: true })
  await expect(plugins.call(scope, 'open-meteo-weather', 'hourly_forecast', { hours: 49 })).rejects.toMatchObject({ statusCode: 400 })
  // Open-Meteo answers { error: true, reason }: the text is the reason, not "true".
  const refused = await weather(t, { params: { latitude: 0, longitude: 0 } })
  const latitude = await refusal(refused.plugins.call(scope, 'open-meteo-weather', 'current_weather', {}))
  expect(latitude).toMatchObject({ statusCode: 422, code: 'PLUGIN_UPSTREAM_REFUSED' })
  expect(zh(latitude)).toBe('插件上游拒绝请求（400）：Latitude must be in range of -90 to 90°.')
})

test('environment fallbacks: ${NAME:-default} uses the default when unset, ${NAME} without one leaves the plugin unavailable', async t => {
  const item = manifest('open-meteo-weather')
  const unset = await registry(t, { manifests: [item] })
  expect(unset.plugins.catalog()[0]).toMatchObject({ available: true })
  const strict = await registry(t, { manifests: [{ ...item, adapter: { ...item.adapter, baseUrl: '${WEATHER_URL}' } }] })
  // Why it is off, in the language the management page asks in (English unless it says).
  expect(strict.plugins.catalog('zh-CN')[0]).toMatchObject({ available: false, reason: '缺少环境变量 WEATHER_URL' })
  expect(strict.plugins.catalog()[0]).toMatchObject({ available: false, reason: 'The environment variable WEATHER_URL is missing.' })
})

const calendarText = [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'X-WR-CALNAME:Project calendar',
  'BEGIN:VEVENT', 'UID:kickoff', 'SUMMARY:Kickoff', 'DTSTART;TZID=Asia/Shanghai:20261202T100000', 'DTEND;TZID=Asia/Shanghai:20261202T110000',
  'LOCATION:Room 1', 'ORGANIZER;CN=Wang Fang:mailto:fang@example.org', 'ATTENDEE;CN=Li Lei;PARTSTAT=ACCEPTED:mailto:lei@example.org', 'END:VEVENT',
  'BEGIN:VEVENT', 'UID:weekly', 'SUMMARY:Weekly review', 'DTSTART:20261130T010000Z', 'DURATION:PT1H', 'RRULE:FREQ=WEEKLY', 'END:VEVENT',
  'BEGIN:VEVENT', 'UID:later', 'SUMMARY:Retro', 'DTSTART;VALUE=DATE:20270115', 'END:VEVENT',
  'END:VCALENDAR', ''].join('\r\n')

async function calendar(t, { env = { POTLUCK_ICS_ALLOW_PRIVATE: '1' }, path = '/private/feed-secret-abc123.ics' } = {}) {
  const app = express(), requests = []
  app.get('/private/:file', (req, res) => { requests.push(req.params.file); req.params.file === 'gone.ics' ? res.status(404).send('<html>Not found</html>') : req.params.file === 'page.ics' ? res.type('html').send('<html>login</html>') : res.type('text/calendar').send(calendarText) })
  const url = await listen(t, app)
  const made = await registry(t, { manifests: [manifest('ics-calendar')], env })
  const params = await made.seal('ics-calendar', { calendarUrl: `${url}${path}`, timezone: 'Asia/Shanghai' })
  const ready = await registry(t, { manifests: [manifest('ics-calendar')], env, bindings: [{ pluginId: 'ics-calendar', params, enabled: true }] })
  return { ...ready, requests, params, url }
}

test('ICS: the feed address is a sealed credential; events come in the project\'s time zone without anyone\'s e-mail', async t => {
  const log = quiet(), { plugins, params, requests } = await calendar(t)
  expect(JSON.stringify(params)).not.toContain('feed-secret')
  expect(maskPluginSecrets(params)).toEqual({ calendarUrl: { $secret: true }, timezone: 'Asia/Shanghai' })
  const result = await plugins.call(scope, 'ics-calendar', 'list_events', { from: '2026-12-01', to: '2026-12-15' })
  expect(requests).toEqual(['feed-secret-abc123.ics'])
  expect(result).toMatchObject({ count: 3, truncated: false, metadata: { total: 3 }, source: { plugin: 'ics-calendar', tool: 'list_events' } })
  expect(result.rows[0]).toEqual({ uid: 'kickoff', summary: 'Kickoff', start: '2026-12-02T10:00:00+08:00', end: '2026-12-02T11:00:00+08:00', allDay: false,
    location: 'Room 1', organizer: { name: 'Wang Fang' }, attendees: [{ name: 'Li Lei', status: 'accepted' }] })
  expect(result.rows.slice(1).map(row => [row.summary, row.start])).toEqual([['Weekly review', '2026-12-07T09:00:00+08:00'], ['Weekly review', '2026-12-14T09:00:00+08:00']])
  const text = JSON.stringify(result) + JSON.stringify(log.mock.calls) + JSON.stringify(await plugins.capabilities(scope, {}))
  expect(text).not.toMatch(/feed-secret|@example\.org/)
  // limit and query narrow it; total still says how many matched.
  expect(await plugins.call(scope, 'ics-calendar', 'list_events', { from: '2026-12-01', to: '2027-02-01', limit: 2 })).toMatchObject({ count: 2, truncated: false, metadata: { total: 10 } })
  expect((await plugins.call(scope, 'ics-calendar', 'list_events', { from: '2026-12-01', to: '2027-02-01', query: 'retro' })).rows).toEqual([
    { uid: 'later', summary: 'Retro', start: '2027-01-15', end: '2027-01-16', allDay: true }])
})

test('ICS: arguments are checked before the feed is fetched, and failures never show the address', async t => {
  quiet()
  const { plugins, requests } = await calendar(t)
  for (const body of [{ from: 'next monday' }, { from: '2026-12-10', to: '2026-12-01' }, { from: '2026-01-01', to: '2027-06-01' }, { limit: 51 }, { calendarUrl: 'http://x' }, { timezone: 'UTC' }]) {
    await expect(plugins.call(scope, 'ics-calendar', 'list_events', body), JSON.stringify(body)).rejects.toMatchObject({ statusCode: 400 })
  }
  expect(requests).toEqual([])
  for (const [path, status, code, message] of [['/private/gone.ics', 404, 'PLUGIN_UPSTREAM_REFUSED', '插件上游拒绝请求（404）'], ['/private/page.ics', 502, 'PLUGIN_CALENDAR_INVALID', '订阅地址返回的不是 ICS 日历']]) {
    const broken = await calendar(t, { path })
    const error = await broken.plugins.call(scope, 'ics-calendar', 'list_events', {}).catch(e => e)
    expect(error).toMatchObject({ statusCode: status, code })
    expect(zh(error)).toBe(message)
    expect(error.message).not.toContain('127.0.0.1')
    expect(zh(error)).not.toContain('127.0.0.1')
  }
  // By default a feed on this server's own network is refused (the fake upstream is on 127.0.0.1).
  const guarded = await calendar(t, { env: {} })
  const guardedRefusal = await refusal(guarded.plugins.call(scope, 'ics-calendar', 'list_events', {}))
  expect(guardedRefusal).toMatchObject({ statusCode: 422, code: 'PLUGIN_CALENDAR_PRIVATE' })
  expect(zh(guardedRefusal)).toBe('日历订阅地址不能指向本机或内网')
  expect(guarded.requests).toEqual([])
})

// The path an agent takes: the project Skill's potluck.py lists the tools and calls one through the Skill API route.
test.skipIf(!python)('potluck.py tools and call reach the open-meteo example through the Skill API', async t => {
  quiet()
  const { plugins, requests } = await weather(t)
  const app = express(), access = {
    authenticate: async (_id, auth) => { if (auth !== 'Bearer project-token') throw Object.assign(new Error('凭证无效'), { statusCode: 401 }); return scope },
    resolve: async (id, auth) => access.authenticate(id, auth), assertCurrent: async () => {},
  }
  registerProjectSkillRoutes(app, { access, context: createProjectContext({ plugins, viking: async () => ({ resources: [] }) }) })
  const url = await listen(t, app), dir = await temp(t)
  await mkdir(join(dir, 'scripts'))
  await copySkillScripts(join(dir, 'scripts'), ['potluck.py'])
  await writeFile(join(dir, 'config.json'), JSON.stringify({ projectId: project.id, platformApiBaseUrl: `${url}/api`, credential: 'project-token' }))
  const run = async (...args) => (await promisify(execFile)(python, [join(dir, 'scripts/potluck.py'), ...args], { encoding: 'utf8', env: isolatedPotluckEnv(dir) })).stdout
  expect(await run('tools')).toContain('open-meteo-weather\tdaily_forecast\tOpen-Meteo Weather\t可用')
  const tool = JSON.parse(await run('tools', 'open-meteo-weather')).tools.find(item => item.name === 'daily_forecast')
  expect(tool.input.properties).toMatchObject({ days: { maximum: 16 }, fields: { type: 'string' } })
  const answer = JSON.parse(await run('call', 'open-meteo-weather.daily_forecast', '--arg', 'days=2', '--arg', 'fields=time,temperature_2m_max'))
  expect(answer).toMatchObject({ rows: [{ time: '2026-12-01', temperature_2m_max: 0 }, { time: '2026-12-02', temperature_2m_max: 1 }], count: 2, fields: { requested: ['time', 'temperature_2m_max'] } })
  expect(requests.at(-1)).toMatchObject({ latitude: '31.23', longitude: '121.47', forecast_days: '2' })
  await expect(run('call', 'open-meteo-weather.daily_forecast', '--arg', 'latitude=0')).rejects.toThrow()
  expect(requests).toHaveLength(1)
}, PYTHON_CHILD_TIMEOUT_MS)
