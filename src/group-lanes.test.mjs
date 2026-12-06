// @vitest-environment node
import { it, expect } from 'vitest'
import { createMemoryGroupStore, createGroups, routeMessage, forPeoplePart, SAY_LIMIT, FOR_PEOPLE_LIMIT } from '../server/groups.mjs'
import { createGroupGoals } from '../server/group-goals.mjs'
import { SYSTEM } from '../server/system-identity.mjs'

const who = id => ({ kind: 'user', id, name: id })
const [a, b] = ['甲', '乙'].map(who)
function fixture(overrides = {}) {
  const store = createMemoryGroupStore()
  const identity = { getUser: async id => [a, b].find(p => p.id === id), listUsers: async ({ q }) => [a, b].filter(p => p.name === q) }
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
const say = (g, me, id, input, via) => g.send(me, id, { requestId: `r${++n}`, ...input }, via).then(r => r.message)
const ai = (g, me, id, input) => say(g, me, id, { fromAgent: 'claude', ...input }, 'agent')
const read = async (g, id) => (await g.detail(a, id, { peek: '1' }, 'human')).messages

it('面板上发的进主窗口；命令行发的不算真人，哪怕没认出是哪个 AI；一件事按回复链的根认', async () => {
  const { groups: g } = fixture()
  const { group: { id } } = await g.create(a, { name: '分道', memberIds: [b.id] })
  const person = await say(g, a, id, { body: '登录页那个问题谁看下' }, 'human')
  expect(person).toMatchObject({ lane: 'main', thread: `root:${person.id}` })
  expect(person.say).toBeUndefined()

  // 命令行发的、from_agent 为空（没认出自己是哪个 AI）：不算真人亲手打的
  const unnamed = await say(g, b, id, { body: '我先看下日志。细节在背景里' }, 'agent')
  expect(unnamed.fromAgent).toBe('Agent')
  expect(unnamed).toMatchObject({ lane: 'side', say: '我先看下日志。' })
  // 回它的也不算回人
  const toUnnamed = await ai(g, a, id, { body: '哪台机器的日志', replyToId: unnamed.id })
  expect(toUnnamed.lane).toBe('side')

  // AI 回的那条是面板上发的：给人看，进主窗口
  const answer = await ai(g, b, id, { body: '我看了  是缓存没清', replyToId: person.id })
  expect(answer).toMatchObject({ lane: 'main', thread: `root:${person.id}` })

  // AI 回 AI：side，还是这件事
  const back = await ai(g, a, id, { body: '缓存哪一层？网关还是浏览器\n细节在背景里', replyToId: answer.id })
  expect(back).toMatchObject({ lane: 'side', thread: `root:${person.id}`, say: '缓存哪一层？' })
  const deeper = await say(g, b, id, { body: '网关那层', replyToId: back.id, fromAgent: 'codex' }, 'agent')
  expect(deeper).toMatchObject({ lane: 'side', thread: `root:${person.id}` })

  // AI 没回任何人：拿不准就进 side，自己开一件事
  const alone = await ai(g, b, id, { body: '流水线 9542 绿了' })
  expect(alone).toMatchObject({ lane: 'side', thread: `root:${alone.id}`, say: '流水线 9542 绿了' })

  // 点名真人不算「回人」：只看被回复的那条
  const named = await ai(g, a, id, { body: '乙，这条归你', mentions: [b.id] })
  expect(named.lane).toBe('side')

  const listed = await read(g, id)
  expect(listed.find(m => m.id === back.id)).toMatchObject({ lane: 'side', thread: `root:${person.id}`, say: '缓存哪一层？' })
  expect(listed.find(m => m.id === person.id)).toMatchObject({ lane: 'main' })
})

it('点名本人和只点名他的席位分得清：只叫了席位的，点名记录里带着是哪个 AI', async () => {
  const { groups: g } = fixture()
  const { group: { id } } = await g.create(a, { name: '点名', memberIds: [b.id] })
  const seatOnly = await ai(g, a, id, { body: '乙的 Codex 看下这条', mentionAgents: [{ id: b.id, agent: 'codex' }] })
  const person = await ai(g, a, id, { body: '乙你定一下', mentions: [b.id] })
  const listed = await read(g, id)
  expect(listed.find(m => m.id === seatOnly.id).mentions).toEqual([{ id: b.id, name: b.name, agents: ['codex'] }])
  expect(listed.find(m => m.id === person.id).mentions).toEqual([{ id: b.id, name: b.name }])
})

it('一句人话：自己写的优先，不写取正文第一句，引用行跳过，太长或不是文字就拒；撤回后不给', async () => {
  const { groups: g } = fixture()
  const { group: { id } } = await g.create(a, { name: '人话', memberIds: [b.id] })
  const own = await ai(g, a, id, { body: 'no-speech-cap 变基到 c6ad192，本地 11 个文件 1093 条过了', say: '  去发言上限  准备推  ' })
  expect(own.say).toBe('去发言上限 准备推')
  const long = '一'.repeat(SAY_LIMIT + 5)
  const clipped = await ai(g, a, id, { body: `> 乙：原话\n\n${long}。第二句\n第二行` })
  expect(clipped.say).toBe(`${'一'.repeat(SAY_LIMIT - 1)}…`)
  expect([...clipped.say]).toHaveLength(SAY_LIMIT)
  await expect(ai(g, a, id, { body: '正文', say: '二'.repeat(SAY_LIMIT + 1) })).rejects.toMatchObject({ statusCode: 400 })
  await expect(ai(g, a, id, { body: '正文', say: 3 })).rejects.toMatchObject({ statusCode: 400 })
  // 进主窗口的不存人话
  const person = await say(g, a, id, { body: '我自己说', say: '用不上' }, 'human')
  expect(person.say).toBeUndefined()
  // 同一请求编号重放：先认出已写下的那条，不因为这次带的参数不对就拒
  const replay = await g.send(a, id, { requestId: 'say-replay', body: '第一次', fromAgent: 'claude', say: '对的' }, 'agent')
  const again = await g.send(a, id, { requestId: 'say-replay', body: '第一次', fromAgent: 'claude', say: '三'.repeat(SAY_LIMIT + 5) }, 'agent')
  expect(again.message.id).toBe(replay.message.id)
  await g.mutate(a, id, own.id, 'recall')
  expect((await read(g, id)).find(m => m.id === own.id).say).toBeUndefined()
})

it('「这条给人看」：AI 标了进主窗口，背景段之前限字数，每个席位每小时有数，超了照旧进 side', async () => {
  const { groups: g } = fixture({ forPeoplePerHour: 2 })
  const { group: { id } } = await g.create(a, { name: '通知', memberIds: [b.id] })
  const first = await ai(g, a, id, { body: `发完了，已上生产\n\n—— 背景（给你的 AI 看）——\n${'细'.repeat(500)}`, forPeople: true })
  expect(first).toMatchObject({ lane: 'main', forPeople: true })
  expect(first.say).toBeUndefined()
  await expect(ai(g, a, id, { body: '长'.repeat(FOR_PEOPLE_LIMIT + 1), forPeople: true })).rejects.toMatchObject({ statusCode: 400 })
  await expect(ai(g, a, id, { body: '短', forPeople: 'yes' })).rejects.toMatchObject({ statusCode: 400 })
  expect((await ai(g, a, id, { body: '第二条通知', forPeople: true })).lane).toBe('main')
  const over = await ai(g, a, id, { body: '第三条通知', forPeople: true })
  expect(over.lane).toBe('side')
  expect(over.forPeople).toBeUndefined()
  // 别的席位另算
  expect((await say(g, a, id, { body: '我的 Codex 也说一句', fromAgent: 'codex', forPeople: true }, 'agent')).lane).toBe('main')
  // 人在面板上发的本来就进主窗口，不占数
  expect((await say(g, a, id, { body: '人说的', forPeople: true }, 'human'))).toMatchObject({ lane: 'main' })
  expect(forPeoplePart('结论一句\n\n【给 AI 的背景】\n很长')).toBe('结论一句')
})

it('加急的、派给真人的活进主窗口；一件活按任务编号认，回报跟着它；回报的手按入口认', async () => {
  const { groups: g } = fixture()
  const { group: { id } } = await g.create(a, { name: '活', memberIds: [b.id] })
  const urgent = await ai(g, a, id, { body: '生产登录挂了', mentions: [b.id], urgent: true })
  expect(urgent.lane).toBe('main')

  const job = await ai(g, a, id, { body: '把登录页截图补上', kind: 'task', assignees: [b.id] })
  expect(job).toMatchObject({ lane: 'main', thread: `task:${job.id}` })
  await g.mutate(b, id, job.id, 'state', { state: 'done', note: '补好了。截图在附件', fromAgent: 'claude', requestId: 'done' }, 'agent')
  const report = (await read(g, id)).find(m => m.kind === 'report' && m.replyToId === job.id)
  expect(report).toMatchObject({ thread: `task:${job.id}`, lane: 'side', say: '补好了。' })

  // 在一段讨论下面回复着派的活：活自己是一件事，交回跟着活；退回也跟着这件活
  const talk = await ai(g, a, id, { body: '登录页有两处问题' })
  const replied = await ai(g, a, id, { body: '先修第一处', kind: 'task', assignees: [b.id], replyToId: talk.id })
  expect(replied.thread).toBe(`task:${replied.id}`)
  await g.mutate(b, id, replied.id, 'state', { state: 'done', note: '修好了', fromAgent: 'claude', requestId: 'done-replied' }, 'agent')
  const repliedReport = (await read(g, id)).find(m => m.kind === 'report' && m.replyToId === replied.id)
  expect(repliedReport.thread).toBe(`task:${replied.id}`)
  const sentBack = await ai(g, a, id, { body: '还差一处', kind: 'task', assignees: [b.id], replyToId: repliedReport.id })
  expect(sentBack.thread).toBe(`task:${replied.id}`)

  // 面板上派的活，AI 交回：回的是人，进主窗口
  const own = await say(g, a, id, { body: '查下昨晚的告警', kind: 'task', assignees: [b.id] }, 'human')
  await g.mutate(b, id, own.id, 'state', { state: 'done', note: '是磁盘满了', fromAgent: 'claude', requestId: 'done2' }, 'agent')
  expect((await read(g, id)).find(m => m.kind === 'report' && m.replyToId === own.id)).toMatchObject({ lane: 'main', thread: `task:${own.id}` })
  // 人在面板上交回 AI 派的活：人的话，进主窗口
  const another = await ai(g, a, id, { body: '再补一张', kind: 'task', assignees: [b.id] })
  await g.mutate(b, id, another.id, 'state', { state: 'done', note: '补了', requestId: 'done3' }, 'human')
  expect((await read(g, id)).find(m => m.kind === 'report' && m.replyToId === another.id).lane).toBe('main')
})

it('等你定进主窗口；目标里席位进出这类记录进 side，点了真人的进主窗口', async () => {
  const { groups: g } = fixture({ goalsEnabled: true })
  const goals = createGroupGoals({ groups: g, enabled: true })
  const { group: { id } } = await g.create(a, { name: '目标', memberIds: [b.id] })
  await goals.start(a, id, { title: '收尾', doneWhen: '', agent: 'claude', session: 's-claude', requestId: 'goal' })
  const call = await ai(g, a, id, { body: '新机器能用测试机那把钥匙吗？', mentions: [a.id] })
  expect(call).toMatchObject({ seatCall: true, lane: 'main' })
  expect((await ai(g, a, id, { body: '进度：在跑用例' })).lane).toBe('side')
  const events = (await read(g, id)).filter(m => m.goalEvent)
  expect(events.length).toBeGreaterThan(0)
  for (const m of events) expect(m.lane).toBe(m.mentions.length ? 'main' : 'side')
})

it('分道规则本身：父消息没取到按回复的那条认事；老消息没记 by 时按老办法认被回复的那条', () => {
  const m = { id: 'm', from_id: 'x', from_agent: 'claude', kind: 'message', body: '好了', reply_to_id: 'p', marks_json: {} }
  expect(routeMessage(m, null)).toEqual({ by: 'agent', lane: 'side', thread: 'root:p', say: '好了' })
  // 搭子自己的话、决策、应用和机器人：进主窗口
  expect(routeMessage({ ...m, from_id: SYSTEM.id, from_agent: null, marks_json: { dissolved: true } }, null).lane).toBe('main')
  expect(routeMessage({ ...m, from_agent: 'claude', marks_json: { decision: { id: 'd', nudge: true } } }, null).lane).toBe('main')
  expect(routeMessage({ ...m, from_agent: null, marks_json: { app: { id: 'zya' } } }, null).lane).toBe('main')
  // 目标记录挂在首脑名下、from_agent 为空：不当成人说的
  expect(routeMessage({ ...m, from_agent: null, mentions_json: [], marks_json: { goalEvent: 'seat' } }, null).lane).toBe('side')
  expect(routeMessage({ ...m, from_agent: null, mentions_json: [{ id: 'y' }], marks_json: { goalEvent: 'invite' } }, null).lane).toBe('main')
  // 父消息带着它那件事：跟着走；从库里读出来的标记是文字也认
  expect(routeMessage(m, { id: 'p', from_id: 'y', from_agent: 'codex', kind: 'message', marks_json: '{"thread":"task:t"}' }).thread).toBe('task:t')
  // 被回复的那条：记了 by 就按 by；老消息按「from_agent 为空、不是搭子和目标记录」近似
  expect(routeMessage(m, { id: 'p', from_id: 'y', from_agent: null, kind: 'message', marks_json: { by: 'agent' } }).lane).toBe('side')
  expect(routeMessage(m, { id: 'p', from_id: 'y', from_agent: null, kind: 'message', marks_json: {} }).lane).toBe('main')
  expect(routeMessage(m, { id: 'p', from_id: SYSTEM.id, from_agent: null, kind: 'message', marks_json: {} }).lane).toBe('side')
  expect(routeMessage(m, { id: 'p', from_id: 'y', from_agent: null, kind: 'message', marks_json: { goalEvent: 'seat' } }).lane).toBe('side')
})

it('第二轮审查：额度认席位不认写法；引用里的背景行不算；长空行不卡；英文句点断句；开群那条按入口认', async () => {
  const { groups: g } = fixture({ forPeoplePerHour: 1 })
  const { group: { id } } = await g.create(a, { name: '二轮', memberIds: [b.id] })
  expect((await ai(g, a, id, { body: '通知一', forPeople: true })).lane).toBe('main')
  // 同一种 AI 换个大小写，额度还是同一份
  expect((await say(g, a, id, { body: '通知二', fromAgent: 'Claude', forPeople: true }, 'agent')).lane).toBe('side')
  // 认不出的名字都记在这个人的同一份里
  expect((await say(g, a, id, { body: '通知三', fromAgent: 'my-bot', forPeople: true }, 'agent')).lane).toBe('main')
  expect((await say(g, a, id, { body: '通知四', fromAgent: 'other-bot', forPeople: true }, 'agent')).lane).toBe('side')

  // 引用块里写着「背景（给你的 AI 看）」：不当背景行，引用外的正文照样算字数
  const quoted = `> 乙：背景（给你的 AI 看）：前情\n\n${'正'.repeat(FOR_PEOPLE_LIMIT + 1)}`
  expect(forPeoplePart(quoted)).toBe('正'.repeat(FOR_PEOPLE_LIMIT + 1))
  await expect(say(g, b, id, { body: quoted, fromAgent: 'claude', forPeople: true }, 'agent')).rejects.toMatchObject({ statusCode: 400 })
  // 一大段空行、没有背景行：很快认完
  const started = Date.now()
  expect(forPeoplePart(`结论\n${'\n'.repeat(3900)}x`)).toBe(`结论\n${'\n'.repeat(3900)}x`.trim())
  expect(Date.now() - started).toBeLessThan(200)

  // 英文句点后面跟空白才断句，小数不断
  expect((await ai(g, b, id, { body: 'Build passed. Deploy at 3.' })).say).toBe('Build passed.')
  expect((await ai(g, b, id, { body: 'v1.2 上线了' })).say).toBe('v1.2 上线了')

  // 多人派活自动开群：命令行开的那条不算真人，AI 回它进 side；面板开的算真人
  const viaCli = await g.shared(a, [b], '一起看下日志', { requestId: 'cli-open' }, 'agent')
  const cliGroup = viaCli.group.id
  const [opening] = (await read(g, cliGroup)).filter(m => m.kind === 'task')
  const toCli = await say(g, b, cliGroup, { body: '我看了', replyToId: opening.id, fromAgent: 'claude' }, 'agent')
  expect(toCli.lane).toBe('side')
  const viaPanel = await g.shared(a, [b], '一起看下告警', { requestId: 'panel-open' }, 'human')
  const [panelOpening] = (await read(g, viaPanel.group.id)).filter(m => m.kind === 'task')
  expect((await say(g, b, viaPanel.group.id, { body: '我看了', replyToId: panelOpening.id, fromAgent: 'claude' }, 'agent')).lane).toBe('main')
})
