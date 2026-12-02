/**
 * 决策模式: a question put to a few people, or to a group, with two to ten options. Each one asked picks one (or several,
 * where the question allows it) and may say why; whoever asked sees how it fell, reminds those who have not answered,
 * and ends it with a line of conclusion that goes to everyone asked. A time may be set by which it ends by itself.
 *
 * A decision is a task with options. Sent to people, each of them gets a task message of their own carrying the
 * decision's id, so an older Skill or client still sees an ordinary task whose text holds the question and the numbered
 * options; a vote reports that task done ("选了 2「密室」：理由"), so the task lists, reminders and the sender's news
 * all keep working. Put to a group, it is one message in the group naming everyone who may vote; the votes are kept
 * here and never said in the group, so nobody sees another's choice before making their own.
 *
 * Who sees what: someone asked sees the options and how many have voted, and the votes by name only after voting; the
 * one who asked sees everything all along; once it has ended everyone asked sees all of it. Votes recorded by an agent
 * (from the command line or MCP) are marked as such: an agent only ever records what its person said.
 */
import { randomUUID } from 'node:crypto'
import { SYSTEM } from './system-identity.mjs'
import { appError, errorMessage, localeForUser, localeOf, t } from './i18n/index.mjs'
import { formatFor, list, readerLocale, renderEvent, systemEvent, withRequestLocale, words } from './system-events.mjs'

export const DECISION_LIMITS = { question: 200, detail: 1000, label: 60, note: 120, reason: 500, conclusion: 500, minOptions: 2, maxOptions: 10, voters: 100, list: 30 }
// How soon the one who asked may remind the same people again, and how far ahead a decision may be set to end.
export const DECISION_NUDGE_GAP_MS = 30 * 60_000
export const DECISION_MAX_DUE_MS = 30 * 24 * 60 * 60_000
const AGENTS = ['claude', 'codex', 'dsh', 'antigravity', 'workbuddy']
const START_FIELDS = ['question', 'detail', 'options', 'multi', 'dueAt', 'to', 'group', 'requestId', 'fromAgent']
const VOTE_FIELDS = ['choices', 'reason', 'fromAgent']
const CLOSE_FIELDS = ['conclusion', 'fromAgent']

// What a decision refuses (docs/i18n.md): the code clients act on, and under it, where a case has them, words of its
// own (decisions.json). DECISION_INVALID with no words of its own is a request with fields that are not supported.
const fail = (code, statusCode, key, params) => appError(code, statusCode, params, key ? { key } : undefined)
const invalid = (key, params) => fail('DECISION_INVALID', 400, key, params)
const forbidden = key => fail('DECISION_FORBIDDEN', 403, key)
const missing = () => fail('DECISION_NOT_FOUND', 404)
const ended = key => fail('DECISION_CLOSED', 409, key)
const conflict = key => fail('DECISION_CONFLICT', 409, key)
const unavailable = () => fail('DECISION_UNAVAILABLE', 503)
const plainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const iso = value => value ? new Date(value).toISOString() : null
const cut = (text, max) => [...String(text ?? '')].slice(0, max).join('')
const whoOf = votes => list(votes.map(v => v.userName), 'names')

// The words each text field is refused with: for its format, for being empty (the fields one must fill), for its length.
const FIELDS = {
  question: { format: 'decisions.invalid.questionFormat', empty: 'decisions.invalid.questionEmpty', long: 'decisions.invalid.questionLong' },
  detail: { format: 'decisions.invalid.detailFormat', long: 'decisions.invalid.detailLong' },
  label: { format: 'decisions.invalid.labelFormat', empty: 'decisions.invalid.labelEmpty', long: 'decisions.invalid.labelLong' },
  note: { format: 'decisions.invalid.noteFormat', long: 'decisions.invalid.noteLong' },
  reason: { format: 'decisions.invalid.reasonFormat', long: 'decisions.invalid.reasonLong' },
  conclusion: { format: 'decisions.invalid.conclusionFormat', long: 'decisions.invalid.conclusionLong' },
  requestId: { format: 'decisions.invalid.requestIdFormat', empty: 'decisions.invalid.requestIdEmpty', long: 'decisions.invalid.requestIdLong' },
}
/** A text field, trimmed; the message names the field, so whoever sent it knows which one to fix. */
function field(value, max, refused, required = false) {
  if (value === undefined || value === null) value = ''
  if (typeof value !== 'string') throw invalid(refused.format)
  const out = value.trim()
  if (required && !out) throw invalid(refused.empty)
  if ([...out].length > max) throw invalid(refused.long, { max })
  return out
}

function readOptions(value) {
  if (!Array.isArray(value) || value.length < DECISION_LIMITS.minOptions || value.length > DECISION_LIMITS.maxOptions) throw invalid('decisions.invalid.optionCount', { min: DECISION_LIMITS.minOptions, max: DECISION_LIMITS.maxOptions })
  const seen = new Set()
  return value.map(item => {
    const raw = typeof item === 'string' ? { label: item } : item
    if (!plainObject(raw) || Object.keys(raw).some(key => !['label', 'note', 'image'].includes(key))) throw invalid('decisions.invalid.option')
    const label = field(raw.label, DECISION_LIMITS.label, FIELDS.label, true), note = field(raw.note, DECISION_LIMITS.note, FIELDS.note)
    if (raw.image !== undefined && (!plainObject(raw.image) || Object.keys(raw.image).some(key => key !== 'fileId'))) throw invalid('decisions.invalid.optionImage')
    if (seen.has(label.toLowerCase())) throw invalid('decisions.invalid.optionRepeated', { label })
    seen.add(label.toLowerCase())
    return { label, note, ...(raw.image ? { image: { fileId: raw.image.fileId } } : {}) }
  })
}

async function optionImages(options, fileScope, keptFile) {
  // Every option that names a picture is checked, an empty or missing number included: none is let through as no picture.
  const pictured = options.filter(option => option.image)
  if (!pictured.length) return options
  const refs = pictured.map(option => option.image.fileId)
  const seen = new Set()
  const files = new Map()
  for (const fileId of refs) {
    if (!/^[0-9a-f]{32}$/.test(String(fileId))) throw invalid('decisions.invalid.imageId')
    if (seen.has(fileId)) throw invalid('decisions.invalid.imageShared')
    seen.add(fileId)
  }
  if (!keptFile || !fileScope) throw fail('FILE_STORAGE_UNAVAILABLE', 503)
  for (const fileId of refs) {
    const file = await keptFile(fileScope, fileId)
    const name = String(file.fileName ?? '')
    if (!/\.(?:png|jpe?g|webp|gif)$/i.test(name)) throw invalid('decisions.invalid.imageType')
    if (Number(file.fileSize) > 10 * 1024 * 1024) throw invalid('decisions.invalid.imageSize')
    files.set(fileId, { fileId, fileName: name, fileSize: Number(file.fileSize) })
  }
  return options.map(option => option.image ? { ...option, image: files.get(option.image.fileId) } : option)
}

/** The options picked, by their numbers from 1: an array, or "1,3" as a command line writes it. */
function readChoices(value, count, multi) {
  const list = Array.isArray(value) ? value : typeof value === 'number' ? [value] : String(value ?? '').split(/[,，、;；\s]+/).filter(Boolean)
  const choices = list.map(item => typeof item === 'string' && item.trim() !== '' ? Number(item) : item)
  if (!choices.length) throw invalid('decisions.invalid.noChoice')
  if (choices.some(n => !Number.isInteger(n) || n < 1 || n > count)) throw invalid('decisions.invalid.choiceRange', { max: count })
  if (new Set(choices).size !== choices.length) throw invalid('decisions.invalid.choiceRepeated')
  if (!multi && choices.length !== 1) throw invalid('decisions.invalid.singleChoice')
  return [...choices].sort((a, b) => a - b)
}

const agentOf = value => AGENTS.includes(String(value ?? '').toLowerCase()) ? String(value).toLowerCase() : 'Agent'
const namesOf = value => [...new Set((Array.isArray(value) ? value : String(value ?? '').split(/[,，、;；\n]+/)).map(name => String(name ?? '').trim()).filter(Boolean))]

// The time as people in the company read it: 11-28 18:00, Beijing time.
function beijing(value) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(value)).map(p => [p.type, p.value]))
  return `${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`
}

// What a decision says to people (it starts, its result, a reminder, a word to the one who asked) is kept as an event
// (system-events.mjs, decisions.event.*), put into words for each reader; the body is its words in the language of
// whoever caused it. Lines of a variable number (an option a line, the counts after one another) are joined as they
// are (list(…, 'join')), each line's words beginning with its own line break or comma.
const slots = parts => list(parts, 'join')
const optionLine = (o, i) => words(o.note ? (o.image ? 'decisions.line.optionNoteImage' : 'decisions.line.optionNote') : (o.image ? 'decisions.line.optionImage' : 'decisions.line.option'), { n: i + 1, label: o.label, note: o.note ?? '' })
/** What reaches the people asked: all an older Skill or client will ever see of the decision. */
function startEvent(d) {
  return systemEvent('decisions.event.started', {
    question: d.question, detail: d.detail ? words('decisions.part.detail', { detail: d.detail }) : '',
    mode: words(d.multi ? 'decisions.part.multi' : 'decisions.part.single'), options: slots(d.options.map(optionLine)),
    due: d.dueAt ? words('decisions.part.due', { time: beijing(d.dueAt) }) : '',
  })
}
// A job's answer is checked by its length in UTF-16 units (messages.mjs NOTE_MAX), where a character outside the basic
// plane, an emoji say, counts twice; the note is cut the same way, never in the middle of such a character.
const NOTE_UNITS = 1000
function cutUnits(text, max) {
  let out = ''
  for (const ch of String(text ?? '')) {
    if (out.length + ch.length > max) break
    out += ch
  }
  return out
}
// The answer a vote gives the job it came as: a note kept with the job (no event), in the voter's language.
const voteNote = (d, choices, reason, locale) => {
  const picked = formatFor(locale).list(choices.map(n => t(locale, 'decisions.vote.choice', { n, label: d.options[n - 1].label })), { style: 'narrow' })
  return cutUnits(t(locale, reason ? 'decisions.vote.noteWhy' : 'decisions.vote.note', { choices: picked, reason }), NOTE_UNITS)
}
const votedOf = d => d.votes.filter(v => v.choices?.length)
const countFor = (d, n) => votedOf(d).filter(v => v.choices.includes(n)).length
/** 爬山 3 票、密室 1 票、聚餐 0 票 */
const tally = d => slots(d.options.map((o, i) => words(i ? 'decisions.tally.next' : 'decisions.tally.first', { label: o.label, count: countFor(d, i + 1) })))
function resultEvent(d) {
  const voted = votedOf(d), left = d.votes.filter(v => !v.choices?.length)
  const line = (o, i) => {
    const n = countFor(d, i + 1)
    return n ? words('decisions.line.result', { n: i + 1, label: o.label, count: n, share: Math.round(n / voted.length * 100) }) : words('decisions.line.noVotes', { n: i + 1, label: o.label })
  }
  return systemEvent('decisions.event.result', {
    question: d.question, conclusion: d.conclusion ? words('decisions.part.conclusion', { conclusion: d.conclusion }) : '', options: slots(d.options.map(line)),
    footer: left.length ? words('decisions.part.someVoted', { total: d.votes.length, voted: voted.length, names: whoOf(left) }) : words('decisions.part.allVoted', { count: d.votes.length }),
  })
}

export async function migrateDecisions(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_decisions (
    id CHAR(36) NOT NULL PRIMARY KEY,
    from_id VARCHAR(128) NOT NULL, from_name VARCHAR(128) NOT NULL, from_agent VARCHAR(32) NULL,
    question VARCHAR(800) NOT NULL, detail TEXT NOT NULL, options_json JSON NOT NULL, multi TINYINT NOT NULL DEFAULT 0,
    target ENUM('people','group') NOT NULL, task_id CHAR(36) NULL,
    group_id CHAR(36) NULL, group_name VARCHAR(80) NULL, group_message_id CHAR(36) NULL,
    state ENUM('open','closed') NOT NULL, due_at DATETIME(3) NULL,
    created_at DATETIME(3) NOT NULL, updated_at DATETIME(3) NOT NULL,
    closed_at DATETIME(3) NULL, closed_by ENUM('owner','deadline') NULL,
    conclusion TEXT NULL, concluded_at DATETIME(3) NULL,
    all_voted_at DATETIME(3) NULL, nudged_at DATETIME(3) NULL, request_id VARCHAR(128) NULL,
    UNIQUE KEY uq_kb_decisions_request (from_id, request_id),
    INDEX idx_kb_decisions_from (from_id, created_at), INDEX idx_kb_decisions_from_updated (from_id, updated_at),
    INDEX idx_kb_decisions_due (state, due_at), INDEX idx_kb_decisions_group (group_id)
  ) CHARACTER SET utf8mb4`)
  // One row for each person asked, made when the decision is; choices_json stays NULL until they vote. The one who
  // asked has none until they vote themselves: theirs is made with that vote.
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_decision_votes (
    decision_id CHAR(36) NOT NULL, user_id VARCHAR(128) NOT NULL, user_name VARCHAR(128) NOT NULL,
    message_id CHAR(36) NULL, choices_json JSON NULL, reason TEXT NULL, voted_at DATETIME(3) NULL,
    by_kind ENUM('human','agent') NULL, agent VARCHAR(32) NULL,
    PRIMARY KEY (decision_id, user_id), INDEX idx_kb_decision_votes_user (user_id, voted_at), INDEX idx_kb_decision_votes_message (message_id)
  ) CHARACTER SET utf8mb4`)
}

/**
 * The two stores answer the same calls the same way; every change that two requests could race on is one conditional
 * write, so of two at once only one gets true. A decision comes back with its votes:
 * { id, fromId, fromName, fromAgent, question, detail, options, multi, target, taskId, groupId, groupName,
 *   groupMessageId, state, dueAt, createdAt, updatedAt, closedAt, closedBy, conclusion, concludedAt, allVotedAt,
 *   nudgedAt, requestId, votes: [{ userId, userName, messageId, choices, reason, votedAt, by, agent }] }
 */
export function createMemoryDecisionStore() {
  const rows = new Map()
  const copy = row => row ? structuredClone(row) : null
  const visible = (row, userId) => row.fromId === userId || row.votes.some(v => v.userId === userId)
  const newest = (a, b) => +new Date(b.createdAt) - +new Date(a.createdAt)
  const touch = (row, at) => { row.updatedAt = new Date(Math.max(+new Date(at), +new Date(row.updatedAt) + 1)) }
  const open = (row, at) => row.state === 'open' && (!row.dueAt || +new Date(row.dueAt) > +new Date(at))
  return {
    async create(row, voters) {
      const earlier = row.requestId && [...rows.values()].find(r => r.fromId === row.fromId && r.requestId === row.requestId)
      if (earlier) return { row: copy(earlier), created: false }
      const at = new Date(row.createdAt)
      rows.set(row.id, { groupName: null, groupMessageId: null, ...structuredClone(row), state: 'open', createdAt: at, updatedAt: at, closedAt: null, closedBy: null, conclusion: '', concludedAt: null, allVotedAt: null, nudgedAt: null,
        votes: voters.map(v => ({ userId: v.userId, userName: v.userName, messageId: v.messageId ?? null, choices: null, reason: '', votedAt: null, by: null, agent: null })) })
      return { row: copy(rows.get(row.id)), created: true }
    },
    async remove(id) { rows.delete(id) },
    async get(id) { return copy(rows.get(id)) },
    async byRequest(fromId, requestId) { return copy([...rows.values()].find(r => r.fromId === fromId && r.requestId === requestId)) },
    async findVisible(prefix, userId, limit = 2) { return [...rows.values()].filter(r => r.id.startsWith(prefix) && visible(r, userId)).sort(newest).slice(0, limit).map(copy) },
    async listMine(userId, limit) { return [...rows.values()].filter(r => r.fromId === userId).sort(newest).slice(0, limit).map(copy) },
    async listWaiting(userId, at, limit) { return [...rows.values()].filter(r => open(r, at) && r.votes.some(v => v.userId === userId && !v.votedAt)).sort(newest).slice(0, limit).map(copy) },
    async setGroup(id, { groupName, groupMessageId }, at) { const r = rows.get(id); if (r) { Object.assign(r, { groupName, groupMessageId }); touch(r, at) } },
    async vote(id, userId, { choices, reason, at, by, agent }, join = null) {
      const r = rows.get(id)
      if (!r || !open(r, at)) return false
      let v = r.votes.find(x => x.userId === userId)
      // The one who asked, voting in their own decision for the first time: their line comes with the vote.
      if (!v && join && r.fromId === userId) r.votes.push(v = { userId, userName: join.userName, messageId: null, choices: null, reason: '', votedAt: null, by: null, agent: null })
      if (!v) return false
      Object.assign(v, { choices: [...choices], reason, votedAt: new Date(at), by, agent })
      touch(r, at)
      return true
    },
    async claimAllVoted(id, at) {
      const r = rows.get(id)
      if (!r || r.allVotedAt || r.votes.some(v => !v.votedAt)) return false
      r.allVotedAt = new Date(at); touch(r, at)
      return true
    },
    async close(id, { by, conclusion, at }) {
      const r = rows.get(id)
      if (!r || r.state !== 'open') return false
      Object.assign(r, { state: 'closed', closedBy: by, closedAt: new Date(at), conclusion: conclusion || '', concludedAt: conclusion ? new Date(at) : null }); touch(r, at)
      return true
    },
    async conclude(id, conclusion, at) {
      const r = rows.get(id)
      if (!r || r.state !== 'closed' || r.conclusion) return false
      Object.assign(r, { conclusion, concludedAt: new Date(at) }); touch(r, at)
      return true
    },
    async claimNudge(id, at, before) {
      const r = rows.get(id)
      if (!r || r.state !== 'open' || (r.nudgedAt && +new Date(r.nudgedAt) >= +new Date(before))) return false
      r.nudgedAt = new Date(at); touch(r, at)
      return true
    },
    async releaseNudge(id, at, previous) {
      const r = rows.get(id)
      if (!r || !r.nudgedAt || +new Date(r.nudgedAt) !== +new Date(at)) return false
      r.nudgedAt = previous ? new Date(previous) : null; touch(r, at)
      return true
    },
    async due(at, limit = 20) { return [...rows.values()].filter(r => r.state === 'open' && r.dueAt && +new Date(r.dueAt) <= +new Date(at)).sort((a, b) => +new Date(a.dueAt) - +new Date(b.dueAt)).slice(0, limit).map(copy) },
    async stamp(userId) {
      const at = list => list.reduce((most, r) => Math.max(most, +new Date(r.updatedAt)), 0)
      const mine = [...rows.values()].filter(r => r.fromId === userId), asked = [...rows.values()].filter(r => r.votes.some(v => v.userId === userId))
      return `${mine.length}.${at(mine)}-${asked.length}.${at(asked)}`
    },
  }
}

export function createDecisionStore(pool) {
  const json = value => { if (value == null) return null; if (typeof value !== 'string') return value; try { return JSON.parse(value) } catch { return null } }
  const rowOf = (r, votes) => ({
    id: r.id, fromId: r.from_id, fromName: r.from_name, fromAgent: r.from_agent ?? null, question: r.question, detail: r.detail ?? '',
    options: json(r.options_json) ?? [], multi: Boolean(r.multi), target: r.target, taskId: r.task_id ?? null,
    groupId: r.group_id ?? null, groupName: r.group_name ?? null, groupMessageId: r.group_message_id ?? null,
    state: r.state, dueAt: r.due_at ?? null, createdAt: r.created_at, updatedAt: r.updated_at, closedAt: r.closed_at ?? null, closedBy: r.closed_by ?? null,
    conclusion: r.conclusion ?? '', concludedAt: r.concluded_at ?? null, allVotedAt: r.all_voted_at ?? null, nudgedAt: r.nudged_at ?? null, requestId: r.request_id ?? null,
    votes: votes.map(v => ({ userId: v.user_id, userName: v.user_name, messageId: v.message_id ?? null, choices: json(v.choices_json), reason: v.reason ?? '', votedAt: v.voted_at ?? null, by: v.by_kind ?? null, agent: v.agent ?? null })),
  })
  // The votes of several decisions in one query, never one query a decision.
  async function withVotes(rows) {
    if (!rows.length) return []
    const [votes] = await pool.query('SELECT * FROM kb_decision_votes WHERE decision_id IN (?)', [rows.map(r => r.id)])
    return rows.map(r => rowOf(r, votes.filter(v => v.decision_id === r.id)))
  }
  const one = async (sql, args) => (await withVotes((await pool.query(sql, args))[0]))[0] ?? null
  // Every change moves updated_at forward, by a millisecond at least: two changes within one millisecond still move the
  // stamp an open panel waits on.
  const LATER = 'GREATEST(?, updated_at + INTERVAL 1000 MICROSECOND)'
  const changed = result => result?.affectedRows === 1
  return {
    // The decision and everyone asked go in together; a second try with the same request id finds the first.
    async create(row, voters) {
      const c = await pool.getConnection()
      try {
        await c.beginTransaction()
        await c.query(`INSERT INTO kb_decisions (id,from_id,from_name,from_agent,question,detail,options_json,multi,target,task_id,group_id,group_name,group_message_id,state,due_at,created_at,updated_at,request_id)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'open',?,?,?,?)`, [row.id, row.fromId, row.fromName, row.fromAgent ?? null, row.question, row.detail ?? '', JSON.stringify(row.options), row.multi ? 1 : 0,
          row.target, row.taskId ?? null, row.groupId ?? null, row.groupName ?? null, row.groupMessageId ?? null, row.dueAt ?? null, row.createdAt, row.createdAt, row.requestId ?? null])
        if (voters.length) await c.query('INSERT INTO kb_decision_votes (decision_id,user_id,user_name,message_id) VALUES ?', [voters.map(v => [row.id, v.userId, v.userName, v.messageId ?? null])])
        await c.commit()
      } catch (error) {
        await c.rollback().catch(() => {})
        if (error?.code === 'ER_DUP_ENTRY' && row.requestId) {
          const earlier = await one('SELECT * FROM kb_decisions WHERE from_id=? AND request_id=?', [row.fromId, row.requestId])
          if (earlier) return { row: earlier, created: false }
        }
        throw error
      } finally {
        c.release()
      }
      return { row: await one('SELECT * FROM kb_decisions WHERE id=?', [row.id]), created: true }
    },
    async remove(id) {
      await pool.query('DELETE FROM kb_decision_votes WHERE decision_id=?', [id])
      await pool.query('DELETE FROM kb_decisions WHERE id=?', [id])
    },
    async get(id) { return one('SELECT * FROM kb_decisions WHERE id=?', [id]) },
    async byRequest(fromId, requestId) { return one('SELECT * FROM kb_decisions WHERE from_id=? AND request_id=?', [fromId, requestId]) },
    // `prefix` is hex and dashes only (checked by the caller), so it carries no LIKE wildcard; the primary key serves it.
    async findVisible(prefix, userId, limit = 2) {
      const [rows] = await pool.query(`SELECT d.* FROM kb_decisions d WHERE d.id LIKE ? AND (d.from_id=? OR EXISTS (SELECT 1 FROM kb_decision_votes v WHERE v.decision_id=d.id AND v.user_id=?))
        ORDER BY d.created_at DESC LIMIT ?`, [`${prefix}%`, userId, userId, Number(limit)])
      return withVotes(rows)
    },
    async listMine(userId, limit) { return withVotes((await pool.query('SELECT * FROM kb_decisions WHERE from_id=? ORDER BY created_at DESC LIMIT ?', [userId, Number(limit)]))[0]) },
    async listWaiting(userId, at, limit) {
      const [rows] = await pool.query(`SELECT d.* FROM kb_decision_votes v JOIN kb_decisions d ON d.id=v.decision_id
        WHERE v.user_id=? AND v.voted_at IS NULL AND d.state='open' AND (d.due_at IS NULL OR d.due_at>?) ORDER BY d.created_at DESC LIMIT ?`, [userId, at, Number(limit)])
      return withVotes(rows)
    },
    async setGroup(id, { groupName, groupMessageId }, at) { await pool.query(`UPDATE kb_decisions SET group_name=?, group_message_id=?, updated_at=${LATER} WHERE id=?`, [groupName, groupMessageId, at, id]) },
    // The vote is taken only while the decision is open and not past its time, in the same statement that writes it.
    // `join`: the one who asked, voting in their own decision for the first time. They were never asked, so they have
    // no line yet (nor does any decision made before they could vote); it is added here with the vote, and only if the
    // vote is taken. The decision's row is locked first, so nothing ends it in between, and a vote this lock waits for
    // does not hold anything this one needs.
    async vote(id, userId, { choices, reason, at, by, agent }, join = null) {
      const cast = c => c.query(`UPDATE kb_decision_votes v JOIN kb_decisions d ON d.id=v.decision_id
        SET v.choices_json=?, v.reason=?, v.voted_at=?, v.by_kind=?, v.agent=?, d.updated_at=GREATEST(?, d.updated_at + INTERVAL 1000 MICROSECOND)
        WHERE v.decision_id=? AND v.user_id=? AND d.state='open' AND (d.due_at IS NULL OR d.due_at>?)`, [JSON.stringify(choices), reason, at, by, agent, at, id, userId, at])
      if (!join) return (await cast(pool))[0]?.affectedRows > 0
      const c = await pool.getConnection()
      try {
        await c.beginTransaction()
        const [[mine]] = await c.query(`SELECT id FROM kb_decisions WHERE id=? AND from_id=? AND state='open' AND (due_at IS NULL OR due_at>?) FOR UPDATE`, [id, userId, at])
        if (!mine) { await c.rollback(); return false }
        await c.query('INSERT INTO kb_decision_votes (decision_id,user_id,user_name,message_id) VALUES (?,?,?,NULL) ON DUPLICATE KEY UPDATE user_id=user_id', [id, userId, join.userName])
        const [result] = await cast(c)
        if (!(result?.affectedRows > 0)) { await c.rollback(); return false }
        await c.commit()
        return true
      } catch (error) {
        await c.rollback().catch(() => {})
        throw error
      } finally {
        c.release()
      }
    },
    // Read first, with no lock on the votes: an update that read them would lock them against a vote being written at
    // that moment, and the two could wait on each other. A vote is never taken back, so once none is missing none will
    // be; the last voter to get here always sees every vote, and of two who both see that the update lets one through.
    async claimAllVoted(id, at) {
      const [[left]] = await pool.query('SELECT COUNT(*) n FROM kb_decision_votes WHERE decision_id=? AND voted_at IS NULL', [id])
      if (Number(left.n) > 0) return false
      const [result] = await pool.query(`UPDATE kb_decisions SET all_voted_at=?, updated_at=${LATER} WHERE id=? AND all_voted_at IS NULL`, [at, at, id])
      return changed(result)
    },
    async close(id, { by, conclusion, at }) {
      const [result] = await pool.query(`UPDATE kb_decisions SET state='closed', closed_by=?, closed_at=?, conclusion=?, concluded_at=?, updated_at=${LATER} WHERE id=? AND state='open'`,
        [by, at, conclusion || null, conclusion ? at : null, at, id])
      return changed(result)
    },
    async conclude(id, conclusion, at) {
      const [result] = await pool.query(`UPDATE kb_decisions SET conclusion=?, concluded_at=?, updated_at=${LATER} WHERE id=? AND state='closed' AND (conclusion IS NULL OR conclusion='')`, [conclusion, at, at, id])
      return changed(result)
    },
    async claimNudge(id, at, before) {
      const [result] = await pool.query(`UPDATE kb_decisions SET nudged_at=?, updated_at=${LATER} WHERE id=? AND state='open' AND (nudged_at IS NULL OR nudged_at<?)`, [at, at, id, before])
      return changed(result)
    },
    // A reminder that did not go out gives its half hour back, unless another one has been claimed since.
    async releaseNudge(id, at, previous) {
      const [result] = await pool.query(`UPDATE kb_decisions SET nudged_at=?, updated_at=${LATER} WHERE id=? AND nudged_at=?`, [previous ?? null, at, id, at])
      return changed(result)
    },
    async due(at, limit = 20) { return withVotes((await pool.query("SELECT * FROM kb_decisions WHERE state='open' AND due_at IS NOT NULL AND due_at<=? ORDER BY due_at LIMIT ?", [at, Number(limit)]))[0]) },
    // Asked every couple of seconds by an open panel, as one statement on one connection: what this person started (from
    // the index on from_id and updated_at alone) and what they were asked in (their vote rows, each joined to its
    // decision by key, so it grows with the decisions they have ever been asked in).
    async stamp(userId) {
      const [[row]] = await pool.query(`SELECT (SELECT COUNT(*) FROM kb_decisions WHERE from_id=?) mine_n, (SELECT MAX(updated_at) FROM kb_decisions WHERE from_id=?) mine_at,
        (SELECT COUNT(*) FROM kb_decision_votes WHERE user_id=?) asked_n,
        (SELECT MAX(d.updated_at) FROM kb_decision_votes v JOIN kb_decisions d ON d.id=v.decision_id WHERE v.user_id=?) asked_at`, [userId, userId, userId, userId])
      const at = value => value ? +new Date(value) : 0
      return `${Number(row.mine_n)}.${at(row.mine_at)}-${Number(row.asked_n)}.${at(row.asked_at)}`
    },
  }
}

/**
 * `messages` is the service of messages between people and `messageStore` the store under it; `groups` may be null
 * (groups switched off), and then only decisions sent to people can be made. `allowed`: whom decisions are open to while
 * a few people try them out.
 */
export function createDecisions({ store, messages = null, messageStore = null, groups = null, identity, enabled = false, allowed = async () => true, now = () => new Date(), log = console.error, keptFile = null }) {
  // Two doors. Answering a decision one was asked in, and following one's own, is open to everyone while decisions are
  // on; starting one is open to those `allowed`. While a few people try decisions out, whoever they ask can still answer
  // in the panel, or the trial could not be had with the people it is for.
  const availableFor = async me => Boolean(enabled && me?.kind === 'user')
  const canStart = async me => Boolean(await availableFor(me) && await allowed(me))
  async function person(me, { start = false } = {}) {
    if (me?.kind !== 'user') throw forbidden()
    if (!(start ? await canStart(me) : await availableFor(me))) throw unavailable()
    return me
  }
  const voterOf = (row, userId) => row.votes.find(v => v.userId === userId)
  const pastDue = row => row.state === 'open' && Boolean(row.dueAt) && +new Date(row.dueAt) <= +now()
  const owner = row => ({ kind: 'user', id: row.fromId, name: row.fromName })

  /**
   * A decision by its number: all of it, or its first eight characters or more. Looked for among those this person
   * started or was asked in. Someone in the group who was not asked (joined after it was put) may open it by its whole
   * number, if the group still lets them read the message it came in.
   */
  async function find(me, asked, { lateJoiner = true } = {}) {
    const id = String(asked ?? '').trim().toLowerCase()
    if (!/^[0-9a-f-]{8,36}$/.test(id)) throw missing()
    const found = await store.findVisible(id, me.id, 2)
    if (found.length > 1) throw invalid('decisions.invalid.ambiguous')
    if (found.length) return found[0]
    if (lateJoiner && id.length === 36 && groups) {
      const row = await store.get(id)
      if (row?.target === 'group' && row.groupMessageId) {
        try {
          await groups.open(me, row.groupId, row.groupMessageId, false, false)
          return row
        } catch { /* not theirs to read: the same answer as for a number that does not exist */ }
      }
    }
    throw missing()
  }
  /**
   * A decision put to a group is the group's: someone asked who has since left it, or been taken out of it, no longer
   * sees it, as they no longer see the message it came in. The one who asked always does.
   */
  async function stillIn(me, row) {
    if (row.target !== 'group' || row.fromId === me.id || !row.groupMessageId) return row
    if (!groups) throw missing()
    try {
      await groups.open(me, row.groupId, row.groupMessageId, false, false)
    } catch {
      throw missing()
    }
    return row
  }

  /** The jobs of a decision sent to people, by message: how each one asked stands apart from voting. */
  async function tasksOf(row) {
    if (row.target !== 'people' || !row.taskId || !messageStore?.byTask) return new Map()
    return new Map((await messageStore.byTask(row.taskId)).map(m => [m.id, m]))
  }
  // Voted; answered the old way (reported the job done, or declined it, without picking); the job ended by the one who
  // asked; or still to vote. Only a vote counts.
  function ballotOf(v, tasks) {
    if (v.choices?.length) return { state: 'voted', note: '' }
    const task = v.messageId ? tasks.get(v.messageId) : null
    if (task?.outcome === 'done') return { state: 'replied', note: task.outcomeNote ?? '' }
    if (task?.outcome === 'declined') return { state: 'declined', note: task.outcomeNote ?? '' }
    if (task?.outcome === 'cancelled') return { state: 'cancelled', note: '' }
    return { state: 'pending', note: '' }
  }
  const ORDER = ['voted', 'replied', 'declined', 'pending', 'cancelled']

  /** The decision as this person may see it (the shape the panel and the command line read). */
  function view(row, me, tasks = new Map()) {
    const due = pastDue(row)
    const state = due ? 'closed' : row.state
    const isOwner = row.fromId === me.id, mine = voterOf(row, me.id)
    const results = isOwner || Boolean(mine?.choices?.length) || state === 'closed'
    const voted = votedOf(row).sort((a, b) => +new Date(a.votedAt) - +new Date(b.votedAt))
    const ballots = row.votes.map(v => ({ v, ...ballotOf(v, tasks) }))
      .sort((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state) || (a.state === 'voted' ? +new Date(a.v.votedAt) - +new Date(b.v.votedAt) : 0) || a.v.userName.localeCompare(b.v.userName, 'zh-CN'))
    const left = ballots.filter(b => b.state === 'pending' || b.state === 'cancelled')
    const options = row.options.map((o, i) => {
      if (!results) return { n: i + 1, label: o.label, note: o.note ?? '', ...(o.image ? { image: o.image } : {}) }
      const people = voted.filter(v => v.choices.includes(i + 1))
      return { n: i + 1, label: o.label, note: o.note ?? '', ...(o.image ? { image: o.image } : {}), votes: people.length, share: voted.length ? Math.round(people.length / voted.length * 100) : 0,
        people: people.map(v => ({ id: v.userId, name: v.userName, by: v.by, ...(v.agent ? { agent: v.agent } : {}) })) }
    })
    const nudgeAt = row.nudgedAt ? +new Date(row.nudgedAt) + DECISION_NUDGE_GAP_MS : 0
    return {
      id: row.id, question: row.question, detail: row.detail ?? '', multi: Boolean(row.multi), options,
      from: { id: row.fromId, name: row.fromName, agent: row.fromAgent ?? null }, target: row.target,
      group: row.target === 'group' ? { id: row.groupId, name: row.groupName ?? '', messageId: row.groupMessageId ?? null } : null,
      messageId: row.target === 'people' ? mine?.messageId ?? null : null,
      // The message through which this person reads the options' pictures with the ways any attachment is read: the
      // group's message; between people their own job, or, for the one who asked (who has none), one they sent.
      fileMessageId: row.target === 'group' ? row.groupMessageId ?? null
        : mine?.messageId ?? (isOwner ? row.votes.find(v => v.messageId)?.messageId ?? null : null),
      state, dueAt: iso(row.dueAt), createdAt: iso(row.createdAt), closedAt: due ? iso(row.dueAt) : iso(row.closedAt), closedBy: due ? 'deadline' : row.closedBy ?? null,
      conclusion: row.conclusion ?? '', concludedAt: iso(row.concludedAt),
      total: row.votes.length, voted: voted.length, isOwner, expected: Boolean(mine),
      mine: mine ? { choices: mine.choices?.length ? mine.choices : null, reason: mine.reason ?? '', at: iso(mine.votedAt), by: mine.by ?? null, agent: mine.agent ?? null } : null,
      // The one who asked may vote too, like anyone asked; they count once they have (see vote).
      results, canVote: (Boolean(mine) || isOwner) && state === 'open', canClose: isOwner && state === 'open', canConclude: isOwner && state === 'closed' && !row.conclusion,
      canNudge: isOwner && state === 'open' && ballots.some(b => b.state === 'pending'),
      nudgeAfter: isOwner && state === 'open' && nudgeAt > +now() ? new Date(nudgeAt).toISOString() : null,
      // What someone answered the old way went to the one who asked alone, as an answer to their job: only they see it.
      ballots: results ? ballots.map(({ v, state: s, note }) => ({ id: v.userId, name: v.userName, state: s, choices: v.choices?.length ? v.choices : null, reason: v.reason ?? '', at: iso(v.votedAt), by: v.by ?? null, agent: v.agent ?? null, note: isOwner ? note : '' })) : [],
      pending: results ? left.map(({ v }) => ({ id: v.userId, name: v.userName })) : [],
    }
  }
  const viewOf = async (row, me) => view(row, me, await tasksOf(row))
  // A line of a list: what the panel's side list and `decisions` need, without the names behind each vote.
  function item(row, me) {
    const full = view(row, me)
    return { ...full, options: full.options.map(({ n, label, votes, share, image }) => ({ n, label, ...(image ? { image } : {}), ...(full.results ? { votes, share } : {}) })), ballots: [], pending: [],
      taskId: full.isOwner && row.target === 'people' ? row.taskId : null, mine: full.mine ? { choices: full.mine.choices } : null }
  }

  /**
   * A word from Potluck to the one who asked: everyone has voted, or its time is up. Said once, whatever retries. Nobody
   * asks for it, so it is said in their own language (localeForUser); the event stays with it for whoever reads it.
   */
  async function tellOwner(row, kind, said) {
    if (!messageStore) return
    try {
      const body = renderEvent(localeForUser(await Promise.resolve(identity?.getUser?.(row.fromId)).catch(() => null)), said)
      await messageStore.add({ id: randomUUID(), fromId: SYSTEM.id, fromName: SYSTEM.name, toId: row.fromId, toName: row.fromName, body, attachments: [], taskId: null,
        requestId: `decision-${kind}:${row.id}`, marks: { decision: { id: row.id, event: kind }, event: said } })
    } catch (error) { log(`decisions: telling ${row.fromId} about ${row.id} failed: ${error?.message ?? error}`) }
  }
  /** Ended: the jobs of those who never voted end with it, so nobody is left with one to do. Answered ones stay. */
  async function settleTasks(row) {
    if (row.target !== 'people' || !messages) return
    for (const v of row.votes) {
      if (v.choices?.length || !v.messageId) continue
      try { await messages.close(owner(row), v.messageId) } catch { /* answered meanwhile, or deleted: nothing to end */ }
    }
  }
  /**
   * How it fell, to everyone asked: a message each between two people, one message in the group. False if it did not
   * go. Sent by the one who asked: its words are kept in their language (`locale`), each reader gets the event in theirs.
   */
  async function pushResult(row, kind, locale) {
    const said = resultEvent(row), body = renderEvent(locale, said), request = `decision-${kind}:${row.id}`
    let ok = true
    if (row.target === 'people') {
      // The one who asked, if they voted, has a line too; their own result is on their screen, not sent to themselves.
      for (const v of row.votes) {
        if (v.userId === row.fromId) continue
        try {
          await messageStore.add({ id: randomUUID(), fromId: row.fromId, fromName: row.fromName, toId: v.userId, toName: v.userName, body, attachments: [], taskId: null,
            requestId: cut(`${request}:${v.userId}`, 128), marks: { decision: { id: row.id, result: true }, event: said } })
        } catch (error) { ok = false; log(`decisions: the result of ${row.id} did not reach ${v.userId}: ${error?.message ?? error}`) }
      }
      return ok
    }
    if (!groups) return false
    try {
      // Said in the group only while the one who asked may still write there (not archived, not made read-only), and
      // named to those still in it.
      await groups.goalTransaction(owner(row), row.groupId, ({ access, append, notify }) => {
        if (!access.canPost) throw forbidden('decisions.forbidden.ownerMuted')
        // Named: those asked still in it. The one who asked is counted in the result if they voted, not named in it.
        const named = stillMembers(access, row.votes.filter(v => v.userId !== row.fromId))
        const m = append({ id: row.fromId, name: row.fromName }, { kind: 'message', body, request_id: request, reply_to_id: row.groupMessageId,
          mentions_json: named.map(v => ({ id: v.userId, name: v.userName })), marks_json: { decision: { id: row.id, result: true }, event: said }, attachments_json: [] })
        for (const v of named) notify(m, v.userId, 'mention')
      })
    } catch (error) { ok = false; log(`decisions: the result of ${row.id} did not reach its group: ${error?.message ?? error}`) }
    return ok
  }
  // Of these votes, those whose people are in the group now.
  const stillMembers = (access, votes) => {
    const here = new Set((access.members ?? []).map(m => m.id))
    return votes.filter(v => here.has(v.userId))
  }
  /**
   * Its time is up: closed (by whichever caller gets there first), the jobs of those who did not vote ended, and the
   * one who asked told. The result is not pushed to everyone: the one who asked does that, with a conclusion, if they
   * want to.
   */
  async function closeByDeadline(row) {
    if (!await store.close(row.id, { by: 'deadline', conclusion: '', at: now() })) return
    const fresh = await store.get(row.id)
    await settleTasks(fresh)
    const left = fresh.votes.filter(v => !v.choices?.length), short = fresh.id.slice(0, 8)
    await tellOwner(fresh, 'due', systemEvent(left.length ? 'decisions.event.due' : 'decisions.event.dueAll', { question: fresh.question, tally: tally(fresh), names: whoOf(left), id: short }))
  }
  /** The decision as it stands now: one past its time is closed on the spot rather than waiting for the minute's sweep. */
  async function current(row) {
    if (!pastDue(row)) return row
    try { await closeByDeadline(row) } catch (error) { log(`decisions: closing ${row.id} at its time failed: ${error?.message ?? error}`) }
    return (await store.get(row.id)) ?? row
  }
  function readDue(value) {
    if (value === undefined || value === null || value === '') return null
    const at = new Date(value)
    if (typeof value !== 'string' || Number.isNaN(+at)) throw invalid('decisions.invalid.dueFormat')
    if (+at <= +now()) throw invalid('decisions.invalid.duePast')
    if (+at > +now() + DECISION_MAX_DUE_MS) throw invalid('decisions.invalid.dueFar')
    return at
  }
  async function pickPerson(me, term) {
    const found = (await identity.listUsers({ q: term })).filter(u => !u.disabled && (u.id === term || u.name === term))
    if (!found.length) throw fail('DECISION_PERSON_NOT_FOUND', 404, null, { name: term })
    // The ids are said one after another the way the one asking reads (u1、u2 / u1, u2): a request answers in their language.
    if (found.length > 1) throw invalid('decisions.invalid.personAmbiguous', { name: term, ids: formatFor(readerLocale(me)).list(found.map(u => u.id), { style: 'narrow' }) })
    if (found[0].id === me.id) throw invalid('decisions.invalid.self')
    return { id: found[0].id, name: found[0].name }
  }
  // A reminder each; those it reached. If it reached none, it did not go out. Sent by the one asking, in their words.
  async function nudgePeople(me, row, waiting) {
    const reached = [], said = systemEvent('decisions.event.nudged', { question: row.question }), body = renderEvent(readerLocale(me), said)
    for (const v of waiting) {
      try {
        await messageStore.add({ id: randomUUID(), fromId: row.fromId, fromName: row.fromName, toId: v.userId, toName: v.userName, body,
          attachments: [], taskId: null, marks: { decision: { id: row.id, nudge: true }, event: said } })
        reached.push(v)
      } catch (error) { log(`decisions: the reminder of ${row.id} did not reach ${v.userId}: ${error?.message ?? error}`) }
    }
    if (!reached.length) throw fail('DECISION_NUDGE_FAILED', 502)
    return reached
  }
  // One line in the group naming those still to vote who are in it now, said only while the one asking may write there.
  async function nudgeGroup(me, row, waiting) {
    let reached = []
    await groups.goalTransaction(me, row.groupId, ({ access, append, notify }) => {
      if (!access.canPost) throw forbidden('decisions.forbidden.cannotNudge')
      reached = stillMembers(access, waiting)
      if (!reached.length) throw conflict('decisions.conflict.gone')
      const said = systemEvent('decisions.event.nudgedGroup', { question: row.question, names: whoOf(reached) })
      const m = append({ id: me.id, name: me.name }, { kind: 'message', body: renderEvent(readerLocale(me), said), reply_to_id: row.groupMessageId,
        mentions_json: reached.map(v => ({ id: v.userId, name: v.userName })), marks_json: { decision: { id: row.id, nudge: true }, event: said }, attachments_json: [] })
      for (const v of reached) notify(m, v.userId, 'mention')
    })
    return reached
  }
  const sentTo = row => row.votes.filter(v => v.userId !== row.fromId).map(v => ({ id: v.userId, name: v.userName }))
  const answer = async (row, me) => ({ decision: await viewOf(await current(row), me), sent: sentTo(row) })

  // Each person gets a job of their own carrying the decision; any that fails takes the whole decision back.
  async function startWithPeople(me, row, names) {
    if (!messageStore) throw fail('DECISION_UNAVAILABLE', 503, 'decisions.unavailable.messages')
    const people = []
    for (const name of names) {
      const found = await pickPerson(me, name)
      if (!people.some(p => p.id === found.id)) people.push(found)
    }
    if (people.length > DECISION_LIMITS.voters) throw invalid('decisions.invalid.tooManyPeople', { max: DECISION_LIMITS.voters })
    const voters = people.map(p => ({ userId: p.id, userName: p.name, messageId: randomUUID() }))
    const made = await store.create(row, voters)
    if (!made.created) return answer(made.row, me)
    const said = startEvent(row), body = renderEvent(readerLocale(me), said), added = [], attachments = row.options.filter(o => o.image).map(o => ({ ...o.image, title: o.image.fileName.replace(/\.[^.]+$/, ''), project: row.imageProject ?? '' }))
    try {
      for (const v of voters) {
        await messageStore.add({ id: v.messageId, fromId: me.id, fromName: me.name, toId: v.userId, toName: v.userName, body, attachments, fromAgent: row.fromAgent, taskId: row.taskId, marks: { decision: { id: row.id, ...(attachments.length ? { images: attachments.length } : {}) }, event: said } })
        added.push(v.messageId)
      }
    } catch (error) {
      for (const id of added) await Promise.resolve(messageStore.purge?.(id)).catch(() => {})
      await store.remove(row.id).catch(() => {})
      throw error
    }
    return answer(made.row, me)
  }
  // Everyone in the group now who may write there is asked, but the one asking (who may vote all the same, see vote)
  // and switched-off accounts. The message that puts it to them names them all, so each is reminded whatever they muted.
  async function startInGroup(me, row) {
    if (!groups || (await groups.availableFor?.(me)) === false) throw fail('DECISION_GROUPS_UNAVAILABLE', 503)
    let members = []
    await groups.goalTransaction(me, row.groupId, ({ access }) => {
      if (!access.canPost) throw forbidden('decisions.forbidden.readOnly')
      members = access.members ?? []
    })
    const voters = []
    for (const m of members) {
      if (m.id === me.id || m.role === 'viewer' || voters.some(v => v.userId === m.id)) continue
      const user = await identity.getUser(m.id)
      if (user && !user.disabled) voters.push({ userId: user.id, userName: user.name, messageId: null })
    }
    if (!voters.length) throw invalid('decisions.invalid.noVoters')
    if (voters.length > DECISION_LIMITS.voters) throw invalid('decisions.invalid.groupTooBig', { max: DECISION_LIMITS.voters })
    const made = await store.create(row, voters)
    if (!made.created) return answer(made.row, me)
    let posted
    try {
      posted = await groups.goalTransaction(me, row.groupId, ({ d, access, append, notify }) => {
        if (!access.canPost) throw forbidden('decisions.forbidden.readOnly')
        const attachments = row.options.filter(o => o.image).map(o => ({ fileId: o.image.fileId }))
        const said = startEvent(row)
        const m = append({ id: me.id, name: me.name }, { kind: 'message', body: renderEvent(readerLocale(me), said), request_id: `decision:${row.id}`, from_agent: row.fromAgent,
          mentions_json: voters.map(v => ({ id: v.userId, name: v.userName })), marks_json: { decision: { id: row.id, ...(attachments.length ? { images: attachments.length } : {}) }, event: said }, attachments_json: attachments })
        for (const v of voters) notify(m, v.userId, 'mention')
        return { groupName: d.group.name, groupMessageId: m.id }
      })
    } catch (error) {
      await store.remove(row.id).catch(() => {})
      throw error
    }
    await store.setGroup(row.id, posted, now())
    return answer(await store.get(row.id), me)
  }

  return {
    availableFor,
    canStart,
    async start(me, input, via = 'human', { fileScope = null } = {}) {
      await person(me, { start: true })
      const body = input ?? {}
      if (!plainObject(body) || Object.keys(body).some(key => !START_FIELDS.includes(key))) throw invalid()
      const question = field(body.question, DECISION_LIMITS.question, FIELDS.question, true)
      const detail = field(body.detail, DECISION_LIMITS.detail, FIELDS.detail)
      const rawOptions = readOptions(body.options)
      if (body.multi !== undefined && typeof body.multi !== 'boolean') throw invalid('decisions.invalid.multi')
      const names = namesOf(body.to)
      if (body.group !== undefined && body.group !== null && typeof body.group !== 'string') throw invalid('decisions.invalid.group')
      const groupId = String(body.group ?? '').trim()
      if (names.length && groupId) throw invalid('decisions.invalid.bothTargets')
      if (!names.length && !groupId) throw invalid('decisions.invalid.noTarget')
      const dueAt = readDue(body.dueAt)
      const requestId = body.requestId === undefined || body.requestId === null || body.requestId === '' ? null : field(body.requestId, 128, FIELDS.requestId, true)
      if (requestId) {
        const earlier = await store.byRequest(me.id, requestId)
        if (earlier) return answer(earlier, me)
      }
      // The pictures last: a retry of one already made finds it above, whatever has become of its files or the store since.
      const scope = rawOptions.some(option => option.image) ? await (typeof fileScope === 'function' ? fileScope() : fileScope) : null
      const options = await optionImages(rawOptions, scope, keptFile)
      const row = { id: randomUUID(), fromId: me.id, fromName: me.name, fromAgent: via === 'agent' ? agentOf(body.fromAgent) : null, question, detail, options, imageProject: scope?.project?.name ?? '', multi: body.multi === true,
        target: names.length ? 'people' : 'group', taskId: names.length ? randomUUID() : null, groupId: groupId || null, groupName: null, groupMessageId: null, dueAt, requestId, createdAt: now() }
      return names.length ? startWithPeople(me, row, names) : startInGroup(me, row)
    },
    async get(me, asked) {
      await person(me)
      return viewOf(await current(await stillIn(me, await find(me, asked))), me)
    },
    /**
     * What waits for this person's vote, and what they started; newest first, so many of each. `canStart`: whether they
     * may start one themselves (the panel offers it only then).
     */
    async list(me, { box } = {}) {
      if (!await availableFor(me)) return { available: false, canStart: false, waiting: [], mine: [] }
      const [mine, waiting] = await Promise.all([
        box === 'waiting' ? [] : store.listMine(me.id, DECISION_LIMITS.list),
        box === 'mine' ? [] : store.listWaiting(me.id, now(), DECISION_LIMITS.list),
      ])
      const settled = []
      for (const row of mine) settled.push(await current(row))
      // Waiting in a group this person has since left: not theirs any more. Asked once a group, not once a decision.
      const inGroup = new Map()
      for (const row of waiting) {
        if (row.target !== 'group' || row.fromId === me.id || inGroup.has(row.groupId)) continue
        inGroup.set(row.groupId, await stillIn(me, row).then(() => true, () => false))
      }
      const still = waiting.filter(row => row.target !== 'group' || row.fromId === me.id || inGroup.get(row.groupId))
      return { available: true, canStart: await canStart(me), waiting: still.map(row => item(row, me)), mine: settled.map(row => item(row, me)) }
    },
    async vote(me, asked, input, via = 'human') {
      await person(me)
      const body = input ?? {}
      if (!plainObject(body) || Object.keys(body).some(key => !VOTE_FIELDS.includes(key))) throw invalid()
      const row = await current(await stillIn(me, await find(me, asked, { lateJoiner: false })))
      // The one who asked votes like anyone asked. They were not asked, so the first time they vote their line is
      // added with the vote (the total grows by one); a decision made before they could vote takes it the same way.
      const mine = voterOf(row, me.id), isOwner = row.fromId === me.id
      if (!mine && !isOwner) throw forbidden('decisions.forbidden.notAsked')
      if (row.state !== 'open') throw ended(row.closedBy === 'deadline' ? 'decisions.closed.due' : undefined)
      const choices = readChoices(body.choices, row.options.length, row.multi)
      const reason = field(body.reason, DECISION_LIMITS.reason, FIELDS.reason)
      const by = via === 'human' ? 'human' : 'agent'
      if (!await store.vote(row.id, me.id, { choices, reason, at: now(), by, agent: by === 'agent' ? agentOf(body.fromAgent) : null }, mine ? null : { userName: me.name })) {
        const fresh = await store.get(row.id)
        throw ended(fresh?.closedBy === 'deadline' || (fresh && pastDue(fresh)) ? 'decisions.closed.due' : undefined)
      }
      // The job it came as is answered by the vote, so the sender's lists and news keep working as for any job.
      if (mine?.messageId && messages) {
        try {
          await messages.report({ kind: 'user', id: me.id, name: me.name }, mine.messageId, { outcome: 'done', note: voteNote(row, choices, reason, readerLocale(me)) }, { via: by })
        } catch (error) {
          // The job was ended or deleted meanwhile: the vote stands all the same.
          log(`decisions: the job ${mine.messageId} of ${me.id} was not marked answered by the vote on ${row.id}: ${error?.message ?? error}`)
        }
      }
      if (await store.claimAllVoted(row.id, now())) {
        const fresh = await store.get(row.id)
        await tellOwner(fresh, 'all-voted', systemEvent('decisions.event.allVoted', { question: fresh.question, tally: tally(fresh), id: fresh.id.slice(0, 8) }))
      }
      return viewOf(await store.get(row.id), me)
    },
    /**
     * The one who asked ends it, with a line of conclusion or without; or, once it has ended, adds the conclusion it
     * did not have. Either way the result goes to everyone asked.
     */
    async close(me, asked, input, via = 'human') {
      await person(me)
      const body = input ?? {}
      if (!plainObject(body) || Object.keys(body).some(key => !CLOSE_FIELDS.includes(key))) throw invalid()
      const conclusion = field(body.conclusion, DECISION_LIMITS.conclusion, FIELDS.conclusion)
      let row = await current(await find(me, asked))
      if (row.fromId !== me.id) throw forbidden('decisions.forbidden.ownerCloses')
      let pushed
      if (row.state === 'open' && await store.close(row.id, { by: 'owner', conclusion, at: now() })) {
        row = await store.get(row.id)
        await settleTasks(row)
        pushed = await pushResult(row, 'result', readerLocale(me))
      } else {
        // Ended already (or meanwhile, by its time or another request): only a conclusion it does not have yet is left.
        row = await store.get(row.id)
        if (!row) throw missing()
        if (row.conclusion) throw conflict()
        if (!conclusion) throw ended()
        if (!await store.conclude(row.id, conclusion, now())) throw conflict()
        row = await store.get(row.id)
        pushed = await pushResult(row, 'conclusion', readerLocale(me))
      }
      void via
      return { decision: await viewOf(row, me), pushed }
    },
    /**
     * Reminds those who have not voted, once in half an hour: a message each, or one line in the group naming them.
     * A reminder that reached nobody gives the half hour back; one that reached only some keeps it, and says whom.
     */
    async nudge(me, asked) {
      await person(me)
      const row = await current(await find(me, asked))
      if (row.fromId !== me.id) throw forbidden('decisions.forbidden.ownerNudges')
      if (row.state !== 'open') throw ended()
      if (row.target === 'group' && !groups) throw fail('DECISION_GROUPS_UNAVAILABLE', 503)
      if (row.target === 'people' && !messageStore) throw fail('DECISION_UNAVAILABLE', 503, 'decisions.unavailable.messages')
      const tasks = await tasksOf(row)
      const waiting = row.votes.filter(v => ballotOf(v, tasks).state === 'pending')
      if (!waiting.length) throw conflict('decisions.conflict.allVoted')
      const at = now(), before = new Date(+at - DECISION_NUDGE_GAP_MS)
      const tooSoon = since => fail('DECISION_NUDGE_LIMIT', 429, null, { count: Math.max(1, Math.ceil((+new Date(since) + DECISION_NUDGE_GAP_MS - +at) / 60_000)) })
      if (row.nudgedAt && +new Date(row.nudgedAt) >= +before) throw tooSoon(row.nudgedAt)
      if (!await store.claimNudge(row.id, at, before)) throw tooSoon((await store.get(row.id))?.nudgedAt ?? at)
      let reached
      try {
        reached = row.target === 'people' ? await nudgePeople(me, row, waiting) : await nudgeGroup(me, row, waiting)
      } catch (error) {
        await store.releaseNudge(row.id, at, row.nudgedAt ?? null).catch(e => log(`decisions: giving back the reminder of ${row.id} failed: ${e?.message ?? e}`))
        throw error
      }
      return { nudged: reached.map(v => ({ id: v.userId, name: v.userName })), decision: await viewOf(await store.get(row.id), me) }
    },
    /** The minute's sweep: decisions whose time is up end, and the one who asked each is told. */
    async tick() {
      if (!enabled) return
      for (const row of await store.due(now(), 20)) {
        try { await closeByDeadline(row) } catch (error) { log(`decisions: closing ${row.id} at its time failed: ${error?.message ?? error}`) }
      }
    },
    /** Changes whenever a decision this person started or was asked in changes; the panel waits on it with the rest. */
    async stamp(me) { return me?.kind === 'user' && await availableFor(me) ? store.stamp(me.id) : '' },
  }
}

// Resolve panel attribution after authenticating this request.
export function registerDecisionRoutes(app, base, decisions, principal, source = 'agent', fileScope = null) {
  const route = (method, path, fn) => app[method](base + '/decisions' + path, async (req, res) => {
    res.set('Cache-Control', 'no-store')
    try {
      if (!decisions && method === 'get' && !path) return res.json({ available: false, canStart: false, waiting: [], mine: [] })
      if (!decisions) throw unavailable()
      // The person, with the language this request is answered in (X-Potluck-Lang, else their own choice, else the browser's).
      const me = withRequestLocale(await principal(req), req)
      const body = plainObject(req.body) ? req.body : {}
      // The Skill names the agent it runs in on every call; that is the agent a vote is recorded by.
      const via = typeof source === 'function' ? source(req) : source
      const input = via === 'agent' && method === 'post' && path !== '/:id/nudge' && !body.fromAgent && req.get('X-Potluck-Agent') ? { ...body, fromAgent: req.get('X-Potluck-Agent') } : body
      res.json(await fn(me, req.params, input, req.query, req, via))
    } catch (error) {
      // Words in the request's language; the code as it always was (DECISION_ERROR for anything unexpected).
      const known = Boolean(error?.statusCode), locale = localeOf(req)
      res.status(error?.statusCode || 500).json({ error: known ? errorMessage(error, locale) : t(locale, 'decisions.error.DECISION_ERROR'), code: known ? (error.code || 'DECISION_ERROR') : 'DECISION_ERROR' })
    }
  })
  route('get', '', (me, _params, _body, query) => decisions.list(me, { box: query?.box }))
  route('post', '', (me, _params, body, _query, req, via) => decisions.start(me, body, via, { fileScope: fileScope ? () => fileScope(req) : null }))
  route('get', '/:id', (me, params) => decisions.get(me, params.id))
  route('post', '/:id/vote', (me, params, body, _query, _req, via) => decisions.vote(me, params.id, body, via))
  route('post', '/:id/close', (me, params, body, _query, _req, via) => decisions.close(me, params.id, body, via))
  route('post', '/:id/nudge', (me, params) => decisions.nudge(me, params.id))
}
