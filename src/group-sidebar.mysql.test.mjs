// @vitest-environment node
import { randomUUID } from 'node:crypto'
import dotenv from 'dotenv'
import mysql from 'mysql2/promise'
import { it, expect } from 'vitest'
import { createGroups, createGroupStore, migrateGroups } from '../server/groups.mjs'

const databaseTest = it.skipIf(process.env.RUN_KB_PROJECT_DB_TEST !== 'true')
const [owner, member, outsider] = ['owner', 'member', 'outsider'].map(id => ({ id, name: id, kind: 'user' }))

databaseTest('跨连接读取群搜索、共享资料计数缓存及双向消息页', async () => {
  if (process.env.KB_PROJECT_TEST_ENV) dotenv.config({ path: process.env.KB_PROJECT_TEST_ENV, quiet: true })
  const opts = {
    host: process.env.MYSQL_HOST || '127.0.0.1', port: Number(process.env.MYSQL_PORT || 3306),
    user: process.env.MYSQL_USER || 'root', password: process.env.MYSQL_PASSWORD || '',
  }
  const database = 'dazi_sidebar_test_' + randomUUID().replaceAll('-', '')
  const admin = await mysql.createConnection(opts)
  const pools = []
  try {
    await admin.query(`CREATE DATABASE ${database} CHARACTER SET utf8mb4`)
    for (let i = 0; i < 2; i++) pools.push(mysql.createPool({ ...opts, database, connectionLimit: 2 }))
    const [writePool, readPool] = pools
    await migrateGroups(writePool)
    await migrateGroups(readPool)
    const [writer, reader] = pools.map(pool => createGroups({
      store: createGroupStore(pool),
      identity: { getUser: async id => [owner, member, outsider].find(p => p.id === id) },
      fileMeta: async fileId => ({ fileId, fileName: '方案%_v1.png', mime: 'image/png' }),
    }))
    const create = async name => (await writer.create(owner, { name, memberIds: [member.id] })).group.id
    const gid = await create('先开群')
    const other = await create('另一个群')
    const say = async (id, body, fields = {}) => (await writer.send(owner, id,
      { body, requestId: randomUUID(), ...fields }, 'human')).message
    await writer.remember(owner.id, 'abc')
    const hit = await say(gid, '方案%_V1 [方案](https://example.test/方案)', { mentions: [member.id], attachments: [{ fileId: 'abc' }] })
    const task = await say(gid, '方案任务', { kind: 'task', assignees: [member.id] })
    await writer.remember(member.id, 'report')
    await writer.mutate(member, gid, task.id, 'state', { state: 'working', requestId: randomUUID(),
      attachments: [{ fileId: 'report' }], note: '进度' }, 'human')
    expect((await reader.searchSidebar(owner, gid, { kind: 'file' })).items[0]).toMatchObject({
      messageId: task.id, from: member.name, fileId: 'report',
    })
    await writer.mutate(member, gid, task.id, 'state', { state: 'done', requestId: randomUUID() }, 'human')
    const plain = await say(gid, '方案xxV1')
    const gone = await say(gid, '方案已撤回 https://example.test/removed')
    await writer.mutate(owner, gid, gone.id, 'recall')
    const noise = await say(gid, '方案下线 https://example.test/noise')
    await writePool.execute("UPDATE kb_group_messages SET marks_json=JSON_SET(marks_json,'$.goalWhat','offline') WHERE id=?", [noise.id])
    await say(other, '另一个群的方案%_V1')

    const oldStamp = await reader.stamp(member)
    await writer.update(member, gid, 'prefs', { muted: true })
    const acquire = readPool.getConnection.bind(readPool)
    let resourceScans = 0
    let searchQueries
    readPool.getConnection = async () => {
      const connection = await acquire()
      const query = connection.query.bind(connection)
      let groupLocked = false
      connection.query = (sql, args) => {
        searchQueries?.push(sql)
        if (sql === 'SELECT * FROM kb_groups WHERE id=? FOR UPDATE') groupLocked = true
        if (sql.includes("LOCATE('http://'") && !sql.includes('ORDER BY m.seq')) {
          expect(groupLocked).toBe(false)
          resourceScans++
        }
        return query(sql, args)
      }
      return connection
    }
    const list = (await reader.list(member, { all: true })).groups
    expect(new Set(list.map(g => g.id))).toEqual(new Set([gid, other]))
    expect(list.find(g => g.id === gid)).toMatchObject({ muted: true, filesCount: 3 })
    expect(resourceScans).toBe(1)
    expect((await reader.detail(owner, gid, { peek: true })).group).toMatchObject({ muted: false, filesCount: 3 })
    expect((await reader.detail(member, gid, { peek: true })).group).toMatchObject({ muted: true, filesCount: 3 })
    expect(resourceScans).toBe(1)
    expect(await reader.stamp(member)).not.toBe(oldStamp)

    const search = q => reader.searchSidebar(member, gid, q)
    for (const q of ['%_v1', '%', '_']) {
      expect((await search({ kind: 'msg', q })).items.map(m => m.id)).toEqual([hit.id])
    }
    expect((await search({ kind: 'mine', q: '方案' })).items.map(m => m.id)).toEqual([hit.id])
    expect((await search({ kind: 'task' })).items).toEqual([expect.objectContaining({
      id: task.id, task: expect.objectContaining({ done: 1, open: 0 }),
    })])
    searchQueries = []
    const all = await search({ kind: 'all', q: '方案' })
    expect(searchQueries).toContain('START TRANSACTION READ ONLY')
    expect(searchQueries).toContain('SELECT * FROM kb_groups WHERE id=?')
    expect(searchQueries.some(sql => /FOR UPDATE/i.test(sql))).toBe(false)
    expect(searchQueries.filter(sql => sql.startsWith('SELECT COUNT(*) AS total FROM kb_group_messages m'))).toHaveLength(3)
    const resourceQueries = searchQueries.filter(sql => sql.includes("LOCATE('http://'") && sql.includes('ORDER BY m.seq'))
    expect(resourceQueries).toHaveLength(1)
    expect(resourceQueries[0]).not.toContain('LIMIT')
    searchQueries = []
    await search({ kind: 'file' })
    await reader.searchInGroup(member, gid, { q: '方案' })
    expect(searchQueries.filter(sql => sql === 'START TRANSACTION READ ONLY')).toHaveLength(2)
    expect(searchQueries.some(sql => /FOR UPDATE/i.test(sql))).toBe(false)
    searchQueries = undefined
    expect(all.msg.items.map(m => m.id)).toEqual([plain.id, task.id, hit.id])
    expect([all.msg.total, all.task.total, all.file.total, all.mine.total]).toEqual([3, 1, 3, 1])
    await expect(reader.searchSidebar(outsider, gid, { kind: 'mine' })).rejects.toMatchObject({ statusCode: 404 })

    await say(gid, '广播', { mentions: ['all'] })
    const directBroadcast = await say(gid, '广播并点名', { mentions: ['all', member.id] })
    expect((await search({ kind: 'mine', q: '广播' })).items.map(m => m.id)).toEqual([directBroadcast.id])
    const unread = (await reader.detail(member, gid, { peek: true })).group.unread
    const around = await reader.detail(member, gid, { around: task.seq, limit: 2 })
    expect(around.messages.map(m => m.seq)).toEqual([task.seq, task.seq + 1])
    expect(around).toMatchObject({ hasMore: true, hasNewer: true, group: { unread } })
    const after = await reader.detail(member, gid, { after: task.seq + 1, limit: 2 })
    expect(after.messages.map(m => m.id)).toEqual([plain.id, gone.id])
    expect(after).toMatchObject({ hasMore: true, hasNewer: true, group: { unread } })
    const scansBeforeRecall = resourceScans
    await writer.mutate(owner, gid, hit.id, 'recall')
    expect((await reader.detail(member, gid, { peek: true })).group.filesCount).toBe(1)
    expect((await reader.list(member, { all: true })).groups.find(g => g.id === gid).filesCount).toBe(1)
    expect(resourceScans).toBe(scansBeforeRecall + 1)

    const mentionAgents = [{ id: member.id, agent: 'codex' }]
    const seat = (await writer.send(owner, gid, { body: '检查 AI 席位', fromAgent: 'claude',
      mentionAgents, requestId: randomUUID() }, 'agent')).message
    await say(gid, '检查主窗口 AI 席位', { mentionAgents })
    await say(gid, '检查广播和 AI 席位', { mentions: ['all'], mentionAgents })
    expect((await search({ kind: 'mine', q: '检查' })).items).toEqual([])
    const person = await say(gid, '检查本人点名', { mentions: [member.id], mentionAgents })
    const direct = await search({ kind: 'all', q: '检查' })
    expect(direct.mine.items.map(m => m.id)).toEqual([person.id])
    expect(direct.mine.total).toBe(1)
    await writer.handoff(member, gid, seat.id, { agent: 'claude' })
    expect((await search({ kind: 'mine', q: '检查' })).items.map(m => m.id)).toEqual([person.id, seat.id])
  } finally {
    await Promise.all(pools.map(pool => pool.end()))
    try { await admin.query(`DROP DATABASE IF EXISTS ${database}`) } finally { await admin.end() }
  }
}, 120_000)
