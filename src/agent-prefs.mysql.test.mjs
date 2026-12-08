// @vitest-environment node
import { expect, it } from 'vitest'
import { createMessageOrigins, createReplyRoutes, migrateMessageOrigins } from '../server/message-origins.mjs'
import { createGroups, createGroupStore, migrateGroups } from '../server/groups.mjs'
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

    await migrateMessageOrigins(one)
    await migrateGroups(one)
    const origins = createMessageOrigins(one), remoteOrigins = createMessageOrigins(two)
    const store = createMessageStore(one, null, { origins })
    const makeGroups = (pool, originStore) => createGroups({ store: createGroupStore(pool, () => mysql.createConnection({ ...options, database: db })), identity, origins: originStore })
    const groupWriter = makeGroups(one, origins), groupReader = makeGroups(two, remoteOrigins)
    const first = createMessages({ store, identity, delivery: a.read })
    const second = createMessages({ store: createMessageStore(two, null, { origins: remoteOrigins }), identity, delivery: b.read })
    const original = await first.send({ principal: me }, { to: peer.id, body: '任务', kind: 'task', fromAgent: 'claude', fromSession: 's1', fromCwd: '/docs' })
    const reply = await second.send({ principal: peer }, { to: me.id, body: '回复', replyToId: original.id })
    const named = await first.send({ principal: peer }, { to: me.id, body: '指定', agent: 'workbuddy' })
    const { group } = await groupWriter.create(me, { name: '协作', memberIds: [peer.id] })
    const task = (await groupWriter.send(me, group.id, { kind: 'task', body: '任务', assignees: [peer.id], requestId: 'task', fromAgent: 'codex', fromSession: 's2' }, 'agent')).message
    const groupReply = (await groupReader.send(peer, group.id, { body: '回复', requestId: 'reply', replyToId: task.id }, 'human')).message
    expect((await second.inbox(me, { announce: true, agent: 'workbuddy' })).map(row => row.id)).toEqual([named.id])
    active = { agent: 'claude', excludePeople: [], excludeGroups: [] }
    expect(await first.inbox(me, { announce: true, agent: 'codex' })).toEqual([])
    expect((await store.get(reply.id)).announcedAt).toBeNull()
    active = null
    const [batchA, batchB] = await Promise.all([first, second].map(service => service.inbox(me, { announce: true, agent: 'codex' })))
    expect([...batchA, ...batchB].map(row => row.id)).toEqual([reply.id])
    const routes = createReplyRoutes({ origins: remoteOrigins, messages: second, groups: groupReader })
    expect(await routes(me, { ids: [reply.id, groupReply.id] })).toEqual(expect.arrayContaining([
      expect.objectContaining({ messageId: reply.id, origin: { agent: 'claude', session: 's1', cwd: '/docs' } }),
      expect.objectContaining({ messageId: groupReply.id, origin: { agent: 'codex', session: 's2', cwd: '' } }),
    ]))
    expect(await routes(peer, { ids: [reply.id, groupReply.id] })).toEqual([])
  } finally {
    await Promise.all(pools.map(pool => pool.end()))
    try { await admin.query(`DROP DATABASE IF EXISTS ${db}`) } finally { await admin.end() }
  }
}, 120000)
