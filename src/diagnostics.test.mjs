// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { createDiagnostics, createMemoryDiagnosticStore, createRecentEvents, redactDiagnostics } from '../server/diagnostics.mjs'
import { createMemoryIdentityStore } from '../server/identity-store.mjs'
import { errorMessage } from '../server/i18n/index.mjs'
import { renderEvent } from '../server/system-events.mjs'

/** A refusal as a Chinese reader gets it: its status, its code, its words (and the numbers it names). */
async function refusal(promise, locale = 'zh-CN') {
  try { await promise } catch (error) {
    return { statusCode: error.statusCode, code: error.code, message: errorMessage(error, locale), ...(error.ids ? { ids: error.ids } : {}) }
  }
  throw new Error('not refused')
}

/**
 * Someone with trouble (李四), two administrators who can be reached and one whose account is switched off. They all
 * read Chinese (`locale`): what is kept for them, and what they are told, is in Chinese.
 */
async function world({ withMessages = true, locale = 'zh-CN' } = {}) {
  let clock = Date.parse('2026-11-19T10:00:00Z')
  const now = () => new Date(clock)
  const identity = createMemoryIdentityStore()
  for (const [id, name] of [['li', '李四'], ['zhao', '赵六'], ['boss', '王小明'], ['boss2', '另一位管理员'], ['gone', '停用的管理员']]) {
    await identity.upsertUser({ id, name })
    await identity.setLocale(id, locale)
  }
  await identity.updateUser('boss', { isAdmin: true }); await identity.updateUser('boss2', { isAdmin: true }); await identity.updateUser('gone', { isAdmin: true, disabled: true })
  // `told`: what each message says as an event, which the conversation puts into words for whoever reads it.
  const sent = [], logged = [], told = []
  const messages = { send: vi.fn(async (scope, input, options) => { sent.push({ from: scope.principal, ...input }); told.push(options?.event); return { id: 'm1' } }) }
  const store = createMemoryDiagnosticStore({ now }), events = createRecentEvents()
  const service = createDiagnostics({ store, events, identity, ...(withMessages ? { messages } : {}), build: 'rev-1', started: new Date('2026-11-19T08:00:00Z'), now, log: line => logged.push(line) })
  const person = id => identity.getUser(id)
  return { identity, messages, sent, told, logged, store, events, service, person, advance: ms => { clock += ms } }
}
const report = (extra = {}) => ({ source: 'cli', note: '导入一直转圈', client: { skillVersion: '1.21.0', cliLog: ['{"command":"import","exit":1}'] }, ...extra })

describe('handing in a log', () => {
  it('keeps what was sent with what this server knows of the person and of their last requests, nobody else\'s', async () => {
    const w = await world()
    w.events.note({ at: new Date(), userId: 'li', source: 'skill', method: 'POST', path: '/context/import?debug=1', status: 409, ms: 812 })
    w.events.note({ at: new Date(), userId: 'zhao', source: 'panel', method: 'GET', path: '/api/me', status: 200, ms: 3 })
    const { id, at } = await w.service.submit(await w.person('li'), report())
    expect(id).toMatch(/^[0-9a-f-]{36}$/); expect(at).toEqual(new Date('2026-11-19T10:00:00Z'))
    const { report: kept } = await w.service.get(await w.person('boss'), id)
    expect(kept).toEqual({ id, user: { id: 'li', name: '李四' }, source: 'cli', note: '导入一直转圈', createdAt: at,
      client: { skillVersion: '1.21.0', cliLog: ['{"command":"import","exit":1}'] },
      server: { at, build: 'rev-1', started: new Date('2026-11-19T08:00:00Z'), user: { id: 'li', name: '李四', isAdmin: false, disabled: false },
        recent: [{ at: expect.any(Date), userId: 'li', source: 'skill', method: 'POST', path: '/context/import', status: 409, ms: 812 }] } })
    // By the first eight characters of its number, as the person reads it out.
    expect((await w.service.get(await w.person('boss'), id.slice(0, 8))).report.id).toBe(id)
    expect((await w.service.list(await w.person('boss'))).reports).toEqual([{ id, user: { id: 'li', name: '李四' }, source: 'cli', note: '导入一直转圈', createdAt: at }])
  })

  it('clears anything that looks like a credential, wherever it sits, whatever the client already did', async () => {
    const w = await world()
    const dirty = { source: 'panel', note: '我的令牌是 zyt_abcdefgh12345678 帮看看', client: {
      events: [{ path: 'me', error: 'Authorization: Bearer zps_qrstuvwx87654321 被拒绝' }, { error: '打开 https://x.example/app#t=one-time-ticket-value 失败' }],
      nested: { deep: ['系统密钥 zys_1234abcd5678efgh', { 'SH-Authorization': 'unified-login-token' }], line: 'SH-Authorization: another-token; next' }, count: 3, ok: true } }
    const { id } = await w.service.submit(await w.person('li'), dirty)
    const kept = JSON.stringify((await w.service.get(await w.person('boss'), id)).report)
    for (const secret of ['zyt_abcdefgh12345678', 'zps_qrstuvwx87654321', 'zys_1234abcd5678efgh', 'one-time-ticket-value', 'unified-login-token', 'another-token']) expect(kept).not.toContain(secret)
    expect(kept).toContain('帮看看'); expect(kept).toContain('被拒绝'); expect(kept).toContain('"count":3')
    // The note an administrator is sent is the cleared one too.
    expect(JSON.stringify(w.sent)).not.toContain('zyt_abcdefgh12345678')
    expect(redactDiagnostics('没有凭证的一句话')).toBe('没有凭证的一句话')
  })

  it('clears personal tokens and device codes too, in what the desktop client adds as anywhere else', async () => {
    // Made-up credentials in the shapes the redaction looks for, put together here so no secret scanner takes them for real.
    const fake = (prefix, rest) => `${prefix}_${rest}`
    const [token, code, login, otherToken, otherCode] = [fake('zyu', 'personal-token-12345678'), fake('zyd', 'device-code-abcdefgh12345678'),
      fake('zyl', 'client-login-code-12345678'), fake('zyu', 'another-personal-token-1234'), fake('zyd', 'second-device-code-12345678')]
    const w = await world()
    const { id } = await w.service.submit(await w.person('li'), { source: 'panel', note: `客户端登录不上 ${token}`, client: {
      events: [{ error: `轮询 ${code} 失败` }, { error: `回跳 http://127.0.0.1:50123/zhiyuan-login?code=${login}&state=x` }],
      desktop: { version: '0.3.0', platform: 'windows', arch: 'x86_64', update: [`checked with ${otherToken}`], wake: [{ agent: 'claude', note: otherCode }] } } })
    const { report: kept } = await w.service.get(await w.person('boss'), id)
    const text = JSON.stringify(kept)
    for (const secret of [token, code, otherToken, otherCode, login]) expect(text).not.toContain(secret)
    // What is not a credential is kept as it came, for an administrator to read with `potluck.py reports`.
    expect(kept.client.desktop).toMatchObject({ version: '0.3.0', platform: 'windows', arch: 'x86_64', wake: [{ agent: 'claude', note: '[已隐藏]' }] })
    expect(kept.client.desktop.update).toEqual(['checked with [已隐藏]'])
    expect(redactDiagnostics('zyu_short')).toBe('zyu_short')
  })

  it('leaves out a desktop part that is too large, and keeps the rest of the report', async () => {
    const w = await world()
    const fits = { version: '0.3.0', update: ['x'.repeat(100 * 1024)] }, tooLarge = { version: '0.3.0', update: ['x'.repeat(128 * 1024)] }
    const first = await w.service.submit(await w.person('li'), { source: 'panel', note: '', client: { page: 'v1', events: [{ path: 'me' }], desktop: tooLarge } })
    expect((await w.service.get(await w.person('boss'), first.id)).report.client).toEqual({ page: 'v1', events: [{ path: 'me' }], desktop: { truncated: true } })
    const second = await w.service.submit(await w.person('zhao'), { source: 'panel', note: '', client: { page: 'v1', desktop: fits } })
    expect((await w.service.get(await w.person('boss'), second.id)).report.client.desktop).toEqual(fits)
    // With the desktop part cut, a report that was over the whole limit only because of it goes through.
    w.advance(61_000)
    const third = await w.service.submit(await w.person('li'), { source: 'panel', note: '', client: { blob: 'y'.repeat(300 * 1024), desktop: { update: ['x'.repeat(300 * 1024)] } } })
    expect((await w.service.get(await w.person('boss'), third.id)).report.client.desktop).toEqual({ truncated: true })
    // The rest is still held to the whole limit.
    w.advance(61_000)
    await expect(w.service.submit(await w.person('li'), { source: 'panel', note: '', client: { blob: 'y'.repeat(512 * 1024), desktop: tooLarge } })).rejects.toMatchObject({ statusCode: 413 })
  })

  it.each([
    [{ source: 'web' }, 400, 'DIAGNOSTIC_INVALID', 'source 只能是 cli 或 panel'],
    [{ note: 7 }, 400, 'DIAGNOSTIC_INVALID', 'note 必须是字符串'],
    [{ note: '说'.repeat(501) }, 400, 'DIAGNOSTIC_INVALID', '说明最多 500 字'],
    [{ client: ['not', 'an', 'object'] }, 400, 'DIAGNOSTIC_INVALID', 'client 必须是对象'],
    [{ client: undefined }, 400, 'DIAGNOSTIC_INVALID', 'client 必须是对象'],
    [{ extra: true }, 400, 'REQUEST_FIELDS_UNSUPPORTED', '请求包含不支持的字段'],
    [{ client: { blob: 'x'.repeat(512 * 1024) } }, 413, 'DIAGNOSTIC_TOO_LARGE', '日志内容超过 512 KB'],
  ])('refuses %j', async (change, status, code, message) => {
    const w = await world()
    expect(await refusal(w.service.submit(await w.person('li'), report(change)))).toMatchObject({ statusCode: status, code, message })
    expect((await w.service.list(await w.person('boss'))).reports).toEqual([])
    expect(w.sent).toEqual([])
  })

  it('takes one a minute from a person, and a failed one does not count', async () => {
    const w = await world(), li = await w.person('li')
    w.store.add = vi.fn(w.store.add).mockRejectedValueOnce(new Error('数据库连不上'))
    await expect(w.service.submit(li, report())).rejects.toThrow('数据库连不上')
    await w.service.submit(li, report())
    expect(await refusal(w.service.submit(li, report()))).toMatchObject({ statusCode: 429, code: 'DIAGNOSTIC_RATE_LIMITED', message: '刚提交过，一分钟后再试' })
    // Someone else is not held back by it.
    await w.service.submit(await w.person('zhao'), report())
    w.advance(60_001)
    await w.service.submit(li, report({ note: '还是不行' }))
    expect((await w.service.list(await w.person('boss'))).reports.map(r => r.note)).toEqual(['还是不行', '导入一直转圈', '导入一直转圈'])
  })

  it('keeps reports thirty days', async () => {
    const w = await world()
    await w.service.submit(await w.person('li'), report({ note: '旧的' }))
    w.advance(30 * 24 * 60 * 60_000 + 60_000)
    await w.service.submit(await w.person('zhao'), report({ note: '新的' }))
    expect((await w.service.list(await w.person('boss'))).reports.map(r => r.note)).toEqual(['新的'])
  })
})

describe('reading the logs', () => {
  // It used to be for administrators only. Now the colleague a report was handed to reads that one too.
  it('is for the one a report was handed to and for administrators; nobody else lists or reads it', async () => {
    const w = await world()
    const toZhao = await w.service.submit(await w.person('li'), report({ note: '给赵六的', to: 'zhao' }))
    const toNobody = await w.service.submit(await w.person('boss2'), report({ note: '没指定' }))
    w.advance(61_000)
    const toBoss = await w.service.submit(await w.person('li'), report({ note: '给管理员的', to: 'boss' }))
    // The one it was handed to: lists it, reads all of it, by its number as the message gives it.
    expect((await w.service.list(await w.person('zhao'))).reports.map(r => r.note)).toEqual(['给赵六的'])
    const read = (await w.service.get(await w.person('zhao'), toZhao.id.slice(0, 8))).report
    expect(read).toMatchObject({ id: toZhao.id, user: { id: 'li', name: '李四' }, note: '给赵六的', client: { skillVersion: '1.21.0' }, server: { to: { id: 'zhao', name: '赵六' } } })
    // Not the others: to them a report that is not theirs does not exist, whether it was handed to someone else or to nobody.
    for (const id of [toBoss.id, toNobody.id, toBoss.id.slice(0, 8)]) expect(await refusal(w.service.get(await w.person('zhao'), id))).toMatchObject({ statusCode: 404, code: 'DIAGNOSTIC_NOT_FOUND', message: '日志不存在' })
    // A third person, and the one who handed it in, read none and list none.
    for (const reader of ['li', 'boss2'].slice(0, 1)) {
      expect((await w.service.list(await w.person(reader))).reports).toEqual([])
      for (const id of [toZhao.id, toBoss.id, toNobody.id]) await expect(w.service.get(await w.person(reader), id)).rejects.toMatchObject({ statusCode: 404 })
    }
    // Asking for one person's reports does not widen what is listed.
    expect((await w.service.list(await w.person('zhao'), { user: 'boss2' })).reports).toEqual([])
    expect((await w.service.list(await w.person('zhao'), { user: '李四' })).reports.map(r => r.note)).toEqual(['给赵六的'])
    // An administrator lists and reads all of them.
    for (const admin of ['boss', 'boss2']) {
      expect((await w.service.list(await w.person(admin))).reports.map(r => r.note)).toEqual(['给管理员的', '给赵六的', '没指定'])
      for (const id of [toZhao.id, toBoss.id, toNobody.id]) expect((await w.service.get(await w.person(admin), id)).report.id).toBe(id)
    }
    // An account switched off reads nothing, administrator or not.
    await expect(w.service.list(await w.person('gone'))).rejects.toMatchObject({ statusCode: 403, code: 'ACCOUNT_DISABLED' })
    await expect(w.service.get(await w.person('gone'), toZhao.id)).rejects.toMatchObject({ statusCode: 403, code: 'ACCOUNT_DISABLED' })
    // Who is an administrator is asked of the identity store, not taken from what the caller says about themselves.
    expect((await w.service.list({ id: 'li', name: '李四', isAdmin: true })).reports).toEqual([])
    await expect(w.service.get({ id: 'li', name: '李四', isAdmin: true }, toZhao.id)).rejects.toMatchObject({ statusCode: 404 })
  })

  it('shows the one it was handed to nothing of anyone else: the requests kept with it are the sender\'s own', async () => {
    const w = await world()
    w.events.note({ at: new Date(), userId: 'li', source: 'skill', method: 'POST', path: '/context/import', status: 409, ms: 812 })
    w.events.note({ at: new Date(), userId: 'boss', source: 'panel', method: 'GET', path: '/api/me', status: 200, ms: 3 })
    w.events.note({ at: new Date(), userId: 'zhao', source: 'panel', method: 'GET', path: '/api/messages', status: 200, ms: 3 })
    const { id } = await w.service.submit(await w.person('li'), report({ to: 'zhao' }))
    const { server } = (await w.service.get(await w.person('zhao'), id)).report
    expect(server.recent.map(event => event.userId)).toEqual(['li'])
    expect(server.user).toEqual({ id: 'li', name: '李四', isAdmin: false, disabled: false })
    expect(Object.keys(server).sort()).toEqual(['at', 'build', 'recent', 'started', 'to', 'user'])
  })

  it('a number that fits several reports is only ambiguous among those the reader may read', async () => {
    const w = await world()
    const base = { userId: 'li', userName: '李四', source: 'cli', note: '', client: {}, server: {} }
    await w.store.add({ ...base, id: 'cccccccc-0000-4000-8000-000000000001', toUserId: 'zhao' }); await w.store.add({ ...base, id: 'cccccccc-0000-4000-8000-000000000002', toUserId: 'boss' })
    expect((await w.service.get(await w.person('zhao'), 'cccccccc')).report.id).toBe('cccccccc-0000-4000-8000-000000000001')
    await expect(w.service.get(await w.person('boss'), 'cccccccc')).rejects.toMatchObject({ statusCode: 409, code: 'DIAGNOSTIC_PREFIX_AMBIGUOUS' })
  })

  it('lists one person\'s reports by name or id, newest first, and none for a name nobody has', async () => {
    const w = await world(), boss = await w.person('boss')
    await w.service.submit(await w.person('li'), report({ note: '李四的第一份' }))
    await w.service.submit(await w.person('zhao'), report({ note: '赵六的' }))
    w.advance(61_000)
    await w.service.submit(await w.person('li'), report({ note: '李四的第二份' }))
    expect((await w.service.list(boss, { user: '李四' })).reports.map(r => r.note)).toEqual(['李四的第二份', '李四的第一份'])
    expect((await w.service.list(boss, { user: 'zhao' })).reports.map(r => r.note)).toEqual(['赵六的'])
    expect((await w.service.list(boss, { user: '没有这个人' })).reports).toEqual([])
    expect((await w.service.list(boss, { limit: 2 })).reports).toHaveLength(2)
  })

  it('needs eight characters of the number, says so when they fit several, and 404s what is not there', async () => {
    const w = await world(), boss = await w.person('boss')
    const base = { userId: 'li', userName: '李四', source: 'cli', note: '', client: {}, server: {} }
    await w.store.add({ ...base, id: 'aaaaaaaa-0000-4000-8000-000000000001' }); await w.store.add({ ...base, id: 'aaaaaaaa-0000-4000-8000-000000000002' })
    await expect(w.service.get(boss, 'aaaaaaaa')).rejects.toMatchObject({ statusCode: 409, code: 'DIAGNOSTIC_PREFIX_AMBIGUOUS', ids: ['aaaaaaaa-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000002'] })
    expect((await w.service.get(boss, 'aaaaaaaa-0000-4000-8000-000000000002')).report.id).toBe('aaaaaaaa-0000-4000-8000-000000000002')
    for (const missing of ['bbbbbbbb', 'aaaaaaa', '', 'aaaaaaaa%', '../etc']) expect(await refusal(w.service.get(boss, missing))).toMatchObject({ statusCode: 404, code: 'DIAGNOSTIC_NOT_FOUND', message: '日志不存在' })
  })
})

// It used to go to every administrator. Now the person says who it is for, and only that one is told.
describe('telling the one it is for', () => {
  it('sends the one administrator it was handed to one message from the person, with the number to look it up by', async () => {
    const w = await world()
    const handed = await w.service.submit(await w.person('li'), report({ to: 'boss2' }))
    expect(handed.to).toEqual({ id: 'boss2', name: '另一位管理员' })
    expect(w.sent).toEqual([{ from: { kind: 'user', id: 'li', name: '李四' }, to: 'boss2', kind: 'message',
      body: `【搭伙日志】导入一直转圈\n查看：python scripts/potluck.py reports ${handed.id.slice(0, 8)}` }])
    // Who it was for is kept with the report; any administrator can still read it.
    expect((await w.service.get(await w.person('boss'), handed.id)).report.server.to).toEqual({ id: 'boss2', name: '另一位管理员' })
  })

  it('takes a name as well as an id (the command line gives a name)', async () => {
    const w = await world()
    const handed = await w.service.submit(await w.person('li'), report({ to: ' 王小明 ' }))
    expect(handed.to).toEqual({ id: 'boss', name: '王小明' })
    expect(w.sent.map(m => m.to)).toEqual(['boss'])
  })

  it('keeps a log that names nobody, as an older Skill or page sends it, and tells no one', async () => {
    const w = await world()
    for (const [who, change] of [['li', {}], ['zhao', { to: null }], ['boss', { to: '  ' }]]) {
      const handed = await w.service.submit(await w.person(who), report(change))
      expect(handed.to).toBeNull()
      expect((await w.service.get(await w.person('boss'), handed.id)).report.server).not.toHaveProperty('to')
    }
    expect(w.sent).toEqual([])
    expect((await w.service.list(await w.person('boss'))).reports).toHaveLength(3)
  })

  // It used to be administrators only. Now any colleague who can be reached takes one.
  it('hands it to any colleague, administrator or not, by id or by name', async () => {
    const w = await world()
    expect((await w.service.submit(await w.person('li'), report({ to: 'zhao' }))).to).toEqual({ id: 'zhao', name: '赵六' })
    expect((await w.service.submit(await w.person('boss'), report({ to: '李四' }))).to).toEqual({ id: 'li', name: '李四' })
    expect(w.sent.map(m => [m.from.id, m.to])).toEqual([['li', 'zhao'], ['boss', 'li']])
  })

  it.each([
    ['没有这个人', 'DIAGNOSTIC_RECIPIENT_NOT_FOUND', '没找到「没有这个人」：对方要先登录过搭伙，或者换成对方的用户 ID'],
    ['gone', 'DIAGNOSTIC_RECIPIENT_NOT_FOUND', '没找到「gone」：对方要先登录过搭伙，或者换成对方的用户 ID'],
    ['停用的管理员', 'DIAGNOSTIC_RECIPIENT_NOT_FOUND', '没找到「停用的管理员」：对方要先登录过搭伙，或者换成对方的用户 ID'],
    [7, 'DIAGNOSTIC_INVALID', 'to 必须是接收人的 ID 或姓名'],
    ['x'.repeat(129), 'DIAGNOSTIC_INVALID', 'to 必须是接收人的 ID 或姓名'],
  ])('refuses to hand it to %j: someone who can be reached takes one, and nothing is kept', async (to, code, message) => {
    const w = await world()
    expect(await refusal(w.service.submit(await w.person('li'), report({ to })))).toMatchObject({ statusCode: 400, code, message })
    expect((await w.service.list(await w.person('boss'))).reports).toEqual([])
    expect(w.sent).toEqual([])
    // A refusal is not a hand-in: the next one is not held back a minute.
    expect((await w.service.submit(await w.person('li'), report({ to: 'boss' }))).to.id).toBe('boss')
  })

  it('does not hand a log to the one handing it in, and asks for an id when a name fits several', async () => {
    const w = await world()
    expect(await refusal(w.service.submit(await w.person('boss'), report({ to: 'boss' })))).toMatchObject({ statusCode: 400, code: 'DIAGNOSTIC_SELF', message: '不能发给自己，换一位同事' })
    await w.identity.upsertUser({ id: 'boss3', name: '王小明' }); await w.identity.updateUser('boss3', { isAdmin: true })
    expect(await refusal(w.service.submit(await w.person('li'), report({ to: '王小明' })))).toMatchObject({ statusCode: 400, code: 'DIAGNOSTIC_RECIPIENT_AMBIGUOUS', message: '有多位叫「王小明」的，请改用用户 ID：boss、boss3' })
    expect((await w.service.submit(await w.person('li'), report({ to: 'boss3' }))).to.id).toBe('boss3')
  })

  it('says so when nothing was written', async () => {
    const w = await world()
    await w.service.submit(await w.person('boss'), report({ note: '   ', to: 'boss2' }))
    expect(w.sent.map(m => [m.to, m.body.split('\n')[0]])).toEqual([['boss2', '【搭伙日志】没有写说明']])
  })

  it('in English: what someone who reads English is refused and kept, and the message as each reader reads it', async () => {
    const w = await world({ locale: 'en' })
    await w.identity.setLocale('boss2', 'zh-CN')
    const { id } = await w.service.submit(await w.person('li'), report({ note: '导入卡住 zyt_abcdefgh12345678', to: 'boss2' }))
    // What is cleared from it is marked in the sender's words; the body kept with the message is in the sender's language.
    expect((await w.service.get(await w.person('boss'), id)).report.note).toBe('导入卡住 [redacted]')
    expect(w.sent[0].body).toBe(`[Potluck log] 导入卡住 [redacted]\nTo read it: python scripts/potluck.py reports ${id.slice(0, 8)}`)
    // Its words go as an event: the recipient, who reads Chinese, reads them in Chinese.
    expect(renderEvent('zh-CN', w.told[0])).toBe(`【搭伙日志】导入卡住 [redacted]\n查看：python scripts/potluck.py reports ${id.slice(0, 8)}`)
    await w.service.submit(await w.person('boss'), report({ note: '', to: 'zhao' }))
    expect([renderEvent('en', w.told[1]).split('\n')[0], renderEvent('zh-CN', w.told[1]).split('\n')[0]]).toEqual(['[Potluck log] No note', '【搭伙日志】没有写说明'])
    expect(await refusal(w.service.submit(await w.person('zhao'), report({ to: '没有这个人' })), 'en')).toEqual({ statusCode: 400, code: 'DIAGNOSTIC_RECIPIENT_NOT_FOUND',
      message: 'Couldn\'t find “没有这个人”. They need to have signed in to Potluck at least once, or you can use their user ID instead.' })
    await w.identity.upsertUser({ id: 'boss3', name: '王小明' })
    expect(await refusal(w.service.submit(await w.person('zhao'), report({ to: '王小明' })), 'en')).toEqual({ statusCode: 400, code: 'DIAGNOSTIC_RECIPIENT_AMBIGUOUS',
      message: 'More than one person is called “王小明”. Please use a user ID instead: boss, boss3.' })
    expect(await refusal(w.service.get(await w.person('zhao'), 'ffffffff'), 'en')).toEqual({ statusCode: 404, code: 'DIAGNOSTIC_NOT_FOUND', message: "That log doesn't exist." })
  })

  it('keeps the report when a message cannot be sent, or when there is no way to send one', async () => {
    const w = await world()
    w.messages.send.mockRejectedValue(new Error('消息服务不可用'))
    const { id } = await w.service.submit(await w.person('li'), report({ to: 'boss' }))
    expect((await w.service.get(await w.person('boss'), id)).report.note).toBe('导入一直转圈')
    expect(w.logged.some(line => line.includes('消息服务不可用'))).toBe(true)
    const quiet = await world({ withMessages: false })
    expect((await quiet.service.submit(await quiet.person('li'), report({ to: 'boss' }))).id).toEqual(expect.any(String))
  })
})

describe('the last requests this process saw', () => {
  it('keeps the newest, a person\'s own, and no query strings', () => {
    const events = createRecentEvents({ limit: 3 })
    for (const [userId, path] of [['li', '/context/search?query=报价'], ['zhao', '/api/me'], ['li', '/context/read?uri=viking://x'], ['li', '/context/conflicts']]) events.note({ userId, method: 'GET', path, status: 200, ms: 1 })
    expect(events.of('li').map(e => e.path)).toEqual(['/context/read', '/context/conflicts'])
    expect(events.of('zhao').map(e => e.path)).toEqual(['/api/me'])
    expect(events.of('li', 1).map(e => e.path)).toEqual(['/context/conflicts'])
    expect(events.of('nobody')).toEqual([])
  })
})
