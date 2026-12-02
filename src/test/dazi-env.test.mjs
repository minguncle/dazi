// @vitest-environment node
import { expect, test } from 'vitest'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { isolatedDaziEnv } from './dazi-env.mjs'

const exec = promisify(execFile)
const python = process.platform === 'win32' ? 'python' : 'python3'

test('隔离环境会让子进程使用测试服务和临时登录目录', async () => {
  const fakeHome = await mkdtemp(join(tmpdir(), 'zy-fake-home-'))
  const testHome = await mkdtemp(join(tmpdir(), 'zy-test-home-'))
  const inherited = { token: process.env.DAZI_TOKEN, url: process.env.DAZI_URL, home: process.env.DAZI_HOME }
  try {
    await writeFile(join(fakeHome, 'credentials.json'), JSON.stringify({ token: 'fake-saved-token' }))
    process.env.DAZI_TOKEN = 'fake-inherited-token'
    process.env.DAZI_URL = 'https://real.dazi.invalid/api'
    process.env.DAZI_HOME = fakeHome
    const env = isolatedDaziEnv(testHome, { DAZI_URL: 'http://127.0.0.1:43123/api', DAZI_TOKEN: 'test-service-token' })
    const { stdout } = await exec(python, ['-c', 'import json, os; print(json.dumps({k: os.environ.get(k) for k in ("DAZI_HOME", "DAZI_URL", "DAZI_TOKEN")}))'], { env, encoding: 'utf8' })
    expect(JSON.parse(stdout)).toEqual({ DAZI_HOME: testHome, DAZI_URL: 'http://127.0.0.1:43123/api', DAZI_TOKEN: 'test-service-token' })
  } finally {
    for (const [key, value] of Object.entries({ DAZI_TOKEN: inherited.token, DAZI_URL: inherited.url, DAZI_HOME: inherited.home })) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await Promise.all([rm(fakeHome, { recursive: true, force: true }), rm(testHome, { recursive: true, force: true })])
  }
})

// 兜底：src/test/setup.ts 在测试进程一启动就把搭子的登录变量清掉、把本机目录指到临时目录。
// 所以就算哪个测试忘了用 isolatedDaziEnv，直接起的子进程继承到的也是安全环境。
// 这条用例故意不传 env，谁把 setup.ts 里那几行拿掉，它就会红。
test('没用隔离函数的子进程也拿不到本机登录', async () => {
  const keys = ['DAZI_HOME', 'DAZI_URL', 'DAZI_TOKEN', 'DAZI_PROJECT', 'DAZI_SESSION_ID', 'HOME', 'USERPROFILE']
  const script = `import json, os; home = os.environ.get("DAZI_HOME") or ""; print(json.dumps({"env": {k: os.environ.get(k) for k in ${JSON.stringify(keys)}}, "saved": os.path.exists(os.path.join(home, "credentials.json"))}))`
  const { stdout } = await exec(python, ['-c', script], { encoding: 'utf8' })
  const seen = JSON.parse(stdout)
  for (const key of ['DAZI_URL', 'DAZI_TOKEN', 'DAZI_PROJECT', 'DAZI_SESSION_ID']) expect(seen.env[key], key).toBeNull()
  expect(seen.env.DAZI_HOME).toContain('zy-vitest-')
  expect(seen.env.HOME).toBe(seen.env.DAZI_HOME)
  expect(seen.env.USERPROFILE).toBe(seen.env.DAZI_HOME)
  expect(seen.saved).toBe(false)
})
