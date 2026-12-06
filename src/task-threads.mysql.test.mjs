// @vitest-environment node
import { it, expect } from 'vitest'
import { testDatabase } from './test/mysql-database.mjs'
import mysql from 'mysql2/promise'
import dotenv from 'dotenv'
import { createHash, randomUUID } from 'node:crypto'
import { createGroups, createGroupStore, migrateGroups } from '../server/groups.mjs'
import { createMessages, createMessageStore, migrateMessages } from '../server/messages.mjs'
import { createTaskThreads, createTaskThreadStore, migrateTaskThreads } from '../server/task-threads.mjs'

const databaseTest = it.skipIf(process.env.RUN_KB_PROJECT_DB_TEST !== 'true')

async function withDatabase(check) {
  if (process.env.KB_PROJECT_TEST_ENV) dotenv.config({ path: process.env.KB_PROJECT_TEST_ENV, quiet: true })
  const opts = {
    host: process.env.MYSQL_HOST || '127.0.0.1', port: Number(process.env.MYSQL_PORT || 3306),
    user: process.env.MYSQL_USER || 'root', password: process.env.MYSQL_PASSWORD || '',
  }
  const database = testDatabase('task_threads_test')
  const admin = await mysql.createConnection(opts)
  const pools = []
  try {
    await admin.query('CREATE DATABASE ' + database + ' CHARACTER SET utf8mb4')
    for (let i = 0; i < 2; i++) pools.push(mysql.createPool({ ...opts, database, connectionLimit: 4 }))
    await check(pools, () => mysql.createConnection({ ...opts, database }))
  } finally {
    await Promise.all(pools.map(pool => pool.end()))
    try { await admin.query('DROP DATABASE IF EXISTS ' + database) } finally { await admin.end() }
  }
}

it('迁移只创建任务讨论表，明确使用 utf8mb4_bin', async () => {
  const queries = []
  await migrateTaskThreads({ query: async sql => { queries.push(String(sql)); return [[], []] } })
  expect(queries).toHaveLength(1)
  expect(queries[0]).toMatch(/^\s*CREATE TABLE IF NOT EXISTS\s+`?kb_task_threads`?\b/i)
  expect(queries[0]).toMatch(/(?:DEFAULT\s+)?(?:CHARACTER SET|CHARSET)\s*=?\s*utf8mb4\b/i)
  expect(queries[0]).toMatch(/COLLATE\s*=?\s*utf8mb4_bin\b/i)
  expect(queries[0]).not.toMatch(/\b(?:ALTER|DROP)\s+TABLE\b/i)
})

const at = new Date('2026-12-02T12:30:00.123Z')
const later = new Date(+at + 1234)
function taskRow(overrides = {}) {
  const id = randomUUID()
  return {
    id, source_type: 'dm', source_id: null, title: '核对材料', goal_criteria: '两份材料一致', status: 'open',
    summary: null, ai_streak_count: 0, created_by: 'wang', closed_by: null,
    members_json: [{ id: 'wang', name: '王五', state: 'member' }, { id: 'li', name: '李四', state: 'unread' }],
    created_at: at, updated_at: at, closed_at: null, request_key: createHash('sha256').update(id).digest('hex'),
    ...overrides,
  }
}

databaseTest('迁移重跑保留原表和讨论区，两个连接池能接续读写同一任务', () => withDatabase(async ([a, b], connectDedicated) => {
  const oldTables = ['kb_group_messages', 'kb_messages']
  const snapshots = new Map()
  for (const table of oldTables) {
    await a.query('CREATE TABLE ?? (id INT PRIMARY KEY, body TEXT)', [table])
    await a.query('INSERT INTO ?? VALUES (?, ?)', [table, 1, '原有任务'])
    const [ddl] = await a.query('SHOW CREATE TABLE ??', [table])
    snapshots.set(table, ddl)
  }
  await migrateTaskThreads(a)
  const first = createTaskThreadStore(a, connectDedicated), second = createTaskThreadStore(b), row = taskRow()
  await first.transaction(row.id, tx => tx.insert(row))

  await migrateTaskThreads(b)
  const [tables] = await b.query('SHOW TABLE STATUS')
  expect(tables.map(table => table.Name).sort()).toEqual([...oldTables, 'kb_task_threads'].sort())
  expect(tables.find(table => table.Name === 'kb_task_threads').Collation).toBe('utf8mb4_bin')
  for (const table of oldTables) {
    expect((await b.query('SHOW CREATE TABLE ??', [table]))[0]).toEqual(snapshots.get(table))
    expect((await b.query('SELECT * FROM ??', [table]))[0]).toEqual([{ id: 1, body: '原有任务' }])
  }

  expect(await second.list('li', false, row.id.slice(0, 8))).toMatchObject([row])
  expect(await second.list('outsider', true)).toEqual([])
  const changes = {
    status: 'done', summary: '两份材料已核对', closed_by: 'li', updated_at: later, closed_at: later,
    members_json: [row.members_json[0], { ...row.members_json[1], state: 'done' }],
  }
  await second.transaction(row.id, async tx => {
    expect(await tx.byRequest(row.created_by, row.request_key)).toMatchObject(row)
    const current = await tx.get(row.id)
    await tx.save({ ...current, ...changes })
  })
  expect(await first.list('li', false)).toEqual([])
  expect(await first.list('li', true)).toMatchObject([{ ...row, ...changes }])
}), 120000)

databaseTest('事务中途失败时，修改和新行都回滚', () => withDatabase(async ([a, b], connectDedicated) => {
  await migrateTaskThreads(a)
  const first = createTaskThreadStore(a, connectDedicated), second = createTaskThreadStore(b)
  const saved = taskRow(), pending = taskRow({ request_key: null })
  await first.transaction(saved.id, tx => tx.insert(saved))
  const failure = new Error('写入后失败')
  await expect(first.transaction(saved.id, async tx => {
    const row = await tx.get(saved.id)
    await tx.save({ ...row, status: 'waiting_human', ai_streak_count: 30, updated_at: later })
    await tx.insert(pending)
    throw failure
  })).rejects.toBe(failure)
  expect(await second.list('li', true)).toMatchObject([saved])
}), 120000)

databaseTest('群和私聊的结果卡、原指派和讨论区在同一事务结案，并发请求只落一份结果', () => withDatabase(async ([a, b], connectDedicated) => {
  await migrateGroups(a)
  await migrateMessages(a)
  await migrateTaskThreads(a)
  const [creator, assignee] = ['li', 'wang'].map(id => ({ id, name: id, kind: 'user' }))
  const identity = { getUser: async id => [creator, assignee].find(p => p.id === id) }
  const services = [a, b].map(pool => {
    const groups = createGroups({ store: createGroupStore(pool), identity, accessible: async () => [], projectMembers: async () => [] })
    const messages = createMessages({ store: createMessageStore(pool), identity, groups })
    const store = createTaskThreadStore(pool, connectDedicated)
    return { groups, messages, store, threads: createTaskThreads({ store, identity, groups, messages }) }
  })
  const [{ groups, messages, store, threads }] = services
  const { group } = await groups.create(creator, { name: '核对', memberIds: [assignee.id] })
  for (const source of ['group', 'dm']) {
    const input = { source, groupId: group.id, title: '核对' + source, to: [assignee.id], requestId: randomUUID() }
    const [opened, replay] = await Promise.all(services.map(s => s.threads.open(creator, input, 'human')))
    const { id } = opened.task
    expect(replay.task.id).toBe(id)
    expect((await threads.get(assignee, id.slice(0, 8))).task.id).toBe(id)
    const summary = '数字一致'
    const body = '【任务完成】' + input.title + '：' + summary
    const table = source === 'dm' ? 'kb_messages' : 'kb_group_messages'
    const cards = async () => (await b.query('SELECT body FROM ?? WHERE body=?', [table, body]))[0]
    const state = async () => source === 'dm' ? (await messages.task(creator, id)).people[0].state
      : (await groups.detail(creator, group.id, { peek: '1' }, 'human')).messages.find(m => m.id === id).task.people[0].state
    // Fail the last write, after the real result message and assignment updates.
    const failing = createTaskThreads({ groups, messages, identity, store: {
      ...store, transaction: (key, fn) => store.transaction(key, tx => fn({ ...tx, save: row => {
        if (row.status === 'done') throw new Error('模拟结案写入失败')
        return tx.save(row)
      } })),
    } })
    const close = s => s.close(assignee, id, { outcome: 'done', summary }, 'agent')
    await expect(close(failing)).rejects.toThrow('模拟结案写入失败')
    expect(await cards()).toEqual([])
    expect(await state()).toBe('unread')
    expect((await threads.get(creator, id)).task.status).toBe('open')
    const results = await Promise.allSettled(services.map(s => close(s.threads)))
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
    expect(results.find(r => r.status === 'rejected')?.reason.code).toBe('TASK_CLOSED')
    expect(await cards()).toEqual([{ body }])
    expect(await state()).toBe('done')
  }
}), 120000)
