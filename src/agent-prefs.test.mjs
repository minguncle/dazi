// @vitest-environment node
import { expect, it } from 'vitest'
import { createAgentPrefs, createMemoryAgentPrefsStore } from '../server/agent-prefs.mjs'
import { createMessages, createMemoryMessageStore } from '../server/messages.mjs'
import { createGroups, createMemoryGroupStore } from '../server/groups.mjs'
import { createMemoryMessageOrigins, createReplyRoutes } from '../server/message-origins.mjs'
import { SYSTEM } from '../server/system-identity.mjs'

const user = id => ({ kind: 'user', id, name: id })
const [me, peer, other] = ['u-owner', 'u-peer', 'u-other'].map(user)
const identity = { listUsers: async () => [me, peer, other], getUser: async id => [me, peer, other].find(p => p.id === id) }

it('keeps fields independent, supports six daily choices and rejects Doubao on duty', async () => {
  const prefs = createAgentPrefs({ store: createMemoryAgentPrefsStore() })
  expect(await prefs.get(me)).toMatchObject({ primaryAgent: null, dutyAgent: null, effectiveDutyAgent: null, dutyActive: false })
  expect((await prefs.get(me)).supportedPrimary).toHaveLength(6)
  expect(await prefs.put(me, { primaryAgent: 'claude' })).toMatchObject({ effectiveDutyAgent: 'claude' })
  await Promise.all([prefs.put(me, { primaryAgent: 'doubao' }), prefs.put(me, { dutyAgent: 'codex' })])
  expect(await prefs.get(me)).toMatchObject({ primaryAgent: 'doubao', dutyAgent: 'codex', effectiveDutyAgent: 'codex' })
  await expect(prefs.put(me, { dutyAgent: 'doubao' })).rejects.toMatchObject({ statusCode: 400, code: 'PREFS_INVALID' })
  expect(await prefs.put(me, { dutyAgent: '' })).toMatchObject({ primaryAgent: 'doubao', dutyAgent: null, effectiveDutyAgent: null })
  expect(await prefs.put(me, { primaryAgent: null })).toMatchObject({ primaryAgent: null })
  expect(await prefs.get(other)).toMatchObject({ primaryAgent: null, dutyAgent: null })
  await expect(prefs.get({ kind: 'project', id: me.id })).rejects.toMatchObject({ statusCode: 403 })
})

it('filters before claiming DMs, waiting and holds; duty respects exclusions and named messages', async () => {
  let active = null
  const prefs = createAgentPrefs({ store: createMemoryAgentPrefsStore(), duty: { deliveryStatus: async () => active } })
  const store = createMemoryMessageStore()
  const messages = createMessages({ store, identity, delivery: prefs.read })
  const send = (body, extra = {}) => messages.send({ principal: peer }, { to: me.id, body, ...extra })
  const ids = rows => rows.map(r => r.id)
  const inbox = agent => messages.inbox(me, { announce: true, agent })
  const old = await send('legacy')
  expect(ids(await inbox('workbuddy'))).toEqual([old.id])
  await prefs.put(me, { primaryAgent: 'claude' })
  const normal = await send('daily')
  const named = await send('named', { agent: 'codex' })
  expect(ids(await inbox('codex'))).toEqual([named.id])
  expect((await store.get(normal.id)).announcedAt).toBeFalsy()
  expect((await messages.waiting(me, { agent: 'codex' })).messages.map(r => r.id)).toEqual([named.id])
  expect(await messages.hold(me, [normal], { agent: 'codex', session: 'wrong' })).toEqual([])
  expect((await store.get(normal.id)).heldAt).toBeFalsy()

  active = { agent: 'workbuddy', excludePeople: [other.id], excludeGroups: [] }
  const excluded = await messages.send({ principal: other }, { to: me.id, body: 'excluded' })
  const system = await store.add({ id: 'system', fromId: SYSTEM.id, fromName: SYSTEM.name, toId: me.id, toName: me.name, body: '等你定' })
  expect(ids(await inbox('claude')).sort()).toEqual([excluded.id, system.id].sort())
  expect((await messages.waiting(me, { agent: 'claude' })).messages.map(r => r.id)).not.toContain(old.id)
  expect((await store.get(normal.id)).announcedAt).toBeFalsy()
  expect(await messages.hold(me, [normal], { agent: 'claude', session: 'while-duty' })).toEqual([])
  active = null
  const concurrent = await Promise.all([inbox('claude'), inbox('claude')])
  expect(ids(concurrent.flat())).toEqual([normal.id])
  const task = await messages.send({ principal: me }, { to: peer.id, body: '等待回报', kind: 'task' })
  await store.outcome(peer.id, task.id, 'done', '办完了')
  expect(await messages.updates(me, { agent: 'codex' })).toEqual([])
  expect(await messages.updates(me, { agent: 'claude' })).toEqual([expect.objectContaining({ id: task.id })])

})

it('keeps skipped group mentions in the panel and claims them once duty yields', async () => {
  const groups = createGroups({ store: createMemoryGroupStore(), identity })
  const { group } = await groups.create(peer, { name: '本组', memberIds: [me.id] })
  const messages = createMessages({ store: createMemoryMessageStore(), identity, groups })
  const { message } = await groups.send(peer, group.id, { body: '点名', mentions: [me.id], requestId: 'mention' }, 'human')
  const prefs = { primaryAgent: 'codex', dutyActive: true, excludeGroups: [], excludePeople: [] }
  expect(await messages.inbox(me, { announce: true, agent: 'codex', prefs })).toEqual([])
  expect(await messages.inbox(me)).toEqual([expect.objectContaining({ id: message.id })])
  prefs.excludeGroups = [group.id]
  expect(await messages.inbox(me, { announce: true, agent: 'claude', prefs })).toEqual([])
  expect(await messages.inbox(me, { announce: true, agent: 'codex', prefs })).toEqual([expect.objectContaining({ id: message.id })])
})

it('routes direct replies, task reports and group replies to the sender’s own conversation', async () => {
  const origins = createMemoryMessageOrigins()
  const store = createMemoryMessageStore({ origins })
  const groups = createGroups({ store: createMemoryGroupStore(), identity, origins })
  const messages = createMessages({ store, identity, groups, origins })
  const routes = createReplyRoutes({ origins, messages, groups })
  const from = { fromAgent: 'codex', fromSession: 'thread', fromCwd: '/work' }
  const sent = await messages.send({ principal: me }, { to: peer.id, body: '任务', kind: 'task', ...from })
  const reply = await messages.send({ principal: peer }, { to: me.id, replyToId: sent.id, body: '收到' })
  await store.outcome(peer.id, sent.id, 'done', '交付')
  const { group } = await groups.create(me, { name: '本组', memberIds: [peer.id, other.id] })
  const original = await groups.send(me, group.id, { body: '话题', requestId: 'a', ...from }, 'agent')
  const groupReply = await groups.send(peer, group.id, { body: '回复', requestId: 'b', replyToId: original.message.id }, 'human')
  const ids = [sent.id, reply.id, groupReply.message.id]
  expect(await routes(me, { ids })).toEqual(expect.arrayContaining(ids.map(messageId => expect.objectContaining({
    messageId, origin: { agent: 'codex', session: 'thread', cwd: '/work' },
  }))))
  expect(await routes(other, { ids })).toEqual([])
  expect(await routes(me, { since: new Date(0) })).toHaveLength(3)
})
