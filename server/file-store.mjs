import { createHash, randomBytes } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { access as accessFile, mkdir, open, readFile, readdir, rename, rm, stat, statfs, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, basename } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Readable, Transform } from 'node:stream'
import { appError, localeOf, t } from './i18n/index.mjs'

const hexId = /^[0-9a-f]{32}$/
const MB = 1024 * 1024
const safePath = (root, value) => {
  const target = resolve(root, value)
  const rel = relative(resolve(root), target)
  if (rel.startsWith('..') || isAbsolute(rel)) throw appError('FILE_PATH_INVALID', 400)
  return target
}

// One request carries this much. A failed one keeps what it wrote, so a large piece costs nothing to retry, while every
// request pays for being authenticated again: fewer, larger ones are faster. It has to stay under the gateway's body limit (50m).
export const CHUNK_BYTES = 32 * 1024 * 1024

export function createFileStore({ dir, maxBytes, chunkBytes = CHUNK_BYTES, reserveBytes = 5 * 1024 * 1024 * 1024, mirrorDir, mirrorSameDeviceOk = false, now = () => Date.now(), completeWaitMs = 15_000, completePollMs = 500, completeLockMs = 60_000 } = {}) {
  const root = dir ? resolve(dir) : ''
  const mirrorRoot = mirrorDir ? resolve(mirrorDir) : ''
  const uploads = root && join(root, 'uploads')
  const files = root && join(root, 'files')
  const locks = new Map()
  let ready = false
  let mirrorTail = Promise.resolve()
  let sameDeviceLoggedAt = -Infinity
  const queue = (id, work) => {
    const prior = locks.get(id) || Promise.resolve()
    const next = prior.catch(() => {}).then(work)
    const cleanup = next.then(() => { if (locks.get(id) === cleanup) locks.delete(id) }, () => { if (locks.get(id) === cleanup) locks.delete(id) })
    locks.set(id, cleanup)
    return next
  }
  const mirrorQueue = work => {
    const next = mirrorTail.catch(() => {}).then(work)
    mirrorTail = next.catch(() => {})
    return next
  }
  const paths = id => {
    if (!hexId.test(String(id))) throw appError('UPLOAD_EXPIRED', 404)
    return { meta: safePath(root, `uploads/${id}.json`), part: safePath(root, `uploads/${id}.part`), final: safePath(root, `files/${id.slice(0, 2)}/${id}`), completing: safePath(root, `uploads/${id}.completing`) }
  }
  // Another instance may be reading an upload's record at this very moment (status, a chunk, its own completion): it must
  // find the old record or the new one, never a half-written file it would take for a vanished upload.
  const writeRecord = async (path, value) => {
    const temporary = `${path}.tmp-${randomBytes(6).toString('hex')}`
    try { await writeFile(temporary, JSON.stringify(value), 'utf8'); await rename(temporary, path) }
    catch (e) { await rm(temporary, { force: true }).catch(() => {}); throw e }
  }
  const requireReady = () => { if (!ready) throw appError('FILE_LARGE_UNAVAILABLE', 503, { max: SINGLE_MAX / MB }) }
  const readMeta = async id => { const p = paths(id); try { return { value: JSON.parse(await readFile(p.meta, 'utf8')), paths: p } } catch { throw appError('UPLOAD_EXPIRED', 404) } }
  const ownerMatches = (meta, owner) => Boolean(owner) && meta.ownerKind === owner.ownerKind && meta.ownerId === owner.ownerId && meta.projectId === owner.projectId
  const checkOwner = async (id, owner) => { const found = await readMeta(id); if (!ownerMatches(found.value, owner)) throw appError('UPLOAD_EXPIRED', 404); return found }
  const ensureSpace = async size => {
    try {
      const fs = await statfs(root)
      if (Number(fs.bavail) * Number(fs.bsize) < size + reserveBytes) throw appError('STORAGE_FULL', 503)
    } catch (e) {
      if (e?.statusCode) throw e
      console.error(`file-store: statfs unavailable: ${e?.message ?? e}`)
    }
  }
  const available = () => ready
  const mirrorConfigured = () => Boolean(mirrorRoot)
  const mirrorUsable = async () => {
    if (!mirrorRoot || !ready) return false
    try {
      const [primary, mirror] = await Promise.all([stat(root), stat(mirrorRoot)])
      await accessFile(mirrorRoot, 2)
      if (!mirrorSameDeviceOk && primary.dev === mirror.dev) {
        if (now() - sameDeviceLoggedAt >= 10 * 60_000) {
          sameDeviceLoggedAt = now()
          console.error('file-store: mirror is on the same filesystem as the primary; is the NAS mounted?')
        }
        return false
      }
      return true
    } catch { return false }
  }
  const mirrorSpace = async size => {
    try {
      const fs = await statfs(mirrorRoot)
      if (Number(fs.bavail) * Number(fs.bsize) < size + reserveBytes) {
        console.error(`file-store: mirror storage space is insufficient for ${size} bytes`)
        return false
      }
    } catch (e) { console.error(`file-store: mirror statfs unavailable: ${e?.message ?? e}`) }
    return true
  }
  const copyToMirror = async filePath => {
    if (!(await mirrorUsable())) return { copied: false, skipped: true }
    const source = safePath(root, filePath), destination = safePath(mirrorRoot, filePath)
    const sourceStat = await stat(source).catch(() => null)
    if (!sourceStat) return { copied: false, skipped: true }
    const destinationStat = await stat(destination).catch(() => null)
    if (destinationStat?.size === sourceStat.size) return { copied: false, skipped: false }
    if (!(await mirrorSpace(sourceStat.size))) return { copied: false, skipped: true }
    const temporary = `${destination}.tmp-${randomBytes(8).toString('hex')}`
    try {
      await mkdir(dirname(destination), { recursive: true })
      await pipeline(createReadStream(source), createWriteStream(temporary, { flags: 'wx' }))
      const copied = await stat(temporary)
      if (copied.size !== sourceStat.size) throw new Error('mirror copy size mismatch')
      await rename(temporary, destination)
      return { copied: true, bytes: sourceStat.size, skipped: false }
    } catch (e) {
      await rm(temporary, { force: true }).catch(() => {})
      throw e
    }
  }
  const enqueueMirror = filePath => {
    if (!mirrorRoot) return
    mirrorQueue(async () => {
      try { await copyToMirror(filePath) } catch (e) { console.error(`file-store: mirror copy failed: ${e?.message ?? e}`) }
    })
  }
  const walkFiles = async (directory, prefix = '') => {
    const result = []
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) result.push(...await walkFiles(join(directory, entry.name), rel))
      else if (entry.isFile() && !entry.name.includes('.tmp-')) result.push(rel)
    }
    return result
  }
  const syncMirrorNow = async ({ maxFiles = 200, maxBytes = 20 * 1024 * 1024 * 1024 } = {}) => {
    if (!mirrorRoot || !root) return { copied: 0, bytes: 0, pending: 0, failed: 0, skipped: true }
    const names = await walkFiles(files).catch(() => [])
    if (!(await mirrorUsable())) return { copied: 0, bytes: 0, pending: names.length, failed: 0, skipped: true }
    const candidates = []
    for (const name of names) {
      const source = `files/${name}`
      const sourceStat = await stat(safePath(root, source)).catch(() => null)
      if (!sourceStat) continue
      const destinationStat = await stat(safePath(mirrorRoot, source)).catch(() => null)
      if (destinationStat?.size !== sourceStat.size) candidates.push({ source, size: sourceStat.size })
    }
    let copied = 0, bytes = 0, failed = 0, processed = 0, skipped = false
    for (const item of candidates) {
      if (copied >= maxFiles || bytes + item.size > maxBytes) break
      processed++
      try {
        const result = await copyToMirror(item.source)
        if (result.copied) { copied++; bytes += result.bytes }
        if (result.skipped) skipped = true
      } catch (e) { failed++; console.error(`file-store: mirror copy failed: ${e?.message ?? e}`) }
    }
    return { copied, bytes, pending: Math.max(0, candidates.length - processed), failed, skipped }
  }
  const start = async (owner, name, size) => {
    requireReady()
    if (!Number.isInteger(size) || size < 1) throw appError('UPLOAD_SIZE_INVALID', 400)
    if (size > maxBytes) throw appError('FILE_ATTACHMENT_TOO_LARGE', 413, { max: Math.round(maxBytes / MB) }, { key: 'files.limit.attachment' })
    await ensureSpace(size)
    const id = randomBytes(16).toString('hex'), p = paths(id)
    await writeRecord(p.meta, { ...owner, name, size, createdAt: new Date(now()).toISOString() })
    await writeFile(p.part, Buffer.alloc(0))
    return { uploadId: id, size, offset: 0, chunkBytes }
  }
  const status = async (id, owner) => {
    requireReady()
    const found = await checkOwner(id, owner), p = found.paths
    const partStat = await stat(p.part).catch(() => null)
    const finalStat = await stat(p.final).catch(() => null)
    const offset = found.value.done ? found.value.size : (!partStat && finalStat?.size === found.value.size ? found.value.size : (partStat?.size ?? 0))
    return { uploadId: id, size: found.value.size, offset, chunkBytes, ...(found.value.done ? { done: found.value.done } : {}) }
  }
  // Each chunk writes source bytes at its declared offset, so interleaved instances still leave a valid prefix. Truncating after a failed request could erase another instance's later prefix and create a hole.
  // All chunks for one upload must come from the same unchanged source file; clients that cannot guarantee this should send its SHA-256 to complete.
  const chunk = async (id, owner, offset, req, length) => {
    requireReady()
    const found = await checkOwner(id, owner), p = found.paths, current = found.value.done ? found.value.size : (await stat(p.part).catch(() => ({ size: 0 }))).size
    if (current !== offset) throw appError('UPLOAD_OFFSET_WRONG', 409, null, { offset: current })
    if (!Number.isInteger(length) || length < 0 || length > chunkBytes || current + length > found.value.size) throw appError('UPLOAD_CHUNK_TOO_LARGE', 413)
    if (length === 0) return { offset: current }
    const stream = createWriteStream(p.part, { flags: 'r+', start: current })
    let written = 0
    const limiter = new Transform({ transform(data, _encoding, callback) {
      written += data.length
      if (written > length) return callback(appError('UPLOAD_CHUNK_TOO_LARGE', 413))
      callback(null, data)
    }, flush(callback) { callback(written === length ? null : appError('UPLOAD_INTERRUPTED', 400)) } })
    await pipeline(req, limiter, stream)
    // Gone already means another instance took the last bytes and finished the upload: everything is there.
    return { offset: (await stat(p.part).catch(() => null))?.size ?? found.value.size }
  }
  const readDone = async p => { try { return JSON.parse(await readFile(p.meta, 'utf8')).done } catch { return null } }
  const waitForCompletion = async (p, size) => {
    const deadline = Date.now() + completeWaitMs
    while (Date.now() < deadline) {
      const done = await readDone(p)
      if (done) return done
      await new Promise(resolve => setTimeout(resolve, completePollMs))
    }
    const done = await readDone(p)
    if (done) return done
    throw appError('UPLOAD_PROCESSING', 409, null, { offset: size })
  }
  const acquireCompletionLock = async (p, size) => {
    while (true) {
      const token = randomBytes(16).toString('hex')
      let handle
      try {
        handle = await open(p.completing, 'wx')
        await handle.writeFile(token)
        await handle.close()
        return token
      } catch (e) {
        if (handle) {
          await handle.close().catch(() => {})
          await rm(p.completing, { force: true }).catch(() => {})
        }
        if (e?.code !== 'EEXIST') throw e
        const lockStat = await stat(p.completing).catch(() => null)
        if (!lockStat) continue
        if (lockStat && now() - lockStat.mtimeMs > completeLockMs) { await rm(p.completing, { force: true }); continue }
        return await waitForCompletion(p, size)
      }
    }
  }
  const ownsCompletionLock = async (p, token) => {
    try { return (await readFile(p.completing, 'utf8')) === token } catch { return false }
  }
  const releaseCompletionLock = async (p, token) => {
    if (await ownsCompletionLock(p, token)) await rm(p.completing, { force: true }).catch(() => {})
  }
  // Completion remains correct when the lock is taken over: the final path is stable
  // and save is idempotent by upload ID. The lock only avoids duplicate work.
  const hashOf = async path => { const digest = createHash('sha256'); for await (const data of createReadStream(path)) digest.update(data); return digest.digest('hex') }
  const checksumMismatch = () => appError('UPLOAD_CHECKSUM_MISMATCH', 422)
  const complete = (id, owner, save, { sha256 } = {}) => queue(id, async () => {
    requireReady()
    const found = await checkOwner(id, owner), p = found.paths, meta = found.value
    if (meta.done) return meta.done
    if (sha256 !== undefined && (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256))) throw appError('UPLOAD_CHECKSUM_INVALID', 400)
    const token = await acquireCompletionLock(p, meta.size)
    if (typeof token !== 'string') return token
    try {
      const latest = await readMeta(id)
      if (latest.value.done) return latest.value.done
      const partStat = await stat(p.part).catch(() => null), finalStat = await stat(p.final).catch(() => null)
      // The checksum is taken while the bytes are still this upload's own. Once a file sits at its final place another
      // instance may already have recorded it, so nothing there is ever deleted for a checksum's sake.
      let verified = sha256 === undefined
      if (partStat?.size === meta.size) {
        if (!verified) {
          const actual = await hashOf(p.part).catch(e => { if (e?.code === 'ENOENT') return null; throw e })
          if (actual !== null && actual !== sha256) {
            await Promise.all([rm(p.part, { force: true }), rm(p.meta, { force: true })])
            throw checksumMismatch()
          }
          verified = actual !== null
        }
        await mkdir(dirname(p.final), { recursive: true })
        try { await rename(p.part, p.final) } catch (e) {
          if (e?.code !== 'ENOENT') throw e
          const currentFinal = await stat(p.final).catch(() => null)
          if (currentFinal?.size !== meta.size) throw appError('UPLOAD_INCOMPLETE', 409, null, { offset: partStat.size })
        }
      } else if (!(partStat) && finalStat?.size === meta.size) {
        // A process may have renamed the file before crashing while saving its database row.
      } else {
        throw appError('UPLOAD_INCOMPLETE', 409, null, { offset: partStat?.size ?? 0 })
      }
      const filePath = relative(root, p.final).replaceAll('\\', '/')
      if (!verified) {
        // Nothing removes a file from its final place while its upload is being completed; should it be gone all the same, the upload is over.
        const actual = await hashOf(p.final).catch(e => { if (e?.code === 'ENOENT') throw appError('UPLOAD_EXPIRED', 404); throw e })
        if (actual !== sha256) throw checksumMismatch()
      }
      const done = await save({ id, name: meta.name, size: meta.size, filePath })
      enqueueMirror(filePath)
      meta.done = done
      try { await writeRecord(p.meta, meta) } catch (e) { console.error(`file-store: could not persist completion marker: ${e?.message ?? e}`) }
      return done
    } finally { await releaseCompletionLock(p, token) }
  })
  const adopt = async (sourcePath, { enqueue = true } = {}) => {
    requireReady()
    const source = resolve(sourcePath), sourceStat = await stat(source).catch(() => null)
    if (!sourceStat) throw appError('FILE_GONE', 404)
    if (sourceStat.size > maxBytes) throw appError('FILE_TOO_LARGE', 413, { max: Math.round(maxBytes / MB) })
    await ensureSpace(sourceStat.size)
    const id = randomBytes(16).toString('hex'), destination = safePath(root, `files/${id.slice(0, 2)}/${id}`)
    await mkdir(dirname(destination), { recursive: true })
    try {
      await rename(source, destination)
    } catch (e) {
      if (e?.code !== 'EXDEV') throw e
      const temporary = `${destination}.tmp-${randomBytes(8).toString('hex')}`
      try {
        await pipeline(createReadStream(source), createWriteStream(temporary, { flags: 'wx' }))
        if ((await stat(temporary)).size !== sourceStat.size) throw new Error('file adopt size mismatch')
        await rename(temporary, destination)
        await rm(source, { force: true })
      } catch (copyError) { await rm(temporary, { force: true }).catch(() => {}); throw copyError }
    }
    const filePath = relative(root, destination).replaceAll('\\', '/')
    if (enqueue) enqueueMirror(filePath)
    return filePath
  }
  const abort = async (id, owner) => { if (!hexId.test(String(id)) || !ready) return { aborted: true }; return queue(id, async () => { const found = await readMeta(id).catch(() => null); if (!found || !ownerMatches(found.value, owner) || found.value.done) return { aborted: true }; const lockStat = await stat(found.paths.completing).catch(() => null); if (lockStat && now() - lockStat.mtimeMs <= completeLockMs) return { aborted: true }; if (await stat(found.paths.final).catch(() => null)) return { aborted: true }; await Promise.all([rm(found.paths.part, { force: true }), rm(found.paths.meta, { force: true }), rm(found.paths.completing, { force: true })]); return { aborted: true } }) }
  const openStored = async (filePath, { distinguishErrors = false } = {}) => {
    requireReady()
    if (typeof filePath !== 'string' || !filePath) throw appError('FILE_GONE', 404)
    let failure
    const primary = safePath(root, filePath)
    try { const s = await stat(primary); return { path: primary, size: s.size } } catch (error) { if (error.code !== 'ENOENT') failure = error }
    if (await mirrorUsable()) {
      const mirror = safePath(mirrorRoot, filePath)
      try { const s = await stat(mirror); return { path: mirror, size: s.size } } catch (error) { if (error.code !== 'ENOENT') failure = error }
    }
    if (distinguishErrors && failure) throw failure
    throw appError('FILE_GONE', 404)
  }
  const remove = async filePath => {
    if (!filePath || !root) return
    await rm(safePath(root, filePath), { force: true }).catch(() => {})
    if (mirrorRoot && await mirrorUsable()) await rm(safePath(mirrorRoot, filePath), { force: true }).catch(() => {})
  }
  const sweep = async () => {
    if (!ready) return 0
    const expiry = 24 * 60 * 60 * 1000
    let count = 0
    const names = await readdir(uploads)
    for (const name of names) if (name.endsWith('.json')) {
      const id = basename(name, '.json'), metaPath = join(uploads, name), partPath = join(uploads, `${id}.part`), lockPath = join(uploads, `${id}.completing`)
      const metaStat = await stat(metaPath).catch(() => null), partStat = await stat(partPath).catch(() => null)
      const latest = Math.max(metaStat?.mtimeMs ?? 0, partStat?.mtimeMs ?? 0)
      if (latest && now() - latest > expiry) {
        let value = null
        try { value = JSON.parse(await readFile(metaPath, 'utf8')) } catch {}
        const finalPath = join(files, id.slice(0, 2), id), finalStat = await stat(finalPath).catch(() => null)
        if (!value?.done && finalStat) console.error(`file-store: expired upload left a stored file without a completion marker: ${relative(root, finalPath).replaceAll('\\', '/')}`)
        await Promise.all([rm(metaPath, { force: true }), rm(partPath, { force: true }), rm(lockPath, { force: true })]); count++
      }
    }
    for (const name of names) if (name.includes('.json.tmp-')) {
      const temporary = join(uploads, name), found = await stat(temporary).catch(() => null)
      if (found && now() - found.mtimeMs > expiry) { await rm(temporary, { force: true }); count++ }
    }
    for (const name of names) if (name.endsWith('.completing')) {
      const lockPath = join(uploads, name), lockStat = await stat(lockPath).catch(() => null)
      if (lockStat && now() - lockStat.mtimeMs > expiry) { await rm(lockPath, { force: true }); count++ }
    }
    return count
  }
  const countActive = async owner => { if (!ready) return 0; let count = 0; for (const name of await readdir(uploads)) if (name.endsWith('.json')) { try { const value = JSON.parse(await readFile(join(uploads, name), 'utf8')); if (!value.done && ownerMatches(value, owner)) count++ } catch {} } return count }
  ;(async () => { if (!root) return; try { await mkdir(uploads, { recursive: true }); await mkdir(files, { recursive: true }); const probe = join(uploads, `.probe-${process.pid}`); await writeFile(probe, 'ok'); await rm(probe, { force: true }); ready = true } catch (e) { console.error(`file-store: unavailable: ${e?.message ?? e}`) } })()
  return { available, mirrorConfigured, start, status, chunk, complete, adopt, mirror: enqueueMirror, abort, sweep, countActive, syncMirror: options => mirrorQueue(() => syncMirrorNow(options)), mirrorIdle: () => mirrorTail, open: openStored, remove, maxBytes, chunkBytes }
}

// Files over this size are large: they go up as a large-file upload (POST …/uploads), straight to object storage or
// through Dazi onto its disk, whichever the answer to starting one says. Smaller ones go up in one piece and are kept in
// the database.
export const LARGE_FROM = 20 * 1024 * 1024
const SINGLE_MAX = 50 * 1024 * 1024
// How many large uploads one person may have under way at once (as object-store.mjs ACTIVE_UPLOADS).
const ACTIVE_RELAY_UPLOADS = 10
// What a client is told when it fetches a file in object storage without asking for its address (see sendObjectLink):
// the dictionary keys of the words, said in the language of the request. The Skill's words are the code's own.
export const UPGRADE_TEXT = {
  download: 'files.error.CLIENT_UPGRADE_REQUIRED',
  panelDownload: 'files.upgrade.panel',
}

/**
 * What a client may send and how big. `largeUploads` says a large file can go up at all (to object storage, or to the
 * disk); how is in the answer to starting one. `importDirectFrom`: above this an import's original goes to object
 * storage first and import names it there (only with object storage; otherwise it goes up with import itself).
 */
export function fileLimits({ fileStore = null, objectStore = null, importFrom = 0 } = {}) {
  const relay = Boolean(fileStore?.available())
  return {
    maxBytes: objectStore ? objectStore.maxBytes : relay ? fileStore.maxBytes : SINGLE_MAX, singleMaxBytes: SINGLE_MAX,
    largeUploads: Boolean(objectStore) || relay, largeFrom: LARGE_FROM,
    ...(objectStore && importFrom > 0 ? { importDirectFrom: importFrom } : {}),
  }
}

/**
 * Starts a large upload for a message, whichever way this server keeps them: with object storage the client is given
 * an address per part (`transport: 'direct'`), otherwise the address on this server it sends the bytes to, in chunks
 * from any offset (`transport: 'relay'`, the steps file-store.mjs takes: status, chunks, complete, abort).
 */
export async function startLargeUpload({ fileStore = null, objectStore = null, owner, name, size }) {
  if (objectStore) return objectStore.startUpload({ owner, purpose: 'message', name, size })
  if (!fileStore?.available()) throw appError('FILE_LARGE_UNAVAILABLE', 503, { max: SINGLE_MAX / MB })
  if (await fileStore.countActive(owner) >= ACTIVE_RELAY_UPLOADS) throw appError('UPLOAD_TOO_MANY', 429)
  const started = await fileStore.start(owner, name, size)
  // The upload's own address, relative to the API base the client called (the panel's and the Skill's alike): chunks go
  // to <uploadPath>/chunks?offset=, its state is <uploadPath>, then <uploadPath>/complete or /abort.
  return { transport: 'relay', ...started, sha256: true, uploadPath: `messages/files/uploads/${started.uploadId}` }
}

// A file in object storage is never sent from here. A client that asks for its address (X-Dazi-Link: 1, the panel
// and the current Skill) gets it as JSON. One that carries a credential of ours without asking (an older Skill, a
// script of someone's own) is told to update and given no address: one that follows redirects would take that
// credential along to the bucket (Python's urllib does). Only a request with no credential, a browser tab opening a
// file (/view), is sent there (302). `upgrade` is what an older client is told: the Skill's words unless the route
// says otherwise (the panel's own, UPGRADE_TEXT.panelDownload), a dictionary key said in the request's language.
async function sendObjectLink(req, res, file, headers, upgrade) {
  // The name and inline-or-not go along; the type is the one the object was given when it went in.
  const disposition = headers['Content-Disposition'] ?? res.getHeader('Content-Disposition') ?? `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`
  for (const name of ['Content-Length', 'Content-Disposition', 'Content-Type', 'Content-Range', 'Accept-Ranges']) res.removeHeader(name)
  const url = () => file.object.url({ disposition: String(disposition) })
  res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
  if (req?.get?.('X-Dazi-Link') === '1') return res.set('X-Dazi-File-Link', '1').json({ url: await url(), name: file.name, size: file.size, mime: file.mime })
  const refusal = { error: t(localeOf(req), upgrade), code: 'CLIENT_UPGRADE_REQUIRED' }
  if (req?.get?.('Authorization')) return res.status(409).json(refusal)
  return res.status(302).set('Location', await url()).json(refusal)
}
export async function sendStoredFile(req, res, file, headers = {}, { upgrade = UPGRADE_TEXT.download } = {}) {
  if (file.object) return sendObjectLink(req, res, file, headers, upgrade)
  res.set(headers)
  if (!file.path) {
    if (file.buffer) return res.send(file.buffer)
    try { await pipeline(Readable.fromWeb(file.body), res) } catch (e) { if (res.headersSent) { res.destroy(e); return } throw e }
    return
  }
  const total = Number(file.size), range = String(req?.headers?.range ?? '')
  let start = 0, end = total - 1
  // The caller's headers announce the whole file's length; a refusal has no body, so it must say so or the client waits for bytes that never come.
  const unsatisfiable = () => { res.status(416).set({ 'Content-Range': `bytes */${total}`, 'Content-Length': '0' }).end() }
  if (range.startsWith('bytes=') && !range.includes(',')) {
    const value = range.slice(6).trim(), match = /^(\d*)-(\d*)$/.exec(value)
    if (!match || (!match[1] && !match[2])) return unsatisfiable()
    if (match[1]) { start = Number(match[1]); end = match[2] ? Number(match[2]) : end } else start = Math.max(0, total - Number(match[2]))
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || start >= total) return unsatisfiable()
    end = Math.min(end, total - 1); res.status(206).set({ 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${start}-${end}/${total}`, 'Content-Length': String(end - start + 1) })
  } else res.set({ 'Accept-Ranges': 'bytes', 'Content-Length': String(total) })
  const stream = createReadStream(file.path, { start, end })
  try { await pipeline(stream, res) } catch (e) { if (res.headersSent) { res.destroy(e); return } throw e }
}
