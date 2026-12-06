import { errorMessage } from '../server/i18n/index.mjs'
// @vitest-environment node
// 群聊人机分道第 4 笔（开发群第 438 条）：AI 报进度带「在等什么」（20 字内，可带群里另一件任务的编号），
// 发消息的存在 marks.wait，--working 的存在指派记录上，下一次 --working 不带、做完、不做都清掉；
// 等你定带最多 3 个选项，超了拒并说清，只收在等你定那类上，照旧进主窗口。
import { it, expect } from 'vitest'
import { createMemoryGroupStore, createGroups, WAIT_LIMIT, OPTIONS_LIMIT } from '../server/groups.mjs'
import { createGroupGoals } from '../server/group-goals.mjs'
import { createMemoryMessageStore, createMessages } from '../server/messages.mjs'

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
  return { groups, identity }
}
let n = 0
const say = (g, me, id, input, via) => g.send(me, id, { requestId: `w${++n}`, ...input }, via).then(r => r.message)
const ai = (g, me, id, input, agent = 'claude') => say(g, me, id, { fromAgent: agent, ...input }, 'agent')
const fail = p => p.then(() => null, error => ({ ...error, message: errorMessage(error, 'zh-CN') }))
const state = (g, me, id, mid, input, via = 'agent') =>
  g.mutate(me, id, mid, 'state', { requestId: `s${++n}`, fromAgent: 'claude', ...input }, via).then(r => r.message)
const state_ = (...args) => state(...args)
const person = (m, uid) => m.task.people.find(p => p.id === uid)
const read = async (g, id) => (await g.detail(a, id, { peek: '1' }, 'human')).messages

it('发消息带「在等什么」：存下、读群带出来；可带群里另一件任务；撤回后不再带', async () => {
  const { groups: g } = fixture()
  const { group: { id } } = await g.create(a, { name: '在等', memberIds: [b.id] })
  const task = await say(g, a, id, { body: '把登录页修了', kind: 'task', assignees: [b.id] }, 'human')
  const plain = await ai(g, b, id, { body: '先看日志', waiting: '  等  流水线 ', say: '先看日志' })
  // 空白按「给人看的一句」那套收成一个
  expect(plain.wait).toEqual({ what: '等 流水线' })
  const linked = await ai(g, b, id, { body: '登录页修完再接着发版', waiting: '等登录页那件', waitRef: task.id })
  expect(linked.wait).toEqual({ what: '等登录页那件', ref: task.id })
  const listed = await read(g, id)
  expect(listed.find(m => m.id === linked.id).wait).toEqual({ what: '等登录页那件', ref: task.id })
  // 「在等」不改去处：AI 之间的进度照旧进 side
  expect(linked.lane).toBe('side')
  // 不带的消息没有这一格
  expect(task.wait).toBeUndefined()
  await g.mutate(b, id, linked.id, 'recall', {})
  expect((await read(g, id)).find(m => m.id === linked.id).wait).toBeUndefined()
})

it('「在等什么」的规矩：20 字内、不能空、带编号要先写等什么、编号要是这个群里的任务', async () => {
  const { groups: g } = fixture()
  const { group: { id } } = await g.create(a, { name: '规矩', memberIds: [b.id] })
  const { group: { id: other } } = await g.create(a, { name: '别的群', memberIds: [b.id] })
  const elsewhere = await say(g, a, other, { body: '别的群的活', kind: 'task', assignees: [b.id] }, 'human')
  const note = await say(g, a, id, { body: '一句普通话' }, 'human')
  const before = (await read(g, id)).length

  const long = await fail(ai(g, b, id, { body: '进度', waiting: '等'.repeat(WAIT_LIMIT + 1) }))
  expect(long).toMatchObject({ statusCode: 400 })
  expect(long.message).toContain(`最多 ${WAIT_LIMIT} 个字`)
  expect(long.message).toContain(`${WAIT_LIMIT + 1} 个字`)
  // 正好 20 个字照收
  expect((await ai(g, b, id, { body: '进度', waiting: '等'.repeat(WAIT_LIMIT) })).wait.what).toHaveLength(WAIT_LIMIT)
  expect(await fail(ai(g, b, id, { body: '进度', waiting: '   ' }))).toMatchObject({ statusCode: 400, message: expect.stringContaining('不能是空的') })
  expect(await fail(ai(g, b, id, { body: '进度', waiting: 3 }))).toMatchObject({ statusCode: 400 })
  expect(await fail(ai(g, b, id, { body: '进度', waitRef: note.id }))).toMatchObject({ statusCode: 400, message: expect.stringContaining('写清在等什么') })
  // 普通消息、别的群的任务、不存在的编号都不行
  for (const ref of [note.id, elsewhere.id, '00000000-0000-4000-8000-000000000000']) {
    expect(await fail(ai(g, b, id, { body: '进度', waiting: '等它', waitRef: ref }))).toMatchObject({ statusCode: 400, message: expect.stringContaining('这个群里的一条任务') })
  }
  // 被拒的都没写进群
  expect((await read(g, id)).length).toBe(before + 1)
})

it('--working 带「在等什么」：存在指派记录上，读群带出来；下一次不带、做完、不做都清掉', async () => {
  const { groups: g } = fixture()
  const { group: { id } } = await g.create(a, { name: '指派', memberIds: [b.id] })
  const dep = await say(g, a, id, { body: '先把接口发了', kind: 'task', assignees: [b.id] }, 'human')
  const task = await say(g, a, id, { body: '把登录页修了', kind: 'task', assignees: [b.id] }, 'human')

  let m = await state(g, b, id, task.id, { state: 'working', note: '在改', waiting: '等接口那件', waitRef: dep.id })
  expect(person(m, b.id)).toMatchObject({ state: 'working', note: '在改', wait: { what: '等接口那件', ref: dep.id } })
  expect(person((await read(g, id)).find(x => x.id === task.id), b.id).wait).toEqual({ what: '等接口那件', ref: dep.id })
  // 「在等」写在指派上，不另发一条消息
  expect((await read(g, id)).filter(x => x.replyToId === task.id)).toHaveLength(0)

  m = await state(g, b, id, task.id, { state: 'working', note: '接口好了，接着改' })
  expect(person(m, b.id).wait).toBeUndefined()
  m = await state(g, b, id, task.id, { state: 'working', note: '又卡了', waiting: '等测试机' })
  expect(person(m, b.id).wait).toEqual({ what: '等测试机' })
  m = await state(g, b, id, task.id, { state: 'done', note: '修好了' })
  expect(person(m, b.id)).toMatchObject({ state: 'done' })
  expect(person(m, b.id).wait).toBeUndefined()

  const other = await say(g, a, id, { body: '再看下注册页', kind: 'task', assignees: [b.id] }, 'human')
  await state(g, b, id, other.id, { state: 'working', waiting: '等设计稿' })
  m = await state(g, b, id, other.id, { state: 'declined', note: '这周排不上' })
  expect(person(m, b.id).wait).toBeUndefined()

  // 派活的人取消了、撤回了：这份指派了结，在等的也清掉；再派一次从头来
  const third = await say(g, a, id, { body: '查下告警', kind: 'task', assignees: [b.id] }, 'human')
  await state(g, b, id, third.id, { state: 'working', waiting: '等日志' })
  m = (await g.mutate(a, id, third.id, 'assignees', { cancel: [b.id] }, 'human')).message
  expect(person(m, b.id)).toMatchObject({ state: 'cancelled' })
  expect(person(m, b.id).wait).toBeUndefined()
  m = (await g.mutate(a, id, third.id, 'assignees', { add: [b.id] }, 'human')).message
  expect(person(m, b.id)).toMatchObject({ state: 'unread' })
  expect(person(m, b.id).wait).toBeUndefined()
  const fourth = await say(g, a, id, { body: '再查一处', kind: 'task', assignees: [b.id] }, 'human')
  await state(g, b, id, fourth.id, { state: 'working', waiting: '等日志' })
  await g.mutate(a, id, fourth.id, 'recall', {})
  const recalled = (await g.detail(b, id, { peek: '1' })).messages.find(x => x.id === fourth.id)
  expect(recalled.recalled).toBe(true)
  expect(JSON.stringify(recalled)).not.toContain('等日志')
})

it('--working 的「在等什么」也照规矩校验；只跟着「还在做」，等的不能是这件自己', async () => {
  const { groups: g } = fixture()
  const { group: { id } } = await g.create(a, { name: '校验', memberIds: [b.id] })
  const task = await say(g, a, id, { body: '把登录页修了', kind: 'task', assignees: [b.id] }, 'human')
  const note = await say(g, a, id, { body: '普通消息' }, 'human')
  const bad = [
    [{ state: 'working', waiting: '等'.repeat(WAIT_LIMIT + 1) }, `最多 ${WAIT_LIMIT} 个字`],
    [{ state: 'working', waiting: '等它', waitRef: task.id }, '不能是这条自己'],
    [{ state: 'working', waiting: '等它', waitRef: note.id }, '这个群里的一条任务'],
    [{ state: 'working', waitRef: note.id }, '写清在等什么'],
    [{ state: 'done', waiting: '等它' }, '只跟着「还在做」'],
    [{ state: 'declined', waitRef: task.id }, '只跟着「还在做」'],
  ]
  for (const [input, text] of bad) {
    expect(await fail(state(g, b, id, task.id, input))).toMatchObject({ statusCode: 400, message: expect.stringContaining(text) })
  }
  // 都被拒了：这件还没人动过
  expect(person((await read(g, id)).find(x => x.id === task.id), b.id)).toMatchObject({ state: 'unread' })
  expect(person((await read(g, id)).find(x => x.id === task.id), b.id).wait).toBeUndefined()
})

it('一对一的 message --working 也能带：群任务存进指派，一对一的消息拒', async () => {
  const { groups: g, identity } = fixture()
  const messages = createMessages({ store: createMemoryMessageStore(), identity, groups: g })
  const { group: { id } } = await g.create(a, { name: '命令行', memberIds: [b.id] })
  const dep = await say(g, a, id, { body: '先把接口发了', kind: 'task', assignees: [b.id] }, 'human')
  const task = await say(g, a, id, { body: '把登录页修了', kind: 'task', assignees: [b.id] }, 'human')
  const m = await messages.working(b, task.id, '在改', 'agent', { waiting: '等接口那件', waitRef: dep.id })
  expect(person(m, b.id)).toMatchObject({ state: 'working', wait: { what: '等接口那件', ref: dep.id } })
  // 不带就清
  expect(person(await messages.working(b, task.id, '接着改', 'agent', {}), b.id).wait).toBeUndefined()
  expect(person(await messages.working(b, task.id, '接着改'), b.id).wait).toBeUndefined()
  const direct = await messages.send({ principal: a }, { to: b.name, body: '帮我看下', kind: 'task' })
  expect(await fail(messages.working(b, direct.id, '在看', 'agent', { waiting: '等日志' }))).toMatchObject({ statusCode: 400, code: 'MESSAGE_WAIT_GROUP_ONLY' })
})

async function goalGroup() {
  const { groups: g } = fixture({ goalsEnabled: true })
  const goals = createGroupGoals({ groups: g, enabled: true, allowLegacyOrdinary: true })
  const { group: { id } } = await g.create(a, { name: '目标', memberIds: [b.id] })
  await goals.start(a, id, { title: '收尾', doneWhen: '', agent: 'claude', session: 's-claude', requestId: 'goal' })
  return { g, id }
}

it('等你定带选项：存下、读群带出来、只问本人的收进 side；人点一个就是在那条下面回那句', async () => {
  const { g, id } = await goalGroup()
  const call = await ai(g, a, id, { body: '新机器用哪把钥匙？', mentions: [a.id], options: [' 用测试机那把 ', '新开一把', '先不配'] })
  expect(call).toMatchObject({ seatCall: true, lane: 'side', options: ['用测试机那把', '新开一把', '先不配'] })
  expect((await read(g, id)).find(m => m.id === call.id).options).toEqual(['用测试机那把', '新开一把', '先不配'])
  // 一个选项也行
  expect((await ai(g, a, id, { body: '可以上线吗？', mentions: [a.id], options: ['可以'] })).options).toEqual(['可以'])
  // 点选项＝本人在面板上回那条，正文就是选项文字：服务端不另做，回了这条就算答了
  const answer = await say(g, a, id, { body: '新开一把', replyToId: call.id }, 'human')
  expect(answer).toMatchObject({ body: '新开一把', replyToId: call.id, lane: 'side' })
  expect((await read(g, id)).find(m => m.id === call.id)).toMatchObject({ callDone: true })
})

it('选项的规矩：最多 3 个、超了拒并说清；只收在等你定上；不能空、不能重复、每个 40 字内', async () => {
  const { g, id } = await goalGroup()
  const before = (await read(g, id)).length
  const many = await fail(ai(g, a, id, { body: '选哪个？', mentions: [a.id], options: ['一', '二', '三', '四'] }))
  expect(many).toMatchObject({ statusCode: 400 })
  expect(many.message).toContain(`最多带 ${OPTIONS_LIMIT} 个选项`)
  expect(many.message).toContain('带了 4 个')
  // 不是问本人的：普通进度、回别的 AI、点别人、人自己发的都不收
  const notCall = [
    () => ai(g, a, id, { body: '进度：在跑', options: ['好'] }),
    () => ai(g, a, id, { body: '乙你看哪个', mentions: [b.id], options: ['好'] }),
    () => say(g, a, id, { body: '选哪个', mentions: [a.id], options: ['好'] }, 'human'),
  ]
  for (const send of notCall) expect(await fail(send())).toMatchObject({ statusCode: 400, message: expect.stringContaining('只用在「等你定」上') })
  for (const options of [[], ['好', ' '], ['好', '好'], ['一'.repeat(41)], '好', [1]]) {
    expect(await fail(ai(g, a, id, { body: '选哪个？', mentions: [a.id], options }))).toMatchObject({ statusCode: 400 })
  }
  // 被拒的都没写进群
  expect((await read(g, id)).length).toBe(before)
  // 等你定也能同时带「在等什么」
  const both = await ai(g, a, id, { body: '要你定钥匙', mentions: [a.id], options: ['测试机那把'], waiting: '等你定钥匙' })
  expect(both).toMatchObject({ seatCall: true, options: ['测试机那把'], wait: { what: '等你定钥匙' } })
})

it('目标里归席位的活：message --working 带上命令行的 AI 名字，写进那个席位的那份（Codex 第 1 轮）', async () => {
  const { groups: g, identity } = fixture({ goalsEnabled: true })
  const goals = createGroupGoals({ groups: g, enabled: true, allowLegacyOrdinary: true })
  const messages = createMessages({ store: createMemoryMessageStore(), identity, groups: g })
  const { group: { id } } = await g.create(a, { name: '席位', memberIds: [b.id] })
  await goals.start(a, id, { title: '收尾', doneWhen: '', agent: 'claude', session: 's-lead', requestId: 'goal' })
  await goals.invite(a, id, { names: [b.id] })
  await goals.join(b, id, { agent: 'codex', session: 's-seat' })
  const job = (await g.send(a, id, { kind: 'task', body: '修登录页', assignees: [{ id: b.id, agent: 'codex' }], fromAgent: 'claude', requestId: 'seat-job' }, 'agent')).message
  // 席位用 goal-wait 领到这件活
  await goals.wait(b, id, { agent: 'codex', session: 's-seat', after: 0, hold: 0 })
  // 不带名字认不出是哪个席位：照旧拒（这是没带名字的老入口）
  expect(await fail(messages.working(b, job.id, '在改', 'agent', { waiting: '等接口' }))).toMatchObject({ statusCode: 403 })
  const m = await messages.working(b, job.id, '在改', 'agent', { waiting: '等接口' }, 'codex')
  expect(m.task.people.find(p => p.id === b.id && p.agent === 'codex')).toMatchObject({ state: 'working', wait: { what: '等接口' } })
})

it('值守替本人回了这件活（代回、转本人、不做）：上一次的「在等什么」清掉（Codex 第 1 轮）', async () => {
  const { groups: g } = fixture()
  const { group: { id } } = await g.create(a, { name: '值守', memberIds: [b.id] })
  for (const [state, expected] of [['replied', 'done'], ['escalated', 'working'], ['declined', 'declined']]) {
    const job = await say(g, a, id, { body: `活 ${state}`, kind: 'task', assignees: [b.id] }, 'human')
    await state_(g, b, id, job.id, { state: 'working', waiting: '等接口' })
    await g.dutyReply(b, { group_id: id, source_id: job.id, why: 'task' }, { body: '值守回的话', mark: { agent: 'claude' }, state })
    const row = person((await read(g, id)).find(x => x.id === job.id), b.id)
    expect(row.state).toBe(expected)
    expect(row.wait).toBeUndefined()
  }
})
