// @vitest-environment node
// Which uploads to object storage are under way, per person, in the table both instances share (README「大文件存储」):
// against a real MySQL and a stand-in bucket.
import { testDatabase } from './test/mysql-database.mjs'
import { it, expect } from 'vitest'
import mysql from 'mysql2/promise'
import dotenv from 'dotenv'
import { ACTIVE_UPLOADS, createObjectStore, createObjectUploadRecords, migrateObjectUploads } from '../server/object-store.mjs'
import { startFakeS3 } from './test/fake-s3.mjs'
import { errorMessage } from '../server/i18n/index.mjs'

// The eleventh is refused: its code, and its words as someone reading Chinese is told them (docs/i18n.md).
async function refusedAsTooMany(promise) {
  const error = await promise.then(() => { throw new Error('not refused') }, e => e)
  expect(error).toMatchObject({ statusCode: 429, code: 'UPLOAD_TOO_MANY' })
  expect(errorMessage(error, 'zh-CN')).toBe('同时在传的文件太多，请等前面的传完')
}

it.skipIf(process.env.RUN_KB_PROJECT_DB_TEST !== 'true')('counts what each person has under way across both instances, and lets go of what is finished, called off or run out', async () => {
  if (process.env.KB_PROJECT_TEST_ENV) dotenv.config({ path: process.env.KB_PROJECT_TEST_ENV, quiet: true })
  const options = { host: process.env.MYSQL_HOST || '127.0.0.1', port: Number(process.env.MYSQL_PORT || 3306), user: process.env.MYSQL_USER || 'root', password: process.env.MYSQL_PASSWORD || '' }
  const database = testDatabase('object_uploads_test')
  const admin = await mysql.createConnection(options)
  const fake = await startFakeS3()
  let pool
  try {
    await admin.query(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4`)
    pool = mysql.createPool({ ...options, database, connectionLimit: 3 })
    // Both instances make it as they start.
    await migrateObjectUploads(pool)
    await migrateObjectUploads(pool)
    const records = createObjectUploadRecords(pool)
    const instance = () => createObjectStore(fake.config, { partBytes: 4, maxBytes: 64, uploads: createObjectUploadRecords(pool) })
    const a = instance(), b = instance()
    const owner = { ownerKind: 'user', ownerId: 'u1', projectId: 'personal' }
    const ownerOf = i => ({ ...owner, projectId: i % 2 ? 'p2' : 'personal' })
    const started = []
    for (let i = 0; i < ACTIVE_UPLOADS; i++) started.push(await (i % 2 ? a : b).startUpload({ owner: ownerOf(i), purpose: i % 3 ? 'message' : 'import', name: 'a.bin', size: 3 }))
    expect(await records.count(owner)).toBe(ACTIVE_UPLOADS)
    // Whichever instance is asked, and whatever the project or the purpose.
    await refusedAsTooMany(a.startUpload({ owner, purpose: 'message', name: 'a.bin', size: 3 }))
    await refusedAsTooMany(b.startUpload({ owner: ownerOf(1), purpose: 'import', name: 'a.bin', size: 3 }))
    expect(fake.uploads.size).toBe(ACTIVE_UPLOADS)
    expect(await records.count({ ownerKind: 'user', ownerId: 'u2' })).toBe(0)
    // Called off on the other instance than the one it began on: room for one more, on either.
    await a.abortUpload(started[0].ticket, ownerOf(0))
    await b.startUpload({ owner, purpose: 'message', name: 'a.bin', size: 3 })
    await refusedAsTooMany(a.startUpload({ owner, purpose: 'message', name: 'a.bin', size: 3 }))
    // Finished on the other instance too.
    const one = started[1]
    expect((await fetch(one.parts[0].url, { method: one.parts[0].method, headers: one.parts[0].headers, body: 'abc' })).status).toBe(200)
    await b.finishUpload(one.ticket, ownerOf(1), 'message')
    await a.startUpload({ owner, purpose: 'message', name: 'a.bin', size: 3 })
    expect(await records.count(owner)).toBe(ACTIVE_UPLOADS)
    // Ones left unfinished count no more once their tickets have run out, and go when the next one is written.
    await pool.query('UPDATE kb_object_uploads SET expires_at=? WHERE owner_id=?', [new Date(Date.now() - 1000), 'u1'])
    expect(await records.count(owner)).toBe(0)
    await a.startUpload({ owner, purpose: 'message', name: 'a.bin', size: 3 })
    const [[left]] = await pool.query('SELECT COUNT(*) AS n FROM kb_object_uploads')
    expect(Number(left.n)).toBe(1)
  } finally {
    await pool?.end()
    await admin.query(`DROP DATABASE IF EXISTS \`${database}\``)
    await admin.end()
    await fake.close()
  }
}, 120000)
