import { parseVersion, needsUpdate } from './client-releases.mjs'
import { DUTY_CAP_MS, createDutyItemService, dutyKeyHash, dutyKeyMatches } from './duty-items.mjs'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { DUTY_GOAL_REQUEST_PREFIX, DUTY_LEADS } from './group-goals.mjs'
import { dutyGroupRequestId } from './groups.mjs'
import { DEFAULT_LOCALE, LOCALES, appError, errorBody, t } from './i18n/index.mjs'
import { readerLocale, withRequestLocale } from './system-events.mjs'

// 值守: a person's AI answers for them while they are away. One duty is one goal in a group that holds only that
// person, led by the person's own agent session (docs/duty-mode.md). This file keeps the duty itself: its switch,
// its state, the person's rules and settings. Its inbox and one-shot replies are in duty-items.mjs; what the person is
// told, always as a private message from the system in the app, is in duty-notify.mjs.
//
// Words (duty.json) are said in the language of the person the duty is theirs: a request's principal carries it
// (registerDutyRoutes hands the service `withRequestLocale(me, req)`), and what the minute check does for nobody at hand
// asks `personOf(id)`, which carries the person's own setting. Every call refused while the switch is off
// (DAZI_DUTY_ENABLED, dutySwitch below), or while it is open to a few people this person is not among, answers
// DUTY_UNAVAILABLE.

// The name of the group a duty runs in, and the title of its goal, as the person reads them: given when the group and
// the goal are made, in the person's language then (a group made before keeps the name it was given).
export const dutyGroupName = locale => t(locale, 'duty.group.name')
export const dutyGoalTitle = locale => t(locale, 'duty.goal.title')
export const DUTY_GOAL_HOURS = 168
// A duty runs until its person turns it off: its goal is renewed once less than this is left of it.
export const DUTY_RENEW_BELOW_MS = 24 * 3600_000
// How long a duty that was asked for waits for an agent to take it.
export const DUTY_START_TIMEOUT_MS = 3 * 60_000
const REMIND_MINUTES = [0, 15, 30, 60]
const EXTRA_MAX = 2000
const RULE_TEXT_MAX = 4000
const STOP_SUMMARY_MAX = 500
// What a duty's goal is closed with when nothing more is to be said of it.
const closedSummary = locale => t(locale, 'duty.summary.closed')
// Which agents may lead a duty: those that can wait for what comes in and be woken for it, the ways a goal's leader
// and seats do (Claude and WorkBuddy wait with goal-wait in the background, Codex has its watcher queue a line into the
// session, Antigravity waits in its Stop hook). One list with the goals' (group-goals.mjs DUTY_LEADS) and the command
// line's (dazi.py DUTY_AGENTS): Codex, Antigravity and the like too, not Claude alone.
export const DUTY_LEAD_AGENTS = DUTY_LEADS
export const DUTY_DISPATCH_AGENT = 'dispatch'
// A dispatch duty already notified as broken must poll continuously across this window before clearing broken_since,
// so a brief macOS DarkWake / Power Nap burst (typically 2–26s every 10–17 min) cannot trigger false recovery loops.
export const DUTY_DISPATCH_RECOVERY_CONFIRM_MS = 25_000
export const DUTY_DISPATCH_RECOVERY_GAP_MS = 90_000
// What a computer is told once the dispatch duty was turned on from another one (dispatchEvents, state 'taken_over').
export const dutyTakenOver = locale => t(locale, 'duty.dispatch.takenOver')
export const isDispatch = row => row?.agent === DUTY_DISPATCH_AGENT
export const dispatchEpochOf = row => createHash('sha256').update(row.request_id).digest('hex').slice(0, 16)
export function dispatchDevice(value) {
  if (value == null) return null
  if (typeof value !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(value)) throw appError('DUTY_INVALID', 400, null, { key: 'duty.invalid.device' })
  return value
}
// The AIs a dispatch duty can hand each item to, one session per item.
const DUTY_DISPATCH_ITEM_AGENTS = new Set(['claude', 'codex', 'antigravity'])
export const dutyModeConflict = () => appError('DUTY_MODE_CONFLICT', 409)
function checkMode(row, dispatch) {
  if (row && row.state !== 'off' && isDispatch(row) !== dispatch) throw dutyModeConflict(row)
}
const AGENT_NAMES = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity', workbuddy: 'WorkBuddy' }
const agentRefused = locale => appError('DUTY_AGENT_UNSUPPORTED', 400, {
  agents: [...DUTY_LEAD_AGENTS].map(agent => AGENT_NAMES[agent] || agent).join(t(locale, 'duty.list.separator')),
})
// Which leaders a Dazi client can hold to the duty's commands (the desktop client starts Claude behind its gate,
// docs/duty-mode.md): only from these is what the command line says of it (gated) taken. Any other runs with all
// its session can do, and its duty is marked so from start to end (the panel, the leader's output, every notice).
// A client that gets a gate of its own goes in here.
export const DUTY_GATED_AGENTS = new Set(['claude'])

// The rules an agent on duty goes by, as the person first gets them: their words are in the dictionary, one template
// per language (duty.json duty.rules.<key>.title and .text), and the agent and the panel get them in the person's
// language. {name} stands for the person. The two locked sections are always said as written there: nothing a person
// saves replaces them. The person reads these in the panel, so they name the four ways an item is settled in words
// (代回, 转本人, 不做, 不用回), never by a command: which command is which the command line says, after the rules
// (dazi.py duty-start). Both languages carry the same sections in the same order, with the same permissions.
export const DEFAULT_RULES = Object.freeze([
  { key: 'who', locked: false, titleKey: 'duty.rules.who.title', textKey: 'duty.rules.who.text' },
  { key: 'can', locked: false, titleKey: 'duty.rules.can.title', textKey: 'duty.rules.can.text' },
  { key: 'ask', locked: false, titleKey: 'duty.rules.ask.title', textKey: 'duty.rules.ask.text' },
  { key: 'never', locked: true, titleKey: 'duty.rules.never.title', textKey: 'duty.rules.never.text' },
  { key: 'colleague', locked: true, titleKey: 'duty.rules.colleague.title', textKey: 'duty.rules.colleague.text' },
  { key: 'unsure', locked: false, titleKey: 'duty.rules.unsure.title', textKey: 'duty.rules.unsure.text' },
  { key: 'log', locked: false, titleKey: 'duty.rules.log.title', textKey: 'duty.rules.log.text' },
  { key: 'idle', locked: false, titleKey: 'duty.rules.idle.title', textKey: 'duty.rules.idle.text' },
].map(rule => Object.freeze(rule)))
const RULE_BY_KEY = new Map(DEFAULT_RULES.map(rule => [rule.key, rule]))
/** The default rules in one language: `{ key, title, text, locked }`, `{name}` left in the text as it is written. */
export const dutyRules = (locale = DEFAULT_LOCALE) => DEFAULT_RULES.map(rule => ({
  key: rule.key, title: t(locale, rule.titleKey), text: t(locale, rule.textKey), locked: rule.locked,
}))

const copy = value => value == null ? value : structuredClone(value)
const sameMoment = (a, b) => +new Date(a || 0) === +new Date(b || 0)

function onlyFields(value, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key))) {
    throw appError('DUTY_INVALID')
  }
}

// `key`: the words of this field's own refusal (duty.invalid.*), under DUTY_INVALID.
function line(value, max, key) {
  if (typeof value !== 'string' || !value.trim() || [...value.trim()].length > max) throw appError('DUTY_INVALID', 400, null, { key })
  return value.trim()
}

function parseJson(value, fallback) {
  if (value == null) return fallback
  if (typeof value !== 'string') return value
  try {
    return JSON.parse(value)
  } catch {
    return fallback
  }
}

// A duty as its own person sees it. `state` here is what is kept (starting / on / off); whether an on duty is broken
// is said beside it by whoever reads (stateOf). Which session leads it is never said, nor anything of its key: a
// leader proves itself with the key it was handed, and nothing read from here stands in for that. `gated`: whether
// the leader's session said it runs held to the duty's commands (the Dazi client started it so); as the last
// session that started or took the duty over said it.
function dutyView(row, dispatchAvailable) {
  if (!row) return null
  return {
    id: row.id,
    userId: row.user_id,
    state: row.state,
    ...(dispatchAvailable ? { mode: isDispatch(row) ? 'dispatch' : 'lead' } : {}),
    agent: row.agent,
    gated: Boolean(Number(row.gated ?? 0)),
    goalId: row.goal_id,
    groupId: row.group_id,
    requestedAt: row.requested_at,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    endReason: row.end_reason,
    brokenSince: row.broken_since,
    summary: row.summary,
  }
}

// off / starting / on / broken. Broken is an on duty whose leader has been gone long enough (broken_since is set).
const stateOf = row => !row ? 'off' : row.state === 'on' && row.broken_since ? 'broken' : row.state

/**
 * The rules, section by section, for one person, in `locale`: a locked section is always the default; any other is the
 * person's own text where they saved one (in whatever language they wrote it). `changed` says which those are. Without
 * a name, the person is called by the word for them (duty.rules.self).
 */
export function dutyRuleSections(overrides = {}, name = null, locale = DEFAULT_LOCALE) {
  const who = name ?? t(locale, 'duty.rules.self')
  return DEFAULT_RULES.map(rule => {
    const own = !rule.locked && typeof overrides?.[rule.key] === 'string' && overrides[rule.key].trim() ? overrides[rule.key] : null
    return {
      key: rule.key,
      title: t(locale, rule.titleKey),
      text: own !== null ? own.replaceAll('{name}', who) : t(locale, rule.textKey, { name: who }),
      locked: rule.locked,
      changed: own !== null,
    }
  })
}

/**
 * How the duty commands are used, said to the agent after the rules. Nothing yet: the commands come with the next
 * part, which fills this in (or hands createDuty its own `commandUsage`). `context`: `{ name, locale }`.
 */
export function dutyCommandUsage(_context = {}) {
  return ''
}

/**
 * The whole text an agent on duty is given, in `locale`: the eight sections, the person's own note if there is one,
 * then `usage`.
 */
export function buildDutyRules({ name = null, overrides = {}, extra = '', usage = '', locale = DEFAULT_LOCALE } = {}) {
  const parts = dutyRuleSections(overrides, name, locale).map(rule => `${rule.title}\n${rule.text}`)
  if (String(extra || '').trim()) parts.push(`${t(locale, 'duty.rules.extra')}\n${String(extra).trim()}`)
  if (String(usage || '').trim()) parts.push(String(usage).trim())
  return parts.join('\n\n')
}

const SETTINGS_DEFAULTS = { rules_json: {}, extra: '', watch_groups_json: [], exclude_groups_json: [], remind_minutes: 30, confirmed_at: null }
const SETTINGS_COLUMNS = Object.keys(SETTINGS_DEFAULTS)
// Whether a takeover may write its leader over what is kept: the first leader of a goal always may, a later one only
// when the goal says it came in later (its seq is higher). Two starts that raced thus leave the one the goal kept.
const newerLead = (row, fields) => !row.goal_id || row.goal_id !== fields.goal_id || row.lead_seq == null ||
  Number(row.lead_seq) < Number(fields.lead_seq)
// Rule sections saved in one go: which to set, which to take back to the default. Applied section by section on
// what is kept at that moment, so two saves of different sections both stay.
const rulesPatch = (rules, patch) => {
  const next = { ...(rules || {}) }
  for (const [key, text] of Object.entries(patch?.set || {})) next[key] = text
  for (const key of patch?.remove || []) delete next[key]
  return next
}

/**
 * Where duties are kept. A duty's row is never written back whole: each change names the fields it sets and the state
 * the row must be in for it to apply, so a reader holding an older copy cannot undo a later change. Off is final.
 * `items` is where createMemoryDutyItems keeps a duty's items (as `itemRows`), so the minute check reads those.
 */
export function createMemoryDutyStore({ items = [] } = {}) {
  const sessions = []
  const settings = new Map()
  const find = id => sessions.find(row => row.id === id)
  const open = userId => sessions.find(row => row.user_id === userId && row.state !== 'off')
  const noticePage = (rows, field, after, limit) => {
    const compare = (a, b) => new Date(a[field]) - new Date(b[field]) || a.id.localeCompare(b.id)
    return copy(rows.filter(row => !after || compare(row, after) > 0).sort(compare).slice(0, limit))
  }
  const settingsRow = userId => settings.get(userId) || (settings.set(userId, { user_id: userId, ...copy(SETTINGS_DEFAULTS), updated_at: new Date() }), settings.get(userId))

  return {
    itemRows: items,
    async request(userId, agent, at = new Date()) {
      const current = open(userId)
      if (current) return copy(current)
      const row = {
        id: randomUUID(), user_id: userId, state: 'starting', agent, session: null, request_id: null, request_ids: [],
        goal_id: null, group_id: null, lead_seq: null, lead_key_hash: null, gated: 0, cap_at: null, cap_notified_at: null,
        requested_at: new Date(at), started_at: null, ended_at: null, end_reason: null, broken_since: null, broken_notified_at: null, summary: '',
        stop_notice_pending: null,
      }
      sessions.push(row)
      return copy(row)
    },
    // The duty a duty/start request started or took over, whatever has become of it since.
    async byRequest(userId, requestId) {
      return copy(sessions.findLast(row => row.user_id === userId && row.request_ids?.includes(requestId)) || null)
    },
    // The duty that has not ended, or else the one asked for last (rows are kept in the order they were asked for).
    async latest(userId) {
      return copy(open(userId) || sessions.findLast(row => row.user_id === userId) || null)
    },
    async byId(id) {
      return copy(find(id) || null)
    },
    // Older duties could share one goal. Prefer the active row when looking up those records.
    async byGoal(goalId) {
      return copy(sessions.find(row => row.goal_id === goalId && row.state !== 'off') ||
        sessions.findLast(row => row.goal_id === goalId) || null)
    },
    // Whose AI is on duty now, among these people: on and not broken. Only a read.
    async onDutyAmong(userIds) {
      return sessions.filter(row => userIds.includes(row.user_id) && row.state === 'on' && !row.broken_since)
        .map(row => ({ user_id: row.user_id, agent: row.agent }))
    },
    async open() {
      return copy(sessions.filter(row => row.state !== 'off'))
    },
    // starting or on -> on, under this session. Says whether it applied: a duty that has ended is not started again,
    // and a leader the goal let in earlier never overwrites one it let in later. A notice that the duty broke stays
    // noted, so that its coming back is told.
    async activate(id, fields) {
      const row = find(id)
      if (isDispatch(fields) && row?.state !== 'starting') return false
      if (!row || row.state === 'off' || !newerLead(row, fields)) return false
      Object.assign(row, {
        state: 'on', agent: fields.agent, session: fields.session, request_id: fields.request_id, goal_id: fields.goal_id,
        group_id: fields.group_id, lead_seq: fields.lead_seq ?? null, lead_key_hash: fields.lead_key_hash ?? null,
        gated: fields.gated ? 1 : 0, started_at: row.started_at || new Date(fields.started_at), broken_since: null,
      })
      if (fields.request_id && !row.request_ids.includes(fields.request_id)) row.request_ids.push(fields.request_id)
      return true
    },
    async switchToDispatch(id, requestId) {
      const row = find(id)
      Object.assign(row, { agent: DUTY_DISPATCH_AGENT, session: null, goal_id: null, group_id: null, lead_seq: null,
        lead_key_hash: null, gated: 0, broken_since: null, request_id: requestId })
      row.request_ids.push(requestId)
    },
    // The duty reached its hourly limit of replies at `at` (duty-items.mjs DUTY_CAP_MS): held from then, unless it is
    // held already. endCap: the person is back, and it is held no longer.
    async startCap(id, at) {
      const row = find(id)
      if (row?.state === 'on' && (!row.cap_at || +at - +new Date(row.cap_at) >= DUTY_CAP_MS)) row.cap_at = new Date(at)
    },
    async endCap(id) {
      const row = find(id)
      if (row) row.cap_at = null
    },
    // For the notice of what the hourly limit kept: how many items wait for the person now (as counts.escalated says
    // it), and how many were kept since `since` (from it on with `inclusive`), urgent ones among them; apart from those,
    // how many were refused in that time (each told of on its own as well).
    async capCounts(dutyId, since, inclusive = false) {
      const mine = items.filter(item => item.duty_id === dutyId)
      const all = mine.filter(item => item.capped_at && (inclusive ? +new Date(item.capped_at) >= +new Date(since) : +new Date(item.capped_at) > +new Date(since)))
      const kept = all.filter(item => item.state !== 'declined')
      return { waiting: mine.filter(item => item.state === 'escalated' && !item.owner_answered_at).length, added: kept.length,
        urgent: kept.filter(item => Number(item.urgent)).length, declined: all.length - kept.length }
    },
    async markCapNotice(duty, at) {
      const row = find(duty.id)
      if (row?.state === 'on' && sameMoment(row.cap_notified_at, duty.cap_notified_at)) row.cap_notified_at = new Date(at)
    },
    // -> off, once. `from` narrows it to a row still in that state (a duty nobody took is closed only while starting).
    async close(id, fields, from = null, expectedGoalId = null, expectedKeyHash = null) {
      const row = find(id)
      if (!row || row.state === 'off' || from && row.state !== from) return false
      if (expectedKeyHash && row.lead_key_hash !== expectedKeyHash) return false
      // Its goal can close before the initial lead start has written the goal id.
      const startingLead = fields.end_reason === 'goal_closed' && row.state === 'starting' && !isDispatch(row) && !row.goal_id
      if (expectedGoalId && row.goal_id !== expectedGoalId && !startingLead) return false
      Object.assign(row, { state: 'off', ended_at: new Date(fields.ended_at), end_reason: fields.end_reason, summary: fields.summary ?? '',
        stop_notice_pending: fields.stop_notice_pending ?? null })
      return true
    },
    // Duties turned off from the agent's side, ended before `before`, whose notice of that never reached their person.
    async dueStopNotices(before, after = null, limit = 100) {
      const due = sessions.filter(row => row.state === 'off' && row.stop_notice_pending != null && +new Date(row.ended_at) <= +before)
      return noticePage(due, 'ended_at', after, limit)
    },
    async markStopNotice(id) {
      const row = find(id)
      if (row) row.stop_notice_pending = null
    },
    // Since when the leader has been gone, or null once it is back. Only on a duty that is on.
    async setBroken(id, since, _connection, goalId = null) {
      const row = find(id)
      if (!row || row.state !== 'on' || goalId && row.goal_id !== goalId) return false
      row.broken_since = since ? new Date(since) : null
      return true
    },
    async pendingSince(dutyId, since) {
      return items.filter(item => item.duty_id === dutyId && item.state === 'pending' && +new Date(item.created_at) >= +new Date(since)).length
    },
    async dueReminders(duty, at) {
      const minutes = settings.get(duty.user_id)?.remind_minutes ?? 30
      return copy(items.filter(item => item.duty_id === duty.id && find(duty.id)?.state === 'on' && minutes > 0 &&
        item.state === 'escalated' && item.escalated_at && !item.owner_answered_at && !item.reminded_at && !item.follows &&
        !item.capped_at && +new Date(item.escalated_at) <= +at - minutes * 60_000))
    },
    async markReminded(id, at) {
      const row = items.find(item => item.id === id)
      if (row && row.state === 'escalated' && !row.reminded_at) row.reminded_at = new Date(at)
    },
    // Items handed to their person (escalated, not yet answered) or refused for them (declined) that were never told,
    // from before `before`. One put with another (follows) is told of with that one, never on its own; one the hourly
    // limit kept (capped_at), with the others so kept. The same goes for reminders.
    // One refused within that hour is the exception: told of on its own all the same (duty-items.mjs act).
    async dueNotices(before, after = null, limit = 100) {
      const due = items.filter(item => !item.notified_at && !item.follows && (!item.capped_at || item.state === 'declined') && (
        item.state === 'escalated' && !item.owner_answered_at && item.escalated_at && +new Date(item.escalated_at) <= +before ||
        item.state === 'declined' && item.resolved_at && +new Date(item.resolved_at) <= +before))
      return noticePage(due, 'created_at', after, limit)
    },
    async dueEvening(cutoff, since, limit = 100, after = null) {
      const replied = item => item.state === 'replied' && !item.owner_answered_at
      const told = new Set(items.filter(item => replied(item) && item.notified_at && +new Date(item.notified_at) >= +cutoff).map(item => item.user_id))
      const people = new Map()
      for (const item of items) {
        if (!replied(item) || item.notified_at || item.preview === null || !item.resolved_at || told.has(item.user_id)) continue
        if (+new Date(item.resolved_at) < +since || +new Date(item.resolved_at) >= +cutoff) continue
        if (after != null && item.user_id.localeCompare(after) <= 0) continue
        if (!people.has(item.user_id)) people.set(item.user_id, [])
        people.get(item.user_id).push(item)
      }
      return [...people].sort(([a], [b]) => a.localeCompare(b)).slice(0, limit)
        .map(([user_id, rows]) => ({ user_id, items: noticePage(rows, 'resolved_at', null, DUTY_EVENING_ITEMS) }))
    },
    async markEvening(ids, at) {
      for (const item of items) if (ids.includes(item.id) && item.state === 'replied') item.notified_at ??= new Date(at)
    },
    // Replies the agent made on its own with a note of what it decided, resolved from `since` to
    // `before`, of people who asked to be told of such at once, not told of yet. A reply's reminded_at is otherwise
    // never set: here it is when it was told of at once (or found owed nothing). The notifier looks again at the
    // person's setting and at since when they asked for it (dutyTellNowSince).
    async dueInstant(before, since, after = null, limit = 100) {
      const due = items.filter(item => item.state === 'replied' && !item.owner_answered_at && !item.reminded_at && item.preview !== null &&
        String(item.note ?? '').trim() && item.resolved_at &&
        +new Date(item.resolved_at) >= +since && +new Date(item.resolved_at) <= +before && dutyTellNowSince(settings.get(item.user_id)))
      return noticePage(due, 'resolved_at', after, limit)
    },
    async markInstant(id, at) {
      const row = items.find(item => item.id === id)
      if (row && row.state === 'replied' && !row.reminded_at) row.reminded_at = new Date(at)
    },
    async markNotified(id, at) {
      const row = items.find(item => item.id === id)
      if (row && !row.notified_at) row.notified_at = new Date(at)
    },
    async markBrokenNotice(duty, at) {
      const row = find(duty.id)
      if (row?.state === 'on' && sameMoment(row.broken_notified_at, duty.broken_notified_at)) row.broken_notified_at = at
    },
    async dutyPeople() {
      return [...new Set(sessions.map(row => row.user_id))].sort()
    },
    async settings(userId) {
      return copy(settings.get(userId) || null)
    },
    // Only the columns named are written; a person's first save starts from the defaults. `rules` changes sections one
    // by one on what is kept now ({ set, remove }); `rules_json` replaces them all.
    async saveSettings(userId, patch, at = new Date()) {
      const row = settingsRow(userId)
      for (const column of SETTINGS_COLUMNS) {
        if (column in patch) row[column] = copy(patch[column])
      }
      if (patch.rules) row.rules_json = rulesPatch(row.rules_json, patch.rules)
      row.updated_at = new Date(at)
    },
  }
}

export function createDutyStore(pool) {
  const byId = async (id, connection = pool) => {
    const [rows] = await connection.query('SELECT * FROM kb_duty_sessions WHERE id=?', [id])
    return rows[0] || null
  }
  // The row that has not ended is found by the unique column that holds the person only while it has not.
  const open = async userId => {
    const [rows] = await pool.query('SELECT * FROM kb_duty_sessions WHERE active_user_id=?', [userId])
    return rows[0] || null
  }
  const applied = ([result]) => result.affectedRows > 0

  return {
    async request(userId, agent, at = new Date()) {
      // Two requests at once: one inserts, the other collides on the unique column and reads the row that won.
      for (let attempt = 0; attempt < 3; attempt++) {
        const current = await open(userId)
        if (current) return current
        const id = randomUUID()
        try {
          await pool.query(
            "INSERT INTO kb_duty_sessions (id,user_id,state,agent,requested_at,summary) VALUES (?,?,'starting',?,?,'')",
            [id, userId, agent, new Date(at)])
          return byId(id)
        } catch (error) {
          if (!['ER_DUP_ENTRY', 'ER_LOCK_DEADLOCK'].includes(error.code)) throw error
        }
      }
      const winner = await open(userId)
      if (winner) return winner
      throw appError('DUTY_BUSY', 409)
    },
    async latest(userId) {
      const current = await open(userId)
      if (current) return current
      const [rows] = await pool.query(
        'SELECT * FROM kb_duty_sessions WHERE user_id=? ORDER BY requested_at DESC, ended_at DESC LIMIT 1', [userId])
      return rows[0] || null
    },
    byId,
    // A person's duties are few, and each keeps the requests it was started by in a short list.
    async byRequest(userId, requestId) {
      const [rows] = await pool.query(
        'SELECT * FROM kb_duty_sessions WHERE user_id=? AND JSON_CONTAINS(request_ids, JSON_QUOTE(?)) ORDER BY requested_at DESC LIMIT 1',
        [userId, requestId])
      return rows[0] || null
    },
    async byGoal(goalId) {
      const [rows] = await pool.query(
        'SELECT * FROM kb_duty_sessions WHERE goal_id=? ORDER BY active_user_id IS NULL, requested_at DESC LIMIT 1', [goalId])
      return rows[0] || null
    },
    async onDutyAmong(userIds) {
      if (!userIds.length) return []
      const [rows] = await pool.query(
        "SELECT user_id, agent FROM kb_duty_sessions WHERE active_user_id IN (?) AND state='on' AND broken_since IS NULL",
        [userIds])
      return rows
    },
    async open() {
      const [rows] = await pool.query('SELECT * FROM kb_duty_sessions WHERE active_user_id IS NOT NULL')
      return rows
    },
    // One statement: the conditions are read on the row as it is when the write lands (see newerLead).
    async activate(id, fields, connection = pool) {
      const request = fields.request_id ?? null
      const seq = fields.lead_seq ?? null
      return applied(await connection.query(
        `UPDATE kb_duty_sessions SET state='on', agent=?, session=?, request_id=?,
          request_ids=IF(? IS NULL OR JSON_CONTAINS(COALESCE(request_ids, JSON_ARRAY()), JSON_QUOTE(?)), request_ids,
            JSON_ARRAY_APPEND(COALESCE(request_ids, JSON_ARRAY()), '$', ?)),
          lead_seq=?, lead_key_hash=?, gated=?, goal_id=?, group_id=?, started_at=COALESCE(started_at, ?), broken_since=NULL
          WHERE id=? AND ${isDispatch(fields) ? "state='starting'" : "state<>'off'"} AND (goal_id IS NULL OR goal_id<>? OR lead_seq IS NULL OR lead_seq<?)`,
        [fields.agent, fields.session, request, request, request, request, seq, fields.lead_key_hash ?? null, fields.gated ? 1 : 0,
          fields.goal_id, fields.group_id, new Date(fields.started_at), id, fields.goal_id, seq]))
    },
    async switchToDispatch(id, requestId, connection) {
      await connection.query(`UPDATE kb_duty_sessions SET agent='dispatch', session=NULL, goal_id=NULL, group_id=NULL,
        lead_seq=NULL, lead_key_hash=NULL, gated=0, broken_since=NULL, request_id=?,
        request_ids=JSON_ARRAY_APPEND(COALESCE(request_ids, JSON_ARRAY()), '$', ?) WHERE id=?`, [requestId, requestId, id])
    },
    async capCounts(dutyId, since, inclusive = false) {
      const after = `capped_at ${inclusive ? '>=' : '>'} ?`
      const [[row]] = await pool.query(`SELECT COUNT(IF(state='escalated' AND owner_answered_at IS NULL,1,NULL)) waiting,
        COUNT(IF(${after} AND state<>'declined',1,NULL)) added, COUNT(IF(${after} AND state<>'declined' AND urgent=1,1,NULL)) urgent,
        COUNT(IF(${after} AND state='declined',1,NULL)) declined
        FROM kb_duty_items WHERE duty_id=?`, [new Date(since), new Date(since), new Date(since), dutyId])
      return { waiting: Number(row.waiting), added: Number(row.added), urgent: Number(row.urgent), declined: Number(row.declined) }
    },
    async markCapNotice(duty, at) {
      await pool.query("UPDATE kb_duty_sessions SET cap_notified_at=? WHERE id=? AND state='on' AND cap_notified_at <=> ?",
        [at, duty.id, duty.cap_notified_at ?? null])
    },
    async close(id, fields, from = null, expectedGoalId = null, expectedKeyHash = null) {
      const matchGoal = fields.end_reason === 'goal_closed' ? "(goal_id=? OR (goal_id IS NULL AND state='starting' AND agent<>'dispatch'))" : 'goal_id=?'
      return applied(await pool.query(
        `UPDATE kb_duty_sessions SET state='off', ended_at=?, end_reason=?, summary=?, stop_notice_pending=?
          WHERE id=? AND ${from ? 'state=?' : "state<>'off'"}${expectedGoalId ? ' AND ' + matchGoal : ''}${expectedKeyHash ? ' AND lead_key_hash=?' : ''}`,
        [new Date(fields.ended_at), fields.end_reason, fields.summary ?? '', fields.stop_notice_pending ?? null, id, ...(from ? [from] : []),
          ...(expectedGoalId ? [expectedGoalId] : []), ...(expectedKeyHash ? [expectedKeyHash] : [])]))
    },
    async dueStopNotices(before, after = null, limit = 100) {
      const [rows] = await pool.query(`SELECT * FROM kb_duty_sessions WHERE stop_notice_pending IS NOT NULL AND state='off' AND ended_at<=?
        ${after ? 'AND (ended_at,id)>(?,?)' : ''} ORDER BY ended_at,id LIMIT ?`,
      [before, ...(after ? [after.ended_at, after.id] : []), limit])
      return rows
    },
    async markStopNotice(id) {
      await pool.query('UPDATE kb_duty_sessions SET stop_notice_pending=NULL WHERE id=? AND stop_notice_pending IS NOT NULL', [id])
    },
    async setBroken(id, since, connection = pool, goalId = null) {
      return applied(await connection.query(
        `UPDATE kb_duty_sessions SET broken_since=? WHERE id=? AND state='on'${goalId ? ' AND goal_id=?' : ''}`,
        [since ? new Date(since) : null, id, ...(goalId ? [goalId] : [])]))
    },
    async pendingSince(dutyId, since) {
      const [rows] = await pool.query("SELECT COUNT(*) AS n FROM kb_duty_items WHERE duty_id=? AND state='pending' AND created_at>=?", [dutyId, since])
      return Number(rows[0].n)
    },
    async dueReminders(duty, at) {
      const [rows] = await pool.query(`SELECT i.* FROM kb_duty_items i
        JOIN kb_duty_sessions d ON d.id=i.duty_id AND d.state='on'
        LEFT JOIN kb_duty_settings s ON s.user_id=d.user_id
        WHERE i.duty_id=? AND i.state='escalated' AND i.reminded_at IS NULL AND i.owner_answered_at IS NULL AND i.follows IS NULL
        AND i.capped_at IS NULL AND COALESCE(s.remind_minutes,30)>0 AND TIMESTAMPADD(MINUTE,COALESCE(s.remind_minutes,30),i.escalated_at)<=?`, [duty.id, at])
      return rows
    },
    async markReminded(id, at) {
      await pool.query("UPDATE kb_duty_items SET reminded_at=? WHERE id=? AND state='escalated' AND reminded_at IS NULL", [at, id])
    },
    async dueNotices(before, after = null, limit = 100) {
      const [rows] = await pool.query(`SELECT * FROM kb_duty_items WHERE state IN ('escalated','declined') AND notified_at IS NULL AND follows IS NULL
        AND (capped_at IS NULL OR state='declined') AND ((state='escalated' AND owner_answered_at IS NULL AND escalated_at<=?) OR (state='declined' AND resolved_at<=?))
        ${after ? 'AND (created_at,id)>(?,?)' : ''} ORDER BY created_at,id LIMIT ?`,
      [before, before, ...(after ? [after.created_at, after.id] : []), limit])
      return rows
    },
    async dueEvening(cutoff, since, limit = 100, after = null) {
      const fresh = "i.state='replied' AND i.owner_answered_at IS NULL AND i.notified_at IS NULL AND i.preview IS NOT NULL AND i.resolved_at>=? AND i.resolved_at<?"
      const [rows] = await pool.query(`WITH people AS (
        SELECT DISTINCT i.user_id FROM kb_duty_items i WHERE ${fresh} ${after == null ? '' : 'AND i.user_id>?'}
          AND NOT EXISTS (SELECT 1 FROM kb_duty_items t WHERE t.user_id=i.user_id AND t.state='replied' AND t.owner_answered_at IS NULL AND t.notified_at>=?)
        ORDER BY i.user_id LIMIT ?
      ), ranked AS (
        SELECT i.id, ROW_NUMBER() OVER (PARTITION BY i.user_id ORDER BY i.resolved_at,i.id) AS pos
        FROM people p JOIN kb_duty_items i ON i.user_id=p.user_id WHERE ${fresh}
      )
      SELECT i.*,e.group_name FROM ranked r JOIN kb_duty_items i ON i.id=r.id
      LEFT JOIN kb_duty_item_delivery e ON e.item_id=i.id WHERE r.pos<=? ORDER BY i.user_id,i.resolved_at,i.id`,
      [since, cutoff, ...(after == null ? [] : [after]), cutoff, limit, since, cutoff, DUTY_EVENING_ITEMS])
      const people = new Map()
      for (const item of rows) {
        if (!people.has(item.user_id)) people.set(item.user_id, { user_id: item.user_id, items: [] })
        people.get(item.user_id).items.push(item)
      }
      return [...people.values()]
    },
    async markEvening(ids, at) {
      if (!ids.length) return
      await pool.query("UPDATE kb_duty_items SET notified_at=? WHERE id IN (?) AND state='replied' AND notified_at IS NULL", [at, ids])
    },
    // As the memory store's. Read from the few who asked to be told at once (their settings), each by their own items.
    async dueInstant(before, since, after = null, limit = 100) {
      const [rows] = await pool.query(`SELECT i.*,e.group_name FROM kb_duty_settings s
        JOIN kb_duty_items i ON i.user_id=s.user_id LEFT JOIN kb_duty_item_delivery e ON e.item_id=i.id
        WHERE JSON_EXTRACT(s.rules_json,'$.tellDecidedAt') IS NOT NULL AND i.state='replied' AND i.owner_answered_at IS NULL
          AND i.reminded_at IS NULL AND i.preview IS NOT NULL AND i.note IS NOT NULL AND TRIM(i.note)<>''
          AND i.resolved_at>=? AND i.resolved_at<=? ${after ? 'AND (i.resolved_at,i.id)>(?,?)' : ''}
        ORDER BY i.resolved_at,i.id LIMIT ?`,
      [since, before, ...(after ? [after.resolved_at, after.id] : []), limit])
      return rows
    },
    async markInstant(id, at) {
      await pool.query("UPDATE kb_duty_items SET reminded_at=? WHERE id=? AND state='replied' AND reminded_at IS NULL", [at, id])
    },
    async markNotified(id, at) {
      await pool.query('UPDATE kb_duty_items SET notified_at=? WHERE id=? AND notified_at IS NULL', [at, id])
    },
    async markBrokenNotice(duty, at) {
      await pool.query("UPDATE kb_duty_sessions SET broken_notified_at=? WHERE id=? AND state='on' AND broken_notified_at <=> ?",
        [at, duty.id, duty.broken_notified_at])
    },
    async dutyPeople() {
      const [rows] = await pool.query('SELECT DISTINCT user_id FROM kb_duty_sessions ORDER BY user_id')
      return rows.map(row => row.user_id)
    },
    async settings(userId) {
      const [rows] = await pool.query('SELECT * FROM kb_duty_settings WHERE user_id=?', [userId])
      return rows[0] || null
    },
    async saveSettings(userId, patch, at = new Date()) {
      const { rules, ...columns } = patch
      const row = { ...SETTINGS_DEFAULTS, ...columns }
      const value = column => column.endsWith('_json') ? JSON.stringify(row[column]) : row[column]
      const written = SETTINGS_COLUMNS.filter(column => column in columns)
      await pool.query(
        `INSERT INTO kb_duty_settings (user_id,${SETTINGS_COLUMNS.join(',')},updated_at) VALUES (?,${SETTINGS_COLUMNS.map(() => '?').join(',')},?)
          ON DUPLICATE KEY UPDATE ${[...written, 'updated_at'].map(column => `${column}=VALUES(${column})`).join(',')}`,
        [userId, ...SETTINGS_COLUMNS.map(value), new Date(at)])
      // Sections one by one, inside the one statement: what another save just set in another section stays.
      const set = Object.entries(rules?.set || {}), remove = [...(rules?.remove || [])]
      if (!set.length && !remove.length) return
      let expression = 'rules_json'
      const args = []
      if (set.length) {
        expression = `JSON_SET(${expression}, ${set.map(() => '?, ?').join(', ')})`
        for (const [key, text] of set) args.push('$.' + key, text)
      }
      if (remove.length) {
        expression = `JSON_REMOVE(${expression}, ${remove.map(() => '?').join(', ')})`
        args.push(...remove.map(key => '$.' + key))
      }
      await pool.query(`UPDATE kb_duty_settings SET rules_json=${expression}, updated_at=? WHERE user_id=?`, [...args, new Date(at), userId])
    },
  }
}

const DUTY_EVENING_ITEMS = 500
export function dutyFollowToldAt(row) {
  const raw = parseJson(row?.rules_json, {})
  const at = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw.followToldAt : null
  const date = at ? new Date(at) : null
  return date && Number.isFinite(+date) ? date : null
}

export function dutyTellNowSince(row) {
  const raw = parseJson(row?.rules_json, {})
  const at = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw.tellDecidedAt : null
  const date = at ? new Date(at) : null
  return date && Number.isFinite(+date) ? date : null
}

function normalizeSettings(row) {
  const rules = parseJson(row?.rules_json, {})
  const watch = parseJson(row?.watch_groups_json, [])
  const excluded = parseJson(row?.exclude_groups_json, [])
  return {
    rules: rules && typeof rules === 'object' && !Array.isArray(rules) ? rules : {},
    extra: row?.extra || '',
    watchGroups: Array.isArray(watch) ? watch : [],
    excludeGroups: Array.isArray(excluded) ? excluded : [],
    tellDecided: dutyTellNowSince(row) ? 'now' : 'evening',
    remindMinutes: Number(row?.remind_minutes ?? 30),
    confirmedAt: row?.confirmed_at || null,
  }
}

/**
 * `enabled` is the switch (DAZI_DUTY_ENABLED) and `allowed` narrows it to a few people while it is tried out, the
 * way goals are: in 'pilot', application.mjs hands it the very function the pilots of groups, goals and votes get
 * (groupPilot, that is group-pilot.mjs isGroupPilot: an administrator, or a user ID in DAZI_PILOT_USERS, and never
 * an account that is switched off). A duty is a goal, so whoever has no goals has no duty either. `now` is the clock, for tests.
 * `commandUsage` is said after the rules.
 * `personOf(id)` is a person by their id, as the groups take one, for what the minute check does without anyone; it
 * carries the person's language (`locale`, `seenLocale`) where it has one, which is what that check says things in.
 */
export function createDuty({
  store, groups = null, goals = null, enabled = false, allowed = async () => true, now = () => Date.now(),
  itemStore = null, messages = () => null, notifier = null, replyRoutes = null, lookupNudge = null, onNudgeReply = null,
  commandUsage = dutyCommandUsage, log = line => console.info(line),
  personOf = async id => ({ kind: 'user', id, name: id }),
} = {}) {
  const viewDuty = row => dutyView(row, Boolean(itemStore))
  const nudgeOf = async (me, row) => {
    if (!row.thread_id?.startsWith('nudge:')) return null
    const candidate = await lookupNudge?.(row.source_id)
    return candidate?.targetId === me.id ? candidate : null
  }
  const nudgedRow = (row, poke) => ({ ...row, source_id: poke.messageId, nudge: poke })
  const nudgeOriginal = (found, poke) => poke && found && !found.gone
    ? { ...found, body: `${poke.senderName}在催：${found.body ?? poke.summary}` } : found
  const dispatchAgentOf = async row => (await itemStore?.dispatchAgentOf?.(row.id)) ?? 'claude'
  const viewDispatchDuty = async row => itemStore && isDispatch(row)
    ? { ...viewDuty(row), dispatchAgent: await dispatchAgentOf(row), ...(row.state === 'on' ? { dispatchEpoch: dispatchEpochOf(row) } : {}) }
    : viewDuty(row)
  const items = itemStore && createDutyItemService({ ledger: itemStore, sessions: store, must, availableFor, enabled, now, log, notifier, personOf,
    rules: async me => agentRules(me, normalizeSettings(await store.settings(me.id))), original: originals, context: contextOf, ownGoal,
    promised: (me, item) => item.source === 'dm' ? messages()?.followFromDuty?.(me, item.messageId, item.ownerAnswer)
      : groups?.followFromDuty?.(me, item.groupId, item.messageId),
    deliver: async (me, row, input, c) => {
      const poke = await nudgeOf(me, row)
      if (poke && (input.body == null || input.state !== 'replied')) return null
      const delivered = await (row.source === 'dm' ? messages() : groups)
        .dutyReply(me, poke ? nudgedRow(row, poke) : row,
          poke ? { ...input, mark: { ...input.mark, nudge: true } } : input, c, items.capture)
      if (poke && delivered) await onNudgeReply?.({
        id: poke.id, sourceType: row.source, messageId: poke.messageId, targetId: me.id, reply: input.body,
      }, c)
      return delivered
    },
  })
  // The language a duty's own words are said in: its person's, from the request when there is one (`me`), otherwise
  // as the person is kept (the minute check, a goal that ended by itself).
  async function ownerLocale(row, me = null) {
    if (me) return readerLocale(me)
    return readerLocale(row?.user_id ? await Promise.resolve().then(() => personOf(row.user_id)).catch(() => null) : null)
  }

  // Whether each item's original is still there for its person: { body } or { gone: 'recalled' | 'left' }. All the
  // private ones are looked at in one read, a group's in one go per group (one transaction); a group the person can no
  // longer open says they left it. So a wait, or a page of the list, looks at its originals in 1 + (groups) reads.
  async function originals(me, rows) {
    if (lookupNudge) {
      const remapped = await Promise.all(rows.map(async row => {
        const poke = await nudgeOf(me, row)
        return poke ? nudgedRow(row, poke) : row
      }))
      rows = remapped
    }
    const seen = new Map()
    const byGroup = new Map()
    const direct = rows.filter(row => row.source === 'dm')
    if (direct.length) {
      const found = await messages().dutyOriginals(me, direct)
      for (const row of direct) seen.set(row.id, nudgeOriginal(found.get(row.id), row.nudge) ?? { gone: 'recalled' })
    }
    for (const row of rows) {
      if (row.source !== 'dm') byGroup.set(row.group_id, [...byGroup.get(row.group_id) || [], row])
    }
    for (const [groupId, list] of byGroup) {
      let found = null
      try {
        found = await groups.dutyOriginals(me, groupId, [...new Set(list.map(row => row.source_id))])
      } catch (error) {
        if (![403, 404].includes(error.statusCode)) throw error
      }
      for (const row of list) seen.set(row.id, found ? nudgeOriginal(found.get(row.source_id), row.nudge) ?? { gone: 'recalled' } : { gone: 'left' })
    }
    return seen
  }

  // One item's original with the messages before it: in the same private conversation, or up its reply chain in a
  // group. Read the way the originals are, so what is gone for the person reads as gone here too.
  async function contextOf(me, row, limit) {
    const poke = await nudgeOf(me, row)
    if (poke) row = nudgedRow(row, poke)
    try {
      const found = row.source === 'dm' ? await messages().dutyContext(me, row, limit)
        : await groups.dutyContext(me, row.group_id, row.source_id, limit)
      return { ...found, original: nudgeOriginal(found.original, poke) }
    } catch (error) {
      if (![403, 404].includes(error.statusCode)) throw error
      return { original: { gone: 'left' }, before: [] }
    }
  }

  async function availableFor(me) {
    if (!enabled || !groups || !goals || me?.kind !== 'user') return false
    if (!await goals.availableFor(me)) return false
    if (await groups.availableFor?.(me) === false) return false
    return Boolean(await allowed(me))
  }
  // Not open to this person: every call answers the same way goals do (503, DUTY_UNAVAILABLE), and says which it is:
  // switched off for everyone, or open to a few people (pilot) this person is not among.
  async function must(me) {
    if (!enabled) throw appError('DUTY_UNAVAILABLE', 503)
    if (!await availableFor(me)) throw appError('DUTY_UNAVAILABLE', 503, null, { key: 'duty.unavailable.notYours' })
  }

  // A goal from a different duty cannot authorize a reply or close this row.
  const goalDutyId = request => request?.startsWith(DUTY_GOAL_REQUEST_PREFIX) ? request.slice(DUTY_GOAL_REQUEST_PREFIX.length).split(':')[0] : null
  async function ownGoal(row, at, connection) {
    const lead = await goals.leadState(row.group_id, row.goal_id, at, connection)
    return goalDutyId(lead?.requestId) === row.id ? lead : null
  }

  // Brings a duty's row up to what is true now: one nobody took in time is ended, one whose goal is over is ended,
  // and since when its leader has been gone is noted or cleared. Run for the person's own reads and from the minute
  // check only; whoever else looks at a person's state reads the row as it is (onDutyFor) and writes nothing. `me`:
  // the person asking, when they are; the closing summary is said in their language.
  async function reconcile(row, me = null, { readOnly = false } = {}) {
    if (!row || row.state === 'off') return { row }
    const at = now()
    if (row.state === 'starting') {
      if (at - +new Date(row.requested_at) <= DUTY_START_TIMEOUT_MS) return { row }
      if (readOnly) return { row: { ...row, state: 'off' } }
      if (items) await items.stop(row.id, 'not_started', '', null, undefined, new Date(at))
      else await store.close(row.id, { ended_at: new Date(at), end_reason: 'not_started', summary: '' }, 'starting')
      return { row: await store.byId(row.id) }
    }
    if (isDispatch(row)) {
      return itemStore.locked(row.id, async (db, current, connection) => {
        if (current?.state !== 'on' || !isDispatch(current)) return { row: current }
        const seen = await db.lastHeartbeat(row.id) ?? current.started_at
        const since = at - +new Date(seen) >= 10 * 60_000 ? seen : null
        if (!readOnly && !sameMoment(since, current.broken_since)) await store.setBroken(row.id, since, connection)
        return { row: { ...current, broken_since: since } }
      })
    }
    let lead
    try {
      // Whether the leader is there is the goal's own reading of it, and only a reading (group-goals.mjs leadState).
      lead = await ownGoal(row, at)
    } catch (error) {
      // A read that failed says nothing about the duty: it stays as it is until the next look.
      log(`[duty] 没读到值守目标的状态：${error?.code || 'ERROR'}`)
      return { row }
    }
    // During repair an older duty's goal may already have ended while this row still points at it.
    if (!lead) return { row: await store.byId(row.id) }
    if (!lead.running) {
      if (readOnly) return { row: { ...row, state: 'off' } }
      await closeWithSummary(row.id, 'goal_closed', '', row.goal_id, await ownerLocale(row, me))
      return { row: await store.byId(row.id) }
    }
    if (!sameMoment(lead.offlineSince, row.broken_since)) {
      if (readOnly) return { row: { ...row, broken_since: lead.offlineSince }, lead }
      await store.setBroken(row.id, lead.offlineSince, undefined, row.goal_id)
      return { row: await store.byId(row.id), lead }
    }
    return { row, lead }
  }

  async function get(me) {
    await must(me)
    const { row } = await reconcile(await store.latest(me.id), me)
    const holding = row?.state === 'on' && items ? await items.statusHolding(me, row) : null
    return {
      ...(holding ? { holding } : {}),
      state: stateOf(row),
      duty: await viewDispatchDuty(row),
      counts: items ? await items.counts(row?.id) : { replied: 0, escalated: 0, declined: 0, skipped: 0, pending: 0 },
    }
  }

  async function request(me, input) {
    await must(me)
    onlyFields(input, ['agent'])
    if (!DUTY_LEAD_AGENTS.has(input.agent)) throw agentRefused(readerLocale(me))
    // One that nobody took in time is ended first, so asking again starts anew.
    const latest = await store.latest(me.id)
    checkMode(latest, false)
    await reconcile(latest, me)
    const row = await store.request(me.id, input.agent, new Date(now()))
    checkMode(row, false)
    return { duty: await viewDispatchDuty(row) }
  }

  // device (optional): which computer turned it on, as the panel names it. Only the computer that turned it on last takes
  // items (dispatchEvents): turned on again from another one, that one takes over.
  async function dispatchStart(me, input = {}) {
    await must(me)
    onlyFields(input ?? {}, ['device', 'agent', 'takeLead'])
    const device = dispatchDevice(input?.device)
    // An older page names no AI: preserve the current shift's choice, or default to Claude on a new shift.
    const agent = DUTY_DISPATCH_ITEM_AGENTS.has(input?.agent) ? input.agent : null
    if (input?.agent !== undefined && !agent) throw appError('DUTY_DISPATCH_AGENT_INVALID')
    let latest = await store.latest(me.id)
    if (input.takeLead !== undefined && typeof input.takeLead !== 'boolean') throw appError('DUTY_INVALID', 400)
    if (input.takeLead !== true) checkMode(latest, true)
    if (latest?.state === 'on' && !isDispatch(latest)) latest = (await reconcile(latest, me)).row
    const row = latest && latest.state !== 'off' ? latest : await store.request(me.id, DUTY_DISPATCH_AGENT, new Date(now()))
    const { duty, oldLead } = await itemStore.locked(row.id, async (db, current, connection) => {
      if (!current || current.state === 'off') return { duty: current }
      const requestId = 'dispatch:' + randomUUID()
      let oldLead = null
      if (current.state === 'starting') {
        checkMode(current, true)
        await store.activate(row.id, { agent: DUTY_DISPATCH_AGENT, session: null, request_id: requestId,
          goal_id: null, group_id: null, started_at: new Date(now()) }, connection)
      } else if (!isDispatch(current)) {
        if (input.takeLead !== true) throw dutyModeConflict()
        oldLead = { ...current }
        await store.switchToDispatch(row.id, requestId, connection)
        await db.prepareDispatch(row.id)
        await db.heartbeat(current, new Date(now()))
      }
      if (oldLead || current.state === 'starting' || device !== null || agent !== null) {
        await db.setDevice(current, device ?? await db.deviceOf(row.id), agent)
      }
      return { duty: await store.byId(row.id, connection), oldLead }
    })
    if (oldLead) await closeGoal(me, oldLead.group_id, oldLead.goal_id, t(readerLocale(me), 'duty.switch.background'))
    return { duty: await viewDispatchDuty(duty), ...(oldLead ? { switched: 'lead' } : {}) }
  }

  async function dispatchStop(me) {
    await must(me)
    const row = await store.latest(me.id)
    checkMode(row, true)
    if (!row || row.state === 'off') return { duty: await viewDispatchDuty(row) }
    await closeWithSummary(row.id, 'owner', '', null, readerLocale(me), current => checkMode(current, true))
    return { duty: viewDuty(await store.byId(row.id)) }
  }

  const dispatchRecoveryProbes = new Map()
  function confirmDispatchRecovery(dutyId, at) {
    const prior = dispatchRecoveryProbes.get(dutyId)
    if (!prior || at - prior.lastAt > DUTY_DISPATCH_RECOVERY_GAP_MS) {
      dispatchRecoveryProbes.set(dutyId, { firstAt: at, lastAt: at, count: 1 })
      return false
    }
    prior.lastAt = at
    prior.count += 1
    if (prior.count >= 2 && at - prior.firstAt >= DUTY_DISPATCH_RECOVERY_CONFIRM_MS) {
      dispatchRecoveryProbes.delete(dutyId)
      return true
    }
    return false
  }
  async function dispatchEvents(me, { since, wait = 25, device = null } = {}) {
    await must(me)
    if (device !== null && device !== undefined && (typeof device !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(device))) throw appError('DUTY_INVALID', 400, null, { key: 'duty.invalid.device' })
    const seconds = typeof wait === 'string' && /^\d+$/.test(wait) ? Number(wait) : wait
    if (!Number.isInteger(seconds) || seconds < 0 || seconds > 30) throw appError('DUTY_INVALID', 400, null, { key: 'duty.invalid.dispatchWait' })
    let after = null
    if (since !== undefined) {
      const date = typeof since === 'string' && /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.exec(since)
      // Date.parse normalizes dates such as February 30. The calendar day must exist as written.
      if (!date || !Number.isFinite(Date.parse(since)) || new Date(date[1]).toISOString().slice(0, 10) !== date[1]) {
        throw appError('DUTY_INVALID', 400, null, { key: 'duty.invalid.dispatchCursor' })
      }
      after = new Date(since)
    }
    const deadline = performance.now() + seconds * 1000
    const off = { on: false, dutyId: null, events: [], cursor: new Date(now()).toISOString() }
    const row = await store.latest(me.id)
    if (!isDispatch(row) || row.state !== 'on') return off
    const on = await itemStore.locked(row.id, async (db, current, connection) => {
      if (current?.state !== 'on' || !isDispatch(current)) return false
      // Turned on since from another computer: this one takes nothing more, and is no heartbeat either.
      const owner = await db.deviceOf(current.id)
      if (owner !== null && owner !== (device ?? null)) return 'taken_over'
      const at = now()
      // Already notified as broken: require sustained polling before recording heartbeat and clearing broken_since,
      // so a single sleep-time DarkWake burst cannot flip broken -> recovered -> broken all night.
      if (current.broken_since && current.broken_notified_at) {
        if (confirmDispatchRecovery(current.id, at)) {
          await db.heartbeat(current, new Date(at))
          await store.setBroken(current.id, null, connection)
        }
      } else {
        dispatchRecoveryProbes.delete(current.id)
        await db.heartbeat(current, new Date(at))
        if (current.broken_since) await store.setBroken(current.id, null, connection)
      }
      return true
    })
    if (on === 'taken_over') return { ...off, dutyId: row.id, state: 'taken_over', message: dutyTakenOver(readerLocale(me)) }
    if (!on) return off
    const rules = replyRoutes ? normalizeSettings(await store.settings(me.id)) : null
    for (;;) {
      // A long poll may read several times. Resume from the start of the read that returned these events.
      const cursor = new Date(now()).toISOString()
      const events = await items.dispatchEvents(me, row, after, device ?? null)
      if (events === 'taken_over') return { ...off, dutyId: row.id, cursor, state: 'taken_over', message: dutyTakenOver(readerLocale(me)) }
      if (!events) return { ...off, cursor }
      const eventIds = new Set(events.map(event => event.messageId).filter(Boolean))
      const routed = replyRoutes ? await replyRoutes(me, { ids: [...eventIds], since: after ?? row.started_at, reports: true, excludePeople: rules.excludePeople, excludeGroups: rules.excludeGroups }) : []
      const byId = new Map(routed.map(route => [route.messageId, route]))
      const enriched = events.map(event => {
        const route = byId.get(event.messageId)
        return route && event.type !== 'duty-cancel' ? { ...event, originalId: route.originalId, origin: route.origin } : event
      })
      // Standalone reports have no duty item key. Keep them visible here while ordinary updates claim delivery.
      for (const route of routed) {
        if (route.outcome && !eventIds.has(route.messageId)) enriched.push({ type: 'task-report', ...route })
      }
      const remaining = deadline - performance.now()
      if (enriched.length || remaining <= 0) return { on: true, dutyId: row.id, events: enriched, cursor }
      await new Promise(resolve => setTimeout(resolve, Math.min(1000, remaining)))
    }
  }

  // The person's duty group: found by its fixed request id, made if there is none that can be used. An archived one
  // gives the request id back (groups.mjs create), so this never makes a second usable group. A group made here is
  // named in the person's language; one found keeps its name.
  async function dutyGroup(me) {
    const locale = readerLocale(me)
    const { group } = await groups.create(me, {
      name: dutyGroupName(locale), purpose: dutyGoalTitle(locale), memberIds: [], requestId: dutyGroupRequestId(me.id),
    })
    if (group.archived || !group.canPost) throw appError('DUTY_GROUP_UNUSABLE', 409)
    // A duty's group holds its person and nobody else: what the agent says there is for that person only.
    if (group.memberCount !== 1) throw appError('DUTY_GROUP_SHARED', 409)
    return group
  }

  // The goal this duty runs as, led by this session. Each duty has a goal of its own (its request id carries the
  // duty's id), so a second duty never gets back the goal of the one before it. A duty's goal still running in the
  // group (the same person coming back in another session) is taken over the way a goal's leader is. Answers the
  // goal, where its leader came in (`seq`), and who the goal says leads it now: when two starts race, the goal keeps
  // one of them, and that one alone may go on to write the duty's row.
  async function leadGoal(me, group, row, lead) {
    // Each dispatch activation has a unique request. Re-entering lead mode must create a fresh goal.
    const base = DUTY_GOAL_REQUEST_PREFIX + row.id
    const dispatch = isDispatch(row)
    const generation = dispatch ? base + ':' + row.request_id.slice('dispatch:'.length) : base
    const current = (await goals.read(me, group.id)).goal
    if (current?.state === 'running') {
      const state = await goals.leadState(group.id, current.id, now())
      if (current.lead.userId !== me.id || !state?.duty) {
        throw appError('DUTY_GROUP_BUSY', 409)
      }
      if (state.requestId === generation || (dispatch && state.requestId?.startsWith(generation + ':')) ||
        (current.id === row.goal_id && goalDutyId(state.requestId) === row.id)) {
        const taken = await goals.lead(me, group.id, lead, { duty: true, goalId: current.id })
        return { goalId: current.id, seq: Number(taken.cursor), leader: taken.goal.lead }
      }

      // A delayed start of an ended duty may now be looking at its successor's goal.
      const fresh = await store.byId(row.id)
      if (fresh?.state === 'off') throw appError('DUTY_ENDED', 409)
      if (fresh.request_id !== row.request_id) throw leadBusy()
      const closed = await closeGoal(me, group.id, current.id, closedSummary(readerLocale(me)))
      if (closed?.goal?.state !== 'stopped') throw appError('DUTY_GROUP_BUSY', 409, null, { key: 'duty.groupBusy.previousGoal' })
    }
    const made = await goals.start(me, group.id, {
      title: dutyGoalTitle(readerLocale(me)), doneWhen: '', hours: DUTY_GOAL_HOURS, agent: lead.agent, session: lead.session,
      // A goal closed before the switch committed is no longer usable on retry.
      requestId: dispatch && current ? generation + ':' + current.id : generation,
    }, { duty: true })
    if (made.goal.state !== 'running') throw appError('DUTY_GOAL_ENDED', 409)
    return { goalId: made.goal.id, seq: Number(made.cursor), leader: made.goal.lead }
  }

  // Only that goal, and only while it is the group's goal: checked where the goal is closed, so a goal started in the
  // group meanwhile (a later duty's) is never closed in its place.
  async function closeGoal(me, groupId, goalId, summary) {
    try {
      return await goals.close(me, groupId, { outcome: 'stopped', summary }, { goalId })
    } catch (error) {
      // The ended duty stays off. A later start must finish closing this goal before opening its own.
      log(`[duty] 值守目标没关上：${error?.code || 'ERROR'}`)
    }
  }

  // In the language of the person whose agent it is (one template per language, duty.json duty.rules.*).
  const agentRules = (me, saved) => {
    const locale = readerLocale(me)
    return buildDutyRules({
      name: me.name, overrides: saved.rules, extra: saved.extra, usage: commandUsage({ name: me.name, locale }), locale,
    })
  }

  // What duty/start answers. Read back from what is kept, so the same request asked again is answered the same, except
  // for the key: that is handed out once, to the start that made it, and never again (null).
  async function started(me, row, key = null) {
    const [goal, lead, saved] = await Promise.all([
      // A duty that has ended may be in a group its person has left since: it is still told, without its goal.
      goals.read(me, row.group_id).then(view => view.goal?.id === row.goal_id ? view.goal : null,
        error => { if (row.state === 'off') return null; throw error }),
      row.goal_id ? goals.leadState(row.group_id, row.goal_id, now()) : null,
      store.settings(me.id).then(normalizeSettings),
    ])
    return {
      duty: await viewDispatchDuty(row),
      goal,
      group: { id: row.group_id, name: dutyGroupName(readerLocale(me)), duty: true },
      // Where the leader's seat came in: what its goal-wait reads on from.
      cursor: lead?.cursor ?? 0,
      rules: agentRules(me, saved),
      leadKey: key,
    }
  }

  const leadBusy = () => appError('GOAL_LEAD_BUSY', 409)

  // gated (optional, a boolean): whether this session runs held to the duty's commands, as the command line tells it
  // (started by the Dazi client so). Not sent is false, and so is anything said for a leader no Dazi client can hold
  // (DUTY_GATED_AGENTS); a takeover keeps what the session that took over said.
  async function start(me, input) {
    await must(me)
    onlyFields(input, ['agent', 'session', 'requestId', 'gated', 'dutyId', 'takeDispatch'])
    if (!DUTY_LEAD_AGENTS.has(input.agent)) throw agentRefused(readerLocale(me))
    if (input.gated !== undefined && typeof input.gated !== 'boolean') throw appError('DUTY_INVALID', 400, null, { key: 'duty.invalid.gated' })
    if ('takeDispatch' in input && typeof input.takeDispatch !== 'boolean') throw appError('DUTY_INVALID', 400)
    const session = line(input.session, 255, 'duty.invalid.session')
    const requestId = line(input.requestId, 128, 'duty.invalid.requestId')
    const dutyId = input.dutyId === undefined ? null : line(input.dutyId, 64, 'duty.invalid.dutyId')
    const ended = () => appError('DUTY_ENDED', 409, null, { key: 'duty.ended.thisDuty' })
    const bound = await store.byRequest(me.id, requestId)
    const latest = await store.latest(me.id)
    const canSwitch = row => itemStore && isDispatch(row) && row.state === 'on' && input.takeDispatch === true && !dutyId
    if (!canSwitch(latest)) checkMode(latest, false)
    if (isDispatch(bound)) throw dutyModeConflict(bound)
    // An ordinary replay also returns a closed duty. A seat asking to continue can only use its own live duty.
    if (bound && !dutyId) return started(me, bound)
    if (dutyId && (latest?.id !== dutyId || (bound && bound.id !== dutyId))) throw ended()
    let row = canSwitch(latest) ? latest : (await reconcile(latest, me)).row
    if (!row || row.state === 'off') {
      if (dutyId) throw ended()
      row = await store.request(me.id, input.agent, new Date(now()))
    }
    if (!canSwitch(row)) checkMode(row, false)
    const taking = bound ? started(me, row) : activateLead(me, row, { agent: input.agent, session, requestId, gated: input.gated })
    if (!dutyId) return taking
    // Closing during takeover can produce a goal-level error, or expire the goal while building the response.
    const result = await taking.catch(async error => {
      if ((await store.byId(dutyId))?.state === 'off') throw ended()
      throw error
    })
    if (result.goal?.state !== 'running' || (await store.byId(dutyId))?.state !== 'on') throw ended()
    return result
  }

  async function activateLead(me, row, { agent, session, requestId, gated }) {
    const group = await dutyGroup(me)
    const { goalId, seq, leader } = await leadGoal(me, group, row, { agent, session })
    // Another start got the goal first: it leads, this one does not.
    if (leader?.agent !== agent || leader?.session !== session) throw leadBusy()
    const key = randomBytes(32).toString('hex')
    const fields = {
      agent, session, request_id: requestId, goal_id: goalId, group_id: group.id, started_at: new Date(now()),
      lead_seq: seq, lead_key_hash: dutyKeyHash(key), gated: gated === true && DUTY_GATED_AGENTS.has(agent),
    }
    const switching = isDispatch(row)
    const activate = async (db, current, connection) => {
      if (!current || current.state === 'off' || isDispatch(current) !== switching) return null
      if (switching && (current.state !== 'on' || current.request_id !== row.request_id)) return null
      if (!switching && row.goal_id && current.goal_id !== row.goal_id) return null
      if (switching && !(await goals.leadState(group.id, goalId, now(), connection))?.running) {
        throw appError('DUTY_GOAL_ENDED', 409)
      }
      if (!await store.activate(row.id, fields, connection)) return null
      if (switching) await db.prepareLead(row.id)
      return store.byId(row.id, connection)
    }
    const activated = itemStore ? await itemStore.locked(row.id, activate, undefined, switching ? group.id : undefined) : await activate(null, row)
    if (!activated) {
      const current = await store.byId(row.id)
      // Concurrent starts can share a goal. Leave the winning leader's goal running.
      if (current?.state === 'off' || ((switching || isDispatch(current)) && current?.goal_id !== goalId)) await closeGoal(me, group.id, goalId, closedSummary(readerLocale(me)))
      if (current?.state !== 'off') throw leadBusy()
      throw appError('DUTY_ENDED', 409)
    }
    const result = await started(me, activated, key)
    return switching ? { ...result, switched: 'dispatch' } : result
  }

  // The summary is kept with the duty (and its goal) as words, in its person's language when it was turned off.
  async function closeWithSummary(id, reason, added = '', expectedGoalId = null, locale = DEFAULT_LOCALE, check = null, expectedKeyHash = null) {
    dispatchRecoveryProbes.delete(id)
    if (items) return items.stop(id, reason, added, expectedGoalId, locale, null, check)
    const summary = added ? t(locale, 'duty.summary.closedNote', { note: added }) : closedSummary(locale)
    const closed = await store.close(id, { ended_at: new Date(now()), end_reason: reason, summary, stop_notice_pending: reason === 'agent' ? 0 : null }, null, expectedGoalId, expectedKeyHash)
    return { summary, closed }
  }

  // source: 'owner' from the panel, 'agent' from the Skill. Asked again once it is off, it answers what is there.
  // Turned off from the agent's side, with the leader's key or without (some other session, or the leader itself
  // that a colleague's message talked into it: either way it is not the person's own hand on the panel), it is turned
  // off all the same and its person is told so once (notifier.stopped), with when and how many nobody had taken: owed
  // from the moment it is off (stop_notice_pending), and told again by the minute check until it went out.
  // dutyId (optional): the duty the caller means (the panel's duty.id, the seat's duty). Only that one is turned off,
  // checked under its lock; once another duty has begun since, nothing is done, and the answer is what is there now
  // with `stale: true`. A Skill naming a duty may also identify its leader by key, goal, or both.
  // Without a duty id, whatever duty is there now.
  async function stop(me, input = {}, source = 'owner', confirmDispatch = null, key = null) {
    await must(me)
    onlyFields(input, source === 'agent' ? ['summary', 'dutyId', 'goalId'] : ['summary', 'dutyId'])
    if (input.goalId !== undefined && (typeof input.goalId !== 'string' || input.goalId.length > 64)) throw appError('DUTY_INVALID', 400)
    if (input.summary !== undefined && (typeof input.summary !== 'string' || [...input.summary.trim()].length > STOP_SUMMARY_MAX)) {
      throw appError('DUTY_INVALID', 400, { max: STOP_SUMMARY_MAX }, { key: 'duty.invalid.summary' })
    }
    const meant = input.dutyId
    if (meant !== undefined && (typeof meant !== 'string' || !meant || meant.length > 64)) throw appError('DUTY_INVALID', 400, null, { key: 'duty.invalid.dutyId' })
    const stale = async () => ({ duty: viewDuty(await store.latest(me.id)), stale: true })
    const row = meant === undefined ? await store.latest(me.id) : await store.byId(meant)
    // Somebody else's, or none at all, is never this person's current duty.
    if (meant !== undefined && row?.user_id !== me.id) return stale()
    if (!row || row.state === 'off') {
      return meant !== undefined && (await store.latest(me.id))?.id !== row.id ? stale() : { duty: await viewDispatchDuty(row) }
    }
    const added = String(input.summary || '').trim()
    const reason = source === 'agent' ? 'agent' : 'owner'
    const guarded = source === 'agent' && meant !== undefined && (key !== null || input.goalId !== undefined)
    const check = current => {
      if (isDispatch(current) && source === 'agent') throw appError('DUTY_DISPATCH_PANEL_ONLY', 409)
      if (guarded) return (key === null || dutyKeyMatches(current.lead_key_hash, key)) &&
        (input.goalId === undefined || current.goal_id === input.goalId)
      checkMode(current, isDispatch(row))
      return true
    }
    // With items, stop checks the current leader under the duty lock. Without them, guard the store update itself.
    if (!items && !check(row)) return stale()
    if (source === 'owner' && isDispatch(row) && confirmDispatch && (await confirmDispatch())?.id !== me.id) throw notInPerson()
    const { summary, closed, stale: staleLead, counts: { pending = 0 } = {} } = await closeWithSummary(row.id, reason, added,
      guarded ? input.goalId : null, readerLocale(me), check, guarded && key !== null ? row.lead_key_hash : null)
    if (staleLead) return stale()
    // Turned off by another way meanwhile, and another duty begun since: that one is what is there now.
    if (!closed && meant !== undefined && (await store.latest(me.id))?.id !== row.id) return stale()
    const after = await store.byId(row.id)
    if (!items && !closed && guarded && after && !check(after)) return stale()
    if (after?.goal_id) await closeGoal(me, after.group_id, after.goal_id, summary)
    if (reason === 'agent' && closed && after?.end_reason === 'agent') {
      try {
        const told = await notifier?.stopped?.(after, me, { pending })
        // Owed since it was turned off; no longer, now that it went out.
        if (told?.ok) await store.markStopNotice(after.id)
      } catch {
        log('[duty] 值守被关掉的通知发送失败')
      }
    }
    return { duty: await viewDispatchDuty(after) }
  }

  // The groups this person may have watched in full: the ones they are in that are not dissolved, never the duty's own.
  async function watchable(me) {
    const listed = await groups.list(me, { all: true })
    return new Set(listed.groups.filter(group => !group.duty).map(group => group.id))
  }

  async function settingsView(me, saved) {
    // A group dissolved or left since it was ticked is no longer said, or saving the page again would be refused.
    const mine = (saved.watchGroups.length || saved.excludeGroups.length) ? await watchable(me) : new Set()
    return {
      rules: dutyRuleSections(saved.rules, me.name, readerLocale(me)),
      extra: saved.extra,
      watchGroups: saved.watchGroups.filter(id => mine.has(id) && !saved.excludeGroups.includes(id)),
      excludeGroups: saved.excludeGroups.filter(id => mine.has(id)),
      tellDecided: saved.tellDecided,
      remindMinutes: saved.remindMinutes,
      confirmed: Boolean(saved.confirmedAt),
    }
  }

  async function deliveryStatus(me) {
    if (!await availableFor(me)) return null
    const { row } = await reconcile(await store.latest(me.id), me)
    if (stateOf(row) !== 'on') return null
    const { excludeGroups } = normalizeSettings(await store.settings(me.id))
    return { agent: isDispatch(row) ? await dispatchAgentOf(row) : row.agent, dispatch: isDispatch(row), excludePeople: [], excludeGroups }
  }

  async function settings(me) {
    await must(me)
    return settingsView(me, normalizeSettings(await store.settings(me.id)))
  }

  // A partial update: only what is sent changes. In `rules` only the sections sent change; a section sent empty, or
  // the same as the default, goes back to the default.
  async function saveSettings(me, input) {
    await must(me)
    onlyFields(input, ['rules', 'extra', 'watchGroups', 'excludeGroups', 'remindMinutes', 'tellDecided', 'confirmed'])
    const saved = normalizeSettings(await store.settings(me.id))
    const patch = {}
    if (input.rules !== undefined) {
      if (!Array.isArray(input.rules)) throw appError('DUTY_INVALID', 400, null, { key: 'duty.invalid.rules' })
      // Only the sections sent, each set or taken back on what is kept when the save lands (store.saveSettings).
      const set = {}, remove = new Set()
      for (const item of input.rules) {
        const rule = RULE_BY_KEY.get(item?.key)
        if (!rule || typeof item.text !== 'string') throw appError('DUTY_INVALID', 400, null, { key: 'duty.invalid.rules' })
        if (rule.locked) throw appError('DUTY_RULE_LOCKED', 400, { title: t(readerLocale(me), rule.titleKey) })
        if ([...item.text].length > RULE_TEXT_MAX) throw appError('DUTY_INVALID', 400, { max: RULE_TEXT_MAX }, { key: 'duty.invalid.ruleTooLong' })
        // The default as either language says it (with {name} or with the person's name) is the default, not text of their own.
        const same = LOCALES.flatMap(locale => [t(locale, rule.textKey), t(locale, rule.textKey, { name: me.name })]).includes(item.text.trim())
        if (!item.text.trim() || same) { delete set[rule.key]; remove.add(rule.key) }
        else { set[rule.key] = item.text; remove.delete(rule.key) }
      }
      patch.rules = { set, remove: [...remove] }
    }
    if (input.extra !== undefined) {
      if (typeof input.extra !== 'string' || [...input.extra].length > EXTRA_MAX) throw appError('DUTY_INVALID', 400, { max: EXTRA_MAX }, { key: 'duty.invalid.extraTooLong' })
      patch.extra = input.extra
    }
    if (input.tellDecided !== undefined) {
      if (!['now', 'evening'].includes(input.tellDecided)) throw appError('DUTY_INVALID', 400)
      patch.rules ??= { set: {}, remove: [] }
      if (input.tellDecided === 'evening') patch.rules.remove.push('tellDecidedAt')
      else if (saved.tellDecided !== 'now') patch.rules.set.tellDecidedAt = new Date(now()).toISOString()
    }
    if (input.remindMinutes !== undefined) {
      if (!REMIND_MINUTES.includes(input.remindMinutes)) throw appError('DUTY_INVALID', 400, null, { key: 'duty.invalid.remindMinutes' })
      patch.remind_minutes = input.remindMinutes
    }
    if (input.watchGroups !== undefined || input.excludeGroups !== undefined) {
      const mine = await watchable(me)
      for (const [key, column] of [['watchGroups', 'watch_groups_json'], ['excludeGroups', 'exclude_groups_json']]) {
        if (input[key] === undefined) continue
        if (!Array.isArray(input[key]) || input[key].some(id => typeof id !== 'string' || !id)) throw appError('DUTY_INVALID', 400, null, { key: 'duty.invalid.watchGroups' })
        const ids = [...new Set(input[key])]
        if (ids.some(id => !mine.has(id))) throw appError('DUTY_GROUP_NOT_MINE', 400)
        patch[column] = ids
      }
    }
    if (input.confirmed !== undefined) {
      if (input.confirmed !== true) throw appError('DUTY_INVALID', 400, null, { key: 'duty.invalid.confirmed' })
      if (!saved.confirmedAt) patch.confirmed_at = new Date(now())
    }
    if (Object.keys(patch).length) await store.saveSettings(me.id, patch, new Date(now()))
    return settingsView(me, normalizeSettings(await store.settings(me.id)))
  }

  // { key }: that one section back to the default. Nothing: the rules, the note, the ticked groups and the reminder
  // all back to the defaults. That the first confirmation was seen stays either way.
  async function resetSettings(me, input = {}) {
    await must(me)
    onlyFields(input, ['key'])
    if (input.key === undefined) {
      await store.saveSettings(me.id, { rules_json: {}, extra: '', watch_groups_json: [], exclude_groups_json: [], remind_minutes: 30 }, new Date(now()))
    } else {
      if (!RULE_BY_KEY.has(input.key)) throw appError('DUTY_INVALID', 400, null, { key: 'duty.invalid.rules' })
      // That section alone, on what is kept now: another section saved meanwhile stays.
      await store.saveSettings(me.id, { rules: { set: {}, remove: [input.key] } }, new Date(now()))
    }
    return settingsView(me, normalizeSettings(await store.settings(me.id)))
  }

  // Whose AI is on duty now, for showing beside a colleague: on, and not broken. One read of the duty table for all
  // the ids, nothing written, and a failure shows nobody rather than failing the list it decorates.
  async function onDutyFor(ids) {
    const wanted = [...new Set((ids || []).filter(id => typeof id === 'string' && id))]
    if (!enabled || !wanted.length) return new Map()
    try {
      // A dispatch duty has no one agent: it shows as on duty, without the placeholder it is kept under.
      return new Map((await store.onDutyAmong(wanted)).map(row => [row.user_id, isDispatch(row) ? {} : { agent: row.agent }]))
    } catch (error) {
      log(`[duty] 没读到值守状态：${error?.code || 'ERROR'}`)
      return new Map()
    }
  }

  // The goal a duty runs as has ended by another way (goal-close, or it ran out): the duty goes with it. One that is
  // already off (the person turned it off, which is what closed the goal) keeps the reason it has.
  async function goalClosed(goal) {
    if (!goal?.id) return
    // Older rows can refer to the same goal. Resolve its creation request even for a callback carrying only the id.
    let requestId = goal.requestId
    if (!requestId) {
      const groupId = goal.groupId ?? (await store.byGoal(goal.id))?.group_id
      if (groupId) requestId = (await goals.leadState(groupId, goal.id, now()))?.requestId
    }
    if (!goalDutyId(requestId)) return
    const row = await store.byId(goalDutyId(requestId))
    if (!row || row.state === 'off') return
    await closeWithSummary(row.id, 'goal_closed', '', goal.id, await ownerLocale(row))
  }

  // The minute check, on the leading instance: every duty that has not ended is brought up to date, and a duty that is
  // on has its goal renewed once less than a day is left of it. Renewing happens here and nowhere else. What an item
  // session took and never settled is let go here too (duty-items.mjs releaseStuck).
  // 私聊转给本人时原消息挂着「处理中」。事项结束的路有好几条（代回、略过、本人自己回了、值守关了），一条条去收总会漏，
  // 所以每分钟把刚结束的统一收一遍：只收这件事项自己挂的，收过的再收一次没有影响。往回看七天，发版或停机漏掉的也补得上。
  async function clearEndedMarks() {
    const inbox = messages()
    if (!itemStore?.finishedDirect || !inbox?.dutyItemEnded) return
    try {
      for (const r of await itemStore.finishedDirect(new Date(now() - 7 * 86_400_000))) await inbox.dutyItemEnded(r.user_id, r.source_id, r.id)
    } catch (error) { log(`[duty] 处理中标记没收完：${error?.code || error?.message || error}`) }
  }
  async function tick() {
    if (!enabled || !goals?.available?.()) return 0
    await clearEndedMarks()
    let count = 0
    for (const open of await store.open()) {
      try {
        const { row, lead } = await reconcile(open)
        if (row?.state === 'on' && lead?.running && +new Date(lead.expiresAt) - now() < DUTY_RENEW_BELOW_MS) {
          await goals.renew(row.group_id, row.goal_id, DUTY_GOAL_HOURS)
        }
        if (row?.state === 'on') await items?.releaseStuck(row)
        count++
      } catch (error) {
        log(`[duty] 定时检查没做完：${error?.code || 'ERROR'}`)
      }
    }
    return count
  }

  async function checkLead(me, dutyId, key) {
    await must(me)
    const asked = typeof dutyId === 'string' && dutyId.trim() ? await store.byId(dutyId) : null
    if (!asked || asked.id !== dutyId || asked.user_id !== me.id) return { known: false, state: 'off', leads: false }
    const latest = await store.latest(me.id)
    const row = latest?.id === asked.id ? (await reconcile(latest, null, { readOnly: true })).row : null
    const state = stateOf(row)
    const mode = isDispatch(row ?? asked) ? 'dispatch' : 'lead'
    return { known: true, state, mode, leads: state !== 'off' && mode === 'lead' && dutyKeyMatches(row.lead_key_hash, key) }
  }

  async function following(me) {
    await must(me)
    const read = async fn => { try { return await fn() ?? [] } catch (error) { log('[duty] incomplete follow-up list', error?.code); return null } }
    const [inGroups, direct] = await Promise.all([read(() => groups?.followingOf?.(me)), read(() => messages()?.following?.(me))])
    const list = [...inGroups ?? [], ...direct ?? []].sort((a, b) => +new Date(a.since) - +new Date(b.since))
    return { items: list, complete: inGroups !== null && direct !== null }
  }
  // 「做完了」「放手」：和右侧、私聊里点的是同一下。群里派给他的活点「做完了」，他还开着的那份指派一起标为完成（右侧也是这样）。
  async function settleFollowing(me, input = {}) {
    await must(me)
    const action = input.action
    if (!['finish', 'release'].includes(action)) throw appError('DUTY_INVALID', 400)
    if (input.kind === 'dm') {
      if (typeof input.messageId !== 'string' || !input.messageId) throw appError('DUTY_INVALID', 400)
      await messages().settleFollowing(me, input.messageId, action)
      return { ok: true }
    }
    if (input.kind !== 'group' || !groups) throw appError('DUTY_INVALID', 400)
    const { groupId, threadId, lineKey } = input
    if (![groupId, threadId, lineKey].every(value => typeof value === 'string' && value)) throw appError('DUTY_INVALID', 400)
    if (action === 'finish' && threadId.startsWith('task:') && lineKey.split('|')[0] === me.id) {
      const active = (await groups.followingOf(me)).some(row => row.groupId === groupId && row.threadId === threadId && row.lineKey === lineKey)
      if (!active) throw appError('DUTY_NOT_FOLLOWING', 409)
      try {
        await groups.mutate(me, groupId, threadId.slice(5), 'state', { state: 'done', requestId: randomUUID() }, 'human')
      } catch (error) {
        // Already ended there, or never his: only the 在跟 is left to end.
        if (![400, 403, 404, 409].includes(error?.statusCode)) throw error
      }
    }
    try {
      await groups.lineAck(me, groupId, { threadId, lineKey, claim: action }, 'human')
    } catch (error) {
      if (error?.code === 'GROUP_LINE_NOT_CLAIMED') throw appError('DUTY_NOT_FOLLOWING', 409)
      throw error
    }
    return { ok: true }
  }

  function captureNudge(poke, body) {
    return items?.capture({
      source: poke.sourceType, id: poke.id, from: poke.senderId, name: poke.senderName,
      to: poke.targetId, members: [poke.targetId], mentions: [poke.targetId], groupId: poke.groupId,
      groupName: poke.groupName, seq: poke.taskSeq, at: new Date(poke.createdAt),
      agent: 'nudge', nudge: true, body: `${poke.senderName}在催：${body}`,
    })
  }

  return { items, captureNudge, following, settleFollowing, availableFor, deliveryStatus, get, checkLead, request, start, stop, ...(items ? { dispatchStart, dispatchStop, dispatchEvents } : {}), settings, saveSettings, resetSettings, onDutyFor, goalClosed, tick }
}

// The header a duty's leader proves itself with: the key duty/start handed it.
export const DUTY_KEY_HEADER = 'x-dazi-duty-key'
// The header the session a dispatched item was routed to proves itself with: the key POST duty/items/:id/route handed out.
export const DUTY_ITEM_KEY_HEADER = 'x-dazi-duty-item-key'
const notInPerson = () => appError('PANEL_SIGN_IN_NEEDED', 403, null, { key: 'auth.inPerson.dutyAnswer' })

// The panel resolves attribution from the authenticated request. The Skill is the person's
// agent, and only an agent starts a duty. `owner(req)` is the person proven in person (the panel's own sign-in, not a
// session a personal token opened): only that one answers an item handed to them. Without it nobody does.
// `reader(req)`, the same for reading one item in full in the panel (GET duty/items/:id); `owner` when not given. In
// the Skill only the duty's leader reads one, with its key.
// The service gets the principal with this request's language (withRequestLocale), and a refusal is said in it; the
// code is the one the error carries, as it always was, and DUTY_ERROR for anything unexpected.
export function registerDutyRoutes(app, { base, principal, owner = null, reader = null, duty, requireSkillVersion = false, via = 'agent' }) {
  const route = (method, path, handler, who = principal) => app[method](base + path, async (req, res) => {
    res.set('Cache-Control', 'no-store')
    try {
      res.json(await handler(withRequestLocale(await who(req), req), req.body ?? {}, req))
    } catch (error) {
      res.status(error.statusCode || 500).json({
        ...errorBody(req, error, { fallback: 'DUTY_ERROR' }),
        code: error.statusCode ? error.code || 'DUTY_ERROR' : 'DUTY_ERROR',
      })
    }
  })
  route('get', '/duty', me => duty.get(me))
  const starting = action => (me, body, req) => {
    const version = req.get('X-Dazi-Skill')
    if ((requireSkillVersion || version !== undefined) && (!parseVersion(version, { loose: true }) || needsUpdate(version, '1.37.0'))) {
      throw appError('DUTY_SKILL_UPDATE_REQUIRED', 409)
    }
    return action(me, body)
  }
  route('post', '/duty/request', starting(duty.request))
  if (via === 'agent') {
    route('post', '/duty/start', starting(duty.start))
    route('post', '/duty/lead/check', (me, body, req) => duty.checkLead(me, body.dutyId, req.get(DUTY_KEY_HEADER)))
  }
  route('post', '/duty/stop', (me, body, req) => {
    const source = typeof via === 'function' ? via(req) : via
    return duty.stop(me, body, source === 'agent' ? 'agent' : 'owner', async () => {
      if (!owner) throw notInPerson()
      return owner(req)
    }, source === 'agent' ? req.get(DUTY_KEY_HEADER) ?? null : null)
  })
  if (duty.items) {
    const inPersonOnly = async () => { throw notInPerson() }
    if (owner && duty.following) {
      route('get', '/duty/following', me => duty.following(me), owner)
      route('post', '/duty/following', (me, body) => duty.settleFollowing(me, body), owner)
    }
    if (via !== 'agent') {
      route('post', '/duty/dispatch/start', (me, body) => duty.dispatchStart(me, body), owner || inPersonOnly)
      route('post', '/duty/dispatch/stop', me => duty.dispatchStop(me), owner || inPersonOnly)
      route('get', '/duty/dispatch/events', (me, _, req) => duty.dispatchEvents(me, req.query), owner || inPersonOnly)
      route('post', '/duty/items/:id/route', (me, body, req) => duty.items.route(me, req.params.id, body), owner || inPersonOnly)
    }
    // The desktop client asks through the command line, with the person's token, before it starts a session for an item.
    if (via === 'agent') {
      route('post', '/duty/items/:id/check', (me, _body, req) => duty.items.check(me, req.params.id, req.get(DUTY_ITEM_KEY_HEADER) || null))
    }
    route('get', '/duty/items', (me, _body, req) => duty.items.list(me, req.query))
    route('get', '/duty/items/:id', (me, _body, req) => duty.items.detail(me, req.params.id, via === 'agent'
      ? { lead: true, key: req.get(DUTY_KEY_HEADER) || null, itemKey: req.get(DUTY_ITEM_KEY_HEADER) || null, agent: req.query.agent, session: req.query.session }
      : {}), via === 'agent' ? principal : reader || owner || inPersonOnly)
    for (const action of via === 'agent' ? ['reply', 'escalate', 'decline', 'skip'] : ['answer']) {
      route('post', '/duty/items/:id/' + action,
        (me, body, req) => duty.items.act(me, req.params.id, action, body, { key: req.get(DUTY_KEY_HEADER) || null, itemKey: req.get(DUTY_ITEM_KEY_HEADER) || null }),
        action === 'answer' ? owner || inPersonOnly : principal)
    }
  }
  route('get', '/duty/settings', me => duty.settings(me))
  route('put', '/duty/settings', (me, body) => duty.saveSettings(me, body))
  route('post', '/duty/settings/reset', (me, body) => duty.resetSettings(me, body))
}

// Whether 值守 is open, as DAZI_DUTY_ENABLED says (read in server/application.mjs, declared in
// server/configuration.json): 'on' opens it to everyone, 'pilot' to the same people as the pilots of groups, goals and
// votes (the administrators and the user IDs in DAZI_PILOT_USERS, group-pilot.mjs isGroupPilot), 'off' to no one. 值守 is an experiment: left unset (or empty) it is 'off', wherever the server runs, and nobody has it
// until the deployment turns it on. The older spellings 'true' and 'false' read as 'on' and 'off'; anything else is
// read as 'off', and the log says so. A duty is a goal: with goals off (`goals`), it is off whatever is set. Answers
// 'on', 'pilot' or 'off'.
export function dutySwitch(value, { goals = true, log = line => console.warn(line) } = {}) {
  const said = String(value ?? '').trim().toLowerCase()
  let setting
  if (!said) setting = 'off'
  else if (said === 'on' || said === 'true') setting = 'on'
  else if (said === 'pilot') setting = 'pilot'
  else if (said === 'off' || said === 'false') setting = 'off'
  else {
    setting = 'off'
    log(`[duty] DAZI_DUTY_ENABLED=${JSON.stringify([...String(value)].slice(0, 40).join(''))} 认不出来（只认 on、pilot、off，旧写法 true、false），按 off 处理`)
  }
  return goals ? setting : 'off'
}
