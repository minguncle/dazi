// @vitest-environment node
// 群消息置顶：存储规则（谁能置顶、上限、撤回联动）、接口、命令行、面板顶栏。
import { it, expect } from 'vitest'
import express from 'express'
import { JSDOM } from 'jsdom'
import { once } from 'node:events'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMemoryGroupStore, createGroups, PIN_LIMIT } from '../server/groups.mjs'
import { createMemoryMessageStore, createMessages } from '../server/messages.mjs'
import { registerPanelRoutes } from '../server/panel.mjs'
import { registerProjectSkillRoutes } from '../server/knowledge-base-project-skill-routes.mjs'
import { pageI18n } from './test/i18n.mjs'
import { errorMessage } from '../server/i18n/index.mjs'

// These people read Potluck in Chinese (their own choice): what the server says to them is in Chinese.
const who = id => ({ kind: 'user', id, name: id, locale: 'zh-CN' })
const [a, b, c] = ['甲', '乙', '丙'].map(who)
// A refusal as someone reading Chinese is told it (an error's own message is English, for logs).
const inChinese = promise => promise.then(() => null, error => ({ statusCode: error.statusCode, code: error.code, message: errorMessage(error, 'zh-CN') }))
function fixture() {
  const store = createMemoryGroupStore()
  const identity = { getUser: async id => [a, b, c].find(p => p.id === id), listUsers: async ({ q }) => [a, b, c].filter(p => p.name === q) }
  const roles = new Map([[a.id, 'owner'], [b.id, 'member'], [c.id, 'viewer']])
  const groups = createGroups({ store, identity,
    accessible: async p => roles.has(p.id) ? [{ project: { id: 'p', name: '正式项目' }, role: roles.get(p.id) }] : [],
    projectMembers: async () => [...roles].map(([id, role]) => ({ id, name: id, role })),
    fileMeta: async fileId => ({ fileId, fileName: '报价单.xlsx' }), openFile: async () => ({ name: '文件' }),
    readEntry: async () => ({ content: '内容' }), share: async () => ({ title: '条目' }) })
  const messages = createMessages({ store: createMemoryMessageStore(), identity, groups, keptFile: async () => ({ fileName: '文件' }) })
  return { groups, messages, identity }
}
let n = 0
const say = (groups, me, id, body, extra = {}) => groups.send(me, id, { body, requestId: 'pin-test-' + ++n, ...extra }).then(r => r.message)

it('群主能置顶和取消，成员不能；置顶摘要随群详情和群列表返回，别的成员不刷新也看得到变化', async () => {
  const { groups: g } = fixture()
  const { group: { id } } = await g.create(a, { name: '协作', memberIds: [b.id] })
  const first = await say(g, a, id, '报价口径：含税，按季度结算\n第二行不进摘要')
  expect((await g.detail(a, id)).group).toMatchObject({ canPin: true, pins: [] })
  expect((await g.detail(b, id)).group).toMatchObject({ canPin: false, pins: [] })
  await expect(inChinese(g.pin(b, id, first.id))).resolves.toMatchObject({ statusCode: 403, code: 'GROUP_FORBIDDEN', message: '只有群主和管理员能置顶消息' })
  const before = await g.stamp(b)
  const done = await g.pin(a, id, first.id)
  const pin = { id: first.id, seq: first.seq, from: a.name, fromId: a.id, snippet: '报价口径：含税，按季度结算', by: { id: a.id, name: a.name }, at: expect.any(String) }
  expect(done.pins).toEqual([pin])
  expect(done.group.pins).toEqual([pin])
  // 另一个成员：版本变了（面板靠它知道要重新取），取回来的群详情和群列表里都有这条置顶。
  expect(await g.stamp(b)).not.toBe(before)
  expect((await g.detail(b, id, { peek: '1' })).group.pins).toEqual([pin])
  expect((await g.list(b)).groups.find(x => x.id === id).pins).toEqual([pin])
  // 再置顶一次不重复；取消后没了，再取消一次也不报错。
  expect((await g.pin(a, id, first.id)).pins).toHaveLength(1)
  await expect(g.pin(b, id, first.id, false)).rejects.toMatchObject({ statusCode: 403 })
  expect((await g.pin(a, id, first.id, false)).pins).toEqual([])
  expect((await g.pin(a, id, first.id, false)).pins).toEqual([])
  expect((await g.detail(b, id, { peek: '1' })).group.pins).toEqual([])
})

it(`一个群最多置顶 ${PIN_LIMIT} 条，满了要先取消一条；最新置顶的排在最前`, async () => {
  const { groups: g } = fixture()
  const { group: { id } } = await g.create(a, { name: '协作', memberIds: [b.id] })
  const sent = []
  for (let i = 1; i <= PIN_LIMIT + 1; i++) sent.push(await say(g, b, id, '资料 ' + i))
  for (const m of sent.slice(0, PIN_LIMIT)) await g.pin(a, id, m.id)
  expect((await g.detail(a, id)).group.pins.map(p => p.snippet)).toEqual(['资料 3', '资料 2', '资料 1'])
  await expect(inChinese(g.pin(a, id, sent[PIN_LIMIT].id))).resolves.toMatchObject({
    statusCode: 409, code: 'GROUP_PIN_LIMIT', message: '一个群最多置顶 3 条，先取消一条再置顶' })
  await g.pin(a, id, sent[0].id, false)
  expect((await g.pin(a, id, sent[PIN_LIMIT].id)).pins.map(p => p.snippet)).toEqual(['资料 4', '资料 3', '资料 2'])
})

it('已撤回的消息不能置顶；置顶的消息被撤回时自动取消置顶；别的群的消息、拍一拍不能置顶', async () => {
  const { groups: g } = fixture()
  const { group: { id } } = await g.create(a, { name: '协作', memberIds: [b.id] })
  const { group: other } = await g.create(a, { name: '另一个群', memberIds: [b.id] })
  const gone = await say(g, b, id, '发错了')
  await g.mutate(b, id, gone.id, 'recall')
  await expect(inChinese(g.pin(a, id, gone.id))).resolves.toMatchObject({ statusCode: 409, code: 'GROUP_CONFLICT', message: '这条消息已撤回，不能置顶' })
  const kept = await say(g, b, id, '留着的'), taken = await say(g, b, id, '要撤回的')
  await g.pin(a, id, kept.id)
  await g.pin(a, id, taken.id)
  const before = await g.stamp(a)
  await g.mutate(b, id, taken.id, 'recall')
  expect((await g.detail(a, id, { peek: '1' })).group.pins.map(p => p.id)).toEqual([kept.id])
  expect(await g.stamp(a)).not.toBe(before)
  const elsewhere = await say(g, a, other.id, '别的群里的')
  await expect(g.pin(a, id, elsewhere.id)).rejects.toMatchObject({ statusCode: 404 })
  const { message: pat } = await g.pat(a, id, { userId: b.id, requestId: 'pat-1' }, 'human')
  await expect(inChinese(g.pin(a, id, pat.id))).resolves.toMatchObject({ statusCode: 400, code: 'GROUP_INVALID', message: '这类消息不能置顶' })
  // 只带资料、没有文字的消息：摘要用资料名。
  await g.remember(b.id, 'f1')
  const file = await say(g, b, id, '', { attachments: [{ fileId: 'f1' }] })
  expect((await g.pin(a, id, file.id)).pins[0].snippet).toBe('报价单.xlsx')
})

it('置顶的搭伙记录在顶栏里按各人的语言显示，搭伙的名字也是', async () => {
  const { groups: g } = fixture()
  const { group: { id } } = await g.create(a, { name: '协作', memberIds: [b.id] })
  await g.transfer(a, id, { to: b.id })
  const record = (await g.detail(b, id, { peek: '1' })).messages.at(-1)
  expect(record).toMatchObject({ system: true, body: '甲 把群主转让给了 乙' })
  const { pins } = await g.pin(b, id, record.id)
  expect(pins).toMatchObject([{ id: record.id, from: '搭伙', fromId: 'potluck', snippet: '甲 把群主转让给了 乙' }])
  // The same pin, read by someone who reads in English.
  const english = { ...a, locale: 'en' }
  expect((await g.detail(english, id, { peek: '1' })).group.pins).toMatchObject([{ id: record.id, from: 'Potluck', snippet: '甲 handed the group over to 乙.' }])
  expect((await g.list(english)).groups.find(x => x.id === id).pins[0]).not.toHaveProperty('event')
})

it('项目群里项目负责人能置顶，普通成员和只读成员不能', async () => {
  const { groups: g } = fixture()
  // 项目群只进开群的人和选中的人（11-27）：乙、丙 是开群时选进来的。
  const { group: { id } } = await g.create(a, { name: '项目群', projectId: 'p', memberIds: [b.id, c.id] })
  const m = await say(g, b, id, '项目资料在这')
  expect((await g.detail(a, id)).group.canPin).toBe(true)
  expect((await g.detail(b, id)).group.canPin).toBe(false)
  expect((await g.detail(c, id)).group.canPin).toBe(false)
  await expect(g.pin(b, id, m.id)).rejects.toMatchObject({ statusCode: 403 })
  await expect(g.pin(c, id, m.id)).rejects.toMatchObject({ statusCode: 403 })
  expect((await g.pin(a, id, m.id)).pins).toMatchObject([{ id: m.id, from: b.name }])
})

it('面板和命令行走同一套接口：置顶、取消置顶、读群时先看到置顶', async () => {
  const { groups, messages, identity } = fixture()
  const app = express()
  const project = { id: 'example', name: '示例', personalSpace: true }
  const person = token => ({ 'Bearer test-a': a, 'Bearer test-b': b })[token]
  const scope = async (_id, token) => {
    const principal = person(token)
    if (!principal) throw Object.assign(new Error('凭证无效'), { statusCode: 401 })
    return { project, principal }
  }
  app.get('/api/auth/me', (req, res) => res.json({ user: person(req.headers.authorization), projects: [project] }))
  app.get('/api/auth/users', (req, res) => res.json({ users: [a, b, c].filter(u => u.name === req.query.q) }))
  registerPanelRoutes(app, { store: { lookup: async () => ({ userId: a.id, kind: 'psession' }) }, identity, groups, messages })
  registerProjectSkillRoutes(app, { groups, messages, context: { capabilities: async () => ({}) },
    access: { authenticate: scope, resolve: scope, assertCurrent: async () => {} } })
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port + '/api'
  const panel = base + '/kb-projects/panel/skill-api/api/groups'
  const vault = fileURLToPath(new URL('../server/skill-assets/potluck.py', import.meta.url))
  const run = (user, ...args) => promisify(execFile)(process.platform === 'win32' ? 'python' : 'python3', ['-B', vault, ...args], {
    env: { ...process.env, POTLUCK_URL: base, POTLUCK_TOKEN: 'test-' + user, POTLUCK_HOME: join(tmpdir(), `potluck-nonexistent-test-home-${process.pid}`), PYTHONUTF8: '1' },
    encoding: 'utf8', timeout: 15000,
  })
  const asPanel = (path, method = 'GET') => fetch(panel + path, { method, headers: { Authorization: 'Bearer zps_example', 'Content-Type': 'application/json' },
    ...(method === 'POST' ? { body: '{}' } : {}) })
  try {
    const { group } = await groups.create(a, { name: '资料群', memberIds: [b.id] })
    const one = await say(groups, b, group.id, '第一份资料'), two = await say(groups, b, group.id, '第二份资料')
    // 面板的接口：没登录 401；登录的群主置顶成功，返回置顶列表和群。
    expect((await fetch(panel + `/${group.id}/messages/${one.id}/pin`, { method: 'POST' })).status).toBe(401)
    const pinned = await asPanel(`/${group.id}/messages/${one.id}/pin`, 'POST')
    expect(pinned.status).toBe(200)
    expect(await pinned.json()).toMatchObject({ pins: [{ id: one.id, snippet: '第一份资料' }], group: { id: group.id, canPin: true } })
    expect((await (await asPanel('/' + group.id + '?peek=1')).json()).group.pins).toMatchObject([{ id: one.id }])
    expect((await (await asPanel('')).json()).groups[0].pins).toMatchObject([{ id: one.id }])
    // 命令行：能力位、按序号置顶、读群时置顶排在目的后面、成员不能置顶、取消置顶。
    const caps = await (await fetch(base + '/kb-projects/example/skill-api/context/capabilities', { headers: { Authorization: 'Bearer test-a' } })).json()
    expect(caps.groups).toMatchObject({ pin: true })
    const bySeq = JSON.parse((await run('a', 'group-pin', '资料群', String(two.seq))).stdout)
    expect(bySeq).toEqual({ group: '资料群', pins: [
      { id: two.id, seq: two.seq, from: b.name, fromId: b.id, snippet: '第二份资料', by: { id: a.id, name: a.name }, at: expect.any(String) },
      expect.objectContaining({ id: one.id }),
    ] })
    const read = JSON.parse((await run('b', 'group', group.id)).stdout)
    expect(Object.keys(read).slice(0, 3)).toEqual(['purpose', 'pins', 'members'])
    expect(read.pins.map(p => p.snippet)).toEqual(['第二份资料', '第一份资料'])
    const denied = await run('b', 'group-pin', group.id, one.id).then(() => null, e => e)
    expect(denied.code).toBe(1)
    expect(denied.stderr).toContain('只有群主和管理员能置顶消息')
    const nowhere = await run('a', 'group-pin', group.id, '99').then(() => null, e => e)
    expect(nowhere.stderr).toContain('群里没有第 99 条消息')
    expect(JSON.parse((await run('a', 'group-unpin', group.id.slice(0, 8), one.id)).stdout).pins.map(p => p.id)).toEqual([two.id])
    expect(JSON.parse((await run('a', 'group-unpin', group.id, String(two.seq))).stdout)).toEqual({ group: '资料群', pins: [] })
    // 读序号不算读过群：乙发的两条对甲仍是未读。
    expect((await groups.list(a)).groups.find(x => x.id === group.id).unread).toBe(2)
    // 接口路径只有这两条，都要登录后的群成员身份。
    const unpin = await asPanel(`/${group.id}/messages/${one.id}/unpin`, 'POST')
    expect(await unpin.json()).toMatchObject({ pins: [] })
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
}, 60000)

it('旧服务端没有置顶能力时，命令行说清楚要等升级，不发请求', async () => {
  const helper = fileURLToPath(new URL('../server/skill-assets/potluck.py', import.meta.url))
  const script = `import importlib.util, json, sys
from types import SimpleNamespace
spec = importlib.util.spec_from_file_location('potluck', sys.argv[1]); v = importlib.util.module_from_spec(spec); spec.loader.exec_module(v)
calls = []
class Client:
    def capabilities(self): return {'groups': {'dissolve': True}}
    def call(self, path, method='GET', body=None, query=None):
        calls.append([path, method])
        return {'available': True, 'groups': [{'id': '123456789', 'name': '协作'}]}
try: v.group_command(Client(), SimpleNamespace(command='group-pin', target='协作', message='3'))
except ValueError as e: print(json.dumps([str(e), calls], ensure_ascii=False))`
  const { stdout } = await promisify(execFile)(process.platform === 'win32' ? 'python' : 'python3', ['-B', '-c', script, helper],
    { env: { ...process.env, PYTHONUTF8: '1' }, encoding: 'utf8', timeout: 15000 })
  expect(JSON.parse(stdout)).toEqual(['服务端还没升级，暂时不能置顶；等服务端升级后再试', [['groups', 'GET']]])
})

it('面板顶栏：默认只显示最新一条和「还有 N 条置顶」，展开后一条一行；点了跳到那条；没权限看不到置顶和取消置顶', async () => {
  const page = await readFile(new URL('../server/skill-assets/panel.html', import.meta.url), 'utf8')
  const cut = name => {
    const from = page.indexOf(`  function ${name}(`), to = page.indexOf('\n  }\n', from)
    expect(from).toBeGreaterThan(0)
    return page.slice(from, to + 4)
  }
  const elFrom = page.indexOf('  const el = (tag, attrs = {}, ...kids) => {'), elTo = page.indexOf('\n  }\n', elFrom)
  const dom = new JSDOM('<!doctype html><body></body>')
  // The page's words, in Chinese, as this test reads them (docs/i18n.md).
  const { t, fmt } = pageI18n('zh-CN')
  const { renderGroupPins, groupCanPinMessage, groupPinLines } = new Function('document', 'Node', 't', 'fmt',
    `${page.slice(elFrom, elTo + 4)}\n${cut('groupPinLines')}\n${cut('groupCanPinMessage')}\n${cut('renderGroupPins')}\nreturn { renderGroupPins, groupCanPinMessage, groupPinLines }`)(dom.window.document, dom.window.Node, t, fmt)
  const pins = [3, 2, 1].map(i => ({ id: 'm' + i, seq: i, from: '乙', snippet: '资料 ' + i }))
  const texts = rows => rows.map(row => [...row.children].map(x => x.textContent))
  const jumped = [], unpinned = []
  let toggled = 0
  const hooks = { onJump: p => jumped.push([p.id, p.seq]), onUnpin: p => unpinned.push(p.id), onToggle: () => { toggled++ } }
  // 没有置顶：顶栏不多出任何一行。
  expect(renderGroupPins({ pins: [], canPin: true }, hooks)).toEqual([])
  expect(groupPinLines({}, false)).toEqual({ shown: [], more: 0, total: 0 })
  // 群主：收起时一行，最新一条 + 取消置顶 + 还有 2 条置顶。
  const closed = renderGroupPins({ pins, canPin: true }, hooks)
  expect(texts(closed)).toEqual([['置顶', '乙资料 3', '取消置顶', '还有 2 条置顶']])
  expect(closed[0].className).toBe('pin-tasks-row pin-msg-row')
  const chip = closed[0].querySelector('button.pin-task-chip.pin-msg')
  expect([chip.querySelector('b').textContent, chip.querySelector('.title').textContent, chip.title]).toEqual(['乙', '资料 3', '乙：资料 3'])
  chip.click()
  expect(jumped).toEqual([['m3', 3]])
  closed[0].querySelectorAll('button.meta-link')[0].click()
  expect(unpinned).toEqual(['m3'])
  closed[0].querySelectorAll('button.meta-link')[1].click()
  expect(toggled).toBe(1)
  // 展开：一条一行，第一行带「收起」。
  const open = renderGroupPins({ pins, canPin: true }, { ...hooks, open: true })
  expect(texts(open)).toEqual([['置顶', '乙资料 3', '取消置顶', '收起'], ['置顶', '乙资料 2', '取消置顶'], ['置顶', '乙资料 1', '取消置顶']])
  // 只有一条：没有「还有」也没有「收起」。
  expect(texts(renderGroupPins({ pins: pins.slice(0, 1), canPin: true }, { ...hooks, open: true }))).toEqual([['置顶', '乙资料 3', '取消置顶']])
  // 正在取消的那条按钮不能再点。
  expect(renderGroupPins({ pins, canPin: true }, { ...hooks, busy: id => id === 'm3' })[0].querySelector('button.meta-link').disabled).toBe(true)
  // 普通成员：看得到置顶、能点了跳过去，看不到取消置顶。
  const member = renderGroupPins({ pins, canPin: false }, hooks)
  expect(texts(member)).toEqual([['置顶', '乙资料 3', '还有 2 条置顶']])
  member[0].querySelector('button.pin-task-chip').click()
  expect(jumped.at(-1)).toEqual(['m3', 3])
  // 消息上的「置顶 / 取消置顶」只给能置顶的人，撤回的、拍一拍、目标记录都不给。
  expect(groupCanPinMessage({ canPin: true }, { id: 'm' })).toBe(true)
  expect(groupCanPinMessage({ canPin: false }, { id: 'm' })).toBe(false)
  expect(groupCanPinMessage({}, { id: 'm' })).toBe(false)
  expect(groupCanPinMessage({ canPin: true }, { id: 'm', recalled: true })).toBe(false)
  expect(groupCanPinMessage({ canPin: true }, { id: 'm', pat: { id: 'x' } })).toBe(false)
  expect(groupCanPinMessage({ canPin: true }, { id: 'm', goalEvent: 'join' })).toBe(false)
  // 时间线上的按钮和右键菜单都只认这一个判断，顶栏的跳转用的是现成的「跳到那条并高亮，不在已加载范围就往前翻」。
  expect(page).toContain("canPinNow ? el('button', {")
  expect(page).toContain("label: isPinned ? t('panel.b.pin.unpin') : t('panel.b.pin.pin'),")
  expect(page).toContain("onJump: p => jumpToGroupMessage(group.id, p.id, { seq: p.seq ?? null, notFound: t('panel.b.messageNotFound') }),")
  // 这几处的字从词典里取，中文还是原来那几个字。
  expect([t('panel.b.pin.unpin'), t('panel.b.pin.pin'), t('panel.b.messageNotFound')]).toEqual(['取消置顶', '置顶', '没找到这条消息，它可能已经撤回了'])
})

it('the pinned row in English: the page\'s words in English, who pinned what as they wrote it', async () => {
  const page = await readFile(new URL('../server/skill-assets/panel.html', import.meta.url), 'utf8')
  const cut = name => {
    const from = page.indexOf(`  function ${name}(`), to = page.indexOf('\n  }\n', from)
    expect(from).toBeGreaterThan(0)
    return page.slice(from, to + 4)
  }
  const elFrom = page.indexOf('  const el = (tag, attrs = {}, ...kids) => {'), elTo = page.indexOf('\n  }\n', elFrom)
  const dom = new JSDOM('<!doctype html><body></body>')
  const { t, fmt } = pageI18n('en')
  const { renderGroupPins } = new Function('document', 'Node', 't', 'fmt',
    `${page.slice(elFrom, elTo + 4)}\n${cut('groupPinLines')}\n${cut('renderGroupPins')}\nreturn { renderGroupPins }`)(dom.window.document, dom.window.Node, t, fmt)
  const pins = [3, 2, 1].map(i => ({ id: 'm' + i, seq: i, from: '乙', snippet: '资料 ' + i }))
  const texts = rows => rows.map(row => [...row.children].map(x => x.textContent))
  const hooks = { onJump() {}, onUnpin() {}, onToggle() {} }
  const closed = renderGroupPins({ pins, canPin: true }, hooks)
  expect(texts(closed)).toEqual([['Pinned', '乙资料 3', 'Unpin', '2 more pinned']])
  expect(closed[0].querySelector('button.pin-task-chip').title).toBe('乙: 资料 3')
  expect(texts(renderGroupPins({ pins, canPin: true }, { ...hooks, open: true }))).toEqual([['Pinned', '乙资料 3', 'Unpin', 'Show less'], ['Pinned', '乙资料 2', 'Unpin'], ['Pinned', '乙资料 1', 'Unpin']])
  expect(texts(renderGroupPins({ pins, canPin: false }, hooks))).toEqual([['Pinned', '乙资料 3', '2 more pinned']])
  // A pin with no name or words left: the page's own fallbacks, in English.
  expect(texts(renderGroupPins({ pins: [{ id: 'm9', seq: 9, from: '', snippet: '' }], canPin: false }, hooks))).toEqual([['Pinned', 'A member(No text)']])
})
