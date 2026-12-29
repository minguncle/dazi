// 「轮到谁」的判定规则（口径卡第 45 条，Anson 2026-12-22）。只有这一处判，别处只读结果。
//   1 人回了一句，轮到对方。  2 AI 说话不换人，明说交了、卡住、请你定、要改才换。
//   3 AI 点名真人，没写要他做什么的只记成「点了你」，和真正的「等你」分开。
//   4 办完只认人点，AI 只能建议。  5 时间不改状态，这里不读钟。  6 AI 看过、AI 代答不算本人看过。
// 只认标记，不看正文。输入一件事（item）和一个动作（event），直接改 item，返回要记的流水。
import { classifyNode, isLaneAI } from './lane-node.mjs'

// 待办行的种类。do 只由回报、取消、办完来清；decide 只由本人答复或已阅来清；其余本人说了话就清。
export const NEEDS = Object.freeze(['do', 'look', 'decide', 'unblock', 'named'])
const CLEARED_BY_SPEAKING = ['look', 'unblock', 'named']
// 一次点名超过三个人是发通知，不算等谁（旧算法对 AI 的点名本来就这样，真人的一样算）。
const NAMED_LIMIT = 3
// 一个人同一件事里可能有几份活、几个等他定的问题，各占一行；look / unblock 按来源方分槽，避免多人并行交付互相覆盖（兼容存量已落库的 slot）。
export const calcSlot = t => {
  if (t.need === 'do' || t.need === 'decide') return String(t.messageId || '')
  if (t.need === 'look' || t.need === 'unblock') return String(t.forId || '').slice(0, 36)
  return ''
}
export const slotOf = t => typeof t.slot === 'string' ? t.slot : calcSlot(t)

export const newItem = threadId => ({ threadId, title: '', starterId: '', starterName: '', state: 'open', endedBy: '', version: 0, todos: [] })
export const openTodos = item => item.state === 'open' ? item.todos.filter(t => !t.clearedAt) : []
const sameSeat = (t, who) => t.whoId === who.id && t.agent === (who.agent || '')

/** 一条消息里和「轮到谁」有关的事实。库里的行和接口给出的样子都认。 */
export function factsOf(m) {
  const marks = m.marks_json ?? m.marks ?? {}
  const fromId = m.from_id ?? m.fromId
  const mentions = m.mentions_json ?? m.mentions ?? []
  return {
    id: m.id, seq: Number(m.seq), at: m.created_at ?? m.sentAt, kind: m.kind, fromId, fromName: m.from_name ?? m.from ?? '',
    agent: m.from_agent ?? m.fromAgent ?? '', ai: isLaneAI(m), node: classifyNode(m).node, duty: Boolean(marks.duty),
    silent: fromId === 'zhiyuan' || Boolean(m.system || m.fromApp || m.fromBot || marks.app || marks.bot || marks.decision || m.decision ||
      marks.goalEvent || m.goalEvent || marks.nudge || m.nudge || (marks.own ?? m.ownTalk) === 'follow'),
    ask: Boolean(marks.call ?? m.seatCall), asked: marks.callDone ?? m.callDone, options: marks.options ?? m.options ?? null,
    verdict: marks.verdict ?? m.verdict ?? '', laneAction: marks.laneAction ?? m.laneAction ?? '',
    reviewer: marks.reviewer ?? m.reviewer ?? '', returnTo: marks.returnTo ?? m.returnTo ?? '',
    need: marks.need ?? m.need ?? '', noWait: Boolean(marks.noWait ?? m.noWait),
    toldOnly: Boolean(marks.humanNotice ?? m.humanNotice) || Boolean(marks.forPeople ?? m.forPeople) || Boolean(marks.all ?? m.mentionsAll),
    people: mentions.filter(p => p?.id && p.id !== 'all' && !p.agents?.length).map(p => ({ id: p.id, name: p.name || '' })),
    seats: mentions.flatMap(p => (p?.agents || []).map(agent => ({ id: p.id, name: p.name || '', agent }))),
    title: String(marks.say ?? m.say ?? m.body ?? '').trim().split('\n')[0].slice(0, 80),
    replyToId: m.reply_to_id ?? m.replyToId ?? '',
    recalled: Boolean(m.recalled_at ?? m.recalled),
  }
}

function open(item, flow, event, who, need, extra = {}) {
  if (!who?.id) return
  const agent = who.agent || ''
  const messageId = extra.messageId || event.messageId
  const forId = extra.forId ?? event.actor.id
  const targetSlot = calcSlot({ need, messageId, forId })
  let todo = item.todos.find(t => sameSeat(t, who) && t.need === need && (slotOf(t) === targetSlot || (t.slot === '' && t.forId === forId)))
  if (todo && !todo.clearedAt && todo.messageId === messageId) return
  // 他手上本来就有这件活，不再叠一条「看」。
  if (need === 'look' && item.todos.some(t => sameSeat(t, who) && t.need === 'do' && !t.clearedAt)) return
  if (!todo) item.todos.push(todo = { whoId: who.id, agent, need, slot: targetSlot })
  Object.assign(todo, { whoName: who.name || todo.whoName || '', forId, ask: '', options: null, version: item.version,
    messageId, openedAt: event.at, clearedAt: null, clearedBy: '', clearedHow: '', humanSeenAt: null, aiSeenAt: null }, extra)
  if (item.state !== 'open') Object.assign(item, { state: 'open', endedBy: '' })
  flow.push({ action: 'open', need, whoId: who.id, agent })
}
function clear(item, flow, event, match, how) {
  for (const t of item.todos) {
    if (t.clearedAt || !match(t)) continue
    Object.assign(t, { clearedAt: event.at, clearedBy: event.actor.id, clearedHow: how })
    flow.push({ action: 'clear', need: t.need, whoId: t.whoId, agent: t.agent, how })
  }
}
function end(item, flow, event, outcome) {
  if (item.state !== 'open') return
  clear(item, flow, event, () => true, 'ended')
  Object.assign(item, { state: outcome === 'cancelled' ? 'cancelled' : 'done', endedBy: event.actor.id })
  flow.push({ action: 'end', outcome: item.state })
}
// 交付、卡住、不做，该谁接：写明的验收人，点了名的人，被回复的人，最后是发起人。
// 他自己（或他的 AI）新起的一条，服务端把验收人记成他自己；这时点了别人的，接的是那个人。
function receiver(item, m, parent) {
  const other = m.people.find(p => p.id !== m.fromId)
  if (m.reviewer === m.fromId && other) return other
  if (m.reviewer) return { id: m.reviewer, name: parent?.fromId === m.reviewer ? parent.fromName : '' }
  if (m.people.length) return m.people[0]
  if (parent) return { id: parent.fromId, name: parent.fromName }
  return { id: item.starterId, name: item.starterName }
}
const author = parent => ({ id: parent.fromId, name: parent.fromName, agent: parent.ai ? parent.agent || 'ai' : '' })

function said(item, event, flow) {
  if (event.root?.recalled) return
  const { message: m, parent } = event
  if (!item.starterId) Object.assign(item, { starterId: m.fromId, starterName: m.fromName, title: m.title })
  const me = { id: m.fromId, name: m.fromName, agent: m.ai ? m.agent || 'ai' : '' }
  // AI 用本人那份指派回报时，清的是本人那一行。
  const mine = t => sameSeat(t, me) || (m.ai && t.whoId === me.id && t.need === 'do' && !t.agent &&
    !item.todos.some(x => sameSeat(x, me) && x.need === 'do' && !x.clearedAt))
  const how = m.ai ? (m.duty ? 'duty' : 'ai') : 'human'

  if (m.laneAction) {
    if (m.ai) return void flow.push({ action: 'suggest-end' })
    return end(item, flow, event, m.laneAction === 'cancel' ? 'cancelled' : 'done')
  }
  if (m.verdict) {
    // AI 替本人说「收下」「要改」算数，流水里记成代定，本人未看。多人并行交付时只清被评审的那一方。
    const matchFor = parent?.fromId ? (t => t.forId === parent.fromId) : (() => true)
    clear(item, flow, event, t => (sameSeat(t, me) || t.whoId === me.id) && t.need === 'look' && matchFor(t), how)
    if (m.ai) flow.push({ action: 'decided-by-ai', verdict: m.verdict })
    // 退回的是一份回报时，重新打开的就是原来那份活。
    if (m.verdict === 'revise' && parent) open(item, flow, event, author(parent), 'do', { messageId: parent.kind === 'report' ? parent.replyToId : event.messageId, ask: m.title })
    return
  }
  if (m.ai && m.ask) open(item, flow, event, { id: m.fromId, name: m.fromName }, 'decide', { ask: m.title, options: m.options })
  // 说了话就不再欠回话。指派的活只有回报才算交代；AI 说话只清它自己的席位，不替本人清。
  // 多人并行交付且明确回复某一方时，只清欠该方的待办，保留其他尚未处理的交付。
  const speakTodos = item.todos.filter(t => !t.clearedAt && sameSeat(t, me) && CLEARED_BY_SPEAKING.includes(t.need))
  const exactFor = parent?.fromId ? speakTodos.filter(t => t.forId === parent.fromId) : []
  const toClearSpeak = exactFor.length ? exactFor : speakTodos
  clear(item, flow, event, t => toClearSpeak.includes(t), how)

  if (['deliver', 'stuck', 'decline'].includes(m.node)) {
    if (m.node === 'deliver') item.version++
    if (m.node !== 'stuck') {
      const work = item.todos.filter(t => !t.clearedAt && t.need === 'do' && mine(t))
      const exact = work.filter(t => t.messageId === m.replyToId)
      clear(item, flow, event, t => (exact.length ? exact : work).includes(t), how)
    }
    const to = receiver(item, m, parent)
    if (m.ai || to.id !== m.fromId) open(item, flow, event, to, m.node === 'stuck' ? 'unblock' : 'look', { ask: m.title })
    return
  }
  if (m.kind === 'task' || m.kind === 'report') return
  if (m.ai) {
    const named = m.people.filter(p => p.id !== m.fromId)
    if (!m.ask && !m.toldOnly && named.length <= NAMED_LIMIT) for (const p of named) open(item, flow, event, p, m.need ? 'look' : 'named', { ask: m.need || m.title, options: m.need ? m.options : null })
    return
  }
  // 发之前点掉了「等他回」的：只是说一声，不换人。
  if (m.noWait) return
  const people = m.people.filter(p => p.id !== m.fromId)
  const to = [...(people.length > NAMED_LIMIT ? [] : people), ...m.seats]
  if (!to.length && !people.length && parent && !m.toldOnly && (parent.ai || parent.fromId !== m.fromId)) to.push(author(parent))
  for (const p of to) open(item, flow, event, p, 'look', { ask: m.title })
}

const isMine = (t, event) => t.whoId === event.actor.id && !t.agent && t.need === event.need && t.messageId === event.messageId

const steps = {
  said,
  assigned: (item, event, flow) => open(item, flow, event, event.who, 'do', { ask: item.title }),
  withdrawn: (item, event, flow) => clear(item, flow, event, t => sameSeat(t, event.who) && t.need === 'do' && t.messageId === event.messageId, 'withdrawn'),
  reported: (item, event, flow) => clear(item, flow, event, t => sameSeat(t, event.who) && t.need === 'do' && t.messageId === event.messageId, 'human'),
  // 本人点了已阅、贴了表情、答了那句问话：那一条不再等他，也不推给别人。
  answered: (item, event, flow) => clear(item, flow, event, t => t.whoId === event.actor.id && !t.agent && t.need !== 'do' && t.messageId === event.messageId, 'answered'),
  dismissed: (item, event, flow) => clear(item, flow, event, t => t.need !== 'do' && !t.agent && (event.scope === '*' || t.whoId === event.scope), 'dismissed'),
  // 本人在牌上点「知道了」，和点完想反悔。只动他自己那一行；活和「请你定」认各自那条消息上的记录，办完的事认群里那次收尾，都不从这里翻回来。
  putAway: (item, event, flow) => clear(item, flow, event, t => isMine(t, event) && t.need !== 'do', 'dismissed'),
  tookBack: (item, event, flow) => {
    const todo = item.state === 'open' && item.todos.find(t => isMine(t, event) && ['look', 'unblock'].includes(t.need) && t.clearedAt)
    if (!todo) return
    Object.assign(todo, { clearedAt: null, clearedBy: '', clearedHow: '' })
    flow.push({ action: 'reopen', need: todo.need, whoId: todo.whoId, agent: '' })
  },
  recalled: (item, event, flow) => {
    const rootId = item.threadId.includes(':') ? item.threadId.slice(item.threadId.indexOf(':') + 1) : item.threadId
    if (event.messageId && (event.messageId === item.threadId || event.messageId === rootId)) {
      clear(item, flow, event, () => true, 'recalled')
      if (item.state === 'open') {
        Object.assign(item, { state: 'cancelled', endedBy: event.actor.id })
        flow.push({ action: 'end', outcome: 'cancelled' })
      }
      return
    }
    clear(item, flow, event, t => t.messageId === event.messageId, 'recalled')
  },
  // 结的是其中一份活：同一件事里还有别的活开着，就只清这一份。
  ended: (item, event, flow) => item.todos.some(t => !t.clearedAt && t.need === 'do' && t.messageId !== event.messageId)
    ? clear(item, flow, event, t => t.messageId === event.messageId, 'ended') : end(item, flow, event, event.outcome),
  // 收尾是对一个人那条线点的：别人手上还有活，这件事就还开着。
  lineEnded: (item, event, flow) => {
    if (item.todos.some(t => !t.clearedAt && t.need === 'do' && t.whoId !== event.ownerId)) {
      return clear(item, flow, event, t => t.whoId === event.ownerId || (t.forId === event.ownerId && t.need !== 'do'), 'ended')
    }
    end(item, flow, event, 'done')
  },
  // 撤回收起、重新打开：把当时一起清掉的那几行放回来。
  restored: (item, event, flow) => {
    const back = item.todos.filter(t => t.clearedAt && t.clearedHow === event.how && (!event.scope || event.scope === '*' || t.whoId === event.scope))
    if (item.state === 'open' && !back.length) return
    Object.assign(item, { state: 'open', endedBy: '' })
    for (const t of back) Object.assign(t, { clearedAt: null, clearedBy: '', clearedHow: '' })
    flow.push({ action: 'reopen' })
  },
}

/** 把一个动作记到一件事上；返回这一下产生的流水（没有变化就是空的）。 */
export function applyEvent(item, event) {
  const flow = []
  steps[event.type](item, event, flow)
  return flow.map(row => ({ ...row, at: event.at, messageId: event.messageId || '', actorId: event.actor.id,
    actorKind: event.actor.ai ? 'ai' : 'human', actorAgent: event.actor.agent || '', version: item.version }))
}
