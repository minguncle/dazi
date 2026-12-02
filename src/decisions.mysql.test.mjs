// @vitest-environment node
// 决策模式落在 MySQL 上：两张表、两个连接池各当一个实例。看发起、投票、改票、都投完只报一次、两边同时结束只推一次、
// 截止、催一下的半小时，以及列表和变化戳。只连这次建的临时库，跑完删掉。
import { testDatabase } from './test/mysql-database.mjs'
import { it, expect } from 'vitest'
import mysql from 'mysql2/promise'
import dotenv from 'dotenv'
import { createDecisionStore, createDecisions, migrateDecisions } from '../server/decisions.mjs'
import { createMessageStore, createMessages, migrateMessages } from '../server/messages.mjs'
import { SYSTEM } from '../server/system-identity.mjs'
import { errorMessage } from '../server/i18n/index.mjs'

const databaseTest = it.skipIf(process.env.RUN_KB_PROJECT_DB_TEST !== 'true')

async function withDatabase(check) {
  if (process.env.KB_PROJECT_TEST_ENV) dotenv.config({ path: process.env.KB_PROJECT_TEST_ENV, quiet: true })
  const opts = { host: process.env.MYSQL_HOST || '127.0.0.1', port: Number(process.env.MYSQL_PORT || 3306), user: process.env.MYSQL_USER || 'root', password: process.env.MYSQL_PASSWORD || '' }
  const db = testDatabase('decisions_test'), admin = await mysql.createConnection(opts)
  const pools = []
  try {
    await admin.query('CREATE DATABASE ' + db + ' CHARACTER SET utf8mb4')
    for (let i = 0; i < 2; i++) pools.push(mysql.createPool({ ...opts, database: db, connectionLimit: 4 }))
    await Promise.all(pools.flatMap(pool => [migrateDecisions(pool), migrateMessages(pool)]))
    await check(pools)
  } finally {
    await Promise.all(pools.map(p => p.end()))
    try { await admin.query('DROP DATABASE IF EXISTS ' + db) } finally { await admin.end() }
  }
}

// They read Chinese (their own choice): what the decisions say, and their refusals, are asserted in Chinese.
const people = [{ id: 'wang', name: '王小明' }, { id: 'li', name: '李四' }, { id: 'zhao', name: '赵六' }, { id: 'qian', name: '钱七' }].map(p => ({ ...p, locale: 'zh-CN' }))
const zh = error => ({ statusCode: error?.statusCode, code: error?.code, message: errorMessage(error, 'zh-CN') })
const as = id => ({ kind: 'user', ...people.find(p => p.id === id) })
const identity = { getUser: async id => people.find(p => p.id === id) ?? null, listUsers: async ({ q }) => people.filter(p => p.id === q || p.name === q) }
// One instance of 搭子 on one pool, with a clock the test moves.
function instance(pool, clock) {
  const messageStore = createMessageStore(pool)
  const messages = createMessages({ store: messageStore, identity, share: async () => ({}) })
  return { messages, decisions: createDecisions({ store: createDecisionStore(pool), messages, messageStore, identity, enabled: true, now: () => new Date(clock.at), log: () => {} }) }
}
const outing = extra => ({ question: '周五团建去哪？', options: [{ label: '爬山', note: '周六上午' }, '密室逃脱', '聚餐'], ...extra })

databaseTest('a decision sent to people, voted and changed across two instances; the last vote tells the one who asked once', () =>
  withDatabase(async pools => {
    const clock = { at: Date.now() }
    const [x, y] = pools.map(pool => instance(pool, clock))
    const before = Date.now(), dueAt = new Date(clock.at + 86400_000 + 123).toISOString()
    const { decision } = await x.decisions.start(as('wang'), outing({ to: ['李四', '赵六', '钱七'], requestId: 'outing-1', dueAt }), 'human')
    const [[row]] = await pools[0].query('SELECT created_at, updated_at, due_at, state FROM kb_decisions WHERE id=?', [decision.id])
    // The time it was made is a real one, and the deadline is kept to the millisecond.
    expect(+new Date(row.created_at)).toBeGreaterThanOrEqual(before - 1000)
    expect(+new Date(row.created_at)).toBeLessThanOrEqual(Date.now() + 1000)
    expect(+new Date(row.due_at)).toBe(Date.parse(dueAt))
    expect(decision.dueAt).toBe(dueAt)
    expect(row.state).toBe('open')
    expect(decision).toMatchObject({ total: 3, voted: 0, target: 'people' })
    // Asked again with the same request id, on the other instance: the same decision, no second set of jobs.
    expect((await y.decisions.start(as('wang'), outing({ to: ['李四', '赵六', '钱七'], requestId: 'outing-1' }), 'human')).decision.id).toBe(decision.id)
    const [[jobs]] = await pools[0].query("SELECT COUNT(*) n FROM kb_messages WHERE JSON_EXTRACT(marks_json,'$.decision.id')=?", [decision.id])
    expect(Number(jobs.n)).toBe(3)
    expect((await y.decisions.list(as('li'))).waiting.map(d => d.id)).toEqual([decision.id])
    await x.decisions.vote(as('li'), decision.id, { choices: [1], reason: '想活动一下' }, 'human')
    await y.decisions.vote(as('li'), decision.id.slice(0, 8), { choices: '2' }, 'agent')
    const changed = await x.decisions.get(as('li'), decision.id)
    expect(changed.mine).toMatchObject({ choices: [2], by: 'agent' })
    const job = (await x.messages.inbox(as('li'), { open: false })).find(m => m.decision)
    expect(job).toMatchObject({ outcome: 'done', outcomeNote: '选了 2「密室逃脱」' })
    // The last two votes arrive together on the two instances: 搭子 tells the one who asked exactly once.
    clock.at += 1000
    await Promise.all([x.decisions.vote(as('zhao'), decision.id, { choices: [1] }, 'human'), y.decisions.vote(as('qian'), decision.id, { choices: [1] }, 'human')])
    clock.at += 1000
    await x.decisions.vote(as('qian'), decision.id, { choices: [3] }, 'human')
    const [[told]] = await pools[0].query('SELECT COUNT(*) n FROM kb_messages WHERE from_id=? AND to_id=?', [SYSTEM.id, 'wang'])
    expect(Number(told.n)).toBe(1)
    const owner = await y.decisions.get(as('wang'), decision.id)
    expect(owner.options.map(o => o.votes)).toEqual([1, 1, 1])
    expect(owner.ballots.map(b => [b.name, b.state])).toEqual([['李四', 'voted'], ['赵六', 'voted'], ['钱七', 'voted']])
  }), 120000)

databaseTest('ended from both instances at once: one of them pushes the result, the other is told it has ended', () =>
  withDatabase(async pools => {
    const clock = { at: Date.now() }
    const [x, y] = pools.map(pool => instance(pool, clock))
    const { decision } = await x.decisions.start(as('wang'), outing({ to: ['李四', '赵六'] }), 'human')
    await x.decisions.vote(as('li'), decision.id, { choices: [1] }, 'human')
    const results = await Promise.allSettled([x.decisions.close(as('wang'), decision.id, {}, 'human'), y.decisions.close(as('wang'), decision.id, {}, 'human')])
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
    expect(zh(results.find(r => r.status === 'rejected').reason)).toMatchObject({ statusCode: 409, code: 'DECISION_CLOSED', message: '决策已经结束了' })
    const [[pushed]] = await pools[0].query("SELECT COUNT(*) n FROM kb_messages WHERE JSON_EXTRACT(marks_json,'$.decision.result')=true")
    expect(Number(pushed.n)).toBe(2)
    // 赵六 never voted: the job ends with the decision.
    const job = (await x.messages.inbox(as('zhao'), { open: false })).find(m => m.decision && !m.decision.result)
    expect(job.outcome).toBe('cancelled')
    await expect(y.decisions.vote(as('zhao'), decision.id, { choices: [2] }, 'human')).rejects.toMatchObject({ statusCode: 409 })
    // A conclusion afterwards, asked twice at once: written once, sent once.
    const later = await Promise.allSettled([x.decisions.close(as('wang'), decision.id, { conclusion: '爬山' }, 'human'), y.decisions.close(as('wang'), decision.id, { conclusion: '密室' }, 'human')])
    expect(later.filter(r => r.status === 'fulfilled')).toHaveLength(1)
    const [[after]] = await pools[0].query("SELECT COUNT(*) n FROM kb_messages WHERE JSON_EXTRACT(marks_json,'$.decision.result')=true")
    expect(Number(after.n)).toBe(4)
  }), 120000)

databaseTest('past its time it ends once, told once; a reminder waits half an hour; the lists and the stamp follow', () =>
  withDatabase(async pools => {
    const clock = { at: Date.now() }
    const [x, y] = pools.map(pool => instance(pool, clock))
    const { decision } = await x.decisions.start(as('wang'), outing({ to: ['李四', '赵六'], dueAt: new Date(clock.at + 3600_000).toISOString() }), 'human')
    const stamp = await y.decisions.stamp(as('li'))
    expect((await x.decisions.nudge(as('wang'), decision.id)).nudged.map(p => p.id)).toEqual(['li', 'zhao'])
    expect(await y.decisions.stamp(as('li'))).not.toBe(stamp)
    clock.at += 10 * 60_000
    expect(zh(await y.decisions.nudge(as('wang'), decision.id).catch(error => error))).toMatchObject({ statusCode: 429, code: 'DECISION_NUDGE_LIMIT', message: '刚催过，20 分钟后再催' })
    // A reminder that did not go out gives back its own half hour, and not one claimed after it.
    const store = createDecisionStore(pools[1])
    const [[claimed]] = await pools[0].query('SELECT nudged_at FROM kb_decisions WHERE id=?', [decision.id])
    expect(await store.releaseNudge(decision.id, new Date(+claimed.nudged_at + 1), null)).toBe(false)
    expect(await store.releaseNudge(decision.id, claimed.nudged_at, null)).toBe(true)
    expect((await y.decisions.nudge(as('wang'), decision.id)).nudged.map(p => p.id)).toEqual(['li', 'zhao'])
    await x.decisions.vote(as('li'), decision.id, { choices: [2] }, 'human')
    clock.at += 3600_000
    // Past its time: no longer waiting for anyone, closed by whichever sweep or read gets there first, and told once.
    expect((await x.decisions.list(as('zhao'))).waiting).toEqual([])
    await Promise.all([x.decisions.tick(), y.decisions.tick(), x.decisions.get(as('zhao'), decision.id)])
    const [[row]] = await pools[0].query('SELECT state, closed_by FROM kb_decisions WHERE id=?', [decision.id])
    expect(row).toEqual({ state: 'closed', closed_by: 'deadline' })
    const [[told]] = await pools[0].query("SELECT COUNT(*) n FROM kb_messages WHERE from_id=? AND JSON_EXTRACT(marks_json,'$.decision.event')='due'", [SYSTEM.id])
    expect(Number(told.n)).toBe(1)
    const [[results]] = await pools[0].query("SELECT COUNT(*) n FROM kb_messages WHERE JSON_EXTRACT(marks_json,'$.decision.result')=true")
    expect(Number(results.n)).toBe(0)
    expect((await y.decisions.list(as('wang'), { box: 'mine' })).mine[0]).toMatchObject({ id: decision.id, state: 'closed', closedBy: 'deadline', voted: 1, taskId: expect.any(String) })
    expect((await x.decisions.get(as('wang'), decision.id)).pending).toEqual([{ id: 'zhao', name: '赵六' }])
  }), 120000)

databaseTest('the one who asked votes in their own decision, one made before they could too: their line comes with the vote, once, never after it ended', () => withDatabase(async ([a, b]) => {
  const clock = { at: Date.parse('2026-11-27T12:00:00.000Z') }
  const x = instance(a, clock), y = instance(b, clock)
  // As production keeps one from before: lines only for those asked, one of them voted already.
  const store = createDecisionStore(a), at = () => new Date(clock.at)
  const made = (id, voters) => store.create({ id, fromId: 'wang', fromName: '王小明', fromAgent: null, question: '搭子客户端新 Logo 选哪个？', detail: '',
    options: [{ label: 'C 灵动岛', note: '' }, { label: 'E 折角签', note: '' }], multi: false, target: 'people', taskId: null,
    groupId: null, groupName: null, groupMessageId: null, dueAt: null, requestId: null, createdAt: at() }, voters.map(([userId, userName]) => ({ userId, userName, messageId: null })))
  const id = 'b8f54826-0000-4000-8000-0000000000a1', ended = 'b8f54826-0000-4000-8000-0000000000a2'
  await made(id, [['li', '李四'], ['zhao', '赵六']])
  await x.decisions.vote(as('li'), id, { choices: [2], reason: '折角好认' }, 'human')
  expect(await y.decisions.get(as('wang'), id)).toMatchObject({ canVote: true, total: 2, voted: 1, mine: null })
  expect(await y.decisions.vote(as('wang'), id, { choices: [1] }, 'human')).toMatchObject({ total: 3, voted: 2, mine: { choices: [1] } })
  // Changed from the other instance: the same line, no second one.
  expect(await x.decisions.vote(as('wang'), id, { choices: [2], reason: '改主意了' }, 'agent')).toMatchObject({ total: 3, voted: 2, mine: { choices: [2], reason: '改主意了', by: 'agent' } })
  const [lines] = await a.query("SELECT user_id, JSON_EXTRACT(choices_json, '$[0]') pick, reason FROM kb_decision_votes WHERE decision_id=? ORDER BY user_id", [id])
  expect(lines.map(r => [r.user_id, r.pick === null ? null : Number(r.pick), r.reason ?? ''])).toEqual([['li', 2, '折角好认'], ['wang', 2, '改主意了'], ['zhao', null, '']])
  // Nobody else gets a line that way, with or without asking for one; nor does the one who asked once it has ended.
  const vote = { choices: [1], reason: '', at: at(), by: 'human', agent: null }
  expect(await store.vote(id, 'qian', vote, { userName: '钱七' })).toBe(false)
  expect(await store.vote(id, 'qian', vote)).toBe(false)
  await made(ended, [['li', '李四']])
  expect(await store.close(ended, { by: 'owner', conclusion: '', at: at() })).toBe(true)
  expect(await store.vote(ended, 'wang', vote, { userName: '王小明' })).toBe(false)
  // Still the three lines of the first (李四, 赵六, and the one who asked) and the one of the ended one.
  const [[left]] = await a.query('SELECT COUNT(*) n FROM kb_decision_votes WHERE decision_id IN (?)', [[id, ended]])
  expect(Number(left.n)).toBe(4)
}), 120000)

databaseTest('options with pictures go into the decision and come back from the other instance as they were', () => withDatabase(async ([a, b]) => {
  const at = new Date('2026-11-28T12:00:00.000Z')
  const row = { id: '00000000-0000-4000-8000-0000000000c1', fromId: 'wang', fromName: '王小明', fromAgent: null, question: '搭子客户端新 Logo 选哪个？', detail: '',
    options: [{ label: 'C 灵动岛', note: '双面胶囊', image: { fileId: 'a'.repeat(32), fileName: 'C 灵动岛.png', fileSize: 204800 } }, { label: '都不要', note: '' }],
    multi: false, target: 'group', taskId: null, groupId: null, groupName: null, groupMessageId: null, dueAt: null, requestId: null, createdAt: at }
  expect((await createDecisionStore(a).create(row, [{ userId: 'li', userName: '李四', messageId: null }])).created).toBe(true)
  expect((await createDecisionStore(b).get(row.id)).options).toEqual(row.options)
}), 120000)
