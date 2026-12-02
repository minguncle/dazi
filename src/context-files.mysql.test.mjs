// @vitest-environment node
import { testDatabase } from './test/mysql-database.mjs'
import { it, expect } from 'vitest'
import mysql from 'mysql2/promise'
import dotenv from 'dotenv'
import { randomBytes } from 'node:crypto'
import { createContextFileStore, migrateContextFiles } from '../server/context-files.mjs'
import { errorMessage } from '../server/i18n/index.mjs'

it.skipIf(process.env.RUN_KB_PROJECT_DB_TEST !== 'true')('keeps document originals and media references in MySQL', async () => {
  if (process.env.KB_PROJECT_TEST_ENV) dotenv.config({ path: process.env.KB_PROJECT_TEST_ENV, quiet: true })
  const options = { host: process.env.MYSQL_HOST || '127.0.0.1', port: Number(process.env.MYSQL_PORT || 3306), user: process.env.MYSQL_USER || 'root', password: process.env.MYSQL_PASSWORD || '' }
  const database = testDatabase('context_files_test')
  const admin = await mysql.createConnection(options)
  let pool
  try {
    await admin.query(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4`)
    pool = mysql.createPool({ ...options, database, connectionLimit: 3 })
    await migrateContextFiles(pool)
    await migrateContextFiles(pool)
    const store = createContextFileStore(pool)
    // A 30 MB document must round-trip byte for byte.
    const data = randomBytes(30 * 1024 * 1024)
    const doc = await store.save({ projectId: 'p1', name: '周报.pdf', mime: 'application/pdf', size: data.length, storage: 'db', data, createdBy: '示例投放' })
    const media = await store.save({ projectId: 'p1', name: '周会.mp3', mime: 'audio/mpeg', size: 8, storage: 'ov', ovUri: 'viking://resources/客户/a/b/系统/示例检索/原文件/x/x.mp3', createdBy: '示例检索' })
    const back = await store.get(doc.id)
    expect(back).toMatchObject({ projectId: 'p1', name: '周报.pdf', mime: 'application/pdf', size: data.length, storage: 'db', filePath: null, createdBy: '示例投放' })
    expect(Buffer.compare(back.data, data)).toBe(0)
    const metadata = await store.meta(doc.id)
    expect(metadata).toMatchObject({ id: doc.id, projectId: 'p1', storage: 'db', filePath: null })
    expect(metadata).not.toHaveProperty('data')
    expect(await store.get(media.id)).toMatchObject({ storage: 'ov', ovUri: 'viking://resources/客户/a/b/系统/示例检索/原文件/x/x.mp3', data: null })
    expect(await store.get('0'.repeat(32))).toBeNull()
    const explicitId = 'c'.repeat(32), explicit = { id: explicitId, projectId: 'p1', name: 'archive.bin', mime: 'application/octet-stream', size: 8, storage: 'fs', filePath: 'files/cc/archive', createdBy: '示例投放' }
    await expect(store.save(explicit)).resolves.toEqual({ id: explicitId, storage: 'fs' })
    await expect(store.save(explicit)).resolves.toEqual({ id: explicitId, storage: 'fs', existed: true })
    // The conflict's words in Chinese for someone who reads Chinese (docs/i18n.md), and its code.
    for (const other of [{ ...explicit, projectId: 'p2' }, { ...explicit, filePath: 'files/dd/archive' }]) {
      const conflict = await store.save(other).catch(error => error)
      expect(conflict).toMatchObject({ statusCode: 409, code: 'CONTEXT_FILE_RECORD_CONFLICT' })
      expect(errorMessage(conflict, 'zh-CN')).toBe('文件记录冲突')
    }
  } finally {
    await pool?.end()
    await admin.query(`DROP DATABASE IF EXISTS \`${database}\``)
    await admin.end()
  }
}, 120000)
