import { appError as localizedError } from './i18n/index.mjs'
import { randomUUID } from 'node:crypto'

// The desktop owns the launch, including an uncertain answer. Reserve under the message lock.
// Only commit changes the normal inbox/working state. A crashed panel cannot lock out a later manual attempt.
export function desktopStep(current, agent, request) {
  const busy = current?.phase === 'prepare' && Date.now() - current.at < 120_000
  if (request === undefined || request?.phase === 'prepare') {
    if (busy) throw localizedError('MESSAGE_CONFLICT', 409, null, { key: 'messages.handoff.busy' })
    return request ? { id: randomUUID(), agent, phase: 'prepare', at: Date.now() } : null
  }
  if (!['commit', 'cancel'].includes(request?.phase)) throw localizedError('MESSAGE_INVALID', 400, null, { key: 'messages.handoff.invalid' })
  if (current?.phase !== 'prepare' || current.id !== request.id || current.agent !== agent) {
    throw localizedError('MESSAGE_CONFLICT', 409, null, { key: 'messages.handoff.ended' })
  }
  return { ...current, phase: request.phase }
}
