// @vitest-environment node
// 应用第三批：同事给应用写回复时带文件（应用拿事件里的限时地址去取），以及群里 @ 应用。
// 应用那头是本机起的一个小服务，记下收到的请求；搭子这头是内存存储的整套服务。不连任何真地址。
import express from 'express'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { afterEach, describe, expect, it } from 'vitest'
import { createApps, createMemoryAppStore, registerAppApiRoutes } from '../server/apps.mjs'
import { createAppCallbacks, createCallbackTransport, createMemoryAppCallbackStore, FILE_LINK_TTL_MS } from '../server/app-callbacks.mjs'
import { createGroups, createMemoryGroupStore } from '../server/groups.mjs'
import { createMemoryMessageStore, createMessages } from '../server/messages.mjs'

const users = [{ id: 'u1', name: '周一鸣' }, { id: 'u2', name: '林小禾' }, { id: 'u3', name: '陈子墨' }]
const person = id => ({ kind: 'user', ...users.find(user => user.id === id), role: 'member' })
const closers = []
afterEach(async () => { for (const close of closers.splice(0)) await close() })
const hex = n => String(n).padStart(32, '0')

async function appServer() {
  const seen = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    seen.push({ headers: req.headers, raw, body: JSON.parse(raw) })
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}')
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  closers.push(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve) }))
  return { seen, url: `http://127.0.0.1:${server.address().port}/dazi/callback` }
}

/** Files people uploaded: who uploaded each (their own space), its name, and its bytes; one kept in object storage. */
function fileWorld() {
  const files = new Map(), opened = []
  const put = (n, owner, name, bytes, extra = {}) => { files.set(hex(n), { owner, name, bytes: Buffer.from(bytes), mime: extra.mime ?? 'application/octet-stream', ...extra }); return hex(n) }
  return {
    files, opened, put,
    keptFile: async (scope, id) => {
      const file = files.get(id)
      if (!file || file.owner !== scope.principal.id) throw Object.assign(new Error('附件不存在，请重新上传'), { statusCode: 404 })
      return { fileId: id, fileName: file.name, fileSize: file.bytes.length }
    },
    openFile: async id => {
      const file = files.get(id)
      if (!file) throw Object.assign(new Error('文件已不存在'), { statusCode: 404 })
      opened.push(id)
      if (file.object) return { name: file.name, size: file.bytes.length, mime: file.mime, object: { url: ({ disposition }) => `https://oss.example.test/${id}?d=${encodeURIComponent(disposition)}` } }
      return { name: file.name, size: file.bytes.length, mime: file.mime, buffer: file.bytes }
    },
    fileMeta: async id => { const file = files.get(id); return { fileId: id, fileName: file?.name ?? '文件', title: file?.name ?? '文件', fileSize: file?.bytes.length ?? 0 } },
  }
}

async function setup({ now } = {}) {
  const identity = { listUsers: async ({ q }) => users.filter(user => user.id === q || user.name === q), getUser: async id => users.find(user => user.id === id) }
  const world = fileWorld()
  let apps, callbacks
  const groups = createGroups({ store: createMemoryGroupStore(), identity, cards: async () => new Map(), fileMeta: world.fileMeta, openFile: world.openFile, readEntry: async uri => ({ uri, title: '条目', content: '' }), share: async (_me, uri) => ({ uri, title: '条目' }),
    appMentions: { listening: (...args) => callbacks.mentionTargets(...args), mentioned: (...args) => callbacks.mention(...args), inGroup: (...args) => apps.inGroup(...args) } })
  apps = createApps({ store: createMemoryAppStore(), identity, getKey: async () => Buffer.alloc(32, 7), getSigningSecret: async () => 'inbound-test-secret', publicBase: () => 'https://example.test/api', log: () => {}, allowLocalCallback: true,
    ...(now ? { now } : {}), groupAccess: (user, gid) => groups.membership({ kind: 'user', id: user.id, name: user.name, role: 'member' }, gid) })
  const store = createMemoryAppCallbackStore()
  let messages
  // as application.mjs has it: a late try asks whether the message is still the app's
  const stillOwed = event => event.type === 'message.reply' ? messages.appReplyLive(event.messageId, event.appId) : event.type === 'message.mention' ? groups.appMentionLive(event.messageId, event.appId) : true
  callbacks = createAppCallbacks({ apps, store, transport: createCallbackTransport({ allowInside: true }), log: () => {}, stillOwed, ...(now ? { now } : {}) })
  messages = createMessages({ store: createMemoryMessageStore(), identity, groups, appEvents: callbacks, keptFile: world.keptFile, openFile: world.openFile, share: async () => ({}), org: { listDepartments: async () => [], allDepartmentMembers: async () => [] } })
  const remote = await appServer()
  const made = await apps.create(person('u1'), { name: '报销助手', description: '' })
  await apps.update(person('u1'), made.app.id, { callbackUrl: remote.url })
  const app = express()
  registerAppApiRoutes(app, { apps, messages, groups, callbacks, base: '/api/kb-projects/apps/skill-api' })
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening')
  closers.push(() => new Promise(resolve => server.close(resolve)))
  const origin = `http://127.0.0.1:${server.address().port}`
  const token = (await apps.issueToken({ appId: made.app.id, appSecret: made.appSecret })).token
  // The address an event gives, fetched from this test's server (the event names the public site).
  const local = url => url.replace('https://example.test', origin)
  const fetchFile = (url, headers = {}) => fetch(local(url), { redirect: 'manual', headers })
  const call = (method, path, headers = {}) => fetch(`${origin}/api/kb-projects/apps/skill-api${path}`, { method, headers: { authorization: `Bearer ${token}`, ...headers } })
  const space = who => ({ principal: person(who), project: { id: `space-${who}`, name: `${person(who).name}的个人空间` } })
  return { identity, world, groups, apps, callbacks, store, messages, remote, made, origin, token, local, fetchFile, call, space, appId: made.app.id }
}

describe('同事给应用写回复时带文件', () => {
  it('回复带文件：事件里有每个文件的名字、大小、限时地址；应用不用登录就能凭地址取到原件', async () => {
    const ctx = await setup()
    const a = ctx.world.put(1, 'u2', '差旅发票.pdf', '%PDF-1.7 发票', { mime: 'application/pdf' })
    const b = ctx.world.put(2, 'u2', '行程单.png', 'PNG 行程单', { mime: 'image/png' })
    const sent = await ctx.messages.send(ctx.space('u2'), { to: `app:${ctx.appId}`, body: '发票和行程单在这里', files: [a, b] })
    expect(sent).toMatchObject({ toApp: { id: ctx.appId }, attachments: [expect.objectContaining({ fileId: a, fileName: '差旅发票.pdf' }), expect.objectContaining({ fileId: b })] })
    await expect.poll(() => ctx.remote.seen.length).toBe(1)
    const event = ctx.remote.seen[0].body
    expect(event).toMatchObject({ type: 'message.reply', messageId: sent.id, user: { id: 'u2', name: '林小禾' }, text: '发票和行程单在这里' })
    expect(event.files.map(file => [file.fileId, file.name, file.size])).toEqual([[a, '差旅发票.pdf', Buffer.byteLength('%PDF-1.7 发票')], [b, '行程单.png', Buffer.byteLength('PNG 行程单')]])
    const expires = new Date(event.files[0].expiresAt).getTime()
    expect(expires - Date.parse(event.at)).toBeGreaterThan(FILE_LINK_TTL_MS - 5000)
    expect(expires - Date.parse(event.at)).toBeLessThanOrEqual(FILE_LINK_TTL_MS + 5000)
    expect(event.files[0].url).toMatch(new RegExp(`^https://example\\.test/api/kb-projects/apps/skill-api/v1/files/${sent.id}/${a}\\?app=${ctx.appId}&expires=\\d+&sig=[A-Za-z0-9_-]+$`))
    const got = await ctx.fetchFile(event.files[0].url)
    expect(got.status).toBe(200)
    expect(got.headers.get('content-type')).toBe('application/pdf')
    expect(got.headers.get('content-disposition')).toBe(`attachment; filename*=UTF-8''${encodeURIComponent('差旅发票.pdf')}`)
    expect(got.headers.get('x-content-type-options')).toBe('nosniff')
    expect(got.headers.get('cache-control')).toBe('no-store')
    expect(Buffer.from(await got.arrayBuffer()).toString()).toBe('%PDF-1.7 发票')
    // files only, no words
    const only = await ctx.messages.send(ctx.space('u2'), { to: `app:${ctx.appId}`, files: [b] })
    await expect.poll(() => ctx.remote.seen.length).toBe(2)
    expect(ctx.remote.seen[1].body).toMatchObject({ messageId: only.id, text: '', files: [expect.objectContaining({ fileId: b })] })
    // a reply with words only has no files field at all
    await ctx.messages.send(ctx.space('u2'), { to: `app:${ctx.appId}`, body: '就这些' })
    await expect.poll(() => ctx.remote.seen.length).toBe(3)
    expect(ctx.remote.seen[2].body).not.toHaveProperty('files')
  })

  it('地址改了、过期了、换了应用、应用停用、人删了那条回复：都取不到', async () => {
    const clock = { at: Date.now() }
    const ctx = await setup({ now: () => new Date(clock.at) })
    const a = ctx.world.put(1, 'u2', '发票.pdf', 'PDF'), b = ctx.world.put(2, 'u2', '另一张.pdf', 'PDF2')
    const sent = await ctx.messages.send(ctx.space('u2'), { to: `app:${ctx.appId}`, body: '发票', files: [a] })
    await expect.poll(() => ctx.remote.seen.length).toBe(1)
    const url = new URL(ctx.remote.seen[0].body.files[0].url)
    const tamper = (change) => { const next = new URL(url); change(next); return next.toString() }
    // another file, another message, another app, another expiry: the signature does not fit
    expect((await ctx.fetchFile(tamper(u => { u.pathname = u.pathname.replace(a, b) }))).status).toBe(403)
    expect((await ctx.fetchFile(tamper(u => { u.searchParams.set('expires', String(Number(u.searchParams.get('expires')) + 3600)) }))).status).toBe(403)
    const other = await ctx.apps.create(person('u3'), { name: '另一个应用', description: '' })
    expect((await ctx.fetchFile(tamper(u => { u.searchParams.set('app', other.app.id) }))).status).toBe(403)
    expect(await (await ctx.fetchFile(tamper(u => { u.searchParams.delete('sig') }))).json()).toMatchObject({ code: 'APP_FILE_LINK_INVALID' })
    // a file never sent to it, signed properly all the same, is no file of the app's
    const forged = await ctx.apps.fileLink(ctx.appId, sent.id, b, new Date(clock.at + 60_000))
    expect(await (await ctx.fetchFile(forged)).json()).toMatchObject({ code: 'APP_NOT_FOUND' })
    // the address of a file sent to another app is no good to this one either
    expect((await ctx.fetchFile(await ctx.apps.fileLink(other.app.id, sent.id, a, new Date(clock.at + 60_000)))).status).toBe(404)
    // run out: told so, with how to get a new one
    clock.at += FILE_LINK_TTL_MS + 1
    expect(await (await ctx.fetchFile(url.toString())).json()).toMatchObject({ code: 'APP_FILE_LINK_EXPIRED' })
    clock.at -= FILE_LINK_TTL_MS + 1
    // stopped: nothing more for it
    await ctx.apps.disable(person('u1'), ctx.appId, {})
    expect(await (await ctx.fetchFile(url.toString())).json()).toMatchObject({ code: 'APP_DISABLED' })
    await ctx.apps.enable(person('u1'), ctx.appId)
    expect((await ctx.fetchFile(url.toString())).status).toBe(200)
    // the person took the reply back: the file is not the app's any more
    await ctx.messages.remove(person('u2'), sent.id)
    expect((await ctx.fetchFile(url.toString())).status).toBe(404)
    expect(ctx.world.opened).toEqual([a])
  })

  it('地址过期了凭调用凭证换新的；只换得到发给自己的文件', async () => {
    const ctx = await setup()
    const a = ctx.world.put(1, 'u2', '发票.pdf', 'PDF')
    const sent = await ctx.messages.send(ctx.space('u2'), { to: `app:${ctx.appId}`, body: '发票', files: [a] })
    const fresh = await ctx.call('GET', `/v1/messages/${sent.id}/files/${a}`)
    expect(fresh.status).toBe(200)
    const body = await fresh.json()
    expect(body).toMatchObject({ fileId: a, name: '发票.pdf', size: 3 })
    expect((await ctx.fetchFile(body.url)).status).toBe(200)
    expect((await ctx.call('GET', `/v1/messages/${sent.id}/files/${hex(9)}`)).status).toBe(404)
    expect((await ctx.call('GET', `/v1/messages/${sent.id}/files/${a}`, { authorization: 'Bearer zyt_bad.bad' })).status).toBe(401)
    const other = await ctx.apps.create(person('u3'), { name: '另一个应用', description: '' })
    const otherToken = (await ctx.apps.issueToken({ appId: other.app.id, appSecret: other.appSecret })).token
    expect((await ctx.call('GET', `/v1/messages/${sent.id}/files/${a}`, { authorization: `Bearer ${otherToken}` })).status).toBe(404)
  })

  it('补送时带新地址；大文件在对象存储里的是跳转到签名地址', async () => {
    const clock = { at: Date.now() }
    const ctx = await setup({ now: () => new Date(clock.at) })
    const big = ctx.world.put(1, 'u2', '录屏.mp4', 'MP4', { object: true, mime: 'video/mp4' })
    let fail = true
    const seen = []
    const answering = createServer(async (req, res) => {
      let raw = ''
      for await (const chunk of req) raw += chunk
      seen.push(JSON.parse(raw))
      res.writeHead(fail ? 503 : 200); res.end('{}')
    })
    answering.listen(0, '127.0.0.1'); await once(answering, 'listening'); closers.push(() => new Promise(resolve => answering.close(resolve)))
    await ctx.apps.update(person('u1'), ctx.appId, { callbackUrl: `http://127.0.0.1:${answering.address().port}/cb` })
    await ctx.messages.send(ctx.space('u2'), { to: `app:${ctx.appId}`, body: '录屏', files: [big] })
    await expect.poll(async () => (await ctx.store.queuedEvents())[0]?.attempts).toBe(1)
    fail = false
    clock.at += 30 * 60_000
    // the queue keeps names and sizes only; each try makes its own addresses
    expect((await ctx.store.queuedEvents())[0].payload.files[0]).toEqual({ fileId: big, name: '录屏.mp4', size: 3 })
    clock.at += 31 * 60_000
    await ctx.callbacks.retryTick()
    await expect.poll(() => seen.length).toBe(2)
    expect(Date.parse(seen[1].files[0].expiresAt) - Date.parse(seen[0].files[0].expiresAt)).toBe(61 * 60_000)
    const got = await ctx.fetchFile(seen[1].files[0].url)
    expect(got.status).toBe(302)
    expect(got.headers.get('location')).toMatch(/^https:\/\/oss\.example\.test\//)
    // the first try's address ran out by now
    expect((await ctx.fetchFile(seen[0].files[0].url)).status).toBe(410)
  })

  it('只收自己传的文件；不能带搭子条目、卡片，不能派活；最多 10 个', async () => {
    const ctx = await setup()
    const theirs = ctx.world.put(1, 'u3', '别人的.pdf', 'PDF')
    await expect(ctx.messages.send(ctx.space('u2'), { to: `app:${ctx.appId}`, body: '偷一个', files: [theirs] })).rejects.toMatchObject({ statusCode: 404 })
    const mine = ctx.world.put(2, 'u2', '我的.pdf', 'PDF')
    await expect(ctx.messages.send(ctx.space('u2'), { to: `app:${ctx.appId}`, body: '条目', attach: ['viking://p/条目'] }, { scopeOf: () => ctx.space('u2') })).rejects.toMatchObject({ code: 'MESSAGE_APP_TEXT_ONLY' })
    await expect(ctx.messages.send(ctx.space('u2'), { to: `app:${ctx.appId}`, files: [mine], kind: 'task' })).rejects.toMatchObject({ code: 'MESSAGE_APP_TEXT_ONLY' })
    const many = Array.from({ length: 11 }, (_, i) => ctx.world.put(10 + i, 'u2', `f${i}.txt`, 'x'))
    await expect(ctx.messages.send(ctx.space('u2'), { to: `app:${ctx.appId}`, files: many })).rejects.toMatchObject({ code: 'MESSAGE_ATTACHMENTS_TOO_MANY' })
    await expect(ctx.messages.send(ctx.space('u2'), { to: `app:${ctx.appId}`, files: ['not-a-file-id'] })).rejects.toMatchObject({ statusCode: 400 })
    expect(ctx.remote.seen).toEqual([])
  })
})

describe('群里 @ 应用', () => {
  /** A group of 周一鸣 and 林小禾 with the app in it, and a second app in it too that nobody names. */
  async function inGroup(ctx) {
    const made = await ctx.groups.create(person('u1'), { name: '报销群', purpose: '', memberIds: ['u2'] })
    const gid = made.group?.id ?? made.id
    await ctx.apps.addToGroup(person('u1'), gid, ctx.appId)
    const quietServer = await appServer()
    const quiet = await ctx.apps.create(person('u1'), { name: '考勤助手', description: '' })
    await ctx.apps.update(person('u1'), quiet.app.id, { callbackUrl: quietServer.url })
    await ctx.apps.addToGroup(person('u1'), gid, quiet.app.id)
    const say = (who, input) => ctx.groups.send(person(who), gid, { kind: 'message', requestId: `r-${Math.random()}`, ...input }, 'human')
    return { gid, quiet, quietServer, say }
  }

  it('被 @ 的应用收到群编号、谁发的、正文、被 @ 的位置和附件；地址能取到文件；消息上记着 @ 了哪个应用', async () => {
    const ctx = await setup()
    const { gid, quietServer, say } = await inGroup(ctx)
    const file = ctx.world.put(1, 'u2', '团建发票.pdf', 'PDF 团建', { mime: 'application/pdf' })
    await ctx.groups.remember('u2', file)
    const sent = await say('u2', { body: '@报销助手 这张团建发票能报吗？🙂 @报销助手', mentionApps: [ctx.appId], attachments: [{ fileId: file }] })
    expect(sent.message.mentionApps).toEqual([{ id: ctx.appId, name: '报销助手' }])
    await expect.poll(() => ctx.remote.seen.length).toBe(1)
    const event = ctx.remote.seen[0].body
    expect(event).toMatchObject({ type: 'message.mention', appId: ctx.appId, groupId: gid, groupName: '报销群', messageId: sent.message.id, user: { id: 'u2', name: '林小禾' },
      text: '@报销助手 这张团建发票能报吗？🙂 @报销助手', attempt: 1 })
    // counted in characters: the emoji is one
    expect(event.mentionedAt).toEqual([{ offset: 0, length: 5 }, { offset: 18, length: 5 }])
    expect([...event.text].slice(18, 23).join('')).toBe('@报销助手')
    expect(event.files).toEqual([expect.objectContaining({ fileId: file, name: '团建发票.pdf', size: Buffer.byteLength('PDF 团建') })])
    const got = await ctx.fetchFile(event.files[0].url)
    expect(got.status).toBe(200)
    expect(Buffer.from(await got.arrayBuffer()).toString()).toBe('PDF 团建')
    // the other app in the group, not named, heard nothing
    expect(quietServer.seen).toEqual([])
    // the group sees who was named
    const detail = await ctx.groups.detail(person('u1'), gid, {}, 'human')
    expect(detail.messages.find(m => m.id === sent.message.id).mentionApps).toEqual([{ id: ctx.appId, name: '报销助手' }])
    // a reply to a message carries which one
    const reply = await say('u1', { body: '@报销助手 帮她查一下', mentionApps: [ctx.appId], replyToId: sent.message.id })
    await expect.poll(() => ctx.remote.seen.length).toBe(2)
    expect(ctx.remote.seen[1].body).toMatchObject({ messageId: reply.message.id, replyToId: sent.message.id, user: { id: 'u1' } })
    expect(ctx.remote.seen[1].body).not.toHaveProperty('files')
  })

  it('不 @ 不给：普通群消息、@所有人、@ 别人、点名应用以外的消息，应用一概收不到', async () => {
    const ctx = await setup()
    const { gid, quiet, quietServer, say } = await inGroup(ctx)
    await say('u2', { body: '今天的报销都交了吗' })
    await say('u2', { body: '@所有人 周五前交报销', mentions: ['all'] })
    await say('u2', { body: '@周一鸣 你那张批了吗', mentions: ['u1'] })
    // the name typed without picking the app is only words
    await say('u2', { body: '@报销助手 你在吗' })
    await say('u2', { body: '@考勤助手 我明天请假', mentionApps: [quiet.app.id] })
    await expect.poll(() => quietServer.seen.length).toBe(1)
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(ctx.remote.seen).toEqual([])
    expect(quietServer.seen[0].body).toMatchObject({ type: 'message.mention', text: '@考勤助手 我明天请假' })
    // the same request again is the message written before: nobody hears of it twice
    const requestId = 'once-only'
    await ctx.groups.send(person('u2'), gid, { kind: 'message', body: '@考勤助手 再说一次', mentionApps: [quiet.app.id], requestId }, 'human')
    await ctx.groups.send(person('u2'), gid, { kind: 'message', body: '@考勤助手 再说一次', mentionApps: [quiet.app.id], requestId }, 'human')
    await expect.poll(() => quietServer.seen.length).toBe(2)
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(quietServer.seen).toHaveLength(2)
  })

  it('不在群里的应用、没设回调地址的、停用的、乱填的编号：都 @ 不了，消息不发出去；不在群里的人发不了', async () => {
    const ctx = await setup()
    const { gid, say } = await inGroup(ctx)
    const outside = await ctx.apps.create(person('u1'), { name: '外面的应用', description: '' })
    await ctx.apps.update(person('u1'), outside.app.id, { callbackUrl: ctx.remote.url })
    const before = (await ctx.groups.detail(person('u1'), gid, {}, 'human')).messages.length
    await expect(say('u2', { body: '@外面的应用 你好', mentionApps: [outside.app.id] })).rejects.toMatchObject({ statusCode: 400, code: 'GROUP_APP_NOT_IN_GROUP' })
    // an id nobody has reads the same: nothing is told of apps the sender cannot see
    await expect(say('u2', { body: '@谁', mentionApps: ['zya_0000000000000000'] })).rejects.toMatchObject({ statusCode: 400, code: 'GROUP_APP_NOT_IN_GROUP', i18nKey: 'apps.error.GROUP_APP_NOT_IN_GROUP' })
    await expect(say('u2', { body: '@x', mentionApps: ['not-an-app'] })).rejects.toMatchObject({ statusCode: 400 })
    await expect(say('u2', { body: '@x', mentionApps: 'zya_0000000000000000' })).rejects.toMatchObject({ statusCode: 400 })
    const deaf = await ctx.apps.create(person('u1'), { name: '只发通知', description: '' })
    await ctx.apps.addToGroup(person('u1'), gid, deaf.app.id)
    await expect(say('u2', { body: '@只发通知 你好', mentionApps: [deaf.app.id] })).rejects.toMatchObject({ code: 'GROUP_APP_NO_CALLBACK' })
    await ctx.apps.disable(person('u1'), ctx.appId, {})
    await expect(say('u2', { body: '@报销助手 你好', mentionApps: [ctx.appId] })).rejects.toMatchObject({ code: 'GROUP_APP_NOT_IN_GROUP' })
    await ctx.apps.enable(person('u1'), ctx.appId)
    await ctx.apps.removeFromGroup(person('u1'), gid, ctx.appId)
    await expect(say('u2', { body: '@报销助手 你好', mentionApps: [ctx.appId] })).rejects.toMatchObject({ code: 'GROUP_APP_NOT_IN_GROUP' })
    expect((await ctx.groups.detail(person('u1'), gid, {}, 'human')).messages.length).toBe(before)
    await expect(ctx.groups.send(person('u3'), gid, { kind: 'message', body: '@报销助手', mentionApps: [ctx.appId], requestId: 'outsider' }, 'human')).rejects.toMatchObject({ statusCode: 404 })
    expect(ctx.remote.seen).toEqual([])
    // the panel is told which apps of the group can be named
    const listed = await ctx.apps.groupApps(person('u2'), gid)
    expect(listed.apps.map(app => [app.name, app.listens])).toEqual([['考勤助手', true], ['只发通知', false]])
  })

  it('附件只给被 @ 的应用：撤回了、应用移出群了、没 @ 它的消息，都取不到', async () => {
    const ctx = await setup()
    const { gid, quiet, say } = await inGroup(ctx)
    const file = ctx.world.put(1, 'u2', '发票.pdf', 'PDF')
    await ctx.groups.remember('u2', file)
    const named = await say('u2', { body: '@报销助手 发票', mentionApps: [ctx.appId], attachments: [{ fileId: file }] })
    const other = await say('u2', { body: '@考勤助手 同一张', mentionApps: [quiet.app.id], attachments: [{ fileId: file }] })
    const plain = await say('u2', { body: '不点名', attachments: [{ fileId: file }] })
    const link = (messageId, appId = ctx.appId) => ctx.apps.fileLink(appId, messageId, file, new Date(Date.now() + 60_000))
    expect((await ctx.fetchFile(await link(named.message.id))).status).toBe(200)
    expect((await ctx.fetchFile(await link(other.message.id))).status).toBe(404)
    expect((await ctx.fetchFile(await link(plain.message.id))).status).toBe(404)
    // a fresh address with the token: only for its own
    expect((await ctx.call('GET', `/v1/messages/${named.message.id}/files/${file}`)).status).toBe(200)
    expect((await ctx.call('GET', `/v1/messages/${plain.message.id}/files/${file}`)).status).toBe(404)
    await ctx.apps.removeFromGroup(person('u1'), gid, ctx.appId)
    expect((await ctx.fetchFile(await link(named.message.id))).status).toBe(404)
    await ctx.apps.addToGroup(person('u1'), gid, ctx.appId)
    expect((await ctx.fetchFile(await link(named.message.id))).status).toBe(200)
    await ctx.groups.mutate(person('u2'), gid, named.message.id, 'recall', {}, 'human')
    expect((await ctx.fetchFile(await link(named.message.id))).status).toBe(404)
  })
})
describe('补送前再问一遍消息还在不在', () => {
  it('回复被删了、群消息撤回了、应用移出群了：不再补送，记一行原因；还在的照常补送', async () => {
    const clock = { at: Date.now() }
    const ctx = await setup({ now: () => new Date(clock.at) })
    let up = false
    const seen = []
    const answering = createServer(async (req, res) => { let raw = ''; for await (const chunk of req) raw += chunk; seen.push(JSON.parse(raw)); res.writeHead(up ? 200 : 503); res.end('{}') })
    answering.listen(0, '127.0.0.1'); await once(answering, 'listening'); closers.push(() => new Promise(resolve => answering.close(resolve)))
    await ctx.apps.update(person('u1'), ctx.appId, { callbackUrl: `http://127.0.0.1:${answering.address().port}/cb` })
    const made = await ctx.groups.create(person('u1'), { name: '报销群', purpose: '', memberIds: ['u2'] })
    const gid = made.group?.id ?? made.id
    await ctx.apps.addToGroup(person('u1'), gid, ctx.appId)
    const say = (body, requestId) => ctx.groups.send(person('u2'), gid, { kind: 'message', body, mentionApps: [ctx.appId], requestId }, 'human')
    const deleted = await ctx.messages.send(ctx.space('u2'), { to: `app:${ctx.appId}`, body: '发错了' })
    const kept = await ctx.messages.send(ctx.space('u2'), { to: `app:${ctx.appId}`, body: '这句留着' })
    const recalled = await say('@报销助手 撤回这句', 'g1')
    const stays = await say('@报销助手 这句留着', 'g2')
    await expect.poll(async () => (await ctx.store.queuedEvents()).filter(row => row.attempts === 1).length).toBe(4)
    await ctx.messages.remove(person('u2'), deleted.id)
    await ctx.groups.mutate(person('u2'), gid, recalled.message.id, 'recall', {}, 'human')
    up = true
    clock.at += 61_000
    expect(await ctx.callbacks.retryTick()).toMatchObject({ claimed: 4, sent: 2, stopped: 2 })
    expect(seen.slice(4).map(event => event.messageId).sort()).toEqual([kept.id, stays.message.id].sort())
    const stopped = (await ctx.callbacks.list(ctx.appId, undefined, { locale: 'zh-CN' })).filter(row => row.error === '消息已删除、撤回或应用已移出群，不再补送')
    expect(stopped.map(row => row.messageId).sort()).toEqual([deleted.id, recalled.message.id].sort())
    expect(stopped.every(row => row.final && row.attempt === 2)).toBe(true)
    // the app left the group while a mention waited
    up = false
    const late = await say('@报销助手 再来一句', 'g3')
    await expect.poll(async () => (await ctx.store.queuedEvents())[0]?.attempts).toBe(1)
    await ctx.apps.removeFromGroup(person('u1'), gid, ctx.appId)
    up = true
    clock.at += 61_000
    expect(await ctx.callbacks.retryTick()).toMatchObject({ stopped: 1, sent: 0 })
    expect((await ctx.callbacks.list(ctx.appId))[0]).toMatchObject({ messageId: late.message.id, final: true })
  })
})