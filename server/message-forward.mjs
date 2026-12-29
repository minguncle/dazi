import { randomUUID } from 'node:crypto'
import { appError, t, DEFAULT_LOCALE, localeForUser } from './i18n/index.mjs'
import { AGENTS } from './messages.mjs'

const NOTE_MAX = 1000
const BODY_MAX = 6000
const REQUEST_ID_MAX = 128
const IMAGE_EXT = /\.(?:png|jpe?g|gif|webp|bmp|svg|avif|heic|heif)$/i

const AI_SEP_RULES = [
  /\n+\s*(?:——+|---+)\s*背景[^\n]*(?:——+|---+|）|\))?\s*\n+([\s\S]+)$/,
  /\n+[ \t]*[#*【\[>]*[ \t]*背景[ \t（(，,：:]*给[^\n]{0,4}(?:AI|[Aa]gent)[^\n]{0,3}看(?:[^\n）)】\]：:]{0,12}[）)】\]])?[*—\- \t]*(?:[：:][ \t]*\n*|\n+)([\s\S]+)$/,
  /\n+[ \t]*[#*>]*[ \t]*(?:[【\[（(]给[^\n]{0,4}(?:AI|[Aa]gent)[^\n]{0,3}的背景[】\]）)][* \t]*[：:]?|给[^\n]{0,4}(?:AI|[Aa]gent)[^\n]{0,3}的背景[* \t]*[：:])[ \t]*\n*([\s\S]+)$/,
]

export function splitAiContext(raw) {
  const text = String(raw ?? '')
  const hit = AI_SEP_RULES
    .map(rule => rule.exec(text))
    .filter(match => match && match.index > 0)
    .sort((a, b) => a.index - b.index)[0]
  if (!hit) return { humanBody: text.trim(), aiContext: '' }
  return {
    humanBody: text.slice(0, hit.index).trim(),
    aiContext: String(hit[1] ?? '').trim(),
  }
}

function formatTimeCN(dateValue) {
  const d = new Date(dateValue)
  if (Number.isNaN(d.getTime())) return ''
  const cn = new Date(d.getTime() + 8 * 3600_000)
  const pad = n => String(n).padStart(2, '0')
  return `${cn.getUTCFullYear()}-${pad(cn.getUTCMonth() + 1)}-${pad(cn.getUTCDate())} ${pad(cn.getUTCHours())}:${pad(cn.getUTCMinutes())}`
}

function titleFromUri(uri, locale) {
  try {
    return decodeURIComponent(String(uri ?? '').replace(/\/+$/, '').split('/').pop() || t(locale, 'messages.forward.entry')).replace(/^\d{4}-\d{2}-\d{2}_/, '')
  } catch {
    return t(locale, 'messages.forward.entry')
  }
}

function isImageAttachment(att, mime = '') {
  if (String(mime || '').toLowerCase().startsWith('image/')) return true
  const name = String(att?.fileName ?? att?.title ?? '').trim()
  return IMAGE_EXT.test(name)
}

function isTransientError(error) {
  if (!error) return false
  if (error.code === 'FORWARD_CHECK_UNAVAILABLE') return true
  const code = Number(error.statusCode || error.status || 0)
  if (code >= 500 || code === 408 || code === 429) return true
  if (error.name === 'TimeoutError' || error.name === 'AbortError') return true
  return false
}

export function formatForwardBody(note, forwardMeta, originalBody, locale = DEFAULT_LOCALE) {
  const cleanNote = String(note ?? '').trim()
  const cleanOrig = String(originalBody ?? '').trim()
  const timeText = formatTimeCN(forwardMeta.originSentAt)
  const header = t(locale, 'messages.forward.header', { author: forwardMeta.originAuthorName, time: timeText ? ' · ' + timeText : '', sender: forwardMeta.forwardedByName })
  const parts = []
  if (cleanNote) parts.push(cleanNote)
  parts.push(cleanOrig ? `${header}\n${cleanOrig}` : header)
  return parts.join('\n\n')
}

export function createMessageForward({
  messages,
  groups,
  checkFile,
  checkEntryShare,
  shareEntry,
  revokeEntryShare,
} = {}) {
  const who = principal => {
    if (!principal || principal.kind !== 'user' || !principal.id) throw appError('FORWARD_INVALID', 401, null, { key: 'messages.forward.login' })
    return principal
  }
  const inFlightRequests = new Set()

  async function resolveSource(principal, { sourceType, messageId, groupId } = {}) {
    const id = String(messageId ?? '').trim()
    if (!id) throw appError('FORWARD_INVALID', 400, null, { key: 'messages.forward.id' })
    const kind = sourceType ? String(sourceType).trim().toLowerCase() : ''
    if (kind && !['dm', 'group'].includes(kind)) throw appError('FORWARD_INVALID', 400, null, { key: 'messages.forward.source' })

    if (kind === 'group' || groupId) {
      if (!groups) throw appError('FORWARD_INVALID', 503, null, { key: 'messages.forward.groups' })
      const located = typeof groups.locateForForward === 'function'
        ? await groups.locateForForward(principal, id, String(groupId ?? '').trim() || null)
        : { groupId: String(groupId ?? '').trim() || await groups.locate(id), messageId: id }
      if (!located?.groupId) throw appError('MESSAGE_NOT_FOUND', 404, null, { key: 'messages.forward.missing' })
      return groups.getForwardSource(principal, located.groupId, located.messageId)
    }

    if (kind === 'dm') {
      const dm = await messages.getForwardSource(principal, id)
      if (!dm) throw appError('MESSAGE_NOT_FOUND', 404, null, { key: 'messages.forward.missing' })
      return dm
    }

    const dm = await messages.getForwardSource(principal, id)
    if (dm) return dm
    if (groups) {
      const located = typeof groups.locateForForward === 'function'
        ? await groups.locateForForward(principal, id, null)
        : (await groups.locate(id) ? { groupId: await groups.locate(id), messageId: id } : null)
      if (located?.groupId) return groups.getForwardSource(principal, located.groupId, located.messageId)
    }
    throw appError('MESSAGE_NOT_FOUND', 404, null, { key: 'messages.forward.missing' })
  }

  async function resolveTarget(principal, { targetType, to, recipientId, targetGroupId } = {}, { optional = false, via = 'agent', checkPause = false } = {}) {
    const kind = targetType ? String(targetType).trim().toLowerCase() : (targetGroupId ? 'group' : (to || recipientId ? 'user' : ''))
    if (!kind) {
      if (optional) return null
      throw appError('FORWARD_INVALID', 400, null, { key: 'messages.forward.target' })
    }
    if (!['user', 'group'].includes(kind)) throw appError('FORWARD_INVALID', 400, null, { key: 'messages.forward.type' })
    if (kind === 'user') {
      const targetVal = String(recipientId ?? to ?? '').trim()
      if (!targetVal) {
        if (optional) return null
        throw appError('FORWARD_INVALID', 400, null, { key: 'messages.forward.person' })
      }
      const person = await messages.resolveForwardUser(principal, targetVal, { strictId: Boolean(recipientId) })
      return { targetType: 'user', person, recipients: [person] }
    }
    if (!groups) throw appError('FORWARD_INVALID', 503, null, { key: 'messages.forward.groups' })
    const gid = String(targetGroupId ?? '').trim()
    if (!gid) {
      if (optional) return null
      throw appError('FORWARD_INVALID', 400, null, { key: 'messages.forward.group' })
    }
    const target = await groups.getForwardTarget(principal, gid, { via, checkPause })
    return { targetType: 'group', groupId: target.groupId, groupName: target.groupName, recipients: Array.isArray(target.members) ? target.members : [] }
  }

  async function inspectAttachments(me, rawAttachments = []) {
    const locale = localeForUser(me)
    const list = Array.isArray(rawAttachments) ? rawAttachments : []
    const items = []
    for (const att of list) {
      if (!att || typeof att !== 'object') continue
      if (att.uri) {
        const uri = String(att.uri)
        const key = `kb:${uri}`
        const fallbackTitle = String(att.title || titleFromUri(uri, locale))
        let checked
        try {
          checked = await checkEntryShare(me, uri, att.fileId || null)
        } catch (error) {
          if (isTransientError(error)) {
            throw appError('FORWARD_CHECK_UNAVAILABLE', 503, null, { key: 'messages.forward.entryOffline' })
          }
          // A minute goes out only by its own share: here it is one more attachment that cannot go along, which the
          // person leaves out like any other. The message itself may still be forwarded without it.
          if (error?.code === 'RECORDING_SHARE_ONLY') {
            items.push({ key, kind: 'kb', uri, title: fallbackTitle, status: 'no_permission', willShare: false, code: error.code, reason: error.message })
            continue
          }
          const status = error?.statusCode === 403 ? 'no_permission' : 'invalid'
          checked = {
            ok: false,
            status,
            reason: status === 'no_permission'
              ? t(locale, 'messages.forward.restricted')
              : (error?.message || t(locale, 'messages.forward.deleted')),
          }
        }
        items.push({
          key,
          kind: 'kb',
          uri,
          title: checked?.entry?.title || fallbackTitle,
          project: checked?.entry?.project || att.project || '',
          ...(att.fileId ? { fileId: att.fileId } : {}),
          ...(att.fileName ? { fileName: att.fileName } : {}),
          ...(att.fileSize ? { fileSize: Number(att.fileSize) } : {}),
          status: checked?.ok ? 'ok' : (checked?.status || 'invalid'),
          willShare: Boolean(checked?.ok && checked?.willShare !== false),
          reason: checked?.ok ? '' : String(checked?.reason || t(locale, 'messages.forward.cannotShare')),
        })
      } else if (att.fileId) {
        const fileId = String(att.fileId)
        const key = `file:${fileId}`
        let checked
        try {
          checked = await checkFile(fileId, locale)
        } catch (error) {
          if (isTransientError(error)) {
            throw appError('FORWARD_CHECK_UNAVAILABLE', 503, null, { key: 'messages.forward.fileOffline' })
          }
          checked = { ok: false, status: 'invalid', reason: error?.message || t(locale, 'messages.forward.fileGone') }
        }
        const fileName = checked?.meta?.fileName || att.fileName || att.title || t(locale, 'messages.forward.file')
        const fileSize = Number(checked?.meta?.fileSize ?? att.fileSize ?? 0)
        const mime = checked?.meta?.mime || ''
        items.push({
          key,
          kind: isImageAttachment({ fileName, title: fileName }, mime) ? 'image' : 'file',
          fileId,
          fileName,
          title: checked?.meta?.title || fileName,
          fileSize,
          ...(mime ? { mime } : {}),
          status: checked?.ok ? 'ok' : 'invalid',
          willShare: false,
          reason: checked?.ok ? '' : String(checked?.reason || t(locale, 'messages.forward.fileGone')),
        })
      }
    }
    return items
  }

  async function findExistingByRequest(me, reqId) {
    if (!reqId) return null
    if (typeof messages.findForwardByRequest === 'function') {
      const dmHit = await messages.findForwardByRequest(me, reqId)
      if (dmHit) return dmHit
    }
    if (groups && typeof groups.findForwardByRequest === 'function') {
      const grpHit = await groups.findForwardByRequest(me, reqId)
      if (grpHit) return grpHit
    }
    return null
  }

  async function rollbackGrants(me, promotionIds) {
    if (typeof revokeEntryShare !== 'function' || !promotionIds.length) return
    for (const pid of promotionIds) {
      await revokeEntryShare(me, pid).catch(() => {})
    }
  }

  return {
    async preview(principal, input = {}, { via = 'agent' } = {}) {
      const me = who(principal)
      const locale = localeForUser(me)
      const source = await resolveSource(me, input)
      const target = await resolveTarget(me, input, { optional: true, via, checkPause: false })
      const attachments = await inspectAttachments(me, source.attachments)
      const { humanBody, aiContext } = splitAiContext(source.body)
      const unavailable = attachments.filter(item => item.status !== 'ok')
      return {
        ok: true,
        source: {
          sourceType: source.sourceType,
          messageId: source.id,
          ...(source.groupId ? { groupId: source.groupId, groupName: source.groupName } : {}),
          originAuthorId: source.fromId,
          originAuthorName: source.fromName,
          ...(source.fromAgent ? { originAuthorAgent: source.fromAgent } : {}),
          originSentAt: new Date(source.createdAt).toISOString(),
          body: source.body,
          humanBody,
          aiContext,
          hasAiContext: Boolean(aiContext),
          ...(source.card ? { card: source.card } : {}),
          ...(source.replyQuote ? { replyQuote: source.replyQuote } : {}),
        },
        ...(target ? {
          target: target.targetType === 'user'
            ? { targetType: 'user', id: target.person.id, name: target.person.name }
            : { targetType: 'group', id: target.groupId, name: target.groupName },
        } : {}),
        attachments,
        hasIssues: unavailable.length > 0,
        issueCount: unavailable.length,
      }
    },

    async forward(principal, input = {}, { via = 'agent' } = {}) {
      const name = String(input.fromAgent ?? '').toLowerCase()
      input = { ...input, fromAgent: via === 'human' ? null : AGENTS.includes(name) ? name : 'Agent' }
      const me = who(principal)
      const locale = localeForUser(me)
      const note = typeof input.note === 'string' ? input.note.trim() : ''
      if ([...note].length > NOTE_MAX) throw appError('FORWARD_INVALID', 400, { n: NOTE_MAX }, { key: 'messages.forward.maxNote' })

      let reqId = ''
      if (input.requestId !== undefined && input.requestId !== null && String(input.requestId).trim() !== '') {
        if (typeof input.requestId !== 'string') throw appError('FORWARD_INVALID', 400, null, { key: 'messages.forward.badRequest' })
        reqId = input.requestId.trim()
        if (reqId.length > REQUEST_ID_MAX) throw appError('FORWARD_INVALID', 400, null, { key: 'messages.forward.requestLength' })
      }

      const source = await resolveSource(me, input)
      // 先解析目标但不触发群停发，确保已成功落库的幂等重放不会被停发检查拦下。
      const target = await resolveTarget(me, input, { optional: false, via, checkPause: false })
      const hasSkipKeysParam = Array.isArray(input.skipKeys)
      const confirmedSkipKeys = new Set(
        hasSkipKeysParam ? input.skipKeys.map(k => String(k ?? '').trim()).filter(Boolean) : [],
      )
      const normalizedSkipKeys = [...confirmedSkipKeys].sort()

      const lockKey = reqId ? `${me.id}:${reqId}` : ''
      if (lockKey) {
        if (inFlightRequests.has(lockKey)) {
          throw appError('FORWARD_REQUEST_ID_CONFLICT', 409, null, { key: 'messages.forward.busy' })
        }
        inFlightRequests.add(lockKey)
      }

      try {
        // 幂等与跨目标/变内容冲突校验：必须在停发检查和任何分享授权前执行。
        if (reqId) {
          const existing = await findExistingByRequest(me, reqId)
          if (existing) {
            const sameTarget = existing.targetType === target.targetType && (
              target.targetType === 'user'
                ? existing.recipientId === target.person.id
                : existing.groupId === target.groupId
            )
            const ef = existing.forward
            const prevSkip = Array.isArray(ef?.confirmedSkipKeys) ? [...ef.confirmedSkipKeys].sort() : []
            const sameSkip = prevSkip.length === normalizedSkipKeys.length && prevSkip.every((k, i) => k === normalizedSkipKeys[i])
            const samePayload = Boolean(
              ef
              && ef.sourceType === source.sourceType
              && ef.sourceMessageId === source.id
              && String(ef.note ?? '') === note
              && sameSkip,
            )
            if (!sameTarget || !samePayload) {
              throw appError('FORWARD_REQUEST_ID_CONFLICT', 409, null, { key: 'messages.forward.conflict' })
            }
            const omitted = Array.isArray(ef?.omittedAttachments) ? ef.omittedAttachments : []
            if (existing.targetType === 'user') {
              return {
                ok: true,
                targetType: 'user',
                to: { id: existing.recipientId, name: existing.recipientName },
                message: existing.message,
                omittedAttachments: omitted,
              }
            }
            return {
              ok: true,
              targetType: 'group',
              groupId: existing.groupId,
              groupName: existing.groupName,
              message: existing.message,
              omittedAttachments: omitted,
            }
          }
        }

        // 确认不是幂等重放后，再执行群 AI 停发检查（在产生任何分享授权前拦截）。
        if (target.targetType === 'group' && via !== 'human' && typeof groups.checkForwardPause === 'function') {
          await groups.checkForwardPause(me, target.groupId, { via })
        }

        const inspected = await inspectAttachments(me, source.attachments)
        const unavailable = inspected.filter(item => item.status !== 'ok')
        const skipUnavailable = input.skipUnavailable === true

        if (unavailable.length > 0) {
          const unconfirmed = unavailable.filter(item => !confirmedSkipKeys.has(item.key))
          if (!skipUnavailable || !hasSkipKeysParam || unconfirmed.length > 0) {
            const err = appError('FORWARD_ATTACHMENTS_UNAVAILABLE', 409, null, { key: 'messages.forward.confirm' })
            err.details = { unavailable, attachments: inspected }
            throw err
          }
        }

        const validItems = inspected.filter(item => item.status === 'ok')
        if (!note && !String(source.body ?? '').trim() && !source.card && !validItems.length) {
          throw appError('FORWARD_INVALID', 400, null, { key: 'messages.forward.empty' })
        }

        const preMeta = {
          sourceType: source.sourceType,
          sourceMessageId: source.id,
          ...(source.groupId ? { sourceGroupId: source.groupId, sourceGroupName: source.groupName } : {}),
          originAuthorId: source.fromId,
          originAuthorName: source.fromName,
          ...(source.fromAgent ? { originAuthorAgent: source.fromAgent } : {}),
          originSentAt: new Date(source.createdAt).toISOString(),
          forwardedById: me.id,
          forwardedByName: me.name,
          ...(via !== 'human' && input.fromAgent ? { forwardedByAgent: String(input.fromAgent).trim().toLowerCase() } : {}),
          forwardedAt: new Date().toISOString(),
          note,
          originalBody: source.body,
          ...(source.card ? { originalCard: source.card } : {}),
          ...(source.replyQuote ? { replyQuote: source.replyQuote } : {}),
          ...(normalizedSkipKeys.length ? { confirmedSkipKeys: normalizedSkipKeys } : {}),
        }
        const combinedBody = formatForwardBody(note, preMeta, source.body, localeForUser(me))
        if (combinedBody.length > BODY_MAX) {
          throw appError('FORWARD_INVALID', 400, { n: BODY_MAX }, { key: 'messages.forward.total' })
        }

        const omittedAttachments = unavailable.map(item => ({
          key: item.key,
          kind: item.kind,
          title: item.title || item.fileName || t(locale, 'messages.forward.attachment'),
          status: item.status,
          reason: item.reason,
        }))

        const finalAttachments = []
        const shareFailed = []
        const grantedPromotionIds = []
        const latestAttachments = inspected.map(item => ({ ...item }))
        let hasKbAttachment = false

        try {
          for (const item of validItems) {
            if (item.kind === 'kb') {
              hasKbAttachment = true
              const sharedWith = [me.id]
              let sharedMeta = { uri: item.uri, title: item.title, ...(item.project ? { project: item.project } : {}) }
              let failedReason = ''
              let failedStatus = 'invalid'
              for (const person of target.recipients) {
                if (!person?.id || person.id === me.id || sharedWith.includes(person.id)) continue
                try {
                  let trackedHere = false
                  const res = await shareEntry(me, item.uri, person, {
                    onGrant: pid => {
                      if (pid && !trackedHere) {
                        trackedHere = true
                        grantedPromotionIds.push(pid)
                      }
                    },
                  })
                  if (res?.createdPromotionId && !trackedHere) grantedPromotionIds.push(res.createdPromotionId)
                  sharedMeta = {
                    ...sharedMeta,
                    uri: res?.uri ?? sharedMeta.uri,
                    title: res?.title ?? sharedMeta.title,
                    ...(res?.project ? { project: res.project } : {}),
                    ...(res?.fileId ? { fileId: res.fileId, fileName: res.fileName, fileSize: res.fileSize } : {}),
                  }
                  sharedWith.push(person.id)
                } catch (error) {
                  if (error?.code === 'RECORDING_SHARE_ONLY') throw error
                  if (isTransientError(error)) {
                    throw appError('FORWARD_CHECK_UNAVAILABLE', 503, null, { key: 'messages.forward.shareOffline' })
                  }
                  failedStatus = error?.statusCode === 403 ? 'no_permission' : 'invalid'
                  failedReason = failedStatus === 'no_permission'
                    ? t(locale, 'messages.forward.restricted')
                    : (error?.message || t(locale, 'messages.forward.failed'))
                  break
                }
              }
              if (failedReason) {
                const failedItem = { ...item, status: failedStatus, willShare: false, reason: failedReason }
                shareFailed.push(failedItem)
                const idx = latestAttachments.findIndex(x => x.key === item.key)
                if (idx >= 0) latestAttachments[idx] = failedItem
              } else {
                finalAttachments.push(target.targetType === 'group' ? { ...sharedMeta, sharedWith } : sharedMeta)
              }
            } else {
              finalAttachments.push({
                fileId: item.fileId,
                fileName: item.fileName,
                title: item.title,
                fileSize: item.fileSize,
              })
            }
          }

          if (shareFailed.length > 0) {
            const unconfirmedShareFail = shareFailed.filter(item => !confirmedSkipKeys.has(item.key))
            if (!skipUnavailable || !hasSkipKeysParam || unconfirmedShareFail.length > 0) {
              await rollbackGrants(me, grantedPromotionIds)
              const err = appError('FORWARD_ATTACHMENTS_UNAVAILABLE', 409, null, { key: 'messages.forward.partial' })
              err.details = { unavailable: [...unavailable, ...shareFailed], attachments: latestAttachments }
              throw err
            }
            for (const failed of shareFailed) {
              omittedAttachments.push({
                key: failed.key,
                kind: failed.kind,
                title: failed.title || t(locale, 'messages.forward.attachment'),
                status: failed.status,
                reason: failed.reason,
              })
            }
          }

          if (!note && !String(source.body ?? '').trim() && !source.card && !finalAttachments.length) {
            await rollbackGrants(me, grantedPromotionIds)
            throw appError('FORWARD_INVALID', 400, null, { key: 'messages.forward.empty' })
          }

          const forwardMeta = {
            ...preMeta,
            ...(omittedAttachments.length ? { omittedAttachments } : {}),
          }

          const finalReqId = reqId || randomUUID()
          if (target.targetType === 'user') {
            const message = await messages.sendForwarded(me, {
              recipientId: target.person.id,
              body: combinedBody,
              attachments: finalAttachments,
              forward: forwardMeta,
              fromAgent: via === 'human' ? null : input.fromAgent,
              fromSession: input.fromSession,
              fromCwd: input.fromCwd,
              requestId: finalReqId,
            })
            if (message.toId && message.toId !== target.person.id) {
              await rollbackGrants(me, grantedPromotionIds)
              throw appError('FORWARD_REQUEST_ID_CONFLICT', 409, null, { key: 'messages.forward.conflict' })
            }
            return {
              ok: true,
              targetType: 'user',
              to: { id: target.person.id, name: target.person.name },
              message,
              omittedAttachments,
            }
          }

          const expectedMemberIds = hasKbAttachment ? target.recipients.map(p => p.id).filter(Boolean) : null
          const sent = await groups.sendForwarded(me, target.groupId, {
            body: combinedBody,
            attachments: finalAttachments,
            forward: forwardMeta,
            fromAgent: via === 'human' ? null : input.fromAgent,
            fromSession: input.fromSession,
            fromCwd: input.fromCwd,
            requestId: finalReqId,
            expectedMemberIds,
          }, via)
          return {
            ok: true,
            targetType: 'group',
            groupId: sent.groupId,
            groupName: sent.groupName,
            message: sent.message,
            omittedAttachments,
          }
        } catch (error) {
          await rollbackGrants(me, grantedPromotionIds)
          throw error
        }
      } finally {
        if (lockKey) inFlightRequests.delete(lockKey)
      }
    },
  }
}
