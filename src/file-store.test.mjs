import * as fsp from 'node:fs/promises'
import { describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import express from 'express'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { createFileStore, sendStoredFile } from '../server/file-store.mjs'

const owner = { ownerKind: 'user', ownerId: 'u1', projectId: 'p1' }
const waitReady = async store => { for (let i = 0; i < 200 && !store.available(); i++) await new Promise(resolve => setTimeout(resolve, 5)) }

describe('file store', () => {
  it('uploads in chunks, resumes safely and completes idempotently', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zy-file-store-')), store = createFileStore({ dir, maxBytes: 100, reserveBytes: 0, chunkBytes: 4 })
    await waitReady(store)
    const upload = await store.start(owner, 'a.txt', 7)
    await expect(store.chunk(upload.uploadId, owner, 1, Readable.from(Buffer.from('bad')), 3)).rejects.toMatchObject({ statusCode: 409, offset: 0 })
    await expect(store.chunk(upload.uploadId, owner, 0, Readable.from(Buffer.from('12345')), 5)).rejects.toMatchObject({ statusCode: 413 })
    await store.chunk(upload.uploadId, owner, 0, Readable.from(Buffer.from('12')), 2)
    const broken = { [Symbol.asyncIterator]() { let n = 0; return { next: () => n++ ? Promise.reject(new Error('disconnect')) : Promise.resolve({ value: Buffer.from('34'), done: false }) } } }
    await expect(store.chunk(upload.uploadId, owner, 2, broken, 4)).rejects.toThrow('disconnect')
    expect((await store.status(upload.uploadId, owner)).offset).toBe(2)
    await store.chunk(upload.uploadId, owner, 2, Readable.from(Buffer.from('3456')), 4)
    await store.chunk(upload.uploadId, owner, 6, Readable.from(Buffer.from('7')), 1)
    const save = info => ({ fileId: 'a'.repeat(32), fileName: info.name, fileSize: info.size })
    const done = await store.complete(upload.uploadId, owner, save)
    expect(await store.complete(upload.uploadId, owner, save)).toEqual(done)
    await expect(store.status(upload.uploadId, { ...owner, ownerId: 'other' })).rejects.toMatchObject({ statusCode: 404 })
  })

  it('supports abort, sweep, unavailable mode and path protection', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zy-file-store-')), store = createFileStore({ dir, maxBytes: 100, reserveBytes: 0, now: () => Date.now() })
    await waitReady(store)
    const upload = await store.start(owner, 'a.txt', 1)
    await store.abort(upload.uploadId, owner)
    await expect(store.status(upload.uploadId, owner)).rejects.toMatchObject({ statusCode: 404 })
    await expect(store.open('../outside')).rejects.toMatchObject({ statusCode: 400 })
    const stale = await store.start(owner, 'stale.txt', 1)
    const meta = join(dir, 'uploads', `${stale.uploadId}.json`)
    const part = join(dir, 'uploads', `${stale.uploadId}.part`)
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000)
    await utimes(meta, old, old)
    await writeFile(part, 'x')
    expect(await store.sweep()).toBe(0)
    await utimes(part, old, old)
    expect(await store.sweep()).toBe(1)
    const completed = await store.start(owner, 'done.txt', 1)
    await store.chunk(completed.uploadId, owner, 0, Readable.from(Buffer.from('x')), 1)
    const saved = await store.complete(completed.uploadId, owner, info => ({ fileId: 'b'.repeat(32), fileName: info.name, fileSize: info.size, filePath: info.filePath }))
    await store.abort(completed.uploadId, owner)
    await expect(store.open(saved.filePath)).resolves.toBeTruthy()
    const unavailable = createFileStore({ maxBytes: 100 })
    expect(unavailable.available()).toBe(false)
  })

  it('keeps a partial destroyed request and resumes from its new offset', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zy-file-store-')), store = createFileStore({ dir, maxBytes: 100, reserveBytes: 0, chunkBytes: 8 })
    await waitReady(store)
    const upload = await store.start(owner, 'destroy.txt', 6)
    await expect(store.chunk(upload.uploadId, owner, 0, Readable.from(Buffer.from('abcd')), 3)).rejects.toMatchObject({ statusCode: 413 })
    expect((await store.status(upload.uploadId, owner)).offset).toBe(0)
    const broken = new Readable({ read() { if (!this.sent) { this.sent = true; this.push(Buffer.from('abc')); setTimeout(() => this.destroy(new Error('client disconnected')), 50) } } })
    await expect(store.chunk(upload.uploadId, owner, 0, broken, 6)).rejects.toThrow('client disconnected')
    expect((await store.status(upload.uploadId, owner)).offset).toBe(3)
    await store.chunk(upload.uploadId, owner, 3, Readable.from(Buffer.from('def')), 3)
    const done = await store.complete(upload.uploadId, owner, info => ({ fileId: 'c'.repeat(32), fileName: info.name, fileSize: info.size, filePath: info.filePath }))
    const stored = await store.open(done.filePath)
    expect(await (await import('node:fs/promises')).readFile(stored.path)).toEqual(Buffer.from('abcdef'))
  })

  it('keeps a cross-instance prefix when a stalled chunk fails after another instance completes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zy-file-store-'))
    const first = createFileStore({ dir, maxBytes: 100, reserveBytes: 0, chunkBytes: 8 })
    const second = createFileStore({ dir, maxBytes: 100, reserveBytes: 0, chunkBytes: 8 })
    await Promise.all([waitReady(first), waitReady(second)])
    const upload = await first.start(owner, 'cross-instance.bin', 8)
    let release
    const started = new Promise(resolve => { release = resolve })
    const stalled = new Readable({ read() { if (!this.sent) { this.sent = true; this.push(Buffer.from('abcd')); release() } } })
    const pending = first.chunk(upload.uploadId, owner, 0, stalled, 8)
    for (let i = 0; i < 20 && (await second.status(upload.uploadId, owner)).offset < 4; i++) await new Promise(resolve => setTimeout(resolve, 5))
    expect((await second.status(upload.uploadId, owner)).offset).toBe(4)
    await second.chunk(upload.uploadId, owner, 4, Readable.from(Buffer.from('efgh')), 4)
    const save = info => ({ fileId: 'f'.repeat(32), fileName: info.name, fileSize: info.size, filePath: info.filePath })
    const done = await second.complete(upload.uploadId, owner, save)
    stalled.destroy(new Error('stalled request failed'))
    await expect(pending).rejects.toThrow('stalled request failed')
    const stored = await second.open(done.filePath)
    expect(await readFile(stored.path)).toEqual(Buffer.from('abcdefgh'))
  })

  it('allows identical concurrent chunks and resumes after a partial failure', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zy-file-store-'))
    const first = createFileStore({ dir, maxBytes: 100, reserveBytes: 0, chunkBytes: 8 })
    const second = createFileStore({ dir, maxBytes: 100, reserveBytes: 0, chunkBytes: 8 })
    await Promise.all([waitReady(first), waitReady(second)])
    const upload = await first.start(owner, 'same-offset.bin', 4)
    const results = await Promise.allSettled([
      first.chunk(upload.uploadId, owner, 0, Readable.from(Buffer.from('same')), 4),
      second.chunk(upload.uploadId, owner, 0, Readable.from(Buffer.from('same')), 4)
    ])
    expect(results.some(result => result.status === 'fulfilled')).toBe(true)
    expect((await first.status(upload.uploadId, owner)).offset).toBe(4)
    expect(await readFile(join(dir, 'uploads', `${upload.uploadId}.part`))).toEqual(Buffer.from('same'))
  })

  it('serializes complete across instances and recovers a renamed file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zy-file-store-'))
    const first = createFileStore({ dir, maxBytes: 100, reserveBytes: 0, completeWaitMs: 1000, completePollMs: 5 })
    const second = createFileStore({ dir, maxBytes: 100, reserveBytes: 0, completeWaitMs: 1000, completePollMs: 5 })
    await Promise.all([waitReady(first), waitReady(second)])
    const upload = await first.start(owner, 'complete.bin', 3)
    await first.chunk(upload.uploadId, owner, 0, Readable.from(Buffer.from('abc')), 3)
    let saves = 0
    const save = info => { saves++; return { fileId: 'g'.repeat(32), fileName: info.name, fileSize: info.size, filePath: info.filePath } }
    const results = await Promise.all([first.complete(upload.uploadId, owner, save), second.complete(upload.uploadId, owner, save)])
    expect(results[0]).toEqual(results[1]); expect(saves).toBe(1)

    const crashed = await first.start(owner, 'crashed.bin', 3)
    await first.chunk(crashed.uploadId, owner, 0, Readable.from(Buffer.from('xyz')), 3)
    const part = join(dir, 'uploads', `${crashed.uploadId}.part`), final = join(dir, 'files', crashed.uploadId.slice(0, 2), crashed.uploadId)
    await mkdir(join(dir, 'files', crashed.uploadId.slice(0, 2)), { recursive: true }); await (await import('node:fs/promises')).rename(part, final)
    expect((await first.status(crashed.uploadId, owner)).offset).toBe(3)
    const recovered = await first.complete(crashed.uploadId, owner, save)
    expect(recovered.fileSize).toBe(3); expect(saves).toBe(2)
  })

  it('makes completion harmless when a stale lock is taken over', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zy-file-store-'))
    const first = createFileStore({ dir, maxBytes: 100, reserveBytes: 0, completeWaitMs: 1000, completePollMs: 5 })
    const second = createFileStore({ dir, maxBytes: 100, reserveBytes: 0, completeWaitMs: 1000, completePollMs: 5 })
    await Promise.all([waitReady(first), waitReady(second)])
    const upload = await first.start(owner, 'takeover.bin', 3)
    await first.chunk(upload.uploadId, owner, 0, Readable.from(Buffer.from('abc')), 3)
    let releaseA, calledA
    const saveA = vi.fn(info => { calledA = info; return new Promise(resolve => { releaseA = () => resolve({ fileId: info.id, fileName: info.name, fileSize: info.size, filePath: info.filePath }) }) })
    const saveB = vi.fn(info => ({ fileId: info.id, fileName: info.name, fileSize: info.size, filePath: info.filePath }))
    const firstResult = first.complete(upload.uploadId, owner, saveA)
    for (let i = 0; i < 100 && !calledA; i++) await new Promise(resolve => setTimeout(resolve, 2))
    expect(calledA.id).toBe(upload.uploadId)
    const lock = join(dir, 'uploads', `${upload.uploadId}.completing`)
    await utimes(lock, new Date(Date.now() - 61_000), new Date(Date.now() - 61_000))
    const secondResult = await second.complete(upload.uploadId, owner, saveB)
    releaseA()
    const firstDone = await firstResult
    expect(firstDone.fileId).toBe(upload.uploadId)
    expect(secondResult.fileId).toBe(upload.uploadId)
    expect(saveA).toHaveBeenCalledWith(expect.objectContaining({ id: upload.uploadId }))
    expect(saveB).toHaveBeenCalledWith(expect.objectContaining({ id: upload.uploadId }))
    await expect(second.open(secondResult.filePath)).resolves.toBeTruthy()
  })

  it('does not move the final file back when its completion lock was taken over', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zy-file-store-'))
    const first = createFileStore({ dir, maxBytes: 100, reserveBytes: 0, completeWaitMs: 1000, completePollMs: 5 })
    const second = createFileStore({ dir, maxBytes: 100, reserveBytes: 0, completeWaitMs: 1000, completePollMs: 5 })
    await Promise.all([waitReady(first), waitReady(second)])
    const upload = await first.start(owner, 'takeover-failure.bin', 3)
    await first.chunk(upload.uploadId, owner, 0, Readable.from(Buffer.from('abc')), 3)
    let releaseA, calledA
    const saveA = vi.fn(info => { calledA = info; return new Promise((_, reject) => { releaseA = () => reject(new Error('database failed')) }) })
    const firstResult = first.complete(upload.uploadId, owner, saveA)
    for (let i = 0; i < 100 && !calledA; i++) await new Promise(resolve => setTimeout(resolve, 2))
    const lock = join(dir, 'uploads', `${upload.uploadId}.completing`)
    await utimes(lock, new Date(Date.now() - 61_000), new Date(Date.now() - 61_000))
    const secondDone = await second.complete(upload.uploadId, owner, info => ({ fileId: info.id, fileName: info.name, fileSize: info.size, filePath: info.filePath }))
    releaseA()
    await expect(firstResult).rejects.toThrow('database failed')
    await expect(second.open(secondDone.filePath)).resolves.toBeTruthy()
  })

  it('keeps the final file after save failure and completes it on retry', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zy-file-store-')), store = createFileStore({ dir, maxBytes: 100, reserveBytes: 0 })
    await waitReady(store)
    const upload = await store.start(owner, 'retry.bin', 3)
    await store.chunk(upload.uploadId, owner, 0, Readable.from(Buffer.from('abc')), 3)
    const final = join(dir, 'files', upload.uploadId.slice(0, 2), upload.uploadId)
    await expect(store.complete(upload.uploadId, owner, () => { throw new Error('database failed') })).rejects.toThrow('database failed')
    await expect(stat(final)).resolves.toMatchObject({ size: 3 })
    await expect(stat(join(dir, 'uploads', `${upload.uploadId}.part`))).rejects.toThrow()
    expect((await store.status(upload.uploadId, owner)).offset).toBe(3)
    const save = vi.fn(info => ({ fileId: info.id, fileName: info.name, fileSize: info.size, filePath: info.filePath }))
    const done = await store.complete(upload.uploadId, owner, save)
    expect(done.fileId).toBe(upload.uploadId)
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ id: upload.uploadId }))
  })

  it('completes concurrently from the final file without relying on the lock', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zy-file-store-'))
    const first = createFileStore({ dir, maxBytes: 100, reserveBytes: 0, completeLockMs: -1, completeWaitMs: 100, completePollMs: 2 })
    const second = createFileStore({ dir, maxBytes: 100, reserveBytes: 0, completeLockMs: -1, completeWaitMs: 100, completePollMs: 2 })
    await Promise.all([waitReady(first), waitReady(second)])
    // Many rounds: a record read while the other instance rewrites it showed up only now and then on CI.
    for (let round = 0; round < 25; round++) {
      const upload = await first.start(owner, `concurrent-${round}.bin`, 3)
      await first.chunk(upload.uploadId, owner, 0, Readable.from(Buffer.from('abc')), 3)
      const save = vi.fn(info => ({ fileId: info.id, fileName: info.name, fileSize: info.size, filePath: info.filePath }))
      const [one, two] = await Promise.all([first.complete(upload.uploadId, owner, save), second.complete(upload.uploadId, owner, save)])
      expect(one.fileId).toBe(upload.uploadId)
      expect(two).toEqual(one)
      expect(await readFile(join(dir, one.filePath))).toEqual(Buffer.from('abc'))
      await expect(stat(join(dir, 'uploads', `${upload.uploadId}.part`))).rejects.toThrow()
    }
    expect((await readdir(join(dir, 'uploads'))).filter(name => name.includes('.tmp-'))).toEqual([])
  })

  it('keeps a stored final file when sweeping an expired incomplete upload', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zy-file-store-')), store = createFileStore({ dir, maxBytes: 100, reserveBytes: 0 })
    await waitReady(store)
    const upload = await store.start(owner, 'expired.bin', 3)
    await store.chunk(upload.uploadId, owner, 0, Readable.from(Buffer.from('abc')), 3)
    const part = join(dir, 'uploads', `${upload.uploadId}.part`), final = join(dir, 'files', upload.uploadId.slice(0, 2), upload.uploadId), meta = join(dir, 'uploads', `${upload.uploadId}.json`)
    await mkdir(join(dir, 'files', upload.uploadId.slice(0, 2)), { recursive: true })
    await (await import('node:fs/promises')).rename(part, final)
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000)
    await utimes(meta, old, old)
    expect(await store.sweep()).toBe(1)
    await expect(stat(meta)).rejects.toThrow()
    await expect(stat(final)).resolves.toMatchObject({ size: 3 })
  })

  it('validates the completed file hash and preserves idempotent done results', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zy-file-store-')), store = createFileStore({ dir, maxBytes: 100, reserveBytes: 0 })
    await waitReady(store)
    const save = vi.fn(info => ({ fileId: info.id, fileName: info.name, fileSize: info.size, filePath: info.filePath }))
    const upload = await store.start(owner, 'hash.bin', 3)
    await store.chunk(upload.uploadId, owner, 0, Readable.from(Buffer.from('abc')), 3)
    const digest = createHash('sha256').update('abc').digest('hex')
    const done = await store.complete(upload.uploadId, owner, save, { sha256: digest })
    expect(done.fileId).toBe(upload.uploadId)
    await expect(store.complete(upload.uploadId, owner, save, { sha256: '0'.repeat(64) })).resolves.toEqual(done)

    const broken = await store.start(owner, 'broken.bin', 3)
    await store.chunk(broken.uploadId, owner, 0, Readable.from(Buffer.from('abc')), 3)
    await expect(store.complete(broken.uploadId, owner, save, { sha256: '0'.repeat(64) })).rejects.toMatchObject({ statusCode: 422 })
    await expect(stat(join(dir, 'files', broken.uploadId.slice(0, 2), broken.uploadId))).rejects.toThrow()
    await expect(stat(join(dir, 'uploads', `${broken.uploadId}.part`))).rejects.toThrow()
    await expect(stat(join(dir, 'uploads', `${broken.uploadId}.json`))).rejects.toThrow()

    // Already at its final place, where another instance may have recorded it: a wrong checksum is refused and the file stays.
    const moved = await store.start(owner, 'moved.bin', 3)
    await store.chunk(moved.uploadId, owner, 0, Readable.from(Buffer.from('abc')), 3)
    const finalPath = join(dir, 'files', moved.uploadId.slice(0, 2), moved.uploadId)
    await fsp.mkdir(join(dir, 'files', moved.uploadId.slice(0, 2)), { recursive: true })
    await fsp.rename(join(dir, 'uploads', `${moved.uploadId}.part`), finalPath)
    await expect(store.complete(moved.uploadId, owner, save, { sha256: '0'.repeat(64) })).rejects.toMatchObject({ statusCode: 422 })
    expect((await stat(finalPath)).size).toBe(3)
    await expect(store.complete(moved.uploadId, owner, save, { sha256: digest })).resolves.toMatchObject({ fileId: moved.uploadId })
  })

  it('waits on a fresh completion lock and ignores stale locks', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zy-file-store-'))
    const store = createFileStore({ dir, maxBytes: 100, reserveBytes: 0, completeWaitMs: 10, completePollMs: 2 })
    await waitReady(store)
    const upload = await store.start(owner, 'locked.bin', 1)
    await store.chunk(upload.uploadId, owner, 0, Readable.from(Buffer.from('x')), 1)
    const lock = join(dir, 'uploads', `${upload.uploadId}.completing`); await writeFile(lock, 'now')
    await expect(store.abort(upload.uploadId, owner)).resolves.toEqual({ aborted: true })
    expect((await store.status(upload.uploadId, owner)).offset).toBe(1)
    await expect(store.complete(upload.uploadId, owner, () => ({ fileId: 'h'.repeat(32), fileName: 'locked.bin', fileSize: 1 }))).rejects.toMatchObject({ statusCode: 409, offset: 1 })
    await utimes(lock, new Date(Date.now() - 61_000), new Date(Date.now() - 61_000))
    await expect(store.complete(upload.uploadId, owner, info => ({ fileId: 'h'.repeat(32), fileName: info.name, fileSize: info.size, filePath: info.filePath }))).resolves.toMatchObject({ fileSize: 1 })
  })

  it('sends stored files with single and suffix ranges', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zy-file-store-')), path = join(dir, 'file')
    await writeFile(path, '0123456789')
    const makeRes = () => { const chunks = []; const res = new Writable({ write(c, _e, cb) { chunks.push(Buffer.from(c)); cb() } }); const end = res.end.bind(res); res.headers = {}; res.set = value => { Object.assign(res.headers, typeof value === 'string' ? {} : value); return res }; res.status = code => { res.statusCode = code; return res }; res.end = (...args) => { res.ended = true; return end(...args) }; res.send = body => { chunks.push(Buffer.from(body)); res.end(); return res }; res.body = () => Buffer.concat(chunks).toString(); return res }
    const req = { headers: { range: 'bytes=-5' }, on: () => {} }, res = makeRes()
    await sendStoredFile(req, res, { path, size: 10, name: 'file', mime: 'text/plain' })
    expect(res.statusCode).toBe(206); expect(res.headers['Content-Range']).toBe('bytes 5-9/10'); expect(res.body()).toBe('56789')
  })

  it('serves ranges over HTTP and keeps serving after a client disconnects', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zy-file-store-')), path = join(dir, 'file')
    await writeFile(path, '0123456789abcdefghij')
    const total = 20
    const app = express()
    app.get('/file', async (req, res) => {
      // As the routes call it: the whole file's length is among the headers they hand over.
      const size = (await stat(path)).size
      try { await sendStoredFile(req, res, { path, size, name: 'file', mime: 'text/plain' }, { 'Content-Type': 'text/plain', 'Content-Length': String(size) }) }
      catch (error) { if (!res.headersSent) res.status(error.statusCode || 500).json({ error: error.message }); else res.destroy(error) }
    })
    app.get('/buffer', async (req, res) => {
      await sendStoredFile(req, res, { buffer: Buffer.from('buffer'), size: 6, name: 'buffer', mime: 'text/plain' }, { 'Content-Type': 'text/plain', 'Content-Disposition': 'attachment' })
    })
    const server = app.listen(0, '127.0.0.1')
    await new Promise(resolve => server.once('listening', resolve))
    const base = `http://127.0.0.1:${server.address().port}`
    try {
      const read = async range => {
        const response = await fetch(`${base}/file`, range ? { headers: { Range: range } } : {})
        return { response, body: await response.text() }
      }
      let result = await read()
      expect(result.response.status).toBe(200)
      expect(result.response.headers.get('accept-ranges')).toBe('bytes')
      expect(result.response.headers.get('content-length')).toBe(String(total))
      expect(result.body).toBe('0123456789abcdefghij')
      result = await read('bytes=0-9')
      expect(result.response.status).toBe(206)
      expect(result.response.headers.get('content-range')).toBe('bytes 0-9/20')
      expect(result.body).toBe('0123456789')
      result = await read('bytes=10-')
      expect(result.response.status).toBe(206)
      expect(result.response.headers.get('content-range')).toBe('bytes 10-19/20')
      expect(result.body).toBe('abcdefghij')
      result = await read('bytes=-5')
      expect(result.response.status).toBe(206)
      expect(result.body).toBe('fghij')
      result = await read('bytes=0-1,4-5')
      expect(result.response.status).toBe(200)
      expect(result.body).toBe('0123456789abcdefghij')
      result = await read('bytes=50-60')
      expect(result.response.status).toBe(416)
      expect(result.response.headers.get('content-range')).toBe('bytes */20')
      expect(result.response.headers.get('content-length')).toBe('0')
      expect(result.body).toBe('')

      const buffer = await fetch(`${base}/buffer`)
      expect(buffer.status).toBe(200)
      expect(buffer.headers.get('content-type')).toMatch(/^text\/plain/)
      expect(buffer.headers.get('content-disposition')).toBe('attachment')
      expect(await buffer.text()).toBe('buffer')

      const unhandled = []
      const onUnhandled = reason => unhandled.push(reason)
      process.on('unhandledRejection', onUnhandled)
      try {
        await writeFile(path, Buffer.alloc(4 * 1024 * 1024, 65))
        await new Promise((resolve, reject) => {
          const request = httpRequest(`${base}/file`, response => {
            response.once('data', () => { request.destroy(); resolve() })
            response.on('error', () => {})
          })
          request.on('error', () => {})
          request.end()
        })
        await new Promise(resolve => setTimeout(resolve, 50))
        expect(unhandled).toEqual([])
        const next = await fetch(`${base}/file`)
        expect(next.status).toBe(200)
        expect((await next.arrayBuffer()).byteLength).toBe(4 * 1024 * 1024)
      } finally { process.removeListener('unhandledRejection', onUnhandled) }
    } finally { await new Promise(resolve => server.close(resolve)) }
  })

  it('copies completed files to a mirror and reports skipped when no mirror is configured', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zy-file-store-'))
    const store = createFileStore({ dir, maxBytes: 100, reserveBytes: 0 })
    await waitReady(store)
    expect((await store.syncMirror()).skipped).toBe(true)
    const mirror = await mkdtemp(join(tmpdir(), 'zy-file-mirror-'))
    const mirrored = createFileStore({ dir, mirrorDir: mirror, mirrorSameDeviceOk: true, maxBytes: 100, reserveBytes: 0, chunkBytes: 16 })
    await waitReady(mirrored)
    const upload = await mirrored.start(owner, 'mirror.txt', 5)
    await mirrored.chunk(upload.uploadId, owner, 0, Readable.from(Buffer.from('hello')), 5)
    const done = await mirrored.complete(upload.uploadId, owner, info => ({ fileId: 'd'.repeat(32), fileName: info.name, fileSize: info.size, filePath: info.filePath }))
    await mirrored.mirrorIdle()
    expect(await readFile(join(mirror, done.filePath))).toEqual(Buffer.from('hello'))
  })

  it('keeps the primary upload successful when the mirror is unavailable and logs same-device only once', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zy-file-store-')), missing = join(dir, 'missing-mirror')
    const unavailable = createFileStore({ dir, mirrorDir: missing, maxBytes: 100, reserveBytes: 0 })
    await waitReady(unavailable)
    const upload = await unavailable.start(owner, 'primary.txt', 3)
    await unavailable.chunk(upload.uploadId, owner, 0, Readable.from(Buffer.from('abc')), 3)
    const done = await unavailable.complete(upload.uploadId, owner, info => ({ fileId: 'e'.repeat(32), fileName: info.name, fileSize: info.size, filePath: info.filePath }))
    await unavailable.mirrorIdle()
    await expect(unavailable.open(done.filePath)).resolves.toBeTruthy()

    const mirror = await mkdtemp(join(tmpdir(), 'zy-file-mirror-')), errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const same = createFileStore({ dir, mirrorDir: mirror, maxBytes: 100, reserveBytes: 0, chunkBytes: 16 })
      await waitReady(same)
      await same.syncMirror()
      await same.syncMirror()
      expect(errors.mock.calls.filter(([message]) => String(message).includes('same filesystem'))).toHaveLength(1)
    } finally { errors.mockRestore() }
  })

  it('fills a mirror in bounded batches, replaces wrong sizes, and reads from it after primary removal', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zy-file-store-')), mirror = await mkdtemp(join(tmpdir(), 'zy-file-mirror-'))
    const store = createFileStore({ dir, mirrorDir: mirror, mirrorSameDeviceOk: true, maxBytes: 100, reserveBytes: 0 })
    await waitReady(store)
    await mkdir(join(dir, 'files', 'aa'), { recursive: true })
    await writeFile(join(dir, 'files', 'aa', 'one'), 'one')
    await writeFile(join(dir, 'files', 'aa', 'two'), 'two')
    await writeFile(join(dir, 'files', 'aa', 'three'), 'three')
    await writeFile(join(dir, 'files', 'aa', 'stale.tmp-abc'), 'temporary')
    await mkdir(join(mirror, 'files', 'aa'), { recursive: true })
    await writeFile(join(mirror, 'files', 'aa', 'two'), 'x')
    const first = await store.syncMirror({ maxFiles: 1 })
    expect(first).toMatchObject({ copied: 1, pending: 2, failed: 0, skipped: false })
    const second = await store.syncMirror({ maxFiles: 1 })
    const third = await store.syncMirror({ maxFiles: 1 })
    const fourth = await store.syncMirror({ maxFiles: 1 })
    expect(second).toMatchObject({ copied: 1, pending: 1, failed: 0, skipped: false })
    expect(third).toMatchObject({ copied: 1, pending: 0, failed: 0, skipped: false })
    expect(fourth).toMatchObject({ copied: 0, pending: 0, failed: 0, skipped: false })
    expect(await readFile(join(mirror, 'files', 'aa', 'two'))).toEqual(Buffer.from('two'))
    const names = await readdir(join(mirror, 'files', 'aa'))
    expect(names.some(name => name.includes('.tmp-'))).toBe(false)
    const opened = await store.open('files/aa/one')
    await rm(join(dir, 'files', 'aa', 'one'))
    expect(await readFile((await store.open('files/aa/one')).path)).toEqual(Buffer.from('one'))
    await store.remove('files/aa/two')
    await expect(stat(join(dir, 'files', 'aa', 'two'))).rejects.toThrow()
    await expect(stat(join(mirror, 'files', 'aa', 'two'))).rejects.toThrow()
    expect(opened.path).toContain('files')
  })
})
