import { expect, vi } from 'vitest'
import express from 'express'
import { once } from 'node:events'
import { registerGroupRoutes } from '../../server/groups.mjs'

export const heartbeatCases = [
  ['同群先后结束两个目标时等待响应标明正文所属的目标', async ({ goals, owner, gid }) => {
    const first = (await goals.read(owner, gid)).goal.id
    await goals.close(owner, gid, { outcome: 'done', summary: '第一份总结' })
    vi.setSystemTime(Date.now() + 1000)
    const { goal } = await goals.start(owner, gid, { title: '第二个目标', agent: 'claude', session: 'lead', requestId: 'second' })
    await goals.close(owner, gid, { outcome: 'done', summary: '第二份总结' })
    const result = await goals.wait(owner, gid, { agent: 'codex', session: 'old', peek: 1, after: 0, hold: 0 })
    expect(goal.id).not.toBe(first)
    expect(result.goal.id).toBe(goal.id)
    expect(result.events).toHaveLength(1)
    expect(result.events[0].text).toContain('第二份总结')
  }],
  ['B 的结束消息撤回后历史回退保留正文但不标目标编号', async ({ goals, groups, owner, gid }) => {
    const wait = after => goals.wait(owner, gid, { agent: 'codex', session: 'old', peek: 1, after, hold: 0 })
    await goals.close(owner, gid, { outcome: 'done', summary: '目标 A 的总结' })
    const a = await wait(0)
    vi.setSystemTime(Date.now() + 1000)
    const { goal } = await goals.start(owner, gid, { title: '目标 B', agent: 'claude', session: 'lead', requestId: 'second' })
    await goals.close(owner, gid, { outcome: 'done', summary: '目标 B 的总结' })
    const b = await wait(a.cursor)
    expect(b.goal.id).toBe(goal.id)
    const alreadyRead = await wait(b.cursor)
    await groups.mutate(owner, gid, b.events[0].messageId, 'recall')
    const historical = await wait(0)
    expect(historical.events.map(event => event.messageId)).toContain(a.events[0].messageId)
    expect(historical.goal).toEqual({ state: 'done' })
    expect(alreadyRead.goal).toEqual({ state: 'done' })
  }],
  ['查看目标只确认本人仍在席的 Codex 会话', async ({ goals, groups, owner, gid }) => {
    const app = express()
    registerGroupRoutes(app, '', groups, async () => owner, 'agent', goals)
    const server = app.listen(0, '127.0.0.1')
    try {
      await once(server, 'listening')
      const confirms = async session => {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/groups/${gid}/goal?seatSession=${session}`)
        expect(response.status).toBe(200)
        return (await response.json()).ownsCodexSeat
      }
      await goals.join(owner, gid, { agent: 'codex', session: 'old' })
      expect(await confirms('old')).toBe(true)
      await goals.join(owner, gid, { agent: 'codex', session: 'new', takeOver: true })
      expect(await confirms('old')).toBe(false)
      expect(await confirms('new')).toBe(true)
      await goals.leave(owner, gid, { agent: 'codex' })
      expect(await confirms('new')).toBe(false)
    } finally {
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    }
  }],
  ['在线席位仅允许显式接管，掉线后允许直接加入', async ({ goals, owner, gid }) => {
    const join = (session, extra = {}) => goals.join(owner, gid, { agent: 'codex', session, ...extra })
    await join('original')
    await join('original')
    await expect(join('fork')).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining('--take-over') })
    await join('fork', { takeOver: true })
    const previous = await goals.wait(owner, gid, { agent: 'codex', session: 'original', hold: 0 })
    expect(previous.replaced).toBe(true)
    vi.setSystemTime(Date.now() + 90_001)
    await expect(join('replacement')).resolves.toMatchObject({ seat: { agent: 'codex' } })
  }],
  ['Claude 首脑实际取到回报后有十五分钟处理宽限', async ({ groups, goals, owner, gid }) => {
    const joined = await goals.join(owner, gid, { agent: 'codex', session: 'worker' })
    const task = await groups.send(owner, gid, { kind: 'task', body: '请核对', fromAgent: 'claude',
      assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'assign' })
    await groups.mutate(owner, gid, task.message.id, 'state', { state: 'done', fromAgent: 'codex', requestId: 'report' })
    const wait = peek => goals.wait(owner, gid, { agent: 'claude', session: 'lead', hold: 0, after: joined.cursor, peek })
    const seat = async () => (await goals.read(owner, gid)).seats.find(s => s.agent === 'claude')
    await wait(1)
    vi.setSystemTime(Date.now() + 91_000)
    expect((await seat()).state).toBe('offline')
    expect((await wait(0)).events.some(e => e.type === 'report')).toBe(true)
    const taken = Date.now()
    vi.setSystemTime(taken + 15 * 60_000 - 1)
    expect((await seat()).state).not.toBe('offline')
    vi.setSystemTime(taken + 15 * 60_000)
    expect((await seat()).state).toBe('offline')
  }],
  ['连续五分钟没有心跳才通知，中途恢复重新计时', async ({ goals, groups, owner, gid }) => {
    await goals.join(owner, gid, { agent: 'codex', session: 'worker' })
    const offline = async () => {
      await goals.read(owner, gid)
      return (await groups.detail(owner, gid, { limit: 50 })).messages.filter(m => m.goalWhat === 'offline' && m.body.includes('codex'))
    }
    vi.setSystemTime(Date.now() + 299_999)
    expect(await offline()).toHaveLength(0)
    await goals.wait(owner, gid, { agent: 'codex', session: 'worker', hold: 0 })
    vi.setSystemTime(Date.now() + 120_000)
    const { goal } = await goals.read(owner, gid)
    const app = express()
    app.use(express.json())
    registerGroupRoutes(app, '', groups, async () => owner, 'agent', goals)
    const server = app.listen(0, '127.0.0.1')
    try {
      await once(server, 'listening')
      const url = `http://127.0.0.1:${server.address().port}/groups/${gid}/goal/seats/wake-failed`
      const report = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session: 'worker', goalId: goal.id }) })
      expect(report.status).toBe(200)
    } finally {
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    }
    vi.setSystemTime(Date.now() + 179_999)
    expect(await offline()).toHaveLength(0)
    vi.setSystemTime(Date.now() + 1)
    expect((await offline()).map(m => m.body)).toEqual([expect.stringContaining('三次叫醒后仍未取事')])
    expect(await offline()).toHaveLength(1)
  }],
  ['AG 干活不取事：发言和回报都刷新在线时间，半小时内显示在忙不报掉线', async ({ groups, goals, owner, gid }) => {
    const joined = await goals.join(owner, gid, { agent: 'antigravity', session: 'a1' })
    const task = await groups.send(owner, gid, { kind: 'task', body: '持续处理', fromAgent: 'claude',
      assignees: [{ id: owner.id, agent: 'antigravity' }], requestId: 'ag-work-task' })
    const taken = await goals.wait(owner, gid, { agent: 'antigravity', session: 'a1', after: joined.cursor, hold: 0, busy: 1 })
    expect(taken.events.some(event => event.messageId === task.message.id)).toBe(true)
    vi.setSystemTime(Date.now() + 7 * 60_000)
    expect((await goals.read(owner, gid)).seats.find(seat => seat.agent === 'antigravity').state).toBe('busy')
    expect((await groups.detail(owner, gid, { limit: 100 })).messages.filter(message => message.goalSeat?.agent === 'antigravity' && message.goalWhat === 'offline')).toHaveLength(0)
    const spokenAt = Date.now()
    await groups.send(owner, gid, { kind: 'message', body: '处理中', fromAgent: 'antigravity', requestId: 'ag-work-message' })
    expect(+new Date((await goals.read(owner, gid)).seats.find(seat => seat.agent === 'antigravity').seenAt)).toBe(spokenAt)
    vi.setSystemTime(Date.now() + 6 * 60_000)
    expect((await goals.read(owner, gid)).seats.find(seat => seat.agent === 'antigravity').state).toBe('busy')
    const reportedAt = Date.now()
    await groups.mutate(owner, gid, task.message.id, 'state', { state: 'done', note: '完成', fromAgent: 'antigravity', requestId: 'ag-work-report' })
    expect(+new Date((await goals.read(owner, gid)).seats.find(seat => seat.agent === 'antigravity').seenAt)).toBe(reportedAt)
    vi.setSystemTime(Date.now() + 2 * 60_000)
    expect((await goals.read(owner, gid)).seats.find(seat => seat.agent === 'antigravity').state).toBe('busy')
    await goals.tick()
    expect((await groups.detail(owner, gid, { limit: 100 })).messages.filter(message => message.goalSeat?.agent === 'antigravity' && message.goalWhat === 'offline')).toHaveLength(0)
    await goals.wait(owner, gid, { agent: 'antigravity', session: 'a1', after: taken.cursor, hold: 0, peek: 1, busy: 0 })
    expect((await goals.read(owner, gid)).seats.find(seat => seat.agent === 'antigravity')).toMatchObject({ state: 'standby', waiting: true })
  }],
  ['回初审意见（不是派活）时也算在干活', async ({ groups, goals, owner, gid }) => {
    const joined = await goals.join(owner, gid, { agent: 'antigravity', session: 'a1' })
    const question = await groups.send(owner, gid, { kind: 'message', body: '请看初稿', fromAgent: 'antigravity', mentions: [owner.id], requestId: 'ag-review-question' })
    const reply = await groups.send(owner, gid, { kind: 'message', body: '初审意见已回', fromAgent: 'claude', replyToId: question.message.id, requestId: 'ag-review-reply' })
    const result = await goals.wait(owner, gid, { agent: 'antigravity', session: 'a1', after: joined.cursor, hold: 0, busy: 1 })
    expect(result.events).toEqual(expect.arrayContaining([expect.objectContaining({ messageId: reply.message.id, type: 'answer' })]))
    vi.setSystemTime(Date.now() + 6 * 60_000)
    expect((await goals.read(owner, gid)).seats.find(seat => seat.agent === 'antigravity').state).toBe('busy')
    await goals.tick()
    expect((await groups.detail(owner, gid, { limit: 100 })).messages.filter(message => message.goalSeat?.agent === 'antigravity' && message.goalWhat === 'offline')).toHaveLength(0)
  }],
  ['等待中的席位断了心跳：90 秒标掉线，5 分钟才在群里报一次已掉线', async ({ groups, goals, owner, gid }) => {
    const joined = await goals.join(owner, gid, { agent: 'antigravity', session: 'a1' })
    await goals.wait(owner, gid, { agent: 'antigravity', session: 'a1', after: joined.cursor, peek: 1, busy: 0, hold: 0 })
    vi.setSystemTime(Date.now() + 91_000)
    expect((await goals.read(owner, gid)).seats.find(seat => seat.agent === 'antigravity')).toMatchObject({ state: 'offline', offlineReason: 'lost' })
    const offline = () => groups.detail(owner, gid, { limit: 100 }).then(detail => detail.messages.filter(message => message.goalSeat?.agent === 'antigravity' && message.goalWhat === 'offline'))
    expect(await offline()).toHaveLength(0)
    vi.setSystemTime(Date.now() + 5 * 60_000 - 91_001)
    await goals.read(owner, gid)
    expect(await offline()).toHaveLength(0)
    vi.setSystemTime(Date.now() + 1)
    await goals.read(owner, gid)
    expect(await offline()).toHaveLength(1)
    expect((await offline())[0]).toMatchObject({ body: `【目标】${owner.name} 的 antigravity 已掉线`, goalSeat: { userId: owner.id, agent: 'antigravity' }, offlineReason: 'lost' })
  }],
  ['掉线后一有动作立刻恢复，同一段掉线不再重复提醒', async ({ groups, goals, owner, gid }) => {
    const joined = await goals.join(owner, gid, { agent: 'antigravity', session: 'a1' })
    await goals.wait(owner, gid, { agent: 'antigravity', session: 'a1', after: joined.cursor, peek: 1, busy: 0, hold: 0 })
    vi.setSystemTime(Date.now() + 5 * 60_000 + 1)
    await goals.read(owner, gid)
    const offline = () => groups.detail(owner, gid, { limit: 100 }).then(detail => detail.messages.filter(message => message.goalSeat?.agent === 'antigravity' && message.goalWhat === 'offline'))
    expect(await offline()).toHaveLength(1)
    vi.setSystemTime(Date.now() + 1)
    await groups.send(owner, gid, { kind: 'message', body: '恢复处理', fromAgent: 'antigravity', requestId: 'ag-recover-message' })
    expect((await goals.read(owner, gid)).seats.find(seat => seat.agent === 'antigravity')).toMatchObject({ state: 'busy' })
    expect((await goals.read(owner, gid)).seats.find(seat => seat.agent === 'antigravity').offlineReason).toBeUndefined()
    await goals.read(owner, gid)
    await goals.tick()
    expect(await offline()).toHaveLength(1)
    vi.setSystemTime(Date.now() + 31 * 60_000)
    await goals.tick()
    expect(await offline()).toHaveLength(2)
    expect((await offline())[1].body).toContain('分钟没有动静')
  }],
  ['改计划刷新首脑席位', async ({ groups, goals, owner, gid }) => {
    await groups.goalTransaction(owner, gid, async ctx => {
      const seat = ctx.d.seats.find(row => row.agent === 'claude')
      seat.seen_at = new Date(Date.now() - 20 * 60_000)
      ctx.changed()
    })
    const before = (await goals.read(owner, gid)).seats.find(seat => seat.agent === 'claude')
    expect(before.state).toBe('offline')
    await goals.patch(owner, gid, { plan: '新计划' })
    expect((await goals.read(owner, gid)).seats.find(seat => seat.agent === 'claude')).toMatchObject({ state: 'busy' })
    expect(+new Date((await goals.read(owner, gid)).seats.find(seat => seat.agent === 'claude').seenAt)).toBe(Date.now())
  }],
  ['人在面板的操作和别的 Agent 的动作不刷新这个席位', async ({ groups, goals, owner, gid }) => {
    const joined = await goals.join(owner, gid, { agent: 'antigravity', session: 'a1' })
    await goals.wait(owner, gid, { agent: 'antigravity', session: 'a1', after: joined.cursor, peek: 1, busy: 0, hold: 0 })
    const before = (await goals.read(owner, gid)).seats.find(seat => seat.agent === 'antigravity')
    vi.setSystemTime(Date.now() + 2 * 60_000)
    await groups.send(owner, gid, { kind: 'message', body: '面板消息', requestId: 'human-message' }, 'human')
    await goals.join(owner, gid, { agent: 'codex', session: 'c1' })
    await groups.send(owner, gid, { kind: 'message', body: 'Codex 消息', fromAgent: 'codex', requestId: 'codex-message' })
    const after = (await goals.read(owner, gid)).seats.find(seat => seat.agent === 'antigravity')
    expect(+new Date(after.seenAt)).toBe(+new Date(before.seenAt))
    expect(after.state).toBe('offline')
  }],
]

// 贴表情和拍一拍只能对别人做，这几条要群里有第二个人。
export const pairCases = [
  ['贴表情和拍一拍也算席位动作', async ({ groups, goals, owner, other, gid }) => {
    const joined = await goals.join(other, gid, { agent: 'codex', session: 'o1' })
    await goals.wait(other, gid, { agent: 'codex', session: 'o1', after: joined.cursor, peek: 1, busy: 0, hold: 0 })
    const target = await groups.send(owner, gid, { kind: 'message', body: '首脑消息', fromAgent: 'claude', requestId: 'lead-message-for-react' })
    const seat = async () => (await goals.read(owner, gid)).seats.find(row => row.userId === other.id && row.agent === 'codex')
    vi.setSystemTime(Date.now() + 5 * 60_000 + 1)
    expect(await seat()).toMatchObject({ state: 'offline', offlineReason: 'lost' })
    const reactedAt = Date.now()
    await groups.react(other, gid, target.message.id, { emoji: '👍', fromAgent: 'codex' }, 'agent')
    expect(await seat()).toMatchObject({ state: 'busy' })
    expect(+new Date((await seat()).seenAt)).toBe(reactedAt)
    vi.setSystemTime(Date.now() + 31 * 60_000)
    expect(await seat()).toMatchObject({ state: 'offline', offlineReason: 'quiet' })
    const pattedAt = Date.now()
    await groups.pat(other, gid, { userId: owner.id, fromAgent: 'codex', requestId: 'pat-owner' }, 'agent')
    expect(await seat()).toMatchObject({ state: 'busy' })
    expect(+new Date((await seat()).seenAt)).toBe(pattedAt)
  }],
  ['人在面板上贴表情和拍一拍不刷新他 Agent 的席位', async ({ groups, goals, owner, other, gid }) => {
    const joined = await goals.join(other, gid, { agent: 'codex', session: 'o1' })
    await goals.wait(other, gid, { agent: 'codex', session: 'o1', after: joined.cursor, peek: 1, busy: 0, hold: 0 })
    const target = await groups.send(owner, gid, { kind: 'message', body: '首脑消息', fromAgent: 'claude', requestId: 'lead-message-for-human' })
    const seat = async () => (await goals.read(owner, gid)).seats.find(row => row.userId === other.id && row.agent === 'codex')
    const before = await seat()
    vi.setSystemTime(Date.now() + 5 * 60_000 + 1)
    await groups.react(other, gid, target.message.id, { emoji: '👍' }, 'human')
    await groups.pat(other, gid, { userId: owner.id, requestId: 'human-pat-owner' }, 'human')
    const after = await seat()
    expect(after).toMatchObject({ state: 'offline', offlineReason: 'lost' })
    expect(after.seenAt).toEqual(before.seenAt)
  }],
]

export async function checkPair(check, groups, goals, owner, other) {
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    const { group } = await groups.create(owner, { name: '两人值守', memberIds: [other.id] })
    await goals.start(owner, group.id, { title: '两人适配', agent: 'claude', session: 'lead', requestId: 'start', invite: [other.id] })
    await check({ groups, goals, owner, other, gid: group.id })
  } finally {
    vi.useRealTimers()
  }
}

export async function checkHeartbeat(check, groups, goals, owner) {
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    const { group } = await groups.create(owner, { name: '值守', memberIds: [] })
    await goals.start(owner, group.id, { title: '适配', agent: 'claude', session: 'lead', requestId: 'start' })
    await check({ groups, goals, owner, gid: group.id })
  } finally {
    vi.useRealTimers()
  }
}
