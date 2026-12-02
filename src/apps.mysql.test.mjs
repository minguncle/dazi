// @vitest-environment node
import { testDatabase } from './test/mysql-database.mjs'
import { expect, it } from 'vitest'
import mysql from 'mysql2/promise'
import dotenv from 'dotenv'
import { createAppStore, createApps, migrateApps } from '../server/apps.mjs'

const databaseTest = it.skipIf(process.env.RUN_KB_PROJECT_DB_TEST !== 'true')
async function withDatabase(check) {
  if (process.env.KB_PROJECT_TEST_ENV) dotenv.config({ path: process.env.KB_PROJECT_TEST_ENV, quiet: true })
  const options = { host: process.env.MYSQL_HOST || '127.0.0.1', port: Number(process.env.MYSQL_PORT || 3306), user: process.env.MYSQL_USER || 'root', password: process.env.MYSQL_PASSWORD || '' }
  const db = testDatabase('apps_test'), admin = await mysql.createConnection(options), pools = []
  try {
    await admin.query(`CREATE DATABASE ${db} CHARACTER SET utf8mb4`)
    for (let i = 0; i < 2; i++) pools.push(mysql.createPool({ ...options, database: db, connectionLimit: 4 }))
    await Promise.all(pools.map(migrateApps)); await check(pools)
  } finally {
    await Promise.all(pools.map(pool => pool.end()))
    try { await admin.query(`DROP DATABASE IF EXISTS ${db}`) } finally { await admin.end() }
  }
}

const users = [{ id: 'u1', name: '李四', isAdmin: false }, { id: 'u2', name: '管理员', isAdmin: true }]
const setup = pool => {
  let clock = new Date('2026-11-28T00:00:00Z')
  const apps = createApps({ store: createAppStore(pool), now: () => clock, identity: { listUsers: async ({ q }) => users.filter(user => user.name === q) }, getKey: async () => Buffer.alloc(32, 5), getSigningSecret: async () => 'mysql-test-secret', groupAccess: async () => ({ id: 'g1', name: '测试群', kind: 'topic' }), publicBase: () => '/api/ov-platform' })
  return { apps, advance: ms => { clock = new Date(clock.getTime() + ms) } }
}

databaseTest('MySQL 存储契约覆盖应用、机器人、进群、发送幂等分页和免打扰', async () => withDatabase(async pools => {
  const first = setup(pools[0]), second = setup(pools[1]), created = await first.apps.create(users[0], { name: 'MySQL 应用', description: '' })
  const sameName = await Promise.allSettled([
    first.apps.create(users[0], { name: '并发 MySQL 应用', description: '' }),
    second.apps.create(users[0], { name: '并发 MySQL 应用', description: '' }),
  ])
  expect(sameName.filter(result => result.status === 'fulfilled')).toHaveLength(1)
  expect(sameName.filter(result => result.status === 'rejected')[0].reason).toMatchObject({ statusCode: 409, code: 'APP_NAME_CONFLICT' })
  const disabled = sameName.find(result => result.status === 'fulfilled').value
  await first.apps.disable(users[0], disabled.app.id, {})
  await expect(second.apps.create(users[0], { name: '并发 MySQL 应用', description: '' })).resolves.toHaveProperty('app')
  // The first app, the one that won the race (now disabled) and the one that took its name again.
  expect((await second.apps.list(users[0])).apps.map(app => `${app.name}:${app.status}`).sort())
    .toEqual(['MySQL 应用:active', '并发 MySQL 应用:active', '并发 MySQL 应用:disabled'].sort())
  await first.apps.update(users[0], created.app.id, { description: '已更新' })
  expect((await second.apps.get(users[0], created.app.id)).app.description).toBe('已更新')
  const rotated = await first.apps.rotate(users[0], created.app.id)
  expect(await second.apps.issueToken({ appId: created.app.id, appSecret: created.appSecret })).toHaveProperty('token')
  expect(await second.apps.issueToken({ appId: created.app.id, appSecret: rotated.appSecret })).toHaveProperty('token')
  await first.apps.addToGroup(users[0], 'g1', created.app.id)
  expect(await second.apps.inGroup(created.app.id, 'g1')).toBe(true)
  const bot = await second.apps.createBot(users[1], 'g1', { name: 'MySQL 机器人' })
  await first.apps.removeBot(users[0], bot.bot.id)
  await expect(second.apps.botAddress(users[1], bot.bot.id)).rejects.toMatchObject({ statusCode: 404 })
  const senderId = `app:${created.app.id}`
  await first.apps.recordSend({ senderId, requestId: 'same', kind: 'message', targets: ['u2'], summary: '首条', messageCount: 1, status: 'sent' })
  await second.apps.recordSend({ senderId, requestId: 'same', kind: 'message', targets: ['u2'], summary: '重复', messageCount: 1, status: 'sent' })
  await first.apps.recordSend({ senderId, requestId: 'next', kind: 'task', targets: ['u2'], summary: '第二条', messageCount: 1, status: 'sent' })
  expect((await second.apps.sends(users[0], created.app.id, { limit: 1 })).sends).toHaveLength(1)
  expect(await second.apps.mute(users[0], senderId, true)).toMatchObject({ muted: true })
  expect(await first.apps.isMuted('u1', senderId)).toBe(true)
  await Promise.all([first.apps.disable(users[0], created.app.id), second.apps.disable(users[1], created.app.id, { reason: 'admin hold' })])
  const held = await first.apps.disable(users[0], created.app.id)
  expect(held.app).toMatchObject({ status: 'disabled', disabledByAdmin: true, disabledReason: 'admin hold' })
  await expect(first.apps.enable(users[0], created.app.id)).rejects.toMatchObject({ code: 'APP_FORBIDDEN' })
  await expect(second.apps.issueToken({ appId: created.app.id, appSecret: rotated.appSecret })).rejects.toMatchObject({ code: 'APP_DISABLED' })
  // Two pools, every table migrated and a long run of statements: the same allowance as the other MySQL contracts.
}), 120000)
