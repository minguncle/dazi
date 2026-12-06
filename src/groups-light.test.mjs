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
  expect((await g.inbox(b, { unread: true })).length).toBe(0)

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
