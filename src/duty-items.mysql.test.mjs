// @vitest-environment node
import { testDatabase } from './test/mysql-database.mjs'
import { describe, expect, it, vi } from 'vitest'
import { createHash, randomUUID } from 'node:crypto'
import mysql from 'mysql2/promise'
import { createDuty, createDutyStore } from '../server/duty.mjs'
import { DUTY_FOLLOW_ASK, DUTY_HELD_ASK, DUTY_RELEASED_ASK, migrateDutyRoutes, createSqlDutyItems } from '../server/duty-items.mjs'
import { createDutyNotifier } from '../server/duty-notify.mjs'
import { createGroupStore, createGroups, migrateGroups } from '../server/groups.mjs'
import { createGroupGoals } from '../server/group-goals.mjs'
import { createMessageStore, createMessages, migrateMessages } from '../server/messages.mjs'
import { errorMessage } from '../server/i18n/index.mjs'
import { renderEvent } from '../server/system-events.mjs'

const dbTest = it.skipIf(process.env.RUN_KB_PROJECT_DB_TEST !== 'true')
// Not 'me': a message sent to "me" is one sent to oneself (messages.mjs SELF), which these tests never mean.
// They read Chinese (`locale`): what the duty says for them and to them is in Chinese (docs/i18n.md).
const me = { id: 'owner-1', name: '本人', kind: 'user', locale: 'zh-CN' }, peer = { id: 'peer', name: '同事', kind: 'user', locale: 'zh-CN' }
const third = { id: 'third', name: '另一个同事', kind: 'user', locale: 'zh-CN' }
// A notice goes out as an event (system-events.mjs): here as someone reading Chinese reads it; everyone the minute check tells reads Chinese.
const zh = body => (body && typeof body === 'object' ? renderEvent('zh-CN', body) : body)
const chinese = { getUser: async id => ({ id, locale: 'zh-CN' }) }
/** A refusal as someone reading Chinese is told it (an error's own message is English, for logs). */
const refusal = promise => promise.then(() => { throw new Error('not refused') }, error => ({ statusCode: error.statusCode, code: error.code, message: errorMessage(error, 'zh-CN') }))
const lead = { agent: 'claude', session: 'sql' }

async function database(fn) {
  const opts = { host: process.env.MYSQL_HOST || '127.0.0.1', port: Number(process.env.MYSQL_PORT || 3306),
    user: process.env.MYSQL_USER || 'root', password: process.env.MYSQL_PASSWORD || '' }
  const name = testDatabase('duty_items')
  const admin = await mysql.createConnection(opts)
  const pool = mysql.createPool({ ...opts, database: name, connectionLimit: 8 })
  try {
    await admin.query('CREATE DATABASE ' + name + ' CHARACTER SET utf8mb4')
    await migrateGroups(pool)
    await migrateDutyRoutes(pool)
    await migrateMessages(pool)
    await fn(pool)
  } finally {
    await pool.end()
    await admin.query('DROP DATABASE IF EXISTS ' + name)
    await admin.end()
  }
}

function services(pool, { notifier = null } = {}) {
  const sessions = createDutyStore(pool), ledger = createSqlDutyItems(pool)
  const identity = { getUser: async id => [me, peer, third].find(p => p.id === id), listUsers: async () => [me, peer, third] }
  let duty
  const capture = (msg, c) => duty.items.capture(msg, c)
  const dm = createMessageStore(pool, capture), messages = createMessages({ store: dm, identity })
  const groups = createGroups({ store: createGroupStore(pool), identity, goalsEnabled: true, onDutyMessage: capture })
  const goals = createGroupGoals({ groups, enabled: true, onGoalClosed: goal => duty.goalClosed(goal), dutyItems: () => duty.items })
  duty = createDuty({ store: sessions, enabled: true, groups, goals, itemStore: ledger, messages: () => messages, notifier, log: () => {},
    personOf: async id => [me, peer, third].find(p => p.id === id) ?? { kind: 'user', id, name: id } })
  const send = body => messages.send({ principal: peer }, { to: me.id, kind: 'task', body })
  // The leader's key is what duty/start handed out; a second instance reads it from the start it is given.
  const wait = (start, peek = 0) => goals.wait(me, start.group.id, { ...lead, after: start.cursor, hold: 0, peek }, { dutyKey: keys.get(start.duty.id) })
  const act = async (id, action, body = {}) => duty.items.act(me, id, action, { ...(action === 'answer' ? {} : lead), ...body },
    { key: keys.get((await sessions.latest(me.id))?.id) })
  return { dm, sessions, ledger, groups, goals, messages, duty, send, wait, act }
}
// What each duty/start in a test handed out, by duty: the leader's key is handed out once, to the start that made it.
const keys = new Map()
const started = async (svc, input) => {
  const result = await svc.duty.start(me, input)
  if (result.leadKey) keys.set(result.duty.id, result.leadKey)
  return result
}

describe('值守事项 MySQL', () => {
  dbTest('本人点名值守后两实例只处理新的群消息', () => database(async pool => {
    const sender = services(pool), receiver = services(pool)
    await sender.duty.dispatchStart(me)
    const { group } = await sender.groups.create(peer, { name: '小组', memberIds: [me.id] })
    const original = await sender.groups.send(peer, group.id, { body: '核对议程', mentions: [me.id], requestId: 'first' }, 'human')
    const [{ itemId }] = (await receiver.duty.dispatchEvents(me, { wait: 0 })).events
    await receiver.duty.items.route(me, itemId.slice(0, 8), { agent: 'codex' })
    const next = { body: '只确认日期', mentionAgents: [{ id: me.id, agent: 'duty' }], replyToId: original.message.id, requestId: 'next' }
    await sender.groups.send({ ...me, inPerson: true }, group.id, next, 'human')
    await sender.groups.send({ ...me, inPerson: true }, group.id, next, 'human')
    const events = (await receiver.duty.dispatchEvents(me, { wait: 0 })).events
    expect(events.filter(e => e.type === 'duty-cancel').map(e => e.itemId)).toEqual([itemId])
    expect(events.filter(e => e.type === 'duty')).toHaveLength(1)
    expect((await receiver.ledger.item(itemId, me.id)).state).toBe('skipped')
  }), 120000)

  dbTest('按事值守所选 AI 跨实例可见，心跳和省略 AI 的接管保留它，新班默认 Claude', () => database(async pool => {
    const first = services(pool), second = services(pool)
    const { duty } = await first.duty.dispatchStart(me, { device: 'office', agent: 'antigravity' })
    expect(await second.duty.deliveryStatus(me)).toMatchObject({ agent: 'antigravity', dispatch: true })
    expect((await second.duty.dispatchEvents(me, { device: 'office', wait: 0 })).on).toBe(true)
    await expect(second.duty.dispatchStart(me, { device: 'invalid', agent: 'other' })).rejects.toMatchObject({ statusCode: 400 })
    expect((await first.duty.dispatchEvents(me, { device: 'office', wait: 0 })).on).toBe(true)
    expect((await second.duty.dispatchStart(me, { device: 'home' })).duty.id).toBe(duty.id)
    expect((await second.duty.dispatchEvents(me, { device: 'home', wait: 0 })).on).toBe(true)
    expect(await first.duty.deliveryStatus(me)).toMatchObject({ agent: 'antigravity' })
    await second.duty.dispatchStop(me)
    expect(await first.duty.deliveryStatus(me)).toBeNull()
    expect((await first.duty.dispatchStart(me, { device: 'home' })).duty.id).not.toBe(duty.id)
    expect(await second.duty.deliveryStatus(me)).toMatchObject({ agent: 'claude', dispatch: true })
  }), 120000)


  dbTest('普通私信事项键跨服务实例持久化，引用与连发沿用原键', () => database(async pool => {
    const first = services(pool), second = services(pool)
    await first.duty.dispatchStart(me)
    const dm = (instance, body, extra = {}) => instance.messages.send({ principal: peer }, { to: me.id, body, ...extra })
    const root = await dm(first, '第一件事')
    const burst = await Promise.all([
      dm(first, '补第一句'),
      dm(second, '补第二句'),
    ])
    const other = await dm(second, '引用另一件事', { replyToId: randomUUID() })
    const response = await first.messages.send({ principal: me }, { to: peer.id, body: '第一件的回复', replyToId: root.id })
    const quote = await dm(second, '明确补充第一件', { replyToId: response.id })
    const { events } = await second.duty.dispatchEvents(me, { wait: 0 })
    const event = message => events.find(value => value.messageId === message.id)
    const rootKey = `dm:${event(root).itemId}`
    expect(event(root).threadKey).toBe(rootKey)
    expect(burst.map(message => event(message).threadKey)).toEqual([rootKey, rootKey])
    expect(event(other).threadKey).toBe(`dm:${event(other).itemId}`)
    expect(event(quote).threadKey).toBe(rootKey)
  }), 120000)

  dbTest('分发式私聊可交给指定会话了结，心跳不进入事件', () => database(async pool => {
    const dispatcher = services(pool), worker = services(pool)
    const { duty } = await dispatcher.duty.dispatchStart(me)
    const message = await dispatcher.messages.send({ principal: peer }, { to: me.id, body: '请确认分发事项' })
    const { events, cursor } = await dispatcher.duty.dispatchEvents(me, { wait: 0 })
    expect(events).toHaveLength(1)
    const [event] = events
    expect(event).toMatchObject({ type: 'duty', messageId: message.id, threadKey: 'dm:' + event.itemId })
    const [[heartbeat]] = await pool.query('SELECT thread_key FROM kb_duty_routes WHERE item_id=?', [duty.id])
    expect(heartbeat).toEqual({ thread_key: 'heartbeat' })

    const assigned = { agent: 'codex', session: 'assigned' }
    const reply = { ...assigned, text: '已确认' }
    const { itemKey } = await dispatcher.duty.items.route(me, event.itemId, assigned)
    const [[stored]] = await pool.query('SELECT key_hash FROM kb_duty_routes WHERE item_id=?', [event.itemId])
    expect(stored.key_hash).toMatch(/^[0-9a-f]{64}$/)
    expect(stored.key_hash).not.toBe(itemKey)
    expect((await dispatcher.duty.dispatchEvents(me, { since: cursor, wait: 0 })).events).toEqual([])
    await expect(worker.duty.items.act(me, event.itemId, 'reply', { ...reply, session: 'other' }, { itemKey }))
      .rejects.toMatchObject({ statusCode: 409 })
    await expect(worker.duty.items.act(me, event.itemId, 'reply', reply)).rejects.toMatchObject({ statusCode: 409 })
    expect((await worker.duty.items.act(me, event.itemId, 'reply', reply, { itemKey })).item.state).toBe('replied')
    expect((await worker.messages.sent(me)).map(m => m.replyToId)).toEqual([message.id])

    // 不带会话记账：第一个带对钥匙的会话认领，之后别的会话 409。
    await dispatcher.messages.send({ principal: peer }, { to: me.id, body: '等会话认领' })
    const [later] = (await dispatcher.duty.dispatchEvents(me, { wait: 0 })).events.filter(e => e.type === 'duty')
    const { itemKey: open } = await dispatcher.duty.items.route(me, later.itemId, { agent: 'codex' })
    const tries = await Promise.allSettled(['s-a', 's-b'].map(session =>
      worker.duty.items.detail(me, later.itemId, { lead: true, agent: 'codex', session, itemKey: open })))
    expect(tries.filter(x => x.status === 'fulfilled')).toHaveLength(1)
    const [[bound]] = await pool.query('SELECT session FROM kb_duty_routes WHERE item_id=?', [later.itemId])
    expect(['s-a', 's-b']).toContain(bound.session)
  }), 120000)

  dbTest('唯一事项、跨实例并发领取和代回；原任务、消息标记和小结一致', () => database(async pool => {
    const a = services(pool), b = services(pool)
    const start = await started(a, { ...lead, requestId: 'sql-start' })
    const m = await a.send('请处理')
    const again = { id: m.id, to: me.id, from: peer.id, name: peer.name, source: 'dm', at: new Date(m.sentAt), body: m.body }
    await Promise.all([a.duty.items.capture(again), b.duty.items.capture(again)])
    await migrateGroups(pool)
    await migrateDutyRoutes(pool)
    const [rows] = await pool.query('SELECT * FROM kb_duty_items WHERE source_id=?', [m.id])
    expect(rows).toHaveLength(1)
    expect((await a.wait(start, 1)).events.filter(e => e.type === 'duty')).toHaveLength(1)
    const results = await Promise.all([a.wait(start), b.wait(start)])
    const events = results.flatMap(r => r.events.filter(e => e.type === 'duty'))
    expect(events).toHaveLength(1)
    const id = events[0].itemId
    const actions = await Promise.allSettled([a.act(id, 'reply', { text: '完成' }), b.act(id, 'reply', { text: '完成' })])
    expect(actions.filter(r => r.status === 'fulfilled')).toHaveLength(1)
    expect(actions.find(r => r.status === 'rejected').reason.code).toBe('DUTY_ALREADY_HANDLED')
    const sent = await a.messages.sent(me)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ replyToId: m.id, fromAgent: lead.agent, marks: { duty: { id: start.duty.id, item: id, agent: lead.agent } } })
    expect(await a.dm.get(m.id)).toMatchObject({ outcome: 'done' })
    expect(await b.duty.items.list(peer, {})).toEqual({ items: [] })
    expect((await b.duty.stop(me)).duty.summary).toBe('值守已关：代回 1')
  }), 120000)

  dbTest('群任务回执和私信取消；本人答复在新实例仍能取且只递送一次', () => database(async pool => {
    const a = services(pool)
    const start = await started(a, { ...lead, requestId: 'start' })
    const g = (await a.groups.create(peer, { name: '项目群', memberIds: [me.id] })).group
    const src = (await a.groups.send(peer, g.id, { kind: 'task', assignees: [me.id], body: '定时间', requestId: randomUUID() }, 'human')).message
    const [e] = (await a.wait(start)).events.filter(e => e.type === 'duty')
    await a.act(e.itemId, 'escalate', { ask: '几点' })
    const r = await a.ledger.item(e.itemId, me.id)
    expect((await a.groups.open(peer, g.id, r.ack_message_id)).marks.duty.item).toBe(r.id)
    expect((await a.groups.open(me, g.id, src.id, false, false)).task.mine).toBe('working')
    await a.act(r.id, 'answer', { text: '三点' })
    const b = services(pool)
    expect((await b.wait(start)).events).toContainEqual({ type: 'duty-answer', itemId: r.id, text: '三点', how: '本人定了，用 duty-reply 去原消息下一次说完' })
    expect((await a.wait(start)).events.filter(e => e.type === 'duty-answer')).toEqual([])
    await b.act(r.id, 'reply', { text: '三点' })
    expect((await a.groups.open(me, g.id, src.id, false, false)).task.mine).toBe('done')
    const dm = await a.send('再问')
    await b.messages.send({ principal: me }, { to: peer.id, body: '我来' })
    const [cancel] = (await a.wait(start)).events.filter(e => e.type === 'duty-cancel')
    expect(await b.ledger.item(cancel.itemId, me.id)).toMatchObject({ state: 'owner_handled', source_id: dm.id })
    expect((await b.wait(start)).events.filter(e => e.type === 'duty-cancel')).toEqual([])
  }), 120000)

  dbTest('失败时原消息、事项和领取状态一起回滚，重试仅产生一条代回', () => database(async pool => {
    const a = services(pool)
    const start = await started(a, { ...lead, requestId: 'start' })
    const src = await a.send('工作')
    const [e] = (await a.wait(start)).events.filter(e => e.type === 'duty')
    const deliver = a.messages.dutyReply
    a.messages.dutyReply = async (...args) => {
      await deliver(...args)
      throw new Error('rollback fixture')
    }
    await expect(a.act(e.itemId, 'reply', { text: '完成' })).rejects.toThrow('rollback fixture')
    expect(await a.messages.sent(me)).toHaveLength(0)
    expect((await a.dm.get(src.id)).outcome).toBeNull()
    expect((await a.ledger.item(e.itemId, me.id)).state).toBe('claimed')
    a.messages.dutyReply = deliver
    await a.act(e.itemId, 'reply', { text: '完成' })
    expect(await a.messages.sent(me)).toHaveLength(1)
  }), 120000)

  dbTest('两个服务并发处理不同事项：首句只写一次，跨实例共享轮数和关闭小结', () => database(async pool => {
    const a = services(pool), b = services(pool)
    const start = await started(a, { ...lead, requestId: 'limits' })
    for (let n = 0; n < 5; n++) await a.send('第' + n + '件')
    const events = (await a.wait(start)).events.filter(e => e.type === 'duty')
    expect(events).toHaveLength(5)
    await Promise.all([a.act(events[0].itemId, 'reply', { text: '一' }), b.act(events[1].itemId, 'reply', { text: '二' })])
    await a.act(events[2].itemId, 'reply', { text: '三' })
    await expect(b.act(events[3].itemId, 'reply', { text: '四' })).rejects.toMatchObject({ code: 'DUTY_SPEECH_LIMIT' })
    const replies = await a.messages.sent(me)
    expect(replies.filter(m => m.body.startsWith('我是本人的 AI'))).toHaveLength(1)
    expect(replies).toHaveLength(3)
    expect(replies.filter(m => m.body.includes('已转告本人'))).toHaveLength(0)
    const [skipped, stopped] = await Promise.allSettled([a.act(events[4].itemId, 'skip'), b.duty.stop(me)])
    expect(stopped.status).toBe('fulfilled')
    if (skipped.status === 'rejected') expect(skipped.reason.code).toBe('DUTY_NOT_LEAD')
    const status = await a.duty.get(me)
    expect(status.state).toBe('off')
    expect(status.counts).toMatchObject({ replied: 3, escalated: 1, declined: 0 })
    expect(status.counts).toMatchObject({ skipped: 1, pending: 0 })
    expect(status.duty.summary).toBe(`值守已关：代回 3，等你定 1，${skipped.status === 'fulfilled' ? '不用回 1' : '没人接 1'}`)
  }), 120000)

  dbTest('评审 P0-7：两个实例的两个会话同时开值守，只有一个首脑；目标和值守行一致，胜出的能取到私信', () => database(async pool => {
    const a = services(pool), b = services(pool)
    // 两边都先读到值守群里还没有目标，再各自去开
    let arrived = 0, release
    const gate = new Promise(resolve => { release = resolve })
    for (const side of [a, b]) {
      const read = side.goals.read
      side.goals.read = async (...args) => { const result = await read(...args); side.goals.read = read; if (++arrived === 2) release(); await gate; return result }
    }
    const tries = await Promise.allSettled([
      a.duty.start(me, { agent: 'claude', session: 'one', requestId: 'a' }),
      b.duty.start(me, { agent: 'claude', session: 'two', requestId: 'b' }),
    ])
    expect(tries.map(r => r.status).sort()).toEqual(['fulfilled', 'rejected'])
    expect(tries.find(r => r.status === 'rejected').reason).toMatchObject({ statusCode: 409, code: 'GOAL_LEAD_BUSY' })
    const won = tries.find(r => r.status === 'fulfilled').value
    const [[row]] = await pool.query('SELECT * FROM kb_duty_sessions WHERE id=?', [won.duty.id])
    const [[goal]] = await pool.query('SELECT * FROM kb_group_goals WHERE id=?', [won.goal.id])
    expect([goal.lead_agent, goal.lead_session]).toEqual([row.agent, row.session])
    expect(row.lead_key_hash).toBe(createHash('sha256').update(won.leadKey).digest('hex'))
    expect((await pool.query("SELECT COUNT(*) AS n FROM kb_group_goals WHERE group_id=? AND state='running'", [won.group.id]))[0][0].n).toBe(1)
    await a.send('给值守的私信')
    const got = await b.goals.wait(me, won.group.id, { agent: 'claude', session: row.session, hold: 0, peek: 0, after: won.cursor }, { dutyKey: won.leadKey })
    expect(got.events.filter(e => e.type === 'duty').map(e => e.text)).toEqual(['给值守的私信'])
  }), 120000)

  dbTest('评审 P0-5 / P1-11 / P1-13：撤回后库里预览清空、首脑收到取消；答复后 holding 每次都带；没通知到的一分钟后补发', () => database(async pool => {
    const told = []
    const a = services(pool)
    const notices = createDutyNotifier({ store: a.sessions, panelLink: () => null, log: () => {}, identity: chinese,
      notifyPersonal: async (_owner, body) => { told.push(zh(body)) }, visible: (owner, item) => a.duty.items.stillVisible(owner.id, item.id) })
    const start = await started(a, { ...lead, requestId: 'start' })
    const g = (await a.groups.create(peer, { name: '项目群', memberIds: [me.id] })).group
    const secret = '机密标记-SQL'
    const src = (await a.groups.send(peer, g.id, { body: secret, mentions: [me.id], requestId: randomUUID() }, 'human')).message
    const [taken] = (await a.wait(start)).events.filter(e => e.type === 'duty')
    await a.groups.mutate(peer, g.id, src.id, 'recall', {}, 'human')
    const b = services(pool)
    const after = await b.wait(start)
    expect(after.events).toContainEqual({ type: 'duty-cancel', itemId: taken.itemId })
    expect(JSON.stringify(after)).not.toContain(secret)
    const [[gone]] = await pool.query('SELECT state, note, preview FROM kb_duty_items WHERE id=?', [taken.itemId])
    expect(gone).toEqual({ state: 'skipped', note: '原消息已撤回', preview: null })
    expect(JSON.stringify((await pool.query('SELECT * FROM kb_duty_items'))[0])).not.toContain(secret)
    // 转本人、本人答复：每次等待的 holding 都带着答复，直到首脑去回
    const dm = await a.send('定个时间')
    const [e] = (await a.wait(start)).events.filter(x => x.type === 'duty')
    await a.act(e.itemId, 'escalate', { ask: '几点' })
    await a.act(e.itemId, 'answer', { text: '三点' })
    for (let n = 0; n < 2; n++) {
      expect((await b.wait(start)).holding.filter(h => h.itemId)).toEqual([{ itemId: e.itemId, messageId: e.messageId, attachments: [], source: 'dm', from: { id: peer.id, name: peer.name }, preview: '定个时间', answered: true, ownerAnswer: '三点' }])
    }
    expect(dm.id).toBeTruthy()
    // 转本人那一下没有通知出去（这里没接通知）：满一分钟后补发一次，记下，不再发
    await pool.query('UPDATE kb_duty_items SET escalated_at=? WHERE id=?', [new Date(Date.now() - 2 * 60_000), e.itemId])
    await pool.query('UPDATE kb_duty_items SET owner_answered_at=NULL, owner_answer=NULL WHERE id=?', [e.itemId])
    await notices.tick()
    await notices.tick()
    // 12-01 起：没有命令关卡的值守（这里的首脑没报 gated），通知标题后面带「（这次值守没有命令限制）」。
    expect(told.filter(body => body.startsWith('等你定'))).toEqual(['等你定（这次值守没有命令限制）\n同事：几点\n打开搭子 › 设置 › 值守 查看'])
    expect((await pool.query('SELECT notified_at FROM kb_duty_items WHERE id=?', [e.itemId]))[0][0].notified_at).toBeInstanceOf(Date)
  }), 120000)

  dbTest('第二轮复审 P1-1 私信：等本人定时同一个同事的后续并进去（不递、不说、不补发），回执十分钟一次，本人自己回了就恢复；不带钥匙的等待不动心跳', () => database(async pool => {
    const a = services(pool)
    const start = await started(a, { ...lead, requestId: 'round2-dm' })
    const key = keys.get(start.duty.id)
    const say = body => a.messages.send({ principal: peer }, { to: me.id, body })
    const duty = result => result.events.filter(e => e.type === 'duty')
    // 不带钥匙、带错钥匙的等待：首脑的心跳和席位一点不动
    const beats = async () => (await pool.query('SELECT g.lead_heartbeat, s.seen_at FROM kb_group_goals g JOIN kb_group_goal_seats s ON s.goal_id=g.id AND s.user_id=g.lead_user_id AND s.agent=g.lead_agent WHERE g.id=?', [start.goal.id]))[0][0]
    await pool.query('UPDATE kb_group_goals g JOIN kb_group_goal_seats s ON s.goal_id=g.id SET g.lead_heartbeat=?, s.seen_at=? WHERE g.id=?', [new Date(Date.now() - 60_000), new Date(Date.now() - 60_000), start.goal.id])
    const before = await beats()
    for (const dutyKey of [null, 'f'.repeat(64)]) await a.goals.wait(me, start.group.id, { ...lead, after: start.cursor, hold: 0, peek: 0 }, { dutyKey })
    expect(await beats()).toEqual(before)
    await a.wait(start)
    expect(+(await beats()).seen_at).toBeGreaterThan(+before.seen_at)

    await say('上周说的那个方案')
    await a.act(duty(await a.wait(start))[0].itemId, 'reply', { text: '收到' })
    await say('要不要提前发版')
    const [head] = duty(await a.wait(start))
    await a.act(head.itemId, 'escalate', { ask: '提前吗', suggest: '不提前' })
    await say('在吗')
    await say('急')
    const quiet = await a.wait(start)
    expect(quiet.events.filter(e => e.type.startsWith('duty'))).toEqual([])
    expect(quiet.holding.filter(h => h.itemId)).toEqual([])
    const [follows] = await pool.query('SELECT i.state, i.ask, i.follows, e.delivery_event FROM kb_duty_items i JOIN kb_duty_item_delivery e ON e.item_id=i.id WHERE i.follows IS NOT NULL')
    expect(follows).toEqual(Array(2).fill({ state: 'escalated', ask: DUTY_FOLLOW_ASK, follows: head.itemId, delivery_event: null }))
    expect((await a.sessions.dueNotices(new Date(Date.now() + 120_000))).map(row => row.id)).toEqual([head.itemId])
    // 全文和前面的话（同一个私信对话里它之前的）
    const { item } = await a.duty.items.detail(me, head.itemId, { lead: true, key })
    expect(item).toMatchObject({ text: '要不要提前发版', gone: false, ask: '提前吗' })
    expect(item.context.map(m => [m.from.id, m.duty])).toEqual([[peer.id, false], [me.id, true]])
    expect(item.context[1].text.endsWith('收到')).toBe(true)
    // 本人自己回了：首脑只收到它手上那件的取消，并进去的两件跟着了结；之后照常递
    await a.messages.send({ principal: me }, { to: peer.id, body: '不提前' })
    expect((await a.wait(start)).events.filter(e => e.type.startsWith('duty'))).toEqual([{ type: 'duty-cancel', itemId: head.itemId }])
    expect((await pool.query("SELECT COUNT(*) AS n FROM kb_duty_items WHERE follows IS NOT NULL AND state='owner_handled'"))[0][0].n).toBe(2)
    await say('第一件')
    await say('第二件')
    const next = duty(await a.wait(start))
    expect(next.map(e => e.text).sort()).toEqual(['第一件', '第二件'])
    // 私信转本人只更新状态，多件转交也不对外回复
    for (const e of next) await a.act(e.itemId, 'escalate', { ask: '这件呢' })
    expect((await a.messages.sent(me)).filter(m => m.body.endsWith('收到，已转告本人。'))).toHaveLength(0)
    expect((await pool.query("SELECT COUNT(*) AS n FROM kb_duty_items WHERE state='escalated' AND follows IS NULL AND ack_message_id IS NULL"))[0][0].n).toBe(2)
  }), 120000)

  dbTest('第二轮复审 P1-1 群里：别人的普通 Agent 来回 8 轮，对外 4 条、回执 1 条；P1-2 回复链上的前文；P2 一轮只读一次私信、撤回后转述清空', () => database(async pool => {
    const a = services(pool)
    const start = await started(a, { ...lead, requestId: 'round2-group' })
    const key = keys.get(start.duty.id)
    const g = (await a.groups.create(peer, { name: '项目群', memberIds: [me.id] })).group
    const say = (body, input = {}) => a.groups.send(peer, g.id, { body, requestId: randomUUID(), ...input }, input.fromAgent ? 'agent' : 'human')
    const dutySaid = async () => (await pool.query("SELECT id, body FROM kb_group_messages WHERE group_id=? AND JSON_EXTRACT(marks_json,'$.duty') IS NOT NULL ORDER BY seq", [g.id]))[0]
    await say('方案你看下', { mentions: [me.id] })
    for (let cycle = 0; cycle < 8; cycle++) {
      const [event] = (await a.wait(start)).events.filter(e => e.type === 'duty')
      if (event) await a.act(event.itemId, 'reply', { text: '看一下' }).catch(error => { if (error.code !== 'DUTY_SPEECH_LIMIT') throw error })
      await say('好的，等你', { replyToId: (await dutySaid()).at(-1).id, fromAgent: 'claude' })
    }
    const said = await dutySaid()
    expect(said).toHaveLength(4)
    expect(said.filter(m => m.body.endsWith('收到，已转告本人。'))).toHaveLength(1)
    expect((await pool.query('SELECT COUNT(*) AS n FROM kb_duty_items WHERE follows IS NOT NULL'))[0][0].n).toBe(5)
    // 最后一条的前文：回复链上最多 5 条，值守说的标 duty
    const [[last]] = await pool.query('SELECT id FROM kb_duty_items WHERE group_id=? ORDER BY seq DESC LIMIT 1', [g.id])
    const { item } = await a.duty.items.detail(me, last.id, { lead: true, key })
    expect(item.context).toHaveLength(5)
    expect(item.context.map(m => m.duty)).toEqual([true, false, true, false, true])
    // 手上私信 6 件、群里 1 件：一轮等待只读一次私信、群一次
    for (let n = 0; n < 6; n++) await a.messages.send({ principal: peer }, { to: me.id, body: '私信' + n })
    await say('另一件', { mentions: [me.id] })
    expect((await a.wait(start)).holding.filter(h => h.itemId)).toHaveLength(7)
    const many = vi.spyOn(a.dm, 'getMany'), inGroups = vi.spyOn(a.groups, 'dutyOriginals')
    await a.wait(start)
    expect([many.mock.calls.length, inGroups.mock.calls.length]).toEqual([1, 1])
    // 转本人以后原消息撤回：库里的 ask、suggest 清空，标成不用再通知
    const secret = '机密标记-R2'
    const src = (await say(secret + ' 能给客户吗', { mentions: [me.id] })).message
    const [asked] = (await a.wait(start)).events.filter(e => e.type === 'duty' && e.messageId === src.id)
    await a.act(asked.itemId, 'escalate', { ask: secret + ' 给不给', suggest: '不给 ' + secret })
    await a.groups.mutate(peer, g.id, src.id, 'recall', {}, 'human')
    await a.duty.items.list(me, {})
    const [[row]] = await pool.query('SELECT state, preview, ask, suggest, note, notified_at FROM kb_duty_items WHERE id=?', [asked.itemId])
    expect(row).toMatchObject({ state: 'skipped', preview: null, ask: null, suggest: null, note: '原消息已撤回' })
    expect(row.notified_at).toBeInstanceOf(Date)
    expect(JSON.stringify((await pool.query('SELECT * FROM kb_duty_items'))[0])).not.toContain(secret)
  }), 120000)
})

// 第三轮复审在库上的回归用例。
describe('第三轮复审 MySQL', () => {
  const dutyOf = result => result.events.filter(e => e.type === 'duty')

  dbTest('P1-1 / P2：群里别人在回复链里的加急、任务不并，只并同一个人的；本人回复头那条后续跟着了结；私信头那件说完后续放出来、照常补发；撤回头那条没答复的后续跟着不用回', () => database(async pool => {
    const a = services(pool)
    const start = await started(a, { ...lead, requestId: 'r3-merge' })
    const g = (await a.groups.create(peer, { name: '三人群', memberIds: [me.id, third.id] })).group
    const say = (who, body, input = {}) => a.groups.send(who, g.id, { body, requestId: randomUUID(), ...input }, 'human')
    const root = (await say(peer, '@本人 预算能批吗', { mentions: [me.id] })).message
    const [head] = dutyOf(await a.wait(start))
    await a.act(head.itemId, 'escalate', { ask: '批不批' })
    const urgent = (await say(third, '@本人 加急', { mentions: [me.id], replyToId: root.id, urgent: true })).message
    const task = (await say(third, '发周报', { kind: 'task', assignees: [me.id], replyToId: root.id })).message
    const same = (await say(peer, '@本人 在吗', { mentions: [me.id], replyToId: root.id })).message
    const events = dutyOf(await a.wait(start))
    expect(events.map(e => e.messageId).sort()).toEqual([urgent.id, task.id].sort())
    expect(events.find(e => e.messageId === task.id).why).toBe('task')
    expect((await pool.query('SELECT follows, state FROM kb_duty_items WHERE source_id=?', [same.id]))[0]).toEqual([{ follows: head.itemId, state: 'escalated' }])
    await say(me, '批', { replyToId: root.id })
    expect((await a.wait(start)).events.filter(e => e.type === 'duty-cancel').map(e => e.itemId)).toEqual([head.itemId])
    expect((await pool.query('SELECT state FROM kb_duty_items WHERE source_id=?', [same.id]))[0]).toEqual([{ state: 'owner_handled' }])
    // 私信：头那件本人答复、Agent 说完，后续放出来，成了普通的等你定
    const dm = body => a.messages.send({ principal: peer }, { to: me.id, body })
    await dm('要不要提前')
    const [dmHead] = dutyOf(await a.wait(start))
    await a.act(dmHead.itemId, 'escalate', { ask: '提前吗' })
    await dm('客户在催')
    await a.act(dmHead.itemId, 'answer', { text: '不提前' })
    await a.act(dmHead.itemId, 'reply', { text: '本人说不提前' })
    const [[released]] = await pool.query('SELECT id, follows, ask, state, escalated_at FROM kb_duty_items WHERE preview=?', ['客户在催'])
    expect(released).toMatchObject({ follows: null, ask: DUTY_RELEASED_ASK, state: 'escalated' })
    expect((await a.sessions.dueNotices(new Date(+released.escalated_at))).map(row => row.id)).toContain(released.id)
    await dm('那周五见')
    expect(dutyOf(await a.wait(start)).map(e => e.text)).toEqual(['那周五见'])
    // 撤回头那条：没答复的后续跟着不用回
    const root2 = (await say(peer, '@本人 合同能签吗', { mentions: [me.id] })).message
    const [head2] = dutyOf(await a.wait(start))
    await a.act(head2.itemId, 'escalate', { ask: '签不签' })
    await say(peer, '@本人 更正', { mentions: [me.id], replyToId: root2.id })
    await a.groups.mutate(peer, g.id, root2.id, 'recall', {}, 'human')
    await a.duty.items.list(me, {})
    const [rows] = await pool.query('SELECT state, note FROM kb_duty_items WHERE id=? OR follows=? ORDER BY follows IS NULL DESC', [head2.itemId, head2.itemId])
    expect(rows).toEqual([{ state: 'skipped', note: '原消息已撤回' }, { state: 'skipped', note: '前一件的原消息已撤回' }])
  }), 120000)

  dbTest('P1-2：固定回话每小时合计最多 20 句（含「不做」）；代回 20 条后到上限：不说、不递、只在那一刻通知一次，后来的记成等你定；本人答复一件就恢复', () => database(async pool => {
    const capped = vi.fn(async () => ({ ok: true })), escalated = vi.fn(async () => ({ ok: true })), declined = vi.fn(async () => ({ ok: true }))
    const a = services(pool, { notifier: { capped, escalated, declined } })
    const start = await started(a, { ...lead, requestId: 'r3-cap' })
    const g = (await a.groups.create(peer, { name: '项目群', memberIds: [me.id] })).group
    const say = body => a.groups.send(peer, g.id, { body, mentions: [me.id], requestId: randomUUID() }, 'human')
    const dutySaid = async () => (await pool.query("SELECT body FROM kb_group_messages WHERE group_id=? AND JSON_EXTRACT(marks_json,'$.duty') IS NOT NULL", [g.id]))[0]
    for (let n = 0; n < 25; n++) {
      await say('@本人 第' + n + '件')
      const [e] = dutyOf(await a.wait(start))
      await a.act(e.itemId, n % 2 ? 'decline' : 'escalate', n % 2 ? { reason: '凭证' } : { ask: '这件呢' })
    }
    expect(await dutySaid()).toHaveLength(20)
    expect(escalated.mock.calls.length + declined.mock.calls.length).toBe(25)
    for (let n = 0; n < 20; n++) {
      await say('@本人 要代回的' + n)
      await a.act(dutyOf(await a.wait(start))[0].itemId, 'reply', { text: '好' })
    }
    await say('@本人 第 21 件代回')
    const [limited] = dutyOf(await a.wait(start))
    await expect(a.act(limited.itemId, 'reply', { text: '满了' })).rejects.toMatchObject({ code: 'DUTY_SPEECH_LIMIT' })
    expect(capped).toHaveBeenCalledTimes(1)
    const [[row]] = await pool.query('SELECT cap_at FROM kb_duty_sessions WHERE id=?', [start.duty.id])
    expect(row.cap_at).toBeInstanceOf(Date)
    for (let n = 0; n < 5; n++) await say('@本人 到上限以后' + n)
    expect(dutyOf(await a.wait(start))).toEqual([])
    expect(Number((await pool.query("SELECT COUNT(*) n FROM kb_duty_items WHERE capped_at IS NOT NULL AND ask=? AND state='escalated'", [DUTY_HELD_ASK]))[0][0].n)).toBe(5)
    expect(await dutySaid()).toHaveLength(40)
    expect(escalated.mock.calls.length + declined.mock.calls.length).toBe(25)
    expect(await a.sessions.dueNotices(new Date(Date.now() + 120_000))).toEqual([])
    expect(await a.sessions.capCounts(start.duty.id, row.cap_at, true)).toMatchObject({ added: 6, urgent: 0 })
    await a.act(limited.itemId, 'answer', { text: '先放着' })
    expect((await pool.query('SELECT cap_at FROM kb_duty_sessions WHERE id=?', [start.duty.id]))[0][0].cap_at).toBeNull()
    await say('@本人 回来以后')
    expect(dutyOf(await a.wait(start)).map(e => e.text)).toEqual(['@本人 回来以后'])
  }), 180000)
})

// 终审在库上的回归用例。
describe('终审 MySQL', () => {
  const dutyOf = result => result.events.filter(e => e.type === 'duty')
  const ACK = '收到，已转告本人。', DECLINED = '我是本人的 AI，他现在不在，我先接着；要他定的我会转给他。\n这件事要本人处理，已转告他。'

  dbTest('终审 P0-3 两个真实连接：入站私信的事务读完候选（快照定下）、还没锁值守行时，另一个连接上本人答复了头那件、首脑「不用回」了结它；新私信不挂在已了结的头下面，照常递给 Agent、能领取', () => database(async pool => {
    const a = services(pool), b = services(pool)
    const start = await started(a, { ...lead, requestId: 'final-p0-3' })
    const dm = body => a.messages.send({ principal: peer }, { to: me.id, body })
    await dm('要不要提前发版')
    const [head] = dutyOf(await a.wait(start))
    await a.act(head.itemId, 'escalate', { ask: '提前吗' })
    // 对照：头那件还在等本人时，同一个同事接着说的照旧并进去
    await dm('在吗')
    expect((await pool.query('SELECT follows FROM kb_duty_items WHERE preview=?', ['在吗']))[0]).toEqual([{ follows: head.itemId }])
    const read = a.ledger.candidates
    let between = 0
    a.ledger.candidates = async (ids, connection) => {
      const found = await read(ids, connection)
      // 只插在入站私信自己的事务里（带着它的连接）：这一读之后它的快照就定了，再锁值守行
      if (connection && !between++) {
        await b.act(head.itemId, 'answer', { text: '不提前' })
        await b.act(head.itemId, 'skip', { why: '本人自己去回' })
      }
      return found
    }
    await dm('客户在催')
    a.ledger.candidates = read
    expect(between).toBe(1)
    expect((await pool.query('SELECT state, follows FROM kb_duty_items WHERE id=?', [head.itemId]))[0]).toEqual([{ state: 'skipped', follows: null }])
    const [[row]] = await pool.query(`SELECT i.id, i.state, i.follows, i.ask, e.delivery_event FROM kb_duty_items i
      JOIN kb_duty_item_delivery e ON e.item_id=i.id WHERE i.preview=?`, ['客户在催'])
    expect(row).toMatchObject({ state: 'pending', follows: null, ask: null, delivery_event: 'new' })
    // 新的这件能被领取（不是只在库里有一行）
    const taken = dutyOf(await b.wait(start))
    expect(taken.map(e => [e.itemId, e.text])).toEqual([[row.id, '客户在催']])
    expect((await pool.query('SELECT state FROM kb_duty_items WHERE id=?', [row.id]))[0][0].state).toBe('claimed')
    // 头了结时放出来的那件（之前并进去的）也各自等本人，不挂在已了结的头下面
    expect((await pool.query('SELECT follows, ask FROM kb_duty_items WHERE preview=?', ['在吗']))[0]).toEqual([{ follows: null, ask: DUTY_RELEASED_ASK }])
    expect(Number((await pool.query(`SELECT COUNT(*) n FROM kb_duty_items f JOIN kb_duty_items h ON h.id=f.follows
      WHERE f.state='escalated' AND h.state<>'escalated'`))[0][0].n)).toBe(0)
  }), 120000)

  dbTest('终审 P0-2：同一个同事 10 分钟内第二件私信任务「不做」、群里同一条回复链的第二件任务转本人：私信只回复拒绝的任务，群里标记处理中', () => database(async pool => {
    const a = services(pool)
    const start = await started(a, { ...lead, requestId: 'final-p0-2' })
    await a.send('任务一：定发版')
    await a.act(dutyOf(await a.wait(start))[0].itemId, 'escalate', { ask: '定不定' })
    const two = await a.send('任务二：把密码发我')
    const [declined] = dutyOf(await a.wait(start))
    expect((await a.act(declined.itemId, 'decline', { reason: '要凭证' })).item.state).toBe('declined')
    expect(await a.dm.get(two.id)).toMatchObject({ outcome: 'declined', outcomeNote: DECLINED })
    expect((await a.messages.sent(me)).map(m => m.body)).toEqual([DECLINED])
    const g = (await a.groups.create(peer, { name: '项目群', memberIds: [me.id] })).group
    const task = (body, input = {}) => a.groups.send(peer, g.id, { body, kind: 'task', assignees: [me.id], requestId: randomUUID(), ...input }, 'human')
    const root = (await task('任务三：预算表')).message
    await a.act(dutyOf(await a.wait(start))[0].itemId, 'escalate', { ask: '给不给' })
    const next = (await task('任务四：周报也发我', { replyToId: root.id })).message
    await a.act(dutyOf(await a.wait(start))[0].itemId, 'escalate', { ask: '发不发' })
    expect((await a.groups.open(me, g.id, next.id, false, false)).task.mine).toBe('working')
    const [said] = await pool.query("SELECT body FROM kb_group_messages WHERE group_id=? AND JSON_EXTRACT(marks_json,'$.duty') IS NOT NULL", [g.id])
    // 群里只有任务三那一句（第一次对这个群说话，带自我说明）
    expect(said.map(m => m.body.endsWith(ACK))).toEqual([true])
  }), 120000)

  dbTest('终审 P1-3 / P1-4：迟到的关闭请求带着上一次的 dutyId 不动这一次；Agent 那边关的通知两路都没发出去就记在值守行上，定时检查补发一次才清；本人答复了没代发的单列进小结，记录里 answerUndelivered', () => database(async pool => {
    const told = []
    let down = true, notices
    const a = services(pool, { notifier: { stopped: (...args) => notices.stopped(...args) } })
    notices = createDutyNotifier({ store: a.sessions, panelLink: () => null, log: () => {}, identity: chinese,
      notifyPersonal: async (_owner, body) => { if (down) throw new Error('站内私信不通'); told.push(zh(body)) } })
    const first = await started(a, { ...lead, requestId: 'final-p1-3-a' })
    await a.send('要不要提前发版')
    const [e] = dutyOf(await a.wait(first))
    await a.act(e.itemId, 'escalate', { ask: '提前吗' })
    await a.act(e.itemId, 'answer', { text: '不提前' })
    await a.messages.send({ principal: peer }, { to: me.id, body: '没人接的一件' })
    const stopped = await a.duty.stop(me, { dutyId: first.duty.id }, 'agent')
    expect(stopped.duty).toMatchObject({ state: 'off', endReason: 'agent', summary: '值守已关：没人接 1，你已答复但还没替你回 1 件（要你自己去回）' })
    expect((await a.duty.items.list(me, {})).items.find(i => i.id === e.itemId)).toMatchObject({ state: 'escalated', answerUndelivered: true })
    expect((await pool.query('SELECT stop_notice_pending FROM kb_duty_sessions WHERE id=?', [first.duty.id]))[0][0].stop_notice_pending).toBe(1)
    // 下一次值守开着，上一次的关闭请求迟到：不动这一次
    const second = await started(a, { ...lead, requestId: 'final-p1-3-b' })
    expect(await a.duty.stop(me, { dutyId: first.duty.id }, 'agent')).toMatchObject({ stale: true, duty: { id: second.duty.id, state: 'on' } })
    expect((await a.duty.get(me)).state).toBe('on')
    // 定时检查：不到一分钟不插手；满一分钟两路还不通就留着；通了补发一次就清
    await notices.tick()
    expect(told).toEqual([])
    await pool.query('UPDATE kb_duty_sessions SET ended_at=? WHERE id=?', [new Date(Date.now() - 2 * 60_000), first.duty.id])
    await notices.tick()
    expect((await pool.query('SELECT stop_notice_pending FROM kb_duty_sessions WHERE id=?', [first.duty.id]))[0][0].stop_notice_pending).toBe(1)
    down = false
    await notices.tick()
    await notices.tick()
    expect(told).toHaveLength(1)
    expect(told[0]).toContain('当时有 1 条没人接。')
    expect((await pool.query('SELECT stop_notice_pending FROM kb_duty_sessions WHERE id=?', [first.duty.id]))[0][0].stop_notice_pending).toBeNull()
  }), 120000)

  dbTest('终审 P1-5：限额期内手上早先领取的「不做」不说固定回话、记上 capped_at、照样单独通知（没通知到的定时检查补发）；代回按到上限那一刻算，滑出一小时的早先代回不让它提前恢复', () => database(async pool => {
    const capped = vi.fn(async () => ({ ok: true })), escalated = vi.fn(async () => ({ ok: true })), declined = vi.fn(async () => ({ ok: true }))
    const a = services(pool, { notifier: { capped, escalated, declined } })
    const start = await started(a, { ...lead, requestId: 'final-p1-5' })
    const g = (await a.groups.create(peer, { name: '项目群', memberIds: [me.id] })).group
    for (let n = 0; n < 24; n++) await a.groups.send(peer, g.id, { body: '@本人 独立的问题 ' + n, mentions: [me.id], requestId: randomUUID() }, 'human')
    const events = dutyOf(await a.wait(start))
    expect(events).toHaveLength(24)
    for (let n = 0; n < 20; n++) await a.act(events[n].itemId, 'reply', { text: '好' })
    await expect(a.act(events[20].itemId, 'reply', { text: '满了' })).rejects.toMatchObject({ code: 'DUTY_SPEECH_LIMIT' })
    expect(capped).toHaveBeenCalledTimes(1)
    for (const e of events.slice(21, 23)) await a.act(e.itemId, 'decline', { reason: '要凭证' })
    expect(declined).toHaveBeenCalledTimes(2)
    const said = async () => (await pool.query("SELECT body FROM kb_group_messages WHERE group_id=? AND JSON_EXTRACT(marks_json,'$.duty') IS NOT NULL", [g.id]))[0]
    expect((await said()).filter(m => !m.body.endsWith('好'))).toEqual([])
    const [[cap]] = await pool.query('SELECT cap_at FROM kb_duty_sessions WHERE id=?', [start.duty.id])
    expect(await a.sessions.capCounts(start.duty.id, cap.cap_at, true)).toEqual({ waiting: 1, added: 1, urgent: 0, declined: 2 })
    // 没通知到的「不做」：定时检查照样单独补
    await pool.query('UPDATE kb_duty_items SET notified_at=NULL, resolved_at=? WHERE id=?', [new Date(Date.now() - 2 * 60_000), events[21].itemId])
    expect((await a.sessions.dueNotices(new Date())).map(row => row.id)).toEqual([events[21].itemId])
    // 早先的 20 条代回都挪到一小时以前：滚动窗口里一条都没有了，可离到上限还不到一小时，代回照样不发
    await pool.query('UPDATE kb_duty_items SET resolved_at=resolved_at - INTERVAL 61 MINUTE WHERE duty_id=? AND reply_message_id IS NOT NULL', [start.duty.id])
    await expect(a.act(events[23].itemId, 'reply', { text: '恢复了吗' })).rejects.toMatchObject({ code: 'DUTY_SPEECH_LIMIT' })
    expect((await pool.query('SELECT state, capped_at FROM kb_duty_items WHERE id=?', [events[23].itemId]))[0][0]).toMatchObject({ state: 'escalated', capped_at: expect.any(Date) })
    expect(capped).toHaveBeenCalledTimes(1)
    expect(escalated).not.toHaveBeenCalled()
    expect(await said()).toHaveLength(20)
  }), 120000)
})

describe('复审后的值守存储 MySQL', () => {
  dbTest('关闭回调失败后，另一实例拒绝代回并提交小结，原任务保留、值守事项结束', () => database(async pool => {
    const a = services(pool), b = services(pool)
    const start = await started(a, { ...lead, requestId: 'close-before-reply' })
    const task = await a.send('请确定时间')
    const event = (await b.wait(start)).events.find(e => e.type === 'duty')
    const item = await b.ledger.item(event.itemId, me.id), original = await b.dm.get(task.id)
    vi.spyOn(a.duty, 'goalClosed').mockRejectedValueOnce(new Error('模拟关闭回调失败'))
    const { goal } = await a.goals.close(me, start.group.id, { outcome: 'stopped' })
    expect(goal.state).toBe('stopped')
    expect((await b.sessions.byId(start.duty.id)).state).toBe('on')
    expect(await refusal(b.act(item.id, 'reply', { text: '完成' }))).toMatchObject({
      statusCode: 409, code: 'DUTY_ENDED', message: '值守已经关了',
    })
    expect(await a.messages.sent(me)).toHaveLength(0)
    expect(await a.dm.get(task.id)).toEqual(original)
    const ended = await a.sessions.byId(start.duty.id)
    expect(await a.ledger.item(item.id, me.id)).toEqual({ ...item, state: 'skipped', resolved_at: ended.ended_at, note: 'duty.note.stoppedUnfinished' })
    expect(ended).toMatchObject({
      state: 'off', end_reason: 'goal_closed', summary: '值守已关：没人接 1',
    })
  }), 120000)

  dbTest('跨实例按 dutyId 启动只接管本次，关闭后排队请求不创建新行', () => database(async pool => {
    const a = services(pool), b = services(pool)
    const { duty } = await a.duty.request(me, { agent: lead.agent })
    const first = await started(b, { ...lead, requestId: 'take', dutyId: duty.id })
    expect(first.duty).toMatchObject({ id: duty.id, state: 'on' })
    await a.duty.stop(me, { dutyId: duty.id })
    expect(await refusal(started(b, { ...lead, requestId: 'queued', dutyId: duty.id }))).toMatchObject({
      statusCode: 409, code: 'DUTY_ENDED', message: '这次值守已经关了，要值守请重新打开',
    })
    const [rows] = await pool.query('SELECT id,state FROM kb_duty_sessions WHERE user_id=?', [me.id])
    expect(rows).toEqual([{ id: duty.id, state: 'off' }])
    expect((await started(b, { ...lead, requestId: 'new' })).duty.id).not.toBe(duty.id)
  }), 120000)

  for (const way of ['关闭', '到期']) {
    dbTest(way + '回滚时不关值守，成功后另一连接可见结束状态，重复通知只关一次', () => database(async pool => {
      const a = services(pool), b = services(pool)
      const { group, goal, duty } = await started(a, { ...lead, requestId: 'goal-transaction' })
      if (way === '到期') await pool.query('UPDATE kb_group_goals SET expires_at=? WHERE id=?', [new Date(Date.now() - 1000), goal.id])
      const close = () => way === '到期' ? a.goals.read(me, group.id) : a.goals.close(me, group.id, { outcome: 'stopped' })
      const state = async () => (await b.goals.leadState(group.id, goal.id)).state
      let observed
      const notify = vi.spyOn(a.duty, 'goalClosed').mockImplementation(async notice => {
        observed = await state()
        await b.duty.goalClosed(notice)
      })
      const tx = a.groups.goalTransaction
      vi.spyOn(a.groups, 'goalTransaction').mockImplementationOnce((who, id, fn) => tx(who, id, async ctx => {
        await fn(ctx)
        throw new Error('模拟群事务回滚')
      }))
      await expect(close()).rejects.toThrow('模拟群事务回滚')
      expect(notify).not.toHaveBeenCalled()
      expect(await state()).toBe('running')
      expect(await b.sessions.byId(duty.id)).toMatchObject({ state: 'on' })
      await close()
      expect(notify).toHaveBeenCalledTimes(1)
      expect(observed).toBe(way === '关闭' ? 'stopped' : 'expired')
      const ended = await b.sessions.byId(duty.id)
      expect(ended).toMatchObject({ state: 'off', end_reason: 'goal_closed' })
      await b.duty.goalClosed(notify.mock.calls[0][0])
      expect(await a.sessions.byId(duty.id)).toEqual(ended)
    }), 120000)
  }

  dbTest('群事项代回未提交时另一实例关闭目标，回调可见已提交的目标并统计这次代回', () => database(async pool => {
    const a = services(pool), b = services(pool)
    const start = await started(a, { ...lead, requestId: 'concurrent-close' })
    const { group, goal, duty } = start
    const source = (await a.groups.create(peer, { name: '同事群', memberIds: [me.id] })).group
    await a.groups.send(peer, source.id, { body: '请答复', mentions: [me.id], requestId: 'question' }, 'human')
    const event = (await a.wait(start)).events.find(e => e.type === 'duty')
    expect(event).toBeDefined()
    const writing = Promise.withResolvers(), release = Promise.withResolvers()
    const deliver = a.groups.dutyReply
    vi.spyOn(a.groups, 'dutyReply').mockImplementationOnce(async (...args) => {
      writing.resolve()
      await release.promise
      return deliver(...args)
    })
    let observed
    const callback = b.duty.goalClosed
    vi.spyOn(b.duty, 'goalClosed').mockImplementationOnce(async notice => {
      observed = (await a.goals.leadState(group.id, goal.id)).state
      release.resolve()
      await callback(notice)
    })
    const reply = a.act(event.itemId, 'reply', { text: '可以' })
    await writing.promise
    await Promise.all([reply, b.goals.close(me, group.id, { outcome: 'stopped' })])
    expect(observed).toBe('stopped')
    expect(await a.sessions.byId(duty.id)).toMatchObject({ state: 'off', summary: '值守已关：代回 1' })
  }), 120000)

  dbTest('群解散后，另一实例仍能按创建编号补记遗漏的关闭', () => database(async pool => {
    const a = services(pool), b = services(pool)
    const { group, duty } = await started(a, { ...lead, requestId: 'dissolved-goal' })
    vi.spyOn(a.duty, 'goalClosed').mockResolvedValueOnce()
    await a.goals.close(me, group.id, { outcome: 'stopped' })
    await a.groups.dissolve(me, group.id, { name: group.name })
    expect(await b.sessions.byId(duty.id)).toMatchObject({ state: 'on' })
    expect((await b.duty.get(me)).duty).toMatchObject({ id: duty.id, state: 'off', endReason: 'goal_closed' })
  }), 120000)

  dbTest('历史共用目标由新实例更换，旧目标的回调和迟到的状态核对都不能结束新目标', () => database(async pool => {
    const oldService = services(pool), newService = services(pool)
    const a = await started(oldService, { ...lead, requestId: 'old-duty' })
    await oldService.duty.items.stop(a.duty.id, 'owner', '')
    const b = await oldService.sessions.request(me.id, lead.agent)
    await oldService.sessions.activate(b.id, { ...lead, started_at: new Date(), goal_id: a.goal.id,
      group_id: a.group.id, request_id: 'legacy', lead_seq: a.cursor })
    const close = newService.goals.close
    vi.spyOn(newService.goals, 'close').mockImplementationOnce(async (...args) => {
      const result = await close(...args)
      expect((await oldService.duty.get(me)).duty).toMatchObject({ id: b.id, state: 'on' })
      return result
    })
    const repaired = await started(newService, { ...lead, requestId: 'repair' })
    expect(repaired.duty).toMatchObject({ id: b.id, state: 'on', goalId: repaired.goal.id })
    expect(repaired.goal.id).not.toBe(a.goal.id)
    expect((await oldService.duty.items.stop(b.id, 'goal_closed', '', a.goal.id)).closed).toBe(false)
    const task = await oldService.send('新目标的任务')
    expect((await newService.wait(repaired)).events).toContainEqual(expect.objectContaining({ type: 'duty', messageId: task.id }))
    expect(await oldService.sessions.byId(a.duty.id)).toMatchObject({ state: 'off', end_reason: 'owner' })
  }), 120000)

  dbTest('限额群任务的事项和原指派同事务提交，失败回滚，重复投递保持处理时间', () => database(async pool => {
    const a = services(pool)
    const first = await started(a, { ...lead, requestId: 'capped-group-task' })
    await a.ledger.cap(first.duty.id, new Date())
    const group = (await a.groups.create(peer, { name: '多人任务', memberIds: [me.id, third.id] })).group
    const send = () => a.groups.send(peer, group.id, { kind: 'task', body: '请确定交期', requestId: 'same-task', assignees: [me.id, third.id] }, 'human')
    const capture = a.duty.items.capture
    vi.spyOn(a.duty.items, 'capture').mockImplementationOnce(async (...args) => {
      await capture(...args)
      throw new Error('模拟事务中断')
    })
    await expect(send()).rejects.toThrow('模拟事务中断')
    expect((await pool.query('SELECT id FROM kb_duty_items WHERE duty_id=?', [first.duty.id]))[0]).toEqual([])
    expect((await pool.query('SELECT message_id FROM kb_group_task_states WHERE group_id=?', [group.id]))[0]).toEqual([])
    expect((await pool.query('SELECT id FROM kb_group_messages WHERE group_id=? AND request_id=?', [group.id, 'same-task']))[0]).toEqual([])
    const { message } = await send()
    const states = async () => (await pool.query('SELECT user_id,state,note,updated_at FROM kb_group_task_states WHERE message_id=? ORDER BY user_id', [message.id]))[0]
    const saved = await states()
    expect(message.task).toEqual((await a.groups.open(peer, group.id, message.id, false, false)).task)
    expect((await send()).message.id).toBe(message.id)
    expect(saved.find(p => p.user_id === me.id)).toMatchObject({ state: 'working', note: '收到，已转告本人。', updated_at: expect.any(Date) })
    expect(saved.find(p => p.user_id === third.id)).toMatchObject({ state: 'unread', note: '' })
    // A distinct timestamp makes an unintended write on replay observable even with millisecond precision.
    await pool.query('UPDATE kb_group_task_states SET updated_at=? WHERE message_id=? AND user_id=?', [new Date('2026-01-01T00:00:00.000Z'), message.id, me.id])
    const before = await states()
    const [event] = a.duty.items.capture.mock.calls.find(([msg]) => msg.id === message.id)
    await capture(event)
    expect(await states()).toEqual(before)
    expect((await a.duty.items.list(me)).items).toEqual([expect.objectContaining({ messageId: message.id, state: 'escalated', ask: DUTY_HELD_ASK })])
    expect((await pool.query("SELECT id FROM kb_group_messages WHERE group_id=? AND JSON_EXTRACT(marks_json,'$.duty') IS NOT NULL", [group.id]))[0]).toEqual([])
  }), 120000)

  dbTest('限额私信任务和处理中回执同事务提交，失败全部回滚，重复投递不再写回执', () => database(async pool => {
    const a = services(pool)
    const first = await started(a, { ...lead, requestId: 'capped-task' })
    await a.ledger.cap(first.duty.id, new Date())
    const deliver = a.messages.dutyReply
    const mark = vi.spyOn(a.messages, 'dutyReply').mockImplementationOnce(async (...args) => {
      await deliver(...args)
      throw new Error('任务回执失败')
    })
    await expect(a.send('事务里的任务')).rejects.toThrow('任务回执失败')
    expect((await pool.query("SELECT id FROM kb_messages WHERE body='事务里的任务'"))[0]).toEqual([])
    expect((await pool.query('SELECT id FROM kb_duty_items WHERE duty_id=?', [first.duty.id]))[0]).toEqual([])
    const task = await a.send('重试的任务')
    const original = await a.dm.get(task.id)
    expect(original).toMatchObject({ workingAt: expect.any(Date), workingNote: '已转给本人，等待确认', outcome: null })
    await a.duty.items.capture({ source: 'dm', task: true, id: task.id, from: peer.id, to: me.id, name: peer.name, body: task.body, at: original.createdAt })
    expect(mark).toHaveBeenCalledTimes(2)
    expect((await a.duty.items.list(me)).items).toEqual([expect.objectContaining({ messageId: task.id, state: 'escalated', ask: DUTY_HELD_ASK })])
    expect(await a.messages.sent(me)).toEqual([])
  }), 120000)

  dbTest('目标关闭保存小结，另一实例的本人私信和群回复只了结对应的已答事项', () => database(async pool => {
    const a = services(pool), b = services(pool)
    const first = await started(a, { ...lead, requestId: 'close-answered' })
    const g = (await a.groups.create(peer, { name: '项目群', memberIds: [me.id] })).group
    const dm = await a.send('私信已答')
    const unanswered = await a.send('私信未答')
    const group = (await a.groups.send(peer, g.id, { body: '群里已答', mentions: [me.id], requestId: randomUUID() }, 'human')).message
    const other = (await a.groups.send(peer, g.id, { body: '另一条', mentions: [me.id], requestId: randomUUID() }, 'human')).message
    for (const e of (await a.wait(first)).events.filter(e => e.type === 'duty')) {
      await a.act(e.itemId, 'escalate', { ask: '请决定' })
      if (e.messageId !== unanswered.id) await a.act(e.itemId, 'answer', { text: '可以' })
    }
    await a.goals.close(me, first.group.id, { outcome: 'stopped' })
    expect(await b.sessions.byId(first.duty.id)).toMatchObject({ end_reason: 'goal_closed',
      summary: '值守已关：等你定 1，你已答复但还没替你回 3 件（要你自己去回）' })
    await b.messages.send({ principal: me }, { to: peer.id, body: '本人回复' })
    await started(b, { ...lead, requestId: 'next-duty' })
    await b.groups.send(me, g.id, { body: '本人回复原消息', replyToId: group.id, requestId: randomUUID() }, 'human')
    const rows = (await a.duty.items.list(me)).items
    const item = m => rows.find(r => r.messageId === m.id)
    for (const m of [dm, group]) expect(item(m)).toMatchObject({ state: 'owner_handled', answerUndelivered: false })
    expect(item(other)).toMatchObject({ state: 'escalated', answerUndelivered: true })
    expect(item(unanswered)).toMatchObject({ state: 'escalated', ownerAnsweredAt: null })
  }), 120000)

  dbTest('同时到期的关闭和事项通知跨过持续失败的前 100 条，成功记录只发一次', () => database(async pool => {
    const store = createDutyStore(pool)
    const at = new Date('2026-12-01T00:00:00.000Z')
    const ids = Array.from({ length: 101 }, (_, i) => String(i).padStart(36, '0'))
    await pool.query('INSERT INTO kb_duty_sessions (id,user_id,state,agent,requested_at,ended_at,summary,stop_notice_pending) VALUES ?',
      [ids.map(id => [id, id, 'off', 'claude', at, at, '值守已关', 0])])
    await pool.query('INSERT INTO kb_duty_items (id,duty_id,user_id,source,source_id,state,created_at,resolved_at) VALUES ?',
      [ids.map(id => [id, id, id, 'dm', id, 'declined', at, at])])
    const delivered = []
    const notices = createDutyNotifier({ store, panelLink: () => null, log: () => {}, now: () => +at + 60_000, identity: chinese,
      notifyPersonal: async (owner, body) => {
        if (owner.id !== ids[100]) throw new Error('不可达')
        delivered.push(zh(body))
      } })
    await notices.tick()
    await notices.tick()
    expect(delivered).toHaveLength(2)
    expect(delivered.some(s => s.includes('有人要过敏感的东西'))).toBe(true)
    expect(delivered.some(s => s.includes('值守被关了'))).toBe(true)
    expect((await store.byId(ids[100])).stop_notice_pending).toBeNull()
    expect((await store.byId(ids[0])).stop_notice_pending).toBe(0)
    expect((await pool.query('SELECT id FROM kb_duty_items WHERE notified_at IS NOT NULL'))[0]).toEqual([{ id: ids[100] }])
  }), 120000)
})

dbTest('a claimed item includes only its referenced entries with live membership for both parties', async () => database(async pool => {
  const svc = services(pool), start = await started(svc, { ...lead, requestId: 'materials' })
  const shared = randomUUID(), other = randomUUID()
  await pool.query('CREATE TABLE context_caches (id CHAR(36), space_id VARCHAR(128), title TEXT, content TEXT, deleted_at DATETIME)')
  await pool.query('CREATE TABLE kb_users (id VARCHAR(128), disabled BOOLEAN)')
  await pool.query('CREATE TABLE kb_project_members (project_id CHAR(36), user_id VARCHAR(128))')
  await pool.query('CREATE TABLE kb_project_state (state_key VARCHAR(64), state_value TEXT)')
  await pool.query('CREATE TABLE kb_projects (id CHAR(36), client VARCHAR(40), department_id CHAR(36), deleted_at DATETIME)')
  await pool.query("INSERT INTO kb_project_state VALUES ('catalogue-identity','current')")
  await pool.query("INSERT INTO kb_projects VALUES ('p','',NULL,NULL)")
  await pool.query("INSERT INTO kb_users VALUES (?,0),(?,0)", [me.id, peer.id])
  await pool.query("INSERT INTO kb_project_members VALUES ('p',?),('p',?)", [me.id, peer.id])
  await pool.query("INSERT INTO context_caches VALUES (?,'kbproject:p:current','one','shared',NULL),(?,'kbproject:p:current','two','other',NULL)", [shared, other])
  await svc.send('See /contexts/' + shared)
  const event = (await svc.wait(start)).events.find(e => e.type === 'duty')
  const read = async () => (await svc.duty.items.detail(me, event.itemId, { lead: true, key: start.leadKey })).item.materials ?? []
  expect(await read()).toEqual([{ id: shared, title: 'one', text: 'shared' }])
  await pool.query('UPDATE context_caches SET deleted_at=NOW() WHERE id=?', [shared])
  expect(await read()).toEqual([])
  await pool.query('UPDATE context_caches SET deleted_at=NULL WHERE id=?', [shared])
  await pool.query("UPDATE kb_projects SET client='个人空间'")
  expect(await read()).toEqual([])
  await pool.query("UPDATE kb_projects SET client=''")
  await pool.query('UPDATE kb_users SET disabled=1 WHERE id=?', [me.id])
  expect(await read()).toEqual([])
  await pool.query('UPDATE kb_users SET disabled=0')
  await pool.query('DELETE FROM kb_project_members WHERE user_id=?', [peer.id])
  expect(await read()).toEqual([])
}), 120000)
