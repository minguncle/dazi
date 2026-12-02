<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { Search, Refresh } from '@element-plus/icons-vue'
import { fmt, t } from '@/i18n'
import { messageOf, problemOf, say, type Problem } from '@/i18n/problem'
import { api } from './api'

type Cache = { id: string; spaceId: string; title: string; project: string; purpose: string; tags: string[]; summary: string; content: string; sessionRef: string; revision: number; updatedAt: string; scopeLabel?: string; projectId?: string; projectDeleted?: boolean }
const caches = ref<Cache[]>([])
const spaces = computed(() => Array.from(new Map(caches.value.map(cache => [cache.spaceId, { spaceId: cache.spaceId, name: cache.scopeLabel || cache.project }])).values()))
const query = ref('')
const project = ref('')
const spaceId = ref('')
const loading = ref(false)
const error = ref<Problem>('')
const selected = ref<Cache | null>(null)
const tagText = ref('')
const saving = ref(false)
const projects = computed(() => [...new Set(caches.value.map(item => item.project))])
const visible = computed(() => caches.value.filter(item => {
  const haystack = [item.title, item.project, item.purpose, item.summary, ...item.tags].join(' ').toLowerCase()
  return (!query.value || haystack.includes(query.value.toLowerCase())) && (!project.value || project.value === item.project) && (!spaceId.value || spaceId.value === item.spaceId)
}))
const spaceName = (id: string) => spaces.value.find(item => item.spaceId === id)?.name || id
const time = (value: string) => fmt.dateTime(value)
// Tags are typed separated by commas, Chinese or not; they are shown back with the language's own.
const tagList = (tags: string[]) => fmt.list(tags, { style: 'narrow' })
async function load() {
  loading.value = true; error.value = ''
  try {
    const result = await api<{ caches: Cache[] }>('/context-caches')
    caches.value = result.caches
  } catch (e) { error.value = problemOf(e) }
  finally { loading.value = false }
}
async function open(item: Cache) {
  try {
    selected.value = (await api<{ cache: Cache }>(`/context-caches/${item.id}`)).cache
    tagText.value = selected.value.tags.join(t('contexts.tagSeparator'))
  } catch (e) { ElMessage.error(messageOf(e)) }
}
async function save() {
  if (!selected.value) return
  saving.value = true
  try {
    const tags = tagText.value.split(/[,，]/).map(tag => tag.trim()).filter(Boolean)
    selected.value = (await api<{ cache: Cache }>(`/context-caches/${selected.value.id}`, {
      method: 'PUT', body: JSON.stringify({ ...selected.value, tags, labelsConfirmed: true }),
    })).cache
    ElMessage.success(t('contexts.saved')); await load()
  } catch (e) { ElMessage.error(messageOf(e)) }
  finally { saving.value = false }
}
async function remove(item: Cache) {
  try {
    await ElMessageBox.confirm(t('contexts.deleteConfirm', { title: item.title }), t('contexts.deleteTitle'), { type: 'warning', confirmButtonText: t('common.action.delete'), cancelButtonText: t('common.action.cancel') })
    await api(`/context-caches/${item.id}`, { method: 'DELETE' })
    if (selected.value?.id === item.id) selected.value = null
    ElMessage.success(t('contexts.deleted')); await load()
  } catch (e) { if (e !== 'cancel' && e !== 'close') ElMessage.error(messageOf(e)) }
}
/** The cached context as a Markdown file, its headings in the language of the moment; what people wrote stays as it is. */
function exportContext() {
  if (!selected.value) return
  const item = selected.value
  const body = [
    `# ${item.title}`, '',
    t('contexts.export.project', { value: item.project }), t('contexts.export.purpose', { value: item.purpose }),
    t('contexts.export.tags', { value: tagList(item.tags) }), t('contexts.export.session', { value: item.sessionRef || t('contexts.export.none') }), '',
    `## ${t('contexts.export.summary')}`, item.summary, '', `## ${t('contexts.export.context')}`, item.content, '',
  ].join('\n')
  const url = URL.createObjectURL(new Blob([body], { type: 'text/markdown;charset=utf-8' }))
  const link = document.createElement('a'); link.href = url; link.download = t('contexts.export.fileName', { title: item.title.replace(/[\\/:*?"<>|]/g, '-') }); link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
onMounted(() => {
  void load()
})
</script>

<template>
  <section class="context-cache-page">
    <div class="cache-intro">
      <p>{{ t('contexts.intro') }}</p>
      <el-button :icon="Refresh" :loading="loading" @click="load">{{ t('common.action.refresh') }}</el-button>
    </div>
    <el-alert type="info" :closable="false" show-icon :title="t('contexts.howTo')" />
    <div class="cache-filters">
      <el-input v-model="query" :prefix-icon="Search" clearable :aria-label="t('contexts.search')" :placeholder="t('contexts.searchPlaceholder')" />
      <el-select v-model="project" clearable :placeholder="t('contexts.allProjects')" :aria-label="t('contexts.filterProject')"><el-option v-for="value in projects" :key="value" :label="value" :value="value" /></el-select>
      <el-select v-model="spaceId" clearable :placeholder="t('contexts.allSpaces')" :aria-label="t('contexts.filterSpace')"><el-option v-for="space in spaces" :key="space.spaceId" :label="space.name" :value="space.spaceId" /></el-select>
    </div>
    <el-alert v-if="error" :title="say(error)" type="error" :closable="false" />
    <p class="cache-count">{{ t('contexts.count', { count: visible.length }) }}<span v-if="caches.length === 500">{{ t('contexts.capped') }}</span></p>
    <div v-loading="loading" class="cache-list">
      <el-empty v-if="!visible.length && !loading && !error" :description="t('contexts.empty')" />
      <article v-for="item in visible" :key="item.id" class="cache-card">
        <div class="cache-card-heading"><h3>{{ item.title }}</h3><el-tag effect="plain" :type="item.projectDeleted ? 'info' : 'primary'">{{ item.scopeLabel || spaceName(item.spaceId) }}</el-tag></div>
        <p class="cache-project">{{ item.project }} · {{ item.purpose }}</p>
        <p class="cache-summary">{{ item.summary }}</p>
        <div class="cache-tags"><el-tag v-for="tag in item.tags" :key="tag" type="info" size="small">{{ tag }}</el-tag></div>
        <footer><span>{{ time(item.updatedAt) }}</span><div><el-button text type="primary" @click="open(item)">{{ t('contexts.open') }}</el-button><el-button text type="danger" @click="remove(item)">{{ t('common.action.delete') }}</el-button></div></footer>
      </article>
    </div>
    <el-drawer :model-value="!!selected" :title="t('contexts.detail')" size="min(760px, 96vw)" @close="selected = null">
      <el-form v-if="selected" label-position="top">
        <el-form-item :label="t('contexts.field.title')" required><el-input v-model="selected.title" maxlength="200" /></el-form-item>
        <el-form-item :label="t('contexts.field.project')" required><el-input v-model="selected.project" maxlength="200" :disabled="Boolean(selected.projectId)" /></el-form-item>
        <el-form-item :label="t('contexts.field.purpose')" required><el-input v-model="selected.purpose" maxlength="500" /></el-form-item>
        <el-form-item :label="t('contexts.field.tags')"><el-input v-model="tagText" /></el-form-item>
        <el-form-item :label="t('contexts.field.summary')" required><el-input v-model="selected.summary" type="textarea" :rows="3" maxlength="4000" /></el-form-item>
        <el-form-item :label="t('contexts.field.content')" required><el-input v-model="selected.content" type="textarea" :rows="16" maxlength="500000" /></el-form-item>
        <el-form-item :label="t('contexts.field.session')"><el-input v-model="selected.sessionRef" maxlength="1000" /></el-form-item>
        <p class="restore-hint">{{ t('contexts.restoreHint', { id: selected.id }) }}</p>
        <el-button @click="exportContext">{{ t('contexts.exportButton') }}</el-button><el-button type="primary" :loading="saving" @click="save">{{ t('contexts.save') }}</el-button>
      </el-form>
    </el-drawer>
  </section>
</template>

<style scoped>
.cache-intro{display:flex;justify-content:space-between;gap:20px;align-items:center;margin-bottom:18px}.cache-intro p{font-size:17px;color:var(--el-text-color-secondary);margin:0}.cache-filters{display:grid;grid-template-columns:2fr 1fr 1fr;gap:14px;margin:24px 0 14px}.cache-count,.restore-hint{color:var(--el-text-color-secondary);font-size:13px;line-height:1.7}.cache-list{display:grid;gap:16px;min-height:160px}.cache-card{border:1px solid var(--el-border-color-light);border-radius:14px;padding:22px;background:var(--el-bg-color)}.cache-card-heading{display:flex;align-items:center;justify-content:space-between;gap:12px}.cache-card h3{margin:0;font-size:18px;overflow-wrap:anywhere}.cache-project{color:var(--el-color-primary);font-size:13px}.cache-summary{line-height:1.65;color:var(--el-text-color-regular);white-space:pre-wrap;overflow-wrap:anywhere}.cache-tags{display:flex;flex-wrap:wrap;gap:7px}.cache-card footer{display:flex;align-items:center;justify-content:space-between;border-top:1px solid var(--el-border-color-lighter);margin-top:18px;padding-top:12px;color:var(--el-text-color-secondary);font-size:12px}@media(max-width:700px){.cache-filters{grid-template-columns:1fr}.cache-card-heading{align-items:flex-start;flex-direction:column}.cache-intro p{font-size:14px}}
</style>
