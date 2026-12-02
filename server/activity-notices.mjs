/**
 * Who joined, who signed in and whose agent came on, said in the alert group next to the outage alerts.
 * Each is said once: a row claimed in the database decides which instance (when several run on one database)
 * speaks, and what was said recently stays quiet. A notice that did not go out stays owed in that row, and the next
 * sign-in or agent visit of the same person, on whichever instance, tries it again. Nothing here ever holds up or
 * fails the sign-in or request it is about.
 *
 * Said in the alert channel's language (alerts.locale, POTLUCK_ALERT_LANG), with the words in health.json. What is kept
 * of an owed notice is what happened (an event, system-events.mjs) and its words then: tried again, it is said in the
 * channel's language of that moment; a row from before, with only its words, goes out as it was.
 */
import { createHash } from 'node:crypto'
import { DEFAULT_LOCALE, normalizeLocale, t } from './i18n/index.mjs'
import { isEvent, renderEvent, systemEvent, words } from './system-events.mjs'

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR
// A second sign-in within half a day is not news; an agent counts as new again after a month away (as on the card).
export const LOGIN_QUIET_MS = 12 * HOUR, AGENT_AWAY_MS = 30 * DAY
// An owed notice is tried again at most every ten minutes, three tries in all, and not after a day.
export const RETRY_GAP_MS = 10 * MINUTE, MAX_TRIES = 3, GIVE_UP_MS = DAY
const AGENT_NAMES = { claude: 'Claude', codex: 'Codex', dsh: 'DeepSeek Harness', antigravity: 'Antigravity', workbuddy: 'WorkBuddy' }
// Where a sign-in happened, by its entry.
const ENTRY_WORDS = { home: 'health.entry.home', cli: 'health.entry.cli', invite: 'health.entry.invite', web: 'health.entry.web' }
// An event kept with its row (event_json), with the moment it was made for: a row another version took over since has
// moved on from that moment, and then its words are what goes out.
const EVENT_JSON_MAX = 1024
const eventJson = (event, at) => {
  const json = isEvent(event) ? JSON.stringify({ ...event, at: at.getTime() }) : null
  return json && json.length <= EVENT_JSON_MAX ? json : null
}
const eventOf = (json, at) => {
  try {
    const value = typeof json === 'string' ? JSON.parse(json) : json
    return value && value.at === new Date(at).getTime() && isEvent(value) ? { type: value.type, params: value.params } : null
  } catch { return null }
}

/** POTLUCK_ACTIVITY_NOTICE: on unless set to off (or false / 0 / no). Outage alerts do not depend on it. */
export function activityNoticesOn(value) {
  return !/^(?:off|false|0|no)$/i.test(String(value ?? '').trim())
}

/**
 * One row per thing said about someone. sent_at is when it happened (the quiet time counts from it), tried_at and
 * tries the last attempt; body is the notice without its time, so an owed one is sent as what it was.
 * status: pending (claimed, not out yet: owed), sent, gave_up (three tries, or a day late).
 * The first version of the table had only notice_key, kind and sent_at: the columns are added, and its rows read as sent.
 * That version may still run beside this one (an instance not yet replaced, or a rollback). It only ever inserts those
 * three columns (the others take their defaults: sent), moves sent_at on a row it takes over, and deletes by
 * notice_key and its own sent_at. pending_since is sent_at as this version claimed the row; a row whose sent_at the old
 * code moved on no longer matches, so it is the old code's (said, or being said) and never owed here.
 * event_json is what the notice says as an event (with the sent_at it was made for, see eventJson), so an owed one is
 * said again in the channel's language of the moment; body keeps its words as well, for a version that reads only those.
 */
export async function migrateActivityNotices(pool) {
  // notice_key is a hash of what was said about whom, so a long user id never gets cut short into someone else's.
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_activity_notices (
    notice_key CHAR(64) NOT NULL PRIMARY KEY, kind VARCHAR(16) NOT NULL, sent_at DATETIME(3) NOT NULL) CHARACTER SET utf8mb4`)
  const added = error => { if (!['ER_DUP_FIELDNAME', 'ER_DUP_KEYNAME'].includes(error?.code)) throw error }
  for (const column of ["subject VARCHAR(128) NULL", "status VARCHAR(8) NOT NULL DEFAULT 'sent'", 'body VARCHAR(512) NULL', 'tried_at DATETIME(3) NULL', 'tries INT NOT NULL DEFAULT 0', 'pending_since DATETIME(3) NULL', `event_json VARCHAR(${EVENT_JSON_MAX}) NULL`]) {
    await pool.query(`ALTER TABLE kb_activity_notices ADD COLUMN ${column}`).catch(added)
  }
  // A table that had the states before it had pending_since: its pending rows stay owed. Run every time, so a start
  // that added the column and then failed is made good by the next one; this version never leaves such a row itself.
  await pool.query("UPDATE kb_activity_notices SET pending_since=sent_at WHERE status='pending' AND pending_since IS NULL")
  await pool.query('ALTER TABLE kb_activity_notices ADD INDEX idx_kb_activity_notices_owed (subject, status)').catch(added)
}

export const noticeId = key => createHash('sha256').update(key).digest('hex')
const kindOf = key => key.slice(0, key.indexOf(':')).slice(0, 16)

/**
 * The store, in memory and in MySQL alike. Rows are named by noticeId(key).
 * - claim(id, { kind, subject, body, event, at, quietMs, status, tried }): true for the one caller that takes the row
 *   now: it is new, or what was there is older than quietMs (Infinity: once ever). `tried` false takes it without a try.
 *   `event`: what the notice says (systemEvent), kept beside its words `body`.
 * - settle(id, triedAt, outcome): after the try made at triedAt: 'sent', 'failed' (still owed, or given up after
 *   MAX_TRIES), or 'released' (the row is dropped, nothing owed). Only the row as that try left it is touched.
 * - owed(subject): the rows still pending for this person, each with its `body` and its `event` (null when it has none).
 * - retake(id, at): the one caller that may try a pending row again now; counts the try.
 * - giveUp(id): true for the one caller that moved a pending row to gave_up.
 */
export function createMemoryActivityNoticeStore() {
  const rows = new Map()
  const ms = value => (value == null ? null : new Date(value).getTime())
  return {
    async claim(id, { kind, subject = null, body = null, event = null, at, quietMs = Infinity, status = 'pending', tried = true }) {
      const row = rows.get(id)
      if (row && !(Number.isFinite(quietMs) && at.getTime() - row.sentAt >= quietMs)) return false
      rows.set(id, { kind, subject, body, eventJson: eventJson(event, at), status, sentAt: at.getTime(), triedAt: tried ? at.getTime() : null, tries: tried ? 1 : 0 })
      return true
    },
    async settle(id, triedAt, outcome) {
      const row = rows.get(id)
      if (!row || row.status !== 'pending' || row.triedAt !== ms(triedAt)) return false
      if (outcome === 'released') rows.delete(id)
      else if (outcome === 'sent') row.status = 'sent'
      else if (row.tries >= MAX_TRIES) row.status = 'gave_up'
      else return false
      return true
    },
    async owed(subject) {
      return [...rows].filter(([, row]) => row.subject === subject && row.status === 'pending')
        .map(([id, row]) => ({ id, kind: row.kind, body: row.body, event: eventOf(row.eventJson, row.sentAt), happenedAt: new Date(row.sentAt), triedAt: row.triedAt == null ? null : new Date(row.triedAt), tries: row.tries }))
    },
    async retake(id, at) {
      const row = rows.get(id)
      if (!row || row.status !== 'pending' || row.tries >= MAX_TRIES || (row.triedAt != null && at.getTime() - row.triedAt < RETRY_GAP_MS)) return false
      Object.assign(row, { triedAt: at.getTime(), tries: row.tries + 1 })
      return true
    },
    async giveUp(id) {
      const row = rows.get(id)
      if (!row || row.status !== 'pending') return false
      row.status = 'gave_up'
      return true
    },
  }
}

export function createActivityNoticeStore(pool) {
  const changed = ([result]) => result.affectedRows === 1
  // Pending as this version left it; see migrateActivityNotices for rows the old code touched.
  const PENDING = "status='pending' AND pending_since=sent_at"
  return {
    async claim(id, { kind, subject = null, body = null, event = null, at, quietMs = Infinity, status = 'pending', tried = true }) {
      const triedAt = tried ? at : null, tries = tried ? 1 : 0, since = status === 'pending' ? at : null, json = eventJson(event, at)
      if (changed(await pool.query('INSERT IGNORE INTO kb_activity_notices (notice_key,kind,subject,status,body,event_json,sent_at,tried_at,tries,pending_since) VALUES (?,?,?,?,?,?,?,?,?,?)',
        [id, kind, subject, status, body, json, at, triedAt, tries, since]))) return true
      if (!Number.isFinite(quietMs)) return false
      // Only the row still older than the quiet time is taken over, so of two instances at once only one gets it.
      return changed(await pool.query('UPDATE kb_activity_notices SET kind=?, subject=?, status=?, body=?, event_json=?, sent_at=?, tried_at=?, tries=?, pending_since=? WHERE notice_key=? AND sent_at<=?',
        [kind, subject, status, body, json, at, triedAt, tries, since, id, new Date(at.getTime() - quietMs)]))
    },
    async settle(id, triedAt, outcome) {
      const mine = `notice_key=? AND ${PENDING} AND tried_at=?`
      if (outcome === 'released') return changed(await pool.query(`DELETE FROM kb_activity_notices WHERE ${mine}`, [id, triedAt]))
      if (outcome === 'sent') return changed(await pool.query(`UPDATE kb_activity_notices SET status='sent' WHERE ${mine}`, [id, triedAt]))
      return changed(await pool.query(`UPDATE kb_activity_notices SET status='gave_up' WHERE ${mine} AND tries>=?`, [id, triedAt, MAX_TRIES]))
    },
    async owed(subject) {
      const [rows] = await pool.query(`SELECT notice_key, kind, body, event_json, sent_at, tried_at, tries FROM kb_activity_notices WHERE subject=? AND ${PENDING}`, [subject])
      return rows.map(r => ({ id: r.notice_key, kind: r.kind, body: r.body, event: eventOf(r.event_json, r.sent_at), happenedAt: new Date(r.sent_at), triedAt: r.tried_at ? new Date(r.tried_at) : null, tries: Number(r.tries) }))
    },
    async retake(id, at) {
      return changed(await pool.query(`UPDATE kb_activity_notices SET tried_at=?, tries=tries+1 WHERE notice_key=? AND ${PENDING} AND tries<? AND (tried_at IS NULL OR tried_at<=?)`,
        [at, id, MAX_TRIES, new Date(at.getTime() - RETRY_GAP_MS)]))
    },
    async giveUp(id) {
      return changed(await pool.query(`UPDATE kb_activity_notices SET status='gave_up' WHERE notice_key=? AND ${PENDING}`, [id]))
    },
  }
}

// No links, and no markup the bot would read (such as <at user_id="...">).
const plain = value => String(value ?? '').replace(/https?:\/\/\S+/g, '').replace(/[<>]/g, '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40)
// When it happened, Beijing time as the notices have always said it, in the channel's language: 11-23 15:20,
// Nov 23, 3:20 PM GMT+8.
const clock = (ms, locale) => {
  if (locale !== 'zh-CN') return new Intl.DateTimeFormat(locale, { timeZone: 'Asia/Shanghai', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(new Date(ms))
  const parts = Object.fromEntries(new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
    .formatToParts(new Date(ms)).map(part => [part.type, part.value]))
  return `${parts.month}-${parts.day} ${parts.hour === '24' ? '00' : parts.hour}:${parts.minute}`
}

/**
 * `alerts` is the outage-alert channel (createAlerts); without its webhook, or with `enabled` false, nothing is
 * claimed or sent, so turning it on later still announces what happens from then on. `identity.getUser` names a person
 * known only by id. Every method returns at once with a promise that never rejects; callers need not wait for it.
 * It resolves to 'sent', 'skipped' (nothing to say, or said already) or 'missed' (it did not go out: the webhook failed,
 * or this instance already said `burst` things within `burstMs`). A missed joining or agent stays owed in its row; a
 * missed login is let go, and its quiet time with it. Nothing is retried in between or queued here.
 */
export function createActivityNotices({ alerts, store, identity, enabled = true, now = Date.now, log = console.error, burst = 30, burstMs = 10 * MINUTE }) {
  const pending = new Set(), recent = []
  const live = () => Boolean(enabled && alerts?.enabled && store)
  // The channel's language, the alerts' own.
  const lang = () => normalizeLocale(alerts?.locale) ?? DEFAULT_LOCALE
  const track = work => {
    const promise = Promise.resolve().then(work).catch(error => { log(`Activity notice skipped: ${plain(error?.message ?? error)}`); return 'missed' })
    pending.add(promise)
    promise.finally(() => pending.delete(promise))
    return promise
  }
  // At most `burst` notices per instance within `burstMs`, of all three kinds together; outage alerts do not count.
  // Taking a place is synchronous, so notices under way at once cannot all slip through; a place not used is given back.
  const admit = () => {
    while (recent.length && now() - recent[0] >= burstMs) recent.shift()
    if (recent.length >= burst) { log(`Activity notice held back: more than ${burst} within ${Math.round(burstMs / MINUTE)} minutes`); return null }
    const at = now()
    recent.push(at)
    return () => { const i = recent.lastIndexOf(at); if (i >= 0) recent.splice(i, 1) }
  }
  const settle = async (id, at, outcome) => {
    const done = await store.settle(id, at, outcome).catch(error => { log(`Activity notice state not saved: ${plain(error?.message ?? error)}`); return false })
    if (done && outcome === 'failed') log(`Activity notice given up after ${MAX_TRIES} tries`)
  }
  /**
   * Says something that just happened: `event` (systemEvent), kept with its words in the channel's language. `owe`
   * keeps it owed when it does not go out; held back by the burst limit it is owed without counting as a try. `quiet`
   * are other keys this one stands for, marked as said.
   */
  const say = async ({ key, subject, event, quietMs, owe, quiet = [] }) => {
    const body = renderEvent(lang(), event)
    const at = new Date(now()), id = noticeId(key), row = { kind: kindOf(key), subject, body, event, at, quietMs }
    const unused = admit()
    if (!unused) {
      if (owe && await store.claim(id, { ...row, tried: false })) await Promise.all(quiet.map(([other, quietFor]) => store.claim(noticeId(other), { kind: kindOf(other), subject, at, quietMs: quietFor, status: 'sent', tried: false }).catch(() => false)))
      return 'missed'
    }
    let mine = false
    try { mine = await store.claim(id, row) } finally { if (!mine) unused() }
    if (!mine) return 'skipped'
    await Promise.all(quiet.map(([other, quietFor]) => store.claim(noticeId(other), { kind: kindOf(other), subject, at, quietMs: quietFor, status: 'sent', tried: false }).catch(() => false)))
    const sent = await alerts.send(t(lang(), 'health.notice.at', { text: body, time: clock(at.getTime(), lang()) }))
    await settle(id, at, sent ? 'sent' : owe ? 'failed' : 'released')
    return sent ? 'sent' : 'missed'
  }
  /** Tries again what this person is still owed; says whether a joining is among it (and so stands for a sign-in). */
  const owed = async subject => {
    let joining = false
    for (const row of await store.owed(subject)) {
      const at = new Date(now())
      if (row.tries >= MAX_TRIES || at - row.happenedAt >= GIVE_UP_MS) {
        if (await store.giveUp(row.id)) log(`Activity notice given up: ${row.tries >= MAX_TRIES ? `${MAX_TRIES} tries` : 'more than a day late'}`)
        continue
      }
      if (row.kind === 'join') joining = true
      if (row.triedAt && at - row.triedAt < RETRY_GAP_MS) continue
      const unused = admit()
      if (!unused) continue
      let mine = false
      try { mine = await store.retake(row.id, at) } finally { if (!mine) unused() }
      if (!mine) continue
      // Late, so it says when it happened. What happened, in the channel's language now; a row from before, as it was.
      const text = isEvent(row.event) ? renderEvent(lang(), row.event) : row.body
      const sent = await alerts.send(t(lang(), 'health.notice.late', { text, time: clock(row.happenedAt.getTime(), lang()) }))
      await settle(row.id, at, sent ? 'sent' : 'failed')
    }
    return joining
  }
  const nameOf = user => plain(user.name) || words('health.someone')
  const person = async who => {
    const user = typeof who === 'object' ? who : await identity?.getUser(who)
    return user && user.id && !user.disabled ? user : null
  }
  return {
    get on() { return live() },
    /**
     * A sign-in through the unified login. `created` says this sign-in made the person's account: that is said once
     * per person ever (until it is out, every later sign-in tries again), and stands for this sign-in too. `entry`
     * (home / cli / invite) names where it happened; a sign-in with no entry (a web page calling an API on the
     * person's behalf) is not announced as a sign-in, but still lets what is owed go out.
     */
    signedIn(user, { entry, created = false } = {}) {
      if (!live() || !user?.id || user.disabled) return Promise.resolve('skipped')
      return track(async () => {
        const where = words(ENTRY_WORDS[entry] ?? ENTRY_WORDS.web), env = alerts.environment
        if (created) {
          // The sign-in that made the account is told as the joining; the next half day of sign-ins stays quiet too.
          const company = plain(user.enterprise)
          const joined = await say({ key: `join:${user.id}`, subject: user.id, quietMs: Infinity, owe: true, quiet: [[`login:${user.id}`, LOGIN_QUIET_MS]],
            event: company ? systemEvent('health.event.joinedCompany', { env, name: nameOf(user), company, where })
              : systemEvent('health.event.joined', { env, name: nameOf(user), where }) })
          // Taken already (another instance, or the same sign-in seen twice): then it is an ordinary sign-in below.
          if (joined !== 'skipped') return joined
        }
        // A joining still owed is what this sign-in is told as.
        if (await owed(user.id)) return 'skipped'
        if (!ENTRY_WORDS[entry] || entry === 'web') return 'skipped'
        return say({ key: `login:${user.id}`, subject: user.id, quietMs: LOGIN_QUIET_MS, owe: false, event: systemEvent('health.event.signedIn', { env, name: nameOf(user), where }) })
      })
    },
    /**
     * An agent came on: `agent` is the kind (claude / codex / ...), or empty for a personal token handed out without
     * saying which agent asked. `again` says it is back after a month away. Once per person and kind each month at most.
     */
    connected(who, agent, { again = false } = {}) {
      if (!live() || !who) return Promise.resolve('skipped')
      return track(async () => {
        const user = await person(who)
        if (!user) return 'skipped'
        const kind = AGENT_NAMES[agent] ? agent : '', env = alerts.environment
        const event = kind ? systemEvent(again ? 'health.event.agentBack' : 'health.event.agentConnected', { env, name: nameOf(user), agent: AGENT_NAMES[kind] })
          : systemEvent('health.event.tokenConnected', { env, name: nameOf(user) })
        return say({ key: `agent:${user.id}:${kind || 'token'}`, subject: user.id, quietMs: AGENT_AWAY_MS, owe: true, event })
      })
    },
    /** This person was just here (an agent visit written down): what they are still owed goes out now. */
    visited(userId) {
      if (!live() || !userId) return Promise.resolve('skipped')
      return track(async () => { await owed(String(userId)); return 'skipped' })
    },
    /** Settles once every notice under way has been sent or given up on (for tests and shutdown). */
    settled: () => Promise.allSettled([...pending]),
  }
}

