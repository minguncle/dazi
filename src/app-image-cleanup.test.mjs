// @vitest-environment node
// 应用第三批：应用和机器人发的图片清理。孤儿图片 24 小时后删；没有消息再显示的图片（撤回、对方删了、卡片换了、发件人删了；停用不算）
// 一周宽限期后删；删之前再翻一遍发件人自己的消息；空跑只数不删；开关默认测试环境开、别处关。
import { createServer } from 'node:http'
import { once } from 'node:events'
import express from 'express'
import { afterEach, describe, expect, it } from 'vitest'
import { appImageCleanupMode, createAppImageCleanup, ORPHAN_AFTER_MS, UNUSED_GRACE_MS } from '../server/app-image-cleanup.mjs'
import { createAppCallbacks, createCallbackTransport, createMemoryAppCallbackStore } from '../server/app-callbacks.mjs'
import { createApps, createMemoryAppStore, registerAppApiRoutes } from '../server/apps.mjs'
import { createGroups, createMemoryGroupStore } from '../server/groups.mjs'
import { createMemoryMessageStore, createMessages } from '../server/messages.mjs'

const HOUR = 3_600_000, DAY = 24 * HOUR
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)])
const hex = n => String(n).padStart(32, '0')
const START = new Date('2026-12-01T00:00:00.000Z').getTime()

/** Pictures in a memory store; which uses still show them, and what a scan of the sender's messages finds, set by the test. */
function world({ mode = 'on', batch = 200 } = {}) {
  const clock = { at: START }
  const store = createMemoryAppCallbackStore()
  const live = new Set(), scans = new Map(), logs = [], scanned = []
  const references = {
    async live(uses) { return new Set(uses.filter(use => live.has(`${use.imageId}:${use.messageId}`)).map(use => `${use.imageId}:${use.messageId}`)) },
    async scan(senderId, imageId) { scanned.push(imageId); return scans.get(imageId) ?? { live: [], seen: false } },
  }
  const cleanup = createAppImageCleanup({ store, references, mode, now: () => new Date(clock.at), log: line => logs.push(JSON.parse(line)), batch })
  const add = async (n, { age = 2 * DAY, senderId = 'app:zya_0000000000000001', size = 100 } = {}) => {
    await store.addImage({ id: hex(n), senderId, mime: 'image/png', size, image: PNG, createdAt: new Date(clock.at - age) })
    return hex(n)
  }
  const exists = async id => Boolean(await store.getImage(id))
  return { clock, store, live, scans, logs, scanned, cleanup, add, exists, pass: ms => { clock.at += ms } }
}

describe('开关', () => {
  it('不设时测试环境开、生产和本机关；能明着设 on、off、dry-run', () => {
    expect(appImageCleanupMode(undefined, 'test')).toBe('on')
    expect(appImageCleanupMode(undefined, 'production')).toBe('off')
    expect(appImageCleanupMode(undefined, undefined)).toBe('off')
    expect(appImageCleanupMode('', 'test')).toBe('on')
    expect(appImageCleanupMode('dry-run', 'production')).toBe('dry-run')
    expect(appImageCleanupMode(' ON ', 'production')).toBe('on')
    expect(appImageCleanupMode('off', 'test')).toBe('off')
    expect(appImageCleanupMode('yes', 'production')).toBe('off')
  })

  it('关着什么都不做', async () => {
    const w = world({ mode: 'off' })
    const id = await w.add(1, { age: 30 * DAY })
    expect(await w.cleanup.tick()).toEqual({ mode: 'off' })
    expect(await w.exists(id)).toBe(true)
    // read each time when given as a function
    let mode = 'off'
    const live = createAppImageCleanup({ store: w.store, references: { live: async () => new Set(), scan: async () => ({ live: [], seen: false }) }, mode: () => mode, now: () => new Date(w.clock.at), log: () => {} })
    expect((await live.tick()).mode).toBe('off')
    mode = 'on'
    expect(await live.tick()).toMatchObject({ mode: 'on', deleted: 1 })
  })
})

describe('孤儿图片', () => {
  it('上传了没用上：满 24 小时才删，删前翻一遍发件人的消息；没满的不动；有日志', async () => {
    const w = world()
    const young = await w.add(1, { age: ORPHAN_AFTER_MS - 1000 })
    const old = await w.add(2, { age: ORPHAN_AFTER_MS + 1000, size: 4321 })
    const out = await w.cleanup.tick()
    expect(out).toMatchObject({ mode: 'on', scanned: 2, young: 1, orphans: 1, deleted: 1, bytes: 4321, wrapped: true })
    expect(await w.exists(young)).toBe(true)
    expect(await w.exists(old)).toBe(false)
    expect(w.scanned).toEqual([old])
    expect(w.logs).toContainEqual({ event: 'app.image.deleted', fileId: old, senderId: 'app:zya_0000000000000001', size: 4321, reason: 'orphan' })
    expect(w.logs.find(line => line.event === 'app.images.cleanup')).toMatchObject({ deleted: 1, dryRun: false })
    // again: nothing more to do, and deleting what is gone does nothing
    expect(await w.cleanup.tick()).toMatchObject({ deleted: 0 })
    expect(await w.store.deleteImage(old, { orphan: true })).toBe(false)
  })

  it('没登记过、但发件人的消息里其实显示着（登记之前发的卡片）：补登记，不删', async () => {
    const w = world()
    const id = await w.add(1)
    w.scans.set(id, { live: [{ imageId: id, messageId: 'm-old', place: 'dm' }], seen: true })
    expect(await w.cleanup.tick()).toMatchObject({ revived: 1, deleted: 0 })
    expect(await w.exists(id)).toBe(true)
    expect(await w.store.imageUses([id])).toEqual([expect.objectContaining({ imageId: id, messageId: 'm-old', place: 'dm' })])
    w.live.add(`${id}:m-old`)
    // named once in a message that is gone now: it was used, so it waits out the week instead of going at once
    const gone = await w.add(2)
    w.scans.set(gone, { live: [], seen: true })
    expect(await w.cleanup.tick()).toMatchObject({ graceStarted: 1, deleted: 0 })
    expect((await w.store.getImage(gone)).unusedSince).toEqual(new Date(w.clock.at))
  })
})

describe('不再显示的图片', () => {
  it('消息还显示着就留着；都不显示了先进一周宽限期，期满再删；期间又发出去就不删', async () => {
    const w = world()
    const shown = await w.add(1), dropped = await w.add(2), reused = await w.add(3)
    await w.store.touchImages([shown, dropped, reused], new Date(w.clock.at - DAY))
    await w.store.noteImageUses([shown, dropped, reused].flatMap(imageId => [{ imageId, messageId: `m-${imageId.slice(-1)}-a`, place: 'dm', createdAt: new Date() }, { imageId, messageId: `m-${imageId.slice(-1)}-b`, place: 'group', createdAt: new Date() }]))
    // one of the two messages of the first still shows it (the other was recalled)
    w.live.add(`${shown}:m-1-b`)
    expect(await w.cleanup.tick()).toMatchObject({ kept: 1, graceStarted: 2, deleted: 0 })
    const first = new Date(w.clock.at)
    expect((await w.store.getImage(dropped)).unusedSince).toEqual(first)
    expect((await w.store.getImage(shown)).unusedSince).toBeNull()
    // within the week: nothing goes
    w.pass(UNUSED_GRACE_MS - 1000)
    expect(await w.cleanup.tick()).toMatchObject({ inGrace: 2, deleted: 0 })
    // the app sends the third in a card again meanwhile: in use again
    await w.store.touchImages([reused], new Date(w.clock.at))
    w.live.add(`${reused}:m-3-c`)
    await w.store.noteImageUses([{ imageId: reused, messageId: 'm-3-c', place: 'dm', createdAt: new Date() }])
    w.pass(2000)
    const out = await w.cleanup.tick()
    expect(out).toMatchObject({ kept: 2, unused: 1, deleted: 1 })
    expect(await w.exists(dropped)).toBe(false)
    expect(await w.store.imageUses([dropped])).toEqual([])
    expect(await w.exists(reused)).toBe(true)
    expect(await w.exists(shown)).toBe(true)
    expect(w.logs).toContainEqual(expect.objectContaining({ event: 'app.image.deleted', fileId: dropped, reason: 'unused' }))
    // a message that shows it again ends its wait
    w.live.delete(`${shown}:m-1-b`)
    expect(await w.cleanup.tick()).toMatchObject({ graceStarted: 1 })
    w.live.add(`${shown}:m-1-a`)
    expect(await w.cleanup.tick()).toMatchObject({ kept: 2 })
    expect((await w.store.getImage(shown)).unusedSince).toBeNull()
  })

  it('删之前那一刻又被用上（发卡片先标在用）：这一张不删', async () => {
    const w = world()
    const id = await w.add(1, { age: 30 * DAY })
    // the card is being sent right as the sweep looks: marked in use between the look and the delete
    w.scans.set(id, { live: [], seen: false })
    const scan = w.cleanup
    const store = w.store
    const original = store.deleteImage
    store.deleteImage = async (...args) => { await store.touchImages([id], new Date(w.clock.at)); return original(...args) }
    expect(await scan.tick()).toMatchObject({ orphans: 1, deleted: 0 })
    expect(await w.exists(id)).toBe(true)
    // and one unused for a week, touched at the last moment, stays too
    store.deleteImage = original
    const other = await w.add(2)
    await store.noteImageUses([{ imageId: other, messageId: 'm-x', place: 'dm', createdAt: new Date() }])
    await w.cleanup.tick()
    w.pass(UNUSED_GRACE_MS + 1)
    store.deleteImage = async (...args) => { await store.touchImages([other], new Date(w.clock.at)); return original(...args) }
    expect(await w.cleanup.tick()).toMatchObject({ deleted: 0 })
    expect(await w.exists(other)).toBe(true)
  })
})

describe('空跑、分批、出错', () => {
  it('dry-run 只数不删、不改任何东西；一整轮数完记一行', async () => {
    const w = world({ mode: 'dry-run', batch: 2 })
    const ids = [await w.add(1), await w.add(2), await w.add(3, { age: HOUR })]
    await w.store.noteImageUses([{ imageId: ids[1], messageId: 'm-gone', place: 'dm', createdAt: new Date() }])
    const before = await Promise.all(ids.map(id => w.store.getImage(id)))
    const first = await w.cleanup.tick()
    expect(first).toMatchObject({ mode: 'dry-run', scanned: 2, orphans: 1, graceStarted: 1, deleted: 0, wrapped: false })
    expect(w.logs.some(line => line.event === 'app.images.cleanup-pass')).toBe(false)
    const second = await w.cleanup.tick()
    expect(second).toMatchObject({ scanned: 1, young: 1, wrapped: true })
    expect(w.logs.find(line => line.event === 'app.images.cleanup-pass')).toMatchObject({ dryRun: true, scanned: 3, orphans: 1, graceStarted: 1, young: 1, wouldDelete: 1 })
    expect(await Promise.all(ids.map(id => w.store.getImage(id)))).toEqual(before)
    expect(w.logs.some(line => line.event === 'app.image.deleted')).toBe(false)
  })

  it('一批一批按编号走，走完从头再来；一次最多删 50 张', async () => {
    const w = world({ batch: 3 })
    for (let i = 1; i <= 7; i++) await w.add(i)
    const runs = []
    for (let i = 0; i < 3; i++) runs.push(await w.cleanup.tick())
    expect(runs.map(run => [run.scanned, run.deleted, run.wrapped])).toEqual([[3, 3, false], [3, 3, false], [1, 1, true]])
    for (let i = 8; i <= 70; i++) await w.add(i)
    const big = createAppImageCleanup({ store: w.store, references: { live: async () => new Set(), scan: async () => ({ live: [], seen: false }) }, mode: 'on', now: () => new Date(w.clock.at), log: () => {} })
    expect(await big.tick()).toMatchObject({ scanned: 63, deleted: 50 })
    expect(await big.tick()).toMatchObject({ deleted: 13 })
  })

  it('出错只记日志不抛出，下一轮接着从原处来', async () => {
    const w = world()
    const id = await w.add(1)
    let broken = true
    const cleanup = createAppImageCleanup({ store: w.store, mode: 'on', now: () => new Date(w.clock.at), log: line => w.logs.push(JSON.parse(line)),
      references: { live: async () => { if (broken) throw new Error('库连不上'); return new Set() }, scan: async () => ({ live: [], seen: false }) } })
    expect(await cleanup.tick()).toEqual({ mode: 'on', failed: true })
    expect(w.logs).toContainEqual({ event: 'app.images.cleanup-failed', error: '库连不上' })
    expect(await w.exists(id)).toBe(true)
    broken = false
    expect(await cleanup.tick()).toMatchObject({ deleted: 1 })
  })
})

describe('发卡片时登记图片用在哪', () => {
  const closers = []
  afterEach(async () => { for (const close of closers.splice(0)) await close() })

  it('发给人和群、换卡片、机器人发、按钮回的新卡片：每条消息都登记；发前先标在用', async () => {
    const users = [{ id: 'u1', name: '周一鸣' }, { id: 'u2', name: '林小禾' }]
    const person = id => ({ kind: 'user', ...users.find(user => user.id === id), role: 'member' })
    const identity = { listUsers: async ({ q }) => users.filter(user => user.id === q || user.name === q), getUser: async id => users.find(user => user.id === id) }
    const groups = createGroups({ store: createMemoryGroupStore(), identity, cards: async () => new Map(), fileMeta: async fileId => ({ fileId, fileName: '文件' }), openFile: async () => ({ name: '文件' }), readEntry: async () => ({ content: '' }), share: async () => ({ title: '条目' }) })
    const apps = createApps({ store: createMemoryAppStore(), identity, getKey: async () => Buffer.alloc(32, 7), getSigningSecret: async () => 's', publicBase: () => 'https://example.test', log: () => {}, allowLocalCallback: true,
      groupAccess: (user, gid) => groups.membership({ kind: 'user', id: user.id, name: user.name, role: 'member' }, gid) })
    const store = createMemoryAppCallbackStore()
    let answerCard = null
    const remote = createServer(async (req, res) => { for await (const _ of req); res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(answerCard ? { card: answerCard } : {})) })
    remote.listen(0, '127.0.0.1'); await once(remote, 'listening'); closers.push(() => new Promise(resolve => remote.close(resolve)))
    const callbacks = createAppCallbacks({ apps, store, transport: createCallbackTransport({ allowInside: true }), log: () => {} })
    const messages = createMessages({ store: createMemoryMessageStore(), identity, groups, appEvents: callbacks, share: async () => ({}), org: { listDepartments: async () => [], allDepartmentMembers: async () => [] } })
    const made = await apps.create(person('u1'), { name: '报销助手', description: '' })
    await apps.update(person('u1'), made.app.id, { callbackUrl: `http://127.0.0.1:${remote.address().port}/cb` })
    const app = express()
    registerAppApiRoutes(app, { apps, messages, groups, callbacks, base: '/program' })
    const server = app.listen(0, '127.0.0.1'); await once(server, 'listening'); closers.push(() => new Promise(resolve => server.close(resolve)))
    const url = `http://127.0.0.1:${server.address().port}`
    const token = (await apps.issueToken({ appId: made.app.id, appSecret: made.appSecret })).token
    const call = (method, path, body, headers = {}) => fetch(url + path, { method, headers: { authorization: `Bearer ${token}`, ...(Buffer.isBuffer(body) ? {} : { 'content-type': 'application/json' }), ...headers }, body: body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body) })
    const upload = async () => (await (await call('POST', '/program/v1/images', PNG, { 'content-type': 'image/png' })).json()).fileId
    const one = await upload()
    expect((await store.getImage(one)).usedAt).toBeNull()
    const group = await groups.create(person('u1'), { name: '报销群', purpose: '', memberIds: ['u2'] })
    const gid = group.group?.id ?? group.id
    await apps.addToGroup(person('u1'), gid, made.app.id)
    const sent = await (await call('POST', '/program/v1/messages', { to: ['u1', 'u2'], groups: [gid], card: { elements: [{ type: 'image', fileId: one }, { type: 'actions', buttons: [{ text: '好', action: 'callback' }] }] }, requestId: 'r1' })).json()
    expect(sent.sent).toHaveLength(3)
    expect((await store.getImage(one)).usedAt).toBeInstanceOf(Date)
    const uses = await store.imageUses([one])
    expect(uses.map(use => [use.messageId, use.place]).sort()).toEqual(sent.sent.map(item => [item.messageId, item.kind === 'group' ? 'group' : 'dm']).sort())
    // a card put in place of another: its pictures are noted for that message
    const two = await upload()
    const dm = sent.sent.find(item => item.kind === 'user').messageId
    expect((await call('PUT', `/program/v1/messages/${dm}/card`, { card: { elements: [{ type: 'image', fileId: two }] } })).status).toBe(200)
    const groupMessage = sent.sent.find(item => item.kind === 'group').messageId
    expect((await call('PUT', `/program/v1/messages/${groupMessage}/card`, { card: { elements: [{ type: 'image', fileId: two }] } })).status).toBe(200)
    expect((await store.imageUses([two])).map(use => [use.messageId, use.place]).sort()).toEqual([[dm, 'dm'], [groupMessage, 'group']].sort())
    // the card an app answers a press with
    const three = await upload()
    answerCard = { elements: [{ type: 'image', fileId: three }] }
    const other = sent.sent.find(item => item.kind === 'user' && item.id === 'u2').messageId
    await messages.cardAction(person('u2'), other, { element: 1, button: 0, text: '好' }, 'human').catch(() => {})
    const pressedGroup = await (await call('POST', '/program/v1/messages', { groups: [gid], card: { elements: [{ type: 'actions', buttons: [{ text: '好', action: 'callback' }] }] }, requestId: 'r2' })).json()
    await messages.cardAction(person('u2'), pressedGroup.sent[0].messageId, { element: 0, button: 0, text: '好' }, 'human')
    expect((await store.imageUses([three])).map(use => use.place).sort()).toEqual(['dm', 'group'])
    // a bot in the group
    const bot = await apps.createBot(person('u1'), gid, { name: '流水线提醒', description: '' })
    const hook = new URL(bot.url).pathname.replace(/^.*\/hooks\//, '/program/hooks/')
    const four = (await (await fetch(`${url}${hook}/images`, { method: 'POST', headers: { 'content-type': 'image/png' }, body: PNG })).json()).fileId
    const posted = await (await fetch(`${url}${hook}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ card: { elements: [{ type: 'image', fileId: four }] } }) })).json()
    expect(await store.imageUses([four])).toEqual([expect.objectContaining({ messageId: posted.messageId, place: 'group' })])
    // a picture that is not the sender's is refused, and naming it keeps nothing of the bot's alive
    const before = (await store.getImage(four)).usedAt
    expect((await call('POST', '/program/v1/messages', { to: ['u2'], card: { elements: [{ type: 'image', fileId: four }] }, requestId: 'r3' })).status).toBe(400)
    expect((await store.getImage(four)).usedAt).toEqual(before)
    // deleted between the look and the mark: the card is refused, not sent with a missing picture
    const five = await upload()
    const touch = store.touchImages
    store.touchImages = async (ids, at) => { await store.deleteImage(five, { orphan: true }); return touch(ids, at) }
    expect(await (await call('POST', '/program/v1/messages', { to: ['u2'], card: { elements: [{ type: 'image', fileId: five }] }, requestId: 'r4' })).json()).toMatchObject({ code: 'APP_IMAGE_UNKNOWN' })
    store.touchImages = touch
  })
})
