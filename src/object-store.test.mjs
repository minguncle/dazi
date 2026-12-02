// @vitest-environment node
// Large originals in an S3-compatible bucket (server/object-store.mjs), against a stand-in that checks Signature V4.
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createObjectStore, objectStoreConfigFromEnv, objectStoreOrigin } from '../server/object-store.mjs'
import { fileMime } from '../server/context-api.mjs'
import { errorMessage } from '../server/i18n/index.mjs'
import { startFakeS3 } from './test/fake-s3.mjs'

const owner = { ownerKind: 'user', ownerId: 'u1', projectId: 'personal' }
const cleanups = []
afterEach(async () => { while (cleanups.length) await cleanups.pop()() })

async function setup({ partBytes = 4, maxBytes = 64, now } = {}) {
  let clock = Date.now()
  const time = now ?? (() => clock)
  const fake = await startFakeS3({ now: time })
  cleanups.push(fake.close)
  const store = createObjectStore(fake.config, { partBytes, maxBytes, now: time, mimeOf: fileMime })
  // What anyone could fetch with no signature at all: nothing, the bucket is private.
  const anonymous = key => fetch(`${fake.endpoint}/potluck-files-test/${key}`)
  return { fake, store, anonymous, advance: ms => { clock += ms } }
}
// What a client does with what start answers: each part sent the way its own entry says.
const putParts = (parts, data, partBytes) =>
  Promise.all(parts.map(({ partNumber, url, method, headers }) => fetch(url, { method, headers, body: data.subarray((partNumber - 1) * partBytes, partNumber * partBytes) })))
const keyOf = address => address.slice('s3://potluck-files-test/'.length)
/**
 * A refusal as someone reading Chinese is told it (docs/i18n.md): what it carries (status, code), and its words, the
 * whole of them or, given a pattern, part of them.
 */
async function refused(promise, shape, words) {
  const error = await Promise.resolve(promise).then(() => { throw new Error('not refused') }, e => e)
  expect(error).toMatchObject(shape)
  if (words instanceof RegExp) expect(errorMessage(error, 'zh-CN')).toMatch(words)
  else if (words !== undefined) expect(errorMessage(error, 'zh-CN')).toBe(words)
  return error
}
const refusedNow = (fn, shape, words) => refused(Promise.resolve().then(fn), shape, words)

describe('settings', () => {
  it('reads its settings from S3_* and stays off unless the bucket and its keys are there', () => {
    expect(objectStoreConfigFromEnv({})).toEqual({ enabled: false })
    const full = { S3_ENDPOINT: 'http://minio:9000', S3_PUBLIC_ENDPOINT: 'http://127.0.0.1:9000', S3_REGION: 'us-east-1', S3_BUCKET: 'potluck-files', S3_ACCESS_KEY_ID: 'id', S3_SECRET_ACCESS_KEY: 'secret', S3_FORCE_PATH_STYLE: 'true', S3_PREFIX: 'potluck/prod/' }
    expect(objectStoreConfigFromEnv(full)).toEqual({ enabled: true, endpoint: 'http://minio:9000', publicEndpoint: 'http://127.0.0.1:9000', region: 'us-east-1', bucket: 'potluck-files', accessKeyId: 'id', secretAccessKey: 'secret', forcePathStyle: true, prefix: 'potluck/prod/' })
    // AWS itself: no endpoint, the region's default; the prefix defaults to potluck/.
    expect(objectStoreConfigFromEnv({ S3_BUCKET: 'potluck-files', S3_ACCESS_KEY_ID: 'id', S3_SECRET_ACCESS_KEY: 'secret' })).toMatchObject({ enabled: true, endpoint: '', region: 'us-east-1', forcePathStyle: false, prefix: 'potluck/' })
    const partial = objectStoreConfigFromEnv({ ...full, S3_SECRET_ACCESS_KEY: ' ' })
    expect(partial).toEqual({ enabled: false, problem: '对象存储配置不完整，缺 S3_SECRET_ACCESS_KEY' })
    expect(objectStoreConfigFromEnv({ ...full, S3_PREFIX: 'potluck/prod' }).problem).toContain('S3_PREFIX')
    expect(objectStoreConfigFromEnv({ ...full, S3_PREFIX: 'potluck/../x/' }).problem).toContain('S3_PREFIX')
    expect(objectStoreConfigFromEnv({ ...full, S3_PREFIX: `${'a'.repeat(70)}/` }).problem).toContain('S3_PREFIX')
    expect(objectStoreConfigFromEnv({ ...full, S3_BUCKET: 'Bad_Bucket' }).problem).toContain('S3_BUCKET')
    expect(objectStoreConfigFromEnv({ ...full, S3_ENDPOINT: 'ftp://objects.example.com' }).problem).toContain('S3_ENDPOINT')
    expect(objectStoreConfigFromEnv({ ...full, S3_ENDPOINT: 'https://objects.example.com/bucket' }).problem).toContain('S3_ENDPOINT')
    expect(objectStoreConfigFromEnv({ ...full, S3_PUBLIC_ENDPOINT: 'nonsense' }).problem).toContain('S3_PUBLIC_ENDPOINT')
    // The secret never shows in what is logged about it.
    expect(JSON.stringify(partial)).not.toContain('secret')
    expect(createObjectStore({ enabled: false })).toBeNull()
  })

  it('tells the browser origin of the bucket, path-style or by bucket host name', () => {
    expect(objectStoreOrigin({ endpoint: 'http://minio:9000', publicEndpoint: 'http://127.0.0.1:29000', bucket: 'b1', region: 'us-east-1', forcePathStyle: true })).toBe('http://127.0.0.1:29000')
    expect(objectStoreOrigin({ endpoint: 'https://abc.r2.cloudflarestorage.com', bucket: 'b1', region: 'auto', forcePathStyle: false })).toBe('https://b1.abc.r2.cloudflarestorage.com')
    expect(objectStoreOrigin({ endpoint: '', bucket: 'b1', region: 'eu-west-1', forcePathStyle: false })).toBe('https://b1.s3.eu-west-1.amazonaws.com')
  })
})

describe('uploads straight from the client', () => {
  it('signs one address per part, puts them together once all are there, and answers the same when asked again', async () => {
    const { fake, store, anonymous } = await setup()
    const data = Buffer.from('0123456789')
    const started = await store.startUpload({ owner, purpose: 'message', name: '方案.pdf', size: data.length })
    expect(started).toMatchObject({ transport: 'direct', partBytes: 4, partCount: 3, partChecksum: 'content-md5' })
    // Every part says how it goes up: the method, the address, the headers.
    expect(started.parts.map(p => [p.partNumber, p.method, p.headers])).toEqual([1, 2, 3].map(n => [n, 'PUT', { 'Content-Type': 'application/octet-stream' }]))
    // The object's name is chosen here: under the prefix and the project, 128 random bits, nothing of the file name or the person.
    const [, key] = fake.requests[0].key.match(/^(potluck\/test\/projects\/personal\/[0-9a-f]{32})$/) ?? []
    expect(key).toBeTruthy()
    expect(key).not.toContain('方案')
    expect((await putParts(started.parts, data, 4)).map(r => r.status)).toEqual([200, 200, 200])
    const done = await store.finishUpload(started.ticket, owner, 'message')
    expect(done).toMatchObject({ name: '方案.pdf', size: 10, address: `s3://potluck-files-test/${key}` })
    expect(done.id).toMatch(/^[0-9a-f]{32}$/)
    // Kept with its own type; nobody reads it without a signature.
    expect(fake.objects.get(key)).toMatchObject({ data, contentType: 'application/pdf' })
    expect((await anonymous(key)).status).toBe(403)
    expect(await store.finishUpload(started.ticket, owner, 'message')).toEqual(done)
    expect(await store.head(done.address)).toMatchObject({ size: 10 })
  })

  it('lets the bucket refuse a part that arrived damaged, when the client sends its Content-MD5', async () => {
    const { store } = await setup()
    const started = await store.startUpload({ owner, purpose: 'message', name: 'a.bin', size: 3 })
    const digest = 'kAFQmDzST7DWlj99KOF/cg=='
    const { parts: [signed] } = await store.signParts(started.ticket, owner, [{ partNumber: 1, contentMD5: digest }])
    expect(new URL(signed.url).searchParams.get('X-Amz-SignedHeaders').split(';')).toEqual(expect.arrayContaining(['content-length', 'content-md5']))
    expect((await fetch(signed.url, { method: 'PUT', body: 'abc' })).status).toBe(403)
    expect((await fetch(signed.url, { method: 'PUT', headers: signed.headers, body: 'abc' })).status).toBe(200)
    const [part] = started.parts
    const wrong = await fetch(part.url, { method: part.method, headers: { ...part.headers, 'Content-MD5': Buffer.alloc(16).toString('base64') }, body: 'abc' })
    expect(wrong.status).toBe(400)
    expect(await wrong.text()).toContain('BadDigest')
    const right = await fetch(part.url, { method: part.method, headers: { ...part.headers, 'Content-MD5': 'kAFQmDzST7DWlj99KOF/cg==' }, body: 'abc' })
    expect(right.status).toBe(200)
  })

  it('says which parts are still missing, and refuses parts of another size than was agreed', async () => {
    const { fake, store } = await setup()
    const data = Buffer.from('0123456789')
    const started = await store.startUpload({ owner, purpose: 'message', name: 'a.bin', size: 10 })
    await putParts(started.parts.slice(0, 1), data, 4)
    await expect(store.finishUpload(started.ticket, owner, 'message')).rejects.toMatchObject({ statusCode: 409, code: 'UPLOAD_INCOMPLETE', missing: [2, 3] })
    await putParts(started.parts.slice(1, 2), data, 4)
    const refusedPart = await fetch(started.parts[2].url, { method: 'PUT', headers: started.parts[2].headers, body: Buffer.from('too-long') })
    expect(refusedPart.status).toBe(403)
    expect(await refusedPart.text()).toContain('SignatureDoesNotMatch')
    const upload = [...fake.uploads.values()][0]
    expect(upload.parts.has(3)).toBe(false)
    expect(fake.requests.at(-1)).toMatchObject({ denied: 'SignatureDoesNotMatch', bytes: 0 })
    // Simulate a legacy, already stored oversized part. Completion must still check it.
    upload.parts.set(3, { data: Buffer.from('too-long'), etag: '"old"' })
    await expect(store.finishUpload(started.ticket, owner, 'message')).rejects.toMatchObject({ statusCode: 422, code: 'UPLOAD_SIZE' })
    // What went up is taken away again, and nothing is left in the bucket.
    expect(fake.uploads.size).toBe(0)
    expect(fake.objects.size).toBe(0)
  })

  it('keeps an upload to the person and the project it was started for, and to what it was started for', async () => {
    const { store, advance } = await setup()
    const started = await store.startUpload({ owner, purpose: 'message', name: 'a.bin', size: 3 })
    const expired = { statusCode: 404, code: 'UPLOAD_EXPIRED' }, saysExpired = '上传已失效，请重新上传'
    await refused(store.finishUpload(started.ticket, { ...owner, ownerId: 'u2' }, 'message'), expired, saysExpired)
    await refused(store.finishUpload(started.ticket, { ...owner, projectId: 'p2' }, 'message'), expired, saysExpired)
    await refused(store.signParts(started.ticket, { ...owner, ownerId: 'u2' }), expired, /上传已失效/)
    const [body, mac] = started.ticket.split('.')
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString()), s: 1 })).toString('base64url')
    await refused(store.finishUpload(`${forged}.${mac}`, owner, 'message'), expired, saysExpired)
    await refused(store.finishUpload('nonsense', owner, 'message'), expired, saysExpired)
    // Started for a message, it is not finished as an import's: said in the words for a message's file.
    await refused(store.finishUpload(started.ticket, owner, 'import'), { statusCode: 400, code: 'UPLOAD_PURPOSE' }, '这个文件是为消息传的，不能拿来导入')
    advance(25 * 60 * 60_000)
    await refused(store.finishUpload(started.ticket, owner, 'message'), expired, saysExpired)
  })

  it('signs a part for PUT to that part only, for a while only', async () => {
    const { store, advance } = await setup()
    const started = await store.startUpload({ owner, purpose: 'message', name: 'a.bin', size: 3 })
    const url = started.parts[0].url
    expect((await fetch(url.replace('partNumber=1', 'partNumber=2'), { method: 'PUT', body: 'abc' })).status).toBe(403)
    expect((await fetch(url, { method: 'GET' })).status).toBe(403)
    advance(61 * 60_000)
    expect((await fetch(url, { method: 'PUT', body: 'abc' })).status).toBe(403)
    // A fresh address for the same part, from the same ticket.
    const { parts } = await store.signParts(started.ticket, owner, [1])
    expect((await fetch(parts[0].url, { method: parts[0].method, headers: parts[0].headers, body: 'abc' })).status).toBe(200)
    await refused(store.signParts(started.ticket, owner, [2]), { statusCode: 400, code: 'UPLOAD_PARTS_INVALID' }, /parts 应是 1 到 1 之间的分片号/)
    await refused(store.signParts(started.ticket, owner, []), { code: 'UPLOAD_PARTS_INVALID' }, /parts/)
    // In English the same.
    expect(errorMessage(await refused(store.signParts(started.ticket, owner, [2]), { code: 'UPLOAD_PARTS_INVALID' }), 'en')).toBe('parts must be part numbers from 1 to 1.')
  })

  it('refuses sizes it will not keep, and an abort takes the parts away', async () => {
    const { fake, store } = await setup()
    await expect(store.startUpload({ owner, purpose: 'message', name: 'a.bin', size: 65 })).rejects.toMatchObject({ statusCode: 413 })
    await expect(store.startUpload({ owner, purpose: 'message', name: 'a.bin', size: 0 })).rejects.toMatchObject({ statusCode: 400 })
    await expect(store.startUpload({ owner, purpose: 'message', name: 'a.bin', size: 1.5 })).rejects.toMatchObject({ statusCode: 400 })
    const started = await store.startUpload({ owner, purpose: 'message', name: 'a.bin', size: 3 })
    expect(fake.uploads.size).toBe(1)
    expect(await store.abortUpload(started.ticket, { ...owner, ownerId: 'u2' })).toEqual({ aborted: true })
    expect(fake.uploads.size).toBe(1)
    // Called off as an import's (搭伙 doing so itself), a file for a message is left alone.
    expect(await store.abortUpload(started.ticket, owner, 'import')).toEqual({ aborted: true })
    expect(fake.uploads.size).toBe(1)
    expect(await store.abortUpload(started.ticket, owner)).toEqual({ aborted: true })
    expect(fake.uploads.size).toBe(0)
  })

  it('lets one person have ten uploads under way at once, whatever the project or the purpose, and counts only those', async () => {
    const { fake, store, advance } = await setup()
    const ownerOf = i => ({ ...owner, projectId: i % 2 ? 'p2' : 'personal' })
    const started = []
    for (let i = 0; i < 10; i++) started.push(await store.startUpload({ owner: ownerOf(i), purpose: i % 3 ? 'message' : 'import', name: 'a.bin', size: 3 }))
    // The eleventh is refused as the uploads through the disk are, and nothing is begun in the bucket for it.
    const tooMany = { statusCode: 429, code: 'UPLOAD_TOO_MANY' }, saysTooMany = '同时在传的文件太多，请等前面的传完'
    await refused(store.startUpload({ owner, purpose: 'message', name: 'a.bin', size: 3 }), tooMany, saysTooMany)
    await refused(store.startUpload({ owner: ownerOf(1), purpose: 'import', name: 'a.bin', size: 3 }), tooMany, saysTooMany)
    expect(fake.uploads.size).toBe(10)
    // Someone else is not held up by it.
    await store.startUpload({ owner: { ...owner, ownerId: 'u2' }, purpose: 'message', name: 'a.bin', size: 3 })
    // One called off and one finished: room for two more, and no more than that.
    await store.abortUpload(started[1].ticket, ownerOf(1))
    await putParts(started[2].parts, Buffer.from('abc'), 4)
    await store.finishUpload(started[2].ticket, ownerOf(2), 'message')
    await store.startUpload({ owner, purpose: 'message', name: 'a.bin', size: 3 })
    await store.startUpload({ owner, purpose: 'import', name: 'a.bin', size: 3 })
    await refused(store.startUpload({ owner, purpose: 'message', name: 'a.bin', size: 3 }), tooMany, saysTooMany)
    // Those never finished stop counting when their tickets run out.
    advance(24 * 60 * 60_000 + 1000)
    for (let i = 0; i < 10; i++) await store.startUpload({ owner, purpose: 'message', name: 'a.bin', size: 3 })
    await refused(store.startUpload({ owner, purpose: 'message', name: 'a.bin', size: 3 }), tooMany, saysTooMany)
  })

  it('gives an import\'s upload its place back without calling it off', async () => {
    const { fake, store } = await setup()
    const forImport = []
    for (let i = 0; i < 9; i++) forImport.push(await store.startUpload({ owner, purpose: 'import', name: '发布会.mp4', size: 3 }))
    const forMessage = await store.startUpload({ owner, purpose: 'message', name: '发布会.mp4', size: 3 })
    const tooMany = { statusCode: 429, code: 'UPLOAD_TOO_MANY' }, saysTooMany = '同时在传的文件太多，请等前面的传完'
    await refused(store.startUpload({ owner, purpose: 'import', name: 'a.bin', size: 3 }), tooMany, saysTooMany)
    // Not someone else's, not one for a message, not nonsense: nothing is given back for those.
    await store.release(forImport[0].ticket, { ...owner, ownerId: 'u2' })
    await store.release(forImport[0].ticket, { ...owner, projectId: 'p2' })
    await store.release(forMessage.ticket, owner)
    await store.release('nonsense', owner)
    await refused(store.startUpload({ owner, purpose: 'import', name: 'a.bin', size: 3 }), tooMany, saysTooMany)
    // Given back, twice as once: room for one more, and no more than that.
    await store.release(forImport[0].ticket, owner)
    await store.release(forImport[0].ticket, owner)
    await store.startUpload({ owner, purpose: 'import', name: 'a.bin', size: 3 })
    await refused(store.startUpload({ owner, purpose: 'import', name: 'a.bin', size: 3 }), tooMany, saysTooMany)
    // Only the count: the upload is still there, and can still be finished.
    expect(fake.uploads.size).toBe(11)
    await putParts(forImport[0].parts, Buffer.from('abc'), 4)
    expect(await store.finishUpload(forImport[0].ticket, owner, 'import')).toMatchObject({ name: '发布会.mp4', size: 3 })
    // Its place was given back already: finishing it, or giving it back once more, makes no more room.
    await store.release(forImport[0].ticket, owner)
    await refused(store.startUpload({ owner, purpose: 'import', name: 'a.bin', size: 3 }), tooMany, saysTooMany)
  })

  it('tells what an import\'s upload will be kept as and the name it was sent under, also once it has run out', async () => {
    const { store, advance } = await setup()
    const forImport = await store.startUpload({ owner, purpose: 'import', name: '发布会.mp4', size: 3 })
    const forMessage = await store.startUpload({ owner, purpose: 'message', name: '发布会.mp4', size: 3 })
    const info = store.uploadInfo(forImport.ticket, owner)
    expect(info).toEqual({ id: expect.stringMatching(/^[0-9a-f]{32}$/), name: '发布会.mp4' })
    // The id is the file's once it is put together.
    const later = await store.startUpload({ owner, purpose: 'import', name: '发布会.mp4', size: 3 })
    await putParts(later.parts, Buffer.from('abc'), 4)
    expect((await store.finishUpload(later.ticket, owner, 'import')).id).toBe(store.uploadInfo(later.ticket, owner).id)
    expect(store.uploadInfo(later.ticket, owner).id).not.toBe(info.id)
    // Never for someone else, another project, a file for a message, or nonsense.
    expect(store.uploadInfo(forImport.ticket, { ...owner, ownerId: 'u2' })).toBeNull()
    expect(store.uploadInfo(forImport.ticket, { ...owner, projectId: 'p2' })).toBeNull()
    expect(store.uploadInfo(forMessage.ticket, owner)).toBeNull()
    expect(store.uploadInfo('nonsense', owner)).toBeNull()
    // Run out, it is still read, though the upload can no longer be taken up.
    advance(25 * 60 * 60_000)
    expect(store.uploadInfo(forImport.ticket, owner)).toEqual(info)
    await expect(store.finishUpload(forImport.ticket, owner, 'import')).rejects.toMatchObject({ statusCode: 404, code: 'UPLOAD_EXPIRED' })
  })

  it('calls an upload off again when it cannot be counted', async () => {
    const fake = await startFakeS3()
    cleanups.push(fake.close)
    const uploads = { count: async () => 0, add: async () => { throw new Error('database unavailable') }, end: async () => {} }
    const store = createObjectStore(fake.config, { partBytes: 4, maxBytes: 64, uploads })
    await expect(store.startUpload({ owner, purpose: 'message', name: 'a.bin', size: 3 })).rejects.toThrow('database unavailable')
    expect(fake.requests.map(r => r.method)).toEqual(['POST', 'DELETE'])
    expect(fake.uploads.size).toBe(0)
  })

  it('tells what an upload is for, and signs more parts only for that purpose where one is named', async () => {
    const { store } = await setup()
    const forImport = await store.startUpload({ owner, purpose: 'import', name: '发布会.mp4', size: 10 })
    expect(store.purposeOf(forImport.ticket, owner)).toBe('import')
    await refusedNow(() => store.purposeOf(forImport.ticket, { ...owner, ownerId: 'u2' }), { code: 'UPLOAD_EXPIRED' }, /上传已失效/)
    expect((await store.signParts(forImport.ticket, owner, [2], 'import')).parts.map(p => p.partNumber)).toEqual([2])
    await refused(store.signParts(forImport.ticket, owner, [2], 'message'), { statusCode: 400, code: 'UPLOAD_PURPOSE' }, /这个文件是为导入传的，要随 import 一起交/)
    // Without a purpose named, as before.
    expect((await store.signParts(forImport.ticket, owner, [3])).parts.map(p => p.partNumber)).toEqual([3])
  })

  it('signs addresses for the public endpoint where the server reaches the bucket by another one', async () => {
    const fake = await startFakeS3()
    cleanups.push(fake.close)
    // The server talks to the bucket on 127.0.0.1; browsers are told to use localhost (another host, the same service).
    const publicEndpoint = fake.endpoint.replace('127.0.0.1', 'localhost')
    const store = createObjectStore({ ...fake.config, publicEndpoint }, { partBytes: 4, maxBytes: 64 })
    expect(store.origin).toBe(publicEndpoint)
    const started = await store.startUpload({ owner, purpose: 'message', name: 'a.bin', size: 3 })
    expect(new URL(started.parts[0].url).host).toBe(new URL(publicEndpoint).host)
    const done = await store.finishUpload(started.ticket, owner, 'message').catch(error => error)
    expect(done).toMatchObject({ code: 'UPLOAD_INCOMPLETE' })
    expect(new URL(await store.downloadUrl(`s3://potluck-files-test/potluck/test/projects/personal/${'a'.repeat(32)}`)).host).toBe(new URL(publicEndpoint).host)
  })
})

describe('what 搭伙 itself puts there and reads from there', () => {
  it('sends a local file in parts, checks each part, and signs downloads with the file\'s name', async () => {
    const { fake, store, anonymous } = await setup({ partBytes: 4 })
    const dir = await mkdtemp(join(tmpdir(), 'zy-s3-')); cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const path = join(dir, 'upload'), data = Buffer.from('a large original!')
    await writeFile(path, data)
    fake.faults.part.push(500)
    const address = await store.uploadFile(path, { projectId: 'p1', size: data.length, name: '会议.mp4' })
    const key = keyOf(address)
    expect(key).toMatch(/^potluck\/test\/projects\/p1\/[0-9a-f]{32}$/)
    expect(fake.objects.get(key)).toMatchObject({ data, contentType: 'video/mp4' })
    // Five parts, one of them sent again after the bucket failed it; every one carries its Content-MD5.
    const puts = fake.requests.filter(r => r.method === 'PUT')
    expect(puts.length).toBe(6)
    expect(puts.every(r => r.headers['content-md5'])).toBe(true)
    const small = join(dir, 'small.bin')
    await writeFile(small, 'abc')
    const smallAddress = await store.uploadFile(small, { projectId: 'p1', size: 3, name: 'page.html' })
    const smallKey = keyOf(smallAddress)
    // One part in one PUT; a page goes in as plain bytes, so it is never shown as a page.
    expect(fake.objects.get(smallKey)).toMatchObject({ contentType: 'application/octet-stream' })
    expect((await anonymous(smallKey)).status).toBe(403)
    expect(await store.read(smallAddress)).toEqual(Buffer.from('abc'))
    const url = await store.downloadUrl(address, { disposition: `attachment; filename*=UTF-8''${encodeURIComponent('会议 (1).mp4')}` })
    // The type is the object's own; the address never asks for another.
    expect(new URL(url).searchParams.has('response-content-type')).toBe(false)
    const response = await fetch(url)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-disposition')).toBe("attachment; filename*=UTF-8''%E4%BC%9A%E8%AE%AE%20(1).mp4")
    expect(response.headers.get('content-type')).toBe('video/mp4')
    expect(Buffer.from(await response.arrayBuffer())).toEqual(data)
    const ranged = await fetch(url, { headers: { Range: 'bytes=2-5' } })
    expect(ranged.status).toBe(206)
    expect(await ranged.text()).toBe('larg')
    await store.remove(address)
    expect(fake.objects.has(key)).toBe(false)
    expect(await store.head(address)).toBeNull()
    // Removing it again is no error.
    await store.remove(address)
  })

  it('touches nothing outside its bucket and prefix', async () => {
    const { store } = await setup()
    const unknown = { statusCode: 503, code: 'STORAGE_UNKNOWN_BUCKET' }
    await refused(store.downloadUrl('s3://another-bucket/potluck/test/projects/p1/x'), unknown, /文件所在的存储没有配置/)
    await refused(store.downloadUrl('s3://potluck-files-test/elsewhere/x'), unknown, /文件所在的存储没有配置/)
    await refused(store.downloadUrl('files/ab/x'), unknown, /文件所在的存储没有配置/)
    await refused(store.read('oss://potluck-files-test/potluck/test/x'), unknown, /文件所在的存储没有配置/)
    // The credentials may not leave the prefix either: the bucket refuses, and the refusal says to look at the settings.
    const dir = await mkdtemp(join(tmpdir(), 'zy-s3-')); cleanups.push(() => rm(dir, { recursive: true, force: true }))
    await writeFile(join(dir, 'x'), 'x')
    await expect(store.uploadFile(join(dir, 'x'), { key: 'elsewhere/x', size: 1 })).rejects.toMatchObject({ statusCode: 503, code: 'STORAGE_DENIED', storageCode: 'AccessDenied' })
  })

  it('says the bucket cannot be reached when it cannot', async () => {
    const fake = await startFakeS3()
    await fake.close()
    const store = createObjectStore(fake.config, { partBytes: 4, maxBytes: 64, timeoutMs: 2000 })
    await expect(store.startUpload({ owner, purpose: 'message', name: 'a.bin', size: 3 })).rejects.toMatchObject({ statusCode: 503, code: 'STORAGE_UNAVAILABLE' })
  })
})
