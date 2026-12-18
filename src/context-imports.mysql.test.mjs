// @vitest-environment node
import { testDatabase } from './test/mysql-database.mjs'
import { it, expect } from 'vitest'
import mysql from 'mysql2/promise'
import dotenv from 'dotenv'
import { createContextImportStore, migrateContextImports } from '../server/context-imports.mjs'

it.skipIf(process.env.RUN_KB_PROJECT_DB_TEST !== 'true')('records requestIds in MySQL: one claim wins, done replays, failures release, stale claims are taken over', async () => {
  if (process.env.KB_PROJECT_TEST_ENV) dotenv.config({ path: process.env.KB_PROJECT_TEST_ENV, quiet: true })
  const options = { host: process.env.MYSQL_HOST || '127.0.0.1', port: Number(process.env.MYSQL_PORT || 3306), user: process.env.MYSQL_USER || 'root', password: process.env.MYSQL_PASSWORD || '' }
  const database = testDatabase('context_imports_test')
  const admin = await mysql.createConnection(options)
  let pool
  try {
    await admin.query(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4`)
    pool = mysql.createPool({ ...options, database, connectionLimit: 5 })
    await migrateContextImports(pool)
    await migrateContextImports(pool)
    const store = createContextImportStore(pool, { staleMs: 60_000 })
    const fp = 'a'.repeat(64)
    // Concurrent resends: exactly one claims.
    const claims = await Promise.all(Array.from({ length: 5 }, () => store.claim('p1', 'req-00000001', fp)))
    expect(claims.filter(c => c.state === 'claimed')).toHaveLength(1)
    expect(claims.filter(c => c.state === 'pending')).toHaveLength(4)
    await store.complete('p1', 'req-00000001', { uri: 'viking://x', status: 'ok' })
    const done = await store.claim('p1', 'req-00000001', fp)
    expect(done).toMatchObject({ state: 'done', fingerprint: fp, result: { uri: 'viking://x', status: 'ok' } })
    // A new version takes the done record over exactly once; a stale copy of the record cannot.
    expect(await store.takeover('p1', 'req-00000001', { ...done, updatedAt: new Date(0) }, 'c'.repeat(64))).toBe(false)
    const racers = await Promise.all(Array.from({ length: 3 }, () => store.takeover('p1', 'req-00000001', done, 'c'.repeat(64))))
    expect(racers.filter(Boolean)).toHaveLength(1)
    expect(await store.claim('p1', 'req-00000001', 'c'.repeat(64))).toMatchObject({ state: 'pending', fingerprint: 'c'.repeat(64) })
    await store.complete('p1', 'req-00000001', { uri: 'viking://y', status: 'ok' })
    expect(await store.claim('p1', 'req-00000001', 'c'.repeat(64))).toMatchObject({ state: 'done', result: { uri: 'viking://y', status: 'ok' } })
    expect((await store.claim('p2', 'req-00000001', fp)).state).toBe('claimed')
    // A failure releases the claim.
    expect((await store.claim('p1', 'req-00000002', fp)).state).toBe('claimed')
    await store.release('p1', 'req-00000002')
    expect((await store.claim('p1', 'req-00000002', fp)).state).toBe('claimed')
    // What a person said about the entry goes on its own record and nothing else of the record changes; not for another address.
    await store.judge('p1', 'req-00000001', 'viking://other', '原始')
    expect((await store.results('p1')).find(r => r.requestId === 'req-00000001')).toEqual({ uri: 'viking://y', status: 'ok', requestId: 'req-00000001' })
    await store.judge('p1', 'req-00000001', 'viking://y', '原始')
    expect((await store.results('p1')).find(r => r.requestId === 'req-00000001')).toEqual({ uri: 'viking://y', status: 'ok', judged: '原始', requestId: 'req-00000001' })
    expect(await store.one('p1', 'req-00000001')).toEqual({ uri: 'viking://y', status: 'ok', judged: '原始', requestId: 'req-00000001', fingerprint: 'c'.repeat(64) })
    await store.judge('p1', 'req-00000001', 'viking://y', null)
    expect(await store.one('p1', 'req-00000001')).toEqual({ uri: 'viking://y', status: 'ok', requestId: 'req-00000001', fingerprint: 'c'.repeat(64) })
    expect(await store.one('p1', 'req-missing1')).toBeNull()
    expect(await store.latestAt('p1', ['viking://none', 'viking://y'])).toMatchObject({ requestId: 'req-00000001' })
    expect(await store.latestAt('p1', ['viking://none'])).toBeNull()
    expect((await store.claim('p1', 'req-00000001', 'c'.repeat(64))).state).toBe('done')
    // release never removes a finished record.
    await store.release('p1', 'req-00000001')
    expect((await store.claim('p1', 'req-00000001', fp)).state).toBe('done')
    // An import that answered early carries a mark; only the report about that very write takes it off.
    expect((await store.claim('p1', 'req-00000003', fp)).state).toBe('claimed')
    await store.complete('p1', 'req-00000003', { uri: 'viking://z', status: 'ok', processingSince: '2026-11-18T02:00:00.000Z', importId: '0123456789abcdef', processingTasks: [{ id: 'task-1', entry: true }] })
    await store.settle('p1', 'req-00000003', 'fedcba9876543210', 'late report of an earlier write')
    await store.settle('p1', 'req-00000003', "x' OR '1'='1", 'not an id')
    expect((await store.claim('p1', 'req-00000003', fp)).result).toMatchObject({ importId: '0123456789abcdef', processingSince: '2026-11-18T02:00:00.000Z' })
    await Promise.all([store.settle('p1', 'req-00000003', '0123456789abcdef', '摘要生成失败'), store.settle('p1', 'req-00000003', '0123456789abcdef', '摘要生成失败')])
    expect((await store.claim('p1', 'req-00000003', fp)).result).toEqual({ uri: 'viking://z', status: 'ok', processingError: '摘要生成失败' })
    expect((await store.claim('p1', 'req-00000003', fp)).result).not.toHaveProperty('processingTasks')
    // The store ended under another name: that name replaces the first.
    expect((await store.claim('p1', 'req-00000004', fp)).state).toBe('claimed')
    await store.complete('p1', 'req-00000004', { uri: 'viking://n', status: 'ok', processingSince: '2026-11-18T02:00:00.000Z', importId: 'aaaaaaaaaaaaaaaa' })
    await store.settle('p1', 'req-00000004', 'aaaaaaaaaaaaaaaa', undefined, 'viking://n_1')
    expect((await store.claim('p1', 'req-00000004', fp)).result).toEqual({ uri: 'viking://n_1', status: 'ok' })
    // A stale pending claim is taken over by one retry.
    await pool.query('UPDATE kb_context_imports SET updated_at=? WHERE project_id=? AND request_id=?', [new Date(Date.now() - 120_000), 'p1', 'req-00000002'])
    const takeovers = await Promise.all(Array.from({ length: 3 }, () => store.claim('p1', 'req-00000002', 'b'.repeat(64))))
    expect(takeovers.filter(c => c.state === 'claimed')).toHaveLength(1)
  } finally {
    await pool?.end()
    await admin.query(`DROP DATABASE IF EXISTS \`${database}\``)
    await admin.end()
  }
}, 120000)

it.skipIf(process.env.RUN_KB_PROJECT_DB_TEST !== 'true')('hides entries and excerpts taken back, and brings them back, on real MySQL', async () => {
  const { createHiddenNotes, followAddresses, migrateHiddenNotes } = await import('../server/hidden-notes.mjs')
  const { createMemoryService, migrateMemories } = await import('../server/memory-capture.mjs')
  const options = { host: process.env.MYSQL_HOST || '127.0.0.1', port: Number(process.env.MYSQL_PORT || 3306), user: process.env.MYSQL_USER || 'root', password: process.env.MYSQL_PASSWORD || '' }
  const { default: driver } = await import('mysql2/promise')
  const database = `dazi_hidden_test_${Date.now()}`, admin = await driver.createConnection(options)
  let pool
  try {
    await admin.query(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4`)
    pool = driver.createPool({ ...options, database, connectionLimit: 3 })
    for (const migrate of [migrateContextImports, migrateHiddenNotes, migrateHiddenNotes, migrateMemories, migrateMemories]) await migrate(pool)
    const hidden = createHiddenNotes({ pool }), at = n => `viking://resources/客户/甲/甲项目/沉淀/经验/2026-11-01_条目${n}`
    const many = Array.from({ length: 1200 }, (_, n) => ({ projectId: 'p1', uri: at(n), state: n ? '有效' : '待确认' }))
    await hidden.hide(many, { batch: 'old-1' }); await hidden.hide(many.slice(0, 1), { batch: 'again' })
    const unseen = await hidden.among([at(0), `${at(1199)}/正文.md`, at(9999)])
    expect([unseen(at(0)), unseen(`${at(1199)}/正文.md`), unseen(at(9999))]).toEqual([true, true, false])
    await hidden.markTagged(at(0))
    expect(await hidden.batches()).toMatchObject([{ batch: 'old-1', total: 1200, tagged: 1 }])
    expect(await hidden.list('old-1', { tagged: true })).toEqual([{ projectId: 'p1', uri: at(0), state: '待确认', tagged: true }])
    await hidden.show(many.map(item => item.uri))
    expect((await hidden.among([at(0)]))(at(0))).toBe(false)

    const scope = { project: { id: 'me', client: '个人空间' }, principal: { id: 'u1', name: '小明' } }, project = { id: 'p1', name: '北山酒店', client: '北山' }
    const imports = followAddresses(createContextImportStore(pool), hidden)
    const file = async (requestId, uri) => { await imports.claim('p1', requestId, '0'.repeat(64)); await imports.complete('p1', requestId, { uri }); return { uri } }
    const service = createMemoryService({ pool, hidden, imports, excerpts: true, spaces: async () => [project], wait: () => new Promise(() => {}), log: () => {},
      context: { import: async (_scope, item) => file(item.requestId, at('新')), removeNote: async () => { throw new Error('still processing') }, listNotes: async () => [] },
      llm: { distill: async () => ({ quotes: [{ p: [1], kind: '进展', head: '北山切回甲工具', project: '北山酒店', reach: 'project', triggers: ['进线为零', '北山切回'] }] }) } })
    const open = async () => ({ project, principal: scope.principal })
    const { published } = await service.capture(scope, { agent: 'claude', sessionId: 's', text: '用户：北山今天切回甲工具了，以后从今天算', projects: ['北山酒店'], open })
    await expect.poll(async () => (await pool.query('SELECT uri FROM kb_memories'))[0][0].uri).toBe(at('新'))
    expect((await service.recall(scope, { query: '早', filed: true })).filed).toHaveLength(1)
    expect((await service.recall(scope, { query: '早', filed: true })).filed).toBeUndefined()
    await service.act(scope, published[0].id, { action: 'forget', open })
    expect((await hidden.among([at('新')]))(at('新'))).toBe(true)
    expect(await service.settleWithdrawals()).toMatchObject({ failed: 0 })
    expect(await hidden.leftovers(10)).toEqual(expect.any(Array))
    await file(`say-${published[0].id}`, at('挪走'))
    expect((await hidden.among([at('挪走')]))(at('挪走'))).toBe(true)
    await file('other', at('挪走'))
    expect((await hidden.among([at('挪走')]))(at('挪走'))).toBe(false)
  } finally {
    await pool?.end()
    await admin.query(`DROP DATABASE IF EXISTS \`${database}\``)
    await admin.end()
  }
}, 60_000)

it.skipIf(process.env.RUN_KB_PROJECT_DB_TEST !== 'true')('pages a personal backlog past 200 and opens the oldest by id, on real MySQL', async () => {
  const { createMemoryService, migrateMemories } = await import('../server/memory-capture.mjs')
  const options = { host: process.env.MYSQL_HOST || '127.0.0.1', port: Number(process.env.MYSQL_PORT || 3306), user: process.env.MYSQL_USER || 'root', password: process.env.MYSQL_PASSWORD || '' }
  const { default: driver } = await import('mysql2/promise')
  const database = `dazi_memory_pages_test_${Date.now()}`, admin = await driver.createConnection(options)
  let pool
  try {
    await admin.query(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4`)
    pool = driver.createPool({ ...options, database, connectionLimit: 3 })
    await migrateMemories(pool)
    const at = n => new Date(Date.UTC(2026, 10, 12) + n * 60_000)
    const rows = Array.from({ length: 230 }, (_, n) => [`00000000-0000-0000-0000-${String(n).padStart(12, '0')}`, 'me', 'personal', '偏好', `规则${n}`, 'x', 'pending', at(n), at(n)])
    await pool.query('INSERT INTO kb_memories (id, space_id, scope, kind, title, body, status, created_at, updated_at) VALUES ?', [rows])
    const scope = { project: { id: 'me', client: '个人空间' }, principal: { id: 'u1', name: '小明' } }
    const service = createMemoryService({ pool, context: {}, llm: null, alerts: { report: () => {} }, log: () => {} })
    const first = await service.list(scope, { status: 'pending' }), second = await service.list(scope, { status: 'pending', offset: 200 })
    expect([first.total, first.memories.length, second.memories.length]).toEqual([230, 200, 30])
    expect(new Set([...first.memories, ...second.memories].map(m => m.id)).size).toBe(230)
    expect(await service.get(scope, rows[0][0])).toMatchObject({ memory: { title: '规则0', status: 'pending' } })
    await expect(service.get({ ...scope, project: { ...scope.project, id: 'someone-else' } }, rows[0][0])).rejects.toMatchObject({ statusCode: 404 })
  } finally {
    await pool?.end()
    await admin.query(`DROP DATABASE IF EXISTS \`${database}\``)
    await admin.end()
  }
}, 60_000)
