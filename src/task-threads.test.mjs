// @vitest-environment node
import { describe, it, expect } from 'vitest'
import express from 'express'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { createMemoryGroupStore, createGroups } from '../server/groups.mjs'
import { createMemoryMessageStore, createMessages } from '../server/messages.mjs'
import {
  createMemoryTaskThreadStore, createTaskThreads, migrateTaskThreads, registerTaskThreadRoutes,
} from '../server/task-threads.mjs'

const who = id => ({ kind: 'user', id, name: id })
const [a, b, c, d, x] = ['甲', '乙', '丙', '丁', '外人'].map(who)
const people = [a, b, c, d, x]

function fixture(options = {}) {
  const identity = { getUser: async id => people.find(p => p.id === id), listUsers: async ({ q }) => people.filter(p => p.name === q) }
  const roles = new Map(people.map(p => [p.id, p.id === a.id ? 'owner' : 'member']))
  const groups = createGroups({
    store: createMemoryGroupStore(), identity,
    accessible: async p => [{ project: { id: 'p', name: '正式项目' }, role: roles.get(p.id) }],
    projectMembers: async () => [...roles].map(([id, role]) => ({ id, name: id, role })),
    fileMeta: async fileId => ({ fileId, fileName: '文件' }), openFile: async () => ({ name: '文件' }),
    readEntry: async () => ({ content: '内容' }), share: async () => ({ title: '条目' }), aiStreakLimit: null,
  })
  const messages = createMessages({ store: createMemoryMessageStore(), identity, groups, keptFile: async () => ({ fileName: '文件' }) })
  const threads = createTaskThreads({ store: createMemoryTaskThreadStore(), groups, messages, identity, ...options })
  return { groups, messages, threads }
}
const timeline = async (groups, me, gid) => (await groups.detail(me, gid, { peek: '1' }, 'human')).messages
const ids = list => list.map(p => p.id).sort()

describe('群里发起的任务', () => {
  it('任务编号就是那条群任务消息的编号，发起人和被点名的人都是平权成员', async () => {
    const { groups, threads } = fixture()
    const { group } = await groups.create(a, { name: '协作', memberIds: [b.id, c.id, d.id] })
    const { task } = await threads.open(a, { source: 'group', groupId: group.id, to: [b.id], title: '核对口径', body: '把 11 月口径核一遍', criteria: '两边数字对上', requestId: randomUUID() }, 'human')
    expect(task).toMatchObject({ source: { type: 'group', id: group.id }, title: '核对口径', criteria: '两边数字对上', status: 'open', thread: `task:${task.id}`, createdBy: a.id })
    expect(ids(task.members)).toEqual(ids([a, b]))
    const posted = (await timeline(groups, a, group.id)).find(m => m.id === task.id)
    expect(posted).toMatchObject({ kind: 'task', thread: `task:${task.id}` })
    expect((await threads.get(b, task.id)).task.id).toBe(task.id)
    await expect(threads.get(c, task.id)).rejects.toMatchObject({ statusCode: 403, code: 'TASK_FORBIDDEN' })
    await expect(threads.get(a, randomUUID())).rejects.toMatchObject({ statusCode: 404, code: 'TASK_NOT_FOUND' })
  })

  it('任何成员都能中途拉人、在任务里说话、结案；不设主管', async () => {
    const { groups, threads } = fixture()
    const { group } = await groups.create(a, { name: '协作', memberIds: [b.id, c.id] })
    const { task } = await threads.open(a, { source: 'group', groupId: group.id, to: [b.id], title: '补测试', body: '补两条用例', requestId: randomUUID() }, 'human')
    const added = await threads.addMembers(b, task.id, { to: [c.id] }, 'agent')
    expect(ids(added.task.members)).toEqual(ids([a, b, c]))
    await expect(threads.addMembers(b, task.id, { to: [x.id] }, 'agent')).rejects.toMatchObject({ statusCode: 400, code: 'TASK_MEMBER_NOT_IN_GROUP' })
    const said = await threads.reply(c, task.id, { body: '第一条补好了', requestId: randomUUID() }, 'agent')
    const inGroup = (await timeline(groups, a, group.id)).find(m => m.id === said.message.id)
    expect(inGroup).toMatchObject({ thread: `task:${task.id}`, body: '第一条补好了' })
    const closed = await threads.close(c, task.id, { outcome: 'done', summary: '两条用例都补了' }, 'agent')
    expect(closed.task).toMatchObject({ status: 'done', summary: '两条用例都补了', closedBy: c.id })
    const card = (await timeline(groups, a, group.id)).find(m => m.id === closed.card.id)
    // AI 结案回报收进右侧 side 并带 forPeople 强提醒标记；真人在面板结案见下方取消用例
    expect(card).toMatchObject({ lane: 'side', forPeople: true, thread: `task:${task.id}` })
    expect(card.body).toContain('补测试')
    expect(card.body).toContain('两条用例都补了')
    await expect(threads.close(a, task.id, { outcome: 'done', summary: '重复' }, 'human')).rejects.toMatchObject({ statusCode: 409, code: 'TASK_CLOSED' })
    await expect(threads.reply(b, task.id, { body: '晚了', requestId: randomUUID() }, 'agent')).rejects.toMatchObject({ statusCode: 409, code: 'TASK_CLOSED' })
    const after = (await timeline(groups, b, group.id)).find(m => m.id === task.id).task
    expect(after.people.every(p => !['unread', 'read', 'working'].includes(p.state))).toBe(true)
  })

  it('取消也是任何成员都能做，结果卡写明是取消', async () => {
    const { groups, threads } = fixture()
    const { group } = await groups.create(a, { name: '协作', memberIds: [b.id] })
    const { task } = await threads.open(a, { source: 'group', groupId: group.id, to: [b.id], title: '先不做了', body: '排期变了', requestId: randomUUID() }, 'human')
    const closed = await threads.close(b, task.id, { outcome: 'cancelled', summary: '排期变了，下周再说' }, 'human')
    expect(closed.task).toMatchObject({ status: 'cancelled', closedBy: b.id })
    expect(closed.card.body).toContain('取消')
  })
})

describe('私聊里发起的任务', () => {
  it('任务编号就是私聊任务的编号，中途能加人，回话挂在任务上', async () => {
    const { messages, threads } = fixture()
    const { task } = await threads.open(a, { source: 'dm', to: [b.id], title: '周五前交竞品分析', body: '要求见附件', requestId: randomUUID() }, 'human')
    expect(task).toMatchObject({ source: { type: 'dm' }, status: 'open', thread: `task:${task.id}` })
    expect(ids(task.members)).toEqual(ids([a, b]))
    expect((await messages.task(a, task.id)).id).toBe(task.id)
    expect((await messages.inbox(b, { open: true })).some(m => m.taskId === task.id)).toBe(true)
    const added = await threads.addMembers(b, task.id, { to: [c.id] }, 'agent')
    expect(ids(added.task.members)).toEqual(ids([a, b, c]))
    expect((await messages.inbox(c, { open: true })).some(m => m.taskId === task.id)).toBe(true)
    await threads.reply(c, task.id, { body: '我负责价格那部分', requestId: randomUUID() }, 'agent')
    for (const person of [a, b]) {
      const got = (await messages.inbox(person, {})).find(m => m.body === '我负责价格那部分')
      expect(got).toMatchObject({ thread: `task:${task.id}` })
    }
    const closed = await threads.close(b, task.id, { outcome: 'done', summary: '三部分都交了' }, 'agent')
    expect(closed.task.status).toBe('done')
    for (const person of [a, c]) expect((await messages.inbox(person, {})).some(m => m.body.includes('三部分都交了'))).toBe(true)
  })
})

describe('老办法派出去的活', () => {
  it('群里用老办法派的活，成员第一次按编号来看时自动成为任务讨论区', async () => {
    const { groups, threads } = fixture()
    const { group } = await groups.create(a, { name: '协作', memberIds: [b.id, c.id] })
    const { message } = await groups.send(a, group.id, { kind: 'task', body: '核对清单', assignees: [b.id], requestId: randomUUID() }, 'agent')
    const { task } = await threads.get(b, message.id)
    expect(task).toMatchObject({ id: message.id, status: 'open', source: { type: 'group', id: group.id } })
    expect(ids(task.members)).toEqual(ids([a, b]))
    await expect(threads.get(c, message.id)).rejects.toMatchObject({ statusCode: 403 })
  })
  it('私聊用老办法派的活也一样', async () => {
    const { messages, threads } = fixture()
    const sent = await messages.send({ principal: a }, { to: b.name, body: '请核对后回报', kind: 'task' })
    const { task } = await threads.get(b, sent.task)
    expect(task).toMatchObject({ id: sent.task, status: 'open', source: { type: 'dm' } })
    expect(ids(task.members)).toEqual(ids([a, b]))
  })
})

describe('AI 连着说太多就先停下等人', () => {
  it('同一件任务里 AI 连发到上限，再发被拦并转成等人；人说一句就恢复', async () => {
    const { groups, threads } = fixture({ aiStreakLimit: 3 })
    const { group } = await groups.create(a, { name: '协作', memberIds: [b.id] })
    const { task } = await threads.open(a, { source: 'group', groupId: group.id, to: [b.id], title: '对账', body: '对一下', requestId: randomUUID() }, 'human')
    for (let i = 0; i < 3; i++) await threads.reply(i % 2 ? a : b, task.id, { body: `第 ${i + 1} 句`, requestId: randomUUID() }, 'agent')
    await expect(threads.reply(b, task.id, { body: '第 4 句', requestId: randomUUID() }, 'agent')).rejects.toMatchObject({ statusCode: 429, code: 'TASK_AI_PAUSED' })
    expect((await threads.get(a, task.id)).task.status).toBe('waiting_human')
    await threads.reply(a, task.id, { body: '我看了，继续', requestId: randomUUID() }, 'human')
    expect((await threads.get(a, task.id)).task.status).toBe('open')
    await threads.reply(b, task.id, { body: '好', requestId: randomUUID() }, 'agent')
  })
})

describe('我的任务', () => {
  it('列出我在里面、还没了结的任务；结了的默认不列', async () => {
    const { groups, threads } = fixture()
    const { group } = await groups.create(a, { name: '协作', memberIds: [b.id, c.id] })
    const one = (await threads.open(a, { source: 'group', groupId: group.id, to: [b.id], title: '一', body: '一', requestId: randomUUID() }, 'human')).task
    const two = (await threads.open(a, { source: 'dm', to: [b.id], title: '二', body: '二', requestId: randomUUID() }, 'human')).task
    expect(ids((await threads.mine(b)).tasks)).toEqual([one.id, two.id].sort())
    expect((await threads.mine(c)).tasks).toEqual([])
    await threads.close(b, one.id, { outcome: 'done', summary: '好了' }, 'human')
    expect(ids((await threads.mine(b)).tasks)).toEqual([two.id])
    expect(ids((await threads.mine(b, { all: true })).tasks)).toEqual([one.id, two.id].sort())
  })
})

describe('建表和接口', () => {
  it('只建一张新表，不改旧表', async () => {
    const statements = []
    await migrateTaskThreads({ query: async sql => { statements.push(String(sql)); return [[], []] } })
    expect(statements.filter(sql => /CREATE TABLE IF NOT EXISTS\s+`?kb_task_threads`?/i.test(sql))).toHaveLength(1)
    expect(statements.some(sql => /ALTER\s+TABLE|DROP\s+/i.test(sql))).toBe(false)
  })

  it('接口：发起、查看、拉人、说话、结案、我的任务', async () => {
    const { groups, threads } = fixture()
    const { group } = await groups.create(a, { name: '协作', memberIds: [b.id, c.id] })
    const app = express(); app.use(express.json())
    registerTaskThreadRoutes(app, '/api', threads, async req => people.find(p => p.id === decodeURIComponent(req.get('x-user'))), 'agent')
    const server = app.listen(0); await once(server, 'listening')
    const call = async (user, method, path, body) => {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/api/task-threads${path}`, {
        method, headers: { 'content-type': 'application/json', 'x-user': encodeURIComponent(user.id) }, body: body ? JSON.stringify(body) : undefined })
      return { status: res.status, json: await res.json() }
    }
    try {
      const opened = await call(a, 'POST', '', { source: 'group', groupId: group.id, to: [b.id], title: '走接口', body: '走一遍', requestId: randomUUID() })
      expect(opened.status).toBe(200)
      const id = opened.json.task.id
      expect((await call(b, 'GET', `/${id}`)).json.task.id).toBe(id)
      expect((await call(c, 'GET', `/${id}`)).status).toBe(403)
      expect((await call(b, 'POST', `/${id}/members`, { to: [c.id] })).json.task.members).toHaveLength(3)
      expect((await call(c, 'POST', `/${id}/replies`, { body: '收尾', requestId: randomUUID() })).status).toBe(200)
      expect((await call(c, 'GET', '')).json.tasks.map(t => t.id)).toEqual([id])
      expect((await call(c, 'POST', `/${id}/close`, { outcome: 'done', summary: '走通了' })).json.task.status).toBe('done')
      expect((await call(a, 'POST', `/${id}/close`, { outcome: 'done', summary: '再结' })).status).toBe(409)
    } finally { server.close() }
  })
})
