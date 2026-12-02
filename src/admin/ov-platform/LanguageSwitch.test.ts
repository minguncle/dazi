// @vitest-environment jsdom
// The 中 / EN switch (docs/i18n.md, "The management page"): a choice changes the page at once, without a reload:
// dropdown options, table headings and Element Plus's own words included, what is open stays open, the document
// follows, and the choice is kept with the server. People's names and other data stay as they are.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { defineComponent } from 'vue'
import ElementPlus, { ElMessage, ElOption } from 'element-plus'
import LanguageSwitch from '../components/LanguageSwitch.vue'
import IdentityUsersPage from './IdentityUsersPage.vue'
import { api } from './api'
import { elementLocale, locale, setLocale, t } from '../i18n'

vi.mock('./api', () => ({ api: vi.fn() }))
const Drawer = defineComponent({ props: ['modelValue', 'title'], template: '<aside v-if="modelValue" role="dialog" :aria-label="title"><slot/></aside>' })
// The page as the app has it: Element Plus's words from ElConfigProvider (RouterRoot.vue), the switch above the page.
const Host = defineComponent({
  components: { LanguageSwitch, IdentityUsersPage },
  setup: () => ({ elementLocale }),
  template: '<el-config-provider :locale="elementLocale"><LanguageSwitch /><el-table class="probe" :data="[]" /><IdentityUsersPage /></el-config-provider>',
})
const dana = { id: 'u1', name: 'Dana Whitfield', enterprise: 'Maple Coffee', isAdmin: false, disabled: false, createdAt: '2026-01-05T09:00:00Z', lastLoginAt: null,
  departments: [{ id: 'd1', name: 'Customer Success', role: 'member' }], projects: [{ id: 'p1', name: 'Spring Menu Launch', role: 'viewer', direct: true }] }
let wrapper: ReturnType<typeof mount>
let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  document.head.innerHTML = '<meta name="description" content=""><title></title>'
  setLocale('zh-CN')
  vi.mocked(api).mockImplementation(async path => {
    if (path.startsWith('/identity/users?')) return { users: [structuredClone(dana)] }
    if (path === '/identity/departments') return { departments: [{ id: 'd1', name: 'Customer Success', parentId: null, memberCount: 1, heads: [], spaceProjectId: null }] }
    if (path === '/projects') return { projects: [{ id: 'p1', name: 'Spring Menu Launch', client: 'Maple Coffee', departmentId: null }] }
    if (path === '/identity/users/u1/access') return { access: [{ project: { id: 'p1', name: 'Spring Menu Launch', client: 'Maple Coffee', departmentId: null }, role: 'viewer', sources: [{ type: 'direct', role: 'viewer', label: 'Given directly' }] }] }
    throw new Error(`no such test route: ${path}`)
  })
  fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => new Response(JSON.stringify({ locale: JSON.parse(String(init?.body)).locale, resolved: JSON.parse(String(init?.body)).locale, locales: ['zh-CN', 'en'] }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(async () => { wrapper?.unmount(); ElMessage.closeAll(); await flushPromises(); document.body.innerHTML = ''; vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.clearAllMocks() })

async function start() {
  wrapper = mount(Host, { attachTo: document.body, global: { plugins: [ElementPlus], stubs: { ElDrawer: Drawer } } })
  await flushPromises()
  // Open someone's details, so a dialog with its own dropdown is on screen when the language changes.
  await wrapper.get('.users-table tbody tr td.actions button').trigger('click'); await flushPromises()
}
async function choose(short: string) {
  await wrapper.findAll('[data-testid="lang-switch"] button').find(button => button.text() === short)!.trigger('click')
  await flushPromises()
}
// What is on screen that the language decides.
const seen = () => ({
  headings: wrapper.get('.users-table thead').findAll('th').map(th => th.text()),
  filterOptions: wrapper.findAllComponents(ElOption).map(option => option.props('label')),
  filterShown: wrapper.get('.department-filter').text(),
  roleOptions: wrapper.get('[role="dialog"] .project-list select').findAll('option').map(option => option.text()),
  drawer: wrapper.get('[role="dialog"]').attributes('aria-label'),
  elementEmpty: wrapper.get('.probe .el-table__empty-text').text(),
  pressed: wrapper.findAll('[data-testid="lang-switch"] button').map(button => button.attributes('aria-pressed')),
  document: [document.documentElement.getAttribute('lang'), document.title, document.querySelector('meta[name="description"]')!.getAttribute('content')],
})
const expected = () => ({
  headings: ['name', 'departments', 'access', 'admin', 'disabled', 'lastLogin', 'actions'].map(key => t(`users.col.${key}`)),
  // The filter's options, then the open details' department picker: the department's name is data and stays.
  filterOptions: [t('users.allDepartments'), t('users.noDepartment'), 'Customer Success', 'Customer Success'],
  filterShown: t('users.allDepartments'),
  roleOptions: [t('common.role.none'), t('common.role.viewer'), t('common.role.member'), t('common.role.owner')],
  drawer: t('users.detail.title', { name: 'Dana Whitfield' }),
  elementEmpty: elementLocale.value.el.table.emptyText,
  pressed: locale.value === 'zh-CN' ? ['true', 'false'] : ['false', 'true'],
  document: [locale.value, t('common.page.title'), t('common.page.description')],
})

describe('the language switch', () => {
  it('switches the dropdown options, the table headings and Element Plus at once, keeps what is open, and keeps the choice', async () => {
    await start()
    const chinese = seen()
    expect(chinese).toEqual(expected())
    expect(chinese.headings[0]).toBe('姓名')
    expect(chinese.elementEmpty).toBe('暂无数据')

    await choose('EN')
    expect(locale.value).toBe('en')
    const english = seen()
    expect(english).toEqual(expected())
    expect(english.elementEmpty).toBe('No Data')
    for (const key of ['headings', 'filterOptions', 'roleOptions', 'drawer', 'elementEmpty', 'document'] as const) expect(english[key], key).not.toEqual(chinese[key])
    // The person's data is as it was, and the page was not loaded again: the details are still open on the same person.
    expect(wrapper.get('.users-table tbody').text()).toContain('Dana Whitfield')
    expect(wrapper.get('[role="dialog"]').text()).toContain('Given directly')
    expect(vi.mocked(api).mock.calls.filter(([path]) => path.startsWith('/identity/users?'))).toHaveLength(1)
    // Kept with the server: the account's when signed in, this browser's otherwise.
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [path, init] = fetchMock.mock.calls[0]!
    expect([path, init?.method, init?.credentials, init?.body]).toEqual(['/api/auth/preferences', 'PUT', 'same-origin', JSON.stringify({ locale: 'en' })])

    await choose('中')
    expect(seen()).toEqual(chinese)
    expect(JSON.parse(String(fetchMock.mock.calls[1]![1]?.body))).toEqual({ locale: 'zh-CN' })
    // Choosing the language already shown does nothing.
    await choose('中')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('a choice the server could not keep still changes the page, and the page says it was not kept', async () => {
    const warning = vi.spyOn(ElMessage, 'warning')
    fetchMock.mockImplementation(async () => new Response('{"error":"down"}', { status: 503, headers: { 'Content-Type': 'application/json' } }))
    await start()
    await choose('EN')
    expect(seen()).toEqual(expected())
    expect(warning).toHaveBeenCalledWith(t('common.lang.saveFailed'))
  })
})
