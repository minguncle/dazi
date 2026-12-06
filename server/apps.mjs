import express from 'express'
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { isIP } from 'node:net'
import { notReserved } from './system-identity.mjs'
import { appError, errorMessage, localeOf, t } from './i18n/index.mjs'
import { openSecret, sealSecret } from './plugin-secrets.mjs'
import { cardImages, cardText, markdownToPlain, normalizeCard } from './rich-message.mjs'
import { FILE_LINK_TTL_MS, imageBody } from './app-callbacks.mjs'
import { sendStoredFile } from './file-store.mjs'

const DAY = 24 * 60 * 60 * 1000
const TOKEN_TTL = 2 * 60 * 60 * 1000
const AVATAR_MAX = 150 * 1024
const APP_PREFIX = 'zya_', BOT_PREFIX = 'zyb_'
const hash = value => createHash('sha256').update(String(value)).digest('hex')
const sameHash = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))
// A refusal under the catch-all code the apps have always given (APP_ERROR), in the words of this case (apps.json); the
// route that answers says them in the language of the request.
const invalid = (key, params) => appError('APP_ERROR', 400, params, { key })
// `key`: the words for this field when its value will not do (apps.invalid.*).
const text = (value, key, max, { empty = false, newline = false } = {}) => {
  const valueText = String(value ?? '').normalize('NFC').trim()
  if ((!empty && !valueText) || [...valueText].length > max || (newline ? /[\u0000-\u0009\u000b\u000c\u000e-\u001f\u007f]/ : /[\u0000-\u001f\u007f]/).test(valueText)) throw invalid(key)
  return valueText
}
const id = prefix => prefix + randomBytes(8).toString('hex')
const secret = bytes => randomBytes(bytes).toString('base64url')
const json = value => value === null || value === undefined ? null : typeof value === 'string' ? JSON.parse(value) : value
const copyDate = value => value ? new Date(value) : null
const nameConflict = () => appError('APP_NAME_CONFLICT', 409)
const botNameConflict = () => appError('APP_NAME_CONFLICT', 409, null, { key: 'apps.conflict.botName' })

export async function migrateApps(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_apps (
    id CHAR(20) PRIMARY KEY, name VARCHAR(40) NOT NULL, description VARCHAR(200) NOT NULL,
    owner_id VARCHAR(128) NOT NULL, owner_name VARCHAR(128) NOT NULL, secret_sealed TEXT NOT NULL,
    secret_hash CHAR(64) NOT NULL, previous_secret_hash CHAR(64) NULL, previous_expires_at DATETIME(3) NULL,
    token_epoch INT NOT NULL DEFAULT 1, callback_url VARCHAR(2048) NULL, status VARCHAR(16) NOT NULL,
    disabled_by VARCHAR(128) NULL, disabled_by_admin TINYINT NOT NULL DEFAULT 0, disabled_at DATETIME(3) NULL,
    disabled_reason VARCHAR(200) NULL, avatar_version CHAR(12) NULL, created_at DATETIME(3) NOT NULL,
    updated_at DATETIME(3) NOT NULL, last_used_at DATETIME(3) NULL,
    active_name VARCHAR(40) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin AS (IF(status = 'active', name, NULL)) STORED,
    INDEX (owner_id), INDEX (name), UNIQUE KEY (active_name)
  ) CHARACTER SET utf8mb4`)
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_app_avatars (
    app_id CHAR(20) PRIMARY KEY, mime VARCHAR(32) NOT NULL, image MEDIUMBLOB NOT NULL, updated_at DATETIME(3) NOT NULL
  ) CHARACTER SET utf8mb4`)
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_webhook_bots (
    id CHAR(20) PRIMARY KEY, group_id CHAR(36) NOT NULL, name VARCHAR(40) NOT NULL, description VARCHAR(200) NOT NULL,
    key_sealed TEXT NOT NULL, key_hash CHAR(64) NOT NULL, sign_sealed TEXT NULL, created_by VARCHAR(128) NOT NULL,
    created_name VARCHAR(128) NOT NULL, created_at DATETIME(3) NOT NULL, updated_at DATETIME(3) NOT NULL,
    last_used_at DATETIME(3) NULL, removed_at DATETIME(3) NULL, removed_by VARCHAR(128) NULL,
    active_name VARCHAR(40) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin AS (IF(removed_at IS NULL, name, NULL)) STORED,
    INDEX (group_id), UNIQUE KEY (group_id, active_name)
  ) CHARACTER SET utf8mb4`)
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_app_groups (
    app_id CHAR(20) NOT NULL, group_id CHAR(36) NOT NULL, added_by VARCHAR(128) NOT NULL, added_name VARCHAR(128) NOT NULL,
    added_at DATETIME(3) NOT NULL, PRIMARY KEY (app_id, group_id), INDEX (group_id)
  ) CHARACTER SET utf8mb4`)
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_app_sends (
    id CHAR(36) PRIMARY KEY, sender_id VARCHAR(32) NOT NULL, request_id VARCHAR(128) NULL, kind VARCHAR(16) NOT NULL,
    targets_json JSON NOT NULL, summary VARCHAR(200) NOT NULL, message_count INT NOT NULL, status VARCHAR(16) NOT NULL,
    error VARCHAR(300) NULL, created_at DATETIME(3) NOT NULL, UNIQUE (sender_id, request_id), INDEX (sender_id, created_at)
  ) CHARACTER SET utf8mb4`)
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_app_mutes (
    user_id VARCHAR(128) NOT NULL, sender_id VARCHAR(32) NOT NULL, created_at DATETIME(3) NOT NULL,
    PRIMARY KEY (user_id, sender_id)
  ) CHARACTER SET utf8mb4`)
}

function normalizeApp(row) {
  if (!row) return null
  return { id: row.id, name: row.name, description: row.description, ownerId: row.owner_id ?? row.ownerId, ownerName: row.owner_name ?? row.ownerName,
    secretSealed: json(row.secret_sealed ?? row.secretSealed), secretHash: row.secret_hash ?? row.secretHash,
    previousSecretHash: row.previous_secret_hash ?? row.previousSecretHash ?? null, previousExpiresAt: copyDate(row.previous_expires_at ?? row.previousExpiresAt),
    tokenEpoch: Number(row.token_epoch ?? row.tokenEpoch ?? 1), callbackUrl: row.callback_url ?? row.callbackUrl ?? null, status: row.status,
    disabledBy: row.disabled_by ?? row.disabledBy ?? null, disabledByAdmin: Boolean(row.disabled_by_admin ?? row.disabledByAdmin),
    disabledAt: copyDate(row.disabled_at ?? row.disabledAt), disabledReason: row.disabled_reason ?? row.disabledReason ?? null,
    avatarVersion: row.avatar_version ?? row.avatarVersion ?? null, createdAt: copyDate(row.created_at ?? row.createdAt), updatedAt: copyDate(row.updated_at ?? row.updatedAt), lastUsedAt: copyDate(row.last_used_at ?? row.lastUsedAt) }
}
function normalizeBot(row) {
  if (!row) return null
  return { id: row.id, groupId: row.group_id ?? row.groupId, name: row.name, description: row.description, keySealed: json(row.key_sealed ?? row.keySealed), keyHash: row.key_hash ?? row.keyHash,
    signSealed: json(row.sign_sealed ?? row.signSealed), createdBy: row.created_by ?? row.createdBy, createdName: row.created_name ?? row.createdName,
    createdAt: copyDate(row.created_at ?? row.createdAt), updatedAt: copyDate(row.updated_at ?? row.updatedAt), lastUsedAt: copyDate(row.last_used_at ?? row.lastUsedAt), removedAt: copyDate(row.removed_at ?? row.removedAt), removedBy: row.removed_by ?? row.removedBy }
}
function appDb(row) { return { id: row.id, name: row.name, description: row.description, owner_id: row.ownerId, owner_name: row.ownerName, secret_sealed: JSON.stringify(row.secretSealed), secret_hash: row.secretHash, previous_secret_hash: row.previousSecretHash, previous_expires_at: row.previousExpiresAt, token_epoch: row.tokenEpoch, callback_url: row.callbackUrl, status: row.status, disabled_by: row.disabledBy, disabled_by_admin: row.disabledByAdmin ? 1 : 0, disabled_at: row.disabledAt, disabled_reason: row.disabledReason, avatar_version: row.avatarVersion, created_at: row.createdAt, updated_at: row.updatedAt, last_used_at: row.lastUsedAt } }
function botDb(row) { return { id: row.id, group_id: row.groupId, name: row.name, description: row.description, key_sealed: JSON.stringify(row.keySealed), key_hash: row.keyHash, sign_sealed: row.signSealed ? JSON.stringify(row.signSealed) : null, created_by: row.createdBy, created_name: row.createdName, created_at: row.createdAt, updated_at: row.updatedAt, last_used_at: row.lastUsedAt, removed_at: row.removedAt, removed_by: row.removedBy } }

export function createMemoryAppStore({ now = () => new Date() } = {}) {
  const apps = new Map(), avatars = new Map(), bots = new Map(), memberships = new Map(), sends = [], mutes = new Map()
  const key = (a, b) => `${a}\n${b}`
  return {
    // Store an application in memory for unit tests.
    async createApp(row) {
      if (row.status === 'active' && [...apps.values()].some(item => item.status === 'active' && item.name === row.name)) throw nameConflict()
      apps.set(row.id, { ...row })
      return { ...row }
    },
    // Read one application by its identifier.
    async getApp(id) {
      return apps.has(id) ? { ...apps.get(id) } : null
    },
    // Update application fields and return the new record.
    async updateApp(id, patch, expected) {
      const row = apps.get(id)
      if (!row) return null
      if (expected && (row.status !== expected.status || row.disabledByAdmin !== expected.disabledByAdmin || row.tokenEpoch !== expected.tokenEpoch)) return null
      const next = { ...row, ...patch }
      if (next.status === 'active' && [...apps.values()].some(item => item.id !== id && item.status === 'active' && item.name === next.name)) throw nameConflict()
      Object.assign(row, patch)
      return { ...row }
    },
    // Count applications owned by one user.
    async countApps(ownerId) {
      return [...apps.values()].filter(row => row.ownerId === ownerId).length
    },
    // List applications visible to the owner or administrator.
    async listApps({ ownerId, all = false } = {}) {
      return [...apps.values()].filter(row => all || row.ownerId === ownerId).sort((a, b) => b.createdAt - a.createdAt).map(row => ({ ...row }))
    },
    // Find an application by name, optionally requiring it to be active.
    async findAppByName(name, activeOnly = false) {
      const row = [...apps.values()].find(item => item.name === name && (!activeOnly || item.status === 'active'))
      return row ? { ...row } : null
    },
    // Save or remove an application avatar.
    async setAvatar(appId, picture) {
      if (picture) avatars.set(appId, { ...picture, image: Buffer.from(picture.image), updatedAt: now() })
      else avatars.delete(appId)
    },
    // Read an application avatar.
    async getAvatar(appId) {
      const value = avatars.get(appId)
      return value ? { mime: value.mime, image: Buffer.from(value.image) } : null
    },
    // Store a Webhook bot in memory.
    async createBot(row) {
      if (!row.removedAt && [...bots.values()].some(item => item.groupId === row.groupId && !item.removedAt && item.name === row.name)) throw botNameConflict()
      bots.set(row.id, { ...row })
      return { ...row }
    },
    // Read one Webhook bot by its identifier.
    async getBot(id) {
      return bots.has(id) ? { ...bots.get(id) } : null
    },
    // Update Webhook bot fields and return the new record.
    async updateBot(id, patch) {
      const row = bots.get(id)
      if (!row) return null
      const next = { ...row, ...patch }
      if (!next.removedAt && [...bots.values()].some(item => item.id !== id && item.groupId === next.groupId && !item.removedAt && item.name === next.name)) throw botNameConflict()
      Object.assign(row, patch)
      return { ...row }
    },
    // List bots belonging to one group.
    async listBots(groupId, includeRemoved = false) {
      return [...bots.values()].filter(row => row.groupId === groupId && (includeRemoved || !row.removedAt)).sort((a, b) => a.createdAt - b.createdAt).map(row => ({ ...row }))
    },
    // Find an active bot by its group and name.
    async findBotName(groupId, name) {
      const row = [...bots.values()].find(item => item.groupId === groupId && !item.removedAt && item.name === name)
      return row ? { ...row } : null
    },
    // Add an application to a group idempotently.
    async addGroup(row) {
      const k = key(row.appId, row.groupId), old = memberships.get(k)
      if (old) return { ...old }
      memberships.set(k, { ...row })
      return { ...row }
    },
    // Remove an application from a group.
    async removeGroup(appId, groupId) {
      memberships.delete(key(appId, groupId))
    },
    // List applications installed in a group.
    async listGroupApps(groupId) {
      return [...memberships.values()].filter(row => row.groupId === groupId).sort((a, b) => a.addedAt - b.addedAt).map(row => ({ ...row }))
    },
    // List groups where an application is installed.
    async listAppGroups(appId) {
      return [...memberships.values()].filter(row => row.appId === appId).map(row => row.groupId)
    },
    // Check whether an application is installed in a group.
    async inGroup(appId, groupId) {
      return memberships.has(key(appId, groupId))
    },
    // Record a program send idempotently.
    async recordSend(row) {
      const old = row.requestId && sends.find(item => item.senderId === row.senderId && item.requestId === row.requestId)
      if (old) return { ...old }
      const value = { id: row.id || randomUUID(), ...row, createdAt: row.createdAt || now() }
      sends.push(value)
      return { ...value }
    },
    // List program send records in reverse chronological order.
    async listSends(senderId, { limit = 20, before } = {}) {
      return sends.filter(row => row.senderId === senderId && (!before || row.createdAt < new Date(before))).sort((a, b) => b.createdAt - a.createdAt).slice(0, limit).map(row => ({ ...row, targets: row.targets }))
    },
    // Enable or disable notifications from one program sender.
    async setMute(userId, senderId, on) {
      const k = key(userId, senderId)
      if (on) {
        if (!mutes.has(k)) mutes.set(k, { userId, senderId, createdAt: now() })
      } else mutes.delete(k)
      return Boolean(mutes.has(k))
    },
    // List muted program senders for one user.
    async listMutes(userId) {
      return [...mutes.values()].filter(row => row.userId === userId).map(row => ({ ...row }))
    },
    // Check whether a user muted one program sender.
    async isMuted(userId, senderId) {
      return mutes.has(key(userId, senderId))
    },
  }
}

export function createAppStore(pool) {
  return {
    // Create an application record in persistent storage.
    async createApp(row) {
      try {
        await pool.query('INSERT INTO kb_apps SET ?', [appDb(row)])
      } catch (error) {
        if (error.code === 'ER_DUP_ENTRY') throw nameConflict()
        throw error
      }
      return { ...row }
    },
    // Read an application record by id.
    async getApp(id) {
      const [rows] = await pool.query('SELECT * FROM kb_apps WHERE id=?', [id])
      return normalizeApp(rows[0])
    },
    // Update application fields and return the stored record.
    async updateApp(id, patch, expected) {
      const db = {}
      const columns = { ownerId: 'owner_id', ownerName: 'owner_name', secretSealed: 'secret_sealed', secretHash: 'secret_hash', previousSecretHash: 'previous_secret_hash', previousExpiresAt: 'previous_expires_at', tokenEpoch: 'token_epoch', callbackUrl: 'callback_url', disabledBy: 'disabled_by', disabledByAdmin: 'disabled_by_admin', disabledAt: 'disabled_at', disabledReason: 'disabled_reason', avatarVersion: 'avatar_version', createdAt: 'created_at', updatedAt: 'updated_at', lastUsedAt: 'last_used_at' }
      for (const [key, value] of Object.entries(patch)) db[columns[key] || key] = key.endsWith('Sealed') ? JSON.stringify(value) : value
      if (!Object.keys(db).length) return this.getApp(id)
      try {
        const condition = expected ? ' AND status=? AND disabled_by_admin=? AND token_epoch=?' : ''
        const [result] = await pool.query('UPDATE kb_apps SET ? WHERE id=?' + condition,
          expected ? [db, id, expected.status, expected.disabledByAdmin, expected.tokenEpoch] : [db, id])
        if (expected && !result.affectedRows) return null
      } catch (error) {
        if (error.code === 'ER_DUP_ENTRY') throw nameConflict()
        throw error
      }
      return this.getApp(id)
    },
    // Count applications owned by one user.
    async countApps(ownerId) {
      const [rows] = await pool.query('SELECT COUNT(*) n FROM kb_apps WHERE owner_id=?', [ownerId])
      return Number(rows[0]?.n || 0)
    },
    // List applications for an owner or all applications for an administrator.
    async listApps({ ownerId, all = false } = {}) {
      const [rows] = await pool.query(`SELECT * FROM kb_apps ${all ? '' : 'WHERE owner_id=? '} ORDER BY created_at DESC`, all ? [] : [ownerId])
      return rows.map(normalizeApp)
    },
    // Find an application by its display name.
    async findAppByName(name, activeOnly = false) {
      const [rows] = await pool.query(`SELECT * FROM kb_apps WHERE name=? ${activeOnly ? "AND status='active'" : ''} LIMIT 1`, [name])
      return normalizeApp(rows[0])
    },
    // Store or remove an application avatar.
    async setAvatar(appId, picture) {
      if (!picture) return pool.query('DELETE FROM kb_app_avatars WHERE app_id=?', [appId])
      await pool.query(`INSERT INTO kb_app_avatars (app_id,mime,image,updated_at) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE mime=VALUES(mime),image=VALUES(image),updated_at=VALUES(updated_at)`, [appId, picture.mime, picture.image, new Date()])
    },
    // Read an application avatar.
    async getAvatar(appId) {
      const [rows] = await pool.query('SELECT mime,image FROM kb_app_avatars WHERE app_id=?', [appId])
      return rows[0] ? { mime: rows[0].mime, image: Buffer.from(rows[0].image) } : null
    },
    // Create a Webhook bot record.
    async createBot(row) {
      try {
        await pool.query('INSERT INTO kb_webhook_bots SET ?', [botDb(row)])
      } catch (error) {
        if (error.code === 'ER_DUP_ENTRY') throw botNameConflict()
        throw error
      }
      return { ...row }
    },
    // Read a Webhook bot by id.
    async getBot(id) {
      const [rows] = await pool.query('SELECT * FROM kb_webhook_bots WHERE id=?', [id])
      return normalizeBot(rows[0])
    },
    // Update bot fields and return the stored record.
    async updateBot(id, patch) {
      const db = {}
      const columns = { groupId: 'group_id', keySealed: 'key_sealed', keyHash: 'key_hash', signSealed: 'sign_sealed', createdBy: 'created_by', createdName: 'created_name', createdAt: 'created_at', updatedAt: 'updated_at', lastUsedAt: 'last_used_at', removedAt: 'removed_at', removedBy: 'removed_by' }
      for (const [key, value] of Object.entries(patch)) db[columns[key] || key] = key.endsWith('Sealed') ? (value ? JSON.stringify(value) : null) : value
      try {
        await pool.query('UPDATE kb_webhook_bots SET ? WHERE id=?', [db, id])
      } catch (error) {
        if (error.code === 'ER_DUP_ENTRY') throw botNameConflict()
        throw error
      }
      return this.getBot(id)
    },
    // List bots belonging to a group.
    async listBots(groupId, includeRemoved = false) {
      const [rows] = await pool.query(`SELECT * FROM kb_webhook_bots WHERE group_id=? ${includeRemoved ? '' : 'AND removed_at IS NULL'} ORDER BY created_at`, [groupId])
      return rows.map(normalizeBot)
    },
    // Find an active bot by group and name.
    async findBotName(groupId, name) {
      const [rows] = await pool.query('SELECT * FROM kb_webhook_bots WHERE group_id=? AND name=? AND removed_at IS NULL LIMIT 1', [groupId, name])
      return normalizeBot(rows[0])
    },
    // Add an application to a group idempotently.
    async addGroup(row) {
      await pool.query('INSERT IGNORE INTO kb_app_groups SET ?', [{ app_id: row.appId, group_id: row.groupId, added_by: row.addedBy, added_name: row.addedName, added_at: row.addedAt }])
      const [rows] = await pool.query('SELECT app_id appId,group_id groupId,added_by addedBy,added_name addedName,added_at addedAt FROM kb_app_groups WHERE app_id=? AND group_id=?', [row.appId, row.groupId])
      return rows[0]
    },
    // Remove an application from a group.
    async removeGroup(appId, groupId) {
      await pool.query('DELETE FROM kb_app_groups WHERE app_id=? AND group_id=?', [appId, groupId])
    },
    // List applications installed in a group.
    async listGroupApps(groupId) {
      const [rows] = await pool.query('SELECT app_id appId,group_id groupId,added_by addedBy,added_name addedName,added_at addedAt FROM kb_app_groups WHERE group_id=? ORDER BY added_at', [groupId])
      return rows
    },
    // List groups where an application is installed.
    async listAppGroups(appId) {
      const [rows] = await pool.query('SELECT group_id groupId FROM kb_app_groups WHERE app_id=?', [appId])
      return rows.map(row => row.groupId)
    },
    // Check whether an application is installed in a group.
    async inGroup(appId, groupId) {
      const [rows] = await pool.query('SELECT 1 FROM kb_app_groups WHERE app_id=? AND group_id=? LIMIT 1', [appId, groupId])
      return Boolean(rows.length)
    },
    // Record an application or bot send idempotently.
    async recordSend(row) {
      const value = { id: row.id || randomUUID(), ...row, createdAt: row.createdAt || new Date() }
      try {
        await pool.query('INSERT INTO kb_app_sends SET ?', [{ id: value.id, sender_id: value.senderId, request_id: value.requestId || null, kind: value.kind, targets_json: JSON.stringify(value.targets), summary: value.summary, message_count: value.messageCount, status: value.status, error: value.error || null, created_at: value.createdAt }])
      } catch (error) {
        if (error.code !== 'ER_DUP_ENTRY') throw error
      }
      const [rows] = await pool.query('SELECT * FROM kb_app_sends WHERE sender_id=? AND ' + (value.requestId ? 'request_id=?' : 'id=?'), value.requestId ? [value.senderId, value.requestId] : [value.id])
      const result = rows[0]
      return result && { id: result.id, senderId: result.sender_id, requestId: result.request_id, kind: result.kind, targets: json(result.targets_json), summary: result.summary, messageCount: Number(result.message_count), status: result.status, error: result.error, createdAt: copyDate(result.created_at) }
    },
    // List send records for an application or bot.
    async listSends(senderId, { limit = 20, before } = {}) {
      const args = [senderId]
      let sql = 'SELECT * FROM kb_app_sends WHERE sender_id=?'
      if (before) {
        sql += ' AND created_at<?'
        args.push(new Date(before))
      }
      sql += ` ORDER BY created_at DESC LIMIT ${Math.min(Math.max(Number(limit) || 20, 1), 100)}`
      const [rows] = await pool.query(sql, args)
      return rows.map(row => ({ id: row.id, senderId: row.sender_id, requestId: row.request_id, kind: row.kind, targets: json(row.targets_json), summary: row.summary, messageCount: Number(row.message_count), status: row.status, error: row.error, createdAt: copyDate(row.created_at) }))
    },
    // Enable or disable notifications from one program sender.
    async setMute(userId, senderId, on) {
      if (on) await pool.query('INSERT IGNORE INTO kb_app_mutes (user_id,sender_id,created_at) VALUES (?,?,?)', [userId, senderId, new Date()])
      else await pool.query('DELETE FROM kb_app_mutes WHERE user_id=? AND sender_id=?', [userId, senderId])
      return this.isMuted(userId, senderId)
    },
    // List muted program senders for one user.
    async listMutes(userId) {
      const [rows] = await pool.query('SELECT user_id userId,sender_id senderId,created_at createdAt FROM kb_app_mutes WHERE user_id=? ORDER BY created_at DESC', [userId])
      return rows.map(row => ({ ...row, createdAt: copyDate(row.createdAt) }))
    },
    // Check whether a user muted one program sender.
    async isMuted(userId, senderId) {
      const [rows] = await pool.query('SELECT 1 FROM kb_app_mutes WHERE user_id=? AND sender_id=?', [userId, senderId])
      return Boolean(rows.length)
    },
  }
}

function appAvatar(app, base) { return app.avatarVersion ? `${base}/kb-projects/panel/skill-api/api/avatars/app/${app.id}?v=${app.avatarVersion}` : null }
function publicApp(app, base, mine = false, full = false, includeMine = true) { return { id:app.id,name:app.name,description:app.description,avatar:appAvatar(app,base),owner:{id:app.ownerId,name:app.ownerName},...(full?{status:app.status,...(app.disabledReason?{disabledReason:app.disabledReason}:{}),...(app.disabledByAdmin?{disabledByAdmin:true}:{}),...(app.callbackUrl?{callbackUrl:app.callbackUrl}:{}),createdAt:app.createdAt,updatedAt:app.updatedAt,lastUsedAt:app.lastUsedAt}:{}),...(includeMine?{mine}: {}) } }
function botView(bot) { return {id:bot.id,groupId:bot.groupId,name:bot.name,description:bot.description,signing:Boolean(bot.signSealed),createdBy:{id:bot.createdBy,name:bot.createdName},createdAt:bot.createdAt,lastUsedAt:bot.lastUsedAt} }
function parsePicture(value) { const match=typeof value==='string'&&/^data:image\/(webp|png|jpeg);base64,([A-Za-z0-9+/]+=*)$/.exec(value); const type=match?.[1], image=match?Buffer.from(match[2],'base64'):Buffer.alloc(0); const valid={png:image.subarray(0,4).toString('hex')==='89504e47',jpeg:image.subarray(0,3).toString('hex')==='ffd8ff',webp:image.subarray(0,4).toString('latin1')==='RIFF'&&image.subarray(8,12).toString('latin1')==='WEBP'}[type]; if(!valid) throw invalid('apps.avatar.type'); if(image.length>AVATAR_MAX) throw invalid('apps.avatar.tooLarge'); return {mime:`image/${type}`,image} }
function callback(value, allowLocal = false) { if(value===undefined) return undefined; if(value===null||value==='') return null; const v=text(value,'apps.invalid.callback',2048,{empty:true}); let u; try{u=new URL(v)}catch{throw invalid('apps.invalid.callback')}; if(allowLocal&&['http:','https:'].includes(u.protocol)&&!u.username&&!u.password) return v; if(u.protocol!=='https:'||u.username||u.password||u.hostname==='localhost'||isIP(u.hostname)||/^\[.*\]$/.test(u.hostname)) throw invalid('apps.callback.https'); return v }

export function createApps({ store, identity, getKey, getSigningSecret, groupAccess, publicBase = () => '', now = () => new Date(), log = console.info, limits = {}, allowLocalCallback = false } = {}) {
  const rate = new Map()
  const sendRate = new Map()
  const completedSendRequests = new Map()
  let lastRateCleanupAt = 0
  const limitValue = (names, fallback) => {
    const value = names.map(name => limits[name]).find(item => Number.isFinite(item))
    return value === undefined ? fallback : Number(value)
  }
  const sendCallsPerMinute = limitValue(['sendCallsPerMinute', 'callsPerMinute', 'minuteCalls'], 60)
  const sendMessagesPerHour = limitValue(['sendMessagesPerHour', 'messagesPerHour', 'hourMessages'], 2000)
  const tokenCallsPerMinute = limitValue(['tokenCallsPerMinute', 'tokenPerMinute'], 30)
  const botMessagesPerSecond = limitValue(['botMessagesPerSecond', 'botPerSecond'], 5)
  const botMessagesPerMinute = limitValue(['botMessagesPerMinute', 'botPerMinute'], 100)
  const cleanupRateTables = at => {
    const time = at.getTime()
    if (time - lastRateCleanupAt < 60_000) return
    lastRateCleanupAt = time
    const minute = Math.floor(time / 60_000)
    const hour = Math.floor(time / 3_600_000)
    const second = Math.floor(time / 1_000)
    for (const [key] of rate) {
      const bucket = Number(key.split(':').at(-1))
      if (Number.isFinite(bucket) && bucket < minute) rate.delete(key)
    }
    for (const [key] of sendRate) {
      const bucket = Number(key.split(':').at(-1))
      const limit = key.includes(':s:') ? second : key.includes(':h:') ? hour : minute
      if (Number.isFinite(bucket) && bucket < limit) sendRate.delete(key)
    }
    for (const [key, value] of completedSendRequests) {
      if (!value || value.bucket < hour) {
        if (value) value.registered = false
        completedSendRequests.delete(key)
      }
    }
  }
  const base = () => String(typeof publicBase==='function' ? publicBase() : publicBase).replace(/\/$/,'')
  const get = async appId => { const row=await store.getApp(appId); if(!row) throw appError('APP_NOT_FOUND',404); return row }
  const ownerOrAdmin = (user,row) => { const owner=user.id===row.ownerId, admin=Boolean(user.isAdmin); if(!owner&&!admin) throw appError('APP_FORBIDDEN',403); return {owner,admin} }
  const nameValue = async value => { const name=text(value,'apps.invalid.name',40); try { notReserved(name) } catch (error) { throw appError('APP_NAME_RESERVED', error.statusCode || 400) }; const users=await identity.listUsers({q:name}); if(users.some(u=>u.name===name)) throw appError('APP_NAME_CONFLICT',400,null,{key:'apps.conflict.userName'}); return name }
  const descriptionValue = value => value===undefined ? undefined : text(value,'apps.invalid.description',200,{empty:true,newline:true})
  const appView = (row,user,full=false) => publicApp(row,base(),user?.id===row.ownerId,full)
  async function setStatus(user, appId, status, reason = '') {
    for (;;) {
      const row = await get(appId), { owner, admin } = ownerOrAdmin(user, row)
      const disabling = status === 'disabled', adminHold = disabling && admin && !owner
      if (!disabling && row.disabledByAdmin && !admin) throw appError('APP_FORBIDDEN', 403, null, { key: 'apps.forbidden.adminDisabled' })
      if (row.status === status && (!adminHold || row.disabledByAdmin)) return { app: appView(row, user, true) }
      const at = now()
      const updated = await store.updateApp(appId, { status, disabledBy: disabling ? user.id : null,
        disabledByAdmin: adminHold, disabledAt: disabling ? at : null, disabledReason: disabling ? reason : null,
        ...(disabling ? { tokenEpoch: row.tokenEpoch + 1 } : {}), updatedAt: at }, row)
      if (!updated) continue // A concurrent transition won. Check its state and permissions again.
      log(JSON.stringify({ event: disabling ? 'app.disabled' : 'app.enabled', appId, by: user.id }))
      return { app: appView(updated, user, true) }
    }
  }
  const api = {
    // Create an application and return its initial secret.
    async create(user, input = {}) { const name=await nameValue(input.name), description=text(input.description??'','apps.invalid.description',200,{empty:true,newline:true}); if(await store.findAppByName(name,true)) throw nameConflict(); if(await store.countApps(user.id)>=20) throw appError('APP_LIMIT',429); const appSecret=secret(32), at=now(); const row={id:id(APP_PREFIX),name,description,ownerId:user.id,ownerName:user.name,secretSealed:sealSecret(appSecret,await getKey()),secretHash:hash(appSecret),previousSecretHash:null,previousExpiresAt:null,tokenEpoch:1,callbackUrl:null,status:'active',disabledBy:null,disabledByAdmin:false,disabledAt:null,disabledReason:null,avatarVersion:null,createdAt:at,updatedAt:at,lastUsedAt:null}; await store.createApp(row); log(JSON.stringify({event:'app.created',appId:row.id,by:user.id})); return {app:appView(row,user,true),appSecret}
    },
    // admin tells the panel whether to offer the switch to every app in the company.
    async list(user, { all = false } = {}) { return {admin:Boolean(user.isAdmin),apps:(await store.listApps({ownerId:user.id,all:Boolean(all&&user.isAdmin)})).map(row=>appView(row,user,true))}
    },
    // Search active applications by display name.
    async search(user,q) {
      const term=String(q??'').trim().toLowerCase(); const rows=(await store.listApps({all:true})).filter(r=>r.status==='active'&&r.name.toLowerCase().includes(term)).slice(0,20); return {apps:rows.map(r=>publicApp(r,base(),false,false,false))}
    },
    // Read an application, applying owner and administrator visibility rules.
    async get(user,appId) {
      const row=await get(appId), owner=user.id===row.ownerId, admin=Boolean(user.isAdmin); return {app:owner||admin ? appView(row,user,true) : publicApp(row,base(),false,false,false)}
    },
    // What a delivery to the app needs: where to send it and the secret to sign it with. Never leaves the server.
    async callbackTarget(appId) {
      const row = /^zya_[0-9a-f]{16}$/.test(String(appId)) ? await store.getApp(appId) : null
      if (!row) return null
      return { id: row.id, name: row.name, status: row.status, callbackUrl: row.callbackUrl ?? null, avatar: appAvatar(row, base()), secret: openSecret(row.secretSealed, await getKey()) }
    },
    /**
     * An address an app fetches one file of a message by (third batch: a file sent to it with a reply, or with a group
     * message naming it). Signed by this server, bound to the app, the message and the file, good until expiresAt.
     * Whether the app may still have the file is asked again when it is fetched.
     */
    async fileLink(appId, messageId, fileId, expiresAt) {
      const expires = Math.floor(new Date(expiresAt).getTime() / 1000)
      const sig = createHmac('sha256', await getSigningSecret()).update(`dazi-app-file:v1\n${appId}\n${messageId}\n${fileId}\n${expires}`).digest('base64url')
      return `${base()}/kb-projects/apps/skill-api/v1/files/${encodeURIComponent(messageId)}/${encodeURIComponent(fileId)}?app=${encodeURIComponent(appId)}&expires=${expires}&sig=${sig}`
    },
    /** The app a file address was made for, if it is one of ours, not run out, and the app is still in use. */
    async verifyFileLink({ appId, messageId, fileId, expires, sig }) {
      const invalid = () => appError('APP_FILE_LINK_INVALID', 403)
      if (!/^zya_[0-9a-f]{16}$/.test(String(appId ?? '')) || !/^\d{1,12}$/.test(String(expires ?? '')) || typeof sig !== 'string' || !sig) throw invalid()
      const expected = createHmac('sha256', await getSigningSecret()).update(`dazi-app-file:v1\n${appId}\n${messageId}\n${fileId}\n${expires}`).digest('base64url')
      if (!sameHash(hash(sig), hash(expected))) throw invalid()
      if (Number(expires) * 1000 <= now().getTime()) throw appError('APP_FILE_LINK_EXPIRED', 410)
      const row = await store.getApp(appId)
      if (!row || row.status !== 'active') throw appError('APP_DISABLED', 403)
      return { id: row.id, name: row.name }
    },
    // Whether this person may see how the app's deliveries went: its owner or an administrator.
    async mayManage(user, appId) {
      ownerOrAdmin(user, await get(appId))
      return true
    },
    // Update an application name, description, or callback URL.
    async update(user, appId, input = {}) { const row=await get(appId); if(user.id!==row.ownerId) throw appError('APP_FORBIDDEN',403,null,{key:'apps.forbidden.edit'}); const patch={updatedAt:now()}; if(input.name!==undefined){const n=await nameValue(input.name);if(n!==row.name&&await store.findAppByName(n,true))throw nameConflict();patch.name=n} if(input.description!==undefined)patch.description=descriptionValue(input.description); if(input.callbackUrl!==undefined)patch.callbackUrl=callback(input.callbackUrl,allowLocalCallback); const updated=await store.updateApp(appId,patch); return {app:appView(updated,user,true)}
    },
    // Set an application avatar.
    async setAvatar(user,appId,image) {
      const row=await get(appId); if(user.id!==row.ownerId) throw appError('APP_FORBIDDEN',403,null,{key:'apps.forbidden.avatar'}); const picture=parsePicture(image), version=hash(picture.image.toString('base64')).slice(0,12); await store.setAvatar(appId,picture); const updated=await store.updateApp(appId,{avatarVersion:version,updatedAt:now()}); return {app:appView(updated,user,true)}
    },
    // Read an application avatar image.
    async picture(appId) {
      const row=await get(appId); const picture=await store.getAvatar(row.id); if(!picture) return null; return {mime:picture.mime,image:picture.image}
    },
    // Reveal an application secret to its owner.
    async secret(user,appId) {
      const row=await get(appId); if(user.id!==row.ownerId) throw appError('APP_FORBIDDEN',403,null,{key:'apps.forbidden.secret'}); const appSecret=openSecret(row.secretSealed,await getKey()); log(JSON.stringify({event:'app.secret.viewed',appId,by:user.id})); return {appId,appSecret}
    },
    // Rotate an application secret.
    async rotate(user, appId, { revokeNow = false } = {}) { if(typeof revokeNow!=='boolean') throw appError('APP_BAD_REQUEST',400,{field:'revokeNow'},{key:'apps.badRequest.boolean'}); const row=await get(appId); if(user.id!==row.ownerId) throw appError('APP_FORBIDDEN',403,null,{key:'apps.forbidden.rotate'}); const appSecret=secret(32), at=now(); const patch={secretSealed:sealSecret(appSecret,await getKey()),secretHash:hash(appSecret),updatedAt:at}; if(revokeNow){patch.previousSecretHash=null;patch.previousExpiresAt=null;patch.tokenEpoch=row.tokenEpoch+1}else{patch.previousSecretHash=row.secretHash;patch.previousExpiresAt=new Date(at.getTime()+DAY)} await store.updateApp(appId,patch); log(JSON.stringify({event:'app.secret.rotated',appId,by:user.id,revokeNow:Boolean(revokeNow)})); return {appId,appSecret}
    },
    // Disable an application as its owner or an administrator.
    async disable(user, appId, { reason = '' } = {}) {
      return setStatus(user, appId, 'disabled', text(reason, 'apps.invalid.reason', 200, { empty: true }))
    },
    async enable(user, appId) {
      return setStatus(user, appId, 'active')
    },
    // Issue a short-lived application token after checking the application secret.
    async issueToken({ appId, appSecret }) { if(typeof appId!=='string'||typeof appSecret!=='string') throw appError('APP_UNAUTHORIZED',401); const row=await get(appId).catch(e=>{if(e.code==='APP_NOT_FOUND')throw appError('APP_UNAUTHORIZED',401);throw e}); const at=now(), current=sameHash(row.secretHash,hash(appSecret)), previous=row.previousSecretHash&&row.previousExpiresAt>at&&sameHash(row.previousSecretHash,hash(appSecret)); if(!current&&!previous) throw appError('APP_UNAUTHORIZED',401); if(row.status!=='active') throw appError('APP_DISABLED',403); cleanupRateTables(at); const bucket=Math.floor(at.getTime()/60000); const key=`${row.id}:${bucket}`, n=rate.get(key)||0; if(n>=tokenCallsPerMinute) throw appError('APP_RATE_LIMIT',429); rate.set(key,n+1); const payload=Buffer.from(JSON.stringify([row.id,row.tokenEpoch,at.getTime()+TOKEN_TTL])).toString('base64url'), sig=createHmac('sha256',await getSigningSecret()).update(`dazi-app-token:v1\n${payload}`).digest('base64url'), token=`zyt_${payload}.${sig}`; await store.updateApp(row.id,{lastUsedAt:at}); log(JSON.stringify({event:'app.token.issued',appId:row.id})); return {token,expiresIn:7200,tokenType:'Bearer'}
    },
    // Verify an application bearer token.
    async verifyToken(token) {
      const m=/^zyt_([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(String(token??'')); if(!m) throw appError('APP_TOKEN_INVALID',401); const expected=createHmac('sha256',await getSigningSecret()).update(`dazi-app-token:v1\n${m[1]}`).digest('base64url'); if(!sameHash(hash(m[2]),hash(expected))) throw appError('APP_TOKEN_INVALID',401); let payload; try{payload=JSON.parse(Buffer.from(m[1],'base64url').toString())}catch{throw appError('APP_TOKEN_INVALID',401)} const [appId,epoch,expires]=Array.isArray(payload)?payload:[]; if(!Array.isArray(payload)||payload.length!==3||typeof appId!=='string'||!Number.isInteger(epoch)||!Number.isInteger(expires)) throw appError('APP_TOKEN_INVALID',401); const row=await store.getApp(appId); if(!row||row.status!=='active'||expires<=now().getTime()||epoch!==row.tokenEpoch) throw row?.status==='disabled'?appError('APP_DISABLED',403):appError('APP_TOKEN_INVALID',401); return {id:row.id,name:row.name,owner:{id:row.ownerId,name:row.ownerName},avatar:appAvatar(row,base()),callbackUrl:row.callbackUrl}
    },
    // Add an application to a group.
    async addToGroup(user,groupId,appId) {
      const group=await groupAccess(user,groupId), row=await get(appId); if(row.status!=='active') throw appError('APP_DISABLED',403,null,{key:'apps.disabled.group'}); if(await store.inGroup(appId,groupId)) return {added:true}; if((await store.listGroupApps(groupId)).length>=20) throw appError('APP_GROUP_LIMIT',429); await store.addGroup({appId,groupId,addedBy:user.id,addedName:user.name,addedAt:now()}); log(JSON.stringify({event:'app.group.added',appId,groupId,by:user.id})); return {added:true}
    },
    // Remove an application from a group.
    async removeFromGroup(user,groupId,appId) {
      await groupAccess(user,groupId); await store.removeGroup(appId,groupId); log(JSON.stringify({event:'app.group.removed',appId,groupId,by:user.id})); return {removed:true}
    },
    // List applications and bots installed in a group.
    async groupApps(user,groupId) {
      await groupAccess(user,groupId); const rows=await store.listGroupApps(groupId), out=[]; for(const r of rows){const app=await store.getApp(r.appId);if(app?.status==='active')out.push({...publicApp(app,base(),false,false,false),listens:Boolean(app.callbackUrl),addedBy:{id:r.addedBy,name:r.addedName},addedAt:r.addedAt})} return {apps:out,bots:await api.bots(user,groupId)}
    },
    // Check whether an application is installed in a group.
    async inGroup(appId,groupId){
      return store.inGroup(appId,groupId)
    },
    // List groups where an application is installed.
    async groupsOf(appId){
      return store.listAppGroups(appId)
    },
    // Create a Webhook bot in a group.
    async createBot(user, groupId, input = {}) { if(input.signing!==undefined&&typeof input.signing!=='boolean') throw appError('APP_BAD_REQUEST',400,{field:'signing'},{key:'apps.badRequest.boolean'}); await groupAccess(user,groupId); const name=await nameValue(input.name); if(await store.findBotName(groupId,name)) throw botNameConflict(); if((await store.listBots(groupId)).length>=10)throw appError('APP_BOT_LIMIT',429); const key=secret(24), signSecret=input.signing?secret(24):null, at=now(), row={id:id(BOT_PREFIX),groupId,name,description:text(input.description??'','apps.invalid.botDescription',200,{empty:true,newline:true}),keySealed:sealSecret(key,await getKey()),keyHash:hash(key),signSealed:signSecret?sealSecret(signSecret,await getKey()):null,createdBy:user.id,createdName:user.name,createdAt:at,updatedAt:at,lastUsedAt:null,removedAt:null,removedBy:null}; await store.createBot(row); const result={bot:botView(row),url:`${base()}/kb-projects/apps/skill-api/hooks/${row.id}/${key}`}; if(signSecret)result.signSecret=signSecret; return result
    },
    // List active bots in a group.
    async bots(user,groupId){
      await groupAccess(user,groupId);return (await store.listBots(groupId)).map(botView)
    },
    // Return a bot address and signing secret.
    async botAddress(user,botId){
      const row=await getBot(store,botId); await groupAccess(user,row.groupId); const key=openSecret(row.keySealed,await getKey()), out={url:`${base()}/kb-projects/apps/skill-api/hooks/${row.id}/${key}`}; if(row.signSealed)out.signSecret=openSecret(row.signSealed,await getKey()); log(JSON.stringify({event:'bot.address.viewed',botId,by:user.id})); return out
    },
    // Rotate a bot address.
    async rotateBot(user,botId){
      const row=await getBot(store,botId); await groupAccess(user,row.groupId); if(row.removedAt)throw appError('APP_NOT_FOUND',404,null,{key:'apps.notFound.bot'}); const key=secret(24), signSecret=row.signSealed?secret(24):null; await store.updateBot(botId,{keySealed:sealSecret(key,await getKey()),keyHash:hash(key),signSealed:signSecret?sealSecret(signSecret,await getKey()):null,updatedAt:now()}); const out={url:`${base()}/kb-projects/apps/skill-api/hooks/${botId}/${key}`}; if(signSecret)out.signSecret=signSecret; return out
    },
    // Remove a bot from its group.
    async removeBot(user,botId){
      const row=await getBot(store,botId);await groupAccess(user,row.groupId);await store.updateBot(botId,{removedAt:now(),removedBy:user.id,updatedAt:now()});return {removed:true}
    },
    // Verify a bot address and optional signature.
    async verifyBot(botId, keyValue, { timestamp, sign } = {}) {const row=await store.getBot(botId); if(!row||row.removedAt||!sameHash(row.keyHash,hash(keyValue)))throw appError('APP_BOT_UNAUTHORIZED',401); if(row.signSealed){const ts=Number(timestamp); if(!Number.isInteger(ts)||Math.abs(Math.floor(now().getTime()/1000)-ts)>3600)throw appError('APP_BOT_UNAUTHORIZED',401); const signSecret=openSecret(row.signSealed,await getKey()), expected=createHmac('sha256',`${ts}\n${signSecret}`).update('').digest('base64'); if(typeof sign!=='string'||!sameHash(hash(sign),hash(expected)))throw appError('APP_BOT_UNAUTHORIZED',401)} await store.updateBot(botId,{lastUsedAt:now()});return {id:row.id,groupId:row.groupId,name:row.name}
    },
    // Record an application or bot send.
    async recordSend(input){
      return store.recordSend(input)
    },
    // List send records for an application.
    async sends(user, appId, options = {}){const row=await get(appId);ownerOrAdmin(user,row);return {sends:await store.listSends(`app:${appId}`,options)}
    },
    // Enforce the per-application call and message windows before a send.
    async limitSend(senderId, messageCount, { requestId = null, fingerprint = null, commit = true, countCall = true } = {}) {
      const at = now(), minute = Math.floor(at.getTime() / 60000), hour = Math.floor(at.getTime() / 3600000)
      cleanupRateTables(at)
      const minuteKey = `${senderId}:m:${minute}`, hourKey = `${senderId}:h:${hour}`
      const calls = sendRate.get(minuteKey) || 0, messages = sendRate.get(hourKey) || 0
      if (countCall) {
        if (calls >= sendCallsPerMinute) throw appError('APP_RATE_LIMIT', 429, null, { key: 'apps.rate.calls' })
        sendRate.set(minuteKey, calls + 1)
      }
      const requestKey = requestId ? `${senderId}:${requestId}` : null
      let completed = requestKey && completedSendRequests.get(requestKey)
      // A record from an earlier hour belongs to that hour: here it is a new request, whether or not the
      // whole-table cleanup (at most once a minute) has come round to it yet.
      if (completed && completed.bucket < hour) {
        completedSendRequests.delete(requestKey)
        completed.registered = false
        completed = null
      }
      if (completed && completed.fingerprint !== fingerprint) throw appError('APP_CONFLICT', 409)
      const replay = Boolean(completed)
      if (!replay && messages + Number(messageCount || 0) > sendMessagesPerHour) throw appError('APP_RATE_LIMIT', 429, null, { key: 'apps.rate.messages' })
      if (commit && !replay) {
        sendRate.set(hourKey, messages + Number(messageCount || 0))
      }
      if (!requestId) return undefined
      if (completed) return { replay: true, pending: completed.status === 'pending', record: completed, reserved: 0 }
      const record = { requestKey, bucket: hour, fingerprint, reserved: commit ? Number(messageCount || 0) : 0, used: 0, status: 'pending', registered: true, hourKey }
      completedSendRequests.set(requestKey, record)
      return { replay: false, reserved: record.reserved, record, requestKey, hourKey, hour, fingerprint }
    },
    // Return unused hourly reservation after a successful send. This method never throws.
    finishSend(reservation, created) {
      if (!reservation || reservation.replay && !reservation.pending) return
      const record = reservation.record
      if (!record || record.status === 'completed') return
      const added = Math.max(0, Number(created) || 0)
      record.used = Math.max(0, Math.min(record.reserved, record.used + added))
      const currentHour = Math.floor(now().getTime() / 3_600_000)
      const registered = record.registered && completedSendRequests.get(record.requestKey) === record
      if (currentHour === record.bucket && registered) {
        const current = sendRate.get(record.hourKey) || 0
        sendRate.set(record.hourKey, Math.max(0, current - record.reserved + record.used))
        record.status = 'completed'
        return
      }
      if (registered) completedSendRequests.delete(record.requestKey)
      record.registered = false
      record.status = 'completed'
    },
    // Record newly created messages when a multi-target send fails before final settlement.
    noteSendProgress(reservation, created) {
      const record = reservation?.record
      if (!record || record.status === 'completed') return
      record.used = Math.max(0, Math.min(record.reserved, record.used + Math.max(0, Number(created) || 0)))
    },
    // Expose only counter sizes for tests and diagnostics.
    rateStats() {
      return { rate: rate.size, sendRate: sendRate.size, completedSendRequests: completedSendRequests.size }
    },
    // Enforce the per-bot second and minute windows before a webhook send.
    async limitBot(senderId) {
      const at = now(), second = Math.floor(at.getTime() / 1000), minute = Math.floor(at.getTime() / 60000)
      cleanupRateTables(at)
      const secondKey = `${senderId}:s:${second}`, minuteKey = `${senderId}:m:${minute}`
      if ((sendRate.get(secondKey) || 0) >= botMessagesPerSecond || (sendRate.get(minuteKey) || 0) >= botMessagesPerMinute) throw appError('APP_RATE_LIMIT', 429, null, { key: 'apps.rate.bot' })
      sendRate.set(secondKey, (sendRate.get(secondKey) || 0) + 1)
      sendRate.set(minuteKey, (sendRate.get(minuteKey) || 0) + 1)
    },
    // Enable or disable notifications from a program sender.
    async mute(user,senderId,on){
      if(typeof on!=='boolean')throw appError('APP_BAD_REQUEST',400,{field:'on'},{key:'apps.badRequest.boolean'}); if(!/^(?:app:zya_[0-9a-f]{16}|bot:zyb_[0-9a-f]{16})$/.test(senderId))throw appError('APP_SENDER_NOT_FOUND',404); const exists=senderId.startsWith('app:')?await store.getApp(senderId.slice(4)):await store.getBot(senderId.slice(4)); if(!exists||exists.removedAt)throw appError('APP_SENDER_NOT_FOUND',404); const muted=await store.setMute(user.id,senderId,on); return {senderId,muted}
    },
    // List muted program senders.
    async mutes(user){
      return {mutes:await store.listMutes(user.id)}
    },
    // Check whether a sender is muted.
    async isMuted(userId,senderId){
      return store.isMuted(userId,senderId)
    },
  }
  return api
}
async function getBot(store,id){const row=await store.getBot(id);if(!row||row.removedAt)throw appError('APP_NOT_FOUND',404,null,{key:'apps.notFound.bot'});return row}

function fields(body, allowed) { if(!body||typeof body!=='object'||Array.isArray(body)) throw invalid('apps.body.object'); const extras=Object.keys(body).filter(k=>!allowed.includes(k)); if(extras.length)throw appError('APP_BAD_REQUEST',400) }
// Both answer in the language of the request (the panel's person, or what a program asks for with Accept-Language), and
// with the code each has always given: the panel's routes the error's own, the program API's one of its own APP_ codes.
function routeError(res,e){const status=[400,401,403,404,409,410,413,429,503].includes(e?.statusCode)?e.statusCode:500,locale=localeOf(res.req);res.status(status).json({error:status===500?t(locale,'api.error.SERVER_ERROR'):errorMessage(e,locale),...(e?.code?{code:e.code}:{})})}
function appRouteError(res, error) {
  const status = [400, 401, 403, 404, 409, 410, 413, 429, 503].includes(error?.statusCode) ? error.statusCode : 500
  const codes = { 400: 'APP_BAD_REQUEST', 401: 'APP_UNAUTHORIZED', 403: 'APP_FORBIDDEN', 404: 'APP_NOT_FOUND', 409: 'APP_CONFLICT', 410: 'APP_GONE', 413: 'APP_TOO_LARGE', 429: 'APP_RATE_LIMIT', 503: 'APP_UNAVAILABLE', 500: 'APP_INTERNAL' }
  const code = /^(?:APP_|CARD_)/.test(error?.code || '') && error.code !== 'APP_ERROR' ? error.code : codes[status]
  const locale = localeOf(res.req), failed = t(locale, 'api.error.SERVER_ERROR')
  res.status(status).json({ error: status === 500 ? failed : errorMessage(error, locale) || failed, code, ...(['CARD_INVALID', 'APP_IMAGE_UNKNOWN'].includes(code) && error?.field ? { field: error.field } : {}) })
}
export function registerAppPanelRoutes(app,base,apps,viewer,callbacks=null){
  // Register a panel route with authentication, JSON parsing, and common error handling.
  const route = (method, path, fn, { auth = true, limit } = {}) => {
    if (limit) app.use(base + path, express.json({ limit }))
    app[method](base + path, async (req, res) => {
      res.set('Cache-Control', 'no-store')
      try {
        const user = auth ? await viewer(req) : null
        const status = req.method === 'POST' && path.endsWith('apps') || req.method === 'POST' && path.endsWith('bots') ? 201 : 200
        res.status(status).json(await fn(req, res, user))
      } catch (error) {
        routeError(res, error)
      }
    })
  }
  route('get', '/apps', async (req, _res, user) => apps.list(user, { all: req.query.all === '1' }))
  route('post', '/apps', async (req, _res, user) => {
    fields(req.body, ['name', 'description'])
    return apps.create(user, req.body)
  })
  route('get', '/apps/search', async (req, _res, user) => apps.search(user, req.query.q))
  route('get', '/apps/:id', async (req, _res, user) => apps.get(user, req.params.id))
  route('patch', '/apps/:id', async (req, _res, user) => {
    fields(req.body, ['name', 'description', 'callbackUrl'])
    return apps.update(user, req.params.id, req.body)
  })
  route('post', '/apps/:id/avatar', async (req, _res, user) => {
    fields(req.body, ['image'])
    return apps.setAvatar(user, req.params.id, req.body.image)
  }, { limit: '256kb' })
  route('get', '/apps/:id/secret', async (req, _res, user) => apps.secret(user, req.params.id))
  route('post', '/apps/:id/secret/rotate', async (req, _res, user) => {
    fields(req.body, ['revokeNow'])
    return apps.rotate(user, req.params.id, req.body)
  })
  route('post', '/apps/:id/disable', async (req, _res, user) => {
    fields(req.body, ['reason'])
    return apps.disable(user, req.params.id, req.body)
  })
  route('post', '/apps/:id/enable', async (req, _res, user) => apps.enable(user, req.params.id))
  route('get', '/apps/:id/sends', async (req, _res, user) => apps.sends(user, req.params.id, { limit: req.query.limit, before: req.query.before }))
  // How the last deliveries to the app's callback address went, for its owner to see why a button did nothing.
  route('get', '/apps/:id/callbacks', async (req, _res, user) => {
    await apps.mayManage(user, req.params.id)
    return { callbacks: callbacks ? await callbacks.list(req.params.id, req.query.limit, { locale: localeOf(req) }) : [] }
  })
  // What anyone may know of an app they hear from: its name, and whether it takes replies.
  route('get', '/app-senders/:id', async (req, _res, user) => {
    const found = await apps.get(user, req.params.id)
    return { app: { id: found.app.id, name: found.app.name, description: found.app.description, avatar: found.app.avatar, replies: Boolean(callbacks && await callbacks.replyTarget(req.params.id)) } }
  })
  route('get', '/groups/:gid/apps', async (req, _res, user) => apps.groupApps(user, req.params.gid))
  route('post', '/groups/:gid/apps', async (req, _res, user) => {
    fields(req.body, ['appId'])
    return apps.addToGroup(user, req.params.gid, req.body.appId)
  })
  route('delete', '/groups/:gid/apps/:appId', async (req, _res, user) => apps.removeFromGroup(user, req.params.gid, req.params.appId))
  route('post', '/groups/:gid/bots', async (req, _res, user) => {
    fields(req.body, ['name', 'description', 'signing'])
    return apps.createBot(user, req.params.gid, req.body)
  })
  route('get', '/groups/:gid/bots/:botId/address', async (req, _res, user) => apps.botAddress(user, req.params.botId))
  route('post', '/groups/:gid/bots/:botId/rotate', async (req, _res, user) => apps.rotateBot(user, req.params.botId))
  route('delete', '/groups/:gid/bots/:botId', async (req, _res, user) => apps.removeBot(user, req.params.botId))
  route('get', '/app-mutes', async (req, _res, user) => apps.mutes(user))
  route('post', '/app-mutes', async (req, _res, user) => {
    fields(req.body, ['sender', 'on'])
    return apps.mute(user, req.body.sender, req.body.on)
  })
  // Serve an application avatar while keeping the response cacheable and isolated.
  app.get(base + '/avatars/app/:id', async (req, res) => {
    try {
      const picture = await apps.picture(req.params.id)
      if (!picture) return res.sendStatus(404)
      res.set({ 'Cache-Control': 'public, max-age=604800', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'", 'Content-Type': picture.mime })
      res.send(picture.image)
    } catch (error) {
      res.sendStatus(error.statusCode === 404 ? 404 : 500)
    }
  })
}
function bearer(req) {
  const value = String(req.get('Authorization') || '')
  const match = /^Bearer\s+(.+)$/i.exec(value)
  if (!match) throw appError('APP_TOKEN_INVALID', 401, null, { key: 'apps.token.missing' })
  return match[1]
}

function requestId(value, label = 'requestId') {
  if (typeof value !== 'string') throw invalid('apps.invalid.field', { field: label })
  const result = value.trim()
  if (!result || [...result].length > 128 || /[\u0000-\u001f\u007f]/.test(result)) throw invalid('apps.invalid.field', { field: label })
  return result
}

function sendFingerprint({ to, departments, groups, kind, text, card }) {
  return hash(JSON.stringify({ to, departments, groups, kind, text, card }))
}

function targetList(value, label) {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || !item.trim())) throw invalid('apps.invalid.stringArray', { field: label })
  return value.map(item => item.trim())
}

// A card from an app or a bot. Buttons that call the app back and inputs need somewhere to call: an app with no
// callback address may not send them. Pictures must be ones this sender uploaded.
async function outgoingCard(value, sender, { callbacks = null, senderId = '', hasCallback = false } = {}) {
  const card = normalizeCard(value, { sender })
  const interactive = card.elements.some(item => item.type === 'input' || item.type === 'select' || item.type === 'actions' && item.buttons.some(button => button.action === 'callback'))
  if (interactive && !(callbacks && hasCallback)) throw appError('APP_NO_CALLBACK', 400, null, { key: 'apps.noCallback.card' })
  if (cardImages(card).length) {
    if (!callbacks) throw appError('APP_UNAVAILABLE', 503)
    await callbacks.ownImages(senderId, card)
  }
  return card
}

// A card's words are kept in the language the app's request asked for; readers get them in their own.
function outgoingBody(body, card, locale) {
  if (body !== undefined && body !== null && card !== undefined && card !== null) throw invalid('apps.body.textOrCard')
  if (card !== undefined && card !== null) return cardText(card, { locale })
  if (body === undefined || body === null || !String(body).trim()) throw invalid('apps.body.missing')
  if (typeof body !== 'string' || [...body.trim()].length > 4000) throw invalid('apps.body.tooLong')
  return body.trim()
}

export function registerAppApiRoutes(app, { apps, messages, groups, callbacks = null, base = '/api/kb-projects/apps/skill-api' } = {}) {
  app.use(base, express.json({ limit: '64kb' }))
  app.use(base, (error, _req, res, next) => {
    if (!error) return next()
    if (error.type === 'entity.too.large') return appRouteError(res, appError('APP_TOO_LARGE', 413))
    if (error.type === 'entity.parse.failed') return appRouteError(res, appError('APP_BAD_REQUEST', 400, null, { key: 'apps.body.json' }))
    return next(error)
  })
  const route = (method, path, handler) => app[method](base + path, async (req, res) => {
    res.set('Cache-Control', 'no-store')
    try { res.json(await handler(req, res)) } catch (error) { appRouteError(res, error) }
  })
  route('post', '/v1/token', async req => { fields(req.body, ['appId', 'appSecret']); return apps.issueToken(req.body) })
  route('post', '/v1/messages', async req => {
    fields(req.body, ['to', 'departments', 'groups', 'text', 'card', 'kind', 'requestId'])
    const sender = await apps.verifyToken(bearer(req))
    const to = targetList(req.body.to, 'to'), departments = targetList(req.body.departments, 'departments'), groupIds = targetList(req.body.groups, 'groups')
    if (!to.length && !departments.length && !groupIds.length) throw invalid('apps.send.noTarget')
    if (groupIds.length > 20) throw invalid('apps.send.tooManyGroups')
    const kind = req.body.kind === undefined ? 'message' : String(req.body.kind).trim().toLowerCase()
    if (!['message', 'task'].includes(kind)) throw invalid('apps.send.kind')
    if (kind === 'task' && groupIds.length) throw invalid('apps.send.groupTask')
    if (groupIds.length && !groups) throw appError('GROUP_UNAVAILABLE', 503)
    const request = requestId(req.body.requestId)
    const card = req.body.card === undefined ? null : await outgoingCard(req.body.card, 'app', { callbacks, senderId: `app:${sender.id}`, hasCallback: Boolean(sender.callbackUrl) })
    const body = outgoingBody(req.body.text, card, localeOf(req))
    const resolved = await messages.machineRecipients({ to, departments, max: 200, allowEmpty: true })
    const groupTargets = []
    for (const groupId of groupIds) {
      if (!await apps.inGroup(sender.id, groupId)) throw appError('APP_GROUP_FORBIDDEN', 403, { group: groupId })
      const group = await groups.externalGroup(groupId)
      groupTargets.push(group)
    }
    const fingerprint = sendFingerprint({ to, departments, groups: groupIds, kind, text: card ? null : body, card })
    const reservation = await apps.limitSend(`app:${sender.id}`, resolved.people.length + groupTargets.length, { requestId: request, fingerprint, commit: true })
    const marks = { app: { id: sender.id, name: sender.name, avatar: sender.avatar ?? null }, ...(card ? { card } : {}) }
    // A send failure deliberately leaves its reservation consumed, so this settlement is not in finally.
    let direct, created = 0
    const sent = []
    try {
      direct = await messages.machineSend({ senderId: `app:${sender.id}`, senderName: sender.name, senderAvatar: sender.avatar, people: resolved.people, body, kind, requestId: request, marks, muted: (userId, senderId) => apps.isMuted(userId, senderId) })
      sent.push(...direct.sent)
      created = direct.created || 0
      for (const group of groupTargets) {
        const raw = `${request}:${group.id}`
        const groupRequest = raw.length <= 128 ? raw : `app:${createHash('sha256').update(raw).digest('hex')}`
        const message = await groups.externalSend({ groupId: group.id, actor: { id: `app:${sender.id}`, name: sender.name }, body, requestId: groupRequest, marks })
        sent.push({ kind: 'group', id: group.id, name: group.name, messageId: message.id })
        created += message.created === false ? 0 : 1
      }
    } catch (error) {
      // When the direct messages themselves broke off, the error says how many had been written by then.
      apps.noteSendProgress(reservation, direct ? created : Number(error?.created) || 0)
      throw error
    }
    apps.finishSend(reservation, created)
    if (card && callbacks) await callbacks.noteImages(card, sent.map(item => ({ messageId: item.messageId, place: item.kind === 'group' ? 'group' : 'dm' })))
    await apps.recordSend({ senderId: `app:${sender.id}`, requestId: request, kind, targets: [...resolved.people.map(person => ({ kind: 'user', id: person.id, name: person.name })), ...resolved.departments, ...groupTargets.map(group => ({ kind: 'group', id: group.id, name: group.name }))], summary: markdownToPlain(body, 60), messageCount: sent.length, status: direct.skipped.length ? 'partial' : 'sent' })
    return { requestId: request, kind, ...(direct.taskId ? { taskId: direct.taskId } : {}), sent, skipped: direct.skipped }
  })
  route('get', '/v1/messages/:messageId', async req => {
    const sender = await apps.verifyToken(bearer(req)), senderId = `app:${sender.id}`
    try { return await messages.machineMessage(req.params.messageId, senderId) } catch (error) {
      if (!groups || error.statusCode !== 404) throw error
      return groups.externalMessage(req.params.messageId, senderId)
    }
  })
  // Puts a new card in place of one this app sent: the same message, for everyone who has it.
  route('put', '/v1/messages/:messageId/card', async req => {
    fields(req.body, ['card'])
    const sender = await apps.verifyToken(bearer(req)), senderId = `app:${sender.id}`
    if (req.body.card === undefined || req.body.card === null) throw invalid('apps.card.missing')
    const card = await outgoingCard(req.body.card, 'app', { callbacks, senderId, hasCallback: Boolean(sender.callbackUrl) })
    let changed
    try { changed = await messages.machineCard(req.params.messageId, senderId, card) } catch (error) {
      if (!groups || error.statusCode !== 404) throw error
      changed = await groups.externalCard(req.params.messageId, senderId, card)
    }
    if (callbacks) await callbacks.noteImages(card, [{ messageId: changed.id, place: changed.groupId ? 'group' : 'dm' }])
    return changed
  })
  // A file an app was sent (with a reply to it, or with a group message naming it): the one-to-one message first, then
  // the group's. Each answers 404 alike for a file the app may not have, so nothing is told of other messages.
  const appFile = async (appId, messageId, fileId) => {
    try { return await messages.appFile(messageId, appId, String(fileId)) } catch (error) {
      if (!groups?.appFile || error.statusCode !== 404) throw error
      return groups.appFile(messageId, appId, String(fileId))
    }
  }
  // Fetched by the address the event gave: the address is the credential (signed, an hour). Large files in object
  // storage are a redirect to a signed address there; follow it.
  app.get(base + '/v1/files/:messageId/:fileId', async (req, res) => {
    res.set('Cache-Control', 'no-store')
    try {
      const sender = await apps.verifyFileLink({ appId: req.query.app, messageId: req.params.messageId, fileId: req.params.fileId, expires: req.query.expires, sig: req.query.sig })
      const file = await (await appFile(sender.id, req.params.messageId, req.params.fileId)).open()
      const disposition = `attachment; filename*=UTF-8''${encodeURIComponent(file.name || 'file')}`
      if (file.object) return res.status(302).set({ Location: file.object.url({ disposition }), 'X-Content-Type-Options': 'nosniff' }).end()
      await sendStoredFile(req, res, file, { 'Content-Type': file.mime || 'application/octet-stream', ...(file.size !== undefined ? { 'Content-Length': String(file.size) } : {}),
        'Content-Disposition': disposition, 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'" })
    } catch (error) { if (res.headersSent) res.destroy(error); else appRouteError(res, error) }
  })
  // A fresh address for one of those files, asked with the app's token: for when the one in the event has run out.
  route('get', '/v1/messages/:messageId/files/:fileId', async req => {
    const sender = await apps.verifyToken(bearer(req))
    const found = await appFile(sender.id, req.params.messageId, req.params.fileId)
    const expiresAt = new Date(Date.now() + FILE_LINK_TTL_MS)
    return { fileId: found.fileId, name: found.name, size: found.size, url: await apps.fileLink(sender.id, req.params.messageId, found.fileId, expiresAt), expiresAt: expiresAt.toISOString() }
  })
  // A picture is uploaded first (the request body is the picture itself); the answer's fileId goes into a card.
  const picture = handler => {
    const read = imageBody()
    return async (req, res) => {
      res.set('Cache-Control', 'no-store')
      // Who is sending is settled first: nothing of the body is read for someone who may not upload.
      let senderId
      try {
        if (!callbacks) throw appError('APP_UNAVAILABLE', 503)
        senderId = await handler(req)
      } catch (error) { return appRouteError(res, error) }
      read(req, res, async failed => {
        try {
          if (failed) throw failed.type === 'entity.too.large' ? appError('APP_TOO_LARGE', 413, null, { key: 'apps.tooLarge.image' }) : invalid('apps.body.unreadable')
          res.json(await callbacks.saveImage(senderId, req.body))
        } catch (error) { appRouteError(res, error) }
      })
    }
  }
  app.post(base + '/v1/images', picture(async req => `app:${(await apps.verifyToken(bearer(req))).id}`))
  // A webhook bot has no token: its address is its credential, and a signing bot signs in the query string.
  app.post(base + '/hooks/:botId/:key/images', picture(async req => {
    const bot = await apps.verifyBot(req.params.botId, req.params.key, { timestamp: req.query.timestamp, sign: req.query.sign })
    await apps.limitBot(`bot:${bot.id}`)
    return `bot:${bot.id}`
  }))
  route('get', '/v1/tasks/:taskId', async req => {
    const sender = await apps.verifyToken(bearer(req))
    return messages.machineTask(req.params.taskId, `app:${sender.id}`)
  })
  route('post', '/hooks/:botId/:key', async req => {
    fields(req.body, ['text', 'card', 'timestamp', 'sign'])
    const headerRequest = req.get('X-Request-Id')
    const request = headerRequest === undefined ? randomUUID() : requestId(headerRequest, 'X-Request-Id')
    const bot = await apps.verifyBot(req.params.botId, req.params.key, { timestamp: req.body.timestamp, sign: req.body.sign })
    const card = req.body.card === undefined ? null : await outgoingCard(req.body.card, 'bot', { callbacks, senderId: `bot:${bot.id}` })
    const body = outgoingBody(req.body.text, card, localeOf(req))
    await apps.limitBot(`bot:${bot.id}`)
    const marks = { bot: { id: bot.id, name: bot.name }, ...(card ? { card } : {}) }
    if (!groups) throw appError('GROUP_UNAVAILABLE', 503)
    const group = await groups.externalGroup(bot.groupId)
    const message = await groups.externalSend({ groupId: bot.groupId, actor: { id: `bot:${bot.id}`, name: bot.name }, body, requestId: request, marks })
    if (card && callbacks) await callbacks.noteImages(card, [{ messageId: message.id, place: 'group' }])
    await apps.recordSend({ senderId: `bot:${bot.id}`, requestId: request, kind: 'message', targets: [{ kind: 'group', id: bot.groupId, name: group.name }], summary: markdownToPlain(body, 60), messageCount: 1, status: 'sent' })
    return { ok: true, messageId: message.id }
  })
}
