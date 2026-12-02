/**
 * Effective access in Potluck's permission model v2: what a person may do in a project, and why.
 *
 * - a grant reaches the person directly (person × project in kb_project_members, person × client),
 *   or through a department they belong to, or any department above it (a grant to AI解决方案部门
 *   also covers people in its 产品 / 开发 / 业务 teams);
 * - a grant on a client covers every project of that client;
 * - a department space (a project with departmentId) needs no grants: its head is owner, members of it
 *   and of the teams below are members, and people in departments above it may read;
 * - company-wide projects (named in POTLUCK_COMPANY_PROJECTS, Company by default) are readable by everyone who has signed in;
 * - several sources combine to the highest role. Admins are owners everywhere;
 * - a project filed under a parent project (parentId, two levels only) lends its readers the parent, read-only:
 *   whoever can read the child may search, read and browse the parent (source type 'child'). Nothing goes the
 *   other way, and it is never membership: `accessible` leaves it out unless asked (`inherited: true`), so member
 *   lists, groups, goals and notices stay as they were. Personal spaces, department spaces and company-wide
 *   projects take no part.
 * Every check reads the live tables, so leaving a department or losing a grant applies on the next call.
 * Each source carries a `label` for people (the management page shows them): in `locale` when the caller gives one,
 * otherwise in the person's own language (localeForUser).
 */
import { localeForUser, t } from './i18n/index.mjs'
import { PERSONAL_SPACE_CLIENT } from './knowledge-base-project-store.mjs'

const RANK = { viewer: 1, member: 2, owner: 3 }
export const higherRole = (a, b) => (RANK[a] ?? 0) >= (RANK[b] ?? 0) ? a : b

export function departmentTree(departments) {
  const byId = new Map(departments.map(d => [d.id, d]))
  const children = new Map()
  for (const d of departments) if (d.parentId) children.set(d.parentId, [...(children.get(d.parentId) ?? []), d.id])
  // Self first, then upwards; the guard keeps a damaged tree from looping.
  const ancestors = id => { const out = []; for (let c = id; c && byId.has(c) && !out.includes(c); c = byId.get(c).parentId) out.push(c); return out }
  const descendants = id => { const out = byId.has(id) ? [id] : []; for (let i = 0; i < out.length; i++) for (const child of children.get(out[i]) ?? []) if (!out.includes(child)) out.push(child); return out }
  const path = id => ancestors(id).reverse().map(x => byId.get(x).name).join(' / ')
  return { byId, ancestors, descendants, path }
}

export function createAccessPolicy({ identity, org, projects, companyWide = [] }) {
  const everyone = new Set(companyWide.map(name => String(name).trim()).filter(Boolean))
  async function context(user) {
    const [list, departments, memberships, direct] = await Promise.all([projects(), org.listDepartments(), org.membershipsOf(user.id), identity.projectsOf(user.id)])
    const tree = departmentTree(departments)
    const own = memberships.filter(m => tree.byId.has(m.departmentId))
    const upward = new Set(own.flatMap(m => tree.ancestors(m.departmentId)))
    const grants = await org.grantsForSubjects([{ type: 'user', id: user.id }, ...[...upward].map(id => ({ type: 'department', id }))])
    return { list, tree, own, grants, direct }
  }

  // Takes no part in the hierarchy, whatever a row may say.
  const outside = project => project.client === PERSONAL_SPACE_CLIENT || Boolean(project.departmentId) || everyone.has(project.name)

  function own(user, ctx, project, locale) {
    const sources = []
    const personal = project.client === PERSONAL_SPACE_CLIENT
    // A personal space is its owner's alone: an administrator gets nothing there by being one.
    if (user.isAdmin && !personal) sources.push({ type: 'admin', role: 'owner', label: t(locale, 'org.source.admin') })
    const direct = ctx.direct.find(m => m.projectId === project.id)
    if (direct && (!personal || direct.role === 'owner')) sources.push({ type: 'direct', role: direct.role, label: t(locale, 'org.source.direct') })
    if (personal) return sources.length ? { role: sources.map(s => s.role).reduce(higherRole), sources } : null
    if (everyone.has(project.name)) sources.push({ type: 'company', role: 'viewer', label: t(locale, 'org.source.company') })
    for (const g of ctx.grants) {
      const onProject = g.resourceType === 'project' && g.resourceId === project.id
      const onClient = g.resourceType === 'client' && Boolean(project.client) && g.resourceId === project.client
      if (!onProject && !onClient) continue
      if (g.subjectType === 'user') sources.push({ type: 'client', role: g.role, label: t(locale, 'org.source.client', { client: g.resourceId }) })
      else {
        const department = ctx.tree.path(g.subjectId)
        sources.push({ type: 'department', role: g.role, label: onClient ? t(locale, 'org.source.departmentClient', { department, client: g.resourceId }) : t(locale, 'org.source.department', { department }) })
      }
    }
    const space = project.departmentId
    if (space && ctx.tree.byId.has(space)) {
      const below = new Set(ctx.tree.descendants(space)), above = new Set(ctx.tree.ancestors(space).slice(1))
      for (const m of ctx.own) {
        if (m.departmentId === space && m.role === 'head') sources.push({ type: 'department-space', role: 'owner', label: t(locale, 'org.source.spaceHead', { path: ctx.tree.path(space) }) })
        else if (below.has(m.departmentId)) sources.push({ type: 'department-space', role: 'member', label: t(locale, 'org.source.spaceMember', { path: ctx.tree.path(m.departmentId) }) })
        else if (above.has(m.departmentId)) sources.push({ type: 'department-space', role: 'viewer', label: t(locale, 'org.source.spaceAbove', { path: ctx.tree.path(m.departmentId) }) })
      }
    }
    if (!sources.length) return null
    return { role: sources.map(s => s.role).reduce(higherRole), sources }
  }
  /** The child projects through which this person reads `project`: the ones filed under it that they can read. */
  function lending(user, ctx, project, locale) {
    if (outside(project) || project.parentId) return []
    return ctx.list.filter(child => child.parentId === project.id && child.id !== project.id && !outside(child) && own(user, ctx, child, locale))
  }
  /**
   * `inherited: true` on the result means the child projects are the only way in: read-only, and not a member.
   * Someone who is in the parent anyway keeps their role there; the child source is then only listed.
   */
  function evaluate(user, ctx, project, { inherited = true, locale = localeForUser(user) } = {}) {
    const access = own(user, ctx, project, locale)
    if (!inherited) return access
    const children = lending(user, ctx, project, locale)
    if (!children.length) return access
    const sources = [...(access?.sources ?? []), ...children.map(child => ({ type: 'child', via: 'child', role: 'viewer', label: t(locale, 'org.source.child', { project: child.name }), projectId: child.id, projectName: child.name }))]
    return { role: sources.map(s => s.role).reduce(higherRole), sources, ...(access ? {} : { inherited: true }) }
  }
  /** Where a project stands, for the lists that show it: its parent, and (to its owners only) the names filed under it. */
  function placement(ctx, project, access) {
    if (outside(project)) return {}
    const parent = project.parentId ? ctx.list.find(p => p.id === project.parentId && !outside(p)) : null
    const children = access.role === 'owner' && !project.parentId ? ctx.list.filter(p => p.parentId === project.id && !outside(p)) : []
    return {
      ...(parent ? { parent: { id: parent.id, name: parent.name } } : {}),
      ...(children.length ? { children: children.map(p => ({ id: p.id, name: p.name })) } : {}),
      ...(access.inherited ? { inherited: { from: access.sources.filter(s => s.type === 'child').map(s => ({ id: s.projectId, name: s.projectName })) } } : {}),
    }
  }
  const lookup = (ctx, projectId) => ctx.list.find(p => p.id === projectId) ?? { id: projectId, name: projectId, client: '', departmentId: null }

  return {
    /**
     * { role, sources } or null when the person has no access. Reading a parent project through a child counts
     * (role viewer, `inherited: true`); pass `inherited: false` to ask about the project's own grants only. `locale`:
     * the language of the sources' labels.
     */
    async roleOf(user, projectId, options) { const ctx = await context(user); return evaluate(user, ctx, lookup(ctx, projectId), options) },
    /**
     * Every project the person is in, with the role and where it comes from. `inherited: true` adds the parent
     * projects they only read through a child (marked `inherited`), and says where each project stands (`parent`,
     * `children`): for the lists a person picks a project from, never for who belongs to a project.
     */
    async accessible(user, { inherited = false, locale = localeForUser(user) } = {}) {
      const ctx = await context(user)
      return ctx.list.map(project => ({ project, access: evaluate(user, ctx, project, { inherited, locale }) })).filter(x => x.access)
        .map(({ project, access }) => ({ project, role: access.role, sources: access.sources, ...(inherited ? placement(ctx, project, access) : {}) }))
    },
    /** Departments whose promoted content the person may read: their own, the ones above (shared upwards) and below (上级可看下级). */
    async visibleDepartments(user) {
      const [departments, memberships] = await Promise.all([org.listDepartments(), org.membershipsOf(user.id)])
      const tree = departmentTree(departments)
      return new Set(memberships.flatMap(m => [...tree.ancestors(m.departmentId), ...tree.descendants(m.departmentId)]))
    },
    async tree() { return departmentTree(await org.listDepartments()) },
  }
}

/** The hierarchy fields of one `accessible(user, { inherited: true })` row, as the project lists hand them out. */
export const placementFields = row => ({
  ...(row.parent ? { parent: row.parent } : {}),
  ...(row.children ? { children: row.children } : {}),
  ...(row.inherited ? { inherited: row.inherited } : {}),
})
