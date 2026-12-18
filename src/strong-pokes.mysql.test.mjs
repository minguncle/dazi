// @vitest-environment node
// 强力拍一拍落在 MySQL 上：验证建表迁移、跨实例 15 秒技能冷却、投屏/延后/快捷回复结清、24 小时离线降级与 stamp。
import { it, expect } from 'vitest'
import mysql from 'mysql2/promise'
import dotenv from 'dotenv'
import { randomBytes } from 'node:crypto'
import { createStrongPokeStore, createStrongPokes, migrateStrongPokes, STRONG_POKE_EXPIRE_MS } from '../server/strong-pokes.mjs'
import { createMessageStore, createMessages, migrateMessages } from '../server/messages.mjs'

const databaseTest = it.skipIf(process.env.RUN_KB_PROJECT_DB_TEST !== 'true')

async function withDatabase(check) {
  if (process.env.KB_PROJECT_TEST_ENV) dotenv.config({ path: process.env.KB_PROJECT_TEST_ENV, quiet: true })
  const opts = { host: process.env.MYSQL_HOST || '127.0.0.1', port: Number(process.env.MYSQL_PORT || 3306), user: process.env.MYSQL_USER || 'root', password: process.env.MYSQL_PASSWORD || '' }
  const db = 'dazi_strong_pokes_test_' + randomBytes(8).toString('hex')
  const admin = await mysql.createConnection(opts)
  const pools = []
  try {
    await admin.query('CREATE DATABASE ' + db + ' CHARACTER SET utf8mb4')
    for (let i = 0; i < 2; i++) pools.push(mysql.createPool({ ...opts, database: db, connectionLimit: 4 }))
    await Promise.all(pools.flatMap(pool => [migrateStrongPokes(pool), migrateMessages(pool)]))
    await check(pools)
  } finally {
    await Promise.all(pools.map(p => p.end()))
    try { await admin.query('DROP DATABASE IF EXISTS ' + db) } finally { await admin.end() }
  }
}

const people = [{ id: 'chen', name: '陈小安' }, { id: 'wang', name: '王小明' }]
const as = id => ({ kind: 'user', ...people.find(p => p.id === id) })
const identity = { getUser: async id => people.find(p => p.id === id) ?? null, listUsers: async ({ q }) => people.filter(p => p.id === q || p.name === q) }

function instance(pool, clock) {
  let strongPokes = null
  const messages = createMessages({
    store: createMessageStore(pool),
    identity,
    share: async () => ({}),
    onStrongPokeAutoResolve: info => strongPokes ? strongPokes.cancelForMessage(info) : 0,
  })
  strongPokes = createStrongPokes({
    store: createStrongPokeStore(pool),
    messages,
    now: () => new Date(clock.at),
  })
  return { messages, strongPokes }
}

databaseTest('strong-pokes persists across two MySQL instances with cooldown, status updates, reply settle and 24h expiry', () =>
  withDatabase(async pools => {
    const clock = { at: Date.now() }
    const [a, b] = pools.map(pool => instance(pool, clock))

    const msg = await a.messages.send({ principal: as('chen') }, { to: '王小明', body: '请核对发布脚本' }, { via: 'human' })
    const stampBefore = await b.strongPokes.stamp(as('wang'))

    const created = await a.strongPokes.trigger(as('chen'), { sourceType: 'dm', messageId: msg.id, note: '急件' }, { via: 'human' })
    expect(created.pokes).toHaveLength(1)
    const pokeId = created.pokes[0].id

    // 另一实例 15 秒内同样拦下冷却
    await expect(b.strongPokes.trigger(as('chen'), { sourceType: 'dm', messageId: msg.id }, { via: 'human' }))
      .rejects.toMatchObject({ statusCode: 429, code: 'STRONG_POKE_COOLDOWN' })

    expect(await b.strongPokes.stamp(as('wang'))).not.toBe(stampBefore)
    expect((await b.strongPokes.list(as('wang'))).incoming.map(p => p.id)).toEqual([pokeId])

    await b.strongPokes.reportStatus(as('wang'), pokeId, { status: 'protected' })
    expect((await a.strongPokes.list(as('chen'))).outgoing[0].state).toBe('protected')

    await b.strongPokes.respond(as('wang'), pokeId, { action: 'reply', text: '马上看' }, { via: 'human' })
    expect((await a.strongPokes.list(as('chen'))).outgoing[0]).toMatchObject({ state: 'replied', replyText: '马上看' })
    expect((await b.strongPokes.list(as('wang'))).incoming).toHaveLength(0)

    // 24 小时离线自动降级
    clock.at += 20_000
    const msg2 = await a.messages.send({ principal: as('chen') }, { to: '王小明', body: '第二条测试' }, { via: 'human' })
    await a.strongPokes.trigger(as('chen'), { sourceType: 'dm', messageId: msg2.id }, { via: 'human' })
    clock.at += STRONG_POKE_EXPIRE_MS + 1000
    expect((await b.strongPokes.list(as('wang'))).incoming).toHaveLength(0)
  }),
)
