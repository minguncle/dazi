import { createHash, randomUUID } from 'node:crypto'
import { DEFAULT_LOCALE, LOCALES, appError, normalizeLocale, t } from './i18n/index.mjs'

/** The client a personal space has: a value code compares, the same whatever the language, never words. */
export const PERSONAL_SPACE_CLIENT = '个人空间'
const sameText = (a, b) => String(a ?? '').normalize('NFC').trim().toLowerCase() === String(b ?? '').normalize('NFC').trim().toLowerCase()
/**
 * Names or IDs that go inside the words of an error or an answer, joined the way `locale` lists them (、 in Chinese,
 * commas otherwise). An error is put into words only after it is thrown, so a list in it follows the language of
 * whoever it is thrown for when that is known here, and the default otherwise.
 */
export const listIn = (locale, items) => [...items].join(normalizeLocale(locale) === 'zh-CN' ? '、' : ', ')

/**
 * A personal space is named after its owner when it is made, in the owner's language: 「{name}的个人空间」 or
 * "{name}'s personal space", with a number (the last four characters of the owner's id) when the plain name is taken.
 * The name is kept as it was made. Lists show it in the reader's language (personalSpaceLabel); a name in either
 * language counts as the owner's own (isPersonalSpaceName), and looking a project up by name finds a personal space by
 * either spelling (projectAnswersTo). PERSONAL_SPACE_CLIENT, not the name, is what says a project is one.
 */
export const personalSpaceName = (locale, name, number = null) => number
  ? t(locale, 'projects.personalSpace.numbered', { name, number })
  : t(locale, 'projects.personalSpace.name', { name })
const spacePatterns = new Map()
function spacePattern(locale, key) {
  const id = `${locale}\u0000${key}`
  if (!spacePatterns.has(id)) {
    const words = t(locale, key, { name: '\u0001', number: '\u0002' }).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    spacePatterns.set(id, new RegExp(`^${words.replace('\u0001', '(?<name>.+)').replace('\u0002', '(?<number>[^()（）]+?)')}$`, 'iu'))
  }
  return spacePatterns.get(id)
}
/** The owner's name (and number) a personal space's name was made from, in either language, or null. */
export function parsePersonalSpaceName(value) {
  const name = String(value ?? '').normalize('NFC').trim()
  for (const locale of LOCALES) for (const key of ['projects.personalSpace.numbered', 'projects.personalSpace.name']) {
    const found = spacePattern(locale, key).exec(name)
    if (found) return { name: found.groups.name, number: found.groups.number ?? null, locale }
  }
  return null
}
/** Whether `value` is the personal space name of someone called `ownerName`, in either language, plain or with `number`. */
export function isPersonalSpaceName(value, ownerName, number) {
  const parsed = parsePersonalSpaceName(value)
  return Boolean(parsed) && sameText(parsed.name, ownerName) && (parsed.number === null || number === undefined || sameText(parsed.number, number))
}
export const companyProjectNames = () => (process.env.DAZI_COMPANY_PROJECTS ?? 'Company').split(',').map(name => name.trim()).filter(Boolean)
export const topicDirsEnabled = project => project?.allowTopicDirs ?? companyProjectNames().includes(project?.name)

/**
 * The name a reader is shown for a project: a personal space whose name is its owner's (`ownerName`, when given) with
 * either language's suffix comes in `locale`'s words; anything else, a renamed space included, as it is.
 */
export function personalSpaceLabel(project, locale, ownerName) {
  const name = project?.name ?? ''
  if (project?.client !== PERSONAL_SPACE_CLIENT) return name
  const parsed = parsePersonalSpaceName(name)
  if (!parsed || (ownerName !== undefined && ownerName !== null && !sameText(parsed.name, ownerName))) return name
  return personalSpaceName(locale, parsed.name, parsed.number)
}
/** Whether a project goes by `wanted`: its own name, or for a personal space its name in either language. */
export function projectAnswersTo(project, wanted) {
  if (sameText(project?.name, wanted)) return true
  if (project?.client !== PERSONAL_SPACE_CLIENT) return false
  const parsed = parsePersonalSpaceName(project.name)
  return Boolean(parsed) && LOCALES.some(locale => sameText(personalSpaceName(locale, parsed.name, parsed.number), wanted))
}

/** The system categories' names in every language: no project may take one. */
const categoryNames = () => LOCALES.flatMap(locale => [t(locale, 'projects.category.all'), t(locale, 'projects.category.general')])
export function normalizeProjectInput(input = {}) {
  const name = typeof input.name === 'string' ? input.name.normalize('NFC').trim() : ''
  const description = input.description === undefined ? '' : input.description
  if (!name || [...name].length > 80 || categoryNames().some(category => sameText(category, name))) throw appError('PROJECT_NAME_INVALID', 400, { max: 80 })
  if (typeof description !== 'string' || [...description].length > 500) throw appError('PROJECT_DESCRIPTION_TOO_LONG', 400, { max: 500 })
  // 客户、行业 feed the OpenViking `客户` / `行业` tags; they stay optional standard names.
  const label = (value, code) => {
    if (value === undefined || value === null) return ''
    if (typeof value !== 'string' || [...value.normalize('NFC').trim()].length > 40) throw appError(code, 400, { max: 40 })
    return value.normalize('NFC').trim()
  }
  if (input.allowTopicDirs !== undefined && typeof input.allowTopicDirs !== 'boolean') throw appError('PROJECT_TOPIC_SETTING_INVALID', 400)
  const client = label(input.client, 'PROJECT_CLIENT_TOO_LONG'), industry = label(input.industry, 'PROJECT_INDUSTRY_TOO_LONG')
  // Uppercase first coalesces final sigma and expanding pairs (e.g. ß/SS).
  return { name, description: description.trim(), client, industry, ...(input.allowTopicDirs === undefined ? {} : { allowTopicDirs: input.allowTopicDirs }), nameKey: projectNameKey(name) }
}
function projectNameKey(value) {
  const canonicalName = String(value).normalize('NFC').trim().toLowerCase().toUpperCase().toLowerCase().normalize('NFC')
  return createHash('sha256').update(canonicalName).digest('hex')
}
// Where a project's content is stored: `storageName` when set, otherwise its name. A personal space is stored under
// its id, so its name is free to change. One created before that keeps its old directory (the name it had) until the
// content has been moved, and while it does nobody else may be created as, or renamed to, that name.
function assertNameFree(state, id, nameKey) {
  if (state.projects.some(p => p.id !== id && !p.deletedAt && p.nameKey === nameKey)) throw appError('PROJECT_NAME_TAKEN', 409)
  if (state.projects.some(p => p.id !== id && !p.deletedAt && p.storageName && projectNameKey(p.storageName) === nameKey)) throw appError('PROJECT_NAME_HELD', 409)
}
function revision(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw appError('PROJECT_REVISION_MISSING')
}
function activeProject(state, id) {
  // The general category's own record (a legacy project credential reaches it). Its name is the one no project may
  // take; lists show the category in the reader's language (knowledge-base-projects.mjs).
  if (id === 'general') return { id, name: '通用项目', description: '未绑定项目的知识库', revision: 1, credentialEpoch: Number(state.generalEpoch || 1) }
  const project = state.projects.find(p => p.id === id && !p.deletedAt)
  if (!project) throw appError('PROJECT_NOT_FOUND', 404)
  return project
}
function editable(id) { if (['general', 'all'].includes(id)) throw appError('PROJECT_CATEGORY_LOCKED') }

// 项目上下级 (parentId): a project may be filed under one parent project, two levels only. Personal spaces, department
// spaces and company-wide projects take no part.
export const PARENT_REQUEST_STATES = ['pending', 'approved', 'rejected', 'cancelled']
/**
 * Why a project takes no part in the hierarchy, as a kind: 'category' (a system category), 'personal', 'department',
 * 'company' (a company-wide project), or '' when it may. `companyWide`: the names everyone reads.
 */
export function parentExclusionKind(project, companyWide = []) {
  if (!project || ['general', 'all'].includes(project.id)) return 'category'
  if (project.client === PERSONAL_SPACE_CLIENT) return 'personal'
  if (project.departmentId) return 'department'
  if (companyWide.map(name => String(name).trim()).includes(project.name)) return 'company'
  return ''
}
/** The same in words (系统分类, 个人空间, … / system category, personal space, …) in `locale`, or '' when it may. */
export function parentExclusion(project, companyWide = [], locale = DEFAULT_LOCALE) {
  const kind = parentExclusionKind(project, companyWide)
  return kind ? t(locale, 'projects.exclusion.' + kind) : ''
}
/**
 * Whether `child` may be put under `parent`: neither is itself or excluded, the parent has no parent of its own and
 * the child has no children (two levels only), and walking up from the parent never comes back to the child.
 * `locale` joins the names a refusal lists.
 */
function checkParentPlacement(state, child, parent, companyWide, locale) {
  if (child.id === parent.id) throw appError('PROJECT_PARENT_SELF')
  for (const project of [child, parent]) {
    const kind = parentExclusionKind(project, companyWide)
    if (kind) throw appError('PROJECT_PARENT_EXCLUDED', 400, { name: project.name }, kind === 'category' ? undefined : { key: 'projects.parentExcluded.' + kind })
  }
  const live = state.projects.filter(p => !p.deletedAt)
  if (child.parentId && child.parentId !== parent.id) {
    const current = live.find(p => p.id === child.parentId)
    throw appError('PROJECT_PARENT_EXISTS', 409, { child: child.name, parent: current?.name ?? child.parentId })
  }
  if (parent.parentId) {
    const above = live.find(p => p.id === parent.parentId)
    throw appError('PROJECT_PARENT_DEPTH', 409, { parent: parent.name, above: above?.name ?? parent.parentId })
  }
  const below = live.filter(p => p.parentId === child.id)
  if (below.length) throw appError('PROJECT_PARENT_DEPTH', 409, { child: child.name, children: listIn(locale, below.map(p => p.name)) }, { key: 'projects.parent.hasChildren' })
  // The two rules above already rule a loop out; a damaged row must still never make one.
  const seen = new Set([child.id])
  for (let at = parent; at; at = live.find(p => p.id === at.parentId)) {
    if (seen.has(at.id)) throw appError('PROJECT_PARENT_CYCLE', 409)
    seen.add(at.id)
  }
}
const requestView = (state, request) => {
  const name = id => state.projects.find(p => p.id === id)?.name ?? id
  return { ...request, childName: name(request.childId), parentName: name(request.parentId) }
}
function checkRevision(actual, expected) { revision(expected); if (Number(actual) !== expected) throw appError('REVISION_CONFLICT', 409) }


// Legacy single bindings remain readable during the additive migration.
export function bindingProjectIds(binding) {
  return binding?.projectIds ?? (binding?.projectId ? [binding.projectId] : [])
}
export function bindingIncludesProject(binding, id) {
  const ids = bindingProjectIds(binding)
  return id === 'general' ? ids.length === 0 : ids.includes(id)
}

/** One mutation lock serializes the small classification set; no upstream I/O is performed in transactions. */
function projectStore(transact) {
  function bindInState(state, input, generalOnly = false) {
    const { spaceId, expectedRevision } = input
    const projectIds = input.projectIds ?? (input.projectId === null ? [] : [input.projectId])
    if (!Array.isArray(projectIds) || projectIds.length > 100 || projectIds.some(id => typeof id !== 'string' || !id) || new Set(projectIds).size !== projectIds.length) throw appError('PROJECT_BINDING_PROJECTS_INVALID', 400, { max: 100 })
    if (typeof spaceId !== 'string' || !state.spaces.some(s => s.spaceId === spaceId && s.isVisible !== false && s.isVisible !== 0)) throw appError('PROJECT_LIBRARY_NOT_FOUND', 404)
    if (state.spaces.some(s => s.spaceId === spaceId && s.fixedProject)) throw appError('PROJECT_LIBRARY_FIXED', 403)
    for (const id of projectIds) { editable(id); activeProject(state, id) }
    let binding = state.bindings.find(b => b.spaceId === spaceId)
    checkRevision(binding?.revision || 0, expectedRevision)
    if (generalOnly && bindingProjectIds(binding).length) throw appError('PROJECT_LIBRARY_ALREADY_BOUND', 409)
    if (!binding) { binding = { spaceId, projectId: null, revision: 0 }; state.bindings.push(binding) }
    Object.assign(binding, { projectIds: [...projectIds].sort(), projectId: [...projectIds].sort()[0] || null, revision: binding.revision + 1, updatedAt: new Date().toISOString() })
    return binding
  }
  return {
    snapshot: () => transact(state => state),
    listProjects: () => transact(state => state.projects.filter(p => !p.deletedAt).map(p => ({
      id: p.id, name: p.name, description: p.description, client: p.client || '', industry: p.industry || '', departmentId: p.departmentId || null, parentId: p.parentId || null, revision: p.revision,
      ...(p.allowTopicDirs === undefined ? {} : { allowTopicDirs: p.allowTopicDirs }),
      count: state.bindings.filter(b => bindingProjectIds(b).includes(p.id)).length,
    }))),
    catalogueIdentity: () => transact(state => state.identityHash || null),
    get: id => transact(state => activeProject(state, id)),
    create: input => transact(state => {
      const data = normalizeProjectInput(input)
      assertNameFree(state, null, data.nameKey)
      const now = new Date().toISOString()
      const id = randomUUID()
      // storageById: the content goes under the id, so the name never decides where it is.
      const project = { id, ...data, storageName: input.storageById ? id : null, storageAlias: null, departmentId: input.departmentId ? String(input.departmentId) : null, parentId: null, revision: 1, credentialEpoch: 1, deletedAt: null, createdAt: now, updatedAt: now }
      state.projects.push(project); return project
    }),
    // A department space is a project tied to one department; an existing project of the same name can become it.
    attachDepartment: (id, departmentId) => transact(state => {
      editable(id); const project = activeProject(state, id)
      if (project.departmentId && project.departmentId !== departmentId) throw appError('PROJECT_SPACE_OTHER_DEPARTMENT', 409)
      if (state.projects.some(p => p.id !== id && !p.deletedAt && p.departmentId === departmentId)) throw appError('PROJECT_DEPARTMENT_HAS_SPACE', 409)
      // A department space takes no part in the project hierarchy.
      if (project.parentId || state.projects.some(p => !p.deletedAt && p.parentId === id)) throw appError('PROJECT_SPACE_HAS_PARENT_LINKS', 409)
      // A department space has no client: its content lives under 部门空间/<部门>, not 客户/.
      Object.assign(project, { departmentId, client: '', revision: project.revision + 1, updatedAt: new Date().toISOString() }); return project
    }),
    update: (id, input) => transact(state => {
      editable(id); const project = activeProject(state, id); checkRevision(project.revision, input.expectedRevision)
      const data = normalizeProjectInput({ ...project, ...input })
      assertNameFree(state, id, data.nameKey)
      Object.assign(project, data, { revision: project.revision + 1, updatedAt: new Date().toISOString() }); return project
    }),
    // Changes what the project is called and nothing else: its content stays in the directory it already has,
    // so every stored uri (memories, imports, shares, message attachments) keeps pointing at it.
    rename: (id, input = {}) => transact(state => {
      editable(id); const project = activeProject(state, id)
      const data = normalizeProjectInput({ ...project, name: input.name, ...(input.description === undefined ? {} : { description: input.description }) })
      if (data.name === project.name && data.description === project.description) return project
      assertNameFree(state, id, data.nameKey)
      Object.assign(project, data, { storageName: project.storageName || project.name, revision: project.revision + 1, updatedAt: new Date().toISOString() }); return project
    }),
    // Records that the content now lives in another directory. The one it left is kept as an alias, so a uri saved
    // before the move can still be recognised.
    relocate: (id, storageName) => transact(state => {
      editable(id); const project = activeProject(state, id), previous = project.storageName || project.name
      const next = typeof storageName === 'string' ? storageName.normalize('NFC').trim() : ''
      if (!next || [...next].length > 80 || /[/\\\u0000-\u001f]/.test(next) || next === '.' || next === '..') throw appError('PROJECT_STORAGE_NAME_INVALID')
      if (next === previous) return project
      if (state.projects.some(p => p.id !== id && !p.deletedAt && (p.storageName || p.name) === next && (p.client || '') === (project.client || '') && Boolean(p.departmentId) === Boolean(project.departmentId))) throw appError('PROJECT_STORAGE_NAME_TAKEN', 409)
      Object.assign(project, { storageName: next, storageAlias: previous, revision: project.revision + 1, updatedAt: new Date().toISOString() }); return project
    }),
    // `locale`: the language of whoever deletes it, for the note left on the requests it voids (shown as it is later).
    remove: (id, expectedRevision, { locale = DEFAULT_LOCALE } = {}) => transact(async (state, loadParentRequests) => {
      editable(id); const project = activeProject(state, id); checkRevision(project.revision, expectedRevision)
      const now = new Date().toISOString(); let released = 0
      // A deleted project is nobody's parent or child any more, and requests still open about it are void.
      const below = state.projects.filter(p => !p.deletedAt && p.parentId === id)
      for (const child of below) Object.assign(child, { parentId: null, revision: child.revision + 1, updatedAt: now })
      for (const request of await loadParentRequests?.() ?? []) if (request.status === 'pending' && (request.childId === id || request.parentId === id)) {
        Object.assign(request, { status: 'cancelled', note: t(locale, 'projects.parent.record.projectDeleted'), decidedAt: now })
      }
      project.parentId = null
      for (const binding of state.bindings) if (bindingProjectIds(binding).includes(id)) {
        const projectIds = bindingProjectIds(binding).filter(value => value !== id)
        Object.assign(binding, { projectIds, projectId: projectIds[0] || null, revision: binding.revision + 1, updatedAt: now }); released++
      }
      Object.assign(project, { deletedAt: now, nameKey: null, revision: project.revision + 1, credentialEpoch: project.credentialEpoch + 1, updatedAt: now })
      return { deleted: true, released }
    }),
    bind: input => transact(state => bindInState(state, input)),
    bindMany: (id, bindings) => transact(state => {
      editable(id); activeProject(state, id)
      if (!Array.isArray(bindings) || !bindings.length || bindings.length > 100 || bindings.some(b => !b || typeof b !== 'object') || new Set(bindings.map(b => b.spaceId)).size !== bindings.length) throw appError('PROJECT_LIBRARIES_INVALID', 400, { max: 100 })
      return bindings.map(input => bindInState(state, { ...input, projectId: id }, true))
    }),
    /** The project this one is filed under (null: none), and the ones filed under it. */
    parentOf: id => transact(state => {
      const project = activeProject(state, id)
      return project.parentId ? state.projects.find(p => p.id === project.parentId && !p.deletedAt) ?? null : null
    }),
    childrenOf: id => transact(state => { activeProject(state, id); return state.projects.filter(p => !p.deletedAt && p.parentId === id) }),
    /**
     * Files child under parent at once (the caller has checked who may). A request still open for the child is closed
     * with it; `locale` is the language of whoever filed it, for the note such a request keeps.
     */
    setParent: (childId, parentId, { companyWide = [], by = null, locale = DEFAULT_LOCALE } = {}) => transact(async (state, loadParentRequests) => {
      editable(childId); editable(parentId)
      const child = activeProject(state, childId), parent = activeProject(state, parentId)
      checkParentPlacement(state, child, parent, companyWide, locale)
      const now = new Date().toISOString(), changed = child.parentId !== parent.id
      if (changed) Object.assign(child, { parentId: parent.id, revision: child.revision + 1, updatedAt: now })
      for (const request of await loadParentRequests?.() ?? []) if (request.status === 'pending' && request.childId === child.id) {
        Object.assign(request, request.parentId === parent.id
          ? { status: 'approved', decidedBy: by?.id ?? null, decidedByName: by?.name ?? null, note: '', decidedAt: now }
          : { status: 'cancelled', decidedBy: by?.id ?? null, decidedByName: by?.name ?? null, note: t(locale, 'projects.parent.record.filedUnder', { parent: parent.name }), decidedAt: now })
      }
      return { child, parent, changed }
    }),
    /** Whether child may be filed under parent, without filing it: the same check, for showing what it would open up first. */
    checkParent: (childId, parentId, { companyWide = [], locale = DEFAULT_LOCALE } = {}) => transact(state => {
      editable(childId); editable(parentId)
      const child = activeProject(state, childId), parent = activeProject(state, parentId)
      checkParentPlacement(state, child, parent, companyWide, locale)
      return { child, parent }
    }),
    /** Ends it; `parent` is null when there was none. */
    clearParent: childId => transact(state => {
      editable(childId); const child = activeProject(state, childId)
      const parent = child.parentId ? state.projects.find(p => p.id === child.parentId) ?? null : null
      if (child.parentId) Object.assign(child, { parentId: null, revision: child.revision + 1, updatedAt: new Date().toISOString() })
      return { child, parent }
    }),
    /** A request to be filed under a parent, for the parent's owners to decide. One open request per child at a time. */
    requestParent: ({ childId, parentId, by, reason = '' }, { companyWide = [], locale = DEFAULT_LOCALE } = {}) => transact(async (state, loadParentRequests) => {
      editable(childId); editable(parentId)
      const child = activeProject(state, childId), parent = activeProject(state, parentId)
      checkParentPlacement(state, child, parent, companyWide, locale)
      if (child.parentId === parent.id) throw appError('PROJECT_PARENT_EXISTS', 409, { child: child.name, parent: parent.name }, { key: 'projects.parent.alreadyUnder' })
      const requests = await loadParentRequests()
      const open = requests.find(r => r.status === 'pending' && r.childId === child.id)
      if (open) {
        throw open.parentId === parent.id ? appError('PROJECT_PARENT_REQUEST_OPEN', 409, { parent: parent.name, id: open.id.slice(0, 8) })
          : appError('PROJECT_PARENT_REQUEST_OPEN', 409, { child: child.name, id: open.id.slice(0, 8) }, { key: 'projects.parent.otherRequestOpen' })
      }
      const text = typeof reason === 'string' ? reason.normalize('NFC').trim() : ''
      if ([...text].length > 300) throw appError('PROJECT_PARENT_REASON_TOO_LONG', 400, { max: 300 })
      const request = { id: randomUUID(), childId: child.id, parentId: parent.id, status: 'pending', requestedBy: String(by?.id ?? ''), requestedByName: String(by?.name ?? ''), reason: text, decidedBy: null, decidedByName: null, note: '', createdAt: new Date().toISOString(), decidedAt: null }
      requests.push(request)
      return requestView(state, request)
    }),
    /** Approves (and links, in the same transaction), rejects or cancels an open request. */
    decideParentRequest: (id, { status, by = null, note = '' } = {}, { companyWide = [], locale = DEFAULT_LOCALE } = {}) => transact(async (state, loadParentRequests) => {
      if (!['approved', 'rejected', 'cancelled'].includes(status)) throw appError('PROJECT_PARENT_DECISION_INVALID')
      const request = (await loadParentRequests()).find(r => r.id === id)
      if (!request) throw appError('PROJECT_PARENT_REQUEST_NOT_FOUND', 404)
      if (request.status !== 'pending') throw appError('PROJECT_PARENT_REQUEST_CLOSED', 409, null, PARENT_REQUEST_STATES.includes(request.status) ? { key: 'projects.parent.closed.' + request.status } : undefined)
      const text = typeof note === 'string' ? note.normalize('NFC').trim() : ''
      if ([...text].length > 300) throw appError('PROJECT_PARENT_NOTE_TOO_LONG', 400, { max: 300 })
      const now = new Date().toISOString()
      if (status === 'approved') {
        const child = activeProject(state, request.childId), parent = activeProject(state, request.parentId)
        checkParentPlacement(state, child, parent, companyWide, locale)
        if (child.parentId !== parent.id) Object.assign(child, { parentId: parent.id, revision: child.revision + 1, updatedAt: now })
      }
      Object.assign(request, { status, decidedBy: by?.id ?? null, decidedByName: by?.name ?? null, note: text, decidedAt: now })
      return requestView(state, request)
    }),
    getParentRequest: id => transact(async (state, loadParentRequests) => {
      const request = (await loadParentRequests()).find(r => r.id === id)
      return request ? requestView(state, request) : null
    }),
    listParentRequests: ({ status } = {}) => transact(async (state, loadParentRequests) =>
      (await loadParentRequests()).filter(r => !status || r.status === status).map(r => requestView(state, r))
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))),
    rotate: id => transact(state => {
      const project = activeProject(state, id)
      if (id === 'general') state.generalEpoch = project.credentialEpoch + 1
      else { project.credentialEpoch++; project.updatedAt = new Date().toISOString() }
      return { credentialEpoch: id === 'general' ? state.generalEpoch : project.credentialEpoch }
    }),
  }
}

export async function migrateKnowledgeBaseProjects(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_project_resource_entries (
    project_id CHAR(36) NOT NULL, entry_id VARCHAR(80) NOT NULL, resource_uri TEXT NOT NULL,
    PRIMARY KEY(project_id, entry_id)
  )`)
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_project_plugins (
    project_id CHAR(36) NOT NULL, plugin_id VARCHAR(64) NOT NULL, params JSON NOT NULL,
    enabled BOOLEAN NOT NULL, updated_at DATETIME(3) NOT NULL,
    PRIMARY KEY(project_id, plugin_id)
  ) CHARACTER SET utf8mb4`)

  await pool.query(`CREATE TABLE IF NOT EXISTS kb_projects (
    id CHAR(36) PRIMARY KEY, name VARCHAR(80) NOT NULL, name_key CHAR(64) NULL UNIQUE,
    description VARCHAR(500) NOT NULL, revision INT NOT NULL DEFAULT 1,
    credential_epoch INT NOT NULL DEFAULT 1, deleted_at DATETIME(3) NULL,
    created_at DATETIME(3) NOT NULL, updated_at DATETIME(3) NOT NULL
  )`)
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_project_bindings (
    space_id VARCHAR(128) PRIMARY KEY, project_id CHAR(36) NULL, revision INT NOT NULL DEFAULT 0,
    updated_at DATETIME(3) NOT NULL, INDEX idx_kb_project_binding(project_id)
  )`)
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_project_state (
    state_key VARCHAR(64) PRIMARY KEY, state_value TEXT NOT NULL
  )`)
  for (const column of ['client', 'industry']) {
    const [existing] = await pool.query(`SHOW COLUMNS FROM kb_projects LIKE '${column}'`)
    if (existing.length) continue
    try { await pool.query(`ALTER TABLE kb_projects ADD COLUMN ${column} VARCHAR(40) NOT NULL DEFAULT ''`) }
    catch (error) { if (error.code !== 'ER_DUP_FIELDNAME') throw error }
  }
  // storage_name: the directory the content is in (NULL: under the project's name). storage_alias: the one it was moved from.
  for (const column of ['storage_name', 'storage_alias']) {
    const [existing] = await pool.query(`SHOW COLUMNS FROM kb_projects LIKE '${column}'`)
    if (existing.length) continue
    try { await pool.query(`ALTER TABLE kb_projects ADD COLUMN ${column} VARCHAR(80) NULL`) }
    catch (error) { if (error.code !== 'ER_DUP_FIELDNAME') throw error }
  }
  const [topicColumn] = await pool.query("SHOW COLUMNS FROM kb_projects LIKE 'allow_topic_dirs'")
  if (!topicColumn.length) {
    try { await pool.query('ALTER TABLE kb_projects ADD COLUMN allow_topic_dirs BOOLEAN NULL') }
    catch (error) { if (error.code !== 'ER_DUP_FIELDNAME') throw error }
  }
  const [departmentColumn] = await pool.query("SHOW COLUMNS FROM kb_projects LIKE 'department_id'")
  if (!departmentColumn.length) {
    try { await pool.query('ALTER TABLE kb_projects ADD COLUMN department_id CHAR(36) NULL') }
    catch (error) { if (error.code !== 'ER_DUP_FIELDNAME') throw error }
  }
  // parent_id: the project this one is filed under (NULL: none). Two levels only, kept by the store.
  const [parentColumn] = await pool.query("SHOW COLUMNS FROM kb_projects LIKE 'parent_id'")
  if (!parentColumn.length) {
    try { await pool.query('ALTER TABLE kb_projects ADD COLUMN parent_id CHAR(36) NULL') }
    catch (error) { if (error.code !== 'ER_DUP_FIELDNAME') throw error }
  }
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_project_parent_requests (
    id CHAR(36) PRIMARY KEY, child_id CHAR(36) NOT NULL, parent_id CHAR(36) NOT NULL, status VARCHAR(16) NOT NULL,
    requested_by VARCHAR(128) NOT NULL, requested_by_name VARCHAR(128) NOT NULL, reason VARCHAR(300) NOT NULL,
    decided_by VARCHAR(128) NULL, decided_by_name VARCHAR(128) NULL, note VARCHAR(300) NOT NULL,
    created_at DATETIME(3) NOT NULL, decided_at DATETIME(3) NULL,
    INDEX idx_kb_parent_request_status(status, created_at), INDEX idx_kb_parent_request_child(child_id)
  ) CHARACTER SET utf8mb4`)
  const [columns] = await pool.query("SHOW COLUMNS FROM kb_project_bindings LIKE 'project_ids'")
  if (!columns.length) {
    try { await pool.query('ALTER TABLE kb_project_bindings ADD COLUMN project_ids JSON NULL') }
    catch (error) { if (error.code !== 'ER_DUP_FIELDNAME') throw error }
  }
  // NULL means an old row; [] explicitly means unbound. Never overwrite migrated membership.
  await pool.query('UPDATE kb_project_bindings SET project_ids=IF(project_id IS NULL,JSON_ARRAY(),JSON_ARRAY(project_id)) WHERE project_ids IS NULL')
  await pool.query("INSERT IGNORE INTO kb_project_state (state_key,state_value) VALUES ('mutation-lock','0'),('general-epoch','1')")
}

export async function listProjectPlugins(pool, projectId) {
  const [rows] = await pool.query('SELECT plugin_id AS pluginId,params,enabled,updated_at AS updatedAt FROM kb_project_plugins WHERE project_id=? ORDER BY plugin_id', [projectId])
  return rows.map(row => ({ ...row, params: typeof row.params === 'string' ? JSON.parse(row.params) : row.params, enabled: row.enabled === true || row.enabled === 1 }))
}

/** Projects whose binding of this plugin names the upstream's own project id in its projectKey parameter. */
export async function findProjectPluginsByKey(pool, pluginId, key, value) {
  const { bindingHasKey } = await import('./vault-plugins.mjs')
  const [rows] = await pool.query('SELECT project_id AS projectId,params,enabled FROM kb_project_plugins WHERE plugin_id=?', [pluginId])
  return rows.map(row => ({ ...row, params: typeof row.params === 'string' ? JSON.parse(row.params) : row.params, enabled: row.enabled === true || row.enabled === 1 }))
    .filter(row => bindingHasKey(row.params, key, value)).map(({ projectId, enabled }) => ({ projectId, enabled }))
}

export async function setProjectPlugin(pool, projectId, pluginId, params, enabled, manifestsDir) {
  // Lazy import keeps the shared project errors independent of registry initialization.
  const { prepareProjectPluginParams, maskPluginSecrets, validateProjectPluginParams, pluginHasSecrets } = await import('./vault-plugins.mjs')
  let validated
  if (pluginHasSecrets(pluginId, manifestsDir)) {
    if (typeof enabled !== 'boolean') throw appError('PROJECT_PLUGIN_ENABLED_INVALID')
    // Saved credentials stay unless replaced; the previous binding tells which ones exist.
    const [[previous]] = await pool.query('SELECT params FROM kb_project_plugins WHERE project_id=? AND plugin_id=?', [projectId, pluginId])
    validated = await prepareProjectPluginParams(pluginId, params, previous && (typeof previous.params === 'string' ? JSON.parse(previous.params) : previous.params), { manifestsDir })
  } else validated = validateProjectPluginParams(pluginId, params, manifestsDir)
  if (typeof enabled !== 'boolean') throw appError('PROJECT_PLUGIN_ENABLED_INVALID')
  await pool.query(`INSERT INTO kb_project_plugins(project_id,plugin_id,params,enabled,updated_at) VALUES (?,?,?,?,?)
    ON DUPLICATE KEY UPDATE params=VALUES(params),enabled=VALUES(enabled),updated_at=VALUES(updated_at)`,
  [projectId, pluginId, JSON.stringify(validated), enabled, new Date()])
  return { pluginId, params: maskPluginSecrets(validated), enabled }
}

/** Shared lock ordering also used by catalogue replacement: lock -> catalogue -> identity. */
export async function lockKnowledgeBaseProjects(connection) {
  await connection.query("SELECT state_value FROM kb_project_state WHERE state_key='mutation-lock' FOR UPDATE")
}
export async function saveCatalogueIdentity(connection, identityHash) {
  await connection.query("INSERT INTO kb_project_state(state_key,state_value) VALUES ('catalogue-identity',?) ON DUPLICATE KEY UPDATE state_value=VALUES(state_value)", [String(identityHash || '')])
}
const date = value => value ? new Date(value).toISOString() : null
const sqlDate = value => value ? new Date(value) : null
export function createKnowledgeBaseProjectStore(pool) {
  const store = projectStore(async mutate => {
    const connection = await pool.getConnection()
    try {
      await connection.beginTransaction(); await lockKnowledgeBaseProjects(connection)
      const [projects] = await connection.query('SELECT id,name,name_key AS nameKey,storage_name AS storageName,storage_alias AS storageAlias,allow_topic_dirs AS allowTopicDirs,description,client,industry,department_id AS departmentId,parent_id AS parentId,revision,credential_epoch AS credentialEpoch,deleted_at AS deletedAt,created_at AS createdAt,updated_at AS updatedAt FROM kb_projects')
      const [bindings] = await connection.query('SELECT space_id AS spaceId,project_id AS projectId,project_ids AS projectIds,revision,updated_at AS updatedAt FROM kb_project_bindings ORDER BY space_id')
      for (const binding of bindings) {
        if (typeof binding.projectIds === 'string') binding.projectIds = JSON.parse(binding.projectIds)
        binding.projectIds = bindingProjectIds(binding)
      }
      const spaces = projects.filter(p => !p.deletedAt && (p.client || p.departmentId)).map(p => ({
        spaceId: p.id, name: p.name, isVisible: true, fixedProject: p.client === PERSONAL_SPACE_CLIENT || Boolean(p.departmentId),
      }))
      for (const space of spaces) {
        const index = bindings.findIndex(binding => binding.spaceId === space.spaceId)
        if (index < 0 || space.fixedProject) {
          const own = { spaceId: space.spaceId, projectId: space.spaceId, projectIds: [space.spaceId], revision: 0 }
          if (index < 0) bindings.push(own)
          else bindings[index] = own
        }
      }
      const [states] = await connection.query('SELECT state_key,state_value FROM kb_project_state')
      const values = Object.fromEntries(states.map(row => [row.state_key, row.state_value]))
      const state = { projects: projects.map(({ allowTopicDirs, ...p }) => ({ ...p, ...(allowTopicDirs == null ? {} : { allowTopicDirs: Boolean(allowTopicDirs) }), revision: Number(p.revision), credentialEpoch: Number(p.credentialEpoch), deletedAt: date(p.deletedAt), createdAt: date(p.createdAt), updatedAt: date(p.updatedAt) })), bindings: bindings.map(b => ({ ...b, revision: Number(b.revision), updatedAt: date(b.updatedAt) })), spaces, identityHash: values['catalogue-identity'] || null, generalEpoch: Number(values['general-epoch'] || 1) }
      const before = structuredClone(state)
      // Requests are read only by the transactions that use them (all open ones, then the latest decided), so the
      // project snapshot every call goes through stays as cheap as it was.
      let requests = null, requestsBefore = null
      const loadParentRequests = async () => {
        if (requests) return requests
        const [rows] = await connection.query("SELECT id,child_id AS childId,parent_id AS parentId,status,requested_by AS requestedBy,requested_by_name AS requestedByName,reason,decided_by AS decidedBy,decided_by_name AS decidedByName,note,created_at AS createdAt,decided_at AS decidedAt FROM kb_project_parent_requests ORDER BY (status='pending') DESC, created_at DESC LIMIT 1000")
        requests = rows.map(r => ({ ...r, createdAt: date(r.createdAt), decidedAt: date(r.decidedAt) }))
        requestsBefore = structuredClone(requests)
        return requests
      }
      const result = await mutate(state, loadParentRequests)
      for (const r of requests ?? []) if (JSON.stringify(requestsBefore.find(old => old.id === r.id)) !== JSON.stringify(r)) {
        await connection.query('INSERT INTO kb_project_parent_requests(id,child_id,parent_id,status,requested_by,requested_by_name,reason,decided_by,decided_by_name,note,created_at,decided_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE status=VALUES(status),decided_by=VALUES(decided_by),decided_by_name=VALUES(decided_by_name),note=VALUES(note),decided_at=VALUES(decided_at)', [r.id,r.childId,r.parentId,r.status,r.requestedBy,r.requestedByName,r.reason||'',r.decidedBy||null,r.decidedByName||null,r.note||'',sqlDate(r.createdAt),sqlDate(r.decidedAt)])
      }
      for (const p of state.projects) if (JSON.stringify(before.projects.find(old => old.id === p.id)) !== JSON.stringify(p)) {
        await connection.query(`INSERT INTO kb_projects(id,name,name_key,storage_name,storage_alias,allow_topic_dirs,description,client,industry,department_id,parent_id,revision,credential_epoch,deleted_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE allow_topic_dirs=VALUES(allow_topic_dirs),name=VALUES(name),name_key=VALUES(name_key),storage_name=VALUES(storage_name),storage_alias=VALUES(storage_alias),description=VALUES(description),client=VALUES(client),industry=VALUES(industry),department_id=VALUES(department_id),parent_id=VALUES(parent_id),revision=VALUES(revision),credential_epoch=VALUES(credential_epoch),deleted_at=VALUES(deleted_at),updated_at=VALUES(updated_at)`, [p.id,p.name,p.nameKey,p.storageName||null,p.storageAlias||null,p.allowTopicDirs??null,p.description,p.client||'',p.industry||'',p.departmentId||null,p.parentId||null,p.revision,p.credentialEpoch,sqlDate(p.deletedAt),sqlDate(p.createdAt),sqlDate(p.updatedAt)])
      }
      for (const b of state.bindings) if (JSON.stringify(before.bindings.find(old => old.spaceId === b.spaceId)) !== JSON.stringify(b)) {
        await connection.query('INSERT INTO kb_project_bindings(space_id,project_id,project_ids,revision,updated_at) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE project_id=VALUES(project_id),project_ids=VALUES(project_ids),revision=VALUES(revision),updated_at=VALUES(updated_at)', [b.spaceId,b.projectId,JSON.stringify(bindingProjectIds(b)),b.revision,sqlDate(b.updatedAt)])
      }
      if (state.generalEpoch !== before.generalEpoch) await connection.query("UPDATE kb_project_state SET state_value=? WHERE state_key='general-epoch'", [String(state.generalEpoch)])
      await connection.commit(); return structuredClone(result)
    } catch (error) {
      await connection.rollback().catch(() => {})
      if (error.code === 'ER_DUP_ENTRY') throw appError('PROJECT_NAME_TAKEN', 409)
      throw error
    } finally { connection.release() }
  })
  return store
}

/** Uses the same domain operations and atomic rollback behavior for isolated tests. */
export function createMemoryKnowledgeBaseProjectStore({ spaces = [], identityHash = null } = {}) {
  let state = { projects: [], bindings: [], spaces: structuredClone(spaces), identityHash, generalEpoch: 1, parentRequests: [] }, pending = Promise.resolve()
  function transact(mutate) {
    const operation = pending.catch(() => {}).then(async () => {
      const candidate = structuredClone(state), result = await mutate(candidate, async () => candidate.parentRequests)
      state = candidate; return structuredClone(result)
    })
    pending = operation; return operation
  }
  return { ...projectStore(transact), replaceCatalogue: (spaces, identityHash) => transact(state => { state.spaces = structuredClone(spaces); state.identityHash = identityHash }) }
}
