<script setup lang="ts">
/**
 * The 中 / EN switch at the top right (the same as the home page's). A choice changes the whole page at once, without a
 * reload, and is kept: in the account when someone is signed in, in this browser otherwise (language.ts). The two
 * buttons name their language in that language, so their own words never change.
 */
import { ElMessage } from 'element-plus'
import { locale, t, type Locale } from '@/i18n'
import { chooseLanguage } from '@/i18n/language'

const OPTIONS: { value: Locale; short: string; name: string }[] = [
  { value: 'zh-CN', short: '中', name: 'common.lang.zh-CN' },
  { value: 'en', short: 'EN', name: 'common.lang.en' },
]
async function choose(value: Locale) {
  if (value === locale.value) return
  if (!await chooseLanguage(value)) ElMessage.warning(t('common.lang.saveFailed'))
}
</script>

<template>
  <div class="lang-switch" role="group" :aria-label="t('common.lang.switch')" data-testid="lang-switch">
    <button v-for="option in OPTIONS" :key="option.value" type="button" :lang="option.value" :title="t(option.name)" :aria-pressed="locale === option.value" @click="choose(option.value)">{{ option.short }}</button>
  </div>
</template>

<style scoped>
.lang-switch { display: inline-flex; align-items: center; gap: 2px; padding: 2px; border: 1px solid #dcdfe6; border-radius: 999px; background: #fff; }
.lang-switch button { min-width: 32px; height: 24px; padding: 0 8px; border: 0; border-radius: 999px; background: transparent; color: #606266; font: inherit; font-size: 12px; font-weight: 600; cursor: pointer; }
.lang-switch button:hover { color: #303133; background: #f2f3f5; }
.lang-switch button[aria-pressed="true"] { background: #1f2329; color: #fff; }
.lang-switch button:focus-visible { outline: 2px solid var(--el-color-primary, #409eff); outline-offset: 1px; }
</style>
