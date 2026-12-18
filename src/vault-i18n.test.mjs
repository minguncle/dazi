// @vitest-environment node
// The Skill's command line in two languages (docs/i18n.md, "The command line"): which language it speaks and why,
// what it tells the server, `dazi.py lang`, the English help and errors, the MCP server's English tool descriptions,
// and the duty start said in either language. Every run here names its language; none depends on the machine's.
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import express from 'express'
import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createMemoryIdentityStore } from '../server/identity-store.mjs'
import { registerIdentityRoutes } from '../server/identity-routes.mjs'
import { isolatedDaziEnv } from './test/dazi-env.mjs'
import { PYTHON_CHILD_TIMEOUT_MS } from './test/python-timeouts.mjs'

vi.setConfig({ testTimeout: PYTHON_CHILD_TIMEOUT_MS * 2 })

const assets = join(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'skill-assets')
const vault = join(assets, 'dazi.py')
const python = process.platform === 'win32' ? 'python' : 'python3'
const zh = JSON.parse(readFileSync(join(assets, 'locales', 'zh-CN.json'), 'utf8'))
const en = JSON.parse(readFileSync(join(assets, 'locales', 'en.json'), 'utf8'))
// Han characters an English run may still print: values the command line reads (roles, targets, kinds), sample data
// and names glossed in English. Anything else in Chinese is a word left untranslated.
const KEPT = ['负责人', '成员', '只读', '部门', '公司', '不公开', '个人', '自己', '沉淀', '会议纪要', '逐字稿', '项目脉络',
  '收到', '敬礼', '无语', '规范', '条装', '产品', '场景', '日期', '已过期', '已迁移', '标准版', '客户', '示例咖啡', '代回', '转本人', '不做', '不用回']
// Only the import command and tool quote the protocol values verbatim.
const importHelp = text => text.replace(/\s+/g, ' ').replace(/(?:性质=)?AI加工|group chats \(群聊\)|emails \(邮件\)|original minutes \(会议纪要原文\)|Use 原料 for meeting minutes/g, '')
const hanLeft = text => [...new Set(String(text).match(/[一-鿿]+/g) ?? [])].filter(word => !KEPT.includes(word))
let home
const run = async (args, env = {}) => promisify(execFile)(python, ['-B', vault, ...args], { env: isolatedDaziEnv(home, { PYTHONIOENCODING: 'utf-8', ...env }), encoding: 'utf8' })

beforeEach(async () => { home = await mkdtemp(join(tmpdir(), 'dazi-i18n-')) })
afterEach(async () => { await rm(home, { recursive: true, force: true }) })

test('dazi.py --help speaks English with DAZI_LANG=en and Chinese with zh-CN, subcommands too', async () => {
  const english = (await run(['--help'], { DAZI_LANG: 'en' })).stdout
  expect(english).toContain(en['cli.help.description'])
  expect(english).toContain('Sign in with your Dazi account')
  expect(english).toContain('AI加工')
  expect(hanLeft(english.replace('AI加工', ''))).toEqual([])
  for (const command of ['send', 'message', 'inbox', 'duty-reply', 'group-send', 'decision-start', 'import', 'lang', 'listing']) {
    const help = (await run([command, '--help'], { DAZI_LANG: 'en' })).stdout
    if (command === 'import') expect(help).toContain('性质=AI加工')
    expect(hanLeft(command === 'import' ? importHelp(help) : help), command).toEqual([])
  }
  const chinese = (await run(['--help'], { DAZI_LANG: 'zh-CN' })).stdout
  expect(chinese).toContain('搭子项目上下文：检索、浏览、读取、标准名、导入')
  expect(chinese).toContain(zh['cli.help.lang'].slice(0, 12))
  // The command names and options are the same in both.
  const commands = text => text.match(/\{start,[^}]+\}/)?.[0]
  expect(commands(english)).toBe(commands(chinese))
})

test('an error is said in the language of the run; the exit code is the same', async () => {
  const fail = async env => run(['search', 'x'], env).then(() => { throw new Error('should fail') }, error => error)
  const english = await fail({ DAZI_LANG: 'en' }), chinese = await fail({ DAZI_LANG: 'zh-CN' })
  expect(english.stderr).toContain(en['cli.core.notLoggedIn'])
  expect(chinese.stderr).toContain('还没有登录：请运行 dazi.py login')
  expect(english.code).toBe(chinese.code)
})

test('dazi.py lang: DAZI_LANG, then the setting kept here, then the system, then English', async () => {
  const lang = async (args = [], env = {}) => JSON.parse((await run(['lang', ...args], { DAZI_LANG: '', LC_ALL: 'en_US.UTF-8', ...env })).stdout)
  expect(await lang()).toMatchObject({ setting: 'auto', locale: 'en', source: 'system' })
  expect(await lang([], { LC_ALL: 'zh_CN.UTF-8' })).toMatchObject({ setting: 'auto', locale: 'zh-CN', source: 'system' })
  // Not signed in: the choice is this machine's only, and it is said in the new language.
  const chosen = await lang(['zh-CN'])
  expect(chosen).toMatchObject({ setting: 'zh-CN', locale: 'zh-CN', source: 'setting' })
  expect(chosen).not.toHaveProperty('account')
  expect(chosen.note).toBe(zh['cli.lang.now'].replace('{language}', zh['cli.lang.name.zh-CN']))
  expect(JSON.parse(await readFile(join(home, 'settings.json'), 'utf8'))).toEqual({ lang: 'zh-CN' })
  expect(await lang()).toMatchObject({ setting: 'zh-CN', locale: 'zh-CN', source: 'setting' })
  // DAZI_LANG still comes first, and says so.
  const forced = await lang([], { DAZI_LANG: 'en' })
  expect(forced).toMatchObject({ setting: 'zh-CN', locale: 'en', source: 'env' })
  expect(forced.note).toContain('DAZI_LANG=en')
  // Any spelling of a language works; anything else is refused and changes nothing.
  expect(await lang(['EN_gb'])).toMatchObject({ setting: 'en', locale: 'en' })
  await expect(run(['lang', 'fr'], { DAZI_LANG: 'en' })).rejects.toMatchObject({ stderr: expect.stringContaining('zh-CN or en: fr') })
  expect(JSON.parse(await readFile(join(home, 'settings.json'), 'utf8'))).toEqual({ lang: 'en' })
  expect(await lang(['auto'])).toMatchObject({ setting: 'auto', source: 'system' })
})

async function server(t, { asked } = {}) {
  const store = createMemoryIdentityStore(), app = express()
  app.use((req, _res, next) => { asked?.push({ path: req.path, lang: req.get('x-dazi-lang') ?? null, accept: req.get('accept-language') ?? null }); next() })
  app.use(express.json())
  registerIdentityRoutes(app, { store, projects: async () => [], publicBase: req => `http://${req.get('host')}/api` })
  const listener = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  t.onTestFinished(() => listener.close())
  return { store, base: `http://127.0.0.1:${listener.address().port}/api` }
}

test('signed in, the account\'s setting is the one: /auth/me brings it here, dazi.py lang saves it with the account', async t => {
  const asked = []
  const { store, base } = await server(t, { asked })
  await store.upsertUser({ id: 'u1', name: 'Dana Lee' })
  await store.setLocale('u1', 'en')
  const { token } = await store.createToken('u1')
  await writeFile(join(home, 'credentials.json'), JSON.stringify({ platformApiBaseUrl: base, token, user: { id: 'u1', name: 'Dana Lee' } }))
  const env = { DAZI_LANG: '', LC_ALL: 'zh_CN.UTF-8' }
  // The account says en: kept here and spoken from then on, though the system is Chinese.
  expect(JSON.parse((await run(['whoami'], env)).stdout).user.name).toBe('Dana Lee')
  expect(JSON.parse(await readFile(join(home, 'settings.json'), 'utf8'))).toEqual({ lang: 'en' })
  // What it told the server: no X-Dazi-Lang (DAZI_LANG says nothing), Accept-Language with its own language.
  expect(asked.filter(r => r.path === '/api/auth/me').map(r => [r.lang, r.accept])).toEqual([[null, 'zh-CN']])
  asked.length = 0
  await run(['whoami'], env)
  expect(asked.filter(r => r.path === '/api/auth/me').map(r => [r.lang, r.accept])).toEqual([[null, 'en']])
  // Changing it signed in changes the account's, which the panel and the home page follow too.
  expect(JSON.parse((await run(['lang', 'zh-CN'], env)).stdout)).toMatchObject({ setting: 'zh-CN', locale: 'zh-CN', account: true })
  expect((await store.getUser('u1')).locale).toBe('zh-CN')
  // DAZI_LANG decides: the server is told with X-Dazi-Lang.
  asked.length = 0
  await run(['whoami'], { ...env, DAZI_LANG: 'en' })
  expect(asked.filter(r => r.path === '/api/auth/me').map(r => r.lang)).toEqual(['en'])
  // A choice made elsewhere (the panel, back to auto) reaches this machine with the next call.
  await store.setLocale('u1', null)
  await run(['whoami'], env)
  expect(JSON.parse(await readFile(join(home, 'settings.json'), 'utf8'))).toEqual({ lang: 'auto' })
})

test('the MCP server describes its tools in the language of the run', async () => {
  const list = async lang => {
    const child = promisify(execFile)(python, ['-B', join(assets, 'dazi_mcp.py')], { env: isolatedDaziEnv(home, { DAZI_LANG: lang, PYTHONIOENCODING: 'utf-8', DAZI_URL: 'http://127.0.0.1:9', DAZI_TOKEN: 'x' }), encoding: 'utf8' })
    child.child.stdin.end('{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n')
    return JSON.parse((await child).stdout).result.tools
  }
  const english = await list('en'), chinese = await list('zh-CN')
  expect(english.map(tool => tool.name)).toEqual(chinese.map(tool => tool.name))
  expect(english.find(tool => tool.name === 'context_search').description).toBe(en['mcp.agent.contextSearch.description'])
  // The plugin tools could not be read (nothing listens there): the notice says so in English around the reason, which
  // is what the system said (Windows says it in its own language).
  const [before, after] = en['mcp.agent.pluginsNotice'].split('{reason}')
  const notice = english.find(tool => tool.name === 'context_plugins')
  expect(notice.description.startsWith(before) && notice.description.endsWith(after)).toBe(true)
  for (const tool of english.filter(tool => tool !== notice)) {
    const schema = JSON.stringify(tool)
    if (tool.name === 'context_import') expect(schema).toContain('性质=AI加工')
    expect(hanLeft(tool.name === 'context_import' ? importHelp(schema) : schema), tool.name).toEqual([])
  }
  expect(chinese.find(tool => tool.name === 'context_read').description).toBe('读取一篇资料的原文。同时返回 nature 和 tags，引用 AI加工 内容前先查原文。')
})

test('the duty starts with either language\'s words, and both Skill bodies name both', async () => {
  const probe = `import sys, json; sys.path.insert(0, ${JSON.stringify(assets)}); import dazi as v; print(json.dumps({'phrases': v.DUTY_START_PHRASES, 'names': v.DUTY_SESSION_NAMES, 'now': v.DUTY_START_PHRASE}, ensure_ascii=False))`
  const constants = async lang => JSON.parse((await promisify(execFile)(python, ['-B', '-c', probe], { env: isolatedDaziEnv(home, { DAZI_LANG: lang, PYTHONIOENCODING: 'utf-8' }), encoding: 'utf8' })).stdout)
  const both = { phrases: { 'zh-CN': '开始搭子值守', en: 'Start Dazi duty' }, names: { 'zh-CN': '搭子值守', en: 'Dazi duty' } }
  expect(await constants('en')).toEqual({ ...both, now: 'Start Dazi duty' })
  expect(await constants('zh-CN')).toEqual({ ...both, now: '开始搭子值守' })
  for (const locale of ['zh-CN', 'en']) {
    const body = readFileSync(join(assets, 'skill', locale, 'generic.md'), 'utf8')
    expect(body, locale).toContain('开始搭子值守')
    expect(body, locale).toContain('Start Dazi duty')
  }
  expect(existsSync(join(assets, 'dazi_i18n.py'))).toBe(true)
})
