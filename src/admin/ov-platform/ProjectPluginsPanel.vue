<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { t } from '@/i18n'
import { problemOf, say, type Problem } from '@/i18n/problem'
import { api } from './api'
import type { ProjectPlugin } from './knowledge-base-project-types'
import { pluginFormRow, pluginParams, addScope, removeScope, toggleClear, paramPlaceholder, pluginText, paramTitle, type PluginFormRow } from './plugin-form'

const props = defineProps<{ projectId: string; projectName: string }>()
const emit = defineEmits<{ summary: [value: { enabled: number; total: number }] }>()
const plugins = ref<ProjectPlugin[]>([])
const forms = ref<Record<string, PluginFormRow>>({})
const saving = ref<Record<string, boolean>>({}), errors = ref<Record<string, Problem>>({})
const loading = ref(false), loadError = ref<Problem>('')
let generation = 0, requestId = 0
function summarize() { emit('summary', { enabled: plugins.value.filter(p => p.binding?.enabled).length, total: plugins.value.length }) }
async function load() {
  if (Object.values(saving.value).some(Boolean)) return
  const version = generation, request = ++requestId
  loading.value = true; loadError.value = ''
  try {
    const result = await api<{ plugins: ProjectPlugin[] }>(`/kb-projects/${encodeURIComponent(props.projectId)}/plugins`)
    if (version !== generation || request !== requestId) return
    plugins.value = result.plugins
    forms.value = Object.fromEntries(result.plugins.map(p => [p.id, pluginFormRow(p)]))
    summarize()
  } catch (error) {
    if (version === generation && request === requestId) loadError.value = problemOf(error)
  } finally { if (version === generation && request === requestId) loading.value = false }
}
async function save(plugin: ProjectPlugin) {
  if (saving.value[plugin.id]) return
  const version = generation, projectId = props.projectId, row = forms.value[plugin.id]!
  errors.value[plugin.id] = ''
  saving.value[plugin.id] = true
  try {
    const params = pluginParams(plugin, row)
    await api(`/kb-projects/${encodeURIComponent(projectId)}/plugins/${encodeURIComponent(plugin.id)}`, { method: 'PUT', body: JSON.stringify({ params, enabled: row.enabled }) })
    if (version !== generation) return
    ElMessage.success(t('plugins.savedNotice', { name: pluginText(plugin.nameIn, plugin.name) }))
    const request = ++requestId
    const result = await api<{ plugins: ProjectPlugin[] }>(`/kb-projects/${encodeURIComponent(projectId)}/plugins`)
    if (version !== generation) return
    // Refresh the saved card only: other cards may have unsaved edits or their own request in flight.
    const saved = result.plugins.find(p => p.id === plugin.id)
    if (saved) forms.value[plugin.id] = pluginFormRow(saved)
    if (request === requestId) { plugins.value = result.plugins; summarize() }
  } catch (error) {
    if (version === generation) errors.value[plugin.id] = problemOf(error)
  } finally { if (version === generation) saving.value[plugin.id] = false }
}
watch(() => props.projectId, () => {
  generation++; plugins.value = []; forms.value = {}; saving.value = {}; errors.value = {}
  void load()
}, { immediate: true })
onBeforeUnmount(() => { generation++ })
defineExpose({ reload: load })
</script>

<template>
  <div class="project-plugins-panel" :aria-label="t('plugins.panel', { name: projectName })">
    <p class="hint">{{ t('plugins.hint') }}</p>
    <p v-if="loading" role="status">{{ t('plugins.loading') }}</p>
    <div v-else-if="loadError" role="alert" class="error">{{ say(loadError) }} <el-button @click="load">{{ t('common.action.retry') }}</el-button></div>
    <el-empty v-else-if="!plugins.length" :description="t('plugins.empty')" />
    <div v-else class="plugin-cards">
      <section v-for="plugin in plugins" :key="plugin.id" class="plugin-card" :aria-label="pluginText(plugin.nameIn, plugin.name)">
        <template v-if="forms[plugin.id]">
          <header><h3>{{ pluginText(plugin.nameIn, plugin.name) }}</h3><el-tag :type="plugin.binding?.enabled ? 'success' : 'info'">{{ plugin.binding?.enabled ? t('plugins.enabled') : t('plugins.disabled') }}</el-tag><el-tag v-if="plugin.available === false" type="warning">{{ t('plugins.unavailableReason', { reason: plugin.reason || t('plugins.serviceUnavailable') }) }}</el-tag><el-switch v-model="forms[plugin.id]!.enabled" :aria-label="t('plugins.enableLabel', { name: pluginText(plugin.nameIn, plugin.name) })" :disabled="saving[plugin.id]" /></header>
          <p>{{ pluginText(plugin.descriptionIn, plugin.description) }}</p><p v-if="plugin.owner" class="hint">{{ t('plugins.owner', { owner: pluginText(plugin.ownerIn, plugin.owner) }) }}</p>
          <template v-if="plugin.binding || forms[plugin.id]!.enabled">
            <div v-for="(spec, key) in plugin.projectParams" :key="key" class="param">
              <label :for="`plugin-${plugin.id}-${key}`">{{ paramTitle(spec, String(key)) }} <small v-if="spec.optional" class="hint">{{ t('plugins.optional') }}</small> <small v-if="spec.secret" class="hint">{{ t('plugins.encrypted') }}</small> <small v-if="spec.secret && forms[plugin.id]!.saved[key]" class="hint">{{ t('plugins.saved') }}</small></label>
              <div class="param-input">
                <el-input :id="`plugin-${plugin.id}-${key}`" v-model="forms[plugin.id]!.values[key]" :aria-label="`${pluginText(plugin.nameIn, plugin.name)} ${paramTitle(spec, String(key))}`" :type="spec.secret ? 'password' : 'text'" autocomplete="off" :placeholder="paramPlaceholder(spec, !!forms[plugin.id]!.saved[key], !!forms[plugin.id]!.cleared[key])" :disabled="saving[plugin.id] || !!forms[plugin.id]!.cleared[key]" />
                <el-button v-if="spec.optional && spec.secret && forms[plugin.id]!.saved[key]" :aria-label="t(forms[plugin.id]!.cleared[key] ? 'plugins.keepLabel' : 'plugins.clearLabel', { name: pluginText(plugin.nameIn, plugin.name), key: paramTitle(spec, String(key)) })" :disabled="saving[plugin.id]" @click="toggleClear(forms[plugin.id]!, String(key))">{{ forms[plugin.id]!.cleared[key] ? t('plugins.keep') : t('plugins.clear') }}</el-button>
              </div>
              <small v-if="pluginText(spec.descriptionIn, spec.description)" class="hint">{{ pluginText(spec.descriptionIn, spec.description) }}</small>
            </div>
            <div class="scopes">
              <p class="hint">{{ t('plugins.scopesHint') }}</p>
              <div v-if="forms[plugin.id]!.scopes.length" class="scope-table"><table><thead><tr><th>{{ t('plugins.scopeColumn') }}</th><th v-for="(spec, key) in plugin.projectParams" :key="key">{{ paramTitle(spec, String(key)) }}</th><th>{{ t('plugins.scopeActions') }}</th></tr></thead><tbody>
                <tr v-for="(scope, index) in forms[plugin.id]!.scopes" :key="index">
                  <td><el-input v-model="scope.name" :aria-label="t('plugins.scopeName', { plugin: pluginText(plugin.nameIn, plugin.name), index: index + 1 })" :disabled="saving[plugin.id]" /></td>
                  <td v-for="(spec, key) in plugin.projectParams" :key="key"><el-input v-model="scope.values[key]" :aria-label="t('plugins.scopeParam', { plugin: pluginText(plugin.nameIn, plugin.name), index: index + 1, key: paramTitle(spec, String(key)) })" :type="spec.secret ? 'password' : 'text'" autocomplete="off" :placeholder="spec.secret && scope.saved[key] ? t('plugins.savedPlaceholder', { key: String(key) }) : String(key)" :disabled="saving[plugin.id]" /></td>
                  <td><el-button :aria-label="t('plugins.removeScope', { plugin: pluginText(plugin.nameIn, plugin.name), index: index + 1 })" :disabled="saving[plugin.id]" @click="removeScope(forms[plugin.id]!, index)">{{ t('common.action.remove') }}</el-button></td>
                </tr>
              </tbody></table></div>
              <el-button :disabled="saving[plugin.id]" @click="addScope(forms[plugin.id]!, plugin.projectParams)">{{ t('plugins.addScope') }}</el-button>
            </div>
          </template>
          <p v-else class="hint">{{ t('plugins.enableFirst') }}</p>
          <p v-if="errors[plugin.id]" role="alert" class="error">{{ say(errors[plugin.id]) }}</p>
          <footer><el-button type="primary" :aria-label="t('plugins.saveLabel', { name: pluginText(plugin.nameIn, plugin.name) })" :loading="saving[plugin.id]" :disabled="!plugin.binding && !forms[plugin.id]!.enabled" @click="save(plugin)">{{ t('common.action.save') }}</el-button></footer>
        </template>
      </section>
    </div>
  </div>
</template>
<style scoped>
.hint{font-size:12px;color:var(--el-text-color-secondary)}.error{color:var(--el-color-danger)}.plugin-cards{display:grid;grid-template-columns:minmax(0,1fr);gap:16px}.plugin-card{min-width:0;padding:20px;border:1px solid var(--el-border-color);border-radius:var(--el-border-radius-base);background:var(--el-bg-color)}header{display:flex;align-items:center;gap:10px;flex-wrap:wrap}header h3{margin:0}header .el-tag{max-width:100%;height:auto;white-space:normal;line-height:1.5}header .el-switch{margin-left:auto}.param{display:grid;gap:6px;margin:16px 0}.param-input{display:flex;gap:8px}.param-input .el-input{flex:1;min-width:0}.scopes{margin:16px 0}.scope-table{overflow:auto;margin-bottom:12px}table{width:100%;border-collapse:collapse}th,td{padding:6px;text-align:left}td .el-input{min-width:140px}footer{display:flex;justify-content:flex-end}
</style>
