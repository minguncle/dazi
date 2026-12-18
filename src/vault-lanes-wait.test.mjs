// @vitest-environment node
// 分道第 4 笔（开发群第 438 条）的命令行：group-send 的 --waiting、--wait-ref、--options，group-reply 和 message 的 --working 带
// --waiting、--wait-ref。发之前按服务端的规矩先查（超字、超 3 个、没跟着 --working），老服务端不认（能力位 groups.waiting、
// groups.options）就说清楚、不发。服务端换成本机一个只记请求的假服务，不连任何真地址。
import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { PYTHON_CHILD_TIMEOUT_MS } from './test/python-timeouts.mjs'

vi.setConfig({ testTimeout: PYTHON_CHILD_TIMEOUT_MS })

const assets = join(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'skill-assets')
const python = process.platform === 'win32' ? 'python' : 'python3'
const run = promisify(execFile)
const quiet = { CODEX_THREAD_ID: '', CODEX_TOOL_CALL_ID: '', ANTIGRAVITY_CONVERSATION_ID: '', ANTIGRAVITY_AGENT: '', DSH_SESSION_ID: '', CLAUDE_SESSION_ID: '', CLAUDE_CODE_SESSION_ID: '', CLAUDE_CONVERSATION_ID: '' }
const GROUP = '9e0b0000-1111-4222-8333-444455556666'
const TASK = '7a7a0000-1111-4222-8333-444455556666'
const DEP = '5d5d0000-1111-4222-8333-444455556666'
let dir, server, seen, caps

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'zy-vault-wait-'))
  seen = []
  caps = { lanes: true, waiting: true, options: true }
  server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const url = new URL(req.url, 'http://x'), body = raw ? JSON.parse(raw) : null
    const call = { method: req.method, path: url.pathname.replace(/^\/api\/kb-projects\/ps1\/skill-api\/context/, ''), query: Object.fromEntries(url.searchParams), body }
    if (!url.pathname.startsWith('/api/auth/')) seen.push(call)
    const reply = (status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)) }
    if (url.pathname === '/api/auth/users') return reply(200, { users: [{ id: 'wang', name: '王小明' }, { id: 'peng', name: '陈小安' }].filter(u => u.name === url.searchParams.get('q')) })
    if (url.pathname === '/api/auth/me') return reply(200, { user: { id: 'wang', name: '王小明' }, projects: [{ id: 'ps1', name: '王小明的个人空间', personalSpace: true, role: 'owner' }] })
    if (call.path === '/capabilities') return reply(200, { groups: { available: true, ...caps } })
    if (call.path === '/groups' && req.method === 'GET') return reply(200, { available: true, groups: [{ id: GROUP, name: '开发群', kind: 'topic', createdBy: { name: '王小明' }, lastAt: '2026-12-03T03:00:00.000Z' }] })
    if (call.path === `/messages/${TASK}/read` && req.method === 'POST') return reply(200, { id: TASK, groupId: GROUP, kind: 'task' })
    if (call.path === `/messages/${TASK}/working` && req.method === 'POST') return reply(200, { id: TASK, groupId: GROUP, kind: 'task' })
    if (call.path === `/groups/${GROUP}/messages` && req.method === 'POST') return reply(200, { message: { id: 'g1', seq: 9, groupId: GROUP, kind: 'message', body: body.body } })
    if (call.path === `/groups/${GROUP}/messages/${TASK}/state` && req.method === 'POST') return reply(200, { message: { id: TASK, groupId: GROUP, kind: 'task' } })
    // 按序号翻到的那一条：第 12 条是 DEP
    if (call.path === `/groups/${GROUP}` && req.method === 'GET') return reply(200, { group: { id: GROUP, name: '开发群', purpose: '' }, members: [], membersMore: false, openTasks: [], hasMore: false,
      messages: Number(call.query.before) === 13 ? [{ id: DEP, seq: 12, kind: 'task', body: '先发接口' }] : [] })
    reply(404, { error: '没有这个地址' })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
})
afterEach(async () => {
  server.close()
  rmSync(dir, { recursive: true, force: true })
})

async function vault(...args) {
  try {
    const { stdout, stderr } = await run(python, ['-B', join(assets, 'dazi.py'), ...args], { encoding: 'utf8', env: { ...process.env, ...quiet, PYTHONIOENCODING: 'utf-8', DAZI_LANG: 'zh-CN', DAZI_HOME: dir, DAZI_TOKEN: 'zyp_test', DAZI_URL: `http://127.0.0.1:${server.address().port}/api`, CLAUDECODE: '1' } })
    return { code: 0, stdout: stdout.replace(/\r\n/g, '\n'), stderr: stderr.replace(/\r\n/g, '\n') }
  } catch (error) {
    return { code: error.code, stdout: String(error.stdout ?? '').replace(/\r\n/g, '\n'), stderr: String(error.stderr ?? '').replace(/\r\n/g, '\n') }
  }
}
// 改了东西的请求（打开消息只是为了认出是哪个群，不算）；posts 连打开消息（会标已读）也算
const writes = () => seen.filter(call => call.method === 'POST' && !call.path.endsWith('/read'))
const posts = () => seen.filter(call => call.method === 'POST')

it('group-send：--waiting、--wait-ref（群里的序号换成编号）、--options 一个一个写，原样带上', async () => {
  const result = await vault('group-send', '开发群', '用哪把钥匙？', '--at', '王小明', '--waiting', '等你定钥匙', '--wait-ref', '12', '--options', '测试机那把', '--options', '新开一把，今天配好')
  expect(result.code, result.stderr).toBe(0)
  const [post] = writes()
  expect(post.path).toBe(`/groups/${GROUP}/messages`)
  // 逗号是选项文字的一部分，不拆
  expect(post.body).toMatchObject({ body: '用哪把钥匙？', mentions: ['wang'], waiting: '等你定钥匙', waitRef: DEP, options: ['测试机那把', '新开一把，今天配好'] })
})

it('group-send：完整的编号原样交给服务端核对；没用这几项就不带、不去查能力位', async () => {
  expect((await vault('group-send', '开发群', '进度', '--waiting', '等接口', '--wait-ref', DEP)).code).toBe(0)
  expect(writes()[0].body).toMatchObject({ waiting: '等接口', waitRef: DEP })
  seen = []
  expect((await vault('group-send', '开发群', '普通一句')).code).toBe(0)
  expect(seen.some(call => call.path === '/capabilities')).toBe(false)
  for (const key of ['waiting', 'waitRef', 'options']) expect(writes()[0].body).not.toHaveProperty(key)
})

it('group-reply --working 带在等的：写进状态那一步；--done、--declined 带了就先拦下', async () => {
  const result = await vault('group-reply', TASK, '--working', '在改', '--waiting', '等接口那件', '--wait-ref', DEP)
  expect(result.code, result.stderr).toBe(0)
  const [post] = writes()
  expect(post.path).toBe(`/groups/${GROUP}/messages/${TASK}/state`)
  expect(post.body).toMatchObject({ state: 'working', note: '在改', waiting: '等接口那件', waitRef: DEP })
  expect(post.body).not.toHaveProperty('options')
  seen = []
  for (const ending of ['--done', '--declined']) {
    const refused = await vault('group-reply', TASK, ending, '好了', '--waiting', '等接口')
    expect(refused.code).not.toBe(0)
    expect(refused.stderr).toContain('只跟着 --working')
  }
  // 被拒的连消息都没打开：不留下已读（Codex 第 1 轮）
  expect(posts()).toEqual([])
})

it('message --working 也能带；没跟着 --working 就拒', async () => {
  const result = await vault('message', TASK, '--working', '在改', '--waiting', '等接口那件', '--wait-ref', DEP)
  expect(result.code, result.stderr).toBe(0)
  const [post] = writes()
  expect(post.path).toBe(`/messages/${TASK}/working`)
  expect(post.body).toEqual({ note: '在改', waiting: '等接口那件', waitRef: DEP })
  seen = []
  // 不带就不传这两项（服务端照「没带」清掉）
  expect((await vault('message', TASK, '--working', '接着改')).code).toBe(0)
  expect(writes()[0].body).toEqual({ note: '接着改' })
  seen = []
  const refused = await vault('message', TASK, '--waiting', '等接口')
  expect(refused.code).not.toBe(0)
  expect(refused.stderr).toContain('只跟着 --working')
  expect(writes()).toEqual([])
})

it('先按服务端的规矩查：超过 20 字、选项超过 3 个、只写编号不写等什么，都先拦下、不发', async () => {
  const cases = [
    [['group-send', '开发群', '进度', '--waiting', '等'.repeat(21)], '最多 20 个字'],
    [['group-send', '开发群', '选哪个', '--at', '王小明', '--options', '一', '--options', '二', '--options', '三', '--options', '四'], '最多 3 个，这条带了 4 个'],
    [['group-send', '开发群', '选哪个', '--at', '王小明', '--options', '一', '--options', '一'], '有重复'],
    // 明显不是等你定的：没 @ 人、派活、@所有人，上传附件之前就拦（Codex 第 1 轮）
    [['group-send', '开发群', '选哪个', '--options', '一', '--file', 'x.pdf'], '只用在「等你定」上'],
    [['group-send', '开发群', '选哪个', '--at', '王小明', '--task', '--options', '一'], '只用在「等你定」上'],
    [['group-send', '开发群', '选哪个', '--at', '所有人', '--options', '一'], '只用在「等你定」上'],
    // 点的是别人、只点了空白：也不是问本人（Codex 第 2 轮）
    [['group-send', '开发群', '选哪个', '--at', '陈小安', '--options', '一', '--file', 'x.pdf'], '只用在「等你定」上'],
    [['group-send', '开发群', '选哪个', '--at', ' ', '--options', '一', '--file', 'x.pdf'], '只用在「等你定」上'],
    // 显式写了空编号：拒，不当成没带（不然会把原来等的那件冲掉）
    [['group-send', '开发群', '进度', '--waiting', '等接口', '--wait-ref', ' '], '--wait-ref 是空的'],
    [['message', TASK, '--working', '在改', '--waiting', '等接口', '--wait-ref', ''], '--wait-ref 是空的'],
    [['group-reply', TASK, '--working', '在改', '--waiting', '等接口', '--wait-ref', ''], '--wait-ref 是空的'],
    [['group-send', '开发群', '进度', '--wait-ref', DEP], '也要用 --waiting'],
    [['group-reply', TASK, '--working', '在改', '--waiting', '等'.repeat(21)], '最多 20 个字'],
    [['message', TASK, '--working', '在改', '--wait-ref', DEP], '也要用 --waiting'],
  ]
  for (const [args, text] of cases) {
    const result = await vault(...args)
    expect(result.code, args.join(' ')).not.toBe(0)
    expect(result.stderr).toContain(text)
  }
  expect(posts()).toEqual([])
  // 正好 20 个字放行（和服务端同一套空白算法：前后空白不算）
  expect((await vault('group-send', '开发群', '进度', '--waiting', ' ' + '等'.repeat(20) + ' ')).code).toBe(0)
})

it('老服务端不认：说清楚是哪一项、这条没发', async () => {
  caps = { lanes: true }
  for (const args of [
    ['group-send', '开发群', '进度', '--waiting', '等接口'],
    ['group-reply', TASK, '--working', '在改', '--waiting', '等接口'],
    ['message', TASK, '--working', '在改', '--waiting', '等接口'],
  ]) {
    const result = await vault(...args)
    expect(result.code, args.join(' ')).not.toBe(0)
    expect(result.stderr).toContain('服务端还没升级，还不认 --waiting')
    expect(result.stderr).toContain('这条没发出去')
  }
  caps = { lanes: true, waiting: true }
  const options = await vault('group-send', '开发群', '选哪个', '--at', '王小明', '--options', '一', '--waiting', '等你定')
  expect(options.stderr).toContain('还不认 --options')
  expect(options.stderr).not.toContain('--waiting、')
  // 老服务端不认时也没打开消息（group-reply 那条不留下已读）
  expect(posts()).toEqual([])
})

it.each([['--done','--deliver','deliver'],['--working','--stuck','stuck']])('group-reply %s 搭配 %s 原样写入报告', async (state, flag, key) => {
  const result = await vault('group-reply', TASK, state, '核对预算', flag)
  expect(result.code, result.stderr).toBe(0)
  expect(writes().at(-1).body).toMatchObject({ [key]: true, state: state.slice(2) })
})

it('message --working-off 只发送撤掉进度请求，不能和其他处理动作一起用', async () => {
  const result = await vault('message', TASK, '--working-off')
  expect(result.code, result.stderr).toBe(0)
  expect(posts()).toEqual([{ method: 'POST', path: `/messages/${TASK}/working`, query: {}, body: { clear: true } }])
  seen = []
  const mixed = await vault('message', TASK, '--working-off', '--working')
  expect(mixed.code).toBe(2)
  expect(posts()).toEqual([])
})
