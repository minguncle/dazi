// @vitest-environment jsdom
// The project workspace and its plugins in English (docs/i18n.md, "The management page"), with English data, so
// nothing the page draws may be Chinese; the one exception is the stored folder name 客户 the create form names.
// The Chinese cases are ProjectWorkspace.test.ts and KnowledgeBaseProjects.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { defineComponent } from 'vue'
import ElementPlus, { ElMessage } from 'element-plus'
import ProjectWorkspace from './ProjectWorkspace.vue'
import ProjectPluginsPanel from './ProjectPluginsPanel.vue'
import { api } from './api'
import type { KnowledgeBaseProject, ProjectPlugin } from './knowledge-base-project-types'
import { setLocale, t } from '../i18n'

vi.mock('./api', () => ({ api: vi.fn(), download: vi.fn() }))
const CJK = /[㐀-鿿＀-￯]/
const Dialog = defineComponent({ props: ['modelValue', 'title'], template: '<section v-if="modelValue" role="dialog" :aria-label="title"><slot/><slot name="footer"/></section>' })
const Members = defineComponent({ props: ['projectId'], template: '<div>members</div>' })
const project = (id: string, name: string, extra: Partial<KnowledgeBaseProject> = {}): KnowledgeBaseProject => ({ id, name, description: '', revision: 1, count: 0, importedCount: 0, availableCount: 0, unimportedCount: 0, errorCount: 0, ...extra })
let projects: KnowledgeBaseProject[], plugins: ProjectPlugin[]
let wrapper: ReturnType<typeof mount>

beforeEach(() => {
  setLocale('en')
  projects = [project('general', 'General'), project('p1', 'Spring Menu Launch', { client: 'Maple Coffee', industry: 'Coffee', description: 'Seasonal drinks', count: 2, availableCount: 1, errorCount: 1, noteCount: 1 }), project('p2', 'Store Openings', { client: 'Maple Coffee', count: 1, noteCount: 7 }), project('d1', 'Design Team', { departmentId: 'dept' })]
  plugins = [
    { id: 'a', name: 'Weather', description: 'Daily forecast', owner: 'Data team', available: true, projectParams: { latitude: { type: 'number' }, token: { type: 'string', secret: true, optional: true } }, binding: { enabled: true, params: { latitude: 31.2, token: { $secret: true } } } },
    { id: 'b', name: 'Issues', description: '', available: false, reason: 'Not configured on this server', projectParams: { limit: { type: 'integer', default: 10 } }, binding: { enabled: false, params: { limit: 10 } } },
    { id: 'c', name: 'Calendar', description: '', available: true, projectParams: { calendarUrl: { type: 'string', secret: true } }, binding: null },
  ]
  vi.mocked(api).mockImplementation(async (path, init) => {
    if (path === '/kb-projects' && !init?.method) return { projects: structuredClone(projects), spaces: [
      { spaceId: 's1', name: 'Launch meetings', status: 'imported', projectIds: ['p1'], bindingRevision: 1 },
      { spaceId: 's2', name: 'Brand guide', status: 'error', projectIds: ['p1', 'p2'], bindingRevision: 1 },
    ] }
    if (path.endsWith('/plugins')) return { plugins: structuredClone(plugins) }
    if (path === '/kb-projects/p1/notes') return { truncated: false, entries: [
      { uri: 'viking://resources/example/kickoff', date: '2026-11-06', title: 'Kickoff notes', directory: '', updatedAt: '2026-11-06T05:00:00Z', shares: [{ target: 'company', departmentName: null }] },
    ] }
    if (init?.method === 'PUT' && path.includes('/plugins/')) return { plugin: {} }
    throw new Error(`no such test route: ${path}`)
  })
})
afterEach(() => { wrapper?.unmount(); ElMessage.closeAll(); document.body.innerHTML = ''; vi.restoreAllMocks(); vi.clearAllMocks() })
async function start(panel = false) {
  wrapper = panel
    ? mount(ProjectPluginsPanel, { props: { projectId: 'p1', projectName: 'Spring Menu Launch' }, attachTo: document.body, global: { plugins: [ElementPlus] } })
    : mount(ProjectWorkspace, { attachTo: document.body, global: { plugins: [ElementPlus], stubs: { ElDialog: Dialog, ProjectMembersPanel: Members } } })
  await flushPromises()
}
async function tab(name: string) { await wrapper.get(`#tab-${name}`).trigger('click'); await flushPromises() }
const card = (name: string) => wrapper.get(`section[aria-label="${name}"]`)

describe('the project workspace in English', () => {
  it('the list, the tabs and the overview', async () => {
    await start()
    const list = wrapper.get('.desktop-projects')
    expect(list.findAll('h3').map(h => h.text())).toEqual([t('projects.group.projects'), t('projects.group.departments')])
    // Counts take the singular and the plural form as English needs.
    expect(list.findAll('.project-option > small').map(small => small.text())).toEqual([
      `${t('projects.spaceCount', { count: 2 })} · ${t('projects.noteCount', { count: 1 })}`,
      `${t('projects.spaceCount', { count: 1 })} · ${t('projects.noteCount', { count: 7 })}`,
      t('projects.spaceCount', { count: 0 }),
    ])
    expect(wrapper.get('input[aria-label]').attributes('aria-label')).toBe(t('projects.search'))
    expect(wrapper.findAll('[role="tab"]').map(tab => tab.text())).toEqual(['overview', 'spaces', 'notes', 'plugins', 'members', 'skill'].map(name => t(`projects.tab.${name}`)))
    expect(wrapper.get(`[aria-label="${t('projects.stats.spaces')}"]`).text()).toBe(`${t('projects.tab.spaces')}${t('projects.stats.available', { available: 1, total: 2 })}${t('projects.stats.errors', { count: 1 })}`)
    expect(wrapper.get(`[aria-label="${t('projects.stats.plugins')}"]`).text()).toContain(t('projects.stats.pluginsEnabled', { enabled: 1, total: 3 }))
    expect(wrapper.get(`[aria-label="${t('projects.stats.skill')}"]`).text()).toContain(t('projects.stats.skillReady'))
    expect(wrapper.get('.shortcuts').findAll('button').map(b => b.text())).toEqual([t('projects.bindSpaces'), t('projects.configurePlugins'), t('projects.manageMembers'), t('projects.downloadSkill')])
    expect(wrapper.get(`[aria-label="${t('projects.moreActions')}"]`).text()).toBe(t('common.action.more'))
    expect(wrapper.get('.project-workspace').text()).not.toMatch(CJK)
  })

  it('knowledge bases, notes and the Skill tab', async () => {
    await start()
    await tab('spaces')
    const spaces = wrapper.get('#pane-spaces')
    expect(spaces.findAll('.el-table__header th').map(th => th.text())).toEqual([t('projects.spaces.name'), t('projects.spaces.status'), t('projects.spaces.actions')])
    expect(spaces.findAll('.el-tag').map(tag => tag.text())).toEqual([t('projects.status.imported'), t('projects.status.error')])
    expect(spaces.text()).toContain(t('projects.spaces.move'))
    await tab('notes')
    const notes = wrapper.get('#pane-notes')
    expect(notes.findAll('.el-table__header th').map(th => th.text()).slice(0, 6)).toEqual(['title', 'category', 'shared', 'date', 'updated', 'actions'].map(name => t(`notes.col.${name}`)))
    const row = notes.findAll('tr').find(r => r.text().includes('Kickoff notes'))!
    expect(row.text()).toContain(t('notes.uncategorized'))
    expect(row.get(`[aria-label="${t('notes.classifyLabel', { title: 'Kickoff notes' })}"]`).text()).toBe(t('notes.classify'))
    expect(row.text()).toContain(t('notes.share.company'))
    expect(notes.text()).not.toMatch(CJK)
    await tab('skill')
    expect(wrapper.get('#pane-skill').text()).toBe(`${t('projects.skill.about')}${t('projects.skill.general')}${t('projects.downloadSkill')}${t('projects.rotateSkill')}`)
    await tab('overview')
    expect(wrapper.get(`[aria-label="${t('projects.stats.notes')}"]`).text()).toContain(t('projects.stats.noteCount', { count: 1 }))
  })

  it('creating a project: the form and its checks', async () => {
    await start()
    await wrapper.findAll('button').find(b => b.text() === t('projects.create'))!.trigger('click'); await flushPromises()
    const dialog = wrapper.get(`[role="dialog"][aria-label="${t('projects.dialog.create')}"]`)
    expect(dialog.findAll('label').map(label => label.text().replace(/\s+\*$/, ''))).toEqual([t('projects.form.name'), t('projects.form.client'), t('projects.form.industryOptional'), t('projects.form.descriptionOptional')])
    const submit = () => dialog.findAll('button').find(b => b.text() === t('projects.dialog.confirmCreate'))!.trigger('click')
    await submit(); await flushPromises()
    expect(dialog.get('[role="alert"]').text()).toBe(t('projects.form.nameLength'))
    await dialog.get(`input[aria-label="${t('projects.form.name')}"]`).setValue('Autumn Menu')
    await submit(); await flushPromises()
    expect(dialog.get('[role="alert"]').text()).toBe(t('projects.form.clientRequired'))
    // The rules name the folder the content is kept in, 客户/<client>/<project>: a stored path, never translated.
    expect(t('projects.form.rules')).toContain('客户/<client>/<project>')
    expect(dialog.text().replace(t('projects.form.rules'), '')).not.toMatch(CJK)
    expect(api).not.toHaveBeenCalledWith('/kb-projects', expect.objectContaining({ method: 'POST' }))
  })

  it('no projects yet', async () => {
    projects = [project('general', 'General')]
    await start()
    expect(wrapper.text()).toContain(t('projects.empty'))
  })
})

describe('the plugins in English', () => {
  it('states, parameters, credentials and their hints', async () => {
    await start(true)
    expect(card('Weather').findAll('.el-tag').map(tag => tag.text())).toEqual([t('plugins.enabled')])
    expect(card('Issues').findAll('.el-tag').map(tag => tag.text())).toEqual([t('plugins.disabled'), t('plugins.unavailableReason', { reason: 'Not configured on this server' })])
    expect(card('Weather').text()).toContain(t('plugins.owner', { owner: 'Data team' }))
    expect(card('Weather').findAll('.param label').map(label => label.text())).toEqual(['latitude', `token ${t('plugins.optional')} ${t('plugins.encrypted')} ${t('plugins.saved')}`])
    const token = card('Weather').get('input[aria-label="Weather token"]')
    expect(token.attributes('placeholder')).toBe(t('plugins.placeholder.saved'))
    expect(card('Issues').get('input[aria-label="Issues limit"]').attributes('placeholder')).toBe(t('plugins.placeholder.default', { value: '10' }))
    const clear = card('Weather').get(`[aria-label="${t('plugins.clearLabel', { name: 'Weather', key: 'token' })}"]`)
    expect(clear.text()).toBe(t('plugins.clear'))
    await clear.trigger('click'); await flushPromises()
    expect(card('Weather').get('input[aria-label="Weather token"]').attributes('placeholder')).toBe(t('plugins.placeholder.clearing'))
    expect(card('Weather').get(`[aria-label="${t('plugins.keepLabel', { name: 'Weather', key: 'token' })}"]`).text()).toBe(t('plugins.keep'))
    expect(card('Calendar').text()).toContain(t('plugins.enableFirst'))
    expect(wrapper.text()).not.toMatch(CJK)
  })

  it('the checks before saving, scopes, and the saved notice', async () => {
    const success = vi.spyOn(ElMessage, 'success')
    await start(true)
    await wrapper.get(`[aria-label="${t('plugins.enableLabel', { name: 'Calendar' })}"]`).trigger('click'); await flushPromises()
    await wrapper.get(`[aria-label="${t('plugins.saveLabel', { name: 'Calendar' })}"]`).trigger('click'); await flushPromises()
    expect(card('Calendar').get('[role="alert"]').text()).toBe(t('plugins.invalid.required', { plugin: 'Calendar', key: 'calendarUrl' }))
    await card('Weather').findAll('button').find(b => b.text() === t('plugins.addScope'))!.trigger('click'); await flushPromises()
    expect(card('Weather').findAll('thead th').map(th => th.text())).toEqual([t('plugins.scopeColumn'), 'latitude', 'token', t('plugins.scopeActions')])
    await card('Weather').get(`input[aria-label="${t('plugins.scopeParam', { plugin: 'Weather', index: 1, key: 'latitude' })}"]`).setValue('north-ish')
    await wrapper.get(`[aria-label="${t('plugins.saveLabel', { name: 'Weather' })}"]`).trigger('click'); await flushPromises()
    expect(card('Weather').get('[role="alert"]').text()).toBe(t('plugins.invalid.scopeName', { plugin: 'Weather', index: 1 }))
    await card('Weather').get(`input[aria-label="${t('plugins.scopeName', { plugin: 'Weather', index: 1 })}"]`).setValue('north')
    await wrapper.get(`[aria-label="${t('plugins.saveLabel', { name: 'Weather' })}"]`).trigger('click'); await flushPromises()
    expect(card('Weather').get('[role="alert"]').text()).toBe(t('plugins.invalid.scopeNumber', { plugin: 'Weather', scope: 'north', key: 'latitude' }))
    await card('Weather').get(`[aria-label="${t('plugins.removeScope', { plugin: 'Weather', index: 1 })}"]`).trigger('click'); await flushPromises()
    await wrapper.get(`[aria-label="${t('plugins.saveLabel', { name: 'Weather' })}"]`).trigger('click'); await flushPromises()
    expect(success).toHaveBeenCalledWith(t('plugins.savedNotice', { name: 'Weather' }))
    expect(wrapper.text()).not.toMatch(CJK)
  })
})
