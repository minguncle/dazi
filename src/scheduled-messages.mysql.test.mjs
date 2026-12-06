// @vitest-environment node
import { it, expect } from 'vitest'
import mysql from 'mysql2/promise'
import dotenv from 'dotenv'
import { testDatabase } from './test/mysql-database.mjs'
import { randomUUID } from 'node:crypto'
import { createScheduledStore, migrateScheduledMessages } from '../server/scheduled-messages.mjs'

const databaseTest = it.skipIf(process.env.RUN_KB_PROJECT_DB_TEST !== 'true')
async function withDatabase(check) {
  if (process.env.KB_PROJECT_TEST_ENV) dotenv.config({ path: process.env.KB_PROJECT_TEST_ENV, quiet: true })
  const opts = { host: process.env.MYSQL_HOST || '127.0.0.1', port: Number(process.env.MYSQL_PORT || 3306), user: process.env.MYSQL_USER || 'root', password: process.env.MYSQL_PASSWORD || '' }
  const db = testDatabase('scheduled_test'), admin = await mysql.createConnection(opts)
  const pools = []
  try {
    await admin.query('CREATE DATABASE ' + db + ' CHARACTER SET utf8mb4')
    for (let i = 0; i < 2; i++) pools.push(mysql.createPool({ ...opts, database: db, connectionLimit: 4 }))
    await check(pools)
  } finally {
    await Promise.all(pools.map(pool => pool.end()))
    try { await admin.query('DROP DATABASE IF EXISTS ' + db) } finally { await admin.end() }
  }
}
const at = new Date('2026-12-02T12:30:00.123Z')
const input = (overrides = {}) => ({ id: randomUUID(), from_id: 'li', from_name: '李四', to_text: '自己', body: '记得开会', send_at: at, ...overrides })

it('migration only creates the scheduled table and never alters existing tables', async () => {
  const queries = []
  await migrateScheduledMessages({ query: async sql => { queries.push(sql) } })
  expect(queries).toHaveLength(1)
  expect(queries[0]).toMatch(/^CREATE TABLE IF NOT EXISTS kb_scheduled_messages/)
  expect(queries[0]).toContain('CHARACTER SET utf8mb4')
  expect(queries[0]).not.toMatch(/ALTER|DROP/)
})

databaseTest('migration is idempotent and keeps unrelated tables and scheduled rows', () => withDatabase(async pools => {
  await pools[0].query('CREATE TABLE kb_messages (id INT PRIMARY KEY, body TEXT)')
  await pools[0].query("INSERT INTO kb_messages VALUES (1,'旧消息')")
  await Promise.all(pools.map(migrateScheduledMessages))
  const store = createScheduledStore(pools[0]), saved = await store.add(input())
  await migrateScheduledMessages(pools[1])
  expect(await createScheduledStore(pools[1]).get(saved.id)).toMatchObject({ id: saved.id, send_at: at, status: 'pending' })
  expect((await pools[0].query('SELECT * FROM kb_messages'))[0]).toEqual([{ id: 1, body: '旧消息' }])
  const [indexes] = await pools[0].query('SHOW INDEX FROM kb_scheduled_messages')
  expect(indexes.filter(r => r.Key_name === 'idx_kb_scheduled_due').map(r => r.Column_name)).toEqual(['status', 'send_at'])
  expect(indexes.filter(r => r.Key_name === 'idx_kb_scheduled_from').map(r => r.Column_name)).toEqual(['from_id', 'status'])
}), 120000)

databaseTest('two pools claim once, completion requires the claim, and non-pending rows cannot be edited or cancelled', () => withDatabase(async pools => {
  await Promise.all(pools.map(migrateScheduledMessages))
  const [first, second] = pools.map(createScheduledStore)
  const saved = await first.add(input()), future = await first.add(input({ send_at: new Date(+at + 60000) }))
  const claimed = await Promise.all([first.claimDue(at, 'worker-a', 10), second.claimDue(at, 'worker-b', 10)])
  expect(claimed.flat()).toHaveLength(1)
  const row = claimed.flat()[0]
  expect(row).toMatchObject({ id: saved.id, status: 'sending', claimed_at: at })
  expect(await second.update('li', saved.id, { body: '不得修改' })).toBe(false)
  expect(await second.cancel('li', saved.id)).toBe(false)
  expect(await second.finish(saved.id, 'wrong', { status: 'sent', message_id: randomUUID(), sent_at: at })).toBe(false)
  expect((await first.stale(new Date(+at + 1))).map(r => r.id)).toEqual([saved.id])
  expect(await first.stale(at)).toEqual([])
  const messageId = randomUUID()
  expect(await second.finish(saved.id, row.claim, { status: 'sent', message_id: messageId, sent_at: at })).toBe(true)
  expect(await first.finish(saved.id, row.claim, { status: 'failed', error: '迟到结果' })).toBe(false)
  expect(await first.update('li', saved.id, { body: '仍不得修改' })).toBe(false)
  expect(await first.cancel('li', saved.id)).toBe(false)
  expect(await first.get(saved.id)).toMatchObject({ status: 'sent', message_id: messageId, sent_at: at })
  const later = new Date(Date.now() + 60_000)
  expect((await first.noticesDue(later)).map(r => r.id)).toEqual([saved.id])
  await second.settleNotice(saved.id, false)
  expect((await first.noticesDue(later)).map(r => r.id)).toEqual([saved.id])
  await second.settleNotice(saved.id, true)
  expect(await first.noticesDue(later)).toEqual([])
  expect(await second.update('other', future.id, { body: '越权' })).toBe(false)
  expect(await second.cancel('other', future.id)).toBe(false)
  expect(await second.update('li', future.id, { body: '已修改' })).toBe(true)
  expect(await second.cancel('li', future.id)).toBe(true)
  expect(await first.update('li', future.id, { body: '已取消不能修改' })).toBe(false)
  expect(await first.cancel('li', future.id)).toBe(false)
  const failed = await first.add(input({ body: '失败消息' }))
  await first.claimDue(at, 'failed-claim')
  expect(await second.finish(failed.id, 'failed-claim', { status: 'failed', error: '发送失败' })).toBe(true)
  expect(await first.update('li', failed.id, { body: '失败不能修改' })).toBe(false)
  expect(await first.cancel('li', failed.id)).toBe(false)
}), 120000)

databaseTest('concurrent creation deduplicates exactly and enforces the sender pending quota across pools', () => withDatabase(async pools => {
  await Promise.all(pools.map(migrateScheduledMessages))
  const stores = pools.map(createScheduledStore)
  const duplicate = await Promise.all(stores.map(store => store.add(input())))
  expect(duplicate[0].id).toBe(duplicate[1].id)
  // A case or trailing-space difference in the original message is not the same draft.
  await stores[0].add(input({ body: 'Test' }))
  await stores[1].add(input({ body: 'test' }))
  await stores[0].add(input({ body: 'test ' }))
  for (let i = 0; i < 45; i++) await stores[i % 2].add(input({ body: '消息' + i }))
  const final = await Promise.allSettled(stores.map((store, i) => store.add(input({ body: '最后' + i }))))
  expect(final.filter(r => r.status === 'fulfilled')).toHaveLength(1)
  expect(final.find(r => r.status === 'rejected').reason).toMatchObject({ statusCode: 429, i18nKey: 'scheduled.quota' })
  expect(await stores[0].list('li')).toHaveLength(50)
  expect((await stores[1].add(input())).id).toBe(duplicate[0].id)
  expect(await stores[1].list('other')).toEqual([])
  expect(await stores[0].byPrefix('other', duplicate[0].id.slice(0, 8))).toBeNull()
  expect((await stores[1].byPrefix('li', duplicate[0].id.slice(0, 8))).id).toBe(duplicate[0].id)
}), 120000)
