import { randomUUID } from 'node:crypto'
import { appError, errorBody } from './i18n/index.mjs'

// Each field's own words for CACHE_FIELD_INVALID (a title's are the code's own).
const FIELD_WORDS = { project: 'admin.cache.field.project', purpose: 'admin.cache.field.purpose', tag: 'admin.cache.field.tag', summary: 'admin.cache.field.summary', content: 'admin.cache.field.content', sessionRef: 'admin.cache.field.sessionRef' }
function text(value, field, max, required = false) {
  if (typeof value !== 'string' || value.length > max || (required && !value.trim())) {
    throw appError('CACHE_FIELD_INVALID', 400, { max }, FIELD_WORDS[field] ? { key: FIELD_WORDS[field] } : undefined)
  }
  return value.trim()
}

export function validateContext(input) {
  if (input?.labelsConfirmed !== true) throw appError('CACHE_LABELS_UNCONFIRMED')
  if (!Array.isArray(input.tags) || input.tags.length > 20) throw appError('CACHE_TAGS_INVALID', 400, { max: 20 })
  return {
    title: text(input.title, 'title', 200, true),
    project: text(input.project, 'project', 200, true),
    purpose: text(input.purpose, 'purpose', 500, true),
    tags: [...new Set(input.tags.map(tag => text(tag, 'tag', 80, true)))],
    summary: text(input.summary, 'summary', 4000, true),
    content: text(input.content, 'content', 500000, true),
    sessionRef: text(input.sessionRef ?? '', 'sessionRef', 1000),
  }
}

/** Cache entries are stored in the platform database. */
export function createContextRepository(pool) {
  const decode = row => row && ({ ...row, tags: typeof row.tags === 'string' ? JSON.parse(row.tags) : row.tags })
  const columns = 'id, space_id AS spaceId, title, project, purpose, tags, summary, content, session_ref AS sessionRef, revision, created_at AS createdAt, updated_at AS updatedAt'
  return {
    async list({ spaceId, q = '', project = '' } = {}) {
      const conditions = ['deleted_at IS NULL']; const values = []
      if (spaceId) { conditions.push('space_id=?'); values.push(spaceId) }
      if (project) { conditions.push('project=?'); values.push(project) }
      if (q) {
        conditions.push('(LOCATE(?,title)>0 OR LOCATE(?,project)>0 OR LOCATE(?,purpose)>0 OR LOCATE(?,summary)>0 OR LOCATE(?,CAST(tags AS CHAR))>0)')
        values.push(...Array(5).fill(String(q).slice(0, 200)))
      }
      const [rows] = await pool.query(`SELECT ${columns.replace('content, ', '')} FROM context_caches WHERE ${conditions.join(' AND ')} ORDER BY updated_at DESC LIMIT 500`, values)
      return rows.map(decode)
    },
    async get(id, spaceId) {
      const [rows] = await pool.query(`SELECT ${columns} FROM context_caches WHERE id=? AND deleted_at IS NULL${spaceId ? ' AND space_id=?' : ''}`, spaceId ? [id, spaceId] : [id])
      return decode(rows[0]) ?? null
    },
    async save(input, spaceId, id = randomUUID(), revision) {
      const data = validateContext(input)
      const values = [data.title, data.project, data.purpose, JSON.stringify(data.tags), data.summary, data.content, data.sessionRef]
      if (revision != null) {
        if (!Number.isInteger(revision) || revision < 1) throw appError('CACHE_REVISION_MISSING')
        const [result] = await pool.query(`UPDATE context_caches SET title=?,project=?,purpose=?,tags=?,summary=?,content=?,session_ref=?,revision=revision+1 WHERE id=? AND space_id=? AND revision=? AND deleted_at IS NULL`, [...values, id, spaceId, revision])
        if (!result.affectedRows) throw appError('CACHE_CONFLICT')
      } else {
        await pool.query('INSERT INTO context_caches (title,project,purpose,tags,summary,content,session_ref,id,space_id) VALUES (?,?,?,?,?,?,?,?,?)', [...values, id, spaceId])
      }
      return this.get(id, spaceId)
    },
    async remove(id, spaceId) {
      const [result] = await pool.query('UPDATE context_caches SET deleted_at=CURRENT_TIMESTAMP(3) WHERE id=? AND space_id=? AND deleted_at IS NULL', [id, spaceId])
      if (!result.affectedRows) throw appError('CACHE_NOT_FOUND', 404)
      return { removed: true, recoverable: true }
    },
  }
}

// Errors are said in the request's language (docs/i18n.md); one that is not ours says only that the request failed.
const failed = (req, res, error) => res.status(error.statusCode || 400).json(errorBody(req, error))
const missing = (req, res) => res.status(404).json(errorBody(req, appError('CACHE_NOT_FOUND', 404)))
const noRevision = () => appError('CACHE_REVISION_MISSING', 400, null, { key: 'admin.cache.revisionMissing' })

/** Cache management endpoints are protected by the platform management middleware. */
export function registerContextRoutes(app, { repository }) {
  const base = '/api/context-caches'
  const route = handler => async (req, res) => {
    try {
      await handler(req, res)
    } catch (error) { failed(req, res, error) }
  }
  app.get(base, route(async (req, res) => res.json({ caches: await repository.list(req.query) })))
  app.get(`${base}/:id`, route(async (req, res) => {
    const cache = await repository.get(req.params.id)
    if (!cache) return missing(req, res)
    res.json({ cache })
  }))
  app.put(`${base}/:id`, route(async (req, res) => {
    const cache = await repository.get(req.params.id)
    if (!cache) return missing(req, res)
    if (req.body.revision == null) throw noRevision()
    res.json({ cache: await repository.save(req.body, cache.spaceId, cache.id, req.body.revision) })
  }))
  app.delete(`${base}/:id`, route(async (req, res) => {
    const cache = await repository.get(req.params.id)
    if (!cache) return missing(req, res)
    res.json(await repository.remove(cache.id, cache.spaceId))
  }))
}

/** Scope must be derived from a verified identity, never from query/body fields. */
export function registerScopedContextRoutes(app, { base, repository, resolveScope }) {
  const route = handler => async (req, res) => {
    try {
      const scope = await resolveScope(req)
      if (!scope) throw appError('CACHE_SCOPE_MISSING')
      await handler(req, res, scope)
    } catch (error) { failed(req, res, error) }
  }
  app.get(base, route(async (req, res, scope) => res.json({ caches: await repository.list({ q: req.query.q, project: req.query.project, spaceId: scope }) })))
  app.post(base, route(async (req, res, scope) => res.status(201).json({ cache: await repository.save(req.body, scope) })))
  app.get(`${base}/:id`, route(async (req, res, scope) => {
    const cache = await repository.get(req.params.id, scope)
    if (!cache) return missing(req, res)
    res.json({ cache })
  }))
  app.put(`${base}/:id`, route(async (req, res, scope) => {
    const cache = await repository.get(req.params.id, scope)
    if (!cache) return missing(req, res)
    if (req.body.revision == null) throw noRevision()
    res.json({ cache: await repository.save(req.body, scope, cache.id, req.body.revision) })
  }))
  app.delete(`${base}/:id`, route(async (req, res, scope) => {
    const cache = await repository.get(req.params.id, scope)
    if (!cache) return missing(req, res)
    res.json(await repository.remove(cache.id, scope))
  }))
}
