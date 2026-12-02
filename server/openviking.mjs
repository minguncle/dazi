import { basename } from 'node:path'
import { readFile, stat } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { appError } from './i18n/index.mjs'

/**
 * OpenViking's errors have a stable code and words of their own (viking.json, docs/i18n.md) but, as before, no HTTP
 * status: how one is answered is up to the route that meets it (the Skill's says "try again" for a retryable one).
 */
const statusless = error => { delete error.statusCode; return error }

/** Accepts a copied host:port and persists one unambiguous HTTP(S) service origin. */
export function normalizeOpenVikingUrl(value) {
  const raw = String(value ?? '').trim()
  if (!raw) throw statusless(appError('VIKING_URL_INVALID', 400, null, { key: 'viking.url.empty' }))
  const candidate = /^https?:\/\//i.test(raw) ? raw : `${raw.includes('://') ? '' : 'https://'}${raw}`
  let url
  try { url = new URL(candidate) } catch { throw statusless(appError('VIKING_URL_INVALID')) }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || (url.pathname && url.pathname !== '/')) {
    throw statusless(appError('VIKING_URL_INVALID', 400, null, { key: 'viking.url.origin' }))
  }
  return url.origin
}

/** Converts remote diagnostics into safe, actionable UI errors. */
export function createOpenVikingError(detail, httpStatus) {
  if (detail?.openvikingError) return detail
  const message = String(detail?.message ?? detail ?? '')
  const diagnostic = `${detail?.name ?? ''} ${detail?.cause?.code ?? detail?.code ?? ''} ${message}`
  const status = httpStatus ?? Number(message.match(/\bHTTP\s+(\d{3})\b/i)?.[1])
  const make = (error, retryable = false) => Object.assign(statusless(error), {
    openvikingError: true, httpStatus: status || undefined, retryable,
  })
  // Not found and still processing are compared by their message all over (RESOURCE_NOT_FOUND): it stays as it was.
  const marker = (code, text) => Object.assign(appError(code), { message: text })
  // OpenViking itself took the key, but the embedding or vision model it is set up with refused it or is down. Its
  // answer carries the model's own status (401 too): this is not our key, and asking again will not help until the
  // deployment's model settings are put right. Said plainly, since only the knowledge base is affected.
  if (/^Upstream model\b|\bModelError\b/i.test(message)) {
    return Object.assign(make(appError('OV_MODEL_UNAVAILABLE', 503)), { statusCode: 503 })
  }
  // HTTP status is authoritative: an upstream body must not turn 403/503 into NOT_FOUND.
  if (status === 401 || (!status && /Invalid API Key|UnauthenticatedError|\b401\b/i.test(message))) {
    return make(appError('OV_UNAUTHORIZED'))
  }
  if (status === 403 || (!status && /\b403\b|Forbidden|PermissionDenied/i.test(message))) {
    return make(appError('OV_FORBIDDEN'))
  }
  if (status === 404 || (!status && /\bNOT_FOUND\b|not found|\b404\b/i.test(message))) return make(marker('OV_NOT_FOUND', 'RESOURCE_NOT_FOUND'))
  if ((!status || status === 409) && /Resource is being processed/i.test(message)) return make(marker('OV_PROCESSING', 'RESOURCE_PROCESSING'))
  if (status) return make(appError('OV_HTTP_ERROR', 400, { status }), [502, 503, 504].includes(status))
  if (/TimeoutError|timed?\s*out|timeout|ETIMEDOUT/i.test(diagnostic)) return make(appError('OV_TIMEOUT'), true)
  if (/fetch failed|terminated|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|UND_ERR_SOCKET/i.test(diagnostic)) return make(appError('OV_CONNECTION'), true)
  return make(appError('OV_REQUEST_FAILED'))
}

function unwrap(payload) {
  if (payload?.status === 'error') {
    throw createOpenVikingError(payload?.error?.message ?? payload?.detail ?? JSON.stringify(payload))
  }
  return payload?.result ?? payload
}

async function request(config, method, path, { query, body, form, timeoutMs = 180_000 } = {}) {
  if (method !== 'GET') await config.authorizationGuard?.()
  if (!config.openvikingUrl || !config.userApiKey) throw appError('VIKING_DISABLED', 503)
  const url = new URL(path, `${normalizeOpenVikingUrl(config.openvikingUrl)}/`)
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined && value !== null) url.searchParams.set(key, String(value))
  }
  // Reads can recover from transient failures. Mutations run exactly once because
  // a failed response does not prove the write failed on the remote service.
  const attempts = method === 'GET' ? 3 : 1
  const deadline = Date.now() + timeoutMs
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const remaining = Math.max(1, deadline - Date.now())
    try {
      const response = await fetch(url, {
        method,
        headers: {
          'X-API-Key': config.userApiKey,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: form ?? (body ? JSON.stringify(body) : undefined),
        signal: AbortSignal.timeout(method === 'GET' ? Math.min(30_000, remaining) : remaining),
      })
      let raw
      try { raw = await response.text() } catch (cause) {
        throw response.ok ? cause : createOpenVikingError(undefined, response.status)
      }
      let payload
      try { payload = raw ? JSON.parse(raw) : {} } catch { payload = { detail: raw } }
      if (!response.ok) {
        throw createOpenVikingError(payload?.error?.message ?? payload?.detail, response.status)
      }
      return unwrap(payload)
    } catch (cause) {
      const error = createOpenVikingError(cause)
      const backoffMs = 150 * (attempt + 1)
      if (!error.retryable || attempt + 1 >= attempts || Date.now() + backoffMs >= deadline) throw error
      await delay(backoffMs)
      if (Date.now() >= deadline) throw error
    }
  }
}

const TERMINAL_TASK_STATES = new Set(['completed', 'failed', 'cancelled'])
const DEFAULT_IMPORT_TIMEOUT_MS = 30 * 60_000

/** Keeps only well-formed `key=value` tags; OpenViking rejects anything else. */
function resourceTags(tags) {
  if (!Array.isArray(tags)) return undefined
  const valid = tags.map(tag => String(tag ?? '').trim()).filter(tag => /^[^=,\s][^=,]*=[^=,]+$/.test(tag))
  return valid.length ? valid : undefined
}

/**
 * Submits an import without holding the HTTP request open, then polls its task.
 * Semantic processing routinely outlasts a single request timeout; the task API
 * lets the caller still return only after the resource is fully processed.
 *
 * stored (optional): an async check `submitted => boolean`; the import answers as soon as it says the entry is there,
 * with `processing: true` and `settled`, a promise for the rest of the task. On 11-18 a short note in production was
 * readable 5 s and searchable 19 s after submitting, while its task took 295 s (the tail refreshes folder summaries).
 * What the task itself says always wins: a failure, a timeout or its final answer is never replaced by the check.
 */
async function submitResource(config, body, { timeoutMs, pollIntervalMs, stored } = {}) {
  timeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_IMPORT_TIMEOUT_MS
  pollIntervalMs = Number.isFinite(pollIntervalMs) && pollIntervalMs >= 0 ? pollIntervalMs : 2_000
  const deadline = Date.now() + timeoutMs
  const submitted = await request(config, 'POST', '/api/v1/resources', {
    body: { ...body, wait: false }, timeoutMs: Math.min(timeoutMs, 180_000),
  })
  const taskId = submitted?.task_id
  if (!taskId) return submitted
  // From here the resource is with OpenViking: losing the connection says nothing about whether it was stored
  // (on 11-06 a machine shut down mid-import and the entry was there after restart), so the caller hears "unconfirmed".
  const unconfirmed = cause => statusless(appError('OV_IMPORT_UNCONFIRMED', 400, { reason: String(cause?.message ?? cause) }, {
    openvikingError: true, retryable: false, taskId, rootUri: submitted.root_uri,
  }))
  const finish = async () => { for (;;) {
    let task
    try {
      task = await request(config, 'GET', `/api/v1/tasks/${encodeURIComponent(taskId)}`, {
        timeoutMs: Math.max(1, Math.min(30_000, deadline - Date.now())),
      })
    } catch (error) {
      // Finished tasks expire from the tracker; the resource itself is then authoritative.
      if (error?.message !== 'RESOURCE_NOT_FOUND' || !submitted.root_uri) throw unconfirmed(error)
      try { await request(config, 'GET', '/api/v1/fs/stat', { query: { uri: submitted.root_uri } }) } catch (statError) {
        throw statError?.message === 'RESOURCE_NOT_FOUND' ? statError : unconfirmed(statError)
      }
      return submitted
    }
    if (TERMINAL_TASK_STATES.has(task?.status)) {
      if (task.status !== 'completed') {
        throw statusless(appError('OV_IMPORT_FAILED', 400, { reason: String(task.error || task.status).slice(0, 300) }, { openvikingError: true }))
      }
      return { ...submitted, ...(task.result ?? {}), task_id: taskId }
    }
    if (Date.now() + pollIntervalMs >= deadline) {
      throw statusless(appError('OV_IMPORT_TIMEOUT', 400, null, {
        openvikingError: true, retryable: false, taskId, rootUri: submitted.root_uri,
      }))
    }
    await delay(pollIntervalMs)
  } }
  if (!stored) return finish()
  const settled = finish()
  // The caller may never look at how the rest went; that must not take the process down.
  settled.catch(() => {})
  const done = settled.then(result => ({ result }), error => ({ error }))
  for (;;) {
    const outcome = await Promise.race([done, delay(pollIntervalMs).then(() => null)])
    if (outcome?.error) throw outcome.error
    if (outcome) return outcome.result
    // A check that fails or cannot be made only means: keep waiting for the task.
    const there = await Promise.race([done.then(() => 'task'), Promise.resolve().then(() => stored(submitted)).then(Boolean, () => false)])
    if (there === true) return { ...submitted, task_id: taskId, processing: true, settled }
  }
}

async function isLocalFile(path) {
  try { return (await stat(path)).isFile() } catch { return false }
}

async function uploadLocalFile(config, path, timeoutMs, sourceName = basename(path)) {
  const form = new FormData()
  form.append('file', new Blob([await readFile(path)]), sourceName)
  const uploaded = await request(config, 'POST', '/api/v1/resources/temp_upload', { form, timeoutMs })
  const tempFileId = uploaded?.temp_file_id
  if (!tempFileId) throw statusless(appError('VIKING_UPLOAD_FAILED'))
  return { tempFileId, sourceName }
}

/** Uses OpenViking's HTTP API directly so deployment has no local Python SDK dependency. */
export async function callOpenViking(config, action, payload = {}, executionOptions = {}) {
  const timeoutMs = Number.isFinite(executionOptions.timeoutMs) && executionOptions.timeoutMs > 0
    ? executionOptions.timeoutMs
    : 180_000
  if (action === 'ls') {
    return request(config, 'GET', '/api/v1/fs/ls', {
      query: { uri: payload.uri ?? 'viking://resources', recursive: payload.recursive ?? true, show_all_hidden: false, node_limit: payload.nodeLimit ?? 1000 }, timeoutMs,
    })
  }
  if (action === 'task') {
    return request(config, 'GET', `/api/v1/tasks/${encodeURIComponent(payload.id)}`, { timeoutMs })
  }
  if (action === 'stat') {
    return request(config, 'GET', '/api/v1/fs/stat', { query: { uri: payload.uri }, timeoutMs })
  }
  if (action === 'attrs') {
    return request(config, 'GET', '/api/v1/fs/attrs', { query: { uri: payload.uri }, timeoutMs })
  }
  if (action === 'set_tags') {
    return request(config, 'POST', '/api/v1/fs/attrs/set_tags', {
      body: { uri: payload.uri, tags: resourceTags(payload.tags) ?? [], mode: payload.mode ?? 'replace', recursive: payload.recursive ?? true }, timeoutMs,
    })
  }
  if (action === 'read') {
    return request(config, 'GET', '/api/v1/content/read', {
      query: { uri: payload.uri, offset: payload.offset ?? 0, limit: payload.limit ?? -1 }, timeoutMs,
    })
  }
  if (action === 'find') {
    return request(config, 'POST', '/api/v1/search/find', {
      body: { query: payload.query, target_uri: payload.targetUri ?? 'viking://resources', limit: payload.limit ?? 10, include_provenance: true, ...(payload.filter ? { filter: payload.filter } : {}) }, timeoutMs,
    })
  }
  if (action === 'mkdir') {
    try {
      await request(config, 'GET', '/api/v1/fs/stat', { query: { uri: payload.uri }, timeoutMs })
    } catch (error) {
      if (error?.message !== 'RESOURCE_NOT_FOUND') throw error
      await request(config, 'POST', '/api/v1/fs/mkdir', { body: { uri: payload.uri }, timeoutMs })
    }
    return { uri: payload.uri }
  }
  if (action === 'add') {
    const resource = {
      to: payload.to,
      parent: payload.parent,
      wait: payload.wait ?? true,
      create_parent: true,
      watch_interval: payload.watchInterval,
      tags: resourceTags(payload.tags),
    }
    if (await isLocalFile(payload.path)) {
      const uploaded = await uploadLocalFile(config, payload.path, timeoutMs, payload.sourceName || undefined)
      resource.temp_file_id = uploaded.tempFileId
      resource.source_name = uploaded.sourceName
    } else {
      resource.path = payload.path
    }
    // Watches keep their original request semantics; plain waited imports are polled.
    if (resource.wait && !(resource.watch_interval > 0)) {
      return submitResource(config, resource, { timeoutMs: executionOptions.importTimeoutMs ?? executionOptions.timeoutMs, pollIntervalMs: executionOptions.pollIntervalMs })
    }
    return request(config, 'POST', '/api/v1/resources', { body: resource, timeoutMs })
  }
  if (action === 'rm') {
    return request(config, 'DELETE', '/api/v1/fs', {
      // wait only holds the reply until the parent's summary is regenerated; the entry itself is gone either way.
      query: { uri: payload.uri, recursive: true, wait: payload.wait ?? true }, timeoutMs,
    })
  }
  if (action === 'mv') {
    return request(config, 'POST', '/api/v1/fs/mv', {
      body: { from_uri: payload.fromUri, to_uri: payload.toUri }, timeoutMs,
    })
  }
  if (action === 'delete_watch') {
    return request(config, 'DELETE', '/api/v1/watches', {
      query: { to_uri: payload.uri }, timeoutMs,
    })
  }
  if (action === 'search') {
    return request(config, 'POST', '/api/v1/search/search', {
      body: { query: payload.query, target_uri: payload.targetUri ?? 'viking://resources', limit: payload.limit }, timeoutMs,
    })
  }
  throw statusless(appError('VIKING_ACTION_UNSUPPORTED', 400, { action }))
}

/** Uploads exported Markdown without writing it to disk first. */
/**
 * Stores an audio, video or image file as-is: OpenViking keeps the original bytes
 * (directly_upload_media) at `<parent>/<stem>/<fileName>`, which content/download returns unchanged.
 */
export async function addRawFileResource(config, { blob, fileName, parent, tags }, executionOptions = {}) {
  const form = new FormData()
  form.append('file', blob, fileName)
  const uploaded = await request(config, 'POST', '/api/v1/resources/temp_upload', { form, timeoutMs: 600_000 })
  const result = await submitResource(config, {
    temp_file_id: uploaded?.temp_file_id,
    source_name: fileName,
    parent,
    create_parent: true,
    directly_upload_media: true,
    tags: resourceTags(tags),
  }, { timeoutMs: executionOptions.importTimeoutMs, pollIntervalMs: executionOptions.pollIntervalMs,
    // The caller gives the file a name nothing else has, so its address appearing can only be this upload.
    stored: executionOptions.returnWhenStored ? submitted => Boolean(submitted?.root_uri) && request(config, 'GET', '/api/v1/fs/stat', { query: { uri: `${submitted.root_uri}/${fileName}` }, timeoutMs: 15_000 }).then(() => true) : undefined })
  return { ...result, fileUri: `${result.root_uri}/${fileName}` }
}

/** The raw bytes of a stored file as a streaming Response; the caller pipes `body` onward. */
export async function downloadRawResource(config, uri, { fetchFn = fetch } = {}) {
  if (!config.openvikingUrl || !config.userApiKey) throw appError('VIKING_DISABLED', 503)
  const url = new URL('api/v1/content/download', `${normalizeOpenVikingUrl(config.openvikingUrl)}/`)
  url.searchParams.set('uri', uri)
  let response
  try { response = await fetchFn(url, { headers: { 'X-API-Key': config.userApiKey }, signal: AbortSignal.timeout(600_000) }) }
  catch (cause) { throw createOpenVikingError(cause) }
  if (!response.ok) throw createOpenVikingError(undefined, response.status)
  return response
}

export async function addMarkdownResource(config, { content, fileName, parent, targetUri = null, parseMode, tags }, executionOptions = {}) {
  const form = new FormData()
  const safeName = String(fileName || '文档.md').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-').trim() || '文档.md'
  const sourceName = safeName.endsWith('.md') ? safeName : `${safeName}.md`
  form.append('file', new Blob([String(content ?? '')], { type: 'text/markdown;charset=utf-8' }), sourceName)
  const uploaded = await request(config, 'POST', '/api/v1/resources/temp_upload', { form })
  return submitResource(config, {
    temp_file_id: uploaded?.temp_file_id,
    source_name: sourceName,
    parent: targetUri ? undefined : parent,
    to: targetUri || undefined,
    create_parent: true,
    tags: resourceTags(tags),
    ...(parseMode === 'no_split' ? { args: { parse_mode: 'no_split' } } : {}),
  }, { timeoutMs: executionOptions.importTimeoutMs, pollIntervalMs: executionOptions.pollIntervalMs,
    stored: executionOptions.stored })
}
