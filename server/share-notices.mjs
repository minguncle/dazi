/**
 * Who has been told about a share. One row per person and share: written when the share takes effect, marked once an
 * agent has passed it on (so the person hears it once), removed when the share is withdrawn.
 */
export async function migrateShareNotices(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_share_notices (
    user_id VARCHAR(128) NOT NULL, promotion_id CHAR(36) NOT NULL, created_at DATETIME(3) NOT NULL, announced_at DATETIME(3) NULL,
    PRIMARY KEY (user_id, promotion_id), INDEX idx_kb_share_notices_promotion (promotion_id)) CHARACTER SET utf8mb4`)
}

export function createMemoryShareNotices({ now = () => new Date() } = {}) {
  const rows = []
  return {
    async add(promotionId, userIds) {
      for (const userId of userIds) if (!rows.some(r => r.userId === userId && r.promotionId === promotionId)) rows.push({ userId, promotionId, createdAt: now(), announcedAt: null })
    },
    async list(userId, { unannounced = false, limit = 20 } = {}) {
      return rows.filter(r => r.userId === userId && (!unannounced || !r.announcedAt)).sort((a, b) => b.createdAt - a.createdAt).slice(0, limit).map(r => ({ ...r }))
    },
    async announced(userId, promotionIds) {
      for (const r of rows) if (r.userId === userId && promotionIds.includes(r.promotionId) && !r.announcedAt) r.announcedAt = now()
    },
    async drop(promotionId) { for (let i = rows.length - 1; i >= 0; i--) if (rows[i].promotionId === promotionId) rows.splice(i, 1) },
  }
}

export function createShareNotices(pool) {
  return {
    async add(promotionId, userIds) {
      if (!userIds.length) return
      const at = new Date()
      await pool.query('INSERT IGNORE INTO kb_share_notices (user_id,promotion_id,created_at) VALUES ?', [userIds.slice(0, 2000).map(userId => [userId, promotionId, at])])
    },
    async list(userId, { unannounced = false, limit = 20 } = {}) {
      const [rows] = await pool.query(`SELECT promotion_id, created_at, announced_at FROM kb_share_notices WHERE user_id=?${unannounced ? ' AND announced_at IS NULL' : ''} ORDER BY created_at DESC LIMIT ?`, [userId, Number(limit)])
      return rows.map(r => ({ userId, promotionId: r.promotion_id, createdAt: r.created_at, announcedAt: r.announced_at }))
    },
    async announced(userId, promotionIds) {
      if (promotionIds.length) await pool.query('UPDATE kb_share_notices SET announced_at=? WHERE user_id=? AND promotion_id IN (?) AND announced_at IS NULL', [new Date(), userId, promotionIds])
    },
    async drop(promotionId) { await pool.query('DELETE FROM kb_share_notices WHERE promotion_id=?', [promotionId]) },
  }
}
