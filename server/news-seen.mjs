const SPOTLIGHT_DAY = 24 * 3600 * 1000

export async function migrateNewsSeen(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_user_news_seen (
    user_id VARCHAR(128) NOT NULL PRIMARY KEY,
    seen_release_id VARCHAR(80) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    updated_at DATETIME(3) NOT NULL
  ) CHARACTER SET utf8mb4`)
}

export function createMemoryNewsSeenStore() {
  const rows = new Map()
  return {
    async get(userId) { return rows.get(userId) ?? null },
    async claimSpotlight(account, receipt) {
      if (rows.has(receipt)) return 'seen'
      const now = Date.now()
      if (now - (rows.get(account) ?? -Infinity) < SPOTLIGHT_DAY) return 'cooldown'
      rows.set(receipt, true)
      rows.set(account, now)
      return 'claimed'
    },
    async advance(userId, seen, olderIds) {
      if (!rows.has(userId) || olderIds.includes(rows.get(userId))) rows.set(userId, seen)
      return rows.get(userId)
    },
  }
}

export function createNewsSeenStore(pool) {
  const get = async userId => {
    const [[row]] = await pool.execute('SELECT seen_release_id FROM kb_user_news_seen WHERE user_id=?', [userId])
    return row?.seen_release_id ?? null
  }
  return {
    get,
    async claimSpotlight(account, receipt) {
      const conn = await pool.getConnection()
      try {
        await conn.beginTransaction()
        // Serialize claims for this account, including claims from different devices.
        await conn.execute(`INSERT INTO kb_user_news_seen (user_id, seen_release_id, updated_at)
          VALUES (?, 'spotlight', UTC_TIMESTAMP(3) - INTERVAL 24 HOUR)
          ON DUPLICATE KEY UPDATE user_id=user_id`, [account])
        const [[seen]] = await conn.execute('SELECT user_id FROM kb_user_news_seen WHERE user_id=?', [receipt])
        const [[{ cooling }]] = await conn.execute(`SELECT updated_at > UTC_TIMESTAMP(3) - INTERVAL 24 HOUR AS cooling
          FROM kb_user_news_seen WHERE user_id=?`, [account])
        if (!seen && !cooling) {
          await conn.execute(`INSERT INTO kb_user_news_seen (user_id, seen_release_id, updated_at)
            VALUES (?, 'spotlight', UTC_TIMESTAMP(3))`, [receipt])
          await conn.execute('UPDATE kb_user_news_seen SET updated_at=UTC_TIMESTAMP(3) WHERE user_id=?', [account])
        }
        await conn.commit()
        return seen ? 'seen' : cooling ? 'cooldown' : 'claimed'
      } catch (error) {
        await conn.rollback()
        throw error
      } finally { conn.release() }
    },
    async advance(userId, seen, olderIds) {
      // Only a known predecessor can be replaced. An older server may not know a newer server's ID yet.
      const older = olderIds.length ? olderIds : [null]
      await pool.query(`INSERT INTO kb_user_news_seen (user_id, seen_release_id, updated_at) VALUES (?, ?, NOW(3))
        ON DUPLICATE KEY UPDATE updated_at=IF(seen_release_id IN (?), NOW(3), updated_at),
          seen_release_id=IF(seen_release_id IN (?), ?, seen_release_id)`, [userId, seen, older, older, seen])
      return get(userId)
    },
  }
}
