// @vitest-environment node
import { testDatabase } from './test/mysql-database.mjs'
import { describe, expect, it, beforeAll, afterAll } from 'vitest'
import mysql from 'mysql2/promise'
import dotenv from 'dotenv'
import { createAlerts } from '../server/alerts.mjs'
import { createActivityNotices, createActivityNoticeStore, migrateActivityNotices, noticeId } from '../server/activity-notices.mjs'
import { createAgentProfileStore, createAgentProfiles, migrateAgentProfiles } from '../server/agent-profiles.mjs'

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR
const zhang = { id: 'zs', name: '张三', enterprise: '示例组织' }

describe.skipIf(process.env.RUN_KB_PROJECT_DB_TEST !== 'true')('activity notices in MySQL', () => {
  let admin, pool
  const database = testDatabase('notice_test')
  const clock = { at: Date.parse('2026-11-23T07:20:00Z') }, sent = [], tried = [], net = { down: false }
  // Separate instances (two containers of one deployment): their own services and caches, one database.
  const instance = () => {
    const alerts = createAlerts({ webhookUrl: 'https://hooks.example.test/notices', environment: '测试', locale: 'zh-CN', log: () => {},
      fetchFn: async (_url, init) => {
        const text = JSON.parse(init.body).text
        tried.push(text)
        if (net.down) throw new Error('超时')
        sent.push(text)
        return new Response(null, { status: 204 })
      } })
    const notices = createActivityNotices({ alerts, store: createActivityNoticeStore(pool), identity: { getUser: async id => (id === 'zs' ? zhang : { id, name: '王五' }) }, now: () => clock.at, log: () => {} })
    const agents = createAgentProfiles({ store: createAgentProfileStore(pool), identity: {}, org: {}, agents: ['claude', 'codex', 'dsh', 'antigravity'], now: () => clock.at,
      arrived: (userId, agent, options) => notices.connected(userId, agent, options), visited: userId => notices.visited(userId) })
    return { notices, agents }
  }
  const options = () => ({ host: process.env.MYSQL_HOST || '127.0.0.1', port: Number(process.env.MYSQL_PORT || 3306), user: process.env.MYSQL_USER || 'root', password: process.env.MYSQL_PASSWORD || '' })
  beforeAll(async () => {
    if (process.env.KB_PROJECT_TEST_ENV) dotenv.config({ path: process.env.KB_PROJECT_TEST_ENV, quiet: true })
    admin = await mysql.createConnection(options()); await admin.query(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4`)
    pool = mysql.createPool({ ...options(), database })
    // The table as the first version on test left it, with a row in it; then two instances starting at once.
    await pool.query(`CREATE TABLE kb_activity_notices (notice_key CHAR(64) NOT NULL PRIMARY KEY, kind VARCHAR(16) NOT NULL, sent_at DATETIME(3) NOT NULL) CHARACTER SET utf8mb4`)
    await pool.query('INSERT INTO kb_activity_notices (notice_key,kind,sent_at) VALUES (?,?,?)', [noticeId('join:old'), 'join', new Date(clock.at - DAY)])
    await Promise.all([migrateActivityNotices(pool), migrateActivityNotices(pool)])
    await migrateActivityNotices(pool); await migrateAgentProfiles(pool)
  }, 120_000)
  afterAll(async () => { await pool?.end(); await admin?.query(`DROP DATABASE IF EXISTS \`${database}\``); await admin?.end() })
  const reset = () => { sent.length = 0; tried.length = 0; net.down = false }

  it('brings the first table to the new one, its rows read as said', async () => {
    const [columns] = await pool.query('SHOW COLUMNS FROM kb_activity_notices')
    expect(columns.map(c => c.Field)).toEqual(['notice_key', 'kind', 'sent_at', 'subject', 'status', 'body', 'tried_at', 'tries', 'pending_since', 'event_json'])
    const [[old]] = await pool.query('SELECT status, tries FROM kb_activity_notices WHERE notice_key=?', [noticeId('join:old')])
    expect(old).toEqual({ status: 'sent', tries: 0 })
    expect(await createActivityNoticeStore(pool).owed('old')).toEqual([])
  })

  it('claims once ever, or once per quiet time, and only one of several callers at once gets it', async () => {
    const store = createActivityNoticeStore(pool), at = new Date(clock.at), row = { kind: 'join', subject: 'x', body: '加入' }
    expect((await Promise.all([1, 2, 3].map(() => store.claim(noticeId('join:x'), { ...row, at, quietMs: Infinity })))).filter(Boolean)).toHaveLength(1)
    expect(await store.claim(noticeId('join:x'), { ...row, at: new Date(clock.at + 400 * DAY), quietMs: Infinity })).toBe(false)
    const login = { kind: 'login', subject: 'x', body: '登录' }
    expect(await store.claim(noticeId('login:x'), { ...login, at, quietMs: 12 * HOUR })).toBe(true)
    expect(await store.claim(noticeId('login:x'), { ...login, at: new Date(clock.at + 11 * HOUR), quietMs: 12 * HOUR })).toBe(false)
    expect((await Promise.all([1, 2, 3].map(() => store.claim(noticeId('login:x'), { ...login, at: new Date(clock.at + 12 * HOUR), quietMs: 12 * HOUR })))).filter(Boolean)).toHaveLength(1)
    // A pending row is retaken by one caller only, ten minutes after its last try, and only the try that holds it settles it.
    const later = new Date(clock.at + 11 * MINUTE)
    expect((await Promise.all([1, 2, 3].map(() => store.retake(noticeId('join:x'), later)))).filter(Boolean)).toHaveLength(1)
    expect(await store.settle(noticeId('join:x'), at, 'sent')).toBe(false)
    expect(await store.settle(noticeId('join:x'), later, 'sent')).toBe(true)
    expect(await store.owed('x')).toEqual([expect.objectContaining({ kind: 'login' })])
  })

  it('a joining that did not go out is sent once at the next sign-in, on another instance, as joining', async () => {
    reset()
    net.down = true
    await instance().notices.signedIn({ id: 'n1', name: '赵六' }, { entry: 'home', created: true })
    net.down = false
    clock.at += 13 * HOUR
    const a = instance(), b = instance()
    await Promise.all([a.notices.signedIn({ id: 'n1', name: '赵六' }, { entry: 'cli' }), b.notices.signedIn({ id: 'n1', name: '赵六' }, { entry: 'cli' })])
    expect(sent).toEqual(['【搭子·测试】新同事加入：赵六 · 从首页登录 · 11-23 15:20（补发）'])
    clock.at += 13 * HOUR
    await a.notices.signedIn({ id: 'n1', name: '赵六' }, { entry: 'cli' })
    expect(sent).toHaveLength(2)
    expect(sent[1]).toMatch(/^【搭子·测试】赵六 登录了（命令行）/)
  })

  it('an agent whose notice did not go out is sent once by another instance at the next visit, and given up after three tries', async () => {
    reset()
    // 11-24 17:20 in Beijing, the time the notice below says: set here, not left to the two 13 hours the test before adds.
    clock.at = Date.parse('2026-11-24T09:20:00Z')
    net.down = true
    await instance().agents.seen('rr', 'claude')
    net.down = false
    clock.at += 11 * MINUTE
    const a = instance(), b = instance()
    await Promise.all([a.agents.seen('rr', 'claude'), b.agents.seen('rr', 'claude')])
    expect(sent).toEqual(['【搭子·测试】王五 的 Claude 接上了 · 11-24 17:20（补发）'])
    // Three failed tries, then nothing more.
    reset()
    net.down = true
    await instance().agents.seen('rr', 'codex')
    for (let i = 0; i < 4; i++) { clock.at += 11 * MINUTE; await instance().agents.seen('rr', 'codex') }
    expect(tried.filter(text => text.includes('Codex'))).toHaveLength(3)
    net.down = false
    clock.at += 11 * MINUTE; await instance().agents.seen('rr', 'codex')
    expect(sent).toEqual([])
  })

  it('two instances tell a new colleague, a login and an agent coming on once each', async () => {
    reset()
    clock.at += 2 * DAY
    const a = instance(), b = instance()
    await Promise.all([a.notices.signedIn(zhang, { entry: 'home', created: true }), b.notices.signedIn(zhang, { entry: 'home', created: true })])
    await Promise.all([a.agents.seen('zs', 'codex'), b.agents.seen('zs', 'codex')])
    clock.at += 13 * HOUR
    await Promise.all([a.notices.signedIn(zhang, { entry: 'cli' }), b.notices.signedIn(zhang, { entry: 'cli' })])
    const untimed = list => list.map(text => text.replace(/ · \d\d-\d\d \d\d:\d\d$/, ''))
    expect(untimed(sent)).toEqual([
      '【搭子·测试】新同事加入：张三（示例组织）· 从首页登录',
      '【搭子·测试】张三 的 Codex 接上了',
      '【搭子·测试】张三 登录了（命令行）',
    ])
    // Back after more than a month: again once, said as a return.
    clock.at += 31 * DAY
    await Promise.all([a.agents.seen('zs', 'codex'), b.agents.seen('zs', 'codex')])
    expect(untimed(sent.slice(3))).toEqual(['【搭子·测试】张三 的 Codex 隔了一个多月又接上了'])
  })
})

// The version in production before this one (release 47582b3d8), as it reads and writes the table: kept here word for
// word, since an instance running it may share the database with this version for a while, or come back on a rollback.
const old = {
  async migrate(pool) {
    await pool.query(`CREATE TABLE IF NOT EXISTS kb_activity_notices (
    notice_key CHAR(64) NOT NULL PRIMARY KEY, kind VARCHAR(16) NOT NULL, sent_at DATETIME(3) NOT NULL) CHARACTER SET utf8mb4`)
  },
  store(pool) {
    const kindOf = key => key.slice(0, key.indexOf(':'))
    return {
      async claim(key, at, quietMs = Infinity) {
        const id = noticeId(key)
        const [inserted] = await pool.query('INSERT IGNORE INTO kb_activity_notices (notice_key,kind,sent_at) VALUES (?,?,?)', [id, kindOf(key).slice(0, 16), at])
        if (inserted.affectedRows === 1) return true
        if (!Number.isFinite(quietMs)) return false
        const [moved] = await pool.query('UPDATE kb_activity_notices SET sent_at=? WHERE notice_key=? AND sent_at<=?', [at, id, new Date(at.getTime() - quietMs)])
        return moved.affectedRows === 1
      },
      async release(key, at) {
        await pool.query('DELETE FROM kb_activity_notices WHERE notice_key=? AND sent_at=?', [noticeId(key), at])
      },
    }
  },
}

describe.skipIf(process.env.RUN_KB_PROJECT_DB_TEST !== 'true')('activity notices beside the version before them', () => {
  let admin, pools = []
  const database = testDatabase('notice_mix')
  const start = Date.parse('2026-11-24T07:20:00Z')
  const options = () => ({ host: process.env.MYSQL_HOST || '127.0.0.1', port: Number(process.env.MYSQL_PORT || 3306), user: process.env.MYSQL_USER || 'root', password: process.env.MYSQL_PASSWORD || '' })
  // Each instance has its own pool, as two processes would; strict mode as production runs it.
  const connect = () => { const pool = mysql.createPool({ ...options(), database }); pool.on('connection', c => c.query("SET SESSION sql_mode='STRICT_TRANS_TABLES,NO_ZERO_DATE,NO_ZERO_IN_DATE,ERROR_FOR_DIVISION_BY_ZERO'")); pools.push(pool); return pool }
  // Each test makes its instance with its own clock, its own list of what went out and its own network, all starting from
  // the same point. A test cut off at its time limit runs on in the background: it must not move the next test's time,
  // send into its list or take its network down.
  const notices = pool => {
    const clock = { at: start }, sent = [], net = { down: false }
    const n = createActivityNotices({ store: createActivityNoticeStore(pool), log: () => {}, now: () => clock.at, identity: { getUser: async id => ({ id, name: id }) },
      alerts: createAlerts({ webhookUrl: 'https://hooks.example.test/notices', environment: '生产', locale: 'zh-CN', log: () => {},
        fetchFn: async (_url, init) => { if (net.down) throw new Error('超时'); sent.push(JSON.parse(init.body).text); return new Response(null, { status: 204 }) } }) })
    return { n, clock, sent, net }
  }
  let oldPool, newPool, legacy
  beforeAll(async () => {
    if (process.env.KB_PROJECT_TEST_ENV) dotenv.config({ path: process.env.KB_PROJECT_TEST_ENV, quiet: true })
    admin = await mysql.createConnection(options()); await admin.query(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4`)
    oldPool = connect()
    // Production as it is tonight: the old code made the table and has said a few things.
    await old.migrate(oldPool)
    legacy = old.store(oldPool)
    for (const key of ['join:p1', 'login:p1', 'agent:p1:codex', 'join:p2']) expect(await legacy.claim(key, new Date(start - HOUR), key.startsWith('login') ? 12 * HOUR : key.startsWith('agent') ? 30 * DAY : Infinity)).toBe(true)
    // Then two new instances start at once, again and again; every test below works on the table they leave and on
    // newPool. Done here, inside this hook's two minutes. In the first test, under the default five seconds, a busy build
    // machine cut these ALTERs off before newPool was set, and all six tests after it failed with it (11-27).
    const [a, b] = [connect(), connect()]
    await Promise.all([migrateActivityNotices(a), migrateActivityNotices(b)])
    await Promise.all([migrateActivityNotices(a), migrateActivityNotices(b)])
    newPool = a
  }, 120_000)
  afterAll(async () => { await Promise.all(pools.map(pool => pool.end())); await admin?.query(`DROP DATABASE IF EXISTS \`${database}\``); await admin?.end() })

  it('1. the old table is brought along by two new instances starting at once, again and again; its rows read as said and nothing is sent late', async () => {
    const [rows] = await newPool.query('SELECT status, tries, pending_since FROM kb_activity_notices')
    expect(rows).toHaveLength(4)
    expect(rows.every(row => row.status === 'sent' && row.tries === 0 && row.pending_since === null)).toBe(true)
    const { n, sent } = notices(newPool)
    for (const id of ['p1', 'p2']) { await n.signedIn({ id, name: id }, { entry: 'home' }); await n.visited(id) }
    // What the old code said is not said again: neither as a joining nor as the agent.
    await n.signedIn({ id: 'p2', name: 'p2' }, { entry: 'home', created: true })
    await n.connected('p1', 'codex')
    expect(sent.filter(text => !text.includes('登录了'))).toEqual([])
  })

  it('2. the old code writes beside the new one in strict mode; its rows are said, never owed', async () => {
    const { n, clock, sent, net } = notices(newPool)
    expect(await legacy.claim('agent:p3:claude', new Date(clock.at), 30 * DAY)).toBe(true)
    const [[row]] = await newPool.query('SELECT status, subject, body, tried_at, tries, pending_since FROM kb_activity_notices WHERE notice_key=?', [noticeId('agent:p3:claude')])
    expect(row).toEqual({ status: 'sent', subject: null, body: null, tried_at: null, tries: 0, pending_since: null })
    // INSERT IGNORE would turn a missing default into a warning; a plain insert of the three columns shows there is none missing.
    await expect(oldPool.query('INSERT INTO kb_activity_notices (notice_key,kind,sent_at) VALUES (?,?,?)', [noticeId('strict:probe'), 'strict', new Date(clock.at)])).resolves.toBeTruthy()
    expect(await n.connected('p3', 'claude')).toBe('skipped')
    clock.at += 11 * MINUTE; await n.visited('p3')
    expect(sent).toEqual([])
    // A row of the new code's still owed, taken over by the old code after its quiet time, is the old code's from then on.
    net.down = true
    expect(await n.connected('p4', 'codex')).toBe('missed')
    net.down = false
    clock.at += 31 * DAY
    expect(await legacy.claim('agent:p4:codex', new Date(clock.at), 30 * DAY)).toBe(true)
    clock.at += 11 * MINUTE; await n.visited('p4')
    expect(sent).toEqual([])
  })

  it('3. the old code giving back its claim never takes a row of the new code\'s with it', async () => {
    const { n, clock, sent, net } = notices(newPool), at = new Date(clock.at)
    // The new code owes a joining; the old code, the same instant, cannot take that row, so it never sends or deletes.
    net.down = true
    expect(await n.signedIn({ id: 'p5', name: 'p5' }, { entry: 'home', created: true })).toBe('missed')
    net.down = false
    expect(await legacy.claim('join:p5', at, Infinity)).toBe(false)
    expect(await legacy.claim('login:p5', at, 12 * HOUR)).toBe(false)
    // The old code deletes only after a claim of its own succeeded (release follows claim), so the owed row stays.
    const [[owed]] = await newPool.query('SELECT status FROM kb_activity_notices WHERE notice_key=?', [noticeId('join:p5')])
    expect(owed.status).toBe('pending')
    clock.at += 11 * MINUTE
    await n.signedIn({ id: 'p5', name: 'p5' }, { entry: 'cli' })
    expect(sent).toEqual([expect.stringMatching(/^【搭子·生产】新同事加入：p5 · 从首页登录 · .*（补发）$/)])
  })

  it('4. rolled back: the old code starts and works on the new table, and takes an owed row as said, without error', async () => {
    const { n, clock, net } = notices(newPool)
    net.down = true
    expect(await n.connected('p7', 'codex')).toBe('missed')
    net.down = false
    const back = connect()
    await old.migrate(back)
    const again = old.store(back), at = new Date(clock.at + MINUTE)
    expect(await again.claim('agent:p7:codex', at, 30 * DAY)).toBe(false)
    expect(await again.claim('login:p7', at, 12 * HOUR)).toBe(true)
    await again.release('login:p7', at)
    expect(await again.claim('login:p7', at, 12 * HOUR)).toBe(true)
    expect(await again.claim('join:p7', at, Infinity)).toBe(true)
  })

  it('5. a row the old code holds while it is still sending is not sent again by the new code', async () => {
    const { n, clock, sent } = notices(newPool), at = new Date(clock.at + 2 * MINUTE)
    clock.at = at.getTime()
    expect(await legacy.claim('agent:p8:dsh', at, 30 * DAY)).toBe(true)
    expect(await legacy.claim('join:p8', at, Infinity)).toBe(true)
    expect(await legacy.claim('login:p8', at, 12 * HOUR)).toBe(true)
    // In flight on the old instance: the new one says nothing, now or on a visit.
    expect(await n.connected('p8', 'dsh')).toBe('skipped')
    expect(await n.signedIn({ id: 'p8', name: 'p8' }, { entry: 'home', created: true })).toBe('skipped')
    clock.at += 11 * MINUTE; await n.visited('p8')
    expect(sent).toEqual([])
    // The old send failed and gave its claim back: the next time, the new code tells it.
    await legacy.release('agent:p8:dsh', at)
    expect(await n.connected('p8', 'dsh')).toBe('sent')
    expect(sent).toEqual([expect.stringMatching(/^【搭子·生产】p8 的 DeepSeek Harness 接上了/)])
  })

  it('a table from the test-only version with states but no pending_since keeps its owed rows owed', async () => {
    const { n, clock, sent, net } = notices(newPool)
    net.down = true
    expect(await n.connected('p9', 'claude')).toBe('missed')
    net.down = false
    await newPool.query('ALTER TABLE kb_activity_notices DROP COLUMN pending_since')
    await migrateActivityNotices(newPool)
    clock.at += 11 * MINUTE; await n.visited('p9')
    expect(sent).toEqual([expect.stringMatching(/^【搭子·生产】p9 的 Claude 接上了 · .*（补发）$/)])
  })

  it('a start that added pending_since and stopped before filling it in is made good by the next start', async () => {
    const { n, clock, sent, net } = notices(newPool)
    net.down = true
    expect(await n.connected('p10', 'claude')).toBe('missed')
    net.down = false
    // The column is there, the owed row was never given its value: what a failed first start leaves behind.
    await newPool.query("UPDATE kb_activity_notices SET pending_since=NULL WHERE status='pending'")
    clock.at += 11 * MINUTE; await n.visited('p10')
    expect(sent).toEqual([])
    await migrateActivityNotices(newPool)
    clock.at += 11 * MINUTE; await n.visited('p10')
    expect(sent).toEqual([expect.stringMatching(/^【搭子·生产】p10 的 Claude 接上了 · .*（补发）$/)])
  })
})
