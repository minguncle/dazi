// @vitest-environment node
import { testDatabase } from './test/mysql-database.mjs'
import { afterAll, beforeAll, describe, it, expect } from 'vitest'
import mysql from 'mysql2/promise'
import dotenv from 'dotenv'
import { canRead, canWrite, createIdentityStore, json, migrateIdentity } from '../server/identity-store.mjs'
import { createOrgStore, migrateOrg } from '../server/org-store.mjs'
import { createKnowledgeBaseProjectStore, migrateKnowledgeBaseProjects } from '../server/knowledge-base-project-store.mjs'
import { registerIdentityRoutes } from '../server/identity-routes.mjs'
import express from 'express'
import { signedInBrowsers } from './test/web-session.mjs'

it('reads JSON columns whether the driver returns text or already-parsed values', () => {
  expect(json('["p1"]')).toEqual(['p1'])
  expect(json('"*"')).toBe('*')
  expect(json('*')).toBe('*')
  expect(json(['p1'])).toEqual(['p1'])
})

it.skipIf(process.env.RUN_KB_PROJECT_DB_TEST !== 'true')('keeps people, tokens, members, invites and system keys in MySQL', async () => {
  if (process.env.KB_PROJECT_TEST_ENV) dotenv.config({ path: process.env.KB_PROJECT_TEST_ENV, quiet: true })
  const options = { host: process.env.MYSQL_HOST || '127.0.0.1', port: Number(process.env.MYSQL_PORT || 3306), user: process.env.MYSQL_USER || 'root', password: process.env.MYSQL_PASSWORD || '' }
  const database = testDatabase('identity_test')
  const admin = await mysql.createConnection(options)
  let pool
  try {
    await admin.query(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4`)
    pool = mysql.createPool({ ...options, database, connectionLimit: 3 })
    await migrateIdentity(pool)
    await migrateIdentity(pool)
    const store = createIdentityStore(pool)

    await store.upsertUser({ id: 'u1', name: '王小明', enterprise: '示例组织' })
    const token = await store.createToken('u1', '笔记本')
    expect((await store.findToken(token.token)).user).toMatchObject({ id: 'u1', name: '王小明' })
    // The language a person chose (docs/i18n.md): kept on the account, read with it, cleared back to following the browser.
    expect(await store.getUser('u1')).not.toHaveProperty('locale')
    await store.setLocale('u1', 'en')
    expect((await store.getUser('u1')).locale).toBe('en')
    expect((await store.findToken(token.token)).user.locale).toBe('en')
    await expect(store.setLocale('u1', 'fr')).rejects.toMatchObject({ code: 'LOCALE_INVALID' })
    expect((await store.getUser('u1')).locale).toBe('en')
    await store.setLocale('u1', null)
    expect(await store.getUser('u1')).not.toHaveProperty('locale')
    // The language the person's last visit came to, for what is sent to them with no request: kept apart from the
    // choice, written only when it changes, and anything else is not kept.
    expect(await store.getUser('u1')).not.toHaveProperty('seenLocale')
    expect(await store.noteSeenLocale('u1', 'zh-CN')).toBe(true)
    expect(await store.noteSeenLocale('u1', 'zh-CN')).toBe(false)
    expect(await store.noteSeenLocale('u1', 'fr')).toBe(false)
    expect(await store.getUser('u1')).toMatchObject({ seenLocale: 'zh-CN' })
    expect(await store.getUser('u1')).not.toHaveProperty('locale')
    expect((await store.findToken(token.token)).user.seenLocale).toBe('zh-CN')
    await store.setMember('p1', 'u1', 'viewer', 'admin')
    expect(await store.roleOf('p1', 'u1')).toBe('viewer')
    const invite = await store.createInvite('p1', { role: 'member', expiresInDays: 7, createdBy: 'admin' })
    const listedInvites = await store.listInvites('p1')
    expect(await store.tokenActive('u1', token.id)).toBe(true)
    expect(await store.tokenActive('u2', token.id)).toBe(false)
    await store.revokeToken('u1', token.id)
    expect(await store.tokenActive('u1', token.id)).toBe(false)
    expect(listedInvites).toHaveLength(1)
    expect(listedInvites[0]).toMatchObject({ id: invite.id, role: 'member', createdBy: 'admin' })
    expect(listedInvites[0]).not.toHaveProperty('token')
    expect(listedInvites[0]).not.toHaveProperty('tokenHash')
    const [inviteColumns] = await pool.query("SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=? AND TABLE_NAME='kb_project_invites'", [database])
    expect(inviteColumns.map(row => row.COLUMN_NAME)).toEqual(expect.arrayContaining(['token_hash']))
    expect(inviteColumns.map(row => row.COLUMN_NAME)).not.toContain('token_encrypted')
    expect(await store.acceptInvite(invite.token, 'u1')).toEqual({ projectId: 'p1', role: 'viewer' })
    expect((await store.listInvites('p1'))[0].usedCount).toBe(0)
    await store.upsertUser({ id: 'u2', name: '李四' })
    expect(await store.acceptInvite(invite.token, 'u2')).toEqual({ projectId: 'p1', role: 'member' })
    expect((await store.listInvites('p1'))[0].usedCount).toBe(1)
    expect(await Promise.all([store.acceptInvite(invite.token, 'u1'), store.acceptInvite(invite.token, 'u1')])).toEqual([
      { projectId: 'p1', role: 'viewer' }, { projectId: 'p1', role: 'viewer' },
    ])
    await store.removeMember('p1', 'u2')
    expect(await store.acceptInvite(invite.token, 'u2')).toEqual({ projectId: 'p1', role: 'member' })
    expect((await store.listInvites('p1'))[0].usedCount).toBe(2)
    await store.upsertUser({ id: 'u3', name: '王五' }); await store.upsertUser({ id: 'u4', name: '赵六' }); await store.upsertUser({ id: 'u5', name: '钱七' })
    const alternateA = await store.createInvite('p1', { role: 'member', maxUses: 2 })
    const alternateB = await store.createInvite('p1', { role: 'viewer', maxUses: 2 })
    const alternateResults = await Promise.all([store.acceptInvite(alternateA.token, 'u5'), store.acceptInvite(alternateB.token, 'u5')])
    expect(alternateResults).toHaveLength(2)
    expect(alternateResults.every(result => result.projectId === 'p1')).toBe(true)
    const [alternateMembers] = await pool.query('SELECT user_id FROM kb_project_members WHERE project_id=? AND user_id=?', ['p1', 'u5'])
    expect(alternateMembers).toHaveLength(1)
    const alternateInvites = await store.listInvites('p1')
    expect(alternateInvites.filter(row => [alternateA.id, alternateB.id].includes(row.id)).reduce((sum, row) => sum + row.usedCount, 0)).toBe(1)
    const limited = await store.createInvite('p1', { role: 'member', maxUses: 1 })
    const limitedResults = await Promise.allSettled([store.acceptInvite(limited.token, 'u3'), store.acceptInvite(limited.token, 'u4')])
    expect(limitedResults.filter(result => result.status === 'fulfilled')).toHaveLength(1)
    expect(limitedResults.filter(result => result.status === 'rejected')).toHaveLength(1)
    expect((await store.listInvites('p1')).find(row => row.id === limited.id).usedCount).toBe(1)
    const expired = await store.createInvite('p1', { role: 'member', expiresInDays: 1 })
    await pool.query('UPDATE kb_project_invites SET expires_at=? WHERE id=?', [new Date(Date.now() - 1), expired.id])
    await expect(store.acceptInvite(expired.token, 'u1')).rejects.toMatchObject({ statusCode: 404 })
    await store.revokeInvite('p1', invite.id)
    await expect(store.acceptInvite(invite.token, 'u1')).rejects.toMatchObject({ statusCode: 404 })


    // "All projects" is stored as the JSON string "*", which the driver hands back as a bare *.
    const all = await store.createSystemClient({ name: '示例分析', readProjects: '*', writeProjects: '*' })
    const scoped = await store.createSystemClient({ name: '示例投放', readProjects: ['p1'], writeProjects: [] })
    expect(await store.listSystemClients()).toEqual([
      expect.objectContaining({ name: '示例分析', readProjects: '*', writeProjects: '*' }),
      expect.objectContaining({ name: '示例投放', readProjects: ['p1'], writeProjects: [] }),
    ])
    const found = await store.findSystemClient(all.key)
    expect(canWrite(found, 'any-project')).toBe(true)
    expect(canRead(await store.findSystemClient(scoped.key), 'p2')).toBe(false)
    expect(await store.updateSystemClient(scoped.id, { readProjects: '*', writeProjects: '*' })).toMatchObject({ readProjects: '*', writeProjects: '*' })
    expect(await store.updateSystemClient(scoped.id, { writeProjects: ['p1'] })).toMatchObject({ readProjects: '*', writeProjects: ['p1'] })
  } finally {
    await pool?.end()
    await admin.query(`DROP DATABASE IF EXISTS \`${database}\``)
    await admin.end()
  }
}, 60000)

it.skipIf(process.env.RUN_KB_PROJECT_DB_TEST !== 'true')('keeps departments, grants and promotions in MySQL, and moves the interim department text once', async () => {
  if (process.env.KB_PROJECT_TEST_ENV) dotenv.config({ path: process.env.KB_PROJECT_TEST_ENV, quiet: true })
  const options = { host: process.env.MYSQL_HOST || '127.0.0.1', port: Number(process.env.MYSQL_PORT || 3306), user: process.env.MYSQL_USER || 'root', password: process.env.MYSQL_PASSWORD || '' }
  const database = testDatabase('org_test')
  const admin = await mysql.createConnection(options)
  let pool
  try {
    await admin.query(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4`)
    pool = mysql.createPool({ ...options, database, connectionLimit: 3 })
    await migrateIdentity(pool)
    // A test environment that ran the interim version has kb_users.department filled in.
    await pool.query('ALTER TABLE kb_users ADD COLUMN department VARCHAR(64) NULL')
    const identity = createIdentityStore(pool)
    await identity.upsertUser({ id: 'u1', name: '王小明' }); await identity.upsertUser({ id: 'u2', name: '李四' })
    await pool.query("UPDATE kb_users SET department='AI解决方案部门' WHERE id='u1'")
    await migrateOrg(pool)
    await migrateOrg(pool)
    const org = createOrgStore(pool)
    const [ai] = await org.listDepartments()
    expect(ai).toMatchObject({ name: 'AI解决方案部门', parentId: null })
    expect(await org.membershipsOf('u1')).toEqual([{ departmentId: ai.id, role: 'member' }])
    expect((await pool.query("SELECT department FROM kb_users WHERE id='u1'"))[0][0].department).toBeNull()

    const dev = await org.createDepartment({ name: '开发', parentId: ai.id })
    await expect(org.updateDepartment(ai.id, { parentId: dev.id })).rejects.toMatchObject({ statusCode: 409 })
    await expect(org.createDepartment({ name: '开发', parentId: ai.id })).rejects.toMatchObject({ statusCode: 409 })
    await org.setDepartmentMember(dev.id, 'u2', 'head')
    await org.setUserDepartments('u2', [dev.id, ai.id])
    expect((await org.membershipsOf('u2')).sort((a, b) => a.role.localeCompare(b.role))).toEqual([{ departmentId: dev.id, role: 'head' }, { departmentId: ai.id, role: 'member' }])
    await expect(org.deleteDepartment(ai.id)).rejects.toMatchObject({ statusCode: 409 })

    const grant = await org.setGrant({ subjectType: 'department', subjectId: ai.id, resourceType: 'project', resourceId: 'p1', role: 'viewer', createdBy: 'admin' })
    expect((await org.setGrant({ subjectType: 'department', subjectId: ai.id, resourceType: 'project', resourceId: 'p1', role: 'member' })).id).toBe(grant.id)
    await org.setGrant({ subjectType: 'user', subjectId: 'u2', resourceType: 'client', resourceId: '示例咖啡', role: 'owner' })
    expect((await org.grantsForSubjects([{ type: 'department', id: ai.id }, { type: 'user', id: 'u2' }])).map(g => [g.resourceType, g.role]).sort()).toEqual([['client', 'owner'], ['project', 'member']])
    await org.removeGrant(grant.id)
    expect(await org.listGrants({ resourceType: 'project', resourceId: 'p1' })).toEqual([])

    const asked = await org.createPromotion({ projectId: 'p1', uri: 'viking://resources/客户/示例咖啡/示例咖啡/沉淀/x', title: 'x', target: 'department', departmentId: dev.id, requestedBy: { kind: 'user', id: 'u2', name: '李四' }, note: '好用' })
    expect((await org.createPromotion({ projectId: 'p1', uri: asked.uri, title: 'x', target: 'department', departmentId: dev.id, requestedBy: { kind: 'user', id: 'u2', name: '李四' } })).id).toBe(asked.id)
    expect(await org.decidePromotion(asked.id, { status: 'approved', decidedBy: { id: 'u1', name: '王小明' } })).toMatchObject({ status: 'approved', decidedBy: { name: '王小明' } })
    await expect(org.decidePromotion(asked.id, { status: 'rejected', decidedBy: { id: 'u1', name: '王小明' } })).rejects.toMatchObject({ statusCode: 409 })
    expect((await org.listPromotions({ status: 'approved' })).map(p => p.id)).toEqual([asked.id])
    await org.deleteDepartment(dev.id)
    expect(await org.membershipsOf('u2')).toEqual([{ departmentId: ai.id, role: 'member' }])
  } finally {
    await pool?.end()
    await admin.query(`DROP DATABASE IF EXISTS \`${database}\``)
    await admin.end()
  }
}, 60000)

// Two instances on one database (both serve sign-ins): the same person's first sign-in
// reaches both at once. Making the project is slowed down so the two would overlap without the lock; one space only.
// The 30 seconds are for the sign-ins only. Making the database, both migrations and dropping it again are DDL, which
// on a busy build machine take far longer than idle (the migrations alone 29 s and the drop 12.6 s, against 7 s for the
// whole test idle), so all 30 s could go before the first sign-in was sent. They run in this group's own hooks, 120 s
// each, like the other database steps. Nothing about the sign-ins has more time than before.
describe.skipIf(process.env.RUN_KB_PROJECT_DB_TEST !== 'true')('two instances on one database', () => {
  // Cleaning up after this group. Vitest does not cancel a setup that timed out: it is told to start nothing new and
  // given 10 s to stop. Servers a timed-out test left open are closed before the pool. The drop gets 120 s of its own
  // (a drop still running then is reported and its connection destroyed), the other steps 10 s each; only the
  // database this run made is dropped; every step is tried even if one before it failed; the file fails on any of them.
  let options, database, admin, pool, setup, databaseCreated = false, stopping = false
  const servers = []
  const within = (promise, ms, what) => {
    let timer
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error(`${what}超过 ${ms / 1000} 秒`), { late: true })), ms) })
    return Promise.race([promise, late]).finally(() => clearTimeout(timer))
  }
  const step = (what, run) => { if (stopping) throw new Error(`收尾已经开始，不再${what}`); return run() }
  // The test's finally and afterAll may both close the servers registered by then: they share one closing (one per test
  // attempt) instead of the second finding the list empty and going straight on. afterAll waits for it at most 10 s,
  // then reports that and goes on to close the pool.
  let closing = null
  const closeServers = () => {
    closing ??= (async () => {
      const results = await Promise.allSettled(servers.splice(0).map(server => new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve())
        server.closeAllConnections()
      })))
      const failed = results.filter(result => result.status === 'rejected').map(result => result.reason)
      if (failed.length) throw failed.length === 1 ? failed[0] : new AggregateError(failed, '测试服务有几个没关上')
    })()
    return closing
  }
  beforeAll(async () => {
    setup = (async () => {
      if (process.env.KB_PROJECT_TEST_ENV) dotenv.config({ path: process.env.KB_PROJECT_TEST_ENV, quiet: true })
      options = { host: process.env.MYSQL_HOST || '127.0.0.1', port: Number(process.env.MYSQL_PORT || 3306), user: process.env.MYSQL_USER || 'root', password: process.env.MYSQL_PASSWORD || '' }
      database = testDatabase('identity_test')
      admin = await step('连库', () => mysql.createConnection(options))
      await step('建库', () => admin.query(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4`))
      databaseCreated = true
      pool = mysql.createPool({ ...options, database, connectionLimit: 8 })
      await step('迁移身份存储', () => migrateIdentity(pool))
      await step('迁移项目存储', () => migrateKnowledgeBaseProjects(pool))
    })()
    await setup
  }, 120_000)
  afterAll(async () => {
    stopping = true
    const errors = []
    try { await within(setup?.catch(() => {}), 10_000, '等准备阶段停下') } catch (error) { errors.push(error) }
    try { await within(closeServers(), 10_000, '关测试服务') } catch (error) { errors.push(error) }
    try { await within(pool?.end(), 10_000, '关连接池') } catch (error) { errors.push(error) }
    let dropStuck = false
    try { if (databaseCreated) await within(admin.query(`DROP DATABASE IF EXISTS \`${database}\``), 120_000, '删库') } catch (error) { errors.push(error); dropStuck = Boolean(error.late) }
    try { if (dropStuck) admin.destroy(); else await within(admin?.end(), 10_000, '关管理连接') } catch (error) { errors.push(error) }
    if (errors.length) throw errors.length === 1 ? errors[0] : new AggregateError(errors, '收尾有几步没做成')
  }, 180_000)

  it('two instances signing the same person in at once make one personal space', async () => {
    closing = null
    try {
      const created = []
      // One person signed in in one browser; the session is good on either instance.
      const { sessions, as } = await signedInBrowsers(createIdentityStore(pool), { w: { id: 'u-race', name: '周新' } })
      const instance = async () => {
        const store = createIdentityStore(pool), kb = createKnowledgeBaseProjectStore(pool), app = express()
        const live = async () => (await kb.snapshot()).projects.filter(p => !p.deletedAt)
        app.use(express.json())
        registerIdentityRoutes(app, {
          store, sessions, projects: live, publicBase: () => 'http://x/api', panelLink: async () => '/app#t=x',
          createProject: async input => { const project = await kb.create(input); created.push(project.id); await new Promise(resolve => setTimeout(resolve, 800)); return project },
        })
        const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
        servers.push(server)
        // A browser that reads Chinese: the space is named in the language of the sign-in that makes it.
        return { live, ticket: () => fetch(`http://127.0.0.1:${server.address().port}/api/auth/panel-ticket`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Accept-Language': 'zh-CN', ...as('w') }, body: '{}' }) }
      }
      const [a, b] = [await instance(), await instance()]
      // B arrives while A has made the project and not yet the membership: the window the lock closes.
      const later = (ms, go) => new Promise(resolve => setTimeout(resolve, ms)).then(go)
      const answers = await Promise.all([a.ticket(), later(400, b.ticket), later(450, a.ticket), b.ticket()])
      expect(answers.map(r => r.status)).toEqual([200, 200, 200, 200])
      expect(created).toHaveLength(1)
      const spaces = (await a.live()).filter(p => p.client === '个人空间')
      expect(spaces.map(p => p.name)).toEqual(['周新的个人空间'])
      expect(await createIdentityStore(pool).projectsOf('u-race')).toEqual([{ projectId: spaces[0].id, role: 'owner' }])
      // Signing in again, on either instance, makes nothing more.
      await Promise.all([a.ticket(), b.ticket()])
      expect(created).toHaveLength(1)
    } finally {
      // Close both servers (requests still open are cut) before afterAll closes the pool under them.
      await closeServers()
    }
  }, 30000)
})

// The application pool has 5 connections (database.mjs). Eight newcomers signing in at the same moment on one instance
// must all get through, each with exactly one space, and give every connection back: a lock held on a pooled connection
// while the work under it needs the pool too must never take the whole pool.
it.skipIf(process.env.RUN_KB_PROJECT_DB_TEST !== 'true')('eight first sign-ins at once on a pool of five all finish, one space each, no connection kept', async () => {
  if (process.env.KB_PROJECT_TEST_ENV) dotenv.config({ path: process.env.KB_PROJECT_TEST_ENV, quiet: true })
  const options = { host: process.env.MYSQL_HOST || '127.0.0.1', port: Number(process.env.MYSQL_PORT || 3306), user: process.env.MYSQL_USER || 'root', password: process.env.MYSQL_PASSWORD || '' }
  const database = testDatabase('identity_test')
  const admin = await mysql.createConnection(options)
  let pool, server
  try {
    await admin.query(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4`)
    // As in database.mjs: five connections, callers wait for one.
    pool = mysql.createPool({ ...options, database, waitForConnections: true, connectionLimit: 5 })
    await migrateIdentity(pool)
    await migrateKnowledgeBaseProjects(pool)
    const store = createIdentityStore(pool), kb = createKnowledgeBaseProjectStore(pool), app = express()
    const live = async () => (await kb.snapshot()).projects.filter(p => !p.deletedAt)
    const people = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`w${i}`, { id: `u-crowd-${i}`, name: `新同事${i}` }]))
    app.use(express.json())
    const { sessions, as } = await signedInBrowsers(store, people)
    registerIdentityRoutes(app, {
      store, sessions, projects: live, publicBase: () => 'http://x/api', panelLink: async () => '/app#t=x',
      createProject: async input => { const project = await kb.create(input); await new Promise(resolve => setTimeout(resolve, 150)); return project },
    })
    server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
    const ticket = word => fetch(`http://127.0.0.1:${server.address().port}/api/auth/panel-ticket`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...as(word) }, body: '{}', signal: AbortSignal.timeout(20_000) })
    const started = Date.now()
    const answers = await Promise.all(Object.keys(people).map(ticket))
    expect(answers.map(r => r.status)).toEqual(Array(8).fill(200))
    expect(Date.now() - started).toBeLessThan(20_000)
    // Anyone the queue turned away made no space this time and gets it on the next sign-in; nobody gets two.
    await Promise.all(Object.keys(people).map(ticket))
    const spaces = (await live()).filter(p => p.client === '个人空间')
    for (const person of Object.values(people)) {
      const owned = (await store.projectsOf(person.id)).filter(m => spaces.some(s => s.id === m.projectId))
      expect(owned, person.name).toHaveLength(1)
    }
    expect(spaces).toHaveLength(8)
    // Every connection is back in the pool.
    expect(pool.pool._allConnections.length - pool.pool._freeConnections.length).toBe(0)
  } finally {
    server?.close()
    await pool?.end()
    await admin.query(`DROP DATABASE IF EXISTS \`${database}\``)
    await admin.end()
  }
}, 60000)
