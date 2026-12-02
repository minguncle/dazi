// What an app hears back from Potluck, and the pictures apps and webhook bots send:
//   - a press of a callback button on one of its cards, with what was typed into the card's inputs: the app answers
//     within three seconds with a line to show the person and, if it wants, the card to put in place of the old one;
//   - a reply someone wrote to it: handed over, nothing expected back.
// Both go to the app's callback address (https, set by its owner in the panel) as a signed POST. The address is the
// owner's to choose, so the request is made carefully: never to an address inside the server's own network, never
// following a redirect, a short time limit, a small answer. Every delivery leaves a line the owner can read.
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
export const CALLBACK_ANSWER_MAX = 64 * 1024
export const APP_IMAGE_MAX = 5 * 1024 * 1024
export const APP_IMAGES_PER_DAY = 500
const REPLY_RETRY_MS = [2000, 10000]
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

export async function migrateAppCallbacks(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_app_callbacks (
    id CHAR(36) PRIMARY KEY, app_id CHAR(20) NOT NULL, type VARCHAR(32) NOT NULL, message_id CHAR(36) NULL,
    user_id VARCHAR(128) NULL, user_name VARCHAR(128) NULL, status VARCHAR(16) NOT NULL, http_status INT NULL,
    took_ms INT NOT NULL, error VARCHAR(300) NULL, created_at DATETIME(3) NOT NULL, INDEX (app_id, created_at)
  ) CHARACTER SET utf8mb4`)
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_app_images (
    id CHAR(32) PRIMARY KEY, sender_id VARCHAR(32) NOT NULL, mime VARCHAR(32) NOT NULL, size INT NOT NULL,
    image MEDIUMBLOB NOT NULL, created_at DATETIME(3) NOT NULL, INDEX (sender_id, created_at)
  ) CHARACTER SET utf8mb4`)
}

export function createMemoryAppCallbackStore() {
  const callbacks = [], images = new Map()
  return {
    async recordCallback(row) { callbacks.push({ ...row }) },
    async noteCallback(id, error) { const row = callbacks.find(item => item.id === id); if (row) row.error = error },
    async listCallbacks(appId, limit = 20) { return callbacks.filter(row => row.appId === appId).sort((a, b) => b.createdAt - a.createdAt).slice(0, limit).map(row => ({ ...row })) },
    /** Keeps the picture unless this sender already has `limit` since `since`; answers whether it was kept. Nothing waits in between, so two uploads at once cannot both take the last place. */
    async addImage(row, { since, limit } = {}) {
      if (limit !== undefined && [...images.values()].filter(item => item.senderId === row.senderId && item.createdAt >= since).length >= limit) return false
      images.set(row.id, { ...row }); return true
    },
    async getImage(id) { const row = images.get(id); return row ? { ...row } : null },
    async imageOwner(id) { return images.get(id)?.senderId ?? null },
    async countImagesSince(senderId, since) { return [...images.values()].filter(row => row.senderId === senderId && row.createdAt >= since).length },
  }
}

export function createAppCallbackStore(pool) {
  const callbackRow = row => ({ id: row.id, appId: row.app_id, type: row.type, messageId: row.message_id, userId: row.user_id, userName: row.user_name,
    status: row.status, httpStatus: row.http_status, tookMs: row.took_ms, error: row.error, createdAt: new Date(row.created_at) })
  return {
    async recordCallback(row) {
      await pool.query('INSERT INTO kb_app_callbacks SET ?', [{ id: row.id, app_id: row.appId, type: row.type, message_id: row.messageId ?? null, user_id: row.userId ?? null,
        user_name: row.userName ?? null, status: row.status, http_status: row.httpStatus ?? null, took_ms: row.tookMs, error: row.error ?? null, created_at: row.createdAt }])
    },
    async noteCallback(id, error) { await pool.query('UPDATE kb_app_callbacks SET error=? WHERE id=?', [error, id]) },
    async listCallbacks(appId, limit = 20) {
      const [rows] = await pool.query('SELECT * FROM kb_app_callbacks WHERE app_id=? ORDER BY created_at DESC LIMIT ?', [appId, limit])
      return rows.map(callbackRow)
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
 * transport: makes the request; replaced in tests. schedule: runs something later (a reply's second and third try).
 */
export function createAppCallbacks({ apps, store, transport = createCallbackTransport(), now = () => new Date(), log = console.info, schedule = (fn, ms) => { const timer = setTimeout(fn, ms); timer.unref?.() } } = {}) {
  const presses = new Map()
  const record = (row, error) => store.recordCallback(row).catch(failure => log(JSON.stringify({ event: 'app.callback.record-failed', appId: row.appId, error: String(failure?.message ?? failure).slice(0, 200), cause: error ? String(error.message ?? error).slice(0, 200) : undefined })))

  /** One signed POST to the app. Answers what it said (parsed, {} for nothing); throws when it did not answer well. */
  const deliver = async (...args) => (await post(...args)).answer
  /** The same, also naming the row it left in the log, so that what is found wrong with the answer later can be put there. */
  async function post(appId, type, payload, { timeoutMs = CALLBACK_TIMEOUT_MS, messageId = null, user = null, eventId = randomUUID() } = {}) {
    const target = await apps.callbackTarget(appId)
    if (!target) throw appError('APP_NOT_FOUND', 404)
    if (target.status !== 'active') throw appError('APP_DISABLED', 409, null, { key: 'apps.disabled.callback' })
    if (!target.callbackUrl) throw appError('APP_NO_CALLBACK', 409)
    const at = now()
    const body = JSON.stringify({ type, eventId, appId, at: at.toISOString(), ...payload })
    const timestamp = String(Math.floor(at.getTime() / 1000))
    const signature = createHmac('sha256', target.secret).update(`${timestamp}.${body}`).digest('hex')
    // One row for each try; a retry carries the same event id, so the app can tell it has seen this one.
    const row = { id: randomUUID(), appId, type, messageId, userId: user?.id ?? null, userName: user?.name ?? null, createdAt: at }
    const started = Date.now()
    let answer
    try {
      answer = await transport({ url: target.callbackUrl, body, timeoutMs, headers: {
        'Content-Type': 'application/json; charset=utf-8', 'Content-Length': String(Buffer.byteLength(body)), 'User-Agent': 'Potluck-Apps/1',
        'X-Potluck-Event': type, 'X-Potluck-Event-Id': eventId, 'X-Potluck-Timestamp': timestamp, 'X-Potluck-Signature': `sha256=${signature}` } })
    } catch (error) {
      // What went wrong is the owner's to read in the panel; the person who pressed is only told the app did not answer.
      await record({ ...row, status: 'failed', httpStatus: null, tookMs: Date.now() - started, error: failure(error) }, error)
      throw appError('APP_CALLBACK_FAILED', 502)
    }
    const ok = answer.status >= 200 && answer.status < 300
    // It arrived (2xx). An answer that cannot be read is still "delivered", and the owner is told what was wrong with it.
    let parsed = {}, unread = null
    if (ok && answer.text.trim()) {
      try { const value = JSON.parse(answer.text); if (value && typeof value === 'object' && !Array.isArray(value)) parsed = value; else unread = note(systemEvent('apps.event.callback.notObject')) } catch { unread = note(systemEvent('apps.event.callback.notJson')) }
    }
    await record({ ...row, status: ok ? 'ok' : 'failed', httpStatus: answer.status, tookMs: Date.now() - started, error: ok ? unread : note(systemEvent('apps.event.callback.http', { status: answer.status })) })
    if (!ok) throw appError('APP_CALLBACK_FAILED', 502)
    return { answer: parsed, rowId: row.id }
  }

  /** A card an app or a bot sends may only show pictures that sender uploaded itself. */
  async function ownImages(senderId, card) {
    for (const fileId of cardImages(card)) {
      if (await store.imageOwner(fileId) !== senderId) throw appError('APP_IMAGE_UNKNOWN', 400, null, { field: 'fileId' })
    }
  }

  return {
    deliver,
    ownImages,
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
      const { answer, rowId } = await post(appId, 'card.action', { messageId, ...(groupId ? { groupId } : {}), user: { id: user.id, name: user.name }, action: action.button, form: action.form }, { messageId, user })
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
    /** A reply someone wrote to the app: handed over now, and twice more if the app does not take it. Never throws. */
    reply({ appId, messageId, user, text }) {
      const eventId = randomUUID()
      const attempt = left => deliver(appId, 'message.reply', { messageId, user: { id: user.id, name: user.name }, text }, { messageId, user, eventId })
        .catch(error => { if (left.length && error?.code === 'APP_CALLBACK_FAILED') schedule(() => attempt(left.slice(1)), left[0]) })
      return attempt(REPLY_RETRY_MS)
    },
    /** The last deliveries of an app, for its owner (apps.mjs checks who is asking), in the language they read (`locale`). */
    async list(appId, limit = 20, { locale = DEFAULT_LOCALE } = {}) {
      return (await store.listCallbacks(appId, Math.min(50, Math.max(1, Number(limit) || 20)))).map(row => ({ id: row.id, type: row.type, messageId: row.messageId,
        user: row.userName ? { id: row.userId, name: row.userName } : null, status: row.status, httpStatus: row.httpStatus, tookMs: row.tookMs, error: readBody(locale, noteEvent(row.error), row.error), createdAt: row.createdAt }))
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
