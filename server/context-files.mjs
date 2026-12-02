import { randomBytes } from 'node:crypto'
import { appError } from './i18n/index.mjs'

// Originals of pushed files. Documents keep their bytes here; media live in OpenViking and only the URI is kept.
const newId = () => randomBytes(16).toString('hex')
const fileId = value => {
  const id = value === undefined ? newId() : String(value)
  if (!/^[0-9a-f]{32}$/.test(id)) throw appError('REQUEST_INVALID', 400, null, { key: 'context.invalid.fileId' })
  return id
}
const sameRecord = (row, projectId, filePath) => row.projectId === projectId && row.filePath === filePath
const recordConflict = () => appError('CONTEXT_FILE_RECORD_CONFLICT', 409)

export async function migrateContextFiles(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_context_files (
    id CHAR(32) NOT NULL PRIMARY KEY, project_id VARCHAR(64) NOT NULL, name VARCHAR(255) NOT NULL, mime VARCHAR(128) NOT NULL,
    size BIGINT NOT NULL, storage VARCHAR(8) NOT NULL, ov_uri TEXT NULL, data LONGBLOB NULL, created_by VARCHAR(128) NULL,
    created_at DATETIME(3) NOT NULL, file_path VARCHAR(255) NULL, INDEX idx_kb_context_files_project (project_id)) CHARACTER SET utf8mb4`)
  await pool.query('ALTER TABLE kb_context_files ADD COLUMN file_path VARCHAR(255) NULL').catch(error => { if (error?.code !== 'ER_DUP_FIELDNAME') throw error })
}

export function createMemoryContextFileStore() {
  const rows = new Map()
  return {
    async save({ id: requestedId, projectId, name, mime, size, storage, ovUri = null, data = null, filePath = null, createdBy = null }) {
      const id = fileId(requestedId), existing = rows.get(id)
      if (existing) {
        if (!sameRecord(existing, projectId, filePath)) throw recordConflict()
        return { id, storage: existing.storage, existed: true }
      }
      const row = { id, projectId, name, mime, size, storage, ovUri, data, filePath, createdBy, createdAt: new Date() }
      rows.set(row.id, row)
      return { id: row.id, storage }
    },
    async get(id) { return rows.get(id) ?? null },
    async meta(id) { const row = rows.get(id); if (!row) return null; const { data, ...meta } = row; return meta },
    async remove(id, projectId) { if (rows.get(id)?.projectId === projectId) rows.delete(id) },
  }
}

export function createContextFileStore(pool) {
  return {
    async save({ id: requestedId, projectId, name, mime, size, storage, ovUri = null, data = null, filePath = null, createdBy = null }) {
      const id = fileId(requestedId)
      // execute (binary protocol) sends the bytes as-is; query would hex-escape them into a string twice the size.
      try {
        await pool.execute('INSERT INTO kb_context_files (id,project_id,name,mime,size,storage,ov_uri,data,file_path,created_by,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
          [id, projectId, name, mime, size, storage, ovUri, data, filePath, createdBy, new Date()])
      } catch (error) {
        if (requestedId === undefined || error?.code !== 'ER_DUP_ENTRY') throw error
        const [rows] = await pool.query('SELECT project_id,file_path,storage FROM kb_context_files WHERE id=?', [id])
        const existing = rows[0]
        if (!existing) throw error
        if (existing.project_id !== projectId || existing.file_path !== filePath) throw recordConflict()
        return { id, storage: existing.storage, existed: true }
      }
      return { id, storage }
    },
    async get(id) {
      const [rows] = await pool.query('SELECT * FROM kb_context_files WHERE id=?', [id])
      const r = rows[0]
      return r ? { id: r.id, projectId: r.project_id, name: r.name, mime: r.mime, size: Number(r.size), storage: r.storage, ovUri: r.ov_uri, filePath: r.file_path, data: r.data, createdBy: r.created_by, createdAt: r.created_at } : null
    },
    async meta(id) {
      const [rows] = await pool.query('SELECT id,project_id,name,mime,size,storage,ov_uri,file_path,created_by,created_at FROM kb_context_files WHERE id=?', [id])
      const r = rows[0]
      return r ? { id: r.id, projectId: r.project_id, name: r.name, mime: r.mime, size: Number(r.size), storage: r.storage, ovUri: r.ov_uri, filePath: r.file_path, createdBy: r.created_by, createdAt: r.created_at } : null
    },
    async remove(id, projectId) { await pool.query('DELETE FROM kb_context_files WHERE id=? AND project_id=?', [id, projectId]) },
  }
}
