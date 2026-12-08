// @vitest-environment node
// 交付卡跟着结论变：派活的人（或他的 AI）回交付时带 verdict（accept 收下／revise 要改），存在这条消息的 marks 上、读群露出 verdict；
// 点「让 AI 评估」记一笔「某某评估中」（新表 kb_group_delivery_evals），全群在详情的 deliveryEvals 里看得到，30 分钟后不再算。
import { it, expect, vi } from 'vitest'
import express from 'express'
import { once } from 'node:events'
import { createMemoryGroupStore, createGroups, registerGroupRoutes, DELIVERY_EVAL_TTL_MS } from '../server/groups.mjs'

const who = id => ({ kind: 'user', id, name: id })
const [a, b, c, e] = ['甲', '乙', '丙', '丁'].map(who)
function fixture() {
  const store = createMemoryGroupStore()
  const identity = { getUser: async id => [a, b, c, e].find(p => p.id === id), listUsers: async ({ q }) => [a, b, c, e].filter(p => p.name === q || p.id === q) }
  const groups = createGroups({
    store, identity,
    accessible: async () => [], projectMembers: async () => [],
    fileMeta: async fileId => ({ fileId, fileName: '文件' }), openFile: async () => ({ name: '文件' }),
    readEntry: async () => ({ content: '内容' }), share: async () => ({ title: '条目' }),
  })
  return groups
}
let n = 0
const say = (g, me, id, input, via = 'human') => g.send(me, id, { requestId: `v${++n}`, ...input }, via).then(r => r.message)
const fail = p => p.then(() => null, error => error)
const read = async (g, me, id) => (await g.detail(me, id, { peek: '1' }, 'human')).messages
// 甲派活给乙，乙回一条交付
async function delivered(g) {
  const { group: { id } } = await g.create(a, { name: '交付', memberIds: [b.id, c.id] })
  const task = await say(g, a, id, { kind: 'task', body: '把首页改好', assignees: [b.id] })
  const delivery = await say(g, b, id, { body: '改好了，见附件说明', replyToId: task.id })
  return { id, task, delivery }
}

it('verdict：只收 accept／revise，必须回一条本群没撤回的消息', async () => {
  const g = fixture()
  const { id, delivery } = await delivered(g)
  const bad = await fail(say(g, a, id, { body: '好', replyToId: delivery.id, verdict: 'ok' }))
  expect(bad).toMatchObject({ statusCode: 400, code: 'GROUP_INVALID' })
  expect(await fail(say(g, a, id, { body: '好', replyToId: delivery.id, verdict: true }))).toMatchObject({ statusCode: 400 })
  const noReply = await fail(say(g, a, id, { body: '收下了', verdict: 'accept' }))
  expect(noReply).toMatchObject({ statusCode: 400, code: 'GROUP_INVALID' })
  // 别的群的消息不算
  const { group: { id: other } } = await g.create(a, { name: '别的群', memberIds: [b.id] })
  const elsewhere = await say(g, b, other, { body: '另一件' })
  expect(await fail(say(g, a, id, { body: '收下', replyToId: elsewhere.id, verdict: 'accept' })))
    .toMatchObject({ statusCode: 400, code: 'GROUP_INVALID' })
  // 撤回的不算
  const gone = await say(g, b, id, { body: '交错了', replyToId: delivery.id })
  await g.mutate(b, id, gone.id, 'recall', {}, 'human')
  expect(await fail(say(g, a, id, { body: '收下', replyToId: gone.id, verdict: 'accept' })))
    .toMatchObject({ statusCode: 400, code: 'GROUP_INVALID' })
  // 都被拒了：群里没多出带结论的消息
  expect((await read(g, a, id)).filter(m => m.verdict)).toEqual([])
})

it('verdict：只有派这件活的人（或他的 AI）能给；链顶是自己发的也算', async () => {
  const g = fixture()
  const { id, task, delivery } = await delivered(g)
  // 交活的人自己、旁边的成员都不行
  for (const me of [b, c]) {
    expect(await fail(say(g, me, id, { body: '收下', replyToId: delivery.id, verdict: 'accept' })))
      .toMatchObject({ statusCode: 403, code: 'GROUP_FORBIDDEN' })
  }
  // 派活的人亲手给
  const accept = await say(g, a, id, { body: '收下了', replyToId: delivery.id, verdict: 'accept' })
  expect(accept.verdict).toBe('accept')
  // 派活的人的 AI 从命令行给，带 kind=task 也可以（再派一轮返工）
  const revise = await say(g, a, id, { body: '标题再短一点', replyToId: delivery.id, verdict: 'revise', fromAgent: 'claude' }, 'agent')
  expect(revise.verdict).toBe('revise')
  const again = await say(g, a, id, { kind: 'task', body: '按意见再改一版', assignees: [b.id], replyToId: delivery.id, verdict: 'revise' })
  expect(again.verdict).toBe('revise')
  // 隔了好几层回复也认：乙的交付 ← 丙插话 ← 乙补充，最上面是甲的派活
  const aside = await say(g, c, id, { body: '我也看看', replyToId: delivery.id })
  const more = await say(g, b, id, { body: '补一句说明', replyToId: aside.id })
  expect((await say(g, a, id, { body: '收下', replyToId: more.id, verdict: 'accept' })).verdict).toBe('accept')
  // 链顶不是派活消息、但是甲自己发的：也算
  const ask = await say(g, a, id, { body: '谁帮我看下这个报错' })
  const answer = await say(g, b, id, { body: '是缓存的问题，已清', replyToId: ask.id })
  expect((await say(g, a, id, { body: '好了', replyToId: answer.id, verdict: 'accept' })).verdict).toBe('accept')
  // 链顶是丙发的、链上也没有甲派的活：甲不行
  const cAsk = await say(g, c, id, { body: '丙自己的问题' })
  const bAnswer = await say(g, b, id, { body: '回丙', replyToId: cAsk.id })
  expect(await fail(say(g, a, id, { body: '收下', replyToId: bAnswer.id, verdict: 'accept' }))).toMatchObject({ statusCode: 403 })
  // 链上经过的派活消息是甲发的就算，哪怕链顶是丙：丙提问 ← 甲回它并派活给乙 ← 乙交付
  const subTask = await say(g, a, id, { kind: 'task', body: '乙来答丙', assignees: [b.id], replyToId: cAsk.id })
  const subDone = await say(g, b, id, { body: '答好了', replyToId: subTask.id })
  expect((await say(g, a, id, { body: '收下', replyToId: subDone.id, verdict: 'accept' })).verdict).toBe('accept')
  expect(task.verdict).toBeUndefined()
})

it('verdict：读群露出、撤回后不露；分道和不带时一样', async () => {
  const g = fixture()
  const { id, delivery } = await delivered(g)
  const plainHuman = await say(g, a, id, { body: '看到了', replyToId: delivery.id })
  const withHuman = await say(g, a, id, { body: '收下了', replyToId: delivery.id, verdict: 'accept' })
  const plainAi = await say(g, a, id, { body: '我看过了', replyToId: delivery.id, fromAgent: 'claude', say: '看过了' }, 'agent')
  const withAi = await say(g, a, id, { body: '要改', replyToId: delivery.id, fromAgent: 'claude', say: '要改', verdict: 'revise' }, 'agent')
  expect([withHuman.lane, withAi.lane]).toEqual([plainHuman.lane, plainAi.lane])
  expect([withHuman.thread, withAi.thread]).toEqual([plainHuman.thread, plainAi.thread])
  // 乙那边读群看得到
  const seen = new Map((await read(g, b, id)).map(m => [m.id, m]))
  expect(seen.get(withHuman.id).verdict).toBe('accept')
  expect(seen.get(withAi.id).verdict).toBe('revise')
  expect(seen.get(plainHuman.id).verdict).toBeUndefined()
  await g.mutate(a, id, withHuman.id, 'recall', {}, 'human')
  expect((await read(g, b, id)).find(m => m.id === withHuman.id)).toMatchObject({ recalled: true })
  expect((await read(g, b, id)).find(m => m.id === withHuman.id).verdict).toBeUndefined()
})

it('评估中：记一笔全群看得到，取消、过 30 分钟都不再返回，每次写 rev 自增', async () => {
  let time = Date.now()
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => time)
  try {
    const g = fixture()
    const { id, delivery } = await delivered(g)
    const before = (await g.detail(c, id, { peek: '1' })).laneDismissRev
    expect((await g.detail(c, id, { peek: '1' })).deliveryEvals).toEqual({})
    const on = await g.deliveryEval(a, id, delivery.id, { agent: 'claude' })
    expect(on).toMatchObject({ ok: true, messageId: delivery.id, on: true })
    expect(on.rev).toBe(before + 1)
    expect(on.deliveryEvals).toEqual({ [delivery.id]: [{ userId: a.id, name: a.name, agent: 'claude', at: time }] })
    // 别的成员在详情里看得到
    expect((await g.detail(c, id, { peek: '1' })).deliveryEvals).toEqual(on.deliveryEvals)
    // 不带 agent 也行；同一人再点一次是更新那一笔，不重复
    time += 1000
    const second = await g.deliveryEval(b, id, delivery.id, {})
    expect(second.rev).toBe(on.rev + 1)
    const again = await g.deliveryEval(a, id, delivery.id, { agent: 'codex' })
    expect(again.deliveryEvals[delivery.id]).toEqual([
      { userId: b.id, name: b.name, agent: '', at: time },
      { userId: a.id, name: a.name, agent: 'codex', at: time },
    ])
    // 取消只取消自己那一笔
    const off = await g.deliveryEval(a, id, delivery.id, { on: false })
    expect(off).toMatchObject({ on: false, rev: again.rev + 1 })
    expect(off.deliveryEvals[delivery.id]).toEqual([{ userId: b.id, name: b.name, agent: '', at: time }])
    // 30 分钟内还在，过了就不返回
    time += DELIVERY_EVAL_TTL_MS
    expect((await g.detail(a, id, { peek: '1' })).deliveryEvals[delivery.id]).toHaveLength(1)
    time += 1
    expect((await g.detail(a, id, { peek: '1' })).deliveryEvals).toEqual({})
    // 过期后另一条上再记一笔，返回里只有新的
    const task2 = await say(g, a, id, { kind: 'task', body: '第二件', assignees: [c.id] })
    expect((await g.deliveryEval(c, id, task2.id, {})).deliveryEvals).toEqual({ [task2.id]: [{ userId: c.id, name: c.name, agent: '', at: time }] })
  } finally {
    clock.mockRestore()
  }
})

it('评估中：非成员、撤回的、别的群的消息、参数不对都拒', async () => {
  const g = fixture()
  const { id, delivery } = await delivered(g)
  expect(await fail(g.deliveryEval(e, id, delivery.id, {}))).toMatchObject({ statusCode: 404 })
  const gone = await say(g, b, id, { body: '交错了' })
  await g.mutate(b, id, gone.id, 'recall', {}, 'human')
  expect(await fail(g.deliveryEval(a, id, gone.id, {}))).toMatchObject({ statusCode: 404 })
  const { group: { id: other } } = await g.create(a, { name: '别的群', memberIds: [b.id] })
  const elsewhere = await say(g, b, other, { body: '另一件' })
  expect(await fail(g.deliveryEval(a, id, elsewhere.id, {}))).toMatchObject({ statusCode: 404 })
  expect(await fail(g.deliveryEval(a, id, delivery.id, { agent: 'x'.repeat(33) }))).toMatchObject({ statusCode: 400 })
  expect(await fail(g.deliveryEval(a, id, delivery.id, { agent: 3 }))).toMatchObject({ statusCode: 400 })
  expect(await fail(g.deliveryEval(a, id, delivery.id, { on: 'yes' }))).toMatchObject({ statusCode: 400 })
  expect(await fail(g.deliveryEval(a, id, delivery.id, { who: a.id }))).toMatchObject({ statusCode: 400 })
  expect((await g.detail(a, id, { peek: '1' })).deliveryEvals).toEqual({})
})

it('评估中和结论走 HTTP：面板（人）和命令行（AI）两个入口都通', async () => {
  const g = fixture()
  const { id, delivery } = await delivered(g)
  const app = express()
  app.use(express.json())
  registerGroupRoutes(app, '/panel', g, async () => a, 'human')
  registerGroupRoutes(app, '/skill', g, async () => c)
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const base = 'http://127.0.0.1:' + server.address().port
    const post = async (path, body = {}) => {
      const res = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      return { status: res.status, ...await res.json() }
    }
    const byPerson = await post(`/panel/groups/${id}/messages/${delivery.id}/eval`, { agent: 'claude' })
    expect(byPerson).toMatchObject({ status: 200, ok: true, on: true, messageId: delivery.id })
    const byAgent = await post(`/skill/groups/${id}/messages/${delivery.id}/eval`, {})
    expect(byAgent.deliveryEvals[delivery.id].map(x => x.userId)).toEqual([a.id, c.id])
    const verdict = await post(`/panel/groups/${id}/messages`, { requestId: 'http-v', body: '收下', replyToId: delivery.id, verdict: 'accept' })
    expect(verdict.message.verdict).toBe('accept')
    expect(await post(`/skill/groups/${id}/messages`, { requestId: 'http-c', body: '收下', replyToId: delivery.id, verdict: 'accept' }))
      .toMatchObject({ status: 403, code: 'GROUP_FORBIDDEN' })
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
})

it('verdict：嵌套派活只认最近那一层的派活人，上游派活人不能越级；最近那层撤回了才往上认', async () => {
  const g = fixture()
  const { group: { id } } = await g.create(a, { name: '嵌套', memberIds: [b.id, c.id, e.id] })
  // 甲派给乙；乙在这条下面再派给丙；丙交付
  const top = await say(g, a, id, { kind: 'task', body: '把首页改好', assignees: [b.id] })
  const sub = await say(g, b, id, { kind: 'task', body: '配图你来', assignees: [c.id], replyToId: top.id })
  const pic = await say(g, c, id, { body: '配图好了', replyToId: sub.id })
  // 甲是上游派活人，不是派这份配图的人：不能给结论；旁人更不行
  for (const me of [a, e]) {
    expect(await fail(say(g, me, id, { body: '收下', replyToId: pic.id, verdict: 'accept' })))
      .toMatchObject({ statusCode: 403, code: 'GROUP_FORBIDDEN' })
  }
  expect((await say(g, b, id, { body: '收下', replyToId: pic.id, verdict: 'accept' })).verdict).toBe('accept')
  // 乙把那条派活撤回后，最近一层没撤回的派活是甲的：甲能给，乙不能
  await g.mutate(b, id, sub.id, 'recall', {}, 'human')
  expect(await fail(say(g, b, id, { body: '再改', replyToId: pic.id, verdict: 'revise' }))).toMatchObject({ statusCode: 403 })
  expect((await say(g, a, id, { body: '收下', replyToId: pic.id, verdict: 'accept' })).verdict).toBe('accept')
})
