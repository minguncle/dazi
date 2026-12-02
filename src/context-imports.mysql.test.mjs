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
