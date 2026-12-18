import { createHash } from 'node:crypto'
import { appError } from './i18n/index.mjs'

/**
 * 项目说明: the one page that tells a new colleague's AI how to work in this project. 搭子 only receives it; the project's
 * owner and their AI write it together. One per project, always at the same place, so there is never a second version to
 * choose from, and every earlier version stays in the history.
 *
 * Who may write: the project's owners. While a project has none yet, whoever works in it may write the first one; from then
 * on the others' wishes go to the owner. Who wrote from an outdated copy is told so and handed the current one, so two
 * people (or two AIs) never overwrite each other unseen.
 */
export const BRIEF_REQUEST = 'project-brief'
const TITLE = '项目说明', MAX = 4000, STALE_DAYS = 30
// The text itself says which version it is, so nothing else has to be kept in step with it.
const fingerprint = text => createHash('sha256').update(String(text).replace(/\s+/g, '')).digest('hex').slice(0, 12)
const dayOf = value => { const at = new Date(value ?? NaN); return Number.isNaN(at.getTime()) ? '' : new Date(at.getTime() + 8 * 3_600_000).toISOString().slice(0, 10) }

export function createProjectBrief({ context, imports, now = () => new Date() }) {
  const recordOf = async scope => (await imports.results(scope.project.id)).find(item => item.requestId === BRIEF_REQUEST)
  // One at a time per project: two who both saw the latest version must not both be let through.
  const busy = new Map()
  const inTurn = (key, work) => {
    const mine = (busy.get(key) ?? Promise.resolve()).catch(() => {}).then(work)
    busy.set(key, mine)
    return mine.finally(() => { if (busy.get(key) === mine) busy.delete(key) })
  }
  const read = async scope => {
    const record = await recordOf(scope)
    if (!record) return { exists: false, mayWrite: scope.principal?.role !== 'viewer' }
    const tags = (record.tags ?? []).map(String), tag = key => tags.find(t => t.startsWith(`${key}=`))?.slice(key.length + 1) ?? ''
    const { content } = await context.noteContent(scope, record.uri), updated = tag('日期') || dayOf(record.updatedAt)
    const days = updated ? Math.floor((now() - new Date(`${updated}T00:00:00+08:00`)) / 86_400_000) : null
    return { exists: true, uri: record.uri, version: fingerprint(content), content, by: tag('来源人'), updated, ...(days !== null && days > STALE_DAYS ? { stale: `这份说明已经 ${days} 天没更新，当前情况以更新的原话和业务系统为准` } : {}),
      mayWrite: scope.principal?.role === 'owner' }
  }
  return {
    read,
    write: (scope, input) => inTurn(scope.project.id, () => write(scope, input)),
  }
  async function write(scope, { content, basedOn, confirmed } = {}) {
      const text = String(content ?? '').trim(), me = scope.principal
      if (me?.kind !== 'user') throw appError('BRIEF_LOGIN', 403)
      if (me.role === 'viewer') throw appError('BRIEF_VIEWER', 403)
      if (confirmed !== true) throw appError('BRIEF_UNCONFIRMED', 409)
      if ([...text].length < 30) throw appError('BRIEF_SHORT', 400)
      if ([...text].length > MAX) throw appError('BRIEF_LONG', 400, { max: MAX })
      const current = await read(scope)
      if (current.exists && me.role !== 'owner') throw appError('BRIEF_OWNER_ONLY', 403, { author: current.by, date: current.updated }, { key: 'context.sync.project-brief.BRIEF_OWNER_ONLY' })
      if (current.exists && basedOn !== current.version) throw Object.assign(appError('BRIEF_CHANGED', 409), { details: current })
      const saved = await context.import(scope, { title: TITLE, content: text, type: '规范', kind: '项目说明', author: me.name || '本人', tags: [`日期=${dayOf(now())}`], requestId: BRIEF_REQUEST, confirmConflicts: true }, undefined, { replaceShared: true, nature: 'AI加工', brief: true })
      return { uri: saved.uri, replaced: current.exists }
  }
}
