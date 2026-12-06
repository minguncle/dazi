// @vitest-environment node
import express from 'express'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMemoryGroupStore, createGroups } from '../server/groups.mjs'
import { createMemoryMessageStore, createMessages } from '../server/messages.mjs'
import { createMemoryTaskThreadStore, createTaskThreads, registerTaskThreadRoutes } from '../server/task-threads.mjs'
import { PYTHON_CHILD_TIMEOUT_MS } from './test/python-timeouts.mjs'

vi.setConfig({ testTimeout: PYTHON_CHILD_TIMEOUT_MS })

const python = process.platform === 'win32' ? 'python' : 'python3'
const vaultPath = fileURLToPath(new URL('../server/skill-assets/dazi.py', import.meta.url))
const exec = promisify(execFile)
const group = '9e0b0000-1111-4222-8333-444455556666'
const task = { id: '7a7a0000-1111-4222-8333-444455556666', title: '接口联调' }
const short = task.id.slice(0, 8)
const legacy = { id: '6c6c0000-1111-4222-8333-444455556666', people: [] }
const legacyShort = legacy.id.slice(0, 8)
const disabledHint = '服务端还没开放任务讨论区，照原来的 send --task、group-send --task'
const taskPath = `/task-threads/${task.id}`
const contextPath = '/api/kb-projects/ps1/skill-api/context'
let dir, server, calls, capabilities

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'zy-vault-threads-'))
})

async function startServer(app) {
  server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
}

async function startMockServer() {
  calls = []
  capabilities = { tasks: { threads: true } }
  const app = express()
  app.use(express.json())
  app.get('/api/auth/me', (_req, res) => res.json({
    user: { id: 'wang', name: '王小明' },
    projects: [{ id: 'ps1', name: '个人空间', personalSpace: true, role: 'owner' }],
  }))
  const context = express.Router()
  app.use(contextPath, context)
  context.use((req, _res, next) => {
    calls.push({ method: req.method, path: req.path, query: { ...req.query }, body: req.body })
    next()
  })
  context.get('/capabilities', (_req, res) => {
    if (capabilities === null) return res.sendStatus(404)
    return res.json(capabilities)
  })
  context.get('/groups', (_req, res) => res.json({ available: true, groups: [{ id: group, name: '开发群' }] }))
  context.post('/task-threads', (_req, res) => res.json({ task }))
  context.get('/task-threads', (_req, res) => res.json({ tasks: [task] }))
  context.get(['/task-threads/' + short, taskPath], (_req, res) => res.json({ task }))
  context.get(`/task-threads/${legacyShort}`, (_req, res) => res.status(404).json({ error: '没有这个讨论区' }))
  context.get('/task-threads/forbidden', (_req, res) => res.status(403).json({ error: '这个讨论区无权查看' }))
  context.post(taskPath + '/members', (_req, res) => res.json({ task }))
  context.post(taskPath + '/replies', (req, res) => res.json({ task, message: { body: req.body.body } }))
  context.post(taskPath + '/close', (req, res) => res.json({ task, card: { summary: req.body.summary } }))
  context.get(`/messages/tasks/${legacyShort}`, (_req, res) => res.json(legacy))
  context.get('/messages/tasks', (_req, res) => res.json({ tasks: [legacy] }))
  await startServer(app)
}

afterEach(async () => {
  if (server) {
    await new Promise(resolve => server.close(resolve))
    server = undefined
  }
  if (dir) await rm(dir, { recursive: true, force: true })
})

function vaultAs(token, ...args) {
  return exec(python, ['-B', vaultPath, ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      ...process.env,
      CODEX_THREAD_ID: '', CODEX_TOOL_CALL_ID: '', ANTIGRAVITY_CONVERSATION_ID: '', ANTIGRAVITY_AGENT: '',
      DSH_SESSION_ID: '', CLAUDE_SESSION_ID: '', CLAUDE_CODE_SESSION_ID: '', CLAUDE_CONVERSATION_ID: '',
      CLAUDECODE: '1', PYTHONIOENCODING: 'utf-8', DAZI_LANG: 'zh-CN', DAZI_HOME: dir, DAZI_PROJECT: '', DAZI_TOKEN: token,
      DAZI_URL: `http://127.0.0.1:${server.address().port}/api`,
    },
  })
}

const vault = (...args) => vaultAs('zyp_test', ...args)

async function result(...args) {
  return JSON.parse((await vault(...args)).stdout)
}

const paths = () => calls.map(call => `${call.method} ${call.path}`)

describe('命令与接口约定', () => {
  beforeEach(startMockServer)

  it('task-new：私聊直接开，群名和短群号都解析为群编号', async () => {
    expect(await result('task-new', '接口联调', '--to', '甲，乙', '--request-id', 'create-a')).toEqual({ task })
    expect(paths()).toEqual(['GET /capabilities', 'POST /task-threads'])
    expect(calls.at(-1).body).toEqual({ source: 'dm', to: ['甲', '乙'], title: '接口联调', body: '', criteria: '', requestId: 'create-a' })

    for (const target of ['开发群', group.slice(0, 8)]) {
      calls = []
      await result('task-new', '接口联调', '--to', '甲', '--group', target, '--body', '核对字段', '--done-when', '双方对齐', '--request-id', 'create-b')
      expect(paths()).toEqual(['GET /capabilities', 'GET /groups', 'POST /task-threads'])
      expect(calls.at(-1).body).toEqual({ source: 'group', groupId: group, to: ['甲'], title: '接口联调', body: '核对字段', criteria: '双方对齐', requestId: 'create-b' })
    }
  })

  it('task-add、task-reply 和 task-close：短号查出完整编号，回话和结论保留返回内容', async () => {
    expect(await result('task-add', short, '甲,乙')).toEqual({ task })
    expect(paths()).toEqual(['GET /capabilities', `GET /task-threads/${short}`, `POST ${taskPath}/members`])
    expect(calls.at(-1).body).toEqual({ to: ['甲', '乙'] })

    calls = []
    expect(await result('task-reply', task.id, '第一轮已对齐', '--request-id', 'reply-a')).toEqual({ task, message: { body: '第一轮已对齐' } })
    expect(paths()).toEqual(['GET /capabilities', `POST ${taskPath}/replies`])
    expect(calls.at(-1).body).toEqual({ body: '第一轮已对齐', requestId: 'reply-a' })

    for (const [flag, outcome, summary] of [['--done', 'done', '联调通过'], ['--cancel', 'cancelled', '双方改期']]) {
      calls = []
      expect(await result('task-close', short, flag, summary)).toEqual({ task, card: { summary } })
      expect(paths()).toEqual(['GET /capabilities', `GET /task-threads/${short}`, `POST ${taskPath}/close`])
      expect(calls.at(-1).body).toEqual({ outcome, summary })
    }
  })

  it('tasks --mine 查询我参与的讨论区，原来的 tasks 仍查派出的活', async () => {
    expect(await result('tasks', '--mine')).toEqual({ tasks: [task] })
    expect(paths()).toEqual(['GET /capabilities', 'GET /task-threads'])
    expect(calls.at(-1).query).toEqual({})

    expect(await result('tasks', '--mine', '--all')).toEqual({ tasks: [task] })
    expect(calls.at(-1).query).toEqual({ all: '1' })

    calls = []
    expect(await result('tasks', '--limit', '2')).toEqual({ tasks: [legacy] })
    expect(paths()).toEqual(['GET /messages/tasks'])
    expect(calls.at(-1).query).toEqual({ limit: '2', open: '1' })
  })

  it('task：先查讨论区，只有 404 才按原样查旧汇总', async () => {
    expect(await result('task', short)).toEqual({ task })
    expect(paths()).toEqual(['GET /capabilities', `GET /task-threads/${short}`])

    calls = []
    expect(await result('task', legacyShort)).toEqual(legacy)
    expect(paths()).toEqual(['GET /capabilities', `GET /task-threads/${legacyShort}`, `GET /messages/tasks/${legacyShort}`])

    calls = []
    await expect(vault('task', 'forbidden')).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('这个讨论区无权查看') })
    expect(paths()).toEqual(['GET /capabilities', 'GET /task-threads/forbidden'])
  })

  it('老服务端没有能力位时提示原用法，既不发起讨论区请求也不改旧任务查询', async () => {
    capabilities = { groups: { available: true } }
    for (const args of [
      ['task-new', '接口联调', '--to', '甲', '--group', '开发群'], ['task-add', short, '甲'],
      ['task-reply', short, '进度'], ['task-close', short, '--done', '结论'], ['tasks', '--mine'],
    ]) {
      calls = []
      await expect(vault(...args)).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining(disabledHint) })
      expect(paths()).toEqual(['GET /capabilities'])
    }

    capabilities = null
    calls = []
    await expect(vault('tasks', '--mine')).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining(disabledHint) })
    expect(await result('task', legacyShort)).toEqual(legacy)
    expect(paths()).toEqual(['GET /capabilities', 'GET /capabilities', `GET /messages/tasks/${legacyShort}`])
  })
})

it('真实任务链路：按姓名发起私聊任务，受邀人用短号拉人、发言和结案', async () => {
  const author = { kind: 'user', id: 'author-test', name: '李小林' }
  const assignee = { kind: 'user', id: 'assignee-test', name: '陈晓' }
  const reviewer = { kind: 'user', id: 'reviewer-test', name: '林宁' }
  const people = [author, assignee, reviewer]
  const identity = {
    getUser: async id => people.find(person => person.id === id),
    listUsers: async ({ q }) => people.filter(person => person.name === q),
  }
  const groups = createGroups({ store: createMemoryGroupStore(), identity, accessible: async () => [] })
  const messages = createMessages({ store: createMemoryMessageStore(), identity, groups })
  const threads = createTaskThreads({ store: createMemoryTaskThreadStore(), identity, groups, messages })
  const tokenOf = person => `zyp_${person.id}`
  const principal = req => people.find(person => req.get('Authorization') === `Bearer ${tokenOf(person)}`)
  const app = express()
  app.use(express.json())
  app.get('/api/auth/me', (req, res) => res.json({
    user: principal(req), projects: [{ id: 'ps1', name: '个人空间', personalSpace: true, role: 'owner' }],
  }))
  app.get(contextPath + '/capabilities', (_req, res) => res.json({ tasks: { threads: true } }))
  registerTaskThreadRoutes(app, contextPath, threads, principal, 'agent')
  await startServer(app)
  const run = async (person, ...args) => JSON.parse((await vaultAs(tokenOf(person), ...args)).stdout)

  const open = ['task-new', '核对接口', '--to', assignee.name, '--body', '核对枚举值', '--done-when', '两端一致', '--request-id', 'open-integration']
  const { task: opened } = await run(author, ...open)
  const id = opened.id
  const shortId = id.slice(0, 8)
  expect(opened).toMatchObject({ source: { type: 'dm' }, createdBy: author.id, criteria: '两端一致', status: 'open' })
  expect(opened.members.map(person => person.id)).toEqual([author.id, assignee.id])
  expect((await run(author, ...open)).task.id).toBe(id)
  expect((await messages.inbox(assignee, { open: true })).filter(message => message.body === '核对枚举值')).toEqual([
    expect.objectContaining({ taskId: id, fromId: author.id, state: 'unread' }),
  ])

  expect((await run(assignee, 'task-add', shortId, reviewer.name)).task.members.map(person => person.id)).toEqual([author.id, assignee.id, reviewer.id])
  expect((await messages.inbox(reviewer, { open: true })).find(message => message.taskId === id)).toMatchObject({ state: 'unread', fromId: assignee.id })

  const reply = ['task-reply', shortId, '枚举值已核对', '--request-id', 'reply-integration']
  const { message: posted } = await run(reviewer, ...reply)
  expect(posted).toMatchObject({ body: '枚举值已核对', thread: `task:${id}`, fromId: reviewer.id })
  expect((await run(reviewer, ...reply)).message.id).toBe(posted.id)
  for (const person of [author, assignee]) {
    expect((await messages.inbox(person, {})).filter(message => message.body === posted.body)).toEqual([
      expect.objectContaining({ thread: `task:${id}`, fromId: reviewer.id }),
    ])
  }

  const closed = await run(reviewer, 'task-close', shortId, '--done', '两端一致')
  expect(closed.task).toMatchObject({ id, status: 'done', summary: '两端一致', closedBy: reviewer.id })
  expect(closed.card).toMatchObject({ body: '【任务完成】核对接口：两端一致', fromId: reviewer.id })
  expect(closed.card).not.toHaveProperty('thread')
  for (const person of [author, assignee]) {
    expect((await messages.inbox(person, {})).filter(message => message.body === closed.card.body)).toHaveLength(1)
  }
  for (const person of [assignee, reviewer]) {
    expect((await messages.inbox(person, {})).find(message => message.taskId === id)).toMatchObject({ state: 'done', outcome: 'done', outcomeNote: '两端一致' })
  }
  expect((await run(reviewer, 'tasks', '--mine')).tasks).toEqual([])
  expect((await run(reviewer, 'tasks', '--mine', '--all')).tasks).toEqual([closed.task])

  const { task: previousDm } = await messages.send({ principal: author }, { kind: 'task', to: reviewer.name, body: '核对旧版接口' })
  const { group: previousGroup } = await groups.create(author, { name: '测试群', memberIds: [assignee.id] })
  const { message: previousGroupTask } = await groups.send(author, previousGroup.id, {
    kind: 'task', body: '核对旧版文档', assignees: [assignee.id], requestId: 'legacy-group-task',
  }, 'agent')
  expect((await run(reviewer, 'task', previousDm.slice(0, 8))).task).toMatchObject({ id: previousDm, source: { type: 'dm' }, title: '核对旧版接口' })
  expect((await run(assignee, 'task', previousGroupTask.id.slice(0, 8))).task).toMatchObject({ id: previousGroupTask.id, source: { type: 'group', id: previousGroup.id }, title: '核对旧版文档' })
})
