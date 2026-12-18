import { DEFAULT_LOCALE, appError, localeForUser, t } from './i18n/index.mjs'
import { listIn } from './knowledge-base-project-store.mjs'
import { canonicalProjectUri, isProjectUriWithin } from './knowledge-base-project-access.mjs'
import { currentProjectUri, projectContextRoot } from './context-api.mjs'
import { readerLocale } from './system-events.mjs'

/**
 * Promotion (晋升): one entry stays where it was written, but people beyond its project may read it.
 * - anyone who can write in the project asks to share an entry with a department or the company;
 * - a department share is decided by the project's owner or the department's head; a company share by an admin
 *   (know-how distilled from work is shared without review for now, see memory-capture.mjs);
 * - approval tags the entry in OpenViking (可见=公司 / 可见部门=<id>) so searches can find it, but who may
 *   read it is always decided here from the approved promotions, never from the tags alone.
 * What a share shows (the project's or department's name once it is gone, who decided when the system did) is put
 * into words for whoever reads it (`locale`); the notes a share keeps are in the language of whoever made it. The tags
 * are values searches compare, the same in every language.
 */
export const COMPANY_TAG = '可见=公司'
export const departmentTag = id => `可见部门=${id}`
export const userTag = id => `可见用户=${id}`
const tagOf = p => p.target === 'company' ? COMPANY_TAG : p.target === 'user' ? userTag(p.user?.id) : departmentTag(p.departmentId)
const titleOf = uri => decodeURIComponent(uri.split('/').pop()).replace(/\.md$/i, '').replace(/^\d{4}-\d{2}-\d{2}_/, '')
const tagsFrom = result => (result?.attrs?.tags ?? result?.result?.attrs?.tags ?? []).map(String)

export function createPromotions({ org, identity, policy, projects, viking, getConfig, notices = null, inTurn = (_uri, work) => work() }) {
  async function names() {
    const [list, departments] = await Promise.all([projects(), org.listDepartments()])
    return { projects: new Map(list.map(p => [p.id, p.name])), departments: new Map(departments.map(d => [d.id, d.name])) }
  }
  // The system's own decisions keep the name they were stored with; a reader sees the system named in their words.
  const view = (p, n, locale = DEFAULT_LOCALE) => ({ ...p, userName: p.user?.name ?? null, projectName: n.projects.get(p.projectId) ?? t(locale, 'projects.deleted'),
    departmentName: p.departmentId ? n.departments.get(p.departmentId) ?? t(locale, 'org.departmentDeleted') : null,
    ...(p.decidedBy?.id === 'system' ? { decidedBy: { ...p.decidedBy, name: t(locale, 'org.share.system') } } : {}) })

  /** Admins decide everything; a department share may also be decided by the project's owner or that department's head. */
  async function canDecide(user, promotion) {
    if (user.isAdmin) return true
    if (promotion.target === 'company') return false
    // A share with one person or a department is its sender's to take back; the project's owner may too.
    if (promotion.requestedBy?.id === user.id) return true
    if ((await policy.roleOf(user, promotion.projectId))?.role === 'owner') return true
    return (await org.membershipsOf(user.id)).some(m => m.departmentId === promotion.departmentId && m.role === 'head')
  }

  // A department given by ID or by (unique) name; without one, the person's only department. `locale` lists the choices.
  async function pickDepartment(principal, wanted, locale) {
    const departments = await org.listDepartments()
    if (wanted) {
      const found = departments.filter(d => d.id === wanted || d.name === wanted)
      if (found.length === 1) return found[0].id
      if (!found.length) throw appError('SHARE_DEPARTMENT_NOT_FOUND', 404, { name: wanted })
      throw appError('SHARE_DEPARTMENT_AMBIGUOUS', 400, { name: wanted, ids: listIn(locale, found.map(d => d.id)) })
    }
    const mine = (await org.membershipsOf(principal.id)).map(m => departments.find(d => d.id === m.departmentId)).filter(Boolean)
    if (mine.length === 1) return mine[0].id
    if (!mine.length) throw appError('SHARE_NO_DEPARTMENT')
    throw appError('SHARE_DEPARTMENT_CHOICE', 400, { departments: listIn(locale, mine.map(d => t(locale, 'org.share.departmentItem', { name: d.name, id: d.id }))) })
  }

  // One person given by ID or by (unique) name among those who have signed in.
  async function pickUser(principal, wanted, locale) {
    const term = String(wanted ?? '').trim()
    if (!term) throw appError('SHARE_USER_REQUIRED')
    const found = (await identity.listUsers({ q: term })).filter(u => !u.disabled && (u.id === term || u.name === term))
    if (!found.length) throw appError('SHARE_USER_NOT_FOUND', 404, { name: term })
    if (found.length > 1) throw appError('SHARE_USER_AMBIGUOUS', 400, { name: term, ids: listIn(locale, found.map(u => u.id)) })
    if (found[0].id === principal.id) throw appError('SHARE_SELF')
    return { id: found[0].id, name: found[0].name }
  }

  /** Who a share reaches, apart from the person who shared it: one person, a department with its teams, or everyone. */
  async function audience(promotion) {
    let ids = []
    if (promotion.target === 'user') ids = [promotion.user?.id]
    else if (promotion.target === 'department') {
      const within = new Set((await policy.tree()).descendants(promotion.departmentId))
      ids = (await org.allDepartmentMembers()).filter(m => within.has(m.departmentId)).map(m => m.userId)
    } else ids = (await identity.listUsers({})).filter(u => !u.disabled).map(u => u.id)
    return [...new Set(ids.filter(id => id && id !== promotion.requestedBy?.id))]
  }

  // Readers are let in by the approved record, so the tag must be there before the record says approved.
  // announce: tell the people it reaches on their next prompt. Know-how shared automatically stays quiet.
  async function approve(promotion, decidedBy, note, { announce = true } = {}) {
    try { const config = await getConfig(); await inTurn(promotion.uri, () => viking(config, 'set_tags', { uri: promotion.uri, tags: [tagOf(promotion)], mode: 'append', recursive: true }, { timeoutMs: 60_000 })) }
    catch { throw appError('SHARE_TAG_FAILED', 503) }
    const approved = await org.decidePromotion(promotion.id, { status: 'approved', decidedBy, note })
    // A notice is a courtesy: the share stands even when it cannot be recorded.
    if (announce && notices) await audience(approved).then(ids => notices.add(approved.id, ids)).catch(() => {})
    return approved
  }

  /** What request() does, with `locale` the language of the person sharing. */
  async function share(scope, { uri, target, department, user, note } = {}, { approvedBy, quiet = false } = {}, locale) {
    const principal = scope.principal
    if (!principal || principal.kind !== 'user') throw appError('SHARE_PERSON_NEEDED', 403)
    if (principal.role === 'viewer') throw appError('PROJECT_READ_ONLY', 403, null, { key: 'org.share.readOnly' })
    const root = projectContextRoot(scope.project), value = currentProjectUri(scope.project, canonicalProjectUri(uri))
    if (value === root || !isProjectUriWithin(value, root)) throw appError('SHARE_OUTSIDE_PROJECT', 403)
    if (!['company', 'department', 'user'].includes(target)) throw appError('SHARE_TARGET_INVALID')
    const departmentId = target === 'department' ? await pickDepartment(principal, department, locale) : null
    const person = target === 'user' ? await pickUser(principal, user, locale) : null
    let promotion = await org.createPromotion({ projectId: scope.project.id, uri: value, title: titleOf(value), target, departmentId, user: person,
      requestedBy: { kind: 'user', id: principal.id, name: principal.name }, note })
    if (approvedBy && promotion.status === 'pending') promotion = await approve(promotion, approvedBy, t(locale, 'org.share.note.auto'), { announce: false })
    // Handing one entry to a colleague or a department needs nobody's sign-off (decided 11-12); the sender or the
    // project's owner can take it back. Only a share with the whole company still waits for an admin.
    else if (target !== 'company' && promotion.status === 'pending') promotion = await approve(promotion, { id: principal.id, name: principal.name }, t(locale, target === 'user' ? 'org.share.note.toUser' : 'org.share.note.toDepartment'), { announce: !quiet })
    return view(promotion, await names(), locale)
  }

  const service = {
    canDecide,
    /**
     * approvedBy is for the system's own shares while review is switched off: the request is approved on the spot under
     * that name, so the record shows nobody looked at it and an admin can still revoke it. Callers over HTTP cannot pass it.
     */
    async request(scope, input = {}, options = {}) {
      // The note the share keeps of how it was decided is in the sharing person's language.
      return share(scope, input, options, readerLocale(scope.principal))
    },
    /** `locale` (list, decidable, decide): the language of the names a reader is shown. */
    async list(filter = {}, locale = DEFAULT_LOCALE) {
      const n = await names()
      return (await org.listPromotions(filter)).map(p => view(p, n, locale))
    },
    /** The requests this person may decide (pending by default). */
    async decidable(user, status = 'pending', locale = localeForUser(user)) {
      const out = []
      for (const p of await service.list({ status }, locale)) if (await canDecide(user, p)) out.push(p)
      return out
    },
    async decide(user, id, status, note = '', locale = localeForUser(user)) {
      const promotion = await org.getPromotion(id)
      if (!promotion) throw appError('SHARE_NOT_FOUND', 404)
      if (!await canDecide(user, promotion)) throw appError(promotion.target === 'company' ? 'SHARE_COMPANY_NEEDS_ADMIN' : 'SHARE_DECIDE_FORBIDDEN', 403)
      const config = await getConfig()
      const by = { id: user.id, name: user.name }
      const decided = status === 'approved' && promotion.status === 'pending' ? await approve(promotion, by, note) : await org.decidePromotion(id, { status, decidedBy: by, note })
      if (status === 'revoked') await notices?.drop(promotion.id).catch(() => {})
      // Reading access already ended above; removing the tag only keeps searches tidy, so it is best effort.
      if (status === 'revoked') {
        try {
          await inTurn(promotion.uri, async () => {
          const tags = tagsFrom(await viking(config, 'attrs', { uri: promotion.uri }, { timeoutMs: 15_000 })).filter(t => t.toLowerCase() !== tagOf(promotion).toLowerCase())
          await viking(config, 'set_tags', { uri: promotion.uri, tags, mode: tags.length ? 'replace' : 'clear', recursive: true }, { timeoutMs: 60_000 })
          })
        } catch { /* the approved list no longer includes it, so nobody outside the project can read it */ }
      }
      return view(decided, await names(), locale)
    },
    /**
     * An entry that is deleted or replaced takes its shares with it: approved ones are revoked and open requests closed,
     * so the list never shows a share of something that is no longer there. Returns what was withdrawn.
     */
    async withdraw(scope, uri, note) {
      const value = canonicalProjectUri(uri)
      const affected = (await org.listPromotions({ projectId: scope.project.id }))
        .filter(p => ['pending', 'approved'].includes(p.status) && (p.uri === value || isProjectUriWithin(p.uri, value)))
      const withdrawn = []
      for (const p of affected) {
        // The system's own name is stored as it always was; view() names it in each reader's words.
        try { await org.decidePromotion(p.id, { status: p.status === 'approved' ? 'revoked' : 'rejected', decidedBy: { id: 'system', name: '系统' }, note }) }
        catch (error) { if (error?.statusCode === 409) continue; throw error } // decided meanwhile by someone else
        await notices?.drop(p.id).catch(() => {})
        withdrawn.push({ id: p.id, target: p.target, departmentId: p.departmentId, status: p.status })
      }
      return withdrawn
    },
    /** What a scope may read beyond its own project: the search tags to look for and the entries they must fall under. */
    /**
     * Shares this person has not been told about yet (announce marks them told), or their recent ones. Only those still
     * in force. `where` says who it was shared with in `locale`, the person's own language unless the caller says one;
     * `target` is the same as a value (user, department, company).
     */
    async noticesFor(userId, { announce = false, limit = 3, locale } = {}) {
      if (!notices || !userId) return []
      const pending = await notices.list(userId, { unannounced: announce, limit: announce ? limit : 20 })
      if (!pending.length) return []
      const lang = locale ?? localeForUser(typeof identity?.getUser === 'function' ? await Promise.resolve(identity.getUser(userId)).catch(() => null) : null)
      const [n, approved] = await Promise.all([names(), org.listPromotions({ status: 'approved' })])
      const live = new Map(approved.map(p => [p.id, p]))
      const out = pending.filter(item => live.has(item.promotionId)).map(item => {
        const p = view(live.get(item.promotionId), n, lang)
        return { id: p.id, title: p.title, uri: p.uri, from: p.requestedBy?.name ?? '', project: p.projectName, target: p.target,
          where: p.target === 'user' ? t(lang, 'org.share.where.you') : p.target === 'company' ? t(lang, 'org.share.where.company') : p.departmentName, sharedAt: p.decidedAt ?? p.createdAt, ...(announce ? {} : { announced: Boolean(item.announcedAt) }) }
      })
      if (announce) await notices.announced(userId, pending.map(item => item.promotionId))
      return out
    },
    async visibleFor(scope) {
      const principal = scope.principal
      let departments = new Set(), all = false
      if (principal?.kind === 'user') {
        const user = await identity.getUser(principal.id)
        all = Boolean(user?.isAdmin)
        if (user && !all) departments = await policy.visibleDepartments(user)
      }
      const own = projectContextRoot(scope.project)
      const visible = (await org.listPromotions({ status: 'approved' }))
        .filter(p => p.projectId !== scope.project.id && !isProjectUriWithin(p.uri, own))
        .filter(p => p.target === 'user' ? p.user?.id === principal?.id : p.target === 'company' || all || departments.has(p.departmentId))
      return { tags: [...new Set(visible.map(tagOf))], entries: visible.map(p => ({ uri: p.uri, target: p.target, departmentId: p.departmentId, projectId: p.projectId })) }
    },
  }
  return service
}
