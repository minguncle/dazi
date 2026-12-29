// @vitest-environment node
// 「轮到谁」新账：全部走真实的群服务入口，断言账本里谁手上有什么。每条说明它拦的是哪种错。
import { expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { createGroups, createMemoryGroupStore } from '../server/groups.mjs'
import { createMemoryTurnStore, createTurnLedger } from '../server/turn-ledger.mjs'
import { eventsFromHistory } from '../server/turn-ledger-events.mjs'
import { applyEvent, newItem, openTodos, slotOf } from '../server/turn-ledger-rules.mjs'

const [wang, lin, zhou] = ['小王', '小林', '老周'].map(id => ({ kind: 'user', id, name: id, inPerson: true }))
const say = todos => todos.map(t => `${t.whoId}${t.agent ? `的${t.agent}` : ''}:${t.need}`).sort()

async function setup(turns = createMemoryTurnStore(), log = () => {}) {
  const ledger = createTurnLedger(turns, { log }), store = createMemoryGroupStore({ ledger })
  const g = createGroups({ store, turns: ledger, identity: { getUser: async id => [wang, lin, zhou].find(p => p.id === id) }, aiStreakLimit: null })
  const gid = (await g.create(wang, { name: '春季群', memberIds: [lin.id, zhou.id] })).group.id
  const send = async (who, input, via = 'human') => (await g.send(who, gid, { body: '一句话', requestId: randomUUID(), ...input }, via)).message
  return {
    g, gid, store, turns, send,
    ai: (who, input) => send(who, { fromAgent: 'claude', ...input }, 'agent'),
    state: (who, mid, input, via = 'human') => g.mutate(who, gid, mid, 'state', { requestId: randomUUID(), ...input }, via),
    item: id => turns.all(gid).find(i => i.threadId.endsWith(id)),
    now(id) { return say(openTodos(this.item(id) ?? newItem(''))) },
    // 同一段历史从头重放一遍，结果要和同时记的一样。
    async replay() {
      const d = await g.detail(wang, gid, { limit: 200, peek: 1 }, 'human')
      const items = new Map()
      for (const e of eventsFromHistory({ messages: d.messages, lineAcks: d.lineAcks, dismissed: d.laneDismissed, meId: wang.id })) {
        if (!items.has(e.threadId)) items.set(e.threadId, newItem(e.threadId))
        applyEvent(items.get(e.threadId), e)
      }
      const show = list => list.filter(i => openTodos(i).length).map(i => [i.threadId, say(openTodos(i))]).sort()
      expect(show([...items.values()])).toEqual(show(turns.all(gid)))
    },
  }
}

it('人回了一句就轮到对方，来回几次也只有一边欠着', async () => {
  const f = await setup()
  const ask = await f.send(wang, { mentions: [lin.id] })
  expect(f.now(ask.id)).toEqual(['小林:look'])
  const back = await f.send(lin, { replyToId: ask.id })
  expect(f.now(ask.id)).toEqual(['小王:look'])
  await f.send(wang, { replyToId: back.id })
  expect(f.now(ask.id)).toEqual(['小林:look'])
  await f.replay()
})

it('派活、交付、退回、再交、收下、办完走一整圈；说「好的」不算交活', async () => {
  const f = await setup()
  const task = await f.send(wang, { kind: 'task', assignees: [lin.id] })
  expect(f.now(task.id)).toEqual(['小林:do'])
  await f.send(lin, { replyToId: task.id, body: '好的' })
  expect(f.now(task.id)).toEqual(['小林:do', '小王:look'])
  const reportFor = async note => (await f.g.detail(wang, f.gid, { peek: 1 }, 'human')).messages.find(m => m.kind === 'report' && m.body === note)
  await f.state(lin, task.id, { state: 'done', note: '第一版' })
  expect(f.now(task.id)).toEqual(['小王:look'])
  const lane = (action, messageId) => f.g.laneAction(wang, f.gid, { threadId: `task:${task.id}`, action, messageId, requestId: randomUUID() }, 'human')
  await lane('return', (await reportFor('第一版')).id)
  expect(f.now(task.id)).toEqual(['小林:do'])
  await f.state(lin, task.id, { state: 'done', note: '第二版' })
  expect([f.now(task.id), f.item(task.id).version]).toEqual([['小王:look'], 2])
  await f.replay()
  await lane('accept', (await reportFor('第二版')).id)
  // 本人在交付上点「验收通过」，服务端本来就连这件事一起收尾：结束的人记的是他。
  expect(f.now(task.id)).toEqual([])
  expect(f.item(task.id)).toMatchObject({ state: 'done', endedBy: '小王' })
  expect(f.turns.flow(f.gid).filter(x => x.action === 'end')).toHaveLength(1)
  await f.send(lin, { replyToId: task.id, mentions: [wang.id], body: '还有个问题' })
  expect([f.now(task.id), f.item(task.id).state]).toEqual([['小王:look'], 'open'])
})

it('AI 说话不换人；交付和卡住才换；点名没写要做什么的单独记成「点了你」', async () => {
  const f = await setup()
  const ask = await f.send(wang, { mentionAgents: [{ id: lin.id, agent: 'claude' }] })
  expect(f.now(ask.id)).toEqual(['小林的claude:look'])
  await f.ai(lin, { replyToId: ask.id, body: '在看了' })
  expect(f.now(ask.id)).toEqual([])
  await f.ai(lin, { replyToId: ask.id, deliver: true })
  expect(f.now(ask.id)).toEqual(['小王:look'])
  await f.ai(lin, { replyToId: ask.id, stuck: true })
  expect(f.now(ask.id)).toEqual(['小王:look', '小王:unblock'])
  const named = await f.ai(lin, { mentions: [zhou.id] })
  expect(f.now(named.id)).toEqual(['老周:named'])
  await f.g.ack(zhou, f.gid, named.id, 'agent')
  expect(f.now(named.id)).toEqual(['老周:named'])
  await f.g.ack(zhou, f.gid, named.id, 'human')
  expect(f.now(named.id)).toEqual([])
  await f.replay()
})

it('AI 替本人说收下算数，但记成代定，这件事不结束', async () => {
  const f = await setup()
  const task = await f.send(wang, { kind: 'task', assignees: [lin.id] })
  await f.state(lin, task.id, { state: 'done', deliver: true, note: '做好了', fromAgent: 'claude' }, 'agent')
  const report = (await f.g.detail(wang, f.gid, { peek: 1 }, 'human')).messages.at(-1)
  expect(f.now(task.id)).toEqual(['小王:look'])
  await f.ai(wang, { replyToId: report.id, verdict: 'accept' })
  expect([f.now(task.id), f.item(task.id).state]).toEqual([[], 'open'])
  expect(f.turns.flow(f.gid).map(x => x.action)).toContain('decided-by-ai')
  await f.replay()
})

it('本人给条线点收尾就办完，重新打开放回原来欠着的；收起再撤回也一样', async () => {
  const f = await setup()
  const m = await f.ai(lin, { mentions: [wang.id] })
  const line = closed => f.g.lineAck(wang, f.gid, { threadId: m.thread, lineKey: '小林|claude', closed }, 'human')
  await line(true)
  expect([f.now(m.id), f.item(m.id).state]).toEqual([[], 'done'])
  await line(false)
  expect([f.now(m.id), f.item(m.id).state]).toEqual([['小王:named'], 'open'])
  await f.replay()
})

it('AI 点真人写了要做什么，就轮到他，带着那句话；真人不能用，也不和交付混用', async () => {
  const f = await setup()
  const m = await f.ai(lin, { mentions: [zhou.id], need: '签一下 Windows 包' })
  expect(m.need).toBe('签一下 Windows 包')
  expect(f.now(m.id)).toEqual(['老周:look'])
  expect(openTodos(f.item(m.id))[0].ask).toBe('签一下 Windows 包')
  await f.send(zhou, { replyToId: m.id, body: '签好了' })
  expect(f.now(m.id)).toEqual(['小林的claude:look'])
  await f.replay()
  await expect(f.send(lin, { mentions: [zhou.id], need: '签一下' })).rejects.toMatchObject({ statusCode: 400 })
  await expect(f.ai(lin, { mentions: [zhou.id], need: '签一下', deliver: true })).rejects.toMatchObject({ statusCode: 400 })
  await expect(f.ai(lin, { need: '签一下' })).rejects.toMatchObject({ statusCode: 400 })
})

it('一件活派两个人，各欠各的；撤回派活两边都清', async () => {
  const f = await setup()
  const task = await f.send(wang, { kind: 'task', assignees: [lin.id, zhou.id] })
  await f.state(lin, task.id, { state: 'done' })
  expect(f.now(task.id)).toEqual(['小王:look', '老周:do'])
  await f.replay()
  await f.g.mutate(wang, f.gid, task.id, 'assignees', { cancel: [zhou.id] }, 'human')
  expect(f.now(task.id)).toEqual(['小王:look'])
  const other = await f.send(wang, { kind: 'task', assignees: [lin.id, zhou.id] })
  await f.g.mutate(wang, f.gid, other.id, 'recall', {}, 'human')
  expect(f.now(other.id)).toEqual([])
})

it('账本坏了不挡发消息，也不碰旧账；只留一行日志', async () => {
  const lines = [], broken = { ...createMemoryTurnStore(), load: async () => { throw new Error('表没了') } }
  const f = await setup(broken, line => lines.push(line))
  const m = await f.send(wang, { mentions: [lin.id] })
  expect((await f.g.detail(lin, f.gid, {}, 'human')).messages.map(x => x.id)).toContain(m.id)
  expect(lines).toEqual([expect.stringContaining('表没了')])
})

it('AI 新起一条喊卡住或交成果、点了别人，牌给被点名的人，不给它自己的主人', async () => {
  const f = await setup()
  for (const mark of ['stuck', 'deliver']) {
    const m = await f.ai(lin, { mentions: [zhou.id], [mark]: true })
    expect(f.now(m.id)).toEqual([mark === 'stuck' ? '老周:unblock' : '老周:look'])
  }
  await f.replay()
})

it('给本人看的一叠：选项带得到；点「知道了」就收，能重新打开；左栏件数跟着变', async () => {
  const f = await setup()
  const board = async who => (await f.g.detail(who, f.gid, { peek: 1 }, 'human')).turns
  const count = async who => (await f.g.list(who, {}, 'human')).groups.find(x => x.id === f.gid).turns
  const m = await f.ai(lin, { mentions: [zhou.id], need: '定哪天发', options: ['周四晚', '周五早上'] })
  expect((await board(zhou)).mine).toMatchObject([{ messageId: m.id, need: 'look', ask: '定哪天发', options: ['周四晚', '周五早上'], from: '小林', fromAgent: 'claude', canClose: false }])
  expect((await board(lin)).waiting).toMatchObject([{ messageId: m.id, whoName: '老周' }])
  expect([await count(zhou), await count(lin)]).toEqual([1, 0])
  const row = { threadId: `root:${m.id}`, messageId: m.id, need: 'look' }
  await f.g.turn(zhou, f.gid, { ...row, action: 'away' }, 'human')
  expect([(await board(zhou)).mine, await count(zhou)]).toEqual([[], 0])
  expect((await board(zhou)).done).toMatchObject([{ messageId: m.id, how: 'dismissed', closed: false }])
  await f.g.turn(zhou, f.gid, { ...row, action: 'back' }, 'human')
  expect((await board(zhou)).mine).toHaveLength(1)
  // 别人的牌动不了，AI 也不能替本人点。
  await f.g.turn(wang, f.gid, { ...row, action: 'away' }, 'human').catch(() => {})
  expect((await board(zhou)).mine).toHaveLength(1)
  await expect(f.g.turn(zhou, f.gid, { ...row, action: 'away' }, 'agent')).rejects.toMatchObject({ statusCode: 403 })
  await expect(f.ai(lin, { mentions: [zhou.id], options: ['好', '不好'] })).rejects.toMatchObject({ statusCode: 400 })
})

it('发之前点掉「等他回」：清掉自己欠的，但不轮到对方', async () => {
  const f = await setup()
  const ask = await f.send(wang, { mentions: [lin.id] })
  await f.send(lin, { replyToId: ask.id, noWait: true, body: '知道啦' })
  expect(f.now(ask.id)).toEqual([])
  await f.replay()
})

it('B-12：同一事项多人并行交付按来源分槽互不覆盖；单方退回只清对应方；撤回根任务清所有子待办', async () => {
  const f = await setup()
  const task = await f.send(wang, { kind: 'task', assignees: [lin.id, zhou.id] })
  const dLin = await f.ai(lin, { replyToId: task.id, deliver: true, body: '小林交第一版' })
  const dZhou = await f.ai(zhou, { replyToId: task.id, deliver: true, body: '老周交第一版' })
  // 两人并行交付，派活人小王同时欠两张 look 牌（按 forId 分槽，互不覆盖）
  const looks = () => openTodos(f.item(task.id)).filter(t => t.whoId === wang.id && t.need === 'look')
  expect(looks().map(t => t.forId).sort()).toEqual([lin.id, zhou.id].sort())
  // 小王仅退回小林的交付：清掉小林那张 look，老周那张 look 保留
  await f.send(wang, { replyToId: dLin.id, verdict: 'revise', body: '小林这版再调一下' })
  expect(looks().map(t => t.forId)).toEqual([zhou.id])
  // 撤回根任务：该事项下所有未结子待办（老周的 look + 小林的 revise/do 等）一律清空且事项结束
  expect(dZhou.id).toBeTruthy()
  await f.g.mutate(wang, f.gid, task.id, 'recall', {}, 'human')
  expect(f.now(task.id)).toEqual([])
  expect(f.item(task.id).state).toBe('cancelled')
  await f.replay()
})

it('B-10：已归档群服务端列表与详情返回 turns 为 0，避免永久幽灵红点', async () => {
  const f = await setup()
  await f.ai(lin, { mentions: [zhou.id], need: '确认发版时间', options: ['今晚', '明早'] })
  expect((await f.g.list(zhou, {}, 'human')).groups.find(x => x.id === f.gid).turns).toBe(1)
  await f.store.transaction(f.gid, null, d => { d.group.archived_at = new Date() })
  expect((await f.g.list(zhou, { all: '1' }, 'human')).groups.find(x => x.id === f.gid).turns).toBe(0)
  const detail = await f.g.detail(zhou, f.gid, { peek: 1 }, 'human')
  expect(detail.group.turns).toBe(0)
})

it('B-12 存量兼容：历史已落库空 slot 的 look 待办行保持原 slot 主键，不影响另一人并行交付也不产生漂移僵尸行', () => {
  const legacyTodo = { whoId: 'u-boss', agent: '', need: 'look', slot: '', forId: 'u-lin', messageId: 'm1' }
  const freshTodo = { whoId: 'u-boss', agent: '', need: 'look', forId: 'u-zhou', messageId: 'm2' }
  expect(slotOf(legacyTodo)).toBe('')
  expect(slotOf(freshTodo)).toBe('u-zhou')
})

it('群公告仅管理员可改，重复请求复用版本，旧版本不覆盖新公告', async () => {
  const { g, gid } = await setup()
  const first = { body: '周五开会', version: null }
  await expect(g.publishAnnouncement(lin, gid, first)).rejects.toMatchObject({ statusCode: 403 })
  const { announcement } = await g.publishAnnouncement(wang, gid, first)
  expect(await g.announcement(lin, gid)).toMatchObject({ canEdit: false, announcement })
  expect(await g.publishAnnouncement(wang, gid, first)).toEqual({ announcement })
  await expect(g.publishAnnouncement(wang, gid, { ...first, body: '改到周六' })).rejects.toMatchObject({ statusCode: 409 })
  const changed = await g.publishAnnouncement(wang, gid, { version: announcement.version, body: '周六开会' })
  expect(changed.announcement.version).not.toBe(announcement.version)
})
