<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { fmt, t } from '@/i18n'
import { LocalizedError, problemOf, say, type Problem } from '@/i18n/problem'
import { api } from './api'
import { departmentOptions } from './department-tree'
import { MEMBER_ROLES, memberRoleLabel, type Department, type Grant, type IdentityUser, type MemberRole, type ProjectInvite, type ProjectMember } from './identity-types'

const props = defineProps<{ projectId: string }>()
const emit = defineEmits<{ busy: [value: boolean] }>()
const members = ref<ProjectMember[]>([]), invites = ref<ProjectInvite[]>([]), users = ref<IdentityUser[]>([])
const loading = ref(false), busy = ref(false), searching = ref(false), error = ref<Problem>(''), searchError = ref<Problem>('')
const query = ref(''), userId = ref(''), role = ref<MemberRole>('member'), inviteRole = ref<MemberRole>('member')
const days = ref<number | string>(7), maxUses = ref<number | string>(''), inviteUrl = ref('')
const departments = ref<Department[]>([]), department = ref(''), departmentRole = ref<MemberRole>('member')
const grants = ref<Grant[]>([]), inherited = ref<Grant[]>([])
const options = computed(() => departmentOptions(departments.value))
let disposed = false, searchId = 0
const base = `/kb-projects/${encodeURIComponent(props.projectId)}`
const activeInvites = computed(() => invites.value.filter(i => Date.parse(i.expiresAt) > Date.now()))
const memberName = (member: ProjectMember) => member.user?.name || member.userId
async function load() {
  loading.value = true
  try {
    const result = await api<{ members: ProjectMember[]; invites: ProjectInvite[] }>(`${base}/members`)
    if (!disposed) { members.value = result.members; invites.value = result.invites }
  } finally { if (!disposed) loading.value = false }
}
async function loadDepartments() {
  const result = await api<{ departments: Department[] }>('/identity/departments')
  if (!disposed) departments.value = result.departments ?? []
}
async function loadGrants() {
  const result = await api<{ grants: Grant[]; inherited: Grant[] }>(`/identity/grants?resourceType=project&resourceId=${encodeURIComponent(props.projectId)}`)
  if (!disposed) { grants.value = (result.grants ?? []).filter(g => g.subjectType === 'department'); inherited.value = result.inherited ?? [] }
}
async function loadAll() { await Promise.all([load(), loadDepartments(), loadGrants()]) }
async function saveGrant(subjectId: string, role: MemberRole) {
  await api('/identity/grants', { method: 'POST', body: JSON.stringify({ subjectType: 'department', subjectId, resourceType: 'project', resourceId: props.projectId, role }) })
  if (!disposed) await loadGrants()
}
function addDepartment() {
  void run(async () => {
    if (!department.value) throw new LocalizedError('members.needDepartment')
    await saveGrant(department.value, departmentRole.value)
    if (!disposed) department.value = ''
  })
}
async function changeGrantRole(grant: Grant, event: Event) {
  const select = event.target as HTMLSelectElement
  await run(() => saveGrant(grant.subjectId, select.value as MemberRole))
  select.value = grants.value.find(g => g.id === grant.id)?.role ?? grant.role
}
function removeGrant(grant: Grant) {
  void run(async () => {
    await api(`/identity/grants/${encodeURIComponent(grant.id)}`, { method: 'DELETE' })
    if (!disposed) grants.value = grants.value.filter(g => g.id !== grant.id)
  })
}
async function search() {
  const request = ++searchId
  searching.value = true; searchError.value = ''; userId.value = ''; users.value = []
  try {
    const result = await api<{ users: IdentityUser[] }>(`/identity/users?q=${encodeURIComponent(query.value.trim())}`)
    if (!disposed && request === searchId) users.value = result.users
  } catch (e) { if (!disposed && request === searchId) searchError.value = problemOf(e) }
  finally { if (!disposed && request === searchId) searching.value = false }
}
async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true; emit('busy', true); error.value = ''
  try { await action() } catch (e) { if (!disposed) error.value = problemOf(e) }
  finally { busy.value = false; if (!disposed) emit('busy', false) }
}
async function changeRole(member: ProjectMember, event: Event) {
  const select = event.target as HTMLSelectElement
  await run(async () => {
    const next = select.value as MemberRole
    await api(`${base}/members/${encodeURIComponent(member.userId)}`, { method: 'PUT', body: JSON.stringify({ role: next }) })
    if (!disposed) member.role = next
  })
  select.value = member.role
}
async function remove(member: ProjectMember) {
  await run(async () => {
    try { await ElMessageBox.confirm(t('members.removeConfirm', { name: memberName(member) }), t('members.removeTitle'), { type: 'warning', confirmButtonText: t('members.removeButton'), cancelButtonText: t('common.action.cancel') }) } catch { return }
    if (disposed) return
    await api(`${base}/members/${encodeURIComponent(member.userId)}`, { method: 'DELETE' })
    if (!disposed) members.value = members.value.filter(m => m.userId !== member.userId)
  })
}
function add() {
  void run(async () => {
    if (!userId.value) throw new LocalizedError('members.needUser')
    await api(`${base}/members/${encodeURIComponent(userId.value)}`, { method: 'PUT', body: JSON.stringify({ role: role.value }) })
    if (disposed) return
    userId.value = ''; await load()
  })
}
function createInvite() {
  void run(async () => {
    const expiresInDays = Number(days.value), limit = maxUses.value === '' ? undefined : Number(maxUses.value)
    if (!Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > 90) throw new LocalizedError('members.badDays')
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 500)) throw new LocalizedError('members.badLimit')
    inviteUrl.value = ''
    const result = await api<{ url: string }>(`${base}/invites`, { method: 'POST', body: JSON.stringify({ role: inviteRole.value, expiresInDays, ...(limit === undefined ? {} : { maxUses: limit }) }) })
    if (disposed) return
    inviteUrl.value = result.url
    await load()
  })
}
function revoke(invite: ProjectInvite) {
  void run(async () => {
    await api(`${base}/invites/${encodeURIComponent(invite.id)}`, { method: 'DELETE' })
    if (!disposed) { invites.value = invites.value.filter(i => i.id !== invite.id); inviteUrl.value = '' }
  })
}
async function copyLink() {
  try { await navigator.clipboard.writeText(inviteUrl.value); ElMessage.success(t('members.copied')) }
  catch { error.value = { key: 'members.copyFailed' } }
}
onMounted(() => { void run(loadAll) })
onBeforeUnmount(() => { disposed = true; ++searchId; inviteUrl.value = '' })
</script>
<template>
  <section class="members-panel">
    <div v-if="error" class="panel-alert"><p role="alert">{{ say(error) }}</p><el-button size="small" :disabled="busy" @click="run(loadAll)">{{ t('common.action.reload') }}</el-button></div>
    <p v-if="loading" class="muted">{{ t('members.loading') }}</p>

    <section class="block">
      <header><h3>{{ t('members.title') }}</h3><span class="muted">{{ t('members.count', { count: members.length }) }} · {{ t('members.rolesHint') }}</span></header>
      <div v-if="members.length > 0" class="table-scroll"><table :aria-label="t('members.title')"><thead><tr><th>{{ t('members.col.name') }}</th><th class="role-col">{{ t('members.col.role') }}</th><th class="op-col">{{ t('members.col.actions') }}</th></tr></thead>
        <tbody><tr v-for="member in members" :key="member.userId"><td>{{ memberName(member) }}<div v-if="member.user?.enterprise" class="muted">{{ member.user.enterprise }}</div></td>
          <td><select :value="member.role" :aria-label="t('members.roleLabel', { name: memberName(member) })" :disabled="busy" @change="changeRole(member, $event)"><option v-for="value in MEMBER_ROLES" :key="value" :value="value">{{ memberRoleLabel(value) }}</option></select></td>
          <td><el-button type="danger" link :disabled="busy" :aria-label="t('members.removeLabel', { name: memberName(member) })" @click="remove(member)">{{ t('common.action.remove') }}</el-button></td></tr></tbody>
      </table></div>
      <p v-else-if="!loading" class="empty">{{ t('members.empty') }}</p>
      <div class="add-row">
        <input v-model="query" class="grow" :aria-label="t('members.search')" :placeholder="t('members.searchPlaceholder')" :disabled="busy" @keydown.enter.prevent="search" />
        <el-button :loading="searching" :disabled="busy" @click="search">{{ t('members.searchUsers') }}</el-button>
        <select v-model="userId" class="grow" :aria-label="t('members.pickUser')" :disabled="busy || searching"><option value="">{{ users.length ? t('members.found', { found: users.length }) : t('members.searchFirst') }}</option><option v-for="user in users" :key="user.id" :value="user.id" :disabled="user.disabled">{{ t(user.disabled ? 'members.userDisabled' : 'members.user', { name: user.name, org: user.enterprise || user.id }) }}</option></select>
        <select v-model="role" class="role" :aria-label="t('members.addRole')" :disabled="busy"><option v-for="value in MEMBER_ROLES" :key="value" :value="value">{{ memberRoleLabel(value) }}</option></select>
        <el-button type="primary" :disabled="busy || !userId" @click="add">{{ t('members.add') }}</el-button>
      </div>
      <p v-if="searchError" role="alert">{{ say(searchError) }}</p>
    </section>

    <section class="block">
      <header><h3>{{ t('members.grants') }}</h3><span class="muted">{{ t('members.grantsHint') }}</span></header>
      <div v-if="grants.length" class="table-scroll"><table :aria-label="t('members.grants')"><thead><tr><th>{{ t('members.col.department') }}</th><th class="role-col">{{ t('members.col.role') }}</th><th class="op-col">{{ t('members.col.actions') }}</th></tr></thead><tbody><tr v-for="grant in grants" :key="grant.id"><td>{{ grant.subjectName }}</td><td><select :value="grant.role" :aria-label="t('members.grantRoleLabel', { name: grant.subjectName })" :disabled="busy" @change="changeGrantRole(grant, $event)"><option v-for="value in MEMBER_ROLES" :key="value" :value="value">{{ memberRoleLabel(value) }}</option></select></td><td><el-button link type="danger" :aria-label="t('members.removeGrant', { name: grant.subjectName })" :disabled="busy" @click="removeGrant(grant)">{{ t('common.action.remove') }}</el-button></td></tr></tbody></table></div>
      <p v-else class="empty">{{ t('members.noGrants') }}</p>
      <div class="add-row">
        <select v-model="department" class="grow" :aria-label="t('members.pickDepartment')" :disabled="busy"><option value="">{{ t('members.pickDepartmentOption') }}</option><option v-for="d in options" :key="d.id" :value="d.id">{{ d.label }}</option></select>
        <select v-model="departmentRole" class="role" :aria-label="t('members.grantRole')" :disabled="busy"><option v-for="value in MEMBER_ROLES" :key="value" :value="value">{{ memberRoleLabel(value) }}</option></select>
        <el-button type="primary" :disabled="busy || !department" @click="addDepartment">{{ t('members.addGrant') }}</el-button>
      </div>
      <div class="inherited"><h4>{{ t('members.inherited') }}</h4>
        <ul :aria-label="t('members.inherited')"><li v-for="grant in inherited" :key="grant.id">{{ t('members.inheritedItem', { name: grant.subjectName, role: memberRoleLabel(grant.role), client: grant.resourceName }) }}</li></ul><p v-if="!inherited.length" class="muted">{{ t('members.noInherited') }}</p>
      </div>
    </section>

    <section class="block">
      <header><h3>{{ t('members.invites') }}</h3><span class="muted">{{ t('members.invitesHint') }}</span></header>
      <div class="add-row">
        <select v-model="inviteRole" class="role" :aria-label="t('members.inviteRole')" :disabled="busy"><option v-for="value in MEMBER_ROLES" :key="value" :value="value">{{ memberRoleLabel(value) }}</option></select>
        <label class="field">{{ t('members.validFor') }}<input v-model="days" type="number" min="1" max="90" :aria-label="t('members.validForLabel')" :disabled="busy" />{{ t('members.days') }}</label>
        <label class="field">{{ t('members.maxUses') }}<input v-model="maxUses" type="number" min="1" max="500" :aria-label="t('members.maxUsesLabel')" :placeholder="t('members.unlimited')" :disabled="busy" /></label>
        <el-button type="primary" :disabled="busy" @click="createInvite">{{ t('members.createInvite') }}</el-button>
      </div>
      <div v-if="inviteUrl" class="one-time" role="status"><p>{{ t('members.oneTime') }}</p><textarea :value="inviteUrl" readonly :aria-label="t('members.newLink')" rows="2" /><div class="actions"><el-button type="primary" @click="copyLink">{{ t('common.action.copyLink') }}</el-button><el-button @click="inviteUrl = ''">{{ t('members.savedLink') }}</el-button></div></div>
      <h4>{{ t('members.activeInvites') }}</h4>
      <div v-for="invite in activeInvites" :key="invite.id" class="invite-row"><span>{{ t('members.inviteRow', { role: memberRoleLabel(invite.role), expires: fmt.dateTime(invite.expiresAt), used: invite.usedCount, limit: invite.maxUses ?? t('members.unlimited') }) }}</span><el-button size="small" :aria-label="t('members.revokeLabel', { id: invite.id })" :disabled="busy" @click="revoke(invite)">{{ t('members.revoke') }}</el-button></div>
      <p v-if="!loading && !activeInvites.length" class="muted">{{ t('members.noInvites') }}</p>
    </section>
  </section>
</template>
<style scoped>
.members-panel{display:grid;gap:16px}.members-panel h3,.members-panel h4,.members-panel p{margin:0}
.block{display:grid;gap:12px;padding:16px;border:1px solid var(--el-border-color-lighter);border-radius:var(--el-border-radius-base)}
.block>header{display:flex;align-items:baseline;gap:12px;flex-wrap:wrap}.block h3{font-size:15px}.block h4{font-size:13px;color:var(--el-text-color-regular);font-weight:600}
.members-panel input,.members-panel select,.members-panel textarea{box-sizing:border-box;height:32px;padding:0 10px;border:1px solid var(--el-border-color);border-radius:var(--el-border-radius-base);background:var(--el-bg-color);color:var(--el-text-color-primary);font:inherit;font-size:14px}
.members-panel input:focus,.members-panel select:focus,.members-panel textarea:focus{outline:none;border-color:var(--el-color-primary)}
.members-panel textarea{width:100%;height:auto;padding:8px 10px;overflow-wrap:anywhere;resize:none}
.add-row{display:flex;flex-wrap:wrap;gap:8px;align-items:center}.add-row .el-button+.el-button{margin-left:0}.add-row .grow{flex:1 1 200px;min-width:0}.add-row .role{width:110px}
.field{display:flex;align-items:center;gap:6px;color:var(--el-text-color-regular);font-size:13px;white-space:nowrap}.field input{width:76px}
.table-scroll{overflow:auto}table{width:100%;border-collapse:collapse;font-size:14px}th{color:var(--el-text-color-secondary);font-weight:500;font-size:13px}th,td{text-align:left;padding:8px;border-bottom:1px solid var(--el-border-color-lighter)}.role-col{width:140px}.op-col{width:80px}td select{width:110px}
.empty{padding:12px;text-align:center;color:var(--el-text-color-secondary);font-size:13px;background:var(--el-fill-color-lighter);border-radius:var(--el-border-radius-base)}
.inherited{display:grid;gap:6px;padding-top:4px}.inherited ul{margin:0;padding-left:18px;font-size:14px}
[role=alert]{color:var(--el-color-danger)}.panel-alert{display:flex;align-items:center;gap:12px}
.one-time{display:grid;gap:8px;padding:12px;background:var(--el-color-warning-light-9);border-radius:8px}.one-time .actions{display:flex;gap:8px}.one-time .el-button+.el-button{margin-left:0}
.invite-row{display:flex;justify-content:space-between;gap:10px;align-items:center;font-size:14px;padding:6px 0;border-bottom:1px solid var(--el-border-color-lighter)}
.members-panel .muted{color:var(--el-text-color-secondary);font-size:12px}
</style>
