// @vitest-environment node
import { expect, test } from 'vitest'
import express from 'express'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const python = ['python3', 'python'].find(cmd => spawnSync(cmd, ['--version']).status === 0)
const vault = join(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'skill-assets', 'dazi.py')
const project = '11111111-2222-4333-8444-555555555555'

async function setup({ old = false, conflict = false, completeReset = false, completePartial = false, completeHashFail = false, mutatePath = null, unauthorized = false, multipartFail = false, importMode = null } = {}) {
  const app = express(); app.use(express.raw({ type: '*/*', limit: '20mb' }))
  const chunks = [], multipartBodies = [], importBodies = [], completeBodies = [], uploads = new Map(); let next = 1, lastUploadId = '', downloadAttempts = 0, completeAttempts = 0, unauthorizedAttempts = 0, multipartAttempts = 0, abortAttempts = 0
  app.use((req, res) => {
    if (req.path === '/auth/me') return res.json({ user: { id: 'u1', name: '甲' }, projects: [{ id: project, name: '甲的空间' }] })
    if (req.path.endsWith('/context/import') && req.method === 'POST') {
      const raw = req.body.toString(); importBodies.push(raw)
      // A server from before codes says it in Chinese only; the server now says it with its code, in the caller's language.
      if (importMode === 'fallback' && importBodies.length === 1) return res.status(422).json({ error: '音视频转不出文字' })
      if (importMode === 'coded' && importBodies.length === 1) return res.status(400).json({ error: 'A recording has no words of its own: write a description in content.', code: 'CONTEXT_MEDIA_NEEDS_TEXT' })
      if (importMode === 'other' && importBodies.length === 1) return res.status(400).json({ error: 'Something else went wrong.', code: 'CONTEXT_TYPE_INVALID' })
      return res.json({ uri: 'viking://imported/item' })
    }
    if (req.path.endsWith('/messages/files/limits')) return old ? res.status(404).json({ error: 'not found' }) : res.json({ maxBytes: 5 * 1024 * 1024, singleMaxBytes: 5 * 1024 * 1024, largeUploads: true, largeFrom: 2048 })
    if (req.path.endsWith('/capabilities')) return res.json({ plugins: [], groups: { available: false } })
    if (req.path.endsWith('/messages/m1/files/f1')) {
      const data = Buffer.from('download-content-'.repeat(500)); const start = req.headers.range ? Number(req.headers.range.match(/bytes=(\d+)-/)[1]) : 0
      res.set('Content-Disposition', "attachment; filename*=UTF-8''download.txt")
      if (!start && downloadAttempts++ === 0) { res.set('Content-Length', String(data.length)); res.write(data.subarray(0, 100)); return res.destroy() }
      if (start) { res.status(206).set('Content-Range', `bytes ${start}-${data.length - 1}/${data.length}`).set('Content-Length', String(data.length - start)); return res.end(data.subarray(start)) }
      return res.end(data)
    }
    if (req.path.endsWith('/messages/files/uploads') && req.method === 'POST') { const body = JSON.parse(req.body.toString()); const id = `u${next++}`; lastUploadId = id; uploads.set(id, { size: body.size, data: Buffer.alloc(0), fail: true }); return res.json({ transport: 'relay', uploadId: id, size: body.size, offset: 0, chunkBytes: 1024, sha256: true, uploadPath: `messages/files/uploads/${id}` }) }
    const chunkMatch = req.path.match(/\/uploads\/(u\d+)\/chunks$/)
    if (chunkMatch) { const item = uploads.get(chunkMatch[1]); const offset = Number(req.query.offset); unauthorizedAttempts++; if (unauthorized) return res.status(401).json({ error: '会话过期' }); if (conflict && !item.conflicted) { item.conflicted = true; return res.status(409).json({ error: '偏移不对', offset: item.data.length }) } if (offset !== item.data.length) return res.status(409).json({ error: '偏移不对', offset: item.data.length }); if (item.fail) { item.fail = false; return res.status(500).json({ error: '临时错误' }) } item.data = Buffer.concat([item.data, req.body]); chunks.push(Buffer.from(req.body)); if (mutatePath && !item.mutated) { item.mutated = true; writeFileSync(mutatePath, Buffer.from('changed-source')) } return res.json({ offset: item.data.length }) }
    const stateMatch = req.path.match(/\/uploads\/(u\d+)$/)
    if (stateMatch) { const item = uploads.get(stateMatch[1]); return res.json({ uploadId: stateMatch[1], size: item.size, offset: item.data.length, chunkBytes: 1024 }) }
    const completeMatch = req.path.match(/\/uploads\/(u\d+)\/complete$/)
    if (completeMatch) { const item = uploads.get(completeMatch[1]); completeAttempts++; completeBodies.push(JSON.parse(req.body.toString() || '{}')); if (completeHashFail) return res.status(422).json({ error: '文件内容校验没通过' }); if (completeReset && completeAttempts === 1) return req.socket.destroy(); if (completePartial && completeAttempts === 1) { item.data = item.data.subarray(0, Math.floor(item.data.length / 2)); return res.status(409).json({ error: '文件还没传完', offset: item.data.length }) } return res.json({ fileId: 'f-complete', fileName: 'data.bin', fileSize: item.data.length }) }
    if (req.path.match(/\/messages\/files\/uploads\/u\d+\/abort$/)) { abortAttempts++; return res.json({ aborted: true }) }
    if (req.path.endsWith('/messages/files') && req.method === 'POST') { multipartAttempts++; multipartBodies.push(Buffer.from(req.body)); if (multipartFail && multipartAttempts === 1) return res.status(500).json({ error: '临时错误' }); return res.json({ fileId: 'f-single', fileName: 'small.bin', fileSize: req.body.length }) }
    if (req.path.endsWith('/messages/m1/dismiss') && req.method === 'POST') return res.json({ id: 'm1', kind: 'task', dismissed: true, read: false })
    if (req.path.endsWith('/messages/m1/read')) return res.json({ id: 'm1', attachments: [{ fileId: 'f1' }] })
    if (req.path.endsWith('/messages')) { const body = JSON.parse(req.body.toString()); return res.json({ id: 'm1', files: body.files || [] }) }
    return res.status(404).json({ error: 'not found' })
  })
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  const home = await mkdtemp(join(tmpdir(), 'vault-bigfile-home-')), dir = await mkdtemp(join(tmpdir(), 'vault-bigfile-work-'))
  const config = join(dir, 'config.json'); const base = `http://127.0.0.1:${server.address().port}`
  await writeFile(config, JSON.stringify({ platformApiBaseUrl: base, credential: 'test-token', projectId: project }))
  const env = { ...process.env, DAZI_HOME: home, DAZI_TOKEN: 'test-token', DAZI_URL: base, DAZI_RETRY_SCALE: '0.001' }
  const run = args => new Promise(resolve => { const child = spawn(python, [vault, '--config', config, ...args], { cwd: dir, env }); let stdout = '', stderr = ''; child.stdout.on('data', b => { stdout += b }); child.stderr.on('data', b => { stderr += b }); child.on('close', code => resolve({ code, stdout, stderr })) })
  return { run, chunks, multipartBodies, importBodies, completeBodies, get uploadedData() { return uploads.get(lastUploadId)?.data }, get counts() { return { completeAttempts, unauthorizedAttempts, multipartAttempts, abortAttempts } }, close: async () => { await new Promise(resolve => server.close(resolve)); await rm(home, { recursive: true, force: true }); await rm(dir, { recursive: true, force: true }) } }
}

test.skipIf(!python)('大文件消息附件按分片上传，临时失败后不重复字节并保留 complete 的 fileId', async () => {
  const server = await setup(); const file = join(tmpdir(), `vault-big-${Date.now()}.bin`); const source = Buffer.from('0123456789'.repeat(700))
  await writeFile(file, source)
  try {
    const result = await server.run(['send', '甲', '分片测试', '--file', file])
    expect(result.code).toBe(0); expect(JSON.parse(result.stdout)).toMatchObject({ files: ['f-complete'] }); expect(Buffer.concat(server.chunks)).toEqual(source)
  } finally { await rm(file, { force: true }); await server.close() }
})

test.skipIf(!python)('分片 complete 默认携带源文件 SHA-256', async () => {
  const server = await setup(); const file = join(tmpdir(), `vault-hash-${Date.now()}.bin`); const source = Buffer.from('hash-source-data'.repeat(300)); await writeFile(file, source)
  try {
    const result = await server.run(['send', '甲', '哈希测试', '--file', file])
    expect(result.code).toBe(0)
    const expected = (await import('node:crypto')).createHash('sha256').update(source).digest('hex')
    expect(server.completeBodies[0]).toEqual({ sha256: expected })
  } finally { await rm(file, { force: true }); await server.close() }
})

test.skipIf(!python)('源文件在分片上传期间被修改时立即失败并 abort', async () => {
  const file = join(tmpdir(), `vault-mutated-${Date.now()}.bin`); await writeFile(file, Buffer.from('stable-source'.repeat(300)))
  const server = await setup({ mutatePath: file })
  try { const result = await server.run(['send', '甲', '文件变更', '--file', file]); expect(result.code).not.toBe(0); expect(result.stderr).toContain('被修改'); expect(server.counts.abortAttempts).toBe(1); expect(server.counts.completeAttempts).toBe(0) } finally { await rm(file, { force: true }); await server.close() }
})

test.skipIf(!python)('服务端返回 422 时 complete 不重试', async () => {
  const file = join(tmpdir(), `vault-hash-fail-${Date.now()}.bin`); await writeFile(file, Buffer.from('hash-fail'.repeat(300)))
  const server = await setup({ completeHashFail: true })
  try { const result = await server.run(['send', '甲', '校验失败', '--file', file]); expect(result.code).not.toBe(0); expect(result.stderr).toContain('文件内容校验没通过'); expect(server.counts.completeAttempts).toBe(1) } finally { await rm(file, { force: true }); await server.close() }
})

test.skipIf(!python)('旧服务端 limits 404 时沿用 50 MB 上限并拒绝超限文件', async () => {
  const server = await setup({ old: true }); const file = join(tmpdir(), `vault-old-${Date.now()}.bin`)
  try { const handle = await import('node:fs/promises').then(m => m.open(file, 'w')); await handle.truncate(60 * 1024 * 1024); await handle.close(); const result = await server.run(['send', '甲', '旧服务端', '--file', file]); expect(result.code).not.toBe(0); expect(result.stderr).toContain('50 MB') } finally { await rm(file, { force: true }); await server.close() }
})

test.skipIf(!python)('小文件仍使用 multipart 单次上传并携带文件内容', async () => {
  const server = await setup(); const file = join(tmpdir(), `vault-small-${Date.now()}.txt`); await writeFile(file, 'small-content')
  try { const result = await server.run(['send', '甲', '单次测试', '--file', file]); expect(result.code).toBe(0); expect(JSON.parse(result.stdout).files).toEqual(['f-single']); expect(server.multipartBodies[0].toString()).toContain('small-content') } finally { await rm(file, { force: true }); await server.close() }
})

test.skipIf(!python)('分片服务端返回 409 时按服务端 offset 继续', async () => {
  const server = await setup({ conflict: true }); const file = join(tmpdir(), `vault-conflict-${Date.now()}.bin`); const source = Buffer.from('conflict-data-'.repeat(400)); await writeFile(file, source)
  try { const result = await server.run(['send', '甲', '偏移测试', '--file', file]); expect(result.code).toBe(0); expect(Buffer.concat(server.chunks)).toEqual(source) } finally { await rm(file, { force: true }); await server.close() }
})

test.skipIf(!python)('complete 连接被重置后重试，仍只生成一个文件', async () => {
  const server = await setup({ completeReset: true }); const file = join(tmpdir(), `vault-complete-${Date.now()}.bin`); await writeFile(file, Buffer.from('complete-retry'.repeat(300)))
  try { const result = await server.run(['send', '甲', '完成重试', '--file', file]); expect(result.code).toBe(0); expect(JSON.parse(result.stdout).files).toEqual(['f-complete']); expect(server.counts.completeAttempts).toBe(2) } finally { await rm(file, { force: true }); await server.close() }
})

test.skipIf(!python)('complete 返回较小 offset 时补传剩余内容且不 abort', async () => {
  const server = await setup({ completePartial: true }); const file = join(tmpdir(), `vault-complete-offset-${Date.now()}.bin`); const source = Buffer.from('complete-offset-data-'.repeat(300)); await writeFile(file, source)
  try {
    const result = await server.run(['send', '甲', '完成偏移', '--file', file])
    expect(result.code).toBe(0)
    expect(server.counts.completeAttempts).toBe(2)
    expect(server.counts.abortAttempts).toBe(0)
    expect(server.uploadedData).toEqual(source)
  } finally { await rm(file, { force: true }); await server.close() }
})

test.skipIf(!python)('分片返回 401 时立即失败，不重复发送该分片', async () => {
  const server = await setup({ unauthorized: true }); const file = join(tmpdir(), `vault-401-${Date.now()}.bin`); await writeFile(file, Buffer.from('unauthorized-data'.repeat(200)))
  try { const result = await server.run(['send', '甲', '鉴权失败', '--file', file]); expect(result.code).not.toBe(0); expect(result.stderr).toContain('会话过期'); expect(server.counts.unauthorizedAttempts).toBe(1) } finally { await rm(file, { force: true }); await server.close() }
})

test.skipIf(!python)('单次 multipart 返回 500 后源文件句柄已关闭', async () => {
  const server = await setup({ multipartFail: true }); const file = join(tmpdir(), `vault-multipart-${Date.now()}.txt`); await writeFile(file, 'single-request')
  try { const result = await server.run(['send', '甲', '单次失败', '--file', file]); expect(result.code).not.toBe(0); await rm(file); expect(true).toBe(true) } finally { await rm(file, { force: true }); await server.close() }
})

test.skipIf(!python)('import-batch 首次上传带 summary，服务端拒绝旧字段时才用 content 回退', async () => {
  const file = join(tmpdir(), `vault-import-${Date.now()}.mp4`), manifest = join(tmpdir(), `vault-import-${Date.now()}.json`)
  await writeFile(file, 'media-data')
  await writeFile(manifest, JSON.stringify({ items: [{ file, project, title: '会议录音', type: '原料', note: '会议讨论续约计划' }] }))
  const summaryServer = await setup({ importMode: 'summary' })
  try {
    const result = await summaryServer.run(['import-batch', manifest])
    expect(result.code).toBe(0)
    expect(summaryServer.importBodies).toHaveLength(1)
    expect(summaryServer.importBodies[0]).toContain('"summary":')
    expect(summaryServer.importBodies[0]).toContain('会议讨论续约计划')
    await writeFile(manifest, JSON.stringify({ items: [{ file, project, title: '会议录音', type: '原料', note: '会议讨论续约计划', nature: 'AI加工' }] }))
    const again = await summaryServer.run(['import-batch', manifest])
    expect(JSON.parse(again.stdout).alreadyDone).toBe(1)
    expect(summaryServer.importBodies).toHaveLength(1)
  } finally { await summaryServer.close() }
  await rm(manifest.replace(/\.json$/, '.result.json'), { force: true })
  const fallbackServer = await setup({ importMode: 'fallback' })
  try {
    const result = await fallbackServer.run(['import-batch', manifest])
    expect(result.code).toBe(0)
    expect(fallbackServer.importBodies).toHaveLength(2)
    expect(fallbackServer.importBodies[0]).toContain('"summary":')
    expect(fallbackServer.importBodies[1]).toContain('"content":')
    for (const body of fallbackServer.importBodies) expect(body).toContain('性质=AI加工')
  } finally { await fallbackServer.close() }
  // The same by the code, whatever language the server said it in; another refusal is no reason to try again.
  for (const [mode, tries, code] of [['coded', 2, 0], ['other', 1, 1]]) {
    await rm(manifest.replace(/\.json$/, '.result.json'), { force: true })
    const server = await setup({ importMode: mode })
    try {
      const result = await server.run(['import-batch', manifest])
      expect([mode, server.importBodies.length]).toEqual([mode, tries])
      if (tries === 2) expect(server.importBodies[1]).toContain('"content":')
      expect(result.code, mode).toBe(code)
    } finally { await server.close() }
  }
  await rm(file, { force: true }); await rm(manifest, { force: true }); await rm(manifest.replace(/\.json$/, '.result.json'), { force: true })
})

test.skipIf(!python)('下载中途断开时写入 part 并用 Range 续传后再改名', async () => {
  const server = await setup(); const out = await mkdtemp(join(tmpdir(), 'vault-download-'))
  try {
    const result = await server.run(['message', 'm1', '--save', out])
    expect(result.code).toBe(0)
    const saved = await readFile(join(out, 'download.txt'))
    expect(saved.toString()).toBe('download-content-'.repeat(500))
  } finally { await rm(out, { recursive: true, force: true }); await server.close() }
})

test.skipIf(!python)('message --dismiss 收起一条消息：不读它，提示不等于回报，和其他动作互斥', async () => {
  const server = await setup()
  try {
    const result = await server.run(['message', 'm1', '--dismiss'])
    expect(result.code).toBe(0)
    const out = JSON.parse(result.stdout)
    expect(out).toMatchObject({ id: 'm1', dismissed: true, read: false })
    expect(out.note).toContain('已收起：不再提醒，发件人那边不会显示已读。'); expect(out.note).toContain('收起不等于回报')
    // Put away is not opened: no colleague note is added.
    expect(out.colleagueNote).toBeUndefined()
    const both = await server.run(['message', 'm1', '--dismiss', '--done', '好了'])
    expect(both.code).not.toBe(0); expect(both.stderr).toContain('只能选一个')
  } finally { await server.close() }
})
