import { afterEach, expect, test, vi } from 'vitest'
import { callOpenViking, createOpenVikingError, addMarkdownResource } from '../server/openviking.mjs'
import { errorMessage } from '../server/i18n/index.mjs'

const config = { openvikingUrl: 'https://ov.example', userApiKey: 'test-secret' }
// What an OpenViking error says to someone reading Chinese (docs/i18n.md): its words in that language.
const inChinese = error => errorMessage(error, 'zh-CN')
const reply = (status, result = { uri: 'viking://resources/test' }) => new Response(JSON.stringify({ status: 'ok', result }), { status })
afterEach(() => vi.unstubAllGlobals())

test('retries transient GET failures, preserving the successful result', async () => {
  const fetcher = vi.fn().mockRejectedValueOnce(new TypeError('fetch failed'))
    .mockResolvedValueOnce(reply(503)).mockResolvedValueOnce(reply(200))
  vi.stubGlobal('fetch', fetcher)
  await expect(callOpenViking(config, 'stat', { uri: 'viking://resources/test' })).resolves.toEqual({ uri: 'viking://resources/test' })
  expect(fetcher).toHaveBeenCalledTimes(3)
})

test('bounds retry attempts and preserves HTTP status even with a remote error body', async () => {
  const fetcher = vi.fn(async () => new Response('upstream unavailable test-secret', { status: 502 }))
  vi.stubGlobal('fetch', fetcher)
  const error = await callOpenViking(config, 'read', { uri: 'viking://resources/test' }).catch(e => e)
  expect(fetcher).toHaveBeenCalledTimes(3)
  expect(error.message).toContain('HTTP 502')
  expect(error.message).not.toContain('test-secret')
})

test.each([401, 403, 404])('does not retry HTTP %s or confuse permissions with missing resources', async status => {
  const fetcher = vi.fn(async () => new Response('not found', { status }))
  vi.stubGlobal('fetch', fetcher)
  const error = await callOpenViking(config, 'stat', { uri: 'viking://resources/test' }).catch(e => e)
  expect(fetcher).toHaveBeenCalledTimes(1)
  expect(error.message).toContain(status === 404 ? 'RESOURCE_NOT_FOUND' : status === 401 ? 'API Key' : 'HTTP 403')
})

test('keeps a single overall timeout budget rather than restarting it for retries', async () => {
  const fetcher = vi.fn((_url, { signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  }))
  vi.stubGlobal('fetch', fetcher)
  const started = Date.now()
  const error = await callOpenViking(config, 'stat', { uri: 'viking://resources/test' }, { timeoutMs: 40 }).catch(e => e)
  expect(error).toMatchObject({ code: 'OV_TIMEOUT', openvikingError: true, retryable: true })
  expect(inChinese(error)).toContain('超时')
  expect(Date.now() - started).toBeLessThan(500)
  expect(fetcher).toHaveBeenCalledTimes(1)
})

test('also handles dropped response bodies as transient read failures', async () => {
  const fetcher = vi.fn().mockResolvedValueOnce({ ok: true, text: async () => { throw new TypeError('terminated') } }).mockResolvedValueOnce(reply(200))
  vi.stubGlobal('fetch', fetcher)
  await expect(callOpenViking(config, 'read', { uri: 'viking://resources/test' })).resolves.toHaveProperty('uri')
})

test('does not retry a permission failure even if its response body is interrupted', async () => {
  const fetcher = vi.fn(async () => ({ ok: false, status: 403, text: async () => { throw new TypeError('terminated') } }))
  vi.stubGlobal('fetch', fetcher)
  await expect(callOpenViking(config, 'stat', { uri: 'viking://resources/test' })).rejects.toThrow('HTTP 403')
  expect(fetcher).toHaveBeenCalledTimes(1)
})

test('retries an early connection timeout when there is still overall budget', async () => {
  const fetcher = vi.fn().mockRejectedValueOnce(new DOMException('timeout', 'TimeoutError')).mockResolvedValueOnce(reply(200))
  vi.stubGlobal('fetch', fetcher)
  await expect(callOpenViking(config, 'stat', { uri: 'viking://resources/test' }, { timeoutMs: 1000 })).resolves.toHaveProperty('uri')
  expect(fetcher).toHaveBeenCalledTimes(2)
})

test.each(['add', 'rm', 'mv'])('never retries uncertain %s mutations', async action => {
  const fetcher = vi.fn(async () => reply(503))
  vi.stubGlobal('fetch', fetcher)
  await expect(callOpenViking(config, action, { path: 'https://example.test/doc', uri: 'viking://resources/test' })).rejects.toThrow('HTTP 503')
  expect(fetcher).toHaveBeenCalledTimes(1)
})

test('does not repeat Markdown upload after a transport failure', async () => {
  const fetcher = vi.fn().mockRejectedValue(new TypeError('fetch failed'))
  vi.stubGlobal('fetch', fetcher)
  const error = await addMarkdownResource(config, { content: '# title', fileName: 'test.md' }).catch(e => e)
  expect(error).toMatchObject({ code: 'OV_CONNECTION' })
  expect(inChinese(error)).toContain('连接')
  expect(fetcher).toHaveBeenCalledTimes(1)
})

test('tells a model the knowledge base relies on refusing OpenViking apart from our own key being refused', async () => {
  // What OpenViking v0.5.6 answers when the embedding model's provider rejects the key it was configured with.
  const body = { status: 'error', result: null, error: { code: 'UNAUTHENTICATED', message: 'Upstream model authentication failed (HTTP 401): Incorrect API key provided: sk-inval****test.', details: { upstream_status_code: 401, upstream_error_type: 'ModelError' } } }
  const fetcher = vi.fn(async () => new Response(JSON.stringify(body), { status: 401 }))
  vi.stubGlobal('fetch', fetcher)
  const error = await callOpenViking(config, 'stat', { uri: 'viking://resources/test' }).catch(e => e)
  expect(error).toMatchObject({ code: 'OV_MODEL_UNAVAILABLE', statusCode: 503, retryable: false })
  expect(inChinese(error)).toContain('资料库暂不可用')
  expect(inChinese(error)).not.toContain('sk-inval')
  expect(error.message).not.toContain('sk-inval')
  // In English for someone who reads English.
  expect(errorMessage(error, 'en')).toContain("The knowledge base isn't available")
  expect(fetcher).toHaveBeenCalledTimes(1)
  // Our own key refused is still said as such.
  fetcher.mockImplementation(async () => new Response(JSON.stringify({ status: 'error', error: { code: 'UNAUTHENTICATED', message: 'Invalid API key format' } }), { status: 401 }))
  expect(await callOpenViking(config, 'stat', { uri: 'viking://resources/test' }).catch(e => e)).toMatchObject({ code: 'OV_UNAUTHORIZED' })
})

test('classifies timeout and network errors without leaking raw diagnostics', () => {
  expect(inChinese(createOpenVikingError(new DOMException('secret', 'TimeoutError')))).toContain('超时')
  expect(inChinese(createOpenVikingError(new TypeError('fetch failed')))).toContain('连接')
  expect(createOpenVikingError(new DOMException('secret', 'TimeoutError')).message).not.toContain('secret')
  // No HTTP status of their own, as before: the route that meets one decides (the Skill's says "try again").
  expect(createOpenVikingError(new TypeError('fetch failed'))).not.toHaveProperty('statusCode')
  // Not found keeps the message code compares.
  expect(createOpenVikingError(undefined, 404)).toMatchObject({ message: 'RESOURCE_NOT_FOUND', code: 'OV_NOT_FOUND' })
})

test('a Markdown import accepted by OpenViking but cut off while waiting is reported as unconfirmed, with its address', async () => {
  const ok = result => new Response(JSON.stringify({ status: 'ok', result }), { status: 200 })
  const fetcher = vi.fn(async url => {
    const path = new URL(url).pathname
    if (path.endsWith('/temp_upload')) return ok({ temp_file_id: 't1' })
    if (path === '/api/v1/resources') return ok({ task_id: 'task-1', root_uri: 'viking://resources/客户/示例居住/示例居住公寓/沉淀/x' })
    throw new TypeError('fetch failed')
  })
  vi.stubGlobal('fetch', fetcher)
  const error = await addMarkdownResource(config, { content: '# x', fileName: 'x.md', parent: 'viking://resources/客户/示例居住/示例居住公寓/沉淀' }, { pollIntervalMs: 0 }).catch(e => e)
  expect(error).toMatchObject({ code: 'OV_IMPORT_UNCONFIRMED', rootUri: 'viking://resources/客户/示例居住/示例居住公寓/沉淀/x', taskId: 'task-1', retryable: false })
  expect(fetcher.mock.calls.filter(([url]) => new URL(url).pathname === '/api/v1/resources')).toHaveLength(1)
})

// A store whose import task answers `states` in turn (the last one repeats) while the test decides what `stored` says.
const importing = states => {
  let asked = 0
  vi.stubGlobal('fetch', vi.fn(async url => {
    const path = new URL(url).pathname
    if (path.endsWith('/temp_upload')) return reply(200, { temp_file_id: 't1' })
    if (path.endsWith('/resources')) return reply(200, { root_uri: 'viking://resources/p/note', task_id: 'task1' })
    if (path.includes('/tasks/')) return reply(200, states[Math.min(asked++, states.length - 1)])
    throw new Error(`unexpected ${path}`)
  }))
}
const note = { content: '正文', fileName: 'note.md', parent: 'viking://resources/p' }

test('an import with a stored check answers once the entry is there and reports the rest of the task later', async () => {
  importing([{ status: 'running' }, { status: 'running' }, { status: 'running' }, { status: 'running' }, { status: 'completed', result: { extra: 1 } }])
  let checks = 0
  const early = await addMarkdownResource(config, note, { stored: async submitted => submitted.root_uri === 'viking://resources/p/note' && ++checks >= 2, pollIntervalMs: 5 })
  expect(early).toMatchObject({ root_uri: 'viking://resources/p/note', processing: true })
  expect(checks).toBe(2)
  await expect(early.settled).resolves.toMatchObject({ root_uri: 'viking://resources/p/note', extra: 1 })
  // Without a check nothing changes: the answer waits for the task.
  importing([{ status: 'running' }, { status: 'completed', result: { extra: 1 } }])
  const full = await addMarkdownResource(config, note, { pollIntervalMs: 5 })
  expect(full.processing).toBeUndefined()
  expect(full).toMatchObject({ extra: 1 })
})

test('what the task says wins over the stored check: failure, a final address, and the time limit', async () => {
  // The task fails while the check is still being made; the check then saying "there" changes nothing.
  importing([{ status: 'running' }, { status: 'failed', error: 'parse error' }])
  const slow = () => new Promise(resolve => setTimeout(() => resolve(true), 60))
  await expect(addMarkdownResource(config, note, { stored: slow, pollIntervalMs: 5 })).rejects.toMatchObject({ code: 'OV_IMPORT_FAILED' })
  // The task finishes under another address during the check: that address is the answer, not a mark on the first.
  importing([{ status: 'running' }, { status: 'completed', result: { root_uri: 'viking://resources/p/note_1' } }])
  const renamed = await addMarkdownResource(config, note, { stored: slow, pollIntervalMs: 5 })
  expect(renamed.root_uri).toBe('viking://resources/p/note_1')
  expect(renamed.processing).toBeUndefined()
  // Out of time with the entry never seen: the limit still holds.
  importing([{ status: 'running' }])
  await expect(addMarkdownResource(config, note, { stored: async () => false, pollIntervalMs: 5, importTimeoutMs: 40 })).rejects.toMatchObject({ code: 'OV_IMPORT_TIMEOUT' })
  // A check that throws is the same as "not yet".
  importing([{ status: 'running' }, { status: 'running' }, { status: 'completed', result: {} }])
  const thrown = await addMarkdownResource(config, note, { stored: async () => { throw new Error('unreachable') }, pollIntervalMs: 5 })
  expect(thrown.processing).toBeUndefined()
})

test('reads the task by its encoded id', async () => {
  const fetcher = vi.fn(async () => reply(200, { status: 'running' }))
  vi.stubGlobal('fetch', fetcher)
  expect(await callOpenViking(config, 'task', { id: 'task/1' })).toEqual({ status: 'running' })
  const [[url, options]] = fetcher.mock.calls
  expect(url.pathname).toBe('/api/v1/tasks/task%2F1')
  expect(options.method).toBe('GET')
})
