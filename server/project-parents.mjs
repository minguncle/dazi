/**
 * Filing a project under a parent project (项目上下级), decided 2026-11-25.
 *
 * - One parent per project and two levels only (the store keeps that, and keeps personal spaces, department spaces
 *   and company-wide projects out).
 * - What it gives: whoever can read the child may search and read the parent, read-only (access-policy.mjs). Nothing
 *   goes the other way, no member or role is copied, and no content or address moves.
 * - Who decides: the owners of both sides. The child's owner asks; when the same person also owns the parent (or is
 *   an administrator) it takes effect at once, otherwise the parent's owners get a request to approve or reject, and
 *   the asker may take it back. Either side's owner, or an administrator, ends it without asking.
 * - Asking and approving both say what it opens up: how many entries of the parent become searchable to the child's
 *   people, and how many people gain read access.
 * Everything here is reached from the Skill (potluck.py project-parent …) and, with the same rules, from the panel's
 * settings page (which first asks what a link would open up, `preview`, and which projects can be picked, `candidates`).
 *
 * Languages (docs/i18n.md): what is answered (warnings, notes, refusals) is in the language of whoever asks; the
 * notices to the other side are events (`projects.event.parent.*`), put into words for each person who reads them.
 */
import { createHash } from 'node:crypto'
import { DEFAULT_LOCALE, appError, seenLocale, t, userLocale } from './i18n/index.mjs'
import { listIn, parentExclusionKind, projectAnswersTo } from './knowledge-base-project-store.mjs'
import { formatFor, readerLocale, say, systemEvent, words } from './system-events.mjs'

const brief = project => ({ id: project.id, name: project.name })

/** What a link opens up, as params of words: the two figures, each said in the reader's language. */
function impactWords(child, parent, impact) {
  const entries = impact.parentEntries === null ? words('projects.impact.entries.unknown')
    : impact.parentEntries >= 2000 ? words('projects.impact.entries.atLeast', { limit: 2000 })
      : words('projects.impact.entries.count', { count: impact.parentEntries })
  const readers = impact.newReaders === null ? words('projects.impact.readers.unknown') : words('projects.impact.readers.count', { count: impact.newReaders })
  return { child: child.name, parent: parent.name, entries, readers }
}
/** What a link opens up, as one sentence for whoever is about to make it, in `locale`. */
export function parentImpactWarning(child, parent, impact, locale = DEFAULT_LOCALE) {
  return say(locale, 'projects.impact.warning', impactWords(child, parent, impact))
}
// Which refusal names which side: a project, the one to file (the child) or the one to file it under (the parent).
const TERMS = { child: ['projects.parent.childTermMissing', 'projects.parent.childNotFound'], parent: ['projects.parent.parentTermMissing', 'projects.parent.parentNotFound'] }

/**
 * `store`: the project store. `policy` / `identity`: who owns what. `projects()`: the live list.
 * `visible(user)`: ids of the projects listed to this person in the directory (so a project they cannot know of
 * does not exist for them). `notify(person, event, requestId)`: a personal Potluck notice, an event put into words for
 * the person who reads it. `countEntries(project)` and `rosters(projects)` feed the impact figures; either may be
 * missing or fail, the figure is then null.
 * Each call takes the person asking first: a user, or a principal whose `locale` says the language to answer in
 * (withRequestLocale). Without one, their own setting or the language of their last visit is looked up.
 */
export function createProjectParents({ store, identity, policy, projects, companyWide = [], visible = null, notify = null, countEntries = null, rosters = null, log = line => console.info(line) }) {
  const options = { companyWide }
  const audit = (event, user, detail) => { try { log(JSON.stringify({ event, by: { id: user.id, name: user.name }, ...detail })) } catch { /* a log line never fails the call */ } }
  const owns = async (user, project) => Boolean(user.isAdmin) || (await policy.roleOf(user, project.id, { inherited: false }))?.role === 'owner'
  const live = async () => (await projects()).filter(p => !p.deletedAt)
  /** The language to answer `user` in (the Skill's routes hand over only an id and a name). */
  async function speaker(user) {
    if (userLocale(user) || seenLocale(user) || typeof identity?.getUser !== 'function') return readerLocale(user)
    return readerLocale(await Promise.resolve().then(() => identity.getUser(user.id)).catch(() => null))
  }

  /** The projects this person may name: the ones they reach, the ones filed under a project they own, the listed ones. */
  async function known(user) {
    const reach = await policy.accessible(user, { inherited: true })
    const ids = new Set(reach.flatMap(r => [r.project.id, ...(r.children ?? []).map(c => c.id)]))
    if (visible) for (const id of await visible(user).catch(() => [])) ids.add(id)
    return { ids, reach }
  }
  /** A project by id or name (a personal space by its name in either language); `which`: 'child', 'parent' or neither. */
  async function find(user, term, which) {
    const wanted = String(term ?? '').normalize('NFC').trim()
    const [missing, absent] = TERMS[which] ?? []
    if (!wanted) throw appError('PROJECT_PARENT_TERM_MISSING', 400, null, missing ? { key: missing } : undefined)
    const [list, { ids }] = await Promise.all([live(), known(user)])
    const found = list.filter(p => p.id === wanted || projectAnswersTo(p, wanted)).filter(p => user.isAdmin || ids.has(p.id))
    // A project not listed to this person does not exist for them.
    if (!found.length) throw appError('PROJECT_PARENT_TARGET_NOT_FOUND', 404, { name: wanted }, absent ? { key: absent } : undefined)
    return found.find(p => p.id === wanted) ?? found[0]
  }
  const ownersOf = async project => (await identity.listMembers(project.id)).filter(m => m.role === 'owner').slice(0, 10)
    .map(m => ({ id: m.userId, name: m.user?.name ?? m.userId }))

  async function impact(child, parent, locale) {
    const [parentEntries, newReaders] = await Promise.all([
      countEntries ? Promise.resolve().then(() => countEntries(parent)).then(n => Number.isFinite(n) ? n : null, () => null) : null,
      rosters ? Promise.resolve().then(() => rosters([child, parent])).then(map => {
        const already = new Set((map.get(parent.id) ?? []).map(p => p.id))
        return (map.get(child.id) ?? []).filter(p => !already.has(p.id)).length
      }, () => null) : null,
    ])
    const figures = { parentEntries, newReaders }
    return { ...figures, warning: parentImpactWarning(child, parent, figures, locale) }
  }

  /** Tells each person once; a notice that cannot be sent never undoes what was done. Returns the names told. */
  async function tell(people, actor, event, key) {
    const told = []
    if (!notify) return told
    for (const person of [...new Map(people.map(p => [p.id, p])).values()]) {
      if (!person.id || person.id === actor.id) continue
      try {
        await notify(person, event, `project-parent:${createHash('sha256').update(`${key}:${person.id}`).digest('hex').slice(0, 48)}`)
        told.push(person.name)
      } catch { /* see above */ }
    }
    return told
  }
  const requester = request => ({ id: request.requestedBy, name: request.requestedByName })
  const short = request => request.id.slice(0, 8)
  const requestOut = request => ({ id: request.id, child: { id: request.childId, name: request.childName }, parent: { id: request.parentId, name: request.parentName },
    status: request.status, requestedBy: requester(request), reason: request.reason || '', createdAt: request.createdAt,
    ...(request.decidedAt ? { decidedBy: request.decidedBy ? { id: request.decidedBy, name: request.decidedByName } : null, note: request.note || '', decidedAt: request.decidedAt } : {}) })

  async function pick(user, id) {
    const term = String(id ?? '').trim().toLowerCase()
    if (term.length < 8) throw appError('PROJECT_PARENT_REQUEST_ID_SHORT', 400, { min: 8 })
    const all = await store.listParentRequests()
    const found = all.filter(r => r.id === term || r.id.startsWith(term))
    const mine = []
    for (const request of found) {
      const list = await live(), child = list.find(p => p.id === request.childId), parent = list.find(p => p.id === request.parentId)
      const asChild = request.requestedBy === user.id || (child ? await owns(user, child) : Boolean(user.isAdmin))
      const asParent = parent ? await owns(user, parent) : Boolean(user.isAdmin)
      if (asChild || asParent) mine.push({ request, child, parent, asChild, asParent })
    }
    // A request this person has no part in does not exist for them.
    if (!mine.length) throw appError('PROJECT_PARENT_REQUEST_NOT_FOUND', 404, null, { key: 'projects.parent.requestNotYours' })
    if (mine.length > 1) throw appError('PROJECT_PARENT_REQUEST_AMBIGUOUS')
    return mine[0]
  }

  /** An open request with what approving it would open up, for whoever is asked to approve. */
  const withImpact = async (request, list, locale) => {
    const child = list.find(p => p.id === request.childId), parent = list.find(p => p.id === request.parentId)
    if (request.status !== 'pending' || !child || !parent) return requestOut(request)
    const figures = await impact(child, parent, locale)
    return { ...requestOut(request), impact: { parentEntries: figures.parentEntries, newReaders: figures.newReaders }, warning: figures.warning }
  }

  const service = {
    /**
     * The projects this one could be filed under, for a picker: listed to the person (all of them for an
     * administrator), taking part in the hierarchy and not filed under anything themselves. `direct` says the link
     * would take effect at once (the person owns that one too); otherwise its owners are asked.
     */
    async candidates(user, childTerm) {
      const child = await find(user, childTerm)
      if (!await owns(user, child)) throw appError('PROJECT_PARENT_FORBIDDEN', 403, { child: child.name })
      const [list, { ids }, reach] = await Promise.all([live(), known(user), policy.accessible(user)])
      const owned = new Set(reach.filter(r => r.role === 'owner').map(r => r.project.id))
      const blocked = parentExclusionKind(child, companyWide) || child.parentId || list.some(p => p.parentId === child.id)
      const compare = formatFor(user.locale).compare
      const candidates = blocked ? [] : list
        .filter(p => p.id !== child.id && !p.parentId && !parentExclusionKind(p, companyWide) && (user.isAdmin || ids.has(p.id)))
        .map(p => ({ id: p.id, name: p.name, client: p.client || '', direct: Boolean(user.isAdmin) || owned.has(p.id) }))
        .sort((a, b) => compare(a.name, b.name))
      return { project: brief(child), candidates }
    },
    /** What filing child under parent would open up, and whether it would take effect at once. Changes nothing. */
    async preview(user, childTerm, parentTerm) {
      const child = await find(user, childTerm, 'child')
      if (!await owns(user, child)) throw appError('PROJECT_PARENT_FORBIDDEN', 403, { child: child.name })
      const parent = await find(user, parentTerm, 'parent')
      await store.checkParent(child.id, parent.id, { ...options, locale: user.locale })
      const figures = await impact(child, parent, user.locale)
      return { child: brief(child), parent: brief(parent), direct: await owns(user, parent), impact: { parentEntries: figures.parentEntries, newReaders: figures.newReaders }, warning: figures.warning }
    },
    /**
     * Where one project stands: its parent, what is filed under it (owners only), and the requests still open.
     * `impact: true` adds, to each request waiting for this project's owner, what approving it would open up.
     */
    async status(user, term, { impact: wantImpact = false } = {}) {
      const locale = user.locale
      const project = await find(user, term)
      const [list, owner, { reach }] = await Promise.all([live(), owns(user, project), known(user)])
      const row = reach.find(r => r.project.id === project.id)
      if (!row && !user.isAdmin) throw appError('PROJECT_PARENT_FORBIDDEN', 403, { project: project.name }, { key: 'projects.parent.forbidden.status' })
      const excluded = parentExclusionKind(project, companyWide)
      const parent = !excluded && project.parentId ? list.find(p => p.id === project.parentId) ?? null : null
      const children = owner && !excluded ? list.filter(p => p.parentId === project.id) : null
      const open = (await store.listParentRequests({ status: 'pending' }))
        .filter(r => (r.childId === project.id && (owner || r.requestedBy === user.id)) || (r.parentId === project.id && owner))
      const asked = open.some(r => r.childId === project.id)
      return {
        project: brief(project), parent: parent ? brief(parent) : null,
        // Only an owner (or an administrator) is told which projects are filed under this one.
        ...(children ? { children: children.map(brief) } : {}),
        ...(row?.inherited ? { inherited: row.inherited } : {}),
        ...(excluded ? { excluded: t(locale, 'projects.exclusion.' + excluded) } : {}), canManage: owner && !excluded,
        // What this person may do here now: file it under a parent (not while it has one, has children, or has asked),
        // or end the link it has. The owner of the parent ends a link from the parent's own entry (`children`).
        canLink: owner && !excluded && !parent && !children?.length && !asked,
        canUnlink: Boolean(parent) && (owner || await owns(user, parent)),
        pending: wantImpact ? await Promise.all(open.map(r => r.parentId === project.id ? withImpact(r, list, locale) : requestOut(r))) : open.map(requestOut),
        note: excluded ? t(locale, 'projects.parent.note.excluded.' + excluded)
          : parent ? t(locale, 'projects.parent.note.underParent', { project: project.name, parent: parent.name })
            : children?.length ? t(locale, 'projects.parent.note.isParent', { project: project.name }) : t(locale, 'projects.parent.note.none', { project: project.name }),
      }
    },
    /** The child's owner files it under a parent: at once when they also own the parent, otherwise as a request. */
    async link(user, childTerm, parentTerm, reason) {
      const locale = user.locale
      const child = await find(user, childTerm, 'child')
      if (!await owns(user, child)) throw appError('PROJECT_PARENT_FORBIDDEN', 403, { child: child.name })
      const parent = await find(user, parentTerm, 'parent')
      const direct = await owns(user, parent)
      const by = { id: user.id, name: user.name }
      const figures = await impact(child, parent, locale)
      const { entries, readers } = impactWords(child, parent, figures)
      if (direct) {
        const done = await store.setParent(child.id, parent.id, { ...options, by, locale })
        audit('vault.project_parent.linked', user, { childId: child.id, parentId: parent.id, direct: true })
        const notified = done.changed ? await tell([...await ownersOf(child), ...await ownersOf(parent)], user,
          systemEvent('projects.event.parent.linked', { actor: user.name, child: child.name, parent: parent.name, entries, readers }), `linked:${child.id}:${parent.id}:${done.child.revision}`) : []
        return { status: 'linked', changed: done.changed, child: brief(child), parent: brief(parent), impact: { parentEntries: figures.parentEntries, newReaders: figures.newReaders }, warning: figures.warning, notified }
      }
      const people = await ownersOf(parent)
      if (!people.length) throw appError('PROJECT_PARENT_NO_OWNER', 409, { parent: parent.name })
      const request = await store.requestParent({ childId: child.id, parentId: parent.id, by, reason }, { ...options, locale })
      audit('vault.project_parent.requested', user, { requestId: request.id, childId: child.id, parentId: parent.id })
      const warning = words('projects.impact.warning', impactWords(child, parent, figures))
      const notified = await tell(people, user, request.reason
        ? systemEvent('projects.event.parent.requestedBecause', { actor: user.name, child: child.name, parent: parent.name, reason: request.reason, warning, id: short(request) })
        : systemEvent('projects.event.parent.requested', { actor: user.name, child: child.name, parent: parent.name, warning, id: short(request) }), `requested:${request.id}`)
      return { status: 'pending', request: requestOut(request), child: brief(child), parent: brief(parent), impact: { parentEntries: figures.parentEntries, newReaders: figures.newReaders }, warning: figures.warning, notified,
        next: t(locale, 'projects.parent.next', { parent: parent.name, owners: listIn(locale, people.map(p => p.name)), id: short(request) }) }
    },
    /** Ends it: the child's owner, the parent's owner or an administrator, without asking the other side. */
    async unlink(user, childTerm) {
      const locale = user.locale
      const child = await find(user, childTerm)
      const parent = await store.parentOf(child.id)
      if (!parent) return { status: 'none', child: brief(child), note: t(locale, 'projects.parent.note.none', { project: child.name }) }
      if (!await owns(user, child) && !await owns(user, parent)) throw appError('PROJECT_PARENT_FORBIDDEN', 403, { child: child.name, parent: parent.name }, { key: 'projects.parent.forbidden.unlink' })
      const done = await store.clearParent(child.id)
      audit('vault.project_parent.cleared', user, { childId: child.id, parentId: parent.id })
      const notified = await tell([...await ownersOf(child), ...await ownersOf(parent)], user,
        systemEvent('projects.event.parent.cleared', { actor: user.name, child: child.name, parent: parent.name }), `cleared:${child.id}:${parent.id}:${done.child.revision}`)
      return { status: 'cleared', child: brief(child), parent: brief(parent), notified, effect: t(locale, 'projects.parent.effect.cleared', { child: child.name, parent: parent.name }) }
    },
    /** The requests waiting for this person (as an owner of the parent), and the ones they sent or their projects sent. */
    async requests(user, { status = 'pending', impact: wantImpact = false } = {}) {
      const wanted = status === 'all' ? undefined : status
      if (wanted && !['pending', 'approved', 'rejected', 'cancelled'].includes(wanted)) throw appError('PROJECT_PARENT_STATUS_INVALID')
      const owned = user.isAdmin ? null : new Set((await policy.accessible(user)).filter(r => r.role === 'owner').map(r => r.project.id))
      const all = await store.listParentRequests({ status: wanted })
      const incoming = all.filter(r => !owned || owned.has(r.parentId))
      if (wantImpact) {
        const list = await live()
        return { incoming: await Promise.all(incoming.map(r => withImpact(r, list, user.locale))), outgoing: all.filter(r => r.requestedBy === user.id || (owned ? owned.has(r.childId) : false)).map(requestOut) }
      }
      return {
        incoming: incoming.map(requestOut),
        outgoing: all.filter(r => r.requestedBy === user.id || (owned ? owned.has(r.childId) : false)).map(requestOut),
      }
    },
    /** An owner of the parent (or an administrator) agrees: it takes effect in the same step. */
    async approve(user, id) {
      const { request, child, parent, asParent } = await pick(user, id)
      if (!asParent) throw appError('PROJECT_PARENT_FORBIDDEN', 403, { parent: request.parentName }, { key: 'projects.parent.forbidden.approve' })
      if (!child || !parent) throw appError('PROJECT_PARENT_REQUEST_GONE', 409)
      const figures = await impact(child, parent, user.locale)
      const decided = await store.decideParentRequest(request.id, { status: 'approved', by: { id: user.id, name: user.name } }, { ...options, locale: user.locale })
      audit('vault.project_parent.approved', user, { requestId: request.id, childId: child.id, parentId: parent.id })
      const notified = await tell([requester(request), ...await ownersOf(child)], user,
        systemEvent('projects.event.parent.approved', { actor: user.name, child: child.name, parent: parent.name }), `approved:${request.id}`)
      return { status: 'linked', request: requestOut(decided), child: brief(child), parent: brief(parent), impact: { parentEntries: figures.parentEntries, newReaders: figures.newReaders }, warning: figures.warning, notified }
    },
    async reject(user, id, reason) {
      const { request, asParent } = await pick(user, id)
      if (!asParent) throw appError('PROJECT_PARENT_FORBIDDEN', 403, { parent: request.parentName }, { key: 'projects.parent.forbidden.reject' })
      const decided = await store.decideParentRequest(request.id, { status: 'rejected', by: { id: user.id, name: user.name }, note: reason }, { ...options, locale: user.locale })
      audit('vault.project_parent.rejected', user, { requestId: request.id, childId: request.childId, parentId: request.parentId })
      const notified = await tell([requester(request)], user, decided.note
        ? systemEvent('projects.event.parent.rejectedBecause', { actor: user.name, child: request.childName, parent: request.parentName, reason: decided.note })
        : systemEvent('projects.event.parent.rejected', { actor: user.name, child: request.childName, parent: request.parentName }), `rejected:${request.id}`)
      return { status: 'rejected', request: requestOut(decided), notified }
    },
    /** Taken back by whoever asked (or another owner of the child, or an administrator). */
    async cancel(user, id) {
      const { request, parent, asChild } = await pick(user, id)
      if (!asChild) throw appError('PROJECT_PARENT_FORBIDDEN', 403, null, { key: 'projects.parent.forbidden.cancel' })
      // The note stays with the request as it is: in the language of whoever took it back.
      const decided = await store.decideParentRequest(request.id, { status: 'cancelled', by: { id: user.id, name: user.name }, note: t(user.locale, 'projects.parent.record.takenBack') }, { ...options, locale: user.locale })
      audit('vault.project_parent.cancelled', user, { requestId: request.id, childId: request.childId, parentId: request.parentId })
      const notified = parent ? await tell(await ownersOf(parent), user,
        systemEvent('projects.event.parent.cancelled', { actor: user.name, child: request.childName, parent: request.parentName }), `cancelled:${request.id}`) : []
      return { status: 'cancelled', request: requestOut(decided), notified }
    },
  }
  // Every call says its words in the language of whoever asks (`user.locale` inside). A refusal is put into words by
  // the route that answers it (errorBody, the panel), in its request's language.
  for (const [name, call] of Object.entries(service)) {
    service[name] = async (user, ...rest) => call({ ...user, locale: await speaker(user) }, ...rest)
  }
  return service
}
