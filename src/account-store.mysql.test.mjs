// @vitest-environment node
import { testDatabase } from './test/mysql-database.mjs'
import { expect, it } from 'vitest'
import mysql from 'mysql2/promise'
import dotenv from 'dotenv'
import { createIdentityStore, migrateIdentity } from '../server/identity-store.mjs'
import { createAccountStore, createMemoryAccountStore, migrateAccounts } from '../server/account-store.mjs'
import { createMemoryIdentityStore } from '../server/identity-store.mjs'
import { createMemoryPanelStore, createPanelStore, migratePanel } from '../server/panel.mjs'
import { createMemorySessionStore, createWebSessions } from '../server/web-session.mjs'
import { sessionCookie } from './test/web-session.mjs'
import { createOrResetAdmin, ensureFirstAdmin } from '../server/local-auth.mjs'
import { FAST_PASSWORD_PARAMS, hashPassword, verifyPassword } from '../server/passwords.mjs'

// The same contract in memory and in MySQL: what the routes rely on.
async function contract(identity, accounts) {
  const hash = await hashPassword('first-password', FAST_PASSWORD_PARAMS)
  const user = await accounts.createAccount({ login: 'zhang.san', email: 'zhang@example.com', name: '张三', passwordHash: hash, mustChange: true })
  expect(user).toMatchObject({ name: '张三', nameSource: 'manual', isAdmin: false, disabled: false })
  expect(user.createdAt.getTime()).toBe(user.lastLoginAt.getTime())
  // Login names and e-mails are unique, and neither may be the other's: people sign in with either.
  await expect(accounts.createAccount({ login: 'zhang.san', name: '重名' })).rejects.toMatchObject({ statusCode: 409 })
  await expect(accounts.createAccount({ login: 'zhang@example.com', name: '撞邮箱' })).rejects.toMatchObject({ statusCode: 409 })
  await expect(accounts.createAccount({ login: 'other', email: 'zhang@example.com', name: '撞邮箱' })).rejects.toMatchObject({ statusCode: 409 })
  // A refused account leaves no person behind.
  expect((await identity.listUsers({ q: '' })).map(u => u.name)).toEqual(['张三'])
  expect(await accounts.findByLogin('zhang.san')).toMatchObject({ userId: user.id, login: 'zhang.san', email: 'zhang@example.com', mustChange: true })
  expect((await accounts.findByLogin('zhang@example.com')).userId).toBe(user.id)
  expect(await accounts.findByLogin('nobody')).toBeNull()
  expect(await verifyPassword('first-password', (await accounts.credentialOf(user.id)).passwordHash)).toBe(true)
  await accounts.setPassword(user.id, await hashPassword('second-password', FAST_PASSWORD_PARAMS))
  expect(await accounts.credentialOf(user.id)).toMatchObject({ mustChange: false })
  // A rehash lands only on the hash it was made for.
  const current = (await accounts.credentialOf(user.id)).passwordHash
  await accounts.rehash(user.id, 'not-the-current-hash', 'x')
  expect((await accounts.credentialOf(user.id)).passwordHash).toBe(current)
  await accounts.setMustChange(user.id, true)
  expect((await accounts.credentialOf(user.id)).mustChange).toBe(true)
  const issued = await Promise.all(Array.from({ length: 5 }, () => accounts.createPasswordLink(user.id)))
  const valid = await Promise.all(issued.map(item => accounts.describePasswordLink(item.token)))
  expect(valid.filter(Boolean)).toHaveLength(1)
  const active = issued[valid.findIndex(Boolean)]
  await accounts.setPassword(user.id, current)
  expect(await accounts.usePasswordLink(active.token, current)).toBeNull()
  const beforeForce = await accounts.createPasswordLink(user.id)
  await accounts.setMustChange(user.id, true)
  expect(await accounts.usePasswordLink(beforeForce.token, current)).toBeNull()
  // A set-password link is good once; a newer one replaces an older one.
  const older = await accounts.createPasswordLink(user.id)
  const link = await accounts.createPasswordLink(user.id, { createdBy: 'user:boss' })
  expect(link.token).toMatch(/^zyp_[A-Za-z0-9_-]{32}$/)
  expect(await accounts.describePasswordLink(older.token)).toBeNull()
  expect(await accounts.describePasswordLink(link.token)).toMatchObject({ userId: user.id, login: 'zhang.san' })
  const [first, second] = await Promise.all([accounts.usePasswordLink(link.token, await hashPassword('third-password', FAST_PASSWORD_PARAMS)), accounts.usePasswordLink(link.token, await hashPassword('fourth-password', FAST_PASSWORD_PARAMS))])
  expect([first, second].filter(Boolean)).toEqual([user.id])
  expect(await accounts.describePasswordLink(link.token)).toBeNull()
  expect((await accounts.credentialOf(user.id)).mustChange).toBe(false)
  // A person from before local accounts gets a login name later.
  await identity.upsertUser({ id: 'legacy', name: '老同事' })
  expect(await accounts.addCredential('legacy', { login: 'lao.tong' })).toMatchObject({ userId: 'legacy', login: 'lao.tong', passwordHash: null })
  await expect(accounts.addCredential('legacy', { login: 'again' })).rejects.toMatchObject({ statusCode: 409 })
  await expect(accounts.setMustChange('legacy', true)).rejects.toMatchObject({ statusCode: 409 })
  expect((await accounts.credentialsOf([user.id, 'legacy', 'ghost'])).size).toBe(2)
  // An identity provider's (issuer, subject) belongs to one person, compared exactly.
  await accounts.bindOidc('https://idp.example', 'Sub-1', user.id, 'zhang@example.com')
  await accounts.bindOidc('https://idp.example', 'Sub-1', user.id)
  await expect(accounts.bindOidc('https://idp.example', 'Sub-1', 'legacy')).rejects.toMatchObject({ statusCode: 409 })
  expect(await accounts.findOidc('https://idp.example', 'Sub-1')).toBe(user.id)
  expect(await accounts.findOidc('https://idp.example', 'sub-1')).toBeNull()
  expect((await accounts.oidcOf([user.id])).get(user.id)).toEqual([{ issuer: 'https://idp.example', email: 'zhang@example.com' }])
  const before = (await identity.listUsers()).length
  await expect(accounts.createOidcAccount('new-issuer', 'occupied', null, { login: 'zhang.san', name: 'Occupied' })).rejects.toMatchObject({ statusCode: 409 })
  expect(await accounts.findOidc('new-issuer', 'occupied')).toBeNull()
  const results = await Promise.all(['first-login', 'second-login'].map(login =>
    accounts.createOidcAccount('new-issuer', 'new-sub', null, { login, name: login, nameSource: 'login' })))
  expect(results.map(result => result.created).sort()).toEqual([false, true])
  expect(results[1].user.id).toBe(results[0].user.id)
  expect((await identity.listUsers()).length).toBe(before + 1)
  expect(await accounts.findOidc('new-issuer', 'new-sub')).toBe(results[0].user.id)
  expect((await accounts.oidcOf([results[0].user.id])).get(results[0].user.id)).toHaveLength(1)
  const prior = (await accounts.credentialOf(user.id)).passwordHash
  expect(await accounts.setPasswordIf(user.id, 'stale', 'unexpected')).toBe(false)
  expect(await accounts.setPasswordIf(user.id, prior, 'replacement')).toBe(true)
  expect((await accounts.credentialOf(user.id)).passwordHash).toBe('replacement')
  return user
}

async function promotion(identity, accounts, sessions) {
  const user = await accounts.createAccount({ login: 'promote', email: 'promote@example.com', emailSource: 'admin', name: 'Promote' })
  await accounts.bindOidc('issuer', 'subject', user.id)
  const token = await identity.createToken(user.id, 'old agent')
  const link = await accounts.createPasswordLink(user.id)
  const cookie = await sessionCookie(sessions, user)
  const req = () => ({ method: 'GET', headers: { cookie } })
  expect((await sessions.user(req())).id).toBe(user.id)
  const result = await createOrResetAdmin({ identity, accounts, login: 'promote', password: 'new-admin-password',
    endSessions: id => sessions.endAll(id), passwordParams: FAST_PASSWORD_PARAMS })
  expect(await sessions.user(req())).toBeNull()
  expect(result).toMatchObject({ user: { id: user.id, isAdmin: true }, revoked: { tokens: 1, bindings: 1, links: 1 } })
  expect(await identity.findToken(token.token)).toBeNull()
  expect(await accounts.findOidc('issuer', 'subject')).toBeNull()
  expect(await accounts.describePasswordLink(link.token)).toBeNull()
  expect((await accounts.credentialOf(user.id)).emailSource).toBeNull()
  expect(await accounts.bindOidc('issuer', 'subject', user.id, 'promote@example.com', { requireTrustedEmail: true })).toBe(false)
  // Recovery of an existing administrator leaves intentionally issued alternate logins in place.
  const kept = await identity.createToken(user.id, 'new agent')
  await accounts.bindOidc('issuer', 'new-subject', user.id)
  const beforeRecovery = await accounts.createPasswordLink(user.id)
  const recovered = await createOrResetAdmin({ identity, accounts, login: 'promote', password: 'recovered-password', passwordParams: FAST_PASSWORD_PARAMS })
  expect(recovered.revoked).toBeUndefined()
  expect((await identity.findToken(kept.token)).user.id).toBe(user.id)
  expect(await accounts.findOidc('issuer', 'new-subject')).toBe(user.id)
  expect(await accounts.describePasswordLink(beforeRecovery.token)).toBeNull()
}

it('the memory account store keeps the contract', async () => {
  const identity = createMemoryIdentityStore()
  const accounts = createMemoryAccountStore({ identity })
  await contract(identity, accounts)
  await promotion(identity, accounts, createWebSessions({ store: createMemorySessionStore(), identity }))
})

it('promotion clears a panel ticket redeemed from a device during the final sweep', async () => {
  const identity = createMemoryIdentityStore(), accounts = createMemoryAccountStore({ identity })
  const panel = createMemoryPanelStore()
  const user = await accounts.createAccount({ login: 'candidate', name: 'Candidate' })
  let issued = false
  await accounts.promoteToAdmin(user.id, 'replacement', async id => {
    await panel.dropUser(id)
    if (issued || !(await identity.getUser(id)).isAdmin) return
    const device = await identity.createDevice({ kind: 'client' })
    await identity.approveDevice(device.userCode, id)
    const approval = await identity.pollDevice(device.deviceCode)
    expect(approval.status).toBe('approved')
    await panel.put('late-ticket', 'pticket', approval.user.id, 60_000)
    issued = true
  })
  expect(issued).toBe(true)
  expect(await panel.take('late-ticket')).toBeNull()
})

async function withDatabase(check) {
  if (process.env.KB_PROJECT_TEST_ENV) dotenv.config({ path: process.env.KB_PROJECT_TEST_ENV, quiet: true })
  const options = { host: process.env.MYSQL_HOST || '127.0.0.1', port: Number(process.env.MYSQL_PORT || 3306), user: process.env.MYSQL_USER || 'root', password: process.env.MYSQL_PASSWORD || '' }
  const database = testDatabase('accounts_test')
  const admin = await mysql.createConnection(options)
  let pool
  try {
    await admin.query(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4`)
    pool = mysql.createPool({ ...options, database, connectionLimit: 4 })
    await check(pool)
  } finally {
    await pool?.end()
    await admin.query(`DROP DATABASE IF EXISTS \`${database}\``)
    await admin.end()
  }
}

it.skipIf(process.env.RUN_KB_PROJECT_DB_TEST !== 'true')('keeps local accounts, set-password links and OIDC bindings in MySQL; migrations run twice', async () => {
  await withDatabase(async pool => {
    for (let i = 0; i < 2; i++) { await migrateIdentity(pool); await migrateAccounts(pool); await migratePanel(pool) }
    const identity = createIdentityStore(pool), accounts = createAccountStore(pool)
    const user = await contract(identity, accounts)
    // Upper and lower case of a login name are one name, even written past the store.
    await expect(pool.query("INSERT INTO kb_user_credentials (user_id,login,created_at,updated_at) VALUES ('x','ZHANG.SAN',NOW(3),NOW(3))")).rejects.toMatchObject({ code: 'ER_DUP_ENTRY' })

    // The first administrator, once: two instances starting at the same time make one between them.
    expect(await identity.hasAdmin()).toBe(false)
    const settings = { identity, accounts, email: 'root@example.com', password: 'root-password-1', log: () => {}, passwordParams: FAST_PASSWORD_PARAMS }
    const results = await Promise.allSettled([ensureFirstAdmin(settings), ensureFirstAdmin(settings)])
    expect(results.filter(r => r.status === 'fulfilled' && r.value.created)).toHaveLength(1)
    expect(await ensureFirstAdmin(settings)).toEqual({ created: false, reason: 'admin-exists' })
    const [[{ count }]] = await pool.query('SELECT COUNT(*) AS count FROM kb_users WHERE is_admin=TRUE')
    expect(Number(count)).toBe(1)

    // Sessions live in the panel's table; signing someone out everywhere keeps the one asked to keep.
    const sessions = createWebSessions({ store: createPanelStore(pool), identity })
    const cookies = []
    for (let i = 0; i < 3; i++) await sessions.issue({ headers: {}, get: () => undefined }, { append: (_n, v) => cookies.push(v.split(';')[0]) }, user)
    const reqOf = cookie => ({ method: 'GET', headers: { cookie } })
    expect((await sessions.user(reqOf(cookies[0]))).id).toBe(user.id)
    await sessions.endAll(user.id, { keep: sessions.hashOf(reqOf(cookies[2])) })
    expect(await sessions.user(reqOf(cookies[0]))).toBeNull()
    expect(await sessions.user(reqOf(cookies[1]))).toBeNull()
    expect((await sessions.user(reqOf(cookies[2]))).id).toBe(user.id)
    const [[stored]] = await pool.query('SELECT kind, secret_hash FROM kb_panel_sessions WHERE user_id=?', [user.id])
    expect(stored.kind).toBe('psession')
    expect(stored.secret_hash).toMatch(/^[0-9a-f]{64}$/)
    expect(JSON.stringify(cookies)).not.toContain(stored.secret_hash)
    await promotion(identity, accounts, sessions)
  })
}, 60_000)

it.skipIf(process.env.RUN_KB_PROJECT_DB_TEST !== 'true')('promotion sweeps credentials issued at commit', async () => withDatabase(async pool => {
  await migrateIdentity(pool)
  await migrateAccounts(pool)
  await migratePanel(pool)
  const identity = createIdentityStore(pool), panel = createPanelStore(pool)
  const user = await createAccountStore(pool).createAccount({ login: 'candidate', name: 'Candidate' })
  let token, device, client, lateDevice
  const state = 'x'.repeat(32)
  let issuedLate = false
  const accounts = createAccountStore({
    async query(sql, params) {
      const result = await pool.query(sql, params)
      if (!issuedLate && sql.startsWith('DELETE FROM kb_panel_sessions')) {
        const approval = await identity.pollDevice(lateDevice.deviceCode)
        expect(approval.status).toBe('approved')
        await panel.put('late-ticket', 'pticket', approval.user.id, 60_000)
        issuedLate = true
      }
      return result
    },
    async getConnection() {
      const db = await pool.getConnection()
      return {
        beginTransaction: () => db.beginTransaction(), query: db.query.bind(db),
        rollback: () => db.rollback(), release: () => db.release(),
        async commit() {
          await db.commit()
          token = await identity.createToken(user.id, 'agent')
          device = await identity.createDevice({})
          await identity.approveDevice(device.userCode, user.id)
          lateDevice = await identity.createDevice({ kind: 'client' })
          await identity.approveDevice(lateDevice.userCode, user.id)
          client = await identity.createClientLogin(user.id, state)
          await panel.put('ticket', 'pticket', user.id, 60_000)
          await panel.put('session', 'psession', user.id, 60_000)
        },
      }
    },
  })
  expect((await accounts.promoteToAdmin(user.id, 'replacement')).tokens).toBe(1)
  expect(await identity.findToken(token.token)).toBeNull()
  expect(await identity.redeemClientLogin(client.code, state)).toBeNull()
  await expect(identity.pollDevice(device.deviceCode)).rejects.toMatchObject({ code: 'DEVICE_CODE_INVALID' })
  expect(issuedLate).toBe(true)
  expect(await panel.take('late-ticket')).toBeNull()
  expect(await panel.take('ticket')).toBeNull()
  expect(await panel.find('session', 'psession')).toBeNull()
}), 60_000)

it.skipIf(process.env.RUN_KB_PROJECT_DB_TEST !== 'true')('a failed legacy link cleanup is retried on startup', async () => withDatabase(async pool => {
  await migrateAccounts(pool)
  const accounts = createAccountStore(pool)
  await accounts.addCredential('legacy', { login: 'legacy' })
  const old = await accounts.createPasswordLink('legacy')
  await pool.query('ALTER TABLE kb_user_credentials DROP COLUMN email_source')
  await expect(migrateAccounts({ query(sql, ...args) {
    if (sql.startsWith('UPDATE kb_password_links')) throw new Error('cleanup interrupted')
    return pool.query(sql, ...args)
  } })).rejects.toThrow('cleanup interrupted')
  expect(await accounts.describePasswordLink(old.token)).toMatchObject({ userId: 'legacy' })
  await migrateAccounts(pool)
  expect(await accounts.describePasswordLink(old.token)).toBeNull()
}), 60_000)

it.skipIf(process.env.RUN_KB_PROJECT_DB_TEST !== 'true')('only the first email-source migration invalidates legacy password links', async () => withDatabase(async pool => {
  await migrateAccounts(pool)
  const accounts = createAccountStore(pool)
  await accounts.addCredential('legacy', { login: 'legacy' })
  const old = await accounts.createPasswordLink('legacy')
  await pool.query('ALTER TABLE kb_user_credentials DROP COLUMN email_source')
  expect(await accounts.describePasswordLink(old.token)).toMatchObject({ userId: 'legacy' })
  await migrateAccounts(pool)
  expect(await accounts.describePasswordLink(old.token)).toBeNull()
  expect(await accounts.usePasswordLink(old.token, 'unused')).toBeNull()
  const fresh = await accounts.createPasswordLink('legacy')
  await migrateAccounts(pool)
  expect(await accounts.usePasswordLink(fresh.token, 'replacement')).toBe('legacy')
}), 60_000)
