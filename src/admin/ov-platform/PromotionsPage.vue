<script setup lang="ts">
import { canAct } from '@/auth/permissions'
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { ElMessageBox } from 'element-plus'
import { fmt, t } from '@/i18n'
import { problemOf, say, type Problem } from '@/i18n/problem'
import { api } from './api'
import type { Promotion, PromotionStatus } from './identity-types'

// A promotion's state as the server names it, with the words of its tab and of its empty list.
const STATUSES: PromotionStatus[] = ['pending', 'approved', 'rejected', 'revoked']
const STATUS_KEYS: Record<PromotionStatus, string> = { pending: 'promotions.status.pending', approved: 'promotions.status.approved', rejected: 'promotions.status.rejected', revoked: 'promotions.status.revoked' }
const EMPTY_KEYS: Record<PromotionStatus, string> = { pending: 'promotions.empty.pending', approved: 'promotions.empty.approved', rejected: 'promotions.empty.rejected', revoked: 'promotions.empty.revoked' }
const status = ref<PromotionStatus>('pending'), promotions = ref<Promotion[]>([]), expanded = ref('')
const loading = ref(false), busy = ref(false), error = ref<Problem>('')
let disposed = false, requestId = 0
const target = (promotion: Promotion) => promotion.target === 'company' ? t('promotions.target.company') : promotion.target === 'user' ? t('promotions.target.user', { name: promotion.userName || '' }) : promotion.departmentName
async function load() {
  const request = ++requestId
  loading.value = true; error.value = ''; expanded.value = ''
  try {
    const result = await api<{ promotions: Promotion[] }>(`/identity/promotions?status=${status.value}`)
    if (!disposed && request === requestId) promotions.value = result.promotions
  } catch (e) { if (!disposed && request === requestId) error.value = problemOf(e) }
  finally { if (!disposed && request === requestId) loading.value = false }
}
function changeStatus(next: PromotionStatus) { if (busy.value || next === status.value) return; status.value = next; promotions.value = []; void load() }
async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true; error.value = ''
  try { await action() } catch (e) { if (!disposed) error.value = problemOf(e) }
  finally { if (!disposed) busy.value = false }
}
function decide(promotion: Promotion, action: 'approve' | 'reject' | 'revoke') {
  if (!canAct('workspace.vault.promotions.view', action)) return
  void run(async () => {
    let note = ''
    if (action === 'reject') {
      try { const result = await ElMessageBox.prompt(t('promotions.rejectPrompt', { title: promotion.title }), t('promotions.rejectTitle'), { inputPlaceholder: t('promotions.rejectReason'), confirmButtonText: t('promotions.rejectButton'), cancelButtonText: t('common.action.cancel') }); note = result.value?.trim() ?? '' } catch { return }
    } else if (action === 'revoke') {
      try { await ElMessageBox.confirm(t('promotions.revokeConfirm', { title: promotion.title }), t('promotions.revokeTitle'), { type: 'warning', confirmButtonText: t('promotions.revokeButton'), cancelButtonText: t('common.action.cancel') }) } catch { return }
    }
    if (disposed) return
    const result = await api<{ promotion: Promotion }>(`/identity/promotions/${encodeURIComponent(promotion.id)}/${action}`, { method: 'POST', body: JSON.stringify(note ? { note } : {}) })
    if (!disposed) promotions.value = promotions.value.map(p => p.id === promotion.id ? result.promotion : p).filter(p => p.status === status.value)
  })
}
onMounted(() => { void load() })
onBeforeUnmount(() => { disposed = true; ++requestId })
</script>
<template>
  <section class="promotions-page">
    <p>{{ t('promotions.intro') }}</p>
    <div class="toolbar" role="group" :aria-label="t('promotions.statusGroup')"><el-button v-for="value in STATUSES" :key="value" :type="status === value ? 'primary' : 'default'" :aria-pressed="status === value" :disabled="busy" @click="changeStatus(value)">{{ t(STATUS_KEYS[value]) }}</el-button><el-button :disabled="busy || loading" @click="load">{{ t('common.action.refresh') }}</el-button></div>
    <p v-if="error" role="alert">{{ say(error) }}</p><p v-if="loading">{{ t('promotions.loading') }}</p>
    <div class="table-scroll"><table :aria-label="t('promotions.list')"><thead><tr><th>{{ t('promotions.col.title') }}</th><th>{{ t('promotions.col.project') }}</th><th>{{ t('promotions.col.target') }}</th><th>{{ t('promotions.col.requester') }}</th><th>{{ t('promotions.col.time') }}</th><th>{{ t('promotions.col.note') }}</th><th>{{ t('promotions.col.actions') }}</th></tr></thead><tbody><tr v-for="promotion in promotions" :key="promotion.id">
      <td><el-button link type="primary" :aria-expanded="expanded === promotion.id" @click="expanded = expanded === promotion.id ? '' : promotion.id">{{ promotion.title }}</el-button><code v-if="expanded === promotion.id">{{ promotion.uri }}</code></td><td>{{ promotion.projectName }}</td><td>{{ target(promotion) }}</td><td>{{ promotion.requestedBy.name }}</td><td>{{ fmt.dateTime(promotion.createdAt) }}</td><td>{{ promotion.note || '—' }}</td>
      <td><template v-if="promotion.status === 'pending'"><el-button type="primary" link :disabled="busy || loading" :aria-label="t('promotions.approveLabel', { title: promotion.title })" @click="decide(promotion, 'approve')">{{ t('promotions.approve') }}</el-button><el-button type="danger" link :disabled="busy || loading" :aria-label="t('promotions.rejectLabel', { title: promotion.title })" @click="decide(promotion, 'reject')">{{ t('promotions.reject') }}</el-button></template><el-button v-else-if="promotion.status === 'approved'" type="danger" link :disabled="busy || loading" :aria-label="t('promotions.revokeLabel', { title: promotion.title })" @click="decide(promotion, 'revoke')">{{ t('promotions.revoke') }}</el-button><span v-else>—</span></td>
    </tr></tbody></table></div><p v-if="!loading && !error && !promotions.length">{{ t(EMPTY_KEYS[status]) }}</p>
  </section>
</template>
<style scoped>
.promotions-page{display:grid;gap:16px}.promotions-page p{margin:0}.toolbar{display:flex;gap:8px;flex-wrap:wrap}.toolbar .el-button{margin-left:0}.table-scroll{overflow:auto}table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:12px;border-bottom:1px solid var(--el-border-color-lighter)}th{white-space:nowrap}code{display:block;max-width:360px;overflow-wrap:anywhere;margin-top:6px}[role=alert]{color:var(--el-color-danger)}
</style>
