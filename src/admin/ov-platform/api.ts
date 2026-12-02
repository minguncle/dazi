import { sessionFetch } from '@/auth/session'
import { LocalizedError } from '@/i18n/problem'
const apiBase = '/api/ov-platform'

function managementHeaders(init?: RequestInit) {
  const headers = new Headers(init?.headers)
  if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
  return headers
}

/** Shared JSON client for the management API, with the browser's sign-in session (an HttpOnly cookie). */
export async function api<T = any>(path: string, init?: RequestInit): Promise<T> {
  const response = await sessionFetch(`${apiBase}${path}`, {
    ...init,
    headers: managementHeaders(init),
  })
  const body = await response.text()
  let data: any = {}
  try {
    data = body ? JSON.parse(body) : {}
  } catch {
    throw response.ok ? new LocalizedError('common.request.unreadable') : new LocalizedError('common.request.server', { status: response.status })
  }
  // The server's own words come in the page's language (the request said which); without them, the page's.
  if (!response.ok) throw data.error ? new Error(data.error) : new LocalizedError('common.request.failed')
  return data as T
}

function responseFileName(disposition: string | null) {
  const encoded = disposition?.match(/filename\*=UTF-8''([^;]+)/i)?.[1]
  if (encoded) {
    try { return decodeURIComponent(encoded) } catch { /* use fallback below */ }
  }
  return disposition?.match(/filename="?([^";]+)"?/i)?.[1] || 'download.zip'
}

export async function download(path: string) {
  const response = await sessionFetch(`${apiBase}${path}`, { headers: managementHeaders() })
  if (!response.ok) {
    const body = await response.text()
    let message = ''
    try { message = JSON.parse(body).error || '' } catch { /* non-JSON error body */ }
    throw message ? new Error(message) : new LocalizedError('common.request.download', { status: response.status })
  }
  return {
    blob: await response.blob(),
    fileName: responseFileName(response.headers.get('Content-Disposition')),
  }
}
