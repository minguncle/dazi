// @vitest-environment node
import express from 'express'
import { afterEach, describe, expect, it } from 'vitest'
import { createApps, createMemoryAppStore, registerAppApiRoutes, registerAppPanelRoutes } from '../server/apps.mjs'

const users = [{ id: 'u1', name: '李四', isAdmin: false }, { id: 'u2', name: '管理员', isAdmin: true }, { id: 'u3', name: '王五', isAdmin: false }]
const as = id => users.find(user => user.id === id)
const image = (type = 'png', size = 4) => {
  const bytes = Buffer.alloc(size)
  if (type === 'png') Buffer.from('89504e47', 'hex').copy(bytes)
  if (type === 'jpeg') Buffer.from('ffd8ff', 'hex').copy(bytes)
  if (type === 'webp') { Buffer.from('RIFF').copy(bytes); Buffer.from('WEBP').copy(bytes, 8) }
  return `data:image/${type};base64,${bytes.toString('base64')}`
}

function setup({ now = () => new Date('2026-11-28T00:00:00Z'), groupAccess = async () => ({ id: 'g1', name: '测试群', kind: 'topic' }) } = {}) {
  const logs = [], store = createMemoryAppStore({ now }), apps = createApps({ store, now, identity: { listUsers: async ({ q }) => users.filter(user => user.name === q) }, getKey: async () => Buffer.alloc(32, 7), getSigningSecret: async () => 'test-signing-secret', groupAccess, publicBase: () => '/api/ov-platform', log: value => logs.push(value) })
  return { apps, store, logs }
}

describe('应用与机器人', () => {
  it('创建校验、同名和数量限制', async () => {
    const { apps } = setup(), me = as('u1')
    for (const name of ['', 'a'.repeat(41), '\u0001x', '搭伙', '李四']) await expect(apps.create(me, { name, description: '' })).rejects.toMatchObject({ statusCode: 400 })
    const first = await apps.create(me, { name: '重复', description: '' })
    await expect(apps.create(me, { name: '重复', description: '' })).rejects.toMatchObject({ code: 'APP_NAME_CONFLICT' })
    await apps.disable(me, first.app.id, {})
    await expect(apps.create(me, { name: '重复', description: '' })).resolves.toHaveProperty('app')
    for (let i = 2; i < 20; i++) await apps.create(me, { name: `应用${i}`, description: '' })
    await expect(apps.create(me, { name: '第二十一', description: '' })).rejects.toMatchObject({ code: 'APP_LIMIT' })
  })

  it('同名应用和同群机器人并发创建只有一个成功，停用后可以复用名称', async () => {
    const { apps } = setup(), me = as('u1')
    const appResults = await Promise.allSettled([
      apps.create(me, { name: '并发应用', description: '' }),
      apps.create(me, { name: '并发应用', description: '' }),
    ])
    expect(appResults.filter(result => result.status === 'fulfilled')).toHaveLength(1)
    expect(appResults.filter(result => result.status === 'rejected')).toEqual([expect.objectContaining({ reason: expect.objectContaining({ code: 'APP_NAME_CONFLICT' }) })])
    const app = appResults.find(result => result.status === 'fulfilled').value
    await apps.disable(me, app.app.id, {})
    await expect(apps.create(me, { name: '并发应用', description: '' })).resolves.toHaveProperty('app')
    const botResults = await Promise.allSettled([
      apps.createBot(me, 'g1', { name: '并发机器人' }),
      apps.createBot(me, 'g1', { name: '并发机器人' }),
    ])
    expect(botResults.filter(result => result.status === 'fulfilled')).toHaveLength(1)
    expect(botResults.filter(result => result.status === 'rejected')).toEqual([expect.objectContaining({ reason: expect.objectContaining({ code: 'APP_NAME_CONFLICT' }) })])
  })

  it('视图和日志不携带凭证材料', async () => {
    const { apps, logs } = setup(), result = await apps.create(as('u1'), { name: '安全应用', description: '描述' })
    const texts = JSON.stringify([result.app, await apps.list(as('u1')), await apps.get(as('u1'), result.app.id), logs])
    const publicResult = await apps.get(as('u3'), result.app.id)
    expect(publicResult.app).not.toHaveProperty('status')
    expect(texts).not.toContain(result.appSecret)
    expect(texts).not.toContain('secretHash')
    expect(texts).not.toContain('$secret')
  })

  it('密钥轮换、令牌 epoch 与过期', async () => {
    let clock = new Date('2026-11-28T00:00:00Z'), now = () => clock
    const { apps } = setup({ now }), created = await apps.create(as('u1'), { name: '令牌应用', description: '' })
    const oldToken = await apps.issueToken({ appId: created.app.id, appSecret: created.appSecret })
    expect(await apps.verifyToken(oldToken.token)).toMatchObject({ id: created.app.id })
    const rotated = await apps.rotate(as('u1'), created.app.id)
    expect(await apps.issueToken({ appId: created.app.id, appSecret: created.appSecret })).toHaveProperty('token')
    clock = new Date(clock.getTime() + 25 * 60 * 60 * 1000)
    await expect(apps.issueToken({ appId: created.app.id, appSecret: created.appSecret })).rejects.toMatchObject({ statusCode: 401 })
    await apps.rotate(as('u1'), created.app.id, { revokeNow: true })
    await expect(apps.verifyToken(oldToken.token)).rejects.toMatchObject({ statusCode: 401 })
    await expect(apps.issueToken({ appId: created.app.id, appSecret: rotated.appSecret })).rejects.toMatchObject({ statusCode: 401 })
  })

  it('令牌换取一分钟内限流，签名机器人拒绝错误签名和过期时间', async () => {
    const { apps } = setup(), created = await apps.create(as('u1'), { name: '限流应用', description: '' })
    for (let i = 0; i < 30; i++) await apps.issueToken({ appId: created.app.id, appSecret: created.appSecret })
    await expect(apps.issueToken({ appId: created.app.id, appSecret: created.appSecret })).rejects.toMatchObject({ statusCode: 429 })
    const bot = await apps.createBot(as('u1'), 'g1', { name: '签名机器人', signing: true }), address = await apps.botAddress(as('u1'), bot.bot.id)
    const key = address.url.split('/').at(-1), timestamp = Math.floor(new Date('2026-11-28T00:00:00Z').getTime() / 1000)
    await expect(apps.verifyBot(bot.bot.id, key, { timestamp, sign: 'wrong' })).rejects.toMatchObject({ statusCode: 401 })
    await expect(apps.verifyBot(bot.bot.id, key, { timestamp: timestamp - 3601, sign: 'wrong' })).rejects.toMatchObject({ statusCode: 401 })
  })

  it('停用启用、头像、群和机器人', async () => {
    const { apps } = setup(), owner = as('u1'), admin = as('u2'), other = as('u3'), created = await apps.create(owner, { name: '群应用', description: '' })
    await expect(apps.secret(other, created.app.id)).rejects.toMatchObject({ statusCode: 403 })
    await apps.disable(admin, created.app.id, { reason: '维护' })
    const held = await apps.get(owner, created.app.id)
    expect(await apps.disable(owner, created.app.id, { reason: 'owner' })).toEqual(held)
    expect(held.app.disabledByAdmin).toBe(true)
    await expect(apps.enable(owner, created.app.id)).rejects.toMatchObject({ statusCode: 403 })
    await expect(apps.issueToken({ appId: created.app.id, appSecret: created.appSecret })).rejects.toMatchObject({ code: 'APP_DISABLED' })
    await apps.enable(admin, created.app.id)
    await apps.setAvatar(owner, created.app.id, image())
    expect((await apps.picture(created.app.id)).mime).toBe('image/png')
    await expect(apps.setAvatar(owner, created.app.id, 'data:image/gif;base64,AAAA')).rejects.toMatchObject({ statusCode: 400 })
    await expect(apps.setAvatar(owner, created.app.id, image('png', 150 * 1024 + 1))).rejects.toMatchObject({ statusCode: 400 })
    await expect(apps.addToGroup(other, 'g1', created.app.id)).resolves.toEqual({ added: true })
    await expect(apps.groupApps(owner, 'g1')).resolves.toMatchObject({ apps: [expect.objectContaining({ id: created.app.id })] })
    const bot = await apps.createBot(other, 'g1', { name: '机器人', signing: true })
    expect(bot.signSecret).toBeTruthy()
    const address = await apps.botAddress(owner, bot.bot.id)
    const timestamp = Math.floor(new Date('2026-11-28T00:00:00Z').getTime() / 1000)
    const signature = (await import('node:crypto')).createHmac('sha256', `${timestamp}\n${bot.signSecret}`).update('').digest('base64')
    expect(await apps.verifyBot(bot.bot.id, address.url.split('/').at(-1), { timestamp, sign: signature })).toMatchObject({ id: bot.bot.id })
    await apps.rotateBot(owner, bot.bot.id)
    await expect(apps.verifyBot(bot.bot.id, address.url.split('/').at(-1))).rejects.toMatchObject({ statusCode: 401 })
  })

  it('发送幂等分页与免打扰', async () => {
    const { apps } = setup(), owner = as('u1'), created = await apps.create(owner, { name: '发送应用', description: '' })
    await apps.recordSend({ senderId: `app:${created.app.id}`, requestId: 'r1', kind: 'message', targets: ['u3'], summary: '一', messageCount: 1, status: 'sent' })
    await apps.recordSend({ senderId: `app:${created.app.id}`, requestId: 'r1', kind: 'message', targets: ['u3'], summary: '二', messageCount: 1, status: 'sent' })
    expect((await apps.sends(owner, created.app.id)).sends).toHaveLength(1)
    expect(await apps.mute(owner, `app:${created.app.id}`, true)).toEqual({ senderId: `app:${created.app.id}`, muted: true })
    expect((await apps.mutes(owner)).mutes).toHaveLength(1)
    await apps.mute(owner, `app:${created.app.id}`, false)
    await expect(apps.mute(owner, 'app:zya_bad', true)).rejects.toMatchObject({ statusCode: 404 })
  })
})

describe('应用路由', () => {
  let server
  afterEach(() => server?.close())
  it('面板鉴权、严格字段和程序令牌路由', async () => {
    const { apps } = setup(), app = express()
    app.use(express.json())
    const viewer = async req => { if (req.headers.authorization !== 'Bearer panel') throw Object.assign(new Error('未登录'), { statusCode: 401, code: 'APP_UNAUTHORIZED' }); return as('u1') }
    registerAppPanelRoutes(app, '/panel', apps, viewer)
    registerAppApiRoutes(app, { apps, base: '/program' })
    server = await new Promise(resolve => { const value = app.listen(0, () => resolve(value)) })
    const url = `http://127.0.0.1:${server.address().port}`
    let response = await fetch(url + '/panel/apps', { method: 'POST', headers: { authorization: 'Bearer panel', 'content-type': 'application/json' }, body: JSON.stringify({ name: '路由应用', description: '', extra: true }) })
    expect(response.status).toBe(400)
    // The panel's refusal in the language the page asks in; the code it has always had stays.
    expect(await response.json()).toEqual({ error: "The request body has fields that aren't allowed.", code: 'APP_BAD_REQUEST' })
    response = await fetch(url + '/panel/apps', { method: 'POST', headers: { authorization: 'Bearer panel', 'content-type': 'application/json', 'accept-language': 'zh-CN' }, body: JSON.stringify({ name: '', description: '' }) })
    expect(await response.json()).toEqual({ error: '应用名称无效', code: 'APP_ERROR' })
    response = await fetch(url + '/panel/apps', { method: 'POST', headers: { authorization: 'Bearer panel', 'content-type': 'application/json', 'accept-language': 'en' }, body: JSON.stringify({ name: '搭伙', description: '' }) })
    expect(await response.json()).toEqual({ error: '“Potluck” is a name the system keeps for itself. Please choose another.', code: 'APP_NAME_RESERVED' })
    response = await fetch(url + '/panel/apps', { method: 'POST', headers: { authorization: 'Bearer panel', 'content-type': 'application/json' }, body: JSON.stringify({ name: '路由应用', description: '' }) })
    expect(response.status).toBe(201)
    const created = await response.json()
    await apps.setAvatar(as('u1'), created.app.id, image())
    response = await fetch(url + `/panel/avatars/app/${created.app.id}`)
    expect(response.status).toBe(200)
    response = await fetch(url + '/panel/apps', { method: 'GET' })
    expect(response.status).toBe(401)
    response = await fetch(url + '/program/v1/token', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ appId: created.app.id, appSecret: created.appSecret }) })
    expect(response.status).toBe(200)
  })
})
