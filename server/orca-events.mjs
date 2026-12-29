import { appError as localizedError } from './i18n/index.mjs'
import { EventEmitter } from 'node:events'

const BUFFER_MAX = 200
const PING_MS = 20_000
const MAX_HOLDER_LEN = 128
const MAX_NOTE_LEN = 200

function isoOf(value) {
  if (!value) return null
  if (typeof value === 'string') return value
  const date = value instanceof Date ? value : new Date(value)
  return Number.isFinite(+date) ? date.toISOString() : null
}

function parseSince(raw) {
  if (!raw) return null
  const date = new Date(String(raw))
  return Number.isFinite(+date) ? date : null
}

function isHandoff(message) {
  return message.type === 'message.handoff' || Boolean(message.handedAt || message.handed)
}

function isPassiveNotice(message) {
  return message.fromId === 'app:internal-recordings' || message.fromId === 'zhiyuan' || message.info === true
}

function isAutoMessage(event) {
  return event.type === 'message.new' || event.type === 'group.mention'
}

export function createUserEventHub({ origins = null, messageStore = null, messages = null, groups = null, replyRoutes = null, panelStore = null, apps = null } = {}) {
  const bus = new EventEmitter()
  bus.setMaxListeners(0)
  const buffers = new Map()
  const groupClaims = new Map()
  let seq = 0

  async function suppressAutoDelivery(userId, message, preferences, appMutes = new Map()) {
    if (isHandoff(message)) return false
    if (isPassiveNotice(message) || message.muted === true) return true
    const { fromId, groupId } = message
    const target = groupId ? `group:${groupId}` : fromId ? `person:${fromId}` : null
    if (!target) return false
    const prefs = preferences ?? await panelStore?.getConvPrefs(userId)
    if (prefs?.[target]?.muted === true) return true
    if (groupId || !/^(app|bot):/.test(fromId) || !apps) return false
    if (!appMutes.has(fromId)) appMutes.set(fromId, apps.isMuted(userId, fromId))
    return Boolean(await appMutes.get(fromId))
  }

  async function filterAutoDelivery(userId, rows, eligible) {
    if (!rows.some(eligible)) return rows
    const preferences = await panelStore?.getConvPrefs(userId) ?? {}
    const appMutes = new Map()
    const suppressed = await Promise.all(rows.map(r => eligible(r) && suppressAutoDelivery(userId, r, preferences, appMutes)))
    return rows.filter((_row, index) => !suppressed[index])
  }

  function push(userId, payload) {
    if (!userId || !payload?.type) return null
    const event = {
      id: String(++seq),
      at: new Date().toISOString(),
      ...payload,
    }
    let list = buffers.get(userId)
    if (!list) {
      list = []
      buffers.set(userId, list)
    }
    list.push(event)
    if (list.length > BUFFER_MAX) list.splice(0, list.length - BUFFER_MAX)
    bus.emit(`u:${userId}`, event)
    return event
  }

  async function emit(userId, payload) {
    if (!userId || !payload?.type) return null
    if (isAutoMessage(payload) && await suppressAutoDelivery(userId, payload)) return null
    let enriched = payload
    if (!enriched.origin && enriched.replyToId && origins) {
      try {
        const origin = await origins.get(userId, enriched.replyToId)
        if (origin) enriched = { ...enriched, origin, isEcho: true }
      } catch { /* best effort */ }
    }
    if (enriched.type === 'task.report' && !enriched.origin && enriched.messageId && origins) {
      try {
        const origin = await origins.get(userId, enriched.messageId)
        if (origin) enriched = { ...enriched, origin, isEcho: true }
      } catch { /* best effort */ }
    }
    return push(userId, enriched)
  }

  function emitSafe(userId, payload) {
    void emit(userId, payload).catch(() => {})
  }

  function subscribe(userId, listener) {
    const channel = `u:${userId}`
    bus.on(channel, listener)
    return () => bus.off(channel, listener)
  }

  function replay(userId, lastEventId) {
    const wanted = Number(lastEventId)
    if (!Number.isInteger(wanted) || wanted <= 0) return { missed: true, events: [] }
    const list = buffers.get(userId) || []
    if (!list.length) return { missed: true, events: [] }
    const firstId = Number(list[0].id)
    if (wanted < firstId - 1) return { missed: true, events: [] }
    return { missed: false, events: list.filter(ev => Number(ev.id) > wanted) }
  }

  async function replayForDelivery(principal, lastEventId) {
    const { missed, events } = replay(principal.id, lastEventId)
    const allowed = await filterAutoDelivery(principal.id, events, isAutoMessage)
    const groupMutes = new Map()
    const muted = await Promise.all(allowed.map(ev => {
      if (ev.type !== 'group.mention' || !ev.groupId || !groups?.isMuted) return false
      if (!groupMutes.has(ev.groupId)) {
        groupMutes.set(ev.groupId, groups.isMuted(principal, ev.groupId).catch(() => true))
      }
      return groupMutes.get(ev.groupId)
    }))
    return { missed, events: allowed.filter((_event, index) => !muted[index]) }
  }

  async function catchUp(principal, sinceRaw) {
    if (principal?.kind !== 'user') return []
    const since = parseSince(sinceRaw)
    if (!since || !messageStore) return []
    const out = []
    try {
      const rows = await messageStore.list(principal.id, { box: 'inbox', limit: 30 })
      const candidates = rows
        .filter(r => r && !r.marks?.desktopHandoff && r.fromId !== principal.id && !r.toDeletedAt && !r.outcome && !r.dismissedAt && new Date(r.createdAt) >= since)
        .sort((a, b) => +new Date(a.createdAt) - +new Date(b.createdAt))
      const recent = await filterAutoDelivery(principal.id, candidates, () => true)
      const replyToIds = [...new Set(recent.map(r => r.marks?.replyToId).filter(Boolean))]
      const originMap = replyToIds.length && origins ? await origins.many(principal.id, replyToIds) : new Map()
      for (const r of recent) {
        const replyToId = r.marks?.replyToId ?? null
        const origin = replyToId ? (originMap.get(replyToId) ?? null) : null
        out.push({
          id: `catchup:${r.id}`,
          at: isoOf(r.createdAt),
          type: 'message.new',
          messageId: r.id,
          fromId: r.fromId,
          fromName: r.fromName,
          fromApp: r.fromApp ?? r.marks?.app ?? null,
          body: r.body ?? '',
          attachments: r.attachments ?? [],
          sentAt: isoOf(r.createdAt),
          replyToId,
          taskId: r.taskId ?? null,
          readAt: isoOf(r.readAt),
          readBy: r.readBy ?? null,
          handedAt: isoOf(r.handedAt),
          handed: r.handed ?? null,
          toAgent: r.toAgent ?? null,
          heldBy: r.heldBy ?? null,
          origin,
          isEcho: Boolean(origin),
        })
      }
      if (replyRoutes) {
        const routes = await replyRoutes(principal, { since, reports: true })
        for (const rt of routes) {
          if (rt.outcome) {
            const orig = messageStore ? await messageStore.get(rt.messageId).catch(() => null) : null
            out.push({
              id: `catchup:report:${rt.messageId}`,
              at: isoOf(rt.at),
              type: 'task.report',
              messageId: rt.messageId,
              fromName: orig?.toName ?? '',
              outcome: rt.outcome,
              note: orig?.outcomeNote ?? '',
              body: orig?.body ?? '',
              sentAt: isoOf(rt.at),
              origin: rt.origin,
              isEcho: Boolean(rt.origin),
            })
          }
        }
      }
    } catch { /* best effort */ }
    return out
  }

  async function checkMessage(principal, messageId, { groupId = '' } = {}) {
    if (principal?.kind !== 'user') throw localizedError('MESSAGE_INVALID', 403, null, { key: 'messages.events.status' })
    const id = String(messageId ?? '').trim()
    if (!id || id.length > 64) throw localizedError('MESSAGE_INVALID', 400, null, { key: 'messages.events.id' })
    const gid = String(groupId ?? '').trim()
    if (gid && groups) {
      const groupHolder = groupClaims.get(`${principal.id}:${id}`)?.holder ?? null
      try {
        if (typeof groups.checkMessageFeedback === 'function') {
          const checked = await groups.checkMessageFeedback(principal, gid, id)
          const muted = checked.live && await suppressAutoDelivery(principal.id, { groupId: gid, muted: checked.muted })
          return { ...checked, muted: Boolean(muted), claimedBy: groupHolder }
        }
        const opened = await groups.open(principal, gid, id, false, false, 'agent')
        const msg = opened?.message || opened
        if (!msg || msg.recalled || msg.recalledAt) {
          return { exists: true, live: false, muted: false, readByHuman: false, hasHumanFeedback: true, feedbackReasons: ['recalled'], claimedBy: groupHolder }
        }
        const muted = await suppressAutoDelivery(principal.id, { groupId: gid })
        return { exists: true, live: true, muted, readByHuman: false, hasHumanFeedback: false, feedbackReasons: [], claimedBy: groupHolder }
      } catch {
        return { exists: true, live: false, muted: false, readByHuman: false, hasHumanFeedback: true, feedbackReasons: ['recalled_or_no_access'], claimedBy: groupHolder }
      }
    }
    if (!messageStore) return { exists: false, live: false, muted: false }
    const row = await messageStore.get(id)
    if (!row || row.toId !== principal.id || row.toDeletedAt) {
      const groupHolder = groupClaims.get(`${principal.id}:${id}`)?.holder ?? null
      return { exists: false, live: false, muted: false, claimedBy: groupHolder }
    }
    const readByHuman = Boolean(row.seenAt || (row.readAt && row.readBy === 'human'))
    const feedbackReasons = []
    if (row.marks?.desktopHandoff) feedbackReasons.push('desktop_handoff')
    if (row.outcome) feedbackReasons.push(`outcome:${row.outcome}`)
    if (row.dismissedAt) feedbackReasons.push('dismissed')
    const reactions = Array.isArray(row.marks?.reactions) ? row.marks.reactions : []
    if (reactions.some(r => r.id === principal.id && r.by === 'human')) {
      feedbackReasons.push('reaction')
    }
    if (!feedbackReasons.length && row.fromId && row.fromId !== principal.id && messageStore.between) {
      try {
        const since = new Date(row.createdAt)
        const between = await messageStore.between(principal.id, row.fromId, since)
        const replied = between.some(m =>
          m.fromId === principal.id
          && !m.fromAgent
          && !m.marks?.pat
          && +new Date(m.createdAt) > +since
        )
        if (replied) feedbackReasons.push('human_reply')
      } catch { /* best effort */ }
    }
    const claimedBy = row.heldBy || (row.workingAt && row.workingBy === 'agent' ? (row.workingNote || row.toAgent || 'agent') : null)
    return {
      exists: true,
      live: !row.outcome && !row.dismissedAt && !row.toDeletedAt,
      muted: await suppressAutoDelivery(principal.id, row),
      readByHuman,
      readAt: isoOf(row.seenAt || row.readAt),
      hasHumanFeedback: feedbackReasons.length > 0,
      feedbackReasons,
      claimedBy,
      handedAt: isoOf(row.handedAt),
      toAgent: row.toAgent ?? null,
      outcome: row.outcome ?? null,
      dismissed: Boolean(row.dismissedAt),
    }
  }

  async function claimMessage(principal, messageId, body = {}) {
    if (principal?.kind !== 'user') throw localizedError('MESSAGE_INVALID', 403, null, { key: 'messages.events.claim' })
    const id = String(messageId ?? '').trim()
    if (!id || id.length > 64) throw localizedError('MESSAGE_INVALID', 400, null, { key: 'messages.events.messageId' })
    const holder = String(body?.holder ?? '').trim().slice(0, MAX_HOLDER_LEN)
    if (!holder) throw localizedError('MESSAGE_INVALID', 400, null, { key: 'messages.events.holder' })
    const note = String(body?.note ?? '').trim().slice(0, MAX_NOTE_LEN)
    const groupId = String(body?.groupId ?? '').trim()
    if (groupId) {
      if (!groups) return { claimed: false, holder: null, missing: true }
      try {
        const opened = await groups.open(principal, groupId, id, false, false, 'agent', { bridgeClaim: true })
        if (opened?.desktopHandoff) return { claimed: false, holder: 'desktop' }
        const msg = opened?.message || opened
        if (!msg || msg.recalled || msg.recalledAt) {
          return { claimed: false, holder: null, outcome: 'recalled' }
        }
      } catch {
        return { claimed: false, holder: null, missing: true }
      }
      const key = `${principal.id}:${id}`
      const existing = groupClaims.get(key)
      if (existing && existing.holder !== holder) {
        return { claimed: false, holder: existing.holder }
      }
      groupClaims.set(key, { holder, at: Date.now() })
      if (groupClaims.size > 2000) {
        const cutoff = Date.now() - 24 * 3600 * 1000
        for (const [k, v] of groupClaims) {
          if (v.at < cutoff) groupClaims.delete(k)
        }
      }
      emitSafe(principal.id, { type: 'message.activity', kind: 'claimed', messageId: id, holder })
      return { claimed: true, holder }
    }
    if (!messageStore) return { claimed: false, holder: null, missing: true }
    const row = await messageStore.get(id)
    if (!row || row.toId !== principal.id || row.toDeletedAt) {
      return { claimed: false, holder: null, missing: true }
    }
    if (typeof messageStore.claimWork === 'function') {
      const result = await messageStore.claimWork(principal.id, id, holder, note)
      if (result.claimed) {
        emitSafe(principal.id, { type: 'message.activity', kind: 'claimed', messageId: id, holder })
      }
      return result
    }
    return { claimed: false, holder: null, missing: true }
  }

  return {
    emit,
    emitSafe,
    subscribe,
    replay,
    replayForDelivery,
    catchUp,
    checkMessage,
    claimMessage,
  }
}

export function registerUserEventRoutes(app, base, { scopeFor, access, fail, eventHub }) {
  if (!eventHub) return

  app.get(`${base}/context/events/check/:messageId`, async (req, res) => {
    try {
      const scope = await scopeFor(req)
      const result = await eventHub.checkMessage(scope.principal, req.params.messageId, { groupId: req.query.groupId || '' })
      await access.assertCurrent(scope)
      res.json(result)
    } catch (error) { fail(res, error) }
  })

  app.post(`${base}/context/events/claim/:messageId`, async (req, res) => {
    try {
      const scope = await scopeFor(req)
      const result = await eventHub.claimMessage(scope.principal, req.params.messageId, req.body || {})
      await access.assertCurrent(scope)
      res.json(result)
    } catch (error) { fail(res, error) }
  })

  app.get(`${base}/context/events/stream`, async (req, res) => {
    try {
      const scope = await scopeFor(req)
      await access.assertCurrent(scope)
      const me = scope.principal
      if (me?.kind !== 'user') throw localizedError('MESSAGE_INVALID', 403, null, { key: 'messages.events.subscribe' })

      res.set({
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
      })
      res.flushHeaders?.()

      let closed = false
      let ping = null
      let unsub = () => {}
      const cleanup = () => {
        if (closed) return
        closed = true
        if (ping) clearInterval(ping)
        unsub()
      }

      // 每次投递或保活前重验令牌与账号有效性，令牌吊销后立即断开
      const verifyStillValid = async () => {
        if (closed || res.writableEnded || res.destroyed) return false
        try {
          const freshScope = await scopeFor(req)
          await access.assertCurrent(freshScope)
          return freshScope.principal?.kind === 'user' && freshScope.principal?.id === me.id
        } catch {
          cleanup()
          if (!res.writableEnded && !res.destroyed) res.end()
          return false
        }
      }

      const writeEvent = ev => {
        if (closed || res.writableEnded || res.destroyed) return
        if (ev.id) res.write(`id: ${ev.id}\n`)
        res.write(`event: ${ev.type}\n`)
        res.write(`data: ${JSON.stringify(ev)}\n\n`)
      }

      const lastId = req.get('Last-Event-ID') || req.query.lastEventId || ''
      const since = req.query.since || ''

      // Subscribe first so no events are missed during catch-up.
      const seenIds = new Set()
      const queued = []
      let ready = false
      let deliverChain = Promise.resolve()
      unsub = eventHub.subscribe(me.id, ev => {
        if (!ready) {
          queued.push(ev)
          return
        }
        if (ev.id && seenIds.has(ev.id)) return
        if (ev.id) seenIds.add(ev.id)
        deliverChain = deliverChain.then(async () => {
          if (await verifyStillValid()) writeEvent(ev)
        })
      })

      res.write(`event: ready\ndata: ${JSON.stringify({ ok: true, userId: me.id, at: new Date().toISOString() })}\n\n`)

      if (lastId) {
        const { missed, events } = await eventHub.replayForDelivery(me, lastId)
        for (const ev of events) {
          seenIds.add(ev.id)
          if (!await verifyStillValid()) return
          writeEvent(ev)
        }
        if (missed && since) {
          const caught = await eventHub.catchUp(me, since)
          for (const ev of caught) {
            if (!await verifyStillValid()) return
            writeEvent(ev)
          }
        }
      } else if (since) {
        const caught = await eventHub.catchUp(me, since)
        for (const ev of caught) {
          if (!await verifyStillValid()) return
          writeEvent(ev)
        }
      }

      ready = true
      for (const ev of queued) {
        if (ev.id && seenIds.has(ev.id)) continue
        if (ev.id) seenIds.add(ev.id)
        if (!await verifyStillValid()) return
        writeEvent(ev)
      }
      queued.length = 0

      ping = setInterval(() => {
        deliverChain = deliverChain.then(async () => {
          if (await verifyStillValid()) res.write(`: ping ${Date.now()}\n\n`)
        })
      }, PING_MS)

      req.on('close', cleanup)
      req.on('aborted', cleanup)
      res.on('close', cleanup)
    } catch (error) {
      if (!res.headersSent) fail(res, error)
      else res.end()
    }
  })
}
