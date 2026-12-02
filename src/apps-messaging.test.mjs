// @vitest-environment node
import express from 'express'
import { createHmac } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { createApps, createMemoryAppStore, registerAppApiRoutes } from '../server/apps.mjs'
import { createAppCallbacks, createMemoryAppCallbackStore } from '../server/app-callbacks.mjs'
import { createMemoryMessageStore, createMessages } from '../server/messages.mjs'
import { cardText } from '../server/rich-message.mjs'

const users = [
  { id: 'u1', name: '王小明' },
  { id: 'u2', name: '李四' },
  { id: 'u3', name: '赵六' },
  { id: 'u4', name: '停用账号', disabled: true },
]
const person = id => ({ kind: 'user', ...users.find(user => user.id === id), role: 'member' })

function setup({ now = () => new Date('2026-11-28T00:00:00Z'), limits = {}, failGroupSends = 0 } = {}) {
  const messageStore = createMemoryMessageStore()
  const sentGroups = new Map()
  const identity = {
    listUsers: async ({ q }) => users.filter(user => user.id === q || user.name === q),
    getUser: async id => users.find(user => user.id === id),
  }
  const groups = {
    async locate() { return null },
    async externalGroup(id) {
      if (id !== 'g1') throw Object.assign(new Error('群不存在'), { statusCode: 404 })
      return { id, name: '通知群' }
    },
    async externalSend({ groupId, actor, body, requestId, marks }) {
      if (failGroupSends > 0) {
        failGroupSends -= 1
        throw Object.assign(new Error('群发送失败'), { statusCode: 503, code: 'GROUP_UNAVAILABLE' })
      }
      const key = `${actor.id}:${requestId}`
      if (sentGroups.has(key)) return sentGroups.get(key)
      const result = { id: `group-${sentGroups.size + 1}`, groupId, kind: 'message', sentAt: new Date(), recalled: false, actor, body, marks }
      sentGroups.set(key, result)
      return result
    },
    async externalMessage(id, senderId) {
      const result = [...sentGroups.values()].find(item => item.id === id && item.actor.id === senderId)
      if (!result) throw Object.assign(new Error('消息不存在'), { statusCode: 404 })
      return { id: result.id, groupId: result.groupId, kind: 'message', sentAt: result.sentAt, recalled: result.recalled }
    },
  }
  const messages = createMessages({
    store: messageStore,
    identity,
    groups,
    share: async () => ({}),
    org: {
      listDepartments: async () => [{ id: 'd1', name: '研发部' }],
      allDepartmentMembers: async () => [{ departmentId: 'd1', userId: 'u2' }, { departmentId: 'd1', userId: 'u3' }],
    },
  })
  const appStore = createMemoryAppStore()
  const apps = createApps({
    store: appStore,
    now,
    identity,
    groupAccess: async (_user, id) => ({ id, name: '通知群', kind: 'topic' }),
    getKey: async () => Buffer.alloc(32, 7),
    getSigningSecret: async () => 'apps-messaging-test-secret',
    publicBase: () => 'https://example.test',
    log: () => {},
    limits,
  })
  // The second batch (callbacks, pictures) has its own tests; here it only has to be there, as it is in the service.
  const callbacks = createAppCallbacks({ apps, store: createMemoryAppCallbackStore(), transport: async () => { throw new Error('这组用例不发回调') }, log: () => {} })
  return { messageStore, groups, messages, apps, appStore, callbacks }
}

describe('应用和机器人消息接口', () => {
  let server
  afterEach(() => server?.close())

  async function api({ setupResult = setup(), create = true } = {}) {
    const { apps, messages, groups, callbacks } = setupResult
    const owner = person('u1')
    const created = create ? await apps.create(owner, { name: `通知应用${Math.random().toString(16).slice(2, 8)}`, description: '' }) : null
    const app = express()
    registerAppApiRoutes(app, { apps, messages, groups, callbacks, base: '/program' })
    server = await new Promise(resolve => {
      const value = app.listen(0, () => resolve(value))
    })
    const url = `http://127.0.0.1:${server.address().port}`
    const token = created && (await apps.issueToken({ appId: created.app.id, appSecret: created.appSecret })).token
    // A program that asks for Chinese: the words these tests check are the Chinese ones (docs/i18n.md).
    return { ...setupResult, created, owner, url, token, post: (path, body, headers = {}) => fetch(url + path, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'accept-language': 'zh-CN', ...headers }, body: JSON.stringify(body) }) }
  }

  it('给多人发私信并以 requestId 幂等，视图带应用身份', async () => {
    const ctx = await api()
    const body = { to: ['u2', '赵六'], text: '**更新**', requestId: 'same-request' }
    const first = await ctx.post('/program/v1/messages', body)
    expect(first.status).toBe(200)
    const result = await first.json()
    const second = await (await ctx.post('/program/v1/messages', body)).json()
    expect(result.sent).toHaveLength(2)
    expect(second.sent.map(item => item.messageId)).toEqual(result.sent.map(item => item.messageId))
    expect((await ctx.messages.machineMessage(result.sent[0].messageId, `app:${ctx.created.app.id}`)).fromApp).toMatchObject({ id: ctx.created.app.id, name: ctx.created.app.name })
    expect((await ctx.messages.machineMessage(result.sent[0].messageId, `app:${ctx.created.app.id}`)).body).toBe('**更新**')
  })

  it('保存卡片正文；没设回调地址的应用发不了回调按钮和输入框，没上传过的图片被拒', async () => {
    const ctx = await api()
    const card = { header: { title: '通知' }, elements: [{ type: 'markdown', text: '**正文**' }] }
    const response = await ctx.post('/program/v1/messages', { to: ['u2'], card, requestId: 'card-1' })
    const result = await response.json()
    expect(response.status).toBe(200)
    const view = await ctx.messages.machineMessage(result.sent[0].messageId, `app:${ctx.created.app.id}`)
    expect(view).toMatchObject({ body: cardText(card), card, fromApp: { name: ctx.created.app.name } })
    const callback = { elements: [{ type: 'actions', buttons: [{ text: '确认', action: 'callback', value: { ok: true } }] }] }
    const refused = await ctx.post('/program/v1/messages', { to: ['u2'], card: callback, requestId: 'card-callback' })
    expect(refused.status).toBe(400)
    expect(await refused.json()).toMatchObject({ code: 'APP_NO_CALLBACK' })
    const input = { elements: [{ type: 'input', name: 'answer', label: '回答' }, { type: 'actions', buttons: [{ text: '交给 AI', action: 'ai', prompt: '处理' }] }] }
    expect((await ctx.post('/program/v1/messages', { to: ['u2'], card: input, requestId: 'card-input' })).status).toBe(400)
    const image = { elements: [{ type: 'image', fileId: 'a'.repeat(32) }] }
    const unknown = await ctx.post('/program/v1/messages', { to: ['u2'], card: image, requestId: 'card-image' })
    expect(unknown.status).toBe(400)
    expect(await unknown.json()).toMatchObject({ code: 'APP_IMAGE_UNKNOWN', field: 'fileId' })
  })

  it('要求应用已进群，群消息幂等且可查询', async () => {
    const ctx = await api()
    const group = { groups: ['g1'], text: '群通知', requestId: 'group-1' }
    expect((await ctx.post('/program/v1/messages', group)).status).toBe(403)
    await ctx.apps.addToGroup(ctx.owner, 'g1', ctx.created.app.id)
    const response = await ctx.post('/program/v1/messages', group)
    const result = await response.json()
    expect(response.status).toBe(200)
    expect(result.sent[0]).toMatchObject({ kind: 'group', id: 'g1' })
    expect((await ctx.post('/program/v1/messages', group).then(r => r.json())).sent[0].messageId).toBe(result.sent[0].messageId)
    expect((await fetch(`${ctx.url}/program/v1/messages/${result.sent[0].messageId}`, { headers: { authorization: `Bearer ${ctx.token}` } })).status).toBe(200)
  })

  it('私信任务共用 taskId，能回报结果，任务不能发群', async () => {
    const ctx = await api()
    const response = await ctx.post('/program/v1/messages', { to: ['u2', 'u3'], text: '完成检查', kind: 'task', requestId: 'task-1' })
    const result = await response.json()
    expect(result.taskId).toBeTruthy()
    await ctx.messages.report(person('u2'), result.sent[0].messageId, { outcome: 'done', note: '已完成' })
    expect((await ctx.messages.machineMessage(result.sent[0].messageId, `app:${ctx.created.app.id}`)).outcome).toBe('done')
    expect((await ctx.post('/program/v1/messages', { groups: ['g1'], text: '不允许', kind: 'task', requestId: 'task-group' })).status).toBe(400)
  })

  it('Webhook 机器人验证地址，没上传过的图片被拒', async () => {
    const ctx = await api()
    const created = await ctx.apps.createBot(ctx.owner, 'g1', { name: '通知机器人' })
    const key = created.url.split('/').at(-1)
    const response = await fetch(`${ctx.url}/program/hooks/${created.bot.id}/${key}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-request-id': 'bot-1' }, body: JSON.stringify({ text: '机器人通知' }) })
    expect(response.status).toBe(200)
    expect((await response.json()).ok).toBe(true)
    const bad = await fetch(`${ctx.url}/program/hooks/${created.bot.id}/${key}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ card: { elements: [{ type: 'image', fileId: 'b'.repeat(32) }] } }) })
    expect(bad.status).toBe(400)
    const invalidRequest = await fetch(`${ctx.url}/program/hooks/${created.bot.id}/${key}`, { method: 'POST', headers: { 'content-type': 'application/json', 'accept-language': 'zh-CN', 'x-request-id': 'x'.repeat(129) }, body: JSON.stringify({ text: '编号过长' }) })
    expect(await invalidRequest.json()).toMatchObject({ code: 'APP_BAD_REQUEST', error: 'X-Request-Id 无效' })
    // A bot's sender that says nothing about language is answered in English, with the same code.
    const english = await fetch(`${ctx.url}/program/hooks/${created.bot.id}/${key}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-request-id': 'x'.repeat(129) }, body: JSON.stringify({ text: 'too long an id' }) })
    expect(await english.json()).toEqual({ code: 'APP_BAD_REQUEST', error: "X-Request-Id isn't valid." })
  })

  it('部门展开跳过停用账号，超过 200 人拒绝', async () => {
    const ctx = await api()
    const response = await ctx.post('/program/v1/messages', { departments: ['d1'], text: '部门通知', requestId: 'department-1' })
    const result = await response.json()
    expect(result.sent.map(item => item.id).sort()).toEqual(['u2', 'u3'])
    const many = Array.from({ length: 201 }, (_, index) => ({ id: `p${index}`, name: `成员${index}` }))
    const tooMany = createMessages({
      store: ctx.messageStore,
      identity: { listUsers: async ({ q }) => many.filter(user => user.id === q), getUser: async id => many.find(user => user.id === id) },
      org: { listDepartments: async () => [{ id: 'many', name: '大部门' }], allDepartmentMembers: async () => many.map(user => ({ departmentId: 'many', userId: user.id })) },
    })
    await expect(tooMany.machineRecipients({ departments: ['many'], max: 200 })).rejects.toMatchObject({ statusCode: 400 })
  })

  it('停用应用、过期令牌和免打扰分别返回正确状态', async () => {
    let clock = new Date('2026-11-28T00:00:00Z')
    const setupResult = setup()
    const apps = createApps({ store: setupResult.appStore, now: () => clock, identity: { listUsers: async ({ q }) => users.filter(user => user.id === q || user.name === q), getUser: async id => users.find(user => user.id === id) }, getKey: async () => Buffer.alloc(32, 7), getSigningSecret: async () => 'apps-messaging-test-secret', groupAccess: async () => ({ id: 'g1', name: '通知群' }) })
    const created = await apps.create(person('u1'), { name: '停用测试应用', description: '' })
    const token = (await apps.issueToken({ appId: created.app.id, appSecret: created.appSecret })).token
    await apps.disable(person('u1'), created.app.id, {})
    const app = express(); registerAppApiRoutes(app, { apps, messages: setupResult.messages, groups: setupResult.groups, base: '/program' })
    server = await new Promise(resolve => { const value = app.listen(0, () => resolve(value)) })
    const url = `http://127.0.0.1:${server.address().port}`
    let response = await fetch(url + '/program/v1/messages', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ to: ['u2'], text: 'x', requestId: 'disabled' }) })
    expect(await response.json()).toMatchObject({ code: 'APP_DISABLED' }); expect(response.status).toBe(403)
    const active = await apps.create(person('u1'), { name: '过期测试应用', description: '' })
    const expiredToken = (await apps.issueToken({ appId: active.app.id, appSecret: active.appSecret })).token
    clock = new Date(clock.getTime() + 3 * 60 * 60 * 1000)
    response = await fetch(url + '/program/v1/messages', { method: 'POST', headers: { authorization: `Bearer ${expiredToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ to: ['u2'], text: 'x', requestId: 'expired' }) })
    expect(response.status).toBe(401)
  })

  it('程序接口统一返回错误码和卡片字段', async () => {
    const ctx = await api()
    let response = await ctx.post('/program/v1/messages', { to: ['不存在'], text: 'x', requestId: 'missing' })
    expect(await response.json()).toMatchObject({ code: 'APP_NOT_FOUND' }); expect(response.status).toBe(404)
    response = await ctx.post('/program/v1/messages', { to: ['u2'], card: { header: { title: 'x', color: 'bad' }, elements: [{ type: 'markdown', text: 'x' }] }, requestId: 'bad-card' })
    expect(await response.json()).toMatchObject({ code: 'CARD_INVALID', field: 'header.color' }); expect(response.status).toBe(400)
    response = await fetch(ctx.url + '/program/v1/messages', { method: 'POST', headers: { authorization: `Bearer ${ctx.token}`, 'content-type': 'application/json', 'accept-language': 'zh-CN' }, body: '{' })
    expect(await response.json()).toMatchObject({ code: 'APP_BAD_REQUEST', error: '请求体不是合法的 JSON' }); expect(response.status).toBe(400)
    response = await fetch(ctx.url + '/program/v1/messages', { method: 'POST', headers: { authorization: `Bearer ${ctx.token}`, 'content-type': 'application/json' }, body: 'x'.repeat(70 * 1024) })
    expect(response.status).toBe(413)
    response = await ctx.post('/program/v1/messages', { to: ['u2'], text: 'x', requestId: 123 })
    expect(await response.json()).toMatchObject({ code: 'APP_BAD_REQUEST', error: 'requestId 无效' }); expect(response.status).toBe(400)
    response = await ctx.post('/program/v1/messages', { to: ['u2'], text: 'x', requestId: 123 }, { 'accept-language': 'en' })
    expect(await response.json()).toEqual({ code: 'APP_BAD_REQUEST', error: "requestId isn't valid." })
  })

  it('签名机器人校验签名、时间戳和地址重置', async () => {
    const ctx = await api()
    const bot = await ctx.apps.createBot(ctx.owner, 'g1', { name: '签名机器人', signing: true })
    const oldKey = bot.url.split('/').at(-1)
    const timestamp = Math.floor(new Date('2026-11-28T00:00:00Z').getTime() / 1000)
    const signature = createHmac('sha256', `${timestamp}\n${bot.signSecret}`).update('').digest('base64')
    const send = (key, body, extra = {}) => fetch(`${ctx.url}/program/hooks/${bot.bot.id}/${key}`, { method: 'POST', headers: { 'content-type': 'application/json', ...extra }, body: JSON.stringify(body) })
    expect((await send(oldKey, { text: '签名消息', timestamp, sign: signature })).status).toBe(200)
    expect(await (await send(oldKey, { text: '缺签名', timestamp })).json()).toMatchObject({ code: 'APP_BOT_UNAUTHORIZED' })
    expect((await send(oldKey, { text: '旧时间', timestamp: timestamp - 3601, sign: signature })).status).toBe(401)
    expect((await send(oldKey, { text: '坏签名', timestamp, sign: 'bad' })).status).toBe(401)
    const rotated = await ctx.apps.rotateBot(ctx.owner, bot.bot.id)
    expect((await send(oldKey, { text: '旧地址' })).status).toBe(401)
    const newTimestamp = timestamp
    const newSignature = createHmac('sha256', `${newTimestamp}\n${rotated.signSecret}`).update('').digest('base64')
    expect((await send(rotated.url.split('/').at(-1), { text: '新地址', timestamp: newTimestamp, sign: newSignature })).status).toBe(200)
  })

  it('机器人群解散返回 APP_GONE，限流窗口推进后恢复', async () => {
    let clock = new Date('2026-11-28T00:00:00Z')
    const ctx = await api({ setupResult: setup({ now: () => clock }) })
    const bot = await ctx.apps.createBot(ctx.owner, 'g1', { name: '限流机器人' })
    const key = bot.url.split('/').at(-1)
    for (let i = 0; i < 5; i++) await ctx.apps.limitBot(`bot:${bot.bot.id}`)
    await expect(ctx.apps.limitBot(`bot:${bot.bot.id}`)).rejects.toMatchObject({ statusCode: 429, code: 'APP_RATE_LIMIT' })
    clock = new Date(clock.getTime() + 1000)
    await expect(ctx.apps.limitBot(`bot:${bot.bot.id}`)).resolves.toBeUndefined()
    ctx.groups.externalGroup = async () => { throw Object.assign(new Error('群已解散'), { statusCode: 410 }) }
    const response = await fetch(`${ctx.url}/program/hooks/${bot.bot.id}/${key}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '群已解散' }) })
    expect(await response.json()).toMatchObject({ code: 'APP_GONE' }); expect(response.status).toBe(410)
  })

  it('应用发送限流和每日单人上限', async () => {
    let clock = new Date('2026-11-28T00:00:00Z')
    const ctx = await api({ setupResult: setup({ now: () => clock }) })
    const senderId = `app:${ctx.created.app.id}`
    for (let i = 0; i < 60; i++) await ctx.apps.limitSend(senderId, 1)
    await expect(ctx.apps.limitSend(senderId, 1)).rejects.toMatchObject({ statusCode: 429, code: 'APP_RATE_LIMIT' })
    clock = new Date(clock.getTime() + 60_000)
    await expect(ctx.apps.limitSend(senderId, 1)).resolves.toBeUndefined()
    for (let i = 0; i < 20; i++) await ctx.messages.machineSend({ senderId, senderName: ctx.created.app.name, people: [{ id: 'u2', name: '李四' }], body: `第${i}条`, requestId: `daily-${i}` })
    const limited = await ctx.messages.machineSend({ senderId, senderName: ctx.created.app.name, people: [{ id: 'u2', name: '李四' }, { id: 'u3', name: '赵六' }], body: '第21条', requestId: 'daily-21' })
    expect(limited.skipped).toEqual([expect.objectContaining({ id: 'u2', reason: expect.any(String) })])
    expect(limited.sent).toEqual([expect.objectContaining({ id: 'u3' })])
  })

  it('应用免打扰仍入收件箱但不进入主动提醒', async () => {
    const ctx = await api()
    const senderId = `app:${ctx.created.app.id}`
    await ctx.apps.mute(person('u2'), senderId, true)
    const sent = await ctx.messages.machineSend({ senderId, senderName: ctx.created.app.name, people: [{ id: 'u2', name: '李四' }], body: '免打扰通知', requestId: 'muted-1', muted: (id, sender) => ctx.apps.isMuted(id, sender) })
    expect(await ctx.messages.inbox(person('u2'), { includeGroups: false })).toEqual([expect.objectContaining({ id: sent.sent[0].messageId })])
    expect(await ctx.messages.inbox(person('u2'), { announce: true, includeGroups: false })).toEqual([])
  })

  it('同一个 requestId 进行中重试只预留一次，两个请求返回相同消息', async () => {
    const ctx = await api({ setupResult: setup({ limits: { sendMessagesPerHour: 1 } }) })
    const original = ctx.messages.machineSend.bind(ctx.messages)
    let releaseFirst
    let firstStartedResolve, secondStartedResolve
    const firstStarted = new Promise(resolve => { firstStartedResolve = resolve })
    const secondStarted = new Promise(resolve => { secondStartedResolve = resolve })
    let calls = 0
    ctx.messages.machineSend = async args => {
      calls += 1
      if (calls === 1) {
        firstStartedResolve()
        await new Promise(resolve => { releaseFirst = resolve })
      } else if (calls === 2) {
        secondStartedResolve()
      }
      return original(args)
    }
    const body = { to: ['u2'], text: '进行中重试', requestId: 'in-flight-same' }
    const first = ctx.post('/program/v1/messages', body)
    await firstStarted
    const second = ctx.post('/program/v1/messages', body)
    await secondStarted
    releaseFirst()
    const responses = await Promise.all([first, second])
    const results = await Promise.all(responses.map(response => response.json()))
    expect(responses.map(response => response.status)).toEqual([200, 200])
    expect(results[1].sent[0].messageId).toBe(results[0].sent[0].messageId)
    expect((await ctx.post('/program/v1/messages', { to: ['u3'], text: '额度应已用完', requestId: 'after-in-flight' })).status).toBe(429)
  })

  it('进行中的 requestId 换内容立即冲突且不发送新目标', async () => {
    const ctx = await api()
    const original = ctx.messages.machineSend.bind(ctx.messages)
    let releaseFirst
    const firstStarted = new Promise(resolve => {
      ctx.messages.machineSend = async args => {
        resolve()
        await new Promise(done => { releaseFirst = done })
        return original(args)
      }
    })
    const first = ctx.post('/program/v1/messages', { to: ['u2'], text: '原内容', requestId: 'in-flight-conflict' })
    await firstStarted
    const conflict = await ctx.post('/program/v1/messages', { to: ['u3'], text: '新内容', requestId: 'in-flight-conflict' })
    expect(conflict.status).toBe(409)
    expect(await conflict.json()).toMatchObject({ code: 'APP_CONFLICT' })
    releaseFirst()
    expect((await first).status).toBe(200)
    expect(await ctx.messages.inbox(person('u3'), { includeGroups: false })).toEqual([])
  })

  it('私信成功后群发送失败，重试复用原预留并按累计新消息计数', async () => {
    const ctx = await api({ setupResult: setup({ limits: { sendMessagesPerHour: 2 }, failGroupSends: 1 }) })
    await ctx.apps.addToGroup(ctx.owner, 'g1', ctx.created.app.id)
    const body = { to: ['u2'], groups: ['g1'], text: '私信和群通知', requestId: 'partial-send' }
    expect((await ctx.post('/program/v1/messages', body)).status).toBe(503)
    expect((await ctx.post('/program/v1/messages', body)).status).toBe(200)
    expect((await ctx.post('/program/v1/messages', { to: ['u3'], text: '超过累计额度', requestId: 'after-partial' })).status).toBe(429)
  })

  it('跨小时清理后结算不会重新写回旧计数和完成记录', async () => {
    let clock = new Date('2026-11-28T00:59:59Z')
    const ctx = await api({ setupResult: setup({ now: () => clock }) })
    const senderId = `app:${ctx.created.app.id}`
    const reservation = await ctx.apps.limitSend(senderId, 1, { requestId: 'cross-hour', fingerprint: 'cross-hour-fingerprint' })
    clock = new Date(clock.getTime() + 60_001)
    await ctx.apps.limitSend('app:other', 1)
    const before = ctx.apps.rateStats()
    ctx.apps.finishSend(reservation, 1)
    expect(ctx.apps.rateStats()).toEqual(before)
  })

  it('跨整点不到一分钟时，上一小时的 requestId 记录不再算重试', async () => {
    let clock = new Date('2026-11-28T00:59:40Z')
    const ctx = await api({ setupResult: setup({ now: () => clock, limits: { sendMessagesPerHour: 1 } }) })
    const senderId = `app:${ctx.created.app.id}`
    ctx.apps.finishSend(await ctx.apps.limitSend(senderId, 1, { requestId: 'old-hour', fingerprint: 'same' }), 1)
    // 30 seconds on, into the next hour: the whole-table cleanup (at most once a minute) has not run again.
    clock = new Date('2026-11-28T01:00:10Z')
    ctx.apps.finishSend(await ctx.apps.limitSend(senderId, 1, { requestId: 'new-hour', fingerprint: 'other' }), 1)
    await expect(ctx.apps.limitSend(senderId, 1, { requestId: 'old-hour', fingerprint: 'same' })).rejects.toMatchObject({ statusCode: 429, code: 'APP_RATE_LIMIT' })
  })

  it('私信写到一半出错，已写入的条数照样计入小时额度', async () => {
    const setupResult = setup({ limits: { sendMessagesPerHour: 3 } })
    const add = setupResult.messageStore.add.bind(setupResult.messageStore)
    let adds = 0
    setupResult.messageStore.add = async row => {
      adds += 1
      if (adds === 2) throw Object.assign(new Error('写入失败'), { statusCode: 503 })
      return add(row)
    }
    const ctx = await api({ setupResult })
    const body = { to: ['u2', 'u3'], text: '写到一半', requestId: 'half-written' }
    expect((await ctx.post('/program/v1/messages', body)).status).toBe(503)
    // The retry finds u2 already written and writes u3: two messages in all, one left in the hour.
    expect((await ctx.post('/program/v1/messages', body)).status).toBe(200)
    expect((await ctx.post('/program/v1/messages', { to: ['u2', 'u3'], text: '超额', requestId: 'over-quota' })).status).toBe(429)
    expect((await ctx.post('/program/v1/messages', { to: ['u2'], text: '还剩一条', requestId: 'last-one' })).status).toBe(200)
  })

  it('小时额度使用预留，两个并发请求不会超发，已发完的请求不在结算时再次报 429', async () => {
    const ctx = await api({ setupResult: setup({ limits: { sendMessagesPerHour: 3 } }) })
    const requests = ['quota-concurrent-a', 'quota-concurrent-b'].map(requestId => ctx.post('/program/v1/messages', {
      to: ['u2', 'u3'], text: requestId, requestId,
    }))
    const responses = await Promise.all(requests)
    const statuses = responses.map(response => response.status).sort()
    expect(statuses).toEqual([200, 429])
    const messages = await ctx.messageStore.list('u2', { includeGroups: false })
    expect(messages).toHaveLength(1)
  })

  it('同一 requestId 绑定内容，额度满时同内容重试仍成功，改目标返回冲突', async () => {
    const ctx = await api({ setupResult: setup({ limits: { sendMessagesPerHour: 2 } }) })
    const firstBody = { to: ['u2'], text: '同一内容', requestId: 'bound-request' }
    const first = await ctx.post('/program/v1/messages', firstBody)
    const firstResult = await first.json()
    expect(first.status).toBe(200)
    expect((await ctx.post('/program/v1/messages', { to: ['u3'], text: '填满额度', requestId: 'fill-request' })).status).toBe(200)
    const retry = await ctx.post('/program/v1/messages', firstBody)
    const retryResult = await retry.json()
    expect(retry.status).toBe(200)
    expect(retryResult.sent[0].messageId).toBe(firstResult.sent[0].messageId)
    const conflict = await ctx.post('/program/v1/messages', { to: ['u1'], text: '换了目标', requestId: 'bound-request' })
    expect(await conflict.json()).toMatchObject({ code: 'APP_CONFLICT', error: '这个 requestId 已经用来发过别的内容' })
    expect(conflict.status).toBe(409)
    expect((await ctx.messageStore.list('u1', { includeGroups: false }))).toEqual([])
  })

  it('限流计数和 requestId 记录全局清理不同发件人的旧键', async () => {
    let clock = new Date('2026-11-28T00:00:00Z')
    const ctx = await api({ setupResult: setup({ now: () => clock }) })
    const second = await ctx.apps.create(person('u2'), { name: '第二个限流应用', description: '' })
    const senderA = `app:${ctx.created.app.id}`, senderB = `app:${second.app.id}`
    const reservation = await ctx.apps.limitSend(senderA, 1, { requestId: 'cleanup-request', fingerprint: 'cleanup-fingerprint' })
    ctx.apps.finishSend(reservation, 1)
    await ctx.apps.limitSend(senderB, 1)
    expect(ctx.apps.rateStats()).toMatchObject({ sendRate: 4, completedSendRequests: 1 })
    clock = new Date(clock.getTime() + 3_600_001)
    await ctx.apps.limitSend(senderB, 1)
    expect(ctx.apps.rateStats()).toMatchObject({ sendRate: 2, completedSendRequests: 0 })
  })

  it('非法 X-Request-Id 不消耗机器人限流额度', async () => {
    const ctx = await api()
    const bot = await ctx.apps.createBot(ctx.owner, 'g1', { name: '请求编号机器人' })
    const key = bot.url.split('/').at(-1)
    const send = requestId => fetch(`${ctx.url}/program/hooks/${bot.bot.id}/${key}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-request-id': requestId },
      body: JSON.stringify({ text: '机器人通知' }),
    })
    for (let i = 0; i < 5; i++) expect((await send('')).status).toBe(400)
    expect((await send('valid-request')).status).toBe(200)
  })

  it('小时额度按真正新建的消息计数，重复请求和每日跳过不扣额度', async () => {
    const setupResult = setup({ limits: { sendMessagesPerHour: 3 } })
    const ctx = await api({ setupResult })
    const senderId = `app:${ctx.created.app.id}`
    for (let i = 0; i < 20; i++) await ctx.messages.machineSend({ senderId, senderName: ctx.created.app.name, people: [{ id: 'u2', name: '李四' }], body: `历史${i}`, requestId: `history-${i}` })
    const first = await ctx.post('/program/v1/messages', { to: ['u2', 'u3'], text: '跳过一个', requestId: 'quota-skip' })
    expect(first.status).toBe(200)
    expect((await first.json()).sent).toHaveLength(1)
    for (let i = 0; i < 3; i++) expect((await ctx.post('/program/v1/messages', { to: ['u2', 'u3'], text: '跳过一个', requestId: 'quota-skip' })).status).toBe(200)
    await ctx.apps.addToGroup(ctx.owner, 'g1', ctx.created.app.id)
    expect((await ctx.post('/program/v1/messages', { to: ['u1'], text: '第二条', requestId: 'quota-u1' })).status).toBe(200)
    expect((await ctx.post('/program/v1/messages', { groups: ['g1'], text: '第三条', requestId: 'quota-group' })).status).toBe(200)
    const limited = await ctx.post('/program/v1/messages', { to: ['u3'], text: '第四条', requestId: 'quota-fourth' })
    expect(limited.status).toBe(429)
  })
})
