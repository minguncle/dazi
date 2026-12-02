<script setup lang="ts">
import { hasCapability, canAct } from '@/auth/permissions'
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { ElMessage } from 'element-plus'
import { fmt, t } from '@/i18n'
import { LocalizedError, problemOf, say, type Problem } from '@/i18n/problem'
import { api } from './api'
import type { ProjectScope, SystemClient } from './identity-types'

type Project = { id: string; name: string }
type Dialog = { kind: 'create' } | { kind: 'edit' | 'rotate'; client: SystemClient } | { kind: 'secret'; key: string; rotated: boolean }
const clients = ref<SystemClient[]>([]), projects = ref<Project[]>([])
const loading = ref(false), busy = ref(false), error = ref<Problem>(''), formError = ref<Problem>(''), dialog = ref<Dialog | null>(null)
const name = ref(''), readProjects = ref<string[]>([]), writeProjects = ref<string[]>([])
let disposed = false
const TITLES = { create: 'system.clients.title.create', edit: 'system.clients.title.edit', rotate: 'system.clients.title.rotate', secret: 'system.clients.title.secret' }
const title = computed(() => t(TITLES[dialog.value?.kind ?? 'secret']))
// Never retain a one-time key on a list row, even if an upstream response includes it.
function publicClient(c: SystemClient): SystemClient {
  return { id: c.id, name: c.name, readProjects: c.readProjects, writeProjects: c.writeProjects, enabled: c.enabled, createdAt: c.createdAt, updatedAt: c.updatedAt, lastUsedAt: c.lastUsedAt, rotating: c.rotating }
}
function scopeLabel(scope: ProjectScope) {
  if (scope === '*') return t('system.clients.scope.all')
  if (!scope.length) return t('system.clients.scope.none')
  return fmt.list(scope.map(id => projects.value.find(p => p.id === id)?.name || t('system.clients.scope.unknown', { id })), { style: 'narrow' })
}
function scope(values: string[]): ProjectScope { return values.includes('*') ? '*' : values }
function selectScope(values: string[], target: 'read' | 'write') {
  const current = target === 'read' ? readProjects : writeProjects
  // Selecting all replaces individual selections; selecting a project after all narrows the scope.
  current.value = values.includes('*') && !current.value.includes('*') ? ['*'] : values.filter(id => id !== '*')
}
async function load() {
  loading.value = true; error.value = ''
  try {
    const [list, catalog] = await Promise.all([api<{ clients: SystemClient[] }>('/system-clients'), hasCapability('workspace.vault.projects.view') ? api<{ projects: Project[] }>('/projects') : Promise.resolve({ projects: [] })])
    if (!disposed) { clients.value = list.clients.map(publicClient); projects.value = catalog.projects.filter(p => p.id !== 'all') }
  } catch (e) { if (!disposed) error.value = problemOf(e) }
  finally { if (!disposed) loading.value = false }
}
function open(kind: 'create' | 'edit' | 'rotate', client?: SystemClient) {
  formError.value = ''; name.value = ''
  readProjects.value = client ? client.readProjects === '*' ? ['*'] : [...client.readProjects] : []
  writeProjects.value = client ? client.writeProjects === '*' ? ['*'] : [...client.writeProjects] : []
  dialog.value = kind === 'create' ? { kind } : client ? { kind, client } : null
}
function close() { if (!busy.value) { dialog.value = null; formError.value = '' } }
function updateRow(client: SystemClient) {
  const row = publicClient(client)
  clients.value = clients.value.some(c => c.id === row.id) ? clients.value.map(c => c.id === row.id ? row : c) : [...clients.value, row]
}
async function submit() {
  const action = dialog.value
  if (!action || action.kind === 'secret' || busy.value) return
  if (!canAct('workspace.vault.systemClients.view', action.kind === 'edit' ? 'update' : action.kind)) { formError.value = { key: 'system.clients.notAllowed' }; return }
  busy.value = true; formError.value = ''
  try {
    if (action.kind === 'create' && (!name.value.trim() || [...name.value.trim()].length > 40)) throw new LocalizedError('system.clients.nameLength')
    if (readProjects.value.length > 200 || writeProjects.value.length > 200) throw new LocalizedError('system.clients.tooMany')
    const result = await api<{ client: SystemClient & { key?: string } }>(action.kind === 'create' ? '/system-clients' : `/system-clients/${encodeURIComponent(action.client.id)}${action.kind === 'rotate' ? '/rotate' : ''}`, {
      method: action.kind === 'edit' ? 'PATCH' : 'POST',
      body: JSON.stringify(action.kind === 'rotate' ? {} : { ...(action.kind === 'create' ? { name: name.value.trim() } : {}), readProjects: scope(readProjects.value), writeProjects: scope(writeProjects.value) }),
    })
    if (disposed) return
    updateRow(result.client)
    dialog.value = action.kind === 'edit' ? null : { kind: 'secret', key: result.client.key || '', rotated: action.kind === 'rotate' }
  } catch (e) { if (!disposed) formError.value = problemOf(e) }
  finally { if (!disposed) busy.value = false }
}
async function toggle(client: SystemClient) {
  if (busy.value) return
  busy.value = true; error.value = ''
  try {
    const result = await api<{ client: SystemClient }>(`/system-clients/${encodeURIComponent(client.id)}`, { method: 'PATCH', body: JSON.stringify({ enabled: !client.enabled }) })
    if (!disposed) updateRow(result.client)
  } catch (e) { if (!disposed) error.value = problemOf(e) }
  finally { if (!disposed) busy.value = false }
}
async function copyKey() {
  if (dialog.value?.kind !== 'secret') return
  try { await navigator.clipboard.writeText(dialog.value.key); ElMessage.success(t('system.clients.copied')) }
  catch { formError.value = { key: 'system.clients.copyFailed' } }
}
onMounted(load)
onBeforeUnmount(() => { disposed = true; dialog.value = null })
</script>
<template>
  <section class="system-clients-page">
    <div class="toolbar"><p>{{ t('system.clients.intro') }}</p><el-button :disabled="loading || busy" @click="load">{{ t('common.action.refresh') }}</el-button><el-button type="primary" :disabled="loading || busy || Boolean(error)" v-action="'workspace.vault.systemClients.create'" @click="open('create')">{{ t('system.clients.create') }}</el-button></div>
    <p v-if="error" role="alert">{{ say(error) }}</p><p v-if="loading">{{ t('system.clients.loading') }}</p>
    <div class="table-scroll"><table :aria-label="t('system.clients.list')"><thead><tr><th>{{ t('system.clients.col.name') }}</th><th>{{ t('system.clients.col.read') }}</th><th>{{ t('system.clients.col.write') }}</th><th>{{ t('system.clients.col.status') }}</th><th>{{ t('system.clients.col.lastUsed') }}</th><th>{{ t('system.clients.col.actions') }}</th></tr></thead>
      <tbody><tr v-for="client in clients" :key="client.id"><td>{{ client.name }}</td><td>{{ scopeLabel(client.readProjects) }}</td><td>{{ scopeLabel(client.writeProjects) }}</td><td>{{ client.enabled ? t('system.clients.state.enabled') : t('system.clients.state.disabled') }}<small v-if="client.rotating">{{ t('system.clients.rotating') }}</small></td><td>{{ client.lastUsedAt ? fmt.dateTime(client.lastUsedAt) : t('system.clients.neverUsed') }}</td><td class="actions"><el-button link :disabled="busy || loading" v-action="'workspace.vault.systemClients.update'" @click="open('edit', client)">{{ t('system.clients.editScope') }}</el-button><el-button link :disabled="busy || loading" v-action="'workspace.vault.systemClients.update'" @click="toggle(client)">{{ client.enabled ? t('system.clients.disable') : t('system.clients.enable') }}</el-button><el-button link :disabled="busy || loading" v-action="'workspace.vault.systemClients.rotate'" @click="open('rotate', client)">{{ t('system.clients.rotate') }}</el-button></td></tr></tbody>
    </table></div><p v-if="!loading && !error && !clients.length">{{ t('system.clients.empty') }}</p>
    <el-dialog :model-value="Boolean(dialog)" :title="title" width="560px" class="system-client-dialog" :close-on-click-modal="!busy" :close-on-press-escape="!busy" :show-close="!busy" @update:model-value="!$event && close()">
      <form v-if="dialog?.kind === 'create' || dialog?.kind === 'edit'" class="scope-form" @submit.prevent="submit">
        <label v-if="dialog.kind === 'create'">{{ t('system.clients.name') }}<input v-model="name" :aria-label="t('system.clients.name')" :disabled="busy" maxlength="40" /></label>
        <p v-else>{{ dialog.client.name }}</p>
        <label>{{ t('system.clients.readLabel') }}<el-select :model-value="readProjects" multiple filterable :aria-label="t('system.clients.readLabel')" :disabled="busy" @update:model-value="selectScope($event, 'read')"><el-option :label="t('system.clients.scope.all')" value="*" /><el-option v-for="project in projects" :key="project.id" :label="project.name" :value="project.id" /></el-select></label>
        <label>{{ t('system.clients.writeLabel') }}<el-select :model-value="writeProjects" multiple filterable :aria-label="t('system.clients.writeLabel')" :disabled="busy" @update:model-value="selectScope($event, 'write')"><el-option :label="t('system.clients.scope.all')" value="*" /><el-option v-for="project in projects" :key="project.id" :label="project.name" :value="project.id" /></el-select></label>
        <p>{{ t('system.clients.scopeHint') }}</p>
      </form>
      <template v-else-if="dialog?.kind === 'rotate'"><p>{{ t('system.clients.rotateConfirm', { name: dialog.client.name }) }}</p><p>{{ t('system.clients.rotateHint') }}</p><p v-if="dialog.client.rotating">{{ t('system.clients.rotateAgain') }}</p></template>
      <div v-else-if="dialog?.kind === 'secret'" class="secret-panel" role="status"><p>{{ t('system.clients.secretOnce') }}</p><p v-if="dialog.rotated">{{ t('system.clients.oldKeyHint') }}</p><textarea v-if="dialog.key" :value="dialog.key" readonly :aria-label="t('system.clients.newKey')" rows="3" /><p v-else role="alert">{{ t('system.clients.noKey') }}</p><el-button v-if="dialog.key" @click="copyKey">{{ t('system.clients.copyKey') }}</el-button></div>
      <p v-if="formError" role="alert">{{ say(formError) }}</p>
      <template #footer><el-button :disabled="busy" @click="close">{{ dialog?.kind === 'secret' ? t('system.clients.savedClose') : t('common.action.cancel') }}</el-button><el-button v-if="dialog && dialog.kind !== 'secret'" type="primary" :loading="busy" @click="submit">{{ dialog.kind === 'create' ? t('system.clients.createKey') : dialog.kind === 'rotate' ? t('system.clients.confirmRotate') : t('system.clients.saveScope') }}</el-button></template>
    </el-dialog>
  </section>
</template>
<style scoped>
.system-clients-page{display:grid;gap:16px}.toolbar{display:flex;align-items:center;gap:12px;flex-wrap:wrap}.toolbar p{flex:1;min-width:220px}.table-scroll{overflow:auto}table{width:100%;border-collapse:collapse;background:var(--el-bg-color)}th,td{padding:14px;text-align:left;border-bottom:1px solid var(--el-border-color-lighter)}.actions{white-space:nowrap}.scope-form{display:grid;gap:16px}.scope-form label{display:grid;gap:8px}.scope-form input,.secret-panel textarea{box-sizing:border-box;width:100%;padding:10px;border:1px solid var(--el-border-color);border-radius:6px;background:var(--el-bg-color);color:var(--el-text-color-primary);font:inherit}.secret-panel textarea{margin-bottom:12px;overflow-wrap:anywhere}[role=alert]{color:var(--el-color-danger)}:global(.system-client-dialog){max-width:calc(100vw - 32px)}
</style>
