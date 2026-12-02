import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { t } from '@/i18n'
import { LocalizedError, messageOf, problemOf, say, type Problem } from '@/i18n/problem'
import { api, download } from './api'
import { spaceInProject, type ProjectSpaceCard } from './project-space-types'
import type { KnowledgeBaseProject, KnowledgeBaseQuery, KnowledgeBaseQueryProps, ProjectDialog, ProjectDialogSubmission, ProjectPlugin } from './knowledge-base-project-types'

const states = ['all', 'imported', 'unimported', 'importing', 'error']
export function useKnowledgeBaseProjects(props: KnowledgeBaseQueryProps, emitQuery: (query: KnowledgeBaseQuery, replace: boolean) => void, options: { catalogOnly?: boolean } = {}) {
  const spaces = ref<ProjectSpaceCard[]>([])
  const projects = ref<KnowledgeBaseProject[]>([])
  const loading = ref(false)
  const loaded = ref(false)
  const loadError = ref<Problem>('')
  const busy = ref(false)
  const submitError = ref<Problem>('')
  const dialog = ref<ProjectDialog | null>(null)
  watch(dialog, () => { submitError.value = '' })
  let disposed = false
  let requestId = 0
  function readQuery(): KnowledgeBaseQuery {
    const params = new URLSearchParams(window.location.search)
    const read = (key: keyof KnowledgeBaseQuery) => props.queryMode === 'router' ? props[key] : params.get(key)
    const state = read('kbState') || 'all'
    return { kbProject: read('kbProject') || 'all', kbQ: read('kbQ') || '', kbState: states.includes(state) ? state : 'all' }
  }
  const query = ref(readQuery())
  function setQuery(next: Partial<KnowledgeBaseQuery>, replace = false) {
    if (disposed) return
    query.value = { ...query.value, ...next }
    if (props.queryMode === 'router') emitQuery(query.value, replace)
    else {
      const url = new URL(window.location.href)
      Object.entries(query.value).forEach(([key, value]) => url.searchParams.set(key, value))
      window.history[replace ? 'replaceState' : 'pushState'](window.history.state, '', url)
    }
  }
  function validateProject() {
    if (!loaded.value || query.value.kbProject === 'all' || projects.value.some(p => p.id === query.value.kbProject)) return
    ElMessage.warning(t(options.catalogOnly ? 'projects.notice.missingProject' : 'projects.notice.missingKnowledgeBase'))
    setQuery({ kbProject: 'all' }, true)
  }
  function restoreQuery() { query.value = readQuery(); validateProject() }
  watch(() => [props.kbProject, props.kbQ, props.kbState], restoreQuery)
  if (props.queryMode !== 'router') window.addEventListener('popstate', restoreQuery)
  async function load(showLoading = false) {
    const request = ++requestId
    if (dialog.value?.kind === 'download') dialog.value.loading = true
    if (showLoading) loading.value = true
    try {
      const result = await api<{ projects: KnowledgeBaseProject[]; spaces: ProjectSpaceCard[] }>(options.catalogOnly ? '/projects' : '/kb-projects', options.catalogOnly ? { signal: AbortSignal.timeout(15000) } : undefined)
      if (disposed || request !== requestId) return
      if (!Array.isArray(result.projects)) throw new LocalizedError('projects.problem.badList')
      loadError.value = ''
      projects.value = result.projects
      spaces.value = result.spaces || []
      loaded.value = true
      if (dialog.value?.kind === 'download') {
        const action = dialog.value
        const project = result.projects.find(p => p.id === action.project.id)
        const members = result.spaces.filter(s => spaceInProject(s, action.project.id))
        const signature = (rows: ProjectSpaceCard[]) => JSON.stringify(rows.map(s => [s.spaceId, s.status, s.resourceCheck, s.bindingRevision]).sort())
        action.changed ||= signature(action.members) !== signature(members)
        action.members = members
        action.project = project || { ...action.project, availableCount: 0 }
        action.error = project ? '' : { key: 'projects.downloadDialog.deleted' }
      }
      validateProject()
      return true
    } catch (error) {
      if (!disposed && request === requestId && dialog.value?.kind === 'download') dialog.value.error = { key: 'projects.downloadDialog.refreshFailed' }
      if (!disposed && request === requestId) {
        loadError.value = problemOf(error)
        ElMessage.error(say(loadError.value))
      }
    } finally {
      if (!disposed && request === requestId && dialog.value?.kind === 'download') dialog.value.loading = false
      if (!disposed && request === requestId) loading.value = false
    }
  }
  const members = computed(() => spaces.value.filter(s => query.value.kbProject === 'all' || spaceInProject(s, query.value.kbProject)))
  const filteredSpaces = computed(() => {
    const term = query.value.kbQ.trim().normalize('NFC').toLocaleLowerCase()
    return members.value.filter(s => `${s.name} ${s.description || ''}`.normalize('NFC').toLocaleLowerCase().includes(term) &&
      (query.value.kbState === 'all' || (query.value.kbState === 'imported' ? ['imported', 'imported-unverified'].includes(s.status) : s.status === query.value.kbState)))
  })
  const selectedProject = computed<KnowledgeBaseProject>(() => projects.value.find(p => p.id === query.value.kbProject) || {
    id: 'all', name: t('projects.all.name'), description: t('projects.all.description'), revision: 0,
    count: spaces.value.length, importedCount: spaces.value.filter(s => ['imported', 'imported-unverified'].includes(s.status)).length,
    availableCount: spaces.value.filter(s => s.status === 'imported' && s.resourceCheck === 'exists').length,
    unimportedCount: spaces.value.filter(s => s.status === 'unimported').length, errorCount: spaces.value.filter(s => s.status === 'error').length,
  })
  function selectProject(id: string) { setQuery({ kbProject: id, kbQ: '', kbState: 'all' }) }
  async function loadPlugins(project: KnowledgeBaseProject) {
    try {
      const result = await api<{ plugins: ProjectPlugin[] }>(`/kb-projects/${encodeURIComponent(project.id)}/plugins`)
      if (!disposed && dialog.value?.kind === 'plugins' && dialog.value.project.id === project.id) dialog.value = { ...dialog.value, loading: false, plugins: result.plugins }
    } catch (error) {
      if (!disposed && dialog.value?.kind === 'plugins') dialog.value = { ...dialog.value, loading: false, error: problemOf(error) }
    }
  }
  function openProjectAction(kind: 'edit' | 'delete' | 'rotate' | 'download' | 'bulk' | 'plugins' | 'members') {
    const project = selectedProject.value
    if (project.id === 'all' || (project.id === 'general' && kind !== 'download')) return
    if (kind === 'download') {
      dialog.value = { kind, project: { ...project }, members: members.value.map(s => ({ ...s })), loading: true, changed: false, error: '' }
      void load()
      return
    }
    if (kind === 'plugins') {
      dialog.value = { kind, project: { ...project }, loading: true, error: '', plugins: [] }
      void loadPlugins(project)
      return
    }
    dialog.value = kind === 'bulk'
      ? { kind, project: { ...project }, candidates: spaces.value.filter(s => spaceInProject(s, 'general')).map(s => ({ ...s })) }
      : { kind, project: { ...project } }
  }
  function openSpaceAction(kind: 'bind', space: ProjectSpaceCard) { dialog.value = { kind, space: { ...space } } }
  async function submitDialog(values: ProjectDialogSubmission) {
    const action = dialog.value
    if (!action || busy.value) return
    busy.value = true
    submitError.value = ''
    // Invalidate older polling responses before any mutation can complete.
    ++requestId
    try {
      if (action.kind === 'download') {
        if (action.loading || action.error || !action.project.availableCount) throw new LocalizedError('projects.downloadDialog.notSafe')
        const archive = await download(`/kb-projects/${encodeURIComponent(action.project.id)}/skill`)
        if (disposed) return
        const url = URL.createObjectURL(archive.blob)
        const anchor = document.createElement('a')
        anchor.href = url; anchor.download = archive.fileName
        document.body.appendChild(anchor); anchor.click(); anchor.remove()
        window.setTimeout(() => URL.revokeObjectURL(url), 0)
        ElMessage.success(t('projects.notice.downloaded'))
      } else if (action.kind === 'create' || action.kind === 'edit') {
        const body = { name: values.name, description: values.description, client: values.client ?? '', industry: values.industry ?? '', ...(action.kind === 'edit' ? { expectedRevision: action.project.revision, ...(values.listing ? { listing: values.listing } : {}) } : {}) }
        const result = await api<{ project: KnowledgeBaseProject }>(action.kind === 'create' ? '/kb-projects' : `/kb-projects/${encodeURIComponent(action.project.id)}`, { method: action.kind === 'create' ? 'POST' : 'PATCH', body: JSON.stringify(body) })
        if (disposed) return
        const refreshed = await load()
        if (disposed) return
        if (options.catalogOnly && !refreshed && result.project?.id) {
          const old = projects.value.find(p => p.id === result.project.id)
          projects.value = [...projects.value.filter(p => p.id !== result.project.id), { ...old, ...result.project }]
          ElMessage.warning(t('projects.notice.listStale'))
        }
        if (action.kind === 'create') selectProject(result.project.id)
        ElMessage.success(t(action.kind === 'create' ? 'projects.notice.created' : 'projects.notice.updated'))
      } else if (action.kind === 'bind') {
        const projectIds = values.projectIds
        if (!Array.isArray(projectIds)) throw new LocalizedError('projects.problem.pickProjects')
        await api(`/project-libraries/${encodeURIComponent(action.space.spaceId)}/project`, { method: 'PUT', body: JSON.stringify({ projectIds, expectedRevision: action.space.bindingRevision ?? 0 }) })
        await load()
        ElMessage.success(t(projectIds.length ? 'projects.notice.bindingUpdated' : 'projects.notice.unbound'))
      } else if (action.kind === 'bulk') {
        const bindings = action.candidates.filter(s => values.spaceIds?.includes(s.spaceId)).map(s => ({ spaceId: s.spaceId, expectedRevision: s.bindingRevision ?? 0 }))
        if (!bindings.length || bindings.length > 100) throw new LocalizedError('projects.problem.pickSpaces')
        await api(`/kb-projects/${encodeURIComponent(action.project.id)}/bindings`, { method: 'POST', body: JSON.stringify({ bindings }) })
        await load(); ElMessage.success(t('projects.notice.bound', { count: bindings.length }))
      } else if (action.kind === 'plugins') {
        if (action.loading || action.error) throw new LocalizedError('projects.problem.pluginsNotLoaded')
        for (const plugin of values.plugins ?? []) {
          await api(`/kb-projects/${encodeURIComponent(action.project.id)}/plugins/${encodeURIComponent(plugin.id)}`, { method: 'PUT', body: JSON.stringify({ params: plugin.params, enabled: plugin.enabled }) })
        }
        ElMessage.success(t('projects.notice.pluginsSaved'))
      } else if (action.kind === 'rotate') {
        await api(`/kb-projects/${encodeURIComponent(action.project.id)}/skill/rotate`, { method: 'POST' })
        ElMessage.success(t('projects.notice.rotated'))
      } else if (action.kind === 'delete') {
        await api(`/kb-projects/${encodeURIComponent(action.project.id)}`, { method: 'DELETE', body: JSON.stringify({ expectedRevision: action.project.revision }) })
        if (disposed) return
        selectProject('general'); await load(); ElMessage.success(t('projects.notice.deleted'))
      }
      dialog.value = null
    } catch (error) {
      if (!disposed) {
        ElMessage.error(messageOf(error))
        // Reopen against refreshed revisions instead of silently retrying a stale choice.
        if (options.catalogOnly) submitError.value = problemOf(error)
        else dialog.value = null
        await load()
      }
    } finally { busy.value = false }
  }
  onBeforeUnmount(() => { disposed = true; ++requestId; window.removeEventListener('popstate', restoreQuery) })
  return { submitError, spaces, projects, loading, loaded, loadError, busy, dialog, query, members, filteredSpaces, selectedProject, load, setQuery, selectProject, openProjectAction, openSpaceAction, submitDialog }
}
