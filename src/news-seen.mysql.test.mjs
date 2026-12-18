// @vitest-environment node
import { randomUUID } from 'node:crypto'
import mysql from 'mysql2/promise'
import { expect, it } from 'vitest'
import { createNewsSeenStore, migrateNewsSeen } from '../server/news-seen.mjs'

it.skipIf(process.env.RUN_KB_PROJECT_DB_TEST !== 'true')('多台设备同时确认时按清单顺序保留最新记录', async () => {
  const options = { host: process.env.MYSQL_HOST || '127.0.0.1', port: Number(process.env.MYSQL_PORT || 3306),
    user: process.env.MYSQL_USER || 'root', password: process.env.MYSQL_PASSWORD || '' }
  const database = 'dazi_news_seen_' + randomUUID().replaceAll('-', '')
  const admin = await mysql.createConnection(options)
  let pool
  try {
    await admin.query(`CREATE DATABASE ${database} CHARACTER SET utf8mb4`)
    pool = mysql.createPool({ ...options, database, connectionLimit: 4 })
    await migrateNewsSeen(pool)
    await migrateNewsSeen(pool)
    const store = createNewsSeenStore(pool)
    expect(await store.get('reader')).toBeNull()
    await Promise.all([
      store.advance('reader', 'z-first', []),
      store.advance('reader', 'a-last', ['middle', 'z-first']),
      store.advance('reader', 'middle', ['z-first']),
    ])
    expect(await store.get('reader')).toBe('a-last')
    expect(await store.advance('reader', 'z-first', [])).toBe('a-last')
    expect(await store.advance('other', 'z-first', [])).toBe('z-first')
  } finally {
    await pool?.end()
    try { await admin.query(`DROP DATABASE IF EXISTS ${database}`) } finally { await admin.end() }
  }
}, 30_000)
