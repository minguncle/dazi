import { createHash, randomUUID } from 'node:crypto'
import { AGENTS, MESSAGE_KINDS } from './messages.mjs'
import { appError, errorMessage, localeForUser, t } from './i18n/index.mjs'

export async function migrateScheduledMessages(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_scheduled_messages (
    id CHAR(36) NOT NULL PRIMARY KEY, from_id VARCHAR(128) NOT NULL, from_name VARCHAR(128) NOT NULL,
    to_text VARCHAR(1000) NOT NULL, to_id VARCHAR(128) NULL, body TEXT NOT NULL, kind VARCHAR(16) NULL,
    agent VARCHAR(16) NULL, from_agent VARCHAR(16) NULL, send_at DATETIME(3) NOT NULL,
    status VARCHAR(16) NOT NULL, claim VARCHAR(64) NULL, claimed_at DATETIME(3) NULL,
    message_id CHAR(36) NULL, sent_at DATETIME(3) NULL, error TEXT NULL,
    created_at DATETIME(3) NOT NULL, updated_at DATETIME(3) NOT NULL,
    INDEX idx_kb_scheduled_due (status, send_at), INDEX idx_kb_scheduled_from (from_id, status),
    INDEX idx_kb_scheduled_claim (claim, updated_at)
  ) CHARACTER SET utf8mb4`)
}

const scheduledCopy = row => row ? structuredClone({ ...row }) : null
const scheduledLimit = value => Math.max(1, Math.min(50, Math.floor(Number(value) || 50)))
const claimLimit = value => Math.max(1, Math.min(100, Math.floor(Number(value) || 50)))
const scheduledPrefix = value => typeof value === 'string' && /^[0-9a-f]{8}$/i.test(value) ? value.toLowerCase() : null
// The same job written twice (an agent retrying): same person, words, moment, kind and agents.
const scheduledDuplicate = (rows, row) => rows.find(r => (r.to_id ?? r.to_text) === (row.to_id ?? row.to_text) && r.body === row.body && +r.send_at === +row.send_at
  && (r.kind ?? null) === (row.kind ?? null) && (r.agent ?? null) === (row.agent ?? null) && (r.from_agent ?? null) === (row.from_agent ?? null))
const scheduledQuota = () => appError('SCHEDULED_INVALID', 429, undefined, { key: 'scheduled.quota' })
const scheduledBorn = (row, at) => ({
  id: row.id || randomUUID(), from_id: row.from_id, from_name: row.from_name,
  to_text: row.to_text, to_id: row.to_id ?? null, body: row.body, kind: row.kind ?? null, agent: row.agent ?? null, from_agent: row.from_agent ?? null,
  send_at: new Date(row.send_at), status: 'pending', claim: null, claimed_at: null, message_id: null, sent_at: null,
  error: null, created_at: at, updated_at: at,
})
const scheduledEditFields = ['body', 'kind', 'send_at']
// A terminal row keeps this marker until notifyPersonal acknowledges its idempotent request.
const NOTICE_PENDING = 'notice-pending'
const scheduledFinishFields = ['status', 'message_id', 'sent_at', 'error']
const scheduledPatch = (patch, fields) => Object.fromEntries(fields.filter(key => patch[key] !== undefined).map(key => [key, patch[key]]))

export function createMemoryScheduledStore({ now = () => new Date() } = {}) {
  const rows = new Map()
  const pending = fromId => [...rows.values()].filter(r => r.from_id === fromId && r.status === 'pending')
  return {
    async add(input) {
      const row = scheduledBorn(input, now()), mine = pending(row.from_id)
      const existing = scheduledDuplicate(mine, row)
      if (existing) return scheduledCopy(existing)
      if (mine.length >= 50) throw scheduledQuota()
      if (rows.has(row.id)) throw appError('SCHEDULED_INVALID', 409, undefined, { key: 'scheduled.exists' })
      rows.set(row.id, scheduledCopy(row))
      return scheduledCopy(row)
    },
    async get(id) { return scheduledCopy(rows.get(id)) },
    async byPrefix(fromId, prefix) {
      const key = scheduledPrefix(prefix)
      if (!key) return null
      const found = [...rows.values()].filter(r => r.from_id === fromId && r.id.toLowerCase().startsWith(key))
      if (found.length > 1) throw appError('SCHEDULED_INVALID', 409, undefined, { key: 'scheduled.ambiguous' })
      return scheduledCopy(found[0])
    },
    async list(fromId, { all = false, limit = 50 } = {}) {
      return [...rows.values()].filter(r => r.from_id === fromId && (all || r.status === 'pending'))
        .sort((a, b) => (all ? -1 : 1) * (a.send_at - b.send_at || a.id.localeCompare(b.id)))
        .slice(0, scheduledLimit(limit)).map(scheduledCopy)
    },
    async update(fromId, id, patch) {
      const row = rows.get(id)
      if (!row || row.from_id !== fromId || row.status !== 'pending') return false
      Object.assign(row, scheduledCopy(scheduledPatch(patch, scheduledEditFields)), { updated_at: now() })
      return true
    },
    async cancel(fromId, id) {
      const row = rows.get(id)
      if (!row || row.from_id !== fromId || row.status !== 'pending') return false
      Object.assign(row, { status: 'cancelled', updated_at: now() })
      return true
    },
    async claimDue(at, claim, limit = 50) {
      const due = [...rows.values()].filter(r => r.status === 'pending' && r.send_at <= at)
        .sort((a, b) => a.send_at - b.send_at || a.id.localeCompare(b.id)).slice(0, claimLimit(limit))
      for (const row of due) Object.assign(row, { status: 'sending', claim, claimed_at: new Date(at), updated_at: new Date(at) })
      return due.map(scheduledCopy)
    },
    async stale(before) { return [...rows.values()].filter(r => r.status === 'sending' && r.claimed_at < before).sort((a, b) => a.claimed_at - b.claimed_at).slice(0, 100).map(scheduledCopy) },
    async finish(id, claim, patch) {
      const row = rows.get(id)
      if (!row || row.status !== 'sending' || row.claim !== claim || !['sent', 'failed'].includes(patch.status)) return false
      Object.assign(row, scheduledCopy(scheduledPatch(patch, scheduledFinishFields)), { claim: NOTICE_PENDING, updated_at: now() })
      return true
    },
    async noticesDue(before) {
      return [...rows.values()].filter(r => r.claim === NOTICE_PENDING && r.updated_at < before)
        .sort((a, b) => a.updated_at - b.updated_at).slice(0, 20).map(scheduledCopy)
    },
    async settleNotice(id, delivered) {
      const row = rows.get(id)
      if (row?.claim === NOTICE_PENDING) {
        if (delivered) row.claim = null
        row.updated_at = now()
      }
    },
  }
}

export function createScheduledStore(pool) {
  const change = async (where, params, patch) => {
    const entries = Object.entries({ ...patch, updated_at: new Date() })
    const [result] = await pool.query(`UPDATE kb_scheduled_messages SET ${entries.map(([key]) => `${key}=?`).join(',')} WHERE ${where}`, [...entries.map(([, value]) => value), ...params])
    return result.affectedRows > 0
  }
  return {
    async add(input) {
      const row = scheduledBorn(input, new Date()), connection = await pool.getConnection()
      // A sender lock covers even the empty pending set; separate pools/processes share the same quota.
      const lock = 'kb_schedule:' + createHash('sha256').update(row.from_id).digest('hex').slice(0, 48)
      let acquired = false, reusable = true
      try {
        const [[result]] = await connection.query('SELECT GET_LOCK(?, 3) AS acquired', [lock])
        acquired = Number(result.acquired) === 1
        if (!acquired) throw appError('SCHEDULED_INVALID', 503, undefined, { key: 'scheduled.busy' })
        const [mine] = await connection.query("SELECT * FROM kb_scheduled_messages WHERE from_id=? AND status='pending'", [row.from_id])
        const existing = scheduledDuplicate(mine, row)
        if (existing) return scheduledCopy(existing)
        if (mine.length >= 50) throw scheduledQuota()
        const keys = Object.keys(row)
        await connection.query(`INSERT INTO kb_scheduled_messages (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`, keys.map(key => row[key]))
        return scheduledCopy(row)
      } finally {
        if (acquired) {
          try {
            const [[result]] = await connection.query('SELECT RELEASE_LOCK(?) AS released', [lock])
            reusable = Number(result.released) === 1
          } catch { reusable = false }
        }
        if (reusable) connection.release()
        else connection.destroy()
      }
    },
    async get(id) {
      const [rows] = await pool.query('SELECT * FROM kb_scheduled_messages WHERE id=?', [id])
      return scheduledCopy(rows[0])
    },
    async byPrefix(fromId, prefix) {
      const key = scheduledPrefix(prefix)
      if (!key) return null
      const [rows] = await pool.query('SELECT * FROM kb_scheduled_messages WHERE from_id=? AND id LIKE ? LIMIT 2', [fromId, key + '%'])
      if (rows.length > 1) throw appError('SCHEDULED_INVALID', 409, undefined, { key: 'scheduled.ambiguous' })
      return scheduledCopy(rows[0])
    },
    async list(fromId, { all = false, limit = 50 } = {}) {
      const direction = all ? 'DESC' : 'ASC'
      const [rows] = await pool.query(`SELECT * FROM kb_scheduled_messages WHERE from_id=?${all ? '' : " AND status='pending'"} ORDER BY send_at ${direction},id ${direction} LIMIT ?`, [fromId, scheduledLimit(limit)])
      return rows.map(scheduledCopy)
    },
    async update(fromId, id, patch) {
      return change("from_id=? AND id=? AND status='pending'", [fromId, id], scheduledPatch(patch, scheduledEditFields))
    },
    async cancel(fromId, id) {
      return change("from_id=? AND id=? AND status='pending'", [fromId, id], { status: 'cancelled' })
    },
    async claimDue(at, claim, limit = 50) {
      await pool.query("UPDATE kb_scheduled_messages SET status='sending',claim=?,claimed_at=?,updated_at=? WHERE status='pending' AND send_at<=? ORDER BY send_at,id LIMIT ?", [claim, at, at, at, claimLimit(limit)])
      const [rows] = await pool.query("SELECT * FROM kb_scheduled_messages WHERE status='sending' AND claim=? ORDER BY send_at,id", [claim])
      return rows.map(scheduledCopy)
    },
    async stale(before) {
      const [rows] = await pool.query("SELECT * FROM kb_scheduled_messages WHERE status='sending' AND claimed_at<? ORDER BY claimed_at LIMIT 100", [before])
      return rows.map(scheduledCopy)
    },
    async finish(id, claim, patch) {
      if (!['sent', 'failed'].includes(patch.status)) return false
      return change("id=? AND claim=? AND status='sending'", [id, claim], { ...scheduledPatch(patch, scheduledFinishFields), claim: NOTICE_PENDING })
    },
    async noticesDue(before) {
      const [rows] = await pool.query('SELECT * FROM kb_scheduled_messages WHERE claim=? AND updated_at<? ORDER BY updated_at LIMIT 20', [NOTICE_PENDING, before])
      return rows.map(scheduledCopy)
    },
    async settleNotice(id, delivered) {
      await change('id=? AND claim=?', [id, NOTICE_PENDING], { claim: delivered ? null : NOTICE_PENDING })
    },
  }
}

const MINUTE = 60_000
const STALE_AFTER = 10 * MINUTE
const LATE_AFTER = 30 * MINUTE
const NOTICE_GIVE_UP = 24 * 60 * MINUTE
const SELF = new Set(['自己', '我', '我自己', 'me', 'self'])

function parseSendAt(value, now) {
  const invalid = () => appError('SCHEDULED_INVALID', 400, undefined, { key: 'scheduled.time' })
  const match = typeof value === 'string' && /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::(\d{2})(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?$/.exec(value.trim())
  if (!match) throw invalid()
  const [, day, time, seconds = '00', fraction = '', zone = '+08:00'] = match
  const wall = `${day}T${time}:${seconds}`
  // Date.parse normalizes February 30 and 24:00. Check the supplied calendar fields before applying the offset.
  const calendar = new Date(wall + 'Z')
  if (!Number.isFinite(+calendar) || !calendar.toISOString().startsWith(wall + '.')) throw invalid()
  const at = new Date(wall + fraction + zone)
  if (!Number.isFinite(+at)) throw invalid()
  if (at <= now) throw appError('SCHEDULED_INVALID', 400, undefined, { key: 'scheduled.past' })
  if (at - now > 90 * 24 * 60 * MINUTE) throw appError('SCHEDULED_INVALID', 400, undefined, { key: 'scheduled.range' })
  return at
}

const beijingTime = date => new Date(+date + 8 * 60 * MINUTE).toISOString().slice(0, 16).replace('T', ' ')
function scheduledView(row) {
  return {
    id: row.id, to: row.to_text, body: row.body, kind: row.kind, agent: row.agent, status: row.status,
    sendAt: row.send_at.toISOString(), sendAtText: beijingTime(row.send_at), createdAt: row.created_at.toISOString(),
    ...(row.sent_at && { sentAt: row.sent_at.toISOString() }),
    ...(row.message_id && { messageId: row.message_id }), ...(row.error && { error: row.error }),
  }
}

function personal(principal) {
  if (principal?.kind !== 'user' || !principal.id) throw appError('SCHEDULED_INVALID', 403, undefined, { key: 'scheduled.personal' })
}
function validateFields(input, allowed) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(k => !allowed.includes(k))) {
    throw appError('SCHEDULED_INVALID', 400, undefined, { key: 'scheduled.fields' })
  }
}
function messageBody(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text) throw appError('SCHEDULED_INVALID', 400, undefined, { key: 'scheduled.body' })
  if (text.length > 4000) throw appError('SCHEDULED_INVALID', 400, undefined, { key: 'scheduled.length' })
  return text
}
function messageKind(value) {
  if (value == null || value === '') return null
  if (!MESSAGE_KINDS.includes(value)) throw appError('SCHEDULED_INVALID', 400, undefined, { key: 'scheduled.kind' })
  return value
}
function messageAgent(value) {
  if (value == null || value === '') return null
  const name = String(value).trim().toLowerCase()
  if (!AGENTS.includes(name)) throw appError('SCHEDULED_INVALID', 400, { agents: AGENTS.join(', ') }, { key: 'scheduled.agent' })
  return name
}

export function createScheduledMessages({ store, messages, identity, notify, now = () => new Date() }) {
  // One person (or oneself, for one's own agent), found now and kept by id: a name changed later does not send it astray.
  async function recipient(me, to, agent) {
    const names = [...new Set((typeof to === 'string' ? to : '').split(/[,，、;；\n]+/).map(s => s.trim()).filter(Boolean))]
    if (!names.length) throw appError('SCHEDULED_INVALID', 400, undefined, { key: 'scheduled.recipient' })
    // Several people at once would go out as separate jobs, not the group an immediate send makes: not in the first version.
    if (names.length > 1) throw appError('SCHEDULED_INVALID', 400, undefined, { key: 'scheduled.singleRecipient' })
    const [name] = names
    if (/^(?:app|bot):/.test(name)) throw appError('SCHEDULED_INVALID', 400, undefined, { key: 'scheduled.app' })
    if (SELF.has(name.toLowerCase()) || name === me.id || (name === me.name && agent)) {
      if (!agent) throw appError('SCHEDULED_INVALID', 400, undefined, { key: 'scheduled.self' })
      return { id: me.id, name: '自己' }
    }
    const found = (await identity.listUsers({ q: name })).filter(u => !u.disabled && (u.name === name || u.id === name))
    if (!found.length) throw appError('SCHEDULED_INVALID', 404, { name }, { key: 'scheduled.unknown' })
    if (found.length > 1) throw appError('SCHEDULED_INVALID', 400, { name, ids: found.map(u => u.id).join(', ') }, { key: 'scheduled.namesakes' })
    if (found[0].id === me.id) throw appError('SCHEDULED_INVALID', 400, undefined, { key: 'scheduled.self' })
    return { id: found[0].id, name: found[0].name }
  }

  const conflict = () => appError('SCHEDULED_INVALID', 409, undefined, { key: 'scheduled.finished' })
  async function pending(me, key) {
    personal(me)
    const id = String(key ?? '').toLowerCase()
    const row = id.length === 36 ? await store.get(id) : await store.byPrefix(me.id, id)
    if (!row || row.from_id !== me.id) throw appError('SCHEDULED_INVALID', 404, undefined, { key: 'scheduled.missing' })
    if (row.status !== 'pending') throw conflict()
    return row
  }

  async function deliver(row) {
    let lang
    try {
      // Late is measured to when it was taken up, so a busy minute's queue is not mistaken for the service having stopped.
      const sender = await identity.getUser(row.from_id)
      lang = localeForUser(sender)
      const delay = new Date(row.claimed_at) - row.send_at
      if (delay > LATE_AFTER) throw new Error(t(lang, 'scheduled.missed', { minutes: Math.floor(delay / MINUTE) }))
      if (!sender || sender.disabled) throw new Error(t(lang, 'scheduled.senderDisabled'))
      // An earlier send in this batch may have stalled while another worker expired the claim.
      // Sent only to the account picked when it was scheduled: never re-matched by name, so a switched-off recipient
      // cannot fall through to someone else.
      if (!row.to_id) throw new Error(t(lang, 'scheduled.recipientDisabled'))
      if (row.to_id !== sender.id) {
        const target = await identity.getUser(row.to_id)
        if (!target || target.disabled) throw new Error(t(lang, 'scheduled.recipientDisabled'))
        // messages.send matches its `to` by id or name; someone in use named exactly this id would make it ambiguous.
        const namesake = (await identity.listUsers({ q: row.to_id })).some(u => !u.disabled && u.name === row.to_id && u.id !== row.to_id)
        if (namesake) throw new Error(t(lang, 'scheduled.collision'))
      }
      if (now() - row.claimed_at >= STALE_AFTER) throw new Error(t(lang, 'scheduled.uncertain'))
      const result = await messages.send({ principal: { kind: 'user', id: sender.id, name: sender.name, role: 'member' } }, {
        to: row.to_id, body: row.body, kind: row.kind, agent: row.agent, fromAgent: row.from_agent,
      })
      return { status: 'sent', message_id: result.id ?? result.sent[0].id, sent_at: now() }
    } catch (error) {
      return { status: 'failed', error: [...errorMessage(error, lang)].slice(0, 500).join('') }
    }
  }

  async function notifySender(row) {
    const sent = row.status === 'sent'
    const chars = [...row.body]
    const preview = chars.slice(0, 30).join('') + (chars.length > 30 ? '…' : '')
    let delivered = false
    try {
      const lang = localeForUser(await identity.getUser(row.from_id))
      const body = t(lang, sent ? 'scheduled.sent' : 'scheduled.failed', {
        to: row.to_text, preview, time: beijingTime(row.send_at), reason: row.error,
      })
      await notify({ id: row.from_id, name: row.from_name }, body, `scheduled-${row.status}:${row.id}`, { info: sent })
      delivered = true
    } catch (error) {
      // A notice failure must never change a completed send or strand the rest of this claim.
      console.error('Scheduled message notification failed:', row.id, error.message)
    }
    await store.settleNotice?.(row.id, delivered)
  }

  async function record(row, patch, totals) {
    if (!await store.finish(row.id, row.claim, patch)) return
    totals[patch.status]++
    await notifySender({ ...row, ...patch })
  }

  return {
    async create(me, input) {
      personal(me)
      validateFields(input, ['to', 'body', 'kind', 'agent', 'fromAgent', 'sendAt'])
      const body = messageBody(input.body), kind = messageKind(input.kind), agent = messageAgent(input.agent)
      const sendAt = parseSendAt(input.sendAt, now())
      const fromAgent = String(input.fromAgent ?? '').toLowerCase()
      const to = await recipient(me, input.to, agent)
      return scheduledView(await store.add({ from_id: me.id, from_name: me.name, to_text: to.name, to_id: to.id, body,
        kind, agent, from_agent: AGENTS.includes(fromAgent) ? fromAgent : null, send_at: sendAt }))
    },
    async list(me, { all = false } = {}) {
      personal(me)
      return (await store.list(me.id, { all })).map(scheduledView)
    },
    async edit(me, key, input) {
      const row = await pending(me, key)
      validateFields(input, ['to', 'sendAt', 'body', 'kind'])
      if ('to' in input) throw appError('SCHEDULED_INVALID', 400, undefined, { key: 'scheduled.fixed' })
      const patch = {}
      if ('body' in input) patch.body = messageBody(input.body)
      if ('kind' in input) patch.kind = messageKind(input.kind)
      if ('sendAt' in input) patch.send_at = parseSendAt(input.sendAt, now())
      if (!Object.keys(patch).length) throw appError('SCHEDULED_INVALID', 400, undefined, { key: 'scheduled.empty' })
      if (!await store.update(me.id, row.id, patch)) throw conflict()
      return scheduledView(await store.get(row.id))
    },
    async cancel(me, key) {
      const row = await pending(me, key)
      if (!await store.cancel(me.id, row.id)) throw conflict()
      return scheduledView(await store.get(row.id))
    },
    async tick() {
      const totals = { sent: 0, failed: 0 }
      for (const row of await store.stale(new Date(+now() - STALE_AFTER))) {
        await record(row, { status: 'failed', error: t(localeForUser(await identity.getUser(row.from_id)), 'scheduled.uncertain') }, totals)
      }
      for (const row of await store.claimDue(now(), randomUUID(), 100)) {
        await record(row, await deliver(row), totals)
      }
      const notices = await store.noticesDue?.(new Date(+now() - MINUTE)) ?? []
      for (const row of notices) {
        // A notice that has kept failing for a day is given up on: the row itself still says how it went.
        if (+now() - new Date(row.claimed_at) > NOTICE_GIVE_UP) { console.error('Scheduled message notice given up:', row.id); await store.settleNotice?.(row.id, true) }
        else await notifySender(row)
      }
      return totals
    },
  }
}
