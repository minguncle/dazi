// @vitest-environment node
import { testDatabase } from './test/mysql-database.mjs'
import { describe, expect, it } from 'vitest'
import mysql from 'mysql2/promise'
import { createHash, randomBytes } from 'node:crypto'
import { createSqlDutyItems, migrateDutyRoutes } from '../server/duty-items.mjs'
import { createDuty, createDutyStore, dutyGroupName } from '../server/duty.mjs'
import { createGroupGoals } from '../server/group-goals.mjs'
import { createGroupStore, createGroups, migrateGroups } from '../server/groups.mjs'

const databaseTest = it.skipIf(process.env.RUN_KB_PROJECT_DB_TEST !== 'true')
const DUTY_TABLES = ['kb_duty_item_delivery', 'kb_duty_items', 'kb_duty_sessions', 'kb_duty_settings']
// They read Chinese (`locale`): the duty's group, goal and summaries are made in Chinese for them (docs/i18n.md).
const me = { kind: 'user', id: 'u1', name: '小明', locale: 'zh-CN' }
const peer = { kind: 'user', id: 'u2', name: '周新', locale: 'zh-CN' }
const DUTY_GROUP_NAME = dutyGroupName('zh-CN')
const users = [me, peer]
const MINUTE = 60_000
const HOUR = 3600_000
const lead = { agent: 'claude', session: 's1' }

async function database(check, { migrate = true } = {}) {
  const opts = { host: process.env.MYSQL_HOST || '127.0.0.1', port: Number(process.env.MYSQL_PORT || 3306),
    user: process.env.MYSQL_USER || 'root', password: process.env.MYSQL_PASSWORD || '' }
  const db = testDatabase('duty_test')
  const admin = await mysql.createConnection(opts)
  const pool = mysql.createPool({ ...opts, database: db, connectionLimit: 6 })
  try {
    await admin.query('CREATE DATABASE ' + db + ' CHARACTER SET utf8mb4')
    if (migrate) await migrateGroups(pool)
    await check(pool, db)
  } finally {
    await pool.end()
    await admin.query('DROP DATABASE IF EXISTS ' + db)
    await admin.end()
  }
}

function services(pool) {
  const logs = []
  const store = createDutyStore(pool)
  let duty = null
  const groups = createGroups({
    store: createGroupStore(pool), identity: { getUser: async id => users.find(user => user.id === id) },
    accessible: async user => [{ project: { id: 'p', name: '项目' }, role: user.id === me.id ? 'owner' : 'member' }],
    projectMembers: async () => users.map(user => ({ ...user, role: user.id === me.id ? 'owner' : 'member' })),
    goalsEnabled: true, onDuty: ids => duty.onDutyFor(ids),
  })
  const goals = createGroupGoals({ groups, enabled: true, onGoalClosed: goal => duty.goalClosed(goal) })
  duty = createDuty({ store, groups, goals, enabled: true, log: line => logs.push(line), personOf: async id => users.find(user => user.id === id) ?? { kind: 'user', id, name: id } })
  return { store, groups, goals, duty, logs }
}

const tablesOf = async (pool, db) => {
  const [rows] = await pool.query('SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA=? ORDER BY TABLE_NAME', [db])
  return rows.map(row => row.name)
}
const definitionOf = async (pool, table) => (await pool.query('SHOW CREATE TABLE ' + table))[0][0]['Create Table']
const activeRows = async (pool, userId) => (await pool.query("SELECT * FROM kb_duty_sessions WHERE user_id=? AND state IN ('starting','on')", [userId]))[0]

describe('值守 MySQL', () => {
  databaseTest('lead/check 只认本次首脑的钥匙，只读当前状态和心跳', () => database(async pool => {
    const { duty, store, groups, goals } = services(pool)
    const start = await duty.start(me, { ...lead, requestId: 'open' })
    const id = start.duty.id
    const past = new Date(Date.now() - 11 * MINUTE)
    await pool.query('UPDATE kb_group_goal_seats SET seen_at=? WHERE goal_id=?', [past, start.goal.id])
    await pool.query('UPDATE kb_group_goals SET lead_heartbeat=? WHERE id=?', [past, start.goal.id])
    const snapshot = async () => ({
      row: await store.latest(me.id),
      beats: (await pool.query('SELECT s.seen_at,g.lead_heartbeat FROM kb_group_goal_seats s JOIN kb_group_goals g ON g.id=s.goal_id WHERE g.id=?', [start.goal.id]))[0],
    })
    const before = await snapshot()
    const unknown = { known: false, state: 'off', leads: false }
    const owned = (state, leads = false, mode = 'lead') => ({ known: true, state, mode, leads })
    expect(await duty.checkLead(me, id, start.leadKey)).toEqual(owned('broken', true))
    for (const key of ['0'.repeat(64), 'bad', undefined]) {
      expect(await duty.checkLead(me, id, key)).toEqual(owned('broken'))
    }
    const foreign = await store.request(peer.id, 'claude')
    for (const asked of ['other', foreign.id, id + ' ', null, '', 42]) {
      expect(await duty.checkLead(me, asked, start.leadKey)).toEqual(unknown)
    }
    expect(await snapshot()).toEqual(before)
    await duty.stop(me, { dutyId: id })
    expect(await duty.checkLead(me, id, start.leadKey)).toEqual(owned('off'))
    const dispatch = await store.request(me.id, 'dispatch')
    expect(await duty.checkLead(me, id, start.leadKey)).toEqual(owned('off'))
    expect(await duty.checkLead(me, dispatch.id, start.leadKey)).toEqual(owned('starting', false, 'dispatch'))
    await migrateDutyRoutes(pool)
    const dispatchService = createDuty({ store, groups, goals, enabled: true, itemStore: createSqlDutyItems(pool) })
    await dispatchService.dispatchStart(me)
    const beforeDispatch = await store.byId(dispatch.id)
    expect(await dispatchService.checkLead(me, dispatch.id, start.leadKey)).toEqual(owned('on', false, 'dispatch'))
    expect(await store.byId(dispatch.id)).toEqual(beforeDispatch)
  }))


  databaseTest('建表幂等：四张新表都在，重复迁移不报错、不动已有的行', () => database(async (pool, db) => {
    const store = createDutyStore(pool)
    const row = await store.request('u1', 'claude')
    await store.saveSettings('u1', { extra: '补充' })
    const before = await Promise.all(DUTY_TABLES.map(table => definitionOf(pool, table)))
    await migrateGroups(pool)
    await expect(migrateGroups(pool)).resolves.toBeUndefined()
    expect(await tablesOf(pool, db)).toEqual(expect.arrayContaining(DUTY_TABLES))
    expect(await Promise.all(DUTY_TABLES.map(table => definitionOf(pool, table)))).toEqual(before)
    expect((await store.byId(row.id)).state).toBe('starting')
    expect((await store.settings('u1')).extra).toBe('补充')
    // 值守会话和设置要记的字段都在（docs/duty-mode.md 讲的那些状态）
    const columns = async table => (await pool.query('SHOW COLUMNS FROM ' + table))[0].map(column => column.Field)
    expect(await columns('kb_duty_sessions')).toEqual(expect.arrayContaining([
      'id', 'user_id', 'state', 'agent', 'session', 'goal_id', 'group_id', 'requested_at', 'started_at', 'ended_at', 'end_reason',
      'broken_since', 'broken_notified_at', 'summary', 'request_ids', 'lead_seq', 'lead_key_hash',
    ]))
    expect(await columns('kb_duty_settings')).toEqual(expect.arrayContaining([
      'user_id', 'rules_json', 'extra', 'watch_groups_json', 'exclude_groups_json', 'remind_minutes', 'confirmed_at', 'updated_at',
    ]))
    expect(await columns('kb_duty_items')).toEqual(expect.arrayContaining([
      'id', 'duty_id', 'user_id', 'source', 'source_id', 'group_id', 'seq', 'from_id', 'from_name', 'why', 'urgent', 'preview', 'state',
      'ack_message_id', 'reply_message_id', 'ask', 'suggest', 'escalated_at', 'reminded_at', 'owner_answer', 'owner_answered_at',
      'resolved_at', 'note', 'created_at', 'notified_at',
    ]))
    expect((await columns('kb_duty_item_delivery')).sort()).toEqual(['delivery_event', 'duty_id', 'group_name', 'item_id', 'thread_id'])
    const indexColumns = async (table, where) => (await pool.query(`SHOW INDEX FROM ${table} WHERE ${where}`))[0]
      .sort((a, b) => a.Seq_in_index - b.Seq_in_index).map(index => index.Column_name)
    expect(await indexColumns('kb_duty_items', "Key_name='uq_kb_duty_item'")).toEqual(['duty_id', 'source', 'source_id'])
    // 等待时每一步只查一次：按值守找还有没有要递的事件
    expect(await indexColumns('kb_duty_item_delivery', "Key_name<>'PRIMARY'")).toEqual(['duty_id', 'delivery_event'])
    // 定时检查补发通知：按状态和有没有通知过找
    expect(await indexColumns('kb_duty_items', "Key_name='state'")).toEqual(['state', 'notified_at'])
  }), 120000)

  databaseTest('已有老库（没有值守的表）上能建出新表，旧表的结构一个字都不变', () => database(async (pool, db) => {
    // 一个值守之前的库：群、目标的表都在，里面有数据，没有值守的四张表
    for (const table of DUTY_TABLES) await pool.query('DROP TABLE ' + table)
    const old = services(pool)
    const group = (await old.groups.create(me, { name: '老群', purpose: '', memberIds: [peer.id] })).group
    await old.goals.start(me, group.id, { title: '老目标', doneWhen: '', agent: 'codex', session: 'c1', requestId: 'old-goal' })
    const oldTables = await tablesOf(pool, db)
    expect(oldTables.filter(table => DUTY_TABLES.includes(table))).toEqual([])
    const before = Object.fromEntries(await Promise.all(oldTables.map(async table => [table, await definitionOf(pool, table)])))
    await migrateGroups(pool)
    await migrateGroups(pool)
    expect(await tablesOf(pool, db)).toEqual([...oldTables, ...DUTY_TABLES].sort())
    const after = Object.fromEntries(await Promise.all(oldTables.map(async table => [table, await definitionOf(pool, table)])))
    expect(after).toEqual(before)
    // 老数据照常能用，值守在这个库上能开起来
    const { duty, goals } = services(pool)
    expect((await goals.read(me, group.id)).goal).toMatchObject({ title: '老目标', state: 'running' })
    expect((await duty.start(me, { ...lead, requestId: 'r1' })).duty.state).toBe('on')
  }), 120000)

  databaseTest('并发两次 duty/request 只有一行未结束的值守，库里的唯一键兜底', () => database(async pool => {
    const { duty, store } = services(pool)
    const other = services(pool)
    for (let round = 0; round < 5; round++) {
      const answers = await Promise.all([
        duty.request(me, { agent: 'claude' }), other.duty.request(me, { agent: 'claude' }),
        store.request(me.id, 'claude'), other.store.request(me.id, 'codex'),
      ])
      const rows = await activeRows(pool, me.id)
      expect(rows).toHaveLength(1)
      expect(new Set(answers.map(answer => answer.duty?.id ?? answer.id))).toEqual(new Set([rows[0].id]))
      await duty.stop(me, {}, 'owner')
      expect(await activeRows(pool, me.id)).toHaveLength(0)
    }
    expect((await pool.query('SELECT COUNT(*) AS n FROM kb_duty_sessions WHERE user_id=?', [me.id]))[0][0].n).toBe(5)
    // 绕过存储直接插第二行未结束的，库不收；已经结束的行不占这个位置
    await store.request(me.id, 'claude')
    await expect(pool.query("INSERT INTO kb_duty_sessions (id,user_id,state,agent,requested_at,summary) VALUES (UUID(),?,'starting','claude',NOW(3),'')", [me.id]))
      .rejects.toMatchObject({ code: 'ER_DUP_ENTRY' })
    await expect(pool.query("INSERT INTO kb_duty_sessions (id,user_id,state,agent,requested_at,summary) VALUES (UUID(),?,'on','claude',NOW(3),'')", [me.id]))
      .rejects.toMatchObject({ code: 'ER_DUP_ENTRY' })
    await pool.query("INSERT INTO kb_duty_sessions (id,user_id,state,agent,requested_at,summary) VALUES (UUID(),?,'off','claude',NOW(3),'')", [me.id])
    // 别人各有各的一行
    expect((await duty.request(peer, { agent: 'claude' })).duty.userId).toBe(peer.id)
    expect(await store.open()).toHaveLength(2)
  }), 120000)

  databaseTest('off 是终态：后到的写改不回去，结束原因也不被覆盖', () => database(async pool => {
    const store = createDutyStore(pool)
    const row = await store.request('u1', 'claude', new Date('2026-11-30T02:00:00.000Z'))
    expect(row).toMatchObject({ state: 'starting', agent: 'claude', session: null, goal_id: null, end_reason: null, summary: '' })
    const on = { agent: 'claude', session: 's1', request_id: 'r1', goal_id: '11111111-1111-1111-1111-111111111111', group_id: '22222222-2222-2222-2222-222222222222', started_at: new Date('2026-11-30T02:01:00.000Z') }
    expect(await store.activate(row.id, on)).toBe(true)
    // 只在 starting 时才关的那种关（超时），对已经接上的值守不生效
    expect(await store.close(row.id, { ended_at: new Date(), end_reason: 'not_started', summary: '' }, 'starting')).toBe(false)
    expect((await store.byId(row.id)).state).toBe('on')
    // 同一次值守换会话接管：开始时间不变
    expect(await store.activate(row.id, { ...on, session: 's2', request_id: 'r2', started_at: new Date('2026-11-30T03:00:00.000Z') })).toBe(true)
    expect(await store.byId(row.id)).toMatchObject({ session: 's2', request_id: 'r2', started_at: new Date('2026-11-30T02:01:00.000Z') })
    const brokenSince = new Date('2026-11-30T02:30:00.000Z')
    expect(await store.setBroken(row.id, brokenSince)).toBe(true)
    expect(await store.onDutyAmong(['u1'])).toEqual([])
    const endedAt = new Date('2026-11-30T04:00:00.000Z')
    expect(await store.close(row.id, { ended_at: endedAt, end_reason: 'owner', summary: '值守已关' })).toBe(true)
    // 之后的每一种写都不生效
    expect(await store.activate(row.id, { ...on, session: 's3' })).toBe(false)
    expect(await store.setBroken(row.id, null)).toBe(false)
    expect(await store.setBroken(row.id, new Date())).toBe(false)
    expect(await store.close(row.id, { ended_at: new Date(), end_reason: 'goal_closed', summary: '别的' })).toBe(false)
    expect(await store.close(row.id, { ended_at: new Date(), end_reason: 'not_started', summary: '' }, 'starting')).toBe(false)
    expect(await store.byId(row.id)).toMatchObject({
      state: 'off', end_reason: 'owner', summary: '值守已关', session: 's2', ended_at: endedAt, broken_since: brokenSince, active_user_id: null,
    })
    expect(await store.open()).toEqual([])
    // 关了以后同一个人可以再开一行新的；latest 先给没结束的那行
    const next = await store.request('u1', 'codex', new Date('2026-11-30T05:00:00.000Z'))
    expect(next.id).not.toBe(row.id)
    expect((await store.latest('u1')).id).toBe(next.id)
    await store.close(next.id, { ended_at: new Date(), end_reason: 'owner', summary: '值守已关' })
    expect((await store.latest('u1')).id).toBe(next.id)
    expect(await store.latest('nobody')).toBeNull()
    expect((await store.byGoal(on.goal_id)).id).toBe(row.id)
    expect(await store.byGoal('33333333-3333-3333-3333-333333333333')).toBeNull()
  }), 120000)

  databaseTest('一次值守走完：建群开目标、断了、恢复、续期、关；判断断没断不动群的版本号', () => database(async pool => {
    const { duty, goals, groups, store } = services(pool)
    await duty.request(me, { agent: 'claude' })
    const started = await duty.start(me, { ...lead, requestId: 'r1' })
    const gid = started.group.id
    expect(started.duty).toMatchObject({ state: 'on', agent: 'claude', groupId: gid, goalId: started.goal.id })
    expect('session' in started.duty).toBe(false)
    expect(await store.byId(started.duty.id)).toMatchObject({ session: 's1', lead_key_hash: createHash('sha256').update(started.leadKey).digest('hex') })
    expect(started.group).toEqual({ id: gid, name: DUTY_GROUP_NAME, duty: true })
    expect(started.goal).toMatchObject({ title: '值守', state: 'running' })
    expect(await duty.start(me, { agent: 'claude', session: 's9', requestId: 'r1' })).toEqual({ ...started, leadKey: null })
    const listed = (await groups.list(me, { all: true })).groups
    expect(listed.filter(group => group.duty).map(group => group.id)).toEqual([gid])
    expect((await pool.query('SELECT origin_request_id FROM kb_groups WHERE id=?', [gid]))[0][0].origin_request_id).toBe('new:duty:u1')
    expect((await pool.query('SELECT request_id FROM kb_group_goals WHERE id=?', [started.goal.id]))[0][0].request_id).toBe('duty-goal:' + started.duty.id)
    expect(await duty.onDutyFor([me.id, peer.id])).toEqual(new Map([[me.id, { agent: 'claude' }]]))
    const revision = await groups.goalRevision(gid)
    // 首脑 11 分钟没有动静
    await pool.query('UPDATE kb_group_goal_seats SET seen_at=? WHERE goal_id=?', [new Date(Date.now() - 11 * MINUTE), started.goal.id])
    await pool.query('UPDATE kb_group_goals SET lead_heartbeat=? WHERE id=?', [new Date(Date.now() - 11 * MINUTE), started.goal.id])
    const broken = await duty.get(me)
    expect(broken.state).toBe('broken')
    expect(Date.now() - +new Date(broken.duty.brokenSince)).toBeGreaterThanOrEqual(11 * MINUTE)
    expect((await duty.onDutyFor([me.id])).size).toBe(0)
    // 定时检查发现离到期不足 24 小时，续到 168 小时
    await pool.query('UPDATE kb_group_goals SET expires_at=? WHERE id=?', [new Date(Date.now() + 23 * HOUR), started.goal.id])
    await duty.get(me)
    expect(+new Date((await goals.leadState(gid, started.goal.id)).expiresAt) - Date.now()).toBeLessThan(24 * HOUR)
    expect(await duty.tick()).toBe(1)
    const left = +new Date((await goals.leadState(gid, started.goal.id)).expiresAt) - Date.now()
    expect(left).toBeGreaterThan(167 * HOUR)
    expect(left).toBeLessThanOrEqual(168 * HOUR)
    // 以上这些读、记断了、续期，都没有动群的版本号，也没有往群里落消息
    expect(await groups.goalRevision(gid)).toBe(revision)
    expect((await pool.query('SELECT COUNT(*) AS n FROM kb_group_messages WHERE group_id=? AND body LIKE ?', [gid, '%到期%']))[0][0].n).toBe(0)
    // 心跳回来
    await goals.wait(me, gid, { ...lead, hold: 0 })
    expect(await duty.get(me)).toMatchObject({ state: 'on', duty: { brokenSince: null } })
    expect((await duty.onDutyFor([me.id])).has(me.id)).toBe(true)
    // 关
    const stopped = await duty.stop(me, { summary: '回来了' }, 'owner')
    expect(stopped.duty).toMatchObject({ state: 'off', endReason: 'owner', summary: '值守已关：回来了' })
    expect((await goals.read(me, gid)).goal.state).toBe('stopped')
    expect(await duty.get(me)).toMatchObject({ state: 'off', duty: { id: started.duty.id, endReason: 'owner' } })
    expect(await store.open()).toEqual([])
    // 再开：新的值守、新的目标，群还是同一个
    const second = await duty.start(me, { ...lead, requestId: 'r2' })
    expect(second.duty.id).not.toBe(started.duty.id)
    expect(second.goal.id).not.toBe(started.goal.id)
    expect(second.goal.state).toBe('running')
    expect(second.group.id).toBe(gid)
    // 目标被 goal-close 关掉，值守跟着关
    await goals.close(me, gid, { outcome: 'done', summary: '不用了' })
    expect((await store.byId(second.duty.id))).toMatchObject({ state: 'off', end_reason: 'goal_closed' })
  }), 120000)

  databaseTest('stop 和读交错：读拿着旧的 on 回来，改不回开着', () => database(async pool => {
    const f = services(pool)
    const started = await f.duty.start(me, { ...lead, requestId: 'r1' })
    await pool.query('UPDATE kb_group_goal_seats SET seen_at=? WHERE goal_id=?', [new Date(Date.now() - 11 * MINUTE), started.goal.id])
    let release
    const gate = new Promise(resolve => { release = resolve })
    let entered
    const waiting = new Promise(resolve => { entered = resolve })
    const realLeadState = f.goals.leadState
    let held = false
    f.goals.leadState = async (...args) => {
      const result = await realLeadState(...args)
      if (!held) { held = true; entered(); await gate }
      return result
    }
    const reading = f.duty.get(me)
    await waiting
    const stopped = await f.duty.stop(me, {}, 'owner')
    release()
    expect((await reading).state).toBe('off')
    expect(await f.store.byId(started.duty.id)).toMatchObject({ state: 'off', end_reason: 'owner', broken_since: null })
    await f.duty.tick()
    expect((await f.duty.get(me)).duty).toMatchObject({ state: 'off', endReason: 'owner', endedAt: stopped.duty.endedAt })
  }), 120000)

  databaseTest('值守群归档后同一个请求编号再建出一个可用的；别的请求编号行为不变', () => database(async pool => {
    const { duty, groups } = services(pool)
    const first = await duty.start(me, { ...lead, requestId: 'r1' })
    await duty.stop(me, {}, 'owner')
    await groups.update(me, first.group.id, 'leave', {})
    const second = await duty.start(me, { ...lead, requestId: 'r2' })
    expect(second.group.id).not.toBe(first.group.id)
    expect((await groups.list(me, { all: true })).groups.filter(group => group.duty).map(group => group.id)).toEqual([second.group.id])
    const [origins] = await pool.query('SELECT id, origin_request_id, archived_at FROM kb_groups WHERE created_by=? AND name=? ORDER BY created_at', [me.id, DUTY_GROUP_NAME])
    expect(origins).toHaveLength(2)
    expect(origins.find(row => row.id === first.group.id).origin_request_id).toMatch(/^duty-archived:/)
    expect(origins.find(row => row.id === second.group.id)).toMatchObject({ origin_request_id: 'new:duty:u1', archived_at: null })
    // 并发两次建值守群：还是那一个
    const both = await Promise.all([1, 2].map(() => groups.create(me, { name: DUTY_GROUP_NAME, purpose: '值守', memberIds: [], requestId: 'duty:u1' })))
    expect(both.map(made => made.group.id)).toEqual([second.group.id, second.group.id])
    // 别的请求编号：归档的群仍占着编号，和原来一样
    const plain = (await groups.create(me, { name: '一个人', purpose: '', memberIds: [], requestId: 'mine-1' })).group
    await groups.update(me, plain.id, 'leave', {})
    await expect(groups.create(me, { name: '一个人', purpose: '', memberIds: [], requestId: 'mine-1' })).rejects.toMatchObject({ statusCode: 404, code: 'GROUP_NOT_FOUND' })
    expect((await pool.query('SELECT origin_request_id FROM kb_groups WHERE id=?', [plain.id]))[0][0].origin_request_id).toBe('new:mine-1')
  }), 120000)

  databaseTest('设置按字段写：只带改动的列，别的列和别人的行不受影响', () => database(async pool => {
    const { duty, groups, store } = services(pool)
    const group = (await groups.create(me, { name: '项目讨论', purpose: '', memberIds: [peer.id] })).group
    expect(await duty.settings(me)).toMatchObject({ extra: '', watchGroups: [], remindMinutes: 30, confirmed: false })
    await duty.saveSettings(me, { rules: [{ key: 'who', text: '我是{name}的助手' }], extra: '长'.repeat(2000), watchGroups: [group.id], remindMinutes: 60, confirmed: true })
    await duty.saveSettings(peer, { extra: '周新的', excludeGroups: [group.id] })
    const partial = await duty.saveSettings(me, { rules: [{ key: 'can', text: '只回执' }] })
    expect(partial.rules.filter(rule => rule.changed).map(rule => rule.key)).toEqual(['who', 'can'])
    expect(partial.rules[0].text).toBe('我是小明的助手')
    expect(partial).toMatchObject({ watchGroups: [group.id], remindMinutes: 60, confirmed: true })
    expect([...partial.extra]).toHaveLength(2000)
    // 两个并发的保存各改各的列，谁也不盖掉谁
    await Promise.all([store.saveSettings(me.id, { extra: '并发一' }), store.saveSettings(me.id, { remind_minutes: 15 })])
    expect(await duty.settings(me)).toMatchObject({ extra: '并发一', remindMinutes: 15, watchGroups: [group.id], confirmed: true })
    await expect(duty.saveSettings(me, { rules: [{ key: 'never', text: '改' }] })).rejects.toMatchObject({ statusCode: 400, code: 'DUTY_RULE_LOCKED' })
    expect((await duty.resetSettings(me, { key: 'who' })).rules.filter(rule => rule.changed).map(rule => rule.key)).toEqual(['can'])
    expect(await duty.resetSettings(me)).toMatchObject({ extra: '', watchGroups: [], remindMinutes: 30, confirmed: true })
    expect((await duty.settings(me)).rules.some(rule => rule.changed)).toBe(false)
    expect(await duty.settings(peer)).toMatchObject({ extra: '周新的', excludeGroups: [group.id] })
  }), 120000)

  databaseTest('评审 P0-6：关掉以后重放原来的 duty/start（含接管用过的那个），拿回那一行（off），不新开', () => database(async pool => {
    const { duty, store } = services(pool)
    const first = await duty.start(me, { ...lead, requestId: 'r1' })
    await pool.query('UPDATE kb_group_goal_seats SET seen_at=? WHERE goal_id=?', [new Date(Date.now() - 2 * MINUTE), first.goal.id])
    await pool.query('UPDATE kb_group_goals SET lead_heartbeat=? WHERE id=?', [new Date(Date.now() - 2 * MINUTE), first.goal.id])
    const taken = await duty.start(me, { agent: 'claude', session: 's2', requestId: 'r2' })
    expect(taken.duty.id).toBe(first.duty.id)
    expect((await store.byId(first.duty.id)).request_ids).toEqual(['r1', 'r2'])
    await duty.stop(me, {}, 'owner')
    for (const requestId of ['r1', 'r2']) {
      const again = await duty.start(me, { agent: 'claude', session: 's3', requestId })
      expect(again.duty).toMatchObject({ id: first.duty.id, state: 'off' })
      expect(again.leadKey).toBeNull()
    }
    expect(await activeRows(pool, me.id)).toEqual([])
    expect((await pool.query('SELECT COUNT(*) AS n FROM kb_duty_sessions WHERE user_id=?', [me.id]))[0][0].n).toBe(1)
  }), 120000)

  databaseTest('评审 P1-16：两个实例同时各改一段规则，两段都在；单段恢复和另一段的修改交错也都在', () => database(async pool => {
    const a = services(pool), b = services(pool)
    const together = () => {
      let arrived = 0, release
      const gate = new Promise(resolve => { release = resolve })
      for (const side of [a, b]) {
        const read = side.store.settings
        side.store.settings = async id => { const row = await read(id); if (++arrived <= 2) { if (arrived === 2) release(); await gate } side.store.settings = read; return row }
      }
    }
    together()
    await Promise.all([a.duty.saveSettings(me, { rules: [{ key: 'who', text: '甲改的一段' }] }), b.duty.saveSettings(me, { rules: [{ key: 'can', text: '乙改的一段' }] })])
    expect((await a.duty.settings(me)).rules.filter(rule => rule.changed).map(rule => rule.key)).toEqual(['who', 'can'])
    together()
    await Promise.all([a.duty.saveSettings(me, { rules: [{ key: 'ask', text: '丙改的一段' }] }), b.duty.resetSettings(me, { key: 'who' })])
    const rules = (await b.duty.settings(me)).rules
    expect(rules.filter(rule => rule.changed).map(rule => rule.key)).toEqual(['can', 'ask'])
    expect(rules.find(rule => rule.key === 'ask').text).toBe('丙改的一段')
  }), 120000)

  databaseTest('新值守关闭旧目标后创建独立目标，迟到的旧关闭不影响新值守', () => database(async pool => {
    const { duty, goals, store } = services(pool)
    const a = await duty.start(me, { ...lead, requestId: 'a' })
    // 关 A 时目标没关上：A 关了，它的目标还在跑
    const close = goals.close
    goals.close = async () => { throw Object.assign(new Error('关不上'), { code: 'GOAL_BUSY' }) }
    await duty.stop(me, {}, 'owner')
    await expect(duty.start(me, { ...lead, requestId: 'b' })).rejects.toMatchObject({ statusCode: 409 })
    goals.close = close
    const b = await duty.start(me, { ...lead, requestId: 'b' })
    expect(b.duty).toMatchObject({ state: 'on', goalId: b.goal.id })
    expect(b.goal.id).not.toBe(a.goal.id)
    expect(await store.close(b.duty.id, { ended_at: new Date(), end_reason: 'goal_closed' }, null, a.goal.id)).toBe(false)
    expect(await goals.leadState(b.group.id, b.goal.id)).toMatchObject({ requestId: 'duty-goal:' + b.duty.id, running: true })
    expect(await goals.leadState(a.group.id, a.goal.id)).toMatchObject({ state: 'stopped' })
    expect(await close(me, a.group.id, { outcome: 'stopped' }, { goalId: a.goal.id })).toEqual({ goal: null })
    expect((await duty.get(me)).state).toBe('on')
    expect((await store.byGoal(a.goal.id)).id).toBe(a.duty.id)
    await close(me, a.group.id, { outcome: 'done', summary: '别处关了' })
    expect(await store.byId(b.duty.id)).toMatchObject({ state: 'off', end_reason: 'goal_closed' })
    expect((await store.byGoal(b.goal.id)).id).toBe(b.duty.id)
    expect(await store.byId(a.duty.id)).toMatchObject({ state: 'off', end_reason: 'owner' })
  }), 120000)
})

// 第三轮复审在库上的回归用例。
describe('第三轮复审 MySQL', () => {
  databaseTest('4 gated 存进值守行：传 true 存 1，接管时不传按新会话的 false；GET duty 里带着', () => database(async pool => {
    const { duty, store } = services(pool)
    const started = await duty.start(me, { ...lead, requestId: 'g1', gated: true })
    expect((await store.byId(started.duty.id)).gated).toBe(1)
    expect((await duty.get(me)).duty.gated).toBe(true)
    await pool.query('UPDATE kb_group_goal_seats SET seen_at=? WHERE goal_id=?', [new Date(Date.now() - 2 * MINUTE), started.goal.id])
    await pool.query('UPDATE kb_group_goals SET lead_heartbeat=? WHERE id=?', [new Date(Date.now() - 2 * MINUTE), started.goal.id])
    const taken = await duty.start(me, { agent: 'claude', session: 's2', requestId: 'g2' })
    expect(taken.duty).toMatchObject({ id: started.duty.id, gated: false })
    expect((await store.byId(started.duty.id)).gated).toBe(0)
    await expect(duty.start(me, { ...lead, requestId: 'g3', gated: 'yes' })).rejects.toMatchObject({ statusCode: 400 })
  }), 120000)

  databaseTest('P2-14 老版本建出来的值守表（少了后来加的列）：迁移时补上，别的列和已有的行不动，值守能照常开', () => database(async (pool, db) => {
    for (const table of DUTY_TABLES) await pool.query('DROP TABLE ' + table)
    // 值守表最早的样子：没有 request_ids、lead_seq、lead_key_hash、gated、cap_at、cap_notified_at、
    // notified_at、follows、ack_at、capped_at
    await pool.query(`CREATE TABLE kb_duty_sessions (
      id CHAR(36) PRIMARY KEY, user_id VARCHAR(128) NOT NULL, state ENUM('starting','on','off') NOT NULL,
      agent VARCHAR(32) NOT NULL, session VARCHAR(255), request_id VARCHAR(128), goal_id CHAR(36), group_id CHAR(36),
      requested_at DATETIME(3) NOT NULL, started_at DATETIME(3), ended_at DATETIME(3), end_reason VARCHAR(32),
      broken_since DATETIME(3), broken_notified_at DATETIME(3), summary TEXT NOT NULL,
      active_user_id VARCHAR(128) GENERATED ALWAYS AS (IF(state IN ('starting','on'), user_id, NULL)) STORED,
      UNIQUE KEY uq_kb_duty_active_user(active_user_id), INDEX(user_id,requested_at), INDEX(goal_id)) ENGINE=InnoDB CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`)
    await pool.query(`CREATE TABLE kb_duty_settings (
      user_id VARCHAR(128) PRIMARY KEY, rules_json JSON NOT NULL, extra VARCHAR(2000) NOT NULL,
      watch_groups_json JSON NOT NULL, remind_minutes SMALLINT NOT NULL DEFAULT 30, confirmed_at DATETIME(3),
      updated_at DATETIME(3) NOT NULL) ENGINE=InnoDB CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`)
    await pool.query(`CREATE TABLE kb_duty_items (
      id CHAR(36) PRIMARY KEY, duty_id CHAR(36) NOT NULL, user_id VARCHAR(128) NOT NULL,
      source ENUM('dm','group') NOT NULL, source_id VARCHAR(128) NOT NULL, group_id CHAR(36), seq BIGINT,
      from_id VARCHAR(128), from_name VARCHAR(128), why VARCHAR(16), urgent TINYINT NOT NULL DEFAULT 0,
      preview VARCHAR(200), state VARCHAR(32) NOT NULL, ack_message_id VARCHAR(128), reply_message_id VARCHAR(128),
      ask TEXT, suggest TEXT, escalated_at DATETIME(3), reminded_at DATETIME(3), owner_answer TEXT,
      owner_answered_at DATETIME(3), resolved_at DATETIME(3), note TEXT, created_at DATETIME(3) NOT NULL,
      UNIQUE KEY uq_kb_duty_item(duty_id,source,source_id), INDEX(user_id,state), INDEX(user_id,created_at),
      INDEX(duty_id,state)) ENGINE=InnoDB CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`)
    await pool.query("INSERT INTO kb_duty_sessions (id,user_id,state,agent,requested_at,ended_at,end_reason,summary) VALUES (UUID(),'u1','off','claude',NOW(3),NOW(3),'owner','值守已关')")
    await pool.query("INSERT INTO kb_duty_settings (user_id,rules_json,extra,watch_groups_json,updated_at) VALUES ('u1','{}','老的补充','[]',NOW(3))")
    await migrateGroups(pool)
    await migrateGroups(pool)
    const columns = async table => (await pool.query('SHOW COLUMNS FROM ' + table))[0].map(column => column.Field)
    expect(await columns('kb_duty_sessions')).toEqual(expect.arrayContaining(['request_ids', 'lead_seq', 'lead_key_hash', 'gated', 'cap_at', 'cap_notified_at']))
    expect(await columns('kb_duty_items')).toEqual(expect.arrayContaining(['notified_at', 'follows', 'ack_at', 'capped_at']))
    expect(await tablesOf(pool, db)).toEqual(expect.arrayContaining(DUTY_TABLES))
    expect((await pool.query("SELECT summary, gated FROM kb_duty_sessions WHERE user_id='u1'"))[0]).toEqual([{ summary: '值守已关', gated: 0 }])
    expect((await pool.query("SELECT extra FROM kb_duty_settings WHERE user_id='u1'"))[0]).toEqual([{ extra: '老的补充' }])
    const { duty } = services(pool)
    const started = await duty.start(me, { ...lead, requestId: 'after-migration', gated: true })
    expect(started.duty).toMatchObject({ state: 'on', gated: true })
  }), 120000)
})
