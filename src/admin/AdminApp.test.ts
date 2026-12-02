// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { h, nextTick } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import { setLocale, t } from './i18n'

vi.mock('./auth/permissions', async () => {
  const { reactive } = await import('vue')
  const permissionState = reactive({ status: 'idle', user: null as null | { id: string; name: string; isAdmin: boolean } })
  return {
    permissionState,
    loadPermissionContext: vi.fn(async () => {}),
    clearPermissionContext: vi.fn((status = 'idle') => { permissionState.status = status; permissionState.user = null }),
  }
})
vi.mock('./OvPlatform.vue', () => ({ default: { name: 'AdminPlatform', render: () => h('section', { 'data-testid': 'admin-platform' }, '管理页') } }))

import AdminApp from './AdminApp.vue'
import { loadPermissionContext, permissionState } from './auth/permissions'

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

describe('admin app access gate', () => {
  // These cases check the Chinese words.
  beforeEach(() => { setLocale('zh-CN') })
  afterEach(() => { permissionState.status = 'idle'; vi.mocked(loadPermissionContext).mockClear(); vi.unstubAllGlobals(); window.__POTLUCK_LOGIN__ = undefined })

  it('shows the administrator-only message to a non-admin and never mounts the pages', async () => {
    permissionState.status = 'forbidden'
    const wrapper = mount(AdminApp)
    await nextTick()
    expect(wrapper.text()).toContain('只有搭伙管理员能进管理页')
    expect(wrapper.find('[data-testid="admin-platform"]').exists()).toBe(false)
    expect(loadPermissionContext).toHaveBeenCalledTimes(1)
  })

  it.each(['idle', 'loading', 'unauthenticated', 'unavailable'] as const)('keeps the pages out while the check is %s', status => {
    permissionState.status = status
    const wrapper = mount(AdminApp)
    expect(wrapper.find('[data-testid="admin-platform"]').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('只有搭伙管理员能进管理页')
  })

  it('mounts the pages inside the page shell once the person is an administrator', async () => {
    permissionState.status = 'loading'
    const wrapper = mount(AdminApp)
    expect(wrapper.find('[data-testid="admin-platform"]').exists()).toBe(false)
    permissionState.status = 'ready'
    await nextTick()
    expect(wrapper.find('main.app-shell-main [data-testid="admin-platform"]').exists()).toBe(true)
    permissionState.status = 'forbidden'
    await nextTick()
    expect(wrapper.find('[data-testid="admin-platform"]').exists()).toBe(false)
  })

  it('signed out, it shows the sign-in form; a password sign-in asks again who this is, and nothing else is sent', async () => {
    window.__POTLUCK_LOGIN__ = { oidc: { label: '用公司账号登录' }, signup: { enabled: false, inviteCode: false } }
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => json(200, { user: { id: 'u1', name: '管理员', isAdmin: true } }))
    vi.stubGlobal('fetch', fetchMock)
    permissionState.status = 'unauthenticated'
    const wrapper = mount(AdminApp)
    expect(wrapper.find('form[aria-label="登录"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="admin-platform"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="oidc-login"]').text()).toBe('用公司账号登录')
    await wrapper.find('input[name="username"]').setValue('admin@example.com')
    await wrapper.find('input[name="password"]').setValue('correct horse battery')
    vi.mocked(loadPermissionContext).mockClear()
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [input, init] = fetchMock.mock.calls[0]
    expect(input).toBe('/api/auth/login')
    expect(init?.credentials).toBe('same-origin')
    expect(JSON.parse(String(init?.body))).toEqual({ login: 'admin@example.com', password: 'correct horse battery' })
    expect(loadPermissionContext).toHaveBeenCalledTimes(1)
  })

  it('a password the server says must be changed asks for a new one and sends both', async () => {
    const answers = [json(403, { error: '请先设一个新密码', code: 'PASSWORD_CHANGE_REQUIRED' }), json(200, { user: { id: 'u1', name: '管理员', isAdmin: true } })]
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => answers.shift()!)
    vi.stubGlobal('fetch', fetchMock)
    permissionState.status = 'unauthenticated'
    const wrapper = mount(AdminApp)
    await wrapper.find('input[name="username"]').setValue('admin')
    await wrapper.find('input[name="password"]').setValue('temporary-one')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(wrapper.text()).toContain('先设一个新密码')
    const inputs = wrapper.findAll('input[type="password"]')
    await inputs[0].setValue('my-own-password')
    await inputs[1].setValue('my-own-password')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toEqual({ login: 'admin', password: 'temporary-one', newPassword: 'my-own-password' })
  })
})

// Anything drawn in Chinese characters: in English, only what people typed may have them, and these cases type none.
const CJK = /[\u3400-\u9fff\uff00-\uffef]/
describe('the sign-in and the gate in English', () => {
  beforeEach(() => { setLocale('en') })
  afterEach(() => { permissionState.status = 'idle'; vi.mocked(loadPermissionContext).mockClear(); vi.unstubAllGlobals(); window.__POTLUCK_LOGIN__ = undefined; window.history.replaceState(null, '', '/') })

  it('the form, its own checks and what the server says are in English, and every request says so', async () => {
    window.__POTLUCK_LOGIN__ = { oidc: { label: 'Sign in with Example SSO' }, signup: { enabled: false, inviteCode: false } }
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => json(401, { error: 'The login name or password is incorrect.', code: 'LOGIN_FAILED' }))
    vi.stubGlobal('fetch', fetchMock)
    permissionState.status = 'unauthenticated'
    const wrapper = mount(AdminApp)
    expect(wrapper.find(`form[aria-label="${t('login.form')}"]`).exists()).toBe(true)
    expect(wrapper.get('h1').text()).toBe(t('login.title'))
    expect(wrapper.findAll('label').map(label => label.text())).toEqual([t('login.login'), t('login.password')])
    expect(wrapper.get('button[type="submit"]').text()).toBe(t('login.submit'))
    expect(wrapper.get('.or').text()).toBe(t('login.or'))
    // The page's own check, before anything is sent.
    await wrapper.find('form').trigger('submit')
    expect(wrapper.get('[role="alert"]').text()).toBe(t('login.needBoth'))
    expect(fetchMock).not.toHaveBeenCalled()
    // The server answers in the language the page asked for.
    await wrapper.find('input[name="username"]').setValue('dana')
    await wrapper.find('input[name="password"]').setValue('not-the-password')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(new Headers(fetchMock.mock.calls[0]![1]?.headers).get('X-Potluck-Lang')).toBe('en')
    expect(wrapper.get('[role="alert"]').text()).toBe('The login name or password is incorrect.')
    // (The switch names each language in that language, so 中 is there whatever the page's language.)
    expect(wrapper.get('form').text()).not.toMatch(CJK)
    // The 中 / EN switch is there before signing in, and shows the language in use.
    expect(wrapper.findAll('[data-testid="lang-switch"] button').map(button => [button.text(), button.attributes('aria-pressed')])).toEqual([['中', 'false'], ['EN', 'true']])
  })

  it('the first-password step is in English too', async () => {
    const answers = [json(403, { error: 'Choose a new password first.', code: 'PASSWORD_CHANGE_REQUIRED' })]
    vi.stubGlobal('fetch', vi.fn(async () => answers.shift()!))
    permissionState.status = 'unauthenticated'
    const wrapper = mount(AdminApp)
    await wrapper.find('input[name="username"]').setValue('dana')
    await wrapper.find('input[name="password"]').setValue('temporary-one')
    await wrapper.find('form').trigger('submit')
    await flushPromises()
    expect(wrapper.get('h1').text()).toBe(t('login.changeTitle'))
    expect(wrapper.findAll('label').map(label => label.text())).toEqual([t('login.newPassword'), t('login.repeat')])
    const inputs = wrapper.findAll('input[type="password"]')
    await inputs[0]!.setValue('one-new-password')
    await inputs[1]!.setValue('another-password')
    await wrapper.find('form').trigger('submit')
    expect(wrapper.get('[role="alert"]').text()).toBe(t('login.notSame'))
    expect(wrapper.get('form').text()).not.toMatch(CJK)
  })

  it('a sign-in problem the provider sent back is said in English, and drawn again in Chinese after a switch', async () => {
    window.history.replaceState(null, '', '/admin/?login_error=oidc_denied')
    permissionState.status = 'unauthenticated'
    const wrapper = mount(AdminApp)
    expect(wrapper.get('[role="alert"]').text()).toBe(t('login.oidcError.denied'))
    setLocale('zh-CN')
    await nextTick()
    expect(wrapper.get('[role="alert"]').text()).toBe('登录被取消了')
    expect(wrapper.get('h1').text()).toBe('登录搭伙管理页')
  })

  it('refused and unavailable are said in English', async () => {
    permissionState.status = 'forbidden'
    const wrapper = mount(AdminApp)
    expect(wrapper.text()).toContain(t('shell.forbidden'))
    expect(wrapper.find('.admin-status button').text()).toBe(t('shell.switchAccount'))
    permissionState.status = 'unavailable'
    await nextTick()
    expect(wrapper.text()).toContain(t('shell.unavailable'))
    permissionState.status = 'loading'
    await nextTick()
    expect(wrapper.text()).toContain(t('shell.checking'))
    expect(wrapper.get('.admin-status').text()).not.toMatch(CJK)
  })
})
