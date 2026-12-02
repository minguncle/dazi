<script setup lang="ts">
import { watch } from 'vue'
import { permissionState } from './auth/permissions'
import { elementLocale } from './i18n'
import { followServerLanguage } from './i18n/language'

// Once the page knows whether someone is signed in, it takes the language the server says this person reads: after a
// sign-in on this page that is the account's own choice (docs/i18n.md). A choice made on the switch meanwhile wins.
watch(() => permissionState.status, status => {
  if (status === 'ready' || status === 'unauthenticated') void followServerLanguage()
})
</script>

<template>
  <!-- Element Plus's own words (empty tables, pickers, dialogs) follow the page's language. -->
  <el-config-provider :locale="elementLocale">
    <router-view />
  </el-config-provider>
</template>
