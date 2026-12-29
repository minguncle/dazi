import { appError as localizedError } from './i18n/index.mjs'
import { desktopStep } from './desktop-handoff.mjs'
import { withMessageContext } from './message-context.mjs'
import { presenceMarks, dutyPresence, presenceView, changePresence } from './person-presence.mjs'
import { messageOrigin } from './message-origins.mjs'
/**
 * Messages between colleagues: a note, a handover, a hello, with entries of Dazi attached. A message sits in the
 * recipient's inbox until their agent tells them (once) and they open it; an attached entry is shared with them so
 * they can read it, and its original file comes through the message itself.
 * What became of it travels back: the sender's agent tells them once how it ended (handled, or declined, with a line
 * saying what was done), in one conversation only. That it was read shows in the panel, not in the conversation.
 * A person may also write to themselves, naming one of their own agents: a job handed from Claude to Codex, picked up
 * the next time they talk to that agent.
 * Two kinds: a task is to be done and reported back on, and has a task id holding its copies together, even when it
 * goes to one person; a message only lets people know. Sent to several people without saying, it is a task.
 * What still needs someone: a message until it is read, a task until it is reported on or answered. People often
 * answer a task with a plain message instead of a report. A task counts as answered (已回复), with what was said, only
 * when that is plain to see: the reply came straight after it was read (within half an hour, with nothing else sent
 * to that person in between) and says more than "got it"; or the reply, or the message it was given on, names the task
 * by its number. Anything said between the two people about something else leaves the task open: closing a job nobody
 * did is worse than a list that is a little long.
 */
import { createHash, randomUUID } from 'node:crypto'
import { DEFAULT_LOCALE, appError, localeForUser, t } from './i18n/index.mjs'
import { riskMark } from './message-risk.mjs'
import { cardImages, cardText, markdownToPlain, normalizeCard, resolveCardAction } from './rich-message.mjs'
import { SYSTEM, systemName } from './system-identity.mjs'
import { formatFor, isEvent, readBody, readerLocale, renderEvent, systemEvent } from './system-events.mjs'
import { ownerPromisesLater } from './duty-promise.mjs'
import { createDirectDiscussion, createMemoryDiscussionStore, createSqlDiscussionStore } from './task-thread-bridges.mjs'
// The same light touches a group has, between two people: a face on a message, a pat. They never remind anyone.
import { EMOJIS, AGENT_LIGHT_PER_DAY, PAT_GAP_MS, reactionView, dutyAttachmentInfo } from './groups.mjs'

// One send reaches at most this many people, all or none: enough for a whole department, few enough to go out at once.
export const RECIPIENTS_MAX = 100
const BODY_MAX = 4000, ATTACH_MAX = 10, NOTE_MAX = 1000
export const MESSAGE_KINDS = ['task', 'message']
export const MESSAGE_OUTCOMES = ['done', 'declined']
export const AGENTS = ['claude', 'codex', 'dsh', 'antigravity', 'workbuddy', 'doubao']
// How long one conversation keeps an unread message to itself. Past that it was not dealt with there (the session
// never started, the person said "later"), and the next conversation to ask brings it up again.
export const HOLD_MS = 30 * 60 * 1000
// How many messages one listing gives at most, and how far back it looks for what still needs someone.
const LIST_MAX = 100, OPEN_SCAN = 200
// 私聊按人翻历史，一页最多几条（和群聊主窗一页 50 条一样）。
const PEER_PAGE_MAX = 50
// A plain message answers a task only in the sitting the task was read in; later than this it is its own subject.
// Said back to a task, these only say it arrived, not that anything was done.
const ACK = /^(?:.?|\d+|收到了?|已收到|好的?|好嘞|好滴|行|可以|嗯+|哦+|了解|明白|知道了|ok(?:ay)?|got it|roger|棒|赞|谢谢|感谢|辛苦了?)[\s。.!！~～]*$/iu
const AGENT_NAMES = { claude: 'Claude', codex: 'Codex', dsh: 'DeepSeek Harness', antigravity: 'Antigravity', workbuddy: 'WorkBuddy', doubao: 'Doubao' }
const SELF = ['自己', '我', '我自己', 'me', 'self']

export const appFileOf = file => ({ fileId: file.fileId, name: file.fileName ?? file.title ?? 'file', size: Number(file.fileSize) || 0 })
const infoMessage = message => message?.fromId === SYSTEM.id && (message.marks?.info === true || String(message.requestId ?? '').startsWith('group-dissolved:'))

/**
 * What a message says to someone who reads it in `locale` (docs/i18n.md, "System events and stored text"): a card in
 * their words, made from the card itself; what the server worded, kept as an event (system-events.mjs), in their
 * language; anything else, and every record from before, its body as it was written. Without a locale, the body as
 * it is kept.
 */
export function bodyFor(m, locale) {
  if (!locale) return m?.body ?? ''
  const card = m?.marks?.card
  if (card && Array.isArray(card.elements)) return cardText(card, { locale })
  return readBody(locale, m?.marks?.event, m?.body ?? '')
}

export async function migrateMessages(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_messages (
    id CHAR(36) NOT NULL PRIMARY KEY, from_id VARCHAR(128) NOT NULL, from_name VARCHAR(128) NOT NULL,
    to_id VARCHAR(128) NOT NULL, to_name VARCHAR(128) NOT NULL, body TEXT NOT NULL, attachments_json MEDIUMTEXT NULL,
    created_at DATETIME(3) NOT NULL, announced_at DATETIME(3) NULL, read_at DATETIME(3) NULL,
    INDEX idx_kb_messages_to (to_id, created_at), INDEX idx_kb_messages_from (from_id, created_at)) CHARACTER SET utf8mb4`)
  for (const column of ['outcome VARCHAR(16) NULL', 'outcome_agent VARCHAR(16) NULL', 'outcome_note TEXT NULL', 'outcome_at DATETIME(3) NULL', 'reopened_at DATETIME(3) NULL', 'read_told_at DATETIME(3) NULL', 'outcome_told_at DATETIME(3) NULL',
    'from_deleted_at DATETIME(3) NULL', 'to_deleted_at DATETIME(3) NULL', 'to_agent VARCHAR(16) NULL', 'from_agent VARCHAR(16) NULL',
    // One job handed to several people: each has their own message, and task_id is what holds them together.
    'task_id CHAR(36) NULL', 'outcome_attachments_json MEDIUMTEXT NULL',
    // A request id makes server-generated direct notices idempotent across retries.
    'request_id VARCHAR(128) NULL',
    // When the person it is for handed it, from the panel, to one of their own agents to deal with.
    'handed_at DATETIME(3) NULL',
    // Which conversation is offering to deal with it, and since when, so the others do not offer it too.
    'held_by VARCHAR(160) NULL', 'held_at DATETIME(3) NULL',
    // Since when the person it is for (or their agent) has been working on it, and one line on how far it is.
    'working_at DATETIME(3) NULL', 'working_note TEXT NULL', 'working_by VARCHAR(8) NULL',
    // The faces put on it, or whom it pats; who read it first (the person, or their agent), when the person themself
    // saw it in the panel, and when any of this last changed, so the panel refreshes.
    'marks_json MEDIUMTEXT NULL', 'read_by VARCHAR(8) NULL', 'seen_at DATETIME(3) NULL', 'marks_at DATETIME(3) NULL',
    // When the sender themself said 知道了 to how it ended; a changed ending is to be looked at again.
    'outcome_seen_at DATETIME(3) NULL',
    // When the person it is for put it away for themself: no more reminders, and nothing the sender sees.
    'dismissed_at DATETIME(3) NULL']) {
    await pool.query(`ALTER TABLE kb_messages ADD COLUMN ${column}`).catch(error => { if (error?.code !== 'ER_DUP_FIELDNAME') throw error })
  }
  await pool.query('CREATE INDEX idx_kb_messages_task ON kb_messages (task_id)').catch(error => { if (error?.code !== 'ER_DUP_KEYNAME') throw error })
  await pool.query('CREATE UNIQUE INDEX idx_kb_messages_from_request ON kb_messages (from_id,request_id)').catch(error => { if (error?.code !== 'ER_DUP_KEYNAME') throw error })
  // How many light touches one person's agent has made towards another person on one day.
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_message_touches (
    user_id VARCHAR(128) NOT NULL, peer_id VARCHAR(128) NOT NULL, day CHAR(10) NOT NULL, n INT NOT NULL,
    PRIMARY KEY (user_id, peer_id, day)) CHARACTER SET utf8mb4`)
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_message_handoffs (
    message_id CHAR(36) NOT NULL, user_id VARCHAR(128) NOT NULL, agent VARCHAR(16) NOT NULL,
    prompt TEXT NOT NULL, created_at DATETIME(3) NOT NULL,
    PRIMARY KEY (message_id, user_id)
  ) CHARACTER SET utf8mb4`)
}

const EMPTY = { reopenedAt: null, workingAt: null, workingNote: '', workingBy: null, handedAt: null, heldBy: null, heldAt: null, announcedAt: null, readAt: null, readBy: null, seenAt: null, marksAt: null, outcome: null, outcomeAgent: null, outcomeNote: '', outcomeAttachments: [], outcomeAt: null, readToldAt: null, outcomeToldAt: null, outcomeSeenAt: null, fromDeletedAt: null, toDeletedAt: null }

// `locale`: the language of the person it is for, when the sender knows it: a card or an event is handed on in their
// words (the item of their duty is theirs to read); otherwise the body as it was written.
function captured(row, locale) {
  // duty: said by someone's duty (a reply or one of its fixed answers). Such a message is nobody's duty item.
  // task: a task handed to the person, never put with anything else of the conversation.
  return { source: 'dm', id: row.id, from: row.fromId, name: row.fromName, to: row.toId, body: bodyFor(row, locale),
    agent: row.fromAgent, toAgent: row.toAgent, urgent: row.marks?.urgent, duty: Boolean(row.marks?.duty), task: Boolean(row.taskId), taskId: row.taskId ?? null, at: row.createdAt,
    // replyToId: the person answered one message they received from this peer (checked in send); their duty settles that one.
    ...(row.marks?.replyToId && !row.marks?.duty ? { replyToId: row.marks.replyToId } : {}),
    dutyReplyToId: row.marks?.dutyReplyToId, quoted: Boolean(row.marks?.quotedForDuty || row.marks?.dutyReplyToId) }
}
const memoryRecallLocks = new WeakMap()

// The bar over a conversation counts what the person's AI said alone lately, not everything since the start.
const REVIEW_WINDOW_MS = 7 * 86400_000
export function createMemoryMessageStore({ now = () => new Date(), onDutyMessage, origins, presence } = {}) {
  const rows = [], touches = new Map()
  const find = id => rows.find(r => r.id === id)
  return {
    ...createMemoryDiscussionStore(rows, now),
    // quiet: said without asking for anyone's attention (a pat). It is never unread and no agent brings it up.
    // toLocale: the language of the person it is for, for what is handed on to their duty (captured); not kept.
    async add({ quiet, toLocale, origin, human, ...row }, connection) {
      if (row.requestId) {
        const existing = rows.find(item => item.fromId === row.fromId && item.requestId === row.requestId)
        if (existing) return { ...existing }
      }
      const at = now()
      if (presence && row.fromAgent && !human && !quiet && !row.marks?.duty && row.fromId !== row.toId) {
        const since = rows.findLast(r => r.fromId === row.toId && r.toId === row.fromId)?.createdAt
        row.marks = { ...row.marks, ...await presenceMarks(presence, row.fromId, row.fromAgent, origin?.session, since, at) }
      }
      // Looked at again with nothing awaited before the push, as the unique key does it in the database.
      const won = row.requestId && rows.find(item => item.fromId === row.fromId && item.requestId === row.requestId)
      if (won) return { ...won }
      rows.push({ toAgent: null, fromAgent: null, taskId: null, marks: {}, ...row, ...EMPTY, createdAt: at, ...(quiet ? { readAt: at, announcedAt: at } : {}) })
      const saved = { ...rows.at(-1) }
      await origins?.add(row.fromId, row.id, origin, connection)
      await onDutyMessage?.(captured(saved, toLocale), connection)
      return saved
    },
    async replyCandidates(userId, { ids, since, reports }) {
      const matches = (id, at, outcome) => ids.includes(id) || Boolean(since && +at >= +since && (!reports || outcome))
      return rows.flatMap(row => {
        const replyTo = row.marks?.replyToId
        if (row.toId === userId && row.fromId !== userId && replyTo && !row.toDeletedAt && matches(row.id, row.createdAt, false)) {
          return [{ messageId: row.id, originalId: replyTo, fromId: row.fromId, at: row.createdAt }]
        }
        if (row.fromId === userId && row.outcome && !row.fromDeletedAt && matches(row.id, row.outcomeAt, true)) {
          return [{ messageId: row.id, originalId: row.id, fromId: row.toId, at: row.outcomeAt, outcome: row.outcome }]
        }
        return []
      })
    },
    async list(userId, { box = 'inbox', open = false, unread = false, unannounced = false, limit = 20, agent, peer, q, delivery } = {}) {
      const words = String(q ?? '').toLowerCase()
      // A message to oneself has one owner: removed from either side, it is gone from both.
      const received = r => r.toId === userId && !r.toDeletedAt, sentByMe = r => r.fromId === userId && !r.fromDeletedAt && !(r.toId === r.fromId && r.toDeletedAt)
      // The other person of a message: who it went to if this person sent it, who sent it otherwise.
      const other = r => box === 'sent' || (box === 'all' && r.fromId === userId) ? [r.toId, r.toName] : [r.fromId, r.fromName]
      const listTime = r => open ? r.reopenedAt ?? r.createdAt : r.createdAt
      return rows.filter(r => box === 'sent' ? sentByMe(r) : box === 'all' ? received(r) || sentByMe(r) : received(r))
        .filter(r => !peer || other(r)[0] === peer || String(other(r)[1] ?? '').includes(peer))
        .filter(r => !words || `${r.body}\n${r.outcomeNote ?? ''}`.toLowerCase().includes(words))
        // What is meant for one agent is brought up by that agent only; the rest by whichever the person talks to first.
        .filter(r => !delivery || (r.toAgent ? r.toAgent === agent :
          (!delivery.primaryAgent || delivery.primaryAgent === agent) && (!delivery.dutyActive ||
           r.fromId === SYSTEM.id || r.fromId === r.toId || /^(app|bot):/.test(r.fromId) ||
           r.marks?.duty || delivery.excludePeople.includes(r.fromId))))
        .filter(r => (!unread || (!r.readAt && !r.outcome)) && (!unannounced || (!r.announcedAt && !r.outcome && (!r.toAgent || r.toAgent === agent)))).sort((a, b) => listTime(b) - listTime(a)).slice(0, limit).map(r => ({ ...r }))
    },
    /** 和这一个人之间的消息，新的在前。同一毫秒里的几条再按编号排，翻页的位置才稳。 */
    async peerPage(userId, { peerId, before, limit }) {
      const visible = r => peerId === userId ? r.fromId === userId && r.toId === userId && !r.toDeletedAt
        : (r.fromId === userId && r.toId === peerId && !r.fromDeletedAt) || (r.fromId === peerId && r.toId === userId && !r.toDeletedAt)
      return rows.filter(r => visible(r) && (!before || +r.createdAt < before.at || (+r.createdAt === before.at && r.id < before.id)))
        .sort((a, b) => (b.createdAt - a.createdAt) || (a.id < b.id ? 1 : -1)).slice(0, limit).map(r => ({ ...r }))
    },
    async searchDirect(userId, { q, limit = 25 } = {}) {
      const words = String(q ?? '').trim().toLowerCase()
      if (!words) return []
      const capped = Math.max(1, Math.min(50, Math.floor(Number(limit)) || 25))
      const received = r => r.toId === userId && !r.toDeletedAt
      const sentByMe = r => r.fromId === userId && !r.fromDeletedAt && !(r.toId === r.fromId && r.toDeletedAt)
      const hasAttachmentHit = items => (items ?? []).some(a => `${a?.fileName ?? ''}\n${a?.title ?? ''}`.toLowerCase().includes(words))
      const matched = []
      for (const r of rows) {
        if (!(received(r) || sentByMe(r))) continue
        if (infoMessage(r) || r.marks?.pat) continue
        const bodyHit = String(r.body ?? '').toLowerCase().includes(words) || hasAttachmentHit(r.attachments)
        const outcomeHit = String(r.outcomeNote ?? '').toLowerCase().includes(words) || hasAttachmentHit(r.outcomeAttachments)
        if (!bodyHit && !outcomeHit) continue
        const hitAt = (!bodyHit && outcomeHit && r.outcomeAt) ? (+new Date(r.outcomeAt) || 0) : (+new Date(r.createdAt) || 0)
        matched.push({ row: r, hitAt })
      }
      return matched
        .sort((a, b) => (b.hitAt - a.hitAt) || String(b.row.id).localeCompare(String(a.row.id)))
        .slice(0, capped)
        .map(({ row }) => ({ ...row }))
    },
    async searchPeers(userId, { q = '', peerIds = [], includeSelf = false, limit = 20 } = {}) {
      const words = String(q ?? '').trim().toLowerCase()
      const idSet = new Set((peerIds ?? []).filter(Boolean))
      if (!words && !idSet.size && !includeSelf) return []
      const received = r => r.toId === userId && !r.toDeletedAt
      const sentByMe = r => r.fromId === userId && !r.fromDeletedAt && !(r.toId === r.fromId && r.toDeletedAt)
      const byPeer = new Map()
      for (const r of rows) {
        if (!(received(r) || sentByMe(r))) continue
        if (infoMessage(r) || (r.marks?.pat && !String(r.body ?? '').trim())) continue
        const toSelf = r.fromId === r.toId
        const peerId = toSelf ? 'self' : (r.fromId === userId ? r.toId : r.fromId)
        const peerName = toSelf ? 'self' : (r.fromId === userId ? r.toName : r.fromName)
        const hit = toSelf
          ? includeSelf
          : (idSet.has(peerId) || (words && String(peerName ?? '').toLowerCase().includes(words)))
        if (!hit) continue
        const at = +new Date(r.createdAt) || 0
        const prev = byPeer.get(peerId)
        if (!prev || at > prev.lastAt) {
          byPeer.set(peerId, { peerId, peerName: peerName || '', lastAt: at, lastAtDate: r.createdAt, snippet: String(r.body ?? '').slice(0, 120), latestRow: { ...r } })
        }
      }
      return [...byPeer.values()]
        .sort((a, b) => b.lastAt - a.lastAt)
        .slice(0, limit)
        .map(({ peerId, peerName, lastAtDate, snippet, latestRow }) => ({ peerId, peerName, lastAt: lastAtDate, snippet, latestRow }))
    },
    async get(id) { const row = find(id); return row ? { ...row } : null },
    async reviewCandidates(user, peer) {
      const since = +now() - REVIEW_WINDOW_MS
      return rows.filter(r => r.fromId === user && r.toId === peer && !r.fromDeletedAt && +r.createdAt >= since && r.marks?.presence?.kind === 'alone')
    },
    async getMany(ids) { return rows.filter(row => ids.includes(row.id)).map(row => ({ ...row })) },
    /** What these two said to each other before that message, newest first. */
    async earlier(a, b, message, limit) {
      const end = rows.findIndex(row => row.id === message.id)
      return rows.slice(0, end < 0 ? rows.length : end).filter(r => (r.fromId === a && r.toId === b) || (r.fromId === b && r.toId === a))
        .reverse().slice(0, limit).map(row => ({ ...row }))
    },
    async byRequest(fromId, requestId) { const row = rows.find(item => item.fromId === fromId && item.requestId === requestId); return row ? { ...row } : null },
    async countFromToSince(fromId, toId, day) { const start = new Date(`${day}T00:00:00+08:00`); return rows.filter(row => row.fromId === fromId && row.toId === toId && row.createdAt >= start).length },
    async claimAnnouncements(userId, ids, agent) {
      const claimed = new Set()
      for (const row of rows) {
        if (row.toId !== userId || !ids.includes(row.id) || row.announcedAt || row.outcome || (row.toAgent && row.toAgent !== agent)) continue
        row.announcedAt = now()
        claimed.add(row.id)
      }
      return claimed
    },
    async announced(userId, ids) { for (const r of rows) if (r.toId === userId && ids.includes(r.id) && !r.announcedAt) r.announcedAt = now() },
    async dismiss(userId, id) { const r = find(id); if (r?.toId === userId) { r.dismissedAt ??= now(); r.announcedAt ??= r.dismissedAt } },
    // by: whose eyes. An agent reading it for its person is not the person having seen it; that is kept apart.
    async read(userId, id, by = 'agent') {
      const r = find(id)
      if (r?.toId !== userId) return
      if (!r.readAt) { r.readAt = now(); r.readBy = by; r.announcedAt ??= r.readAt }
      if (by === 'human' && !r.seenAt) { r.seenAt = now(); r.marksAt = r.seenAt }
    },
    /** Changes what is marked on a message in one step; `change` answers the new marks, or nothing to leave them. */
    async mark(id, change) {
      const r = find(id)
      if (!r) return
      const next = change(structuredClone(r.marks ?? {}), r.body)
      if (next) Object.assign(r, { marks: next, marksAt: now() })
    },
    /** Puts another card on a message: the card and the words it reads as change together. */
    async setCard(id, card, body) {
      const r = find(id)
      if (!r) return null
      Object.assign(r, { marks: { ...(r.marks ?? {}), card }, body, marksAt: now() })
      return { ...r }
    },
    /** Counts one light touch by this person's agent towards that person today; false when the day's few are used up. */
    async touch(userId, peerId, day, max) {
      const key = [userId, peerId, day].join('\n'), n = touches.get(key) ?? 0
      if (n >= max) return false
      touches.set(key, n + 1)
      return true
    },
    async outcome(userId, id, outcome, note, attachments = [], outcomeAgent = null) { const r = find(id); if (!r || r.toId !== userId || r.outcome === 'cancelled') return false; Object.assign(r, { reopenedAt: null, outcome, outcomeAgent, outcomeNote: note, outcomeAttachments: attachments, outcomeAt: now(), outcomeToldAt: null, outcomeSeenAt: null }); return true },
    async reopen(userId, id) {
      const r = find(id)
      if (r?.toId !== userId || !MESSAGE_OUTCOMES.includes(r.outcome) || r.toDeletedAt) return false
      Object.assign(r, { reopenedAt: now(), dismissedAt: null, outcome: null, outcomeAgent: null, outcomeNote: '', outcomeAttachments: [], outcomeAt: null, outcomeToldAt: null, outcomeSeenAt: null, marksAt: now() })
      if (r.taskId) Object.assign(r, { workingAt: now(), workingNote: '', workingBy: 'human' })
      return true
    },
    // The sender has seen how it ended: nothing left for their agent to tell them about it.
    async seen(userId, id) { const r = find(id); if (r?.fromId === userId && ['done', 'declined'].includes(r.outcome) && !r.outcomeSeenAt) { r.outcomeSeenAt = now(); r.outcomeToldAt ??= r.outcomeSeenAt } },
    async close(userId, id) { const r = find(id); if (!r || r.fromId !== userId || !r.taskId || r.outcome) return false; Object.assign(r, { reopenedAt: null, outcome: 'cancelled', outcomeAt: now(), outcomeToldAt: now() }); return true },
    async byTask(taskId) { return rows.filter(r => r.taskId === taskId).map(r => ({ ...r })) },
    /**
     * The jobs handed to this person whose number starts so, each as the message it reached them by (the newest, should
     * one job ever have reached them twice), looked for among all they got, however long ago. Two at most: enough to
     * tell one job from several, and the jobs are told apart by their numbers, not by how many messages carry them.
     */
    async handed(userId, start) {
      const got = rows.filter(r => r.toId === userId && !r.toDeletedAt && r.taskId?.startsWith(start)).sort((a, b) => +new Date(b.createdAt) - +new Date(a.createdAt))
      return [...new Set(got.map(r => r.taskId))].slice(0, 2).map(taskId => ({ ...got.find(r => r.taskId === taskId) }))
    },
    /** Everything between two people since then, either way, oldest first. */
    async between(a, b, since) {
      return rows.filter(r => ((r.fromId === a && r.toId === b) || (r.fromId === b && r.toId === a)) && r.createdAt >= since)
        .sort((x, y) => (+new Date(x.createdAt) - +new Date(y.createdAt)) || String(x.id).localeCompare(String(y.id)))
        .map(r => ({ ...r }))
    },
    async hand(userId, id, agent, prompt = '') { const r = find(id); if (r?.toId === userId) Object.assign(r, { toAgent: agent, handoffPrompt: prompt, handedAt: now(), announcedAt: null, workingAt: r.workingAt ?? now() }) },
    async handoffPrompt(userId, id) { const r = find(id); return r?.toId === userId ? String(r.handoffPrompt ?? '') : '' },
    async working(userId, id, note, by = 'agent', dutyItem = null) {
      const r = find(id)
      if (r?.toId !== userId || r.outcome || (r.workingAt && (!note || dutyItem))) return
      const at = now()
      if (dutyItem || r.marks?.dutyWorking) r.marks = { ...r.marks, dutyWorking: dutyItem }
      Object.assign(r, { workingAt: at, workingNote: note, workingBy: by, marksAt: at })
    },
    async clearWorking(userId, id, dutyItem = null, replyId = null) {
      const r = find(id)
      if (r?.toId !== userId || r.outcome || !r.workingAt) return
      if (dutyItem && (r.marks?.dutyWorking !== dutyItem || r.handedAt)) return
      if (r.marks?.dutyWorking) r.marks = { ...r.marks, dutyWorking: null, dutyAnswerId: replyId }
      Object.assign(r, { workingAt: null, workingNote: '', workingBy: null, marksAt: now() })
    },
    async receivedByPrefix(userId, prefix) {
      return rows.filter(r => r.toId === userId && !r.toDeletedAt && r.id.startsWith(prefix)).slice(0, 2).map(r => ({ ...r }))
    },
    async findByPrefix(userId, prefix) {
      const hits = rows.filter(r => r.id.startsWith(prefix) && ((r.fromId === userId && !r.fromDeletedAt) || (r.toId === userId && !r.toDeletedAt)))
      if (hits.length > 1) throw appError('FORWARD_INVALID', 400, null, { key: 'messages.forward.ambiguous' })
      return hits[0] ? { ...hits[0] } : null
    },
    async following(userId) {
      return rows.filter(r => r.toId === userId && r.fromId !== r.toId && r.workingAt && r.workingBy === 'human' && !r.outcome && !r.toDeletedAt && !r.dismissedAt)
        .sort((a, b) => +new Date(a.workingAt) - +new Date(b.workingAt)).map(r => ({ ...r }))
    },
    async hold(userId, id, holder, stale, at = now()) {
      const r = find(id)
      if (!r || r.toId !== userId || r.readAt) return null
      if (!r.heldBy || r.heldAt < stale) { Object.assign(r, { heldBy: holder, heldAt: at }); return 'new' }
      return r.heldBy === holder ? 'held' : 'elsewhere'
    },
    async claimWork(userId, id, holder, note = '') {
      const r = find(id)
      if (!r || r.toId !== userId || r.toDeletedAt) return { claimed: false, holder: null, missing: true }
      if (r.marks?.desktopHandoff) return { claimed: false, holder: 'desktop' }
      if (r.outcome || r.dismissedAt) return { claimed: false, holder: r.heldBy || null, outcome: r.outcome || 'dismissed' }
      if (r.heldBy && r.heldBy !== holder) return { claimed: false, holder: r.heldBy }
      const at = now()
      if (r.marks?.dutyWorking) {
        r.marks = { ...r.marks, dutyWorking: null }
        r.workingNote = note
      }
      Object.assign(r, {
        heldBy: holder,
        heldAt: at,
        workingAt: r.workingAt ?? at,
        workingBy: r.workingBy ?? 'agent',
        workingNote: r.workingNote || note,
        marksAt: at,
      })
      return { claimed: true, holder }
    },
    /** How the messages they sent ended, that the sender has not heard yet. */
    async untold(userId, limit = 5) {
      return rows.filter(r => r.fromId === userId && !r.fromDeletedAt && r.outcome && !r.outcomeToldAt).sort((a, b) => b.outcomeAt - a.outcomeAt).slice(0, limit).map(r => ({ ...r }))
    },
    /** Marks one ending as told; true only for the one caller that got there first, so it is told in one place. */
    async claim(userId, id, outcomeAt) {
      const r = find(id)
      if (!r || r.fromId !== userId || !r.outcome || r.outcomeToldAt || +r.outcomeAt !== +outcomeAt) return false
      r.outcomeToldAt = now()
      return true
    },
    async hide(id, side) { const r = find(id); if (r) r[side === 'from' ? 'fromDeletedAt' : 'toDeletedAt'] = now() },
    async purge(id) { const i = rows.findIndex(r => r.id === id); if (i >= 0) rows.splice(i, 1) },
    async purgeIfRecallable(id, predicate, { afterPurge = null } = {}) {
      let locks = memoryRecallLocks.get(rows)
      if (!locks) { locks = new Map(); memoryRecallLocks.set(rows, locks) }
      const prev = locks.get(id) ?? Promise.resolve()
      let release
      const next = new Promise(resolve => { release = resolve })
      const tail = prev.then(() => next)
      locks.set(id, tail)
      await prev
      try {
        const cur = find(id)
        if (!cur) return { status: 'gone' }
        if (cur.toDeletedAt) {
          const snap = { ...cur }
          if (afterPurge) await afterPurge(snap, this)
          const i = rows.findIndex(r => r.id === id)
          if (i >= 0) rows.splice(i, 1)
          return { status: 'both_deleted', row: snap }
        }
        const ok = await predicate({ ...cur }, this)
        if (!ok) return { status: 'conflict', row: { ...cur } }
        const again = find(id)
        if (!again) return { status: 'gone' }
        if (again.toDeletedAt) {
          const snap = { ...again }
          if (afterPurge) await afterPurge(snap, this)
          const i = rows.findIndex(r => r.id === id)
          if (i >= 0) rows.splice(i, 1)
          return { status: 'both_deleted', row: snap }
        }
        const recheck = await predicate({ ...again }, this)
        if (!recheck) return { status: 'conflict', row: { ...again } }
        const snap = { ...again }
        if (afterPurge) await afterPurge(snap, this)
        const i = rows.findIndex(r => r.id === id)
        if (i >= 0) rows.splice(i, 1)
        return { status: 'purged', row: snap }
      } finally {
        release()
        if (locks.get(id) === tail) locks.delete(id)
      }
    },
    async stamp(userId) {
      const at = value => value ? +new Date(value) : 0
      return ['toId', 'fromId'].map(side => {
        const mine = rows.filter(r => r[side] === userId)
        return [mine.length, ...STAMP_FIELDS.map(field => Math.max(0, ...mine.map(r => at(r[field]))))].join('.')
      }).join('-')
    },
  }
}

/** What moves when anything happens to a person's messages: one arrives, is read, handled, handed on or deleted. */
const STAMP_FIELDS = ['createdAt', 'readAt', 'outcomeAt', 'handedAt', 'workingAt', 'fromDeletedAt', 'toDeletedAt', 'marksAt', 'outcomeSeenAt']

// inTransaction: `pool` is one connection inside a transaction that is already open (the duty path below).
export function createMessageStore(pool, onDutyMessage, { inTransaction = false, origins, presence } = {}) {
  const marksIn = text => { try { return JSON.parse(text || '{}') ?? {} } catch { return {} } }
  const view = r => ({ id: r.id, fromId: r.from_id, fromName: r.from_name, toId: r.to_id, toName: r.to_name, body: r.body,
    attachments: (() => { try { return JSON.parse(r.attachments_json || '[]') } catch { return [] } })(), toAgent: r.to_agent ?? null, fromAgent: r.from_agent ?? null, createdAt: r.created_at, announcedAt: r.announced_at, readAt: r.read_at,
    handedAt: r.handed_at ?? null, workingAt: r.working_at ?? null, workingNote: r.working_note ?? '', workingBy: r.working_by ?? null, heldBy: r.held_by ?? null, heldAt: r.held_at ?? null, taskId: r.task_id ?? null, outcomeAttachments: (() => { try { return JSON.parse(r.outcome_attachments_json || '[]') } catch { return [] } })(),
    reopenedAt: r.reopened_at ?? null, outcome: r.outcome ?? null, outcomeAgent: r.outcome_agent ?? null, outcomeNote: r.outcome_note ?? '', outcomeAt: r.outcome_at ?? null, readToldAt: r.read_told_at ?? null, outcomeToldAt: r.outcome_told_at ?? null,
    fromDeletedAt: r.from_deleted_at ?? null, toDeletedAt: r.to_deleted_at ?? null,
    marks: marksIn(r.marks_json), readBy: r.read_by ?? null, seenAt: r.seen_at ?? null, marksAt: r.marks_at ?? null, outcomeSeenAt: r.outcome_seen_at ?? null, requestId: r.request_id ?? null, dismissedAt: r.dismissed_at ?? null })
  return {
    ...createSqlDiscussionStore(pool, view, c => createMessageStore(c, onDutyMessage, { inTransaction: true, origins, presence })),
    // quiet: said without asking for anyone's attention (a pat). It is never unread and no agent brings it up.
    // toLocale: the language of the person it is for, for what is handed on to their duty (captured); not kept.
    async add({ quiet, toLocale, origin, human, ...row }, onInserted) {
      const capture = onDutyMessage && row.fromId !== SYSTEM.id && !/^(?:app|bot):/.test(row.fromId)
      if ((capture || origin && origins) && !inTransaction) {
        const c = await pool.getConnection()
        try {
          for (let attempt = 0; ; attempt++) {
            await c.beginTransaction()
            try {
              const saved = await createMessageStore(c, null, { inTransaction: true, origins, presence }).add({ quiet, origin, human, ...row }, capture ? msg => onDutyMessage(captured(msg, toLocale), c) : undefined)
              await c.commit()
              return saved
            } catch (error) {
              await c.rollback()
              // A deadlock rolls back the message and its duty item together.
              if (error.code !== 'ER_LOCK_DEADLOCK' || attempt >= 2) throw error
            }
          }
        } finally { c.release() }
      }
      const at = new Date(), born = quiet ? at : null
      if (row.requestId) {
        const [existing] = await pool.query('SELECT * FROM kb_messages WHERE from_id=? AND request_id=? LIMIT 1', [row.fromId, row.requestId])
        if (existing[0]) return view(existing[0])
      }
      if (presence && row.fromAgent && !human && !quiet && !row.marks?.duty && row.fromId !== row.toId) {
        const [[last]] = await pool.query('SELECT created_at FROM kb_messages WHERE from_id=? AND to_id=? ORDER BY created_at DESC LIMIT 1', [row.toId, row.fromId])
        row.marks = { ...row.marks, ...await presenceMarks(presence, row.fromId, row.fromAgent, origin?.session, last?.created_at, at, pool) }
      }
      try {
        await pool.query('INSERT INTO kb_messages (id,from_id,from_name,to_id,to_name,body,attachments_json,created_at,request_id,to_agent,from_agent,task_id,marks_json,read_at,announced_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
          [row.id, row.fromId, row.fromName, row.toId, row.toName, row.body, JSON.stringify(row.attachments ?? []), at, row.requestId ?? null, row.toAgent ?? null, row.fromAgent ?? null, row.taskId ?? null,
          row.marks ? JSON.stringify(row.marks) : null, born, born])
      } catch (error) {
        if (!row.requestId || error?.code !== 'ER_DUP_ENTRY') throw error
        // Inside a transaction (REPEATABLE READ) a plain read still sees the snapshot of the first look, from before
        // the other insert was committed: only a locking read sees the row that won.
        const [existing] = await pool.query(`SELECT * FROM kb_messages WHERE from_id=? AND request_id=? LIMIT 1${inTransaction ? ' FOR UPDATE' : ''}`, [row.fromId, row.requestId])
        if (existing[0]) return view(existing[0])
        throw error
      }
      const saved = { toAgent: null, fromAgent: null, taskId: null, marks: {}, ...row, ...EMPTY, createdAt: at, ...(quiet ? { readAt: at, announcedAt: at } : {}) }
      await origins?.add(row.fromId, row.id, origin, pool)
      if (onInserted) await onInserted(saved)
      else if (capture) await onDutyMessage(captured(saved, toLocale), pool)
      return saved
    },
    async replyCandidates(userId, { ids, since, reports }) {
      const byId = ids.length ? 'm.id IN (?)' : 'FALSE'
      const byTime = column => since ? `m.${column}>=?` : 'FALSE'
      const replies = `SELECT m.id AS messageId,o.message_id AS originalId,m.from_id AS fromId,m.created_at AS eventAt,NULL AS outcome
        FROM kb_messages m JOIN kb_message_origins o ON o.message_id=JSON_UNQUOTE(JSON_EXTRACT(m.marks_json,'$.replyToId'))
        WHERE o.user_id=? AND m.to_id=? AND m.from_id<>m.to_id AND m.to_deleted_at IS NULL AND (${byId} OR ${reports ? 'FALSE' : byTime('created_at')})`
      const outcomes = `SELECT m.id AS messageId,o.message_id AS originalId,m.to_id AS fromId,m.outcome_at AS eventAt,m.outcome
        FROM kb_message_origins o JOIN kb_messages m ON m.id=o.message_id
        WHERE o.user_id=? AND m.from_id=? AND m.from_deleted_at IS NULL AND m.outcome IS NOT NULL AND (${byId} OR ${byTime('outcome_at')})`
      const idArgs = ids.length ? [ids] : []
      const [rows] = await pool.query(`${replies} UNION ALL ${outcomes} ORDER BY eventAt DESC LIMIT 100`,
        [userId, userId, ...idArgs, ...(since && !reports ? [since] : []), userId, userId, ...idArgs, ...(since ? [since] : [])])
      return rows.map(({ eventAt, ...row }) => ({ ...row, at: eventAt }))
    },
    async list(userId, { box = 'inbox', open = false, unread = false, unannounced = false, limit = 20, agent, peer, q, delivery } = {}) {
      const like = text => `%${String(text).replace(/[\\%_]/g, '\\$&')}%`
      // A message to oneself has one owner: removed from either side, it is gone from both.
      const sentByMe = 'from_id=? AND from_deleted_at IS NULL AND NOT (to_id=from_id AND to_deleted_at IS NOT NULL)'
      const where = [box === 'sent' ? sentByMe : box === 'all' ? `((to_id=? AND to_deleted_at IS NULL) OR (${sentByMe}))` : 'to_id=? AND to_deleted_at IS NULL']
      const args = box === 'all' ? [userId, userId] : [userId]
      if (unread) where.push('read_at IS NULL AND outcome IS NULL')
      if (unannounced) { where.push('announced_at IS NULL AND outcome IS NULL AND (to_agent IS NULL OR to_agent=?)'); args.push(String(agent ?? '')) }
      if (delivery) {
        const ordinary = delivery.primaryAgent && delivery.primaryAgent !== agent ? 'FALSE' : delivery.dutyActive
          ? `(from_id=? OR from_id=to_id OR from_id LIKE 'app:%' OR from_id LIKE 'bot:%' OR JSON_EXTRACT(marks_json, '$.duty') IS NOT NULL${delivery.excludePeople.length ? ' OR from_id IN (?)' : ''})`
          : 'TRUE'
        where.push(`(to_agent=? OR (to_agent IS NULL AND ${ordinary}))`)
        args.push(agent ?? '')
        if (delivery.dutyActive && ordinary !== 'FALSE') {
          args.push(SYSTEM.id)
          if (delivery.excludePeople.length) args.push(delivery.excludePeople)
        }
      }
      // The other person, by id or by part of the name the message carries.
      if (peer && box === 'all') { where.push('((from_id=? AND (to_id=? OR to_name LIKE ?)) OR (from_id<>? AND (from_id=? OR from_name LIKE ?)))'); args.push(userId, peer, like(peer), userId, peer, like(peer)) }
      else if (peer) { where.push(box === 'sent' ? '(to_id=? OR to_name LIKE ?)' : '(from_id=? OR from_name LIKE ?)'); args.push(peer, like(peer)) }
      if (q) { where.push('(body LIKE ? OR outcome_note LIKE ?)'); args.push(like(q), like(q)) }
      const [rows] = await pool.query(`SELECT * FROM kb_messages WHERE ${where.join(' AND ')} ORDER BY ${open ? 'COALESCE(reopened_at,created_at)' : 'created_at'} DESC LIMIT ?`, [...args, Number(limit)])
      return rows.map(view)
    },
    async peerPage(userId, { peerId, before, limit }) {
      const older = before ? ' AND (created_at<? OR (created_at=? AND id<?))' : ''
      const olderArgs = before ? [new Date(before.at), new Date(before.at), before.id] : []
      // 自己发出的和对方发来的各取一页再合：两边都能顺着索引 (from_id, created_at) 从新往旧读，不用把整段往来全排一遍。
      const sides = peerId === userId ? [[userId, userId, 'to_deleted_at']] : [[userId, peerId, 'from_deleted_at'], [peerId, userId, 'to_deleted_at']]
      const [rows] = await pool.query(`${sides.map(([, , deleted]) => `(SELECT * FROM kb_messages WHERE from_id=? AND to_id=? AND ${deleted} IS NULL${older}
        ORDER BY created_at DESC,id DESC LIMIT ?)`).join(' UNION ALL ')} ORDER BY created_at DESC,id DESC LIMIT ?`,
      [...sides.flatMap(([from, to]) => [from, to, ...olderArgs, limit]), limit])
      return rows.map(view)
    },
    async searchDirect(userId, { q, limit = 25 } = {}) {
      const words = String(q ?? '').trim().toLowerCase()
      if (!words) return []
      const capped = Math.max(1, Math.min(50, Math.floor(Number(limit)) || 25))
      const like = `%${String(q).trim().replace(/[\\%_]/g, '\\$&')}%`
      const sentByMe = 'from_id=? AND from_deleted_at IS NULL AND NOT (to_id=from_id AND to_deleted_at IS NOT NULL)'
      const notPatSql = `(marks_json IS NULL OR JSON_EXTRACT(marks_json, '$.pat') IS NULL OR JSON_TYPE(JSON_EXTRACT(marks_json, '$.pat')) = 'NULL')`
      const upperExpr = 'GREATEST(created_at, COALESCE(outcome_at, created_at))'
      const batchSize = Math.min(100, Math.max(capped * 3, 40))
      const hasAttachmentHit = items => (items ?? []).some(a => `${a?.fileName ?? ''}\n${a?.title ?? ''}`.toLowerCase().includes(words))
      const matched = []
      const compareHit = (a, b) => (b.hitAt - a.hitAt) || String(b.row.id).localeCompare(String(a.row.id))
      let cursorUpperAt = null, cursorId = null, done = false
      while (!done) {
        const cursorSql = cursorUpperAt ? ` AND (${upperExpr} < ? OR (${upperExpr} = ? AND id < ?))` : ''
        const args = cursorUpperAt
          ? [userId, userId, like, like, like, like, like, like, cursorUpperAt, cursorUpperAt, cursorId, batchSize]
          : [userId, userId, like, like, like, like, like, like, batchSize]
        const [rows] = await pool.query(
          `SELECT *, ${upperExpr} AS upper_at FROM kb_messages
           WHERE ((to_id=? AND to_deleted_at IS NULL) OR (${sentByMe}))
             AND ${notPatSql}
             AND (body LIKE ?
               OR outcome_note LIKE ?
               OR EXISTS (
                 SELECT 1 FROM JSON_TABLE(
                   CASE WHEN JSON_VALID(attachments_json) AND JSON_TYPE(attachments_json) = 'ARRAY' THEN attachments_json ELSE '[]' END,
                   '$[*]' COLUMNS (
                     file_name TEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci PATH '$.fileName' NULL ON ERROR,
                     title TEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci PATH '$.title' NULL ON ERROR
                   )
                 ) AS jt WHERE jt.file_name LIKE ? OR jt.title LIKE ?
               )
               OR EXISTS (
                 SELECT 1 FROM JSON_TABLE(
                   CASE WHEN JSON_VALID(outcome_attachments_json) AND JSON_TYPE(outcome_attachments_json) = 'ARRAY' THEN outcome_attachments_json ELSE '[]' END,
                   '$[*]' COLUMNS (
                     file_name TEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci PATH '$.fileName' NULL ON ERROR,
                     title TEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci PATH '$.title' NULL ON ERROR
                   )
                 ) AS ojt WHERE ojt.file_name LIKE ? OR ojt.title LIKE ?
               ))${cursorSql}
           ORDER BY upper_at DESC, id DESC LIMIT ?`,
          args
        )
        if (!rows.length) break
        for (const raw of rows) {
          const upperMs = +new Date(raw.upper_at) || 0
          if (matched.length >= capped && upperMs < matched[capped - 1].hitAt) {
            done = true
            break
          }
          const r = view(raw)
          if (infoMessage(r) || r.marks?.pat) continue
          const bodyHit = String(r.body ?? '').toLowerCase().includes(words) || hasAttachmentHit(r.attachments)
          const outcomeHit = String(r.outcomeNote ?? '').toLowerCase().includes(words) || hasAttachmentHit(r.outcomeAttachments)
          if (!bodyHit && !outcomeHit) continue
          const hitAt = (!bodyHit && outcomeHit && r.outcomeAt) ? (+new Date(r.outcomeAt) || 0) : (+new Date(r.createdAt) || 0)
          matched.push({ row: r, hitAt })
          matched.sort(compareHit)
          if (matched.length > capped) matched.length = capped
        }
        if (done || rows.length < batchSize) break
        const last = rows[rows.length - 1]
        cursorUpperAt = last.upper_at
        cursorId = last.id
      }
      return matched.map(({ row }) => row)
    },
    async searchPeers(userId, { q = '', peerIds = [], includeSelf = false, limit = 20 } = {}) {
      const text = String(q ?? '').trim()
      const ids = [...new Set((peerIds ?? []).map(id => String(id ?? '').trim()).filter(Boolean))]
      if (!text && !ids.length && !includeSelf) return []
      const capped = Math.max(1, Math.min(30, Math.floor(Number(limit)) || 20))
      const sentByMe = 'from_id=? AND from_deleted_at IS NULL AND NOT (to_id=from_id AND to_deleted_at IS NOT NULL)'
      const notNoise = `NOT (from_id='${SYSTEM.id}' AND (COALESCE(JSON_EXTRACT(marks_json,'$.info'), CAST('false' AS JSON)) = CAST('true' AS JSON) OR COALESCE(request_id,'') LIKE 'group-dissolved:%')) AND NOT (JSON_EXTRACT(marks_json,'$.pat') IS NOT NULL AND TRIM(COALESCE(body,''))='')`
      const queryPeerGroups = async (conds, condArgs) => {
        if (!conds.length) return []
        const [rows] = await pool.query(
          `SELECT CASE WHEN from_id=to_id THEN 'self' WHEN from_id=? THEN to_id ELSE from_id END AS peer_id,
                  MAX(created_at) AS last_at
           FROM kb_messages
           WHERE ((to_id=? AND to_deleted_at IS NULL) OR (${sentByMe}))
             AND ${notNoise}
             AND (${conds.join(' OR ')})
           GROUP BY peer_id
           ORDER BY last_at DESC
           LIMIT ?`,
          [userId, userId, userId, ...condArgs, capped]
        )
        return rows
      }
      const baseConds = []
      const baseArgs = []
      if (text) {
        const like = `%${text.replace(/[\\%_]/g, '\\$&')}%`
        baseConds.push('(from_id=? AND from_id<>to_id AND to_name LIKE ?)')
        baseArgs.push(userId, like)
        baseConds.push('(to_id=? AND from_id<>to_id AND from_name LIKE ?)')
        baseArgs.push(userId, like)
      }
      if (includeSelf) {
        baseConds.push('(from_id=? AND to_id=?)')
        baseArgs.push(userId, userId)
      }
      let groups = []
      if (ids.length <= 1000) {
        const conds = [...baseConds]
        const args = [...baseArgs]
        if (ids.length) {
          conds.push('(from_id=? AND to_id IN (?))')
          args.push(userId, ids)
          conds.push('(to_id=? AND from_id IN (?))')
          args.push(userId, ids)
        }
        groups = await queryPeerGroups(conds, args)
      } else {
        const bestByPeer = new Map()
        const absorb = rows => {
          for (const g of rows) {
            const at = +new Date(g.last_at) || 0
            const prev = bestByPeer.get(g.peer_id)
            if (!prev || at > prev.at) bestByPeer.set(g.peer_id, { peer_id: g.peer_id, last_at: g.last_at, at })
          }
        }
        if (baseConds.length) absorb(await queryPeerGroups(baseConds, baseArgs))
        for (let i = 0; i < ids.length; i += 1000) {
          const chunk = ids.slice(i, i + 1000)
          absorb(await queryPeerGroups(
            ['(from_id=? AND to_id IN (?))', '(to_id=? AND from_id IN (?))'],
            [userId, chunk, userId, chunk]
          ))
        }
        groups = [...bestByPeer.values()].sort((a, b) => b.at - a.at).slice(0, capped)
      }
      if (!groups.length) return []
      const out = []
      for (const g of groups) {
        const isSelf = g.peer_id === 'self'
        const [latest] = await pool.query(
          isSelf
            ? `SELECT * FROM kb_messages WHERE from_id=? AND to_id=? AND from_deleted_at IS NULL AND to_deleted_at IS NULL AND ${notNoise} ORDER BY created_at DESC, id DESC LIMIT 1`
            : `SELECT * FROM kb_messages WHERE (((to_id=? AND from_id=? AND to_deleted_at IS NULL) OR (from_id=? AND to_id=? AND from_deleted_at IS NULL)) AND ${notNoise}) ORDER BY created_at DESC, id DESC LIMIT 1`,
          isSelf ? [userId, userId] : [userId, g.peer_id, userId, g.peer_id]
        )
        if (!latest[0]) continue
        const m = view(latest[0])
        out.push({
          peerId: g.peer_id,
          peerName: isSelf ? 'self' : (m.fromId === userId ? m.toName : m.fromName),
          lastAt: m.createdAt,
          snippet: String(m.body ?? '').slice(0, 120),
          latestRow: m,
        })
      }
      return out
    },
    async get(id) { const [rows] = await pool.query('SELECT * FROM kb_messages WHERE id=?', [id]); return rows[0] ? view(rows[0]) : null },
    // One read for many, by primary key.
    async reviewCandidates(user, peer) {
      const [rows] = await pool.query(`SELECT id, body, marks_json FROM kb_messages
        WHERE from_id=? AND to_id=? AND from_deleted_at IS NULL AND created_at >= ?
        AND JSON_UNQUOTE(JSON_EXTRACT(marks_json, '$.presence.kind'))='alone' ORDER BY created_at, id`, [user, peer, new Date(Date.now() - REVIEW_WINDOW_MS)])
      return rows.map(r => ({ id: r.id, body: r.body, marks: marksIn(r.marks_json) }))
    },
    async getMany(ids) {
      if (!ids.length) return []
      const [rows] = await pool.query('SELECT * FROM kb_messages WHERE id IN (?)', [ids])
      return rows.map(view)
    },
    async earlier(a, b, message, limit) {
      const [rows] = await pool.query('SELECT * FROM kb_messages WHERE ((from_id=? AND to_id=?) OR (from_id=? AND to_id=?)) AND created_at<=? AND id<>? ORDER BY created_at DESC LIMIT ?',
        [a, b, b, a, new Date(message.createdAt), message.id, Number(limit)])
      return rows.map(view)
    },
    async byRequest(fromId, requestId) { const [rows] = await pool.query('SELECT * FROM kb_messages WHERE from_id=? AND request_id=? LIMIT 1', [fromId, requestId]); return rows[0] ? view(rows[0]) : null },
    async countFromToSince(fromId, toId, day) { const [rows] = await pool.query('SELECT COUNT(*) n FROM kb_messages WHERE from_id=? AND to_id=? AND created_at>=?', [fromId, toId, new Date(`${day}T00:00:00+08:00`)]); return Number(rows[0]?.n || 0) },
    async claimAnnouncements(userId, ids, agent) {
      const claimed = new Set()
      for (const id of ids) {
        const [result] = await pool.execute(`UPDATE kb_messages SET announced_at=? WHERE id=? AND to_id=?
          AND announced_at IS NULL AND outcome IS NULL AND to_deleted_at IS NULL AND (to_agent IS NULL OR to_agent=?)`, [new Date(), id, userId, agent])
        if (result.affectedRows) claimed.add(id)
      }
      return claimed
    },
    async announced(userId, ids) { if (ids.length) await pool.query('UPDATE kb_messages SET announced_at=? WHERE to_id=? AND id IN (?) AND announced_at IS NULL', [new Date(), userId, ids]) },
    async dismiss(userId, id) { const at = new Date(); await pool.query('UPDATE kb_messages SET dismissed_at=COALESCE(dismissed_at,?), announced_at=COALESCE(announced_at,?) WHERE id=? AND to_id=?', [at, at, id, userId]) },
    // by: whose eyes. An agent reading it for its person is not the person having seen it; that is kept apart.
    async read(userId, id, by = 'agent') {
      const at = new Date()
      await pool.query('UPDATE kb_messages SET read_at=?, read_by=?, announced_at=COALESCE(announced_at,?) WHERE id=? AND to_id=? AND read_at IS NULL', [at, by, at, id, userId])
      if (by === 'human') await pool.query('UPDATE kb_messages SET seen_at=?, marks_at=? WHERE id=? AND to_id=? AND seen_at IS NULL', [at, at, id, userId])
    },
    // The row is locked while its marks change: two people putting a face on one message at once both keep theirs.
    async mark(id, change) {
      const runOn = async c => {
        const [rows] = await c.query('SELECT marks_json, body FROM kb_messages WHERE id=? FOR UPDATE', [id])
        const next = rows[0] && change(marksIn(rows[0].marks_json), rows[0].body)
        if (next) await c.query('UPDATE kb_messages SET marks_json=?, marks_at=? WHERE id=?', [JSON.stringify(next), new Date(), id])
      }
      if (inTransaction || typeof pool.getConnection !== 'function') return runOn(pool)
      const c = await pool.getConnection()
      try {
        await c.beginTransaction()
        await runOn(c)
        await c.commit()
      } catch (error) {
        await c.rollback()
        throw error
      } finally {
        c.release()
      }
    },
    async setCard(id, card, body) {
      const c = await pool.getConnection()
      try {
        await c.beginTransaction()
        const [rows] = await c.query('SELECT marks_json FROM kb_messages WHERE id=? FOR UPDATE', [id])
        if (rows[0]) await c.query('UPDATE kb_messages SET marks_json=?, body=?, marks_at=? WHERE id=?', [JSON.stringify({ ...marksIn(rows[0].marks_json), card }), body, new Date(), id])
        await c.commit()
      } catch (error) {
        await c.rollback()
        throw error
      } finally {
        c.release()
      }
      const [rows] = await pool.query('SELECT * FROM kb_messages WHERE id=?', [id])
      return rows[0] ? view(rows[0]) : null
    },
    // One conditional UPDATE: of two touches at once, only as many as the day still allows get through.
    async touch(userId, peerId, day, max) {
      await pool.query('INSERT IGNORE INTO kb_message_touches (user_id,peer_id,day,n) VALUES (?,?,?,0)', [userId, peerId, day])
      const [result] = await pool.query('UPDATE kb_message_touches SET n=n+1 WHERE user_id=? AND peer_id=? AND day=? AND n<?', [userId, peerId, day, max])
      return result?.affectedRows === 1
    },
    async outcome(userId, id, outcome, note, attachments = [], outcomeAgent = null) { const [result] = await pool.query("UPDATE kb_messages SET reopened_at=NULL, outcome=?, outcome_agent=?, outcome_note=?, outcome_attachments_json=?, outcome_at=?, outcome_told_at=NULL, outcome_seen_at=NULL WHERE id=? AND to_id=? AND (outcome IS NULL OR outcome IN ('done','declined'))", [outcome, outcomeAgent, note, JSON.stringify(attachments), new Date(), id, userId]); return result?.affectedRows === 1 },
    // The sender has seen how it ended: nothing left for their agent to tell them about it.
    async reopen(userId, id) {
      const at = new Date()
      const [result] = await pool.query(`UPDATE kb_messages SET reopened_at=?, dismissed_at=NULL, outcome=NULL, outcome_agent=NULL, outcome_note=NULL, outcome_attachments_json=NULL,
        outcome_at=NULL, outcome_told_at=NULL, outcome_seen_at=NULL, marks_at=?,
        working_at=IF(task_id IS NULL,working_at,?), working_note=IF(task_id IS NULL,working_note,NULL), working_by=IF(task_id IS NULL,working_by,'human')
        WHERE id=? AND to_id=? AND to_deleted_at IS NULL AND outcome IN ('done','declined')`, [at, at, at, id, userId])
      return result.affectedRows === 1
    },
    async seen(userId, id) { const at = new Date(); await pool.query("UPDATE kb_messages SET outcome_seen_at=?, outcome_told_at=COALESCE(outcome_told_at,?) WHERE id=? AND from_id=? AND outcome IN ('done','declined') AND outcome_seen_at IS NULL", [at, at, id, userId]) },
    async close(userId, id) { const at = new Date(); const [result] = await pool.query("UPDATE kb_messages SET reopened_at=NULL, outcome='cancelled', outcome_at=?, outcome_told_at=? WHERE id=? AND from_id=? AND task_id IS NOT NULL AND outcome IS NULL", [at, at, id, userId]); return result?.affectedRows === 1 },
    async byTask(taskId, { all = false } = {}) {
      const [rows] = await pool.query(`SELECT * FROM kb_messages WHERE task_id=? ORDER BY created_at, to_name${all ? '' : ' LIMIT 100'}${all && inTransaction ? ' FOR UPDATE' : ''}`, [taskId])
      return rows.map(view)
    },
    // `start` is hex and dashes only (checked by the caller), so it carries no LIKE wildcard; the index on task_id serves it.
    // The numbers are counted first, two at most: a capped list of rows would say nothing of how many jobs they belong to.
    async handed(userId, start) {
      const [jobs] = await pool.query('SELECT DISTINCT task_id AS taskId FROM kb_messages WHERE task_id LIKE ? AND to_id=? AND to_deleted_at IS NULL LIMIT 2', [`${start}%`, userId])
      const found = []
      for (const { taskId } of jobs) {
        const [rows] = await pool.query('SELECT * FROM kb_messages WHERE task_id=? AND to_id=? AND to_deleted_at IS NULL ORDER BY created_at DESC LIMIT 1', [taskId, userId])
        if (rows[0]) found.push(view(rows[0]))
      }
      return found
    },
    async between(a, b, since) {
      const batchSize = 1000
      const all = []
      let cursorAt = null, cursorId = null
      for (;;) {
        const cursorSql = cursorAt ? ' AND (created_at > ? OR (created_at = ? AND id > ?))' : ''
        const args = cursorAt
          ? [a, b, b, a, since, cursorAt, cursorAt, cursorId, batchSize]
          : [a, b, b, a, since, batchSize]
        const [rows] = await pool.query(
          `SELECT * FROM kb_messages WHERE ((from_id=? AND to_id=?) OR (from_id=? AND to_id=?)) AND created_at>=?${cursorSql} ORDER BY created_at ASC, id ASC LIMIT ?`,
          args
        )
        for (const row of rows) all.push(view(row))
        if (rows.length < batchSize) break
        const last = rows[rows.length - 1]
        cursorAt = last.created_at
        cursorId = last.id
      }
      return all
    },
    async hand(userId, id, agent, prompt = '') {
      const at = new Date()
      await pool.query('UPDATE kb_messages SET to_agent=?, handed_at=?, announced_at=NULL, working_at=COALESCE(working_at,?) WHERE id=? AND to_id=?', [agent, at, at, id, userId])
      if (prompt) await pool.query('INSERT INTO kb_message_handoffs (message_id,user_id,agent,prompt,created_at) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE agent=VALUES(agent),prompt=VALUES(prompt),created_at=VALUES(created_at)', [id, userId, agent, prompt, at])
      else await pool.query('DELETE FROM kb_message_handoffs WHERE message_id=? AND user_id=?', [id, userId])
    },
    async handoffPrompt(userId, id) { const [rows] = await pool.query('SELECT prompt FROM kb_message_handoffs WHERE message_id=? AND user_id=?', [id, userId]); return rows[0]?.prompt ?? '' },
    async working(userId, id, note, by = 'agent', dutyItem = null) {
      const at = new Date()
      await pool.query(`UPDATE kb_messages SET working_at=?, working_note=?, working_by=?, marks_at=?,
        marks_json=IF(? IS NULL, JSON_REMOVE(marks_json,'$.dutyWorking'), JSON_SET(COALESCE(marks_json,'{}'),'$.dutyWorking',?))
        WHERE id=? AND to_id=? AND outcome IS NULL AND (working_at IS NULL OR ?=1)`,
      [at, note, by, at, dutyItem, dutyItem, id, userId, Boolean(note && !dutyItem)])
    },
    async clearWorking(userId, id, dutyItem = null, replyId = null) {
      await pool.query(`UPDATE kb_messages SET working_at=NULL, working_note=NULL, working_by=NULL, marks_at=?,
        marks_json=IF(? IS NULL, JSON_REMOVE(marks_json,'$.dutyWorking'),
          JSON_SET(JSON_REMOVE(marks_json,'$.dutyWorking'),'$.dutyAnswerId',?))
        WHERE id=? AND to_id=? AND outcome IS NULL AND working_at IS NOT NULL
          AND (? IS NULL OR (handed_at IS NULL AND JSON_UNQUOTE(JSON_EXTRACT(marks_json,'$.dutyWorking'))=?))`,
      [new Date(), replyId, replyId, id, userId, dutyItem, dutyItem])
    },
    // As the memory store's: read by the recipient's index (to_id), at most so many.
    async receivedByPrefix(userId, prefix) {
      const [rows] = await pool.query('SELECT * FROM kb_messages WHERE id LIKE ? AND to_id=? AND to_deleted_at IS NULL LIMIT 2',
        [`${prefix}%`, userId])
      return rows.map(view)
    },
    async findByPrefix(userId, prefix) {
      const [rows] = await pool.query(
        'SELECT * FROM kb_messages WHERE id LIKE ? AND ((from_id=? AND from_deleted_at IS NULL) OR (to_id=? AND to_deleted_at IS NULL)) LIMIT 2',
        [`${prefix}%`, userId, userId],
      )
      if (rows.length > 1) throw appError('FORWARD_INVALID', 400, null, { key: 'messages.forward.ambiguous' })
      return rows[0] ? view(rows[0]) : null
    },
    async following(userId) {
      const [rows] = await pool.query(`SELECT * FROM kb_messages WHERE to_id=? AND from_id<>to_id AND working_at IS NOT NULL AND working_by='human'
        AND outcome IS NULL AND to_deleted_at IS NULL AND dismissed_at IS NULL ORDER BY working_at,id LIMIT 200`, [userId])
      return rows.map(view)
    },
    // One conditional UPDATE: of two conversations asking at once, only the one whose UPDATE hits the row gets 'new'.
    async hold(userId, id, holder, stale, at = new Date()) {
      const [result] = await pool.query('UPDATE kb_messages SET held_by=?, held_at=? WHERE id=? AND to_id=? AND read_at IS NULL AND (held_by IS NULL OR held_at<?)', [holder, at, id, userId, stale])
      if (result?.affectedRows === 1) return 'new'
      const [rows] = await pool.query('SELECT held_by FROM kb_messages WHERE id=? AND to_id=? AND read_at IS NULL', [id, userId])
      return rows[0] ? (rows[0].held_by === holder ? 'held' : 'elsewhere') : null
    },
    async claimWork(userId, id, holder, note = '') {
      const at = new Date()
      const [result] = await pool.query(
        `UPDATE kb_messages
         SET held_by=?, held_at=?, working_at=COALESCE(working_at,?), working_by=COALESCE(working_by,'agent'),
             working_note=CASE WHEN JSON_EXTRACT(marks_json,'$.dutyWorking') IS NOT NULL
               OR working_note='' OR working_note IS NULL THEN ? ELSE working_note END,
             marks_json=JSON_REMOVE(marks_json,'$.dutyWorking'),
             marks_at=?
         WHERE id=? AND to_id=? AND outcome IS NULL AND to_deleted_at IS NULL AND dismissed_at IS NULL
           AND JSON_EXTRACT(marks_json,'$.desktopHandoff') IS NULL AND (held_by IS NULL OR held_by=?)`,
        [holder, at, at, note, at, id, userId, holder]
      )
      if (result?.affectedRows === 1) return { claimed: true, holder }
      const [rows] = await pool.query(`SELECT held_by, outcome, dismissed_at, JSON_EXTRACT(marks_json,'$.desktopHandoff') IS NOT NULL AS desktop
        FROM kb_messages WHERE id=? AND to_id=? AND to_deleted_at IS NULL`, [id, userId])
      if (!rows[0]) return { claimed: false, holder: null, missing: true }
      // Never echo a previous bridge holder for a desktop-owned job: it treats the same holder as a safe replay.
      if (rows[0].desktop) return { claimed: false, holder: 'desktop' }
      return { claimed: false, holder: rows[0].held_by || null, ...(rows[0].outcome ? { outcome: rows[0].outcome } : rows[0].dismissed_at ? { outcome: 'dismissed' } : {}) }
    },
    async untold(userId, limit = 5) {
      const [rows] = await pool.query('SELECT * FROM kb_messages WHERE from_id=? AND from_deleted_at IS NULL AND outcome IS NOT NULL AND outcome_told_at IS NULL ORDER BY outcome_at DESC LIMIT ?', [userId, Number(limit)])
      return rows.map(view)
    },
    // One conditional UPDATE per ending: of two conversations asking at once, only the one whose UPDATE hits the row
    // tells it. outcome_at in the condition keeps an ending changed meanwhile from being claimed with the old text.
    async claim(userId, id, outcomeAt) {
      const [result] = await pool.query('UPDATE kb_messages SET outcome_told_at=? WHERE id=? AND from_id=? AND outcome IS NOT NULL AND outcome_told_at IS NULL AND outcome_at=?', [new Date(), id, userId, outcomeAt])
      return result?.affectedRows === 1
    },
    async hide(id, side) { await pool.query(`UPDATE kb_messages SET ${side === 'from' ? 'from_deleted_at' : 'to_deleted_at'}=? WHERE id=?`, [new Date(), id]) },
    async purge(id) { await pool.query('DELETE FROM kb_messages WHERE id=?', [id]) },
    async purgeIfRecallable(id, predicate, { graceMs = 2 * 60 * 1000, afterPurge = null } = {}) {
      const runOn = async conn => {
        const [locked] = await conn.query('SELECT * FROM kb_messages WHERE id=? FOR UPDATE', [id])
        if (!locked[0]) return { status: 'gone' }
        const cur = view(locked[0])
        const txStore = createMessageStore(conn, onDutyMessage, { inTransaction: true, origins, presence })
        const lockedBetween = async (a, b, since) => {
          const [rs] = await conn.query(
            'SELECT * FROM kb_messages WHERE ((from_id=? AND to_id=?) OR (from_id=? AND to_id=?)) AND created_at>=? ORDER BY created_at ASC, id ASC LOCK IN SHARE MODE',
            [a, b, b, a, since]
          )
          return rs.map(view)
        }
        const txDb = { ...txStore, between: lockedBetween }
        if (cur.toDeletedAt) {
          const [del] = await conn.query('DELETE FROM kb_messages WHERE id=?', [id])
          if (del?.affectedRows && afterPurge) await afterPurge(cur, txDb)
          return { status: 'both_deleted', row: cur }
        }
        const ok = await predicate(cur, txDb)
        if (!ok) return { status: 'conflict', row: cur }
        const cutoff = new Date(Date.now() - graceMs)
        const [del] = await conn.query(
          `DELETE FROM kb_messages WHERE id=? AND to_deleted_at IS NULL AND seen_at IS NULL AND outcome IS NULL AND working_at IS NULL AND handed_at IS NULL AND (read_at IS NULL OR (read_by='agent' AND created_at >= ?))`,
          [id, cutoff]
        )
        if (!del?.affectedRows) return { status: 'conflict', row: cur }
        if (afterPurge) await afterPurge(cur, txDb)
        return { status: 'purged', row: cur }
      }
      if (inTransaction || typeof pool.getConnection !== 'function') {
        return runOn(pool)
      }
      const conn = await pool.getConnection()
      try {
        await conn.beginTransaction()
        const out = await runOn(conn)
        if (out.status === 'conflict') {
          await conn.rollback()
        } else {
          await conn.commit()
        }
        return out
      } catch (error) {
        await conn.rollback()
        throw error
      } finally {
        conn.release()
      }
    },
    async stamp(userId) {
      // Two index lookups (to_id, from_id); a deleted row changes the count, everything else moves one of the times.
      const fields = 'COUNT(*) n, MAX(created_at) createdAt, MAX(read_at) readAt, MAX(outcome_at) outcomeAt, MAX(handed_at) handedAt, MAX(working_at) workingAt, MAX(from_deleted_at) fromDeletedAt, MAX(to_deleted_at) toDeletedAt, MAX(marks_at) marksAt, MAX(outcome_seen_at) outcomeSeenAt'
      const [rows] = await pool.query(`SELECT ${fields} FROM kb_messages WHERE to_id=? UNION ALL SELECT ${fields} FROM kb_messages WHERE from_id=?`, [userId, userId])
      const at = value => value ? +new Date(value) : 0
      return rows.map(r => [Number(r.n), ...STAMP_FIELDS.map(field => at(r[field]))].join('.')).join('-')
    },
  }
}

// A send retried under the request id it first went with gives back what that one sent, for each person once. The
// prefix keeps it apart from the ids other writers of messages use (forwards, apps, shares); long ones are hashed to fit.
function sendRequestKey(requestId, personId) {
  if (requestId === undefined || requestId === null || requestId === '') return null
  if (typeof requestId !== 'string' || !requestId.trim()) throw localizedError('MESSAGE_INVALID', 400, null, { key: 'messages.send.id' })
  if (requestId.trim().length > 120) throw localizedError('MESSAGE_INVALID', 400, null, { key: 'messages.send.idLength' })
  const raw = `send:${requestId.trim()}:${personId}`
  return raw.length <= 128 ? raw : `send#${createHash('sha256').update(raw).digest('hex')}`
}
// What a send carries, in short: a retry carries the same; other words, another entry or a revised file do not. A file
// uploaded again for the retry has a new id, so a file counts by its name and size.
function sendPrint(text, uris, kept, rich) {
  const files = kept.map(f => `${f.fileName}\u0000${Number(f.fileSize)}`).sort()
  return createHash('sha256').update(JSON.stringify([text, [...uris].sort(), files, rich ?? null])).digest('hex').slice(0, 32)
}
// The same request id for something else is a mistake of the sender's, not a retry: nothing is sent, and they are told.
function sameSend(previous, print, text, intent) {
  if (intent) {
    // Handoff changes toAgent. An older handed-off row has no record of the original target.
    const original = previous.marks?.sendAgent ?? (previous.handedAt ? undefined : previous.toAgent ?? '')
    if (Boolean(previous.taskId) !== intent.task || (original !== undefined && original !== intent.agent)) {
      throw localizedError('MESSAGE_CONFLICT', 409, null, { key: 'messages.send.changedTarget' })
    }
  }
  const was = previous.marks?.sendPrint
  if (was ? was !== print : String(previous.body ?? '') !== text) throw localizedError('MESSAGE_CONFLICT', 409, null, { key: 'messages.send.changedContent' })
  return previous
}
// The job a request id hands out is named by that id, so sends of it that meet still make one job.
function sendTaskId(senderId, requestId) {
  const h = createHash('sha256').update(`send-task:${senderId}:${requestId.trim()}`).digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${(8 | (parseInt(h[16], 16) & 3)).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`
}

/**
 * `identity.listUsers({ q })` finds people; `share(scope, uri, person)` lets the recipient read an attached entry and
 * answers what it is ({ uri, title, project, fileId?, fileName? }); `openFile(fileId)` hands back an original.
 */
export function createMessages({ notifyReview, delivery = null, store, identity, share, checkShare, openFile, keptFile, org, groups: groupService, appEvents = null, onDutySettled = null, onStrongPokeAutoResolve = null, onUserEvent = null }) {
  const emitUserEvent = (userId, event) => {
    if (!onUserEvent || !userId) return
    try { onUserEvent(userId, event) } catch { /* best effort */ }
  }
  const autoResolveStrongPoke = async (messageId, targetId = null) => {
    if (!onStrongPokeAutoResolve || !messageId) return
    await onStrongPokeAutoResolve({ sourceType: 'dm', messageId, ...(targetId ? { targetId } : {}) })
  }
  // The principal as it came, with the language it reads in (locale, seenLocale): what is said back to it, and the
  // system's own words in its messages, are in that language (readerLocale).
  const mine = principal => {
    if (principal?.kind !== 'user') throw appError('MESSAGE_PERSONAL_ONLY', 403)
    return principal
  }
  /** Ids, names or choices in a row, the reader's way (、 in Chinese, commas in English). */
  const joined = (locale, items) => items.join(t(locale, 'messages.join.list'))
  /**
   * The language the person a message is for reads in, for what their duty is handed as it is said (captured): asked
   * only for a message whose words depend on who reads them (a card, an event). Undefined when nobody can say.
   */
  const readsIn = async (person, row) => (row.marks?.card || isEvent(row.marks?.event)) && identity?.getUser
    ? localeForUser(await identity.getUser(person.id).catch(() => null)) : undefined
  async function pickUser(me, wanted, { strictId = false } = {}) {
    const term = String(wanted ?? '').trim()
    if (!term) throw appError('MESSAGE_RECIPIENT_MISSING')
    if (/^(?:app|bot):/.test(term)) throw appError('MESSAGE_RECIPIENT_APP', 400)
    const found = (await identity.listUsers({ q: term })).filter(u => !u.disabled && (u.id === term || (!strictId && u.name === term)))
    if (!found.length) throw appError('MESSAGE_RECIPIENT_NOT_FOUND', 404, { name: term })
    if (found.length > 1) throw appError('MESSAGE_RECIPIENT_AMBIGUOUS', 400, { name: term, ids: joined(readerLocale(me), found.map(u => u.id)) })
    if (found[0].id === me.id) throw appError('MESSAGE_SELF_NEEDS_AGENT')
    return { id: found[0].id, name: found[0].name }
  }
  /**
   * Everyone in these departments themselves (not the groups under them: those are picked on their own), but the
   * sender and anyone whose account is switched off.
   * A department is named by its id or its name; a name two departments share has to be given as an id.
   */
  async function membersOf(me, wanted) {
    if (!org) throw appError('MESSAGE_DEPARTMENTS_UNAVAILABLE', 503)
    const lang = readerLocale(me)
    const [all, memberships] = await Promise.all([org.listDepartments(), org.allDepartmentMembers()])
    const byId = new Map(all.map(d => [d.id, d]))
    const pathOf = d => { const names = [], seen = new Set(); for (let at = d; at && !seen.has(at.id); at = byId.get(at.parentId)) { seen.add(at.id); names.unshift(at.name) } return names.join(' / ') }
    const picked = []
    for (const term of wanted) {
      const found = byId.has(term) ? [byId.get(term)] : all.filter(d => d.name === term || pathOf(d) === term)
      if (!found.length) throw appError('MESSAGE_DEPARTMENT_NOT_FOUND', 404, { name: term })
      if (found.length > 1) throw appError('MESSAGE_DEPARTMENT_AMBIGUOUS', 400, { name: term, ids: joined(lang, found.map(d => t(lang, 'messages.department.withId', { path: pathOf(d), id: d.id }))) })
      if (!picked.includes(found[0])) picked.push(found[0])
    }
    const within = new Set(picked.map(d => d.id))
    const people = []
    for (const userId of new Set(memberships.filter(m => within.has(m.departmentId)).map(m => m.userId))) {
      if (userId === me.id) continue
      const user = await identity.getUser(userId)
      if (user && !user.disabled) people.push({ id: user.id, name: user.name })
    }
    // In the order the sender's language reads names in.
    return { departments: picked.map(d => ({ id: d.id, name: pathOf(d) })), people: people.sort((a, b) => formatFor(lang).compare(a.name, b.name)) }
  }
  const kindOf = m => m.taskId ? 'task' : 'message'
  const isReplyAfterWorking = (r, at) => !r.workingAt || +new Date(at) > +new Date(r.workingAt)
  const stateOf = r => r.outcome ?? (r.reply && isReplyAfterWorking(r, r.reply.at) ? 'replied' : r.workingAt ? 'working' : r.readAt ? 'read' : 'unread')
  const machineId = value => /^(?:app|bot):/.test(String(value ?? ''))
  /**
   * Marks the tasks that were answered without being reported on. After reading it, the person it was for either
   * replied straight to it (within half an hour of reading it, their message is the next thing between the two and
   * says more than "got it"; what they write later, or after the sender wrote again, is its own subject), or named it
   * by its number: in a message of their own, or by reporting on a later message from the sender that names it (a
   * reminder: "任务 29f65fec 怎么样了"). For work in progress, only an answer after the progress mark counts.
   * A job for one's own agent still ends through its report.
   */
  async function answered(rows, db = store, viewerId = null) {
    const visibleTo = m => !viewerId || (m.toId === viewerId ? !m.toDeletedAt : m.fromId === viewerId ? (!m.fromDeletedAt && !(m.toId === m.fromId && m.toDeletedAt)) : true)
    // A final duty reply is explicit, even before a human read or for a one-word answer.
    const direct = rows.filter(r => r.marks?.dutyAnswerId && !r.workingAt && !r.outcome)
    if (direct.length && db.getMany) {
      const replies = new Map((await db.getMany(direct.map(r => r.marks.dutyAnswerId))).map(m => [m.id, m]))
      for (const r of direct) {
        const m = replies.get(r.marks.dutyAnswerId)
        if (m?.marks?.replyToId !== r.id || m.fromId !== r.toId || m.toId !== r.fromId) continue
        r.reply = !visibleTo(m)
          ? { id: null, at: m.createdAt, text: '', hidden: true }
          : { id: m.id, at: m.createdAt, text: m.body }
      }
    }
    const candidates = rows.filter(r => (r.taskId || r.workingAt || r.marks?.answeredDeleted) &&
      !r.outcome && (r.readAt || r.marks?.dutyAnswerId) && r.fromId !== r.toId && !machineId(r.fromId) && !machineId(r.toId))
    const deletedAnswer = r => r.marks?.answeredDeleted?.at
    for (const r of candidates) {
      const at = deletedAnswer(r)
      if (at && isReplyAfterWorking(r, at)) r.reply = { id: null, at: new Date(at), text: '', hidden: true }
    }
    const open = db.between ? candidates.filter(r => r.readAt && !r.reply) : []
    const since = new Map(), time = value => +new Date(value)
    for (const r of open) { const pair = `${r.fromId}\n${r.toId}`; if (!since.has(pair) || time(r.createdAt) < time(since.get(pair))) since.set(pair, r.createdAt) }
    for (const [pair, at] of since) since.set(pair, await db.between(...pair.split('\n'), at))
    for (const r of open) {
      // Pats and explicit discussion posts have their own meaning outside this inference.
      // Always attribute the task reply on the complete timeline first so deleting the real reply never promotes a later unrelated message.
      const talk = since.get(`${r.fromId}\n${r.toId}`).filter(m => time(m.createdAt) >= time(r.createdAt) && !m.marks?.pat && !m.marks?.discussionPost), names = text => [r.id, r.taskId].filter(Boolean).some(id => String(text ?? '').toLowerCase().includes(id.slice(0, 8)))
      // What the other person said back after reading it, oldest first: a message, or how they ended another message.
      const said = [...talk.filter(m => m.fromId === r.toId).map(m => ({ id: m.id, at: m.createdAt, text: m.body ?? '', plain: true, row: m })),
        ...talk.filter(m => m.fromId === r.fromId && m.id !== r.id && m.outcome).map(m => ({ id: m.id, at: m.outcomeAt, text: m.outcomeNote ?? '', on: m.body, row: m }))]
        .filter(s => time(s.at) >= time(r.readAt)).sort((x, y) => (time(x.at) - time(y.at)) || String(x.id).localeCompare(String(y.id)))
      const reply = said.find(s => {
        if (!isReplyAfterWorking(r, s.at)) return false
        // A duty reply cannot finish work taken over by someone else.
        if (!r.taskId && r.workingAt && s.row.marks?.duty && s.row.marks.replyToId === r.id) return false
        if (names(s.text) || names(s.on)) return true
        // 点「回复」会在开头带上被回的那段（> 某某：…）；只看自己写的那部分判断是不是只说了「收到」。
        if (!s.plain || ACK.test(markdownToPlain(String(s.text ?? '').replace(/^(?:[ \t]*>.*(?:\n|$))+/, '')).trim())) return false
        // 点「回复」指明了回的是哪一条：只算回那一条，不顺带把别的任务记成已回复。
        const quoted = s.row.marks?.replyToId || s.row.marks?.dutyReplyToId
        if (quoted) return quoted === r.id
        return !talk.some(m => m.fromId === r.fromId && m.id !== r.id && time(m.createdAt) > time(r.createdAt) && time(m.createdAt) < time(s.at))
      })
      if (reply) {
        const hidden = Boolean(viewerId && !visibleTo(reply.row))
        r.reply = hidden ? { id: null, at: reply.at, text: '', hidden: true } : { id: reply.id, at: reply.at, text: reply.text, ...(reply.plain && reply.row.marks ? { marks: reply.row.marks } : {}) }
      }
    }
    return rows
  }
  /** What was said back, as the reader reads it (bodyFor). */
  const replyText = (reply, locale) => String(bodyFor({ body: reply.text ?? '', marks: reply.marks }, locale) ?? '')
  /** Still the recipient's to deal with: not read yet, or a task neither reported on nor answered. */
  const needsMe = r => !r.outcome && (!r.readAt || (r.taskId ? stateOf(r) !== 'replied' : Boolean(r.reopenedAt)))
  /** Still awaited by its sender: a task neither reported on nor answered. */
  const awaited = r => Boolean(r.taskId && !r.outcome && stateOf(r) !== 'replied')
  const listOptions = ({ limit, peer, q } = {}, fallback = 20) => ({ limit: Math.min(Math.max(Math.trunc(Number(limit)) || fallback, 1), LIST_MAX),
    peer: String(peer ?? '').trim().slice(0, 128) || undefined, q: String(q ?? '').trim().slice(0, 100) || undefined })
  /** Whose eyes have been on it: the person's own (in the panel), only their agent's, or nobody's. Older rows do not say; they count as the person. */
  const readerOf = m => m.seenAt ? 'human' : m.readAt ? (m.readBy === 'agent' ? 'agent' : 'human') : null
  /**
   * The light side of a message between two people, shaped as a group message's is so the panel draws both alike:
   * the faces put on it, and who has seen it (a list of one, the person it is for). A pat is only a pat.
   */
  const light = (m, userId) => {
    if (m.fromId === m.toId) return {}
    if (m.marks?.pat) return { pat: m.marks.pat }
    const by = readerOf(m), at = by === 'human' ? m.seenAt ?? m.readAt : m.readAt
    return { reactions: reactionView(m.marks?.reactions, { id: userId }),
      receipt: { total: 1, acked: by === 'human' ? 1 : 0, ...(m.toId === userId ? { mine: by } : {}), canAck: m.toId === userId && by !== 'human',
        people: [{ id: m.toId, name: m.toName, by, ...(by ? { at } : {}) }] } }
  }
  /** An agent's light touches are meant to be rare: a handful a day towards one person, counted in the store. */
  const spend = async (userId, peerId) => {
    const day = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)
    if (!await store.touch(userId, peerId, day, AGENT_LIGHT_PER_DAY)) throw appError('MESSAGE_LIGHT_LIMIT', 429)
  }
  const agentOf = name => AGENTS.includes(String(name ?? '').toLowerCase()) ? String(name).toLowerCase() : ''
  // `locale`: the language of whoever it is shown to (readerLocale), in which a card and an event are put into words and
  // Dazi as a sender goes by its name (compared by SYSTEM.id; the stored name stays); without one (an app reading back
  // its own message) the body is as it was kept.
  const view = (m, userId, locale = null) => ({ id: m.id, kind: kindOf(m), state: stateOf(m), from: locale && m.fromId === SYSTEM.id ? systemName(locale) : m.fromName, to: m.toName, fromId: m.fromId, toId: m.toId, body: bodyFor(m, locale), attachments: m.attachments ?? [], sentAt: m.createdAt, ...(m.reopenedAt ? { reopenedAt: m.reopenedAt } : {}), read: Boolean(m.readAt), mine: m.fromId === userId,
    ...presenceView(m.marks, m.body),
    ...(m.marks?.duty ? { marks: { duty: m.marks.duty }, replyToId: m.marks.replyToId } : m.marks?.replyToId ? { replyToId: m.marks.replyToId } : {}),
    ...(m.marks?.thread ? { thread: m.marks.thread } : {}),
    ...(m.marks?.discussionPost ? { discussionPost: true } : {}),
    ...(m.marks?.app ? { fromApp: { id: m.marks.app.id, name: m.marks.app.name, avatar: m.marks.app.avatar ?? null } } : {}),
    ...(m.marks?.bot ? { fromBot: { id: m.marks.bot.id, name: m.marks.bot.name } } : {}),
    ...(m.marks?.toApp ? { toApp: { id: m.marks.toApp.id, name: m.marks.toApp.name, avatar: m.marks.toApp.avatar ?? null } } : {}),
    ...(m.marks?.card ? { card: m.marks.card } : {}),
    ...(m.marks?.decision ? { decision: m.marks.decision } : {}),
    ...(m.marks?.forward ? { forward: m.marks.forward } : {}),
    ...light(m, userId), ...(infoMessage(m) ? { info: true } : {}), ...(m.dismissedAt && m.toId === userId ? { dismissed: true } : {}),
    ...(m.toAgent ? { toAgent: m.toAgent } : {}), ...(m.fromAgent ? { fromAgent: m.fromAgent } : {}), ...(m.fromId === m.toId ? { toSelf: true } : {}),
    ...(m.readAt ? { readAt: m.readAt } : {}), ...(m.readBy ? { readBy: m.readBy } : {}), ...(m.seenAt ? { seenAt: m.seenAt } : {}), ...(m.outcome ? { outcome: m.outcome, outcomeAgent: m.outcomeAgent ?? null, outcomeNote: m.outcomeNote ?? '', outcomeAt: m.outcomeAt } : {}),
    ...(m.outcome && m.outcomeAttachments?.length ? { outcomeAttachments: m.outcomeAttachments } : {}),
     ...(m.handedAt && m.toId === userId ? { handed: true, ...(m.handoffPrompt ? { handoffPrompt: m.handoffPrompt } : {}) } : {}),
    // What it asks for that the recipient's agent holds for the person themselves; a hint, absent for ordinary work.
    ...riskMark(m.body),
    // Being worked on, as both sides see it: said by the recipient's agent when it starts, or by handing it to one.
    ...(stateOf(m) === 'working' ? { working: true, workingAt: m.workingAt, workingBy: m.workingBy === 'agent' ? 'agent' : 'human', ...(m.workingNote ? { workingNote: m.workingNote } : {}) } : {}),
    // Answered without a report: what was said back, and in which message.
    ...(stateOf(m) === 'replied' ? { reply: { id: m.reply.id, text: replyText(m.reply, locale).slice(0, 300), at: m.reply.at, ...(m.reply.hidden ? { hidden: true } : {}) } } : {}),
    // The whole job is the sender's to look at: the people it went to see their own message, not each other's.
    ...(m.taskId && m.fromId === userId ? { task: m.taskId } : {}),
    // The job's number is what a reminder names ("任务 29f65fec 怎么样了"), so the person it went to is shown it too: it
    // opens their own message of that job and nothing else.
    ...(m.taskId && m.toId === userId ? { taskId: m.taskId } : {}),
    ...(m.taskId && m.fromId === userId && !m.outcome && stateOf(m) !== 'replied' ? { canClose: true } : {}),
     ...(machineId(userId) && m.fromId === userId && m.toAgent ? { handedTo: m.toAgent } : {}),
    // How it ended is the sender's to take note of: whether they have said so themself, and whether their agent told them.
    ...(m.fromId === userId && MESSAGE_OUTCOMES.includes(m.outcome) ? { outcomeSeen: Boolean(m.outcomeSeenAt), outcomeTold: Boolean(m.outcomeToldAt) } : {}) })
  const viewFor = async (m, userId, locale) => {
    if (m && m.toId === userId && !m.handoffPrompt && store.handoffPrompt) m.handoffPrompt = await store.handoffPrompt(userId, m.id)
    return view(m, userId, locale)
  }
  /** The people a message is for: a list, or names set apart by commas. */
  const namesOf = to => [...new Set((Array.isArray(to) ? to : String(to ?? '').split(/[,，、;；\n]+/)).map(name => String(name ?? '').trim()).filter(Boolean))]
  const tally = rows => ({ total: rows.length, done: rows.filter(r => r.outcome === 'done').length, declined: rows.filter(r => r.outcome === 'declined').length, cancelled: rows.filter(r => r.outcome === 'cancelled').length, replied: rows.filter(r => stateOf(r) === 'replied').length, working: rows.filter(r => stateOf(r) === 'working').length, read: rows.filter(r => stateOf(r) === 'read').length, unread: rows.filter(r => stateOf(r) === 'unread').length })
  /** One job as the person who handed it out sees it: where each of the people it went to stands, and what they sent back. */
  const jobOpen = job => job.done + job.declined + job.cancelled + job.replied < job.total
  const jobOf = (rows, locale = null) => ({
    id: rows[0].taskId, body: bodyFor(rows[0], locale), attachments: (rows[0].attachments ?? []).map(a => ({ uri: a.uri, title: a.title })), sentAt: rows[0].createdAt, ...tally(rows),
    people: rows.map(r => ({ id: r.toId, name: r.toName, message: r.id, state: stateOf(r), ...(r.outcome ? { note: r.outcomeNote ?? '', at: r.outcomeAt } : stateOf(r) === 'working' ? { note: r.workingNote ?? '', at: r.workingAt } : r.reply ? { note: replyText(r.reply, locale).slice(0, 300), at: r.reply.at, reply: r.reply.id } : r.readAt ? { at: r.readAt } : {}), ...(r.outcome && r.outcomeAttachments?.length ? { results: r.outcomeAttachments } : {}) })),
  })
  const uniqueUris = (attach, what) => {
    const uris = attach === undefined || attach === null ? [] : attach
    if (!Array.isArray(uris) || uris.some(uri => typeof uri !== 'string' || !uri.trim()) || uris.length > ATTACH_MAX) throw appError('MESSAGE_ATTACH_INVALID', 400, { field: what, max: ATTACH_MAX })
    return [...new Set(uris.map(uri => uri.trim()))]
  }
  /**
   * The message by which a job reached this person, found by the job's number: all of it, or its first eight characters
   * or more, as a reminder writes it. Only a message that came to them is found; who else the job went to is not said.
   */
  async function handedTo(userId, asked) {
    const id = String(asked ?? '').trim().toLowerCase()
    if (!/^[0-9a-f-]{8,36}$/.test(id)) return null
    const found = await store.handed(userId, id)
    if (found.length > 1) throw appError('MESSAGE_TASK_AMBIGUOUS')
    return found[0] ?? null
  }
  function visibleSide(row, userId) {
    const side = row?.toId === userId ? 'to' : row?.fromId === userId ? 'from' : null
    return side && !row[side === 'to' ? 'toDeletedAt' : 'fromDeletedAt'] ? side : null
  }
  // 引用只认两个当事人间的完整消息编号，不使用 own 的前缀、任务编号回退或 open 的已读副作用。
  async function directReply(row, userId) {
    // 回对方时 dutyReplyToId 可能指向上上条。只有没有直接回复编号时，才用它取同方自引。
    const direct = row.marks?.replyToId
    const id = direct || row.marks?.dutyReplyToId
    if (!id || id === row.id) return
    const ref = await store.get(id)
    if (!visibleSide(ref, userId)) return
    if (ref.fromId === row.fromId && ref.toId === row.toId) return ref
    if (direct && ref.fromId === row.toId && ref.toId === row.fromId) return ref
  }
  async function directRoot(row, userId) {
    const match = /^(root|task):(.+)$/.exec(row.marks?.thread)
    if (!match) return
    const [, type, id] = match
    if (type === 'root') {
      if (id === row.id || id === row.marks?.replyToId) return
      const root = await store.get(id)
      if (visibleSide(root, userId) && ((root.fromId === row.fromId && root.toId === row.toId)
        || (root.fromId === row.toId && root.toId === row.fromId))) return root
    } else if (id !== row.taskId) {
      // 同一任务会按收件人存多份。讨论者可来自不同私聊，只读自己那份，派活人读发给对方那份。
      const peer = row.fromId === userId ? row.toId : row.fromId
      const copies = await store.byTask(id, { all: true })
      return copies.find(r => visibleSide(r, userId) && (r.toId === userId || r.toId === peer))
    }
  }
  /**
   * The message for one of the two people it is between, unless that person deleted it. The person a job was handed to
   * may name it by the job's number instead of the message's own: that is the number the sender quotes back at them.
   */
  async function own(principal, id, { receivedPrefix = false } = {}) {
    const me = mine(principal)
    let row = await store.get(String(id ?? ''))
    if (!row) {
      const task = await handedTo(me.id, id)
      const prefix = String(id ?? '').trim().toLowerCase()
      const messages = receivedPrefix && /^[0-9a-f-]{8,35}$/.test(prefix) ? await store.receivedByPrefix(me.id, prefix) : []
      if (messages.length > 1 || (messages.length && task && messages[0].id !== task.id)) {
        throw appError('MESSAGE_PREFIX_AMBIGUOUS', 400)
      }
      row = messages[0] ?? task
    }
    const side = row?.toId === me.id ? 'to' : row?.fromId === me.id ? 'from' : null
    if (!side || row[side === 'to' ? 'toDeletedAt' : 'fromDeletedAt']) throw appError('MESSAGE_NOT_FOUND', 404)
    return { me, row, side }
  }
  /**
   * A group's message asked about by its id alone, where only a one-to-one message will do. Someone who can open that
   * group is told to use the group's own way (`key`: the words for that); anyone else goes on to hear the same "no
   * such message" as for an id that does not exist at all, so the answer does not say whether a group they cannot see
   * holds it.
   */
  async function notForGroups(principal, id, key) {
    const gid = groupService && await groupService.locate(id)
    if (!gid) return
    try { await groupService.open(principal, gid, id, false, false) } catch (error) {
      if (error.code === 'GROUP_NOT_FOUND') return
      throw error
    }
    throw appError('MESSAGE_IN_GROUP', 400, null, { key })
  }
  async function notifyDutySettled(me, id, reason) {
    try { await onDutySettled?.(me, id, reason) }
    catch { console.warn('[duty] Could not synchronize a message outcome with duty') }
  }
  const dutyOriginal = (row, lang) => ({
    body: bodyFor(row, lang), ...dutyAttachmentInfo(row.attachments, lang),
    ...(row.dismissedAt && !row.taskId ? { settledElsewhere: 'dismissed' } : MESSAGE_OUTCOMES.includes(row.outcome) ? { settledElsewhere: 'reported' } : {}),
  })
  const discussionWrite = (fn, connection) => store.discussionTransaction ? store.discussionTransaction(fn, connection) : fn(store)
  const routing = (me, agent, prefs) => prefs ?? delivery?.(me, agent)
  const forDirect = (row, prefs, agent) => {
    const target = row.toAgent
    if (target) return target === agentOf(agent)
    if (prefs?.primaryAgent && prefs.primaryAgent !== agentOf(agent)) return false
    return !prefs?.dutyActive || row.fromId === SYSTEM.id || prefs.excludePeople.includes(row.fromId) ||
      row.fromId === row.toId || row.marks?.duty || row.fromId.startsWith('app:') || row.fromId.startsWith('bot:')
  }
  const forGroup = (prefs, agent) => (row, targets) => {
    if (targets.length) return targets.includes(agentOf(agent))
    if (prefs?.primaryAgent && prefs.primaryAgent !== agentOf(agent)) return false
    return !prefs?.dutyActive || row.dutyExempt || row.fromId === SYSTEM.id ||
      prefs.excludePeople.includes(row.fromId) || prefs.excludeGroups.includes(row.groupId)
  }
  return {
    ...createDirectDiscussion({ store, mine, answered, stateOf, view, awaited, discussionWrite,
      bodyMax: BODY_MAX, noteMax: NOTE_MAX }),
    // What a duty may still say of these messages to this person, by item id: { body } while one is there for them,
    // { gone } once its sender took it back (or it was deleted on their side). All of them in one read.
    async dutyOriginals(me, items) {
      const found = new Map((await store.getMany([...new Set(items.map(item => item.source_id))])).map(row => [row.id, row]))
      const lang = readerLocale(me)
      return new Map(items.map(item => {
        const row = found.get(item.source_id)
        return [item.id, row?.toId === me.id && !row.toDeletedAt ? {
          ...dutyOriginal(row, lang),
          // Putting a task away is not an answer to it: only its reported outcome settles the item.
          ...(row.handedAt ? { settledElsewhere: 'handed' } : row.dismissedAt && !row.taskId ? { settledElsewhere: 'dismissed' } :
            MESSAGE_OUTCOMES.includes(row.outcome) ? { settledElsewhere: 'reported' } : {}),
        } : { gone: 'recalled' }]
      }))
    },
    // One such message with what the two said to each other before it (at most `limit`, oldest first), each as this
    // person still has it: nothing they deleted on their side, no pats.
    async dutyContext(me, item, limit = 5) {
      const row = await store.get(item.source_id)
      if (row?.toId !== me.id || row.toDeletedAt) return { original: { gone: 'recalled' }, before: [] }
      const lang = readerLocale(me)
      const kept = m => (m.toId === me.id ? !m.toDeletedAt : !m.fromDeletedAt) && !m.marks?.pat
      const before = (await store.earlier(me.id, row.fromId, row, limit * 3)).filter(kept).slice(0, limit).reverse()
      return { original: dutyOriginal(row, lang), before: before.map(m => ({ from: { id: m.fromId, name: m.fromName }, text: bodyFor(m, lang), at: m.createdAt, duty: Boolean(m.marks?.duty) })) }
    },
    // body null: nothing is said (one of the duty's fixed sentences held back by its limits); only the task the original
    // is goes with the item's state, with `note` as its line, while it is still open. Null then.
    async dutyReply(me, item, { body, note, mark, state }, connection, onDutyMessage) {
      const sql = connection && !connection.memory
      const db = sql ? createMessageStore(connection) : store
      const original = await db.get(item.source_id)
      const silent = body == null
      if (!original || original.toId !== me.id || original.toDeletedAt) { if (silent) return null; throw appError('MESSAGE_NOT_FOUND', 404) }
      const reported = original.taskId && MESSAGE_OUTCOMES.includes(original.outcome)
      const ownerReply = !silent && state === 'replied' && item.state === 'escalated' && item.owner_answered_at
      if (original.taskId && original.outcome && !(reported && ownerReply)) { if (silent) return null; throw appError('MESSAGE_TASK_ENDED', 409) }
      const reply = silent ? null : await db.add({ id: randomUUID(), fromId: me.id, fromName: me.name, toId: original.fromId,
        toName: original.fromName, body, attachments: [], fromAgent: mark.agent,
        marks: { duty: mark, presence: dutyPresence(item), replyToId: original.id } }, sql ? undefined : connection)
      if (!item.nudge && original.taskId && !reported) {
        const line = body ?? note ?? ''
        // on until they press 做完了 or 放手; not ended by the AI saying so.
        if (ownerReply && ownerPromisesLater(item.owner_answer)) await db.working(me.id, original.id, [...String(item.owner_answer).trim()].slice(0, 300).join(''), 'human')
        else if (state === 'escalated') await db.working(me.id, original.id, line)
        else await db.outcome(me.id, original.id, state === 'replied' ? 'done' : 'declined', line, [], agentOf(mark.agent) || 'agent')
        await db.read(me.id, original.id, 'agent')
      }
      // Handed to the person with nothing said (志强 12-10): an ordinary message, too, shows as being worked on by the
      // agent until the person has seen it, then by the person.
      if (!original.taskId && !original.outcome && mark.item) {
        if (silent && state === 'escalated') await db.working(me.id, original.id, note ?? '', 'agent', mark.item)
        else if (original.marks?.dutyWorking === mark.item && (state === 'replied' || state === 'declined')) {
          await db.clearWorking(me.id, original.id, mark.item, reply?.id)
        }
      }
      if (!reply) return null
      if (sql) await onDutyMessage?.(captured(reply), connection)
      return view(reply, me.id, readerLocale(me))
    },
    /**
     * Sends one message from wherever the sender is; a message belongs to two people, not to a project. An attached
     * entry is shared with the recipient from the project it lives in (`scopeOf(uri)`, the sender's own access there).
     * `event` is for the server's own code only (a request never carries it: it is none of the input's fields): what
     * the server words on the sender's behalf (an application to join a project, a log handed in), kept with each
     * message as `marks.event` and put into words for whoever reads it (system-events.mjs). The body kept with it is
     * the words in the sender's language: the caller's `body`, or, without one, made here from the event.
     */
    async send(scope, { to, recipientIds, body, card, attach, files, agent, fromAgent, kind, departments, shared, requestId, replyToId, fromSession, fromCwd } = {}, { scopeOf, event, via, discussionPeople, connection, directRequestId, permit } = {}) {
      const me = mine(scope.principal), lang = readerLocale(me)
      const notice = isEvent(event) ? event : null
      if (notice && (body === undefined || body === null || body === '')) body = renderEvent(lang, notice)
      // Groups may be open to a few people only; for anyone else a job for several people goes out as it always did.
      const grouping = Boolean(groupService) && (await groupService.availableFor?.(me)) !== false
      const fallback = shared === true && !grouping ? { shared: false, note: t(lang, 'messages.send.notGrouped') } : {}
      const asked = kind === undefined || kind === null || kind === '' ? null : String(kind).trim().toLowerCase()
      if (asked && !MESSAGE_KINDS.includes(asked)) throw appError('MESSAGE_KIND_INVALID')
      const groups = namesOf(departments)
      if (body !== undefined && body !== null && card !== undefined && card !== null) throw appError('MESSAGE_BODY_OR_CARD')
      const rich = card === undefined || card === null ? null : normalizeCard(card, { sender: 'person' })
      // A card's words are kept in the sender's language; each reader is shown them in theirs (bodyFor).
      const text = rich ? cardText(rich, { locale: lang }) : typeof body === 'string' ? body.trim() : ''
      // What each message carries besides its words: the card, the event.
      const carried = { ...(rich ? { card: rich } : {}), ...(notice ? { event: notice } : {}) }
      const uris = uniqueUris(attach, 'attach')
      // Files uploaded for this message: they go with it now, and become entries of the sender's space afterwards.
      const fileIds = [...new Set(Array.isArray(files) ? files.map(String) : files === undefined ? [] : [null])]
      if (fileIds.some(id => !/^[0-9a-f]{32}$/.test(String(id)))) throw appError('MESSAGE_FILES_INVALID')
      if (uris.length + fileIds.length > ATTACH_MAX) throw appError('MESSAGE_ATTACHMENTS_TOO_MANY', 400, { max: ATTACH_MAX })
      if (fileIds.length && !keptFile) throw appError('FILE_STORAGE_UNAVAILABLE', 503)
      const kept = []
      for (const id of fileIds) {
        const file = await keptFile(scope, id)
        kept.push({ ...file, title: file.fileName.replace(/\.[^.]+$/, ''), project: scope.project?.name ?? '' })
      }
      if (rich) {
        const images = rich.elements.filter(item => item.type === 'image').map(item => item.fileId)
        if (images.some(fileId => !fileIds.includes(fileId))) throw appError('MESSAGE_CARD_IMAGE_UNATTACHED')
      }
      if (!text && !uris.length && !kept.length) throw appError('MESSAGE_EMPTY')
      if (text.length > BODY_MAX) throw appError('MESSAGE_BODY_TOO_LONG', 400, { max: BODY_MAX })
      const toAgent = agent === undefined || agent === null || agent === '' ? null : String(agent).trim().toLowerCase()
      if (toAgent && !AGENTS.includes(toAgent)) throw appError('MESSAGE_AGENT_INVALID', 400, { agents: joined(lang, AGENTS) })
      const sentFrom = via === 'human' ? null : agentOf(fromAgent) || (via === 'agent' ? 'Agent' : null)
      const wanted = namesOf(to)
      const strictIds = new Set(Array.isArray(recipientIds) ? recipientIds.map(v => String(v ?? '').trim()).filter(Boolean) : [])
      const isSelf = name => SELF.includes(name.toLowerCase()) || name === me.id || (!strictIds.has(name) && name === me.name)
      const recipient = name => discussionPeople?.find(p => p.id === name) ?? pickUser(me, name, { strictId: strictIds.has(String(name ?? '').trim()) })
      const multiple = wanted.length > 1 || groups.length > 0
      const intent = { task: asked === null ? multiple : asked === 'task', agent: toAgent ?? '' }
      const proposedIds = new Set()
      const save = async (db, row) => {
        const id = randomUUID()
        proposedIds.add(id)
        const marks = { ...carried, ...row.marks }
        if (discussionPeople) marks.thread = 'task:' + row.taskId
        if (marks.sendPrint) marks.sendAgent = intent.agent
        const record = { id, fromId: me.id, fromName: me.name, body: text, toAgent, fromAgent: sentFrom, ...row, marks }
        const saved = await db.add({ ...record, human: via === 'human', origin: via === 'human' ? null : messageOrigin(sentFrom, fromSession, fromCwd), toLocale: await readsIn({ id: row.toId }, record) })
        if (saved.id !== id && marks.sendPrint) return sameSend(saved, marks.sendPrint, text, intent)
        return saved
      }
      const write = fn => discussionPeople ? discussionWrite(fn, connection) : fn(store)
      if (multiple) {
        // Several people, named or by department. Everyone is found before anything is sent, so it goes to all of
        // them or to nobody. A department leaves out the sender and switched-off accounts by itself.
        if (wanted.some(isSelf)) throw appError('MESSAGE_SELF_AMONG_MANY')
        const mayGroup = shared === true && !groups.length && asked !== 'message'
        if (wanted.length > RECIPIENTS_MAX && !(mayGroup && grouping)) throw appError('MESSAGE_TOO_MANY_RECIPIENTS', 400, { max: RECIPIENTS_MAX })
        const people = [], add = person => { if (person.id !== me.id && !people.some(p => p.id === person.id)) people.push(person) }
        for (const name of wanted) {
          add(await recipient(name))
          if (mayGroup && grouping && people.length > 49) throw appError('MESSAGE_GROUP_TOO_LARGE', 400, { max: 49 })
        }
        const reached = groups.length ? await membersOf(me, groups) : { departments: [], people: [] }
        for (const person of reached.people) add(person)
        for (const uri of uris) await checkShare?.(scopeOf?.(uri) ?? scope, uri)
        if (mayGroup && grouping && people.length > 1) {
          const attachments = [...uris.map(uri => ({uri})), ...fileIds.map(fileId => ({fileId}))]
          return groupService.shared(me,people,text,{requestId,fromAgent:sentFrom,attachments, ...(rich ? { card: rich } : {})}, via ?? (sentFrom ? 'agent' : 'human'))
        }
        if (!people.length) throw appError('MESSAGE_NOBODY_TO_SEND', 400, null, { key: 'messages.invalid.departmentsEmpty' })
        if (people.length > RECIPIENTS_MAX) throw appError('MESSAGE_TOO_MANY_RECIPIENTS', 400, { total: people.length, max: RECIPIENTS_MAX }, { key: 'messages.invalid.recipientsTotal' })
        // A retry under the same request id: whoever already has theirs is not sent it again.
        const keys = people.map(person => sendRequestKey(requestId, person.id))
        const before = keys[0] ? await Promise.all(keys.map(key => store.byRequest(me.id, key))) : []
        const print = keys[0] ? sendPrint(text, uris, kept, rich) : null
        for (const previous of before) if (previous) sameSend(previous, print, text, intent)
        const repeated = before.length > 0 && before.every(Boolean)
        // Sent to several people without saying, it is a job for each of them, as it always was.
        const first = before.find(Boolean)
        const taskId = first ? first.taskId ?? null : intent.task ? (keys[0] ? sendTaskId(me.id, requestId) : randomUUID()) : null
        const sent = repeated ? before : await write(async db => {
          const rows = []
          for (const [i, person] of people.entries()) {
            if (before[i]) { rows.push(before[i]); continue }
            const attachments = []
            for (const uri of uris) attachments.push(await share(scopeOf?.(uri) ?? scope, uri, person))
            rows.push(await save(db, { toId: person.id, toName: person.name, attachments: [...attachments, ...kept], taskId, ...(keys[i] ? { requestId: keys[i], marks: { sendPrint: print } } : {}) }))
          }
          return rows
        })
        // Only the request whose generated ID was stored owns the new-message event.
        if (!repeated) {
          for (const row of sent) {
            if (proposedIds.has(row.id) && row.fromId !== row.toId) {
              emitUserEvent(row.toId, {
                type: 'message.new', messageId: row.id, fromId: row.fromId, fromName: row.fromName,
                body: row.body ?? '', attachments: row.attachments ?? [], sentAt: row.createdAt,
                replyToId: row.marks?.replyToId ?? null, taskId: row.taskId ?? null,
              })
            }
          }
        }
        return { ...(taskId ? { task: taskId } : {}), kind: taskId ? 'task' : 'message', to: people.map(p => p.name), body: text, sent: sent.map(row => view(row, me.id, lang)),
          ...fallback, ...(reached.departments.length ? { departments: reached.departments.map(d => d.name) } : {}), ...(sent.every(row => !proposedIds.has(row.id)) ? { repeated: true } : {}) }
      }
      to = wanted[0] ?? ''
      // A reply to an app: words only, kept as a message of the person's and handed to the app's callback address.
      // Nobody reads it here, so it is never unread; an app that has no callback address takes no replies.
      const appTo = /^app:(zya_[0-9a-f]{16})$/.exec(String(to).trim())
      if (appTo) {
        const target = appEvents ? await appEvents.replyTarget(appTo[1]) : null
        if (!target) throw appError('MESSAGE_APP_NO_REPLIES')
        if (rich || uris.length || toAgent || asked === 'task') throw appError('MESSAGE_APP_TEXT_ONLY')
        // A retry under the same request id is answered with the first reply; the app is not called again.
        const appKey = sendRequestKey(requestId, `app:${target.id}`), print = appKey ? sendPrint(text, [], kept, null) : null
        const earlier = appKey ? await store.byRequest(me.id, appKey) : null
        if (earlier) return { ...view(sameSend(earlier, print, text), me.id, lang), repeated: true }
        const id = randomUUID()
        const row = await store.add({ quiet: true, id, fromId: me.id, fromName: me.name, toId: `app:${target.id}`, toName: target.name, body: text, attachments: kept, fromAgent: sentFrom,
          marks: { toApp: target, ...(appKey ? { sendPrint: print } : {}) }, ...(appKey ? { requestId: appKey } : {}) })
        if (row.id !== id) return { ...view(sameSend(row, print, text), me.id, lang), repeated: true }
        // Queued for the app before this answers, so a restart does not lose it; the app hears of it at once or later.
        await appEvents.reply({ appId: target.id, messageId: row.id, user: { id: me.id, name: me.name }, text, files: kept.map(appFileOf) })
        return view(row, me.id, lang)
      }
      // To oneself: a job for one's own other agent. It needs the agent named, or it would be a note to nobody.
      const toSelf = SELF.includes(String(to ?? '').trim().toLowerCase()) || String(to ?? '').trim() === me.id || (toAgent && String(to ?? '').trim() === me.name)
      if (toSelf && !toAgent) throw appError('MESSAGE_SELF_NEEDS_AGENT')
      const person = toSelf ? { id: me.id, name: me.name } : await recipient(to)
      const retryKey = directRequestId ? null : sendRequestKey(requestId, person.id)
      const print = retryKey ? sendPrint(text, uris, kept, rich) : null
      if (directRequestId || retryKey) {
        const previous = await store.byRequest(me.id, directRequestId ?? retryKey)
        if (previous && retryKey) return { ...view(sameSend(previous, print, text, intent), me.id, lang), repeated: true }
        if (previous) return view(previous, me.id)
      }
      const attachments = []
      if (!toSelf) for (const uri of uris) await checkShare?.(scopeOf?.(uri) ?? scope, uri, permit, person.id)
      // One's own entries need no sharing with oneself; they are attached as they are.
      for (const uri of uris) attachments.push(toSelf ? { uri, title: decodeURIComponent(uri.replace(/\/+$/, '').split('/').pop()).replace(/^\d{4}-\d{2}-\d{2}_/, '') } : await share(scopeOf?.(uri) ?? scope, uri, person, permit))
      // A task for one person is still a task: it has its id, and shows among the jobs the sender handed out.
      const taskId = intent.task ? (retryKey ? sendTaskId(me.id, requestId) : randomUUID()) : null
      // Which message this answers, kept only when it is one this person received from that peer and still keeps; any other
      // id (none such, someone else's, one they sent or deleted) is dropped and the message goes as an ordinary one, without an error.
      const answering = !toSelf && typeof replyToId === 'string' && replyToId && replyToId.length <= 64 ? await store.get(replyToId) : null
      const replyTo = answering && answering.toId === me.id && answering.fromId === person.id && !answering.toDeletedAt ? answering.id : null
      // For duty grouping, also allow the sender to quote their own earlier message to this peer.
      const ownQuote = answering?.fromId === me.id && answering.toId === person.id && !answering.fromDeletedAt
      const dutyReplyToId = ownQuote ? answering.id : replyTo ? answering.marks?.replyToId : null
      const marks = replyToId ? {
        ...(replyTo ? { replyToId: replyTo } : {}),
        ...(dutyReplyToId ? { dutyReplyToId } : {}),
        ...(!replyTo && !dutyReplyToId ? { quotedForDuty: true } : {}),
      } : null
      const row = await write(db => save(db, { toId: person.id, toName: person.name, attachments: [...attachments, ...kept], taskId, marks: retryKey ? { ...(marks ?? {}), sendPrint: print } : marks,
        ...(directRequestId || retryKey ? { requestId: directRequestId ?? retryKey } : {}) }))
      if (retryKey && !proposedIds.has(row.id)) return { ...view(row, me.id, lang), repeated: true }
      if (!toSelf) {
        emitUserEvent(person.id, {
          type: 'message.new', messageId: row.id, fromId: row.fromId, fromName: row.fromName,
          body: row.body ?? '', attachments: row.attachments ?? [], sentAt: row.createdAt,
          replyToId: row.marks?.replyToId ?? null, taskId: row.taskId ?? null,
        })
        if (!sentFrom) {
          emitUserEvent(me.id, { type: 'message.activity', kind: 'reply', peerId: person.id, messageId: row.id, sentAt: row.createdAt })
        }
      }
      const saved = row
      if (replyTo && !toSelf) await autoResolveStrongPoke(replyTo, me.id)
      let openTasks
      if ((asked === null || asked === 'message') && !toSelf) {
        const pending = await answered(await store.list(me.id, { box: 'inbox', peer: person.id, limit: OPEN_SCAN }), store, me.id)
        openTasks = pending.filter(r => r.fromId === person.id && r.taskId && needsMe(r)).slice(0, 3).map(r => ({ id: r.id, body: String(bodyFor(r, lang)).slice(0, 60) }))
      }
      return {...view(saved, me.id, lang),...fallback,...(openTasks?.length ? { openTasks } : {})}
    },
    /** What reached this person, newest first. With announce, only what their agent has not told them yet, and it is marked told. */
    /**
     * With open, only what still needs this person: unread messages, and tasks neither reported on nor answered.
     * `peer` (a name or an id) keeps to one person, `q` to messages with those words in them or in how they ended.
     */
    async replyCandidates(principal, query) {
      return store.replyCandidates(mine(principal).id, query)
    },
    async inbox(principal, { unread = false, announce = false, limit, agent, open = false, peer, q, holder, includeGroups=true, prefs } = {}) {
      const me = mine(principal), want = listOptions({ limit, peer, q }, open ? 50 : 20)
      const deliveryPrefs = announce ? await routing(me, agent, prefs) : null
      const listed = await store.list(me.id, { box: 'inbox', open, unread, unannounced: announce,
        ...(deliveryPrefs && (deliveryPrefs.primaryAgent || deliveryPrefs.dutyActive) ? { delivery: deliveryPrefs } : {}), ...want, limit: announce ? 5 : open ? OPEN_SCAN : want.limit, agent: AGENTS.includes(String(agent ?? '').toLowerCase()) ? String(agent).toLowerCase() : undefined })
      // What the person put away is no longer asked about; only the full list (neither open, unread nor announce) shows it.
      let rows = announce || open || unread ? listed.filter(r => !r.dismissedAt) : listed
      if (announce && deliveryPrefs && store.claimAnnouncements) {
        const ids = await store.claimAnnouncements(me.id, rows.map(row => row.id), agentOf(agent))
        rows = rows.filter(row => ids.has(row.id))
      }
      if (announce && rows.length) {
        for (const row of rows.filter(infoMessage)) {
          await store.read(me.id, row.id)
          const updated = await store.get(row.id)
          if (updated) Object.assign(row, updated)
        }
        if (!deliveryPrefs || !store.claimAnnouncements) await store.announced(me.id, rows.map(r => r.id))
      }
      await answered(rows, store, me.id)
      const lang = readerLocale(me)
      const direct = await Promise.all((open ? rows.filter(needsMe).slice(0, want.limit) : rows).map(r => viewFor(r, me.id, lang)))
      if (!groupService || !includeGroups) return direct
      const grouped = (await groupService.inbox(me,{unread,claim:announce,holder, ...(deliveryPrefs ? { deliver: forGroup(deliveryPrefs, agent) } : {})})).filter(m=>(!peer||[m.from,m.fromId].includes(peer)) && (!q||m.body.includes(q)))
      const listTime = m => +new Date(open ? m.reopenedAt ?? m.sentAt : m.sentAt)
      return [...direct,...grouped].sort((a,b)=>listTime(b)-listTime(a)).slice(0,announce?direct.length+grouped.length:want.limit)
    },
    /**
     * What this person was told of and still has not opened. The agent says so again every time they talk to it, until
     * it is read: one mention is lost in a long run of work. A message for one agent waits for that agent alone.
     */
    async waiting(principal, { agent, except = [], prefs } = {}) {
      const me = mine(principal), who = AGENTS.includes(String(agent ?? '').toLowerCase()) ? String(agent).toLowerCase() : undefined
      const deliveryPrefs = await routing(me, agent, prefs)
      const rows = (await store.list(me.id, { box: 'inbox', unread: true, limit: 50, agent: who,
        ...(deliveryPrefs && (deliveryPrefs.primaryAgent || deliveryPrefs.dutyActive) ? { delivery: deliveryPrefs } : {}),
      })).filter(r => !infoMessage(r) && !r.dismissedAt && r.announcedAt && !except.includes(r.id) && (!r.toAgent || r.toAgent === who))
      const lang = readerLocale(me)
      return { total: rows.length, messages: await Promise.all(rows.slice(0, 5).map(r => viewFor(r, me.id, lang))) }
    },
    /**
     * Unread messages are offered ("deal with it in a session of its own?") by one conversation only. The first to ask
     * holds a message; to it the message is 'new', and 'held' on its later turns. Every other conversation gets
     * 'elsewhere' and says so in one line. The hold ends when the message is read, or by itself after HOLD_MS, so a
     * message whose session never started comes up again. What the person handed to an agent is not held: it is done.
     */
    async hold(principal, list, { agent, session, prefs, now = Date.now() } = {}) {
      const me = mine(principal), id = String(session ?? '').trim()
      const deliveryPrefs = await routing(me, agent, prefs)
      if (deliveryPrefs) list = list.filter(row => row.groupId || forDirect(row, deliveryPrefs, agent))
      if (!id || !store.hold) return list
      const holder = `${AGENTS.includes(String(agent ?? '').toLowerCase()) ? String(agent).toLowerCase() : 'agent'}:${id}`.slice(0, 160)
      const held = []
      for (const m of list) {
        const state = m.groupId || m.handed || m.read || m.info || m.dismissed ? null : await store.hold(me.id, m.id, holder, new Date(now - HOLD_MS), new Date(now))
        held.push(state ? { ...m, hold: state } : m)
      }
      return held
    },
    /** Everything between this person and the others, received and sent, newest first: for finding what someone said. */
    async search(principal, { limit, peer, q } = {}) {
      const me = mine(principal), lang = readerLocale(me)
      return (await answered(await store.list(me.id, { box: 'all', ...listOptions({ limit, peer, q }) }), store, me.id)).map(r => view(r, me.id, lang))
    },
    async searchDirect(principal, { q = '', limit = 25 } = {}) {
      const me = mine(principal)
      const text = String(q ?? '').trim().slice(0, 100)
      if (!text) return []
      const capped = Math.max(1, Math.min(50, Math.floor(Number(limit)) || 25))
      const rows = store.searchDirect
        ? await store.searchDirect(me.id, { q: text, limit: capped })
        : (await store.list(me.id, { box: 'all', q: text, limit: capped })).filter(r => !infoMessage(r) && !r.marks?.pat)
      await answered(rows, store, me.id)
      return Promise.all(rows.map(r => viewFor(r, me.id, readerLocale(me))))
    },
    async searchPeers(principal, { q = '', peerIds = [], includeSelf = false, limit = 20 } = {}) {
      const me = mine(principal)
      const text = String(q ?? '').trim().slice(0, 100)
      const capped = Math.max(1, Math.min(30, Math.floor(Number(limit)) || 20))
      if (!store.searchPeers) return []
      const items = await store.searchPeers(me.id, { q: text, peerIds, includeSelf, limit: capped })
      const latestRows = items.map(item => item.latestRow).filter(Boolean)
      if (latestRows.length) await answered(latestRows, store, me.id)
      return Promise.all(items.map(async ({ latestRow, ...rest }) => ({
        ...rest,
        ...(latestRow ? { latestMessage: await viewFor(latestRow, me.id, readerLocale(me)) } : {}),
      })))
    },
    /**
     * 和一个人（或 'self'）之间的一页消息，新的在前，和收件、发件列表里看得到的是同一批（拍一拍、系统通知也在）。
     * before 是上一页最后一条的位置「毫秒_编号」，只给比它更早的；hasMore 说再往前还有没有。
     */
    async peerMessages(principal, { peerId = '', limit = 5, before = '' } = {}) {
      const me = mine(principal)
      const pid = String(peerId ?? '').trim().slice(0, 128)
      if (!pid) return { messages: [], hasMore: false }
      const at = /^(\d{1,15})_([\w-]{1,64})$/.exec(String(before ?? ''))
      if (before && !at) throw localizedError('MESSAGE_INVALID', 400, null, { key: 'messages.peer.cursor' })
      const capped = Math.max(1, Math.min(PEER_PAGE_MAX, Math.floor(Number(limit)) || 5))
      const listed = await store.peerPage(me.id, { peerId: pid === 'self' ? me.id : pid, limit: capped + 1, ...(at ? { before: { at: Number(at[1]), id: at[2] } } : {}) })
      const rows = await answered(listed.slice(0, capped), store, me.id)
      return { messages: await Promise.all(rows.map(r => viewFor(r, me.id, readerLocale(me)))), hasMore: listed.length > capped }
    },
    async visibleByIds(principal, ids = []) {
      const me = mine(principal)
      const clean = [...new Set((ids ?? []).map(id => String(id ?? '').trim()).filter(Boolean))].slice(0, 20)
      if (!clean.length || !store.getMany) return []
      const rows = (await store.getMany(clean)).filter(r => {
        if (!r || infoMessage(r)) return false
        const received = r.toId === me.id && !r.toDeletedAt
        const sentByMe = r.fromId === me.id && !r.fromDeletedAt && !(r.toId === r.fromId && r.toDeletedAt)
        return received || sentByMe
      })
      await answered(rows, store, me.id)
      return Promise.all(rows.map(r => viewFor(r, me.id, readerLocale(me))))
    },
    /** What this person sent, newest first. With open, only the tasks still awaited: neither reported on nor answered. */
    async sent(principal, { limit, open = false, peer, q } = {}) {
      const me = mine(principal), want = listOptions({ limit, peer, q }, open ? 50 : 20), lang = readerLocale(me)
      const rows = await answered(await store.list(me.id, { box: 'sent', ...want, limit: open ? OPEN_SCAN : want.limit }), store, me.id)
      return (open ? rows.filter(awaited).slice(0, want.limit) : rows).map(r => view(r, me.id, lang))
    },
    /**
     * News for the sender about what they sent: how each message ended, handed out once and to one conversation only.
     * Each ending is claimed before it is told, so two conversations asking at the same moment do not both get it.
     * That a message was read is not news for the conversation; the panel shows it.
     */
    async updates(principal, {holder, agent, prefs} = {}) {
      const me = mine(principal), rows = []
      const deliveryPrefs = await routing(me, agent, prefs)
      if (deliveryPrefs?.primaryAgent && deliveryPrefs.primaryAgent !== agentOf(agent)) return []
      for (const r of await store.untold(me.id)) if (await store.claim(me.id, r.id, r.outcomeAt)) rows.push(r)
      const grouped=groupService ? (await groupService.inbox(me,{claim:true,outcomes:true,holder, ...(deliveryPrefs ? { deliver: forGroup(deliveryPrefs, agent) } : {})})).map(m=>({id:m.id,groupId:m.groupId,groupName:m.groupName,task:{id:m.job.id,total:m.job.total,done:m.job.done,declined:m.job.declined,working:m.job.working,read:m.job.read,unread:m.job.unread},to:m.from,event:m.event,body:m.taskBody,note:m.body,at:m.sentAt,results:m.attachments.length})) : []
      if (!rows.length) return grouped
      // News of one part of a job says how far the whole job has got.
      const jobs = new Map(), lang = readerLocale(me)
      for (const id of new Set(rows.map(r => r.taskId).filter(Boolean))) jobs.set(id, { id, ...tally(await answered((await store.byTask(id)).filter(r => r.fromId === me.id && !r.fromDeletedAt), store, me.id)) })
      return grouped.concat(rows.map(r => ({ id: r.id, to: r.fromId === r.toId ? t(lang, 'messages.updates.ownAgent', { agent: AGENT_NAMES[r.toAgent] ?? 'Agent' }) : r.toName, body: bodyFor(r, lang), event: r.outcome, note: r.outcomeNote ?? '', at: r.outcomeAt,
        ...(r.outcomeAttachments?.length ? { results: r.outcomeAttachments.length } : {}), ...(jobs.has(r.taskId) ? { task: jobs.get(r.taskId) } : {}) })))
    },
    /** A job handed to several people, for the one who handed it out: who has read it, who is done, and what each sent back. */
    async task(principal, taskId) {
      const me = mine(principal), id = String(taskId ?? '').trim().toLowerCase(), own = async task => (await store.byTask(task)).filter(r => r.fromId === me.id && !r.fromDeletedAt)
      if (groupService) {
        const gid=await groupService.locate(id)
        if(gid) return groupService.open(me,gid,id,true)
        if (/^[0-9a-f-]{8,35}$/.test(id)) {
          const jobs = await groupService.jobs(me, { prefix: id, limit: 2 })
          if(jobs.length>1 || jobs.length && (await store.list(me.id,{box:'sent',limit:OPEN_SCAN})).some(r=>r.taskId?.startsWith(id))) throw appError('MESSAGE_TASK_AMBIGUOUS')
          if(jobs.length) return jobs[0]
        }
      }
      let rows = await own(id)
      // The first eight characters or more are enough, as they are when a reminder names a task.
      if (!rows.length && /^[0-9a-f-]{8,35}$/.test(id)) {
        const found = [...new Set((await store.list(me.id, { box: 'sent', limit: OPEN_SCAN })).map(r => r.taskId).filter(task => task?.startsWith(id)))]
        if (found.length > 1) throw appError('MESSAGE_TASK_AMBIGUOUS')
        if (found.length) rows = await own(found[0])
      }
      // Asked by someone it was handed to: the summary is the sender's, but their own message of it is one command away.
      if (!rows.length && await handedTo(me.id, id)) throw appError('MESSAGE_TASK_NOT_YOURS', 400, { id })
      if (!rows.length) throw appError('MESSAGE_TASK_NOT_FOUND', 404)
      return jobOf(await answered(rows, store, me.id), readerLocale(me))
    },
    /** The jobs this person handed out lately, newest first. With open, only those someone has still not reported on or answered. */
    async tasks(principal, { limit, open = false } = {}) {
      const me = mine(principal), most = Math.min(Math.max(Math.trunc(Number(limit)) || 10, 1), 50), lang = readerLocale(me)
      const listed = await store.list(me.id, { box: 'sent', limit: OPEN_SCAN })
      const out = []
      for (const id of new Set(listed.map(r => r.taskId).filter(Boolean))) {
        if (out.length >= most) break
        // A job everyone listed has reported on is not looked up again when only the open ones are wanted.
        if (open && listed.filter(r => r.taskId === id).every(r => r.outcome)) continue
        const rows = await answered((await store.byTask(id)).filter(r => r.fromId === me.id && !r.fromDeletedAt), store, me.id)
        if (!rows.length) continue
        const job = jobOf(rows, lang)
        if (!open || jobOpen(job)) out.push(job)
      }
      if (!groupService) return out
      const grouped = await groupService.jobs(me, { open, limit: most })
      return [...out, ...grouped].sort((a,b) => +new Date(b.sentAt) - +new Date(a.sentAt)).slice(0, most)
    },
    /**
     * The person a message is for hands it to one of their own agents to deal with: that agent brings it up on their
     * next word to it, as theirs to act on, and the others stop mentioning it.
     */
    /** ready, when given, is asked once the message is known to be this person's: it may refuse before anything is written. */
    async handoff(principal, id, agent, { ready, prompt, desktop } = {}) {
      const { me, row, side } = await own(principal, id)
      if (side !== 'to') throw appError('MESSAGE_RECIPIENT_ONLY', 403, null, { key: 'messages.recipientOnly.handoff' })
      if (ready) await ready()
      const which = String(agent ?? '').trim().toLowerCase(), lang = readerLocale(me)
      if (!AGENTS.includes(which)) throw appError('MESSAGE_AGENT_INVALID', 400, { agents: joined(lang, AGENTS) })
      if (prompt !== undefined && (typeof prompt !== 'string' || [...prompt.trim()].length < 1 || [...prompt.trim()].length > 1000)) throw appError('MESSAGE_PROMPT_INVALID', 400, { max: 1000 })
      const handoffPrompt = prompt === undefined ? '' : prompt.trim()
      if (desktop !== undefined || row.marks?.desktopHandoff) {
        const step = await discussionWrite(async db => {
          let next
          await db.mark(row.id, marks => {
            next = desktopStep(marks.desktopHandoff, which, desktop)
            if (next) marks.desktopHandoff = next
            else delete marks.desktopHandoff
            return marks
          })
          if (next === undefined) throw localizedError('MESSAGE_INVALID', 404, null, { key: 'messages.peer.missing' })
          if (!next || next.phase === 'commit') await db.hand(me.id, row.id, which, handoffPrompt)
          return next
        })
        if (step) return { desktop: step }
      } else await store.hand(me.id, row.id, which, handoffPrompt)
      emitUserEvent(me.id, {
        type: 'message.handoff', messageId: row.id, fromId: row.fromId, fromName: row.fromName,
        body: row.body ?? '', attachments: row.attachments ?? [], toAgent: which, handoffPrompt, sentAt: row.createdAt,
      })
      return view({ ...row, toAgent: which, handoffPrompt, handedAt: new Date() }, me.id, lang)
    },
    /**
     * The sender says 知道了 to how a message of theirs ended. Kept with the message, so it holds on every device, and
     * their agent no longer brings that ending up as news. An ending changed afterwards is to be seen again.
     */
    async seen(principal, id) {
      await notForGroups(principal, id, 'messages.inGroup.seen')
      const { me, row } = await own(principal, id)
      // Asked of who sent it, not of which side they are on: a job for one's own agent has its sender on both.
      if (row.fromId !== me.id) throw appError('MESSAGE_SENDER_ONLY', 403, null, { key: 'messages.senderOnly.seen' })
      if (!MESSAGE_OUTCOMES.includes(row.outcome)) throw appError('MESSAGE_NOT_REPORTED', 409)
      if (!row.outcomeSeenAt) await store.seen(me.id, row.id)
      const [fresh] = await answered([await store.get(row.id)], store, me.id)
      return view(fresh, me.id, readerLocale(me))
    },
    async close(principal, id) {
      await notForGroups(principal, id, 'messages.inGroup.close')
      const { me, row } = await own(principal, id)
      if (row.fromId !== me.id) throw appError('MESSAGE_SENDER_ONLY', 403, null, { key: 'messages.senderOnly.close' })
      if (!row.taskId) throw appError('MESSAGE_NOT_A_TASK', 400)
      if (row.outcome === 'done' || row.outcome === 'declined') throw appError('MESSAGE_TASK_REPORTED', 409)
      if (!row.outcome) {
        await store.close(me.id, row.id)
        const checked = await store.get(row.id)
        if (checked?.outcome === 'done' || checked?.outcome === 'declined') throw appError('MESSAGE_TASK_REPORTED', 409)
      }
      await autoResolveStrongPoke(row.id)
      const fresh = await store.get(row.id)
      return view(fresh, me.id, readerLocale(me))
    },
    /**
     * The recipient, or the agent dealing with it for them, says it is being worked on, with one line on how far it is.
     * The sender sees 处理中 instead of only 已读; nothing is announced, and how it ends is still reported with `report`.
     */
    /**
     * The recipient puts one message away for themself: it is not brought up again, and it is not read. The sender
     * sees no change. Opening it later reads it as usual. A message in a group is not covered here: mute the group.
     */
    async dismiss(principal, id) {
      await notForGroups(principal, id, 'messages.inGroup.dismiss')
      const { me, row, side } = await own(principal, id)
      if (side !== 'to') throw appError('MESSAGE_RECIPIENT_ONLY', 403, null, { key: 'messages.recipientOnly.dismiss' })
      await store.dismiss(me.id, row.id)
      if (!row.taskId) await notifyDutySettled(me, row.id, 'dismissed')
      return view(await store.get(row.id), me.id, readerLocale(me))
    },
    // wait：{ waiting, waitRef }，「在等什么」只有群任务有（指派记录上存一句），一对一的消息没有这一格。
    // fromAgent：命令行带的 AI 名字（X-Dazi-Agent），和 --done 一样交给群任务认是哪个席位的那份。
    async working(principal, id, note, via = 'agent', wait = {}, fromAgent = '', { clear = false } = {}) {
      const gid = groupService && await groupService.locate(id)
      const waiting = wait?.waiting ?? undefined, waitRef = wait?.waitRef ?? undefined
      if (gid && clear) throw appError('MESSAGE_CLEAR_DIRECT_ONLY', 400)
      if (gid) return (await groupService.mutate(principal,gid,id,'state',{state:'working',note,requestId:randomUUID(),...(fromAgent ? { fromAgent } : {}),
        ...(waiting !== undefined ? { waiting } : {}), ...(waitRef !== undefined ? { waitRef } : {})}, via)).message
      if (waiting !== undefined || waitRef !== undefined) throw appError('MESSAGE_WAIT_GROUP_ONLY')
      const { me, row, side } = await own(principal, id, { receivedPrefix: true })
      if (side !== 'to') throw appError('MESSAGE_RECIPIENT_ONLY', 403, null, { key: 'messages.recipientOnly.working' })
      if (clear) {
        await store.clearWorking(me.id, row.id)
      } else {
        if (row.outcome === 'cancelled') throw appError('MESSAGE_TASK_CLOSED', 409)
        if (row.outcome) throw appError('MESSAGE_ALREADY_REPORTED')
        const text = String(note ?? '').trim().slice(0, 300)
        const by = via === 'human' ? 'human' : 'agent'
        if (!row.readAt || (by === 'human' && !row.seenAt)) await store.read(me.id, row.id, by)
        await store.working(me.id, row.id, text, by)
        emitUserEvent(me.id, { type: 'message.activity', kind: 'working', messageId: row.id, workingBy: by, note: text })
      }
      const fresh = await store.get(row.id)
      if (!fresh || fresh.toDeletedAt) throw appError('MESSAGE_NOT_FOUND', 404)
      await answered([fresh], store, me.id)
      return view(fresh, me.id, readerLocale(me))
    },
    async following(principal) {
      const me = mine(principal)
      return (await store.following(me.id)).filter(r => !machineId(r.fromId)).map(r => ({ kind: 'dm', messageId: r.id, to: { id: r.fromId, name: r.fromName },
        what: r.workingNote ?? '', since: r.workingAt, task: Boolean(r.taskId) }))
    },
    // The person answered what their duty handed them from a private message with a promise of later: on as theirs.
    async followFromDuty(principal, id, note) {
      const { me, row, side } = await own(principal, id)
      if (side !== 'to' || row.outcome || row.fromId === row.toId) return null
      await store.working(me.id, row.id, [...String(note ?? '').trim()].slice(0, 300).join(''), 'human')
      return { kind: 'dm', messageId: row.id }
    },
    // The duty item this message was marked for has ended (duty.mjs tick): its own mark goes, anybody else's stays.
    async dutyItemEnded(userId, id, item) { await store.clearWorking(userId, id, item) },
    // 做完了: reported done by the person (the sender hears of it as of any 已处理); 放手: no longer on it.
    async settleFollowing(principal, id, action) {
      const { row, side } = await own(principal, id)
      if (side !== 'to') throw appError('MESSAGE_NOT_FOUND', 404)
      if (row.outcome || !row.workingAt) throw Object.assign(appError('DUTY_NOT_FOLLOWING', 409), { code: 'DUTY_NOT_FOLLOWING' })
      if (action === 'finish') return this.report(principal, row.id, { outcome: 'done', note: '' }, { via: 'human' })
      return this.working(principal, row.id, '', 'human', {}, '', { clear: true })
    },
    /**
     * Opens one message for its recipient (which marks it read) or its sender. `via` says whose hand: 'human' is the
     * person in the panel, anything else their agent. The person opening one their agent already read still counts.
     */
    async open(principal, id, via) {
      const gid = groupService && await groupService.locate(id)
      if (gid) return groupService.open(principal,gid,id,false,true,via === 'human' ? 'human' : 'agent')
      const { me, row, side } = await own(principal, id)
      const by = via === 'human' ? 'human' : 'agent'
      if (side === 'to' && (!row.readAt || (by === 'human' && !row.seenAt))) {
        await store.read(me.id, row.id, by)
        Object.assign(row, await store.get(row.id))
        if (by === 'human') {
          emitUserEvent(me.id, { type: 'message.activity', kind: 'read', messageId: row.id, readAt: row.seenAt || row.readAt })
        }
      }
      await answered([row], store, me.id)
      const message = view(row, me.id, readerLocale(me))
      if (by === 'human') return message
      const [ref, root] = await Promise.all([directReply(row, me.id), directRoot(row, me.id)])
      const reply = ref ? view(ref, me.id) : row.marks?.replyRecalled
        ? { id: row.marks.replyToId, from: row.toName, fromId: row.toId, sentAt: row.marks.replyRecalled.at, recalled: true }
        : undefined
      return withMessageContext(message, reply, root && view(root, me.id))
    },
    async pendingReviews(principal, peer) {
      const rows = await store.reviewCandidates(mine(principal).id, peer)
      return rows.filter(r => !presenceView(r.marks, r.body).endorsed)
        .map(r => ({ id: r.id, asked: Boolean(r.marks.reviewAsk) }))
    },
    async participation(principal, id, action, on) {
      const { me, row } = await own(principal, id)
      let ask = false
      await store.mark(row.id, (marks, body) => {
        const next = changePresence(marks, body, row.fromId, me, action, on)
        ask = Boolean(next && action === 'review-ask')
        return next
      })
      if (ask) await notifyReview?.({ id: row.fromId, name: row.fromName }, row.id, me)
      const updated = await store.get(row.id)
      await answered([updated], store, me.id)
      return view(updated, me.id, readerLocale(me))
    },
    /**
     * Puts one of the few faces on a message, or takes one's own off again. Either of the two people may. Nobody is
     * reminded. A person putting a face on what was sent to them has seen it; an agent doing so changes nothing else,
     * and does not cheer its own person's message.
     */
    async react(principal, id, { emoji, on, fromAgent } = {}, via) {
      const gid = groupService && await groupService.locate(id)
      if (gid) return (await groupService.react(principal, gid, id, { emoji, ...(on === undefined ? {} : { on }), ...(fromAgent ? { fromAgent } : {}) }, via)).message
      const { me, row, side } = await own(principal, id)
      if (!EMOJIS.includes(emoji)) throw appError('MESSAGE_EMOJI_UNKNOWN', 400, { emojis: EMOJIS.join(' ') })
      if (on !== undefined && typeof on !== 'boolean') throw appError('MESSAGE_REACTION_SWITCH_INVALID')
      if (row.fromId === row.toId) throw appError('MESSAGE_REACTION_REFUSED', 400, null, { key: 'messages.reaction.ownAgent' })
      if (row.marks?.pat) throw appError('MESSAGE_REACTION_REFUSED', 400, null, { key: 'messages.reaction.pat' })
      const by = via === 'human' ? 'human' : 'agent', want = on !== false
      const same = r => r.id === me.id && r.emoji === emoji && r.by === by
      if ((row.marks?.reactions ?? []).some(same) !== want) {
        if (want && by === 'agent') {
          if (side === 'from') throw appError('MESSAGE_REACTION_REFUSED', 400, null, { key: 'messages.reaction.agentOnOwn' })
          await spend(me.id, row.fromId)
        }
        const agent = by === 'agent' ? agentOf(fromAgent) : ''
        await store.mark(row.id, marks => {
          const list = marks.reactions ?? []
          if (list.some(same) === want) return
          if (!want) return { ...marks, reactions: list.filter(r => !same(r)) }
          if (list.length >= 50) throw appError('MESSAGE_REACTION_REFUSED', 400, null, { key: 'messages.reaction.tooMany' })
          return { ...marks, reactions: [...list, { emoji, id: me.id, name: me.name, by, at: new Date().toISOString(), ...(agent ? { agent } : {}) }] }
        })
        if (want && by === 'human' && side === 'to' && !row.seenAt) await store.read(me.id, row.id, 'human')
        if (want && by === 'human' && side === 'to') {
          emitUserEvent(me.id, { type: 'message.activity', kind: 'react', messageId: row.id, emoji })
        }
      }
      const [fresh] = await answered([await store.get(row.id)], store, me.id)
      return view(fresh, me.id, readerLocale(me))
    },
    /**
     * A pat between two people: one small line in their conversation. It is born read, so it is nobody's unread
     * message and no agent brings it up; the same person is not patted twice within a few minutes.
     * What it says is kept as an event (system-events.mjs), put into words for whoever reads it; its body is the
     * words in the patter's language.
     */
    async pat(principal, { to, fromAgent } = {}, via) {
      const me = mine(principal), lang = readerLocale(me), wanted = String(to ?? '').trim()
      if (wanted && [me.id, me.name].includes(wanted)) throw appError('MESSAGE_PAT_SELF')
      if (/^(?:app|bot):/.test(wanted)) throw appError('MESSAGE_PAT_APP', 400)
      const peer = await pickUser(me, wanted)
      const lately = await store.between(me.id, peer.id, new Date(Date.now() - PAT_GAP_MS))
      if (lately.some(m => m.fromId === me.id && m.marks?.pat)) throw appError('MESSAGE_LIGHT_LIMIT', 429, { name: peer.name }, { key: 'messages.light.patGap' })
      const agent = via === 'human' ? null : agentOf(fromAgent) || 'agent'
      if (agent) await spend(me.id, peer.id)
      const event = systemEvent('messages.event.patted', { name: peer.name })
      const row = { id: randomUUID(), fromId: me.id, fromName: me.name, toId: peer.id, toName: peer.name, body: renderEvent(lang, event),
        attachments: [], fromAgent: agent, marks: { pat: { id: peer.id, name: peer.name }, event }, quiet: true }
      return view(await store.add({ ...row, toLocale: await readsIn(peer, row) }), me.id, lang)
    },
    /** The recipient says how it ended: handled (with what was done) or declined (with why). Reported back to the sender. */
    async report(principal, id, { outcome, note, attach, files } = {}, { scope, scopeOf, fromAgent, via } = {}) {
      const gid = groupService && await groupService.locate(id)
      if (gid) {
        if (!MESSAGE_OUTCOMES.includes(outcome)) throw appError('MESSAGE_OUTCOME_INVALID', 400, null, { key: 'messages.invalid.outcomeChoice' })
        if (files !== undefined && !Array.isArray(files)) throw appError('MESSAGE_FILES_INVALID', 400, null, { key: 'messages.invalid.filesList' })
        const attachments = [...uniqueUris(attach,'attach').map(uri => ({uri})), ...(files ?? []).map(fileId => ({fileId}))]
        return (await groupService.mutate(principal,gid,id,'state',{state:outcome,note,fromAgent,requestId:`legacy-${id}-${outcome}`,attachments}, via)).message
      }
      const { me, row, side } = await own(principal, id, { receivedPrefix: true })
      if (side !== 'to') throw appError('MESSAGE_RECIPIENT_ONLY', 403, null, { key: 'messages.recipientOnly.report' })
      if (row.outcome === 'cancelled') throw appError('MESSAGE_TASK_CLOSED', 409)
      if (outcome === 'reopen') {
        if (machineId(row.fromId) || row.fromId === row.toId) throw appError('MESSAGE_REOPEN_DIRECT_ONLY', 400)
        if (!await store.reopen(me.id, row.id)) throw appError('MESSAGE_REOPEN_FAILED', 409)
        return view(await store.get(row.id), me.id, readerLocale(me))
      }
      if (!MESSAGE_OUTCOMES.includes(outcome)) throw appError('MESSAGE_OUTCOME_INVALID')
      const text = typeof note === 'string' ? note.trim() : ''
      if (text.length > NOTE_MAX) throw appError('MESSAGE_NOTE_TOO_LONG', 400, { max: NOTE_MAX })
      if (/^(?:app|bot):/.test(row.fromId) && (attach?.length || files?.length)) throw appError('MESSAGE_APP_TEXT_ONLY', 400, null, { key: 'messages.report.appTextOnly' })
      // What was made goes back with the answer: the sender is given the right to read each entry, as with an attachment.
      // What an earlier answer already carried stays as it was when the answer is changed: it is named again, not sent again.
      const results = [], had = row.outcomeAttachments ?? []
      const uris = uniqueUris(attach, 'attach')
      if (row.fromId !== row.toId) for (const uri of uris) {
        const from = scopeOf?.(uri) ?? scope
        if (from) await checkShare?.(from, uri)
      }
      for (const uri of uris) {
        const before = had.find(a => a.uri === uri)
        if (before) { results.push(before); continue }
        const from = scopeOf?.(uri) ?? scope
        if (!from) throw appError('MESSAGE_REPORT_NEEDS_SKILL')
        results.push(row.fromId === row.toId ? { uri, title: decodeURIComponent(uri.replace(/\/+$/, '').split('/').pop()).replace(/^\d{4}-\d{2}-\d{2}_/, '') } : await share(from, uri, { id: row.fromId, name: row.fromName }))
      }
      // Files made for it go back as they are, like a message's files: the originals, not entries.
      const fileIds = [...new Set(Array.isArray(files) ? files.map(String) : files === undefined ? [] : [null])]
      if (fileIds.some(fileId => !/^[0-9a-f]{32}$/.test(String(fileId)))) throw appError('MESSAGE_FILES_INVALID')
      if (results.length + fileIds.length > ATTACH_MAX) throw appError('MESSAGE_ATTACHMENTS_TOO_MANY', 400, { max: ATTACH_MAX })
      const carried = fileId => had.find(a => !a.uri && a.fileId === fileId)
      if (fileIds.some(fileId => !carried(fileId)) && (!keptFile || !scope)) throw appError('MESSAGE_REPORT_NEEDS_SKILL', 400, null, { key: 'messages.report.files' })
      for (const fileId of fileIds) {
        if (carried(fileId)) { results.push(carried(fileId)); continue }
        const file = await keptFile(scope, fileId)
        results.push({ ...file, title: file.fileName.replace(/\.[^.]+$/, ''), project: scope.project?.name ?? '' })
      }
      // The authenticated source determines who dealt with the task.
      const by = via === 'human' ? 'human' : 'agent'
      if (!row.readAt || (by === 'human' && !row.seenAt)) await store.read(me.id, row.id, by)
      const outcomeAgent = by === 'agent' ? agentOf(fromAgent) || 'agent' : null
      const applied = await store.outcome(me.id, row.id, outcome, text, results, outcomeAgent)
      if (!applied) {
        const fresh = await store.get(row.id)
        if (fresh?.outcome === 'cancelled') throw appError('MESSAGE_TASK_CLOSED', 409)
        if (MESSAGE_OUTCOMES.includes(fresh?.outcome)) await notifyDutySettled(me, row.id, 'reported')
        return view(fresh, me.id, readerLocale(me))
      }
      await notifyDutySettled(me, row.id, 'reported')
      await autoResolveStrongPoke(row.id, me.id)
      return view({ ...row, readAt: row.readAt ?? new Date(), outcome, outcomeAgent, outcomeNote: text, outcomeAttachments: results, outcomeAt: new Date() }, me.id, readerLocale(me))
    },
    /**
     * Removes a message from this person's side. A sender who deletes one nobody has read takes it back altogether;
     * otherwise the other side keeps their copy until they delete it too.
     */
    async remove(principal, id, { mode } = {}) {
      const gid = groupService && await groupService.locate(id)
      if (gid) {
        await groupService.open(principal,gid,id,false,false)
        throw appError('MESSAGE_IN_GROUP', 400, null, { key: 'messages.inGroup.remove' })
      }
      const { row, side } = await own(principal, id)
      const other = side === 'from' ? row.toDeletedAt : row.fromDeletedAt
      if (side === 'from' && row.taskId && !row.outcome && !row.workingAt && row.readAt) {
        await answered([row], store)
      }
      const isAgentPreReadRecallable = r => {
        const createdMs = +new Date(r.createdAt)
        return Boolean(
          !other &&
          r.readAt &&
          r.readBy === 'agent' &&
          !r.seenAt &&
          !r.outcome &&
          !r.handedAt &&
          !r.reply &&
          Number.isFinite(createdMs) &&
          (Date.now() - createdMs <= 2 * 60 * 1000)
        )
      }
      const canRecallRow = r => mode !== 'delete' && side === 'from' && !r.workingAt && !r.marks?.dutyAnswerId &&
        (!r.readAt || isAgentPreReadRecallable(r))
      let recalled = canRecallRow(row)
      if (mode === 'recall' && !recalled) {
        throw appError('MESSAGE_RECALL_CONFLICT', 409)
      }
      // A decision's job not yet read would be taken back from the one asked, leaving the decision open without it.
      const decision = row.marks?.decision
      if (recalled && !other && decision?.id && !decision.result && !decision.nudge && !decision.event) throw appError('MESSAGE_DECISION_RECALL', 409)
      // Sent to oneself (a job for another of one's own agents): there is no other person to keep it for.
      if (other || recalled || row.fromId === row.toId) {
        const markAnsweredDeleted = async (targetRow, db) => {
          if (!targetRow || targetRow.fromId === targetRow.toId || targetRow.marks?.pat || targetRow.marks?.discussionPost || !db?.between || !db?.mark) return
          const rawHistory = await db.between(targetRow.fromId, targetRow.toId, new Date(0))
          const history = rawHistory.some(m => m.id === targetRow.id)
            ? rawHistory
            : [...rawHistory, targetRow].sort((x, y) => (+new Date(x.createdAt) - +new Date(y.createdAt)) || String(x.id).localeCompare(String(y.id)))
          const candidates = history.filter(t => t.id !== targetRow.id)
          if (!candidates.length) return
          await answered(candidates, {
            getMany: async ids => {
              const wanted = new Set(ids)
              return history.filter(m => wanted.has(m.id))
            },
            between: async (_u1, _u2, at) => history.filter(m => +new Date(m.createdAt) >= +new Date(at)),
          })
          for (const t of candidates) {
            // 撤回会物理删除原消息。只留时间和撤回标志，不能从「查不到」推断撤回。
            if (recalled && !other && !targetRow.toDeletedAt && t.marks?.replyToId === targetRow.id) {
              await db.mark(t.id, marks => ({ ...marks, replyRecalled: { at: targetRow.createdAt } }))
            }
            if (t.reply?.id === targetRow.id) {
              await db.mark(t.id, marks => ({ ...marks, answeredDeleted: { at: new Date(t.reply.at).toISOString() } }))
            }
          }
        }
        if (recalled && !other && row.fromId !== row.toId) {
          if (store.purgeIfRecallable) {
            const atomic = await store.purgeIfRecallable(row.id, async (latest, txDb) => {
              if (latest.taskId && !latest.outcome && !latest.workingAt && latest.readAt) {
                await answered([latest], txDb)
              }
              return canRecallRow(latest)
            }, {
              afterPurge: (deletedRow, txDb) => markAnsweredDeleted(deletedRow, txDb),
            })
            if (atomic.status === 'conflict') {
              if (mode === 'recall') throw appError('MESSAGE_RECALL_CONFLICT', 409)
              recalled = false
              await store.hide(row.id, side)
              return { id: row.id, deleted: true }
            }
            if (atomic.status === 'both_deleted' || atomic.status === 'gone') {
              recalled = false
            }
          } else {
            const latest = await store.get(row.id)
            if (latest) {
              if (latest.taskId && !latest.outcome && !latest.workingAt && latest.readAt) {
                await answered([latest], store)
              }
              if (!canRecallRow(latest)) {
                if (mode === 'recall') throw appError('MESSAGE_RECALL_CONFLICT', 409)
                recalled = false
                await store.hide(row.id, side)
                return { id: row.id, deleted: true }
              }
            }
            await markAnsweredDeleted(latest ?? row, store)
            await store.purge(row.id)
          }
        } else {
          if (other && row.fromId !== row.toId) await markAnsweredDeleted(row, store)
          await store.purge(row.id)
          await autoResolveStrongPoke(row.id)
        }
      } else await store.hide(row.id, side)
      return { id: row.id, deleted: true, ...(recalled ? { recalled: true } : {}) }
    },
    /** The original of a file attached to a message, for the two people the message is between. */
    /** Whether this file came with this message, for one of the two people it is between. Reads nothing else. */
    async hasFile(principal, id, fileId) {
      const gid = groupService && await groupService.locate(id)
      if (gid) return groupService.file(principal,gid,fileId,{messageId:id,checkOnly:true})
      const { row } = await own(principal, id)
      if (![...(row.attachments ?? []), ...(row.outcomeAttachments ?? [])].some(a => a.fileId && a.fileId === fileId)) throw appError('MESSAGE_FILE_NOT_FOUND', 404)
      return true
    },
    async file(principal, id, fileId) {
      const gid = groupService && await groupService.locate(id)
      if (gid) return groupService.file(principal,gid,fileId,{messageId:id})
      const { row } = await own(principal, id)
      if (![...(row.attachments ?? []), ...(row.outcomeAttachments ?? [])].some(a => a.fileId && a.fileId === fileId)) throw appError('MESSAGE_FILE_NOT_FOUND', 404)
      if (!openFile) throw appError('FILE_STORAGE_UNAVAILABLE', 503)
      return openFile(fileId)
    },
    // `locale`: the language of the app's request, for the ids a refusal lists.
    async appFile(messageId, appId, fileId) {
      const row = /^[0-9a-f-]{36}$/.test(String(messageId)) ? await store.get(String(messageId)) : null
      if (!row || row.toId !== `app:${appId}` || row.fromDeletedAt || !(row.attachments ?? []).some(a => a.fileId && a.fileId === fileId)) throw appError('MESSAGE_FILE_NOT_FOUND', 404)
      const attached = row.attachments.find(a => a.fileId === fileId)
      return { ...appFileOf(attached), open: () => { if (!openFile) throw appError('FILE_STORAGE_UNAVAILABLE', 503); return openFile(fileId) } }
    },
    /** Whether a reply someone wrote to this app is still there for it (not deleted by the person): asked before a late try. */
    async appReplyLive(messageId, appId) {
      const row = /^[0-9a-f-]{36}$/.test(String(messageId)) ? await store.get(String(messageId)) : null
      return Boolean(row && row.toId === `app:${appId}` && !row.fromDeletedAt)
    },
    async machineRecipients({ to = [], departments = [], max = 200, allowEmpty = false, locale = DEFAULT_LOCALE } = {}) {
      const wanted = namesOf(to), departmentNames = namesOf(departments), people = new Map(), departmentTargets = []
      for (const term of wanted) {
        const found = (await identity.listUsers({ q: term })).filter(u => !u.disabled && (u.id === term || u.name === term))
        if (!found.length) throw appError('MESSAGE_RECIPIENT_NOT_FOUND', 404, { name: term }, { key: 'messages.invalid.recipientUnknown' })
        if (found.length > 1) throw appError('MESSAGE_RECIPIENT_AMBIGUOUS', 400, { name: term, ids: joined(locale, found.map(u => u.id)) })
        people.set(found[0].id, { id: found[0].id, name: found[0].name })
      }
      if (departmentNames.length) {
        if (!org) throw appError('MESSAGE_DEPARTMENTS_UNAVAILABLE', 503)
        const [all, memberships] = await Promise.all([org.listDepartments(), org.allDepartmentMembers()])
        const byId = new Map(all.map(d => [d.id, d]))
        const pathOf = d => { const names = [], seen = new Set(); for (let at = d; at && !seen.has(at.id); at = byId.get(at.parentId)) { seen.add(at.id); names.unshift(at.name) } return names.join(' / ') }
        for (const term of departmentNames) {
          const found = byId.has(term) ? [byId.get(term)] : all.filter(d => d.name === term || pathOf(d) === term)
          if (!found.length) throw appError('MESSAGE_DEPARTMENT_NOT_FOUND', 404, { name: term })
          if (found.length > 1) throw appError('MESSAGE_DEPARTMENT_AMBIGUOUS', 400, { name: term }, { key: 'messages.invalid.departmentAmbiguous' })
          const department = found[0]
          departmentTargets.push({ kind: 'department', id: department.id, name: pathOf(department) })
          for (const member of memberships.filter(item => item.departmentId === department.id)) {
            const person = await identity.getUser(member.userId)
            if (person && !person.disabled) people.set(person.id, { id: person.id, name: person.name })
          }
        }
      }
      if (!people.size && !allowEmpty) throw appError('MESSAGE_NOBODY_TO_SEND')
      if (people.size > max) throw appError('MESSAGE_TOO_MANY_RECIPIENTS', 400, { max }, { key: 'messages.invalid.recipientsMax' })
      return { people: [...people.values()], departments: departmentTargets }
    },
    // `locale`: the language of the app's request, in which the answer says why someone was skipped.
    async machineSend({ senderId, senderName, senderAvatar = null, people = [], body, kind = 'message', requestId, marks = {}, muted = async () => false, locale = DEFAULT_LOCALE } = {}) {
      let taskId = kind === 'task' ? randomUUID() : null
      const sent = [], skipped = []
      let created = 0
      try {
        for (const person of people) {
          const raw = `${requestId}:${person.id}`
          const request = raw.length <= 128 ? raw : `app:${createHash('sha256').update(raw).digest('hex')}`
          const prior = store.byRequest ? await store.byRequest(senderId, request) : null
          if (prior) {
            if (prior.taskId) taskId = prior.taskId
            sent.push({ kind: 'user', id: person.id, name: person.name, messageId: prior.id })
            continue
          }
          const day = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)
          if (store.countFromToSince && await store.countFromToSince(senderId, person.id, day) >= 20) {
            skipped.push({ kind: 'user', id: person.id, name: person.name, reason: t(locale, 'messages.app.dailyLimit') })
            continue
          }
          const row = await store.add({ id: randomUUID(), fromId: senderId, fromName: senderName, toId: person.id, toName: person.name, body, attachments: [], taskId, marks: { ...marks, ...(marks.app ? { app: { ...marks.app, avatar: senderAvatar } } : {}) }, requestId: request })
          created += 1
          if (await muted(person.id, senderId)) await store.announced(person.id, [row.id])
          sent.push({ kind: 'user', id: person.id, name: person.name, messageId: row.id })
        }
      } catch (error) {
        // What was written before it broke off is sent: the caller counts it against the sender's hourly quota.
        if (error && typeof error === 'object') error.created = created
        throw error
      }
      return { sent, skipped, created, taskId: sent.length && kind === 'task' ? (sent.map(item => item.messageId).length ? taskId : null) : null }
    },
    // `locale`, when the app's request says one: the language its own message is read back in; otherwise as kept.
    async machineMessage(messageId, senderId, locale = null) {
      const row = await store.get(messageId)
      if (!row || row.fromId !== senderId) throw appError('MESSAGE_NOT_FOUND', 404)
      return view(row, senderId, locale)
    },
    /** An app puts a new card in place of one it sent; its words are kept in the language of the app's request. */
    async machineCard(messageId, senderId, card, locale = null) {
      const row = await store.get(messageId)
      if (!row || row.fromId !== senderId) throw appError('MESSAGE_NOT_FOUND', 404)
      if (!row.marks?.card) throw appError('MESSAGE_NOT_A_CARD')
      return view(await store.setCard(messageId, card, cardText(card, { locale: locale ?? DEFAULT_LOCALE })), senderId, locale)
    },
    /**
     * The person presses a callback button on an app's card. Only the person, in the panel: an agent never presses for
     * them. The app hears of it and answers; its line is shown, and its new card, if any, takes the old one's place.
     */
    async cardAction(principal, id, input, via) {
      const sameCard = (a, b) => JSON.stringify(a) === JSON.stringify(b)
      if (via !== 'human') throw appError('MESSAGE_CARD_IN_PERSON', 403)
      const gid = groupService && await groupService.locate(id)
      if (gid) return groupService.cardAction(principal, gid, id, input, appEvents)
      const { me, row, side } = await own(principal, id)
      const appId = row.marks?.app?.id
      if (side !== 'to' || !appId || !row.marks?.card) throw appError('MESSAGE_CARD_NO_ACTION')
      if (!appEvents) throw appError('MESSAGE_APP_CALLBACK_UNAVAILABLE', 503)
      const action = resolveCardAction(row.marks.card, input)
      const result = await appEvents.cardAction({ appId, messageId: row.id, user: { id: me.id, name: me.name }, action, locale: readerLocale(me) })
      // The answer belongs to the card that was pressed: if the app has put another in its place meanwhile, that one stays.
      if (result.card && sameCard((await store.get(row.id))?.marks?.card, row.marks.card)) await store.setCard(row.id, result.card, result.body)
      await store.read(me.id, row.id, 'human')
      return { ...(result.toast ? { toast: result.toast } : {}), message: view(await store.get(row.id), me.id, readerLocale(me)) }
    },
    /** Who sent the card of this message that shows this picture, for someone who may see the message. */
    async cardImage(principal, id, fileId) {
      const gid = groupService && await groupService.locate(id)
      if (gid) return groupService.cardImage(principal, gid, id, fileId)
      const { row } = await own(principal, id)
      if (!cardImages(row.marks?.card).includes(fileId)) throw appError('MESSAGE_IMAGE_NOT_FOUND', 404)
      return row.fromId
    },
    async machineTask(taskId, senderId, locale = null) {
      const rows = (await store.byTask(taskId)).filter(row => row.fromId === senderId && !row.fromDeletedAt)
      if (!rows.length) throw appError('MESSAGE_TASK_NOT_FOUND', 404, null, { key: 'messages.invalid.taskUnknown' })
      return jobOf(await answered(rows, store, senderId), locale)
    },
    async findForwardByRequest(principal, requestId) {
      const me = mine(principal)
      const reqId = typeof requestId === 'string' ? requestId.trim() : ''
      if (!reqId || !store.byRequest) return null
      const row = await store.byRequest(me.id, reqId)
      if (!row) return null
      return {
        targetType: 'user',
        recipientId: row.toId,
        recipientName: row.toName,
        forward: row.marks?.forward ?? null,
        message: view(row, me.id),
      }
    },
    async getForwardSource(principal, id) {
      const me = mine(principal), key = String(id ?? '').trim()
      if (!key) throw appError('FORWARD_INVALID', 400, null, { key: 'messages.forward.id' })
      let row = null
      try {
        row = (await own(principal, key, { receivedPrefix: false })).row
      } catch (error) {
        if (error?.statusCode !== 404) throw error
        const prefix = key.toLowerCase()
        if (/^[0-9a-f-]{8,35}$/.test(prefix)) {
          if (typeof store.findByPrefix === 'function') {
            row = await store.findByPrefix(me.id, prefix)
          } else {
            const sent = (await store.list(me.id, { box: 'sent', limit: OPEN_SCAN })).filter(r => r.id.startsWith(prefix))
            const inbox = (await store.list(me.id, { box: 'inbox', limit: OPEN_SCAN })).filter(r => r.id.startsWith(prefix))
            const merged = [...new Map([...sent, ...inbox].map(r => [r.id, r])).values()]
            if (merged.length > 1) throw appError('FORWARD_INVALID', 400, null, { key: 'messages.forward.ambiguous' })
            row = merged[0] ?? null
          }
        }
      }
      if (!row) return null
      const marks = row.marks ?? {}
      const cardStr = marks.card ? JSON.stringify(marks.card) : ''
      const hasInteractiveCard = Boolean(cardStr && (/"action"\s*:\s*"(?:callback|ai)"/.test(cardStr) || cardStr.includes('"callback"')))
      if (infoMessage(row) || row.fromId === SYSTEM.id || marks.pat) {
        throw appError('FORWARD_UNSUPPORTED', 400, null, { key: 'messages.forward.system' })
      }
      // 任务原消息、被对方标过「处理中」或已了结的消息照样能转：转过去的只是正文、AI 背景和附件，不带指派和进度。
      // 讨论串里的回复离了原任务读不懂，仍不转。
      if (marks.discussionPost) {
        throw appError('FORWARD_UNSUPPORTED', 400, null, { key: 'messages.forward.thread' })
      }
      if (marks.duty) throw appError('FORWARD_UNSUPPORTED', 400, null, { key: 'messages.forward.duty' })
      if (marks.decision) throw appError('FORWARD_UNSUPPORTED', 400, null, { key: 'messages.forward.decision' })
      if (marks.call || marks.app) throw appError('FORWARD_UNSUPPORTED', 400, null, { key: 'messages.forward.app' })
      if (hasInteractiveCard) throw appError('FORWARD_UNSUPPORTED', 400, null, { key: 'messages.forward.buttons' })
      return {
        sourceType: 'dm',
        id: row.id,
        fromId: row.fromId,
        fromName: row.fromName,
        fromAgent: row.fromAgent ?? null,
        createdAt: row.createdAt,
        body: String(row.body ?? ''),
        attachments: Array.isArray(row.attachments) ? row.attachments : [],
        card: row.marks?.card ?? null,
        ...(marks.forward?.replyQuote ? { replyQuote: marks.forward.replyQuote } : {}),
      }
    },
    async resolveForwardUser(principal, to, { strictId = false } = {}) {
      const me = mine(principal), value = String(to ?? '').trim()
      if (!value) throw appError('FORWARD_INVALID', 400, null, { key: 'messages.forward.person' })
      if (/^app:/.test(value)) throw appError('FORWARD_INVALID', 400, null, { key: 'messages.forward.toApp' })
      if (SELF.includes(value.toLowerCase()) || value === me.id || (!strictId && value === me.name)) {
        throw appError('FORWARD_INVALID', 400, null, { key: 'messages.forward.self' })
      }
      const person = await pickUser(me, value, { strictId })
      if (person.id === me.id) throw appError('FORWARD_INVALID', 400, null, { key: 'messages.forward.self' })
      return person
    },
    async sendForwarded(principal, { to, recipientId, body, attachments = [], forward, fromAgent, fromSession, fromCwd, requestId } = {}) {
      const me = mine(principal)
      const text = typeof body === 'string' ? body.trim() : ''
      if (!text && !attachments.length) throw appError('FORWARD_INVALID', 400, null, { key: 'messages.forward.noBody' })
      if (text.length > 6000) throw appError('FORWARD_INVALID', 400, null, { key: 'messages.forward.long' })
      const person = recipientId
        ? await pickUser(me, String(recipientId).trim(), { strictId: true })
        : await pickUser(me, String(to ?? '').trim(), { strictId: false })
      if (person.id === me.id) throw appError('FORWARD_INVALID', 400, null, { key: 'messages.forward.self' })
      const sentFrom = fromAgent ? agentOf(fromAgent) || 'Agent' : null
      const rawReqId = typeof requestId === 'string' ? requestId.trim() : ''
      if (rawReqId.length > 128) throw appError('FORWARD_INVALID', 400, null, { key: 'messages.forward.requestLength' })
      const reqId = rawReqId || null
      const row = await store.add({
        id: randomUUID(),
        fromId: me.id,
        fromName: me.name,
        toId: person.id,
        toName: person.name,
        body: text,
        attachments,
        taskId: null,
        toAgent: null,
        fromAgent: sentFrom,
        requestId: reqId,
        origin: messageOrigin(sentFrom, fromSession, fromCwd),
        marks: { forward },
      })
      return view(row, me.id)
    },
    async getStrongPokeSource(principal, id) {
      const me = mine(principal)
      const key = String(id ?? '').trim().toLowerCase()
      const row = await store.get(key) ?? (/^[0-9a-f-]{8,35}$/.test(key) ? await store.findByPrefix?.(me.id, key) : null)
      if (!row || row.fromId !== me.id) return null
      const recalled = Boolean(row.fromDeletedAt || row.toDeletedAt)
      const toSelf = row.fromId === row.toId
      const toApp = /^app:/.test(String(row.toId ?? ''))
      let repliedAfter = false
      if (!recalled && !toSelf && !toApp && !row.outcome && typeof store.between === 'function') {
        const later = await store.between(row.fromId, row.toId, row.createdAt)
        repliedAfter = later.some(m =>
          m.id !== row.id
          && m.fromId === row.toId
          && !m.marks?.pat
          && !m.marks?.duty
          && !m.fromDeletedAt
          && !m.toDeletedAt
          && +new Date(m.createdAt) >= +new Date(row.createdAt)
        )
      }
      const settled = Boolean(row.outcome || repliedAfter)
      return {
        id: row.id,
        fromId: row.fromId,
        fromName: row.fromName,
        toId: row.toId,
        toName: row.toName,
        toSelf,
        toApp,
        kind: row.taskId ? 'task' : 'message',
        taskId: row.taskId ?? null,
        createdAt: row.createdAt,
        body: String(row.body ?? ''),
        recalled,
        settled,
      }
    },
    /** Changes whenever anything changes in this person's messages; the panel waits on it to refresh at once. */
    async stamp(principal) { const direct=String(await store.stamp(mine(principal).id)); return groupService ? direct+'.'+await groupService.stamp(principal) : direct },
  }
}
