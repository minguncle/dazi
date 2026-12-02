import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { open } from 'node:fs/promises'
import {
  AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand, DeleteObjectCommand,
  GetObjectCommand, HeadObjectCommand, ListPartsCommand, PutObjectCommand, S3Client, UploadPartCommand,
} from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { appError } from './i18n/index.mjs'

// Optional object storage for large originals: any S3-compatible service (AWS S3, MinIO, Cloudflare R2, the S3
// endpoint of Alibaba Cloud OSS, ...). The person's browser or Skill sends the bytes there itself on presigned
// addresses; Potluck only checks who may, signs, and keeps the object's address (docs/self-hosting.md「Storage」).
// Without it, large files go through Potluck onto its own disk (file-store.mjs): the same steps, a different transport.
//
// What a client is told when it starts an upload says how to send it (`transport: 'direct'` here, `'relay'` for the
// disk): a method, an address and the headers for every part. Nothing in a client knows any provider's signing format.

// Parts the browser and the Skill send: small enough to retry cheaply and show progress, few enough that 500 MB is 63 of them.
export const PART_BYTES = 8 * 1024 * 1024
const MAX_PARTS = 10_000
// How long a signature lasts. A part's address is asked for again once it has run out; a download's only has to last
// until the transfer starts.
const PART_URL_SECONDS = 60 * 60
const DOWNLOAD_URL_SECONDS = 30 * 60
// An upload may be taken up again (another part, a retry of the end) for a day. Unfinished ones are taken off in the
// bucket by its lifecycle rule (docs/self-hosting.md).
const TICKET_MS = 24 * 60 * 60_000
// How many uploads one person may have under way at once, the number the uploads through Potluck's own disk allow
// (panel.mjs, the Skill's routes): each one can hold 500 MB in the bucket until it is finished, called off or cleared.
export const ACTIVE_UPLOADS = 10
const CONTENT_TYPE = 'application/octet-stream'
// The header every part goes up with. It is not part of the signature; it only keeps clients from sending a form type.
const PART_HEADERS = Object.freeze({ 'Content-Type': CONTENT_TYPE })
// Types a browser would run as a page go in as plain bytes, so a download never shows one as a page of this site's.
const SCRIPTABLE = /^(text\/html|application\/xhtml\+xml|image\/svg\+xml|text\/xml|application\/xml|text\/javascript|application\/javascript)\b/i
// Where file_path (VARCHAR 255) has to hold s3://<bucket>/<prefix>projects/<project>/<id>.
const MAX_PREFIX = 64

const MB = 1024 * 1024
const expired = () => appError('UPLOAD_EXPIRED', 404)
const hmac = (key, value) => createHmac('sha256', key).update(value).digest()
const md5Base64 = data => createHash('md5').update(data).digest('base64')
const base64url = value => Buffer.from(value).toString('base64url')
const randomId = () => randomBytes(16).toString('hex')
const truthy = value => /^(1|true|yes|on)$/i.test(String(value ?? '').trim())

/** The settings, from S3_*: off when none is given, off with a problem to log when they are incomplete or wrong. */
export function objectStoreConfigFromEnv(env = process.env) {
  const text = name => String(env[name] ?? '').trim()
  // Region, prefix and path style alone (defaults a config file may carry) switch nothing on.
  const names = ['S3_ENDPOINT', 'S3_PUBLIC_ENDPOINT', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY']
  if (!names.some(name => text(name))) return { enabled: false }
  const required = ['S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY']
  const missing = required.filter(name => !text(name))
  if (missing.length) return { enabled: false, problem: `对象存储配置不完整，缺 ${missing.join('、')}` }
  const config = {
    endpoint: text('S3_ENDPOINT'), publicEndpoint: text('S3_PUBLIC_ENDPOINT'), region: text('S3_REGION') || 'us-east-1',
    bucket: text('S3_BUCKET'), accessKeyId: text('S3_ACCESS_KEY_ID'), secretAccessKey: text('S3_SECRET_ACCESS_KEY'),
    forcePathStyle: truthy(env.S3_FORCE_PATH_STYLE), prefix: text('S3_PREFIX') || 'potluck/',
  }
  const problem = configProblem(config)
  return problem ? { enabled: false, problem } : { enabled: true, ...config }
}

function endpointProblem(name, value) {
  if (!value) return ''
  let url
  try { url = new URL(value) } catch { return `${name} 不是网址` }
  if (!['https:', 'http:'].includes(url.protocol) || url.pathname !== '/' || url.search || url.hash || url.username || url.password) return `${name} 应是 https://s3.example.com 这样的地址（不带路径和桶名）`
  return ''
}

function configProblem({ bucket, region, prefix, endpoint, publicEndpoint }) {
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) return 'S3_BUCKET 不是有效的 bucket 名'
  if (!/^[a-z0-9-]{2,40}$/.test(region)) return 'S3_REGION 应是 us-east-1 这样的地域 ID（R2 用 auto）'
  if (prefix && (prefix.length > MAX_PREFIX || !/^[A-Za-z0-9][A-Za-z0-9_.-]*(\/[A-Za-z0-9_.-]+)*\/$/.test(prefix) || prefix.split('/').some(part => part === '.' || part === '..'))) return `S3_PREFIX 应是 potluck/ 这样以斜杠结尾、不超过 ${MAX_PREFIX} 个字符的前缀`
  return endpointProblem('S3_ENDPOINT', endpoint) || endpointProblem('S3_PUBLIC_ENDPOINT', publicEndpoint)
}

/**
 * Which uploads are under way, per person, for ACTIVE_UPLOADS: written when one starts, taken off when it is finished or
 * called off; one left unfinished stops counting when its ticket runs out. The tickets themselves are kept nowhere, so
 * this is the only list of them, and every instance reads the same table: any may be asked to finish what another
 * began. Only made where object storage is configured.
 */
export async function migrateObjectUploads(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_object_uploads (
    id CHAR(32) NOT NULL PRIMARY KEY, owner_kind VARCHAR(16) NOT NULL, owner_id VARCHAR(128) NOT NULL,
    created_at DATETIME(3) NOT NULL, expires_at DATETIME(3) NOT NULL,
    INDEX idx_kb_object_uploads_owner (owner_kind, owner_id, expires_at)) CHARACTER SET utf8mb4`)
}

export function createObjectUploadRecords(pool) {
  return {
    async count({ ownerKind, ownerId }) {
      const [rows] = await pool.query('SELECT COUNT(*) AS n FROM kb_object_uploads WHERE owner_kind=? AND owner_id=? AND expires_at>?', [ownerKind, ownerId, new Date()])
      return Number(rows[0]?.n ?? 0)
    },
    async add(id, { ownerKind, ownerId }, expiresAt) {
      const at = new Date()
      await pool.query('INSERT INTO kb_object_uploads (id,owner_kind,owner_id,created_at,expires_at) VALUES (?,?,?,?,?)', [id, ownerKind, ownerId, at, new Date(expiresAt)])
      // Ones that ran out unfinished count no more; clearing them here keeps the table small without a timer.
      await pool.query('DELETE FROM kb_object_uploads WHERE expires_at < ?', [at]).catch(() => {})
    },
    async end(id) { await pool.query('DELETE FROM kb_object_uploads WHERE id=?', [id]) },
  }
}

/** The same in memory, for the tests and for a store made without a database. */
export function createMemoryObjectUploadRecords({ now = () => Date.now() } = {}) {
  const rows = new Map()
  return {
    async count({ ownerKind, ownerId }) { return [...rows.values()].filter(row => row.ownerKind === ownerKind && row.ownerId === ownerId && row.expiresAt > now()).length },
    async add(id, { ownerKind, ownerId }, expiresAt) {
      for (const [key, row] of rows) if (row.expiresAt <= now()) rows.delete(key)
      rows.set(id, { ownerKind, ownerId, expiresAt })
    },
    async end(id) { rows.delete(id) },
  }
}

/** The origin a browser talks to for this bucket (the panel's CSP lets the page reach it). */
export function objectStoreOrigin({ endpoint, publicEndpoint, bucket, region, forcePathStyle }) {
  const base = new URL(publicEndpoint || endpoint || `https://s3.${region}.amazonaws.com`)
  return forcePathStyle ? base.origin : `${base.protocol}//${bucket}.${base.host}`
}

/**
 * The bucket Potluck keeps large originals in, or null when none is configured. `uploads` keeps which uploads are under
 * way (createObjectUploadRecords where there is a database). `client`/`signer` are for the tests.
 */
export function createObjectStore(config, { now = () => Date.now(), partBytes = PART_BYTES, maxBytes = 500 * 1024 * 1024, timeoutMs = 30_000, partTimeoutMs = 10 * 60_000, mimeOf = () => CONTENT_TYPE, uploads = createMemoryObjectUploadRecords({ now }), client = null, signer = null } = {}) {
  if (!config?.enabled) return null
  const { bucket, region, accessKeyId, secretAccessKey, forcePathStyle = false } = config
  const prefix = config.prefix ?? ''
  const problem = configProblem({ ...config, prefix })
  if (problem) throw new Error(problem)
  // Checksums only where a request needs one: several S3-compatible services refuse the trailing checksums newer SDKs
  // add by default. Parts carry Content-MD5 instead, which every one of them checks.
  const base = { region, credentials: { accessKeyId, secretAccessKey }, forcePathStyle, requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED', maxAttempts: 3 }
  const s3 = client ?? new S3Client({ ...base, ...(config.endpoint ? { endpoint: config.endpoint } : {}), requestHandler: { requestTimeout: timeoutMs, connectionTimeout: 10_000 } })
  // What browsers and the Skill are given may need another host than the one this server reaches (a MinIO beside it
  // in Compose, say): addresses are signed for that one.
  const presigner = signer ?? (config.publicEndpoint && config.publicEndpoint !== config.endpoint ? new S3Client({ ...base, endpoint: config.publicEndpoint }) : s3)
  // Upload tickets are sealed with a key only Potluck has, derived from the bucket secret: every instance can open them.
  const ticketKey = hmac(secretAccessKey, 'potluck/object-upload-ticket/v1')
  const address = key => `s3://${bucket}/${key}`
  const keyOf = value => {
    const match = /^s3:\/\/([^/]+)\/(.+)$/.exec(String(value ?? ''))
    if (!match || match[1] !== bucket || !match[2].startsWith(prefix)) throw appError('STORAGE_UNKNOWN_BUCKET', 503)
    return match[2]
  }
  // Under the prefix, the project (or personal space) the file belongs to, then 128 random bits: nothing of the file
  // name or the person, and a bucket policy can be written per project if one is wanted.
  const projectPart = projectId => {
    const id = String(projectId ?? '')
    return /^[A-Za-z0-9_-]{1,64}$/.test(id) ? id : createHash('sha256').update(id).digest('hex').slice(0, 32)
  }
  const newKey = (projectId, id = randomId()) => `${prefix}projects/${projectPart(projectId)}/${id}`
  const typeOf = name => { const type = String(mimeOf(String(name ?? '')) || CONTENT_TYPE); return SCRIPTABLE.test(type) ? CONTENT_TYPE : type }

  // What the service says goes into the error for the log; a signed address never does.
  async function call(command, { timeout } = {}) {
    try {
      return await s3.send(command, timeout ? { abortSignal: AbortSignal.timeout(timeout) } : undefined)
    } catch (cause) {
      const status = cause?.$metadata?.httpStatusCode
      if (!status) throw appError('STORAGE_UNAVAILABLE', 503, null, { cause })
      const extra = { storageCode: String(cause?.Code ?? cause?.name ?? ''), storageStatus: status, requestId: cause?.$metadata?.requestId ?? '' }
      if (status === 404) throw appError('STORAGE_NOT_FOUND', 404, null, extra)
      if (status === 403) throw appError('STORAGE_DENIED', 503, null, extra)
      throw appError('STORAGE_ERROR', 503, null, extra)
    }
  }
  const presign = (command, expiresIn) => getSignedUrl(presigner, command, { expiresIn, signingDate: new Date(now()) })

  const initiate = async (key, contentType = CONTENT_TYPE) => (await call(new CreateMultipartUploadCommand({ Bucket: bucket, Key: key, ContentType: contentType }))).UploadId ?? ''
  async function listParts(key, uploadId) {
    const parts = []
    for (let marker; ;) {
      const page = await call(new ListPartsCommand({ Bucket: bucket, Key: key, UploadId: uploadId, MaxParts: 1000, ...(marker ? { PartNumberMarker: marker } : {}) }))
      for (const part of page.Parts ?? []) parts.push({ partNumber: Number(part.PartNumber), etag: part.ETag ?? '', size: Number(part.Size) })
      if (!page.IsTruncated) return parts
      const next = page.NextPartNumberMarker
      if (!next || String(next) === String(marker)) return parts
      marker = next
    }
  }
  const complete = (key, uploadId, parts) => call(new CompleteMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: uploadId, MultipartUpload: { Parts: parts.map(part => ({ PartNumber: part.partNumber, ETag: part.etag })) } }))
  const abortParts = (key, uploadId) => call(new AbortMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: uploadId })).catch(error => { if (error.code !== 'STORAGE_NOT_FOUND') throw error })
  async function head(key) {
    try {
      const found = await call(new HeadObjectCommand({ Bucket: bucket, Key: key }))
      return { size: Number(found.ContentLength), etag: found.ETag ?? '' }
    } catch (error) { if (error.code === 'STORAGE_NOT_FOUND') return null; throw error }
  }

  // An upload ticket: what was agreed when it started, sealed, so finishing it later needs no record of our own.
  const seal = value => { const body = base64url(JSON.stringify(value)); return `${body}.${hmac(ticketKey, body).toString('base64url')}` }
  // anyTime: also once it has run out, only to read what it says (never to go on with the upload).
  function unseal(ticket, owner, purpose, { anyTime = false } = {}) {
    const [body, mac, extra] = String(ticket ?? '').split('.')
    if (!body || !mac || extra !== undefined) throw expired()
    const want = hmac(ticketKey, body), got = Buffer.from(mac, 'base64url')
    if (got.length !== want.length || !timingSafeEqual(got, want)) throw expired()
    let value
    try { value = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) } catch { throw expired() }
    if (value?.v !== 1 || !(anyTime || value.e > now())) throw expired()
    if (!owner || value.o?.ownerKind !== owner.ownerKind || value.o?.ownerId !== owner.ownerId || value.o?.projectId !== owner.projectId) throw expired()
    if (purpose && value.p !== purpose) throw appError('UPLOAD_PURPOSE', 400, null, value.p === 'import' ? undefined : { key: 'files.purpose.message' })
    return value
  }
  const partCount = value => Math.max(1, Math.ceil(value.s / value.b))
  const partSize = (value, n) => Math.min(value.b, value.s - (n - 1) * value.b)
  // Each part: the method, the address and the headers to send it with. That is all a client needs to know.
  const signedParts = (value, numbers, checksums = new Map()) => Promise.all(numbers.map(async partNumber => ({
    partNumber, method: 'PUT', headers: { ...PART_HEADERS, ...(checksums.has(partNumber) && { 'Content-MD5': checksums.get(partNumber) }) },
    url: await presign(new UploadPartCommand({ Bucket: bucket, Key: value.k, UploadId: value.u, PartNumber: partNumber,
      ContentLength: partSize(value, partNumber), ContentMD5: checksums.get(partNumber) }), PART_URL_SECONDS),
  })))
  // An upload that is over no longer counts against its person. Should taking it off the list fail, it stops counting
  // when its ticket runs out, as one never finished does.
  const ended = value => uploads.end(value.f).catch(() => {})

  /** Starts one upload: the object's name, unguessable, is chosen here; the caller gets a signed address per part. */
  async function startUpload({ owner, purpose, name, size }) {
    if (!Number.isInteger(size) || size < 1) throw appError('UPLOAD_SIZE_INVALID', 400)
    if (size > maxBytes) throw appError('FILE_TOO_LARGE', 413, { max: Math.round(maxBytes / MB) })
    if (Math.ceil(size / partBytes) > MAX_PARTS) throw appError('FILE_TOO_LARGE', 413, null, { key: 'files.limit.parts' })
    // Counted per person, whatever the project or the purpose. Two starts at the very same moment may both get in: the
    // limit is against piles of unfinished uploads, as it is for the disk, not exact to the one.
    const person = { ownerKind: owner.ownerKind, ownerId: owner.ownerId }
    if (await uploads.count(person) >= ACTIVE_UPLOADS) throw appError('UPLOAD_TOO_MANY', 429)
    const fileId = randomId(), key = newKey(owner.projectId, fileId), uploadId = await initiate(key, typeOf(name))
    if (!uploadId) throw appError('STORAGE_ERROR', 503)
    const value = { v: 1, p: purpose, k: key, u: uploadId, f: fileId, n: name, s: size, b: partBytes, o: { ownerKind: owner.ownerKind, ownerId: owner.ownerId, projectId: owner.projectId }, e: now() + TICKET_MS }
    // Not on the list, not handed out: an upload nobody could count is called off again at once.
    try { await uploads.add(value.f, person, value.e) } catch (error) { await abortParts(key, uploadId).catch(() => {}); throw error }
    const count = partCount(value)
    return {
      transport: 'direct', ticket: seal(value), partBytes, partCount: count, expiresAt: new Date(value.e).toISOString(),
      // Content-MD5 on each part lets the bucket refuse one that arrived damaged (it answers 400 BadDigest).
      partChecksum: 'content-md5', signPartChecksum: true,
      parts: await signedParts(value, Array.from({ length: count }, (_, i) => i + 1)),
    }
  }
  /** `purpose`, where given, must be the one the upload was started for (as for finishing it). */
  async function signParts(ticket, owner, numbers, purpose) {
    const value = unseal(ticket, owner, purpose), count = partCount(value)
    const wanted = numbers === undefined ? Array.from({ length: count }, (_, i) => i + 1) : numbers
    const invalid = () => appError('UPLOAD_PARTS_INVALID', 400, { max: count })
    if (!Array.isArray(wanted) || !wanted.length || wanted.length > count) throw invalid()
    const checksums = new Map()
    const parts = wanted.map(part => {
      const n = part?.partNumber ?? part
      if (!Number.isInteger(n) || n < 1 || n > count) throw invalid()
      if (typeof part === 'object') {
        if (typeof part.contentMD5 !== 'string' || !/^[A-Za-z0-9+/]{21}[AQgw]==$/.test(part.contentMD5)) throw invalid()
        checksums.set(n, part.contentMD5)
      }
      return n
    })
    return { parts: await signedParts(value, [...new Set(parts)], checksums) }
  }
  /**
   * Puts the parts together once all of them are there, each the size agreed at the start: the object is then exactly
   * the file that was announced. Asking again after it is done answers the same, so a lost answer can be retried.
   */
  async function finishUpload(ticket, owner, purpose) {
    const value = unseal(ticket, owner, purpose), count = partCount(value)
    const done = { id: value.f, name: value.n, size: value.s, address: address(value.k) }
    const alreadyDone = async () => {
      const found = await head(value.k)
      if (found?.size === value.s) { await ended(value); return done }
      throw expired()
    }
    let parts
    try { parts = await listParts(value.k, value.u) } catch (error) { if (error.code === 'STORAGE_NOT_FOUND') return alreadyDone(); throw error }
    const byNumber = new Map(parts.map(part => [part.partNumber, part]))
    const missing = Array.from({ length: count }, (_, i) => i + 1).filter(n => !byNumber.has(n))
    if (missing.length) throw appError('UPLOAD_INCOMPLETE', 409, null, { missing })
    if (parts.length !== count || parts.some(part => part.size !== partSize(value, part.partNumber))) {
      await abortParts(value.k, value.u).catch(() => {})
      await ended(value)
      throw appError('UPLOAD_SIZE', 422)
    }
    try { await complete(value.k, value.u, [...byNumber.values()].sort((a, b) => a.partNumber - b.partNumber)) } catch (error) {
      if (error.code === 'STORAGE_NOT_FOUND') return alreadyDone()
      throw error
    }
    await ended(value)
    const found = await head(value.k)
    if (found?.size !== value.s) throw appError('UPLOAD_SIZE', 422, null, { key: 'files.size.stored' })
    return done
  }
  // purpose: only an upload started for that (Potluck calling off an import's upload itself never touches a message file's).
  async function abortUpload(ticket, owner, purpose) {
    let value
    try { value = unseal(ticket, owner, purpose) } catch { return { aborted: true } }
    await abortParts(value.k, value.u).catch(() => {})
    await ended(value)
    return { aborted: true }
  }

  /** A local file put into the bucket by Potluck itself: an import that came through the server. */
  async function uploadFile(path, { projectId, key = newKey(projectId), size, name = '' }) {
    const handle = await open(path, 'r')
    try {
      const read = async (offset, length) => { const data = Buffer.alloc(length); const { bytesRead } = await handle.read(data, 0, length, offset); if (bytesRead !== length) throw appError('FILE_TRUNCATED', 500); return data }
      if (size <= partBytes) {
        const data = await read(0, size)
        await call(new PutObjectCommand({ Bucket: bucket, Key: key, Body: data, ContentLength: size, ContentType: typeOf(name), ContentMD5: md5Base64(data) }), { timeout: partTimeoutMs })
      } else {
        const uploadId = await initiate(key, typeOf(name))
        try {
          const parts = []
          for (let n = 1, offset = 0; offset < size; n++, offset += partBytes) {
            const data = await read(offset, Math.min(partBytes, size - offset))
            const sent = await call(new UploadPartCommand({ Bucket: bucket, Key: key, UploadId: uploadId, PartNumber: n, Body: data, ContentLength: data.length, ContentMD5: md5Base64(data) }), { timeout: partTimeoutMs })
            parts.push({ partNumber: n, etag: sent.ETag ?? '' })
          }
          await complete(key, uploadId, parts)
        } catch (error) { await abortParts(key, uploadId).catch(() => {}); throw error }
      }
    } finally { await handle.close() }
    const found = await head(key)
    if (found?.size !== size) throw appError('STORAGE_SIZE', 503)
    return address(key)
  }

  return {
    bucket, prefix, maxBytes, partBytes,
    /** Where browsers send parts and fetch files from: the panel lets its page talk to it. */
    origin: objectStoreOrigin({ ...config, forcePathStyle }),
    address, newKey, startUpload, signParts, finishUpload, abortUpload, uploadFile,
    /** What an upload was started for, as its ticket says: for checking the rights that purpose needs (more parts signed). */
    purposeOf: (ticket, owner) => unseal(ticket, owner).p,
    /**
     * What an upload for an import will be once put together, as its ticket says, also once it has run out: the id of the
     * file it is kept as and the name it was sent under; null for a ticket that is not this person's in this project.
     * The same file pushed again is told by the name, and whether a record names this very upload by the id (context-api).
     */
    uploadInfo(ticket, owner) {
      try { const value = unseal(ticket, owner, 'import', { anyTime: true }); return { id: value.f, name: value.n } } catch { return null }
    },
    /**
     * Gives an upload for an import its place among its person's back (ACTIVE_UPLOADS) once an import that named it is
     * over, whatever came of it. Only the count: the upload itself may still be finished by that import sent again,
     * until it is called off or runs out. One that is finished or called off is let go of already, and then this does nothing.
     */
    async release(ticket, owner) {
      let value
      try { value = unseal(ticket, owner, 'import') } catch { return }
      await ended(value)
    },
    /** A presigned address for reading the object; the file name (and inline or not) is said in the answer it gives. */
    async downloadUrl(stored, { disposition } = {}) {
      return presign(new GetObjectCommand({ Bucket: bucket, Key: keyOf(stored), ...(disposition ? { ResponseContentDisposition: disposition } : {}) }), DOWNLOAD_URL_SECONDS)
    },
    async head(stored) { return head(keyOf(stored)) },
    async read(stored) { return Buffer.from(await (await call(new GetObjectCommand({ Bucket: bucket, Key: keyOf(stored) }), { timeout: partTimeoutMs })).Body.transformToByteArray()) },
    async remove(stored) { await call(new DeleteObjectCommand({ Bucket: bucket, Key: keyOf(stored) })).catch(error => { if (error.code !== 'STORAGE_NOT_FOUND') throw error }) },
  }
}
