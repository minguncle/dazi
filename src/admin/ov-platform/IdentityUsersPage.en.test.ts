// @vitest-environment jsdom
// The users page in English (docs/i18n.md, "The management page"): every word the page draws, its own checks and its
// dialogs, with English data, so nothing on screen may be Chinese. The Chinese cases are IdentityManagement.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { defineComponent } from 'vue'
import ElementPlus, { ElMessage, ElMessageBox, ElOption } from 'element-plus'
import IdentityUsersPage from './IdentityUsersPage.vue'
import { api } from './api'
import { fmt, setLocale, t } from '../i18n'

vi.mock('./api', () => ({ api: vi.fn() }))
const CJK = /[㐀-鿿＀-￯]/
const Dialog = defineComponent({ props: ['modelValue', 'title'], template: '<section v-if="modelValue" role="dialog" :aria-label="title"><slot/><slot name="footer"/></section>' })
const Drawer = defineComponent({ props: ['modelValue', 'title'], template: '<aside v-if="modelValue" role="dialog" :aria-label="title"><slot/></aside>' })
const grant = (id: string, name: string, role: string, direct: boolean) => ({ id, name, role, direct })
const lastLogin = new Date(2026, 10, 20, 9, 5).toISOString()
const dana = {
  id: 'u1', name: 'Dana Whitfield', enterprise: 'Maple Coffee', nameSource: 'login', isAdmin: true, disabled: false, createdAt: '2026-01-05T09:00:00Z', lastLoginAt: lastLogin,
  departments: [{ id: 'd1', name: 'Customer Success', role: 'head' }],
  projects: [grant('p1', 'Spring Menu Launch', 'owner', true), grant('p2', 'Store Openings', 'member', false), grant('p3', 'Loyalty App', 'viewer', true), grant('p4', 'Holiday Campaign', 'member', true), grant('p5', 'Supplier Review', 'viewer', false)],
  account: { login: 'dana', email: 'dana@example.com', hasPassword: true, mustChangePassword: true },
}
const lee = { id: 'u2', name: 'Lee Park', enterprise: null, isAdmin: false, disabled: true, createdAt: '2026-02-01T00:00:00Z', lastLoginAt: null, departments: [], projects: [], account: null }
const departments = [
  { id: 'd1', name: 'Customer Success', parentId: null, memberCount: 1, heads: [{ id: 'u1', name: 'Dana Whitfield' }], spaceProjectId: null },
  { id: 'd2', name: 'Onboarding', parentId: 'd1', memberCount: 0, heads: [], spaceProjectId: null },
]
const projects = [{ id: 'p1', name: 'Spring Menu Launch', client: 'Maple Coffee', departmentId: null }, { id: 'p2', name: 'Store Openings', client: 'Maple Coffee', departmentId: null }]
const latest = new Date(2026, 10, 10, 10, 0).toISOString()
let wrapper: ReturnType<typeof mount>

beforeEach(() => {
  setLocale('en')
  vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as Awaited<ReturnType<typeof ElMessageBox.confirm>>)
  vi.mocked(api).mockImplementation(async (path, init) => {
    if (path.startsWith('/identity/users?')) return { users: structuredClone([dana, lee]) }
    if (path === '/identity/departments') return { departments: structuredClone(departments) }
    if (path === '/projects') return { projects: structuredClone(projects) }
    if (path === '/identity/users/u1/access') return { access: [{ project: projects[0], role: 'owner', sources: [{ type: 'direct', role: 'owner', label: 'Given directly' }, { type: 'department', role: 'member', label: 'From Customer Success' }] }] }
    if (path === '/identity/users/u1/memories') return { hasSpace: true, own: true, editable: true, summary: { counts: { active: 1, forgotten: 2 }, hits: 1, latest }, memories: [{ id: 'm1', kind: 'preference', title: 'Lead with the answer', body: 'Short sentences, then stop.', status: 'active' }] }
    if (path === '/identity/users' && init?.method === 'POST') return { user: { ...structuredClone(lee), id: 'u3', name: JSON.parse(String(init.body)).name }, setupUrl: 'https://example.invalid/auth/login?setup=test-only' }
    throw new Error(`no such test route: ${path}`)
  })
})
afterEach(async () => { wrapper?.unmount(); ElMessage.closeAll(); await flushPromises(); document.body.innerHTML = ''; vi.restoreAllMocks(); vi.clearAllMocks() })
async function start() {
  wrapper = mount(IdentityUsersPage, { attachTo: document.body, global: { plugins: [ElementPlus], stubs: { ElDialog: Dialog, ElDrawer: Drawer } } })
  await flushPromises()
}
async function click(text: string) {
  const button = wrapper.findAll('button').find(b => b.text() === text)
  expect(button, text).toBeTruthy(); await button!.trigger('click'); await flushPromises()
}
const access = (name: string, role: string) => t('users.row.access', { project: name, role: t(`common.role.${role}`) })

describe('the users page in English', () => {
  it('the list: headings, people, departments, access, sign-in state and actions', async () => {
    await start()
    expect(wrapper.get('.users-table thead').findAll('th').map(th => th.text())).toEqual(['users.col.name', 'users.col.departments', 'users.col.access', 'users.col.admin', 'users.col.disabled', 'users.col.lastLogin', 'users.col.actions'].map(key => t(key)))
    expect(wrapper.get('input[type="text"], input:not([type])').attributes('placeholder')).toBe(t('users.searchPlaceholder'))
    const [first, second] = wrapper.findAll('table[aria-label] tbody tr')
    const cells = first!.findAll('td')
    expect(cells[0]!.text()).toBe(`Dana Whitfield${'Maple Coffee'}${t('users.row.loginState', { login: 'dana', state: t('users.row.mustChange') })}`)
    expect(cells[1]!.text()).toBe(t('users.row.headOf', { department: 'Customer Success', role: t('common.role.head') }))
    expect(cells[2]!.findAll('.el-tag').map(tag => tag.text())).toEqual([access('Spring Menu Launch', 'owner'), access('Store Openings', 'member'), access('Loyalty App', 'viewer')])
    const more = cells[2]!.get('button')
    expect([more.text(), more.attributes('aria-label'), more.attributes('title')]).toEqual(['+2', t('users.row.allAccess', { name: 'Dana Whitfield', count: 5 }), `${access('Holiday Campaign', 'member')}\n${access('Supplier Review', 'viewer')}`])
    expect(cells[3]!.get('input').attributes('aria-label')).toBe(t('users.row.adminLabel', { name: 'Dana Whitfield' }))
    expect(cells[4]!.get('input').attributes('aria-label')).toBe(t('users.row.disabledLabel', { name: 'Dana Whitfield' }))
    expect(cells[5]!.text()).toBe(fmt.dateTime(lastLogin))
    expect(cells[6]!.findAll('button').map(b => [b.text(), b.attributes('aria-label')])).toEqual([
      [t('users.row.details'), t('users.row.detailsLabel', { name: 'Dana Whitfield' })],
      [t('users.row.memory'), t('users.row.memoryLabel', { name: 'Dana Whitfield' })],
      [t('users.row.reset'), t('users.row.resetLabel', { name: 'Dana Whitfield' })],
    ])
    expect(second!.findAll('td').map(td => td.text()).slice(1, 3)).toEqual([t('users.noDepartment'), t('users.row.noAccess')])
    expect(second!.findAll('td')[5]!.text()).toBe('—')
    // The department filter's own options, and the departments as named.
    expect(wrapper.findAllComponents(ElOption).map(option => option.props('label'))).toEqual([t('users.allDepartments'), t('users.noDepartment'), 'Customer Success', 'Customer Success / Onboarding'])
    expect(wrapper.text()).not.toMatch(CJK)
  })

  it('the details: the name, departments, where each permission comes from, and direct access', async () => {
    await start()
    await wrapper.get(`[aria-label="${t('users.row.detailsLabel', { name: 'Dana Whitfield' })}"]`).trigger('click'); await flushPromises()
    const drawer = wrapper.get('[role="dialog"]')
    expect(drawer.attributes('aria-label')).toBe(t('users.detail.title', { name: 'Dana Whitfield' }))
    expect(drawer.findAll('h3').map(h => h.text())).toEqual([t('users.displayName'), t('users.detail.departments'), t('users.detail.access'), t('users.detail.direct')])
    expect(drawer.text()).toContain(t('users.detail.nameSso'))
    expect(drawer.get(`table[aria-label="${t('users.detail.access')}"]`).text()).toBe(`${t('users.detail.col.project')}${t('users.detail.col.role')}${t('users.detail.col.source')}Spring Menu Launch${t('common.role.owner')}Given directlyFrom Customer Success`)
    const direct = drawer.get(`select[aria-label="${t('users.detail.directLabel', { project: 'Spring Menu Launch' })}"]`)
    expect(direct.findAll('option').map(o => [o.attributes('value'), o.text()])).toEqual([['none', t('common.role.none')], ['viewer', t('common.role.viewer')], ['member', t('common.role.member')], ['owner', t('common.role.owner')]])
    expect((direct.element as HTMLSelectElement).value).toBe('owner')
    expect(drawer.text()).not.toMatch(CJK)
  })

  it('new user and password reset: their own checks and results', async () => {
    await start()
    await wrapper.get('[data-testid="create-user"]').trigger('click'); await flushPromises()
    const form = () => wrapper.get(`form[aria-label="${t('users.create.title')}"]`)
    await form().trigger('submit'); await flushPromises()
    expect(form().get('[role=alert]').text()).toBe(t('users.create.needBoth'))
    await wrapper.get(`input[aria-label="${t('users.login')}"]`).setValue('sam.ortiz')
    await wrapper.get(`input[aria-label="${t('users.displayName')}"]`).setValue('Sam Ortiz')
    await wrapper.get(`input[aria-label="${t('users.create.passwordLabel')}"]`).setValue('short')
    await form().trigger('submit'); await flushPromises()
    expect(form().get('[role=alert]').text()).toBe(t('users.create.shortPassword'))
    expect(form().text()).not.toMatch(CJK)
    await wrapper.get('input[value="link"]').setValue(true)
    await form().trigger('submit'); await flushPromises()
    const result = wrapper.get('[data-testid="create-result"]')
    expect(result.text()).toContain(t('users.create.done', { name: 'Sam Ortiz' }))
    expect(result.text()).toContain(t('users.create.linkHint'))
    expect(result.text()).not.toMatch(CJK)
    // Lee has no login name yet: the reset asks for one first.
    await wrapper.get(`[aria-label="${t('users.row.resetLabel', { name: 'Lee Park' })}"]`).trigger('click'); await flushPromises()
    const reset = wrapper.get(`[role=dialog][aria-label="${t('users.reset.title', { name: 'Lee Park' })}"]`)
    expect(reset.findAll('label.inline').map(label => label.text())).toEqual([t('users.reset.temporary'), t('users.reset.link')])
    await wrapper.get(`form[aria-label="${t('users.reset.form')}"]`).trigger('submit'); await flushPromises()
    expect(reset.get('[role=alert]').text()).toBe(t('users.reset.needLogin'))
    expect(reset.text()).not.toMatch(CJK)
  })

  it('the work memory: counts, one use, the owner\'s own rules and their check', async () => {
    await start()
    await wrapper.get(`[aria-label="${t('users.row.memoryLabel', { name: 'Dana Whitfield' })}"]`).trigger('click'); await flushPromises()
    const drawer = wrapper.get(`[role="dialog"][aria-label="${t('memory.title', { name: 'Dana Whitfield' })}"]`)
    expect(drawer.findAll(`table[aria-label="${t('memory.counts')}"] tbody tr`).map(r => r.text())).toEqual([`${t('memory.status.active')}1`, `${t('memory.status.pending')}0`, `${t('memory.status.published')}0`, `${t('memory.status.forgotten')}2`])
    expect(drawer.text()).toContain(t('memory.hits', { count: 1, latest: fmt.dateTime(latest) }))
    expect(t('memory.hits', { count: 1, latest: 'x' })).not.toBe(t('memory.hits', { count: 2, latest: 'x' }))
    expect(drawer.text()).toContain(t('memory.ownEditable'))
    expect(drawer.get('select').findAll('option').map(o => o.text())).toEqual([
      t('memory.filterOption', { status: t('memory.status.active'), number: 1 }), t('memory.filterOption', { status: t('memory.status.pending'), number: 0 }),
      t('memory.filterOption', { status: t('memory.status.published'), number: 0 }), t('memory.filterOption', { status: t('memory.status.forgotten'), number: 0 }),
      t('memory.filterAll', { number: 1 }),
    ])
    expect(drawer.findAll('button').map(b => b.attributes('aria-label'))).toEqual([t('memory.editLabel', { title: 'Lead with the answer' }), t('memory.forgetLabel', { title: 'Lead with the answer' })])
    await drawer.get(`[aria-label="${t('memory.editLabel', { title: 'Lead with the answer' })}"]`).trigger('click')
    await drawer.get(`textarea[aria-label="${t('memory.bodyLabel')}"]`).setValue('   ')
    await click(t('common.action.save'))
    expect(drawer.get('[role=alert]').text()).toBe(t('memory.needBoth'))
    expect(drawer.text()).not.toMatch(CJK)
  })
})
