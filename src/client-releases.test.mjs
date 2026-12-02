// @vitest-environment node
import { afterAll, describe, expect, it, vi } from 'vitest'
import express from 'express'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import {
  compareVersions, contentDisposition, createDownloadSlots, isInside, isSafeFileName, needsUpdate, parseReleaseManifest, parseVersion,
  registerClientReleaseRoutes,
} from '../server/client-releases.mjs'
import { registerPanelRoutes } from '../server/panel.mjs'

const temp = mkdtempSync(join(tmpdir(), 'zy-client-releases-'))
afterAll(() => rmSync(temp, { recursive: true, force: true }))

const WIN = '搭伙_0.10.0_x64-setup.exe', DMG = '搭伙_0.10.0_aarch64.dmg', MAC_UPDATE = '搭伙.app.tar.gz'
const WIN_BYTES = Buffer.from('0123456789abcdefghij'), SIGNATURE = 'dW50cnVzdGVkIGNvbW1lbnQ6IHRlc3Q='
const SECRET = 'TOP-SECRET-OUTSIDE'
const manifest = (version, platforms, more = {}) => JSON.stringify({ version, pub_date: '2026-11-25T10:00:00+08:00', notes: `${version} 的更新说明`, platforms, ...more })

/** A release directory with one old good version, the latest with some broken entries, and two versions that must be skipped. */
function makeReleases() {
  const root = join(temp, `releases-${Math.random().toString(36).slice(2)}`), put = (version, name, body) => writeFileSync(join(root, version, name), body)
  for (const version of ['0.9.0', '0.10.0', '0.11.0', '0.12.0']) mkdirSync(join(root, version), { recursive: true })
  writeFileSync(join(root, '..', 'secret.txt'), SECRET)
  put('0.9.0', 'old-setup.exe', 'old windows'); put('0.9.0', 'old-setup.exe.sig', 'b2xkLXdpbg==\n')
  put('0.9.0', 'old.dmg', 'old mac'); put('0.9.0', 'old.app.tar.gz', 'old mac update'); put('0.9.0', 'old.app.tar.gz.sig', 'b2xkLW1hYw==')
  put('0.9.0', 'release.json', manifest('0.9.0', { 'windows-x86_64': { installer: 'old-setup.exe', updater: 'old-setup.exe' }, 'darwin-aarch64': { installer: 'old.dmg', updater: 'old.app.tar.gz' } }))
  put('0.10.0', WIN, WIN_BYTES); put('0.10.0', `${WIN}.sig`, `${SIGNATURE}\n`)
  put('0.10.0', DMG, 'mac installer'); put('0.10.0', MAC_UPDATE, 'mac update') // no .sig for the mac update
  put('0.10.0', 'unlisted.txt', 'not in the manifest')
  put('0.10.0', 'release.json', manifest('0.10.0', {
    'windows-x86_64': { installer: WIN, updater: WIN },
    'darwin-aarch64': { installer: DMG, updater: MAC_UPDATE },
    'darwin-x86_64': { installer: 'missing.dmg' },
    'linux-x86_64': { installer: '../../secret.txt' },
    'solaris-x86_64': { installer: WIN },
  }))
  put('0.11.0', 'release.json', '{ not json'); put('0.11.0', 'setup.exe', 'x')
  put('0.12.0', 'setup.exe', 'still uploading') // no release.json yet
  return root
}

async function serve(t, options = {}) {
  const logs = [], app = express()
  const mounted = registerClientReleaseRoutes(app, { publicBase: () => 'https://potluck.example/api/ov-platform', log: text => logs.push(text), cacheMs: 0, ...options })
  app.use((_req, res) => res.status(418).send('fell through'))
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve))
  t.onTestFinished(() => server.close())
  /** The path goes out exactly as written: fetch would tidy `..` away before sending. */
  const call = (path, { method = 'GET', headers = {} } = {}) => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: server.address().port, path, method, headers }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk)).on('end', () => {
        const body = Buffer.concat(chunks)
        resolve({ status: res.statusCode, headers: res.headers, body, text: body.toString('utf8'), json: () => JSON.parse(body.toString('utf8')) })
      })
    })
    req.on('error', reject).end()
  })
  return { call, logs, mounted }
}
const download = (version, name) => `/client/download/${version}/${encodeURIComponent(name)}`

describe('版本比较', () => {
  it('只认 x.y.z，按数字逐段比', () => {
    expect(parseVersion('0.5.0').parts).toEqual([0, 5, 0])
    for (const bad of ['', '1.2', '1.2.3.4', 'v1.2.3', '1.2.x', '01.2.3', '1.2.3-beta', ' 1.2.3', '1.2.3\n', '1..3', '1.2.1234567', null, 123]) expect(parseVersion(bad), String(bad)).toBeNull()
    expect(parseVersion('1.2.3-beta.1+build5', { loose: true })).toEqual({ parts: [1, 2, 3], pre: true })
    expect(parseVersion('1.2.3+build5', { loose: true }).pre).toBe(false)
    expect(compareVersions('1.10.0', '1.9.0')).toBe(1)
    expect(compareVersions('1.9.0', '1.10.0')).toBe(-1)
    expect(compareVersions('2.0.0', '1.99.99')).toBe(1)
    expect(compareVersions('0.5.1', '0.5.10')).toBe(-1)
    expect(compareVersions('1.2.3', '1.2.3')).toBe(0)
    expect(() => compareVersions('1.2', '1.2.3')).toThrow(TypeError)
  })
  it('当前版本一样或更高不更新，同号的预发布版要更新', () => {
    expect(needsUpdate('0.9.0', '0.10.0')).toBe(true)
    expect(needsUpdate('0.10.0', '0.10.0')).toBe(false)
    expect(needsUpdate('1.0.0', '0.10.0')).toBe(false)
    expect(needsUpdate('0.10.0-beta.1', '0.10.0')).toBe(true)
    expect(needsUpdate('0.11.0-beta.1', '0.10.0')).toBe(false)
  })
})

describe('路径和文件名', () => {
  it('文件名只能是一个名字', () => {
    for (const good of ['搭伙_0.5.0_x64-setup.exe', '搭伙.app.tar.gz', 'a b.dmg']) expect(isSafeFileName(good), good).toBe(true)
    for (const bad of ['', '.', '..', '.hidden', '../a', 'a/b', 'a\\b', 'C:a', 'a\u0000', 'a\nb', 'a.', 'a ', 'release.json', 'Release.JSON', 'x'.repeat(201), 5, null]) expect(isSafeFileName(bad), String(bad)).toBe(false)
  })
  it('只认目录里面的路径', () => {
    const root = join(temp, 'root')
    expect(isInside(root, join(root, 'a'))).toBe(true)
    expect(isInside(root, join(root, '..a'))).toBe(true)
    expect(isInside(root, root)).toBe(false)
    expect(isInside(root, join(root, '..'))).toBe(false)
    expect(isInside(root, join(root, '..', 'other'))).toBe(false)
    expect(isInside(root, `${root}-sibling${sep}a`)).toBe(false)
  })
  it('中文文件名按 RFC 5987 编码', () => {
    expect(contentDisposition("搭伙 (1)'s.exe")).toBe(`attachment; filename="__ (1)'s.exe"; filename*=UTF-8''%E6%90%AD%E4%BC%99%20%281%29%27s.exe`)
    expect(contentDisposition('a"b%.exe')).toContain('filename="a_b_.exe"')
  })
})

describe('清单校验', () => {
  const good = { version: '0.5.0', pub_date: '2026-11-25T02:00:00Z', notes: '', platforms: { 'windows-x86_64': { installer: 'a.exe', updater: 'a.exe' } } }
  it('写对的整份收下', () => {
    expect(parseReleaseManifest(good, '0.5.0')).toEqual({ release: { version: '0.5.0', pubDate: '2026-11-25T02:00:00Z', notes: '', platforms: { 'windows-x86_64': { installer: 'a.exe', updater: 'a.exe' } } }, problems: [] })
  })
  it('整份不能用的情况', () => {
    const broken = [
      [null, '0.5.0'], [[], '0.5.0'], ['text', '0.5.0'], [good, '0.5.1'],
      [{ ...good, version: 'v0.5.0' }, 'v0.5.0'], [{ ...good, extra: 1 }, '0.5.0'],
      [{ ...good, pub_date: '2026-11-25' }, '0.5.0'], [{ ...good, pub_date: '2026-13-45T10:00:00Z' }, '0.5.0'], [{ ...good, pub_date: 1 }, '0.5.0'],
      [{ ...good, notes: undefined }, '0.5.0'], [{ ...good, notes: 'x'.repeat(20001) }, '0.5.0'],
      [{ ...good, platforms: [] }, '0.5.0'], [{ ...good, platforms: {} }, '0.5.0'], [{ ...good, platforms: { 'windows-arm': { installer: 'a.exe' } } }, '0.5.0'],
    ]
    for (const [raw, dir] of broken) {
      const result = parseReleaseManifest(raw, dir)
      expect(result.release, JSON.stringify(raw)?.slice(0, 80)).toBeNull()
      expect(result.problems.length).toBeGreaterThan(0)
    }
  })
  it('坏的平台跳过，好的留下', () => {
    const result = parseReleaseManifest({ ...good, platforms: {
      ...good.platforms, 'darwin-aarch64': { installer: '../a.dmg' }, 'darwin-x86_64': {}, 'linux-x86_64': { installer: 'a.AppImage', sha256: 'x' }, 'linux-aarch64': 'a', 'plan9-x86_64': { installer: 'a' },
    } }, '0.5.0')
    expect(Object.keys(result.release.platforms)).toEqual(['windows-x86_64'])
    expect(result.problems).toHaveLength(5)
  })
})

it('同时下载的数量有上限，放回后能再进', () => {
  const slots = createDownloadSlots({ perIp: 2, total: 3 })
  const a1 = slots.enter('a'), a2 = slots.enter('a')
  expect(a1 && a2).toBeTruthy()
  expect(slots.enter('a')).toBeNull()
  const b1 = slots.enter('b')
  expect(slots.enter('c')).toBeNull()
  a1(); a1()
  expect(slots.count()).toBe(2)
  expect(slots.enter('c')).toBeTruthy()
  b1(); a2()
  expect(slots.count()).toBe(1)
})

describe('还没有发布', () => {
  for (const [name, dir] of [['没设目录', undefined], ['设成空', '  '], ['目录不存在', join(temp, 'nowhere')], ['空目录', mkdtempSync(join(temp, 'empty-'))]]) {
    it(name, async t => {
      const { call, logs } = await serve(t, { dir })
      const latest = await call('/client/releases.json')
      expect([latest.status, latest.json()]).toEqual([200, { latest: null }])
      expect((await call('/client/update/windows/x86_64/0.1.0')).status).toBe(204)
      expect((await call(download('0.10.0', WIN))).status).toBe(404)
      expect(logs).toEqual([])
    })
  }
})

describe('有发布', () => {
  it('releases.json 给出最新一版和文件确实在的安装包', async t => {
    const { call } = await serve(t, { dir: makeReleases() })
    const res = await call('/client/releases.json', { headers: { Host: 'evil.example', 'X-Forwarded-Host': 'evil.example' } })
    expect(res.status).toBe(200)
    expect(res.headers['cache-control']).toBe('public, max-age=60')
    expect(res.headers['x-content-type-options']).toBe('nosniff')
    expect(res.headers['set-cookie']).toBeUndefined()
    expect(res.json()).toEqual({ latest: {
      version: '0.10.0', pub_date: '2026-11-25T10:00:00+08:00', notes: '0.10.0 的更新说明',
      platforms: {
        'windows-x86_64': { file: WIN, size: 20, sha256: createHash('sha256').update(WIN_BYTES).digest('hex'), url: `https://potluck.example/client/download/0.10.0/${encodeURIComponent(WIN)}` },
        'darwin-aarch64': { file: DMG, size: 13, sha256: createHash('sha256').update('mac installer').digest('hex'), url: `https://potluck.example/client/download/0.10.0/${encodeURIComponent(DMG)}` },
      },
    } })
  })

  it('坏的条目跳过并记日志，同样的问题只记一次', async t => {
    const { call, logs } = await serve(t, { dir: makeReleases() })
    await call('/client/releases.json')
    const first = [...logs]
    for (const piece of ['0.11.0：release.json 读不出来', '0.10.0：不认识的平台：solaris-x86_64', '0.10.0：darwin-x86_64：找不到安装包 missing.dmg', '0.10.0：linux-x86_64：installer 不是一个合法的文件名', `0.10.0：darwin-aarch64：更新包 ${MAC_UPDATE} 没有可用的 .sig`]) {
      expect(first.some(line => line.includes(piece)), piece).toBe(true)
    }
    expect(first.some(line => line.includes('0.12.0'))).toBe(false)
    await call('/client/releases.json')
    expect(logs).toEqual(first)
  })

  it('下载：整份、文件名、长度、ETag，不带会话', async t => {
    const { call } = await serve(t, { dir: makeReleases() })
    const res = await call(download('0.10.0', WIN), { headers: { Cookie: 'session=abc', Authorization: 'Bearer zy_x' } })
    expect(res.status).toBe(200)
    expect(res.body.equals(WIN_BYTES)).toBe(true)
    expect(res.headers['content-length']).toBe('20')
    expect(res.headers['content-type']).toBe('application/octet-stream')
    expect(res.headers['accept-ranges']).toBe('bytes')
    expect(res.headers['x-content-type-options']).toBe('nosniff')
    expect(res.headers.etag).toMatch(/^"[0-9a-f]+-[0-9a-f]+"$/)
    expect(res.headers['content-disposition']).toBe(`attachment; filename="___0.10.0_x64-setup.exe"; filename*=UTF-8''%E6%90%AD%E4%BC%99_0.10.0_x64-setup.exe`)
    expect(res.headers['set-cookie']).toBeUndefined()
    const head = await call(download('0.10.0', WIN), { method: 'HEAD' })
    expect([head.status, head.headers['content-length'], head.body.length]).toEqual([200, '20', 0])
    expect((await call(download('0.9.0', 'old.app.tar.gz'))).text).toBe('old mac update')
  })

  it('下载：Range、续传、条件请求', async t => {
    const { call } = await serve(t, { dir: makeReleases() })
    const path = download('0.10.0', WIN)
    const part = await call(path, { headers: { Range: 'bytes=2-5' } })
    expect([part.status, part.text, part.headers['content-range'], part.headers['content-length']]).toEqual([206, '2345', 'bytes 2-5/20', '4'])
    const rest = await call(path, { headers: { Range: 'bytes=15-' } })
    expect([rest.status, rest.text, rest.headers['content-range']]).toEqual([206, 'fghij', 'bytes 15-19/20'])
    const tail = await call(path, { headers: { Range: 'bytes=-3' } })
    expect([tail.status, tail.text]).toEqual([206, 'hij'])
    const beyond = await call(path, { headers: { Range: 'bytes=50-60' } })
    expect([beyond.status, beyond.headers['content-range']]).toEqual([416, 'bytes */20'])
    const { etag } = part.headers
    const same = await call(path, { headers: { Range: 'bytes=15-', 'If-Range': etag } })
    expect([same.status, same.text]).toEqual([206, 'fghij'])
    const changed = await call(path, { headers: { Range: 'bytes=15-', 'If-Range': '"other"' } })
    expect([changed.status, changed.body.length]).toEqual([200, 20])
    const fresh = await call(path, { headers: { 'If-None-Match': etag } })
    expect([fresh.status, fresh.body.length]).toEqual([304, 0])
  })

  it('下载：清单外的、穿越的、形状不对的一律 404', async t => {
    const { call } = await serve(t, { dir: makeReleases() })
    const file = encodeURIComponent(WIN)
    const paths = [
      '/client/download/0.10.0/unlisted.txt', '/client/download/0.10.0/release.json', `/client/download/0.10.0/${file}.sig`, `/client/download/0.9.0/${file}`,
      '/client/download/0.10.0/..%2f..%2fsecret.txt', '/client/download/0.10.0/%2e%2e%2f%2e%2e%2fsecret.txt', '/client/download/0.10.0/..%5c..%5csecret.txt',
      '/client/download/0.10.0/%252e%252e%252fsecret.txt', '/client/download/0.10.0/../../secret.txt', '/client/download/../secret.txt', '/client/download/..%2f/secret.txt',
      '/client/download/%2e%2e/secret.txt', '/client/download/0.10.0/..', '/client/download/0.10.0/%2e%2e', `/client/download/0.10.0%2f..%2f0.10.0/${file}`,
      `/client/download/0.10.0/${file}%00`, `/client/download/0.10.0/%00${file}`, '/client/download/0.10.0/%zz', '/client/download/0.10.0/%E0%A4%A',
      `/client/download/0.10.0/sub/${file}`, `/client/download/0.10.0/${file}/`, '/client/download/0.10.0/', '/client/download/0.10.0', '/client/download/', '/client/download',
      `/client/download/v0.10.0/${file}`, `/client/download/0.10/${file}`, `/client/download/0.10.0.0/${file}`, `/client/download/00.10.0/${file}`, `/client/download/0.10.0-beta/${file}`,
      `/client/download/0.12.0/setup.exe`, `/client/download/0.11.0/setup.exe`, `/client/download//${file}`, `/client/download/0.10.0//${file}`,
    ]
    for (const path of paths) {
      const res = await call(path)
      expect(res.status, path).toBe(404)
      expect(res.text, path).not.toContain(SECRET)
      expect(res.headers['content-disposition'], path).toBeUndefined()
      expect(res.headers['x-content-type-options'], path).toBe('nosniff')
    }
    expect((await call(`/client/download/0.10.0/${file}`, { method: 'POST' })).status).toBe(405)
    // Nothing lists a directory, and what is not one of the three addresses is left to whoever comes next.
    expect((await call('/client/')).status).toBe(418)
    expect((await call('/client/0.10.0/')).status).toBe(418)
    expect((await call('/client/releases.json/x')).status).toBe(404)
  })

  it('下载：指到发布目录外面的链接不认', async t => {
    const root = makeReleases(), outside = mkdtempSync(join(temp, 'outside-'))
    writeFileSync(join(outside, 'setup.exe'), SECRET); writeFileSync(join(outside, 'setup.exe.sig'), SIGNATURE)
    writeFileSync(join(outside, 'release.json'), manifest('0.13.0', { 'windows-x86_64': { installer: 'setup.exe', updater: 'setup.exe' } }))
    // A whole version directory that is a link to somewhere else (a junction needs no privilege on Windows).
    symlinkSync(outside, join(root, '0.13.0'), 'junction')
    let fileLink = true
    try { symlinkSync(join(outside, 'setup.exe'), join(root, '0.10.0', 'link.exe'), 'file') } catch { fileLink = false }
    if (fileLink) {
      writeFileSync(join(root, '0.10.0', 'link.exe.sig'), SIGNATURE)
      writeFileSync(join(root, '0.10.0', 'release.json'), manifest('0.10.0', { 'windows-x86_64': { installer: WIN, updater: WIN }, 'darwin-aarch64': { installer: 'link.exe', updater: 'link.exe' } }))
    }
    const { call, logs } = await serve(t, { dir: root })
    const latest = (await call('/client/releases.json')).json().latest
    expect(latest.version).toBe('0.10.0')
    expect(Object.keys(latest.platforms)).toEqual(fileLink ? ['windows-x86_64'] : ['windows-x86_64', 'darwin-aarch64'])
    for (const path of ['/client/download/0.13.0/setup.exe', '/client/download/0.10.0/link.exe']) {
      const res = await call(path)
      expect([res.status, res.text.includes(SECRET)], path).toEqual([404, false])
    }
    expect((await call('/client/update/windows/x86_64/0.10.0')).status).toBe(204)
    expect(logs.some(line => line.includes('0.13.0：不是发布目录里的一个目录'))).toBe(true)
    if (fileLink) expect(logs.some(line => line.includes('darwin-aarch64：找不到安装包 link.exe'))).toBe(true)
  })

  it('下载：同一来源同时下的太多回 429', async t => {
    const { call, mounted } = await serve(t, { dir: makeReleases(), perIp: 1 })
    const held = mounted.slots.enter('203.0.113.9')
    const busy = await call(download('0.10.0', WIN), { headers: { 'X-Real-IP': '203.0.113.9', 'X-Forwarded-For': '198.51.100.44' } })
    expect([busy.status, busy.headers['retry-after'], busy.headers['content-disposition']]).toEqual([429, '10', undefined])
    expect((await call(download('0.10.0', WIN), { headers: { 'X-Real-IP': '203.0.113.10' } })).status).toBe(200)
    held()
    expect((await call(download('0.10.0', WIN), { headers: { 'X-Real-IP': '203.0.113.9' } })).status).toBe(200)
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(mounted.slots.count()).toBe(0)
  })

  it('download concurrency groups addresses from the selected header by IPv6 /64', async t => {
    const { call, mounted } = await serve(t, { dir: makeReleases(), perIp: 1 })
    const release = mounted.slots.enter('2001:db8:1::5')
    try {
      expect((await call(download('0.10.0', WIN), { headers: { 'X-Real-IP': '2001:db8:1::99' } })).status).toBe(429)
      expect((await call(download('0.10.0', WIN), { headers: { 'X-Forwarded-For': '2001:db8:1::99' } })).status).toBe(200)
    } finally { release() }
  })

  it('download limits ignore forwarded addresses from an untrusted socket peer', async t => {
    vi.stubEnv('POTLUCK_TRUSTED_PROXIES', '10.0.0.0/8')
    t.onTestFinished(() => vi.unstubAllEnvs())
    const { call, mounted } = await serve(t, { dir: makeReleases(), perIp: 1 })
    const release = mounted.slots.enter('127.0.0.1')
    try {
      expect((await call(download('0.10.0', WIN), { headers: { 'X-Real-IP': '192.0.2.7', 'X-Forwarded-For': '192.0.2.8' } })).status).toBe(429)
    } finally { release() }
  })

  it('更新检查：有新版给出地址和签名', async t => {
    const { call } = await serve(t, { dir: makeReleases() })
    const res = await call('/client/update/windows/x86_64/0.9.0', { headers: { Host: 'evil.example' } })
    expect(res.status).toBe(200)
    expect(res.headers['cache-control']).toBe('no-store')
    expect(res.headers['x-content-type-options']).toBe('nosniff')
    expect(res.json()).toEqual({
      version: '0.10.0', notes: '0.10.0 的更新说明', pub_date: '2026-11-25T10:00:00+08:00',
      url: `https://potluck.example/client/download/0.10.0/${encodeURIComponent(WIN)}`, signature: SIGNATURE,
    })
    expect((await call(new URL(res.json().url).pathname)).body.equals(WIN_BYTES)).toBe(true)
    expect((await call('/client/update/windows/x86_64/0.10.0-beta.1')).status).toBe(200)
  })

  it('更新检查：已是最新、更高、没有产物、缺 .sig 都回 204', async t => {
    const { call } = await serve(t, { dir: makeReleases() })
    for (const path of [
      '/client/update/windows/x86_64/0.10.0', '/client/update/windows/x86_64/0.10.1', '/client/update/windows/x86_64/1.0.0', '/client/update/windows/x86_64/0.11.0-beta.1',
      '/client/update/windows/aarch64/0.1.0', '/client/update/linux/x86_64/0.1.0', '/client/update/darwin/x86_64/0.1.0',
      '/client/update/darwin/aarch64/0.9.0', // 0.10.0 的更新包缺 .sig，0.9.0 已是这个平台能拿到的最新
    ]) {
      const res = await call(path)
      expect([res.status, res.body.length], path).toEqual([204, 0])
    }
    // 缺 .sig 的那一版跳过，这个平台拿到的是上一个完整的版本。
    const older = await call('/client/update/darwin/aarch64/0.8.0')
    expect([older.status, older.json().version, older.json().signature, older.json().url]).toEqual([200, '0.9.0', 'b2xkLW1hYw==', 'https://potluck.example/client/download/0.9.0/old.app.tar.gz'])
  })

  it('更新检查：平台、架构、版本不认识回 400，形状不对回 404', async t => {
    const { call } = await serve(t, { dir: makeReleases() })
    for (const path of ['/client/update/solaris/x86_64/0.1.0', '/client/update/Windows/x86_64/0.1.0', '/client/update/windows/i686/0.1.0', '/client/update/windows/x64/0.1.0', '/client/update/windows/x86_64/abc', '/client/update/windows/x86_64/1.2', '/client/update/windows/x86_64/..%2f..']) {
      const res = await call(path)
      expect([res.status, typeof res.json().error], path).toEqual([400, 'string'])
    }
    for (const path of ['/client/update/windows/x86_64', '/client/update/windows/x86_64/0.1.0/extra', '/client/update', '/client/update/windows/x86_64/%zz']) expect((await call(path)).status, path).toBe(404)
  })

  it('报错按请求的语言说，带稳定的 code；状态码和响应头照旧', async t => {
    const { call, mounted } = await serve(t, { dir: makeReleases(), perIp: 1 })
    const en = { 'Accept-Language': 'en' }, zh = { 'Accept-Language': 'zh-CN' }
    const missing = await call('/client/download/0.10.0/unlisted.txt', { headers: en })
    expect([missing.status, missing.headers['cache-control'], missing.json()]).toEqual([404, 'no-store', { error: "There's no such file.", code: 'RELEASE_FILE_NOT_FOUND' }])
    expect((await call('/client/download/0.10.0/unlisted.txt', { headers: zh })).json()).toEqual({ error: '没有这个文件', code: 'RELEASE_FILE_NOT_FOUND' })
    const posted = await call(download('0.10.0', WIN), { method: 'POST', headers: en })
    expect([posted.status, posted.headers.allow, posted.json()]).toEqual([405, 'GET, HEAD', { error: 'Only GET is supported.', code: 'RELEASE_METHOD_NOT_ALLOWED' }])
    expect((await call('/client/update/solaris/x86_64/0.1.0', { headers: en })).json()).toEqual({ error: 'target must be windows, darwin or linux, and arch must be x86_64 or aarch64.', code: 'RELEASE_TARGET_INVALID' })
    expect((await call('/client/update/windows/x86_64/abc', { headers: zh })).json()).toEqual({ error: '当前版本必须是 x.y.z', code: 'RELEASE_VERSION_INVALID' })
    const held = mounted.slots.enter('203.0.113.9')
    const busy = await call(download('0.10.0', WIN), { headers: { ...en, 'X-Real-IP': '203.0.113.9' } })
    expect([busy.status, busy.headers['retry-after'], busy.json()]).toEqual([429, '10', { error: 'Too many downloads at once. Please try again shortly.', code: 'RELEASE_DOWNLOADS_BUSY' }])
    held()
    // Nothing said in the request: English.
    expect((await call('/client/download/0.10.0/unlisted.txt')).json().error).toBe("There's no such file.")
  })
})

it('面板挂路由的地方带上了这三个地址', async t => {
  const dir = makeReleases(), before = process.env.POTLUCK_CLIENT_RELEASES_DIR
  process.env.POTLUCK_CLIENT_RELEASES_DIR = dir
  t.onTestFinished(() => { if (before === undefined) delete process.env.POTLUCK_CLIENT_RELEASES_DIR; else process.env.POTLUCK_CLIENT_RELEASES_DIR = before })
  const app = express()
  registerPanelRoutes(app, { publicBase: () => 'https://potluck.example/api/ov-platform', log: () => {}, groups: {}, goals: {} })
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve))
  t.onTestFinished(() => server.close())
  const res = await fetch(`http://127.0.0.1:${server.address().port}/client/releases.json`)
  expect([res.status, (await res.json()).latest.version]).toEqual([200, '0.10.0'])
})

// The home page's download card is written by the server (the page asks for nothing extra when it loads).
it('the home page shows the download card only when an installer is published, and links only to this site', async () => {
  const { renderHomePage, clientDownloadCard } = await import('../server/home-page.mjs')
  const download = { version: '0.5.0', platforms: { 'windows-x86_64': { url: '/client/download/0.5.0/potluck_0.5.0_x64-setup.exe' }, 'darwin-aarch64': { url: '/client/download/0.5.0/%E6%90%AD%E4%BC%99_0.5.0_aarch64.dmg' } } }
  const page = await renderHomePage({ nonce: 'n', download, locale: 'zh-CN' })
  expect(page).toContain('href="/client/download/0.5.0/potluck_0.5.0_x64-setup.exe"')
  expect(page).toContain('href="/client/download/0.5.0/%E6%90%AD%E4%BC%99_0.5.0_aarch64.dmg"')
  expect(page).toContain('版本 0.5.0')
  // In English, the same card in English words (and the page switching language fills them again from their keys).
  const english = await renderHomePage({ nonce: 'n', download, locale: 'en' })
  expect(english).toContain('>Version 0.5.0</span>')
  expect(english).toContain('data-i18n="home.download.version" data-i18n-params="{&quot;version&quot;:&quot;0.5.0&quot;}"')
  expect(english).toContain('>Windows</span>')
  expect(clientDownloadCard(download, 'en')).not.toMatch(/[一-鿿]/)
  expect(page).not.toContain('__CLIENT_DOWNLOAD__')
  // Nothing published, or the page is the client's own welcome page: no card.
  for (const none of [await renderHomePage({ nonce: 'n' }), await renderHomePage({ nonce: 'n', download, client: true })]) {
    expect(none).not.toContain('class="panel-bypass client-dl')
    expect(none).not.toContain('__CLIENT_DOWNLOAD__')
  }
  // One platform only: one button, and no word about the Mac.
  const win = clientDownloadCard({ version: '0.5.0', platforms: { 'windows-x86_64': download.platforms['windows-x86_64'] } }, 'zh-CN')
  expect(win.match(/<a class="bypass-btn"/g)).toHaveLength(1)
  expect(win).not.toContain('Apple')
  // An address that is not this site's download path is never linked; a version is written as text.
  for (const url of ['https://evil.example/x.exe', '//evil.example/client/download/1/x', '/client/download/0.5.0/a/b', '/client/download/0.5.0/a?x=1', 'javascript:alert(1)']) {
    expect(clientDownloadCard({ version: '0.5.0', platforms: { 'windows-x86_64': { url } } })).toBe('')
  }
  expect(clientDownloadCard({ version: '<b>"', platforms: download.platforms }, 'zh-CN')).toContain('版本 &lt;b&gt;&quot;')
})

// With the files also at a public address (GitHub Releases, a CDN), a download is sent there once it is known to be a published file.
it('a download goes to the mirror when one is configured, and only for a published file', async t => {
  const dir = join(temp, 'mirror'); mkdirSync(join(dir, '0.5.0'), { recursive: true })
  writeFileSync(join(dir, '0.5.0', 'potluck_0.5.0_x64-setup.exe'), 'installer')
  writeFileSync(join(dir, '0.5.0', 'release.json'), JSON.stringify({ version: '0.5.0', pub_date: '2026-11-25T10:00:00+08:00', notes: '', platforms: { 'windows-x86_64': { installer: 'potluck_0.5.0_x64-setup.exe' } } }))
  const mirrored = await serve(t, { dir, downloadBase: 'https://bucket.example/potluck/client/' })
  const sent = await mirrored.call('/client/download/0.5.0/potluck_0.5.0_x64-setup.exe')
  expect(sent.status).toBe(302)
  expect(sent.headers.location).toBe('https://bucket.example/potluck/client/0.5.0/potluck_0.5.0_x64-setup.exe')
  // What is not published is not sent anywhere.
  for (const path of ['/client/download/0.5.0/release.json', '/client/download/0.5.0/other.exe', '/client/download/0.4.0/potluck_0.5.0_x64-setup.exe']) expect((await mirrored.call(path)).status).toBe(404)
  // The address the home page and the updater are given stays this site's own.
  expect(JSON.parse((await mirrored.call('/client/releases.json')).body).latest.platforms['windows-x86_64'].url).toBe('https://potluck.example/client/download/0.5.0/potluck_0.5.0_x64-setup.exe')
  // A mirror that is not a plain https address is ignored: the file is sent from here, and a line is logged.
  for (const downloadBase of ['http://bucket.example/x', 'not a url', 'https://user@bucket.example/x', 'https://:secret@bucket.example/x', 'https://bucket.example/x?y=1']) {
    const plain = await serve(t, { dir, downloadBase })
    const got = await plain.call('/client/download/0.5.0/potluck_0.5.0_x64-setup.exe')
    expect(got.status).toBe(200)
    expect(String(got.body)).toBe('installer')
    expect(plain.logs.some(line => line.includes('POTLUCK_CLIENT_DOWNLOAD_BASE'))).toBe(true)
  }
})

// The client's welcome page and the web's home page offer the same sign-in; only the client's is told where the
// sign-in page for the system browser is.
it('the desktop client welcome page and the web home page offer the same sign-in; only the client is told the browser sign-in page', async () => {
  const { renderHomePage } = await import('../server/home-page.mjs')
  const login = { oidc: { label: '用公司账号登录' }, signup: { enabled: false } }
  const config = page => JSON.parse(/<script[^>]*id="zyLogin"[^>]*>([^<]*)<\/script>/.exec(page)[1])
  const web = await renderHomePage({ login, nonce: 'n', clientLoginUrl: 'https://potluck.example/api/auth/login', locale: 'zh-CN' })
  const client = await renderHomePage({ login, nonce: 'n', client: true, clientLoginUrl: 'https://potluck.example/api/auth/login', locale: 'zh-CN' })
  expect(config(web)).toEqual({ oidc: { label: '用公司账号登录' }, signup: { enabled: false, inviteCode: false } })
  expect(config(client)).toEqual({ oidc: { label: '用公司账号登录' }, signup: { enabled: false, inviteCode: false }, clientLoginUrl: 'https://potluck.example/api/auth/login' })
  expect(client).toContain('<html lang="zh-CN" data-theme="light" data-client="1">')
  expect(web).toContain('<html lang="zh-CN" data-theme="light">')
  // And in English, the same page with the language it is in.
  expect(await renderHomePage({ login, nonce: 'n', client: true, clientLoginUrl: 'https://potluck.example/api/auth/login', locale: 'en' })).toContain('<html lang="en" data-theme="light" data-client="1">')
})

it('a download base may name where the version goes, as GitHub Releases tags do', async t => {
  const dir = join(temp, 'mirror-tag'); mkdirSync(join(dir, '0.6.0'), { recursive: true })
  writeFileSync(join(dir, '0.6.0', 'potluck_0.6.0_x64-setup.exe'), 'installer')
  writeFileSync(join(dir, '0.6.0', 'release.json'), JSON.stringify({ version: '0.6.0', pub_date: '2026-11-25T10:00:00+08:00', notes: '', platforms: { 'windows-x86_64': { installer: 'potluck_0.6.0_x64-setup.exe' } } }))
  const mirrored = await serve(t, { dir, downloadBase: 'https://github.com/example/potluck/releases/download/v{version}' })
  const sent = await mirrored.call('/client/download/0.6.0/potluck_0.6.0_x64-setup.exe')
  expect(sent.status).toBe(302)
  expect(sent.headers.location).toBe('https://github.com/example/potluck/releases/download/v0.6.0/potluck_0.6.0_x64-setup.exe')
})

describe('a public release address instead of a local directory', () => {
  const RELEASE_URL = 'https://github.com/example/potluck/releases/latest/download/release.json'
  const remote = { version: '0.7.0', pub_date: '2026-11-30T10:00:00+08:00', notes: '公开发布', platforms: {
    'windows-x86_64': { installer: 'potluck_0.7.0_x64-setup.exe', installer_size: 1234, installer_sha256: 'a'.repeat(64), updater: 'potluck_0.7.0_x64-setup.exe', updater_signature: SIGNATURE },
    'darwin-aarch64': { installer: '搭伙_0.7.0_aarch64.dmg', updater: '搭伙.app.tar.gz' },
  } }
  // A stand-in for the public address: what it holds, and every address asked.
  const stand = files => { const asked = []; return { asked, fetch: async url => { asked.push(String(url)); const body = files[String(url)]; return body === undefined ? new Response('not found', { status: 404 }) : new Response(body) } } }

  it('reads the manifest there, links the home page to this site, and sends each download to the file next to it', async t => {
    const site = stand({ [RELEASE_URL]: JSON.stringify(remote), [new URL(encodeURIComponent('搭伙.app.tar.gz.sig'), RELEASE_URL).href]: 'bWFjLXNpZw==\n' })
    const s = await serve(t, { dir: '', releasesUrl: RELEASE_URL, fetch: site.fetch })
    const latest = (await s.call('/client/releases.json')).json().latest
    expect(latest).toMatchObject({ version: '0.7.0', notes: '公开发布' })
    expect(latest.platforms['windows-x86_64']).toEqual({ file: 'potluck_0.7.0_x64-setup.exe', size: 1234, sha256: 'a'.repeat(64), url: 'https://potluck.example/client/download/0.7.0/potluck_0.7.0_x64-setup.exe' })
    // What the manifest does not say is left out, never made up.
    expect(latest.platforms['darwin-aarch64']).toEqual({ file: '搭伙_0.7.0_aarch64.dmg', url: `https://potluck.example/client/download/0.7.0/${encodeURIComponent('搭伙_0.7.0_aarch64.dmg')}` })
    const sent = await s.call('/client/download/0.7.0/potluck_0.7.0_x64-setup.exe')
    expect(sent.status).toBe(302)
    expect(sent.headers.location).toBe('https://github.com/example/potluck/releases/latest/download/potluck_0.7.0_x64-setup.exe')
    // The updater gets the signature written in the manifest, or the .sig next to the file.
    expect((await s.call('/client/update/windows/x86_64/0.6.0')).json()).toMatchObject({ version: '0.7.0', signature: SIGNATURE, url: 'https://potluck.example/client/download/0.7.0/potluck_0.7.0_x64-setup.exe' })
    expect((await s.call('/client/update/darwin/aarch64/0.6.0')).json()).toMatchObject({ version: '0.7.0', signature: 'bWFjLXNpZw==' })
    expect((await s.call('/client/update/windows/x86_64/0.7.0')).status).toBe(204)
    // Nothing that is not in the manifest is sent anywhere.
    for (const path of ['/client/download/0.7.0/release.json', '/client/download/0.7.0/other.exe', '/client/download/0.6.0/potluck_0.7.0_x64-setup.exe']) expect((await s.call(path)).status).toBe(404)
  })

  it('treats an address it cannot read, a broken manifest or a plain http address as nothing published', async t => {
    for (const [releasesUrl, files] of [[RELEASE_URL, {}], [RELEASE_URL, { [RELEASE_URL]: '{ not json' }], [RELEASE_URL, { [RELEASE_URL]: JSON.stringify({ ...remote, platforms: { 'windows-x86_64': { installer: '../x.exe' } } }) }], ['http://example.com/release.json', { 'http://example.com/release.json': JSON.stringify(remote) }]]) {
      const site = stand(files)
      const s = await serve(t, { dir: '', releasesUrl, fetch: site.fetch })
      expect((await s.call('/client/releases.json')).json()).toEqual({ latest: null })
      expect(s.logs.length).toBeGreaterThan(0)
    }
    // A local directory, where there is one, wins.
    const local = await serve(t, { dir: makeReleases(), releasesUrl: RELEASE_URL, fetch: stand({ [RELEASE_URL]: JSON.stringify(remote) }).fetch })
    expect((await local.call('/client/releases.json')).json().latest.version).toBe('0.10.0')
  })

  it('keeps the manifest of a local directory to the fields it always had', () => {
    const raw = { version: '0.7.0', pub_date: '2026-11-30T10:00:00+08:00', notes: '', platforms: { 'windows-x86_64': { installer: 'a.exe', installer_size: 3 } } }
    expect(parseReleaseManifest(raw, '0.7.0').release).toBeNull()
    expect(parseReleaseManifest(raw, '0.7.0', { remote: true }).release.platforms['windows-x86_64']).toEqual({ installer: 'a.exe', installer_size: 3 })
    expect(parseReleaseManifest({ ...raw, platforms: { 'windows-x86_64': { installer: 'a.exe', installer_sha256: 'xyz' } } }, '0.7.0', { remote: true }).release).toBeNull()
  })
})
