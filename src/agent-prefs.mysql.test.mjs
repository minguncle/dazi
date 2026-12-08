// @vitest-environment node
import { expect, it } from 'vitest'
import mysql from 'mysql2/promise'
import { randomUUID } from 'node:crypto'
import { createAgentPrefs, createAgentPrefsStore, migrateAgentPrefs } from '../server/agent-prefs.mjs'
import { createMessageStore, createMessages, migrateMessages } from '../server/messages.mjs'

it.skipIf(process.env.RUN_KB_PROJECT_DB_TEST !== 'true')('persists independent choices and claims each message once across MySQL pools', async () => {
  const options = { host: process.env.MYSQL_HOST || '127.0.0.1', port: Number(process.env.MYSQL_PORT || 3306),
    user: process.env.MYSQL_USER || 'root', password: process.env.MYSQL_PASSWORD || '' }
  const db = 'dazi_agent_prefs_' + randomUUID().replaceAll('-', '')
  const admin = await mysql.createConnection(options)
  const pools = []
  try {
    await admin.query(`CREATE DATABASE ${db} CHARACTER SET utf8mb4`)
    pools.push(...[1, 2].map(() => mysql.createPool({ ...options, database: db })))
    const [one, two] = pools
    await migrateMessages(one)
    await migrateAgentPrefs(one)
    await migrateAgentPrefs(two)
    const me = { kind: 'user', id: 'u-owner', name: '甲' }
    const peer = { kind: 'user', id: 'u-peer', name: '乙' }
    const identity = { listUsers: async () => [me, peer], getUser: async id => [me, peer].find(p => p.id === id) }
    let active = null
    const duty = { deliveryStatus: async () => active }
    const [a, b] = pools.map(pool => createAgentPrefs({ store: createAgentPrefsStore(pool), duty }))
    await Promise.all([a.put(me, { primaryAgent: 'codex' }), b.put(me, { dutyAgent: 'claude' })])
    expect(await b.get(me)).toMatchObject({ primaryAgent: 'codex', dutyAgent: 'claude', effectiveDutyAgent: 'claude' })

    const store = createMessageStore(one)
    const first = createMessages({ store, identity, delivery: a.read })
    const second = createMessages({ store: createMessageStore(two), identity, delivery: b.read })
    const reply = await first.send({ principal: peer }, { to: me.id, body: 'Daily message' })
    const named = await first.send({ principal: peer }, { to: me.id, body: '指定', agent: 'workbuddy' })
    expect((await second.inbox(me, { announce: true, agent: 'workbuddy' })).map(row => row.id)).toEqual([named.id])
    active = { agent: 'claude', excludePeople: [], excludeGroups: [] }
    expect(await first.inbox(me, { announce: true, agent: 'codex' })).toEqual([])
    expect((await store.get(reply.id)).announcedAt).toBeNull()
    active = null
    const [batchA, batchB] = await Promise.all([first, second].map(service => service.inbox(me, { announce: true, agent: 'codex' })))
    expect([...batchA, ...batchB].map(row => row.id)).toEqual([reply.id])
  } finally {
    await Promise.all(pools.map(pool => pool.end()))
    try { await admin.query(`DROP DATABASE IF EXISTS ${db}`) } finally { await admin.end() }
  }
}, 120000)
