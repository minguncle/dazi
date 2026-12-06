// @vitest-environment node
// 定时消息命令通过本机假服务验证，不访问真实账号。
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

// 每条用例都要起 Python 子进程，机器忙时光启动就要几秒，默认的 5 秒限时会误报。
vi.setConfig({ testTimeout: PYTHON_CHILD_TIMEOUT_MS })

const assets = join(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'skill-assets')
const python = process.platform === 'win32' ? 'python' : 'python3'
const run = promisify(execFile)
const quiet = { DAZI_DOUBAO_TASK: '', CODEBUDDY_SESSION_ID: '', CODEX_THREAD_ID: '', CODEX_TOOL_CALL_ID: '', ANTIGRAVITY_CONVERSATION_ID: '', ANTIGRAVITY_AGENT: '', DSH_SESSION_ID: '', CLAUDE_SESSION_ID: '', CLAUDE_CODE_SESSION_ID: '', CLAUDE_CONVERSATION_ID: '' }
const ID = '12345678-abcd-4321-aaaa-123456789abc'
const view = { id: ID, to: '陈小安', body: '周一提醒', sendAtText: '2026-12-07 10:00' }
let dir, server, seen

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'dazi-scheduled-'))
  seen = []
  server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const url = new URL(req.url, 'http://local')
    const call = { method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body: raw ? JSON.parse(raw) : null }
    const reply = data => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)) }
    if (url.pathname === '/api/auth/me') return reply({ user: { id: 'test', name: '测试' }, projects: [{ id: 'ps1', name: '个人空间', personalSpace: true, role: 'owner' }] })
    seen.push(call)
    reply(req.method === 'GET' ? { messages: [view] } : view)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
})
afterEach(async () => {
  await new Promise(resolve => server.close(resolve))
  rmSync(dir, { recursive: true, force: true })
})

async function vault(...args) {
  try {
    const { stdout, stderr } = await run(python, ['-B', join(assets, 'dazi.py'), ...args], { encoding: 'utf8', env: { ...process.env, ...quiet, PYTHONIOENCODING: 'utf-8', DAZI_LANG: 'zh-CN', DAZI_HOME: dir, DAZI_PROJECT: '', DAZI_TOKEN: 'dazi_test_fixture', DAZI_URL: `http://127.0.0.1:${server.address().port}/api`, CLAUDECODE: '1' } })
    return { code: 0, stdout, stderr }
  } catch (error) {
    return { code: error.code, stdout: error.stdout ?? '', stderr: error.stderr ?? '' }
  }
}
const base = '/api/kb-projects/ps1/skill-api/context/messages/scheduled'

it('send --at 只创建定时文字，JSON 和排期提示分别输出', async () => {
  const result = await vault('send', '陈小安', '周一提醒', '--at', '2026-12-07 10:00', '--task', '--agent', 'codex')
  expect(result.code, result.stderr).toBe(0)
  expect(seen).toEqual([{ method: 'POST', path: base, query: {}, body: { to: '陈小安', body: '周一提醒', sendAt: '2026-12-07 10:00', kind: 'task', agent: 'codex', fromAgent: 'claude' } }])
  expect(JSON.parse(result.stdout)).toEqual(view)
  expect(result.stderr.trim()).toBe('已排上：2026-12-07 10:00（北京时间）发给 陈小安，编号 12345678。查看 dazi scheduled，取消 dazi scheduled-cancel 12345678')
})

it.each([['--file', '/missing'], ['--attach', 'uri'], ['--card', '/missing'], ['--department', '部门'], ['--separate'], ['--request-id', 'retry']])('定时发送拒绝不支持的选项 %s，不上传或发送', async (...option) => {
  const result = await vault('send', '陈小安', '文字', '--at', '2026-12-07 10:00', ...option)
  expect(result.code).toBe(1)
  expect(result.stderr).toContain('定时发送第一版只发文字，不能带附件、卡片或按部门发')
  expect(seen).toEqual([])
})

it.each([[], ['--all']])('scheduled 列表和全部记录开关 %j', async (...flags) => {
  const result = await vault('scheduled', ...flags)
  expect(result.code, result.stderr).toBe(0)
  expect(seen).toEqual([{ method: 'GET', path: base, query: flags.length ? { all: '1' } : {}, body: null }])
  expect(JSON.parse(result.stdout)).toEqual({ messages: [view] })
})

it('scheduled-edit 仅提交指定修改，支持前八位编号', async () => {
  const result = await vault('scheduled-edit', '12345678', '--at', '2026-12-08 10:00', '--body', '改后正文', '--notice')
  expect(result.code, result.stderr).toBe(0)
  expect(seen).toEqual([{ method: 'POST', path: base + '/12345678', query: {}, body: { sendAt: '2026-12-08 10:00', body: '改后正文', kind: 'message' } }])
  expect(JSON.parse(result.stdout)).toEqual(view)
})

it('scheduled-edit 至少有一项；单独 --task 可以修改', async () => {
  const empty = await vault('scheduled-edit', ID)
  expect(empty.code).toBe(1)
  expect(empty.stderr).toContain('至少填写')
  expect(seen).toEqual([])
  const result = await vault('scheduled-edit', ID, '--task')
  expect(result.code, result.stderr).toBe(0)
  expect(seen[0].body).toEqual({ kind: 'task' })
})

it('scheduled-cancel 发送取消请求并保留返回视图', async () => {
  const result = await vault('scheduled-cancel', '12345678')
  expect(result.code, result.stderr).toBe(0)
  expect(seen).toEqual([{ method: 'POST', path: base + '/12345678/cancel', query: {}, body: {} }])
  expect(JSON.parse(result.stdout)).toEqual(view)
})
