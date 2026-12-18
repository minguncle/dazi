// @vitest-environment node
// 正文超过单条 4000 字，send、group-send 不再报错让人手拆，全文存成一个 .md 附件随同一条发出，
// 正文留开头一段；带了值守 AI 打不开的文件（图片、PDF 这类），发送时当场提示发件人。服务端换成本机一个只记请求的假服务。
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

vi.setConfig({ testTimeout: PYTHON_CHILD_TIMEOUT_MS })

const assets = join(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'skill-assets')
const python = process.platform === 'win32' ? 'python' : 'python3'
const run = promisify(execFile)
const quiet = { CODEX_THREAD_ID: '', CODEX_TOOL_CALL_ID: '', ANTIGRAVITY_CONVERSATION_ID: '', ANTIGRAVITY_AGENT: '', DSH_SESSION_ID: '', CLAUDE_SESSION_ID: '', CLAUDE_CODE_SESSION_ID: '', CLAUDE_CONVERSATION_ID: '', DAZI_DUTY_ITEM: '', DAZI_DUTY_ID: '', DAZI_SESSION_ID: '' }
const GROUP = '9e0b0000-1111-4222-8333-444455556666'
let dir, server, seen, uploads

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'dazi-long-'))
  seen = []
  uploads = []
  server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const raw = Buffer.concat(chunks)
    const url = new URL(req.url, 'http://x')
    const path = url.pathname.replace(/^\/api\/kb-projects\/ps1\/skill-api\/context/, '')
    const reply = (status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)) }
    if (url.pathname === '/api/auth/me') return reply(200, { user: { id: 'chen', name: '陈小安' }, projects: [{ id: 'ps1', name: '陈小安的个人空间', personalSpace: true, role: 'owner' }] })
    if (path === '/messages/files' && req.method === 'POST') {
      uploads.push(raw.toString('utf8'))
      return reply(200, { fileId: `f${uploads.length}` })
    }
    const call = { method: req.method, path, body: raw.length ? JSON.parse(raw.toString('utf8')) : null }
    seen.push(call)
    if (path === '/messages/files/limits') return reply(200, { maxBytes: 50 * 1024 * 1024, singleMaxBytes: 50 * 1024 * 1024, chunked: false })
    if (path === '/capabilities') return reply(200, { groups: { available: true } })
    if (path === '/groups' && req.method === 'GET') return reply(200, { available: true, groups: [{ id: GROUP, name: 'claude专用', kind: 'topic', createdBy: { name: '陈小安' }, lastAt: '2026-12-10T03:00:00.000Z' }] })
    if (path === '/messages' && req.method === 'POST') return reply(200, { id: 'm1', kind: call.body.kind, to: '小雨', body: call.body.body })
    if (path === `/groups/${GROUP}/messages` && req.method === 'POST') return reply(200, { message: { id: 'g1', seq: 1, groupId: GROUP, kind: call.body.kind, body: call.body.body } })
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
    const { stdout, stderr } = await run(python, ['-B', join(assets, 'dazi.py'), ...args], { encoding: 'utf8', env: { ...process.env, DAZI_LANG: 'zh-CN', ...quiet, PYTHONIOENCODING: 'utf-8', DAZI_HOME: dir, DAZI_TOKEN: 'zyp_test', DAZI_URL: `http://127.0.0.1:${server.address().port}/api`, CLAUDECODE: '1' } })
    return { code: 0, stdout, stderr }
  } catch (error) {
    return { code: error.code, stdout: String(error.stdout ?? ''), stderr: String(error.stderr ?? '') }
  }
}
// 7,480 字左右的方案：标题一行，几段，每段末尾一个记号，好核对全文一字不少。
const LONG = ['# 审稿方案：纯玩悠游季', ...Array.from({ length: 20 }, (_, i) => `第 ${i + 1} 段：${'内容'.repeat(180)}【段尾${i + 1}】`)].join('\n')
const posts = path => seen.filter(call => call.method === 'POST' && call.path === path)

it('group-send --task 超长正文：一条发出，正文留开头加「全文在附件」，全文作为 .md 附件随这条上传', async () => {
  expect(LONG.length).toBeGreaterThan(7000)
  const result = await vault('group-send', 'claude专用', LONG, '--task')
  expect(result.code, result.stderr).toBe(0)
  const [post] = posts(`/groups/${GROUP}/messages`)
  expect(posts(`/groups/${GROUP}/messages`)).toHaveLength(1)
  expect(post.body.kind).toBe('task')
  expect([...post.body.body].length).toBeLessThanOrEqual(4000)
  expect(post.body.body.startsWith('# 审稿方案：纯玩悠游季')).toBe(true)
  expect(post.body.body).toContain(`正文共 ${LONG.length} 字，超过单条 4000 字，全文在附件《审稿方案：纯玩悠游季-全文.md》里`)
  expect(post.body.attachments).toEqual([{ fileId: 'f1' }])
  expect(uploads).toHaveLength(1)
  for (let i = 1; i <= 20; i++) expect(uploads[0]).toContain(`【段尾${i}】`)
  expect(uploads[0]).toContain('审稿方案：纯玩悠游季-全文.md')
  expect(result.stderr).toContain('全文已存成附件《审稿方案：纯玩悠游季-全文.md》随这条一起发出')
  // .md 是值守读得了的，不提示。
  expect(result.stderr).not.toContain('AI 打不开')
})

it('send 超长私信同样处理；不超长的照旧原样发、不加附件', async () => {
  const long = await vault('send', '小雨', LONG)
  expect(long.code, long.stderr).toBe(0)
  const [first] = posts('/messages')
  expect(first.body.body.length).toBeLessThanOrEqual(4000)
  expect(first.body.body).toContain('全文在附件')
  expect(uploads).toHaveLength(1)
  seen = []
  const short = await vault('send', '小雨', '在吗')
  expect(short.code, short.stderr).toBe(0)
  const [second] = posts('/messages')
  expect(second.body.body).toBe('在吗')
  expect(uploads).toHaveLength(1)
})

it('带图片、PDF：发送时提示值守里 AI 打不开、建议换 .md／.txt；带 .md 不提示', async () => {
  const png = join(dir, '截图.png'), md = join(dir, '方案.md')
  writeFileSync(png, 'png')
  writeFileSync(md, '# 方案')
  const warned = await vault('group-send', 'claude专用', '看下', '--file', png, '--file', md)
  expect(warned.code, warned.stderr).toBe(0)
  expect(warned.stderr).toContain('提示：《截图.png》对方开着值守时，AI 打不开')
  expect(warned.stderr).not.toContain('《方案.md》对方')
  const quietSend = await vault('send', '小雨', '看下', '--file', md)
  expect(quietSend.code, quietSend.stderr).toBe(0)
  expect(quietSend.stderr).not.toContain('AI 打不开')
})
