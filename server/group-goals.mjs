import { sideLane } from './groups.mjs'
import { randomUUID } from 'node:crypto'
import { SYSTEM, systemName } from './system-identity.mjs'
import { appError, t } from './i18n/index.mjs'
import { readBody, readerLocale, say, systemEvent, words } from './system-events.mjs'
const laneOf = message => sideLane(message) ? { lane: 'side' } : (message.marks_json?.lane ? { lane: message.marks_json.lane } : {})

const AGENTS = new Set(['claude', 'codex', 'antigravity', 'dsh', 'workbuddy'])
const LEADS = new Set(['claude', 'codex'])
const ACTIVE_TASK = new Set(['unread', 'read', 'working'])
const live = value => value && Date.now() - +new Date(value) <= 90_000
const EVENT_GRACE_MS = 15 * 60_000
const OFFLINE_NOTICE_AFTER_MS = 5 * 60_000
const WORK_GRACE_MS = 30 * 60_000
// A seat that just acted is working rather than waiting. It becomes quiet only after this period without another action.
const WORK_QUIET_MS = WORK_GRACE_MS
// Rehand is checked when the command-line waiter renews its request, at most every 25 seconds.
const REHAND_AFTER_MS = 10 * 60_000
// A leader can be online in the seat table while the model has stopped responding. The person gets one direct notice
// after this quiet period, while the normal seat-offline event remains addressed to the leader.
const LEAD_NOTICE_AFTER_MS = 10 * 60_000
// A non-hanging request may scan several transactions, but it must yield a continuation marker instead of looping forever.
const MAX_ACTIVE_SCAN_TRANSACTIONS = 20
// A seat heartbeat is enough while waiting. A seat with work taken by goal-wait gets a bounded grace period.
const seatLive = seat => live(seat.seen_at)
const now = () => new Date()
// What a goal refuses (docs/i18n.md): the code clients act on, and under it, where a case has them, words of its own
// (goals.json). GOAL_INVALID with no words of its own is a request with fields that are not supported.
const failure = (code, statusCode, key, params) => appError(code, statusCode, params, key ? { key } : undefined)
const invalid = (key, params) => failure('GOAL_INVALID', 400, key, params)
const text = (value, max, required = false) => {
  if (typeof value !== 'string' || [...value.trim()].length > max || required && !value.trim()) throw invalid('goals.invalid.text')
  return value.trim()
}
const fields = (value, allowed) => {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key))) throw invalid()
}
const agentOf = value => {
  if (!AGENTS.has(value)) throw invalid('goals.invalid.agent')
  return value
}
const running = goal => goal?.state === 'running'
const expired = goal => running(goal) && +new Date(goal.expires_at) <= Date.now()
const active = state => ACTIVE_TASK.has(state)
const taskDue = state => !state.claimed_at || state.again_pending
const taskDeliverable = (state, peek) => taskDue(state) && (!peek || !state.announced_at)
// Phase one is one person's own agents. A seat waits unattended and may act at once, so only what its own person
// said wakes it. What others in the group write stays in the group, to be handled the attended way, until the
// second phase brings invitations, the level each person picks and the limits on agents asking agents.
const OTHERS_CAN_WAKE = true

// A goal that ran out of time keeps no summary of its own (expire): it is said to whoever reads it, in their language.
// One that expired before that keeps the words it was given then.
const summaryOf = (goal, locale) => goal.summary || (goal.state === 'expired' ? t(locale, 'goals.summary.expired') : goal.summary)
const goalView = (goal, seats = [], locale) => goal && ({
  id: goal.id, groupId: goal.group_id, title: goal.title, doneWhen: goal.done_when, state: goal.state,
  lead: { userId: goal.lead_user_id, name: goal.lead_user_name, agent: goal.lead_agent, session: goal.lead_session,
    online: Boolean(live(goal.lead_heartbeat) || seats.some(seat => seat.goal_id === goal.id && seat.state !== 'left' && seat.user_id === goal.lead_user_id &&
      seat.agent === goal.lead_agent && seat.session === goal.lead_session && seatLive(seat))) },
  plan: goal.plan, createdAt: goal.created_at, expiresAt: goal.expires_at, endedAt: goal.ended_at, summary: summaryOf(goal, locale),
  participants: [...seats.filter(seat => seat.goal_id === goal.id && seat.state !== 'left').reduce((map, seat) => {
    const previous = map.get(seat.user_id)
    if (!previous || previous.state === 'invited' && seat.state !== 'invited') map.set(seat.user_id, seat)
    return map
  }, new Map()).values()].map(seat => ({ userId: seat.user_id, name: seat.user_name, state: seat.state, level: seat.level, agent: seat.agent === 'pending' ? null : seat.agent })),
})

const goalStartMessage = (d, goal) => d.messages.find(message => message.request_id === `goal-start:${goal.id}`)
const taskBelongsGoal = (d, goal, message) => {
  const start = goalStartMessage(d, goal)
  if (!(start ? Number(message.seq) > Number(start.seq) : +new Date(message.created_at) > +new Date(goal.created_at))) return false
  return message.from_id === goal.lead_user_id || d.seats.some(seat => seat.goal_id === goal.id && seat.user_id === message.from_id && seat.state !== 'left' && seat.state !== 'invited')
}
const claimedOpen = (seat, d, goal) => d.states.some(state => {
  const message = d.messages.find(item => item.id === state.message_id)
  return message && taskBelongsGoal(d, goal, message) && state.user_id === seat.user_id && (state.agent || '') === seat.agent && active(state.state) && state.claimed_at
})
const graceLive = (seat, d, goal) => !seat.wake_failed && (
  Date.now() < +new Date(seat.event_grace_until || 0) ||
  (seat.grace_until && Date.now() < +new Date(seat.grace_until) && claimedOpen(seat, d, goal))
)

const offlineReason = seat => !seat.wake_failed && seat.event_grace_until ? 'quiet' : 'lost'

// A seat is one person's one kind of Agent. Messages, reports, faces and pats say only which Agent sent them, not from
// which conversation, so an older conversation of the same Agent that is still talking keeps the seat busy as well.
export function touchGoalSeat(d, userId, agent, at = new Date()) {
  if (!agent || agent === 'pending') return null
  const goal = d.goals?.find(item => item.state === 'running' && +new Date(item.expires_at) > +at)
  const seat = goal && d.seats?.find(item => item.goal_id === goal.id && item.user_id === userId && item.agent === agent && item.state === 'standby')
  if (!seat) return null
  seat.seen_at = at
  seat.waiting = false
  seat.wake_failed = false
  seat.event_grace_until = new Date(Math.max(+new Date(seat.event_grace_until || 0), +at + WORK_QUIET_MS))
  seat.offline_since = null
  return seat
}

// The goal a duty runs as (duty.mjs) is started under a request id that begins with this.
export const DUTY_GOAL_REQUEST_PREFIX = 'duty-goal:'
// A duty's group: made under a request id that begins with groups.mjs DUTY_GROUP_REQUEST_PREFIX ('duty:'; said here
// in full, groups.mjs imports this file). It holds one person, so nobody is invited into a goal there.
const dutyGroupOf = group => String(group?.origin_request_id ?? '').startsWith('new:duty:')
// Which agents may lead a goal, for what leads a duty to check against.
export { LEADS as GOAL_LEAD_AGENTS }
// Which agents may lead a duty's goal (duty.mjs DUTY_LEAD_AGENTS is this very list): any that can wait for what comes
// in and be woken for it as a leader (docs/design/goals.zh-CN.md §5). An ordinary goal's leader must stay free to be spoken
// to, so one that waits by holding its conversation (Antigravity's Stop hook) only takes a seat there; a duty's
// session is given to the duty alone, and holding it does no harm. Only a duty's goal ({ duty: true }) goes by it.
export const DUTY_LEADS = new Set(['claude', 'codex', 'antigravity', 'workbuddy'])
const leadsFor = duty => duty ? DUTY_LEADS : LEADS
// What a duty's leader is told of its own goal's ending, and of anything said in its duty's group (which holds only
// its person): in the duty's words (duty.json), with none of a goal's ways of answering.

// Since when a goal's leader has been gone, or null while it is there: the leader's seat (the lead person's seat of
// the lead agent) last heard from LEAD_NOTICE_AFTER_MS ago or longer, the same reading updateOffline goes by before it
// tells the person. Only a reading: it is given rows and writes nothing.
export function leadOfflineSince(goal, seats, at = Date.now()) {
  const seat = seats.find(item => item.goal_id === goal.id && item.user_id === goal.lead_user_id &&
    item.agent === goal.lead_agent && item.state !== 'left' && item.state !== 'invited')
  const seen = +new Date(seat?.seen_at || goal.lead_heartbeat || goal.created_at)
  return at - seen >= LEAD_NOTICE_AFTER_MS ? new Date(seen) : null
}

function seatView(seat, d, goal) {
  const open = d.states.filter(state => {
    const message = d.messages.find(item => item.id === state.message_id)
    return message && taskBelongsGoal(d, goal, message) && state.user_id === seat.user_id && (state.agent || '') === seat.agent && active(state.state)
  })
  const queued = open.filter(state => !state.claimed_at).length
  const working = open.some(state => state.claimed_at)
  const task = open.map(state => d.messages.find(message => message.id === state.message_id)).filter(Boolean).sort((a, b) => Number(a.seq) - Number(b.seq))[0]
  let state = 'standby'
  if (seat.state === 'invited') state = 'invited'
  else if (seat.state === 'left') state = 'left'
  else if (!seatLive(seat) && !graceLive(seat, d, goal)) state = 'offline'
  else if (working) state = 'busy'
  else if (!seat.wake_failed && Date.now() < +new Date(seat.event_grace_until || 0)) state = 'busy'
  return { goalId: seat.goal_id, userId: seat.user_id, name: seat.user_name, agent: seat.agent === 'pending' ? null : seat.agent, level: seat.level, state, ...(queued ? { queued } : {}), ...(task && state === 'busy' ? { doing: [...task.body].slice(0, 100).join('') } : {}), seenAt: seat.seen_at, ...(state === 'offline' ? { offlineSince: seat.offline_since || seat.seen_at, offlineReason: offlineReason(seat) } : {}) }
}

export function createGroupGoals({ groups, enabled = false, allowed = async () => true, draining = () => false, stepMs = 1500, maxActiveScanTransactions = MAX_ACTIVE_SCAN_TRANSACTIONS, notifyPersonal = null, isDutyGoal = goal => Boolean(goal?.request_id?.startsWith(DUTY_GOAL_REQUEST_PREFIX)), onGoalClosed = null, dutyItems = null }) {
  const available = () => Boolean(enabled && groups)
  // allowed: who goals are open to while a few people try them out. For everyone else they read as switched off:
  // every call answers 尚未开放, and the capability list says they are not there.
  const availableFor = async me => available() && me?.kind === 'user' && Boolean(await allowed(me))
  const unavailable = () => appError('GOAL_UNAVAILABLE', 503)
  // Only the expiry sweep comes without a person.
  const tx = async (me, gid, fn) => {
    if (me === null ? !available() : !await availableFor(me)) throw unavailable()
    let closed
    const result = await groups.goalTransaction(me, gid, ctx => {
      ctx.goalClosed = goal => { closed = goal }
      // What this transaction records is kept in the words of whoever asked (system-events.mjs); the expiry sweep,
      // which nobody asked for, keeps the default's.
      ctx.locale = readerLocale(me)
      return fn(ctx)
    })
    // A duty closes under its item lock. Wait for the group to commit and release its lock first.
    if (closed) await closedHook(closed)
    return result
  }
  const current = d => d.goals.find(goal => running(goal))
  // A goal is started later than any goal before it in its group (start), so the latest is the one made last; of two
  // made in the same millisecond before that held, the one loaded later.
  const latest = d => d.goals.map((goal, at) => ({ goal, at }))
    .sort((a, b) => +new Date(b.goal.created_at) - +new Date(a.goal.created_at) || b.at - a.at)[0]?.goal
  const emptyGoalSpeech = goal => ({ goalId: goal.id, epoch: 0, threads: {}, blocked: [], quotaNotices: {} })
  // What a seat's agent is told to do with what came in (`how`) is said in its owner's language: one template per
  // language in goals.json (goals.how.*), the same commands, options, permissions and order in both. `locale` is the
  // language of the agent that asked (goals.wait is always asked for: readerLocale(me)).
  const levelText = (locale, level, { goal, seat, message } = {}) => {
    if (level !== 'ask') return t(locale, 'goals.how.levelAct')
    // 名字只当文字说；命令里点人用编号，名字带空格、引号或重名都不会把命令弄坏。
    const plain = value => String(value).replace(/["`$\\]/g, '')
    const who = plain(seat?.user_name || t(locale, 'goals.how.self')), whoNote = plain(seat?.user_name || t(locale, 'goals.how.selfNote'))
    const at = /^[\w.@-]+$/.test(seat?.user_id || '') ? seat.user_id : `"${who}"`
    const ask = goal ? t(locale, 'goals.how.askGroup', { group: goal.group_id, at }) : t(locale, 'goals.how.askHere', { at })
    const hold = message?.kind === 'task' ? t(locale, 'goals.how.holdTask', { id: message.id, who: whoNote }) : ''
    return t(locale, 'goals.how.levelAsk', { who, ask, hold })
  }
  // Two whole instructions one after the other (in English with a space between them, in Chinese without).
  const then = (locale, first, next) => t(locale, 'goals.how.then', { first, next })
  const withColleagueRule = (locale, text) => t(locale, 'goals.how.ruled', { text, rule: t(locale, 'goals.how.colleagueRule'), limits: t(locale, 'goals.how.limits') })
  const fromOf = (locale, message) => message.from_name || t(locale, 'goals.how.member')
  // On a duty's own goal its leader goes by the duty's rules, never a goal's: nothing about group-send, group-reply
  // or reporting back. The duty's items come with their own (duty-items.mjs).
  const closedHow = (goal, locale) => t(locale, isDutyGoal(goal) ? 'duty.how.goalClosed' : 'goals.how.closed')
  const taskHow = (locale, goal, seat, message) => then(locale,
    withColleagueRule(locale, t(locale, seat?.handoff_pending ? 'goals.how.taskHandedOff' : 'goals.how.task', { title: goal.title, from: fromOf(locale, message), agent: message.from_agent || 'Agent', level: levelText(locale, seat?.level, { goal, seat, message }) })),
    t(locale, 'goals.how.taskReply', { id: message.id }))
  // A task this seat took ten minutes ago or more and has not finished, handed to it again.
  const againHow = (locale, goal, seat, message) => then(locale, t(locale, 'goals.how.again'), taskHow(locale, goal, seat, message))
  const reportHow = (locale, goal, message) => then(locale,
    withColleagueRule(locale, t(locale, 'goals.how.report', { from: fromOf(locale, message), agent: message.from_agent || 'Agent' })),
    t(locale, 'goals.how.reportCheck', { group: goal.group_id, agent: message.from_agent || 'codex', id: message.id }))
  const actor = me => ({ id: me.id, name: me.name, kind: 'user' })
  // What the goal says in its group is kept as an event (system-events.mjs, goals.event.*: its words begin 【目标】 /
  // [Goal]), put into words for each reader; the body is its words in the language of whoever caused it (ctx.locale).
  const appendEvent = (ctx, me, event, type = 'seat', goalWhat = type, requestId, mentions = [], extraMarks = {}) => {
    const message = ctx.append(actor(me), { kind: 'message', body: say(ctx.locale, event.type, event.params), request_id: requestId || `goal-event:${randomUUID()}`, marks_json: { goalEvent: type, goalWhat, ...extraMarks, event }, mentions_json: mentions.map(item => ({ id: item.id, name: item.name })), attachments_json: [] })
    for (const person of mentions) {
      if (ctx.access?.members?.some(member => member.id === person.id)) ctx.notify?.(message, person.id, 'mention')
    }
    return message
  }
  // A duty's goal that ended, however it ended: the duty follows it. No other goal is said to anyone, and a hook that
  // fails does not undo the ending.
  const closedHook = async goal => {
    if (!onGoalClosed || !isDutyGoal(goal)) return
    try {
      await onGoalClosed({ id: goal.id, groupId: goal.group_id, state: goal.state, requestId: goal.request_id })
    } catch (error) {
      console.error('[group-goals] duty close hook failed', error?.code || error?.message)
    }
  }
  // A word from Dazi to the goal's lead alone: an event, which notifyPersonal puts into the lead's own language.
  const directNotice = async (goal, event, requestId) => {
    if (!notifyPersonal) return false
    try {
      const listed = await groups.list({ kind: 'user', id: goal.lead_user_id, name: goal.lead_user_name }, { all: true })
      if (!listed.groups.some(group => group.id === goal.group_id)) return false
    } catch {
      return false
    }
    await notifyPersonal({ id: goal.lead_user_id, name: goal.lead_user_name }, event, requestId)
    return true
  }
  const leadActionSince = async (ctx, goal, at, exceptMessageId) => {
    if (ctx.d.hasLeadAction) return ctx.d.hasLeadAction(goal.lead_user_id, at, exceptMessageId)
    return ctx.d.messages.some(message =>
      message.id !== exceptMessageId && message.from_id === goal.lead_user_id && !message.marks_json?.goalEvent &&
      +new Date(message.created_at) > at)
  }
  const hasLeadHandledMessage = (ctx, goal, message) => {
    const seq = Number(message.seq || 0)
    const leadActorMessage = item => !item.recalled_at && item.from_id === goal.lead_user_id && !item.marks_json?.goalEvent &&
      (!item.from_agent || item.from_agent === goal.lead_agent)
    return ctx.d.messages.some(item =>
      item.id !== message.id && leadActorMessage(item) && Number(item.seq || 0) > seq && item.reply_to_id === message.id)
  }
  const leadPendingAttention = async (ctx, goal) => {
    await ctx.d.load({ request: { from: goal.lead_user_id, id: `goal-start:${goal.id}` } })
    let latestAt = 0
    for (const state of ctx.d.states) {
      if (state.user_id !== goal.lead_user_id || (state.agent || '') !== goal.lead_agent || !active(state.state)) continue
      const message = ctx.d.messages.find(item => item.id === state.message_id)
      if (message && !message.recalled_at && taskBelongsGoal(ctx.d, goal, message)) {
        latestAt = Math.max(latestAt, +new Date(message.created_at), +new Date(state.updated_at || 0))
      }
    }

    const start = goalStartMessage(ctx.d, goal)
    const startSeq = start ? Number(start.seq) : 0
    const scanned = []
    let before
    while (true) {
      const loaded = await ctx.d.load({ page: { ...(before !== undefined ? { before } : {}), limit: 100 } })
      const page = loaded?.page || []
      if (!page.length) break
      scanned.push(...page)
      const oldestSeq = Number(page[0].seq || 0)
      if (!loaded?.more || (startSeq && oldestSeq <= startSeq) || (before !== undefined && oldestSeq >= before)) break
      before = oldestSeq
    }

    const missingParentIds = [...new Set(scanned.map(message => message.reply_to_id).filter(id => id && !ctx.d.messages.some(item => item.id === id)))]
    if (missingParentIds.length) await ctx.d.load({ ids: missingParentIds })

    const afterStart = message => start ? Number(message.seq) > Number(start.seq) : +new Date(message.created_at) > +new Date(goal.created_at)
    const byId = new Map(ctx.d.messages.map(item => [item.id, item]))
    const participants = new Set(ctx.d.seats.filter(item => item.goal_id === goal.id && item.state !== 'left' && item.state !== 'invited').map(item => item.user_id))
    participants.add(goal.lead_user_id)
    const isLeadActor = (userId, agent) => userId === goal.lead_user_id && (agent || '') === goal.lead_agent

    for (const message of scanned) {
      if (message.recalled_at || message.marks_json?.goalEvent) continue
      if (message.from_id === SYSTEM.id || /^(?:app|bot):/.test(message.from_id)) continue
      if (!afterStart(message) || isLeadActor(message.from_id, message.from_agent)) continue
      const canWake = participants.has(message.from_id) || !message.from_agent
      if (!canWake) continue

      const parent = message.reply_to_id && byId.get(message.reply_to_id)
      const isReportForGoal = participants.has(message.from_id) && message.kind === 'report' && parent && taskBelongsGoal(ctx.d, goal, parent)
      const isReplyToLead = parent && !parent.marks_json?.goalEvent && isLeadActor(parent.from_id, parent.from_agent) && afterStart(parent)
      const isDirectLeadAgentMention = message.mentions_json?.some(item =>
        item.id === goal.lead_user_id && Array.isArray(item.agents) && item.agents.includes(goal.lead_agent))

      if (!isReportForGoal && !isReplyToLead && !isDirectLeadAgentMention) continue
      if (hasLeadHandledMessage(ctx, goal, message)) continue
      latestAt = Math.max(latestAt, +new Date(message.created_at))
    }
    return latestAt || null
  }
  const updateOffline = async (ctx, goal) => {
    let changed = false
    // Someone only invited has not joined: there is nothing of theirs to go offline.
    for (const seat of ctx.d.seats.filter(row => row.goal_id === goal?.id && row.state !== 'left' && row.state !== 'invited')) {
      const leaderSeat = seat.user_id === goal.lead_user_id && seat.agent === goal.lead_agent
      if (!isDutyGoal(goal) && leaderSeat && !seatLive(seat) && Date.now() - +new Date(seat.seen_at) >= LEAD_NOTICE_AFTER_MS) {
        const pendingAt = await leadPendingAttention(ctx, goal)
        const alreadyNotified = seat.lead_offline_notice_at && pendingAt <= +new Date(seat.lead_offline_notice_at)
        if (pendingAt && !alreadyNotified) {
          // The time as it was always written here (2026/11/30 10:05:00, Beijing time): digits, the same in either language.
          const notice = seat.seen_at
            ? systemEvent('goals.event.leadQuiet', { title: goal.title, since: new Date(seat.seen_at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) })
            : systemEvent('goals.event.leadQuietNow', { title: goal.title })
          if (await directNotice(goal, notice, `goal-lead-offline:${goal.id}:${+new Date(seat.seen_at)}:${pendingAt}`)) {
            seat.lead_offline_notice_at = new Date(pendingAt)
            changed = true
          }
        }
      }
      if (Date.now() - +new Date(seat.seen_at) < OFFLINE_NOTICE_AFTER_MS || graceLive(seat, ctx.d, goal)) continue
      const notified = seat.last_offline_notice_at && +new Date(seat.last_offline_notice_at) >= +new Date(seat.seen_at)
      if (!notified) {
        const reason = offlineReason(seat)
        const minutes = Math.max(1, Math.round((Date.now() - +new Date(seat.seen_at)) / 60_000))
        seat.offline_since ||= now()
        seat.last_offline_notice_at = now()
        const event = reason === 'quiet'
          ? systemEvent('goals.event.quiet', { name: seat.user_name, agent: seat.agent, count: minutes })
          : systemEvent(seat.wake_failed ? 'goals.event.offlineUnwoken' : 'goals.event.offline', { name: seat.user_name, agent: seat.agent })
        appendEvent(ctx, { id: goal.lead_user_id, name: goal.lead_user_name }, event, 'seat', 'offline', `goal-offline:${goal.id}:${seat.user_id}:${seat.agent}:${+new Date(seat.seen_at)}`, [], { goalSeat: { userId: seat.user_id, agent: seat.agent }, offlineReason: reason })
        changed = true
      }
    }
    return changed
  }
  const notifyStaleLead = async (ctx, goal) => {
    if (isDutyGoal(goal)) return false
    const seat = ctx.d.seats.find(item => item.goal_id === goal.id && item.user_id === goal.lead_user_id && item.agent === goal.lead_agent && item.state !== 'left')
    if (!seat) return false
    const states = ctx.d.states.filter(state => state.user_id === goal.lead_user_id && (state.agent || '') === goal.lead_agent && active(state.state) && state.claimed_at)
      .map(state => ({ state, message: ctx.d.messages.find(item => item.id === state.message_id) }))
      .filter(item => item.message && taskBelongsGoal(ctx.d, goal, item.message))
    if (!states.length) return false
    const oldest = states.sort((a, b) => +new Date(a.state.claimed_at) - +new Date(b.state.claimed_at))[0]
    const claimedAt = +new Date(oldest.state.claimed_at)
    if (Date.now() - claimedAt < LEAD_NOTICE_AFTER_MS || await leadActionSince(ctx, goal, claimedAt, oldest.message.id)) return false
    if (seat.lead_stale_notice_at && +new Date(seat.lead_stale_notice_at) >= claimedAt) return false
    if (!await directNotice(goal, systemEvent('goals.event.leadStale', { title: goal.title, count: states.length }), `goal-lead-stale:${goal.id}:${claimedAt}`)) return false
    seat.lead_stale_notice_at = now()
    return true
  }
  const expiringSoon = goal => running(goal) && +new Date(goal.expires_at) - Date.now() <= 3600_000
  async function expiryNotice(ctx, goal) {
    if (isDutyGoal(goal)) return false
    if (!expiringSoon(goal)) return false
    const request = `goal-expiring:${goal.id}:${goal.lead_user_id}`
    await ctx.d.load({ request: { from: goal.lead_user_id, id: request } })
    if (ctx.d.messages.some(message => message.request_id === request)) return false
    appendEvent(ctx, { id: goal.lead_user_id, name: goal.lead_user_name }, systemEvent('goals.event.expiring', { title: goal.title }), 'seat', 'expiring', request)
    return true
  }
  async function expire(ctx, goal = current(ctx.d)) {
    if (!goal || !expired(goal)) return false
    await clearInvites(ctx, goal)
    // No summary of its own: that it ran out of time is said to each reader in their language (goalView).
    goal.state = 'expired'; goal.ended_at = now(); goal.summary = ''
    for (const seat of ctx.d.seats.filter(row => row.goal_id === goal.id)) seat.state = 'left'
    appendEvent(ctx, { id: goal.lead_user_id, name: goal.lead_user_name }, systemEvent('goals.event.expired', { title: goal.title }), 'closed', 'expired', `goal-expired:${goal.id}`)
    ctx.settle(); ctx.changed(); ctx.goalClosed(goal); return true
  }
  async function clearInvites(ctx, goal, userId) {
    await ctx.d.load({ allNotices: true })
    const invitationIds = new Set(ctx.d.messages
      .filter(message => message.marks_json?.goalWhat === 'invite' && message.request_id?.startsWith(`goal-invite:${goal.id}:`))
      .map(message => message.id))
    for (const notice of ctx.d.notices) {
      if (invitationIds.has(notice.message_id) && (userId === undefined || notice.user_id === userId)) notice.read_at = now()
    }
  }
  // What a message says and who said it, as the agent reading it is handed it: what Dazi recorded (an event) in the
  // reader's language, a record from before as it was, and Dazi's own name in the reader's language.
  const textOf = (locale, message) => readBody(locale, message.marks_json?.event, message.body)
  const nameOf = (locale, message) => message.from_id === SYSTEM.id ? systemName(locale) : message.from_name
  const eventFor = (ctx, goal, me, agent, session, cursor, page, peek = false, fresh = false) => {
    const locale = readerLocale(me)
    const seats = ctx.d.seats.filter(seat => seat.goal_id === goal.id && seat.state !== 'left')
    const seat = seats.find(item => item.user_id === me.id && item.agent === agent)
    const isLead = goal.lead_user_id === me.id && goal.lead_agent === agent && goal.lead_session === session
    const leadSeatSame = isLead && seat?.session === session
    if (!isLead && !seat) throw failure('GOAL_SEAT_NOT_FOUND', 404)
    if (seat && !isLead && seat.session !== session) return { events: [], replaced: true, cursor }
    const online = seats.filter(item => item.user_id === me.id && item.state !== 'left' && seatLive(item)).sort((a, b) => +new Date(b.seen_at) - +new Date(a.seen_at) || Number(b.joined_seq || 0) - Number(a.joined_seq || 0))[0]
    const events = []
    // What a transaction has loaded is in the order it was loaded, not the order it was said.
    const messages = (page ?? []).filter(message => Number(message.seq) > cursor && !message.recalled_at).sort((a, b) => Number(a.seq) - Number(b.seq))
    for (const message of messages) {
      const goalWhat = message.marks_json?.goalWhat
      const ownAgentMessage = message.from_id === me.id && (message.from_agent || '') === agent
      if (ownAgentMessage && !goalWhat) continue
      if (!goalWhat && !OTHERS_CAN_WAKE && message.from_id !== goal.lead_user_id) continue
      const parent = message.reply_to_id && ctx.d.messages.find(item => item.id === message.reply_to_id)
      const senderParticipant = message.from_id === goal.lead_user_id || seats.some(item => item.user_id === message.from_id && item.state === 'standby')
      // 群里任何人本人说话都能叫醒席位；Agent 只有目标参与者的能叫，搭子系统身份发的通知不叫。
      const canWake = senderParticipant || !message.from_agent && message.from_id !== SYSTEM.id && !/^(?:app|bot):/.test(message.from_id)
      const reportForGoal = message.kind === 'report' && parent && taskBelongsGoal(ctx.d, goal, parent)
      const answerToSeat = canWake && !isLead && parent?.from_id === me.id && (parent.from_agent || '') === agent
      const answerToLead = canWake && isLead && parent?.from_id === me.id && (parent.from_agent || '') === agent
      // A task handed to this seat is only ever a task, never a mention (a mention comes without --done and would
      // leave it open). Already looked at by a watcher, it is not said again to the same watcher; a watcher that has
      // just started (fresh: the one before it may have died right after looking) is told again. A session that took
      // the seat over gets it again through handOver.
      const myTask = message.kind === 'task' && ctx.d.states.find(state => state.message_id === message.id && state.user_id === me.id && (state.agent || '') === agent && active(state.state))
      const mentioned = (message.marks_json?.all ? senderParticipant : canWake) && !myTask && message.mentions_json?.some(item => item.id === me.id && (item.agents?.length ? item.agents.includes(agent) : message.from_id !== me.id))
      const assigned = senderParticipant && (message.kind === 'task' ? Boolean(myTask && taskDeliverable(myTask, peek && !fresh)) : ctx.d.states.some(state => state.message_id === message.id && state.user_id === me.id && (state.agent || '') === agent && active(state.state)))
      const unassigned = senderParticipant && !isLead && online?.agent === agent && ctx.d.states.some(state => state.message_id === message.id && state.user_id === me.id && !(state.agent || '') && active(state.state))
      const systemRelevant = Boolean(goalWhat) && (goalWhat === 'closed' || goalWhat === 'expired' || isLead)
      const relevant = systemRelevant || isLead && (senderParticipant && reportForGoal && !ownAgentMessage || answerToLead || mentioned || leadSeatSame && (assigned || answerToSeat)) || !isLead && (assigned || unassigned || answerToSeat || mentioned)
      const systemMessage = message.from_id === 'dazi' || message.marks_json?.goalEvent || message.marks_json?.dissolved
      const ordinaryLeadMessage = isLead && !relevant && message.kind === 'message' && !goalWhat && !systemMessage && !ownAgentMessage
      if (!relevant && !ordinaryLeadMessage) continue
      // A task handed to this seat is a task even when the sender also named the person (--at does both): read as a
      // mention it would come with "reply with group-send", and the task would stay open until it was handed again.
      const taskForMe = message.kind === 'task' && assigned && (!isLead || leadSeatSame)
      const type = ordinaryLeadMessage ? 'message' : goalWhat === 'closed' || goalWhat === 'expired' ? 'closed' : goalWhat ? 'seat' : (message.kind === 'report' ? 'report' : taskForMe ? 'task' : answerToSeat || answerToLead ? 'answer' : mentioned ? 'mention' : 'task')
      const taskState = type === 'task' && ctx.d.states.find(state => state.message_id === message.id && state.user_id === me.id && (state.agent || '') === agent && active(state.state))
      const again = Boolean(taskState?.again_pending)
      let messageHow
      const where = { group: goal.group_id }
      if (goalWhat === 'offline') messageHow = t(locale, message.marks_json?.offlineReason === 'quiet' ? 'goals.how.seatQuiet' : 'goals.how.seatOffline', where)
      else if (goalWhat === 'expiring') messageHow = t(locale, 'goals.how.expiring', where)
      else if (goalWhat === 'expired' || goalWhat === 'closed') messageHow = closedHow(goal, locale)
       else if (goalWhat === 'rehand') messageHow = t(locale, 'goals.how.rehand', where)
       else if (goalWhat) messageHow = t(locale, 'goals.how.seatChanged')
      else if (type === 'report') messageHow = reportHow(locale, goal, message)
      else if (type === 'mention' || type === 'answer') {
        const said = { from: fromOf(locale, message), group: goal.group_id, id: message.id }
        messageHow = isLead
          ? withColleagueRule(locale, t(locale, mentioned ? 'goals.how.mentionLead' : 'goals.how.answerLead', said))
          : withColleagueRule(locale, t(locale, mentioned ? 'goals.how.mentionSeat' : 'goals.how.answerSeat', { ...said, title: goal.title, level: levelText(locale, seat?.level, { goal, seat, message }) }))
      } else if (type === 'message') {
        messageHow = withColleagueRule(locale, t(locale, 'goals.how.leadMessage', { from: fromOf(locale, message), group: goal.group_id, id: message.id }))
      } else {
        messageHow = (again ? againHow : taskHow)(locale, goal, { ...seat, handoff_pending: taskState?.handoff_pending }, message)
      }
      // Whatever is said in a duty's own group is no colleague's matter: none of the goal's ways of answering it.
      if (!goalWhat && isDutyGoal(goal)) messageHow = t(locale, 'duty.how.groupMessage')
      events.push({
        type,
        ...(again ? { again: true } : {}),
        messageId: message.id,
        seq: Number(message.seq),
        from: { id: message.from_id, name: nameOf(locale, message), ...(message.from_agent ? { agent: message.from_agent } : {}) },
        text: textOf(locale, message),
        how: messageHow,
        // 分道（见 groups.mjs routeMessage）：side 是 AI 之间的来回，人在主窗口看不到；老消息没有这一项。
        ...laneOf(message),
        ...(type === 'message' && message.reply_to_id ? { replyTo: message.reply_to_id } : {}),
        ...(type === 'message' && Array.isArray(message.mentions_json) ? { mentions: message.mentions_json.map(item => ({ id: item.id, name: item.name })) } : {}),
      })
    }
    return { events, cursor: Math.max(cursor, ...messages.map(message => Number(message.seq))), role: isLead ? 'lead' : 'seat' }
  }
  async function read(me, gid, seatSession) {
    return tx(me, gid, async ctx => {
      let goal = current(ctx.d) || latest(ctx.d)
      if (goal) await expire(ctx, goal)
      if (goal && running(goal)) {
        await updateOffline(ctx, goal)
        await notifyStaleLead(ctx, goal)
      }
      goal = current(ctx.d) || latest(ctx.d)
      if (!goal) return { goal: null }
      const speechForSeat = await ctx.loadSeatSpeech(goal)
      await ctx.d.load({ page: { limit: 200, tasksOnly: true } })
      const open = new Set(ctx.d.states.filter(state => active(state.state)).map(state => state.message_id))
      const participant = message => message.from_id === goal.lead_user_id || ctx.d.seats.some(seat => seat.goal_id === goal.id && seat.user_id === message.from_id && seat.state === 'standby')
      const meta = typeof ctx.d.group.meta_json === 'string' ? JSON.parse(ctx.d.group.meta_json || '{}') : ctx.d.group.meta_json || {}
      const speechMeta = meta.goalSpeech?.goalId === goal.id ? {
        goalId: goal.id,
        epoch: Number(meta.goalSpeech.epoch || 0),
        threads: meta.goalSpeech.threads || {},
        blocked: meta.goalSpeech.blocked || [],
        quotaNotices: meta.goalSpeech.quotaNotices || {},
      } : emptyGoalSpeech(goal)
      if (meta.goalSpeech?.goalId !== goal.id || Object.prototype.hasOwnProperty.call(meta.goalSpeech || {}, 'notices')) {
        ctx.d.group.meta_json = { ...meta, goalSpeech: speechMeta }
        ctx.changed()
      }
      const blocked = (speechMeta.blocked || []).filter(item => Date.now() - Number(item.at) < 60 * 60_000)
      const activity = ctx.d.seats.filter(seat => seat.goal_id === goal.id && seat.state !== 'left').map(seat => ({
        userId: seat.user_id, agent: seat.agent === 'pending' ? null : seat.agent,
        speechCount: speechForSeat(seat.user_id, seat.agent).count,
        blockedCount: blocked.filter(item => item.goalId === goal.id && item.userId === seat.user_id && item.agent === seat.agent).length,
      }))
      const ownership = seatSession ? { ownsCodexSeat: running(goal) && ctx.d.seats.some(seat =>
        seat.goal_id === goal.id && seat.user_id === me.id && seat.agent === 'codex' &&
        seat.state === 'standby' && seat.session === seatSession) } : {}
      return { ...ownership, goal: goalView(goal, ctx.d.seats, readerLocale(me)), seats: ctx.d.seats.filter(seat => seat.goal_id === goal.id).map(seat => ({ ...seatView(seat, ctx.d, goal), waiting: Boolean(seat.waiting && seatLive(seat)) })), openTasks: ctx.d.messages.filter(message => message.kind === 'task' && !message.recalled_at && open.has(message.id) && participant(message) && taskBelongsGoal(ctx.d, goal, message)).map(message => ctx.view(message)), activity }
    })
  }
  function goalHours(value) {
    const hours = Number(value)
    if (!Number.isInteger(hours) || hours < 1 || hours > 168) throw invalid('goals.invalid.hours')
    return hours
  }
  // Read-only in this group, or the group archived; and what only the goal's lead may do.
  const readOnly = () => failure('GOAL_FORBIDDEN', 403)
  const notLead = () => failure('GOAL_FORBIDDEN', 403, 'goals.forbidden.notLead')
  const leadAgent = () => invalid('goals.invalid.leadAgent')
  // Someone named to be invited: in the group, able to write there and let into goals; then the invitation, said in
  // the group and naming them.
  const invitee = async (ctx, name) => {
    const person = ctx.access.members.find(item => item.id === name || item.name === name)
    if (!person) throw invalid('goals.invalid.inviteeMissing', { name })
    if (person.role === 'viewer') throw failure('GOAL_FORBIDDEN', 403, 'goals.forbidden.inviteeViewer', { name: person.name })
    if (!await allowed({ kind: 'user', id: person.id, name: person.name })) throw failure('GOAL_FORBIDDEN', 403, 'goals.forbidden.inviteeUnavailable', { name: person.name })
    return person
  }
  const invitation = (me, person, goal) => systemEvent('goals.event.invited', { by: me.name, name: person.name, title: goal.title, doneWhen: goal.done_when || words('goals.doneWhen.lead') })
  // A request id that starts as a duty's goal does is the duty's own (duty.mjs): nobody else may start a goal under
  // one, or an ordinary goal would pass for a duty's and lose its notices.
  const refuseDutyRequest = input => {
    if (typeof input?.requestId === 'string' && input.requestId.startsWith(DUTY_GOAL_REQUEST_PREFIX)) {
      throw invalid('goals.invalid.requestId', { prefix: DUTY_GOAL_REQUEST_PREFIX })
    }
  }
  // { duty: true } only from duty.mjs, which starts a duty's goal under the duty's own request id.
  async function start(me, gid, input, { duty = false } = {}) {
    if (!await availableFor(me)) throw unavailable()
    fields(input, ['title', 'doneWhen', 'hours', 'agent', 'session', 'requestId', 'invite'])
    if (!duty) refuseDutyRequest(input)
    const agent = agentOf(input.agent); if (!leadsFor(duty).has(agent)) throw leadAgent()
    const session = text(input.session, 255, true); const hours = goalHours(input.hours === undefined ? 24 : input.hours)
    return tx(me, gid, async ctx => {
      if (!ctx.access.canPost) throw readOnly()
      if (input.invite?.length && dutyGroupOf(ctx.d.group)) throw invalid('goals.invalid.dutyInvite')
      const old = current(ctx.d)
      // The same request again gets the place its first try got: where the goal began, whoever leads it by now.
      const cursorFor = async goal => {
        const request = `goal-start:${goal.id}`
        await ctx.d.load({ request: { from: goal.lead_user_id, id: request } })
        const began = ctx.d.messages.find(message => message.request_id === request)
        return Number(began?.seq ?? ctx.d.seats.find(seat => seat.goal_id === goal.id && seat.user_id === me.id && seat.agent === goal.lead_agent)?.joined_seq ?? ctx.d.group.last_seq)
      }
      if (old) { if (input.requestId && old.request_id === input.requestId) return { goal: goalView(old, ctx.d.seats), cursor: await cursorFor(old) }; throw failure('GOAL_ACTIVE', 409) }
      const request = text(input.requestId || randomUUID(), 128, true); const found = ctx.d.goals.find(goal => goal.request_id === request)
      if (found) return { goal: goalView(found, ctx.d.seats), cursor: await cursorFor(found) }
      // Made after the group's latest goal even within one millisecond (a goal stopped and another started at once):
      // which goal is the group's latest is told by when it was made.
      const before = latest(ctx.d)
      const made = new Date(Math.max(Date.now(), before ? +new Date(before.created_at) + 1 : 0))
      const goal = { id: randomUUID(), group_id: gid, title: text(input.title, 240, true), done_when: text(input.doneWhen || '', 2000), state: 'running', lead_user_id: me.id, lead_user_name: me.name, lead_agent: agent, lead_session: session, lead_heartbeat: now(), plan: '', created_at: made, expires_at: new Date(Date.now() + hours * 3600000), ended_at: null, summary: '', request_id: request }
      ctx.d.goals.push(goal); ctx.d.group.settled_at = null
      const message = appendEvent(ctx, me, systemEvent('goals.event.started', { title: goal.title }), 'seat', 'start', `goal-start:${goal.id}`)
      ctx.d.seats.push({ goal_id: goal.id, user_id: me.id, agent, user_name: me.name, session, level: 'act', state: 'standby', joined_seq: message.seq, seen_at: now(), grace_until: null, event_grace_until: null, wake_failed: false, last_offline_notice_at: null, lead_offline_notice_at: null, lead_stale_notice_at: null, waiting: false, invited_by: null, invited_at: null, offline_since: null })
      const names = Array.isArray(input.invite) ? input.invite : String(input.invite || '').split(',').map(item => item.trim()).filter(Boolean)
      for (const name of [...new Set(names)]) {
        const person = await invitee(ctx, name)
        if (ctx.d.seats.some(item => item.goal_id === goal.id && item.user_id === person.id && item.state !== 'left')) continue
        const invite = appendEvent(ctx, me, invitation(me, person, goal), 'invite', 'invite', `goal-invite:${goal.id}:${person.id}:${ctx.d.group.last_seq + 1}`, [person])
        ctx.d.seats.push({ goal_id: goal.id, user_id: person.id, agent: 'pending', user_name: person.name, session: '', level: 'ask', state: 'invited', joined_seq: invite.seq, seen_at: now(), grace_until: null, event_grace_until: null, wake_failed: false, last_offline_notice_at: null, lead_offline_notice_at: null, lead_stale_notice_at: null, waiting: false, invited_by: me.id, invited_at: now(), offline_since: null })
      }
      ctx.settle(); ctx.changed(); return { goal: goalView(goal, ctx.d.seats), cursor: Number(message.seq) }
    })
  }
  async function startSelf(me, input) {
    if (!await availableFor(me)) throw unavailable()
    fields(input, ['title', 'doneWhen', 'hours', 'agent', 'session', 'requestId', 'invite'])
    refuseDutyRequest(input)
    const agent = agentOf(input.agent); if (!LEADS.has(agent)) throw leadAgent()
    const title = text(input.title, 240, true); const groupsNow = await groups.list(me, { all: true })
    const own = groupsNow.groups.find(group => group.kind === 'topic' && group.memberCount === 1 && group.createdBy?.id === me.id && !group.settled && !group.archived)
    const singleCount = groupsNow.groups.filter(group => group.kind === 'topic' && group.memberCount === 1 && group.createdBy?.id === me.id).length
    const group = own || (await groups.create(me, { name: [...title].slice(0, 80).join(''), purpose: title, memberIds: [], requestId: `self-goal:${me.id}:${singleCount}` })).group
    return { ...(await start(me, group.id, input)), group }
  }
  async function handOver(ctx, goal, me, agent) {
    await ctx.d.load({ request: { from: goal.lead_user_id, id: `goal-start:${goal.id}` } })
    for (const state of ctx.d.states) {
      const message = ctx.d.messages.find(item => item.id === state.message_id)
      if (message && state.user_id === me.id && (state.agent || '') === agent && active(state.state) && taskBelongsGoal(ctx.d, goal, message)) {
        state.handoff_pending = Boolean(state.handoff_pending || state.claimed_at)
        state.claimed_at = null
        state.announced_at = null
        state.again_pending = false
        state.rehand_count = 0
      }
    }
  }
  function bindPendingTasks(ctx, goal, me, agent) {
    for (const state of ctx.d.states) {
      const message = ctx.d.messages.find(item => item.id === state.message_id)
      if (message && state.user_id === me.id && (state.agent || '') === 'pending' && active(state.state) && taskBelongsGoal(ctx.d, goal, message)) {
        if (ctx.renameStateAgent) ctx.renameStateAgent(state, agent)
        else state.agent = agent
      }
    }
  }
  async function join(me, gid, input) {
    fields(input, ['agent', 'session', 'level', 'takeOver']); const agent = agentOf(input.agent); const session = text(input.session, 255, true)
    return tx(me, gid, async ctx => {
      if (!ctx.access.canPost) throw readOnly()
      const goal = current(ctx.d); if (!goal) throw failure('GOAL_NOT_FOUND', 404)
      // A duty's goal has its leader and nobody else; taking its seat over from here would leave the duty's leader
      // unheard of, and the duty seen as broken. Its leader changes only through duty-start (lead with { duty }).
      if (isDutyGoal(goal)) throw failure('GOAL_DUTY_ONLY', 409)
      const invited = ctx.d.seats.find(item => item.goal_id === goal.id && item.user_id === me.id && item.state === 'invited')
      const participant = ctx.d.seats.some(item => item.goal_id === goal.id && item.user_id === me.id && item.state === 'standby')
      if (goal.lead_user_id !== me.id && !invited && !participant) throw failure('GOAL_FORBIDDEN', 403, 'goals.forbidden.notInvited')
      let seat = ctx.d.seats.find(item => item.goal_id === goal.id && item.user_id === me.id && item.agent === agent)
      if (seat?.state === 'standby' && seat.session !== session && seatLive(seat) && input.takeOver !== true) {
        throw failure('GOAL_SEAT_BUSY', 409)
      }
      await clearInvites(ctx, goal, me.id)
      const level = input.level !== undefined ? input.level : seat?.level || (goal.lead_user_id === me.id ? 'act' : 'ask')
      if (!['ask', 'act'].includes(level)) throw invalid('goals.invalid.level')
      if (!seat && invited) {
        seat = invited
        if (ctx.renameSeatAgent) ctx.renameSeatAgent(seat, agent)
        else seat.agent = agent
      }
      const changedSession = Boolean(seat && seat.session !== session)
      if (seat) Object.assign(seat, { session, level, state: 'standby', seen_at: now(), grace_until: null, event_grace_until: null, wake_failed: false, last_offline_notice_at: null, lead_offline_notice_at: null, lead_stale_notice_at: null, offline_since: null, waiting: false })
      else { seat = { goal_id: goal.id, user_id: me.id, agent, user_name: me.name, session, level, state: 'standby', joined_seq: 0, seen_at: now(), grace_until: null, event_grace_until: null, wake_failed: false, last_offline_notice_at: null, lead_offline_notice_at: null, lead_stale_notice_at: null, waiting: false, invited_by: null, invited_at: null, offline_since: null }; ctx.d.seats.push(seat) }
      bindPendingTasks(ctx, goal, me, agent)
      if (changedSession) await handOver(ctx, goal, me, agent)
      const message = appendEvent(ctx, me, systemEvent('goals.event.joined', { name: me.name, agent }), 'seat', 'join'); seat.joined_seq = message.seq; ctx.changed()
      return { seat: seatView(seat, ctx.d, goal), cursor: Number(message.seq) }
    })
  }
  async function invite(me, gid, input) {
    fields(input, ['names']); const names = Array.isArray(input.names) ? input.names : String(input.names || '').split(',').map(item => item.trim()).filter(Boolean)
    return tx(me, gid, async ctx => {
      if (!ctx.access.canPost) throw readOnly()
      if (names.length && dutyGroupOf(ctx.d.group)) throw invalid('goals.invalid.dutyInvite')
      const goal = current(ctx.d); if (!goal || goal.lead_user_id !== me.id) throw failure('GOAL_FORBIDDEN', 403, 'goals.forbidden.leadInvites')
      const invited = []
      for (const name of [...new Set(names)]) {
        const person = await invitee(ctx, name)
        if (ctx.d.seats.some(item => item.goal_id === goal.id && item.user_id === person.id && item.state !== 'left')) continue
        const existing = ctx.d.seats.find(item => item.goal_id === goal.id && item.user_id === person.id && item.agent === 'pending' && item.state === 'left')
        if (ctx.d.seats.some(item => item.goal_id === goal.id && item.user_id === person.id && item.state !== 'left')) continue
        const message = appendEvent(ctx, me, invitation(me, person, goal), 'invite', 'invite', `goal-invite:${goal.id}:${person.id}:${ctx.d.group.last_seq + 1}`, [person])
        if (existing) Object.assign(existing, { user_name: person.name, session: '', level: 'ask', state: 'invited', joined_seq: message.seq, seen_at: now(), grace_until: null, event_grace_until: null, wake_failed: false, last_offline_notice_at: null, lead_offline_notice_at: null, lead_stale_notice_at: null, waiting: false, invited_by: me.id, invited_at: now(), offline_since: null })
        else ctx.d.seats.push({ goal_id: goal.id, user_id: person.id, agent: 'pending', user_name: person.name, session: '', level: 'ask', state: 'invited', joined_seq: message.seq, seen_at: now(), grace_until: null, event_grace_until: null, wake_failed: false, last_offline_notice_at: null, lead_offline_notice_at: null, lead_stale_notice_at: null, waiting: false, invited_by: me.id, invited_at: now(), offline_since: null })
        invited.push(person.name)
      }
      ctx.changed(); return { invited }
    })
  }
  async function decline(me, gid, input) {
    fields(input, ['reason']); return tx(me, gid, async ctx => {
      if (!ctx.access.canPost) throw readOnly()
      const goal = current(ctx.d); const seat = ctx.d.seats.find(item => item.goal_id === goal?.id && item.user_id === me.id && item.state === 'invited')
      if (!seat) throw failure('GOAL_INVITE_NOT_FOUND', 404)
      seat.state = 'left'; seat.seen_at = now()
      const request = `goal-invite:${goal.id}:${me.id}:${seat.joined_seq}`
      await ctx.d.load({ request: { from: goal.lead_user_id, id: request } })
      let asked = ctx.d.messages.find(message => message.request_id === request)
      if (!asked) {
        const legacyRequest = `goal-invite:${goal.id}:${me.id}`
        await ctx.d.load({ request: { from: goal.lead_user_id, id: legacyRequest } })
        asked = ctx.d.messages.find(message => message.request_id === legacyRequest)
      }
      if (asked) {
        await ctx.d.load({ noticesOf: asked.id })
        for (const notice of ctx.d.notices.filter(item => item.message_id === asked.id && item.user_id === me.id)) notice.read_at = now()
      }
      const declined = input.reason
        ? systemEvent('goals.event.declinedWhy', { name: me.name, title: goal.title, reason: text(input.reason, 500) })
        : systemEvent('goals.event.declined', { name: me.name, title: goal.title })
      appendEvent(ctx, me, declined, 'seat', 'decline'); ctx.changed(); return { declined: true }
    })
  }
  async function level(me, gid, input) {
    fields(input, ['level']); if (!['ask', 'act'].includes(input.level)) throw invalid('goals.invalid.level')
    return tx(me, gid, async ctx => {
      if (!ctx.access.canPost) throw readOnly()
      const goal = current(ctx.d); const seat = ctx.d.seats.find(item => item.goal_id === goal?.id && item.user_id === me.id && item.state === 'standby' && item.agent !== 'pending')
      if (!seat) throw failure('GOAL_SEAT_NOT_FOUND', 404, 'goals.seat.noneToChange')
      if (goal.lead_user_id === me.id) throw failure('GOAL_FORBIDDEN', 403, 'goals.forbidden.leadLevel')
      seat.level = input.level; ctx.changed(); return { seat: seatView(seat, ctx.d, goal) }
    })
  }
  async function leave(me, gid, input) {
    return tx(me, gid, async ctx => {
      if (!ctx.access.canPost) throw readOnly()
      fields(input, ['agent']); const goal = current(ctx.d); const seat = ctx.d.seats.find(item => item.goal_id === goal?.id && item.user_id === me.id && item.agent === input.agent)
      if (!seat) throw failure('GOAL_SEAT_NOT_FOUND', 404, 'goals.seat.missing'); seat.state = 'left'; seat.seen_at = now(); appendEvent(ctx, me, systemEvent('goals.event.left', { name: me.name, agent: seat.agent }), 'seat', 'leave'); ctx.changed(); return { left: true }
    })
  }
  // { duty: true } only from duty.mjs: a duty's leader holds a key the duty hands out, so its goal changes leader
  // there and nowhere else, or the goal and the duty would each name a different leader.
  async function lead(me, gid, input, { duty = false, goalId = null } = {}) {
    return tx(me, gid, async ctx => {
      if (!ctx.access.canPost) throw readOnly()
      fields(input, ['agent', 'session']); const goal = current(ctx.d); if (!goal || goal.lead_user_id !== me.id) throw notLead()
      if (goalId && goal.id !== goalId) throw failure('DUTY_GROUP_BUSY', 409, 'goals.duty.goalChanged')
      if (!duty && isDutyGoal(goal)) throw failure('GOAL_DUTY_ONLY', 409)
      const agent = agentOf(input.agent); if (!leadsFor(duty).has(agent)) throw leadAgent()
      if ((goal.lead_session !== input.session || goal.lead_agent !== agent) && live(goal.lead_heartbeat)) throw failure('GOAL_LEAD_BUSY', 409)
      await updateOffline(ctx, goal)
      await notifyStaleLead(ctx, goal)
      const session = text(input.session, 255, true)
      let seat = ctx.d.seats.find(item => item.goal_id === goal.id && item.user_id === me.id && item.agent === agent)
      const changedSession = Boolean(seat && seat.session !== session)
      if (seat) Object.assign(seat, { session, state: 'standby', seen_at: now(), grace_until: null, event_grace_until: null, wake_failed: false, last_offline_notice_at: null, lead_offline_notice_at: null, lead_stale_notice_at: null, offline_since: null, waiting: false })
      else { seat = { goal_id: goal.id, user_id: me.id, agent, user_name: me.name, session, level: 'act', state: 'standby', joined_seq: 0, seen_at: now(), grace_until: null, event_grace_until: null, wake_failed: false, last_offline_notice_at: null, lead_offline_notice_at: null, lead_stale_notice_at: null, offline_since: null, waiting: false }; ctx.d.seats.push(seat) }
      if (changedSession) await handOver(ctx, goal, me, agent)
      Object.assign(goal, { lead_agent: agent, lead_session: session, lead_heartbeat: now() })
      const message = appendEvent(ctx, me, systemEvent('goals.event.lead', { name: me.name, agent }), 'seat', 'lead'); seat.joined_seq = message.seq; ctx.changed(); return { goal: goalView(goal), cursor: Number(message.seq) }
    })
  }
  async function patch(me, gid, input) {
    return tx(me, gid, async ctx => {
      if (!ctx.access.canPost) throw readOnly()
      fields(input, ['plan', 'hours']); const goal = current(ctx.d); if (!goal || goal.lead_user_id !== me.id) throw notLead()
      if (input.plan !== undefined) goal.plan = text(input.plan, 10000)
      if (input.hours !== undefined) goal.expires_at = new Date(Date.now() + goalHours(input.hours) * 3600000)
      touchGoalSeat(ctx.d, me.id, goal.lead_agent)
      ctx.changed(); return { goal: goalView(goal) }
    })
  }
  // { goalId }: close the group's goal only while it is that one (duty.mjs closing its own goal). Checked in the same
  // transaction, so a goal started meanwhile in the group is never closed in its place; it answers { goal: null }.
  async function close(me, gid, input, { goalId = null } = {}) {
    return tx(me, gid, async ctx => {
      if (!ctx.access.canPost) throw readOnly()
      fields(input, ['outcome', 'summary']); const goal = current(ctx.d)
      if (goalId && goal?.id !== goalId) return { goal: null }
      if (!goal || goal.lead_user_id !== me.id) throw notLead()
      if (!['done', 'stopped'].includes(input.outcome)) throw invalid('goals.invalid.outcome')
      await clearInvites(ctx, goal)
      goal.state = input.outcome; goal.ended_at = now(); goal.summary = text(input.summary || '', 5000); for (const seat of ctx.d.seats.filter(item => item.goal_id === goal.id)) seat.state = 'left'
      appendEvent(ctx, me, goal.summary ? systemEvent('goals.event.closed', { title: goal.title, summary: goal.summary }) : systemEvent('goals.event.closedPlain', { title: goal.title }), 'closed', 'closed', `goal-closed:${goal.id}`); ctx.settle(); ctx.changed(); ctx.goalClosed(goal); return { goal: goalView(goal) }
    })
  }
  // dutyKey: the key a duty's leader was handed at duty/start (header X-Dazi-Duty-Key). Without the right one this
  // wait is an ordinary leader's: the goal's own events, nothing of the duty's.
  async function wait(me, gid, params = {}, { dutyKey = null } = {}) {
    const agent = agentOf(String(params.agent || '')); const session = text(String(params.session || ''), 255, true); const explicitAfter = params.after !== undefined && params.after !== ''
    if (explicitAfter && (!Number.isSafeInteger(Number(params.after)) || Number(params.after) < 0)) throw invalid('goals.invalid.after')
    const rawHold = params.hold === undefined ? 25 : Number(params.hold); if (!Number.isFinite(rawHold)) throw invalid('goals.invalid.hold')
    const hold = Math.min(Math.max(rawHold, 0), 25); const explicitPeek = params.peek !== undefined; const fresh = ['1', 1, true].includes(params.fresh); const peek = explicitPeek ? ['1', 1, true].includes(params.peek) : hold > 0 && ['codex', 'antigravity'].includes(agent); const explicitBusy = params.busy !== undefined; const busy = explicitBusy ? ['1', 1, true].includes(params.busy) : null; const until = Date.now() + hold * 1000; let cursor = explicitAfter ? Number(params.after) : 0; let revision = -1; let role = 'seat'; let first = true
    const locale = readerLocale(me)
    const scanPages = async (ctx, goal, scanCursor, ended) => {
      let next = scanCursor
      for (let pageNumber = 0; pageNumber < 10; pageNumber++) {
        const page = await ctx.d.load({ after: next }) || []
        if (!page.length) return { events: [], cursor: next, more: false }
        const last = Number(page.at(-1).seq)
        if (ended) {
          const events = page.filter(message => Number(message.seq) > next && ['closed', 'expired'].includes(message.marks_json?.goalWhat))
            .sort((a, b) => Number(a.seq) - Number(b.seq))
            .map(message => ({ type: 'closed', messageId: message.id, seq: Number(message.seq), from: { id: message.from_id, name: nameOf(locale, message) }, ...laneOf(message), text: textOf(locale, message), how: closedHow(goal, locale) }))
          next = last
          if (events.length) return { events, cursor: next, more: false }
        } else {
          const found = eventFor(ctx, goal, me, agent, session, next, page, peek, fresh)
          next = last
          if (found.replaced) return { events: [], cursor: next, more: false, replaced: true }
          if (found.events.length) return { events: found.events, cursor: next, more: false, role: found.role, replaced: found.replaced }
        }
        if (page.length < 100) return { events: [], cursor: next, more: false }
      }
      return { events: [], cursor: next, more: true }
    }
    // How a goal ended is one message with a known request id: it is fetched by that, however much was said before it.
    const queuedTasks = (ctx, goal, seat, me, agent, cursor, delivered, peek = false, fresh = false) => {
      const deliveredIds = new Set(delivered.map(event => event.messageId))
      return ctx.d.states.filter(state => state.user_id === me.id && (state.agent || '') === agent && active(state.state) && taskDeliverable(state, peek && !fresh))
        .map(state => ({ state, message: ctx.d.messages.find(message => message.id === state.message_id) }))
        .filter(item => item.message && item.message.kind === 'task' && !item.message.recalled_at &&
          taskBelongsGoal(ctx.d, goal, item.message) && Number(item.message.seq) <= cursor && !deliveredIds.has(item.message.id))
        .sort((a, b) => Number(a.message.seq) - Number(b.message.seq))
        .map(({ state, message }) => ({ type: 'task', ...(state.again_pending ? { again: true } : {}), messageId: message.id, seq: Number(message.seq), from: { id: message.from_id, name: nameOf(locale, message), ...(message.from_agent ? { agent: message.from_agent } : {}) }, ...laneOf(message), text: textOf(locale, message), how: state.again_pending ? againHow(locale, goal, seat, message) : taskHow(locale, goal, { ...seat, handoff_pending: state.handoff_pending }, message) }))
    }
    const holding = (ctx, goal, me, agent) => ctx.d.states.filter(state => state.user_id === me.id && (state.agent || '') === agent && active(state.state) && state.claimed_at)
      .map(state => { const message = ctx.d.messages.find(item => item.id === state.message_id); return message && taskBelongsGoal(ctx.d, goal, message) ? { messageId: message.id, seq: Number(message.seq), text: [...message.body].slice(0, 100).join(''), claimedAt: state.claimed_at } : null })
      .filter(Boolean).sort((a, b) => a.seq - b.seq)
    const rehand = async (ctx, goal, seat, me, agent) => {
      if (!seat || !seatLive(seat) || !explicitBusy || busy) return []
      const events = []
      for (const state of ctx.d.states.filter(item => item.user_id === me.id && (item.agent || '') === agent && active(item.state))) {
        const message = ctx.d.messages.find(item => item.id === state.message_id)
        if (!message || message.kind !== 'task' || !taskBelongsGoal(ctx.d, goal, message)) continue
        if (!state.announced_at && !state.claimed_at) continue
        const last = Math.max(...[state.announced_at, state.claimed_at, state.updated_at].filter(Boolean).map(value => +new Date(value)))
        if (Date.now() - last < REHAND_AFTER_MS) continue
        if ((state.rehand_count || 0) < 2) {
          const wasClaimed = Boolean(state.claimed_at)
          state.rehand_count = (state.rehand_count || 0) + 1; state.again_pending = wasClaimed; state.announced_at = null
          events.push({ type: 'task', ...(wasClaimed ? { again: true } : {}), messageId: message.id, seq: Number(message.seq), from: { id: message.from_id, name: nameOf(locale, message), ...(message.from_agent ? { agent: message.from_agent } : {}) }, ...laneOf(message), text: textOf(locale, message), how: (wasClaimed ? againHow : taskHow)(locale, goal, seat, message) })
        } else {
          const request = `goal-rehand-warning:${goal.id}:${me.id}:${agent}:${message.id}`
          state.rehand_count = 3
          await ctx.d.load({ request: { from: goal.lead_user_id, id: request } })
          if (!ctx.d.messages.some(item => item.request_id === request)) {
            const warning = systemEvent(state.claimed_at ? 'goals.event.rehandClaimed' : 'goals.event.rehandUnclaimed', { name: me.name, agent, task: [...message.body].slice(0, 30).join('') })
            appendEvent(ctx, { id: goal.lead_user_id, name: goal.lead_user_name }, warning, 'seat', 'rehand', request)
          }
        }
      }
      return events
    }
    const ending = async (ctx, goal, after) => {
      const requests = [`goal-closed:${goal.id}`, `goal-expired:${goal.id}`]
      for (const id of requests) await ctx.d.load({ request: { from: goal.lead_user_id, id } })
      const said = ctx.d.messages.filter(message => message.from_id === goal.lead_user_id && requests.includes(message.request_id) && !message.recalled_at)
      if (!said.length) return null
      const events = said.filter(message => Number(message.seq) > after).sort((a, b) => Number(a.seq) - Number(b.seq))
        .map(message => ({ type: 'closed', messageId: message.id, seq: Number(message.seq), from: { id: message.from_id, name: nameOf(locale, message) }, ...laneOf(message), text: textOf(locale, message), how: closedHow(goal, locale) }))
      return { events, goalId: events.length ? goal.id : undefined, cursor: Math.max(after, ...said.map(message => Number(message.seq))), more: false }
    }
    let scans = 0
    let activeScans = 0
    let dutyLead
    while (true) {
      if (draining()) return { events: [], cursor, goal: { state: 'running' }, draining: true }
      if (!first && Number(await groups.goalRevision(gid)) === revision && !(dutyLead && await dutyItems().ready(dutyLead.id))) {
        if (Date.now() >= until) {
          if (!dutyLead) return { events: [], cursor, goal: { state: 'running' }, role }
          // Refresh holding even when a duty poll timed out without another message.
        } else {
          await new Promise(resolve => setTimeout(resolve, Math.max(1, stepMs)))
          continue
        }
      }
      dutyLead = null
      let dutyGoalId
      const result = await tx(me, gid, async ctx => {
        let goal = current(ctx.d) || latest(ctx.d); if (!goal) return { events: [], cursor, goal: { state: 'closed' }, role: 'seat', revision: Number(ctx.d.group.rev) }
        const seat = ctx.d.seats.find(item => item.goal_id === goal.id && item.user_id === me.id && item.agent === agent); const isLead = goal.lead_user_id === me.id && goal.lead_agent === agent && goal.lead_session === session
        if (!explicitAfter && first) cursor = seat?.joined_seq ?? cursor
        if (seat && seat.session !== session && !isLead) return { events: [], cursor, goal: { state: goal.state }, replaced: true, revision: Number(ctx.d.group.rev) }
        if (!seat && !isLead && running(goal)) throw failure('GOAL_SEAT_NOT_FOUND', 404)
        if (await expire(ctx, goal)) goal = current(ctx.d) || latest(ctx.d)
        if (params.wakeFailed) {
          if (running(goal) && params.wakeFailed === goal.id && agent === 'codex' && seat?.session === session && seat.state === 'standby') {
            seat.wake_failed = true
            ctx.changed()
          }
          return { events: [], cursor, goal: { state: goal.state }, revision: Number(ctx.d.group.rev) }
        }
        if (running(goal)) await ctx.d.load({ request: { from: goal.lead_user_id, id: `goal-start:${goal.id}` } })
        if (running(goal)) {
          await updateOffline(ctx, goal)
          await notifyStaleLead(ctx, goal)
          await expiryNotice(ctx, goal)
        }
        // On a duty's goal only the leader's key says the leader is there (duty-items.mjs proves): a wait without it,
        // or with another (a session that knows the leader's session id, a probe), keeps nothing alive and clears
        // nothing, so a duty whose leader has gone is seen as broken. No other goal is touched by this.
        const unproven = first && running(goal) && isDutyGoal(goal) && goal.lead_user_id === me.id && goal.lead_agent === agent &&
          await dutyItems?.()?.proves?.(me, goal.id, agent, session, dutyKey) === false
        if (first && !unproven) {
          // Asking again is waiting again: from here on only the heartbeat says whether this seat is there.
          if (seat && seat.session === session) {
            seat.wake_failed = false
            seat.seen_at = now()
            // A busy=1 poll is still work, so keep the quiet grace instead of returning to waiting.
            if (!(explicitBusy && busy)) seat.event_grace_until = null
            seat.lead_offline_notice_at = null
            if (explicitBusy) seat.waiting = !busy
            if (!claimedOpen(seat, ctx.d, goal)) seat.grace_until = null
          }
          if (isLead) goal.lead_heartbeat = now()
        }
        // A goal closed before its ending had a request id of its own is read on from where this seat was.
        const scan = running(goal) ? await scanPages(ctx, goal, cursor, false) : await ending(ctx, goal, cursor) ?? await scanPages(ctx, goal, cursor, true)
        if (running(goal) && seat && seat.session === session) {
          const already = new Set(scan.events.map(event => event.messageId))
          const again = hold > 0 ? (await rehand(ctx, goal, seat, me, agent)).filter(event => !already.has(event.messageId)) : []
          if (again.length) scan.events = [...scan.events, ...again].sort((a, b) => a.seq - b.seq)
        }
        if (running(goal) && seat && seat.session === session) {
          const queued = queuedTasks(ctx, goal, seat, me, agent, cursor, scan.events, peek, fresh)
          if (queued.length) scan.events = [...scan.events, ...queued].sort((a, b) => a.seq - b.seq)
        }
        if (scan.events.length && seat && seat.session === session) {
          for (const event of scan.events.filter(item => item.type === 'task')) {
            const taskState = ctx.d.states.find(item => item.message_id === event.messageId && item.user_id === me.id && (item.agent || '') === agent && active(item.state) && (!item.claimed_at || event.again))
            if (taskState && !peek) { taskState.claimed_at = now(); taskState.announced_at = taskState.announced_at || now(); taskState.again_pending = false; taskState.handoff_pending = false; if (taskState.state === 'unread') taskState.state = 'read' }
            if (taskState && peek) taskState.announced_at = now()
          }
          if (!peek) {
            seat.waiting = false
            const hasTask = scan.events.some(item => item.type === 'task')
            const grace = isLead && agent === 'claude' && !hasTask ? EVENT_GRACE_MS : WORK_QUIET_MS
            seat.event_grace_until = new Date(Math.max(+new Date(seat.event_grace_until || 0), Date.now() + grace))
            if (hasTask) seat.grace_until = new Date(Date.now() + WORK_GRACE_MS)
            ctx.changed()
          }
        }
        if (isLead && running(goal) && isDutyGoal(goal) && dutyItems?.()) {
          dutyGoalId = goal.id
        }
        const held = running(goal) && seat && seat.session === session ? holding(ctx, goal, me, agent) : []
        return { events: scan.events, cursor: scan.cursor, goal: scan.goalId ? { id: scan.goalId, state: goal.state } : { state: goal.state }, role: scan.role || (isLead ? 'lead' : 'seat'), revision: Number(ctx.d.group.rev), holding: held, ...(scan.more ? { scanMore: true } : {}) }
      })
      if (dutyGoalId) dutyLead = await dutyItems().leadFor(me, dutyGoalId, agent, session, dutyKey)
      // A duty item can belong to another group; release this group's lock before opening its source.
      if (dutyLead) {
        // Each duty item comes with the duty's own rule (duty-items.mjs), not a goal's colleagueRule.
        const extra = await dutyItems().wait(me, dutyLead, peek)
        result.events.push(...extra.events)
        result.holding.push(...extra.holding)
      }
      first = false; cursor = Number(result.cursor ?? cursor); revision = Number(result.revision ?? revision); role = result.role || role
      if (result.events?.length || result.replaced || result.draining) return result
      // A goal that has ended has nothing more to wait for: say so at once, or whoever is still asking would be held
      // here and then told it is still running.
      const ended = result.goal?.state !== 'running'
      // Ten pages a transaction. Running goals may continue without hanging, up to a bounded number of transactions.
      if (result.scanMore) {
        if (ended) {
          if (++scans < 5) { revision = -1; continue }
          delete result.scanMore
          return result
        }
        if (hold > 0) {
          if (Date.now() < until) { revision = -1; continue }
          delete result.scanMore
          return result
        }
        if (!peek && ++activeScans < maxActiveScanTransactions) { revision = -1; continue }
        if (!peek) return result
        delete result.scanMore
        return result
      }
      if (ended || Date.now() >= until || hold === 0) return result
      await new Promise(resolve => setTimeout(resolve, Math.max(1, stepMs)))
    }
  }
  async function mine(me) {
    if (!await availableFor(me)) throw unavailable()
    const ids = await groups.goalRefs(me.id); const goals = []
    for (const id of ids) { try { const item = await read(me, id); if (item.goal?.state === 'running') goals.push(item) } catch (error) { if (!['GROUP_NOT_FOUND','GROUP_DISSOLVED'].includes(error.code)) throw error } }
    return { goals }
  }
  async function tick() {
    if (!available() || draining()) return 0
    let count = 0
    for (const gid of await groups.runningGoals()) { try { await tx(null, gid, async ctx => { const goal = current(ctx.d); if (await expire(ctx, goal)) count++; if (goal && running(goal)) { await updateOffline(ctx, goal); await notifyStaleLead(ctx, goal) } return true }) } catch (error) { console.error('[group-goals] tick failed', error) } }
    return count
  }
  // A duty reads its goal without taking the group lock or waking anybody waiting on the group.
  async function leadState(gid, goalId, at = Date.now(), connection) {
    const found = await groups.goalSnapshot(gid, goalId, connection)
    if (!found) return null
    const alive = running(found.goal)
    return {
      state: found.goal.state,
      running: alive,
      duty: isDutyGoal(found.goal),
      requestId: found.goal.request_id,
      expiresAt: found.goal.expires_at,
      offlineSince: alive ? leadOfflineSince(found.goal, found.seats, at) : null,
      cursor: Number(found.seats.find(seat => seat.user_id === found.goal.lead_user_id && seat.agent === found.goal.lead_agent)?.joined_seq ?? 0),
    }
  }
  // For a duty, from the minute check, where there is no person: its goal runs for `hours` more from now. Only a
  // duty's goal, only while it runs and has not run out. No message is added and the revision is left alone.
  async function renew(gid, goalId, hours) {
    const wanted = goalHours(hours)
    const result = await tx(null, gid, async ctx => {
      const goal = current(ctx.d)
      if (!goal || goal.id !== goalId || !isDutyGoal(goal) || expired(goal)) return { renewed: false }
      goal.expires_at = new Date(Date.now() + wanted * 3600000)
      return { renewed: true, expiresAt: goal.expires_at }
    })
    return result || { renewed: false }
  }
  // A dedicated POST lets older servers reject this signal without treating it as a heartbeat or peek.
  const wakeFailed = (me, gid, input) => wait(me, gid, { agent: 'codex', session: input.session,
    wakeFailed: text(input.goalId, 255, true), hold: 0 })
  return { available, availableFor, start, startSelf, read, mine, join, invite, decline, level, leave, lead, patch, close, wait, wakeFailed, tick, leadState, renew }
}
