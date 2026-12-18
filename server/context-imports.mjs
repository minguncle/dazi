// requestId records for context/import: the same request in one project is written at most once.
// A claim is "pending" while the import runs and "done" with the stored response afterwards; a failed import releases it.
// A pending claim older than staleMs (e.g. the server restarted mid-import) can be taken over by a retry.
// takeover() turns a done record back into a claim for a new version (it replaces the earlier document) or a re-import of a deleted one.
import { createHash } from 'node:crypto'

// Longer than the 30 minutes the store gets for one import: a claim is only called stale once the import behind it has
// certainly given up. At 15 minutes a slow import was taken over mid-way and written twice (a second copy, named _1).
export const STALE_IMPORT_MS = 35 * 60 * 1000
/** One record per entry holds the kind someone gave it afterwards; it is listed after the imports, so it wins. */
export const classifyId = uri => 'classify:' + createHash('sha256').update(String(uri)).digest('hex').slice(0, 48)

const settledResult = ({ processing: _processing, processingSince: _since, processingTasks: _tasks, importId: _importId, ...result }, error, uri) =>
  ({ ...result, ...(error ? { processingError: String(error).slice(0, 300) } : {}), ...(uri ? { uri } : {}) })

export async function migrateContextImports(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_context_imports (
    project_id VARCHAR(64) NOT NULL, request_id VARCHAR(128) NOT NULL, fingerprint CHAR(64) NOT NULL, state VARCHAR(8) NOT NULL,
    result_json MEDIUMTEXT NULL, created_at DATETIME(3) NOT NULL, updated_at DATETIME(3) NOT NULL,
    PRIMARY KEY (project_id, request_id)) CHARACTER SET utf8mb4`)
  // What a version said before a later one under the same requestId replaced it, and who replaced it. Written only; read when something went wrong.
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_context_versions (
    id BIGINT NOT NULL AUTO_INCREMENT, project_id VARCHAR(64) NOT NULL, request_id VARCHAR(128) NOT NULL,
    uri VARCHAR(1024) NOT NULL, title VARCHAR(255) NOT NULL, excerpt TEXT NULL, tags_json MEDIUMTEXT NULL,
    by_id VARCHAR(128) NULL, written_at DATETIME(3) NOT NULL, replaced_by_id VARCHAR(128) NULL, replaced_at DATETIME(3) NOT NULL,
    PRIMARY KEY (id), KEY kb_context_versions_project_request (project_id, request_id)
  ) CHARACTER SET utf8mb4`)
}

export function createMemoryContextImportStore({ now = () => Date.now(), staleMs = STALE_IMPORT_MS } = {}) {
  const rows = new Map()
  const versions = []
  const key = (projectId, requestId) => `${projectId}\n${requestId}`
  return {
    async claim(projectId, requestId, fingerprint) {
      const row = rows.get(key(projectId, requestId))
      if (!row || (row.state === 'pending' && now() - row.updatedAt > staleMs)) {
        rows.set(key(projectId, requestId), { fingerprint, state: 'pending', result: null, updatedAt: now() })
        return { state: 'claimed' }
      }
      return { state: row.state, fingerprint: row.fingerprint, result: row.result, updatedAt: row.updatedAt }
    },
    async complete(projectId, requestId, result) {
      const row = rows.get(key(projectId, requestId))
      if (row) Object.assign(row, { state: 'done', result, updatedAt: now() })
    },
    async recordVersion(value) { versions.push({ id: versions.length + 1, ...value }) },
    versions,
    async settle(projectId, requestId, importId, error, uri) {
      const row = rows.get(key(projectId, requestId))
      if (row?.state === 'done' && importId && row.result?.importId === importId) row.result = settledResult(row.result, error, uri)
    },
    async release(projectId, requestId) {
      if (rows.get(key(projectId, requestId))?.state === 'pending') rows.delete(key(projectId, requestId))
    },
    async drop(projectId, requestId, uri) { const row = rows.get(key(projectId, requestId)); if (row?.state === 'done' && row.result?.uri === uri) rows.delete(key(projectId, requestId)) },
    async excerpts() {
      return [...rows].filter(([k, row]) => k.includes('\nsay-') && row.state === 'done' && row.result?.uri)
        .map(([k, row]) => ({ projectId: k.slice(0, k.indexOf('\n')), requestId: k.slice(k.indexOf('\n') + 1), uri: row.result.uri, updatedAt: row.updatedAt }))
    },
    async results(projectId) {
      const done = [...rows].filter(([k, row]) => k.startsWith(`${projectId}\n`) && row.state === 'done' && row.result)
      // requestId: the id each record is kept under, for whoever has to write a new version of that record.
      return [...done.filter(([k]) => !k.includes('\nclassify:')), ...done.filter(([k]) => k.includes('\nclassify:'))].map(([k, row]) => ({ ...row.result, requestId: k.slice(k.indexOf('\n') + 1) }))
    },
    async judge(projectId, requestId, uri, nature) {
      const row = rows.get(key(projectId, requestId))
      if (row?.state !== 'done' || row.result?.uri !== uri) return
      const { judged: _judged, ...result } = row.result
      row.result = nature ? { ...result, judged: nature } : result
    },
    async latestAt(projectId, uris) {
      const found = [...rows].filter(([k, row]) => k.startsWith(`${projectId}\n`) && !k.includes('\nclassify:') && row.state === 'done' && uris.includes(row.result?.uri))
        .reduce((last, next) => !last || next[1].updatedAt >= last[1].updatedAt ? next : last, null)
      return found ? this.one(projectId, found[0].slice(projectId.length + 1)) : null
    },
    async one(projectId, requestId) {
      const row = rows.get(key(projectId, requestId))
      return row?.state === 'done' && row.result ? { ...structuredClone(row.result), requestId, fingerprint: row.fingerprint } : null
    },
    async setKind(projectId, uri, kind) {
      rows.set(key(projectId, classifyId(uri)), { fingerprint: '', state: 'done', result: { uri, tags: [`kind=${kind}`] }, updatedAt: now() })
    },
    async takeover(projectId, requestId, claim, fingerprint) {
      const row = rows.get(key(projectId, requestId))
      if (row?.state !== 'done' || row.updatedAt !== claim.updatedAt) return false
      Object.assign(row, { fingerprint, state: 'pending', result: null, updatedAt: now() })
      return true
    },
  }
}

export function createContextImportStore(pool, { staleMs = STALE_IMPORT_MS } = {}) {
  const read = async (projectId, requestId) => {
    const [rows] = await pool.query('SELECT fingerprint, state, result_json, updated_at FROM kb_context_imports WHERE project_id=? AND request_id=?', [projectId, requestId])
    return rows[0] ?? null
  }
  return {
    async claim(projectId, requestId, fingerprint) {
      const at = new Date()
      const [inserted] = await pool.query('INSERT IGNORE INTO kb_context_imports (project_id,request_id,fingerprint,state,created_at,updated_at) VALUES (?,?,?,?,?,?)',
        [projectId, requestId, fingerprint, 'pending', at, at])
      if (inserted.affectedRows) return { state: 'claimed' }
      const row = await read(projectId, requestId)
      if (!row) return this.claim(projectId, requestId, fingerprint)
      if (row.state === 'pending' && at - new Date(row.updated_at) > staleMs) {
        // Only one retry wins the takeover: the update matches the exact pending row it read.
        const [taken] = await pool.query('UPDATE kb_context_imports SET fingerprint=?, updated_at=? WHERE project_id=? AND request_id=? AND state=? AND updated_at=?',
          [fingerprint, at, projectId, requestId, 'pending', row.updated_at])
        if (taken.affectedRows) return { state: 'claimed' }
        return this.claim(projectId, requestId, fingerprint)
      }
      return { state: row.state, fingerprint: row.fingerprint, result: row.result_json ? JSON.parse(row.result_json) : null, updatedAt: row.updated_at }
    },
    async complete(projectId, requestId, result) {
      await pool.query('UPDATE kb_context_imports SET state=?, result_json=?, updated_at=? WHERE project_id=? AND request_id=?',
        ['done', JSON.stringify(result), new Date(), projectId, requestId])
    },
    async recordVersion(value) {
      await pool.query('INSERT INTO kb_context_versions (project_id,request_id,uri,title,excerpt,tags_json,by_id,written_at,replaced_by_id,replaced_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
        [value.projectId, value.requestId, value.uri, [...String(value.title ?? '')].slice(0, 255).join(''), value.excerpt ?? '', JSON.stringify(value.tags ?? []), value.byId ?? null, value.writtenAt, value.replacedById ?? null, value.replacedAt])
    },
    /**
     * The store finished (or gave up on) the work it still had when the import answered: the mark comes off the record
     * of that one write (importId). The id is looked for in the stored text by the database, in the same statement that
     * writes, so a record that a later write has taken over is left alone whichever server runs this.
     */
    async settle(projectId, requestId, importId, error, uri) {
      if (!/^[0-9a-f]{16}$/.test(String(importId))) return
      const row = await read(projectId, requestId)
      if (row?.state !== 'done' || !row.result_json) return
      let result
      try { result = JSON.parse(row.result_json) } catch { return }
      if (result?.importId !== importId) return
      await pool.query('UPDATE kb_context_imports SET result_json=? WHERE project_id=? AND request_id=? AND state=? AND INSTR(result_json, ?) > 0',
        [JSON.stringify(settledResult(result, error, uri)), projectId, requestId, 'done', `"importId":"${importId}"`])
    },
    async release(projectId, requestId) {
      await pool.query('DELETE FROM kb_context_imports WHERE project_id=? AND request_id=? AND state=?', [projectId, requestId, 'pending'])
    },
    /** Forgets a finished record (an entry taken out of the project); one being moved right now stays. */
    async drop(projectId, requestId, uri) {
      // Only the record checked: moved since, the record says where it is now and stays.
      await pool.query("DELETE FROM kb_context_imports WHERE project_id=? AND request_id=? AND state='done' AND JSON_UNQUOTE(JSON_EXTRACT(result_json, '$.uri'))=?", [projectId, requestId, uri])
    },
    /** Every excerpt filed anywhere (conversation-excerpts.mjs), for the sweep that checks each is where it should be. */
    async excerpts() {
      const [rows] = await pool.query("SELECT project_id, request_id, result_json, updated_at FROM kb_context_imports WHERE request_id LIKE 'say-%' AND state='done' AND result_json IS NOT NULL")
      return rows.flatMap(row => { try { const { uri } = JSON.parse(row.result_json); return uri ? [{ projectId: row.project_id, requestId: row.request_id, uri, updatedAt: +new Date(row.updated_at) }] : [] } catch { return [] } })
    },
    /** What each finished import of a project answered (its uri and tags): the tags of an entry without asking the store per entry. */
    async results(projectId) {
      const [rows] = await pool.query("SELECT request_id, result_json FROM kb_context_imports WHERE project_id=? AND state=? AND result_json IS NOT NULL ORDER BY (request_id LIKE 'classify:%'), updated_at", [projectId, 'done'])
      // requestId: the id each record is kept under, for whoever has to write a new version of that record.
      return rows.flatMap(row => { try { return [{ ...JSON.parse(row.result_json), requestId: row.request_id }] } catch { return [] } })
    },
    /**
     * A person said whether an entry is an original. It stays with the record of the very push the entry came from, beside
     * the tags that push was filed under: it moves with the entry, and a new version or another entry at the address does
     * not have it. The tags themselves are left as they were (hidden-notes.mjs goes by them). No nature: taken back.
     */
    async judge(projectId, requestId, uri, nature) {
      await pool.query(`UPDATE kb_context_imports SET result_json=${nature ? "JSON_SET(result_json, '$.judged', ?)" : "JSON_REMOVE(result_json, '$.judged')"} WHERE project_id=? AND request_id=? AND state='done' AND JSON_UNQUOTE(JSON_EXTRACT(result_json, '$.uri'))=?`, [...(nature ? [nature] : []), projectId, requestId, uri])
    },
    /** The record of the push the entry at an address is from now: an earlier one there is of an entry deleted since. */
    async latestAt(projectId, uris) {
      const [[row]] = await pool.query("SELECT request_id FROM kb_context_imports WHERE project_id=? AND state='done' AND request_id NOT LIKE 'classify:%' AND JSON_UNQUOTE(JSON_EXTRACT(result_json, '$.uri')) IN (?) ORDER BY updated_at DESC LIMIT 1", [projectId, uris])
      return row ? this.one(projectId, row.request_id) : null
    },
    /** One finished record as it is now, with the fingerprint of what was pushed; null when there is none. */
    async one(projectId, requestId) {
      const row = await read(projectId, requestId)
      if (row?.state !== 'done' || !row.result_json) return null
      try { return { ...JSON.parse(row.result_json), requestId, fingerprint: row.fingerprint } } catch { return null }
    },
    async setKind(projectId, uri, kind) {
      const at = new Date()
      await pool.query('INSERT INTO kb_context_imports (project_id,request_id,fingerprint,state,result_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE state=VALUES(state), result_json=VALUES(result_json), updated_at=VALUES(updated_at)',
        [projectId, classifyId(uri), '0'.repeat(64), 'done', JSON.stringify({ uri, tags: [`kind=${kind}`] }), at, at])
    },
    // Matching updated_at lets only one of two concurrent new versions take the record over.
    async takeover(projectId, requestId, claim, fingerprint) {
      const [taken] = await pool.query('UPDATE kb_context_imports SET fingerprint=?, state=?, result_json=NULL, updated_at=? WHERE project_id=? AND request_id=? AND state=? AND updated_at=?',
        [fingerprint, 'pending', new Date(), projectId, requestId, 'done', claim.updatedAt])
      return taken.affectedRows > 0
    },
  }
}
