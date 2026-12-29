import { appError } from './i18n/index.mjs'
/**
 * 加急（催他干活）：介于轻拍/灵动岛与线下拍肩膀之间的桌面强触达催办机制。
 *
 * 硬口径：
 * 1. 普通档随消息提醒送达。加急要本人操作，或由 AI 带本人原话代发。
 * 2. 单事与全局统一 15 秒技能冷却 CD（发起人维度）。
 * 3. 对方响应（快捷回复 / 交给 AI / 进原对话）或原消息撤回、结清时，本轮催办态自动结清。
 * 4. 接收方离线时暂存待弹；超过 24 小时未送达自动降级为普通未读（expired），避免隔天惊吓。
 * 5. 接收方处于投屏 / 全屏演示 / 专注模式 / 开会中时，桌面端上报 protected，发起方实时看到保护暂缓回执。
 */
import { randomUUID } from 'node:crypto'

export const STRONG_POKE_COOLDOWN_MS = 15_000
export const STRONG_POKE_EXPIRE_MS = 24 * 60 * 60_000
export const STRONG_POKE_LIMITS = {
  note: 200,
  summary: 500,
  reply: 500,
  maxTargets: 30,
  outgoingWindowMs: 7 * 24 * 60 * 60_000,
}

const QUOTE_MAX = 1000
const AI_URGENT_DAILY_LIMIT = 5
const nudgeTier = value => {
  if (!['normal', 'urgent'].includes(value)) throw invalid('tier')
  return value
}

const ACTIVE_STATES = new Set(['pending', 'delivered', 'protected', 'snoozed'])
const TERMINAL_STATES = new Set(['replied', 'handed_ai', 'opened', 'cancelled', 'expired'])

const invalid = (key, params) => appError('STRONG_POKE_INVALID', 400, params, { key: 'messages.poke.' + key })
const forbidden = () => appError('STRONG_POKE_FORBIDDEN', 403)
const missing = () => appError('STRONG_POKE_NOT_FOUND', 404)

const cut = (text, max) => [...String(text ?? '')].slice(0, max).join('')
const iso = value => value ? new Date(value).toISOString() : null

function cleanText(value, max, label, required = false) {
  if (value === undefined || value === null) value = ''
  if (typeof value !== 'string') throw invalid('format', { label })
  const out = value.trim()
  if (required && !out) throw invalid('required', { label })
  if ([...out].length > max) throw invalid('length', { label, max })
  return out
}

function stripAiBackground(body) {
  const lines = String(body ?? '').replace(/^(?:>[^\n]*(?:\r?\n|$))+/, '').split(/\r?\n/)
  const idx = lines.findIndex((line, i) => i > 0 && (
    /^\s*(?:——+|---+)\s*背景/.test(line)
    || /^[ \t]*[#*【\[>]*[ \t]*背景[ \t（(，,：:]*给[^\n]{0,4}(?:AI|[Aa]gent)/.test(line)
    || /^[ \t]*[#*>]*[ \t]*(?:[【\[（(]给[^\n]{0,4}(?:AI|[Aa]gent)[^\n]{0,3}的背景[】\]）)]|给[^\n]{0,4}(?:AI|[Aa]gent)[^\n]{0,3}的背景[* \t]*[：:])/.test(line)
  ))
  return (idx < 0 ? lines : lines.slice(0, idx)).join('\n').replace(/\s+/g, ' ').trim()
}

function rowToView(row, { own = false } = {}) {
  return {
    id: row.id,
    sourceType: row.sourceType,
    messageId: row.messageId,
    groupId: row.groupId || null,
    groupName: row.groupName || null,
    taskSeq: row.taskSeq ?? null,
    senderId: row.senderId,
    senderName: row.senderName,
    targetId: row.targetId,
    targetName: row.targetName,
    tier: row.tier || 'urgent',
    ...(row.agentQuote ? { aiProxy: true, ...(own ? { agentQuote: row.agentQuote } : {}), proxyLabel: `由${row.senderName}的 AI 代发` } : {}),
    ...(row.dutyReply ? { dutyReply: row.dutyReply } : {}),
    note: row.note || '',
    summary: row.summary || '',
    sourceSentAt: iso(row.sourceSentAt),
    state: row.state,
    snoozeUntil: iso(row.snoozeUntil),
    snoozeLabel: row.snoozeLabel || null,
    replyText: row.replyText || null,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
    resolvedAt: iso(row.resolvedAt),
  }
}

export async function migrateStrongPokes(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_strong_pokes (
    id CHAR(36) NOT NULL PRIMARY KEY,
    source_type ENUM('dm','group') NOT NULL,
    message_id CHAR(36) NOT NULL,
    group_id CHAR(36) NULL,
    group_name VARCHAR(120) NULL,
    task_seq INT NULL,
    sender_id VARCHAR(128) NOT NULL,
    sender_name VARCHAR(128) NOT NULL,
    target_id VARCHAR(128) NOT NULL,
    target_name VARCHAR(128) NOT NULL,
    note VARCHAR(200) NOT NULL DEFAULT '',
    summary VARCHAR(500) NOT NULL DEFAULT '',
    source_sent_at DATETIME(3) NULL,
    state ENUM('pending','delivered','protected','snoozed','replied','handed_ai','opened','cancelled','expired') NOT NULL DEFAULT 'pending',
    snooze_until DATETIME(3) NULL,
    snooze_label VARCHAR(40) NULL,
    reply_text VARCHAR(500) NULL,
    created_at DATETIME(3) NOT NULL,
    updated_at DATETIME(3) NOT NULL,
    resolved_at DATETIME(3) NULL,
    INDEX idx_sp_sender_created (sender_id, created_at),
    INDEX idx_sp_target_state (target_id, state, created_at),
    INDEX idx_sp_message (source_type, message_id),
    INDEX idx_sp_sender_updated (sender_id, updated_at),
    INDEX idx_sp_target_updated (target_id, updated_at)
  ) CHARACTER SET utf8mb4`)
  const [columns] = await pool.query('SHOW COLUMNS FROM kb_strong_pokes')
  const existing = new Set(columns.map(col => col.Field))
  for (const [name, definition] of [
    ['tier', "VARCHAR(8) NOT NULL DEFAULT 'urgent'"],
    ['agent_quote', 'VARCHAR(1000) NULL'],
    ['duty_reply', 'VARCHAR(500) NULL'],
  ]) {
    if (!existing.has(name)) {
      try { await pool.query(`ALTER TABLE kb_strong_pokes ADD COLUMN ${name} ${definition}`) }
      catch (error) { if (error.code !== 'ER_DUP_FIELDNAME') throw error }
    }
  }
}

export function createMemoryStrongPokeStore() {
  const rows = new Map()
  const copy = row => row ? { ...row } : null
  const bump = (row, at) => {
    const ms = Math.max(+new Date(at), +new Date(row.updatedAt) + 1)
    row.updatedAt = new Date(ms)
  }
  let tail = Promise.resolve()
  const api = {
    async locked(_senderId, work) {
      const result = tail.then(() => work(api))
      tail = result.catch(() => {})
      return result
    },
    async markDutyReply(sourceType, messageId, targetId, reply, at, id, connection) {
      for (const row of rows.values()) {
        if ((!id || row.id === id) && row.sourceType === sourceType && row.messageId === messageId && row.targetId === targetId && row.state !== 'cancelled') {
          row.dutyReply = reply
          bump(row, at)
        }
      }
    },
    async latestSenderCreatedAt(senderId) {
      let latest = null
      for (const row of rows.values()) {
        if (row.senderId === senderId && (!latest || +new Date(row.createdAt) > +new Date(latest))) {
          latest = row.createdAt
        }
      }
      return latest
    },
    async insertMany(items) {
      for (const item of items) {
        // 同一发送者对同一消息同一目标未终态的旧强拍先并入新状态，防止重复堆叠两张同源卡。
        for (const existing of rows.values()) {
          if (
            existing.sourceType === item.sourceType
            && existing.messageId === item.messageId
            && existing.targetId === item.targetId
            && existing.senderId === item.senderId
            && (ACTIVE_STATES.has(existing.state) || existing.state === 'expired')
          ) {
            existing.state = 'cancelled'
            existing.resolvedAt = new Date(item.createdAt)
            bump(existing, item.createdAt)
          }
        }
        rows.set(item.id, { ...item })
      }
      return items.map(copy)
    },
    async get(id) {
      return copy(rows.get(id) ?? null)
    },
    async listIncoming(targetId, { includeExpired = false } = {}) {
      return [...rows.values()]
        .filter(r => r.targetId === targetId && (ACTIVE_STATES.has(r.state) || (includeExpired && r.state === 'expired')))
        .sort((a, b) => +new Date(a.createdAt) - +new Date(b.createdAt))
        .map(copy)
    },
    async listOutgoing(senderId, since) {
      const cutoff = +new Date(since)
      return [...rows.values()]
        .filter(r => r.senderId === senderId && +new Date(r.createdAt) >= cutoff)
        .sort((a, b) => +new Date(b.createdAt) - +new Date(a.createdAt))
        .map(copy)
    },
    async updateStatus(id, targetId, patch, now) {
      const row = rows.get(id)
      if (!row || row.targetId !== targetId) return null
      if (TERMINAL_STATES.has(row.state) && !(row.state === 'expired' && patch.state === 'opened')) return copy(row)
      row.state = patch.state
      row.snoozeUntil = patch.snoozeUntil ?? null
      row.snoozeLabel = patch.snoozeLabel ?? null
      if (patch.replyText !== undefined) row.replyText = patch.replyText
      if (TERMINAL_STATES.has(patch.state)) row.resolvedAt = new Date(now)
      bump(row, now)
      return copy(row)
    },
    async expireOldPending(targetId, cutoff, now) {
      const cutoffMs = +new Date(cutoff)
      let changed = 0
      for (const row of rows.values()) {
        if (row.targetId === targetId && row.state === 'pending' && row.tier !== 'normal' && +new Date(row.createdAt) < cutoffMs) {
          row.state = 'expired'
          row.resolvedAt = new Date(now)
          bump(row, now)
          changed++
        }
      }
      return changed
    },
    async cancelByMessage(sourceType, messageId, targetId, now) {
      let changed = 0
      for (const row of rows.values()) {
        if (
          row.sourceType === sourceType
          && row.messageId === messageId
          && (!targetId || row.targetId === targetId)
          && (ACTIVE_STATES.has(row.state) || row.state === 'expired')
        ) {
          row.state = 'cancelled'
          row.resolvedAt = new Date(now)
          bump(row, now)
          changed++
        }
      }
      return changed
    },
    async stamp(userId) {
      let maxUpdated = 0
      let count = 0
      for (const row of rows.values()) {
        if (row.senderId === userId || row.targetId === userId) {
          count++
          const ts = +new Date(row.updatedAt)
          if (ts > maxUpdated) maxUpdated = ts
        }
      }
      return `${count}:${maxUpdated}`
    },
  }
  return api
}

function sqlRowToObj(r) {
  return {
    id: r.id,
    sourceType: r.source_type,
    messageId: r.message_id,
    groupId: r.group_id,
    groupName: r.group_name,
    taskSeq: r.task_seq,
    senderId: r.sender_id,
    senderName: r.sender_name,
    targetId: r.target_id,
    targetName: r.target_name,
    tier: r.tier,
    agentQuote: r.agent_quote,
    dutyReply: r.duty_reply,
    note: r.note,
    summary: r.summary,
    sourceSentAt: r.source_sent_at,
    state: r.state,
    snoozeUntil: r.snooze_until,
    snoozeLabel: r.snooze_label,
    replyText: r.reply_text,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    resolvedAt: r.resolved_at,
  }
}

export function createStrongPokeStore(pool) {
  return {
    async locked(senderId, work) {
      const conn = await pool.getConnection()
      // A named lock also serializes the first send, when there is no sender row to lock.
      const key = `zy-nudge:${senderId}`.slice(0, 64)
      let locked = false
      try {
        const [[row]] = await conn.query('SELECT GET_LOCK(?, 5) AS acquired', [key])
        if (row.acquired !== 1) throw appError('STRONG_POKE_BUSY', 503)
        locked = true
        await conn.beginTransaction()
        const result = await work(createStrongPokeStore(conn))
        await conn.commit()
        return result
      } catch (error) {
        if (locked) await conn.rollback()
        throw error
      } finally {
        try { if (locked) await conn.query('SELECT RELEASE_LOCK(?)', [key]) }
        finally { conn.release() }
      }
    },
    async markDutyReply(sourceType, messageId, targetId, reply, at, id, connection) {
      await (connection?.query ? connection : pool).query(`UPDATE kb_strong_pokes SET duty_reply=?, updated_at=GREATEST(?, updated_at + INTERVAL 1000 MICROSECOND)
        WHERE source_type=? AND message_id=? AND target_id=? AND state<>'cancelled'${id ? ' AND id=?' : ''}`,
      [reply, at, sourceType, messageId, targetId, ...(id ? [id] : [])])
    },
    async latestSenderCreatedAt(senderId) {
      const [rows] = await pool.query(
        'SELECT created_at FROM kb_strong_pokes WHERE sender_id=? ORDER BY created_at DESC LIMIT 1',
        [senderId],
      )
      return rows[0]?.created_at ?? null
    },
    async insertMany(items) {
      if (!items.length) return []
      const now = new Date(items[0].createdAt)
      for (const item of items) {
        await pool.query(
          "UPDATE kb_strong_pokes SET state='cancelled', resolved_at=?, updated_at=? WHERE source_type=? AND message_id=? AND target_id=? AND sender_id=? AND state IN ('pending','delivered','protected','snoozed','expired')",
          [now, now, item.sourceType, item.messageId, item.targetId, item.senderId],
        )
        await pool.query(
          `INSERT INTO kb_strong_pokes (
            id, source_type, message_id, group_id, group_name, task_seq,
            sender_id, sender_name, target_id, target_name,
            note, summary, source_sent_at, state, snooze_until, snooze_label, reply_text,
            created_at, updated_at, resolved_at, tier, agent_quote
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [
            item.id, item.sourceType, item.messageId, item.groupId, item.groupName, item.taskSeq,
            item.senderId, item.senderName, item.targetId, item.targetName,
            item.note, item.summary, item.sourceSentAt ? new Date(item.sourceSentAt) : null,
            item.state, item.snoozeUntil ? new Date(item.snoozeUntil) : null, item.snoozeLabel, item.replyText,
            new Date(item.createdAt), new Date(item.updatedAt), item.resolvedAt ? new Date(item.resolvedAt) : null, item.tier || 'urgent', item.agentQuote || null,
          ],
        )
      }
      return items
    },
    async get(id) {
      const [rows] = await pool.query('SELECT * FROM kb_strong_pokes WHERE id=?', [id])
      return rows[0] ? sqlRowToObj(rows[0]) : null
    },
    async listIncoming(targetId, { includeExpired = false } = {}) {
      const states = [...ACTIVE_STATES, ...(includeExpired ? ['expired'] : [])]
      const [rows] = await pool.query(
        'SELECT * FROM kb_strong_pokes WHERE target_id=? AND state IN (?) ORDER BY created_at ASC',
        [targetId, states],
      )
      return rows.map(sqlRowToObj)
    },
    async listOutgoing(senderId, since) {
      const [rows] = await pool.query(
        'SELECT * FROM kb_strong_pokes WHERE sender_id=? AND created_at>=? ORDER BY created_at DESC',
        [senderId, new Date(since)],
      )
      return rows.map(sqlRowToObj)
    },
    async updateStatus(id, targetId, patch, now) {
      const at = new Date(now)
      const terminal = TERMINAL_STATES.has(patch.state)
      const [res] = await pool.query(
        `UPDATE kb_strong_pokes
         SET state=?, snooze_until=?, snooze_label=?, reply_text=COALESCE(?, reply_text),
             resolved_at=CASE WHEN ? THEN ? ELSE resolved_at END, updated_at=?
         WHERE id=? AND target_id=? AND (state IN ('pending','delivered','protected','snoozed') OR (state='expired' AND ?='opened'))`,
        [
          patch.state,
          patch.snoozeUntil ? new Date(patch.snoozeUntil) : null,
          patch.snoozeLabel ?? null,
          patch.replyText ?? null,
          terminal ? 1 : 0,
          at,
          at,
          id,
          targetId,
          patch.state,
        ],
      )
      if (!res?.affectedRows) {
        const existing = await this.get(id)
        return existing && existing.targetId === targetId ? existing : null
      }
      return this.get(id)
    },
    async expireOldPending(targetId, cutoff, now) {
      const at = new Date(now)
      const [res] = await pool.query(
        "UPDATE kb_strong_pokes SET state='expired', resolved_at=?, updated_at=? WHERE target_id=? AND state='pending' AND tier<>'normal' AND created_at<?",
        [at, at, targetId, new Date(cutoff)],
      )
      return res?.affectedRows ?? 0
    },
    async cancelByMessage(sourceType, messageId, targetId, now) {
      const at = new Date(now)
      const sql = targetId
        ? "UPDATE kb_strong_pokes SET state='cancelled', resolved_at=?, updated_at=? WHERE source_type=? AND message_id=? AND target_id=? AND state IN ('pending','delivered','protected','snoozed','expired')"
        : "UPDATE kb_strong_pokes SET state='cancelled', resolved_at=?, updated_at=? WHERE source_type=? AND message_id=? AND state IN ('pending','delivered','protected','snoozed','expired')"
      const params = targetId ? [at, at, sourceType, messageId, targetId] : [at, at, sourceType, messageId]
      const [res] = await pool.query(sql, params)
      return res?.affectedRows ?? 0
    },
    async stamp(userId) {
      const [rows] = await pool.query(
        'SELECT COUNT(*) AS cnt, MAX(UNIX_TIMESTAMP(updated_at) * 1000 + MICROSECOND(updated_at) DIV 1000) AS latest FROM kb_strong_pokes WHERE sender_id=? OR target_id=?',
        [userId, userId],
      )
      const cnt = Number(rows[0]?.cnt ?? 0)
      const latest = Math.floor(Number(rows[0]?.latest ?? 0))
      return `${cnt}:${latest}`
    },
  }
}

export function createStrongPokes({
  store,
  messages,
  groups = null,
  onNudge = null,
  now = () => new Date(),
  cooldownMs = STRONG_POKE_COOLDOWN_MS,
  expireMs = STRONG_POKE_EXPIRE_MS,
}) {
  if (!store) throw new Error('strong-pokes store is required')

  const requireMe = principal => {
    if (!principal?.id) throw forbidden()
    return principal
  }
  const resolvingReplyKeys = new Set()

  async function send(me, targets, { tier, agentQuote = null, note = '' }) {
    if (!targets.length || targets.length > STRONG_POKE_LIMITS.maxTargets) throw invalid('targetCount')
    const result = await store.locked(me.id, async db => {
      const at = now()
      const atMs = +at
      const lastAt = await db.latestSenderCreatedAt(me.id)
      if (lastAt) {
        const elapsed = atMs - +new Date(lastAt)
        if (elapsed < cooldownMs) {
          const retryAfterMs = cooldownMs - elapsed
          const waitSec = Math.max(1, Math.ceil(retryAfterMs / 1000))
          throw appError('STRONG_POKE_COOLDOWN', 429, { waitSec }, {
            retryAfterMs,
            cooldownUntil: +new Date(lastAt) + cooldownMs,
          })
        }
      }

      if (agentQuote) {
        const day = Math.floor((atMs + 8 * 3600_000) / 86_400_000) * 86_400_000 - 8 * 3600_000
        const sent = await db.listOutgoing(me.id, new Date(day))
        for (const target of targets) {
          if (sent.filter(row => row.targetId === target.id && row.agentQuote).length >= AI_URGENT_DAILY_LIMIT) {
            throw appError('NUDGE_AI_DAILY_LIMIT', 429)
          }
        }
      }
      const items = targets.map(t => ({
        id: randomUUID(), sourceType: t.sourceType, messageId: t.messageId, groupId: t.groupId,
        groupName: t.groupName, taskSeq: t.taskSeq, senderId: me.id, senderName: me.name || me.id,
        targetId: t.id, targetName: t.name, note, summary: t.summary, tier, agentQuote,
        sourceSentAt: t.sourceSentAt ? new Date(t.sourceSentAt) : at,
        state: 'pending', snoozeUntil: null, snoozeLabel: null, replyText: null,
        createdAt: at, updatedAt: at, resolvedAt: null,
      }))
      await db.insertMany(items)
      return { pokes: items.map(row => rowToView(row, { own: true })), cooldownMs, cooldownUntil: atMs + cooldownMs, serverNow: atMs }
    })
    if (onNudge) {
      const delivered = await Promise.allSettled(result.pokes.map((poke, index) => onNudge(poke, targets[index].originalBody)))
      for (const [index, outcome] of delivered.entries()) {
        if (outcome.status === 'rejected') console.error('催办值守事项写入失败', result.pokes[index].id, outcome.reason?.code || outcome.reason?.name)
      }
    }
    return result
  }

  async function activeFor(me) {
    const at = now()
    await store.expireOldPending(me.id, new Date(+at - expireMs), at)
    return visibleIncoming(me, await store.listIncoming(me.id, { includeExpired: true }))
  }

  async function visibleIncoming(me, rows) {
    if (!groups?.membership) return rows
    const groupIds = [...new Set(rows.map(row => row.groupId).filter(Boolean))]
    const access = new Map(await Promise.all(groupIds.map(async id => [
      id, await groups.membership(me, id).catch(() => null),
    ])))
    return rows.filter(row => !row.groupId || access.get(row.groupId))
  }

  return {
    // Called by the lane and decision services after they validate the source and claim their own throttle.
    sendResolved(principal, targets, tier) {
      return send(requireMe(principal), targets.map(target => ({
        ...target, summary: cut(stripAiBackground(target.body), STRONG_POKE_LIMITS.summary), originalBody: target.body,
      })), { tier: nudgeTier(tier) })
    },
    async lookup(id) {
      const row = await store.get(id)
      return row && rowToView(row)
    },
    async reminders(principal) {
      const me = requireMe(principal)
      return (await activeFor(me)).filter(row => row.tier === 'normal' || row.state === 'expired')
        .map(row => rowToView({ ...row, tier: 'normal' }))
    },
    async active(principal) {
      return (await activeFor(requireMe(principal))).map(row => rowToView(row.state === 'expired' ? { ...row, tier: 'normal' } : row))
    },
    async dutyReported({ id, sourceType, messageId, targetId, reply }, connection) {
      return store.markDutyReply(sourceType, messageId, targetId, cut(reply, STRONG_POKE_LIMITS.reply), now(), id, connection)
    },
    async trigger(principal, input = {}, { via = 'human' } = {}) {
      const me = requireMe(principal)
      if (!['human', 'agent'].includes(via) || input.fromAgent || (via === 'agent' && input.tier == null)) throw forbidden()
      const tier = nudgeTier(input.tier ?? (via === 'agent' ? 'normal' : 'urgent'))
      const agentQuote = via === 'agent' && tier === 'urgent'
        ? cleanText(input.quote, QUOTE_MAX, '本人要求加急的原话', true) : null
      let messageId = cleanText(input.messageId, 64, '消息 ID', true)
      const note = cleanText(input.note, STRONG_POKE_LIMITS.note, '催办附言')
      if (input.to !== undefined && !Array.isArray(input.to)) throw invalid('targetNames')
      if (input.targetIds !== undefined && !Array.isArray(input.targetIds)) throw invalid('targetIds')
      const names = Array.isArray(input.to) ? [...new Set(input.to.map(name => cleanText(name, 128, '同事姓名', true)))] : []
      let sourceType = input.sourceType
      let resolvedGroup = input.groupId
      if (via === 'agent' && !sourceType) {
        const groupSource = await groups?.locateForForward(me, messageId)
        resolvedGroup = groupSource?.groupId
        sourceType = resolvedGroup ? 'group' : 'dm'
        if (groupSource) messageId = groupSource.messageId
      }
      if (!['dm', 'group'].includes(sourceType)) throw invalid('sourceType')

      let targets = []
      let groupId = null
      let groupName = null
      let taskSeq = null
      let summary = ''
      let originalBody = ''
      let sourceSentAt = null

      if (sourceType === 'dm') {
        if (!messages?.getStrongPokeSource) throw appError('STRONG_POKE_UNAVAILABLE', 503)
        const src = await messages.getStrongPokeSource(me, messageId)
        if (!src) throw appError('MESSAGE_NOT_FOUND', 404)
        messageId = src.id
        if (src.fromId !== me.id) throw forbidden()
        if (src.recalled) throw invalid('recalled')
        if (src.settled) throw invalid('done')
        if (src.toSelf || src.toApp || !src.toId || src.toId === me.id) {
          throw invalid('peer')
        }
        if (names.some(name => name !== src.toId && name !== src.toName)) throw invalid('originalRecipient')
        originalBody = src.body
        targets = [{ id: src.toId, name: src.toName || src.toId }]
        summary = cut(stripAiBackground(src.body) || '待处理的私聊消息', STRONG_POKE_LIMITS.summary)
        sourceSentAt = src.createdAt
      } else {
        if (!groups?.getStrongPokeSource) throw appError('STRONG_POKE_UNAVAILABLE', 503)
        const gid = cleanText(resolvedGroup, 64, 'groupId', true)
        const src = await groups.getStrongPokeSource(me, gid, messageId)
        if (!src) throw appError('MESSAGE_NOT_FOUND', 404)
        if (src.fromId !== me.id) throw forbidden()
        if (src.recalled) throw invalid('recalled')
        if (src.settled) throw invalid('settled')

        const memberById = new Map((src.members || []).map(m => [m.id, m.name]))
        const repliedSet = new Set(src.repliedUserIds || [])
        if (via === 'agent' && Array.isArray(input.targetIds)) throw invalid('byName')
        const fromNames = names.map(name => {
          const matches = (src.members || []).filter(member => member.id === name || member.name === name)
          if (matches.length !== 1) throw invalid('uniqueMember', { name })
          return matches[0].id
        })
        const requestedIds = names.length ? fromNames : Array.isArray(input?.targetIds)
          ? [...new Set(input.targetIds.map(x => String(x ?? '').trim()).filter(Boolean))]
          : (src.defaultTargetIds?.length || input.tier == null ? src.defaultTargetIds || [] : src.allUnreadTargetIds || [])

        if (!requestedIds.length) throw invalid('empty')
        if (requestedIds.length > STRONG_POKE_LIMITS.maxTargets) {
          throw invalid('targets', { max: STRONG_POKE_LIMITS.maxTargets })
        }
        for (const uid of requestedIds) {
          if (uid === me.id || !memberById.has(uid)) {
            if (input.tier == null) continue
            throw invalid('invalidMember')
          }
          if (input.tier == null && via === 'human' && repliedSet.has(uid)) continue
          targets.push({ id: uid, name: memberById.get(uid) || uid })
        }
        if (!targets.length) throw invalid('gone')
        originalBody = src.body
        groupId = src.groupId
        groupName = src.groupName
        taskSeq = src.seq ?? null
        summary = cut(stripAiBackground(src.body) || '待处理的群消息', STRONG_POKE_LIMITS.summary)
        sourceSentAt = src.createdAt
      }

      return send(me, targets.map(target => ({ ...target, sourceType, messageId, groupId, groupName, taskSeq, summary, sourceSentAt, originalBody })), { tier, agentQuote, note })

    },

    /**
     * 拉取当前用户的待处理强拍（接收方）与近期发出回执（发起方）及冷却态。
     * 同时把离线超过 24 小时未送达的 pending 记录自动降级为 expired。
     */
    async list(principal, { includeNormal = false } = {}) {
      const me = requireMe(principal)
      const at = now()
      const atMs = +at
      await store.expireOldPending(me.id, new Date(atMs - expireMs), at)
      const [incoming, outgoing, lastAt] = await Promise.all([
        store.listIncoming(me.id),
        store.listOutgoing(me.id, new Date(atMs - STRONG_POKE_LIMITS.outgoingWindowMs)),
        store.latestSenderCreatedAt(me.id),
      ])
      const cooldownUntil = lastAt && (atMs - +new Date(lastAt)) < cooldownMs
        ? +new Date(lastAt) + cooldownMs
        : 0
      const visible = await visibleIncoming(me, incoming)
      return {
        incoming: visible.filter(row => row.tier !== 'normal').map(rowToView),
        ...(includeNormal ? { reminders: visible.filter(row => row.tier === 'normal').map(rowToView) } : {}),
        outgoing: outgoing.map(row => rowToView(row, { own: true })),
        cooldownUntil,
        cooldownMs,
        serverNow: atMs,
      }
    },

    /**
     * 接收方上报投递 / 防投屏保护 / 延后状态。
     */
    async reportStatus(principal, id, input = {}) {
      const me = requireMe(principal)
      const pokeId = cleanText(id, 64, 'id', true)
      const rawStatus = String(input?.status ?? '').trim()
      if (!['delivered', 'protected', 'snoozed', 'collapsed'].includes(rawStatus)) {
        throw invalid('status')
      }
      const existing = await store.get(pokeId)
      if (!existing || existing.targetId !== me.id) throw missing()
      if (TERMINAL_STATES.has(existing.state)) return { poke: rowToView(existing) }

      const at = now()
      let nextState = rawStatus
      let snoozeUntil = null
      let snoozeLabel = null
      if (rawStatus === 'collapsed' || (rawStatus === 'snoozed' && input?.collapsed === true)) {
        // 复用现有 snoozed 枚举避免修改生产表结构，通过固定标签「已暂时收起」区分主动收起与定时/散会延后
        nextState = 'snoozed'
        snoozeUntil = null
        snoozeLabel = '已暂时收起'
      } else if (rawStatus === 'snoozed') {
        const afterMeeting = input?.afterMeeting === true
        if (afterMeeting) {
          snoozeLabel = '散会后'
          snoozeUntil = null
        } else {
          const mins = Math.floor(Number(input?.snoozeMinutes) || 0)
          if (![10, 15, 60].includes(mins)) throw invalid('delay')
          snoozeUntil = new Date(+at + mins * 60_000)
          snoozeLabel = cleanText(input?.snoozeLabel || (mins === 15 ? '15 分钟后' : '1 小时后'), 40, 'snoozeLabel', false)
        }
      }
      const updated = await store.updateStatus(pokeId, me.id, { state: nextState, snoozeUntil, snoozeLabel }, at)
      return { poke: rowToView(updated) }
    },

    /**
     * 接收方 3 秒闭环响应：快捷回复 / 交给我的 AI 干 / 进原对话看。
     * 一旦响应立即结清本轮催办态，并回执发起方。
     */
    async respond(principal, id, input = {}, { via = 'human' } = {}) {
      const me = requireMe(principal)
      const pokeId = cleanText(id, 64, 'id', true)
      const action = String(input?.action ?? '').trim()
      if (!['reply', 'handoff_ai', 'open'].includes(action)) {
        throw invalid('action')
      }
      const existing = await store.get(pokeId)
      if (!existing || existing.targetId !== me.id) throw missing()
      if (TERMINAL_STATES.has(existing.state) && !(existing.state === 'expired' && action === 'open')) {
        return { poke: rowToView(existing), alreadyResolved: true }
      }

      const at = now()
      let replyText = null
      let sentMessage = null

      if (action === 'reply') {
        replyText = cleanText(input?.text, STRONG_POKE_LIMITS.reply, 'text', true)
        const replyKey = `${existing.sourceType}:${existing.messageId}:${me.id}`
        resolvingReplyKeys.add(replyKey)
        try {
          if (existing.sourceType === 'dm') {
            const quoteSnippet = cut(existing.summary, 60)
            const replyBody = quoteSnippet ? `> ${existing.senderName}：${quoteSnippet}\n${replyText}` : replyText
            sentMessage = await messages.send(
              { principal: me },
              { to: existing.senderId, recipientIds: [existing.senderId], body: replyBody, replyToId: existing.messageId },
              { via },
            )
          } else if (groups && existing.groupId) {
            const grpRes = await groups.send(
              me,
              existing.groupId,
              { body: replyText, replyToId: existing.messageId },
              via,
            )
            sentMessage = grpRes?.message || grpRes
          }
        } finally {
          resolvingReplyKeys.delete(replyKey)
        }
      } else if (action === 'handoff_ai') {
        const agent = input?.agent ? String(input.agent).trim() : undefined
        if (existing.sourceType === 'dm' && messages?.handoff) {
          await messages.handoff(me, existing.messageId, agent)
        } else if (existing.sourceType === 'group' && groups?.handoff && existing.groupId) {
          await groups.handoff(me, existing.groupId, existing.messageId, { ...(agent ? { agent } : {}) })
        }
      }

      const nextState = action === 'reply' ? 'replied' : action === 'handoff_ai' ? 'handed_ai' : 'opened'
      const updated = await store.updateStatus(pokeId, me.id, { state: nextState, replyText }, at)
      return {
        poke: rowToView(updated),
        ...(sentMessage ? { sentMessage } : {}),
      }
    },

    /**
     * 原消息被撤回、完成或目标人已在原会话回复时自动结清。
     */
    async cancelForMessage({ sourceType, messageId, targetId = null }) {
      if (!sourceType || !messageId) return 0
      if (targetId && resolvingReplyKeys.has(`${sourceType}:${messageId}:${targetId}`)) return 0
      return store.cancelByMessage(sourceType, messageId, targetId, now())
    },

    async stamp(principal) {
      if (!principal?.id) return '0:0'
      return store.stamp(principal.id)
    },
  }
}
