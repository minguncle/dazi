import mysql from 'mysql2/promise'
import { ownedDatabaseConfig } from './owned-database-config.mjs'

/** Centralizes MySQL setup so storage can later move without changing routes. */
let database
function connectionConfig() {
  const config = ownedDatabaseConfig()
  database = config.database
  return config
}
export let pool

export async function connect() {
  if (pool) return

  pool = mysql.createPool({ ...connectionConfig(), waitForConnections: true, connectionLimit: 5 })
}

/** A dedicated session (not pooled) for locks that must live as long as the process. */
export function connectDedicated() {
  return mysql.createConnection({ ...connectionConfig(), enableKeepAlive: true })
}

/** Another instance may run the same migration at once; its change counts once re-checked. */
export async function migrate() {
  await connect()
  await pool.query(`CREATE TABLE IF NOT EXISTS context_caches (
    id CHAR(36) PRIMARY KEY, space_id VARCHAR(128) NOT NULL,
    title VARCHAR(200) NOT NULL, project VARCHAR(200) NOT NULL, purpose VARCHAR(500) NOT NULL,
    tags JSON NOT NULL, summary TEXT NOT NULL, content MEDIUMTEXT NOT NULL, session_ref TEXT NOT NULL,
    revision INT NOT NULL DEFAULT 1, deleted_at DATETIME(3) NULL,
    created_at TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP(3),
    updated_at TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
    INDEX idx_context_space (space_id, deleted_at), INDEX idx_context_project (project)
  )`)
  await pool.query(`CREATE TABLE IF NOT EXISTS app_settings (setting_key VARCHAR(64) PRIMARY KEY, setting_value TEXT NOT NULL, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP)`)
  // 768 × utf8mb4 stays within MySQL's 3072-byte indexed-key limit.
  await pool.query(`CREATE TABLE IF NOT EXISTS resource_settings (resource_uri VARCHAR(768) PRIMARY KEY, interval_minutes INT NOT NULL DEFAULT 60, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP)`)
}
