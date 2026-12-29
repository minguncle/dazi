// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import { randomUUID } from 'node:crypto'
import { createDuty, createMemoryDutyStore, registerDutyRoutes } from '../server/duty.mjs'
import { dutyEventRule, dutyItemKeyRemoved, createMemoryDutyItems, migrateDutyRoutes } from '../server/duty-items.mjs'
import { createGroupGoals } from '../server/group-goals.mjs'
import { createGroups, createMemoryGroupStore } from '../server/groups.mjs'
import { createMessages, createMemoryMessageStore } from '../server/messages.mjs'

const me = { id: 'u1', name: '小林', kind: 'user' }, peer = { id: 'u2', name: '阿青', kind: 'user' }, third = { id: 'u3', name: '老周', kind: 'user' }
const people = [me, peer, third]
// 分发器把事项分给的两个本机会话。
const one = { agent: 'claude', session: 's-one' }, two = { agent: 'codex', session: 's-two' }
afterEach(() => vi.useRealTimers())
const later = ms => vi.setSystemTime(new Date(Date.now() + ms))

async function fixture() {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-03T01:00:00Z'))
  const sessions = createMemoryDutyStore(), ledger = createMemoryDutyItems(sessions)
  const identity = { getUser: async id => people.find(p => p.id === id), listUsers: async () => people }
  let duty
  const onDutyMessage = (msg, c) => duty.items.capture(msg, c)
  const groups = createGroups({ store: createMemoryGroupStore(), identity, goalsEnabled: true, onDutyMessage, onDuty: ids => duty.onDutyFor(ids) })
  const goals = createGroupGoals({ groups, enabled: true, stepMs: 5, onGoalClosed: goal => duty.goalClosed(goal), dutyItems: () => duty.items })
  const dmStore = createMemoryMessageStore({ onDutyMessage })
  const messages = createMessages({ store: dmStore, identity })
  duty = createDuty({ store: sessions, enabled: true, groups, goals, itemStore: ledger, messages: () => messages,
    notifier: { escalated: vi.fn(), declined: vi.fn(), stopped: vi.fn(), capped: vi.fn() }, log: vi.fn(),
    personOf: async id => ({ ...people.find(p => p.id === id) }) })
  const group = (await groups.create(peer, { name: '协作', memberIds: [me.id, third.id] })).group
  const dm = (body, who = peer, extra = {}) => messages.send({ principal: who }, { to: me.id, body, ...extra })
  const say = (body, input = {}, who = peer, gid = group.id) => groups.send(who, gid, { body, requestId: randomUUID(), ...input }, 'human')
  // 分发器来取事件（测试里不挂着等）。
  const events = (query = {}) => duty.dispatchEvents(me, { wait: 0, ...query })
  const fresh = async () => (await events()).events.filter(e => e.type === 'duty')
  // 事项会话了结：带本会话的 agent 和会话号，不带首脑钥匙。
  // 记账时发的事项钥匙：分给哪个会话，就只交给那个会话（这里按事项记最近一次分派发的那把）。
  const itemKeys = new Map()
  const route = duty.items.route
  duty.items.route = async (...args) => { const out = await route(...args); itemKeys.set(args[1], out.itemKey); return out }
  const act = (id, action, input = {}, who = one, itemKey = itemKeys.get(id) ?? null) => duty.items.act(me, id, action, { ...who, ...input }, { key: null, itemKey })
  const read = (id, who = one, itemKey = itemKeys.get(id) ?? null) => duty.items.detail(me, id, { lead: true, key: null, itemKey, ...who })
  return { duty, sessions, ledger, groups, goals, messages, dmStore, group, dm, say, events, fresh, act, read, itemKeys }
}

async function listen(t, app) {
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  t.onTestFinished(() => server.close())
  const url = 'http://127.0.0.1:' + server.address().port
  return async (method, path, body, headers = {}) => {
    const res = await fetch(url + path, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await res.text()
    let data = null
    try { data = JSON.parse(text) } catch { data = null }
    return { status: res.status, data }
  }
}

describe('分发式值守（服务端）', () => {

  it('普通私信按事发，连发与明确续信沿用原键，交接、重新分派、撤回沿用原键', async () => {
    const f = await fixture()
    await f.duty.dispatchStart(me, { device: 'first' })
    const first = await f.dm('查周报模板')
    later(180_000)
    const burst = await f.dm('周报只要销售组的')
    later(180_001)
    const second = await f.dm('改会议室')
    const task = await f.dm('把会议材料发我', peer, { kind: 'task' })
    const ownerReply = await f.messages.send({ principal: me }, { to: peer.id, body: '确认是这份？', replyToId: first.id })
    const quote = await f.dm('对，就是这份', peer, { replyToId: ownerReply.id })
    const ownQuote = await f.dm('还是补充周报', peer, { replyToId: first.id })
    const byTask = await f.dm(`任务编号 ${task.task.slice(0, 8)} 补一份附件`)
    const foreignQuote = await f.dm('另一件事', peer, { replyToId: randomUUID() })
    const events = await f.events({ device: 'first' })
    const by = message => events.events.find(event => event.messageId === message.id)
    const root = by(first), newRoot = by(second), taskRoot = by(task)
    expect(root.threadKey).toBe(`dm:${root.itemId}`)
    expect(newRoot.threadKey).toBe(`dm:${newRoot.itemId}`)
    expect(newRoot.threadKey).not.toBe(root.threadKey)
    expect(by(burst).threadKey).toBe(root.threadKey)
    expect(by(quote).threadKey).toBe(root.threadKey)
    expect(by(ownQuote).threadKey).toBe(root.threadKey)
    expect(by(byTask).threadKey).toBe(taskRoot.threadKey)
    expect(by(foreignQuote).threadKey).toBe(`dm:${by(foreignQuote).itemId}`)

    const routed = await f.duty.items.route(me, by(quote).itemId, { agent: 'codex' })
    expect(routed.threadKey).toBe(root.threadKey)
    await f.duty.dispatchStart(me, { device: 'second' })
    expect((await f.events({ device: 'first' })).state).toBe('taken_over')
    const handed = (await f.events({ device: 'second' })).events.find(event => event.itemId === by(quote).itemId)
    expect(handed).toMatchObject({ type: 'duty-unclaimed', threadKey: root.threadKey })
    const rerouted = await f.duty.items.route(me, handed.itemId, { agent: 'antigravity' })
    expect(await f.duty.items.check(me, handed.itemId, routed.itemKey)).toEqual({ ok: false, reason: 'bad_key' })
    expect(await f.duty.items.check(me, handed.itemId, rerouted.itemKey)).toMatchObject({ ok: true, threadKey: root.threadKey })
    await f.messages.remove(peer, quote.id, { mode: 'recall' })
    expect((await f.events({ device: 'second' })).events).toContainEqual(
      expect.objectContaining({ itemId: handed.itemId, type: 'duty-cancel', threadKey: root.threadKey }),
    )
  })

  it('分发式开着时：私聊、群里点名、任务各带自己的归并键，前 40 字', async () => {
    const f = await fixture()
    const started = await f.duty.dispatchStart(me)
    expect(started.duty).toMatchObject({ state: 'on', mode: 'dispatch' })
    expect((await f.duty.get(me)).state).toBe('on')
    await f.dm('周报模板在哪')
    const said = (await f.say('小林看下这个', { mentions: [me.id] })).message
    const follow = (await f.say('补一句', { mentions: [me.id], replyToId: said.id }, third)).message
    const task = (await f.say('帮我出个表', { kind: 'task', assignees: [me.id] })).message
    const dmTask = await f.dm('私聊派的活', peer, { kind: 'task' })
    const taskId = (await f.dmStore.get(dmTask.id)).taskId
    expect(taskId).toBeTruthy()
    await f.dm('长'.repeat(120))
    const got = await f.fresh()
    const by = text => got.find(e => e.preview === text)
    expect(by('周报模板在哪')).toMatchObject({ type: 'duty', source: 'dm', why: 'dm', from: { id: peer.id, name: peer.name }, threadKey: 'dm:' + by('周报模板在哪').itemId })
    expect(by('小林看下这个')).toMatchObject({ source: 'group', why: 'mention', groupId: f.group.id, messageId: said.id, threadKey: `group:${f.group.id}:${said.id}` })
    // 回复链上的话归到链头那条。
    expect(by('补一句')).toMatchObject({ messageId: follow.id, threadKey: `group:${f.group.id}:${said.id}` })
    expect(by('帮我出个表')).toMatchObject({ why: 'task', messageId: task.id, threadKey: 'task:' + task.id })
    expect(by('私聊派的活')).toMatchObject({ why: 'task', threadKey: 'task:' + taskId })
    expect(by('长'.repeat(40))).toBeTruthy()
    for (const e of got) {
      expect(e.itemId).toBeTruthy()
      expect([...e.preview].length).toBeLessThanOrEqual(40)
    }
    // 没分出去之前，每次来取都还在。
    expect((await f.fresh()).map(e => e.itemId).sort()).toEqual(got.map(e => e.itemId).sort())
  })

  it('记下分给哪个会话之后，只有那个会话能了结和看全文，别的会话 409；同一个人再来一条是新事项、同一个键', async () => {
    const f = await fixture()
    await f.duty.dispatchStart(me)
    await f.dm('第一件')
    const [first] = await f.fresh()
    const routed = await f.duty.items.route(me, first.itemId, one)
    expect(routed.item).toMatchObject({ id: first.itemId, state: 'claimed' })
    // 分出去的不再出现在新事项里。
    expect(await f.fresh()).toEqual([])
    for (const who of [two, { agent: 'claude', session: 'other' }]) {
      await expect(f.act(first.itemId, 'reply', { text: '越权' }, who)).rejects.toMatchObject({ statusCode: 409, code: 'DUTY_NOT_LEAD' })
      await expect(f.read(first.itemId, who)).rejects.toMatchObject({ statusCode: 409, code: 'DUTY_NOT_LEAD' })
    }
    // 不带会话的也不行。
    await expect(f.duty.items.act(me, first.itemId, 'reply', { text: '越权' }, { key: null })).rejects.toMatchObject({ statusCode: 409, code: 'DUTY_NOT_LEAD' })
    const whole = await f.read(first.itemId)
    expect(whole.item).toMatchObject({ id: first.itemId, text: '第一件', gone: false })
    // 同一个人再来一条：新事项，同一个键。
    await f.dm('第二件')
    const [second] = await f.fresh()
    expect(second.itemId).not.toBe(first.itemId)
    expect(second.threadKey).toBe(first.threadKey)
    // 还没分出去的事项，哪个会话都了结不了。
    await expect(f.act(second.itemId, 'skip', {})).rejects.toMatchObject({ statusCode: 409 })
    // 分到的那个会话照常了结，回出去的话记在那个会话的 AI 名下。
    expect((await f.act(first.itemId, 'reply', { text: '在共享盘' })).item.state).toBe('replied')
    const sent = (await f.messages.sent(me)).find(m => m.body.endsWith('在共享盘'))
    expect(sent).toMatchObject({ toId: peer.id, fromAgent: 'claude', marks: { duty: { item: first.itemId, agent: 'claude' } } })
    await expect(f.act(first.itemId, 'reply', { text: '再回一次' })).rejects.toMatchObject({ statusCode: 409, code: 'DUTY_ALREADY_HANDLED' })
    // 第二件分给另一个会话，由它了结。
    await f.duty.items.route(me, second.itemId, two)
    await expect(f.act(second.itemId, 'skip', {}, one)).rejects.toMatchObject({ statusCode: 409, code: 'DUTY_NOT_LEAD' })
    expect((await f.act(second.itemId, 'decline', { reason: '不归我们管' }, two)).item.state).toBe('declined')
  })

  it('本人在面板答复了转给他的事：事件里出现送回原会话的那一条，带原会话；取过的不重复送', async () => {
    const f = await fixture()
    await f.duty.dispatchStart(me)
    await f.dm('下周三能上线吗')
    const [e] = await f.fresh()
    await f.duty.items.route(me, e.itemId, one)
    expect((await f.act(e.itemId, 'escalate', { ask: '定不定周三', suggest: '周三' })).item.state).toBe('escalated')
    const before = await f.events()
    expect(before.on).toBe(true)
    expect(before.events.filter(x => x.type === 'duty-answer')).toEqual([])
    later(1000)
    await f.duty.items.act(me, e.itemId, 'answer', { text: '可以，周三' })
    later(1000)
    const after = await f.events({ since: before.cursor })
    expect(after.events).toContainEqual(expect.objectContaining({
      type: 'duty-answer', itemId: e.itemId, threadKey: e.threadKey, agent: 'claude', session: 's-one', text: '可以，周三',
    }))
    expect((await f.events({ since: after.cursor })).events.filter(x => x.type === 'duty-answer')).toEqual([])
    // 原会话把本人的话回出去。
    expect((await f.act(e.itemId, 'reply', { text: '可以，周三' })).item.state).toBe('replied')
  })

  it('关掉分发式就不再出事项；开关、取事件、记分给谁都要本人在面板登录过，命令行一侧没有这几个接口，也关不掉分发式', async t => {
    const f = await fixture()
    const app = express()
    app.use(express.json())
    registerDutyRoutes(app, { via: 'agent', base: '/agent', principal: async () => me, duty: f.duty })
    // 面板一侧没给「本人登录」的校验：这几个接口一律 403。
    registerDutyRoutes(app, { via: 'human', base: '/panel', principal: async () => me, duty: f.duty })
    registerDutyRoutes(app, { via: 'human', base: '/signed', principal: async () => me, editor: async () => me, owner: async () => me, reader: async () => me, duty: f.duty })
    const call = await listen(t, app)
    expect((await call('POST', '/agent/duty/dispatch/start', {})).status).toBe(404)
    expect((await call('GET', '/agent/duty/dispatch/events?wait=0')).status).toBe(404)
    expect(await call('POST', '/panel/duty/dispatch/start', {})).toMatchObject({ status: 403, data: { code: 'PANEL_SIGN_IN_NEEDED' } })
    expect((await call('GET', '/panel/duty/dispatch/events?wait=0')).status).toBe(403)
    const on = await call('POST', '/signed/duty/dispatch/start', {})
    expect(on).toMatchObject({ status: 200, data: { duty: { state: 'on', mode: 'dispatch' } } })
    await f.dm('走接口')
    const polled = await call('GET', '/signed/duty/dispatch/events?wait=0')
    expect(polled.status).toBe(200)
    const [e] = polled.data.events
    expect(e).toMatchObject({ type: 'duty', threadKey: 'dm:' + e.itemId, preview: '走接口' })
    expect((await call('POST', `/panel/duty/items/${e.itemId}/route`, one)).status).toBe(403)
    expect((await call('POST', `/agent/duty/items/${e.itemId}/route`, one)).status).toBe(404)
    const routedOver = await call('POST', `/signed/duty/items/${e.itemId}/route`, one)
    expect(routedOver.status).toBe(200)
    const itemKey = routedOver.data.itemKey
    // 命令行一侧（Skill 路由）关不掉分发式。
    expect((await call('POST', '/agent/duty/stop', {})).status).toBe(409)
    expect((await f.duty.get(me)).state).toBe('on')
    // 分到的会话经命令行那一侧了结，不带钥匙。
    expect(await call('POST', `/agent/duty/items/${e.itemId}/skip`, { ...one, why: '知会类' }, { 'X-Dazi-Duty-Item-Key': itemKey })).toMatchObject({ status: 200, data: { item: { state: 'skipped' } } })
    expect((await call('POST', '/panel/duty/dispatch/stop', {})).status).toBe(403)
    expect(await call('POST', '/signed/duty/dispatch/stop', {})).toMatchObject({ status: 200, data: { duty: { state: 'off' } } })
    expect((await f.duty.get(me)).state).toBe('off')
    await f.dm('关之后')
    expect((await f.duty.items.list(me)).items.map(i => i.preview)).not.toContain('关之后')
    expect(await f.events()).toMatchObject({ on: false, events: [] })
  })

  it('一个人同一时间只有一种值守：分发式开着时首脑式开不起来，反过来也一样；重复打开分发式拿回同一个', async () => {
    const f = await fixture()
    const first = await f.duty.dispatchStart(me)
    expect((await f.duty.dispatchStart(me)).duty.id).toBe(first.duty.id)
    await expect(f.duty.start(me, { ...one, requestId: 'lead-1' })).rejects.toMatchObject({ statusCode: 409, code: 'DUTY_MODE_CONFLICT' })
    await expect(f.duty.request(me, { agent: 'claude' })).rejects.toMatchObject({ statusCode: 409, code: 'DUTY_MODE_CONFLICT' })
    expect((await f.duty.get(me)).duty).toMatchObject({ id: first.duty.id, mode: 'dispatch', state: 'on' })
    await f.duty.dispatchStop(me)
    const lead = await f.duty.start(me, { ...one, requestId: 'lead-2' })
    expect(lead.duty).toMatchObject({ state: 'on', mode: 'lead' })
    expect(lead.leadKey).toMatch(/^[0-9a-f]{64}$/)
    await expect(f.duty.dispatchStart(me)).rejects.toMatchObject({ statusCode: 409, code: 'DUTY_MODE_CONFLICT' })
    // 首脑式开着时：分发式关不掉它，也不收分派。
    await expect(f.duty.dispatchStop(me)).rejects.toMatchObject({ statusCode: 409, code: 'DUTY_MODE_CONFLICT' })
    expect((await f.duty.get(me)).state).toBe('on')
    await f.dm('首脑式的事')
    const [item] = (await f.duty.items.list(me)).items
    await expect(f.duty.items.route(me, item.id, one)).rejects.toMatchObject({ statusCode: 409 })
    expect(await f.events()).toMatchObject({ on: false, events: [] })
  })

  it('分配后读取全文包含本人当前的值守规则', async () => {
    const f = await fixture()
    await f.duty.dispatchStart(me)
    await f.dm('规则测试')
    const [item] = await f.fresh()
    await f.duty.items.route(me, item.itemId, one)
    await f.duty.saveSettings(me, { extra: 'Check the delivery date' })
    const reply = await f.read(item.itemId)
    expect(reply.rules).toContain('Check the delivery date')
    expect(reply.how).toContain(dutyEventRule('en'))
  })

  it('分发器 10 分钟没来取就标值守异常，异常从最后一次来取算起；再来取就恢复', async () => {
    const f = await fixture()
    await f.duty.dispatchStart(me)
    later(60_000)
    await f.events()
    const seen = Date.now()
    later(9 * 60_000)
    expect((await f.duty.get(me)).state).toBe('on')
    later(2 * 60_000)
    await f.duty.tick()
    const broken = await f.duty.get(me)
    expect(broken.state).toBe('broken')
    expect(new Date(broken.duty.brokenSince).getTime()).toBe(seen)
    await f.events()
    expect((await f.duty.get(me)).state).toBe('on')
  })

  it('事项钥匙：带对钥匙能了结；会话对但钥匙不对或不带 409；钥匙只在记账那次给，库里只存哈希', async () => {
    const f = await fixture()
    await f.duty.dispatchStart(me)
    await f.dm('凭钥匙办')
    const [e] = await f.fresh()
    const routed = await f.duty.items.route(me, e.itemId, one)
    expect(routed.itemKey).toMatch(/^[0-9a-f]{64}$/)
    for (const wrong of [null, '0'.repeat(64), 'not-a-key']) {
      await expect(f.act(e.itemId, 'reply', { text: '越权' }, one, wrong)).rejects.toMatchObject({ statusCode: 409, code: 'DUTY_NOT_LEAD' })
      await expect(f.read(e.itemId, one, wrong)).rejects.toMatchObject({ statusCode: 409, code: 'DUTY_NOT_LEAD' })
    }
    expect((await f.read(e.itemId, one, routed.itemKey)).item.text).toBe('凭钥匙办')
    // 钥匙原文不出现在事件、事项列表和看全文的返回里。
    const shown = JSON.stringify([await f.events(), await f.duty.items.list(me), await f.read(e.itemId)])
    expect(shown).not.toContain(routed.itemKey)
    expect((await f.act(e.itemId, 'reply', { text: '办好了' }, one, routed.itemKey)).item.state).toBe('replied')
  })

  it('重新分给另一个会话后，旧钥匙作废，新会话凭新钥匙办', async () => {
    const f = await fixture()
    await f.duty.dispatchStart(me)
    await f.dm('换会话')
    const [e] = await f.fresh()
    const first = (await f.duty.items.route(me, e.itemId, one)).itemKey
    const second = (await f.duty.items.route(me, e.itemId, two)).itemKey
    expect(second).not.toBe(first)
    await expect(f.act(e.itemId, 'skip', {}, one, first)).rejects.toMatchObject({ statusCode: 409, code: 'DUTY_NOT_LEAD' })
    await expect(f.act(e.itemId, 'skip', {}, two, first)).rejects.toMatchObject({ statusCode: 409, code: 'DUTY_NOT_LEAD' })
    expect((await f.act(e.itemId, 'skip', {}, two, second)).item.state).toBe('skipped')
  })

  it('同事那边看「谁在值守」：分发式和普通值守一样显示在值守，不露占位字样', async () => {
    const f = await fixture()
    await f.duty.dispatchStart(me)
    const detail = await f.groups.detail(peer, f.group.id, {}, 'human')
    const mine = detail.members.find(p => p.id === me.id)
    expect(mine.onDuty).toBeTruthy()
    expect(JSON.stringify(detail)).not.toContain('dispatch')
    expect(JSON.stringify([...(await f.duty.onDutyFor([me.id])).values()])).not.toContain('dispatch')
  })

  it('事项会话写的字里带了这件事的钥匙：整段换成固定的一句，不入库、不外发，返回里提示', async () => {
    const f = await fixture()
    await f.duty.dispatchStart(me)
    await f.dm('要转本人的')
    await f.dm('要代回的')
    const got = await f.fresh()
    const [up, back] = ['要转本人的', '要代回的'].map(text => got.find(e => e.preview === text))
    const k1 = (await f.duty.items.route(me, up.itemId, one)).itemKey
    const k2 = (await f.duty.items.route(me, back.itemId, one)).itemKey
    const asked = await f.act(up.itemId, 'escalate', { ask: '钥匙是 ' + k1, suggest: k1 })
    expect(asked.itemKeyRemoved).toBe(true)
    expect(asked.item).toMatchObject({ ask: dutyItemKeyRemoved('en'), suggest: dutyItemKeyRemoved('en') })
    const replied = await f.act(back.itemId, 'reply', { text: '好的 ' + k2 })
    expect(replied.itemKeyRemoved).toBe(true)
    expect((await f.messages.sent(me)).some(message => message.body?.includes(dutyItemKeyRemoved('en')))).toBe(true)
    const kept = JSON.stringify([f.sessions.itemRows, await f.messages.sent(me), await f.duty.items.list(me), await f.events()])
    for (const key of [k1, k2]) expect(kept).not.toContain(key)
    // 不带钥匙原文的照常，不提示。
    await f.dm('普通的', third)
    const [plain] = await f.fresh()
    await f.duty.items.route(me, plain.itemId, one)
    expect((await f.act(plain.itemId, 'skip', { why: '知会类' })).itemKeyRemoved).toBeUndefined()
  })

  it('转本人、本人答复后改派给新会话：新会话凭新钥匙照本人的答复了结，旧会话旧钥匙 409；已了结的不能改派', async () => {
    const f = await fixture()
    await f.duty.dispatchStart(me)
    await f.dm('周五能交吗')
    const [e] = await f.fresh()
    const old = (await f.duty.items.route(me, e.itemId, one)).itemKey
    await f.act(e.itemId, 'escalate', { ask: '周五交不交' }, one, old)
    // 已转本人、本人还没答的也能改派。
    const mid = (await f.duty.items.route(me, e.itemId, two)).itemKey
    await f.duty.items.act(me, e.itemId, 'answer', { text: '周五可以' })
    const fresh = (await f.duty.items.route(me, e.itemId, { agent: 'claude', session: 's-three' })).itemKey
    expect(new Set([old, mid, fresh]).size).toBe(3)
    await expect(f.act(e.itemId, 'reply', { text: '周五可以' }, one, old)).rejects.toMatchObject({ statusCode: 409, code: 'DUTY_NOT_LEAD' })
    await expect(f.act(e.itemId, 'reply', { text: '周五可以' }, two, mid)).rejects.toMatchObject({ statusCode: 409, code: 'DUTY_NOT_LEAD' })
    const three = { agent: 'claude', session: 's-three' }
    expect((await f.read(e.itemId, three, fresh)).item).toMatchObject({ ownerAnswer: '周五可以' })
    expect((await f.act(e.itemId, 'reply', { text: '周五可以' }, three, fresh)).item.state).toBe('replied')
    await expect(f.duty.items.route(me, e.itemId, one)).rejects.toMatchObject({ statusCode: 409, code: 'DUTY_ALREADY_HANDLED' })
  })

  it('先发钥匙后认领：不带会话记账，第一个带对钥匙、客户端一致的会话绑定并能了结；别的会话、客户端不对 409', async () => {
    const f = await fixture()
    await f.duty.dispatchStart(me)
    await f.dm('新开会话来办')
    const [e] = await f.fresh()
    const key = (await f.duty.items.route(me, e.itemId, { agent: 'claude' })).itemKey
    expect(key).toMatch(/^[0-9a-f]{64}$/)
    // 还没被认领：事件里看得出来，带记账时间。
    const waiting = (await f.events()).events.find(x => x.type === 'duty-unclaimed' && x.itemId === e.itemId)
    expect(waiting).toMatchObject({ agent: 'claude', threadKey: e.threadKey, stale: false })
    expect(waiting.routedAt).toBeTruthy()
    // 客户端不一致的不能认领。
    await expect(f.read(e.itemId, { agent: 'codex', session: 'x' }, key)).rejects.toMatchObject({ statusCode: 409, code: 'DUTY_NOT_LEAD' })
    const first = { agent: 'claude', session: 's-new' }
    expect((await f.read(e.itemId, first, key)).item.text).toBe('新开会话来办')
    expect((await f.events()).events.filter(x => x.type === 'duty-unclaimed')).toEqual([])
    await expect(f.act(e.itemId, 'reply', { text: '抢' }, { agent: 'claude', session: 's-other' }, key)).rejects.toMatchObject({ statusCode: 409, code: 'DUTY_NOT_LEAD' })
    expect((await f.act(e.itemId, 'reply', { text: '办好了' }, first, key)).item.state).toBe('replied')
  })

  it('两个会话同时拿同一把钥匙认领，只成功一个；记账 10 分钟没人认领标成可改派，改派后新钥匙可认领、旧钥匙 409', async () => {
    const f = await fixture()
    await f.duty.dispatchStart(me)
    await f.dm('抢着认领')
    const [e] = await f.fresh()
    const key = (await f.duty.items.route(me, e.itemId, { agent: 'claude' })).itemKey
    const tries = await Promise.allSettled(['s-a', 's-b'].map(session => f.read(e.itemId, { agent: 'claude', session }, key)))
    expect(tries.filter(x => x.status === 'fulfilled')).toHaveLength(1)
    expect(tries.find(x => x.status === 'rejected').reason).toMatchObject({ statusCode: 409, code: 'DUTY_NOT_LEAD' })
    await f.dm('没人认领')
    const [idle] = await f.fresh()
    const oldKey = (await f.duty.items.route(me, idle.itemId, { agent: 'claude' })).itemKey
    later(11 * 60_000)
    expect((await f.events()).events.find(x => x.type === 'duty-unclaimed' && x.itemId === idle.itemId)).toMatchObject({ stale: true })
    const newKey = (await f.duty.items.route(me, idle.itemId, { agent: 'codex' })).itemKey
    await expect(f.read(idle.itemId, { agent: 'claude', session: 's-late' }, oldKey)).rejects.toMatchObject({ statusCode: 409, code: 'DUTY_NOT_LEAD' })
    await expect(f.read(idle.itemId, { agent: 'codex', session: 's-late' }, oldKey)).rejects.toMatchObject({ statusCode: 409, code: 'DUTY_NOT_LEAD' })
    expect((await f.act(idle.itemId, 'skip', { why: '知会类' }, { agent: 'codex', session: 's-codex' }, newKey)).item.state).toBe('skipped')
  })

  it('认领只在办成时生效：第一次了结失败不占住事项；已了结的事项谁也认领不了；会话号里带钥匙的不认', async () => {
    const f = await fixture()
    await f.duty.dispatchStart(me)
    await f.dm('先失败再办')
    await f.dm('本人自己回了')
    const got = await f.fresh()
    const [a, b] = ['先失败再办', '本人自己回了'].map(text => got.find(e => e.preview === text))
    const ka = (await f.duty.items.route(me, a.itemId, { agent: 'claude' })).itemKey
    await expect(f.act(a.itemId, 'reply', { text: '' }, { agent: 'claude', session: 's-bad' }, ka)).rejects.toMatchObject({ statusCode: 400 })
    expect((await f.events()).events.some(x => x.type === 'duty-unclaimed' && x.itemId === a.itemId)).toBe(true)
    await expect(f.read(a.itemId, { agent: 'claude', session: 'has-' + ka }, ka)).rejects.toMatchObject({ statusCode: 409, code: 'DUTY_NOT_LEAD' })
    expect((await f.act(a.itemId, 'reply', { text: '办好了' }, { agent: 'claude', session: 's-good' }, ka)).item.state).toBe('replied')
    const kb = (await f.duty.items.route(me, b.itemId, { agent: 'claude' })).itemKey
    await f.messages.send({ principal: me }, { to: peer.id, body: '我自己回了' })
    await expect(f.read(b.itemId, { agent: 'claude', session: 's-late' }, kb)).rejects.toMatchObject({ statusCode: 409, code: 'DUTY_NOT_LEAD' })
  })

  it('核实事项钥匙（给桌面客户端起会话前用）：四样都对才 ok，各有理由；只读，连调多次不绑会话、钥匙照用', async () => {
    const f = await fixture()
    const check = (id, key, who = me) => f.duty.items.check(who, id, key)
    await f.duty.dispatchStart(me)
    await f.dm('核实一下')
    await f.dm('早办完的')
    const got = await f.fresh()
    const [e, done] = ['核实一下', '早办完的'].map(text => got.find(x => x.preview === text))
    const key = (await f.duty.items.route(me, e.itemId, { agent: 'claude' })).itemKey
    const doneKey = (await f.duty.items.route(me, done.itemId, one)).itemKey
    // 通过时回服务端自己记的四样：归并键、来源消息、派给的那家、认领的会话（还没人认领是 null）；发件人、正文、预览都不给。
    const granted = { ok: true, state: 'claimed', answered: false, threadKey: e.threadKey, messageId: e.messageId, agent: 'claude', session: null }
    expect(e.threadKey).toBe('dm:' + e.itemId)
    for (let n = 0; n < 3; n++) expect(await check(e.itemId, key)).toEqual(granted)
    expect(await check(e.itemId, '0'.repeat(64))).toEqual({ ok: false, reason: 'bad_key' })
    expect(await check(e.itemId, null)).toEqual({ ok: false, reason: 'bad_key' })
    // 别人的事项：别人拿这件事的编号和钥匙来问，也对不上。
    await f.duty.dispatchStart(peer)
    expect(await check(e.itemId, key, peer)).toEqual({ ok: false, reason: 'bad_key' })
    await f.act(done.itemId, 'skip', {}, one, doneKey)
    expect(await check(done.itemId, doneKey)).toEqual({ ok: false, reason: 'settled' })
    // 没有副作用：会话还没绑，事件里仍是等认领，钥匙照样能认领。
    expect((await f.events()).events.some(x => x.type === 'duty-unclaimed' && x.itemId === e.itemId)).toBe(true)
    expect((await f.read(e.itemId, { agent: 'claude', session: 's-after' }, key)).item.text).toBe('核实一下')
    // 认领之后，核实回的会话就是认领的那个。
    expect(await check(e.itemId, key)).toEqual({ ...granted, session: 's-after' })
    await f.duty.dispatchStop(me)
    expect(await check(e.itemId, key)).toEqual({ ok: false, reason: 'dispatch_off' })
  })

  it('核实接口只在命令行一侧，带个人令牌和事项钥匙请求头', async t => {
    const f = await fixture()
    const app = express()
    app.use(express.json())
    registerDutyRoutes(app, { via: 'agent', base: '/agent', principal: async () => me, duty: f.duty })
    registerDutyRoutes(app, { via: 'human', base: '/signed', principal: async () => me, editor: async () => me, duty: f.duty })
    const call = await listen(t, app)
    await f.duty.dispatchStart(me)
    await f.dm('走接口核实')
    const [e] = await f.fresh()
    const key = (await f.duty.items.route(me, e.itemId, { agent: 'codex' })).itemKey
    expect(await call('POST', `/agent/duty/items/${e.itemId}/check`, {}, { 'X-Dazi-Duty-Item-Key': key })).toEqual({ status: 200, data: { ok: true, state: 'claimed', answered: false, threadKey: e.threadKey, messageId: e.messageId, agent: 'codex', session: null } })
    expect(await call('POST', `/agent/duty/items/${e.itemId}/check`, {})).toEqual({ status: 200, data: { ok: false, reason: 'bad_key' } })
    expect((await call('POST', `/signed/duty/items/${e.itemId}/check`, {}, { 'X-Dazi-Duty-Item-Key': key })).status).toBe(404)
  })

  it('本人已答复、待送回和没人认领、待改派的事件，也带来源消息编号、发件人和前 40 字', async () => {
    const f = await fixture()
    await f.duty.dispatchStart(me)
    await f.dm('答复了要送回的' + '长'.repeat(60))
    await f.dm('没人认领的')
    const got = await f.fresh()
    const [answered, idle] = [got.find(e => e.preview.startsWith('答复了')), got.find(e => e.preview === '没人认领的')]
    await f.duty.items.route(me, answered.itemId, one)
    await f.act(answered.itemId, 'escalate', { ask: '要不要' })
    later(1000)
    await f.duty.items.act(me, answered.itemId, 'answer', { text: '要' })
    await f.duty.items.route(me, idle.itemId, { agent: 'claude' })
    const events = (await f.events()).events
    const origin = e => ({ messageId: e.messageId, from: { id: peer.id, name: peer.name }, preview: e.preview })
    expect(events.find(x => x.type === 'duty-answer' && x.itemId === answered.itemId)).toMatchObject({ text: '要', ...origin(answered) })
    expect([...answered.preview].length).toBe(40)
    expect(events.find(x => x.type === 'duty-unclaimed' && x.itemId === idle.itemId)).toMatchObject(origin(idle))
  })

  it('还没分给任何会话的事项被撤回或本人自己回了，取事件里也给撤销，待分发里就拿掉', async () => {
    const f = await fixture()
    await f.duty.dispatchStart(me)
    const said = (await f.say('群里点名后撤回', { mentions: [me.id] })).message
    await f.dm('本人自己回')
    const got = await f.fresh()
    const [recalled, own] = [got.find(e => e.preview === '群里点名后撤回'), got.find(e => e.preview === '本人自己回')]
    const before = await f.events()
    later(1000)
    await f.groups.mutate(peer, f.group.id, said.id, 'recall', {}, 'human')
    await f.messages.send({ principal: me }, { to: peer.id, body: '我自己回了' })
    const after = await f.events({ since: before.cursor })
    for (const e of [recalled, own]) {
      expect(after.events).toContainEqual(expect.objectContaining({ type: 'duty-cancel', itemId: e.itemId, messageId: e.messageId, agent: null, session: null }))
    }
    expect(after.events.filter(x => x.type === 'duty').map(x => x.itemId)).not.toContain(own.itemId)
    expect(after.events.filter(x => x.type === 'duty').map(x => x.itemId)).not.toContain(recalled.itemId)
    expect(JSON.stringify(after.events)).not.toContain('群里点名后撤回')
  })

  it('两台电脑都开了分发式：只认最后开的那台，另一台取事返回被别处接管', async () => {
    const f = await fixture()
    const first = await f.duty.dispatchStart(me, { device: 'mac-office' })
    await f.dm('第一台在时来的')
    expect((await f.events({ device: 'mac-office' })).events.map(e => e.preview)).toContain('第一台在时来的')
    const second = await f.duty.dispatchStart(me, { device: 'win-home' })
    expect(second.duty.id).toBe(first.duty.id)
    const stale = await f.events({ device: 'mac-office' })
    expect(stale).toMatchObject({ on: false, dutyId: first.duty.id, state: 'taken_over', events: [] })
    expect(stale.message).toBeTruthy()
    expect(stale.message).not.toMatch(/dispatch|device|taken/i)
    // 不带标识的老页面也算别处。
    expect(await f.events()).toMatchObject({ on: false, state: 'taken_over' })
    expect((await f.events({ device: 'win-home' })).events.map(e => e.preview)).toContain('第一台在时来的')
    // 被接管的那台取事不算心跳：最后一台 11 分钟没来取，照样标异常。
    later(11 * 60_000)
    await f.events({ device: 'mac-office' })
    await f.duty.tick()
    expect((await f.duty.get(me)).state).toBe('broken')
    // 在第一台重新打开，就换回第一台。
    await f.duty.dispatchStart(me, { device: 'mac-office' })
    expect(await f.events({ device: 'win-home' })).toMatchObject({ state: 'taken_over' })
    expect((await f.events({ device: 'mac-office' })).on).toBe(true)
    await expect(f.duty.dispatchStart(me, { device: '' })).rejects.toMatchObject({ statusCode: 400 })
    // 不带标识的老页面再开一次，既不接管，也不清掉现在是哪台。
    await f.duty.dispatchStart(me)
    expect(await f.events({ device: 'win-home' })).toMatchObject({ state: 'taken_over' })
    expect(await f.events()).toMatchObject({ state: 'taken_over' })
    expect((await f.events({ device: 'mac-office' })).on).toBe(true)
  })


  it('按事值守记录本班选的 AI，心跳和未指定 AI 的接管都保留它', async () => {
    const f = await fixture()
    const { duty } = await f.duty.dispatchStart(me, { device: 'office', agent: 'codex' })
    const active = () => f.duty.deliveryStatus(me)
    expect(await active()).toMatchObject({ agent: 'codex', dispatch: true })
    expect((await f.events({ device: 'office' })).on).toBe(true)
    expect(await active()).toMatchObject({ agent: 'codex' })
    for (const agent of ['other', null]) {
      await expect(f.duty.dispatchStart(me, { device: 'invalid', agent })).rejects.toMatchObject({ statusCode: 400 })
    }
    expect((await f.events({ device: 'office' })).on).toBe(true)
    expect((await f.duty.dispatchStart(me, { device: 'home' })).duty.id).toBe(duty.id)
    expect((await f.events({ device: 'home' })).on).toBe(true)
    expect(await active()).toMatchObject({ agent: 'codex' })
    expect((await f.duty.stop(me, { dutyId: duty.id })).duty).toMatchObject({ state: 'off', dispatchAgent: 'codex' })
    expect(await active()).toBeNull()
    expect((await f.duty.dispatchStart(me, { device: 'home' })).duty.id).not.toBe(duty.id)
    expect(await active()).toMatchObject({ agent: 'claude', dispatch: true })
  })

  it('建表：只建 kb_duty_routes 一张新表，不改不删旧表', async () => {
    const statements = []
    await migrateDutyRoutes({ query: async sql => { statements.push(String(sql)); return [[], []] } })
    expect(statements.filter(sql => /CREATE TABLE IF NOT EXISTS\s+`?kb_duty_routes`?/i.test(sql))).toHaveLength(1)
    expect(statements.filter(sql => /CREATE\s+TABLE/i.test(sql))).toHaveLength(1)
    expect(statements.some(sql => /ALTER\s+TABLE|DROP\s+/i.test(sql))).toBe(false)
    expect(statements.join('\n')).not.toMatch(/kb_duty_sessions|kb_duty_items|kb_duty_item_delivery|kb_duty_settings/)
  })
})

it('requires an explicit switch and rejects stale credentials across duty modes', async () => {
  const f = await fixture()
  const first = await f.duty.dispatchStart(me, { device: 'work', agent: 'codex' })
  expect(first.duty.dispatchEpoch).toMatch(/^[0-9a-f]{16}$/)
  const request = { ...one, requestId: 'lead-take', takeDispatch: true }
  for (const takeDispatch of [null, 1, 'true']) {
    await expect(f.duty.start(me, { ...request, takeDispatch })).rejects.toMatchObject({ statusCode: 400 })
  }
  await expect(f.duty.start(me, { ...request, dutyId: first.duty.id })).rejects.toMatchObject({ code: 'DUTY_MODE_CONFLICT' })
  const lead = await f.duty.start(me, request)
  expect(lead).toMatchObject({ switched: 'dispatch', duty: { id: first.duty.id, mode: 'lead', startedAt: first.duty.startedAt } })
  expect(lead.leadKey).toMatch(/^[0-9a-f]{64}$/)
  expect((await f.duty.start(me, request)).leadKey).toBeNull()
  const again = await f.duty.dispatchStart(me, { takeLead: true, device: 'work' })
  expect(again).toMatchObject({ switched: 'lead', duty: { id: first.duty.id, mode: 'dispatch', state: 'on' } })
  expect(again.duty.dispatchEpoch).not.toBe(first.duty.dispatchEpoch)
  await expect(f.duty.stop(me, { dutyId: lead.duty.id }, 'agent', null, lead.leadKey)).rejects.toMatchObject({ code: 'DUTY_DISPATCH_PANEL_ONLY' })
  await f.dm('new item')
  const item = (await f.events({ device: 'work' })).events.find(row => row.itemId)
  await expect(f.duty.items.route(me, item.itemId, { agent: 'codex', device: 'work', dispatchEpoch: first.duty.dispatchEpoch }))
    .rejects.toMatchObject({ code: 'DUTY_DISPATCH_STALE' })
})

it('已发断连通知后：间隔十余分钟的孤立暗唤醒单次取事不会误清断连或发假恢复，连续稳定轮询满 25 秒才恢复', async () => {
  const f = await fixture()
  const started = await f.duty.dispatchStart(me)
  await f.events()
  // 26 分钟没来取事：标记断连并记下已发断连通知（模拟线上 06:21 已报「值守断了」）
  later(26 * 60_000)
  await f.duty.tick()
  const brokenRow = await f.sessions.byId(started.duty.id)
  expect(brokenRow.broken_since).toBeTruthy()
  await f.sessions.markBrokenNotice(brokenRow, new Date(Date.now()))

  // 第一次暗唤醒（闪醒 20 秒只发 1 次请求）：不清空 broken_since，维持 broken，避免误报「值守已恢复」
  await f.events()
  await f.duty.tick()
  expect((await f.duty.get(me)).state).toBe('broken')
  expect((await f.sessions.byId(started.duty.id)).broken_since).toBeTruthy()

  // 15 分钟后第二次孤立暗唤醒：超过连续窗口 90 秒，重新计为首触，仍维持 broken
  later(15 * 60_000)
  await f.events()
  await f.duty.tick()
  expect((await f.duty.get(me)).state).toBe('broken')

  // 早上真正唤醒：第 1 次取事开启探测，26 秒后第 2 次持续取事确认稳定恢复，清空 broken_since
  later(26_000)
  await f.events()
  expect((await f.duty.get(me)).state).toBe('on')
  expect((await f.sessions.byId(started.duty.id)).broken_since).toBeNull()
})
