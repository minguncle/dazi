// @vitest-environment node
// 应用第二批落库的部分：回调记录表、图片表，以及私信换卡片（卡片和正文一起改）。
import { testDatabase } from './test/mysql-database.mjs'
import { expect, it } from 'vitest'
import mysql from 'mysql2/promise'
import dotenv from 'dotenv'
import { randomBytes, randomUUID } from 'node:crypto'
import { createAppCallbackStore, migrateAppCallbacks } from '../server/app-callbacks.mjs'
import { createMessageStore, migrateMessages } from '../server/messages.mjs'

const databaseTest = it.skipIf(process.env.RUN_KB_PROJECT_DB_TEST !== 'true')
async function withDatabase(check) {
  if (process.env.KB_PROJECT_TEST_ENV) dotenv.config({ path: process.env.KB_PROJECT_TEST_ENV, quiet: true })
  const options = { host: process.env.MYSQL_HOST || '127.0.0.1', port: Number(process.env.MYSQL_PORT || 3306), user: process.env.MYSQL_USER || 'root', password: process.env.MYSQL_PASSWORD || '' }
  const db = testDatabase('app_callbacks_test'), admin = await mysql.createConnection(options), pools = []
  try {
    await admin.query(`CREATE DATABASE ${db} CHARACTER SET utf8mb4`)
    for (let i = 0; i < 2; i++) pools.push(mysql.createPool({ ...options, database: db, connectionLimit: 4 }))
    // Twice over: the migration is run on every start.
    for (const pool of pools) { await migrateAppCallbacks(pool); await migrateMessages(pool) }
    await check(pools)
  } finally {
    await Promise.all(pools.map(pool => pool.end()))
    try { await admin.query(`DROP DATABASE IF EXISTS ${db}`) } finally { await admin.end() }
  }
}

databaseTest('回调记录、图片和换卡片在 MySQL 里跨连接池一致', () => withDatabase(async pools => {
  const first = createAppCallbackStore(pools[0]), second = createAppCallbackStore(pools[1])
  const appId = 'zya_0123456789abcdef', at = new Date('2026-11-30T02:00:00.000Z')
  await first.recordCallback({ id: randomUUID(), appId, type: 'card.action', messageId: randomUUID(), userId: 'u2', userName: '李四', status: 'ok', httpStatus: 200, tookMs: 120, error: null, createdAt: at })
  await first.recordCallback({ id: randomUUID(), appId, type: 'message.reply', messageId: null, userId: null, userName: null, status: 'failed', httpStatus: null, tookMs: 3001, error: '应用没有在限定时间内回答', createdAt: new Date(at.getTime() + 1000) })
  await first.recordCallback({ id: randomUUID(), appId: 'zya_ffffffffffffffff', type: 'card.action', status: 'ok', httpStatus: 200, tookMs: 1, createdAt: at })
  const listed = await second.listCallbacks(appId, 10)
  expect(listed.map(row => [row.type, row.status, row.httpStatus, row.userName, row.error])).toEqual([
    ['message.reply', 'failed', null, null, '应用没有在限定时间内回答'], ['card.action', 'ok', 200, '李四', null]])
  expect(await second.listCallbacks(appId, 1)).toHaveLength(1)

  const image = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(300 * 1024)])
  const id = randomBytes(16).toString('hex')
  await first.addImage({ id, senderId: `app:${appId}`, mime: 'image/png', size: image.length, image, createdAt: at })
  const got = await second.getImage(id)
  expect(got).toMatchObject({ senderId: `app:${appId}`, mime: 'image/png', size: image.length })
  expect(Buffer.from(got.image).equals(image)).toBe(true)
  expect(await second.imageOwner(id)).toBe(`app:${appId}`)
  expect(await second.imageOwner('0'.repeat(32))).toBeNull()
  expect(await second.getImage('0'.repeat(32))).toBeNull()
  expect(await second.countImagesSince(`app:${appId}`, new Date(at.getTime() - 1000))).toBe(1)
  expect(await second.countImagesSince(`app:${appId}`, new Date(at.getTime() + 1000))).toBe(0)
  // with a limit, counting and keeping are one step: of six uploads at once over two pools, only as many as fit are kept
  const since = new Date(at.getTime() - 1000), small = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const kept = await Promise.all([0, 1, 2, 3, 4, 5].map(i => (i % 2 ? first : second).addImage({ id: randomBytes(16).toString('hex'), senderId: `app:${appId}`, mime: 'image/png', size: small.length, image: small, createdAt: at }, { since, limit: 3 })))
  expect(kept.filter(Boolean)).toHaveLength(2)
  expect(await second.countImagesSince(`app:${appId}`, since)).toBe(3)
  // what was found wrong with an answer is put on the delivery's row afterwards
  const [row] = await second.listCallbacks(appId, 1)
  await first.noteCallback(row.id, '应用回的卡片没用上：缺 text')
  expect((await second.listCallbacks(appId, 1))[0]).toMatchObject({ id: row.id, status: row.status, error: '应用回的卡片没用上：缺 text' })

  const messages = createMessageStore(pools[0]), again = createMessageStore(pools[1]), messageId = randomUUID()
  const card = { elements: [{ type: 'markdown', text: '待审批' }] }, next = { header: { title: '已同意', color: 'green' }, elements: [{ type: 'markdown', text: '王小明 已同意' }] }
  await messages.add({ id: messageId, fromId: `app:${appId}`, fromName: '审批助手', toId: 'u2', toName: '李四', body: '待审批', attachments: [], marks: { app: { id: appId, name: '审批助手' }, card } })
  const updated = await again.setCard(messageId, next, '已同意\n王小明 已同意')
  expect(updated).toMatchObject({ body: '已同意\n王小明 已同意', marks: { app: { id: appId }, card: next } })
  expect(await messages.get(messageId)).toMatchObject({ body: '已同意\n王小明 已同意', marks: { card: next } })
  expect(await again.setCard(randomUUID(), next, 'x')).toBeNull()
}), 120000)
