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

  // AI 回的那条是面板上发的：因是 AI 发出，一律收进右侧 side，并归到真人起头那件事的 thread 下
  const answer = await ai(g, b, id, { body: '我看了  是缓存没清', replyToId: person.id })
  expect(answer).toMatchObject({ lane: 'side', thread: `root:${person.id}`, say: '我看了  是缓存没清' })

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

it('「纯人工群通知」（humanNotice）才进主窗口，旧 --for-people 改收进右侧并带重要进展标记；非纯通知拒用 humanNotice', async () => {
  const { groups: g } = fixture({ forPeoplePerHour: 2 })
  const { group: { id } } = await g.create(a, { name: '通知', memberIds: [b.id] })
  // 旧 --for-people：收进右侧（side）并保留 forPeople 标记与一句人话，不占人类主窗口
  const legacy = await ai(g, a, id, { body: `发完了，已上生产\n\n—— 背景（给你的 AI 看）——\n${'细'.repeat(500)}`, forPeople: true })
  expect(legacy).toMatchObject({ lane: 'side', forPeople: true, say: '发完了，已上生产' })
  await expect(ai(g, a, id, { body: '长'.repeat(FOR_PEOPLE_LIMIT + 1), forPeople: true })).rejects.toMatchObject({ statusCode: 400 })
  await expect(ai(g, a, id, { body: '短', forPeople: 'yes' })).rejects.toMatchObject({ statusCode: 400 })

  // 专门口子 humanNotice：不带任务、不回复、不点名 AI 的纯人工群通知进主窗口
  const notice1 = await ai(g, a, id, { body: `下午三点开周会\n\n—— 背景（给你的 AI 看）——\n${'细'.repeat(500)}`, humanNotice: true })
  expect(notice1).toMatchObject({ lane: 'main', humanNotice: true })
  expect(notice1.say).toBeUndefined()
  await expect(ai(g, a, id, { body: '长'.repeat(FOR_PEOPLE_LIMIT + 1), humanNotice: true })).rejects.toMatchObject({ statusCode: 400 })
  await expect(ai(g, a, id, { body: '短', humanNotice: 'yes' })).rejects.toMatchObject({ statusCode: 400 })
  // 带任务、回复、点名 AI、带在等均拒绝 humanNotice
  await expect(ai(g, a, id, { body: '派个活', kind: 'task', assignees: [b.id], humanNotice: true })).rejects.toMatchObject({ statusCode: 400 })
  await expect(ai(g, a, id, { body: '回一句', replyToId: notice1.id, humanNotice: true })).rejects.toMatchObject({ statusCode: 400 })
  await expect(ai(g, a, id, { body: '叫一下', mentionAgents: [{ id: b.id, agent: 'codex' }], humanNotice: true })).rejects.toMatchObject({ statusCode: 400 })
  await expect(ai(g, a, id, { body: '在等', waiting: '门禁', humanNotice: true })).rejects.toMatchObject({ statusCode: 400 })

  expect((await ai(g, a, id, { body: '第二条纯通知', humanNotice: true })).lane).toBe('main')
  const over = await ai(g, a, id, { body: '第三条纯通知', humanNotice: true })
  expect(over.lane).toBe('side')
  expect(over.humanNotice).toBeUndefined()
  // 别的席位另算
  expect((await say(g, a, id, { body: '我的 Codex 也发一条纯通知', fromAgent: 'codex', humanNotice: true }, 'agent')).lane).toBe('main')
  // 人在面板上发的本来就进主窗口，不占数
  expect((await say(g, a, id, { body: '人说的', humanNotice: true }, 'human'))).toMatchObject({ lane: 'main' })
  expect(forPeoplePart('结论一句\n\n【给 AI 的背景】\n很长')).toBe('结论一句')
})

it('AI 发的加急、派活、完成回报全部收进右侧 side；真人发的派活与回报进主窗口；一件活按任务编号认', async () => {
  const { groups: g } = fixture()
  const { group: { id } } = await g.create(a, { name: '活', memberIds: [b.id] })
  const urgent = await ai(g, a, id, { body: '生产登录挂了', mentions: [b.id], urgent: true })
  expect(urgent.lane).toBe('side')

  const job = await ai(g, a, id, { body: '把登录页截图补上', kind: 'task', assignees: [b.id] })
  expect(job).toMatchObject({ lane: 'side', thread: `task:${job.id}`, say: '把登录页截图补上' })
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

  // 面板上派的活：真人发出进主窗口；AI 交回回报收进右侧 side，不占主窗口
  const own = await say(g, a, id, { body: '查下昨晚的告警', kind: 'task', assignees: [b.id] }, 'human')
  expect(own.lane).toBe('main')
  await g.mutate(b, id, own.id, 'state', { state: 'done', note: '是磁盘满了', fromAgent: 'claude', requestId: 'done2' }, 'agent')
  expect((await read(g, id)).find(m => m.kind === 'report' && m.replyToId === own.id)).toMatchObject({ lane: 'side', thread: `task:${own.id}`, say: '是磁盘满了' })
  // 人在面板上交回 AI 派的活：人的话，进主窗口
  const another = await ai(g, a, id, { body: '再补一张', kind: 'task', assignees: [b.id] })
  await g.mutate(b, id, another.id, 'state', { state: 'done', note: '补了', requestId: 'done3' }, 'human')
  expect((await read(g, id)).find(m => m.kind === 'report' && m.replyToId === another.id).lane).toBe('main')
})

it('一个人和自己的 AI 商量不占群主窗口：只点本人的等你定、本人回它、AI 接着回本人，都进 side；本人照旧标红看得到', async () => {
  const { groups: g } = fixture({ goalsEnabled: true })
  const goals = createGroupGoals({ groups: g, enabled: true, allowLegacyOrdinary: true })
  const { group: { id } } = await g.create(a, { name: '目标', memberIds: [b.id] })
  await goals.start(a, id, { title: '收尾', doneWhen: '', agent: 'claude', session: 's-claude', requestId: 'goal' })
  const call = await ai(g, a, id, { body: '甲，新机器能用测试机那把钥匙吗？要你点头我再配', mentions: [a.id] })
  expect(call).toMatchObject({ seatCall: true, lane: 'side', ownTalk: 'ask', say: '甲，新机器能用测试机那把钥匙吗？' })
  // 本人那边：侧栏标红、输入框上方那行照旧有它，也照旧记一条 @我
  const mine = await g.detail(a, id, { peek: '1' }, 'human')
  expect(mine.seatCalls.map(m => m.id)).toContain(call.id)
  expect((await g.list(a)).groups.find(x => x.id === id)).toMatchObject({ calls: 1 })
  // 群里别人那边：不算未读、不当最新一条
  expect((await g.list(b)).groups.find(x => x.id === id)).toMatchObject({ unread: 0 })
  // 本人在面板上回它：也只是他和自己 AI 之间的事
  const yes = await say(g, a, id, { body: '同意', replyToId: call.id }, 'human')
  expect(yes).toMatchObject({ lane: 'side', ownTalk: 'answer', thread: `root:${call.id}`, say: '同意' })
  expect((await read(g, id)).find(m => m.id === call.id)).toMatchObject({ callDone: true })
  // AI 接着回本人这句：还是 side
  const go = await ai(g, a, id, { body: '好，开始配', replyToId: yes.id })
  expect(go).toMatchObject({ lane: 'side', ownTalk: 'follow' })
  expect((await g.list(b)).groups.find(x => x.id === id)).toMatchObject({ unread: 0 })

  // AI 发的所有等你定与跟进全部进 side；本人答公开等你定（点了别人）时因为是真人发且不属 onlyOwn，进主窗口
  const both = await ai(g, a, id, { body: '甲和乙定一下用哪把钥匙', mentions: [a.id, b.id] })
  expect(both).toMatchObject({ seatCall: true, lane: 'side' })
  expect(both.ownTalk).toBeUndefined()
  const pick = await say(g, a, id, { body: '新开一把', replyToId: both.id }, 'human')
  expect(pick.lane).toBe('main')
  expect(pick.ownTalk).toBeUndefined()
  expect((await ai(g, a, id, { body: '好，按新开的配', replyToId: pick.id })).lane).toBe('side')
  const shown = await ai(g, a, id, { body: '钥匙定好了：用新开的那把', mentions: [a.id], forPeople: true })
  expect(shown.lane).toBe('side')
  expect((await say(g, a, id, { body: '好', replyToId: shown.id }, 'human')).lane).toBe('side')
  // 本人回自己席位时顺手点了别人：是说给别人听的，进主窗口
  const call2 = await ai(g, a, id, { body: '要不要请乙一起看？', mentions: [a.id] })
  expect((await say(g, a, id, { body: '乙一起看下', replyToId: call2.id, mentions: [b.id] }, 'human')).lane).toBe('main')
  // 别人回甲席位的等你定：不是甲和自己 AI 的事，进主窗口
  const call3 = await ai(g, a, id, { body: '先发哪个？', mentions: [a.id] })
  expect((await say(g, b, id, { body: '先发登录页', replyToId: call3.id }, 'human')).lane).toBe('main')
  // AI 回本人在主窗口说的话：同样收进右侧 side，不占人类主窗口
  const open = await say(g, a, id, { body: '大家看下这个方案' }, 'human')
  expect((await ai(g, a, id, { body: '方案三处要改，细节在背景里', replyToId: open.id })).lane).toBe('side')

  expect((await ai(g, a, id, { body: '进度：在跑用例' })).lane).toBe('side')
  const events = (await read(g, id)).filter(m => m.goalEvent)
  expect(events.length).toBeGreaterThan(0)
  for (const m of events) expect(m.lane).toBe('side')
})

it('自己人商量的分法本身：只认普通消息；撤回的父消息、别人的父消息、派活和回报都不算', () => {
  const base = { id: 'm', from_id: 'x', kind: 'message', body: '同意', mentions_json: [], marks_json: {} }
  const call = { id: 'c', from_id: 'x', from_agent: 'claude', kind: 'message', mentions_json: [{ id: 'x' }], marks_json: { call: true, lane: 'side', by: 'agent' } }
  expect(routeMessage({ ...base, reply_to_id: 'c' }, call, { by: 'human' }).lane).toBe('side')
  expect(routeMessage({ ...base, reply_to_id: 'c' }, { ...call, recalled_at: new Date() }, { by: 'human' }).lane).toBe('main')
  expect(routeMessage({ ...base, from_id: 'y', reply_to_id: 'c' }, call, { by: 'human' }).lane).toBe('main')
  expect(routeMessage({ ...base, kind: 'task', reply_to_id: 'c' }, call, { by: 'human' }).lane).toBe('main')
  // 老的等你定（上线前进了主窗口，标记里没 lane）：本人回它也算自己人商量
  expect(routeMessage({ ...base, reply_to_id: 'c' }, { ...call, marks_json: { call: true } }, { by: 'human' }).lane).toBe('side')
  // AI 发出的回复无论父消息在不在主窗口，一律收进 side
  const yes = { id: 'y1', from_id: 'x', kind: 'message', mentions_json: [], marks_json: { by: 'human', lane: 'side', own: 'answer' } }
  expect(routeMessage({ ...base, from_agent: 'claude', reply_to_id: 'y1' }, yes, { by: 'agent' }).lane).toBe('side')
  expect(routeMessage({ ...base, from_agent: 'claude', reply_to_id: 'y1' }, { ...yes, marks_json: { by: 'human', lane: 'main' } }, { by: 'agent' }).lane).toBe('side')
  // 命令行没认出是哪个 AI 回的（by=agent、from_agent 空）：不算本人答复，不标 answer
  expect(routeMessage({ ...base, reply_to_id: 'c' }, call, { by: 'agent' }).own).toBeUndefined()
  // 回的时候 @ 了群应用：是说给应用听的，不算自己人商量
  expect(routeMessage({ ...base, reply_to_id: 'c', marks_json: { apps: [{ id: 'zya_1', name: '报销助手' }] } }, call, { by: 'human' }).lane).toBe('main')
  // AI 发的等你定一律收进 side
  expect(routeMessage({ ...base, from_agent: 'claude', mentions_json: [{ id: 'x' }], marks_json: { call: true } }, null, { by: 'agent' }).lane).toBe('side')
  expect(routeMessage({ ...base, from_agent: 'claude', mentions_json: [{ id: 'x' }, { id: 'y' }], marks_json: { call: true } }, null, { by: 'agent' }).lane).toBe('side')
  expect(routeMessage({ ...base, from_agent: 'claude', mentions_json: [{ id: 'x' }], marks_json: { call: true, all: true } }, null, { by: 'agent' }).lane).toBe('side')
})

it('分道规则本身：父消息没取到按回复的那条认事；AI 回复一律进 side', () => {
  const m = { id: 'm', from_id: 'x', from_agent: 'claude', kind: 'message', body: '好了', reply_to_id: 'p', marks_json: {} }
  expect(routeMessage(m, null)).toEqual({ by: 'agent', lane: 'side', thread: 'root:p', say: '好了' })
  // 搭子自己的话、决策、应用和机器人：进主窗口
  expect(routeMessage({ ...m, from_id: SYSTEM.id, from_agent: null, marks_json: { dissolved: true } }, null).lane).toBe('main')
  expect(routeMessage({ ...m, from_agent: 'claude', marks_json: { decision: { id: 'd', nudge: true } } }, null).lane).toBe('main')
  expect(routeMessage({ ...m, from_agent: null, marks_json: { app: { id: 'zya' } } }, null).lane).toBe('main')
  // 目标记录挂在首脑名下、from_agent 为空：全部进 side
  expect(routeMessage({ ...m, from_agent: null, mentions_json: [], marks_json: { goalEvent: 'seat' } }, null).lane).toBe('side')
  expect(routeMessage({ ...m, from_agent: null, mentions_json: [{ id: 'y' }], marks_json: { goalEvent: 'invite' } }, null).lane).toBe('side')
  // 父消息带着它那件事：跟着走；从库里读出来的标记是文字也认
  expect(routeMessage(m, { id: 'p', from_id: 'y', from_agent: 'codex', kind: 'message', marks_json: '{"thread":"task:t"}' }).thread).toBe('task:t')
  // AI 回复无论父消息是谁发的，均收进 side
  expect(routeMessage(m, { id: 'p', from_id: 'y', from_agent: null, kind: 'message', marks_json: { by: 'agent' } }).lane).toBe('side')
  expect(routeMessage(m, { id: 'p', from_id: 'y', from_agent: null, kind: 'message', marks_json: {} }).lane).toBe('side')
  expect(routeMessage(m, { id: 'p', from_id: SYSTEM.id, from_agent: null, kind: 'message', marks_json: {} }).lane).toBe('side')
  expect(routeMessage(m, { id: 'p', from_id: 'y', from_agent: null, kind: 'message', marks_json: { goalEvent: 'seat' } }).lane).toBe('side')
})

it('第二轮审查：humanNotice 额度认席位不认写法；引用里的背景行不算；长空行不卡；英文句点断句；开群那条按入口认', async () => {
  const { groups: g } = fixture({ forPeoplePerHour: 1 })
  const { group: { id } } = await g.create(a, { name: '二轮', memberIds: [b.id] })
  expect((await ai(g, a, id, { body: '通知一', humanNotice: true })).lane).toBe('main')
  // 同一种 AI 换个大小写，额度还是同一份
  expect((await say(g, a, id, { body: '通知二', fromAgent: 'Claude', humanNotice: true }, 'agent')).lane).toBe('side')
  // 认不出的名字都记在这个人的同一份里
  expect((await say(g, a, id, { body: '通知三', fromAgent: 'my-bot', humanNotice: true }, 'agent')).lane).toBe('main')
  expect((await say(g, a, id, { body: '通知四', fromAgent: 'other-bot', humanNotice: true }, 'agent')).lane).toBe('side')

  // 引用块里写着「背景（给你的 AI 看）」：不当背景行，引用外的正文照样算字数
  const quoted = `> 乙：背景（给你的 AI 看）：前情\n\n${'正'.repeat(FOR_PEOPLE_LIMIT + 1)}`
  expect(forPeoplePart(quoted)).toBe('正'.repeat(FOR_PEOPLE_LIMIT + 1))
  await expect(say(g, b, id, { body: quoted, fromAgent: 'claude', humanNotice: true }, 'agent')).rejects.toMatchObject({ statusCode: 400 })
  // 一大段空行、没有背景行：很快认完
  const started = Date.now()
  expect(forPeoplePart(`结论\n${'\n'.repeat(3900)}x`)).toBe(`结论\n${'\n'.repeat(3900)}x`.trim())
  expect(Date.now() - started).toBeLessThan(200)

  // 英文句点后面跟空白才断句，小数不断
  expect((await ai(g, b, id, { body: 'Build passed. Deploy at 3.' })).say).toBe('Build passed.')
  expect((await ai(g, b, id, { body: 'v1.2 上线了' })).say).toBe('v1.2 上线了')

  // 多人派活自动开群：命令行开的那条进 side；面板开的算真人进 main；AI 回复一律进 side
  const viaCli = await g.shared(a, [b], '一起看下日志', { requestId: 'cli-open' }, 'agent')
  const cliGroup = viaCli.group.id
  const [opening] = (await read(g, cliGroup)).filter(m => m.kind === 'task')
  expect(opening.lane).toBe('side')
  const toCli = await say(g, b, cliGroup, { body: '我看了', replyToId: opening.id, fromAgent: 'claude' }, 'agent')
  expect(toCli.lane).toBe('side')
  const viaPanel = await g.shared(a, [b], '一起看下告警', { requestId: 'panel-open' }, 'human')
  const [panelOpening] = (await read(g, viaPanel.group.id)).filter(m => m.kind === 'task')
  expect(panelOpening.lane).toBe('main')
  expect((await say(g, b, viaPanel.group.id, { body: '我看了', replyToId: panelOpening.id, fromAgent: 'claude' }, 'agent')).lane).toBe('side')
})

it('一轮审查回归：humanNotice 拒绝与 seatCall/mentionApps 混用；匿名 CLI 透传 by=agent；超 50 条分页的已结项根任务由 threadRoots 补齐', async () => {
  const { groups: g } = fixture({ goalsEnabled: true })
  const goals = createGroupGoals({ groups: g, enabled: true, allowLegacyOrdinary: true })
  const { group: { id } } = await g.create(a, { name: '一轮审查回归', memberIds: [b.id] })
  await goals.start(a, id, { title: '验证', doneWhen: '', agent: 'claude', session: 's-reg', requestId: 'g-reg' })

  // 1. 在跑目标的席位 @ 本人（会成为 seatCall）时禁止叠加 humanNotice
  await expect(say(g, a, id, { body: '甲，这条要拍板吗？', fromAgent: 'claude', mentions: [a.id], humanNotice: true }, 'agent')).rejects.toMatchObject({ statusCode: 400 })
  // 2. routeMessage 兜底：即便 marks.call 或 marks.apps 存在，humanNotice 也绝不生效
  expect(routeMessage({ id: 'x', from_id: a.id, from_agent: 'claude', kind: 'message', body: 'hi', marks_json: { call: true } }, null, { by: 'agent', humanNotice: true })).toMatchObject({ lane: 'side' })
  expect(routeMessage({ id: 'x', from_id: a.id, from_agent: 'claude', kind: 'message', body: 'hi', marks_json: { apps: [{ id: 'app1', name: 'A' }] } }, null, { by: 'agent', humanNotice: true })).toMatchObject({ lane: 'side' })

  // 3. 匿名 CLI AI 消息（无 fromAgent）透传 by: 'agent'
  const unnamed = await say(g, b, id, { body: '匿名 CLI 回复' }, 'agent')
  expect(unnamed).toMatchObject({ by: 'agent', lane: 'side' })
  expect(unnamed.fromAgent).toBe('Agent')

  // 4. 根任务结项后滚出最近 50 条分页，但有最新讨论结果引用它：detail.threadRoots 仍带回已结项根任务
  const { group: { id: id2 } } = await g.create(a, { name: '跨页根任务', memberIds: [b.id] })
  const rootTask = await ai(g, a, id2, { body: '旧根任务：排查缓存穿透', say: '排查缓存穿透', kind: 'task', assignees: [b.id] })
  await g.mutate(b, id2, rootTask.id, 'state', { state: 'done', note: '已修完', fromAgent: 'codex', requestId: 'reg-done' }, 'agent')
  for (let i = 0; i < 52; i++) {
    await say(g, b, id2, { body: `闲聊 ${i}` }, 'human')
  }
  await g.discussionPost(b, id2, rootTask.id, { requestId: 'reg-post', body: '已归档最终复盘报告', main: true }, 'agent')
  const det = await g.detail(a, id2, { limit: 50, peek: '1' })
  expect(det.messages.some(m => m.id === rootTask.id)).toBe(false)
  expect(det.openTasks.some(m => m.id === rootTask.id)).toBe(false)
  expect(det.threadRoots.find(m => m.id === rootTask.id)).toMatchObject({ id: rootTask.id, seq: rootTask.seq, kind: 'task', task: { done: 1, open: 0 } })
})
