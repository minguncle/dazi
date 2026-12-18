import { createHash } from 'node:crypto'
import { classifyId } from './context-imports.mjs'
import { appError } from './i18n/index.mjs'
import { isProjectUriWithin } from './knowledge-base-project-access.mjs'
import { currentProjectUri, indexImportRecords, projectContextRoot } from './context-api.mjs'
import { NATURES, canonicalKind, inferNature, natureOf } from './context-tags.mjs'

/**
 * Puts the tags of spec v1.2 on entries from before it. Started by hand and run inside the service: each entry is
 * changed in line with whoever else is changing it (inTurn), from what its record and tags say at that moment, not
 * from what the list said. One entry going wrong is counted and left for the next run.
 */
export async function migrateTagJournal(pool) {
  await pool.query('CREATE TABLE IF NOT EXISTS kb_tag_backfill (' +
    'entry_hash CHAR(64) PRIMARY KEY, change_json TEXT NOT NULL, created_at DATETIME(3) NOT NULL) CHARACTER SET utf8mb4')
}

export function tagJournal(pool) {
  const parsed = rows => rows.map(row => JSON.parse(row.change_json))
  return {
    async list() { return parsed((await pool.query('SELECT change_json FROM kb_tag_backfill ORDER BY created_at,entry_hash'))[0]) },
    async get(id) { return parsed((await pool.query('SELECT change_json FROM kb_tag_backfill WHERE entry_hash=?', [id]))[0])[0] ?? null },
    async save(row) {
      await pool.query('REPLACE INTO kb_tag_backfill VALUES (?,?,NOW(3))', [row.id, JSON.stringify(row)])
    },
    async remove(id) { await pool.query('DELETE FROM kb_tag_backfill WHERE entry_hash=?', [id]) },
  }
}

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const keyOf = tag => tag.slice(0, tag.indexOf('=')).toLowerCase()
const valueIn = (tags, key) => { const tag = tags.find(t => keyOf(t) === key); return tag === undefined ? null : tag.slice(tag.indexOf('=') + 1) }
const same = (a, b) => a === b || (a !== null && b !== null && a.toLowerCase() === b.toLowerCase())
const judgedOf = record => NATURES.includes(record.judged) ? record.judged : ''
// What was pushed, and when its text was last changed here: another version at the address is another entry.
const versionOf = record => hash([record.requestId, record.fingerprint, record.editedAt ?? ''])

/** The tags to set on one entry, as { key: [now, then] }, and why. `filedKind`: the kind the records give it. */
function propose(before, record, filedKind, root, uri) {
  const changes = {}, reasons = [], judged = judgedOf(record)
  const kind = valueIn(before, 'kind') ?? filedKind, value = kind && canonicalKind(kind)
  if (value && !same(value, kind)) { changes.kind = [valueIn(before, 'kind'), value]; reasons.push('归并文档类型') }
  const was = natureOf(before), excerpt = String(record.requestId ?? '').startsWith('say-')
  const inferred = inferNature({ uri, root, record: { ...record, tags: [] }, tags: kind ? [`kind=${kind}`] : [] })
  const textDraft = /\.(md|txt|html?)$/i.test(record.file?.name) && inferred === 'AI加工'
  // Someone looked at it and said which: that stands. An excerpt without a nature cannot be told from here.
  const nature = judged || (textDraft ? inferred : natureOf(record.tags) || (excerpt ? '' : inferred))
  if (nature && nature !== '未标注' && (!was || (was === '原始' && nature === 'AI加工' && (textDraft || judged)))) {
    changes['性质'] = [was || null, nature]
    reasons.push(was ? '纠正性质' : '补性质')
  }
  return { changes, reasons }
}

// Never mutate the tags kept in the import records: rewrite archival (hidden-notes.mjs) goes by the original ones.
export function createTagBackfill({ projects, imports, journal, viking, scopeFor, inTurn, parallel = 4, log = () => {} }) {
  // null: gone, or nothing to go by. An empty answer is not proof that an entry has no tags.
  async function read(scope, uri) {
    let result
    try { result = await viking(scope.config, 'attrs', { uri }, { timeoutMs: 15000 }) }
    catch (error) { if (error.message === 'RESOURCE_NOT_FOUND') return null; throw error }
    const tags = (result?.attrs ?? result?.result?.attrs)?.tags
    return Array.isArray(tags) && tags.length ? tags.map(String) : null
  }
  /** All the tags of an entry, read back: the store answers well even where it changed nothing. */
  async function write(scope, uri, tags) {
    const answer = await viking(scope.config, 'set_tags', { uri, tags, mode: 'replace', recursive: true }, { timeoutMs: 60000 })
    const told = answer?.result ?? answer
    if (Number(told?.failed_count) > 0 || told?.tags_updated === false) throw new Error('存储没改全')
    const now = await read(scope, uri), sorted = list => [...(list ?? [])].map(tag => tag.toLowerCase()).sort().join('\n')
    if (sorted(now) !== sorted(tags)) throw new Error('写完读回对不上')
  }
  const each = async (items, work) => {
    const waiting = [...items]
    await Promise.all(Array.from({ length: parallel }, async () => { while (waiting.length) await work(waiting.shift()) }))
  }
  const settled = record => record && !record.unconfirmed && !record.processingSince
  /** What is at the address now: its record (null when another entry has taken the address), the kind given to it since, its tags. */
  async function current(scope, row) {
    const record = await imports.latestAt(row.projectId, [...new Set([row.recordUri, row.address, row.uri])])
    if (!settled(record) || record.requestId !== row.requestId || currentProjectUri(scope.project, record.uri) !== row.uri) return null
    const tags = await read(scope, row.uri)
    const filed = valueIn((await imports.one(row.projectId, classifyId(row.address)))?.tags ?? [], 'kind') ?? valueIn(record.tags ?? [], 'kind')
    return tags && { record, tags, filed }
  }

  async function collect() {
    const entries = [], groups = new Map(), counts = { 补性质: 0, 纠正性质: 0, 归并文档类型: 0 }, to = {}
    let skipped = 0, unread = 0
    for (const project of await projects()) {
      const index = indexImportRecords(await imports.results(project.id))
      if (!index.size) continue
      const root = projectContextRoot(project), scope = await scopeFor(project.id)
      await each(index, async ([address, { record, tags }]) => {
        const uri = currentProjectUri(project, address)
        if (!settled(record) || !isProjectUriWithin(uri, root) || !/^\d{4}-\d\d-\d\d_/.test(uri.split('/').at(-1))) { skipped++; return }
        let before
        try { before = await read(scope, uri) } catch { unread++; return }
        if (!before) { skipped++; return }
        const filedKind = valueIn(tags, 'kind'), { changes, reasons } = propose(before, record, filedKind, root, uri)
        if (!reasons.length) return
        entries.push({ id: hash([project.id, uri]), projectId: project.id, uri, address, recordUri: record.uri, requestId: record.requestId })
        if (changes['性质']) to[changes['性质'][1]] = (to[changes['性质'][1]] ?? 0) + 1
        for (const reason of reasons) {
          counts[reason]++
          const personal = project.client === '个人空间' || project.personalSpace
          const key = JSON.stringify([personal ? null : project.id, reason])
          if (!groups.has(key)) groups.set(key, personal ? { project: '个人空间', reason, count: 0 }
            : { projectId: project.id, project: project.name, reason, count: 0, examples: [] })
          const group = groups.get(key)
          group.count++
          if (!personal && group.examples.length < 3) group.examples.push(record.title || uri.split('/').at(-1))
        }
      })
    }
    return { entries, report: { total: entries.length, counts, 性质改成: to, groups: [...groups.values()], skipped, unread } }
  }

  const batchSize = limit => {
    if (!Number.isSafeInteger(limit) || limit < 1) throw appError('BACKFILL_LIMIT')
    return limit
  }
  const scopes = () => {
    const known = new Map()
    return id => { if (!known.has(id)) known.set(id, scopeFor(id)); return known.get(id) }
  }

  const service = {
    async plan() { return (await collect()).report },
    async apply({ expected, limit = 50 } = {}, progress = () => {}) {
      const { entries, report } = await collect()
      if (!Number.isSafeInteger(expected) || expected < 0 || Math.abs(expected - entries.length) > expected * 0.02)
        throw appError('BACKFILL_COUNT', 409)
      const batch = entries.slice(0, batchSize(limit)), scopeOf = scopes(), count = { done: 0, passed: 0, failed: 0 }
      const result = () => ({ ...count, left: entries.length - count.done - count.passed, unread: report.unread })
      await each(batch, async row => {
        try {
          const scope = await scopeOf(row.projectId)
          await inTurn(row.uri, async () => {
            const it = await current(scope, row)
            const { changes } = it ? propose(it.tags, it.record, it.filed, projectContextRoot(scope.project), row.uri) : { changes: {} }
            // Gone, replaced, or put right by somebody since the list was made.
            if (!Object.keys(changes).length) { count.passed++; return }
            // What it was first is kept, however many runs it takes to get there.
            const { record, tags: now, filed } = it, version = versionOf(record), kept = await journal.get(row.id), earlier = kept?.version === version ? kept : null
            await journal.save({ ...row, version, judged: earlier ? earlier.judged : judgedOf(record) || null, filed: earlier ? earlier.filed : filed,
              changes: Object.fromEntries([...new Set([...Object.keys(earlier?.changes ?? {}), ...Object.keys(changes)])].map(key =>
                [key, [earlier?.changes[key] ? earlier.changes[key][0] : changes[key][0], (changes[key] ?? earlier.changes[key])[1]]])) })
            // The records before the store: stopped in between, the store still lacks the tag and the next list has the entry.
            // Where the records say nothing of a kind they go on saying nothing: there would be no taking it back.
            if (changes.kind && filed) await imports.setKind(row.projectId, row.address, changes.kind[1])
            if (changes['性质']?.[0]) await imports.judge(row.projectId, row.requestId, record.uri, changes['性质'][1])
            await write(scope, row.uri, [...now.filter(tag => !changes[keyOf(tag)]), ...Object.entries(changes).map(([key, [, next]]) => `${key}=${next}`)])
            count.done++
          })
        } catch (error) { count.failed++; log(`标签回填没改成 ${row.id.slice(0, 8)}：${error?.message ?? error}`) }
        progress(result())
      })
      return result()
    },
    /** Only what was changed goes back, and only where it is still that version and still says what was set here. */
    async restore({ limit = 50 } = {}, progress = () => {}) {
      batchSize(limit)
      const rows = await journal.list(), scopeOf = scopes(), count = { restored: 0, skipped: 0, failed: 0 }
      const result = () => ({ ...count, left: rows.length - count.restored })
      // Those that have to be passed over do not use up the batch.
      const one = async row => {
        try {
          const scope = await scopeOf(row.projectId)
          await inTurn(row.uri, async () => {
            const it = await current(scope, row)
            if (!it || versionOf(it.record) !== row.version) { count.skipped++; return }
            const { record, tags: now, filed } = it
            const back = Object.fromEntries(Object.entries(row.changes).filter(([key, [, next]]) => same(valueIn(now, key), next)))
            // The records on their own account: a write that stopped half-way may have changed only them.
            if (row.changes.kind && row.filed && same(filed, row.changes.kind[1])) await imports.setKind(row.projectId, row.address, row.filed)
            if (row.changes['性质']?.[0] && judgedOf(record) === row.changes['性质'][1]) await imports.judge(row.projectId, row.requestId, record.uri, row.judged)
            if (Object.keys(back).length) await write(scope, row.uri, [...now.filter(tag => !back[keyOf(tag)]), ...Object.entries(back).filter(([, [was]]) => was !== null).map(([key, [was]]) => `${key}=${was}`)])
            await journal.remove(row.id)
            count.restored++
          })
        } catch (error) { count.failed++; log(`标签回填没退成 ${row.id.slice(0, 8)}：${error?.message ?? error}`) }
        progress(result())
      }
      for (const waiting = [...rows]; waiting.length && count.restored < limit;) await each(waiting.splice(0, limit - count.restored), one)
      return result()
    },
    /** One at a time, in the background: the whole takes longer than a request may. */
    start(action, input = {}) {
      if (job?.running) throw appError('BACKFILL_RUNNING', 409)
      const mine = job = { action, running: true, startedAt: new Date().toISOString() }
      service[action](input, done => { mine.progress = done }).then(result => { mine.result = result }, error => { mine.error = error?.message ?? String(error) })
        .finally(() => { mine.running = false; mine.endedAt = new Date().toISOString(); log(JSON.stringify({ event: 'vault.tag_backfill', action, ...(mine.error ? { error: mine.error } : { result: { ...mine.result, groups: undefined } }) })) })
      return service.status()
    },
    status: () => job ?? { running: false },
  }
  let job = null
  return service
}
