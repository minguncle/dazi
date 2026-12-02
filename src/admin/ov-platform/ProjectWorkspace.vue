<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { t } from '@/i18n'
import { say } from '@/i18n/problem'
import KnowledgeBaseProjectDialogs from './KnowledgeBaseProjectDialogs.vue'
import ProjectPluginsPanel from './ProjectPluginsPanel.vue'
import ProjectMembersPanel from './ProjectMembersPanel.vue'
import ProjectNotesPanel from './ProjectNotesPanel.vue'
import { useKnowledgeBaseProjects } from './useKnowledgeBaseProjects'
import { spaceInProject, spaceStatusPresentation } from './project-space-types'

const { submitError, spaces, projects, loading, loaded, loadError, busy, dialog, selectedProject, load, selectProject, openProjectAction, openSpaceAction, submitDialog } = useKnowledgeBaseProjects({ queryMode: 'router' }, () => {})
const search = ref(''), tab = ref('overview')
const pluginSummary = ref<{ enabled: number; total: number } | null>(null)
const pluginsRef = ref<InstanceType<typeof ProjectPluginsPanel>>()
const noteCount = ref<number | null>(null)
const notesRef = ref<InstanceType<typeof ProjectNotesPanel>>()
const selectable = computed(() => projects.value.filter(p => p.id !== 'general'))
const hasSelection = computed(() => selectable.value.some(p => p.id === selectedProject.value.id))
// The two groups of the list; `title` is the key of the heading, so it is said in the language of the moment.
const groups = computed(() => {
  const term = search.value.trim().toLocaleLowerCase()
  const rows = selectable.value.filter(p => `${p.name} ${p.client || ''} ${p.description || ''}`.toLocaleLowerCase().includes(term))
  return [{ id: 'projects', title: 'projects.group.projects', rows: rows.filter(p => !p.departmentId) }, { id: 'departments', title: 'projects.group.departments', rows: rows.filter(p => p.departmentId) }].filter(g => g.rows.length)
})
const projectSpaces = computed(() => spaces.value.filter(s => spaceInProject(s, selectedProject.value.id)))
watch([selectable, selectedProject], () => {
  if (loaded.value && !hasSelection.value && selectable.value.length) selectProject(selectable.value[0]!.id)
})
watch(() => selectedProject.value.id, () => { tab.value = 'overview'; pluginSummary.value = null; noteCount.value = null })
// The list's own count is refreshed every few minutes; the open project's is exact.
function updateNoteCount(count: number) {
  noteCount.value = count
  const project = projects.value.find(p => p.id === selectedProject.value.id)
  if (project) project.noteCount = count
}
function refresh() { void load(true); void pluginsRef.value?.reload(); void notesRef.value?.reload() }
onMounted(() => { void load(true) })
</script>

<template>
  <section class="project-workspace" :aria-label="t('projects.title')">
    <header class="workspace-heading"><div><h1>{{ t('projects.title') }}</h1><p class="hint">{{ t('projects.hint') }}</p></div><div class="actions"><el-button :disabled="loading || busy" @click="refresh">{{ t('common.action.refresh') }}</el-button><el-button type="primary" :disabled="busy" @click="dialog = { kind: 'create' }">{{ t('projects.create') }}</el-button></div></header>
    <div v-if="loadError" role="alert" class="error">{{ t('projects.loadFailed', { error: say(loadError) }) }} <el-button @click="refresh">{{ t('common.action.reload') }}</el-button></div>
    <div v-loading="loading" class="workspace-body">
      <aside class="project-list" :aria-label="t('projects.list')">
        <el-input v-model="search" :aria-label="t('projects.search')" :placeholder="t('projects.searchPlaceholder')" clearable />
        <div class="desktop-projects">
          <section v-for="group in groups" :key="group.id" :aria-label="t(group.title)"><h3>{{ t(group.title) }}</h3>
            <button v-for="project in group.rows" :key="project.id" type="button" class="project-option" :aria-pressed="selectedProject.id === project.id" @click="selectProject(project.id)"><span><strong>{{ project.name }}</strong><small v-if="project.client || project.industry">{{ [project.client, project.industry].filter(Boolean).join(' · ') }}</small></span><small>{{ t('projects.spaceCount', { count: project.count }) }}<template v-if="project.noteCount != null"> · {{ t('projects.noteCount', { count: project.noteCount }) }}</template></small></button>
          </section>
          <p v-if="search && !groups.length" class="hint">{{ t('projects.noMatch') }} <el-button link type="primary" @click="search = ''">{{ t('projects.showAll') }}</el-button></p>
        </div>
        <el-select class="mobile-projects" :model-value="hasSelection ? selectedProject.id : undefined" :aria-label="t('projects.pick')" :placeholder="t('projects.pick')" @change="selectProject">
          <el-option-group v-for="group in groups" :key="group.id" :label="t(group.title)"><el-option v-for="project in group.rows" :key="project.id" :label="project.name" :value="project.id" /></el-option-group>
        </el-select>
      </aside>
      <main v-if="hasSelection" class="project-detail">
        <header class="detail-heading"><div><h2>{{ selectedProject.name }}</h2><div class="tags"><el-tag v-if="selectedProject.client">{{ selectedProject.client }}</el-tag><el-tag v-if="selectedProject.industry" type="info">{{ selectedProject.industry }}</el-tag><el-tag v-if="selectedProject.departmentId" type="info">{{ t('projects.departmentSpace') }}</el-tag></div><p v-if="selectedProject.description" class="hint">{{ selectedProject.description }}</p></div><div class="actions"><el-button :disabled="busy" @click="openProjectAction('edit')">{{ t('common.action.edit') }}</el-button><el-dropdown trigger="click" @command="openProjectAction('delete')"><el-button :disabled="busy" :aria-label="t('projects.moreActions')">{{ t('common.action.more') }}</el-button><template #dropdown><el-dropdown-menu><el-dropdown-item command="delete">{{ t('projects.deleteProject') }}</el-dropdown-item></el-dropdown-menu></template></el-dropdown></div></header>
        <el-tabs v-model="tab">
          <el-tab-pane :label="t('projects.tab.overview')" name="overview">
            <div class="statistics">
              <section :aria-label="t('projects.stats.spaces')"><h3>{{ t('projects.tab.spaces') }}</h3><p>{{ t('projects.stats.available', { available: selectedProject.availableCount, total: selectedProject.count }) }}</p><small v-if="selectedProject.errorCount > 0" class="error">{{ t('projects.stats.errors', { count: selectedProject.errorCount }) }}</small></section>
              <section :aria-label="t('projects.stats.notes')"><h3>{{ t('projects.tab.notes') }}</h3><p v-if="noteCount !== null">{{ t('projects.stats.noteCount', { count: noteCount }) }}</p><p v-else class="hint"><el-button link type="primary" @click="tab = 'notes'">{{ t('projects.stats.viewNotes') }}</el-button></p></section>
              <section :aria-label="t('projects.stats.plugins')"><h3>{{ t('projects.tab.plugins') }}</h3><p v-if="pluginSummary">{{ t('projects.stats.pluginsEnabled', { enabled: pluginSummary.enabled, total: pluginSummary.total }) }}</p><p v-else class="hint">{{ t('projects.stats.pluginsHint') }}</p></section>
              <section :aria-label="t('projects.stats.skill')"><h3>{{ t('projects.tab.skill') }}</h3><p>{{ selectedProject.availableCount > 0 ? t('projects.stats.skillReady') : t('projects.stats.skillGeneral') }}</p></section>
            </div>
            <div class="actions shortcuts"><el-button @click="openProjectAction('bulk')">{{ t('projects.bindSpaces') }}</el-button><el-button @click="tab = 'plugins'">{{ t('projects.configurePlugins') }}</el-button><el-button @click="tab = 'members'">{{ t('projects.manageMembers') }}</el-button><el-button type="primary" :disabled="!selectedProject.availableCount" @click="openProjectAction('download')">{{ t('projects.downloadSkill') }}</el-button></div>
          </el-tab-pane>
          <el-tab-pane :label="t('projects.tab.spaces')" name="spaces">
            <el-button class="bind-button" @click="openProjectAction('bulk')">{{ t('projects.bindSpaces') }}</el-button>
            <el-table :data="projectSpaces" row-key="spaceId" :empty-text="t('projects.spaces.empty')"><el-table-column prop="name" :label="t('projects.spaces.name')" /><el-table-column :label="t('projects.spaces.status')"><template #default="{ row }"><el-tag :type="spaceStatusPresentation(row.status).type">{{ t(spaceStatusPresentation(row.status).key) }}</el-tag></template></el-table-column><el-table-column :label="t('projects.spaces.actions')"><template #default="{ row }"><el-button v-if="!row.fixedProject" link type="primary" @click="openSpaceAction('bind', row)">{{ t('projects.spaces.move') }}</el-button></template></el-table-column></el-table>
          </el-tab-pane>
          <el-tab-pane :label="t('projects.tab.notes')" name="notes" lazy><ProjectNotesPanel ref="notesRef" :key="selectedProject.id" :project-id="selectedProject.id" @summary="updateNoteCount" /></el-tab-pane>
          <el-tab-pane :label="t('projects.tab.plugins')" name="plugins"><ProjectPluginsPanel ref="pluginsRef" :key="selectedProject.id" :project-id="selectedProject.id" :project-name="selectedProject.name" @summary="pluginSummary = $event" /></el-tab-pane>
          <el-tab-pane :label="t('projects.tab.members')" name="members" lazy><ProjectMembersPanel :key="selectedProject.id" :project-id="selectedProject.id" /></el-tab-pane>
          <el-tab-pane :label="t('projects.tab.skill')" name="skill"><p>{{ t('projects.skill.about') }}</p><p class="hint">{{ t('projects.skill.general') }}</p><div class="actions"><el-button type="primary" :disabled="!selectedProject.availableCount" @click="openProjectAction('download')">{{ t('projects.downloadSkill') }}</el-button><el-button @click="openProjectAction('rotate')">{{ t('projects.rotateSkill') }}</el-button></div></el-tab-pane>
        </el-tabs>
      </main>
      <el-empty v-else-if="loaded && !loadError && !loading" :description="t('projects.empty')" />
    </div>
    <KnowledgeBaseProjectDialogs :dialog="dialog" :projects="projects" :busy="busy" :submit-error="submitError" @close="dialog = null" @submit="submitDialog" />
  </section>
</template>
<style scoped>
.project-workspace{color:var(--el-text-color-primary);padding:8px;min-width:0}.workspace-heading,.detail-heading{display:flex;justify-content:space-between;align-items:flex-start;gap:16px}.workspace-heading{margin-bottom:24px}h1{margin:0;font-size:24px}h2{margin:0 0 12px;font-size:20px}h3{font-size:14px}.hint{color:var(--el-text-color-secondary);font-size:13px}.error{color:var(--el-color-danger)}.actions,.tags{display:flex;gap:8px;flex-wrap:wrap}.actions .el-button+.el-button{margin-left:0}.workspace-body{display:grid;grid-template-columns:280px minmax(0,1fr);gap:24px;min-height:280px}.project-list{border-right:1px solid var(--el-border-color-lighter);padding-right:16px}.project-option{display:flex;justify-content:space-between;gap:8px;width:100%;text-align:left;padding:12px;border:1px solid transparent;border-radius:var(--el-border-radius-base);background:transparent;color:inherit;cursor:pointer}.project-option>span{min-width:0}.project-option strong{overflow-wrap:anywhere}.project-option small{display:block;color:var(--el-text-color-secondary);font-size:12px;margin-top:4px}.project-option>small{white-space:nowrap}.project-option[aria-pressed=true]{background:var(--el-color-primary-light-9);border-color:var(--el-color-primary-light-7)}.project-option:focus-visible{outline:2px solid var(--el-color-primary)}.project-detail{min-width:0}.detail-heading{margin-bottom:16px}.statistics{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:12px}.statistics section{padding:16px;border:1px solid var(--el-border-color-lighter);border-radius:var(--el-border-radius-base)}.statistics h3{margin:0 0 8px;font-weight:500;color:var(--el-text-color-secondary)}.statistics p{margin:0;font-size:20px;font-weight:600}.statistics p.hint{font-size:13px;font-weight:400}.project-list h3{margin:16px 4px 6px;font-size:12px;font-weight:500;color:var(--el-text-color-secondary)}.shortcuts{margin-top:24px}.bind-button{margin-bottom:16px}.mobile-projects{display:none}@media(max-width:1100px){.statistics{grid-template-columns:repeat(2,minmax(0,1fr))}}@media(max-width:1199px){.workspace-body{grid-template-columns:minmax(0,1fr)}.project-list{border:0;padding:0;display:grid;gap:12px}.desktop-projects{display:none}.mobile-projects{display:block}.workspace-heading,.detail-heading{flex-wrap:wrap}}
</style>
