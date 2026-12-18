import { createRequire } from 'node:module'
import { bindingProjectIds } from './knowledge-base-project-store.mjs'
import { appError, DEFAULT_LOCALE, t } from './i18n/index.mjs'

/** The seven context types (server/context-taxonomy.json describes each one). */
export const CONTEXT_TYPES = Object.freeze(['规范', '实体', '决策', '案例', '状态', '原料', '数据'])
export const CONTEXT_SCOPES = Object.freeze(['项目', '客户', '行业', '公司'])

export const MEDIA_FILE_TYPES = ['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.flac', '.opus', '.mp4', '.mov', '.mkv', '.webm', '.avi', '.png', '.jpg', '.jpeg', '.gif', '.webp']
export const NATURES = Object.freeze(['原始', 'AI加工'])

export function natureOf(tags) {
  if (!Array.isArray(tags)) return ''
  for (const tag of tags) {
    const nature = NATURES.find(value => `性质=${value}`.toLowerCase() === String(tag).toLowerCase())
    if (nature) return nature
  }
  return ''
}

export const taxonomy = createRequire(import.meta.url)('./context-taxonomy.json')
const lookupKey = value => String(value ?? '').trim().toLowerCase()
const kinds = new Map(taxonomy.kinds.flatMap(({ value, aliases = [] }) => [value, ...aliases].map(name => [lookupKey(name), value])))
export const canonicalKind = kind => kinds.get(lookupKey(kind)) ?? kind?.trim()
export function kindHint(kind, locale = DEFAULT_LOCALE) {
  if (!kind || kinds.has(lookupKey(kind))) return ''
  const text = lookupKey(kind)
  const near = [...kinds.keys()].filter(k => Math.min(k.length, text.length) >= 2 && (text.includes(k) || k.includes(text)
    || (k.length === text.length && k.length >= 4 && [...k].filter((c, i) => text[i] !== c).length === 1)))
    .sort((a, b) => b.length - a.length)[0]
  return near ? t(locale, 'context.kind.near', { kind: kinds.get(near) }) : t(locale, 'context.kind.unknown')
}

export function standardName(entries, kind, raw) {
  const wanted = lookupKey(raw)
  return entries.find(e => e.kind === kind && [e.name, ...(e.aliases ?? [])].some(n => lookupKey(n) === wanted))?.name
}
export const industryName = raw => standardName(taxonomy.standard_names.entries, '行业', raw) ?? raw

export function classifyNature({ override, declared, system, file, customBody, kind, generated, locale = DEFAULT_LOCALE }) {
  const original = natureReason => ({ nature: '原始', natureReason })
  const ai = natureReason => ({ nature: 'AI加工', natureReason })
  if (override) return { nature: override, natureReason: t(locale, 'context.nature.override') }
  if (declared === 'AI加工') return ai(t(locale, 'context.nature.declared'))
  if (system) return original(t(locale, 'context.nature.system'))
  // The command line sends a lone .md as text, so what kind of record it is decides here as it does for a text file.
  const record = ['逐字稿', '群聊', '邮件', '会议纪要原文'].includes(canonicalKind(kind))
  if (!file) return record ? original(t(locale, 'context.nature.transcript')) : ai(t(locale, 'context.nature.text'))
  if (file.media || MEDIA_FILE_TYPES.some(ext => file.name?.toLowerCase().endsWith(ext))) return original(t(locale, 'context.nature.media'))
  if (customBody) return ai(t(locale, 'context.nature.custom'))
  if (/\.(md|txt|html?)$/i.test(file.name)) {
    return record ? original(t(locale, 'context.nature.rawFile')) : ai(t(locale, 'context.nature.textFile'))
  }
  if (generated) return ai(t(locale, 'context.nature.generated'))
  return original(file.archive ? t(locale, 'context.nature.archive') : t(locale, 'context.nature.file'))
}

export function inferNature({ tags, uri, root, record }) {
  const explicit = natureOf(tags) || natureOf(record?.tags)
  if (explicit) return explicit
  const local = root && uri?.startsWith(root + '/') ? uri.slice(root.length + 1) : ''
  const system = /^(群聊|邮件|知识库|会议|系统)\//u.test(local) || (local.startsWith('沉淀/录音纪要/') && record?.requestId?.startsWith('minute-'))
    || Boolean(record?.requestId?.startsWith('roster-')) // 花名册 is written by the server from what the person registered.
  if (!system && !record) return '未标注'
  const kind = [...(tags ?? []), ...(record?.tags ?? [])].find(t => /^kind=/i.test(t))?.slice(5) ?? record?.kind
  return classifyNature({ system, file: record?.file, kind, customBody: Boolean(record?.excerpt),
    declared: !system && record?.requestId?.startsWith('mem-') ? 'AI加工' : undefined }).nature
}

// Document kinds decide the default type. Order matters: the first match wins,
// so the more specific kinds come before the generic ones.
export const KIND_RULES = [
  [/审核规范|审稿规范|审稿标准/, '审核规范', '规范'],
  [/brief/i, 'brief', '规范'],
  [/\bSOP\b|操作手册|作业规范/i, 'SOP', '规范'],
  [/客户要求|新增要求/, '客户要求', '决策'],
  [/复盘/, '复盘', '案例'],
  [/现状/, '项目现状页', '实体'],
  [/逐字稿/, '逐字稿', '原料'],
  [/纪要|会议记录/, '会议纪要', '原料'],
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

export function buildContextTags({ type, kind, project, client, industry, source, scope = '项目', status, nature = '原始' } = {}) {
  const tags = []
  const add = (key, value) => {
    const normalized = normalizeTagValue(value)
    if (normalized) tags.push(`${key}=${normalized}`)
  }
  const knownType = CONTEXT_TYPES.includes(type) ? type : null
  add('type', knownType ?? '原料')
  add('kind', canonicalKind(kind))
  add('项目', project)
  add('客户', client)
  add('行业', industryName(industry))
  if (!NATURES.includes(nature)) throw new Error('性质只能是原始或AI加工')
  add('性质', nature)
  add('来源人', source)
  add('范围', CONTEXT_SCOPES.includes(scope) ? scope : '项目')
  add('状态', status ?? '有效')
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
