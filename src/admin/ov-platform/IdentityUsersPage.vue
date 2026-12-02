<script setup lang="ts">
import { hasCapability, canAct } from '@/auth/permissions'
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { ElMessageBox } from 'element-plus'
import { fmt, t } from '@/i18n'
import { problemOf, say, type Problem } from '@/i18n/problem'
import { api } from './api'
import { departmentOptions } from './department-tree'
import { departmentRoleLabel, memberRoleLabel, type AccessEntry, type Department, type IdentityProject, type IdentityUser, type MemberRole } from './identity-types'

const NO_DEPARTMENT = '__none__'
const users = ref<IdentityUser[]>([]), departments = ref<Department[]>([]), projects = ref<IdentityProject[]>([])
const query = ref(''), departmentFilter = ref(''), error = ref<Problem>(''), loading = ref(false), busy = ref(false)
const editing = ref<IdentityUser | null>(null), projectQuery = ref(''), departmentIds = ref<string[]>([]), nameDraft = ref('')
/** The list shows this many permissions per person; the rest are behind "+N", which opens the details. */
const SHOWN_PROJECTS = 3
/** The roles a person can be given directly on a project, in the order the menu offers them ('none' takes it away). */
const DIRECT_ROLES: (MemberRole | 'none')[] = ['none', 'viewer', 'member', 'owner']
const directRoleLabel = (role: MemberRole | 'none') => role === 'none' ? t('common.role.none') : memberRoleLabel(role)
/** How much one person's agents remember. What the rules say is that person's alone, so only counts come back. */
type MemorySummary = { counts: Record<string, number>; hits: number; latest: string | null }
type OwnMemory = { id: string; kind: string; title: string; body: string; status: string }
const memoryOf = ref<IdentityUser | null>(null), memorySummary = ref<MemorySummary | null>(null), memoryHasSpace = ref(false), ownMemories = ref<OwnMemory[] | null>(null)
const memoryLoading = ref(false), memoryError = ref<Problem>('')
// One's own rules can be corrected or forgotten here. Whether that is allowed is the server's call (it checks that the
// signed-in person is the owner); `editable` only says the service can do it.
const memoryEditable = ref(false), memoryFilter = ref('active'), memoryBusy = ref(false), memoryActionError = ref<Problem>('')
const editingMemory = ref<string | null>(null), memoryTitle = ref(''), memoryBody = ref('')
const shownMemories = computed(() => (ownMemories.value ?? []).filter(m => memoryFilter.value === 'all' || m.status === memoryFilter.value))
const countOf = (status: string) => (ownMemories.value ?? []).filter(m => m.status === status).length
// A rule already written into a project has a copy there, which only the person's agent can change along with it.
const changeable = (m: OwnMemory) => memoryEditable.value && (m.status === 'active' || m.status === 'pending')
function resetMemoryEditing() { memoryFilter.value = 'active'; memoryActionError.value = ''; editingMemory.value = null; memoryBusy.value = false; memoryEditable.value = false }
function startMemoryEdit(m: OwnMemory) { editingMemory.value = m.id; memoryTitle.value = m.title; memoryBody.value = m.body; memoryActionError.value = '' }
async function actOnMemory(m: OwnMemory, payload: { action: 'update'; title: string; body: string } | { action: 'forget' }) {
  const user = memoryOf.value
  if (!user || memoryBusy.value || !changeable(m)) return false
  memoryBusy.value = true; memoryActionError.value = ''
  try {
    const result = await api<{ memory: OwnMemory; summary: MemorySummary | null }>(`/identity/users/${encodeURIComponent(user.id)}/memories/${encodeURIComponent(m.id)}`, { method: 'POST', body: JSON.stringify(payload) })
    if (disposed || memoryOf.value?.id !== user.id) return false
    Object.assign(m, result.memory)
    if (result.summary) memorySummary.value = result.summary
    return true
  } catch (e) { if (!disposed) memoryActionError.value = problemOf(e); return false }
  finally { if (!disposed) memoryBusy.value = false }
}
async function saveMemory(m: OwnMemory) {
  const title = memoryTitle.value.trim(), body = memoryBody.value.trim()
  if (!title || !body) { memoryActionError.value = { key: 'memory.needBoth' }; return }
  if (title === m.title && body === m.body) { editingMemory.value = null; return }
  if (await actOnMemory(m, { action: 'update', title, body })) editingMemory.value = null
}
async function forgetMemory(m: OwnMemory) {
  try { await ElMessageBox.confirm(t('memory.forgetConfirm', { title: m.title }), t('memory.forgetTitle'), { type: 'warning', confirmButtonText: t('memory.forget'), cancelButtonText: t('common.action.cancel') }) } catch { return }
  if (await actOnMemory(m, { action: 'forget' }) && editingMemory.value === m.id) editingMemory.value = null
}
// A memory's state as the server names it; shown in the language of the moment.
const MEMORY_STATUSES = ['active', 'pending', 'published', 'forgotten']
const MEMORY_STATUS_KEYS: Record<string, string> = { active: 'memory.status.active', pending: 'memory.status.pending', published: 'memory.status.published', forgotten: 'memory.status.forgotten' }
const memoryStatusLabel = (status: string) => MEMORY_STATUS_KEYS[status] ? t(MEMORY_STATUS_KEYS[status]) : status
let memoryId = 0
async function openMemories(user: IdentityUser) {
  const request = ++memoryId
  memoryOf.value = user; memorySummary.value = null; memoryHasSpace.value = false; ownMemories.value = null; memoryError.value = ''; memoryLoading.value = true
  resetMemoryEditing()
  try {
    const result = await api<{ hasSpace: boolean; summary: MemorySummary; own?: boolean; memories?: OwnMemory[]; editable?: boolean }>(`/identity/users/${encodeURIComponent(user.id)}/memories`)
    if (disposed || request !== memoryId) return
    memorySummary.value = result.summary; memoryHasSpace.value = result.hasSpace; ownMemories.value = result.own ? result.memories ?? [] : null
    memoryEditable.value = Boolean(result.own && result.editable)
  } catch (e) { if (request === memoryId) memoryError.value = problemOf(e) }
  finally { if (!disposed && request === memoryId) memoryLoading.value = false }
}
function closeMemories() { if (memoryBusy.value) return; memoryOf.value = null; ++memoryId; resetMemoryEditing() }
const access = ref<AccessEntry[]>([]), accessLoading = ref(false), accessReady = ref(false)
let requestId = 0, detailId = 0, disposed = false
const options = computed(() => departmentOptions(departments.value))
const directRoles = computed(() => new Map(access.value.map(entry => [entry.project.id, entry.sources.find(source => source.type === 'direct')?.role])))
const visibleProjects = computed(() => {
  const q = projectQuery.value.trim().toLowerCase()
  return projects.value.filter(p => !q || p.name.toLowerCase().includes(q) || (p.client ?? '').toLowerCase().includes(q))
})
const fail = (e: unknown) => { if (!disposed) error.value = problemOf(e) }
/** Under a person's name: their login name, and whether they still have to set or change the password. */
function loginLine(user: IdentityUser) {
  const account = user.account!
  const state = !account.hasPassword ? t('users.row.noPassword') : account.mustChangePassword ? t('users.row.mustChange') : ''
  return state ? t('users.row.loginState', { login: account.login, state }) : t('users.row.login', { login: account.login })
}
const accessLabel = (p: { name: string; role: MemberRole }) => t('users.row.access', { project: p.name, role: memberRoleLabel(p.role) })
async function search() {
  const request = ++requestId
  loading.value = true; error.value = ''
  let path = `/identity/users?q=${encodeURIComponent(query.value.trim())}`
  if (departmentFilter.value === NO_DEPARTMENT) path += '&noDepartment=1'
  else if (departmentFilter.value) path += `&departmentId=${encodeURIComponent(departmentFilter.value)}`
  try {
    const result = await api<{ users: IdentityUser[] }>(path)
    if (!disposed && request === requestId) users.value = result.users
  } catch (e) { if (request === requestId) fail(e) }
  finally { if (!disposed && request === requestId) loading.value = false }
}
async function loadOptions() {
  const [departmentResult, projectResult] = await Promise.all([
    hasCapability('workspace.vault.departments.view') ? api<{ departments: Department[] }>('/identity/departments') : Promise.resolve({ departments: [] }), hasCapability('workspace.vault.projects.view') ? api<{ projects: IdentityProject[] }>('/projects') : Promise.resolve({ projects: [] }),
  ])
  if (!disposed) { departments.value = departmentResult.departments ?? []; projects.value = projectResult.projects ?? [] }
}
async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true; error.value = ''
  try { await action() } catch (e) { fail(e) } finally { if (!disposed) busy.value = false }
}
function replace(next: IdentityUser) {
  const current = users.value.find(u => u.id === next.id)
  if (current) Object.assign(current, next)
  if (editing.value?.id === next.id) editing.value = current ?? next
}
async function update(user: IdentityUser, field: 'isAdmin' | 'disabled', event: Event) {
  if (!canAct('workspace.vault.users.view', field === 'disabled' ? 'disable' : 'update')) return
  const input = event.target as HTMLInputElement, value = input.checked
  await run(async () => {
    const result = await api<{ user: IdentityUser }>(`/identity/users/${encodeURIComponent(user.id)}`, { method: 'PATCH', body: JSON.stringify({ [field]: value }) })
    if (!disposed) replace(result.user)
  })
  input.checked = user[field]
}
async function loadAccess(user: IdentityUser) {
  const request = ++detailId
  accessLoading.value = true; accessReady.value = false; error.value = ''
  try {
    const result = await api<{ access: AccessEntry[] }>(`/identity/users/${encodeURIComponent(user.id)}/access`)
    if (disposed || request !== detailId || editing.value?.id !== user.id) return
    access.value = result.access; accessReady.value = true
    replace({ ...editing.value, projects: result.access.map(entry => ({ id: entry.project.id, name: entry.project.name, role: entry.role, direct: entry.sources.some(source => source.type === 'direct') })) })
  } catch (e) { if (request === detailId) fail(e) }
  finally { if (!disposed && request === detailId) accessLoading.value = false }
}
function openDetails(user: IdentityUser) {
  editing.value = user; projectQuery.value = ''; error.value = ''; access.value = []; nameDraft.value = user.name
  departmentIds.value = (user.departments ?? []).map(d => d.id)
  void loadAccess(user)
}
function closeDetails() { if (!busy.value) { editing.value = null; ++detailId } }
function saveName() {
  if (!canAct('workspace.vault.users.view', 'update')) return
  const user = editing.value, name = nameDraft.value.trim()
  if (!user || !name || name === user.name) return
  void run(async () => {
    const result = await api<{ user: IdentityUser }>(`/identity/users/${encodeURIComponent(user.id)}`, { method: 'PATCH', body: JSON.stringify({ name }) })
    if (disposed) return
    replace(result.user); nameDraft.value = result.user.name
  })
}
function saveDepartments() {
  if (!canAct('workspace.vault.users.view', 'departmentAssign')) return
  const user = editing.value
  if (!user) return
  void run(async () => {
    const result = await api<{ user: IdentityUser }>(`/identity/users/${encodeURIComponent(user.id)}/departments`, { method: 'PUT', body: JSON.stringify({ departmentIds: departmentIds.value }) })
    if (disposed) return
    replace(result.user); departmentIds.value = result.user.departments.map(d => d.id)
    await loadAccess(result.user)
  })
}
async function setProjectRole(project: IdentityProject, event: Event) {
  if (!canAct('workspace.vault.projects.view', 'memberManage')) return
  const select = event.target as HTMLSelectElement, role = select.value as MemberRole | 'none', user = editing.value
  if (!user) return
  await run(async () => {
    const path = `/kb-projects/${encodeURIComponent(project.id)}/members/${encodeURIComponent(user.id)}`
    if (role === 'none') await api(path, { method: 'DELETE' })
    else await api(path, { method: 'PUT', body: JSON.stringify({ role }) })
    if (!disposed) await loadAccess(user)
  })
  select.value = directRoles.value.get(project.id) ?? 'none'
}
// ---- Local accounts: a new person, and a password reset ----
// (Someone made here who has never signed in shows their creation time as last sign-in in the store; the list shows — for them.)
const creating = ref(false), createError = ref<Problem>(''), createResult = ref<{ name: string; setupUrl?: string } | null>(null)
const draft = ref({ login: '', name: '', email: '', mode: 'password' as 'password' | 'link', password: '', isAdmin: false })
function openCreate() { draft.value = { login: '', name: '', email: '', mode: 'password', password: '', isAdmin: false }; createError.value = ''; createResult.value = null; creating.value = true }
async function submitCreate() {
  if (busy.value) return
  createError.value = ''
  const value = draft.value
  if (!value.login.trim() || !value.name.trim()) { createError.value = { key: 'users.create.needBoth' }; return }
  if (value.mode === 'password' && value.password.length < 8) { createError.value = { key: 'users.create.shortPassword' }; return }
  busy.value = true
  try {
    const body = { login: value.login.trim(), name: value.name.trim(), ...(value.email.trim() ? { email: value.email.trim() } : {}), ...(value.mode === 'link' ? { link: true } : { password: value.password }), ...(value.isAdmin ? { isAdmin: true } : {}) }
    const result = await api<{ user: IdentityUser; setupUrl?: string }>('/identity/users', { method: 'POST', body: JSON.stringify(body) })
    if (disposed) return
    createResult.value = { name: result.user.name, ...(result.setupUrl ? { setupUrl: result.setupUrl } : {}) }
    draft.value.password = ''
    void search()
  } catch (e) { if (!disposed) createError.value = problemOf(e) }
  finally { if (!disposed) busy.value = false }
}
const resetting = ref<IdentityUser | null>(null), resetMode = ref<'temporary' | 'link' | 'force'>('temporary'), resetLogin = ref(''), resetError = ref<Problem>('')
const resetResult = ref<{ temporaryPassword?: string; setupUrl?: string; mustChangePassword?: boolean } | null>(null)
function openReset(user: IdentityUser) { resetting.value = user; resetMode.value = 'temporary'; resetLogin.value = ''; resetError.value = ''; resetResult.value = null }
async function submitReset() {
  const user = resetting.value
  if (!user || busy.value) return
  resetError.value = ''
  if (!user.account && !resetLogin.value.trim()) { resetError.value = { key: 'users.reset.needLogin' }; return }
  busy.value = true
  try {
    const body = { mode: resetMode.value, ...(!user.account ? { login: resetLogin.value.trim() } : {}) }
    const result = await api<{ temporaryPassword?: string; setupUrl?: string; mustChangePassword?: boolean; account: IdentityUser['account'] }>(`/identity/users/${encodeURIComponent(user.id)}/password`, { method: 'POST', body: JSON.stringify(body) })
    if (disposed) return
    resetResult.value = { temporaryPassword: result.temporaryPassword, setupUrl: result.setupUrl, mustChangePassword: result.mustChangePassword }
    replace({ ...user, account: result.account })
  } catch (e) { if (!disposed) resetError.value = problemOf(e) }
  finally { if (!disposed) busy.value = false }
}
async function copy(text: string) { try { await navigator.clipboard.writeText(text) } catch { /* the text is on screen to copy by hand */ } }
onMounted(() => { void search(); void loadOptions().catch(fail) })
onBeforeUnmount(() => { disposed = true; ++requestId; ++detailId })
</script>
<template>
  <section class="identity-users-page">
    <form class="search" @submit.prevent="search">
      <input v-model="query" :aria-label="t('users.search')" :placeholder="t('users.searchPlaceholder')" :disabled="busy" />
      <el-select v-model="departmentFilter" class="department-filter" :aria-label="t('users.filter')" :placeholder="t('users.allDepartments')" :disabled="busy" @change="search">
        <el-option :label="t('users.allDepartments')" value="" /><el-option :label="t('users.noDepartment')" :value="NO_DEPARTMENT" />
        <el-option v-for="d in options" :key="d.id" :label="d.label" :value="d.id" />
      </el-select>
      <el-button native-type="submit" :loading="loading" :disabled="busy">{{ t('common.action.search') }}</el-button>
      <el-button v-if="canAct('workspace.vault.users.view', 'update')" type="primary" data-testid="create-user" :disabled="busy" @click="openCreate">{{ t('users.create.open') }}</el-button>
    </form>
    <p v-if="error && !editing" role="alert">{{ say(error) }}</p>
    <div class="table-scroll users-table"><table :aria-label="t('users.table')"><thead><tr><th>{{ t('users.col.name') }}</th><th>{{ t('users.col.departments') }}</th><th>{{ t('users.col.access') }}</th><th>{{ t('users.col.admin') }}</th><th>{{ t('users.col.disabled') }}</th><th>{{ t('users.col.lastLogin') }}</th><th>{{ t('users.col.actions') }}</th></tr></thead><tbody>
      <tr v-for="user in users" :key="user.id" :class="{ off: user.disabled }">
        <td class="name">{{ user.name }}<div v-if="user.enterprise" class="muted">{{ user.enterprise }}</div><div v-if="user.account" class="muted login">{{ loginLine(user) }}</div></td>
        <td><div class="tags"><el-tag v-for="d in user.departments ?? []" :key="d.id" class="department" size="small" type="primary" effect="plain" round>{{ d.role === 'head' ? t('users.row.headOf', { department: d.name, role: departmentRoleLabel('head') }) : d.name }}</el-tag><span v-if="!user.departments?.length" class="muted">{{ t('users.noDepartment') }}</span></div></td>
        <td><div class="tags"><el-tag v-for="p in (user.projects ?? []).slice(0, SHOWN_PROJECTS)" :key="p.id" size="small" :class="{ inherited: !p.direct }" :type="p.direct ? 'success' : 'info'">{{ accessLabel(p) }}</el-tag>
          <el-button v-if="(user.projects?.length ?? 0) > SHOWN_PROJECTS" class="more" link type="primary" size="small" :aria-label="t('users.row.allAccess', { name: user.name, count: user.projects.length })" :title="user.projects.slice(SHOWN_PROJECTS).map(accessLabel).join('\n')" :disabled="busy" @click="openDetails(user)">+{{ user.projects.length - SHOWN_PROJECTS }}</el-button>
          <span v-if="!user.projects?.length" class="muted">{{ t('users.row.noAccess') }}</span></div></td>
        <td><input type="checkbox" :checked="user.isAdmin" :aria-label="t('users.row.adminLabel', { name: user.name })" :disabled="busy || loading || !canAct('workspace.vault.users.view', 'update')" @change="update(user, 'isAdmin', $event)" /></td>
        <td><input type="checkbox" :checked="user.disabled" :aria-label="t('users.row.disabledLabel', { name: user.name })" :disabled="busy || loading || !canAct('workspace.vault.users.view', 'disable')" @change="update(user, 'disabled', $event)" /></td>
        <td class="muted">{{ user.lastLoginAt && user.lastLoginAt !== user.createdAt ? fmt.dateTime(user.lastLoginAt) : '—' }}</td>
        <td class="actions"><el-button link type="primary" :aria-label="t('users.row.detailsLabel', { name: user.name })" :disabled="busy" @click="openDetails(user)">{{ t('users.row.details') }}</el-button><el-button link type="primary" :aria-label="t('users.row.memoryLabel', { name: user.name })" :disabled="busy" @click="openMemories(user)">{{ t('users.row.memory') }}</el-button><el-button v-if="canAct('workspace.vault.users.view', 'update')" link type="primary" :aria-label="t('users.row.resetLabel', { name: user.name })" :disabled="busy" @click="openReset(user)">{{ t('users.row.reset') }}</el-button></td>
      </tr>
    </tbody></table></div>
    <p v-if="!loading && !error && !users.length">{{ t('users.empty') }}</p>
    <el-drawer :model-value="Boolean(editing)" :title="editing ? t('users.detail.title', { name: editing.name }) : ''" size="min(680px, 100%)" :close-on-click-modal="!busy" :close-on-press-escape="!busy" :show-close="!busy" @close="closeDetails">
      <template v-if="editing">
        <p v-if="error" role="alert">{{ say(error) }}</p>
        <h3>{{ t('users.displayName') }}</h3>
        <form class="rename" @submit.prevent="saveName">
          <input v-model="nameDraft" :aria-label="t('users.displayName')" maxlength="32" :disabled="busy || !canAct('workspace.vault.users.view', 'update')" />
          <el-button v-if="canAct('workspace.vault.users.view', 'update')" native-type="submit" :disabled="busy || !nameDraft.trim() || nameDraft.trim() === editing.name">{{ t('users.detail.saveName') }}</el-button>
        </form>
        <p class="muted">{{ editing.nameSource === 'manual' ? t('users.detail.nameManual') : t('users.detail.nameSso') }}</p>
        <h3>{{ t('users.detail.departments') }}</h3>
        <el-select v-model="departmentIds" multiple filterable :aria-label="t('users.detail.departments')" :placeholder="t('users.detail.pickDepartments')" :disabled="busy"><el-option v-for="d in options" :key="d.id" :label="d.label" :value="d.id" /></el-select>
        <el-button v-if="canAct('workspace.vault.users.view', 'departmentAssign')" class="save" :disabled="busy" @click="saveDepartments">{{ t('users.detail.saveDepartments') }}</el-button>
        <h3>{{ t('users.detail.access') }}</h3><p v-if="accessLoading">{{ t('users.detail.loadingAccess') }}</p>
        <el-button v-if="!accessLoading && !accessReady" :disabled="busy" @click="loadAccess(editing)">{{ t('users.detail.reloadAccess') }}</el-button>
        <div class="table-scroll"><table :aria-label="t('users.detail.access')"><thead><tr><th>{{ t('users.detail.col.project') }}</th><th>{{ t('users.detail.col.role') }}</th><th>{{ t('users.detail.col.source') }}</th></tr></thead><tbody><tr v-for="entry in access" :key="entry.project.id"><td>{{ entry.project.name }}</td><td>{{ memberRoleLabel(entry.role) }}</td><td><div v-for="(source, index) in entry.sources" :key="index">{{ source.label }}</div></td></tr></tbody></table></div>
        <h3>{{ t('users.detail.direct') }}</h3>
        <p class="muted">{{ t('users.detail.directHint') }}</p>
        <input v-model="projectQuery" class="project-search" :aria-label="t('users.detail.searchProjects')" :placeholder="t('users.detail.searchProjectsPlaceholder')" />
        <ul class="project-list" :aria-label="t('users.detail.direct')"><li v-for="p in visibleProjects" :key="p.id"><span>{{ p.name }}<small v-if="p.client" class="muted"> · {{ p.client }}</small></span>
          <select :value="directRoles.get(p.id) ?? 'none'" :aria-label="t('users.detail.directLabel', { project: p.name })" :disabled="busy || accessLoading || !accessReady || !canAct('workspace.vault.projects.view', 'memberManage')" @change="setProjectRole(p, $event)"><option v-for="value in DIRECT_ROLES" :key="value" :value="value">{{ directRoleLabel(value) }}</option></select>
        </li></ul><p v-if="!visibleProjects.length" class="muted">{{ t('users.detail.noProjects') }}</p>
      </template>
    </el-drawer>
    <el-dialog :model-value="creating" :title="t('users.create.title')" width="min(480px, 92vw)" :close-on-click-modal="!busy" :show-close="!busy" @close="creating = false">
      <form v-if="!createResult" class="account-form" :aria-label="t('users.create.title')" @submit.prevent="submitCreate">
        <label>{{ t('users.login') }}<input v-model="draft.login" :aria-label="t('users.login')" autocomplete="off" maxlength="128" :disabled="busy" :placeholder="t('users.create.loginPlaceholder')" /></label>
        <label>{{ t('users.displayName') }}<input v-model="draft.name" :aria-label="t('users.displayName')" maxlength="32" :disabled="busy" :placeholder="t('users.create.namePlaceholder')" /></label>
        <label>{{ t('users.create.email') }}<input v-model="draft.email" :aria-label="t('users.create.emailLabel')" type="email" maxlength="254" :disabled="busy" /></label>
        <fieldset><legend>{{ t('users.create.passwordMode') }}</legend>
          <label class="inline"><input v-model="draft.mode" type="radio" value="password" :disabled="busy" />{{ t('users.create.modePassword') }}</label>
          <label class="inline"><input v-model="draft.mode" type="radio" value="link" :disabled="busy" />{{ t('users.create.modeLink') }}</label>
        </fieldset>
        <label v-if="draft.mode === 'password'">{{ t('users.create.password') }}<input v-model="draft.password" :aria-label="t('users.create.passwordLabel')" type="password" autocomplete="new-password" maxlength="128" :disabled="busy" /></label>
        <label class="inline"><input v-model="draft.isAdmin" type="checkbox" :disabled="busy" />{{ t('users.create.admin') }}</label>
        <p v-if="createError" role="alert">{{ say(createError) }}</p>
        <el-button type="primary" native-type="submit" :loading="busy">{{ t('users.create.submit') }}</el-button>
      </form>
      <div v-else class="account-result" data-testid="create-result">
        <p>{{ t('users.create.done', { name: createResult.name }) }}</p>
        <template v-if="createResult.setupUrl"><p class="muted">{{ t('users.create.linkHint') }}</p><code>{{ createResult.setupUrl }}</code><el-button size="small" @click="copy(createResult.setupUrl)">{{ t('common.action.copyLink') }}</el-button></template>
        <p v-else class="muted">{{ t('users.create.passwordHint') }}</p>
        <el-button @click="openCreate">{{ t('users.create.another') }}</el-button>
      </div>
    </el-dialog>
    <el-dialog :model-value="Boolean(resetting)" :title="resetting ? t('users.reset.title', { name: resetting.name }) : ''" width="min(480px, 92vw)" :close-on-click-modal="!busy" :show-close="!busy" @close="resetting = null">
      <form v-if="resetting && !resetResult" class="account-form" :aria-label="t('users.reset.form')" @submit.prevent="submitReset">
        <label v-if="!resetting.account">{{ t('users.reset.login') }}<input v-model="resetLogin" :aria-label="t('users.login')" autocomplete="off" maxlength="128" :disabled="busy" /></label>
        <fieldset><legend>{{ t('users.reset.mode') }}</legend>
          <label class="inline"><input v-model="resetMode" type="radio" value="temporary" :disabled="busy" />{{ t('users.reset.temporary') }}</label>
          <label class="inline"><input v-model="resetMode" type="radio" value="link" :disabled="busy" />{{ t('users.reset.link') }}</label>
          <label v-if="resetting.account?.hasPassword" class="inline"><input v-model="resetMode" type="radio" value="force" :disabled="busy" />{{ t('users.reset.force') }}</label>
        </fieldset>
        <p class="muted">{{ t('users.reset.hint') }}</p>
        <p v-if="resetError" role="alert">{{ say(resetError) }}</p>
        <el-button type="primary" native-type="submit" :loading="busy">{{ t('users.reset.submit') }}</el-button>
      </form>
      <div v-else-if="resetResult" class="account-result" data-testid="reset-result">
        <template v-if="resetResult.temporaryPassword"><p>{{ t('users.reset.temporaryShown') }}</p><code>{{ resetResult.temporaryPassword }}</code><el-button size="small" @click="copy(resetResult.temporaryPassword)">{{ t('common.action.copy') }}</el-button></template>
        <template v-else-if="resetResult.setupUrl"><p>{{ t('users.reset.linkShown') }}</p><code>{{ resetResult.setupUrl }}</code><el-button size="small" @click="copy(resetResult.setupUrl)">{{ t('common.action.copyLink') }}</el-button></template>
        <p v-else>{{ t('users.reset.forced') }}</p>
      </div>
    </el-dialog>
    <el-drawer :model-value="Boolean(memoryOf)" :title="memoryOf ? t('memory.title', { name: memoryOf.name }) : ''" size="min(760px, 100%)" @close="closeMemories">
      <template v-if="memoryOf">
        <p class="muted">{{ t('memory.privacy') }}</p>
        <p v-if="memoryError" role="alert">{{ say(memoryError) }}</p>
        <p v-else-if="memoryLoading">{{ t('memory.loading') }}</p>
        <p v-else-if="!memoryHasSpace">{{ t('memory.noSpace') }}</p>
        <template v-else-if="memorySummary">
          <div class="table-scroll"><table :aria-label="t('memory.counts')"><thead><tr><th>{{ t('memory.col.status') }}</th><th>{{ t('memory.col.count') }}</th></tr></thead><tbody>
            <tr v-for="value in MEMORY_STATUSES" :key="value"><td>{{ memoryStatusLabel(value) }}</td><td>{{ fmt.number(memorySummary.counts[value] ?? 0) }}</td></tr>
          </tbody></table></div>
          <p>{{ t('memory.hits', { count: memorySummary.hits, latest: memorySummary.latest ? fmt.dateTime(memorySummary.latest) : '—' }) }}</p>
          <template v-if="ownMemories">
            <p class="muted">{{ memoryEditable ? t('memory.ownEditable') : t('memory.own') }}</p>
            <label class="memory-filter">{{ t('memory.filter') }}
              <select v-model="memoryFilter" :aria-label="t('memory.filterLabel')" :disabled="memoryBusy || Boolean(editingMemory)">
                <option v-for="value in MEMORY_STATUSES" :key="value" :value="value">{{ t('memory.filterOption', { status: memoryStatusLabel(value), number: countOf(value) }) }}</option>
                <option value="all">{{ t('memory.filterAll', { number: ownMemories.length }) }}</option>
              </select>
            </label>
            <p v-if="memoryActionError" role="alert">{{ say(memoryActionError) }}</p>
            <div class="table-scroll"><table :aria-label="t('memory.mine')"><thead><tr><th>{{ t('memory.col.kind') }}</th><th>{{ t('memory.col.content') }}</th><th>{{ t('memory.col.status') }}</th><th v-if="memoryEditable">{{ t('memory.col.actions') }}</th></tr></thead><tbody>
              <tr v-for="m in shownMemories" :key="m.id"><td>{{ m.kind }}</td>
                <td v-if="editingMemory === m.id" class="memory-edit">
                  <input v-model="memoryTitle" :aria-label="t('memory.titleLabel')" maxlength="60" :disabled="memoryBusy" />
                  <textarea v-model="memoryBody" :aria-label="t('memory.bodyLabel')" rows="5" maxlength="2000" :disabled="memoryBusy"></textarea>
                </td>
                <td v-else><strong>{{ m.title }}</strong><div class="muted memory-body">{{ m.body }}</div></td>
                <td class="nowrap">{{ memoryStatusLabel(m.status) }}</td>
                <td v-if="memoryEditable" class="actions">
                  <template v-if="editingMemory === m.id"><el-button link type="primary" :loading="memoryBusy" @click="saveMemory(m)">{{ t('common.action.save') }}</el-button><el-button link :disabled="memoryBusy" @click="editingMemory = null">{{ t('common.action.cancel') }}</el-button></template>
                  <template v-else-if="changeable(m)"><el-button link type="primary" :aria-label="t('memory.editLabel', { title: m.title })" :disabled="memoryBusy || Boolean(editingMemory)" @click="startMemoryEdit(m)">{{ t('memory.edit') }}</el-button><el-button link type="danger" :aria-label="t('memory.forgetLabel', { title: m.title })" :disabled="memoryBusy || Boolean(editingMemory)" @click="forgetMemory(m)">{{ t('memory.forget') }}</el-button></template>
                  <span v-else-if="m.status === 'published'" class="muted">{{ t('memory.inAgent') }}</span>
                </td>
              </tr>
            </tbody></table></div>
            <p v-if="!shownMemories.length" class="muted">{{ t('memory.noneInStatus') }}</p>
            <p v-if="ownMemories.length >= 200" class="muted">{{ t('memory.capped') }}</p>
          </template>
        </template>
      </template>
    </el-drawer>
  </section>
</template>
<style scoped>
.identity-users-page{display:grid;gap:16px}.account-form{display:grid;gap:12px}.account-form label{display:grid;gap:6px;font-size:13px}.account-form label.inline{display:flex;align-items:center;gap:8px}.account-form fieldset{display:grid;gap:6px;border:1px solid var(--el-border-color-lighter);border-radius:6px;padding:8px 12px}.account-form legend{font-size:13px;padding:0 4px}.account-result{display:grid;gap:10px;justify-items:start}.account-result code{display:block;max-width:100%;padding:8px;border-radius:6px;background:var(--el-fill-color-light);overflow-wrap:anywhere;user-select:all}.memory-body{white-space:pre-wrap;overflow-wrap:anywhere;margin-top:4px}.memory-filter{display:flex;align-items:center;gap:8px;font-size:13px}.memory-edit{display:grid;gap:8px}.memory-edit input,.memory-edit textarea{box-sizing:border-box;width:100%}textarea{padding:8px;border:1px solid var(--el-border-color);border-radius:6px;background:var(--el-bg-color);color:var(--el-text-color-primary);font:inherit;resize:vertical}td.actions,td.nowrap{white-space:nowrap}.search{display:flex;gap:12px;max-width:800px;flex-wrap:wrap}.search input{min-width:200px;flex:1}.department-filter{width:240px}input:not([type=checkbox]),select{padding:8px;border:1px solid var(--el-border-color);border-radius:6px;background:var(--el-bg-color);color:var(--el-text-color-primary);font:inherit}.muted{color:var(--el-text-color-secondary);font-size:12px}.table-scroll{overflow:auto}.users-table{max-height:calc(100vh - 250px)}.users-table th{position:sticky;top:0;z-index:1;background:var(--el-bg-color);box-shadow:inset 0 -1px 0 var(--el-border-color)}.users-table td.name{white-space:nowrap}/* An English sign-in line is long enough to push the actions out of sight: it may wrap; a Chinese one stays on one line. */.users-table td.name .login:lang(en){white-space:normal}.users-table td.actions{white-space:nowrap}.users-table .tags{align-items:center}.department{font-weight:500}.more{margin:0;padding:0 2px}.rename{display:flex;gap:8px;max-width:420px}.rename input{flex:1;min-width:0}table{width:100%;border-collapse:collapse;background:var(--el-bg-color)}th{white-space:nowrap}th,td{text-align:left;padding:12px;border-bottom:1px solid var(--el-border-color-lighter)}.tags{display:flex;flex-wrap:wrap;gap:6px}.inherited{border-style:dashed}tr.off td{opacity:.55}[role=alert]{color:var(--el-color-danger)}.save{margin-top:10px}.project-search{box-sizing:border-box;width:100%}.project-list{list-style:none;margin:0;padding:0}.project-list li{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:10px 0;border-bottom:1px solid var(--el-border-color-lighter)}
</style>
