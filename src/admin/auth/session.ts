/**
 * The management page's sign-in: the same browser session as the home page and the panel. Signing in is a form on
 * this page (login name and password, or the configured OIDC provider); the session is an HttpOnly cookie that goes
 * along with every same-origin request by itself, so nothing here holds a credential. The server puts what the
 * sign-in offers into the page (server/admin-page.mjs). Every request says which language the page shows
 * (X-Potluck-Lang), so the server answers, errors included, in the same language.
 */
import { locale, t, type Locale } from '@/i18n'

export interface LoginSettings {
  oidc: { label: string } | null
  signup: { enabled: boolean; inviteCode: boolean }
}
declare global {
  interface Window { __POTLUCK_LOGIN__?: LoginSettings | null }
}

export const AUTH_BASE = '/api/auth'
export const LANG_HEADER = 'X-Potluck-Lang'
export const loginSettings = (): LoginSettings => window.__POTLUCK_LOGIN__ ?? { oidc: null, signup: { enabled: false, inviteCode: false } }

export class AuthError extends Error {
  constructor(message: string, readonly status: number, readonly code = '') { super(message) }
}

/** The request's headers with the page's language added (a caller's own X-Potluck-Lang stays). */
function withLanguage(headers?: HeadersInit) {
  const out = new Headers(headers)
  if (!out.has(LANG_HEADER)) out.set(LANG_HEADER, locale.value)
  return out
}

/** A request with the browser session. A 401 on any of them means the session has ended: the page is told, once per answer. */
export async function sessionFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const response = await fetch(input, { ...init, credentials: 'same-origin', headers: withLanguage(init?.headers) })
  if (response.status === 401 && typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('potluck:authorization-failed', { detail: 401 }))
  return response
}

async function json<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = withLanguage(init?.headers)
  if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
  const response = await fetch(`${AUTH_BASE}${path}`, { ...init, credentials: 'same-origin', headers })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) throw new AuthError(data.error || t('common.request.httpStatus', { status: response.status }), response.status, data.code || '')
  return data as T
}

export type SessionUser = { id: string; name: string; isAdmin: boolean; login?: string }
/** Who is signed in, or null when nobody is. */
export async function currentUser(): Promise<SessionUser | null> {
  try { return (await json<{ user: SessionUser }>('/session')).user ?? null } catch (error) {
    if (error instanceof AuthError && error.status === 401) return null
    throw error
  }
}
/** Signs in with a login name and password; `newPassword` when the server asked for one (code PASSWORD_CHANGE_REQUIRED). */
export function signIn(login: string, password: string, newPassword?: string) {
  return json<{ user: SessionUser }>('/login', { method: 'POST', body: JSON.stringify({ login, password, ...(newPassword === undefined ? {} : { newPassword }) }) })
}
export function signOut() { return json<{ ok: true }>('/logout', { method: 'POST', body: '{}' }) }
/** The provider's sign-in page; it comes back to this page. */
export function oidcStartUrl(next = `${window.location.pathname}${window.location.search}${window.location.hash}`) {
  return `${AUTH_BASE}/oidc/start?next=${encodeURIComponent(next.startsWith('/') ? next : '/admin/')}`
}

/** The language setting (`auto`, `zh-CN`, `en`) and what it comes to for this browser (`resolved`). */
export type LanguagePreference = { locale: 'auto' | Locale; resolved: Locale; locales: Locale[] }
/** The signed-in person's setting, or this browser's when nobody is signed in. */
export function readLanguagePreference() { return json<LanguagePreference>('/preferences') }
/** Keeps a choice: in the account when signed in, and in this browser's cookie. */
export function saveLanguagePreference(next: 'auto' | Locale) {
  return json<LanguagePreference>('/preferences', { method: 'PUT', body: JSON.stringify({ locale: next }) })
}
