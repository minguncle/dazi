// @vitest-environment node
// Needs a MySQL 8 to run against: RUN_KB_PROJECT_DB_TEST=true with MYSQL_HOST/PORT/USER/PASSWORD (or KB_PROJECT_TEST_ENV
// naming a file that sets them). It makes its own database and drops it again.
import { testDatabase } from './test/mysql-database.mjs'
import { describe, expect, it, beforeAll, afterAll } from 'vitest'
import mysql from 'mysql2/promise'
import dotenv from 'dotenv'
import { randomBytes } from 'node:crypto'
import { createFactConflictStore, migrateFactConflicts, pairHash, PUSH_TRIES } from '../server/fact-conflicts.mjs'
import { createFactSweepStore, migrateFactSweeps } from '../server/fact-sweep.mjs'
import { createContextImportStore, migrateContextImports } from '../server/context-imports.mjs'

describe.skipIf(process.env.RUN_KB_PROJECT_DB_TEST !== 'true')('fact conflicts in MySQL', () => {
  let admin, pool, store
  const database = testDatabase('fact_test')
  const row = (projectId, extra = {}) => ({ projectId, status: 'open', source: 'write', question: '哪个对？', object: '对象', newUri: `viking://resources/x/${projectId}/2026-11-19_新`, newTitle: '新', newQuote: '新原话', newTime: '现状',
    newAuthorId: 'u1', newAuthorName: '甲', existingUri: `viking://resources/x/${projectId}/2026-11-10_旧`, existingTitle: '旧', existingQuote: '旧原话', existingTime: '现状', existingStored: '2026-11-10',
    existingAuthorId: 'u2', existingAuthorName: '乙', existingIsClaim: true, model: 'fake', reason: '理由', ...extra })

  beforeAll(async () => {
    if (process.env.KB_PROJECT_TEST_ENV) dotenv.config({ path: process.env.KB_PROJECT_TEST_ENV, quiet: true })
    const options = { host: process.env.MYSQL_HOST || '127.0.0.1', port: Number(process.env.MYSQL_PORT || 3306), user: process.env.MYSQL_USER || 'root', password: process.env.MYSQL_PASSWORD || '' }
    admin = await mysql.createConnection(options)
    await admin.query(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4`)
    pool = mysql.createPool({ ...options, database, connectionLimit: 5 })
    // Every start of the server runs these; a second run must change nothing.
    await migrateContextImports(pool); await migrateFactConflicts(pool); await migrateFactSweeps(pool)
    await migrateContextImports(pool); await migrateFactConflicts(pool); await migrateFactSweeps(pool)
    store = createFactConflictStore(pool)
  }, 120_000)
  afterAll(async () => { await pool?.end(); await admin?.query(`DROP DATABASE IF EXISTS \`${database}\``); await admin?.end() })

  it('recovers a legacy resolution from its winning answer', async () => {
    const made = await store.create(row('legacy-author'))
    await store.answer(made.id, { userId: 'u1', userName: '甲', pick: 'existing', fromAgent: 'claude' })
    await pool.query('ALTER TABLE kb_fact_conflicts DROP COLUMN resolved_from_agent')
    await migrateFactConflicts(pool)
    expect((await store.get(made.id)).resolvedFromAgent).toBe('claude')
  }, 60_000)

  // Insert pre-release replies without settling the open ticket.
  async function legacyAnswer(id, { userId, userName, pick, note = '', statement = '', fromAgent = null }) {
    await pool.query('INSERT INTO kb_fact_conflict_answers (conflict_id,user_id,user_name,pick,note,statement,from_agent,created_at,updated_at) VALUES (?,?,?,?,?,?,?,NOW(3),NOW(3))',
      [id, userId, userName, pick, note, statement, fromAgent])
  }

  it('keeps one open conflict a pair when two writes record it at once, and reads every column back', async () => {
    const made = await Promise.all([store.create(row('pair')), store.create(row('pair'))])
    expect(new Set(made.map(item => item.id)).size).toBe(1)
    expect(made[0]).toMatchObject({ projectId: 'pair', status: 'open', question: '哪个对？', newAuthorId: 'u1', existingAuthorId: 'u2', existingIsClaim: 1, reason: '理由', resolution: null, effectsTries: 0 })
    expect(made[0].openKey).toBe(made[0].pairHash)
    expect(await store.get(made[0].id)).toEqual(made[0])
    expect(await store.get('00000000-0000-4000-8000-000000000000')).toBeNull()
    expect(await store.listOpen('pair')).toHaveLength(1)
  })

  it('forgets what was quoted of an entry taken back', async () => {
    const made = await store.create(row('forget'))
    await store.forget('forget', made.existingUri)
    expect(await store.get(made.id)).toMatchObject({ status: 'withdrawn', existingQuote: '（这段已由本人撤回）', newQuote: made.newQuote })
  })

  it('settles once when both sides answer at the same moment', async () => {
    const made = await store.create(row('race'))
    const inputs = [
      { userId: 'u1', userName: '甲', pick: 'new' },
      { userId: 'u2', userName: '乙', pick: 'existing', note: '确认' },
    ]
    const answers = await Promise.allSettled(inputs.map(input => store.answer(made.id, input)))
    // The row lock puts them in a line: the first settles it, the second finds it closed.
    expect(answers.filter(a => a.status === 'fulfilled' && a.value.status === 'resolved')).toHaveLength(1)
    expect(answers.filter(a => a.status === 'rejected').map(a => a.reason.code)).toEqual(['FACT_CONFLICT_CLOSED'])
    expect(answers.find(a => a.status === 'rejected').reason.statusCode).toBe(409)
    const first = inputs[answers.findIndex(a => a.status === 'fulfilled')]
    const settled = await store.get(made.id)
    expect(settled).toMatchObject({ resolution: first.pick, resolvedById: first.userId, resolvedByName: first.userName })
    expect(await store.getAnswers(made.id)).toMatchObject([first])
    expect(settled).toMatchObject({ status: 'resolved', openKey: null })
    expect(['new', 'existing']).toContain(settled.resolution)
    expect(await store.getAnswers(made.id)).toHaveLength(1)
  })

  it('keeps a person\'s last answer and the correction as the note of the settlement', async () => {
    const made = await store.create(row('other'))
    await legacyAnswer(made.id, { userId: 'u1', userName: '甲', pick: 'other', statement: '先说的', fromAgent: 'claude' })
    await legacyAnswer(made.id, { userId: 'u2', userName: '乙', pick: 'existing' })
    expect(await store.answer(made.id, { userId: 'u2', userName: '乙', pick: 'other', statement: '后说的', note: '说明' })).toMatchObject({ status: 'resolved', resolution: 'other', resolutionNote: '后说的', resolvedById: 'u2' })
    expect((await store.getAnswers(made.id)).map(a => [a.userId, a.pick, a.statement, a.fromAgent])).toEqual(expect.arrayContaining([['u1', 'other', '先说的', 'claude'], ['u2', 'other', '后说的', null]]))
    await expect(store.answer(made.id, { userId: 'u3', userName: '丙', pick: 'new' })).rejects.toMatchObject({ statusCode: 404 })
  })

  it('opens the same pair again after it was withdrawn or settled', async () => {
    const first = await store.create(row('again'))
    await store.withdraw('again', first.newUri)
    expect(await store.get(first.id)).toMatchObject({ status: 'withdrawn', openKey: null })
    const second = await store.create(row('again'))
    expect(second.id).not.toBe(first.id)
    await store.answer(second.id, { userId: 'u9', userName: '负责人', pick: 'new', isOwner: true, fromAgent: 'codex' })
    expect((await store.get(second.id)).resolvedFromAgent).toBe('codex')
    const third = await store.create(row('again'))
    expect(new Set([first.id, second.id, third.id]).size).toBe(3)
    expect((await store.aboutEntry('again', first.newUri)).map(item => item.status).sort()).toEqual(['open', 'resolved', 'withdrawn'])
  })

  it('moves an undecided conflict along when its earlier statement is renamed, and leaves a settled one where it was', async () => {
    const open = await store.create(row('moved'))
    const settled = await store.create(row('moved', { object: '另一处' }))
    await store.answer(settled.id, { userId: 'u9', userName: '负责人', pick: 'new', isOwner: true })
    const to = 'viking://resources/x/moved/2026-11-10_旧_改名'
    await store.moveExisting('moved', open.existingUri, to, '旧_改名')
    const moved = await store.get(open.id)
    expect(moved).toMatchObject({ existingUri: to, existingTitle: '旧_改名', status: 'open' })
    expect(moved.openKey).toBe(moved.pairHash)
    expect(moved.openKey).not.toBe(open.openKey)
    expect(await store.get(settled.id)).toMatchObject({ existingUri: settled.existingUri, existingTitle: '旧' })
    // The pair under its new address is the one that is open now: recording it again finds this row.
    expect((await store.create(row('moved', { existingUri: to }))).id).toBe(open.id)
  })

  it('moves both sides and their history in one project, preserving replies, authors, status and the unique open key', async () => {
    const project = 'directory-move', input = row(project)
    const from = input.newUri, to = from.replace('/2026-', '/专题/2026-'), title = '整理后的标题'
    const withdrawn = await store.create(input)
    await store.withdraw(project, from)
    const settled = await store.create(input)
    await store.answer(settled.id, { userId: 'u1', userName: '甲', pick: 'existing' })
    const open = await store.create(input)
    await legacyAnswer(open.id, { userId: 'u1', userName: '甲', pick: 'new', note: '仍按原口径' })
    const shadow = await store.create({ ...input, status: 'shadow', newUri: input.existingUri, existingUri: from })
    const otherProject = await store.create({ ...input, projectId: 'other-project' })
    const before = await Promise.all([withdrawn, settled, open, shadow].map(item => store.get(item.id)))
    const replies = await store.getAnswers(open.id)

    await store.moved(project, from, to, title)
    await store.moved(project, from, to, title)
    for (const record of before) {
      const side = record.newUri === from ? 'new' : 'existing'
      const changed = { ...record, [side + 'Uri']: to, [side + 'Title']: title }
      const hash = pairHash(changed.newUri, changed.existingUri, changed.object)
      expect(await store.get(record.id)).toEqual({ ...changed, pairHash: hash, openKey: record.openKey ? hash : null })
    }
    expect(await store.get(otherProject.id)).toEqual(otherProject)
    expect(await store.getAnswers(open.id)).toEqual(replies)
    expect((await store.create({ ...input, newUri: to })).id).toBe(open.id)
  })

  it('merges colliding open keys while keeping the moving ticket and the replies already given', async () => {
    const project = 'directory-collision', input = row(project), to = input.newUri.replace('/2026-', '/专题/2026-')
    const moving = await store.create(input), duplicate = await store.create({ ...input, newUri: to })
    await legacyAnswer(moving.id, { userId: 'u1', userName: '甲', pick: 'new', note: '原单表态' })
    await legacyAnswer(duplicate.id, { userId: 'u1', userName: '甲', pick: 'new', note: '另一张单上的表态' })
    await legacyAnswer(duplicate.id, { userId: 'u2', userName: '乙', pick: 'existing' })
    const kept = await store.getAnswers(moving.id)
    const additional = (await store.getAnswers(duplicate.id)).find(a => a.userId === 'u2')
    await store.moved(project, input.newUri, to, '新标题')
    expect(await store.listOpen(project)).toEqual([{ ...moving, newTitle: '新标题', newUri: to, pairHash: duplicate.pairHash, openKey: duplicate.openKey }])
    expect(await store.getAnswers(moving.id)).toEqual(expect.arrayContaining([...kept, additional]))
    expect(await store.get(duplicate.id)).toBeNull()
    expect(await store.getAnswers(duplicate.id)).toEqual([])
  })

  it('lists what a person is a side of and what is in the projects they own; shadows only to the owner who asks for them', async () => {
    await store.create(row('mine', { newAuthorId: 'me' }))
    await store.create(row('owned'))
    await store.create(row('owned', { status: 'shadow', object: '影子' }))
    await store.create(row('theirs'))
    await store.create(row('theirs', { status: 'shadow', object: '影子', existingAuthorId: 'me' }))
    const of = filter => store.listFor({ userId: 'me', ...filter }).then(rows => rows.map(item => `${item.projectId}:${item.status}`).sort())
    expect(await of({ ownerProjectIds: ['owned'], status: 'open' })).toEqual(['mine:open', 'owned:open'])
    expect(await of({ ownerProjectIds: [], status: 'open' })).toEqual(['mine:open'])
    expect(await of({ ownerProjectIds: ['owned'], status: 'all' })).toEqual(['mine:open', 'owned:open'])
    expect(await of({ ownerProjectIds: ['owned'], projectId: 'owned', status: 'shadow' })).toEqual(['owned:shadow'])
    expect(await of({ ownerProjectIds: [], projectId: 'theirs', status: 'shadow' })).toEqual([])
    expect(await of({ ownerProjectIds: ['owned'], projectId: 'mine', status: 'open' })).toEqual(['mine:open'])
  })

  it('hands out a settled conflict whose entries are not marked yet, to one taker a try, five tries at most', async () => {
    const made = await store.create(row('effects'))
    const settled = await store.answer(made.id, { userId: 'u1', userName: '甲', pick: 'existing' })
    const later = new Date(new Date(settled.resolvedAt).getTime() + 1000)
    expect(await store.pendingEffects(new Date(settled.resolvedAt))).not.toContainEqual(expect.objectContaining({ id: made.id }))
    expect(await store.pendingEffects(later)).toContainEqual(expect.objectContaining({ id: made.id, effectsTries: 0 }))
    expect(await Promise.all([store.claimRetry(made.id, 0), store.claimRetry(made.id, 0)])).toEqual(expect.arrayContaining([true, false]))
    await store.markEffects(made.id, { resultUri: 'viking://resources/x/effects/2026-11-19_更正', complete: false })
    expect(await store.get(made.id)).toMatchObject({ resultUri: 'viking://resources/x/effects/2026-11-19_更正', effectsAt: null, effectsTries: 1 })
    for (let tries = 1; tries < 5; tries += 1) expect(await store.claimRetry(made.id, tries)).toBe(true)
    expect(await store.claimRetry(made.id, 5)).toBe(false)
    expect(await store.pendingEffects(later)).not.toContainEqual(expect.objectContaining({ id: made.id }))
    await store.markEffects(made.id)
    expect(await store.get(made.id)).toMatchObject({ resultUri: 'viking://resources/x/effects/2026-11-19_更正', effectsAt: expect.any(Date) })
  })

  it('keeps what a replaced version said and who replaced it', async () => {
    const imports = createContextImportStore(pool), written = new Date('2026-11-18T03:00:00.000Z'), replaced = new Date('2026-11-19T03:00:00.000Z')
    await imports.recordVersion({ projectId: 'trail', requestId: 'dm-tool-status', uri: 'viking://resources/x/trail/2026-11-18_口径', title: '口'.repeat(300), excerpt: '原来的说法',
      tags: ['type=决策', '状态=待确认'], byId: 'u1', writtenAt: written, replacedById: 'u2', replacedAt: replaced })
    await imports.recordVersion({ projectId: 'trail', requestId: 'dm-tool-status', uri: 'viking://resources/x/trail/2026-11-19_口径', title: '口径', excerpt: '', tags: [], byId: null, writtenAt: replaced, replacedById: null, replacedAt: replaced })
    const [rows] = await pool.query('SELECT * FROM kb_context_versions WHERE project_id=? AND request_id=? ORDER BY id', ['trail', 'dm-tool-status'])
    expect(rows).toMatchObject([{ title: '口'.repeat(255), excerpt: '原来的说法', tags_json: '["type=决策","状态=待确认"]', by_id: 'u1', written_at: written, replaced_by_id: 'u2', replaced_at: replaced }, { by_id: null, replaced_by_id: null }])
  })

  it('adds the columns of the group round to a table made before it, and reads the rows that were there as statements nobody was told about', async () => {
    const made = await store.create(row('older'))
    const added = ['new_is_claim', 'push_group_id', 'push_message_id', 'pushed_at', 'push_tries', 'nudged_at', 'escalated_at', 'closed_at']
    await pool.query(`ALTER TABLE kb_fact_conflicts ${added.map(column => `DROP COLUMN ${column}`).join(', ')}`)
    await migrateFactConflicts(pool); await migrateFactConflicts(pool)
    expect(await store.get(made.id)).toMatchObject({ id: made.id, status: 'open', newIsClaim: 1, pushGroupId: null, pushMessageId: null, pushedAt: null, pushTries: 0, nudgedAt: null, escalatedAt: null, closedAt: null })
    // The indexes the table had are still there: the same pair is still one open conflict.
    expect((await store.create(row('older'))).id).toBe(made.id)
    // Eight columns dropped and added again: seconds on a busy build machine. Cut off at the default five, the
    // table was left without them and the four tests after this one failed with it.
  }, 60_000)

  it('keeps whether the new side is a statement, and where each conflict stands with the group', async () => {
    const minutes = await store.create(row('round', { source: 'scan', newIsClaim: false }))
    expect(minutes).toMatchObject({ source: 'scan', newIsClaim: 0, pushTries: 0 })
    const at = new Date('2026-11-20T02:00:00.000Z')
    await store.stamp(minutes.id, { pushGroupId: '11111111-1111-4111-8111-111111111111', pushMessageId: '22222222-2222-4222-8222-222222222222', pushedAt: at, status: 'resolved', question: '改不了' })
    expect(await store.get(minutes.id)).toMatchObject({ pushGroupId: '11111111-1111-4111-8111-111111111111', pushMessageId: '22222222-2222-4222-8222-222222222222', pushedAt: at, status: 'open', question: '哪个对？' })
    await store.stamp(minutes.id, {})
    await store.triedPush(minutes.id); await store.triedPush(minutes.id)
    expect((await store.get(minutes.id)).pushTries).toBe(2)
  })

  it('hands the push what is still to be said: openings inside the window, reminders that are due, endings once the entries are marked', async () => {
    const clock = { now: new Date('2026-11-20T02:00:00.000Z') }, timed = createFactConflictStore(pool, { now: () => clock.now })
    const ids = rows => rows.filter(item => item.projectId.startsWith('push-')).map(item => item.projectId).sort()
    const fresh = await timed.create(row('push-fresh'))
    clock.now = new Date('2026-11-01T02:00:00.000Z'); await timed.create(row('push-stale'))
    clock.now = new Date('2026-11-20T02:00:00.000Z')
    const stuck = await timed.create(row('push-stuck')); await timed.stamp(stuck.id, { pushTries: PUSH_TRIES })
    const shadow = await timed.create(row('push-shadow', { status: 'shadow' }))
    const since = new Date('2026-11-06T02:00:00.000Z')
    expect(ids(await timed.toPush(since))).toEqual(['push-fresh'])
    expect(shadow.status).toBe('shadow')
    // Told at 02:00 on the 20th: a reminder is due from exactly two days on, the owner from exactly five.
    await timed.stamp(fresh.id, { pushedAt: clock.now, pushGroupId: 'g', pushMessageId: 'm' })
    expect(ids(await timed.toPush(since))).toEqual([])
    const due = at => timed.toNudge(new Date(at.getTime() - 48 * 3_600_000), new Date(at.getTime() - 120 * 3_600_000))
    expect(ids(await due(new Date('2026-11-22T01:59:59.999Z')))).toEqual([])
    expect(ids(await due(new Date('2026-11-22T02:00:00.000Z')))).toEqual(['push-fresh'])
    await timed.stamp(fresh.id, { nudgedAt: new Date('2026-11-22T02:00:00.000Z') })
    expect(ids(await due(new Date('2026-11-24T02:00:00.000Z')))).toEqual([])
    expect(ids(await due(new Date('2026-11-25T02:00:00.000Z')))).toEqual(['push-fresh'])
    await timed.stamp(fresh.id, { escalatedAt: new Date('2026-11-25T02:00:00.000Z') })
    expect(ids(await due(new Date('2026-12-25T02:00:00.000Z')))).toEqual([])
    // Settled, but its entries are not marked yet: nothing to say until they are, or until marking them was given up.
    await timed.answer(fresh.id, { projectId: 'push-fresh', userId: 'u1', userName: '甲', pick: 'existing' })
    expect(ids(await timed.toClose())).toEqual([])
    await timed.markEffects(fresh.id)
    expect(ids(await timed.toClose())).toEqual(['push-fresh'])
    await timed.stamp(fresh.id, { closedAt: clock.now })
    expect(ids(await timed.toClose())).toEqual([])
    const given = await timed.create(row('push-given')); await timed.stamp(given.id, { pushedAt: clock.now })
    await timed.answer(given.id, { projectId: 'push-given', userId: 'u1', userName: '甲', pick: 'existing' })
    for (let tries = 0; tries < 5; tries++) await timed.claimRetry(given.id, tries)
    const gone = await timed.create(row('push-gone')); await timed.stamp(gone.id, { pushedAt: clock.now }); await timed.withdraw('push-gone', gone.newUri)
    // Ended before the group was ever told: there is no message to answer under.
    const quiet = await timed.create(row('push-quiet')); await timed.withdraw('push-quiet', quiet.newUri)
    expect(ids(await timed.toClose())).toEqual(['push-given', 'push-gone'])
  })

  it('lists what is still to be said for some projects only when asked to, and for none when the list is empty', async () => {
    const clock = { now: new Date('2026-11-20T02:00:00.000Z') }, timed = createFactConflictStore(pool, { now: () => clock.now })
    const names = rows => rows.filter(item => item.projectId.startsWith('trial-')).map(item => item.projectId).sort()
    for (const id of ['trial-demo', 'trial-real', 'trial-other']) await timed.create(row(id))
    const since = new Date('2026-11-06T02:00:00.000Z')
    expect(names(await timed.toPush(since))).toEqual(['trial-demo', 'trial-other', 'trial-real'])
    expect(names(await timed.toPush(since, { projectIds: ['trial-demo', 'trial-other'] }))).toEqual(['trial-demo', 'trial-other'])
    expect(await timed.toPush(since, { projectIds: [] })).toEqual([])
    for (const item of await timed.toPush(since, { projectIds: ['trial-demo', 'trial-real'] })) await timed.stamp(item.id, { pushedAt: clock.now })
    const late = [new Date('2026-11-23T02:00:00.000Z'), new Date('2026-11-18T02:00:00.000Z')]
    expect(names(await timed.toNudge(...late))).toEqual(['trial-demo', 'trial-real'])
    expect(names(await timed.toNudge(...late, { projectIds: ['trial-demo'] }))).toEqual(['trial-demo'])
    expect(await timed.toNudge(...late, { projectIds: [] })).toEqual([])
  })

  it('turns a shadow row into the open conflict when the same pair is found for real, and never the other way round', async () => {
    const noted = await store.create(row('promote', { status: 'shadow', newQuote: '当时的原话' }))
    const [found, again] = await Promise.all([store.create(row('promote', { source: 'scan', newQuote: '现在的原话' })), store.create(row('promote', { source: 'scan', newQuote: '现在的原话' }))])
    expect(found).toMatchObject({ id: noted.id, status: 'open', source: 'scan', newQuote: '现在的原话' }); expect(again.id).toBe(noted.id)
    expect(await store.listOpen('promote')).toHaveLength(1)
    expect(await store.create(row('promote', { status: 'shadow', newQuote: '又一次只是记录' }))).toMatchObject({ id: noted.id, status: 'open', newQuote: '现在的原话' })
  })

  it('tells the sweep which pairs were asked about before, withdrawn ones aside', async () => {
    const pair = (name, extra) => row('pairs', { newUri: `viking://resources/x/pairs/2026-11-19_${name}`, object: name, ...extra })
    const open = await store.create(pair('没定')), settled = await store.create(pair('定了')), withdrawn = await store.create(pair('撤了'))
    await store.create(pair('影子', { status: 'shadow' }))
    await store.answer(settled.id, { projectId: 'pairs', userId: 'u1', userName: '甲', pick: 'existing' }); await store.withdraw('pairs', withdrawn.newUri)
    expect((await store.pairs('pairs')).map(([fresh]) => fresh.split('_').pop()).sort()).toEqual(['定了', '没定'].sort())
    expect((await store.pairs('pairs'))[0]).toEqual([expect.stringContaining('2026-11-19_'), open.existingUri])
    expect(await store.pairs('nothing-here')).toEqual([])
  })

  it('keeps each project\'s sweep: when it is next due, what the last one did, and which entries were read when', async () => {
    const sweeps = createFactSweepStore(pool), next = new Date('2026-11-23T00:20:00.000Z'), at = new Date('2026-11-23T00:21:00.000Z')
    expect(await sweeps.plan('swept')).toBeNull()
    await sweeps.setNext('swept', next)
    expect(await sweeps.plan('swept')).toEqual({ nextAt: next, lastAt: null, last: null })
    const result = { at: at.toISOString(), checked: 12, opened: 1, skipped: 2, failed: 0, ms: 41000, stopped: 'budget' }
    await sweeps.finish('swept', { at, nextAt: new Date(next.getTime() + 7 * 86_400_000), result })
    expect(await sweeps.plan('swept')).toEqual({ nextAt: new Date(next.getTime() + 7 * 86_400_000), lastAt: at, last: result })
    // A project that fails on its first sweep has no plan yet and still gets its report.
    await sweeps.finish('unplanned', { at, nextAt: next, result: { error: '项目范围取不到' } })
    expect((await sweeps.plan('unplanned')).last).toEqual({ error: '项目范围取不到' })
    const long = `viking://resources/x/swept/沉淀/2026-11-10_${'长'.repeat(300)}`, short = 'viking://resources/x/swept/沉淀/2026-11-10_短'
    await sweeps.markChecked('swept', long, at); await sweeps.markChecked('swept', short, at); await sweeps.markChecked('swept', short, next)
    expect(await sweeps.checked('swept')).toEqual(new Map([[long, at], [short, next]]))
    expect(await sweeps.checked('other')).toEqual(new Map())
  })

  it('gives a project to one sweep at a time, whichever instance asks, and back once it finished or its time ran out', async () => {
    const [here, there] = [createFactSweepStore(pool), createFactSweepStore(pool)], at = new Date('2026-11-23T00:20:00.000Z'), until = new Date('2026-11-23T00:45:00.000Z')
    const taken = await Promise.all([here.claim('leased', { at, until, nextAt: at }), there.claim('leased', { at, until, nextAt: at })])
    expect(taken.filter(Boolean)).toHaveLength(1)
    // A project nobody had planned yet is planned by being taken.
    expect(await here.plan('leased')).toEqual({ nextAt: at, lastAt: null, last: null })
    expect(await there.claim('leased', { at: new Date(until.getTime() - 1), until, nextAt: at })).toBe(false)
    await here.finish('leased', { at, nextAt: new Date(at.getTime() + 7 * 86_400_000), result: { checked: 1 } })
    expect(await there.claim('leased', { at, until, nextAt: at })).toBe(true)
    // That one never says it finished: once its time is over the project can be taken again.
    expect(await here.claim('leased', { at: until, until: new Date(until.getTime() + 1_500_000), nextAt: at })).toBe(true)
    expect((await here.plan('leased')).last).toEqual({ checked: 1 })
    // The one whose time ran out comes back and says it finished: it holds nothing, so it changes nothing.
    const held = new Date(until.getTime() + 1_500_000)
    expect(await there.finish('leased', { at: until, nextAt: at, result: { checked: 99 }, lease: until })).toBe(false)
    expect((await here.plan('leased')).last).toEqual({ checked: 1 })
    expect(await there.claim('leased', { at: new Date(held.getTime() - 1), until: new Date(held.getTime() + 1), nextAt: at })).toBe(false)
    // The one that holds it finishes: its report is kept and the project is free again.
    expect(await here.finish('leased', { at: held, nextAt: at, result: { checked: 2 }, lease: held })).toBe(true)
    expect((await here.plan('leased')).last).toEqual({ checked: 2 })
    expect(await there.claim('leased', { at: until, until: held, nextAt: at })).toBe(true)
  })
})
