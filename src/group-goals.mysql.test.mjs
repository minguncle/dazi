// @vitest-environment node
import { testDatabase } from './test/mysql-database.mjs'
import { describe, expect, it } from 'vitest'
import mysql from 'mysql2/promise'
import { randomBytes } from 'node:crypto'
import { checkHeartbeat, checkPair, heartbeatCases, pairCases } from './test/goal-heartbeat-cases.mjs'
import { createGroupGoals } from '../server/group-goals.mjs'
import { createGroupStore, createGroups as makeGroups, migrateGroups } from '../server/groups.mjs'
import { createMessageStore, migrateMessages } from '../server/messages.mjs'
import { SYSTEM } from '../server/system-identity.mjs'
import { isEvent, renderEvent } from '../server/system-events.mjs'
import { errorMessage } from '../server/i18n/index.mjs'

// The people here read Chinese (docs/i18n.md, Tests). What 搭子 tells one of them is kept as application.mjs keeps it:
// an event is put into the recipient's language. A refusal is read as a Chinese reader is given it.
const said = body => isEvent(body) ? renderEvent('zh-CN', body) : body
const zhSays = expected => error => typeof expected === 'string' ? errorMessage(error, 'zh-CN').includes(expected) : expected.test(errorMessage(error, 'zh-CN'))

const createGroups = options => makeGroups({ speechRoundLimit: 3, speechPerHourLimit: 20, aiStreakLimit: null, ...options })
const databaseTest = it.skipIf(process.env.RUN_KB_PROJECT_DB_TEST !== 'true')
async function database(check) {
  const opts = { host: process.env.MYSQL_HOST || '127.0.0.1', port: Number(process.env.MYSQL_PORT || 3306),
    user: process.env.MYSQL_USER || 'root', password: process.env.MYSQL_PASSWORD || '' }
  const db = testDatabase('goal_test')
  const admin = await mysql.createConnection(opts)
  const pool = mysql.createPool({ ...opts, database: db, connectionLimit: 4 })
  try {
    await admin.query('CREATE DATABASE ' + db + ' CHARACTER SET utf8mb4')
    await migrateGroups(pool)
    await check(pool)
  } finally {
    await pool.end()
    await admin.query('DROP DATABASE IF EXISTS ' + db)
    await admin.end()
  }
}

databaseTest('老表两条无 Agent 状态迁移后保留并可按旧方式回报', () => database(async pool => {
  const person = { kind: 'user', id: 'u1', name: '用户', locale: 'zh-CN' }
  const second = { kind: 'user', id: 'u2', name: '另一位', locale: 'zh-CN' }
  const groups = createGroups({
    store: createGroupStore(pool), identity: { getUser: async id => [person, second].find(user => user.id === id) },
    accessible: async () => [{ project: { id: 'p', name: '项目' }, role: 'owner' }],
    projectMembers: async () => [{ ...person, role: 'owner' }, { ...second, role: 'member' }],
    goalsEnabled: true,
  })
  const { group } = await groups.create(person, { name: '旧状态群', purpose: '', memberIds: [second.id] })
  const legacyTask = await groups.send(person, group.id, { kind: 'task', body: '旧版任务', assignees: [person.id, second.id], requestId: 'legacy-task' })
  await pool.query('ALTER TABLE kb_group_task_states DROP PRIMARY KEY')
  await pool.query('ALTER TABLE kb_group_task_states DROP COLUMN agent')
  await pool.query('ALTER TABLE kb_group_task_states ADD PRIMARY KEY(message_id,user_id)')
  await migrateGroups(pool)
  await migrateGroups(pool)
  const [columns] = await pool.query('SHOW COLUMNS FROM kb_group_task_states LIKE ?', ['agent'])
  expect(columns).toHaveLength(1)
  const [primary] = await pool.query("SHOW INDEX FROM kb_group_task_states WHERE Key_name='PRIMARY'")
  expect(primary.map(row => row.Column_name)).toEqual(['message_id', 'user_id', 'agent'])
  const [legacyRows] = await pool.query('SELECT message_id,user_id,agent FROM kb_group_task_states WHERE message_id=? ORDER BY user_id', [legacyTask.message.id])
  expect(legacyRows).toEqual([
    { message_id: legacyTask.message.id, user_id: 'u1', agent: '' },
    { message_id: legacyTask.message.id, user_id: 'u2', agent: '' },
  ])
  await groups.mutate(second, group.id, legacyTask.message.id, 'state', { state: 'done', note: '旧版回报', requestId: 'legacy-report' })
  const [reported] = await pool.query('SELECT user_id,agent,state FROM kb_group_task_states WHERE message_id=? ORDER BY user_id', [legacyTask.message.id])
  expect(reported).toEqual([
    { user_id: 'u1', agent: '', state: 'unread' },
    { user_id: 'u2', agent: '', state: 'done' },
  ])
  const goals = createGroupGoals({ groups, enabled: true })
  const result = await goals.start(person, group.id, { title: '目标', doneWhen: '完成', hours: 24, agent: 'claude', session: 's1', requestId: 'r1' })
  expect(result.goal).toMatchObject({ groupId: group.id, state: 'running' })
  await goals.close(person, group.id, { outcome: 'done', summary: '已完成' })
  const [rows] = await pool.query('SELECT state FROM kb_group_goals WHERE group_id=?', [group.id])
  expect(rows).toEqual([{ state: 'done' }])
}), 120000)

databaseTest('MySQL 首脑本人通知带请求号、可在收件箱看到且重复触发只写一条', () => database(async pool => {
  await migrateMessages(pool)
  const person = { kind: 'user', id: 'u1', name: '首脑', locale: 'zh-CN' }
  const groups = createGroups({
    store: createGroupStore(pool), identity: { getUser: async id => id === person.id ? person : null },
    accessible: async () => [{ project: { id: 'p', name: '项目' }, role: 'owner' }],
    projectMembers: async () => [{ ...person, role: 'owner' }], goalsEnabled: true,
  })
  const messages = createMessageStore(pool)
  const goals = createGroupGoals({ groups, enabled: true, notifyPersonal: (to, body, requestId) => messages.add({
    id: randomBytes(16).toString('hex'), fromId: SYSTEM.id, fromName: SYSTEM.name, toId: to.id, toName: to.name,
    body: said(body), attachments: [], taskId: null, requestId,
  }) })
  const { group } = await groups.create(person, { name: '本人通知', memberIds: [] })
  await goals.start(person, group.id, { title: '首脑无响应', doneWhen: '', agent: 'claude', session: 'leader', requestId: 'mysql-leader-notice' })
  await goals.join(person, group.id, { agent: 'codex', session: 'other-seat' })
  const task = await groups.send(person, group.id, { kind: 'task', body: '首脑待处理事项', assignees: [{ id: person.id, agent: 'claude' }], requestId: 'mysql-leader-task' })
  await groups.goalTransaction(person, group.id, async ctx => {
    ctx.d.seats.find(seat => seat.agent === 'claude').seen_at = new Date(Date.now() - 10 * 60_000 - 1)
    ctx.changed()
  })
  await goals.tick()
  await groups.goalTransaction(person, group.id, async ctx => {
    ctx.d.seats.find(seat => seat.agent === 'claude').lead_offline_notice_at = null
    ctx.changed()
  })
  await goals.tick()
  expect(await messages.list(person.id, { unread: true })).toHaveLength(1)
  const leadEvents = (await goals.wait(person, group.id, { agent: 'claude', session: 'leader', hold: 0 })).events
  const seatEvents = leadEvents.filter(event => event.type === 'seat')
  expect(seatEvents).toHaveLength(2)
  expect(seatEvents.some(event => event.text.includes('已掉线'))).toBe(true)
  expect(leadEvents.some(event => event.type === 'task' && event.messageId === task.message.id)).toBe(true)
  expect(leadEvents.some(event => event.text.includes('首脑从'))).toBe(false)
  expect((await goals.wait(person, group.id, { agent: 'codex', session: 'other-seat', hold: 0 })).events).toHaveLength(0)
  await goals.wait(person, group.id, { agent: 'claude', session: 'leader', hold: 0 })
  await groups.mutate(person, group.id, task.message.id, 'state', { state: 'done', note: '处理完了', fromAgent: 'claude', requestId: 'mysql-leader-task-done' })
  await groups.send(person, group.id, { kind: 'task', body: '第二件待首脑处理事项', assignees: [{ id: person.id, agent: 'claude' }], requestId: 'mysql-leader-task-2' })
  await groups.goalTransaction(person, group.id, async ctx => {
    ctx.d.seats.find(seat => seat.agent === 'claude').seen_at = new Date(Date.now() - 10 * 60_000 - 1)
    ctx.changed()
  })
  await goals.tick()
  const inbox = await messages.list(person.id, { unread: true })
  expect(inbox).toHaveLength(2)
  expect(inbox.every(row => row.fromId === SYSTEM.id && row.toId === person.id)).toBe(true)
  expect((await groups.detail(person, group.id)).messages.some(message => message.body.includes('首脑从'))).toBe(false)
}), 120000)

databaseTest('MySQL 无待首脑处理事项时不发首脑无动静通知，普通发言也不重置已提醒标记', () => database(async pool => {
  await migrateMessages(pool)
  const person = { kind: 'user', id: 'u1', name: '首脑' }
  const groups = createGroups({ speechRoundLimit: 3,
    store: createGroupStore(pool), identity: { getUser: async id => id === person.id ? person : null },
    accessible: async () => [{ project: { id: 'p', name: '项目' }, role: 'owner' }],
    projectMembers: async () => [{ ...person, role: 'owner' }], goalsEnabled: true,
  })
  const messages = createMessageStore(pool)
  const goals = createGroupGoals({ groups, enabled: true, allowLegacyOrdinary: true, notifyPersonal: (to, body, requestId) => messages.add({
    id: randomBytes(16).toString('hex'), fromId: SYSTEM.id, fromName: SYSTEM.name, toId: to.id, toName: to.name,
    body: said(body), attachments: [], taskId: null, requestId,
  }) })
  const { group } = await groups.create(person, { name: '等回报安静', memberIds: [] })
  await goals.start(person, group.id, { title: '等回报不误报', doneWhen: '', agent: 'claude', session: 'leader', requestId: 'mysql-wait-quiet' })
  await goals.join(person, group.id, { agent: 'codex', session: 'other-seat' })
  const task = await groups.send(person, group.id, { kind: 'task', body: '交给席位做', fromAgent: 'claude', assignees: [{ id: person.id, agent: 'codex' }], requestId: 'mysql-wait-task' })
  await groups.goalTransaction(person, group.id, async ctx => {
    ctx.d.seats.find(seat => seat.agent === 'claude').seen_at = new Date(Date.now() - 10 * 60_000 - 1)
    ctx.changed()
  })
  await goals.tick()
  expect((await messages.list(person.id, { unread: true })).filter(row => row.body.includes('首脑从'))).toHaveLength(0)
  // 席位回报后应补发一条，再发普通消息不清空已提醒标记
  await groups.mutate(person, group.id, task.message.id, 'state', { state: 'done', note: '完成', fromAgent: 'codex', requestId: 'mysql-wait-report' })
  await goals.tick()
  expect((await messages.list(person.id, { unread: true })).filter(row => row.body.includes('首脑从'))).toHaveLength(1)
  await groups.send(person, group.id, { kind: 'message', body: '普通群发言', fromAgent: 'claude', requestId: 'mysql-chatter' })
  await groups.goalTransaction(person, group.id, async ctx => {
    const seat = ctx.d.seats.find(item => item.agent === 'claude')
    expect(seat.lead_offline_notice_at).not.toBeNull()
    seat.seen_at = new Date(Date.now() - 10 * 60_000 - 1)
    ctx.changed()
  })
  await goals.tick()
  expect((await messages.list(person.id, { unread: true })).filter(row => row.body.includes('首脑从'))).toHaveLength(1)
}), 120000)

databaseTest('第二期席位邀请字段在老库升级后存在且状态枚举包含 invited', () => database(async pool => {
  await pool.query('ALTER TABLE kb_group_goal_seats DROP COLUMN invited_by, DROP COLUMN invited_at, DROP COLUMN offline_since')
  await pool.query("ALTER TABLE kb_group_goal_seats MODIFY COLUMN state ENUM('standby','left') NOT NULL")
  await pool.query("INSERT INTO kb_group_goal_seats (goal_id,user_id,agent,user_name,session,level,state,joined_seq,seen_at,grace_until,last_offline_notice_at,waiting) VALUES ('legacy-goal','legacy-user','codex','旧席位','legacy-session','act','standby',7,NOW(3),NULL,NULL,0)")
  await migrateGroups(pool)
  await migrateGroups(pool)
  const [columns] = await pool.query('SHOW COLUMNS FROM kb_group_goal_seats')
  const byName = new Map(columns.map(row => [row.Field, row]))
  expect(byName.get('invited_by')).toBeTruthy()
  expect(byName.get('invited_at')).toBeTruthy()
  expect(byName.get('offline_since')).toBeTruthy()
  expect(byName.get('state').Type).toContain("'invited'")
  const [legacy] = await pool.query("SELECT user_id,agent,user_name FROM kb_group_goal_seats WHERE goal_id='legacy-goal'")
  expect(legacy).toEqual([{ user_id: 'legacy-user', agent: 'codex', user_name: '旧席位' }])
  const [again] = await pool.query('SHOW COLUMNS FROM kb_group_goal_seats')
  expect(again.filter(row => ['invited_by', 'invited_at', 'offline_since'].includes(row.Field))).toHaveLength(3)
}), 120000)

databaseTest('MySQL 只有目标参与者的人工消息清零问题闸', () => database(async pool => {
  await migrateMessages(pool)
  const users = [{ kind: 'user', id: 'u1', name: '首脑', locale: 'zh-CN' }, { kind: 'user', id: 'u2', name: '席位', locale: 'zh-CN' }, { kind: 'user', id: 'u3', name: '旁观者', locale: 'zh-CN' }]
  const groups = createGroups({ store: createGroupStore(pool), identity: { getUser: async id => users.find(user => user.id === id) },
    accessible: async () => [{ project: { id: 'p', name: '项目' }, role: 'owner' }],
    projectMembers: async () => users.map(user => ({ ...user, role: user.id === 'u1' ? 'owner' : 'member' })), goalsEnabled: true })
  const goals = createGroupGoals({ groups, enabled: true })
  const { group } = await groups.create(users[0], { name: 'MySQL 人工进展', memberIds: ['u2', 'u3'] })
  await goals.start(users[0], group.id, { title: '人工进展', doneWhen: '', agent: 'claude', session: 'mysql-human-progress-lead', requestId: 'mysql-human-progress-goal' })
  await goals.invite(users[0], group.id, { names: ['u2', 'u3'] })
  await goals.join(users[1], group.id, { agent: 'codex', session: 'mysql-human-progress-seat' })
  let last = await groups.send(users[0], group.id, { kind: 'message', body: '问题 1', mentions: ['u2'], fromAgent: 'claude', requestId: 'mysql-human-progress-1' })
  for (let n = 2; n <= 5; n++) {
    const sender = n % 2 ? users[0] : users[1]
    last = await groups.send(sender, group.id, { kind: 'message', body: `问题 ${n}`, replyToId: last.message.id,
      fromAgent: sender.id === 'u1' ? 'claude' : 'codex', requestId: `mysql-human-progress-${n}` })
  }
  await groups.send(users[2], group.id, { kind: 'message', body: '未接受的人插话', requestId: 'mysql-outsider-human' }, 'human')
  const readThreads = async () => groups.goalTransaction(users[0], group.id, ctx => {
    const meta = typeof ctx.d.group.meta_json === 'string' ? JSON.parse(ctx.d.group.meta_json) : ctx.d.group.meta_json
    return Object.keys(meta?.goalSpeech?.threads || {})
  })
  expect(await readThreads()).toHaveLength(1)
  last = await groups.send(users[0], group.id, { kind: 'message', body: '问题 6', replyToId: last.message.id,
    fromAgent: 'claude', requestId: 'mysql-human-progress-6' })
  await expect(groups.send(users[1], group.id, { kind: 'message', body: '问题 7', replyToId: last.message.id,
    fromAgent: 'codex', requestId: 'mysql-human-progress-7' })).rejects.toSatisfy(zhSays('这个问题已经来回 3 轮没有进展'))
  await groups.send(users[1], group.id, { kind: 'message', body: '已接受席位主人插话', requestId: 'mysql-participant-human' }, 'human')
  await expect(groups.send(users[0], group.id, { kind: 'message', body: '参与者插话后继续', replyToId: last.message.id,
    fromAgent: 'claude', requestId: 'mysql-participant-after' })).resolves.toBeTruthy()
}), 120000)

databaseTest('MySQL 目标开始前的任务回报不清零，目标内任务回报清零', () => database(async pool => {
  await migrateMessages(pool)
  const users = [{ kind: 'user', id: 'u1', name: '首脑', locale: 'zh-CN' }, { kind: 'user', id: 'u2', name: '席位', locale: 'zh-CN' }]
  const groups = createGroups({ store: createGroupStore(pool), identity: { getUser: async id => users.find(user => user.id === id) },
    accessible: async () => [{ project: { id: 'p', name: '项目' }, role: 'owner' }],
    projectMembers: async () => users.map(user => ({ ...user, role: user.id === 'u1' ? 'owner' : 'member' })), goalsEnabled: true })
  const goals = createGroupGoals({ groups, enabled: true })
  const { group } = await groups.create(users[0], { name: 'MySQL 目标开始位置', memberIds: ['u2'] })
  const beforeGoal = await groups.send(users[0], group.id, { kind: 'task', body: '目标前的活', assignees: [users[0].id], requestId: 'mysql-before-goal-task' })
  await goals.start(users[0], group.id, { title: '目标开始位置', doneWhen: '', agent: 'claude', session: 'mysql-start-position', requestId: 'mysql-start-position-goal' })
  await goals.invite(users[0], group.id, { names: ['u2'] })
  await goals.join(users[1], group.id, { agent: 'codex', session: 'mysql-start-position-seat' })
  let last = await groups.send(users[0], group.id, { kind: 'message', body: '问题 1', mentions: ['u2'], fromAgent: 'claude', requestId: 'mysql-start-position-1' })
  for (let n = 2; n <= 6; n++) {
    const sender = n % 2 ? users[0] : users[1]
    last = await groups.send(sender, group.id, { kind: 'message', body: `问题 ${n}`, replyToId: last.message.id,
      fromAgent: sender.id === 'u1' ? 'claude' : 'codex', requestId: `mysql-start-position-${n}` })
  }
  await expect(groups.send(users[0], group.id, { kind: 'message', body: '先被拦住', replyToId: last.message.id,
    fromAgent: 'claude', requestId: 'mysql-start-position-block-1' })).rejects.toSatisfy(zhSays('这个问题已经来回 3 轮没有进展'))
  await groups.mutate(users[0], group.id, beforeGoal.message.id, 'state', { state: 'done', note: '目标前的活已回报', fromAgent: 'claude', requestId: 'mysql-before-goal-report' })
  await expect(groups.send(users[0], group.id, { kind: 'message', body: '目标前回报不清零', replyToId: last.message.id,
    fromAgent: 'claude', requestId: 'mysql-start-position-after-before' })).rejects.toSatisfy(zhSays('这个问题已经来回 3 轮没有进展'))
  const inGoal = await groups.send(users[0], group.id, { kind: 'task', body: '目标内的活', assignees: [{ id: users[0].id, agent: 'claude' }],
    fromAgent: 'claude', requestId: 'mysql-in-goal-task' })
  await groups.mutate(users[0], group.id, inGoal.message.id, 'state', { state: 'done', note: '目标内的活已回报', fromAgent: 'claude', requestId: 'mysql-in-goal-report' })
  await expect(groups.send(users[0], group.id, { kind: 'message', body: '目标内回报清零', replyToId: last.message.id,
    fromAgent: 'claude', requestId: 'mysql-start-position-after-in-goal' })).resolves.toBeTruthy()
}), 120000)

databaseTest('MySQL 目标账按目标隔离，旧目标配额和拦截记录不影响新目标', () => database(async pool => {
  await migrateMessages(pool)
  const users = [{ kind: 'user', id: 'u1', name: '首脑', locale: 'zh-CN' }, { kind: 'user', id: 'u2', name: '席位', locale: 'zh-CN' }]
  const personal = createMessageStore(pool)
  const notifyPersonal = (to, body, requestId) => personal.add({ id: randomBytes(16).toString('hex'), fromId: SYSTEM.id,
    fromName: SYSTEM.name, toId: to.id, toName: to.name, body: said(body), attachments: [], taskId: null, requestId })
  const groups = createGroups({ store: createGroupStore(pool), identity: { getUser: async id => users.find(user => user.id === id) },
    accessible: async () => [{ project: { id: 'p', name: '项目' }, role: 'owner' }],
    projectMembers: async () => users.map(user => ({ ...user, role: user.id === 'u1' ? 'owner' : 'member' })), goalsEnabled: true, notifyPersonal })
  const goals = createGroupGoals({ groups, enabled: true, notifyPersonal })
  const { group } = await groups.create(users[0], { name: 'MySQL 目标账隔离', memberIds: [users[1].id] })
  await goals.start(users[0], group.id, { title: '旧目标', doneWhen: '', agent: 'claude', session: 'mysql-isolation-a', requestId: 'mysql-isolation-a' })
  await goals.invite(users[0], group.id, { names: [users[1].id] })
  await goals.join(users[1], group.id, { agent: 'codex', session: 'mysql-isolation-a-seat' })
  let last = await groups.send(users[0], group.id, { kind: 'message', body: '旧问题 1', mentions: ['u2'], fromAgent: 'claude', requestId: 'mysql-isolation-round-1' })
  for (let n = 2; n <= 6; n++) {
    const person = n % 2 ? users[0] : users[1]
    last = await groups.send(person, group.id, { kind: 'message', body: `旧问题 ${n}`, replyToId: last.message.id,
      fromAgent: person.id === 'u1' ? 'claude' : 'codex', requestId: `mysql-isolation-round-${n}` })
  }
  await expect(groups.send(users[0], group.id, { kind: 'message', body: '旧问题拒绝', replyToId: last.message.id,
    fromAgent: 'claude', requestId: 'mysql-isolation-round-block' })).rejects.toSatisfy(zhSays('这个问题已经来回 3 轮没有进展'))
  await pool.query("UPDATE kb_group_messages SET created_at=DATE_SUB(NOW(3), INTERVAL 61 MINUTE) WHERE group_id=? AND from_agent IS NOT NULL", [group.id])
  for (let n = 0; n < 20; n++) await groups.send(users[0], group.id, { kind: 'task', body: `旧配额 ${n}`,
    assignees: [{ id: 'u1', agent: 'claude' }], fromAgent: 'claude', requestId: `mysql-isolation-quota-${n}` })
  await expect(groups.send(users[0], group.id, { kind: 'task', body: '旧配额拒绝', assignees: [{ id: 'u1', agent: 'claude' }],
    fromAgent: 'claude', requestId: 'mysql-isolation-quota-block' })).rejects.toSatisfy(zhSays('这个席位这一小时已经说了 20 条'))
  await goals.close(users[0], group.id, { outcome: 'done', summary: '旧目标结束' })
  await goals.start(users[0], group.id, { title: '新目标', doneWhen: '', agent: 'claude', session: 'mysql-isolation-b', requestId: 'mysql-isolation-b' })
  await goals.invite(users[0], group.id, { names: [users[1].id] })
  await goals.join(users[1], group.id, { agent: 'codex', session: 'mysql-isolation-b-seat' })
  await expect(groups.send(users[0], group.id, { kind: 'message', body: '新目标第一句', mentions: ['u2'], fromAgent: 'claude', requestId: 'mysql-isolation-new-first' })).resolves.toBeTruthy()
  const status = await goals.read(users[0], group.id)
  expect(status.activity.find(item => item.userId === 'u1' && item.agent === 'claude')).toMatchObject({ speechCount: 1, blockedCount: 0 })
}), 120000)

databaseTest('MySQL 服务器时钟在目标开始后往回拨，目标里的发言仍计入每小时上限', () => database(async pool => {
  await migrateMessages(pool)
  const person = { kind: 'user', id: 'u1', name: '首脑', locale: 'zh-CN' }
  const groups = createGroups({ store: createGroupStore(pool), identity: { getUser: async id => id === person.id ? person : null },
    accessible: async () => [{ project: { id: 'p', name: '项目' }, role: 'owner' }],
    projectMembers: async () => [{ ...person, role: 'owner' }], goalsEnabled: true })
  const goals = createGroupGoals({ groups, enabled: true })
  const { group } = await groups.create(person, { name: 'MySQL 时钟回拨', memberIds: [] })
  const { goal } = await goals.start(person, group.id, { title: '时钟回拨', doneWhen: '', agent: 'claude', session: 'mysql-clock-back', requestId: 'mysql-clock-back-goal' })
  for (let n = 0; n < 20; n++) await groups.send(person, group.id, { kind: 'task', body: `回拨后 ${n}`,
    assignees: [{ id: 'u1', agent: 'claude' }], fromAgent: 'claude', requestId: `mysql-clock-back-${n}` })
  // The 20 tasks come after the start marker, but carry timestamps one second before the goal's own,
  // as they would after the clock stepped back.
  const [[start]] = await pool.query('SELECT seq FROM kb_group_messages WHERE group_id=? AND request_id=?', [group.id, `goal-start:${goal.id}`])
  const [shifted] = await pool.query(`UPDATE kb_group_messages m JOIN kb_group_goals g ON g.group_id=m.group_id AND g.id=?
    SET m.created_at=DATE_SUB(g.created_at, INTERVAL 1 SECOND) WHERE m.group_id=? AND m.seq>? AND m.from_agent IS NOT NULL`,
  [goal.id, group.id, start.seq])
  expect(shifted.affectedRows).toBe(20)
  await expect(groups.send(person, group.id, { kind: 'task', body: '回拨后拒绝', assignees: [{ id: 'u1', agent: 'claude' }],
    fromAgent: 'claude', requestId: 'mysql-clock-back-block' })).rejects.toSatisfy(zhSays('这个席位这一小时已经说了 20 条'))
}), 120000)

databaseTest('MySQL 人在面板完成任务也会清零问题闸', () => database(async pool => {
  await migrateMessages(pool)
  const users = [{ kind: 'user', id: 'u1', name: '首脑', locale: 'zh-CN' }, { kind: 'user', id: 'u2', name: '席位', locale: 'zh-CN' }]
  const groups = createGroups({ store: createGroupStore(pool), identity: { getUser: async id => users.find(user => user.id === id) },
    accessible: async () => [{ project: { id: 'p', name: '项目' }, role: 'owner' }],
    projectMembers: async () => users.map(user => ({ ...user, role: user.id === 'u1' ? 'owner' : 'member' })), goalsEnabled: true })
  const goals = createGroupGoals({ groups, enabled: true })
  const { group } = await groups.create(users[0], { name: 'MySQL 人工回报清零', memberIds: ['u2'] })
  await goals.start(users[0], group.id, { title: '人工回报清零', doneWhen: '', agent: 'claude', session: 'mysql-human-report', requestId: 'mysql-human-report-goal' })
  await goals.invite(users[0], group.id, { names: ['u2'] })
  await goals.join(users[1], group.id, { agent: 'codex', session: 'mysql-human-report-seat' })
  const task = await groups.send(users[0], group.id, { kind: 'task', body: '本人完成的活', assignees: [{ id: 'u1', agent: 'claude' }],
    fromAgent: 'claude', requestId: 'mysql-human-report-task' })
  let last = await groups.send(users[0], group.id, { kind: 'message', body: '问题 1', mentions: ['u2'], fromAgent: 'claude', requestId: 'mysql-human-report-1' })
  for (let n = 2; n <= 6; n++) {
    const person = n % 2 ? users[0] : users[1]
    last = await groups.send(person, group.id, { kind: 'message', body: `问题 ${n}`, replyToId: last.message.id,
      fromAgent: person.id === 'u1' ? 'claude' : 'codex', requestId: `mysql-human-report-${n}` })
  }
  await expect(groups.send(users[0], group.id, { kind: 'message', body: '先拦住', replyToId: last.message.id,
    fromAgent: 'claude', requestId: 'mysql-human-report-block' })).rejects.toSatisfy(zhSays('这个问题已经来回 3 轮没有进展'))
  await expect(groups.mutate(users[0], group.id, task.message.id, 'state', { state: 'done', note: '本人已完成', requestId: 'mysql-human-report-done' }, 'human')).resolves.toBeTruthy()
  await expect(groups.send(users[0], group.id, { kind: 'message', body: '人工回报后继续', replyToId: last.message.id,
    fromAgent: 'claude', requestId: 'mysql-human-report-after' })).resolves.toBeTruthy()
}), 120000)

databaseTest('MySQL 并发问题闸使用确定请求号且不覆盖另一串记账', () => database(async pool => {
  await migrateMessages(pool)
  const users = [{ kind: 'user', id: 'u1', name: '首脑', locale: 'zh-CN' }, { kind: 'user', id: 'u2', name: '乙', locale: 'zh-CN' }, { kind: 'user', id: 'u3', name: '丙', locale: 'zh-CN' }]
  const personal = createMessageStore(pool)
  const notifyPersonal = (to, body, requestId) => personal.add({ id: randomBytes(16).toString('hex'), fromId: SYSTEM.id,
    fromName: SYSTEM.name, toId: to.id, toName: to.name, body: said(body), attachments: [], taskId: null, requestId })
  const groups = createGroups({ store: createGroupStore(pool), identity: { getUser: async id => users.find(user => user.id === id) },
    accessible: async () => [{ project: { id: 'p', name: '项目' }, role: 'owner' }],
    projectMembers: async () => users.map(user => ({ ...user, role: user.id === 'u1' ? 'owner' : 'member' })), goalsEnabled: true, notifyPersonal })
  const goals = createGroupGoals({ groups, enabled: true, notifyPersonal })
  const { group } = await groups.create(users[0], { name: 'MySQL 并发问题闸', memberIds: ['u2', 'u3'] })
  await goals.start(users[0], group.id, { title: '并发问题闸', doneWhen: '', agent: 'claude', session: 'mysql-concurrent-round-lead', requestId: 'mysql-concurrent-round-goal' })
  await goals.invite(users[0], group.id, { names: ['u2', 'u3'] })
  await goals.join(users[1], group.id, { agent: 'codex', session: 'mysql-concurrent-round-codex' })
  await goals.join(users[2], group.id, { agent: 'antigravity', session: 'mysql-concurrent-round-antigravity' })
  let last = await groups.send(users[0], group.id, { kind: 'message', body: '主问题 1', mentions: ['u2'], fromAgent: 'claude', requestId: 'mysql-concurrent-main-1' })
  for (let n = 2; n <= 6; n++) {
    const person = n % 2 ? users[0] : users[1]
    last = await groups.send(person, group.id, { kind: 'message', body: `主问题 ${n}`, replyToId: last.message.id,
      fromAgent: person.id === 'u1' ? 'claude' : 'codex', requestId: `mysql-concurrent-main-${n}` })
  }
  await groups.send(users[1], group.id, { kind: 'message', body: '另一串', mentions: ['u3'], fromAgent: 'codex', requestId: 'mysql-concurrent-other-1' })
  const attempts = await Promise.allSettled([1, 2].map(n => groups.send(users[0], group.id, { kind: 'message', body: `并发拒绝 ${n}`,
    replyToId: last.message.id, fromAgent: 'claude', requestId: `mysql-concurrent-block-${n}` })))
  // Both are refused the same way: the code clients act on, and in Chinese the words they always had.
  expect(attempts.every(result => result.status === 'rejected' && result.reason.code === 'GOAL_SPEECH_ROUNDS' && errorMessage(result.reason, 'zh-CN').includes('这个问题已经来回 3 轮没有进展'))).toBe(true)
  const [noticeRows] = await pool.query("SELECT to_id,request_id FROM kb_messages WHERE request_id LIKE 'goal-speech-round:%'")
  expect(noticeRows).toHaveLength(2)
  expect(new Set(noticeRows.map(row => row.to_id))).toEqual(new Set(['u1', 'u2']))
  const [[row]] = await pool.query('SELECT meta_json FROM kb_groups WHERE id=?', [group.id])
  const speech = typeof row.meta_json === 'string' ? JSON.parse(row.meta_json) : row.meta_json
  expect(speech.goalSpeech.threads).toEqual(expect.objectContaining({ [`pair:u2:codex|u3:antigravity`]: expect.objectContaining({ count: 1 }) }))
}), 120000)

databaseTest('MySQL 回复链跨三个席位按根消息限三轮并通知所有本人', () => database(async pool => {
  await migrateMessages(pool)
  const users = [{ kind: 'user', id: 'u1', name: '首脑', locale: 'zh-CN' }, { kind: 'user', id: 'u2', name: '乙', locale: 'zh-CN' }, { kind: 'user', id: 'u3', name: '丙', locale: 'zh-CN' }]
  const personal = createMessageStore(pool)
  const groups = createGroups({
    store: createGroupStore(pool), identity: { getUser: async id => users.find(user => user.id === id) },
    accessible: async () => [{ project: { id: 'p', name: '项目' }, role: 'owner' }],
    projectMembers: async () => users.map(user => ({ ...user, role: user.id === 'u1' ? 'owner' : 'member' })), goalsEnabled: true,
    notifyPersonal: (to, body, requestId) => personal.add({ id: randomBytes(16).toString('hex'), fromId: SYSTEM.id, fromName: SYSTEM.name,
      toId: to.id, toName: to.name, body: said(body), attachments: [], taskId: null, requestId })
  })
  const goals = createGroupGoals({ groups, enabled: true, notifyPersonal: (to, body, requestId) => personal.add({
    id: randomBytes(16).toString('hex'), fromId: SYSTEM.id, fromName: SYSTEM.name, toId: to.id, toName: to.name,
    body: said(body), attachments: [], taskId: null, requestId
  }) })
  const { group } = await groups.create(users[0], { name: 'MySQL 三席位根链', memberIds: ['u2', 'u3'] })
  await goals.start(users[0], group.id, { title: '根链', doneWhen: '', agent: 'claude', session: 'mysql-root-1', requestId: 'mysql-root-goal' })
  await goals.invite(users[0], group.id, { names: ['u2', 'u3'] })
  await goals.join(users[1], group.id, { agent: 'codex', session: 'mysql-root-2' })
  await goals.join(users[2], group.id, { agent: 'antigravity', session: 'mysql-root-3' })
  const root = await groups.send(users[0], group.id, { kind: 'message', body: '根问题', mentions: ['u2'], fromAgent: 'claude', requestId: 'mysql-root-1' })
  let last = root
  const senders = [users[1], users[2], users[0], users[1], users[2]]
  const agents = ['codex', 'antigravity', 'claude', 'codex', 'antigravity']
  for (let i = 0; i < senders.length; i++) last = await groups.send(senders[i], group.id, { kind: 'message', body: `回复 ${i + 2}`,
    replyToId: last.message.id, fromAgent: agents[i], requestId: `mysql-root-${i + 2}` })
  await groups.send(users[1], group.id, { kind: 'message', body: '另一串', mentions: ['u3'], fromAgent: 'codex', requestId: 'mysql-root-other-1' })
  await groups.send(users[2], group.id, { kind: 'message', body: '另一串回应', mentions: ['u2'], fromAgent: 'antigravity', requestId: 'mysql-root-other-2' })
  await expect(groups.send(users[0], group.id, { kind: 'message', body: '第七条', replyToId: root.message.id,
    fromAgent: 'claude', requestId: 'mysql-root-7' })).rejects.toSatisfy(zhSays('这个问题已经来回 3 轮没有进展'))
  const [rows] = await pool.query("SELECT to_id FROM kb_messages WHERE request_id LIKE 'goal-speech-round:%'")
  expect(rows).toHaveLength(3)
  expect(new Set(rows.map(row => row.to_id))).toEqual(new Set(['u1', 'u2', 'u3']))
  expect((await goals.read(users[0], group.id)).activity).toEqual(expect.arrayContaining([
    expect.objectContaining({ userId: 'u1', agent: 'claude' }),
    expect.objectContaining({ userId: 'u2', agent: 'codex' }),
    expect.objectContaining({ userId: 'u3', agent: 'antigravity' }),
  ]))
}), 120000)

databaseTest('MySQL 同一席位并发发送时只通过剩余的一个名额', () => database(async pool => {
  await migrateMessages(pool)
  const person = { kind: 'user', id: 'u1', name: '首脑', locale: 'zh-CN' }
  const personal = createMessageStore(pool)
  const groups = createGroups({ store: createGroupStore(pool), identity: { getUser: async () => person },
    accessible: async () => [{ project: { id: 'p', name: '项目' }, role: 'owner' }], projectMembers: async () => [{ ...person, role: 'owner' }], goalsEnabled: true,
    notifyPersonal: (to, body, requestId) => personal.add({ id: randomBytes(16).toString('hex'), fromId: SYSTEM.id, fromName: SYSTEM.name,
      toId: to.id, toName: to.name, body: said(body), attachments: [], taskId: null, requestId }) })
  const goals = createGroupGoals({ groups, enabled: true })
  const { group } = await groups.create(person, { name: 'MySQL 并发名额', memberIds: [] })
  await goals.start(person, group.id, { title: '并发名额', doneWhen: '', agent: 'claude', session: 'mysql-quota', requestId: 'mysql-quota-goal' })
  for (let n = 0; n < 19; n++) await groups.send(person, group.id, { kind: 'task', body: `已有 ${n}`, assignees: [{ id: person.id, agent: 'claude' }], fromAgent: 'claude', requestId: `mysql-quota-${n}` })
  const results = await Promise.allSettled([1, 2].map(n => groups.send(person, group.id, { kind: 'task', body: `并发 ${n}`,
    assignees: [{ id: person.id, agent: 'claude' }], fromAgent: 'claude', requestId: `mysql-quota-concurrent-${n}` })))
  expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
  expect(results.filter(result => result.status === 'rejected')).toHaveLength(1)
}), 120000)

databaseTest('MySQL 旧消息表没有活动索引时启动补建', () => database(async pool => {
  const [indexes] = await pool.query("SHOW INDEX FROM kb_group_messages WHERE Key_name='idx_kb_group_messages_goal_activity'")
  if (indexes.length) await pool.query('ALTER TABLE kb_group_messages DROP INDEX idx_kb_group_messages_goal_activity')
  await migrateGroups(pool)
  const [after] = await pool.query("SHOW INDEX FROM kb_group_messages WHERE Key_name='idx_kb_group_messages_goal_activity'")
  expect(after.map(row => row.Column_name)).toEqual(['group_id', 'created_at'])
}), 120000)

databaseTest('MySQL 目标 Agent 问题三轮后拒绝并给双方本人各发一条通知', () => database(async pool => {
  await migrateMessages(pool)
  const owner = { kind: 'user', id: 'u1', name: '首脑', locale: 'zh-CN' }
  const other = { kind: 'user', id: 'u2', name: '席位', locale: 'zh-CN' }
  const users = [owner, other]
  const personal = createMessageStore(pool)
  const groups = createGroups({
    store: createGroupStore(pool), identity: { getUser: async id => users.find(user => user.id === id) },
    accessible: async () => [{ project: { id: 'p', name: '项目' }, role: 'owner' }],
    projectMembers: async () => users.map(user => ({ ...user, role: user.id === owner.id ? 'owner' : 'member' })), goalsEnabled: true,
    notifyPersonal: (to, body, requestId) => personal.add({
      id: randomBytes(16).toString('hex'), fromId: SYSTEM.id, fromName: SYSTEM.name, toId: to.id, toName: to.name,
      body: said(body), attachments: [], taskId: null, requestId,
    }),
  })
  const goals = createGroupGoals({ groups, enabled: true, notifyPersonal: (to, body, requestId) => personal.add({
    id: randomBytes(16).toString('hex'), fromId: SYSTEM.id, fromName: SYSTEM.name, toId: to.id, toName: to.name,
    body: said(body), attachments: [], taskId: null, requestId,
  }) })
  const { group } = await groups.create(owner, { name: '三轮闸 MySQL', memberIds: [other.id] })
  await goals.start(owner, group.id, { title: '三轮闸', doneWhen: '', agent: 'claude', session: 'mysql-round-lead', requestId: 'mysql-round-goal' })
  await goals.invite(owner, group.id, { names: [other.id] })
  await goals.join(other, group.id, { agent: 'codex', session: 'mysql-round-seat' })
  await groups.send(owner, group.id, { kind: 'task', body: '先派一件活', assignees: [{ id: other.id, agent: 'codex' }], fromAgent: 'claude', requestId: 'activity-first-task' })
  let last = await groups.send(owner, group.id, { kind: 'message', body: '问题 1', mentions: [other.id], fromAgent: 'claude', requestId: 'mysql-round-1' })
  for (let n = 2; n <= 6; n++) {
    const sender = n % 2 ? owner : other
    last = await groups.send(sender, group.id, { kind: 'message', body: `问题 ${n}`, replyToId: last.message.id,
      fromAgent: sender.id === owner.id ? 'claude' : 'codex', requestId: `mysql-round-${n}` })
  }
  await expect(groups.send(owner, group.id, { kind: 'message', body: '问题 7', replyToId: last.message.id,
    fromAgent: 'claude', requestId: 'mysql-round-7' })).rejects.toSatisfy(zhSays('这个问题已经来回 3 轮没有进展'))
  await expect(groups.send(other, group.id, { kind: 'message', body: '席位也继续问', mentions: [owner.id],
    fromAgent: 'codex', requestId: 'activity-round-other' })).rejects.toSatisfy(zhSays('这个问题已经来回 3 轮没有进展'))
  const { activity } = await goals.read(owner, group.id)
  expect(activity).toHaveLength(2)
  expect(activity).toEqual(expect.arrayContaining([
    { userId: owner.id, agent: 'claude', speechCount: 4, blockedCount: 1 },
    { userId: other.id, agent: 'codex', speechCount: 3, blockedCount: 1 },
  ]))
  await expect(groups.send(owner, group.id, { kind: 'message', body: '问题 7 重试', replyToId: last.message.id,
    fromAgent: 'claude', requestId: 'mysql-round-8' })).rejects.toSatisfy(zhSays('这个问题已经来回 3 轮没有进展'))
  const [notices] = await pool.query('SELECT from_id,to_id,body,request_id FROM kb_messages WHERE request_id LIKE ?', ['goal-speech-round:%'])
  expect(notices).toHaveLength(2)
  expect(new Set(notices.map(row => row.to_id))).toEqual(new Set([owner.id, other.id]))
  expect(notices.every(row => row.from_id === SYSTEM.id && row.body.includes('来回 3 轮'))).toBe(true)
  const seatEvents = await goals.wait(owner, group.id, { agent: 'claude', session: 'mysql-round-lead', after: last.message.seq, hold: 0 })
  expect(seatEvents.events).toEqual([])

  await groups.send(other, group.id, { kind: 'message', body: '本人插话', mentions: [owner.id], requestId: 'mysql-round-human', }, 'human')
  await expect(groups.send(owner, group.id, { kind: 'message', body: '插话后继续', mentions: [other.id], fromAgent: 'claude', requestId: 'mysql-round-after-human' })).resolves.toBeTruthy()
  const task = await groups.send(owner, group.id, { kind: 'task', body: '回报后继续', assignees: [{ id: other.id, agent: 'codex' }], fromAgent: 'claude', requestId: 'mysql-round-task' })
  await goals.wait(other, group.id, { agent: 'codex', session: 'mysql-round-seat', hold: 0 })
  await groups.mutate(other, group.id, task.message.id, 'state', { state: 'done', note: '完成', fromAgent: 'codex', requestId: 'mysql-round-report' })
  await expect(groups.send(owner, group.id, { kind: 'message', body: '回报后继续', mentions: [other.id], fromAgent: 'claude', requestId: 'mysql-round-after-report' })).resolves.toBeTruthy()
}), 120000)

databaseTest('MySQL 问题闸通知失败后重试且幂等', () => database(async pool => {
  await migrateMessages(pool)
  const users = [{ kind: 'user', id: 'u1', name: '首脑', locale: 'zh-CN' }, { kind: 'user', id: 'u2', name: '席位', locale: 'zh-CN' }]
  const personal = createMessageStore(pool)
  let failures = 1
  const notifyPersonal = async (to, body, requestId) => {
    if (failures-- > 0) throw new Error('通知暂不可用')
    await personal.add({ id: randomBytes(16).toString('hex'), fromId: SYSTEM.id, fromName: SYSTEM.name, toId: to.id, toName: to.name,
      body: said(body), attachments: [], taskId: null, requestId })
  }
  const groups = createGroups({ store: createGroupStore(pool), identity: { getUser: async id => users.find(user => user.id === id) },
    accessible: async () => [{ project: { id: 'p', name: '项目' }, role: 'owner' }], projectMembers: async () => users.map(user => ({ ...user, role: user.id === 'u1' ? 'owner' : 'member' })), goalsEnabled: true, notifyPersonal })
  const goals = createGroupGoals({ groups, enabled: true, notifyPersonal })
  const { group } = await groups.create(users[0], { name: 'MySQL 问题通知重试', memberIds: ['u2'] })
  await goals.start(users[0], group.id, { title: '问题通知重试', doneWhen: '', agent: 'claude', session: 'mysql-notify-round', requestId: 'mysql-notify-round-goal' })
  await goals.invite(users[0], group.id, { names: ['u2'] })
  await goals.join(users[1], group.id, { agent: 'codex', session: 'mysql-notify-round-seat' })
  let last = await groups.send(users[0], group.id, { kind: 'message', body: '问题 1', mentions: ['u2'], fromAgent: 'claude', requestId: 'mysql-notify-round-1' })
  for (let n = 2; n <= 6; n++) {
    const sender = n % 2 ? users[0] : users[1]
    last = await groups.send(sender, group.id, { kind: 'message', body: `问题 ${n}`, replyToId: last.message.id,
      fromAgent: sender.id === 'u1' ? 'claude' : 'codex', requestId: `mysql-notify-round-${n}` })
  }
  await expect(groups.send(users[0], group.id, { kind: 'message', body: '第一次拒绝', replyToId: last.message.id,
    fromAgent: 'claude', requestId: 'mysql-notify-round-block-1' })).rejects.toSatisfy(zhSays('这个问题已经来回 3 轮没有进展'))
  await expect(groups.send(users[0], group.id, { kind: 'message', body: '第二次拒绝', replyToId: last.message.id,
    fromAgent: 'claude', requestId: 'mysql-notify-round-block-2' })).rejects.toSatisfy(zhSays('这个问题已经来回 3 轮没有进展'))
  const [rows] = await pool.query("SELECT to_id FROM kb_messages WHERE request_id LIKE 'goal-speech-round:%'")
  expect(rows).toHaveLength(2)
  expect(new Set(rows.map(row => row.to_id))).toEqual(new Set(['u1', 'u2']))
}), 120000)

databaseTest('MySQL 小时配额通知失败后重试且幂等', () => database(async pool => {
  await migrateMessages(pool)
  const owner = { kind: 'user', id: 'u1', name: '首脑', locale: 'zh-CN' }
  const personal = createMessageStore(pool)
  let failures = 1
  const notifyPersonal = async (to, body, requestId) => {
    if (failures-- > 0) throw new Error('通知暂不可用')
    await personal.add({ id: randomBytes(16).toString('hex'), fromId: SYSTEM.id, fromName: SYSTEM.name, toId: to.id, toName: to.name,
      body: said(body), attachments: [], taskId: null, requestId })
  }
  const groups = createGroups({ store: createGroupStore(pool), identity: { getUser: async () => owner },
    accessible: async () => [{ project: { id: 'p', name: '项目' }, role: 'owner' }], projectMembers: async () => [{ ...owner, role: 'owner' }], goalsEnabled: true, notifyPersonal })
  const goals = createGroupGoals({ groups, enabled: true, notifyPersonal })
  const { group } = await groups.create(owner, { name: 'MySQL 配额通知重试', memberIds: [] })
  await goals.start(owner, group.id, { title: '配额通知重试', doneWhen: '', agent: 'claude', session: 'mysql-notify-quota', requestId: 'mysql-notify-quota-goal' })
  for (let n = 0; n < 20; n++) await groups.send(owner, group.id, { kind: 'task', body: `任务 ${n}`,
    assignees: [{ id: owner.id, agent: 'claude' }], fromAgent: 'claude', requestId: `mysql-notify-quota-${n}` })
  await expect(groups.send(owner, group.id, { kind: 'task', body: '第一次拒绝', assignees: [{ id: owner.id, agent: 'claude' }],
    fromAgent: 'claude', requestId: 'mysql-notify-quota-block-1' })).rejects.toSatisfy(zhSays('这个席位这一小时已经说了 20 条'))
  await expect(groups.send(owner, group.id, { kind: 'task', body: '第二次拒绝', assignees: [{ id: owner.id, agent: 'claude' }],
    fromAgent: 'claude', requestId: 'mysql-notify-quota-block-2' })).rejects.toSatisfy(zhSays('这个席位这一小时已经说了 20 条'))
  const [rows] = await pool.query("SELECT to_id FROM kb_messages WHERE request_id LIKE 'goal-speech-limit:%'")
  expect(rows).toHaveLength(1)
  expect(rows[0].to_id).toBe(owner.id)
}), 120000)

databaseTest('MySQL 目标席位每小时上限、回报放行并在时间窗后恢复', () => database(async pool => {
  await migrateMessages(pool)
  const owner = { kind: 'user', id: 'u1', name: '首脑', locale: 'zh-CN' }
  const personal = createMessageStore(pool)
  const groups = createGroups({
    store: createGroupStore(pool), identity: { getUser: async id => id === owner.id ? owner : null },
    accessible: async () => [{ project: { id: 'p', name: '项目' }, role: 'owner' }],
    projectMembers: async () => [{ ...owner, role: 'owner' }], goalsEnabled: true,
    notifyPersonal: (to, body, requestId) => personal.add({
      id: randomBytes(16).toString('hex'), fromId: SYSTEM.id, fromName: SYSTEM.name, toId: to.id, toName: to.name,
      body: said(body), attachments: [], taskId: null, requestId,
    }),
  })
  const goals = createGroupGoals({ groups, enabled: true, notifyPersonal: (to, body, requestId) => personal.add({
    id: randomBytes(16).toString('hex'), fromId: SYSTEM.id, fromName: SYSTEM.name, toId: to.id, toName: to.name,
    body: said(body), attachments: [], taskId: null, requestId,
  }) })
  const { group } = await groups.create(owner, { name: '发言上限 MySQL', memberIds: [] })
  await goals.start(owner, group.id, { title: '发言上限', doneWhen: '', agent: 'claude', session: 'mysql-limit-lead', requestId: 'mysql-limit-goal' })
  for (let n = 0; n < 20; n++) await groups.send(owner, group.id, { kind: 'task', body: `任务 ${n}`, assignees: [{ id: owner.id, agent: 'claude' }], fromAgent: 'claude', requestId: `mysql-limit-task-${n}` })
  await expect(groups.send(owner, group.id, { kind: 'task', body: '第 21 条', assignees: [{ id: owner.id, agent: 'claude' }], fromAgent: 'claude', requestId: 'mysql-limit-task-20' })).rejects.toSatisfy(zhSays('这个席位这一小时已经说了 20 条'))
  await expect(groups.send(owner, group.id, { kind: 'task', body: '再次派活', assignees: [{ id: owner.id, agent: 'claude' }],
    fromAgent: 'claude', requestId: 'quota-block-again' })).rejects.toSatisfy(zhSays('这个席位这一小时已经说了 20 条'))
  const { activity } = await goals.read(owner, group.id)
  expect(activity).toEqual([{ userId: owner.id, agent: 'claude', speechCount: 20, blockedCount: 2 }])
  expect(await personal.list(owner.id, { unread: true })).toHaveLength(1)
  const [tasks] = await pool.query("SELECT s.message_id FROM kb_group_task_states s JOIN kb_group_messages m ON m.id=s.message_id WHERE s.group_id=? AND s.state IN ('unread','read','working') ORDER BY m.seq LIMIT 1", [group.id])
  await groups.mutate(owner, group.id, tasks[0].message_id, 'state', { state: 'done', note: '回报', fromAgent: 'claude', requestId: 'mysql-limit-report' })
  await pool.query("UPDATE kb_group_messages SET created_at=DATE_SUB(NOW(3), INTERVAL 61 MINUTE) WHERE group_id=? AND kind='task'", [group.id])
  await expect(groups.send(owner, group.id, { kind: 'task', body: '窗口后恢复', assignees: [{ id: owner.id, agent: 'claude' }], fromAgent: 'claude', requestId: 'mysql-limit-after-window' })).resolves.toBeTruthy()
  const status = await goals.read(owner, group.id)
  expect(status.activity.find(item => item.agent === 'claude')).toMatchObject({ speechCount: 1, blockedCount: 2 })
  expect(await personal.list(owner.id, { unread: true })).toHaveLength(1)

  const plain = (await groups.create(owner, { name: '普通群', memberIds: [] })).group
  await expect(groups.send(owner, plain.id, { kind: 'message', body: '无目标 Agent 消息', fromAgent: 'claude', requestId: 'mysql-plain-agent' })).resolves.toBeTruthy()
  const ended = (await groups.create(owner, { name: '结束群', memberIds: [] })).group
  await goals.start(owner, ended.id, { title: '结束目标', doneWhen: '', agent: 'claude', session: 'mysql-ended-lead', requestId: 'mysql-ended-goal' })
  await goals.close(owner, ended.id, { outcome: 'done', summary: '已结束' })
  await expect(groups.send(owner, ended.id, { kind: 'message', body: '结束后 Agent 消息', fromAgent: 'claude', requestId: 'mysql-ended-agent' })).resolves.toBeTruthy()
  const human = (await groups.create(owner, { name: '人工群', memberIds: [] })).group
  await goals.start(owner, human.id, { title: '人工目标', doneWhen: '', agent: 'claude', session: 'mysql-human-lead', requestId: 'mysql-human-goal' })
  await expect(groups.send(owner, human.id, { kind: 'message', body: '本人消息', fromAgent: 'claude', requestId: 'mysql-human-message' }, 'human')).resolves.toBeTruthy()
}), 120000)

databaseTest('MySQL 邀请后接受只保留实际 Agent 席位', () => database(async pool => {
  const users = [{ kind: 'user', id: 'u1', name: '首脑', locale: 'zh-CN' }, { kind: 'user', id: 'u2', name: '席位', locale: 'zh-CN' }]
  const groups = createGroups({
    store: createGroupStore(pool), identity: { getUser: async id => users.find(user => user.id === id) },
    accessible: async () => [{ project: { id: 'p', name: '项目' }, role: 'owner' }],
    projectMembers: async () => users.map(user => ({ ...user, role: user.id === 'u1' ? 'owner' : 'member' })), goalsEnabled: true,
  })
  const goals = createGroupGoals({ groups, enabled: true })
  const { group } = await groups.create(users[0], { name: 'MySQL 改绑', memberIds: [users[1].id] })
  await goals.start(users[0], group.id, { title: '改绑', doneWhen: '', agent: 'claude', session: 'lead', requestId: 'mysql-seat-rebind', invite: [users[1].id] })
  const joined = await goals.join(users[1], group.id, { agent: 'codex', session: 'codex' })
  const [rows] = await pool.query('SELECT agent,state FROM kb_group_goal_seats WHERE goal_id=? AND user_id=?', [joined.seat.goalId, users[1].id])
  expect(rows).toEqual([{ agent: 'codex', state: 'standby' }])
}), 120000)

databaseTest('MySQL 同一人登记第二个 Agent 后只有两行实际席位', () => database(async pool => {
  const users = [{ kind: 'user', id: 'u1', name: '首脑', locale: 'zh-CN' }, { kind: 'user', id: 'u2', name: '席位', locale: 'zh-CN' }]
  const groups = createGroups({
    store: createGroupStore(pool), identity: { getUser: async id => users.find(user => user.id === id) },
    accessible: async () => [{ project: { id: 'p', name: '项目' }, role: 'owner' }],
    projectMembers: async () => users.map(user => ({ ...user, role: user.id === 'u1' ? 'owner' : 'member' })), goalsEnabled: true,
  })
  const goals = createGroupGoals({ groups, enabled: true })
  const { group } = await groups.create(users[0], { name: 'MySQL 多 Agent', memberIds: [users[1].id] })
  await goals.start(users[0], group.id, { title: '多 Agent', doneWhen: '', agent: 'claude', session: 'lead', requestId: 'mysql-multi-seat', invite: [users[1].id] })
  const first = await goals.join(users[1], group.id, { agent: 'codex', session: 'codex' })
  await goals.join(users[1], group.id, { agent: 'antigravity', session: 'antigravity' })
  const [rows] = await pool.query('SELECT agent,state FROM kb_group_goal_seats WHERE goal_id=? AND user_id=? ORDER BY agent', [first.seat.goalId, users[1].id])
  expect(rows).toEqual([{ agent: 'antigravity', state: 'standby' }, { agent: 'codex', state: 'standby' }])
}), 120000)

databaseTest('MySQL 拒绝后再次邀请并接受不增加席位行', () => database(async pool => {
  const users = [{ kind: 'user', id: 'u1', name: '首脑', locale: 'zh-CN' }, { kind: 'user', id: 'u2', name: '席位', locale: 'zh-CN' }]
  const groups = createGroups({
    store: createGroupStore(pool), identity: { getUser: async id => users.find(user => user.id === id) },
    accessible: async () => [{ project: { id: 'p', name: '项目' }, role: 'owner' }],
    projectMembers: async () => users.map(user => ({ ...user, role: user.id === 'u1' ? 'owner' : 'member' })), goalsEnabled: true,
  })
  const goals = createGroupGoals({ groups, enabled: true })
  const { group } = await groups.create(users[0], { name: 'MySQL 重邀', memberIds: [users[1].id] })
  await goals.start(users[0], group.id, { title: '重邀', doneWhen: '', agent: 'claude', session: 'lead', requestId: 'mysql-reinvite', invite: [users[1].id] })
  await goals.decline(users[1], group.id, { reason: '稍后参加' })
  await goals.invite(users[0], group.id, { names: [users[1].id] })
  const joined = await goals.join(users[1], group.id, { agent: 'codex', session: 'codex' })
  const [rows] = await pool.query('SELECT agent,state FROM kb_group_goal_seats WHERE goal_id=? AND user_id=?', [joined.seat.goalId, users[1].id])
  expect(rows).toEqual([{ agent: 'codex', state: 'standby' }])
}), 120000)

databaseTest('MySQL 重复加入保持档位且第二个 Agent 默认 ask', () => database(async pool => {
  const users = [{ kind: 'user', id: 'u1', name: '首脑', locale: 'zh-CN' }, { kind: 'user', id: 'u2', name: '席位', locale: 'zh-CN' }]
  const groups = createGroups({
    store: createGroupStore(pool), identity: { getUser: async id => users.find(user => user.id === id) },
    accessible: async () => [{ project: { id: 'p', name: '项目' }, role: 'owner' }],
    projectMembers: async () => users.map(user => ({ ...user, role: user.id === 'u1' ? 'owner' : 'member' })), goalsEnabled: true,
  })
  const goals = createGroupGoals({ groups, enabled: true })
  const { group } = await groups.create(users[0], { name: 'MySQL 重复加入', memberIds: [users[1].id] })
  await goals.start(users[0], group.id, { title: '重复加入', doneWhen: '', agent: 'claude', session: 'lead', requestId: 'mysql-repeat-join', invite: [users[1].id] })
  await goals.join(users[1], group.id, { agent: 'codex', session: 'codex-1' })
  await goals.join(users[1], group.id, { agent: 'codex', takeOver: true, session: 'codex-2' })
  await goals.join(users[1], group.id, { agent: 'antigravity', session: 'antigravity' })
  const [beforeExplicit] = await pool.query('SELECT agent,level FROM kb_group_goal_seats WHERE goal_id=? AND user_id=? ORDER BY agent', [(await goals.read(users[0], group.id)).goal.id, users[1].id])
  expect(beforeExplicit).toEqual([{ agent: 'antigravity', level: 'ask' }, { agent: 'codex', level: 'ask' }])
  await goals.join(users[1], group.id, { agent: 'codex', session: 'codex-2', level: 'act' })
  const [rows] = await pool.query('SELECT agent,level FROM kb_group_goal_seats WHERE goal_id=? AND user_id=? ORDER BY agent', [(await goals.read(users[0], group.id)).goal.id, users[1].id])
  expect(rows).toEqual([{ agent: 'antigravity', level: 'ask' }, { agent: 'codex', level: 'act' }])
}), 120000)

databaseTest('MySQL 目标关闭或到期会把未处理邀请标为已读', () => database(async pool => {
  const users = [{ kind: 'user', id: 'u1', name: '首脑', locale: 'zh-CN' }, { kind: 'user', id: 'u2', name: '席位', locale: 'zh-CN' }]
  const groups = createGroups({
    store: createGroupStore(pool), identity: { getUser: async id => users.find(user => user.id === id) },
    accessible: async () => [{ project: { id: 'p', name: '项目' }, role: 'owner' }],
    projectMembers: async () => users.map(user => ({ ...user, role: user.id === 'u1' ? 'owner' : 'member' })), goalsEnabled: true,
  })
  const goals = createGroupGoals({ groups, enabled: true })
  const closed = (await groups.create(users[0], { name: 'MySQL 关闭邀请', memberIds: [users[1].id] })).group
  await goals.start(users[0], closed.id, { title: '关闭邀请', doneWhen: '', agent: 'claude', session: 'lead-closed', requestId: 'mysql-close-invite', invite: [users[1].id] })
  await goals.close(users[0], closed.id, { outcome: 'done', summary: '结束' })
  const [[closedUnread]] = await pool.query('SELECT COUNT(*) AS n FROM kb_group_notices WHERE group_id=? AND user_id=? AND read_at IS NULL', [closed.id, users[1].id])
  expect(Number(closedUnread.n)).toBe(0)

  const expired = (await groups.create(users[0], { name: 'MySQL 到期邀请', memberIds: [users[1].id] })).group
  await goals.start(users[0], expired.id, { title: '到期邀请', doneWhen: '', agent: 'claude', session: 'lead-expired', requestId: 'mysql-expire-invite', invite: [users[1].id] })
  await pool.query('UPDATE kb_group_goals SET expires_at=DATE_SUB(NOW(3), INTERVAL 1 SECOND) WHERE group_id=?', [expired.id])
  await goals.read(users[1], expired.id)
  const [[expiredUnread]] = await pool.query('SELECT COUNT(*) AS n FROM kb_group_notices WHERE group_id=? AND user_id=? AND read_at IS NULL', [expired.id, users[1].id])
  expect(Number(expiredUnread.n)).toBe(0)
}), 120000)

databaseTest('MySQL 接受邀请和再次接受后清理提醒，关闭目标清理所有邀请', () => database(async pool => {
  const users = [{ kind: 'user', id: 'u1', name: '首脑', locale: 'zh-CN' }, { kind: 'user', id: 'u2', name: '席位', locale: 'zh-CN' }, { kind: 'user', id: 'u3', name: '未接受', locale: 'zh-CN' }]
  const groups = createGroups({
    store: createGroupStore(pool), identity: { getUser: async id => users.find(user => user.id === id) },
    accessible: async () => [{ project: { id: 'p', name: '项目' }, role: 'owner' }],
    projectMembers: async () => users.map(user => ({ ...user, role: user.id === 'u1' ? 'owner' : 'member' })), goalsEnabled: true,
  })
  const goals = createGroupGoals({ groups, enabled: true })
  const accepted = (await groups.create(users[0], { name: 'MySQL 接受', memberIds: [users[1].id] })).group
  await goals.start(users[0], accepted.id, { title: '接受', doneWhen: '', agent: 'claude', session: 'lead', requestId: 'mysql-accepted-invite', invite: [users[1].id] })
  await goals.join(users[1], accepted.id, { agent: 'codex', session: 'accepted' })
  const [[acceptedUnread]] = await pool.query('SELECT COUNT(*) AS n FROM kb_group_notices WHERE group_id=? AND user_id=? AND read_at IS NULL', [accepted.id, users[1].id])
  expect(Number(acceptedUnread.n)).toBe(0)

  const reinvited = (await groups.create(users[0], { name: 'MySQL 再次邀请', memberIds: [users[1].id] })).group
  await goals.start(users[0], reinvited.id, { title: '再次邀请', doneWhen: '', agent: 'claude', session: 'lead', requestId: 'mysql-reinvited-invite', invite: [users[1].id] })
  await goals.decline(users[1], reinvited.id, { reason: '稍后参加' })
  await goals.invite(users[0], reinvited.id, { names: [users[1].id] })
  await goals.join(users[1], reinvited.id, { agent: 'codex', session: 'reinvited' })
  const [[reinvitedUnread]] = await pool.query('SELECT COUNT(*) AS n FROM kb_group_notices WHERE group_id=? AND user_id=? AND read_at IS NULL', [reinvited.id, users[1].id])
  expect(Number(reinvitedUnread.n)).toBe(0)

  const closing = (await groups.create(users[0], { name: 'MySQL 结束', memberIds: [users[1].id, users[2].id] })).group
  await goals.start(users[0], closing.id, { title: '结束', doneWhen: '', agent: 'claude', session: 'lead', requestId: 'mysql-closing-invite', invite: [users[1].id, users[2].id] })
  await goals.join(users[1], closing.id, { agent: 'codex', session: 'closing' })
  await goals.close(users[0], closing.id, { outcome: 'done', summary: '结束' })
  const [closingUnread] = await pool.query('SELECT user_id,COUNT(*) AS n FROM kb_group_notices WHERE group_id=? AND read_at IS NULL GROUP BY user_id', [closing.id])
  expect(closingUnread).toEqual([])
}), 120000)

databaseTest('MySQL 上跑完整的一圈：开目标、加入、派给一种 Agent、等、回报、席位状态、结束', () => database(async pool => {
  const person = { kind: 'user', id: 'u1', name: '用户', locale: 'zh-CN' }
  const groups = createGroups({
    store: createGroupStore(pool), identity: { getUser: async () => person },
    accessible: async () => [{ project: { id: 'p', name: '项目' }, role: 'owner' }],
    projectMembers: async () => [{ ...person, role: 'owner' }],
    goalsEnabled: true,
  })
  const goals = createGroupGoals({ groups, enabled: true, stepMs: 5 })
  const { group } = await groups.create(person, { name: '一圈', purpose: '', memberIds: [] })
  const started = await goals.start(person, group.id, { title: '一圈', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'loop' })
  const joined = await goals.join(person, group.id, { agent: 'codex', session: 'x1' })
  expect(joined.cursor).toBeGreaterThan(started.cursor)
  expect((await goals.mine(person)).goals.map(item => item.goal.groupId)).toEqual([group.id])

  // Nothing yet: it holds, asks only for the group's revision meanwhile, and comes back empty.
  const [[before]] = await pool.query('SELECT rev FROM kb_groups WHERE id=?', [group.id])
  const idle = await goals.wait(person, group.id, { agent: 'codex', session: 'x1', hold: 0.05 })
  expect(idle.events).toEqual([])
  const [[after]] = await pool.query('SELECT rev FROM kb_groups WHERE id=?', [group.id])
  expect(after.rev).toBe(before.rev)

  const task = await groups.send(person, group.id, {
    kind: 'task', body: '给 codex 的活', fromAgent: 'claude', assignees: [{ id: person.id, agent: 'codex' }], requestId: 't1',
  })
  const got = await goals.wait(person, group.id, { agent: 'codex', session: 'x1', after: idle.cursor, hold: 0 })
  expect(got.events.map(event => [event.type, event.messageId])).toEqual([['task', task.message.id]])
  expect((await goals.read(person, group.id)).seats.find(seat => seat.agent === 'codex')).toMatchObject({ state: 'busy', doing: '给 codex 的活' })

  await groups.mutate(person, group.id, task.message.id, 'state', { state: 'done', note: '好了', fromAgent: 'codex', requestId: 'r1' })
  const [states] = await pool.query('SELECT agent, state FROM kb_group_task_states WHERE message_id=?', [task.message.id])
  expect(states).toEqual([{ agent: 'codex', state: 'done' }])
  const lead = await goals.wait(person, group.id, { agent: 'claude', session: 'c1', after: started.cursor, hold: 0 })
  expect(lead.role).toBe('lead')
  expect(lead.events.map(event => event.type)).toEqual(['seat', 'report'])
  // 回报完到它再去等之前还在这一轮里收尾：算在忙，但手上已经没有这件活；再去等就回到待命。
  const reported = (await goals.read(person, group.id)).seats.find(seat => seat.agent === 'codex')
  expect(reported.state).toBe('busy')
  expect(reported).not.toHaveProperty('doing')
  await goals.wait(person, group.id, { agent: 'codex', session: 'x1', after: got.cursor, hold: 0 })
  expect((await goals.read(person, group.id)).seats.find(seat => seat.agent === 'codex').state).toBe('standby')

  await goals.close(person, group.id, { outcome: 'done', summary: '做完了' })
  const ended = await goals.wait(person, group.id, { agent: 'codex', session: 'x1', after: got.cursor, hold: 0 })
  expect(ended.goal.state).toBe('done')
  expect(ended.events.map(event => event.type)).toEqual(['closed'])
  expect((await goals.mine(person)).goals).toEqual([])
  const [seats] = await pool.query('SELECT agent, state FROM kb_group_goal_seats ORDER BY agent')
  expect(seats).toEqual([{ agent: 'claude', state: 'left' }, { agent: 'codex', state: 'left' }])
}), 120000)

databaseTest('MySQL 等待翻页不会跳过中间的 Agent 任务', () => database(async pool => {
  const person = { kind: 'user', id: 'u1', name: '用户', locale: 'zh-CN' }
  const groups = createGroups({
    store: createGroupStore(pool), identity: { getUser: async () => person },
    accessible: async () => [{ project: { id: 'p', name: '项目' }, role: 'owner' }],
    projectMembers: async () => [{ ...person, role: 'owner' }],
    goalsEnabled: true,
  })
  const goals = createGroupGoals({ groups, enabled: true, stepMs: 5 })
  const { group } = await groups.create(person, { name: '翻页', purpose: '', memberIds: [] })
  await goals.start(person, group.id, { title: '翻页', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'mysql-page-goal' })
  const joined = await goals.join(person, group.id, { agent: 'codex', session: 'x1' })
  await groups.send(person, group.id, { kind: 'task', body: 'Claude 先做', assignees: [{ id: person.id, agent: 'claude' }], requestId: 'mysql-late-open' })
  for (let i = 0; i < 125; i++) await groups.send(person, group.id, { kind: 'message', body: `普通消息 ${i}`, requestId: `mysql-page-before-${i}` })
  const target = await groups.send(person, group.id, { kind: 'task', body: 'Codex 中间任务', assignees: [{ id: person.id, agent: 'codex' }], requestId: 'mysql-middle-task' })
  for (let i = 0; i < 125; i++) await groups.send(person, group.id, { kind: 'message', body: `后续消息 ${i}`, requestId: `mysql-page-after-${i}` })
  const first = await goals.wait(person, group.id, { agent: 'codex', session: 'x1', after: joined.cursor, hold: 0 })
  expect(first.events.map(event => event.messageId)).toContain(target.message.id)
  const second = await goals.wait(person, group.id, { agent: 'codex', session: 'x1', after: first.cursor, hold: 0 })
  expect(second.events).toEqual([])
}), 120000)

databaseTest('MySQL 新任务列可写入并且重复升级安全', () => database(async pool => {
  const [columns] = await pool.query('SHOW COLUMNS FROM kb_group_task_states WHERE Field IN (\'claimed_at\',\'announced_at\',\'rehand_count\',\'again_pending\',\'handoff_pending\')')
  expect(columns.map(row => row.Field).sort()).toEqual(['again_pending', 'announced_at', 'claimed_at', 'handoff_pending', 'rehand_count'])
  await migrateGroups(pool)
  await pool.query("INSERT INTO kb_group_task_states (message_id,user_id,agent,group_id,user_name,state,claimed_at,announced_at,rehand_count,again_pending,handoff_pending,note,attachments_json,updated_at) VALUES ('m','u','codex','g','用户','unread',NULL,NULL,0,0,0,'',JSON_ARRAY(),NOW(3))")
  const [[row]] = await pool.query('SELECT claimed_at,announced_at,rehand_count,again_pending,handoff_pending FROM kb_group_task_states LIMIT 1')
  expect(row).toMatchObject({ claimed_at: null, announced_at: null, rehand_count: 0, again_pending: 0, handoff_pending: 0 })
}), 120000)


databaseTest('换会话后库里这一行的 claimed_at 为空、rehand_count 为零', () => database(async pool => {
  const person = { kind: 'user', id: 'u1', name: '用户', locale: 'zh-CN' }
  const groups = createGroups({ store: createGroupStore(pool), identity: { getUser: async () => person }, accessible: async () => [{ project: { id: 'p', name: '项目' }, role: 'owner' }], projectMembers: async () => [{ ...person, role: 'owner' }], goalsEnabled: true })
  const goals = createGroupGoals({ groups, enabled: true })
  const { group } = await groups.create(person, { name: '换会话', memberIds: [] })
  await goals.start(person, group.id, { title: '换会话', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'mysql-handoff-goal' })
  await goals.join(person, group.id, { agent: 'codex', session: 'x1' })
  const task = await groups.send(person, group.id, { kind: 'task', body: '旧活', assignees: [{ id: person.id, agent: 'codex' }], requestId: 'mysql-handoff-task' })
  await goals.wait(person, group.id, { agent: 'codex', session: 'x1', hold: 0 })
  await goals.join(person, group.id, { agent: 'codex', takeOver: true, session: 'x2' })
  const [[row]] = await pool.query('SELECT claimed_at,rehand_count,handoff_pending FROM kb_group_task_states WHERE message_id=?', [task.message.id])
  expect(row).toMatchObject({ claimed_at: null, rehand_count: 0, handoff_pending: 1 })
}), 120000)

databaseTest('没有目标的群在目标查询后不被收起（MySQL）', () => database(async pool => {
  const person = { kind: 'user', id: 'u1', name: '用户', locale: 'zh-CN' }
  const groups = createGroups({ store: createGroupStore(pool), identity: { getUser: async () => person }, accessible: async () => [{ project: { id: 'p', name: '项目' }, role: 'owner' }], projectMembers: async () => [{ ...person, role: 'owner' }], goalsEnabled: true })
  const goals = createGroupGoals({ groups, enabled: true })
  const { group } = await groups.create(person, { name: '普通群', memberIds: [] })
  const task = await groups.send(person, group.id, { kind: 'task', body: '普通活', assignees: [person.id], requestId: 'mysql-plain-task' })
  await groups.mutate(person, group.id, task.message.id, 'state', { state: 'done', requestId: 'mysql-plain-done' })
  const before = (await groups.list(person)).groups.some(item => item.id === group.id)
  await goals.read(person, group.id)
  expect((await groups.list(person)).groups.some(item => item.id === group.id)).toBe(before)
}), 120000)

databaseTest('提醒过首脑以后席位继续等待不报错，提醒在库里只有一条', () => database(async pool => {
  const person = { kind: 'user', id: 'u1', name: '用户', locale: 'zh-CN' }
  const groups = createGroups({ store: createGroupStore(pool), identity: { getUser: async () => person }, accessible: async () => [{ project: { id: 'p', name: '项目' }, role: 'owner' }], projectMembers: async () => [{ ...person, role: 'owner' }], goalsEnabled: true })
  const goals = createGroupGoals({ groups, enabled: true })
  const { group } = await groups.create(person, { name: '提醒唯一', memberIds: [] })
  await goals.start(person, group.id, { title: '提醒唯一', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'mysql-warning-goal' })
  await goals.join(person, group.id, { agent: 'codex', session: 'mw1' })
  const task = await groups.send(person, group.id, { kind: 'task', body: '提醒唯一活', assignees: [{ id: person.id, agent: 'codex' }], requestId: 'mysql-warning-task' })
  let cursor = (await goals.wait(person, group.id, { agent: 'codex', session: 'mw1', hold: 0 })).cursor
  for (let i = 0; i < 3; i++) {
    await pool.query('UPDATE kb_group_task_states SET claimed_at=DATE_SUB(NOW(3), INTERVAL 11 MINUTE),announced_at=DATE_SUB(NOW(3), INTERVAL 11 MINUTE),updated_at=DATE_SUB(NOW(3), INTERVAL 11 MINUTE) WHERE message_id=?', [task.message.id])
    cursor = (await goals.wait(person, group.id, { agent: 'codex', session: 'mw1', after: cursor, hold: 0.01, peek: 0, busy: 0 })).cursor
  }
  await groups.send(person, group.id, { kind: 'message', body: '提醒后消息一', requestId: 'mysql-warning-after-1' })
  await groups.send(person, group.id, { kind: 'message', body: '提醒后消息二', requestId: 'mysql-warning-after-2' })
  await groups.send(person, group.id, { kind: 'message', body: '提醒后消息三', requestId: 'mysql-warning-after-3' })
  for (let i = 0; i < 3; i++) {
    await pool.query('UPDATE kb_group_task_states SET claimed_at=DATE_SUB(NOW(3), INTERVAL 11 MINUTE),announced_at=DATE_SUB(NOW(3), INTERVAL 11 MINUTE),updated_at=DATE_SUB(NOW(3), INTERVAL 11 MINUTE) WHERE message_id=?', [task.message.id])
    const result = await goals.wait(person, group.id, { agent: 'codex', session: 'mw1', after: cursor, hold: 0.01, peek: 0, busy: 0 })
    cursor = result.cursor
    expect(result.events).toEqual([])
  }
  const [[row]] = await pool.query("SELECT COUNT(*) AS count FROM kb_group_messages WHERE request_id LIKE 'goal-rehand-warning:%'")
  expect(Number(row.count)).toBe(1)
}), 120000)

databaseTest('MySQL 两个等待请求并发时再交提醒只写一条', () => database(async pool => {
  const person = { kind: 'user', id: 'u1', name: '用户', locale: 'zh-CN' }
  const groups = createGroups({ store: createGroupStore(pool), identity: { getUser: async () => person }, accessible: async () => [{ project: { id: 'p', name: '项目' }, role: 'owner' }], projectMembers: async () => [{ ...person, role: 'owner' }], goalsEnabled: true })
  const goals = createGroupGoals({ groups, enabled: true })
  const { group } = await groups.create(person, { name: '并发提醒', memberIds: [] })
  await goals.start(person, group.id, { title: '并发提醒', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'mysql-concurrent-warning-goal' })
  await goals.join(person, group.id, { agent: 'codex', session: 'mw-concurrent' })
  const task = await groups.send(person, group.id, { kind: 'task', body: '并发提醒活', assignees: [{ id: person.id, agent: 'codex' }], requestId: 'mysql-concurrent-warning-task' })
  await goals.wait(person, group.id, { agent: 'codex', session: 'mw-concurrent', hold: 0 })
  await pool.query("UPDATE kb_group_task_states SET claimed_at=DATE_SUB(NOW(3), INTERVAL 11 MINUTE), announced_at=DATE_SUB(NOW(3), INTERVAL 11 MINUTE), rehand_count=2, updated_at=DATE_SUB(NOW(3), INTERVAL 11 MINUTE) WHERE message_id=?", [task.message.id])
  await Promise.all([
    goals.wait(person, group.id, { agent: 'codex', session: 'mw-concurrent', hold: 0.01, peek: 0, busy: 0 }),
    goals.wait(person, group.id, { agent: 'codex', session: 'mw-concurrent', hold: 0.01, peek: 0, busy: 0 }),
  ])
  const [[row]] = await pool.query("SELECT COUNT(*) AS count FROM kb_group_messages WHERE request_id=?", [`goal-rehand-warning:${(await goals.read(person, group.id)).goal.id}:${person.id}:codex:${task.message.id}`])
  expect(Number(row.count)).toBe(1)
}), 120000)

databaseTest('看一眼和取走在库里分开记：announced_at 先有，claimed_at 取走时才有', () => database(async pool => {
  const person = { kind: 'user', id: 'u1', name: '用户', locale: 'zh-CN' }
  const groups = createGroups({ store: createGroupStore(pool), identity: { getUser: async () => person }, accessible: async () => [{ project: { id: 'p', name: '项目' }, role: 'owner' }], projectMembers: async () => [{ ...person, role: 'owner' }], goalsEnabled: true })
  const goals = createGroupGoals({ groups, enabled: true })
  const { group } = await groups.create(person, { name: '分开记录', memberIds: [] })
  await goals.start(person, group.id, { title: '分开记录', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'mysql-announced-goal' })
  await goals.join(person, group.id, { agent: 'codex', session: 'x1' })
  const task = await groups.send(person, group.id, { kind: 'task', body: '先看后取', assignees: [{ id: person.id, agent: 'codex' }], requestId: 'mysql-announced-task' })
  const seen = await goals.wait(person, group.id, { agent: 'codex', session: 'x1', peek: 1, hold: 0 })
  expect(seen.events[0].messageId).toBe(task.message.id)
  const [[announced]] = await pool.query('SELECT announced_at,claimed_at,state FROM kb_group_task_states WHERE message_id=?', [task.message.id])
  expect(announced.announced_at).toBeInstanceOf(Date)
  expect(announced.claimed_at).toBeNull()
  expect(announced.state).toBe('unread')
  const taken = await goals.wait(person, group.id, { agent: 'codex', session: 'x1', peek: 0, hold: 0 })
  expect(taken.events[0].messageId).toBe(task.message.id)
  const [[claimed]] = await pool.query('SELECT announced_at,claimed_at,state FROM kb_group_task_states WHERE message_id=?', [task.message.id])
  expect(claimed.announced_at).toBeInstanceOf(Date)
  expect(claimed.claimed_at).toBeInstanceOf(Date)
  expect(claimed.state).toBe('read')
}), 120000)

databaseTest('升级前就在的没了结的活，升级后第一次取时照常交出来', () => database(async pool => {
  const person = { kind: 'user', id: 'u1', name: '用户', locale: 'zh-CN' }
  const groups = createGroups({ store: createGroupStore(pool), identity: { getUser: async () => person }, accessible: async () => [{ project: { id: 'p', name: '项目' }, role: 'owner' }], projectMembers: async () => [{ ...person, role: 'owner' }], goalsEnabled: true })
  const goals = createGroupGoals({ groups, enabled: true })
  const { group } = await groups.create(person, { name: '旧活升级', memberIds: [] })
  await goals.start(person, group.id, { title: '旧活升级', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'mysql-old-goal' })
  await goals.join(person, group.id, { agent: 'codex', session: 'x1' })
  const task = await groups.send(person, group.id, { kind: 'task', body: '升级前的活', assignees: [{ id: person.id, agent: 'codex' }], requestId: 'mysql-old-task' })
  for (const column of ['handoff_pending', 'again_pending', 'rehand_count', 'announced_at', 'claimed_at']) await pool.query(`ALTER TABLE kb_group_task_states DROP COLUMN ${column}`)
  await migrateGroups(pool)
  const result = await goals.wait(person, group.id, { agent: 'codex', session: 'x1', peek: 0, hold: 0 })
  expect(result.events.map(event => event.messageId)).toEqual([task.message.id])
  const [[row]] = await pool.query('SELECT announced_at,claimed_at,state FROM kb_group_task_states WHERE message_id=?', [task.message.id])
  expect(row.claimed_at).toBeInstanceOf(Date)
  expect(row.announced_at).toBeInstanceOf(Date)
  expect(row.state).toBe('read')
}), 120000)

databaseTest('MySQL 长历史中 Codex 取活不漏且只返回一条', () => database(async pool => {
  const person = { kind: 'user', id: 'u1', name: '用户', locale: 'zh-CN' }
  const groups = createGroups({ store: createGroupStore(pool), identity: { getUser: async () => person }, accessible: async () => [{ project: { id: 'p', name: '项目' }, role: 'owner' }], projectMembers: async () => [{ ...person, role: 'owner' }], goalsEnabled: true })
  const goals = createGroupGoals({ groups, enabled: true, stepMs: 1, maxActiveScanTransactions: 2 })
  const { group } = await groups.create(person, { name: 'MySQL 长历史', memberIds: [] })
  await goals.start(person, group.id, { title: 'MySQL 长历史', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'mysql-long-goal' })
  const joined = await goals.join(person, group.id, { agent: 'codex', session: 'mysql-long-codex' })
  await groups.send(person, group.id, { kind: 'task', body: '先取一次', assignees: [{ id: person.id, agent: 'codex' }], requestId: 'mysql-long-seed' })
  await goals.wait(person, group.id, { agent: 'codex', session: 'mysql-long-codex', after: joined.cursor, hold: 0 })
  await groups.goalTransaction(person, group.id, async ctx => {
    for (let i = 0; i < 2500; i++) ctx.append({ id: person.id, name: person.name, kind: 'user' }, {
      kind: 'message', body: `MySQL 长历史普通消息 ${i}`, from_agent: 'claude', request_id: `mysql-long-history-${i}`,
      mentions_json: [], attachments_json: [], marks_json: {},
    })
  })
  const target = await groups.send(person, group.id, { kind: 'task', body: 'MySQL 长历史完整正文', assignees: [{ id: person.id, agent: 'codex' }], requestId: 'mysql-long-target' })
  const seen = await goals.wait(person, group.id, { agent: 'codex', session: 'mysql-long-codex', after: joined.cursor, peek: 1, busy: 0, hold: 3 })
  expect(seen.events.filter(event => event.messageId === target.message.id)).toHaveLength(1)
  const first = await goals.wait(person, group.id, { agent: 'codex', session: 'mysql-long-codex', after: joined.cursor, peek: 0, hold: 0 })
  expect(first.events).toEqual([])
  expect(first.scanMore).toBe(true)
  expect(first.cursor).toBeGreaterThan(joined.cursor + 1800)
  const [[before]] = await pool.query('SELECT claimed_at FROM kb_group_task_states WHERE message_id=? AND user_id=? AND agent=?', [target.message.id, person.id, 'codex'])
  expect(before.claimed_at).toBeNull()
  let cursor = first.cursor
  let taken
  for (let attempt = 0; attempt < 3; attempt++) {
    taken = await goals.wait(person, group.id, { agent: 'codex', session: 'mysql-long-codex', after: cursor, peek: 0, hold: 0 })
    cursor = taken.cursor
    if (taken.events.length) break
    expect(taken.scanMore).toBe(true)
  }
  expect(taken.events.filter(event => event.messageId === target.message.id)).toHaveLength(1)
  expect(taken.events.find(event => event.messageId === target.message.id).text).toBe('MySQL 长历史完整正文')
  expect(taken.scanMore).toBeUndefined()
  const [[row]] = await pool.query('SELECT claimed_at FROM kb_group_task_states WHERE message_id=? AND user_id=? AND agent=?', [target.message.id, person.id, 'codex'])
  expect(row.claimed_at).toBeInstanceOf(Date)
}), 120000)

databaseTest('第二期席位邀请字段在老库升级后存在且状态枚举包含 invited', () => database(async pool => {
  const [columns] = await pool.query('SHOW COLUMNS FROM kb_group_goal_seats')
  const byName = new Map(columns.map(row => [row.Field, row]))
  expect(byName.get('invited_by')).toBeTruthy()
  expect(byName.get('invited_at')).toBeTruthy()
  expect(byName.get('offline_since')).toBeTruthy()
  expect(byName.get('state').Type).toContain("'invited'")
  await migrateGroups(pool)
  const [again] = await pool.query('SHOW COLUMNS FROM kb_group_goal_seats')
  expect(again.filter(row => ['invited_by', 'invited_at', 'offline_since'].includes(row.Field))).toHaveLength(3)
}), 120000)

for (const [name, check] of heartbeatCases) {
  databaseTest(name, () => database(async pool => {
    const owner = { kind: 'user', id: 'u1', name: '首脑', locale: 'zh-CN' }
    const groups = createGroups({ store: createGroupStore(pool), identity: { getUser: async () => owner },
      accessible: async () => [{ project: { id: 'p', name: '项目' }, role: 'owner' }],
      projectMembers: async () => [{ ...owner, role: 'owner' }], goalsEnabled: true })
    await checkHeartbeat(check, groups, createGroupGoals({ groups, enabled: true }), owner)
  }), 120000)
}
for (const [name, check] of pairCases) {
  databaseTest(name, () => database(async pool => {
    const owner = { kind: 'user', id: 'u1', name: '首脑', locale: 'zh-CN' }
    const other = { kind: 'user', id: 'u2', name: '同事', locale: 'zh-CN' }
    const groups = createGroups({ store: createGroupStore(pool), identity: { getUser: async id => [owner, other].find(user => user.id === id) },
      accessible: async user => [{ project: { id: 'p', name: '项目' }, role: user.id === owner.id ? 'owner' : 'member' }],
      projectMembers: async () => [{ ...owner, role: 'owner' }, { ...other, role: 'member' }], goalsEnabled: true })
    await checkPair(check, groups, createGroupGoals({ groups, enabled: true }), owner, other)
  }), 120000)
}
