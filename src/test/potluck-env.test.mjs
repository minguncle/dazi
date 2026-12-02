// @vitest-environment node
import { expect, test } from 'vitest'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { isolatedPotluckEnv } from './potluck-env.mjs'

const exec = promisify(execFile)
const python = process.platform === 'win32' ? 'python' : 'python3'

test('隔离环境会让子进程使用测试服务和临时登录目录', async () => {
  const fakeHome = await mkdtemp(join(tmpdir(), 'zy-fake-home-'))
  const testHome = await mkdtemp(join(tmpdir(), 'zy-test-home-'))
  const inherited = { token: process.env.POTLUCK_TOKEN, url: process.env.POTLUCK_URL, home: process.env.POTLUCK_HOME }
  try {
    await writeFile(join(fakeHome, 'credentials.json'), JSON.stringify({ token: 'fake-saved-token' }))
    process.env.POTLUCK_TOKEN = 'fake-inherited-token'
    process.env.POTLUCK_URL = 'https://real.potluck.invalid/api'
    process.env.POTLUCK_HOME = fakeHome
    const env = isolatedPotluckEnv(testHome, { POTLUCK_URL: 'http://127.0.0.1:43123/api', POTLUCK_TOKEN: 'test-service-token' })
    const { stdout } = await exec(python, ['-c', 'import json, os; print(json.dumps({k: os.environ.get(k) for k in ("POTLUCK_HOME", "POTLUCK_URL", "POTLUCK_TOKEN")}))'], { env, encoding: 'utf8' })
    expect(JSON.parse(stdout)).toEqual({ POTLUCK_HOME: testHome, POTLUCK_URL: 'http://127.0.0.1:43123/api', POTLUCK_TOKEN: 'test-service-token' })
  } finally {
    for (const [key, value] of Object.entries({ POTLUCK_TOKEN: inherited.token, POTLUCK_URL: inherited.url, POTLUCK_HOME: inherited.home })) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await Promise.all([rm(fakeHome, { recursive: true, force: true }), rm(testHome, { recursive: true, force: true })])
  }
})

// 兜底：src/test/setup.ts 在测试进程一启动就把搭伙的登录变量清掉、把本机目录指到临时目录。
// 所以就算哪个测试忘了用 isolatedPotluckEnv，直接起的子进程继承到的也是安全环境。
// 这条用例故意不传 env，谁把 setup.ts 里那几行拿掉，它就会红。
test('没用隔离函数的子进程也拿不到本机登录', async () => {
  const keys = ['POTLUCK_HOME', 'POTLUCK_URL', 'POTLUCK_TOKEN', 'POTLUCK_PROJECT', 'POTLUCK_SESSION_ID', 'HOME', 'USERPROFILE']
  const script = `import json, os; home = os.environ.get("POTLUCK_HOME") or ""; print(json.dumps({"env": {k: os.environ.get(k) for k in ${JSON.stringify(keys)}}, "saved": os.path.exists(os.path.join(home, "credentials.json"))}))`
  const { stdout } = await exec(python, ['-c', script], { encoding: 'utf8' })
  const seen = JSON.parse(stdout)
  for (const key of ['POTLUCK_URL', 'POTLUCK_TOKEN', 'POTLUCK_PROJECT', 'POTLUCK_SESSION_ID']) expect(seen.env[key], key).toBeNull()
  expect(seen.env.POTLUCK_HOME).toContain('zy-vitest-')
  expect(seen.env.HOME).toBe(seen.env.POTLUCK_HOME)
  expect(seen.env.USERPROFILE).toBe(seen.env.POTLUCK_HOME)
  expect(seen.saved).toBe(false)
})
