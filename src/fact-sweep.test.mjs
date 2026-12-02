// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { createFactSweep, createMemoryFactSweepStore, factSweepMode, sweepSlot, SWEEP_LIMITS } from '../server/fact-sweep.mjs'
import { as, claimAgainst, notes, owner, project, world, writer } from './fact-conflicts-world.mjs'

const DAY = 86_400_000
const claim = ['type=决策', 'kind=口径汇总', '状态=有效'], minutes = ['type=原料', 'kind=会议纪要', '状态=有效']
const long = '这一条写的是项目里私信接待现在用哪个工具，按这个口径对外说。'

/**
 * The world of the conflict tests with a sweep on top. The model here answers by title: `w.says` maps the entry being
 * read to the entry it is found to contradict, so each test states which pairs clash and nothing else.
 */
function sweeping({ mode = 'on', limits = {}, pilots, ...options } = {}) {
  const w = world(options)
  w.says = new Map(); w.read = []
  w.llm.distill.mockImplementation(async (_prompt, input) => {
    const { new: fresh, candidates } = JSON.parse(input)
    w.read.push(fresh.title)
    if (w.modelDown) throw new Error('模型超时')
    const no = candidates.find(candidate => candidate.title === w.says.get(fresh.title))?.no
    return { claims: no ? [claimAgainst(no)] : [] }
  })
  w.spaces = [project]; w.down = new Set(); w.draining = false; w.sweepLog = []
  w.plans = createMemoryFactSweepStore()
  /** A sweep service on the same stores: the server's own, or a second instance of it. */
  w.instance = () => createFactSweep({
    conflicts: w.facts, store: w.plans, mode, projects: async () => w.spaces, context: () => w.context, now: () => new Date(w.clock), log: line => w.sweepLog.push(line), draining: () => w.draining,
    scopeFor: async (id, principal) => { if (w.down.has(id)) throw new Error('项目范围取不到'); return { project: w.spaces.find(space => space.id === id) ?? { ...project, id }, config: {}, principal } },
    limits: { ...SWEEP_LIMITS, ...limits }, ...(pilots ? { pilotClients: pilots } : {}),
  })
  w.sweep = w.instance()
  /** An entry already in the project: `day_title`, who filed it, and its tags. */
  w.put = (day, title, { by = 'u-old', author = '旧作者', tags = claim, text = long } = {}) => w.seed({ name: `${day}_${title}`, tags: [...tags, `来源人=${author}`], by, text })
  /** Two statements by one person: enough for each to be read against the other, and nothing to open a conflict over. */
  w.stock = async () => { await w.put('2026-11-09', '另一条口径'); await w.put('2026-11-10', '旧口径') }
  w.scan = () => w.sweep.run(project)
  return w
}

describe('when a project is due', () => {
  it('is the first Monday after, between eight and ten in Beijing, at a minute of its own', () => {
    const after = new Date('2026-11-20T03:00:00Z'), slot = sweepSlot('p1', after)
    expect(slot.getUTCDay()).toBe(1)
    expect(slot.toISOString().slice(0, 10)).toBe('2026-11-23')
    expect(slot.getUTCHours() * 60 + slot.getUTCMinutes()).toBeLessThan(120)
    expect(sweepSlot('p1', after)).toEqual(slot)
    expect(new Set(['a', 'b', 'c', 'd', 'e', 'f'].map(id => sweepSlot(id, after).getTime())).size).toBeGreaterThan(1)
    // Always later than the moment asked from: a sweep that has just run is not due again the same morning.
    expect(sweepSlot('p1', slot).getTime() - slot.getTime()).toBe(7 * DAY)
    expect(sweepSlot('p1', new Date(slot.getTime() - 1))).toEqual(slot)
  })

  it('reads POTLUCK_FACT_SWEEP, and without it sweeps everything on test and only the demo projects in production', () => {
    expect(factSweepMode({ env: {}, runtime: 'test' })).toBe('on'); expect(factSweepMode({ env: {}, runtime: 'production' })).toBe('pilot'); expect(factSweepMode({ env: {} })).toBe('off')
    expect(factSweepMode({ env: { POTLUCK_FACT_SWEEP: 'on' }, runtime: 'production' })).toBe('on'); expect(factSweepMode({ env: { POTLUCK_FACT_SWEEP: '乱写' }, runtime: 'test' })).toBe('off')
  })

  it('plans a project it sees for the first time instead of sweeping it, sweeps it on its Monday and then waits a week', async () => {
    const w = sweeping(); await w.stock()
    await w.sweep.tick()
    const first = sweepSlot(project.id, new Date(w.clock))
    expect(w.read).toEqual([]); expect(await w.plans.plan(project.id)).toEqual({ nextAt: first, lastAt: null, last: null })
    w.clock = first.getTime() - 1; await w.sweep.tick()
    expect(w.read).toEqual([])
    w.clock = first.getTime(); await w.sweep.tick()
    expect(w.read).toEqual(['旧口径', '另一条口径'])
    expect(await w.plans.plan(project.id)).toMatchObject({ nextAt: new Date(first.getTime() + 7 * DAY), lastAt: first, last: { checked: 2, opened: 0, skipped: 0, failed: 0 } })
    await w.sweep.tick()
    expect(w.read).toEqual(['旧口径', '另一条口径'])
  })

  it('sweeps only the demo projects while on trial, nothing when off, and nowhere the check only records', async () => {
    const due = async w => { await w.stock(); await w.sweep.tick(); w.clock += 8 * DAY; await w.sweep.tick(); return w.read.length }
    expect(await due(sweeping({ mode: 'pilot' }))).toBe(0)
    expect(await due(sweeping({ mode: 'off' }))).toBe(0)
    expect(await due(sweeping({ mode: 'on' }))).toBe(2)
    const recording = sweeping({ mode: 'on' }); recording.facts.modeFor = () => 'record'
    expect(await due(recording)).toBe(0)
    // On trial, a project filed under a demo client is swept like any project is once the trial is over.
    expect(await due(sweeping({ mode: 'pilot', pilots: [project.client] }))).toBe(2)
    const own = sweeping(); own.spaces = [{ ...project, client: '个人空间' }]
    expect(await due(own)).toBe(0)
  })

  it('keeps a project that fails from holding up the next, and keeps what went wrong as its report', async () => {
    const w = sweeping(), other = { id: 'p-bad', name: '坏项目', client: '客户甲' }
    await w.stock(); w.spaces = [other, project]; w.down.add('p-bad')
    await w.sweep.tick(); w.clock += 8 * DAY; await w.sweep.tick()
    expect(w.read).toEqual(['旧口径', '另一条口径'])
    expect((await w.plans.plan('p-bad')).last).toMatchObject({ checked: 0, opened: 0, error: '项目范围取不到' })
    expect(new Date((await w.plans.plan('p-bad')).nextAt).getTime()).toBeGreaterThan(w.clock)
  })

  it('goes on to the next project when one project\'s plan cannot be read', async () => {
    const w = sweeping(), other = { id: 'p-bad', name: '坏项目', client: '客户甲' }
    await w.stock(); w.spaces = [other, project]
    const plan = w.plans.plan
    w.plans.plan = async id => { if (id === 'p-bad') throw new Error('数据库连不上'); return plan(id) }
    await w.sweep.tick(); w.clock += 8 * DAY; await w.sweep.tick()
    expect(w.read).toEqual(['旧口径', '另一条口径']); expect(w.sweepLog.join('\n')).toContain('p-bad: 数据库连不上')
  })

  it('stops between projects once the server is asked to stop', async () => {
    const w = sweeping(); await w.stock()
    await w.sweep.tick(); w.clock += 8 * DAY; w.draining = true; await w.sweep.tick()
    expect(w.read).toEqual([])
  })
})

describe('what a sweep finds', () => {
  it('opens one conflict for two entries that clash, the later one standing as the new, and marks neither as waiting', async () => {
    const w = sweeping()
    const early = await w.put('2026-11-10', '私信还在甲工具'), late = await w.put('2026-11-18', '私信已换乙工具', { by: 'u-new', author: '新作者' })
    // Read from either side the two clash; that is one conflict, not two.
    w.says.set('私信已换乙工具', '私信还在甲工具'); w.says.set('私信还在甲工具', '私信已换乙工具')
    expect(await w.scan()).toMatchObject({ checked: 2, opened: 1, skipped: 0, failed: 0 })
    expect(w.read).toEqual(['私信已换乙工具', '私信还在甲工具'])
    const rows = await w.open()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ source: 'scan', status: 'open', question: '私信现在用甲工具还是乙工具？', model: 'fake-model',
      newUri: late, newTitle: '私信已换乙工具', newAuthorId: 'u-new', newAuthorName: '新作者', newQuote: '已经全部换成乙工具', newIsClaim: true,
      existingUri: early, existingTitle: '私信还在甲工具', existingAuthorId: 'u-old', existingAuthorName: '旧作者', existingQuote: '暂时还用甲工具', existingStored: '2026-11-10', existingIsClaim: true })
    // Both have been the project's word for a while: they stay as they are and only carry the mark in a search.
    expect(w.status(early)).toBe('有效'); expect(w.status(late)).toBe('有效')
    const disputed = await w.facts.disputes(project.id)
    expect(disputed(early)).toMatchObject({ id: rows[0].id, side: 'existing' }); expect(disputed(late)).toMatchObject({ id: rows[0].id, side: 'new' })
    expect(w.changes).toBe(1)
    expect(w.alerts.report).not.toHaveBeenCalled()
  })

  it('finds minutes stored after a statement that say otherwise, and never retires the minutes whoever is right', async () => {
    const setup = async () => {
      const w = sweeping()
      const stated = await w.put('2026-11-10', '私信已换乙工具'), record = await w.put('2026-11-16', '账号归属纪要', { by: 'u-new', author: '新作者', tags: minutes })
      w.says.set('私信已换乙工具', '账号归属纪要')
      expect(await w.scan()).toMatchObject({ checked: 1, opened: 1 })
      // Only statements are read; the minutes came later, so they stand as the new side with the quotes the right way round.
      expect(w.read).toEqual(['私信已换乙工具'])
      const [row] = await w.open()
      expect(row).toMatchObject({ newUri: record, newIsClaim: false, newAuthorId: 'u-new', newQuote: '暂时还用甲工具', existingUri: stated, existingIsClaim: true, existingAuthorId: 'u-old', existingQuote: '已经全部换成乙工具', existingStored: '2026-11-10' })
      return { w, stated, record, id: row.id }
    }
    const agreed = await setup()
    await agreed.w.facts.answer(as(owner), agreed.id, { pick: 'new' })
    expect(agreed.w.status(agreed.stated)).toBe('已过期'); expect(agreed.w.status(agreed.record)).toBe('有效')
    const kept = await setup()
    await kept.w.facts.answer(as(owner), kept.id, { pick: 'existing' })
    expect(kept.w.status(kept.stated)).toBe('有效'); expect(kept.w.status(kept.record)).toBe('有效')
    const corrected = await setup()
    await corrected.w.facts.answer(as(owner), corrected.id, { pick: 'other', statement: '私信双十一后才换乙工具，现在还是甲工具' })
    expect(corrected.w.status(corrected.stated)).toBe('已过期'); expect(corrected.w.status(corrected.record)).toBe('有效')
  })

  it('does not ask someone about two statements of their own', async () => {
    const w = sweeping()
    await w.put('2026-11-10', '私信还在甲工具'); await w.put('2026-11-18', '私信已换乙工具')
    w.says.set('私信已换乙工具', '私信还在甲工具')
    expect(await w.scan()).toMatchObject({ checked: 2, opened: 0 }); expect(await w.open()).toEqual([])
  })

  it('does not open a pair that a write opened while the sweep was reading it', async () => {
    const w = sweeping()
    const early = await w.put('2026-11-18', '私信还在甲工具'), late = await w.put('2026-11-18', '私信已换乙工具', { by: 'u-new', author: '新作者' })
    w.says.set('私信已换乙工具', '私信还在甲工具'); w.says.set('私信还在甲工具', '私信已换乙工具')
    const answer = w.llm.distill.getMockImplementation()
    // Two entries of the same day; while the sweep has the model read one, a write opens the pair from the other side.
    w.llm.distill.mockImplementationOnce(async (...args) => {
      await w.store.create({ projectId: project.id, status: 'open', source: 'write', question: '私信现在用甲工具还是乙工具？', object: '写入时的说法', newUri: early, existingUri: late })
      return answer(...args)
    })
    expect(await w.scan()).toMatchObject({ checked: 2, opened: 0 })
    expect((await w.open()).map(row => row.source)).toEqual(['write'])
  })

  it('does not ask again about a pair that was asked before, however that ended', async () => {
    const w = sweeping(); w.says.set('私信接待工具现状', '私信接待口径')
    const { id, saved } = await w.dispute()
    await w.facts.answer(as(owner), id, { pick: 'not_conflict', note: '一条说现状，一条说活动期间' })
    expect(w.status(saved.uri)).toBe('有效')
    w.says.set('私信接待口径', '私信接待工具现状')
    w.clock += DAY
    expect(await w.scan()).toMatchObject({ checked: 2, opened: 0 }); expect(await w.open()).toEqual([])
  })

  it('leaves alone what is expired, waiting or already in an open conflict, and what is no statement at all', async () => {
    const w = sweeping()
    await w.put('2026-11-01', '早就过期的口径', { tags: ['type=决策', '状态=已过期'] }); await w.put('2026-11-02', '等确认的口径', { tags: ['type=决策', '状态=待确认'] })
    await w.put('2026-11-03', '一份纪要', { tags: minutes }); await w.put('2026-11-04', '太短的口径', { text: '用甲工具。' })
    w.says.set('私信接待工具现状', '私信接待口径')
    const { saved } = await w.dispute()
    w.read.length = 0
    expect(await w.scan()).toMatchObject({ checked: 0, opened: 0, skipped: 3, failed: 0 })
    // The model was asked about none of them; the two in the open conflict were not even looked at.
    expect(w.read).toEqual([]); expect(w.status(saved.uri)).toBe('待确认')
  })

  it('skips an entry that is gone since it was filed, without looking for it again next week', async () => {
    const w = sweeping(), gone = await w.put('2026-11-10', '被删掉的口径')
    w.tags.delete(gone); for (const file of [...w.texts.keys()]) if (file.startsWith(gone)) w.texts.delete(file)
    expect(await w.scan()).toMatchObject({ checked: 0, skipped: 1, failed: 0 })
    w.clock += 7 * DAY
    expect(await w.scan()).toMatchObject({ checked: 0, skipped: 0, failed: 0 })
  })

  it('counts a check that could not be made, alerts nobody, and tries that entry again next week', async () => {
    const w = sweeping(); await w.stock(); w.modelDown = true
    expect(await w.scan()).toMatchObject({ checked: 0, opened: 0, failed: 2 })
    expect(w.alerts.report).not.toHaveBeenCalled()
    w.modelDown = false; w.clock += 7 * DAY
    expect(await w.scan()).toMatchObject({ checked: 2, failed: 0 })
  })
})

describe('how much a sweep does', () => {
  it('reads a few entries a week, the unread and the newest first, and comes back to an entry only after four weeks', async () => {
    const w = sweeping({ limits: { entries: 2 } })
    for (const day of ['2026-11-01', '2026-11-08', '2026-11-15']) await w.put(day, `口径${day.slice(8)}`)
    expect(await w.scan()).toMatchObject({ checked: 2 }); expect(w.read).toEqual(['口径15', '口径08'])
    w.read.length = 0; w.clock += 7 * DAY
    expect(await w.scan()).toMatchObject({ checked: 1 }); expect(w.read).toEqual(['口径01'])
    w.read.length = 0; w.clock += 7 * DAY
    expect(await w.scan()).toMatchObject({ checked: 0 }); expect(w.read).toEqual([])
    // Four weeks after the first two were read, they are read again; the third has a week to go.
    w.clock += 14 * DAY
    expect(await w.scan()).toMatchObject({ checked: 2 }); expect(w.read).toEqual(['口径15', '口径08'])
  })

  it('opens only so many conflicts at once, and none while those it opened before are still unanswered', async () => {
    const w = sweeping({ limits: { open: 1 } })
    for (const day of ['2026-11-01', '2026-11-02']) await w.put(day, `旧口径${day.slice(8)}`)
    for (const day of ['2026-11-17', '2026-11-18']) await w.put(day, `新口径${day.slice(8)}`, { by: 'u-new', author: '新作者' })
    w.says.set('新口径18', '旧口径01'); w.says.set('新口径17', '旧口径02')
    expect(await w.scan()).toMatchObject({ checked: 1, opened: 1, stopped: 'budget' })
    w.read.length = 0; w.clock += 7 * DAY
    expect(await w.scan()).toMatchObject({ checked: 0, opened: 0, stopped: 'quota' }); expect(w.read).toEqual([])
    // Once that one is settled there is room again, and the sweep goes on from where it stopped.
    await w.facts.answer(as(owner), (await w.open())[0].id, { pick: 'new' })
    w.clock += 7 * DAY
    expect(await w.scan()).toMatchObject({ opened: 1, stopped: 'budget' }); expect(w.read).toEqual(['新口径17'])
    // What a person's own write opened does not count against the sweep.
    expect((await w.open()).map(row => row.source)).toEqual(['scan'])
  })

  it('gives up on an entry whose text does not come, counts it as not checked and reads the next', async () => {
    const w = sweeping({ limits: { readMs: 30 } })
    await w.stock()
    const read = w.context.noteContent
    w.context.noteContent = (scope, uri) => uri.includes('旧口径') ? new Promise(() => {}) : read(scope, uri)
    expect(await w.scan()).toMatchObject({ checked: 1, failed: 1 }); expect(w.read).toEqual(['另一条口径'])
  })

  it('stops when it has run long enough, and when the server is asked to stop', async () => {
    const slow = sweeping({ limits: { timeMs: 60_000 } })
    for (const day of ['2026-11-01', '2026-11-08']) await slow.put(day, `口径${day.slice(8)}`)
    const answer = slow.llm.distill.getMockImplementation()
    slow.llm.distill.mockImplementation(async (...args) => { slow.clock += 61_000; return answer(...args) })
    expect(await slow.scan()).toMatchObject({ checked: 1, stopped: 'time' })
    const stopping = sweeping(); await stopping.put('2026-11-01', '口径'); stopping.draining = true
    expect(await stopping.scan()).toMatchObject({ checked: 0, stopped: 'time' })
  })
})

describe('what the owner can ask', () => {
  it('shows the owner the last sweep and when the next is due, and nobody else', async () => {
    const w = sweeping(); await w.put('2026-11-10', '旧口径')
    await expect(w.sweep.report(as(writer))).rejects.toMatchObject({ statusCode: 403 })
    expect(await w.sweep.report(as(owner))).toEqual({ available: true, sweep: null, nextAt: sweepSlot(project.id, new Date(w.clock)) })
    await w.scan()
    const next = sweepSlot(project.id, new Date(w.clock))
    expect(await w.sweep.report(as(owner))).toEqual({ available: true, nextAt: next, sweep: { at: new Date(w.clock), checked: 1, opened: 0, skipped: 0, failed: 0, ms: 0, nextAt: next } })
    const off = sweeping({ mode: 'off' })
    expect(await off.sweep.report(as(owner))).toEqual({ available: false, sweep: null })
  })

  it('sweeps a project once when two instances are asked at the same moment, and when one is asked while the weekly sweep runs', async () => {
    const w = sweeping(); await w.stock()
    const second = w.instance()
    const asked = await Promise.allSettled([w.sweep.start(as(owner)), second.start(as(owner))])
    expect(asked.map(answer => answer.status).sort()).toEqual(['fulfilled', 'rejected'])
    expect(asked.find(answer => answer.status === 'rejected').reason).toMatchObject({ statusCode: 429, code: 'FACT_SWEEP_RECENT' })
    await Promise.all([w.sweep.idle(), second.idle()])
    expect(w.read).toEqual(['旧口径', '另一条口径'])
    // The weekly sweep on one instance, the owner asking the other while it runs.
    const busy = sweeping(); await busy.stock(); const other = busy.instance()
    let release; const held = new Promise(resolve => { release = resolve })
    const answer = busy.llm.distill.getMockImplementation()
    busy.llm.distill.mockImplementation(async (...args) => { await held; return answer(...args) })
    const weekly = busy.sweep.run(project)
    await new Promise(resolve => setTimeout(resolve, 20))
    await expect(other.start(as(owner))).rejects.toMatchObject({ code: 'FACT_SWEEP_RECENT' }); expect(await other.run(project)).toBeNull()
    release(); await weekly
    expect(busy.read).toEqual(['旧口径', '另一条口径'])
    // A sweep that died without saying so does not keep the project for ever.
    const dead = sweeping(); await dead.stock()
    await dead.plans.claim(project.id, { at: new Date(dead.clock), until: new Date(dead.clock + 25 * 60_000), nextAt: new Date(dead.clock) })
    expect(await dead.scan()).toBeNull()
    dead.clock += 25 * 60_000
    expect(await dead.scan()).toMatchObject({ checked: 2 })
  })

  it('lets a sweep that ran past its time and was taken over neither free the other\'s hold nor write over its report', async () => {
    const w = sweeping(); await w.stock()
    const second = w.instance(), third = w.instance(), answer = w.llm.distill.getMockImplementation()
    const gates = [], gate = () => new Promise(resolve => gates.push(resolve))
    w.llm.distill.mockImplementation(async (...args) => { if (gates.length < 2) await gate(); return answer(...args) })
    const slow = w.sweep.run(project)
    await new Promise(resolve => setTimeout(resolve, 20))
    // Its hold runs out while it is still stuck; another instance takes the project and gets stuck in turn.
    w.clock += 25 * 60_000 + 1
    const taker = second.run(project)
    await new Promise(resolve => setTimeout(resolve, 20))
    gates[0](); const late = await slow
    expect(late).toMatchObject({ stopped: 'time' })
    // The first one is done, and the project is still the second one's: nobody else gets in, and no report yet.
    expect(await third.run(project)).toBeNull(); expect((await w.plans.plan(project.id)).last).toBeNull()
    gates[1](); const taken = await taker
    expect((await w.plans.plan(project.id)).last).toMatchObject({ at: taken.at, checked: taken.checked })
    expect((await w.plans.plan(project.id)).last.at).not.toEqual(late.at)
  })

  it('ends a sweep that waits on something which never answers, says so in its report and lets the project go', async () => {
    const w = sweeping({ limits: { timeMs: 30, graceMs: 30 } }); await w.stock()
    const listOpen = w.store.listOpen
    w.store.listOpen = () => new Promise(() => {})
    // Nobody asked for it: the report keeps what happened, and the words of the default (English) for the log.
    const stopped = { error: 'The sweep ran past its time limit and was stopped.', event: { type: 'facts.event.sweepTimedOut', params: {} } }
    expect(await w.scan()).toMatchObject({ checked: 0, opened: 0, ...stopped })
    expect((await w.plans.plan(project.id)).last).toMatchObject(stopped)
    // The owner reads it in their language (Chinese here), and in English from an English request.
    expect((await w.sweep.report(as(owner))).sweep).toMatchObject({ checked: 0, opened: 0, error: '巡检超过了时限，被中止' })
    expect((await w.sweep.report(as(owner))).sweep).not.toHaveProperty('event')
    expect((await w.sweep.report(as({ ...owner, locale: 'en' }))).sweep).toMatchObject({ error: 'The sweep ran past its time limit and was stopped.' })
    w.store.listOpen = listOpen
    expect(await w.scan()).toMatchObject({ checked: 2 })
  })

  it('lets the owner ask for a sweep now, once an hour, without waiting for it', async () => {
    const w = sweeping(); await w.stock()
    await expect(w.sweep.start(as(writer))).rejects.toMatchObject({ statusCode: 403 })
    expect(await w.sweep.start(as(owner))).toEqual({ started: true })
    await expect(w.sweep.start(as(owner))).rejects.toMatchObject({ statusCode: 429, code: 'FACT_SWEEP_RECENT' })
    await w.sweep.idle()
    expect(w.read).toEqual(['旧口径', '另一条口径'])
    w.clock += 3_599_999
    await expect(w.sweep.start(as(owner))).rejects.toMatchObject({ code: 'FACT_SWEEP_RECENT' })
    w.clock += 1
    expect(await w.sweep.start(as(owner))).toEqual({ started: true }); await w.sweep.idle()
    await expect(sweeping({ mode: 'off' }).sweep.start(as(owner))).rejects.toMatchObject({ statusCode: 409, code: 'FACT_SWEEP_OFF' })
  })
})
