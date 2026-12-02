// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { defineComponent } from 'vue'
import ElementPlus, { ElMessage, ElMessageBox } from 'element-plus'
import ProjectWorkspace from './ProjectWorkspace.vue'
import ProjectPluginsPanel from './ProjectPluginsPanel.vue'
import { api } from './api'
import { setLocale } from '../i18n'
import type { ProjectPlugin, KnowledgeBaseProject } from './knowledge-base-project-types'
import githubIssues from '../../../server/plugins/github-issues.json'
import openMeteo from '../../../server/plugins/open-meteo-weather.json'
import icsCalendar from '../../../server/plugins/ics-calendar.json'

vi.mock('./api', () => ({ api: vi.fn(), download: vi.fn() }))
let wrapper: ReturnType<typeof mount>
let plugins: ProjectPlugin[]
let projects: KnowledgeBaseProject[]
const Dialog = defineComponent({ props: ['modelValue', 'title'], template: '<section v-if="modelValue" role="dialog" :aria-label="title"><slot/><slot name="footer"/></section>' })
const Members = defineComponent({ props: ['projectId'], template: '<div>成员面板</div>' })
const project = (id: string, name: string, extra: Partial<KnowledgeBaseProject> = {}): KnowledgeBaseProject => ({ id, name, description: '', revision: 1, count: 0, importedCount: 0, availableCount: 0, unimportedCount: 0, errorCount: 0, ...extra })
beforeEach(() => {
  // These cases check the Chinese words.
  setLocale('zh-CN')
  projects = [project('general', '通用项目'), project('p1', '示例咖啡试点', { client: '示例咖啡', industry: '咖啡', description: '早餐推广', count: 2, availableCount: 1, errorCount: 1, productLineCount: 3 }), project('p2', '新项目', { client: '客户乙' }), project('d1', '开发空间', { departmentId: 'dept' })]
  plugins = [
    { id: 'a', name: '插件甲', description: '查询数据', owner: '数据组', available: true, projectParams: { account: { type: 'string', description: '账户标识' }, token: { type: 'string', secret: true } }, binding: { enabled: true, params: { account: 'account-1', token: { $secret: true } } } },
    { id: 'b', name: '插件乙', description: '', available: false, reason: '服务未配置', projectParams: { limit: { type: 'integer', default: 10 } }, binding: { enabled: false, params: { limit: 10 } } },
    { id: 'c', name: '插件丙', description: '', available: true, projectParams: { account: { type: 'string' } }, binding: null },
  ]
  vi.mocked(api).mockImplementation(async (path, init) => {
    if (path === '/kb-projects') return { projects: structuredClone(projects), spaces: [
      { spaceId: 's1', name: '项目会议', status: 'imported', projectIds: ['p1'], bindingRevision: 1 },
      { spaceId: 's2', name: '共享规范', status: 'error', projectIds: ['p1', 'p2'], bindingRevision: 2 },
      { spaceId: 's3', name: '其他资料', status: 'unimported', projectIds: ['p2'], bindingRevision: 1 },
    ] }
    if (path.endsWith('/plugins')) return { plugins: structuredClone(plugins) }
    if (path === '/kb-projects/p1/notes') return { truncated: false, entries: [
      { uri: 'viking://resources/客户/示例咖啡/示例咖啡试点/沉淀/卡点/投放/2026-11-08_含今天查询报502', date: '2026-11-08', title: '含今天查询报502', directory: '卡点/投放', updatedAt: '2026-11-08T03:00:00Z', shares: [{ target: 'company', departmentName: null }] },
      { uri: 'viking://resources/客户/示例咖啡/示例咖啡试点/沉淀/2026-11-06_客户会纪要', date: '2026-11-06', title: '客户会纪要', directory: '', kind: '会议纪要', updatedAt: '2026-11-06T05:00:00Z' },
      { uri: 'viking://resources/客户/示例咖啡/示例咖啡试点/沉淀/2026-10-20_早期资料', date: '2026-10-20', title: '早期资料', directory: '', updatedAt: '2026-10-20T05:00:00Z' },
    ] }
    if (path === '/kb-projects/d1/notes') return { truncated: false, entries: [], sharedIn: [
      { uri: 'viking://resources/客户/北山酒店/北山酒店/沉淀/2026-11-07_早餐场景结论', title: '早餐场景结论', date: '2026-11-07', from: '北山酒店', requestedBy: '李四', sharedAt: '2026-11-08T02:00:00Z' },
    ] }
    if (path.startsWith('/kb-projects/d1/notes/read?uri=')) return { uri: decodeURIComponent(path.split('uri=')[1]!), date: '2026-11-07', title: '早餐场景结论', directory: '', from: '北山酒店', tags: ['来源人=李四'], content: '早餐主推套餐。', truncated: false }
    if (path.startsWith('/kb-projects/p1/notes/read?uri=')) return { uri: decodeURIComponent(path.split('uri=')[1]!), date: '2026-11-06', title: '客户会纪要', directory: '', tags: ['type=原料', 'kind=会议纪要', '来源人=李小安'], content: '# 客户会纪要\n\n会上确认了**平均分配**。', truncated: false }
    if (init?.method === 'PUT' && path.includes('/plugins/')) {
      const p = plugins.find(p => path.endsWith('/' + p.id))!
      const body = JSON.parse(String(init.body))
      p.binding = { enabled: body.enabled, params: Object.fromEntries(Object.entries(body.params).map(([key, value]) => [key, p.projectParams[key]?.secret ? { $secret: true } : value])) }
      return { plugin: structuredClone(p) }
    }
    throw new Error(`未模拟接口：${path}`)
  })
})
afterEach(() => { wrapper?.unmount(); ElMessage.closeAll(); document.body.innerHTML = ''; vi.clearAllMocks() })
async function start(panel = false) {
  wrapper = panel
    ? mount(ProjectPluginsPanel, { props: { projectId: 'p1', projectName: '示例咖啡试点' }, attachTo: document.body, global: { plugins: [ElementPlus] } })
    : mount(ProjectWorkspace, { attachTo: document.body, global: { plugins: [ElementPlus], stubs: { ElDialog: Dialog, ProjectMembersPanel: Members } } })
  await flushPromises()
}
const putCalls = () => vi.mocked(api).mock.calls.filter(([, init]) => init?.method === 'PUT')
async function select(name: string) { await wrapper.findAll('.project-option').find(b => b.text().includes(name))!.trigger('click'); await flushPromises() }
async function tab(name: string) { await wrapper.get(`#tab-${name}`).trigger('click'); await flushPromises() }

describe('项目工作台', () => {
  it('项目和部门空间分组，排除通用项目，按名称、客户、说明搜索并默认选中首项', async () => {
    await start()
    const list = wrapper.get('.desktop-projects')
    expect(list.findAll('h3').map(h => h.text())).toEqual(['项目', '部门空间'])
    expect(list.text()).not.toContain('通用项目')
    expect(list.findAll('.project-option')).toHaveLength(3)
    expect(list.findAll('.project-option')[0]!.attributes('aria-pressed')).toBe('true')
    expect(wrapper.get('.detail-heading h2').text()).toBe('示例咖啡试点')
    const input = wrapper.get('input[aria-label="搜索项目"]')
    for (const [term, expected] of [['示例咖啡', '示例咖啡试点'], ['客户乙', '新项目'], ['早餐', '示例咖啡试点']]) {
      await input.setValue(term)
      expect(list.findAll('.project-option')).toHaveLength(1)
      expect(list.get('.project-option').text()).toContain(expected)
    }
    expect(api).toHaveBeenCalledWith('/kb-projects', undefined)
  })
  it('六个标签和概览统计正确，无可用知识库时禁止下载并指向通用 Skill，切项目返回概览', async () => {
    await start()
    expect(wrapper.findAll('[role="tab"]').map(t => t.text())).toEqual(['概览', '知识库', '沉淀', '插件', '成员与权限', 'Skill'])
    expect(wrapper.get('[aria-label="知识库统计"]').text()).toContain('可用 1 / 共 2')
    expect(wrapper.get('[aria-label="知识库统计"]').text()).toContain('1 个异常')
    expect(wrapper.get('[aria-label="插件统计"]').text()).toContain('已启用 1 / 共 3')
    expect(wrapper.get('[aria-label="Skill 状态"]').text()).toContain('可以下载')
    await tab('skill'); await select('新项目')
    expect(wrapper.get('#tab-overview').attributes('aria-selected')).toBe('true')
    for (const button of wrapper.findAll('button').filter(b => b.text() === '下载项目 Skill')) expect(button.attributes('disabled')).toBeDefined()
    expect(wrapper.get('[aria-label="Skill 状态"]').text()).toContain('通用 Skill 登录即用')
    await tab('skill')
    expect(wrapper.get('#pane-skill').text()).toContain('沉淀')
    expect(wrapper.get('#pane-skill').text()).toContain('potluck.py login')
    expect(wrapper.get('#pane-skill').text()).not.toContain('只检索本项目已导入')
  })
  it('沉淀列出 import 和自动沉淀的条目，按分类筛选，点开看正文和来源人，概览显示条数', async () => {
    await start(); await tab('notes')
    const pane = wrapper.get('#pane-notes')
    expect(pane.text()).toContain('含今天查询报502'); expect(pane.text()).toContain('卡点/投放')
    // An imported document shows what kind it is; only one nobody tagged is left as 未分类.
    expect(pane.text()).toContain('客户会纪要'); expect(pane.text()).toContain('会议纪要')
    expect(pane.findAll('tr').find(r => r.text().includes('早期资料'))!.text()).toContain('未分类')
    expect(pane.findAll('tr').find(r => r.text().includes('客户会纪要'))!.text()).not.toContain('未分类')
    await pane.get('input[aria-label="搜索沉淀标题"]').setValue('纪要')
    expect(pane.text()).not.toContain('含今天查询报502')
    await pane.findAll('button').find(b => b.text() === '客户会纪要')!.trigger('click'); await flushPromises()
    expect(vi.mocked(api).mock.calls.map(([path]) => path)).toContain(`/kb-projects/p1/notes/read?uri=${encodeURIComponent('viking://resources/客户/示例咖啡/示例咖啡试点/沉淀/2026-11-06_客户会纪要')}`)
    const drawer = document.body.querySelector('.el-drawer')!
    expect(drawer.textContent).toContain('来源人：李小安'); expect(drawer.textContent).toContain('会议纪要')
    expect(drawer.innerHTML).toContain('<strong>平均分配</strong>')
    await tab('overview')
    expect(wrapper.get('[aria-label="沉淀统计"]').text()).toContain('3 条')
  })
  it('没分类的条目可以在列表里定分类，自动归档到目录的不提供修改', async () => {
    const base = vi.mocked(api).getMockImplementation()!
    vi.mocked(api).mockImplementation(async (path, init) => init?.method === 'PATCH' && path === '/kb-projects/p1/notes' ? { uri: JSON.parse(String(init.body)).uri, kind: JSON.parse(String(init.body)).kind } : base(path, init))
    await start(); await tab('notes')
    const pane = wrapper.get('#pane-notes')
    const row = (title: string) => pane.findAll('tr').find(r => r.text().includes(title))!
    expect(row('含今天查询报502').find('[aria-label^="修改"]').exists()).toBe(false)
    expect(row('早期资料').get('[aria-label="修改早期资料的分类"]').text()).toBe('分类')
    await row('早期资料').get('[aria-label="修改早期资料的分类"]').trigger('click'); await flushPromises()
    // Every row keeps its own menu in the page; the one for this row is the last.
    const item = [...document.body.querySelectorAll('.el-dropdown-menu__item')].filter(el => el.textContent?.trim() === '逐字稿').at(-1) as HTMLElement
    item.click(); await flushPromises()
    expect(vi.mocked(api).mock.calls.filter(([, init]) => init?.method === 'PATCH')).toEqual([['/kb-projects/p1/notes', { method: 'PATCH', body: JSON.stringify({ uri: 'viking://resources/客户/示例咖啡/示例咖啡试点/沉淀/2026-10-20_早期资料', kind: '逐字稿' }) }]])
    expect(row('早期资料').text()).toContain('逐字稿'); expect(row('早期资料').text()).not.toContain('未分类')
  })
  it('搜不到项目时可以一键回到全部项目', async () => {
    await start()
    await wrapper.get('input[aria-label="搜索项目"]').setValue('potluck'); await flushPromises()
    const list = wrapper.get('.desktop-projects')
    expect(list.findAll('.project-option')).toHaveLength(0); expect(list.text()).toContain('没有匹配的项目')
    await list.findAll('button').find(b => b.text() === '返回全部项目')!.trigger('click'); await flushPromises()
    expect(wrapper.get('.desktop-projects').findAll('.project-option').length).toBeGreaterThan(0)
    expect((wrapper.get('input[aria-label="搜索项目"]').element as HTMLInputElement).value).toBe('')
  })
  it('沉淀条目确认后才删除，取消则不发请求', async () => {
    const uri = 'viking://resources/客户/示例咖啡/示例咖啡试点/沉淀/2026-10-20_早期资料'
    const confirm = vi.spyOn(ElMessageBox, 'confirm')
    await start(); await tab('notes')
    const removeButton = () => wrapper.get('#pane-notes').findAll('tr').find(r => r.text().includes('早期资料'))!.findAll('button').find(b => b.text() === '删除')!
    const deletes = () => vi.mocked(api).mock.calls.filter(([, init]) => init?.method === 'DELETE')
    confirm.mockRejectedValueOnce('cancel')
    await removeButton().trigger('click'); await flushPromises()
    expect(String(confirm.mock.calls[0]![0])).toContain('不能恢复'); expect(deletes()).toHaveLength(0)
    confirm.mockResolvedValueOnce('confirm' as never)
    const loads = vi.mocked(api).mock.calls.filter(([path, init]) => path === '/kb-projects/p1/notes' && !init?.method).length
    await removeButton().trigger('click'); await flushPromises()
    expect(deletes()).toEqual([['/kb-projects/p1/notes', { method: 'DELETE', body: JSON.stringify({ uri }) }]])
    expect(vi.mocked(api).mock.calls.filter(([path, init]) => path === '/kb-projects/p1/notes' && !init?.method).length).toBe(loads + 1)
    confirm.mockRestore()
  })
  it('项目列表带沉淀条数，还没数出来的不显示，打开沉淀后以实际条数为准', async () => {
    projects[1]!.noteCount = 7; projects[2]!.noteCount = 0
    await start()
    const options = wrapper.get('.desktop-projects').findAll('.project-option')
    expect(options[0]!.text()).toContain('2 个知识库 · 7 条沉淀')
    expect(options[1]!.text()).toContain('0 个知识库 · 0 条沉淀')
    expect(options[2]!.text()).not.toContain('条沉淀')
    await tab('notes')
    expect(wrapper.get('.desktop-projects').findAll('.project-option')[0]!.text()).toContain('3 条沉淀')
  })
  it('沉淀标出已分享到哪里；部门空间另列别的项目分享进来的，点开看正文和出处', async () => {
    await start(); await tab('notes')
    expect(wrapper.get('#pane-notes').text()).toContain('全公司')
    expect(wrapper.find('[aria-label="分享进来的沉淀"]').exists()).toBe(false)
    await select('开发空间'); await tab('notes')
    const shared = wrapper.get('[aria-label="分享进来的沉淀"]')
    expect(shared.text()).toContain('早餐场景结论'); expect(shared.text()).toContain('北山酒店'); expect(shared.text()).toContain('李四')
    await shared.findAll('button').find(b => b.text() === '早餐场景结论')!.trigger('click'); await flushPromises()
    expect(document.body.querySelector('.el-drawer')!.textContent).toContain('来自：北山酒店')
  })
  it('知识库只包含本项目及共享成员，更换所属项目打开绑定弹窗', async () => {
    await start(); await tab('spaces')
    const pane = wrapper.get('#pane-spaces')
    expect(pane.text()).toContain('项目会议'); expect(pane.text()).toContain('共享规范'); expect(pane.text()).not.toContain('其他资料')
    await pane.findAll('button').find(b => b.text() === '更换所属项目')!.trigger('click'); await flushPromises()
    expect(wrapper.get('[role="dialog"]').attributes('aria-label')).toBe('管理绑定项目')
    expect(wrapper.get('[role="dialog"]').text()).toContain('项目会议')
  })
  it('没有项目时显示空状态', async () => {
    projects = [project('general', '通用项目')]
    await start()
    expect(wrapper.text()).toContain('还没有项目，点右上角「创建项目」。')
    expect(wrapper.find('.project-detail').exists()).toBe(false)
  })
  it('插件卡片显示状态、已保存凭据为空，逐卡保存保留凭据与其他卡草稿', async () => {
    await start(); await tab('plugins')
    expect(wrapper.get('section[aria-label="插件甲"]').text()).toContain('已启用')
    expect(wrapper.get('section[aria-label="插件乙"]').text()).toContain('未启用')
    expect(wrapper.get('section[aria-label="插件乙"]').text()).toContain('暂不可用：服务未配置')
    const secret = wrapper.get('input[aria-label="插件甲 token"]')
    expect((secret.element as HTMLInputElement).value).toBe('')
    expect(secret.attributes('placeholder')).toBe('已保存，留空不修改')
    await wrapper.get('input[aria-label="插件乙 limit"]').setValue('25')
    await wrapper.get('[aria-label="保存插件甲"]').trigger('click'); await flushPromises()
    expect(putCalls()).toEqual([['/kb-projects/p1/plugins/a', { method: 'PUT', body: JSON.stringify({ params: { account: 'account-1', token: { $keep: true } }, enabled: true }) }]])
    expect((wrapper.get('input[aria-label="插件乙 limit"]').element as HTMLInputElement).value).toBe('25')
    expect(vi.mocked(api).mock.calls.filter(([path]) => path === '/kb-projects/p1/plugins')).toHaveLength(2)
  })
})

describe('插件卡片表单', () => {
  it('未绑定插件参数默认收起，启用后展开；校验错误留在卡内且不提交', async () => {
    await start(true)
    expect(wrapper.get('section[aria-label="插件丙"]').text()).toContain('启用后填写参数')
    expect(wrapper.find('input[aria-label="插件丙 account"]').exists()).toBe(false)
    await wrapper.get('[aria-label="启用插件丙"]').trigger('click'); await flushPromises()
    expect(wrapper.find('input[aria-label="插件丙 account"]').exists()).toBe(true)
    await wrapper.get('[aria-label="保存插件丙"]').trigger('click'); await flushPromises()
    expect(wrapper.get('section[aria-label="插件丙"] [role="alert"]').text()).toContain('「插件丙」的 account 不能为空')
    expect(putCalls()).toHaveLength(0)
  })
  it('接口保存失败保留输入，其他卡仍可编辑', async () => {
    await start(true)
    const base = vi.mocked(api).getMockImplementation()!
    vi.mocked(api).mockImplementation(async (path, init) => { if (init?.method === 'PUT') throw new Error('服务暂不可用'); return base(path, init) })
    await wrapper.get('input[aria-label="插件甲 account"]').setValue('new-account')
    await wrapper.get('[aria-label="保存插件甲"]').trigger('click'); await flushPromises()
    expect(wrapper.get('section[aria-label="插件甲"] [role="alert"]').text()).toBe('服务暂不可用')
    expect((wrapper.get('input[aria-label="插件甲 account"]').element as HTMLInputElement).value).toBe('new-account')
    expect(wrapper.get('input[aria-label="插件乙 limit"]').attributes('disabled')).toBeUndefined()
  })
  it('保存中只禁用当前卡，刷新不会清空其他卡的输入', async () => {
    await start(true)
    const base = vi.mocked(api).getMockImplementation()!
    let finish!: () => void
    const pending = new Promise<void>(resolve => { finish = resolve })
    vi.mocked(api).mockImplementation(async (path, init) => { if (init?.method === 'PUT') await pending; return base(path, init) })
    await wrapper.get('[aria-label="保存插件甲"]').trigger('click'); await flushPromises()
    expect(wrapper.get('input[aria-label="插件甲 account"]').attributes('disabled')).toBeDefined()
    expect(wrapper.get('input[aria-label="插件乙 limit"]').attributes('disabled')).toBeUndefined()
    await wrapper.get('input[aria-label="插件乙 limit"]').setValue('42')
    await wrapper.findComponent(ProjectPluginsPanel).vm.reload()
    finish(); await flushPromises()
    expect((wrapper.get('input[aria-label="插件乙 limit"]').element as HTMLInputElement).value).toBe('42')
    expect(wrapper.get('input[aria-label="插件甲 account"]').attributes('disabled')).toBeUndefined()
  })
  it('插件加载失败可重试，切项目后迟到的响应不覆盖新项目', async () => {
    vi.mocked(api).mockRejectedValueOnce(new Error('加载失败'))
    await start(true)
    expect(wrapper.get('[role="alert"]').text()).toContain('加载失败')
    await wrapper.findAll('button').find(b => b.text() === '重试')!.trigger('click'); await flushPromises()
    let finish!: (value: { plugins: ProjectPlugin[] }) => void
    vi.mocked(api).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    await wrapper.setProps({ projectId: 'p2' })
    await wrapper.setProps({ projectId: 'p3' }); await flushPromises()
    finish({ plugins: [] }); await flushPromises()
    expect(wrapper.findAll('.plugin-card')).toHaveLength(3)
  })
})

describe('开源版示例插件', () => {
  // The panel as the shipped manifests describe the plugins, the way GET /kb-projects/:id/plugins answers them (the
  // catalog in server/vault-plugins.mjs): a plugin's words in the request's language, Chinese here, and in every
  // language beside them; a manifest's plain string is the same in both.
  type Words = string | Record<string, string>
  const words = (value: Words) => typeof value === 'string' ? { text: value, all: { 'zh-CN': value, en: value } } : { text: value['zh-CN']!, all: value }
  const param = (spec: { title?: Words; description?: Words }) => ({ ...spec, ...(spec.title ? { title: words(spec.title).text, titleIn: words(spec.title).all } : {}), ...(spec.description ? { description: words(spec.description).text, descriptionIn: words(spec.description).all } : {}) })
  const shipped = (): ProjectPlugin[] => [githubIssues, openMeteo, icsCalendar].map(m => ({ id: m.id, name: words(m.name).text, nameIn: words(m.name).all, description: words(m.description).text, descriptionIn: words(m.description).all,
    owner: words(m.owner).text, ownerIn: words(m.owner).all, available: true, binding: null,
    projectParams: Object.fromEntries(Object.entries(structuredClone(m.projectParams)).map(([key, spec]) => [key, param(spec as { title?: Words; description?: Words })])) as ProjectPlugin['projectParams'] }))
  it('三个示例都能看到；启用后填参数保存，选填令牌留空不提交，订阅地址按密码框输入', async () => {
    plugins = shipped()
    await start(true)
    // In Chinese: the names the manifests give in Chinese (GitHub Issues is one name in both).
    expect(wrapper.findAll('.plugin-card').map(card => card.get('h3').text())).toEqual(['GitHub Issues', 'Open-Meteo 天气', 'ICS 日历'])
    expect(wrapper.text()).not.toMatch(/DemoCoffee|广告/)

    await wrapper.get('[aria-label="启用Open-Meteo 天气"]').trigger('click'); await flushPromises()
    expect((wrapper.get('input[aria-label="Open-Meteo 天气 时区"]').element as HTMLInputElement).value).toBe('auto')
    await wrapper.get('input[aria-label="Open-Meteo 天气 纬度"]').setValue('31.23')
    await wrapper.get('input[aria-label="Open-Meteo 天气 经度"]').setValue('121.47')
    await wrapper.get('[aria-label="保存Open-Meteo 天气"]').trigger('click'); await flushPromises()
    expect(putCalls().at(-1)).toEqual(['/kb-projects/p1/plugins/open-meteo-weather', { method: 'PUT', body: JSON.stringify({ params: { latitude: 31.23, longitude: 121.47, timezone: 'auto' }, enabled: true }) }])
    expect(wrapper.get('section[aria-label="Open-Meteo 天气"]').text()).toContain('已启用')

    await wrapper.get('[aria-label="启用GitHub Issues"]').trigger('click'); await flushPromises()
    const token = wrapper.get('input[aria-label="GitHub Issues 令牌"]')
    expect(token.attributes('type')).toBe('password')
    expect(token.attributes('placeholder')).toBe('选填，可留空 / Optional')
    expect(wrapper.get('section[aria-label="GitHub Issues"]').text()).toContain('选填')
    await wrapper.get('input[aria-label="GitHub Issues 仓库所属"]').setValue('octo-org')
    await wrapper.get('input[aria-label="GitHub Issues 仓库"]').setValue('demo')
    await wrapper.get('[aria-label="保存GitHub Issues"]').trigger('click'); await flushPromises()
    expect(JSON.parse(String(putCalls().at(-1)![1]!.body))).toEqual({ params: { owner: 'octo-org', repo: 'demo' }, enabled: true })

    await wrapper.get('[aria-label="启用ICS 日历"]').trigger('click'); await flushPromises()
    expect(wrapper.get('input[aria-label="ICS 日历 日历订阅地址"]').attributes('type')).toBe('password')
    await wrapper.get('[aria-label="保存ICS 日历"]').trigger('click'); await flushPromises()
    expect(wrapper.get('section[aria-label="ICS 日历"] [role="alert"]').text()).toContain('calendarUrl 不能为空')
    expect(putCalls()).toHaveLength(2)
  })
  it('已保存的选填令牌可以清除，清除后提交 null', async () => {
    plugins = shipped()
    plugins[0]!.binding = { enabled: true, params: { owner: 'octo', repo: 'demo', token: { $secret: true } } }
    await start(true)
    expect(wrapper.get('input[aria-label="GitHub Issues 令牌"]').attributes('placeholder')).toBe('已保存，留空不修改')
    await wrapper.get('[aria-label="清除GitHub Issues 令牌"]').trigger('click'); await flushPromises()
    expect(wrapper.get('input[aria-label="GitHub Issues 令牌"]').attributes('disabled')).toBeDefined()
    await wrapper.get('[aria-label="保存GitHub Issues"]').trigger('click'); await flushPromises()
    expect(JSON.parse(String(putCalls().at(-1)![1]!.body))).toEqual({ params: { owner: 'octo', repo: 'demo', token: null }, enabled: true })
  })
})
