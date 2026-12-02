// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import ElementPlus, { ElMessage, ElSelect } from 'element-plus'
import { defineComponent } from 'vue'
import { spaceProjectIds, spaceInProject } from './project-space-types'
import ProjectWorkspace from './ProjectWorkspace.vue'
import KnowledgeBaseProjectDialogs from './KnowledgeBaseProjectDialogs.vue'
import { api, download } from './api'
import { setLocale } from '../i18n'

vi.mock('./api', () => ({ api: vi.fn(), download: vi.fn() }))
let wrapper: ReturnType<typeof mount>
let spaces: any[]
let projects: any[]
let activeMenu: HTMLElement | null = null
vi.spyOn(ElMessage, 'warning')
vi.spyOn(ElMessage, 'error')
const summary = (id: string, name: string) => {
  const rows = spaces.filter(s => spaceInProject(s, id))
  return { id, name, description: '', revision: 1, count: rows.length, importedCount: rows.filter(s => s.status === 'imported').length, availableCount: rows.filter(s => s.status === 'imported').length, unimportedCount: rows.filter(s => s.status === 'unimported').length, errorCount: rows.filter(s => s.status === 'error').length }
}
beforeEach(() => {
  // These cases check the Chinese words.
  setLocale('zh-CN')
  spaces = [
    { spaceId: 's1', name: '会议纪要', status: 'imported', projectId: 'p1', projectName: '示例咖啡试点', bindingRevision: 4 },
    { spaceId: 's2', name: '交付归档', status: 'unimported', projectId: 'p1', projectName: '示例咖啡试点', bindingRevision: 2 },
    { spaceId: 's3', name: '团队指南', status: 'unimported', projectId: null, projectName: '通用项目', bindingRevision: 0 },
  ].map(s => ({ description: '', spaceType: 'team', visibility: 'private', lastDiscoveredAt: null, lastRun: null, targetUri: null, ...s }))
  projects = [{ id: 'general', name: '通用项目' }, { id: 'p1', name: '示例咖啡试点' }]
  vi.mocked(api).mockImplementation(async (path, init) => {
    if (path === '/kb-projects' && !init?.method) return { spaces: structuredClone(spaces), projects: projects.map(p => summary(p.id, p.name)) }
    if (path === '/projects') return { projects: projects.filter(p => p.id !== 'general').map(p => summary(p.id, p.name)) }
    if (path.endsWith('/plugins') && !init?.method) return { plugins: [] }
    if (path === '/kb-projects' && init?.method === 'POST') { const body = JSON.parse(String(init.body)); const project = { ...summary('p2', body.name), description: body.description }; projects.push(project); return { project } }
    if (path === '/kb-projects/p1' && init?.method === 'DELETE') { projects = projects.filter(p => p.id !== 'p1'); spaces.forEach(s => { if (s.projectId === 'p1') { s.projectId = null; s.projectName = '通用项目' } }); return { deleted: true, released: 2 } }
    return {}
  })
  vi.mocked(download).mockResolvedValue({ blob: new Blob(['zip']), fileName: 'project.zip' })
  URL.createObjectURL = vi.fn(() => 'blob:test')
  URL.revokeObjectURL = vi.fn()
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
})
afterEach(async () => { wrapper?.unmount(); ElMessage.closeAll(); await flushPromises(); document.body.innerHTML = ''; activeMenu = null; window.history.replaceState(null, '', '/'); vi.clearAllMocks() })
const Dialog = defineComponent({ props: ['modelValue', 'title'], template: '<section v-if="modelValue" role="dialog" :aria-label="title"><slot/><slot name="footer"/></section>' })
async function startManagement(props = {}) { wrapper = mount(ProjectWorkspace, { props, attachTo: document.body, global: { plugins: [ElementPlus], stubs: { ElDialog: Dialog } } }); await flushPromises() }
async function click(text: string, scope: ParentNode = document) {
  const target = Array.from((activeMenu || scope).querySelectorAll('button,[role="menuitem"]')).find(el => el.textContent?.trim() === text) as HTMLElement | undefined
  activeMenu = null
  expect(target, `button ${text}`).toBeTruthy(); target!.click(); await flushPromises()
}
async function more(name: string) { const button = wrapper.get(`button[aria-label="${name}的更多操作"]`); await button.trigger('click'); await flushPromises(); activeMenu = document.getElementById(button.attributes('aria-controls')) }
async function chooseProjects(ids: string[]) { wrapper.findComponent(KnowledgeBaseProjectDialogs).findComponent(ElSelect).vm.$emit('update:modelValue', ids); await flushPromises() }
function cards() { return wrapper.findAll('.space-card').map(c => c.text()) }
async function input(label: string, value: string) { const el = document.querySelector(`[aria-label="${label}"]`) as HTMLInputElement; expect(el).toBeTruthy(); el.value = value; el.dispatchEvent(new Event('input', { bubbles: true })); await flushPromises() }

describe('知识库项目交互', () => {
  it('创建后选中新项目', async () => {
    await startManagement(); await click('创建项目'); await input('项目名称', '  新项目  '); await input('客户', '示例组织'); await click('确认创建')
    expect(wrapper.get('.detail-heading').text()).toContain('新项目')
  })
  it('删除项目确认解释资源保留、凭据失效和在途请求，删除后返回项目列表', async () => {
    await startManagement(); await wrapper.get('[aria-label="项目更多操作"]').trigger('click'); await flushPromises(); await click('删除项目')
    expect(document.body.textContent).toContain('OpenViking 中的资料会保留'); expect(document.body.textContent).toContain('在途请求')
    await click('确认删除项目'); expect(api).toHaveBeenCalledWith('/kb-projects/p1', expect.objectContaining({ method: 'DELETE', body: JSON.stringify({ expectedRevision: 1 }) })); expect(wrapper.get('.project-workspace').text()).toContain('还没有项目')
    expect(spaces.every(space => !space.projectId)).toBe(true)
  })
  it('名称按 Unicode 字符计数并做 NFC 规范化，编辑携带项目版本', async () => {
    await startManagement(); await click('创建项目'); await input('项目名称', '😀'.repeat(81)); await click('确认创建')
    expect(wrapper.get('[role="alert"].project-form-error').text()).toContain('1–80')
    await input('项目名称', ' e\u0301😀 '); await click('确认创建')
    // Without a client the project could hold nothing, so it is not created.
    expect(wrapper.get('[role="alert"].project-form-error').text()).toContain('请填写客户')
    expect(api).not.toHaveBeenCalledWith('/kb-projects', expect.objectContaining({ method: 'POST' }))
    await input('客户', ' 示例组织 '); await click('确认创建')
    expect(api).toHaveBeenCalledWith('/kb-projects', expect.objectContaining({ body: JSON.stringify({ name: 'é😀', description: '', client: '示例组织', industry: '' }) }))
    await wrapper.findAll('.project-option').find(b => b.text().includes('示例咖啡试点'))!.trigger('click'); await flushPromises(); await click('编辑')
    await input('项目名称', '更新项目'); await input('客户', ' 示例咖啡 '); await input('行业', '咖啡'); await click('保存修改')
    expect(api).toHaveBeenCalledWith('/kb-projects/p1', expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ name: '更新项目', description: '', client: '示例咖啡', industry: '咖啡', expectedRevision: 1, listing: 'department' }) }))
  })
  it('较晚到达的旧列表不会覆盖创建后的新项目及卡片', async () => {
    let finish!: (value: any) => void
    const stale = { spaces: structuredClone(spaces), projects: projects.map(p => summary(p.id, p.name)) }
    vi.mocked(api).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    await startManagement(); await click('创建项目'); await input('项目名称', '并发项目'); await input('客户', '示例组织'); await click('确认创建')
    finish(stale); await flushPromises()
    expect(wrapper.get('.detail-heading').text()).toContain('并发项目')
  })
  it('创建后的刷新尚未完成时离开页面，不再发出跳回资源页的路由事件', async () => {
    await startManagement()
    const base = vi.mocked(api).getMockImplementation()!
    let finish!: (value: any) => void
    vi.mocked(api).mockImplementation((path, init) => path === '/kb-projects' && !init?.method ? new Promise(resolve => { finish = resolve }) : base(path, init))
    await click('创建项目'); await input('项目名称', '离开页面'); await input('客户', '示例组织'); await click('确认创建')
    wrapper.unmount(); window.history.replaceState(null, '', '/?ovPage=settings'); finish({ spaces, projects: projects.map(p => summary(p.id, p.name)) }); await flushPromises()
    expect(window.location.search).toBe('?ovPage=settings')
  })
  it('项目工作台提供绑定及 Skill 操作，项目切换不修改资源页查询', async () => {
    window.history.replaceState(null, '', '/?kbProject=p1&kbQ=会议&keep=1')
    await startManagement()
    expect(wrapper.get('.project-list').text()).toContain('示例咖啡试点')
    expect(wrapper.text()).not.toContain('知识库归属')
    expect(wrapper.text()).toContain('知识库')
    expect(wrapper.text()).toContain('下载项目 Skill')
    expect(wrapper.text()).not.toContain('项目收支')
    await wrapper.get('#tab-spaces').trigger('click'); await flushPromises()
    await wrapper.get('#tab-overview').trigger('click')
    expect(window.location.search).toBe('?kbProject=p1&kbQ=%E4%BC%9A%E8%AE%AE&keep=1')
    expect(api).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ method: expect.anything() }))
  })
  it('项目加载失败提供重试，不把失败展示成空项目列表', async () => {
    vi.mocked(api).mockRejectedValueOnce(new Error('服务暂不可用'))
    wrapper = mount(ProjectWorkspace, { global: { plugins: [ElementPlus] } }); await flushPromises()
    expect(wrapper.text()).toContain('项目加载失败：服务暂不可用')
    expect(wrapper.text()).not.toContain('还没有项目')
    await wrapper.findAll('button').find(b => b.text() === '重新加载')!.trigger('click'); await flushPromises()
    expect(wrapper.get('.project-list').text()).toContain('示例咖啡试点')
    expect(wrapper.text()).not.toContain('项目加载失败')
  })

})
