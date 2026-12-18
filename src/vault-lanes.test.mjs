// @vitest-environment node
// dazi.py group-send 的 --say（给人看的一句）和 --for-people（这条给人看）：服务端认（能力位 groups.lanes）才带，
// 老服务端不认就不带、照常发出并提示一句，免得整条被拒。服务端换成本机一个只记请求的假服务，不连任何真地址。
import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { PYTHON_CHILD_TIMEOUT_MS } from './test/python-timeouts.mjs'

// 每条用例都要起 Python 子进程，机器忙时光启动就要几秒，默认的 5 秒限时会误报。
vi.setConfig({ testTimeout: PYTHON_CHILD_TIMEOUT_MS })

const assets = join(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'skill-assets')
const python = process.platform === 'win32' ? 'python' : 'python3'
const run = promisify(execFile)
const quiet = { CODEX_THREAD_ID: '', CODEX_TOOL_CALL_ID: '', ANTIGRAVITY_CONVERSATION_ID: '', ANTIGRAVITY_AGENT: '', DSH_SESSION_ID: '', CLAUDE_SESSION_ID: '', CLAUDE_CODE_SESSION_ID: '', CLAUDE_CONVERSATION_ID: '' }
const GROUP = '9e0b0000-1111-4222-8333-444455556666'
let dir, server, seen, lanes, messages

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'zy-vault-lanes-'))
  seen = []
  lanes = true
  messages = null
  // The server as far as these commands reach it: who I am, my groups, and the two places a message is posted.
  server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const url = new URL(req.url, 'http://x'), body = raw ? JSON.parse(raw) : null
    const call = { method: req.method, path: url.pathname.replace(/^\/api\/kb-projects\/ps1\/skill-api\/context/, ''), body }
    if (!url.pathname.startsWith('/api/auth/')) seen.push(call)
    const reply = (status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)) }
    if (url.pathname === '/api/auth/me') return reply(200, { user: { id: 'wang', name: '王小明' }, projects: [{ id: 'ps1', name: '王小明的个人空间', personalSpace: true, role: 'owner' }] })
    if (call.path === '/capabilities') return reply(200, { groups: { available: true, ...(lanes ? { lanes: true } : {}) } })
    if (call.path === '/groups' && req.method === 'GET') return reply(200, { available: true, groups: [{ id: GROUP, name: '客户端更新', kind: 'topic', createdBy: { name: '王小明' }, lastAt: '2026-11-28T03:00:00.000Z' }] })
    if (call.path === '/messages' && req.method === 'POST') return reply(200, { id: 'm1', kind: 'message', to: '陈小安', body: '卡片', card: body?.card ?? null })
    if (call.path === `/groups/${GROUP}/messages` && req.method === 'POST') return reply(200, { message: { id: 'g1', seq: 1, groupId: GROUP, kind: 'message', body: '卡片', card: body?.card ?? null } })
    if (call.path === `/groups/${GROUP}` && req.method === 'GET') return reply(200, { group: { id: GROUP, name: '客户端更新', purpose: '' }, members: [], membersMore: false, openTasks: [], hasMore: false,
      messages: messages ?? [] })
    reply(404, { error: '没有这个地址' })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
})
afterEach(async () => {
  server.close()
  rmSync(dir, { recursive: true, force: true })
})

/** dazi.py as a person runs it from Claude Code: the token and address from the environment, nothing saved. */
async function vault(...args) {
  try {
    const { stdout, stderr } = await run(python, ['-B', join(assets, 'dazi.py'), ...args], { encoding: 'utf8', env: { ...process.env, ...quiet, PYTHONIOENCODING: 'utf-8', DAZI_LANG: 'zh-CN', DAZI_HOME: dir, DAZI_TOKEN: 'zyp_test', DAZI_URL: `http://127.0.0.1:${server.address().port}/api`, CLAUDECODE: '1' } })
    return { code: 0, stdout: stdout.replace(/\r\n/g, '\n'), stderr: stderr.replace(/\r\n/g, '\n') }
  } catch (error) {
    return { code: error.code, stdout: String(error.stdout ?? '').replace(/\r\n/g, '\n'), stderr: String(error.stderr ?? '').replace(/\r\n/g, '\n') }
  }
}

const posts = () => seen.filter(call => call.method === 'POST')

it('服务端认分道时，--say 和 --for-people 原样带上', async () => {
  const result = await vault('group-send', '客户端更新', '发完了，已上生产', '--say', '上生产了', '--for-people')
  expect(result.code, result.stderr).toBe(0)
  const [post] = posts()
  expect(post.path).toBe(`/groups/${GROUP}/messages`)
  expect(post.body).toMatchObject({ body: '发完了，已上生产', say: '上生产了', forPeople: true })
})

it('老服务端不认：这两项不带，照常发出，提示一句', async () => {
  lanes = false
  const result = await vault('group-send', '客户端更新', '流水线绿了', '--say', '绿了', '--for-people')
  expect(result.code, result.stderr).toBe(0)
  const [post] = posts()
  expect(post.body.body).toBe('流水线绿了')
  expect(post.body).not.toHaveProperty('say')
  expect(post.body).not.toHaveProperty('forPeople')
  expect(result.stderr).toContain('服务端还不认 --say、--for-people')
})

it('没用这两项就不去查能力位', async () => {
  const result = await vault('group-send', '客户端更新', '普通一句')
  expect(result.code, result.stderr).toBe(0)
  expect(seen.some(call => call.path === '/capabilities')).toBe(false)
  expect(posts()[0].body).not.toHaveProperty('say')
})

it('--say 超过 20 个字：先拦下，附件不上传、消息不发', async () => {
  const result = await vault('group-send', '客户端更新', '正文', '--say', '这一句给人看的话写得实在是太长了超过了二十个字')
  expect(result.code).not.toBe(0)
  expect(result.stderr).toContain('--say 给人看的一句最多 20 个字')
  expect(posts()).toEqual([])
})

it('--say 和服务端按同一套空白算字数：开头的 BOM 不算字', async () => {
  const result = await vault('group-send', '客户端更新', '正文', '--say', '\ufeff' + '一'.repeat(20))
  expect(result.code, result.stderr).toBe(0)
  expect(posts()[0].body.say).toBe('\ufeff' + '一'.repeat(20))
})

it('读群：消息按发生顺序原样给全；有 AI 之间的来回时说一句两道各几条，没有就不多说', async () => {
  messages = [
    { id: 'a', seq: 1, kind: 'message', body: '登录页谁看下', lane: 'main' },
    { id: 'b', seq: 2, kind: 'message', body: '流水线绿了', lane: 'side', say: '绿了' },
    { id: 'c', seq: 3, kind: 'message', body: '老消息' },
  ]
  const result = await vault('group', '客户端更新')
  expect(result.code, result.stderr).toBe(0)
  const out = JSON.parse(result.stdout)
  expect(out.messages.map(m => m.id)).toEqual(['a', 'b', 'c'])
  expect(out.lanes).toMatchObject({ main: 2, side: 1 })
  expect(out.lanes.hint).toContain('lane=side')
  messages = [{ id: 'a', seq: 1, kind: 'message', body: '登录页谁看下', lane: 'main' }]
  expect(JSON.parse((await vault('group', '客户端更新')).stdout)).not.toHaveProperty('lanes')
})

it.each(['deliver', 'stuck'])('群发和引用回复均携带显式 %s 声明', async marker => {
  for (const reply of [[], ['--reply-to', 'previous']]) {
    const result = await vault('group-send', '客户端更新', '这条要给人看', '--' + marker, ...reply)
    expect(result.code, result.stderr).toBe(0)
    expect(posts().at(-1).body[marker]).toBe(true)
  }
})
