import { callOpenViking } from './openviking.mjs'
import { appError } from './i18n/index.mjs'

export async function verifyImportedContent(uri, config, call = callOpenViking) {
  // Some imports map to the Markdown itself; others map to its resource folder.
  try { return await call(config, 'read', { uri, limit: 1 }) } catch {}
  const payload = await call(config, 'ls', { uri, recursive: true, nodeLimit: 1000 })
  const entries = Array.isArray(payload) ? payload : payload?.entries ?? payload?.files ?? []
  const prefix = `${uri.replace(/\/$/, '')}/`
  for (const entry of entries) {
    const child = String(entry?.uri ?? '')
    const relative = child.startsWith(prefix) ? child.slice(prefix.length) : ''
    if (!relative || relative.split('/').some(segment => segment.startsWith('.') || segment === '..') || !/\.md$/i.test(child)) continue
    try { return await call(config, 'read', { uri: child, limit: 1 }) } catch {}
  }
  // No HTTP status, as before: the write it belongs to records the outcome (knowledge-base-project-operations.mjs).
  const error = appError('VIKING_CONTENT_UNREADY', 400, { uri })
  delete error.statusCode
  throw error
}
