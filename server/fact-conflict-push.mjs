/**
 * Puts conflicts in front of the people they concern (docs/design/fact-conflicts.zh-CN.md, section 7): Dazi says each open conflict in
 * the project's group and names both authors, reminds once, asks the owner once, and says how it ended.
 *
 * Nothing here decides anything about a conflict. It only reads where each one stands and says so in the group; a
 * failure leaves the conflict as it was and is tried again on the next round.
 */
import { conflictAudience, PUSH_TRIES, wordsOf } from './fact-conflicts.mjs'
import { SYSTEM } from './system-identity.mjs'
import { appError } from './i18n/index.mjs'
import { list, systemEvent, words } from './system-events.mjs'

const HOUR = 3_600_000
export const PUSH_WINDOW_MS = 14 * 24 * HOUR
export const NUDGE_AFTER_MS = 48 * HOUR
export const ESCALATE_AFTER_MS = 5 * 24 * HOUR

/**
 * on / pilot / off. `pilot` tells only the demo projects' groups. Unset: on in the test environment and in production,
 * off in a local run. Taking it back to pilot or off needs the variable and a restart, not a release.
 */
export function factPushMode({ env = process.env, runtime } = {}) {
  const value = env.DAZI_FACT_PUSH || { test: 'on', production: 'on' }[runtime] || 'off'
  return ['off', 'pilot', 'on'].includes(value) ? value : 'off'
}

const clip = (value, size) => [...String(value ?? '')].slice(0, size).join('')
/** MM-DD of the day an entry was stored, from its address (…/2026-11-19_标题). */
const storedDay = uri => { try { return decodeURIComponent(String(uri).split('/').pop() ?? '').match(/^\d{4}-(\d{2}-\d{2})_/)?.[1] ?? '' } catch { return '' } }
// What Dazi says in the group is kept as an event (system-events.mjs, facts.event.*) and said to each reader in their
// language: nobody asked for it (the push runs on its own), so its body is the default's words (groups.announce).
// People's names are a list(), joined the reader's way (张三和李四 / Zhang and Li).
const side = (key, name, day, title, quote) => words(key, { name: name || words('facts.side.unsigned'), day: day ? words('facts.side.day', { day }) : '',
  title: clip(title, 60), quote: quote ? words('facts.side.quote', { quote }) : '' })
const short = id => String(id).slice(0, 8)
const how = id => words('facts.how', { id: short(id) })

export function openEvent(row, names) {
  return systemEvent(row.source === 'scan' ? 'facts.event.openedScan' : 'facts.event.opened', {
    question: row.question,
    fresh: side('facts.side.new', row.newAuthorName, storedDay(row.newUri), row.newTitle, row.newQuote),
    earlier: side('facts.side.existing', row.existingAuthorName, String(row.existingStored || '').slice(5), row.existingTitle, row.existingQuote),
    names: list(names, 'names'), how: how(row.id),
  })
}
export const nudgeEvent = (row, names) => systemEvent('facts.event.nudged', { question: row.question, names: list(names, 'names'), how: how(row.id) })
export const escalateEvent = (row, names) => systemEvent('facts.event.escalated', { question: row.question, names: list(names, 'names'), how: how(row.id) })
export function closeEvent(row) {
  if (row.status === 'withdrawn') return systemEvent('facts.event.withdrawn', { question: row.question })
  const outcome = {
    new: () => words('facts.outcome.new', { title: clip(row.existingTitle, 60) }),
    existing: () => words('facts.outcome.existing', { title: clip(row.newTitle, 60) }),
    other: () => words('facts.outcome.other', { statement: clip(row.resolutionNote, 200), saved: words(row.resultUri ? 'facts.saved.yes' : 'facts.saved.no') }),
    not_conflict: () => row.resolutionNote ? words('facts.outcome.notConflictWhy', { note: clip(row.resolutionNote, 200) }) : words('facts.outcome.notConflict'),
  }[row.resolution]?.() ?? ''
  const by = row.resolvedFromAgent ? words('facts.settled.agentAuthor', { name: row.resolvedByName }) : row.resolvedByName || words('facts.settled.owner')
  return systemEvent('facts.event.settled', { question: row.question, by, outcome })
}

/**
 * `conflicts` is the fact-conflict service (for its store and its failure reports); `groups` the group service, or
 * null where groups are off; `projectOf(id)` gives a live project or null; `ownersOf(project, people)` the ids of
 * those who own the project other than by being an administrator.
 */
export function createFactConflictPush({
  conflicts, groups, mode = 'off', pilotClients = ['演示客户'], projectOf = async () => null, ownersOf = async () => [], projects = async () => [],
  stepMs = 60_000,
  now = () => new Date(), log = line => console.error(line), track,
} = {}) {
  const db = conflicts?.store
  const on = Boolean(db && groups && conflicts.available && ['on', 'pilot'].includes(mode))
  const enabledFor = project => on && (mode === 'on' || pilotClients.includes(project?.client))
  const key = (row, step) => `conflict-${step}:${row.id}`
  const mark = (row, event) => ({ conflict: { id: row.id, event } })

  /** Who can be named for a conflict right now: the authors who still hold the project, and its owners. */
  async function people(row) {
    const project = await projectOf(row.projectId)
    if (!project) return { project: null }
    const people = await groups.projectGroupPeople(project)
    const owners = await ownersOf(project, people.all)
    return { project, all: people.all, ...conflictAudience(row, people, owners) }
  }
  // Nobody in the group could decide when this was worked out. Should an author or an owner have come in before the
  // line is written, it is not said: the next round names whoever is inside instead of telling people outside.
  const outside = (fallback, deciders) => fallback ? { expect: 'outside', alsoOutside: deciders } : { expect: 'inside' }
  const namesOf = (all, ids) => ids.map(id => all.find(p => p.id === id)?.name).filter(Boolean)

  // Between being listed and being told about, a conflict may have been settled or withdrawn: it is looked at once more
  // right before anything is said, so that nobody is asked about what is already over.
  const stillOpen = async row => (await db.get(row.id))?.status === 'open'
  async function open(row) {
    const { project, all, mentions, fallback, escalation } = await people(row)
    // The project is gone, or nobody is left to ask: there is no group to tell. The conflict stays in the lists.
    if (!project) return db.stamp(row.id, { pushTries: PUSH_TRIES })
    if (!enabledFor(project)) return
    if (!mentions.length) {
      await db.stamp(row.id, { pushTries: PUSH_TRIES })
      await conflicts.reportFailure(words('facts.alert.nobodyDetail', { id: row.id, project: project.name }), 'facts.alert.nobody', `${row.id}:nobody`)
      return
    }
    if (!await stillOpen(row)) return
    const sent = await groups.announce(project, { event: openEvent(row, namesOf(all, mentions)), mentions, ...outside(fallback, escalation), requestId: key(row, 'open'), marks: mark(row, 'opened') })
    await db.stamp(row.id, { pushGroupId: sent.groupId, pushMessageId: sent.messageId, pushedAt: now() })
  }

  /** One reminder to whoever has not answered after two days; after five, one request to the owner. Then nothing more. */
  async function remind(row, at) {
    const { project, all, authors, fallback, escalation } = await people(row)
    if (!project || !enabledFor(project) || !await stillOpen(row)) return
    const opened = new Date(row.createdAt).getTime()
    if (!row.nudgedAt && at.getTime() - opened >= NUDGE_AFTER_MS) {
      const answered = new Set((await db.getAnswers(row.id)).map(answer => answer.userId)), waiting = authors.filter(id => !answered.has(id))
      if (waiting.length) await groups.announce(project, { event: nudgeEvent(row, namesOf(all, waiting)), mentions: waiting, ...outside(fallback, [...authors, ...escalation]), requestId: key(row, 'nudge'), replyToId: row.pushMessageId, marks: mark(row, 'nudge') })
      await db.stamp(row.id, { nudgedAt: at })
    }
    if (!row.escalatedAt && at.getTime() - opened >= ESCALATE_AFTER_MS) {
      if (escalation.length) await groups.announce(project, { event: escalateEvent(row, namesOf(all, escalation)), mentions: escalation, ...outside(fallback, [...authors, ...escalation]), requestId: key(row, 'escalate'), replyToId: row.pushMessageId, marks: mark(row, 'escalated') })
      await db.stamp(row.id, { escalatedAt: at })
    }
  }

  /** How it ended, said once under the message that asked; the reminders on the earlier messages are no longer needed. */
  async function close(row) {
    const { project, authors, fallback, escalation } = await people(row)
    if (project) {
      const settled = row.status === 'resolved'
      await groups.announce(project, {
        event: closeEvent(row), ...outside(fallback, [...authors, ...escalation]), mentions: settled ? authors.filter(id => id !== row.resolvedById) : [], requestId: key(row, 'close'), replyToId: row.pushMessageId,
        marks: mark(row, settled ? 'settled' : 'withdrawn'), settles: ['open', 'nudge', 'escalate'].map(step => key(row, step)), quiet: true,
      })
    }
    await db.stamp(row.id, { closedAt: now() })
  }

  /** One conflict's step failing must not hold up the others; an opening that keeps failing is counted and at last given up. */
  async function step(row, work, counted = false) {
    let timer
    // One project whose people or group cannot be reached must not hold up the conflicts of every other for long.
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(appError('FACT_PUSH_TIMEOUT', 504, { seconds: stepMs / 1000 })), stepMs) })
    try { await Promise.race([work(), late]) } catch (error) {
      log(`Fact conflict push: ${row.id}: ${String(error?.message || error).replace(/[\r\n]+/g, ' ')}`)
      if (!counted) return
      await db.triedPush(row.id).catch(() => {})
      if (row.pushTries + 1 >= PUSH_TRIES) await conflicts.reportFailure(words('facts.alert.conflict', { id: row.id, detail: wordsOf(error) }), 'facts.alert.pushGaveUp', `${row.id}:push`)
    } finally { clearTimeout(timer) }
  }
  async function round() {
    if (!on) return
    const at = now()
    // On trial only the demo projects are told: the others are left out where the conflicts are listed, so that
    // however many of theirs are waiting, a demo project's are still reached.
    const only = mode === 'pilot' ? { projectIds: (await projects()).filter(project => pilotClients.includes(project?.client)).map(project => project.id) } : {}
    for (const row of await db.toPush(new Date(at.getTime() - PUSH_WINDOW_MS), only)) await step(row, () => open(row), true)
    for (const row of await db.toNudge(new Date(at.getTime() - NUDGE_AFTER_MS), new Date(at.getTime() - ESCALATE_AFTER_MS), only)) await step(row, () => remind(row, at))
    // A conflict the group was told about is closed there wherever the switch stands now (short of off): people who
    // were asked hear how it ended, and their reminders stop.
    for (const row of await db.toClose()) await step(row, () => close(row))
  }
  // One round at a time in this process; a round asked for while one runs is run right after it, so nothing new waits a minute.
  let running = null, again = false
  function kick() {
    if (!on) return Promise.resolve()
    if (running) { again = true; return running }
    running = (async () => {
      do { again = false; await round().catch(error => log(`Fact conflict push: ${String(error?.message || error)}`)) } while (again)
    })().finally(() => { running = null })
    track?.(running)
    return running
  }
  return { mode: on ? mode : 'off', available: on, enabledFor, tick: kick, kick, idle: () => running ?? Promise.resolve(), sender: SYSTEM }
}
