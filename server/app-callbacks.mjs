// What an app hears back from Dazi, and the pictures apps and webhook bots send:
//   - a press of a callback button on one of its cards, with what was typed into the card's inputs: the app answers
//     within three seconds with a line to show the person and, if it wants, the card to put in place of the old one;
//   - a reply someone wrote to it: handed over, nothing expected back.
// Both go to the app's callback address (https, set by its owner in the panel) as a signed POST. The address is the
// owner's to choose, so the request is made carefully: never to an address inside the server's own network, never
// following a redirect, a short time limit, a small answer. Every delivery leaves a line the owner can read.
// A reply or a group mention that did not get there (no connection, no answer in time, the app's server failed) waits
// in a queue in the database and is tried again later, five more times at most, by the instance that does the
// background work. Every try carries the same event id, so the app can tell it has had
// this one before. A press of a button is sent once only.
// Pictures are kept here too (kb_app_images): a program has no space of its own to keep files in.
import express from 'express'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns'
import http from 'node:http'
import https from 'node:https'
import { BlockList, isIP } from 'node:net'
import { cardImages, cardText, normalizeCard } from './rich-message.mjs'
import { DEFAULT_LOCALE, appError, isAppError, t } from './i18n/index.mjs'
import { isEvent, readBody, readerLocale, systemEvent, words } from './system-events.mjs'

export const CALLBACK_TIMEOUT_MS = 3000
// Nobody waits on a reply or a mention being handed over, nor on a later try of any event: the app has longer there.
export const EVENT_TIMEOUT_MS = 10_000
// After the first try, five more, each this long after the one before: about 1 minute, 5 minutes, 30 minutes, 2 hours, 6 hours.
export const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 3_600_000, 6 * 3_600_000]
// A try taken from the queue is its taker's for this long; past it (the instance went away mid-try) another may take it.
const RETRY_LEASE_MS = 2 * 60_000
const RETRY_BATCH = 20, RETRY_PARALLEL = 4
// How long the address an event gives for one of its files can be used to fetch it.
export const FILE_LINK_TTL_MS = 60 * 60_000
export const CALLBACK_ANSWER_MAX = 64 * 1024
export const APP_IMAGE_MAX = 5 * 1024 * 1024
export const APP_IMAGES_PER_DAY = 500
const ACTIONS_PER_MINUTE = 30
const TOAST_KINDS = ['success', 'info', 'error']
// What the owner reads about a delivery is kept as what happened (an event, as JSON in the record's error column) and
// said in the language of whoever reads it; a record from before, or what the network itself said, is shown as it is.
const NOTE_MAX = 300
function note(event) {
  for (let cut = 200; ; cut = Math.floor(cut / 2)) {
    const params = typeof event.params?.reason === 'string' ? { ...event.params, reason: event.params.reason.slice(0, cut) } : event.params
    const text = JSON.stringify(systemEvent(event.type, params))
    if (text.length <= NOTE_MAX) return text
    if (!cut) return JSON.stringify(systemEvent(event.type))
  }
}
const noteEvent = text => {
  if (typeof text !== 'string' || !text.startsWith('{"type":')) return null
  try { const value = JSON.parse(text); return isEvent(value) ? value : null } catch { return null }
}
/** Why a delivery failed: our own refusal (its words, kept as an event), or whatever the network said, as it said it. */
const failure = error => isAppError(error) ? note(systemEvent(error.i18nKey, error.params ?? {})) : String(error?.message ?? error).slice(0, NOTE_MAX)
// Why a queued event is not tried again once the app's own settings changed under it.
const STOPPED = { APP_NOT_FOUND: note(systemEvent('apps.event.callback.stoppedGone')), APP_DISABLED: note(systemEvent('apps.event.callback.stoppedDisabled')), APP_NO_CALLBACK: note(systemEvent('apps.event.callback.stoppedCallback')) }
/**
 * Worth another try: it never got there (no connection, no answer in time, the line broke) or the app's server failed
 * (5xx). What the app answered with 4xx or a redirect, an answer too large, and an address inside our network are not
 * tried again: the same thing would happen.
 */
export function retryableFailure(error, httpStatus) {
  if (httpStatus !== null && httpStatus !== undefined) return httpStatus >= 500
  return !['CALLBACK_INSIDE', 'CALLBACK_TOO_LARGE', 'CALLBACK_INVALID', 'CALLBACK_BAD_URL', 'ERR_INVALID_URL'].includes(error?.code)
}

export async function migrateAppCallbacks(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_app_callbacks (
    id CHAR(36) PRIMARY KEY, app_id CHAR(20) NOT NULL, type VARCHAR(32) NOT NULL, message_id CHAR(36) NULL,
    user_id VARCHAR(128) NULL, user_name VARCHAR(128) NULL, status VARCHAR(16) NOT NULL, http_status INT NULL,
    took_ms INT NOT NULL, error VARCHAR(300) NULL, created_at DATETIME(3) NOT NULL, INDEX (app_id, created_at)
  ) CHARACTER SET utf8mb4`)
  // Third batch: which event a delivery was, which try of it, when the next one is due, and whether it was the last.
  for (const column of ['event_id CHAR(36) NULL', 'attempt INT NULL', 'next_at DATETIME(3) NULL', 'final TINYINT NULL']) {
    await pool.query(`ALTER TABLE kb_app_callbacks ADD COLUMN ${column}`).catch(error => { if (error?.code !== 'ER_DUP_FIELDNAME') throw error })
  }
  // Events still to be handed over: a row while it is owed, gone once it got there or is given up on.
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_app_callback_queue (
    event_id CHAR(36) PRIMARY KEY, app_id CHAR(20) NOT NULL, type VARCHAR(32) NOT NULL, message_id CHAR(36) NULL,
    user_id VARCHAR(128) NULL, user_name VARCHAR(128) NULL, payload_json MEDIUMTEXT NOT NULL, occurred_at DATETIME(3) NOT NULL,
    attempts INT NOT NULL DEFAULT 0, next_at DATETIME(3) NOT NULL, claim CHAR(16) NULL, lease_until DATETIME(3) NULL,
    created_at DATETIME(3) NOT NULL, updated_at DATETIME(3) NOT NULL, INDEX (next_at), INDEX (app_id)
  ) CHARACTER SET utf8mb4`)
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_app_images (
    id CHAR(32) PRIMARY KEY, sender_id VARCHAR(32) NOT NULL, mime VARCHAR(32) NOT NULL, size INT NOT NULL,
    image MEDIUMBLOB NOT NULL, created_at DATETIME(3) NOT NULL, INDEX (sender_id, created_at)
  ) CHARACTER SET utf8mb4`)
  // Third batch, for cleaning pictures up (app-image-cleanup.mjs): when a card naming it was last sent, and since when
  // no message has shown it. Only added; nothing already kept is changed.
  for (const column of ['used_at DATETIME(3) NULL', 'unused_since DATETIME(3) NULL']) {
    await pool.query(`ALTER TABLE kb_app_images ADD COLUMN ${column}`).catch(error => { if (error?.code !== 'ER_DUP_FIELDNAME') throw error })
  }
  // Which messages a picture went out in: a row each, written when the card is sent or put in place of another.
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_app_image_uses (
    image_id CHAR(32) NOT NULL, message_id CHAR(36) NOT NULL, place VARCHAR(8) NOT NULL, created_at DATETIME(3) NOT NULL,
    PRIMARY KEY (image_id, message_id), INDEX (message_id)
  ) CHARACTER SET utf8mb4`)
}

export function createMemoryAppCallbackStore() {
  const callbacks = [], images = new Map(), queue = new Map(), uses = new Map()
  const usesOf = id => [...uses.values()].filter(row => row.imageId === id)
  return {
    async recordCallback(row) { callbacks.push({ ...row }) },
    async noteCallback(id, error) { const row = callbacks.find(item => item.id === id); if (row) row.error = error },
    async listCallbacks(appId, limit = 20) { return callbacks.filter(row => row.appId === appId).sort((a, b) => b.createdAt - a.createdAt).slice(0, limit).map(row => ({ ...row })) },
    async queueEvent(row) { if (queue.has(row.eventId)) throw Object.assign(new Error('duplicate'), { code: 'ER_DUP_ENTRY' }); queue.set(row.eventId, structuredClone(row)) },
    /** Takes up to `limit` events that are due and nobody holds (or whose holder's time ran out), for `claim`. */
    async claimDue(at, claim, leaseUntil, limit) {
      const due = [...queue.values()].filter(row => row.nextAt <= at && (!row.claim || row.leaseUntil < at)).sort((a, b) => a.nextAt - b.nextAt).slice(0, limit)
      for (const row of due) Object.assign(row, { claim, leaseUntil })
      return due.map(row => structuredClone(row))
    },
    async rescheduleEvent(eventId, claim, { attempts, nextAt }) { const row = queue.get(eventId); if (row?.claim === claim) Object.assign(row, { attempts, nextAt, claim: null, leaseUntil: null }) },
    async finishEvent(eventId, claim) { if (queue.get(eventId)?.claim === claim) queue.delete(eventId) },
    async queuedEvents(appId) { return [...queue.values()].filter(row => !appId || row.appId === appId).map(row => structuredClone(row)) },
    /** Keeps the picture unless this sender already has `limit` since `since`; answers whether it was kept. Nothing waits in between, so two uploads at once cannot both take the last place. */
    async addImage(row, { since, limit } = {}) {
      if (limit !== undefined && [...images.values()].filter(item => item.senderId === row.senderId && item.createdAt >= since).length >= limit) return false
      images.set(row.id, { usedAt: null, unusedSince: null, ...row }); return true
    },
    async getImage(id) { const row = images.get(id); return row ? { ...row } : null },
    async imageOwner(id) { return images.get(id)?.senderId ?? null },
    async countImagesSince(senderId, since) { return [...images.values()].filter(row => row.senderId === senderId && row.createdAt >= since).length },
    async touchImages(ids, at) { for (const id of ids) { const row = images.get(id); if (row) Object.assign(row, { usedAt: at, unusedSince: null }) } },
    async noteImageUses(rows) { for (const row of rows) { const key = `${row.imageId}\n${row.messageId}`; if (!uses.has(key)) uses.set(key, { ...row }) } },
    async imagesAfter(cursor, limit) {
      return [...images.values()].filter(row => row.id > cursor).sort((a, b) => a.id < b.id ? -1 : 1).slice(0, limit)
        .map(({ id, senderId, size, createdAt, usedAt, unusedSince }) => ({ id, senderId, size, createdAt, usedAt, unusedSince }))
    },
    async imageUses(ids) { return [...uses.values()].filter(row => ids.includes(row.imageId)).map(row => ({ ...row })) },
    async markUnused(id, at) { const row = images.get(id); if (row && !row.unusedSince) row.unusedSince = at },
    async clearUnused(id) { const row = images.get(id); if (row) row.unusedSince = null },
    /** Deletes one picture only if it is still as it was found: never sent and named nowhere (orphan), or unused since that very time. */
    async deleteImage(id, { orphan = false, unusedSince = null } = {}) {
      const row = images.get(id)
      const still = row && (orphan ? !row.usedAt && !row.unusedSince && !usesOf(id).length
        : row.unusedSince && +row.unusedSince === +unusedSince && (!row.usedAt || row.usedAt < row.unusedSince))
      if (!still) return false
      images.delete(id)
      for (const use of usesOf(id)) uses.delete(`${use.imageId}\n${use.messageId}`)
      return true
    },
  }
}

export function createAppCallbackStore(pool) {
  const callbackRow = row => ({ id: row.id, appId: row.app_id, type: row.type, messageId: row.message_id, userId: row.user_id, userName: row.user_name,
    status: row.status, httpStatus: row.http_status, tookMs: row.took_ms, error: row.error, createdAt: new Date(row.created_at),
    ...(row.attempt === null || row.attempt === undefined ? {} : { eventId: row.event_id, attempt: Number(row.attempt), nextAt: row.next_at ? new Date(row.next_at) : null, final: Boolean(row.final) }) })
  const queueRow = row => ({ eventId: row.event_id, appId: row.app_id, type: row.type, messageId: row.message_id, user: row.user_id ? { id: row.user_id, name: row.user_name } : null,
    payload: JSON.parse(row.payload_json), occurredAt: new Date(row.occurred_at), attempts: Number(row.attempts), nextAt: new Date(row.next_at),
    claim: row.claim, leaseUntil: row.lease_until ? new Date(row.lease_until) : null })
  return {
    async recordCallback(row) {
      await pool.query('INSERT INTO kb_app_callbacks SET ?', [{ id: row.id, app_id: row.appId, type: row.type, message_id: row.messageId ?? null, user_id: row.userId ?? null,
        user_name: row.userName ?? null, status: row.status, http_status: row.httpStatus ?? null, took_ms: row.tookMs, error: row.error ?? null, created_at: row.createdAt,
        ...(row.attempt ? { event_id: row.eventId, attempt: row.attempt, next_at: row.nextAt ?? null, final: row.final ? 1 : 0 } : {}) }])
    },
    async noteCallback(id, error) { await pool.query('UPDATE kb_app_callbacks SET error=? WHERE id=?', [error, id]) },
    async listCallbacks(appId, limit = 20) {
      const [rows] = await pool.query('SELECT * FROM kb_app_callbacks WHERE app_id=? ORDER BY created_at DESC LIMIT ?', [appId, limit])
      return rows.map(callbackRow)
    },
    async queueEvent(row) {
      const at = new Date()
      await pool.query('INSERT INTO kb_app_callback_queue SET ?', [{ event_id: row.eventId, app_id: row.appId, type: row.type, message_id: row.messageId ?? null,
        user_id: row.user?.id ?? null, user_name: row.user?.name ?? null, payload_json: JSON.stringify(row.payload ?? {}), occurred_at: row.occurredAt,
        attempts: row.attempts ?? 0, next_at: row.nextAt, claim: row.claim ?? null, lease_until: row.leaseUntil ?? null, created_at: at, updated_at: at }])
    },
    /**
     * Takes up to `limit` due events for `claim` in one statement: a row another instance holds (its lease still
     * running) is left alone, so two instances never hand the same try over.
     */
    async claimDue(at, claim, leaseUntil, limit) {
      await pool.query('UPDATE kb_app_callback_queue SET claim=?, lease_until=?, updated_at=? WHERE next_at<=? AND (claim IS NULL OR lease_until<?) ORDER BY next_at LIMIT ?',
        [claim, leaseUntil, new Date(), at, at, limit])
      const [rows] = await pool.query('SELECT * FROM kb_app_callback_queue WHERE claim=? ORDER BY next_at', [claim])
      return rows.map(queueRow)
    },
    async rescheduleEvent(eventId, claim, { attempts, nextAt }) {
      await pool.query('UPDATE kb_app_callback_queue SET attempts=?, next_at=?, claim=NULL, lease_until=NULL, updated_at=? WHERE event_id=? AND claim=?', [attempts, nextAt, new Date(), eventId, claim])
    },
    async finishEvent(eventId, claim) { await pool.query('DELETE FROM kb_app_callback_queue WHERE event_id=? AND claim=?', [eventId, claim]) },
    async queuedEvents(appId) {
      const [rows] = await pool.query(`SELECT * FROM kb_app_callback_queue ${appId ? 'WHERE app_id=? ' : ''}ORDER BY next_at`, appId ? [appId] : [])
      return rows.map(queueRow)
    },
    /**
     * Counting and keeping are one step for a sender: a lock by the sender's name, held on one connection, so two
     * uploads at once cannot both take the day's last place. Answers whether the picture was kept.
     */
    async addImage(row, { since, limit } = {}) {
      const insert = db => db.query('INSERT INTO kb_app_images SET ?', [{ id: row.id, sender_id: row.senderId, mime: row.mime, size: row.size, image: row.image, created_at: row.createdAt }])
      if (limit === undefined) { await insert(pool); return true }
      const connection = await pool.getConnection(), lock = `kb_app_images:${row.senderId}`
      // A connection that may still hold the lock never goes back to the pool: closing it lets the lock go.
      let clean = false
      try {
        const [[got]] = await connection.query('SELECT GET_LOCK(?, 10) AS ok', [lock])
        if (Number(got.ok) !== 1) clean = true
        if (Number(got.ok) !== 1) throw appError('APP_UNAVAILABLE', 503, null, { key: 'apps.unavailable.imageStore' })
        try {
          const [[count]] = await connection.query('SELECT COUNT(*) AS n FROM kb_app_images WHERE sender_id=? AND created_at>=?', [row.senderId, since])
          if (Number(count.n) >= limit) return false
          await insert(connection); return true
        } finally {
          const [[freed]] = await connection.query('SELECT RELEASE_LOCK(?) AS ok', [lock]).catch(() => [[{ ok: 0 }]])
          clean = Number(freed?.ok) === 1
        }
      } finally { if (clean) connection.release(); else connection.destroy() }
    },
    async getImage(id) {
      const [[row]] = await pool.query('SELECT id, sender_id, mime, size, image, created_at FROM kb_app_images WHERE id=?', [id])
      return row ? { id: row.id, senderId: row.sender_id, mime: row.mime, size: row.size, image: row.image, createdAt: new Date(row.created_at) } : null
    },
    async imageOwner(id) {
      const [[row]] = await pool.query('SELECT sender_id FROM kb_app_images WHERE id=?', [id])
      return row?.sender_id ?? null
    },
    async countImagesSince(senderId, since) {
      const [[row]] = await pool.query('SELECT COUNT(*) AS n FROM kb_app_images WHERE sender_id=? AND created_at>=?', [senderId, since])
      return Number(row.n)
    },
    /** A card naming these pictures is about to go out: they are in use again from now. */
    async touchImages(ids, at) { if (ids.length) await pool.query('UPDATE kb_app_images SET used_at=?, unused_since=NULL WHERE id IN (?)', [at, ids]) },
    async noteImageUses(rows) {
      if (rows.length) await pool.query('INSERT IGNORE INTO kb_app_image_uses (image_id, message_id, place, created_at) VALUES ?', [rows.map(row => [row.imageId, row.messageId, row.place, row.createdAt])])
    },
    /** The next pictures by id after `cursor`, without the picture itself. */
    async imagesAfter(cursor, limit) {
      const [rows] = await pool.query('SELECT id, sender_id, size, created_at, used_at, unused_since FROM kb_app_images WHERE id>? ORDER BY id LIMIT ?', [cursor, limit])
      return rows.map(row => ({ id: row.id, senderId: row.sender_id, size: Number(row.size), createdAt: new Date(row.created_at),
        usedAt: row.used_at ? new Date(row.used_at) : null, unusedSince: row.unused_since ? new Date(row.unused_since) : null }))
    },
    async imageUses(ids) {
      if (!ids.length) return []
      const [rows] = await pool.query('SELECT image_id, message_id, place, created_at FROM kb_app_image_uses WHERE image_id IN (?)', [ids])
      return rows.map(row => ({ imageId: row.image_id, messageId: row.message_id, place: row.place, createdAt: new Date(row.created_at) }))
    },
    async markUnused(id, at) { await pool.query('UPDATE kb_app_images SET unused_since=? WHERE id=? AND unused_since IS NULL', [at, id]) },
    async clearUnused(id) { await pool.query('UPDATE kb_app_images SET unused_since=NULL WHERE id=? AND unused_since IS NOT NULL', [id]) },
    /**
     * Deletes one picture only if it is still as the sweep found it, in the same statement: never sent and named in no
     * message (orphan), or unused since that very time and not sent since. A card sent meanwhile makes it a no-op.
     */
    async deleteImage(id, { orphan = false, unusedSince = null } = {}) {
      const [result] = orphan
        ? await pool.query('DELETE FROM kb_app_images WHERE id=? AND used_at IS NULL AND unused_since IS NULL AND NOT EXISTS (SELECT 1 FROM kb_app_image_uses WHERE image_id=?)', [id, id])
        : await pool.query('DELETE FROM kb_app_images WHERE id=? AND unused_since=? AND (used_at IS NULL OR used_at<unused_since)', [id, unusedSince])
      if (result.affectedRows !== 1) return false
      await pool.query('DELETE FROM kb_app_image_uses WHERE image_id=?', [id])
      return true
    },
  }
}

const marksOf = value => { if (!value) return {}; if (typeof value === 'object') return value; try { return JSON.parse(value) ?? {} } catch { return {} } }
const quietMissing = error => { if (error?.code === 'ER_NO_SUCH_TABLE') return [[]]; throw error }

/**
 * Whether the messages a picture went out in still show it (app-image-cleanup.mjs), read straight from the tables: the
 * message is there, not deleted by the person it was for (a direct message) or recalled (a group's), it still carries
 * the card that names the picture, and its sender is an app that still exists (stopped or not) or a bot not removed.
 */
export function createAppImageReferences(pool) {
  async function senders(ids) {
    const apps = ids.filter(id => id.startsWith('app:')).map(id => id.slice(4)), bots = ids.filter(id => id.startsWith('bot:')).map(id => id.slice(4))
    const active = new Set()
    // A stopped app is still there: what it sent keeps its pictures, and shows them again once it is
    // started again. Only an app that is gone, or a bot removed, no longer shows anything.
    if (apps.length) for (const row of (await pool.query('SELECT id FROM kb_apps WHERE id IN (?)', [apps]).catch(quietMissing))[0]) active.add(`app:${row.id}`)
    if (bots.length) for (const row of (await pool.query('SELECT id FROM kb_webhook_bots WHERE id IN (?) AND removed_at IS NULL', [bots]).catch(quietMissing))[0]) active.add(`bot:${row.id}`)
    return active
  }
  async function showing(uses) {
    const found = new Map()
    const dm = [...new Set(uses.filter(use => use.place === 'dm').map(use => use.messageId))], group = [...new Set(uses.filter(use => use.place === 'group').map(use => use.messageId))]
    // A picture sent to a whole department has a use per person: looked up a thousand messages at a time.
    for (let i = 0; i < dm.length; i += 1000) for (const row of (await pool.query('SELECT id, from_id, to_deleted_at, marks_json FROM kb_messages WHERE id IN (?)', [dm.slice(i, i + 1000)]).catch(quietMissing))[0]) {
      if (!row.to_deleted_at) found.set(`dm:${row.id}`, { fromId: row.from_id, card: marksOf(row.marks_json).card })
    }
    for (let i = 0; i < group.length; i += 1000) for (const row of (await pool.query('SELECT id, from_id, recalled_at, marks_json FROM kb_group_messages WHERE id IN (?)', [group.slice(i, i + 1000)]).catch(quietMissing))[0]) {
      if (!row.recalled_at) found.set(`group:${row.id}`, { fromId: row.from_id, card: marksOf(row.marks_json).card })
    }
    return found
  }
  const liveOf = async uses => {
    const found = await showing(uses), active = await senders([...new Set([...found.values()].map(row => row.fromId))])
    return uses.filter(use => { const row = found.get(`${use.place}:${use.messageId}`); return row && row.fromId === use.senderId && active.has(row.fromId) && cardImages(row.card).includes(use.imageId) })
  }
  return {
    /** Of these uses ({ imageId, messageId, place, senderId }), the keys `imageId:messageId` of those still showing it. */
    async live(uses) { return new Set((uses.length ? await liveOf(uses) : []).map(use => `${use.imageId}:${use.messageId}`)) },
    /**
     * Looked for again before a picture is deleted, in case a message that shows it was never noted (a card sent before
     * uses were noted): the sender's own messages naming it. `seen` says whether any message ever named it.
     */
    async scan(senderId, imageId) {
      if (!/^[0-9a-f]{32}$/.test(imageId)) return { live: [], seen: false }
      // The sender's messages are found by its index; only those not deleted or recalled can still show it.
      const like = `%${imageId}%`
      const [dm] = await pool.query('SELECT id FROM kb_messages WHERE from_id=? AND to_deleted_at IS NULL AND marks_json LIKE ? LIMIT 200', [senderId, like]).catch(quietMissing)
      const [group] = await pool.query('SELECT id FROM kb_group_messages WHERE from_id=? AND recalled_at IS NULL AND CAST(marks_json AS CHAR) LIKE ? LIMIT 200', [senderId, like]).catch(quietMissing)
      const uses = [...dm.map(row => ({ imageId, messageId: row.id, place: 'dm', senderId })), ...group.map(row => ({ imageId, messageId: row.id, place: 'group', senderId }))]
      const live = uses.length ? await liveOf(uses) : []
      if (live.length || uses.length) return { live, seen: true }
      // Named once in a message that is gone or recalled since: it was used, so it is not an orphan of the upload.
      const [[dmSeen]] = await pool.query('SELECT 1 AS n FROM kb_messages WHERE from_id=? AND marks_json LIKE ? LIMIT 1', [senderId, like]).catch(quietMissing)
      const [[groupSeen]] = await pool.query('SELECT 1 AS n FROM kb_group_messages WHERE from_id=? AND CAST(marks_json AS CHAR) LIKE ? LIMIT 1', [senderId, like]).catch(quietMissing)
      return { live: [], seen: Boolean(dmSeen || groupSeen) }
    },
  }
}

// Addresses a callback is never sent to: the server itself, its own network, link-local (cloud metadata lives there).
const INSIDE = new BlockList()
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]]) INSIDE.addSubnet(net, bits, 'ipv4')
for (const [net, bits] of [['::', 127], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]) INSIDE.addSubnet(net, bits, 'ipv6')
export function insideAddress(address) {
  const text = String(address ?? '').replace(/^\[|\]$/g, '')
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(text)
  if (mapped) return INSIDE.check(mapped[1], 'ipv4')
  const family = isIP(text)
  return family === 0 ? true : INSIDE.check(text, family === 6 ? 'ipv6' : 'ipv4')
}

/**
 * Makes the one request a delivery is. The name is looked up here and every address it has is checked before the
 * connection is made to one of them, so a name cannot answer with an outside address first and an inside one after.
 * allowInside is for tests and a developer's own machine, where the app being called runs on 127.0.0.1.
 */
export function createCallbackTransport({ allowInside = false, maxBytes = CALLBACK_ANSWER_MAX } = {}) {
  const guarded = (hostname, options, done) => dnsLookup(hostname, { ...options, all: true }, (error, found) => {
    if (error) return done(error)
    const list = Array.isArray(found) ? found : [{ address: found, family: options.family }]
    if (!list.length) return done(appError('CALLBACK_UNRESOLVED', 502))
    if (!allowInside && list.some(item => insideAddress(item.address))) return done(appError('CALLBACK_INSIDE', 502))
    return options.all ? done(null, list) : done(null, list[0].address, list[0].family)
  })
  return ({ url, headers, body, timeoutMs = CALLBACK_TIMEOUT_MS }) => new Promise((resolve, reject) => {
    const target = new URL(url)
    if (!['http:', 'https:'].includes(target.protocol)) return reject(appError('CALLBACK_INVALID', 502))
    if (!allowInside && isIP(target.hostname.replace(/^\[|\]$/g, '')) && insideAddress(target.hostname)) return reject(appError('CALLBACK_INSIDE', 502))
    let settled = false
    const finish = (fn, value) => { if (settled) return; settled = true; clearTimeout(timer); fn(value) }
    const request = (target.protocol === 'https:' ? https : http).request(target, { method: 'POST', headers, lookup: guarded, agent: false }, response => {
      const chunks = []; let size = 0
      response.on('data', chunk => {
        size += chunk.length
        if (size > maxBytes) { request.destroy(); return finish(reject, appError('CALLBACK_TOO_LARGE', 502)) }
        chunks.push(chunk)
      })
      response.on('end', () => finish(resolve, { status: response.statusCode, text: Buffer.concat(chunks).toString('utf8') }))
      response.on('error', error => finish(reject, error))
    })
    const timer = setTimeout(() => { request.destroy(); finish(reject, appError('CALLBACK_TIMEOUT', 502)) }, timeoutMs)
    request.on('error', error => finish(reject, error))
    request.end(body)
  })
}

/** What a picture really is, by its first bytes; what the sender calls it is not taken on trust. */
export function sniffImage(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 12) return null
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.subarray(0, 6).toString('latin1') === 'GIF87a' || bytes.subarray(0, 6).toString('latin1') === 'GIF89a') return 'image/gif'
  if (bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp'
  return null
}

/**
 * apps: the registry (apps.mjs): callbackTarget(appId) answers the app with its address and secret, or null.
 * transport: makes the request; replaced in tests. track: holds the process open (and a release's drain waiting)
 * while a reply or a mention is being handed over after its request has been answered.
 * An event is { eventId, appId, type, messageId, user, occurredAt, payload }: what the app is sent is the payload with
 * the event's type, id, app and time put in front, and on a queued event which try this is.
 */
export function createAppCallbacks({ apps, store, transport = createCallbackTransport(), now = () => new Date(), log = console.info, track = work => work, fileLink = apps?.fileLink, stillOwed = null } = {}) {
  // stillOwed(event): asked before each later try of an event. A reply the person deleted since, a group message taken
  // back or an app that left the group is the app's no more: it is not handed over late. Without it every event is.
  /**
   * The files of an event with an address each to fetch it by, made for this try: good for FILE_LINK_TTL_MS from now,
   * so a later try carries fresh ones. Without a way to sign them the files go by name and size only.
   */
  async function withLinks(appId, event, at) {
    const files = event.payload?.files
    if (!Array.isArray(files) || !files.length || !fileLink) return event.payload
    const expiresAt = new Date(at.getTime() + FILE_LINK_TTL_MS)
    return { ...event.payload, files: await Promise.all(files.map(async file => ({ ...file, url: await fileLink(appId, event.messageId, file.fileId, expiresAt), expiresAt: expiresAt.toISOString() }))) }
  }
  const presses = new Map()
  const record = (row, error) => store.recordCallback(row).catch(failure => log(JSON.stringify({ event: 'app.callback.record-failed', appId: row.appId, error: String(failure?.message ?? failure).slice(0, 200), cause: error ? String(error.message ?? error).slice(0, 200) : undefined })))
  const noteQueue = (what, event) => failure => log(JSON.stringify({ event: `app.callback.queue-${what}-failed`, appId: event.appId, eventId: event.eventId, error: String(failure?.message ?? failure).slice(0, 200) }))

  async function targetFor(appId) {
    const target = await apps.callbackTarget(appId)
    if (!target) throw appError('APP_NOT_FOUND', 404)
    if (target.status !== 'active') throw appError('APP_DISABLED', 409, null, { key: 'apps.disabled.callback' })
    if (!target.callbackUrl) throw appError('APP_NO_CALLBACK', 409)
    return target
  }

  /**
   * One signed POST of an event to the app. Answers what it said (parsed, {} for nothing) and the row it left in the
   * log, so that what is found wrong with the answer later can be put there; throws APP_CALLBACK_FAILED when it did
   * not answer well. `attempt` is given for a queued event: the log row then says which try this was, and, when it
   * failed, when the next one is due (`retryAt` on the error too) or that there will be none.
   */
  async function transmit(target, event, { timeoutMs = CALLBACK_TIMEOUT_MS, attempt = null } = {}) {
    const at = now()
    // One row for each try; every try carries the same event id, so the app can tell it has seen this one.
    const row = { id: randomUUID(), appId: target.id, type: event.type, messageId: event.messageId ?? null, userId: event.user?.id ?? null, userName: event.user?.name ?? null,
      createdAt: at, ...(attempt ? { eventId: event.eventId, attempt } : {}) }
    const started = Date.now()
    // What went wrong is the owner's to read in the panel; the person who pressed is only told the app did not answer.
    const failed = async (error, httpStatus, reason) => {
      const retryAt = attempt && retryableFailure(error, httpStatus) && attempt <= RETRY_DELAYS_MS.length ? new Date(at.getTime() + RETRY_DELAYS_MS[attempt - 1]) : null
      await record({ ...row, status: 'failed', httpStatus, tookMs: Date.now() - started, error: String(reason).slice(0, 300), ...(attempt ? { nextAt: retryAt, final: !retryAt } : {}) }, error)
      throw Object.assign(appError('APP_CALLBACK_FAILED', 502), { retryAt })
    }
    let payload
    try { payload = await withLinks(target.id, event, at) } catch (error) { return failed(error, null, note(systemEvent('apps.event.callback.linkFailure'))) }
    // An event sent outside the queue (it could not be written) is a first try all the same.
    const body = JSON.stringify({ type: event.type, eventId: event.eventId, appId: target.id, at: new Date(event.occurredAt ?? at).toISOString(), attempt: attempt ?? 1, ...payload })
    const timestamp = String(Math.floor(at.getTime() / 1000))
    const signature = createHmac('sha256', target.secret).update(`${timestamp}.${body}`).digest('hex')
    let answer
    try {
      answer = await transport({ url: target.callbackUrl, body, timeoutMs, headers: {
        'Content-Type': 'application/json; charset=utf-8', 'Content-Length': String(Buffer.byteLength(body)), 'User-Agent': 'Dazi-Apps/1',
        'X-Dazi-Event': event.type, 'X-Dazi-Event-Id': event.eventId, 'X-Dazi-Attempt': String(attempt ?? 1),
        'X-Dazi-Timestamp': timestamp, 'X-Dazi-Signature': `sha256=${signature}` } })
    } catch (error) {
      return failed(error, null, failure(error))
    }
    const ok = answer.status >= 200 && answer.status < 300
    if (!ok) return failed(null, answer.status, note(systemEvent('apps.event.callback.http', { status: answer.status })))
    // It arrived (2xx). An answer that cannot be read is still "delivered", and the owner is told what was wrong with it.
    let parsed = {}, unread = null
    if (answer.text.trim()) {
      try { const value = JSON.parse(answer.text); if (value && typeof value === 'object' && !Array.isArray(value)) parsed = value; else unread = note(systemEvent('apps.event.callback.notObject')) } catch { unread = note(systemEvent('apps.event.callback.notJson')) }
    }
    await record({ ...row, status: 'ok', httpStatus: answer.status, tookMs: Date.now() - started, error: unread, ...(attempt ? { nextAt: null, final: false } : {}) })
    return { answer: parsed, rowId: row.id }
  }

  /** One try of a queued event, held by `claim`: gone from the queue once it got there or will not be tried again, else put back for later. */
  async function attemptQueued(target, event, claim, attempt, timeoutMs) {
    try {
      const result = await transmit(target, event, { timeoutMs, attempt })
      await store.finishEvent(event.eventId, claim).catch(noteQueue('finish', event))
      return result
    } catch (error) {
      await (error?.retryAt ? store.rescheduleEvent(event.eventId, claim, { attempts: attempt, nextAt: error.retryAt }) : store.finishEvent(event.eventId, claim)).catch(noteQueue('settle', event))
      throw error
    }
  }

  /**
   * A new event: put in the queue first (held by this try, so no other instance takes it meanwhile), then sent at once.
   * The queue is written before anything goes out, so an instance that stops mid-try leaves it to be tried again. If the
   * queue cannot be written the event is still sent, once. `send` answers the first try: what the app said, or a throw.
   */
  async function dispatch(event, { timeoutMs }) {
    const target = await targetFor(event.appId)
    const claim = randomBytes(8).toString('hex'), at = now()
    const queued = await store.queueEvent({ ...event, attempts: 0, nextAt: at, claim, leaseUntil: new Date(at.getTime() + RETRY_LEASE_MS) })
      .then(() => true, failure => { noteQueue('add', event)(failure); return false })
    return { send: () => queued ? attemptQueued(target, event, claim, 1, timeoutMs) : transmit(target, event, { timeoutMs }) }
  }

  /** Hands an event over without anyone waiting on it (a reply, a mention): queued now, sent in the background. Never throws. */
  async function handOver(event) {
    try {
      const { send } = await dispatch(event, { timeoutMs: EVENT_TIMEOUT_MS })
      track(send().catch(() => {}))
      return true
    } catch (error) {
      log(JSON.stringify({ event: 'app.callback.not-sent', appId: event.appId, type: event.type, eventId: event.eventId, error: String(error?.message ?? error).slice(0, 200) }))
      return false
    }
  }

  /** A one-off signed POST, not queued (kept for callers that want only the answer). */
  const deliver = async (appId, type, payload, { timeoutMs = CALLBACK_TIMEOUT_MS, messageId = null, user = null, eventId = randomUUID() } = {}) =>
    (await transmit(await targetFor(appId), { eventId, appId, type, messageId, user, occurredAt: now(), payload }, { timeoutMs })).answer

  /**
   * A card an app or a bot sends may only show pictures that sender uploaded itself. Its own pictures are then marked
   * in use and looked up once more: a sweep deleting one meanwhile either finds it in use and leaves it, or deleted it
   * before the mark and the card is refused, never sent with a picture that is not there. Someone else's picture is
   * refused before anything is marked, so naming it keeps nothing of theirs alive.
   */
  async function ownImages(senderId, card) {
    const ids = cardImages(card)
    const mine = async () => { for (const fileId of ids) if (await store.imageOwner(fileId) !== senderId) throw appError('APP_IMAGE_UNKNOWN', 400, null, { field: 'fileId' }) }
    await mine()
    if (ids.length && store.touchImages) {
      // Not marked (the database busy): the card still goes; at worst the sweep looks the sender's messages over and finds it.
      await store.touchImages(ids, now()).catch(error => log(JSON.stringify({ event: 'app.image.touch-failed', senderId, images: ids.length, error: String(error?.message ?? error).slice(0, 200) })))
      await mine()
    }
  }
  /**
   * Notes which messages a card's pictures went out in (place: 'dm' or 'group'), so the sweep knows where to look. A
   * note that cannot be written is only logged: the sweep looks the sender's messages over again before it deletes.
   */
  async function noteImages(card, messages) {
    const ids = cardImages(card)
    if (!ids.length || !messages.length || !store.noteImageUses) return
    const at = now()
    await store.noteImageUses(ids.flatMap(imageId => messages.map(({ messageId, place }) => ({ imageId, messageId, place, createdAt: at }))))
      .catch(error => log(JSON.stringify({ event: 'app.image.uses-failed', images: ids.length, messages: messages.length, error: String(error?.message ?? error).slice(0, 200) })))
  }

  return {
    deliver,
    ownImages,
    noteImages,
    /** Whether a person may write to this app: it is in use and has somewhere to hear it. */
    async replyTarget(appId) {
      const target = await apps.callbackTarget(appId)
      return target && target.status === 'active' && target.callbackUrl ? { id: target.id, name: target.name, avatar: target.avatar ?? null } : null
    },
    /**
     * A press of a callback button. The app's answer is read strictly: a line to show (toast) and, if it gives one, a
     * card of its own kind to put in place of the old one. Anything else in the answer is left out. `locale`: the
     * language of the person who pressed, for what we tell them ourselves.
     */
    async cardAction({ appId, messageId, groupId = null, user, action, locale = readerLocale(user) }) {
      const minute = Math.floor(now().getTime() / 60000), key = `${user.id}:${minute}`
      for (const old of presses.keys()) if (!old.endsWith(`:${minute}`)) presses.delete(old)
      if ((presses.get(key) ?? 0) >= ACTIONS_PER_MINUTE) throw appError('APP_RATE_LIMIT', 429, null, { key: 'apps.rate.press' })
      presses.set(key, (presses.get(key) ?? 0) + 1)
      // Sent once, never queued: the person waits on it (3 seconds at most) and is told at once when
      // it fails; a press handed over hours later would be done twice once they press again. Replies and mentions are
      // the ones tried again.
      const event = { eventId: randomUUID(), appId, type: 'card.action', messageId, user: { id: user.id, name: user.name }, occurredAt: now(),
        payload: { messageId, ...(groupId ? { groupId } : {}), user: { id: user.id, name: user.name }, action: action.button, form: action.form } }
      const { answer, rowId } = await transmit(await targetFor(appId), event, { timeoutMs: CALLBACK_TIMEOUT_MS })
      const out = {}
      if (answer.toast && typeof answer.toast === 'object' && typeof answer.toast.text === 'string' && answer.toast.text.trim()) {
        out.toast = { type: TOAST_KINDS.includes(answer.toast.type) ? answer.toast.type : 'info', text: [...answer.toast.text.replace(/[\u0000-\u001f\u007f]/g, ' ').trim()].slice(0, 200).join('') }
      }
      if (answer.card !== undefined && answer.card !== null) {
        try {
          const card = normalizeCard(answer.card, { sender: 'app' })
          await ownImages(`app:${appId}`, card)
          // Kept in the words of whoever pressed; every reader gets the card in their own.
          out.card = card; out.body = cardText(card, { locale })
          await noteImages(card, [{ messageId, place: groupId ? 'group' : 'dm' }])
        } catch (error) {
          // A fault of ours (the picture store not answering) is not the app's card being wrong.
          if (!error?.statusCode) throw error
          // The press reached the app; only its new card is unusable. The person keeps the old card and is told so.
          log(JSON.stringify({ event: 'app.callback.bad-card', appId, messageId, error: String(error?.message ?? error).slice(0, 200) }))
          // For the owner: what was wrong with the card, in their language when it is one of our own refusals.
          await store.noteCallback(rowId, note(systemEvent('apps.event.callback.badCard', { reason: isAppError(error) ? words(error.i18nKey, error.params) : String(error?.message ?? error) }))).catch(() => {})
          // For the person who pressed: in the language they are reading in.
          out.toast ??= { type: 'error', text: t(locale, 'apps.toast.badCard') }
        }
      }
      return out
    },
    /**
     * A reply someone wrote to the app: queued before this answers, handed over at once, and tried again later if the
     * app does not take it. Resolves once it is queued (or could not be); never throws.
     */
    async reply({ appId, messageId, user, text, files = [] }) {
      const who = { id: user.id, name: user.name }
      return handOver({ eventId: randomUUID(), appId, type: 'message.reply', messageId, user: who, occurredAt: now(), payload: { messageId, user: who, text, ...(files.length ? { files } : {}) } })
    },
    /**
     * The apps a group message names with @, as { id, name }: each must be in that group, in use, and have somewhere to
     * hear it. One that is not refuses the message, in words that say nothing of an app the sender cannot see.
     */
    async mentionTargets(groupId, appIds) {
      const out = []
      for (const appId of [...new Set(appIds)]) {
        const target = await apps.callbackTarget(appId)
        if (!target || target.status !== 'active' || !await apps.inGroup(appId, groupId)) throw appError('GROUP_APP_NOT_IN_GROUP', 400)
        if (!target.callbackUrl) throw appError('GROUP_APP_NO_CALLBACK', 400, { name: target.name })
        out.push({ id: target.id, name: target.name })
      }
      return out
    },
    /**
     * A group message that named the app with @ (third batch): the group, who wrote it, its words, where in them the
     * app is named, the message it answers and its files. Queued before this answers; never throws.
     */
    async mention({ appId, groupId, groupName, messageId, user, text, mentionedAt = [], replyToId = null, files = [] }) {
      const who = { id: user.id, name: user.name }
      return handOver({ eventId: randomUUID(), appId, type: 'message.mention', messageId, user: who, occurredAt: now(),
        payload: { groupId, groupName, messageId, user: who, text, mentionedAt, ...(replyToId ? { replyToId } : {}), ...(files.length ? { files } : {}) } })
    },
    /** Whether the app is still in the group (a file of a message naming it is the app's while it is). */
    inGroup: (appId, groupId) => apps.inGroup(appId, groupId),
    /**
     * Tries again the queued events that are due, on the instance that does the background work. An app that has been
     * stopped, lost its callback address or is gone is not tried again; each event is left a line saying why.
     */
    async retryTick({ limit = RETRY_BATCH } = {}) {
      const at = now(), claim = randomBytes(8).toString('hex')
      const rows = await store.claimDue(at, claim, new Date(at.getTime() + RETRY_LEASE_MS), limit)
      const tally = { claimed: rows.length, sent: 0, failed: 0, stopped: 0 }
      let next = 0
      const one = async row => {
        let target
        try { target = await targetFor(row.appId) } catch (error) {
          // Anything else (the database not answering) leaves the event held; when the hold runs out it is tried again.
          if (!STOPPED[error?.code]) return
          await record({ id: randomUUID(), appId: row.appId, type: row.type, messageId: row.messageId ?? null, userId: row.user?.id ?? null, userName: row.user?.name ?? null,
            status: 'failed', httpStatus: null, tookMs: 0, error: STOPPED[error.code], eventId: row.eventId, attempt: row.attempts + 1, nextAt: null, final: true, createdAt: now() })
          await store.finishEvent(row.eventId, claim).catch(noteQueue('finish', row))
          tally.stopped++
          return
        }
        if (stillOwed) {
          let owed
          // Not known now (the database not answering): left held, and tried again when the hold runs out.
          try { owed = await stillOwed(row) } catch { return }
          if (!owed) {
            await record({ id: randomUUID(), appId: row.appId, type: row.type, messageId: row.messageId ?? null, userId: row.user?.id ?? null, userName: row.user?.name ?? null,
              status: 'failed', httpStatus: null, tookMs: 0, error: note(systemEvent('apps.event.callback.stoppedMessage')), eventId: row.eventId, attempt: row.attempts + 1, nextAt: null, final: true, createdAt: now() })
            await store.finishEvent(row.eventId, claim).catch(noteQueue('finish', row))
            tally.stopped++
            return
          }
        }
        try { await attemptQueued(target, row, claim, row.attempts + 1, EVENT_TIMEOUT_MS); tally.sent++ } catch { tally.failed++ }
      }
      await Promise.all(Array.from({ length: Math.min(RETRY_PARALLEL, rows.length) }, async () => { while (next < rows.length) await one(rows[next++]) }))
      if (rows.length) log(JSON.stringify({ event: 'app.callback.retried', ...tally }))
      return tally
    },
    /** The last deliveries of an app, for its owner (apps.mjs checks who is asking), in the language they read (`locale`). */
    async list(appId, limit = 20, { locale = DEFAULT_LOCALE } = {}) {
      return (await store.listCallbacks(appId, Math.min(50, Math.max(1, Number(limit) || 20)))).map(row => ({ id: row.id, type: row.type, messageId: row.messageId,
        user: row.userName ? { id: row.userId, name: row.userName } : null, status: row.status, httpStatus: row.httpStatus, tookMs: row.tookMs, error: readBody(locale, noteEvent(row.error), row.error), createdAt: row.createdAt,
        ...(row.attempt ? { eventId: row.eventId, attempt: row.attempt, nextAt: row.nextAt ?? null, final: Boolean(row.final) } : {}) }))
    },
    /** Keeps a picture an app or a bot uploaded; answers the id a card names it by. */
    async saveImage(senderId, bytes) {
      if (!Buffer.isBuffer(bytes) || !bytes.length) throw appError('APP_BAD_REQUEST', 400, null, { key: 'apps.image.body' })
      if (bytes.length > APP_IMAGE_MAX) throw appError('APP_TOO_LARGE', 413, null, { key: 'apps.tooLarge.image' })
      const mime = sniffImage(bytes)
      if (!mime) throw appError('APP_BAD_REQUEST', 400, null, { key: 'apps.image.type' })
      const at = now(), day = new Date(new Date(at.getTime() + 8 * 3600_000).toISOString().slice(0, 10) + 'T00:00:00+08:00')
      const id = randomBytes(16).toString('hex')
      if (!await store.addImage({ id, senderId, mime, size: bytes.length, image: bytes, createdAt: at }, { since: day, limit: APP_IMAGES_PER_DAY })) throw appError('APP_RATE_LIMIT', 429, { max: APP_IMAGES_PER_DAY }, { key: 'apps.rate.images' })
      return { fileId: id, mime, size: bytes.length }
    },
    /** A picture, for whoever was shown to be allowed to see a message of this sender's that carries it. */
    async image(fileId, senderId) {
      const row = /^[0-9a-f]{32}$/.test(String(fileId)) ? await store.getImage(fileId) : null
      return row && row.senderId === senderId ? { mime: row.mime, image: row.image } : null
    },
  }
}

/** The raw body of a picture upload: any type, up to the limit (and one byte, so that too large is told apart). */
export const imageBody = () => express.raw({ type: () => true, limit: APP_IMAGE_MAX + 1 })
