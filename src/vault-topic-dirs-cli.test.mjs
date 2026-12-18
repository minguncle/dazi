// @vitest-environment node
import { expect, test } from 'vitest'
import express from 'express'
import multer from 'multer'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createProjectContext, projectContextRoot } from '../server/context-api.mjs'
import { createMemoryContextFileStore } from '../server/context-files.mjs'
import { createMemoryContextImportStore } from '../server/context-imports.mjs'
import { registerProjectSkillRoutes } from '../server/knowledge-base-project-skill-routes.mjs'
import { movedUri } from '../server/personal-space-storage.mjs'
import { isolatedDaziEnv } from './test/dazi-env.mjs'

// Only the OV boundary is in memory. Model its direct vs recursive listings,
// dated folders with text parts, missing resources and non-overwriting moves.
function storage() {
  const nodes = new Map()
  const get = uri => {
    if (!nodes.has(uri)) throw new Error('RESOURCE_NOT_FOUND')
    return nodes.get(uri)
  }
  const folder = uri => {
    if (nodes.has(uri) || uri === 'viking://resources') return
    folder(uri.slice(0, uri.lastIndexOf('/')))
    nodes.set(uri, { isDir: true })
  }
  const below = (uri, parent) => uri === parent || uri.startsWith(parent + '/')
  return {
    async addRawFile(_, { parent, fileName, blob }) {
      const uri = parent + '/' + fileName.slice(0, fileName.lastIndexOf('.'))
      folder(uri)
      const fileUri = uri + '/' + fileName
      nodes.set(fileUri, { isDir: false, content: await blob.text() })
      return { fileUri }
    },
    async addMarkdown(_, { parent, fileName, content, tags }) {
      const uri = parent + '/' + fileName.slice(0, -3)
      folder(uri)
      nodes.get(uri).tags = tags
      nodes.set(uri + '/part.md', { content, isDir: false })
      return { root_uri: uri }
    },
    async viking(_, action, { uri, fromUri, toUri, recursive }) {
      if (action === 'find') return { resources: [] }
      if (action === 'mkdir') return folder(uri)
      if (action === 'stat') return get(uri)
      if (action === 'read') return get(uri).content
      if (action === 'attrs') return { attrs: { tags: get(uri).tags || [] } }
      if (action === 'ls') {
        get(uri)
        return [...nodes].filter(([path]) => path.startsWith(uri + '/') && (recursive || !path.slice(uri.length + 1).includes('/')))
          .map(([uri, node]) => ({ uri, isDir: node.isDir }))
      }
      if (action === 'mv') {
        get(fromUri)
        if (nodes.has(toUri)) throw Object.assign(new Error('exists'), { httpStatus: 409 })
        for (const [path, value] of [...nodes]) if (below(path, fromUri)) {
          nodes.delete(path)
          nodes.set(toUri + path.slice(fromUri.length), value)
        }
        return
      }
      throw new Error('unexpected OV action ' + action)
    },
  }
}

test('vault import, move, browse, read and taxonomy use the selected project and real CLI arguments', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'topic-cli-'))
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const company = { id: 'company', name: 'Company', client: '示例公司' }
  const client = { id: 'client', name: '示例咖啡', client: '示例咖啡' }
  const principal = { kind: 'user', id: 'u', name: '李小明', role: 'owner' }
  const scope = id => ({ project: id === company.id ? company : client, principal, config: {} })
  const api = createProjectContext({ ...storage(), imports: createMemoryContextImportStore(), files: createMemoryContextFileStore(),
    parseFile: async buf => buf.toString() })
  const app = express()
  app.get('/api/auth/me', (_req, res) => res.json({ user: principal, projects: [company, client] }))
  registerProjectSkillRoutes(app, { access: { authenticate: scope, resolve: scope, assertCurrent: async () => {} }, context: api,
    upload: multer({ dest: dir }).single('file') })
  const server = app.listen(0, '127.0.0.1')
  await new Promise(resolve => server.once('listening', resolve))
  t.onTestFinished(() => server.close())
  const env = isolatedDaziEnv(dir, { HOME: dir, DAZI_LANG: 'zh-CN', DAZI_TOKEN: 'test-token', DAZI_URL: 'http://127.0.0.1:' + server.address().port + '/api', PYTHONDONTWRITEBYTECODE: '1' })
  const cli = async (project, ...args) => (await promisify(execFile)(process.platform === 'win32' ? 'python' : 'python3', ['server/skill-assets/dazi.py', '--project', project.name, ...args], { env })).stdout.trim()
  const file = join(dir, 't.md'), doc = join(dir, 't.txt')
  await Promise.all([file, doc].map(path => writeFile(path, '探针正文')))
  const save = async (p, directory, path = file) => JSON.parse(await cli(p, 'import', path, '--title', '探针', '--type', '原料', '--author', '李小明', '--directory', directory))
  const topic = 'B站媒体通用相关资料', base = projectContextRoot(company) + '/沉淀'
  const initial = await save(company, topic + '/岗位导览')
  expect(initial.uri).toContain(base + '/' + topic + '/岗位导览/')
  await expect(save(client, '随便一个专题')).rejects.toThrow(/directory 必须是沉淀下的分类目录，例如 卡点\/投放.*REQUEST_INVALID/)
  expect((await save(company, '卡点/投放')).uri).toContain(base + '/卡点/投放/')
  for (const bad of ['../../etc', '一'.repeat(21), '专题/子目录/第三层']) await expect(save(company, bad)).rejects.toThrow(/REQUEST_INVALID/)
  const manifest = join(dir, 'batch.json')
  await writeFile(manifest, JSON.stringify([{ file: 't.txt', project: company.name, title: '清单探针', type: '原料', directory: topic + '/平台与投流' }]))
  await cli(company, 'import-batch', manifest)
  expect(await readFile(join(dir, 'batch.result.json'), 'utf8')).toContain(topic + '/平台与投流/')
  expect((await save(company, topic + '/原始文档', doc)).uri).toContain(topic + '/原始文档/')
  const moved = await cli(company, 'move', initial.uri, '--directory', topic + '/行业资料', '--title', '媒介岗看什么')
  const date = initial.uri.split('/').pop().slice(0, 10)
  expect(moved).toBe(base + '/' + topic + '/行业资料/' + date + '_媒介岗看什么')
  await expect(cli(company, 'read', initial.uri)).rejects.toThrow(/HTTP 404/)
  expect(JSON.parse(await cli(company, 'read', moved)).content).toContain('探针正文')
  const children = JSON.parse(await cli(company, 'browse', base + '/' + topic)).entries.map(e => e.uri.split('/').pop()).sort()
  expect(children).toEqual(['岗位导览', '行业资料', '平台与投流', '原始文档'].sort())
  expect(JSON.parse(await cli(company, 'taxonomy')).directories).toMatchObject({ topicDirs: [topic], topicDirsEnabled: true })
  expect(JSON.parse(await cli(client, 'taxonomy')).directories).toMatchObject({ topicDirs: [], topicDirsEnabled: false })
  expect(await cli(company, 'move', moved, '--directory', '')).toBe(base + '/' + date + '_媒介岗看什么')
}, 60_000)

test('a topic entry keeps its OV original and download id when it moves', async () => {
  const ov = storage(), files = createMemoryContextFileStore(), imports = createMemoryContextImportStore()
  const project = { id: 'company', name: 'Company', client: '示例公司' }, scope = { project, config: {} }
  let fileId
  const api = createProjectContext({ ...ov, imports, files, storageReferences: { rewrite: async ({ from, to }) => {
    const raw = await files.get(fileId)
    raw.ovUri = movedUri(raw.ovUri, from, to)
  } } })
  const root = projectContextRoot(project) + '/沉淀'
  const result = await api.import(scope, { title: '样图', author: '李小明', content: '图片说明', type: '原料',
    file: { name: '样图.png', contentBase64: 'YWJj' }, directory: '业务专题' })
  fileId = result.file.id
  const before = (await files.meta(fileId)).ovUri
  expect(before).toContain(root + '/业务专题/原文件/')
  expect((await api.taxonomy(scope)).directories.topicDirs).toEqual(['业务专题'])
  await api.move(scope, { uri: result.uri, directory: '业务专题/岗位导览' })
  const after = (await files.meta(fileId)).ovUri
  expect(after).toBe(before.replace('/原文件/', '/岗位导览/原文件/'))
  expect(await ov.viking({}, 'read', { uri: after })).toBe('abc')
  await expect(ov.viking({}, 'stat', { uri: before })).rejects.toThrow('RESOURCE_NOT_FOUND')
})
