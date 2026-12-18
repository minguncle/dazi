import { createHash } from 'node:crypto'
import { canonicalProjectUri } from './knowledge-base-project-access.mjs'
import { appError } from './i18n/index.mjs'

/**
 * Entries put out of sight without being deleted. A row here is all it takes: search, lists, counts and reading leave
 * the entry out from that moment, and taking the row back shows it again exactly as it was. The text, its tags, its
 * shares and its history are never touched.
 * Used for what an author takes back, and for the rewritten know-how of before the switch to excerpts (archiveRewrites).
 * Afterwards 状态=已过期 is put on the entries as well, in the background: the store then leaves them out by itself, so
 * a search does not spend its few places on entries nobody will see. What the state was is kept for the way back.
 */
export const entryOf = uri => {
  let plain
  try { plain = canonicalProjectUri(String(uri)) } catch { plain = String(uri).replace(/\/$/, '') }
  const parts = plain.split('/'), at = parts.findIndex(part => { try { return /^\d{4}-\d{2}-\d{2}_/.test(decodeURIComponent(part)) } catch { return false } })
  return at < 0 ? plain : parts.slice(0, at + 1).join('/')
}
const hashOf = uri => createHash('sha256').update(entryOf(uri)).digest('hex')
const stateOf = tags => (Array.isArray(tags) ? tags : []).map(String).find(tag => tag.startsWith('状态='))?.slice(3) || '有效'

export async function migrateHiddenNotes(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_hidden_notes (
    uri_hash CHAR(64) NOT NULL PRIMARY KEY, project_id VARCHAR(64) NOT NULL, uri VARCHAR(1000) NOT NULL,
    batch VARCHAR(64) NOT NULL, reason VARCHAR(64) NOT NULL DEFAULT '', state_before VARCHAR(16) NOT NULL DEFAULT '有效',
    tagged_at DATETIME(3) NULL, hidden_at DATETIME(3) NOT NULL,
    INDEX kb_hidden_notes_batch (batch), INDEX kb_hidden_notes_project (project_id)) CHARACTER SET utf8mb4`)
}

export function createHiddenNotes({ pool, now = () => new Date() }) {
  return {
    /** Which of these addresses are out of sight: a predicate, so a caller filters with it. Asked of the database every time. */
    async among(uris) {
      const hashes = [...new Set(uris.map(hashOf))], found = new Set()
      for (let i = 0; i < hashes.length; i += 1000) {
        const [rows] = await pool.query('SELECT uri_hash FROM kb_hidden_notes WHERE uri_hash IN (?)', [hashes.slice(i, i + 1000)])
        for (const row of rows) found.add(row.uri_hash)
      }
      return uri => found.size > 0 && found.has(hashOf(uri))
    },
    async hide(entries, { batch, reason = '' }) {
      for (let i = 0; i < entries.length; i += 500) {
        const values = entries.slice(i, i + 500).map(entry => [hashOf(entry.uri), entry.projectId, entryOf(entry.uri), batch, reason, entry.state || '有效', now()])
        // One already hidden stays in the batch that hid it, so undoing this one does not bring back what another took away.
        if (values.length) await pool.query('INSERT IGNORE INTO kb_hidden_notes (uri_hash,project_id,uri,batch,reason,state_before,hidden_at) VALUES ?', [values])
      }
    },
    /**
     * Taking back goes by the entry's own id, since its address can change and be used again. `withdraw` is kept under
     * the id; `filed` is told each address an entry ends up at: one taken back is hidden there too, and whatever else
     * moves into an address that was only hidden for a withdrawal can be seen. All this only bridges the minutes until
     * the entry itself is set aside (context-api setAside); then the marks come off.
     */
    async withdraw(id, projectId) { await this.hide([{ projectId, uri: `taken-back/${projectId}/${id}` }], { batch: `taken-back:${id}`, reason: '本人撤回' }) },
    async filed(projectId, requestId, uri, { release = true } = {}) {
      const id = /^say-(.+)$/.exec(requestId)?.[1] ?? ''
      if (release) await pool.query("DELETE FROM kb_hidden_notes WHERE uri_hash=? AND batch LIKE 'taken-back:%' AND batch<>?", [hashOf(uri), `taken-back:${id}`])
      if (id && (await this.among([`taken-back/${projectId}/${id}`]))(`taken-back/${projectId}/${id}`)) await this.hide([{ projectId, uri }], { batch: `taken-back:${id}`, reason: '本人撤回' })
    },
    /** Addresses hidden for a withdrawal, for the sweep to check whose they are by now. */
    /** What is still to be moved out: one row per project an excerpt was taken back from (`withdraw`). */
    async todo(limit) {
      const [rows] = await pool.query("SELECT uri FROM kb_hidden_notes WHERE uri LIKE 'taken-back/%' ORDER BY hidden_at LIMIT ?", [limit])
      return rows.map(r => { const [, projectId, id] = r.uri.split('/'); return { projectId, id, uri: r.uri } })
    },
    /** Looked at and left as it is: to the back of the line, so a few that keep failing never hold up the rest. */
    async later(uris) { if (uris.length) await pool.query('UPDATE kb_hidden_notes SET hidden_at=? WHERE uri_hash IN (?)', [now(), uris.map(hashOf)]) },
    async leftovers(limit) {
      const [rows] = await pool.query("SELECT project_id, uri, batch FROM kb_hidden_notes WHERE batch LIKE 'taken-back:%' AND uri NOT LIKE 'taken-back/%' ORDER BY hidden_at LIMIT ?", [limit])
      return rows.map(r => ({ projectId: r.project_id, uri: r.uri, batch: r.batch }))
    },
    async list(batch, { tagged } = {}) {
      const [rows] = await pool.query(`SELECT * FROM kb_hidden_notes WHERE batch=?${tagged === undefined ? '' : tagged ? ' AND tagged_at IS NOT NULL' : ' AND tagged_at IS NULL'} ORDER BY uri_hash`, [batch])
      return rows.map(r => ({ projectId: r.project_id, uri: r.uri, state: r.state_before, tagged: Boolean(r.tagged_at) }))
    },
    async markTagged(uri, before) { await pool.query(`UPDATE kb_hidden_notes SET tagged_at=?${before ? ', state_before=?' : ''} WHERE uri_hash=?`, [now(), ...(before ? [before] : []), hashOf(uri)]) },
    async show(uris) { for (let i = 0; i < uris.length; i += 500) await pool.query('DELETE FROM kb_hidden_notes WHERE uri_hash IN (?)', [uris.slice(i, i + 500).map(hashOf)]) },
    async batches() {
      const [rows] = await pool.query("SELECT batch, COUNT(*) AS total, SUM(tagged_at IS NOT NULL) AS tagged, MIN(hidden_at) AS at FROM kb_hidden_notes WHERE batch NOT LIKE 'taken-back:%' GROUP BY batch")
      return rows.map(r => ({ batch: r.batch, total: Number(r.total), tagged: Number(r.tagged), hiddenAt: r.at }))
    },
  }
}

/** The import records, with every address they settle on told to `hidden`: an entry moved while it is being taken back stays taken back. */
export const followAddresses = (imports, hidden) => ({
  ...imports,
  async complete(projectId, requestId, result) {
    await imports.complete(projectId, requestId, result)
    if (result?.uri) await hidden.filed(projectId, requestId, result.uri)
  },
  async settle(projectId, requestId, importId, error, uri) {
    await imports.settle(projectId, requestId, importId, error, uri)
    // May come late, for an address that is somebody else's by now: it can hide its own entry there, never free one.
    if (uri) await hidden.filed(projectId, requestId, uri, { release: false })
  },
})

/** What the model rewrote from conversations before the switch: filed under mem-<uuid>, and marked as put together by AI. */
const isRewrite = record => /^mem-[0-9a-f-]{36}$/.test(String(record?.requestId ?? '')) && (record.tags ?? []).map(String).some(tag => tag === '性质=AI加工' || tag === '性质=ai加工')

/**
 * Archives those entries in every project and department space. Personal spaces are left alone: what is there steers
 * only its owner. plan() changes nothing; apply() hides them at once; restore() brings a batch back, whole or one project.
 */
export function createRewriteArchive({ hidden, projects, imports, setNoteStatus, scopeFor, log = console.error, pause = () => {} }) {
  const collect = async () => {
    const found = []
    for (const project of await projects()) {
      if (project.client === '个人空间') continue
      for (const record of await imports.results(project.id)) if (record?.uri && isRewrite(record)) found.push({ projectId: project.id, project: project.name, uri: record.uri, title: record.title ?? '', state: stateOf(record.tags) })
    }
    // What is out of date or moved already is out of search; bringing the batch back must not revive it.
    const gone = await hidden.among(found.map(item => item.uri))
    return found.filter(item => !['已过期', '已迁移'].includes(item.state) && !gone(item.uri))
  }
  const service = {
    async plan() {
      const entries = await collect(), byProject = {}
      for (const item of entries) byProject[item.project] = (byProject[item.project] ?? 0) + 1
      return { total: entries.length, byProject, batches: await hidden.batches() }
    },
    async apply({ batch, expected }) {
      if (!/^[a-z0-9-]{4,40}$/.test(String(batch ?? ''))) throw appError('ARCHIVE_BATCH', 400)
      const entries = await collect()
      // The person approved a number; a very different one means something else is being archived.
      if (!Number.isInteger(expected) || Math.abs(entries.length - expected) > Math.max(20, expected * 0.02)) throw appError('ARCHIVE_CHANGED', 409, { count: entries.length, expected: expected })
      await hidden.hide(entries, { batch, reason: '旧的自动提炼' })
      return { batch, hidden: entries.length }
    },
    /** Puts the state on a few entries at a time; run again until `left` is 0. Nothing depends on it having finished. */
    async tag({ batch, limit = 50 }) {
      const waiting = await hidden.list(batch, { tagged: false })
      let done = 0, failed = 0
      for (const item of waiting.slice(0, limit)) {
        try { const { before } = await setNoteStatus(await scopeFor(item.projectId), item.uri, '已过期') ?? {}; await hidden.markTagged(item.uri, before === '已过期' ? '' : before); done += 1 } catch (error) { failed += 1; log(`Archive tag failed: ${error.message}`) }
        await pause()
      }
      return { batch, done, failed, left: waiting.length - done }
    },
    /** The state goes back first, the row goes last: stopped half-way, the rest is still hidden and can be run again. */
    async restore({ batch, projectId, limit = 500 }) {
      const all = (await hidden.list(batch)).filter(item => !projectId || item.projectId === projectId)
      const back = []
      let failed = 0
      for (const item of all.slice(0, limit)) {
        try { if (item.tagged) await setNoteStatus(await scopeFor(item.projectId), item.uri, item.state); back.push(item.uri) } catch (error) { failed += 1; log(`Archive restore failed: ${error.message}`) }
      }
      await hidden.show(back)
      return { batch, restored: back.length, failed, left: all.length - back.length }
    },
  }
  return service
}
