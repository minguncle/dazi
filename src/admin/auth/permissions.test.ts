// @vitest-environment jsdom
import { afterEach, expect, test, vi } from 'vitest'
import { createApp, h, nextTick, withDirectives, resolveDirective } from 'vue'
import { canAct, clearPermissionContext, hasCapability, loadPermissionContext, permissionState } from './permissions'
import { installCapabilityControls } from './controls'
import { sessionFetch } from './session'

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
function server(respond: () => Response) {
  const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => respond())
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}
afterEach(() => { clearPermissionContext(); vi.unstubAllGlobals() })

test('a 搭伙 administrator gets every capability; the question goes to 搭伙 itself, with the browser session only', async () => {
  const fetchMock = server(() => json(200, { user: { id: 'u1', name: '管理员', isAdmin: true } }))
  expect(hasCapability('workspace.vault.settings.update')).toBe(false)
  await loadPermissionContext()
  expect(permissionState.status).toBe('ready')
  expect(permissionState.user).toEqual({ id: 'u1', name: '管理员', isAdmin: true })
  expect(hasCapability('workspace.vault.settings.update')).toBe(true)
  expect(canAct('workspace.vault.identity.view', 'update')).toBe(true)
  expect(fetchMock).toHaveBeenCalledTimes(1)
  const [input, init] = fetchMock.mock.calls[0]
  expect(input).toBe('/api/auth/session')
  // The session is the HttpOnly cookie the browser sends by itself: no credential header from the page.
  expect(init?.credentials).toBe('same-origin')
  const headers = new Headers(init?.headers)
  expect(headers.has('Authorization')).toBe(false)
  expect(headers.has('SH-Authorization')).toBe(false)
})

test.each([
  ['a signed-in person who is not an administrator', { user: { id: 'u2', name: '同事', isAdmin: false } }],
  ['an answer whose isAdmin is not exactly true', { user: { id: 'u3', name: '同事', isAdmin: 'yes' } }],
  ['an answer without an id', { user: { name: '同事', isAdmin: true } }],
])('%s is refused and holds no capability', async (_name, body) => {
  server(() => json(200, body))
  await loadPermissionContext()
  expect(permissionState.status).toBe('forbidden')
  expect(hasCapability('workspace.vault.settings.update')).toBe(false)
  expect(canAct('workspace.vault.identity.view', 'update')).toBe(false)
})

test('nobody signed in reads as signed out (the sign-in form shows); a failing service is not an administrator', async () => {
  server(() => json(401, { error: '请先登录搭伙' }))
  await loadPermissionContext()
  expect(permissionState.status).toBe('unauthenticated')
  expect(hasCapability('workspace.vault.settings.update')).toBe(false)
  for (const status of [403, 500, 503]) {
    server(() => json(status, { error: 'x' }))
    await expect(loadPermissionContext()).rejects.toBeTruthy()
    expect(permissionState.status).toBe('unavailable')
    expect(hasCapability('workspace.vault.settings.update')).toBe(false)
  }
})

test('management requests carry the browser session, and a 401 on any of them sends the page back to its sign-in form', async () => {
  server(() => json(200, { user: { id: 'u1', name: '管理员', isAdmin: true } }))
  await loadPermissionContext()
  expect(permissionState.status).toBe('ready')
  const fetchMock = server(() => json(200, {}))
  await sessionFetch('/api/ov-platform/config', { headers: { 'Content-Type': 'application/json' } })
  expect(fetchMock.mock.calls[0][1]).toMatchObject({ credentials: 'same-origin' })
  const failed = vi.fn()
  window.addEventListener('potluck:authorization-failed', failed)
  server(() => json(401, {}))
  expect((await sessionFetch('/api/ov-platform/config')).status).toBe(401)
  expect(failed).toHaveBeenCalledTimes(1)
  expect(permissionState.status).toBe('unauthenticated')
  expect(hasCapability('workspace.vault.settings.update')).toBe(false)
  window.removeEventListener('potluck:authorization-failed', failed)
})

test('v-action shows a control to an administrator only', async () => {
  server(() => json(200, { user: { id: 'u1', name: '管理员', isAdmin: true } }))
  const root = document.createElement('div')
  document.body.append(root)
  const app = createApp({ render: () => withDirectives(h('button', { id: 'save' }, '保存配置'), [[resolveDirective('action')!, 'workspace.vault.settings.update']]) })
  installCapabilityControls(app)
  app.mount(root)
  const button = root.querySelector<HTMLButtonElement>('#save')!
  expect(button.hidden).toBe(true)
  expect(button.style.display).toBe('none')
  await loadPermissionContext()
  await nextTick()
  expect(button.hidden).toBe(false)
  expect(button.style.display).toBe('')
  expect(button.hasAttribute('aria-disabled')).toBe(false)
  clearPermissionContext('forbidden')
  await nextTick()
  expect(button.hidden).toBe(true)
  app.unmount()
  root.remove()
})
