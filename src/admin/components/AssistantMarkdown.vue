<template>
  <div class="assistant-markdown" v-html="html"></div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { marked } from 'marked'
import DOMPurify from 'dompurify'
import { normalizeAgentMarkdown } from './assistantMarkdownNormalize'

const props = defineProps<{
  content: string
  streaming?: boolean
}>()

const html = computed(() => {
  const normalized = normalizeAgentMarkdown(props.content || '')
  const source = props.streaming ? closeOpenCodeFence(normalized) : normalized
  const parsed = marked.parse(source, {
    async: false,
    breaks: false,
    gfm: true,
  }) as string
  return DOMPurify.sanitize(parsed)
})

function closeOpenCodeFence(source: string) {
  const fenceCount = (source.match(/^```/gm) || []).length
  if (fenceCount % 2 === 0) return source
  return `${source}\n\`\`\``
}
</script>

<style scoped>
.assistant-markdown {
  min-width: 0;
  color: inherit;
  font-size: inherit;
  line-height: 1.72;
  overflow-wrap: anywhere;
}

.assistant-markdown :deep(*) {
  max-width: 100%;
}

.assistant-markdown :deep(p) {
  margin: 0 0 10px;
}

.assistant-markdown :deep(p:last-child),
.assistant-markdown :deep(ul:last-child),
.assistant-markdown :deep(ol:last-child),
.assistant-markdown :deep(pre:last-child),
.assistant-markdown :deep(blockquote:last-child),
.assistant-markdown :deep(table:last-child) {
  margin-bottom: 0;
}

.assistant-markdown :deep(h1),
.assistant-markdown :deep(h2),
.assistant-markdown :deep(h3),
.assistant-markdown :deep(h4) {
  margin: 14px 0 8px;
  color: var(--text-strong);
  font-weight: 700;
  line-height: 1.35;
}

.assistant-markdown :deep(h1) {
  font-size: 20px;
}

.assistant-markdown :deep(h2) {
  font-size: 18px;
}

.assistant-markdown :deep(h3) {
  font-size: 16px;
}

.assistant-markdown :deep(h4) {
  font-size: 15px;
}

.assistant-markdown :deep(ul),
.assistant-markdown :deep(ol) {
  margin: 0 0 10px;
  padding-left: 22px;
}

.assistant-markdown :deep(li) {
  margin: 3px 0;
}

.assistant-markdown :deep(blockquote) {
  margin: 10px 0;
  padding: 8px 12px;
  border-left: 3px solid var(--brand);
  background: rgba(59, 130, 246, 0.06);
  color: var(--text-secondary);
}

.assistant-markdown :deep(code) {
  padding: 2px 5px;
  border-radius: 5px;
  background: rgba(15, 23, 42, 0.07);
  color: var(--text-strong);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
  font-size: 0.9em;
}

.assistant-markdown :deep(pre) {
  margin: 10px 0;
  padding: 12px;
  border-radius: 8px;
  background: #111827;
  color: #e5e7eb;
  overflow-x: auto;
  white-space: pre;
}

.assistant-markdown :deep(pre code) {
  display: block;
  padding: 0;
  background: transparent;
  color: inherit;
  font-size: 13px;
  line-height: 1.6;
}

.assistant-markdown :deep(table) {
  display: block;
  width: 100%;
  margin: 10px 0;
  border-collapse: collapse;
  overflow-x: auto;
}

.assistant-markdown :deep(th),
.assistant-markdown :deep(td) {
  padding: 7px 9px;
  border: 1px solid var(--border);
  text-align: left;
  vertical-align: top;
}

.assistant-markdown :deep(th) {
  background: rgba(15, 23, 42, 0.04);
  color: var(--text-strong);
  font-weight: 700;
}

.assistant-markdown :deep(a) {
  color: var(--brand);
  text-decoration: none;
  overflow-wrap: anywhere;
}

.assistant-markdown :deep(a:hover) {
  text-decoration: underline;
}

.assistant-markdown :deep(hr) {
  margin: 14px 0;
  border: 0;
  border-top: 1px solid var(--border);
}
</style>
