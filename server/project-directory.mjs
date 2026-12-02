/**
 * The directory of projects: which projects exist and who runs them, for someone who is not in them yet, so they can
 * ask to join instead of starting a second copy. A project is listed within its owner's department by default, the
 * whole of it: every team under the same top-level department, since sibling teams are who most often need to join
 * (decided 11-13); an administrator or its owner can open it to the whole company or take it off the directory.
 * Being listed shows a name and its owners, never what is inside.
 */
import { departmentTree } from './access-policy.mjs'
import { appError, seenLocale, t, userLocale } from './i18n/index.mjs'
import { PERSONAL_SPACE_CLIENT, projectAnswersTo } from './knowledge-base-project-store.mjs'
import { formatFor, readerLocale, renderEvent, systemEvent } from './system-events.mjs'

export const LISTINGS = ['department', 'company', 'hidden']
const DEFAULT_LISTING = 'department'
const PERSONAL_CLIENT = PERSONAL_SPACE_CLIENT

export async function migrateProjectDirectory(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_project_listing (
    project_id VARCHAR(64) NOT NULL PRIMARY KEY, visibility VARCHAR(16) NOT NULL, updated_by VARCHAR(128) NULL, updated_at DATETIME(3) NOT NULL) CHARACTER SET utf8mb4`)
}
export function createMemoryListingStore() {
  const rows = new Map()
  return { async all() { return new Map(rows) }, async set(projectId, visibility) { rows.set(projectId, visibility) } }
}
export function createListingStore(pool) {
  return {
    async all() { const [rows] = await pool.query('SELECT project_id, visibility FROM kb_project_listing'); return new Map(rows.map(r => [r.project_id, r.visibility])) },
    async set(projectId, visibility, by) {
      await pool.query('INSERT INTO kb_project_listing (project_id,visibility,updated_by,updated_at) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE visibility=VALUES(visibility), updated_by=VALUES(updated_by), updated_at=VALUES(updated_at)', [projectId, visibility, by ?? null, new Date()])
    },
  }
}

/**
 * `identity` lists a project's members and finds users; `org` and `policy` know the departments; `projects()` is the
 * live list; `messages` carries a request to the people who can grant it.
 * The person asking comes first in each call: a user, or a principal whose `locale` says the language to answer in;
 * without one, their own setting or the language of their last visit is looked up.
 */
export function createProjectDirectory({ store, identity, org, policy, projects, messages, createProject }) {
  const listed = project => project && !project.deletedAt && project.client !== PERSONAL_CLIENT
  /** The language to answer `user` in (the Skill's routes hand over only an id and a name). */
  async function speaker(user) {
    if (userLocale(user) || seenLocale(user) || typeof identity?.getUser !== 'function') return readerLocale(user)
    return readerLocale(await Promise.resolve().then(() => identity.getUser(user.id)).catch(() => null))
  }
  /** Who runs each project, and the top-level departments those people belong to. */
  async function owners(list) {
    const [members, departments] = await Promise.all([org.allDepartmentMembers(), org.listDepartments()])
    const tree = departmentTree(departments), top = id => tree.ancestors(id).at(-1) ?? null
    const departmentsOf = new Map()
    for (const m of members) if (top(m.departmentId)) departmentsOf.set(m.userId, [...(departmentsOf.get(m.userId) ?? []), top(m.departmentId)])
    const out = new Map()
    await Promise.all(list.map(async project => {
      const people = (await identity.listMembers(project.id)).filter(m => m.role === 'owner')
      out.set(project.id, people.map(m => ({ id: m.userId, name: m.user?.name ?? m.userId, departments: departmentsOf.get(m.userId) ?? [] })))
    }))
    return { run: out, of: userId => new Set(departmentsOf.get(userId) ?? []) }
  }
  const sameName = (a, b) => String(a).normalize('NFC').trim().toLowerCase() === String(b).normalize('NFC').trim().toLowerCase()
  const service = {
    user: id => identity.getUser(id),
    /**
     * Starts a project. Anyone signed in may, and runs what they start; only an administrator starts one for someone
     * else. The same rules as POST /auth/projects, which the gateway does not let a personal token reach: this is the
     * way in for the Skill.
     */
    async create(user, { name, client, industry, description, ownerId } = {}) {
      if (!createProject) throw appError('PROJECT_CREATE_UNAVAILABLE', 503)
      if (typeof client !== 'string' || !client.trim()) throw appError('PROJECT_CLIENT_REQUIRED')
      if (client.trim() === PERSONAL_CLIENT) throw appError('PROJECT_PERSONAL_CLIENT')
      if (ownerId !== undefined && !user.isAdmin) throw appError('PROJECT_CREATE_FOR_OTHERS', 403)
      if (ownerId !== undefined && !await identity.getUser(String(ownerId))) throw appError('PROJECT_OWNER_NOT_SIGNED_IN', 404)
      const existing = typeof name === 'string' && (await projects()).find(p => !p.deletedAt && sameName(p.name, name))
      if (existing) throw appError('PROJECT_EXISTS', 409, { name: existing.name }, { key: 'projects.exists.directory' })
      const project = await createProject({ name, client, industry: industry ?? '', description: description ?? t(user.locale, 'projects.createdBy', { name: user.name }) })
      // Whoever starts a project runs it, an administrator included: a project nobody runs cannot be asked to join.
      const owner = ownerId !== undefined ? String(ownerId) : user.id
      await identity.setMember(project.id, owner, 'owner', `user:${user.id}`)
      console.info(JSON.stringify({ event: 'vault.project.created', by: { id: user.id, name: user.name }, projectId: project.id, name: project.name, ownerId: owner }))
      return { project: { id: project.id, name: project.name, client: project.client || '', industry: project.industry || '' } }
    },
    /** The projects this person may know of: the ones they are in, and the ones listed to them. */
    async list(user) {
      const all = (await projects()).filter(listed)
      const [reach, shown, { run, of }] = await Promise.all([policy.accessible(user), store.all(), owners(all)])
      const near = of(user.id)
      const mine = new Map(reach.map(r => [r.project.id, r.role]))
      const rows = []
      for (const project of all) {
        const visibility = shown.get(project.id) ?? DEFAULT_LISTING, people = run.get(project.id) ?? [], role = mine.get(project.id) ?? null
        // A department's own space is entered by joining the department, not by asking here: it shows only to those in it.
        if (project.departmentId && !role && !user.isAdmin) continue
        const mineToo = people.some(p => p.departments.some(d => near.has(d)))
        if (!role && !user.isAdmin && !(visibility === 'company' || (visibility === 'department' && mineToo))) continue
        rows.push({ id: project.id, name: project.name, client: project.client || '', owners: people.map(p => p.name), role, listing: visibility, ...(project.departmentId ? { departmentSpace: true } : {}) })
      }
      const compare = formatFor(user.locale).compare
      rows.sort((a, b) => Number(Boolean(b.role)) - Number(Boolean(a.role)) || compare(a.name, b.name))
      return { projects: rows }
    },
    /**
     * Opens a project to the company, back to its departments, or off the directory. Its owner or an administrator
     * decides. The Chinese words the command line has always taken (公司, 部门, 不公开) are read as the values.
     */
    async setListing(user, projectId, visibility, { role } = {}) {
      const value = { 公司: 'company', 全公司: 'company', 部门: 'department', 不公开: 'hidden', 隐藏: 'hidden' }[String(visibility ?? '').trim()] ?? String(visibility ?? '').trim()
      if (!LISTINGS.includes(value)) throw appError('PROJECT_LISTING_INVALID')
      const project = (await projects()).find(p => p.id === String(projectId ?? ''))
      if (!listed(project)) throw appError('PROJECT_NOT_FOUND', 404, null, { key: 'projects.notFound.listing' })
      if (!user.isAdmin && role !== 'owner') throw appError('PROJECT_LISTING_FORBIDDEN', 403)
      await store.set(project.id, value, user.id)
      return { project: project.name, listing: value }
    },
    listings: () => store.all(),
    /** Asks the people who run a project to be let in. They get a message their own agent brings up; adding is theirs to do. */
    async request(user, wanted, reason) {
      const term = String(wanted ?? '').trim()
      if (!term) throw appError('PROJECT_ACCESS_TERM_MISSING')
      // By id or exact name; a personal space (never listed here) would go by either language's spelling of its name.
      const found = (await service.list(user)).projects.filter(p => p.id === term || p.name === term || (p.client === PERSONAL_CLIENT && projectAnswersTo(p, term)))
      // A project that is not listed to this person does not exist for them.
      if (!found.length) throw appError('PROJECT_ACCESS_NOT_FOUND', 404, { name: term })
      const project = found[0]
      if (project.role) throw appError('PROJECT_ALREADY_IN', 409, { name: project.name, role: project.role })
      const why = typeof reason === 'string' ? reason.trim().slice(0, 300) : ''
      const people = (await identity.listMembers(project.id)).filter(m => m.role === 'owner').slice(0, 5)
      if (!people.length) throw appError('PROJECT_NO_OWNER', 409, { name: project.name })
      // What the owners get is an event, put into words for each of them; the body is the words in the asker's language.
      // The command in it is the same in both languages, the role spelled the way each language's command line takes it.
      const event = why ? systemEvent('projects.event.access.requestedBecause', { project: project.name, name: user.name, reason: why })
        : systemEvent('projects.event.access.requested', { project: project.name, name: user.name })
      const sent = []
      for (const owner of people) {
        if (owner.userId === user.id) continue
        await messages.send({ principal: { kind: 'user', id: user.id, name: user.name, role: 'member', locale: user.locale } }, {
          to: owner.userId,
          body: renderEvent(user.locale, event),
        }, { event })
        sent.push(owner.user?.name ?? owner.userId)
      }
      return { project: project.name, requested: true, to: sent }
    },
  }
  // The calls that take a person say their words in that person's language (`user.locale` inside). A refusal is put into
  // words by the route that answers it (errorBody, the panel), in its request's language.
  for (const name of ['create', 'list', 'setListing', 'request']) {
    const call = service[name]
    service[name] = async (user, ...rest) => call({ ...user, locale: await speaker(user) }, ...rest)
  }
  return service
}
