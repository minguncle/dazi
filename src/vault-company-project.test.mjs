// @vitest-environment node
// The company's shared knowledge is the company-wide project the server marks (company: true, from
// POTLUCK_COMPANY_PROJECTS), whatever it is called: the command line names it from that mark and never by a fixed name.
import { expect, test, vi } from 'vitest'
import express from 'express'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PYTHON_CHILD_TIMEOUT_MS } from './test/python-timeouts.mjs'

vi.setConfig({ testTimeout: PYTHON_CHILD_TIMEOUT_MS * 2 })

const python = ['python3', 'python'].find(cmd => spawnSync(cmd, ['--version']).status === 0)
const assets = join(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'skill-assets')
const vault = join(assets, 'potluck.py')
const words = locale => JSON.parse(readFileSync(join(assets, 'locales', `${locale}.json`), 'utf8'))
const space = '11111111-2222-4333-8444-555555555555', company = '22222222-2222-4333-8444-555555555555', work = '33333333-2222-4333-8444-555555555555'

async function setup(projects) {
  const app = express(); app.use(express.json())
  app.use((req, res) => {
    if (req.url === '/auth/me') return res.json({ user: { id: 'u1', name: 'Dana' }, projects })
    return res.status(404).json({ error: 'not found' })
  })
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  const home = await mkdtemp(join(tmpdir(), 'vault-company-home-')), dir = await mkdtemp(join(tmpdir(), 'vault-company-work-')), config = join(dir, 'config.json')
  const base = `http://127.0.0.1:${server.address().port}`
  await writeFile(config, JSON.stringify({ platformApiBaseUrl: base, credential: 'test-token', projectId: space }))
  const run = (args, lang) => new Promise(resolve => {
    const child = spawn(python, ['-B', vault, '--config', config, ...args], { cwd: dir, env: { ...process.env, POTLUCK_HOME: home, POTLUCK_TOKEN: 'test-token', POTLUCK_URL: base, POTLUCK_LANG: lang, PYTHONIOENCODING: 'utf-8' } })
    let stdout = '', stderr = ''
    child.stdout.on('data', b => { stdout += b }); child.stderr.on('data', b => { stderr += b })
    child.on('close', code => resolve({ code, stdout, stderr }))
  })
  return { run, close: async () => { await new Promise(resolve => server.close(resolve)); await rm(home, { recursive: true, force: true }); await rm(dir, { recursive: true, force: true }) } }
}

test.skipIf(!python)('projects marks the company-wide project, and start names it by the mark, in either language', async () => {
  const server = await setup([
    { id: space, name: "Dana's personal space", client: '个人空间', role: 'owner', personalSpace: true },
    { id: company, name: 'Company', client: '', role: 'viewer', company: true },
    { id: work, name: 'Maple Coffee', client: 'Maple Coffee', role: 'member' },
  ])
  try {
    for (const [lang, mark] of [['en', 'viewer (company-wide)'], ['zh-CN', 'viewer（公司共享）']]) {
      const listed = await server.run(['projects'], lang)
      expect(listed.code, listed.stderr).toBe(0)
      const rows = listed.stdout.split(/\r?\n/).filter(Boolean).slice(1)
      expect(rows).toEqual([`Dana's personal space\t个人空间\towner\t${space}`, `Company\t\t${mark}\t${company}`, `Maple Coffee\tMaple Coffee\tmember\t${work}`])
      const started = await server.run(['start'], lang)
      const said = started.stdout + started.stderr
      expect(said).toContain(words(lang)['cli.start.companyProject'].replace('{company}', 'Company'))
      expect(said).not.toContain('公司共享知识')
    }
  } finally { await server.close() }
})

test.skipIf(!python)('a deployment without a company-wide project says nothing of one', async () => {
  const server = await setup([{ id: space, name: "Dana's personal space", client: '个人空间', role: 'owner', personalSpace: true }])
  try {
    const started = await server.run(['start'], 'en')
    const said = started.stdout + started.stderr
    expect(said).toContain(words('en')['cli.start.personalSpace'].replace('{space}', "Dana's personal space"))
    expect(said).not.toContain(words('en')['cli.start.companyProject'].split('{company}')[0])
  } finally { await server.close() }
})
