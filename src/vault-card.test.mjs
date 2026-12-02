// @vitest-environment node
// potluck.py 发卡片：send --card、group-send --card 读本地的卡片 JSON 文件，原样放进请求体的 card；正文和卡片不能同时给；
// 文件读不了或不是 JSON 对象时说清楚，不发请求。服务端换成本机一个只记请求的假服务，不连任何真地址。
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
const CARD = {
  header: { title: '【技能市场 工具发布】示例一站式视频工作室', subtitle: 'examples/video-studio', color: 'teal' },
  elements: [
    { type: 'markdown', text: '新版本可以装了。' },
    { type: 'actions', buttons: [{ text: '查看详情', action: 'link', url: 'https://skills.example.test/skills/example' }] },
  ],
}
let dir, server, seen

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'zy-vault-card-'))
  seen = []
  // The server as far as these commands reach it: who I am, my groups, and the two places a message is posted.
  server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const url = new URL(req.url, 'http://x'), body = raw ? JSON.parse(raw) : null
    const call = { method: req.method, path: url.pathname.replace(/^\/api\/kb-projects\/ps1\/skill-api\/context/, ''), body }
    if (!url.pathname.startsWith('/api/auth/')) seen.push(call)
    const reply = (status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)) }
    if (url.pathname === '/api/auth/me') return reply(200, { user: { id: 'wang', name: '王小明' }, projects: [{ id: 'ps1', name: '王小明的个人空间', personalSpace: true, role: 'owner' }] })
    if (call.path === '/groups' && req.method === 'GET') return reply(200, { available: true, groups: [{ id: GROUP, name: '技能市场更新', kind: 'topic', createdBy: { name: '王小明' }, lastAt: '2026-11-28T03:00:00.000Z' }] })
    if (call.path === '/messages' && req.method === 'POST') return reply(200, { id: 'm1', kind: 'message', to: '彭小凡', body: '卡片', card: body?.card ?? null })
    if (call.path === `/groups/${GROUP}/messages` && req.method === 'POST') return reply(200, { message: { id: 'g1', seq: 1, groupId: GROUP, kind: 'message', body: '卡片', card: body?.card ?? null } })
    reply(404, { error: '没有这个地址' })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
})
afterEach(async () => {
  server.close()
  rmSync(dir, { recursive: true, force: true })
})

/** potluck.py as a person runs it from Claude Code: the token and address from the environment, nothing saved. */
async function vault(...args) {
  try {
    const { stdout, stderr } = await run(python, ['-B', join(assets, 'potluck.py'), ...args], { encoding: 'utf8', env: { ...process.env, ...quiet, PYTHONIOENCODING: 'utf-8', POTLUCK_HOME: dir, POTLUCK_TOKEN: 'zyp_test', POTLUCK_URL: `http://127.0.0.1:${server.address().port}/api`, CLAUDECODE: '1' } })
    return { code: 0, stdout: stdout.replace(/\r\n/g, '\n'), stderr: stderr.replace(/\r\n/g, '\n') }
  } catch (error) {
    return { code: error.code, stdout: String(error.stdout ?? '').replace(/\r\n/g, '\n'), stderr: String(error.stderr ?? '').replace(/\r\n/g, '\n') }
  }
}

const cardFile = (value = CARD, name = 'card.json') => {
  const path = join(dir, name)
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value), 'utf8')
  return path
}
const posts = () => seen.filter(call => call.method === 'POST')

it('send --card posts the card from the file as it is, with no body', async () => {
  const result = await vault('send', '彭小凡', '--card', cardFile())
  expect(result.code, result.stderr).toBe(0)
  const [post] = posts()
  expect(post.path).toBe('/messages')
  expect(post.body.card).toEqual(CARD)
  expect(post.body.body ?? '').toBe('')
})

it('group-send --card posts the card to the group the name points at', async () => {
  const result = await vault('group-send', '技能市场更新', '--card', cardFile())
  expect(result.code, result.stderr).toBe(0)
  const [post] = posts()
  expect(post.path).toBe(`/groups/${GROUP}/messages`)
  expect(post.body.card).toEqual(CARD)
  expect(post.body.body ?? '').toBe('')
})

it('a card and words together, or a card file that is not a JSON object, are refused before anything is sent', async () => {
  for (const args of [
    ['send', '彭小凡', '也写了正文', '--card', cardFile()],
    ['group-send', '技能市场更新', '也写了正文', '--card', cardFile()],
  ]) {
    const result = await vault(...args)
    expect(result.code, args.join(' ')).not.toBe(0)
    expect(result.stderr + result.stdout).toContain('--card 不能和正文同时使用')
  }
  for (const [content, said] of [['{"header": ', '卡片文件读不了'], ['["不是对象"]', '卡片文件必须是 JSON 对象']]) {
    const result = await vault('send', '彭小凡', '--card', cardFile(content, 'bad.json'))
    expect(result.code, content).not.toBe(0)
    expect(result.stderr + result.stdout).toContain(said)
  }
  const missing = await vault('send', '彭小凡', '--card', join(dir, 'no-such-card.json'))
  expect(missing.code).not.toBe(0)
  expect(missing.stderr + missing.stdout).toContain('卡片文件读不了')
  expect(posts()).toEqual([])
})
