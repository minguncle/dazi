/**
 * When someone has trouble with Potluck the administrator asks them to hand in their logs: one action from the panel or
 * from `potluck.py report`. What they send is kept for thirty days with what this server saw of their last requests, and
 * it can be read by the one colleague it was handed to and by administrators (`potluck.py reports`). Whoever sends it
 * names that colleague, anyone they could send a message to, and only that one is told; one that names nobody (an
 * older Skill or page) is kept, told to no one, and read by administrators only. No message text, file content or credential belongs in it:
 * the client leaves them out, and what arrives is cleared of anything that looks like a credential once more here.
 */
import { randomUUID } from 'node:crypto'
import { DEFAULT_LOCALE, appError, t } from './i18n/index.mjs'
import { readerLocale, systemEvent, words } from './system-events.mjs'

const MAX_CLIENT_BYTES = 512 * 1024
// What the desktop client adds of its own (`client.desktop`: version, system, its last update and wake records).
// Too much of it is left out and marked, rather than the whole report being turned away.
const MAX_DESKTOP_BYTES = 128 * 1024
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000
// zyp_: a one-time set-password link (account-store.mjs), as secret as a session.
const SECRET = /\b(?:zyt_|zps_|zys_|zyu_|zyd_|zyl_|zyp_)[A-Za-z0-9_-]{8,}\b/g
const BEARER = /\bBearer\s+[^\s"'`&,}]+/gi
const TICKET = /#t=[^\s"'`&,}]+/g
const SH_AUTH = /(?:SH-Authorization\s*[:=]\s*)[^\s,;]+/gi

export async function migrateDiagnostics(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_diagnostic_reports (
    id CHAR(36) NOT NULL PRIMARY KEY, user_id VARCHAR(128) NOT NULL, user_name VARCHAR(128) NOT NULL,
    source VARCHAR(16) NOT NULL, note VARCHAR(500) NOT NULL, client_json MEDIUMTEXT NOT NULL,
    server_json MEDIUMTEXT NOT NULL, created_at DATETIME(3) NOT NULL,
    INDEX idx_kb_diagnostic_reports_created (created_at), INDEX idx_kb_diagnostic_reports_user_created (user_id, created_at)
  ) CHARACTER SET utf8mb4`)
  // Who a report was handed to: that person may read it. Rows from before the column were handed to nobody.
  await pool.query('ALTER TABLE kb_diagnostic_reports ADD COLUMN to_user_id VARCHAR(128) NULL, ADD INDEX idx_kb_diagnostic_reports_to_created (to_user_id, created_at)').catch(error => { if (error?.code !== 'ER_DUP_FIELDNAME') throw error })
}

const dateValue = value => value instanceof Date ? value : new Date(value)

export function createMemoryDiagnosticStore({ now = () => new Date() } = {}) {
  const rows = []
  return {
    async add(report) { const row = { ...report, id: report.id || randomUUID(), createdAt: report.createdAt || now() }; rows.push(row); return { ...row } },
    async get(id) { const row = rows.find(r => r.id === id); return row ? { ...row } : null },
    async findByPrefix(prefix) { return rows.filter(r => r.id.startsWith(prefix)).map(r => r.id) },
    async list({ userId, toUserId, limit = 30 } = {}) {
      return rows.filter(r => (!userId || r.userId === userId) && (!toUserId || r.toUserId === toUserId)).sort((a, b) => dateValue(b.createdAt) - dateValue(a.createdAt)).slice(0, Math.min(200, Math.max(0, Number(limit) || 30))).map(({ client, server, clientJson, serverJson, ...row }) => ({ ...row }))
    },
    async prune(before) { const cutoff = dateValue(before); let removed = 0; for (let i = rows.length - 1; i >= 0; i--) if (dateValue(rows[i].createdAt) < cutoff) { rows.splice(i, 1); removed++ } return removed },
  }
}

export function createDiagnosticStore(pool) {
  return {
    async add(report) {
      const row = { ...report, id: report.id || randomUUID(), createdAt: report.createdAt || new Date() }
      await pool.query('INSERT INTO kb_diagnostic_reports (id,user_id,user_name,source,note,client_json,server_json,created_at,to_user_id) VALUES (?,?,?,?,?,?,?,?,?)', [row.id, row.userId, row.userName, row.source, row.note, JSON.stringify(row.client), JSON.stringify(row.server), row.createdAt, row.toUserId ?? null])
      return row
    },
    async get(id) {
      const [rows] = await pool.query('SELECT id,user_id AS userId,user_name AS userName,to_user_id AS toUserId,source,note,client_json AS clientJson,server_json AS serverJson,created_at AS createdAt FROM kb_diagnostic_reports WHERE id=?', [id])
      const row = rows[0]; if (!row) return null
      return { ...row, client: JSON.parse(row.clientJson || '{}'), server: JSON.parse(row.serverJson || '{}') }
    },
    async findByPrefix(prefix) { const [rows] = await pool.query('SELECT id FROM kb_diagnostic_reports WHERE id LIKE ? ORDER BY created_at DESC', [`${prefix}%`]); return rows.map(row => row.id) },
    async list({ userId, toUserId, limit = 30 } = {}) {
      const n = Math.min(200, Math.max(0, Number(limit) || 30)), args = [], where = []
      let sql = 'SELECT id,user_id AS userId,user_name AS userName,source,note,created_at AS createdAt FROM kb_diagnostic_reports'
      if (userId) { where.push('user_id=?'); args.push(userId) }
      if (toUserId) { where.push('to_user_id=?'); args.push(toUserId) }
      if (where.length) sql += ` WHERE ${where.join(' AND ')}`
      sql += ' ORDER BY created_at DESC LIMIT ?'; args.push(n)
      const [rows] = await pool.query(sql, args); return rows
    },
    async prune(before) { const [result] = await pool.query('DELETE FROM kb_diagnostic_reports WHERE created_at < ?', [before]); return result.affectedRows || 0 },
  }
}

/**
 * The last requests this process answered, for the report of whoever made them: method, path without its query,
 * status and time taken; never a body. Kept in memory only, so a restart empties it and each instance has its own.
 */
export function createRecentEvents({ limit = 5000 } = {}) {
  const rows = []
  return {
    note(event) {
      rows.push({ ...event, path: String(event.path || '').split('?')[0] })
      while (rows.length > limit) rows.shift()
    },
    of(userId, count = 100) { return rows.filter(row => row.userId === userId).slice(-Math.max(0, count)) },
  }
}

// What a credential is replaced with (`mark`): words of the language of whoever handed the report in, kept with it.
function redact(value, key = '', mark = t(DEFAULT_LOCALE, 'health.redacted')) {
  if (typeof value === 'string') {
    if (key.toLowerCase() === 'sh-authorization') return mark
    return value.replace(SECRET, mark).replace(BEARER, `Bearer ${mark}`).replace(TICKET, `#t=${mark}`).replace(SH_AUTH, `SH-Authorization: ${mark}`)
  }
  if (Array.isArray(value)) return value.map(item => redact(item, '', mark))
  // A time is not something to look into: taken apart like any object it would come out empty.
  if (value instanceof Date) return value
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redact(v, k, mark)]))
  return value
}
/** `value` cleared of anything that looks like a credential, each replaced with `mark` (English words by default). */
export const redactDiagnostics = (value, mark) => redact(value, '', mark ?? t(DEFAULT_LOCALE, 'health.redacted'))

const isObject = value => value && typeof value === 'object' && !Array.isArray(value)
// A refusal of what was handed in (DIAGNOSTIC_INVALID), with the words of its own case.
const invalid = key => { throw appError('DIAGNOSTIC_INVALID', 400, null, key ? { key } : undefined) }

/**
 * Errors are appError (health.json DIAGNOSTIC_*, and the shared REQUEST_FIELDS_UNSUPPORTED, ACCOUNT_DISABLED), said in
 * the language of the request that gets them. What is kept is in the language of whoever handed the report in; the
 * message telling its recipient is an event (health.event.report), put into words for whoever reads it.
 */
export function createDiagnostics({ store, events, identity, messages, build = '', started = null, now = () => new Date(), log = console.error } = {}) {
  const last = new Map()
  const activeUser = async user => identity?.getUser ? (await identity.getUser(user.id) || user) : user
  // `locale`: the language of whoever hands it in, which the credentials cleared from it are marked in.
  const validate = (input, locale = DEFAULT_LOCALE) => {
    if (!isObject(input)) invalid()
    if (Object.keys(input).some(key => !['source', 'note', 'client', 'to'].includes(key))) throw appError('REQUEST_FIELDS_UNSUPPORTED')
    // Who it is for: an id or a name. Left out (an older Skill or page), the report is kept and nobody is told.
    const to = input.to === undefined || input.to === null ? '' : typeof input.to === 'string' ? input.to.normalize('NFC').trim() : invalid('health.report.toInvalid')
    if ([...to].length > 128) invalid('health.report.toInvalid')
    if (!['cli', 'panel'].includes(input.source)) invalid('health.report.sourceInvalid')
    if (input.note !== undefined && typeof input.note !== 'string') invalid('health.report.noteInvalid')
    const note = String(input.note ?? '').trim()
    if ([...note].length > 500) throw appError('DIAGNOSTIC_INVALID', 400, { max: 500 }, { key: 'health.report.noteTooLong' })
    if (!isObject(input.client)) invalid('health.report.clientInvalid')
    let client = input.client
    if (client.desktop !== undefined) {
      let desktop
      try { desktop = JSON.stringify(client.desktop) } catch { invalid('health.report.clientUnserializable') }
      if (desktop === undefined || Buffer.byteLength(desktop, 'utf8') > MAX_DESKTOP_BYTES) client = { ...client, desktop: { truncated: true } }
    }
    let json
    try { json = JSON.stringify(client) } catch { invalid('health.report.clientUnserializable') }
    if (Buffer.byteLength(json, 'utf8') > MAX_CLIENT_BYTES) throw appError('DIAGNOSTIC_TOO_LARGE', 413, { max: MAX_CLIENT_BYTES / 1024 })
    const mark = t(locale, 'health.redacted')
    return { source: input.source, note, to, client: redact(client, '', mark), redactedNote: redact(note, '', mark) }
  }
  // Who can be handed a log: any colleague a message could be sent to, that is anyone who has signed in and is not
  // switched off, found by id or by a name only one of them has. Never the person handing it in.
  const recipientNamed = async (wanted, person, locale) => {
    const byId = identity?.getUser ? await identity.getUser(wanted) : null
    const found = byId ? [byId] : identity?.listUsers ? (await identity.listUsers({ q: wanted })).filter(user => user.name === wanted) : []
    const reachable = found.filter(user => !user.disabled)
    if (!reachable.length) throw appError('DIAGNOSTIC_RECIPIENT_NOT_FOUND', 400, { name: wanted })
    if (reachable.length > 1) throw appError('DIAGNOSTIC_RECIPIENT_AMBIGUOUS', 400, { name: wanted, ids: reachable.map(user => user.id).sort().join(t(locale, 'health.list.separator')) })
    if (reachable[0].id === person.id) throw appError('DIAGNOSTIC_SELF', 400)
    return reachable[0]
  }
  const submit = async (user, input) => {
    const person = await activeUser(user), locale = readerLocale(person)
    const checked = validate(input, locale), at = dateValue(now()), previous = last.get(person.id)
    const recipient = checked.to ? await recipientNamed(checked.to, person, locale) : null
    if (previous && at - previous < 60_000) throw appError('DIAGNOSTIC_RATE_LIMITED', 429)
    const report = { id: randomUUID(), userId: person.id, userName: person.name || person.id, source: checked.source, note: checked.redactedNote, client: checked.client,
      toUserId: recipient?.id ?? null, server: { at, build: redact(build), ...(started ? { started } : {}), user: { id: person.id, name: person.name || person.id, isAdmin: Boolean(person.isAdmin), disabled: Boolean(person.disabled) }, ...(recipient ? { to: { id: recipient.id, name: recipient.name || recipient.id } } : {}), recent: redact(events?.of?.(person.id) || []) }, createdAt: at }
    const stored = await store.add(report)
    last.set(person.id, at)
    await store.prune(new Date(at.getTime() - RETENTION_MS)).catch(error => log(`diagnostics prune: ${error?.message ?? error}`))
    // The one it is for hears of it as a message from the person, so it reaches them the way any message does; nobody
    // else is told. The command in it works for them whoever they are: a report can be read by the one it was handed to. Telling is a courtesy: the report is kept whether or not it works.
    // Its words are an event, put into words for whoever reads it (the body kept with it is in the sender's language).
    if (messages && recipient) {
      const event = systemEvent('health.event.report', { note: checked.redactedNote || words('health.report.noNote'), id: stored.id.slice(0, 8) })
      const body = t(locale, 'health.event.report', { note: checked.redactedNote || t(locale, 'health.report.noNote'), id: stored.id.slice(0, 8) })
      try { await messages.send({ principal: { kind: 'user', id: person.id, name: person.name || person.id } }, { to: recipient.id, body, kind: 'message' }, { event }) } catch (error) { log(`diagnostics notify: ${error?.message ?? error}`) }
    }
    return { id: stored.id, at, to: recipient ? { id: recipient.id, name: recipient.name || recipient.id } : null }
  }
  // An administrator reads every report. Anyone else reads the ones handed to them, and no others: asked for by a
  // number that is not theirs, they are told it does not exist, the same as for a number nobody has.
  const reader = async user => { const person = await activeUser(user); if (!person || person.disabled) throw appError('ACCOUNT_DISABLED', 403); return person }
  const list = async (user, { user: wanted, limit } = {}) => {
    const person = await reader(user); let userId
    if (wanted) { const users = await identity.listUsers({ q: String(wanted) }); userId = users.find(item => item.id === wanted || item.name === wanted)?.id; if (!userId) return { reports: [] } }
    const reports = await store.list({ userId, limit, ...(person.isAdmin ? {} : { toUserId: person.id }) })
    return { reports: reports.map(row => ({ id: row.id, user: { id: row.userId, name: row.userName }, source: row.source, note: row.note, createdAt: row.createdAt })) }
  }
  const get = async (user, idOrPrefix) => {
    const person = await reader(user), value = String(idOrPrefix || '').trim()
    if (value.length < 8 || !/^[0-9a-f-]{8,36}$/i.test(value)) throw appError('DIAGNOSTIC_NOT_FOUND', 404)
    let found = (await Promise.all((await store.findByPrefix(value)).slice(0, 50).map(id => store.get(id)))).filter(Boolean)
    // Only what this person may read counts, also for whether the number fits several.
    if (!person.isAdmin) found = found.filter(item => item.toUserId && item.toUserId === person.id)
    if (found.length > 1) throw appError('DIAGNOSTIC_PREFIX_AMBIGUOUS', 409, null, { ids: found.map(item => item.id) })
    if (!found.length) throw appError('DIAGNOSTIC_NOT_FOUND', 404)
    const row = found[0]
    return { report: { id: row.id, user: { id: row.userId, name: row.userName }, source: row.source, note: row.note, createdAt: row.createdAt, client: row.client ?? JSON.parse(row.clientJson || '{}'), server: row.server ?? JSON.parse(row.serverJson || '{}') } }
  }
  return { submit, list, get, validate }
}
