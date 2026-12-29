// What a conflict shows of a statement its author took back.
const TAKEN_BACK = '（这段已由本人撤回）'
import { createHash, randomUUID } from 'node:crypto'
import { canonicalProjectUri, isProjectUriWithin } from './knowledge-base-project-access.mjs'
import { DEFAULT_LOCALE, appError, errorMessage, isAppError, normalizeLocale, t } from './i18n/index.mjs'
import { AGENTS } from './messages.mjs'
import { readerLocale, say, words } from './system-events.mjs'

export function conflictAgent(header) {
  const name = String(header ?? '').trim().toLowerCase()
  return AGENTS.includes(name) ? name : 'Agent'
}

/**
 * What the model is asked when something is written into a project (facts.json, facts.prompt.check): one version per
 * language, the same task, rules and answer in both. Its answer is shown to people (the question above all), so it is
 * asked in the language of whoever the check is for. FACT_CHECK_PROMPT is the Chinese one, as it always was (the
 * evaluation script, scripts/fact-check-eval.mjs, tries it).
 */
export const factCheckPrompt = locale => t(locale, 'facts.prompt.check')
export const FACT_CHECK_PROMPT = factCheckPrompt('zh-CN')

// Entries that state how things stand; everything else (minutes, transcripts, tables, lessons) is only evidence.
const FACT_KINDS = new Set(['进展', '项目脉络', '口径汇总', '客户要求', '边界', '决策', '决策记录'])
const FACT_TYPES = new Set(['决策', '规范'])

const clip = (value, size) => [...String(value ?? '')].slice(0, size).join('')
const textOf = value => String(value ?? '').trim()
// What an entry's title may not hold: slashes, control characters (Cc), line and paragraph separators (Zl, Zp).
const UNSAFE_IN_TITLE = /[/\\\p{Cc}\p{Zl}\p{Zp}]/gu
const resultResources = payload => payload?.resources ?? payload?.result?.resources ?? []
const tagValue = (tags, key) => (Array.isArray(tags) ? tags : []).map(String).find(t => t.startsWith(`${key}=`))?.slice(key.length + 1) ?? ''
/** An address the way the import records keep it (decoded, no trailing slash), so the same entry always compares equal. */
const plainUri = uri => { try { return canonicalProjectUri(String(uri)) } catch { return String(uri).replace(/\/$/, '') } }
const isDated = part => { try { return /^\d{4}-\d{2}-\d{2}_/.test(decodeURIComponent(part)) } catch { return false } }
/** The dated entry an address belongs to (a file inside it, or the entry itself); anything outside an entry stays as it is. */
export const factEntryUri = uri => {
  const parts = plainUri(uri).split('/'), at = parts.findIndex(isDated)
  return at < 0 ? parts.join('/') : parts.slice(0, at + 1).join('/')
}
const entryName = uri => {
  const name = uri.split('/').pop() ?? '', match = name.match(/^(\d{4}-\d{2}-\d{2})_(.+)$/)
  return match ? { date: match[1], title: match[2] } : { date: '', title: name.replace(/\.[^./]+$/, '') }
}

export function conflictAudience(row, { all, inside }, projectOwners = all.filter(p => p.role === 'owner').map(p => p.id)) {
  const sides = [row.newAuthorId, row.existingAuthorId]
  const insideIds = new Set(inside.map(p => p.id))
  const owners = projectOwners.filter(id => insideIds.has(id))
  const fallback = !owners.length && !sides.some(id => insideIds.has(id))
  const reachable = fallback ? new Set(all.map(p => p.id)) : insideIds
  const authors = [...new Set(sides.filter(id => reachable.has(id)))]
  const escalation = fallback ? projectOwners : owners
  const mentions = [...new Set([...authors, ...(sides.every(id => reachable.has(id)) ? [] : escalation)])]
  // With someone inside to decide, an owner outside the group is neither notified on five-day escalation nor listed.
  const listed = new Set([...authors, ...owners])
  return { fallback, authors, mentions, escalation, owners, listed }
}

export function isFactClaim({ type, kind, tags } = {}) {
  return FACT_TYPES.has(String(type || tagValue(tags, 'type'))) || FACT_KINDS.has(String(kind || tagValue(tags, 'kind')))
}

/**
 * off / record / on. Unset: the test environment and production check, a local run does not. Setting it to `record`
 * takes the check back to only keeping what it would have said, without a release (decided for production 2026-11-19:
 * on for everyone at once).
 */
export function factCheckMode({ env = process.env, runtime } = {}) {
  const value = env.DAZI_FACT_CHECK || { test: 'on', production: 'on' }[runtime] || 'off'
  return ['off', 'record', 'on'].includes(value) ? value : 'off'
}

/**
 * Fact checks can use a dedicated model or share the deployment model.
 */
export function factCheckModel({ env = process.env } = {}) {
  return String(env.DAZI_FACT_CHECK_MODEL || '').trim() || String(env.MODEL_NAME || '').trim()
}

export function pairHash(newUri, existingUri, object) {
  return createHash('sha256').update(`${newUri}\n${existingUri}\n${object}`).digest('hex')
}

function movedFields(row, from, to, title) {
  const fields = {}
  if (row.newUri === from) Object.assign(fields, { newUri: to, newTitle: title })
  if (row.existingUri === from) Object.assign(fields, { existingUri: to, existingTitle: title })
  const hash = pairHash(fields.newUri ?? row.newUri, fields.existingUri ?? row.existingUri, row.object)
  return { ...fields, pairHash: hash, openKey: row.openKey === null ? null : hash }
}

// Keep the moving ticket and its replies unless only the destination is an actual open ticket.
function mergeOrder(row, duplicate) {
  return promotes(row, duplicate) ? [duplicate, row] : [row, duplicate]
}

/** The user message for FACT_CHECK_PROMPT. The eval script builds it with this too, so it tries what the server sends. */
export function factCheckInput({ title, body, author, stored }, candidates) {
  return JSON.stringify({
    new: { title, body: clip(body, 6000), author: author || '', stored: stored || '' },
    candidates: (candidates || []).map(({ no, title: candidateTitle, kind, author: candidateAuthor, stored: candidateStored, abstract, excerpt }) =>
      ({ no, title: candidateTitle, kind, author: candidateAuthor, stored: candidateStored, abstract, excerpt })),
  })
}

/**
 * The conflicts in the model's answer, at most three: a ConflictPoint each, plus the candidate it points at (existingNo)
 * and the model's reason. null when the answer is not in the agreed shape, which voids the whole check. `locale`: the
 * language the model was asked in (FACT_CHECK_PROMPT is Chinese), for a question it left out.
 */
export function conflictPointsOf(output, candidates, { writerId, locale = 'zh-CN' } = {}) {
  if (!Array.isArray(output?.claims)) return null
  const points = []
  for (const claim of output.claims) {
    const found = claim?.verdict === 'conflict' && claim.conflict && typeof claim.conflict === 'object' ? claim.conflict : null
    const candidate = found && (candidates || []).find(item => item.no === Number(found.existing_no))
    // A number that points at nothing is the model's slip. Someone changing their own statement needs nobody's confirmation.
    if (!candidate || (writerId && candidate.authorId === writerId)) continue
    points.push({
      question: clip(found.question, 300) || clip(t(locale, 'facts.question.fallback', { object: clip(claim.object, 200) }), 300), object: clip(claim.object, 200),
      newQuote: clip(found.new_quote, 120), newTime: clip(claim.time, 64),
      existing: { uri: candidate.uri, title: candidate.title, author: candidate.author, stored: candidate.stored, quote: clip(found.existing_quote, 120), time: clip(found.existing_time, 64) },
      existingNo: candidate.no, reason: clip(claim.reason, 500),
    })
    if (points.length === 3) break
  }
  return points
}

/**
 * Statements the new entry plainly replaces (verdict update). Nobody is asked about these, so nothing rests on the
 * model's word: both quotes must be found, as given, in the two texts; otherwise the old statement stands unmarked.
 */
export function replacedPointsOf(output, candidates, body) {
  const squash = text => String(text ?? '').replace(/[\s>*]+/g, '')
  return (Array.isArray(output?.claims) ? output.claims : []).flatMap(claim => {
    const found = claim?.verdict === 'update' ? claim.replaced : null
    const candidate = found && (candidates || []).find(item => item.no === Number(found.existing_no))
    const was = squash(found?.existing_quote), is = squash(found?.new_quote)
    if (!candidate || [...was].length < 6 || [...is].length < 6 || !squash(candidate.excerpt).includes(was) || !squash(body).includes(is)) return []
    return [{ object: clip(claim.object, 200), newQuote: clip(found.new_quote, 120), newTime: clip(claim.time, 64), existingNo: candidate.no, existingQuote: clip(found.existing_quote, 120), reason: clip(claim.reason, 500) }]
  }).slice(0, 3)
}

function publicConflict(row, answers, projectName, mine, locale) {
  return {
    id: row.id, project: { id: row.projectId, name: projectName || row.projectId }, status: row.status, source: row.source,
    question: row.question, object: row.object,
    new: { uri: row.newUri, title: row.newTitle, author: { ...(row.newAuthorId ? { id: row.newAuthorId } : {}), name: row.newAuthorName }, quote: row.newQuote, time: row.newTime,
      // What the sweep finds may have minutes on the new side; a row from before that was kept is a statement.
      isClaim: row.newIsClaim === undefined || Boolean(row.newIsClaim) },
    existing: { uri: row.existingUri, title: row.existingTitle, author: { ...(row.existingAuthorId ? { id: row.existingAuthorId } : {}), name: row.existingAuthorName }, stored: row.existingStored, quote: row.existingQuote, time: row.existingTime, isClaim: Boolean(row.existingIsClaim) },
    answers: answers.map(a => ({ by: { id: a.userId, name: a.userName }, pick: a.pick, note: a.note,
      ...(a.statement ? { statement: a.statement } : {}), ...(a.fromAgent ? { fromAgent: a.fromAgent } : {}), at: a.updatedAt })),
    ...(row.resolution ? { resolution: { pick: row.resolution, note: row.resolutionNote, by: { id: row.resolvedById, name: resolutionAuthor(row, locale) }, ...(row.resolvedFromAgent ? { fromAgent: row.resolvedFromAgent } : {}), at: row.resolvedAt, ...(row.resultUri ? { resultUri: row.resultUri } : {}) } } : {}),
    mine, createdAt: row.createdAt,
  }
}

function assertAnswer(row, input) {
  if (!row || (input.projectId !== undefined && row.projectId !== input.projectId) || !input.userId
    || (!input.isOwner && input.userId !== row.newAuthorId && input.userId !== row.existingAuthorId)) throw notFound()
  if (row.status === 'shadow') throw appError('FACT_CONFLICT_CLOSED', 409, null, { key: 'facts.closed.shadow' })
  if (row.status !== 'open') throw appError('FACT_CONFLICT_CLOSED', 409)
}
/** A correction (other) keeps the corrected statement as its note: the entry written afterwards is made from it. */
// Whatever the reason someone may not see or answer a conflict, the answer is the same 404.
const notFound = () => appError('FACT_CONFLICT_NOT_FOUND', 404)
const refused = (key, params) => appError('FACT_CONFLICT_INVALID', 400, params, key ? { key } : undefined)
// Words of our own (words(key, params)) to put into an alert, and an error as a part of them: one of ours stays words,
// said in the alert's language; any other is its text.
const isWords = value => Boolean(value) && typeof value === 'object' && !(value instanceof Error) && typeof value.key === 'string'
export const wordsOf = error => isAppError(error) ? words(error.i18nKey, error.params) : String(error?.message ?? error)
function resolutionAuthor(row, locale, name = row.resolvedByName) {
  return row.resolvedFromAgent ? t(locale, 'facts.settled.agentAuthor', { name }) : name
}

function resolveRow(row, winner, at) {
  return { ...row, status: 'resolved', openKey: null, resolution: winner.pick, resolutionNote: winner.pick === 'other' ? winner.statement : winner.note || '',
    resolvedById: winner.userId, resolvedByName: winner.userName, resolvedFromAgent: winner.fromAgent || null, resolvedAt: at, updatedAt: at }
}
const copy = value => value == null ? value : structuredClone(value)
// The same pair was noted while the check only recorded (a shadow row, which nobody is asked about) and is now found
// for real: the row that is there becomes the open conflict, as it is found now. Without this the open one could
// not be made, the pair being taken, and nobody would ever be asked.
const promotes = (found, wanted) => found.status === 'shadow' && wanted.status === 'open'
const promoted = row => Object.fromEntries(['status', 'source', 'question', 'newTitle', 'newQuote', 'newTime', 'newAuthorId', 'newAuthorName', 'newIsClaim',
  'existingTitle', 'existingQuote', 'existingTime', 'existingStored', 'existingAuthorId', 'existingAuthorName', 'existingIsClaim', 'model', 'reason', 'createdAt', 'updatedAt'].map(key => [key, row[key]]))
// open_key equals pair_hash while the conflict is undecided and is empty afterwards: one undecided conflict per pair,
// and the same pair can be opened again once the earlier one is settled or withdrawn.
const blankRow = (input, at) => {
  const hash = pairHash(input.newUri, input.existingUri, input.object)
  return {
    id: randomUUID(), status: 'open', source: 'write', newAuthorId: null, existingAuthorId: null,
    newTitle: '', newQuote: '', newTime: '', newAuthorName: '', existingTitle: '', existingQuote: '', existingTime: '', existingStored: '', existingAuthorName: '',
    existingIsClaim: false, model: '', reason: '', resolution: null, resolutionNote: '', resolvedById: null, resolvedByName: null, resolvedFromAgent: null,
    resolvedAt: null, resultUri: null, effectsAt: null, effectsTries: 0, createdAt: at, updatedAt: at,
    newIsClaim: true, pushGroupId: null, pushMessageId: null, pushedAt: null, pushTries: 0, nudgedAt: null, escalatedAt: null, closedAt: null,
    ...input, pairHash: hash, openKey: input.status === 'resolved' ? null : hash,
  }
}
// Where a conflict stands with the project's group (事实冲突设计 7.7): which message it was put in, and which of the
// later steps (a reminder, asking the owner, the closing line) have been taken. After this many failed tries it is left alone.
export const PUSH_TRIES = 20
const PUSH_FIELDS = ['pushGroupId', 'pushMessageId', 'pushedAt', 'pushTries', 'nudgedAt', 'escalatedAt', 'closedAt']
const pushPatch = patch => Object.fromEntries(Object.entries(patch || {}).filter(([key]) => PUSH_FIELDS.includes(key)))
// A settled conflict gets its closing line once its entries are marked, or once marking them has been given up on.
const closable = row => row.status === 'withdrawn' || (row.status === 'resolved' && (Boolean(row.effectsAt) || row.effectsTries >= 5))
// What a shadow row says nobody was asked, so only the project's owner sees it, and only when asking for those.
const statusMatches = (row, status) => status === 'all' ? row.status !== 'shadow' : row.status === status
function visibleRows(rows, { userId, ownerProjectIds = [], projectId, status }) {
  const owners = new Set(ownerProjectIds)
  return rows.filter(row => (!projectId || row.projectId === projectId) && statusMatches(row, status)
    && (owners.has(row.projectId) || (row.status !== 'shadow' && Boolean(userId) && [row.newAuthorId, row.existingAuthorId].includes(userId))))
}

export function createMemoryFactConflictStore({ now = () => new Date(), rows = new Map(), answers = new Map() } = {}) {
  return {
    async create(input) {
      const row = blankRow(input, now())
      const open = [...rows.values()].find(r => r.projectId === row.projectId && r.openKey === row.openKey)
      if (open && promotes(open, row)) Object.assign(open, promoted(row))
      if (open) return copy(open)
      rows.set(row.id, row); answers.set(row.id, new Map()); return copy(row)
    },
    async listOpen(projectId) { return copy([...rows.values()].filter(row => row.projectId === projectId && row.status === 'open')) },
    async listResolved(projectId) { return copy([...rows.values()].filter(row => row.projectId === projectId && row.status === 'resolved')) },
    async listFor(filter) { return copy(visibleRows([...rows.values()], filter)) },
    async aboutEntry(projectId, newUri) { return copy([...rows.values()].filter(row => row.projectId === projectId && row.newUri === newUri)) },
    async get(id) { return copy(rows.get(id) || null) },
    async getAnswers(id) { return copy([...(answers.get(id)?.values() || [])]) },
    async withdraw(projectId, uri) {
      for (const row of rows.values()) if (row.projectId === projectId && row.newUri === uri && ['open', 'shadow'].includes(row.status)) Object.assign(row, { status: 'withdrawn', openKey: null, updatedAt: now() })
    },
    async readdress(projectId, from, to) {
      for (const row of rows.values()) if (row.projectId === projectId && !['open', 'shadow'].includes(row.status)) {
        if (row.newUri === from) row.newUri = to
        if (row.existingUri === from) row.existingUri = to
      }
    },
    async forget(projectId, uri) {
      for (const row of rows.values()) {
        if (row.projectId !== projectId || (row.newUri !== uri && row.existingUri !== uri)) continue
        if (['open', 'shadow'].includes(row.status)) Object.assign(row, { status: 'withdrawn', openKey: null, updatedAt: now() })
        if (row.newUri === uri) row.newQuote = TAKEN_BACK
        if (row.existingUri === uri) row.existingQuote = TAKEN_BACK
      }
    },
    async moveExisting(projectId, from, to, title) {
      for (const row of rows.values()) if (row.projectId === projectId && row.existingUri === from && ['open', 'shadow'].includes(row.status)) {
        const hash = pairHash(row.newUri, to, row.object)
        Object.assign(row, { existingUri: to, existingTitle: title, pairHash: hash, openKey: hash, updatedAt: now() })
      }
    },
    async moved(projectId, from, to, title) {
      for (const row of rows.values()) {
        if (row.projectId !== projectId || (row.newUri !== from && row.existingUri !== from)) continue
        const fields = movedFields(row, from, to, title)
        const duplicate = fields.openKey && [...rows.values()].find(other => other.projectId === projectId && other.id !== row.id && other.openKey === fields.openKey)
        let keep = row
        if (duplicate) {
          const [winner, redundant] = mergeOrder(row, duplicate)
          const replies = answers.get(winner.id)
          for (const [user, reply] of answers.get(redundant.id)) if (!replies.has(user)) replies.set(user, reply)
          rows.delete(redundant.id)
          answers.delete(redundant.id)
          keep = winner
        }
        Object.assign(keep, fields)
      }
    },
    async answer(id, input) {
      // Nothing is awaited between reading and writing, which stands in here for the row lock of the SQL store.
      const row = rows.get(id); assertAnswer(row, input)
      const book = answers.get(id), at = now(), prior = book.get(input.userId)
      book.set(input.userId, { userId: input.userId, userName: input.userName, pick: input.pick, note: input.note || '', statement: input.statement || '',
        fromAgent: input.fromAgent || null, createdAt: prior?.createdAt || at, updatedAt: at })
      rows.set(id, resolveRow(row, input, at))
      return copy(rows.get(id))
    },
    async markEffects(id, { resultUri, complete = true } = {}) {
      const row = rows.get(id); if (!row) return
      if (resultUri) row.resultUri = resultUri
      if (complete) row.effectsAt = now()
      row.updatedAt = now()
    },
    async pendingEffects(before, limit = 100) { return copy([...rows.values()].filter(row => row.status === 'resolved' && !row.effectsAt && new Date(row.resolvedAt).getTime() < before.getTime() && row.effectsTries < 5).slice(0, limit)) },
    async claimRetry(id, tries) {
      const row = rows.get(id)
      if (!row || row.status !== 'resolved' || row.effectsAt || row.effectsTries !== tries || tries >= 5) return false
      row.effectsTries += 1; return true
    },
    async pairs(projectId) { return [...rows.values()].filter(row => row.projectId === projectId && ['open', 'resolved'].includes(row.status)).map(row => [row.newUri, row.existingUri]) },
    async stamp(id, patch) { const row = rows.get(id); if (row) Object.assign(row, pushPatch(patch)) },
    async triedPush(id) { const row = rows.get(id); if (row) row.pushTries += 1 },
    async toPush(since, { projectIds, limit = 200 } = {}) {
      return copy([...rows.values()].filter(row => row.status === 'open' && !row.pushedAt && row.pushTries < PUSH_TRIES && new Date(row.createdAt).getTime() >= since.getTime()
        && (!projectIds || projectIds.includes(row.projectId))).slice(0, limit))
    },
    async toNudge(nudgeBefore, escalateBefore, { projectIds, limit = 200 } = {}) {
      const opened = row => new Date(row.createdAt).getTime()
      return copy([...rows.values()].filter(row => row.status === 'open' && row.pushedAt && (!projectIds || projectIds.includes(row.projectId))
        && ((!row.nudgedAt && opened(row) <= nudgeBefore.getTime()) || (!row.escalatedAt && opened(row) <= escalateBefore.getTime()))).slice(0, limit))
    },
    async toClose(limit = 200) { return copy([...rows.values()].filter(row => row.pushedAt && !row.closedAt && closable(row)).slice(0, limit)) },
  }
}

export async function migrateFactConflicts(pool) {
  await pool.query('CREATE TABLE IF NOT EXISTS kb_fact_conflicts (' +
    'id CHAR(36) NOT NULL, project_id VARCHAR(64) NOT NULL, status VARCHAR(16) NOT NULL, source VARCHAR(16) NOT NULL,' +
    'question VARCHAR(300) NOT NULL, object VARCHAR(200) NOT NULL, new_uri VARCHAR(1024) NOT NULL, new_title VARCHAR(255) NOT NULL,' +
    'new_quote VARCHAR(400) NOT NULL, new_time VARCHAR(64) NOT NULL, new_author_id VARCHAR(128) NULL, new_author_name VARCHAR(128) NOT NULL,' +
    'existing_uri VARCHAR(1024) NOT NULL, existing_title VARCHAR(255) NOT NULL, existing_quote VARCHAR(400) NOT NULL, existing_time VARCHAR(64) NOT NULL,' +
    'existing_stored VARCHAR(10) NOT NULL, existing_author_id VARCHAR(128) NULL, existing_author_name VARCHAR(128) NOT NULL, existing_is_claim TINYINT NOT NULL DEFAULT 0,' +
    'pair_hash CHAR(64) NOT NULL, open_key CHAR(64) NULL, model VARCHAR(64) NOT NULL, reason VARCHAR(500) NOT NULL, resolution VARCHAR(32) NULL, resolution_note TEXT NULL,' +
    'resolved_by_id VARCHAR(128) NULL, resolved_by_name VARCHAR(128) NULL, resolved_at DATETIME(3) NULL, result_uri VARCHAR(1024) NULL,' +
    'effects_at DATETIME(3) NULL, effects_tries INT NOT NULL DEFAULT 0, created_at DATETIME(3) NOT NULL, updated_at DATETIME(3) NOT NULL,' +
    'PRIMARY KEY (id), UNIQUE KEY kb_fact_conflicts_open (project_id,open_key), KEY kb_fact_conflicts_project_status (project_id,status),' +
    'KEY kb_fact_conflicts_new_status (new_author_id,status), KEY kb_fact_conflicts_existing_status (existing_author_id,status)' +
  ') CHARACTER SET utf8mb4')
  await pool.query('CREATE TABLE IF NOT EXISTS kb_fact_conflict_answers (' +
    'conflict_id CHAR(36) NOT NULL, user_id VARCHAR(128) NOT NULL, user_name VARCHAR(128) NOT NULL, pick VARCHAR(32) NOT NULL,' +
    'note TEXT NULL, statement TEXT NULL, from_agent VARCHAR(32) NULL, created_at DATETIME(3) NOT NULL, updated_at DATETIME(3) NOT NULL,' +
    'PRIMARY KEY (conflict_id,user_id)) CHARACTER SET utf8mb4')
  // Added with the group round and the weekly sweep; a database from before them gets the columns here, empty.
  for (const column of ['resolved_from_agent VARCHAR(32) NULL', 'new_is_claim TINYINT NOT NULL DEFAULT 1', 'push_group_id CHAR(36) NULL', 'push_message_id CHAR(36) NULL', 'pushed_at DATETIME(3) NULL',
    'push_tries INT NOT NULL DEFAULT 0', 'nudged_at DATETIME(3) NULL', 'escalated_at DATETIME(3) NULL', 'closed_at DATETIME(3) NULL']) {
    await pool.query(`ALTER TABLE kb_fact_conflicts ADD COLUMN ${column}`).catch(error => { if (error?.code !== 'ER_DUP_FIELDNAME') throw error })
  }
  // Resolved conflicts cannot receive another answer. Its winner is also the source for pre-upgrade resolutions.
  await pool.query(`UPDATE kb_fact_conflicts c JOIN kb_fact_conflict_answers a ON a.conflict_id=c.id AND a.user_id=c.resolved_by_id
    SET c.resolved_from_agent=a.from_agent WHERE c.status='resolved' AND c.resolved_from_agent IS NULL AND a.from_agent IS NOT NULL`)
  // What the push asks every minute goes by state first, whatever the project.
  await pool.query('ALTER TABLE kb_fact_conflicts ADD INDEX kb_fact_conflicts_push (status,pushed_at,closed_at)').catch(error => { if (error?.code !== 'ER_DUP_KEYNAME') throw error })
}

const columns = {
  id: 'id', projectId: 'project_id', status: 'status', source: 'source', question: 'question', object: 'object',
  newUri: 'new_uri', newTitle: 'new_title', newQuote: 'new_quote', newTime: 'new_time', newAuthorId: 'new_author_id', newAuthorName: 'new_author_name',
  existingUri: 'existing_uri', existingTitle: 'existing_title', existingQuote: 'existing_quote', existingTime: 'existing_time', existingStored: 'existing_stored',
  existingAuthorId: 'existing_author_id', existingAuthorName: 'existing_author_name', existingIsClaim: 'existing_is_claim',
  pairHash: 'pair_hash', openKey: 'open_key', model: 'model', reason: 'reason', resolution: 'resolution', resolutionNote: 'resolution_note',
  resolvedById: 'resolved_by_id', resolvedByName: 'resolved_by_name', resolvedFromAgent: 'resolved_from_agent', resolvedAt: 'resolved_at', resultUri: 'result_uri',
  effectsAt: 'effects_at', effectsTries: 'effects_tries', createdAt: 'created_at', updatedAt: 'updated_at',
  newIsClaim: 'new_is_claim', pushGroupId: 'push_group_id', pushMessageId: 'push_message_id', pushedAt: 'pushed_at', pushTries: 'push_tries',
  nudgedAt: 'nudged_at', escalatedAt: 'escalated_at', closedAt: 'closed_at',
}
const hydrate = raw => raw && Object.fromEntries(Object.entries(columns).map(([key, column]) => [key, raw[column]]))
const answerRows = rows => rows.map(a => ({ userId: a.user_id, userName: a.user_name, pick: a.pick, note: a.note || '', statement: a.statement || '', fromAgent: a.from_agent, createdAt: a.created_at, updatedAt: a.updated_at }))

export function createFactConflictStore(pool, { now = () => new Date() } = {}) {
  const select = async (where, values) => { const [rows] = await pool.query(`SELECT * FROM kb_fact_conflicts WHERE ${where}`, values); return rows.map(hydrate) }
  return {
    async create(input) {
      const row = blankRow(input, now()), fields = Object.keys(columns)
      // Two writes of the same pair at once: the second insert changes nothing, and both read back the one open row.
      await pool.query(`INSERT INTO kb_fact_conflicts (${Object.values(columns).join(',')}) VALUES (${fields.map(() => '?').join(',')}) ON DUPLICATE KEY UPDATE id=id`, fields.map(key => row[key]))
      const found = (await select('project_id=? AND open_key=?', [row.projectId, row.openKey]))[0]
      if (!found || !promotes(found, row)) return found
      const next = promoted(row), changed = Object.keys(next)
      await pool.query(`UPDATE kb_fact_conflicts SET ${changed.map(key => `${columns[key]}=?`).join(',')} WHERE id=? AND status='shadow'`, [...changed.map(key => next[key]), found.id])
      return (await select('id=?', [found.id]))[0]
    },
    listOpen: projectId => select("project_id=? AND status='open' ORDER BY created_at", [projectId]),
    listResolved: projectId => select("project_id=? AND status='resolved' ORDER BY created_at", [projectId]),
    async listFor({ userId, ownerProjectIds = [], projectId, status }) {
      const clauses = [`(${ownerProjectIds.length ? 'project_id IN (?) OR ' : ''}(status<>'shadow' AND (new_author_id=? OR existing_author_id=?)))`]
      const values = [...(ownerProjectIds.length ? [ownerProjectIds] : []), userId, userId]
      if (projectId) { clauses.push('project_id=?'); values.push(projectId) }
      if (status === 'all') clauses.push("status<>'shadow'")
      else { clauses.push('status=?'); values.push(status) }
      return select(`${clauses.join(' AND ')} ORDER BY created_at`, values)
    },
    aboutEntry: (projectId, newUri) => select('project_id=? AND new_uri=?', [projectId, newUri]),
    async get(id) { return (await select('id=?', [id]))[0] ?? null },
    async getAnswers(id) { const [rows] = await pool.query('SELECT * FROM kb_fact_conflict_answers WHERE conflict_id=? ORDER BY updated_at,user_id', [id]); return answerRows(rows) },
    // A renamed entry: the decided conflicts that quote it follow it as well, so taking it back later finds them.
    async readdress(projectId, from, to) {
      await pool.query("UPDATE kb_fact_conflicts SET new_uri=? WHERE project_id=? AND BINARY new_uri=? AND status NOT IN ('open','shadow')", [to, projectId, from])
      await pool.query("UPDATE kb_fact_conflicts SET existing_uri=? WHERE project_id=? AND BINARY existing_uri=? AND status NOT IN ('open','shadow')", [to, projectId, from])
    },
    // Taken back by its author: what the conflicts quoted of it goes too, decided ones included.
    async forget(projectId, uri) {
      await pool.query("UPDATE kb_fact_conflicts SET status='withdrawn',open_key=NULL,updated_at=? WHERE project_id=? AND (BINARY new_uri=? OR BINARY existing_uri=?) AND status IN ('open','shadow')", [now(), projectId, uri, uri])
      await pool.query('UPDATE kb_fact_conflicts SET new_quote=? WHERE project_id=? AND BINARY new_uri=?', [TAKEN_BACK, projectId, uri])
      await pool.query('UPDATE kb_fact_conflicts SET existing_quote=? WHERE project_id=? AND BINARY existing_uri=?', [TAKEN_BACK, projectId, uri])
    },
    async withdraw(projectId, uri) { await pool.query("UPDATE kb_fact_conflicts SET status='withdrawn',open_key=NULL,updated_at=? WHERE project_id=? AND new_uri=? AND status IN ('open','shadow')", [now(), projectId, uri]) },
    // The earlier statement of an undecided conflict now lives at another address (it was renamed): the conflict follows it.
    async moveExisting(projectId, from, to, title) {
      for (const row of await select("project_id=? AND existing_uri=? AND status IN ('open','shadow')", [projectId, from])) {
        const hash = pairHash(row.newUri, to, row.object)
        await pool.query("UPDATE kb_fact_conflicts SET existing_uri=?,existing_title=?,pair_hash=?,open_key=?,updated_at=? WHERE id=? AND status IN ('open','shadow')", [to, title, hash, hash, now(), row.id])
      }
    },
    async moved(projectId, from, to, title) {
      const db = await pool.getConnection()
      try {
        await db.beginTransaction()
        const [found] = await db.query('SELECT * FROM kb_fact_conflicts WHERE project_id=? AND (BINARY new_uri=? OR BINARY existing_uri=?) ORDER BY id FOR UPDATE', [projectId, from, from])
        for (const raw of found) {
          const row = hydrate(raw), fields = movedFields(row, from, to, title)
          let keep = row
          if (fields.openKey) {
            const [duplicates] = await db.query('SELECT id,status FROM kb_fact_conflicts WHERE project_id=? AND open_key=? AND id<>? FOR UPDATE', [projectId, fields.openKey, row.id])
            if (duplicates.length) {
              const [winner, redundant] = mergeOrder(row, duplicates[0])
              // If someone answered both legacy tickets, keep their reply on the surviving one.
              await db.query('DELETE r FROM kb_fact_conflict_answers r JOIN kb_fact_conflict_answers w ON w.conflict_id=? AND w.user_id=r.user_id WHERE r.conflict_id=?', [winner.id, redundant.id])
              await db.query('UPDATE kb_fact_conflict_answers SET conflict_id=? WHERE conflict_id=?', [winner.id, redundant.id])
              await db.query('DELETE FROM kb_fact_conflicts WHERE id=?', [redundant.id])
              keep = winner
            }
          }
          await db.query(`UPDATE kb_fact_conflicts SET ${Object.keys(fields).map(key => `${columns[key]}=?`).join(',')} WHERE id=?`, [...Object.values(fields), keep.id])
        }
        await db.commit()
      } catch (error) { await db.rollback().catch(() => {}); throw error } finally { db.release() }
    },
    /** One transaction: lock the row, keep this person's answer, settle immediately. Entry tags change after it commits. */
    async answer(id, input) {
      const db = await pool.getConnection()
      try {
        await db.beginTransaction()
        const [found] = await db.query('SELECT * FROM kb_fact_conflicts WHERE id=? FOR UPDATE', [id])
        const row = hydrate(found[0]); assertAnswer(row, input)
        const at = now()
        await db.query('INSERT INTO kb_fact_conflict_answers (conflict_id,user_id,user_name,pick,note,statement,from_agent,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE user_name=VALUES(user_name),pick=VALUES(pick),note=VALUES(note),statement=VALUES(statement),from_agent=VALUES(from_agent),updated_at=VALUES(updated_at)',
          [id, input.userId, input.userName, input.pick, input.note || '', input.statement || '', input.fromAgent || null, at, at])
        const result = resolveRow(row, input, at)
        await db.query("UPDATE kb_fact_conflicts SET status='resolved',open_key=NULL,resolution=?,resolution_note=?,resolved_by_id=?,resolved_by_name=?,resolved_from_agent=?,resolved_at=?,updated_at=? WHERE id=?",
          [result.resolution, result.resolutionNote, result.resolvedById, result.resolvedByName, result.resolvedFromAgent, at, at, id])
        await db.commit(); return result
      } catch (error) { await db.rollback().catch(() => {}); throw error } finally { db.release() }
    },
    async markEffects(id, { resultUri, complete = true } = {}) {
      await pool.query('UPDATE kb_fact_conflicts SET result_uri=COALESCE(?,result_uri),effects_at=IF(?,?,effects_at),updated_at=? WHERE id=?', [resultUri || null, complete ? 1 : 0, now(), now(), id])
    },
    // `before` comes from the application's clock, as resolved_at does: the database's own clock may sit in another zone.
    async pendingEffects(before, limit = 100) {
      const [rows] = await pool.query("SELECT * FROM kb_fact_conflicts WHERE status='resolved' AND effects_at IS NULL AND resolved_at<? AND effects_tries<5 ORDER BY resolved_at LIMIT ?", [before, limit])
      return rows.map(hydrate)
    },
    async claimRetry(id, tries) {
      const [result] = await pool.query("UPDATE kb_fact_conflicts SET effects_tries=effects_tries+1 WHERE id=? AND status='resolved' AND effects_at IS NULL AND effects_tries=? AND effects_tries<5", [id, tries])
      return result.affectedRows === 1
    },
    /** Every pair of entries a conflict was already asked about and not withdrawn: the sweep does not ask about those again. */
    async pairs(projectId) {
      const [rows] = await pool.query("SELECT new_uri,existing_uri FROM kb_fact_conflicts WHERE project_id=? AND status IN ('open','resolved')", [projectId])
      return rows.map(row => [row.new_uri, row.existing_uri])
    },
    async stamp(id, patch) {
      const fields = Object.entries(pushPatch(patch))
      if (fields.length) await pool.query(`UPDATE kb_fact_conflicts SET ${fields.map(([key]) => `${columns[key]}=?`).join(',')} WHERE id=?`, [...fields.map(([, value]) => value), id])
    },
    async triedPush(id) { await pool.query('UPDATE kb_fact_conflicts SET push_tries=push_tries+1 WHERE id=?', [id]) },
    // The times compared with come from the application's clock, as created_at does.
    // `projectIds` limits both to some projects (while the push is on trial); an empty list is no project at all.
    async toPush(since, { projectIds, limit = 200 } = {}) {
      if (projectIds && !projectIds.length) return []
      return select(`status='open' AND pushed_at IS NULL AND push_tries<? AND created_at>=?${projectIds ? ' AND project_id IN (?)' : ''} ORDER BY created_at LIMIT ?`, [PUSH_TRIES, since, ...(projectIds ? [projectIds] : []), limit])
    },
    async toNudge(nudgeBefore, escalateBefore, { projectIds, limit = 200 } = {}) {
      if (projectIds && !projectIds.length) return []
      return select(`status='open' AND pushed_at IS NOT NULL AND ((nudged_at IS NULL AND created_at<=?) OR (escalated_at IS NULL AND created_at<=?))${projectIds ? ' AND project_id IN (?)' : ''} ORDER BY created_at LIMIT ?`,
        [nudgeBefore, escalateBefore, ...(projectIds ? [projectIds] : []), limit])
    },
    toClose: (limit = 200) => select(
      "pushed_at IS NOT NULL AND closed_at IS NULL AND (status='withdrawn' OR (status='resolved' AND (effects_at IS NOT NULL OR effects_tries>=5))) ORDER BY updated_at LIMIT ?", [limit]),
  }
}

// `late`: the error to fail with when the time is up, or (for a wait nobody is told about) its words for the log.
const withinTime = async (work, ms, late) => {
  let timer
  try { return await Promise.race([Promise.resolve().then(work), new Promise((_, reject) => { timer = setTimeout(() => reject(typeof late === 'function' ? late() : new Error(late)), ms) })]) }
  finally { clearTimeout(timer) }
}

/**
 * Checks what is written into a project against what the project already says, and keeps the conflicts that come of it.
 * `context` gives the project context (its import and setNoteStatus) when it is first needed: the two are built for each other.
 */
export function createFactConflictService({
  store, pool, viking, llm, mode = 'off', alerts, log = line => console.error(line), trace = line => console.info(line), imports,
  oneHitPerEntry = items => items, notExcluded = { op: 'must_not', field: 'search_tags', conds: ['状态=已过期', '状态=已迁移'] },
  context = () => null, scopeFor, requireWrite, projectsOf = async () => [], groupPeopleOfAll, now = () => new Date(),
  pilotClients = ['演示客户'], track, changed = () => {}, localeOf = async () => null,
} = {}) {
  // Without a model there is nothing to check with, whatever the switch says.
  mode = llm && ['record', 'on'].includes(mode) ? mode : 'off'
  // While the check only records, the demo projects (those filed under a demo client) are where the whole flow is tried
  // for real before it is switched on for everyone: there it decides.
  const modeFor = project => mode === 'record' && pilotClients.includes(project?.client) ? 'on' : mode
  const db = store || (pool ? createFactConflictStore(pool, { now }) : createMemoryFactConflictStore({ now }))
  const recentErrors = new Map()
  /**
   * A line in the log every time; an alert for the same trouble at most once in ten minutes. The alert goes to a channel,
   * not to a person: it is said in the channel's language (alerts.locale, DAZI_ALERT_LANG). `title` is a key of
   * facts.json (facts.alert.*), or words of the caller's own, used as they are; `error` is an error (one of ours is said
   * in that language), words(key, params) of ours, or text. The log keeps the English.
   */
  async function reportFailure(error, title = 'facts.alert.checkFailed', key) {
    const detailIn = locale => isWords(error) ? say(locale, error.key, error.params) : errorMessage(error, locale) || String(error ?? '')
    log('Fact check: ' + detailIn(DEFAULT_LOCALE).replace(/[\r\n]+/g, ' '))
    key ??= detailIn(DEFAULT_LOCALE)
    const time = now().getTime(), before = recentErrors.get(key)
    if (before !== undefined && time - before < 600_000) return
    recentErrors.set(key, time)
    for (const [reason, at] of recentErrors) if (time - at >= 600_000) recentErrors.delete(reason)
    const locale = normalizeLocale(alerts?.locale) ?? DEFAULT_LOCALE
    try { await alerts?.report('fact-check', t(locale, title), detailIn(locale)) } catch {}
  }
  const note = error => log('Fact check (recording only): ' + String(error?.message || error).replace(/[\r\n]+/g, ' '))
  function shouldCheck(scope, input) {
    return mode !== 'off' && scope.project.client !== '个人空间' && !input.media && input.status !== '已过期'
      && [...textOf(input.body)].length >= 20 && isFactClaim(input)
  }
  /** How each entry of a project was filed and by whom, from the import records. A classification made later is its own record and only adds the kind. */
  async function filedEntries(projectId) {
    const filed = new Map()
    for (const row of imports?.results ? await imports.results(projectId) : []) {
      if (!row?.uri) continue
      const uri = plainUri(row.uri), before = filed.get(uri), tags = new Map()
      for (const value of [...(before?.tags ?? []), ...(Array.isArray(row.tags) ? row.tags : [])]) tags.set(String(value).split('=')[0], String(value))
      filed.set(uri, { ...before, ...row, tags: [...tags.values()] })
    }
    return filed
  }
  /** Up to ten entries of the project that may speak of the same thing, best match first, each with the start of its text. */
  async function candidatesFor(scope, input) {
    // Left out of the comparison: the version this write replaces, or the entry itself once it is in (one address or several).
    const root = input.root, replacing = new Set([input.replacingUri].flat().filter(Boolean).map(factEntryUri))
    const found = await viking(scope.config, 'find', { query: input.title.replaceAll('_', ' '), targetUri: root, limit: 30, filter: notExcluded }, { timeoutMs: 30_000 })
    const hits = oneHitPerEntry(resultResources(found).filter(hit => hit?.uri && isProjectUriWithin(hit.uri, root))
      .map(hit => ({ ...hit, uri: plainUri(hit.uri) })).sort((a, b) => (Number(b.score) || 0) - (Number(a.score) || 0)), `${root}/沉淀`)
      .filter(hit => !replacing.has(factEntryUri(hit.uri))).slice(0, 10)
    const filed = await filedEntries(scope.project.id)
    async function candidate(hit, index) {
      const uri = factEntryUri(hit.uri), name = entryName(uri), record = filed.get(uri), tags = record?.tags ?? []
      let excerpt = ''
      // A hit on a folder is its summary and has no text of its own; for those, and when the read fails, the abstract has to do.
      if (hit.isDir !== true && /\.[^/.]+$/.test(hit.uri.split('/').pop())) {
        try { excerpt = clip(await viking(scope.config, 'read', { uri: hit.uri, offset: 0, limit: 1500 }, { timeoutMs: 10_000 }), 1500) } catch {}
      }
      return { no: index + 1, uri, score: Number(hit.score) || 0, title: name.title, kind: tagValue(tags, 'kind') || tagValue(tags, 'type'),
        author: tagValue(tags, '来源人'), authorId: record?.by ?? null, stored: name.date, abstract: String(hit.abstract ?? ''), excerpt, isClaim: isFactClaim({ tags }) }
    }
    const candidates = []
    for (let i = 0; i < hits.length; i += 4) candidates.push(...await Promise.all(hits.slice(i, i + 4).map((hit, n) => candidate(hit, i + n))))
    return candidates
  }
  /**
   * { available: false } when this write is not one to check. Otherwise the conflicts found, with the candidates they point
   * into; `skipped` when the check could not be done, which never holds the write back.
   */
  async function check(scope, input, { quiet = false, patient = false, writerId = scope.principal?.kind === 'user' ? scope.principal.id : undefined } = {}) {
    // A writer waits for the answer, so the model gets 45 seconds and the whole check a minute. Where nobody waits
    // (`patient`: a check made again afterwards, the weekly sweep) it gets the time a slow answer takes.
    // attempt: what one model route may take. Without it the first route could hang for the whole budget, and the
    // fallback routes (memory-capture.mjs) were named in the log but never got any time.
    const allowed = patient ? { model: 120_000, attempt: 45_000, all: 150_000 } : { model: 45_000, attempt: 20_000, all: 60_000 }
    if (!shouldCheck(scope, input)) return { available: false, conflicts: [], candidates: [] }
    // What the model says is put to people, so it is asked in the language of whoever the check is for: the person
    // writing, or, where nobody asked for it (the weekly sweep), the entry's author; otherwise the default.
    const locale = scope.principal?.kind === 'user' ? readerLocale(scope.principal) : (await Promise.resolve(localeOf(writerId)).catch(() => null)) ?? DEFAULT_LOCALE
    const started = now().getTime()
    // One line a check, for whoever is later asked why a write was sent back, or was not: who, where, how many entries
    // it was compared with, what came of it and how long it took. Never the text, the title or what the model said.
    const traced = result => {
      try {
        trace(JSON.stringify({ event: 'fact-check', projectId: scope.project.id, mode: modeFor(scope.project), model: llm.model, by: scope.principal?.kind === 'user' ? scope.principal.id : `system:${scope.principal?.name ?? ''}`,
          candidates: result.candidates.length, conflicts: result.conflicts.length, ...(result.skipped ? { skipped: result.why } : {}), ms: now().getTime() - started }))
      } catch { /* a log line never fails a check */ }
      const { why: _why, ...answer } = result
      return answer
    }
    try {
      return traced(await withinTime(async () => {
        const candidates = await candidatesFor(scope, input)
        if (!candidates.length) return { available: true, skipped: false, conflicts: [], candidates }
        const output = await llm.distill(factCheckPrompt(locale), factCheckInput(input, candidates), { timeoutMs: allowed.model, retries: 0 })
        const conflicts = conflictPointsOf(output, candidates, { writerId, locale })
        if (conflicts === null) throw appError('FACT_CHECK_BAD_ANSWER', 502)
        return { available: true, skipped: false, conflicts, candidates, replaced: replacedPointsOf(output, candidates, input.body) }
      }, allowed.all, () => appError('FACT_CHECK_TIMEOUT', 504, { seconds: allowed.all / 1000 })))
    } catch (error) {
      await (quiet ? note(error) : reportFailure(error))
      return traced({ available: true, skipped: true, conflicts: [], candidates: [], why: String(error?.message ?? error).slice(0, 200) })
    }
  }
  /** What a write that is sent back carries: the points to put to the person, and the entries involved in the shape older clients read. */
  function rejection({ conflicts, candidates }) {
    const involved = [...new Set(conflicts.map(point => point.existingNo))].map(no => candidates.find(item => item.no === no))
    return { conflicts: conflicts.map(({ existingNo: _existingNo, reason: _reason, ...point }) => point),
      candidates: involved.map(item => ({ uri: item.uri, score: item.score, abstract: item.abstract })) }
  }
  const mineFor = (row, principal) => principal?.kind !== 'user' ? null : principal.id === row.newAuthorId ? 'new'
    : principal.id === row.existingAuthorId ? 'existing' : principal.role === 'owner' ? 'owner' : null
  const canSee = (row, principal) => Boolean(mineFor(row, principal)) && (row.status !== 'shadow' || principal.role === 'owner')
  const show = async (row, principal, name, { reachable = true } = {}) => {
    const mine = mineFor(row, principal), canAnswer = reachable && row.status === 'open' && Boolean(mine)
    return { ...publicConflict(row, await db.getAnswers(row.id), name, mine, readerLocale(principal)), canAnswer,
      // A correction is written into the project as a new entry, which someone who only reads the project may not do.
      picks: canAnswer ? ['new', 'existing', ...(principal.role === 'viewer' ? [] : ['other']), 'not_conflict'] : [],
      ...(row.pushGroupId ? { group: { id: row.pushGroupId, messageId: row.pushMessageId } } : {}) }
  }
  /**
   * One conflict per point, once the entry is in (`uri`). The write is already done by then, so this never throws:
   * null says the conflicts could not be kept.
   */
  async function record(scope, { conflicts, candidates }, input, uri, status, { quiet = false } = {}) {
    try {
      const me = scope.principal, rows = []
      for (const point of conflicts) {
        const old = candidates.find(item => item.no === point.existingNo)
        const row = await db.create({ projectId: scope.project.id, status, source: 'write', question: point.question, object: point.object,
          newUri: factEntryUri(uri), newTitle: clip(input.title, 255), newQuote: point.newQuote, newTime: point.newTime,
          newAuthorId: me?.kind === 'user' ? me.id : null, newAuthorName: clip(me?.name || input.author, 128),
          existingUri: old.uri, existingTitle: clip(old.title, 255), existingQuote: point.existing.quote, existingTime: point.existing.time, existingStored: old.stored,
          existingAuthorId: old.authorId, existingAuthorName: clip(old.author, 128), existingIsClaim: old.isClaim, model: clip(llm.model, 64), reason: point.reason })
        rows.push(await show(row, me, scope.project.name))
      }
      if (status === 'open' && rows.length) changed()
      return rows
    } catch (error) { await (quiet ? note(error) : reportFailure(error, 'facts.alert.notRecorded')); return null }
  }
  /**
   * Old statements the new entry replaces are marked as such straight away, the way a settled conflict marks them: a
   * search shows which sentence no longer holds and where the new one is. The old entry itself is not changed.
   */
  async function recordReplaced(scope, { replaced = [], candidates }, input, uri) {
    try {
      const me = scope.principal, at = now()
      for (const point of replaced) {
        const old = candidates.find(item => item.no === point.existingNo)
        await db.create({ projectId: scope.project.id, status: 'resolved', source: 'update', question: `${point.object}：说法已更新`, object: point.object,
          newUri: factEntryUri(uri), newTitle: clip(input.title, 255), newQuote: point.newQuote, newTime: point.newTime, newAuthorId: me?.kind === 'user' ? me.id : null, newAuthorName: clip(me?.name || input.author, 128),
          existingUri: old.uri, existingTitle: clip(old.title, 255), existingQuote: point.existingQuote, existingTime: '', existingStored: old.stored, existingAuthorId: old.authorId, existingAuthorName: clip(old.author, 128), existingIsClaim: old.isClaim,
          model: clip(llm.model, 64), reason: point.reason, resolution: 'new', resolutionNote: '新说法写明了变化，系统自动标记', resolvedById: 'system', resolvedByName: '系统', resolvedAt: at, effectsAt: at })
      }
    } catch (error) { note(error) }
  }
  /**
   * While only recording, the check runs once the entry is in (`uri`) and no writer waits for it: what it finds is kept
   * as shadow conflicts. The entry is in the project by then, so it is left out of what it is compared with.
   * A check nobody waits for and that changes nothing for anyone is no reason to alert when it fails: it leaves a log line.
   */
  const inFlight = new Set()
  const background = (work, failed) => {
    const running = work().catch(failed)
    inFlight.add(running); void running.finally(() => inFlight.delete(running))
    track?.(running)
  }
  const shadowCheck = async (scope, input, uri, before) => {
    const checked = await check(scope, { ...input, replacingUri: [uri, before] }, { quiet: true })
    if (checked.conflicts.length) await record(scope, checked, input, uri, 'shadow', { quiet: true })
  }
  function shadow(scope, input, uri) { background(() => shadowCheck(scope, input, uri), note) }
  const squash = text => String(text ?? '').replace(/\s+/g, '')
  /**
   * Whether the entry at `uri` still holds the text that was checked. A check nobody waits for takes a while; if the
   * entry was deleted or rewritten meanwhile, what was found is about a text that is no longer there, and the
   * rewrite has had its own check. (The same test a write uses to tell that its text arrived.)
   */
  async function stillSays(scope, uri, body) {
    try {
      const want = squash(body), got = squash((await context().noteContent(scope, uri)).content)
      return got.length >= want.length * 0.9 && got.includes(want.slice(-40))
    } catch { return false }
  }
  /**
   * The check could not be made while the write waited (the model took too long, the search was away), so the entry
   * went in unchecked. Here it is checked once more with more time and nobody waiting. What that finds is handled as
   * for a write that insisted: the entry is marked 待确认 (unless its writer gave it a state) and the conflicts are
   * opened, which puts them to the project's group. If this fails too it leaves a log line; the weekly sweep reads
   * the entry in its turn. `settled` is the store finishing its work on the entry: a state set before then would be lost.
   * Only a write that the check decides gets here; one that is only recorded has its check afterwards anyway.
   */
  function recheck(scope, input, uri, { keepStatus = false, settled } = {}) {
    background(async () => {
      const end = settled ? await withinTime(() => settled, 5 * 60_000, 'the store is still at work').catch(() => null) : null
      // The entry did not get in after all: there is nothing to check.
      if (end?.error) return
      const at = end?.uri || uri
      const checked = await check(scope, { ...input, replacingUri: [at, uri] }, { quiet: true, patient: true })
      if (!checked.conflicts.length || !await stillSays(scope, at, input.body)) return
      if (!keepStatus) await context().setNoteStatus(scope, at, '待确认')
      await record(scope, checked, input, at, 'open', { quiet: true })
    }, note)
  }
  /**
   * An entry was rewritten in place (someone edited it in the panel), perhaps under a new title and so at a new address.
   * What was asked about its old text no longer stands: the conflicts it opened are withdrawn, and the new text is
   * checked the way a write that insists is, so the save itself is never held back. If it still contradicts it is asked
   * about again; if it no longer does and it was waiting on those conflicts, it is valid again. Conflicts in which it is
   * the earlier statement follow it to its new address. Nobody waits for any of this.
   */
  function revised(scope, { from, uri, title, body, tags, root, settled }) {
    if (mode === 'off') return
    background(async () => {
      const projectId = scope.project.id, was = factEntryUri(from), at = factEntryUri(uri), state = tagValue(tags, '状态')
      if (was !== at) await db.moveExisting(projectId, was, at, clip(title, 255))
      const asked = (await db.aboutEntry(projectId, was)).some(row => row.status === 'open')
      await db.withdraw(projectId, was)
      // What is settled or withdrawn by now follows it too, so taking it back later finds what those quoted of it.
      if (was !== at) await db.readdress?.(projectId, was, at)
      // A save answers while the store is still at work on the text, and the store ends that work by putting the tags of
      // the save back: a state set before then would be lost. Five minutes is longer than it takes; after that, go on.
      if (settled) await withinTime(() => settled, 5 * 60_000, 'the store is still at work').catch(() => {})
      const input = { title, body, type: tagValue(tags, 'type'), kind: tagValue(tags, 'kind'), author: tagValue(tags, '来源人'), status: state, root,
        stored: new Date(now().getTime() + 8 * 60 * 60_000).toISOString().slice(0, 10) }
      // The search may still know the entry under the address it just left: neither is something to compare it with.
      if (modeFor(scope.project) === 'record') return shadowCheck(scope, input, at, was)
      const checked = await check(scope, { ...input, replacingUri: [at, was] }, { patient: true })
      // Edited again, or deleted, while this was being checked: the later edit is checked in its own turn.
      if (!await stillSays(scope, at, body)) return
      if (checked.conflicts.length) {
        await context().setNoteStatus(scope, at, '待确认')
        await record(scope, checked, input, at, 'open')
      } else if (asked && !checked.skipped && state === '待确认') await context().setNoteStatus(scope, at, '有效')
    }, error => reportFailure(error, 'facts.alert.revisedNotChecked'))
  }
  async function readGroupPeople(projects) {
    if (!projects.length) return null
    // Keep the project-based audience when the group roster is unavailable.
    try { return await groupPeopleOfAll?.(projects) } catch { return null }
  }
  function isListed(row, me, rosters) {
    const people = rosters?.get(row.projectId)
    if (!people || row.status === 'shadow') return true
    const audience = conflictAudience(row, people)
    return audience.fallback || audience.listed.has(me.id)
  }
  async function detail(scope, row) {
    const rosters = row.status === 'shadow' ? null : await readGroupPeople([scope.project])
    const conflict = await show(row, scope.principal, scope.project.name)
    return { conflict: { ...conflict, listed: isListed(row, scope.principal, rosters) } }
  }
  async function list(scope, { status = 'open', here = false } = {}) {
    if (mode === 'off') return { available: false, conflicts: [] }
    if (!['open', 'all', 'shadow'].includes(status)) throw refused('facts.invalid.status')
    const me = scope.principal
    if (me?.kind !== 'user') return { available: true, mode: modeFor(scope.project), conflicts: [] }
    // Shadow rows are looked at one project at a time, by its owner.
    const local = here || status === 'shadow'
    const projects = local ? [{ project: scope.project, role: me.role }] : await projectsOf(me)
    const ownerProjectIds = projects.filter(p => p.role === 'owner').map(p => p.project.id)
    const rows = await db.listFor({ userId: me.id, ownerProjectIds, projectId: local ? scope.project.id : null, status })
    const conflicts = []
    const heldById = new Map(projects.map(p => [p.project.id, p]))
    const ids = new Set(rows.filter(row => row.status !== 'shadow').map(row => row.projectId))
    const rosters = await readGroupPeople([...ids].filter(id => heldById.has(id)).map(id => heldById.get(id).project))
    for (const row of rows) {
      if (!isListed(row, me, rosters)) continue
      // Someone who has since left the project still sees what was asked of them, and can no longer answer it.
      const held = heldById.get(row.projectId)
      const item = await show(row, { ...me, role: held?.role ?? 'viewer' }, held?.project.name, { reachable: Boolean(held) })
      conflicts.push({ ...item, listed: true })
    }
    return { available: true, mode: modeFor(scope.project), conflicts }
  }
  /** Whatever the reason someone may not see a conflict (not theirs, another project, a shadow row), the answer is the same 404. */
  async function visible(scope, id) {
    const row = await db.get(id)
    if (!row || row.projectId !== scope.project.id || !canSee(row, scope.principal)) throw notFound()
    return row
  }
  async function get(scope, id) {
    return detail(scope, await visible(scope, id))
  }
  async function reapply(scope, id) {
    if (scope.principal?.role !== 'owner') throw appError('FACT_REPLAY_MISSING', 404)
    const row = await visible(scope, id)
    if (row.status !== 'resolved') throw appError('FACT_REPLAY_OPEN', 409)
    const restored = []
    const from = '已过期'
    const restore = async (uri, to) => {
      const result = await context().setNoteStatus(scope, uri, to, { onlyIf: from })
      if (!result.gone && !result.skipped) restored.push({ uri: result.uri, from, to })
    }
    if (['new', 'other'].includes(row.resolution)) await restore(row.existingUri, '有效')
    if (['existing', 'other'].includes(row.resolution)) await restore(row.newUri, '待确认')
    return { id: row.id, restored }
  }
  /**
   * After a conflict is settled, release the new entry if eligible or write the correction. The conflict is already `resolved` in the database, so a
   * run that fails is retried (retryEffects); run twice it ends the same. `locale`: the language of whoever settled it,
   * for the correction written into the project (an entry, like anything a person writes, keeps its words).
   */
  async function applyEffects(row, locale = DEFAULT_LOCALE) {
    try {
      const resolvedScope = () => scopeFor(row.projectId, { kind: 'user', id: row.resolvedById, name: row.resolvedByName, role: 'member' })
      // The new entry goes back to 有效 only when nothing else holds it: no other open conflict, and none already settled against it.
      const fresh = row.newIsClaim === undefined || Boolean(row.newIsClaim)
      const release = async () => {
        if (!fresh) return
        const scope = await resolvedScope()
        const others = (await db.aboutEntry(row.projectId, row.newUri)).filter(other => other.id !== row.id)
        if (!others.some(other => other.status === 'open' || (other.status === 'resolved' && ['existing', 'other'].includes(other.resolution)))) {
          await context().setNoteStatus(scope, row.newUri, '有效')
        }
      }
      if (row.resolution === 'new' || row.resolution === 'not_conflict') await release()
      else if (row.resolution === 'other') {
        const service = context(), scope = await resolvedScope()
        if (!row.resultUri) {
          const statement = textOf(row.resolutionNote)
          if (!statement) throw appError('FACT_CORRECTION_MISSING', 500)
          // The request id makes a second run find the first entry instead of writing another; this write is not checked again.
          const saved = await service.import(scope, {
            title: clip(statement.replace(UNSAFE_IN_TITLE, ' ').trim(), 30) || t(locale, 'facts.correction.title'),
            content: t(locale, 'facts.correction.content', { statement, id: row.id, newUri: row.newUri, existingUri: row.existingUri }),
            type: '决策', kind: '决策', author: resolutionAuthor(row, locale, clip(row.resolvedByName, row.resolvedFromAgent ? 32 : 40)), requestId: `conflict-${row.id}`, confirmConflicts: true,
          }, undefined, { skipFactCheck: true })
          await db.markEffects(row.id, { resultUri: saved.uri, complete: false })
        }
      }
      await db.markEffects(row.id)
    } catch (error) {
      const last = row.effectsTries >= 5
      await reportFailure(words('facts.alert.conflict', { id: row.id, detail: wordsOf(error) }), last ? 'facts.alert.effectsExhausted' : 'facts.alert.effectsRetry', `${row.id}:${last ? 'exhausted' : 'effects'}`)
    }
  }
  async function answer(scope, id, input = {}) {
    const me = scope.principal, isOwner = me?.role === 'owner', row = await visible(scope, id)
    assertAnswer(row, { projectId: scope.project.id, userId: me.id, isOwner })
    if (!['new', 'existing', 'other', 'not_conflict'].includes(input.pick)) throw refused()
    for (const [key, limit] of [['note', 1000], ['statement', 500], ['fromAgent', 32]]) {
      if (input[key] !== undefined && (typeof input[key] !== 'string' || [...input[key]].length > limit)) throw refused('facts.invalid.text', { field: key, max: limit })
    }
    if (input.pick === 'other') {
      if (!textOf(input.statement)) throw refused('facts.invalid.statement')
      // A correction is written into the project as a new entry, which someone who only reads the project may not do.
      if (me.role === 'viewer') throw appError('FACT_CONFLICT_FORBIDDEN', 403)
      await requireWrite?.(scope)
    }
    if (input.pick === 'not_conflict' && !textOf(input.note)) throw refused('facts.invalid.note')
    const result = await db.answer(id, { projectId: scope.project.id, userId: me.id, userName: me.name, isOwner,
      pick: input.pick, note: textOf(input.note), statement: textOf(input.statement), fromAgent: input.fromAgent || null })
    await applyEffects(result, readerLocale(me)); changed()
    return detail(scope, await db.get(id))
  }
  /** Settled conflicts whose entries were not marked (the process stopped, the store was away): tried again, five times at most. */
  async function retryEffects() {
    for (const row of await db.pendingEffects(new Date(now().getTime() - 60_000))) {
      // Nobody asks for this: the correction is written in the language of whoever settled the conflict.
      if (await db.claimRetry(row.id, row.effectsTries)) await applyEffects({ ...row, effectsTries: row.effectsTries + 1 }, (await Promise.resolve(localeOf(row.resolvedById)).catch(() => null)) ?? DEFAULT_LOCALE)
    }
  }
  /** For one project: a lookup from an address (an entry, or a file in it) to the open conflict it is part of, either side. */
  async function disputes(projectId) {
    const byEntry = new Map()
    for (const row of await db.listOpen(projectId)) {
      for (const side of ['new', 'existing']) if (!byEntry.has(row[`${side}Uri`])) byEntry.set(row[`${side}Uri`], { id: row.id, question: row.question, side })
    }
    return uri => byEntry.get(factEntryUri(uri))
  }
  async function superseded(projectId) {
    const byEntry = new Map()
    const add = (uri, quote, by, { id, resolvedAt: at }) => {
      const key = factEntryUri(uri)
      if (!byEntry.has(key)) byEntry.set(key, [])
      byEntry.get(key).push({ id, quote, by, at })
    }
    for (const row of await db.listResolved(projectId)) {
      if (row.resolution === 'new') {
        add(row.existingUri, row.existingQuote, { uri: row.newUri, title: row.newTitle }, row)
      } else if (row.resolution === 'existing') {
        add(row.newUri, row.newQuote, { uri: row.existingUri, title: row.existingTitle }, row)
      } else if (row.resolution === 'other' && row.resultUri) {
        const by = { uri: row.resultUri, title: entryName(factEntryUri(row.resultUri)).title }
        add(row.newUri, row.newQuote, by, row)
        add(row.existingUri, row.existingQuote, by, row)
      }
    }
    return uri => byEntry.get(factEntryUri(uri))
  }
  /**
   * The same three for someone who comes without a project in hand (the panel): the conflict says which project it is,
   * and the person's place in that project is looked up. No place there, no conflict: the same 404 as any other reason.
   */
  async function scopeOfConflict(me, id) {
    const row = me?.kind === 'user' ? await db.get(id) : null
    const held = row && (await projectsOf(me)).find(p => p.project.id === row.projectId)
    if (!held) throw notFound()
    return scopeFor(row.projectId, { ...me, role: held.role })
  }
  const person = {
    list: (me, query) => list({ principal: me }, { ...query, here: false }),
    get: async (me, id) => get(await scopeOfConflict(me, id), id),
    answer: async (me, id, input) => answer(await scopeOfConflict(me, id), id, input),
  }
  /**
   * A conflict the weekly sweep found between two entries that are both already in the project. Whichever was stored
   * later stands as the new one. Neither is marked 待确认: both have been the project's word for a while.
   */
  async function recordScan(scope, pair) {
    const row = await db.create({ projectId: scope.project.id, status: 'open', source: 'scan', model: clip(llm.model, 64), ...pair })
    changed()
    return row
  }
  return { mode, modeFor, available: mode !== 'off', check, rejection, record, recordReplaced, recordScan, filedEntries, shadow, recheck, revised, idle: () => Promise.all([...inFlight]), reportFailure, disputes, superseded, list, get, answer, reapply, person, retryEffects,
    moved: (scope, { from, uri, title }) => db.moved(scope.project.id, factEntryUri(from), factEntryUri(uri), clip(title, 255)),
    withdraw: (scope, uri) => db.withdraw(scope.project.id, factEntryUri(uri)),
    forget: (scope, uri) => db.forget(scope.project.id, factEntryUri(uri)), store: db }
}
