// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { GENERIC_VERSION } from '../server/knowledge-base-project-skill.mjs'
import JSZip from 'jszip'
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import express from 'express'
import { normalizePlatformPrefix, usesRouteOwnedSkillAuth } from '../server/platform-management-auth.mjs'
import { t } from './test/i18n.mjs'
import { isolatedDaziEnv } from './test/dazi-env.mjs'

const python = process.platform === 'win32' ? 'python' : 'python3'
const projectId = 'eeee0000-0000-4000-8000-000000000000'
const root = `dazi-project-${projectId}`
// The Chinese package: what these tests assert about its words is Chinese (the language is fixed, docs/i18n.md).
const input = { projectId, name: '演示项目', credential: 'opaque-project-token', platformApiBaseUrl: 'http://127.0.0.1:8787/api/ov-platform', locale: 'zh-CN', serverOnlySecret: 'PRIVATE-FIXTURE', userApiKey: 'SECRET-OV', modelApiKey: 'SECRET-MODEL', spaceIds: ['STATIC-MEMBER'] }
const bodies = join(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'skill-assets', 'skill')
async function archive(overrides = {}) {
  let module
  const modulePath = '../server/' + 'knowledge-base-project-skill.mjs'
  try { module = await import(/* @vite-ignore */ modulePath) } catch {}
  expect(module?.buildProjectSkillArchive, 'project ZIP builder exists').toBeTypeOf('function')
  return module.buildProjectSkillArchive({ ...input, ...overrides })
}
async function withCli(handler, work, basePath = '/api/ov-platform') {
  const requests = []
  const app = express()
  app.use(normalizePlatformPrefix)
  // Use the production route-owned auth selector before parsing any request body.
  app.use((req, res, next) => {
    if (!usesRouteOwnedSkillAuth(req.path) || !req.path.startsWith(`/api/kb-projects/${projectId}/skill-api/`)) return res.status(404).json({ error: '项目 Skill 路由不存在' })
    if (req.headers.authorization !== 'Bearer opaque-project-token') return res.status(401).json({ error: '项目凭证无效' })
    next()
  })
  app.use(express.json({ limit: '30mb' }))
  app.use((req, res) => {
    const request = { method: req.method, url: req.url, rawUrl: req.originalUrl, authorization: req.headers.authorization, body: req.body ?? null }
    requests.push(request)
    const reply = handler(request) || { body: { project: { id: projectId }, libraries: [{ spaceId: 'space-a', name: '资料库', readable: true, writable: true, syncable: true }] } }
    res.writeHead(reply.status || 200, { 'Content-Type': 'application/json', ...reply.headers }); res.end(JSON.stringify(reply.body ?? {}))
  })
  const server = createServer(app)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const directory = await mkdtemp(join(tmpdir(), 'project-skill-'))
  try {
    const result = await archive({ platformApiBaseUrl: `http://127.0.0.1:${server.address().port}${basePath}` })
    const zip = await JSZip.loadAsync(result.buffer)
    for (const entry of Object.values(zip.files).filter(e => !e.dir)) {
      const target = join(directory, entry.name); await mkdir(join(target, '..'), { recursive: true }); await writeFile(target, await entry.async('nodebuffer'))
    }
    const run = (args, stdin = '') => new Promise(resolve => {
      const child = spawn(python, [join(directory, root, 'scripts/project_client.py'), ...args], { env: isolatedDaziEnv(directory, { OPENVIKING_URL: 'https://invalid.example' }) })
      let stdout = '', stderr = ''; child.stdout.on('data', b => stdout += b); child.stderr.on('data', b => stderr += b)
      child.on('close', code => resolve({ code, stdout, stderr })); child.stdin.end(stdin)
    })
    await work(run, requests, directory)
  } finally {
    await new Promise(resolve => server.close(resolve))
    await rm(directory, { recursive: true, force: true })
  }
}

describe('project Skill archive', () => {
  it('packages only opaque project configuration with stable identity without vendored references', async () => {
    const result = await archive(); const zip = await JSZip.loadAsync(result.buffer)
    expect(result.fileName).toBe('演示项目-搭子-Skill.zip')
    const config = JSON.parse(await zip.file(`${root}/config.json`).async('string'))
    expect(config).toEqual({ schemaVersion: 1, projectId, platformApiBaseUrl: input.platformApiBaseUrl, credential: input.credential })
    expect(Object.values(zip.files).filter(e => !e.dir).map(e => e.name.slice(root.length + 1)).sort()).toEqual([
      'SKILL.md', 'agents/openai.yaml', 'config.json', 'scripts/project_client.py', 'scripts/dazi.py', 'scripts/dazi_mcp.py', 'scripts/dazi_hooks.py', 'scripts/dsh_history.mjs', 'scripts/dsh-plugin/package.json', 'scripts/dsh-plugin/cordis.patch.yml', 'scripts/dsh-plugin/index.mjs',
      'scripts/dazi_i18n.py', 'scripts/locales/zh-CN.json', 'scripts/locales/en.json',
    ].sort())
    // The words module and both dictionaries come before the scripts that read them (an update writes in this order).
    const order = Object.values(zip.files).filter(e => !e.dir).map(e => e.name.slice(root.length + 1))
    for (const file of ['scripts/dazi_i18n.py', 'scripts/locales/zh-CN.json', 'scripts/locales/en.json']) expect(order.indexOf(file)).toBeLessThan(order.indexOf('scripts/project_client.py'))
    const contents = (await Promise.all(Object.values(zip.files).filter(e => !e.dir).map(e => e.async('string')))).join('\n')
    for (const secret of ['PRIVATE-FIXTURE', 'SECRET-OV', 'SECRET-MODEL', 'STATIC-MEMBER']) expect(contents).not.toContain(secret)
    for (const skill of ['ov-resources', 'ov-server-operate', 'ov-skills', 'ov_dream']) expect(zip.file(`${root}/references/official-skills/${skill}/REFERENCE.md`)).toBeNull()
    expect(zip.file(`${root}/references/official-skills/LICENSE.txt`)).toBeNull()
    expect(await zip.file(`${root}/agents/openai.yaml`).async('string')).toContain(`$${root}`)
    const skill = await zip.file(`${root}/SKILL.md`).async('string')
    expect(skill).toContain('即使只有一个')
    expect(skill).toContain('来自他人 AI 整理，未核对原文')
    const renamed = await JSZip.loadAsync((await archive({ name: '新名字' })).buffer)
    expect(renamed.file(`${root}/config.json`)).toBeTruthy()
    const general = await JSZip.loadAsync((await archive({ projectId: 'general' })).buffer)
    expect(general.file('dazi-project-general/SKILL.md')).toBeTruthy()
  })
  // The project package in each language: its own credential note, not the generic package's; no generic rules; the
  // diagnostic section once; the title, the front matter, agents/openai.yaml and the file name in that language.
  const count = (text, words) => text.split(words).length - 1
  const firstHeading = async (locale, file) => /^## .*$/m.exec(await readFile(join(bodies, locale, file), 'utf8'))[0]
  it.each([
    ['zh-CN', { title: '# 搭子项目 · "演示项目"', diagnostic: '### 搭子出问题时', fileName: '演示项目-搭子-Skill.zip' }],
    ['en', { title: '# Dazi project · "演示项目"', diagnostic: '### When Dazi has a problem', fileName: '演示项目-Dazi-Skill.zip' }],
  ])('the %s project package has its own credential note, the diagnostic section once and words in that language', async (locale, expected) => {
    const result = await archive({ locale }), zip = await JSZip.loadAsync(result.buffer)
    const skill = await zip.file(`${root}/SKILL.md`).async('string'), yaml = await zip.file(`${root}/agents/openai.yaml`).async('string')
    expect(result.fileName).toBe(expected.fileName)
    expect(result.fileName).toBe(t(locale, 'skill.project.fileName', { name: '演示项目' }))
    expect(skill.startsWith(`---\nname: ${root}\ndescription: ${t(locale, 'skill.project.description')}\nversion: ${GENERIC_VERSION}\n---\n\n${expected.title}\n\n`)).toBe(true)
    expect(skill.match(/^version:.*$/gm)).toEqual([`version: ${GENERIC_VERSION}`])
    expect(count(skill, t(locale, 'skill.project.credential'))).toBe(1)
    expect(skill).toContain(`- ${t(locale, 'skill.project.credential')}\n`)
    expect(skill).not.toContain(t(locale, 'skill.generic.credential'))
    expect(count(skill, t(locale, 'skill.project.identity'))).toBe(1)
    expect(skill).not.toContain(t(locale, 'skill.generic.identity'))
    expect(count(skill, `\n${expected.diagnostic}\n`)).toBe(1)
    // The generic package's own rules (sign-in, first-time check …) are not in a project package.
    expect(skill).not.toContain(await firstHeading(locale, 'generic.md'))
    expect(skill).not.toContain('{{')
    expect(yaml).toBe(`interface:\n  display_name: ${JSON.stringify(t(locale, 'skill.project.displayName', { name: '演示项目' }))}\n  short_description: ${JSON.stringify(t(locale, 'skill.project.shortDescription'))}\n  default_prompt: ${JSON.stringify(t(locale, 'skill.project.defaultPrompt', { skill: root }))}\n`)
    expect(yaml).toContain(`$${root}`)
    // The other language's words are not in it.
    const other = locale === 'en' ? 'zh-CN' : 'en'
    expect(skill).not.toContain(t(other, 'skill.project.credential'))
    expect(skill).not.toContain(await firstHeading(other, 'project.md'))
    // Its config does not change with the language: project_client.py checks its fields exactly.
    expect(Object.keys(JSON.parse(await zip.file(`${root}/config.json`).async('string'))).sort()).toEqual(['credential', 'platformApiBaseUrl', 'projectId', 'schemaVersion'])
  })
  it('a project package asked for in no language, or one it does not have, is English', async () => {
    for (const locale of [undefined, 'fr', 'auto']) expect((await archive({ locale })).fileName).toBe('演示项目-Dazi-Skill.zip')
    expect((await archive({ locale: 'zh-Hans' })).fileName).toBe('演示项目-搭子-Skill.zip')
  })
  it('rejects arbitrary project identities and unsafe service URLs', async () => {
    for (const projectId of ['all', '../other', '', 'bad/name']) await expect(archive({ projectId })).rejects.toThrow()
    for (const platformApiBaseUrl of ['https://user:pass@example.com', 'file:///tmp/a', 'https://example.com/#x']) await expect(archive({ platformApiBaseUrl })).rejects.toThrow()
  })
})

describe('real bundled Python CLI', () => {
  it('follows dynamic library and search cursors and retains provenance and unavailable members', async () => {
    await withCli(req => {
      const url = new URL(req.url, 'http://local')
      if (url.pathname.endsWith('/libraries')) return { body: { libraries: url.searchParams.has('cursor') ? [{ spaceId: 'space-b', name: '未导入', readable: false, writable: false, reason: '未导入' }] : [{ spaceId: 'space-a', name: '资料库', readable: true, writable: true }], nextCursor: url.searchParams.has('cursor') ? null : 'page-two' } }
      if (url.pathname.endsWith('/search')) return { body: { resources: [{ uri: `viking://resources/a/${url.searchParams.get('cursor') || 'first'}`, spaceId: 'space-a', knowledgeBaseName: '资料库', pageUrl: 'https://example.org/resources/a' }], warnings: [], partial: false, nextCursor: url.searchParams.has('cursor') ? null : 'next' } }
    }, async (run, requests) => {
      const libraries = await run(['libraries']); expect(libraries.code).toBe(0); expect(JSON.parse(libraries.stdout).libraries).toHaveLength(2)
      const result = await run(['search', '测试']); expect(result.code).toBe(0); expect(JSON.parse(result.stdout).resources).toHaveLength(2); expect(result.stdout).toContain('资料库')
      expect(requests.every(r => r.authorization === 'Bearer opaque-project-token')).toBe(true)
      expect(requests.every(r => r.rawUrl.startsWith(`/api/ov-platform/kb-projects/${projectId}/skill-api/`))).toBe(true)
      expect(requests.every(r => r.url.startsWith(`/api/kb-projects/${projectId}/skill-api/`))).toBe(true)
    })
  })
  it('requires an explicit target even with one library and returns the candidates', async () => {
    await withCli(() => undefined, async (run, requests) => {
      const result = await run(['create-doc', '--title', 'Title', '--content', 'Body', '--idempotency-key', 'key-one'])
      expect(result.code).not.toBe(0); expect(result.stderr).toContain('--space-id'); expect(result.stdout).toContain('资料库'); expect(requests.every(r => r.method === 'GET')).toBe(true)
    })
  })
  it('sends selected target, exact stdin content and caller-supplied idempotency key', async () => {
    await withCli(req => req.method === 'POST' ? { body: { id: 'operation-one', state: 'ready', result: { pageUrl: 'https://example.org/resources/a' } } } : undefined, async (run, requests) => {
      const result = await run(['create-doc', '--space-id', 'space-a', '--idempotency-key', 'key-one', '--title', 'Title', '--content-file', '-'], '一行\n二行 $(literal)')
      expect(result.code).toBe(0); expect(requests.at(-1).body).toEqual({ spaceId: 'space-a', idempotencyKey: 'key-one', title: 'Title', content: '一行\n二行 $(literal)' }); expect(requests.at(-1).url).toMatch(/\/add-resource$/)
    })
  })
  it('rejects unavailable and foreign write targets before a mutation', async () => {
    await withCli(() => undefined, async (run, requests) => {
      const result = await run(['add', '--title','Doc','--content','text','--space-id', 'foreign', '--idempotency-key', 'key-one'])
      expect(result.code).not.toBe(0); expect(requests.every(r => r.method === 'GET')).toBe(true)
    })
  })
  it.each([401, 403, 409, 500])('surfaces HTTP %i for read/source without leaking credentials', async status => {
    await withCli(req => /\/(read|source)\?/.test(req.url) ? { status, body: { error: '不可访问', code: 'SCOPE_DENIED' } } : undefined, async run => {
      const result = await run(['read', 'viking://resources/foreign/a']); expect(result.code).not.toBe(0); expect(result.stderr).toContain(String(status)); expect(result.stderr).not.toContain(input.credential)
    })
  })
  it.each(['partial', 'unknown'])('prints existing source result and never retries %s operations', async state => {
    await withCli(req => req.method === 'POST' ? { body: { id: 'op-one', state, result: { pageUrl: 'https://example.org/resources/created', failureStage: 'openviking' } } } : undefined, async (run, requests) => {
      const result = await run(['create-doc', '--space-id', 'space-a', '--idempotency-key', 'key-one', '--title', 'Title', '--content', 'Body'])
      expect(result.code).not.toBe(0); expect(result.stdout).toContain('resources/created'); expect(result.stdout).toContain('op-one'); expect(requests.filter(r => r.method === 'POST')).toHaveLength(1)
    })
  })
  it('does not follow redirects carrying bearer credentials', async () => {
    await withCli(req => req.url.endsWith('/status') ? { status: 302, headers: { Location: '/redirect-target' } } : undefined, async (run, requests) => {
      const result = await run(['status']); expect(result.code).not.toBe(0); expect(requests.some(r => r.url === '/redirect-target')).toBe(false)
    })
  })
  it('preserves context revisions through project routes', async () => {
    await withCli(req => req.method !== 'GET' ? { body: { state: 'ready', id: 'op', result: {} } } : req.url.includes('/contexts') ? { body: { caches: [] } } : undefined, async (run, requests, directory) => {
      const context = { title: '讨论', purpose: '恢复', tags: ['研发'], summary: '摘要', content: '正文', project: '展示名', labelsConfirmed: true, revision: 2 }
      expect((await run(['context-update', 'ctx', '--json-file', '-'], JSON.stringify(context))).code).toBe(0)
      expect(requests.at(-1).method).toBe('PUT'); expect(requests.at(-1).body).toEqual(context)
    })
  })
  it('refuses missing keys and unconfirmed labels before mutation', async () => {
    await withCli(() => undefined, async (run, requests) => {
      expect((await run(['add', '--title','Doc','--content','text','--space-id', 'space-a'])).code).not.toBe(0)
      expect((await run(['context-save', '--json-file', '-'], JSON.stringify({ title: 'A', content: 'B' }))).code).not.toBe(0)
      expect(requests.every(r => r.method === 'GET')).toBe(true)
    })
  })
  it('retains partial paginated results and exits nonzero when a later page fails', async () => {
    await withCli(req => req.url.includes('/search?') ? req.url.includes('cursor=') ? { status: 503, body: { error: '暂不可用' } } : { body: { resources: [{ uri: 'viking://resources/a/one', spaceId: 'space-a' }], nextCursor: 'two' } } : undefined, async run => {
      const result = await run(['search', '内容']); expect(result.code).not.toBe(0); expect(result.stdout).toContain('viking://resources/a/one'); expect(result.stdout).toContain('partial')
    })
  })
  // 连着起 16 次真的 Python 命令行，门禁满载时一次要几百毫秒，默认 5 秒不够。
  it('maps all remaining supported commands to restricted routes and preserves source metadata', async () => {
    await withCli(req => req.url.includes('/libraries') ? undefined : { body: { state: 'ready', id: 'operation', result: {}, resources: [], source: { preserved: true, pageUrl: 'https://example.org/resources/source' } } }, async (run, requests) => {
      const writes = ['--space-id', 'space-a', '--idempotency-key', 'key']
      const cases = [
        [['list', '--space-id', 'space-a'], 'GET', '/list?spaceId=space-a'],
        [['source', 'viking://resources/a/doc'], 'GET', '/source?uri='],
        [['read', 'viking://resources/a/doc'], 'GET', '/read?uri='],
        [['tasks', 'task-one'], 'GET', '/tasks/task-one'],
        [['add', '--title', 'OV note', '--content', 'Body', ...writes], 'POST', '/add-resource'],
        [['context-list', '--query', '会议'], 'GET', '/contexts?q='],
        [['context-read', 'ctx-one'], 'GET', '/contexts/ctx-one'],
        [['context-delete', 'ctx-one'], 'DELETE', '/contexts/ctx-one'],
      ]
      for (const [args, method, suffix] of cases) {
        const result = await run(args); expect(result.code, result.stderr).toBe(0); expect(requests.at(-1).method).toBe(method); expect(requests.at(-1).url).toContain(suffix)
      }
    })
  }, 30_000)
  it('completes paginated search library counts', async () => {
    await withCli(req => {
      if (req.url.includes('/search?')) return { body: { resources: [], scannedLibraries: req.url.includes('cursor=') ? 2 : 20, remainingLibraries: req.url.includes('cursor=') ? 0 : 2, nextCursor: req.url.includes('cursor=') ? null : 'next' } }
    }, async run => {
      const search = await run(['search', '资料']); expect(JSON.parse(search.stdout).remainingLibraries).toBe(0); expect(JSON.parse(search.stdout).scannedLibraries).toBe(22)
    })
  })
  it.each(['/api', '/api/ov-platform'])('reaches the project guard from the %s API base', async basePath => {
    await withCli(() => undefined, async (run, requests) => {
      const result = await run(['libraries']); expect(result.code, result.stderr).toBe(0)
      expect(requests.at(-1).rawUrl).toBe(`${basePath}/kb-projects/${projectId}/skill-api/libraries`)
      expect(requests.at(-1).url).toBe(`/api/kb-projects/${projectId}/skill-api/libraries`)
    }, basePath)
  })
  it.each(['create-doc', 'add'])('lets %s replay the original request after a source error while the server rejects a new key', async command => {
    await withCli(req => {
      if (req.url.endsWith('/libraries')) return { body: { libraries: [{ spaceId: 'space-error', name: '同步异常库', readable: false, writable: false, syncable: true, reason: 'OV 同步异常' }] } }
      if (req.body.idempotencyKey === 'original-key') return { body: { id: 'existing-op', state: 'partial', replayed: true, result: { pageUrl: 'https://example.org/resources/existing', failureStage: 'openviking' } } }
      return { status: 403, body: { error: '当前知识库不可写', code: 'TARGET_UNAVAILABLE' } }
    }, async (run, requests, directory) => {
      const contentArgs = ['--title', '原始标题', '--content', '原始正文']
      const args = [command, ...contentArgs, '--space-id', 'space-error', '--idempotency-key']
      const replay = await run([...args, 'original-key'])
      expect(replay.code).not.toBe(0)
      expect(JSON.parse(replay.stdout)).toMatchObject({ id: 'existing-op', state: 'partial', replayed: true })
      expect(replay.stdout).toContain('resources/existing')
      const expectedContent = { title: '原始标题', content: '原始正文' }
      expect(requests.at(-1).body).toEqual({ spaceId: 'space-error', idempotencyKey: 'original-key', ...expectedContent })
      expect(requests.filter(r => r.method === 'POST')).toHaveLength(1)
      const fresh = await run([...args, 'new-key'])
      expect(fresh.code).not.toBe(0); expect(fresh.stderr).toContain('HTTP 403')
      expect(requests.at(-1).body).toEqual({ spaceId: 'space-error', idempotencyKey: 'new-key', ...expectedContent })
      expect(requests.filter(r => r.method === 'POST')).toHaveLength(2)
    })
  })
  it.each(['space-unimported', 'foreign'])('rejects content replay to %s before sending a mutation', async spaceId => {
    await withCli(() => ({ body: { libraries: [{ spaceId: 'space-unimported', name: '未导入库', readable: false, writable: false, syncable: false, reason: '尚未导入' }] } }), async (run, requests) => {
      const result = await run(['create-doc', '--space-id', spaceId, '--idempotency-key', 'original-key', '--title', 'Title', '--content', 'Body'])
      expect(result.code).not.toBe(0); expect(requests.every(r => r.method === 'GET')).toBe(true)
    })
  })
})
