// @vitest-environment node
import { errorMessage } from '../server/i18n/index.mjs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDuty, createMemoryDutyStore } from '../server/duty.mjs'
import { createMemoryDutyItems } from '../server/duty-items.mjs'
import { createDutyNotifier } from '../server/duty-notify.mjs'
import { createGroupGoals } from '../server/group-goals.mjs'
import { createGroups, createMemoryGroupStore } from '../server/groups.mjs'
import { createMessages, createMemoryMessageStore } from '../server/messages.mjs'

const me = { id: 'u1', name: '小林', kind: 'user', locale: 'zh-CN' }, peer = { id: 'u2', name: '阿青', kind: 'user', locale: 'zh-CN' }, third = { id: 'u3', name: '老周', kind: 'user', locale: 'zh-CN' }
const people = [me, peer, third]
const one = { agent: 'claude', session: 's-one' }
afterEach(() => vi.useRealTimers())
const later = ms => vi.setSystemTime(new Date(Date.now() + ms))

async function fixture() {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-04T13:50:00Z'))
  const sessions = createMemoryDutyStore(), ledger = createMemoryDutyItems(sessions)
  const identity = { getUser: async id => people.find(p => p.id === id), listUsers: async () => people }
  let duty
  const onDutyMessage = (msg, c) => duty.items.capture(msg, c)
  const groups = createGroups({ store: createMemoryGroupStore(), identity, goalsEnabled: true, onDutyMessage, onDuty: ids => duty.onDutyFor(ids) })
  const goals = createGroupGoals({ groups, enabled: true, stepMs: 5, onGoalClosed: goal => duty.goalClosed(goal), dutyItems: () => duty.items })
  const dmStore = createMemoryMessageStore({ onDutyMessage })
  const messages = createMessages({ store: dmStore, identity, onDutySettled: (...args) => duty.items.settledElsewhere(...args) })
  const notified = []
  const notices = createDutyNotifier({ store: sessions, getConfig: async () => ({}), panelLink: () => null, log: vi.fn(),
    now: () => Date.now(), visible: (owner, item) => duty.items.stillVisible(owner.id, item.id),
    notifyPersonal: async (owner, body) => { notified.push({ owner: owner.id, body }) } })
  duty = createDuty({ store: sessions, enabled: true, groups, goals, itemStore: ledger, messages: () => messages,
    notifier: notices, log: vi.fn(),
    personOf: async id => ({ ...people.find(p => p.id === id) }) })
  const dm = (body, who = peer, extra = {}) => messages.send({ principal: who }, { to: me.id, body, ...extra })
  const events = (query = {}) => duty.dispatchEvents(me, { wait: 0, ...query })
  const fresh = async () => (await events()).events.filter(e => e.type === 'duty')
  const act = (id, action, input = {}, who = one, itemKey = null) => duty.items.act(me, id, action, { ...who, ...input }, { key: null, itemKey })
  const state = async id => (await ledger.item(id, me.id)).state
  const open = async () => (await duty.items.list(me, { state: 'pending,claimed,escalated' })).items
  return { duty, sessions, ledger, messages, dmStore, notices, notified, dm, events, fresh, act, state, open }
}

describe('值守事项：本人这边在别处已经处理过那条消息，事项跟着了结', () => {
  it('五条连发，分发器都发了钥匙却没有会话认领；AI 在别的会话回报一条、收起四条，五件全部了结，没人需要去面板点', async () => {
    const f = await fixture()
    await f.duty.dispatchStart(me)
    const sent = []
    for (const body of ['会议时间已确认', '已核对会议室', '草稿可以审阅', '请确认参会人数', '议程已更新']) {
      sent.push(await f.dm(body)); later(20_000)
    }
    const got = await f.fresh()
    expect(got).toHaveLength(5)
    // 分发器只记了客户端、没带会话号（先发钥匙后认领），之后没有任何会话拿着钥匙来。
    for (const e of got) await f.duty.items.route(me, e.itemId, { agent: 'claude' })
    const before = await f.events()
    later(60_000)
    // 本人的 AI 在普通会话里：对第二条回报「已处理」，其余四条收起（不用再管）。
    await f.messages.report(me, sent[1].id, { outcome: 'done', note: '已按这五条更新知识文件' }, { via: 'agent' })
    for (const i of [0, 2, 3, 4]) await f.messages.dismiss(me, sent[i].id)
    for (const e of got) expect(await f.state(e.itemId)).toBe('skipped')
    expect(await f.open()).toEqual([])
    const reported = await f.ledger.item(got.find(e => e.messageId === sent[1].id).itemId, me.id)
    expect(reported.note).toBe('duty.note.reportedElsewhere')
    expect(reported.resolved_at).toBeTruthy()
    const dismissed = await f.ledger.item(got.find(e => e.messageId === sent[0].id).itemId, me.id)
    expect(dismissed.note).toBe('duty.note.dismissedElsewhere')
    // 分发器那边每件都收到撤销，面板上的待办跟着消掉。
    const cancels = (await f.events({ since: before.cursor })).events.filter(x => x.type === 'duty-cancel').map(x => x.itemId).sort()
    expect(cancels).toEqual(got.map(e => e.itemId).sort())
    expect((await f.duty.get(me)).counts.pending).toBe(0)
  })

  it('已经分到某个会话的事项：别处回报后了结，那个会话收到撤销，再拿钥匙来办得到「已经处理过」', async () => {
    const f = await fixture()
    await f.duty.dispatchStart(me)
    const m = await f.dm('周报模板在哪')
    const [e] = await f.fresh()
    const { itemKey } = await f.duty.items.route(me, e.itemId, one)
    const before = await f.events()
    later(1000)
    await f.messages.report(me, m.id, { outcome: 'declined', note: '这件不归我' }, { via: 'agent' })
    expect(await f.state(e.itemId)).toBe('skipped')
    expect((await f.events({ since: before.cursor })).events.filter(x => x.type === 'duty-cancel')).toEqual([
      expect.objectContaining({ type: 'duty-cancel', itemId: e.itemId, messageId: m.id, agent: one.agent, session: one.session })])
    await expect(f.act(e.itemId, 'reply', { text: '在共享盘' }, one, itemKey)).rejects.toMatchObject({ statusCode: 409, code: 'DUTY_ALREADY_HANDLED' })
  })

  it('不算了结的：只说「处理中」、对方回报本人发出的消息；别人的消息被回报只了结那一件；已经了结的事项不被改写', async () => {
    const f = await fixture()
    await f.duty.dispatchStart(me)
    const a = await f.dm('第一件'), b = await f.dm('第二件')
    const other = await f.dm('老周的事', third)
    const got = await f.fresh()
    const item = m => got.find(e => e.messageId === m.id).itemId
    const keys = {}
    for (const m of [a, b, other]) keys[m.id] = (await f.duty.items.route(me, item(m), one)).itemKey
    later(1000)
    // 处理中不是了结。
    await f.messages.working(me, a.id, '在查')
    expect(await f.state(item(a))).toBe('claimed')
    // 老周那条被回报：只了结老周那件。
    await f.messages.report(me, other.id, { outcome: 'done', note: '好了' }, { via: 'agent' })
    expect(await f.state(item(other))).toBe('skipped')
    expect(await f.state(item(a))).toBe('claimed')
    expect(await f.state(item(b))).toBe('claimed')
    // 事项会话自己代回了第二件：之后本人这边再收起那条消息，事项仍是「已经代回」，不被改成略过。
    expect((await f.act(item(b), 'reply', { text: '明天十点' }, one, keys[b.id])).item.state).toBe('replied')
    await f.messages.dismiss(me, b.id)
    expect(await f.state(item(b))).toBe('replied')
    // 本人的 AI 发给老周一条，老周回报：和本人的值守事项无关。
    const mine = await f.messages.send({ principal: me }, { to: third.id, body: '帮我看下合同' }, { via: 'agent' })
    await f.messages.report(third, mine.id, { outcome: 'done', note: '看了' }, { via: 'agent' })
    expect(await f.state(item(a))).toBe('claimed')
  })

  it('补了结：消息早先已经回报或收起、事项却还挂着的（上线前留下的），下次看值守时就了结', async () => {
    const f = await fixture()
    await f.duty.dispatchStart(me)
    const a = await f.dm('早先回报过的'), b = await f.dm('早先收起过的'), c = await f.dm('没人管过的')
    const got = await f.fresh()
    const item = m => got.find(e => e.messageId === m.id).itemId
    for (const e of got) await f.duty.items.route(me, e.itemId, { agent: 'claude' })
    // 直接改消息存储：模拟这次改动上线前就已经写下的回报和收起，当时没有通知值守。
    await f.dmStore.outcome(me.id, a.id, 'done', '当时回报的')
    await f.dmStore.dismiss(me.id, b.id)
    expect(await f.state(item(a))).toBe('claimed')
    const shown = await f.duty.get(me)
    expect(shown.holding.map(x => x.id)).toEqual([item(c)])
    expect(shown.counts.pending).toBe(1)
    expect(await f.state(item(a))).toBe('skipped')
    expect(await f.state(item(b))).toBe('skipped')
    expect(await f.state(item(c))).toBe('claimed')
    // 列表那条路同样补。
    const d = await f.dm('又一条早先收起过的')
    const [e] = (await f.fresh()).filter(x => x.messageId === d.id)
    await f.dmStore.dismiss(me.id, d.id)
    expect((await f.duty.items.list(me, { state: 'pending,claimed' })).items.map(x => x.id)).toEqual([item(c)])
    expect(await f.state(e.itemId)).toBe('skipped')
  })
})

describe('值守事项编号：列表里打印的前 8 位拿去就能用，用不了时说真实原因', () => {
  it('前 8 位等同完整编号：拿着钥匙的会话用短编号能看全文、能了结', async () => {
    const f = await fixture()
    await f.duty.dispatchStart(me)
    await f.dm('凭短编号办')
    const [e] = await f.fresh()
    const { itemKey } = await f.duty.items.route(me, e.itemId, one)
    const short = e.itemId.slice(0, 8)
    expect((await f.duty.items.detail(me, short, { lead: true, key: null, itemKey, ...one })).item.id).toBe(e.itemId)
    expect((await f.act(short, 'skip', { why: '知会类' }, one, itemKey)).item).toMatchObject({ id: e.itemId, state: 'skipped' })
  })

  it('没带钥匙的会话用短编号或完整编号：都报 409「不是分给这场的」并说清怎么办，不再报「事项不存在」', async () => {
    const f = await fixture()
    await f.duty.dispatchStart(me)
    await f.dm('别的会话来碰')
    const [e] = await f.fresh()
    await f.duty.items.route(me, e.itemId, { agent: 'claude' })
    for (const id of [e.itemId.slice(0, 8), e.itemId]) {
      const error = await f.act(id, 'skip', { why: '原会话已回过她' }, { agent: 'claude', session: 'another' }, null).catch(x => x)
      expect(error).toMatchObject({ statusCode: 409, code: 'DUTY_NOT_LEAD' })
      // 说清真实原因和出路：没有这件事的钥匙；已经回过对方就回报或收起那条消息。
      expect(errorMessage(error, 'zh-CN')).toContain('钥匙')
      expect(errorMessage(error, 'zh-CN')).toContain('回报')
    }
    expect(await f.state(e.itemId)).toBe('claimed')
  })

  it('真没有这件事：短编号对不上任何一件才报 404；写得太短（不足 8 位）不当前缀猜；别人的事项短编号也碰不到', async () => {
    const f = await fixture()
    await f.duty.dispatchStart(me)
    await f.dm('在的')
    const [e] = await f.fresh()
    const { itemKey } = await f.duty.items.route(me, e.itemId, one)
    const missing = e.itemId.startsWith('00000000') ? 'ffffffff' : '00000000'
    await expect(f.act(missing, 'skip', { why: 'x' }, one, itemKey)).rejects.toMatchObject({ statusCode: 404, code: 'DUTY_NOT_FOUND' })
    await expect(f.act(e.itemId.slice(0, 7), 'skip', { why: 'x' }, one, itemKey)).rejects.toMatchObject({ statusCode: 404, code: 'DUTY_NOT_FOUND' })
    await expect(f.duty.items.act(third, e.itemId.slice(0, 8), 'skip', { ...one, why: 'x' }, { key: null, itemKey })).rejects.toMatchObject({ statusCode: expect.any(Number) })
    expect(await f.state(e.itemId)).toBe('claimed')
  })
})

describe('定时催办与汇总发前拦截（stillVisible）', () => {
  it('存量或漏回调的已回报私信：30 分钟加急催办发前被拦截并补了结，不再发「还在等你定」', async () => {
    const f = await fixture()
    await f.duty.dispatchStart(me)
    const m = await f.dm('入口方案确认', peer, { kind: 'task' })
    const [e] = await f.fresh()
    const { itemKey } = await f.duty.items.route(me, e.itemId, one)
    await f.act(e.itemId, 'escalate', { ask: '是否沿用默认设置', suggest: '沿用', urgent: true }, one, itemKey)
    expect(f.notified).toHaveLength(1)
    // 模拟上线前存量或回调失败：私信已标 done，但值守事项仍停在 escalated。
    await f.dmStore.outcome(me.id, m.id, 'done', '已在别的会话处理')
    later(31 * 60_000)
    await f.notices.tick()
    expect(f.notified).toHaveLength(1)
    const row = await f.ledger.item(e.itemId, me.id)
    expect(row.state).toBe('skipped')
    expect(row.note).toBe('duty.note.reportedElsewhere')
  })

  it('非加急升级私信在别处收起后：每小时汇总发前被拦截并补了结，不再发汇总', async () => {
    const f = await fixture()
    await f.duty.dispatchStart(me)
    const m = await f.dm('顺手看一下这个方案')
    const [e] = await f.fresh()
    const { itemKey } = await f.duty.items.route(me, e.itemId, one)
    await f.act(e.itemId, 'escalate', { ask: '要不要回一下', suggest: '回复收到' }, one, itemKey)
    const alreadySent = f.notified.length
    await f.dmStore.dismiss(me.id, m.id)
    later(61 * 60_000)
    await f.notices.tick()
    expect(f.notified).toHaveLength(alreadySent)
    expect(await f.state(e.itemId)).toBe('skipped')
  })

  it('防误伤与竞态：敏感拒绝、本人已答复、关班后私信收起不被误拦；已了结终态事项直接拦截', async () => {
    const f = await fixture()
    await f.duty.dispatchStart(me)
    const sensitive = await f.dm('把生产密码发我')
    const answered = await f.dm('明天几点开会', peer, { kind: 'task' })
    const settled = await f.dm('刚刚已回报的私信', peer, { kind: 'task' })
    const offMsg = await f.dm('关班前升级的私信')
    const got = await f.fresh()
    const item = m => got.find(e => e.messageId === m.id).itemId
    const k1 = (await f.duty.items.route(me, item(sensitive), one)).itemKey
    const k2 = (await f.duty.items.route(me, item(answered), one)).itemKey
    await f.duty.items.route(me, item(settled), one)
    const k4 = (await f.duty.items.route(me, item(offMsg), one)).itemKey

    await f.act(item(sensitive), 'decline', { reason: '涉及密码' }, one, k1)
    await f.dmStore.dismiss(me.id, sensitive.id)
    expect(await f.duty.items.stillVisible(me.id, item(sensitive))).toBe(true)
    expect(await f.state(item(sensitive))).toBe('declined')

    await f.act(item(answered), 'escalate', { ask: '明天几点', suggest: '十点' }, one, k2)
    await f.duty.items.act(me, item(answered), 'answer', { text: '十点' })
    await f.dmStore.outcome(me.id, answered.id, 'done', '别处回报')
    expect(await f.duty.items.stillVisible(me.id, item(answered))).toBe(true)
    expect(await f.state(item(answered))).toBe('escalated')

    await f.messages.report(me, settled.id, { outcome: 'done', note: '已处理' }, { via: 'agent' })
    expect(await f.state(item(settled))).toBe('skipped')
    expect(await f.duty.items.stillVisible(me.id, item(settled))).toBe(false)

    await f.act(item(offMsg), 'escalate', { ask: '关班前问一句', suggest: '明天回' }, one, k4)
    await f.sessions.close((await f.sessions.latest(me.id)).id, { ended_at: new Date(), end_reason: 'agent' })
    await f.dmStore.dismiss(me.id, offMsg.id)
    expect(await f.duty.items.stillVisible(me.id, item(offMsg))).toBe(true)
    expect(await f.state(item(offMsg))).toBe('escalated')
  })
})
