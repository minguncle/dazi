import { locale, t } from '@/i18n'
import { LocalizedError } from '@/i18n/problem'
import type { PluginWords, ProjectPlugin } from './knowledge-base-project-types'

/**
 * A plugin's words (its name, description, owner, a parameter's title and description) in the page's language now: the
 * server sends every language's beside the request's own, so a switch says them anew; an older server sends one only.
 */
export const pluginText = (words: PluginWords | undefined, fallback = '') => words?.[locale.value] || fallback
/** What a parameter is called on the page: its title, else its key. */
export const paramTitle = (spec: ProjectPlugin['projectParams'][string], key: string) => pluginText(spec.titleIn, spec.title) || key

// Plugin form: one row per registered plugin; values stay text and are typed on submit.
// A binding may also hold several named scopes (e.g. one per account or repository) that override some parameters.
// Credentials (secret parameters) are never sent back: the server only says one is saved, and a blank field keeps it.
// An optional parameter may be left blank; a saved optional credential can be cleared (sent as null).
export type ScopeRow = { name: string; values: Record<string, string>; saved: Record<string, boolean> }
export type PluginFormRow = { enabled: boolean; values: Record<string, string>; saved: Record<string, boolean>; cleared: Record<string, boolean>; scopes: ScopeRow[] }
const savedSecret = (value: unknown) => !!value && typeof value === 'object' && (value as { $secret?: unknown }).$secret === true
const shown = (value: unknown) => value === undefined || savedSecret(value) ? '' : String(value)
const savedKeys = (p: ProjectPlugin, values: Record<string, unknown>) => Object.fromEntries(Object.keys(p.projectParams).map(key => [key, savedSecret(values[key])]))
export function pluginFormRow(p: ProjectPlugin): PluginFormRow {
  const bound = p.binding?.params ?? {}, scopes = Array.isArray(bound.scopes) ? bound.scopes as Record<string, unknown>[] : []
  return {
    enabled: p.binding?.enabled ?? false,
    values: Object.fromEntries(Object.entries(p.projectParams).map(([key, spec]) => [key, bound[key] !== undefined ? shown(bound[key]) : scopes.length || spec.secret ? '' : String(spec.default ?? '')])),
    saved: savedKeys(p, bound),
    cleared: {},
    scopes: scopes.map(scope => ({ name: String(scope.name ?? ''), values: Object.fromEntries(Object.keys(p.projectParams).map(key => [key, shown(scope[key])])), saved: savedKeys(p, scope) })),
  }
}
export function addScope(row: PluginFormRow, params: Record<string, unknown>) {
  row.scopes.push({ name: '', values: Object.fromEntries(Object.keys(params).map(key => [key, ''])), saved: {} })
}
export function removeScope(row: PluginFormRow, index: number) { row.scopes.splice(index, 1) }
/** Marks a saved optional credential to be removed on save, or undoes that; typing a new value replaces it instead. */
export function toggleClear(row: PluginFormRow, key: string) { row.cleared[key] = !row.cleared[key]; if (row.cleared[key]) row.values[key] = '' }
/** The hint shown in an empty field: what is saved, what an empty field means, or the default. Called where it is drawn. */
export function paramPlaceholder(spec: ProjectPlugin['projectParams'][string], saved: boolean, cleared = false) {
  if (spec.secret && saved) return cleared ? t('plugins.placeholder.clearing') : t('plugins.placeholder.saved')
  if (spec.optional) return t('plugins.placeholder.optional')
  return spec.default !== undefined && spec.default !== '' ? t('plugins.placeholder.default', { value: String(spec.default) }) : ''
}
/** A parameter's text as its type; `scope` names the scope it was typed in, if any. */
function typed(p: ProjectPlugin, key: string, text: string, scope?: string) {
  const spec = p.projectParams[key]!
  if (spec.type === 'integer' || spec.type === 'number') {
    const number = Number(text)
    if (!text || !Number.isFinite(number) || (spec.type === 'integer' && !Number.isInteger(number))) {
      throw scope === undefined ? new LocalizedError('plugins.invalid.number', { plugin: pluginText(p.nameIn, p.name), key }) : new LocalizedError('plugins.invalid.scopeNumber', { plugin: pluginText(p.nameIn, p.name), scope, key })
    }
    return number
  }
  return spec.type === 'boolean' ? text === 'true' : text
}
export function pluginParams(p: ProjectPlugin, row: PluginFormRow): Record<string, unknown> {
  const params: Record<string, unknown> = {}
  const scopes = (row?.scopes ?? []).filter(scope => scope.name.trim() || Object.values(scope.values).some(v => v.trim()))
  for (const [key, spec] of Object.entries(p.projectParams)) {
    const text = (row?.values[key] ?? '').trim()
    // With scopes, a parameter left blank here must come from every scope (the server checks each one).
    if (text) params[key] = typed(p, key, text)
    else if (spec.optional && spec.secret && row?.saved[key] && row?.cleared?.[key]) params[key] = null
    else if (spec.secret && row?.saved[key]) params[key] = { $keep: true }
    else if (scopes.length || spec.optional) continue
    else if (spec.type === 'boolean') params[key] = false
    else if (spec.default !== undefined) params[key] = spec.default
    else throw new LocalizedError('plugins.invalid.required', { plugin: pluginText(p.nameIn, p.name), key })
  }
  if (scopes.length) {
    params.scopes = scopes.map((scope, i) => {
      const name = scope.name.trim()
      if (!name) throw new LocalizedError('plugins.invalid.scopeName', { plugin: pluginText(p.nameIn, p.name), index: i + 1 })
      const overrides = Object.entries(scope.values).filter(([, v]) => v.trim()).map(([key, v]) => [key, typed(p, key, v.trim(), name)])
      const kept = Object.keys(p.projectParams).filter(key => p.projectParams[key]!.secret && scope.saved[key] && !scope.values[key]?.trim()).map(key => [key, { $keep: true }])
      return { name, ...Object.fromEntries([...overrides, ...kept]) }
    })
  }
  return params
}
