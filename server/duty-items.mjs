export const DUTY_STUCK_MS = 30 * 60_000
export const DUTY_ANSWER_RESEND_MS = 24 * 60 * 60_000
export const DUTY_STUCK_ASK = 'AI 已领取但超过 30 分钟未回复，需要本人查看'
import { ownerPromisesLater, replyPromisesLater } from './duty-promise.mjs'
import { credentialLike } from './duty-notify.mjs'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { GOAL_SPEECH_WINDOW_MS } from './groups.mjs'
import { PERSONAL_SPACE_CLIENT } from './knowledge-base-project-store.mjs'
import { SYSTEM } from './system-identity.mjs'
import { DEFAULT_LOCALE, appError, t } from './i18n/index.mjs'
import { readerLocale } from './system-events.mjs'
import { dispatchDevice, dispatchEpochOf, DUTY_LEAD_AGENTS, dutyModeConflict, isDispatch } from './duty.mjs'

// The states an item can be in, each with what is said when someone acts on an item in that state (DUTY_ALREADY_HANDLED).
const HANDLED = {
  pending: 'duty.handled.pending', claimed: 'duty.handled.claimed', replied: 'duty.handled.replied', escalated: 'duty.handled.escalated',
  declined: 'duty.handled.declined', skipped: 'duty.handled.skipped', owner_handled: 'duty.handled.ownerHandled',
}
// What the leader is told to do with an item, by why it came in: instructions for an agent, one template per language
// (duty.json duty.how.*), in the language of the person whose agent it is. Commands stay the same in both.
const DIRECTIONS = { dm: 'duty.how.dm', task: 'duty.how.task', mention: 'duty.how.mention', reply: 'duty.how.reply', watch: 'duty.how.watch' }

const DM_FOLLOW_MS = 3 * 60_000
const dmTaskNumbers = body => [...new Set([
  ...(body.match(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi) ?? []),
  ...[...body.matchAll(/(?:任务(?:编号)?|task(?: id)?)[\s#：:]*([0-9a-f]{8})\b(?!-)/gi)].map(match => match[1]),
].map(number => number.toLowerCase()))]

async function dmThreadKey(db, item, msg) {
  const parent = msg.dutyReplyToId ?? msg.replyToId ?? msg.parent
  if (parent) {
    const quoted = await db.dmThreadKeys(item, { messageId: parent })
    if (quoted.length) return quoted[0]
  }
  const tasks = dmTaskNumbers(msg.body ?? '')
  if (tasks.length) {
    const matches = await db.dmThreadKeys(item, { tasks })
    if (matches.length === 1) return matches[0]
  }
  if (!parent && !tasks.length && !msg.quoted && !/^> [^\n]+?：[^\n]+\r?\n\r?\n/u.test(msg.body ?? '')) {
    // Capture is serialized by the duty lock, but concurrent sends can acquire it out of timestamp order.
    const [recent] = await db.dmThreadKeys(item, { since: new Date(+msg.at - DM_FOLLOW_MS), until: new Date(+msg.at + DM_FOLLOW_MS) })
    // A legacy sender bucket can still be quoted explicitly, but cannot absorb a fresh burst.
    if (recent && recent !== `dm:${msg.from}`) return recent
  }
  return `dm:${item.id}`
}

const unfinished = ['pending', 'claimed', 'escalated']
// Why an item's original can no longer be told of, as the item's note keeps it. These notes, and the asks below, are
// what the system writes into an item: they are kept as these markers (code and the SQL compare some of them, and rows
// from before hold the same), and every reader gets them in their own language (SAID, view).
const DUTY_STOPPED_NOTE = 'duty.note.stoppedUnfinished'
const elsewhereNotes = { reported: 'duty.note.reportedElsewhere', dismissed: 'duty.note.dismissedElsewhere' }
const itemPrefix = /^[0-9a-f-]{8,35}$/i
const GONE = { recalled: '原消息已撤回', left: '已不在这个群' }
// The one sentence said under a message that was handed to the person, and the one said under one that was refused
// for them: the two fixed sentences, which go by the same limits (DUTY_ACK_QUIET_MS, DUTY_FIXED_PER_HOUR). Said for the
// person's AI, in the person's language.
const ack = locale => t(locale, 'duty.reply.ack')
const refusal = locale => t(locale, 'duty.reply.declined')
// A later message from the same colleague in a conversation that still has something of theirs waiting for the person
// (the private conversation, or the same reply thread of a group) goes with that one: it waits for the person too,
// and nothing is said for it, nobody is told of it, and no agent is handed it. Its ask says so. Never something
// urgent, never a task, never what someone else says in that thread.
export const DUTY_FOLLOW_ASK = '同一件事的后续，见上一条'
// Such a later message once the one it went with is settled (decided and said, or decided as needing nothing): it
// waits for the person on its own from then on, told of and reminded like any other.
export const DUTY_RELEASED_ASK = '同一件事的后续：前一件已经了结，这条还要你看'
// Such a later message when the original of the one it went with was taken back: dropped with it.
const FOLLOW_GONE = '前一件的原消息已撤回'
// The fixed sentences are said in one conversation (one colleague, or one reply thread of a group) at most once in
// this long, and in the whole duty at most so many in an hour. Past that only the item's state changes.
export const DUTY_ACK_QUIET_MS = 10 * 60_000
export const DUTY_FIXED_PER_HOUR = 20
// Once a reply is refused for the hourly limit, the duty is held for this long from then (or until the person answers
// something, or answers something themself): whatever comes in waits for the person (DUTY_HELD_ASK), with nothing
// said, nobody told one by one and no agent handed it; the person is told of all of them together (duty-notify.mjs).
const DUTY_REPLY_ROUND_LIMIT = 3
const DUTY_REPLY_HOURLY_LIMIT = 20
export const DUTY_CAP_MS = GOAL_SPEECH_WINDOW_MS
export const DUTY_HELD_ASK = '这一小时代回到上限了，这件留给你定'
// Handed to the person by the limit on rounds (or the hourly one) when the leader tried to reply.
export const DUTY_LIMIT_ASK = '到发言上限了，这件要你自己看'
// The markers above, and the words each reader gets for them; anything else in an ask or a note is the agent's own.
const SAID = new Map([
  ['duty.note.newOwnerRequest', 'duty.note.newOwnerRequest'],
  [DUTY_STOPPED_NOTE, DUTY_STOPPED_NOTE],
  ...Object.values(elsewhereNotes).map(key => [key, key]),
  [DUTY_FOLLOW_ASK, 'duty.ask.follow'], [DUTY_RELEASED_ASK, 'duty.ask.released'], [DUTY_HELD_ASK, 'duty.ask.held'],
  [DUTY_LIMIT_ASK, 'duty.ask.limit'], [GONE.recalled, 'duty.note.recalled'], [GONE.left, 'duty.note.left'], [FOLLOW_GONE, 'duty.note.followGone'],
])
/** The dictionary key of a marker the system wrote into an item's ask or note, or null for the agent's own words. */
export const dutySaidKey = text => (typeof text === 'string' && SAID.get(text)) || null
// An ask or a note as `locale` reads it; without a locale, as it is kept.
const said = (locale, text) => (locale && dutySaidKey(text) ? t(locale, dutySaidKey(text)) : text)
// What every duty item is handed to its leader with, after what to do with it: the duty's own rule, never a goal's.
// One template per language (duty.json duty.how.rule), in the language of the person whose agent it is.
export const dutyEventRule = (locale = DEFAULT_LOCALE) => t(locale, 'duty.how.rule')
const capped = (duty, at) => Boolean(duty?.cap_at) && +at - +new Date(duty.cap_at) < DUTY_CAP_MS
// Whether an item may be put with what waits for the person: nothing urgent, no task.
const mergeable = row => !Number(row.urgent) && row.why !== 'task'
// Whether later messages may still be put with this item (what head() looks for): it waits for the person, unanswered,
// is not itself put with another, was not kept by the hourly limit, and was not let go when the one it went with was
// settled (DUTY_RELEASED_ASK).
const standsAsHead = row => row?.state === 'escalated' && !row.owner_answered_at && !row.follows && !row.capped_at &&
  (row.ask ?? '') !== DUTY_RELEASED_ASK
// An item read in full: so many of the messages before it, each cut to so many characters.
const CONTEXT_MAX = 5
const CONTEXT_TEXT_MAX = 500
// What a wait's holding says of each item it lists.
const HELD_PREVIEW_MAX = 200
const TEXT_MAX = 4000
const handled = row => appError('DUTY_ALREADY_HANDLED', 409, null, { key: HANDLED[row?.state] })
const notLead = () => appError('DUTY_NOT_LEAD', 409)
// What an item session's words become when they hold its own key (act).
// Routed without a session and still not taken after this long: the dispatcher may route it again.
export const DUTY_UNCLAIMED_MS = 10 * 60_000
export const dutyItemKeyRemoved = locale => t(locale, 'duty.dispatch.keyRemoved')
const empty = () => ({ replied: 0, escalated: 0, declined: 0, skipped: 0, pending: 0 })
const countKey = row => row.state === 'claimed' ? 'pending' : row.state === 'escalated' && row.owner_answered_at ? null : row.state
// A preview that is null was cleared because its original went away: nothing of it is told anywhere again.
const cleared = row => row.preview === null
// Whether the leader ever had this item: one handed over (anything but pending), unless it was a follow-up that
// went straight to the person and was never answered by them. Only such an item is called off for the leader.
const handedOver = row => row.state !== 'pending' && (!row.follows || Boolean(row.owner_answered_at))
const clip = (text, max) => [...String(text ?? '')].slice(0, max).join('')
const sinceOrAll = (at, since) => !since || (at != null && +new Date(at) >= +since)
// dutyId: which duty the item came in under, so that a reader can tell this duty's items from an earlier one's.
// follows: the item this one was put with (DUTY_FOLLOW_ASK), or null.
// answerUndelivered: the person answered it and the leader has not said that under the original yet. Once the duty is
// off nobody will: the person is to say it themself (the closing summary says how many there are).
// `locale`: the reader's language, which what the system wrote into the ask and the note is said in (SAID); without
// it, they are as kept (for the notices, which put them into the words of whoever reads them).
const view = (r, locale = null) => ({
  id: r.id, dutyId: r.duty_id, state: r.state, source: r.source, why: r.why, urgent: Boolean(r.urgent),
  groupId: r.group_id, groupName: r.group_name ?? null, fromId: r.from_id, fromName: r.from_name,
  preview: r.preview ?? '', ask: said(locale, r.ask ?? null), suggest: r.suggest ?? null, ownerAnswer: r.owner_answer ?? null,
  ownerAnsweredAt: r.owner_answered_at ?? null, note: said(locale, r.note ?? null), createdAt: r.created_at,
  resolvedAt: r.resolved_at ?? null, messageId: r.source_id, follows: r.follows ?? null,
  answerUndelivered: r.state === 'escalated' && Boolean(r.owner_answered_at),
})
const fields = (body, keys) => {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(k => !keys.includes(k))) throw appError('DUTY_INVALID')
}
const words = (value, optional = false) => {
  if (optional && value == null) return null
  if (typeof value !== 'string' || !value.trim() || value.length > TEXT_MAX) throw appError('DUTY_INVALID', 400, { max: TEXT_MAX }, { key: 'duty.invalid.text' })
  return value.trim()
}

// The key a duty's leader is handed at duty/start (duty.mjs). Only its SHA-256 is kept; a presented key is compared
// with that in constant time, and anything that is not a key of the right shape matches nothing.
export const dutyKeyHash = key => createHash('sha256').update(String(key)).digest('hex')
export function dutyKeyMatches(hash, key) {
  if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash) || typeof key !== 'string' || !/^[0-9a-f]{64}$/.test(key)) return false
  return timingSafeEqual(Buffer.from(dutyKeyHash(key), 'hex'), Buffer.from(hash, 'hex'))
}

export async function migrateDutyRoutes(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_duty_routes (
    item_id CHAR(36) PRIMARY KEY, duty_id CHAR(36) NOT NULL, user_id VARCHAR(128) NOT NULL,
    thread_key VARCHAR(200) NOT NULL, agent VARCHAR(32), session VARCHAR(255), routed_at DATETIME(3), key_hash CHAR(64),
    INDEX (duty_id, routed_at)
  ) ENGINE=InnoDB CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`)
}

// The source text stays in the conversation. The side table keeps delivery receipts independent of item state:
// an answer can be delivered once while the item must remain escalated until the agent actually replies.
export function createSqlDutyItems(pool, dedicated) {
  const joined = 'kb_duty_items i JOIN kb_duty_item_delivery e ON e.item_id=i.id'
  const select = 'SELECT i.*,e.group_name,e.thread_id,e.delivery_event FROM ' + joined
  const routeJoin = 'JOIN kb_duty_routes r ON r.item_id=i.id AND r.duty_id=i.duty_id AND r.item_id<>r.duty_id'
  const selectRouted = `SELECT i.*,e.group_name,e.thread_id,e.delivery_event,r.thread_key,r.agent,r.session,r.routed_at FROM ${joined} ${routeJoin}`
  const undelivered = "i.state='escalated' AND i.owner_answered_at<=?"
  const conversation = msg => msg.source === 'dm'
    ? { where: "i.source='dm' AND i.from_id=?", args: [msg.to] }
    : { where: "i.source='group' AND i.source_id=? AND i.group_id=?", args: [msg.parent, msg.groupId] }

  function access(c) {
    const rows = async (sql, args) => (await c.query(sql, args))[0]
    return {
      async candidates(ids, own) {
        if (!ids.length) return []
        const active = `SELECT s.*,t.watch_groups_json,t.exclude_groups_json FROM kb_duty_sessions s LEFT JOIN kb_duty_settings t ON t.user_id=s.user_id
          WHERE s.active_user_id IN (?) AND s.state='on'`
        if (!own) return rows(active, [ids])
        // An ended duty only matters for the person's own reply to an answered item awaiting delivery.
        const target = conversation(own)
        return rows(active + ` UNION ALL SELECT s.*,NULL AS watch_groups_json,NULL AS exclude_groups_json FROM kb_duty_sessions s
          JOIN (SELECT DISTINCT i.duty_id FROM kb_duty_items i WHERE i.user_id=? AND ${undelivered} AND ${target.where}) a
          ON a.duty_id=s.id WHERE s.state='off' AND s.user_id=?`, [ids, own.from, own.at, ...target.args, own.from])
      },
      async dmThreadKeys(item, { messageId, tasks, since, until }) {
        const from = `FROM kb_duty_items i ${routeJoin}
          WHERE i.duty_id=? AND i.user_id=? AND i.source='dm' AND i.from_id=?`
        const args = [item.duty_id, item.user_id, item.from_id]
        // The duty row is already locked. Read current routes even if the message transaction pinned an older snapshot.
        const matches = messageId
          ? await rows(`SELECT r.thread_key ${from} AND i.source_id=? FOR UPDATE`, [...args, messageId])
          : tasks
            ? await rows(`SELECT r.thread_key ${from} AND i.why='task'
                AND (${tasks.map(() => 'r.thread_key LIKE ?').join(' OR ')}) FOR UPDATE`, [...args, ...tasks.map(task => `task:${task}%`)])
            : await rows(`SELECT r.thread_key ${from} AND i.created_at BETWEEN ? AND ? AND i.preview IS NOT NULL
                ORDER BY i.created_at DESC,i.id DESC LIMIT 1 FOR UPDATE`, [...args, since, until])
        return [...new Set(matches.map(row => row.thread_key))]
      },
      // meta.delivery_event: what the leader is to be handed ('new', the default), or null for nothing.
      async insert(row, meta, onInsert) {
        await c.query('INSERT INTO kb_duty_items SET ? ON DUPLICATE KEY UPDATE id=kb_duty_items.id', [row])
        const [inserted] = await c.query(`INSERT INTO kb_duty_item_delivery (item_id,duty_id,group_name,thread_id,delivery_event)
          SELECT id,duty_id,?,?,? FROM kb_duty_items WHERE id=? ON DUPLICATE KEY UPDATE item_id=item_id`,
        [meta.group_name, meta.thread_id, meta.delivery_event === undefined ? 'new' : meta.delivery_event, row.id])
        if (!inserted.affectedRows) return false
        if (meta.thread_key !== undefined) {
          await c.query('INSERT INTO kb_duty_routes (item_id,duty_id,user_id,thread_key) VALUES (?,?,?,?)',
            [row.id, row.duty_id, row.user_id, meta.thread_key])
        }
        if (onInsert) await onInsert()
        return true
      },
      // The person said something there themself: what of theirs was still open there is theirs (owner_handled), and
      // with it whatever was put with it. Says how many items it was there (not counting those put with them).
      async cancel(duty, msg) {
        const target = conversation(msg)
        if (duty.state === 'off') {
          // No leader is waiting after close. Only settle the matching answered items, never their followers.
          const [changed] = await c.query(`UPDATE ${joined} SET i.state='owner_handled',i.resolved_at=?,e.delivery_event=NULL
            WHERE i.duty_id=? AND i.user_id=? AND ${undelivered} AND ${target.where}`,
          [msg.at, duty.id, duty.user_id, msg.at, ...target.args])
          return changed.affectedRows
        }
        const ids = (await rows(`SELECT i.id FROM kb_duty_items i WHERE i.duty_id=? AND i.state IN (?) AND i.created_at<=?
          AND ${target.where}`, [duty.id, unfinished, msg.at, ...target.args])).map(row => row.id)
        if (!ids.length) return 0
        await c.query(`UPDATE ${joined} SET i.state='owner_handled',i.resolved_at=?,
          e.delivery_event=IF(i.follows IS NULL OR i.owner_answered_at IS NOT NULL,'cancel',NULL)
          WHERE i.duty_id=? AND i.state IN (?) AND i.created_at<=? AND (i.id IN (?) OR i.follows IN (?))`,
        [msg.at, duty.id, unfinished, msg.at, ids, ids])
        return ids.length
      },
      // The item of this conversation that waits for the person and was not put with another: handed to them and
      // not answered yet. Not one the hourly limit kept, nor one let go when the item it went with was settled
      // (DUTY_RELEASED_ASK): once the person decided, the conversation goes on as usual. `except`: an item that is not
      // to count (the one being settled); `from`: only one from this sender.
      async head(duty, source, thread, except = null, from = null) {
        return (await rows(`SELECT i.id FROM ${joined} WHERE i.duty_id=? AND i.state='escalated' AND i.source=? AND e.thread_id=?
          AND i.owner_answered_at IS NULL AND i.follows IS NULL AND i.capped_at IS NULL AND COALESCE(i.ask,'')<>?
          AND i.id<>?${from ? ' AND i.from_id=?' : ''} ORDER BY i.created_at,i.id LIMIT 1`,
        [duty, source, thread, DUTY_RELEASED_ASK, except ?? '', ...(from ? [from] : [])]))[0]?.id ?? null
      },
      // One item as it is now, under a lock (a current read): what an incoming message's own transaction read before
      // it locked the duty (REPEATABLE READ) may be older than that.
      async current(id) {
        return (await rows('SELECT * FROM kb_duty_items WHERE id=? FOR UPDATE', [id]))[0] ?? null
      },
      // What was put with this item and is not settled yet.
      async followers(duty, id) {
        return rows(select + ' WHERE i.duty_id=? AND i.follows=? AND i.state IN (?) ORDER BY i.created_at,i.id', [duty, id, unfinished])
      },
      // Whether one of the fixed sentences was said in this conversation since then.
      async acked(duty, source, thread, since) {
        return Boolean((await rows(`SELECT 1 FROM ${joined} WHERE i.duty_id=? AND i.source=? AND e.thread_id=?
          AND i.ack_at>=? LIMIT 1`, [duty, source, thread, since])).length)
      },
      // The duty reached its hourly limit now: held from now on, unless it is held already.
      async cap(id, at) {
        await c.query("UPDATE kb_duty_sessions SET cap_at=? WHERE id=? AND state='on' AND (cap_at IS NULL OR cap_at<=?)",
          [at, id, new Date(+at - DUTY_CAP_MS)])
      },
      async uncap(id) { await c.query('UPDATE kb_duty_sessions SET cap_at=NULL WHERE id=? AND cap_at IS NOT NULL', [id]) },
      async prepareLead(id) {
        await c.query(`UPDATE ${joined} SET e.delivery_event=CASE
          WHEN i.state IN ('pending','claimed') THEN 'new'
          WHEN i.state='escalated' AND i.owner_answered_at IS NOT NULL THEN 'answer'
          ELSE NULL END WHERE i.duty_id=? AND (i.state IN ('pending','claimed')
            OR (i.state='escalated' AND i.owner_answered_at IS NOT NULL) OR e.delivery_event='cancel')`, [id])
        await c.query("UPDATE kb_duty_items SET state='pending' WHERE duty_id=? AND state='claimed'", [id])
        await c.query('DELETE FROM kb_duty_routes WHERE duty_id=?', [id])
      },
      async prepareDispatch(id) {
        await c.query("UPDATE kb_duty_items SET state='pending' WHERE duty_id=? AND state='claimed'", [id])
        // A lead may have read the answer without replying yet. The new item session still needs it.
        await c.query(`UPDATE ${joined} SET e.delivery_event='answer'
          WHERE i.duty_id=? AND i.state='escalated' AND i.owner_answered_at IS NOT NULL`, [id])
        await c.query(`INSERT INTO kb_duty_routes (item_id,duty_id,user_id,thread_key)
          SELECT i.id,i.duty_id,i.user_id,CASE WHEN i.why='task' THEN CONCAT('task:',COALESCE(m.task_id,i.source_id))
            WHEN i.source='dm' THEN CONCAT('dm:',i.id) ELSE CONCAT('group:',i.group_id,':',e.thread_id) END
          FROM ${joined} LEFT JOIN kb_messages m ON i.source='dm' AND i.why='task' AND m.id=i.source_id
          WHERE i.duty_id=? AND i.state IN ('pending','escalated')`, [id])
      },
      async heartbeat(duty, at) {
        await c.query(`INSERT INTO kb_duty_routes (item_id,duty_id,user_id,thread_key,routed_at)
          VALUES (?,?,?,'heartbeat',?) ON DUPLICATE KEY UPDATE routed_at=GREATEST(COALESCE(routed_at,?),?)`,
        [duty.id, duty.id, duty.user_id, at, at, at])
      },
      // Which computer the dispatch duty was last turned on from (the heartbeat row's session): only that one takes items.
      // `agent`: the AI picked for this duty's items (claude, codex, antigravity), kept on the same row; none leaves it.
      async setDevice(duty, device, agent = null) {
        await c.query(`INSERT INTO kb_duty_routes (item_id,duty_id,user_id,thread_key,session,agent) VALUES (?,?,?,'heartbeat',?,?)
          ON DUPLICATE KEY UPDATE session=VALUES(session),agent=COALESCE(VALUES(agent),agent)`, [duty.id, duty.id, duty.user_id, device, agent])
      },
      async dispatchAgentOf(id) {
        const [row] = await rows("SELECT agent FROM kb_duty_routes WHERE item_id=? AND item_id=duty_id AND thread_key='heartbeat'", [id])
        return row?.agent ?? null
      },
      async deviceOf(id) {
        const [row] = await rows("SELECT session FROM kb_duty_routes WHERE item_id=? AND item_id=duty_id AND thread_key='heartbeat'", [id])
        return row?.session ?? null
      },
      async lastHeartbeat(id) {
        const [row] = await rows("SELECT routed_at FROM kb_duty_routes WHERE item_id=? AND item_id=duty_id AND thread_key='heartbeat'", [id])
        return row?.routed_at == null ? null : new Date(row.routed_at)
      },
      async routeFor(id) {
        return (await rows('SELECT * FROM kb_duty_routes WHERE item_id=? AND item_id<>duty_id', [id]))[0] ?? null
      },
      async setRoute(id, agent, session, at, keyHash) {
        await c.query('UPDATE kb_duty_routes SET agent=?,session=?,routed_at=?,key_hash=? WHERE item_id=? AND item_id<>duty_id',
          [agent, session, at, keyHash, id])
      },
      // The first session to come with the item's key takes it: only while none has, and only under that key. From then on
      // routed_at is when it was taken, not when the key was handed out: what waited in the client's queue is not held
      // against the session (stuck).
      async bindSession(id, session, keyHash, at) {
        const [updated] = await c.query('UPDATE kb_duty_routes SET session=?,routed_at=? WHERE item_id=? AND item_id<>duty_id AND session IS NULL AND key_hash=?',
          [session, at, id, keyHash])
        return updated.affectedRows > 0
      },
      // Held by a session since `before` or longer and not settled: taken, or answered by the person (no longer ago than
      // answeredSince) and routed since then to be said. This duty's items only, by INDEX(duty_id,state) or its routes by INDEX(duty_id,routed_at); the rest of
      // each by primary key.
      async stuck(id, before, answeredSince) {
        return rows(selectRouted + ` WHERE i.duty_id=? AND i.state IN ('claimed','escalated') AND i.preview IS NOT NULL
          AND r.session IS NOT NULL AND r.routed_at<=? AND (i.state='claimed' OR i.owner_answered_at<=r.routed_at AND i.owner_answered_at>=?)`, [id, before, answeredSince])
      },
      // Lets go of the session an item was routed to. voidKey: its key is worth nothing from now on, as if never routed;
      // otherwise it reads as routed and not taken (duty-unclaimed), until the dispatcher routes it again under a new key.
      async releaseRoute(id, voidKey) {
        await c.query(`UPDATE kb_duty_routes SET session=NULL${voidKey ? ',routed_at=NULL,key_hash=NULL' : ''} WHERE item_id=? AND item_id<>duty_id`, [id])
      },
      async dispatchItems(id, uid, since) {
        return rows(selectRouted + ` WHERE i.duty_id=? AND i.user_id=? AND (
          (i.preview IS NOT NULL AND i.state IN (?)) OR
          (e.delivery_event='answer'${since ? ' AND (r.routed_at IS NULL OR i.owner_answered_at>=?)' : ''}) OR
          (e.delivery_event='cancel'${since ? ' AND i.resolved_at>=?' : ''})
        ) ORDER BY i.created_at,i.id`, [id, uid, unfinished, ...(since ? [since, since] : [])])
      },
      async item(id, uid) { return (await rows(select + ' WHERE i.id=? AND i.user_id=?', [id, uid]))[0] },
      async byPrefix(duty, uid, prefix) {
        return rows(select + ' WHERE i.duty_id=? AND i.user_id=? AND i.id LIKE ? LIMIT 2', [duty, uid, `${prefix}%`])
      },
      async openGroupItem(dutyId, groupId, messageId) {
        const found = await rows(select + " WHERE i.duty_id=? AND i.source='group' AND i.group_id=? AND i.source_id=? AND i.state IN (?)", [dutyId, groupId, messageId, unfinished])
        return found[0]
      },
      async openDirect(duty, uid, sourceId) {
        const query = select + " WHERE i.duty_id=? AND i.user_id=? AND i.source='dm' AND i.state IN (?)"
        const args = [duty, uid, unfinished]
        return sourceId === undefined ? rows(query, args) : rows(query + ' AND i.source_id=?', [...args, sourceId])
      },
      async itemForMessage(id, uid, duty) { return (await rows(select + ' WHERE i.source_id=? AND i.user_id=? AND i.duty_id=?', [id, uid, duty]))[0] },
      async waiting(duty) { return rows(select + ' WHERE e.duty_id=? AND e.delivery_event IS NOT NULL ORDER BY i.created_at,i.id LIMIT 50', [duty]) },
      // What the leader holds: taken and not settled, or settled by the person and still to be said by the leader.
      async holding(duty) {
        return rows(select + " WHERE i.duty_id=? AND (i.state='claimed' OR (i.state='escalated' AND i.owner_answered_at IS NOT NULL)) ORDER BY i.created_at,i.id", [duty])
      },
      async ready(duty) { return Boolean((await rows('SELECT 1 FROM kb_duty_item_delivery WHERE duty_id=? AND delivery_event IS NOT NULL LIMIT 1', [duty])).length) },
      async change(r, patch, delivery_event) {
        const [updated] = await c.query('UPDATE kb_duty_items SET ? WHERE id=? AND state=?', [patch, r.id, r.state])
        if (!updated.affectedRows) throw handled(r)
        await c.query('UPDATE kb_duty_item_delivery SET delivery_event=? WHERE item_id=?', [delivery_event, r.id])
      },
      async signalRead(id) { await c.query('UPDATE kb_duty_item_delivery SET delivery_event=NULL WHERE item_id=?', [id]) },
      async markNotified(id, at) { await c.query('UPDATE kb_duty_items SET notified_at=? WHERE id=? AND notified_at IS NULL', [at, id]) },
      // hourly: replies since then; acks: fixed sentences since then; rounds: replies in this conversation;
      // introduced: whether this colleague or group was spoken to before.
      async speech(r, since) {
        const [stats] = await rows(`SELECT COUNT(IF(i.reply_message_id IS NOT NULL AND i.resolved_at>?,1,NULL)) hourly,
          COUNT(IF(i.ack_at>?,1,NULL)) acks,
          COUNT(IF(i.reply_message_id IS NOT NULL AND e.thread_id=? AND i.source=?,1,NULL)) rounds,
          COUNT(IF(i.source=? AND ${r.source === 'dm' ? 'i.from_id' : 'i.group_id'}=? AND
          (i.reply_message_id IS NOT NULL OR i.ack_message_id IS NOT NULL),1,NULL)) introduced
          FROM ${joined} WHERE i.duty_id=?`, [since, since, r.thread_id, r.source, r.source, r.group_id ?? r.from_id, r.duty_id])
        return stats
      },
      async close(id, patch) {
        await c.query("UPDATE kb_duty_sessions SET state='off', ? WHERE id=? AND state<>'off'", [patch, id])
      },
      async skipOnClose(id, at) {
        await c.query(`UPDATE kb_duty_items i
          LEFT JOIN kb_duty_item_delivery e ON e.item_id=i.id
          LEFT JOIN kb_duty_routes r ON r.item_id=i.id AND r.duty_id=i.duty_id AND r.item_id<>r.duty_id
          SET i.state='skipped',i.resolved_at=?,i.note=?,e.delivery_event=IF(r.item_id IS NULL,NULL,'cancel')
          WHERE i.duty_id=? AND i.state IN ('pending','claimed')`, [at, DUTY_STOPPED_NOTE, id])
      },
      async counts(id) {
        const result = empty()
        if (!id) return result
        const grouped = await rows(`SELECT state,COUNT(*) AS n FROM kb_duty_items
          WHERE duty_id=? AND (state<>'escalated' OR owner_answered_at IS NULL) GROUP BY state`, [id])
        for (const row of grouped) {
          const key = countKey(row)
          if (key in result) result[key] += Number(row.n)
        }
        return result
      },
      // For the closing summary, besides counts: how many items there were at all, how many the person answered and
      // the leader never said, and how many the person answered there themself.
      async tally(id) {
        const [[row]] = await c.query(`SELECT COUNT(*) total, COUNT(IF(state='escalated' AND owner_answered_at IS NOT NULL,1,NULL)) answered,
          COUNT(IF(state='owner_handled',1,NULL)) own FROM kb_duty_items WHERE duty_id=?`, [id])
        return { total: Number(row.total), answered: Number(row.answered), own: Number(row.own) }
      },
      async list(uid, states, limit, before) {
        const where = ['i.user_id=?'], args = [uid]
        if (states.length) { where.push('i.state IN (?)'); args.push(states) }
        if (before?.id) { where.push('(i.created_at,i.id)<(?,?)'); args.push(before.date, before.id) }
        else if (before) { where.push('i.created_at<?'); args.push(before.date) }
        return rows(select + ' WHERE ' + where.join(' AND ') + ' ORDER BY i.created_at DESC,i.id DESC LIMIT ?', [...args, limit])
      },
    }
  }
  return {
    ...access(pool),
    // Private messages still carrying the mark of an item that has ended since then, however it ended and whether its duty
    // is on or long off. One cleared is not found again. Two reads, not a join: the two tables' collations differ, and a
    // join would lose the messages' primary key.
    async finishedDirect(since) {
      // With the duty off no agent is on it any more, answered or not: that ends the mark as well.
      const [ended] = await pool.query(`SELECT i.id,i.user_id,i.source_id FROM kb_duty_items i JOIN kb_duty_sessions s ON s.id=i.duty_id
        WHERE i.source='dm' AND ((i.resolved_at>=? AND i.state NOT IN (?)) OR (s.state='off' AND s.ended_at>=?))`, [since, unfinished, since])
      const left = []
      for (let at = 0; at < ended.length; at += 500) {
        const part = ended.slice(at, at + 500)
        const [marked] = await pool.query(`SELECT id,JSON_UNQUOTE(JSON_EXTRACT(marks_json,'$.dutyWorking')) item FROM kb_messages
          WHERE id IN (?) AND working_at IS NOT NULL AND outcome IS NULL AND handed_at IS NULL AND JSON_EXTRACT(marks_json,'$.dutyWorking') IS NOT NULL`, [part.map(r => r.source_id)])
        const item = new Map(marked.map(r => [r.id, r.item]))
        left.push(...part.filter(r => item.get(r.source_id) === r.id))
      }
      return left
    },
    // Only entries named in this item's original. Direct project membership and active accounts are
    // checked in the same query that reads the text. In a group, also require its own project.
    async materials(row, ids) {
      const [found] = await pool.query(`SELECT c.id, c.title, LEFT(c.content, 4000) AS text
        FROM context_caches c
        JOIN kb_project_state s ON s.state_key='catalogue-identity'
        JOIN kb_projects p ON c.space_id=CONCAT('kbproject:',p.id,':',s.state_value)
        JOIN kb_project_members owner ON owner.project_id=p.id AND owner.user_id=?
        JOIN kb_project_members sender ON sender.project_id=p.id AND sender.user_id=?
        JOIN kb_users u ON u.id=owner.user_id AND u.disabled=0
        JOIN kb_users v ON v.id=sender.user_id AND v.disabled=0
        WHERE c.id IN (?) AND c.deleted_at IS NULL AND p.deleted_at IS NULL AND p.client<>?
          AND p.department_id IS NULL AND (?='dm' OR EXISTS
            (SELECT 1 FROM kb_groups g WHERE g.id=? AND g.project_id=p.id AND g.dissolved_at IS NULL))
        ORDER BY c.id`, [row.user_id, row.from_id, ids, PERSONAL_SPACE_CLIENT, row.source, row.group_id])
      return found
    },
    candidates(ids, connection, own) { return access(connection || pool).candidates(ids, own) },
    async locked(id, fn, connection, groupId) {
      const c = connection || (dedicated ? await dedicated() : await pool.getConnection())
      const run = async () => {
        // Incoming group messages lock the group before the duty. Use the same order when replying.
        if (groupId) await c.query('SELECT id FROM kb_groups WHERE id=? FOR UPDATE', [groupId])
        const [[row]] = await c.query('SELECT * FROM kb_duty_sessions WHERE id=? FOR UPDATE', [id])
        return fn(access(c), row, c)
      }
      if (connection) return run()
      try {
        // When two duty leaders reply to each other, each reply can also be a new item for the other.
        // InnoDB rolls the whole attempt back on deadlock. Notifications happen only after commit.
        for (let attempt = 0; ; attempt++) {
          await c.beginTransaction()
          try {
            const result = await run()
            await c.commit()
            return result
          } catch (error) {
            await c.rollback()
            if (error.code !== 'ER_LOCK_DEADLOCK' || attempt >= 2) throw error
          }
        }
      } finally {
        if (dedicated) await c.end()
        else c.release()
      }
    },
  }
}

// Kept in the duty store's own list of items (createMemoryDutyStore), so the minute check there reads these very rows.
const memoryDutyRoutes = new WeakMap()
export function createMemoryDutyItems(sessions) {
  const all = sessions.itemRows ?? []
  if (!memoryDutyRoutes.has(sessions)) memoryDutyRoutes.set(sessions, { rows: new Map(), tail: Promise.resolve() })
  const memory = memoryDutyRoutes.get(sessions)
  const routes = memory.rows
  const find = id => all.find(r => r.id === id)
  const byDuty = id => all.filter(r => r.duty_id === id)
  const inConversation = (r, msg) => r.source === msg.source &&
    (r.source === 'dm' ? r.from_id === msg.to : r.group_id === msg.groupId && r.source_id === msg.parent)
  const isUndelivered = (r, msg) => r.state === 'escalated' && r.owner_answered_at && +r.owner_answered_at <= +msg.at
  const api = {
    async candidates(ids, _connection, own) {
      const rows = (await sessions.open()).filter(r => r.state === 'on' && ids.includes(r.user_id))
      const candidates = await Promise.all(rows.map(async r => {
        const settings = await sessions.settings(r.user_id)
        return { ...r, watch_groups_json: settings?.watch_groups_json, exclude_groups_json: settings?.exclude_groups_json }
      }))
      if (own) {
        const ended = new Set(all.filter(r => r.user_id === own.from && isUndelivered(r, own) && inConversation(r, own)).map(r => r.duty_id))
        for (const id of ended) {
          const duty = await sessions.byId(id)
          if (duty?.state === 'off' && !rows.some(r => r.id === id)) candidates.push(duty)
        }
      }
      return candidates
    },
    async dmThreadKeys(item, { messageId, tasks, since, until }) {
      const matches = byDuty(item.duty_id).filter(row => row.user_id === item.user_id && row.source === 'dm' &&
        row.from_id === item.from_id && routes.has(row.id))
      const key = row => routes.get(row.id).thread_key
      if (messageId) return matches.filter(row => row.source_id === messageId).map(key)
      if (tasks) return [...new Set(matches.filter(row => row.why === 'task' && tasks.some(task => key(row).startsWith(`task:${task}`))).map(key))]
      return matches.filter(row => +row.created_at >= +since && +row.created_at <= +until && !cleared(row))
        .sort((a, b) => +b.created_at - +a.created_at || b.id.localeCompare(a.id)).slice(0, 1).map(key)
    },
    async insert(row, meta, onInsert) {
      const { delivery_event = 'new', thread_key, ...kept } = meta
      if (byDuty(row.duty_id).some(r => r.source === row.source && r.source_id === row.source_id)) return false
      // The duty lock covers the duplicate check and the assignment write. Publish only after the write succeeds.
      if (onInsert) await onInsert()
      all.push({ ...row, ...kept, delivery_event })
      if (thread_key !== undefined) {
        routes.set(row.id, { item_id: row.id, duty_id: row.duty_id, user_id: row.user_id, thread_key, agent: null, session: null, routed_at: null })
      }
      return true
    },
    async cancel(duty, msg) {
      const off = duty.state === 'off'
      const open = r => off ? isUndelivered(r, msg) : unfinished.includes(r.state) && +r.created_at <= +msg.at
      const ids = new Set(byDuty(duty.id).filter(r => r.user_id === duty.user_id && open(r) && inConversation(r, msg)).map(r => r.id))
      for (const r of byDuty(duty.id)) {
        if (open(r) && (ids.has(r.id) || !off && ids.has(r.follows))) {
          Object.assign(r, { state: 'owner_handled', resolved_at: msg.at, delivery_event: !off && (isDispatch(duty) || !r.follows || r.owner_answered_at) ? 'cancel' : null })
        }
      }
      return ids.size
    },
    async head(duty, source, thread, except = null, from = null) {
      return byDuty(duty).filter(r => r.state === 'escalated' && r.source === source && r.thread_id === thread &&
        !r.owner_answered_at && !r.follows && !r.capped_at && r.ask !== DUTY_RELEASED_ASK && r.id !== except && (!from || r.from_id === from))
        .sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id))[0]?.id ?? null
    },
    async current(id) { const row = find(id); return row ? { ...row } : null },
    async followers(duty, id) {
      return byDuty(duty).filter(r => r.follows === id && unfinished.includes(r.state))
        .sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id)).map(r => ({ ...r }))
    },
    async acked(duty, source, thread, since) {
      return byDuty(duty).some(r => r.source === source && r.thread_id === thread && r.ack_at && +new Date(r.ack_at) >= +since)
    },
    cap: (id, at) => sessions.startCap(id, at),
    uncap: id => sessions.endCap(id),
    async prepareLead(id) {
      for (const r of byDuty(id)) {
        if (r.state === 'pending' || r.state === 'claimed') Object.assign(r, { state: 'pending', delivery_event: 'new' })
        else if (r.state === 'escalated' && r.owner_answered_at) r.delivery_event = 'answer'
        else if (r.delivery_event === 'cancel') r.delivery_event = null
      }
      for (const [key, route] of routes) if (route.duty_id === id) routes.delete(key)
    },
    async prepareDispatch(id) {
      for (const r of byDuty(id)) {
        if (!unfinished.includes(r.state)) continue
        if (r.state === 'claimed') r.state = 'pending'
        if (r.state === 'escalated' && r.owner_answered_at) r.delivery_event = 'answer'
        const thread_key = r.why === 'task' ? 'task:' + (r.task_id ?? r.source_id)
          : r.source === 'dm' ? 'dm:' + r.id : `group:${r.group_id}:${r.thread_id}`
        routes.set(r.id, { item_id: r.id, duty_id: id, user_id: r.user_id, thread_key, agent: null, session: null, routed_at: null })
      }
    },
    async heartbeat(duty, at) {
      const prior = routes.get(duty.id)
      if (prior && +prior.routed_at > +at) return
      routes.set(duty.id, { item_id: duty.id, duty_id: duty.id, user_id: duty.user_id,
        thread_key: 'heartbeat', agent: prior?.agent ?? null, session: prior?.session ?? null, routed_at: new Date(at) })
    },
    async setDevice(duty, device, agent = null) {
      const prior = routes.get(duty.id)
      routes.set(duty.id, { item_id: duty.id, duty_id: duty.id, user_id: duty.user_id, thread_key: 'heartbeat',
        agent: agent ?? prior?.agent ?? null, routed_at: prior?.routed_at ?? null, session: device })
    },
    async dispatchAgentOf(id) {
      const route = routes.get(id)
      return route?.duty_id === id && route.thread_key === 'heartbeat' ? route.agent ?? null : null
    },
    async deviceOf(id) {
      const route = routes.get(id)
      return route?.duty_id === id && route.thread_key === 'heartbeat' ? route.session ?? null : null
    },
    async lastHeartbeat(id) {
      const route = routes.get(id)
      return route?.duty_id === id && route.thread_key === 'heartbeat' && route.routed_at != null ? new Date(route.routed_at) : null
    },
    async routeFor(id) {
      const route = routes.get(id)
      return route && route.item_id !== route.duty_id ? { ...route } : null
    },
    async setRoute(id, agent, session, at, keyHash) {
      const route = routes.get(id)
      if (route && route.item_id !== route.duty_id) Object.assign(route, { agent, session, routed_at: new Date(at), key_hash: keyHash })
    },
    async bindSession(id, session, keyHash, at) {
      const route = routes.get(id)
      if (!route || route.item_id === route.duty_id || route.session != null || route.key_hash !== keyHash) return false
      Object.assign(route, { session, routed_at: new Date(at) })
      return true
    },
    async stuck(id, before, answeredSince) {
      return byDuty(id).flatMap(row => {
        const route = routes.get(row.id)
        if (!route || route.item_id === route.duty_id || cleared(row) || route.session == null || !route.routed_at || +route.routed_at > +before) return []
        return row.state === 'claimed' || row.state === 'escalated' && row.owner_answered_at && +row.owner_answered_at <= +route.routed_at && +row.owner_answered_at >= +answeredSince
          ? [{ ...row, ...route }] : []
      })
    },
    async releaseRoute(id, voidKey) {
      const route = routes.get(id)
      if (route && route.item_id !== route.duty_id) Object.assign(route, { session: null }, voidKey ? { routed_at: null, key_hash: null } : {})
    },
    async dispatchItems(id, uid, since) {
      return byDuty(id).flatMap(row => {
        const route = routes.get(row.id)
        if (row.user_id !== uid || !route || route.item_id === route.duty_id) return []
        if ((!cleared(row) && unfinished.includes(row.state)) ||
          (row.delivery_event === 'answer' && (!route.routed_at || sinceOrAll(row.owner_answered_at, since))) ||
          (row.delivery_event === 'cancel' && sinceOrAll(row.resolved_at, since))) return [{ ...row, ...route }]
        return []
      }).sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id))
    },
    async item(id, uid) { const row = find(id); return row?.user_id === uid ? { ...row } : null },
    async byPrefix(duty, uid, prefix) {
      return byDuty(duty).filter(r => r.user_id === uid && r.id.startsWith(prefix)).slice(0, 2).map(r => ({ ...r }))
    },
    async openGroupItem(dutyId, groupId, messageId) {
      return byDuty(dutyId).find(r => r.source === 'group' && r.group_id === groupId && r.source_id === messageId && unfinished.includes(r.state))
    },
    async openDirect(duty, uid, sourceId) {
      return byDuty(duty).filter(r => r.user_id === uid && r.source === 'dm' && unfinished.includes(r.state) &&
        (sourceId === undefined || r.source_id === sourceId)).map(r => ({ ...r }))
    },
    async itemForMessage(id, uid, duty) { return byDuty(duty).find(r => r.user_id === uid && r.source_id === id) },
    async waiting(id) { return byDuty(id).filter(r => r.delivery_event).slice(0, 50).map(r => ({ ...r })) },
    async holding(id) { return byDuty(id).filter(r => r.state === 'claimed' || (r.state === 'escalated' && r.owner_answered_at)).map(r => ({ ...r })) },
    async ready(id) { return byDuty(id).some(r => r.delivery_event) },
    async finishedDirect(since) {
      const found = []
      for (const r of all) {
        if (r.source !== 'dm') continue
        const duty = await sessions.byId(r.duty_id)
        if ((!unfinished.includes(r.state) && +r.resolved_at >= +since) || (duty?.state === 'off' && +new Date(duty.ended_at) >= +since)) {
          found.push({ id: r.id, user_id: r.user_id, source_id: r.source_id })
        }
      }
      return found
    },
    async change(r, patch, delivery_event) {
      if (find(r.id).state !== r.state) throw handled(find(r.id))
      Object.assign(find(r.id), patch, { delivery_event })
    },
    async signalRead(id) { find(id).delivery_event = null },
    async markNotified(id, at) { const row = find(id); if (row && !row.notified_at) row.notified_at = new Date(at) },
    async speech(r, since) {
      const rows = byDuty(r.duty_id), replies = rows.filter(i => i.reply_message_id)
      return { hourly: replies.filter(i => i.resolved_at > since).length,
        acks: rows.filter(i => i.ack_at && +new Date(i.ack_at) > +since).length,
        rounds: replies.filter(i => i.source === r.source && i.thread_id === r.thread_id).length,
        introduced: rows.some(i => (i.reply_message_id || i.ack_message_id) && i.source === r.source &&
          (r.group_id ? r.group_id === i.group_id : r.from_id === i.from_id)) }
    },
    close: (id, patch) => sessions.close(id, patch),
    async skipOnClose(id, at) {
      for (const row of byDuty(id)) {
        if (row.state !== 'pending' && row.state !== 'claimed') continue
        const route = routes.get(row.id)
        const delivery_event = route?.duty_id === id && route.item_id !== id ? 'cancel' : null
        Object.assign(row, { state: 'skipped', resolved_at: at, note: DUTY_STOPPED_NOTE, delivery_event })
      }
    },
    async counts(id) {
      const result = empty()
      for (const r of byDuty(id)) { const k = countKey(r); if (k in result) result[k]++ }
      return result
    },
    async tally(id) {
      const rows = byDuty(id)
      return { total: rows.length, answered: rows.filter(r => r.state === 'escalated' && r.owner_answered_at).length,
        own: rows.filter(r => r.state === 'owner_handled').length }
    },
    async list(uid, states, limit, before) {
      return all.filter(r => r.user_id === uid && (!states.length || states.includes(r.state)) &&
        (!before || +r.created_at < +before.date || (+r.created_at === +before.date && before.id && r.id < before.id)))
        .sort((a, b) => b.created_at - a.created_at || b.id.localeCompare(a.id)).slice(0, limit).map(r => ({ ...r }))
    },
    async locked(id, fn, nested) {
      const run = async () => fn(api, await sessions.byId(id), { memory: true })
      if (nested) return run()
      const work = memory.tail.then(run)
      memory.tail = work.catch(() => {})
      return work
    },
  }
  return api
}

/**
 * `original(me, rows)` says, for each item, whether its original is still there for its person: a Map from the item's
 * id to { body } or { gone: 'recalled' | 'left' }. Every way out of here that would tell of an item (the list, a
 * wait's events and holding, the notices) asks it first, and an item whose original has gone is closed as such.
 * `context(me, row, limit)` is one item's original with what came before it: { original: { body } | { gone }, before:
 * [{ from: { id, name }, text, at, duty }] }, oldest first.
 * `personOf(id)` is the person an item belongs to, for the minute check, which has no one at hand.
 */
export function createDutyItemService({ ledger, sessions, must, availableFor, enabled, original, context, ownGoal, rules, deliver, promised, notifier, now, log, personOf }) {
  // The item something is to be put with, under the duty's lock. head() may read what the transaction saw before the
  // duty was locked (an incoming message's own transaction, under REPEATABLE READ, reads the candidates first): the one
  // it names is read again as it is now (a current read), and only one that still waits unanswered is gone with.
  // Otherwise nothing is put with anything: the message is an item of its own, as usual.
  async function headOf(db, ...args) {
    const id = await db.head(...args)
    return id && standsAsHead(await db.current(id)) ? id : null
  }
  async function capture(msg, connection) {
    // What a duty said itself is nobody's item and nobody's own answer: two duties never talk to each other.
    if (!enabled || msg.duty || msg.dutyGroup || msg.system || msg.from === SYSTEM.id || /^(app|bot):/.test(msg.from)) return
    const ids = msg.source === 'dm' ? [msg.from, msg.to] : msg.members
    const ownReply = !msg.agent && (msg.source === 'dm' || Boolean(msg.parent))
    const candidates = await ledger.candidates(ids, connection, ownReply ? msg : null)
    let thread
    let groupTaskUpdated = false
    for (const duty of candidates.sort((a, b) => a.id.localeCompare(b.id))) {
      const owner = duty.user_id
      if (+msg.at < +new Date(duty.started_at) || msg.groupId === duty.group_id) continue
      const selfDuty = msg.source === 'group' && msg.selfDuty === true && !msg.agent && msg.from === owner && msg.mentions?.includes(owner)
      if (msg.from === owner && !selfDuty) {
        if (ownReply) {
          await ledger.locked(duty.id, async (db, row) => {
            if (!row || msg.groupId === row.group_id) return
            // The person answered something there themself: from now on what comes in goes on as usual again, even
            // within the hour the limit holds the duty.
            if (await db.cancel(row, msg) && row.state === 'on') await db.uncap(row.id)
          }, connection)
        }
        continue
      }
      const excluded = typeof duty.exclude_groups_json === 'string' ? JSON.parse(duty.exclude_groups_json) : duty.exclude_groups_json
      if (msg.source === 'group' && excluded?.includes(msg.groupId)) continue
      const watch = typeof duty.watch_groups_json === 'string' ? JSON.parse(duty.watch_groups_json) : duty.watch_groups_json
      if (msg.tasks?.includes(owner) && await msg.seatOwns?.(owner)) continue
      // A task handed over in a private conversation is a task as one in a group is.
      const why = msg.nudge ? (owner === msg.to ? (msg.source === 'dm' ? 'dm' : 'mention') : null) : msg.source === 'dm' ? msg.task ? 'task' : 'dm' : msg.tasks?.includes(owner) ? 'task' : msg.mentions?.includes(owner) ? 'mention'
        : msg.parentOwner === owner ? 'reply' : watch?.includes(msg.groupId) ? 'watch' : null
      if (!why || (msg.side && why === 'watch')) continue
      thread ??= msg.nudge ? `nudge:${msg.id}` : msg.source === 'dm' ? msg.from : await msg.thread()
      await ledger.locked(duty.id, async (db, row, c) => {
        if (row?.state !== 'on') return
        if (selfDuty && msg.parent) {
          const prior = await db.openGroupItem(row.id, msg.groupId, msg.parent)
          if (prior && !prior.owner_answered_at && +new Date(prior.created_at) <= +new Date(msg.at)) {
            const cancel = isDispatch(row) ? Boolean(await db.routeFor(prior.id)) : handedOver(prior)
            await db.change(prior, { state: 'skipped', note: 'duty.note.newOwnerRequest', resolved_at: msg.at }, cancel ? 'cancel' : null)
            await release(db, prior, msg.at)
          }
        }
        // The duty reached its hourly limit not long ago: this waits for the person, with the others so kept
        // (DUTY_HELD_ASK), unsaid and untold one by one. Otherwise, the same colleague going on in a conversation where
        // something of theirs still waits for the person: this goes with it, unsaid and untold (DUTY_FOLLOW_ASK), until
        // the person has answered that or said something there themself. Something urgent, a task, or what someone
        // else says in the same reply chain never goes with anything: it is handed to the agent as usual.
        const held = capped(row, new Date(now()))
        const head = !held && mergeable({ urgent: msg.urgent, why }) ? await headOf(db, row.id, msg.source, thread, null, msg.from) : null
        const item = { id: randomUUID(), user_id: owner, duty_id: row.id, source: msg.source, source_id: msg.id,
          state: head || held ? 'escalated' : 'pending', why, urgent: Number(Boolean(msg.urgent)), preview: clip(msg.body, 200),
          from_id: msg.from, from_name: msg.name, group_id: msg.groupId ?? null, seq: msg.seq ?? null, created_at: msg.at,
          ...(head ? { ask: DUTY_FOLLOW_ASK, escalated_at: msg.at, follows: head } : held ? { ask: DUTY_HELD_ASK, escalated_at: msg.at, capped_at: msg.at } : {}) }
        const meta = { group_name: msg.groupName ?? null, thread_id: thread, delivery_event: head || held ? null : 'new' }
        const dispatch = isDispatch(row)
        if (dispatch) {
          meta.thread_key = why === 'task' ? `task:${msg.source === 'dm' ? msg.taskId ?? msg.id : msg.id}`
            : msg.source === 'dm' ? (msg.nudge ? thread : await dmThreadKey(db, item, msg)) : `group:${msg.groupId}:${thread}`
        }
        if (held && (why === 'task' || item.source === 'dm')) {
          // The task's line is said for the person, in their language (nobody asked: as the person is kept).
          const locale = readerLocale(await Promise.resolve().then(() => personOf?.(owner)).catch(() => null))
          const inserted = await db.insert(item, meta, () => deliver({ kind: 'user', id: owner }, item, {
            state: 'escalated', body: null, note: item.source === 'dm' ? t(locale, 'duty.reply.handed') : ack(locale), mark: { id: row.id, item: item.id, agent: row.agent },
          }, c))
          if (inserted && item.source === 'group') groupTaskUpdated = true
        } else await db.insert(item, meta)
      }, connection)
    }
    return groupTaskUpdated
  }

  // Looks at the originals of these items, outside any duty lock (a group is locked before its duty, never after).
  // Items already found gone are not looked at again.
  async function look(me, rows) {
    const wanted = [...new Map(rows.filter(r => r && r.user_id === me.id && !cleared(r)).map(r => [r.id, r])).values()]
    return wanted.length ? original(me, wanted) : new Map()
  }
  // An item whose original has gone: what it said is forgotten (in the store as well): its preview, and what the agent
  // wrote of it (the question and suggestion put to the person, its reason), which retold the original. One not yet
  // settled is settled as skipped with why, and a leader that was handed it is told to drop it (duty-cancel). Nor is
  // the person told of it any more: a notice of it that never went out is not owed (notified_at).
  async function forget(db, r, reason, at, dispatch = false) {
    if (cleared(r)) return
    const said = { preview: null, ask: null, suggest: null, note: GONE[reason] ?? GONE.recalled,
      ...(['escalated', 'declined'].includes(r.state) && !r.notified_at ? { notified_at: at } : {}) }
    if (unfinished.includes(r.state)) {
      // A dispatch item is told off whether or not it was routed: the page lists those still waiting to be handed out.
      const wasRouted = async row => dispatch ? Boolean(await db.routeFor(row.id)) : handedOver(row)
      await db.change(r, { state: 'skipped', resolved_at: at, ...said }, await wasRouted(r) ? 'cancel' : null)
      // What was put with it goes with it: gone too once the person left the group; otherwise dropped (FOLLOW_GONE),
      // unless the person already answered it, which then stands on its own.
      if (!r.follows) {
        for (const f of await db.followers(r.duty_id, r.id)) {
          if (reason === 'left') await forget(db, f, reason, at, dispatch)
          else if (f.owner_answered_at) await db.change(f, { follows: null, ask: DUTY_RELEASED_ASK }, f.delivery_event ?? null)
          else await db.change(f, { state: 'skipped', resolved_at: at, note: FOLLOW_GONE }, await wasRouted(f) ? 'cancel' : null)
        }
      }
    } else {
      await db.change(r, said, r.delivery_event ?? null)
    }
  }
  // The item these were put with is settled by the person's decision: each waits for them on its own from now on,
  // and one not answered yet is handed to them now (told of, and reminded of, from this moment).
  async function release(db, head, at) {
    for (const f of await db.followers(head.duty_id, head.id)) {
      await db.change(f, { follows: null, ask: DUTY_RELEASED_ASK, ...(f.owner_answered_at ? {} : { escalated_at: at }) }, f.delivery_event ?? null)
    }
  }
  async function closeElsewhere(db, duty, row, reason, at) {
    if (duty.state !== 'on' || row.source !== 'dm' || !unfinished.includes(row.state) || row.owner_answered_at) return false
    // As forget does: a dispatch item is told off once the dispatcher has it on its page, routed or not.
    const cancel = isDispatch(duty) ? Boolean(await db.routeFor(row.id)) : handedOver(row)
    await db.change(row, { state: 'skipped', resolved_at: at, note: elsewhereNotes[reason] }, cancel ? 'cancel' : null)
    await release(db, row, at)
    return true
  }

  async function settledElsewhere(me, messageId, reason) {
    if (!Object.hasOwn(elsewhereNotes, reason) || !await availableFor(me)) return
    const latest = await sessions.latest(me.id)
    if (latest?.state !== 'on') return
    await ledger.locked(latest.id, async (db, duty) => {
      if (duty?.state !== 'on' || duty.user_id !== me.id) return
      const at = new Date(now())
      for (const row of await db.openDirect(duty.id, me.id, messageId)) await closeElsewhere(db, duty, row, reason, at)
    })
  }

  async function settleLocked(db, duty, me, seen, at) {
    if (!duty) return false
    let changed = false
    for (const [id, found] of seen) {
      if (!found.gone && !found.settledElsewhere) continue
      const row = await db.item(id, me.id)
      if (row?.duty_id !== duty.id) continue
      if (found.gone && !cleared(row)) {
        await forget(db, row, found.gone, at, isDispatch(duty))
        changed = true
      } else if (found.settledElsewhere && await closeElsewhere(db, duty, row, found.settledElsewhere, at)) changed = true
    }
    return changed
  }

  async function settle(me, rows, seen) {
    const affected = new Map()
    for (const row of rows) {
      const found = seen.get(row.id)
      if (!found?.gone && !(found?.settledElsewhere && unfinished.includes(row.state))) continue
      if (!affected.has(row.duty_id)) affected.set(row.duty_id, new Map())
      affected.get(row.duty_id).set(row.id, found)
    }
    let changed = false
    const at = new Date(now())
    for (const [id, found] of affected) {
      if (await ledger.locked(id, (db, duty) => settleLocked(db, duty, me, found, at))) changed = true
    }
    return changed
  }

  async function statusHolding(me, duty) {
    const direct = await ledger.openDirect(duty.id, me.id)
    await settle(me, direct, await look(me, direct))
    return (await ledger.holding(duty.id)).filter(row => !cleared(row)).map(row => ({ id: row.id }))
  }

  async function findItem(db, me, id, duty) {
    if (typeof id !== 'string' || !id) return null
    const row = await db.item(id, me.id)
    if (row || duty?.state !== 'on' || !itemPrefix.test(id)) return row
    const matches = await db.byPrefix(duty.id, me.id, id.toLowerCase())
    if (matches.length > 1) throw appError('DUTY_INVALID', 400, null, { key: 'duty.invalid.ambiguousPrefix' })
    return matches[0] ?? null
  }

  async function keyedLead(me, goalId, agent, session, key) {
    const duty = await sessions.latest(me.id)
    if (duty?.state !== 'on' || duty.goal_id !== goalId || duty.agent !== agent || duty.session !== session) return null
    if (!dutyKeyMatches(duty.lead_key_hash, key)) return null
    return { id: duty.id, goalId, agent, session, keyHash: duty.lead_key_hash }
  }
  async function leadFor(me, goalId, agent, session, key) {
    return await availableFor(me) ? keyedLead(me, goalId, agent, session, key) : null
  }
  // For a wait on a duty's goal (group-goals.mjs): whether it comes from the duty's leader, with its key. Only then
  // does it keep the leader alive. Null when duties are not open to this person: there is nothing to tell by.
  async function proves(me, goalId, agent, session, key) {
    return await availableFor(me) ? Boolean(await keyedLead(me, goalId, agent, session, key)) : null
  }

  async function wait(me, lead, peek) {
    // Resolve the originals outside the duty lock: a source group write locks its group before its duty.
    // Re-read the delivery state under lock, so two waiters can look at an original but only one claims it.
    const told = (await ledger.waiting(lead.id)).filter(r => r.delivery_event !== 'cancel')
    const seen = await look(me, [...told, ...await ledger.holding(lead.id)])
    // What the leader is told to do, in the language of the person whose agent it is.
    const locale = readerLocale(me)
    return ledger.locked(lead.id, async (db, duty) => {
      const events = [], holding = []
      if (duty?.state !== 'on' || duty.user_id !== me.id || duty.agent !== lead.agent || duty.session !== lead.session ||
        duty.goal_id !== lead.goalId || duty.lead_key_hash !== lead.keyHash) return { events, holding }
      const at = new Date(now())
      // What was found gone is forgotten first; only that is read again here, item by item.
      await settleLocked(db, duty, me, seen, at)
      for (const r of await db.waiting(duty.id)) {
        if (r.delivery_event === 'new') {
          const body = seen.get(r.id)?.body
          // Came in after the originals were looked at: handed over on the next round.
          if (typeof body !== 'string') continue
          const direction = t(locale, r.urgent ? 'duty.how.urgent' : DIRECTIONS[r.why])
          events.push({ type: 'duty', itemId: r.id, source: r.source, why: r.why, urgent: Boolean(r.urgent), messageId: r.source_id,
            ...(r.group_id ? { groupId: r.group_id, groupName: r.group_name, seq: Number(r.seq) } : {}),
            from: { id: r.from_id, name: r.from_name }, text: body, attachments: seen.get(r.id).attachments ?? [],
            how: t(locale, 'duty.how.event', { direction, rule: dutyEventRule(locale) }) })
          if (!peek) await db.change(r, { state: 'claimed' }, null)
        } else {
          events.push(r.delivery_event === 'answer' ? { type: 'duty-answer', itemId: r.id, text: r.owner_answer, how: t(locale, 'duty.how.answer') } : { type: 'duty-cancel', itemId: r.id })
          if (!peek) await db.signalRead(r.id)
        }
      }
      // Each time again, so that a leader whose last answer was lost still has what it holds: an item decided by the
      // person comes with the decision, until the leader has said it.
      for (const r of await db.holding(duty.id)) {
        // Only what was just looked at and is still there; one taken meanwhile by another wait is told next round.
        // The whole of it is read with GET duty/items/:id (detail).
        const body = seen.get(r.id)?.body
        if (cleared(r) || typeof body !== 'string') continue
        holding.push({ itemId: r.id, messageId: r.source_id, attachments: seen.get(r.id).attachments ?? [], source: r.source, from: { id: r.from_id, name: r.from_name },
          ...(r.group_id ? { groupName: r.group_name } : {}), preview: clip(body, HELD_PREVIEW_MAX),
          ...(r.state === 'escalated' ? { answered: true, ownerAnswer: r.owner_answer } : {}) })
      }
      return { events, holding }
    })
  }

  async function dispatchEvents(me, row, since, device = null) {
    const rows = await ledger.dispatchItems(row.id, me.id, since)
    const seen = await look(me, rows.filter(r => r.delivery_event !== 'cancel'))
    return ledger.locked(row.id, async (db, duty) => {
      if (duty?.state !== 'on' || duty.user_id !== me.id || !isDispatch(duty)) return null
      // Taken over by another computer during a long poll: told so at once.
      const owner = await db.deviceOf(duty.id)
      if (owner !== null && owner !== device) return 'taken_over'
      const at = new Date(now())
      await settleLocked(db, duty, me, seen, at)
      const events = []
      for (const r of await db.dispatchItems(duty.id, me.id, since)) {
        const assignment = { itemId: r.id, threadKey: r.thread_key, agent: r.agent, session: r.session }
        const origin = { messageId: r.source_id, from: { id: r.from_id, name: r.from_name } }
        // Taken back, or answered by the person there themself: routed or not, so the page takes it off its list too.
        // What it said is not told any more (its preview may be cleared).
        if (r.delivery_event === 'cancel' && sinceOrAll(r.resolved_at, since)) {
          events.push({ type: 'duty-cancel', ...assignment, ...origin })
          continue
        }
        const body = seen.get(r.id)?.body
        if (cleared(r) || typeof body !== 'string') continue
        const said = { ...origin, preview: clip(body, 40) }
        // Routed without a session and not taken by one yet: shown every round, with since when, until a session takes it.
        // After DUTY_UNCLAIMED_MS the dispatcher may route it again.
        if (r.routed_at && r.session == null && unfinished.includes(r.state)) {
          events.push({ type: 'duty-unclaimed', itemId: r.id, threadKey: r.thread_key, agent: r.agent, routedAt: r.routed_at,
            stale: +at - +new Date(r.routed_at) >= DUTY_UNCLAIMED_MS, ...said })
        }
        // Answered and not handed to any session yet: told every round until it is routed, whatever the cursor.
        if (r.delivery_event === 'answer' && (!r.routed_at || sinceOrAll(r.owner_answered_at, since))) {
          events.push({ type: 'duty-answer', ...assignment, text: r.owner_answer, ...said })
        } else if (r.state === 'pending' && !r.routed_at) {
          events.push({ type: 'duty', itemId: r.id, source: r.source, why: r.why, urgent: Boolean(r.urgent),
            from: { id: r.from_id, name: r.from_name }, ...(r.group_id ? { groupId: r.group_id, groupName: r.group_name } : {}),
            messageId: r.source_id, attachments: seen.get(r.id).attachments ?? [], threadKey: r.thread_key, preview: clip(body, 40), createdAt: r.created_at })
        }
      }
      return events
    })
  }

  // The minute check (duty.mjs tick): what an item session took and never settled within DUTY_STUCK_MS. One the person has
  // not decided is handed to them, and the session's key is void at once: were it to wake up later, what it had in mind
  // must not go out beside the person's own answer. One they have decided is not put to them again: it is let go, and the
  // dispatcher routes it to another session. Under the duty's lock, as a reply is: whichever comes second finds it settled.
  async function releaseStuck(duty) {
    if (!isDispatch(duty)) return 0
    const before = new Date(now() - DUTY_STUCK_MS), answeredSince = new Date(now() - DUTY_ANSWER_RESEND_MS)
    if (!(await ledger.stuck(duty.id, before, answeredSince)).length) return 0
    return ledger.locked(duty.id, async (db, fresh) => {
      if (fresh?.state !== 'on') return 0
      const found = await db.stuck(fresh.id, before, answeredSince)
      for (const r of found) {
        const answered = r.state === 'escalated'
        if (!answered) await db.change(r, { state: 'escalated', ask: DUTY_STUCK_ASK, escalated_at: new Date(now()) }, null)
        await db.releaseRoute(r.id, !answered)
      }
      return found.length
    })
  }

  async function route(me, id, input) {
    await must(me)
    fields(input, ['agent', 'session', 'device', 'dispatchEpoch'])
    // session may be left out: the item then waits for the first session that comes with its key (assignedTo).
    const { agent, dispatchEpoch } = input
    const device = dispatchDevice(input.device)
    if (dispatchEpoch !== undefined && (typeof dispatchEpoch !== 'string' || !/^[0-9a-f]{16}$/i.test(dispatchEpoch))) {
      throw appError('DUTY_INVALID', 400)
    }
    const session = input.session ?? null
    if (!DUTY_LEAD_AGENTS.has(agent) || (session !== null && (typeof session !== 'string' || !session.trim() || [...session].length > 255))) {
      throw appError('DUTY_INVALID', 400, null, { key: 'duty.invalid.assignment' })
    }
    const assertDispatch = row => {
      if (row?.state !== 'on' || row.user_id !== me.id) throw appError('DUTY_OFF', 409)
      if (!isDispatch(row)) throw dutyModeConflict()
    }
    const latest = await sessions.latest(me.id)
    assertDispatch(latest)
    return ledger.locked(latest.id, async (db, duty) => {
      assertDispatch(duty)
      if (dispatchEpoch !== undefined && dispatchEpoch.toLowerCase() !== dispatchEpochOf(duty)) {
        throw appError('DUTY_DISPATCH_STALE', 409)
      }
      if (device !== null) {
        const owner = await db.deviceOf(duty.id)
        if (owner !== null && owner !== device) throw appError('DUTY_DISPATCH_TAKEN_OVER', 409)
      }
      const r = await findItem(db, me, id, duty)
      if (!r || r.duty_id !== duty.id) throw appError('DUTY_ALREADY_HANDLED', 409)
      const assignment = await db.routeFor(r.id)
      // Anything not settled may be routed (again): taken, handed to the person, or answered by them and waiting to be
      // said. A new key replaces the old one, so the session routed before can do nothing more with it.
      if (!assignment || !unfinished.includes(r.state)) throw handled(r)
      const patch = r.state === 'pending' ? { state: 'claimed' } : {}
      if (r.state === 'pending') await db.change(r, patch, null)
      // The item's own key: handed out here once, kept only as its hash; routing again replaces it, so the old one is void.
      const itemKey = randomBytes(32).toString('hex')
      await db.setRoute(r.id, agent, session, new Date(now()), dutyKeyHash(itemKey))
      return { item: view({ ...r, ...patch }), itemKey, threadKey: assignment.thread_key }
    })
  }

  // The session an item was routed to proves itself with the item's key (header X-Dazi-Duty-Item-Key), as a leader
  // does with its duty key; the agent and session it names must match the routing as well.
  // For the desktop client, before it starts a session on the page's word: whether this key is the one handed out for
  // this person's item, the item is not settled, and their dispatch duty is on. Reads only: binds nothing, changes
  // nothing, is no heartbeat. { ok: true, threadKey, messageId, agent, session, state, answered } or { ok: false, reason: 'dispatch_off' | 'bad_key' | 'settled' }.
  async function check(me, id, itemKey) {
    // Duties not open to this person (switched off, or out of the pilot): nothing of theirs is on.
    if (!await availableFor(me)) return { ok: false, reason: 'dispatch_off' }
    const duty = await sessions.latest(me.id)
    if (!isDispatch(duty) || duty.state !== 'on') return { ok: false, reason: 'dispatch_off' }
    const row = typeof id === 'string' && id ? await ledger.item(id, me.id) : null
    const assignment = row?.duty_id === duty.id ? await ledger.routeFor(row.id) : null
    if (!assignment?.routed_at || !dutyKeyMatches(assignment.key_hash, itemKey)) return { ok: false, reason: 'bad_key' }
    if (!unfinished.includes(row.state)) return { ok: false, reason: 'settled' }
    // What the client goes by from here on, as the service itself has it, never as the page said it: the item's thread,
    // its original message, the client it was routed to, and the session that took it (null while none has). state and
    // answered: escalated and not answered waits for the person, so its session is not to be asked to get on with it.
    return { ok: true, threadKey: assignment.thread_key, messageId: row.source_id, agent: assignment.agent, session: assignment.session ?? null,
      state: row.state, answered: Boolean(row.owner_answered_at) }
  }

  // Routed without a session, the first session that comes with the key and the agent routed takes it (bound under the
  // duty's lock, and only while none has: two at once, one gets it); from then on only that one.
  // row: the item as read under the lock; one settled meanwhile is taken by no session. defer: the caller binds (bind)
  // once what it does has gone through, so a request that fails takes nothing.
  async function assignedTo(db, row, agent, session, itemKey, { defer = false } = {}) {
    const id = row.id
    const assignment = await db.routeFor(id)
    const refused = () => appError('DUTY_NOT_LEAD', 409, null, { key: row.source === 'dm' && !row.owner_answered_at ? 'duty.dispatch.dmWrongSession' : 'duty.dispatch.wrongSession' })
    if (!assignment?.routed_at || typeof agent !== 'string' || typeof session !== 'string' || !session.trim() || [...session].length > 255 ||
      assignment.agent !== agent || !dutyKeyMatches(assignment.key_hash, itemKey) || session.includes(itemKey)) throw refused()
    if (assignment.session == null) {
      if (!unfinished.includes(row.state)) throw refused()
      const bind = async () => { if (!await db.bindSession(id, session, assignment.key_hash, new Date(now()))) throw refused() }
      if (defer) return { ...assignment, session, bind }
      await bind()
      return { ...assignment, session }
    }
    if (assignment.session !== session) throw refused()
    return assignment
  }

  async function list(me, query = {}) {
    await must(me)
    const states = String(query.state || '').split(',').map(s => s.trim()).filter(Boolean)
    const limit = Number(query.limit ?? 50)
    if (states.some(s => !Object.hasOwn(HANDLED, s)) || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw appError('DUTY_INVALID', 400, null, { key: 'duty.invalid.filter' })
    let before
    if (query.before) {
      if (typeof query.before !== 'string') throw appError('DUTY_INVALID', 400, null, { key: 'duty.invalid.before' })
      const r = await ledger.item(query.before, me.id)
      before = r ? { id: r.id, date: r.created_at } : { date: new Date(query.before) }
      if (!Number.isFinite(+before.date)) throw appError('DUTY_INVALID', 400, null, { key: 'duty.invalid.before' })
    }
    let rows = await ledger.list(me.id, states, limit, before)
    // Whatever has gone from where it was said is closed as such first, then the page is read again.
    if (await settle(me, rows, await look(me, rows))) rows = await ledger.list(me.id, states, limit, before)
    const locale = readerLocale(me)
    return { items: rows.map(row => view(row, locale)) }
  }

  // For the notices: whether this item may still be told of to its person. One whose original has gone is closed as
  // such here, the way the list and the wait close it.
  async function stillVisible(ownerId, itemId, state) {
    const row = await ledger.item(itemId, ownerId)
    if (!row || cleared(row)) return false
    if (state === 'replied' ? row.state !== 'replied' : row.state !== 'escalated' && row.state !== 'declined') return false
    const me = personOf ? await personOf(ownerId) : { kind: 'user', id: ownerId, name: ownerId }
    if (!me) return false
    const seen = await look(me, [row])
    const found = seen.get(row.id)
    if (found?.gone) {
      await settle(me, [row], seen)
      return false
    }
    if (found?.settledElsewhere && unfinished.includes(row.state) && !row.owner_answered_at) {
      await settle(me, [row], seen)
      const latest = await ledger.item(itemId, ownerId)
      return Boolean(latest && !cleared(latest) && (latest.state === 'escalated' || latest.state === 'declined'))
    }
    return true
  }

  // key: the duty key the request came with (header X-Dazi-Duty-Key). Only the leader's own settles an item;
  // the person answers from the panel without one.
  async function act(me, itemNumber, action, input, { key = null, itemKey = null } = {}) {
    await must(me)
    const owner = action === 'answer'
    // Whoever acts is the person or their agent: what is said for them, and the item it answers, are in their language.
    const locale = readerLocale(me)
    const keys = { reply: ['text', 'note'], escalate: ['ask', 'suggest', 'urgent', 'credential'], decline: ['reason'], skip: ['why'], answer: ['text'] }
    // Words only: nothing else (files, attachments) goes out from an agent nobody is watching.
    fields(input, [...keys[action], ...(owner ? [] : ['agent', 'session'])])
    if ('urgent' in input && typeof input.urgent !== 'boolean') throw appError('DUTY_INVALID', 400)
    if ('credential' in input && typeof input.credential !== 'boolean') throw appError('DUTY_INVALID', 400)
    if (action === 'escalate' && input.credential) input = { ...input, ask: t(locale, 'duty.ask.requestedCredential'), suggest: null, urgent: true }
    const latest = await sessions.latest(me.id)
    let itemKeyRemoved = false
    if (!owner && isDispatch(latest) && typeof itemKey === 'string' && /^[0-9a-f]{64}$/.test(itemKey)) {
      input = { ...input }
      for (const field of keys[action]) {
        if (typeof input[field] !== 'string' || !input[field].includes(itemKey)) continue
        input[field] = dutyItemKeyRemoved(locale)
        itemKeyRemoved = true
      }
    }
    const verify = duty => {
      if (owner && duty?.state !== 'on') throw appError('DUTY_OFF', 409)
      if (!owner && (duty?.state !== 'on' || !dutyKeyMatches(duty.lead_key_hash, key) ||
        (input.agent !== undefined && input.agent !== duty.agent) || (input.session !== undefined && input.session !== duty.session))) throw notLead()
    }
    if (owner || !isDispatch(latest)) verify(latest)
    else if (latest.state !== 'on') throw notLead()
    const source = await findItem(ledger, me, itemNumber, latest)
    if (!source) throw appError('DUTY_NOT_FOUND', 404)
    const id = source.id
    if (source.source === 'dm') await settle(me, [source], await look(me, [source]))
    const result = await ledger.locked(latest.id, async (db, duty, c) => {
      const dispatch = isDispatch(duty)
      if (owner || !dispatch) verify(duty)
      else if (duty.state !== 'on' || duty.user_id !== me.id) throw notLead()
      const r = await db.item(id, me.id)
      if (!r) throw appError('DUTY_NOT_FOUND', 404)
      if (r.duty_id !== duty.id) throw appError(owner ? 'DUTY_OFF' : 'DUTY_NOT_LEAD', 409, null, { key: 'duty.off.itemEnded' })
      const at = new Date(now())
      if (owner) {
        if (r.state !== 'escalated' || r.owner_answered_at) throw handled(r)
        const patch = { owner_answer: words(input.text), owner_answered_at: at }
        await db.change(r, patch, 'answer')
        // The person is back: from now on what comes in goes on as usual again, even within the hour the limit holds.
        await db.uncap(duty.id)
        return { item: view({ ...r, ...patch }, locale) }
      }
      const assignment = dispatch ? await assignedTo(db, r, input.agent, input.session, itemKey, { defer: true }) : null
      // The person's own decision, said once by the leader under the original (or, when it needs no saying, set aside
      // with skip): theirs, not the leader's speech.
      const decided = ['reply', 'skip'].includes(action) && r.state === 'escalated' && Boolean(r.owner_answered_at)
      if (r.state !== 'claimed' && !decided) throw handled(r)
      let limited = false, body, follows = null, held = false, reached = false, quiet = false
      const patch = {}
      if (action === 'skip') Object.assign(patch, { state: 'skipped', note: words(input.why, true), resolved_at: at })
      else {
        // The goal may have committed its close even if the subsequent duty-close callback failed.
        const goal = dispatch ? { running: true } : await ownGoal(duty, +at, c)
        if (!goal) throw notLead()
        if (!goal.running) {
          const { endedAt } = await closeLocked(db, duty, 'goal_closed', '', null, locale)
          return { ended: true, endedAt }
        }
        const stats = await db.speech(r, new Date(+at - GOAL_SPEECH_WINDOW_MS))
        const holding = capped(duty, at)
        if (action === 'reply' && credentialLike(words(input.text))) {
          if (decided) throw appError('DUTY_REPLY_CREDENTIAL', 400)
          // Never persist the proposed secret, even as a suggestion for the owner.
          action = 'escalate'
          input = { ask: t(locale, 'duty.ask.credential'), urgent: true }
        }
        if (action === 'reply') {
          body = words(input.text)
          if (!decided && replyPromisesLater(body)) throw appError('DUTY_REPLY_PROMISES_LATER', 400)
          // Held for the hour from when the limit was reached (cap_at), however many of the replies before it have
          // left the last hour since: the same hour that holds what comes in, so a reply never goes out earlier.
          const hourly = !decided && (holding || stats.hourly >= DUTY_REPLY_HOURLY_LIMIT)
          limited = hourly || (!decided && stats.rounds >= DUTY_REPLY_ROUND_LIMIT)
          // The hourly limit reached: this, and whatever comes in for an hour from now, waits for the person with
          // nothing said and nobody told one by one; the person is told of them together (notifier.capped).
          held = hourly
          reached = hourly && !holding
        } else held = holding
        // Within that hour what the leader took earlier goes by the same rule when it hands it to the person or
        // refuses it: nothing said, and kept as held (capped_at), so the summary of the hour counts it. One refused is
        // still told of on its own as well (below): someone asked for something sensitive, and the person hears of
        // that at once.
        if (action === 'escalate' || limited) {
          // Handed to the person by the limit on rounds while something else of this colleague's still waits for them
          // in this conversation: it goes with that one, the way a message that comes in then does (capture). Asked for
          // by the agent, it is a matter of its own, and the person is told of it.
          follows = limited && !held && mergeable(r) ? await headOf(db, r.duty_id, r.source, r.thread_id, r.id, r.from_id) : null
          // Whatever the person already decided stays: only the question is put to them again.
          Object.assign(patch, follows ? { state: 'escalated', ask: DUTY_FOLLOW_ASK, suggest: null, escalated_at: at, follows }
            : { state: 'escalated', ask: limited ? DUTY_LIMIT_ASK : words(input.ask),
              suggest: words(input.suggest, true), escalated_at: at, ...(input.urgent ? { urgent: true } : {}), ...(held ? { capped_at: at } : {}) })
          quiet = r.source === 'dm' && !input.credential
          body = follows || held || quiet ? null : ack(locale)
        } else if (action === 'decline') {
          Object.assign(patch, { state: 'declined', note: words(input.reason), resolved_at: at, ...(held ? { capped_at: at } : {}) })
          body = held ? null : refusal(locale)
        } else {
          const note = words(input.note, true)
          Object.assign(patch, { state: 'replied', resolved_at: at, note: note && !credentialLike(note) ? note : null })
        }
        // The fixed sentences once in a while in one conversation (what one would say again was said just now), and
        // so many an hour in the whole duty: past that the state changes and nothing is said.
        if (body && patch.state !== 'replied' && (Number(stats.acks) >= DUTY_FIXED_PER_HOUR ||
          await db.acked(r.duty_id, r.source, r.thread_id, new Date(+at - DUTY_ACK_QUIET_MS)))) body = null
        if (body && !Number(stats.introduced)) body = `${t(locale, 'duty.reply.intro', { name: me.name })}\n${body}`
        const mark = { id: duty.id, item: id, agent: assignment?.agent ?? duty.agent }
        // A follow-up after an owner's answer already has its acknowledgement.
        if (body && (patch.state !== 'escalated' || !r.ack_message_id)) {
          const message = await deliver(me, r, { body, mark, state: patch.state }, c)
          if (patch.state === 'replied') patch.reply_message_id = message.id
          else Object.assign(patch, { ack_message_id: message.id, ack_at: at })
        } else if ((r.why === 'task' || (quiet && patch.state === 'escalated')) && ['escalated', 'declined'].includes(patch.state) && !r.ack_message_id) {
          // Nothing is said (a fixed sentence held back by its limits, or the hour the limit holds): the task the
          // original hands the person still goes with the item's state, working or declined, as it would with the
          // sentence, in this same transaction. Only the sentence is not added.
          await deliver(me, r, { body: null, note: patch.state === 'declined' ? refusal(locale) : quiet ? t(locale, 'duty.reply.handed') : ack(locale), mark, state: patch.state }, c)
        }
      }
      await db.change(r, patch, null)
      await assignment?.bind?.()
      if (reached) await db.cap(duty.id, at)
      // Settled as the person decided: whatever was put with it waits for them on its own from now on.
      if (decided) await release(db, r, at)
      // `kept`: the item as it is kept, for the notices, which say it in the words of whoever reads them.
      return { item: view({ ...r, ...patch }, locale), kept: view({ ...r, ...patch }), limited, follows, held, reached }
    }, null, !owner && action !== 'skip' ? source?.group_id : null)
    // Reject after commit so the close and its summary survive the error response.
    if (result.ended) {
      await skipOnClose(latest.id, result.endedAt)
      throw appError('DUTY_ENDED', 409)
    }
    // One put with another is told of with that one; one the hourly limit kept, with the others so kept. Except one
    // refused within that hour: someone asked for something sensitive, which the person is told of on its own and at
    // once all the same (and once more in the hour's summary, notifier.capped).
    if (!owner && !result.follows && (!result.held || result.item.state === 'declined') && ['escalated', 'declined'].includes(result.item.state)) {
      // Told after the item is kept. Kept as told only once it went out; otherwise the minute check tells it again.
      try {
        const told = await notifier?.[result.item.state]?.(result.kept, me)
        if (told?.ok) await ledger.markNotified(id, new Date(now()))
      } catch { log('[duty] 值守事项通知发送失败') }
    }
    // The moment the limit was reached: the person is told once, with how many wait for them. Not told now, it is
    // told by the minute check.
    if (result.reached) {
      try { await notifier?.capped?.({ id: latest.id }, me) } catch { log('[duty] 值守到上限的通知发送失败') }
    }
    if (action === 'reply' && result.item?.state === 'replied' && result.item.note && !result.item.ownerAnsweredAt) {
      try { await notifier?.instant?.(result.kept, me) } catch { log('[duty] decision notice failed') }
    }
    if (result.limited) throw appError('DUTY_SPEECH_LIMIT', 429)
    let following = false
    if (owner && result.item && ownerPromisesLater(input.text)) {
      try { following = Boolean(await promised?.(me, result.item)) } catch { log('[duty] unable to track owner decision') }
    }
    return { item: result.item, ...(following ? { following } : {}), ...(itemKeyRemoved ? { itemKeyRemoved: true } : {}) }
  }
  // Only resolve a source message, never an item ID or prefix. Source visibility is
  // read outside the duty lock (group writes acquire the group lock first).
  async function messageAttachments(me, messageId, { key, itemKey, agent, session }, fileId, openFile) {
    await must(me)
    const duty = await sessions.latest(me.id)
    if (duty?.state !== 'on') throw notLead()
    const authorize = () => ledger.locked(duty.id, async (db, current) => {
      if (current?.state !== 'on' || current.user_id !== me.id) throw notLead()
      if (!isDispatch(current) && (!dutyKeyMatches(current.lead_key_hash, key) ||
        agent !== undefined && agent !== current.agent || session !== undefined && session !== current.session)) throw notLead()
      const row = await db.itemForMessage(messageId, me.id, duty.id)
      if (!row || row.source_id !== messageId || cleared(row)) throw appError('DUTY_NOT_FOUND', 404)
      if (row.state !== 'claimed' && row.state !== 'escalated') throw handled(row)
      if (isDispatch(current)) {
        const assignment = await assignedTo(db, row, agent, session, itemKey, { defer: true })
        if (assignment.bind) throw notLead() // Opening an attachment cannot claim an unbound seat.
      }
      return row
    })
    const row = await authorize()
    const source = (await look(me, [row])).get(row.id)
    if (typeof source?.body !== 'string' || source.settledElsewhere) throw appError('DUTY_NOT_FOUND', 404)
    if (fileId !== undefined) {
      if (!source.fileIds?.includes(fileId)) throw appError('DUTY_NOT_FOUND', 404)
      const file = await openFile(me, messageId, fileId)
      await authorize() // The seat or item could have ended while retrieving the file.
      return file
    }
    const fresh = await authorize()
    return { item: { id: row.id, messageId, state: fresh.state, attachments: source.attachments ?? [], fileIds: source.fileIds ?? [] } }
  }
  /**
   * One item read in full: its view with the original's whole text as it is now for its person (`text`, empty and
   * `gone: true` once the original has gone, which settles the item the way the list does), the messages before it in
   * the same private conversation or reply chain (`context`, at most CONTEXT_MAX, oldest first), and the person's
   * answer (`ownerAnswer`, in the view). `lead`: asked by the duty's leader (the Skill), which proves itself with its key
   * and reads only this duty's items; otherwise by the person themself (the panel, signed in in person).
   */
  async function detail(me, id, { lead = false, key = null, itemKey = null, agent, session } = {}) {
    await must(me)
    let duty = null
    if (lead) {
      duty = await sessions.latest(me.id)
      if (!isDispatch(duty)) {
        if (duty?.state !== 'on' || !dutyKeyMatches(duty.lead_key_hash, key) || (agent !== undefined && agent !== duty.agent) ||
          (session !== undefined && session !== duty.session)) throw notLead()
      } else if (duty.state !== 'on') throw notLead()
    }
    const dispatch = lead && isDispatch(duty)
    const read = async db => {
      const row = await findItem(db, me, id, duty)
      if (!row) throw appError('DUTY_NOT_FOUND', 404)
      if (lead && row.duty_id !== duty.id) throw appError('DUTY_NOT_LEAD', 409)
      return row
    }
    let row = dispatch ? await ledger.locked(duty.id, async (db, fresh) => {
      if (fresh?.state !== 'on' || fresh.user_id !== me.id || !isDispatch(fresh)) throw notLead()
      const row = await read(db)
      await assignedTo(db, row, agent, session, itemKey)
      return row
    }) : await read(ledger)
    const found = cleared(row) ? null : await context(me, row, CONTEXT_MAX)
    const body = found?.original?.body
    if (found?.original?.gone || found?.original?.settledElsewhere) {
      await settle(me, [row], new Map([[row.id, found.original]]))
      row = await ledger.item(row.id, me.id) ?? row
    }
    const there = typeof body === 'string'
    const references = lead && there && row.state === 'claimed'
      ? [...new Set(Array.from(body.matchAll(/\/contexts\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\b/gi), m => m[1]))].slice(0, 5) : []
    const materials = references.length && ledger.materials ? await ledger.materials(row, references) : []
    const result = { item: { ...view(row, readerLocale(me)), text: there ? body : '', gone: !there, attachments: found?.original?.attachments ?? [],
      ...(materials.length ? { materials } : {}),
      context: there ? (found.before ?? []).slice(-CONTEXT_MAX).map(m => ({ from: { id: m.from?.id ?? null, name: m.from?.name ?? '' },
        text: clip(m.text, CONTEXT_TEXT_MAX), at: m.at, duty: Boolean(m.duty) })) : [] } }
    if (dispatch) {
      const locale = readerLocale(me)
      result.rules = await rules(me)
      result.how = t(locale, 'duty.how.event', { direction: t(locale, row.urgent ? 'duty.how.urgent' : DIRECTIONS[row.why]), rule: dutyEventRule(locale) })
    }
    return result
  }
  // { summary, closed: whether this call is what turned it off, counts: what there was then }. Turned off from the
  // agent's side, the notice of that to the person is kept owed with it (stop_notice_pending: how many nobody had
  // taken), until it went out (duty.mjs stop, else the minute check in duty-notify.mjs). The summary is kept as words,
  // in `locale`: the language of the duty's person when it was turned off.
  async function skipOnClose(id, at) {
    if (!at) return
    try { await ledger.skipOnClose(id, at) }
    catch (error) { log('[duty] unfinished item cleanup failed: ' + (error?.code || 'ERROR')) }
  }

  async function stop(id, reason, added, expectedGoalId = null, locale = DEFAULT_LOCALE, at = null, check = null) {
    const { endedAt, ...result } = await ledger.locked(id, (db, row) => {
      if (row && row.state !== 'off' && check?.(row) === false) return { closed: false, stale: true }
      return closeLocked(db, row, reason, added, expectedGoalId, locale, at)
    })
    await skipOnClose(id, endedAt)
    return result
  }

  async function closeLocked(db, row, reason, added, expectedGoalId = null, locale = DEFAULT_LOCALE, at = null) {
    const startingLead = reason === 'goal_closed' && row?.state === 'starting' && !isDispatch(row) && !row.goal_id
    if (!row || row.state === 'off' || expectedGoalId && row.goal_id !== expectedGoalId && !startingLead) return { summary: row?.summary, closed: false }
    const id = row.id
    if (reason === 'not_started') {
      if (row.state !== 'starting') return { summary: row.summary, closed: false }
      await db.close(id, { end_reason: reason, ended_at: at, summary: '' })
      return { summary: '', closed: true, endedAt: at }
    }
    const n = await db.counts(id), tally = await db.tally(id)
    // Only what there was. What the person answered and the leader never said is said apart, last: nobody says it
    // now, so the person is to. That there was nothing new is said only when there was no item at all.
    const said = [['duty.summary.replied', n.replied], ['duty.summary.declined', n.declined], ['duty.summary.escalated', n.escalated],
      ['duty.summary.skipped', n.skipped], ['duty.summary.pending', n.pending], ['duty.summary.own', tally.own]]
      .filter(([, count]) => count).map(([key, count]) => t(locale, key, { count: Number(count) }))
    if (tally.answered) said.push(t(locale, 'duty.summary.answered', { count: Number(tally.answered) }))
    const closing = tally.total ? t(locale, 'duty.summary.counts', { counts: said.join(t(locale, 'duty.summary.separator')) }) : t(locale, 'duty.summary.empty')
    const summary = added ? t(locale, 'duty.summary.withNote', { summary: closing, note: added }) : closing
    const endedAt = new Date(now())
    await db.close(id, { end_reason: reason, ended_at: endedAt, summary, stop_notice_pending: reason === 'agent' ? n.pending : null })
    return { summary, closed: true, counts: n, endedAt }
  }
  return { capture, settledElsewhere, statusHolding, leadFor, proves, wait, dispatchEvents, releaseStuck, route, check, list, detail, messageAttachments, act, stop, stillVisible, ready: id => ledger.ready(id), counts: id => ledger.counts(id) }
}
