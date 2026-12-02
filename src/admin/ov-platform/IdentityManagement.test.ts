// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { defineComponent } from 'vue'
import ElementPlus, { ElMessage, ElMessageBox, ElOption, ElSelect } from 'element-plus'
import ProjectMembersPanel from './ProjectMembersPanel.vue'
import SystemClientsPage from './SystemClientsPage.vue'
import IdentityUsersPage from './IdentityUsersPage.vue'
import DepartmentsPage from './DepartmentsPage.vue'
import PromotionsPage from './PromotionsPage.vue'
import type { Department, Grant, MemberRole, Promotion } from './identity-types'
import { api } from './api'
import { setLocale } from '../i18n'

vi.mock('./api', () => ({ api: vi.fn() }))
const Dialog = defineComponent({ props: ['modelValue', 'title'], template: '<section v-if="modelValue" role="dialog" :aria-label="title"><slot/><slot name="footer"/></section>' })
const Drawer = defineComponent({ props: ['modelValue', 'title'], template: '<aside v-if="modelValue" role="dialog" :aria-label="title"><slot/></aside>' })
let wrapper: ReturnType<typeof mount>
const user = { id: 'u/1', name: '测试同事', enterprise: '测试企业', departments: [{ id: 'd/1', name: 'AI解决方案部门', role: 'head' }], projects: [{ id: 'p1', name: '测试项目', role: 'owner', direct: true }, { id: 'p2', name: '另一项目', role: 'member', direct: false }], isAdmin: false, disabled: false, createdAt: '2026-01-01', lastLoginAt: null }
const member = { userId: user.id, role: 'member', user, createdAt: '2026-01-01', addedBy: 'admin' }
const department = 'AI解决方案部门'
const departmentFixture: Department[] = [
  { id: 'd/1', name: department, parentId: null, memberCount: 1, heads: [{ id: user.id, name: user.name }], spaceProjectId: null },
  { id: 'd2', name: '开发', parentId: 'd/1', memberCount: 0, heads: [], spaceProjectId: null },
  { id: 'd3', name: '业务部', parentId: null, memberCount: 0, heads: [], spaceProjectId: 'space1' },
]
const projects = [{ id: 'p1', name: '测试项目', client: '客户甲', departmentId: null }, { id: 'p2', name: '另一项目', client: '客户甲', departmentId: null }, { id: 'space1', name: '业务部空间', client: '空间专属客户', departmentId: 'd3' }]
const grantFixture: Grant = { id: 'grant/d1/p1', subjectType: 'department', subjectId: 'd/1', subjectName: department, resourceType: 'project', resourceId: 'p1', resourceName: '测试项目', role: 'owner', createdAt: '2026-01-01' }
const inherited: Grant = { ...grantFixture, id: 'client-grant', subjectType: 'user', subjectId: 'u2', subjectName: '客户负责人', resourceType: 'client', resourceId: '客户甲', resourceName: '客户甲' }
const promotionFixture: Promotion = { id: 'promotion/1', projectId: 'p1', projectName: '测试项目', uri: 'viking://resources/test/note.md', title: '项目规则', target: 'company', departmentId: null, departmentName: null, status: 'pending', requestedBy: { kind: 'user', id: user.id, name: user.name }, note: '可供参考', createdAt: '2026-01-01', decidedBy: null, decidedAt: null }
const client = { id: 'client1', name: '测试系统', readProjects: ['p1'], writeProjects: [], enabled: true, createdAt: '2026-01-01', updatedAt: '2026-01-01', lastUsedAt: null, rotating: false }
const invite = { id: 'i1', role: 'viewer', expiresAt: '2099-01-01T00:00:00Z', maxUses: null, usedCount: 0, createdBy: 'admin', createdAt: '2026-01-01' }
const oneTimeKey = 'test-only-system-key'
const oneTimeUrl = 'https://example.invalid/auth/login?invite=test-only'
const copy = vi.fn().mockResolvedValue(undefined)
beforeEach(() => {
  // These cases check the Chinese words.
  setLocale('zh-CN')
  // Element Plus combines prompt/confirm result types; confirm resolves to an action at runtime.
  vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as Awaited<ReturnType<typeof ElMessageBox.confirm>>)
  vi.spyOn(ElMessageBox, 'prompt').mockResolvedValue({ value: '请完善说明', action: 'confirm' } as Awaited<ReturnType<typeof ElMessageBox.prompt>>)
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: copy } })
  let departments = structuredClone(departmentFixture), grants: Grant[] = [structuredClone(grantFixture)]
  let directRole: MemberRole | null = 'viewer'
  let departmentMembers = [{ userId: user.id, role: 'member', user: { id: user.id, name: user.name, enterprise: user.enterprise } }]
  const promotions: Promotion[] = [structuredClone(promotionFixture), { ...promotionFixture, id: 'promotion2', title: '部门规则', target: 'department', departmentId: 'd/1', departmentName: department }, { ...promotionFixture, id: 'promotion3', title: '已分享规则', status: 'approved' }]
  vi.mocked(api).mockImplementation(async (path, init) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {}
    if (path === '/kb-projects/p1/members') return { members: [structuredClone(member)], invites: [structuredClone(invite), { ...invite, id: 'expired', expiresAt: '2000-01-01' }] }
    if (path === '/kb-projects/p1/invites' && init?.method === 'POST') return { ...invite, url: oneTimeUrl }
    if (path === '/kb-projects/p1/members/u%2F1') { directRole = init?.method === 'DELETE' ? null : body.role; return init?.method === 'DELETE' ? { removed: true } : { member: { ...member, role: body.role } } }
    if (path === '/kb-projects/p1/invites/i1') return { revoked: true }
    if (path === '/identity/departments' && init?.method === 'POST') { const created = { ...departmentFixture[1]!, id: `new-dept-${departments.length}`, ...body }; departments.push(created); return { department: structuredClone(created) } }
    if (path === '/identity/departments') return { departments: structuredClone(departments) }
    if (path === '/identity/departments/d%2F1/members') return { members: structuredClone(departmentMembers) }
    if (path === '/identity/departments/d2/members' || path === '/identity/departments/d3/members') return { members: [] }
    if (path === '/identity/departments/d%2F1/members/u%2F1') {
      if (init?.method === 'DELETE') { departmentMembers = []; return { removed: true } }
      const next = { userId: user.id, role: body.role, user: { id: user.id, name: user.name, enterprise: user.enterprise } }; departmentMembers = [next]; return { member: structuredClone(next) }
    }
    if (path === '/identity/departments/d%2F1/space') return { project: { id: 'new-space', name: 'AI部门空间' } }
    if (path === '/identity/departments/d%2F1') {
      if (init?.method === 'DELETE') { departments = departments.filter(d => d.id !== 'd/1'); return { deleted: true } }
      Object.assign(departments[0]!, body); return { department: structuredClone(departments[0]) }
    }
    if (path === '/identity/grants' && init?.method === 'POST') {
      const next = { ...grantFixture, ...body, id: `grant/${body.subjectId}/${body.resourceType}/${body.resourceId}`, subjectName: departments.find(d => d.id === body.subjectId)?.name, resourceName: body.resourceType === 'client' ? body.resourceId : projects.find(p => p.id === body.resourceId)?.name }
      const old = grants.find(g => g.subjectId === body.subjectId && g.resourceType === body.resourceType && g.resourceId === body.resourceId)
      next.id = old?.id ?? next.id
      grants = [...grants.filter(g => g.id !== next.id), next]; return { grant: structuredClone(next) }
    }
    if (path.startsWith('/identity/grants/') && init?.method === 'DELETE') { grants = grants.filter(g => g.id !== decodeURIComponent(path.split('/').at(-1)!)); return { removed: true } }
    if (path.startsWith('/identity/grants?resourceType=')) return { grants: structuredClone([...grants, { ...grantFixture, id: 'user-grant', subjectType: 'user', subjectId: user.id, subjectName: user.name }]), inherited: [structuredClone(inherited)] }
    if (path.startsWith('/identity/grants?subjectType=')) return { grants: structuredClone(grants.filter(g => g.subjectId === new URLSearchParams(path.split('?')[1]).get('subjectId'))), inherited: [] }
    if (path.startsWith('/identity/users?')) return { users: [structuredClone(user)] }
    if (path === '/identity/users/u%2F1') return { user: { ...structuredClone(user), ...body } }
    if (path === '/identity/users/u%2F1/departments') return { user: { ...structuredClone(user), departments: departments.filter(d => body.departmentIds.includes(d.id)).map(d => ({ id: d.id, name: d.name, role: d.id === 'd/1' ? 'head' : 'member' })) } }
    if (path === '/identity/users/u%2F1/access') return { access: [
      { project: projects[0], role: 'owner', sources: [...(directRole ? [{ type: 'direct', role: directRole, label: `直接授权：${directRole}` }] : []), { type: 'department', role: 'owner', label: '来自 AI解决方案部门' }] },
      { project: projects[1], role: 'member', sources: [{ type: 'client', role: 'member', label: '来自客户甲' }] },
    ] }
    if (path === '/projects') return { projects: structuredClone(projects) }
    if (path.startsWith('/identity/promotions?')) return { promotions: structuredClone(promotions.filter(p => p.status === path.split('=').at(-1))) }
    if (path.startsWith('/identity/promotions/') && init?.method === 'POST') {
      const parts = path.split('/'), promotion = promotions.find(p => p.id === decodeURIComponent(parts[3]!))!
      promotion.status = parts[4] === 'approve' ? 'approved' : parts[4] === 'reject' ? 'rejected' : 'revoked'
      promotion.note = body.note ?? promotion.note; return { promotion: structuredClone(promotion) }
    }
    if (path === '/system-clients' && init?.method === 'POST') return { client: { ...client, ...JSON.parse(String(init.body)), key: oneTimeKey } }
    if (path === '/system-clients') return { clients: [structuredClone(client)] }
    if (path === '/system-clients/client1/rotate') return { client: { ...client, key: 'test-only-rotated-key', rotating: true } }
    if (path === '/system-clients/client1') return { client: { ...client, ...JSON.parse(String(init?.body)) } }
    throw new Error(`未定义的测试接口：${path}`)
  })
})
afterEach(async () => { wrapper?.unmount(); ElMessage.closeAll(); await flushPromises(); document.body.innerHTML = ''; vi.restoreAllMocks(); vi.clearAllMocks() })
async function start(component: any, props = {}) {
  wrapper = mount(component, { props, attachTo: document.body, global: { plugins: [ElementPlus], stubs: { ElDialog: Dialog, ElDrawer: Drawer } } })
  await flushPromises()
}
async function click(text: string) {
  const button = wrapper.findAll('button').find(b => b.text() === text)
  expect(button, text).toBeTruthy(); await button!.trigger('click'); await flushPromises()
}
async function choose(label: string, value: unknown) {
  const select = wrapper.findAllComponents(ElSelect).find(c => c.attributes('aria-label') === label || c.props('ariaLabel') === label)
  expect(select, label).toBeTruthy()
  select!.vm.$emit('update:modelValue', value); select!.vm.$emit('change', value); await flushPromises()
}
async function chooseScope(index: number, ids: string[]) {
  wrapper.findAllComponents(ElSelect)[index]!.vm.$emit('update:modelValue', ids); await flushPromises()
}

describe('项目授权与邀请', () => {
  it('修改角色和确认移除使用正确方法与编码后的用户路径', async () => {
    await start(ProjectMembersPanel, { projectId: 'p1' })
    await wrapper.get('select[aria-label="测试同事的角色"]').setValue('owner'); await flushPromises()
    expect(api).toHaveBeenCalledWith('/kb-projects/p1/members/u%2F1', { method: 'PUT', body: JSON.stringify({ role: 'owner' }) })
    await click('移除')
    expect(ElMessageBox.confirm).toHaveBeenCalled()
    expect(api).toHaveBeenCalledWith('/kb-projects/p1/members/u%2F1', { method: 'DELETE' })
    expect(wrapper.get('table').text()).not.toContain('测试同事')
  })
  it('搜索已登录用户并按选择的角色添加', async () => {
    await start(ProjectMembersPanel, { projectId: 'p1' })
    await wrapper.get('[aria-label="搜索成员用户"]').setValue('测试 & 同事'); await click('搜索用户')
    expect(api).toHaveBeenCalledWith(`/identity/users?q=${encodeURIComponent('测试 & 同事')}`)
    await wrapper.get('[aria-label="选择成员用户"]').setValue(user.id)
    await wrapper.get('[aria-label="添加成员角色"]').setValue('viewer'); await click('添加成员')
    expect(api).toHaveBeenCalledWith('/kb-projects/p1/members/u%2F1', { method: 'PUT', body: JSON.stringify({ role: 'viewer' }) })
  })
  it('生成邀请显示一次完整链接，默认七天且不传空次数，支持复制和作废', async () => {
    const storage = vi.spyOn(Storage.prototype, 'setItem')
    await start(ProjectMembersPanel, { projectId: 'p1' })
    expect(wrapper.find('[aria-label="作废邀请expired"]').exists()).toBe(false)
    await click('生成邀请链接')
    expect(api).toHaveBeenCalledWith('/kb-projects/p1/invites', { method: 'POST', body: JSON.stringify({ role: 'member', expiresInDays: 7 }) })
    expect(wrapper.text()).toContain('链接只显示这一次')
    expect((wrapper.get('[aria-label="新邀请链接"]').element as HTMLTextAreaElement).value).toBe(oneTimeUrl)
    await click('复制链接'); expect(copy).toHaveBeenCalledWith(oneTimeUrl)
    await click('已保存链接'); expect(wrapper.find('[aria-label="新邀请链接"]').exists()).toBe(false)
    await wrapper.get('[aria-label="作废邀请i1"]').trigger('click'); await flushPromises()
    expect(api).toHaveBeenCalledWith('/kb-projects/p1/invites/i1', { method: 'DELETE' })
    expect(storage).not.toHaveBeenCalled()
  })
  it('部门授权支持增加、改角色、移除，客户继承授权只读展示', async () => {
    await start(ProjectMembersPanel, { projectId: 'p1' })
    expect(wrapper.get('table').text()).toContain('测试企业')
    expect(api).toHaveBeenCalledWith('/identity/grants?resourceType=project&resourceId=p1')
    expect(wrapper.get('table[aria-label="项目成员"]').text()).not.toContain('部门')
    const inheritedList = wrapper.get('[aria-label="继承的授权"]')
    expect(inheritedList.text()).toContain('客户负责人 · 负责人 · 来自客户「客户甲」')
    expect(inheritedList.find('select, button').exists()).toBe(false)
    expect(wrapper.get('table[aria-label="部门授权"]').text()).not.toContain(user.name)
    expect(wrapper.get('[aria-label="选择授权部门"]').text()).toContain('AI解决方案部门 / 开发')
    await wrapper.get('[aria-label="选择授权部门"]').setValue('d2')
    await wrapper.get('[aria-label="部门授权角色"]').setValue('viewer'); await click('添加部门授权')
    expect(api).toHaveBeenCalledWith('/identity/grants', { method: 'POST', body: JSON.stringify({ subjectType: 'department', subjectId: 'd2', resourceType: 'project', resourceId: 'p1', role: 'viewer' }) })
    await wrapper.get(`[aria-label="${department}的授权角色"]`).setValue('member'); await flushPromises()
    expect(api).toHaveBeenCalledWith('/identity/grants', { method: 'POST', body: JSON.stringify({ subjectType: 'department', subjectId: 'd/1', resourceType: 'project', resourceId: 'p1', role: 'member' }) })
    await wrapper.get(`[aria-label="移除${department}授权"]`).trigger('click'); await flushPromises()
    expect(api).toHaveBeenCalledWith('/identity/grants/grant%2Fd1%2Fp1', { method: 'DELETE' })
    expect(wrapper.get('table[aria-label="部门授权"]').text()).not.toContain(department)
    expect(wrapper.text()).not.toContain('按部门添加')
    expect(api).not.toHaveBeenCalledWith('/identity/users/batch', expect.anything())
  })
  it('校验邀请期限和次数，失败修改角色后恢复原值', async () => {
    await start(ProjectMembersPanel, { projectId: 'p1' })
    await wrapper.get('[aria-label="邀请有效期"]').setValue('91'); await click('生成邀请链接')
    expect(wrapper.text()).toContain('有效期需要 1–90 天')
    await wrapper.get('[aria-label="邀请有效期"]').setValue('7')
    await wrapper.get('[aria-label="邀请次数上限"]').setValue('501'); await click('生成邀请链接')
    expect(wrapper.text()).toContain('次数上限需要 1–500')
    expect(api).not.toHaveBeenCalledWith('/kb-projects/p1/invites', expect.anything())
    vi.mocked(api).mockRejectedValueOnce(new Error('修改失败'))
    const role = wrapper.get('select[aria-label="测试同事的角色"]')
    await role.setValue('owner'); await flushPromises()
    expect((role.element as HTMLSelectElement).value).toBe('member')
    expect(wrapper.text()).toContain('修改失败')
  })
  it('部门授权修改失败恢复下拉框原角色', async () => {
    await start(ProjectMembersPanel, { projectId: 'p1' })
    vi.mocked(api).mockRejectedValueOnce(new Error('授权修改失败'))
    const control = wrapper.get(`[aria-label="${department}的授权角色"]`)
    await control.setValue('viewer'); await flushPromises()
    expect((control.element as HTMLSelectElement).value).toBe('owner')
    expect(wrapper.get('[role=alert]').text()).toBe('授权修改失败')
  })
})

describe('系统密钥管理', () => {
  it('创建显示一次密钥并支持复制，列表只保留公开字段，关闭后不再出现', async () => {
    const storage = vi.spyOn(Storage.prototype, 'setItem')
    await start(SystemClientsPage)
    expect(wrapper.get('table').text()).toContain('测试项目')
    await click('新建系统密钥'); await wrapper.get('[aria-label="系统名称"]').setValue('新系统')
    await chooseScope(0, ['p1', '*']); await chooseScope(1, ['p2']); await click('创建密钥')
    expect(api).toHaveBeenCalledWith('/system-clients', { method: 'POST', body: JSON.stringify({ name: '新系统', readProjects: '*', writeProjects: ['p2'] }) })
    expect(wrapper.text()).toContain('请立即保存')
    expect((wrapper.get('[aria-label="新系统密钥"]').element as HTMLTextAreaElement).value).toBe(oneTimeKey)
    expect(wrapper.get('table').text()).not.toContain(oneTimeKey)
    expect(wrapper.get('table').text()).toContain('全部项目')
    await click('复制密钥'); expect(copy).toHaveBeenCalledWith(oneTimeKey)
    await click('已保存，关闭')
    expect(wrapper.html()).not.toContain(oneTimeKey)
    await click('编辑范围'); expect(wrapper.html()).not.toContain(oneTimeKey)
    expect(storage).not.toHaveBeenCalled()
  })
  it('只有确认轮换才发送 POST，并显示新密钥与二十四小时提示', async () => {
    await start(SystemClientsPage); await click('轮换')
    expect(api).not.toHaveBeenCalledWith('/system-clients/client1/rotate', expect.anything())
    await click('取消'); await click('轮换'); await click('确认轮换')
    expect(api).toHaveBeenCalledWith('/system-clients/client1/rotate', { method: 'POST', body: '{}' })
    expect(wrapper.text()).toContain('旧密钥 24 小时内仍可用')
    expect((wrapper.get('[aria-label="新系统密钥"]').element as HTMLTextAreaElement).value).toBe('test-only-rotated-key')
    await click('已保存，关闭'); expect(wrapper.html()).not.toContain('test-only-rotated-key')
  })
  it('编辑范围和停用只传对应字段，全部项目可以改为指定项目', async () => {
    await start(SystemClientsPage); await click('编辑范围')
    await chooseScope(0, ['*']); await chooseScope(0, ['*', 'p2']); await click('保存范围')
    expect(api).toHaveBeenCalledWith('/system-clients/client1', { method: 'PATCH', body: JSON.stringify({ readProjects: ['p2'], writeProjects: [] }) })
    await click('停用')
    expect(api).toHaveBeenCalledWith('/system-clients/client1', { method: 'PATCH', body: JSON.stringify({ enabled: false }) })
    await click('启用')
    expect(api).toHaveBeenCalledWith('/system-clients/client1', { method: 'PATCH', body: JSON.stringify({ enabled: true }) })
  })
  it('创建失败保留表单并展示错误，不显示不存在的密钥', async () => {
    await start(SystemClientsPage); await click('新建系统密钥')
    await wrapper.get('[aria-label="系统名称"]').setValue('重复名称')
    vi.mocked(api).mockRejectedValueOnce(new Error('系统名称已存在')); await click('创建密钥')
    expect(wrapper.text()).toContain('系统名称已存在')
    expect(wrapper.find('[aria-label="新系统密钥"]').exists()).toBe(false)
    expect(wrapper.find('[aria-label="系统名称"]').exists()).toBe(true)
  })
})

describe('用户管理', () => {
  it('搜索与管理员、停用切换使用正确路径和独立布尔字段', async () => {
    await start(IdentityUsersPage)
    await wrapper.get('[aria-label="搜索用户"]').setValue('测试 &'); await wrapper.get('form').trigger('submit'); await flushPromises()
    expect(api).toHaveBeenCalledWith(`/identity/users?q=${encodeURIComponent('测试 &')}`)
    await wrapper.get('[aria-label="测试同事管理员"]').setValue(true); await flushPromises()
    expect(api).toHaveBeenCalledWith('/identity/users/u%2F1', { method: 'PATCH', body: JSON.stringify({ isAdmin: true }) })
    await wrapper.get('[aria-label="测试同事停用"]').setValue(true); await flushPromises()
    expect(api).toHaveBeenCalledWith('/identity/users/u%2F1', { method: 'PATCH', body: JSON.stringify({ disabled: true }) })
  })
  it('按部门 ID 或未设部门筛选，显示层级部门和有效权限标签', async () => {
    await start(IdentityUsersPage)
    expect(api).toHaveBeenCalledWith('/identity/departments')
    expect(wrapper.get('[aria-label="搜索用户"]').attributes('placeholder')).toBe('姓名、企业或用户 ID')
    expect(wrapper.get('table').text()).toContain('AI解决方案部门 · 负责人')
    expect(wrapper.get('table .inherited').text()).toBe('另一项目 · 成员')
    expect(wrapper.find('[aria-label="批量操作"]').exists()).toBe(false)
    expect(wrapper.find('[aria-label="全选"]').exists()).toBe(false)
    expect(wrapper.findAllComponents(ElOption).map(option => option.props('label'))).toContain('AI解决方案部门 / 开发')
    await choose('按部门筛选', 'd/1')
    expect(api).toHaveBeenCalledWith('/identity/users?q=&departmentId=d%2F1')
    await choose('按部门筛选', '__none__')
    expect(api).toHaveBeenCalledWith('/identity/users?q=&noDepartment=1')
    await choose('按部门筛选', '')
    expect(api).toHaveBeenCalledWith('/identity/users?q=')
  })
  it('详情里给用户改名：只传 name，列表和抽屉标题跟着变，未改动或为空时不提交', async () => {
    await start(IdentityUsersPage)
    await wrapper.get('[aria-label="查看测试同事的权限"]').trigger('click'); await flushPromises()
    const input = wrapper.get('input[aria-label="显示名"]')
    expect((input.element as HTMLInputElement).value).toBe('测试同事')
    expect(wrapper.get('[role=dialog]').text()).toContain('这个名字来自单点登录')
    const save = () => wrapper.findAll('button').find(b => b.text() === '保存名字')!
    expect(save().attributes('disabled')).toBeDefined()
    await input.setValue('   ')
    expect(save().attributes('disabled')).toBeDefined()
    const base = vi.mocked(api).getMockImplementation()!
    vi.mocked(api).mockImplementation(async (path, init) => path === '/identity/users/u%2F1' && String(init?.body).includes('"name"') ? { user: { ...structuredClone(user), name: JSON.parse(String(init!.body)).name, nameSource: 'manual' } } : base(path, init))
    await input.setValue(' 新名字 '); await wrapper.get('form.rename').trigger('submit'); await flushPromises()
    expect(api).toHaveBeenCalledWith('/identity/users/u%2F1', { method: 'PATCH', body: JSON.stringify({ name: '新名字' }) })
    expect(wrapper.get('[role=dialog]').attributes('aria-label')).toBe('新名字的权限')
    expect(wrapper.get('[role=dialog]').text()).toContain('这个名字是手动设定的，登录不会改它')
    expect(wrapper.get('table[aria-label="用户列表"]').text()).toContain('新名字')
    expect(wrapper.find('[aria-label="新名字管理员"]').exists()).toBe(true)
    expect((wrapper.get('input[aria-label="显示名"]').element as HTMLInputElement).value).toBe('新名字')
    // A refused name keeps what was typed and shows why.
    vi.mocked(api).mockRejectedValueOnce(new Error('请填写姓名或称呼，1–32 个字，不能是纯数字'))
    await wrapper.get('input[aria-label="显示名"]').setValue('12345'); await wrapper.get('form.rename').trigger('submit'); await flushPromises()
    expect(wrapper.get('[role=alert]').text()).toContain('不能是纯数字')
    expect(wrapper.get('table[aria-label="用户列表"]').text()).toContain('新名字')
  })
  it('列表每人只列前三项权限，其余收进 +N 并通向详情；企业为空不占行，操作横排', async () => {
    const base = vi.mocked(api).getMockImplementation()!
    const many = { ...structuredClone(user), enterprise: null, projects: ['甲', '乙', '丙', '丁', '戊'].map((name, i) => ({ id: `m${i}`, name: `项目${name}`, role: 'member', direct: i < 2 })) }
    vi.mocked(api).mockImplementation(async (path, init) => path.startsWith('/identity/users?') ? { users: [many] } : base(path, init))
    await start(IdentityUsersPage)
    const row = wrapper.get('table[aria-label="用户列表"] tbody tr'), cells = row.findAll('td')
    expect(cells[0]!.text()).toBe('测试同事')
    expect(cells[0]!.find('.muted').exists()).toBe(false)
    expect(cells[2]!.findAll('.el-tag').map(t => t.text())).toEqual(['项目甲 · 成员', '项目乙 · 成员', '项目丙 · 成员'])
    const more = row.get('[aria-label="查看测试同事的全部 5 项权限"]')
    expect(more.text()).toBe('+2')
    expect(more.attributes('title')).toBe('项目丁 · 成员\n项目戊 · 成员')
    // Departments and permissions are told apart by class and shape, not by position alone.
    expect(cells[1]!.findAll('.el-tag').every(t => t.classes().includes('department') && t.classes().includes('is-round'))).toBe(true)
    expect(cells[2]!.findAll('.el-tag').some(t => t.classes().includes('department') || t.classes().includes('is-round'))).toBe(false)
    expect(cells.at(-1)!.classes()).toContain('actions')
    expect(cells.at(-1)!.findAll('button').map(b => b.text())).toEqual(['详情', '记忆', '重置密码'])
    expect(wrapper.get('.users-table thead').findAll('th').map(th => th.text())).toEqual(['姓名', '部门', '有效权限', '管理员', '停用', '最近登录', '操作'])
    await more.trigger('click'); await flushPromises()
    expect(wrapper.get('[role=dialog]').attributes('aria-label')).toBe('测试同事的权限')
    expect(api).toHaveBeenCalledWith('/identity/users/u%2F1/access')
  })
  it('记忆抽屉只显示数量，不显示任何规则内容', async () => {
    const base = vi.mocked(api).getMockImplementation()!
    vi.mocked(api).mockImplementation(async (path, init) => path === '/identity/users/u%2F1/memories' ? { hasSpace: true, summary: { counts: { active: 38, forgotten: 59 }, hits: 120, latest: '2026-11-10T02:00:00Z' } } : base(path, init))
    await start(IdentityUsersPage)
    await wrapper.get('[aria-label="查看测试同事的工作记忆"]').trigger('click'); await flushPromises()
    const drawer = wrapper.get('[role="dialog"][aria-label="测试同事的工作记忆"]')
    expect(drawer.text()).toContain('只有本人能看')
    const rows = drawer.findAll('tbody tr').map(r => r.text())
    expect(rows).toEqual(['生效中38', '待本人确认0', '已发到项目0', '已忘记59'])
    expect(drawer.text()).toContain('累计被用到 120 次')
    expect(drawer.findAll('button').length).toBe(0)
    expect(drawer.find('[aria-label="我的工作记忆"]').exists()).toBe(false)
  })
  it('看自己那一行时列出自己的规则内容', async () => {
    const base = vi.mocked(api).getMockImplementation()!
    vi.mocked(api).mockImplementation(async (path, init) => path === '/identity/users/u%2F1/memories' ? { hasSpace: true, own: true, summary: { counts: { active: 1 }, hits: 2, latest: null }, memories: [{ id: 'm1', kind: '偏好', title: '汇报先说结论', body: '短句，说完就停', status: 'active' }] } : base(path, init))
    await start(IdentityUsersPage)
    await wrapper.get('[aria-label="查看测试同事的工作记忆"]').trigger('click'); await flushPromises()
    const mine = wrapper.get('[aria-label="我的工作记忆"]')
    expect(mine.text()).toContain('汇报先说结论'); expect(mine.text()).toContain('短句，说完就停'); expect(mine.text()).toContain('生效中')
  })
  it('本人在记忆抽屉里按状态筛选、修改和忘记自己的记忆；已发到项目的不给入口', async () => {
    const base = vi.mocked(api).getMockImplementation()!
    const rows = [
      { id: 'm/1', kind: '偏好', title: '汇报先说结论', body: '短句，说完就停', status: 'active' }, { id: 'm2', kind: '经验', title: '待确认的建议', body: '正文二', status: 'pending' },
      { id: 'm3', kind: '卡点', title: '已发到项目的卡点', body: '正文三', status: 'published' }, { id: 'm4', kind: '偏好', title: '早就忘了的', body: '正文四', status: 'forgotten' },
    ]
    const summary = () => ({ counts: Object.fromEntries(['active', 'pending', 'published', 'forgotten'].map(s => [s, rows.filter(r => r.status === s).length])), hits: 2, latest: null })
    vi.mocked(api).mockImplementation(async (path, init) => {
      if (path === '/identity/users/u%2F1/memories') return { hasSpace: true, own: true, editable: true, summary: summary(), memories: structuredClone(rows) }
      const match = /^\/identity\/users\/u%2F1\/memories\/(.+)$/.exec(path)
      if (!match) return base(path, init)
      const row = rows.find(r => r.id === decodeURIComponent(match[1]!))!, body = JSON.parse(String(init!.body))
      if (body.action === 'update') Object.assign(row, { title: body.title, body: body.body }); else row.status = 'forgotten'
      return { memory: structuredClone(row), summary: summary() }
    })
    await start(IdentityUsersPage)
    await wrapper.get('[aria-label="查看测试同事的工作记忆"]').trigger('click'); await flushPromises()
    const drawer = () => wrapper.get('[role="dialog"][aria-label="测试同事的工作记忆"]')
    const titles = () => drawer().findAll('table[aria-label="我的工作记忆"] tbody tr strong').map(s => s.text())
    const filter = drawer().get('select[aria-label="按状态筛选记忆"]')
    // Only what is in force by default; the filter says how many there are of each.
    expect(titles()).toEqual(['汇报先说结论'])
    expect(filter.findAll('option').map(o => o.text())).toEqual(['生效中（1）', '待本人确认（1）', '已发到项目（1）', '已忘记（1）', '全部（4）'])
    expect(drawer().text()).toContain('请在 Agent 里改')

    // Edit: title and body go up together, trimmed; the row shows what the server stored.
    await drawer().get('[aria-label="修改记忆：汇报先说结论"]').trigger('click')
    expect((filter.element as HTMLSelectElement).disabled).toBe(true)
    await drawer().get('input[aria-label="记忆标题"]').setValue(' 汇报先说结论，再说依据 '); await drawer().get('textarea[aria-label="记忆内容"]').setValue('短句')
    await click('保存')
    expect(api).toHaveBeenCalledWith('/identity/users/u%2F1/memories/m%2F1', { method: 'POST', body: JSON.stringify({ action: 'update', title: '汇报先说结论，再说依据', body: '短句' }) })
    expect(titles()).toEqual(['汇报先说结论，再说依据'])
    expect(drawer().find('input[aria-label="记忆标题"]').exists()).toBe(false)
    // An empty title or body is not sent; cancelling leaves the rule as it was.
    const edits = () => vi.mocked(api).mock.calls.filter(([path]) => path.includes('/memories/')).length
    await drawer().get('[aria-label="修改记忆：汇报先说结论，再说依据"]').trigger('click')
    await drawer().get('textarea[aria-label="记忆内容"]').setValue('   '); await click('保存')
    expect(drawer().get('[role=alert]').text()).toBe('标题和内容不能为空'); expect(edits()).toBe(1)
    await click('取消')
    expect(titles()).toEqual(['汇报先说结论，再说依据'])

    // A refused change is shown and nothing changes on the page.
    vi.mocked(api).mockRejectedValueOnce(new Error('只有本人能改自己的工作记忆'))
    await drawer().get('[aria-label="忘记记忆：汇报先说结论，再说依据"]').trigger('click'); await flushPromises()
    expect(drawer().get('[role=alert]').text()).toBe('只有本人能改自己的工作记忆'); expect(titles()).toEqual(['汇报先说结论，再说依据'])
    // Forget asks first; declining sends nothing, confirming moves the rule out of this view and updates the counts.
    vi.mocked(ElMessageBox.confirm).mockRejectedValueOnce('cancel')
    const before = edits()
    await drawer().get('[aria-label="忘记记忆：汇报先说结论，再说依据"]').trigger('click'); await flushPromises()
    expect(edits()).toBe(before)
    await drawer().get('[aria-label="忘记记忆：汇报先说结论，再说依据"]').trigger('click'); await flushPromises()
    expect(api).toHaveBeenCalledWith('/identity/users/u%2F1/memories/m%2F1', { method: 'POST', body: JSON.stringify({ action: 'forget' }) })
    expect(titles()).toEqual([]); expect(drawer().text()).toContain('这个状态下没有记忆')
    expect(drawer().findAll('table[aria-label="工作记忆数量"] tbody tr').map(r => r.text())).toEqual(['生效中0', '待本人确认1', '已发到项目1', '已忘记2'])

    // Pending ones can be changed; published and forgotten ones have no way in.
    await filter.setValue('all')
    expect(titles()).toEqual(['汇报先说结论，再说依据', '待确认的建议', '已发到项目的卡点', '早就忘了的'])
    expect(drawer().findAll('button').map(b => b.attributes('aria-label'))).toEqual(['修改记忆：待确认的建议', '忘记记忆：待确认的建议'])
    expect(drawer().findAll('table[aria-label="我的工作记忆"] tbody tr')[2]!.text()).toContain('在 Agent 里改')
  })
  it('看别人的记忆没有任何编辑入口；自己的记忆在服务不支持修改时也只读', async () => {
    const base = vi.mocked(api).getMockImplementation()!
    // Even if a response for someone else wrongly said editable, nothing can be edited without the rules themselves.
    vi.mocked(api).mockImplementation(async (path, init) => path === '/identity/users/u%2F1/memories' ? { hasSpace: true, own: false, editable: true, summary: { counts: { active: 3 }, hits: 1, latest: null } } : base(path, init))
    await start(IdentityUsersPage)
    await wrapper.get('[aria-label="查看测试同事的工作记忆"]').trigger('click'); await flushPromises()
    let drawer = wrapper.get('[role="dialog"][aria-label="测试同事的工作记忆"]')
    expect(drawer.findAll('button').length).toBe(0); expect(drawer.findAll('input, textarea, select').length).toBe(0)
    expect(drawer.find('[aria-label="我的工作记忆"]').exists()).toBe(false)
    expect(vi.mocked(api).mock.calls.some(([path, init]) => path.includes('/memories') && init?.method === 'POST')).toBe(false)
    wrapper.unmount()
    vi.mocked(api).mockImplementation(async (path, init) => path === '/identity/users/u%2F1/memories' ? { hasSpace: true, own: true, summary: { counts: { active: 1 }, hits: 0, latest: null }, memories: [{ id: 'm1', kind: '偏好', title: '汇报先说结论', body: '短句', status: 'active' }] } : base(path, init))
    await start(IdentityUsersPage)
    await wrapper.get('[aria-label="查看测试同事的工作记忆"]').trigger('click'); await flushPromises()
    drawer = wrapper.get('[role="dialog"][aria-label="测试同事的工作记忆"]')
    expect(drawer.get('[aria-label="我的工作记忆"]').text()).toContain('汇报先说结论')
    expect(drawer.findAll('button').length).toBe(0)
    expect(drawer.get('[aria-label="我的工作记忆"] thead').text()).toBe('类型内容状态')
  })
  it('详情抽屉保存多部门，负责人身份及权限来源由服务端返回', async () => {
    await start(IdentityUsersPage)
    await wrapper.get('[aria-label="查看测试同事的权限"]').trigger('click'); await flushPromises()
    expect(wrapper.get('[role=dialog]').attributes('aria-label')).toBe('测试同事的权限')
    expect(api).toHaveBeenCalledWith('/identity/users/u%2F1/access')
    expect(wrapper.get('table[aria-label="有效权限"]').text()).toContain('来自 AI解决方案部门')
    await choose('所属部门', ['d/1', 'd2']); await click('保存部门')
    expect(api).toHaveBeenCalledWith('/identity/users/u%2F1/departments', { method: 'PUT', body: JSON.stringify({ departmentIds: ['d/1', 'd2'] }) })
    expect(wrapper.get('table[aria-label="用户列表"]').text()).toContain('AI解决方案部门 · 负责人')
    expect(wrapper.get('table[aria-label="用户列表"]').text()).toContain('开发')
    expect(vi.mocked(api).mock.calls.filter(([path]) => path.endsWith('/access'))).toHaveLength(2)
    await choose('所属部门', []); await click('保存部门')
    expect(api).toHaveBeenCalledWith('/identity/users/u%2F1/departments', { method: 'PUT', body: JSON.stringify({ departmentIds: [] }) })
  })
  it('直接授权使用来源角色，修改或删除后重新读取有效权限而不抹掉继承', async () => {
    await start(IdentityUsersPage)
    await wrapper.get('[aria-label="查看测试同事的权限"]').trigger('click'); await flushPromises()
    const control = wrapper.get('select[aria-label="测试项目的直接授权"]')
    expect((control.element as HTMLSelectElement).value).toBe('viewer')
    expect((wrapper.get('select[aria-label="另一项目的直接授权"]').element as HTMLSelectElement).value).toBe('none')
    await control.setValue('member'); await flushPromises()
    expect(api).toHaveBeenCalledWith('/kb-projects/p1/members/u%2F1', { method: 'PUT', body: JSON.stringify({ role: 'member' }) })
    expect(wrapper.get('table[aria-label="有效权限"]').text()).toContain('直接授权：member')
    await control.setValue('none'); await flushPromises()
    expect(api).toHaveBeenCalledWith('/kb-projects/p1/members/u%2F1', { method: 'DELETE' })
    expect(wrapper.get('table[aria-label="用户列表"]').text()).toContain('测试项目 · 负责人')
    expect(wrapper.get('table[aria-label="有效权限"]').text()).not.toContain('直接授权：')
    expect(wrapper.get('table[aria-label="用户列表"] .inherited').text()).toBe('测试项目 · 负责人')
    expect(vi.mocked(api).mock.calls.filter(([path]) => path.endsWith('/access'))).toHaveLength(3)
    await wrapper.get('[aria-label="搜索项目"]').setValue('另一')
    expect(wrapper.find('select[aria-label="测试项目的直接授权"]').exists()).toBe(false)
  })
  it.each(['管理员', '停用'])('%s 修改失败恢复原状态并显示错误', async label => {
    await start(IdentityUsersPage)
    vi.mocked(api).mockRejectedValueOnce(new Error('没有管理权限'))
    const control = wrapper.get(`[aria-label="测试同事${label}"]`)
    await control.setValue(true); await flushPromises()
    expect((control.element as HTMLInputElement).checked).toBe(false)
    expect(wrapper.text()).toContain('没有管理权限')
  })
  it('权限读取失败时禁用直接授权，重试成功后允许修改', async () => {
    await start(IdentityUsersPage)
    vi.mocked(api).mockRejectedValueOnce(new Error('权限暂不可读'))
    await wrapper.get('[aria-label="查看测试同事的权限"]').trigger('click'); await flushPromises()
    expect(wrapper.get('[role=alert]').text()).toBe('权限暂不可读')
    expect(wrapper.get('[aria-label="测试项目的直接授权"]').attributes('disabled')).toBeDefined()
    await click('重新读取权限')
    expect(wrapper.find('[role=alert]').exists()).toBe(false)
    expect(wrapper.get('[aria-label="测试项目的直接授权"]').attributes('disabled')).toBeUndefined()
    vi.mocked(api).mockRejectedValueOnce(new Error('直接授权修改失败'))
    const control = wrapper.get('[aria-label="测试项目的直接授权"]')
    await control.setValue('owner'); await flushPromises()
    expect((control.element as HTMLSelectElement).value).toBe('viewer')
    expect(wrapper.get('[role=alert]').text()).toBe('直接授权修改失败')
  })
})

describe('部门管理', () => {
  async function selectRoot() {
    await wrapper.get(`[aria-label="选择部门${department}"]`).trigger('click'); await flushPromises()
  }
  it('树可折叠，新建根部门与下级部门传正确的 parentId', async () => {
    await start(DepartmentsPage)
    await wrapper.get(`[aria-label="收起${department}"]`).trigger('click')
    expect(wrapper.find(`[aria-label="选择部门${department} / 开发"]`).exists()).toBe(false)
    await wrapper.get(`[aria-label="展开${department}"]`).trigger('click')
    expect(wrapper.find(`[aria-label="选择部门${department} / 开发"]`).exists()).toBe(true)
    await click('新建部门'); await wrapper.get('[aria-label="新部门名称"]').setValue('运营部'); await click('创建部门')
    expect(api).toHaveBeenCalledWith('/identity/departments', { method: 'POST', body: JSON.stringify({ name: '运营部', parentId: null }) })
    expect(wrapper.get('[aria-label="部门树"]').text()).toContain('运营部')
    await selectRoot(); await click('新建下级部门')
    await wrapper.get('[aria-label="新部门名称"]').setValue('测试组'); await click('创建部门')
    expect(api).toHaveBeenCalledWith('/identity/departments', { method: 'POST', body: JSON.stringify({ name: '测试组', parentId: 'd/1' }) })
  })
  it('移动排除自身和下级，可改名称及上级，删除冲突直接显示后端错误', async () => {
    await start(DepartmentsPage); await selectRoot()
    const parent = wrapper.get('[aria-label="上级部门"]')
    expect(parent.findAll('option').map(o => o.attributes('value'))).toEqual(['', 'd3'])
    await wrapper.get('[aria-label="部门名称"]').setValue('解决方案部'); await parent.setValue('d3'); await click('保存部门信息')
    expect(api).toHaveBeenCalledWith('/identity/departments/d%2F1', { method: 'PATCH', body: JSON.stringify({ name: '解决方案部', parentId: 'd3' }) })
    expect(wrapper.find('[aria-label="选择部门业务部 / 解决方案部 / 开发"]').exists()).toBe(true)
    vi.mocked(api).mockRejectedValueOnce(new Error('部门仍有下级部门，不能删除')); await click('删除部门')
    expect(ElMessageBox.confirm).toHaveBeenCalled()
    expect(wrapper.get('[role=alert]').text()).toBe('部门仍有下级部门，不能删除')
    expect(wrapper.find('[aria-label="解决方案部详情"]').exists()).toBe(true)
    await click('删除部门')
    expect(api).toHaveBeenCalledWith('/identity/departments/d%2F1', { method: 'DELETE' })
    expect(wrapper.find('[aria-label="解决方案部详情"]').exists()).toBe(false)
  })
  it('成员身份更新与移出使用编码路径，搜索用户后可重新添加负责人', async () => {
    await start(DepartmentsPage); await selectRoot()
    await wrapper.get('[aria-label="测试同事的部门身份"]').setValue('head'); await flushPromises()
    expect(api).toHaveBeenCalledWith('/identity/departments/d%2F1/members/u%2F1', { method: 'PUT', body: JSON.stringify({ role: 'head' }) })
    await wrapper.get('[aria-label="移出测试同事"]').trigger('click'); await flushPromises()
    expect(api).toHaveBeenCalledWith('/identity/departments/d%2F1/members/u%2F1', { method: 'DELETE' })
    expect(wrapper.get('table[aria-label="部门成员"]').text()).not.toContain(user.name)
    await wrapper.get('[aria-label="搜索部门成员"]').setValue('测试 & 同事'); await click('搜索用户')
    expect(api).toHaveBeenCalledWith(`/identity/users?q=${encodeURIComponent('测试 & 同事')}`)
    await wrapper.get('[aria-label="选择部门成员"]').setValue(user.id)
    await wrapper.get('[aria-label="新增部门成员身份"]').setValue('head'); await click('添加成员')
    expect(wrapper.get('table[aria-label="部门成员"]').text()).toContain(user.name)
    expect((wrapper.get('[aria-label="测试同事的部门身份"]').element as HTMLSelectElement).value).toBe('head')
    vi.mocked(api).mockRejectedValueOnce(new Error('身份修改失败'))
    await wrapper.get('[aria-label="测试同事的部门身份"]').setValue('member'); await flushPromises()
    expect((wrapper.get('[aria-label="测试同事的部门身份"]').element as HTMLSelectElement).value).toBe('head')
    expect(wrapper.get('[role=alert]').text()).toBe('身份修改失败')
  })
  it('授权列表改角色和删除；项目排除部门空间，客户去重并按名称授权', async () => {
    await start(DepartmentsPage); await selectRoot()
    expect(api).toHaveBeenCalledWith('/identity/grants?subjectType=department&subjectId=d%2F1')
    const resource = wrapper.get('[aria-label="授权资源"]')
    expect(resource.findAll('option').map(o => o.attributes('value'))).toEqual(['', 'p1', 'p2'])
    await wrapper.get('[aria-label="测试项目的授权角色"]').setValue('viewer'); await flushPromises()
    expect(api).toHaveBeenCalledWith('/identity/grants', { method: 'POST', body: JSON.stringify({ subjectType: 'department', subjectId: 'd/1', resourceType: 'project', resourceId: 'p1', role: 'viewer' }) })
    await wrapper.get('[aria-label="删除测试项目授权"]').trigger('click'); await flushPromises()
    expect(api).toHaveBeenCalledWith('/identity/grants/grant%2Fd1%2Fp1', { method: 'DELETE' })
    await resource.setValue('p2'); await wrapper.get('[aria-label="新增授权角色"]').setValue('member'); await click('添加授权')
    expect(api).toHaveBeenCalledWith('/identity/grants', { method: 'POST', body: JSON.stringify({ subjectType: 'department', subjectId: 'd/1', resourceType: 'project', resourceId: 'p2', role: 'member' }) })
    await wrapper.get('[aria-label="授权资源类型"]').setValue('client')
    expect(resource.findAll('option').map(o => o.attributes('value'))).toEqual(['', '客户甲'])
    await resource.setValue('客户甲'); await wrapper.get('[aria-label="新增授权角色"]').setValue('owner'); await click('添加授权')
    expect(api).toHaveBeenCalledWith('/identity/grants', { method: 'POST', body: JSON.stringify({ subjectType: 'department', subjectId: 'd/1', resourceType: 'client', resourceId: '客户甲', role: 'owner' }) })
    expect(wrapper.get('table[aria-label="部门获得的授权"]').text()).toContain('客户甲')
  })
  it('开通空间传空对象，显示返回的空间名且不再显示开通按钮', async () => {
    await start(DepartmentsPage); await selectRoot(); await click('开通部门空间')
    expect(api).toHaveBeenCalledWith('/identity/departments/d%2F1/space', { method: 'POST', body: '{}' })
    expect(wrapper.text()).toContain('AI部门空间')
    expect(wrapper.text()).toContain('本部门及下级成员默认可写，负责人可管理，上级部门只读')
    expect(wrapper.findAll('button').some(b => b.text() === '开通部门空间')).toBe(false)
    expect(wrapper.get('[aria-label="授权资源"]').text()).not.toContain('AI部门空间')
    await wrapper.get('[aria-label="选择部门业务部"]').trigger('click'); await flushPromises()
    expect(wrapper.get('[aria-label="业务部详情"]').text()).toContain('业务部空间')
    expect(wrapper.findAll('button').some(b => b.text() === '开通部门空间')).toBe(false)
  })
  it('取消删除不发送写请求', async () => {
    await start(DepartmentsPage); await selectRoot()
    vi.mocked(ElMessageBox.confirm).mockRejectedValueOnce('cancel'); await click('删除部门')
    expect(api).not.toHaveBeenCalledWith('/identity/departments/d%2F1', { method: 'DELETE' })
  })
  it('切换部门后忽略前一个部门迟到的成员响应', async () => {
    await start(DepartmentsPage)
    const base = vi.mocked(api).getMockImplementation()!
    let resolveMembers!: (value: unknown) => void
    vi.mocked(api).mockImplementation((path, init) => path === '/identity/departments/d%2F1/members'
      ? new Promise(resolve => { resolveMembers = resolve }) : base(path, init))
    await selectRoot()
    await wrapper.get(`[aria-label="选择部门${department} / 开发"]`).trigger('click'); await flushPromises()
    resolveMembers({ members: [{ userId: user.id, role: 'head', user }] }); await flushPromises()
    expect(wrapper.find('[aria-label="开发详情"]').exists()).toBe(true)
    expect(wrapper.get('table[aria-label="部门成员"]').text()).not.toContain(user.name)
  })
})

describe('晋升管理', () => {
  it('默认待确认，标题可展开 URI，确认后移出待确认列表', async () => {
    await start(PromotionsPage)
    expect(api).toHaveBeenCalledWith('/identity/promotions?status=pending')
    expect(wrapper.text()).toContain('确认后，这条内容对晋升范围内的人只读可见')
    expect(wrapper.text()).toContain('公司'); expect(wrapper.text()).toContain(department)
    expect(wrapper.text()).not.toContain(promotionFixture.uri)
    await click('项目规则'); expect(wrapper.get('code').text()).toBe(promotionFixture.uri)
    await wrapper.get('[aria-label="确认项目规则"]').trigger('click'); await flushPromises()
    expect(api).toHaveBeenCalledWith('/identity/promotions/promotion%2F1/approve', { method: 'POST', body: '{}' })
    expect(wrapper.find('[aria-label="确认项目规则"]').exists()).toBe(false)
    await click('已晋升')
    expect(api).toHaveBeenCalledWith('/identity/promotions?status=approved')
    expect(wrapper.find('[aria-label="撤回项目规则"]').exists()).toBe(true)
  })
  it('驳回先询问原因，提交 note 后可在已驳回查看', async () => {
    await start(PromotionsPage)
    await wrapper.get('[aria-label="驳回部门规则"]').trigger('click'); await flushPromises()
    expect(ElMessageBox.prompt).toHaveBeenCalled()
    expect(api).toHaveBeenCalledWith('/identity/promotions/promotion2/reject', { method: 'POST', body: JSON.stringify({ note: '请完善说明' }) })
    await click('已驳回')
    expect(api).toHaveBeenCalledWith('/identity/promotions?status=rejected')
    expect(wrapper.get('table').text()).toContain('请完善说明')
    expect(wrapper.find('[aria-label="驳回部门规则"]').exists()).toBe(false)
  })
  it('撤回先确认，取消不请求，成功后可在已撤回查看', async () => {
    await start(PromotionsPage); await click('已晋升')
    vi.mocked(ElMessageBox.confirm).mockRejectedValueOnce('cancel')
    await wrapper.get('[aria-label="撤回已分享规则"]').trigger('click'); await flushPromises()
    expect(api).not.toHaveBeenCalledWith('/identity/promotions/promotion3/revoke', expect.anything())
    await wrapper.get('[aria-label="撤回已分享规则"]').trigger('click'); await flushPromises()
    expect(api).toHaveBeenCalledWith('/identity/promotions/promotion3/revoke', { method: 'POST', body: '{}' })
    await click('已撤回')
    expect(api).toHaveBeenCalledWith('/identity/promotions?status=revoked')
    expect(wrapper.get('table').text()).toContain('已分享规则')
  })
  it('驳回取消时不提交；确认失败保留记录并显示错误', async () => {
    await start(PromotionsPage)
    vi.mocked(ElMessageBox.prompt).mockRejectedValueOnce('cancel'); await click('驳回')
    expect(api).not.toHaveBeenCalledWith('/identity/promotions/promotion%2F1/reject', expect.anything())
    vi.mocked(api).mockRejectedValueOnce(new Error('没有审批权限')); await click('确认')
    expect(wrapper.get('[role=alert]').text()).toBe('没有审批权限')
    expect(wrapper.find('[aria-label="确认项目规则"]').exists()).toBe(true)
  })
})

describe('本地账号：新建用户、重置密码', () => {
  afterEach(() => wrapper?.unmount())
  it('新建用户：带初始密码只发登录名、显示名和密码；选设置链接就不发密码，建好显示一次性链接', async () => {
    await start(IdentityUsersPage)
    const base = vi.mocked(api).getMockImplementation()!
    vi.mocked(api).mockImplementation(async (path, init) => path === '/identity/users' && init?.method === 'POST'
      ? { user: { ...structuredClone(user), id: 'u2', name: JSON.parse(String(init.body)).name }, ...(JSON.parse(String(init.body)).link ? { setupUrl: 'https://example.invalid/api/ov-platform/auth/login?setup=zyp_test' } : {}) }
      : base(path, init))
    await wrapper.get('[data-testid="create-user"]').trigger('click'); await flushPromises()
    const form = () => wrapper.get('form[aria-label="新建用户"]')
    await wrapper.get('input[aria-label="登录名"]').setValue('zhang.san')
    await wrapper.get('input[aria-label="显示名"]').setValue('张三')
    await wrapper.get('input[aria-label="初始密码"]').setValue('short')
    await form().trigger('submit'); await flushPromises()
    expect(wrapper.get('[role=dialog][aria-label="新建用户"]').text()).toContain('初始密码至少 8 位')
    expect(api).not.toHaveBeenCalledWith('/identity/users', expect.anything())
    await wrapper.get('input[aria-label="初始密码"]').setValue('first-password')
    await form().trigger('submit'); await flushPromises()
    expect(api).toHaveBeenCalledWith('/identity/users', { method: 'POST', body: JSON.stringify({ login: 'zhang.san', name: '张三', password: 'first-password' }) })
    expect(wrapper.get('[data-testid="create-result"]').text()).toContain('第一次登录时要改成自己的密码')
    await click('再建一个')
    await wrapper.get('input[aria-label="登录名"]').setValue('li.si@example.com')
    await wrapper.get('input[aria-label="显示名"]').setValue('李四')
    await wrapper.get('input[value="link"]').setValue(true)
    expect(wrapper.find('input[aria-label="初始密码"]').exists()).toBe(false)
    await form().trigger('submit'); await flushPromises()
    expect(api).toHaveBeenCalledWith('/identity/users', { method: 'POST', body: JSON.stringify({ login: 'li.si@example.com', name: '李四', link: true }) })
    expect(wrapper.get('[data-testid="create-result"] code').text()).toBe('https://example.invalid/api/ov-platform/auth/login?setup=zyp_test')
  })
  it('重置密码：默认生成临时密码，只显示这一次；还没有登录名的人要先填一个', async () => {
    await start(IdentityUsersPage)
    const base = vi.mocked(api).getMockImplementation()!
    vi.mocked(api).mockImplementation(async (path, init) => path === '/identity/users/u%2F1/password'
      ? { temporaryPassword: 'Tmp-Only-Once-123', account: { login: 'ce.shi', email: null, hasPassword: true, mustChangePassword: true } }
      : base(path, init))
    await wrapper.get('[aria-label="重置测试同事的密码"]').trigger('click'); await flushPromises()
    const form = () => wrapper.get('form[aria-label="重置密码"]')
    await form().trigger('submit'); await flushPromises()
    expect(wrapper.get('[role=dialog][aria-label="重置测试同事的密码"]').text()).toContain('这个人还没有登录名')
    await wrapper.get('form[aria-label="重置密码"] input[aria-label="登录名"]').setValue('ce.shi')
    await form().trigger('submit'); await flushPromises()
    expect(api).toHaveBeenCalledWith('/identity/users/u%2F1/password', { method: 'POST', body: JSON.stringify({ mode: 'temporary', login: 'ce.shi' }) })
    expect(wrapper.get('[data-testid="reset-result"] code').text()).toBe('Tmp-Only-Once-123')
    // The list now shows the login name and that the password must be changed.
    expect(wrapper.get('table[aria-label="用户列表"] td.name').text()).toContain('登录名 ce.shi · 下次登录要改密码')
  })
})