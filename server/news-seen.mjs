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
