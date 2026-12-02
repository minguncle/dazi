import { pool } from '../database.mjs'

/** Runtime settings persistence; can later be replaced by a secret store. */
export const settingsRepository = {
  async getAll() {
    const [rows] = await pool.query('SELECT setting_key, setting_value FROM app_settings')
    return Object.fromEntries(rows.map((row) => [row.setting_key, row.setting_value]))
  },
  async save(values) {
    for (const [key, value] of Object.entries(values)) {
      await pool.query(`
        INSERT INTO app_settings (setting_key, setting_value) VALUES (?, ?)
        ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)
      `, [key, value ?? ''])
    }
  },
  /** Atomically creates a server-only secret once and returns the durable value. */
  async getOrCreate(key, createValue) {
    const candidate = String(createValue())
    await pool.query(
      'INSERT IGNORE INTO app_settings (setting_key, setting_value) VALUES (?, ?)',
      [key, candidate],
    )
    const [rows] = await pool.query(
      'SELECT setting_value AS value FROM app_settings WHERE setting_key = ?',
      [key],
    )
    if (!rows[0]?.value) throw new Error(`系统配置 ${key} 初始化失败`)
    return rows[0].value
  },
}
