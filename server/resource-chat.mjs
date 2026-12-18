import { callOpenViking } from './openviking.mjs'
import { answerWithModel } from './model-chat.mjs'
import { DEFAULT_LOCALE, appError, t } from './i18n/index.mjs'

const root = 'viking://resources'
// Kept for bringing back only: never searched or offered (memory-capture.mjs, taking back).
const WITHDRAWN = `${root}/.已撤回`

function validUri(uri) {
  if (typeof uri !== 'string' || !uri.startsWith(`${root}/`)) return false
  try {
    return uri.slice(root.length + 1).split('/').every(segment => {
      const decoded = decodeURIComponent(segment)
      return decoded && !decoded.startsWith('.') && !/[\\/?#\u0000-\u001f]/.test(decoded)
    })
  } catch { return false }
}

export function createResourceChat({ call = callOpenViking, answer = answerWithModel } = {}) {
  async function libraries(config) {
    const result = await call(config, 'ls', { uri: root, recursive: false })
    const rows = Array.isArray(result) ? result : result?.entries ?? result?.files ?? []
    const unique = new Map()
    for (const row of rows) {
      if (!validUri(row.uri) || row.uri === WITHDRAWN || row.uri.slice(root.length + 1).includes('/') || !(row.isDir ?? row.is_dir)) continue
      unique.set(row.uri, { uri: row.uri, name: row.name || row.uri.slice(root.length + 1) })
    }
    return [...unique.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
  }

  /** `locale`: the language of whoever asks, which the answer is given in. */
  async function chat(config, body = {}, { locale = DEFAULT_LOCALE } = {}) {
    const targetUri = body.targetUri === undefined ? root : body.targetUri
    if (targetUri !== root && !validUri(targetUri)) throw appError('REQUEST_INVALID', 400, null, { key: 'viking.chat.libraryInvalid' })
    if (targetUri !== root && !(await libraries(config)).some(item => item.uri === targetUri)) {
      throw appError('VIKING_LIBRARY_GONE', 400)
    }
    const messages = Array.isArray(body.messages) ? body.messages.filter(message =>
      ['user', 'assistant'].includes(message?.role) && typeof message.content === 'string'
    ).map(({ role, content }) => ({ role, content })) : []
    const query = [...messages].reverse().find(message => message.role === 'user')?.content.trim()
    if (!query) throw appError('REQUEST_INVALID', 400, null, { key: 'viking.chat.question' })
    const result = await call(config, 'search', { query, targetUri })
    // Enforce the selected boundary even if the search service returns unrelated hits.
    const resources = (result?.resources ?? []).filter(item => validUri(item?.uri) && !item.uri.startsWith(`${WITHDRAWN}/`)
      && (item.uri === targetUri || item.uri.startsWith(`${targetUri}/`))).slice(0, 8)
    if (!resources.length) return { answer: t(locale, 'viking.chat.nothingFound'), sources: [], targetUri }
    return { ...await answer(config, messages, { resources }, { locale }), targetUri }
  }
  return { libraries, chat }
}
