import { appError as localizedError } from './i18n/index.mjs'
import { createHash } from 'node:crypto'
import { messageOrigin } from './message-origins.mjs'

const retention = 30 * 86400_000
export async function migratePersonPresence(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_person_presence (
    user_id VARCHAR(128) NOT NULL, agent VARCHAR(16) NOT NULL, session_id VARCHAR(128) NOT NULL,
    last_at DATETIME(3) NOT NULL, PRIMARY KEY (user_id, agent, session_id), INDEX (last_at)
  ) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`)
}

// Only the timestamp leaves this filter. A failed write must never hold up recall.
// hostSessionId: the Claude desktop app's own name for the conversation, which is what the agent's messages carry.
export async function recordPresence(store, principal, { query, agent, sessionId, hostSessionId }, at = new Date()) {
  if (!store || principal?.kind !== 'user' || !principal.id || typeof query !== 'string' ||
      !query.trim() || query.trim().startsWith('处理搭子值守事项')) return
  const sessions = new Set([sessionId, hostSessionId].map(s => messageOrigin(agent, s)?.session).filter(Boolean))
  for (const session of sessions) await store.record(principal.id, agent, session, at)
}

export function createMemoryPersonPresence() {
  const rows = new Map()
  return {
    async record(user, agent, session, at) {
      const key = JSON.stringify([user, agent, session])
      if (!rows.has(key) || rows.get(key).at < at) rows.set(key, { user, agent, session, at })
      for (const [id, row] of rows) if (+row.at < +at - retention) rows.delete(id)
    },
    async latest(user, agent, session) {
      let latest = null, exact = null
      for (const row of rows.values()) {
        if (row.user !== user || row.agent !== agent) continue
        if (!latest || row.at > latest) latest = row.at
        if (row.session === session) exact = row.at
      }
      return { latest, exact }
    },
  }
}

export function createPersonPresence(pool) {
  let sweepAfter = 0
  return {
    async record(user, agent, session, at) {
      await pool.execute(`INSERT INTO kb_person_presence (user_id,agent,session_id,last_at) VALUES (?,?,?,?)
        ON DUPLICATE KEY UPDATE last_at=GREATEST(last_at,?)`, [user, agent, session, at, at])
      if (+at >= sweepAfter) {
        sweepAfter = +at + 3600_000
        await pool.execute('DELETE FROM kb_person_presence WHERE last_at < ?', [new Date(+at - retention)])
      }
    },
    async latest(user, agent, session, connection = pool) {
      const [[row]] = await connection.execute(`SELECT MAX(last_at) AS latest,
        MAX(CASE WHEN session_id=? THEN last_at END) AS exact FROM kb_person_presence WHERE user_id=? AND agent=?`,
      [session || null, user, agent])
      return row
    },
  }
}

export async function presenceMarks(store, user, agent, session, since, now = new Date(), connection) {
  if (!store || !agent) return {}
  try {
    const { latest, exact } = await store.latest(user, agent, session, connection)
    if (!latest || +latest < +now - retention) return {}
    const at = session ? exact : latest
    const floor = Math.max(+now - 7200_000, +new Date(since || 0))
    if (!at || +at > +now) return { presence: { kind: 'alone' } }
    return { presence: { kind: +at >= floor ? 'with' : 'alone', at } }
  } catch {
    // Missing evidence must neither block sending nor imply the person was absent.
    return {}
  }
}

export const dutyPresence = item => ({ kind: item.owner_answered_at ? 'answered' : 'alone' })
const hash = body => createHash('sha256').update(body ?? '').digest('hex')
export function presenceView(marks, body) {
  if (!marks?.presence) return {}
  return {
    presence: marks.presence,
    ...(marks.endorsed && marks.endorsed.bodyHash === hash(body) ? { endorsed: marks.endorsed } : {}),
    ...(marks.reviewAsk ? { reviewAsk: marks.reviewAsk } : {}),
  }
}

// Called under the same row/group lock that protects reactions and edits.
export function changePresence(marks, body, ownerId, me, action, on) {
  if (!marks.presence) throw localizedError('MESSAGE_CONFLICT', 409, null, { key: 'messages.presence.missing' })
  if (action === 'endorse') {
    if (ownerId !== me.id) throw localizedError('MESSAGE_INVALID', 403, null, { key: 'messages.presence.sender' })
    if (typeof on !== 'boolean') throw localizedError('MESSAGE_INVALID', 400, null, { key: 'messages.presence.choice' })
    if (on) marks.endorsed = { at: new Date(), bodyHash: hash(body) }
    else delete marks.endorsed
  } else {
    if (action !== 'review-ask' || ownerId === me.id) throw localizedError('MESSAGE_INVALID', 403, null, { key: 'messages.presence.recipient' })
    if (presenceView(marks, body).endorsed) throw localizedError('MESSAGE_CONFLICT', 409, null, { key: 'messages.presence.endorsed' })
    if (marks.reviewAsk) return
    marks.reviewAsk = { at: new Date(), byId: me.id, byName: me.name }
  }
  return marks
}
