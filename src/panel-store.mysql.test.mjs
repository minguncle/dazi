// @vitest-environment node
// 面板会话落库：两种链接（本人登录发的、个人令牌换的）只靠 kind 分开，票据只能用一次。
import { testDatabase } from './test/mysql-database.mjs'
import { expect, it } from 'vitest'
import mysql from 'mysql2/promise'
import dotenv from 'dotenv'
import { createMemoryPanelStore, createPanelStore, migratePanel } from '../server/panel.mjs'

const databaseTest = it.skipIf(process.env.RUN_KB_PROJECT_DB_TEST !== 'true')
const check = async store => {
  await store.put('t1', 'ticket', 'li', 60_000, 'source')
  await store.put('t2', 'pticket', 'li', 60_000)
  expect(await store.take('t1')).toEqual({ userId: 'li', proven: false, sourceTokenId: 'source' })
  expect(await store.take('t1')).toBeNull()
  expect(await store.take('t2')).toEqual({ userId: 'li', proven: true, sourceTokenId: null })
  expect(await store.take('nope')).toBeNull()
  await store.put('s1', 'session', 'li', 60_000, 'source')
  await store.put('s2', 'psession', 'li', 60_000)
  await store.put('v1', 'view', 'li', 60_000)
  // a session is one whichever way it was opened; only the signed-in kind counts as the person at the page
  expect(await store.lookup('s1')).toEqual({ kind: 'session', userId: 'li', sourceTokenId: 'source' })
  expect(await store.find('s1')).toBe('li')
  expect(await store.find('s2')).toBe('li')
  expect(await store.find('s1', 'psession')).toBeNull()
  expect(await store.find('s2', 'psession')).toBe('li')
  // nothing else passes for a session, and a ticket is never one
  expect(await store.find('v1')).toBeNull()
  expect(await store.find('v1', 'view')).toBe('li')
  expect(await store.find('t2')).toBeNull()
  expect(await store.take('s2')).toBeNull()
  await store.drop('s2')
  expect(await store.find('s2')).toBeNull()
}

it('内存里的面板会话：两种链接分得开', () => check(createMemoryPanelStore()))

async function database(work) {
  if (process.env.KB_PROJECT_TEST_ENV) dotenv.config({ path: process.env.KB_PROJECT_TEST_ENV, quiet: true })
  const options = { host: process.env.MYSQL_HOST || '127.0.0.1', port: Number(process.env.MYSQL_PORT || 3306), user: process.env.MYSQL_USER || 'root', password: process.env.MYSQL_PASSWORD || '' }
  const db = testDatabase('panel_store_test'), admin = await mysql.createConnection(options)
  let pool
  try {
    await admin.query(`CREATE DATABASE ${db} CHARACTER SET utf8mb4`)
    pool = mysql.createPool({ ...options, database: db, connectionLimit: 4 })
    await work(pool)
  } finally {
    await pool?.end()
    try { await admin.query(`DROP DATABASE IF EXISTS ${db}`) } finally { await admin.end() }
  }
}

databaseTest('库里的面板会话：两种链接分得开', () => database(async pool => {
  await migratePanel(pool)
  await check(createPanelStore(pool))
}), 120000)

databaseTest('a delayed upgrade preserves views issued after another instance added the column', () => database(async pool => {
  await migratePanel(pool)
  await pool.query('ALTER TABLE kb_panel_sessions DROP COLUMN source_token_id')
  const entered = Promise.withResolvers(), resume = Promise.withResolvers()
  const delayed = migratePanel({ async query(sql, ...args) {
    if (sql.startsWith('DELETE FROM kb_panel_sessions')) {
      entered.resolve()
      await resume.promise
    }
    return pool.query(sql, ...args)
  } })
  try {
    await entered.promise
    await migratePanel(pool)
    await createPanelStore(pool).put('fresh', 'view', 'li', 60_000)
  } finally { resume.resolve() }
  await delayed
  expect(await createPanelStore(pool).find('fresh', 'view')).toBe('li')
}), 120000)

databaseTest('only personal sign-in credentials survive the source column upgrade', () => database(async pool => {
  await migratePanel(pool)
  await pool.query('ALTER TABLE kb_panel_sessions DROP COLUMN source_token_id')
  const insert = (hash, kind) => pool.query('INSERT INTO kb_panel_sessions (secret_hash,kind,user_id,created_at,expires_at) VALUES (?,?,?,NOW(),NOW()+INTERVAL 1 DAY)', [hash, kind, 'li'])
  for (const kind of ['view','preview','ticket','session','pticket','psession']) await insert(kind, kind)
  await migratePanel(pool)
  const [remaining] = await pool.query('SELECT kind FROM kb_panel_sessions ORDER BY kind')
  expect(remaining.map(row => row.kind)).toEqual(['psession', 'pticket'])
  // Once the schema is current, restarting preserves newly issued rows (including personal views with no token).
  await insert('new-view', 'view')
  await insert('legacy', 'session')
  await migratePanel(pool)
  expect(await createPanelStore(pool).find('new-view', 'view')).toBe('li')
  expect(await createPanelStore(pool).lookup('legacy')).toEqual({ userId: 'li', kind: 'session', sourceTokenId: null })
}), 120000)
