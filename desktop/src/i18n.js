// readAsset embeds both catalogs for offline startup, including file:// previews.
const messages = __DAZI_CATALOGS__
const localeKey = 'dazi.uiLanguage'
const saved = localStorage.getItem(localeKey)
let language = ['en', 'zh-CN'].includes(saved) ? saved : (/^zh\b/i.test(navigator.language) ? 'zh-CN' : 'en')
function t(id, args = {}) {
  return (messages[language]?.[id] ?? messages.en[id]).replace(/\{(\w+)\}/g, (_, key) => String(args[key]))
}
function localizePage() {
  document.documentElement.lang = language
  for (const element of document.querySelectorAll('[data-msg], [data-title], [data-label], [data-placeholder], [data-reply]')) {
    if (element.dataset.placeholder) element.placeholder = t(element.dataset.placeholder)
    if (element.dataset.reply) element.dataset.quick = t(element.dataset.reply)
    if (element.dataset.msg) element.textContent = t(element.dataset.msg)
    if (element.dataset.title) element.title = t(element.dataset.title)
    if (element.dataset.label) element.setAttribute('aria-label', t(element.dataset.label))
  }
}
localizePage()
function applyLanguage(next) {
  if (next !== language && messages[next]) {
    localStorage.setItem(localeKey, next)
    const picker = document.getElementById('language')
    if (picker) {
      language = next
      picker.value = next
      localizePage()
    } else {
      location.reload()
    }
  }
}
window.__TAURI_INTERNALS__?.invoke('ui_language').then(applyLanguage).catch(console.error)
