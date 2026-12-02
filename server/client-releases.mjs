/**
 * 搭伙桌面客户端的下载和自动更新：三个公开、只读的地址，都在 `/client/` 下。
 *
 *   GET /client/releases.json                    最新一版和各平台的安装包（给首页用）
 *   GET /client/download/:version/:file          发一个安装包或更新包，可续传
 *   GET /client/update/:target/:arch/:current    Tauri updater 的检查地址
 *
 * 安装包不在镜像里，有两种放法，都不需要对象存储：
 *   - 本地发布目录 `POTLUCK_CLIENT_RELEASES_DIR`：一个版本一个子目录，目录里一份 `release.json` 说明这一版有哪些文件，
 *     文件由这里发（或由 `POTLUCK_CLIENT_DOWNLOAD_BASE` 指的公开地址发，比如 GitHub Releases）。
 *   - 公开发布地址 `POTLUCK_CLIENT_RELEASES_URL`：一份公开的 `release.json`（比如 GitHub Releases 最新一版的附件），
 *     安装包就在它旁边。这里只读那份清单，下载转到清单旁边的文件。
 * 这里只读不写；两个都没设、目录不在、清单写坏、地址取不到，都当作「还没有发布」，首页不出下载卡片。
 * 目录结构、清单格式和发版步骤见 docs/self-hosting.md「Desktop client downloads」。
 */
import { clientAddress, addressBucket } from './client-address.mjs'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile, readdir, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { appError, errorBody } from './i18n/index.mjs'

// What is wrong with a manifest or the release directory only goes to the log (for whoever runs the deployment) and
// keeps its words. The three addresses refuse in the request's language (releases.json), with the status and headers
// they always had.

export const MANIFEST_NAME = 'release.json'
export const TARGETS = ['windows', 'darwin', 'linux']
export const ARCHES = ['x86_64', 'aarch64']
export const PLATFORMS = TARGETS.flatMap(target => ARCHES.map(arch => `${target}-${arch}`))

const NUMBER = '(0|[1-9]\\d{0,5})'
const STRICT_VERSION = new RegExp(`^${NUMBER}\\.${NUMBER}\\.${NUMBER}$`)
const LOOSE_VERSION = new RegExp(`^${NUMBER}\\.${NUMBER}\\.${NUMBER}(-[0-9A-Za-z.-]{1,64})?(\\+[0-9A-Za-z.-]{1,64})?$`)
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/
const MAX_MANIFEST_BYTES = 256 * 1024
const MAX_NOTES_LENGTH = 20000
const MAX_SIGNATURE_BYTES = 8192
const MAX_VERSIONS = 50

/**
 * `x.y.z` 拆成三个数。发布目录名和清单里的版本只认这个形状（`loose` 为假）；客户端报上来的当前版本
 * 还可以带 `-beta.1`、`+build` 这样的尾巴（`loose` 为真）。认不出来返回 null。
 */
export function parseVersion(text, { loose = false } = {}) {
  const found = typeof text === 'string' ? (loose ? LOOSE_VERSION : STRICT_VERSION).exec(text) : null
  return found ? { parts: [Number(found[1]), Number(found[2]), Number(found[3])], pre: Boolean(found[4]) } : null
}

/** 按数字逐段比：1.10.0 大于 1.9.0。尾巴不参与。返回 -1、0、1；有一边认不出来就抛错。 */
export function compareVersions(a, b) {
  const left = parseVersion(a, { loose: true }), right = parseVersion(b, { loose: true })
  if (!left || !right) throw new TypeError('版本号必须是 x.y.z')
  for (let i = 0; i < 3; i++) if (left.parts[i] !== right.parts[i]) return left.parts[i] < right.parts[i] ? -1 : 1
  return 0
}

/** 客户端现在是 `current`，服务器上有 `available`：要不要更新。同号的预发布版算旧的。 */
export function needsUpdate(current, available) {
  const order = compareVersions(current, available)
  return order < 0 || (order === 0 && parseVersion(current, { loose: true }).pre)
}

/**
 * 一个能放在版本目录里往外发的文件名：就是一个名字，不是路径。斜杠、反斜杠、冒号、控制字符、
 * 以点开头（含 `.`、`..`）、以点或空格结尾的都不认，清单文件自己也不往外发。
 */
export function isSafeFileName(name) {
  return typeof name === 'string' && name.length > 0 && Buffer.byteLength(name) <= 200
    // eslint-disable-next-line no-control-regex
    && !/[/\\:*?"<>|\u0000-\u001f\u007f]/.test(name)
    && !name.startsWith('.') && !/[. ]$/.test(name) && name.toLowerCase() !== MANIFEST_NAME
}

/** `target` 是不是在 `root` 里面（两个都要是解析过符号链接的绝对路径）。 */
export function isInside(root, target) {
  const rel = relative(root, target)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/** 下载时的文件名头：一个只含 ASCII 的后备名，加 RFC 5987 编码的原名（中文名靠它）。 */
export function contentDisposition(name) {
  const fallback = name.replace(/[^\x20-\x7e]|["\\%]/g, '_')
  const encoded = encodeURIComponent(name).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`
}

const plainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const unknownKeys = (value, allowed) => Object.keys(value).filter(key => !allowed.includes(key))

/**
 * 校验一份 `release.json`（已经 JSON.parse 过的值）。`dirVersion` 是它所在目录的名字，清单里的版本必须和它一样。
 * 整份不能用时 `release` 为 null；只是某个平台写坏时跳过那个平台。`problems` 是每一处问题的一句话，用来记日志。
 */
export function parseReleaseManifest(raw, dirVersion, { remote = false } = {}) {
  const problems = []
  const bad = text => { problems.push(text); return { release: null, problems } }
  if (!plainObject(raw)) return bad('清单不是一个 JSON 对象')
  const extra = unknownKeys(raw, ['version', 'pub_date', 'notes', 'platforms'])
  if (extra.length) return bad(`清单里有不认识的字段：${extra.join('、')}`)
  if (!parseVersion(raw.version)) return bad('version 必须是 x.y.z')
  if (raw.version !== dirVersion) return bad(`version（${raw.version}）和目录名（${dirVersion}）不一致`)
  if (typeof raw.pub_date !== 'string' || !RFC3339.test(raw.pub_date) || Number.isNaN(Date.parse(raw.pub_date))) return bad('pub_date 必须是 RFC 3339 时间，如 2026-11-25T10:00:00+08:00')
  if (typeof raw.notes !== 'string' || raw.notes.length > MAX_NOTES_LENGTH) return bad(`notes 必须是字符串，最长 ${MAX_NOTES_LENGTH} 字`)
  if (!plainObject(raw.platforms)) return bad('platforms 必须是一个对象')
  const platforms = {}
  for (const [key, entry] of Object.entries(raw.platforms)) {
    if (!PLATFORMS.includes(key)) { problems.push(`不认识的平台：${key}`); continue }
    if (!plainObject(entry)) { problems.push(`${key}：必须是一个对象`); continue }
    // 公开地址上的清单可以顺带写安装包的大小、sha256 和更新包的签名（这里读不到那些文件本身）。
    const more = unknownKeys(entry, remote ? ['installer', 'updater', 'installer_size', 'installer_sha256', 'updater_signature'] : ['installer', 'updater'])
    if (more.length) { problems.push(`${key}：有不认识的字段：${more.join('、')}`); continue }
    if (entry.installer === undefined && entry.updater === undefined) { problems.push(`${key}：installer 和 updater 至少写一个`); continue }
    const wrong = ['installer', 'updater'].find(field => entry[field] !== undefined && !isSafeFileName(entry[field]))
    if (wrong) { problems.push(`${key}：${wrong} 不是一个合法的文件名`); continue }
    if (remote && entry.installer_size !== undefined && !(Number.isSafeInteger(entry.installer_size) && entry.installer_size > 0)) { problems.push(`${key}：installer_size 必须是正整数`); continue }
    if (remote && entry.installer_sha256 !== undefined && !(typeof entry.installer_sha256 === 'string' && /^[0-9a-f]{64}$/.test(entry.installer_sha256))) { problems.push(`${key}：installer_sha256 必须是 64 位小写十六进制`); continue }
    if (remote && entry.updater_signature !== undefined && !(typeof entry.updater_signature === 'string' && entry.updater_signature.length <= MAX_SIGNATURE_BYTES && /^[A-Za-z0-9+/=\s]+$/.test(entry.updater_signature))) { problems.push(`${key}：updater_signature 不是可用的签名`); continue }
    platforms[key] = { ...(entry.installer !== undefined ? { installer: entry.installer } : {}), ...(entry.updater !== undefined ? { updater: entry.updater } : {}),
      ...(remote ? Object.fromEntries(['installer_size', 'installer_sha256', 'updater_signature'].filter(field => entry[field] !== undefined).map(field => [field, field === 'updater_signature' ? entry[field].trim() : entry[field]])) : {}) }
  }
  if (!Object.keys(platforms).length) return bad('没有一个可用的平台')
  return { release: { version: raw.version, pubDate: raw.pub_date, notes: raw.notes, platforms }, problems }
}

/**
 * 读发布目录。`list()` 返回可用的版本，新的在前；每个版本里只留下文件确实在、确实在自己目录里的平台。
 * 结果留 `cacheMs` 毫秒，免得公开地址每来一次就读一遍盘。同样的问题只记一次日志。
 */
export function createClientReleases({ dir, log = console.error, cacheMs = 5000 } = {}) {
  const base = String(dir ?? '').trim()
  const hashes = new Map()
  let cached = null, cachedAt = 0, running = null, lastProblems = ''

  /** 版本目录里的一个文件：解析符号链接后仍在这个版本目录里的普通文件，否则 null。 */
  const locate = async (version, name) => {
    if (!base || !parseVersion(version) || !isSafeFileName(name)) return null
    try {
      const root = await realpath(base)
      const home = await realpath(join(root, version))
      if (!isInside(root, home)) return null
      const path = await realpath(join(home, name))
      if (!isInside(home, path)) return null
      const info = await stat(path)
      return info.isFile() ? { name, path, size: info.size, mtimeMs: Math.floor(info.mtimeMs) } : null
    } catch { return null }
  }

  const readSignature = async (version, name) => {
    const file = await locate(version, `${name}.sig`)
    if (!file || file.size === 0 || file.size > MAX_SIGNATURE_BYTES) return null
    const text = (await readFile(file.path, 'utf8')).trim()
    return /^[A-Za-z0-9+/=\s]+$/.test(text) ? text : null
  }

  const loadVersion = async (version, problems) => {
    const note = text => problems.push(`${version}：${text}`)
    let raw
    try {
      const root = await realpath(base), home = await realpath(join(root, version))
      if (!isInside(root, home) || !(await stat(home)).isDirectory()) { note('不是发布目录里的一个目录'); return null }
      const file = await realpath(join(home, MANIFEST_NAME)).catch(() => null)
      if (!file) return null // 还没放清单：文件还在传，不算问题
      const info = await stat(file)
      if (!isInside(home, file) || !info.isFile() || info.size > MAX_MANIFEST_BYTES) { note(`${MANIFEST_NAME} 不可用（要是本目录里的普通文件，不超过 256KB）`); return null }
      raw = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''))
    } catch (error) { note(`${MANIFEST_NAME} 读不出来：${error?.message ?? error}`); return null }
    const parsed = parseReleaseManifest(raw, version)
    parsed.problems.forEach(note)
    if (!parsed.release) return null
    const platforms = {}
    for (const [key, entry] of Object.entries(parsed.release.platforms)) {
      const found = {}
      if (entry.installer) {
        const file = await locate(version, entry.installer)
        if (file) found.installer = file; else note(`${key}：找不到安装包 ${entry.installer}`)
      }
      if (entry.updater) {
        const file = await locate(version, entry.updater)
        const signature = file ? await readSignature(version, entry.updater) : null
        if (!file) note(`${key}：找不到更新包 ${entry.updater}`)
        else if (!signature) note(`${key}：更新包 ${entry.updater} 没有可用的 .sig`)
        else found.updater = { ...file, signature }
      }
      if (found.installer || found.updater) platforms[key] = found
    }
    if (!Object.keys(platforms).length) { note('没有一个平台的文件可用，这一版不发'); return null }
    return { ...parsed.release, platforms }
  }

  const scan = async () => {
    if (!base) return []
    let names
    try { names = (await readdir(base, { withFileTypes: true })).filter(entry => !entry.isFile() && parseVersion(entry.name)).map(entry => entry.name) } catch { return [] }
    names.sort((a, b) => compareVersions(b, a))
    const problems = [], found = []
    for (const version of names.slice(0, MAX_VERSIONS)) {
      const release = await loadVersion(version, problems)
      if (release) found.push(release)
    }
    const summary = problems.join('\n')
    if (summary !== lastProblems) { lastProblems = summary; for (const text of problems) log(`client-releases: ${text}`) }
    return found
  }

  const list = async () => {
    if (cached && Date.now() - cachedAt < cacheMs) return cached
    running ??= scan().then(found => { cached = found; cachedAt = Date.now(); return found }).finally(() => { running = null })
    return running
  }

  /** 文件的 sha256；按路径、大小、修改时间记住，文件没变就不重算。 */
  const sha256 = file => {
    const key = `${file.path}|${file.size}|${file.mtimeMs}`
    if (!hashes.has(key)) {
      if (hashes.size > 200) hashes.clear()
      const work = new Promise((resolve, reject) => {
        const hash = createHash('sha256')
        createReadStream(file.path).on('data', chunk => hash.update(chunk)).on('error', reject).on('end', () => resolve(hash.digest('hex')))
      })
      work.catch(() => hashes.delete(key))
      hashes.set(key, work)
    }
    return hashes.get(key)
  }

  return { list, locate, sha256 }
}

/** 一个公开的 https 地址：不带用户名、密码、片段。认不出来返回 null。 */
function publicHttps(value) {
  try { const url = new URL(String(value ?? '').trim()); return url.protocol === 'https:' && !url.hash && !url.username && !url.password ? url : null } catch { return null }
}

/**
 * 从一个公开地址读发布清单（`POTLUCK_CLIENT_RELEASES_URL`，比如 GitHub Releases 的
 * https://github.com/<组织>/<仓库>/releases/latest/download/release.json）。只有这一版：清单里写的文件都在清单旁边，
 * 下载时转过去。和本地目录的 `list()` 给的形状一样；文件没有本机路径，只有 `url`。取不到时沿用上次取到的，
 * 一次都没取到就当作还没有发布。结果留 `cacheMs` 毫秒。
 */
export function createRemoteClientReleases({ url, fetch: fetchImpl = globalThis.fetch, log = console.error, cacheMs = 5 * 60_000, timeoutMs = 10_000 } = {}) {
  const manifestUrl = publicHttps(url)
  let cached = [], cachedAt = 0, running = null, lastProblems = ''
  const report = problems => { const summary = problems.join('\n'); if (summary !== lastProblems) { lastProblems = summary; for (const text of problems) log(`client-releases: ${text}`) } }
  const read = async target => {
    const response = await fetchImpl(target, { redirect: 'follow', signal: AbortSignal.timeout(timeoutMs), headers: { Accept: 'application/json, text/plain, */*' } })
    if (!response.ok) throw new Error(`${target} 回了 HTTP ${response.status}`)
    const text = await response.text()
    if (Buffer.byteLength(text) > MAX_MANIFEST_BYTES) throw new Error(`${target} 超过 256KB`)
    return text
  }
  const scan = async () => {
    const problems = []
    let raw
    try { raw = JSON.parse((await read(manifestUrl.href)).replace(/^\uFEFF/, '')) } catch (error) { report([`${MANIFEST_NAME} 读不出来：${error?.message ?? error}`]); return cached }
    const parsed = parseReleaseManifest(raw, raw?.version, { remote: true })
    parsed.problems.forEach(text => problems.push(`${raw?.version ?? '?'}：${text}`))
    if (!parsed.release) { report(problems); return cached }
    const fileUrl = name => new URL(encodeURIComponent(name), manifestUrl).href
    const platforms = {}
    for (const [key, entry] of Object.entries(parsed.release.platforms)) {
      const found = {}
      if (entry.installer) found.installer = { name: entry.installer, url: fileUrl(entry.installer), size: entry.installer_size ?? null, sha256: entry.installer_sha256 ?? null }
      if (entry.updater) {
        let signature = entry.updater_signature ?? null
        if (!signature) {
          try { const text = (await read(fileUrl(`${entry.updater}.sig`))).trim(); signature = text.length <= MAX_SIGNATURE_BYTES && /^[A-Za-z0-9+/=\s]+$/.test(text) ? text : null } catch { signature = null }
        }
        if (signature) found.updater = { name: entry.updater, url: fileUrl(entry.updater), signature }
        else problems.push(`${parsed.release.version}：${key}：更新包 ${entry.updater} 没有可用的签名（updater_signature 或旁边的 .sig）`)
      }
      if (found.installer || found.updater) platforms[key] = found
    }
    report(problems)
    return Object.keys(platforms).length ? [{ ...parsed.release, platforms }] : []
  }
  const list = async () => {
    if (!manifestUrl) return []
    if (cachedAt && Date.now() - cachedAt < cacheMs) return cached
    running ??= scan().then(found => { cached = found; cachedAt = Date.now(); return found }).finally(() => { running = null })
    return running
  }
  /** 清单里写的一个文件：只有它在最新这一版里时才有。 */
  const locate = async (version, name) => {
    const release = (await list()).find(item => item.version === version)
    const entry = release && Object.values(release.platforms).flatMap(item => [item.installer, item.updater]).find(file => file?.name === name)
    return entry ?? null
  }
  return { list, locate, sha256: async file => file.sha256 ?? null, remote: true }
}

/**
 * 同时在下的数量上限：每个来源地址 `perIp` 个，全站 `total` 个。`enter(key)` 占一个位置并返回放回它的函数；
 * 满了返回 null。
 */
export function createDownloadSlots({ perIp = 16, total = 64 } = {}) {
  const active = new Map()
  let all = 0
  return {
    enter(address) {
      const key = addressBucket(address)
      const mine = active.get(key) ?? 0
      if (all >= total || mine >= perIp) return null
      active.set(key, mine + 1); all++
      let left = false
      return () => {
        if (left) return
        left = true; all--
        const now = active.get(key) - 1
        if (now > 0) active.set(key, now); else active.delete(key)
      }
    },
    count: () => all,
  }
}

/**
 * 把三个地址挂到 `/client/` 下。`publicBase(req)` 是代码里现成的「对外地址」取法，下载地址用它的来源部分拼，
 * 不看请求的 Host。`clientKey(req)` 说这个请求算谁的：使用可信代理和配置的来源头。
 */
export function registerClientReleaseRoutes(app, {
  dir = process.env.POTLUCK_CLIENT_RELEASES_DIR, downloadBase = process.env.POTLUCK_CLIENT_DOWNLOAD_BASE,
  releasesUrl = process.env.POTLUCK_CLIENT_RELEASES_URL, fetch: fetchImpl = globalThis.fetch,
  publicBase, log = console.error, cacheMs = 5000, remoteCacheMs = 5 * 60_000, perIp = 16, total = 64,
  clientKey = clientAddress(),
} = {}) {
  // 本地目录优先；没有目录才看公开发布地址。地址写错了记一行，当作没配。
  const remoteUrl = String(dir ?? '').trim() ? '' : String(releasesUrl ?? '').trim()
  if (String(dir ?? '').trim() && String(releasesUrl ?? '').trim()) log('client-releases: 同时设了 POTLUCK_CLIENT_RELEASES_DIR 和 POTLUCK_CLIENT_RELEASES_URL，用本地目录')
  if (remoteUrl && !publicHttps(remoteUrl)) log('client-releases: POTLUCK_CLIENT_RELEASES_URL 不是一个 https 地址，当作没有发布')
  const releases = remoteUrl ? createRemoteClientReleases({ url: remoteUrl, fetch: fetchImpl, log, cacheMs: remoteCacheMs }) : createClientReleases({ dir, log, cacheMs })
  const slots = createDownloadSlots({ perIp, total })
  const origin = req => new URL(publicBase(req)).origin
  const downloadUrl = (req, version, name) => `${origin(req)}/client/download/${version}/${encodeURIComponent(name)}`
  const refusal = (req, code, status) => errorBody(req, appError(code, status))
  const notFound = res => res.status(404).set('Cache-Control', 'no-store').json(refusal(res.req, 'RELEASE_FILE_NOT_FOUND', 404))
  // 文件也放在一个公开地址上时（GitHub Releases、CDN、静态站点……），下载转过去，快，也不占这台机器的带宽。
  // 地址里有 {version} 就换成版本号再接文件名（GitHub 的 .../releases/download/v{version}），没有就接 <版本>/<文件名>。
  // 只认 https 地址；写错了就当没配，照旧由这里发文件。清单、签名、有哪些文件，仍然只看本机的发布目录。
  const mirror = (() => {
    if (!downloadBase) return null
    const text = String(downloadBase).trim().replace(/\/+$/, '')
    const url = publicHttps(text.replaceAll('{version}', '0.0.0'))
    if (url && !url.search) return version => (text.includes('{version}') ? text.replaceAll('{version}', version) : `${text}/${version}`)
    log('client-releases: POTLUCK_CLIENT_DOWNLOAD_BASE 不是一个 https 地址，下载照旧由本机发')
    return null
  })()

  const sendLatest = async (req, res) => {
    const [latest] = await releases.list()
    res.set('Cache-Control', 'public, max-age=60')
    if (!latest) return res.json({ latest: null })
    const platforms = {}
    for (const [key, entry] of Object.entries(latest.platforms)) {
      if (!entry.installer) continue
      const { name, size } = entry.installer
      const sha256 = await releases.sha256(entry.installer)
      platforms[key] = { file: name, ...(size ? { size } : {}), ...(sha256 ? { sha256 } : {}), url: downloadUrl(req, latest.version, name) }
    }
    res.json({ latest: { version: latest.version, pub_date: latest.pubDate, notes: latest.notes, platforms } })
  }

  const sendFile = async (req, res, [version, name]) => {
    if (!parseVersion(version) || !isSafeFileName(name)) return notFound(res)
    const release = (await releases.list()).find(item => item.version === version)
    const listed = release && Object.values(release.platforms).some(entry => entry.installer?.name === name || entry.updater?.name === name)
    const file = listed ? await releases.locate(version, name) : null
    if (!file) return notFound(res)
    if (file.url) return res.set('Cache-Control', 'no-store').redirect(302, file.url)
    if (mirror) return res.redirect(302, `${mirror(version)}/${encodeURIComponent(name)}`)
    const leave = slots.enter(clientKey(req))
    if (!leave) return res.status(429).set({ 'Retry-After': '10', 'Cache-Control': 'no-store' }).json(refusal(req, 'RELEASE_DOWNLOADS_BUSY', 429))
    res.on('close', leave)
    res.set({
      'Content-Type': 'application/octet-stream', 'Content-Disposition': contentDisposition(name),
      ETag: `"${file.size.toString(16)}-${file.mtimeMs.toString(16)}"`, 'Cache-Control': 'no-cache',
    })
    // Express 的 sendFile 负责 Range、If-Range、If-None-Match、Content-Length 和 HEAD。路径是上面解析并核对过的。
    res.sendFile(file.path, { dotfiles: 'allow', etag: false, cacheControl: false }, error => {
      if (!error) return
      if (res.headersSent) return res.destroy()
      res.removeHeader('Content-Disposition')
      // 范围超出文件（416）和条件不满足（412）照实回；别的都当作没有这个文件。
      if ([412, 416].includes(error.status)) return res.status(error.status).set('Cache-Control', 'no-store').end()
      res.removeHeader('ETag'); notFound(res)
    })
  }

  const sendUpdate = async (req, res, [target, arch, current]) => {
    res.set('Cache-Control', 'no-store')
    if (!TARGETS.includes(target) || !ARCHES.includes(arch)) return res.status(400).json(refusal(req, 'RELEASE_TARGET_INVALID', 400))
    if (!parseVersion(current, { loose: true })) return res.status(400).json(refusal(req, 'RELEASE_VERSION_INVALID', 400))
    // 这个平台最新的一个带更新包的版本：别的平台先发了新版，不挡它拿到自己的。
    const release = (await releases.list()).find(item => item.platforms[`${target}-${arch}`]?.updater)
    if (!release || !needsUpdate(current, release.version)) return res.status(204).end()
    const { name, signature } = release.platforms[`${target}-${arch}`].updater
    res.json({ version: release.version, notes: release.notes, pub_date: release.pubDate, url: downloadUrl(req, release.version, name), signature })
  }

  const routes = [['releases.json', 0, sendLatest], ['download', 2, sendFile], ['update', 3, sendUpdate]]
  app.use('/client', async (req, res, next) => {
    const [, head, ...rest] = req.path.split('/')
    const route = routes.find(item => item[0] === head)
    if (!route) return next()
    res.set('X-Content-Type-Options', 'nosniff')
    if (!['GET', 'HEAD'].includes(req.method)) return res.status(405).set({ Allow: 'GET, HEAD', 'Cache-Control': 'no-store' }).json(refusal(req, 'RELEASE_METHOD_NOT_ALLOWED', 405))
    try {
      // 每一段自己解码：解不开的、段数不对的，一律当作没有。
      const parts = rest.map(part => decodeURIComponent(part))
      if (parts.length !== route[1]) return notFound(res)
      await route[2](req, res, parts)
    } catch (error) {
      if (error instanceof URIError) return notFound(res)
      log(`client-releases: ${error?.message ?? error}`)
      if (!res.headersSent) res.status(500).set('Cache-Control', 'no-store').json(refusal(req, 'SERVER_ERROR', 500)); else res.destroy()
    }
  })
  return { releases, slots }
}
