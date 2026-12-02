// This test starts the real entry point because storage-only tests cannot catch startup ordering failures.
// It verifies that the database connection exists before startup locking and that it boots cleanly with background
// work off and on.
// @vitest-environment node
import { testDatabase } from './test/mysql-database.mjs'
import { afterAll, afterEach, expect, it } from 'vitest'
import mysql from 'mysql2/promise'
import dotenv from 'dotenv'
import { randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import net from 'node:net'
import { createServer } from 'node:http'

const DATABASE = testDatabase('startup')
const entry = fileURLToPath(new URL('../server/index.mjs', import.meta.url))
const tempRoots = []
let admin = null
let databasePrepared = false
let databaseCreated = false
let databaseAlreadyPresent = false
let current = null
// The first start in this file runs, on the empty database, the migrations the configuration enables (DDL, slow on a
// busy build machine).
// Only that start gets the longer health wait, used up once tried whether it came up or not; every later start in this
// file runs on the migrated database and keeps the usual 240 tries.
let firstStartTried = false

function databaseOptions() {
  if (process.env.KB_PROJECT_TEST_ENV) dotenv.config({ path: process.env.KB_PROJECT_TEST_ENV, quiet: true })
  return {
    host: process.env.MYSQL_HOST || '127.0.0.1',
    port: Number(process.env.MYSQL_PORT || 3306),
    user: process.env.MYSQL_USER || 'root',
    password: process.env.MYSQL_PASSWORD || '',
  }
}

async function prepareDatabase(skip) {
  if (databasePrepared) {
    if (databaseAlreadyPresent) skip('启动测试库已经存在，启动检查只在自己建的空库上跑')
    return databaseCreated
  }
  databasePrepared = true
  admin = await mysql.createConnection(databaseOptions())
  const [[row]] = await admin.query('SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME=?', [DATABASE])
  if (row) {
    databaseAlreadyPresent = true
    skip('启动测试库已经存在，启动检查只在自己建的空库上跑')
    return false
  }
  await admin.query(`CREATE DATABASE \`${DATABASE}\` CHARACTER SET utf8mb4`)
  databaseCreated = true
  return true
}

async function freePort() {
  const server = net.createServer()
  await new Promise((resolvePromise, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolvePromise)
  })
  const port = server.address().port
  await new Promise(resolvePromise => server.close(resolvePromise))
  return port
}

async function makeEnvironment(root, background, { publicUrl = null, admin = null } = {}) {
  const work = join(root, 'a', 'b', 'work')
  const files = join(root, 'files')
  const keys = join(root, 'plugin-keys')
  await mkdir(work, { recursive: true })
  await mkdir(files, { recursive: true })
  await mkdir(keys, { recursive: true })
  await writeFile(join(keys, 'plugin-secrets.key'), randomBytes(32), { mode: 0o600 })
  const port = await freePort()
  const env = {
    PATH: process.env.PATH || '',
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    TEMP: root,
    TMP: root,
    TMPDIR: root,
    HOME: root,
    USERPROFILE: root,
    NODE_ENV: 'test',
    TZ: 'UTC',
    MYSQL_HOST: process.env.MYSQL_HOST || '127.0.0.1',
    MYSQL_PORT: String(process.env.MYSQL_PORT || 3306),
    MYSQL_USER: process.env.MYSQL_USER || 'root',
    MYSQL_PASSWORD: process.env.MYSQL_PASSWORD || '',
    MYSQL_DATABASE: DATABASE,
    POTLUCK_HOST: '127.0.0.1',
    POTLUCK_PORT: String(port),
    POTLUCK_PUBLIC_URL: publicUrl === null ? `http://127.0.0.1:${port}/api/ov-platform` : publicUrl,
    ...(admin ? { POTLUCK_ADMIN_EMAIL: admin.login, POTLUCK_ADMIN_PASSWORD: admin.password } : {}),
    POTLUCK_FILE_DIR: files,
    POTLUCK_PLUGIN_KEY_FILE: join(keys, 'plugin-secrets.key'),
  }
  if (!background) env.POTLUCK_BACKGROUND_ENABLED = 'false'
  return { env, port, work }
}

function processTail(output) {
  return output.value.split(/\r?\n/).slice(-40).join('\n')
}

function startupError(message, output) {
  return new Error(`${message}\n子进程最后输出（最多 40 行）：\n${processTail(output)}`)
}

function spawnServer(spec) {
  const output = { value: '' }
  const child = spawn(process.execPath, [entry], {
    cwd: spec.work,
    env: spec.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const exit = new Promise(resolvePromise => child.once('exit', (code, signal) => resolvePromise({ code, signal })))
  const collect = chunk => { output.value = (output.value + chunk.toString()).slice(-200_000) }
  child.stdout.on('data', collect)
  child.stderr.on('data', collect)
  current = { child, exit, output, port: spec.port, startedAt: performance.now() }
  return current
}

// Each try waits 500 ms after a refused connection, so 240 tries come to about 120 s while the port is not listening
// yet (the service listens only after its migrations); a try that connects but gets no answer takes up to 2.5 s. The
// first start gets 340 tries (about 170 s): it includes the migrations, which on a busy build machine took up to about
// two minutes, and a start running alongside other jobs could get no health answer within 240 tries. How long the
// first start took is logged, with a warning past 120 s, not a failure.
async function waitForHealth(server, expectedLeader) {
  let last = null
  let nonLeaderSince = null
  const firstOnEmptyDatabase = !firstStartTried
  firstStartTried = true
  const tries = firstOnEmptyDatabase ? 340 : 240
  // On the monotonic clock, the one the waits between tries and Vitest's time limits run on. The wall clock can run
  // apart from it: in Docker on a busy Windows machine, Date.now() gave 150 s for a start inside a test timed at 135 s.
  const elapsed = () => performance.now() - server.startedAt
  const healthy = () => {
    if (!firstOnEmptyDatabase) return
    const ms = elapsed()
    console.info(JSON.stringify({ event: 'startup.first-start-on-empty-database', seconds: Math.round(ms / 1000) }))
    if (ms > 120_000) console.warn(`【注意】空库上第一次起服务用了 ${Math.round(ms / 1000)} 秒，超过平常卡的 120 秒（这一次最多等 340 次、约 170 秒，不算失败）。连着出现就查是构建机太忙，还是迁移变慢了。`)
  }
  for (let attempt = 0; attempt < tries; attempt++) {
    if (server.child.exitCode !== null) throw startupError(`服务在健康检查前退出（exit=${server.child.exitCode}）`, server.output)
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/api/health`, { signal: AbortSignal.timeout(2_000) })
      let body = null
      try { body = await response.json() } catch {}
      last = { status: response.status, body }
      if (response.status === 200 && body?.ok === true) {
        if (expectedLeader === false && body.instance?.leader === true) throw startupError('后台关闭时意外取得主实例状态', server.output)
        if (expectedLeader === false && body.instance?.leader === false) {
          nonLeaderSince ??= Date.now()
          if (Date.now() - nonLeaderSince >= 1_000) { healthy(); return last }
        } else if (body.instance?.leader === expectedLeader) { healthy(); return last }
      } else {
        nonLeaderSince = null
      }
    } catch (error) {
      if (error.message.startsWith('后台关闭时意外取得主实例状态')) throw error
    }
    const result = await Promise.race([
      new Promise(resolvePromise => setTimeout(() => resolvePromise(null), 500)),
      server.exit,
    ])
    if (result) throw startupError(`服务在健康检查期间退出（exit=${result.code}, signal=${result.signal}）`, server.output)
  }
  throw startupError(`健康检查超时（${firstOnEmptyDatabase ? '空库上第一次起服务，' : ''}${tries} 次，用了 ${Math.round(elapsed() / 1000)} 秒），最后响应：${JSON.stringify(last)}`, server.output)
}

async function stopServer(server) {
  if (!server || server.child.exitCode !== null) return
  server.child.kill('SIGTERM')
  const result = await Promise.race([
    server.exit,
    new Promise(resolvePromise => setTimeout(() => resolvePromise(null), 30_000)),
  ])
  if (!result) {
    server.child.kill('SIGKILL')
    throw startupError('服务未在 30 秒内退出', server.output)
  }
  if (process.platform !== 'win32') expect(result.code).toBe(0)
}

async function runScenario(background) {
  const root = await mkdtemp(join(tmpdir(), 'potluck-startup-'))
  tempRoots.push(root)
  const server = spawnServer(await makeEnvironment(root, background))
  const health = await waitForHealth(server, background)
  console.info(JSON.stringify({ background, health }))
  await stopServer(server)
  current = null
  return health
}

afterEach(async () => {
  if (current) {
    try { await stopServer(current) } finally { current = null }
  }
})

// Dropping the database is DDL: on a busy build machine MySQL took about 20 s for it ("waiting for handler commit";
// 3.6 s idle), past the 10 s Vitest gives a hook by default, so the whole file failed after all its tests had passed.
// Only the drop gets more time: 120 s of its own, like the other database steps. Closing the admin connection and removing the temporary directories keep 10 s each (before, the whole
// hook shared Vitest's 10 s). A drop still running at 120 s is reported and its connection destroyed, not closed, so
// the steps after it still run; every step is tried even if one before it failed, and any failure fails the file.
// Whether the service stops is checked after every test (afterEach, stopServer's own 30 s).
const within = (promise, ms, what) => {
  let timer
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error(`${what}超过 ${ms / 1000} 秒`), { late: true })), ms) })
  return Promise.race([promise, late]).finally(() => clearTimeout(timer))
}
afterAll(async () => {
  const errors = []
  if (current) {
    try { await stopServer(current) } catch {}
    current = null
  }
  let dropStuck = false
  try { if (databaseCreated && admin) await within(admin.query(`DROP DATABASE IF EXISTS \`${DATABASE}\``), 120_000, '删库') } catch (error) { errors.push(error); dropStuck = Boolean(error.late) }
  try { if (dropStuck) admin.destroy(); else await within(admin?.end(), 10_000, '关管理连接') } catch (error) { errors.push(error) }
  try { await within(Promise.all(tempRoots.map(root => rm(root, { recursive: true, force: true }))), 10_000, '删临时目录') } catch (error) { errors.push(error) }
  if (errors.length) throw errors.length === 1 ? errors[0] : new AggregateError(errors, '收尾有几步没做成')
}, 180_000)

it.skipIf(process.env.RUN_KB_PROJECT_DB_TEST !== 'true')('后台关闭时真实入口启动并报告非主实例', async ({ skip }) => {
  if (!await prepareDatabase(skip)) return
  const health = await runScenario(false)
  expect(health.body.capabilities).toEqual({
    openviking: false, model: false, objectStorage: false, webhook: false, oidc: false, signup: false,
  })
}, 180_000)

it.skipIf(process.env.RUN_KB_PROJECT_DB_TEST !== 'true')('后台启用时真实入口启动并取得主实例锁', async ({ skip }) => {
  if (!await prepareDatabase(skip)) return
  await runScenario(true)
}, 180_000)

it.skipIf(process.env.RUN_KB_PROJECT_DB_TEST !== 'true')('真实 application 组装：首个管理员只建一次、日志不带密码，密码登录后 panel-ticket 在未配置公开地址时返回相对路径', async ({ skip }) => {
  if (!await prepareDatabase(skip)) return
  const root = await mkdtemp(join(tmpdir(), 'potluck-panel-ticket-'))
  tempRoots.push(root)
  const admin = { login: 'first-admin@example.test', password: `startup-${randomBytes(6).toString('hex')}` }
  const spec = await makeEnvironment(root, true, { publicUrl: '', admin })
  for (const round of [1, 2]) {
    const server = spawnServer(spec)
    await waitForHealth(server, true)
    // Signed in with the first administrator's password, the way the home page does it.
    const login = await fetch(`http://127.0.0.1:${spec.port}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' }, body: JSON.stringify({ login: admin.login, password: admin.password }) })
    expect(login.status).toBe(200)
    expect((await login.json()).user).toMatchObject({ isAdmin: true })
    const setCookie = login.headers.getSetCookie().find(line => line.startsWith('potluck_session='))
    expect(setCookie).toMatch(/; Path=\/; Max-Age=2592000; HttpOnly; SameSite=Lax$/)
    const response = await fetch(`http://127.0.0.1:${spec.port}/api/auth/panel-ticket`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: setCookie.split(';')[0],
        'Sec-Fetch-Site': 'same-origin',
        Referer: 'https://evil.example/login',
        Origin: 'https://evil.example',
      },
      body: '{}',
    })
    const data = await response.json()
    expect(response.status).toBe(200)
    expect(data.url).toMatch(/^\/api\/ov-platform\/kb-projects\/panel\/skill-api\/app#t=[\w-]+$/)
    expect(data.url).not.toContain('evil.example')
    await stopServer(server)
    current = null
    // The password never reaches the log; the administrator is made on the first start only.
    expect(server.output.value).not.toContain(admin.password)
    expect((server.output.value.match(/potluck\.first_admin\.created/g) ?? []).length).toBe(round === 1 ? 1 : 0)
  }
  const [[{ count }]] = await admin_count(spec)
  expect(Number(count)).toBe(1)
}, 360_000)

// How many administrators the instance's database holds.
async function admin_count(spec) {
  const connection = await mysql.createConnection({ host: spec.env.MYSQL_HOST, port: Number(spec.env.MYSQL_PORT), user: spec.env.MYSQL_USER, password: spec.env.MYSQL_PASSWORD, database: spec.env.MYSQL_DATABASE })
  try { return await connection.query('SELECT COUNT(*) AS count FROM kb_users WHERE is_admin=TRUE') } finally { await connection.end() }
}
