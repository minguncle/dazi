// @vitest-environment node
import { expect, test, vi } from 'vitest'
import express from 'express'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PYTHON_CHILD_TIMEOUT_MS } from './test/python-timeouts.mjs'

// 每条用例都要起 Python 子进程，机器忙时光启动就要几秒，默认的 5 秒限时会误报。
vi.setConfig({ testTimeout: PYTHON_CHILD_TIMEOUT_MS })

const python = ['python3', 'python'].find(cmd => spawnSync(cmd, ['--version']).status === 0)
const vault = join(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'skill-assets', 'potluck.py')
const p1 = '11111111-2222-4333-8444-555555555555'
const reportId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

/** A stand-in server and a home directory of its own, so nothing of this machine's real login is read or written. */
async function setup(handler = () => ({ status: 404, body: { error: 'not found' } })) {
  const app = express(); app.use(express.json({ limit: '2mb' })); const requests = []
  app.use((req, res) => {
    if (req.url === '/auth/me') return res.json({ user: { id: 'u1', name: '甲' }, projects: [{ id: p1, name: '甲的个人空间', personalSpace: true }] })
    requests.push({ method: req.method, url: req.url, body: req.body })
    const reply = handler({ method: req.method, url: req.url, body: req.body })
    res.status(reply.status || 200).json(reply.body ?? {})
  })
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  const home = await mkdtemp(join(tmpdir(), 'vault-report-home-')), dir = await mkdtemp(join(tmpdir(), 'vault-report-work-')), config = join(dir, 'config.json')
  const base = `http://127.0.0.1:${server.address().port}`
  await writeFile(config, JSON.stringify({ platformApiBaseUrl: base, credential: 'test-token', projectId: p1 }))
  const env = { ...process.env, POTLUCK_HOME: home, POTLUCK_TOKEN: 'test-token', POTLUCK_PROJECT: '', POTLUCK_URL: base }
  const run = args => new Promise(resolve => { const child = spawn(python, [vault, '--config', config, ...args], { cwd: dir, env }); let stdout = '', stderr = ''; child.stdout.on('data', b => { stdout += b }); child.stderr.on('data', b => { stderr += b }); child.on('close', code => resolve({ code, stdout, stderr })); child.stdin.end() })
  const cliLog = async () => (await readFile(join(home, 'cli.log'), 'utf8').catch(() => '')).split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
  return { run, requests, home, dir, cliLog, close: async () => { await new Promise(resolve => server.close(resolve)); await rm(home, { recursive: true, force: true }); await rm(dir, { recursive: true, force: true }) } }
}
const accepted = ({ method, url }) => method === 'POST' && url.endsWith('/context/reports') ? { body: { id: reportId, at: '2026-11-19T10:00:00.000Z' } } : { status: 404, body: { error: 'not found' } }

test.skipIf(!python)('every command leaves one line: its name, how it ended and how long it took, never what it was given', async () => {
  const server = await setup()
  try {
    // A search that fails (the stand-in knows no search), with words that must not be written down anywhere.
    const failed = await server.run(['--project', p1, 'search', '特征词xyzzy报价单', '--tag', '产品=标准版xyzzy'])
    expect(failed.code).not.toBe(0)
    const usage = await server.run(['no-such-command'])
    expect(usage.code).toBe(2); expect(usage.stderr).toContain('invalid choice')
    const fine = await server.run(['taxonomy'])
    const lines = await server.cliLog()
    expect(lines.map(line => [line.command, line.exit])).toEqual([['search', failed.code], ['no-such-command', 2], ['taxonomy', fine.code]])
    for (const line of lines) { expect(line.at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00$/); expect(line.ms).toEqual(expect.any(Number)); expect(Object.keys(line).every(key => ['at', 'command', 'exit', 'ms', 'error'].includes(key))).toBe(true) }
    expect(lines[0].error).toEqual(expect.any(String))
    const written = await readFile(join(server.home, 'cli.log'), 'utf8')
    for (const word of ['xyzzy', '报价单', '标准版', p1]) expect(written).not.toContain(word)
  } finally { await server.close() }
})

test.skipIf(!python)('a command still prints and exits as it did before it was watched', async () => {
  const server = await setup()
  try {
    // argparse says what is wrong itself and exits 2; --help exits 0 with the usage on stdout.
    const help = await server.run(['--help'])
    expect(help.code).toBe(0); expect(help.stdout).toContain('usage:')
    const missing = await server.run(['import'])
    expect(missing.code).toBe(2); expect(missing.stderr).toContain('usage:')
    expect((await server.cliLog()).map(line => line.exit)).toEqual([0, 2])
  } finally { await server.close() }
})

test.skipIf(!python)('report hands in versions, the last commands and the hooks\' last lines, cleared of credentials and of titles', async () => {
  const server = await setup(accepted)
  try {
    await writeFile(join(server.home, 'hooks.log'), ['2026-11-19 10:00:00 capture claude: 记住 1 条，沉淀 1 条，待确认 0 条', '2026-11-19 10:00:01 published 示例项目/进展: 一条不该出现的条目标题', '2026-11-19 10:00:02 recall claude: 401 Bearer zyt_abcdefgh12345678 rejected'].join('\n') + '\n')
    await writeFile(join(server.home, 'cli.log'), JSON.stringify({ at: '2026-11-19T09:00:00+08:00', command: 'panel', exit: 1, ms: 5, error: '链接 https://x.example/app#t=leftover-ticket 打不开' }) + '\n')
    await writeFile(join(server.home, 'credentials.json'), JSON.stringify({ token: 'not-the-token-in-use', marker: 'CREDENTIAL-FILE-MARKER' }))
    // It is handed to one person, named on the command line.
    const result = await server.run(['report', '导入一直转圈', '--to', '王小明'])
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual({ submitted: true, id: reportId, short: 'aaaaaaaa', to: '王小明', tell: '已提交，编号 aaaaaaaa，已发给王小明',
      included: ['版本和系统信息', '最近 200 条命令记录（只有命令名和报错，没有参数）', '钩子最近 200 行运行记录'] })
    const sent = server.requests.find(request => request.method === 'POST')
    // Person-level: it goes through the personal space, whatever project the directory works in.
    expect(sent.url).toBe(`/kb-projects/${p1}/skill-api/context/reports`)
    expect(Object.keys(sent.body).sort()).toEqual(['client', 'note', 'to']); expect(sent.body.note).toBe('导入一直转圈'); expect(sent.body.to).toBe('王小明')
    expect(Object.keys(sent.body.client).sort()).toEqual(['cliLog', 'hooks', 'hooksLog', 'platform', 'project', 'python', 'server', 'skillVersion', 'updates'])
    expect(sent.body.client).toMatchObject({ skillVersion: expect.any(String), server: '127.0.0.1', python: expect.stringMatching(/^3\.\d+/), platform: expect.any(String) })
    expect(sent.body.client.hooksLog).toEqual(['2026-11-19 10:00:00 capture claude: 记住 1 条，沉淀 1 条，待确认 0 条', '2026-11-19 10:00:01 published 示例项目/进展: [标题已隐藏]', '2026-11-19 10:00:02 recall claude: 401 [已隐藏] rejected'])
    expect(sent.body.client.cliLog).toHaveLength(1); expect(sent.body.client.cliLog[0]).toContain('"command":"panel"')
    const body = JSON.stringify(sent.body)
    for (const secret of ['zyt_abcdefgh12345678', 'leftover-ticket', 'CREDENTIAL-FILE-MARKER', 'not-the-token-in-use', 'test-token', '一条不该出现的条目标题']) expect(body).not.toContain(secret)
    // Without a name nothing is sent at all, and the command says what to add.
    const unnamed = await server.run(['report', '导入一直转圈'])
    expect(unnamed.code).toBe(1); expect(unnamed.stderr).toContain('要指定发给谁：potluck.py report "遇到的问题" --to <接收人姓名或ID>'); expect(unnamed.stdout).toBe('')
    expect(server.requests.filter(request => request.method === 'POST')).toHaveLength(1)
  } finally { await server.close() }
})

test.skipIf(!python)('report says in plain words when it was handed in a moment ago, or when the server cannot take it', async () => {
  for (const [reply, said] of [[{ status: 429, body: { error: '刚提交过，一分钟后再试' } }, '刚提交过，一分钟后再试'], [{ status: 404, body: { error: 'not found' } }, '这个搭伙服务端还不支持提交日志'],
    [{ status: 400, body: { error: '没找到「乙」：对方要先登录过搭伙，或者换成对方的用户 ID' } }, '没找到「乙」：对方要先登录过搭伙，或者换成对方的用户 ID']]) {
    const server = await setup(() => reply)
    try { const result = await server.run(['report', '--to', '乙']); expect(result.code).toBe(1); expect(result.stderr).toContain(said); expect(result.stdout).toBe('') } finally { await server.close() }
  }
})

test.skipIf(!python)('reports lists what was handed in and shows one, for an administrator', async () => {
  const listed = { reports: [{ id: reportId, user: { id: 'u2', name: '乙' }, source: 'panel', note: '面板打不开', createdAt: '2026-11-19T10:00:00.000Z' }] }
  const full = { report: { id: reportId, user: { id: 'u2', name: '乙' }, source: 'panel', note: '面板打不开', createdAt: '2026-11-19T10:00:00.000Z', client: { page: 'abc' }, server: { recent: [] } } }
  const server = await setup(({ method, url }) => method !== 'GET' ? { status: 404, body: {} } : url.includes('/context/reports/') ? { body: full } : { body: listed })
  try {
    const list = await server.run(['reports', '--user', '乙', '--limit', '5'])
    expect(list.code).toBe(0)
    expect(JSON.parse(list.stdout).reports).toEqual([{ ...listed.reports[0], short: 'aaaaaaaa', name: '乙', time: '2026-11-19T10:00:00.000Z' }])
    expect(server.requests.at(-1).url).toBe(`/kb-projects/${p1}/skill-api/context/reports?user=${encodeURIComponent('乙')}&limit=5`)
    const one = await server.run(['reports', 'aaaaaaaa'])
    expect(JSON.parse(one.stdout)).toEqual(full)
    expect(server.requests.at(-1).url).toBe(`/kb-projects/${p1}/skill-api/context/reports/aaaaaaaa`)
  } finally { await server.close() }
  const refused = await setup(() => ({ status: 403, body: { error: '只有管理员能看日志' } }))
  try { const result = await refused.run(['reports']); expect(result.code).toBe(1); expect(result.stderr).toContain('只有管理员能看日志') } finally { await refused.close() }
})
