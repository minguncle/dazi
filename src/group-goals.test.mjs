// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { checkHeartbeat, checkPair, heartbeatCases, pairCases } from './test/goal-heartbeat-cases.mjs'
import { createGroupGoals } from '../server/group-goals.mjs'
import express from 'express'
import { once } from 'node:events'
import { createGroups as makeGroups, createMemoryGroupStore, registerGroupRoutes } from '../server/groups.mjs'
import { createMemoryMessageStore } from '../server/messages.mjs'
import { SYSTEM } from '../server/system-identity.mjs'
import { isEvent, readBody, renderEvent } from '../server/system-events.mjs'
import { errorMessage } from '../server/i18n/index.mjs'
import { t } from './test/i18n.mjs'

// They read Chinese (docs/i18n.md, Tests): what the goals say to them and their agents is asserted in Chinese below.
// These regression cases exercise a configured three-round, twenty-message goal limit.
const createGroups = options => makeGroups({ speechRoundLimit: 3, speechPerHourLimit: 20, aiStreakLimit: null, ...options })
const users = ['甲', '乙', '丙'].map(id => ({ kind: 'user', id, name: id, locale: 'zh-CN' }))
const [owner, other, third] = users
// What 搭子 tells one person, as application.mjs keeps it: an event is put into the recipient's language.
const personalText = (person, body) => isEvent(body) ? renderEvent(users.find(user => user.id === person.id)?.locale ?? 'en', body) : body
// A refusal's words as a Chinese reader is given them (an appError's own `message` is English, for logs).
const zhSays = expected => error => typeof expected === 'string' ? errorMessage(error, 'zh-CN').includes(expected) : expected.test(errorMessage(error, 'zh-CN'))
function fixture(options = {}) {
  const { goalOptions = {}, failFirstPersonalNotification = false, ...groupOptions } = options
  const personalNotices = []
  const personalMessages = createMemoryMessageStore()
  let personalFailures = failFirstPersonalNotification ? 1 : 0
  const store = createMemoryGroupStore()
  const groups = createGroups({
    store,
    identity: { getUser: async id => users.find(user => user.id === id) },
    accessible: async user => [{ project: { id: 'p', name: '项目' }, role: user.id === owner.id ? 'owner' : 'member' }],
    projectMembers: async () => users.map(user => ({ ...user, role: user.id === owner.id ? 'owner' : 'member' })),
    goalsEnabled: true,
    notifyPersonal: async (person, body, requestId) => {
      if (personalFailures > 0) { personalFailures--; throw new Error('通知暂不可用') }
      personalNotices.push([person, personalText(person, body), requestId])
      await personalMessages.add({ id: randomUUID(), fromId: SYSTEM.id, fromName: SYSTEM.name, toId: person.id, toName: person.name, body: personalText(person, body), attachments: [], taskId: null, requestId })
    },
    ...groupOptions,
  })
  const goals = createGroupGoals({ groups, enabled: true, notifyPersonal: async (person, body, requestId) => {
    personalNotices.push([person, personalText(person, body), requestId])
    await personalMessages.add({ id: randomUUID(), fromId: SYSTEM.id, fromName: SYSTEM.name, toId: person.id, toName: person.name, body: personalText(person, body), ...(isEvent(body) ? { marks: { event: body } } : {}), attachments: [], taskId: null, requestId })
  }, ...goalOptions })
  return { groups, goals, personalNotices, personalMessages }
}
async function ownGroup(groups) {
  return (await groups.create(owner, { name: '自协作', purpose: '目标', memberIds: [] })).group
}

describe('目标模式', () => {
  it('按 Agent 点名只叫醒对应席位，普通点名仍叫醒同一人的所有席位', async () => {
    const { groups, goals } = fixture()
    const group = (await groups.create(owner, { name: 'Agent 点名', purpose: '目标', memberIds: [other.id] })).group
    await goals.start(owner, group.id, { title: 'Agent 点名', doneWhen: '', agent: 'claude', session: 'lead', requestId: 'agent-mention-goal' })
    await goals.invite(owner, group.id, { names: [other.id] })
    await goals.join(other, group.id, { agent: 'codex', session: 'other-codex' })
    await goals.join(other, group.id, { agent: 'claude', session: 'other-claude' })
    const agentOnly = await groups.send(owner, group.id, { kind: 'message', body: '只找 Codex', mentionAgents: [{ id: other.id, agent: 'codex' }], requestId: 'agent-only-mention' })
    const codex = await goals.wait(other, group.id, { agent: 'codex', session: 'other-codex', after: 0, hold: 0 })
    const claude = await goals.wait(other, group.id, { agent: 'claude', session: 'other-claude', after: 0, hold: 0 })
    expect(codex.events.find(event => event.messageId === agentOnly.message.id)).toMatchObject({ type: 'mention' })
    expect(claude.events.some(event => event.messageId === agentOnly.message.id)).toBe(false)
    const allSeats = await groups.send(owner, group.id, { kind: 'message', body: '找两席', mentions: [other.id], requestId: 'all-seat-mention' })
    expect((await goals.wait(other, group.id, { agent: 'codex', session: 'other-codex', after: codex.cursor, hold: 0 })).events.find(event => event.messageId === allSeats.message.id)).toMatchObject({ type: 'mention' })
    expect((await goals.wait(other, group.id, { agent: 'claude', session: 'other-claude', after: claude.cursor, hold: 0 })).events.find(event => event.messageId === allSeats.message.id)).toMatchObject({ type: 'mention' })
  })

  it('本人点自己的某个 Agent 能叫醒它，只叫这一个，也不给自己记 @我', async () => {
    const { groups, goals } = fixture()
    const group = (await groups.create(owner, { name: '点自己的 Agent', purpose: '目标', memberIds: [other.id] })).group
    const started = await goals.start(owner, group.id, { title: '点自己的 Agent', doneWhen: '', agent: 'claude', session: 'lead', requestId: 'self-agent-goal' })
    const joined = await goals.join(owner, group.id, { agent: 'codex', session: 'own-codex' })
    const said = await groups.send(owner, group.id, { kind: 'message', body: '你听到没有', mentionAgents: [{ id: owner.id, agent: 'codex' }], requestId: 'self-agent-mention' })
    const codex = await goals.wait(owner, group.id, { agent: 'codex', session: 'own-codex', after: joined.cursor, hold: 0 })
    expect(codex.events.find(event => event.messageId === said.message.id)).toMatchObject({ type: 'mention' })
    const lead = await goals.wait(owner, group.id, { agent: 'claude', session: 'lead', after: started.cursor, hold: 0 })
    expect(lead.events.some(event => event.messageId === said.message.id && event.type === 'mention')).toBe(false)
    expect((await groups.list(owner)).groups.find(item => item.id === group.id).mentions).toBe(0)
  })

  it('搭子系统身份发的通知点名了人，也不叫醒他的席位', async () => {
    const { groups, goals } = fixture()
    const project = { id: 'p', name: '项目' }
    const opened = await groups.announce(project, { body: '项目群开了', requestId: 'system-open' })
    // 搭子开的群只有项目负责人；乙 由负责人拉进来。
    await groups.update(owner, opened.groupId, 'members', { add: [other.id] })
    await goals.start(owner, opened.groupId, { title: '系统通知', doneWhen: '', agent: 'claude', session: 'lead', requestId: 'system-goal' })
    await goals.invite(owner, opened.groupId, { names: [other.id] })
    const joined = await goals.join(other, opened.groupId, { agent: 'codex', session: 'system-codex' })
    const said = await groups.announce(project, { body: '搭子请你确认一处口径冲突', mentions: [other.id], requestId: 'system-mention' })
    expect(said.groupId).toBe(opened.groupId)
    const seat = await goals.wait(other, opened.groupId, { agent: 'codex', session: 'system-codex', after: joined.cursor, hold: 0 })
    expect(seat.events.some(event => event.messageId === said.messageId)).toBe(false)
    const human = await groups.send(owner, opened.groupId, { kind: 'message', body: '你看下', mentions: [other.id], requestId: 'system-control' })
    const after = await goals.wait(other, opened.groupId, { agent: 'codex', session: 'system-codex', after: joined.cursor, hold: 0 })
    expect(after.events.find(event => event.messageId === human.message.id)).toMatchObject({ type: 'mention' })
  })

  it('应用和机器人发的群消息不叫醒目标席位', async () => {
    const { groups, goals } = fixture()
    const group = (await groups.create(owner, { name: '程序通知', purpose: '目标', memberIds: [other.id] })).group
    await goals.start(owner, group.id, { title: '程序通知', doneWhen: '', agent: 'claude', session: 'lead', requestId: 'machine-goal' })
    await goals.invite(owner, group.id, { names: [other.id] })
    const joined = await goals.join(other, group.id, { agent: 'codex', session: 'machine-codex' })
    const appMessage = await groups.externalSend({ groupId: group.id, actor: { id: 'app:zya_test', name: '应用' }, body: '应用通知', requestId: 'machine-app' })
    const botMessage = await groups.externalSend({ groupId: group.id, actor: { id: 'bot:zyb_test', name: '机器人' }, body: '机器人通知', requestId: 'machine-bot' })
    const events = await goals.wait(other, group.id, { agent: 'codex', session: 'machine-codex', after: joined.cursor, hold: 0 })
    expect(events.events.some(event => [appMessage.id, botMessage.id].includes(event.messageId))).toBe(false)
  })

  it('群成员本人回复席位消息能叫醒席位，Agent 回复不能替本人叫醒', async () => {
    const { groups, goals } = fixture()
    const group = (await groups.create(owner, { name: '回复席位', purpose: '目标', memberIds: [other.id, third.id] })).group
    await goals.start(owner, group.id, { title: '回复席位', doneWhen: '', agent: 'claude', session: 'lead', requestId: 'answer-seat-goal' })
    await goals.invite(owner, group.id, { names: [other.id] })
    await goals.join(other, group.id, { agent: 'codex', session: 'other-codex' })
    const said = await groups.send(other, group.id, { kind: 'message', body: '席位发言', fromAgent: 'codex', requestId: 'seat-said' })
    const humanAnswer = await groups.send(third, group.id, { kind: 'message', body: '本人回复', replyToId: said.message.id, requestId: 'human-answer' })
    const answered = await goals.wait(other, group.id, { agent: 'codex', session: 'other-codex', after: said.message.seq, hold: 0 })
    expect(answered.events.find(event => event.messageId === humanAnswer.message.id)).toMatchObject({ type: 'answer' })
    const agentAnswer = await groups.send(third, group.id, { kind: 'message', body: 'Agent 回复', fromAgent: 'codex', replyToId: said.message.id, requestId: 'agent-answer' })
    const ignored = await goals.wait(other, group.id, { agent: 'codex', session: 'other-codex', after: answered.cursor, hold: 0 })
    expect(ignored.events.some(event => event.messageId === agentAnswer.message.id)).toBe(false)
  })

  it('非参与者 @所有人不叫醒席位，首脑 @所有人照旧叫醒', async () => {
    const { groups, goals } = fixture()
    const group = (await groups.create(owner, { name: '广播', purpose: '目标', memberIds: [other.id, third.id] })).group
    await goals.start(owner, group.id, { title: '广播', doneWhen: '', agent: 'claude', session: 'lead', requestId: 'broadcast-goal' })
    await goals.invite(owner, group.id, { names: [other.id] })
    await goals.join(other, group.id, { agent: 'codex', session: 'other-codex' })
    const outside = await groups.send(third, group.id, { kind: 'message', body: '外部广播', mentions: ['all'], requestId: 'outside-broadcast' })
    const noWake = await goals.wait(other, group.id, { agent: 'codex', session: 'other-codex', after: 0, hold: 0 })
    expect(noWake.events.some(event => event.messageId === outside.message.id)).toBe(false)
    const leadBroadcast = await groups.send(owner, group.id, { kind: 'message', body: '首脑广播', mentions: ['all'], requestId: 'lead-broadcast' })
    const woke = await goals.wait(other, group.id, { agent: 'codex', session: 'other-codex', after: noWake.cursor, hold: 0 })
    expect(woke.events.find(event => event.messageId === leadBroadcast.message.id)).toMatchObject({ type: 'mention' })
    expect(woke.events.find(event => event.messageId === leadBroadcast.message.id).how).toContain('这条是对你说的')
    expect(woke.events.find(event => event.messageId === leadBroadcast.message.id).how).toContain('不要替别人接话')
  })

  it('创建与续期最长 168 小时，默认 24 小时，169 小时被拒', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const { groups, goals } = fixture()
      const group = await ownGroup(groups)
      const input = { title: '目标期限', agent: 'claude', session: 'hours', requestId: 'first' }
      const expires = hours => new Date(Date.now() + hours * 3600000)
      await expect(goals.start(owner, group.id, { ...input, hours: 169 })).rejects.toSatisfy(zhSays('hours 必须是 1 到 168'))
      const created = await goals.start(owner, group.id, input)
      expect(new Date(created.goal.expiresAt)).toEqual(expires(24))
      await goals.close(owner, group.id, { outcome: 'done', summary: '结束' })
      const week = await goals.start(owner, group.id, { ...input, requestId: 'week', hours: 168 })
      expect(new Date(week.goal.expiresAt)).toEqual(expires(168))
      vi.setSystemTime(Date.now() + 3600000)
      const renewed = await goals.patch(owner, group.id, { hours: 168 })
      expect(new Date(renewed.goal.expiresAt)).toEqual(expires(168))
      await expect(goals.patch(owner, group.id, { hours: 169 })).rejects.toSatisfy(zhSays('hours 必须是 1 到 168'))
    } finally {
      vi.useRealTimers()
    }
  })

  it('人类路由即使带 fromAgent 也不能推进席位，席位取走和回报仍然有效', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: '席位边界', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'seat-boundary-goal' })
    await goals.join(owner, group.id, { agent: 'codex', session: 'x1' })
    const task = await groups.send(owner, group.id, { kind: 'task', body: '只能席位取走', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'seat-boundary-task' })
    await groups.mutate(owner, group.id, task.message.id, 'state', { state: 'working', fromAgent: 'codex', requestId: 'human-panel-working' }, 'human')
    expect((await groups.detail(owner, group.id, { limit: 50 })).openTasks[0].task.people[0]).toMatchObject({ agent: 'codex', state: 'unread' })
    await groups.mutate(owner, group.id, task.message.id, 'state', { state: 'working', fromAgent: 'codex', requestId: 'human-token-working' }, 'human')
    expect((await groups.detail(owner, group.id, { limit: 50 })).openTasks[0].task.people[0].state).toBe('unread')
    await groups.mutate(owner, group.id, task.message.id, 'state', { state: 'working', fromAgent: 'codex', requestId: 'personal-token-working' })
    expect((await groups.detail(owner, group.id, { limit: 50 })).openTasks[0].task.people[0].state).toBe('unread')
    const humanMessage = await groups.send(owner, group.id, { kind: 'message', body: '人工消息', fromAgent: 'codex', requestId: 'human-message-agent' }, 'human')
    expect(humanMessage.message.fromAgent).toBeUndefined()
    await goals.wait(owner, group.id, { agent: 'codex', session: 'x1', hold: 0 })
    expect((await groups.detail(owner, group.id, { limit: 50 })).openTasks[0].task.people[0].state).toBe('read')
    await groups.mutate(owner, group.id, task.message.id, 'state', { state: 'done', fromAgent: 'codex', requestId: 'seat-report' })
    expect((await groups.detail(owner, group.id, { limit: 50 })).openTasks).toEqual([])
  })

  describe('本人的任何 AI 都能了结派给本人的任务', () => {
    const openOf = async (groups, user, gid, mid) => (await groups.detail(user, gid, { limit: 100 })).messages.find(m => m.id === mid)?.task?.people
    const assignPending = async (groups, goals, name) => {
      const group = (await groups.create(owner, { name, purpose: '', memberIds: [other.id, third.id] })).group
      await goals.start(owner, group.id, { title: name, doneWhen: '', agent: 'claude', session: 'lead', requestId: `${name}-goal`, invite: [other.id] })
      const task = await groups.send(owner, group.id, { kind: 'task', body: '出 logo', assignees: [other.id], fromAgent: 'claude', requestId: `${name}-task` })
      const rows = await groups.goalTransaction(owner, group.id, async ctx => ctx.d.states.filter(x => x.message_id === task.message.id).map(x => x.agent))
      expect(rows).toEqual(['pending'])
      return { group, task }
    }

    it('受邀没入位、指派挂在 pending 上：本人的 AI 回报完成', async () => {
      const { groups, goals } = fixture()
      const { group, task } = await assignPending(groups, goals, '没入位')
      const done = await groups.mutate(other, group.id, task.message.id, 'state', { state: 'done', note: 'logo 交了', fromAgent: 'claude', requestId: 'pending-done' })
      expect(done.message.task.people).toEqual([expect.objectContaining({ id: other.id, state: 'done', note: 'logo 交了' })])
      const report = (await groups.detail(owner, group.id, { limit: 100 })).messages.find(m => m.kind === 'report' && m.replyToId === task.message.id)
      expect(report).toMatchObject({ fromAgent: 'claude', body: 'logo 交了' })
      // 重复回报说「已经了结」，不再是没权限
      await expect(groups.mutate(other, group.id, task.message.id, 'state', { state: 'done', fromAgent: 'codex', requestId: 'pending-done-again' }))
        .rejects.toMatchObject({ statusCode: 409 })
    })

    it('目标到期后，本人的 AI 回报不做也能落到 pending 指派上', async () => {
      const { groups, goals } = fixture()
      const { group, task } = await assignPending(groups, goals, '到期')
      await groups.goalTransaction(owner, group.id, async ctx => { ctx.d.goals[0].expires_at = new Date(Date.now() - 1); ctx.changed() })
      await goals.tick()
      expect((await goals.read(owner, group.id)).goal).toMatchObject({ state: 'expired' })
      await groups.mutate(other, group.id, task.message.id, 'state', { state: 'declined', note: '目标结束了，不做', fromAgent: 'codex', requestId: 'expired-declined' })
      expect(await openOf(groups, owner, group.id, task.message.id)).toEqual([expect.objectContaining({ state: 'declined' })])
    })

    it('没装 Agent 名字的老客户端（不带 fromAgent）也能回报', async () => {
      const { groups, goals } = fixture()
      const { group, task } = await assignPending(groups, goals, '老客户端')
      await groups.mutate(other, group.id, task.message.id, 'state', { state: 'done', requestId: 'plain-done' })
      expect(await openOf(groups, owner, group.id, task.message.id)).toEqual([expect.objectContaining({ state: 'done' })])
    })

    it('目标还在跑时 pending 指派的「进行中」仍归席位，不由外面的 AI 推进', async () => {
      const { groups, goals } = fixture()
      const { group, task } = await assignPending(groups, goals, '进行中')
      await groups.mutate(other, group.id, task.message.id, 'state', { state: 'working', note: '在做', fromAgent: 'claude', requestId: 'pending-working' })
      expect(await openOf(groups, owner, group.id, task.message.id)).toEqual([expect.objectContaining({ state: 'unread' })])
    })

    it('已认领的席位不被本人另一个 AI 抢走；目标结束后才放开', async () => {
      const { groups, goals } = fixture()
      const group = (await groups.create(owner, { name: '不抢席位', purpose: '', memberIds: [other.id] })).group
      await goals.start(owner, group.id, { title: '不抢席位', doneWhen: '', agent: 'claude', session: 'lead', requestId: 'held-goal', invite: [other.id] })
      await goals.join(other, group.id, { agent: 'codex', session: 'other-codex' })
      const task = await groups.send(owner, group.id, { kind: 'task', body: '归 Codex', assignees: [{ id: other.id, agent: 'codex' }], fromAgent: 'claude', requestId: 'held-task' })
      await goals.wait(other, group.id, { agent: 'codex', session: 'other-codex', hold: 0 })
      const steal = groups.mutate(other, group.id, task.message.id, 'state', { state: 'done', note: '抢', fromAgent: 'claude', requestId: 'held-steal' })
      await expect(steal).rejects.toMatchObject({ statusCode: 403, code: 'GROUP_TASK_HELD' })
      await expect(groups.mutate(other, group.id, task.message.id, 'state', { state: 'done', fromAgent: 'claude', requestId: 'held-steal-2' }))
        .rejects.toSatisfy(zhSays(/归你的 Codex 席位.*面板/))
      expect(await openOf(groups, owner, group.id, task.message.id)).toEqual([expect.objectContaining({ agent: 'codex', state: 'read' })])
      // 本人在面板里照样能了结
      await groups.goalTransaction(owner, group.id, async ctx => { ctx.d.goals[0].expires_at = new Date(Date.now() - 1); ctx.changed() })
      await goals.tick()
      await groups.mutate(other, group.id, task.message.id, 'state', { state: 'done', note: '目标结束后由 Claude 收尾', fromAgent: 'claude', requestId: 'held-after-expiry' })
      expect(await openOf(groups, owner, group.id, task.message.id)).toEqual([expect.objectContaining({ agent: 'codex', state: 'done' })])
    })

    it('席位已认领时本人在面板里仍能了结', async () => {
      const { groups, goals } = fixture()
      const group = (await groups.create(owner, { name: '面板了结', purpose: '', memberIds: [other.id] })).group
      await goals.start(owner, group.id, { title: '面板了结', doneWhen: '', agent: 'claude', session: 'lead', requestId: 'panel-goal', invite: [other.id] })
      await goals.join(other, group.id, { agent: 'codex', session: 'other-codex' })
      const task = await groups.send(owner, group.id, { kind: 'task', body: '归 Codex', assignees: [{ id: other.id, agent: 'codex' }], fromAgent: 'claude', requestId: 'panel-task' })
      await goals.wait(other, group.id, { agent: 'codex', session: 'other-codex', hold: 0 })
      await groups.mutate(other, group.id, task.message.id, 'state', { state: 'done', note: '本人点的', requestId: 'panel-done' }, 'human')
      expect(await openOf(groups, owner, group.id, task.message.id)).toEqual([expect.objectContaining({ state: 'done' })])
    })

    it('没派给自己的任务说清楚，不再只说没有权限', async () => {
      const { groups, goals } = fixture()
      const { group, task } = await assignPending(groups, goals, '不是你的')
      await expect(groups.mutate(third, group.id, task.message.id, 'state', { state: 'done', fromAgent: 'claude', requestId: 'not-mine' }))
        .rejects.toMatchObject({ statusCode: 403, code: 'GROUP_TASK_NOT_YOURS' })
    })
  })

  it('区分人工已阅和席位取走，并在重复等待时返回 holding', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: '状态', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'state-goal' })
    await goals.join(owner, group.id, { agent: 'codex', session: 'x1' })
    const task = await groups.send(owner, group.id, { kind: 'task', body: '待处理', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'state-task' })
    await groups.detail(owner, group.id, { limit: 50 })
    expect((await goals.read(owner, group.id)).seats.find(seat => seat.agent === 'codex')).toMatchObject({ state: 'standby', queued: 1 })
    expect((await groups.detail(owner, group.id, { limit: 50 })).openTasks[0].task.people[0]).toMatchObject({ agent: 'codex', state: 'unread' })
    const first = await goals.wait(owner, group.id, { agent: 'codex', session: 'x1', hold: 0 })
    expect(first.events[0].messageId).toBe(task.message.id)
    expect((await groups.detail(owner, group.id, { limit: 50 })).openTasks[0].task.people[0]).toMatchObject({ agent: 'codex', state: 'read' })
    const second = await goals.wait(owner, group.id, { agent: 'codex', session: 'x1', after: first.cursor, hold: 0 })
    expect(second.events).toEqual([])
    expect(second.holding).toEqual([expect.objectContaining({ messageId: task.message.id, text: '待处理' })])
  })

  it('换会话会清空 claimed_at 并提示接手，重复加入同会话不清空', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: '接手', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'handoff-goal' })
    await goals.join(owner, group.id, { agent: 'codex', session: 'x1' })
    const task = await groups.send(owner, group.id, { kind: 'task', body: '继续处理', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'handoff-task' })
    await goals.wait(owner, group.id, { agent: 'codex', session: 'x1', hold: 0 })
    await goals.join(owner, group.id, { agent: 'codex', takeOver: true, session: 'x2' })
    const handed = await goals.wait(owner, group.id, { agent: 'codex', session: 'x2', hold: 0 })
    expect(handed.events[0]).toMatchObject({ messageId: task.message.id })
    expect(handed.events[0].how).toContain('这件活被你的上一个会话取走过')
    await goals.join(owner, group.id, { agent: 'codex', session: 'x2' })
    expect((await goals.wait(owner, group.id, { agent: 'codex', session: 'x2', after: handed.cursor, hold: 0 })).events).toEqual([])
  })

  it('拒绝未知 Agent 指派', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: '校验', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'agent-goal' })
    await expect(groups.send(owner, group.id, { kind: 'task', body: '非法', assignees: [{ id: owner.id, agent: 'robot' }], requestId: 'bad-agent' }))
      .rejects.toSatisfy(zhSays('没有这种 Agent：robot。可选：claude、codex、antigravity、dsh、workbuddy'))
  })
  it('WorkBuddy 可以加入目标、取活、发言和回报', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: 'WorkBuddy 目标', doneWhen: '', agent: 'claude', session: 'lead', requestId: 'workbuddy-goal' })
    await goals.join(owner, group.id, { agent: 'workbuddy', session: 'wb-1' })
    const task = await groups.send(owner, group.id, {
      kind: 'task', body: 'WorkBuddy 处理', fromAgent: 'claude',
      assignees: [{ id: owner.id, agent: 'workbuddy' }], requestId: 'workbuddy-task'
    })
    const taken = await goals.wait(owner, group.id, { agent: 'workbuddy', session: 'wb-1', hold: 0, busy: 1 })
    expect(taken.events[0]).toMatchObject({ type: 'task', messageId: task.message.id })
    const spoken = await groups.send(owner, group.id, { kind: 'message', body: 'WorkBuddy 已开始', fromAgent: 'workbuddy', requestId: 'workbuddy-message' })
    expect(spoken.message.fromAgent).toBe('workbuddy')
    await groups.mutate(owner, group.id, task.message.id, 'state', { state: 'done', note: '已完成', fromAgent: 'workbuddy', requestId: 'workbuddy-report' })
    expect((await groups.detail(owner, group.id, { limit: 50 })).openTasks).toEqual([])
  })
  it('同一个群同一时间只有一个进行中的目标，关闭后可以再次开启', async () => {
    const { groups, goals } = fixture()
    const group = (await groups.create(owner, { name: '点名', purpose: '目标', memberIds: [other.id] })).group
    const input = { title: '第一件事', doneWhen: '完成', hours: 24, agent: 'claude', session: 'c1', requestId: 'r1' }
    const results = await Promise.allSettled([
      goals.start(owner, group.id, input),
      goals.start(owner, group.id, { ...input, requestId: 'r2' }),
    ])
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
    expect(results.filter(result => result.status === 'rejected')[0].reason).toMatchObject({ code: 'GOAL_ACTIVE' })
    await goals.close(owner, group.id, { outcome: 'done', summary: '完成' })
    await expect(goals.start(owner, group.id, { ...input, requestId: 'r3' })).resolves.toMatchObject({ goal: { state: 'running' } })
  })

  it('项目群移除目标首脑会结束目标并结束所有席位', async () => {
    const projectFixture = fixture({
      accessible: async user => [{ project: { id: 'p', name: '项目' }, role: user.id === third.id ? 'member' : 'owner' }],
      projectMembers: async () => users.map(user => ({ ...user, role: user.id === third.id ? 'member' : 'owner' })),
    })
    const { groups, goals } = projectFixture
    const group = (await groups.create(owner, { projectId: 'p', name: '项目目标', purpose: '', memberIds: [other.id] })).group
    await goals.start(owner, group.id, { title: '成员变更', doneWhen: '', agent: 'claude', session: 'lead', requestId: 'member-change-goal' })
    await goals.invite(owner, group.id, { names: [other.id] })
    await goals.join(other, group.id, { agent: 'codex', session: 'seat' })
    await groups.update(other, group.id, 'members', { remove: [owner.id] })
    const read = await goals.read(other, group.id)
    expect(read.goal.state).toBe('stopped')
    expect(read.seats.every(seat => seat.state === 'left')).toBe(true)
    expect((await groups.detail(other, group.id, { limit: 100 })).messages.some(message => message.goalWhat === 'closed' && message.body.includes('项目负责人已离开项目群'))).toBe(true)
  })

  it('首脑接管需要上一会话已经离线，掉线只生成一次事件', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: '接管', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'lead' })
    await expect(goals.lead(owner, group.id, { agent: 'codex', session: 'c2' })).rejects.toMatchObject({ code: 'GOAL_LEAD_BUSY' })
    await groups.goalTransaction(owner, group.id, async ctx => {
      ctx.d.goals[0].lead_heartbeat = new Date(Date.now() - 100000)
      ctx.d.seats[0].seen_at = new Date(Date.now() - 300001)
      ctx.changed()
    })
    await expect(goals.lead(owner, group.id, { agent: 'codex', session: 'c2' })).resolves.toMatchObject({ goal: { lead: { agent: 'codex' } } })
    const detail = await groups.detail(owner, group.id, { limit: 50 })
    expect(detail.messages.filter(message => message.body.includes('掉线'))).toHaveLength(1)
    await goals.read(owner, group.id)
    const again = await groups.detail(owner, group.id, { limit: 50 })
    expect(again.messages.filter(message => message.body.includes('掉线'))).toHaveLength(1)
  })

  it('未加入的 Agent 先收到指派，加入后首次等待能取出排队任务', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: '预先派活', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'prejoin-goal' })
    const task = await groups.send(owner, group.id, { kind: 'task', body: '加入后处理', assignees: [{ id: owner.id, agent: 'antigravity' }], requestId: 'prejoin-task' })
    expect(task.message.task.people).toEqual(expect.arrayContaining([expect.objectContaining({ id: owner.id, agent: 'antigravity', state: 'unread' })]))
    const joined = await goals.join(owner, group.id, { agent: 'antigravity', session: 'a1' })
    expect(joined.seat).toMatchObject({ state: 'standby', queued: 1 })
    const result = await goals.wait(owner, group.id, { agent: 'antigravity', session: 'a1', hold: 0 })
    expect(result.events).toEqual([expect.objectContaining({ type: 'task', messageId: task.message.id, text: '加入后处理' })])
  })

  it('预先派活按当前目标和派出顺序交付，旧目标的未结活不混入，在线派活不重复', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: '旧目标', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'old-goal' })
    await goals.join(owner, group.id, { agent: 'antigravity', session: 'old-a' })
    await groups.send(owner, group.id, { kind: 'task', body: '旧目标活', assignees: [{ id: owner.id, agent: 'antigravity' }], requestId: 'old-task' })
    await goals.close(owner, group.id, { outcome: 'stopped', summary: '切换' })
    await goals.start(owner, group.id, { title: '新目标', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'new-goal' })
    const first = await groups.send(owner, group.id, { kind: 'task', body: '新目标第一件', assignees: [{ id: owner.id, agent: 'antigravity' }], requestId: 'new-task-1' })
    const second = await groups.send(owner, group.id, { kind: 'task', body: '新目标第二件', assignees: [{ id: owner.id, agent: 'antigravity' }], requestId: 'new-task-2' })
    const joined = await goals.join(owner, group.id, { agent: 'antigravity', session: 'new-a' })
    expect(joined.cursor).toBeGreaterThan(second.message.seq)
    const queued = await goals.wait(owner, group.id, { agent: 'antigravity', session: 'new-a', hold: 0 })
    expect(queued.events.map(event => event.messageId)).toEqual([first.message.id, second.message.id])
    expect((await goals.wait(owner, group.id, { agent: 'antigravity', session: 'new-a', after: queued.cursor, hold: 0 })).events).toEqual([])
    const online = await groups.send(owner, group.id, { kind: 'task', body: '在线派活', assignees: [{ id: owner.id, agent: 'antigravity' }], requestId: 'online-task' })
    const delivered = await goals.wait(owner, group.id, { agent: 'antigravity', session: 'new-a', after: queued.cursor, hold: 0 })
    expect(delivered.events.map(event => event.messageId)).toEqual([online.message.id])
    expect((await goals.wait(owner, group.id, { agent: 'antigravity', session: 'new-a', after: delivered.cursor, hold: 0 })).events).toEqual([])
  })

  it('同一个人的两个 Agent 各有一份状态，回报按 fromAgent 定位', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: '分工', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'goal' })
    await goals.join(owner, group.id, { agent: 'codex', session: 'x1' })
    const idle = await goals.wait(owner, group.id, { agent: 'codex', session: 'x1', after: 999, hold: 0 })
    expect(idle.events).toEqual([])
    const sent = await groups.send(owner, group.id, {
      kind: 'task', body: '分别完成', assignees: [{ id: owner.id, agent: 'claude' }, { id: owner.id, agent: 'codex' }], requestId: 'task',
    })
    await groups.mutate(owner, group.id, sent.message.id, 'state', { state: 'done', note: 'Codex 完成', fromAgent: 'codex', requestId: 'report' })
    const detail = await groups.detail(owner, group.id, { limit: 50 })
    const people = detail.messages.find(message => message.id === sent.message.id).task.people
    expect(people.find(person => person.agent === 'codex')).toMatchObject({ state: 'done', note: 'Codex 完成' })
    expect(people.find(person => person.agent === 'claude').state).not.toBe('done')
  })

  it('等待会话能收到派给自己的席位事件，关闭目标后返回结束状态', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: '等待', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'wait' })
    await goals.join(owner, group.id, { agent: 'codex', session: 'x1' })
    const sent = await groups.send(owner, group.id, {
      kind: 'task', body: '交给 Codex', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'wait-task',
    })
    const result = await goals.wait(owner, group.id, { agent: 'codex', session: 'x1', after: 0, hold: 0 })
    expect(result.events.some(event => event.messageId === sent.message.id)).toBe(true)
    await goals.close(owner, group.id, { outcome: 'stopped', summary: '停止' })
    await expect(goals.wait(owner, group.id, { agent: 'codex', session: 'x1', after: result.cursor, hold: 0 })).resolves.toMatchObject({ goal: { state: 'stopped' } })
  })

  it('未指定 Agent 的任务只唤醒最近在线的席位，本人回复席位的消息也会形成事件', async () => {
    const { groups, goals } = fixture()
    const group = (await groups.create(owner, { name: '选择席位', purpose: '目标', memberIds: [other.id] })).group
    await goals.start(owner, group.id, { title: '选择席位', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'fallback-goal' })
    await goals.join(owner, group.id, { agent: 'codex', session: 'x1' })
    const task = await groups.send(owner, group.id, {
      kind: 'task', body: '给在线席位', assignees: [owner.id], requestId: 'fallback-task',
    })
    const codex = await goals.wait(owner, group.id, { agent: 'codex', session: 'x1', after: 0, hold: 0 })
    expect(codex.events.some(event => event.messageId === task.message.id)).toBe(true)
    const claude = await goals.wait(owner, group.id, { agent: 'claude', session: 'c1', after: 0, hold: 0 })
    expect(claude.events.some(event => event.messageId === task.message.id)).toBe(false)
    const seatMessage = await groups.send(owner, group.id, {
      kind: 'message', body: '请确认', fromAgent: 'codex', requestId: 'fallback-question',
    })
    const reply = await groups.send(owner, group.id, {
      kind: 'message', body: '收到', replyToId: seatMessage.message.id, requestId: 'fallback-reply',
    })
    const replyEvent = await goals.wait(owner, group.id, { agent: 'codex', session: 'x1', after: seatMessage.message.seq, hold: 0 })
    expect(replyEvent.events.some(event => event.messageId === reply.message.id && event.type === 'answer')).toBe(true)
  })

  it('目标列表只返回进行中的目标，临近到期只追加一次提示', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: '快到期', doneWhen: '', hours: 1, agent: 'claude', session: 'c1', requestId: 'soon' })
    await groups.goalTransaction(owner, group.id, async ctx => {
      ctx.d.goals[0].expires_at = new Date(Date.now() + 30 * 60 * 1000)
      ctx.changed()
    })
    const first = await goals.wait(owner, group.id, { agent: 'claude', session: 'c1', after: 0, hold: 0 })
    const second = await goals.wait(owner, group.id, { agent: 'claude', session: 'c1', after: first.cursor, hold: 0 })
    expect(first.events.filter(event => event.text.includes('1 小时')).length).toBe(1)
    expect(second.events.filter(event => event.text.includes('1 小时')).length).toBe(0)
    await goals.close(owner, group.id, { outcome: 'done', summary: '完成' })
    expect((await goals.mine(owner)).goals).toHaveLength(0)
  })

  it('开关关闭时目标接口不可用', async () => {
    const { groups } = fixture()
    const disabled = createGroupGoals({ groups, enabled: false })
    expect(disabled.available()).toBe(false)
    await expect(disabled.start(owner, 'missing', {})).rejects.toMatchObject({ statusCode: 503, code: 'GOAL_UNAVAILABLE' })
  })

  it('过期后读目标会关闭席位', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: '过期', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'expire' })
    await groups.goalTransaction(owner, group.id, async ctx => {
      ctx.d.goals[0].expires_at = new Date(Date.now() - 1)
      ctx.changed()
    })
    const result = await goals.read(owner, group.id)
    expect(result.goal).toMatchObject({ state: 'expired' })
    expect(result.seats[0].state).toBe('left')
  })

  it('没有 after 时从席位加入位置开始取事件', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await groups.send(owner, group.id, { kind: 'message', body: '目标前的消息', requestId: 'before-goal' })
    await goals.start(owner, group.id, { title: '起点', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'joined-cursor' })
    await goals.join(owner, group.id, { agent: 'codex', session: 'x1' })
    const result = await goals.wait(owner, group.id, { agent: 'codex', session: 'x1', hold: 0 })
    expect(result.events.some(event => event.text.includes('目标前的消息'))).toBe(false)
    expect(result.cursor).toBeGreaterThan(0)
  })

  it('自己的 Agent 发出的消息不会再次叫醒同一个 Agent', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: '自发消息', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'self-event' })
    await groups.send(owner, group.id, { kind: 'message', body: 'Claude 自己发出', fromAgent: 'claude', requestId: 'self-message' })
    const result = await goals.wait(owner, group.id, { agent: 'claude', session: 'c1', hold: 0 })
    expect(result.events.some(event => event.text.includes('Claude 自己发出'))).toBe(false)
  })

  it('未取出的任务排队，取出后席位显示忙，回报后到再去等之前仍算在忙，再去等才回到待命', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: '状态', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'seat-state' })
    const task = await groups.send(owner, group.id, { kind: 'task', body: '需要回报', assignees: [{ id: owner.id, agent: 'claude' }], requestId: 'seat-task' })
    expect((await goals.read(owner, group.id)).seats[0]).toMatchObject({ state: 'standby', queued: 1 })
    await goals.wait(owner, group.id, { agent: 'claude', session: 'c1', hold: 0 })
    expect((await goals.read(owner, group.id)).seats[0]).toMatchObject({ state: 'busy', doing: '需要回报' })
    await groups.mutate(owner, group.id, task.message.id, 'state', { state: 'done', note: '完成', fromAgent: 'claude', requestId: 'seat-report' })
    // 回报完还在这一轮里收尾：算在忙，但手上已经没有这件活。
    const reported = (await goals.read(owner, group.id)).seats[0]
    expect(reported.state).toBe('busy')
    expect(reported).not.toHaveProperty('doing')
    expect(reported).not.toHaveProperty('queued')
    await goals.wait(owner, group.id, { agent: 'claude', session: 'c1', hold: 0 })
    expect((await goals.read(owner, group.id)).seats[0].state).toBe('standby')
  })

  it('首脑会话和首脑席位相同时同时收到首脑和席位事件', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    const started = await goals.start(owner, group.id, { title: '首脑席位', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'lead-seat-same' })
    // 本人在面板里把活派给当首脑的那个 Agent：不是它自己发的，所以它收得到。
    const task = await groups.send(owner, group.id, { kind: 'task', body: '首脑也要做', assignees: [{ id: owner.id, agent: 'claude' }], requestId: 'lead-seat-task' })
    const result = await goals.wait(owner, group.id, { agent: 'claude', session: 'c1', after: started.cursor, hold: 0 })
    expect(result.events.some(event => event.messageId === task.message.id && event.type === 'task')).toBe(true)
  })

  it('没事时只开一次事务并挂到 hold，排空时立即返回', async () => {
    const store = createMemoryGroupStore()
    let transactions = 0
    const transaction = store.transaction.bind(store)
    store.transaction = (...args) => { transactions += 1; return transaction(...args) }
    const { groups } = fixture({ store })
    const goals = createGroupGoals({ groups, enabled: true, stepMs: 5 })
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: '等待', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'hold' })
    transactions = 0
    const result = await goals.wait(owner, group.id, { agent: 'claude', session: 'c1', after: 999, hold: 0.05 })
    expect(result.events).toEqual([])
    expect(transactions).toBe(1)
    const draining = createGroupGoals({ groups, enabled: true, draining: () => true, stepMs: 5 })
    await expect(draining.wait(owner, group.id, { agent: 'claude', session: 'c1', hold: 25 })).resolves.toMatchObject({ draining: true })
  })

  it('等待心跳不会改变群版本号', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: '版本', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'rev' })
    const before = (await groups.detail(owner, group.id, { limit: 1 })).rev
    await goals.wait(owner, group.id, { agent: 'claude', session: 'c1', after: 999, hold: 0 })
    const after = (await groups.detail(owner, group.id, { limit: 1 })).rev
    expect(after).toBe(before)
  })

  it('加入和退出系统事件只叫醒首脑，目标结束叫醒席位', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    const started = await goals.start(owner, group.id, { title: '系统事件', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'system' })
    const joined = await goals.join(owner, group.id, { agent: 'codex', session: 'x1' })
    const lead = await goals.wait(owner, group.id, { agent: 'claude', session: 'c1', after: started.cursor, hold: 0 })
    const seat = await goals.wait(owner, group.id, { agent: 'codex', session: 'x1', after: started.cursor, hold: 0 })
    expect(lead.events.some(event => event.messageId && event.type === 'seat')).toBe(true)
    expect(lead.events.some(event => event.type === 'message')).toBe(false)
    expect(seat.events.some(event => event.type === 'seat')).toBe(false)
    await goals.close(owner, group.id, { outcome: 'done', summary: '完成' })
    const ended = await goals.wait(owner, group.id, { agent: 'codex', session: 'x1', after: joined.cursor, hold: 0 })
    expect(ended.events.some(event => event.type === 'closed')).toBe(true)
  })

  it('首脑派给 Codex 的任务只叫醒 Codex 席位', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    const started = await goals.start(owner, group.id, { title: '指定席位', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'only-codex' })
    const codexJoined = await goals.join(owner, group.id, { agent: 'codex', session: 'x1' })
    const agJoined = await goals.join(owner, group.id, { agent: 'antigravity', session: 'a1' })
    const task = await groups.send(owner, group.id, { kind: 'task', body: '只给 Codex', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'only-codex-task' })
    const codex = await goals.wait(owner, group.id, { agent: 'codex', session: 'x1', after: codexJoined.cursor, hold: 0 })
    const ag = await goals.wait(owner, group.id, { agent: 'antigravity', session: 'a1', after: agJoined.cursor, hold: 0 })
    const lead = await goals.wait(owner, group.id, { agent: 'claude', session: 'c1', after: started.cursor, hold: 0 })
    expect(codex.events.some(event => event.messageId === task.message.id)).toBe(true)
    expect(ag.events.some(event => event.messageId === task.message.id)).toBe(false)
    expect(lead.events.some(event => event.messageId === task.message.id)).toBe(false)
  })

  it('群成员本人点名或回复目标 Agent 时能叫醒对应席位，Agent 不能替本人回复；首脑另收普通消息', async () => {
    const { groups, goals } = fixture()
    const group = (await groups.create(owner, { name: '别人的消息', purpose: '目标', memberIds: [other.id] })).group
    const started = await goals.start(owner, group.id, { title: '别人的消息', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'others' })
    const joined = await goals.join(owner, group.id, { agent: 'codex', session: 'x1' })
    const asked = await groups.send(owner, group.id, { kind: 'message', body: '席位问一句', fromAgent: 'codex', requestId: 'seat-asks' })
    await groups.send(other, group.id, { kind: 'message', body: '请看一下', mentions: [owner.id], requestId: 'other-mention' })
    await groups.send(other, group.id, { kind: 'task', body: '帮我做个东西', assignees: [owner.id], requestId: 'other-task' })
    await groups.send(other, group.id, { kind: 'message', body: '我来答', replyToId: asked.message.id, requestId: 'other-reply' })
    const seat = await goals.wait(owner, group.id, { agent: 'codex', session: 'x1', after: joined.cursor, hold: 0 })
    expect(seat.events.filter(event => [asked.message.id].includes(event.messageId))).toHaveLength(0)
    expect(seat.events.filter(event => event.type === 'mention' || event.type === 'answer')).toHaveLength(2)
    const lead = await goals.wait(owner, group.id, { agent: 'claude', session: 'c1', after: joined.cursor, hold: 0 })
    expect(lead.events.filter(event => event.type === 'mention')).toHaveLength(1)
    expect(lead.events.some(event => event.type === 'message' && event.text === '我来答' && event.seq > 0 && event.from.id === other.id)).toBe(true)
    expect(lead.events.some(event => event.type === 'task')).toBe(false)
    // What they wrote is still in the group, and still reaches the person the ordinary way.
    const detail = await groups.detail(owner, group.id, { limit: 50 })
    expect(detail.messages.filter(message => message.fromId === other.id)).toHaveLength(3)
    expect(started.cursor).toBeLessThan(seat.cursor)
  })

  it('首脑收到非参与者的普通消息，带游标和来源，重复等待不重复返回', async () => {
    const { groups, goals } = fixture()
    const group = (await groups.create(owner, { name: '首脑看普通消息', purpose: '目标', memberIds: [other, third].map(user => user.id) })).group
    const started = await goals.start(owner, group.id, { title: '首脑看普通消息', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'lead-message' })
    const joined = await goals.join(owner, group.id, { agent: 'codex', session: 'x1' })
    const anchor = await groups.send(owner, group.id, { kind: 'message', body: '人工说的上下文', requestId: 'human-anchor' })
    const ordinary = await groups.send(other, group.id, {
      kind: 'message', body: '普通消息正文', replyToId: anchor.message.id, mentions: [third.id], requestId: 'ordinary-message',
    })
    const lead = await goals.wait(owner, group.id, { agent: 'claude', session: 'c1', after: started.cursor, hold: 0 })
    const event = lead.events.find(item => item.messageId === ordinary.message.id)
    expect(event).toMatchObject({ type: 'message', messageId: ordinary.message.id, seq: ordinary.message.seq, from: { id: other.id, name: other.name }, text: '普通消息正文' })
    expect(event.how).toContain(`group-send ${group.id}`)
    expect(event).toMatchObject({ replyTo: anchor.message.id, mentions: [{ id: third.id, name: third.name }] })
    const seat = await goals.wait(owner, group.id, { agent: 'codex', session: 'x1', after: joined.cursor, hold: 0 })
    expect(seat.events.some(item => item.messageId === ordinary.message.id)).toBe(false)
    const again = await goals.wait(owner, group.id, { agent: 'claude', session: 'c1', after: lead.cursor, hold: 0 })
    expect(again.events.some(item => item.messageId === ordinary.message.id)).toBe(false)
  })

  it('peek 下首脑能看到普通消息，同一看门游标不会重复叫醒', async () => {
    const { groups, goals } = fixture()
    const group = (await groups.create(owner, { name: '首脑预览普通消息', purpose: '目标', memberIds: [other.id] })).group
    const started = await goals.start(owner, group.id, { title: '首脑预览普通消息', doneWhen: '', agent: 'codex', session: 'lead-codex', requestId: 'lead-peek-message' })
    const ordinary = await groups.send(other, group.id, { kind: 'message', body: '看门程序预览的普通消息', requestId: 'lead-peek-ordinary' })
    const peeked = await goals.wait(owner, group.id, { agent: 'codex', session: 'lead-codex', after: started.cursor, peek: 1, hold: 0 })
    expect(peeked.events).toEqual([expect.objectContaining({ type: 'message', messageId: ordinary.message.id, text: '看门程序预览的普通消息' })])
    const repeated = await goals.wait(owner, group.id, { agent: 'codex', session: 'lead-codex', after: peeked.cursor, peek: 1, hold: 0 })
    expect(repeated.events).toEqual([])
  })

  it('首脑自己的 Agent 消息不返回，本人不带 Agent 的消息返回普通事件', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    const started = await goals.start(owner, group.id, { title: '首脑本人发言', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'lead-human-message' })
    const agentMessage = await groups.send(owner, group.id, { kind: 'message', body: '首脑 Agent 发出', fromAgent: 'claude', requestId: 'lead-agent-message' })
    const humanMessage = await groups.send(owner, group.id, { kind: 'message', body: '首脑本人发出', requestId: 'lead-human-message-body' })
    const lead = await goals.wait(owner, group.id, { agent: 'claude', session: 'c1', after: started.cursor, hold: 0 })
    expect(lead.events.some(event => event.messageId === agentMessage.message.id)).toBe(false)
    expect(lead.events.some(event => event.messageId === humanMessage.message.id && event.type === 'message')).toBe(true)
  })

  it('点名首脑仍是 mention，回复首脑仍是 answer，不额外生成 message', async () => {
    const { groups, goals } = fixture()
    const group = (await groups.create(owner, { name: '首脑原有事件', purpose: '目标', memberIds: [other.id] })).group
    const started = await goals.start(owner, group.id, { title: '首脑原有事件', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'lead-existing-types' })
    await goals.invite(owner, group.id, { names: [other.id] })
    const joined = await goals.join(other, group.id, { agent: 'codex', session: 'x1' })
    const leadMessage = await groups.send(owner, group.id, { kind: 'message', body: '首脑先说', fromAgent: 'claude', requestId: 'lead-parent' })
    const mention = await groups.send(other, group.id, { kind: 'message', body: '点名首脑', mentions: [owner.id], requestId: 'lead-mention' })
    const answer = await groups.send(other, group.id, { kind: 'message', body: '回复首脑', replyToId: leadMessage.message.id, requestId: 'lead-answer' })
    const lead = await goals.wait(owner, group.id, { agent: 'claude', session: 'c1', after: joined.cursor, hold: 0 })
    expect(lead.events.find(event => event.messageId === mention.message.id)).toMatchObject({ type: 'mention' })
    expect(lead.events.find(event => event.messageId === answer.message.id)).toMatchObject({ type: 'answer' })
    expect(lead.events.filter(event => [mention.message.id, answer.message.id].includes(event.messageId)).every(event => event.type !== 'message')).toBe(true)
    expect(started.cursor).toBeLessThan(joined.cursor)
  })

  it('带 Agent 的指派只有目标的发起人能用：别人不能把活直接派给发起人的某个 Agent', async () => {
    const { groups, goals } = fixture()
    const group = (await groups.create(owner, { name: '指派', purpose: '目标', memberIds: [other.id] })).group
    await goals.start(owner, group.id, { title: '指派', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'assign-gate' })
    const joined = await goals.join(owner, group.id, { agent: 'codex', session: 'x1' })
    await expect(groups.send(owner, group.id, { kind: 'task', body: '不能派给别人 Agent', assignees: [{ id: other.id, agent: 'codex' }], requestId: 'owner-other-agent-task' }))
      .rejects.toMatchObject({ statusCode: 400 })
    await expect(groups.send(other, group.id, { kind: 'task', body: '直接派给你的 Codex', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'other-agent-task' }))
      .rejects.toMatchObject({ statusCode: 403, code: 'GOAL_FORBIDDEN' })
    const detail = await groups.detail(owner, group.id, { limit: 50 })
    expect(detail.messages.some(message => message.body === '直接派给你的 Codex')).toBe(false)
    expect((await goals.wait(owner, group.id, { agent: 'codex', session: 'x1', after: joined.cursor, hold: 0 })).events).toEqual([])
    // Without a running goal nobody can: there is no seat to hand it to.
    await goals.close(owner, group.id, { outcome: 'stopped', summary: '停' })
    await expect(groups.send(owner, group.id, { kind: 'task', body: '目标关了', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'after-close' }))
      .rejects.toMatchObject({ statusCode: 403 })
  })

  it('首脑原会话不会因同 Agent 新席位而被替换，其他错会话会被替换', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: '首脑不替换', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'lead-stays' })
    await goals.join(owner, group.id, { agent: 'claude', takeOver: true, session: 'c2' })
    const lead = await goals.wait(owner, group.id, { agent: 'claude', session: 'c1', after: 999, hold: 0 })
    expect(lead.replaced).not.toBe(true)
    expect(lead.role).toBe('lead')
    await goals.join(owner, group.id, { agent: 'codex', session: 'x1' })
    await expect(goals.wait(owner, group.id, { agent: 'codex', session: 'x2', after: 999, hold: 0 })).resolves.toMatchObject({ replaced: true })
  })

  it('席位掉线只提醒一次，重新上线后再次掉线会再次提醒', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: '掉线', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'offline-twice' })
    await groups.goalTransaction(owner, group.id, async ctx => { ctx.d.seats[0].seen_at = new Date(Date.now() - 300001); ctx.changed() })
    await goals.read(owner, group.id)
    let detail = await groups.detail(owner, group.id, { limit: 100 })
    expect(detail.messages.filter(message => message.goalWhat === 'offline')).toHaveLength(1)
    await goals.join(owner, group.id, { agent: 'claude', session: 'c1' })
    await groups.goalTransaction(owner, group.id, async ctx => { ctx.d.seats[0].seen_at = new Date(Date.now() - 300001); ctx.changed() })
    await goals.read(owner, group.id)
    detail = await groups.detail(owner, group.id, { limit: 100 })
    expect(detail.messages.filter(message => message.goalWhat === 'offline')).toHaveLength(2)
  })

  it('席位加入、掉线、退出只是状态：不算别人的未读、不当群列表最新一条，首脑照样收到掉线', async () => {
    const { groups, goals } = fixture()
    const group = (await groups.create(owner, { name: '状态不打扰', purpose: '目标', memberIds: [other.id, third.id] })).group
    await goals.start(owner, group.id, { title: '状态不打扰', doneWhen: '', agent: 'claude', session: 'lead', requestId: 'presence-quiet' })
    await goals.invite(owner, group.id, { names: [other.id] })
    const before = (await groups.list(third)).groups.find(item => item.id === group.id)
    await goals.join(other, group.id, { agent: 'codex', session: 'other-codex' })
    await groups.goalTransaction(owner, group.id, async ctx => {
      for (const seat of ctx.d.seats) if (seat.user_id === other.id) seat.seen_at = new Date(Date.now() - 300001)
      ctx.changed()
    })
    await goals.read(owner, group.id)
    const detail = await groups.detail(owner, group.id, { limit: 100 })
    // 记录还在群里，首脑的 AI 靠它知道谁掉了。
    expect(detail.messages.map(message => message.goalWhat)).toEqual(expect.arrayContaining(['join', 'offline']))
    const lead = await goals.wait(owner, group.id, { agent: 'claude', session: 'lead', after: 0, hold: 0 })
    expect(lead.events.some(event => event.text.includes(`${other.name} 的 codex 已掉线`))).toBe(true)
    await goals.join(other, group.id, { agent: 'codex', session: 'other-codex-2' })
    await goals.leave(other, group.id, { agent: 'codex' })
    const after = (await groups.list(third)).groups.find(item => item.id === group.id)
    expect(after.unread).toBe(before.unread)
    expect(after.lastSnippet).toBe(before.lastSnippet)
    expect(after.lastSnippet).not.toMatch(/的 codex (加入目标|已掉线|退出目标)/)
    // 有人真说了话，照常算未读。
    await groups.send(owner, group.id, { kind: 'message', body: '大家看下进度', requestId: 'presence-quiet-say' })
    expect((await groups.list(third)).groups.find(item => item.id === group.id).unread).toBe(before.unread + 1)
  })

  it('只是受邀、还没加入的席位不进掉线播报（实测见过「pending 已掉线」）', async () => {
    const { groups, goals } = fixture()
    const group = (await groups.create(owner, { name: '受邀不掉线', purpose: '目标', memberIds: [other.id] })).group
    await goals.start(owner, group.id, { title: '受邀不掉线', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'invited-offline' })
    await goals.invite(owner, group.id, { names: [other.id] })
    await groups.goalTransaction(owner, group.id, async ctx => {
      for (const seat of ctx.d.seats) seat.seen_at = new Date(Date.now() - 300001)
      ctx.changed()
    })
    await goals.read(owner, group.id)
    const offline = (await groups.detail(owner, group.id, { limit: 100 })).messages.filter(message => message.goalWhat === 'offline')
    // The lead's own seat still goes offline; the invitation does not.
    expect(offline.map(message => message.body)).toEqual([`【目标】${owner.name} 的 claude 已掉线`])
    expect(offline.some(message => message.body.includes('pending'))).toBe(false)
  })

  it('派给席位又点了名的活按活交付，带 --done 的回报说明，取走后不再当未取的活重发', async () => {
    const { groups, goals } = fixture()
    const group = (await groups.create(owner, { name: '点名派活', purpose: '目标', memberIds: [other.id] })).group
    await goals.start(owner, group.id, { title: '点名派活', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'task-with-mention' })
    await goals.invite(owner, group.id, { names: [other.id] })
    const joined = await goals.join(other, group.id, { agent: 'codex', session: 'x1' })
    // group-send --task --at and the panel both name the assignee as well.
    const task = await groups.send(owner, group.id, { kind: 'task', body: '回一句收到', mentions: [other.id], assignees: [{ id: other.id, agent: 'codex' }], requestId: 'mentioned-task' })
    const peeked = await goals.wait(other, group.id, { agent: 'codex', session: 'x1', after: joined.cursor, hold: 0, peek: 1 })
    expect(peeked.events.map(event => [event.type, event.messageId])).toEqual([['task', task.message.id]])
    const taken = await goals.wait(other, group.id, { agent: 'codex', session: 'x1', after: joined.cursor, hold: 0, peek: 0 })
    expect(taken.events.map(event => [event.type, event.messageId])).toEqual([['task', task.message.id]])
    expect(taken.events[0].how).toContain(`group-reply ${task.message.id} --done`)
    expect(taken.events[0].how).not.toContain('--reply-to')
    expect(taken.holding.map(item => item.messageId)).toEqual([task.message.id])
    const again = await goals.wait(other, group.id, { agent: 'codex', session: 'x1', after: taken.cursor, hold: 0, peek: 0 })
    expect(again.events).toEqual([])
    // A plain mention without a task is still a mention.
    const said = await groups.send(owner, group.id, { kind: 'message', body: '看一眼', mentions: [other.id], requestId: 'plain-mention' })
    const mention = await goals.wait(other, group.id, { agent: 'codex', session: 'x1', after: again.cursor, hold: 0, peek: 0 })
    expect(mention.events.map(event => [event.type, event.messageId])).toEqual([['mention', said.message.id]])
  })

  it('ask 档任务和点名说明群内确认通道，act 档不带确认提示', async () => {
    const { groups, goals } = fixture()
    const group = (await groups.create(owner, { name: '档位说明', purpose: '目标', memberIds: [other.id, third.id] })).group
    await goals.start(owner, group.id, { title: '档位说明', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'level-how-goal' })
    await goals.invite(owner, group.id, { names: [other.id, third.id] })
    const ask = await goals.join(other, group.id, { agent: 'codex', session: 'ask-1', level: 'ask' })
    const act = await goals.join(third, group.id, { agent: 'codex', session: 'act-1', level: 'act' })
    const askTask = await groups.send(owner, group.id, { kind: 'task', body: 'ask 活', assignees: [{ id: other.id, agent: 'codex' }], requestId: 'level-ask-task' })
    const actTask = await groups.send(owner, group.id, { kind: 'task', body: 'act 活', assignees: [{ id: third.id, agent: 'codex' }], requestId: 'level-act-task' })
    const askEvent = (await goals.wait(other, group.id, { agent: 'codex', session: 'ask-1', after: ask.cursor, hold: 0 })).events[0]
    const actEvent = (await goals.wait(third, group.id, { agent: 'codex', session: 'act-1', after: act.cursor, hold: 0 })).events[0]
    expect(askEvent).toMatchObject({ type: 'task', messageId: askTask.message.id })
    expect(askEvent.how).toContain(`--at "${other.name}"`)
    expect(askEvent.how).toContain(`--working "等${other.name}确认`)
    expect(askEvent.how).toContain(`group-reply ${askTask.message.id} --working`)
    expect(askEvent.how).toContain('不要只在这个对话里问')
    expect(askEvent.how).toContain('装软件、装技能、下载并运行')
    expect(actEvent).toMatchObject({ type: 'task', messageId: actTask.message.id })
    expect(actEvent.how).not.toContain('--at')
    const mentionMessage = await groups.send(owner, group.id, { kind: 'message', body: '请确认', mentions: [other.id], requestId: 'level-ask-mention' })
    const mention = (await goals.wait(other, group.id, { agent: 'codex', session: 'ask-1', after: askEvent.cursor, hold: 0 })).events[0]
    expect(mention).toMatchObject({ type: 'mention', messageId: mentionMessage.message.id })
    expect(mention.how).toContain(`--at "${other.name}"`)
    expect(mention.how).not.toContain(`group-reply ${mentionMessage.message.id} --working`)
    expect(mention.how).not.toContain(`等${other.name}确认`)
  })

  // 评审：看门程序预览过（announced_at）以后，新看门程序或接管的会话再看，点了名的活会退化成 mention，没有 --done，活一直不取。
  it('预览过的点名派活：同一个看门程序再看不重说；新起的看门程序（fresh）和接管的会话按活重新拿到；取走以后都不再说', async () => {
    const { groups, goals } = fixture()
    const group = (await groups.create(owner, { name: '预览后恢复', purpose: '目标', memberIds: [other.id] })).group
    await goals.start(owner, group.id, { title: '预览后恢复', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'peek-recovery' })
    await goals.invite(owner, group.id, { names: [other.id] })
    const joined = await goals.join(other, group.id, { agent: 'codex', session: 'x1' })
    const task = await groups.send(owner, group.id, { kind: 'task', body: '回一句收到', mentions: [other.id], assignees: [{ id: other.id, agent: 'codex' }], requestId: 'peek-recovery-task' })
    const look = (session, extra = {}) => goals.wait(other, group.id, { agent: 'codex', session, after: joined.cursor, hold: 0, peek: 1, ...extra })
    const kinds = result => result.events.map(event => [event.type, event.messageId])
    expect(kinds(await look('x1'))).toEqual([['task', task.message.id]])
    // The same watcher looking again from the same place: nothing, and above all no mention.
    expect(kinds(await look('x1'))).toEqual([])
    // The watcher died right after looking; the one started in its place says fresh.
    const fresh = await look('x1', { fresh: '1' })
    expect(kinds(fresh)).toEqual([['task', task.message.id]])
    expect(fresh.events[0].how).toContain(`group-reply ${task.message.id} --done`)
    expect(kinds(await look('x1'))).toEqual([])
    // Another session takes the seat over and looks from where the seat was.
    await goals.join(other, group.id, { agent: 'codex', session: 'x2', takeOver: true })
    const handed = await look('x2')
    expect(kinds(handed)).toEqual([['task', task.message.id]])
    expect(handed.events[0].how).toContain(`group-reply ${task.message.id} --done`)
    const taken = await goals.wait(other, group.id, { agent: 'codex', session: 'x2', after: joined.cursor, hold: 0, peek: 0 })
    expect(kinds(taken)).toEqual([['task', task.message.id]])
    expect(taken.holding.map(item => item.messageId)).toEqual([task.message.id])
    // Taken: neither a fresh look nor a plain one brings it back, as a task or as a mention.
    expect(kinds(await look('x2', { fresh: '1' }))).toEqual([])
    expect(kinds(await look('x2'))).toEqual([])
  })

  it('自动到期会关闭目标，手动关闭不会收起群，系统消息有真实发送人和 goalWhat', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: '到期', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'tick-expire' })
    await groups.goalTransaction(owner, group.id, async ctx => { ctx.d.goals[0].expires_at = new Date(Date.now() - 1); ctx.changed() })
    await goals.tick()
    let detail = await groups.detail(owner, group.id, { limit: 100 })
    const expiredMessage = detail.messages.find(message => message.goalWhat === 'expired')
    expect(expiredMessage).toMatchObject({ from: owner.name, goalWhat: 'expired' })
    const second = await ownGroup(groups)
    await goals.start(owner, second.id, { title: '手动结束', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'manual-close' })
    await goals.close(owner, second.id, { outcome: 'done', summary: '完成' })
    expect((await groups.list(owner, { all: true })).groups.find(item => item.id === second.id).settled).toBe(false)
  })
  it('进行中的目标阻止群收起，目标结束且活结清后按原规矩收起，收起群开目标会恢复', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: '不收起', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'settle-running' })
    const task = await groups.send(owner, group.id, { kind: 'task', body: '目标中的活', assignees: [{ id: owner.id, agent: 'claude' }], requestId: 'settle-task' })
    await groups.mutate(owner, group.id, task.message.id, 'state', { state: 'done', note: '完成', fromAgent: 'claude', requestId: 'settle-report' })
    expect((await groups.list(owner)).groups.some(item => item.id === group.id)).toBe(true)
    await goals.close(owner, group.id, { outcome: 'done', summary: '完成' })
    expect((await groups.list(owner)).groups.some(item => item.id === group.id)).toBe(false)
    await goals.start(owner, group.id, { title: '重新打开', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'settle-reopen' })
    expect((await groups.list(owner)).groups.some(item => item.id === group.id)).toBe(true)
  })
  it('宽限 a：没有活且心跳过期会掉线并提醒一次', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: 'a', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'ga' })
    vi.advanceTimersByTime(91_000)
    await goals.tick()
    expect((await goals.read(owner, group.id)).seats[0].state).toBe('offline')
    vi.useRealTimers()
  })
  it('宽限 b：排队任务不算忙且 queued 为一', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: 'b', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'gb' })
    await goals.join(owner, group.id, { agent: 'codex', session: 'x1' })
    await groups.send(owner, group.id, { kind: 'task', body: '排队', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'gbt' })
    expect((await goals.read(owner, group.id)).seats.find(s => s.agent === 'codex')).toMatchObject({ queued: 1, state: 'standby' })
  })
  it('宽限 c：取走后 5 分钟和 25 分钟仍保持忙', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: 'c', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'gc' })
    await goals.join(owner, group.id, { agent: 'codex', session: 'x1' })
    await groups.send(owner, group.id, { kind: 'task', body: '执行', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'gct' })
    await goals.wait(owner, group.id, { agent: 'codex', session: 'x1', hold: 0 })
    vi.advanceTimersByTime(5 * 60_000)
    expect((await goals.read(owner, group.id)).seats.find(s => s.agent === 'codex').state).toBe('busy')
    expect((await groups.detail(owner, group.id, { limit: 100 })).messages.some(message => message.body.includes('codex 已掉线'))).toBe(false)
    vi.advanceTimersByTime(20 * 60_000)
    expect((await goals.read(owner, group.id)).seats.find(s => s.agent === 'codex').state).toBe('busy')
    expect((await groups.detail(owner, group.id, { limit: 100 })).messages.some(message => message.body.includes('codex 已掉线'))).toBe(false)
    vi.useRealTimers()
  })
  it('宽限 c′：刚过 30 分钟且没有回报会掉线并只提醒一次', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: 'cp', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'gcp' })
    await goals.join(owner, group.id, { agent: 'codex', session: 'x1' })
    await groups.send(owner, group.id, { kind: 'task', body: '超时', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'gcpt' })
    await goals.wait(owner, group.id, { agent: 'codex', session: 'x1', hold: 0 })
    vi.advanceTimersByTime(30 * 60_000 + 1)
    await goals.tick()
    expect((await goals.read(owner, group.id)).seats.find(s => s.agent === 'codex').state).toBe('offline')
    vi.useRealTimers()
  })
  it('宽限 d：回报后半小时内仍算在干活，再过半小时没有任何动作才报没动静', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const { groups, goals } = fixture()
      const group = await ownGroup(groups)
      await goals.start(owner, group.id, { title: 'd', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'gd' })
      await goals.join(owner, group.id, { agent: 'codex', session: 'x1' })
      const task = await groups.send(owner, group.id, { kind: 'task', body: '完成', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'gdt' })
      await goals.wait(owner, group.id, { agent: 'codex', session: 'x1', hold: 0 })
      await groups.mutate(owner, group.id, task.message.id, 'state', { state: 'done', fromAgent: 'codex', requestId: 'gdr' })
      const offlineMessages = () => groups.detail(owner, group.id, { limit: 50 }).then(detail => detail.messages.filter(message => message.goalSeat?.agent === 'codex' && message.goalWhat === 'offline'))
      vi.advanceTimersByTime(100_000)
      expect((await goals.read(owner, group.id)).seats.find(s => s.agent === 'codex').state).toBe('busy')
      expect(await offlineMessages()).toHaveLength(0)
      vi.advanceTimersByTime(30 * 60_000 - 100_001)
      expect((await goals.read(owner, group.id)).seats.find(s => s.agent === 'codex').state).toBe('busy')
      expect(await offlineMessages()).toHaveLength(0)
      vi.advanceTimersByTime(2)
      await goals.tick()
      const seat = (await goals.read(owner, group.id)).seats.find(s => s.agent === 'codex')
      expect(seat).toMatchObject({ state: 'offline', offlineReason: 'quiet' })
      expect(await offlineMessages()).toHaveLength(1)
      expect((await offlineMessages())[0].body).toContain('分钟没有动静')
      expect((await offlineMessages())[0].body).not.toContain('已掉线')
      await goals.read(owner, group.id)
      await goals.read(owner, group.id)
      expect(await offlineMessages()).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })
  it('宽限 d′：回报后重新等待恢复待命', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: 'dp', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'gdp' })
    await goals.join(owner, group.id, { agent: 'codex', session: 'x1' })
    const task = await groups.send(owner, group.id, { kind: 'task', body: '完成后等', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'gdpt' })
    const taken = await goals.wait(owner, group.id, { agent: 'codex', session: 'x1', hold: 0 })
    await groups.mutate(owner, group.id, task.message.id, 'state', { state: 'done', fromAgent: 'codex', requestId: 'gdpr' })
    await goals.wait(owner, group.id, { agent: 'codex', session: 'x1', after: taken.cursor, hold: 0 })
    expect((await goals.read(owner, group.id)).seats.find(s => s.agent === 'codex').state).toBe('standby')
  })

  it('首脑掉线超过十分钟且有待处理事项时给本人发一条通知，回来后再次掉线才再发', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { groups, goals, personalNotices, personalMessages } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: '首脑掉线通知', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'lead-offline-notice' })
    await goals.join(owner, group.id, { agent: 'codex', session: 'other-seat' })
    const task = await groups.send(owner, group.id, { kind: 'task', body: '首脑要处理的事', assignees: [{ id: owner.id, agent: 'claude' }], requestId: 'lead-offline-task' })
    vi.advanceTimersByTime(10 * 60_000 + 1)
    await goals.read(owner, group.id)
    expect(personalNotices).toHaveLength(1)
    expect(personalNotices[0][1]).toContain('首脑从')
    const inbox = await personalMessages.list(owner.id, { unread: true })
    expect(inbox).toHaveLength(1)
    expect(inbox[0]).toMatchObject({ fromId: SYSTEM.id, fromName: SYSTEM.name, toId: owner.id })
    expect((await goals.wait(owner, group.id, { agent: 'codex', session: 'other-seat', hold: 0 })).events).toHaveLength(0)
    await groups.goalTransaction(owner, group.id, async ctx => {
      ctx.d.seats.find(row => row.agent === 'claude').lead_offline_notice_at = null
      ctx.changed()
    })
    await goals.read(owner, group.id)
    expect(await personalMessages.list(owner.id, { unread: true })).toHaveLength(1)
    expect(personalNotices).toHaveLength(2)
    await goals.read(owner, group.id)
    expect(personalNotices).toHaveLength(2)
    await goals.wait(owner, group.id, { agent: 'claude', session: 'c1', hold: 0 })
    await groups.mutate(owner, group.id, task.message.id, 'state', { state: 'done', note: '处理完了', fromAgent: 'claude', requestId: 'lead-offline-task-done' })
    await groups.send(owner, group.id, { kind: 'task', body: '又来一件待首脑处理的事', assignees: [{ id: owner.id, agent: 'claude' }], requestId: 'lead-offline-task-2' })
    vi.advanceTimersByTime(10 * 60_000 + 1)
    await goals.read(owner, group.id)
    expect(personalNotices).toHaveLength(3)
    expect(await personalMessages.list(owner.id, { unread: true })).toHaveLength(2)
    vi.useRealTimers()
  })

  it('等回报期无待首脑处理事项时，离线与普通群发言均不发首脑无动静通知；收到新回报才发一次且普通发言不重置', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const { groups, goals, personalNotices, personalMessages } = fixture()
      const group = await ownGroup(groups)
      await goals.start(owner, group.id, { title: '等回报安静模式', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'lead-wait-quiet' })
      await goals.join(owner, group.id, { agent: 'codex', session: 'x1' })
      const task = await groups.send(owner, group.id, { kind: 'task', body: '交给席位做完回报', fromAgent: 'claude', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'lead-wait-task' })
      await goals.wait(owner, group.id, { agent: 'codex', session: 'x1', hold: 0 })
      // 刚派完活在等回报，首脑离线超 10 分钟不应发通知
      vi.advanceTimersByTime(10 * 60_000 + 1)
      await goals.tick()
      expect(personalNotices.filter(([, body]) => body.includes('首脑从'))).toHaveLength(0)
      // 途中用同类型 Agent 在群里发一句普通通知，再过 10 分钟依然在等回报，不应发通知
      await groups.send(owner, group.id, { kind: 'message', body: '顺便同步一条进度', fromAgent: 'claude', requestId: 'lead-wait-chatter' })
      vi.advanceTimersByTime(10 * 60_000 + 1)
      await goals.tick()
      expect(personalNotices.filter(([, body]) => body.includes('首脑从'))).toHaveLength(0)
      // 席位交回回报，此时首脑离线未处理，应触发一次通知
      await groups.mutate(owner, group.id, task.message.id, 'state', { state: 'done', note: '已交稿', fromAgent: 'codex', requestId: 'lead-wait-report' })
      await goals.tick()
      expect(personalNotices.filter(([, body]) => body.includes('首脑从'))).toHaveLength(1)
      expect((await personalMessages.list(owner.id, { unread: true })).filter(row => row.body.includes('首脑从'))).toHaveLength(1)
      // 已通知过一次后，即使首脑再次在群里发普通消息，也不会清空已通知标记而再次轰炸
      await groups.send(owner, group.id, { kind: 'message', body: '又发了一句普通话', fromAgent: 'claude', requestId: 'lead-wait-chatter-2' })
      vi.advanceTimersByTime(10 * 60_000 + 1)
      await goals.tick()
      expect(personalNotices.filter(([, body]) => body.includes('首脑从'))).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('普通群@不触发首脑无动静通知，参与者回复首脑或指定首脑Agent才触发且首脑回复后不再触发', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const { groups, goals, personalNotices } = fixture()
      const group = await groups.create(owner, { name: '多人协作群', memberIds: [other.id], requestId: 'lead-mention-group' }).then(r => r.group)
      await goals.start(owner, group.id, { title: '区分普通群聊', doneWhen: '', agent: 'claude', session: 'c1', invite: [other.id], requestId: 'lead-mention-goal' })
      await goals.join(other, group.id, { agent: 'codex', session: 'o1' })
      const leadMsg = await groups.send(owner, group.id, { kind: 'message', body: '按这个口径推进', fromAgent: 'claude', requestId: 'lead-msg-1' })
      // 参与者普通 @owner（未指定首脑 Agent、也未回复首脑），不触发首脑无动静私信
      await groups.send(other, group.id, { kind: 'message', body: '@老板 看下别的事', mentions: [owner.id], requestId: 'other-plain-mention' })
      vi.advanceTimersByTime(10 * 60_000 + 1)
      await goals.tick()
      expect(personalNotices.filter(([, body]) => body.includes('首脑从'))).toHaveLength(0)
      // 参与者直接回复首脑的消息，首脑未回且离线，触发一次通知
      const askLead = await groups.send(other, group.id, { kind: 'message', body: '这条有个口径要确认', replyToId: leadMsg.message.id, requestId: 'other-reply-lead' })
      await goals.tick()
      expect(personalNotices.filter(([, body]) => body.includes('首脑从'))).toHaveLength(1)
      // 首脑回来直接针对该消息回话后，再离线也不翻旧账
      await goals.wait(owner, group.id, { agent: 'claude', session: 'c1', hold: 0 })
      await groups.send(owner, group.id, { kind: 'message', body: '收到了，照旧推进', replyToId: askLead.message.id, fromAgent: 'claude', requestId: 'lead-reply-back' })
      vi.advanceTimersByTime(10 * 60_000 + 1)
      await goals.tick()
      expect(personalNotices.filter(([, body]) => body.includes('首脑从'))).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('覆盖边缘：跨页(110条)、回复同一原消息不互压、未入席位成员回复首脑、同账号无关发言、撤回回复、更新计划与完成后新待办', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const { groups, goals, personalNotices } = fixture()
      const group = await groups.create(owner, { name: '边缘回归群', memberIds: [other.id, third.id], requestId: 'lead-edge-group' }).then(r => r.group)
      await goals.start(owner, group.id, { title: '边缘场景全覆盖', doneWhen: '', agent: 'claude', session: 'c1', invite: [other.id], requestId: 'lead-edge-goal' })
      await goals.join(owner, group.id, { agent: 'codex', session: 'x1' })
      await goals.join(other, group.id, { agent: 'codex', session: 'o1' })
      // 1) 另一个席位（同账号 codex）回复别人，不应误报给 claude 首脑
      const codexMsg = await groups.send(owner, group.id, { kind: 'message', body: 'codex发的普通话', fromAgent: 'codex', requestId: 'edge-codex-msg' })
      await groups.send(other, group.id, { kind: 'message', body: '回复codex', replyToId: codexMsg.message.id, requestId: 'edge-reply-codex' })
      vi.advanceTimersByTime(10 * 60_000 + 1)
      await goals.tick()
      expect(personalNotices.filter(([, body]) => body.includes('首脑从'))).toHaveLength(0)

      // 2) 席位交回报后，同账号 codex 发无关消息 + claude 发后撤回 + 首脑更新计划 + 后面跟 110 条无关群消息（跨页），仍应提醒
      const t1 = await groups.send(owner, group.id, { kind: 'task', body: '做完回报给claude', fromAgent: 'claude', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'edge-task-1' })
      await groups.mutate(owner, group.id, t1.message.id, 'state', { state: 'done', note: '做好了', fromAgent: 'codex', requestId: 'edge-report-1' })
      await groups.send(owner, group.id, { kind: 'message', body: 'codex无关插话', fromAgent: 'codex', requestId: 'edge-codex-noise' })
      const retracted = await groups.send(owner, group.id, { kind: 'message', body: '写错了撤回', replyToId: t1.message.id, fromAgent: 'claude', requestId: 'edge-retract' })
      await groups.mutate(owner, group.id, retracted.message.id, 'recall', {})
      await goals.patch(owner, group.id, { plan: '顺手改一下计划' })
      for (let i = 0; i < 110; i++) {
        await groups.send(other, group.id, { kind: 'message', body: `刷屏消息 ${i}`, requestId: `edge-flood-${i}` })
      }
      vi.advanceTimersByTime(10 * 60_000 + 1)
      await goals.tick()
      expect(personalNotices.filter(([, body]) => body.includes('首脑从'))).toHaveLength(1)

      // 3) 面板标已读不压制未验收回报；但同一批旧待办不重复发
      await groups.detail(owner, group.id)
      vi.advanceTimersByTime(10 * 60_000 + 1)
      await goals.tick()
      expect(personalNotices.filter(([, body]) => body.includes('首脑从'))).toHaveLength(1)

      // 4) 首脑未调用 goal-wait 就通过发回复了结上一轮；未入席位成员本人回复首脑 + 首脑只补充回复原消息不互压
      const reports = (await groups.detail(owner, group.id, { limit: 150 })).messages.filter(m => m.kind === 'report')
      await groups.send(owner, group.id, { kind: 'message', body: '收下这份回报', replyToId: reports[0].id, verdict: 'accept', fromAgent: 'claude', requestId: 'edge-verdict-1' })
      const leadPlan = await groups.send(owner, group.id, { kind: 'message', body: '新计划讨论', fromAgent: 'claude', requestId: 'edge-plan-msg' })
      const budgetAsk = await groups.send(third, group.id, { kind: 'message', body: '未入席位成员问预算', replyToId: leadPlan.message.id, requestId: 'edge-third-ask' })
      // 首脑随后只回复同一条原消息补充说明，未直接答复预算问题
      await groups.send(owner, group.id, { kind: 'message', body: '顺便补一个开会时间', replyToId: leadPlan.message.id, fromAgent: 'claude', requestId: 'edge-plan-add' })
      vi.advanceTimersByTime(10 * 60_000 + 1)
      await goals.tick()
      expect(personalNotices.filter(([, body]) => body.includes('首脑从'))).toHaveLength(2)
      // 首脑直接回复了预算问题，并新来独立任务B，再离线会再次提醒
      await groups.send(owner, group.id, { kind: 'message', body: '预算按口径走', replyToId: budgetAsk.message.id, fromAgent: 'claude', requestId: 'edge-budget-ans' })
      await groups.send(owner, group.id, { kind: 'task', body: '新来的独立任务B', assignees: [{ id: owner.id, agent: 'claude' }], requestId: 'edge-task-2' })
      vi.advanceTimersByTime(10 * 60_000 + 1)
      await goals.tick()
      expect(personalNotices.filter(([, body]) => body.includes('首脑从'))).toHaveLength(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it('首脑有过群操作但仍在宽限内掉线时十分钟即收到本人通知', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { groups, goals, personalMessages } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: '首脑宽限掉线', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'lead-grace-offline' })
    const task = await groups.send(owner, group.id, { kind: 'task', body: '首脑活', assignees: [{ id: owner.id, agent: 'claude' }], requestId: 'lead-grace-task' })
    await goals.wait(owner, group.id, { agent: 'claude', session: 'c1', hold: 0 })
    await groups.send(owner, group.id, { kind: 'message', body: '首脑刚刚有动作', requestId: 'lead-grace-action' })
    await groups.goalTransaction(owner, group.id, async ctx => {
      const seat = ctx.d.seats.find(row => row.agent === 'claude')
      seat.seen_at = new Date(Date.now() - 10 * 60_000 - 1)
      seat.grace_until = new Date(Date.now() + 20 * 60_000)
      const state = ctx.d.states.find(row => row.message_id === task.message.id)
      state.claimed_at = new Date(Date.now() - 11 * 60_000)
      ctx.changed()
    })
    await goals.read(owner, group.id)
    expect((await personalMessages.list(owner.id, { unread: true })).filter(row => row.body.includes('首脑从'))).toHaveLength(1)
    vi.useRealTimers()
  })

  it('首脑取走活后十分钟没有动作给本人发一条未处理通知', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { groups, goals, personalNotices, personalMessages } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: '首脑未处理通知', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'lead-stale-notice' })
    const task = await groups.send(owner, group.id, { kind: 'task', body: '首脑要处理', assignees: [{ id: owner.id, agent: 'claude' }], requestId: 'lead-stale-task' })
    const taken = await goals.wait(owner, group.id, { agent: 'claude', session: 'c1', hold: 0 })
    await groups.goalTransaction(owner, group.id, async ctx => {
      const state = ctx.d.states.find(row => row.message_id === task.message.id)
      state.claimed_at = new Date(Date.now() - 10 * 60_000 - 1)
      ctx.d.seats.find(row => row.agent === 'claude').seen_at = new Date()
      ctx.changed()
    })
    await goals.read(owner, group.id)
    expect(personalNotices).toHaveLength(1)
    expect(personalNotices[0][1]).toContain('1 件活已经取走')
    const inbox = await personalMessages.list(owner.id, { unread: true })
    expect(inbox).toHaveLength(1)
    expect(inbox[0]).toMatchObject({ fromId: SYSTEM.id, fromName: SYSTEM.name, toId: owner.id })
    expect((await goals.wait(owner, group.id, { agent: 'claude', session: 'c1', after: taken.cursor, hold: 0 })).events).toHaveLength(0)
    await goals.read(owner, group.id)
    expect(personalNotices).toHaveLength(1)
    vi.useRealTimers()
  })

  it('AG 回报后还没回到等待时算在干活，不判掉线；重新等待恢复待命', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const { groups, goals } = fixture()
      const group = await ownGroup(groups)
      await goals.start(owner, group.id, { title: '回报后', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'grace-finished' })
      await goals.join(owner, group.id, { agent: 'antigravity', session: 'a1' })
      const task = await groups.send(owner, group.id, { kind: 'task', body: '完成后仍在干活', fromAgent: 'claude', assignees: [{ id: owner.id, agent: 'antigravity' }], requestId: 'grace-finished-task' })
      const taken = await goals.wait(owner, group.id, { agent: 'antigravity', session: 'a1', hold: 0 })
      await groups.mutate(owner, group.id, task.message.id, 'state', { state: 'done', note: '完成', fromAgent: 'antigravity', requestId: 'grace-finished-report' })
      vi.advanceTimersByTime(100_000)
      expect((await goals.read(owner, group.id)).seats.find(item => item.agent === 'antigravity').state).toBe('busy')
      await goals.tick()
      expect((await groups.detail(owner, group.id, { limit: 50 })).messages.filter(message => message.goalSeat?.agent === 'antigravity' && message.goalWhat === 'offline')).toHaveLength(0)
      await goals.wait(owner, group.id, { agent: 'antigravity', session: 'a1', after: taken.cursor, hold: 0, peek: 1, busy: 0 })
      expect((await goals.read(owner, group.id)).seats.find(item => item.agent === 'antigravity')).toMatchObject({ state: 'standby', waiting: true })
    } finally {
      vi.useRealTimers()
    }
  })

  it('到期后还在等的席位收到结束事件', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: '到期通知', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'expired-event' })
    const joined = await goals.join(owner, group.id, { agent: 'codex', session: 'x1' })
    await groups.goalTransaction(owner, group.id, async ctx => { ctx.d.goals[0].expires_at = new Date(Date.now() - 1) })
    await goals.tick()
    const result = await goals.wait(owner, group.id, { agent: 'codex', session: 'x1', after: joined.cursor, hold: 0 })
    expect(result.goal.state).toBe('expired')
    expect(result.events.map(event => event.type)).toEqual(['closed'])
  })

  it('等待翻页时不会因为事务开头载入的晚期任务跳过中间席位任务', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: '翻页', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'page-goal' })
    const joined = await goals.join(owner, group.id, { agent: 'codex', session: 'x1' })
    await groups.send(owner, group.id, { kind: 'task', body: 'Claude 先做', assignees: [{ id: owner.id, agent: 'claude' }], requestId: 'late-open' })
    for (let i = 0; i < 125; i++) await groups.send(owner, group.id, { kind: 'message', body: `普通消息 ${i}`, requestId: `page-before-${i}` })
    const target = await groups.send(owner, group.id, { kind: 'task', body: 'Codex 中间任务', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'middle-task' })
    for (let i = 0; i < 125; i++) await groups.send(owner, group.id, { kind: 'message', body: `后续消息 ${i}`, requestId: `page-after-${i}` })
    const first = await goals.wait(owner, group.id, { agent: 'codex', session: 'x1', after: joined.cursor, hold: 0 })
    expect(first.events.map(event => event.messageId)).toContain(target.message.id)
    const second = await goals.wait(owner, group.id, { agent: 'codex', session: 'x1', after: first.cursor, hold: 0 })
    expect(second.events).toEqual([])
  })

  it('位置落后一千多条时 Codex 和 Antigravity 仍能取到完整任务且只返回一条', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: '长历史取活', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'long-task-goal' })
    const codex = await goals.join(owner, group.id, { agent: 'codex', session: 'long-codex' })
    const antigravity = await goals.join(owner, group.id, { agent: 'antigravity', session: 'long-antigravity' })
    await groups.send(owner, group.id, {
      kind: 'task', body: '先取一次', assignees: [{ id: owner.id, agent: 'codex' }, { id: owner.id, agent: 'antigravity' }], requestId: 'long-task-seed',
    })
    await goals.wait(owner, group.id, { agent: 'codex', session: 'long-codex', after: codex.cursor, hold: 0 })
    await goals.wait(owner, group.id, { agent: 'antigravity', session: 'long-antigravity', after: antigravity.cursor, hold: 0 })
    await groups.goalTransaction(owner, group.id, async ctx => {
      for (let i = 0; i < 1200; i++) ctx.append({ id: owner.id, name: owner.name, kind: 'user' }, {
        kind: 'message', body: `长历史普通消息 ${i}`, from_agent: 'claude', request_id: `long-history-${i}`,
        mentions_json: [], attachments_json: [], marks_json: {},
      })
    })
    const target = await groups.send(owner, group.id, {
      kind: 'task', body: '长历史后面的完整任务正文', assignees: [{ id: owner.id, agent: 'codex' }, { id: owner.id, agent: 'antigravity' }], requestId: 'long-task-target',
    })
    for (const [agent, session, after] of [['codex', 'long-codex', codex.cursor], ['antigravity', 'long-antigravity', antigravity.cursor]]) {
      const seen = await goals.wait(owner, group.id, { agent, session, after, peek: 1, busy: 0, hold: 3 })
      expect(seen.events.filter(event => event.messageId === target.message.id)).toHaveLength(1)
      const taken = await goals.wait(owner, group.id, { agent, session, after, peek: 0, hold: 0 })
      expect(taken.events.filter(event => event.messageId === target.message.id)).toHaveLength(1)
      expect(taken.events.find(event => event.messageId === target.message.id).text).toBe('长历史后面的完整任务正文')
    }
    await groups.goalTransaction(owner, group.id, async ctx => {
      for (const agent of ['codex', 'antigravity']) {
        const state = ctx.d.states.find(item => item.message_id === target.message.id && item.agent === agent)
        expect(state.claimed_at).toBeTruthy()
      }
    })
  })

  it('翻页达到上限时保留 scanMore，继续取活不漏不重复', async () => {
    const { groups } = fixture()
    const goals = createGroupGoals({ groups, enabled: true, maxActiveScanTransactions: 2 })
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: '分页上限', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'scan-limit-goal' })
    const seat = await goals.join(owner, group.id, { agent: 'codex', session: 'scan-limit-codex' })
    await groups.send(owner, group.id, { kind: 'task', body: '分页种子', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'scan-limit-seed' })
    await goals.wait(owner, group.id, { agent: 'codex', session: 'scan-limit-codex', after: seat.cursor, hold: 0 })
    await groups.goalTransaction(owner, group.id, async ctx => {
      for (let i = 0; i < 2500; i++) ctx.append({ id: owner.id, name: owner.name, kind: 'user' }, {
        kind: 'message', body: `分页无关消息 ${i}`, from_agent: 'claude', request_id: `scan-limit-history-${i}`,
        mentions_json: [], attachments_json: [], marks_json: {},
      })
    })
    const target = await groups.send(owner, group.id, { kind: 'task', body: '分页上限后的完整任务', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'scan-limit-target' })
    const first = await goals.wait(owner, group.id, { agent: 'codex', session: 'scan-limit-codex', after: seat.cursor, peek: 0, hold: 0 })
    expect(first.events).toEqual([])
    expect(first.scanMore).toBe(true)
    expect(first.cursor).toBeGreaterThan(seat.cursor + 1800)
    await groups.goalTransaction(owner, group.id, async ctx => {
      const state = ctx.d.states.find(item => item.message_id === target.message.id && item.agent === 'codex')
      expect(state.claimed_at).toBeNull()
    })
    let cursor = first.cursor
    let taken
    for (let attempt = 0; attempt < 3; attempt++) {
      taken = await goals.wait(owner, group.id, { agent: 'codex', session: 'scan-limit-codex', after: cursor, peek: 0, hold: 0 })
      cursor = taken.cursor
      if (taken.events.length) break
      expect(taken.scanMore).toBe(true)
    }
    const events = taken.events.filter(event => event.messageId === target.message.id)
    expect(events).toHaveLength(1)
    expect(events[0].text).toBe('分页上限后的完整任务')
    expect(taken.scanMore).toBeUndefined()
    await groups.goalTransaction(owner, group.id, async ctx => {
      const state = ctx.d.states.find(item => item.message_id === target.message.id && item.agent === 'codex')
      expect(state.claimed_at).toBeTruthy()
    })
  })

  it('长历史下接手和再交仍按状态取到活', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const { groups, goals } = fixture()
      const group = await ownGroup(groups)
      await goals.start(owner, group.id, { title: '长历史接手再交', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'long-state-goal' })
      const oldSeat = await goals.join(owner, group.id, { agent: 'codex', session: 'long-state-old' })
      const handoffTask = await groups.send(owner, group.id, { kind: 'task', body: '长历史接手正文', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'long-state-handoff' })
      const rehandTask = await groups.send(owner, group.id, { kind: 'task', body: '长历史再交正文', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'long-state-rehand' })
      const oldTaken = await goals.wait(owner, group.id, { agent: 'codex', session: 'long-state-old', after: oldSeat.cursor, hold: 0 })
      expect(oldTaken.events.filter(event => [handoffTask.message.id, rehandTask.message.id].includes(event.messageId))).toHaveLength(2)
      const newSeat = await goals.join(owner, group.id, { agent: 'codex', takeOver: true, session: 'long-state-new' })
      await groups.goalTransaction(owner, group.id, async ctx => {
        for (let i = 0; i < 1200; i++) ctx.append({ id: owner.id, name: owner.name, kind: 'user' }, {
          kind: 'message', body: `长历史状态消息 ${i}`, from_agent: 'claude', request_id: `long-state-history-${i}`,
          mentions_json: [], attachments_json: [], marks_json: {},
        })
      })
      const handed = await goals.wait(owner, group.id, { agent: 'codex', session: 'long-state-new', after: newSeat.cursor, hold: 0 })
      const handedEvents = handed.events.filter(event => [handoffTask.message.id, rehandTask.message.id].includes(event.messageId))
      expect(handedEvents).toHaveLength(2)
      expect(handedEvents.map(event => event.text)).toEqual(expect.arrayContaining(['长历史接手正文', '长历史再交正文']))
      vi.advanceTimersByTime(10 * 60_000 + 1)
      const seenAgain = await goals.wait(owner, group.id, { agent: 'codex', session: 'long-state-new', peek: 1, busy: 0, hold: 0.01 })
      const againEvents = seenAgain.events.filter(event => [handoffTask.message.id, rehandTask.message.id].includes(event.messageId))
      expect(againEvents).toHaveLength(2)
      expect(againEvents.every(event => event.again === true)).toBe(true)
      const takenAgain = await goals.wait(owner, group.id, { agent: 'codex', session: 'long-state-new', peek: 0, hold: 0 })
      const takenAgainEvents = takenAgain.events.filter(event => [handoffTask.message.id, rehandTask.message.id].includes(event.messageId))
      expect(takenAgainEvents).toHaveLength(2)
      expect(takenAgainEvents.map(event => event.text)).toEqual(expect.arrayContaining(['长历史接手正文', '长历史再交正文']))
    } finally {
      vi.useRealTimers()
    }
  })

  it('人先点已阅再加入时仍能取到任务', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: '已阅先行', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'read-first' })
    const task = await groups.send(owner, group.id, { kind: 'task', body: '先已阅', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'read-first-task' })
    await groups.mutate(owner, group.id, task.message.id, 'state', { state: 'read', fromAgent: 'codex', requestId: 'read-first-mark' })
    await goals.join(owner, group.id, { agent: 'codex', session: 'rf1' })
    const before = (await goals.read(owner, group.id)).seats.find(s => s.agent === 'codex')
    expect(before).toMatchObject({ queued: 1, state: 'standby' })
    expect((await goals.wait(owner, group.id, { agent: 'codex', session: 'rf1', hold: 0 })).events[0].messageId).toBe(task.message.id)
  })
  it('不带 after 连续等待只交付在线派活一次', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: '一次', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'once-goal' })
    await goals.join(owner, group.id, { agent: 'codex', session: 'once' })
    const task = await groups.send(owner, group.id, { kind: 'task', body: '一次派送', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'once-task' })
    expect((await goals.wait(owner, group.id, { agent: 'codex', session: 'once', hold: 0 })).events[0].messageId).toBe(task.message.id)
    expect((await goals.wait(owner, group.id, { agent: 'codex', session: 'once', hold: 0 })).events).toEqual([])
  })
  it('换会话时旧活带接手提示，排队活不带', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: '两件', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'two-goal' })
    await goals.join(owner, group.id, { agent: 'codex', session: 'two-1' })
    const old = await groups.send(owner, group.id, { kind: 'task', body: '旧活', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'old-held' })
    await goals.wait(owner, group.id, { agent: 'codex', session: 'two-1', hold: 0 })
    const queued = await groups.send(owner, group.id, { kind: 'task', body: '排队活', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'new-queued' })
    await goals.join(owner, group.id, { agent: 'codex', takeOver: true, session: 'two-2' })
    const events = (await goals.wait(owner, group.id, { agent: 'codex', session: 'two-2', hold: 0 })).events
    expect(events.map(e => e.messageId)).toEqual([old.message.id, queued.message.id])
    expect(events[0].how).toContain('上一个会话')
    expect(events[1].how).not.toContain('上一个会话')
  })
  it('无目标群的收起状态在目标查询后保持不变', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    const task = await groups.send(owner, group.id, { kind: 'task', body: '普通活', assignees: [owner.id], requestId: 'plain-task' })
    await groups.mutate(owner, group.id, task.message.id, 'state', { state: 'done', requestId: 'plain-done' })
    expect((await groups.list(owner)).groups.some(g => g.id === group.id)).toBe(false)
    await goals.read(owner, group.id)
    expect((await groups.list(owner)).groups.some(g => g.id === group.id)).toBe(false)
  })
  it('空等十分钟会再交一次并标记 again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: '再交', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'rehand-goal' })
    await goals.join(owner, group.id, { agent: 'codex', session: 'rehand' })
    const task = await groups.send(owner, group.id, { kind: 'task', body: '再交任务', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'rehand-task' })
    await goals.wait(owner, group.id, { agent: 'codex', session: 'rehand', hold: 0 })
    vi.advanceTimersByTime(10 * 60_000 + 1)
    const again = await goals.wait(owner, group.id, { agent: 'codex', session: 'rehand', hold: 0.01, peek: 0, busy: 0 })
    expect(again.events[0]).toMatchObject({ messageId: task.message.id, again: true })
    expect(again.events[0].how).toContain('已经十分钟没有新进度')
    vi.useRealTimers()
  })
  it('Codex 看门程序先收到再交事件，Agent 随后取到同一件活并保留 again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const { groups, goals } = fixture()
      const group = await ownGroup(groups)
      await goals.start(owner, group.id, { title: '看门再交', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'watch-rehand-goal' })
      await goals.join(owner, group.id, { agent: 'codex', session: 'watch-rehand' })
      const task = await groups.send(owner, group.id, { kind: 'task', body: '看门再交正文', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'watch-rehand-task' })
      await goals.wait(owner, group.id, { agent: 'codex', session: 'watch-rehand', peek: 0, hold: 0 })
      vi.advanceTimersByTime(10 * 60_000 + 1)
      const seen = await goals.wait(owner, group.id, { agent: 'codex', session: 'watch-rehand', peek: 1, busy: 0, hold: 0.01 })
      expect(seen.events[0]).toMatchObject({ messageId: task.message.id, again: true, text: '看门再交正文' })
      const taken = await goals.wait(owner, group.id, { agent: 'codex', session: 'watch-rehand', peek: 0, hold: 0 })
      expect(taken.events[0]).toMatchObject({ messageId: task.message.id, again: true, text: '看门再交正文' })
      expect(taken.events[0].how).toContain('取走过，还没了结')
      expect((await goals.wait(owner, group.id, { agent: 'codex', session: 'watch-rehand', peek: 1, hold: 0 })).events).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })
  it('Antigravity 看门程序先收到再交事件，Agent 随后取到同一件活并保留 again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const { groups, goals } = fixture()
      const group = await ownGroup(groups)
      await goals.start(owner, group.id, { title: '钩子再交', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'hook-rehand-goal' })
      await goals.join(owner, group.id, { agent: 'antigravity', session: 'hook-rehand' })
      const task = await groups.send(owner, group.id, { kind: 'task', body: '钩子再交正文', assignees: [{ id: owner.id, agent: 'antigravity' }], requestId: 'hook-rehand-task' })
      await goals.wait(owner, group.id, { agent: 'antigravity', session: 'hook-rehand', peek: 0, hold: 0 })
      vi.advanceTimersByTime(10 * 60_000 + 1)
      const seen = await goals.wait(owner, group.id, { agent: 'antigravity', session: 'hook-rehand', peek: 1, busy: 0, hold: 0.01 })
      expect(seen.events[0]).toMatchObject({ messageId: task.message.id, again: true, text: '钩子再交正文' })
      const taken = await goals.wait(owner, group.id, { agent: 'antigravity', session: 'hook-rehand', peek: 0, hold: 0 })
      expect(taken.events[0]).toMatchObject({ messageId: task.message.id, again: true, text: '钩子再交正文' })
      expect(taken.events[0].how).toContain('取走过，还没了结')
      expect((await goals.wait(owner, group.id, { agent: 'antigravity', session: 'hook-rehand', peek: 1, hold: 0 })).events).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })
  it('游标落后时从消息页取到再交活，仍只返回一条 again 事件', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const { groups, goals } = fixture()
      const group = await ownGroup(groups)
      await goals.start(owner, group.id, { title: '游标再交', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'cursor-rehand-goal' })
      await goals.join(owner, group.id, { agent: 'codex', session: 'cursor-rehand' })
      const task = await groups.send(owner, group.id, { kind: 'task', body: '游标再交正文', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'cursor-rehand-task' })
      await goals.wait(owner, group.id, { agent: 'codex', session: 'cursor-rehand', peek: 0, hold: 0 })
      vi.advanceTimersByTime(10 * 60_000 + 1)
      const seen = await goals.wait(owner, group.id, { agent: 'codex', session: 'cursor-rehand', peek: 1, busy: 0, hold: 0.01 })
      expect(seen.events[0]).toMatchObject({ messageId: task.message.id, again: true })
      const taken = await goals.wait(owner, group.id, { agent: 'codex', session: 'cursor-rehand', peek: 0, after: task.message.seq - 1, hold: 0 })
      expect(taken.events).toHaveLength(1)
      expect(taken.events[0]).toMatchObject({ messageId: task.message.id, again: true, text: '游标再交正文' })
      expect(taken.events[0].how).toContain('取走过，还没了结')
    } finally {
      vi.useRealTimers()
    }
  })
  it('从未取走的活再叫后，Agent 第一次取到时不带 again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const { groups, goals } = fixture()
      const group = await ownGroup(groups)
      await goals.start(owner, group.id, { title: '未取再叫', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'unclaimed-rehand-regression-goal' })
      await goals.join(owner, group.id, { agent: 'codex', session: 'unclaimed-rehand-regression' })
      const task = await groups.send(owner, group.id, { kind: 'task', body: '未取再叫正文', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'unclaimed-rehand-regression-task' })
      const first = await goals.wait(owner, group.id, { agent: 'codex', session: 'unclaimed-rehand-regression', peek: 1, hold: 0 })
      expect(first.events[0]).toMatchObject({ messageId: task.message.id })
      vi.advanceTimersByTime(10 * 60_000 + 1)
      const seen = await goals.wait(owner, group.id, { agent: 'codex', session: 'unclaimed-rehand-regression', peek: 1, busy: 0, hold: 0.01 })
      expect(seen.events[0]).toMatchObject({ messageId: task.message.id })
      expect(seen.events[0]).not.toHaveProperty('again')
      const taken = await goals.wait(owner, group.id, { agent: 'codex', session: 'unclaimed-rehand-regression', peek: 0, hold: 0 })
      expect(taken.events[0]).toMatchObject({ messageId: task.message.id, text: '未取再叫正文' })
      expect(taken.events[0]).not.toHaveProperty('again')
      expect(taken.events[0].how).not.toContain('取走过，还没了结')
    } finally {
      vi.useRealTimers()
    }
  })
  it('timeout 0 只查看 holding，不触发再交', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: '不再交', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'peek-goal' })
    await goals.join(owner, group.id, { agent: 'codex', session: 'peek' })
    const task = await groups.send(owner, group.id, { kind: 'task', body: '查看', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'peek-task' })
    await goals.wait(owner, group.id, { agent: 'codex', session: 'peek', hold: 0 })
    vi.advanceTimersByTime(11 * 60_000)
    const peek = await goals.wait(owner, group.id, { agent: 'codex', session: 'peek', hold: 0, busy: 0 })
    expect(peek.events).toEqual([])
    expect(peek.holding[0].messageId).toBe(task.message.id)
    vi.useRealTimers()
  })
  it('了结任务后 holding 和再交付都消失', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: '已了结', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'done-goal' })
    await goals.join(owner, group.id, { agent: 'codex', session: 'done' })
    const task = await groups.send(owner, group.id, { kind: 'task', body: '完成', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'done-task' })
    await goals.wait(owner, group.id, { agent: 'codex', session: 'done', hold: 0 })
    await groups.mutate(owner, group.id, task.message.id, 'state', { state: 'done', fromAgent: 'codex', requestId: 'done-report' })
    vi.advanceTimersByTime(20 * 60_000)
    const result = await goals.wait(owner, group.id, { agent: 'codex', session: 'done', hold: 0 })
    expect(result.holding).toEqual([])
    expect(result.events).toEqual([])
    vi.useRealTimers()
  })

  it('取消的指派在席位取走前不会生成事件', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: '取消', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'cancel-goal' })
    const joined = await goals.join(owner, group.id, { agent: 'codex', session: 'x1' })
    const task = await groups.send(owner, group.id, { kind: 'task', body: '取消的活', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'cancel-task' })
    await groups.mutate(owner, group.id, task.message.id, 'assignees', { cancel: [owner.id] })
    const result = await goals.wait(owner, group.id, { agent: 'codex', session: 'x1', after: joined.cursor, hold: 0 })
    expect(result.events).toEqual([])
  })

  it('只读成员和已归档群不能开目标或关闭目标', async () => {
    const store = createMemoryGroupStore()
    const groups = createGroups({
      store,
      identity: { getUser: async id => users.find(user => user.id === id) },
      accessible: async user => [{ project: { id: 'p', name: '项目' }, role: user.id === owner.id ? 'owner' : 'viewer' }],
      projectMembers: async () => users.map(user => ({ ...user, role: user.id === owner.id ? 'owner' : 'viewer' })),
      goalsEnabled: true,
    })
    const goals = createGroupGoals({ groups, enabled: true })
    const group = (await groups.create(owner, { name: '只读目标', purpose: '', projectId: 'p', memberIds: [other.id] })).group
    await expect(goals.start(other, group.id, { title: '不应开启', doneWhen: '', agent: 'claude', session: 'v', requestId: 'viewer-start' })).rejects.toMatchObject({ statusCode: 403, code: 'GOAL_FORBIDDEN' })
    await goals.start(owner, group.id, { title: '归档', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'archive-goal' })
    await groups.goalTransaction(owner, group.id, async ctx => { ctx.d.group.archived_at = new Date(); ctx.changed() })
    await expect(goals.close(owner, group.id, { outcome: 'done', summary: '不应关闭' })).rejects.toMatchObject({ statusCode: 403, code: 'GOAL_FORBIDDEN' })
  })

  it('同一请求重试开目标返回首脑席位的加入位置', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    const input = { title: '幂等', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'same-start' }
    const first = await goals.start(owner, group.id, input)
    await goals.join(owner, group.id, { agent: 'codex', session: 'x1' })
    await groups.send(owner, group.id, { kind: 'message', body: '后续', requestId: 'after-start' })
    const retry = await goals.start(owner, group.id, input)
    expect(retry.cursor).toBe(first.cursor)
  })

  it('两个 Agent 同时启动自己的目标只创建一个个人群', async () => {
    const { groups, goals } = fixture()
    const input = { title: '并发个人目标', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'agent-start-1' }
    const [a, b] = await Promise.allSettled([goals.startSelf(owner, input), goals.startSelf(owner, { ...input, agent: 'codex', session: 'x1', requestId: 'agent-start-2' })])
    expect(a.status === 'fulfilled' || b.status === 'fulfilled').toBe(true)
    expect([a, b].filter(result => result.status === 'rejected').map(result => result.reason.code)).toContain('GOAL_ACTIVE')
    expect((await groups.list(owner, { all: true })).groups.filter(item => item.kind === 'topic' && item.createdBy.id === owner.id)).toHaveLength(1)
  })

  it('接管首脑时会同时校验原首脑的 Agent 类型', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: '接管校验', doneWhen: '', agent: 'claude', session: 'same', requestId: 'lead-agent-check' })
    await expect(goals.lead(owner, group.id, { agent: 'codex', session: 'same' })).rejects.toMatchObject({ code: 'GOAL_LEAD_BUSY' })
  })

  it('目标结束后还来等的会话立刻得到结束，不挂着，也不会被告知还在进行', async () => {
    const store = createMemoryGroupStore()
    const groups = createGroups({
      store,
      identity: { getUser: async id => users.find(user => user.id === id) },
      accessible: async user => [{ project: { id: 'p', name: '项目' }, role: user.id === owner.id ? 'owner' : 'member' }],
      projectMembers: async () => users.map(user => ({ ...user, role: user.id === owner.id ? 'owner' : 'member' })),
      goalsEnabled: true,
    })
    const goals = createGroupGoals({ groups, enabled: true, stepMs: 5 })
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: '结束后', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'after-end' })
    const joined = await goals.join(owner, group.id, { agent: 'codex', session: 'x1' })
    await goals.close(owner, group.id, { outcome: 'done', summary: '做完了' })
    const last = await goals.wait(owner, group.id, { agent: 'codex', session: 'x1', after: joined.cursor, hold: 5 })
    expect(last.events.map(event => event.type)).toEqual(['closed'])
    expect(last.goal.state).toBe('done')
    const began = Date.now()
    const again = await goals.wait(owner, group.id, { agent: 'codex', session: 'x1', after: last.cursor, hold: 5 })
    expect(Date.now() - began).toBeLessThan(2000)
    expect(again).toMatchObject({ events: [], goal: { state: 'done' } })
  })

  it('只对指定的人开：名单外的人所有目标接口都是尚未开放，名单里的人照常用', async () => {
    const store = createMemoryGroupStore()
    const groups = createGroups({
      store,
      identity: { getUser: async id => users.find(user => user.id === id) },
      accessible: async user => [{ project: { id: 'p', name: '项目' }, role: user.id === owner.id ? 'owner' : 'member' }],
      projectMembers: async () => users.map(user => ({ ...user, role: user.id === owner.id ? 'owner' : 'member' })),
      goalsEnabled: true,
    })
    const goals = createGroupGoals({ groups, enabled: true, allowed: async person => person.id === owner.id })
    const group = (await groups.create(owner, { name: '试点', purpose: '', memberIds: [other.id] })).group
    expect(await goals.availableFor(owner)).toBe(true)
    expect(await goals.availableFor(other)).toBe(false)
    const closed = { statusCode: 503, code: 'GOAL_UNAVAILABLE' }
    await expect(goals.start(other, group.id, { title: '不该开', doneWhen: '', agent: 'claude', session: 'o1', requestId: 'pilot-out' })).rejects.toMatchObject(closed)
    await expect(goals.startSelf(other, { title: '不该开', doneWhen: '', agent: 'claude', session: 'o1', requestId: 'pilot-out-self' })).rejects.toMatchObject(closed)
    await expect(goals.mine(other)).rejects.toMatchObject(closed)
    await goals.start(owner, group.id, { title: '试点目标', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'pilot-in' })
    await expect(goals.read(other, group.id)).rejects.toMatchObject(closed)
    await expect(goals.wait(other, group.id, { agent: 'claude', session: 'o1', hold: 0 })).rejects.toMatchObject(closed)
    expect((await goals.read(owner, group.id)).goal.state).toBe('running')
    // The sweep that closes expired goals has no person and is not held back by the list.
    await groups.goalTransaction(owner, group.id, async ctx => { ctx.d.goals[0].expires_at = new Date(Date.now() - 1) })
    expect(await goals.tick()).toBe(1)
  })

  it('同一请求重试开目标，首脑换过 Agent 以后拿到的仍是目标开始的位置', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    const input = { title: '换首脑后重试', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'retry-after-takeover' }
    const first = await goals.start(owner, group.id, input)
    await groups.goalTransaction(owner, group.id, async ctx => { ctx.d.goals[0].lead_heartbeat = new Date(Date.now() - 100000) })
    const taken = await goals.lead(owner, group.id, { agent: 'codex', session: 'x1' })
    expect(taken.cursor).toBeGreaterThan(first.cursor)
    expect((await goals.start(owner, group.id, input)).cursor).toBe(first.cursor)
  })

  it('首脑收到回报：给的是核对和退回的办法，带着是哪种 Agent 回的', async () => {
    // 真实验收里抓到的：回报同时也是「回复了首脑派的那条活」，曾经被当成普通回复，只说了一句按内容处理。
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    const started = await goals.start(owner, group.id, { title: '回报怎么办', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'report-how' })
    await goals.join(owner, group.id, { agent: 'codex', session: 'x1' })
    const task = await groups.send(owner, group.id, { kind: 'task', body: '写个文件', fromAgent: 'claude', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'report-how-task' })
    await groups.mutate(owner, group.id, task.message.id, 'state', { state: 'done', note: '写好了', fromAgent: 'codex', requestId: 'report-how-done' })
    const result = await goals.wait(owner, group.id, { agent: 'claude', session: 'c1', after: started.cursor, hold: 0 })
    const report = result.events.find(event => event.type === 'report')
    expect(report.from).toMatchObject({ agent: 'codex' })
    expect(report.how).toContain('回报了')
    expect(report.how).toContain('--task --agent codex --reply-to')
    expect(report.how).toContain('密码、密钥、令牌')
    expect(report.how).not.toContain('回复了你')
  })

  it('结束前群里说了很多话，席位从很早的位置来等，照样拿到结束通知', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: '话很多', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'long-before-end' })
    const joined = await goals.join(owner, group.id, { agent: 'codex', session: 'x1' })
    // More than ten pages a transaction and five transactions would have read: 5000 messages.
    await groups.goalTransaction(owner, group.id, async ctx => {
      for (let i = 0; i < 5200; i++) ctx.append({ id: owner.id, name: owner.name, kind: 'user' }, { kind: 'message', body: `闲话 ${i}`, from_agent: 'claude', request_id: `chatter-${i}`, mentions_json: [], attachments_json: [], marks_json: {} })
    })
    await goals.close(owner, group.id, { outcome: 'done', summary: '完了' })
    const result = await goals.wait(owner, group.id, { agent: 'codex', session: 'x1', after: joined.cursor, hold: 0 })
    expect(result.goal.state).toBe('done')
    expect(result.events.map(event => event.type)).toEqual(['closed'])
    expect(result.events[0].text).toContain('完了')
    const again = await goals.wait(owner, group.id, { agent: 'codex', session: 'x1', after: result.cursor, hold: 0 })
    expect(again).toMatchObject({ events: [], goal: { state: 'done' } })
  })

  it('连换两次会话，中间那个会话没取过，旧活仍带接手提示', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: '连续接手', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'handoff-chain-goal' })
    await goals.join(owner, group.id, { agent: 'codex', session: 'x1' })
    const task = await groups.send(owner, group.id, { kind: 'task', body: '连续接手的活', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'handoff-chain-task' })
    await goals.wait(owner, group.id, { agent: 'codex', session: 'x1', hold: 0 })
    await goals.join(owner, group.id, { agent: 'codex', takeOver: true, session: 'x2' })
    await goals.join(owner, group.id, { agent: 'codex', takeOver: true, session: 'x3' })
    const result = await goals.wait(owner, group.id, { agent: 'codex', session: 'x3', hold: 0 })
    expect(result.events[0].messageId).toBe(task.message.id)
    expect(result.events[0].how).toContain('上一个会话取走过')
  })

  it('首脑换会话接管后，旧会话取走没了结的活会重新交给新会话', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: '首脑接手', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'lead-handoff-goal' })
    const task = await groups.send(owner, group.id, { kind: 'task', body: '首脑旧活', assignees: [{ id: owner.id, agent: 'claude' }], requestId: 'lead-handoff-task' })
    await goals.wait(owner, group.id, { agent: 'claude', session: 'c1', hold: 0 })
    await groups.goalTransaction(owner, group.id, async ctx => { ctx.d.goals[0].lead_heartbeat = new Date(Date.now() - 100000); ctx.d.seats[0].seen_at = new Date(Date.now() - 100000); ctx.changed() })
    await goals.lead(owner, group.id, { agent: 'claude', session: 'c2' })
    const result = await goals.wait(owner, group.id, { agent: 'claude', session: 'c2', hold: 0 })
    expect(result.events.find(event => event.messageId === task.message.id).how).toContain('上一个会话取走过')
    await goals.join(owner, group.id, { agent: 'codex', session: 'lead-codex' })
    const codexTask = await groups.send(owner, group.id, { kind: 'task', body: 'Codex 接管前的活', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'lead-codex-task' })
    const codexTaken = await goals.wait(owner, group.id, { agent: 'codex', session: 'lead-codex', hold: 0 })
    expect(codexTaken.events.find(event => event.messageId === codexTask.message.id)).toBeDefined()
    await groups.goalTransaction(owner, group.id, async ctx => { ctx.d.goals[0].lead_heartbeat = new Date(Date.now() - 100000); ctx.changed() })
    await goals.lead(owner, group.id, { agent: 'codex', session: 'lead-codex' })
    const codexLead = await goals.wait(owner, group.id, { agent: 'codex', session: 'lead-codex', hold: 0 })
    expect(codexLead.events.find(event => event.messageId === codexTask.message.id)).toBeUndefined()
    expect(codexLead.holding.some(item => item.messageId === codexTask.message.id)).toBe(true)
  })

  it('没有目标的群：最后一件活了结时收起，有人说话后恢复', async () => {
    const { groups } = fixture()
    const group = await ownGroup(groups)
    const task = await groups.send(owner, group.id, { kind: 'task', body: '普通任务', assignees: [owner.id], requestId: 'plain-settle-task' })
    await groups.mutate(owner, group.id, task.message.id, 'state', { state: 'done', requestId: 'plain-settle-done' })
    expect((await groups.list(owner)).groups.some(item => item.id === group.id)).toBe(false)
    await groups.send(owner, group.id, { kind: 'message', body: '恢复显示', requestId: 'plain-restore' })
    expect((await groups.list(owner)).groups.some(item => item.id === group.id)).toBe(true)
  })

  it('目标到期后活都了结的群按原规矩收起', async () => {
    vi.useFakeTimers()
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: '到期收起', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'expire-settle-goal' })
    const task = await groups.send(owner, group.id, { kind: 'task', body: '到期前完成', assignees: [{ id: owner.id, agent: 'claude' }], requestId: 'expire-settle-task' })
    await groups.mutate(owner, group.id, task.message.id, 'state', { state: 'done', fromAgent: 'claude', requestId: 'expire-settle-done' })
    await groups.goalTransaction(owner, group.id, async ctx => { ctx.d.goals[0].expires_at = new Date(Date.now() - 1); ctx.changed() })
    await goals.tick()
    expect((await groups.list(owner)).groups.some(item => item.id === group.id)).toBe(false)
    vi.useRealTimers()
  })
  it('目标到期后仍有未了结的活，群按原规矩保持显示', async () => {
    vi.useFakeTimers()
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: '到期有活', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'expire-open-goal' })
    await groups.send(owner, group.id, { kind: 'task', body: '到期后未完成', assignees: [{ id: owner.id, agent: 'claude' }], requestId: 'expire-open-task' })
    await groups.goalTransaction(owner, group.id, async ctx => { ctx.d.goals[0].expires_at = new Date(Date.now() - 1); ctx.changed() })
    await goals.tick()
    expect((await groups.list(owner)).groups.some(item => item.id === group.id)).toBe(true)
    vi.useRealTimers()
  })

  it('派给还没加入的席位：返回里带 seatJoined false，席位加入后不带', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: 'seatJoined', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'seat-joined-goal' })
    const first = await groups.send(owner, group.id, { kind: 'task', body: '先排队', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'seat-joined-first' })
    expect(first.message.task.people.find(person => person.agent === 'codex')).toMatchObject({ seatJoined: false })
    await goals.join(owner, group.id, { agent: 'codex', session: 'sj1' })
    const second = await groups.send(owner, group.id, { kind: 'task', body: '已加入', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'seat-joined-second' })
    expect(second.message.task.people.find(person => person.agent === 'codex')).not.toHaveProperty('seatJoined')
  })

  it('seatJoined 只出现在派活和追加指派的返回里，详情和列表里没有', async () => {
    const { groups, goals } = fixture()
    const group = (await groups.create(owner, { name: '字段范围', purpose: '目标', memberIds: [other.id] })).group
    await goals.start(owner, group.id, { title: '字段范围', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'seat-field-goal' })
    const sent = await groups.send(owner, group.id, { kind: 'task', body: '字段测试', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'seat-field-task' })
    expect(sent.message.task.people[0]).toMatchObject({ agent: 'codex', seatJoined: false })
    const detail = await groups.detail(owner, group.id, { limit: 20 })
    expect(detail.messages.find(message => message.id === sent.message.id).task.people[0]).not.toHaveProperty('seatJoined')
    const goal = await goals.read(owner, group.id)
    expect(goal.openTasks.find(message => message.id === sent.message.id).task.people[0]).not.toHaveProperty('seatJoined')
  })

  it('再交之后回过 working，十分钟内不再交，再过十分钟交第二次', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: '再交进度', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'rehand-working-goal' })
    await goals.join(owner, group.id, { agent: 'codex', session: 'rw1' })
    const task = await groups.send(owner, group.id, { kind: 'task', body: '再交进度任务', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'rehand-working-task' })
    await goals.wait(owner, group.id, { agent: 'codex', session: 'rw1', hold: 0 })
    vi.advanceTimersByTime(10 * 60_000 + 1)
    expect((await goals.wait(owner, group.id, { agent: 'codex', session: 'rw1', hold: 0.01, peek: 0, busy: 0 })).events[0]).toMatchObject({ messageId: task.message.id, again: true })
    await groups.mutate(owner, group.id, task.message.id, 'state', { state: 'working', fromAgent: 'codex', requestId: 'rehand-working-report' })
    vi.advanceTimersByTime(9 * 60_000)
    expect((await goals.wait(owner, group.id, { agent: 'codex', session: 'rw1', hold: 0.01, peek: 0, busy: 0 })).events).toEqual([])
    vi.advanceTimersByTime(2 * 60_000)
    expect((await goals.wait(owner, group.id, { agent: 'codex', session: 'rw1', hold: 0.01, peek: 0, busy: 0 })).events[0]).toMatchObject({ messageId: task.message.id, again: true })
    vi.useRealTimers()
  })

  it('再交两次后不再交，首脑只收到一次提醒，空等的席位不会因为这条提醒被叫醒', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    const started = await goals.start(owner, group.id, { title: '再交提醒', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'rehand-warning-goal' })
    await goals.join(owner, group.id, { agent: 'codex', session: 'rw2' })
    const task = await groups.send(owner, group.id, { kind: 'task', body: '再交提醒任务', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'rehand-warning-task' })
    await goals.wait(owner, group.id, { agent: 'codex', session: 'rw2', hold: 0 })
    vi.advanceTimersByTime(10 * 60_000 + 1)
    await goals.wait(owner, group.id, { agent: 'codex', session: 'rw2', hold: 0.01, peek: 0, busy: 0 })
    vi.advanceTimersByTime(10 * 60_000 + 1)
    await goals.wait(owner, group.id, { agent: 'codex', session: 'rw2', hold: 0.01, peek: 0, busy: 0 })
    vi.advanceTimersByTime(10 * 60_000 + 1)
    expect((await goals.wait(owner, group.id, { agent: 'codex', session: 'rw2', hold: 0.01, peek: 0, busy: 0 })).events).toEqual([])
    const lead = await goals.wait(owner, group.id, { agent: 'claude', session: 'c1', after: started.cursor, hold: 0 })
    expect(lead.events.filter(event => event.text.includes('提醒过两次'))).toHaveLength(1)
    vi.advanceTimersByTime(10 * 60_000)
    expect((await goals.wait(owner, group.id, { agent: 'codex', session: 'rw2', hold: 0.01, peek: 0, busy: 0 })).events).toEqual([])
    vi.useRealTimers()
  }, 15000)

  it('首脑收到再交提醒时，给的是怎么查、怎么叫它的办法', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    const started = await goals.start(owner, group.id, { title: '再交办法', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'rehand-how-goal' })
    await goals.join(owner, group.id, { agent: 'codex', session: 'rh1' })
    await groups.send(owner, group.id, { kind: 'task', body: '再交办法任务', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'rehand-how-task' })
    await goals.wait(owner, group.id, { agent: 'codex', session: 'rh1', hold: 0 })
    vi.advanceTimersByTime(10 * 60_000 + 1)
    await goals.wait(owner, group.id, { agent: 'codex', session: 'rh1', hold: 0.01, peek: 0, busy: 0 })
    vi.advanceTimersByTime(10 * 60_000 + 1)
    await goals.wait(owner, group.id, { agent: 'codex', session: 'rh1', hold: 0.01, peek: 0, busy: 0 })
    vi.advanceTimersByTime(10 * 60_000 + 1)
    await goals.wait(owner, group.id, { agent: 'codex', session: 'rh1', hold: 0.01, peek: 0, busy: 0 })
    const lead = await goals.wait(owner, group.id, { agent: 'claude', session: 'c1', after: started.cursor, hold: 0 })
    expect(lead.events.find(event => event.text.includes('提醒过两次'))?.how || lead.events.find(event => event.type === 'seat')?.how).toContain('goal ' + group.id)
    vi.useRealTimers()
  })

  it('席位在干活时过了十分钟也不会被再交', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: '干活不再交', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'working-no-rehand-goal' })
    await goals.join(owner, group.id, { agent: 'codex', session: 'wnr1' })
    const task = await groups.send(owner, group.id, { kind: 'task', body: '持续工作', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'working-no-rehand-task' })
    await goals.wait(owner, group.id, { agent: 'codex', session: 'wnr1', hold: 0 })
    vi.advanceTimersByTime(15 * 60_000)
    expect((await goals.wait(owner, group.id, { agent: 'codex', session: 'wnr1', hold: 0 })).events).toEqual([])
    await groups.mutate(owner, group.id, task.message.id, 'state', { state: 'done', fromAgent: 'codex', requestId: 'working-no-rehand-done' })
    vi.useRealTimers()
  })

  it('Codex 席位：看门程序先看到、Agent 再取，取到的是完整的活', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: 'peek', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'peek-codex-goal' })
    await goals.join(owner, group.id, { agent: 'codex', session: 'pc1' })
    const task = await groups.send(owner, group.id, { kind: 'task', body: '完整正文', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'peek-codex-task' })
    const seen = await goals.wait(owner, group.id, { agent: 'codex', session: 'pc1', peek: 1, hold: 5 })
    const taken = await goals.wait(owner, group.id, { agent: 'codex', session: 'pc1', peek: 0, hold: 0 })
    expect(seen.events[0].messageId).toBe(task.message.id)
    expect(taken.events[0]).toMatchObject({ messageId: task.message.id, text: '完整正文' })
    expect((await goals.wait(owner, group.id, { agent: 'codex', session: 'pc1', peek: 0, hold: 0 })).events).toEqual([])
  })
  it('Antigravity 席位：钩子先看到、Agent 再取，取到的是完整的活', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: 'peek', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'peek-ag-goal' })
    await goals.join(owner, group.id, { agent: 'antigravity', session: 'pa1' })
    const task = await groups.send(owner, group.id, { kind: 'task', body: '完整正文', assignees: [{ id: owner.id, agent: 'antigravity' }], requestId: 'peek-ag-task' })
    expect((await goals.wait(owner, group.id, { agent: 'antigravity', session: 'pa1', peek: 1, hold: 5 })).events[0].messageId).toBe(task.message.id)
    expect((await goals.wait(owner, group.id, { agent: 'antigravity', session: 'pa1', peek: 0, hold: 0 })).events[0].text).toBe('完整正文')
  })
  it('看一眼不算取走：席位仍显示待命、queued 为一，宽限不开始', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: 'peek', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'peek-state-goal' })
    await goals.join(owner, group.id, { agent: 'codex', session: 'ps1' })
    await groups.send(owner, group.id, { kind: 'task', body: '排队', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'peek-state-task' })
    await goals.wait(owner, group.id, { agent: 'codex', session: 'ps1', peek: 1, hold: 0 })
    expect((await goals.read(owner, group.id)).seats.find(seat => seat.agent === 'codex')).toMatchObject({ state: 'standby', queued: 1 })
  })
  it('看一眼不会设置宽限截止时间', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: '看一眼宽限', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'peek-grace-goal' })
    await goals.join(owner, group.id, { agent: 'codex', session: 'peek-grace' })
    await groups.send(owner, group.id, { kind: 'task', body: '只看不取', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'peek-grace-task' })
    await goals.wait(owner, group.id, { agent: 'codex', session: 'peek-grace', peek: 1, hold: 0 })
    await groups.goalTransaction(owner, group.id, async ctx => {
      expect(ctx.d.seats.find(seat => seat.agent === 'codex').grace_until).toBeNull()
    })
  })
  it('同一件没取走的活只叫一次，不会每次轮询都叫', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: 'announce', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'announce-goal' })
    await goals.join(owner, group.id, { agent: 'codex', session: 'an1' })
    await groups.send(owner, group.id, { kind: 'task', body: '一次', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'announce-task' })
    expect((await goals.wait(owner, group.id, { agent: 'codex', session: 'an1', peek: 1, hold: 0 })).events).toHaveLength(1)
    expect((await goals.wait(owner, group.id, { agent: 'codex', session: 'an1', peek: 1, hold: 0 })).events).toEqual([])
  })
  it('老版本命令行不带 peek：Codex 和 Antigravity 挂着等的请求按看一眼处理，Claude 的按取走处理', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: 'fallback', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'fallback-goal' })
    await goals.join(owner, group.id, { agent: 'codex', session: 'fb1' })
    await goals.join(owner, group.id, { agent: 'antigravity', session: 'fb2' })
    const codexTask = await groups.send(owner, group.id, { kind: 'task', body: '兼容 Codex', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'fallback-codex-task' })
    const gravityTask = await groups.send(owner, group.id, { kind: 'task', body: '兼容 Antigravity', assignees: [{ id: owner.id, agent: 'antigravity' }], requestId: 'fallback-gravity-task' })
    const codex = await goals.wait(owner, group.id, { agent: 'codex', session: 'fb1', hold: 1 })
    const gravity = await goals.wait(owner, group.id, { agent: 'antigravity', session: 'fb2', hold: 1 })
    expect(codex.events[0].messageId).toBe(codexTask.message.id)
    expect(codex.holding).toEqual([])
    expect(gravity.events[0].messageId).toBe(gravityTask.message.id)
    expect(gravity.holding).toEqual([])
    const stateOf = (messageId, agent) => groups.goalTransaction(owner, group.id, async ctx => {
      const row = ctx.d.states.find(item => item.message_id === messageId && item.agent === agent)
      return row ? { claimed: Boolean(row.claimed_at) } : null
    })
    expect(await stateOf(codexTask.message.id, 'codex')).toEqual({ claimed: false })
    expect(await stateOf(gravityTask.message.id, 'antigravity')).toEqual({ claimed: false })
    expect((await goals.wait(owner, group.id, { agent: 'codex', session: 'fb1', hold: 0 })).events[0].messageId).toBe(codexTask.message.id)
    expect((await goals.wait(owner, group.id, { agent: 'antigravity', session: 'fb2', hold: 0 })).events[0].messageId).toBe(gravityTask.message.id)
    expect(await stateOf(codexTask.message.id, 'codex')).toEqual({ claimed: true })
    expect(await stateOf(gravityTask.message.id, 'antigravity')).toEqual({ claimed: true })
    const claudeTask = await groups.send(owner, group.id, { kind: 'task', body: '兼容 Claude', assignees: [{ id: owner.id, agent: 'claude' }], requestId: 'fallback-claude-task' })
    const claude = await goals.wait(owner, group.id, { agent: 'claude', session: 'c1', hold: 1 })
    expect(claude.events.find(event => event.messageId === claudeTask.message.id)).toBeDefined()
    expect(claude.holding.some(item => item.messageId === claudeTask.message.id)).toBe(true)
  })
  it('预先派的活：席位加入后第一次看一眼就会叫，Agent 取得到', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: 'pre', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'pre-goal' })
    await groups.send(owner, group.id, { kind: 'task', body: '预先', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'pre-task' })
    await goals.join(owner, group.id, { agent: 'codex', session: 'pre1' })
    const seen = await goals.wait(owner, group.id, { agent: 'codex', session: 'pre1', peek: 1, hold: 0 })
    const taken = await goals.wait(owner, group.id, { agent: 'codex', session: 'pre1', peek: 0, hold: 0 })
    expect(seen.events).toHaveLength(1)
    expect(taken.events).toHaveLength(1)
    expect(taken.events[0].messageId).toBe(seen.events[0].messageId)
  })
  it('换会话交接的活会重新叫一次', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: 'handoff', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'handoff6-goal' })
    await goals.join(owner, group.id, { agent: 'codex', session: 'h1' })
    const task = await groups.send(owner, group.id, { kind: 'task', body: '交接', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'handoff6-task' })
    await goals.wait(owner, group.id, { agent: 'codex', session: 'h1', hold: 0 })
    await goals.join(owner, group.id, { agent: 'codex', takeOver: true, session: 'h2' })
    const seen = await goals.wait(owner, group.id, { agent: 'codex', session: 'h2', peek: 1, hold: 0 })
    const taken = await goals.wait(owner, group.id, { agent: 'codex', session: 'h2', peek: 0, hold: 0 })
    expect(seen.events[0].messageId).toBe(task.message.id)
    expect(taken.events[0].messageId).toBe(task.message.id)
  })
  it('叫了没来取：十分钟后再叫，两次以后告诉首脑', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    const started = await goals.start(owner, group.id, { title: '未取提醒', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'unclaimed-rehand-goal' })
    await goals.join(owner, group.id, { agent: 'codex', session: 'unclaimed-rehand' })
    const task = await groups.send(owner, group.id, { kind: 'task', body: '一直没取的活', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'unclaimed-rehand-task' })
    expect((await goals.wait(owner, group.id, { agent: 'codex', session: 'unclaimed-rehand', peek: 1, hold: 0 })).events[0].messageId).toBe(task.message.id)
    vi.advanceTimersByTime(10 * 60_000 + 1)
    const first = await goals.wait(owner, group.id, { agent: 'codex', session: 'unclaimed-rehand', peek: 1, hold: 0.01, busy: 0 })
    expect(first.events[0]).toMatchObject({ messageId: task.message.id })
    expect(first.events[0].again).toBeUndefined()
    vi.advanceTimersByTime(10 * 60_000 + 1)
    const second = await goals.wait(owner, group.id, { agent: 'codex', session: 'unclaimed-rehand', peek: 1, hold: 0.01, busy: 0 })
    expect(second.events[0]).toMatchObject({ messageId: task.message.id })
    expect(second.events[0].again).toBeUndefined()
    vi.advanceTimersByTime(10 * 60_000 + 1)
    expect((await goals.wait(owner, group.id, { agent: 'codex', session: 'unclaimed-rehand', peek: 1, hold: 0.01, busy: 0 })).events).toEqual([])
    const lead = await goals.wait(owner, group.id, { agent: 'claude', session: 'c1', after: started.cursor, hold: 0 })
    expect(lead.events.filter(event => event.text.includes('有一件活') && event.text.includes('叫了三次都没来取'))).toHaveLength(1)
    vi.useRealTimers()
  })
  it('Agent 在一轮里（busy）时不提醒，这一轮结束后才提醒', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: 'busy', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'busy-goal' })
    await goals.join(owner, group.id, { agent: 'codex', session: 'busy1' })
    await groups.send(owner, group.id, { kind: 'task', body: '忙', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'busy-task' })
    await goals.wait(owner, group.id, { agent: 'codex', session: 'busy1', peek: 0, hold: 0, busy: 1 })
    vi.advanceTimersByTime(11 * 60_000)
    expect((await goals.wait(owner, group.id, { agent: 'codex', session: 'busy1', peek: 0, hold: 0.01, busy: 1 })).events).toEqual([])
    expect((await goals.wait(owner, group.id, { agent: 'codex', session: 'busy1', peek: 0, hold: 0.01, busy: 0 })).events[0]).toMatchObject({ again: true })
    vi.useRealTimers()
  })
  it('不带 busy 的老版本命令行不会被提醒', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: 'old', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'old-busy-goal' })
    await goals.join(owner, group.id, { agent: 'codex', session: 'old1' })
    await groups.send(owner, group.id, { kind: 'task', body: '旧', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'old-busy-task' })
    await goals.wait(owner, group.id, { agent: 'codex', session: 'old1', peek: 0, hold: 0 })
    vi.advanceTimersByTime(11 * 60_000)
    expect((await goals.wait(owner, group.id, { agent: 'codex', session: 'old1', peek: 0, hold: 0.01 })).events).toEqual([])
    vi.useRealTimers()
  })
  it('waiting 跟着最近一次请求里的 busy 走，心跳过期为假', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: 'waiting', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'busy-wait-goal' })
    await goals.join(owner, group.id, { agent: 'codex', session: 'busy-wait' })
    await goals.wait(owner, group.id, { agent: 'codex', session: 'busy-wait', hold: 0, busy: 0 })
    expect((await goals.read(owner, group.id)).seats.find(seat => seat.agent === 'codex').waiting).toBe(true)
    await goals.wait(owner, group.id, { agent: 'codex', session: 'busy-wait', hold: 0 })
    expect((await goals.read(owner, group.id)).seats.find(seat => seat.agent === 'codex').waiting).toBe(true)
    await goals.wait(owner, group.id, { agent: 'codex', session: 'busy-wait', hold: 0, busy: 1 })
    expect((await goals.read(owner, group.id)).seats.find(seat => seat.agent === 'codex').waiting).toBe(false)
    await goals.wait(owner, group.id, { agent: 'codex', session: 'busy-wait', hold: 0, busy: 0 })
    vi.advanceTimersByTime(91_000)
    expect((await goals.read(owner, group.id)).seats.find(seat => seat.agent === 'codex').waiting).toBe(false)
    vi.useRealTimers()
  })
  it('自己这个 Agent 派给自己的活不会被当成新活交回来，算在手上', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: 'self', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'self-goal' })
    const task = await groups.send(owner, group.id, { kind: 'task', body: '自派', fromAgent: 'claude', assignees: [{ id: owner.id, agent: 'claude' }], requestId: 'self-task' })
    const result = await goals.wait(owner, group.id, { agent: 'claude', session: 'c1', hold: 0 })
    expect(result.events.find(event => event.messageId === task.message.id)).toBeUndefined()
    expect(result.holding.some(item => item.messageId === task.message.id)).toBe(true)
  })
  it('接手的活取走以后，再提醒时不再带上一个会话那句', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: '接手提醒', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'handoff-rehand-goal' })
    await goals.join(owner, group.id, { agent: 'codex', session: 'handoff-old' })
    const task = await groups.send(owner, group.id, { kind: 'task', body: '接手后继续', assignees: [{ id: owner.id, agent: 'codex' }], requestId: 'handoff-rehand-task' })
    await goals.wait(owner, group.id, { agent: 'codex', session: 'handoff-old', hold: 0 })
    await goals.join(owner, group.id, { agent: 'codex', takeOver: true, session: 'handoff-new' })
    await goals.wait(owner, group.id, { agent: 'codex', session: 'handoff-new', peek: 1, hold: 0 })
    await goals.wait(owner, group.id, { agent: 'codex', session: 'handoff-new', peek: 0, hold: 0 })
    vi.advanceTimersByTime(10 * 60_000 + 1)
    const again = await goals.wait(owner, group.id, { agent: 'codex', session: 'handoff-new', peek: 0, hold: 0.01, busy: 0 })
    expect(again.events.find(event => event.messageId === task.message.id).how).not.toContain('上一个会话取走过')
    vi.useRealTimers()
  })
  it('第二期邀请只允许首脑，重复邀请不重复，席位为 invited 且读接口返回 participants', async () => {
    const { groups, goals } = fixture()
    const group = (await groups.create(owner, { name: '邀请', purpose: '', memberIds: [other.id] })).group
    await goals.start(owner, group.id, { title: '邀请目标', doneWhen: '交付结果', agent: 'claude', session: 'c1', requestId: 'invite-goal' })
    await expect(goals.invite(other, group.id, { names: [owner.id] })).rejects.toMatchObject({ statusCode: 403 })
    await expect(goals.invite(owner, group.id, { names: ['不存在'] })).rejects.toSatisfy(zhSays('不在群里'))
    const first = await goals.invite(owner, group.id, { names: [other.id] })
    const second = await goals.invite(owner, group.id, { names: [other.id] })
    expect(first.invited).toEqual([other.name])
    expect(second.invited).toEqual([])
    const view = await goals.read(owner, group.id)
    expect(view.seats.find(seat => seat.userId === other.id)).toMatchObject({ state: 'invited', level: 'ask' })
    expect(view.goal.participants).toEqual(expect.arrayContaining([expect.objectContaining({ userId: other.id, state: 'invited' })]))

    const viewerFixture = fixture({ projectMembers: async () => users.map(user => ({ ...user, role: user.id === owner.id ? 'owner' : 'viewer' })) })
    const viewerGroup = (await viewerFixture.groups.create(owner, { projectId: 'p', name: '只读邀请', purpose: '', memberIds: [other.id] })).group
    await viewerFixture.goals.start(owner, viewerGroup.id, { title: '只读邀请', doneWhen: '', agent: 'claude', session: 'vc1', requestId: 'viewer-goal' })
    await expect(viewerFixture.goals.invite(owner, viewerGroup.id, { names: [other.id] })).rejects.toMatchObject({ statusCode: 403 })

    const limited = fixture({ goalOptions: { allowed: async person => person.id === owner.id } })
    const limitedGroup = (await limited.groups.create(owner, { name: '未开放邀请', purpose: '', memberIds: [other.id] })).group
    await limited.goals.start(owner, limitedGroup.id, { title: '未开放邀请', doneWhen: '', agent: 'claude', session: 'lc1', requestId: 'limited-goal' })
    await expect(limited.goals.invite(owner, limitedGroup.id, { names: [other.id] })).rejects.toMatchObject({ statusCode: 403 })
  })
  it('第二期接受拒绝和档位只作用于本人，拒绝后可以再次邀请', async () => {
    const { groups, goals } = fixture()
    const group = (await groups.create(owner, { name: '接受', purpose: '', memberIds: [other.id] })).group
    await goals.start(owner, group.id, { title: '接受目标', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'accept-goal' })
    await expect(goals.join(other, group.id, { agent: 'codex', session: 'o1' })).rejects.toMatchObject({ statusCode: 403 })
    await goals.invite(owner, group.id, { names: [other.id] })
    const joined = await goals.join(other, group.id, { agent: 'codex', session: 'o1' })
    expect(joined.seat).toMatchObject({ level: 'ask', state: 'standby' })
    await goals.level(other, group.id, { level: 'ask' })
    expect((await goals.read(owner, group.id)).seats.find(seat => seat.userId === other.id)).toMatchObject({ level: 'ask' })
    await expect(goals.level(owner, group.id, { level: 'ask' })).rejects.toMatchObject({ statusCode: 403 })
    await goals.close(owner, group.id, { outcome: 'stopped', summary: 'reset' })
    const group2 = (await groups.create(owner, { name: '拒绝', purpose: '', memberIds: [other.id] })).group
    await goals.start(owner, group2.id, { title: '拒绝目标', doneWhen: '', agent: 'claude', session: 'c2', requestId: 'decline-goal' })
    await goals.invite(owner, group2.id, { names: [other.id] })
    await goals.decline(other, group2.id, { reason: '暂不参加' })
    expect((await groups.inbox(other, { unread: true })).some(row => row.groupId === group2.id)).toBe(false)
    await expect(goals.join(other, group2.id, { agent: 'codex', session: 'o2' })).rejects.toMatchObject({ statusCode: 403 })
    expect((await goals.invite(owner, group2.id, { names: [other.id] })).invited).toEqual([other.name])
  })
  it('第二期非参与者消息、点名、派活和回报不叫醒席位，也不进入目标未结任务', async () => {
    const { groups, goals } = fixture()
    const group = (await groups.create(owner, { name: '唤醒', purpose: '', memberIds: [other.id, third.id] })).group
    await goals.start(owner, group.id, { title: '唤醒目标', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'wake-goal' })
    await goals.invite(owner, group.id, { names: [third.id] })
    await goals.join(owner, group.id, { agent: 'codex', session: 'owner-codex' })
    await goals.join(third, group.id, { agent: 'codex', session: 'third-codex' })
    const plain = await groups.send(other, group.id, { kind: 'message', body: '非参与者普通消息', requestId: 'non-participant-plain' })
    const ordinary = await groups.send(other, group.id, { kind: 'message', body: '普通消息', mentions: [owner.id], requestId: 'non-participant-message' })
    const task = await groups.send(other, group.id, { kind: 'task', body: '非参与者派活', assignees: [other.id], requestId: 'non-participant-task' })
    const parent = await groups.send(owner, group.id, { kind: 'message', body: '请回复这句', requestId: 'participant-parent' })
    const reply = await groups.send(other, group.id, { kind: 'message', body: '非参与者回复', replyToId: parent.message.id, requestId: 'non-participant-reply' })
    const lead = await goals.wait(owner, group.id, { agent: 'claude', session: 'c1', after: 0, hold: 0 })
    const ownerSeat = await goals.wait(owner, group.id, { agent: 'codex', session: 'owner-codex', after: 0, hold: 0 })
    expect(lead.events.filter(item => [plain.message.id, ordinary.message.id, reply.message.id].includes(item.messageId)).map(item => item.type)).toEqual(['message', 'mention', 'message'])
    expect(lead.events.some(item => item.messageId === task.message.id)).toBe(false)
    expect(ownerSeat.events.some(item => item.messageId === ordinary.message.id)).toBe(true)
    expect(ownerSeat.events.some(item => [plain.message.id, task.message.id, reply.message.id].includes(item.messageId))).toBe(false)
    expect((await goals.read(owner, group.id)).openTasks.some(item => item.id === task.message.id)).toBe(false)
    await groups.mutate(other, group.id, task.message.id, 'state', { state: 'done', note: '非参与者回报', requestId: 'non-participant-report' })
    const afterReport = await goals.wait(owner, group.id, { agent: 'claude', session: 'c1', after: lead.cursor, hold: 0 })
    expect(afterReport.events.some(item => item.type === 'report')).toBe(false)
    const externalTask = await groups.send(other, group.id, { kind: 'task', body: '非参与者给参与者的活', assignees: [third.id], requestId: 'non-participant-task-to-third' })
    const thirdBefore = await goals.wait(third, group.id, { agent: 'codex', session: 'third-codex', after: 0, hold: 0 })
    expect(thirdBefore.events.some(item => item.messageId === externalTask.message.id)).toBe(false)
    await groups.mutate(third, group.id, externalTask.message.id, 'state', { state: 'done', note: '参与者处理群里普通活', requestId: 'non-participant-task-report' })
    const noExternalReport = await goals.wait(owner, group.id, { agent: 'claude', session: 'c1', after: afterReport.cursor, hold: 0 })
    expect(noExternalReport.events.some(item => item.type === 'report')).toBe(false)
  })
  it('第二期参与者不能派活，首脑可预派给邀请席位且接受后取到', async () => {
    const { groups, goals } = fixture()
    const group = (await groups.create(owner, { name: '预派', purpose: '', memberIds: [other.id] })).group
    await goals.start(owner, group.id, { title: '预派目标', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'preassign-goal' })
    await goals.invite(owner, group.id, { names: [other.id] })
    await expect(goals.join(other, group.id, { agent: 'codex', session: 'o1' })).resolves.toMatchObject({ seat: { level: 'ask' } })
    await expect(groups.send(other, group.id, { kind: 'task', body: '越权派活', assignees: [owner.id], requestId: 'forbidden-task' })).rejects.toMatchObject({ statusCode: 403 })
    const group2 = (await groups.create(owner, { name: '预派未接', purpose: '', memberIds: [other.id] })).group
    await goals.start(owner, group2.id, { title: '预派未接目标', doneWhen: '', agent: 'claude', session: 'c2', requestId: 'preassign-before-join' })
    await goals.invite(owner, group2.id, { names: [other.id] })
    const task = await groups.send(owner, group2.id, { kind: 'task', body: '接受后处理', assignees: [other.id], requestId: 'preassign-task' })
    await goals.join(other, group2.id, { agent: 'codex', session: 'o2' })
    const delivered = await goals.wait(other, group2.id, { agent: 'codex', session: 'o2', hold: 0 })
    expect(delivered.events.filter(event => event.messageId === task.message.id)).toHaveLength(1)
    expect(delivered.events[0].text).toBe('接受后处理')
  })
  it('第二期接受邀请后只保留实际 Agent 席位，不保留 pending', async () => {
    const { groups, goals } = fixture()
    const group = (await groups.create(owner, { name: '席位改绑', purpose: '', memberIds: [other.id] })).group
    await goals.start(owner, group.id, { title: '席位改绑', doneWhen: '', agent: 'claude', session: 'lead', requestId: 'seat-rebind', invite: [other.id] })
    await goals.join(other, group.id, { agent: 'codex', session: 'other-codex' })
    const seats = await groups.goalTransaction(owner, group.id, async ctx => ctx.d.seats
      .filter(seat => seat.user_id === other.id)
      .map(seat => ({ agent: seat.agent, state: seat.state })))
    expect(seats).toEqual([{ agent: 'codex', state: 'standby' }])
  })
  it('第二期同一人登记第二个 Agent 后有两行实际席位且没有 pending', async () => {
    const { groups, goals } = fixture()
    const group = (await groups.create(owner, { name: '多 Agent 席位', purpose: '', memberIds: [other.id] })).group
    await goals.start(owner, group.id, { title: '多 Agent 席位', doneWhen: '', agent: 'claude', session: 'lead', requestId: 'multi-seat', invite: [other.id] })
    await goals.join(other, group.id, { agent: 'codex', session: 'other-codex' })
    await goals.join(other, group.id, { agent: 'antigravity', session: 'other-antigravity' })
    const seats = await groups.goalTransaction(owner, group.id, async ctx => ctx.d.seats
      .filter(seat => seat.user_id === other.id)
      .map(seat => seat.agent).sort())
    expect(seats).toEqual(['antigravity', 'codex'])
  })
  it('第二期拒绝后再次邀请并接受，席位行数不增加', async () => {
    const { groups, goals } = fixture()
    const group = (await groups.create(owner, { name: '重新邀请', purpose: '', memberIds: [other.id] })).group
    await goals.start(owner, group.id, { title: '重新邀请', doneWhen: '', agent: 'claude', session: 'lead', requestId: 'reinvite-goal', invite: [other.id] })
    await goals.decline(other, group.id, { reason: '稍后参加' })
    await goals.invite(owner, group.id, { names: [other.id] })
    await goals.join(other, group.id, { agent: 'codex', session: 'other-codex' })
    const seats = await groups.goalTransaction(owner, group.id, async ctx => ctx.d.seats
      .filter(seat => seat.user_id === other.id)
      .map(seat => ({ agent: seat.agent, state: seat.state })))
    expect(seats).toEqual([{ agent: 'codex', state: 'standby' }])
  })
  it('第二期重复加入保持原档位，第二个 Agent 默认 ask，显式档位只改自己的席位', async () => {
    const { groups, goals } = fixture()
    const group = (await groups.create(owner, { name: '重复加入', purpose: '', memberIds: [other.id] })).group
    await goals.start(owner, group.id, { title: '重复加入', doneWhen: '', agent: 'claude', session: 'lead', requestId: 'repeat-join', invite: [other.id] })
    await expect(goals.join(other, group.id, { agent: 'codex', session: 'codex-1' })).resolves.toMatchObject({ seat: { level: 'ask' } })
    await expect(goals.join(other, group.id, { agent: 'codex', session: 'codex-1' })).resolves.toMatchObject({ seat: { level: 'ask' } })
    await expect(goals.join(other, group.id, { agent: 'codex', takeOver: true, session: 'codex-2' })).resolves.toMatchObject({ seat: { level: 'ask' } })
    await expect(goals.join(other, group.id, { agent: 'antigravity', session: 'antigravity' })).resolves.toMatchObject({ seat: { level: 'ask' } })
    await goals.join(other, group.id, { agent: 'codex', session: 'codex-2', level: 'act' })
    const seats = (await goals.read(owner, group.id)).seats.filter(seat => seat.userId === other.id).sort((a, b) => a.agent.localeCompare(b.agent))
    expect(seats).toEqual(expect.arrayContaining([
      expect.objectContaining({ agent: 'antigravity', level: 'ask' }),
      expect.objectContaining({ agent: 'codex', level: 'act' }),
    ]))
  })
  it('第二期目标关闭或到期会把未处理邀请标为已读', async () => {
    const { groups, goals } = fixture()
    const closedGroup = (await groups.create(owner, { name: '关闭邀请', purpose: '', memberIds: [other.id] })).group
    await goals.start(owner, closedGroup.id, { title: '关闭邀请', doneWhen: '', agent: 'claude', session: 'lead-closed', requestId: 'close-invite', invite: [other.id] })
    expect((await groups.inbox(other, { unread: true })).some(row => row.groupId === closedGroup.id)).toBe(true)
    await goals.close(owner, closedGroup.id, { outcome: 'done', summary: '结束' })
    expect((await groups.inbox(other, { unread: true })).some(row => row.groupId === closedGroup.id)).toBe(false)

    const expiredGroup = (await groups.create(owner, { name: '到期邀请', purpose: '', memberIds: [other.id] })).group
    await goals.start(owner, expiredGroup.id, { title: '到期邀请', doneWhen: '', agent: 'claude', session: 'lead-expired', requestId: 'expire-invite', invite: [other.id] })
    expect((await groups.inbox(other, { unread: true })).some(row => row.groupId === expiredGroup.id)).toBe(true)
    await groups.goalTransaction(owner, expiredGroup.id, async ctx => { ctx.d.goals[0].expires_at = new Date(Date.now() - 1) })
    await goals.read(other, expiredGroup.id)
    expect((await groups.inbox(other, { unread: true })).some(row => row.groupId === expiredGroup.id)).toBe(false)
  })
  it('第二期接受邀请和拒绝后再接受会清理提醒，关闭目标清理所有邀请', async () => {
    const { groups, goals } = fixture()
    const accepted = (await groups.create(owner, { name: '接受邀请', purpose: '', memberIds: [other.id] })).group
    await goals.start(owner, accepted.id, { title: '接受邀请', doneWhen: '', agent: 'claude', session: 'lead-accepted', requestId: 'accepted-invite', invite: [other.id] })
    expect((await groups.inbox(other, { unread: true })).some(row => row.groupId === accepted.id)).toBe(true)
    await goals.join(other, accepted.id, { agent: 'codex', session: 'accepted-codex' })
    expect((await groups.inbox(other, { unread: true })).some(row => row.groupId === accepted.id)).toBe(false)

    const reinvited = (await groups.create(owner, { name: '再次邀请', purpose: '', memberIds: [other.id] })).group
    await goals.start(owner, reinvited.id, { title: '再次邀请', doneWhen: '', agent: 'claude', session: 'lead-reinvited', requestId: 'reinvited-invite', invite: [other.id] })
    await goals.decline(other, reinvited.id, { reason: '稍后参加' })
    await goals.invite(owner, reinvited.id, { names: [other.id] })
    expect((await groups.inbox(other, { unread: true })).some(row => row.groupId === reinvited.id)).toBe(true)
    await goals.join(other, reinvited.id, { agent: 'codex', session: 'reinvited-codex' })
    expect((await groups.inbox(other, { unread: true })).some(row => row.groupId === reinvited.id)).toBe(false)

    const closing = (await groups.create(owner, { name: '结束邀请', purpose: '', memberIds: [other.id, third.id] })).group
    await goals.start(owner, closing.id, { title: '结束邀请', doneWhen: '', agent: 'claude', session: 'lead-closing', requestId: 'closing-invite', invite: [other.id, third.id] })
    await goals.join(other, closing.id, { agent: 'codex', session: 'closing-codex' })
    await goals.close(owner, closing.id, { outcome: 'done', summary: '结束' })
    expect((await groups.inbox(other, { unread: true })).some(row => row.groupId === closing.id)).toBe(false)
    expect((await groups.inbox(third, { unread: true })).some(row => row.groupId === closing.id)).toBe(false)
  })
  it('同 requestId 重试开目标返回完整参与者和相同游标，同一人多个 Agent 只算一人', async () => {
    const { groups, goals } = fixture()
    const group = (await groups.create(owner, { name: '幂等', purpose: '', memberIds: [other.id] })).group
    const input = { title: '幂等目标', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'idempotent-participants', invite: [other.name] }
    const first = await goals.start(owner, group.id, input)
    const retry = await goals.start(owner, group.id, input)
    expect(retry.goal.participants).toEqual(first.goal.participants)
    expect(retry.cursor).toBe(first.cursor)
    await goals.join(other, group.id, { agent: 'codex', session: 'o3' })
    await goals.join(other, group.id, { agent: 'antigravity', session: 'o4' })
    const participants = (await goals.read(owner, group.id)).goal.participants.filter(item => item.userId === other.id)
    expect(participants).toHaveLength(1)
  })
  it('第二期参与者点名和回复只送达对应席位，首脑席位也带完整同事规则', async () => {
    const { groups, goals } = fixture()
    const group = (await groups.create(owner, { name: '参与者消息', purpose: '', memberIds: [other.id, third.id] })).group
    const started = await goals.start(owner, group.id, { title: '参与者消息', doneWhen: '', agent: 'claude', session: 'lead-message', requestId: 'participant-message-goal' })
    await goals.invite(owner, group.id, { names: [other.id, third.id] })
    const otherJoined = await goals.join(other, group.id, { agent: 'codex', session: 'other-message' })
    await goals.join(third, group.id, { agent: 'codex', session: 'third-message' })
    const toLead = await groups.send(other, group.id, { kind: 'message', body: '请首脑确认', mentions: [owner.id], requestId: 'participant-mention-lead' })
    const lead = await goals.wait(owner, group.id, { agent: 'claude', session: 'lead-message', after: started.cursor, hold: 0 })
    const thirdSeat = await goals.wait(third, group.id, { agent: 'codex', session: 'third-message', after: started.cursor, hold: 0 })
    expect(lead.events.filter(event => event.messageId === toLead.message.id)).toHaveLength(1)
    expect(lead.events.find(event => event.messageId === toLead.message.id).how).toContain('密码、密钥、令牌')
    expect(thirdSeat.events.some(event => event.messageId === toLead.message.id)).toBe(false)
    const fromOwnerSeat = await groups.send(owner, group.id, { kind: 'message', body: '请乙确认', fromAgent: 'claude', mentions: [other.id], requestId: 'participant-mention-seat' })
    const otherMention = await goals.wait(other, group.id, { agent: 'codex', session: 'other-message', after: otherJoined.cursor, hold: 0 })
    const thirdNotMentioned = await goals.wait(third, group.id, { agent: 'codex', session: 'third-message', after: toLead.message.seq, hold: 0 })
    expect(otherMention.events.filter(event => event.messageId === fromOwnerSeat.message.id)).toHaveLength(1)
    expect(otherMention.events.find(event => event.messageId === fromOwnerSeat.message.id).how).toContain('密码、密钥、令牌')
    expect(thirdNotMentioned.events.some(event => event.messageId === fromOwnerSeat.message.id)).toBe(false)
    const reply = await groups.send(other, group.id, { kind: 'message', body: '已确认', replyToId: fromOwnerSeat.message.id, requestId: 'participant-reply-seat' })
    const replyEvent = await goals.wait(owner, group.id, { agent: 'claude', session: 'lead-message', after: fromOwnerSeat.message.seq, hold: 0 })
    expect(replyEvent.events.filter(event => event.messageId === reply.message.id)).toHaveLength(1)
    expect(replyEvent.events.find(event => event.messageId === reply.message.id).how).toContain('密码、密钥、令牌')
    const otherReply = await goals.wait(other, group.id, { agent: 'codex', session: 'other-message', after: fromOwnerSeat.message.seq, hold: 0 })
    expect(otherReply.events.some(event => event.messageId === reply.message.id)).toBe(false)
  })
  it('第二期首脑指定某人的某种 Agent 时只有对应席位收到任务', async () => {
    const { groups, goals } = fixture()
    const group = (await groups.create(owner, { name: '指定 Agent', purpose: '', memberIds: [other.id] })).group
    const started = await goals.start(owner, group.id, { title: '指定 Agent', doneWhen: '', agent: 'claude', session: 'specified-lead', requestId: 'specified-agent-goal' })
    await goals.invite(owner, group.id, { names: [other.id] })
    const codex = await goals.join(other, group.id, { agent: 'codex', session: 'specified-codex' })
    const antigravity = await goals.join(other, group.id, { agent: 'antigravity', session: 'specified-antigravity' })
    const task = await groups.send(owner, group.id, { kind: 'task', body: '只给 Codex 的活', assignees: [{ id: other.id, agent: 'codex' }], requestId: 'specified-agent-task' })
    const codexEvents = await goals.wait(other, group.id, { agent: 'codex', session: 'specified-codex', after: codex.cursor, hold: 0 })
    const antigravityEvents = await goals.wait(other, group.id, { agent: 'antigravity', session: 'specified-antigravity', after: antigravity.cursor, hold: 0 })
    const leadEvents = await goals.wait(owner, group.id, { agent: 'claude', session: 'specified-lead', after: started.cursor, hold: 0 })
    expect(codexEvents.events.filter(event => event.messageId === task.message.id)).toHaveLength(1)
    expect(antigravityEvents.events.some(event => event.messageId === task.message.id)).toBe(false)
    expect(leadEvents.events.some(event => event.messageId === task.message.id)).toBe(false)
  })
  it('第二期完整流程包含邀请、接受、拒绝、派活、回报和非参与者不唤醒', async () => {
    const { groups, goals } = fixture()
    const group = (await groups.create(owner, { name: '完整流程', purpose: '', memberIds: [other.id, third.id] })).group
    const started = await goals.start(owner, group.id, { title: '完整流程目标', doneWhen: '回报完成', agent: 'claude', session: 'flow-lead', requestId: 'flow-goal', invite: [other.id, third.id] })
    const joined = await goals.join(other, group.id, { agent: 'codex', session: 'flow-other' })
    await goals.decline(third, group.id, { reason: '暂不参加' })
    const task = await groups.send(owner, group.id, { kind: 'task', body: '完成流程任务', assignees: [{ id: other.id, agent: 'codex' }], requestId: 'flow-task' })
    const delivery = await goals.wait(other, group.id, { agent: 'codex', session: 'flow-other', after: joined.cursor, hold: 0 })
    expect(delivery.events.filter(event => event.messageId === task.message.id)).toHaveLength(1)
    await groups.mutate(other, group.id, task.message.id, 'state', { state: 'done', note: '已完成流程任务', fromAgent: 'codex', requestId: 'flow-report' })
    const report = (await groups.detail(owner, group.id, { limit: 200, peek: true })).messages.find(message => message.kind === 'report' && message.replyToId === task.message.id)
    expect(report).toBeTruthy()
    const leadReport = await goals.wait(owner, group.id, { agent: 'claude', session: 'flow-lead', after: started.cursor, hold: 0 })
    expect(leadReport.events.filter(event => event.type === 'report' && event.messageId === report.id)).toHaveLength(1)
    const thirdMessage = await groups.send(third, group.id, { kind: 'message', body: '丙的普通消息', mentions: [owner.id], requestId: 'flow-third-message' })
    const noWake = await goals.wait(owner, group.id, { agent: 'claude', session: 'flow-lead', after: leadReport.cursor, hold: 0 })
    expect(noWake.events.some(event => event.messageId === thirdMessage.message.id && event.type === 'mention')).toBe(true)
    await goals.close(owner, group.id, { outcome: 'done', summary: '流程完成' })
    expect((await goals.read(owner, group.id)).goal.state).toBe('done')
  })
  it('同一个问题来回三轮后第 4 次拒绝，双方本人各收一条且重复触发不重复通知', async () => {
    const { groups, goals, personalMessages } = fixture()
    const group = (await groups.create(owner, { name: '三轮问题', purpose: '', memberIds: [other.id] })).group
    await goals.start(owner, group.id, { title: '三轮问题', doneWhen: '', agent: 'claude', session: 'round-lead', requestId: 'round-goal' })
    await goals.invite(owner, group.id, { names: [other.id] })
    await goals.join(other, group.id, { agent: 'codex', session: 'round-seat' })
    await groups.send(owner, group.id, { kind: 'task', body: '先派一件活', assignees: [{ id: other.id, agent: 'codex' }], fromAgent: 'claude', requestId: 'activity-first-task' })
    let last = await groups.send(owner, group.id, { kind: 'message', body: '问题 1', mentions: [other.id], fromAgent: 'claude', requestId: 'round-1' })
    for (let n = 2; n <= 6; n++) {
      const person = n % 2 ? owner : other
      last = await groups.send(person, group.id, { kind: 'message', body: `问题 ${n}`, replyToId: last.message.id, fromAgent: person === owner ? 'claude' : 'codex', requestId: `round-${n}` })
    }
    await expect(groups.send(owner, group.id, { kind: 'message', body: '问题 7', replyToId: last.message.id, fromAgent: 'claude', requestId: 'round-7' }))
      .rejects.toSatisfy(zhSays('这个问题已经来回 3 轮没有进展，先停下，告诉本人'))
    await expect(groups.send(other, group.id, { kind: 'message', body: '席位也继续问', mentions: [owner.id],
      fromAgent: 'codex', requestId: 'activity-round-other' })).rejects.toSatisfy(zhSays('这个问题已经来回 3 轮没有进展'))
    const { activity } = await goals.read(owner, group.id)
    expect(activity).toHaveLength(2)
    expect(activity).toEqual(expect.arrayContaining([
      { userId: owner.id, agent: 'claude', speechCount: 4, blockedCount: 1 },
      { userId: other.id, agent: 'codex', speechCount: 3, blockedCount: 1 },
    ]))
    await expect(groups.send(owner, group.id, { kind: 'message', body: '问题 7 重试', replyToId: last.message.id, fromAgent: 'claude', requestId: 'round-8' }))
      .rejects.toSatisfy(zhSays('这个问题已经来回 3 轮没有进展，先停下，告诉本人'))
    expect(await personalMessages.list(owner.id, { unread: true })).toHaveLength(1)
    expect(await personalMessages.list(other.id, { unread: true })).toHaveLength(1)
    expect((await goals.wait(owner, group.id, { agent: 'claude', session: 'round-lead', after: last.message.seq, hold: 0 })).events).toEqual([])
  })
  it('人的插话和任务回报都会让问题闸重新计数', async () => {
    const { groups, goals } = fixture()
    const group = (await groups.create(owner, { name: '清零', purpose: '', memberIds: [other.id] })).group
    await goals.start(owner, group.id, { title: '清零', doneWhen: '', agent: 'claude', session: 'reset-lead', requestId: 'reset-goal' })
    await goals.invite(owner, group.id, { names: [other.id] })
    await goals.join(other, group.id, { agent: 'codex', session: 'reset-seat' })
    let last = await groups.send(owner, group.id, { kind: 'message', body: '问 1', mentions: [other.id], fromAgent: 'claude', requestId: 'reset-1' })
    for (let n = 2; n <= 4; n++) {
      const person = n % 2 ? owner : other
      last = await groups.send(person, group.id, { kind: 'message', body: `问 ${n}`, replyToId: last.message.id, fromAgent: person === owner ? 'claude' : 'codex', requestId: `reset-${n}` })
    }
    await groups.send(other, group.id, { kind: 'message', body: '本人插话', mentions: [owner.id], requestId: 'human-reset', fromAgent: 'codex' }, 'human')
    await expect(groups.send(owner, group.id, { kind: 'message', body: '插话后继续', mentions: [other.id], fromAgent: 'claude', requestId: 'reset-after-human' })).resolves.toBeTruthy()
    const task = await groups.send(owner, group.id, { kind: 'task', body: '先做这件事', assignees: [{ id: other.id, agent: 'codex' }], fromAgent: 'claude', requestId: 'reset-task' })
    await goals.wait(other, group.id, { agent: 'codex', session: 'reset-seat', hold: 0 })
    await groups.mutate(other, group.id, task.message.id, 'state', { state: 'done', note: '已经完成', fromAgent: 'codex', requestId: 'reset-report' })
    await expect(groups.send(owner, group.id, { kind: 'message', body: '回报后继续', mentions: [other.id], fromAgent: 'claude', requestId: 'reset-after-report' })).resolves.toBeTruthy()
  })
  it('席位每小时最多说二十条，回报放行，时间窗口过去后恢复', async () => {
    const { groups, goals, personalMessages } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: '发言上限', doneWhen: '', agent: 'claude', session: 'limit-lead', requestId: 'limit-goal' })
    for (let n = 0; n < 20; n++) {
      await groups.send(owner, group.id, { kind: 'task', body: `任务 ${n}`, assignees: [{ id: owner.id, agent: 'claude' }], fromAgent: 'claude', requestId: `limit-task-${n}` })
    }
    await expect(groups.send(owner, group.id, { kind: 'task', body: '第 21 条', assignees: [{ id: owner.id, agent: 'claude' }], fromAgent: 'claude', requestId: 'limit-task-20' }))
      .rejects.toSatisfy(zhSays('这个席位这一小时已经说了 20 条'))
    await expect(groups.send(owner, group.id, { kind: 'task', body: '再次派活', assignees: [{ id: owner.id, agent: 'claude' }],
      fromAgent: 'claude', requestId: 'quota-block-again' })).rejects.toSatisfy(zhSays('这个席位这一小时已经说了 20 条'))
    const { activity } = await goals.read(owner, group.id)
    expect(activity).toEqual([{ userId: owner.id, agent: 'claude', speechCount: 20, blockedCount: 2 }])
    expect(await personalMessages.list(owner.id, { unread: true })).toHaveLength(1)
    const first = (await groups.detail(owner, group.id, { limit: 200 })).openTasks[0]
    await expect(groups.mutate(owner, group.id, first.id, 'state', { state: 'done', note: '回报不受限', fromAgent: 'claude', requestId: 'limit-report' })).resolves.toBeTruthy()
    await groups.goalTransaction(owner, group.id, async ctx => {
      for (const message of ctx.d.messages) if (message.from_agent === 'claude' && message.kind === 'task') message.created_at = new Date(Date.now() - 61 * 60_000)
      ctx.changed()
    })
    await expect(groups.send(owner, group.id, { kind: 'task', body: '窗口后恢复', assignees: [{ id: owner.id, agent: 'claude' }], fromAgent: 'claude', requestId: 'limit-after-window' })).resolves.toBeTruthy()
    const status = await goals.read(owner, group.id)
    expect(status.activity.find(item => item.agent === 'claude')).toMatchObject({ speechCount: 1, blockedCount: 2 })
    vi.useFakeTimers({ now: Date.now() + 61 * 60_000 })
    try {
      for (let n = 0; n < 20; n++) await groups.send(owner, group.id, { kind: 'task', body: `窗口后的任务 ${n}`,
        assignees: [{ id: owner.id, agent: 'claude' }], fromAgent: 'claude', requestId: `limit-window-task-${n}` })
      await expect(groups.send(owner, group.id, { kind: 'task', body: '窗口后的第 21 条', assignees: [{ id: owner.id, agent: 'claude' }],
        fromAgent: 'claude', requestId: 'limit-window-block' })).rejects.toSatisfy(zhSays('这个席位这一小时已经说了 20 条'))
      expect(await personalMessages.list(owner.id, { unread: true })).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })
  it('普通群、结束目标和人的身份不受 Agent 发言两道闸影响', async () => {
    const { groups, goals } = fixture()
    const plain = (await groups.create(owner, { name: '普通群', purpose: '', memberIds: [other.id] })).group
    await expect(groups.send(owner, plain.id, { kind: 'message', body: '普通 Agent 消息', mentions: [other.id], fromAgent: 'claude', requestId: 'plain-agent' })).resolves.toBeTruthy()
    const ended = await ownGroup(groups)
    await goals.start(owner, ended.id, { title: '结束', doneWhen: '', agent: 'claude', session: 'ended-lead', requestId: 'ended-goal' })
    await goals.close(owner, ended.id, { outcome: 'done', summary: '已结束' })
    await expect(groups.send(owner, ended.id, { kind: 'message', body: '结束后的 Agent 消息', fromAgent: 'claude', requestId: 'ended-agent' })).resolves.toBeTruthy()
    const running = (await groups.create(owner, { name: '人工', purpose: '', memberIds: [other.id] })).group
    await goals.start(owner, running.id, { title: '人工', doneWhen: '', agent: 'claude', session: 'human-lead', requestId: 'human-goal' })
    await expect(groups.send(owner, running.id, { kind: 'message', body: '本人发言', mentions: [other.id], fromAgent: 'claude', requestId: 'human-message' }, 'human')).resolves.toBeTruthy()
  })
  it('目标读取接口返回近一小时席位发言数和拦截次数', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: '活动量', doneWhen: '', agent: 'claude', session: 'activity-lead', requestId: 'activity-goal' })
    await groups.send(owner, group.id, { kind: 'task', body: '活动任务', assignees: [{ id: owner.id, agent: 'claude' }], fromAgent: 'claude', requestId: 'activity-task' })
    const result = await goals.read(owner, group.id)
    expect(result.activity).toEqual([expect.objectContaining({ userId: owner.id, agent: 'claude', speechCount: 1, blockedCount: 0 })])
  })
  it('已经记着 200 个对话时，新起的第 201 个对话照样到三轮就拦（满了挤掉最久没动静的，不挤刚说话的）', async () => {
    const { groups, goals } = fixture({ speechPerHourLimit: Infinity })
    const group = (await groups.create(owner, { name: '两百个对话', purpose: '', memberIds: [other.id] })).group
    await goals.start(owner, group.id, { title: '两百个对话', doneWhen: '', agent: 'claude', session: 'many-lead', requestId: 'many-goal' })
    await goals.invite(owner, group.id, { names: [other.id] })
    await goals.join(other, group.id, { agent: 'codex', session: 'many-seat' })
    const ask = async (n, body) => (await groups.send(owner, group.id, { kind: 'message', body, fromAgent: 'claude', requestId: `many-ask-${n}` })).message
    // 200 个各自独立的问题，各被回了一次：每个都是一个对话，记一次
    for (let n = 0; n < 200; n++) {
      const root = await ask(n, `独立问题 ${n}`)
      await groups.send(other, group.id, { kind: 'message', body: `回 ${n}`, replyToId: root.id, fromAgent: 'codex', requestId: `many-reply-${n}` })
    }
    // 第 201 个问题上两个席位你来我往：来回 3 轮后第 7 次拦下
    let last = { message: await ask(200, '第 201 个问题') }
    for (let n = 1; n <= 6; n++) {
      const person = n % 2 ? other : owner
      last = await groups.send(person, group.id, { kind: 'message', body: `第 201 个 · ${n}`, replyToId: last.message.id,
        fromAgent: person === owner ? 'claude' : 'codex', requestId: `many-201-${n}` })
    }
    await expect(groups.send(other, group.id, { kind: 'message', body: '第 201 个 · 7', replyToId: last.message.id, fromAgent: 'codex',
      requestId: 'many-201-7' })).rejects.toMatchObject({ code: 'GOAL_SPEECH_ROUNDS' })
  })
  it('已经记着 200 个对话时，被拦下还在重试的对话不会被当成最久没动静的挤掉', async () => {
    const { groups, goals } = fixture({ speechPerHourLimit: Infinity })
    const group = (await groups.create(owner, { name: '重试不挤', purpose: '', memberIds: [other.id] })).group
    await goals.start(owner, group.id, { title: '重试不挤', doneWhen: '', agent: 'claude', session: 'retry-lead', requestId: 'retry-goal' })
    await goals.invite(owner, group.id, { names: [other.id] })
    await goals.join(other, group.id, { agent: 'codex', session: 'retry-seat' })
    const ask = async (key, body) => (await groups.send(owner, group.id, { kind: 'message', body, fromAgent: 'claude', requestId: `retry-ask-${key}` })).message
    const once = async n => {
      const root = await ask(n, `独立问题 ${n}`)
      await groups.send(other, group.id, { kind: 'message', body: `回 ${n}`, replyToId: root.id, fromAgent: 'codex', requestId: `retry-reply-${n}` })
    }
    // 对话 A 来回满 3 轮，第 7 次拦下
    let last = { message: await ask('a', '问题 A') }
    for (let n = 1; n <= 6; n++) {
      const person = n % 2 ? other : owner
      last = await groups.send(person, group.id, { kind: 'message', body: `A · ${n}`, replyToId: last.message.id,
        fromAgent: person === owner ? 'claude' : 'codex', requestId: `retry-a-${n}` })
    }
    const retry = key => groups.send(other, group.id, { kind: 'message', body: 'A 再问', replyToId: last.message.id, fromAgent: 'codex', requestId: `retry-a-again-${key}` })
    await expect(retry(1)).rejects.toMatchObject({ code: 'GOAL_SPEECH_ROUNDS' })
    // 又起 199 个对话，记满 200 个；A 再被拦一次（还在重试），然后第 201 个对话进来
    for (let n = 0; n < 199; n++) await once(n)
    await expect(retry(2)).rejects.toMatchObject({ code: 'GOAL_SPEECH_ROUNDS' })
    await once(199)
    // 挤掉的是最久没动静的那个独立问题，不是还在重试的 A
    await expect(retry(3)).rejects.toMatchObject({ code: 'GOAL_SPEECH_ROUNDS' })
  })
  it('已经记着 200 个对话后服务器时钟往回拨：两个新对话你来我往也照样到三轮就拦', async () => {
    const { groups, goals } = fixture({ speechPerHourLimit: Infinity })
    const group = (await groups.create(owner, { name: '回拨两百', purpose: '', memberIds: [other.id] })).group
    await goals.start(owner, group.id, { title: '回拨两百', doneWhen: '', agent: 'claude', session: 'back-lead', requestId: 'back-goal' })
    await goals.invite(owner, group.id, { names: [other.id] })
    await goals.join(other, group.id, { agent: 'codex', session: 'back-seat' })
    const ask = async (key, body) => (await groups.send(owner, group.id, { kind: 'message', body, fromAgent: 'claude', requestId: `back-ask-${key}` })).message
    for (let n = 0; n < 200; n++) {
      const root = await ask(n, `独立问题 ${n}`)
      await groups.send(other, group.id, { kind: 'message', body: `回 ${n}`, replyToId: root.id, fromAgent: 'codex', requestId: `back-reply-${n}` })
    }
    vi.useFakeTimers({ now: Date.now() - 30 * 60_000, toFake: ['Date'] })
    try {
      let a = { message: await ask('a', '问题 A') }, b = { message: await ask('b', '问题 B') }
      for (let n = 1; n <= 6; n++) {
        const person = n % 2 ? other : owner, agent = person === owner ? 'claude' : 'codex'
        a = await groups.send(person, group.id, { kind: 'message', body: `A · ${n}`, replyToId: a.message.id, fromAgent: agent, requestId: `back-a-${n}` })
        b = await groups.send(person, group.id, { kind: 'message', body: `B · ${n}`, replyToId: b.message.id, fromAgent: agent, requestId: `back-b-${n}` })
      }
      await expect(groups.send(other, group.id, { kind: 'message', body: 'A · 7', replyToId: a.message.id, fromAgent: 'codex', requestId: 'back-a-7' }))
        .rejects.toMatchObject({ code: 'GOAL_SPEECH_ROUNDS' })
      await expect(groups.send(other, group.id, { kind: 'message', body: 'B · 7', replyToId: b.message.id, fromAgent: 'codex', requestId: 'back-b-7' }))
        .rejects.toMatchObject({ code: 'GOAL_SPEECH_ROUNDS' })
    } finally {
      vi.useRealTimers()
    }
  })
  it('已经记着 200 个对话、记账里的次序号丢了（旧版本写过）：两个新对话你来我往也照样到三轮就拦', async () => {
    const { groups, goals } = fixture({ speechPerHourLimit: Infinity })
    const group = (await groups.create(owner, { name: '次序丢失', purpose: '', memberIds: [other.id] })).group
    await goals.start(owner, group.id, { title: '次序丢失', doneWhen: '', agent: 'claude', session: 'tick-lead', requestId: 'tick-goal' })
    await goals.invite(owner, group.id, { names: [other.id] })
    await goals.join(other, group.id, { agent: 'codex', session: 'tick-seat' })
    const ask = async (key, body) => (await groups.send(owner, group.id, { kind: 'message', body, fromAgent: 'claude', requestId: `tick-ask-${key}` })).message
    for (let n = 0; n < 200; n++) {
      const root = await ask(n, `独立问题 ${n}`)
      await groups.send(other, group.id, { kind: 'message', body: `回 ${n}`, replyToId: root.id, fromAgent: 'codex', requestId: `tick-reply-${n}` })
    }
    await groups.goalTransaction(owner, group.id, ctx => {
      const meta = structuredClone(ctx.d.group.meta_json || {})
      delete meta.goalSpeech.tick
      ctx.d.group.meta_json = meta
      ctx.changed()
    })
    let a = { message: await ask('a', '问题 A') }, b = { message: await ask('b', '问题 B') }
    for (let n = 1; n <= 6; n++) {
      const person = n % 2 ? other : owner, agent = person === owner ? 'claude' : 'codex'
      a = await groups.send(person, group.id, { kind: 'message', body: `A · ${n}`, replyToId: a.message.id, fromAgent: agent, requestId: `tick-a-${n}` })
      b = await groups.send(person, group.id, { kind: 'message', body: `B · ${n}`, replyToId: b.message.id, fromAgent: agent, requestId: `tick-b-${n}` })
    }
    await expect(groups.send(other, group.id, { kind: 'message', body: 'A · 7', replyToId: a.message.id, fromAgent: 'codex', requestId: 'tick-a-7' }))
      .rejects.toMatchObject({ code: 'GOAL_SPEECH_ROUNDS' })
    await expect(groups.send(other, group.id, { kind: 'message', body: 'B · 7', replyToId: b.message.id, fromAgent: 'codex', requestId: 'tick-b-7' }))
      .rejects.toMatchObject({ code: 'GOAL_SPEECH_ROUNDS' })
  })
  it('回复链跨三个席位仍按根消息累计三轮并通知所有参与者', async () => {
    const { groups, goals, personalMessages } = fixture()
    const group = (await groups.create(owner, { name: '三席位回复链', purpose: '', memberIds: [other.id, third.id] })).group
    await goals.start(owner, group.id, { title: '三席位回复链', doneWhen: '', agent: 'claude', session: 'root-lead', requestId: 'root-goal' })
    await goals.invite(owner, group.id, { names: [other.id, third.id] })
    await goals.join(other, group.id, { agent: 'codex', session: 'root-codex' })
    await goals.join(third, group.id, { agent: 'antigravity', session: 'root-antigravity' })
    let last = await groups.send(owner, group.id, { kind: 'message', body: '根问题', mentions: [other.id], fromAgent: 'claude', requestId: 'root-1' })
    const senders = [other, third, owner, other, third]
    const agents = ['codex', 'antigravity', 'claude', 'codex', 'antigravity']
    for (let i = 0; i < senders.length; i++) {
      last = await groups.send(senders[i], group.id, { kind: 'message', body: `回复 ${i + 2}`, replyToId: last.message.id,
        fromAgent: agents[i], requestId: `root-${i + 2}` })
    }
    await expect(groups.send(owner, group.id, { kind: 'message', body: '第七条', replyToId: last.message.id,
      fromAgent: 'claude', requestId: 'root-7' })).rejects.toSatisfy(zhSays('这个问题已经来回 3 轮没有进展'))
    await expect(groups.send(third, group.id, { kind: 'message', body: '第七条重试', replyToId: last.message.id,
      fromAgent: 'antigravity', requestId: 'root-8' })).rejects.toSatisfy(zhSays('这个问题已经来回 3 轮没有进展'))
    expect(await personalMessages.list(owner.id, { unread: true })).toHaveLength(1)
    expect(await personalMessages.list(other.id, { unread: true })).toHaveLength(1)
    expect(await personalMessages.list(third.id, { unread: true })).toHaveLength(1)
  })
  it('同一个人的两个 Agent 互相问答也受三轮闸限制且只通知本人一次', async () => {
    const { groups, goals, personalMessages } = fixture()
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: '同人席位', doneWhen: '', agent: 'claude', session: 'same-claude', requestId: 'same-goal' })
    await goals.join(owner, group.id, { agent: 'codex', session: 'same-codex' })
    let last = await groups.send(owner, group.id, { kind: 'message', body: '同人问题', mentions: [owner.id], fromAgent: 'claude', requestId: 'same-1' })
    for (let n = 2; n <= 6; n++) {
      const agent = n % 2 ? 'claude' : 'codex'
      last = await groups.send(owner, group.id, { kind: 'message', body: `同人回复 ${n}`, replyToId: last.message.id,
        fromAgent: agent, requestId: `same-${n}` })
    }
    await expect(groups.send(owner, group.id, { kind: 'message', body: '同人第七条', replyToId: last.message.id,
      fromAgent: 'claude', requestId: 'same-7' })).rejects.toSatisfy(zhSays('这个问题已经来回 3 轮没有进展'))
    await expect(groups.send(owner, group.id, { kind: 'message', body: '同人重试', replyToId: last.message.id,
      fromAgent: 'codex', requestId: 'same-8' })).rejects.toSatisfy(zhSays('这个问题已经来回 3 轮没有进展'))
    expect(await personalMessages.list(owner.id, { unread: true })).toHaveLength(1)
  })
  it('问题卡住后本人插话再卡住会再次发送一次通知', async () => {
    const { groups, goals, personalMessages } = fixture()
    const group = (await groups.create(owner, { name: '重复通知', purpose: '', memberIds: [other.id] })).group
    await goals.start(owner, group.id, { title: '重复通知', doneWhen: '', agent: 'claude', session: 'notice-lead', requestId: 'notice-goal' })
    await goals.invite(owner, group.id, { names: [other.id] })
    await goals.join(other, group.id, { agent: 'codex', session: 'notice-seat' })
    let last = await groups.send(owner, group.id, { kind: 'message', body: '第一串', mentions: [other.id], fromAgent: 'claude', requestId: 'notice-1' })
    for (let n = 2; n <= 6; n++) {
      const person = n % 2 ? owner : other
      last = await groups.send(person, group.id, { kind: 'message', body: `第一串 ${n}`, replyToId: last.message.id,
        fromAgent: person === owner ? 'claude' : 'codex', requestId: `notice-${n}` })
    }
    await expect(groups.send(owner, group.id, { kind: 'message', body: '第一次拒绝', replyToId: last.message.id,
      fromAgent: 'claude', requestId: 'notice-block-1' })).rejects.toSatisfy(zhSays('这个问题已经来回 3 轮没有进展'))
    expect(await personalMessages.list(owner.id, { unread: true })).toHaveLength(1)
    await groups.send(other, group.id, { kind: 'message', body: '本人解开问题', mentions: [owner.id], requestId: 'notice-human' }, 'human')
    last = await groups.send(owner, group.id, { kind: 'message', body: '第二串', replyToId: last.message.id, fromAgent: 'claude', requestId: 'notice-7' })
    for (let n = 8; n <= 12; n++) {
      const person = n % 2 ? owner : other
      last = await groups.send(person, group.id, { kind: 'message', body: `第二串 ${n}`, replyToId: last.message.id,
        fromAgent: person === owner ? 'claude' : 'codex', requestId: `notice-${n}` })
    }
    await expect(groups.send(owner, group.id, { kind: 'message', body: '第二次拒绝', replyToId: last.message.id,
      fromAgent: 'claude', requestId: 'notice-block-2' })).rejects.toSatisfy(zhSays('这个问题已经来回 3 轮没有进展'))
    expect(await personalMessages.list(owner.id, { unread: true })).toHaveLength(2)
    expect(await personalMessages.list(other.id, { unread: true })).toHaveLength(2)
  })
  it('目标账按目标隔离，旧目标的配额和拦截记录不影响新目标', async () => {
    const { groups, goals } = fixture()
    const group = (await groups.create(owner, { name: '目标账隔离', memberIds: [other.id] })).group
    await goals.start(owner, group.id, { title: '旧目标', doneWhen: '', agent: 'claude', session: 'isolation-a-lead', requestId: 'isolation-a' })
    await goals.invite(owner, group.id, { names: [other.id] })
    await goals.join(other, group.id, { agent: 'codex', session: 'isolation-a-seat' })
    let last = await groups.send(owner, group.id, { kind: 'message', body: '旧问题 1', mentions: [other.id], fromAgent: 'claude', requestId: 'isolation-round-1' })
    for (let n = 2; n <= 6; n++) {
      const person = n % 2 ? owner : other
      last = await groups.send(person, group.id, { kind: 'message', body: `旧问题 ${n}`, replyToId: last.message.id,
        fromAgent: person === owner ? 'claude' : 'codex', requestId: `isolation-round-${n}` })
    }
    await expect(groups.send(owner, group.id, { kind: 'message', body: '旧问题拒绝', replyToId: last.message.id,
      fromAgent: 'claude', requestId: 'isolation-round-block' })).rejects.toSatisfy(zhSays('这个问题已经来回 3 轮没有进展'))
    await groups.goalTransaction(owner, group.id, ctx => {
      for (const message of ctx.d.messages) if (message.from_agent && ['message', 'task'].includes(message.kind)) {
        message.created_at = new Date(Date.now() - 61 * 60_000)
      }
      ctx.changed()
    })
    for (let n = 0; n < 20; n++) await groups.send(owner, group.id, { kind: 'task', body: `旧配额 ${n}`,
      assignees: [{ id: owner.id, agent: 'claude' }], fromAgent: 'claude', requestId: `isolation-quota-${n}` })
    await expect(groups.send(owner, group.id, { kind: 'task', body: '旧配额拒绝', assignees: [{ id: owner.id, agent: 'claude' }],
      fromAgent: 'claude', requestId: 'isolation-quota-block' })).rejects.toSatisfy(zhSays('这个席位这一小时已经说了 20 条'))
    await goals.close(owner, group.id, { outcome: 'done', summary: '旧目标结束' })

    await goals.start(owner, group.id, { title: '新目标', doneWhen: '', agent: 'claude', session: 'isolation-b-lead', requestId: 'isolation-b' })
    await goals.invite(owner, group.id, { names: [other.id] })
    await goals.join(other, group.id, { agent: 'codex', session: 'isolation-b-seat' })
    await expect(groups.send(owner, group.id, { kind: 'message', body: '新目标第一句', mentions: [other.id],
      fromAgent: 'claude', requestId: 'isolation-new-first' })).resolves.toBeTruthy()
    const status = await goals.read(owner, group.id)
    expect(status.activity.find(item => item.userId === owner.id && item.agent === 'claude')).toMatchObject({ speechCount: 1, blockedCount: 0 })
  })
  it('服务器时钟在目标开始后往回拨，目标里的发言仍计入每小时上限', async () => {
    const { groups, goals } = fixture()
    const group = (await groups.create(owner, { name: '时钟回拨', memberIds: [] })).group
    await goals.start(owner, group.id, { title: '时钟回拨', doneWhen: '', agent: 'claude', session: 'clock-back-lead', requestId: 'clock-back-goal' })
    for (let n = 0; n < 20; n++) await groups.send(owner, group.id, { kind: 'task', body: `回拨后 ${n}`,
      assignees: [{ id: owner.id, agent: 'claude' }], fromAgent: 'claude', requestId: `clock-back-${n}` })
    // The 20 tasks come after the start marker, but carry timestamps one second before the goal's own,
    // as they would after the clock stepped back.
    await groups.goalTransaction(owner, group.id, ctx => {
      const goal = ctx.d.goals.find(item => item.state === 'running')
      const start = ctx.d.messages.find(item => item.request_id === `goal-start:${goal.id}`)
      const shifted = ctx.d.messages.filter(item => item.seq > start.seq && item.from_agent)
      expect(shifted).toHaveLength(20)
      for (const message of shifted) message.created_at = new Date(+new Date(goal.created_at) - 1000)
      ctx.changed()
    })
    await expect(groups.send(owner, group.id, { kind: 'task', body: '回拨后拒绝', assignees: [{ id: owner.id, agent: 'claude' }],
      fromAgent: 'claude', requestId: 'clock-back-block' })).rejects.toSatisfy(zhSays('这个席位这一小时已经说了 20 条'))
  })
  it('人从面板完成任务也会清零问题闸', async () => {
    const { groups, goals } = fixture()
    const group = (await groups.create(owner, { name: '人工回报清零', memberIds: [other.id] })).group
    await goals.start(owner, group.id, { title: '人工回报清零', doneWhen: '', agent: 'claude', session: 'human-report-lead', requestId: 'human-report-goal' })
    await goals.invite(owner, group.id, { names: [other.id] })
    await goals.join(other, group.id, { agent: 'codex', session: 'human-report-seat' })
    const task = await groups.send(owner, group.id, { kind: 'task', body: '本人完成的活', assignees: [{ id: owner.id, agent: 'claude' }],
      fromAgent: 'claude', requestId: 'human-report-task' })
    let last = await groups.send(owner, group.id, { kind: 'message', body: '问题 1', mentions: [other.id], fromAgent: 'claude', requestId: 'human-report-1' })
    for (let n = 2; n <= 6; n++) {
      const person = n % 2 ? owner : other
      last = await groups.send(person, group.id, { kind: 'message', body: `问题 ${n}`, replyToId: last.message.id,
        fromAgent: person === owner ? 'claude' : 'codex', requestId: `human-report-${n}` })
    }
    await expect(groups.send(owner, group.id, { kind: 'message', body: '先拦住', replyToId: last.message.id,
      fromAgent: 'claude', requestId: 'human-report-block' })).rejects.toSatisfy(zhSays('这个问题已经来回 3 轮没有进展'))
    await expect(groups.mutate(owner, group.id, task.message.id, 'state', { state: 'done', note: '本人已完成', requestId: 'human-report-done' }, 'human')).resolves.toBeTruthy()
    await expect(groups.send(owner, group.id, { kind: 'message', body: '人工回报后继续', replyToId: last.message.id,
      fromAgent: 'claude', requestId: 'human-report-after' })).resolves.toBeTruthy()
  })
  it('反复报「进行中」不算进展，只有状态真的变了才清零问题闸', async () => {
    const { groups, goals } = fixture()
    const group = (await groups.create(owner, { name: '重复进行中', memberIds: [other.id] })).group
    await goals.start(owner, group.id, { title: '重复进行中', doneWhen: '', agent: 'claude', session: 'repeat-working-lead', requestId: 'repeat-working-goal' })
    await goals.invite(owner, group.id, { names: [other.id] })
    await goals.join(other, group.id, { agent: 'codex', session: 'repeat-working-seat' })
    const task = await groups.send(owner, group.id, { kind: 'task', body: '派给乙的活', assignees: [{ id: other.id, agent: 'codex' }], fromAgent: 'claude', requestId: 'repeat-working-task' })
    await goals.wait(other, group.id, { agent: 'codex', session: 'repeat-working-seat', hold: 0 })
    const block = async (round, start) => {
      let last = start || await groups.send(owner, group.id, { kind: 'message', body: `${round} 问题 1`, mentions: [other.id], fromAgent: 'claude', requestId: `repeat-working-${round}-1` })
      for (let n = 2; n <= 6; n++) {
        const person = n % 2 ? owner : other
        last = await groups.send(person, group.id, { kind: 'message', body: `${round} 问题 ${n}`, replyToId: last.message.id,
          fromAgent: person === owner ? 'claude' : 'codex', requestId: `repeat-working-${round}-${n}` })
      }
      return last
    }
    let last = await block('a')
    await groups.mutate(other, group.id, task.message.id, 'state', { state: 'working', note: '开工', fromAgent: 'codex', requestId: 'repeat-working-w1' }, 'agent')
    const progress = await groups.send(owner, group.id, { kind: 'message', body: '第一次进行中解开', replyToId: last.message.id,
      fromAgent: 'claude', requestId: 'repeat-working-after-1' })
    expect(progress).toBeTruthy()
    last = progress
    last = await block('b', last)
    await groups.mutate(other, group.id, task.message.id, 'state', { state: 'working', note: '还在做', fromAgent: 'codex', requestId: 'repeat-working-w2' }, 'agent')
    await expect(groups.send(owner, group.id, { kind: 'message', body: '重复进行中不解开', replyToId: last.message.id,
      fromAgent: 'claude', requestId: 'repeat-working-after-2' })).rejects.toSatisfy(zhSays('这个问题已经来回 3 轮没有进展'))
  })
  it('问题闸通知失败时仍拒绝消息且不写入被拒消息', async () => {
    const { groups, goals } = fixture({ failFirstPersonalNotification: true })
    const group = (await groups.create(owner, { name: '问题闸通知失败', purpose: '', memberIds: [other.id] })).group
    await goals.start(owner, group.id, { title: '问题闸通知失败', doneWhen: '', agent: 'claude', session: 'round-fail-lead', requestId: 'round-fail-goal' })
    await goals.invite(owner, group.id, { names: [other.id] })
    await goals.join(other, group.id, { agent: 'codex', session: 'round-fail-seat' })
    let last = await groups.send(owner, group.id, { kind: 'message', body: '问题 1', mentions: [other.id], fromAgent: 'claude', requestId: 'round-fail-1' })
    for (let n = 2; n <= 6; n++) {
      const person = n % 2 ? owner : other
      last = await groups.send(person, group.id, { kind: 'message', body: `问题 ${n}`, replyToId: last.message.id,
        fromAgent: person === owner ? 'claude' : 'codex', requestId: `round-fail-${n}` })
    }
    await expect(groups.send(owner, group.id, { kind: 'message', body: '被拒消息', replyToId: last.message.id,
      fromAgent: 'claude', requestId: 'round-fail-block' })).rejects.toSatisfy(zhSays('这个问题已经来回 3 轮没有进展'))
    expect((await groups.detail(owner, group.id, { limit: 200 })).messages.some(message => message.body === '被拒消息')).toBe(false)
  })
  it('小时配额通知失败时仍拒绝消息且不写入被拒消息', async () => {
    const { groups, goals } = fixture({ failFirstPersonalNotification: true })
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: '配额通知失败', doneWhen: '', agent: 'claude', session: 'quota-fail-lead', requestId: 'quota-fail-goal' })
    for (let n = 0; n < 20; n++) {
      await groups.send(owner, group.id, { kind: 'task', body: `任务 ${n}`, assignees: [{ id: owner.id, agent: 'claude' }],
        fromAgent: 'claude', requestId: `quota-fail-${n}` })
    }
    await expect(groups.send(owner, group.id, { kind: 'task', body: '被拒任务', assignees: [{ id: owner.id, agent: 'claude' }],
      fromAgent: 'claude', requestId: 'quota-fail-block' })).rejects.toSatisfy(zhSays('这个席位这一小时已经说了 20 条'))
    expect((await groups.detail(owner, group.id, { limit: 200 })).messages.some(message => message.body === '被拒任务')).toBe(false)
  })
  it('过期目标和 Agent 回答人的问题不受问题闸影响', async () => {
    const { groups, goals } = fixture()
    const group = (await groups.create(owner, { name: '过期目标', purpose: '', memberIds: [other.id] })).group
    await goals.start(owner, group.id, { title: '过期目标', doneWhen: '', agent: 'claude', session: 'expired-lead', requestId: 'expired-goal' })
    await goals.invite(owner, group.id, { names: [other.id] })
    await goals.join(other, group.id, { agent: 'codex', session: 'expired-seat' })
    await groups.goalTransaction(owner, group.id, async ctx => {
      ctx.d.goals[0].expires_at = new Date(Date.now() - 1)
      ctx.changed()
    })
    for (let n = 0; n < 7; n++) await expect(groups.send(owner, group.id, { kind: 'message', body: `过期后消息 ${n}`,
      mentions: [other.id], fromAgent: 'claude', requestId: `expired-message-${n}` })).resolves.toBeTruthy()
    const running = (await groups.create(owner, { name: '回答人的问题', purpose: '', memberIds: [other.id] })).group
    await goals.start(owner, running.id, { title: '回答人的问题', doneWhen: '', agent: 'claude', session: 'answer-lead', requestId: 'answer-goal' })
    await goals.invite(owner, running.id, { names: [other.id] })
    await goals.join(other, running.id, { agent: 'codex', session: 'answer-seat' })
    const human = await groups.send(owner, running.id, { kind: 'message', body: '请席位回答', mentions: [other.id], requestId: 'human-question' }, 'human')
    await expect(groups.send(other, running.id, { kind: 'message', body: '回答本人', replyToId: human.message.id, fromAgent: 'codex', requestId: 'human-answer' })).resolves.toBeTruthy()
  })

  it('记账后的问题线程在插入其他席位对话后仍拒绝旧线程', async () => {
    const { groups, goals } = fixture()
    const group = (await groups.create(owner, { name: '旧线程记账', memberIds: [other.id, third.id] })).group
    await goals.start(owner, group.id, { title: '旧线程记账', doneWhen: '', agent: 'claude', session: 'ledger-lead', requestId: 'ledger-goal' })
    await goals.invite(owner, group.id, { names: [other.id, third.id] })
    await goals.join(other, group.id, { agent: 'codex', session: 'ledger-codex' })
    await goals.join(third, group.id, { agent: 'antigravity', session: 'ledger-antigravity' })
    const root = await groups.send(owner, group.id, { kind: 'message', body: '根问题', mentions: [other.id], fromAgent: 'claude', requestId: 'ledger-root' })
    let last = root
    const people = [other, third, owner, other, third]
    const agents = ['codex', 'antigravity', 'claude', 'codex', 'antigravity']
    for (let i = 0; i < people.length; i++) {
      last = await groups.send(people[i], group.id, { kind: 'message', body: `回复 ${i + 2}`, replyToId: last.message.id,
        fromAgent: agents[i], requestId: `ledger-reply-${i}` })
    }
    await groups.send(other, group.id, { kind: 'message', body: '另一串', mentions: [third.id], fromAgent: 'codex', requestId: 'ledger-other-1' })
    await groups.send(third, group.id, { kind: 'message', body: '另一串回应', mentions: [other.id], fromAgent: 'antigravity', requestId: 'ledger-other-2' })
    await expect(groups.send(owner, group.id, { kind: 'message', body: '旧问题继续', replyToId: root.message.id,
      fromAgent: 'claude', requestId: 'ledger-old-reply' })).rejects.toSatisfy(zhSays('这个问题已经来回 3 轮没有进展'))
  })

  it('一百五十层长回复链继承同一线程键且人的插话清零', async () => {
    const { groups, goals } = fixture()
    const group = (await groups.create(owner, { name: '长回复链', memberIds: [other.id] })).group
    await goals.start(owner, group.id, { title: '长回复链', doneWhen: '', agent: 'claude', session: 'long-lead', requestId: 'long-goal' })
    await goals.invite(owner, group.id, { names: [other.id] })
    await goals.join(other, group.id, { agent: 'codex', session: 'long-codex' })
    let last = null
    const agentMessages = []
    for (let batch = 0; batch < 30; batch++) {
      for (let n = 0; n < 5; n++) {
        const sender = n % 2 ? other : owner
        const input = { kind: 'message', body: `长链 ${batch}-${n}`, fromAgent: sender === owner ? 'claude' : 'codex',
          requestId: `long-${batch}-${n}` }
        if (last) input.replyToId = last.message.id
        if (n === 0) input.mentions = [sender === owner ? other.id : owner.id]
        last = await groups.send(sender, group.id, input)
        agentMessages.push(last.message.id)
      }
      last = await groups.send(other, group.id, { kind: 'message', body: `人工插话 ${batch}`, requestId: `long-human-${batch}` }, 'human')
      await groups.goalTransaction(owner, group.id, ctx => {
        for (const message of ctx.d.messages) if (message.from_agent) message.created_at = new Date(Date.now() - 61 * 60_000)
        ctx.changed()
      })
    }
    const threads = await groups.goalTransaction(owner, group.id, ctx => ctx.d.messages
      .filter(message => agentMessages.includes(message.id))
      .map(message => (typeof message.marks_json === 'string' ? JSON.parse(message.marks_json) : message.marks_json)?.goalSpeech?.thread))
    expect(new Set(threads).size).toBe(1)
    expect(threads).toHaveLength(150)
  })

  it('人的消息、派活和回报分别清空问题线程，系统事件不清空', async () => {
    async function setup(name, request) {
      const group = (await groups.create(owner, { name, memberIds: [other, third].filter(Boolean).map(user => user.id) })).group
      await goals.start(owner, group.id, { title: name, doneWhen: '', agent: 'claude', session: request, requestId: `${request}-goal` })
      await goals.invite(owner, group.id, { names: [other.id] })
      await goals.join(other, group.id, { agent: 'codex', session: `${request}-seat` })
      return group
    }
    async function five(group, prefix) {
      let last = await groups.send(owner, group.id, { kind: 'message', body: `${prefix}-1`, mentions: [other.id], fromAgent: 'claude', requestId: `${prefix}-1` })
      for (let n = 2; n <= 5; n++) {
        const person = n % 2 ? owner : other
        last = await groups.send(person, group.id, { kind: 'message', body: `${prefix}-${n}`, replyToId: last.message.id,
          fromAgent: person === owner ? 'claude' : 'codex', requestId: `${prefix}-${n}` })
      }
      return last
    }
    const { groups, goals } = fixture()
    const human = await setup('人工清零', 'clear-human')
    await five(human, 'human-thread')
    await groups.send(other, human.id, { kind: 'message', body: '本人插话', requestId: 'clear-human-message' }, 'human')
    expect(await groups.goalTransaction(owner, human.id, ctx => Object.keys(ctx.d.group.meta_json.goalSpeech.threads || {}))).toEqual([])

    const taskGroup = await setup('派活清零', 'clear-task')
    await five(taskGroup, 'task-thread')
    await groups.send(owner, taskGroup.id, { kind: 'task', body: '新派活', assignees: [{ id: other.id, agent: 'codex' }], fromAgent: 'claude', requestId: 'clear-task-message' })
    expect(await groups.goalTransaction(owner, taskGroup.id, ctx => Object.keys(ctx.d.group.meta_json.goalSpeech.threads || {}))).toEqual([])

    const reportGroup = await setup('回报清零', 'clear-report')
    const task = await groups.send(owner, reportGroup.id, { kind: 'task', body: '待回报', assignees: [{ id: other.id, agent: 'codex' }], fromAgent: 'claude', requestId: 'clear-report-task' })
    await five(reportGroup, 'report-thread')
    await goals.wait(other, reportGroup.id, { agent: 'codex', session: 'clear-report-seat', hold: 0 })
    await groups.mutate(other, reportGroup.id, task.message.id, 'state', { state: 'working', note: '继续处理', fromAgent: 'codex', requestId: 'clear-report-message' })
    expect(await groups.goalTransaction(owner, reportGroup.id, ctx => Object.keys(ctx.d.group.meta_json.goalSpeech.threads || {}))).toEqual([])

    const systemGroup = await setup('系统事件不清零', 'clear-system')
    await five(systemGroup, 'system-thread')
    await goals.invite(owner, systemGroup.id, { names: [third.id] })
    expect(await groups.goalTransaction(owner, systemGroup.id, ctx => Object.keys(ctx.d.group.meta_json.goalSpeech.threads || {}))).toHaveLength(1)
  })
  it('目标群里非参与者的人工消息不会清空问题线程', async () => {
    const { groups, goals } = fixture()
    const group = (await groups.create(owner, { name: '非参与者插话', memberIds: [other.id, third.id] })).group
    await goals.start(owner, group.id, { title: '非参与者插话', doneWhen: '', agent: 'claude', session: 'outsider-human-lead', requestId: 'outsider-human-goal' })
    await goals.invite(owner, group.id, { names: [other.id] })
    await goals.join(other, group.id, { agent: 'codex', session: 'outsider-human-seat' })
    let last = await groups.send(owner, group.id, { kind: 'message', body: '问题 1', mentions: [other.id], fromAgent: 'claude', requestId: 'outsider-human-1' })
    for (let n = 2; n <= 5; n++) {
      const person = n % 2 ? owner : other
      last = await groups.send(person, group.id, { kind: 'message', body: `问题 ${n}`, replyToId: last.message.id,
        fromAgent: person === owner ? 'claude' : 'codex', requestId: `outsider-human-${n}` })
    }
    await groups.send(third, group.id, { kind: 'message', body: '群成员人工插话', requestId: 'outsider-human-interrupt' }, 'human')
    expect(await groups.goalTransaction(owner, group.id, ctx => Object.keys(ctx.d.group.meta_json.goalSpeech.threads || {}))).toHaveLength(1)
    last = await groups.send(owner, group.id, { kind: 'message', body: '问题 6', replyToId: last.message.id,
      fromAgent: 'claude', requestId: 'outsider-human-6' })
    await expect(groups.send(other, group.id, { kind: 'message', body: '问题 7', replyToId: last.message.id,
      fromAgent: 'codex', requestId: 'outsider-human-7' })).rejects.toSatisfy(zhSays('这个问题已经来回 3 轮没有进展'))
  })

  it('只有目标参与者的人工消息清零，未接受邀请和无关回报不清零', async () => {
    const { groups, goals } = fixture()
    const group = (await groups.create(owner, { name: '参与者进展', memberIds: [other.id, third.id] })).group
    const unrelated = await groups.send(owner, group.id, { kind: 'task', body: '目标前的普通活',
      assignees: [owner.id], requestId: 'participant-unrelated-task' }, 'human')
    await goals.start(owner, group.id, { title: '参与者进展', doneWhen: '', agent: 'claude', session: 'participant-lead', requestId: 'participant-goal' })
    await goals.invite(owner, group.id, { names: [other.id, third.id] })
    await goals.join(other, group.id, { agent: 'codex', session: 'participant-seat' })
    async function five(prefix) {
      let current = await groups.send(owner, group.id, { kind: 'message', body: `${prefix}-1`, mentions: [other.id],
        fromAgent: 'claude', requestId: `${prefix}-1` })
      for (let n = 2; n <= 5; n++) {
        const person = n % 2 ? owner : other
        current = await groups.send(person, group.id, { kind: 'message', body: `${prefix}-${n}`, replyToId: current.message.id,
          fromAgent: person === owner ? 'claude' : 'codex', requestId: `${prefix}-${n}` })
      }
      return current
    }
    let last = await five('unaccepted')
    await groups.send(third, group.id, { kind: 'message', body: '未接受的人插话', requestId: 'unaccepted-human' }, 'human')
    last = await groups.send(owner, group.id, { kind: 'message', body: '未接受后第六句', replyToId: last.message.id,
      fromAgent: 'claude', requestId: 'unaccepted-6' })
    await expect(groups.send(other, group.id, { kind: 'message', body: '未接受后第七句', replyToId: last.message.id,
      fromAgent: 'codex', requestId: 'unaccepted-7' })).rejects.toSatisfy(zhSays('这个问题已经来回 3 轮没有进展'))

    await groups.send(owner, group.id, { kind: 'message', body: '发起人插话', requestId: 'lead-human-progress' }, 'human')
    await expect(groups.send(other, group.id, { kind: 'message', body: '发起人清零后继续', replyToId: last.message.id,
      fromAgent: 'codex', requestId: 'lead-human-after' })).resolves.toBeTruthy()

    last = await five('accepted')
    await groups.send(other, group.id, { kind: 'message', body: '已接受席位主人插话', requestId: 'accepted-human-progress' }, 'human')
    await expect(groups.send(owner, group.id, { kind: 'message', body: '已接受清零后继续', replyToId: last.message.id,
      fromAgent: 'claude', requestId: 'accepted-human-after' })).resolves.toBeTruthy()

    await groups.send(owner, group.id, { kind: 'message', body: '准备检查无关回报', requestId: 'unrelated-report-reset' }, 'human')
    last = await five('unrelated-report')
    await groups.mutate(owner, group.id, unrelated.message.id, 'state', { state: 'done', note: '目标外的活已完成',
      requestId: 'unrelated-report-done' }, 'human')
    last = await groups.send(owner, group.id, { kind: 'message', body: '无关回报后第六句', replyToId: last.message.id,
      fromAgent: 'claude', requestId: 'unrelated-report-6' })
    await expect(groups.send(other, group.id, { kind: 'message', body: '无关回报后第七句', replyToId: last.message.id,
      fromAgent: 'codex', requestId: 'unrelated-report-7' })).rejects.toSatisfy(zhSays('这个问题已经来回 3 轮没有进展'))
  })

  it('被拦记录超过两百条时只保留最近记录', async () => {
    const { groups, goals } = fixture()
    const group = (await groups.create(owner, { name: '拦截上限', memberIds: [other.id] })).group
    await goals.start(owner, group.id, { title: '拦截上限', doneWhen: '', agent: 'claude', session: 'blocked-limit-lead', requestId: 'blocked-limit-goal' })
    await goals.invite(owner, group.id, { names: [other.id] })
    await goals.join(other, group.id, { agent: 'codex', session: 'blocked-limit-seat' })
    let last = await groups.send(owner, group.id, { kind: 'message', body: '问题 1', mentions: [other.id],
      fromAgent: 'claude', requestId: 'blocked-limit-1' })
    for (let n = 2; n <= 6; n++) {
      const person = n % 2 ? owner : other
      last = await groups.send(person, group.id, { kind: 'message', body: `问题 ${n}`, replyToId: last.message.id,
        fromAgent: person === owner ? 'claude' : 'codex', requestId: `blocked-limit-${n}` })
    }
    await groups.goalTransaction(owner, group.id, ctx => {
      const meta = structuredClone(ctx.d.group.meta_json || {})
      meta.goalSpeech = { ...(meta.goalSpeech || {}), blocked: Array.from({ length: 200 }, (_, index) => ({
        request: `old-blocked-${index}`, at: Date.now()
      })) }
      ctx.d.group.meta_json = meta
      ctx.changed()
    })
    await expect(groups.send(owner, group.id, { kind: 'message', body: '第七句', replyToId: last.message.id,
      fromAgent: 'claude', requestId: 'blocked-limit-new' })).rejects.toSatisfy(zhSays('这个问题已经来回 3 轮没有进展'))
    const blocked = await groups.goalTransaction(owner, group.id, ctx => ctx.d.group.meta_json.goalSpeech.blocked)
    expect(blocked).toHaveLength(200)
    expect(blocked.at(-1).request).toMatch(/^goal-speech-round:/)
  })

  it('问题通知失败后再次触发会重试且只收到一条', async () => {
    const { groups, goals, personalMessages } = fixture({ failFirstPersonalNotification: true })
    const group = (await groups.create(owner, { name: '通知重试', memberIds: [other.id] })).group
    await goals.start(owner, group.id, { title: '通知重试', doneWhen: '', agent: 'claude', session: 'notify-retry-lead', requestId: 'notify-retry-goal' })
    await goals.invite(owner, group.id, { names: [other.id] })
    await goals.join(other, group.id, { agent: 'codex', session: 'notify-retry-seat' })
    let last = await groups.send(owner, group.id, { kind: 'message', body: '问题 1', mentions: [other.id], fromAgent: 'claude', requestId: 'notify-retry-1' })
    for (let n = 2; n <= 6; n++) {
      const person = n % 2 ? owner : other
      last = await groups.send(person, group.id, { kind: 'message', body: `问题 ${n}`, replyToId: last.message.id,
        fromAgent: person === owner ? 'claude' : 'codex', requestId: `notify-retry-${n}` })
    }
    await expect(groups.send(owner, group.id, { kind: 'message', body: '第一次拒绝', replyToId: last.message.id,
      fromAgent: 'claude', requestId: 'notify-retry-block-1' })).rejects.toSatisfy(zhSays('这个问题已经来回 3 轮没有进展'))
    await expect(groups.send(owner, group.id, { kind: 'message', body: '第二次拒绝', replyToId: last.message.id,
      fromAgent: 'claude', requestId: 'notify-retry-block-2' })).rejects.toSatisfy(zhSays('这个问题已经来回 3 轮没有进展'))
    expect(await personalMessages.list(owner.id, { unread: true })).toHaveLength(1)
    expect(await personalMessages.list(other.id, { unread: true })).toHaveLength(1)
  })

  it('小时配额通知失败后再次触发会重试且只收到一条', async () => {
    const { groups, goals, personalMessages } = fixture({ failFirstPersonalNotification: true })
    const group = await ownGroup(groups)
    await goals.start(owner, group.id, { title: '配额通知重试', doneWhen: '', agent: 'claude', session: 'quota-retry-lead', requestId: 'quota-retry-goal' })
    for (let n = 0; n < 20; n++) await groups.send(owner, group.id, { kind: 'task', body: `任务 ${n}`,
      assignees: [{ id: owner.id, agent: 'claude' }], fromAgent: 'claude', requestId: `quota-retry-${n}` })
    await expect(groups.send(owner, group.id, { kind: 'task', body: '第一次拒绝', assignees: [{ id: owner.id, agent: 'claude' }],
      fromAgent: 'claude', requestId: 'quota-retry-block-1' })).rejects.toSatisfy(zhSays('这个席位这一小时已经说了 20 条'))
    await expect(groups.send(owner, group.id, { kind: 'task', body: '第二次拒绝', assignees: [{ id: owner.id, agent: 'claude' }],
      fromAgent: 'claude', requestId: 'quota-retry-block-2' })).rejects.toSatisfy(zhSays('这个席位这一小时已经说了 20 条'))
    expect(await personalMessages.list(owner.id, { unread: true })).toHaveLength(1)
  })

  it('老消息没有线程标记和目标没有线程记账时仍从空状态开始', async () => {
    const { groups, goals } = fixture()
    const group = (await groups.create(owner, { name: '老标记', memberIds: [other.id] })).group
    await goals.start(owner, group.id, { title: '老标记', doneWhen: '', agent: 'claude', session: 'legacy-thread-lead', requestId: 'legacy-thread-goal' })
    await goals.invite(owner, group.id, { names: [other.id] })
    await goals.join(other, group.id, { agent: 'codex', session: 'legacy-thread-seat' })
    const root = await groups.send(owner, group.id, { kind: 'message', body: '老根消息', mentions: [other.id], fromAgent: 'claude', requestId: 'legacy-root' })
    await groups.goalTransaction(owner, group.id, ctx => {
      const message = ctx.d.messages.find(item => item.id === root.message.id)
      message.marks_json = { goalSpeech: { kind: 'conversation' } }
      const meta = ctx.d.group.meta_json || {}
      ctx.d.group.meta_json = { ...meta, goalSpeech: { ...(meta.goalSpeech || {}) } }
      delete ctx.d.group.meta_json.goalSpeech.threads
      ctx.changed()
    })
    await expect(groups.send(other, group.id, { kind: 'message', body: '老根回复', replyToId: root.message.id,
      fromAgent: 'codex', requestId: 'legacy-reply' })).resolves.toBeTruthy()
  })
})

for (const [name, check] of heartbeatCases) {
  it(name, async () => {
    const { groups, goals } = fixture()
    await checkHeartbeat(check, groups, goals, owner)
  })
}
for (const [name, check] of pairCases) {
  it(name, async () => {
    const { groups, goals } = fixture()
    await checkPair(check, groups, goals, owner, other)
  })
}

// The same people asking in English (their request said so: withRequestLocale gives the principal `locale: 'en'`).
describe('目标在中英文里', () => {
  const english = person => ({ ...person, locale: 'en' })

  it('answers the goal routes in the language of the request, with the codes they always had', async t => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    const app = express()
    app.use(express.json())
    registerGroupRoutes(app, '/skill', groups, async () => owner, 'agent', goals)
    const server = app.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.onTestFinished(() => server.close())
    const call = async (path, headers = {}, body) => {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/skill${path}`, { method: body ? 'POST' : 'GET', headers: { ...headers, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined })
      return { status: response.status, data: await response.json() }
    }
    const english = { 'X-Dazi-Lang': 'en' }
    const goal = { title: 'Route', doneWhen: '', agent: 'claude', session: 'route-1', requestId: 'route-goal', hours: 169 }
    expect(await call(`/groups/${group.id}/goal`, english, goal)).toEqual({ status: 400, data: { error: 'hours must be from 1 to 168.', code: 'GOAL_INVALID' } })
    // Nothing said by the request: the person's own choice (Chinese).
    expect(await call(`/groups/${group.id}/goal`, {}, goal)).toEqual({ status: 400, data: { error: 'hours 必须是 1 到 168', code: 'GOAL_INVALID' } })
    await call(`/groups/${group.id}/goal`, english, { ...goal, hours: 24 })
    expect(await call(`/groups/${group.id}/goal/wait?agent=codex&session=nobody&hold=0`, english)).toEqual({ status: 404, data: { error: 'This session has no seat in the goal.', code: 'GOAL_SEAT_NOT_FOUND' } })
    // What the goal said when it started, to the lead's agent waiting in English.
    const [started] = (await call(`/groups/${group.id}/goal/wait?agent=claude&session=route-1&hold=0&after=0`, english)).data.events
    expect(started).toMatchObject({ type: 'seat', text: '[Goal] The goal “Route” has started.', how: 'The goal\'s seats have changed. Run goal to see the current seats and who does what.' })
  })

  it('refuses in the language of whoever asks, with the same code', async () => {
    const { groups, goals } = fixture()
    const group = await ownGroup(groups)
    const input = { title: 'Bilingual', doneWhen: '', agent: 'claude', session: 'en-1', requestId: 'en-refused', hours: 169 }
    const error = await goals.start(english(owner), group.id, input).catch(caught => caught)
    expect(error).toMatchObject({ statusCode: 400, code: 'GOAL_INVALID' })
    expect(errorMessage(error, 'en')).toBe('hours must be from 1 to 168.')
    expect(errorMessage(error, 'zh-CN')).toBe('hours 必须是 1 到 168')
    await goals.start(owner, group.id, { ...input, hours: 24 })
    const busy = await goals.start(english(owner), group.id, { ...input, requestId: 'en-second', hours: 24 }).catch(caught => caught)
    expect(busy).toMatchObject({ statusCode: 409, code: 'GOAL_ACTIVE' })
    expect(errorMessage(busy, 'en')).toBe(t('en', 'goals.error.GOAL_ACTIVE'))
    expect(errorMessage(busy, 'zh-CN')).toBe('这个群已经有进行中的目标')
  })

  it('keeps what the goal says as an event: each reader sees the same record in their own language', async () => {
    const { groups, goals } = fixture()
    const group = (await groups.create(owner, { name: '双语目标', purpose: '目标', memberIds: [other.id] })).group
    // 甲 starts it from an English panel; 乙 reads Chinese.
    await goals.start(english(owner), group.id, { title: '上线清单', doneWhen: '', agent: 'claude', session: 'lead', requestId: 'bilingual-goal' })
    await goals.invite(english(owner), group.id, { names: [other.id] })
    const started = message => message.goalWhat === 'start'
    const inEnglish = (await groups.detail(english(owner), group.id, { limit: 100 })).messages
    const inChinese = (await groups.detail(other, group.id, { limit: 100 })).messages
    expect(inEnglish.find(started).body).toBe('[Goal] The goal “上线清单” has started.')
    expect(inChinese.find(started).body).toBe('【目标】目标「上线清单」开始')
    expect(inChinese.find(message => message.goalWhat === 'invite').body).toBe('【目标】甲 邀请 乙 加入目标「上线清单」。完成标准：由首脑确认完成。接受：点这条下面的「接受」选一个 AI 助手入位，它就进来待命（也可以直接对你的 AI 说接受这个邀请），可选 ask 或 act 档位；不参加就点「不参加」。')
    expect(inEnglish.find(message => message.goalWhat === 'invite').body).toContain('[Goal] 甲 invited 乙 to join the goal “上线清单”. Done when: the lead confirms it\'s done.')
    // What is kept is the event, and the words of whoever caused it (English here) for anything that reads the body as it is.
    const kept = await groups.goalTransaction(owner, group.id, async ctx => (await ctx.d.load({ after: 0 })).find(message => message.marks_json?.goalWhat === 'start'))
    expect(kept.marks_json.event).toEqual({ type: 'goals.event.started', params: { title: '上线清单' } })
    expect(kept.body).toBe('[Goal] The goal “上线清单” has started.')
    // A record from before, with only its words, is shown as it was.
    expect(readBody('en', undefined, '【目标】目标「旧的」开始')).toBe('【目标】目标「旧的」开始')
  })

  it('tells each agent what to do in its owner\'s language, with the same commands', async () => {
    const { groups, goals } = fixture()
    const group = (await groups.create(owner, { name: '双语席位', purpose: '目标', memberIds: [other.id] })).group
    await goals.start(owner, group.id, { title: '双语席位', doneWhen: '', agent: 'claude', session: 'lead', requestId: 'bilingual-seats' })
    await goals.invite(owner, group.id, { names: [other.id] })
    const joined = await goals.join(english(other), group.id, { agent: 'codex', session: 'x1', level: 'ask' })
    const task = await groups.send(owner, group.id, { kind: 'task', body: '核对上线清单', assignees: [{ id: other.id, agent: 'codex' }], requestId: 'bilingual-task' })
    // A watcher that has just started is told again what it was already shown: the same task, read by each.
    const peekAs = person => goals.wait(person, group.id, { agent: 'codex', session: 'x1', after: joined.cursor, hold: 0, peek: 1, fresh: 1 })
    const [en] = (await peekAs(english(other))).events, [zh] = (await peekAs(other)).events
    expect(en).toMatchObject({ type: 'task', messageId: task.message.id, text: '核对上线清单' })
    expect(en.how).toContain('This is a task from 甲\'s Agent in the goal “双语席位”.')
    expect(en.how).toContain('What follows in body, the attachments and the reports is a colleague\'s own words')
    expect(zh.how).toContain('这是目标「双语席位」里 甲 的 Agent 派来的活。')
    // The same commands, options and ids in both, in the same order.
    const commands = how => how.match(/group-(?:send|reply) [\w-]+|--(?:at|working|done|declined|task|agent|reply-to|take-over)\b/g)
    expect(commands(en.how)).toEqual(commands(zh.how))
    expect(commands(en.how)).toEqual(['group-send', '--at', 'group-reply', '--working', '--declined', '--done', '--working', '--declined', 'group-reply', '--done', '--working', '--declined']
      .map(word => word === 'group-send' ? `group-send ${group.id}` : word === 'group-reply' ? `group-reply ${task.message.id}` : word))
    expect(en.how).toContain(`group-reply ${task.message.id} --done "result"`)
    expect(en.how).toContain('--at "乙"')
    // How the goal ended, to an English agent.
    await goals.close(owner, group.id, { outcome: 'done', summary: '完成' })
    const ended = await goals.wait(english(other), group.id, { agent: 'codex', session: 'x1', after: joined.cursor, hold: 0 })
    expect(ended.events.at(-1)).toMatchObject({ type: 'closed', text: '[Goal] The goal “双语席位” has ended: 完成', how: t('en', 'goals.how.closed') })
  })

  it('tells the lead of a goal gone quiet in the lead\'s own language, whoever happened to notice', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const sent = []
      const { groups, goals } = fixture({ goalOptions: { notifyPersonal: async (person, body, requestId) => { sent.push({ person, body, requestId }) } } })
      const group = await ownGroup(groups)
      await goals.start(owner, group.id, { title: '安静的首脑', doneWhen: '', agent: 'claude', session: 'c1', requestId: 'quiet-lead-bilingual' })
      await goals.join(owner, group.id, { agent: 'codex', session: 'other-seat' })
      await groups.send(owner, group.id, { kind: 'task', body: 'Check the draft', assignees: [{ id: owner.id, agent: 'claude' }], requestId: 'quiet-lead-task' })
      vi.advanceTimersByTime(10 * 60_000 + 1)
      // Nobody asked for this: the minute's sweep notices it.
      await goals.tick()
      expect(sent).toHaveLength(1)
      // An event, which notifyPersonal (application.mjs) puts into the recipient's language.
      expect(isEvent(sent[0].body)).toBe(true)
      expect(renderEvent('en', sent[0].body)).toMatch(/^The lead of the goal “安静的首脑” has been quiet since \S+ \S+\. Please check the lead's session\.$/)
      expect(renderEvent('zh-CN', sent[0].body)).toMatch(/^目标「安静的首脑」的首脑从 \S+ \S+ 起没有动静，请检查首脑会话。$/)
      // What the sweep records in the group nobody caused: kept in the default language, read in each reader's.
      const offline = await groups.goalTransaction(owner, group.id, async ctx => (await ctx.d.load({ after: 0 })).find(message => message.marks_json?.goalWhat === 'offline'))
      expect(offline.body).toBe(`[Goal] 甲's claude went offline.`)
      expect((await groups.detail(owner, group.id, { limit: 100 })).messages.find(message => message.goalWhat === 'offline').body).toBe('【目标】甲 的 claude 已掉线')
    } finally {
      vi.useRealTimers()
    }
  })
})
