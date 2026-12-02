<script setup lang="ts">
import { hasCapability, canAct } from '@/auth/permissions'
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { ElMessageBox } from 'element-plus'
import { t } from '@/i18n'
import { LocalizedError, problemOf, say, type Problem } from '@/i18n/problem'
import { api } from './api'
import { departmentOptions } from './department-tree'
import { DEPARTMENT_ROLES, MEMBER_ROLES, departmentRoleLabel, memberRoleLabel, type Department, type DepartmentMember, type DepartmentRole, type Grant, type GrantResource, type IdentityProject, type IdentityUser, type MemberRole } from './identity-types'

const departments = ref<Department[]>([]), projects = ref<IdentityProject[]>([]), selectedId = ref('')
const members = ref<DepartmentMember[]>([]), grants = ref<Grant[]>([]), users = ref<IdentityUser[]>([])
const busy = ref(false), loading = ref(false), error = ref<Problem>(''), searching = ref(false), searchError = ref<Problem>('')
const name = ref(''), parentId = ref(''), query = ref(''), userId = ref(''), memberRole = ref<DepartmentRole>('member')
const resourceType = ref<GrantResource>('project'), resourceId = ref(''), grantRole = ref<MemberRole>('member')
const creating = ref(false), newName = ref(''), newParentId = ref<string | null>(null)
const collapsed = ref(new Set<string>())
let disposed = false, detailId = 0, searchId = 0
const selected = computed(() => departments.value.find(d => d.id === selectedId.value))
const options = computed(() => departmentOptions(departments.value))
const visibleDepartments = computed(() => options.value.filter(d => !d.ancestors.some(id => collapsed.value.has(id))))
const parentOptions = computed(() => options.value.filter(d => d.id !== selectedId.value && !d.ancestors.includes(selectedId.value)))
const grantProjects = computed(() => projects.value.filter(p => !p.departmentId))
const clients = computed(() => [...new Set(grantProjects.value.map(p => p.client).filter((client): client is string => Boolean(client?.trim())))])
const spaceName = computed(() => projects.value.find(p => p.id === selected.value?.spaceProjectId)?.name ?? selected.value?.spaceProjectId)
// What a department can be given access to; stable values, said in the language of the moment.
const RESOURCE_TYPES: { value: GrantResource; key: string }[] = [{ value: 'project', key: 'departments.resource.project' }, { value: 'client', key: 'departments.resource.client' }]
const resourceTypeLabel = (type: GrantResource) => t(type === 'project' ? 'departments.resource.project' : 'departments.resource.client')
const base = () => `/identity/departments/${encodeURIComponent(selectedId.value)}`
const fail = (e: unknown) => { if (!disposed) error.value = problemOf(e) }
async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true; error.value = ''
  try { await action() } catch (e) { fail(e) } finally { if (!disposed) busy.value = false }
}
async function loadDepartments() {
  const result = await api<{ departments: Department[] }>('/identity/departments')
  if (!disposed) departments.value = result.departments
}
async function load() {
  await Promise.all([loadDepartments(), (async () => {
    const result = hasCapability('workspace.vault.projects.view') ? await api<{ projects: IdentityProject[] }>('/projects') : { projects: [] }
    if (!disposed) projects.value = result.projects
  })()])
}
async function selectDepartment(id: string) {
  if (busy.value) return
  const department = departments.value.find(d => d.id === id)
  if (!department) return
  selectedId.value = id; name.value = department.name; parentId.value = department.parentId ?? ''
  members.value = []; grants.value = []; users.value = []; query.value = ''; userId.value = ''; searchError.value = ''; resourceId.value = ''
  ++searchId; searching.value = false
  await loadDetails()
}
async function loadDetails() {
  const request = ++detailId
  loading.value = true; error.value = ''
  try {
    const [memberResult, grantResult] = await Promise.all([
      api<{ members: DepartmentMember[] }>(`${base()}/members`),
      api<{ grants: Grant[]; inherited: Grant[] }>(`/identity/grants?subjectType=department&subjectId=${encodeURIComponent(selectedId.value)}`),
    ])
    if (!disposed && request === detailId) { members.value = memberResult.members; grants.value = grantResult.grants }
  } catch (e) { if (request === detailId) fail(e) }
  finally { if (!disposed && request === detailId) loading.value = false }
}
function toggle(id: string) { if (collapsed.value.has(id)) collapsed.value.delete(id); else collapsed.value.add(id) }
function openCreate(parent: string | null) { newParentId.value = parent; newName.value = ''; creating.value = true; error.value = '' }
function create() {
  void run(async () => {
    if (!newName.value.trim()) throw new LocalizedError('departments.needName')
    await api('/identity/departments', { method: 'POST', body: JSON.stringify({ name: newName.value.trim(), parentId: newParentId.value }) })
    if (disposed) return
    // Reload: the list carries member counts, heads and the space, which the new department's own reply lacks.
    creating.value = false; await loadDepartments()
    if (disposed) return
    if (newParentId.value) collapsed.value.delete(newParentId.value)
  })
}
function save() {
  void run(async () => {
    if (!name.value.trim()) throw new LocalizedError('departments.needName')
    const result = await api<{ department: Department }>(base(), { method: 'PATCH', body: JSON.stringify({ name: name.value.trim(), parentId: parentId.value || null }) })
    if (!disposed && selected.value) { Object.assign(selected.value, result.department); name.value = result.department.name; parentId.value = result.department.parentId ?? '' }
  })
}
function removeDepartment() {
  void run(async () => {
    try { await ElMessageBox.confirm(t('departments.deleteConfirm', { name: selected.value?.name ?? '' }), t('departments.delete'), { type: 'warning', confirmButtonText: t('departments.deleteButton'), cancelButtonText: t('common.action.cancel') }) } catch { return }
    if (disposed) return
    await api(base(), { method: 'DELETE' })
    if (!disposed) { departments.value = departments.value.filter(d => d.id !== selectedId.value); selectedId.value = ''; ++detailId }
  })
}
async function searchUsers() {
  const request = ++searchId
  searching.value = true; searchError.value = ''; users.value = []; userId.value = ''
  try {
    const result = await api<{ users: IdentityUser[] }>(`/identity/users?q=${encodeURIComponent(query.value.trim())}`)
    if (!disposed && request === searchId) users.value = result.users
  } catch (e) { if (!disposed && request === searchId) searchError.value = problemOf(e) }
  finally { if (!disposed && request === searchId) searching.value = false }
}
async function saveMember(id: string, role: DepartmentRole) {
  const result = await api<{ member: DepartmentMember }>(`${base()}/members/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify({ role }) })
  if (disposed) return
  members.value = [...members.value.filter(m => m.userId !== id), result.member]
  await loadDepartments()
}
async function changeMemberRole(member: DepartmentMember, event: Event) {
  const select = event.target as HTMLSelectElement
  await run(() => saveMember(member.userId, select.value as DepartmentRole))
  select.value = members.value.find(m => m.userId === member.userId)?.role ?? member.role
}
function addMember() { void run(async () => { if (!userId.value) throw new LocalizedError('departments.needUser'); await saveMember(userId.value, memberRole.value); if (!disposed) userId.value = '' }) }
function removeMember(member: DepartmentMember) {
  void run(async () => {
    await api(`${base()}/members/${encodeURIComponent(member.userId)}`, { method: 'DELETE' })
    if (!disposed) { members.value = members.value.filter(m => m.userId !== member.userId); await loadDepartments() }
  })
}
function openSpace() {
  void run(async () => {
    const result = await api<{ project: { id: string; name: string } }>(`${base()}/space`, { method: 'POST', body: JSON.stringify({}) })
    if (!disposed && selected.value) {
      selected.value.spaceProjectId = result.project.id
      projects.value = [...projects.value.filter(p => p.id !== result.project.id), { ...result.project, departmentId: selectedId.value }]
    }
  })
}
async function saveGrant(type: GrantResource, id: string, role: MemberRole) {
  const result = await api<{ grant: Grant }>('/identity/grants', { method: 'POST', body: JSON.stringify({ subjectType: 'department', subjectId: selectedId.value, resourceType: type, resourceId: id, role }) })
  if (!disposed) grants.value = [...grants.value.filter(g => !(g.resourceType === type && g.resourceId === id)), result.grant]
}
async function changeGrantRole(grant: Grant, event: Event) {
  const select = event.target as HTMLSelectElement
  await run(() => saveGrant(grant.resourceType, grant.resourceId, select.value as MemberRole))
  select.value = grants.value.find(g => g.id === grant.id)?.role ?? grant.role
}
function addGrant() { void run(async () => { if (!resourceId.value) throw new LocalizedError('departments.needResource'); await saveGrant(resourceType.value, resourceId.value, grantRole.value); if (!disposed) resourceId.value = '' }) }
function removeGrant(grant: Grant) {
  void run(async () => {
    await api(`/identity/grants/${encodeURIComponent(grant.id)}`, { method: 'DELETE' })
    if (!disposed) grants.value = grants.value.filter(g => g.id !== grant.id)
  })
}
onMounted(() => { void run(load) })
onBeforeUnmount(() => { disposed = true; ++detailId; ++searchId })
</script>
<template>
  <section class="departments-page">
    <div class="toolbar"><el-button type="primary" :disabled="busy" @click="openCreate(null)">{{ t('departments.create') }}</el-button><el-button :disabled="busy" @click="run(load)">{{ t('departments.refresh') }}</el-button></div>
    <p v-if="error && !creating" role="alert">{{ say(error) }}</p>
    <div class="department-layout">
      <nav :aria-label="t('departments.tree')"><div v-for="d in visibleDepartments" :key="d.id" class="tree-row" :style="{ paddingLeft: `${d.ancestors.length * 18}px` }">
        <button v-if="departments.some(child => child.parentId === d.id)" class="toggle" :aria-label="t(collapsed.has(d.id) ? 'departments.expand' : 'departments.collapse', { name: d.name })" :aria-expanded="!collapsed.has(d.id)" @click="toggle(d.id)">{{ collapsed.has(d.id) ? '+' : '−' }}</button><span v-else class="toggle" />
        <button :class="{ active: d.id === selectedId }" :aria-label="t('departments.select', { name: d.label })" :aria-current="d.id === selectedId ? 'true' : undefined" :disabled="busy" @click="selectDepartment(d.id)">{{ d.name }}</button>
      </div><p v-if="!busy && !departments.length">{{ t('departments.empty') }}</p></nav>
      <section v-if="selected" class="detail" :aria-label="t('departments.detail', { name: selected.name })">
        <h2>{{ selected.name }}</h2>
        <div class="inline"><label>{{ t('departments.name') }}<input v-model="name" :aria-label="t('departments.nameLabel')" :disabled="busy || loading" /></label><label>{{ t('departments.parent') }}<select v-model="parentId" :aria-label="t('departments.parent')" :disabled="busy || loading"><option value="">{{ t('departments.root') }}</option><option v-for="d in parentOptions" :key="d.id" :value="d.id">{{ d.label }}</option></select></label></div>
        <div class="toolbar"><el-button :disabled="busy || loading" @click="save">{{ t('departments.save') }}</el-button><el-button :disabled="busy" @click="openCreate(selected.id)">{{ t('departments.createChild') }}</el-button><el-button type="danger" plain :disabled="busy || loading" @click="removeDepartment">{{ t('departments.delete') }}</el-button></div>
        <p v-if="loading">{{ t('departments.loading') }}</p><el-button v-if="error && !loading" :disabled="busy" @click="loadDetails">{{ t('departments.reload') }}</el-button>
        <h3>{{ t('departments.members') }}</h3>
        <div class="table-scroll"><table :aria-label="t('departments.membersLabel')"><thead><tr><th>{{ t('departments.col.name') }}</th><th>{{ t('departments.col.role') }}</th><th>{{ t('departments.col.actions') }}</th></tr></thead><tbody><tr v-for="member in members" :key="member.userId"><td>{{ member.user.name }}<div class="muted">{{ member.user.enterprise }}</div></td><td><select :value="member.role" :aria-label="t('departments.memberRole', { name: member.user.name })" :disabled="busy || loading" @change="changeMemberRole(member, $event)"><option v-for="value in DEPARTMENT_ROLES" :key="value" :value="value">{{ departmentRoleLabel(value) }}</option></select></td><td><el-button type="danger" link :aria-label="t('departments.removeMemberLabel', { name: member.user.name })" :disabled="busy || loading" @click="removeMember(member)">{{ t('departments.removeMember') }}</el-button></td></tr></tbody></table></div>
        <h4>{{ t('departments.addMember') }}</h4>
        <div class="inline"><input v-model="query" :aria-label="t('departments.searchMembers')" :placeholder="t('departments.searchPlaceholder')" :disabled="busy || loading" @keydown.enter.prevent="searchUsers" /><el-button :loading="searching" :disabled="busy || loading" @click="searchUsers">{{ t('departments.searchUsers') }}</el-button></div><p v-if="searchError" role="alert">{{ say(searchError) }}</p>
        <div class="inline"><select v-model="userId" :aria-label="t('departments.pickMember')" :disabled="busy || loading || searching"><option value="">{{ t('departments.pickUser') }}</option><option v-for="user in users" :key="user.id" :value="user.id" :disabled="user.disabled">{{ user.name }} · {{ user.enterprise || user.id }}</option></select><select v-model="memberRole" :aria-label="t('departments.newMemberRole')" :disabled="busy || loading"><option v-for="value in DEPARTMENT_ROLES" :key="value" :value="value">{{ departmentRoleLabel(value) }}</option></select><el-button :disabled="busy || loading || !userId" @click="addMember">{{ t('departments.addMember') }}</el-button></div>
        <h3>{{ t('departments.space') }}</h3>
        <template v-if="selected.spaceProjectId"><strong>{{ spaceName }}</strong><p class="muted">{{ t('departments.spaceHint') }}</p></template><el-button v-else :disabled="busy || loading" @click="openSpace">{{ t('departments.openSpace') }}</el-button>
        <h3>{{ t('departments.grants') }}</h3>
        <div class="table-scroll"><table :aria-label="t('departments.grants')"><thead><tr><th>{{ t('departments.col.resource') }}</th><th>{{ t('departments.col.resourceType') }}</th><th>{{ t('departments.col.role') }}</th><th>{{ t('departments.col.actions') }}</th></tr></thead><tbody><tr v-for="grant in grants" :key="grant.id"><td>{{ grant.resourceName }}</td><td>{{ resourceTypeLabel(grant.resourceType) }}</td><td><select :value="grant.role" :aria-label="t('departments.grantRole', { name: grant.resourceName })" :disabled="busy || loading" @change="changeGrantRole(grant, $event)"><option v-for="value in MEMBER_ROLES" :key="value" :value="value">{{ memberRoleLabel(value) }}</option></select></td><td><el-button type="danger" link :aria-label="t('departments.removeGrant', { name: grant.resourceName })" :disabled="busy || loading" @click="removeGrant(grant)">{{ t('common.action.delete') }}</el-button></td></tr></tbody></table></div>
        <div class="inline"><select v-model="resourceType" :aria-label="t('departments.resourceType')" :disabled="busy || loading" @change="resourceId = ''"><option v-for="option in RESOURCE_TYPES" :key="option.value" :value="option.value">{{ t(option.key) }}</option></select><select v-model="resourceId" :aria-label="t('departments.resource')" :disabled="busy || loading"><option value="">{{ t('departments.pickResource') }}</option><template v-if="resourceType === 'project'"><option v-for="project in grantProjects" :key="project.id" :value="project.id">{{ project.name }}</option></template><template v-else><option v-for="client in clients" :key="client" :value="client">{{ client }}</option></template></select><select v-model="grantRole" :aria-label="t('departments.newGrantRole')" :disabled="busy || loading"><option v-for="value in MEMBER_ROLES" :key="value" :value="value">{{ memberRoleLabel(value) }}</option></select><el-button :disabled="busy || loading || !resourceId" @click="addGrant">{{ t('departments.addGrant') }}</el-button></div>
      </section><p v-else>{{ t('departments.pickHint') }}</p>
    </div>
    <el-dialog v-model="creating" :title="newParentId ? t('departments.createChild') : t('departments.create')" width="440px" :close-on-click-modal="!busy" :close-on-press-escape="!busy" :show-close="!busy"><p v-if="error" role="alert">{{ say(error) }}</p><label>{{ t('departments.name') }}<input v-model="newName" :aria-label="t('departments.newName')" :disabled="busy" @keydown.enter.prevent="create" /></label><template #footer><el-button :disabled="busy" @click="creating = false">{{ t('common.action.cancel') }}</el-button><el-button type="primary" :disabled="busy" @click="create">{{ t('departments.createSubmit') }}</el-button></template></el-dialog>
  </section>
</template>
<style scoped>
.departments-page,.detail{display:grid;gap:14px}.department-layout{display:grid;grid-template-columns:minmax(180px,260px) minmax(0,1fr);gap:24px}.department-layout nav{border-right:1px solid var(--el-border-color);padding-right:12px}.toolbar,.inline{display:flex;gap:10px;flex-wrap:wrap}.inline>*{min-width:0;flex:1}label{display:grid;gap:6px}input,select{box-sizing:border-box;width:100%;padding:8px;border:1px solid var(--el-border-color);border-radius:6px;background:var(--el-bg-color);color:var(--el-text-color-primary);font:inherit}.tree-row{display:flex;align-items:center;gap:4px}.tree-row button{padding:8px 6px;border:0;background:transparent;color:inherit;cursor:pointer;text-align:left}.tree-row .active{color:var(--el-color-primary);background:var(--el-color-primary-light-9)}.tree-row .toggle{width:24px;flex-shrink:0;text-align:center}.detail h2,.detail h3,.detail h4,.detail p{margin:0}.table-scroll{overflow:auto}table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:10px;border-bottom:1px solid var(--el-border-color-lighter)}.muted{font-size:12px;color:var(--el-text-color-secondary)}[role=alert]{color:var(--el-color-danger)}@media(max-width:800px){.department-layout{grid-template-columns:1fr}.department-layout nav{border-right:0;border-bottom:1px solid var(--el-border-color);padding-bottom:12px}}
</style>
