// @vitest-environment node
import { testDatabase } from './test/mysql-database.mjs'
import { it, expect } from 'vitest'
import mysql from 'mysql2/promise'
import dotenv from 'dotenv'
import { randomUUID } from 'node:crypto'
import { createMessages, createMessageStore, migrateMessages } from '../server/messages.mjs'
import { SYSTEM } from '../server/system-identity.mjs'
import { errorMessage } from '../server/i18n/index.mjs'

const databaseTest = it.skipIf(process.env.RUN_KB_PROJECT_DB_TEST !== 'true')

async function withDatabase(check) {
  if (process.env.KB_PROJECT_TEST_ENV) dotenv.config({ path: process.env.KB_PROJECT_TEST_ENV, quiet: true })
  const opts = { host: process.env.MYSQL_HOST || '127.0.0.1', port: Number(process.env.MYSQL_PORT || 3306), user: process.env.MYSQL_USER || 'root', password: process.env.MYSQL_PASSWORD || '' }
  const db = testDatabase('messages_test'), admin = await mysql.createConnection(opts)
  const pools = []
  try {
    await admin.query('CREATE DATABASE ' + db + ' CHARACTER SET utf8mb4')
    for (let i = 0; i < 2; i++) pools.push(mysql.createPool({ ...opts, database: db, connectionLimit: 4 }))
    await check(pools)
  } finally {
    await Promise.all(pools.map(p => p.end()))
    try { await admin.query('DROP DATABASE IF EXISTS ' + db) } finally { await admin.end() }
  }
}

const users = [{ id: 'li', name: '李四' }, { id: 'zhao', name: '赵六' }]
// People who read Chinese: what the service says to them (a pat, a refusal) is checked in Chinese (docs/i18n.md).
const as = id => ({ kind: 'user', ...users.find(u => u.id === id), role: 'member', locale: 'zh-CN' })
const service = pool => createMessages({ store: createMessageStore(pool), identity: { listUsers: async ({ q }) => users.filter(u => u.id === q || u.name === q) }, share: async () => ({}) })

databaseTest('stores handoff prompts and machine-send lookup counters across pools', () =>
  withDatabase(async pools => {
    await Promise.all(pools.map(migrateMessages))
    const first = createMessageStore(pools[0]), second = createMessageStore(pools[1]), id = randomUUID()
    await first.add({ id, fromId: 'app:zya_test', fromName: '测试应用', toId: 'zhao', toName: '赵六', body: '请处理', attachments: [], requestId: 'app-request-1', marks: { app: { id: 'zya_test', name: '测试应用' } } })
    expect(await second.byRequest('app:zya_test', 'app-request-1')).toMatchObject({ id, fromId: 'app:zya_test' })
    expect(await second.countFromToSince('app:zya_test', 'zhao', '2026-11-28')).toBe(1)
    const messages = service(pools[1]), zhao = as('zhao')
    await messages.handoff(zhao, id, 'codex', { prompt: '按钮上写的提示' })
    expect(await first.handoffPrompt('zhao', id)).toBe('按钮上写的提示')
    await messages.handoff(zhao, id, 'codex', { prompt: '改后的提示' })
    expect(await first.handoffPrompt('zhao', id)).toBe('改后的提示')
    await messages.handoff(zhao, id, 'codex')
    expect(await first.handoffPrompt('zhao', id)).toBe('')
  }), 120000)

databaseTest('announces system information messages once and leaves them out of waiting and holds', () =>
  withDatabase(async pools => {
    await Promise.all(pools.map(migrateMessages))
    const store = createMessageStore(pools[0]), zhao = as('zhao')
    await store.add({ id: randomUUID(), fromId: SYSTEM.id, fromName: SYSTEM.name, toId: zhao.id, toName: zhao.name,
      body: '群解散通知', attachments: [], requestId: 'group-dissolved:old:zhao', marks: {} })
    await store.add({ id: randomUUID(), fromId: SYSTEM.id, fromName: SYSTEM.name, toId: zhao.id, toName: zhao.name,
      body: '系统知会', attachments: [], requestId: 'notice', marks: { info: true } })
    const messages = service(pools[1])
    const announced = await messages.inbox(zhao, { announce: true })
    expect(announced).toHaveLength(2)
    expect(announced.every(message => message.info && message.read)).toBe(true)
    expect(await messages.inbox(zhao, { announce: true })).toEqual([])
    expect((await messages.waiting(zhao)).total).toBe(0)
    expect(await messages.hold(zhao, announced, { agent: 'codex', session: 'mysql-info' })).toEqual(announced)
  }), 120000)

databaseTest('a message the recipient put away stays out of what is brought up, across pools, and is not read', () =>
  withDatabase(async pools => {
    await Promise.all(pools.map(migrateMessages))
    const store = createMessageStore(pools[0]), zhao = as('zhao'), li = as('li')
    const id = randomUUID()
    await store.add({ id, fromId: li.id, fromName: li.name, toId: zhao.id, toName: zhao.name, body: '周报看一下', attachments: [], requestId: 'dismiss-1', marks: {} })
    expect(await service(pools[1]).dismiss(zhao, id)).toMatchObject({ id, dismissed: true, read: false })
    const messages = service(pools[0])
    expect(await messages.inbox(zhao, { announce: true })).toEqual([])
    expect((await messages.waiting(zhao)).total).toBe(0)
    expect(await messages.inbox(zhao, { unread: true })).toEqual([])
    expect(await messages.inbox(zhao)).toEqual([expect.objectContaining({ id, dismissed: true })])
    expect((await messages.sent(li))[0]).not.toHaveProperty('dismissed')
  }), 120000)

databaseTest('adds the light-touch columns to an older table and keeps faces, pats and who read it across pools', () =>
  withDatabase(async pools => {
    // A table as it was before any of this, with one message already in it, read back then.
    await pools[0].query(`CREATE TABLE kb_messages (
      id CHAR(36) NOT NULL PRIMARY KEY, from_id VARCHAR(128) NOT NULL, from_name VARCHAR(128) NOT NULL,
      to_id VARCHAR(128) NOT NULL, to_name VARCHAR(128) NOT NULL, body TEXT NOT NULL, attachments_json MEDIUMTEXT NULL,
      created_at DATETIME(3) NOT NULL, announced_at DATETIME(3) NULL, read_at DATETIME(3) NULL) CHARACTER SET utf8mb4`)
    const old = randomUUID(), then = new Date(Date.now() - 86400_000)
    await pools[0].query('INSERT INTO kb_messages (id,from_id,from_name,to_id,to_name,body,created_at,read_at) VALUES (?,?,?,?,?,?,?,?)', [old, 'li', '李四', 'zhao', '赵六', '旧消息', then, then])
    await Promise.all(pools.map(migrateMessages))
    const [[currentDb]] = await pools[0].query('SELECT DATABASE() AS name')
    const [[column]] = await pools[0].query("SELECT COLUMN_NAME AS name, IS_NULLABLE AS nullable FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=? AND TABLE_NAME='kb_messages' AND COLUMN_NAME='request_id'", [currentDb.name])
    expect(column).toMatchObject({ name: 'request_id', nullable: 'YES' })
    const [indexRows] = await pools[0].query("SELECT INDEX_NAME AS name, COLUMN_NAME AS columnName, SEQ_IN_INDEX AS position FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=? AND TABLE_NAME='kb_messages' AND INDEX_NAME='idx_kb_messages_from_request' ORDER BY SEQ_IN_INDEX", [currentDb.name])
    expect(indexRows.map(row => row.columnName)).toEqual(['from_id', 'request_id'])
    const [[oldRow]] = await pools[0].query('SELECT body, request_id FROM kb_messages WHERE id=?', [old])
    expect(oldRow).toEqual({ body: '旧消息', request_id: null })
    const [x, y] = pools.map(service), li = as('li'), zhao = as('zhao')
    // Read before anyone kept track of by whom: it counts as the person, and can carry a face like any other.
    expect((await x.sent(li))[0]).toMatchObject({ id: old, read: true, reactions: [], receipt: { acked: 1, people: [{ id: 'zhao', by: 'human' }] } })
    expect((await y.react(zhao, old, { emoji: '👍' }, 'human')).reactions).toMatchObject([{ emoji: '👍', count: 1, mine: true }])

    const firstIdempotent = await createMessageStore(pools[0]).add({ id: randomUUID(), fromId: 'li', fromName: '李四', toId: 'zhao', toName: '赵六', body: '只写一条', attachments: [], requestId: 'legacy-migration-request' })
    const secondIdempotent = await createMessageStore(pools[1]).add({ id: randomUUID(), fromId: 'li', fromName: '李四', toId: 'zhao', toName: '赵六', body: '重复写入', attachments: [], requestId: 'legacy-migration-request' })
    expect(secondIdempotent.id).toBe(firstIdempotent.id)
    const [[idempotentCount]] = await pools[0].query('SELECT COUNT(*) AS count FROM kb_messages WHERE from_id=? AND request_id=?', ['li', 'legacy-migration-request'])
    expect(Number(idempotentCount.count)).toBe(1)

    const sent = await x.send({ principal: li }, { to: '赵六', body: '修好了' })
    const stamp = await y.stamp(li)
    expect((await y.open(zhao, sent.id)).receipt).toMatchObject({ mine: 'agent', canAck: true })
    expect(await x.stamp(li)).not.toBe(stamp)
    // Both people put a face on it at the same moment, through different pools: both stay.
    await Promise.all([x.react(zhao, sent.id, { emoji: '🎉' }, 'human'), y.react(li, sent.id, { emoji: '🙏' }, 'human'),
      x.react(zhao, sent.id, { emoji: '✅', fromAgent: 'codex' }, 'agent')])
    const now = (await x.sent(li)).find(m => m.id === sent.id)
    expect(now.reactions.map(r => r.emoji).sort()).toEqual(['✅', '🎉', '🙏'].sort())
    expect(now.reactions.find(r => r.emoji === '✅').people).toEqual([{ id: 'zhao', name: '赵六', by: 'agent', agent: 'codex' }])
    expect(now.receipt).toMatchObject({ acked: 1, people: [{ by: 'human' }] })
    expect((await y.react(zhao, sent.id, { emoji: '🎉', on: false }, 'human')).reactions.map(r => r.emoji).sort()).toEqual(['✅', '🙏'].sort())

    // The agent's few touches a day hold when asked for at once from two pools: one was spent above, four are left.
    const more = []
    for (let i = 0; i < 8; i++) more.push((await x.send({ principal: li }, { to: '赵六', body: '消息' + i })).id)
    const tries = await Promise.allSettled(more.map((id, i) => [x, y][i % 2].react(zhao, id, { emoji: '👍' }, 'agent')))
    expect(tries.filter(t => t.status === 'fulfilled')).toHaveLength(4)
    expect(tries.find(t => t.status === 'rejected').reason).toMatchObject({ statusCode: 429, code: 'MESSAGE_LIGHT_LIMIT' })
    await expect(y.pat(zhao, { to: 'li' }, 'agent')).rejects.toMatchObject({ code: 'MESSAGE_LIGHT_LIMIT' })

    // A pat is born read and announced: nobody's unread message, nothing for an agent to bring up.
    const before = await x.stamp(li)
    const pat = await y.pat(zhao, { to: '李四' }, 'human')
    expect(pat).toMatchObject({ body: '拍了拍 李四', pat: { id: 'li', name: '李四' }, read: true })
    expect(await x.stamp(li)).not.toBe(before)
    expect(await x.inbox(li, { unread: true })).toEqual([])
    expect(await x.inbox(li, { announce: true })).toEqual([])
    expect((await x.inbox(li))[0]).toMatchObject({ id: pat.id, pat: { id: 'li' } })
    await expect(x.pat(zhao, { to: 'li' }, 'human')).rejects.toMatchObject({ statusCode: 429 })
    const [[row]] = await pools[0].query('SELECT read_by, seen_at, marks_json FROM kb_messages WHERE id=?', [sent.id])
    expect([row.read_by, Boolean(row.seen_at), JSON.parse(row.marks_json).reactions.length]).toEqual(['agent', true, 2])
  }), 120000)

databaseTest('closes one-to-one tasks atomically against a concurrent report', () =>
  withDatabase(async pools => {
    await Promise.all(pools.map(migrateMessages))
    const [x, y] = pools.map(service), li = as('li'), zhao = as('zhao')
    const task = await x.send({ principal: li }, { to: '赵六', body: '并发任务', kind: 'task' })
    const results = await Promise.allSettled([x.close(li, task.id), y.report(zhao, task.id, { outcome: 'done', note: '完成' })])
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
    expect(results.filter(result => result.status === 'rejected').map(result => result.reason)).toHaveLength(1)
    const final = await x.search(li, {})
    expect(['cancelled', 'done']).toContain(final.find(message => message.id === task.id).state)
    // A second close/report pair cannot produce a second ending.
    if (final.find(message => message.id === task.id).state === 'cancelled') await expect(y.report(zhao, task.id, { outcome: 'done' })).rejects.toMatchObject({ statusCode: 409 })
    else await expect(x.close(li, task.id)).rejects.toMatchObject({ statusCode: 409 })
  }), 120000)

databaseTest('keeps 知道了 for an ending with the message, across pools, until the ending changes', () =>
  withDatabase(async pools => {
    await Promise.all(pools.map(migrateMessages))
    const [x, y] = pools.map(service), li = as('li'), zhao = as('zhao')
    const job = await x.send({ principal: li }, { to: '赵六', body: '周五前交', kind: 'task' })
    await y.report(zhao, job.id, { outcome: 'done', note: '交了' })
    const stamp = await y.stamp(li)
    expect(await x.seen(li, job.id)).toMatchObject({ outcomeSeen: true, outcomeTold: true })
    expect(await y.stamp(li)).not.toBe(stamp)
    expect((await y.sent(li)).find(m => m.id === job.id)).toMatchObject({ outcomeSeen: true })
    expect(await y.updates(li)).toEqual([])
    await x.report(zhao, job.id, { outcome: 'declined', note: '换人' })
    expect((await y.sent(li)).find(m => m.id === job.id)).toMatchObject({ outcome: 'declined', outcomeSeen: false, outcomeTold: false })
    const [[row]] = await pools[0].query('SELECT outcome_seen_at, outcome_told_at FROM kb_messages WHERE id=?', [job.id])
    expect([row.outcome_seen_at, row.outcome_told_at]).toEqual([null, null])
    await x.seen(li, job.id)
    await y.report(zhao, job.id, { outcome: 'reopen' })
    const [[opened]] = await pools[0].query('SELECT outcome, outcome_note, outcome_at, outcome_attachments_json, outcome_seen_at, outcome_told_at FROM kb_messages WHERE id=?', [job.id])
    expect(Object.values(opened)).toEqual([null, null, null, null, null, null])
    expect(await x.task(li, job.task)).toMatchObject({ done: 0, declined: 0, working: 1 })
  }), 120000)

databaseTest('私聊处理中跨连接保留来源和文字，撤掉后清空三列', () =>
  withDatabase(async pools => {
    await migrateMessages(pools[0])
    const [x, y] = pools.map(service), li = as('li'), zhao = as('zhao')
    const dm = await x.send({ principal: li }, { to: zhao.id, body: '请核对' })
    const agent = await y.working(zhao, dm.id, '核对中')
    expect(agent).toMatchObject({ workingBy: 'agent', workingNote: '核对中' })
    expect(await x.working(zhao, dm.id, '')).toMatchObject({ workingAt: agent.workingAt, workingNote: '核对中' })
    expect(await x.open(li, dm.id)).not.toHaveProperty('seenAt')
    await y.open(zhao, dm.id, 'human')
    expect(await x.open(li, dm.id)).toMatchObject({ workingBy: 'agent', seenAt: expect.any(Date) })
    await x.working(zhao, dm.id, '复核中', 'human')
    expect(await y.open(li, dm.id)).toMatchObject({ workingBy: 'human', workingNote: '复核中' })
    await y.working(zhao, dm.id, undefined, 'agent', {}, '', { clear: true })
    expect(await x.open(li, dm.id)).toMatchObject({ state: 'read' })
    const [[row]] = await pools[0].query('SELECT working_at, working_note, working_by, outcome FROM kb_messages WHERE id=?', [dm.id])
    expect(row).toEqual({ working_at: null, working_note: null, working_by: null, outcome: null })
  }), 120000)

databaseTest('普通私聊跨连接重开恢复待处理，保留已读，再结项清除重开时间', () =>
  withDatabase(async pools => {
    await migrateMessages(pools[0])
    const x = service(pools[0]), y = service(pools[1]), li = as('li'), zhao = as('zhao')
    const dm = await x.send({ principal: li }, { to: zhao.id, body: '请确认' })
    const read = () => createMessageStore(pools[0]).get(dm.id)
    const pending = async () => (await x.inbox(zhao, { open: true })).map(m => m.id)
    await y.report(zhao, dm.id, { outcome: 'done' }, { fromAgent: 'codex' })
    const { readAt, outcomeAgent } = await read()
    expect(outcomeAgent).toBe('codex')
    expect((await x.sent(li)).find(m => m.id === dm.id).outcomeAgent).toBe('codex')
    expect(readAt).toBeTruthy()
    expect(await pending()).not.toContain(dm.id)
    await y.report(zhao, dm.id, { outcome: 'reopen' })
    expect(await read()).toMatchObject({ readAt, reopenedAt: expect.any(Date), outcomeAgent: null })
    expect(await pending()).toContain(dm.id)
    await y.report(zhao, dm.id, { outcome: 'done' }, { via: 'agent' })
    expect((await read()).outcomeAgent).toBe('agent')
    await y.report(zhao, dm.id, { outcome: 'done' }, { via: 'human' })
    expect(await read()).toMatchObject({ reopenedAt: null, outcomeAgent: null })
    expect(await pending()).not.toContain(dm.id)
  }), 120000)

databaseTest('a job is found for the person it went to by the start of its number, however much has arrived since', () =>
  withDatabase(async pools => {
    await Promise.all(pools.map(migrateMessages))
    const [x, y] = pools.map(service), li = as('li'), zhao = as('zhao')
    const job = await x.send({ principal: li }, { to: '赵六', body: '周五前交', kind: 'task' })
    // More has come in after it than any list looks back over.
    const store = createMessageStore(pools[0])
    for (let i = 0; i < 210; i++) await store.add({ id: randomUUID(), fromId: 'li', fromName: '李四', toId: 'zhao', toName: '赵六', body: `后来的第 ${i} 条`, attachments: [] })
    expect(await y.open(zhao, job.task.slice(0, 8))).toMatchObject({ id: job.id, taskId: job.task, read: true })
    expect(await y.report(zhao, job.task.toUpperCase(), { outcome: 'done', note: '交了' })).toMatchObject({ id: job.id, outcome: 'done' })
    // Its sender is not found by it; and what would be a wildcard in a query is only text that is no number.
    await expect(x.open(li, job.task)).rejects.toMatchObject({ statusCode: 404 })
    await expect(y.open(zhao, '%%%%%%%%')).rejects.toMatchObject({ statusCode: 404 })
    await expect(y.open(zhao, '________')).rejects.toMatchObject({ statusCode: 404 })
    // Jobs are told apart by their numbers, not by how many rows carry them: six later rows of one job do not hide an
    // earlier job whose number starts the same, and the one job's number opens its latest row.
    const base = Date.now(), put = (id, taskId, ms) => pools[0].query('INSERT INTO kb_messages (id,from_id,from_name,to_id,to_name,body,created_at,task_id) VALUES (?,?,?,?,?,?,?,?)', [id, 'li', '李四', 'zhao', '赵六', '活', new Date(base + ms), taskId])
    const early = randomUUID(), late = Array.from({ length: 6 }, () => randomUUID())
    await put(early, 'cafe0000-0000-4000-8000-00000000000b', 1000)
    for (const [i, id] of late.entries()) await put(id, 'cafe0000-0000-4000-8000-00000000000a', 2000 + i * 1000)
    const ambiguous = await y.open(zhao, 'cafe0000').then(() => null, error => error)
    expect([ambiguous?.code, errorMessage(ambiguous, 'zh-CN')]).toEqual(['MESSAGE_TASK_AMBIGUOUS', '有多个任务的编号以它开头，请写完整编号'])
    expect(await y.open(zhao, 'cafe0000-0000-4000-8000-00000000000b')).toMatchObject({ id: early })
    expect(await y.open(zhao, 'cafe0000-0000-4000-8000-00000000000a')).toMatchObject({ id: late[5] })
  }), 120000)

// 值守开着时私信在一个显式事务里写（server/messages.mjs add）。两个请求编号相同的写同时进来，都先读一次（没有），
// 再插：后插的撞了唯一键，要拿回先插的那条，而不是报错。连接是 REPEATABLE READ，第一次读定下的快照看不见对方。
databaseTest('同一私信请求编号在值守的事务里并发写：两个请求都拿回同一条消息', () =>
  withDatabase(async pools => {
    await Promise.all(pools.map(migrateMessages))
    const [[{ isolation }]] = await pools[0].query('SELECT @@transaction_isolation AS isolation')
    expect(isolation).toBe('REPEATABLE-READ')
    let arrived = 0, release
    const gate = new Promise(resolve => { release = resolve })
    // Both connections stop right after their first look for the request id, until both have looked.
    const meeting = pool => ({
      query: (...args) => pool.query(...args),
      getConnection: async () => {
        const c = await pool.getConnection()
        let looked = false
        return new Proxy(c, { get(target, key) {
          if (key === 'query') return async (...args) => {
            const result = await target.query(...args)
            if (!looked && /FROM kb_messages WHERE from_id=\? AND request_id=\?/.test(String(args[0]))) {
              looked = true
              if (++arrived === 2) release()
              await gate
            }
            return result
          }
          const value = target[key]
          return typeof value === 'function' ? value.bind(target) : value
        } })
      },
    })
    const stores = pools.map(pool => createMessageStore(meeting(pool), async () => {}))
    const row = () => ({ id: randomUUID(), fromId: 'li', fromName: '李四', toId: 'zhao', toName: '赵六', body: '只发一次', attachments: [], requestId: 'same-request' })
    const [first, second] = await Promise.all(stores.map(store => store.add(row())))
    expect(arrived).toBe(2)
    expect(second.id).toBe(first.id)
    expect((await pools[0].query("SELECT COUNT(*) AS n FROM kb_messages WHERE request_id='same-request'"))[0][0].n).toBe(1)
  }), 120000)
databaseTest('MySQL 全局检索：双引号附件名命中、超千条 between 游标分页与超两千 peerIds 分批会话查询', () =>
  withDatabase(async pools => {
    await Promise.all(pools.map(migrateMessages))
    const store = createMessageStore(pools[0])
    const zhao = as('zhao'), li = as('li')
    // 1. 仅附件名与回报附件名含双引号，正文不含关键词
    const attMsgId = randomUUID()
    await store.add({
      id: attMsgId, fromId: li.id, fromName: li.name, toId: zhao.id, toName: zhao.name,
      body: '见附件', attachments: [{ fileName: '方案"终稿".pdf', title: '普通标题' }],
      requestId: 'att-quote-1', marks: {},
    })
    const outAttMsgId = randomUUID()
    await store.add({
      id: outAttMsgId, fromId: zhao.id, fromName: zhao.name, toId: li.id, toName: li.name,
      body: '请回报', attachments: [], taskId: randomUUID(), requestId: 'out-att-quote-1', marks: {},
    })
    await store.outcome(li.id, outAttMsgId, 'done', '已回报', [{ fileName: '验收"终稿".pdf', title: '回报文件' }])

    const hits1 = await store.searchDirect(zhao.id, { q: '方案"终稿"', limit: 10 })
    expect(hits1.map(r => r.id)).toEqual([attMsgId])
    const hits2 = await store.searchDirect(zhao.id, { q: '验收"终稿"', limit: 10 })
    expect(hits2.map(r => r.id)).toEqual([outAttMsgId])

    // 2. between 超过 1000 条仍能读到第 1005 条
    const startAt = new Date(Date.now() - 2_000_000)
    const values = []
    for (let i = 0; i < 1005; i++) {
      values.push([
        `bulk-${String(i).padStart(4, '0')}`,
        i % 2 === 0 ? li.id : zhao.id,
        i % 2 === 0 ? li.name : zhao.name,
        i % 2 === 0 ? zhao.id : li.id,
        i % 2 === 0 ? zhao.name : li.name,
        `批量消息_${i}`,
        '[]',
        '[]',
        '{}',
        new Date(startAt.getTime() + i * 1000),
      ])
    }
    await pools[0].query(
      'INSERT INTO kb_messages (id,from_id,from_name,to_id,to_name,body,attachments_json,outcome_attachments_json,marks_json,created_at) VALUES ?',
      [values]
    )
    const allBetween = await store.between(li.id, zhao.id, startAt)
    expect(allBetween.length).toBeGreaterThanOrEqual(1005)
    expect(allBetween.some(r => r.id === 'bulk-1004')).toBe(true)

    // 3. searchPeers 传入 2100 个 peerIds 时，排在第 2050 位的唯一会话不漏查
    const peer2050 = 'u-mysql-peer-2050'
    await store.add({
      id: randomUUID(), fromId: peer2050, fromName: '第2050位同事', toId: zhao.id, toName: zhao.name,
      body: '唯一匹配会话', attachments: [], requestId: 'peer-2050', marks: {},
    })
    const ids = Array.from({ length: 2100 }, (_, i) => `u-mysql-peer-${i + 1}`)
    const foundPeers = await store.searchPeers(zhao.id, { peerIds: ids, limit: 10 })
    expect(foundPeers.map(p => p.peerId)).toEqual([peer2050])

    // 4. 旧任务最新回报在 45 条同词较新普通私聊下仍排第一；真实拍一拍被过滤
    const oldTaskId = randomUUID()
    const baseMs = Date.now() - 10_000_000
    await pools[0].query(
      `INSERT INTO kb_messages (id,from_id,from_name,to_id,to_name,body,attachments_json,outcome_attachments_json,marks_json,task_id,outcome,outcome_note,created_at,outcome_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [oldTaskId, zhao.id, zhao.name, li.id, li.name, '远古任务', '[]', '[]', '{}', randomUUID(), 'done', '最新MYSQL_OUTCOME_HIT', new Date(baseMs), new Date(Date.now() + 5000)]
    )
    const middleRows = []
    for (let i = 0; i < 45; i++) {
      middleRows.push([
        `mid-hit-${String(i).padStart(2, '0')}`, li.id, li.name, zhao.id, zhao.name,
        `中间私聊_${i}_MYSQL_OUTCOME_HIT`, '[]', '[]', '{}', new Date(baseMs + (i + 1) * 10_000),
      ])
    }
    await pools[0].query(
      'INSERT INTO kb_messages (id,from_id,from_name,to_id,to_name,body,attachments_json,outcome_attachments_json,marks_json,created_at) VALUES ?',
      [middleRows]
    )
    await store.add({
      id: randomUUID(), fromId: zhao.id, fromName: zhao.name, toId: li.id, toName: li.name,
      body: '拍了拍 李四 MYSQL_PAT_TEST', attachments: [], marks: { pat: { id: li.id, name: li.name } }, quiet: true,
    })
    const outcomeHits = await store.searchDirect(zhao.id, { q: 'MYSQL_OUTCOME_HIT', limit: 20 })
    expect(outcomeHits[0]?.id).toBe(oldTaskId)
    const patHits = await store.searchDirect(zhao.id, { q: 'MYSQL_PAT_TEST', limit: 10 })
    expect(patHits).toEqual([])
  }), 120000)
