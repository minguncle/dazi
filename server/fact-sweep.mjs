/**
 * Once a week each project's own statements are read again against the rest of the project (docs/design/fact-conflicts.zh-CN.md,
 * section 8). The check made when something is written only looks back from the new entry; it never sees what was
 * already there before checking began, a check that could not be made, or minutes stored later that say otherwise.
 *
 * A sweep opens conflicts and nothing else. It is kept small on purpose: a few entries and a few conflicts a project
 * a week, since people can only settle so many.
 */
import { createHash } from 'node:crypto'
import { isFactClaim } from './fact-conflicts.mjs'
import { projectContextRoot } from './context-api.mjs'
import { isProjectUriWithin } from './knowledge-base-project-access.mjs'
import { DEFAULT_LOCALE, appError, t } from './i18n/index.mjs'
import { isEvent, readBody, readerLocale, systemEvent } from './system-events.mjs'

const DAY = 86_400_000
/** How much one sweep of one project may do. */
export const SWEEP_LIMITS = Object.freeze({ entries: 30, open: 5, recheckMs: 28 * DAY, timeMs: 20 * 60_000, graceMs: 4 * 60_000, manualGapMs: 3_600_000, readMs: 60_000 })

/**
 * on / pilot / off. `pilot` sweeps only the demo projects. Unset: on in the test environment, pilot in production,
 * off in a local run.
 */
export function factSweepMode({ env = process.env, runtime } = {}) {
  const value = env.POTLUCK_FACT_SWEEP || { test: 'on', production: 'pilot' }[runtime] || 'off'
  return ['off', 'pilot', 'on'].includes(value) ? value : 'off'
}

/**
 * When a project is next due: the first Monday after `after`, between 08:00 and 10:00 Beijing time, at a minute
 * fixed by the project's id so that projects do not all start at once. Beijing is eight hours ahead of UTC all
 * year, so Monday 08:00 there is Monday 00:00 UTC.
 */
export function sweepSlot(projectId, after) {
  const minutes = parseInt(createHash('sha256').update(String(projectId)).digest('hex').slice(0, 8), 16) % 120
  const midnight = Date.UTC(after.getUTCFullYear(), after.getUTCMonth(), after.getUTCDate())
  for (let days = 0; ; days++) {
    const slot = new Date(midnight + days * DAY + minutes * 60_000)
    if (slot.getUTCDay() === 1 && slot.getTime() > after.getTime()) return slot
  }
}

const clip = (value, size) => [...String(value ?? '')].slice(0, size).join('')
const tagValue = (tags, key) => (Array.isArray(tags) ? tags : []).map(String).find(tag => tag.startsWith(`${key}=`))?.slice(key.length + 1) ?? ''
const storedDay = uri => { try { return decodeURIComponent(String(uri).split('/').pop() ?? '').match(/^(\d{4}-\d{2}-\d{2})_/)?.[1] ?? '' } catch { return '' } }
const pairKey = (a, b) => [a, b].sort().join('\n')
const uriHash = uri => createHash('sha256').update(String(uri)).digest('hex')
const copy = value => value == null ? value : structuredClone(value)
// Waited too long for something (facts.event.sweep*): the words for the log, and what happened, kept with the report
// so its reader is told it in their language.
const lateFor = key => () => Object.assign(new Error(t(DEFAULT_LOCALE, key)), { event: systemEvent(key) })

export function createMemoryFactSweepStore() {
  const plans = new Map(), checked = new Map(), leases = new Map()
  return {
    /** Takes the project for one sweep until `until`; false while another sweep holds it. */
    async claim(projectId, { at, until, nextAt }) {
      if (leases.get(projectId) > at.getTime()) return false
      leases.set(projectId, until.getTime())
      if (!plans.has(projectId)) plans.set(projectId, { nextAt, lastAt: null, last: null })
      return true
    },
    async plan(projectId) { return copy(plans.get(projectId) ?? null) },
    async setNext(projectId, nextAt) { plans.set(projectId, { lastAt: null, last: null, ...plans.get(projectId), nextAt }) },
    // `lease` is the `until` the sweep was given when it took the project. One that ran past it and was taken over by
    // another must not give back the other's hold, nor put its own report over the other's: it says nothing.
    async finish(projectId, { at, nextAt, result, lease }) {
      if (lease && leases.get(projectId) !== lease.getTime()) return false
      leases.delete(projectId); plans.set(projectId, { nextAt, lastAt: at, last: copy(result) })
      return true
    },
    async checked(projectId) { return new Map(checked.get(projectId) ?? []) },
    async markChecked(projectId, uri, at) { if (!checked.has(projectId)) checked.set(projectId, new Map()); checked.get(projectId).set(uri, at) },
  }
}

export async function migrateFactSweeps(pool) {
  await pool.query('CREATE TABLE IF NOT EXISTS kb_fact_sweeps (' +
    'project_id VARCHAR(64) NOT NULL, next_at DATETIME(3) NOT NULL, last_at DATETIME(3) NULL, last_json TEXT NULL, running_until DATETIME(3) NULL, PRIMARY KEY (project_id)) CHARACTER SET utf8mb4')
  await pool.query('CREATE TABLE IF NOT EXISTS kb_fact_sweep_entries (' +
    'project_id VARCHAR(64) NOT NULL, uri_hash CHAR(64) NOT NULL, uri VARCHAR(1024) NOT NULL, checked_at DATETIME(3) NOT NULL, PRIMARY KEY (project_id,uri_hash)) CHARACTER SET utf8mb4')
}

export function createFactSweepStore(pool) {
  return {
    // Two instances may be asked to sweep the same project at the same moment (its owner asks twice, or asks while the
    // weekly one starts): whoever changes the row first has it, until `until` should it never say it finished.
    async claim(projectId, { at, until, nextAt }) {
      await pool.query('INSERT IGNORE INTO kb_fact_sweeps (project_id,next_at) VALUES (?,?)', [projectId, nextAt])
      const [taken] = await pool.query('UPDATE kb_fact_sweeps SET running_until=? WHERE project_id=? AND (running_until IS NULL OR running_until<=?)', [until, projectId, at])
      return taken.affectedRows === 1
    },
    async plan(projectId) {
      const [[row]] = await pool.query('SELECT next_at, last_at, last_json FROM kb_fact_sweeps WHERE project_id=?', [projectId])
      if (!row) return null
      let last = null
      try { last = row.last_json ? JSON.parse(row.last_json) : null } catch { /* an unreadable report is no report */ }
      return { nextAt: row.next_at, lastAt: row.last_at, last }
    },
    async setNext(projectId, nextAt) { await pool.query('INSERT INTO kb_fact_sweeps (project_id,next_at) VALUES (?,?) ON DUPLICATE KEY UPDATE next_at=VALUES(next_at)', [projectId, nextAt]) },
    // With a `lease` (the `until` this sweep was given), only while the project is still held under it: a sweep that
    // ran past its time and was taken over neither frees the other's hold nor writes over its report.
    async finish(projectId, { at, nextAt, result, lease }) {
      if (lease) {
        const [done] = await pool.query('UPDATE kb_fact_sweeps SET next_at=?,last_at=?,last_json=?,running_until=NULL WHERE project_id=? AND running_until=?', [nextAt, at, JSON.stringify(result), projectId, lease])
        return done.affectedRows === 1
      }
      await pool.query('INSERT INTO kb_fact_sweeps (project_id,next_at,last_at,last_json) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE next_at=VALUES(next_at),last_at=VALUES(last_at),last_json=VALUES(last_json),running_until=NULL',
        [projectId, nextAt, at, JSON.stringify(result)])
      return true
    },
    async checked(projectId) {
      const [rows] = await pool.query('SELECT uri, checked_at FROM kb_fact_sweep_entries WHERE project_id=?', [projectId])
      return new Map(rows.map(row => [row.uri, row.checked_at]))
    },
    async markChecked(projectId, uri, at) {
      await pool.query('INSERT INTO kb_fact_sweep_entries (project_id,uri_hash,uri,checked_at) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE checked_at=VALUES(checked_at)', [projectId, uriHash(uri), uri, at])
    },
  }
}

/**
 * `conflicts` is the fact-conflict service; `context()` the project context (for an entry's present text and tags);
 * `projects()` every live project; `scopeFor(projectId, principal)` a scope to read that project with.
 */
export function createFactSweep({
  conflicts, store, pool, mode = 'off', pilotClients = ['演示客户'], projects = async () => [], scopeFor, context = () => null,
  now = () => new Date(), log = line => console.error(line), draining = () => false, track, limits = SWEEP_LIMITS,
} = {}) {
  const db = store || (pool ? createFactSweepStore(pool) : createMemoryFactSweepStore())
  const on = Boolean(conflicts?.available && ['on', 'pilot'].includes(mode))
  // A sweep opens conflicts people are asked about, so it runs only where the check itself decides, never where it only records.
  const enabledFor = project => on && project?.client !== '个人空间' && conflicts.modeFor(project) === 'on' && (mode === 'on' || pilotClients.includes(project.client))
  const sweeping = new Set(), inFlight = new Set()
  /** What is waited for from elsewhere (the project's scope, an entry's text) gets a time of its own: a store that never answers must not hold a sweep, or the projects after it. */
  const capped = (work, ms, late) => {
    let timer
    return Promise.race([Promise.resolve().then(work), new Promise((_, reject) => { timer = setTimeout(() => reject(late()), ms) })]).finally(() => clearTimeout(timer))
  }

  async function sweepProject(project) {
    const started = now(), result = { at: started, checked: 0, opened: 0, skipped: 0, failed: 0 }
    const done = stopped => ({ ...result, ms: now().getTime() - started.getTime(), ...(stopped ? { stopped } : {}) })
    const scope = await capped(() => scopeFor(project.id, { kind: 'system', name: '巡检' }), limits.readMs, lateFor('facts.event.sweepScopeTimedOut'))
    const open = await conflicts.store.listOpen(project.id)
    // People have what this found before still to answer: asking more of them now would only pile it up.
    let quota = limits.open - open.filter(row => row.source === 'scan').length
    if (quota <= 0) return done('quota')
    const inDispute = new Set(open.flatMap(row => [row.newUri, row.existingUri]))
    const asked = new Set((await conflicts.store.pairs(project.id)).map(([a, b]) => pairKey(a, b)))
    const notes = `${projectContextRoot(scope.project)}/沉淀`, seen = await db.checked(project.id)
    // The project's own statements, as they were filed. Never read ones first, the newest of them first; then those
    // read longest ago, once four weeks have passed. (An entry rewritten in the meantime was checked when it was saved.)
    const due = [...(await conflicts.filedEntries(project.id)).entries()]
      .filter(([uri, record]) => isProjectUriWithin(uri, notes) && isFactClaim({ tags: record.tags }) && !inDispute.has(uri))
      .map(([uri, record]) => ({ uri, record, day: storedDay(uri), last: seen.get(uri) ? new Date(seen.get(uri)).getTime() : 0 }))
      .filter(item => !item.last || started.getTime() - item.last >= limits.recheckMs)
      .sort((a, b) => a.last - b.last || b.day.localeCompare(a.day))
      .slice(0, limits.entries)
    for (const item of due) {
      if (draining() || now().getTime() - started.getTime() > limits.timeMs) return done('time')
      const read = at => db.markChecked(project.id, item.uri, at)
      let note
      try { note = await capped(() => context().noteContent(scope, item.uri), limits.readMs, lateFor('facts.event.sweepReadTimedOut')) } catch (error) {
        // Gone since it was filed: nothing to read, and no reason to look again next week.
        if (String(error?.message).includes('RESOURCE_NOT_FOUND') || error?.statusCode === 404) { result.skipped++; await read(now()) } else result.failed++
        continue
      }
      const tags = note.tags?.length ? note.tags : item.record.tags, state = tagValue(tags, '状态')
      if (['已过期', '已迁移', '待确认'].includes(state) || !isFactClaim({ tags })) { result.skipped++; await read(now()); continue }
      const author = tagValue(tags, '来源人') || tagValue(item.record.tags, '来源人'), authorId = item.record.by ?? null
      const checked = await conflicts.check(scope, { title: note.title, body: note.content, type: tagValue(tags, 'type'), kind: tagValue(tags, 'kind'), author,
        status: state, root: projectContextRoot(scope.project), stored: note.date || item.day, replacingUri: [item.uri] }, { quiet: true, patient: true, writerId: authorId })
      if (!checked.available) { result.skipped++; await read(now()); continue }
      // A check that could not be made is tried again next week.
      if (checked.skipped) { result.failed++; continue }
      result.checked++; await read(now())
      for (const point of checked.conflicts) {
        const other = checked.candidates.find(candidate => candidate.no === point.existingNo)
        if (!other || asked.has(pairKey(item.uri, other.uri))) continue
        // A write may have opened this very pair while the sweep was reading (and, for two entries of the same day,
        // the other way round): looked up again right before it is opened.
        if ((await conflicts.store.pairs(project.id)).some(([a, b]) => pairKey(a, b) === pairKey(item.uri, other.uri))) { asked.add(pairKey(item.uri, other.uri)); continue }
        const here = { uri: item.uri, title: note.title, quote: point.newQuote, time: point.newTime, authorId, author, isClaim: true, stored: note.date || item.day }
        const there = { uri: other.uri, title: other.title, quote: point.existing.quote, time: point.existing.time, authorId: other.authorId ?? null, author: other.author, isClaim: Boolean(other.isClaim), stored: other.stored }
        // Whichever was stored later stands as the new one; on the same day, the one being read.
        const [fresh, earlier] = there.stored > here.stored ? [there, here] : [here, there]
        const row = await conflicts.recordScan(scope, { question: point.question, object: point.object, reason: point.reason,
          newUri: fresh.uri, newTitle: clip(fresh.title, 255), newQuote: fresh.quote, newTime: fresh.time, newAuthorId: fresh.authorId, newAuthorName: clip(fresh.author, 128), newIsClaim: fresh.isClaim,
          existingUri: earlier.uri, existingTitle: clip(earlier.title, 255), existingQuote: earlier.quote, existingTime: earlier.time, existingStored: earlier.stored || '',
          existingAuthorId: earlier.authorId, existingAuthorName: clip(earlier.author, 128), existingIsClaim: earlier.isClaim })
        asked.add(pairKey(item.uri, other.uri))
        // Counted when there is now an open conflict for the pair, which is what people will be asked about.
        if (row?.status !== 'open') continue
        result.opened++
        if (--quota <= 0) return done('budget')
      }
    }
    return done()
  }

  /** One project's sweep, whatever comes of it: what happened is kept as its report and the project waits for next week. */
  /** Takes the project for one sweep, here and across instances: the hold it was given, or null while a sweep is under way. */
  async function claim(project) {
    if (sweeping.has(project.id)) return null
    sweeping.add(project.id)
    try {
      const at = now(), until = new Date(at.getTime() + limits.timeMs + limits.graceMs + 60_000)
      if (await db.claim(project.id, { at, until, nextAt: sweepSlot(project.id, at) })) return until
    } catch (error) { log(`Fact sweep: ${project.id}: ${error?.message ?? error}`) }
    sweeping.delete(project.id)
    return null
  }
  async function run(project) { const lease = await claim(project); return lease ? swept(project, lease) : null }
  async function swept(project, lease) {
    let result
    // The sweep looks at the clock between entries; should something it waits for never answer at all, this ends it
    // before its hold on the project runs out, so the next project is not kept waiting and the report says why.
    try { result = await capped(() => sweepProject(project), limits.timeMs + limits.graceMs, lateFor('facts.event.sweepTimedOut')) } catch (error) {
      log(`Fact sweep: ${project.id}: ${String(error?.message || error).replace(/[\r\n]+/g, ' ')}`)
      // What stopped it: its words as they came (English for one of ours), and, for one of ours, what happened.
      result = { at: now(), checked: 0, opened: 0, skipped: 0, failed: 0, ms: 0, error: clip(error?.message ?? error, 200), ...(isEvent(error?.event) ? { event: error.event } : {}) }
    } finally { sweeping.delete(project.id) }
    await db.finish(project.id, { at: result.at, nextAt: sweepSlot(project.id, now()), result, lease }).catch(error => log(`Fact sweep: ${project.id}: ${error?.message ?? error}`))
    return result
  }

  let busy = false
  /** Run by the leading instance every few minutes: sweeps the projects that are due, one after another. */
  async function tick() {
    if (!on || busy) return
    busy = true
    try {
      for (const project of await projects()) {
        if (draining()) return
        if (!enabledFor(project)) continue
        // One project's trouble (its plan cannot be read, its sweep cannot start) is its own: the next one is still looked at.
        try {
          const plan = await db.plan(project.id)
          // A project seen for the first time waits for its Monday like the rest: nothing is swept the moment this is switched on.
          if (!plan) { await db.setNext(project.id, sweepSlot(project.id, now())); continue }
          if (new Date(plan.nextAt).getTime() <= now().getTime()) await run(project)
        } catch (error) { log(`Fact sweep: ${project.id}: ${String(error?.message || error)}`) }
      }
    } catch (error) { log(`Fact sweep: ${String(error?.message || error)}`) } finally { busy = false }
  }

  // The last report as its reader is given it: what stopped the sweep in their language (a report from before as it was).
  const view = (plan, locale) => {
    if (!plan?.last) return null
    const { event, ...last } = plan.last
    return { ...last, ...(last.error !== undefined ? { error: readBody(locale, event, last.error) } : {}), nextAt: plan.nextAt }
  }
  const ownerOnly = scope => { if (scope.principal?.kind !== 'user' || scope.principal.role !== 'owner') throw appError('FACT_SWEEP_FORBIDDEN', 403) }
  return {
    mode: on ? mode : 'off', available: on, enabledFor, tick, run, store: db,
    /** The last sweep of this project, for its owner. */
    async report(scope) {
      ownerOnly(scope)
      if (!enabledFor(scope.project)) return { available: false, sweep: null }
      const plan = await db.plan(scope.project.id)
      return { available: true, sweep: view(plan, readerLocale(scope.principal)), nextAt: plan?.nextAt ?? sweepSlot(scope.project.id, now()) }
    },
    /** The owner asks for a sweep now instead of waiting for Monday; at most one an hour. Nobody waits for it to finish. */
    async start(scope) {
      ownerOnly(scope)
      if (!enabledFor(scope.project)) throw appError('FACT_SWEEP_OFF', 409)
      const plan = await db.plan(scope.project.id)
      const recent = () => appError('FACT_SWEEP_RECENT', 429)
      if (plan?.lastAt && now().getTime() - new Date(plan.lastAt).getTime() < limits.manualGapMs) throw recent()
      // Taken before the answer goes out, so asking twice at once starts one sweep, whichever instance each request reaches.
      const lease = await claim(scope.project)
      if (!lease) throw recent()
      const work = swept(scope.project, lease).finally(() => inFlight.delete(work))
      inFlight.add(work); track?.(work)
      return { started: true }
    },
    /** For whoever must wait for the sweeps asked for by hand (a restart, a test). */
    idle: () => Promise.all([...inFlight]),
  }
}
