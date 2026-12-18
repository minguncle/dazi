import { callOpenViking, createOpenVikingError, normalizeOpenVikingUrl } from './openviking.mjs'
import { BRIEF_REQUEST } from './project-brief.mjs'
import { NOTE_DIRECTORY } from './memory-capture.mjs'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomBytes } from 'node:crypto'
import { createWriteStream, openAsBlob } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_LOCALE, appError, errorMessage, seenLocale, t, userLocale } from './i18n/index.mjs'
import { readerLocale } from './system-events.mjs'
import { topicDirsEnabled } from './knowledge-base-project-store.mjs'
import { canonicalProjectUri, isProjectUriWithin } from './knowledge-base-project-access.mjs'
import { MEDIA_FILE_TYPES, canonicalKind, classifyNature, industryName, kindHint, standardName, taxonomy, CONTEXT_TYPES, NATURES, inferNature, natureOf, normalizeTagValue, parseTagFilter } from './context-tags.mjs'
import { createVaultPluginRegistry } from './vault-plugins.mjs'
import { parseFile, programGenerated } from './file-parse.mjs'
import { isHtmlName, isHtmlPreviewable } from './html-preview.mjs'
import { parseIsolated } from './message-file-index.mjs'
import { validatePublicWebUrl } from './import-validation.mjs'

/**
 * Unified context query for one project (the endpoints are listed in docs/api.md, "Memory and search").
 * Scope: the project's own tree `客户/<客户>/<项目>` (a department space: `部门空间/<部门>`), company-wide
 * content tagged 范围=公司, and entries promoted (晋升) to a department or the company the caller can see.
 * A project filed under a parent project also reads the parent's tree (search, browse, read), never the other way;
 * everything that writes stays in the project's own tree.
 */
export const RESOURCES = 'viking://resources'
export const COMPANY_ROOT = `${RESOURCES}/公司`
// Entries taken back by their author, kept where nothing is searched: see setAside.
export const WITHDRAWN_ROOT = `${RESOURCES}/.已撤回`
const EXCLUDED_STATES = ['状态=已过期', '状态=已迁移']
const IMPORT_STATES = ['有效', '待确认', '已过期', '有冲突']
// OpenViking took the entry but the answer never came back, so it may or may not be stored.
const UNCONFIRMED = ['OV_IMPORT_UNCONFIRMED', 'OV_IMPORT_TIMEOUT']
// A long document is left as one file. Left to itself the store cuts it at its headings and names each part after the
// heading it starts with, so the parts carry no order of their own: read back sorted by name, a document whose
// sections are numbered 一、二、三 came out 九、十、十一、十二、五、六、七、八、一、二、三、四. Keeping it whole is the
// only way the text reads in the order it was written.
const KEEP_WHOLE = 'no_split'

/**
 * The language to speak to a scope's person in (docs/i18n.md): what they read for this request when a route says so,
 * otherwise their own choice, else the language of their last visit, else English. Notes in an answer, why an entry
 * cannot be edited, what is said of a search that failed, and the notes kept with a share are in it.
 */
const scopeLocale = scope => readerLocale(scope?.principal)
/**
 * The language of what an import writes into the entry of its own (the line about the original, a converted page's
 * notes): the storing person's; for one whose language is not known (a system, someone not seen in a language yet),
 * the language of what they store (`sample`), so a Chinese note is not given English lines, nor the other way round.
 */
const entryLocale = (scope, sample) => userLocale(scope?.principal) ?? seenLocale(scope?.principal) ?? (/[\u3400-\u9fff]/.test(String(sample ?? '')) ? 'zh-CN' : DEFAULT_LOCALE)
// What the caller sent cannot be used: an invalid request (api.json), each case with words of its own (context.json).
const invalid = (key, params) => appError('REQUEST_INVALID', 400, params, { key })

// A directory that cannot be placed: the client is the project's to fill in; a name or a system's name its own words.
const UNMAPPED = { client: null, name: 'context.unmapped.name', system: 'context.unmapped.systemName' }
const segment = (value, what) => {
  const text = String(value ?? '').normalize('NFC').trim()
  if (!text || /[/\\\u0000-\u001f]/.test(text) || text === '.' || text === '..') {
    throw appError('PROJECT_CONTEXT_UNMAPPED', 409, null, UNMAPPED[what] ? { key: UNMAPPED[what] } : undefined)
  }
  return text
}

/**
 * The project's directory in the new tree; 客户 comes from the project settings, a department space lives under 部门空间.
 * `storageName` says which directory when it is not the name: a personal space is stored under its id, so it can be
 * renamed with its owner, and one not moved there yet stays in the directory it was created with.
 */
export function projectContextRoot(project) {
  const directory = segment(project?.storageName || project?.name, 'name')
  if (project?.departmentId) return `${RESOURCES}/部门空间/${directory}`
  return `${RESOURCES}/客户/${segment(project?.client, 'client')}/${directory}`
}

/** A uri from before the project's content was moved (`storageAlias`) still opens: it is read at the new place. */
export function currentProjectUri(project, uri) {
  if (!project?.storageAlias || typeof uri !== 'string') return uri
  const root = projectContextRoot(project), old = projectContextRoot({ ...project, storageName: project.storageAlias })
  return uri === old || uri.startsWith(`${old}/`) ? root + uri.slice(old.length) : uri
}

/** Projects without a usable directory cannot hold entries and are skipped, while other errors propagate. */
export function projectOfUri(projects, uri) {
  const address = canonicalProjectUri(uri)
  for (const project of projects) {
    let root, current
    try {
      root = projectContextRoot(project)
      current = currentProjectUri(project, address)
    } catch (error) { if (error?.code === 'PROJECT_CONTEXT_UNMAPPED') continue; throw error }
    if (isProjectUriWithin(current, root)) return project
  }
  return null
}

const tag = value => ({ op: 'must', field: 'search_tags', conds: [value.toLowerCase()] })
const and = conds => conds.length === 1 ? conds[0] : { op: 'and', conds }
const notExcluded = { op: 'must_not', field: 'search_tags', conds: EXCLUDED_STATES.map(v => v.toLowerCase()) }

function boundedLimit(value, fallback, max) {
  const number = Number(value ?? fallback)
  if (!Number.isInteger(number) || number < 1 || number > max) throw invalid('context.invalid.limit', { max })
  return number
}

// Company content is shared only when it is meant for everyone. Records explicitly scoped to a
// client, industry or project, or retired, stay out of other projects' browse/read, like search.
const companyHidden = tags => tags.some(t => t.startsWith('范围=') && t !== '范围=公司')
  || tags.some(t => EXCLUDED_STATES.some(s => s.toLowerCase() === t))

async function resourceTags(viking, config, uri, timeoutMs = 5_000) {
  const result = await viking(config, 'attrs', { uri }, { timeoutMs })
  return (result?.attrs?.tags ?? result?.result?.attrs?.tags ?? []).map(String)
}

async function companyTags(viking, config, uri) {
  return (await resourceTags(viking, config, uri, 15_000)).map(tag => tag.toLowerCase())
}

// A classify: row changes just the kind. It is not evidence of a text-only import.
// `judged` on a record: a person said afterwards whether the entry is an original, which wins over how it was filed.
export function indexImportRecords(results) {
  const index = new Map()
  for (const row of results) {
    if (!row?.uri) continue
    let uri
    try { uri = canonicalProjectUri(row.uri) } catch { continue }
    const tags = Array.isArray(row.tags) ? row.tags : []
    if (row.requestId?.startsWith('classify:')) {
      const previous = index.get(uri)
      index.set(uri, { ...previous, tags: [...(previous?.tags ?? []).filter(tag => !tag.startsWith('kind=')), ...tags] })
    } else if (NATURES.includes(row.judged)) index.set(uri, { record: row, judged: row.judged, tags: [...tags.filter(tag => !tag.startsWith('性质=')), `性质=${row.judged}`] })
    else index.set(uri, { record: row, tags })
  }
  return index
}

// unread: the store was not asked for the tags, or did not answer. Without a record of the import either, where the
// entry is filed is not enough to call it an original.
function entryMetadata(uri, liveTags, index, unread = false) {
  const at = canonicalProjectUri(uri)
  let saved = index?.get(at)
  // A search hit or a paged read can name a file inside the imported entry.
  for (let parent = at; !saved && index?.size && parent.lastIndexOf('/') > RESOURCES.length;) {
    parent = parent.slice(0, parent.lastIndexOf('/'))
    saved = index.get(parent)
  }
  const tags = liveTags?.length ? liveTags : saved?.tags ?? []
  const root = at.match(/^viking:\/\/resources\/(?:客户\/[^/]+\/[^/]+|部门空间\/[^/]+|公司)(?=\/|$)/u)?.[0]
  return { tags, nature: natureOf(tags) || (unread && !saved?.record ? '未标注' : inferNature({ tags: [...tags, ...(saved?.tags ?? [])], uri: at, root, record: saved?.record })) }
}

/** The uri and its ancestors below the company root, so a hidden folder also hides its contents. */
function companyChain(uri) {
  const chain = []
  for (let current = uri; current.startsWith(`${COMPANY_ROOT}/`); current = current.slice(0, current.lastIndexOf('/'))) chain.push(current)
  return chain
}

async function assertCompanyVisible(viking, scope, target) {
  if (isProjectUriWithin(target.uri, target.root) || !target.uri.startsWith(`${COMPANY_ROOT}/`)) return
  for (const uri of companyChain(target.uri)) {
    let tags
    try { tags = await companyTags(viking, scope.config, uri) } catch { throw appError('CONTEXT_SCOPE_UNCONFIRMED', 503) }
    if (companyHidden(tags)) throw appError('CONTEXT_OUT_OF_SCOPE', 403, null, { key: 'context.outOfScope.company' })
  }
}

// parentRoot: the tree of the project this one is filed under, which its readers may read too.
function allowedUri(scope, uri, promoted = [], parentRoot = null) {
  const root = projectContextRoot(scope.project)
  const value = uri ? currentProjectUri(scope.project, String(uri)) : root
  const shared = promoted.some(entry => isProjectUriWithin(value, entry.uri))
  const above = Boolean(parentRoot) && isProjectUriWithin(value, parentRoot)
  if (!isProjectUriWithin(value, root) && !isProjectUriWithin(value, COMPANY_ROOT) && !shared && !above) throw appError('CONTEXT_OUT_OF_SCOPE', 403, null, parentRoot ? { key: 'context.outOfScope.withParent' } : undefined)
  return { root, uri: canonicalProjectUri(value), shared }
}

const results = payload => payload?.resources ?? payload?.result?.resources ?? []

/** Maps free text to standard names (and aliases) from the taxonomy, for tag filters. */
export function resolveStandardNames(text, entries = taxonomy.standard_names.entries) {
  const haystack = String(text ?? '').normalize('NFC').toLowerCase()
  if (!haystack.trim() || haystack.length > 2000) throw invalid('context.invalid.text')
  const matches = []
  for (const entry of entries) {
    const names = [entry.name, ...(entry.aliases ?? [])].filter(Boolean).sort((a, b) => b.length - a.length)
    const hit = names.find(name => haystack.includes(String(name).toLowerCase()))
    if (hit) matches.push({ kind: entry.kind, name: entry.name, matched: hit, ...(entry.status ? { status: entry.status } : {}) })
  }
  // A single alias such as 金融保险 must not produce both 行业=金融 and 行业=保险.
  const distinct = matches.filter(m => {
    if (m.kind !== '行业') return true
    let remaining = haystack
    for (const other of matches) {
      if (other.kind === m.kind && other.matched.length > m.matched.length) remaining = remaining.replaceAll(other.matched.toLowerCase(), ' ')
    }
    return remaining.includes(m.matched.toLowerCase())
  })
  const unique = [...new Map(distinct.map(m => [`${m.kind}=${m.name}`, m])).values()]
  return { matches: unique, tags: unique.map(m => `${m.kind}=${m.name}`) }
}

const MAX_MARKDOWN = 2 * 1024 * 1024
const MAX_BASE64_FILE = 20 * 1024 * 1024
const MAX_FILE_BASE64 = Math.ceil(MAX_BASE64_FILE / 3) * 4
// Documents are held in memory to extract text and save the original; 100 MB keeps that within the service's memory.
const MAX_DOCUMENT = 100 * 1024 * 1024
const MAX_MEDIA = 500 * 1024 * 1024
// Documents are converted to searchable text and the original kept by Dazi; media are stored as-is in OpenViking.
/** Files sent straight with a message; bigger ones are stored as entries first and attached by address. */
const MESSAGE_FILE_MAX = 50 * 1024 * 1024
export const DOCUMENT_FILE_TYPES = ['.pdf', '.docx', '.pptx', '.xlsx', '.csv', '.txt', '.md', '.json', '.html', '.htm']
export { MEDIA_FILE_TYPES }
export const IMPORT_FILE_TYPES = [...DOCUMENT_FILE_TYPES, ...MEDIA_FILE_TYPES]

const TYPE_BY_MIME = { 'application/pdf': '.pdf', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'text/csv': '.csv', 'text/plain': '.txt', 'text/markdown': '.md', 'application/json': '.json', 'text/html': '.html',
  'audio/mpeg': '.mp3', 'audio/wav': '.wav', 'audio/x-wav': '.wav', 'audio/mp4': '.m4a', 'audio/aac': '.aac', 'audio/ogg': '.ogg', 'audio/flac': '.flac',
  'video/mp4': '.mp4', 'video/quicktime': '.mov', 'video/webm': '.webm', 'video/x-matroska': '.mkv', 'video/x-msvideo': '.avi',
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp' }
const MIME_BY_TYPE = Object.fromEntries(Object.entries(TYPE_BY_MIME).map(([mime, ext]) => [ext, mime]))
const extOf = name => name.includes('.') ? name.slice(name.lastIndexOf('.')).toLowerCase() : ''
export const isMediaFile = name => MEDIA_FILE_TYPES.includes(extOf(name))
export const fileMime = name => MIME_BY_TYPE[extOf(name)] || (extOf(name) === '.htm' ? 'text/html' : 'application/octet-stream')

function checkFileName(name) {
  if (!name || [...name].length > 120 || /[/\\\u0000-\u001f\u007f-\u009f]/.test(name)) throw invalid('context.invalid.fileName')
  if (!IMPORT_FILE_TYPES.includes(extOf(name))) throw appError('CONTEXT_FILE_TYPE_UNSUPPORTED', 415, { types: IMPORT_FILE_TYPES.join(' ') })
  return name
}

// A web address refused (import-validation.mjs), said as what it means for file.url.
const FILE_URL = { 'viking.pageUrl.format': 'context.invalid.fileUrl.format', 'viking.pageUrl.notPublic': 'context.invalid.fileUrl.notPublic', 'viking.pageUrl.private': 'context.invalid.fileUrl.private' }

/**
 * Downloads a public file to a temporary path: every hop is re-checked against local/private addresses,
 * at most 500 MB and 10 minutes. The caller removes `path`.
 */
export async function downloadPublicFile(value, { fetchFn = fetch, lookupFn, maxBytes = MAX_MEDIA } = {}) {
  const check = async target => {
    try { return await validatePublicWebUrl(target, lookupFn) } catch (error) {
      throw FILE_URL[error?.i18nKey] ? invalid(FILE_URL[error.i18nKey]) : invalid('context.invalid.fileUrl.other', { reason: String(error?.message ?? error) })
    }
  }
  const tooLarge = () => appError('CONTEXT_FILE_TOO_LARGE', 413, { max: Math.round(maxBytes / 1024 / 1024) }, { key: 'context.tooLarge.over' })
  const failed = (key, params) => appError('CONTEXT_DOWNLOAD_FAILED', 422, params, key ? { key } : undefined)
  let url = await check(value)
  for (let hop = 0; hop <= 5; hop += 1) {
    let response
    try { response = await fetchFn(url, { redirect: 'manual', headers: { 'User-Agent': 'Dazi-Importer/1.0' }, signal: AbortSignal.timeout(600_000) }) }
    catch { throw failed('context.download.unreachable') }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location')
      if (!location || hop === 5) throw failed('context.download.redirects')
      url = await check(new URL(location, url).toString())
      continue
    }
    if (!response.ok) throw failed('context.download.status', { status: response.status })
    if (Number(response.headers.get('content-length') || 0) > maxBytes) throw tooLarge()
    const dir = await mkdtemp(join(tmpdir(), 'dazi-file-')), path = join(dir, 'download')
    let size = 0
    try {
      const out = createWriteStream(path)
      try {
        for await (const chunk of response.body ?? []) {
          size += chunk.length
          if (size > maxBytes) throw tooLarge()
          if (!out.write(chunk)) await new Promise(resolve => out.once('drain', resolve))
        }
      } finally { await new Promise(resolve => out.end(resolve)) }
    } catch (error) { await rm(dir, { recursive: true, force: true }); throw error.statusCode ? error : failed('context.download.interrupted') }
    const disposition = /filename\*=UTF-8''([^;]+)|filename="?([^";]+)"?/i.exec(response.headers.get('content-disposition') || '')
    let name = ''
    try { name = decodeURIComponent(disposition?.[1] || disposition?.[2] || url.pathname.split('/').pop() || '') } catch { name = '' }
    const mimeType = String(response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase()
    return { path, dir, size, name: name.trim(), mimeExt: TYPE_BY_MIME[mimeType] || '' }
  }
  throw failed()
}

// A file arrives as { name, contentBase64 } or { url, name? }.
function validateFile(file) {
  // A large original the caller already sent to object storage (context/files/direct-uploads): named by its upload ticket.
  if (file && typeof file === 'object' && !Array.isArray(file) && 'upload' in file) {
    if (Object.keys(file).some(k => !['upload', 'sha256'].includes(k))) throw invalid('context.invalid.uploadFields')
    if (typeof file.upload !== 'string' || !file.upload || file.upload.length > 8192) throw invalid('context.invalid.uploadTicket')
    if (file.sha256 !== undefined && (typeof file.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(file.sha256))) throw invalid('context.invalid.sha256')
    return { upload: file.upload, ...(file.sha256 ? { sha256: file.sha256 } : {}) }
  }
  if (!file || typeof file !== 'object' || Array.isArray(file) || Object.keys(file).some(k => !['name', 'contentBase64', 'url'].includes(k))) throw invalid('context.invalid.file')
  if ((file.url === undefined) === (file.contentBase64 === undefined)) throw invalid('context.invalid.fileSource')
  const name = typeof file.name === 'string' ? file.name.trim() : ''
  if (file.url !== undefined) {
    if (typeof file.url !== 'string' || !/^https?:\/\/\S+$/i.test(file.url.trim()) || file.url.length > 2048) throw invalid('context.invalid.fileUrl.scheme')
    return { url: file.url.trim(), name: name ? checkFileName(name) : '' }
  }
  checkFileName(name)
  const encoded = typeof file.contentBase64 === 'string' ? file.contentBase64.replace(/\s+/g, '') : ''
  if (encoded.length > MAX_FILE_BASE64) throw appError('CONTEXT_FILE_TOO_LARGE', 413, null, { key: 'context.tooLarge.base64' })
  if (!encoded || encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw invalid('context.invalid.base64')
  const buffer = Buffer.from(encoded, 'base64')
  return { name, buffer, size: buffer.length }
}

function importTitle(title) {
  if (typeof title !== 'string' || !title.trim() || [...title.trim()].length > 120 || /[/\\\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(title)) throw invalid('context.invalid.title')
  return title.trim()
}

const addressClaim = uri => `address:${createHash('sha256').update(uri).digest('hex').slice(0, 48)}`
const datedEntry = /^\d{4}-\d{2}-\d{2}_/
function topicSegment(name) {
  return name.trim().length > 0 && name !== '原文件' && !datedEntry.test(name)
    // No spaces: OpenViking turns spaces (and full-width punctuation) in a path into _ when an entry is stored again,
    // so an entry edited in the panel would land in a new sibling folder. · is kept as written.
    && /^[\p{Script=Han}A-Za-z0-9·_-]{1,20}$/u.test(name)
}

function topicDirectory(directory) {
  if (typeof directory !== 'string') return false
  const parts = directory.split('/')
  return parts.length <= 2 && !NOTE_DIRECTORY.test(parts[0]) && parts.every(topicSegment)
}

function noteDirectory(directory, project) {
  return typeof directory === 'string' && (NOTE_DIRECTORY.test(directory) || (topicDirsEnabled(project) && topicDirectory(directory)))
}

function validateNoteDirectory(directory, project) {
  if (!noteDirectory(directory, project)) throw invalid('context.invalid.directory')
}

// Only direct child folders count. A stored entry or a folder of originals never becomes a topic.
export function topicEntries(entries, base) {
  return entries.filter(entry => {
    if (!entry.isDir) return false
    let uri
    try { uri = canonicalProjectUri(entry.uri) } catch { return false }
    const cut = uri.lastIndexOf('/')
    return uri.slice(0, cut) === base && topicDirectory(uri.slice(cut + 1))
  })
}

// upload: a file the route already received as multipart, { name, path, size, sha256 }.
// A system files what it pushes itself: any folder path inside the project (群聊/<群名>, 会议/2026 …). Only 受限 is
// out of reach (its readers are a chosen few), and a path cannot climb out of the project or hide behind a dot.
export function systemDirectory(value) {
  const parts = typeof value === 'string' ? value.normalize('NFC').split('/').map(part => part.trim()) : []
  const bad = part => !part || [...part].length > 80 || part.startsWith('.') || /[\\:*?"<>|\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(part)
  if (!parts.length || parts.length > 6 || parts.some(bad) || parts[0] === '受限') throw invalid('context.invalid.systemDirectory')
  return parts.join('/')
}

function validateImport({ title, content, summary, file, type, kind, author, tags = [], confirmConflicts, requestId, directory } = {}, upload, { system = false, project } = {}) {
  if (upload && file !== undefined) throw invalid('context.invalid.multipartFile')
  if (upload) file = upload
  if (requestId !== undefined && (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(requestId))) throw invalid('context.invalid.requestId')
  title = importTitle(title)
  if (content === undefined && file === undefined) throw invalid('context.invalid.contentOrFile')
  if (content !== undefined && (typeof content !== 'string' || !content.trim() || Buffer.byteLength(content, 'utf8') > MAX_MARKDOWN)) throw invalid('context.invalid.content')
  if (summary !== undefined && (typeof summary !== 'string' || !summary.trim() || [...summary].length > 2000)) throw invalid('context.invalid.summary')
  if (!CONTEXT_TYPES.includes(type) || type === '数据') throw invalid('context.invalid.type')
  if (typeof author !== 'string' || !author.trim() || [...author.trim()].length > 40) throw invalid('context.invalid.author')
  if (kind !== undefined && (typeof kind !== 'string' || !kind.trim())) throw invalid('context.invalid.kind')
  if (confirmConflicts !== undefined && typeof confirmConflicts !== 'boolean') throw invalid('context.invalid.confirmConflicts')
  if (directory !== undefined && system) directory = systemDirectory(directory)
  else if (directory !== undefined) validateNoteDirectory(directory, project)
  if (!Array.isArray(tags) || tags.length > 10) throw invalid('context.invalid.tags')
  const values = new Map()
  for (const entry of tags) {
    const parts = typeof entry === 'string' ? entry.split('=') : []
    if (parts.length !== 2 || !parts[0].trim() || !parts[1].trim()) throw invalid('context.invalid.tagFormat')
    const [key, raw] = parts.map(part => part.trim())
    const value = key === '性质' ? natureOf([`性质=${raw}`]) : raw
    // 范围 decides who can find an entry, so the server always sets it; a caller's value is ignored rather than failing the save.
    if (key === '范围') continue
    if (!['kind', '产品', '场景', '日期', '状态', '性质'].includes(key)) throw invalid('context.invalid.tagKey', { key })
    if (key === '性质' && !value) throw appError('NOTE_NATURE')
    if (key === '性质' && !system && value === '原始') throw appError('NOTE_ORIGINAL')
    // Its words name the states one by one: context.invalid.status follows IMPORT_STATES.
    if (key === '状态' && !IMPORT_STATES.includes(value)) throw invalid('context.invalid.status')
    if (values.has(key)) throw invalid('context.invalid.tagRepeated', { key })
    if (key === '日期' && (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(`${value}T00:00:00Z`)) || new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) !== value)) throw invalid('context.invalid.date')
    values.set(key, normalizeTagValue(value))
  }
  const normalizedKind = kind === undefined ? values.get('kind') : normalizeTagValue(kind)
  if (kind !== undefined && values.has('kind') && canonicalKind(values.get('kind')) !== canonicalKind(normalizedKind)) throw invalid('context.invalid.kindMismatch')
  values.delete('kind')
  return { title, content, summary, file: file === undefined ? undefined : upload ? { ...upload, name: checkFileName(String(upload.name ?? '').trim()) } : validateFile(file), type, kind: normalizedKind, author: author.trim(), values, confirmConflicts, requestId, directory }
}

// What makes two pushes "the same request": everything that shapes the stored entry. confirmConflicts is left out
// so a request stopped by CONTEXT_CONFLICT can be resent with the same requestId once confirmed.
function importFingerprint({ title, content, summary, file, type, kind, author, values, directory, nature }) {
  const fileKey = file && { name: file.name ?? null, url: file.url ?? null, sha256: file.sha256 ?? (file.buffer ? createHash('sha256').update(file.buffer).digest('hex') : file.upload ? createHash('sha256').update(file.upload).digest('hex') : null) }
  return createHash('sha256').update(JSON.stringify({ title, content: content ?? null, file: fileKey ?? null, type, kind: kind ?? null, author, tags: [...values].sort(), ...(nature ? { nature } : {}), ...(summary !== undefined ? { summary } : {}), ...(directory ? { directory } : {}) })).digest('hex')
}

// The largest a file may be: a medium or an archived original, or a document read for its text.
const fileTooLarge = big => appError('CONTEXT_FILE_TOO_LARGE', 413, null, big ? undefined : { key: 'context.tooLarge.document' })

// Brings the requested file to { name, size, media, archive?, buffer?, path?, dir?, url? }; only files below the archive threshold are read for parsing.
// `locale`: the language of the name a downloaded file gets when it came without one.
async function resolveFile(fetchFile, file, { parseMaxBytes = 0, locale = DEFAULT_LOCALE } = {}) {
  if (!file.url && !file.path) {
    const media = isMediaFile(file.name), archived = parseMaxBytes > 0 && file.size > parseMaxBytes
    if (file.size > (media || archived ? MAX_MEDIA : MAX_DOCUMENT)) throw fileTooLarge(media || archived)
    if (!archived) return { ...file, media }
    // Base64 uploads are already decoded before this threshold can be checked; below 20 MB they may briefly remain in memory.
    const dir = await mkdtemp(join(tmpdir(), 'dazi-file-')), path = join(dir, 'upload')
    await writeFile(path, file.buffer)
    return { ...file, media, archive: true, buffer: undefined, path, dir }
  }
  if (!file.url) {
    const media = isMediaFile(file.name)
    const archived = parseMaxBytes > 0 && file.size > parseMaxBytes
    const limit = archived || media ? MAX_MEDIA : MAX_DOCUMENT
    if (file.size > limit) throw fileTooLarge(media || archived)
    return { ...file, media, archive: archived, buffer: media || archived ? undefined : await readFile(file.path) }
  }
  const downloaded = await fetchFile(file.url)
  try {
    // An explicit name wins; otherwise the server's file name, or the content type when the name has no usable extension.
    let name = file.name || downloaded.name
    if (!IMPORT_FILE_TYPES.includes(extOf(name)) && downloaded.mimeExt) name = `${name || t(locale, 'context.file.defaultName')}${downloaded.mimeExt}`
    name = checkFileName(name.replace(/[/\\]/g, '-').slice(-120))
    const media = isMediaFile(name), size = downloaded.size ?? downloaded.buffer?.length ?? 0
    const archived = parseMaxBytes > 0 && size > parseMaxBytes
    const limit = archived || media ? MAX_MEDIA : MAX_DOCUMENT
    if (size > limit) throw fileTooLarge(media || archived)
    const buffer = downloaded.buffer ?? (media || archived ? undefined : await readFile(downloaded.path))
    return { name, size, media, archive: archived, buffer, path: downloaded.path, dir: downloaded.dir, url: file.url }
  } catch (error) {
    if (downloaded.dir) await rm(downloaded.dir, { recursive: true, force: true })
    throw error
  }
}

// `locale`: the storing person's language, which what the conversion writes of its own (and says when it gives up) is in.
async function fileMarkdown(parseFile, { name, buffer }, locale = DEFAULT_LOCALE) {
  let text
  // The entry has its own title and 原文件 line: a web page is wanted as its body alone.
  try { text = String(await parseFile(buffer, name, { bodyOnly: true, locale }) ?? '') } catch (error) {
    throw appError('CONTEXT_FILE_UNREADABLE', 422, { reason: errorMessage(error, locale) || t(locale, 'context.unreadable.format') })
  }
  if (!text.trim()) throw appError('CONTEXT_FILE_UNREADABLE', 422, null, { key: 'context.unreadable.empty' })
  if (Buffer.byteLength(text, 'utf8') > MAX_MARKDOWN) throw appError('CONTEXT_FILE_TOO_LARGE', 413, null, { key: 'context.tooLarge.text' })
  return text
}

/** A dated entry (<date>_<title>) directly under 沉淀/ or under one of its category folders; anything else is null. */
function noteEntry(base, uri, project) {
  if (!uri.startsWith(`${base}/`)) return null
  const name = uri.split('/').pop(), place = uri.slice(base.length + 1, uri.length - name.length - 1)
  const match = name.match(/^(\d{4}-\d{2}-\d{2})_(.+)$/)
  if (!match || (place && !noteDirectory(place, project))) return null
  return { uri, date: match[1], title: match[2], directory: place }
}

/** The date an entry was filed, from the first dated segment of its address (an entry or a file inside it). */
const dateOf = uri => String(uri).split('/').map(part => { try { return decodeURIComponent(part) } catch { return part } }).find(part => /^\d{4}-\d{2}-\d{2}_/.test(part))?.slice(0, 10) ?? ''

/**
 * The store answers with every part of a long document and with the summary it writes for each folder, so one meeting
 * could fill a page of results. Hits arrive best first; each dated entry keeps one, its text rather than a summary of it.
 * A folder's summary goes when the folder only files entries by category, or when something inside it was found too.
 */
export function oneHitPerEntry(items, notes) {
  const summary = uri => uri.split('/').pop().startsWith('.')
  const entryOf = uri => {
    const parts = uri.split('/'), at = parts.findIndex(part => { try { return /^\d{4}-\d{2}-\d{2}_/.test(decodeURIComponent(part)) } catch { return false } })
    return at < 0 ? null : parts.slice(0, at + 1).join('/')
  }
  const kept = [], entries = new Map()
  for (const item of items) {
    const uri = String(item.uri), entry = entryOf(uri)
    if (entry) {
      const at = entries.get(entry)
      if (at === undefined) { entries.set(entry, kept.length); kept.push(item) }
      else if (summary(String(kept[at].uri)) && !summary(uri)) kept[at] = { ...item, score: kept[at].score }
      continue
    }
    if (summary(uri)) {
      const folder = uri.slice(0, uri.lastIndexOf('/'))
      if (uri.startsWith(`${notes}/`)) continue
      if (items.some(other => !summary(String(other.uri)) && String(other.uri).startsWith(`${folder}/`))) continue
    }
    kept.push(item)
  }
  return kept
}

/** An entry is someone's when they pushed it; before that was recorded, when it was filed under their name. */
const isMine = (owner, me) => Boolean(owner && me?.kind === 'user' && (owner.by ? owner.by === me.id : owner.author && owner.author === me.name))
const tagOf = (tags, key) => (Array.isArray(tags) ? tags : []).map(String).find(tag => tag.startsWith(`${key}=`))?.slice(key.length + 1) ?? ''

const sizeText = bytes => bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`
const mbText = bytes => String(Number((bytes / 1024 / 1024).toFixed(3)))

// What an answer that came before the store was done says (context.note.processing), in the reader's language.
const processingNote = locale => t(locale, 'context.note.processing')
// The store's own limit for one import is 30 minutes; a mark older than that was left by a process that stopped.
const PROCESSING_MS = 30 * 60_000

// A web page is turned to text in a worker thread with a time and memory limit of its own, as a message's attachment
// is (message-file-index.mjs): a page built to be slow to convert (tens of thousands of rows, a long run of spaces)
// costs that thread, never the server. Other documents are read here as before.
const parseKeptFile = (buffer, name, options) => isHtmlName(name) ? parseIsolated(name, buffer, { timeoutMs: 60_000, heapMb: 512, locale: options?.locale }) : parseFile(buffer, name, options)

export function createProjectContext({ turnMs = 120_000, productLines = async () => [], hidden = null, viking, addMarkdown, addRawFile, downloadRaw, files, fileStore = null, objectStore = null, parseMaxBytes = 50 * 1024 * 1024, imports = null, plugins = createVaultPluginRegistry(), parseFile = parseKeptFile, fetchFile = downloadPublicFile, promotions = null, factConflicts = null, storageReferences = null, parentOf = null, now = () => Date.now() }) {
  // Entries out of sight (hidden-notes.mjs). Should the list not be readable the caller fails: showing what someone took back is worse.
  const hiddenAmong = uris => hidden && uris.length ? hidden.among(uris) : () => false
  // Who an upload to object storage belongs to: the same person, in the same project, may finish it.
  const uploadOwner = scope => {
    if (!scope.principal?.id) throw appError('CONTEXT_USER_NEEDED', 403)
    return { ownerKind: scope.principal.kind, ownerId: scope.principal.id, projectId: scope.project.id }
  }
  // Object storage is not set up: a large file has to come with the import itself.
  const noObjectStore = () => appError('STORAGE_UNAVAILABLE', 503, null, { key: 'context.storage.notConfigured' })
  // The original kept with an entry goes when the entry goes, wherever it is kept.
  const removeOriginal = async (scope, original) => {
    if (original?.storage === 'fs' && fileStore) await fileStore.remove(original.filePath).catch(() => {})
    if (original?.storage === 's3' && objectStore) await objectStore.remove(original.filePath).catch(error => console.error(`Object storage original not removed (${original.id}): ${error?.message ?? error}`))
    if (original?.ovUri) await viking(scope.config, 'rm', { uri: original.ovUri, wait: false }).catch(() => {})
  }
  // Ordinary OV listings hide dotfiles. A user file, even a hidden one, keeps
  // the directory alive. Only OV's own two generated summary files are ignored.
  async function hasTopicContents(config, uri) {
    const query = { uri, recursive: false, nodeLimit: 4 }
    let rows
    if (viking === callOpenViking) {
      const url = new URL('/api/v1/fs/ls', normalizeOpenVikingUrl(config.openvikingUrl))
      url.search = new URLSearchParams({ uri, recursive: 'false', node_limit: '4', show_all_hidden: 'true', output: 'original' })
      const response = await fetch(url, { headers: { 'X-API-Key': config.userApiKey }, signal: AbortSignal.timeout(5000) })
      if (!response.ok) throw createOpenVikingError(undefined, response.status)
      const body = await response.json()
      if (body?.status === 'error') throw createOpenVikingError(body.error?.message)
      rows = body?.result ?? body
    } else {
      rows = await viking(config, 'ls', { ...query, showAllHidden: true })
    }
    if (!Array.isArray(rows)) throw new Error('OpenViking 未返回目录列表')
    return rows.some(row => row?.uri !== uri && !(row?.isDir === false &&
      [uri + '/.abstract.md', uri + '/.overview.md'].includes(row.uri)))
  }

  async function withoutEmptyTopics(config, entries, base) {
    const topics = topicEntries(entries, base), empty = new Set()
    for (let i = 0; i < topics.length; i += 8) {
      await Promise.all(topics.slice(i, i + 8).map(async entry => {
        try {
          if (!await hasTopicContents(config, canonicalProjectUri(entry.uri))) empty.add(entry)
        } catch (error) {
          if (error?.message === 'RESOURCE_NOT_FOUND') empty.add(entry)
          // An unavailable folder has not been shown to be empty.
        }
      }))
    }
    return entries.filter(entry => !empty.has(entry))
  }

  async function pruneEmptyTopics(scope, base, directory) {
    if (!topicDirectory(directory)) return
    let uri = base + '/' + directory, detached
    const move = (fromUri, toUri) => viking(scope.config, 'mv', { fromUri, toUri }, { timeoutMs: 5000 })
    try {
      while (uri !== base) {
        if (await hasTopicContents(scope.config, uri)) return
        const parent = uri.slice(0, uri.lastIndexOf('/'))
        // OV rm is recursive. Detach the candidate and check again so an
        // import arriving at its public address cannot be erased by that rm.
        detached = parent + '/.topic-cleanup-' + randomBytes(16).toString('hex')
        await move(uri, detached)
        let removed = false
        try {
          if (await hasTopicContents(scope.config, detached)) return
          await viking(scope.config, 'rm', { uri: detached, wait: false }, { timeoutMs: 5000 })
          removed = true
        } finally {
          if (!removed) {
            if (!await gone(scope, uri, { strict: true })) throw new Error('原目录已重新建好，无法原位恢复')
            await move(detached, uri)
          }
        }
        uri = parent
        detached = undefined
      }
    } catch (error) {
      console.warn(`空专题目录清理失败（${uri}${detached ? '，临时目录 ' + detached : ''}）：${error?.message ?? error}`)
    }
  }
  // A large original sent to object storage before the import: finished there now, and named by its address only.
  async function uploadedFile(scope, { upload }) {
    if (!objectStore) throw noObjectStore()
    const done = await objectStore.finishUpload(upload, uploadOwner(scope), 'import')
    const name = checkFileName(done.name)
    return { name, size: done.size, media: isMediaFile(name), archive: true, object: done }
  }
  // The project this one is filed under and where its content is, or null. `parentOf(project)` answers from the live
  // project list; a parent that cannot be placed (no client set) is reported by whoever asked.
  const parentOfScope = async scope => (parentOf && scope?.project?.parentId ? await parentOf(scope.project) : null) || null
  const parentRootOf = async scope => {
    try { const above = await parentOfScope(scope); return above ? projectContextRoot(above) : null } catch { return null }
  }
  /** A record as it stands now: still being processed (with the note people are told, in `locale`), or without the mark. */
  const stillProcessing = ({ processing: _processing, processingSince, processingTasks: _tasks, importId: _importId, note: _note, ...result }, locale) =>
    processingSince && now() - new Date(processingSince).getTime() < PROCESSING_MS ? { ...result, processing: true, note: processingNote(locale) } : result
  // An address the store will not answer: the entry was updated, renamed or removed elsewhere while a page still
  // showed the old one, or the address is a folder where a document was expected. Either way the listing that page
  // holds is out of date, and being told so is more use than a generic failure it cannot act on.
  const staleAddress = error => error?.message === 'RESOURCE_NOT_FOUND' || error?.code === 'OV_NOT_FOUND'
    || (error?.code === 'OV_HTTP_ERROR' && [400, 404].includes(error?.httpStatus))
  const moved = () => appError('NOTE_MOVED', 404)
  // Reading an entry the way the panel opens it: an address gone stale is said as one, like read() says it.
  const readCurrent = async (config, uri) => {
    try { return await readEntry(config, uri) } catch (error) { throw staleAddress(error) ? moved() : error }
  }
  const shared = async scope => promotions ? promotions.visibleFor(scope) : { tags: [], entries: [] }
  // With a requestId the same push is written once: a resend returns the first response.
  // A different payload is a new version of the same report and replaces the earlier document, unless that one is shared beyond the project.
  // strict: an unreachable store is an error rather than "still there".
  const gone = async (scope, uri, { strict = false } = {}) => {
    try { await viking(scope.config, 'ls', { uri, recursive: false, nodeLimit: 1 }); return false } catch (error) {
      if (error?.message === 'RESOURCE_NOT_FOUND') return true
      if (strict) throw error
      return false
    }
  }
  /** Approved shares into this space: a department's into its department space, the company's into a company-wide one. */
  const sharedInto = async (scope, companyWide) => {
    const department = scope.project.departmentId
    if (!promotions || (!department && !companyWide)) return []
    return (await promotions.list({ status: 'approved' })).filter(p => p.projectId !== scope.project.id
      && (department ? p.target === 'department' && p.departmentId === department : p.target === 'company'))
  }
  /** One entry's text (a long document is stored in parts, a shared file is one part) and its tags. */
  async function readEntry(config, uri) {
    let parts = [uri]
    if (!/\.md$/i.test(uri)) {
      const listed = await viking(config, 'ls', { uri, recursive: true, nodeLimit: 200 })
      parts = (Array.isArray(listed) ? listed : []).map(entry => ({ uri: String(entry.uri), isDir: Boolean(entry.isDir) }))
        .filter(entry => !entry.isDir && /\.md$/i.test(entry.uri) && !entry.uri.split('/').pop().startsWith('.'))
        .map(entry => entry.uri).sort((a, b) => a.localeCompare(b, 'zh-CN', { numeric: true }))
    }
    let content = '', truncated = false
    for (const part of parts) {
      const text = String(await viking(config, 'read', { uri: part, offset: 0, limit: -1 }) ?? '')
      if (content.length + text.length > 300_000) { truncated = true; break }
      content += (content ? '\n\n' : '') + text
    }
    const tags = await resourceTags(viking, config, uri).catch(() => [])
    return { tags, content, truncated }
  }
  // What changes an entry that is there already (its tags, its text, a new version in its place) reads first and writes
  // after: one at a time per entry, or the second puts back what the first had just changed. What such a change calls
  // itself (an import marking its own entry 待确认) goes straight through. Past `turnMs` a call
  // gives up and is told to try again: going ahead beside a slow one could remove what the other has just written.
  const turns = new Map(), holding = new AsyncLocalStorage()
  async function inTurn(uri, work) {
    const held = holding.getStore()
    if (held?.active && held.uri === uri) return work()
    const before = turns.get(uri)
    let release, timer
    const mine = new Promise(resolve => { release = resolve })
    const tail = before ? before.then(() => mine) : mine
    turns.set(uri, tail)
    // Gone only when everyone before has finished too: one who gave up waiting does not open the way past a slow one.
    void tail.then(() => { if (turns.get(uri) === tail) turns.delete(uri) })
    const turn = { uri, active: true }
    try {
      if (before) await Promise.race([before, new Promise((_, reject) => { timer = setTimeout(() => reject(appError('NOTE_BUSY', 409)), turnMs) })])
      return await holding.run(turn, work)
    } finally {
      clearTimeout(timer)
      turn.active = false
      release()
    }
  }
  async function projectNames({ project } = {}) {
    const entries = [...taxonomy.standard_names.entries]
    if (!project?.id) return entries
    const known = new Set(entries.flatMap(e => [e.name, ...(e.aliases ?? [])].map(n => e.kind + '=' + n.toLowerCase())))
    const add = (kind, value, aliases = []) => {
      const name = normalizeTagValue(value), key = kind + '=' + name.toLowerCase()
      if (!name || known.has(key)) return
      known.add(key)
      entries.push({ kind, name, ...(Array.isArray(aliases) && aliases.length ? { aliases } : {}) })
    }
    add('项目', project.name, project.aliases)
    add('客户', project.client)
    add('行业', industryName(project.industry))
    try {
      for (const line of await productLines(project.id)) {
        if (line.projectId === project.id && !line.deletedAt) add('产品', line.name)
      }
    } catch { /* A catalogue outage must not block an import. */ }
    try {
      for (const row of await imports?.results?.(project.id) ?? []) {
        for (const key of ['产品', '场景']) add(key, tagOf(row.tags, key))
      }
    } catch { /* Previously used names are optional. */ }
    return entries
  }

  async function editableTags(scope, uri, attrs) {
    const live = (attrs?.attrs?.tags ?? attrs?.result?.attrs?.tags ?? []).map(String)
    if (natureOf(live) || !imports?.results) return live
    // Unlike a display read, a failed lookup must not turn into a destructive partial replacement.
    const rows = await imports.results(scope.project.id)
    const local = scope.project.storageAlias ? rows.map(row => ({ ...row, uri: currentProjectUri(scope.project, row?.uri) })) : rows
    const saved = indexImportRecords(local).get(canonicalProjectUri(uri))?.tags ?? []
    const keys = new Set(live.map(t => t.split('=')[0].toLowerCase()))
    // Not the 状态: it may have been changed since, and the record does not know.
    return [...live, ...saved.filter(t => !keys.has(t.split('=')[0].toLowerCase()) && !t.startsWith('状态='))]
  }
  const recordIndex = async scope => indexImportRecords(imports?.results ? await imports.results(scope.project.id).catch(() => []) : [])
  const sharedBeyondProject = async (scope, uri) => promotions
    ? (await promotions.list({ projectId: scope.project.id })).some(p => ['pending', 'approved'].includes(p.status) && (p.uri === uri || isProjectUriWithin(p.uri, uri)))
    : false
  // The record of the push an entry came from: who pushed it, with which tags, and the id a new version is filed under.
  // A reclassification keeps a record of its own (classify:…), which is not the entry's.
  const importRecord = async (scope, uri) => {
    const records = imports?.results ? await imports.results(scope.project.id) : [], at = canonicalProjectUri(uri)
    // The latest is who is there now: an earlier record at the same address is of an entry deleted since.
    return records.findLast(result => result?.uri && result.requestId && !String(result.requestId).startsWith('classify:') && canonicalProjectUri(String(result.uri)) === at)
  }
  // Whether the store is still working on what a record's last write left with it. The mark alone only says the answer
  // went out early; where the record kept the store's task ids they are asked now, and a mark whose tasks have all
  // ended comes off here (a process that restarted, or lost the connection, never heard them end). Tasks still
  // running, a store that cannot be reached, or no ids to ask about: the mark stands, as it did before.
  // Answers { busy, released }: busy while the mark stands; released when this very call took it off. The record has
  // changed then (its address too, if the store ended under another name), so whoever asked stops there and has the
  // request made again instead of going on with what it read before.
  async function processingNow(scope, requestId, record) {
    if (!stillProcessing(record).processing) return { busy: false, released: false }
    if (!record.processingTasks?.length) return { busy: true, released: false }
    let error, uri
    for (const { id, entry } of record.processingTasks) {
      let task
      try { task = await viking(scope.config, 'task', { id }, { timeoutMs: 10_000 }) } catch (cause) {
        // Also a task the store says it does not know: it keeps an ended task for a day at least, so inside the half
        // hour a mark lasts "not found" more likely means the question went to another account or instance than that
        // the task ended. The mark stands and runs out as before.
        return { busy: true, released: false }
      }
      if (task?.status === 'completed') {
        if (entry && task.result?.root_uri && task.result.root_uri !== record.uri) uri = task.result.root_uri
      } else if (task?.status === 'failed' || task?.status === 'cancelled') {
        error ??= String(task.error || task.status).slice(0, 300)
      } else return { busy: true, released: false }
    }
    await imports.settle(scope.project.id, requestId, record.importId, error, uri)
    return { busy: false, released: true }
  }
  // Before an edit or a delete of an entry: refused while the store still works on it. Where asking the store took the
  // mark off just now, this call stops there too and the caller is told to reload: the entry may have another address
  // by now (the store's final name for it), and another write of the record may have come in while the store was
  // being asked. The next call finds the record without the mark and goes the way it always went.
  // `lockedKey`: the words of the refusal while the store still works on it (NOTE_LOCKED's own when left out).
  async function settledRecord(scope, record, lockedKey) {
    const { busy, released } = await processingNow(scope, record.requestId, record)
    if (busy) throw appError('NOTE_LOCKED', 409, null, lockedKey ? { key: lockedKey } : undefined)
    if (released) throw appError('NOTE_CHANGED', 409, null, { key: 'context.changed.settled' })
  }
  async function removeEarlier(scope, earlier) {
    try { await viking(scope.config, 'rm', { uri: earlier.uri, wait: false }) } catch (error) { if (error?.message !== 'RESOURCE_NOT_FOUND') throw error }
    const id = earlier.file?.id
    if (!id || !files?.remove) return
    const original = files.meta ? await files.meta(id) : await files.get(id)
    await removeOriginal(scope, original)
    await files.remove(id, scope.project.id)
  }
  // A last push whose result never came back is looked up before anything is written again.
  async function settle(scope, requestId, claim) {
    let present
    try { present = !await gone(scope, claim.result.uri, { strict: true }) } catch {
      throw appError('IMPORT_UNCONFIRMED', 503, { uri: claim.result.uri }, { key: 'context.unconfirmed.previous', uri: claim.result.uri })
    }
    if (!present) return null
    const { unconfirmed: _unconfirmed, ...result } = claim.result
    await imports.complete(scope.project.id, requestId, result)
    return { ...result, requestId, replayed: true }
  }
  // replaceShared (server callers only): a new version may replace a shared one; its shares are withdrawn and handed
  // back as `withdrawn`, for the caller to ask again for the new version.
  async function importOnce(scope, validated, { replaceShared = false, returnWhenStored = false, skipFactCheck = false } = {}) {
    if (!imports) throw appError('CONTEXT_DEDUPE_UNAVAILABLE', 503)
    const { requestId } = validated, projectId = scope.project.id, fingerprint = importFingerprint(validated), locale = scopeLocale(scope)
    const claim = await imports.claim(projectId, requestId, fingerprint)
    // Whether the record is this push's: a fresh claim, or a finished record it took over. Only then is it this push's
    // to give up or to complete. (Two new versions can both read the same finished record and only one takes it over;
    // the other used to give up the winner's record as if it were its own.)
    let held = claim.state === 'claimed'
    // Without a requestId of the caller's own the words say "push again", with one "with the same requestId".
    const auto = Boolean(validated.autoRequestId)
    const inProgress = (key = auto ? 'context.inProgress.sameContent' : undefined) => appError('IMPORT_IN_PROGRESS', 409, null, key ? { key } : undefined)
    // The title and the start of the text stay on the record for the trail of replaced versions; an answer does not carry them.
    const answered = ({ title: _title, excerpt: _excerpt, ...result }) => result
    if (claim.state === 'pending') throw inProgress()
    // reuseFileId: the original this very push kept the last time, when that write's answer never came back. Only that
    // push may name it again (writeImport); it is not this write's to take away should this write fail too.
    let earlier = null, withdrawn = [], beforeStore, reuseFileId = null
    if (claim.state === 'done') {
      const uri = claim.result?.uri
      // Internal callers started naming a nature after these records were made. A retry of
      // an untagged version still uses its old fingerprint, including an unconfirmed write.
      const same = claim.fingerprint === fingerprint || (validated.nature && !natureOf(claim.result?.tags)
        && claim.fingerprint === importFingerprint({ ...validated, nature: undefined }))
      if (same && uri && claim.result.unconfirmed) {
        const settled = await settle(scope, requestId, claim)
        if (settled) return answered(settled)
        // Not there after all, so it is written again. A file sent to object storage beforehand is named by its
        // ticket, and the original the last write kept for it is used again (other files are kept anew, as before).
        if (validated.file?.upload) reuseFileId = claim.result.file?.id ?? null
      } else if (same && !(uri && await gone(scope, uri))) return { ...answered(stillProcessing(claim.result, locale)), requestId, replayed: true }
      if (!same && uri) {
        // The store is still working on the last version: removing it now would pull the entry from under that work.
        // What this one question to the store says is what counts for this push (the mark is not judged again by the
        // clock afterwards). Where the question took the mark off, the push does not go on either: between that and
        // removing the earlier version another push could come in, which the mark used to keep out. It is told to
        // push once more; that push finds the record without the mark and goes the way it always went.
        const { busy, released } = await processingNow(scope, requestId, claim.result)
        if (busy) throw inProgress(auto ? 'context.inProgress.indexing' : 'context.inProgress.indexingRequestId')
        if (released) throw inProgress(auto ? 'context.inProgress.settled' : 'context.inProgress.settledRequestId')
        if (!replaceShared && await sharedBeyondProject(scope, uri)) throw appError('REQUEST_ID_SHARED', 409)
        earlier = claim.result
      }
      // Runs inside writeImport, after the new version has passed the fact check: a version sent back as contradicting
      // the project must not cost the person the one it was meant to replace.
      beforeStore = async () => {
        if (earlier) {
          // The note kept with a share is in the language of whoever caused it.
          if (replaceShared) withdrawn = await promotions?.withdraw(scope, uri, t(locale, 'context.share.newVersion')) ?? []
          // Its open conflicts go with it (the new version is checked afresh), and what it said is kept before it is
          // removed. Neither may stop the replacement itself. (The alert's title is a key: alerts.mjs says it in the channel's language.)
          await factConflicts?.withdraw(scope, uri).catch(error => factConflicts.reportFailure(error, 'context.alert.oldConflicts'))
          await imports.recordVersion?.({ projectId, requestId, uri, title: earlier.title ?? '', excerpt: earlier.excerpt ?? '', tags: earlier.tags ?? [], byId: earlier.by ?? null,
            writtenAt: new Date(claim.updatedAt), replacedById: scope.principal?.kind === 'user' ? scope.principal.id : null, replacedAt: new Date(now()) })
            .catch(error => console.error(`Replaced version not kept (${requestId}): ${error?.message ?? error}`))
          // The earlier version goes first, so it neither blocks the new file name nor shows up as a conflict with it.
          // If removing it fails the record stays as it was and the push can simply be retried.
          await removeEarlier(scope, earlier)
        }
        if (!await imports.takeover(projectId, requestId, claim, fingerprint)) throw inProgress()
        held = true
      }
    }
    let result
    const write = () => writeImport(scope, validated, { early: returnWhenStored, skipFactCheck, replacingUri: earlier?.uri, beforeStore, reuseFileId })
    // Somebody may be changing the version this one replaces: that is let finish, and if it changed the record since it
    // was read above, the push stops here, before anything is removed.
    const replace = () => inTurn(currentProjectUri(scope.project, canonicalProjectUri(String(earlier.uri))), async () => {
      const now = await imports.claim(projectId, requestId, fingerprint)
      if (now.state !== 'done' || now.fingerprint !== claim.fingerprint || +new Date(now.updatedAt) !== +new Date(claim.updatedAt)) { if (now.state === 'claimed') held = true; throw inProgress() }
      return write()
    })
    try { result = await (earlier ? replace() : write()) } catch (error) {
      // Only a record this push holds is its to change: one it had not taken over (sent back before that, or taken by
      // another push meanwhile) still stands for the earlier version, or for whoever holds it now.
      // An unconfirmed write keeps its record, so the next push checks for the entry instead of writing a second copy.
      if (held && error?.unconfirmed) await imports.complete(projectId, requestId, { ...error.unconfirmed, unconfirmed: true }).catch(() => {})
      // Written again over an unconfirmed one and failed: the record goes back to what it was. That first write may
      // still turn up, and the original it kept stays named by the record, for the next push to check or use again.
      else if (held && reuseFileId) await imports.complete(projectId, requestId, claim.result).catch(() => {})
      else if (held) await imports.release(projectId, requestId).catch(() => {})
      throw error
    }
    const response = { ...result, ...(earlier?.uri ? { replaced: earlier.uri } : {}) }
    // Who pushed it stays with the record: that person may classify, share and delete it later.
    const { note: _note, ...kept } = response
    // importId names this one write: what the store reports later about it must not land on a later write of the record.
    const importId = result.processing ? randomBytes(8).toString('hex') : null
    // What the entry was called and how it began: all that is kept of it if a later version replaces it. A file without
    // text of the caller's own leaves the excerpt empty.
    const excerpt = [...String(validated.content ?? '').replace(/^#\s+[^\n]+\n+/u, '')].slice(0, 300).join('')
    const mark = importId ? { processingSince: new Date(now()).toISOString(), importId } : {}
    if (result.processingTasks?.length) mark.processingTasks = result.processingTasks
    await imports.complete(projectId, requestId, { ...kept, title: validated.title, excerpt, ...mark, ...(scope.principal?.kind === 'user' ? { by: scope.principal.id } : {}) })
    // When the store is done the mark comes off. Not hearing how it ended (connection lost, this process stopped) leaves
    // the mark on the record: the next push, edit or delete asks the store about the tasks kept with it (processingNow),
    // and without task ids it runs out as before. A new version is never let in on a guess.
    result.settled?.then(end => end.error && !end.known ? null : imports.settle?.(projectId, requestId, importId, end.error, end.uri))
      .catch(error => console.error(`Import record not settled (${requestId}): ${error?.message ?? error}`))
    return { ...response, requestId, replayed: false, ...(withdrawn.length ? { withdrawn } : {}) }
  }
  async function writeImport(scope, { title, content: text, summary, file: requested, type, kind: rawKind, author, values: supplied, confirmConflicts, directory, nature }, { early = false, skipFactCheck = false, replacingUri = '', beforeStore, reuseFileId = null } = {}) {
      if (requested && !files) throw appError('FILE_STORAGE_UNAVAILABLE', 503)
      // What this import writes into the entry of its own is in the language of whoever stores it (entryLocale).
      const locale = entryLocale(scope, [title, text, summary, requested?.name].filter(Boolean).join('\n'))
      const archiveEnabled = Boolean((objectStore || fileStore?.available?.()) && parseMaxBytes > 0)
      const file = requested?.upload ? await uploadedFile(scope, requested) : requested ? await resolveFile(fetchFile, requested, { parseMaxBytes: archiveEnabled ? parseMaxBytes : 0, locale }) : undefined
      // Addresses claimed for an early answer (below); given back here unless the background work takes them along.
      const claims = []
      const unclaim = () => Promise.all(claims.map(id => imports.release(scope.project.id, id).catch(() => {})))
      let handedOver = false
      const system = scope.principal?.kind === 'system'
      const source = system ? scope.principal.name : author
      // The kept original of a large file, until the entry naming it is in: taken away again if the import fails, and
      // only one this import itself recorded.
      let archived = null, stored
      try {
      // One sent to object storage beforehand is recorded first of all, before anything else is looked at or replaced:
      // its ticket names one original for one entry, and the record is what makes it this import's. Handed in again,
      // the record is there already and belongs to the entry that named it first (finishing the upload again answers
      // the same): refused, and nothing of that entry's is touched, neither now nor if this import fails. Only the push
      // whose last answer never came back names it again (reuseFileId); it stays with that push's record whatever
      // becomes of this write, so it is not this write's to remove either.
      if (file?.object) {
        stored = await files.save({ id: file.object.id, projectId: scope.project.id, name: file.name, mime: fileMime(file.name), size: file.size, createdBy: source, storage: 's3', filePath: file.object.address })
        const again = stored.id === reuseFileId
        if (stored.existed && !again) throw appError('UPLOAD_USED', 409)
        if (!again) archived = { id: stored.id, remove: () => objectStore.remove(file.object.address) }
      }
      // A code of its own: the command line, given audio, video or a picture without words, says what it is and asks again.
      if (file?.media && !file.archive && !text && !summary) throw appError('CONTEXT_MEDIA_NEEDS_TEXT', 400)
      // Their own text wins; otherwise a document is converted to text.
      const content = text ?? (file?.archive ? summary ?? '' : file?.media ? summary : await fileMarkdown(parseFile, file, locale))
      const kind = canonicalKind(rawKind), hint = kindHint(rawKind, locale)
      const values = new Map(supplied)
      let status = values.get('状态') ?? '有效'
      if (values.has('产品') || values.has('场景')) {
        const entries = await projectNames(scope)
        for (const key of ['产品', '场景']) {
          if (!values.has(key)) continue
          const raw = values.get(key)
          values.set(key, standardName(entries, key, raw) ?? raw)
        }
      }
      // People's notes go to 沉淀/, filed by kind and domain when known; a system writes into its own 系统/<系统名>/
      // unless it names the folder itself (11-18: the caller decides where its content belongs in the project).
      const root = projectContextRoot(scope.project), parent = system ? (directory ? `${root}/${directory}` : `${root}/系统/${segment(scope.principal.name, 'system')}`) : `${root}/沉淀${directory ? `/${directory}` : ''}`
      const date = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10)
      // Whether what this entry states contradicts what the project holds (fact-conflicts.mjs). Where the check decides
      // (`on` for this project, and a write it applies to), one that does is sent back unless the caller insists; one
      // that insists, or comes from a system, goes in as 待确认 unless it named its own state. Where it only records,
      // nothing is asked before the write: the check follows it (withConflicts below).
      const factMode = !skipFactCheck && factConflicts?.available ? factConflicts.modeFor(scope.project) : 'off'
      const stated = { title, body: content, author, type, kind, status, media: Boolean(file?.media || file?.archive), root, stored: date }
      const checked = factMode === 'on' ? await factConflicts.check(scope, { ...stated, replacingUri }) : null
      const enforced = Boolean(checked?.available), disputed = Boolean(checked?.conflicts.length)
      if (enforced && disputed && confirmConflicts !== true && !system) throw appError('CONTEXT_CONFLICT', 409, null, factConflicts.rejection(checked))
      if (enforced && disputed && !values.has('状态')) status = '待确认'
      // From here on the write goes ahead: an earlier version under the same requestId is removed now, not before.
      await beforeStore?.()
      const declared = values.get('性质')
      const generated = !nature && !system && !declared && text === undefined && await programGenerated(file)
      const { nature: entryNature, natureReason } = classifyNature({ override: nature, declared, system, file, kind, customBody: text !== undefined, generated, locale })
      const tags = [
        ['type', type], ...(kind ? [['kind', kind]] : []),
        ['项目', scope.project.name], ...(scope.project.client ? [['客户', scope.project.client]] : []),
        ...(scope.project.departmentId ? [['部门', scope.project.name]] : []),
        ...(scope.project.industry ? [['行业', industryName(scope.project.industry)]] : []),
        ...['产品', '场景', '日期'].filter(key => values.has(key)).map(key => [key, values.get(key)]),
        ['性质', entryNature], ['来源人', source], ['范围', '项目'], ['状态', status],
      ].map(([key, value]) => `${key}=${normalizeTagValue(value)}`)
      // The older check, by how alike the titles are. It stays wherever the fact check does not decide: switched off,
      // not a write it applies to, or only recording.
      let conflicts = []
      if (!enforced && (type === '决策' || type === '规范') && status !== '已过期') {
        const filters = tags.filter(value => ['type', 'kind', '产品', '场景'].includes(value.split('=')[0])).map(tag)
        const found = await viking(scope.config, 'find', { query: title, targetUri: root, limit: 5, filter: and([...filters, notExcluded]) }, { timeoutMs: 30_000 })
        conflicts = results(found).filter(item => isProjectUriWithin(item.uri, root) && Number(item.score) >= 0.75)
          .map(item => ({ uri: item.uri, score: Number(item.score), abstract: String(item.abstract ?? '') }))
        if (conflicts.length && confirmConflicts !== true) throw appError('CONTEXT_CONFLICT', 409, null, { key: 'context.conflict.similar', candidates: conflicts })
      }
      const fileName = `${date}_${title.replace(/[\\/:*?"<>|\u0000-\u001f\u007f-\u009f]/g, '-')}.md`
      // Keep the original: media as-is in OpenViking next to the entry, documents in Dazi's own file store.
      // early: the answer goes out once the entry can be read back in full; the store's remaining work (minutes of
      // folder summaries) is followed in the background. Only for a new address: where one exists already the store
      // picks another name at the end of its task, so that one is waited for as before.
      // Two notes of one name pushed at the same moment would both find the address free and could each take the
      // other's text for their own. So the address is also claimed in the import records (which every server shares):
      // only the one that gets the claim answers early, the other waits for the name the store gives it in the end.
      const fresh = async uri => {
        if (!early || !imports || !await gone(scope, uri, { strict: true }).catch(() => false)) return false
        const id = addressClaim(uri)
        if ((await imports.claim(scope.project.id, id, '0'.repeat(64))).state !== 'claimed') return false
        claims.push(id)
        return true
      }
      const pending = [], processingTasks = []
      const track = (write, entry) => {
        if (!write.settled) return
        pending.push(write.settled)
        if (write.task_id) processingTasks.push({ id: write.task_id, entry })
      }
      // One sent to object storage beforehand was recorded at the start.
      if (file && !file.object) {
        const mime = fileMime(file.name), record = { projectId: scope.project.id, name: file.name, mime, size: file.size, createdBy: source }
        if (file.archive && objectStore) {
          // It came through Dazi (an older Skill, or an address Dazi fetched): passed on to object storage, so nothing
          // of it stays on this machine's disk.
          if (!file.path) throw appError('FILE_STORAGE_UNAVAILABLE', 503)
          const address = await objectStore.uploadFile(file.path, { projectId: scope.project.id, size: file.size, name: file.name })
          archived = { remove: () => objectStore.remove(address) }
          stored = await files.save({ ...record, storage: 's3', filePath: address })
          archived.id = stored.id
        } else if (file.archive) {
          if (!fileStore?.adopt || !file.path) throw appError('FILE_STORAGE_UNAVAILABLE', 503)
          const archivedPath = await fileStore.adopt(file.path, { enqueue: false })
          archived = { remove: () => fileStore.remove(archivedPath) }
          stored = await files.save({ ...record, storage: 'fs', filePath: archivedPath })
          archived.id = stored.id
          fileStore.mirror?.(archivedPath)
        // Documents never go to OpenViking: it would parse them again (a vision call per picture in a deck); Dazi already has the text.
        } else if (file.media) {
          if (!addRawFile) throw appError('FILE_STORAGE_UNAVAILABLE', 503)
          const blob = file.path ? await openAsBlob(file.path, { type: mime }) : new Blob([file.buffer], { type: mime })
          // Answering early needs an address no other upload can have, hence the random part of the name.
          const dot = file.name.lastIndexOf('.'), rawName = early ? `${date}_${file.name.slice(0, dot)}-${randomBytes(4).toString('hex')}${file.name.slice(dot)}` : `${date}_${file.name}`
          const saved = await addRawFile(scope.config, { blob, fileName: rawName, parent: `${parent}/原文件`, tags }, ...(early ? [{ returnWhenStored: true }] : []))
          track(saved, false)
          stored = await files.save({ ...record, storage: 'ov', ovUri: saved.fileUri })
        } else stored = await files.save({ ...record, storage: 'db', data: file.buffer })
      }
      // The line about the original, and an archived file's details, are written in `locale`; what is markup stays here.
      const origin = file && `> ${t(locale, 'context.entry.original', { file: file.url ? `[${file.name}](${file.url})` : file.name, size: sizeText(file.size), id: `\`${stored.id}\``, command: `\`dazi.py download ${stored.id}\`` })}\n\n`
      const archiveNote = file?.archive ? t(locale, 'context.entry.archiveNote', { max: mbText(parseMaxBytes) }) : ''
      const archiveType = file?.archive ? t(locale, ['.mp4', '.mov', '.mkv', '.webm', '.avi'].includes(extOf(file.name)) ? 'context.entry.type.video' : ['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.flac', '.opus'].includes(extOf(file.name)) ? 'context.entry.type.audio' : ['.png', '.jpg', '.jpeg', '.gif', '.webp'].includes(extOf(file.name)) ? 'context.entry.type.image' : 'context.entry.type.document') : ''
      const archiveDetails = file?.archive ? [archiveNote, ...[
        t(locale, 'context.entry.fileName', { name: file.name }),
        t(locale, 'context.entry.fileType', { type: archiveType, ext: extOf(file.name) || t(locale, 'context.entry.noExtension') }),
        t(locale, 'context.entry.fileSize', { size: sizeText(file.size) }),
        t(locale, 'context.entry.uploader', { name: source }),
        t(locale, 'context.entry.storedOn', { date }),
      ].map(line => `- ${line}`)].join('\n') : ''
      const body = file?.archive ? `# ${title}\n\n${origin}${content ? `${content}\n\n` : ''}${archiveDetails}` : file ? `# ${title}\n\n${origin}${content}` : content.startsWith('# ') ? content : `# ${title}\n\n${content}`
      const response = uri => ({ uri, parent, tags, status: 'ok', conflicts, natureReason, ...(hint ? { kindHint: hint } : {}),
        ...(file ? { file: { id: stored.id, name: file.name, size: file.size, storage: stored.storage }, sourceFile: file.name } : {}), ...(file?.url ? { sourceUrl: file.url } : {}), ...(file?.archive ? { parsed: false, note: archiveNote } : {}) })
      // Once the entry is in, what the check found is kept as conflicts and goes back to the caller in place of the older
      // list. The entry stays written whatever happens here; `factCheck: 'skipped'` says the check or its record did
      // not get done. Where the check only records it starts now, nobody waits for it, and the answer is today's.
      const withConflicts = async (saved, settled) => {
        if (factMode === 'record') { factConflicts.shadow(scope, stated, saved.uri); return saved }
        const kept = disputed ? await factConflicts.record(scope, checked, { title, author }, saved.uri, 'open') : []
        if (enforced && kept) saved.conflicts = kept
        if (enforced && checked.replaced?.length) await factConflicts.recordReplaced(scope, checked, { title, author }, saved.uri)
        if (enforced && (checked.skipped || !kept)) saved.factCheck = 'skipped'
        // A check that could not be made in time is made again once the entry is in, with nobody waiting for it.
        if (enforced && checked.skipped) factConflicts.recheck(scope, stated, saved.uri, { keepStatus: values.has('状态'), settled })
        return saved
      }
      let result
      // "It can be read" is checked against the text itself: its last words are there and nearly all of its length,
      // so neither someone else's note at this address nor a long one still arriving part by part passes.
      const squash = text => String(text ?? '').replace(/\s+/g, ''), want = squash(body)
      const readBack = await fresh(`${parent}/${fileName.replace(/\.md$/, '')}`) && want.length >= 20 && want.length <= 250_000
        ? async submitted => { const got = squash((await readEntry(scope.config, submitted.root_uri)).content); return got.length >= want.length * 0.9 && got.includes(want.slice(-40)) }
        : undefined
      try { result = await addMarkdown(scope.config, { content: body, fileName, parent, tags, parseMode: KEEP_WHOLE }, ...(readBack ? [{ stored: readBack }] : [])) } catch (error) {
        if (!UNCONFIRMED.includes(error?.code)) throw error
        // The entry may well be there: say so instead of a plain failure, and keep what the answer would have been.
        const uri = error.rootUri
        // Still processing, or the connection lost; with the address it most likely has where the store gave one.
        const key = error.code === 'OV_IMPORT_TIMEOUT' ? (uri ? 'context.unconfirmed.timeoutAt' : 'context.unconfirmed.timeout') : uri ? 'context.unconfirmed.lostAt' : undefined
        throw appError('IMPORT_UNCONFIRMED', 503, uri ? { uri } : null, { ...(key ? { key } : {}), uri, unconfirmed: uri ? response(uri) : null })
      }
      // From here the entry exists and names the archived original: whatever fails next, the original stays.
      archived = null
      track(result, true)
      if (!pending.length) return withConflicts(response(result.root_uri))
      handedOver = true
      // `settled` is not part of the answer (not enumerable): importOnce uses it to take the mark off the record.
      // It ends with what went wrong, if anything, and whether that is known for certain.
      const settled = Promise.allSettled(pending).then(async parts => {
        await unclaim()
        // One part whose end is not known (connection lost) leaves the whole outcome unknown, whatever is known about
        // the others: the mark and its task ids stay, to be asked about later.
        const failures = parts.filter(part => part.status === 'rejected').map(part => part.reason)
        const lost = failures.find(reason => UNCONFIRMED.includes(reason?.code))
        if (lost) return { error: String(lost.message ?? lost), known: false }
        // Should the store have put the note under another name after all, that name is the one to keep, also when
        // something else of this import (its original file) failed.
        const final = result.settled && parts.at(-1).value?.root_uri
        return { ...(failures.length ? { error: String(failures[0].message ?? failures[0]), known: true } : {}), ...(final && final !== result.root_uri ? { uri: final } : {}) }
      })
      return Object.defineProperties(await withConflicts({ ...response(result.root_uri), processing: true, note: processingNote(scopeLocale(scope)) }, settled), {
        settled: { value: settled },
        // Without an id for every pending write the caller cannot confirm the whole import.
        processingTasks: { value: processingTasks.length === pending.length ? processingTasks : [] },
      })
      } catch (error) {
        const unconfirmed = UNCONFIRMED.includes(error?.code) || error?.code === 'IMPORT_UNCONFIRMED'
        if (archived && !unconfirmed) {
          await archived.remove().catch(cleanupError => console.error(`Archived file cleanup failed: ${cleanupError?.message ?? cleanupError}`))
          if (archived.id) await files.remove(archived.id, scope.project.id).catch(cleanupError => console.error(`Archived file record cleanup failed: ${cleanupError?.message ?? cleanupError}`))
        }
        throw error
      } finally {
        if (!handedOver) await unclaim()
        if (file?.dir) await rm(file.dir, { recursive: true, force: true })
      }
  }
  // OV media lives beside the entry, one folder per original. Database, disk and OSS
  // originals keep their stable file id and need no filesystem move.
  async function originalMove(scope, record, from, parent) {
    if (record?.file?.storage !== 'ov') return null
    const oldParent = from.slice(0, from.lastIndexOf('/'))
    if (oldParent === parent) return null
    if (!storageReferences) throw appError('NOTE_MOVE_UNAVAILABLE', 503)
    const original = await files.meta(record.file.id)
    if (!original?.ovUri || original.projectId !== scope.project.id) throw appError('NOTE_ORIGINAL_MISSING', 409)
    const uri = canonicalProjectUri(original.ovUri)
    const prefix = oldParent + '/原文件/'
    const parts = uri.slice(prefix.length).split('/')
    if (!uri.startsWith(prefix) || parts.length !== 2) throw appError('NOTE_ORIGINAL_MISMATCH', 409)
    return { from: prefix + parts[0], to: parent + '/原文件/' + parts[0] }
  }

  // Each successful step has an inverse. A failure while filing references leaves
  // the entry and its original at their previous addresses and with the same import id.
  async function relocateNote(scope, record, { from, to, parent, title }, original) {
    const projectId = scope.project.id
    const paths = [{ from, to }, ...(original ? [original] : [])]
    const undo = []
    const relocate = async (fromUri, toUri) => {
      try { await viking(scope.config, 'mv', { fromUri, toUri }, { timeoutMs: 300_000 }) }
      catch (error) {
        if (!error.retryable) throw error
        // A lost response can follow a successful move. Inspect both addresses before
        // deciding whether to file the new references or restore the old ones.
        const [sourceMissing, targetMissing] = await Promise.all([gone(scope, fromUri, { strict: true }), gone(scope, toUri, { strict: true })])
        if (!sourceMissing || targetMissing) throw error
      }
    }
    const rewrite = (from, to) => storageReferences.rewrite({ projectId, from, to })
    let previous
    try {
      // A retry with the same request id must see an in-progress import until its new
      // address is filed. Otherwise it could recreate the entry just removed by mv.
      if (record) {
        const key = record.requestId
        const claim = await imports.claim(projectId, key, '0'.repeat(64))
        if (claim.state === 'claimed') await imports.release(projectId, key)
        if (claim.state !== 'done' || claim.result?.uri !== record.uri ||
          !await imports.takeover(projectId, key, claim, claim.fingerprint)) throw appError('NOTE_CHANGED', 409)
        previous = claim.result
        undo.push(() => imports.complete(projectId, key, previous))
        if (stillProcessing(previous).processing) throw appError('OV_PROCESSING', 409)
      }
      for (const path of paths) {
        await relocate(path.from, path.to)
        undo.push(() => relocate(path.to, path.from))
      }
      if (storageReferences) for (const path of paths) {
        await rewrite(path.from, path.to)
        undo.push(() => rewrite(path.to, path.from))
      }
      if (record) await imports.complete(projectId, record.requestId, { ...previous, uri: to, title, parent })
      await factConflicts?.moved(scope, { from, uri: to, title })
    } catch (error) {
      for (const restore of undo.reverse()) await restore()
      throw error
    }
  }

  // Which entries are part of an open conflict, for the lists that show them. Only while the check decides writes; if the
  // conflicts cannot be read, the list goes out without the marks rather than not at all.
  const conflictMarks = async scope => {
    if (factConflicts?.modeFor(scope.project) !== 'on') return () => ({})
    const [disputeOf, supersededOf] = await Promise.all([
      factConflicts.disputes(scope.project.id).catch(() => null),
      factConflicts.superseded(scope.project.id).catch(() => null),
    ])
    return uri => {
      const dispute = disputeOf?.(uri), superseded = supersededOf?.(uri)
      return { ...(dispute ? { dispute } : {}), ...(superseded ? { superseded } : {}) }
    }
  }
  const context = {
    capabilities: async scope => ({ ...await plugins.capabilities(scope, { root: projectContextRoot(scope.project), company: COMPANY_ROOT, types: taxonomy.types, tagKeys: taxonomy.tags }), ...(factConflicts ? { factCheck: { mode: factConflicts.modeFor(scope.project) } } : {}) }),
    callTool: (scope, pluginId, toolName, input) => plugins.call(scope, pluginId, toolName, input, context),
    async taxonomy(scope) {
      const enabled = topicDirsEnabled(scope?.project)
      let topicDirs = []
      if (enabled) {
        const base = projectContextRoot(scope.project) + '/沉淀'
        try {
          const entries = await viking(scope.config, 'ls', { uri: base, recursive: false, nodeLimit: 500 })
          const visible = await withoutEmptyTopics(scope.config, entries, base)
          topicDirs = topicEntries(visible, base).map(e => canonicalProjectUri(e.uri).split('/').pop()).sort((a, b) => a.localeCompare(b, 'zh-CN'))
        } catch (error) { if (error?.message !== 'RESOURCE_NOT_FOUND') throw error }
      }
      return { types: taxonomy.types, kinds: taxonomy.kinds, tagKeys: taxonomy.tags, standardNames: { ...taxonomy.standard_names, entries: await projectNames(scope) },
        directories: { ...taxonomy.directories, topicDirsEnabled: enabled, topicDirs } }
    },
    resolve: async (scope, { text } = {}) => resolveStandardNames(text, await projectNames(scope)),
    async import(scope, input = {}, upload, options = {}) {
      if (!addMarkdown) throw appError('CONTEXT_IMPORT_UNAVAILABLE', 503)
      // Whatever route it came by: a parent project read through a child project is never written to.
      if (scope.principal?.inherited) throw appError('PROJECT_READ_ONLY_INHERITED', 403)
      if (input?.requestId === BRIEF_REQUEST && !options.brief) throw appError('BRIEF_OWNER_ONLY', 403)
      const validated = validateImport(input, upload, { system: scope.principal?.kind === 'system', project: scope.project })
      if (options.nature !== undefined) {
        if (!NATURES.includes(options.nature)) throw appError('NOTE_NATURE', 400)
        if (scope.principal?.kind !== 'system') validated.nature = options.nature
      }
      // A file sent to object storage first goes by the name it was sent under, as one sent with the import itself does:
      // the same file pushed again the other way (the Skill falls back to sending it along) is the same push, answered
      // from its record, not a second entry. A ticket that is not the caller's keeps no name; import refuses it anyway.
      const sent = validated.file?.upload && objectStore && scope.principal?.id ? objectStore.uploadInfo(validated.file.upload, uploadOwner(scope)) : null
      if (sent) validated.file = { ...validated.file, name: sent.name }
      // Without a requestId the same content is still written once: a push repeated after a dropped connection finds the first.
      // A file behind a URL may change while its address does not, so it keeps the old behaviour.
      if (!validated.requestId && imports && !validated.file?.url) Object.assign(validated, { requestId: `auto-${importFingerprint(validated).slice(0, 48)}`, autoRequestId: true })
      const result = validated.requestId ? await importOnce(scope, validated, options) : await writeImport(scope, validated, options)
      // Answered from the record of an earlier push that kept another original: the upload this ticket names will never
      // be put together for anything, so it is called off here rather than left in the bucket. A client that does not
      // call it off itself (a Skill from before 1.31.8, a script of someone's own) would otherwise leave a whole file's
      // parts there with every push. The record's own upload was put together long ago, and is not touched.
      if (sent && result?.replayed && result.file?.id !== sent.id) await objectStore.abortUpload(validated.file.upload, uploadOwner(scope), 'import').catch(() => {})
      return result
    },
    /** What is known of a pushed file without reading it (name, size, where it is kept), only within the caller's project. */
    async fileInfo(scope, id) {
      const row = files && /^[0-9a-f]{32}$/.test(String(id)) ? await (files.meta ? files.meta(String(id)) : files.get(String(id))) : null
      if (!row || row.projectId !== scope.project.id) throw appError('CONTEXT_FILE_NOT_FOUND', 404)
      return { name: row.name, mime: row.mime, size: Number(row.size), storage: row.storage }
    },
    /** The original of a pushed file, only within the caller's project. */
    async file(scope, id) {
      const row = files && /^[0-9a-f]{32}$/.test(String(id)) ? await (files.meta ? files.meta(String(id)) : files.get(String(id))) : null
      if (!row || row.projectId !== scope.project.id) throw appError('CONTEXT_FILE_NOT_FOUND', 404)
      if (row.storage === 'db') {
        const full = await files.get(String(id))
        return { name: full.name, mime: full.mime, size: full.size, buffer: full.data }
      }
      if (row.storage === 'fs') {
        if (!fileStore) throw appError('FILE_STORAGE_UNAVAILABLE', 503)
        const stored = await fileStore.open(row.filePath)
        return { name: row.name, mime: row.mime, size: stored.size, path: stored.path }
      }
      // In object storage the file is fetched from there, on an address signed for this one request (sendStoredFile).
      if (row.storage === 's3') {
        if (!objectStore) throw appError('FILE_STORAGE_UNAVAILABLE', 503)
        return { name: row.name, mime: row.mime, size: row.size, object: { url: options => objectStore.downloadUrl(row.filePath, options) } }
      }
      if (!downloadRaw) throw appError('FILE_STORAGE_UNAVAILABLE', 503)
      return { name: row.name, mime: row.mime, size: row.size, body: (await downloadRaw(scope.config, row.ovUri)).body }
    },
    /** `tools: false` leaves out the tools an Agent might use next: a person searching from the panel has no use for them. */
    /** `parent: false` (or '0') keeps to this project: by default a project filed under a parent searches the parent too. */
    async search(scope, { query, tags, limit, company = true, tools = true, parent = true, attrs = true } = {}) {
      const text = String(query ?? '').trim()
      if (!text || text.length > 2000) throw invalid('context.invalid.query')
      const size = boundedLimit(limit, 10, 50)
      // A malformed filter is refused with its own words (parseTagFilter).
      const { filter } = parseTagFilter(Array.isArray(tags) ? tags.join(',') : tags)
      const root = projectContextRoot(scope.project), locale = scopeLocale(scope)
      // `origin` is what clients tell results apart by (the panel, the Skill's instructions): its values stay as they
      // are. What is said about a search that failed (`failed`) is in the reader's language.
      const searches = [{ origin: '本项目', failed: 'context.search.failed.project', targetUri: root, filter: and([...(filter ? [filter] : []), notExcluded]) }]
      if (company !== false && company !== 'false') searches.push({ origin: '公司通用', failed: 'context.search.failed.company', targetUri: COMPANY_ROOT, filter: and([tag('范围=公司'), ...(filter ? [filter] : []), notExcluded]) })
      const promoted = await shared(scope).catch(() => ({ tags: [], entries: [] }))
      if (promoted.tags.length) searches.push({ origin: '分享给你', failed: 'context.search.failed.shared', targetUri: RESOURCES, filter: and([{ op: 'must', field: 'search_tags', conds: promoted.tags.map(t => t.toLowerCase()) }, ...(filter ? [filter] : []), notExcluded]) })
      const sharedWith = uri => promoted.entries.find(entry => isProjectUriWithin(uri, entry.uri))
      const warnings = []
      // One more search, of the parent project's tree, run alongside the others. It can only add results: when the
      // parent cannot be looked up, placed or searched, this project's results go out as they are, with a line saying
      // the parent was not searched. A parent project has no parent, so nothing of a child is ever searched from it.
      let above = null, parentRoot = null
      if (![false, 'false', 0, '0'].includes(parent)) {
        try {
          above = await parentOfScope(scope)
          if (above) parentRoot = projectContextRoot(above)
        } catch { warnings.push(above ? t(locale, 'context.search.parentUnplaced', { name: above.name }) : t(locale, 'context.search.parentUnknown')); parentRoot = null }
      }
      const from = parentRoot ? { kind: 'parent', projectId: above.id, name: above.name } : null
      if (parentRoot) searches.push({ origin: `来自上级项目「${above.name}」`, from, targetUri: parentRoot, filter: and([...(filter ? [filter] : []), notExcluded]) })
      let failed = 0
      const found = await Promise.all(searches.map(async s => {
        try { return results(await viking(scope.config, 'find', { query: text, targetUri: s.targetUri, limit: Math.min(size * 3, 50), filter: s.filter }, { timeoutMs: 30_000 })).map(item => ({ ...item, origin: s.origin, ...(s.from ? { from: s.from } : {}) })) }
        catch { failed += 1; warnings.push(s.from ? t(locale, 'context.search.parentFailed', { name: s.from.name }) : t(locale, s.failed)); return [] }
      }))
      if (failed === searches.length) throw appError('CONTEXT_SEARCH_UNAVAILABLE', 503, null, { warnings })
      const unseen = await hiddenAmong(found.flat().map(item => String(item.uri)))
      const inParent = uri => Boolean(parentRoot) && isProjectUriWithin(uri, parentRoot)
      const merged = found.flat()
        // A tag alone never grants reading: shared results must fall under an approved, visible promotion.
        .filter(item => !unseen(item.uri))
        .filter(item => item.from ? inParent(item.uri) : isProjectUriWithin(item.uri, root) || isProjectUriWithin(item.uri, COMPANY_ROOT) || sharedWith(item.uri))
        .map(item => item.from || isProjectUriWithin(item.uri, root) || !sharedWith(item.uri) ? item : { ...item, origin: sharedWith(item.uri).target === 'company' ? '晋升到公司' : sharedWith(item.uri).target === 'user' ? '同事分享给你' : '晋升到部门' })
        .sort((a, b) => (Number(b.score) || 0) - (Number(a.score) || 0))
      const unique = [...new Map(oneHitPerEntry(merged, `${root}/沉淀`).map(item => [item.uri, item])).values()].slice(0, size)
      const marks = await conflictMarks(scope)
      // The tags of each hit are asked of the store together, and for three seconds in all: a search that found
      // something answers with it, labelled or not. `attrs: false` (the panel's own search, which answers within a
      // second or so) asks nothing. A hit whose tags were not read is never called an original on a guess.
      let records, timer, running = 0
      const waiting = []
      const slot = async work => {
        if (running >= 8) await new Promise(resolve => waiting.push(resolve))
        running += 1
        try { return await work() } finally { running -= 1; waiting.shift()?.() }
      }
      const deadline = new Promise(resolve => { timer = setTimeout(() => resolve(null), 3_000) })
      const resources = await Promise.all(unique.map(async item => {
        const read = Array.isArray(item.tags) && item.tags.length ? item.tags : attrs === false ? null
          : await Promise.race([slot(() => resourceTags(viking, scope.config, item.uri)).catch(() => null), deadline])
        const tags = read ?? []
        const index = !natureOf(tags) && isProjectUriWithin(item.uri, root) ? await (records ??= recordIndex(scope)) : null
        const metadata = entryMetadata(item.uri, tags, index, read === null)
        return { uri: item.uri, origin: item.origin, ...(item.from ? { from: item.from } : {}), score: Number(item.score) || 0,
          abstract: String(item.abstract ?? ''), ...metadata, ...marks(item.uri), ...(item.provenance ? { provenance: item.provenance } : {}) }
      })).finally(() => clearTimeout(timer))
      return {
        root, resources,
        // Which parent project was searched along, when one was.
        ...(from ? { parent: { id: from.projectId, name: from.name } } : {}),
        warnings,
        suggestedTools: tools === false ? [] : await plugins.suggestedTools(scope, text),
      }
    },
    async browse(scope, { uri } = {}) {
      const target = allowedUri(scope, uri, uri ? (await shared(scope)).entries : [], uri ? await parentRootOf(scope) : null)
      if (!target.shared) await assertCompanyVisible(viking, scope, target)
      if ((await hiddenAmong([target.uri]))(target.uri)) throw appError('NOTE_HIDDEN', 404)
      let entries
      try { entries = await viking(scope.config, 'ls', { uri: target.uri, recursive: false, nodeLimit: 500 }) } catch (error) {
        // A new project or department space has no directory until something is stored; that is an empty project, not a failure.
        if (error?.message !== 'RESOURCE_NOT_FOUND' || target.uri !== projectContextRoot(scope.project)) throw error
        return { uri: target.uri, abstract: '', entries: [], empty: true, note: t(scopeLocale(scope), 'context.browse.empty') }
      }
      let visible = (Array.isArray(entries) ? entries : []).filter(e => !String(e.uri).split('/').pop().startsWith('.'))
      const unseen = await hiddenAmong(visible.map(e => String(e.uri)))
      // The store's own summary of a folder may still quote what was taken out of it.
      const quoted = visible.some(e => unseen(e.uri))
      visible = visible.filter(e => !unseen(e.uri))
      if (target.uri === COMPANY_ROOT || target.uri.startsWith(`${COMPANY_ROOT}/`)) {
        const checks = []
        for (let i = 0; i < visible.length; i += 8) {
          checks.push(...await Promise.all(visible.slice(i, i + 8).map(e => companyTags(viking, scope.config, e.uri).then(tags => !companyHidden(tags), () => false))))
        }
        visible = visible.filter((_, i) => checks[i])
      }
      const [abstract, listed] = await Promise.all([
        quoted ? '' : viking(scope.config, 'read', { uri: `${target.uri}/.abstract.md` }).catch(() => ''),
        topicDirsEnabled(scope.project) && target.uri === target.root + '/沉淀'
          ? withoutEmptyTopics(scope.config, visible, target.uri) : visible,
      ])
      // Which of the entries listed here an AI put together: told from the tags they were pushed with, so the listing
      // asks the store nothing more. A folder that only files entries carries no mark.
      const dated = e => e.isDir && /^\d{4}-\d{2}-\d{2}_/.test(decodeURIComponent(String(e.uri).split('/').pop()))
      const index = !target.shared && isProjectUriWithin(target.uri, projectContextRoot(scope.project)) && listed.some(dated) ? await recordIndex(scope) : null
      return {
        uri: target.uri,
        abstract,
        entries: listed.map(e => ({ uri: e.uri, isDir: Boolean(e.isDir), abstract: String(e.abstract ?? ''), ...(index && dated(e) ? { nature: entryMetadata(e.uri, null, index).nature } : {}) })),
      }
    },
    async read(scope, { uri, offset, limit } = {}) {
      if (!uri) throw invalid('context.invalid.uri')
      const target = allowedUri(scope, uri, (await shared(scope)).entries, await parentRootOf(scope))
      if ((await hiddenAmong([target.uri]))(target.uri)) throw appError('NOTE_HIDDEN', 404)
      const start = Number(offset ?? 0), size = Number(limit ?? -1)
      if (!Number.isInteger(start) || start < 0 || !Number.isInteger(size) || size < -1) throw invalid('context.invalid.range')
      if (!target.shared) await assertCompanyVisible(viking, scope, target)
      // An entry's own address is a folder holding its text (in parts when long): reading it gives the text, as a shared address is what people are handed.
      const last = decodeURIComponent(target.uri.split('/').pop())
      try {
        let entry
        if (start === 0 && size === -1 && /^\d{4}-\d{2}-\d{2}_/.test(last) && !/\.md$/i.test(last)) {
          entry = await readEntry(scope.config, target.uri)
        } else {
          const content = await viking(scope.config, 'read', { uri: target.uri, offset: start, limit: size })
          entry = { content, tags: await resourceTags(viking, scope.config, target.uri).catch(() => []) }
        }
        const index = !natureOf(entry.tags) && isProjectUriWithin(target.uri, target.root) ? await recordIndex(scope) : null
        return { uri: target.uri, content: entry.content, ...(entry.truncated ? { truncated: true } : {}), ...entryMetadata(target.uri, entry.tags, index) }
      } catch (error) {
        // Said as what it is, so the page reloads its listing and opens the entry at the address it has now; without
        // this the page kept the old address for as long as it stayed open and every try failed the same way.
        if (staleAddress(error)) throw moved()
        throw error
      }
    },
    /** Entries anywhere under this space's 沉淀/, however they are filed. */
    async listNotes(scope) {
      const entries = await viking(scope.config, 'ls', { uri: `${projectContextRoot(scope.project)}/沉淀`, recursive: true, nodeLimit: 2000 })
      return (Array.isArray(entries) ? entries : []).map(entry => ({ uri: String(entry.uri), isDir: Boolean(entry.isDir) }))
    },
    /**
     * One row per dated entry under 沉淀/, wherever it is filed, newest first: what the project page lists, with where
     * each one is shared. A department space, or a company-wide one, also lists what other projects shared into it.
     */
    async noteIndex(scope, { companyWide = false } = {}) {
      const base = `${projectContextRoot(scope.project)}/沉淀`
      let entries = []
      try { entries = await viking(scope.config, 'ls', { uri: base, recursive: true, nodeLimit: 2000 }) } catch (error) {
        if (error?.message !== 'RESOURCE_NOT_FOUND') throw error
      }
      const list = Array.isArray(entries) ? entries : []
      const rows = list.filter(entry => entry.isDir).flatMap(entry => {
        const note = noteEntry(base, String(entry.uri), scope.project)
        return note ? [{ ...note, updatedAt: entry.modTime ?? null }] : []
      })
      const unseen = await hiddenAmong(rows.map(row => row.uri))
      for (let i = rows.length - 1; i >= 0; i -= 1) if (unseen(rows[i].uri)) rows.splice(i, 1)
      rows.sort((a, b) => String(b.updatedAt ?? b.date).localeCompare(String(a.updatedAt ?? a.date)))
      // Shares only label the list, so a promotions store that cannot answer leaves the entries as they are.
      const [mine, into, imported] = await Promise.all([
        promotions ? promotions.list({ projectId: scope.project.id, status: 'approved' }).catch(() => []) : [],
        sharedInto(scope, companyWide).catch(() => []),
        imports?.results ? imports.results(scope.project.id).catch(() => []) : [],
      ])
      // What kind of document each entry is (会议纪要, 项目脉络, 卡点…), as tagged when it was imported.
      const index = indexImportRecords(imported)
      const shown = rows.slice(0, 500).map(row => {
        const metadata = entryMetadata(row.uri, null, index)
        return { ...row, ...metadata, kind: tagOf(metadata.tags, 'kind') || tagOf(metadata.tags, 'type'), shares: mine.filter(p => p.uri === row.uri || isProjectUriWithin(p.uri, row.uri)).map(p => ({ target: p.target, departmentName: p.departmentName, ...(p.target === 'user' ? { userName: p.user?.name ?? '' } : {}) })) }
      })
      const away = await hiddenAmong(into.map(p => p.uri))
      const sharedIn = into.filter(p => !away(p.uri)).map(p => ({ ...entryMetadata(p.uri, null, index), uri: p.uri, title: p.title, date: dateOf(p.uri), from: p.projectName, requestedBy: p.requestedBy?.name ?? '', sharedAt: p.decidedAt ?? p.createdAt }))
      return { entries: shown, truncated: list.length >= 2000 || rows.length > 500, ...(scope.project.departmentId || companyWide ? { sharedIn } : {}) }
    },
    /** How many entries a space has under 沉淀/, for the project list. */
    async noteCount(scope) {
      const base = `${projectContextRoot(scope.project)}/沉淀`
      try {
        const entries = await viking(scope.config, 'ls', { uri: base, recursive: true, nodeLimit: 2000 })
        const notes = (Array.isArray(entries) ? entries : []).filter(entry => entry.isDir && noteEntry(base, String(entry.uri), scope.project))
        const unseen = await hiddenAmong(notes.map(entry => String(entry.uri)))
        return notes.filter(entry => !unseen(String(entry.uri))).length
      } catch (error) {
        if (error?.message === 'RESOURCE_NOT_FOUND') return 0
        throw error
      }
    },
    /** The full text of one entry under 沉淀/ (a long document is stored in parts) and its tags; or of one shared into this space. */
    async noteContent(scope, uri, { companyWide = false } = {}) {
      const base = `${projectContextRoot(scope.project)}/沉淀`
      const value = currentProjectUri(scope.project, canonicalProjectUri(String(uri ?? '')))
      const note = noteEntry(base, value, scope.project)
      if ((await hiddenAmong([value]))(value)) throw appError('NOTE_HIDDEN', 404)
      if (note) {
        const entry = await readCurrent(scope.config, note.uri), owner = (await context.noteOwners(scope)).get(note.uri), record = await importRecord(scope, note.uri)
        const shared = await sharedBeyondProject(scope, note.uri)
        const processing = record && stillProcessing(record).processing, me = scope.principal ?? {}, owned = me.role === 'owner' || isMine(owner, me)
        // The text turned out of an original is the person's to correct too: the original stays as it was
        // pushed, and once the text has been changed the panel says that the original is the version from before.
        const editable = me.kind === 'user' && me.role !== 'viewer' && owned && Boolean(record) && !shared && !entry.truncated && !processing
        // Why it cannot be edited, as a key: said in the reader's language here, and the words of updateNote's refusal.
        const blockedKey = editable ? null : processing ? 'context.blocked.processing' : shared ? 'context.blocked.shared' : entry.truncated ? 'context.blocked.truncated' : !owned ? 'context.blocked.notOwner' : !record ? 'context.blocked.untracked' : 'context.blocked.viewer'
        const editBlocked = blockedKey ? t(scopeLocale(scope), blockedKey) : ''
        // The kept original, named for the panel: a web page small enough, kept in the database or on disk, can be shown
        // there the way it looks (one in object storage is fetched by an address of its own, and offered for download).
        // `edited`: the text has been changed since it was turned out of the original.
        const kept = owner?.fileId && files?.meta ? await files.meta(owner.fileId).catch(() => null) : null
        const original = kept && kept.projectId === scope.project.id
          ? { original: { id: owner.fileId, name: kept.name, size: Number(kept.size), preview: isHtmlPreviewable(kept.name, Number(kept.size)) && ['db', 'fs'].includes(kept.storage), edited: Boolean(record?.editedAt) } } : {}
        // `blockedKey` is not part of the answer (not enumerable): updateNote refuses with it.
        return Object.defineProperty({ ...note, ...entry, editable, rev: createHash('sha256').update(entry.content).digest('hex').slice(0, 16), editBlocked, ...original }, 'blockedKey', { value: blockedKey })
      }
      const share = value && (await sharedInto(scope, companyWide)).find(p => value === p.uri || isProjectUriWithin(value, p.uri))
      if (!share) throw appError('CONTEXT_NOT_AN_ENTRY', 403, null, { key: 'context.notAnEntry.view' })
      const entry = await readCurrent(scope.config, share.uri)
      return { uri: share.uri, title: share.title, date: dateOf(share.uri), directory: '', from: share.projectName, ...entry, editable: false, rev: createHash('sha256').update(entry.content).digest('hex').slice(0, 16), editBlocked: t(scopeLocale(scope), 'context.blocked.otherSpace') }
    },
    async move(scope, { uri, directory, title } = {}) {
      const project = scope.project, base = projectContextRoot(project) + '/沉淀'
      const from = currentProjectUri(project, canonicalProjectUri(uri))
      const note = noteEntry(base, from, project)
      if (!note) throw appError('NOTE_MOVE_SCOPE', 403)
      if (directory !== '') validateNoteDirectory(directory, project)
      const parent = directory ? `${base}/${directory}` : base
      const name = title === undefined ? note.title : importTitle(title).normalize('NFC').replace(/[:*?"<>|#%]/g, '-')
      const to = `${parent}/${note.date}_${name}`
      const conflict = () => appError('NOTE_MOVE_CONFLICT', 409)
      const processing = () => appError('OV_PROCESSING', 409)
      const locks = []
      const requireVacant = async uri => {
        try { await viking(scope.config, 'stat', { uri }) } catch (error) {
          if (error.message === 'RESOURCE_NOT_FOUND') return
          throw error
        }
        throw conflict()
      }
      try {
        for (const at of new Set([from, to])) {
          if (!imports) break
          const key = addressClaim(at)
          if ((await imports.claim(project.id, key, '0'.repeat(64))).state !== 'claimed') throw processing()
          locks.push(key)
        }
        const record = await importRecord(scope, from)
        if (record) {
          const { busy, released } = await processingNow(scope, record.requestId, record)
          if (busy) throw processing()
          if (released) throw appError('NOTE_CHANGED', 409)
        }
        const source = await viking(scope.config, 'stat', { uri: from })
        if (!(source?.isDir ?? source?.is_dir)) throw appError('NOTE_MOVE_DIRECTORY', 403)
        if (to === from) return { uri: to, from }
        const original = await originalMove(scope, record, from, parent)
        await requireVacant(to)
        if (original) await requireVacant(original.to)
        let folder = base
        for (const part of directory ? directory.split('/') : []) {
          folder += '/' + part
          await viking(scope.config, 'mkdir', { uri: folder })
        }
        if (original) await viking(scope.config, 'mkdir', { uri: parent + '/原文件' })
        await relocateNote(scope, record, { from, to, parent, title: name }, original)
        if (note.directory !== directory) await pruneEmptyTopics(scope, base, note.directory)
        return { uri: to, from }
      } catch (error) {
        if (error.code === 'OV_PROCESSING') throw processing()
        if (error.httpStatus === 409) throw conflict()
        if (error.message === 'RESOURCE_NOT_FOUND') throw appError('OV_NOT_FOUND', 404)
        throw error
      } finally {
        await Promise.all(locks.map(key => imports.release(project.id, key)))
      }
    },
    /**
     * Rewrites one text entry under 沉淀/ for the person who pushed it (or whoever owns the space): same date, folder,
     * kind and owner; a new title moves it to a new address. The store cannot overwrite an entry, so each order below
     * is chosen for what is left when a step fails: never neither text.
     */
    async updateNote(scope, uri, { title, content, rev } = {}) {
      const base = `${projectContextRoot(scope.project)}/沉淀`, target = currentProjectUri(scope.project, canonicalProjectUri(String(uri ?? ''))), note = noteEntry(base, target, scope.project)
      if (!note) throw appError('CONTEXT_NOT_AN_ENTRY', 403)
      const me = scope.principal ?? {}, owner = (await context.noteOwners(scope)).get(note.uri), record = await importRecord(scope, note.uri)
      if (me.kind !== 'user') throw appError('CONTEXT_USER_NEEDED', 403, null, { key: 'context.userNeeded.edit' })
      if (me.role === 'viewer') throw appError('PROJECT_READ_ONLY', 403, null, { key: 'context.blocked.viewer' })
      if (me.role !== 'owner' && !isMine(owner, me)) throw appError('NOT_YOUR_NOTE', 403, null, { key: 'context.blocked.notOwner' })
      if (!record) throw appError('NOTE_LOCKED', 409, null, { key: 'context.blocked.untracked' })
      await settledRecord(scope, record)
      if (record.requestId === BRIEF_REQUEST && me.role !== 'owner') throw appError('BRIEF_OWNER_ONLY', 403, null, { key: 'context.sync.context-api.BRIEF_OWNER_ONLYEdit' })
      const current = await context.noteContent(scope, note.uri)
      if (!current.editable) throw appError('NOTE_LOCKED', 409, null, current.blockedKey ? { key: current.blockedKey } : undefined)
      if (String(rev ?? '') !== current.rev) throw appError('NOTE_CHANGED', 409)
      if (typeof content !== 'string' || !content.trim() || content.length > 250000) throw invalid('context.invalid.noteContent')
      const nextTitle = title === undefined ? note.title : String(title).trim()
      if (!nextTitle || [...nextTitle].length > 120 || /[/\\\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(nextTitle)) throw invalid('context.invalid.title')
      const date = note.date, directory = note.directory ? `${base}/${note.directory}` : base, nextUri = `${directory}/${date}_${nextTitle}`
      if (nextUri !== note.uri) {
        const listed = await viking(scope.config, 'ls', { uri: directory, recursive: false, nodeLimit: 500 })
        if ((Array.isArray(listed) ? listed : []).some(e => String(e.uri) === nextUri)) throw appError('CONTEXT_NOTE_EXISTS', 400)
      }
      // The heading follows the title, and an entry without one gets it, as a pushed entry does.
      const renamed = content.startsWith(`# ${note.title}\n`) && nextTitle !== note.title ? `# ${nextTitle}${content.slice(note.title.length + 2)}` : content
      const body = renamed.startsWith('# ') ? renamed : `# ${nextTitle}\n\n${renamed}`
      // The tags as they are now, not as they were pushed: the kind may have been changed since.
      const live = await viking(scope.config, 'attrs', { uri: note.uri }, { timeoutMs: 15_000 }).catch(() => null)
      const liveTags = (live?.attrs?.tags ?? live?.result?.attrs?.tags ?? []).map(String), isKind = tag => tag.toLowerCase().startsWith('kind=')
      const pushed = liveTags.length ? liveTags : Array.isArray(record.tags) ? record.tags.map(String) : []
      // A reclassification is filed in the records too (and listed last): it wins over what the store may not say.
      const filed = (await imports.results(scope.project.id)).filter(r => r?.uri && canonicalProjectUri(String(r.uri)) === note.uri)
        .flatMap(r => Array.isArray(r.tags) ? r.tags.map(String) : []).filter(isKind).at(-1)
      const tags = filed ? [...pushed.filter(tag => !isKind(tag)), filed] : [...pushed]
      const filedNature = natureOf(record.tags), storedNature = record.judged || filedNature
      if (record.judged) tags.splice(0, tags.length, ...tags.filter(tag => !tag.startsWith('性质=')))
      if (storedNature && !natureOf(tags)) tags.push(`性质=${storedNature}`)
      const kind = tags.find(isKind)?.slice(5)
      // An edit is a new statement: what was asked about the old text is settled anew, after the save and without holding it.
      const saved = (stored, written) => { factConflicts?.revised(scope, { from: note.uri, uri: stored, title: nextTitle, body, tags, root: projectContextRoot(scope.project), settled: written?.settled }); return context.noteContent(scope, stored) }
      const input = { content: body, fileName: `${date}_${nextTitle}.md`, parent: directory, tags, parseMode: KEEP_WHOLE }
      const { requestId, processing: _processing, processingTasks: _tasks, processingSince: _since, importId: _earlier, ...kept } = record
      // Who pushed it stays with the record, which now names where the entry is: they may edit and delete it again.
      // A save answers once the new text can be read, as a push does; the store then spends a minute or two on it
      // (waiting that out held every save for about 100 s in production). Until it is done the record says the entry
      // is still being worked on, so the next change is asked to wait instead of pulling the entry from under it.
      const file = async (at, written) => {
        const importId = written?.processing ? randomBytes(8).toString('hex') : null
        // The record keeps the nature the entry was pushed under, or none: what is an old rewrite is told by it.
        const filedTags = [...tags.filter(tag => !tag.startsWith('性质=')), ...(filedNature ? [`性质=${filedNature}`] : [])]
        await imports.complete(scope.project.id, requestId, { ...kept, uri: at, tags: filedTags, ...(editedAt ? { editedAt } : {}), ...(importId ? { processingSince: new Date(now()).toISOString(), importId } : {}) })
        if (kind) await imports.setKind?.(scope.project.id, at, kind)
        // Done: the mark comes off. Not hearing how it ended leaves the mark to run out, as a push that timed out does.
        written?.settled?.then(() => imports.settle?.(scope.project.id, requestId, importId, undefined, at))
          .catch(error => console.error(`updateNote: ${at} not settled: ${error?.message ?? error}`))
      }
      // Compared as a push is: the store may split a long text into parts and lay out its blank lines anew.
      const squash = text => String(text ?? '').replace(/\s+/g, ''), want = squash(body)
      // When the text itself was last changed goes with the record: an original kept with the entry is then the version
      // from before. The text saved as it was, or only given a new title (its heading follows), leaves that as it was.
      const retitled = current.content.startsWith(`# ${note.title}\n`) ? `# ${nextTitle}${current.content.slice(note.title.length + 2)}` : current.content
      const editedAt = want !== squash(retitled) ? new Date(now()).toISOString() : kept.editedAt
      const readable = async at => { const got = squash((await readEntry(scope.config, at)).content); return got.length >= want.length * 0.9 && got.includes(want.slice(-40)) }
      const unsure = error => UNCONFIRMED.includes(error?.code)
      const early = { stored: submitted => Boolean(submitted?.root_uri) && readable(submitted.root_uri) }
      if (nextUri === note.uri) {
        // One address cannot hold both, so the old text is held here and put back if the new one cannot be written.
        // Not waited on, as a delete is not: the entry is gone when this returns, and waiting for the folder's summary to
        // be written again held a save for over three minutes in production.
        await viking(scope.config, 'rm', { uri: note.uri, wait: false })
        let stored, written
        try { written = await addMarkdown(scope.config, input, early); stored = written.root_uri ?? nextUri } catch (error) {
          // Not hearing back is not a failure: the new text may well be there, and a second copy would not help.
          if (unsure(error)) throw appError('CONTEXT_SAVE_UNCONFIRMED', 503)
          try { await addMarkdown(scope.config, { ...input, content: current.content }) } catch (restore) {
            console.error(`updateNote: ${note.uri} could not be put back after a failed write: ${restore?.message ?? restore}`)
            throw appError('CONTEXT_SAVE_FAILED', 503)
          }
          throw error
        }
        // The store names it; where the old name was not yet free it may have given another.
        await file(stored, written)
        return saved(stored, written)
      }
      // A new address: the new text is written and read back before anything happens to the old one.
      let stored, written
      try { written = await addMarkdown(scope.config, input, early); stored = written.root_uri ?? nextUri } catch (error) {
        if (unsure(error)) throw appError('CONTEXT_SAVE_UNCONFIRMED', 503, null, { key: 'context.saveUnconfirmed.renamed' })
        throw error
      }
      if (!await readable(stored).catch(() => false)) {
        await viking(scope.config, 'rm', { uri: stored, wait: false }).catch(() => {})
        throw appError('CONTEXT_SAVE_FAILED', 503, null, { key: 'context.saveFailed.incomplete' })
      }
      try {
        await file(stored, written)
        await viking(scope.config, 'rm', { uri: note.uri, wait: false })
      } catch (error) {
        // Back to how it was: the old entry is still there and still this person's.
        const undone = await viking(scope.config, 'rm', { uri: stored, wait: false }).then(() => true, () => false)
        await imports.complete(scope.project.id, requestId, kept).catch(() => {})
        if (undone) throw error
        console.error(`updateNote: both ${note.uri} and ${stored} are left after a failed rename`)
        throw appError('CONTEXT_SAVE_FAILED', 503, null, { key: 'context.saveFailed.halfway' })
      }
      return saved(stored, written)
    },
    /** Gives one dated entry under 沉淀/ a kind (会议纪要, 逐字稿…): the tag search filters on, and what the list shows. */
    async setNoteKind(scope, uri, kind) {
      const note = noteEntry(`${projectContextRoot(scope.project)}/沉淀`, currentProjectUri(scope.project, canonicalProjectUri(String(uri ?? ''))), scope.project)
      if (!note) throw appError('CONTEXT_NOT_AN_ENTRY', 403, null, { key: 'context.notAnEntry.classify' })
      const value = typeof kind === 'string' ? canonicalKind(kind) : ''
      if (!value || value.length > 20 || value !== 'AI 会话' && /[=,，\s\u0000-\u001f]/u.test(value)) throw invalid('context.invalid.noteKind')
      const attrs = await viking(scope.config, 'attrs', { uri: note.uri }, { timeoutMs: 15_000 })
      const tags = (await editableTags(scope, note.uri, attrs)).filter(tag => !tag.toLowerCase().startsWith('kind='))
      await viking(scope.config, 'set_tags', { uri: note.uri, tags: [...tags, `kind=${value}`], mode: 'replace', recursive: true }, { timeoutMs: 60_000 })
      await imports?.setKind?.(scope.project.id, note.uri, value)
      return { uri: note.uri, kind: value }
    },
    /** Says whether one dated entry under 沉淀/ is an original or put together by AI. For the panel only: an Agent cannot call its own text an original. */
    async setNoteNature(scope, uri, nature, rev) {
      const note = noteEntry(`${projectContextRoot(scope.project)}/沉淀`, currentProjectUri(scope.project, canonicalProjectUri(String(uri ?? ''))), scope.project)
      if (!note) throw appError('CONTEXT_NOT_AN_ENTRY', 403)
      if (!NATURES.includes(nature)) throw appError('NOTE_NATURE')
      const record = await importRecord(scope, note.uri)
      if (!record) throw appError('NOTE_LOCKED', 409, null, { key: 'context.blocked.untracked' })
      await settledRecord(scope, record)
      const attrs = await viking(scope.config, 'attrs', { uri: note.uri }, { timeoutMs: 15_000 })
      // What was judged is the text the person had open; another text at this address has not been looked at.
      const { content, truncated } = await readCurrent(scope.config, note.uri)
      if (truncated) throw appError('NOTE_LOCKED', 409, null, { key: 'context.blocked.longNature' })
      if (String(rev ?? '') !== createHash('sha256').update(content).digest('hex').slice(0, 16)) throw appError('NOTE_CHANGED', 409)
      // Nothing read is not the same as nothing there: the entry may be out of date, and writing the tags anew would bring it back.
      if (!(attrs?.attrs?.tags ?? attrs?.result?.attrs?.tags)?.length) throw appError('NOTE_TAGS_UNAVAILABLE', 503)
      const tags = (await editableTags(scope, note.uri, attrs)).filter(tag => !tag.startsWith('性质='))
      await viking(scope.config, 'set_tags', { uri: note.uri, tags: [...tags, `性质=${nature}`], mode: 'replace', recursive: true }, { timeoutMs: 60_000 })
      await imports.judge?.(scope.project.id, record.requestId, record.uri, nature)
      return { uri: note.uri, nature }
    },
    /**
     * Sets the 状态 of one dated entry anywhere in the project (a system's own folder included): how a settled conflict
     * marks the entries it was about. For the server only, there is no route to it. An entry that is no longer there
     * has nothing left to mark, which is not an error (`gone`).
     */
    async setNoteStatus(scope, uri, status, { onlyIf } = {}) {
      const target = currentProjectUri(scope.project, canonicalProjectUri(String(uri ?? '')))
      if (!isProjectUriWithin(target, projectContextRoot(scope.project)) || !/^\d{4}-\d{2}-\d{2}_/.test(target.split('/').pop())) throw appError('CONTEXT_NOT_AN_ENTRY', 403, null, { key: 'context.notAnEntry.status' })
      if (!IMPORT_STATES.includes(status)) throw invalid('context.invalid.status')
      let attrs
      try { attrs = await viking(scope.config, 'attrs', { uri: target }, { timeoutMs: 15_000 }) } catch (error) {
        if (error?.message === 'RESOURCE_NOT_FOUND') return { uri: target, status, gone: true }
        throw error
      }
      const tags = await editableTags(scope, target, attrs)
      if (onlyIf !== undefined && !tags.includes(`状态=${onlyIf}`)) return { uri: target, status, skipped: true }
      const updated = [...tags.filter(tag => !tag.startsWith('状态=')), `状态=${status}`]
      try {
        await viking(scope.config, 'set_tags', { uri: target, tags: updated, mode: 'replace', recursive: true }, { timeoutMs: 60_000 })
      } catch (error) {
        if (onlyIf !== undefined && error?.message === 'RESOURCE_NOT_FOUND') return { uri: target, status, gone: true }
        throw error
      }
      return { uri: target, status, before: tags.find(tag => tag.startsWith('状态='))?.slice(3) ?? '' }
    },
    /** Deletes one dated entry under 沉淀/; a category folder and anything else in the tree are out of reach here. */
    async removeNote(scope, uri) {
      const parent = `${projectContextRoot(scope.project)}/沉淀`
      const target = currentProjectUri(scope.project, canonicalProjectUri(String(uri)))
      const inPlace = target.slice(0, target.lastIndexOf('/')).slice(parent.length).replace(/^\//, '')
      if (!target.startsWith(`${parent}/`) || !/^\d{4}-\d{2}-\d{2}_/.test(target.split('/').pop()) || (inPlace && !noteDirectory(inPlace, scope.project))) throw appError('CONTEXT_NOT_AN_ENTRY', 403, null, { key: 'context.notAnEntry.delete' })
      // An entry that is deleted takes its open conflicts with it; not being able to must not keep it from being deleted.
      await factConflicts?.withdraw(scope, target).catch(error => factConflicts.reportFailure(error, 'context.alert.deletedConflicts'))
      // Shares go first: if the delete then fails, the entry is merely back to its own project. (The note kept with
      // them is in the language of whoever deletes it.)
      await promotions?.withdraw(scope, target, t(scopeLocale(scope), 'context.share.removed'))
      // The entry is gone as soon as this returns; regenerating the folder summary took 40s+ in production and nobody waits on it.
      await viking(scope.config, 'rm', { uri: target, wait: false })
      await pruneEmptyTopics(scope, parent, inPlace)
    },
    /**
     * Takes an entry out of the project without deleting it (taken back, 李小明 12-15): it goes to 已撤回/<project>/<key>,
     * outside every tree anybody searches or browses, so no search, folder summary or conflict check meets it again.
     * Its shares and open conflicts go with it, as with a delete. Moving it back to where it was brings it back.
     */
    async setAside(scope, uri, key) {
      const parent = `${projectContextRoot(scope.project)}/沉淀`
      const target = currentProjectUri(scope.project, canonicalProjectUri(String(uri)))
      const inPlace = target.slice(0, target.lastIndexOf('/')).slice(parent.length).replace(/^\//, '')
      if (!target.startsWith(`${parent}/`) || !/^\d{4}-\d{2}-\d{2}_/.test(target.split('/').pop())) throw appError('NOTE_NOT_SHARED', 403)
      const shelf = `${WITHDRAWN_ROOT}/${scope.project.id}`, to = `${shelf}/${String(key).replace(/[^\w-]/g, '_')}_${target.split('/').pop()}`
      await factConflicts?.forget(scope, target)
      await promotions?.withdraw(scope, target, '原条目已撤下')
      for (const folder of [WITHDRAWN_ROOT, shelf]) await viking(scope.config, 'mkdir', { uri: folder }).catch(() => {})
      try { await viking(scope.config, 'mv', { fromUri: target, toUri: to }, { timeoutMs: 300_000 }) } catch (error) {
        // Moved already, its answer lost; or deleted from the project meanwhile: either way it is not in the project.
        const [left, arrived] = await Promise.all([gone(scope, target, { strict: true }), gone(scope, to, { strict: true }).then(missing => !missing)])
        if (!left) throw error
        if (!arrived) return { uri: to, from: target, gone: true }
      }
      await pruneEmptyTopics(scope, parent, inPlace)
      return { uri: to, from: target }
    },
    /**
     * Whose an entry is. The person who pushed it is on its import record; entries from before that was kept go by
     * the 来源人 they were filed under.
     */
    async noteOwners(scope) {
      const imported = imports?.results ? await imports.results(scope.project.id) : []
      const owners = new Map()
      for (const result of imported) {
        if (!result?.uri || !Array.isArray(result.tags) || !tagOf(result.tags, '来源人')) continue
        owners.set(canonicalProjectUri(String(result.uri)), { by: result.by ?? null, author: tagOf(result.tags, '来源人'), fileId: result.file?.id ?? null })
      }
      return owners
    },
    /** The entries under 沉淀/ this person may delete: their own, or all of them for whoever owns the space. */
    async myNotes(scope) {
      const { entries, truncated } = await context.noteIndex(scope), owners = await context.noteOwners(scope), me = scope.principal ?? {}
      const all = me.role === 'owner'
      const marks = await conflictMarks(scope)
      const rows = entries.map(entry => ({ ...entry, author: owners.get(entry.uri)?.author ?? '', mine: isMine(owners.get(entry.uri), me), fileId: owners.get(entry.uri)?.fileId ?? null })).filter(entry => all || entry.mine)
      return { entries: rows.map(({ uri, title, date, directory, kind, author, mine, fileId, tags, nature }) => ({ uri, title, date, directory, kind, tags, nature, author, mine, ...(fileId ? { fileId } : {}), ...marks(uri) })), truncated, all }
    },
    /** Deletes an entry for the person who pushed it, or for whoever owns the space; its original file goes with it. */
    async removeOwnNote(scope, uri) {
      const me = scope.principal ?? {}, target = currentProjectUri(scope.project, canonicalProjectUri(String(uri ?? '')))
      if (me.kind !== 'user') throw appError('CONTEXT_USER_NEEDED', 403, null, { key: 'context.userNeeded.delete' })
      const owner = (await context.noteOwners(scope)).get(target)
      if (me.role !== 'owner' && !isMine(owner, me)) throw appError('NOT_YOUR_NOTE', 403)
      // While the store is still working on what was just written it will not let go of the entry: said plainly,
      // with how long it takes, instead of the failure the store answers with.
      const record = await importRecord(scope, target)
      if (record) await settledRecord(scope, record, 'context.locked.delete')
      await context.removeNote(scope, target)
      if (owner?.fileId && files?.remove) {
        // The original is only reachable through the entry; a failure here leaves an orphan, not a wrong answer.
        try {
          const original = files.meta ? await files.meta(owner.fileId) : await files.get(owner.fileId)
          await removeOriginal(scope, original)
          await files.remove(owner.fileId, scope.project.id)
        } catch { /* see above */ }
      }
      return { uri: target, deleted: true }
    },
    /** Attaches one entry of this project to a message: the recipient may read it from now on, and gets its original file through the message. */
    /** A file sent with a message: kept as it is in Dazi's own store. It is the original only, never parsed or indexed. */
    async keepFile(scope, upload) {
      if (!files) throw appError('FILE_STORAGE_UNAVAILABLE', 503)
      if (!upload?.path || !upload.name) throw invalid('context.invalid.noFile')
      if (upload.size > MESSAGE_FILE_MAX) throw appError('FILE_ATTACHMENT_TOO_LARGE', 413, { max: MESSAGE_FILE_MAX / 1024 / 1024 })
      const data = await readFile(upload.path)
      const saved = await files.save({ projectId: scope.project.id, name: upload.name, mime: fileMime(upload.name), size: data.length, storage: 'db', data, createdBy: scope.principal?.name ?? null })
      return { fileId: saved.id, fileName: upload.name, fileSize: data.length }
    },
    async keepStoredFile(scope, { id, name, size, filePath }) {
      if (!files || !fileStore?.available()) throw appError('FILE_STORAGE_UNAVAILABLE', 503)
      const saved = await files.save({ id, projectId: scope.project.id, name, mime: fileMime(name), size, storage: 'fs', filePath, createdBy: scope.principal?.name ?? null })
      return { fileId: saved.id, fileName: name, fileSize: size }
    },
    /** A file for a message that went straight to object storage: only its address, size and who sent it are kept. */
    async keepObjectFile(scope, { id, name, size, address }) {
      if (!files || !objectStore) throw appError('FILE_STORAGE_UNAVAILABLE', 503)
      const saved = await files.save({ id, projectId: scope.project.id, name, mime: fileMime(name), size, storage: 's3', filePath: address, createdBy: scope.principal?.name ?? null })
      return { fileId: saved.id, fileName: name, fileSize: size }
    },
    /** Above this size an import is not read for its text: such a file goes to object storage first, then import names it. */
    importUploadFrom: () => (objectStore && parseMaxBytes > 0 ? parseMaxBytes : 0),
    async startImportUpload(scope, { fileName, size } = {}) {
      if (!objectStore) throw noObjectStore()
      const name = checkFileName(typeof fileName === 'string' ? fileName.trim() : '')
      if (!(parseMaxBytes > 0)) throw appError('CONTEXT_UPLOAD_NOT_NEEDED', 400)
      if (!Number.isInteger(size) || size <= parseMaxBytes) throw appError('CONTEXT_UPLOAD_NOT_NEEDED', 400, { max: mbText(parseMaxBytes) }, { key: 'context.uploadNotNeeded.small' })
      if (size > MAX_MEDIA) throw fileTooLarge(true)
      return objectStore.startUpload({ owner: uploadOwner(scope), purpose: 'import', name, size })
    },
    /** A kept file of this project, as the message that carries it describes it. */
    async keptFile(scope, id) {
      const row = files && /^[0-9a-f]{32}$/.test(String(id)) ? await (files.meta ? files.meta(String(id)) : files.get(String(id))) : null
      if (!row || row.projectId !== scope.project.id) throw appError('CONTEXT_FILE_NOT_FOUND', 404, null, { key: 'context.notFound.attachment' })
      return { fileId: String(id), fileName: row.name, fileSize: Number(row.size) }
    },
    async attachFor(scope, uri, person) {
      if (!promotions) throw appError('CONTEXT_SHARING_UNAVAILABLE', 503)
      const shared = await promotions.request(scope, { uri, target: 'user', user: person.id, note: t(scopeLocale(scope), 'context.share.attachment') }, { quiet: true })
      const fileId = (await context.noteOwners(scope)).get(shared.uri)?.fileId ?? null
      const original = fileId && files ? await (files.meta ? files.meta(fileId) : files.get(fileId)).catch(() => null) : null
      return { uri: shared.uri, title: shared.title, project: scope.project.name, ...(original ? { fileId, fileName: original.name, fileSize: original.size } : {}) }
    },
    /** Asks to share one entry of this project with a department or the whole company (晋升). */
    async promote(scope, input = {}, options = {}) {
      if (!promotions) throw appError('CONTEXT_SHARING_UNAVAILABLE', 503)
      return promotions.request(scope, input, options)
    },
  }
  /** For other server code that reads an entry's tags and writes them back (tag-backfill.mjs): in line with everybody else. */
  context.inTurn = inTurn
  for (const name of ['setNoteKind', 'setNoteNature', 'setNoteStatus', 'updateNote']) {
    const run = context[name]
    context[name] = (scope, uri, ...rest) => {
      let at = String(uri ?? '')
      try { at = currentProjectUri(scope.project, canonicalProjectUri(at)) } catch { /* refused by the call itself */ }
      return inTurn(at, () => run(scope, uri, ...rest))
    }
  }
  return context
}
