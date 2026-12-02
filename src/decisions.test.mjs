// @vitest-environment node
// 决策模式的服务端规矩，全在内存里跑：发起（发给几个人、发到群）、投票和改票、谁能看到什么、都投完、结束和结论、
// 截止、催一下、旧版回话、幂等、发起失败退回，以及 Skill 和面板共用的那组路由。
import { expect, test } from 'vitest'
import express from 'express'
import { once } from 'node:events'
import { createDecisions, createMemoryDecisionStore, registerDecisionRoutes } from '../server/decisions.mjs'
import { createMemoryMessageStore, createMessages } from '../server/messages.mjs'
import { createGroups, createMemoryGroupStore } from '../server/groups.mjs'
import { SYSTEM } from '../server/system-identity.mjs'
import { errorMessage } from '../server/i18n/index.mjs'
import { renderEvent } from '../server/system-events.mjs'

// Everyone here reads Chinese (their own choice, docs/i18n.md): what the decisions say is asserted in Chinese below.
const people = [['wang', '王小明'], ['li', '李四'], ['zhao', '赵六'], ['qian', '钱七'], ['sun', '孙小'], ['off', '停用', true]]
  .map(([id, name, disabled]) => ({ id, name, locale: 'zh-CN', ...(disabled ? { disabled: true } : {}) }))
const me = id => ({ kind: 'user', id, name: people.find(p => p.id === id).name, locale: 'zh-CN' })
const [wang, li, zhao, qian, sun] = ['wang', 'li', 'zhao', 'qian', 'sun'].map(me)
const START = Date.parse('2026-11-26T03:00:00.000Z')

// `english`: the people who chose English for themselves (what the server goes by when no request says).
function setup({ enabled = true, allowed, groupsOn = true, messageStore = createMemoryMessageStore(), roles = { wang: 'owner', li: 'member', zhao: 'member', qian: 'viewer' }, english = [] } = {}) {
  let clock = START
  const now = () => new Date(clock)
  const chosen = p => p && english.includes(p.id) ? { ...p, locale: 'en' } : p
  const identity = { getUser: async id => chosen(people.find(p => p.id === id)) ?? null, listUsers: async ({ q }) => people.filter(p => p.name.includes(q) || p.id.includes(q)).map(chosen) }
  const groups = groupsOn ? createGroups({ store: createMemoryGroupStore(), identity,
    accessible: async p => roles[p.id] ? [{ project: { id: 'p1', name: '北山酒店' }, role: roles[p.id] }] : [],
    projectMembers: async () => Object.entries(roles).map(([id, role]) => ({ id, name: people.find(p => p.id === id).name, role })),
    fileMeta: async fileId => ({ fileId, fileName: '文件' }), openFile: async () => ({ name: '文件' }), readEntry: async () => ({ content: '' }), share: async () => ({ title: '条目' }) }) : null
  const messages = createMessages({ store: messageStore, identity, groups, share: async () => ({}) })
  const store = createMemoryDecisionStore()
  const logs = []
  // Files people put in their own space, known the way the real keptFile knows them: one in someone else's is not
  // theirs to name, and is answered as the real one answers it.
  const files = new Map()
  let uploads = 0
  const upload = (owner, name, size = 2048) => { const fileId = (++uploads).toString(16).padStart(32, '0'); files.set(fileId, { space: `space-${owner.id}`, name, size }); return fileId }
  const own = who => ({ principal: who, project: { id: `space-${who.id}`, name: `${who.name}的个人空间` } })
  const keptFile = async (scope, id) => {
    const file = files.get(id)
    if (!file || file.space !== scope?.project?.id) throw Object.assign(new Error('附件不存在，请重新上传'), { statusCode: 404 })
    return { fileId: id, fileName: file.name, fileSize: file.size }
  }
  const decisions = createDecisions({ store, messages, messageStore, groups, identity, enabled, ...(allowed ? { allowed } : {}), now, log: line => logs.push(line), keptFile })
  return { decisions, messages, messageStore, groups, store, identity, logs, now, upload, own, pass: ms => { clock += ms } }
}
const outing = (extra = {}) => ({ question: '周五团建去哪？', options: [{ label: '爬山', note: '周六上午出发' }, '密室逃脱', '聚餐'], ...extra })
// The words are the ones a Chinese reader is given (an appError's own `message` is English, for logs).
const rejects = async (promise, status, text) => {
  const error = await promise.then(() => null, e => e)
  expect(error, `expected ${status} ${text}`).toBeTruthy()
  expect({ status: error.statusCode, message: errorMessage(error, 'zh-CN') }).toMatchObject({ status, ...(text ? { message: text } : {}) })
  return error
}
// A topic group of the one asking and these people.
async function groupOf(groups, owner, members, name = '北山酒店排期') {
  return (await groups.create(owner, { name, memberIds: members.map(p => p.id) })).group
}

test('sent to people, each gets a job of their own whose text an older client can read, and the jobs show as one task', async () => {
  const { decisions, messages } = setup()
  const { decision, sent } = await decisions.start(wang, outing({ to: '李四，赵六', detail: '预算人均 300', dueAt: new Date(START + 2 * 86400_000 + 3600_000 * 7).toISOString() }), 'human')
  expect(sent).toEqual([{ id: 'li', name: '李四' }, { id: 'zhao', name: '赵六' }])
  expect(decision).toMatchObject({ question: '周五团建去哪？', target: 'people', state: 'open', total: 2, voted: 0, isOwner: true, expected: false, results: true, canClose: true, canNudge: true })
  const [job] = (await messages.inbox(li)).filter(m => m.decision)
  expect(job).toMatchObject({ kind: 'task', from: '王小明', decision: { id: decision.id } })
  expect(job.body.split('\n')).toEqual(['【决策】周五团建去哪？', '预算人均 300', '单选，选一个：', '1. 爬山（周六上午出发）', '2. 密室逃脱', '3. 聚餐', '截止：11-28 18:00（北京时间）', '请在搭伙面板里点选。'])
  expect((await messages.tasks(wang))[0]).toMatchObject({ total: 2, people: [{ name: '李四' }, { name: '赵六' }] })
  // Each sees their own job's number on the decision; the one who asked has none.
  expect((await decisions.get(li, decision.id)).messageId).toBe(job.id)
  expect(decision.messageId).toBeNull()
})

test('put to a group, one message names everyone who may vote; the one asking and read-only members are not asked', async () => {
  const { decisions, groups, messages } = setup()
  // A project's group: 钱七 only reads it. 人开的项目群只进选中的人（11-27）：三个人都是开群时选进来的。
  const group = (await groups.create(wang, { projectId: 'p1', name: '北山酒店', memberIds: [li.id, zhao.id, qian.id] })).group
  const { decision, sent } = await decisions.start(wang, outing({ group: group.id, multi: true }), 'human')
  expect(sent.map(p => p.name).sort()).toEqual(['李四', '赵六'])
  expect(decision).toMatchObject({ target: 'group', group: { id: group.id, name: '北山酒店' }, multi: true, total: 2 })
  const detail = await groups.detail(li, group.id, {}, 'human')
  const put = detail.messages.find(m => m.decision)
  expect(put).toMatchObject({ id: decision.group.messageId, decision: { id: decision.id }, from: '王小明' })
  expect(put.body.split('\n').slice(0, 2)).toEqual(['【决策】周五团建去哪？', '可多选：'])
  // Named, so each of them is reminded; the one who only reads the group is not.
  const reminded = (await messages.inbox(zhao, { includeGroups: true })).filter(m => m.groupId === group.id)
  expect(reminded).toMatchObject([{ noticeKind: 'mention', decision: { id: decision.id } }])
  expect((await messages.inbox(qian, { includeGroups: true })).filter(m => m.groupId === group.id)).toEqual([])
  // Read-only members may still look at it, as someone not asked.
  expect(await decisions.get(qian, decision.id)).toMatchObject({ expected: false, canVote: false, results: false })
  await rejects(decisions.start(qian, outing({ group: group.id }), 'human'), 403, '你在这个群里只能看，不能发起决策')
})

test('what is not a decision is refused, saying which part to fix', async () => {
  const { decisions, groups } = setup()
  const group = await groupOf(groups, wang, [li])
  const cases = [
    [{ question: ' ', options: ['A', 'B'], to: '李四' }, '问题不能为空'],
    [{ question: '问'.repeat(201), options: ['A', 'B'], to: '李四' }, '问题最多 200 字'],
    [{ question: '定一下', options: ['A'], to: '李四' }, '选项要 2 到 10 个'],
    [{ question: '定一下', options: Array.from({ length: 11 }, (_, i) => `选项${i}`), to: '李四' }, '选项要 2 到 10 个'],
    [{ question: '定一下', options: ['爬山', ' 爬山 '], to: '李四' }, '选项不能重复：「爬山」'],
    [{ question: '定一下', options: ['A', { label: 'B', note: '说'.repeat(121) }], to: '李四' }, '选项说明最多 120 字'],
    [{ question: '定一下', options: ['A', 'B'] }, '请说明发给谁（姓名）或哪个群'],
    [{ question: '定一下', options: ['A', 'B'], to: '李四', group: group.id }, '发给人和发到群只能选一种'],
    [{ question: '定一下', options: ['A', 'B'], to: '王小明' }, '收件人里不用写自己：发起人自己随时能投'],
    [{ question: '定一下', options: ['A', 'B'], to: '李四', dueAt: new Date(START - 60_000).toISOString() }, '截止时间要晚于现在'],
    [{ question: '定一下', options: ['A', 'B'], to: '李四', dueAt: new Date(START + 31 * 86400_000).toISOString() }, '截止时间最多设在 30 天以内'],
    [{ question: '定一下', options: ['A', 'B'], to: '李四', extra: 1 }, '请求包含不支持的字段'],
  ]
  for (const [input, text] of cases) await rejects(decisions.start(wang, input, 'human'), 400, text)
  await rejects(decisions.start(wang, { question: '定一下', options: ['A', 'B'], to: '周八' }, 'human'), 404, '没有找到叫「周八」的同事，对方要先登录过搭伙')
  await rejects(decisions.start(wang, { question: '定一下', options: ['A', 'B'], to: '停用' }, 'human'), 404)
  expect((await decisions.list(wang)).mine).toEqual([])
})

test('a vote answers the job it came as; it may be changed until the end; by hand or by an agent, it says which', async () => {
  const { decisions, messages } = setup()
  const { decision } = await decisions.start(wang, outing({ to: ['li', 'zhao', 'qian'] }), 'human')
  await rejects(decisions.vote(li, decision.id, { choices: [1, 2] }, 'human'), 400, '这个决策只能选一个')
  await rejects(decisions.vote(li, decision.id, { choices: [4] }, 'human'), 400, '选项序号要在 1 到 3 之间')
  await rejects(decisions.vote(li, decision.id, { choices: [] }, 'human'), 400, '请选一个选项（写序号）')
  await rejects(decisions.vote(li, decision.id, { choices: [1], reason: '理'.repeat(501) }, 'human'), 400, '理由最多 500 字')
  const voted = await decisions.vote(li, decision.id, { choices: [2], reason: '下雨也不怕' }, 'human')
  expect(voted.mine).toMatchObject({ choices: [2], reason: '下雨也不怕', by: 'human', agent: null })
  const job = (await messages.inbox(li, { open: false })).find(m => m.decision)
  expect(job).toMatchObject({ outcome: 'done', outcomeNote: '选了 2「密室逃脱」：下雨也不怕' })
  // Changed: the new choice stands, and the job says so.
  await decisions.vote(li, decision.id.slice(0, 8), { choices: '1' }, 'human')
  expect((await messages.inbox(li, { open: false })).find(m => m.decision).outcomeNote).toBe('选了 1「爬山」')
  // From the command line: an agent recorded it, and which one.
  const agent = await decisions.vote(zhao, decision.id, { choices: [3], fromAgent: 'Claude' }, 'agent')
  expect(agent.mine).toMatchObject({ by: 'agent', agent: 'claude' })
  expect(agent.options[2].people).toEqual([{ id: 'zhao', name: '赵六', by: 'agent', agent: 'claude' }])
  // Several, where several may be picked: in order, whatever order they came in.
  const multi = (await decisions.start(wang, outing({ to: ['li'], multi: true }), 'human')).decision
  expect((await decisions.vote(li, multi.id, { choices: '3,1' }, 'human')).mine.choices).toEqual([1, 3])
  await rejects(decisions.vote(li, multi.id, { choices: [1, 1] }, 'human'), 400, '选项序号重复了')
})

test('nobody sees another\'s choice before making their own; afterwards everything by name; the one who asked always', async () => {
  const { decisions, groups } = setup()
  const group = await groupOf(groups, wang, [li, zhao, qian])
  const { decision } = await decisions.start(wang, outing({ group: group.id }), 'human')
  await decisions.vote(li, decision.id, { choices: [1], reason: '想活动一下' }, 'human')
  const before = await decisions.get(zhao, decision.id)
  expect(before).toMatchObject({ results: false, voted: 1, total: 3, ballots: [], pending: [], canVote: true, mine: { choices: null } })
  expect(before.options).toEqual([{ n: 1, label: '爬山', note: '周六上午出发' }, { n: 2, label: '密室逃脱', note: '' }, { n: 3, label: '聚餐', note: '' }])
  const after = await decisions.vote(zhao, decision.id, { choices: [2] }, 'human')
  expect(after.options.map(o => [o.votes, o.share])).toEqual([[1, 50], [1, 50], [0, 0]])
  expect(after.ballots.map(b => [b.name, b.state, b.reason])).toEqual([['李四', 'voted', '想活动一下'], ['赵六', 'voted', ''], ['钱七', 'pending', '']])
  expect(after.pending).toEqual([{ id: 'qian', name: '钱七' }])
  const owner = await decisions.get(wang, decision.id)
  expect(owner).toMatchObject({ results: true, isOwner: true, voted: 2 })
  // Someone who was never asked and is not in the group sees nothing of it at all.
  await rejects(decisions.get(sun, decision.id), 404, '没有这个决策，或你看不到它')
  await rejects(decisions.vote(sun, decision.id, { choices: [1] }, 'human'), 404)
  // Someone who joined the group afterwards may open it by its whole number, and only look.
  await groups.update(wang, group.id, 'members', { add: ['sun'] }, 'human')
  await rejects(decisions.get(sun, decision.id.slice(0, 8)), 404)
  expect(await decisions.get(sun, decision.id)).toMatchObject({ expected: false, results: false, canVote: false, ballots: [] })
})

test('when the last one votes the one who asked hears it once, from 搭伙; a changed vote does not tell again', async () => {
  const { decisions, messages } = setup()
  const { decision } = await decisions.start(wang, outing({ to: ['li', 'zhao'] }), 'human')
  await decisions.vote(li, decision.id, { choices: [1] }, 'human')
  const fromSystem = async () => (await messages.inbox(wang)).filter(m => m.fromId === SYSTEM.id)
  expect(await fromSystem()).toEqual([])
  await decisions.vote(zhao, decision.id, { choices: [3] }, 'human')
  await decisions.vote(zhao, decision.id, { choices: [1] }, 'human')
  const told = await fromSystem()
  expect(told).toHaveLength(1)
  expect(told[0]).toMatchObject({ decision: { id: decision.id, event: 'all-voted' } })
  expect(told[0].body).toBe(`决策「周五团建去哪？」大家都投完了：爬山 1 票、密室逃脱 0 票、聚餐 1 票。去搭伙面板看明细、写结论。（决策编号 ${decision.id.slice(0, 8)}）`)
})

test('ended by the one who asked: the result goes to everyone asked, and the jobs of those who did not vote end', async () => {
  const { decisions, messages } = setup()
  const { decision } = await decisions.start(wang, outing({ to: ['li', 'zhao', 'qian'] }), 'human')
  await decisions.vote(li, decision.id, { choices: [1] }, 'human')
  await decisions.vote(zhao, decision.id, { choices: [1] }, 'human')
  await rejects(decisions.close(li, decision.id, {}, 'human'), 403, '只有发起人能结束这个决策')
  const { decision: closed, pushed } = await decisions.close(wang, decision.id, { conclusion: '去爬山，周六 8 点公司门口' }, 'human')
  expect(pushed).toBe(true)
  expect(closed).toMatchObject({ state: 'closed', closedBy: 'owner', conclusion: '去爬山，周六 8 点公司门口', canClose: false, canConclude: false })
  const result = (await messages.inbox(qian)).find(m => m.decision?.result)
  expect(result).toMatchObject({ from: '王小明', kind: 'message', decision: { id: decision.id, result: true } })
  expect(result.body.split('\n')).toEqual(['【决策结果】周五团建去哪？', '结论：去爬山，周六 8 点公司门口', '1. 爬山：2 票（100%）', '2. 密室逃脱：0 票', '3. 聚餐：0 票', '3 人里 2 人投了，没投：钱七'])
  for (const who of [li, zhao]) expect((await messages.inbox(who)).filter(m => m.decision?.result)).toHaveLength(1)
  // 钱七 never voted: the job is ended for them, and they are listed as not having voted.
  expect((await messages.inbox(qian, { open: true })).filter(m => m.decision && !m.decision.result)).toEqual([])
  expect((await decisions.get(qian, decision.id))).toMatchObject({ results: true, canVote: false, pending: [{ id: 'qian', name: '钱七' }] })
  await rejects(decisions.vote(qian, decision.id, { choices: [2] }, 'human'), 409, '决策已经结束了')
  await rejects(decisions.close(wang, decision.id, { conclusion: '再写一次' }, 'human'), 409, '结论已经公布过了')
})

test('in a group the result is one message there, answering the decision, naming everyone asked', async () => {
  const { decisions, groups } = setup()
  const group = await groupOf(groups, wang, [li, zhao])
  const { decision } = await decisions.start(wang, outing({ group: group.id }), 'human')
  await decisions.vote(li, decision.id, { choices: [2] }, 'human')
  const { pushed } = await decisions.close(wang, decision.id, {}, 'human')
  expect(pushed).toBe(true)
  const said = (await groups.detail(zhao, group.id, {}, 'human')).messages.filter(m => m.decision)
  expect(said.map(m => [m.replyToId ?? null, m.decision])).toEqual([[null, { id: decision.id }], [decision.group.messageId, { id: decision.id, result: true }]])
  expect(said[1].mentions.map(p => p.name).sort()).toEqual(['李四', '赵六'])
  expect(said[1].body.split('\n').at(-1)).toBe('2 人里 1 人投了，没投：赵六')
  // Ended without a conclusion: one may still be put, once, and goes out with the result.
  const later = await decisions.close(wang, decision.id, { conclusion: '密室' }, 'human')
  expect(later.decision.conclusion).toBe('密室')
  expect((await groups.detail(zhao, group.id, {}, 'human')).messages.filter(m => m.decision?.result).map(m => m.body.split('\n')[1])).toEqual(['1. 爬山：0 票', '结论：密室'])
  await rejects(decisions.close(wang, decision.id, {}, 'human'), 409, '结论已经公布过了')
})

test('its time up, the sweep ends it: the one who asked is told once, the others are not sent the result', async () => {
  const { decisions, messages, store, pass } = setup()
  const { decision } = await decisions.start(wang, outing({ to: ['li', 'zhao'], dueAt: new Date(START + 3600_000).toISOString() }), 'human')
  await decisions.vote(li, decision.id, { choices: [1] }, 'human')
  pass(3600_000 + 1)
  // Nobody has looked at it since its time: the sweep is what ends it.
  expect((await store.get(decision.id)).state).toBe('open')
  await decisions.tick()
  expect(await store.get(decision.id)).toMatchObject({ state: 'closed', closedBy: 'deadline' })
  await decisions.tick()
  expect(await decisions.get(zhao, decision.id)).toMatchObject({ state: 'closed', closedBy: 'deadline', canVote: false, results: true })
  await rejects(decisions.vote(zhao, decision.id, { choices: [2] }, 'human'), 409, '已经过了截止时间')
  const told = (await messages.inbox(wang)).filter(m => m.fromId === SYSTEM.id)
  expect(told).toHaveLength(1)
  expect(told[0].decision).toEqual({ id: decision.id, event: 'due' })
  expect(told[0].body).toContain('到截止时间了，已自动结束：爬山 1 票、密室逃脱 0 票、聚餐 0 票。没投：赵六。')
  expect((await messages.inbox(zhao)).filter(m => m.decision?.result)).toEqual([])
  expect((await messages.inbox(zhao, { open: true })).filter(m => m.decision)).toEqual([])
  // A conclusion afterwards goes out once, with the result.
  const { decision: concluded, pushed } = await decisions.close(wang, decision.id, { conclusion: '那就爬山' }, 'human')
  expect(pushed).toBe(true)
  expect(concluded).toMatchObject({ closedBy: 'deadline', conclusion: '那就爬山', canConclude: false })
  expect((await messages.inbox(zhao)).filter(m => m.decision?.result).map(m => m.body.split('\n')[1])).toEqual(['结论：那就爬山'])
  await rejects(decisions.close(wang, decision.id, { conclusion: '再改' }, 'human'), 409, '结论已经公布过了')
  await rejects(decisions.close(wang, decision.id, {}, 'human'), 409)
})

test('past its time and read before the sweep comes round: ended on the spot, voting refused, the one who asked told once', async () => {
  const { decisions, messages, store, pass } = setup()
  const { decision } = await decisions.start(wang, outing({ to: ['li', 'zhao'], dueAt: new Date(START + 3600_000).toISOString() }), 'human')
  pass(3600_000 + 1)
  expect(await decisions.get(zhao, decision.id)).toMatchObject({ state: 'closed', closedBy: 'deadline', canVote: false, results: true })
  expect((await store.get(decision.id)).state).toBe('closed')
  await rejects(decisions.vote(li, decision.id, { choices: [2] }, 'human'), 409, '已经过了截止时间')
  await decisions.tick()
  expect((await messages.inbox(wang)).filter(m => m.fromId === SYSTEM.id).map(m => m.decision)).toEqual([{ id: decision.id, event: 'due' }])
})

test('a reminder goes only to those who have not voted, once in half an hour', async () => {
  const { decisions, messages, groups, pass } = setup()
  const { decision } = await decisions.start(wang, outing({ to: ['li', 'zhao', 'qian'] }), 'human')
  await decisions.vote(li, decision.id, { choices: [1] }, 'human')
  await rejects(decisions.nudge(li, decision.id), 403)
  const { nudged, decision: after } = await decisions.nudge(wang, decision.id)
  expect(nudged.map(p => p.name)).toEqual(['赵六', '钱七'])
  expect(after.nudgeAfter).toBe(new Date(START + 30 * 60_000).toISOString())
  const reminder = (await messages.inbox(zhao)).find(m => m.decision?.nudge)
  expect(reminder).toMatchObject({ kind: 'message', decision: { id: decision.id, nudge: true }, body: '【决策提醒】「周五团建去哪？」还等你投票，请在搭伙面板里点选。' })
  expect((await messages.inbox(li)).filter(m => m.decision?.nudge)).toEqual([])
  pass(10 * 60_000)
  await rejects(decisions.nudge(wang, decision.id), 429, '刚催过，20 分钟后再催')
  pass(20 * 60_000)
  await decisions.vote(zhao, decision.id, { choices: [1] }, 'human')
  await decisions.vote(qian, decision.id, { choices: [2] }, 'human')
  await rejects(decisions.nudge(wang, decision.id), 409, '大家都投了，不用催')
  // In a group, one line naming those who have not voted.
  const group = await groupOf(groups, wang, [li, zhao])
  const put = (await decisions.start(wang, outing({ group: group.id }), 'human')).decision
  await decisions.vote(zhao, put.id, { choices: [1] }, 'human')
  await decisions.nudge(wang, put.id)
  const line = (await groups.detail(li, group.id, {}, 'human')).messages.find(m => m.decision?.nudge)
  expect(line).toMatchObject({ body: '【决策提醒】「周五团建去哪？」还等 李四 投票，请在搭伙面板里点选。', replyToId: put.group.messageId, mentions: [{ id: 'li', name: '李四' }] })
})

test('the one who asked may vote too, between people: counted once they vote, changed like anyone\'s, never reminded, never sent their own result', async () => {
  const { decisions, messages } = setup()
  const { decision, sent } = await decisions.start(wang, outing({ to: ['li', 'zhao'] }), 'human')
  // Those asked are the others; the one who asked may vote all the same, and nothing waits on them.
  expect(sent.map(p => p.name)).toEqual(['李四', '赵六'])
  expect(decision).toMatchObject({ isOwner: true, canVote: true, results: true, mine: null, total: 2, voted: 0 })
  expect((await decisions.list(wang)).waiting).toEqual([])
  const first = await decisions.vote(wang, decision.id, { choices: [2], reason: '我也想玩密室' }, 'human')
  expect(first).toMatchObject({ isOwner: true, canVote: true, total: 3, voted: 1, mine: { choices: [2], reason: '我也想玩密室', by: 'human' } })
  expect(first.ballots.map(b => [b.name, b.state])).toEqual([['王小明', 'voted'], ['李四', 'pending'], ['赵六', 'pending']])
  // Changed like anyone's vote: still one line, still counted once.
  const changed = await decisions.vote(wang, decision.id, { choices: [1] }, 'agent')
  expect(changed).toMatchObject({ total: 3, voted: 1, mine: { choices: [1], by: 'agent' } })
  expect(changed.options.map(o => o.votes)).toEqual([1, 0, 0])
  // A reminder goes to those asked who have not voted, never to the one who asked.
  expect((await decisions.nudge(wang, decision.id)).nudged.map(p => p.name)).toEqual(['李四', '赵六'])
  expect((await messages.inbox(wang)).filter(m => m.decision?.nudge)).toEqual([])
  await decisions.vote(li, decision.id, { choices: [1] }, 'human')
  await decisions.vote(zhao, decision.id, { choices: [3] }, 'human')
  expect((await messages.inbox(wang)).filter(m => m.fromId === SYSTEM.id).map(m => m.decision?.event)).toEqual(['all-voted'])
  const { decision: closed } = await decisions.close(wang, decision.id, {}, 'human')
  expect(closed).toMatchObject({ state: 'closed', total: 3, voted: 3 })
  // The result counts the one who asked and goes to those asked; nobody sends it to themselves.
  const result = (await messages.inbox(li)).find(m => m.decision?.result)
  expect(result.body.split('\n')).toEqual(['【决策结果】周五团建去哪？', '1. 爬山：2 票（67%）', '2. 密室逃脱：0 票', '3. 聚餐：1 票（33%）', '3 人都投了'])
  expect((await messages.inbox(wang)).filter(m => m.decision?.result)).toEqual([])
})

test('in a group the one who asked may vote too: counted once they vote, not named in the reminder or the result', async () => {
  const { decisions, groups } = setup()
  const group = await groupOf(groups, wang, [li, zhao])
  const { decision } = await decisions.start(wang, outing({ group: group.id }), 'human')
  expect(decision).toMatchObject({ isOwner: true, canVote: true, total: 2, voted: 0 })
  expect(await decisions.vote(wang, decision.id, { choices: [3] }, 'human')).toMatchObject({ total: 3, voted: 1, mine: { choices: [3] } })
  expect(await decisions.vote(wang, decision.id, { choices: [2], reason: '密室近' }, 'human')).toMatchObject({ total: 3, voted: 1, mine: { choices: [2], reason: '密室近' } })
  // Someone asked who has voted sees the one who asked among the voters, by name.
  const seen = await decisions.vote(li, decision.id, { choices: [2] }, 'human')
  expect(seen.ballots.map(b => [b.name, b.state]).sort()).toEqual([['李四', 'voted'], ['王小明', 'voted'], ['赵六', 'pending']].sort())
  await decisions.nudge(wang, decision.id)
  const line = (await groups.detail(zhao, group.id, {}, 'human')).messages.find(m => m.decision?.nudge)
  expect(line).toMatchObject({ body: '【决策提醒】「周五团建去哪？」还等 赵六 投票，请在搭伙面板里点选。', mentions: [{ id: 'zhao', name: '赵六' }] })
  await decisions.close(wang, decision.id, {}, 'human')
  const said = (await groups.detail(zhao, group.id, {}, 'human')).messages.find(m => m.decision?.result)
  expect(said.body.split('\n').slice(1)).toEqual(['1. 爬山：0 票', '2. 密室逃脱：2 票（100%）', '3. 聚餐：0 票', '3 人里 2 人投了，没投：赵六'])
  expect(said.mentions.map(p => p.name).sort()).toEqual(['李四', '赵六'])
})

test('a decision made before the one who asked could vote takes their vote: their line is added, the total grows by one, the votes already in stay', async () => {
  const { decisions, store, now } = setup()
  // As one kept from before: lines only for those asked, one of them voted already.
  const made = (id, voters) => store.create({ id, fromId: 'wang', fromName: '王小明', fromAgent: null, question: '搭伙客户端新 Logo 选哪个？', detail: '',
    options: [{ label: 'C 灵动岛', note: '' }, { label: 'E 折角签', note: '' }, { label: 'F 掀盖匣', note: '' }], multi: false, target: 'people', taskId: null,
    groupId: null, groupName: null, groupMessageId: null, dueAt: null, requestId: null, createdAt: now() }, voters.map(([userId, userName]) => ({ userId, userName, messageId: null })))
  const id = 'b8f54826-0000-4000-8000-000000000001'
  await made(id, [['li', '李四'], ['zhao', '赵六']])
  await decisions.vote(li, id, { choices: [2], reason: '折角好认' }, 'human')
  expect(await decisions.get(wang, id)).toMatchObject({ isOwner: true, canVote: true, total: 2, voted: 1, mine: null })
  const after = await decisions.vote(wang, id, { choices: [1] }, 'human')
  expect(after).toMatchObject({ total: 3, voted: 2, mine: { choices: [1] } })
  expect(after.ballots.find(b => b.id === 'li')).toMatchObject({ state: 'voted', choices: [2], reason: '折角好认' })
  // Changed: no second line.
  expect(await decisions.vote(wang, id, { choices: [3] }, 'human')).toMatchObject({ total: 3, voted: 2, mine: { choices: [3] } })
  expect((await store.get(id)).votes.map(v => v.userId)).toEqual(['li', 'zhao', 'wang'])
  // Ended: the vote is refused and no line is added, nor for anyone not asked.
  const ended = 'b8f54826-0000-4000-8000-000000000002'
  await made(ended, [['li', '李四']])
  await decisions.close(wang, ended, {}, 'human')
  await rejects(decisions.vote(wang, ended, { choices: [1] }, 'human'), 409, '决策已经结束了')
  const late = { choices: [1], reason: '', at: now(), by: 'human', agent: null }
  expect(await store.vote(ended, 'wang', late, { userName: '王小明' })).toBe(false)
  expect(await store.vote(id, 'qian', late, { userName: '钱七' })).toBe(false)
  expect((await store.get(ended)).votes.map(v => v.userId)).toEqual(['li'])
  expect((await store.get(id)).votes.map(v => v.userId)).toEqual(['li', 'zhao', 'wang'])
})

test('answered the old way, by reporting the job instead of picking: kept as said, not counted, not reminded', async () => {
  const { decisions, messages } = setup()
  const { decision } = await decisions.start(wang, outing({ to: ['li', 'zhao', 'qian'] }), 'human')
  const jobOf = async who => (await messages.inbox(who)).find(m => m.decision)
  await messages.report(li, (await jobOf(li)).id, { outcome: 'done', note: '我觉得爬山好' }, { via: 'agent' })
  await messages.report(zhao, (await jobOf(zhao)).id, { outcome: 'declined', note: '那天请假' }, { via: 'agent' })
  const view = await decisions.get(wang, decision.id)
  expect(view).toMatchObject({ voted: 0, canNudge: true, pending: [{ id: 'qian', name: '钱七' }] })
  expect(view.ballots.map(b => [b.name, b.state, b.note])).toEqual([['李四', 'replied', '我觉得爬山好'], ['赵六', 'declined', '那天请假'], ['钱七', 'pending', '']])
  expect((await decisions.nudge(wang, decision.id)).nudged).toEqual([{ id: 'qian', name: '钱七' }])
  // A vote still counts after a reply: the vote is what is counted.
  expect((await decisions.vote(li, decision.id, { choices: [1] }, 'human')).voted).toBe(1)
  // What 赵六 answered went to the one who asked alone: the others see that she answered, not what she said.
  const seen = await decisions.get(li, decision.id)
  expect(seen.results).toBe(true)
  expect(seen.ballots.map(b => [b.name, b.state, b.note])).toEqual([['李四', 'voted', ''], ['赵六', 'declined', ''], ['钱七', 'pending', '']])
  expect((await decisions.get(wang, decision.id)).ballots.find(b => b.name === '赵六').note).toBe('那天请假')
})

test('a vote whose reason is long and full of emoji still answers the job it came as', async () => {
  const { decisions, messages, logs } = setup()
  const { decision } = await decisions.start(wang, outing({ to: ['li'] }), 'human')
  await decisions.vote(li, decision.id, { choices: [1], reason: '🎉'.repeat(500) }, 'human')
  const job = (await messages.inbox(li)).find(m => m.decision)
  expect(job.outcome).toBe('done')
  expect(job.outcomeNote.startsWith('选了 1「爬山」：🎉')).toBe(true)
  expect(job.outcomeNote.length).toBeLessThanOrEqual(1000)
  expect(job.outcomeNote).not.toMatch(/[\uD800-\uDBFF]$/)
  expect(logs).toEqual([])
})

test('a reminder that reached nobody gives its half hour back; one that reached some keeps it and says whom', async () => {
  const inner = createMemoryMessageStore()
  let refuse = new Set()
  const failing = { ...inner, add: async row => { if (row.marks?.decision?.nudge && refuse.has(row.toId)) throw new Error('写不进去'); return inner.add(row) } }
  const { decisions, logs } = setup({ messageStore: failing })
  const { decision } = await decisions.start(wang, outing({ to: ['li', 'zhao'] }), 'human')
  refuse = new Set(['li', 'zhao'])
  const error = await rejects(decisions.nudge(wang, decision.id), 502, '提醒没有发出去，请稍后再试')
  expect(error.code).toBe('DECISION_NUDGE_FAILED')
  expect((await decisions.get(wang, decision.id)).nudgeAfter).toBeNull()
  refuse = new Set(['zhao'])
  expect((await decisions.nudge(wang, decision.id)).nudged).toEqual([{ id: 'li', name: '李四' }])
  await rejects(decisions.nudge(wang, decision.id), 429)
  expect(logs.filter(line => line.includes('did not reach zhao'))).toHaveLength(2)
})

test('in a group the one who asked can no longer write in: the reminder is refused and given back, the end goes without its line', async () => {
  const roles = { wang: 'owner', li: 'member', zhao: 'member', qian: 'viewer' }
  const { decisions, groups, logs } = setup({ roles })
  // 人开的项目群只进选中的人（11-27）：三个人都是开群时选进来的。
  const group = (await groups.create(wang, { projectId: 'p1', name: '北山酒店', memberIds: [li.id, zhao.id, qian.id] })).group
  const { decision } = await decisions.start(wang, outing({ group: group.id }), 'human')
  roles.wang = 'viewer'
  const refused = await rejects(decisions.nudge(wang, decision.id), 403, '你在这个群里现在不能发言，催不了；可以直接结束投票')
  expect(refused.code).toBe('DECISION_FORBIDDEN')
  roles.wang = 'owner'
  // The half hour was given back: the reminder goes at once.
  expect((await decisions.nudge(wang, decision.id)).nudged.map(p => p.name).sort()).toEqual(['李四', '赵六'])
  roles.wang = 'viewer'
  const { decision: ended, pushed } = await decisions.close(wang, decision.id, { conclusion: '爬山' }, 'human')
  expect(pushed).toBe(false)
  expect(ended).toMatchObject({ state: 'closed', closedBy: 'owner', conclusion: '爬山' })
  expect((await groups.detail(li, group.id, {}, 'human')).messages.filter(m => m.decision?.result)).toEqual([])
  expect(logs.filter(line => line.includes('did not reach its group'))).toHaveLength(1)
})

test('someone asked in a group who has left it no longer sees the decision or votes; reminders and the result name those still in it', async () => {
  const { decisions, groups } = setup()
  const group = await groupOf(groups, wang, [li, zhao])
  const { decision } = await decisions.start(wang, outing({ group: group.id }), 'human')
  await decisions.vote(li, decision.id, { choices: [1], reason: '想活动一下' }, 'human')
  expect((await decisions.list(zhao)).waiting.map(d => d.id)).toEqual([decision.id])
  await groups.update(zhao, group.id, 'leave', {}, 'human')
  expect((await decisions.list(zhao)).waiting).toEqual([])
  await rejects(decisions.get(zhao, decision.id), 404, '没有这个决策，或你看不到它')
  await rejects(decisions.vote(zhao, decision.id, { choices: [2] }, 'human'), 404, '没有这个决策，或你看不到它')
  expect(await decisions.get(wang, decision.id)).toMatchObject({ voted: 1, total: 2, pending: [{ id: 'zhao', name: '赵六' }] })
  // Nobody still to vote is in the group: the reminder does not go, and its half hour is not spent.
  await rejects(decisions.nudge(wang, decision.id), 409, '还没投的人都已经不在群里了')
  expect((await decisions.get(wang, decision.id)).nudgeAfter).toBeNull()
  expect((await decisions.close(wang, decision.id, {}, 'human')).pushed).toBe(true)
  const result = (await groups.detail(li, group.id, {}, 'human')).messages.find(m => m.decision?.result)
  expect(result.mentions).toEqual([{ id: 'li', name: '李四' }])
})

test('a decision\'s own message is ended, not taken back: in a group, or between two people before it is read', async () => {
  const { decisions, groups, messages } = setup()
  const group = await groupOf(groups, wang, [li, zhao])
  const { decision } = await decisions.start(wang, outing({ group: group.id }), 'human')
  // The group's refusal, in Chinese, with its code (an error's own message is English, for logs).
  const refused = await rejects(groups.mutate(wang, group.id, decision.group.messageId, 'recall', {}, 'human'), 409)
  expect(refused.code).toBe('GROUP_DECISION_RECALL')
  expect((await import('../server/i18n/index.mjs')).errorMessage(refused, 'zh-CN')).toBe('决策消息不能撤回；发错了就在卡片上点「结束投票」，结论写一句作废')
  // A reminder about it is a message like any other.
  await decisions.nudge(wang, decision.id)
  const reminder = (await groups.detail(wang, group.id, {}, 'human')).messages.find(m => m.decision?.nudge)
  await groups.mutate(wang, group.id, reminder.id, 'recall', {}, 'human')
  expect((await groups.detail(li, group.id, {}, 'human')).messages.find(m => m.id === reminder.id).recalled).toBe(true)
  // Sent to a person: not taken back before they read it; once read, deleting only takes it from the one who asked.
  const sent = (await decisions.start(wang, outing({ to: ['li'] }), 'human')).decision
  const job = (await decisions.get(li, sent.id)).messageId
  // What the person is told, in Chinese, with its code (an error's own message is English, for logs).
  const kept = await rejects(messages.remove(wang, job), 409)
  const { errorMessage } = await import('../server/i18n/index.mjs')
  expect([kept.code, errorMessage(kept, 'zh-CN')]).toEqual(['MESSAGE_DECISION_RECALL', '决策消息不能撤回；发错了就结束这个决策，结论写一句作废'])
  await messages.open(li, job, 'human')
  expect(await messages.remove(wang, job)).toEqual({ id: job, deleted: true })
  expect((await messages.inbox(li)).find(m => m.id === job)).toMatchObject({ decision: { id: sent.id } })
})

test('the same request id finds the decision it made; a number is found by eight characters, and two alike are refused', async () => {
  const { decisions, store, messages } = setup()
  const first = await decisions.start(wang, outing({ to: ['li'], requestId: 'r-1' }), 'human')
  const again = await decisions.start(wang, outing({ to: ['li'], requestId: 'r-1' }), 'human')
  expect(again.decision.id).toBe(first.decision.id)
  expect((await messages.inbox(li)).filter(m => m.decision)).toHaveLength(1)
  expect((await decisions.get(li, first.decision.id.slice(0, 8))).id).toBe(first.decision.id)
  for (const id of ['abcdef12-0000-4000-8000-000000000001', 'abcdef12-0000-4000-8000-000000000002']) {
    await store.create({ id, fromId: 'wang', fromName: '王小明', fromAgent: null, question: '同前缀', detail: '', options: [{ label: 'A', note: '' }, { label: 'B', note: '' }], multi: false, target: 'people', taskId: null, groupId: null, groupName: null, groupMessageId: null, dueAt: null, requestId: null, createdAt: new Date(START) }, [{ userId: 'li', userName: '李四', messageId: null }])
  }
  await rejects(decisions.get(li, 'abcdef12'), 400, '有多个决策的编号以它开头，请写完整编号')
  expect((await decisions.get(li, 'abcdef12-0000-4000-8000-000000000002')).question).toBe('同前缀')
  await rejects(decisions.get(li, 'not-a-number'), 404)
})

test('a send that fails halfway takes the whole decision back, and a group it cannot be put in leaves nothing behind', async () => {
  const inner = createMemoryMessageStore()
  let left = 1
  const failing = { ...inner, add: async row => { if (row.marks?.decision && left-- <= 0) throw new Error('写不进去'); return inner.add(row) } }
  const { decisions, groups } = setup({ messageStore: failing })
  await expect(decisions.start(wang, outing({ to: ['li', 'zhao'] }), 'human')).rejects.toThrow('写不进去')
  expect((await decisions.list(wang)).mine).toEqual([])
  expect((await inner.list('li')).filter(m => m.marks?.decision)).toEqual([])
  // Put to a group that turns it away while writing: no decision is left without its message.
  const group = await groupOf(groups, wang, [li])
  const put = groups.goalTransaction
  let calls = 0
  groups.goalTransaction = (...args) => (++calls === 2 ? Promise.reject(Object.assign(new Error('群已解散'), { statusCode: 404 })) : put(...args))
  await expect(decisions.start(wang, outing({ group: group.id }), 'human')).rejects.toThrow('群已解散')
  expect((await decisions.list(wang)).mine).toEqual([])
})

test('switched off: every call says so, and the list says it is not there', async () => {
  const { decisions: off } = setup({ enabled: false })
  expect(await off.list(wang)).toEqual({ available: false, canStart: false, waiting: [], mine: [] })
  expect(await off.stamp(wang)).toBe('')
  for (const call of [off.start(wang, outing({ to: ['li'] })), off.get(wang, 'abcdef12'), off.vote(wang, 'abcdef12', { choices: [1] }), off.close(wang, 'abcdef12', {}), off.nudge(wang, 'abcdef12')]) {
    const error = await rejects(call, 503, '决策模式尚未开放')
    expect(error.code).toBe('DECISION_UNAVAILABLE')
  }
  const { decisions } = setup({ groupsOn: false })
  const error = await rejects(decisions.start(wang, outing({ group: 'g-1' }), 'human'), 503, '群功能尚未开放')
  expect(error.code).toBe('DECISION_GROUPS_UNAVAILABLE')
  expect((await decisions.start(wang, outing({ to: ['li'] }), 'human')).decision.target).toBe('people')
})

test('while a few try decisions out, only they start one; whoever they ask answers it all the same', async () => {
  const { decisions, messages } = setup({ allowed: async p => p.id === 'wang' })
  // 李四 is not among them: he may not start one...
  const refused = await rejects(decisions.start(li, outing({ to: ['zhao'] }), 'human'), 503, '决策模式尚未开放')
  expect(refused.code).toBe('DECISION_UNAVAILABLE')
  expect(await decisions.list(li)).toEqual({ available: true, canStart: false, waiting: [], mine: [] })
  // ...but one 王小明 puts to him he sees, answers and follows as anyone asked does.
  const { decision } = await decisions.start(wang, outing({ to: ['li', 'zhao'] }), 'human')
  expect((await decisions.list(wang)).canStart).toBe(true)
  expect((await decisions.list(li)).waiting.map(d => d.id)).toEqual([decision.id])
  expect(await decisions.stamp(li)).not.toBe('')
  expect(await decisions.get(li, decision.id)).toMatchObject({ canVote: true, results: false })
  expect(await decisions.vote(li, decision.id, { choices: [1] }, 'human')).toMatchObject({ mine: { choices: [1] }, results: true, voted: 1 })
  await decisions.vote(zhao, decision.id, { choices: [2] }, 'human')
  expect((await messages.inbox(wang)).filter(m => m.fromId === SYSTEM.id).map(m => m.decision)).toEqual([{ id: decision.id, event: 'all-voted' }])
})

test('the lists: what waits for this person\'s vote and what they started; the stamp moves with every change', async () => {
  const { decisions, pass } = setup()
  const stamps = [await decisions.stamp(li)]
  const mark = async () => { const s = await decisions.stamp(li); expect(stamps).not.toContain(s); stamps.push(s) }
  const { decision } = await decisions.start(wang, outing({ to: ['li', 'zhao'] }), 'human')
  await mark()
  const listed = await decisions.list(li)
  expect(listed.waiting.map(d => d.id)).toEqual([decision.id])
  expect(listed.waiting[0]).toMatchObject({ results: false, ballots: [], pending: [], taskId: null, mine: { choices: null } })
  // Waiting for this person's vote: the options without a count, as on the card before voting.
  expect(listed.waiting[0].options).toEqual([{ n: 1, label: '爬山' }, { n: 2, label: '密室逃脱' }, { n: 3, label: '聚餐' }])
  expect((await decisions.list(wang)).mine[0]).toMatchObject({ id: decision.id, taskId: expect.any(String), voted: 0, total: 2 })
  pass(1000)
  await decisions.vote(zhao, decision.id, { choices: [1] }, 'human')
  await mark()
  pass(1000)
  await decisions.vote(li, decision.id, { choices: [2] }, 'human')
  await mark()
  expect((await decisions.list(li)).waiting).toEqual([])
  expect((await decisions.list(wang, { box: 'mine' })).mine[0]).toMatchObject({ voted: 2, options: [{ n: 1, label: '爬山', votes: 1, share: 50 }, { n: 2, label: '密室逃脱', votes: 1, share: 50 }, { n: 3, label: '聚餐', votes: 0, share: 0 }] })
  pass(1000)
  await decisions.close(wang, decision.id, {}, 'human')
  await mark()
})

test('options with pictures, between people: each job carries them, the text marks them, and each person reads them through their own job', async () => {
  const { decisions, messages, upload, own } = setup()
  const c = upload(wang, 'C 灵动岛.png'), e = upload(wang, 'E 折角签.jpg', 4096)
  const { decision } = await decisions.start(wang, { question: '搭伙客户端新 Logo 选哪个？', to: ['li', 'zhao'],
    options: [{ label: 'C 灵动岛', note: '双面胶囊', image: { fileId: c } }, { label: 'E 折角签', image: { fileId: e } }, '都不要'] }, 'human', { fileScope: own(wang) })
  expect(decision.options.map(o => o.image ?? null)).toEqual([{ fileId: c, fileName: 'C 灵动岛.png', fileSize: 2048 }, { fileId: e, fileName: 'E 折角签.jpg', fileSize: 4096 }, null])
  const [job] = (await messages.inbox(li)).filter(m => m.decision)
  const [theirs] = (await messages.inbox(zhao)).filter(m => m.decision)
  // The pictures go with each job, as files sent with a message do, and an older client reads which options have one.
  expect(job.decision).toEqual({ id: decision.id, images: 2 })
  expect(job.attachments).toEqual([
    { fileId: c, fileName: 'C 灵动岛.png', fileSize: 2048, title: 'C 灵动岛', project: '王小明的个人空间' },
    { fileId: e, fileName: 'E 折角签.jpg', fileSize: 4096, title: 'E 折角签', project: '王小明的个人空间' },
  ])
  expect(job.body.split('\n').slice(1, 5)).toEqual(['单选，选一个：', '1. C 灵动岛（双面胶囊）［图］', '2. E 折角签［图］', '3. 都不要'])
  // Each reads them through their own job, which the ways any attachment is read let them; the one who asked, through
  // one they sent. Someone else's job is not a way in.
  expect((await decisions.get(li, decision.id)).fileMessageId).toBe(job.id)
  expect((await decisions.get(zhao, decision.id)).fileMessageId).toBe(theirs.id)
  expect((await decisions.get(wang, decision.id)).fileMessageId).toBe(job.id)
  expect(await messages.hasFile(li, job.id, c)).toBe(true)
  expect(await messages.hasFile(wang, job.id, e)).toBe(true)
  await rejects(messages.hasFile(zhao, job.id, c), 404)
  // A list line keeps the pictures too; the result that goes out at the end carries none.
  expect((await decisions.list(li)).waiting[0].options.map(o => o.image?.fileId ?? null)).toEqual([c, e, null])
  await decisions.vote(li, decision.id, { choices: [2] }, 'human')
  await decisions.close(wang, decision.id, {}, 'human')
  expect((await messages.inbox(zhao)).find(m => m.decision?.result).attachments).toEqual([])
})

test('options with pictures, in a group: its message carries them, and everyone who sees the decision reads them through it', async () => {
  const { decisions, groups, upload, own } = setup()
  const group = await groupOf(groups, wang, [li, zhao])
  const c = upload(wang, 'C.png'), e = upload(wang, 'E.webp')
  const { decision } = await decisions.start(wang, outing({ group: group.id, options: [{ label: 'C 灵动岛', image: { fileId: c } }, { label: 'E 折角签', image: { fileId: e } }] }), 'human', { fileScope: own(wang) })
  const put = (await groups.detail(li, group.id, {}, 'human')).messages.find(m => m.decision)
  expect(put.decision).toEqual({ id: decision.id, images: 2 })
  expect(put.attachments.map(a => a.fileId)).toEqual([c, e])
  expect(put.body.split('\n').slice(2, 4)).toEqual(['1. C 灵动岛［图］', '2. E 折角签［图］'])
  // Someone who joined the group afterwards sees the decision, and its pictures, the same way.
  await groups.update(wang, group.id, 'members', { add: [sun.id] })
  for (const who of [wang, li, zhao, sun]) expect((await decisions.get(who, decision.id)).fileMessageId).toBe(put.id)
  for (const who of [li, sun]) expect(await groups.file(who, group.id, e, { messageId: put.id, checkOnly: true })).toBe(true)
  await decisions.vote(li, decision.id, { choices: [1] }, 'human')
  await decisions.close(wang, decision.id, {}, 'human')
  expect((await groups.detail(zhao, group.id, {}, 'human')).messages.find(m => m.decision?.result).attachments ?? []).toEqual([])
})

test('a picture for an option is checked before anything goes out, saying what to fix; without pictures nothing changes', async () => {
  const { decisions, messages, upload, own } = setup()
  const mine = upload(wang, 'C.png'), theirs = upload(li, 'L.png'), doc = upload(wang, '说明.pdf'), big = upload(wang, '大图.png', 10 * 1024 * 1024 + 1)
  const start = (pictures, fileScope = own(wang)) => decisions.start(wang, { question: '定一下', to: '李四',
    options: pictures.map((fileId, i) => ({ label: `选项${i + 1}`, ...(fileId ? { image: { fileId } } : {}) })) }, 'human', { fileScope })
  await rejects(start(['not-a-file', null]), 400, '选项图片要写上传后拿到的文件 ID')
  await rejects(start([mine, mine]), 400, '两个选项不能用同一张图')
  await rejects(start([mine, null], null), 503, '文件存储暂不可用')
  await rejects(start([theirs, null]), 404, '附件不存在，请重新上传')
  await rejects(start([doc, null]), 400, '选项图片只能是 png、jpg、webp 或 gif')
  await rejects(start([big, null]), 400, '选项图片最大 10 MB')
  await rejects(decisions.start(wang, { question: '定一下', to: '李四', options: [{ label: 'A', image: { fileId: mine, url: 'https://x' } }, 'B'] }, 'human', { fileScope: own(wang) }), 400, '选项图片格式无效')
  // A picture named without its number is not taken for no picture.
  for (const image of [{}, { fileId: '' }]) {
    await rejects(decisions.start(wang, { question: '定一下', to: '李四', options: [{ label: 'A', image }, 'B'] }, 'human', { fileScope: own(wang) }), 400, '选项图片要写上传后拿到的文件 ID')
  }
  expect((await messages.inbox(li)).filter(m => m.decision)).toEqual([])
  expect((await decisions.list(wang)).mine).toEqual([])
  // A retry of one already made finds it, whatever has become of the store for its pictures since.
  const made = await decisions.start(wang, { question: 'Logo 选哪个？', to: '李四', options: [{ label: 'C', image: { fileId: mine } }, 'E'], requestId: 'logo-1' }, 'human', { fileScope: own(wang) })
  const again = await decisions.start(wang, { question: 'Logo 选哪个？', to: '李四', options: [{ label: 'C', image: { fileId: mine } }, 'E'], requestId: 'logo-1' }, 'human', { fileScope: null })
  expect(again.decision.id).toBe(made.decision.id)
  expect(again.decision.options[0].image).toEqual({ fileId: mine, fileName: 'C.png', fileSize: 2048 })
  await decisions.close(wang, made.decision.id, {}, 'human')
  // No pictures: no space is asked for, and the decision is as it always was.
  const { decision } = await decisions.start(wang, { question: '定一下', to: '李四', options: ['A', 'B'] }, 'human')
  expect(decision.options.some(o => 'image' in o)).toBe(false)
  const job = (await messages.inbox(li)).find(m => m.decision?.id === decision.id && !m.decision.result)
  expect(job).toMatchObject({ attachments: [], decision: { id: decision.id } })
  expect(job.decision.images).toBeUndefined()
})

test('the routes the Skill and the panel share: the panel is the person, the Skill an agent that names itself', async t => {
  const { decisions, upload, own } = setup()
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => { req.who = me(req.get('X-Test-User') || 'wang'); next() })
  registerDecisionRoutes(app, '/files/api', decisions, async req => req.who, 'human', async req => own(req.who))
  registerDecisionRoutes(app, '/panel/api', decisions, async req => req.who, 'human')
  registerDecisionRoutes(app, '/skill/context', decisions, async req => req.who, 'agent')
  registerDecisionRoutes(app, '/off', null, async req => req.who, 'agent')
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.onTestFinished(() => server.close())
  const call = async (method, path, { user = 'wang', body, agent } = {}) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, headers: { 'X-Test-User': user, ...(agent ? { 'X-Potluck-Agent': agent } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined })
    return { status: r.status, data: await r.json(), cache: r.headers.get('cache-control') }
  }
  const made = await call('POST', '/panel/api/decisions', { body: outing({ to: ['李四', '赵六'] }) })
  expect(made).toMatchObject({ status: 200, cache: 'no-store', data: { decision: { question: '周五团建去哪？', from: { agent: null } } } })
  const id = made.data.decision.id
  expect((await call('POST', `/panel/api/decisions/${id}/vote`, { user: 'li', body: { choices: [1] } })).data.mine).toMatchObject({ by: 'human', agent: null })
  // From the Skill the agent is named by the header it sends with every call.
  expect((await call('POST', `/skill/context/decisions/${id}/vote`, { user: 'zhao', body: { choices: [2] }, agent: 'codex' })).data.mine).toMatchObject({ by: 'agent', agent: 'codex' })
  expect((await call('GET', `/skill/context/decisions/${id.slice(0, 8)}`, { user: 'li' })).data).toMatchObject({ id, voted: 2 })
  expect((await call('GET', '/skill/context/decisions?box=mine')).data.mine.map(d => d.id)).toEqual([id])
  expect((await call('POST', `/skill/context/decisions/${id}/nudge`, { agent: 'claude' })).data).toEqual({ error: '大家都投了，不用催', code: 'DECISION_CONFLICT' })
  expect((await call('POST', `/skill/context/decisions/${id}/close`, { body: { conclusion: '爬山' }, agent: 'claude' })).data).toMatchObject({ pushed: true, decision: { conclusion: '爬山' } })
  expect(await call('GET', `/panel/api/decisions/${id}`, { user: 'sun' })).toMatchObject({ status: 404, data: { code: 'DECISION_NOT_FOUND' } })
  expect(await call('POST', '/panel/api/decisions', { body: { question: '' } })).toMatchObject({ status: 400, data: { error: '问题不能为空', code: 'DECISION_INVALID' } })
  // A picture is named only where the route says whose own space it is in; the person's own, asked of this request.
  const picture = upload(wang, 'C.png')
  const pictured = { question: 'Logo 选哪个？', to: ['李四'], options: [{ label: 'C', image: { fileId: picture } }, 'E'] }
  expect(await call('POST', '/panel/api/decisions', { body: pictured })).toMatchObject({ status: 503, data: { error: '文件存储暂不可用' } })
  expect(await call('POST', '/files/api/decisions', { user: 'li', body: { ...pictured, to: ['赵六'] } })).toMatchObject({ status: 404, data: { error: '附件不存在，请重新上传' } })
  expect((await call('POST', '/files/api/decisions', { body: pictured })).data.decision.options[0].image).toEqual({ fileId: picture, fileName: 'C.png', fileSize: 2048 })
  // Where decisions are not there at all: the list says so, everything else is refused the same way as switched off.
  expect((await call('GET', '/off/decisions')).data).toEqual({ available: false, canStart: false, waiting: [], mine: [] })
  expect(await call('POST', '/off/decisions', { body: outing({ to: ['李四'] }) })).toMatchObject({ status: 503, data: { code: 'DECISION_UNAVAILABLE' } })
})

// The same people when what they ask comes in English (the route's withRequestLocale gives the principal `locale: 'en'`).
const inEnglish = person => ({ ...person, locale: 'en' })

test('refuses in the language of whoever asks, with the code it always had', async t => {
  const { decisions } = setup()
  const error = await decisions.start(inEnglish(wang), { question: '', to: '李四', options: ['A', 'B'] }, 'human').catch(e => e)
  expect(error).toMatchObject({ statusCode: 400, code: 'DECISION_INVALID' })
  expect(errorMessage(error, 'en')).toBe("The question can't be empty.")
  expect(errorMessage(error, 'zh-CN')).toBe('问题不能为空')
  // Over HTTP: what the request says it shows (X-Potluck-Lang) before the person's own choice; the code the same.
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => { req.who = me(req.get('X-Test-User') || 'wang'); next() })
  registerDecisionRoutes(app, '/skill/context', decisions, async req => req.who, 'agent')
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.onTestFinished(() => server.close())
  const call = async (path, headers = {}, body) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: body ? 'POST' : 'GET', headers: { ...headers, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined })
    return { status: r.status, data: await r.json() }
  }
  expect(await call('/skill/context/decisions', { 'X-Potluck-Lang': 'en' }, { question: '', to: ['李四'], options: ['A', 'B'] })).toEqual({ status: 400, data: { error: "The question can't be empty.", code: 'DECISION_INVALID' } })
  expect(await call('/skill/context/decisions/0123456789', { 'X-Potluck-Lang': 'en' })).toEqual({ status: 404, data: { error: "This decision doesn't exist, or you can't see it.", code: 'DECISION_NOT_FOUND' } })
  expect(await call('/skill/context/decisions/0123456789')).toEqual({ status: 404, data: { error: '没有这个决策，或你看不到它', code: 'DECISION_NOT_FOUND' } })
})

test('keeps what a decision says as an event: everyone reads the same message in their own language', async () => {
  const { decisions, groups } = setup()
  const group = await groupOf(groups, wang, [li, zhao])
  // 王小明 asks from an English panel; 李四 and 赵六 read Chinese.
  const { decision } = await decisions.start(inEnglish(wang), outing({ group: group.id, detail: '预算人均 300', dueAt: new Date(START + 2 * 86400_000 + 3600_000 * 7).toISOString() }), 'human')
  const said = async (who, which) => (await groups.detail(who, group.id, {}, 'human')).messages.filter(m => m.decision?.id === decision.id).find(which)
  const put = m => !m.decision.result && !m.decision.nudge
  expect((await said(li, put)).body.split('\n')).toEqual(['【决策】周五团建去哪？', '预算人均 300', '单选，选一个：', '1. 爬山（周六上午出发）', '2. 密室逃脱', '3. 聚餐', '截止：11-28 18:00（北京时间）', '请在搭伙面板里点选。'])
  expect((await said(inEnglish(wang), put)).body.split('\n')).toEqual(['[Decision] 周五团建去哪？', '预算人均 300', 'Pick one:', '1. 爬山 (周六上午出发)', '2. 密室逃脱', '3. 聚餐', 'Closes: 11-28 18:00 (Beijing time)', 'Pick in the Potluck panel.'])
  await decisions.vote(li, decision.id, { choices: [1] }, 'human')
  await decisions.nudge(inEnglish(wang), decision.id)
  const nudge = m => m.decision.nudge
  expect((await said(li, nudge)).body).toBe('【决策提醒】「周五团建去哪？」还等 赵六 投票，请在搭伙面板里点选。')
  expect((await said(inEnglish(zhao), nudge)).body).toBe('[Decision reminder] “周五团建去哪？” is still waiting for 赵六 to vote. Pick in the Potluck panel.')
  await decisions.close(inEnglish(wang), decision.id, { conclusion: '去爬山' }, 'human')
  const result = m => m.decision.result
  expect((await said(zhao, result)).body.split('\n')).toEqual(['【决策结果】周五团建去哪？', '结论：去爬山', '1. 爬山：1 票（100%）', '2. 密室逃脱：0 票', '3. 聚餐：0 票', '2 人里 1 人投了，没投：赵六'])
  expect((await said(inEnglish(li), result)).body.split('\n')).toEqual(['[Decision result] 周五团建去哪？', 'Conclusion: 去爬山', '1. 爬山: 1 vote (100%)', '2. 密室逃脱: 0 votes', '3. 聚餐: 0 votes', '1 of 2 voted. Not voted: 赵六'])
})

test('tells the one who asked in their own language when nobody asks for it: its time is up', async () => {
  // 王小明 chose English for himself; the decision was started from a Chinese panel.
  const { decisions, messageStore, pass } = setup({ english: ['wang'] })
  const { decision } = await decisions.start(wang, outing({ to: ['li', 'zhao'], dueAt: new Date(START + 3600_000).toISOString() }), 'human')
  await decisions.vote(li, decision.id, { choices: [1] }, 'human')
  pass(3600_000 + 1)
  await decisions.tick()
  const told = (await messageStore.list(wang.id, {})).filter(m => m.fromId === SYSTEM.id)
  expect(told).toHaveLength(1)
  const short = decision.id.slice(0, 8)
  expect(told[0].body).toBe(`The decision “周五团建去哪？” reached its closing time and ended by itself: 爬山 1 vote, 密室逃脱 0 votes, 聚餐 0 votes. Not voted: 赵六. To announce a conclusion, write a line in the Potluck panel, or run decision-close ${short} --conclusion "conclusion". (Decision ${short})`)
  expect(told[0].marks).toMatchObject({ decision: { id: decision.id, event: 'due' }, event: { type: 'decisions.event.due' } })
  expect(renderEvent('zh-CN', told[0].marks.event)).toBe(`决策「周五团建去哪？」到截止时间了，已自动结束：爬山 1 票、密室逃脱 0 票、聚餐 0 票。没投：赵六。要公布结论，到搭伙面板里写一句，或运行 decision-close ${short} --conclusion "结论"。（决策编号 ${short}）`)
})
