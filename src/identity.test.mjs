// @vitest-environment node
import { expect, test, vi } from 'vitest'
import express from 'express'
import { createMemoryIdentityStore, canRead, canWrite, normalizeUserCode } from '../server/identity-store.mjs'
import { registerIdentityRoutes } from '../server/identity-routes.mjs'
import { createMemoryAccountStore } from '../server/account-store.mjs'
import { FAST_PASSWORD_PARAMS } from '../server/passwords.mjs'
import { localBrowsers, signedInBrowsers } from './test/web-session.mjs'
import { renderHomePage } from '../server/home-page.mjs'
import { projectFixture } from './knowledge-base-project-access.test.mjs'
import { createMemoryOrgStore } from '../server/org-store.mjs'
import { createMemoryKnowledgeBaseProjectStore } from '../server/knowledge-base-project-store.mjs'
import { createAccessPolicy } from '../server/access-policy.mjs'
import { writeRosterEntry } from '../server/roster.mjs'
import { resolvePlatformApiBaseUrl } from '../server/skill-service-auth.mjs'
import { UNWANTED_WORDS } from './test/unwanted-words.mjs'
import { errorMessage } from '../server/i18n/index.mjs'
import { t as words } from './test/i18n.mjs'

// What a call throws: its code, and its words in `locale` (an error's message is in the default language).
const thrown = (call, locale = 'zh-CN') => { try { call() } catch (error) { return { code: error.code, statusCode: error.statusCode, words: errorMessage(error, locale) } } return null }

test('a signed-in browser can obtain a one-time panel ticket only with an empty body', async t => {
  const store = createMemoryIdentityStore(), app = express()
  await store.upsertUser({ id: 'panel-user', name: '面板用户' })
  await store.upsertUser({ id: 'disabled-panel-user', name: '停用用户' })
  const { sessions, as } = await signedInBrowsers(store, { good: { id: 'panel-user' }, disabled: { id: 'disabled-panel-user' } })
  await store.updateUser('disabled-panel-user', { disabled: true })
  app.use(express.json())
  registerIdentityRoutes(app, {
    store, sessions, policy: { accessible: async () => [] }, projects: async () => [], publicBase: () => 'https://example.test/api',
    panelLink: async (_req, userId) => `https://example.test/api/kb-projects/panel/skill-api/app#t=${userId}`,
  })
  const listener = await new Promise(resolve => { const server = app.listen(0, '127.0.0.1', () => resolve(server)) }); t.onTestFinished(() => listener.close())
  const call = async (token, body, headers = as(token)) => { const response = await fetch(`http://127.0.0.1:${listener.address().port}/api/auth/panel-ticket`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) }); return { status: response.status, data: await response.json() } }
  expect((await call('good', {})).data).toEqual({ url: 'https://example.test/api/kb-projects/panel/skill-api/app#t=panel-user', expiresIn: 120 })
  expect((await call('', {})).status).toBe(401)
  expect((await call('bad', {})).status).toBe(401)
  // A header from another login service is not a session.
  expect((await call('', {}, { 'SH-Authorization': 'good' })).status).toBe(401)
  expect((await call('disabled', {})).status).toBe(403)
  expect((await call('good', { extra: true })).status).toBe(400)
  // The cookie alone, from another site's page, gets nothing.
  expect((await call('', {}, { Cookie: as('good').Cookie, Origin: 'https://evil.example' })).status).toBe(403)
})

test('panel ticket fallback is same-origin relative and ignores external Referer and Origin', async t => {
  const store = createMemoryIdentityStore(), app = express()
  await store.upsertUser({ id: 'panel-user', name: '面板用户' })
  const { sessions, as } = await signedInBrowsers(store, { good: { id: 'panel-user' } })
  app.use(express.json())
  registerIdentityRoutes(app, {
    store, sessions, policy: { accessible: async () => [] }, projects: async () => [], publicBase: req => resolvePlatformApiBaseUrl({ protocol: req.protocol, host: req.get('host') }),
    panelLink: async () => '/api/ov-platform/kb-projects/panel/skill-api/app#t=panel-user',
  })
  const listener = await new Promise(resolve => { const server = app.listen(0, '127.0.0.1', () => resolve(server)) }); t.onTestFinished(() => listener.close())
  // The page is this site's (its browser says so), but a Referer and Origin naming another site are sent along too.
  const response = await fetch(`http://127.0.0.1:${listener.address().port}/api/auth/panel-ticket`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...as('good'), Referer: 'https://evil.example/path', Origin: 'https://evil.example' }, body: '{}' })
  const data = await response.json()
  expect(response.status).toBe(200)
  expect(data.url).toBe('/api/ov-platform/kb-projects/panel/skill-api/app#t=panel-user')
  expect(data.url).not.toContain('evil.example')
})

test('personal tokens are stored hashed, found by value and revocable', async () => {
  const store = createMemoryIdentityStore()
  await store.upsertUser({ id: 'u1', name: '王小明', enterprise: '示例组织' })
  const issued = await store.createToken('u1', '我的电脑')
  expect(issued.token).toMatch(/^zyu_[A-Za-z0-9_-]{40,}$/)
  expect((await store.findToken(issued.token)).user).toMatchObject({ id: 'u1', name: '王小明' })
  expect(await store.findToken('zyu_wrong')).toBeNull()
  expect(await store.listTokens('u1')).toEqual([expect.objectContaining({ id: issued.id, label: '我的电脑' })])
  await store.revokeToken('u1', issued.id)
  expect(await store.findToken(issued.token)).toBeNull()
  await expect(store.revokeToken('u1', issued.id)).rejects.toMatchObject({ statusCode: 404 })
})

test('a device code yields exactly one token, only after approval, and expires', async () => {
  vi.useFakeTimers({ now: new Date('2026-10-22T10:00:00Z') })
  try {
    const store = createMemoryIdentityStore()
    await store.upsertUser({ id: 'u1', name: '甲' })
    const device = await store.createDevice({ label: 'Codex' })
    expect(device.userCode).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/)
    expect(await store.pollDevice(device.deviceCode)).toEqual({ status: 'pending' })
    expect(await store.pollDevice(device.deviceCode)).toEqual({ status: 'slow_down' })
    expect(await store.describeDevice(device.userCode.toLowerCase().replace('-', ''))).toMatchObject({ userCode: device.userCode, label: 'Codex' })
    await store.approveDevice(device.userCode, 'u1')
    await expect(store.approveDevice(device.userCode, 'u1')).rejects.toMatchObject({ statusCode: 409 })
    vi.advanceTimersByTime(3000)
    const done = await store.pollDevice(device.deviceCode)
    expect(done).toMatchObject({ status: 'approved', user: { id: 'u1' } })
    expect((await store.findToken(done.token)).user.id).toBe('u1')
    vi.advanceTimersByTime(3000)
    expect(await store.pollDevice(device.deviceCode)).toEqual({ status: 'consumed' })
    const late = await store.createDevice()
    vi.advanceTimersByTime(11 * 60 * 1000)
    expect(await store.pollDevice(late.deviceCode)).toEqual({ status: 'expired' })
    await expect(store.approveDevice(late.userCode, 'u1')).rejects.toMatchObject({ statusCode: 404 })
    expect(normalizeUserCode(' bcdf-ghjk ')).toBe('BCDF-GHJK')
  } finally { vi.useRealTimers() }
})

test('invitations add members, never downgrade them, and can be limited or revoked', async () => {
  const store = createMemoryIdentityStore()
  await store.upsertUser({ id: 'u1', name: '甲' }); await store.upsertUser({ id: 'u2', name: '乙' }); await store.upsertUser({ id: 'u3', name: '丙' }); await store.upsertUser({ id: 'u4', name: '丁' }); await store.upsertUser({ id: 'u5', name: '戊' }); await store.upsertUser({ id: 'u6', name: '己' })
  const viewer = await store.createInvite('p1', { role: 'viewer', maxUses: 1 })
  expect(await store.acceptInvite(viewer.token, 'u1')).toEqual({ projectId: 'p1', role: 'viewer' })
  await expect(store.acceptInvite(viewer.token, 'u2')).rejects.toMatchObject({ statusCode: 404 })
  await store.setMember('p1', 'u2', 'owner', 'admin')
  const member = await store.createInvite('p1', { role: 'member' })
  const listed = (await store.listInvites('p1')).find(invite => invite.id === member.id)
  expect(listed).toMatchObject({ id: member.id, role: 'member' })
  expect(listed).not.toHaveProperty('token')
  expect(listed).not.toHaveProperty('tokenHash')
  expect(await store.acceptInvite(member.token, 'u2')).toEqual({ projectId: 'p1', role: 'owner' })
  expect(await Promise.all([store.acceptInvite(member.token, 'u1'), store.acceptInvite(member.token, 'u1')])).toEqual([
    { projectId: 'p1', role: 'viewer' }, { projectId: 'p1', role: 'viewer' },
  ])
  expect(await store.acceptInvite(member.token, 'u3')).toEqual({ projectId: 'p1', role: 'member' })
  expect((await store.listInvites('p1')).find(invite => invite.id === member.id).usedCount).toBe(1)
  const alternateA = await store.createInvite('p1', { role: 'member', maxUses: 2 })
  const alternateB = await store.createInvite('p1', { role: 'viewer', maxUses: 2 })
  const alternateResults = await Promise.all([store.acceptInvite(alternateA.token, 'u5'), store.acceptInvite(alternateB.token, 'u5')])
  expect(alternateResults).toHaveLength(2)
  expect(alternateResults.every(result => result.projectId === 'p1')).toBe(true)
  expect((await store.listInvites('p1')).filter(invite => [alternateA.id, alternateB.id].includes(invite.id)).reduce((sum, invite) => sum + invite.usedCount, 0)).toBe(1)
  await store.removeMember('p1', 'u3')
  expect(await store.acceptInvite(member.token, 'u3')).toEqual({ projectId: 'p1', role: 'member' })
  expect((await store.listInvites('p1')).find(invite => invite.id === member.id).usedCount).toBe(2)
  const limited = await store.createInvite('p1', { role: 'member', maxUses: 1 })
  const limitedResults = await Promise.allSettled([store.acceptInvite(limited.token, 'u4'), store.acceptInvite(limited.token, 'u6')])
  expect(limitedResults.filter(result => result.status === 'fulfilled')).toHaveLength(1)
  expect(limitedResults.filter(result => result.status === 'rejected')).toHaveLength(1)
  expect((await store.listInvites('p1')).find(invite => invite.id === limited.id).usedCount).toBe(1)
  const expired = await store.createInvite('p1', { role: 'member', expiresInDays: 1 })
  vi.useFakeTimers({ now: new Date(expired.expiresAt.getTime() + 1) })
  try {
    await expect(store.acceptInvite(expired.token, 'u1')).rejects.toMatchObject({ statusCode: 404 })
  } finally {
    vi.useRealTimers()
  }
  await store.revokeInvite('p1', member.id)
  expect(await store.findInvite(member.token)).toBeNull()
  await expect(store.acceptInvite(member.token, 'u1')).rejects.toMatchObject({ statusCode: 404 })
  await expect(store.setMember('p1', 'nobody', 'member')).rejects.toMatchObject({ statusCode: 404 })
  await expect(store.createInvite('p1', { role: 'admin' })).rejects.toMatchObject({ statusCode: 400 })
  const finalMembers = (await store.listMembers('p1')).map(m => [m.userId, m.role])
  expect(finalMembers).toHaveLength(5)
  expect(finalMembers).toEqual(expect.arrayContaining([['u2', 'owner'], ['u5', 'member'], ['u3', 'member'], ['u4', 'member'], ['u1', 'viewer']]))
})

test('system keys are scoped, rotate with a grace period and can be disabled', async () => {
  vi.useFakeTimers({ now: new Date('2026-10-22T10:00:00Z') })
  try {
    const store = createMemoryIdentityStore()
    const created = await store.createSystemClient({ name: 'AI审稿', readProjects: '*', writeProjects: ['p1'] })
    expect(created.key).toMatch(/^zys_[0-9a-f]{8}_/)
    const client = await store.findSystemClient(created.key)
    expect(canRead(client, 'p9')).toBe(true); expect(canWrite(client, 'p1')).toBe(true); expect(canWrite(client, 'p9')).toBe(false)
    const rotated = await store.rotateSystemClient(created.id)
    expect(await store.findSystemClient(created.key)).not.toBeNull()
    expect(await store.findSystemClient(rotated.key)).not.toBeNull()
    vi.advanceTimersByTime(25 * 60 * 60 * 1000)
    expect(await store.findSystemClient(created.key)).toBeNull()
    await store.updateSystemClient(created.id, { enabled: false })
    expect(await store.findSystemClient(rotated.key)).toBeNull()
    await expect(store.createSystemClient({ name: 'AI审稿' })).rejects.toMatchObject({ statusCode: 409 })
    await expect(store.createSystemClient({ name: 'a/b' })).rejects.toMatchObject({ statusCode: 400 })
    expect(JSON.stringify(await store.listSystemClients())).not.toContain('secretHash')
  } finally { vi.useRealTimers() }
})

test('a name set by hand survives later logins; one that came from the login keeps following it', async () => {
  const store = createMemoryIdentityStore()
  // New accounts follow the login until someone sets a name.
  expect(await store.upsertUser({ id: 'u1', name: '安福杰尼' })).toMatchObject({ name: '安福杰尼', nameSource: 'login' })
  expect(await store.upsertUser({ id: 'u1', name: '安福' })).toMatchObject({ name: '安福', nameSource: 'login' })
  expect(await store.updateUser('u1', { name: 'alice' })).toMatchObject({ name: 'alice', nameSource: 'manual' })
  expect(await store.upsertUser({ id: 'u1', name: '安福杰尼' })).toMatchObject({ name: 'alice', nameSource: 'manual' })
  expect(await store.updateUser('u1', { isAdmin: true })).toMatchObject({ name: 'alice', nameSource: 'manual', isAdmin: true })
  // A login without a name gives nothing to follow; the account number stands in until a name arrives or is set.
  expect(await store.upsertUser({ id: '730001', name: '' })).toMatchObject({ name: '730001', nameSource: null })
  expect(await store.upsertUser({ id: '730001', name: '陈小川' })).toMatchObject({ name: '陈小川', nameSource: 'login' })
})

test('accounts from before the name source was recorded are settled by their next login', async () => {
  const { createIdentityStore } = await import('../server/identity-store.mjs')
  // A one-table stand-in for kb_users. Each statement does one plain thing, so nothing rests on how MySQL orders assignments.
  const rows = new Map(), statements = []
  let between = null
  const pool = { query: async (sql, args) => {
    statements.push(sql)
    expect(sql).not.toMatch(/name=IF|name_source=IF/)
    if (sql.startsWith('SELECT name, name_source')) { const row = rows.get(args[0]); const found = row ? [{ name: row.name, name_source: row.name_source }] : []; between?.(); between = null; return [found] }
    if (sql.startsWith('SELECT')) return [[rows.get(args[0])].filter(Boolean)]
    if (sql.startsWith("UPDATE kb_users SET name=?, name_source='manual'")) { Object.assign(rows.get(args[1]), { name: args[0], name_source: 'manual' }); return [{}] }
    if (sql.startsWith('UPDATE kb_users SET enterprise=COALESCE')) { const row = rows.get(args[2]); Object.assign(row, { enterprise: args[0] ?? row.enterprise, last_login_at: args[1] }); return [{}] }
    if (sql.startsWith('UPDATE kb_users SET name=?, name_source=? WHERE id=? AND name=? AND name_source <=> ?')) {
      const [name, source, id, wasName, wasSource] = args, row = rows.get(id)
      if (row.name === wasName && row.name_source === wasSource) Object.assign(row, { name, name_source: source })
      return [{}]
    }
    expect(sql).toContain('INSERT INTO kb_users (id,name,name_source,enterprise,created_at,last_login_at)')
    const [id, name, source, enterprise, createdAt, lastLoginAt] = args, row = rows.get(id)
    if (!row) rows.set(id, { id, name, name_source: source, enterprise, is_admin: 0, disabled: 0, created_at: createdAt, last_login_at: lastLoginAt })
    else Object.assign(row, { enterprise: enterprise ?? row.enterprise, last_login_at: lastLoginAt })
    return [{}]
  } }
  const store = createIdentityStore(pool), legacy = (id, name) => rows.set(id, { id, name, name_source: null, enterprise: null, is_admin: 0, disabled: 0, created_at: new Date(), last_login_at: new Date() })
  // Renamed by hand before the upgrade (the two real cases): the login name differs, so the name is kept for good.
  legacy('wang', '王小明'); legacy('anfu', 'alice')
  expect(await store.upsertUser({ id: 'wang', name: '示例用户甲' })).toMatchObject({ name: '王小明', nameSource: 'manual' })
  expect(await store.upsertUser({ id: 'anfu', name: '安福杰尼' })).toMatchObject({ name: 'alice', nameSource: 'manual' })
  expect(await store.upsertUser({ id: 'wang', name: '示例用户甲' })).toMatchObject({ name: '王小明', nameSource: 'manual' })
  // Never renamed: the name matches, so it goes on following the login.
  legacy('li', '李四')
  expect(await store.upsertUser({ id: 'li', name: '李四' })).toMatchObject({ name: '李四', nameSource: 'login' })
  expect(await store.upsertUser({ id: 'li', name: '李思' })).toMatchObject({ name: '李思', nameSource: 'login' })
  // Still showing the account number: the first real name from the login is taken, not frozen out.
  legacy('730002', '730002')
  expect(await store.upsertUser({ id: '730002', name: '' })).toMatchObject({ name: '730002', nameSource: null })
  expect(await store.upsertUser({ id: '730002', name: '小南' })).toMatchObject({ name: '小南', nameSource: 'login' })
  // New accounts and manual renames through the MySQL store.
  expect(await store.upsertUser({ id: 'new', name: '新人' })).toMatchObject({ name: '新人', nameSource: 'login' })
  expect(await store.updateUser('new', { name: '老人' })).toMatchObject({ name: '老人', nameSource: 'manual' })
  expect(await store.upsertUser({ id: 'new', name: '新人' })).toMatchObject({ name: '老人', nameSource: 'manual' })
  // A rename that lands between a login reading the row and writing it is kept, not overwritten by the login.
  legacy('race', '登录名')
  await store.upsertUser({ id: 'race', name: '登录名' })
  between = () => Object.assign(rows.get('race'), { name: '刚改的名字', name_source: 'manual' })
  expect(await store.upsertUser({ id: 'race', name: '登录新名' })).toMatchObject({ name: '刚改的名字', nameSource: 'manual' })
  // Two first logins at once: the one that loses the insert leaves the winner's name alone.
  between = () => rows.set('twin', { id: 'twin', name: '先到的', name_source: 'login', enterprise: null, is_admin: 0, disabled: 0, created_at: new Date(), last_login_at: new Date() })
  expect(await store.upsertUser({ id: 'twin', name: '后到的' })).toMatchObject({ name: '先到的', nameSource: 'login' })
})

test('an administrator renames a user: the name sticks across logins and the personal space follows', async t => {
  const store = createMemoryIdentityStore(), kb = createMemoryKnowledgeBaseProjectStore(), server = express()
  const live = async () => (await kb.snapshot()).projects.filter(p => !p.deletedAt)
  server.use(express.json())
  registerIdentityRoutes(server, {
    store, publicBase: () => 'http://x/api', projects: live,
    createProject: input => kb.create(input), renameProject: (id, input) => kb.rename(id, input),
  })
  const listener = await new Promise(resolve => { const s = server.listen(0, '127.0.0.1', () => resolve(s)) })
  t.onTestFinished(() => listener.close())
  const patch = async (id, body) => { const r = await fetch(`http://127.0.0.1:${listener.address().port}/api/identity/users/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, data: await r.json() } }
  // u1 reads Chinese (their own setting): their space is made and renamed in Chinese.
  await store.upsertUser({ id: 'u1', name: '示例用户甲' }); await store.upsertUser({ id: 'u2', name: '没空间的人' }); await store.setLocale('u1', 'zh-CN')
  const token = (await store.createToken('u1')).token
  const me = async () => (await fetch(`http://127.0.0.1:${listener.address().port}/api/auth/me`, { headers: { Authorization: `Bearer ${token}` } })).json()
  const spaceId = (await me()).personalSpace

  const renamed = await patch('u1', { name: ' 王小明 ' })
  expect(renamed.status).toBe(200)
  expect(renamed.data.user).toMatchObject({ id: 'u1', name: '王小明', nameSource: 'manual' })
  expect((await live()).find(p => p.id === spaceId)).toMatchObject({ name: '王小明的个人空间', storageName: spaceId })
  expect((await store.upsertUser({ id: 'u1', name: '示例用户甲' })).name).toBe('王小明')
  expect((await me()).projects.map(p => p.name)).toEqual(['王小明的个人空间'])
  // Someone without a space is renamed without one being created for them.
  expect((await patch('u2', { name: '有名字了' })).data.user.name).toBe('有名字了')
  expect((await live()).filter(p => p.client === '个人空间')).toHaveLength(1)
  // The switches still work alone and together with a name; bad names and unknown people are refused.
  expect((await patch('u2', { isAdmin: true })).data.user).toMatchObject({ name: '有名字了', isAdmin: true })
  expect((await patch('u2', { name: '再改', disabled: true })).data.user).toMatchObject({ name: '再改', disabled: true })
  for (const name of ['', '   ', '12345', 'x'.repeat(33), 7]) expect((await patch('u1', { name })).status).toBe(400)
  // 搭子 is the system's own name: nobody is renamed to it, however it is spaced or cased.
  for (const name of ['搭子', ' 搭 子 ', 'DaZi']) expect((await patch('u1', { name })).status).toBe(400)
  expect((await patch('ghost', { name: '谁' })).status).toBe(404)
  expect((await patch('u1', { nameSource: 'login' })).status).toBe(400)
  expect((await store.getUser('u1')).name).toBe('王小明')
})

test('a login without a name keeps the name the person set; people with a number name can set one', async t => {
  const store = createMemoryIdentityStore()
  await store.upsertUser({ id: '9000000000000000958', name: '' })
  expect((await store.getUser('9000000000000000958')).name).toBe('9000000000000000958')
  const call = await app(t, store), token = (await store.createToken('9000000000000000958')).token
  expect((await call('GET', '/auth/me', { bearer: token })).data.user.needsName).toBe(true)
  expect((await call('PATCH', '/auth/me', { bearer: token, body: { name: '123456' } })).status).toBe(400)
  expect((await call('PATCH', '/auth/me', { bearer: token, body: { name: ' 陈小川 ' } })).data.user).toEqual({ id: '9000000000000000958', name: '陈小川', needsName: false })
  await store.upsertUser({ id: '9000000000000000958', name: '' })
  expect((await store.getUser('9000000000000000958')).name).toBe('陈小川')
  expect((await call('GET', '/auth/me', { bearer: token })).data.user.needsName).toBe(false)
  // A name the person set is theirs: a later login that does carry a name no longer replaces it.
  await store.upsertUser({ id: '9000000000000000958', name: '飞书名' })
  expect((await store.getUser('9000000000000000958')).name).toBe('陈小川')
})

test('everyone signed in reads the company knowledge base, and their 花名册 entry is written there for them', async () => {
  const store = createMemoryIdentityStore(), list = [{ id: 'c1', name: '公司共享知识', client: '' }, { id: 'p1', name: '示例咖啡', client: '示例咖啡' }]
  await store.upsertUser({ id: 'u9', name: '新人' })
  const policy = createAccessPolicy({ identity: store, org: createMemoryOrgStore(), projects: async () => list, companyWide: ['公司共享知识'] })
  expect((await policy.accessible(await store.getUser('u9'))).map(r => [r.project.name, r.role])).toEqual([['公司共享知识', 'viewer']])
  const writes = []
  const write = locale => writeRosterEntry({ user: { id: 'u9', name: '小王' }, profile: { title: '客户经理', intro: '负责示例咖啡', locale }, projectName: '公司共享知识', projects: async () => list,
    access: { serverScope: async (id, principal) => ({ project: list.find(p => p.id === id), principal }) },
    context: { import: async (scope, input, upload, options) => { writes.push({ scope, input, upload, options }); return { uri: 'viking://resources/x' } } } })
  // Written in the language of the person filling it in.
  const roster = await write('zh-CN')
  expect(roster).toEqual({ project: '公司共享知识', uri: 'viking://resources/x' })
  expect(writes[0].scope.project.id).toBe('c1')
  expect(writes[0].input).toMatchObject({ title: '花名册：小王', type: '实体', kind: '花名册', author: '小王', requestId: expect.stringMatching(/^roster-[0-9a-f]{32}$/) })
  expect(writes[0].options).toEqual({ nature: '原始' })
  expect(writes[0].input.content).toContain('客户经理')
  expect(writes[0].input.content).toBe('# 花名册：小王\n\n- 姓名／称呼：小王\n- 岗位：客户经理\n- 搭子账号：u9\n\n## 负责的项目\n\n负责示例咖啡\n')
  // In English the same entry, replacing the Chinese one (the same requestId); type and kind stay the values they are.
  await write('en')
  expect(writes[1].input).toMatchObject({ title: 'Roster: 小王', type: '实体', kind: '花名册', requestId: writes[0].input.requestId })
  expect(writes[1].input.content).toBe('# Roster: 小王\n\n- Name: 小王\n- Job title: 客户经理\n- Dazi account: u9\n\n## Projects they look after\n\n负责示例咖啡\n')
  await expect(writeRosterEntry({ user: { id: 'u9', name: '小王' }, profile: {}, projectName: '公司共享知识', projects: async () => [], access: {}, context: {} })).rejects.toMatchObject({ statusCode: 503, code: 'PROJECT_ROSTER_MISSING', message: 'There\'s no “公司共享知识” project yet. Ask an administrator to create it before filling in the roster.' })
  const none = await writeRosterEntry({ user: { id: 'u9', name: '小王' }, profile: {}, projectName: '', projects: async () => [], access: {}, context: {} }).catch(error => error)
  expect({ code: none.code, words: errorMessage(none, 'zh-CN') }).toEqual({ code: 'PROJECT_ROSTER_MISSING', words: '还没有公司共享项目，请管理员先建好再填花名册' })
})

test('who am I says which projects are the company\'s shared ones (company: true), whatever they are called', async t => {
  const store = createMemoryIdentityStore(), org = createMemoryOrgStore()
  const list = [{ id: 'c1', name: 'Company', client: '' }, { id: 'p1', name: '示例咖啡', client: '示例咖啡' }]
  await store.upsertUser({ id: 'u9', name: '新人' })
  await store.setMember('p1', 'u9', 'member', 'admin')
  const server = express()
  server.use(express.json())
  registerIdentityRoutes(server, { store, org, projects: async () => list, publicBase: () => '/api', policy: createAccessPolicy({ identity: store, org, projects: async () => list, companyWide: ['Company'] }) })
  const listener = await new Promise(resolve => { const s = server.listen(0, '127.0.0.1', () => resolve(s)) })
  t.onTestFinished(() => listener.close())
  const { token } = await store.createToken('u9', '命令行')
  const me = await (await fetch(`http://127.0.0.1:${listener.address().port}/api/auth/me`, { headers: { Authorization: `Bearer ${token}` } })).json()
  expect(me.projects.map(p => [p.name, p.role, p.company ?? false])).toEqual([['Company', 'viewer', true], ['示例咖啡', 'member', false]])
})
async function app(t, store) {
  const people = { 'sh-wang': { id: 'u1', name: '王小明', enterprise: '示例组织' }, 'sh-li': { id: 'u2', name: '李四', enterprise: '统一认证' } }
  const server = express(), accounts = createMemoryAccountStore({ identity: store })
  server.use(express.json())
  registerIdentityRoutes(server, {
    store, accounts, passwordParams: FAST_PASSWORD_PARAMS,
    projects: async () => [{ id: 'p1', name: '示例咖啡', client: '示例咖啡' }, { id: 'p2', name: '北山酒店', client: '北山酒店' }],
    publicBase: () => 'https://dazi.test/api/ov-platform',
    // An OIDC provider is configured: the page shows its button (the round trip itself is in oidc.test.mjs).
    oidc: { label: '用公司账号登录', start: async () => new URL('https://idp.invalid/authorize'), finish: async () => { throw new Error('unused') } },
  })
  const listener = await new Promise(resolve => { const s = server.listen(0, '127.0.0.1', () => resolve(s)) })
  t.onTestFinished(() => listener.close())
  const base = `http://127.0.0.1:${listener.address().port}/api`
  // `sh` names whose browser the call comes from (the word stood for a 统一登录 token before local accounts).
  const browsers = localBrowsers({ store, accounts, base, people })
  // A browser (or command line) that reads Chinese unless a test says otherwise: the words checked are the Chinese ones.
  return async (method, path, { body, sh, bearer, language = 'zh-CN' } = {}) => {
    const response = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', 'Accept-Language': language, ...(sh ? await browsers.as(sh) : {}), ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    const type = response.headers.get('content-type') || ''
    return { status: response.status, data: type.includes('json') ? await response.json() : await response.text(), headers: response.headers }
  }
}

test('command-line login: device code, browser approval by a signed-in local account, then a personal token', async t => {
  const store = createMemoryIdentityStore(), call = await app(t, store)
  const started = await call('POST', '/auth/device', { body: { label: 'Claude Code' } })
  expect(started.status).toBe(201)
  expect(started.data.verificationUri).toBe(`https://dazi.test/api/ov-platform/auth/login?code=${started.data.userCode}`)
  expect((await call('POST', '/auth/device/token', { body: { deviceCode: started.data.deviceCode } })).status).toBe(202)
  expect((await call('GET', `/auth/device?code=${started.data.userCode}`)).data).toMatchObject({ label: 'Claude Code' })
  expect((await call('POST', '/auth/device/approve', { body: { userCode: started.data.userCode }, sh: 'forged' })).status).toBe(401)
  // Without a session nothing is approved: no cookie, or a header of the old login service, is a 401.
  expect((await call('POST', '/auth/device/approve', { body: { userCode: started.data.userCode } })).status).toBe(401)
  expect((await call('POST', '/auth/device/token', { body: { deviceCode: started.data.deviceCode } })).status).toBe(202)
  expect((await call('POST', '/auth/device/approve', { body: { userCode: started.data.userCode }, sh: 'sh-wang' })).data).toMatchObject({ approved: true, user: { name: '王小明' } })
  await store.setMember('p1', 'u1', 'member', 'admin')
  let done = null
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    done = await call('POST', '/auth/device/token', { body: { deviceCode: started.data.deviceCode } })
    if (done.status === 200) break
    expect(done.status).toBe(202)
    await new Promise(r => setTimeout(r, 100))
  }
  expect(done.status).toBe(200)
  expect(done.data).toMatchObject({ status: 'approved', user: { name: '王小明' }, projects: [{ id: 'p1', name: '示例咖啡', role: 'member' }] })
  const me = await call('GET', '/auth/me', { bearer: done.data.token })
  expect(me.data).toMatchObject({ user: { id: 'u1', isAdmin: false }, projects: [{ id: 'p1', role: 'member' }] })
  expect((await call('GET', '/auth/me', { bearer: 'zyu_forged' })).status).toBe(401)
  // Disabling the account stops existing tokens at once.
  await store.updateUser('u1', { disabled: true })
  expect((await call('GET', '/auth/me', { bearer: done.data.token })).status).toBe(403)
}, 30_000)

test('the login page is a form of its own with the configured OIDC button, loads nothing from elsewhere and cannot be framed', async t => {
  const call = await app(t, createMemoryIdentityStore())
  const page = await call('GET', '/auth/login')
  expect(page.status).toBe(200)
  expect(page.headers.get('x-frame-options')).toBe('DENY')
  expect(page.data).toContain('<link rel="icon" type="image/svg+xml"')
  expect(page.data).toContain('"oidc":{"label":"用公司账号登录"}')
  expect(page.data).not.toMatch(/<script[^>]* src=/)
  expect(page.data).not.toMatch(/UnifiedAuth|统一登录|SH-Authorization/)
  const hostile = await renderHomePage({ login: { oidc: { label: '</script><script>y' } }, nonce: 'n' })
  expect(hostile).not.toContain('</script><script>y')
})

test('the old login address is the home page now: no page of its own, nothing but this site let in by CSP, nothing about tokens', async t => {
  const call = await app(t, createMemoryIdentityStore())
  for (const query of ['', '?panel=1', '?code=ABCD-EFGH', '?invite=zyi_x']) {
    const page = await call('GET', `/auth/login${query}`)
    expect(page.status).toBe(200)
    expect(page.data).toContain('项目资料、同事的话、派出去的活，你的 AI 助手都接得住')
    expect(page.data).toContain('id="sheet"')
    expect(page.headers.get('content-security-policy')).toMatch(/script-src 'nonce-[^']+';/)
    expect(page.headers.get('content-security-policy')).toContain("connect-src 'self';")
    expect(page.headers.get('content-security-policy')).not.toMatch(/https:/)
    expect(page.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin')
    expect(page.data).not.toMatch(UNWANTED_WORDS)
  }
})

test('token page, invitations and administration', async t => {
  const store = createMemoryIdentityStore(), call = await app(t, store)
  const created = await call('POST', '/auth/tokens', { body: { label: 'Hermes' }, sh: 'sh-wang' })
  expect(created.status).toBe(201)
  expect((await call('POST', '/auth/session', { body: {}, sh: 'sh-wang' })).data.tokens).toEqual([expect.objectContaining({ label: 'Hermes' })])
  // Another person cannot revoke this token.
  expect((await call('DELETE', `/auth/tokens/${created.data.id}`, { sh: 'sh-li' })).status).toBe(404)
  expect((await call('DELETE', `/auth/tokens/${created.data.id}`, { bearer: created.data.token })).data).toEqual({ revoked: true })

  const invite = await call('POST', '/kb-projects/p2/invites', { body: { role: 'viewer', expiresInDays: 3 } })
  expect(invite.data.url).toBe(`https://dazi.test/api/ov-platform/auth/login?invite=${encodeURIComponent(invite.data.token)}`)
  expect((await call('POST', '/auth/invites/describe', { body: { token: invite.data.token } })).data).toMatchObject({ projectName: '北山酒店', role: 'viewer' })
  expect((await call('POST', '/auth/invites/accept', { body: { token: invite.data.token }, sh: 'sh-li' })).data).toEqual({ projectId: 'p2', projectName: '北山酒店', role: 'viewer' })
  expect((await call('GET', '/kb-projects/p2/members')).data.members).toEqual([expect.objectContaining({ userId: 'u2', role: 'viewer', user: expect.objectContaining({ name: '李四' }) })])
  expect((await call('PUT', '/kb-projects/p2/members/u2', { body: { role: 'member' } })).data.member.role).toBe('member')
  expect((await call('PUT', '/kb-projects/p2/members/u2', { body: { role: 'god' } })).status).toBe(400)
  expect((await call('PUT', '/kb-projects/missing/members/u2', { body: { role: 'member' } })).status).toBe(404)
  // The management page's routes answer in its language, with codes.
  expect(await call('PUT', '/kb-projects/missing/members/u2', { body: { role: 'member' }, language: 'en' })).toMatchObject({ status: 404, data: { error: "This project doesn't exist or has been deleted.", code: 'PROJECT_NOT_FOUND' } })
  expect((await call('PUT', '/kb-projects/p2/members/u2', { body: { role: 'god' } })).data).toEqual({ error: '角色必须是 owner、member 或 viewer', code: 'PROJECT_ROLE_INVALID' })
  expect((await call('POST', '/kb-projects/p2/invites', { body: { role: 'viewer', expiresInDays: 120 }, language: 'en' })).data).toEqual({ error: 'An invitation must last 1–90 days.', code: 'PROJECT_INVITE_DAYS_INVALID' })
  expect((await call('DELETE', '/kb-projects/p2/members/u2')).data).toEqual({ removed: true })
  expect((await call('GET', '/identity/users?q=李')).data.users.map(u => u.id)).toEqual(['u2'])
  expect((await call('PATCH', '/identity/users/u1', { body: { isAdmin: true } })).data.user.isAdmin).toBe(true)

  const system = await call('POST', '/system-clients', { body: { name: 'AI审稿', readProjects: ['p1'], writeProjects: ['p1'] } })
  expect(system.status).toBe(201)
  expect(system.data.client.key).toMatch(/^zys_/)
  expect(JSON.stringify((await call('GET', '/system-clients')).data)).not.toContain(system.data.client.key)
  expect((await call('POST', `/system-clients/${system.data.client.id}/rotate`, { body: {} })).data.client.key).not.toBe(system.data.client.key)
  expect(await call('POST', '/system-clients', { body: { name: 'AI审稿' }, language: 'en' })).toEqual({ status: 409, data: { error: 'A system with this name already exists.', code: 'SYSTEM_KEY_NAME_TAKEN' }, headers: expect.anything() })
  expect((await call('PATCH', '/system-clients/nope', { body: { enabled: false } })).data).toEqual({ error: '系统不存在', code: 'SYSTEM_KEY_NOT_FOUND' })
  expect((await call('PATCH', '/identity/users/u1', { body: { disabled: 'yes' }, language: 'en' })).data).toEqual({ error: 'disabled must be true or false.', code: 'ADMIN_USER_DISABLED_INVALID' })
})

test('project owners manage their own members from the web page or with a personal token', async t => {
  const store = createMemoryIdentityStore(), call = await app(t, store)
  await store.upsertUser({ id: 'u1', name: '王小明', enterprise: '示例组织' }); await store.upsertUser({ id: 'u2', name: '李四', enterprise: '统一认证' })
  await store.upsertUser({ id: 'boss', name: '管理员' }); await store.updateUser('boss', { isAdmin: true })
  await store.setMember('p1', 'u1', 'owner', 'admin')
  const ownerToken = (await store.createToken('u1')).token, liToken = (await store.createToken('u2')).token, bossToken = (await store.createToken('boss')).token

  // Not a member yet: nothing to manage, and no searching colleagues either.
  expect((await call('GET', '/auth/projects/p1/members', { sh: 'sh-li' }))).toMatchObject({ status: 403, data: { error: expect.stringMatching(/负责人/), code: 'PROJECT_OWNER_ONLY' } })
  // The same refusal in English, and one for the Skill.
  expect((await call('GET', '/auth/projects/p1/members', { sh: 'sh-li', language: 'en' }))).toMatchObject({ status: 403, data: { error: words('en', 'projects.error.PROJECT_OWNER_ONLY'), code: 'PROJECT_OWNER_ONLY' } })
  expect((await call('GET', '/auth/users?q=王', { bearer: liToken, language: 'en' })).data).toEqual({ error: 'Only project owners and department heads can look colleagues up.', code: 'PROJECT_USERS_FORBIDDEN' })
  expect((await call('GET', '/auth/users?q=王', { bearer: liToken })).status).toBe(403)
  // The owner, signed in on the web page, finds the colleague and adds them read-only.
  expect((await call('GET', '/auth/users?q=李', { sh: 'sh-wang' })).data.users).toEqual([{ id: 'u2', name: '李四', enterprise: '统一认证' }])
  expect((await call('PUT', '/auth/projects/p1/members/u2', { body: { role: 'viewer' }, sh: 'sh-wang' })).data.member).toEqual({ projectId: 'p1', userId: 'u2', role: 'viewer' })
  // The same through the Skill's personal token.
  expect((await call('PUT', '/auth/projects/p1/members/u2', { body: { role: 'member' }, bearer: ownerToken })).status).toBe(200)
  const listed = await call('GET', '/auth/projects/p1/members', { bearer: ownerToken })
  expect(listed.data.project).toEqual({ id: 'p1', name: '示例咖啡', client: '示例咖啡' })
  expect(listed.data.members.map(m => [m.user.name, m.role])).toEqual([['王小明', 'owner'], ['李四', 'member']])
  // A member is not an owner: they cannot change roles.
  expect((await call('PUT', '/auth/projects/p1/members/u1', { body: { role: 'viewer' }, bearer: liToken })).status).toBe(403)
  expect((await call('PUT', '/auth/projects/p1/members/u2', { body: { role: 'god' }, bearer: ownerToken })).data).toEqual({ error: '角色必须是 owner（负责人）、member（成员）或 viewer（只读）', code: 'PROJECT_ROLE_INVALID' })
  expect((await call('PUT', '/auth/projects/p1/members/nobody', { body: { role: 'member' }, bearer: ownerToken })).data.error).toMatch(/邀请链接/)
  expect((await call('PUT', '/auth/projects/p1/members/nobody', { body: { role: 'member' }, bearer: ownerToken, language: 'en' })).data).toEqual({ error: "This person hasn't signed in to Dazi yet. Send them an invitation link.", code: 'PROJECT_MEMBER_NOT_SIGNED_IN' })

  // Invitations for people who have never signed in.
  const invite = await call('POST', '/auth/projects/p1/invites', { body: { role: 'viewer', expiresInDays: 3 }, bearer: ownerToken })
  expect(invite.status).toBe(201)
  expect(invite.data).toMatchObject({ role: 'viewer', projectName: '示例咖啡', url: `https://dazi.test/api/ov-platform/auth/login?invite=${encodeURIComponent(invite.data.token)}` })
  const inviteList = (await call('GET', '/auth/projects/p1/members', { sh: 'sh-wang' })).data.invites
  expect(inviteList).toEqual([expect.objectContaining({ id: invite.data.id, role: 'viewer' })])
  expect(inviteList[0].createdBy).toBe('王小明')
  expect(inviteList[0]).not.toHaveProperty('token')
  expect(inviteList[0]).not.toHaveProperty('tokenHash')
  const legacyInvite = await store.createInvite('p1', { role: 'viewer', expiresInDays: 3, createdBy: 'user:deleted' })
  const legacyView = (await call('GET', '/auth/projects/p1/members', { sh: 'sh-wang' })).data.invites.find(item => item.id === legacyInvite.id)
  expect(legacyView).not.toHaveProperty('createdBy')
  await store.upsertUser({ id: 'unnamed' })
  const unnamedInvite = await store.createInvite('p1', { role: 'viewer', expiresInDays: 3, createdBy: 'user:unnamed' })
  const unnamedView = (await call('GET', '/auth/projects/p1/members', { sh: 'sh-wang' })).data.invites.find(item => item.id === unnamedInvite.id)
  expect(unnamedView).not.toHaveProperty('createdBy')
  expect((await call('DELETE', `/auth/projects/p1/invites/${invite.data.id}`, { bearer: ownerToken })).data).toEqual({ revoked: true })
  expect(await store.findInvite(invite.data.token)).toBeNull()

  // The last owner cannot step down or leave; once someone else is owner, they can.
  expect((await call('PUT', '/auth/projects/p1/members/u1', { body: { role: 'member' }, bearer: ownerToken })).status).toBe(409)
  expect((await call('DELETE', '/auth/projects/p1/members/u1', { bearer: ownerToken, language: 'en' })).data).toEqual({ error: 'A project needs at least one owner. Make someone else an owner first.', code: 'PROJECT_LAST_OWNER' })
  expect((await call('DELETE', '/auth/projects/p1/members/u1', { bearer: ownerToken })).status).toBe(409)
  await call('PUT', '/auth/projects/p1/members/u2', { body: { role: 'owner' }, bearer: ownerToken })
  expect((await call('PUT', '/auth/projects/p1/members/u1', { body: { role: 'viewer' }, bearer: ownerToken })).status).toBe(200)
  expect((await call('GET', '/auth/projects/p1/members', { bearer: ownerToken })).status).toBe(403)
  expect((await call('DELETE', '/auth/projects/p1/members/u1', { bearer: liToken })).data).toEqual({ removed: true })
  expect(await store.roleOf('p1', 'u1')).toBeNull()

  // Admins manage every project, even ones they are not a member of.
  expect((await call('GET', '/auth/projects/p2/members', { bearer: bossToken })).data.project.name).toBe('北山酒店')
  expect((await call('GET', '/auth/projects/missing/members', { bearer: bossToken })).status).toBe(404)
  expect((await call('GET', '/auth/projects/p1/members', { bearer: 'zyu_forged' })).status).toBe(401)
})

test('personal spaces reject member and invitation management, including old invites', async t => {
  const store = createMemoryIdentityStore(), org = createMemoryOrgStore(), server = express()
  const projects = [{ id: 'personal', name: '王小明的个人空间', client: '个人空间' }, { id: 'personal2', name: '李四的个人空间', client: '个人空间' }, { id: 'p1', name: '示例咖啡', client: '示例咖啡' }]
  const people = { 'sh-wang': { id: 'u1', name: '王小明' }, 'sh-li': { id: 'u2', name: '李四' } }
  const accounts = createMemoryAccountStore({ identity: store })
  server.use(express.json())
  registerIdentityRoutes(server, {
    store, org, accounts, passwordParams: FAST_PASSWORD_PARAMS, projects: async () => projects, publicBase: () => 'https://dazi.test/api/ov-platform',
  })
  const listener = await new Promise(resolve => { const s = server.listen(0, '127.0.0.1', () => resolve(s)) })
  t.onTestFinished(() => listener.close())
  const browsers = localBrowsers({ store, accounts, base: `http://127.0.0.1:${listener.address().port}/api`, people })
  const call = async (method, path, { body, sh, bearer } = {}) => {
    const response = await fetch(`http://127.0.0.1:${listener.address().port}${path}`, { method, headers: { 'Content-Type': 'application/json', ...(sh ? await browsers.as(sh) : {}), ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    return { status: response.status, data: await response.json() }
  }
  await store.upsertUser(people['sh-wang']); await store.upsertUser(people['sh-li'])
  await store.setMember('personal', 'u1', 'owner', 'system:personal-space')
  await store.setMember('personal2', 'u2', 'owner', 'system:personal-space')
  const department = await org.createDepartment({ name: '个人空间授权测试' })
  await org.setDepartmentMember(department.id, 'u1', 'head')
  const invite = await store.createInvite('personal', { role: 'member', expiresInDays: 7, createdBy: 'legacy' })
  const owner = (await store.createToken('u1')).token
  for (const request of [
    ['GET', '/api/auth/projects/personal/members', { bearer: owner }],
    ['PUT', '/api/auth/projects/personal/members/u2', { bearer: owner, body: { role: 'member' } }],
    ['POST', '/api/auth/projects/personal/invites', { bearer: owner, body: { role: 'member', expiresInDays: 7 } }],
    ['GET', '/api/kb-projects/personal/members'],
    ['PUT', '/api/kb-projects/personal/members/u2', { body: { role: 'member' } }],
    ['DELETE', '/api/kb-projects/personal/members/u2'],
    ['POST', '/api/kb-projects/personal/invites', { body: { role: 'member', expiresInDays: 7 } }],
  ]) expect((await call(request[0], request[1], request[2])).status).toBe(403)
  expect((await call('DELETE', `/api/kb-projects/personal/invites/${invite.id}`)).status).toBe(403)
  expect((await call('POST', '/api/identity/grants', { body: { subjectType: 'user', subjectId: 'u2', resourceType: 'project', resourceId: 'personal', role: 'member' } })).status).toBe(403)
  expect((await call('POST', `/api/auth/departments/${department.id}/grants`, { bearer: owner, body: { projectId: 'personal', role: 'member' } })).status).toBe(403)
  expect((await call('POST', '/api/identity/grants', { body: { subjectType: 'department', subjectId: department.id, resourceType: 'client', resourceId: '个人空间', role: 'member' } })).status).toBe(403)
  const subjectGrants = await call('GET', '/api/identity/grants?subjectType=user&subjectId=u1')
  expect(subjectGrants.data.grants.some(grant => grant.resourceId === 'personal')).toBe(false)
  const accepted = await call('POST', '/api/auth/invites/accept', { sh: 'sh-li', body: { token: invite.token } })
  expect(accepted.status).toBe(403)
  expect(await store.roleOf('personal', 'u2')).toBeNull()
  // Owning just a personal space is still enough to find a colleague by name: the Skill starts groups and invites seats
  // through this route, and that is open to everyone who has installed it. Only adding people to the space is refused.
  expect((await call('GET', '/api/auth/users?q=王', { bearer: (await store.createToken('u2')).token })).data.users).toMatchObject([{ id: 'u1', name: expect.stringContaining('王') }])
  // A regular project keeps its existing management path.
  await store.setMember('p1', 'u1', 'owner', 'admin')
  expect((await call('POST', '/api/auth/projects/p1/invites', { bearer: owner, body: { role: 'member', expiresInDays: 7 } })).status).toBe(201)
})

test('anyone signed in creates a project and owns it; only admins name another owner', async t => {
  const store = createMemoryIdentityStore(), server = express(), projects = [{ id: 'p1', name: '示例咖啡', client: '示例咖啡' }]
  server.use(express.json())
  registerIdentityRoutes(server, {
    store, publicBase: () => 'http://x/api', projects: async () => projects,
    createProject: async input => { const project = { id: `p${projects.length + 1}`, ...input }; projects.push(project); return project },
  })
  const listener = await new Promise(resolve => { const s = server.listen(0, '127.0.0.1', () => resolve(s)) })
  t.onTestFinished(() => listener.close())
  const post = async (token, body) => {
    const r = await fetch(`http://127.0.0.1:${listener.address().port}/api/auth/projects`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    return { status: r.status, data: await r.json() }
  }
  await store.upsertUser({ id: 'boss', name: '管理员' }); await store.updateUser('boss', { isAdmin: true }); await store.upsertUser({ id: 'u2', name: '李四' })
  const boss = (await store.createToken('boss')).token, li = (await store.createToken('u2')).token
  expect((await post(li, { name: '示例汽车甲', client: '示例甲汽车公司', ownerId: 'boss' })).status).toBe(403)
  expect((await post(li, { name: '示例咖啡 ', client: '示例咖啡' })).status).toBe(409)
  const own = await post(li, { name: '示例数码', client: '示例数码' })
  expect(own.status).toBe(201)
  expect(await store.roleOf(own.data.project.id, 'u2')).toBe('owner')
  expect((await post(boss, { name: '示例汽车甲' })).data.error).toMatch(/客户/)
  expect((await post(boss, { name: '示例汽车甲', client: '示例甲汽车公司', ownerId: 'ghost' })).status).toBe(404)
  const made = await post(boss, { name: '示例汽车甲', client: '示例甲汽车公司', industry: '汽车', ownerId: 'u2' })
  expect(made).toEqual({ status: 201, data: { project: { id: 'p3', name: '示例汽车甲', client: '示例甲汽车公司', industry: '汽车' } } })
  expect(await store.roleOf('p3', 'u2')).toBe('owner')
})

test('project access accepts personal tokens and system keys, with live roles', async () => {
  const identity = createMemoryIdentityStore()
  const f = await projectFixture({ identity })
  await identity.upsertUser({ id: 'u1', name: '甲' }); await identity.upsertUser({ id: 'u2', name: '乙' }); await identity.upsertUser({ id: 'boss', name: '管理员' })
  // 乙 reads Chinese: a refusal for them is said in Chinese even where a route passes the message on as it is.
  await identity.setLocale('u2', 'zh-CN')
  const t1 = (await identity.createToken('u1')).token, t2 = (await identity.createToken('u2')).token, tb = (await identity.createToken('boss')).token
  await identity.setMember(f.p.id, 'u1', 'member', 'admin'); await identity.setMember(f.p.id, 'u2', 'viewer', 'admin')
  await identity.updateUser('boss', { isAdmin: true })

  const member = await f.access.resolve(f.p.id, `Bearer ${t1}`)
  expect(member.principal).toMatchObject({ kind: 'user', id: 'u1', role: 'member' })
  expect(member.members.map(m => m.spaceId)).toEqual(['a', 'b'])
  expect(() => f.access.requireWrite(member)).not.toThrow()
  const viewer = await f.access.resolve(f.p.id, `Bearer ${t2}`)
  expect(thrown(() => f.access.requireWrite(viewer)).words).toMatch(/只读/)
  expect(thrown(() => f.access.requireWrite(viewer))).toMatchObject({ code: 'PROJECT_READ_ONLY', statusCode: 403, words: '你是这个项目的只读成员，不能写入' })
  expect(thrown(() => f.access.requireWrite(viewer), 'en')).toMatchObject({ code: 'PROJECT_READ_ONLY', words: "You're a read-only member of this project, so you can't write to it." })
  await expect(f.access.resolve(f.q.id, `Bearer ${t1}`)).rejects.toMatchObject({ statusCode: 403, code: 'NOT_PROJECT_MEMBER' })
  expect((await f.access.resolve(f.q.id, `Bearer ${tb}`)).principal.role).toBe('owner')
  // Removing a member takes effect on the next call, without touching the token.
  await identity.removeMember(f.p.id, 'u1')
  await expect(f.access.resolve(f.p.id, `Bearer ${t1}`)).rejects.toMatchObject({ statusCode: 403 })

  const sys = await identity.createSystemClient({ name: '热点', readProjects: [f.p.id], writeProjects: [] })
  const scope = await f.access.resolve(f.p.id, `Bearer ${sys.key}`)
  expect(scope.principal).toMatchObject({ kind: 'system', name: '热点', role: 'viewer' })
  expect(thrown(() => f.access.requireWrite(scope, { allowSystem: true }))).toMatchObject({ code: 'SYSTEM_KEY_READ_ONLY', words: expect.stringMatching(/只读/) })
  expect(() => f.access.requireWrite(scope)).toThrow(/context\/import/)
  expect(thrown(() => f.access.requireWrite(scope))).toMatchObject({ code: 'SYSTEM_KEY_IMPORT_ONLY', words: '系统密钥只能通过 context/import 写入' })
  await expect(f.access.resolve(f.q.id, `Bearer ${sys.key}`)).rejects.toMatchObject({ statusCode: 403, code: 'NOT_PROJECT_MEMBER' })
  // The legacy project credential keeps working during the transition.
  expect((await f.access.resolve(f.p.id, `Bearer ${f.credential}`)).principal).toMatchObject({ kind: 'project', role: 'member' })
})

test('through the project routes: viewers read but cannot write, system keys only import', async t => {
  const { registerProjectSkillRoutes } = await import('../server/knowledge-base-project-skill-routes.mjs')
  const identity = createMemoryIdentityStore()
  const f = await projectFixture({ identity })
  // 乙 reads Chinese: the project Skill routes still pass an error's message on as it is, said in their language.
  await identity.upsertUser({ id: 'u1', name: '甲' }); await identity.upsertUser({ id: 'u2', name: '乙' }); await identity.setLocale('u2', 'zh-CN')
  const member = (await identity.createToken('u1')).token, viewer = (await identity.createToken('u2')).token
  await identity.setMember(f.p.id, 'u1', 'member', 'admin'); await identity.setMember(f.p.id, 'u2', 'viewer', 'admin')
  const sys = (await identity.createSystemClient({ name: 'AI审稿', readProjects: [f.p.id], writeProjects: [f.p.id] })).key
  const imports = []
  const context = { search: async () => ({ resources: [] }), import: async (s, body) => { imports.push([s.principal.kind, body.title]); return { saved: true } } }
  const contextRepository = { create: async () => ({ id: 'c1' }), remove: async () => ({ removed: true }) }
  const app = express()
  registerProjectSkillRoutes(app, { access: f.access, resources: {}, operations: {}, writeContent: async () => ({}), sync: {}, contextRepository, strategyBridge: {}, chats: {}, context })
  const listener = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  t.onTestFinished(() => listener.close())
  const base = `http://127.0.0.1:${listener.address().port}/api/kb-projects/${f.p.id}/skill-api`
  const call = async (token, method, path, body) => {
    const res = await fetch(base + path, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Accept-Language': 'zh-CN' }, body: body && JSON.stringify(body) })
    return { status: res.status, data: await res.json() }
  }
  const doc = { title: '会议纪要', content: '# 纪要', tags: ['会议'] }
  expect((await call(viewer, 'POST', '/context/search', { query: 'x' })).status).toBe(200)
  expect(await call(viewer, 'POST', '/context/import', doc)).toMatchObject({ status: 403, data: { error: expect.stringMatching(/只读/), code: 'PROJECT_READ_ONLY' } })
  expect((await call(viewer, 'DELETE', '/contexts/c1')).status).toBe(403)
  expect((await call(member, 'POST', '/context/import', doc)).status).toBe(200)
  expect((await call(sys, 'POST', '/context/import', doc)).status).toBe(200)
  expect((await call(sys, 'DELETE', '/contexts/c1')).status).toBe(403)
  expect(imports).toEqual([['user', '会议纪要'], ['system', '会议纪要']])
})

test('a system key lists, searches and creates the projects it pushes into', async t => {
  const store = createMemoryIdentityStore(), app = express()
  const projects = [{ id: 'p1', name: '示例咖啡', client: '示例咖啡', industry: '咖啡' }, { id: 'p2', name: '北山酒店', client: '北山酒店', industry: '酒店' }]
  const createProject = vi.fn(async input => {
    if (projects.some(p => p.name === input.name)) throw Object.assign(new Error('项目名称已存在'), { statusCode: 409 })
    const project = { id: `p${projects.length + 1}`, ...input }; projects.push(project); return project
  })
  app.use(express.json())
  registerIdentityRoutes(app, {
    store, publicBase: () => 'http://x/api',
    projects: async () => projects, createProject,
  })
  const listener = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  t.onTestFinished(() => listener.close())
  // A system that asks in Chinese unless a test says otherwise.
  const call = async (key, method = 'GET', path = '', body, language = 'zh-CN') => {
    const r = await fetch(`http://127.0.0.1:${listener.address().port}/api/auth/system/projects${path}`, { method, headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'Accept-Language': language }, body: body && JSON.stringify(body) })
    return { status: r.status, data: await r.json() }
  }
  const all = (await store.createSystemClient({ name: '评论服务', readProjects: '*', writeProjects: '*' })).key
  expect((await call(all)).data).toEqual({ system: '评论服务', projects: [
    { id: 'p1', name: '示例咖啡', client: '示例咖啡', industry: '咖啡', writable: true },
    { id: 'p2', name: '北山酒店', client: '北山酒店', industry: '酒店', writable: true }] })
  expect((await call(all, 'GET', '?q=咖啡')).data.projects.map(p => p.id)).toEqual(['p1'])
  expect((await call(all, 'GET', `?q=${encodeURIComponent('北山')}`)).data.projects.map(p => p.id)).toEqual(['p2'])

  // Create when nothing matches; asking again returns the same project instead of a second one.
  const made = await call(all, 'POST', '', { name: '示例汽车甲', client: '示例甲汽车公司', industry: '汽车' })
  expect(made).toEqual({ status: 201, data: { created: true, project: { id: 'p3', name: '示例汽车甲', client: '示例甲汽车公司', industry: '汽车', writable: true } } })
  expect(createProject).toHaveBeenCalledWith({ name: '示例汽车甲', client: '示例甲汽车公司', industry: '汽车', description: '由 评论服务 创建' })
  expect(await call(all, 'POST', '', { name: ' 示例汽车甲 ', client: '示例甲汽车公司' })).toMatchObject({ status: 200, data: { created: false, project: { id: 'p3' } } })
  expect(createProject).toHaveBeenCalledTimes(1)
  expect(await call(all, 'POST', '', { name: '新项目' })).toMatchObject({ status: 400, data: { error: expect.stringMatching(/客户/), code: 'PROJECT_CLIENT_REQUIRED' } })
  expect(await call(all, 'POST', '', { name: '新项目' }, 'en')).toEqual({ status: 400, data: { error: words('en', 'projects.clientRequired.system'), code: 'PROJECT_CLIENT_REQUIRED' } })
  expect((await call(all, 'POST', '', { name: 'x', client: 'y', extra: 'z' })).status).toBe(400)
  // An owner nobody has is refused before anything is created; a known one runs the new project.
  expect(await call(all, 'POST', '', { name: '无人', client: '某品牌', owner: '查无此人' })).toMatchObject({ status: 404, data: { error: expect.stringMatching(/负责人/), code: 'PROJECT_OWNER_NOT_FOUND' } })
  expect(await call(all, 'POST', '', { name: '无人', client: '某品牌', owner: '查无此人' }, 'en')).toEqual({ status: 404, data: { error: 'No owner called “查无此人” was found. They need to have signed in to Dazi first.', code: 'PROJECT_OWNER_NOT_FOUND' } })
  expect(createProject).toHaveBeenCalledTimes(1)
  await store.upsertUser({ id: 'u9', name: '赖小南' })
  expect(await call(all, 'POST', '', { name: '云间咖啡', client: '云间咖啡', owner: '赖小南' })).toMatchObject({ status: 201, data: { created: true, project: { id: 'p4' }, owner: { id: 'u9', name: '赖小南' } } })
  expect((await store.listMembers('p4')).map(m => [m.userId, m.role])).toEqual([['u9', 'owner']])

  // A key limited to some projects reads only those and cannot create new ones.
  const one = (await store.createSystemClient({ name: '热点', readProjects: ['p2'], writeProjects: [] })).key
  expect((await call(one)).data.projects).toEqual([{ id: 'p2', name: '北山酒店', client: '北山酒店', industry: '酒店', writable: false }])
  expect((await call(one, 'POST', '', { name: '再来一个', client: '某客户' })).status).toBe(403)
  expect((await call('zys_bad')).status).toBe(401)
  expect(await call('zys_bad', 'GET', '', undefined, 'en')).toEqual({ status: 401, data: { error: "This system key isn't valid or has been switched off.", code: 'SYSTEM_KEY_INVALID' } })
  // Made without a description in English, a project says which system made it, in English.
  await call(all, 'POST', '', { name: 'Spring launch', client: 'Riverside Bakery' }, 'en')
  expect(createProject).toHaveBeenLastCalledWith({ name: 'Spring launch', client: 'Riverside Bakery', industry: '', description: 'Created by 评论服务' })
})

test('a system key binds only its own plugin, only to projects it may write', async t => {
  const store = createMemoryIdentityStore(), app = express()
  const projects = [{ id: 'p1', name: '示例咖啡', client: '示例咖啡' }, { id: 'p2', name: '北山酒店', client: '北山酒店' }]
  const bindings = new Map()
  const catalog = [
    { id: 'example-reviews', name: '示例评论服务', projectParams: { apiKey: { type: 'string', secret: true }, spaceId: { type: 'string' } }, systems: ['评论服务', '评论服务-青禾'], available: true },
    { id: 'example-trends', name: '趋势服务', projectParams: {}, systems: ['趋势服务'], available: true },
  ]
  // Stands in for setProjectPlugin: a credential is sealed when given, kept when { $keep: true }.
  const set = vi.fn(async (projectId, pluginId, params, enabled) => {
    const old = bindings.get(`${projectId}/${pluginId}`)?.params ?? {}
    const stored = { ...params, apiKey: params.apiKey?.$keep ? old.apiKey : `sealed:${params.apiKey}` }
    bindings.set(`${projectId}/${pluginId}`, { pluginId, params: stored, enabled })
    return { pluginId, params: { ...stored, apiKey: { $secret: true } }, enabled }
  })
  app.use(express.json())
  registerIdentityRoutes(app, {
    store, publicBase: () => 'http://x/api', projects: async () => projects,
    projectPlugins: { catalog: () => catalog, list: async projectId => [...bindings.entries()].filter(([k]) => k.startsWith(`${projectId}/`)).map(([, v]) => v), set },
  })
  const listener = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  t.onTestFinished(() => listener.close())
  const put = async (key, path, body) => {
    const r = await fetch(`http://127.0.0.1:${listener.address().port}/api/auth/system/projects/${path}`, { method: 'PUT', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    return { status: r.status, data: await r.json() }
  }
  const reviews = (await store.createSystemClient({ name: '评论服务', readProjects: '*', writeProjects: '*' })).key
  const body = { params: { apiKey: 'zwk_prod_1', spaceId: 's1' }, enabled: true }
  const bound = await put(reviews, 'p1/plugins/example-reviews', body)
  expect(bound).toEqual({ status: 200, data: { pluginId: 'example-reviews', bound: true, enabled: true, available: true, params: { apiKey: { $secret: true }, spaceId: 's1' } } })
  expect(JSON.stringify(bound)).not.toContain('zwk_prod_1')
  // The same call again succeeds the same way (retries are safe).
  expect(await put(reviews, 'p1/plugins/example-reviews', body)).toEqual(bound)
  // Switched off without parameters: the stored ones stay, credential included.
  expect(await put(reviews, 'p1/plugins/example-reviews', { enabled: false })).toMatchObject({ status: 200, data: { enabled: false, bound: true } })
  expect(bindings.get('p1/example-reviews')).toEqual({ pluginId: 'example-reviews', params: { apiKey: 'sealed:zwk_prod_1', spaceId: 's1' }, enabled: false })
  expect(await put(reviews, 'p2/plugins/example-reviews', { enabled: false })).toEqual({ status: 200, data: { pluginId: 'example-reviews', bound: false, enabled: false, available: true } })
  expect((await put(reviews, 'p2/plugins/example-reviews', { enabled: true })).status).toBe(400)
  // Another system's plugin, an unknown plugin or project, a project out of reach, a bad key: refused.
  expect((await put(reviews, 'p1/plugins/example-trends', { params: {}, enabled: true })).status).toBe(403)
  expect((await put(reviews, 'p1/plugins/nope', body)).status).toBe(404)
  expect((await put(reviews, 'p9/plugins/example-reviews', body)).status).toBe(404)
  expect((await put(reviews, 'p1/plugins/example-reviews', { ...body, enabled: 'yes' })).status).toBe(400)
  const reader = (await store.createSystemClient({ name: '评论服务-青禾', readProjects: ['p2'], writeProjects: [] })).key
  expect((await put(reader, 'p2/plugins/example-reviews', body)).status).toBe(403)
  expect((await put(reader, 'p1/plugins/example-reviews', body)).status).toBe(404)
  expect((await put('zys_bad', 'p1/plugins/example-reviews', body)).status).toBe(401)
  expect(set).toHaveBeenCalledTimes(3)
})

test('a system key reads its plugin binding without changing it', async t => {
  const store = createMemoryIdentityStore(), app = express()
  const projects = [{ id: 'p1', name: '示例咖啡', client: '示例咖啡' }, { id: 'p2', name: '北山酒店', client: '北山酒店' }]
  const bindings = [
    { pluginId: 'example-metrics', params: { scopes: [{ name: '主账户', advertiserId: 'a1' }, { name: '备用账户', advertiserId: 'a2' }] }, enabled: 1 },
    { pluginId: 'example-reviews', params: { apiKey: { $secret: 'cipher-reviews' }, spaceId: 's1' }, enabled: true },
    // Saved before credentials were sealed: plain text in the shared place and inside a scope.
    { pluginId: 'legacy-xhs', params: { apiKey: 'plain-shared', spaceId: 's0', scopes: [{ name: '旧范围', spaceId: 's9', apiKey: 'plain-scoped' }] }, enabled: true },
    // A row no save would produce: `scopes` as one object, a credential nested under it, an empty credential.
    { pluginId: 'broken-xhs', params: { apiKey: '', scopes: { name: '坏范围', apiKey: 'plain-odd', inner: [{ apiKey: 'plain-deep' }] } }, enabled: true },
  ]
  const catalog = [
    { id: 'example-metrics', name: '指标服务广告', projectParams: { scopes: { type: 'array' } }, systems: ['指标服务', '指标服务-青禾'], available: true, reason: '待授权' },
    { id: 'example-reviews', name: '示例评论服务', projectParams: { apiKey: { type: 'string', secret: true }, spaceId: { type: 'string' } }, systems: ['评论服务'], available: true },
    { id: 'legacy-xhs', name: '旧凭据插件', projectParams: { apiKey: { type: 'string', secret: true }, spaceId: { type: 'string' } }, systems: ['评论服务'], available: true },
    { id: 'broken-xhs', name: '坏数据插件', projectParams: { apiKey: { type: 'string', secret: true } }, systems: ['评论服务'], available: true },
    { id: 'other-plugin', name: '其他插件', projectParams: {}, systems: ['趋势服务'], available: true },
  ]
  const list = vi.fn(async projectId => projectId === 'p1' ? structuredClone(bindings) : [])
  app.use(express.json())
  registerIdentityRoutes(app, {
    store, publicBase: () => 'http://x/api', projects: async () => projects,
    projectPlugins: { catalog: () => catalog, list, set: async () => { throw new Error('unused') } },
  })
  const listener = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  t.onTestFinished(() => listener.close())
  const get = async (key, path) => {
    const r = await fetch(`http://127.0.0.1:${listener.address().port}/api/auth/system/projects/${path}`, { headers: { Authorization: `Bearer ${key}` } })
    return { status: r.status, text: await r.text() }
  }
  const reviews = (await store.createSystemClient({ name: '评论服务', readProjects: '*', writeProjects: '*' })).key
  // Reading needs only read scope: 指标服务 here may write nothing.
  const metricsClient = await store.createSystemClient({ name: '指标服务', readProjects: '*', writeProjects: [] }), metrics = metricsClient.key
  const reader = (await store.createSystemClient({ name: '指标服务-青禾', readProjects: ['p2'], writeProjects: [] })).key
  const other = (await store.createSystemClient({ name: '趋势服务', readProjects: '*', writeProjects: '*' })).key
  const before = structuredClone(bindings)
  const bound = await get(metrics, 'p1/plugins/example-metrics')
  expect(bound.status).toBe(200)
  expect(JSON.parse(bound.text)).toEqual({ pluginId: 'example-metrics', bound: true, enabled: true, available: true, reason: '待授权', params: { scopes: [
    { name: '主账户', advertiserId: 'a1' }, { name: '备用账户', advertiserId: 'a2' },
  ] } })
  const credential = await get(reviews, 'p1/plugins/example-reviews')
  expect(JSON.parse(credential.text)).toMatchObject({ pluginId: 'example-reviews', bound: true, params: { apiKey: { $secret: true }, spaceId: 's1' } })
  expect(credential.text).not.toContain('cipher-reviews')
  const legacy = await get(reviews, 'p1/plugins/legacy-xhs')
  expect(JSON.parse(legacy.text).params).toEqual({ apiKey: { $secret: true }, spaceId: 's0', scopes: [{ name: '旧范围', spaceId: 's9', apiKey: { $secret: true } }] })
  expect(legacy.text).not.toContain('plain-')
  const broken = await get(reviews, 'p1/plugins/broken-xhs')
  expect(JSON.parse(broken.text).params).toEqual({ apiKey: '', scopes: { name: '坏范围', apiKey: { $secret: true }, inner: [{ apiKey: { $secret: true } }] } })
  expect(broken.text).not.toContain('plain-')
  expect(bindings).toEqual(before)
  const unbound = await get(metrics, 'p2/plugins/example-metrics')
  expect(unbound.status).toBe(200)
  expect(JSON.parse(unbound.text)).toEqual({ pluginId: 'example-metrics', bound: false, enabled: false, available: true })
  expect((await get(other, 'p1/plugins/example-metrics')).status).toBe(403)
  expect((await get(reviews, 'p1/plugins/example-metrics')).status).toBe(403)
  expect((await get(reader, 'p1/plugins/example-metrics')).status).toBe(404)
  expect((await get(metrics, 'p1/plugins/nope')).status).toBe(404)
  // A key that was switched off reads nothing.
  await store.updateSystemClient(metricsClient.id, { enabled: false })
  expect((await get(metrics, 'p1/plugins/example-metrics')).status).toBe(401)
  expect(list).toHaveBeenCalledWith('p1')
})

test('a system finds the 搭子 project it bound by its own project id', async t => {
  const store = createMemoryIdentityStore(), app = express()
  const projects = [{ id: 'p1', name: '示例咖啡', client: '示例咖啡' }, { id: 'p2', name: '北山酒店', client: '北山酒店' }, { id: 'p3', name: '青大', client: '青大' }]
  const catalog = [
    { id: 'example-reviews', name: '示例评论服务', projectParams: { spaceId: { type: 'string' } }, systems: ['评论服务'], projectKey: 'spaceId', available: true },
    { id: 'example-trends', name: '趋势服务', projectParams: { projectId: { type: 'string' } }, systems: ['趋势服务'], available: true },
  ]
  const rows = [{ projectId: 'p1', pluginId: 'example-reviews', params: { spaceId: 's1' } }, { projectId: 'p2', pluginId: 'example-reviews', params: { scopes: [{ name: '主号', spaceId: 's2' }] } },
    { projectId: 'p3', pluginId: 'example-reviews', params: { spaceId: 's1' } }]
  const findByKey = vi.fn(async (pluginId, key, value) => rows.filter(r => r.pluginId === pluginId && (r.params[key] === value || r.params.scopes?.some(s => s[key] === value))).map(r => ({ projectId: r.projectId, enabled: true })))
  app.use(express.json())
  registerIdentityRoutes(app, {
    store, publicBase: () => 'http://x/api', projects: async () => projects,
    projectPlugins: { catalog: () => catalog, list: async () => [], set: async () => { throw new Error('unused') }, findByKey },
  })
  const listener = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  t.onTestFinished(() => listener.close())
  const get = async (key, query) => {
    const r = await fetch(`http://127.0.0.1:${listener.address().port}/api/auth/system/projects?${new URLSearchParams(query)}`, { headers: { Authorization: `Bearer ${key}` } })
    return { status: r.status, data: await r.json() }
  }
  // Reads p1 and p2 only: p3 carries the same id but is out of reach.
  const reviews = (await store.createSystemClient({ name: '评论服务', readProjects: ['p1', 'p2'], writeProjects: ['p1'] })).key
  expect((await get(reviews, { plugin: 'example-reviews', key: 's1' })).data.projects).toEqual([{ id: 'p1', name: '示例咖啡', client: '示例咖啡', industry: '', writable: true }])
  expect((await get(reviews, { plugin: 'example-reviews', key: ' s2 ' })).data.projects.map(p => p.id)).toEqual(['p2'])
  expect((await get(reviews, { plugin: 'example-reviews', key: 's9' })).data.projects).toEqual([])
  expect(findByKey).toHaveBeenCalledWith('example-reviews', 'spaceId', 's1')
  // Both or neither; only the plugin's own systems; only plugins that declare projectKey.
  expect((await get(reviews, { plugin: 'example-reviews' })).status).toBe(400)
  expect((await get(reviews, { plugin: 'example-reviews', key: '' })).status).toBe(400)
  expect((await get(reviews, { plugin: 'example-trends', key: 'x' })).status).toBe(403)
  expect((await get(reviews, { plugin: 'nope', key: 'x' })).status).toBe(404)
  const trends = (await store.createSystemClient({ name: '趋势服务', readProjects: '*', writeProjects: '*' })).key
  expect((await get(trends, { plugin: 'example-trends', key: 'x' })).status).toBe(400)
  // Without plugin and key the listing is unchanged.
  expect((await get(reviews, {})).data.projects.map(p => p.id)).toEqual(['p1', 'p2'])
})

test('department heads look after their own department tree through personal tokens, without being admins', async t => {
  const store = createMemoryIdentityStore(), org = createMemoryOrgStore(), server = express()
  const projects = [{ id: 'p1', name: '示例咖啡', client: '示例咖啡' }, { id: 'p2', name: '北山', client: '北山' }]
  server.use(express.json())
  registerIdentityRoutes(server, {
    store, org, publicBase: () => 'http://x/api', projects: async () => projects,
    createProject: async input => { const project = { id: `p${projects.length + 1}`, ...input }; projects.push(project); return project },
  })
  const listener = await new Promise(resolve => { const s = server.listen(0, '127.0.0.1', () => resolve(s)) })
  t.onTestFinished(() => listener.close())
  const call = async (token, method, path, body) => {
    const r = await fetch(`http://127.0.0.1:${listener.address().port}/api/auth${path}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })
    return { status: r.status, data: await r.json() }
  }
  for (const [id, name] of [['head', '部门负责人'], ['m', '组员'], ['out', '外人']]) await store.upsertUser({ id, name })
  const [head, out] = [(await store.createToken('head')).token, (await store.createToken('out')).token]
  const dept = await org.createDepartment({ name: '策划部' })
  await org.setDepartmentMember(dept.id, 'head', 'head')

  expect((await call(out, 'GET', '/departments')).data.departments).toEqual([])
  expect((await call(head, 'GET', '/departments')).data.departments.map(d => d.name)).toEqual(['策划部'])

  // Sub-groups only under a department they head; top-level departments stay with admins.
  expect((await call(head, 'POST', '/departments', { name: '内容组' })).status).toBe(403)
  expect((await call(out, 'POST', '/departments', { name: '内容组', parentId: dept.id })).status).toBe(403)
  const group = await call(head, 'POST', '/departments', { name: '内容组', parentId: dept.id })
  expect(group.status).toBe(201)
  expect(projects.find(p => p.departmentId === group.data.department.id)).toMatchObject({ name: '内容组' })
  expect((await call(head, 'GET', '/departments')).data.departments.map(d => d.name).sort()).toEqual(['内容组', '策划部'])

  // People: add, keep at least one head, outsiders refused, unknown people asked to sign in first.
  expect((await call(head, 'PUT', `/departments/${dept.id}/members/m`, { role: 'member' })).status).toBe(200)
  expect((await call(out, 'PUT', `/departments/${dept.id}/members/out`, { role: 'head' })).status).toBe(403)
  expect((await call(head, 'PUT', `/departments/${dept.id}/members/ghost`, { role: 'member' })).status).toBe(404)
  expect((await call(head, 'DELETE', `/departments/${dept.id}/members/head`)).status).toBe(409)
  expect((await call(head, 'PUT', `/departments/${dept.id}/members/head`, { role: 'member' })).status).toBe(409)
  expect((await call(head, 'DELETE', `/departments/${dept.id}/members/m`)).status).toBe(200)

  // Grants: only projects the head owns; a granted project's members can then be managed by the head.
  await store.setMember('p1', 'head', 'owner', 'admin')
  expect((await call(head, 'POST', `/departments/${dept.id}/grants`, { projectId: 'p2', role: 'member' })).status).toBe(403)
  expect((await call(head, 'POST', `/departments/${dept.id}/grants`, { projectId: 'p1', role: 'member' })).status).toBe(201)
  expect((await call(head, 'GET', '/departments')).data.departments.find(d => d.name === '策划部').projects).toEqual([{ id: 'p1', name: '示例咖啡', role: 'member' }])
  expect((await call(head, 'GET', '/projects/p2/members')).status).toBe(403)
  await org.setGrant({ subjectType: 'department', subjectId: dept.id, resourceType: 'project', resourceId: 'p2', role: 'viewer', createdBy: 'admin' })
  expect((await call(head, 'GET', '/projects/p2/members')).status).toBe(200)
  expect((await call(head, 'PUT', '/projects/p2/members/m', { role: 'member' })).status).toBe(200)
  expect((await call(out, 'GET', '/projects/p2/members')).status).toBe(403)
  expect((await call(head, 'GET', `/users?q=${encodeURIComponent('组员')}`)).status).toBe(200)
})

test('a personal space follows the name of its owner, at once on rename and on the next visit for earlier renames', async t => {
  const store = createMemoryIdentityStore(), kb = createMemoryKnowledgeBaseProjectStore(), server = express()
  const live = async () => (await kb.snapshot()).projects.filter(p => !p.deletedAt)
  let renameFails = false
  server.use(express.json())
  registerIdentityRoutes(server, {
    store, publicBase: () => 'http://x/api', projects: live,
    createProject: input => kb.create(input),
    renameProject: (id, input) => renameFails ? Promise.reject(new Error('db down')) : kb.rename(id, input),
  })
  const listener = await new Promise(resolve => { const s = server.listen(0, '127.0.0.1', () => resolve(s)) })
  t.onTestFinished(() => listener.close())
  const call = async (token, method, path, body) => {
    const r = await fetch(`http://127.0.0.1:${listener.address().port}/api/auth${path}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })
    return { status: r.status, data: await r.json() }
  }
  const space = async id => (await live()).find(p => p.id === id)
  // Everyone here reads Chinese (their own setting), so their spaces are named in Chinese.
  const person = async (id, name) => { await store.upsertUser({ id, name }); await store.setLocale(id, 'zh-CN') }
  await person('u-anfu', '安福杰尼')
  await person('u-wang-0001', '示例用户甲')
  const [anfu, wang] = [(await store.createToken('u-anfu')).token, (await store.createToken('u-wang-0001')).token]
  // 王's space dates from when spaces were stored under their name; 安福's is new and stored under its id.
  const wangSpace = (await kb.create({ name: '示例用户甲的个人空间', client: '个人空间' })).id
  await store.setMember(wangSpace, 'u-wang-0001', 'owner', 'system:personal-space')
  const anfuSpace = (await call(anfu, 'GET', '/me')).data.personalSpace
  expect((await call(wang, 'GET', '/me')).data.personalSpace).toBe(wangSpace)
  expect(await space(anfuSpace)).toMatchObject({ name: '安福杰尼的个人空间', storageName: anfuSpace })

  // dazi.py name: the space is renamed in the same call; its id and its directory stay.
  const renamed = await call(anfu, 'PATCH', '/me', { name: 'alice' })
  expect(renamed.data).toEqual({ user: { id: 'u-anfu', name: 'alice', needsName: false }, personalSpace: { id: anfuSpace, name: 'alice的个人空间' } })
  expect(await space(anfuSpace)).toMatchObject({ name: 'alice的个人空间', storageName: anfuSpace, client: '个人空间', description: expect.stringContaining('alice的个人知识') })
  expect((await call(anfu, 'GET', '/me')).data.projects).toEqual([{ id: anfuSpace, name: 'alice的个人空间', client: '个人空间', role: 'owner', personalSpace: true }])
  expect((await live()).filter(p => p.client === '个人空间')).toHaveLength(2)

  // Renamed before this existed (the name changed, the space did not): the next visit brings it in line, once.
  await store.updateUser('u-wang-0001', { name: '王小明' })
  const visit = await call(wang, 'GET', '/me')
  expect(visit.data.personalSpace).toBe(wangSpace)
  expect(visit.data.projects.map(p => p.name)).toEqual(['王小明的个人空间'])
  expect(await space(wangSpace)).toMatchObject({ name: '王小明的个人空间', storageName: '示例用户甲的个人空间', revision: 2 })
  await call(wang, 'GET', '/me')
  expect((await space(wangSpace)).revision).toBe(2)

  // A name whose space is stored by id is free again once its owner has moved on.
  await person('u-new-7788', '安福杰尼')
  expect((await call((await store.createToken('u-new-7788')).token, 'GET', '/me')).data.projects.map(p => p.name)).toEqual(['安福杰尼的个人空间'])
  // One whose content is still stored under the old name keeps that name taken until it has been moved.
  await person('u-new-9900', '示例用户甲')
  const newcomer = await call((await store.createToken('u-new-9900')).token, 'GET', '/me')
  expect(newcomer.data.projects.map(p => p.name)).toEqual(['示例用户甲的个人空间（9900）'])
  expect((await space(newcomer.data.personalSpace)).storageName).toBe(newcomer.data.personalSpace)
  // Renaming to a name whose space exists also falls back to the numbered one, and stays there on later visits.
  expect((await call(wang, 'PATCH', '/me', { name: 'alice' })).data.personalSpace).toEqual({ id: wangSpace, name: 'alice的个人空间（0001）' })
  await call(wang, 'GET', '/me')
  expect(await space(wangSpace)).toMatchObject({ name: 'alice的个人空间（0001）', storageName: '示例用户甲的个人空间', revision: 3 })

  // A failed rename never blocks the person: the name is saved and the space keeps working under its old name.
  renameFails = true
  const failed = await call(anfu, 'PATCH', '/me', { name: '安森' })
  expect(failed.status).toBe(200)
  expect(failed.data).toMatchObject({ user: { name: '安森' }, personalSpace: { id: anfuSpace, name: 'alice的个人空间' } })
  renameFails = false
  expect((await call(anfu, 'GET', '/me')).data.projects.map(p => p.name)).toEqual(['安森的个人空间'])
})

test('a personal space is named in its owner\'s language, kept while either language\'s name is theirs, and shown in the reader\'s', async t => {
  const store = createMemoryIdentityStore(), kb = createMemoryKnowledgeBaseProjectStore(), server = express()
  const live = async () => (await kb.snapshot()).projects.filter(p => !p.deletedAt)
  server.use(express.json())
  registerIdentityRoutes(server, {
    store, publicBase: () => 'http://x/api', projects: live, createProject: input => kb.create(input), renameProject: (id, input) => kb.rename(id, input),
  })
  const listener = await new Promise(resolve => { const s = server.listen(0, '127.0.0.1', () => resolve(s)) })
  t.onTestFinished(() => listener.close())
  // `language`: what the caller shows (X-Dazi-Lang); without it the person's own setting decides.
  const call = async (token, method, path, { body, language } = {}) => {
    const r = await fetch(`http://127.0.0.1:${listener.address().port}/api/auth${path}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(language ? { 'X-Dazi-Lang': language } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
    return { status: r.status, data: await r.json() }
  }
  const person = async (id, name, locale) => { await store.upsertUser({ id, name }); await store.setLocale(id, locale); return (await store.createToken(id)).token }
  const space = async id => (await live()).find(p => p.id === id)
  // 王小明 reads Chinese and Dana English: each space is made in its owner's language, description included.
  const wang = await person('u-wang', '王小明', 'zh-CN'), dana = await person('u-dana', 'Dana', 'en')
  const wangSpace = (await call(wang, 'GET', '/me')).data.personalSpace, danaSpace = (await call(dana, 'GET', '/me')).data.personalSpace
  expect(await space(wangSpace)).toMatchObject({ name: '王小明的个人空间', description: '王小明的个人知识：入职笔记、工作心得、常用资料，只有本人可看（管理员可维护）' })
  expect(await space(danaSpace)).toMatchObject({ name: "Dana's personal space", description: words('en', 'projects.personalSpace.description', { name: 'Dana' }) })
  // Each is shown in the language it is read in: the Chinese one to its owner reading English, the English one to its
  // owner reading Chinese. What is kept is the name it was made with.
  expect((await call(wang, 'GET', '/me', { language: 'en' })).data.projects).toEqual([{ id: wangSpace, name: "王小明's personal space", client: '个人空间', role: 'owner', personalSpace: true }])
  expect((await call(dana, 'GET', '/me', { language: 'zh-CN' })).data.projects.map(p => p.name)).toEqual(['Dana的个人空间'])
  expect((await space(wangSpace)).name).toBe('王小明的个人空间')
  expect((await space(danaSpace)).name).toBe("Dana's personal space")
  // A name of the owner's own in either language stays: choosing English renames the old Chinese name to nothing.
  await store.setLocale('u-wang', 'en')
  const kept = (await space(wangSpace)).revision
  expect((await call(wang, 'GET', '/me')).data.projects.map(p => p.name)).toEqual(["王小明's personal space"])
  expect(await space(wangSpace)).toMatchObject({ name: '王小明的个人空间', revision: kept })
  // Renamed, the space follows in the language the person now reads.
  expect((await call(wang, 'PATCH', '/me', { body: { name: 'Wang Xiaoming' } })).data.personalSpace).toEqual({ id: wangSpace, name: "Wang Xiaoming's personal space" })
  expect(await space(wangSpace)).toMatchObject({ name: "Wang Xiaoming's personal space", description: words('en', 'projects.personalSpace.description', { name: 'Wang Xiaoming' }) })
  expect((await call(dana, 'PATCH', '/me', { body: { name: '丹娜' }, language: 'zh-CN' })).data.personalSpace).toEqual({ id: danaSpace, name: '丹娜的个人空间' })
  // The numbered name when the plain one is taken, in the owner's language, and shown in the reader's.
  const namesake = await person('u-other-7788', 'Wang Xiaoming', 'en')
  const third = (await call(namesake, 'GET', '/me')).data.personalSpace
  expect((await space(third)).name).toBe("Wang Xiaoming's personal space (7788)")
  expect((await call(namesake, 'GET', '/me', { language: 'zh-CN' })).data.projects.map(p => p.name)).toEqual(['Wang Xiaoming的个人空间（7788）'])
  expect((await live()).filter(p => p.client === '个人空间')).toHaveLength(3)
})

test('everyone signed in with a name gets one private personal space, found by ownership and hidden from admins lists', async t => {
  const store = createMemoryIdentityStore(), server = express()
  const projects = [{ id: 'p1', name: '示例咖啡', client: '示例咖啡' }]
  server.use(express.json())
  registerIdentityRoutes(server, {
    store, publicBase: () => 'http://x/api', projects: async () => projects,
    createProject: async input => { const project = { id: `p${projects.length + 1}`, ...input }; projects.push(project); return project },
  })
  const listener = await new Promise(resolve => { const s = server.listen(0, '127.0.0.1', () => resolve(s)) })
  t.onTestFinished(() => listener.close())
  const call = async (token, method, path, body) => {
    const r = await fetch(`http://127.0.0.1:${listener.address().port}/api/auth${path}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })
    return { status: r.status, data: await r.json() }
  }
  // They read Chinese (their own setting), so their spaces are named in Chinese.
  for (const [id, name] of [['new1', '小李'], ['7300000000000001', '7300000000000001'], ['boss', '管理员']]) { await store.upsertUser({ id, name, isAdmin: id === 'boss' }); await store.setLocale(id, 'zh-CN') }
  const [li, nameless, boss] = [(await store.createToken('new1')).token, (await store.createToken('7300000000000001')).token, (await store.createToken('boss')).token]

  // No department, no project: the first call creates the space; later calls (in parallel too) reuse it.
  const [first, again] = await Promise.all([call(li, 'GET', '/me'), call(li, 'GET', '/me')])
  expect(first.data.personalSpace).toBeTruthy()
  expect(again.data.personalSpace).toBe(first.data.personalSpace)
  expect(projects.filter(p => p.client === '个人空间')).toEqual([expect.objectContaining({ name: '小李的个人空间' })])
  expect(first.data.projects).toEqual([{ id: first.data.personalSpace, name: '小李的个人空间', client: '个人空间', role: 'owner', personalSpace: true }])

  // Renaming does not create a second space; a person still showing a number gets none until they set a name.
  await store.updateUser('new1', { name: '李四' })
  expect((await call(li, 'GET', '/me')).data.personalSpace).toBe(first.data.personalSpace)
  expect((await call(nameless, 'GET', '/me')).data.personalSpace).toBeUndefined()

  // Admins can still reach it by id, but their list only shows their own space; nobody creates one by hand.
  const admin = await call(boss, 'GET', '/me')
  expect(admin.data.projects.filter(p => p.personalSpace).map(p => p.name)).toEqual(['管理员的个人空间'])
  expect((await call(li, 'POST', '/projects', { name: '另一个', client: '个人空间' })).status).toBe(400)

  // The space belongs to its owner by default, so user management shows no project to manage.
  const identity = async path => (await fetch(`http://127.0.0.1:${listener.address().port}/api/identity/users${path}`)).json()
  expect((await identity('/new1/access')).access).toEqual([])
  expect((await identity('?q=李四')).users).toEqual([expect.objectContaining({ id: 'new1', projects: [] })])
})

test('personal spaces are made a few at a time: one who waits too long signs in without one, and gets it next time', async t => {
  // One at a time and a short wait, so the second newcomer is turned away while the first space is being made.
  const store = createMemoryIdentityStore({ personalSpaceSlots: 1, personalSpaceWaitMs: 50 }), kb = createMemoryKnowledgeBaseProjectStore(), app = express()
  const live = async () => (await kb.snapshot()).projects.filter(p => !p.deletedAt)
  const people = { a: { id: 'u-a', name: '甲新' }, b: { id: 'u-b', name: '乙新' } }
  const { sessions, as } = await signedInBrowsers(store, people)
  app.use(express.json())
  registerIdentityRoutes(app, {
    store, sessions, projects: live, publicBase: () => 'http://x/api', panelLink: async () => '/app#t=x',
    createProject: async input => { const project = await kb.create(input); await new Promise(resolve => setTimeout(resolve, 200)); return project },
  })
  const listener = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  t.onTestFinished(() => listener.close())
  const ticket = word => fetch(`http://127.0.0.1:${listener.address().port}/api/auth/panel-ticket`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...as(word) }, body: '{}' })
  const spaceOf = async id => (await store.projectsOf(id)).filter(m => m.role === 'owner')
  const first = ticket('a')
  await new Promise(resolve => setTimeout(resolve, 20))
  const started = Date.now(), second = await ticket('b')
  // Turned away after the wait, not after the first one's 200 ms: and still signed in.
  expect(second.status).toBe(200)
  expect(Date.now() - started).toBeLessThan(190)
  expect(await spaceOf('u-b')).toEqual([])
  expect((await first).status).toBe(200)
  expect(await spaceOf('u-a')).toHaveLength(1)
  expect(store.personalSpaceAdmission).toMatchObject({ busy: 0, waiting: 0 })
  // The next sign-in makes it; nobody ends up with two.
  expect((await ticket('b')).status).toBe(200)
  await Promise.all([ticket('a'), ticket('b')])
  expect(await spaceOf('u-a')).toHaveLength(1)
  expect(await spaceOf('u-b')).toHaveLength(1)
  expect((await live()).filter(p => p.client === '个人空间')).toHaveLength(2)
  expect(store.personalSpaceAdmission).toMatchObject({ busy: 0, waiting: 0 })
})

test('a personal space whose owner could not be written is taken back, so the next sign-in makes it under the plain name', async t => {
  const store = createMemoryIdentityStore(), kb = createMemoryKnowledgeBaseProjectStore(), server = express()
  const live = async () => (await kb.snapshot()).projects.filter(p => !p.deletedAt)
  const spaces = async () => (await live()).filter(p => p.client === '个人空间')
  // The owner row fails to be written (the database drops the connection between the two writes), a given number of
  // times; or it is written and only the answer is lost.
  const setMember = store.setMember, removeMember = store.removeMember
  let ownerFails = 0, answerLost = 0, removeLost = 0, removeFails = false, removeTries = 0, memberRemoveFails = 0
  store.setMember = async (...args) => {
    if (args[3] !== 'system:personal-space') return setMember(...args)
    if (ownerFails > 0) { ownerFails--; throw new Error('db down') }
    const written = await setMember(...args)
    if (answerLost > 0) { answerLost--; throw new Error('connection lost after commit') }
    return written
  }
  store.removeMember = async (...args) => {
    if (memberRemoveFails > 0) { memberRemoveFails--; throw new Error('db blip') }
    return removeMember(...args)
  }
  // Taking the space back: fails outright, or goes through with only its answer lost.
  const removeProject = async (id, revision) => {
    removeTries++
    if (removeFails) throw new Error('db still down')
    const removed = await kb.remove(id, revision)
    if (removeLost > 0) { removeLost--; throw new Error('connection lost after commit') }
    return removed
  }
  server.use(express.json())
  registerIdentityRoutes(server, {
    store, publicBase: () => 'http://x/api', projects: live,
    createProject: input => kb.create(input), renameProject: (id, input) => kb.rename(id, input), removeProject,
  })
  const listener = await new Promise(resolve => { const s = server.listen(0, '127.0.0.1', () => resolve(s)) })
  t.onTestFinished(() => listener.close())
  const me = async token => {
    const r = await fetch(`http://127.0.0.1:${listener.address().port}/api/auth/me`, { headers: { Authorization: `Bearer ${token}` } })
    return { status: r.status, data: await r.json() }
  }
  // People who read Chinese (their own setting): their spaces are named in Chinese.
  const person = async (id, name) => { await store.upsertUser({ id, name }); await store.setLocale(id, 'zh-CN'); return (await store.createToken(id)).token }
  const spacesOf = async name => (await spaces()).filter(p => p.name.startsWith(name))
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
  t.onTestFinished(() => logged.mockRestore())
  const events = () => logged.mock.calls.map(c => { try { return JSON.parse(c[0]) } catch { return c[0] } })
  // Whatever went wrong, the next sign-in makes the one space under the plain name, owned by this person alone.
  const madeNextTime = async (token, id, name) => {
    const made = (await me(token)).data.personalSpace
    expect(await spacesOf(name)).toEqual([expect.objectContaining({ id: made, name: `${name}的个人空间` })])
    expect((await store.projectsOf(id)).map(m => ({ ...m }))).toEqual([{ projectId: made, role: 'owner' }])
  }

  // Signed in all the same, without a space; and no ownerless one is left behind holding the name.
  const chen = await person('u-chen', '陈新')
  ownerFails = 1
  const failed = await me(chen)
  expect(failed.status).toBe(200)
  expect(failed.data.personalSpace).toBeUndefined()
  expect(await spaces()).toEqual([])
  await madeNextTime(chen, 'u-chen', '陈新')

  // Written after all, only the answer lost: the space is taken back and its owner row with it, so nothing is left
  // pointing at a space that is gone.
  const wu = await person('u-wu', '吴新')
  answerLost = 1
  expect((await me(wu)).data.personalSpace).toBeUndefined()
  expect(await spacesOf('吴新')).toEqual([])
  expect(await store.projectsOf('u-wu')).toEqual([])
  await madeNextTime(wu, 'u-wu', '吴新')

  // Taking it back went through with only its answer lost, and removing the row met a moment without the database:
  // each is asked again, and the space and its row are both gone all the same.
  const sun = await person('u-sun', '孙新')
  answerLost = 1; removeLost = 1; memberRemoveFails = 1
  expect((await me(sun)).data.personalSpace).toBeUndefined()
  expect(await spacesOf('孙新')).toEqual([])
  expect(await store.projectsOf('u-sun')).toEqual([])
  expect(events()).toEqual([])
  await madeNextTime(sun, 'u-sun', '孙新')

  // If taking it back never goes through, the sign-in still does; it is asked a few times, then the leftover is logged
  // for someone to clear up.
  const zhou = await person('u-zhou', '周新')
  ownerFails = 1; removeFails = true; removeTries = 0
  expect((await me(zhou)).status).toBe(200)
  removeFails = false
  expect(removeTries).toBe(3)
  const leftover = (await spacesOf('周新'))[0]
  expect(leftover).toMatchObject({ name: '周新的个人空间' })
  expect(events()).toContainEqual({ event: 'vault.personal_space.orphaned', userId: 'u-zhou', projectId: leftover.id, error: 'db still down' })

  // If the space is gone but its row cannot be removed, that is logged too; the row points at nothing, so the next
  // sign-in still makes the one space.
  const zheng = await person('u-zheng', '郑新')
  answerLost = 1; memberRemoveFails = 3
  expect((await me(zheng)).data.personalSpace).toBeUndefined()
  memberRemoveFails = 0
  const gone = (await store.projectsOf('u-zheng')).map(m => m.projectId)
  expect(gone).toHaveLength(1)
  expect(events()).toContainEqual({ event: 'vault.personal_space.member_left', userId: 'u-zheng', projectId: gone[0], error: 'db blip' })
  const made = (await me(zheng)).data.personalSpace
  expect(made).not.toBe(gone[0])
  expect(await spacesOf('郑新')).toEqual([expect.objectContaining({ id: made, name: '郑新的个人空间' })])
})
