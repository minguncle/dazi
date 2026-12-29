// 把群里发生的事翻成「轮到谁」认得的动作。两个来路同一种动作：
// eventsBetween 比一次写入前后（线上同时记用），eventsFromHistory 从头重放（对账用）。
import { factsOf } from './turn-ledger-rules.mjs'

const time = v => +new Date(v) || 0
const marksOf = m => m.marks_json ?? m.marks ?? {}
const isRecalled = m => Boolean(m.recalled_at ?? m.recalled)
const person = m => ({ id: m.fromId, ai: m.ai, agent: m.agent })
const seatOf = s => ({ id: s.user_id ?? s.id, name: s.user_name ?? s.name ?? '', agent: s.agent || '' })
const seatKey = s => JSON.stringify([s.message_id, s.user_id, s.agent || ''])
const isOpen = state => ['unread', 'read', 'working'].includes(state)

// 本人亲手对这一条表过态：已阅、贴表情。AI 点的不算。
function answeredBy(m) {
  const marks = marksOf(m)
  const acks = marks.acks ?? m.receipt?.people ?? []
  const faces = marks.reactions ?? (m.reactions ?? []).flatMap(r => r.people ?? [])
  return new Map([...acks.filter(x => x.by === 'human'), ...faces.filter(x => x.by !== 'agent')].map(x => [x.id, x.at || m.created_at || m.sentAt]))
}

// 一件事的开头那条：记账晚于开头时，标题和发起人从它来。
const rootOf = (threadId, byId) => { const row = byId.get(threadId.slice(threadId.indexOf(':') + 1)); return row ? factsOf(row) : null }

function saidEvent(m, byId, threadId) {
  const message = factsOf(m)
  if (message.silent) return null
  const parentRow = message.replyToId && byId.get(message.replyToId)
  return { type: 'said', threadId, root: rootOf(threadId, byId), at: message.at, messageId: message.id, actor: person(message), message, parent: parentRow ? factsOf(parentRow) : null }
}
const assigned = (m, s, threadId, at, byId) => ({ type: 'assigned', threadId, root: rootOf(threadId, byId), at, messageId: m.id, actor: person(factsOf(m)), who: seatOf(s) })

/** 一次写入前后差了什么。before、after 是群存储事务里的两份数据；threadOf 给出一条消息属于哪件事。 */
export function eventsBetween(before, after, threadOf) {
  const events = [], old = new Map(before.messages.map(m => [m.id, m])), byId = new Map(after.messages.map(m => [m.id, m]))
  const oldStates = new Map(before.states.map(s => [seatKey(s), s]))
  for (const m of [...after.messages].sort((a, b) => a.seq - b.seq)) {
    const was = old.get(m.id), threadId = threadOf(m, byId)
    if (!was) { const e = saidEvent(m, byId, threadId); if (e) events.push(e); continue }
    const at = new Date()
    if (m.recalled_at && !was.recalled_at) events.push({ type: 'recalled', threadId, at, messageId: m.id, actor: { id: m.from_id } })
    if (marksOf(m).callDone && !marksOf(was).callDone) events.push({ type: 'answered', threadId, at, messageId: m.id, actor: { id: m.from_id } })
    const known = answeredBy(was)
    for (const [id] of answeredBy(m)) if (!known.has(id)) events.push({ type: 'answered', threadId, at, messageId: m.id, actor: { id } })
    const settled = marksOf(m).settled
    if (settled?.outcome && !marksOf(was).settled?.outcome) events.push({ type: 'ended', threadId, at, messageId: m.id, actor: { id: settled.byId || '' }, outcome: settled.outcome })
  }
  for (const s of after.states) {
    const was = oldStates.get(seatKey(s)), m = byId.get(s.message_id)
    if (!m || was?.state === s.state) continue
    const threadId = threadOf(m, byId), at = s.updated_at
    if (!was || (!isOpen(was.state) && isOpen(s.state))) {
      if (isOpen(s.state)) events.push(assigned(m, s, threadId, at, byId))
    } else if (s.state === 'cancelled') events.push({ type: 'withdrawn', threadId, at, messageId: m.id, actor: { id: m.from_id }, who: seatOf(s) })
    else if (!isOpen(s.state)) events.push({ type: 'reported', threadId, at, messageId: m.id, actor: { id: s.user_id }, who: seatOf(s) })
  }
  return events
}

/** 本人给一条线点收尾（record 为空是重新打开）。 */
export const lineEvents = (threadId, lineKey, record) => [record
  ? { type: 'lineEnded', threadId, at: new Date(record.ackedAt), actor: { id: record.userId }, ownerId: lineKey.split('|')[0] }
  : { type: 'restored', threadId, at: new Date(), actor: { id: '' }, how: 'ended' }]
/** 「不用跟进」收起一件事（record 为空是撤回）。scope 是收起的那个人，* 是全群。 */
export const dismissEvents = (threadId, scope, record, byId = '') => [record
  ? { type: 'dismissed', threadId, at: new Date(), actor: { id: String(record.byId || '') }, scope }
  : { type: 'restored', threadId, at: new Date(), actor: { id: byId }, how: 'dismissed', scope }]

/** 从头重放一个群。messages 用接口给出的样子；收尾和收起按发生的时间插回去。 */
export function eventsFromHistory({ messages, lineAcks = {}, dismissed = {}, meId = '' }) {
  const byId = new Map(messages.map(m => [m.id, m])), events = []
  const push = (event, order = 0) => events.push({ event, when: time(event.at), order })
  for (const m of messages) {
    const threadId = m.thread || `${m.kind === 'task' ? 'task' : 'root'}:${m.id}`
    if (isRecalled(m)) continue
    const event = saidEvent(m, byId, threadId)
    if (event) push(event, m.seq)
    if (m.callDone) push({ type: 'answered', threadId, at: m.sentAt, messageId: m.id, actor: { id: m.fromId } }, m.seq + 0.5)
    for (const [id, at] of answeredBy(m)) push({ type: 'answered', threadId, at, messageId: m.id, actor: { id } }, m.seq + 0.5)
    for (const s of m.task?.people ?? []) {
      push(assigned(m, s, threadId, m.sentAt, byId), m.seq + 0.1)
      if (!isOpen(s.state)) push({ type: s.state === 'cancelled' ? 'withdrawn' : 'reported', threadId, at: s.at, messageId: m.id, actor: { id: s.id }, who: seatOf(s) }, m.seq + 0.2)
    }
    if (m.task?.settledOutcome) push({ type: 'ended', threadId, at: m.task.settledAt, messageId: m.id, actor: { id: '' }, outcome: m.task.settledOutcome }, m.seq + 0.3)
  }
  for (const [threadId, lines] of Object.entries(lineAcks)) for (const [key, line] of Object.entries(lines)) {
    if (line.closed) push({ type: 'lineEnded', threadId, at: line.closed.at, actor: { id: line.closed.byId }, ownerId: key.split('|')[0] })
  }
  for (const [threadId, d] of Object.entries(dismissed)) push({ type: 'dismissed', threadId, at: d.at, actor: { id: meId }, scope: d.scope === 'group' ? '*' : meId })
  return events.sort((a, b) => a.when - b.when || a.order - b.order).map(x => x.event)
}
