<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { FolderOpened } from '@element-plus/icons-vue'
import { t } from '@/i18n'
import { problemOf, say, type Problem } from '@/i18n/problem'
import type { KnowledgeBaseProject, ProjectDialog, ProjectDialogSubmission, ProjectPlugin } from './knowledge-base-project-types'
import { spaceStatusPresentation, spaceProjectIds } from './project-space-types'
import { pluginFormRow, pluginParams, addScope, removeScope, paramPlaceholder, type PluginFormRow } from './plugin-form'
import ProjectMembersPanel from './ProjectMembersPanel.vue'
const props = defineProps<{ dialog: ProjectDialog | null; projects: KnowledgeBaseProject[]; busy: boolean; submitError?: Problem }>()
const emit = defineEmits<{ close: []; submit: [value: ProjectDialogSubmission] }>()
const membersBusy = ref(false)
const pending = computed(() => props.busy || membersBusy.value)
const name = ref(''); const description = ref(''); const client = ref(''); const industry = ref(''); const listing = ref('department'); const projectIds = ref<string[]>([]); const spaceIds = ref<string[]>([]); const error = ref<Problem>('')
watch(() => props.dialog, action => {
  membersBusy.value = false
  name.value = action?.kind === 'edit' ? action.project.name : ''
  description.value = action?.kind === 'edit' ? action.project.description || '' : ''
  client.value = action?.kind === 'edit' ? action.project.client || '' : ''
  industry.value = action?.kind === 'edit' ? action.project.industry || '' : ''
  listing.value = action?.kind === 'edit' ? action.project.listing || 'department' : 'department'
  projectIds.value = action?.kind === 'bind' ? [...spaceProjectIds(action.space)] : []
  spaceIds.value = []; error.value = ''
})
const pluginForm = ref<Record<string, PluginFormRow>>({})
watch(() => props.dialog?.kind === 'plugins' ? props.dialog.plugins : null, plugins => {
  pluginForm.value = Object.fromEntries((plugins ?? []).map(p => [p.id, pluginFormRow(p)]))
})
function pluginSubmission(plugins: ProjectPlugin[]) {
  return plugins.filter(p => p.binding || pluginForm.value[p.id]?.enabled).map(p => ({
    id: p.id, enabled: Boolean(pluginForm.value[p.id]?.enabled), params: pluginParams(p, pluginForm.value[p.id]!),
  }))
}
// Stable values; the title and the button are said where the dialog is drawn.
const TITLES = { members: 'projects.dialog.members', plugins: 'projects.dialog.plugins', create: 'projects.dialog.create', edit: 'projects.dialog.edit', bind: 'projects.dialog.bind', bulk: 'projects.dialog.bulk', download: 'projects.dialog.download', delete: 'projects.dialog.delete', rotate: 'projects.dialog.rotate' }
const BUTTONS = { members: '', plugins: 'projects.dialog.savePlugins', create: 'projects.dialog.confirmCreate', edit: 'projects.dialog.saveChanges', bind: 'projects.dialog.saveBinding', bulk: 'projects.dialog.confirmBind', download: 'projects.dialog.downloadZip', delete: 'projects.dialog.confirmDelete', rotate: 'projects.dialog.confirmRotate' }
// Who sees a project in the directory people ask to join from.
const LISTINGS = [{ value: 'department', key: 'projects.listing.department' }, { value: 'company', key: 'projects.listing.company' }, { value: 'hidden', key: 'projects.listing.hidden' }]
const title = computed(() => props.dialog ? t(TITLES[props.dialog.kind]) : '')
// A department space keeps its content under the department and has no client; every other project needs one.
const clientRequired = computed(() => props.dialog?.kind === 'create' || (props.dialog?.kind === 'edit' && !props.dialog.project.departmentId))
const submitDisabled = computed(() => props.busy || (props.dialog?.kind === 'bulk' && (!spaceIds.value.length || spaceIds.value.length > 100)) || (props.dialog?.kind === 'download' && (props.dialog.loading || Boolean(props.dialog.error) || !props.dialog.project.availableCount)) || (props.dialog?.kind === 'plugins' && (props.dialog.loading || Boolean(props.dialog.error))))
function submit() {
  if (props.dialog?.kind === 'members') return
  error.value = ''
  if (props.dialog?.kind === 'create' || props.dialog?.kind === 'edit') {
    const normalizedName = name.value.normalize('NFC').trim()
    const normalizedDescription = description.value.normalize('NFC').trim()
    if (!normalizedName || Array.from(normalizedName).length > 80) { error.value = { key: 'projects.form.nameLength' }; return }
    if (Array.from(normalizedDescription).length > 500) { error.value = { key: 'projects.form.descriptionLength' }; return }
    const normalizedClient = client.value.normalize('NFC').trim(), normalizedIndustry = industry.value.normalize('NFC').trim()
    if (Array.from(normalizedClient).length > 40 || Array.from(normalizedIndustry).length > 40) { error.value = { key: 'projects.form.tagLength' }; return }
    if (!normalizedClient && clientRequired.value) { error.value = { key: 'projects.form.clientRequired' }; return }
    emit('submit', { name: normalizedName, description: normalizedDescription, client: normalizedClient, industry: normalizedIndustry, ...(props.dialog?.kind === 'edit' ? { listing: listing.value } : {}) }); return
  }
  if (props.dialog?.kind === 'plugins') {
    try { emit('submit', { plugins: pluginSubmission(props.dialog.plugins) }) } catch (e) { error.value = problemOf(e) }
    return
  }
  emit('submit', { projectIds: projectIds.value, spaceIds: spaceIds.value })
}
</script>
<template>
  <el-dialog :model-value="Boolean(dialog)" :title="title" :width="dialog?.kind === 'members' ? '720px' : '520px'" class="knowledge-project-dialog" :close-on-click-modal="!pending" :close-on-press-escape="!pending" :show-close="!pending" @update:model-value="!$event && !pending && emit('close')">
    <template #header><span class="project-dialog-title"><el-icon v-if="dialog?.kind === 'bind'"><FolderOpened /></el-icon>{{ title }}</span></template>
    <form v-if="dialog" class="project-dialog-form" @submit.prevent="submit">
      <template v-if="dialog.kind === 'members'">
        <h3>{{ dialog.project.name }}</h3>
        <ProjectMembersPanel :key="dialog.project.id" :project-id="dialog.project.id" @busy="membersBusy = $event" />
      </template>
      <template v-else-if="dialog.kind === 'create' || dialog.kind === 'edit'">
        <label>{{ t('projects.form.name') }} <span aria-hidden="true">*</span><input v-model="name" :aria-label="t('projects.form.name')" :placeholder="t('projects.form.namePlaceholder')" :disabled="busy" autofocus /></label>
        <label>{{ clientRequired ? t('projects.form.client') : t('projects.form.clientOptional') }}<input v-model="client" :aria-label="t('projects.form.client')" :placeholder="clientRequired ? t('projects.form.clientPlaceholder') : t('projects.form.clientNotNeeded')" :disabled="busy" /></label>
        <label>{{ t('projects.form.industryOptional') }}<input v-model="industry" :aria-label="t('projects.form.industry')" :placeholder="t('projects.form.industryPlaceholder')" :disabled="busy" /></label>
        <label>{{ t('projects.form.descriptionOptional') }}<textarea v-model="description" :aria-label="t('projects.form.description')" rows="3" :placeholder="t('projects.form.descriptionPlaceholder')" :disabled="busy" /></label>
        <label v-if="dialog.kind === 'edit'">{{ t('projects.form.listing') }}<select v-model="listing" :aria-label="t('projects.form.listing')" :disabled="busy"><option v-for="option in LISTINGS" :key="option.value" :value="option.value">{{ t(option.key) }}</option></select><small>{{ t('projects.form.listingHint') }}</small></label>
        <p class="project-hint">{{ t('projects.form.rules') }}</p>
        <div class="project-callout">{{ t('projects.form.callout') }}</div>
      </template>
      <template v-else-if="dialog.kind === 'bind'">
        <p>{{ t('projects.bindDialog.intro', { name: dialog.space.name }) }}</p>
        <label>{{ t('projects.bindDialog.projects') }}<el-select v-model="projectIds" :aria-label="t('projects.bindDialog.projects')" multiple filterable clearable :placeholder="t('projects.bindDialog.placeholder')" :disabled="busy" style="width: 100%"><el-option v-for="project in projects.filter(p => p.id !== 'general')" :key="project.id" :value="project.id" :label="project.name" /></el-select></label>
        <div class="project-callout">{{ t('projects.bindDialog.callout') }}</div>
      </template>
      <template v-else-if="dialog.kind === 'bulk'">
        <p>{{ t('projects.bulkDialog.intro', { name: dialog.project.name }) }}</p>
        <div class="project-checklist"><label v-for="space in dialog.candidates" :key="space.spaceId"><input v-model="spaceIds" type="checkbox" :value="space.spaceId" :disabled="busy || (spaceIds.length >= 100 && !spaceIds.includes(space.spaceId))" /><span>{{ space.name }}</span><el-tag size="small" :type="spaceStatusPresentation(space.status).type">{{ t(spaceStatusPresentation(space.status).key) }}</el-tag></label></div>
        <p v-if="!dialog.candidates.length" class="project-hint">{{ t('projects.bulkDialog.none') }}</p>
        <p class="project-hint">{{ t('projects.bulkDialog.selected', { selected: spaceIds.length }) }}</p>
        <div class="project-callout">{{ t('projects.bulkDialog.callout') }}</div>
      </template>
      <template v-else-if="dialog.kind === 'download'">
        <h3>{{ dialog.project.name }}</h3>
        <p>{{ t('projects.downloadDialog.summary', { available: dialog.project.availableCount, unimported: dialog.project.unimportedCount, errors: dialog.project.errorCount }) }}</p>
        <p v-if="dialog.loading" class="project-hint">{{ t('projects.downloadDialog.checking') }}</p>
        <p v-if="dialog.changed" role="status" class="project-hint">{{ t('projects.downloadDialog.changed') }}</p>
        <p v-if="dialog.error" role="alert" class="project-form-error">{{ say(dialog.error) }}</p>
        <div class="project-checklist" :aria-label="t('projects.downloadDialog.list')">
          <label v-for="space in dialog.members" :key="space.spaceId"><span>{{ space.name }}</span><el-tag size="small" :type="spaceStatusPresentation(space.status).type">{{ t(spaceStatusPresentation(space.status).key) }}</el-tag><small v-if="space.status !== 'imported' || space.resourceCheck !== 'exists'">{{ t('projects.downloadDialog.notSearchable') }}</small></label>
        </div>
        <p v-if="!dialog.project.availableCount" class="project-hint">{{ t('projects.downloadDialog.noneAvailable') }}</p>
        <div class="project-callout">{{ t('projects.downloadDialog.read') }}<br />{{ t('projects.downloadDialog.write') }}<br />{{ t('projects.downloadDialog.follow') }}</div>
        <p class="project-hint">{{ t('projects.downloadDialog.secret') }}</p>
      </template>
      <template v-else-if="dialog.kind === 'delete'">
        <p>{{ t('projects.deleteDialog.confirm', { name: dialog.project.name, count: dialog.project.count }) }}</p>
        <div class="project-callout">{{ t('projects.deleteDialog.callout') }}</div>
      </template>
      <template v-else-if="dialog.kind === 'plugins'">
        <p>{{ t('projects.pluginsDialog.intro', { name: dialog.project.name }) }}</p>
        <p v-if="dialog.loading" class="project-hint">{{ t('plugins.loading') }}</p>
        <p v-if="dialog.error" role="alert" class="project-form-error">{{ say(dialog.error) }}</p>
        <div v-for="plugin in dialog.plugins" :key="plugin.id" class="project-plugin">
          <label class="project-plugin-head"><input v-if="pluginForm[plugin.id]" v-model="pluginForm[plugin.id].enabled" type="checkbox" :aria-label="t('plugins.enableLabel', { name: plugin.name })" :disabled="busy" /><b>{{ plugin.name }}</b><el-tag v-if="!plugin.available" size="small" type="warning">{{ plugin.reason || t('plugins.unavailable') }}</el-tag></label>
          <p class="project-hint">{{ plugin.description }}<template v-if="plugin.owner">{{ t('plugins.ownerInline', { owner: plugin.owner }) }}</template></p>
          <template v-if="pluginForm[plugin.id]">
            <label v-for="(spec, key) in plugin.projectParams" :key="key" class="project-plugin-param" :title="spec.description">{{ key }}<input v-model="pluginForm[plugin.id].values[key]" :aria-label="`${plugin.name} ${key}`" :type="spec.secret ? 'password' : 'text'" autocomplete="off" :placeholder="paramPlaceholder(spec, !!pluginForm[plugin.id].saved[key])" :inputmode="spec.type === 'string' ? 'text' : spec.type === 'number' ? 'decimal' : 'numeric'" :disabled="busy" /></label>
            <div class="project-plugin-scopes">
              <p class="project-hint">{{ t('projects.pluginsDialog.scopesHint') }}</p>
              <div v-for="(scopeRow, index) in pluginForm[plugin.id].scopes" :key="index" class="project-plugin-scope">
                <input v-model="scopeRow.name" :aria-label="t('plugins.scopeName', { plugin: plugin.name, index: index + 1 })" :placeholder="t('plugins.scopeNamePlaceholder')" :disabled="busy" />
                <input v-for="(spec, key) in plugin.projectParams" :key="key" v-model="scopeRow.values[key]" :aria-label="t('plugins.scopeParam', { plugin: plugin.name, index: index + 1, key: String(key) })" :type="spec.secret ? 'password' : 'text'" autocomplete="off" :placeholder="spec.secret && scopeRow.saved[key] ? t('plugins.savedPlaceholder', { key: String(key) }) : String(key)" :disabled="busy" />
                <button type="button" class="project-plugin-scope-remove" :aria-label="t('plugins.removeScope', { plugin: plugin.name, index: index + 1 })" :disabled="busy" @click="removeScope(pluginForm[plugin.id]!, index)">{{ t('common.action.remove') }}</button>
              </div>
              <el-button size="small" :disabled="busy" @click="addScope(pluginForm[plugin.id]!, plugin.projectParams)">{{ t('plugins.addScope') }}</el-button>
            </div>
          </template>
        </div>
        <div class="project-callout">{{ t('projects.pluginsDialog.callout') }}</div>
      </template>
      <template v-else-if="dialog.kind === 'rotate'">
        <p>{{ t('projects.rotateDialog.confirm', { name: dialog.project.name }) }}</p>
        <div class="project-callout">{{ t('projects.rotateDialog.callout') }}</div>
      </template>
      <p v-if="submitError" role="alert" class="project-form-error">{{ say(submitError) }}</p>
      <p v-if="error" role="alert" class="project-form-error">{{ say(error) }}</p>
      <button type="submit" hidden aria-hidden="true" tabindex="-1" />
    </form>
    <template #footer><el-button :disabled="pending" @click="emit('close')">{{ dialog?.kind === 'members' ? t('common.action.close') : t('common.action.cancel') }}</el-button><el-button v-if="dialog?.kind !== 'members'" :type="dialog?.kind === 'delete' ? 'danger' : 'primary'" :loading="busy" :disabled="submitDisabled" @click="submit">{{ dialog ? t(BUTTONS[dialog.kind]) : t('common.action.confirm') }}</el-button></template>
  </el-dialog>
</template>
<style scoped>
.project-dialog-title{display:inline-flex;align-items:center;gap:8px;font-size:18px;color:var(--el-text-color-primary)}

.project-plugin-scopes{display:grid;gap:8px;margin-top:6px}.project-plugin-scope{display:flex;gap:6px;flex-wrap:wrap}.project-plugin-scope input{flex:1;min-width:110px;padding:6px 8px;border:1px solid var(--el-border-color);border-radius:6px;background:var(--el-bg-color);color:var(--el-text-color-primary);font:inherit}.project-plugin-scope-remove{border:0;background:none;color:var(--el-color-danger);cursor:pointer}
.project-dialog-form{display:grid;gap:16px;line-height:1.8}.project-dialog-form p,.project-dialog-form h3{margin:0}.project-dialog-form>label{display:grid;gap:8px;font-size:13px;color:var(--el-text-color-regular)}.project-dialog-form>label>input:not([type=checkbox]),.project-dialog-form textarea,.project-dialog-form select{box-sizing:border-box;width:100%;padding:10px 12px;border:1px solid var(--el-border-color);border-radius:7px;font:inherit;color:var(--el-text-color-primary);background:var(--el-bg-color);resize:vertical}.project-dialog-form>label>input:focus,.project-dialog-form textarea:focus,.project-dialog-form select:focus{outline:2px solid var(--el-color-primary-light-5);outline-offset:1px}.project-callout{padding:13px 15px;border:1px solid var(--el-color-primary-light-8);border-radius:8px;background:var(--el-color-primary-light-9);font-size:13px;color:var(--el-text-color-regular)}.project-hint{font-size:12px;color:var(--el-text-color-secondary)}.project-checklist{max-height:260px;overflow:auto}.project-checklist label{display:flex;align-items:center;gap:9px;padding:10px 0}.project-checklist label span{overflow-wrap:anywhere}.project-checklist .el-tag{margin-left:auto;flex-shrink:0}.project-form-error{color:var(--el-color-danger);font-size:13px}.project-plugin{display:grid;gap:6px;padding:12px 14px;border:1px solid var(--el-border-color-lighter);border-radius:8px}.project-plugin-head{display:flex;align-items:center;gap:8px}.project-plugin-param{display:grid;grid-template-columns:96px 1fr;align-items:center;gap:8px;font-size:13px;color:var(--el-text-color-regular)}.project-plugin-param input{box-sizing:border-box;width:100%;padding:6px 10px;border:1px solid var(--el-border-color);border-radius:6px;font:inherit}:global(.knowledge-project-dialog){max-width:calc(100vw - 32px)}
</style>
