// @vitest-environment node
import { expect, test } from 'vitest'
import express from 'express'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PYTHON_CHILD_TIMEOUT_MS } from './test/python-timeouts.mjs'

const python = ['python3', 'python'].find(cmd => spawnSync(cmd, ['--version']).status === 0)
const vault = join(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'skill-assets', 'dazi.py')
const p1 = '11111111-2222-4333-8444-555555555555'
const p2 = '22222222-2222-4333-8444-555555555555'
const conflict = id => ({ id, project: { id: p2, name: '项目二' }, status: 'open', question: '哪个说法正确？', mine: 'new', new: { title: '新条目', author: { id: 'u1', name: '甲' }, quote: '新原话', time: '现状' }, existing: { uri: 'old-uri', title: '旧条目', author: { id: 'u2', name: '乙' }, stored: '2026-11-18', quote: '旧原话', time: '现状', isClaim: true }, answers: [] })

async function fakeServer(handler) {
  const app = express(); app.use(express.json())
  const requests = []
  app.use((req, res, next) => { if (req.url === '/auth/me') return res.json({ user: { id: 'u1', name: '甲' }, projects: [{ id: p1, name: '项目一', personalSpace: true }, { id: p2, name: '项目二' }] }); next() });
  app.use((req, res) => { requests.push({ method: req.method, url: req.url, body: req.body }); const reply = handler({ method: req.method, url: req.url, body: req.body }); res.status(reply.status || 200).json(reply.body ?? {}) })
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  const home = await mkdtemp(join(tmpdir(), 'vault-conflicts-home-'))
  const dir = await mkdtemp(join(tmpdir(), 'vault-conflicts-work-'))
  const config = join(dir, 'config.json')
  await writeFile(config, JSON.stringify({ platformApiBaseUrl: `http://127.0.0.1:${server.address().port}`, credential: 'test-token', projectId: p1 }))
  const env = { ...process.env, DAZI_HOME: home, DAZI_TOKEN: 'test-token', DAZI_PROJECT: '', DAZI_URL: 'http://127.0.0.1:' + server.address().port }
  const run = (args, input = '') => new Promise(resolve => { const child = spawn(python, [vault, '--config', config, ...args], { cwd: dir, env }); let stdout = '', stderr = ''; child.stdout.on('data', b => { stdout += b }); child.stderr.on('data', b => { stderr += b }); child.on('close', code => resolve({ code, stdout, stderr })) ; child.stdin.end(input) })
  return { run, requests, dir, close: async () => { await new Promise(resolve => server.close(resolve)); await rm(home, { recursive: true, force: true }); await rm(dir, { recursive: true, force: true }) } }
}

test('conflicts empty output', async () => {
  const server = await fakeServer(() => ({ body: { available: true, conflicts: [] } }))
  try { const result = await server.run(['--project', p1, 'conflicts', '--here']); expect(result.code).toBe(0); expect(JSON.parse(result.stdout)).toEqual({ conflicts: [] }); expect(server.requests.at(-1).url).toContain('here=1'); expect(server.requests.at(-1).url).toContain('status=open') } finally { await server.close() }
})

test('conflicts filters and full row output', async () => {
  const server = await fakeServer(() => ({ body: { available: true, conflicts: [conflict('abcdef0123456789')] } }))
  try { const result = await server.run(['--project', p1, 'conflicts', '--all']); expect(result.stdout).toContain('项目二'); expect(result.stdout).toContain('哪个说法正确？'); expect(result.stdout).toContain('新原话'); expect(result.stdout).toContain('旧原话'); expect(result.stdout).toContain('abcdef01'); expect(server.requests.at(-1).url).toContain('status=all') } finally { await server.close() }
})

test('conflicts unavailable for available false and 404', async () => {
  for (const reply of [{ body: { available: false, conflicts: [] } }, { status: 404, body: { error: 'not found' } }]) {
    const server = await fakeServer(() => reply)
    try { const result = await server.run(['--project', p1, 'conflicts']); expect(result.code).toBe(0); expect(result.stdout).toContain('口径核对尚未开放') } finally { await server.close() }
  }
})

// The command-line helper starts a Python process for each lookup; allow slow worker startup.
test('conflict prefix lookup unique, multiple and missing', async () => {
  for (const [prefix, expected] of [['abcdef01', 0], ['missing1', 1]]) {
    const server = await fakeServer(() => ({ body: { available: true, conflicts: [conflict('abcdef0123456789')] } }))
    try { const result = await server.run(['--project', p1, 'conflict', prefix]); expect(result.code).toBe(expected); if (!expected) expect(result.stdout).toContain('abcdef0123456789') } finally { await server.close() }
  }
  const server = await fakeServer(() => ({ body: { available: true, conflicts: [conflict('abcdef0123456789'), conflict('abcdef01ffffeeee')] } }))
  try { const result = await server.run(['--project', p1, 'conflict', 'abcdef01']); expect(result.code).toBe(1); expect(result.stderr).toContain('abcdef01'); expect(server.requests).toHaveLength(1) } finally { await server.close() }
}, PYTHON_CHILD_TIMEOUT_MS)

test.each([
  ['new', ['--pick', 'new'], { pick: 'new' }],
  ['existing', ['--pick', 'existing'], { pick: 'existing' }],
  ['other', ['--other', '第三种说法'], { pick: 'other', statement: '第三种说法' }],
  ['not-conflict', ['--not-conflict', '两条说的不是一回事', '--note', '附加说明'], { pick: 'not_conflict', note: '两条说的不是一回事\n附加说明' }],
])('conflict answer %s uses owning project and request body', async (_name, flags, expected) => {
  const server = await fakeServer(({ method, url }) => url.includes('/conflicts') && method === 'GET' ? { body: { available: true, conflicts: [conflict('abcdef0123456789')] } } : { body: { conflict: conflict('abcdef0123456789') } })
  try { const result = await server.run(['--project', p1, 'conflict', 'abcdef01', ...flags]); expect(result.code).toBe(0); const request = server.requests.at(-1); expect(request.method).toBe('POST'); expect(request.url).toContain(`/kb-projects/${p2}/skill-api/context/conflicts/abcdef0123456789/answer`); expect(request.body).toMatchObject(expected) } finally { await server.close() }
})

test('conflict --reapply posts the full id in the owning project and prints the result', async () => {
  const id = 'abcdef0123456789'
  const restored = { id, restored: [{ uri: 'old-uri', from: '已过期', to: '有效' }] }
  const server = await fakeServer(({ method }) => method === 'GET'
    ? { body: { available: true, conflicts: [{ ...conflict(id), status: 'resolved', mine: 'owner' }] } }
    : { body: restored })
  try {
    const result = await server.run(['--project', p1, 'conflict', 'abcdef01', '--reapply'])
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual(restored)
    expect(server.requests.at(-1)).toMatchObject({
      method: 'POST', url: `/kb-projects/${p2}/skill-api/context/conflicts/${id}/reapply`, body: {},
    })
  } finally { await server.close() }
}, PYTHON_CHILD_TIMEOUT_MS)

test('closed conflict returns exit code 1', async () => {
  const server = await fakeServer(({ method }) => method === 'GET' ? { body: { available: true, conflicts: [conflict('abcdef0123456789')] } } : { status: 409, body: { code: 'FACT_CONFLICT_CLOSED', error: 'closed' } })
  try { const result = await server.run(['--project', p1, 'conflict', 'abcdef01', '--pick', 'new']); expect(result.code).toBe(1); expect(result.stderr).toContain('这张冲突单已经了结') } finally { await server.close() }
})

test('import conflict responses preserve old and new output', async () => {
  for (const reply of [{ status: 409, body: { code: 'CONTEXT_CONFLICT', conflicts: [{ question: '哪个说法正确？', newQuote: '新原话', existing: { title: '旧条目', author: '乙', stored: '2026-11-18', quote: '旧原话' } }] } }, { status: 409, body: { code: 'CONTEXT_CONFLICT', candidates: [{ title: '旧相似条目' }] } }]) {
    const server = await fakeServer(() => reply)
    try { const result = await server.run(['--project', p1, 'import', '-', '--title', '新', '--type', '决策', '--author', '甲'], '这是足够长的正文内容'); expect(result.code).toBe(2); if (reply.body.conflicts) { expect(result.stderr).toContain('冲突点：'); expect(result.stderr).toContain('现行说法：'); expect(result.stderr).toContain('先把冲突点告诉用户') } else { expect(result.stderr).toContain('确认后加 --confirm-conflicts 重试') } } finally { await server.close() }
  }
  const server = await fakeServer(() => ({ body: { uri: 'new-uri', conflicts: [{ id: 'abcdef0123456789' }] } }))
  try { const result = await server.run(['--project', p1, 'import', '-', '--title', '新', '--type', '决策', '--author', '甲'], '这是足够长的正文内容'); expect(result.code).toBe(0); expect(result.stderr).toContain('这条已标成待确认'); expect(result.stdout).toContain('abcdef01') } finally { await server.close() }
})

test('conflicts --shadow asks the project in use, not the personal space, for what the check only recorded', async () => {
  const server = await fakeServer(() => ({ body: { available: true, mode: 'record', conflicts: [{ ...conflict('abcdef0123456789'), status: 'shadow', mine: 'owner' }] } }))
  try {
    // The project this directory works in is p2; the personal space (where the plain list is asked) is p1.
    const config = JSON.parse(await readFile(join(server.dir, 'config.json'), 'utf8'))
    await writeFile(join(server.dir, 'config.json'), JSON.stringify({ ...config, projectId: p2 }))
    const plain = await server.run(['conflicts'])
    expect(plain.code).toBe(0); expect(server.requests.at(-1).url).toContain(`/kb-projects/${p1}/skill-api/context/conflicts`); expect(server.requests.at(-1).url).toContain('status=open')
    const shadow = await server.run(['conflicts', '--shadow'])
    expect(shadow.code).toBe(0)
    const request = server.requests.at(-1)
    expect(request.url).toContain(`/kb-projects/${p2}/skill-api/context/conflicts`); expect(request.url).toContain('status=shadow'); expect(request.url).toContain('here=1')
    expect(JSON.parse(shadow.stdout).conflicts).toHaveLength(1); expect(shadow.stdout).toContain('abcdef01')
  } finally { await server.close() }
})

test('conflict labels expose new server fields and reject a pick the server does not offer', async () => {
  const row = { ...conflict('abcdef0123456789'), source: 'scan', canAnswer: true, picks: ['existing'], group: { id: 'g-1', messageId: 'm-1' } }
  const server = await fakeServer(({ method, url }) => method === 'GET' && url.includes('/conflicts/') ? { body: { conflict: row } } : { body: { available: true, conflicts: [row] } })
  try {
    const listed = await server.run(['--project', p1, 'conflicts'])
    const item = JSON.parse(listed.stdout).conflicts[0]
    expect(item).toMatchObject({ source: 'scan', canAnswer: true, picks: ['existing'], inGroup: true })
    const rejected = await server.run(['--project', p1, 'conflict', 'abcdef01', '--pick', 'new'])
    expect(rejected.code).toBe(2)
    expect(rejected.stderr).toContain('你在这张冲突单上不能选这一项，可选的有：existing')
    expect(server.requests.filter(request => request.method === 'POST')).toHaveLength(0)
  } finally { await server.close() }
  const oldServer = await fakeServer(() => ({ body: { available: true, conflicts: [conflict('abcdef0123456789')] } }))
  try {
    const old = await oldServer.run(['--project', p1, 'conflicts'])
    const item = JSON.parse(old.stdout).conflicts[0]
    expect(item.inGroup).toBe(false)
    expect(item).not.toHaveProperty('canAnswer')
    expect(item).not.toHaveProperty('picks')
  } finally { await oldServer.close() }
})

test('a conflict the person can no longer answer is left to the server, which says why', async () => {
  const row = { ...conflict('abcdef0123456789'), status: 'resolved', canAnswer: false, picks: [] }
  const server = await fakeServer(({ method }) => method === 'GET' ? { body: { available: true, conflicts: [row] } } : { status: 409, body: { code: 'FACT_CONFLICT_CLOSED', error: 'closed' } })
  try {
    const result = await server.run(['--project', p1, 'conflict', 'abcdef01', '--pick', 'new'])
    expect(result.code).toBe(1); expect(result.stderr).toContain('这张冲突单已经了结'); expect(result.stderr).not.toContain('不能选这一项')
    expect(server.requests.filter(request => request.method === 'POST')).toHaveLength(1)
  } finally { await server.close() }
})

test('sweep commands use the project route, add local times, and handle old servers', async () => {
  const server = await fakeServer(({ method, url }) => {
    if (url.includes('/conflicts/sweep')) {
      if (method === 'POST') return { body: { started: true } }
      return { body: { available: true, sweep: { at: '2026-11-20T01:02:00.000Z', nextAt: '2026-11-23T01:00:00.000Z', checked: 4, opened: 1, skipped: 2, failed: 1 }, nextAt: '2026-11-23T01:00:00.000Z' } }
    }
    return { status: 404, body: { error: 'not found' } }
  })
  try {
    const result = await server.run(['--project', p2, 'conflicts', '--sweep'])
    expect(result.code).toBe(0)
    const output = JSON.parse(result.stdout)
    expect(output.sweep).toMatchObject({ atLocal: '11-20 09:02', nextAtLocal: '11-23 09:00' })
    expect(output.nextAtLocal).toBe('11-23 09:00')
    expect(server.requests.at(-1).url).toContain(`/kb-projects/${p2}/skill-api/context/conflicts/sweep`)
    const started = await server.run(['--project', p2, 'conflicts', '--sweep-now'])
    expect(started.code).toBe(0); expect(started.stdout).toContain('已开始巡检')
  } finally { await server.close() }
  const oldServer = await fakeServer(() => ({ status: 404, body: { error: 'not found' } }))
  try {
    const old = await oldServer.run(['--project', p2, 'conflicts', '--sweep'])
    expect(old.code).toBe(0); expect(old.stdout).toContain('巡检尚未开放')
  } finally { await oldServer.close() }
})

test.each([403, 409, 429])('sweep HTTP %s prints the server error and exits 2', async status => {
  const server = await fakeServer(() => ({ status, body: { error: `巡检错误 ${status}` } }))
  try {
    const result = await server.run(['--project', p2, 'conflicts', '--sweep'])
    expect(result.code).toBe(2); expect(result.stderr).toContain(`巡检错误 ${status}`); expect(result.stderr).not.toContain('Traceback')
  } finally { await server.close() }
})

test('import-batch records conflict and continues with next item', async () => {
  let imports = 0; const server = await fakeServer(({ method, url }) => method === 'POST' && url.endsWith('/import') && ++imports === 1 ? { status: 409, body: { code: 'CONTEXT_CONFLICT', conflicts: [{ question: '哪个说法正确？' }] } } : { body: { uri: 'stored-uri' } })
  try { const first = join(server.dir, 'one.md'), second = join(server.dir, 'two.md'), manifest = join(server.dir, 'items.json'); await writeFile(first, '第一条正文内容'); await writeFile(second, '第二条正文内容'); await writeFile(manifest, JSON.stringify([{ project: p1, file: 'one.md', title: '一', type: '决策' }, { project: p1, file: 'two.md', title: '二', type: '决策' }])); const result = await server.run(['import-batch', manifest]); expect(result.code).toBe(1); const output = JSON.parse(result.stdout); expect(output.failed[0].error).toContain('哪个说法正确？'); expect(output.saved).toBe(1); expect(server.requests.filter(r => r.url.endsWith('/import'))).toHaveLength(2) } finally { await server.close() }
})

// 项目群只进开群的人和点名的人（2026-11-27）：--project 可以和 --members 一起用，不点名就只有自己。
test('group-new --project sends the people picked with --members, and nobody else when none are', async () => {
  const people = [{ id: 'u2', name: '乙' }, { id: 'u3', name: '丙' }]
  const server = await fakeServer(({ method, url }) => {
    if (url.startsWith('/auth/users')) {
      const q = new URL(url, 'http://local').searchParams.get('q')
      return { body: { users: people.filter(p => p.name === q || p.id === q) } }
    }
    if (method === 'POST' && url.endsWith('/groups')) return { body: { group: { id: 'g1', name: '项目二', kind: 'project', memberCount: 3 } } }
    return { status: 404, body: { error: 'unexpected' } }
  })
  const posted = () => server.requests.filter(r => r.method === 'POST').at(-1)?.body
  try {
    const picked = await server.run(['group-new', '--project', '项目二', '--members', '乙,丙'])
    expect(picked.code).toBe(0)
    expect(posted()).toEqual({ name: '项目二', purpose: '', projectId: p2, memberIds: ['u2', 'u3'] })
    const alone = await server.run(['group-new', '--project', '项目二'])
    expect(alone.code).toBe(0)
    expect(posted()).toEqual({ name: '项目二', purpose: '', projectId: p2, memberIds: [] })
    const before = server.requests.length
    const nobody = await server.run(['group-new', '话题'])
    expect(nobody.code).not.toBe(0)
    expect(nobody.stderr).toContain('请用 --members 选人，或用 --project 开项目群')
    expect(server.requests.slice(before).some(r => r.method === 'POST')).toBe(false)
  } finally { await server.close() }
}, PYTHON_CHILD_TIMEOUT_MS * 3)
