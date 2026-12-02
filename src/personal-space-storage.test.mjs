// @vitest-environment node
import { expect, test } from 'vitest'
import { createMemoryKnowledgeBaseProjectStore } from '../server/knowledge-base-project-store.mjs'
import { classifyId } from '../server/context-imports.mjs'
import { createProjectContext, currentProjectUri, projectContextRoot } from '../server/context-api.mjs'
import { createPersonalSpaceStorage, createStorageReferences, movedUri, movedValue, personalSpaceMoveScope } from '../server/personal-space-storage.mjs'

const BASE = 'viking://resources/客户/个人空间'
const quiet = { info() {}, error() {} }

/** A directory tree that understands stat and mv the way OpenViking answers them. */
function fakeViking(directories = []) {
  const dirs = new Set(directories), calls = []
  const viking = async (_config, action, payload) => {
    calls.push({ action, ...payload })
    if (action === 'stat') { if (!dirs.has(payload.uri)) throw new Error('RESOURCE_NOT_FOUND'); return { uri: payload.uri } }
    if (action === 'mv') { if (!dirs.has(payload.fromUri)) throw new Error('RESOURCE_NOT_FOUND'); dirs.delete(payload.fromUri); dirs.add(payload.toUri); return {} }
    throw new Error(`unexpected ${action}`)
  }
  return { viking, dirs, calls }
}
const memoryReferences = () => { const calls = []; return { calls, rewrite: async move => { calls.push(move); return 1 } } }

test('a uri moves with its directory and nothing else does', () => {
  const from = `${BASE}/示例用户甲的个人空间`, to = `${BASE}/eeee0001`
  expect(movedUri(`${from}/沉淀/偏好/a.md`, from, to)).toBe(`${to}/沉淀/偏好/a.md`)
  expect(movedUri(from, from, to)).toBe(to)
  // A neighbour whose name merely starts the same way is someone else's space.
  expect(movedUri(`${from}（0001）/沉淀/a.md`, from, to)).toBe(`${from}（0001）/沉淀/a.md`)
  expect(movedValue({ uri: `${from}/a.md`, parent: `${from}/沉淀`, tags: ['项目=示例用户甲的个人空间'], file: { id: 'f1', size: 3 }, withdrawn: [{ uri: `${from}/b.md` }], by: 'u1', n: null }, from, to))
    .toEqual({ uri: `${to}/a.md`, parent: `${to}/沉淀`, tags: ['项目=示例用户甲的个人空间'], file: { id: 'f1', size: 3 }, withdrawn: [{ uri: `${to}/b.md` }], by: 'u1', n: null })
})

test('a space stored under a name is moved to its id, once, and its saved uris follow', async () => {
  const store = createMemoryKnowledgeBaseProjectStore()
  const old = await store.create({ name: '示例用户甲的个人空间', client: '个人空间' })
  const renamed = await store.rename(old.id, { name: '王小明的个人空间' })
  const fresh = await store.create({ name: '新人的个人空间', client: '个人空间', storageById: true })
  const untouched = await store.create({ name: '还没存过的个人空间', client: '个人空间' })
  await store.create({ name: '示例咖啡', client: '示例咖啡' })
  const from = `${BASE}/示例用户甲的个人空间`, to = `${BASE}/${old.id}`
  expect(projectContextRoot(renamed)).toBe(from)
  expect(projectContextRoot(fresh)).toBe(`${BASE}/${fresh.id}`)
  const ov = fakeViking([from, `${BASE}/${fresh.id}`, 'viking://resources/客户/示例咖啡/示例咖啡']), references = memoryReferences()
  const storage = createPersonalSpaceStorage({ store, viking: ov.viking, getConfig: async () => ({}), references, log: quiet })
  expect(await storage.pending()).toBe(2)

  expect(await storage.sweep()).toEqual({ moved: 1, empty: 1, failed: 0, repaired: 0 })
  expect(ov.calls.filter(c => c.action === 'mv')).toEqual([{ action: 'mv', fromUri: from, toUri: to }])
  expect([...ov.dirs].sort()).toEqual([to, `${BASE}/${fresh.id}`, 'viking://resources/客户/示例咖啡/示例咖啡'].sort())
  const moved = (await store.snapshot()).projects.find(p => p.id === old.id)
  expect(moved).toMatchObject({ name: '王小明的个人空间', storageName: old.id, storageAlias: '示例用户甲的个人空间' })
  expect(projectContextRoot(moved)).toBe(to)
  // A space with nothing stored has nothing to move; it is switched all the same.
  expect((await store.snapshot()).projects.find(p => p.id === untouched.id)).toMatchObject({ storageName: untouched.id, storageAlias: '还没存过的个人空间' })
  expect(references.calls).toEqual([{ projectId: old.id, from, to }, { projectId: untouched.id, from: `${BASE}/还没存过的个人空间`, to: `${BASE}/${untouched.id}` }])
  // Work projects and spaces already stored by id are left alone, and a second run does nothing.
  expect((await store.snapshot()).projects.find(p => p.name === '示例咖啡').storageName).toBeNull()
  expect(await storage.pending()).toBe(0)
  const before = ov.calls.length
  expect(await storage.sweep()).toEqual({ moved: 0, empty: 0, failed: 0, repaired: 0 })
  expect(ov.calls.length).toBe(before)
  // The start-up run goes over the uris of spaces moved earlier again, which completes a run that stopped in between.
  expect(await storage.sweep({ repair: true })).toMatchObject({ repaired: 2, failed: 0 })
  expect(references.calls.slice(-2).map(c => c.projectId)).toEqual([old.id, untouched.id])

  // A uri kept from before the move is read at the new place; other people's stay as they are.
  expect(currentProjectUri(moved, `${from}/沉淀/偏好/a.md`)).toBe(`${to}/沉淀/偏好/a.md`)
  expect(currentProjectUri(moved, `${BASE}/别人的个人空间/沉淀/a.md`)).toBe(`${BASE}/别人的个人空间/沉淀/a.md`)
  expect(currentProjectUri(fresh, `${from}/沉淀/a.md`)).toBe(`${from}/沉淀/a.md`)
  const reads = []
  const context = createProjectContext({ viking: async (_config, action, payload) => { reads.push({ action, uri: payload.uri }); return action === 'ls' ? [] : {} } })
  await context.browse({ config: {}, project: moved, principal: { kind: 'user', id: 'u1', name: '王小明' } }, { uri: `${from}/沉淀` })
  expect(reads[0]).toEqual({ action: 'ls', uri: `${to}/沉淀` })
  await expect(context.browse({ config: {}, project: fresh, principal: { kind: 'user', id: 'u2', name: '新人' } }, { uri: `${to}/沉淀` })).rejects.toMatchObject({ statusCode: 403 })
})

test('the move is off until the setting turns it on, for every space or only the ones named', async () => {
  for (const value of [undefined, null, '', '  ', 'off', '0', 'false', 'yes', '1', 'not-an-id, 123']) expect(personalSpaceMoveScope(value)).toBeNull()
  expect(personalSpaceMoveScope(' ON ')).toBe('all')
  const a = 'eeee0001-0000-4000-8000-000000000001', b = 'eeee0002-0000-4000-8000-000000000002'
  expect([...personalSpaceMoveScope(`${a}，${b} junk`)]).toEqual([a, b])

  const store = createMemoryKnowledgeBaseProjectStore()
  const first = await store.create({ name: '演示甲的个人空间', client: '个人空间' }), second = await store.create({ name: '演示乙的个人空间', client: '个人空间' })
  const ov = fakeViking([`${BASE}/演示甲的个人空间`, `${BASE}/演示乙的个人空间`]), references = memoryReferences()
  const storage = createPersonalSpaceStorage({ store, viking: ov.viking, getConfig: async () => ({}), references, log: quiet })
  // Only the space named is moved; the other is not looked at, in OpenViking or in the database.
  expect(await storage.sweep({ repair: true, only: personalSpaceMoveScope(first.id) })).toEqual({ moved: 1, empty: 0, failed: 0, repaired: 0 })
  expect([...ov.dirs].sort()).toEqual([`${BASE}/${first.id}`, `${BASE}/演示乙的个人空间`].sort())
  expect(ov.calls.some(c => String(c.uri ?? c.fromUri).includes('演示乙'))).toBe(false)
  expect(references.calls.map(c => c.projectId)).toEqual([first.id])
  expect((await store.snapshot()).projects.find(p => p.id === second.id)).toMatchObject({ storageName: null, storageAlias: null })
  expect(await storage.pending()).toBe(1)
  expect(await storage.sweep({ only: personalSpaceMoveScope('on') })).toMatchObject({ moved: 1, failed: 0 })
  expect(await storage.pending()).toBe(0)
})

test('a move that stopped half-way is finished by the next run, and a doubtful one is left for a person', async () => {
  const store = createMemoryKnowledgeBaseProjectStore()
  const space = await store.create({ name: '安福杰尼的个人空间', client: '个人空间' })
  const from = `${BASE}/安福杰尼的个人空间`, to = `${BASE}/${space.id}`
  const find = async () => (await store.snapshot()).projects.find(p => p.id === space.id)

  // OpenViking is down: nothing changes and the space keeps working from where it is.
  const down = createPersonalSpaceStorage({ store, viking: async () => { throw new Error('OpenViking 连接失败') }, getConfig: async () => ({}), references: memoryReferences(), log: quiet })
  expect(await down.sweep()).toEqual({ moved: 0, empty: 0, failed: 1, repaired: 0 })
  expect(await find()).toMatchObject({ storageName: null, storageAlias: null })

  // The directory was moved but the database update failed: the next run finds it at the new place and completes.
  const ov = fakeViking([from])
  let fail = true
  const references = { calls: [], rewrite: async move => { if (fail) throw new Error('db down'); references.calls.push(move); return 3 } }
  const storage = createPersonalSpaceStorage({ store, viking: ov.viking, getConfig: async () => ({}), references, log: quiet })
  expect(await storage.sweep()).toMatchObject({ moved: 0, failed: 1 })
  expect([...ov.dirs]).toEqual([to])
  expect(await find()).toMatchObject({ storageName: space.id, storageAlias: '安福杰尼的个人空间' })
  fail = false
  expect(await storage.sweep({ repair: true })).toEqual({ moved: 0, empty: 0, failed: 0, repaired: 3 })
  expect(references.calls).toEqual([{ projectId: space.id, from, to }])
  expect(ov.calls.filter(c => c.action === 'mv')).toHaveLength(1)

  // Old and new both there: neither is touched.
  const other = await store.create({ name: 'alice的个人空间', client: '个人空间' })
  const both = fakeViking([`${BASE}/alice的个人空间`, `${BASE}/${other.id}`])
  const careful = createPersonalSpaceStorage({ store, viking: both.viking, getConfig: async () => ({}), references: memoryReferences(), log: quiet })
  expect(await careful.sweep()).toMatchObject({ moved: 0, failed: 1 })
  expect(both.calls.some(c => c.action === 'mv')).toBe(false)
  expect((await store.snapshot()).projects.find(p => p.id === other.id).storageName).toBeNull()
})

test('the saved uris of a moved space are rewritten in every table, in one transaction, and only once', async () => {
  const from = `${BASE}/示例用户甲的个人空间`, to = `${BASE}/p-1`
  const tables = {
    kb_context_imports: [
      { project_id: 'p-1', request_id: 'mem-1', result_json: JSON.stringify({ uri: `${from}/沉淀/偏好/a.md`, parent: `${from}/沉淀/偏好`, tags: ['kind=偏好'], by: 'u1' }) },
      { project_id: 'p-1', request_id: classifyId(`${from}/沉淀/偏好/a.md`), result_json: JSON.stringify({ uri: `${from}/沉淀/偏好/a.md`, tags: ['kind=经验'] }) },
      { project_id: 'p-1', request_id: 'pending-1', result_json: null },
      { project_id: 'p-2', request_id: 'x', result_json: JSON.stringify({ uri: `${from}（0001）/沉淀/a.md` }) },
    ],
    kb_promotions: [{ id: 'pr1', project_id: 'p-1', uri: `${from}/沉淀/经验/b.md` }, { id: 'pr2', project_id: 'p-2', uri: 'viking://resources/客户/示例咖啡/示例咖啡/沉淀/c.md' }],
    kb_context_files: [{ id: 'f1', project_id: 'p-1', storage: 'ov', ov_uri: `${from}/沉淀/原文件/v.mp4` }, { id: 'f2', project_id: 'p-1', storage: 'db', ov_uri: null }],
    kb_messages: [
      { id: 'm1', attachments_json: JSON.stringify([{ uri: `${from}/沉淀/原料/消息附件/d.md`, title: 'd', fileId: 'f9' }]) },
      { id: 'm2', attachments_json: '[]' }, { id: 'm3', attachments_json: null },
    ],
  }
  const log = []
  // Just enough SQL for these statements: the table, the LIKE text and the project filter.
  const connection = {
    beginTransaction: async () => log.push('begin'), commit: async () => log.push('commit'), rollback: async () => log.push('rollback'), release: () => log.push('release'),
    query: async (sql, params) => {
      const table = /(?:FROM|UPDATE)\s+(kb_\w+)/.exec(sql)[1], rows = tables[table]
      if (sql.startsWith('SELECT')) {
        const column = { kb_context_imports: 'result_json', kb_promotions: 'uri', kb_context_files: 'ov_uri', kb_messages: 'attachments_json' }[table]
        const needle = params.at(-1).slice(1, -1).replace(/\\(.)/g, '$1'), projectId = table === 'kb_messages' ? null : params[0]
        return [rows.filter(r => (!projectId || r.project_id === projectId) && String(r[column] ?? '').includes(needle) && (table !== 'kb_context_files' || r.storage === 'ov')).map(r => ({ ...r }))]
      }
      log.push(sql.split(' ').slice(0, 3).join(' '))
      if (sql.startsWith('DELETE')) { tables[table] = rows.filter(r => !(r.project_id === params[0] && r.request_id === params[1])); return [{}] }
      if (table === 'kb_context_imports') Object.assign(rows.find(r => r.project_id === params[2] && r.request_id === params[3]), { request_id: params[0], result_json: params[1] })
      else Object.assign(rows.find(r => r.id === params[1]), { [{ kb_promotions: 'uri', kb_context_files: 'ov_uri', kb_messages: 'attachments_json' }[table]]: params[0] })
      return [{}]
    },
  }
  const references = createStorageReferences({ getConnection: async () => connection })
  expect(await references.rewrite({ projectId: 'p-1', from, to })).toBe(5)
  expect(log[0]).toBe('begin')
  expect(log.slice(-2)).toEqual(['commit', 'release'])
  const imports = Object.fromEntries(tables.kb_context_imports.filter(r => r.project_id === 'p-1').map(r => [r.request_id, r.result_json && JSON.parse(r.result_json)]))
  expect(imports['mem-1']).toEqual({ uri: `${to}/沉淀/偏好/a.md`, parent: `${to}/沉淀/偏好`, tags: ['kind=偏好'], by: 'u1' })
  // The kind someone gave the entry is found under the key of its new uri.
  expect(imports[classifyId(`${to}/沉淀/偏好/a.md`)]).toEqual({ uri: `${to}/沉淀/偏好/a.md`, tags: ['kind=经验'] })
  expect(imports[classifyId(`${from}/沉淀/偏好/a.md`)]).toBeUndefined()
  expect(tables.kb_context_imports.find(r => r.project_id === 'p-2').result_json).toContain(`${from}（0001）`)
  expect(tables.kb_promotions.map(r => r.uri)).toEqual([`${to}/沉淀/经验/b.md`, 'viking://resources/客户/示例咖啡/示例咖啡/沉淀/c.md'])
  expect(tables.kb_context_files.map(r => r.ov_uri)).toEqual([`${to}/沉淀/原文件/v.mp4`, null])
  expect(JSON.parse(tables.kb_messages[0].attachments_json)).toEqual([{ uri: `${to}/沉淀/原料/消息附件/d.md`, title: 'd', fileId: 'f9' }])
  // Nothing is left to change on a second run.
  expect(await references.rewrite({ projectId: 'p-1', from, to })).toBe(0)

  // A failure rolls everything back, and a table that does not exist yet is skipped.
  const failing = { ...connection, query: async sql => { if (sql.includes('kb_promotions')) throw new Error('boom'); return connection.query(sql, [`p-1`, `%${from}%`]) } }
  log.length = 0
  await expect(createStorageReferences({ getConnection: async () => failing }).rewrite({ projectId: 'p-1', from, to })).rejects.toThrow('boom')
  expect(log.slice(-2)).toEqual(['rollback', 'release'])
  const partial = { ...connection, query: async (sql, params) => { if (sql.includes('kb_messages')) throw Object.assign(new Error('no table'), { code: 'ER_NO_SUCH_TABLE' }); return connection.query(sql, params) } }
  expect(await createStorageReferences({ getConnection: async () => partial }).rewrite({ projectId: 'p-1', from, to })).toBe(0)
})
