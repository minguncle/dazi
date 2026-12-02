// @vitest-environment node
import { expect, test } from 'vitest'
import express from 'express'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { createMessages, createMemoryMessageStore } from '../server/messages.mjs'
import { createGroups, createMemoryGroupStore } from '../server/groups.mjs'
import { createMemoryPanelStore, registerPanelRoutes } from '../server/panel.mjs'
import { errorMessage } from '../server/i18n/index.mjs'

const users = [{ id: 'li', name: '李四' }, { id: 'zhao', name: '赵六' }, { id: 'wang', name: '王五' }]
// People who read Chinese: the words these tests check (a pat, a refusal) are the Chinese ones (docs/i18n.md).
const as = id => ({ kind: 'user', ...users.find(u => u.id === id), role: 'member', locale: 'zh-CN' })
const [li, zhao, wang] = users.map(u => as(u.id))
const scope = person => ({ project: { id: 'p1', name: '项目' }, principal: person })
const code = promise => promise.then(() => null, error => error.code)
// A refusal as someone who reads Chinese is told it (an error's own message is English, for logs).
const refused = promise => promise.then(() => { throw new Error('expected a refusal') }, error => ({ statusCode: error.statusCode, code: error.code, message: errorMessage(error, 'zh-CN') }))

function setup() {
  const identity = { listUsers: async ({ q }) => users.filter(u => u.id === q || u.name === q), getUser: async id => users.find(u => u.id === id) }
  const groups = createGroups({ store: createMemoryGroupStore(), identity, accessible: async () => [], projectMembers: async () => [],
    fileMeta: async fileId => ({ fileId }), openFile: async () => ({}), readEntry: async () => ({}), share: async () => ({}) })
  const messages = createMessages({ store: createMemoryMessageStore(), identity, groups, share: async () => ({}) })
  return { messages, groups, identity }
}

test('tells the person having seen a message apart from their agent having read it', async () => {
  const { messages } = setup()
  const sent = await messages.send(scope(li), { to: '赵六', body: '看一下' })
  expect(sent).toMatchObject({ reactions: [], receipt: { total: 1, acked: 0, canAck: false, people: [{ id: 'zhao', name: '赵六', by: null }] } })
  expect(sent.receipt.mine).toBeUndefined()
  expect((await messages.inbox(zhao))[0].receipt).toMatchObject({ mine: null, canAck: true })

  // The agent opens it: read, but not seen by the person, who may still say so from the panel.
  expect((await messages.open(zhao, sent.id)).receipt).toMatchObject({ acked: 0, mine: 'agent', canAck: true })
  expect((await messages.sent(li))[0]).toMatchObject({ read: true, state: 'read', receipt: { acked: 0, people: [{ by: 'agent' }] } })
  expect(await messages.inbox(zhao, { unread: true })).toEqual([])

  const seen = await messages.open(zhao, sent.id, 'human')
  expect(seen.receipt).toMatchObject({ acked: 1, mine: 'human', canAck: false })
  expect((await messages.open(zhao, sent.id)).receipt.mine).toBe('human')
  expect((await messages.sent(li))[0].receipt.people[0]).toMatchObject({ by: 'human', at: expect.anything() })

  // Opened by the person first, it is theirs from the start; the sender opening their own changes nothing.
  const other = await messages.send(scope(li), { to: '赵六', body: '再看一下' })
  await messages.open(li, other.id, 'human')
  expect((await messages.open(zhao, other.id, 'human')).receipt).toMatchObject({ acked: 1, mine: 'human' })
  // A job for one's own agent has none of this.
  const own = await messages.send(scope(li), { to: '自己', body: '接着做', agent: 'codex' })
  expect([own.receipt, own.reactions]).toEqual([undefined, undefined])
  expect(await refused(messages.react(li, own.id, { emoji: '👍' }, 'human'))).toMatchObject({ code: 'MESSAGE_REACTION_REFUSED', message: '交给自己 Agent 的消息不贴表情' })
})

test('puts faces on a message between two people, and a person doing so has seen it', async () => {
  const { messages } = setup()
  const sent = await messages.send(scope(li), { to: '赵六', body: '修好了，你再试试' })
  const stamp = await messages.stamp(li)

  // The agent may cheer what its person received, not what its person sent, and that reads nothing.
  expect(await refused(messages.react(li, sent.id, { emoji: '🎉' }, 'agent'))).toMatchObject({ code: 'MESSAGE_REACTION_REFUSED', message: 'Agent 不给主人自己发的消息贴表情' })
  const byAgent = await messages.react(zhao, sent.id, { emoji: '🎉', fromAgent: 'Claude' }, 'agent')
  expect(byAgent.reactions).toEqual([{ emoji: '🎉', count: 1, mine: false, people: [{ id: 'zhao', name: '赵六', by: 'agent', agent: 'claude' }] }])
  expect([byAgent.read, byAgent.receipt.mine]).toEqual([false, null])
  expect(await messages.inbox(zhao, { unread: true })).toHaveLength(1)
  expect(await messages.stamp(li)).not.toBe(stamp)

  // The person: one press is both the face and 已读. Pressing again changes nothing.
  const byPerson = await messages.react(zhao, sent.id, { emoji: '🎉' }, 'human')
  expect(byPerson.reactions[0]).toMatchObject({ count: 2, mine: true })
  expect(byPerson).toMatchObject({ read: true, receipt: { acked: 1, mine: 'human', canAck: false } })
  expect((await messages.react(zhao, sent.id, { emoji: '🎉' }, 'human')).reactions[0].count).toBe(2)
  // The sender may answer with one of their own; taking a face off does not undo having seen it.
  expect((await messages.react(li, sent.id, { emoji: '👍' }, 'human')).reactions.map(r => [r.emoji, r.count, r.mine])).toEqual([['🎉', 2, false], ['👍', 1, true]])
  const off = await messages.react(zhao, sent.id, { emoji: '🎉', on: false }, 'human')
  expect([off.reactions[0].count, off.receipt.mine]).toEqual([1, 'human'])

  // The words (OK, 收到) go on like the faces; one outside the list does not.
  expect((await messages.react(zhao, sent.id, { emoji: 'OK' }, 'human')).reactions.map(r => r.emoji)).toContain('OK')
  expect(await refused(messages.react(zhao, sent.id, { emoji: '🦄' }, 'human'))).toMatchObject({ code: 'MESSAGE_EMOJI_UNKNOWN', message: expect.stringContaining('没有这个表情，能用的有：') })
  await expect(messages.react(wang, sent.id, { emoji: '👍' }, 'human')).rejects.toMatchObject({ statusCode: 404 })
  // Nothing was sent, nobody is told.
  expect(await messages.inbox(li)).toEqual([])
  expect(await messages.updates(li)).toEqual([])
})

test('keeps an agent to a handful of light touches a day towards one person', async () => {
  const { messages } = setup()
  const ids = []
  for (let i = 0; i < 6; i++) ids.push((await messages.send(scope(li), { to: '赵六', body: '消息' + i })).id)
  for (const id of ids.slice(0, 5)) await messages.react(zhao, id, { emoji: '👍' }, 'agent')
  await expect(messages.react(zhao, ids[5], { emoji: '👍' }, 'agent')).rejects.toMatchObject({ statusCode: 429, code: 'MESSAGE_LIGHT_LIMIT' })
  expect(await code(messages.pat(zhao, { to: 'li' }, 'agent'))).toBe('MESSAGE_LIGHT_LIMIT')
  // Taking one off gives nothing back; the person is not held to it; towards someone else the count starts over.
  await messages.react(zhao, ids[0], { emoji: '👍', on: false }, 'agent')
  expect(await code(messages.react(zhao, ids[0], { emoji: '👍' }, 'agent'))).toBe('MESSAGE_LIGHT_LIMIT')
  await messages.react(zhao, ids[5], { emoji: '👍' }, 'human')
  const fromWang = await messages.send(scope(wang), { to: '赵六', body: '另一个人' })
  await messages.react(zhao, fromWang.id, { emoji: '👍' }, 'agent')
})

test('pats as one quiet line: nobody is reminded, and it answers no job', async () => {
  const { messages } = setup()
  const job = await messages.send(scope(li), { to: '赵六', body: '周五前交方案', kind: 'task' })
  await messages.open(zhao, job.id, 'human')

  const pat = await messages.pat(zhao, { to: '李四' }, 'human')
  expect(pat).toMatchObject({ body: '拍了拍 李四', pat: { id: 'li', name: '李四' }, mine: true, read: true, kind: 'message' })
  expect([pat.fromAgent, pat.receipt, pat.reactions]).toEqual([undefined, undefined, undefined])
  // Not unread, never announced, not waiting: no agent will bring it up.
  expect(await messages.inbox(li, { announce: true })).toEqual([])
  expect(await messages.inbox(li, { unread: true })).toEqual([])
  expect((await messages.waiting(li)).total).toBe(0)
  expect((await messages.inbox(li))[0]).toMatchObject({ id: pat.id, pat: { id: 'li' }, read: true })
  // Said straight after reading a job, a pat is still not an answer to it.
  expect((await messages.sent(li)).find(m => m.id === job.id).state).toBe('read')
  expect((await messages.tasks(li, { open: true })).map(t => t.id)).toEqual([job.task])

  await expect(messages.pat(zhao, { to: 'li' }, 'human')).rejects.toMatchObject({ statusCode: 429, code: 'MESSAGE_LIGHT_LIMIT' })
  expect((await messages.pat(li, { to: 'zhao', fromAgent: 'codex' }, 'agent')).fromAgent).toBe('codex')
  expect((await messages.pat(wang, { to: '李四' }, 'agent')).fromAgent).toBe('agent')
  expect(await refused(messages.pat(li, { to: '李四' }, 'human'))).toMatchObject({ code: 'MESSAGE_PAT_SELF', message: '不能拍自己' })
  expect(await code(messages.pat(li, { to: 'li' }, 'human'))).toBe('MESSAGE_PAT_SELF')
  await expect(messages.pat(li, { to: '没这个人' }, 'human')).rejects.toMatchObject({ statusCode: 404 })
  expect(await refused(messages.react(li, pat.id, { emoji: '👍' }, 'human'))).toMatchObject({ code: 'MESSAGE_REACTION_REFUSED', message: '拍一拍上不能贴表情' })
})

test('a pat is what happened, said in the words of whoever reads it; the refusals are theirs too', async () => {
  const { messages } = setup()
  const liEn = { ...li, locale: 'en' }
  const pat = await messages.pat(liEn, { to: '赵六' }, 'human')
  // The one who patted reads English, the one patted Chinese, from the same message.
  expect(pat).toMatchObject({ body: 'Patted 赵六.', pat: { id: 'zhao', name: '赵六' } })
  expect((await messages.inbox(zhao)).find(m => m.id === pat.id).body).toBe('拍了拍 赵六')
  expect((await messages.search(liEn, {})).find(m => m.id === pat.id).body).toBe('Patted 赵六.')
  const again = await messages.pat(liEn, { to: '赵六' }, 'human').catch(e => e)
  expect(again).toMatchObject({ statusCode: 429, code: 'MESSAGE_LIGHT_LIMIT' })
  expect(errorMessage(again, 'en')).toBe('You just patted 赵六. Wait a little before patting them again.')
  expect(errorMessage(again, 'zh-CN')).toBe('刚拍过赵六，过一会儿再拍')
})

test('sender can close a one-to-one task and the cancelled task leaves recipient reminders', async () => {
  const { messages } = setup()
  const job = await messages.send(scope(li), { to: '赵六', body: '不用再做了', kind: 'task' })
  expect(job).toMatchObject({ canClose: true, state: 'unread' })
  expect((await messages.close(li, job.id)).state).toBe('cancelled')
  expect((await messages.close(li, job.id)).state).toBe('cancelled')
  expect(await messages.inbox(zhao, { announce: true })).toEqual([])
  expect(await messages.inbox(zhao, { unread: true })).toEqual([])
  expect(await messages.inbox(zhao, { open: true })).toEqual([])
  expect((await messages.waiting(zhao)).total).toBe(0)
  expect((await messages.search(zhao, {})).find(m => m.id === job.id)).toMatchObject({ state: 'cancelled', outcome: 'cancelled' })
  expect((await messages.updates(li)).find(m => m.id === job.id)).toBeUndefined()
  expect(await refused(messages.report(zhao, job.id, { outcome: 'done', note: '已做' }))).toMatchObject({ statusCode: 409, code: 'MESSAGE_TASK_CLOSED', message: '发件人已经了结了这个任务' })
  expect(await refused(messages.working(zhao, job.id, '开始'))).toMatchObject({ statusCode: 409, code: 'MESSAGE_TASK_CLOSED', message: '发件人已经了结了这个任务' })
  await expect(messages.close(zhao, job.id)).rejects.toMatchObject({ statusCode: 403 })
  const ordinary = await messages.send(scope(li), { to: '赵六', body: '只是通知' })
  await expect(messages.close(li, ordinary.id)).rejects.toMatchObject({ statusCode: 400 })
  const reported = await messages.send(scope(li), { to: '赵六', body: '已回报再关', kind: 'task' })
  await messages.report(zhao, reported.id, { outcome: 'done', note: '完成' })
  expect(await refused(messages.close(li, reported.id))).toMatchObject({ statusCode: 409, code: 'MESSAGE_TASK_REPORTED', message: '这个任务已经有回报了' })
  expect((await messages.task(li, job.task)).cancelled).toBe(1)
})

test('openTasks only lists unfinished tasks and substantive replies remain time-independent', async () => {
  const { messages } = setup()
  const job = await messages.send(scope(zhao), { to: '李四', body: '请处理这个任务', kind: 'task' })
  const reply = await messages.send(scope(li), { to: '赵六', body: '回复一下' })
  expect(reply.openTasks).toEqual([{ id: job.id, body: '请处理这个任务' }])
  await messages.open(li, job.id, 'human')
  const answer = await messages.send(scope(li), { to: '赵六', body: '现在已经处理完成' })
  expect(answer.openTasks).toBeUndefined()
  const ordinary = await messages.send(scope(zhao), { to: '李四', body: '普通消息' })
  const notice = await messages.send(scope(li), { to: '赵六', body: '另一个回复' })
  expect(notice.openTasks).toBeUndefined()
  expect(ordinary).toMatchObject({ kind: 'message' })
})

test('a face from the person on a group message meant for them is 已阅 as well', async () => {
  const { messages, groups } = setup()
  const gid = (await groups.create(li, { name: '协作', memberIds: ['zhao', 'wang'] })).group.id
  const { message } = await groups.send(li, gid, { body: '大家看一下', mentions: ['all'], requestId: randomUUID() })
  expect(await groups.inbox(zhao, { unread: true })).toHaveLength(1)

  // By the message's number alone, through the same door a message between two people uses.
  const mine = await messages.react(zhao, message.id, { emoji: '👍' }, 'human')
  expect(mine.reactions).toMatchObject([{ emoji: '👍', count: 1, mine: true }])
  expect(mine.receipt).toMatchObject({ acked: 1, mine: 'human', canAck: false })
  expect(await groups.inbox(zhao, { unread: true })).toEqual([])
  // Taking it off again leaves 已阅 standing; an agent's face is only a face.
  expect((await messages.react(zhao, message.id, { emoji: '👍', on: false }, 'human')).receipt.acked).toBe(1)
  const agent = await messages.react(wang, message.id, { emoji: '✅', fromAgent: 'codex' }, 'agent')
  expect(agent.receipt.people.find(p => p.id === 'wang').by).toBe(null)
  expect(await groups.inbox(wang, { unread: true })).toHaveLength(1)
  // Someone the message was not meant for may cheer it; there is nothing for them to have seen.
  const plain = (await groups.send(zhao, gid, { body: '收到', requestId: randomUUID() })).message
  expect((await groups.react(li, gid, plain.id, { emoji: '🎉' }, 'human')).message.receipt).toBeUndefined()
})

test('the panel is the person: its reading, its face, its pat', async () => {
  const { messages, groups, identity } = setup()
  const store = createMemoryPanelStore(), app = express()
  const panel = registerPanelRoutes(app, { store, identity, messages, groups, policy: { accessible: async () => [] }, publicBase: () => 'http://x/api',
    scopeFor: async (project, principal) => ({ project, principal }) })
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const base = `http://127.0.0.1:${server.address().port}/api/kb-projects/panel/skill-api`
    const ticket = (await panel.ticketLink({}, 'zhao')).split('#t=')[1]
    const session = (await (await fetch(`${base}/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket }) })).json()).token
    // A panel shown in Chinese: it says so with every call, and the words checked here are the Chinese ones.
    const call = async (path, body, lang = 'zh-CN') => {
      const res = await fetch(base + '/api/' + path, { method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + session, 'Content-Type': 'application/json', 'X-Potluck-Lang': lang }, ...(body ? { body: JSON.stringify(body) } : {}) })
      return { status: res.status, ...await res.json() }
    }
    const sent = await messages.send(scope(li), { to: '赵六', body: '看一下' })
    await messages.open(zhao, sent.id)

    const listed = await call('messages')
    expect(listed.emojis).toContain('🎉')
    // A panel left open from before the redesign still gets its eight in `emojis`. The row now offered and the faces it
    // dropped hold every one of those eight between them, each face once.
    expect(listed.emojis).toEqual(['👍', '✅', '🎉', '👀', '❤️', '🙏', '💪', '😄'])
    const all = [...listed.emojiGroups.flatMap(x => x.emojis), ...listed.emojiOld.emojis]
    expect(new Set(all).size).toBe(all.length)
    expect(all).toEqual(expect.arrayContaining(listed.emojis))
    expect(all).toEqual(expect.arrayContaining(['OK', '收到', '敬礼', '666', '无语']))
    expect(listed.emojiGroups.flatMap(x => x.emojis)).not.toEqual(expect.arrayContaining(['👀']))
    expect(listed.emojiQuick[0]).toBe('OK')
    expect(listed.inbox[0].receipt).toMatchObject({ mine: 'agent', canAck: true })
    expect((await call(`messages/${sent.id}/read`, {})).receipt).toMatchObject({ mine: 'human', canAck: false })
    expect((await call(`messages/${sent.id}/react`, { emoji: '🙏' })).reactions).toMatchObject([{ emoji: '🙏', mine: true, people: [{ by: 'human' }] }])
    expect(await call('messages/pat', { to: 'li' })).toMatchObject({ status: 200, pat: { id: 'li' } })
    expect(await call('messages/pat', { to: 'li' })).toMatchObject({ status: 429, code: 'MESSAGE_LIGHT_LIMIT', error: expect.stringContaining('刚拍过') })
    // A panel shown in English is told the same in English, with the same code.
    expect(await call('messages/pat', { to: 'li' }, 'en')).toMatchObject({ status: 429, code: 'MESSAGE_LIGHT_LIMIT', error: 'You just patted 李四. Wait a little before patting them again.' })
    expect((await call(`messages/${sent.id}/react`, { emoji: '🦄' })).status).toBe(400)
    expect(await call(`messages/${sent.id}/react`, { emoji: '🦄' }, 'en')).toMatchObject({ status: 400, code: 'MESSAGE_EMOJI_UNKNOWN', error: expect.stringContaining("There's no such reaction.") })
    // What the panel shows of the pat it made is in its language; the one patted reads it in theirs.
    expect((await call('messages')).sent.find(m => m.pat)?.body).toBe('拍了拍 李四')
    expect((await call('messages', undefined, 'en')).sent.find(m => m.pat)?.body).toBe('Patted 李四.')
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
})

test('the sender says 知道了 to how a message ended, once per ending, and their agent says no more about it', async () => {
  const { messages } = setup()
  const job = await messages.send(scope(li), { to: '赵六', body: '周五前交方案', kind: 'task' })
  expect([job.outcomeSeen, job.outcomeTold]).toEqual([undefined, undefined])
  await expect(messages.seen(li, job.id)).rejects.toMatchObject({ statusCode: 409 })
  await messages.report(zhao, job.id, { outcome: 'done', note: '交了' })
  const mine = async () => (await messages.sent(li)).find(m => m.id === job.id)
  expect(await mine()).toMatchObject({ outcome: 'done', outcomeSeen: false, outcomeTold: false })
  // The one it was for has nothing to take note of.
  const theirs = (await messages.inbox(zhao)).find(m => m.id === job.id)
  expect([theirs.outcomeSeen, theirs.outcomeTold]).toEqual([undefined, undefined])
  await expect(messages.seen(zhao, job.id)).rejects.toMatchObject({ statusCode: 403 })

  const stamp = await messages.stamp(li)
  expect(await messages.seen(li, job.id)).toMatchObject({ outcomeSeen: true, outcomeTold: true })
  expect(await messages.stamp(li)).not.toBe(stamp)
  expect(await messages.seen(li, job.id)).toMatchObject({ outcomeSeen: true })
  // Seen by the person: no news of it for their agent to hand them.
  expect(await messages.updates(li)).toEqual([])

  // The ending changes: it is news again, and to be seen again.
  await messages.report(zhao, job.id, { outcome: 'declined', note: '做不了，换人' })
  expect(await mine()).toMatchObject({ outcome: 'declined', outcomeSeen: false, outcomeTold: false })
  // This time the agent gets there first: told, but the person has not said so themself.
  expect((await messages.updates(li)).map(u => u.id)).toEqual([job.id])
  expect(await mine()).toMatchObject({ outcomeSeen: false, outcomeTold: true })
  expect(await messages.seen(li, job.id)).toMatchObject({ outcomeSeen: true, outcomeTold: true })

  // A job its sender closed has no ending to take note of.
  const closed = await messages.send(scope(li), { to: '赵六', body: '不用了', kind: 'task' })
  await messages.close(li, closed.id)
  await expect(messages.seen(li, closed.id)).rejects.toMatchObject({ statusCode: 409 })
  expect((await messages.sent(li)).find(m => m.id === closed.id).outcomeSeen).toBeUndefined()
})

test('a job for one\'s own agent is its sender\'s to close and to take note of, like any other', async () => {
  const { messages } = setup()
  // Sent to oneself: the sender stands on both sides of it, and is still the one who sent it.
  const job = await messages.send(scope(li), { to: '自己', body: '把接口测试补齐', agent: 'codex', kind: 'task' })
  expect(job).toMatchObject({ toSelf: true, canClose: true })
  expect(await messages.close(li, job.id)).toMatchObject({ id: job.id, outcome: 'cancelled' })
  await expect(messages.seen(li, job.id)).rejects.toMatchObject({ statusCode: 409 })

  const next = await messages.send(scope(li), { to: '自己', body: '再跑一遍回归', agent: 'codex', kind: 'task' })
  await messages.report(li, next.id, { outcome: 'done', note: '跑完了，全过' })
  await expect(messages.close(li, next.id)).rejects.toMatchObject({ statusCode: 409 })
  expect(await messages.seen(li, next.id)).toMatchObject({ outcome: 'done', outcomeSeen: true })
  // Someone else's is still not theirs to close or to take note of.
  const theirs = await messages.send(scope(zhao), { to: '李四', body: '帮我看下排期', kind: 'task' })
  await expect(messages.close(li, theirs.id)).rejects.toMatchObject({ statusCode: 403 })
  await messages.report(li, theirs.id, { outcome: 'done', note: '看了' })
  await expect(messages.seen(li, theirs.id)).rejects.toMatchObject({ statusCode: 403 })
})
