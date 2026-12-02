<script setup lang="ts">
/**
 * The management page's sign-in form: login name and password, and (when the server has one) the OIDC provider's
 * button. The same sign-in as the home page: signing in here signs the panel in too, and the other way round.
 * Its words are in i18n/locales/<locale>/login.json; what the server says comes in the page's language already.
 */
import { computed, ref } from 'vue'
import { t } from '@/i18n'
import { say, type Problem } from '@/i18n/problem'
import { AuthError, loginSettings, oidcStartUrl, signIn } from './session'

const emit = defineEmits<{ (e: 'signed-in'): void }>()
// What the OIDC round trip says went wrong (`?login_error=`), as the server names it.
const OIDC_ERRORS: Record<string, string> = {
  oidc_not_linked: 'login.oidcError.notLinked', account_disabled: 'login.oidcError.accountDisabled',
  oidc_state: 'login.oidcError.state', oidc_denied: 'login.oidcError.denied',
  oidc_unavailable: 'login.oidcError.unavailable', oidc_failed: 'login.oidcError.failed',
}
const settings = loginSettings()
const login = ref(''), password = ref(''), next = ref(''), repeat = ref('')
const busy = ref(false), changing = ref(false)
const fromUrl = new URLSearchParams(window.location.search).get('login_error')
const error = ref<Problem>(fromUrl ? { key: OIDC_ERRORS[fromUrl] ?? 'login.failed' } : '')
const oidcLabel = computed(() => settings.oidc?.label || '')

async function submit() {
  if (busy.value) return
  error.value = ''
  if (!login.value.trim() || !password.value) { error.value = { key: 'login.needBoth' }; return }
  if (changing.value && next.value !== repeat.value) { error.value = { key: 'login.notSame' }; return }
  busy.value = true
  try {
    await signIn(login.value.trim(), password.value, changing.value ? next.value : undefined)
    password.value = next.value = repeat.value = ''
    emit('signed-in')
  } catch (e) {
    if (e instanceof AuthError && e.code === 'PASSWORD_CHANGE_REQUIRED') { changing.value = true; return }
    error.value = e instanceof Error ? e.message : String(e)
  } finally { busy.value = false }
}
function viaOidc() { window.location.assign(oidcStartUrl()) }
</script>

<template>
  <div class="login-shell">
    <form class="login-card" :aria-label="t('login.form')" novalidate @submit.prevent="submit">
      <h1>{{ changing ? t('login.changeTitle') : t('login.title') }}</h1>
      <p class="sub">{{ changing ? t('login.changeSub') : t('login.sub') }}</p>
      <template v-if="!changing">
        <label>{{ t('login.login') }}<input v-model="login" name="username" autocomplete="username" autocapitalize="none" spellcheck="false" maxlength="254" :disabled="busy" /></label>
        <label>{{ t('login.password') }}<input v-model="password" type="password" name="password" autocomplete="current-password" maxlength="1024" :disabled="busy" /></label>
      </template>
      <template v-else>
        <label>{{ t('login.newPassword') }}<input v-model="next" type="password" autocomplete="new-password" maxlength="128" :disabled="busy" /></label>
        <label>{{ t('login.repeat') }}<input v-model="repeat" type="password" autocomplete="new-password" maxlength="128" :disabled="busy" /></label>
      </template>
      <p v-if="error" class="error" role="alert">{{ say(error) }}</p>
      <button type="submit" class="primary" :disabled="busy">{{ busy ? t('login.submitting') : changing ? t('login.changeSubmit') : t('login.submit') }}</button>
      <template v-if="oidcLabel && !changing">
        <p class="or">{{ t('login.or') }}</p>
        <button type="button" class="secondary" data-testid="oidc-login" :disabled="busy" @click="viaOidc">{{ oidcLabel }}</button>
      </template>
    </form>
  </div>
</template>

<style scoped>
.login-shell { min-height: 100vh; display: grid; place-items: center; padding: 24px; box-sizing: border-box; font: 15px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: #1f2329; }
.login-card { width: min(380px, 100%); display: grid; gap: 14px; padding: 28px; border-radius: 16px; background: #fff; box-shadow: 0 0 0 1px #e4e6eb, 0 12px 32px rgba(0, 0, 0, .08); }
h1 { margin: 0; font-size: 20px; }
.sub { margin: 0; color: #646a73; font-size: 13px; }
label { display: grid; gap: 6px; font-size: 13px; color: #4e5969; }
input { padding: 9px 11px; border: 1px solid #d0d3d9; border-radius: 8px; font: inherit; }
button { padding: 10px; border-radius: 8px; font: inherit; cursor: pointer; }
.primary { border: 0; background: #1f2329; color: #fff; }
.secondary { border: 1px solid #d0d3d9; background: #fff; color: #1f2329; }
button:disabled { opacity: .6; cursor: default; }
.or { margin: 0; text-align: center; color: #8f959e; font-size: 12px; }
.error { margin: 0; color: #d03050; font-size: 13px; }
</style>
