import { DEFAULT_LOCALE, appError, errorMessage, localeOf, t } from './i18n/index.mjs'
import { PERSONAL_SPACE_CLIENT, bindingProjectIds, listIn, personalSpaceLabel } from './knowledge-base-project-store.mjs'
import { maskPluginSecrets } from './vault-plugins.mjs'

// Personal spaces are created per person and need no managing, so they stay out of the management lists.
const managed = project => project.client !== PERSONAL_SPACE_CLIENT

/** The cards with the projects each is bound to, named for a reader in `locale` (a personal space in their words). */
function decorate(cards, state, locale) {
  const projects = new Map(state.projects.filter(p => !p.deletedAt).map(p => [p.id, p]))
  const bindings = new Map(state.bindings.map(b => [b.spaceId, b]))
  return cards.map(card => {
    const binding = bindings.get(card.spaceId)
    const memberships = bindingProjectIds(binding).map(id => projects.get(id)).filter(Boolean)
    const names = memberships.map(p => personalSpaceLabel(p, locale))
    // A personal space's own library is called what the space is.
    const own = projects.get(card.spaceId)?.client === PERSONAL_SPACE_CLIENT ? { name: personalSpaceLabel(projects.get(card.spaceId), locale) } : {}
    return { ...card, ...own, projectIds: memberships.map(p => p.id), projectNames: names, projectId: memberships[0]?.id || null, projectName: listIn(locale, names) || t(locale, 'projects.category.general'), bindingRevision: binding?.revision || 0 }
  })
}
/**
 * Entries under each project's 沉淀/, counted in the background: the count asks the store once per project, which is
 * too slow for the list itself. A project not counted yet has none (null), and the page leaves the number out.
 */
export function createNoteCounts({ projects, count, everyMs = 10 * 60_000, log = console.error }) {
  const counts = new Map()
  let running = false, timer = null
  async function refresh() {
    if (running) return
    running = true
    try {
      for (const project of await projects()) {
        try { counts.set(project.id, await count(project)) } catch (error) { log(`Note count failed for ${project.name}: ${error.message}`) }
      }
    } catch (error) { log(`Note counts failed: ${error.message}`) } finally { running = false }
  }
  return {
    get: id => counts.get(id) ?? null,
    refresh,
    start() {
      if (timer) return
      void refresh()
      timer = setInterval(() => void refresh(), everyMs)
      timer.unref?.()
    },
    stop() {
      if (!timer) return
      clearInterval(timer)
      timer = null
    },
  }
}
/** `locale` (cards, list): the language of the names the reader is shown, the general category's among them. */
export function createKnowledgeBaseProjectService({ store, listCards, ensureCatalogue = async () => {}, noteCount = () => null }) {
  async function cards(locale = DEFAULT_LOCALE) { await ensureCatalogue(); return decorate(await listCards(), await store.snapshot(), locale) }
  return {
    store,
    cards,
    async list(locale = DEFAULT_LOCALE) {
      await ensureCatalogue()
      const catalogue = await listCards(), state = await store.snapshot(), spaces = decorate(catalogue, state, locale)
      const groups = [{ id: 'general', name: t(locale, 'projects.category.general'), description: t(locale, 'projects.category.generalDescription'), revision: 1 }, ...state.projects.filter(p => !p.deletedAt)]
      // Where each project stands (项目上下级): the one it is filed under, and the ones filed under it.
      const named = id => { const found = groups.find(p => p.id === id); return found ? { id: found.id, name: found.name } : null }
      return { projects: groups.map(p => {
        const members = spaces.filter(s => p.id === 'general' ? !s.projectIds.length : s.projectIds.includes(p.id))
        const below = p.id === 'general' ? [] : groups.filter(child => child.parentId === p.id).map(child => ({ id: child.id, name: child.name }))
        return { id: p.id, name: personalSpaceLabel(p, locale), description: p.description, client: p.client || '', industry: p.industry || '', revision: p.revision, count: members.length, noteCount: p.id === 'general' ? null : noteCount(p.id),
          ...(p.parentId && named(p.parentId) ? { parent: named(p.parentId) } : {}), ...(below.length ? { children: below } : {}),
          importedCount: members.filter(s => ['imported', 'imported-unverified'].includes(s.status)).length,
          availableCount: members.filter(s => s.status === 'imported' && s.resourceCheck === 'exists').length,
          unimportedCount: members.filter(s => s.status === 'unimported').length,
          errorCount: members.filter(s => s.status === 'error').length }
      }), spaces }
    },
  }
}
function bodyFields(body, allowed) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(k => !allowed.includes(k))) throw appError('REQUEST_FIELDS_UNSUPPORTED', 400, null, { key: 'projects.fieldsInvalid' })
  return body
}
export function registerKnowledgeBaseProjectRoutes(app, { service, plugins, notes, ownSpaces = async () => new Set(), listing = null, onProjectRenamed = null }) {
  const { store } = service
  const route = handler => async (req, res) => {
    res.set('Cache-Control', 'no-store')
    try { await handler(req, res) }
    catch (error) {
      // In the language the management page asks in. Anything not a refusal of the request is said as the service being
      // away; a code always goes along, PROJECT_ERROR when the error has none.
      const status = [400, 401, 403, 404, 409].includes(error.statusCode) ? error.statusCode : 503, locale = localeOf(req)
      res.status(status).json({ error: status === 503 && error.code !== 'CATALOGUE_REFRESH_FAILED' ? t(locale, 'projects.unavailable') : errorMessage(error, locale), code: error.code || 'PROJECT_ERROR' })
    }
  }
  // Project records are independent of external knowledge-base availability.
  app.get('/api/projects', route(async (_req, res) => res.json({ projects: (await store.listProjects()).filter(managed) })))
  app.get('/api/kb-projects', route(async (req, res) => {
    const list = await service.list(localeOf(req))
    // One's own personal space is listed with the projects; nobody else's is.
    const own = list.projects.some(p => !managed(p)) ? await ownSpaces(req) : new Set()
    // Where each project is listed in the directory people join from (部门 by default).
    const shown = listing ? await listing.all() : null
    const visible = list.projects.filter(p => managed(p) || own.has(p.id))
    const ids = new Set(visible.map(p => p.id))
    res.json({ spaces: list.spaces.filter(s => !s.projectIds.length || s.projectIds.every(id => ids.has(id))), projects: visible.map(p => shown ? { ...p, listing: shown.get(p.id) ?? 'department' } : p) })
  }))
  // Content is kept under 客户/<客户>/<项目>: a project made here without a client could never hold anything.
  const needsClient = value => { if (typeof value !== 'string' || !value.trim()) throw appError('PROJECT_CLIENT_REQUIRED', 400, null, { key: 'projects.clientRequired.management' }) }
  app.post('/api/kb-projects', route(async (req, res) => {
    const input = bodyFields(req.body, ['name', 'description', 'client', 'industry'])
    needsClient(input.client)
    res.status(201).json({ project: await store.create(input) })
  }))
  app.patch('/api/kb-projects/:id', route(async (req, res) => {
    const { listing: wanted, ...fields } = bodyFields(req.body, ['name', 'description', 'client', 'industry', 'expectedRevision', 'listing', 'allowTopicDirs'])
    // The listing is saved on its own: changing only who sees the project in the directory is not a new revision of it.
    if (wanted !== undefined) {
      if (!listing) throw appError('PROJECT_DIRECTORY_UNAVAILABLE')
      await listing.set(req.params.id, wanted)
    }
    // A department space has no client and keeps none; any other project may not have its client taken away.
    const existing = (await store.snapshot()).projects.find(p => p.id === req.params.id && !p.deletedAt) ?? null
    if (fields.client !== undefined && !existing?.departmentId) needsClient(fields.client)
    const changed = Object.keys(fields).some(key => key !== 'expectedRevision')
    const updated = changed ? await store.update(req.params.id, fields) : existing
    if (changed && onProjectRenamed && existing?.name && updated?.name && existing.name !== updated.name) {
      try { await onProjectRenamed(updated.id, existing.name, updated.name) }
      catch (err) { console.error(JSON.stringify({ event: 'kb_project.group_name_sync_failed', projectId: updated.id, from: existing.name, to: updated.name, error: err?.message || String(err) })) }
    }
    res.json({ project: updated, ...(wanted !== undefined ? { listing: wanted } : {}) })
  }))
  const project = async id => {
    const found = (await store.snapshot()).projects.find(p => p.id === id && !p.deletedAt)
    if (!found) throw appError('PROJECT_NOT_FOUND', 404)
    return found
  }
  // A personal space is opened from here by its owner only, whoever else knows its id.
  const shared = async (id, req) => { const found = await project(id); if (!managed(found) && !(await ownSpaces(req)).has(id)) throw appError('PROJECT_PERSONAL_SPACE', 403, null, { key: 'projects.personal.private' }); return found }
  if (notes) {
    // What people and agents filed under the project's 沉淀/: without this the page shows a project with no 知识库 as empty.
    app.get('/api/kb-projects/:id/notes', route(async (req, res) => res.json(await notes.list(await shared(req.params.id, req)))))
    app.get('/api/kb-projects/:id/notes/read', route(async (req, res) => res.json(await notes.read(await shared(req.params.id, req), String(req.query.uri ?? '')))))
    // Removes one dated entry (a wrong or duplicate import); folders and everything outside 沉淀/ are refused by the context layer.
    app.delete('/api/kb-projects/:id/notes', route(async (req, res) => {
      const { uri } = bodyFields(req.body, ['uri'])
      if (typeof uri !== 'string' || !uri.trim()) throw appError('PROJECT_ENTRY_MISSING')
      await notes.remove(await shared(req.params.id, req), uri)
      res.json({ removed: uri })
    }))
    // Fixes the kind of an entry nobody tagged, or tagged wrongly.
    app.patch('/api/kb-projects/:id/notes', route(async (req, res) => {
      const { uri, kind } = bodyFields(req.body, ['uri', 'kind'])
      if (typeof uri !== 'string' || !uri.trim()) throw appError('PROJECT_ENTRY_MISSING', 400, null, { key: 'projects.entry.toClassify' })
      res.json(await notes.classify(await shared(req.params.id, req), uri, kind))
    }))
  }
  if (plugins) {
    // Which plugins a project may query, with its own parameters (e.g. the board's table).
    app.get('/api/kb-projects/:id/plugins', route(async (req, res) => {
      await project(req.params.id)
      const bindings = new Map((await plugins.list(req.params.id)).map(b => [b.pluginId, b]))
      res.json({ plugins: plugins.catalog(localeOf(req)).map(p => {
        const b = bindings.get(p.id)
        return { ...p, binding: b ? { params: maskPluginSecrets(b.params), enabled: b.enabled === true || b.enabled === 1 } : null }
      }) })
    }))
    app.put('/api/kb-projects/:id/plugins/:pluginId', route(async (req, res) => {
      await project(req.params.id)
      if (!plugins.catalog().some(p => p.id === req.params.pluginId)) throw appError('PROJECT_PLUGIN_NOT_FOUND', 404)
      const { params, enabled } = bodyFields(req.body, ['params', 'enabled'])
      res.json({ binding: await plugins.set(req.params.id, req.params.pluginId, params, enabled) })
    }))
  }
  // The requests the deletion voids say so in the language of whoever deleted it.
  app.delete('/api/kb-projects/:id', route(async (req, res) => res.json(await store.remove(req.params.id, bodyFields(req.body, ['expectedRevision']).expectedRevision, { locale: localeOf(req) }))))
  app.put('/api/project-libraries/:spaceId/project', route(async (req, res) => {
    const body = bodyFields(req.body, ['projectIds', 'projectId', 'expectedRevision'])
    if ('projectIds' in body) {
      if (!Array.isArray(body.projectIds) || 'projectId' in body) throw appError('PROJECT_BINDING_LIST_INVALID')
    } else if (body.projectId !== null && typeof body.projectId !== 'string') throw appError('PROJECT_BINDING_TARGET_INVALID')
    res.json({ binding: await store.bind({ spaceId: req.params.spaceId, ...body }) })
  }))
  app.post('/api/kb-projects/:id/bindings', route(async (req, res) => {
    const body = bodyFields(req.body, ['bindings'])
    if (!Array.isArray(body.bindings)) throw appError('PROJECT_BINDINGS_MISSING')
    body.bindings.forEach(b => bodyFields(b, ['spaceId', 'expectedRevision']))
    res.json({ bindings: await store.bindMany(req.params.id, body.bindings) })
  }))
}
