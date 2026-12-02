<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { clearPermissionContext, loadPermissionContext, permissionState } from './auth/permissions'
import { signOut } from './auth/session'
import { t } from './i18n'
import LoginPanel from './auth/LoginPanel.vue'
import LanguageSwitch from './components/LanguageSwitch.vue'
import AdminPlatform from './OvPlatform.vue'

const leaving = ref(false)
const reload = () => { void loadPermissionContext().catch(() => {}) }
async function logout() {
  if (leaving.value) return
  leaving.value = true
  try { await signOut() } catch { /* signed out here either way */ }
  clearPermissionContext('unauthenticated')
  leaving.value = false
}
onMounted(reload)
</script>

<template>
  <div v-if="permissionState.status === 'loading' || permissionState.status === 'idle'" class="admin-status">{{ t('shell.checking') }}</div>
  <LoginPanel v-else-if="permissionState.status === 'unauthenticated'" @signed-in="reload" />
  <!-- The page shell around the management pages: the canvas and the page padding. -->
  <div v-else-if="permissionState.status === 'ready'" class="admin-shell hero-bg">
    <div class="admin-account"><span>{{ permissionState.user?.name }}</span><button type="button" :disabled="leaving" @click="logout">{{ t('shell.signOut') }}</button><LanguageSwitch /></div>
    <main class="app-shell-main admin-shell-main">
      <AdminPlatform />
    </main>
  </div>
  <div v-else class="admin-status">
    <p>{{ permissionState.status === 'forbidden' ? t('shell.forbidden') : t('shell.unavailable') }}</p>
    <button v-if="permissionState.status === 'forbidden'" type="button" :disabled="leaving" @click="logout">{{ t('shell.switchAccount') }}</button>
  </div>
  <!-- Before the pages show (checking, signing in, refused), the switch sits in the corner on its own. -->
  <div v-if="permissionState.status !== 'ready'" class="admin-corner"><LanguageSwitch /></div>
</template>

<style>
.admin-status { min-height: 100vh; display: grid; place-items: center; align-content: center; gap: 8px; color: #606266; font: 16px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
.admin-status p { margin: 0; }
/* min-h-screen, and px-4 pb-10 around the page content. */
.admin-shell { min-height: 100vh; }
.admin-shell-main { padding: 0 1rem 2.5rem; }
.admin-account { display: flex; justify-content: flex-end; align-items: center; gap: 12px; padding: 10px 1rem 0; font-size: 13px; color: #606266; }
.admin-account > button, .admin-status button { padding: 4px 10px; border: 1px solid #dcdfe6; border-radius: 6px; background: #fff; color: #303133; font: inherit; font-size: 13px; cursor: pointer; }
.admin-corner { position: fixed; top: 10px; right: 1rem; font-size: 13px; }
</style>
