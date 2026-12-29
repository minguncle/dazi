// @vitest-environment node
import { it, expect } from 'vitest'
import express from 'express'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { createMemoryGroupStore, createGroups, registerGroupRoutes } from '../server/groups.mjs'

// These people read Dazi in Chinese (their own choice); someone reading English is { ...person, locale: 'en' }.
const who = id => ({ kind: 'user', id, name: id, locale: 'zh-CN' })
const [a, b, c, e] = ['甲', '乙', '丙', '丁'].map(who)
const PNG = 'data:image/png;base64,' + Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(32)]).toString('base64')

function fixture(overrides = {}) {
  const identity = { getUser: async id => [a, b, c, e].find(p => p.id === id) }
  return createGroups({
    store: createMemoryGroupStore(), identity, accessible: async () => [], projectMembers: async () => [],
    cards: async people => new Map(people.map(p => [p.id, { name: p.name + '的 Agent', avatar: 'face-' + p.id, bio: '', clients: [] }])),
    fileMeta: async fileId => ({ fileId }), openFile: async () => ({}), readEntry: async () => ({}), share: async () => ({}),
    ...overrides,
  })
}
const say = (extra = {}) => ({ body: '看一下', requestId: randomUUID(), ...extra })
async function room(g, members = [b, c]) {
  return (await g.create(a, { name: '协作', memberIds: members.map(p => p.id) })).group.id
}
const code = async promise => promise.then(() => null, error => error.code)

it('keeps a person pressing 已阅 apart from their agent having read the message', async () => {
  const g = fixture(), id = await room(g)
  const { message } = await g.send(a, id, say({ mentions: ['all'] }))
  expect(message.mentionsAll).toBe(true)
  // The sender is never on their own list.
  expect(message.receipt).toMatchObject({ total: 2, acked: 0, canAck: false })
  expect(message.receipt.people.map(p => [p.id, p.by])).toEqual([[b.id, null], [c.id, null]])

  // Read from the command line: the agent has it, the person has not said so.
  await g.detail(b, id, {}, 'agent')
  const seen = (await g.detail(a, id, { peek: '1' })).messages.at(-1).receipt
  expect(seen.acked).toBe(0)
  expect(seen.people.find(p => p.id === b.id).by).toBe('agent')
  // 值守 AI 看过不算本人已读（口径第 36 条）：本人的提醒还留着，等他自己看、回或点已阅。
  expect((await g.inbox(b, { unread: true })).length).toBe(1)

  // The panel refreshing in the background is nobody reading.
  await g.detail(c, id, { peek: '1' }, 'human')
  expect((await g.detail(a, id, { peek: '1' })).messages.at(-1).receipt.people.find(p => p.id === c.id).by).toBe(null)

  const mine = (await g.ack(b, id, message.id, 'human')).message.receipt
  expect(mine).toMatchObject({ acked: 1, mine: 'human', canAck: false })
  // Pressing again changes nothing.
  expect((await g.ack(b, id, message.id, 'human')).message.receipt.acked).toBe(1)

  // 已阅 by the person clears the reminder, so their agent has nothing left to announce.
  expect((await g.inbox(c, { unread: true })).length).toBe(1)
  await g.ack(c, id, message.id, 'human')
  expect((await g.inbox(c, { unread: true })).length).toBe(0)

  expect(await code(g.ack(a, id, message.id, 'human'))).toBe('GROUP_INVALID')
  expect((await g.send(a, id, say())).message.receipt).toBeUndefined()
})

it('records the agent as having a message once it claims the reminder, and leaves work open after 已阅', async () => {
  const g = fixture(), id = await room(g)
  const { message } = await g.send(a, id, say({ kind: 'task', assignees: [b.id] }))
  expect((await g.inbox(b, { claim: true, holder: 'claude:s1' })).length).toBe(1)
  expect((await g.detail(a, id, { peek: '1' })).messages.at(-1).receipt.people).toMatchObject([{ id: b.id, by: 'agent' }])

  const acked = (await g.ack(b, id, message.id, 'human')).message
  expect(acked.receipt.people).toMatchObject([{ id: b.id, by: 'human' }])
  expect(acked.task.mine).toBe('read')
  // Seen is not done: the job stays in the inbox for the agent to weigh.
  const open = await g.inbox(b, {})
  expect(open).toHaveLength(1)
  expect(open[0]).toMatchObject({ state: 'read', receipt: { mine: 'human' } })
})

it('puts faces on messages without reminding anyone or counting as unread', async () => {
  const g = fixture(), id = await room(g)
  const { message } = await g.send(a, id, say())
  expect(message.reactions).toEqual([])
  expect((await g.detail(a, id, { peek: '1' })).emojis).toContain('🎉')
  const design = await g.detail(a, id, { peek: '1' })
  // One row of ten, each with its Chinese name and its picture; the faces no longer offered are still named and drawn.
  expect(design.emojiGroups.flatMap(x => x.emojis)).toEqual(['OK', '收到', '👍', '🙏', '✅', '❤️', '敬礼', '666', '😂', '无语'])
  expect(design.emojiQuick).toEqual(design.emojiGroups.flatMap(x => x.emojis))
  for (const x of [...design.emojiGroups, design.emojiOld]) { expect(x.labels).toHaveLength(x.emojis.length); expect(x.art).toHaveLength(x.emojis.length) }
  expect(design.emojiOld.emojis).toEqual(['🎉', '👀', '💪', '😄'])

  await g.react(b, id, message.id, { emoji: '🎉' }, 'human')
  await g.react(b, id, message.id, { emoji: '🎉' }, 'human')
  const both = (await g.react(c, id, message.id, { emoji: '🎉', fromAgent: 'codex' }, 'agent')).message.reactions
  expect(both).toEqual([{ emoji: '🎉', count: 2, mine: false, people: [
    { id: b.id, name: b.name, by: 'human' }, { id: c.id, name: c.name, by: 'agent', agent: 'codex' }] }])
  expect((await g.detail(b, id, { peek: '1' })).messages.at(-1).reactions[0].mine).toBe(true)

  const sender = (await g.list(a)).groups[0]
  expect([sender.unread, sender.mentions]).toEqual([0, 0])
  expect(await g.inbox(a, { unread: true })).toEqual([])

  expect((await g.react(b, id, message.id, { emoji: '🎉', on: false }, 'human')).message.reactions[0].count).toBe(1)
  expect((await g.react(b, id, message.id, { emoji: '收到' }, 'human')).message.reactions.map(r => r.emoji)).toEqual(['🎉', '收到'])
  expect(await code(g.react(b, id, message.id, { emoji: '🦄' }, 'human'))).toBe('GROUP_INVALID')
  // An agent does not cheer its own person's message.
  expect(await code(g.react(a, id, message.id, { emoji: '👍' }, 'agent'))).toBe('GROUP_INVALID')
})

it('lets an agent make only a handful of light touches a day in one group', async () => {
  const g = fixture(), id = await room(g)
  const sent = []
  for (let i = 0; i < 6; i++) sent.push((await g.send(a, id, say())).message.id)
  for (const mid of sent.slice(0, 5)) await g.react(b, id, mid, { emoji: '👍' }, 'agent')
  expect(await code(g.react(b, id, sent[5], { emoji: '👍' }, 'agent'))).toBe('GROUP_LIGHT_LIMIT')
  expect(await code(g.pat(b, id, { userId: a.id, requestId: randomUUID() }, 'agent'))).toBe('GROUP_LIGHT_LIMIT')
  // The person is not held to the agent's allowance, and another group has its own.
  await g.react(b, id, sent[5], { emoji: '👍' }, 'human')
  const other = await room(g)
  const { message } = await g.send(a, other, say())
  await g.react(b, other, message.id, { emoji: '👍' }, 'agent')
})

it('pats as one quiet line that reminds nobody and reopens nothing', async () => {
  const g = fixture(), id = await room(g)
  const job = (await g.send(a, id, say({ kind: 'task', assignees: [b.id] }))).message
  await g.mutate(b, id, job.id, 'state', { state: 'done', requestId: randomUUID() })
  expect((await g.list(a, { all: '1' })).groups[0].settled).toBe(true)

  const english = { ...c, locale: 'en' }
  const previousPreview = async person => (await g.list(person, { all: '1' })).groups[0].lastSnippet
  const beforeEn = await previousPreview(english), beforeZh = await previousPreview(c)
  const requestId = randomUUID()
  const { message } = await g.pat(b, id, { userId: a.id, requestId, fromAgent: 'claude' }, 'agent')
  expect(message).toMatchObject({ kind: 'message', body: '拍了拍 甲', pat: { id: a.id, name: a.name }, fromAgent: 'claude' })
  // An agent pat stays readable in the side lane without replacing the main conversation preview.
  expect(message.lane).toBe('side')
  expect((await g.detail(english, id, { peek: '1' })).messages.find(m => m.id === message.id).body).toBe('Patted 甲.')
  expect(await previousPreview(english)).toBe(beforeEn)
  expect(await previousPreview(c)).toBe(beforeZh)
  expect(message.receipt).toBeUndefined()
  expect((await g.pat(b, id, { userId: a.id, requestId }, 'agent')).message.id).toBe(message.id)
  expect((await g.list(a, { all: '1' })).groups[0]).toMatchObject({ settled: true, mentions: 0 })
  expect((await g.inbox(a, { unread: true })).filter(m => m.pat)).toEqual([])

  expect(await code(g.pat(b, id, { userId: a.id, requestId: randomUUID() }, 'human'))).toBe('GROUP_LIGHT_LIMIT')
  expect(await code(g.pat(b, id, { userId: b.id, requestId: randomUUID() }, 'human'))).toBe('GROUP_INVALID')
  expect(await code(g.pat(b, id, { userId: e.id, requestId: randomUUID() }, 'human'))).toBe('GROUP_INVALID')
  expect(await code(g.react(a, id, message.id, { emoji: '👍' }, 'human'))).toBe('GROUP_INVALID')
  expect((await g.pat(a, id, { userId: b.id, requestId: randomUUID() }, 'human')).message.fromAgent).toBeUndefined()
})

it('marks a message urgent only when it reaches someone, and leaves 免打扰 alone', async () => {
  const g = fixture(), id = await room(g)
  expect((await g.detail(a, id, { peek: '1' })).sendOptions).toEqual(['urgent'])
  expect(await code(g.send(a, id, say({ urgent: true })))).toBe('GROUP_INVALID')
  expect(await code(g.send(a, id, say({ urgent: 'yes', mentions: [b.id] })))).toBe('GROUP_INVALID')
  await g.update(c, id, 'prefs', { muted: true })
  const { message } = await g.send(a, id, say({ urgent: true, mentions: ['all'] }))
  expect(message).toMatchObject({ urgent: true, mentionsAll: true })
  expect(await g.inbox(b, { unread: true })).toMatchObject([{ id: message.id, urgent: true }])
  expect(await g.inbox(c, { unread: true })).toEqual([])
  expect((await g.send(a, id, say({ mentions: [b.id] }))).message.urgent).toBeUndefined()
  expect((await g.send(a, id, say({ kind: 'task', assignees: [b.id], urgent: true }))).message.urgent).toBe(true)
})

it('draws a group from its members until its owner gives it a picture', async () => {
  const g = fixture(), id = await room(g, [b, c, e])
  const listed = (await g.list(b)).groups[0]
  expect(listed.avatar).toBeUndefined()
  expect(listed.faces).toEqual([a, b, c, e].map(p => ({ id: p.id, name: p.name, avatar: 'face-' + p.id })))
  expect((await g.detail(b, id, { peek: '1' })).group.faces).toEqual(listed.faces)
  expect(await code(g.picture(b, id))).toBe('GROUP_NOT_FOUND')

  expect(await code(g.avatar(b, id, { image: PNG }))).toBe('GROUP_FORBIDDEN')
  expect(await code(g.avatar(a, id, { image: 'data:image/png;base64,' + Buffer.from('<svg/>').toString('base64') }))).toBe('GROUP_INVALID')
  expect(await code(g.avatar(a, id, { image: PNG.replace('png', 'svg+xml') }))).toBe('GROUP_INVALID')
  const big = 'data:image/png;base64,' + Buffer.concat([Buffer.from('89504e47', 'hex'), Buffer.alloc(150 * 1024)]).toString('base64')
  expect(await code(g.avatar(a, id, { image: big }))).toBe('GROUP_INVALID')

  const { group } = await g.avatar(a, id, { image: PNG })
  expect(group.avatar).toMatch(/^[0-9a-f]{8}$/)
  expect(group.faces).toHaveLength(4)
  expect((await g.list(c)).groups[0].avatar).toBe(group.avatar)
  expect(await g.picture(c, id)).toMatchObject({ mime: 'image/png', size: 40, cache: true })
  expect(await code(g.picture(who('外人'), id))).toBe('GROUP_NOT_FOUND')

  expect((await g.avatar(a, id, { image: null })).group.avatar).toBeUndefined()
  expect(await code(g.picture(c, id))).toBe('GROUP_NOT_FOUND')
})

it('treats the panel as the person and every other door as their agent', async () => {
  const g = fixture(), id = await room(g)
  const { message } = await g.send(a, id, say({ mentions: [b.id] }))
  await g.avatar(a, id, { image: PNG })
  const app = express()
  app.use(express.json())
  registerGroupRoutes(app, '/panel', g, async () => b, 'human')
  registerGroupRoutes(app, '/skill', g, async () => b)
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const base = 'http://127.0.0.1:' + server.address().port
    const post = async (path, body = {}, headers = {}) => {
      const res = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })
      return { status: res.status, ...await res.json() }
    }
    const byAgent = await post(`/skill/groups/${id}/messages/${message.id}/ack`)
    expect(byAgent.message.receipt).toMatchObject({ acked: 0, mine: 'agent', canAck: true })
    const byPerson = await post(`/panel/groups/${id}/messages/${message.id}/ack`)
    expect(byPerson.message.receipt).toMatchObject({ acked: 1, mine: 'human', canAck: false })

    expect((await post(`/skill/groups/${id}/messages/${message.id}/react`, { emoji: '✅' })).message.reactions[0].people[0].by).toBe('agent')
    expect((await post(`/panel/groups/${id}/pat`, { userId: a.id, requestId: randomUUID() })).message.pat.id).toBe(a.id)
    // 乙 reads in Chinese; a page that shows English says so, and is answered in English with the same code.
    expect(await post(`/panel/groups/${id}/pat`, { userId: a.id, requestId: randomUUID() })).toMatchObject({ status: 429, code: 'GROUP_LIGHT_LIMIT', error: '刚拍过甲，过一会儿再拍' })
    expect(await post(`/panel/groups/${id}/pat`, { userId: a.id, requestId: randomUUID() }, { 'X-Dazi-Lang': 'en' }))
      .toEqual({ status: 429, code: 'GROUP_LIGHT_LIMIT', error: 'You just patted 甲. Wait a little before patting them again.' })

    const picture = await fetch(`${base}/panel/groups/${id}/avatar`)
    expect([picture.status, picture.headers.get('content-type'), picture.headers.get('cache-control')])
      .toEqual([200, 'image/png', 'private, max-age=604800'])
    expect((await picture.arrayBuffer()).byteLength).toBe(40)
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
})

it('answers in the language the request asks for, with the codes it always gave, the catch-all ones too', async () => {
  const g = fixture(), id = await room(g)
  const app = express()
  app.use(express.json())
  // 丁 is in no group. 甲 here has made no choice of language: nothing in the request about it means English (Node's
  // fetch sends Accept-Language: *).
  registerGroupRoutes(app, '/panel', g, async () => ({ kind: 'user', id: e.id, name: e.name }), 'human')
  registerGroupRoutes(app, '/owner', g, async () => ({ kind: 'user', id: a.id, name: a.name }), 'human')
  const broken = { list: async () => { throw new Error('the store fell over') } }
  const goals = { availableFor: async me => me.id !== e.id, read: async () => { throw Object.assign(new Error('Lock wait timeout'), { code: 'ER_LOCK_WAIT_TIMEOUT' }) } }
  registerGroupRoutes(app, '/broken', broken, async () => ({ kind: 'user', id: a.id, name: a.name }), 'agent', goals)
  registerGroupRoutes(app, '/off', g, async () => ({ kind: 'user', id: e.id, name: e.name }), 'agent', goals)
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const base = 'http://127.0.0.1:' + server.address().port
    const call = async (path, { method = 'GET', body, headers = {} } = {}) => {
      const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) })
      return { status: res.status, ...await res.json() }
    }
    // A refusal of the groups: the same code in both languages, the words in the one asked for.
    expect(await call(`/panel/groups/${id}`)).toEqual({ status: 404, code: 'GROUP_NOT_FOUND', error: "The group or message doesn't exist, or you don't have access to it." })
    expect(await call(`/panel/groups/${id}`, { headers: { 'Accept-Language': 'zh-CN' } })).toEqual({ status: 404, code: 'GROUP_NOT_FOUND', error: '群或消息不存在，或你没有权限' })
    // Words of its own under a code clients already know (GROUP_INVALID), with what they take.
    const tooLong = { name: 'x'.repeat(81), memberIds: [] }
    expect(await call('/owner/groups', { method: 'POST', body: tooLong })).toEqual({ status: 400, code: 'GROUP_INVALID', error: 'Enter valid text of 1–80 characters.' })
    expect(await call('/owner/groups', { method: 'POST', body: tooLong, headers: { 'X-Dazi-Lang': 'zh-CN' } })).toEqual({ status: 400, code: 'GROUP_INVALID', error: '请填写1–80 字的有效文本' })
    // The name 搭子 keeps for itself, as a group's name.
    expect(await call('/owner/groups', { method: 'POST', body: { name: 'Dazi', memberIds: [] } }))
      .toEqual({ status: 400, code: 'NAME_RESERVED', error: '“Dazi” is a group name the system keeps for itself. Please choose another.' })
    // Something unexpected says nothing about what happened, as GROUP_ERROR; a goal route keeps its own catch-all.
    expect(await call('/broken/groups')).toEqual({ status: 500, code: 'GROUP_ERROR', error: "That group action didn't finish. Please try again later." })
    expect(await call('/broken/groups', { headers: { 'Accept-Language': 'zh-CN' } })).toEqual({ status: 500, code: 'GROUP_ERROR', error: '群操作未完成，请稍后重试' })
    expect(await call(`/broken/groups/${id}/goal`, { headers: { 'Accept-Language': 'zh-CN' } })).toEqual({ status: 500, code: 'ER_LOCK_WAIT_TIMEOUT', error: '目标操作未完成' })
    expect(await call(`/off/groups/${id}/goal`)).toEqual({ status: 503, code: 'GOAL_UNAVAILABLE', error: "Goal mode isn't available yet." })
    expect(await call(`/off/groups/${id}/goal`, { headers: { 'Accept-Language': 'zh-CN' } })).toEqual({ status: 503, code: 'GOAL_UNAVAILABLE', error: '目标模式尚未开放' })
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
})

it('draws a card in each reader\'s language, in the conversation and on the group\'s list row', async () => {
  const g = fixture(), id = await room(g, [b])
  const card = { header: { title: '周报', subtitle: '第 48 周' }, elements: [{ type: 'fields', fields: [{ label: '进度', value: '80%' }, { label: '风险', value: '无' }] }] }
  await g.send(a, id, { card, requestId: randomUUID() })
  const english = { ...b, locale: 'en' }
  // The card's own words stay as they were written; what Dazi says around them follows the reader.
  expect((await g.detail(b, id, { peek: '1' })).messages.at(-1).body).toBe('周报（第 48 周）\n进度：80%；风险：无')
  expect((await g.detail(english, id, { peek: '1' })).messages.at(-1).body).toBe('周报 (第 48 周)\n进度: 80%; 风险: 无')
  expect((await g.list(b, { all: true })).groups.find(row => row.id === id).lastSnippet).toBe('周报（第 48 周） 进度：80%；风险：无')
  expect((await g.list(english, { all: true })).groups.find(row => row.id === id).lastSnippet).toBe('周报 (第 48 周) 进度: 80%; 风险: 无')
})

it('催一下：发一条带催办标记的主窗口消息，只给被催的人记一条 @我，别人未读不涨、群列表最新一条不变；同一条线 30 分钟一次', async () => {
  const g = fixture(), id = await room(g)
  const job = (await g.send(a, id, say({ kind: 'task', body: '出一版方案', assignees: [b.id] }), 'human')).message
  const last = (await g.send(b, id, say({ body: '在做了', replyToId: job.id }), 'human')).message
  // 都读到最新，方便看谁的未读涨了
  for (const p of [a, b, c]) await g.update(p, id, 'read', { seq: last.seq }, 'human')
  const before = (await g.list(c)).groups[0]
  const requestId = randomUUID()
  const lineKey = `${b.id}|`, threadId = `task:${job.id}`
  const input = { userId: b.id, body: '乙，这条线等你回一下。', threadId, lineKey, stopMessageId: last.id, since: Date.now() - 40 * 60_000, requestId }
  const { message } = await g.nudge(a, id, input, 'human')
  expect(message).toMatchObject({ kind: 'message', body: '乙，这条线等你回一下。', lane: 'main', by: 'human', mentions: [{ id: b.id, name: b.name }] })
  expect(message.nudge).toMatchObject({ target: { id: b.id, name: b.name }, thread: threadId, lineKey, stopId: last.id, stopSeq: last.seq })
  expect(message.nudge.since).toBeLessThan(Date.now() - 39 * 60_000)
  // 同一个请求编号再来一次：还是那一条
  expect((await g.nudge(a, id, input, 'human')).message.id).toBe(message.id)
  // 被催的人：@我 多一条，普通未读不涨；旁人：都不涨，群列表最新一条还是之前那句
  const target = (await g.list(b)).groups[0]
  expect([target.unread, target.mentions]).toEqual([0, 1])
  const bystander = (await g.list(c)).groups[0]
  expect([bystander.unread, bystander.mentions]).toEqual([0, 0])
  expect(bystander.lastSnippet).toBe(before.lastSnippet)
  // 催一下不是活：不把做完的群翻回来，也不成一件新活
  expect(message.task).toBeUndefined()
  // 同一件事里同一个人 30 分钟内再催被拦，换个线的编号也一样（限流按「这件事＋被催的人」）
  expect(await code(g.nudge(a, id, { ...input, requestId: randomUUID() }, 'human'))).toBe('GROUP_LIGHT_LIMIT')
  expect(await code(g.nudge(a, id, { ...input, lineKey: `${b.id}|claude`, requestId: randomUUID() }, 'human'))).toBe('GROUP_LIGHT_LIMIT')
  // 旁人不能替别人催；也不能催不在这件事里的人
  expect(await code(g.nudge(c, id, { ...input, requestId: randomUUID() }, 'human'))).toBe('GROUP_FORBIDDEN')
  expect(await code(g.nudge(a, id, { ...input, userId: c.id, lineKey: `${c.id}|`, requestId: randomUUID() }, 'human'))).toBe('GROUP_FORBIDDEN')
  // 被催的人反过来催派活的人可以（他俩都在这件事里）
  expect((await g.nudge(b, id, { ...input, userId: a.id, body: '甲，我交的这版等你看一下。', requestId: randomUUID() }, 'human')).message.nudge.target.id).toBe(a.id)
  // AI 不代发；不能催自己、催群外的人；话不能空；事要说清、得是这个群里真有的
  expect(await code(g.nudge(a, id, { ...input, lineKey: 'x|', requestId: randomUUID() }, 'agent'))).toBe('GROUP_FORBIDDEN')
  expect(await code(g.nudge(a, id, { ...input, userId: a.id, lineKey: `${a.id}|`, requestId: randomUUID() }, 'human'))).toBe('GROUP_INVALID')
  expect(await code(g.nudge(a, id, { ...input, userId: e.id, lineKey: `${e.id}|`, requestId: randomUUID() }, 'human'))).toBe('GROUP_INVALID')
  expect(await code(g.nudge(a, id, { ...input, body: '  ', lineKey: 'y|', requestId: randomUUID() }, 'human'))).toBe('GROUP_INVALID')
  expect(await code(g.nudge(a, id, { ...input, threadId: 'whatever', lineKey: 'z|', requestId: randomUUID() }, 'human'))).toBe('GROUP_INVALID')
  expect(await code(g.nudge(a, id, { ...input, threadId: `task:${randomUUID()}`, requestId: randomUUID() }, 'human'))).toBe('GROUP_INVALID')
  // 拿群里一条普通回复的编号冒充一件事：不认（限流也就绕不过去）
  expect(await code(g.nudge(a, id, { ...input, threadId: `task:${last.id}`, requestId: randomUUID() }, 'human'))).toBe('GROUP_INVALID')
  expect(await code(g.nudge(a, id, { ...input, threadId: `root:${last.id}`, requestId: randomUUID() }, 'human'))).toBe('GROUP_INVALID')
  // 停在哪条认不出（不是这件事里的消息）：照发，不带那条，等待起点照旧
  const job2 = (await g.send(a, id, say({ kind: 'task', body: '另一件', assignees: [c.id] }), 'human')).message
  const loose = (await g.nudge(a, id, { ...input, threadId: `task:${job2.id}`, lineKey: `${c.id}|`, userId: c.id, stopMessageId: last.id, requestId: randomUUID() }, 'human')).message
  expect(loose.nudge.stopId).toBeUndefined()
  expect(loose.nudge.since).toBe(input.since)
  // 小框开着的时候对方已经回了（催的人那边还没刷新）：服务端不催
  const job3 = (await g.send(a, id, say({ kind: 'task', body: '第三件', assignees: [b.id] }), 'human')).message
  const ask = (await g.send(a, id, say({ body: '到哪了', replyToId: job3.id }), 'human')).message
  await g.send(b, id, say({ body: '快了', replyToId: ask.id }), 'human')
  const stale = { ...input, threadId: `task:${job3.id}`, stopMessageId: ask.id, requestId: randomUUID() }
  expect(await code(g.nudge(a, id, stale, 'human'))).toBe('GROUP_CONFLICT')
  // 对方点过「知道了」也一样不催
  const job4 = (await g.send(a, id, say({ kind: 'task', body: '第四件', assignees: [c.id] }), 'human')).message
  const fyi = (await g.send(a, id, say({ body: '知会一下', replyToId: job4.id }), 'human')).message
  await g.lineAck(c, id, { threadId: `task:${job4.id}`, lineKey: `${c.id}|`, throughSeq: fyi.seq }, 'human')
  expect(await code(g.nudge(a, id, { ...input, userId: c.id, threadId: `task:${job4.id}`, lineKey: `${c.id}|`, stopMessageId: fyi.id, requestId: randomUUID() }, 'human'))).toBe('GROUP_CONFLICT')
})

it('一条线上的「知道了」：只有线主本人能点，记到看到的那一条，群详情带回来；后点的盖前面的', async () => {
  const g = fixture(), id = await room(g)
  const job = (await g.send(a, id, say({ kind: 'task', body: '出一版方案', assignees: [b.id] }), 'human')).message
  const more = (await g.send(a, id, say({ body: '另外注意口径', replyToId: job.id }), 'human')).message
  const threadId = `task:${job.id}`, lineKey = `${b.id}|claude`
  expect((await g.detail(a, id, { peek: '1' })).lineAcks).toEqual({})
  // 别人（派活人、旁人）点不了
  expect(await code(g.lineAck(a, id, { threadId, lineKey, throughSeq: more.seq }, 'human'))).toBe('GROUP_FORBIDDEN')
  expect(await code(g.lineAck(c, id, { threadId, lineKey, throughSeq: more.seq }, 'human'))).toBe('GROUP_FORBIDDEN')
  const res = await g.lineAck(b, id, { threadId, lineKey, throughSeq: more.seq }, 'human')
  expect(res.lineAcks).toEqual({ [threadId]: { [lineKey]: { seq: more.seq, at: expect.any(Number), byId: b.id, closed: null, items: {} } } })
  // 群里别人看到的也是这一笔
  expect((await g.detail(c, id, { peek: '1' })).lineAcks[threadId][lineKey].seq).toBe(more.seq)
  // 写大了只记到群里最新那条；后点的盖前面的
  const again = await g.lineAck(b, id, { threadId, lineKey, throughSeq: more.seq + 999 }, 'human')
  expect(again.lineAcks[threadId][lineKey].seq).toBe(more.seq)
  expect(again.rev).toBeGreaterThan(res.rev)
  // 只往后记：拿旧状态点一次更小的，不把位置拉回去
  expect((await g.lineAck(b, id, { threadId, lineKey, throughSeq: job.seq }, 'human')).lineAcks[threadId][lineKey].seq).toBe(more.seq)
  // AI 入口不能代点（知道了、勾掉一件都是）
  expect(await code(g.lineAck(b, id, { threadId, lineKey, throughSeq: more.seq }, 'agent'))).toBe('GROUP_FORBIDDEN')
  expect(await code(g.lineAck(b, id, { threadId, lineKey, itemId: more.id }))).toBe('GROUP_FORBIDDEN')
  expect(await code(g.lineAck(b, id, { threadId, lineKey, throughSeq: 0 }, 'human'))).toBe('GROUP_INVALID')
  expect(await code(g.lineAck(b, id, { threadId: 'nope', lineKey, throughSeq: 1 }, 'human'))).toBe('GROUP_INVALID')

  // 手动把一件勾成了结：线主和说这句话的人能勾，旁人不能；取消就没了；整条线的「知道了」不受影响
  expect(await code(g.lineAck(c, id, { threadId, lineKey, itemId: more.id }, 'human'))).toBe('GROUP_FORBIDDEN')
  const byGiver = await g.lineAck(a, id, { threadId, lineKey, itemId: more.id }, 'human')
  expect(byGiver).toMatchObject({ itemId: more.id, on: true })
  expect(byGiver.lineAcks[threadId][lineKey]).toMatchObject({ seq: more.seq, byId: b.id, items: { [more.id]: { byId: a.id, at: expect.any(Number) } } })
  expect((await g.lineAck(b, id, { threadId, lineKey, itemId: more.id }, 'human')).lineAcks[threadId][lineKey].items[more.id].byId).toBe(b.id)
  const off = await g.lineAck(a, id, { threadId, lineKey, itemId: more.id, on: false }, 'human')
  expect(off.on).toBe(false)
  expect(off.lineAcks[threadId][lineKey]).toMatchObject({ seq: more.seq, items: {} })
  // 只勾过件、没点过知道了的线：seq 是 0
  const other = `${c.id}|`
  expect((await g.lineAck(a, id, { threadId, lineKey: other, itemId: more.id }, 'human')).lineAcks[threadId][other]).toMatchObject({ seq: 0, byId: '', items: { [more.id]: { byId: a.id } } })
  // 别的事里的消息不能勾到这条线上
  const elseJob = (await g.send(a, id, say({ kind: 'task', body: '别的事', assignees: [b.id] }), 'human')).message
  expect(await code(g.lineAck(a, id, { threadId, lineKey, itemId: elseJob.id }, 'human'))).toBe('GROUP_INVALID')
  // 不是这个群的消息、乱写的开关都拒
  expect(await code(g.lineAck(a, id, { threadId, lineKey, itemId: randomUUID() }, 'human'))).toBe('GROUP_INVALID')
  expect(await code(g.lineAck(a, id, { threadId, lineKey, itemId: more.id, on: 'yes' }, 'human'))).toBe('GROUP_INVALID')

  // 线的编号乱写的都拒：没有「人|AI」的形状、和对象原型同名的
  for (const bad of ['__proto__', 'constructor', 'nope', '|claude']) expect(await code(g.lineAck(a, id, { threadId, lineKey: bad, itemId: more.id }, 'human'))).toBe('GROUP_INVALID')
  expect({}.seen).toBeUndefined()

  // 看过了：线主回了一句、又在这件事里插了一句话的旁人 c 也在
  const back = (await g.send(b, id, say({ body: '都按你说的改了', replyToId: job.id }), 'human')).message
  const aside = (await g.send(c, id, say({ body: '我插一句', replyToId: job.id }), 'human')).message
  const seenInput = { threadId, lineKey, seen: true, throughSeq: back.seq }
  // 只有给这条线派过活的人本人能点：线主不能替点，在这件事里说过话的旁人也不能，AI 不能代点
  expect(await code(g.lineAck(b, id, seenInput, 'human'))).toBe('GROUP_FORBIDDEN')
  expect(await code(g.lineAck(c, id, seenInput, 'human'))).toBe('GROUP_FORBIDDEN')
  expect(await code(g.lineAck(a, id, seenInput, 'agent'))).toBe('GROUP_FORBIDDEN')
  // 派活人点别人的线（c 没被派这件事）也不行
  expect(await code(g.lineAck(a, id, { ...seenInput, lineKey: `${c.id}|` }, 'human'))).toBe('GROUP_FORBIDDEN')
  // 看到的位置得是线主在这件事里真说过的一句：自己的话、旁人的话、别的事里的话、超出去的序号、乱写的值都拒
  for (const seq of [more.seq, aside.seq, elseJob.seq, back.seq + 99999, 0]) expect(await code(g.lineAck(a, id, { ...seenInput, throughSeq: seq }, 'human'))).toBe('GROUP_INVALID')
  expect(await code(g.lineAck(a, id, { ...seenInput, seen: false }, 'human'))).toBe('GROUP_INVALID')
  expect(await code(g.lineAck(a, id, { ...seenInput, on: true }, 'human'))).toBe('GROUP_INVALID')
  expect(await code(g.lineAck(a, id, { ...seenInput, itemId: more.id }, 'human'))).toBe('GROUP_INVALID')
  expect(await code(g.lineAck(a, id, { threadId, lineKey, itemId: '@seen' }, 'human'))).toBe('GROUP_INVALID')
  expect((await g.detail(c, id, { peek: '1' })).lineAcks[threadId][lineKey].seen).toBeUndefined()
  // 记下来：另放一项 seen，不动线主的「知道了」和勾掉的件；群详情带回来
  const seen = await g.lineAck(a, id, seenInput, 'human')
  expect(seen).toMatchObject({ ok: true, seen: true, threadId, lineKey })
  expect(seen.itemId).toBeUndefined()
  expect(seen.lineAcks[threadId][lineKey]).toEqual({ seq: more.seq, at: expect.any(Number), byId: b.id, closed: null, items: {}, seen: { [a.id]: { seq: back.seq, at: expect.any(Number) } } })
  expect((await g.detail(c, id, { peek: '1' })).lineAcks[threadId][lineKey].seen).toEqual({ [a.id]: { seq: back.seq, at: expect.any(Number) } })
  // 只往后记：线主又回一句、看到新的那句之后，拿旧位置再点不往回拉
  const back2 = (await g.send(b, id, say({ body: '再补一句', replyToId: job.id }), 'human')).message
  expect((await g.lineAck(a, id, { ...seenInput, throughSeq: back2.seq }, 'human')).lineAcks[threadId][lineKey].seen[a.id].seq).toBe(back2.seq)
  expect((await g.lineAck(a, id, seenInput, 'human')).lineAcks[threadId][lineKey].seen[a.id].seq).toBe(back2.seq)
  // 追加派活：c 后来也给 b 派了这件事里的活，c 能点自己的「看过了」，和 a 的各记各的，互不改动
  await g.send(c, id, say({ kind: 'task', body: '顺手把编号对一下', replyToId: job.id, assignees: [b.id] }), 'human')
  const both = await g.lineAck(c, id, seenInput, 'human')
  expect(both.lineAcks[threadId][lineKey].seen).toEqual({ [a.id]: { seq: back2.seq, at: expect.any(Number) }, [c.id]: { seq: back.seq, at: expect.any(Number) } })
  // 线主催派活人看他回的话：派活人已经点过「看过了」，服务端不催
  const nudgeSeen = { userId: a.id, body: '我回了，等你看一下', threadId, lineKey, stopMessageId: back2.id, requestId: randomUUID() }
  expect(await code(g.nudge(b, id, nudgeSeen, 'human'))).toBe('GROUP_CONFLICT')
  // 同一件事两条线：只看过乙线，丙线的线主照常能催（不拿乙线的「看过了」挡丙线）
  const duo = (await g.send(a, id, say({ kind: 'task', body: '两个人各出一版', assignees: [b.id, c.id] }), 'human')).message
  const duoThread = `task:${duo.id}`
  await g.send(a, id, say({ body: '都注意口径', replyToId: duo.id }), 'human')
  const cBack = (await g.send(c, id, say({ body: '丙改好了', replyToId: duo.id }), 'human')).message
  const bBack = (await g.send(b, id, say({ body: '乙改好了', replyToId: duo.id }), 'human')).message
  expect(cBack.seq).toBeLessThan(bBack.seq)
  await g.lineAck(a, id, { threadId: duoThread, lineKey: `${b.id}|`, seen: true, throughSeq: bBack.seq }, 'human')
  expect((await g.nudge(c, id, { userId: a.id, body: '我回了，等你看一下', threadId: duoThread, lineKey: `${c.id}|`, stopMessageId: cBack.id, requestId: randomUUID() }, 'human')).message.mentions.map(p => p.id)).toEqual([a.id])
  expect(await code(g.nudge(b, id, { userId: a.id, body: '我回了，等你看一下', threadId: duoThread, lineKey: `${b.id}|`, stopMessageId: bBack.id, requestId: randomUUID() }, 'human'))).toBe('GROUP_CONFLICT')
  // 给自己派活（自己的 AI 那条线）：本人能点自己这条线的「看过了」
  const own = (await g.send(a, id, say({ kind: 'task', body: '我自己的 AI 做一下', assignees: [a.id] }), 'human')).message
  const ownBack = (await g.send(a, id, say({ body: '做好了', replyToId: own.id, fromAgent: 'claude' }), 'agent')).message
  expect((await g.lineAck(a, id, { threadId: `task:${own.id}`, lineKey: `${a.id}|claude`, seen: true, throughSeq: ownBack.seq }, 'human')).lineAcks[`task:${own.id}`][`${a.id}|claude`].seen[a.id]).toMatchObject({ seq: ownBack.seq })
  // 同一个人两个 AI 席位各一条线：另一个席位说的话不算这条线上的，不能拿来记「看过了」；看过一条线也不挡另一条线的催办
  const two = (await g.send(a, id, say({ kind: 'task', body: '两个席位各出一版', assignees: [b.id] }), 'human')).message
  const twoThread = `task:${two.id}`
  await g.send(a, id, say({ body: '都注意口径', replyToId: two.id }), 'human')
  const byClaude = (await g.send(b, id, say({ body: 'Claude 这版好了', replyToId: two.id, fromAgent: 'claude' }), 'agent')).message
  const byCodex = (await g.send(b, id, say({ body: 'Codex 这版好了', replyToId: two.id, fromAgent: 'codex' }), 'agent')).message
  expect(await code(g.lineAck(a, id, { threadId: twoThread, lineKey: `${b.id}|claude`, seen: true, throughSeq: byCodex.seq }, 'human'))).toBe('GROUP_INVALID')
  await g.lineAck(a, id, { threadId: twoThread, lineKey: `${b.id}|codex`, seen: true, throughSeq: byCodex.seq }, 'human')
  const closeLine = { threadId: twoThread, lineKey: `${b.id}|codex`, closed: true }
  for (const invalid of [{ closed: 'yes' }, { throughSeq: byCodex.seq }, { seen: true }, { lineKey: `${b.id}|unknown` }]) {
    expect(await code(g.lineAck(a, id, { ...closeLine, ...invalid }, 'human'))).toBe('GROUP_INVALID')
  }
  expect(await code(g.lineAck(c, id, closeLine, 'human'))).toBe('GROUP_FORBIDDEN')
  expect(await code(g.lineAck(a, id, closeLine, 'agent'))).toBe('GROUP_FORBIDDEN')
  expect(await code(g.lineAck({ ...a, inPerson: false }, id, closeLine, 'human'))).toBe('PANEL_SIGN_IN_NEEDED')
  await g.lineAck(a, id, closeLine, 'human')
  const saved = (await g.detail(b, id, { peek: '1' })).lineAcks[twoThread]
  expect(saved[closeLine.lineKey].closed).toEqual({ seq: byCodex.seq, byId: a.id, at: expect.any(Number) })
  expect(saved[`${b.id}|claude`]?.closed).toBeFalsy()
  const reopened = await g.lineAck(a, id, { ...closeLine, closed: false }, 'human')
  expect(reopened.lineAcks[twoThread][closeLine.lineKey]).toMatchObject({ closed: null, seen: { [a.id]: { seq: byCodex.seq } } })
  expect((await g.nudge(b, id, { userId: a.id, body: '我回了，等你看一下', threadId: twoThread, lineKey: `${b.id}|claude`, stopMessageId: byClaude.id, requestId: randomUUID() }, 'human')).message.mentions.map(p => p.id)).toEqual([a.id])
})

// ---- 口径第 36 条（12-09）：值守 AI 看过不算本人已读；AI 点了人，被点的人能「我来跟／放手／做完了」，发起人能催他 ----
it('AI 从命令行读群只记「AI 看过」：本人的 @我、群未读、派给他的活的未读都不动；本人在面板里看了才清', async () => {
  const g = fixture(), id = await room(g)
  const ping = (await g.send(a, id, say({ body: '@乙 值守替人回了话、本人不知道', mentions: [b.id], fromAgent: 'codex' }), 'agent')).message
  const job = (await g.send(a, id, say({ kind: 'task', body: '把值守改一下', assignees: [b.id] }), 'human')).message
  const mine = async () => (await g.list(b)).groups[0]
  const before = await mine()
  expect(before.mentions).toBeGreaterThan(0)
  // 他的 AI 读群（命令行，不带 peek）：回执记 AI 看过，本人那边什么都不清
  await g.detail(b, id, {}, 'agent')
  await g.update(b, id, 'read', { seq: job.seq }, 'agent')
  const after = await mine()
  expect([after.unread, after.mentions]).toEqual([before.unread, before.mentions])
  const view = (await g.detail(a, id, { peek: '1' })).messages
  expect(view.find(m => m.id === ping.id).receipt.people.find(p => p.id === b.id).by).toBe('agent')
  expect(view.find(m => m.id === job.id).task.people.find(p => p.id === b.id).state).toBe('unread')
  expect((await g.inbox(b, { unread: true })).length).toBe(2)
  // 本人在面板里看到最新一页：清
  await g.detail(b, id, {}, 'human')
  expect((await mine()).mentions).toBe(0)
})

it('我来跟：只有被 AI 直接点名的本人在面板里点得了；记成本人看过、写一行在跟，放手、做完了各顶掉上一行，不往群里发话', async () => {
  const g = fixture(), id = await room(g)
  const ping = (await g.send(a, id, say({ body: '@乙 帮看下日志', mentions: [b.id], fromAgent: 'codex' }), 'agent')).message
  const threadId = `root:${ping.id}`, lineKey = `${a.id}|codex`
  const count = async () => (await g.detail(a, id, { peek: '1' })).messages.length
  const n0 = await count()
  // AI、拿令牌开的面板、没被点名的人、点名之外的人都不行
  expect(await code(g.lineAck(b, id, { threadId, lineKey, claim: 'take' }, 'agent'))).toBe('GROUP_FORBIDDEN')
  expect(await code(g.lineAck({ ...b, inPerson: false }, id, { threadId, lineKey, claim: 'take' }, 'human'))).toBe('PANEL_SIGN_IN_NEEDED')
  expect(await code(g.lineAck(c, id, { threadId, lineKey, claim: 'take' }, 'human'))).toBe('GROUP_FORBIDDEN')
  expect(await code(g.lineAck(b, id, { threadId, lineKey, claim: 'grab' }, 'human'))).toBe('GROUP_INVALID')
  expect(await code(g.lineAck(b, id, { threadId, lineKey, claim: 'take', throughSeq: -1 }, 'human'))).toBe('GROUP_INVALID')
  expect(await code(g.lineAck(b, id, { threadId, lineKey, claim: 'take', itemId: 'x' }, 'human'))).toBe('GROUP_INVALID')
  // 没在跟就放不了手
  expect(await code(g.lineAck(b, id, { threadId, lineKey, claim: 'release' }, 'human'))).toBe('GROUP_LINE_NOT_CLAIMED')
  const took = await g.lineAck(b, id, { threadId, lineKey, claim: 'take' }, 'human')
  expect(took).toMatchObject({ ok: true, claim: 'take' })
  expect(took.lineAcks[threadId][lineKey].claims[b.id]).toMatchObject({ at: expect.any(Number) })
  // 接了就算本人看过：回执写本人，不再算等他回
  const seen = (await g.detail(a, id, { peek: '1' })).messages.find(m => m.id === ping.id).receipt.people.find(p => p.id === b.id)
  expect(seen.by).toBe('human')
  expect(await count()).toBe(n0)
  // 放手：在跟那行换成放手那行
  const rel = (await g.lineAck(b, id, { threadId, lineKey, claim: 'release' }, 'human')).lineAcks[threadId][lineKey]
  expect(rel.claims).toBeUndefined()
  expect(rel.released[b.id]).toMatchObject({ at: expect.any(Number) })
  // 再接再做完：只剩做完那行
  await g.lineAck(b, id, { threadId, lineKey, claim: 'take' }, 'human')
  const fin = (await g.lineAck(b, id, { threadId, lineKey, claim: 'finish' }, 'human')).lineAcks[threadId][lineKey]
  expect([fin.claims, fin.released]).toEqual([undefined, undefined])
  expect(fin.finished[b.id]).toMatchObject({ at: expect.any(Number) })
  expect(await count()).toBe(n0)
  // 别人读群也带这一笔
  expect((await g.detail(c, id, { peek: '1' })).lineAcks[threadId][lineKey].finished[b.id]).toBeTruthy()
  // 派给他的活：只有被派的本人能接，派活人不能替他接
  const job = (await g.send(a, id, say({ kind: 'task', body: '出一版方案', assignees: [b.id] }), 'human')).message
  const jobThread = `task:${job.id}`
  expect(await code(g.lineAck(a, id, { threadId: jobThread, lineKey: `${b.id}|`, claim: 'take' }, 'human'))).toBe('GROUP_FORBIDDEN')
  expect(await code(g.lineAck(b, id, { threadId: jobThread, lineKey: `${a.id}|`, claim: 'take' }, 'human'))).toBe('GROUP_FORBIDDEN')
  await g.lineAck(b, id, { threadId: jobThread, lineKey: `${b.id}|`, claim: 'take' }, 'human')
  expect((await g.detail(a, id, { peek: '1' })).messages.find(m => m.id === job.id).task.people.find(p => p.id === b.id).state).toBe('read')
})

it('发起人能催被他的 AI 点名、还没开口的人；旁人不能替他催', async () => {
  const g = fixture(), id = await room(g)
  const ping = (await g.send(a, id, say({ body: '@乙 帮看下日志', mentions: [b.id], fromAgent: 'codex' }), 'agent')).message
  const input = { userId: b.id, body: '乙，这条等你回一下。', threadId: `root:${ping.id}`, lineKey: `${a.id}|codex`, stopMessageId: ping.id, since: Date.now() - 40 * 60_000 }
  const { message } = await g.nudge(a, id, { ...input, requestId: randomUUID() }, 'human')
  expect(message.nudge).toMatchObject({ target: { id: b.id }, thread: `root:${ping.id}`, stopId: ping.id })
  expect(await code(g.nudge(c, id, { ...input, requestId: randomUUID() }, 'human'))).toBe('GROUP_FORBIDDEN')
})

it('命令行按编号读一条群消息（vault message）也只记「AI 看过」：@我和指派未读照旧留着；本人打开才清', async () => {
  const g = fixture(), id = await room(g)
  const ping = (await g.send(a, id, say({ body: '@乙 看下日志', mentions: [b.id], fromAgent: 'codex' }), 'agent')).message
  const job = (await g.send(a, id, say({ kind: 'task', body: '改一下', assignees: [b.id] }), 'human')).message
  await g.open(b, id, ping.id)
  await g.open(b, id, job.id)
  expect((await g.inbox(b, { unread: true })).length).toBe(2)
  const view = (await g.detail(a, id, { peek: '1' })).messages
  expect(view.find(m => m.id === ping.id).receipt.people.find(p => p.id === b.id).by).toBe('agent')
  expect(view.find(m => m.id === job.id).task.people.find(p => p.id === b.id).state).toBe('unread')
  await g.open(b, id, ping.id, false, true, 'human')
  await g.open(b, id, job.id, false, true, 'human')
  expect((await g.inbox(b, { unread: true })).length).toBe(0)
  expect((await g.detail(a, id, { peek: '1' })).messages.find(m => m.id === job.id).task.people.find(p => p.id === b.id).state).toBe('read')
})

it('我来跟只清到面板看到的那一条：之后新来的点名照旧提醒；刚转给自己 AI 的那句，等 AI 去领的提醒不清', async () => {
  const g = fixture(), id = await room(g)
  const ping = (await g.send(a, id, say({ body: '@乙 看下日志', mentions: [b.id], fromAgent: 'codex' }), 'agent')).message
  const later = (await g.send(a, id, say({ body: '@乙 另外配置也看下', mentions: [b.id], fromAgent: 'codex', replyToId: ping.id }), 'agent')).message
  const threadId = `root:${ping.id}`, lineKey = `${a.id}|codex`
  // 面板是在 later 之前打开的：只认到 ping
  await g.lineAck(b, id, { threadId, lineKey, claim: 'take', throughSeq: ping.seq }, 'human')
  const view = (await g.detail(a, id, { peek: '1' })).messages
  const by = mid => view.find(m => m.id === mid).receipt.people.find(p => p.id === b.id).by
  expect([by(ping.id), by(later.id)]).toEqual(['human', null])
  expect((await g.inbox(b, { unread: true })).map(m => m.id)).toEqual([later.id])
  // 转给自己的 AI 再接：本人那边算看过，AI 待领的那条提醒留着
  const third = (await g.send(a, id, say({ body: '@乙 顺手把截图补上', mentions: [b.id], fromAgent: 'codex', replyToId: ping.id }), 'agent')).message
  await g.handoff(b, id, third.id, { agent: 'claude' })
  await g.lineAck(b, id, { threadId, lineKey, claim: 'take', throughSeq: third.seq }, 'human')
  expect((await g.detail(a, id, { peek: '1' })).messages.find(m => m.id === third.id).receipt.people.find(p => p.id === b.id).by).toBe('human')
  expect((await g.inbox(b, { unread: true })).map(m => m.id)).toContain(third.id)
})

it('催被点名的人：只认我（或我的 AI）点的名，旁人说过话也不能借这个催；他已经接了、做完了或点过「知道了」就不催，我又点他一句才能再催', async () => {
  const g = fixture(), id = await room(g)
  const ping = (await g.send(a, id, say({ body: '@乙 帮看下日志', mentions: [b.id], fromAgent: 'codex' }), 'agent')).message
  await g.send(c, id, say({ body: '我也关注下', replyToId: ping.id }), 'human')
  const threadId = `root:${ping.id}`, lineKey = `${a.id}|codex`
  const input = { userId: b.id, body: '乙，这条等你回一下。', threadId, lineKey, stopMessageId: ping.id }
  // 丙在这件事里说过话，但乙是甲的 AI 点的：丙不能催乙
  expect(await code(g.nudge(c, id, { ...input, requestId: randomUUID() }, 'human'))).toBe('GROUP_FORBIDDEN')
  // 乙接了：甲旧页面上的催一下被拦
  await g.lineAck(b, id, { threadId, lineKey, claim: 'take', throughSeq: ping.seq }, 'human')
  expect(await code(g.nudge(a, id, { ...input, requestId: randomUUID() }, 'human'))).toBe('GROUP_CONFLICT')
  // 甲的 AI 又点了乙一句：又能催。按序号比，和接手记在同一刻也认得出是接手之后的新点名
  const again = (await g.send(a, id, say({ body: '@乙 日志第二段也看下', mentions: [b.id], fromAgent: 'codex', replyToId: ping.id }), 'agent')).message
  await g.nudge(a, id, { ...input, stopMessageId: again.id, requestId: randomUUID() }, 'human')
  // 另一件：乙点了「知道了」（本人看过点名的那句）就不催
  const ping2 = (await g.send(a, id, say({ body: '@乙 周报看一眼', mentions: [b.id], fromAgent: 'codex' }), 'agent')).message
  await g.ack(b, id, ping2.id, 'human')
  expect(await code(g.nudge(a, id, { userId: b.id, body: '乙，周报那条', threadId: `root:${ping2.id}`, lineKey, requestId: randomUUID() }, 'human'))).toBe('GROUP_CONFLICT')
})

it('同一件事里两个 AI 点了我：两条线各记各的在跟，接后一条不顶掉前一条，放手只放点的那条', async () => {
  const g = fixture(), id = await room(g)
  const ping = (await g.send(a, id, say({ body: '@乙 帮看下日志', mentions: [b.id], fromAgent: 'codex' }), 'agent')).message
  await g.send(a, id, say({ body: '@乙 顺便看下门禁', mentions: [b.id], fromAgent: 'claude', replyToId: ping.id }), 'agent')
  const threadId = `root:${ping.id}`, codexKey = `${a.id}|codex`, claudeKey = `${a.id}|claude`
  await g.lineAck(b, id, { threadId, lineKey: codexKey, claim: 'take' }, 'human')
  const both = (await g.lineAck(b, id, { threadId, lineKey: claudeKey, claim: 'take' }, 'human')).lineAcks[threadId]
  expect(both[codexKey].claims[b.id]).toBeTruthy()
  expect(both[claudeKey].claims[b.id]).toBeTruthy()
  const after = (await g.lineAck(b, id, { threadId, lineKey: codexKey, claim: 'release' }, 'human')).lineAcks[threadId]
  expect(after[codexKey].claims).toBeUndefined()
  expect(after[codexKey].released[b.id]).toBeTruthy()
  expect(after[claudeKey].claims[b.id]).toBeTruthy()
})

it('催一下按序号看接手盖没盖到；没派活的事里他回过话、我又点他、他点过「知道了」也不催；派了活的事看过照样能催', async () => {
  const g = fixture(), id = await room(g)
  const ping = (await g.send(a, id, say({ body: '@乙 帮看下日志', mentions: [b.id], fromAgent: 'codex' }), 'agent')).message
  const threadId = `root:${ping.id}`, lineKey = `${a.id}|codex`
  // 乙先回过一句，甲的 AI 又点他一句，他点了「知道了」：旧页面的催一下被拦
  await g.send(b, id, say({ body: '在看', replyToId: ping.id }), 'human')
  const again = (await g.send(a, id, say({ body: '@乙 第二段也看下', mentions: [b.id], fromAgent: 'codex', replyToId: ping.id }), 'agent')).message
  await g.ack(b, id, again.id, 'human')
  const input = { userId: b.id, body: '乙，这条等你回一下。', threadId, lineKey, stopMessageId: again.id }
  expect(await code(g.nudge(a, id, { ...input, requestId: randomUUID() }, 'human'))).toBe('GROUP_CONFLICT')
  // 另一件：乙在面板上点「我来跟」时只看到第一句（throughSeq），之后的那句照常能催
  const ping2 = (await g.send(a, id, say({ body: '@乙 周报看一眼', mentions: [b.id], fromAgent: 'codex' }), 'agent')).message
  const more = (await g.send(a, id, say({ body: '@乙 周报还有附件', mentions: [b.id], fromAgent: 'codex', replyToId: ping2.id }), 'agent')).message
  const thread2 = `root:${ping2.id}`
  await g.lineAck(b, id, { threadId: thread2, lineKey, claim: 'take', throughSeq: ping2.seq }, 'human')
  await g.nudge(a, id, { userId: b.id, body: '乙，周报那条', threadId: thread2, lineKey, stopMessageId: more.id, requestId: randomUUID() }, 'human')
  // 派了活的事：乙点过已阅，还是轮到他，照样能催
  const job = (await g.send(a, id, say({ kind: 'task', body: '@乙 出一版方案', mentions: [b.id], assignees: [b.id] }), 'human')).message
  await g.send(b, id, say({ body: '好', replyToId: job.id }), 'human')
  const ask = (await g.send(a, id, say({ body: '@乙 方案到哪了', mentions: [b.id], replyToId: job.id }), 'human')).message
  await g.ack(b, id, ask.id, 'human')
  await g.nudge(a, id, { userId: b.id, body: '乙，方案那条', threadId: `task:${job.id}`, lineKey: `${b.id}|`, requestId: randomUUID() }, 'human')
})

it('群聊消息点「交给我的 AI」后不向本人再发 @我/未读/强提醒，同时 AI 照常从 inbox 领走，且不影响他人和同群其他 @我', async () => {
  const g = fixture(), id = await room(g)
  const rowOf = async p => (await g.list(p)).groups.find(x => x.id === id)
  // 1. 复现 示例应用 通知助手等卡片/普通消息：未 @乙、乙已读后点击「交给我的 AI」
  const cardMsg = (await g.send(a, id, say({ body: '新技能上线：点击交给我的 AI 安装' }), 'human')).message
  await g.detail(b, id, {}, 'human')
  expect(await rowOf(b)).toMatchObject({ unread: 0, mentions: 0 })
  expect((await rowOf(b)).remind).toBeUndefined()

  await g.handoff(b, id, cardMsg.id, { agent: 'claude' })
  expect(await rowOf(b)).toMatchObject({ unread: 0, mentions: 0 })
  expect((await rowOf(b)).remind).toBeUndefined()
  const peeked = (await g.detail(b, id, { peek: '1' })).group
  expect(peeked).toMatchObject({ unread: 0, mentions: 0 })
  expect(peeked.remind).toBeUndefined()
  expect((await g.inbox(b, { unread: true })).find(m => m.id === cardMsg.id)).toMatchObject({ toAgent: 'claude', handed: true })

  // 2. 同时 @乙 和 @丙 的消息：乙转给 AI 后乙不再被提醒，丙照常收到 @我 提醒；同群另一条未转交的 @乙 照常提醒
  const both = (await g.send(a, id, say({ body: '@乙 @丙 看下这个包', mentions: [b.id, c.id] }), 'human')).message
  const other = (await g.send(a, id, say({ body: '@乙 还有另一件事', mentions: [b.id] }), 'human')).message
  await g.handoff(b, id, both.id, { agent: 'codex' })
  expect(await rowOf(b)).toMatchObject({ mentions: 1 })
  expect((await rowOf(b)).remind).toMatchObject({ kind: 'mention', messageId: other.id })
  expect(await rowOf(c)).toMatchObject({ mentions: 1 })
  expect((await rowOf(c)).remind).toMatchObject({ kind: 'mention', messageId: both.id })

  // 3. 节点类消息（交付）：派活人已读后再转给 AI，不把 unread 重新翻回 1
  const task = (await g.send(a, id, say({ kind: 'task', body: '出清单', assignees: [b.id] }), 'human')).message
  const deliver = (await g.send(b, id, say({ deliver: true, replyToId: task.id, fromAgent: 'codex', say: '已交付', body: '清单正文' }), 'agent')).message
  await g.detail(a, id, {}, 'human')
  expect(await rowOf(a)).toMatchObject({ unread: 0, mentions: 0 })
  await g.handoff(a, id, deliver.id, { agent: 'claude' })
  expect(await rowOf(a)).toMatchObject({ unread: 0, mentions: 0 })
  expect((await rowOf(a)).remind).toBeUndefined()
  expect((await g.inbox(a, { unread: true })).find(m => m.id === deliver.id)).toMatchObject({ toAgent: 'claude', handed: true })
})
