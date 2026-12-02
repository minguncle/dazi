// 席位找本人：内存和 MySQL 两套跑同一组情形。[x, y] 是同一份存储上的两个服务实例（内存时可以是同一个）。
import { expect, vi } from 'vitest'
import { errorMessage } from '../../server/i18n/index.mjs'

// A refusal's words as someone reading Chinese is told them (an error's own message is English, for logs).
const inChinese = promise => promise.then(() => null, error => errorMessage(error, 'zh-CN'))

export async function checkSeatCalls({ groups: [x, y], goals, owner, other }) {
  const { group: { id } } = await x.create(owner, { name: '席位来信', memberIds: [other.id] })
  const { group: { id: quiet } } = await y.create(owner, { name: '没有目标', memberIds: [other.id] })
  await goals.start(owner, id, { title: '收尾', doneWhen: '负责人拍板', agent: 'claude', session: 's-claude', requestId: 'seat-call-goal' })
  await goals.join(owner, id, { agent: 'codex', session: 's-codex' })
  let n = 0
  const say = (g, agent, body, extra = {}, gid = id) => g.send(owner, gid, { body, fromAgent: agent, requestId: `r${++n}`, ...extra }, 'agent').then(r => r.message)
  const calls = async (g, who = owner) => (await g.list(who)).groups.find(row => row.id === id).calls
  const view = async (g, q = {}) => g.detail(owner, id, { peek: '1', ...q }, 'human')

  // ---- 不算找本人 ----
  const broadcast = await say(x, 'claude', '@所有人 今天切生产，先别动测试机', { mentions: ['all'] })
  // 广播里顺带也点了主人，仍是广播
  const loud = await say(y, 'claude', '@所有人 @王小明 切之前都停一下', { mentions: ['all', owner.id] })
  const lead = await say(y, 'claude', '进度：用例在跑')
  // 同一个主人的两个席位互相说话，即便顺带点了主人
  const between = await say(x, 'codex', '@王小明 这条我接了，先跑门禁', { mentions: [owner.id], replyToId: lead.id })
  // 用派活的方式点名
  const job = await y.send(owner, id, { kind: 'task', body: '补用例', assignees: [{ id: owner.id, agent: 'codex' }], mentions: [owner.id], fromAgent: 'claude', requestId: `r${++n}` }, 'agent').then(r => r.message)
  const colleague = await say(x, 'claude', '@乙 帮我看下测试环境', { mentions: [other.id] })
  const self = await y.send(owner, id, { body: '我自己记一笔', mentions: [owner.id], requestId: `r${++n}` }, 'human').then(r => r.message)
  // 别人的同种 Agent：乙的 codex 说了一句，甲的 codex 回它、顺带点了甲。两个 codex 是两个席位，这是席位之间说话
  const othersCodex = await x.send(other, id, { body: '我这边 codex 跑完了，你那边呢', fromAgent: 'codex', requestId: `o${++n}` }, 'agent').then(r => r.message)
  const sameKind = await say(y, 'codex', '@王小明 我这边也跑完了', { mentions: [owner.id], replyToId: othersCodex.id })
  // 没有在跑的目标：Agent 说话不是席位在问
  await say(x, 'claude', '新机器能只读登录吗？', { mentions: [owner.id] }, quiet)
  for (const g of [x, y]) {
    expect(await calls(g)).toBe(0)
    expect((await g.list(owner)).groups.find(row => row.id === quiet).calls).toBe(0)
    const seen = (await view(g)).messages
    for (const m of [broadcast, loud, lead, between, job, colleague, self, sameKind]) expect(seen.find(v => v.id === m.id), m.body).not.toHaveProperty('seatCall')
  }
  await expect(inChinese(x.ack(owner, id, broadcast.id, 'human'))).resolves.toContain('没有提醒你')

  // ---- 明确找本人 ----
  const first = await say(y, 'claude', '新生产机能用测试机那把钥匙只读登录吗？', { mentions: [owner.id] })
  // 回自己说过的话再问一句，也算
  const again = await say(x, 'claude', '@王小明 今天要切，等你一句话', { mentions: [owner.id], replyToId: first.id })
  for (const g of [x, y]) {
    expect(await calls(g)).toBe(2)
    expect(await calls(g, other)).toBe(0)
    const seen = await view(g)
    expect(seen.messages.find(v => v.id === first.id)).toMatchObject({ seatCall: true, callSeen: false, receipt: { canAck: true } })
    expect(seen.group).toMatchObject({ calls: 2 })
  }

  // ---- 只有真的展示过的才算看过 ----
  // 后面又来了一页多的话，主人打开群只拿到最新一页，两条问题都不在页里
  for (let i = 0; i < 6; i++) await x.send(other, id, { body: `闲聊 ${i}`, requestId: `chat${i}` }, 'human')
  const latest = await view(y, { limit: '5' })
  expect(latest.messages.map(m => m.id)).not.toContain(first.id)
  // 页外的问题由服务端一起给出，面板据此放在输入框上方
  expect(latest.seatCalls.map(m => m.id)).toEqual([first.id, again.id])
  // 只给这几条来信本身：它们回的、引的那些消息不随详情给（要看就跳到时间线里那条）
  expect(Object.keys(latest).filter(k => /^seatCall/.test(k))).toEqual(['seatCalls'])
  expect(JSON.stringify(latest)).not.toContain(lead.body)
  const top = latest.messages.at(-1).seq
  // 拿到最新一页、按最新游标标已读，不消页外的问题
  await x.update(owner, id, 'read', { seq: top }, 'human')
  expect(await calls(y)).toBe(2)
  // Agent 说它看过也不算
  await y.update(owner, id, 'read', { seq: top, shown: [first.id, again.id] }, 'agent')
  expect(await calls(x)).toBe(2)
  // 别人的消息、别的群的编号混进来，什么也不做
  await expect(inChinese(x.update(owner, id, 'read', { seq: top, shown: 'all' }, 'human'))).resolves.toContain('已看消息无效')
  await x.update(owner, id, 'read', { seq: top, shown: [latest.messages[0].id, broadcast.id] }, 'human')
  expect(await calls(y)).toBe(2)
  // 面板说哪条展示了，就只消哪条
  await y.update(owner, id, 'read', { seq: top, shown: [first.id] }, 'human')
  for (const g of [x, y]) expect(await calls(g)).toBe(1)
  // 看过不等于回过：它仍在等他回话，所以服务端仍把它给面板放在输入框上方
  const after = await view(x)
  expect(after.seatCalls.map(m => m.id)).toEqual([first.id, again.id])
  expect(after.seatCalls[0]).toMatchObject({ seatCall: true, callSeen: true, callDone: false })

  // ---- 回复、已阅照旧按那一条消，撤回的不等人 ----
  await x.send(owner, id, { body: '可以，只读', replyToId: again.id, requestId: 'answer' }, 'human')
  expect(await calls(y)).toBe(0)
  expect((await view(y)).seatCalls.map(m => m.id)).toEqual([first.id])
  const third = await say(y, 'claude', '日志要不要一起拉？', { mentions: [owner.id] })
  expect(await calls(x)).toBe(1)
  await x.ack(owner, id, third.id, 'human')
  expect(await calls(y)).toBe(0)
  await y.ack(owner, id, first.id, 'human')
  expect((await view(x)).seatCalls).toEqual([])
  const fourth = await say(x, 'claude', '还在吗？', { mentions: [owner.id] })
  expect(await calls(y)).toBe(1)
  expect((await view(x)).seatCalls.map(m => m.id)).toContain(fourth.id)
  await y.mutate(owner, id, fourth.id, 'recall', {}, 'agent')
  // 撤回了就不再等人：详情里没有它，面板那一行也就没有它
  expect((await view(x)).seatCalls.map(m => m.id)).not.toContain(fourth.id)
  for (const g of [x, y]) expect(await calls(g)).toBe(0)
  // 他自己说过的话从来不算他的未读
  expect((await x.list(owner)).groups.find(row => row.id === id).unread).toBe(0)

  // ---- 席位换了会话还是同一个席位 ----
  await goals.join(owner, id, { agent: 'codex', session: 's-codex-2', takeOver: true })
  const fresh = await say(y, 'codex', '换了个会话，接着问：白名单开了吗？', { mentions: [owner.id] })
  expect(await calls(x)).toBe(1)
  await x.ack(owner, id, fresh.id, 'human')
  expect(await calls(y)).toBe(0)

  // ---- 目标到期了、还没来得及收：席位说话不再算来信 ----
  const now = Date.now()
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    vi.setSystemTime(now + 8 * 24 * 3600_000)
    await say(x, 'claude', '过期以后还在问？', { mentions: [owner.id] })
    expect(await calls(y)).toBe(0)
  } finally { vi.useRealTimers() }

  // ---- 目标结束了：同样不算 ----
  await goals.close(owner, id, { outcome: 'done', summary: '收了' })
  await say(y, 'claude', '结束以后还在问？', { mentions: [owner.id] })
  for (const g of [x, y]) expect(await calls(g)).toBe(0)
}

// 群主解散了群：群从列表消失，席位来信不再计数、不再列出，也不能再按已阅或报看过。
export async function checkDissolvedSeatCalls({ groups: [x, y], goals, owner, other }) {
  const { group: { id } } = await x.create(owner, { name: '要解散的群', memberIds: [other.id] })
  await goals.start(owner, id, { title: '收尾', doneWhen: '', agent: 'claude', session: 's-dissolve', requestId: 'dissolve-goal' })
  const call = (await y.send(owner, id, { body: '这条要你定', mentions: [owner.id], fromAgent: 'claude', requestId: 'dissolve-call' }, 'agent')).message
  expect((await x.list(owner)).groups.find(g => g.id === id).calls).toBe(1)
  expect((await y.detail(owner, id, { peek: '1' }, 'human')).seatCalls.map(m => m.id)).toEqual([call.id])
  // A group with a running goal cannot be dissolved: the goal ends first; the question asked before still waits.
  await expect(inChinese(x.dissolve(owner, id, { name: '要解散的群' }))).resolves.toContain('先结束目标再解散')
  await goals.close(owner, id, { outcome: 'done', summary: '收了' })
  expect((await y.list(owner)).groups.find(g => g.id === id).calls).toBe(1)
  await x.dissolve(owner, id, { name: '要解散的群' })
  for (const g of [x, y]) {
    // No group in the list means no red dot and nothing counted in 待看.
    expect((await g.list(owner)).groups.some(row => row.id === id)).toBe(false)
    expect((await g.list(owner, { all: '1' })).groups.some(row => row.id === id)).toBe(false)
    await expect(g.detail(owner, id, { peek: '1' }, 'human')).rejects.toMatchObject({ statusCode: 404, code: 'GROUP_DISSOLVED' })
    await expect(g.update(owner, id, 'read', { seq: 0, shown: [call.id] }, 'human')).rejects.toMatchObject({ statusCode: 404 })
    await expect(g.ack(owner, id, call.id, 'human')).rejects.toMatchObject({ statusCode: 404 })
  }
}
