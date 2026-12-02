<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onMounted, provide, ref, watch } from 'vue'
import { ChatDotRound, Collection, Connection, DocumentAdd, Refresh, Setting, VideoCamera, Memo, Message, Wallet, FolderOpened } from '@element-plus/icons-vue'
import { ElMessage } from 'element-plus'
import { useRoute, useRouter, type LocationQueryRaw } from 'vue-router'
import { hasCapability, canAct } from '@/auth/permissions'
import { api } from './ov-platform/api'
import { createChatErrorMessage } from './ov-platform/chat-error'
import { t } from './i18n'
import { messageOf, problemOf, say, type Problem } from './i18n/problem'
import ContextCachePage from './ov-platform/ContextCachePage.vue'
const ProjectWorkspace = defineAsyncComponent(() => import('./ov-platform/ProjectWorkspace.vue'))
const SystemClientsPage = defineAsyncComponent(() => import('./ov-platform/SystemClientsPage.vue'))
const IdentityUsersPage = defineAsyncComponent(() => import('./ov-platform/IdentityUsersPage.vue'))
const DepartmentsPage = defineAsyncComponent(() => import('./ov-platform/DepartmentsPage.vue'))
const PromotionsPage = defineAsyncComponent(() => import('./ov-platform/PromotionsPage.vue'))

type PlatformConfig = {
  openvikingUrl: string
  userApiKey: string
  modelProxyUrl: string
  modelApiKey: string
  modelName: string
  hasUserApiKey: boolean
  hasModelApiKey: boolean
}
type ChatMessage = { role: 'user' | 'assistant'; content: string; sources?: string[]; failed?: boolean }

const page = ref('project-management')
const route = useRoute()
const router = useRouter()
const loading = ref(false)
const config = ref<PlatformConfig>({
  openvikingUrl: '',
  userApiKey: '',
  modelProxyUrl: '',
  modelApiKey: '',
  modelName: '',
  hasUserApiKey: false,
  hasModelApiKey: false,
})
const chatQuestion = ref('')
const chatMessages = ref<ChatMessage[]>([])
const chatLoading = ref(false)
const chatScroll = ref<HTMLElement | null>(null)
const chatTargetUri = ref('viking://resources')
const chatLibraries = ref<{ uri: string; name: string }[]>([])
const chatLibrariesLoading = ref(false)
const chatLibrariesError = ref<Problem>('')
const chatScopeName = computed(() => chatTargetUri.value === 'viking://resources' ? t('chat.allLibraries') : chatLibraries.value.find(item => item.uri === chatTargetUri.value)?.name ?? t('chat.pickLibrary'))

async function loadChatLibraries() {
  chatLibrariesLoading.value = true
  chatLibrariesError.value = ''
  try {
    const result = await api<{ libraries: { uri: string; name: string }[] }>('/chat/resource-libraries')
    chatLibraries.value = result.libraries
    if (chatTargetUri.value && chatTargetUri.value !== 'viking://resources' && !result.libraries.some(item => item.uri === chatTargetUri.value)) {
      chatTargetUri.value = ''
      ElMessage.warning(t('chat.libraryGone'))
    }
  } catch (error) {
    chatLibrariesError.value = error instanceof Error ? problemOf(error) : { key: 'chat.librariesFailed' }
  } finally {
    chatLibrariesLoading.value = false
  }
}

watch(page, value => { if (value === 'chat') void loadChatLibraries() })
watch(() => route.query.ovPage, value => {
  page.value = ['users','departments','system-clients','promotions','contexts','chat','settings'].includes(String(value)) ? String(value) : 'project-management'
}, { immediate: true })
watch(page, value => { if (value === 'settings' && hasCapability('workspace.vault.settings.view')) void loadConfig() })
watch(chatTargetUri, () => { chatMessages.value = [] })
const PAGE_TITLES: Record<string, string> = {
  'project-management': 'shell.page.projects',
  'system-clients': 'shell.page.systemClients', users: 'shell.page.users', departments: 'shell.page.departments', promotions: 'shell.page.promotions',
  contexts: 'shell.page.contexts', chat: 'shell.page.chat', settings: 'shell.page.settings',
}
const title = computed(() => t(PAGE_TITLES[page.value] ?? 'common.brand.name'))
async function loadConfig() {
  loading.value = true
  try {
    const result = await api<{ config: PlatformConfig }>('/config')
    config.value = { ...config.value, ...result.config }
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : t('common.request.unreachable'))
  } finally {
    loading.value = false
  }
}

function navigatePage(value: string) {
  const query: LocationQueryRaw = { ...route.query, ovPage: value }
  void router.replace({ query })
}
async function scrollChatToBottom() {
  await nextTick()
  if (chatScroll.value) chatScroll.value.scrollTop = chatScroll.value.scrollHeight
}

async function ask() {
  if (!canAct('workspace.vault.chat.view', 'ask')) return
  const question = chatQuestion.value.trim()
  if (!question || !chatTargetUri.value || chatLoading.value || chatLibrariesLoading.value || chatLibrariesError.value) return
  const targetUri = chatTargetUri.value
  chatMessages.value.push({ role: 'user', content: question })
  chatQuestion.value = ''
  chatLoading.value = true
  await scrollChatToBottom()
  try {
    const reply = await api<{ answer: string; sources?: string[] }>('/chat', {
      method: 'POST',
      body: JSON.stringify({
        targetUri,
        messages: chatMessages.value.filter((message) => !message.failed)
          .map(({ role, content }) => ({ role, content })),
      }),
    })
    if (chatTargetUri.value === targetUri) chatMessages.value.push({ role: 'assistant', content: reply.answer, sources: reply.sources })
  } catch (error) {
    if (chatTargetUri.value === targetUri) chatMessages.value.push(createChatErrorMessage(error))
    ElMessage.error(messageOf(error))
  } finally {
    chatLoading.value = false
    await scrollChatToBottom()
  }
}

onMounted(() => {
  if (page.value !== 'settings') return
  void loadConfig()
})
</script>

<template>
  <el-container class="ov-platform-layout" :class="{ 'wide-layout': page === 'users' }">
    <el-aside width="220px" class="ov-platform-aside">
      <h2 class="vault-brand"><span>{{ t('common.brand.name') }}</span><span class="vault-brand-en">{{ t('common.brand.alt') }}</span></h2>
      <el-menu :default-active="page" class="ov-platform-menu" @select="navigatePage($event)">
        <el-menu-item-group :title="t('shell.nav.workspace')">
          <el-menu-item v-if="hasCapability('workspace.vault.projects.view')" index="project-management"><el-icon><FolderOpened /></el-icon><span>{{ t('shell.page.projects') }}</span></el-menu-item>
          <el-menu-item v-if="hasCapability('workspace.vault.promotions.view')" index="promotions"><el-icon><Memo /></el-icon><span>{{ t('shell.page.promotions') }}</span></el-menu-item>
        </el-menu-item-group>
        <el-menu-item-group :title="t('shell.nav.organization')">
          <el-menu-item v-if="hasCapability('workspace.vault.users.view')" index="users"><el-icon><Memo /></el-icon><span>{{ t('shell.page.users') }}</span></el-menu-item>
          <el-menu-item v-if="hasCapability('workspace.vault.departments.view')" index="departments"><el-icon><Memo /></el-icon><span>{{ t('shell.page.departments') }}</span></el-menu-item>
          <el-menu-item v-if="hasCapability('workspace.vault.systemClients.view')" index="system-clients"><el-icon><Connection /></el-icon><span>{{ t('shell.page.systemClients') }}</span></el-menu-item>
        </el-menu-item-group>
        <el-menu-item-group :title="t('shell.nav.system')">
          <el-menu-item v-if="hasCapability('workspace.vault.contexts.view')" index="contexts"><el-icon><Memo /></el-icon><span>{{ t('shell.page.contexts') }}</span></el-menu-item>
          <el-menu-item v-if="hasCapability('workspace.vault.chat.view')" index="chat"><el-icon><ChatDotRound /></el-icon><span>{{ t('shell.page.chat') }}</span></el-menu-item>
          <el-menu-item v-if="hasCapability('workspace.vault.settings.view')" index="settings"><el-icon><Setting /></el-icon><span>{{ t('shell.page.settings') }}</span></el-menu-item>
        </el-menu-item-group>
      </el-menu>
      <p class="ov-platform-connection"><el-icon><Connection /></el-icon> {{ t('shell.connection') }}</p>
    </el-aside>
    <el-container>
      <el-header v-if="page !== 'project-management'" class="ov-platform-header">
        <h1>{{ title }}</h1>
        <el-button v-if="page === 'settings'" :icon="Refresh" :loading="loading" circle :aria-label="t('shell.refreshSettings')" @click="loadConfig" />
      </el-header>
      <el-main class="ov-platform-main">
        <ProjectWorkspace v-if="page === 'project-management'" />
        <ContextCachePage v-else-if="page === 'contexts'" />
        <SystemClientsPage v-else-if="page === 'system-clients'" />
        <IdentityUsersPage v-else-if="page === 'users'" />
        <DepartmentsPage v-else-if="page === 'departments'" />
        <PromotionsPage v-else-if="page === 'promotions'" />
        <template v-else-if="page === 'chat'">
          <el-card class="chat-card">
            <template #header>
              <div class="chat-card-header">
                <span>{{ t('chat.title') }}</span>
                <div class="chat-library-filter">
                  <label for="chat-library-select">{{ t('chat.library') }}</label>
                  <el-select id="chat-library-select" v-model="chatTargetUri" :aria-label="t('chat.library')" filterable :loading="chatLibrariesLoading" :disabled="chatLoading || chatLibrariesLoading || !!chatLibrariesError" :placeholder="t('chat.choose')">
                    <el-option :label="t('chat.allLibraries')" value="viking://resources" />
                    <el-option v-for="library in chatLibraries" :key="library.uri" :label="library.name" :value="library.uri" />
                  </el-select>
                  <el-button :icon="Refresh" circle :aria-label="t('chat.refreshLibraries')" :loading="chatLibrariesLoading" :disabled="chatLoading" @click="loadChatLibraries" />
                </div>
              </div>
            </template>
            <el-alert v-if="chatLibrariesError" :title="say(chatLibrariesError)" type="error" :closable="false" show-icon />
            <p class="chat-hint">{{ t('chat.hint') }}</p>
            <p class="chat-hint">{{ t('chat.scope', { scope: chatScopeName }) }}</p>
            <div ref="chatScroll" class="chat-scroll">
              <el-empty v-if="!chatMessages.length" :description="t('chat.empty')" />
              <div v-else class="messages">
                <div v-for="(message, index) in chatMessages" :key="index" class="message" :class="[message.role, { failed: message.failed }]">
                  <div class="bubble">{{ message.content }}</div>
                  <div v-if="message.sources?.length" class="sources">
                    {{ t('chat.sources') }}<code v-for="source in message.sources" :key="source">{{ source }}</code>
                  </div>
                </div>
                <div v-if="chatLoading" class="message assistant"><div class="bubble">{{ t('chat.thinking') }}</div></div>
              </div>
            </div>
            <div class="chat-input">
              <el-input v-model="chatQuestion" type="textarea" :rows="2" :placeholder="t('chat.placeholder')" @keydown.enter.exact.prevent="ask" />
              <el-button type="primary" :loading="chatLoading" :disabled="!chatTargetUri || chatLibrariesLoading || !!chatLibrariesError" v-action="'workspace.vault.chat.ask'" @click="ask">{{ t('common.action.send') }}</el-button>
            </div>
          </el-card>
        </template>
        <template v-else-if="page === 'settings'">
          <el-form v-loading="loading" label-width="180px" class="config">
            <el-alert :title="t('settings.readOnly')" type="info" :closable="false" />
            <el-form-item :label="t('settings.openviking')">{{ config.openvikingUrl || t('settings.off') }}</el-form-item>
            <el-form-item :label="t('settings.openvikingKey')">{{ config.hasUserApiKey ? t('settings.set') : t('settings.unset') }}</el-form-item>
            <el-form-item :label="t('settings.model')">{{ config.modelProxyUrl || t('settings.off') }}</el-form-item>
            <el-form-item :label="t('settings.modelName')">{{ config.modelName || t('settings.unset') }}</el-form-item>
            <el-form-item :label="t('settings.modelKey')">{{ config.hasModelApiKey ? t('settings.set') : t('settings.unset') }}</el-form-item>
          </el-form>
        </template>
      </el-main>
    </el-container>
  </el-container>
</template>

<style scoped>
.wide-layout .ov-platform-main{max-width:none;min-width:0}
.ov-platform-layout{min-height:calc(100vh - 130px);overflow:hidden;border:1px solid var(--el-border-color);border-radius:16px;background:var(--el-bg-color)}.ov-platform-aside{border-right:1px solid var(--el-border-color);background:var(--el-bg-color-page);padding:22px 12px;display:flex;flex-direction:column}.vault-brand{margin:0 12px 30px;color:#1d2635;font-family:"Avenir Next","SF Pro Display","PingFang SC",sans-serif;font-size:19px;font-weight:650;letter-spacing:-.035em;line-height:1.2;white-space:nowrap}.vault-brand-en{margin-left:8px;font-family:"Avenir Next","SF Pro Display",sans-serif;font-size:14px;font-weight:600;letter-spacing:.01em;color:#536273}.ov-platform-menu{border-right:0}.ov-platform-connection{margin-top:auto;padding:12px;color:var(--el-text-color-secondary);font-size:12px;display:flex;align-items:center;gap:6px}.ov-platform-header{border-bottom:1px solid var(--el-border-color);display:flex;justify-content:space-between;align-items:center}.ov-platform-header h1{font-size:22px;font-weight:600}.mb{margin-bottom:18px}.config{max-width:920px}.oauth-actions{display:flex;align-items:center;gap:10px;flex-wrap:wrap}.token-info{width:100%}.token-info code{margin-right:8px}.scope-list{display:flex;gap:6px;flex-wrap:wrap}.ov-platform-main{max-width:1400px;width:100%;margin:0 auto;box-sizing:border-box}.ov-platform-layout code,.ov-platform-layout pre{font-family:var(--el-font-family-mono);white-space:pre-wrap;overflow-wrap:anywhere}.chat-card{max-width:940px;height:calc(100vh - 235px);min-height:480px}.chat-card :deep(.el-card__body){height:calc(100% - 57px);display:flex;flex-direction:column}.chat-hint{color:var(--el-text-color-secondary);font-size:13px;margin-top:0}.chat-scroll{flex:1;min-height:0;overflow-y:auto;padding:4px 4px 12px}.messages{display:grid;gap:18px}.message{display:grid;gap:6px}.message.user{justify-items:end}.message.assistant{justify-items:start}.bubble{max-width:min(78%,720px);padding:12px 15px;border-radius:8px;white-space:pre-wrap;line-height:1.65}.user .bubble{background:var(--el-color-primary);color:#fff}.assistant .bubble{background:var(--el-fill-color-light);color:var(--el-text-color-primary)}.assistant.failed .bubble{background:var(--el-color-danger-light-9);color:var(--el-color-danger);border:1px solid var(--el-color-danger-light-7)}.sources{max-width:78%;font-size:12px;color:var(--el-text-color-secondary);display:grid;gap:3px}.sources code{font-size:11px}.chat-input{display:grid;grid-template-columns:1fr auto;gap:12px;align-items:end;padding-top:14px;border-top:1px solid var(--el-border-color);background:var(--el-bg-color)}@media(max-width:700px){.ov-platform-layout>.el-aside{width:72px!important;padding:18px 6px}.vault-brand{font-size:0;margin:0 auto 25px}.vault-brand-en{display:none}.ov-platform-menu span,.ov-platform-connection{display:none}.ov-platform-header h1{font-size:18px}.ov-platform-main{padding:16px}.chat-card{height:calc(100vh - 195px);min-height:420px}.bubble,.sources{max-width:100%}.chat-input{grid-template-columns:1fr}}
@media(max-width:700px){.vault-brand{font-size:16px}}
.chat-card{display:flex;flex-direction:column}
.chat-card :deep(.el-card__body){flex:1;min-height:0;height:auto}
.chat-card-header{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap}
.chat-library-filter{display:flex;align-items:center;gap:10px}
.chat-library-filter label{font-size:13px;color:var(--el-text-color-secondary);white-space:nowrap}
.chat-library-filter .el-select{width:240px}
@media(max-width:700px){.chat-library-filter{width:100%}.chat-library-filter .el-select{width:auto;flex:1;min-width:0}}
</style>
