// Files sent with a message become findable afterwards: each is filed as an entry of the sender's own space (its
// text, or for a picture or a recording what the message said about it) and that entry is shared with whoever got the
// message. Nothing here runs while a message is being sent. Messages are read back from their table a little later,
// on the one instance that does background work, one file at a time; the original stays where it was, with the message.
//
// This was tried once inside the send (2026-11-16) and withdrawn the same day: a 10 MB web page turned to text in the
// server's own heap took the server down. So a file is turned to text in a worker thread with a heap of its own and a
// time limit, files over a size are filed by name and note only, and what cannot be done is written on the file's row
// instead of being tried for ever.
import { Worker } from 'node:worker_threads'
import { extname } from 'node:path'
import { randomBytes } from 'node:crypto'
import { DEFAULT_LOCALE, appError, errorMessage, localeForUser, t } from './i18n/index.mjs'

export const MESSAGE_FILE_INDEX_SETTING = 'messageFileIndex'
const DOCUMENTS = ['.pdf', '.docx', '.pptx', '.xlsx', '.csv', '.txt', '.md', '.json', '.html', '.htm']
const MEDIA = ['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.flac', '.opus', '.mp4', '.mov', '.mkv', '.webm', '.avi', '.png', '.jpg', '.jpeg', '.gif', '.webp']
const DAY = 24 * 60 * 60_000
// A file being dealt with is its dealer's for this long. Filing waits for the store (half an hour at most) after up to
// three minutes of turning the file to text; past this another instance may take the file over.
export const MESSAGE_FILE_LEASE_MS = 45 * 60_000
// Each look at the messages goes back this far behind where the last one ended: a message written with a time just
// before that point (another instance's clock, a slow insert) is still seen. Noting a file twice changes nothing.
const OVERLAP_MS = 10_000
// What a title may not hold: slashes, control characters and the two Unicode line separators (written by code point).
const UNSAFE_IN_TITLE = new RegExp('[/\\\\\\x00-\\x1f\\x7f-\\x9f' + String.fromCharCode(0x2028, 0x2029) + ']', 'g')
const text = value => typeof value === 'string' ? value : ''
const time = value => new Date(value).getTime()
const parseJson = (value, fallback) => { if (Array.isArray(value)) return value; try { const parsed = JSON.parse(value ?? ''); return Array.isArray(parsed) ? parsed : fallback } catch { return fallback } }
const sizeText = bytes => bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`
// An entry's text may be 2 MB at most; a longer one is cut where the limit falls, never in the middle of a character.
const CONTENT_MAX_BYTES = 1_900_000
// A cut in the middle of a character leaves the replacement character at the end (written by code point).
const BROKEN_TAIL = new RegExp(String.fromCharCode(0xFFFD) + '+$')
const clip = (value, locale) => {
  if (Buffer.byteLength(value, 'utf8') <= CONTENT_MAX_BYTES) return value
  return `${Buffer.from(value, 'utf8').subarray(0, CONTENT_MAX_BYTES).toString('utf8').replace(BROKEN_TAIL, '')}\n\n${t(locale, 'messages.fileIndex.clipped')}`
}
// Why something failed, in `locale` where the error has words of its own (appError), otherwise as it was said.
const reasonOf = (error, locale) => error?.i18nKey ? errorMessage(error, locale) : String(error?.message ?? error)
// Names in a row, the language's way (、 in Chinese, commas in English).
const joined = (locale, items) => items.join(t(locale, 'messages.join.list'))

/** 'on' or 'off'. Left unset it is on in the test environment only: production gets it when someone says so in app_settings. */
export function messageFileIndexMode(setting, runtime) {
  const value = text(setting).trim().toLowerCase()
  if (value === 'on' || value === 'off') return value
  return runtime === 'test' ? 'on' : 'off'
}

export async function migrateMessageFileIndex(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_message_file_index (
    file_id CHAR(32) NOT NULL PRIMARY KEY, sender_id VARCHAR(128) NOT NULL, sender_name VARCHAR(128) NOT NULL,
    note TEXT NULL, sent_at DATETIME(3) NOT NULL, last_at DATETIME(3) NOT NULL, state VARCHAR(12) NOT NULL, claim CHAR(16) NULL,
    uri VARCHAR(1024) NULL, error VARCHAR(500) NULL, tries INT NOT NULL DEFAULT 0, next_at DATETIME(3) NOT NULL,
    wanted_json MEDIUMTEXT NOT NULL, shared_json MEDIUMTEXT NOT NULL, created_at DATETIME(3) NOT NULL, updated_at DATETIME(3) NOT NULL,
    INDEX idx_kb_message_file_index_state (state, next_at), INDEX idx_kb_message_file_index_last (last_at)) CHARACTER SET utf8mb4`)
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_message_file_cursor (
    name VARCHAR(32) NOT NULL PRIMARY KEY, at DATETIME(3) NOT NULL, after_id VARCHAR(64) NOT NULL DEFAULT '') CHARACTER SET utf8mb4`)
  // The messages are read by time, which their tables had no index for. Two instances may start together; the second
  // finds the index there. A database without one of the tables (groups switched off, a test of this module alone) has
  // nothing to index there.
  for (const [table, name, column] of [['kb_messages', 'idx_kb_messages_created', 'created_at'], ['kb_messages', 'idx_kb_messages_outcome', 'outcome_at'], ['kb_group_messages', 'idx_kb_group_messages_created', 'created_at'],
    // On a table of this module made before the column was indexed.
    ['kb_message_file_index', 'idx_kb_message_file_index_last', 'last_at']]) {
    try { await pool.query(`ALTER TABLE ${table} ADD INDEX ${name} (${column})`) } catch (error) {
      if (!['ER_DUP_KEYNAME', 'ER_NO_SUCH_TABLE', 'ER_KEY_COLUMN_DOES_NOT_EXITS'].includes(error?.code)) throw error
    }
  }
}

// One row per file. `wanted` are the people the file was sent to, `shared` those of them the entry has been shared with.
// States: pending (something left to do), running (someone is at it, see `claim`), done, skipped (could not be done
// for now: the original or the sender's space was not there), failed (tried too often), unsupported (no text can ever
// be made of this kind of file).
//
// What a message does to a row it names: its people are added. A row that is done and has someone new is due again,
// to be shared only. A row that was skipped or failed is due again when a LATER message carries the file (the same
// messages are read more than once, which must not start it over each time). An unsupported file stays as it is.
const merged = (row, { people = [], note, sentAt }) => {
  const wanted = [...row.wanted]
  for (const person of people) if (person?.id && !wanted.some(p => p.id === String(person.id))) wanted.push({ id: String(person.id), name: text(person.name) })
  const more = wanted.length > row.wanted.length, later = time(sentAt) > time(row.lastAt)
  // Someone new on the row means a message not seen before, whatever its time says (two may share a millisecond).
  const reopened = (row.state === 'done' && more) || (['skipped', 'failed'].includes(row.state) && (later || more))
  return { ...row, wanted, note: row.note || text(note).slice(0, 2000), lastAt: later ? new Date(sentAt) : row.lastAt,
    ...(reopened ? { state: 'pending', tries: 0, error: null } : {}), reopened }
}
// How dealing with a file ends. If someone was added while it was being dealt with, it is not over yet, however this
// round went: it is due again at once and its tries start anew, as they would had that person's message come a moment
// later. (A kind of file no text can be made of stays as it is.)
const ended = (row, patch, wantedThen) => ['done', 'failed', 'skipped'].includes(patch.state) && JSON.stringify(row.wanted) !== JSON.stringify(wantedThen)
  ? { ...patch, state: 'pending', tries: 0, reopened: true } : patch

export function createMemoryMessageFileIndexStore({ now = () => Date.now() } = {}) {
  const rows = new Map(), cursors = new Map()
  const mine = (fileId, claim) => { const row = rows.get(fileId); return row && row.state === 'running' && row.claim === claim ? row : null }
  return {
    rows,
    async want({ fileId, sender, note, sentAt, people }) {
      const row = rows.get(fileId) ?? { fileId, senderId: String(sender.id), senderName: text(sender.name), note: '', sentAt: new Date(sentAt), lastAt: new Date(sentAt), state: 'pending', claim: null, uri: null, error: null,
        tries: 0, nextAt: new Date(now()), wanted: [], shared: [], updatedAt: new Date(now()) }
      const { reopened, ...next } = merged(row, { people, note, sentAt })
      rows.set(fileId, { ...next, ...(reopened ? { nextAt: new Date(now()) } : {}) })
    },
    /**
     * The file that is due whose message is the most recent, taken for whoever asks: nobody else gets it until it is
     * ended or its time runs out. What was just sent comes before what is being caught up on from the weeks before;
     * oldest: the other end instead, so that what is old is reached even while new files keep coming.
     */
    async next({ oldest = false } = {}) {
      const due = [...rows.values()].filter(row => (row.state === 'pending' && time(row.nextAt) <= now()) || (row.state === 'running' && now() - time(row.updatedAt) > MESSAGE_FILE_LEASE_MS))
        .sort((a, b) => oldest ? time(a.lastAt) - time(b.lastAt) : time(b.lastAt) - time(a.lastAt))[0]
      if (!due) return null
      Object.assign(due, { state: 'running', claim: randomBytes(8).toString('hex'), updatedAt: new Date(now()) })
      return structuredClone(due)
    },
    /** What has been got so far (the entry's address, who it is shared with), by the one who holds the file. */
    async save(fileId, claim, patch) { const row = mine(fileId, claim); if (row) Object.assign(row, patch, { updatedAt: new Date(now()) }); return Boolean(row) },
    async finish(fileId, claim, patch, wantedThen) {
      const row = mine(fileId, claim)
      if (!row) return false
      const { reopened, ...last } = ended(row, patch, wantedThen)
      Object.assign(row, last, { claim: null, updatedAt: new Date(now()), ...(reopened ? { nextAt: new Date(now()) } : {}) })
      return true
    },
    async cursor(name) { return cursors.get(name) ?? null },
    async setCursor(name, at, id = '') {
      const before = cursors.get(name)
      if (before && time(at) < time(before.at)) return
      cursors.set(name, { at: new Date(at), id: String(id) })
    },
  }
}

export function createMessageFileIndexStore(pool) {
  const shape = r => ({ fileId: r.file_id, senderId: r.sender_id, senderName: r.sender_name, note: r.note ?? '', sentAt: r.sent_at, lastAt: r.last_at, state: r.state, claim: r.claim, uri: r.uri, error: r.error,
    tries: Number(r.tries), nextAt: r.next_at, wanted: parseJson(r.wanted_json, []), shared: parseJson(r.shared_json, []), updatedAt: r.updated_at })
  const columns = { state: 'state', uri: 'uri', error: 'error', tries: 'tries', nextAt: 'next_at' }
  const assignments = patch => {
    const sets = [], values = []
    for (const [key, column] of Object.entries(columns)) if (key in patch) { sets.push(`${column}=?`); values.push(key === 'error' && patch.error ? String(patch.error).slice(0, 500) : patch[key]) }
    if ('shared' in patch) { sets.push('shared_json=?'); values.push(JSON.stringify(patch.shared)) }
    return { sets, values }
  }
  // Reads the row with a lock on it and writes back what `change` makes of it, in one transaction. A deadlock is
  // possible in principle and tried again.
  const locked = async (fileId, change) => {
    for (let attempt = 1; ; attempt += 1) {
      const connection = await pool.getConnection()
      try {
        await connection.beginTransaction()
        const [found] = await connection.query('SELECT * FROM kb_message_file_index WHERE file_id=? FOR UPDATE', [fileId])
        const result = found[0] ? await change(connection, shape(found[0])) : false
        await connection.commit()
        return result
      } catch (error) {
        await connection.rollback().catch(() => {})
        if (error?.code !== 'ER_LOCK_DEADLOCK' || attempt >= 3) throw error
      } finally { connection.release() }
    }
  }
  return {
    // The row is made first, on its own: made inside the transaction that then locks it, two messages carrying one
    // file deadlocked each other. After that it is read and written back with the row locked, so the people of both
    // messages end up on it.
    async want({ fileId, sender, note, sentAt, people }) {
      const at = new Date()
      await pool.query('INSERT IGNORE INTO kb_message_file_index (file_id,sender_id,sender_name,note,sent_at,last_at,state,tries,next_at,wanted_json,shared_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
        [fileId, String(sender.id), text(sender.name).slice(0, 128), '', new Date(sentAt), new Date(sentAt), 'pending', 0, at, '[]', '[]', at, at])
      await locked(fileId, async (connection, row) => {
        const next = merged(row, { people, note, sentAt })
        // updated_at is left alone here: it says when whoever holds the file last had it, which adding a person is not.
        await connection.query(`UPDATE kb_message_file_index SET note=?, last_at=?, wanted_json=?${next.reopened ? ', state=?, tries=?, error=?, next_at=?' : ''} WHERE file_id=?`,
          [next.note, new Date(next.lastAt), JSON.stringify(next.wanted), ...(next.reopened ? ['pending', 0, null, at] : []), fileId])
      })
    },
    /**
     * The file that is due whose message is the most recent, taken for whoever asks: nobody else gets it until it is
     * ended or its time runs out. What was just sent comes before what is being caught up on from the weeks before;
     * oldest: the other end instead, so that what is old is reached even while new files keep coming.
     */
    async next({ oldest = false } = {}) {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const at = new Date()
        const [rows] = await pool.query(`SELECT * FROM kb_message_file_index WHERE (state='pending' AND next_at<=?) OR (state='running' AND updated_at<?) ORDER BY last_at ${oldest ? 'ASC' : 'DESC'} LIMIT 1`,
          [at, new Date(at.getTime() - MESSAGE_FILE_LEASE_MS)])
        if (!rows[0]) return null
        const claim = randomBytes(8).toString('hex')
        // Taken only if it is still as it was read: of two instances asking at once one gets it, the other looks again.
        const [taken] = await pool.query('UPDATE kb_message_file_index SET state=?, claim=?, updated_at=? WHERE file_id=? AND state=? AND updated_at=? AND (claim <=> ?)',
          ['running', claim, at, rows[0].file_id, rows[0].state, rows[0].updated_at, rows[0].claim])
        if (taken.affectedRows) return { ...shape(rows[0]), state: 'running', claim }
      }
      return null
    },
    /** What has been got so far (the entry's address, who it is shared with), by the one who holds the file. */
    async save(fileId, claim, patch) {
      const { sets, values } = assignments(patch)
      const [saved] = await pool.query(`UPDATE kb_message_file_index SET ${[...sets, 'updated_at=?'].join(', ')} WHERE file_id=? AND state='running' AND claim=?`, [...values, new Date(), fileId, claim])
      return saved.affectedRows > 0
    },
    async finish(fileId, claim, patch, wantedThen) {
      return locked(fileId, async (connection, row) => {
        if (row.state !== 'running' || row.claim !== claim) return false
        const { reopened, ...last } = ended(row, patch, wantedThen)
        const { sets, values } = assignments({ ...last, ...(reopened ? { nextAt: new Date() } : {}) })
        await connection.query(`UPDATE kb_message_file_index SET ${[...sets, 'claim=NULL', 'updated_at=?'].join(', ')} WHERE file_id=?`, [...values, new Date(), fileId])
        return true
      })
    },
    /** Where the look at one kind of message got to: a time, and the id of the last message read when it stopped part-way. */
    async cursor(name) {
      const [rows] = await pool.query('SELECT at, after_id FROM kb_message_file_cursor WHERE name=?', [name])
      return rows[0] ? { at: rows[0].at, id: rows[0].after_id } : null
    },
    // Only ever forward. (after_id is set first: it is decided by the time the row still holds.)
    async setCursor(name, at, id = '') {
      await pool.query('INSERT INTO kb_message_file_cursor (name, at, after_id) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE after_id=IF(VALUES(at) >= at, VALUES(after_id), after_id), at=GREATEST(at, VALUES(at))',
        [name, new Date(at), String(id)])
    },
  }
}

/**
 * The messages that carry files, read from kb_messages: a message's own files (sender to recipient) and the files of
 * the answer to a task (the one who answered to the one who asked). A page starts after a given time and message id,
 * in the order of both, so messages written in the same millisecond are neither read twice in a row nor passed over.
 * Answers { rows, last, items }: how many messages the page held, the last one's time and id, and those carrying files.
 */
export function createMessageFileSources(pool) {
  const files = value => parseJson(value, []).filter(item => item && !item.uri && /^[0-9a-f]{32}$/.test(String(item.fileId ?? ''))).map(item => String(item.fileId))
  const page = async (column, json, since, after, limit, shape) => {
    const [rows] = await pool.query(`SELECT id, from_id, from_name, to_id, to_name, body, attachments_json, created_at, outcome_note, outcome_attachments_json, outcome_at FROM kb_messages
      WHERE ${json} LIKE '%"fileId"%' AND from_id NOT LIKE 'app:%' AND from_id NOT LIKE 'bot:%' AND (${column} > ? OR (${column} = ? AND id > ?)) ORDER BY ${column}, id LIMIT ?`, [new Date(since), new Date(since), String(after ?? ''), limit])
    const last = rows.at(-1)
    return { rows: rows.length, last: last ? { at: last[column], id: last.id } : null, items: rows.map(shape).filter(item => item.files.length) }
  }
  return [
    { name: 'sent', since: (since, after, limit) => page('created_at', 'attachments_json', since, after, limit,
      r => ({ at: r.created_at, sender: { id: r.from_id, name: r.from_name }, people: r.to_id === r.from_id ? [] : [{ id: r.to_id, name: r.to_name }], note: r.body, files: files(r.attachments_json) })) },
    { name: 'answered', since: (since, after, limit) => page('outcome_at', 'outcome_attachments_json', since, after, limit,
      r => ({ at: r.outcome_at, sender: { id: r.to_id, name: r.to_name }, people: r.to_id === r.from_id ? [] : [{ id: r.from_id, name: r.from_name }], note: r.outcome_note, files: files(r.outcome_attachments_json) })) },
  ]
}

/**
 * Who is in a group as it is now, for sharing a file sent there: a project group's people are the project's
 * (`rosters`, which leaves out accounts that are switched off) that are in the group, anyone else's are on the group itself, less whoever
 * left and whoever's account is switched off. Null for a group that is gone (dissolved, or its project is): its files
 * are filed for their senders and shared with nobody.
 */
export function createGroupMembers({ pool, projects, rosters }) {
  return async groupId => {
    const [[group]] = await pool.query('SELECT project_id AS projectId, dissolved_at AS dissolvedAt, meta_json AS metaJson FROM kb_groups WHERE id=?', [groupId])
    if (!group || group.dissolvedAt) return null
    if (group.projectId) {
      const project = (await projects()).find(item => item.id === group.projectId)
      // Taken out of the group, or (in a group that keeps its own list, see groups.mjs pickedOf) never let into it.
      let removed = [], picked = null
      try {
        const meta = typeof group.metaJson === 'string' ? JSON.parse(group.metaJson || '{}') : group.metaJson
        removed = Array.isArray(meta?.removed) ? meta.removed : []
        picked = Array.isArray(meta?.picked) ? new Set(meta.picked) : null
      } catch {
        // A list that cannot be read lets nobody in rather than the whole project.
        picked = new Set()
      }
      const excluded = new Set(removed)
      return project ? ((await rosters([project])).get(project.id) ?? [])
        .filter(member => !excluded.has(member.id) && (!picked || picked.has(member.id)))
        .map(member => ({ id: member.id, name: member.name })) : null
    }
    const [listed] = await pool.query('SELECT user_id AS id, user_name AS name FROM kb_group_members WHERE group_id=? AND left_at IS NULL ORDER BY user_id', [groupId])
    const [active] = listed.length ? await pool.query('SELECT id FROM kb_users WHERE id IN (?) AND disabled=0', [listed.map(member => member.id)]) : [[]]
    const usable = new Set(active.map(user => user.id))
    return listed.filter(member => usable.has(member.id))
  }
}

/**
 * The messages of groups that carry files, read from kb_group_messages the same way (a message taken back is left
 * out). The file is shared with those who are in the group when the message is read: `membersOf(groupId)` answers the
 * people of a group as it is now (null for one that is gone). A group of more than `maxPeople` is not shared with
 * person by person (a share is a row and a tag per person, and every search reads them all): its files are filed in
 * the sender's space all the same, and the group still downloads them from the message. Someone who joins later is
 * not given the files sent before.
 */
export function createGroupMessageFileSource(pool, { membersOf, maxPeople = 20 }) {
  const files = value => parseJson(value, []).filter(item => item && !item.uri && /^[0-9a-f]{32}$/.test(String(item.fileId ?? ''))).map(item => String(item.fileId))
  return { name: 'group', async since(since, after, limit) {
    const [rows] = await pool.query(`SELECT id, group_id, from_id, from_name, body, attachments_json, created_at FROM kb_group_messages
      WHERE recalled_at IS NULL AND from_id NOT LIKE 'app:%' AND from_id NOT LIKE 'bot:%' AND JSON_LENGTH(attachments_json) > 0 AND (created_at > ? OR (created_at = ? AND id > ?)) ORDER BY created_at, id LIMIT ?`, [new Date(since), new Date(since), String(after ?? ''), limit])
    const last = rows.at(-1), groups = new Map(), items = []
    for (const row of rows) {
      const carried = files(row.attachments_json)
      if (!carried.length) continue
      if (!groups.has(row.group_id)) groups.set(row.group_id, await membersOf(row.group_id))
      const members = groups.get(row.group_id) ?? []
      const people = members.length > maxPeople ? [] : members.filter(person => String(person.id) !== String(row.from_id)).map(person => ({ id: String(person.id), name: text(person.name) }))
      items.push({ at: row.created_at, sender: { id: row.from_id, name: row.from_name }, people, note: row.body, files: carried })
    }
    return { rows: rows.length, last: last ? { at: last.created_at, id: last.id } : null, items }
  } }
}

/**
 * Turns a document to text away from the server's own heap: a worker thread with a heap limit and a time limit. A file
 * that needs more than either is given up on (and filed by its name and note), which is what the server could not do
 * for itself the first time this was built. The limit is on the thread's JavaScript heap; what a parser keeps outside
 * it (the file's own bytes, at most a few copies of a file no larger than the caller lets in) is not counted.
 */
export function parseIsolated(name, buffer, { timeoutMs = 180_000, heapMb = 512, locale } = {}) {
  return new Promise((resolve, reject) => {
    // A copy with a buffer of its own: Node's small buffers share one pool, which must not be handed to another thread.
    const bytes = new Uint8Array(buffer.byteLength)
    bytes.set(buffer)
    const worker = new Worker(new URL('./message-file-parse-worker.mjs', import.meta.url), {
      workerData: { name, bytes, locale }, transferList: [bytes.buffer], resourceLimits: { maxOldGenerationSizeMb: heapMb, maxYoungGenerationSizeMb: 64 } })
    let settled = false
    // The thread is gone before the answer is handed back: the next file is not started beside one still winding down.
    const finish = (fn, value) => { if (settled) return; settled = true; clearTimeout(timer); Promise.resolve(worker.terminate()).catch(() => {}).then(() => fn(value)) }
    // Giving up has words in either language (errorMessage(error, locale)); what the parser itself said is passed on as it is.
    const timer = setTimeout(() => finish(reject, appError('MESSAGE_FILE_PARSE_TIMEOUT', 422, { count: Math.round(timeoutMs / 1000) }, { permanent: true })), timeoutMs)
    worker.once('message', message => message?.error ? finish(reject, Object.assign(new Error(message.error), { permanent: true })) : finish(resolve, text(message?.text)))
    worker.once('error', error => finish(reject, error?.code === 'ERR_WORKER_OUT_OF_MEMORY' ? appError('MESSAGE_FILE_PARSE_MEMORY', 422, null, { permanent: true })
      : appError('MESSAGE_FILE_PARSE_FAILED', 422, { reason: String(error?.message ?? error) }, { permanent: true })))
    worker.once('exit', code => finish(reject, appError('MESSAGE_FILE_PARSE_EXITED', 422, { code }, { permanent: true })))
  })
}

/**
 * files: the store of originals (meta). readFile(meta) → Buffer. spaceOf(userId) → the scope of that person's own space
 * as its owner, or null. importText(scope, input) → { uri } once the entry is fully in. exists(scope, uri) → whether
 * the entry is still there. share(scope, uri, person). identity.getUser(id): the sender, whose language the entry and
 * what the row says of the file are written in (localeForUser; nobody asked it, so English).
 */
export function createMessageFileIndexer({ store, sources = [], files, readFile, spaceOf, importText, exists = async () => true, share, parse = parseIsolated, mode = async () => 'off',
  identity = null, now = () => Date.now(), backfillDays = 30, parseMaxBytes = 20 * 1024 * 1024, maxTries = 5, batch = 200, maxPages = 20, oldestEvery = 4, log = line => console.error(line) }) {
  if (!Number.isInteger(oldestEvery) || oldestEvery < 1) throw new TypeError('oldestEvery must be a whole number of at least 1')
  let turn = 0
  const senderLocale = async id => localeForUser(identity?.getUser ? await identity.getUser(id).catch(() => null) : null)
  const retryAt = tries => new Date(now() + Math.min(60, 2 ** tries) * 60_000)
  // Thrown when the file turns out to be someone else's by now (this instance took too long over it): it stops there.
  const LOST = new Error('file taken over')
  /**
   * Notes which files the messages since the last look carry, and whom they went to. Returns how many messages it read.
   * A look that reaches the end starts the next one a little before where it ended (see OVERLAP_MS). One that has to
   * stop part-way (more messages than a round takes) remembers the very message it stopped at, and the next round
   * goes on from there, so no stretch of time, however full, is read over and over.
   */
  async function scan() {
    let seen = 0
    for (const source of sources) {
      const stored = await store.cursor(source.name)
      let at = !stored ? new Date(now() - backfillDays * DAY) : stored.id ? new Date(stored.at) : new Date(time(stored.at) - OVERLAP_MS)
      let after = stored?.id ?? '', last = null, reachedEnd = false
      for (let page = 0; page < maxPages && !reachedEnd; page += 1) {
        const found = await source.since(at, after, batch)
        for (const message of found.items) {
          for (const fileId of message.files) await store.want({ fileId, sender: message.sender, note: message.note, sentAt: message.at, people: message.people })
        }
        seen += found.rows
        if (found.rows) { last = found.last; ({ at, id: after } = found.last) }
        reachedEnd = found.rows < batch
      }
      if (last) await store.setCursor(source.name, last.at, reachedEnd ? '' : last.id)
      else if (stored?.id && reachedEnd) await store.setCursor(source.name, stored.at, '')
    }
    return seen
  }
  /** What is filed for a file: its text where it has one, otherwise what was said about it (`why`, in `locale`). */
  async function textOf(meta, row, locale) {
    const ext = extname(meta.name).toLowerCase(), note = text(row.note).trim()
    if (MEDIA.includes(ext)) return { body: note, why: t(locale, 'messages.fileIndex.why.media') }
    if (!DOCUMENTS.includes(ext)) return null
    if (meta.size > parseMaxBytes) return { body: note, why: t(locale, 'messages.fileIndex.why.tooBig', { max: Math.round(parseMaxBytes / 1024 / 1024) }) }
    try {
      const parsed = (await parse(meta.name, await readFile(meta), { locale })).trim()
      return parsed ? { body: parsed } : { body: note, why: t(locale, 'messages.fileIndex.why.empty') }
    } catch (error) {
      // What the parser itself gave up on is not tried again; the file is still filed, by its name and the note.
      if (!error?.permanent) throw error
      return { body: note, why: t(locale, 'messages.fileIndex.why.failed', { reason: reasonOf(error, locale).slice(0, 80) }) }
    }
  }
  async function file(row) {
    // What the entry says and what the row notes are in the sender's language; an app or a bot has none.
    const machine = /^(?:app|bot):/.test(String(row.senderId ?? ''))
    const locale = machine ? DEFAULT_LOCALE : await senderLocale(row.senderId)
    if (machine) return { state: 'skipped', error: t(locale, 'messages.fileIndex.skip.machine') }
    const meta = await files.meta(row.fileId)
    if (!meta) return { state: 'skipped', error: t(locale, 'messages.fileIndex.skip.gone') }
    const scope = await spaceOf(row.senderId)
    if (!scope) return { state: 'skipped', error: t(locale, 'messages.fileIndex.skip.noSpace') }
    let uri = row.uri, shared = [...row.shared]
    // The entry may have been removed by its owner, or have another address by now (retitled, the space moved): it is
    // filed again under the same requestId, which answers with where it is now or writes it anew, and shared afresh.
    if (uri && !await exists(scope, uri)) { uri = null; shared = [] }
    if (!uri) {
      const made = await textOf(meta, row, locale)
      if (!made) return { state: 'unsupported', error: t(locale, 'messages.fileIndex.skip.unsupported') }
      const to = joined(locale, row.wanted.map(person => person.name).filter(Boolean))
      const sent = new Date(time(row.sentAt) + 8 * 60 * 60_000).toISOString().slice(0, 10)
      const said = t(locale, to ? 'messages.fileIndex.headTo' : 'messages.fileIndex.head', { name: meta.name, size: sizeText(meta.size), sender: row.senderName, date: sent, to })
      const head = `> ${said}${made.why ? `\n> ${made.why}` : ''}`
      const title = [...meta.name.replace(/\.[^.]+$/, '').replace(UNSAFE_IN_TITLE, ' ').trim()].slice(0, 100).join('') || t(locale, 'messages.fileIndex.title')
      // type and kind are what the store and the search sort entries by: stored names, the same in every language.
      const saved = await importText(scope, { title, content: clip(`# ${title}\n\n${head}\n\n${made.body || t(locale, 'messages.fileIndex.noNote')}`, locale), type: '原料', kind: '消息附件',
        author: [...(row.senderName || t(locale, 'messages.fileIndex.author'))].slice(0, 40).join(''), requestId: `msgfile-${row.fileId}` })
      uri = saved.uri
      // Kept at once: should sharing fail below, the next try shares and does not file the text a second time.
      if (!await store.save(row.fileId, row.claim, { uri, shared: [...shared] })) throw LOST
    }
    const failed = []
    for (const person of row.wanted) {
      if (shared.includes(person.id) || person.id === row.senderId) continue
      try { await share(scope, uri, person); shared.push(person.id) } catch (error) { failed.push(t(locale, 'messages.fileIndex.shareFailure', { name: person.name || person.id, reason: reasonOf(error, locale) })) }
      // Written down after every person, shared or not: it keeps what is done, and says this instance is still at it
      // (one share may take a minute, and a hundred of them must not outlast the time a file may be held).
      if (!await store.save(row.fileId, row.claim, { shared: [...shared] })) throw LOST
    }
    if (failed.length) throw new Error(t(locale, 'messages.fileIndex.notShared', { people: failed.join(t(locale, 'messages.join.clauses')) }))
    return { state: 'done', uri, shared, error: null }
  }
  return {
    scan,
    /** One round: look for new files, then deal with one that is due. Returns the file dealt with, if any. */
    async tick() {
      if (await mode() !== 'on') return null
      await scan()
      // Newest first, but every few files the oldest one: with new files coming in all the time, the weeks being
      // caught up on would otherwise never be reached.
      turn += 1
      const row = await store.next({ oldest: turn % oldestEvery === 0 })
      if (!row) return null
      let patch
      try { patch = await file(row) } catch (error) {
        if (error === LOST) return null
        const tries = row.tries + 1, message = String(error?.message ?? error).slice(0, 500)
        log(`Message file not indexed (${row.fileId}, try ${tries}): ${message.replace(/[\r\n]+/g, ' ')}`)
        patch = tries >= maxTries ? { state: 'failed', tries, error: message } : { state: 'pending', tries, error: message, nextAt: retryAt(tries) }
      }
      // Not this instance's any more (it took too long and another has the file): what it made of it is left unsaid.
      if (!await store.finish(row.fileId, row.claim, patch, row.wanted)) return null
      return { fileId: row.fileId, ...patch }
    },
  }
}
