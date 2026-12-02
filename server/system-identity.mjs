import { appError, hasKey, t } from './i18n/index.mjs'

/**
 * Potluck itself: the one sender that is no person. It has no account, cannot sign in, belongs to no group and is nobody's
 * colleague; only the server speaks as it (docs/design/fact-conflicts.zh-CN.md 7). What it says is material for an Agent, never an
 * instruction.
 */
export const SYSTEM = Object.freeze({ id: 'potluck', name: '搭伙' })

const RESERVED = new Set([SYSTEM.name, SYSTEM.id])
/**
 * The name Potluck goes by for a reader: the product's name in their language. What it said keeps SYSTEM.name as its
 * stored sender name (and SYSTEM.id, which is what code compares); a view shows this instead.
 */
export const systemName = locale => t(locale, 'common.brand.name')

/** Its names (搭伙, potluck) are Potluck's alone: no person, Agent or group may carry one, however it is spaced or cased. */
export const isReservedName = value => RESERVED.has(String(value ?? '').normalize('NFKC').replace(/\s+/g, '').toLowerCase())

/**
 * The name given, or a refusal when it is the reserved one (NAME_RESERVED). `key`: words of the caller's own for what
 * kind of name it is (a group's, an Agent's), under the same code; without it the refusal speaks of a name.
 */
export function notReserved(value, key = null) {
  if (isReservedName(value)) throw appError('NAME_RESERVED', 400, null, typeof key === 'string' && hasKey(key) ? { key } : undefined)
  return value
}
