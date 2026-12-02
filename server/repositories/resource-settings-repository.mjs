import { pool } from '../database.mjs'

/** Stores scheduling preferences separately from OpenViking content. */
export const resourceSettingsRepository = {
  async get(uri) {
    const [rows] = await pool.query('SELECT interval_minutes AS intervalMinutes FROM resource_settings WHERE resource_uri = ?', [uri])
    return rows[0] ?? { intervalMinutes: 60 }
  },
  async save(uri, intervalMinutes) {
    await pool.query(`
      INSERT INTO resource_settings (resource_uri, interval_minutes) VALUES (?, ?)
      ON DUPLICATE KEY UPDATE interval_minutes = VALUES(interval_minutes)
    `, [uri, intervalMinutes])
  },
  async remove(uri) {
    await pool.query('DELETE FROM resource_settings WHERE resource_uri = ?', [uri])
  },
}
