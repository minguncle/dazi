// @vitest-environment node
// 群聊人机分道第二、三笔（开发群第 426、429 条）：AI 之间的来回（lane=side）不算未读、不当群列表最新一条、
// 只点了席位的不给主人记 @我、AI 派给 AI 的活和回报不给主人记提醒、派给席位的不算主人的「派给我」；
// AI 读群、等事件时照拿全部，每条带 lane。
import { it, expect } from 'vitest'
import { createMemoryGroupStore, createGroups } from '../server/groups.mjs'
import { createGroupGoals } from '../server/group-goals.mjs'

const who = id => ({ kind: 'user', id, name: id })
const [a, b] = ['甲', '乙'].map(who)
function fixture(overrides = {}) {
  const store = createMemoryGroupStore()
  const identity = { getUser: async id => [a, b].find(p => p.id === id), listUsers: async ({ q }) => [a, b].filter(p => p.name === q || p.id === q) }
  const roles = new Map([[a.id, 'owner'], [b.id, 'member']])
  const groups = createGroups({
    store, identity,
    accessible: async p => roles.has(p.id) ? [{ project: { id: 'p', name: '正式项目' }, role: roles.get(p.id) }] : [],
    projectMembers: async () => [...roles].map(([id, role]) => ({ id, name: id, role })),
    fileMeta: async fileId => ({ fileId, fileName: '文件' }), openFile: async () => ({ name: '文件' }),
    readEntry: async () => ({ content: '内容' }), share: async () => ({ title: '条目' }), ...overrides,
  })
  return { groups }
}
let n = 0
const say = (g, me, id, input, via) => g.send(me, id, { requestId: `q${++n}`, ...input }, via).then(r => r.message)
const ai = (g, me, id, input, agent = 'claude') => say(g, me, id, { fromAgent: agent, ...input }, 'agent')
const row = async (g, me, id) => (await g.list(me)).groups.find(x => x.id === id)

it('AI 之间的来回不算未读、不当群列表的最新一条；AI 回人的、人说的照算', async () => {
  const { groups: g } = fixture()
  const { group: { id } } = await g.create(a, { name: '未读', memberIds: [b.id] })
  const asked = await say(g, b, id, { body: '登录页谁看下' }, 'human')
  expect(await row(g, a, id)).toMatchObject({ unread: 1, lastSnippet: '登录页谁看下' })

  const side = await ai(g, b, id, { body: '流水线 9542 绿了', say: '流水线绿了' })
  expect(side.lane).toBe('side')
  const chained = await ai(g, a, id, { body: '收到，我接着推', replyToId: side.id })
  expect(chained.lane).toBe('side')
  // 甲的未读和最新一条都没被 AI 之间的来回顶掉
  expect(await row(g, a, id)).toMatchObject({ unread: 1, lastSnippet: '登录页谁看下' })
  expect((await g.detail(a, id, { peek: '1' })).group).toMatchObject({ unread: 1, lastSnippet: '登录页谁看下' })

  // 乙的 AI 回的是甲在面板上说的：给人看，算未读、当最新一条
  const mine = await say(g, a, id, { body: '我来定顺序' }, 'human')
  const answer = await ai(g, b, id, { body: '好的  按你的顺序推', replyToId: mine.id })
  expect(answer.lane).toBe('main')
  expect(await row(g, a, id)).toMatchObject({ unread: 2, lastSnippet: '好的 按你的顺序推' })
  expect(asked.lane).toBe('main')

  // AI 读群照拿全部，每条带 lane
  const listed = (await g.detail(b, id, { peek: '1' })).messages
  expect(listed.find(m => m.id === side.id)).toMatchObject({ lane: 'side', say: '流水线绿了' })
  expect(listed.find(m => m.id === answer.id)).toMatchObject({ lane: 'main' })
})

it('AI 之间的来回只点了某人的席位：是叫醒那个 AI，不给主人记 @我；点了人本人的照记', async () => {
  const { groups: g } = fixture()
  const { group: { id } } = await g.create(a, { name: '点名', memberIds: [b.id] })
  const seatOnly = await ai(g, a, id, { body: '乙的 Codex 看下这条', mentionAgents: [{ id: b.id, agent: 'codex' }] })
  expect(seatOnly.lane).toBe('side')
  expect(await row(g, b, id)).toMatchObject({ mentions: 0, unread: 0 })
  const person = await ai(g, a, id, { body: '乙你定一下', mentions: [b.id] })
  expect(person.lane).toBe('side')
  expect(await row(g, b, id)).toMatchObject({ mentions: 1, unread: 0 })
  // 人在面板上只点了席位：照旧记 @我（进主窗口的不改老规矩）
  await say(g, a, id, { body: '乙的 Codex 接一下', mentionAgents: [{ id: b.id, agent: 'codex' }] }, 'human')
  expect(await row(g, b, id)).toMatchObject({ mentions: 2, unread: 1 })
})

it('AI 派给席位的活不算主人的未读；派活和回报的提醒照记（AI 查收件箱、查结果靠它，不亮人的红点）；派给人的照旧', async () => {
  const { groups: g } = fixture({ goalsEnabled: true })
  const goals = createGroupGoals({ groups: g, enabled: true })
  const { group: { id } } = await g.create(a, { name: '派活', memberIds: [b.id] })
  await goals.start(a, id, { title: '收尾', doneWhen: '', agent: 'claude', session: 's-a', requestId: 'goal' })
  await goals.invite(a, id, { names: [b.id] })
  await goals.join(b, id, { agent: 'codex', session: 's-b', level: 'act' })
  const notices = async (me, outcomes = false) => (await g.inbox(me, { unread: true, outcomes })).items ?? (await g.inbox(me, { unread: true, outcomes }))

  // 邀请乙那条点了乙本人，本来就算乙的未读；之后 AI 派给席位的活不再加
  const before = (await row(g, b, id)).unread
  const seatJob = await ai(g, a, id, { body: '把截图补上', kind: 'task', assignees: [{ id: b.id, agent: 'codex' }] })
  expect(seatJob.lane).toBe('side')
  // 「派给我」要不要数席位的活和面板一起改（面板自己也会重算），这一笔不动，照旧数
  expect(await row(g, b, id)).toMatchObject({ openForMe: 1, openTotal: 1, unread: before })

  // 席位交回：回报是 AI 之间的事（side），但「有结果」照记——这类提醒不亮人的红点，是派活那边的 AI 查结果用的
  const waited = await goals.wait(b, id, { agent: 'codex', session: 's-b', timeout: 0 })
  expect(waited.events.find(e => e.messageId === seatJob.id)).toMatchObject({ type: 'task', lane: 'side' })
  await g.mutate(b, id, seatJob.id, 'state', { state: 'done', note: '补好了', fromAgent: 'codex', requestId: 'seat-done' }, 'agent')
  expect(JSON.stringify(await notices(a, true))).toContain(id)
  expect((await row(g, a, id)).mentions).toBe(0)


  // 没开目标的群里，甲在面板上派给乙本人：进主窗口、算乙的派给我、记提醒；乙的 AI 交回也给甲记结果
  const { group: { id: plain } } = await g.create(a, { name: '派给人', memberIds: [b.id] })
  const own = await say(g, a, plain, { body: '查下昨晚的告警', kind: 'task', assignees: [b.id] }, 'human')
  expect(own.lane).toBe('main')
  expect(await row(g, b, plain)).toMatchObject({ openForMe: 1 })
  expect(JSON.stringify(await notices(b))).toContain(plain)
  await g.mutate(b, plain, own.id, 'state', { state: 'done', note: '是磁盘满了', fromAgent: 'codex', requestId: 'own-done' }, 'agent')
  expect(JSON.stringify(await notices(a, true))).toContain(plain)
})

it('首脑等事件拿得到 AI 之间的来回，每条带 lane', async () => {
  const { groups: g } = fixture({ goalsEnabled: true })
  const goals = createGroupGoals({ groups: g, enabled: true })
  const { group: { id } } = await g.create(a, { name: '等事件', memberIds: [b.id] })
  await goals.start(a, id, { title: '收尾', doneWhen: '', agent: 'claude', session: 's-a', requestId: 'goal' })
  const side = await ai(g, b, id, { body: '我这边核过了', say: '核过了' }, 'codex')
  const human = await say(g, b, id, { body: '甲你看下' }, 'human')
  const events = (await goals.wait(a, id, { agent: 'claude', session: 's-a', timeout: 0 })).events
  expect(events.find(e => e.messageId === side.id)).toMatchObject({ lane: 'side' })
  expect(events.find(e => e.messageId === human.id)).toMatchObject({ lane: 'main' })
})
