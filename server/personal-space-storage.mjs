import { classifyId } from './context-imports.mjs'
import { projectContextRoot } from './context-api.mjs'
import { PERSONAL_SPACE_CLIENT } from './knowledge-base-project-store.mjs'

/**
 * A personal space is stored under its id, so it can be renamed with its owner. Spaces created before that were stored
 * under the name they had (`客户/个人空间/<名字>的个人空间`). This moves each of them to `客户/个人空间/<项目 id>` once:
 * the directory in OpenViking first, then the project record, then every uri kept in the database.
 *
 * Every step can be repeated. A move that stopped half-way is picked up by the next run: the directory is found at its
 * new place and only the remaining steps are done. Until the project record is switched, the space keeps working from
 * its old directory, and afterwards a uri from before the move is still recognised (the project keeps it as an alias).
 */
const PERSONAL_CLIENT = PERSONAL_SPACE_CLIENT

/**
 * The move is off until someone turns it on in app_settings (key `personalSpaceMove`): it rewrites stored uris and
 * relies on OpenViking moving a directory with its tags and index, so it is tried on one space before all of them.
 * 'on' moves every space; a list of project ids (commas or spaces) moves just those; anything else moves none.
 */
export const PERSONAL_SPACE_MOVE_SETTING = 'personalSpaceMove'
export function personalSpaceMoveScope(value) {
  const text = String(value ?? '').trim()
  if (!text || ['off', '0', 'false'].includes(text.toLowerCase())) return null
  if (text.toLowerCase() === 'on') return 'all'
  const ids = text.split(/[\s,，]+/).filter(id => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id))
  return ids.length ? new Set(ids) : null
}
const missing = error => error?.message === 'RESOURCE_NOT_FOUND'

/** `uri` moved with its directory: the same path below `to` when it is `from` or inside it, otherwise unchanged. */
export const movedUri = (uri, from, to) => typeof uri === 'string' && (uri === from || uri.startsWith(`${from}/`)) ? to + uri.slice(from.length) : uri

/** Every string in a stored JSON value that is a uri under `from`, moved to `to`. */
export function movedValue(value, from, to) {
  if (typeof value === 'string') return movedUri(value, from, to)
  if (Array.isArray(value)) return value.map(item => movedValue(item, from, to))
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, movedValue(item, from, to)]))
  return value
}

const like = text => `%${String(text).replace(/[\\%_]/g, '\\$&')}%`
const absent = error => error?.code === 'ER_NO_SUCH_TABLE'

/**
 * The uris Potluck keeps of a project's content: import records (and the kind someone gave an entry afterwards, whose key
 * is derived from the uri), shares, originals stored in OpenViking and message attachments.
 */
export function createStorageReferences(pool) {
  const rewriteJson = (text, from, to) => {
    let parsed
    try { parsed = JSON.parse(text) } catch { return null }
    const next = JSON.stringify(movedValue(parsed, from, to))
    return next === JSON.stringify(parsed) ? null : { value: movedValue(parsed, from, to), text: next }
  }
  return {
    /** Returns how many rows were changed; running it again changes none. */
    async rewrite({ projectId, from, to }) {
      const connection = await pool.getConnection()
      let changed = 0
      const each = async (select, params, update) => {
        let rows
        try { [rows] = await connection.query(select, params) } catch (error) { if (absent(error)) return; throw error }
        for (const row of rows) if (await update(row)) changed += 1
      }
      try {
        await connection.beginTransaction()
        await each('SELECT request_id, result_json FROM kb_context_imports WHERE project_id=? AND result_json LIKE ? FOR UPDATE', [projectId, like(from)], async row => {
          const moved = rewriteJson(row.result_json, from, to)
          if (!moved) return false
          // A kind given afterwards is filed under a key made from the uri, so the key moves with it.
          const requestId = String(row.request_id).startsWith('classify:') && typeof moved.value?.uri === 'string' ? classifyId(moved.value.uri) : row.request_id
          if (requestId !== row.request_id) await connection.query('DELETE FROM kb_context_imports WHERE project_id=? AND request_id=?', [projectId, requestId])
          await connection.query('UPDATE kb_context_imports SET request_id=?, result_json=? WHERE project_id=? AND request_id=?', [requestId, moved.text, projectId, row.request_id])
          return true
        })
        await each('SELECT id, uri FROM kb_promotions WHERE project_id=? AND uri LIKE ? FOR UPDATE', [projectId, like(from)], async row => {
          const uri = movedUri(row.uri, from, to)
          if (uri === row.uri) return false
          await connection.query('UPDATE kb_promotions SET uri=? WHERE id=?', [uri, row.id])
          return true
        })
        await each("SELECT id, ov_uri FROM kb_context_files WHERE project_id=? AND storage='ov' AND ov_uri LIKE ? FOR UPDATE", [projectId, like(from)], async row => {
          const uri = movedUri(row.ov_uri, from, to)
          if (uri === row.ov_uri) return false
          await connection.query('UPDATE kb_context_files SET ov_uri=? WHERE id=?', [uri, row.id])
          return true
        })
        // An attachment is a share of an entry in the sender's own space; the message may be anyone's.
        await each('SELECT id, attachments_json FROM kb_messages WHERE attachments_json LIKE ? FOR UPDATE', [like(from)], async row => {
          const moved = rewriteJson(row.attachments_json, from, to)
          if (!moved) return false
          await connection.query('UPDATE kb_messages SET attachments_json=? WHERE id=?', [moved.text, row.id])
          return true
        })
        await connection.commit()
        return changed
      } catch (error) {
        await connection.rollback().catch(() => {})
        throw error
      } finally { connection.release() }
    },
  }
}

export function createPersonalSpaceStorage({ store, viking, getConfig, references, log = console }) {
  const exists = async (config, uri) => {
    try { await viking(config, 'stat', { uri }, { timeoutMs: 30_000 }); return true } catch (error) { if (missing(error)) return false; throw error }
  }
  const personal = async () => (await store.snapshot()).projects.filter(p => !p.deletedAt && p.client === PERSONAL_CLIENT && !p.departmentId)
  const moves = project => project.storageAlias && project.storageName === project.id
    ? { projectId: project.id, from: projectContextRoot({ ...project, storageName: project.storageAlias }), to: projectContextRoot(project) } : null

  /** Moves one space to its id directory. Returns 'moved', 'empty' (nothing was stored yet) or 'done' (already there). */
  async function migrate(project) {
    if (project.storageName === project.id) return 'done'
    const config = await getConfig()
    const from = projectContextRoot(project), to = projectContextRoot({ ...project, storageName: project.id })
    const [hasFrom, hasTo] = [await exists(config, from), await exists(config, to)]
    // Both there means something was written to the old place after an earlier move; merging is not this job's call.
    if (hasFrom && hasTo) throw new Error('新旧目录同时存在，需要人工核对后再迁移')
    if (hasFrom) {
      await viking(config, 'mv', { fromUri: from, toUri: to }, { timeoutMs: 300_000 })
      if (!await exists(config, to)) throw new Error('目录移动后在新位置找不到，保留原状待核对')
    }
    // From here the space reads and writes the new directory; the old one stays known as its alias.
    await store.relocate(project.id, project.id)
    const rewritten = await references.rewrite({ projectId: project.id, from, to })
    log.info(JSON.stringify({ event: 'vault.personal_space.relocated', projectId: project.id, moved: hasFrom || hasTo, rewritten }))
    // Something saved while the directory was moving lands in the old place again; it is reported, never dropped.
    if (hasFrom && await exists(config, from).catch(() => false)) log.error(JSON.stringify({ event: 'vault.personal_space.leftover', projectId: project.id, uri: from }))
    return hasFrom || hasTo ? 'moved' : 'empty'
  }

  return {
    migrate,
    /**
     * Moves the spaces still stored under a name: all of them, or only those in `only` (a Set of project ids). With
     * `repair`, also goes over the uris of the spaces moved earlier, so a run that stopped between the move and the
     * database update is completed.
     */
    async sweep({ repair = false, only = 'all' } = {}) {
      const result = { moved: 0, empty: 0, failed: 0, repaired: 0 }
      for (const project of (await personal()).filter(p => only === 'all' || only.has(p.id))) {
        try {
          if (project.storageName !== project.id) result[await migrate(project)] += 1
          else if (repair && moves(project)) result.repaired += await references.rewrite(moves(project))
        } catch (error) {
          result.failed += 1
          log.error(JSON.stringify({ event: 'vault.personal_space.relocate_failed', projectId: project.id, error: error.message }))
        }
      }
      return result
    },
    /** How many spaces are still stored under a name. */
    async pending() { return (await personal()).filter(p => p.storageName !== p.id).length },
  }
}
