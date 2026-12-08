import { AGENTS } from './messages.mjs'
import { appError } from './i18n/index.mjs'

export async function migrateMessageOrigins(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_message_origins (
    message_id VARCHAR(64) NOT NULL PRIMARY KEY,
    user_id VARCHAR(128) NOT NULL,
    agent VARCHAR(16) NOT NULL,
    session_id VARCHAR(128) NOT NULL,
    cwd VARCHAR(512) NOT NULL DEFAULT '',
    created_at DATETIME(3) NOT NULL,
    INDEX idx_kb_message_origins_user (user_id, created_at)
  ) CHARACTER SET utf8mb4`)
}

export function messageOrigin(agent, fromSession, fromCwd) {
  const session = typeof fromSession === 'string' ? fromSession.trim() : ''
  if (!AGENTS.includes(agent) || !session || [...session].length > 128) return null
  return { agent, session, cwd: typeof fromCwd === 'string' ? [...fromCwd].slice(0, 512).join('') : '' }
}

export function createMemoryMessageOrigins() {
  const rows = new Map()
  return {
    async add(userId, id, origin) {
      if (origin && !rows.has(id)) rows.set(id, { userId, origin: { ...origin } })
    },
    async get(userId, id) {
      const row = rows.get(id)
      return row?.userId === userId ? { ...row.origin } : null
    },
    async many(userId, ids) {
      const entries = await Promise.all(ids.map(async id => [id, await this.get(userId, id)]))
      return new Map(entries)
    },
  }
}

export function createMessageOrigins(pool) {
  return {
    async add(userId, id, origin, connection) {
      if (!origin) return
      await (connection ?? pool).execute(`INSERT INTO kb_message_origins (user_id, message_id, agent, session_id, cwd, created_at)
        VALUES (?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE message_id=message_id`,
      [userId, id, origin.agent, origin.session, origin.cwd, new Date()])
    },
    async get(userId, id) {
      const [[row]] = await pool.execute('SELECT agent, session_id AS session, cwd FROM kb_message_origins WHERE user_id=? AND message_id=?', [userId, id])
      return row ?? null
    },
    async many(userId, ids) {
      if (!ids.length) return new Map()
      const [rows] = await pool.query('SELECT message_id, agent, session_id AS session, cwd FROM kb_message_origins WHERE user_id=? AND message_id IN (?)', [userId, ids])
      return new Map(rows.map(({ message_id, ...origin }) => [message_id, origin]))
    },
  }
}

export function replyQuery(query) {
  const values = [query.ids ?? query.messageIds ?? query.id ?? []].flat()
  const ids = [...new Set(values.flatMap(value => typeof value === 'string' ? value.split(',').map(id => id.trim()).filter(Boolean) : []))]
  if (ids.length > 100 || ids.some(id => id.length > 64)) throw appError('GROUP_INVALID', 400, {}, { key: 'groups.reply.ids' })
  const since = query.since === undefined ? null : new Date(String(query.since))
  if (since && !Number.isFinite(+since)) throw appError('GROUP_INVALID', 400, {}, { key: 'groups.reply.time' })
  return { ids, since }
}

export function createReplyRoutes({ origins, messages, groups }) {
  return async (me, { ids = [], since = null, reports = false, excludePeople = [], excludeGroups = [] } = {}) => {
    if (me?.kind !== 'user') throw appError('MESSAGE_PERSONAL_ONLY', 403)
    if (!ids.length && !since) return []
    const candidates = (await Promise.all([
      messages.replyCandidates(me, { ids, since, reports }),
      groups?.replyCandidates(me, { ids, since, reports }) ?? [],
    ])).flat()
    const byId = await origins.many(me.id, [...new Set(candidates.map(row => row.originalId))])
    const routed = candidates.flatMap(({ originalId, fromId, ...row }) => {
      if (row.outcome && !ids.includes(row.messageId) && (excludePeople.includes(fromId) || excludeGroups.includes(row.groupId))) return []
      const origin = byId.get(originalId)
      return origin ? [{ ...row, originalId, origin }] : []
    })
    return routed.sort((a, b) => +new Date(b.at) - +new Date(a.at)).slice(0, 100)
  }
}
