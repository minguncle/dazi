import { bindingProjectIds } from './knowledge-base-project-store.mjs'
import { appError } from './i18n/index.mjs'

/** The seven context types (server/context-taxonomy.json describes each one). */
export const CONTEXT_TYPES = Object.freeze(['规范', '实体', '决策', '案例', '状态', '原料', '数据'])
export const CONTEXT_SCOPES = Object.freeze(['项目', '客户', '行业', '公司'])

export const NATURES = Object.freeze(['原始', 'AI加工'])

export function natureOf(tags) {
  if (!Array.isArray(tags)) return ''
  for (const tag of tags) {
    const nature = NATURES.find(value => `性质=${value}`.toLowerCase() === String(tag).toLowerCase())
    if (nature) return nature
  }
  return ''
}

export function inferNature({ tags, uri, root, record }) {
  const explicit = natureOf(tags)
  if (explicit) return explicit
  if (root && uri?.startsWith(root + '/') && /^(群聊|邮件|知识库|会议)\//u.test(uri.slice(root.length + 1))) return '原始'
  if (record?.requestId?.startsWith('mem-')) return 'AI加工'
  if (record) return record.file ? '原始' : 'AI加工'
  return '未标注'
}

// Document kinds decide the default type. Order matters: the first match wins,
// so the more specific kinds come before the generic ones.
const KIND_RULES = [
  [/审核规范|审稿规范|审稿标准/, '审核规范', '规范'],
  [/brief/i, 'brief', '规范'],
  [/\bSOP\b|操作手册|作业规范/i, 'SOP', '规范'],
  [/客户要求|新增要求/, '客户要求', '决策'],
  [/复盘/, '复盘', '案例'],
  [/现状/, '项目现状页', '实体'],
  [/逐字稿/, '逐字稿', '原料'],
  [/纪要|会议记录/, '会议纪要', '决策'],
]

/** Infers the document kind from its title; returns null when no rule applies. */
export function inferDocumentKind(title) {
  const text = String(title ?? '')
  for (const [pattern, kind, type] of KIND_RULES) if (pattern.test(text)) return { kind, type }
  return null
}

/** OpenViking stores one `key=value` per key; separators inside a value would split it. */
export function normalizeTagValue(value) {
  return String(value ?? '').normalize('NFC').replace(/[=,\r\n\t]+/g, '-').replace(/\s+/g, ' ').trim().slice(0, 64)
}

/**
 * Builds the OpenViking tag list for one write. Missing required tags are not invented:
 * the record is marked `状态=待确认` so a person confirms it.
 */
export function buildContextTags({ type, kind, project, client, industry, source, scope = '项目', status, nature = '原始' } = {}) {
  const tags = []
  const add = (key, value) => {
    const normalized = normalizeTagValue(value)
    if (normalized) tags.push(`${key}=${normalized}`)
  }
  const knownType = CONTEXT_TYPES.includes(type) ? type : null
  // Shared content may legitimately have no single project when its scope names the client or industry.
  const scoped = (scope === '客户' && normalizeTagValue(client)) || (scope === '行业' && normalizeTagValue(industry))
  const needsReview = !knownType || (!normalizeTagValue(project) && !scoped) || !normalizeTagValue(source)
  add('type', knownType ?? '原料')
  add('kind', kind)
  add('项目', project)
  add('客户', client)
  add('行业', industry)
  if (!NATURES.includes(nature)) throw new Error('性质只能是原始或AI加工')
  add('性质', nature)
  add('来源人', source)
  add('范围', CONTEXT_SCOPES.includes(scope) ? scope : '项目')
  add('状态', status ?? (needsReview ? '待确认' : '有效'))
  return tags
}

/**
 * Resolves the project tags of one library from its project bindings.
 * OpenViking allows one value per key, so a space shared by several projects gets
 * no `项目` tag: it is scoped to their common client, else their common industry,
 * else left for a person to classify.
 */
export function projectTagsForSpace(snapshot, spaceId) {
  const binding = snapshot?.bindings?.find(item => item.spaceId === spaceId)
  const projects = bindingProjectIds(binding)
    .map(id => snapshot.projects?.find(project => project.id === id && !project.deletedAt))
    .filter(Boolean)
  const common = key => {
    const values = new Set(projects.map(project => String(project[key] ?? '').trim()))
    return values.size === 1 ? [...values][0] : ''
  }
  const client = common('client'), industry = common('industry')
  if (projects.length === 1) return { project: projects[0].name, ...(client ? { client } : {}), ...(industry ? { industry } : {}) }
  if (projects.length > 1 && client) return { client, ...(industry ? { industry } : {}), scope: '客户' }
  if (projects.length > 1 && industry) return { industry, scope: '行业' }
  return {}
}

/**
 * Parses a comma-separated `key=value` list into an OpenViking AND filter.
 * Values are lower-cased because OpenViking stores tags lower-cased.
 */
export function parseTagFilter(raw) {
  const tags = String(raw ?? '').split(',').map(tag => tag.trim()).filter(Boolean)
  if (tags.length > 10) throw appError('REQUEST_INVALID', 400, null, { key: 'context.invalid.tagFilter.tooMany' })
  const conds = tags.map(tag => {
    const [key, value, extra] = tag.split('=')
    if (extra !== undefined || !key?.trim() || !value?.trim()) throw appError('REQUEST_INVALID', 400, { tag }, { key: 'context.invalid.tagFilter.format' })
    return { op: 'must', field: 'search_tags', conds: [`${key.trim()}=${value.trim()}`.toLowerCase()] }
  })
  if (!conds.length) return { tags: [], filter: null }
  return { tags: conds.map(cond => cond.conds[0]), filter: conds.length === 1 ? conds[0] : { op: 'and', conds } }
}
