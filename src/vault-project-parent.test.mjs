// @vitest-environment node
import { expect, test, vi } from 'vitest'
import express from 'express'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PYTHON_CHILD_TIMEOUT_MS } from './test/python-timeouts.mjs'

// 每条用例都要起 Python 子进程，机器忙时光启动就要几秒，默认的 5 秒限时会误报。
vi.setConfig({ testTimeout: PYTHON_CHILD_TIMEOUT_MS })

const python = ['python3', 'python'].find(cmd => spawnSync(cmd, ['--version']).status === 0)
const vault = join(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'skill-assets', 'potluck.py')
const space = '11111111-2222-4333-8444-555555555555', hotel = '22222222-2222-4333-8444-555555555555', feed = '33333333-2222-4333-8444-555555555555'
const official = '44444444-2222-4333-8444-555555555555', other = '55555555-2222-4333-8444-555555555555'
const requestId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
// 甲负责「北山酒店」（上级，能看到两个下级的名字，只在信息流里）；「示例咖啡」是通过它的下级只读到的上级。
const projects = [
  { id: space, name: '甲的个人空间', client: '个人空间', role: 'owner', personalSpace: true },
  { id: feed, name: '北山酒店信息流', client: '北山酒店', role: 'member', parent: { id: hotel, name: '北山酒店' } },
  { id: hotel, name: '北山酒店', client: '北山酒店', role: 'owner', children: [{ id: feed, name: '北山酒店信息流' }, { id: official, name: '北山酒店官号' }] },
  { id: other, name: '示例咖啡', client: '示例咖啡', role: 'viewer', inherited: { from: [{ id: 'x', name: '示例咖啡双十一' }] } },
]

/** A stand-in server and a home directory of its own, so nothing of this machine's real login is read or written. */
async function setup(handler = () => ({ status: 404, body: { error: 'not found' } })) {
  const app = express(); app.use(express.json({ limit: '2mb' })); const requests = []
  app.use((req, res) => {
    if (req.url === '/auth/me') return res.json({ user: { id: 'u1', name: '甲' }, projects })
    requests.push({ method: req.method, url: decodeURIComponent(req.url), body: req.body })
    const reply = handler({ method: req.method, url: decodeURIComponent(req.url), body: req.body })
    res.status(reply.status || 200).json(reply.body ?? {})
  })
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  const home = await mkdtemp(join(tmpdir(), 'vault-parent-home-')), dir = await mkdtemp(join(tmpdir(), 'vault-parent-work-')), config = join(dir, 'config.json')
  const base = `http://127.0.0.1:${server.address().port}`
  await writeFile(config, JSON.stringify({ platformApiBaseUrl: base, credential: 'test-token', projectId: space }))
  const env = { ...process.env, POTLUCK_HOME: home, POTLUCK_TOKEN: 'test-token', POTLUCK_PROJECT: feed, POTLUCK_URL: base }
  const run = args => new Promise(resolve => { const child = spawn(python, [vault, '--config', config, ...args], { cwd: dir, env }); let stdout = '', stderr = ''; child.stdout.on('data', b => { stdout += b }); child.stderr.on('data', b => { stderr += b }); child.on('close', code => resolve({ code, stdout, stderr })) })
  return { run, requests, close: async () => { await new Promise(resolve => server.close(resolve)); await rm(home, { recursive: true, force: true }); await rm(dir, { recursive: true, force: true }) } }
}
const api = `/kb-projects/${space}/skill-api/context`
const warning = '挂上之后，「北山酒店信息流」里能读的人就能搜到、读到「北山酒店」的全部内容（只读，不能写、不进成员名单）'

test.skipIf(!python)('projects lists children under their parent and marks a parent that is only read through a child', async () => {
  const server = await setup()
  try {
    const listed = await server.run(['projects'])
    expect(listed.code).toBe(0)
    expect(listed.stdout.split(/\r?\n/).filter(Boolean)).toEqual([
      '项目\t客户\t角色\tID',
      `甲的个人空间\t个人空间\towner\t${space}`,
      `北山酒店\t北山酒店\towner\t${hotel}`,
      `  └ 北山酒店信息流\t北山酒店\tmember\t${feed}`,
      `  └ 北山酒店官号\t\t下级项目（你不在里面）\t${official}`,
      `示例咖啡\t示例咖啡\t只读·来自下级「示例咖啡双十一」\t${other}`,
    ])
  } finally { await server.close() }
})

test.skipIf(!python)('project-parent shows, files and ends a link from the personal space, and puts the warning in front of the person', async () => {
  const server = await setup(({ method, url, body }) => {
    if (method === 'GET' && url.startsWith(`${api}/project-parent?`)) return { body: { project: { id: feed, name: '北山酒店信息流' }, parent: { id: hotel, name: '北山酒店' }, canManage: false, pending: [] } }
    if (method === 'POST' && url === `${api}/project-parent`) return { body: { status: body.parent === '北山酒店' ? 'pending' : 'linked', request: { id: requestId }, impact: { parentEntries: 12, newReaders: 3 }, warning } }
    if (method === 'POST' && url === `${api}/project-parent/clear`) return { body: { status: 'cleared', child: { id: feed, name: '北山酒店信息流' }, parent: { id: hotel, name: '北山酒店' } } }
    return { status: 404, body: { error: 'not found' } }
  })
  try {
    // No project named: the one in use (here POTLUCK_PROJECT).
    const shown = await server.run(['project-parent'])
    expect(shown.code).toBe(0)
    expect(JSON.parse(shown.stdout).parent).toEqual({ id: hotel, name: '北山酒店' })
    expect(server.requests.at(-1)).toMatchObject({ method: 'GET', url: `${api}/project-parent?project=${feed}` })
    const named = await server.run(['project-parent', '北山酒店官号'])
    expect(named.code).toBe(0)
    expect(server.requests.at(-1).url).toBe(`${api}/project-parent?project=北山酒店官号`)

    const asked = await server.run(['project-parent', '北山酒店信息流', '--to', '北山酒店', '--reason', '同一个客户'])
    expect(asked.code).toBe(0)
    expect(server.requests.at(-1)).toMatchObject({ method: 'POST', url: `${api}/project-parent`, body: { project: '北山酒店信息流', parent: '北山酒店', reason: '同一个客户' } })
    expect(JSON.parse(asked.stdout)).toMatchObject({ status: 'pending', impact: { parentEntries: 12, newReaders: 3 } })
    expect(asked.stderr).toContain('注意：' + warning)

    const cleared = await server.run(['--project', '北山酒店信息流', 'project-parent', '--clear'])
    expect(cleared.code).toBe(0)
    expect(server.requests.at(-1)).toMatchObject({ method: 'POST', url: `${api}/project-parent/clear`, body: { project: feed } })
    expect(JSON.parse(cleared.stdout).status).toBe('cleared')

    const both = await server.run(['project-parent', '北山酒店信息流', '--to', '北山酒店', '--clear'])
    expect(both.code).toBe(1)
    expect(both.stderr).toContain('--to 和 --clear 只能选一个')
  } finally { await server.close() }
})

test.skipIf(!python)('requests are listed, approved, rejected with a reason and taken back; a refusal comes out as the server said it', async () => {
  const server = await setup(({ method, url }) => {
    if (method === 'GET' && url.startsWith(`${api}/project-parent/requests`)) return { body: { incoming: [{ id: requestId, child: { name: '北山酒店信息流' }, parent: { name: '北山酒店' }, status: 'pending' }], outgoing: [] } }
    if (method === 'POST' && url === `${api}/project-parent/requests/aaaaaaaa/approve`) return { body: { status: 'linked', warning } }
    if (method === 'POST' && url === `${api}/project-parent/requests/aaaaaaaa/reject`) return { body: { status: 'rejected' } }
    if (method === 'POST' && url === `${api}/project-parent/requests/aaaaaaaa/cancel`) return { status: 403, body: { error: '只有发起人、下级项目的负责人或管理员能撤回这条申请' } }
    return { status: 404, body: { error: 'not found' } }
  })
  try {
    const listed = await server.run(['project-parent-requests'])
    expect(JSON.parse(listed.stdout).incoming[0].id).toBe(requestId)
    expect(server.requests.at(-1).url).toBe(`${api}/project-parent/requests?status=pending`)
    await server.run(['project-parent-requests', '--status', 'all'])
    expect(server.requests.at(-1).url).toBe(`${api}/project-parent/requests?status=all`)

    const approved = await server.run(['project-parent-approve', 'aaaaaaaa'])
    expect(approved.code).toBe(0)
    expect(server.requests.at(-1)).toMatchObject({ method: 'POST', body: {} })
    expect(approved.stderr).toContain('注意：' + warning)
    const rejected = await server.run(['project-parent-reject', 'aaaaaaaa', '--reason', '先不挂'])
    expect(rejected.code).toBe(0)
    expect(server.requests.at(-1)).toMatchObject({ url: `${api}/project-parent/requests/aaaaaaaa/reject`, body: { reason: '先不挂' } })
    const cancelled = await server.run(['project-parent-cancel', 'aaaaaaaa'])
    expect(cancelled.code).toBe(1)
    expect(cancelled.stderr).toContain('只有发起人、下级项目的负责人或管理员能撤回这条申请')
  } finally { await server.close() }
})

test.skipIf(!python)('search says which results came from the parent project, and --no-parent keeps to this project', async () => {
  const fromParent = { uri: 'viking://resources/客户/北山酒店/北山酒店/沉淀/2026-11-01_入住政策', origin: '来自上级项目「北山酒店」', from: { kind: 'parent', projectId: hotel, name: '北山酒店' }, score: 0.9, abstract: '' }
  const own = { uri: 'viking://resources/客户/北山酒店/北山酒店信息流/沉淀/2026-11-20_投放口径', origin: '本项目', score: 0.7, abstract: '' }
  let old = false
  const server = await setup(({ method, url, body }) => {
    if (method !== 'POST' || url !== `/kb-projects/${feed}/skill-api/context/search`) return { status: 404, body: { error: 'not found' } }
    // A server from before projects had parents refuses the field it does not know.
    if (old && 'parent' in body) return { status: 400, body: { error: '请求包含不支持的字段' } }
    return { body: { root: 'x', resources: body.parent === false ? [own] : [fromParent, own], warnings: [], suggestedTools: [] } }
  })
  try {
    const found = await server.run(['search', '入住政策'])
    expect(found.code).toBe(0)
    expect(JSON.parse(found.stdout).resources.map(r => r.origin)).toEqual(['来自上级项目「北山酒店」', '本项目'])
    expect(found.stderr).toContain('其中 1 条来自上级项目「北山酒店」')
    // By default the field is not sent at all, so an older server is asked exactly as before.
    expect('parent' in server.requests.at(-1).body).toBe(false)

    const alone = await server.run(['search', '入住政策', '--no-parent'])
    expect(alone.code).toBe(0)
    expect(server.requests.at(-1).body).toMatchObject({ query: '入住政策', parent: false })
    expect(JSON.parse(alone.stdout).resources.map(r => r.origin)).toEqual(['本项目'])
    expect(alone.stderr).not.toContain('来自上级项目')

    old = true
    const before = server.requests.length
    const fallback = await server.run(['search', '入住政策', '--no-parent'])
    expect(fallback.code).toBe(0)
    expect(server.requests.slice(before).map(r => 'parent' in r.body)).toEqual([true, false])
  } finally { await server.close() }
})
