// @vitest-environment node
// 定时发送：AI 现在写好一条消息，指定将来某个时间点，由搭子到点以发件人的名义发出，像定时邮件。
import { expect, test } from 'vitest'
import { createMessages, createMemoryMessageStore } from '../server/messages.mjs'
import { createScheduledMessages, createMemoryScheduledStore } from '../server/scheduled-messages.mjs'

function setup(start = '2026-12-02T09:00:00.000Z') {
  const users = [{ id: 'li', name: '李小明' }, { id: 'zhao', name: '赵小安' }, { id: 'wang', name: '王五' }, { id: 'gone', name: '离职', disabled: true }]
  for (const user of users) user.locale = 'zh-CN'
  const identity = {
    listUsers: async ({ q }) => users.filter(u => u.id.includes(q) || u.name.includes(q)),
    getUser: async id => users.find(u => u.id === id) ?? null,
  }
  const clock = { at: new Date(start) }
  const now = () => new Date(clock.at)
  const messageStore = createMemoryMessageStore({ now })
  const messages = createMessages({ store: messageStore, identity })
  const notices = []
  const notify = async (person, body, requestId, options = {}) => { notices.push({ to: person.id, body, requestId, info: Boolean(options.info) }) }
  const store = createMemoryScheduledStore({ now })
  const scheduled = createScheduledMessages({ store, messages, identity, notify, now })
  const as = (id, name) => ({ kind: 'user', id, name, role: 'member' })
  const advance = ms => { clock.at = new Date(clock.at.getTime() + ms) }
  return { scheduled, store, messages, notices, users, as, clock, advance }
}

const MIN = 60_000

test('a time written as Beijing wall-clock is kept as that moment, and nothing goes out before it', async () => {
  const { scheduled, messages, as, advance } = setup()
  const li = as('li', '李小明'), zhao = as('zhao', '赵小安')
  // 2026-12-02 17:02 in Beijing is 09:02 UTC: two minutes from now.
  const made = await scheduled.create(li, { to: '赵小安', body: '旧号放了一周了，这周方便跟客户提解绑吗？', sendAt: '2026-12-02 17:02' })
  expect(made).toMatchObject({ to: '赵小安', body: '旧号放了一周了，这周方便跟客户提解绑吗？', status: 'pending', sendAt: '2026-12-02T09:02:00.000Z', sendAtText: '2026-12-02 17:02' })
  expect(made.id).toMatch(/^[0-9a-f-]{36}$/)

  advance(MIN)
  expect(await scheduled.tick()).toMatchObject({ sent: 0, failed: 0 })
  expect(await messages.inbox(zhao)).toEqual([])
})

test('an ISO time with its own offset is taken as given', async () => {
  const { scheduled, as } = setup()
  const made = await scheduled.create(as('li', '李小明'), { to: '赵小安', body: '你好', sendAt: '2026-12-07T10:00:00+08:00' })
  expect(made).toMatchObject({ sendAt: '2026-12-07T02:00:00.000Z', sendAtText: '2026-12-07 10:00' })
})

test('at the time it goes out once, from the sender, and the sender is told once that it went', async () => {
  const { scheduled, messages, notices, as, advance } = setup()
  const li = as('li', '李小明'), zhao = as('zhao', '赵小安')
  const made = await scheduled.create(li, { to: '赵小安', body: '旧号放了一周了', sendAt: '2026-12-02 17:02', kind: 'task' })
  advance(2 * MIN)
  expect(await scheduled.tick()).toMatchObject({ sent: 1, failed: 0 })

  const inbox = await messages.inbox(zhao)
  expect(inbox).toEqual([expect.objectContaining({ from: '李小明', fromId: 'li', body: '旧号放了一周了', kind: 'task' })])
  const [after] = await scheduled.list(li, { all: true })
  expect(after).toMatchObject({ id: made.id, status: 'sent', messageId: inbox[0].id })
  expect(after.sentAt).toBeTruthy()

  // Told to the sender once, as a notice that needs nothing of them.
  expect(notices).toEqual([expect.objectContaining({ to: 'li', info: true })])
  expect(notices[0].body).toContain('赵小安')
  expect(notices[0].body).toContain('旧号放了一周了')

  // A second tick, later, sends nothing again and tells nothing again.
  advance(5 * MIN)
  expect(await scheduled.tick()).toMatchObject({ sent: 0, failed: 0 })
  expect(await messages.inbox(zhao)).toHaveLength(1)
  expect(notices).toHaveLength(1)
})

test('to oneself it needs an agent named, and then reaches that agent at the time', async () => {
  const { scheduled, messages, as, advance } = setup()
  const li = as('li', '李小明')
  await expect(scheduled.create(li, { to: '自己', body: '测试', sendAt: '2026-12-02 17:02' })).rejects.toThrow(/Agent/)
  await scheduled.create(li, { to: '自己', agent: 'claude', body: '两分钟后的自测', sendAt: '2026-12-02 17:02' })
  advance(2 * MIN)
  expect(await scheduled.tick()).toMatchObject({ sent: 1 })
  expect(await messages.inbox(li)).toEqual([expect.objectContaining({ body: '两分钟后的自测', toAgent: 'claude', toSelf: true })])
})

test('what cannot be sent is refused when it is written, not at the time', async () => {
  const { scheduled, as } = setup()
  const li = as('li', '李小明')
  const make = input => scheduled.create(li, { to: '赵小安', body: '你好', sendAt: '2026-12-03 10:00', ...input })
  await expect(make({ sendAt: '2026-12-02 16:00' })).rejects.toThrow(/future/)       // already past (Beijing 16:00 < now 17:00)
  await expect(make({ sendAt: '明天上午' })).rejects.toThrow(/time/)                     // not a time it can read
  await expect(make({ sendAt: '2027-12-02 10:00' })).rejects.toThrow(/90/)               // too far ahead
  await expect(make({ sendAt: '' })).rejects.toThrow(/time/)
  await expect(make({ body: '   ' })).rejects.toThrow(/content/)
  await expect(make({ body: '字'.repeat(4001) })).rejects.toThrow(/4000/)
  await expect(make({ to: '查无此人' })).rejects.toThrow(/查无此人/)
  await expect(make({ to: '离职' })).rejects.toThrow(/离职/)
  await expect(make({ to: '' })).rejects.toThrow(/recipient/)
  await expect(make({ kind: 'other' })).rejects.toThrow(/kind/)
  await expect(scheduled.create({ kind: 'project', id: 'p1' }, { to: '赵小安', body: '你好', sendAt: '2026-12-03 10:00' })).rejects.toThrow(/personal account/)
})

test('only the sender sees, changes or calls off what they have waiting', async () => {
  const { scheduled, as } = setup()
  const li = as('li', '李小明'), wang = as('wang', '王五')
  const made = await scheduled.create(li, { to: '赵小安', body: '你好', sendAt: '2026-12-03 10:00' })
  expect(await scheduled.list(li)).toEqual([expect.objectContaining({ id: made.id, status: 'pending' })])
  expect(await scheduled.list(wang)).toEqual([])
  await expect(scheduled.edit(wang, made.id, { body: '改了' })).rejects.toMatchObject({ statusCode: 404 })
  await expect(scheduled.cancel(wang, made.id)).rejects.toMatchObject({ statusCode: 404 })
  // An 8-character prefix finds it, the way message numbers do.
  expect(await scheduled.cancel(li, made.id.slice(0, 8))).toMatchObject({ id: made.id, status: 'cancelled' })
})

test('while waiting it can be reworded or moved (not readdressed); once called off it never goes', async () => {
  const { scheduled, messages, as, advance } = setup()
  const li = as('li', '李小明'), zhao = as('zhao', '赵小安'), wang = as('wang', '王五')
  const made = await scheduled.create(li, { to: '王五', body: '第一版', sendAt: '2026-12-02 18:00' })
  const edited = await scheduled.edit(li, made.id, { body: '第二版', sendAt: '2026-12-02 17:05' })
  expect(edited).toMatchObject({ id: made.id, body: '第二版', to: '王五', sendAtText: '2026-12-02 17:05', status: 'pending' })
  // Someone else is a new message: call this one off and write another.
  await expect(scheduled.edit(li, made.id, { to: '赵小安' })).rejects.toThrow(/recipient/)
  await expect(scheduled.edit(li, made.id, { sendAt: '2026-12-01 10:00' })).rejects.toThrow(/future/)

  const other = await scheduled.create(li, { to: '赵小安', body: '不要了', sendAt: '2026-12-02 17:05' })
  await scheduled.cancel(li, other.id)
  advance(5 * MIN)
  expect(await scheduled.tick()).toMatchObject({ sent: 1, failed: 0 })
  expect(await messages.inbox(wang)).toEqual([expect.objectContaining({ body: '第二版' })])
  expect(await messages.inbox(zhao)).toEqual([])

  // Gone out or called off: nothing more to change.
  await expect(scheduled.edit(li, made.id, { body: '第三版' })).rejects.toMatchObject({ statusCode: 409 })
  await expect(scheduled.cancel(li, made.id)).rejects.toMatchObject({ statusCode: 409 })
  await expect(scheduled.edit(li, other.id, { body: '再改' })).rejects.toMatchObject({ statusCode: 409 })
  // The list without --all keeps to what is still waiting.
  expect(await scheduled.list(li)).toEqual([])
  expect((await scheduled.list(li, { all: true })).map(r => r.status).sort()).toEqual(['cancelled', 'sent'])
})

test('when it cannot go out at the time, nothing is sent and the sender is told why', async () => {
  const { scheduled, messages, notices, users, as, advance } = setup()
  const li = as('li', '李小明'), zhao = as('zhao', '赵小安')
  await scheduled.create(li, { to: '赵小安', body: '你好', sendAt: '2026-12-02 17:02' })
  users.find(u => u.id === 'zhao').disabled = true          // the account was switched off in the meantime
  advance(2 * MIN)
  expect(await scheduled.tick()).toMatchObject({ sent: 0, failed: 1 })
  expect(await messages.inbox(zhao)).toEqual([])
  const [row] = await scheduled.list(li, { all: true })
  expect(row.status).toBe('failed')
  expect(row.error).toBeTruthy()
  // Told once, as something the sender has to look at (not a passing notice).
  expect(notices).toEqual([expect.objectContaining({ to: 'li', info: false })])
  expect(notices[0].body).toMatch(/没发出去/)
  advance(5 * MIN)
  await scheduled.tick()
  expect(notices).toHaveLength(1)
})

test('two instances ticking at once send it only once', async () => {
  const { scheduled, messages, as, advance } = setup()
  const li = as('li', '李小明'), zhao = as('zhao', '赵小安')
  await scheduled.create(li, { to: '赵小安', body: '只发一次', sendAt: '2026-12-02 17:02' })
  advance(2 * MIN)
  const results = await Promise.all([scheduled.tick(), scheduled.tick(), scheduled.tick()])
  expect(results.reduce((n, r) => n + r.sent, 0)).toBe(1)
  expect(await messages.inbox(zhao)).toHaveLength(1)
})

test('one taken up for sending and never finished (the instance died) is not sent again blindly: it is marked unsure and the sender is told', async () => {
  const { scheduled, store, messages, notices, as, advance } = setup()
  const li = as('li', '李小明'), zhao = as('zhao', '赵小安')
  const made = await scheduled.create(li, { to: '赵小安', body: '不确定发没发', sendAt: '2026-12-02 17:02' })
  advance(2 * MIN)
  // Another instance took it up and then went away before saying how it went.
  const taken = await store.claimDue(new Date('2026-12-02T09:02:00.000Z'), 'dead-instance', 10)
  expect(taken.map(r => r.id)).toEqual([made.id])
  advance(15 * MIN)
  expect(await scheduled.tick()).toMatchObject({ sent: 0, failed: 1 })
  expect(await messages.inbox(zhao)).toEqual([])
  const [row] = await scheduled.list(li, { all: true })
  expect(row).toMatchObject({ status: 'failed' })
  expect(row.error).toMatch(/不确定|核对/)
  expect(notices).toEqual([expect.objectContaining({ to: 'li', info: false })])
})

test('written twice the same way (an agent retrying), it is kept once', async () => {
  const { scheduled, as } = setup()
  const li = as('li', '李小明')
  const one = await scheduled.create(li, { to: '赵小安', body: '同一条', sendAt: '2026-12-03 10:00' })
  const two = await scheduled.create(li, { to: '赵小安', body: '同一条', sendAt: '2026-12-03T10:00:00+08:00' })
  expect(two.id).toBe(one.id)
  expect(await scheduled.list(li)).toHaveLength(1)
})

test('one person keeps at most 50 waiting', async () => {
  const { scheduled, as } = setup()
  const li = as('li', '李小明')
  for (let i = 0; i < 50; i++) await scheduled.create(li, { to: '赵小安', body: `第 ${i} 条`, sendAt: '2026-12-03 10:00' })
  await expect(scheduled.create(li, { to: '赵小安', body: '第 51 条', sendAt: '2026-12-03 10:00' })).rejects.toThrow(/50/)
})

test('found more than 30 minutes late (the service was down), it is not sent late: the sender is told it was missed', async () => {
  const { scheduled, messages, notices, as, advance } = setup()
  const li = as('li', '李小明'), zhao = as('zhao', '赵小安')
  await scheduled.create(li, { to: '赵小安', body: '九点开会别忘了', sendAt: '2026-12-02 17:02' })
  advance(40 * MIN)
  expect(await scheduled.tick()).toMatchObject({ sent: 0, failed: 1 })
  expect(await messages.inbox(zhao)).toEqual([])
  const [row] = await scheduled.list(li, { all: true })
  expect(row).toMatchObject({ status: 'failed' })
  expect(row.error).toMatch(/错过/)
  expect(notices).toEqual([expect.objectContaining({ to: 'li', info: false })])
})

test('a scheduled message goes to one person; a different kind or agent at the same moment is its own message', async () => {
  const { scheduled, as } = setup()
  const li = as('li', '李小明')
  await expect(scheduled.create(li, { to: '赵小安,王五', body: '你好', sendAt: '2026-12-03 10:00' })).rejects.toThrow(/one person/)
  const notice = await scheduled.create(li, { to: '赵小安', body: '周一对一下', sendAt: '2026-12-03 10:00', kind: 'message' })
  const task = await scheduled.create(li, { to: '赵小安', body: '周一对一下', sendAt: '2026-12-03 10:00', kind: 'task' })
  expect(task.id).not.toBe(notice.id)
  const claude = await scheduled.create(li, { to: '自己', agent: 'claude', body: '跑一下回归', sendAt: '2026-12-03 10:00' })
  const codex = await scheduled.create(li, { to: '自己', agent: 'codex', body: '跑一下回归', sendAt: '2026-12-03 10:00' })
  expect(codex.id).not.toBe(claude.id)
})

test('it goes to the person it was written for even if they or someone else change names in the meantime', async () => {
  const { scheduled, messages, users, as, advance } = setup()
  const li = as('li', '李小明'), zhao = as('zhao', '赵小安'), wang = as('wang', '王五')
  await scheduled.create(li, { to: '赵小安', body: '给赵小安的', sendAt: '2026-12-02 17:02' })
  users.find(u => u.id === 'zhao').name = '赵小安贝'
  users.find(u => u.id === 'wang').name = '赵小安'
  advance(2 * MIN)
  expect(await scheduled.tick()).toMatchObject({ sent: 1 })
  expect(await messages.inbox(zhao)).toEqual([expect.objectContaining({ body: '给赵小安的' })])
  expect(await messages.inbox(wang)).toEqual([])
})

// 12-02 GPT 审查：到点按「编号或姓名」找人，原收件人停用后，名字恰好等于那串编号的在用同事会收到。到点只认编号。
test('a switched-off recipient never falls through to someone in use whose name is that id', async () => {
  const { scheduled, messages, notices, users, as, advance } = setup()
  const li = as('li', '李小明'), evil = as('evil', 'zhao')
  await scheduled.create(li, { to: '赵小安', body: '只给赵小安', sendAt: '2026-12-02 17:02' })
  users.find(u => u.id === 'zhao').disabled = true
  users.push({ id: 'evil', name: 'zhao' })
  advance(2 * MIN)
  expect(await scheduled.tick()).toMatchObject({ sent: 0, failed: 1 })
  expect(await messages.inbox(evil)).toEqual([])
  const [row] = await scheduled.list(li, { all: true })
  expect(row).toMatchObject({ status: 'failed' })
  expect(row.error).toMatch(/停用或不存在/)
  expect(notices).toEqual([expect.objectContaining({ to: 'li', info: false })])
})

test('a recipient still in use is not sent to while someone else in use is named exactly their id', async () => {
  const { scheduled, messages, notices, users, as, advance } = setup()
  const li = as('li', '李小明'), zhao = as('zhao', '赵小安'), evil = as('evil', 'zhao')
  await scheduled.create(li, { to: '赵小安', body: '只给赵小安', sendAt: '2026-12-02 17:02' })
  users.push({ id: 'evil', name: 'zhao' })
  advance(2 * MIN)
  expect(await scheduled.tick()).toMatchObject({ sent: 0, failed: 1 })
  expect(await messages.inbox(zhao)).toEqual([])
  expect(await messages.inbox(evil)).toEqual([])
  const [row] = await scheduled.list(li, { all: true })
  expect(row).toMatchObject({ status: 'failed' })
  expect(row.error).toMatch(/名字撞了/)
  expect(notices).toEqual([expect.objectContaining({ to: 'li', info: false })])
})
