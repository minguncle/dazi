import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_LOCALE, LOCALES, appError, errorMessage, normalizeLocale, t } from './i18n/index.mjs'
import { formatFor, readerLocale } from './system-events.mjs'
import { CONTEXT_TYPES } from './context-tags.mjs'
import { createPluginKeyProvider, isSealed, openSecret, sealSecret } from './plugin-secrets.mjs'
import { calendarWindow, fetchCalendar, queryCalendar } from './plugin-ics.mjs'

const defaultDir = join(dirname(fileURLToPath(import.meta.url)), 'plugins')
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const has = (value, key) => Object.hasOwn(value, key)
const strings = value => Array.isArray(value) && value.every(item => typeof item === 'string')
const pluginIdPattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/
/** The Potluck project's own fields a manifest may use as {{potluck.*}}. */
const POTLUCK_FIELDS = ['projectId', 'projectName', 'client']
const inputObject = (properties, required = []) => ({ type: 'object', additionalProperties: false, properties, required })
const RESERVED_INPUTS = ['scope', 'fields'], FIELDS_MAX = 50
/** Built-in adapters: `http` calls a JSON API; `ics` reads an iCalendar feed (server/plugin-ics.mjs). */
const ADAPTER_KINDS = ['http', 'ics']
/** What an ics tool's `request` may set, each usually a {{input.*}} or {{project.*}} placeholder. */
const ICS_REQUEST = ['from', 'to', 'query', 'limit', 'timezone']
/** Names set inside a sentence, the language's way: 甲、乙、丙 / A, B, C. */
const listed = (locale, items) => formatFor(locale).list(items, { style: 'narrow' })
/** A tool's arguments or a binding's values that do not fit their schema: one code, the words of the case. */
const invalidInput = (key, params) => appError('PLUGIN_INPUT_INVALID', 400, params, key ? { key } : undefined)
const invalidBinding = (key, params) => appError('PLUGIN_BINDING_INVALID', 400, params, key ? { key } : undefined)
/**
 * The words of a manifest people read (the plugin's name, description and owner, a parameter's title and description,
 * a tool's or an input's description) are one string for every language, or one per language:
 * { "zh-CN": "…", "en": "…" } (docs/plugins.md). Examples and keywords stay plain: each is in its own language.
 */
const wordsOk = value => typeof value === 'string' ? value.trim() !== ''
  : object(value) && Object.keys(value).length > 0 && Object.entries(value).every(([lang, text]) => LOCALES.includes(lang) && typeof text === 'string' && text.trim() !== '')
/** Such words in one language: the language asked for, else English, else whichever there is. */
export function pluginWords(value, locale = DEFAULT_LOCALE) {
  if (!object(value)) return value
  return value[normalizeLocale(locale) ?? DEFAULT_LOCALE] ?? value.en ?? value['zh-CN'] ?? Object.values(value)[0]
}
/** The same words in every language, for a page that changes language without asking again. */
const wordsIn = value => Object.fromEntries(LOCALES.map(lang => [lang, pluginWords(value, lang)]))
/** A schema with its title and descriptions in one language, all the way down. */
function schemaIn(schema, locale) {
  if (!object(schema)) return schema
  const out = { ...schema }
  for (const key of ['title', 'description']) if (has(out, key)) out[key] = pluginWords(out[key], locale)
  if (object(out.properties)) out.properties = Object.fromEntries(Object.entries(out.properties).map(([key, child]) => [key, schemaIn(child, locale)]))
  if (out.items) out.items = schemaIn(out.items, locale)
  return out
}

/** The deliberately small JSON Schema subset shared by bindings and tool arguments. */
export function validatePluginInput(schema, value, path = 'input') {
  if (value === undefined && has(schema, 'default')) value = structuredClone(schema.default)
  if (value === undefined) return value
  if (typeof value === 'string') {
    if (['integer', 'number'].includes(schema.type) && /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value)) value = Number(value)
    if (schema.type === 'boolean' && ['true', 'false'].includes(value)) value = value === 'true'
  }
  const valid = { object, array: Array.isArray, string: v => typeof v === 'string', boolean: v => typeof v === 'boolean',
    integer: Number.isSafeInteger, number: v => typeof v === 'number' && Number.isFinite(v) }[schema.type]
  if (!valid?.(value)) throw invalidInput('plugins.input.type', { path, type: schema.type })
  if (schema.type === 'object') {
    const properties = schema.properties || {}, entries = []
    for (const key of Object.keys(value)) {
      if (!has(properties, key)) {
        if (schema.additionalProperties === false) throw invalidInput('plugins.input.unknownField', { path, field: key })
        entries.push([key, value[key]])
      }
    }
    for (const [key, child] of Object.entries(properties)) {
      const result = validatePluginInput(child, has(value, key) ? value[key] : undefined, `${path}.${key}`)
      if (result !== undefined) entries.push([key, result])
      else if (schema.required?.includes(key)) throw invalidInput('plugins.input.missingField', { path, field: key })
    }
    value = Object.fromEntries(entries)
  }
  if (schema.type === 'array' && schema.items) value = value.map((item, i) => validatePluginInput(schema.items, item, `${path}[${i}]`))
  if (schema.enum && !schema.enum.some(item => JSON.stringify(item) === JSON.stringify(value))) throw invalidInput('plugins.input.notAllowed', { path })
  if (typeof value === 'number' && schema.minimum !== undefined && value < schema.minimum) throw invalidInput('plugins.input.minimum', { path, min: schema.minimum })
  if (typeof value === 'number' && schema.maximum !== undefined && value > schema.maximum) throw invalidInput('plugins.input.maximum', { path, max: schema.maximum })
  if (typeof value === 'string') {
    const length = [...value].length
    if (schema.minLength !== undefined && length < schema.minLength) throw invalidInput('plugins.input.minLength', { path, count: schema.minLength })
    if (schema.maxLength !== undefined && length > schema.maxLength) throw invalidInput('plugins.input.maxLength', { path, count: schema.maxLength })
    if (schema.pattern !== undefined && !new RegExp(schema.pattern, 'u').test(value)) throw invalidInput(null, { path })
  }
  return value
}

function validateSchema(schema) {
  if (!object(schema) || !['object', 'string', 'integer', 'number', 'boolean', 'array'].includes(schema.type)) throw new Error('无效的 Schema type')
  if (schema.properties !== undefined && !object(schema.properties)) throw new Error('无效的 properties')
  if (schema.required !== undefined && (!strings(schema.required) || schema.required.some(key => !has(schema.properties || {}, key)))) throw new Error('无效的 required')
  if (schema.enum !== undefined && (!Array.isArray(schema.enum) || !schema.enum.length)) throw new Error('无效的 enum')
  for (const key of ['minimum', 'maximum']) if (schema[key] !== undefined && !Number.isFinite(schema[key])) throw new Error(`无效的 ${key}`)
  for (const key of ['minLength', 'maxLength']) if (schema[key] !== undefined && (schema.type !== 'string' || !Number.isSafeInteger(schema[key]) || schema[key] < 0)) throw new Error(`无效的 ${key}`)
  if (schema.pattern !== undefined) {
    if (schema.type !== 'string' || typeof schema.pattern !== 'string') throw new Error('无效的 pattern')
    try { new RegExp(schema.pattern, 'u') } catch { throw new Error('无效的 pattern') }
  }
  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== 'boolean') throw new Error('无效的 additionalProperties')
  for (const key of ['title', 'description']) if (schema[key] !== undefined && !wordsOk(schema[key])) throw new Error(`无效的 ${key}`)
  if (schema.secret !== undefined && (schema.secret !== true || schema.type !== 'string' || has(schema, 'default'))) throw new Error('无效的 secret')
  for (const child of Object.values(schema.properties || {})) validateSchema(child)
  if (schema.items) validateSchema(schema.items)
  if (has(schema, 'default')) validatePluginInput(schema, schema.default)
}

function validateManifest(manifest) {
  if (!object(manifest) || !pluginIdPattern.test(manifest.id) || manifest.id === 'vault-docs' || manifest.version !== 1) throw new Error('无效的插件 id/version')
  for (const key of ['name', 'description', 'owner']) if (!wordsOk(manifest[key])) throw new Error(`缺少 ${key}`)
  if (typeof manifest.type !== 'string' || !manifest.type) throw new Error('缺少 type')
  if (!strings(manifest.keywords) || !object(manifest.projectParams)) throw new Error('无效的 keywords/projectParams')
  // System keys (by name) that may bind this plugin to projects they can write, through the system API.
  if (manifest.systems !== undefined && !strings(manifest.systems)) throw new Error('无效的 systems')
  if (!ADAPTER_KINDS.includes(manifest.adapter?.kind) || !object(manifest.adapter.headers || {})) throw new Error('无效的 adapter')
  if (manifest.adapter.kind === 'http' && typeof manifest.adapter.baseUrl !== 'string') throw new Error('无效的 http 配置')
  // An ics adapter reads one calendar feed. Its address is fixed, or (usually) a project parameter: a private feed's
  // address is as good as a password, so it is bound per project as a secret.
  if (manifest.adapter.kind === 'ics') {
    if (typeof manifest.adapter.url !== 'string' || !manifest.adapter.url) throw new Error('无效的 ics 配置')
    for (const [, kind, key] of manifest.adapter.url.matchAll(/\{\{(\w+)\.(\w+)\}\}/g)) if (kind !== 'project' || !has(manifest.projectParams, key)) throw new Error('日历地址只能引用项目参数')
    if (manifest.adapter.maxBytes !== undefined && (!Number.isSafeInteger(manifest.adapter.maxBytes) || manifest.adapter.maxBytes < 1)) throw new Error('无效的 adapter.maxBytes')
  }
  for (const [key, schema] of Object.entries(manifest.projectParams)) {
    validateSchema(schema)
    // A parameter a project may leave unset (e.g. an optional access token). One with a default is never unset.
    if (schema.optional !== undefined && (schema.optional !== true || has(schema, 'default'))) throw new Error(`无效的 optional：${key}`)
  }
  // Project parameters and the Potluck project's own fields may reach request headers (e.g. a per-project key); nothing else.
  for (const value of Object.values(manifest.adapter.headers || {})) for (const [, kind, key] of String(value).matchAll(/\{\{(\w+)\.(\w+)\}\}/g))
    if (!(kind === 'project' && has(manifest.projectParams, key)) && kind !== 'potluck') throw new Error('请求头只能引用项目参数或搭伙项目字段')
  // {{potluck.*}} is filled from the Potluck project itself, so an upstream that knows the project needs no binding parameters.
  for (const [, key] of JSON.stringify(manifest).matchAll(/\{\{potluck\.(\w+)\}\}/g)) if (!POTLUCK_FIELDS.includes(key)) throw new Error(`无效的搭伙项目字段 ${key}`)
  // On for every project without anyone binding it: only when no project needs values of its own.
  if (manifest.autoEnable !== undefined && (manifest.autoEnable !== true || Object.values(manifest.projectParams).some(schema => !has(schema, 'default') && schema.optional !== true))) throw new Error('无效的 autoEnable：只有项目参数全部有默认值的插件能自动启用')
  // The parameter naming the upstream's own project (e.g. a spaceId): systems find the Potluck project by it.
  if (manifest.projectKey !== undefined && (typeof manifest.projectKey !== 'string' || !has(manifest.projectParams, manifest.projectKey)
    || manifest.projectParams[manifest.projectKey].secret || manifest.projectParams[manifest.projectKey].optional || !['string', 'integer'].includes(manifest.projectParams[manifest.projectKey].type))) throw new Error('无效的 projectKey')
  if (!Array.isArray(manifest.tools) || !manifest.tools.length) throw new Error('缺少 tools')
  const names = new Set()
  for (const tool of manifest.tools) {
    if (!/^[a-z][a-z0-9_]*$/.test(tool.name) || names.has(tool.name)) throw new Error('无效或重复的工具名')
    names.add(tool.name)
    if (!wordsOk(tool.description) || !object(tool.request) || tool.input?.type !== 'object') throw new Error('缺少工具 description/request/input')
    validateSchema(tool.input)
    // On every call these two are Potluck's own: which bound scope to ask, and which fields of the answer to keep.
    if (RESERVED_INPUTS.some(key => has(tool.input.properties || {}, key))) throw new Error(`工具参数不能叫 ${RESERVED_INPUTS.join(' 或 ')}`)
    if (!object(tool.output) || typeof tool.output.rows !== 'string' || !strings(tool.output.fields)) throw new Error('无效的 output')
    if (tool.output.metadata !== undefined && (!strings(tool.output.metadata) || tool.output.metadata.some(key => !['page', 'size', 'total', 'hasMore', 'complete', 'sourceFetchedAt', 'sourceUpdatedAt'].includes(key)))) throw new Error('无效的 output.metadata')
    if (tool.output.single !== undefined && typeof tool.output.single !== 'boolean') throw new Error('无效的 output.single')
    // Some APIs answer in columns ({ time: [...], temperature: [...] }); columnar turns those into one row per index.
    if (tool.output.columnar !== undefined && (typeof tool.output.columnar !== 'boolean' || (tool.output.columnar && tool.output.single))) throw new Error('无效的 output.columnar')
    if (tool.output.scopeFields && (!strings(tool.output.scopeFields) || tool.output.scopeFields.some(key => !has(manifest.projectParams, key) || manifest.projectParams[key].secret))) throw new Error('无效的 output.scopeFields')
    if (!Array.isArray(tool.examples) || tool.examples.some(example => typeof example.ask !== 'string' || !example.ask.trim())) throw new Error('无效的 examples')
    for (const example of tool.examples) {
      if (!object(example.input)) throw new Error('缺少示例 input')
      validatePluginInput(tool.input, example.input)
    }
    if (manifest.adapter.kind === 'http' && (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(tool.request.method) || !tool.request.path?.startsWith('/'))) throw new Error('无效的 HTTP 请求')
    if (manifest.adapter.kind === 'ics' && Object.keys(tool.request).some(key => !ICS_REQUEST.includes(key))) throw new Error(`ics 请求只能有 ${ICS_REQUEST.join('、')}`)
  }
  for (const key of ['maxRows', 'timeoutMs']) if (!Number.isSafeInteger(manifest.limits?.[key]) || manifest.limits[key] < 1) throw new Error(`无效的 ${key}`)
  if (!strings(manifest.sensitive?.dropFields)) throw new Error('无效的 sensitive.dropFields')
  return manifest
}

const SCOPE_NAME = /^[^\u0000-\u001f/\\]{1,40}$/u
/**
 * Binding parameters. Every parameter is required unless its schema supplies a default (e.g. an optional view).
 * A binding may also carry `scopes`: named variants (e.g. one per ad account) that override some parameters;
 * each scope merged over the shared values must be complete. Callers then pick a scope by name.
 */
const secretKeys = manifest => Object.keys(manifest.projectParams).filter(key => manifest.projectParams[key].secret)
/** Every binding parameter but those marked optional; one with a default is filled in, so it is never missing. */
const requiredParams = manifest => Object.keys(manifest.projectParams).filter(key => manifest.projectParams[key].optional !== true)
const SEALED = '\u0000sealed'
const withStandIns = (value, secrets) => Object.fromEntries(Object.entries(value).map(([key, item]) => [key, secrets.includes(key) && isSealed(item) ? SEALED : item]))
const restore = (validated, original) => Object.fromEntries(Object.entries(validated).map(([key, item]) => [key, item === SEALED ? original[key] : item]))

/** Like plainProjectParams, but sealed credentials ({ $secret }) pass validation as strings and are kept as they are. */
function projectParams(manifest, params) {
  const secrets = secretKeys(manifest)
  if (!secrets.length || !object(params)) return plainProjectParams(manifest, params)
  const { scopes, ...shared } = params
  const swapped = { ...withStandIns(shared, secrets), ...(scopes === undefined ? {} : { scopes: Array.isArray(scopes) ? scopes.map(scope => object(scope) ? withStandIns(scope, secrets) : scope) : scopes }) }
  const { scopes: checked, ...base } = plainProjectParams(manifest, swapped)
  return { ...restore(base, shared), ...(checked ? { scopes: checked.map(scope => restore(scope, scopes.find(item => item.name.trim() === scope.name))) } : {}) }
}

function plainProjectParams(manifest, params) {
  const value = params === undefined ? {} : params
  if (!object(value) || value.scopes === undefined) return validatePluginInput(inputObject(manifest.projectParams, requiredParams(manifest)), value, 'project')
  const { scopes, ...shared } = value
  if (!Array.isArray(scopes) || !scopes.length || scopes.length > 100) throw invalidBinding()
  const base = validatePluginInput(inputObject(manifest.projectParams), shared, 'project')
  const names = new Set()
  const normalized = scopes.map((scope, i) => {
    if (!object(scope) || typeof scope.name !== 'string' || !SCOPE_NAME.test(scope.name.trim())) throw invalidBinding('plugins.binding.scopeName', { index: i })
    const name = scope.name.trim()
    if (names.has(name)) throw invalidBinding('plugins.binding.scopeDuplicate', { name })
    names.add(name)
    const { name: _name, ...overrides } = scope
    for (const key of Object.keys(overrides)) if (!has(manifest.projectParams, key)) throw invalidBinding('plugins.binding.scopeField', { index: i, field: key })
    const merged = validatePluginInput(inputObject(manifest.projectParams, requiredParams(manifest)), { ...shared, ...overrides }, `project.scopes[${i}]`)
    return { name, ...Object.fromEntries(Object.keys(overrides).map(key => [key, merged[key]])) }
  })
  return { ...base, scopes: normalized }
}

/**
 * The parameters for one call: the chosen scope over the shared values, or the plain binding. `locale`: the language
 * of whoever calls, for the names of the scopes a refusal lists.
 */
function scopedParams(params, requested, locale) {
  if (!params.scopes) {
    if (requested !== undefined) throw appError('PLUGIN_SCOPE_INVALID', 400)
    return params
  }
  const { scopes, ...shared } = params
  if (requested === undefined && scopes.length === 1) return { ...shared, ...scopes[0] }
  const found = scopes.find(scope => scope.name === requested)
  if (!found) throw appError('PLUGIN_SCOPE_INVALID', 400, { name: String(requested), scopes: listed(locale, scopes.map(scope => scope.name)) }, { key: requested === undefined ? 'plugins.scope.required' : 'plugins.scope.unknown' })
  const { name: _name, ...overrides } = found
  return { ...shared, ...overrides }
}

function loadManifest(pluginId, manifestsDir) {
  if (!pluginIdPattern.test(pluginId) || pluginId === 'vault-docs') throw appError('PLUGIN_NOT_FOUND', 404)
  let manifest
  try { manifest = validateManifest(JSON.parse(readFileSync(join(manifestsDir, `${pluginId}.json`), 'utf8'))) }
  catch { throw appError('PLUGIN_NOT_FOUND', 404, null, { key: 'plugins.notFound.invalid' }) }
  if (manifest.id !== pluginId) throw appError('PLUGIN_MANIFEST_MISMATCH', 400)
  return manifest
}

export function validateProjectPluginParams(pluginId, params, manifestsDir = defaultDir) {
  return projectParams(loadManifest(pluginId, manifestsDir), params)
}

/** Whether the plugin binds credentials, i.e. saving needs the previous binding and the encryption key. */
export function pluginHasSecrets(pluginId, manifestsDir = defaultDir) {
  return secretKeys(loadManifest(pluginId, manifestsDir)).length > 0
}

const defaultPluginKey = createPluginKeyProvider()

/**
 * Binding parameters as submitted by the management page, ready to store. A credential is either new text (sealed
 * here) or { $keep: true } / left empty to keep the one already saved at the same place (shared, or the scope with the
 * same name). { $secret: true }, the mask a read hands back, keeps it too, so a binding read and resubmitted with one
 * scope added does not lose its credentials. Plain credentials are never stored.
 */
export async function prepareProjectPluginParams(pluginId, params, previous, { manifestsDir = defaultDir, getKey = defaultPluginKey } = {}) {
  const manifest = loadManifest(pluginId, manifestsDir), secrets = secretKeys(manifest)
  if (!secrets.length || !object(params)) return projectParams(manifest, params)
  let key
  const seal = async (value, kept, where, optional) => {
    if (typeof value === 'string' && value.trim()) return sealSecret(value.trim(), key ||= await getKey())
    // null clears an optional credential (e.g. going back to unauthenticated requests); a required one cannot be cleared.
    if (value === null && optional) return undefined
    if (value === undefined || value === '' || (object(value) && (value.$keep === true || value.$secret === true) && Object.keys(value).length === 1)) return isSealed(kept) ? kept : undefined
    throw invalidBinding('plugins.binding.secret', { where })
  }
  const sealAll = async (value, kept, where) => {
    const out = { ...value }
    for (const name of secrets) {
      const sealed = await seal(value[name], kept?.[name], `${where}.${name}`, manifest.projectParams[name].optional === true)
      if (sealed === undefined) delete out[name]
      else out[name] = sealed
    }
    return out
  }
  const old = object(previous) ? previous : {}
  const { scopes, ...shared } = params
  const result = await sealAll(shared, old, 'project')
  if (Array.isArray(scopes)) result.scopes = await Promise.all(scopes.map((scope, i) => object(scope)
    ? sealAll(scope, (old.scopes || []).find(item => item.name === String(scope.name ?? '').trim()), `project.scopes[${i}]`) : scope))
  else if (scopes !== undefined) result.scopes = scopes
  return projectParams(manifest, result)
}

/** A stored binding resubmitted as is: plain values again, each saved credential as { $keep: true }. */
export function keepPluginParams(stored, projectParams = {}) {
  if (!object(stored)) return stored
  const keep = value => Object.fromEntries(Object.entries(value).map(([key, item]) => [key, projectParams[key]?.secret ? { $keep: true } : item]))
  const { scopes, ...shared } = stored
  return { ...keep(shared), ...(Array.isArray(scopes) ? { scopes: scopes.map(scope => object(scope) ? keep(scope) : scope) } : {}) }
}

/** Whether a stored binding names this upstream project in its projectKey parameter, shared or in any scope. */
export function bindingHasKey(params, key, value) {
  if (!object(params)) return false
  const same = item => item !== undefined && item !== null && String(item) === String(value)
  return same(params[key]) || (Array.isArray(params.scopes) && params.scopes.some(scope => object(scope) && same(scope[key])))
}

/** Credentials never leave the server: management responses only learn that one is saved. */
export function maskPluginSecrets(params) {
  if (Array.isArray(params)) return params.map(maskPluginSecrets)
  if (isSealed(params)) return { $secret: true }
  if (object(params)) return Object.fromEntries(Object.entries(params).map(([key, value]) => [key, maskPluginSecrets(value)]))
  return params
}

/**
 * A stored binding as a system may read it back. Whatever sits under a name the manifest declares a credential is
 * masked, sealed or not and at any depth: a row saved before credentials were sealed, or one whose `scopes` is not the
 * list it should be, must not hand its plain text to a caller. An empty place stays empty: nothing is saved there.
 */
export function maskBindingParams(stored, projectParams = {}) {
  const mask = value => {
    if (Array.isArray(value)) return value.map(item => mask(item))
    if (isSealed(value)) return { $secret: true }
    if (!object(value)) return value
    return Object.fromEntries(Object.entries(value).map(([key, item]) =>
      [key, projectParams[key]?.secret && item !== undefined && item !== null && item !== '' ? { $secret: true } : mask(item)]))
  }
  return mask(stored)
}

/**
 * The project's own documents, the one plugin every project has. Its tools' inputs are the same in every language; what
 * an agent reads about them (name, descriptions, examples) is in the language of whoever it works for (builtinFor).
 */
const BUILTIN_ID = 'vault-docs'
const BUILTIN_TOOLS = [
  { name: 'search', input: inputObject({ query: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } }, limit: { type: 'integer', minimum: 1, maximum: 50, default: 10 }, company: { type: 'boolean', default: true } }, ['query']) },
  { name: 'browse', input: inputObject({ uri: { type: 'string' } }) },
  { name: 'read', input: inputObject({ uri: { type: 'string' }, offset: { type: 'integer', minimum: 0, default: 0 }, limit: { type: 'integer', minimum: -1, default: -1 } }, ['uri']) },
  // The types are stored values (context-tags.mjs), the same in every language.
  { name: 'import', input: inputObject({ title: { type: 'string' }, content: { type: 'string' }, type: { type: 'string', enum: CONTEXT_TYPES.filter(type => type !== '数据') }, author: { type: 'string' }, kind: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } }, confirmConflicts: { type: 'boolean', default: false } }, ['title', 'content', 'type', 'author']) },
]
const builtinFor = locale => {
  const examples = {
    search: [{ ask: t(locale, 'plugins.docs.example.searchAsk'), input: { query: t(locale, 'plugins.docs.example.searchQuery') } }],
    browse: [{ ask: t(locale, 'plugins.docs.example.browseAsk'), input: {} }],
  }
  return {
    id: BUILTIN_ID, name: t(locale, 'plugins.docs.name'), description: t(locale, 'plugins.docs.description'),
    keywords: [t(locale, 'plugins.docs.keyword.documents'), t(locale, 'plugins.docs.keyword.guidelines'), t(locale, 'plugins.docs.keyword.knowledgeBase')], available: true,
    tools: BUILTIN_TOOLS.map(tool => ({ name: tool.name, description: t(locale, `plugins.docs.tool.${tool.name}`), input: structuredClone(tool.input), examples: examples[tool.name] ?? [] })),
  }
}

/** ${NAME} is required from the environment; ${NAME:-fallback} uses the fallback when NAME is unset or empty. */
function resolveEnv(value, env, missing) {
  if (typeof value === 'string') return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_match, key, fallback) => {
    if (env[key] === undefined || env[key] === '') {
      if (fallback !== undefined) return fallback
      missing.add(key); return ''
    }
    return String(env[key])
  })
  if (Array.isArray(value)) return value.map(item => resolveEnv(item, env, missing))
  if (object(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolveEnv(item, env, missing)]))
  return value
}

/** {{potluck.*}}: the Potluck project's own id, name and client; an empty one (a department space has no client) counts as missing. */
const potluckFields = project => ({ projectId: project?.id || undefined, projectName: project?.name || undefined, client: project?.client || undefined })
/** What a project is told when it has no such field of its own, one sentence per field. */
const POTLUCK_MISSING = { projectId: 'plugins.project.noId', projectName: 'plugins.project.noName', client: 'plugins.project.noClient' }

function template(value, project, input, encode = false, potluck = {}) {
  if (typeof value === 'string') {
    const exact = value.match(/^\{\{(project|input|potluck)\.([\w]+)\}\}$/)
    const source = kind => kind === 'project' ? project : kind === 'input' ? input : potluck
    const lookup = (kind, key) => has(source(kind), key) ? source(kind)[key] : undefined
    if (exact && !encode && exact[1] !== 'potluck') return lookup(exact[1], exact[2])
    return value.replace(/\{\{(project|input|potluck)\.([\w]+)\}\}/g, (_match, kind, key) => {
      const result = lookup(kind, key)
      if (result === undefined) throw kind === 'potluck' ? appError('PLUGIN_PROJECT_FIELD_MISSING', 400, { field: key }, POTLUCK_MISSING[key] ? { key: POTLUCK_MISSING[key] } : undefined) : appError('PLUGIN_VALUE_MISSING', 400, { name: `${kind}.${key}` })
      return encode ? encodeURIComponent(String(result)) : String(result)
    })
  }
  if (Array.isArray(value)) return value.map(item => template(item, project, input, false, potluck))
  if (object(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, template(item, project, input, false, potluck)]))
  return value
}

/**
 * The manifest's request headers, filled from the binding. A header that names an optional parameter the project left
 * unset is not sent at all (no "Authorization: Bearer " with nothing after it).
 */
function requestHeaders(manifest, project, potluck) {
  const unset = value => [...String(value).matchAll(/\{\{project\.(\w+)\}\}/g)]
    .some(([, key]) => manifest.projectParams[key]?.optional === true && (project[key] === undefined || project[key] === ''))
  return Object.fromEntries(Object.entries(manifest.adapter.headers || {}).filter(([, value]) => !unset(value))
    .map(([name, value]) => [name, String(template(value, project, {}, false, potluck))]))
}

/** Reads the project's calendar feed and answers one `list_events` call (see server/plugin-ics.mjs). */
async function icsAdapter({ manifest, tool, project, input, signal, potluck, env }) {
  const address = template(manifest.adapter.url, project, {}, false, potluck)
  const request = template(tool.request, project, input, false, potluck), window = calendarWindow(request)
  const text = await fetchCalendar(address, { headers: requestHeaders(manifest, project, potluck), signal, env, maxBytes: manifest.adapter.maxBytes })
  return queryCalendar(text, request, window)
}

async function httpAdapter({ manifest, tool, project, input, signal, potluck }) {
  const base = new URL(manifest.adapter.baseUrl)
  const path = template(tool.request.path, project, input, true, potluck)
  const url = new URL(base.toString().replace(/\/$/, '') + path)
  if (url.origin !== base.origin || !['http:', 'https:'].includes(url.protocol)) throw new Error('无效的上游地址')
  for (const [key, value] of Object.entries(template(tool.request.query || {}, project, input, false, potluck))) if (value !== undefined) url.searchParams.set(key, typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value))
  const body = template(tool.request.body, project, input, false, potluck)
  const response = await fetch(url, { method: tool.request.method, headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...requestHeaders(manifest, project, potluck) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal, redirect: 'error' })
  if (!response.ok) {
    // Keep the upstream's short reason (e.g. "content changed, reread") so the agent can react; never the raw body.
    let reason = ''
    // The first of the usual places that holds text: some APIs say { error: true, reason: "..." }.
    try { const data = JSON.parse((await response.text()).slice(0, 4096)); reason = String([data.error, data.detail, data.msg, data.message, data.reason].find(item => typeof item === 'string' && item) ?? '').slice(0, 200) } catch { /* not JSON */ }
    throw Object.assign(new Error('上游请求失败'), { upstreamStatus: response.status, upstreamReason: reason })
  }
  return response.json()
}

const builtinAdapters = { http: httpAdapter, ics: icsAdapter }

function dropSensitive(value, denied) {
  if (Array.isArray(value)) return value.map(item => dropSensitive(item, denied))
  if (object(value)) return Object.fromEntries(Object.entries(value).filter(([key]) => !denied.has(key.toLowerCase())).map(([key, item]) => [key, dropSensitive(item, denied)]))
  return value
}

/** The fields a caller wants kept, as paths: text set apart by commas, or a list. Asking for none trims nothing. */
function fieldPaths(value) {
  if (value === undefined || value === null) return null
  const parts = typeof value === 'string' ? value.split(/[,，]/) : strings(value) ? value : null
  if (!parts) throw appError('PLUGIN_FIELDS_INVALID', 400)
  const paths = [...new Set(parts.map(part => part.trim()).filter(Boolean))]
  if (!paths.length) return null
  if (paths.length > FIELDS_MAX) throw appError('PLUGIN_FIELDS_INVALID', 400, { max: FIELDS_MAX }, { key: 'plugins.fields.tooMany' })
  const bad = paths.find(path => path.length > 200 || path.split('.').some(key => !key))
  if (bad !== undefined) throw appError('PLUGIN_FIELDS_INVALID', 400, { path: bad.slice(0, 60) }, { key: 'plugins.fields.path' })
  return paths
}

/**
 * Only what was asked for of each row, so an answer of hundreds of metrics need not all travel to an agent that wants
 * two. A path names a field, or a field inside one ("trend.name"); where it passes through a list it names that field
 * of every item. A row's own field whose name has a dot in it is matched whole. `missing` are the paths at which no
 * row had anything: most likely misspelt, and worth telling the caller rather than answering with nothing.
 */
function pickFields(rows, paths) {
  // true keeps a field whole; a node keeps the named fields inside it. No prototype: a path is the caller's text.
  const wanted = Object.create(null)
  for (const path of paths) {
    const keys = path.split('.')
    let at = wanted
    for (const [i, key] of keys.entries()) {
      if (i === keys.length - 1) at[key] = true
      else if (at[key] === true) break
      else at = at[key] ??= Object.create(null)
    }
  }
  const keep = (value, want) => {
    if (want === true) return value
    if (Array.isArray(value)) {
      const kept = value.map(item => keep(item, want)).filter(item => item !== undefined)
      return kept.length || !value.length ? kept : undefined
    }
    if (!object(value)) return undefined
    const inside = Object.entries(want).filter(([key]) => has(value, key)).map(([key, inner]) => [key, keep(value[key], inner)]).filter(([, kept]) => kept !== undefined)
    return inside.length ? Object.fromEntries(inside) : undefined
  }
  const reaches = (value, keys) => !keys.length ? value !== undefined
    : Array.isArray(value) ? value.some(item => reaches(item, keys)) : object(value) && has(value, keys[0]) && reaches(value[keys[0]], keys.slice(1))
  const dotted = paths.filter(path => path.includes('.'))
  return {
    rows: rows.map(row => ({ ...keep(row, wanted), ...Object.fromEntries(dotted.filter(path => has(row, path)).map(path => [path, row[path]])) })),
    missing: rows.length ? paths.filter(path => !rows.some(row => has(row, path) || reaches(row, path.split('.')))) : [],
  }
}

/** { time: [t1, t2], temp: [a, b] } as [{ time: t1, temp: a }, { time: t2, temp: b }]; anything else is left to fail. */
function columnRows(value) {
  if (!object(value)) return value
  const columns = Object.entries(value)
  if (columns.some(([, column]) => !Array.isArray(column)) || new Set(columns.map(([, column]) => column.length)).size > 1) return value
  return Array.from({ length: columns[0]?.[1].length ?? 0 }, (_x, i) => Object.fromEntries(columns.map(([key, column]) => [key, column[i]])))
}

function outputRows(payload, manifest, tool, project) {
  const selected = tool.output.rows ? tool.output.rows.split('.').reduce((value, key) => object(value) && has(value, key) ? value[key] : undefined, payload) : payload
  // Detail endpoints return one object; the public data-tool envelope always contains rows.
  const raw = tool.output.single && object(selected) ? [selected] : tool.output.columnar ? columnRows(selected) : selected
  if (!Array.isArray(raw) || raw.some(row => !object(row))) throw appError('PLUGIN_UPSTREAM_INVALID', 502)
  for (const row of raw) for (const key of tool.output.scopeFields || []) {
    if (row[key] == null || project[key] == null || String(row[key]) !== String(project[key])) throw appError('PLUGIN_RECORD_NOT_IN_PROJECT', 404)
  }
  const denied = new Set(manifest.sensitive.dropFields.map(field => field.toLowerCase()))
  const rows = raw.slice(0, manifest.limits.maxRows).map(row => dropSensitive(Object.fromEntries(tool.output.fields.filter(field => has(row, field)).map(field => [field, row[field]])), denied))
  const metadata = {}
  for (const key of tool.output.metadata || []) {
    const value = payload?.[key]
    if (value === undefined) continue
    const valid = ['page', 'size'].includes(key) ? Number.isSafeInteger(value) && value >= 1 && (key !== 'size' || value <= 50)
      : key === 'total' ? Number.isSafeInteger(value) && value >= 0
      : ['hasMore', 'complete'].includes(key) ? typeof value === 'boolean'
      : (key === 'sourceUpdatedAt' && value === null) || (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value)))
    if (!valid) throw appError('PLUGIN_UPSTREAM_INVALID', 502, null, { key: 'plugins.upstream.metadata' })
    metadata[key] = value
  }
  return { rows, count: rows.length, truncated: raw.length > rows.length, ...(tool.output.metadata ? { metadata } : {}) }
}

export function createVaultPluginRegistry({ manifestsDir = defaultDir, bindings = { list: async () => [] }, adapters = {}, env = process.env, getKey = defaultPluginKey } = {}) {
  const manifests = new Map()
  for (const file of readdirSync(manifestsDir).filter(file => file.endsWith('.json')).sort()) {
    try {
      const raw = validateManifest(JSON.parse(readFileSync(join(manifestsDir, file), 'utf8')))
      if (file !== `${raw.id}.json` || manifests.has(raw.id)) throw new Error('插件 id 重复或与文件名不一致')
      const missing = new Set(), manifest = resolveEnv(raw, env, missing)
      manifests.set(raw.id, { manifest, available: !missing.size, ...(missing.size ? { unavailable: { env: [...missing] } } : {}) })
    } catch {
      // Never log manifest contents: headers may contain credentials.
      console.error(JSON.stringify({ event: 'vault.plugin.invalid', file, error: '清单无效，已跳过' }))
    }
  }
  const isOn = binding => binding.enabled === true || binding.enabled === 1
  /** Bound and switched on, plus every autoEnable plugin the project has not switched off. */
  async function enabled(projectId) {
    const stored = await bindings.list(projectId), named = new Set(stored.map(binding => binding.pluginId))
    const automatic = [...manifests.values()].filter(({ manifest }) => manifest.autoEnable && !named.has(manifest.id))
      .map(({ manifest }) => ({ pluginId: manifest.id, params: {}, enabled: true, auto: true }))
    return [...stored.filter(isOn), ...automatic]
  }
  function boundEntry(binding) {
    const entry = manifests.get(binding.pluginId)
    if (!entry) return null
    try { return { ...entry, params: projectParams(entry.manifest, binding.params) } }
    catch { return { ...entry, available: false, unavailable: { binding: true } } }
  }
  /** Why a plugin cannot be used, as its error says it: environment variables the server lacks, or the project's binding. */
  const unavailableError = (entry, locale) => entry.unavailable?.env
    ? appError('PLUGIN_UNAVAILABLE', 503, { count: entry.unavailable.env.length, names: listed(locale, entry.unavailable.env) })
    : appError('PLUGIN_UNAVAILABLE', 503, null, { key: 'plugins.unavailable.binding' })
  const reasonOf = (entry, locale) => entry.unavailable ? errorMessage(unavailableError(entry, locale), locale) : undefined
  function publicEntry(entry, locale) {
    const { manifest, available, params } = entry, reason = reasonOf(entry, locale)
    const { id, keywords } = manifest, name = pluginWords(manifest.name, locale), description = pluginWords(manifest.description, locale)
    const scopes = params?.scopes?.map(scope => scope.name)
    // With several scopes the caller names one per call; list them in every tool's input.
    const withScope = input => scopes ? { ...input, properties: { ...input.properties, scope: { type: 'string', enum: scopes, description: t(locale, 'plugins.tool.scope', { count: scopes.length }) } },
      ...(scopes.length > 1 ? { required: [...(input.required || []), 'scope'] } : {}) } : input
    // Every data tool can be asked for less: the fields it returns at the top are named, so they need not be guessed.
    const withFields = (input, output) => ({ ...input, properties: { ...input.properties, fields: { type: 'string',
      description: t(locale, 'plugins.tool.fields', { fields: listed(locale, output.fields) }) } } })
    return { id, name, description, keywords, available, ...(reason ? { reason } : {}), ...(scopes ? { scopes } : {}),
      tools: manifest.tools.map(({ name, description, input, examples, output }) => ({ name, description: pluginWords(description, locale), input: withFields(withScope(schemaIn(input, locale)), output), examples })) }
  }
  const registry = {
    /**
     * Registered plugins and the project parameters each needs, for the management page. `locale`: the language a
     * plugin's `reason` (why it cannot be used) and its words are said in, the language of the request; its words come
     * in every language as well (nameIn, descriptionIn, ownerIn, a parameter's titleIn and descriptionIn), so the page
     * says them in its own language after a switch.
     */
    catalog(locale) {
      const param = spec => ({ ...schemaIn(spec, locale), ...(has(spec, 'title') ? { titleIn: wordsIn(spec.title) } : {}), ...(has(spec, 'description') ? { descriptionIn: wordsIn(spec.description) } : {}) })
      return [...manifests.values()].map(entry => {
        const { manifest, available } = entry, reason = reasonOf(entry, locale)
        return {
          id: manifest.id, name: pluginWords(manifest.name, locale), description: pluginWords(manifest.description, locale), owner: pluginWords(manifest.owner, locale),
          nameIn: wordsIn(manifest.name), descriptionIn: wordsIn(manifest.description), ownerIn: wordsIn(manifest.owner),
          projectParams: Object.fromEntries(Object.entries(structuredClone(manifest.projectParams ?? {})).map(([key, spec]) => [key, param(spec)])), systems: [...(manifest.systems ?? [])], autoEnable: manifest.autoEnable === true,
          ...(manifest.projectKey ? { projectKey: manifest.projectKey } : {}), available, ...(reason ? { reason } : {}),
        }
      })
    },
    // What an agent reads about the plugins (descriptions, why one is off) is in the language of the person it works for.
    async capabilities(scope, documents) {
      const locale = readerLocale(scope.principal)
      const plugins = (await enabled(scope.project.id)).map(boundEntry).filter(Boolean).map(entry => publicEntry(entry, locale))
      return { documents, plugins: [builtinFor(locale), ...plugins] }
    },
    async suggestedTools(scope, query) {
      const locale = readerLocale(scope?.principal)
      const text = query.normalize('NFC').toLowerCase(), suggestions = []
      for (const binding of await enabled(scope.project.id)) {
        const entry = boundEntry(binding)
        if (!entry?.available) continue
        const manifest = entry.manifest, keyword = manifest.keywords.find(word => word && text.includes(word.toLowerCase()))
        for (const tool of manifest.tools) {
          const example = tool.examples.find(example => text.includes(example.ask.toLowerCase()) || example.ask.toLowerCase().includes(text))
          if (keyword || example) suggestions.push({ plugin: manifest.id, tool: tool.name, reason: example ? t(locale, 'plugins.suggest.example', { ask: example.ask }) : t(locale, 'plugins.suggest.keyword', { keyword }) })
          if (suggestions.length === 3) return suggestions
        }
      }
      return suggestions
    },
    async call(scope, pluginId, toolName, body, context) {
      const started = Date.now(), locale = readerLocale(scope.principal)
      let rows = 0, ok = false
      try {
        if (pluginId === BUILTIN_ID) {
          const tool = BUILTIN_TOOLS.find(tool => tool.name === toolName)
          if (!tool) throw appError('PLUGIN_TOOL_NOT_FOUND', 404)
          const result = await context[toolName](scope, validatePluginInput(tool.input, body === undefined ? {} : body))
          rows = (result.resources || result.entries || []).length; ok = true
          return result
        }
        const binding = (await enabled(scope.project.id)).find(binding => binding.pluginId === pluginId), entry = binding && boundEntry(binding)
        if (!entry) throw appError('PLUGIN_NOT_ENABLED', 404)
        const { manifest } = entry, tool = manifest.tools.find(tool => tool.name === toolName)
        if (!tool) throw appError('PLUGIN_TOOL_NOT_FOUND', 404)
        if (!entry.available) throw unavailableError(entry, locale)
        if (object(body) && Object.keys(body).some(key => has(manifest.projectParams, key))) throw invalidInput('plugins.input.projectParam')
        const { scope: requestedScope, fields: requestedFields, ...rest } = object(body) ? body : {}
        const wantedFields = fieldPaths(requestedFields)
        const project = { ...scopedParams(entry.params, requestedScope, locale) }
        for (const name of secretKeys(manifest)) if (isSealed(project[name])) project[name] = openSecret(project[name], await getKey())
        const input = validatePluginInput(tool.input, body === undefined ? {} : object(body) ? rest : body), controller = new AbortController()
        let timer, payload
        try {
          const adapter = adapters[manifest.adapter.kind] || builtinAdapters[manifest.adapter.kind]
          payload = await Promise.race([
            Promise.resolve().then(() => adapter({ manifest, tool, input, project, scope, signal: controller.signal, potluck: potluckFields(scope.project), env })),
            new Promise((_resolve, reject) => { timer = setTimeout(() => { reject(appError('PLUGIN_TIMEOUT', 504)); controller.abort() }, manifest.limits.timeoutMs) }),
          ])
        } catch (error) {
          if (controller.signal.aborted) throw appError('PLUGIN_TIMEOUT', 504)
          // Our own refusal before anything was sent (e.g. a department space has no client for {{potluck.client}}).
          if (error?.statusCode && error.upstreamStatus === undefined) throw error
          // The upstream's own short reason goes along as it said it, in whatever language it speaks.
          const status = error?.upstreamStatus, reason = error?.upstreamReason || ''
          if ([400, 404, 409, 422].includes(status)) throw appError('PLUGIN_UPSTREAM_REFUSED', status === 400 ? 422 : status, { status, ...(reason ? { reason } : {}) }, reason ? { key: 'plugins.upstream.refusedReason' } : undefined)
          // The upstream's reason tells "wrong key" apart from "account not authorized in that system".
          if ([401, 403].includes(status)) throw appError('PLUGIN_UPSTREAM_DENIED', 502, { status, ...(reason ? { reason } : {}) }, reason ? { key: 'plugins.upstream.deniedReason' } : undefined)
          throw appError('PLUGIN_UPSTREAM_FAILED', 502)
        } finally { clearTimeout(timer) }
        const result = outputRows(payload, manifest, tool, project)
        rows = result.count; ok = true
        // Trimmed last: what the plugin may show at all is settled above, the caller only chooses less of it.
        const picked = wantedFields && pickFields(result.rows, wantedFields)
        if (picked) Object.assign(result, { rows: picked.rows, fields: { requested: wantedFields, ...(picked.missing.length ? { missing: picked.missing } : {}) } })
        return { ...result, source: { plugin: pluginId, tool: toolName, ...(requestedScope !== undefined || entry.params.scopes ? { scope: requestedScope ?? entry.params.scopes[0].name } : {}), fetchedAt: new Date().toISOString() } }
      } finally {
        console.info(JSON.stringify({ event: 'vault.plugin.call', projectId: scope.project.id, plugin: pluginId, tool: toolName, rows, ms: Date.now() - started, ok, inputKeys: object(body) ? Object.keys(body) : [] }))
      }
    },
  }
  return registry
}
