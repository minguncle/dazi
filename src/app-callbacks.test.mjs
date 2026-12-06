// @vitest-environment node
// 应用第二批：回调按钮和输入框、回复转给应用、应用和机器人发图片、应用换卡片。
// 应用那头是本机起的一个小服务，记下收到的请求、按用例回话；搭子这头是内存存储的整套服务。不连任何真地址。
import express from 'express'
import { createHmac } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { afterEach, describe, expect, it } from 'vitest'
import { createApps, createMemoryAppStore, registerAppApiRoutes, registerAppPanelRoutes } from '../server/apps.mjs'
import { createAppCallbacks, createCallbackTransport, createMemoryAppCallbackStore, insideAddress, sniffImage } from '../server/app-callbacks.mjs'
import { createGroups, createMemoryGroupStore } from '../server/groups.mjs'
import { createMemoryMessageStore, createMessages } from '../server/messages.mjs'
import { resolveCardAction } from '../server/rich-message.mjs'
import { errorMessage } from '../server/i18n/index.mjs'

const users = [{ id: 'u1', name: '王小明' }, { id: 'u2', name: '李四' }, { id: 'u3', name: '赵六' }]
// People who read Chinese: what the server tells them itself is in Chinese (docs/i18n.md); `locale` picks another.
const person = (id, locale = 'zh-CN') => ({ kind: 'user', ...users.find(user => user.id === id), role: 'member', locale })
const refusal = promise => promise.then(() => { throw new Error('not refused') }, error => error)
const zh = { locale: 'zh-CN' }
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)])
const FORM_CARD = { header: { title: '请假审批' }, elements: [
  { type: 'markdown', text: '李四 请假 2 天' },
  { type: 'input', name: 'reason', label: '意见', required: true, maxLength: 20 },
  { type: 'select', name: 'level', label: '等级', options: [{ label: '普通', value: 'normal' }, { label: '加急', value: 'urgent' }] },
  { type: 'actions', buttons: [{ text: '同意', action: 'callback', style: 'primary', value: { decision: 'approve' } }, { text: '看详情', action: 'link', url: 'https://oa.example/leave/1' }] },
] }
const closers = []
afterEach(async () => { for (const close of closers.splice(0)) await close() })

/** The app's own server: remembers what it was sent, answers as the test says. */
async function appServer(answer = () => ({ status: 200, body: {} })) {
  const seen = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const call = { headers: req.headers, raw, body: JSON.parse(raw) }
    seen.push(call)
    const out = await answer(call)
    if (out.hang) return
    res.writeHead(out.status ?? 200, { 'Content-Type': 'application/json', ...(out.headers ?? {}) })
    res.end(typeof out.body === 'string' ? out.body : JSON.stringify(out.body ?? {}))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  closers.push(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve) }))
  return { seen, url: `http://127.0.0.1:${server.address().port}/dazi/callback` }
}

async function setup({ answer, transport = createCallbackTransport({ allowInside: true }), callbackUrl = true, now } = {}) {
  const identity = { listUsers: async ({ q }) => users.filter(user => user.id === q || user.name === q), getUser: async id => users.find(user => user.id === id) }
  const groups = createGroups({ store: createMemoryGroupStore(), identity, cards: async () => new Map(), fileMeta: async fileId => ({ fileId, fileName: '文件' }), openFile: async () => ({ name: '文件' }), readEntry: async () => ({ content: '' }), share: async () => ({ title: '条目' }) })
  const apps = createApps({ store: createMemoryAppStore(), identity, getKey: async () => Buffer.alloc(32, 7), getSigningSecret: async () => 'callbacks-test-secret', publicBase: () => 'https://example.test', log: () => {}, allowLocalCallback: true,
    groupAccess: (user, gid) => groups.membership({ kind: 'user', id: user.id, name: user.name, role: 'member' }, gid) })
  const callbackStore = createMemoryAppCallbackStore()
  const callbacks = createAppCallbacks({ apps, store: callbackStore, transport, log: () => {}, ...(now ? { now } : {}) })
  const messages = createMessages({ store: createMemoryMessageStore(), identity, groups, appEvents: callbacks, share: async () => ({}), org: { listDepartments: async () => [], allDepartmentMembers: async () => [] } })
  const remote = await appServer(answer)
  const owner = person('u1')
  const created = await apps.create(owner, { name: '审批助手', description: '' })
  if (callbackUrl) await apps.update(owner, created.app.id, { callbackUrl: remote.url })
  const app = express()
  registerAppApiRoutes(app, { apps, messages, groups, callbacks, base: '/program' })
  app.use('/panel', express.json())
  registerAppPanelRoutes(app, '/panel', apps, async req => person(req.get('x-user') || 'u1'), callbacks)
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  closers.push(() => new Promise(resolve => server.close(resolve)))
  const url = `http://127.0.0.1:${server.address().port}`
  const token = (await apps.issueToken({ appId: created.app.id, appSecret: created.appSecret })).token
  // A program that asks for Chinese: the words these tests check are the Chinese ones (docs/i18n.md).
  const call = (method, path, body, headers = {}) => fetch(url + path, { method, headers: { authorization: `Bearer ${token}`, 'accept-language': 'zh-CN', ...(body instanceof Buffer ? {} : { 'content-type': 'application/json' }), ...headers }, body: body === undefined ? undefined : body instanceof Buffer ? body : JSON.stringify(body) })
  const send = async (payload, requestId = `r-${Math.random()}`) => { const response = await call('POST', '/program/v1/messages', { ...payload, requestId }); const data = await response.json(); return { status: response.status, data } }
  return { identity, groups, apps, callbacks, callbackStore, messages, remote, owner, created, url, call, send, transport, senderId: `app:${created.app.id}` }
}

describe('回调按钮和输入框', () => {
  it('没设回调地址的应用发不了回调按钮和输入框；设了以后能发', async () => {
    const bare = await setup({ callbackUrl: false })
    expect((await bare.send({ to: ['u2'], card: FORM_CARD })).data).toMatchObject({ code: 'APP_NO_CALLBACK' })
    const ctx = await setup()
    const sent = await ctx.send({ to: ['u2'], card: FORM_CARD })
    expect(sent.status).toBe(200)
    expect((await ctx.messages.inbox(person('u2'), { includeGroups: false }))[0].card.elements[1]).toMatchObject({ type: 'input', name: 'reason', required: true })
  })

  it('点按钮：卡片在人眼前被换过，或者应用中途自己换了卡片，都不照旧卡片办', async () => {
    let ctx
    const mine = { header: { title: '流程已结束' }, elements: [{ type: 'markdown', text: '应用自己换的' }] }
    ctx = await setup({ answer: async () => {
      await ctx.messages.machineCard(ctx.pressed, ctx.senderId, mine)
      return { body: { toast: { text: '收到' }, card: { elements: [{ type: 'markdown', text: '按钮回的' }] } } }
    } })
    const id = ctx.pressed = (await ctx.send({ to: ['u2'], card: FORM_CARD })).data.sent[0].messageId
    // the page names the button it showed; another text there means the person saw an older card
    await expect(ctx.messages.cardAction(person('u2'), id, { element: 3, button: 0, text: '查看', form: { reason: '好' } }, 'human')).rejects.toMatchObject({ statusCode: 409, code: 'CARD_ACTION_STALE' })
    expect(ctx.remote.seen.length).toBe(0)
    // a name every object has is still just an input that was left empty
    expect(resolveCardAction({ elements: [{ type: 'input', name: 'constructor', label: '备注', maxLength: 500 }, { type: 'actions', buttons: [{ text: '好', action: 'callback' }] }] }, { element: 1, button: 0, text: '好' }).form).toEqual({ constructor: '' })
    const result = await ctx.messages.cardAction(person('u2'), id, { element: 3, button: 0, text: '同意', form: { reason: '好' } }, 'human')
    expect(result.toast).toMatchObject({ text: '收到' })
    expect(result.message.card.header).toMatchObject({ title: '流程已结束' })
  })

  it('点按钮：应用收到带签名的事件，回的提示和新卡片生效', async () => {
    const ctx = await setup({ answer: () => ({ body: { toast: { type: 'success', text: '已同意' }, card: { header: { title: '已同意', color: 'green' }, elements: [{ type: 'markdown', text: '王小明 已同意' }] }, extra: '不认的字段' } }) })
    const sent = await ctx.send({ to: ['u2'], card: FORM_CARD })
    const id = sent.data.sent[0].messageId
    const result = await ctx.messages.cardAction(person('u2'), id, { element: 3, button: 0, form: { reason: '同意，注意交接', level: 'urgent' } }, 'human')
    expect(result.toast).toEqual({ type: 'success', text: '已同意' })
    expect(result.message).toMatchObject({ read: true, card: { header: { title: '已同意', color: 'green' } }, body: '已同意\n王小明 已同意' })
    const [call] = ctx.remote.seen
    expect(call.body).toMatchObject({ type: 'card.action', appId: ctx.created.app.id, messageId: id, user: { id: 'u2', name: '李四' }, action: { text: '同意', value: { decision: 'approve' } }, form: { reason: '同意，注意交接', level: 'urgent' } })
    expect(call.body.eventId).toMatch(/^[0-9a-f-]{36}$/)
    // the signature is over the timestamp and the body exactly as sent, with the app's secret
    const expected = createHmac('sha256', ctx.created.appSecret).update(`${call.headers['x-dazi-timestamp']}.${call.raw}`).digest('hex')
    expect(call.headers['x-dazi-signature']).toBe(`sha256=${expected}`)
    expect(call.headers['x-dazi-event']).toBe('card.action')
    expect(call.raw).not.toContain(ctx.created.appSecret)
    // the owner sees how it went; someone else may not
    expect((await ctx.callbacks.list(ctx.created.app.id))[0]).toMatchObject({ type: 'card.action', status: 'ok', httpStatus: 200, user: { name: '李四' }, messageId: id })
    expect((await fetch(`${ctx.url}/panel/apps/${ctx.created.app.id}/callbacks`, { headers: { 'x-user': 'u1' } })).status).toBe(200)
    expect((await fetch(`${ctx.url}/panel/apps/${ctx.created.app.id}/callbacks`, { headers: { 'x-user': 'u2' } })).status).toBe(403)
  })

  it('填写的内容按卡片校验，不合格不打扰应用；只有收件人本人在面板里能点', async () => {
    const ctx = await setup()
    const id = (await ctx.send({ to: ['u2'], card: FORM_CARD })).data.sent[0].messageId
    const press = (who, input, via = 'human') => ctx.messages.cardAction(person(who), id, input, via)
    await expect(press('u2', { element: 3, button: 0, form: {} })).rejects.toMatchObject({ code: 'CARD_ACTION_INVALID', field: 'reason' })
    await expect(press('u2', { element: 3, button: 0, form: { reason: '字'.repeat(21) } })).rejects.toMatchObject({ field: 'reason' })
    await expect(press('u2', { element: 3, button: 0, form: { reason: '好', level: 'other' } })).rejects.toMatchObject({ field: 'level' })
    await expect(press('u2', { element: 3, button: 0, form: { reason: '好', more: 'x' } })).rejects.toMatchObject({ field: 'more' })
    await expect(press('u2', { element: 3, button: 1, form: { reason: '好' } })).rejects.toMatchObject({ code: 'CARD_ACTION_INVALID' })
    await expect(press('u2', { element: 9, button: 0 })).rejects.toMatchObject({ code: 'CARD_ACTION_INVALID' })
    await expect(press('u3', { element: 3, button: 0, form: { reason: '好' } })).rejects.toMatchObject({ statusCode: 404 })
    await expect(press('u2', { element: 3, button: 0, form: { reason: '好' } }, 'agent')).rejects.toMatchObject({ statusCode: 403 })
    expect(ctx.remote.seen).toEqual([])
    // optional inputs left empty reach the app as ''
    await press('u2', { element: 3, button: 0, form: { reason: ' 好 ' } })
    expect(ctx.remote.seen[0].body.form).toEqual({ reason: '好', level: '' })
    expect(resolveCardAction(FORM_CARD, { element: 3, button: 0, form: { reason: '好' } }).button).toEqual({ text: '同意', value: { decision: 'approve' } })
  })

  it('应用回错、超时、回坏卡片：人看到一句话，卡片不变，负责人看得到原因', async () => {
    const failing = await setup({ answer: () => ({ status: 500, body: { error: 'boom' } }) })
    const id = (await failing.send({ to: ['u2'], card: FORM_CARD })).data.sent[0].messageId
    const noAnswer = await refusal(failing.messages.cardAction(person('u2'), id, { element: 3, button: 0, form: { reason: '好' } }, 'human'))
    expect(noAnswer).toMatchObject({ statusCode: 502, code: 'APP_CALLBACK_FAILED' })
    expect(errorMessage(noAnswer, 'zh-CN')).toBe('应用没有回应，请稍后再试')
    expect((await failing.callbacks.list(failing.created.app.id, undefined, zh))[0]).toMatchObject({ status: 'failed', httpStatus: 500, error: '应用回了 HTTP 500' })
    expect((await failing.messages.inbox(person('u2'), { includeGroups: false }))[0].card).toEqual(expect.objectContaining({ header: expect.objectContaining({ title: '请假审批' }) }))

    const slow = await setup({ answer: () => ({ hang: true }) })
    await slow.apps.update(slow.owner, slow.created.app.id, {})
    await expect(slow.callbacks.deliver(slow.created.app.id, 'card.action', {}, { timeoutMs: 150 })).rejects.toMatchObject({ code: 'APP_CALLBACK_FAILED' })
    expect((await slow.callbacks.list(slow.created.app.id, undefined, zh))[0]).toMatchObject({ status: 'failed', httpStatus: null, error: '应用没有在限定时间内回答' })

    const badCard = await setup({ answer: () => ({ body: { card: { elements: [{ type: 'markdown' }] } } }) })
    const bid = (await badCard.send({ to: ['u2'], card: FORM_CARD })).data.sent[0].messageId
    const result = await badCard.messages.cardAction(person('u2'), bid, { element: 3, button: 0, form: { reason: '好' } }, 'human')
    expect(result.toast).toEqual({ type: 'error', text: '应用回的卡片格式不对，卡片没有更新' })
    expect(result.message.card.header.title).toBe('请假审批')
    // it did arrive, and the owner reads what was wrong with the card it answered
    const [noted] = await badCard.callbacks.list(badCard.created.app.id, undefined, zh)
    expect(noted).toMatchObject({ status: 'ok', httpStatus: 200 })
    expect(noted.error).toMatch(/^应用回的卡片没用上：/)
    // an answer that is no JSON at all: delivered, taken as no answer, and said so in the log
    const noJson = await setup({ answer: () => ({ body: '<html>ok</html>' }) })
    const jid = (await noJson.send({ to: ['u2'], card: FORM_CARD })).data.sent[0].messageId
    expect((await noJson.messages.cardAction(person('u2'), jid, { element: 3, button: 0, form: { reason: '好' } }, 'human')).toast).toBeUndefined()
    expect((await noJson.callbacks.list(noJson.created.app.id, undefined, zh))[0]).toMatchObject({ status: 'ok', httpStatus: 200, error: '应用回的不是 JSON，当成没有回答' })

    const notJson = await setup({ answer: () => ({ body: 'ok' }) })
    const nid = (await notJson.send({ to: ['u2'], card: FORM_CARD })).data.sent[0].messageId
    expect(await notJson.messages.cardAction(person('u2'), nid, { element: 3, button: 0, form: { reason: '好' } }, 'human')).toMatchObject({ message: { id: nid } })
  })

  it('应用停用或去掉回调地址后，旧卡片上的按钮点了告诉人原因', async () => {
    const ctx = await setup()
    const id = (await ctx.send({ to: ['u2'], card: FORM_CARD })).data.sent[0].messageId
    await ctx.apps.update(ctx.owner, ctx.created.app.id, { callbackUrl: null })
    await expect(ctx.messages.cardAction(person('u2'), id, { element: 3, button: 0, form: { reason: '好' } }, 'human')).rejects.toMatchObject({ code: 'APP_NO_CALLBACK' })
    await ctx.apps.disable(ctx.owner, ctx.created.app.id, {})
    await expect(ctx.messages.cardAction(person('u2'), id, { element: 3, button: 0, form: { reason: '好' } }, 'human')).rejects.toMatchObject({ code: 'APP_DISABLED' })
  })

  it('群里的卡片：群成员能点，新卡片对全群生效；不在群里的人点不了', async () => {
    const ctx = await setup({ answer: call => ({ body: { card: { elements: [{ type: 'markdown', text: `${call.body.user.name} 已处理` }] } } }) })
    const made = await ctx.groups.create(person('u1'), { name: '审批群', purpose: '', memberIds: ['u2'] })
    const gid = made.group?.id ?? made.id
    await ctx.apps.addToGroup(ctx.owner, gid, ctx.created.app.id)
    const sent = await ctx.send({ groups: [gid], card: FORM_CARD })
    const mid = sent.data.sent[0].messageId
    await expect(ctx.messages.cardAction(person('u3'), mid, { element: 3, button: 0, form: { reason: '好' } }, 'human')).rejects.toMatchObject({ statusCode: 404 })
    const result = await ctx.messages.cardAction(person('u2'), mid, { element: 3, button: 0, form: { reason: '好' } }, 'human')
    expect(result.message).toMatchObject({ id: mid, body: '李四 已处理', card: { elements: [{ type: 'markdown', text: '李四 已处理' }] } })
    expect(ctx.remote.seen[0].body).toMatchObject({ groupId: gid, messageId: mid })
    // the owner of the group sees the new card too
    const detail = await ctx.groups.detail(person('u1'), gid, {}, 'human')
    expect(detail.messages.find(m => m.id === mid).card.elements[0].text).toBe('李四 已处理')
  })
})

describe('应用主动换卡片', () => {
  it('换自己发的卡片；不是卡片的、别人发的换不了', async () => {
    const ctx = await setup()
    const id = (await ctx.send({ to: ['u2'], card: FORM_CARD })).data.sent[0].messageId
    const next = { elements: [{ type: 'markdown', text: '流程已结束' }] }
    const response = await ctx.call('PUT', `/program/v1/messages/${id}/card`, { card: next })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ id, body: '流程已结束', card: next })
    const plain = (await ctx.send({ to: ['u2'], text: '普通通知' })).data.sent[0].messageId
    expect((await ctx.call('PUT', `/program/v1/messages/${plain}/card`, { card: next })).status).toBe(400)
    expect((await ctx.call('PUT', `/program/v1/messages/00000000-0000-4000-8000-000000000000/card`, { card: next })).status).toBe(404)
    const other = await ctx.apps.create(person('u2'), { name: '另一个应用', description: '' })
    const otherToken = (await ctx.apps.issueToken({ appId: other.app.id, appSecret: other.appSecret })).token
    expect((await ctx.call('PUT', `/program/v1/messages/${id}/card`, { card: next }, { authorization: `Bearer ${otherToken}` })).status).toBe(404)
  })
})

/** A clock a test moves by hand: what is due in the queue is decided by it. */
const clockAt = start => { const clock = { at: new Date(start).getTime(), now: () => new Date(clock.at), pass: ms => { clock.at += ms } }; return clock }
const MIN = 60_000, HOUR = 60 * MIN

describe('回复应用', () => {
  it('应用设了回调地址才收回复；回复存成本人发的消息并转给应用；没送到的进队列，到点再送，事件编号不变', async () => {
    const bare = await setup({ callbackUrl: false })
    const scope = who => ({ principal: person(who) })
    // What the person is told, in Chinese, with its code (an error's own message is English, for logs).
    const { errorMessage } = await import('../server/i18n/index.mjs')
    const told = promise => promise.then(() => null, error => ({ code: error.code, message: errorMessage(error, 'zh-CN') }))
    expect(await told(bare.messages.send(scope('u2'), { to: bare.senderId, body: '在吗' }))).toEqual({ code: 'MESSAGE_APP_NO_REPLIES', message: '这个应用不收回复' })
    expect((await (await fetch(`${bare.url}/panel/app-senders/${bare.created.app.id}`, { headers: { 'x-user': 'u2' } })).json()).app).toMatchObject({ name: '审批助手', replies: false })

    let fail = 2
    const clock = clockAt('2026-12-01T01:00:00.000Z')
    const ctx = await setup({ answer: () => fail-- > 0 ? { status: 503 } : { body: {} }, now: clock.now })
    expect((await (await fetch(`${ctx.url}/panel/app-senders/${ctx.created.app.id}`, { headers: { 'x-user': 'u2' } })).json()).app).toMatchObject({ replies: true })
    const sent = await ctx.messages.send(scope('u2'), { to: ctx.senderId, body: '  帮我查一下进度  ' })
    expect(sent).toMatchObject({ mine: true, toId: ctx.senderId, to: '审批助手', body: '帮我查一下进度', read: true, toApp: { id: ctx.created.app.id, name: '审批助手' } })
    await expect.poll(() => ctx.remote.seen.length).toBe(1)
    expect(ctx.remote.seen[0].body).toMatchObject({ type: 'message.reply', messageId: sent.id, user: { id: 'u2', name: '李四' }, text: '帮我查一下进度', attempt: 1 })
    // it did not get there: it waits in the queue, due a minute later, and nothing is sent before then
    await expect.poll(async () => (await ctx.callbackStore.queuedEvents())[0]?.attempts).toBe(1)
    expect((await ctx.callbackStore.queuedEvents())[0].nextAt).toEqual(new Date(clock.at + MIN))
    expect(await ctx.callbacks.retryTick()).toMatchObject({ claimed: 0 })
    clock.pass(MIN)
    expect(await ctx.callbacks.retryTick()).toMatchObject({ claimed: 1, failed: 1 })
    // the second try failed too: the next is five minutes after it
    expect((await ctx.callbackStore.queuedEvents())[0]).toMatchObject({ attempts: 2, nextAt: new Date(clock.at + 5 * MIN) })
    clock.pass(5 * MIN)
    expect(await ctx.callbacks.retryTick()).toMatchObject({ claimed: 1, sent: 1 })
    expect(ctx.remote.seen).toHaveLength(3)
    expect(await ctx.callbackStore.queuedEvents()).toEqual([])
    // every try is the same event to the app, so it can drop the ones it has seen; which try it is goes along
    expect(new Set(ctx.remote.seen.map(call => call.body.eventId)).size).toBe(1)
    expect(new Set(ctx.remote.seen.map(call => call.headers['x-dazi-event-id'])).size).toBe(1)
    expect(ctx.remote.seen.map(call => [call.body.attempt, call.headers['x-dazi-attempt']])).toEqual([[1, '1'], [2, '2'], [3, '3']])
    // the event's time stays when it happened; the signature is made fresh for each try
    expect(new Set(ctx.remote.seen.map(call => call.body.at)).size).toBe(1)
    expect(new Set(ctx.remote.seen.map(call => call.headers['x-dazi-timestamp'])).size).toBe(3)
    // the owner reads, for each try, which one it was and when the next is due
    const log = await ctx.callbacks.list(ctx.created.app.id)
    expect(log.map(row => [row.status, row.attempt, row.final])).toEqual([['ok', 3, false], ['failed', 2, false], ['failed', 1, false]])
    expect(log[1].nextAt).toEqual(new Date(clock.at))
    expect(new Set(log.map(row => row.eventId)).size).toBe(1)
    // it shows among what the person sent, and is nobody's unread
    expect((await ctx.messages.search(person('u2'), { peer: ctx.senderId }))[0]).toMatchObject({ id: sent.id })
    // words only
    expect(await told(ctx.messages.send(scope('u2'), { to: ctx.senderId, body: '派活', kind: 'task' }))).toEqual({ code: 'MESSAGE_APP_TEXT_ONLY', message: '回复应用只能发文字和文件' })
    expect(await told(ctx.messages.send(scope('u2'), { to: ctx.senderId, card: { elements: [{ type: 'markdown', text: 'x' }] } }))).toEqual({ code: 'MESSAGE_APP_TEXT_ONLY', message: '回复应用只能发文字和文件' })
    expect(await told(ctx.messages.send(scope('u2'), { to: ctx.senderId, body: '' }))).toEqual({ code: 'MESSAGE_EMPTY', message: '消息内容和附件至少要有一个' })
  })
})

describe('回调持久重试', () => {
  const scope = who => ({ principal: person(who) })

  it('一直 5xx：照 1 分钟、5 分钟、30 分钟、2 小时、6 小时再送五次，之后记「最终失败」，不再送', async () => {
    const clock = clockAt('2026-12-01T01:00:00.000Z')
    const ctx = await setup({ answer: () => ({ status: 500 }), now: clock.now })
    await ctx.messages.send(scope('u2'), { to: ctx.senderId, body: '在吗' })
    await expect.poll(async () => (await ctx.callbackStore.queuedEvents())[0]?.attempts).toBe(1)
    const gaps = []
    for (const wait of [MIN, 5 * MIN, 30 * MIN, 2 * HOUR, 6 * HOUR]) {
      const before = (await ctx.callbackStore.queuedEvents())[0]
      gaps.push(before.nextAt - clock.at)
      // a moment early is not yet due
      clock.pass(wait - 1)
      expect((await ctx.callbacks.retryTick()).claimed).toBe(0)
      clock.pass(1)
      expect(await ctx.callbacks.retryTick()).toMatchObject({ claimed: 1, failed: 1 })
    }
    expect(gaps).toEqual([MIN, 5 * MIN, 30 * MIN, 2 * HOUR, 6 * HOUR])
    expect(ctx.remote.seen).toHaveLength(6)
    expect(await ctx.callbackStore.queuedEvents()).toEqual([])
    const [last, before] = await ctx.callbacks.list(ctx.created.app.id)
    expect(last).toMatchObject({ status: 'failed', httpStatus: 500, attempt: 6, nextAt: null, final: true })
    expect(before).toMatchObject({ attempt: 5, final: false, nextAt: new Date(clock.at) })
    clock.pass(24 * HOUR)
    expect((await ctx.callbacks.retryTick()).claimed).toBe(0)
  })

  it('4xx、跳转、回调地址指向内部网络不再送；超时和连不上照样再送', async () => {
    const clock = clockAt('2026-12-01T01:00:00.000Z')
    const refused = await setup({ answer: () => ({ status: 403 }), now: clock.now })
    await refused.messages.send(scope('u2'), { to: refused.senderId, body: '在吗' })
    await expect.poll(async () => (await refused.callbacks.list(refused.created.app.id)).length).toBe(1)
    expect((await refused.callbacks.list(refused.created.app.id))[0]).toMatchObject({ status: 'failed', httpStatus: 403, attempt: 1, nextAt: null, final: true })
    expect(await refused.callbackStore.queuedEvents()).toEqual([])
    const moved = await setup({ answer: () => ({ status: 302, headers: { Location: 'https://example.test/' } }), now: clock.now })
    await moved.messages.send(scope('u2'), { to: moved.senderId, body: '在吗' })
    await expect.poll(async () => (await moved.callbacks.list(moved.created.app.id))[0]?.final).toBe(true)
    // the real transport refuses an address inside the network: the same would happen every time
    const inside = await setup({ transport: createCallbackTransport(), now: clock.now })
    await inside.messages.send(scope('u2'), { to: inside.senderId, body: '在吗' })
    await expect.poll(async () => (await inside.callbacks.list(inside.created.app.id))[0]?.final).toBe(true)
    expect(inside.remote.seen).toEqual([])

    // no answer in time: tried again
    const slow = await setup({ answer: () => ({ hang: true }), now: clock.now })
    const timedOut = await slow.callbacks.deliver(slow.created.app.id, 'card.action', {}, { timeoutMs: 100 }).catch(error => error)
    expect(timedOut).toMatchObject({ code: 'APP_CALLBACK_FAILED' })
    // nothing listening: tried again
    const closed = await setup({ now: clock.now })
    const gone = createServer(); gone.listen(0, '127.0.0.1'); await once(gone, 'listening')
    const port = gone.address().port
    await new Promise(resolve => gone.close(resolve))
    await closed.apps.update(closed.owner, closed.created.app.id, { callbackUrl: `http://127.0.0.1:${port}/cb` })
    await closed.messages.send(scope('u2'), { to: closed.senderId, body: '在吗' })
    await expect.poll(async () => (await closed.callbackStore.queuedEvents())[0]?.attempts).toBe(1)
    expect((await closed.callbacks.list(closed.created.app.id))[0]).toMatchObject({ status: 'failed', httpStatus: null, attempt: 1, final: false })
  })

  it('点按钮只送一次：没送到人当场看到「应用没有回应」，不进队列、不补送；投递记录那行不写下次再送', async () => {
    const clock = clockAt('2026-12-01T01:00:00.000Z')
    let up = false
    const ctx = await setup({ now: clock.now, answer: () => up ? { body: { toast: { text: '收到' } } } : { status: 502 } })
    const id = (await ctx.send({ to: ['u2'], card: FORM_CARD })).data.sent[0].messageId
    const started = Date.now()
    await expect(ctx.messages.cardAction(person('u2'), id, { element: 3, button: 0, form: { reason: '同意' } }, 'human')).rejects.toMatchObject({ statusCode: 502, code: 'APP_CALLBACK_FAILED', i18nKey: 'apps.error.APP_CALLBACK_FAILED' })
    expect(Date.now() - started).toBeLessThan(3000)
    expect(await ctx.callbackStore.queuedEvents()).toEqual([])
    const [row] = await ctx.callbacks.list(ctx.created.app.id)
    expect(row).toMatchObject({ type: 'card.action', status: 'failed', httpStatus: 502 })
    expect(row).not.toHaveProperty('nextAt')
    expect(row).not.toHaveProperty('attempt')
    // nothing goes out later, however long one waits
    up = true
    for (const wait of [MIN, 5 * MIN, 30 * MIN, 2 * HOUR, 6 * HOUR]) { clock.pass(wait); expect((await ctx.callbacks.retryTick()).claimed).toBe(0) }
    expect(ctx.remote.seen).toHaveLength(1)
    expect(ctx.remote.seen[0].body).toMatchObject({ type: 'card.action', attempt: 1, messageId: id, form: { reason: '同意', level: '' } })
    // the person presses again: a new event, answered at once
    expect(await ctx.messages.cardAction(person('u2'), id, { element: 3, button: 0, form: { reason: '再点一次' } }, 'human')).toMatchObject({ toast: { text: '收到' } })
    expect(ctx.remote.seen[1].body.eventId).not.toBe(ctx.remote.seen[0].body.eventId)
    expect(await ctx.callbackStore.queuedEvents()).toEqual([])
    // a timeout is not tried again either
    const slow = await setup({ answer: () => ({ hang: true }) })
    const slowId = (await slow.send({ to: ['u2'], card: FORM_CARD })).data.sent[0].messageId
    await expect(slow.messages.cardAction(person('u2'), slowId, { element: 3, button: 0, form: { reason: '好' } }, 'human')).rejects.toMatchObject({ code: 'APP_CALLBACK_FAILED' })
    expect(await slow.callbackStore.queuedEvents()).toEqual([])
  }, 15000)

  it('应用停用或去掉回调地址以后，队列里的不再补送，记一行原因；新密钥签名', async () => {
    const clock = clockAt('2026-12-01T01:00:00.000Z')
    let fail = true
    const ctx = await setup({ now: clock.now, answer: () => fail ? { status: 500 } : { body: {} } })
    await ctx.messages.send(scope('u2'), { to: ctx.senderId, body: '第一句' })
    await ctx.messages.send(scope('u3'), { to: ctx.senderId, body: '第二句' })
    await expect.poll(async () => (await ctx.callbackStore.queuedEvents()).filter(row => row.attempts === 1).length).toBe(2)
    // a new secret: the next try is signed with it
    const { appSecret } = await ctx.apps.rotate(ctx.owner, ctx.created.app.id, { revokeNow: true })
    fail = false
    clock.pass(MIN)
    expect(await ctx.callbacks.retryTick()).toMatchObject({ sent: 2 })
    for (const call of ctx.remote.seen.slice(2)) expect(call.headers['x-dazi-signature']).toBe(`sha256=${createHmac('sha256', appSecret).update(`${call.headers['x-dazi-timestamp']}.${call.raw}`).digest('hex')}`)
    fail = true
    await ctx.messages.send(scope('u2'), { to: ctx.senderId, body: '第三句' })
    await expect.poll(async () => (await ctx.callbackStore.queuedEvents())[0]?.attempts).toBe(1)
    await ctx.apps.disable(ctx.owner, ctx.created.app.id, {})
    clock.pass(MIN)
    expect(await ctx.callbacks.retryTick()).toMatchObject({ claimed: 1, stopped: 1 })
    expect((await ctx.callbacks.list(ctx.created.app.id, undefined, zh))[0]).toMatchObject({ status: 'failed', error: '应用已停用，不再补送', attempt: 2, final: true, user: { name: '李四' } })
    expect(await ctx.callbackStore.queuedEvents()).toEqual([])
    expect(ctx.remote.seen).toHaveLength(5)

    await ctx.apps.enable(ctx.owner, ctx.created.app.id)
    await ctx.messages.send(scope('u2'), { to: ctx.senderId, body: '第四句' })
    await expect.poll(async () => (await ctx.callbackStore.queuedEvents())[0]?.attempts).toBe(1)
    await ctx.apps.update(ctx.owner, ctx.created.app.id, { callbackUrl: null })
    clock.pass(MIN)
    expect(await ctx.callbacks.retryTick()).toMatchObject({ stopped: 1 })
    expect((await ctx.callbacks.list(ctx.created.app.id, undefined, zh))[0]).toMatchObject({ error: '回调地址已去掉，不再补送', final: true })
  })

  it('两个实例同时补送：每个事件只送一次；实例中途停了，租期过了别的实例接着送，重启不丢', async () => {
    const clock = clockAt('2026-12-01T01:00:00.000Z')
    let fail = 5
    const ctx = await setup({ now: clock.now, answer: () => fail-- > 0 ? { status: 503 } : { body: {} } })
    for (let i = 0; i < 5; i++) await ctx.messages.send(scope(i % 2 ? 'u2' : 'u3'), { to: ctx.senderId, body: `第 ${i} 句` })
    await expect.poll(async () => (await ctx.callbackStore.queuedEvents()).filter(row => row.attempts === 1).length).toBe(5)
    // another instance over the same queue (the other container of a release, or this one after a restart)
    const other = createAppCallbacks({ apps: ctx.apps, store: ctx.callbackStore, transport: ctx.transport, log: () => {}, now: clock.now })
    clock.pass(MIN)
    const [a, b] = await Promise.all([ctx.callbacks.retryTick(), other.retryTick()])
    expect(a.sent + b.sent).toBe(5)
    const tries = new Map()
    for (const call of ctx.remote.seen) tries.set(call.body.eventId, (tries.get(call.body.eventId) ?? 0) + 1)
    expect([...tries.values()]).toEqual([2, 2, 2, 2, 2])
    // an instance took an event and went away mid-try: nobody else takes it while its hold runs, someone does after
    const at = clock.now()
    await ctx.callbackStore.queueEvent({ eventId: '00000000-0000-4000-8000-00000000abcd', appId: ctx.created.app.id, type: 'message.reply', messageId: null, user: { id: 'u2', name: '李四' },
      occurredAt: at, payload: { user: { id: 'u2', name: '李四' }, text: '断在半路' }, attempts: 0, nextAt: at, claim: 'gone-instance1', leaseUntil: new Date(at.getTime() + 2 * MIN) })
    expect((await other.retryTick()).claimed).toBe(0)
    clock.pass(2 * MIN + 1)
    const restarted = createAppCallbacks({ apps: ctx.apps, store: ctx.callbackStore, transport: ctx.transport, log: () => {}, now: clock.now })
    expect(await restarted.retryTick()).toMatchObject({ claimed: 1, sent: 1 })
    expect(ctx.remote.seen.at(-1).body).toMatchObject({ eventId: '00000000-0000-4000-8000-00000000abcd', text: '断在半路', attempt: 1 })
  })

  it('面板的「最近的回调」写明第几次、下次什么时候送、最终失败', async () => {
    const page = await readFile(new URL('../server/skill-assets/panel.html', import.meta.url), 'utf8')
    const from = page.indexOf('  const shortTime = iso'), to = page.indexOf('  const appStatusText', from)
    const { t } = await import('../server/i18n/index.mjs')
    const fmt = { number: String, dateTime: iso => iso }
    const { callbackKind, callbackOutcome } = new Function('t', 'fmt', page.slice(from, to) + ';return { callbackKind, callbackOutcome }')((key, params) => t('zh-CN', key, params), fmt)
    expect(callbackOutcome({ status: 'ok', tookMs: 120 })).toBe('已送达 · 120 毫秒')
    expect(callbackOutcome({ status: 'ok', tookMs: 80, attempt: 3 })).toBe('已送达 · 80 毫秒 · 第 3 次')
    expect(callbackOutcome({ status: 'failed', error: 'HTTP 503', attempt: 2, nextAt: '14:05' })).toBe('没送到：HTTP 503 · 第 2 次 · 14:05 再送')
    expect(callbackOutcome({ status: 'failed', error: 'HTTP 503', attempt: 6, final: true })).toBe('没送到：HTTP 503 · 第 6 次 · 最终失败')
    expect(callbackOutcome({ status: 'failed', error: 'timeout' })).toBe('没送到：timeout')
    expect(['card.action', 'message.reply', 'message.mention'].map(type => callbackKind({ type }))).toEqual(['点了按钮', '写了回复', '在群里 @ 了它'])
  })

  it('队列写不进去时仍送一次，不影响发回复的人', async () => {
    const ctx = await setup()
    ctx.callbackStore.queueEvent = async () => { throw new Error('数据库连不上') }
    const sent = await ctx.messages.send(scope('u2'), { to: ctx.senderId, body: '在吗' })
    expect(sent).toMatchObject({ body: '在吗' })
    await expect.poll(() => ctx.remote.seen.length).toBe(1)
    expect(ctx.remote.seen[0].body.attempt).toBe(1)
    // nothing to try again from, and the owner's line says no more than how it went
    expect(await ctx.callbackStore.queuedEvents()).toEqual([])
    expect((await ctx.callbacks.list(ctx.created.app.id))[0]).not.toHaveProperty('attempt')
    // a press still reaches the app and its answer is used
    const id = (await ctx.send({ to: ['u2'], card: FORM_CARD })).data.sent[0].messageId
    expect(await ctx.messages.cardAction(person('u2'), id, { element: 3, button: 0, form: { reason: '好' } }, 'human')).toMatchObject({ message: { id } })
  })
})

describe('应用和机器人发图片', () => {
  it('上传拿到编号，卡片里用；只认自己传的图，只有看得到消息的人取得到', async () => {
    const ctx = await setup()
    const uploaded = await ctx.call('POST', '/program/v1/images', PNG, { 'content-type': 'image/png' })
    expect(uploaded.status).toBe(200)
    const { fileId, mime, size } = await uploaded.json()
    expect({ mime, size }).toEqual({ mime: 'image/png', size: PNG.length })
    expect(fileId).toMatch(/^[0-9a-f]{32}$/)
    const card = { elements: [{ type: 'image', fileId, alt: '发布海报' }] }
    const sent = await ctx.send({ to: ['u2'], card })
    expect(sent.status).toBe(200)
    const id = sent.data.sent[0].messageId
    expect(await ctx.messages.cardImage(person('u2'), id, fileId)).toBe(ctx.senderId)
    expect((await ctx.callbacks.image(fileId, ctx.senderId)).image.equals(PNG)).toBe(true)
    await expect(ctx.messages.cardImage(person('u3'), id, fileId)).rejects.toMatchObject({ statusCode: 404 })
    await expect(ctx.messages.cardImage(person('u2'), id, '0'.repeat(32))).rejects.toMatchObject({ statusCode: 404 })
    expect(await ctx.callbacks.image(fileId, 'app:zya_0000000000000000')).toBeNull()
    // a picture nobody uploaded, or another sender's
    expect((await ctx.send({ to: ['u2'], card: { elements: [{ type: 'image', fileId: 'a'.repeat(32) }] } })).data).toMatchObject({ code: 'APP_IMAGE_UNKNOWN', field: 'fileId' })
    const other = await ctx.apps.create(person('u2'), { name: '另一个应用', description: '' })
    const otherToken = (await ctx.apps.issueToken({ appId: other.app.id, appSecret: other.appSecret })).token
    const theirs = await ctx.call('POST', '/program/v1/messages', { to: ['u3'], card, requestId: 'steal' }, { authorization: `Bearer ${otherToken}` })
    expect(await theirs.json()).toMatchObject({ code: 'APP_IMAGE_UNKNOWN' })
  })

  it('不是图片、太大、没凭证都拒绝；一天的张数有上限', async () => {
    const ctx = await setup()
    expect(await (await ctx.call('POST', '/program/v1/images', Buffer.from('<svg onload=alert(1)></svg>'), { 'content-type': 'image/svg+xml' })).json()).toMatchObject({ code: 'APP_BAD_REQUEST', error: '只收 PNG、JPEG、GIF、WebP 图片' })
    const big = Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024)])
    expect(await (await ctx.call('POST', '/program/v1/images', big, { 'content-type': 'image/png' })).json()).toMatchObject({ code: 'APP_TOO_LARGE' })
    expect((await ctx.call('POST', '/program/v1/images', PNG, { 'content-type': 'image/png', authorization: 'Bearer zyt_bad.bad' })).status).toBe(401)
    expect(sniffImage(Buffer.from('GIF89a..........'))).toBe('image/gif')
    expect(sniffImage(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(4)]))).toBe('image/webp')
    expect(sniffImage(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(12)]))).toBe('image/jpeg')
    const at = new Date()
    for (let i = 0; i < 500; i++) await ctx.callbackStore.addImage({ id: `${i}`.padStart(32, 'f'), senderId: ctx.senderId, mime: 'image/png', size: 1, image: PNG, createdAt: at })
    await expect(ctx.callbacks.saveImage(ctx.senderId, PNG)).rejects.toMatchObject({ statusCode: 429 })
    // the day's last place goes to one of two uploads that come at once, not to both
    const other = 'bot:zyb_0000000000000000'
    for (let i = 0; i < 499; i++) await ctx.callbackStore.addImage({ id: `${i}`.padStart(32, 'e'), senderId: other, mime: 'image/png', size: 1, image: PNG, createdAt: at })
    const both = await Promise.allSettled([ctx.callbacks.saveImage(other, PNG), ctx.callbacks.saveImage(other, PNG)])
    expect(both.map(r => r.status).sort()).toEqual(['fulfilled', 'rejected'])
    expect(await ctx.callbackStore.countImagesSince(other, new Date(at.getTime() - 60_000))).toBe(500)
  })

  it('Webhook 机器人：用地址上传图片，卡片发到群里', async () => {
    const ctx = await setup()
    const made = await ctx.groups.create(person('u1'), { name: '发布群', purpose: '', memberIds: ['u2'] })
    const gid = made.group?.id ?? made.id
    const bot = await ctx.apps.createBot(ctx.owner, gid, { name: '发布提醒', description: '', signing: true })
    const hook = new URL(bot.url, 'https://example.test').pathname.replace(/^.*\/hooks\//, '/program/hooks/')
    const timestamp = Math.floor(Date.now() / 1000), sign = createHmac('sha256', `${timestamp}\n${bot.signSecret}`).update('').digest('base64')
    expect((await fetch(`${ctx.url}${hook}/images`, { method: 'POST', headers: { 'content-type': 'image/png' }, body: PNG })).status).toBe(401)
    const uploaded = await fetch(`${ctx.url}${hook}/images?timestamp=${timestamp}&sign=${encodeURIComponent(sign)}`, { method: 'POST', headers: { 'content-type': 'image/png' }, body: PNG })
    expect(uploaded.status).toBe(200)
    const { fileId } = await uploaded.json()
    const posted = await fetch(`${ctx.url}${hook}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ card: { elements: [{ type: 'image', fileId }] }, timestamp: String(timestamp), sign }) })
    expect(posted.status).toBe(200)
    const { messageId } = await posted.json()
    expect(await ctx.messages.cardImage(person('u2'), messageId, fileId)).toBe(`bot:${bot.bot.id}`)
    await expect(ctx.messages.cardImage(person('u3'), messageId, fileId)).rejects.toMatchObject({ statusCode: 404 })
    // a bot's card carries no callback buttons
    const callback = await fetch(`${ctx.url}${hook}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ card: { elements: [{ type: 'actions', buttons: [{ text: '同意', action: 'callback' }] }] }, timestamp: String(timestamp), sign }) })
    expect(callback.status).toBe(400)
  })
})

describe('回调请求不发到内部网络', () => {
  it('回调地址只收 https 加域名；解析到内部地址的不发', async () => {
    const identity = { listUsers: async () => [], getUser: async () => null }
    const apps = createApps({ store: createMemoryAppStore(), identity, getKey: async () => Buffer.alloc(32, 7), getSigningSecret: async () => 's', groupAccess: async () => ({}), log: () => {} })
    const made = await apps.create(person('u1'), { name: '外部应用', description: '' })
    for (const url of ['http://skills.example.test/cb', 'https://127.0.0.1/cb', 'https://[::1]/cb', 'https://localhost/cb', 'https://user:pass@skills.example.test/cb', 'ftp://skills.example.test/cb', 'not a url']) {
      await expect(apps.update(person('u1'), made.app.id, { callbackUrl: url }), url).rejects.toMatchObject({ statusCode: 400 })
    }
    expect((await apps.update(person('u1'), made.app.id, { callbackUrl: 'https://skills.example.test/apps/callback' })).app.callbackUrl).toBe('https://skills.example.test/apps/callback')
    for (const address of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:10.0.0.1', '[::1]', 'not-an-address']) expect(insideAddress(address), address).toBe(true)
    for (const address of ['192.0.2.45', '198.51.100.8', '172.32.0.1', '2001:db8::1', '::ffff:198.51.100.8']) expect(insideAddress(address), address).toBe(false)
    // the guarded transport refuses a name that resolves to this machine, and an address written out
    const guarded = createCallbackTransport()
    await expect(guarded({ url: 'http://localhost:9/cb', headers: {}, body: '{}', timeoutMs: 2000 })).rejects.toMatchObject({ code: 'CALLBACK_INSIDE' })
    await expect(guarded({ url: 'http://127.0.0.1:9/cb', headers: {}, body: '{}', timeoutMs: 2000 })).rejects.toMatchObject({ code: 'CALLBACK_INSIDE' })
    await expect(guarded({ url: 'http://[::1]:9/cb', headers: {}, body: '{}', timeoutMs: 2000 })).rejects.toMatchObject({ code: 'CALLBACK_INSIDE' })
  })

  it('不跟着跳转，回答太大就不要', async () => {
    const redirected = await appServer(() => ({ status: 302, headers: { Location: 'http://127.0.0.1:1/elsewhere' } }))
    const transport = createCallbackTransport({ allowInside: true })
    expect(await transport({ url: redirected.url, headers: { 'Content-Type': 'application/json' }, body: '{}' })).toMatchObject({ status: 302 })
    expect(redirected.seen).toHaveLength(1)
    const huge = await appServer(() => ({ body: 'x'.repeat(70 * 1024) }))
    const tooLarge = await refusal(transport({ url: huge.url, headers: { 'Content-Type': 'application/json' }, body: '{}' }))
    expect(tooLarge).toMatchObject({ code: 'CALLBACK_TOO_LARGE' })
    expect(errorMessage(tooLarge, 'zh-CN')).toBe('应用的回答太大')
  })
})

describe('说给谁听就用谁的语言', () => {
  it('负责人看回调记录、点按钮的人看提示，各按自己的语言；记录存的是发生了什么，老记录原样显示', async () => {
    const badCard = await setup({ answer: () => ({ body: { card: { elements: [{ type: 'markdown' }] } } }) })
    const id = (await badCard.send({ to: ['u2'], card: FORM_CARD })).data.sent[0].messageId
    // The one who pressed reads English: the line they are shown is English.
    expect((await badCard.messages.cardAction(person('u2', 'en'), id, { element: 3, button: 0, form: { reason: 'ok' } }, 'human')).toast)
      .toEqual({ type: 'error', text: "The card the app answered with isn't in the right format, so the card wasn't updated." })
    // The record keeps what happened: the owner reads it in their own language, whoever pressed.
    const [stored] = await badCard.callbackStore.listCallbacks(badCard.created.app.id)
    expect(JSON.parse(stored.error)).toMatchObject({ type: 'apps.event.callback.badCard', params: { reason: expect.anything() } })
    expect((await badCard.callbacks.list(badCard.created.app.id))[0].error).toMatch(/^The card the app answered with wasn't used: /)
    expect((await badCard.callbacks.list(badCard.created.app.id, undefined, zh))[0].error).toMatch(/^应用回的卡片没用上：/)
    // Through the panel's route, in the language the page asks in.
    const english = await (await fetch(`${badCard.url}/panel/apps/${badCard.created.app.id}/callbacks`, { headers: { 'x-user': 'u1', 'accept-language': 'en' } })).json()
    expect(english.callbacks[0].error).toMatch(/^The card the app answered with wasn't used: /)
    // A record from before has its words only: shown as it was.
    await badCard.callbackStore.recordCallback({ id: 'old', appId: badCard.created.app.id, type: 'card.action', status: 'failed', httpStatus: null, tookMs: 1, error: '应用没有在限定时间内回答', createdAt: new Date(Date.now() + 1000) })
    expect((await badCard.callbacks.list(badCard.created.app.id))[0]).toMatchObject({ id: 'old', error: '应用没有在限定时间内回答' })
    // The program API answers a program in the language it asks for, with the same code.
    const notAPicture = await (await badCard.call('POST', '/program/v1/images', Buffer.from('<svg></svg>'), { 'content-type': 'image/svg+xml', 'accept-language': 'en' })).json()
    expect(notAPicture).toEqual({ code: 'APP_BAD_REQUEST', error: 'Only PNG, JPEG, GIF and WebP pictures are accepted.' })
  })
})
