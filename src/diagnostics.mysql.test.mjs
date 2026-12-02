// @vitest-environment node
import { testDatabase } from './test/mysql-database.mjs'
import { describe, expect, it, beforeAll, afterAll } from 'vitest'
import mysql from 'mysql2/promise'
import dotenv from 'dotenv'
import { createDiagnosticStore, migrateDiagnostics } from '../server/diagnostics.mjs'

describe.skipIf(process.env.RUN_KB_PROJECT_DB_TEST !== 'true')('diagnostic reports in MySQL', () => {
  let admin, pool, store
  const database = testDatabase('diag_test')
  beforeAll(async () => {
    if (process.env.KB_PROJECT_TEST_ENV) dotenv.config({ path: process.env.KB_PROJECT_TEST_ENV, quiet: true })
    const options = { host: process.env.MYSQL_HOST || '127.0.0.1', port: Number(process.env.MYSQL_PORT || 3306), user: process.env.MYSQL_USER || 'root', password: process.env.MYSQL_PASSWORD || '' }
    admin = await mysql.createConnection(options); await admin.query(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4`)
    pool = mysql.createPool({ ...options, database }); await migrateDiagnostics(pool); await migrateDiagnostics(pool); store = createDiagnosticStore(pool)
  }, 120_000)
  afterAll(async () => { await pool?.end(); await admin?.query(`DROP DATABASE IF EXISTS \`${database}\``); await admin?.end() })
  it('stores, prefixes, orders, limits and prunes', async () => {
    const old = new Date('2026-01-01T00:00:00Z'), now = new Date('2026-11-19T00:00:00Z')
    await store.add({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', userId: 'u1', userName: '甲', source: 'cli', note: '', client: {}, server: {}, createdAt: old })
    await store.add({ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', userId: 'u1', userName: '甲', source: 'panel', note: '', client: {}, server: {}, createdAt: now })
    expect(await store.findByPrefix('aaaaaaaa')).toEqual(['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'])
    expect((await store.list({ userId: 'u1', limit: 1 })).map(row => row.id)).toEqual(['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'])
    expect(await store.prune(new Date('2026-02-01T00:00:00Z'))).toBe(1)
  })
})
