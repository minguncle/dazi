<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { fmt, t } from '@/i18n'
import { messageOf, problemOf, say, type Problem } from '@/i18n/problem'
import AssistantMarkdown from '../components/AssistantMarkdown.vue'
import { api } from './api'

/** What people and agents filed under the project's 沉淀/ (potluck.py import, work distilled from conversations). */
type Share = { target: 'company' | 'department' | 'user'; departmentName: string | null; userName?: string | null }
type Note = { uri: string; date: string; title: string; directory: string; kind?: string; updatedAt: string | null; shares?: Share[] }
/** An entry another project shared with this department, or with the whole company when this is the company space. */
type SharedNote = { uri: string; title: string; date: string; from: string; requestedBy: string; sharedAt: string | null }
type NoteDetail = { uri: string; date: string; title: string; directory: string; from?: string; tags: string[]; content: string; truncated: boolean }

const props = defineProps<{ projectId: string }>()
const emit = defineEmits<{ summary: [count: number] }>()
const notes = ref<Note[]>([]), truncated = ref(false)
// Undefined for a client project: only department and company spaces receive shares.
const sharedIn = ref<SharedNote[] | undefined>()
const loading = ref(false), loadError = ref<Problem>('')
const filter = ref(''), category = ref('')
const open = ref<NoteDetail | null>(null), opening = ref(''), openError = ref<Problem>('')
const removing = ref(''), classifying = ref('')
// The kinds an entry can be filed as. They are the stored values the Skill and the tag search use (server/context-tags.mjs),
// so they are shown and sent as they are, in every language.
const KINDS = ['会议纪要', '逐字稿', '项目脉络', '客户要求', '方案', '复盘', '数据报告', '规范', '经验', '卡点']
// An entry with neither a folder nor a kind; the filter keeps this value, the page shows it in the language of the moment.
const UNCATEGORIZED = '\u0000uncategorized'
let requestId = 0

const base = () => `/kb-projects/${encodeURIComponent(props.projectId)}/notes`
// What kind of document it is, as tagged on import (会议纪要, 项目脉络…); the folder an auto-distilled entry is filed in says more (卡点/工具).
const categoryOf = (note: { directory: string; kind?: string }) => note.directory || note.kind || UNCATEGORIZED
const label = (note: { directory: string; kind?: string }) => categoryLabel(categoryOf(note))
const categoryLabel = (value: string) => value === UNCATEGORIZED ? t('notes.uncategorized') : value
const categories = computed(() => [...new Set(notes.value.map(categoryOf))].sort((a, b) => fmt.compare(categoryLabel(a), categoryLabel(b))))
const term = computed(() => filter.value.trim().toLocaleLowerCase())
const shown = computed(() => notes.value.filter(n => (!category.value || categoryOf(n) === category.value) && (!term.value || n.title.toLocaleLowerCase().includes(term.value))))
const sharedShown = computed(() => (sharedIn.value ?? []).filter(n => !term.value || n.title.toLocaleLowerCase().includes(term.value)))
const shareLabel = (share: Share) => share.target === 'company' ? t('notes.share.company') : share.target === 'user' ? share.userName || t('notes.share.user') : share.departmentName || t('notes.share.department')
// Tags the server writes for every entry; the page shows who filed it and what it is. Tag names are stored values.
const tagValue = (tags: string[], key: string) => tags.find(tag => tag.startsWith(`${key}=`))?.slice(key.length + 1) ?? ''
const time = (value: string | null) => value ? fmt.dateTime(value) : ''

async function load() {
  const request = ++requestId
  loading.value = true; loadError.value = ''
  try {
    const result = await api<{ entries: Note[]; truncated: boolean; sharedIn?: SharedNote[] }>(base())
    if (request !== requestId) return
    notes.value = result.entries; truncated.value = result.truncated; sharedIn.value = result.sharedIn
    emit('summary', result.entries.length)
  } catch (error) {
    if (request === requestId) loadError.value = problemOf(error)
  } finally { if (request === requestId) loading.value = false }
}
async function show(note: { uri: string }) {
  opening.value = note.uri; openError.value = ''
  try { open.value = await api<NoteDetail>(`${base()}/read?uri=${encodeURIComponent(note.uri)}`) }
  catch (error) { openError.value = problemOf(error) }
  finally { opening.value = '' }
}
/** Files an entry nobody tagged, or moves one that was tagged wrongly; a typed value is accepted too. */
async function classify(note: Note, kind: string) {
  const value = kind.trim()
  if (!value || value === note.kind) return
  classifying.value = note.uri
  try {
    const result = await api<{ kind: string }>(base(), { method: 'PATCH', body: JSON.stringify({ uri: note.uri, kind: value }) })
    note.kind = result.kind
    ElMessage.success(t('notes.classified'))
  } catch (error) { ElMessage.error(t('notes.classifyFailed', { error: messageOf(error) })) }
  finally { classifying.value = '' }
}
/** Removes one entry for good (a wrong or duplicate import); its shares to a department or the company go with it. */
async function remove(note: Note) {
  const message = t(note.shares?.length ? 'notes.deleteShared' : 'notes.deleteConfirm')
  try { await ElMessageBox.confirm(message, t('notes.deleteTitle', { title: note.title }), { type: 'warning', confirmButtonText: t('common.action.delete'), cancelButtonText: t('common.action.cancel') }) }
  catch { return }
  removing.value = note.uri
  try {
    await api(base(), { method: 'DELETE', body: JSON.stringify({ uri: note.uri }) })
    if (open.value?.uri === note.uri) open.value = null
    ElMessage.success(t('notes.deleted'))
    await load()
  } catch (error) { ElMessage.error(t('notes.deleteFailed', { error: messageOf(error) })) }
  finally { removing.value = '' }
}
defineExpose({ reload: load })
onMounted(() => { void load() })
</script>

<template>
  <section class="project-notes" :aria-label="t('notes.title')">
    <p class="hint">{{ t('notes.hint') }}</p>
    <div class="toolbar">
      <el-input v-model="filter" :aria-label="t('notes.search')" :placeholder="t('notes.searchPlaceholder')" clearable />
      <el-select v-model="category" :aria-label="t('notes.filter')" :placeholder="t('notes.allCategories')" clearable><el-option v-for="c in categories" :key="c" :label="categoryLabel(c)" :value="c" /></el-select>
      <el-button :loading="loading" @click="load">{{ t('common.action.refresh') }}</el-button>
    </div>
    <div v-if="loadError" role="alert" class="error">{{ t('notes.loadFailed', { error: say(loadError) }) }}</div>
    <el-table v-loading="loading" :data="shown" row-key="uri" :empty-text="t('notes.empty')" @row-click="show">
      <el-table-column :label="t('notes.col.title')" min-width="260"><template #default="{ row }"><el-button link type="primary" :loading="opening === row.uri" @click.stop="show(row)">{{ row.title }}</el-button></template></el-table-column>
      <el-table-column :label="t('notes.col.category')" width="190"><template #default="{ row }">
        <span>{{ label(row) }}</span>
        <el-dropdown v-if="!row.directory" trigger="click" :disabled="Boolean(classifying)" @command="classify(row, String($event))">
          <el-button link type="primary" size="small" class="reclassify" :loading="classifying === row.uri" :aria-label="t('notes.classifyLabel', { title: row.title })" @click.stop>{{ row.kind ? t('notes.change') : t('notes.classify') }}</el-button>
          <template #dropdown><el-dropdown-menu><el-dropdown-item v-for="k in KINDS" :key="k" :command="k" :disabled="k === row.kind">{{ k }}</el-dropdown-item></el-dropdown-menu></template>
        </el-dropdown>
      </template></el-table-column>
      <el-table-column :label="t('notes.col.shared')" width="160"><template #default="{ row }"><span class="shares"><el-tag v-for="s in row.shares ?? []" :key="s.target + (s.departmentName ?? '') + (s.userName ?? '')" size="small" type="success">{{ shareLabel(s) }}</el-tag></span></template></el-table-column>
      <el-table-column prop="date" :label="t('notes.col.date')" width="120" />
      <el-table-column :label="t('notes.col.updated')" width="180"><template #default="{ row }">{{ time(row.updatedAt) }}</template></el-table-column>
      <el-table-column :label="t('notes.col.actions')" width="90"><template #default="{ row }"><el-button link type="danger" :loading="removing === row.uri" @click.stop="remove(row)">{{ t('common.action.delete') }}</el-button></template></el-table-column>
    </el-table>
    <p v-if="truncated" class="hint">{{ t('notes.truncated') }}</p>
    <section v-if="sharedIn" class="shared-in" :aria-label="t('notes.sharedIn')">
      <h3>{{ t('notes.sharedInTitle') }}</h3>
      <p class="hint">{{ t('notes.sharedInHint') }}</p>
      <el-table :data="sharedShown" row-key="uri" :empty-text="t('notes.sharedInEmpty')" @row-click="show">
        <el-table-column :label="t('notes.col.title')" min-width="260"><template #default="{ row }"><el-button link type="primary" :loading="opening === row.uri" @click.stop="show(row)">{{ row.title }}</el-button></template></el-table-column>
        <el-table-column prop="from" :label="t('notes.col.from')" width="160" />
        <el-table-column prop="requestedBy" :label="t('notes.col.sharedBy')" width="120" />
        <el-table-column :label="t('notes.col.sharedAt')" width="180"><template #default="{ row }">{{ time(row.sharedAt) }}</template></el-table-column>
      </el-table>
    </section>
    <div v-if="openError" role="alert" class="error">{{ t('notes.openFailed', { error: say(openError) }) }}</div>
    <el-drawer :model-value="Boolean(open)" :title="open?.title" size="min(720px, 100%)" @close="open = null">
      <template v-if="open">
        <div class="tags">
          <el-tag v-if="open.from" type="success">{{ t('notes.from', { project: open.from }) }}</el-tag>
          <el-tag v-else>{{ label({ directory: open.directory, kind: tagValue(open.tags, 'kind') }) }}</el-tag>
          <el-tag v-if="tagValue(open.tags, 'type')" type="info">{{ tagValue(open.tags, 'type') }}</el-tag>
          <el-tag v-if="tagValue(open.tags, '来源人')" type="info">{{ t('notes.source', { name: tagValue(open.tags, '来源人') }) }}</el-tag>
          <el-tag v-if="tagValue(open.tags, '状态')" type="info">{{ tagValue(open.tags, '状态') }}</el-tag>
          <span class="hint">{{ open.date }}</span>
        </div>
        <AssistantMarkdown class="content" :content="open.content || t('notes.noContent')" />
        <p v-if="open.truncated" class="hint">{{ t('notes.contentTruncated') }}</p>
      </template>
    </el-drawer>
  </section>
</template>

<style scoped>
.project-notes{min-width:0}.reclassify{margin-left:6px}.hint{color:var(--el-text-color-secondary);font-size:13px}.error{color:var(--el-color-danger);margin:8px 0}.toolbar{display:flex;gap:8px;flex-wrap:wrap;margin:12px 0}.toolbar .el-input{max-width:280px}.toolbar .el-select{width:160px}.tags{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:16px}.content{overflow-wrap:anywhere}.shares{display:flex;gap:4px;flex-wrap:wrap}.shared-in{margin-top:24px}.shared-in h3{font-size:15px;margin:0 0 4px}
</style>
