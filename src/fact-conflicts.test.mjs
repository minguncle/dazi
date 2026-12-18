// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import { replacedPointsOf, conflictPointsOf, createFactConflictService, createMemoryFactConflictStore, factCheckInput, factCheckMode, factCheckModel, factEntryUri, isFactClaim, pairHash } from '../server/fact-conflicts.mjs'
import { createProjectContext, oneHitPerEntry } from '../server/context-api.mjs'
import { createMemoryContextImportStore } from '../server/context-imports.mjs'
import { createMemoryLlm } from '../server/memory-capture.mjs'
import { errorMessage } from '../server/i18n/index.mjs'

import { project, root, notes, writer, earlier, owner, bystander, as, entry, claimAgainst, conflict, agrees, world, legacyAnswer } from './fact-conflicts-world.mjs'

// A refusal as a Chinese reader is given it (an appError's own `message` is English, for logs): status, code, words.
const zhRefusal = error => ({ statusCode: error?.statusCode, code: error?.code, message: errorMessage(error, 'zh-CN') })

afterEach(() => { vi.useRealTimers() })

describe('what is sent to the model and what is taken from its answer', () => {
  it('sends the new entry and only the fields of a candidate the model should see; a long text is cut at 6000 characters', () => {
    const candidates = [{ no: 1, title: '旧', kind: '决策', author: '甲', stored: '2026-01-01', abstract: '摘要', excerpt: '正文', uri: 'u', authorId: 'u1', score: 0.9, isClaim: true }]
    expect(JSON.parse(factCheckInput({ title: '新', body: '正文', author: '乙', stored: '2026-01-02' }, candidates))).toEqual({
      new: { title: '新', body: '正文', author: '乙', stored: '2026-01-02' },
      candidates: [{ no: 1, title: '旧', kind: '决策', author: '甲', stored: '2026-01-01', abstract: '摘要', excerpt: '正文' }],
    })
    expect([...JSON.parse(factCheckInput({ title: '新', body: '长'.repeat(7000) }, [])).new.body]).toHaveLength(6000)
  })

  it('turns a conflict into a point with the candidate it points at and the reason, quotes cut to 120 characters', () => {
    const candidates = [{ no: 1, uri: 'viking://resources/a/2026-01-01_旧', title: '旧', author: '甲', authorId: 'u1', stored: '2026-01-01' }]
    const claim = claimAgainst(1); claim.conflict.new_quote = '字'.repeat(200); claim.reason = '理'.repeat(600)
    const [point] = conflictPointsOf({ claims: [claim] }, candidates)
    expect(point).toEqual({ question: '私信现在用甲工具还是乙工具？', object: '私信接待工具', newQuote: '字'.repeat(120), newTime: '现状',
      existing: { uri: 'viking://resources/a/2026-01-01_旧', title: '旧', author: '甲', stored: '2026-01-01', quote: '暂时还用甲工具', time: '现状' }, existingNo: 1, reason: '理'.repeat(500) })
  })

  it('voids an answer that is not in the agreed shape, drops a conflict that points at no candidate, and keeps three at most', () => {
    const candidates = [1, 2, 3, 4].map(no => ({ no, uri: `u${no}`, title: `旧${no}` }))
    expect(conflictPointsOf({}, candidates)).toBeNull()
    expect(conflictPointsOf({ claims: 'none' }, candidates)).toBeNull()
    expect(conflictPointsOf({ claims: [claimAgainst(99), { verdict: 'conflict' }, { verdict: 'update', conflict: claimAgainst(1).conflict }] }, candidates)).toEqual([])
    expect(conflictPointsOf(conflict(1, 2, 3, 4), candidates).map(point => point.existingNo)).toEqual([1, 2, 3])
  })

  it('does not count a conflict with what the writer wrote themselves', () => {
    const candidates = [{ no: 1, uri: 'u1', authorId: 'u-new' }, { no: 2, uri: 'u2', authorId: 'u-old' }]
    expect(conflictPointsOf(conflict(1, 2), candidates, { writerId: 'u-new' }).map(point => point.existingNo)).toEqual([2])
    // Without an id (a system's write) nothing is known to be the writer's own.
    expect(conflictPointsOf(conflict(1, 2), candidates)).toHaveLength(2)
  })

  it('knows which entries state how things stand', () => {
    for (const fact of [{ type: '决策' }, { type: '规范' }, { type: '原料', kind: '客户要求' }, { tags: ['type=实体', 'kind=项目脉络'] }]) expect(isFactClaim(fact)).toBe(true)
    for (const evidence of [{ type: '原料', kind: '会议纪要' }, { type: '案例', kind: '经验' }, { tags: ['type=原料'] }, {}]) expect(isFactClaim(evidence)).toBe(false)
  })

  it('uses the deployment model unless a fact-check override is configured', () => {
    expect(factCheckModel({ env: {} })).toBe('')
    expect(factCheckModel({ env: { DAZI_FACT_CHECK_MODEL: '', MODEL_NAME: 'shared' } })).toBe('shared')
    expect(factCheckModel({ env: { DAZI_FACT_CHECK_MODEL: ' gpt-6.2-sol ' } })).toBe('gpt-6.2-sol')
  })

  it('reads the switch: unset or empty falls to the environment (test and production check, local does nothing)', () => {
    expect(factCheckMode({ env: {}, runtime: 'test' })).toBe('on')
    expect(factCheckMode({ env: {}, runtime: 'production' })).toBe('on')
    expect(factCheckMode({ env: {}, runtime: undefined })).toBe('off')
    expect(factCheckMode({ env: { DAZI_FACT_CHECK: '' }, runtime: 'production' })).toBe('on')
    // The way back without a release: production can be told to only record again, or to stop.
    expect(factCheckMode({ env: { DAZI_FACT_CHECK: 'record' }, runtime: 'production' })).toBe('record')
    expect(factCheckMode({ env: { DAZI_FACT_CHECK: 'off' }, runtime: 'production' })).toBe('off')
    expect(factCheckMode({ env: { DAZI_FACT_CHECK: 'off' }, runtime: 'test' })).toBe('off')
    expect(factCheckMode({ env: { DAZI_FACT_CHECK: 'yes' }, runtime: 'test' })).toBe('off')
  })

  it('takes an address, encoded or not, a file or the entry itself, to its entry', () => {
    const uri = `${notes}/决策/2026-11-10_私信接待口径`
    expect(factEntryUri(`${uri}/2026-11-10_私信接待口径.md`)).toBe(uri)
    expect(factEntryUri(`${notes}/决策/2026-11-10_${encodeURIComponent('私信接待口径')}/`)).toBe(uri)
    expect(factEntryUri(`${root}/飞书/周报.md`)).toBe(`${root}/飞书/周报.md`)
  })

  it('lets one call set its own time limit and number of retries on the shared model client', async () => {
    const fetchFn = vi.fn().mockRejectedValue(new Error('down'))
    const llm = createMemoryLlm({ baseUrl: 'https://example.test/v1', apiKey: 'key', model: 'fake', fetchFn, retries: 1, sleep: async () => {} })
    await expect(llm.distill('s', 'u', { timeoutMs: 45_000, retries: 0 })).rejects.toThrow('Cannot reach the model service.')
    expect(fetchFn).toHaveBeenCalledTimes(1)
    await expect(llm.distill('s', 'u')).rejects.toThrow('Cannot reach the model service.')
    expect(fetchFn).toHaveBeenCalledTimes(3)
  })
})

describe('the candidates a write is compared against', () => {
  const check = (w, extra = {}) => w.facts.check(as(writer), { title: '私信_接待工具现状', body: entry.content, author: '新作者', type: '决策', root, stored: '2026-11-19', ...extra })
  const sent = w => JSON.parse(w.llm.distill.mock.calls.at(-1)[1])

  it('searches the whole project by the title, without the expired, and asks the model once with 45 seconds and no retry', async () => {
    const w = world({ answer: agrees }); await w.seed()
    await check(w)
    expect(w.viking).toHaveBeenCalledWith({}, 'find', { query: '私信 接待工具现状', targetUri: root, limit: 30, filter: { op: 'must_not', field: 'search_tags', conds: ['状态=已过期', '状态=已迁移'] } }, { timeoutMs: 30_000 })
    expect(w.llm.distill).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('口径核对器'), expect.any(String), { timeoutMs: 45_000, retries: 0 })
    expect(sent(w).candidates).toEqual([{ no: 1, title: '私信接待口径', kind: '口径汇总', author: '旧作者', stored: '2026-11-10', abstract: '私信暂时还用甲工具接待，活动结束后再评估。', excerpt: '私信暂时还用甲工具接待，活动结束后再评估。' }])
  })

  it('keeps one hit an entry, the ten best, and leaves out the version that is being replaced', async () => {
    const w = world({ answer: agrees })
    for (let i = 1; i <= 12; i += 1) await w.seed({ name: `2026-11-${String(i).padStart(2, '0')}_口径${i}`, score: i / 20 })
    const twice = `${notes}/2026-11-12_口径12`
    w.hits.push({ uri: `${twice}/第二部分.md`, score: 0.01, abstract: '同一条的另一部分' })
    await check(w, { replacingUri: `${notes}/2026-11-11_${encodeURIComponent('口径11')}` })
    const titles = sent(w).candidates.map(item => item.title)
    expect(titles).toHaveLength(10)
    expect(titles.slice(0, 2)).toEqual(['口径12', '口径10'])
    expect(titles).not.toContain('口径11')
    expect(titles.filter(title => title === '口径12')).toHaveLength(1)
  })

  it('reads the start of each hit with a ten second limit and cuts it to 1500 characters; an entry that cannot be read keeps its abstract only', async () => {
    const w = world({ answer: agrees })
    await w.seed({ text: '长'.repeat(4000) })
    const unreadable = await w.seed({ name: '2026-11-11_读不到的', score: 0.5 }); w.texts.delete(`${unreadable}/2026-11-11_读不到的.md`)
    await check(w)
    expect(w.viking).toHaveBeenCalledWith({}, 'read', expect.objectContaining({ offset: 0, limit: 1500 }), { timeoutMs: 10_000 })
    const [long, missing] = sent(w).candidates
    expect([...long.excerpt]).toHaveLength(1500)
    expect(missing).toMatchObject({ title: '读不到的', excerpt: '', abstract: expect.stringContaining('甲工具') })
  })

  it('finds who wrote an entry and what it is filed as when the store answers with an encoded address', async () => {
    const w = world(); await w.seed({ by: 'u-new', tags: ['type=决策', '来源人=新作者', '状态=有效'] })
    w.hits[0].uri = `${notes}/2026-11-10_${encodeURIComponent('私信接待口径')}/${encodeURIComponent('2026-11-10_私信接待口径')}.md`
    w.texts.set(w.hits[0].uri, '私信暂时还用甲工具接待。')
    // The model calls it a conflict; it is the writer's own earlier statement, so it is not one.
    expect((await check(w)).conflicts).toEqual([])
    expect(sent(w).candidates[0]).toMatchObject({ author: '新作者', kind: '决策' })
  })

  it('takes the kind from a classification made after the import, and still knows the author', async () => {
    const w = world(); const uri = await w.seed({ tags: ['type=原料', '来源人=旧作者', '状态=有效'] })
    await w.imports.setKind(project.id, uri, '客户要求')
    const result = await check(w)
    expect(sent(w).candidates[0]).toMatchObject({ kind: '客户要求', author: '旧作者' })
    expect(result.candidates[0]).toMatchObject({ authorId: 'u-old', isClaim: true })
  })

  it('does not ask the model when the project holds nothing to compare with', async () => {
    const w = world()
    expect(await check(w)).toMatchObject({ available: true, skipped: false, conflicts: [] })
    expect(w.llm.distill).not.toHaveBeenCalled()
  })
})

describe('which writes are checked', () => {
  it.each([
    ['a personal space', { space: { id: 'me', name: '新作者的个人空间', client: '个人空间', personalSpace: true } }],
    ['an entry that is only evidence', { input: { type: '原料', kind: '会议纪要' } }],
    ['an entry filed as already expired', { input: { tags: ['状态=已过期'] } }],
    ['a text under twenty characters', { input: { content: '私信已换成乙工具。' } }],
  ])('leaves %s alone', async (_what, { space = project, input = {} }) => {
    const w = world(); await w.seed()
    const saved = await w.context.import(as(writer, space), { ...entry, ...input })
    expect(saved.status).toBe('ok')
    expect(saved).not.toHaveProperty('factCheck')
    expect(w.llm.distill).not.toHaveBeenCalled()
    expect(await w.open()).toEqual([])
  })

  it('checks an entry by its kind even when its type is not a decision', async () => {
    const w = world(); await w.seed()
    await expect(w.context.import(as(writer), { ...entry, type: '原料', kind: '进展' })).rejects.toMatchObject({ statusCode: 409 })
  })
})

describe('a write with the switch off', () => {
  it('behaves as it does today: the title check alone, no model call, the same answer', async () => {
    const w = world({ mode: 'off' }); await w.seed()
    const saved = await w.context.import(as(writer), entry)
    expect(saved).toMatchObject({ status: 'ok', conflicts: [], replayed: false })
    expect(saved).not.toHaveProperty('factCheck')
    expect(saved.tags).toContain('状态=有效')
    expect(w.llm.distill).not.toHaveBeenCalled()
    expect(w.viking).toHaveBeenCalledWith({}, 'find', expect.objectContaining({ limit: 5 }), { timeoutMs: 30_000 })
    w.legacy.push({ uri: `${notes}/2026-11-01_相似标题`, score: 0.8, abstract: '相似' })
    await expect(w.context.import(as(writer), { ...entry, content: `${entry.content}补一句。` })).rejects.toSatisfy(error =>
      error.code === 'CONTEXT_CONFLICT' && errorMessage(error, 'zh-CN') === '发现疑似冲突，请先核对并确认后再导入' && error.candidates.length === 1 && error.conflicts === undefined)
    expect(await w.facts.list(as(writer))).toEqual({ available: false, conflicts: [] })
  })

  it('is off without a model, whatever the switch says', () => {
    expect(createFactConflictService({ mode: 'on', llm: null }).mode).toBe('off')
  })
})

describe('a write while only recording', () => {
  it('answers exactly as today and keeps what the check found as a shadow conflict', async () => {
    const w = world({ mode: 'record' }); const existing = await w.seed()
    w.legacy.push({ uri: `${notes}/2026-11-01_相似标题`, score: 0.8, abstract: '相似' })
    // The title check still decides: unconfirmed it is sent back as before, and nothing is recorded for a write that did not happen.
    expect(zhRefusal(await w.context.import(as(writer), entry).catch(error => error))).toMatchObject({ statusCode: 409, code: 'CONTEXT_CONFLICT', message: '发现疑似冲突，请先核对并确认后再导入' })
    await w.facts.idle()
    expect(w.llm.distill).not.toHaveBeenCalled()
    expect(await w.store.listFor({ ownerProjectIds: [project.id], status: 'shadow' })).toEqual([])
    const saved = await w.context.import(as(writer), { ...entry, confirmConflicts: true })
    await w.facts.idle()
    expect(saved.conflicts).toEqual([{ uri: `${notes}/2026-11-01_相似标题`, score: 0.8, abstract: '相似' }])
    expect(saved.tags).toContain('状态=有效')
    expect(saved).not.toHaveProperty('factCheck')
    const [shadow] = await w.store.listFor({ ownerProjectIds: [project.id], status: 'shadow' })
    expect(shadow).toMatchObject({ status: 'shadow', newUri: saved.uri, existingUri: existing, newAuthorId: 'u-new', existingAuthorId: 'u-old', model: 'fake-model', reason: '已有说法是还在用甲工具，新条目没给依据' })
  })

  it('says nothing of a check that could not be done, and alerts nobody: it leaves a log line', async () => {
    const w = world({ mode: 'record' }); await w.seed(); w.llm.distill.mockRejectedValue(new Error('模型接口返回 500'))
    expect(await w.context.import(as(writer), entry)).not.toHaveProperty('factCheck')
    await w.facts.idle()
    expect(w.alerts.report).not.toHaveBeenCalled()
    expect(w.logged).toEqual(['Fact check (recording only): 模型接口返回 500'])
    // The same for conflicts it found but could not keep.
    w.llm.distill.mockResolvedValue(conflict()); w.store.create = async () => { throw new Error('数据库连不上') }
    await w.context.import(as(writer), { ...entry, title: '另一条口径' })
    await w.facts.idle()
    expect(w.alerts.report).not.toHaveBeenCalled()
    expect(w.logged.at(-1)).toBe('Fact check (recording only): 数据库连不上')
  })

  it('does not make the write wait: the check starts once the entry is in and nobody waits for the model', async () => {
    const w = world({ mode: 'record' }); await w.seed()
    let answerNow
    w.llm.distill.mockReturnValue(new Promise(resolve => { answerNow = resolve }))
    const saved = await w.context.import(as(writer), entry)
    expect(saved).toMatchObject({ status: 'ok', replayed: false })
    expect(await w.store.listFor({ ownerProjectIds: [project.id], status: 'shadow' })).toEqual([])
    answerNow(conflict())
    await w.facts.idle()
    expect(await w.store.listFor({ ownerProjectIds: [project.id], status: 'shadow' })).toMatchObject([{ newUri: saved.uri }])
  })

  it('does not compare the entry with itself once the store has it', async () => {
    const w = world({ mode: 'record', answer: agrees }); await w.seed(); w.indexNew = true
    await w.context.import(as(writer), entry)
    await w.facts.idle()
    expect(JSON.parse(w.llm.distill.mock.calls.at(-1)[1]).candidates.map(item => item.title)).toEqual(['私信接待口径'])
  })

  it('decides for real in a demo project, so the whole flow can be tried where it will run', async () => {
    const w = world({ mode: 'record', pilotClients: ['客户甲'] }); const existing = await w.seed()
    expect(zhRefusal(await w.context.import(as(writer), entry).catch(error => error))).toMatchObject({ statusCode: 409, code: 'CONTEXT_CONFLICT', message: '和项目里现行的说法对不上，请先核对' })
    const saved = await w.context.import(as(writer), { ...entry, confirmConflicts: true })
    expect(saved.tags).toContain('状态=待确认')
    expect(await w.open()).toMatchObject([{ status: 'open', newUri: saved.uri, existingUri: existing }])
    expect((await w.context.capabilities(as(writer))).factCheck).toEqual({ mode: 'on' })
    expect(await w.facts.list(as(writer))).toMatchObject({ mode: 'on', conflicts: [{ id: saved.conflicts[0].id }] })
    expect((await w.context.myNotes(as(owner))).entries.find(item => item.uri === saved.uri).dispute).toMatchObject({ side: 'new' })
    // Which projects those are: the ones filed under the demo client, and only while the switch says record.
    const llm = { model: 'm', distill: async () => ({ claims: [] }) }, of = mode => createFactConflictService({ mode, llm })
    expect([of('record').modeFor({ client: '演示客户' }), of('record').modeFor({ client: '客户甲' })]).toEqual(['on', 'record'])
    expect([of('off').modeFor({ client: '演示客户' }), of('on').modeFor({ client: '客户甲' })]).toEqual(['off', 'on'])
  })
})

describe('a write with the switch on', () => {
  it('sends a contradicting write back with the points to show, writes nothing and records nothing', async () => {
    const w = world(); const existing = await w.seed()
    const error = await w.context.import(as(writer), entry).catch(caught => caught)
    expect(zhRefusal(error)).toEqual({ statusCode: 409, code: 'CONTEXT_CONFLICT', message: '和项目里现行的说法对不上，请先核对' })
    expect(error.conflicts).toEqual([{ question: '私信现在用甲工具还是乙工具？', object: '私信接待工具', newQuote: '已经全部换成乙工具', newTime: '现状',
      existing: { uri: existing, title: '私信接待口径', author: '旧作者', stored: '2026-11-10', quote: '暂时还用甲工具', time: '现状' } }])
    expect(error.candidates).toEqual([{ uri: existing, score: 0.9, abstract: '私信暂时还用甲工具接待，活动结束后再评估。' }])
    expect(w.addMarkdown).not.toHaveBeenCalled()
    expect(await w.open()).toEqual([])
    // The fact check replaces the title check for a write it applies to.
    expect(w.viking).not.toHaveBeenCalledWith({}, 'find', expect.objectContaining({ limit: 5 }), expect.anything())
  })

  it('writes one that insists as 待确认 and hands back the conflicts it opened', async () => {
    const w = world(); const { existing, saved } = await w.dispute()
    expect(saved.tags).toContain('状态=待确认')
    expect(w.status(saved.uri)).toBe('待确认')
    expect(saved.conflicts).toEqual([{ id: expect.any(String), project: { id: 'p1', name: '项目甲' }, status: 'open', source: 'write', question: '私信现在用甲工具还是乙工具？', object: '私信接待工具',
      new: { uri: saved.uri, title: '私信接待工具现状', author: { id: 'u-new', name: '新作者' }, quote: '已经全部换成乙工具', time: '现状', isClaim: true },
      existing: { uri: existing, title: '私信接待口径', author: { id: 'u-old', name: '旧作者' }, stored: '2026-11-10', quote: '暂时还用甲工具', time: '现状', isClaim: true },
      answers: [], mine: 'new', canAnswer: true, picks: ['new', 'existing', 'other', 'not_conflict'], createdAt: expect.any(Date) }])
    expect(await w.open()).toMatchObject([{ model: 'fake-model', reason: '已有说法是还在用甲工具，新条目没给依据' }])
    expect(saved).not.toHaveProperty('factCheck')
  })

  it('writes what a system pushes as 待确认 without being asked to confirm, with only a name for its side', async () => {
    const w = world(); await w.seed()
    const saved = await w.context.import({ project, config: {}, principal: { kind: 'system', name: '示例投放', role: 'member' } }, entry)
    expect(saved.parent).toBe(`${root}/系统/示例投放`)
    expect(saved.tags).toContain('状态=待确认')
    expect(await w.open()).toMatchObject([{ newAuthorId: null, newAuthorName: '示例投放', newUri: saved.uri }])
  })

  it('keeps the state the caller named, and still opens the conflict', async () => {
    const w = world(); await w.seed()
    const saved = await w.context.import(as(writer), { ...entry, confirmConflicts: true, tags: ['状态=有效'] })
    expect(saved.tags).toContain('状态=有效')
    expect(await w.open()).toHaveLength(1)
  })

  it('lets a write through that agrees, or that changes what the writer said before', async () => {
    const agreeing = world({ answer: agrees }); await agreeing.seed()
    expect(await agreeing.context.import(as(writer), entry)).toMatchObject({ status: 'ok', conflicts: [] })
    const own = world(); await own.seed({ by: 'u-new', tags: ['type=决策', '来源人=新作者', '状态=有效'] })
    const saved = await own.context.import(as(writer), entry)
    expect(saved.tags).toContain('状态=有效')
    expect(await own.open()).toEqual([])
  })

  it('does not record the same pair twice while it is open', async () => {
    const w = world(); await w.seed()
    const first = await w.context.import(as(writer), { ...entry, confirmConflicts: true })
    // The same statement again from someone else's Agent lands on another address; the same entry checked again does not.
    const again = await w.facts.record(as(writer), await w.facts.check(as(writer), { title: entry.title, body: entry.content, type: '决策', root }), entry, first.uri, 'open')
    expect(again[0].id).toBe(first.conflicts[0].id)
    expect(await w.open()).toHaveLength(1)
  })
})

describe('a check that cannot be done never holds a write back', () => {
  it.each([
    ['the model fails', w => w.llm.distill.mockRejectedValue(new Error('模型接口返回 500'))],
    ['the model answers in another shape', w => { w.answer = { verdict: 'conflict' } }],
    ['the search fails', w => w.viking.mockImplementationOnce(async () => { throw new Error('检索暂不可用') })],
    ['the import records cannot be read', w => { w.imports.results = async () => { throw new Error('数据库连不上') } }],
  ])('when %s the entry goes in as usual, marked as not checked, with one alert', async (_what, breakIt) => {
    const w = world(); await w.seed(); breakIt(w)
    const saved = await w.context.import(as(writer), entry)
    expect(saved).toMatchObject({ status: 'ok', factCheck: 'skipped', conflicts: [] })
    expect(saved.tags).toContain('状态=有效')
    expect(w.alerts.report).toHaveBeenCalledExactlyOnceWith('fact-check', '口径核对没做成', expect.any(String))
  })

  it('leaves one line a check: who, where, how many it was compared with, what came of it; never the text', async () => {
    const w = world(); await w.seed()
    await expect(w.context.import(as(writer), entry)).rejects.toMatchObject({ statusCode: 409 })
    w.llm.distill.mockRejectedValueOnce(new Error('模型接口返回 500'))
    await w.context.import(as(writer), { ...entry, title: '另一条口径' })
    // The check that could not be made is made again once the entry is in: that is a check too, and leaves its line.
    await w.facts.idle()
    await w.context.import({ project, config: {}, principal: { kind: 'system', name: '示例投放', role: 'member' } }, { ...entry, title: '系统写的口径' })
    // A write that is not one to check leaves none.
    await w.context.import(as(writer), { ...entry, title: '一份纪要', type: '原料', kind: '会议纪要' })
    expect(w.traced).toEqual([
      { event: 'fact-check', projectId: 'p1', mode: 'on', model: 'fake-model', by: 'u-new', candidates: 1, conflicts: 1, ms: expect.any(Number) },
      { event: 'fact-check', projectId: 'p1', mode: 'on', model: 'fake-model', by: 'u-new', candidates: 0, conflicts: 0, skipped: '模型接口返回 500', ms: expect.any(Number) },
      { event: 'fact-check', projectId: 'p1', mode: 'on', model: 'fake-model', by: 'u-new', candidates: 1, conflicts: 1, ms: expect.any(Number) },
      { event: 'fact-check', projectId: 'p1', mode: 'on', model: 'fake-model', by: 'system:示例投放', candidates: 1, conflicts: 1, ms: expect.any(Number) },
    ])
    const lines = JSON.stringify(w.traced)
    for (const secret of ['私信', '乙工具', '接待']) expect(lines).not.toContain(secret)
  })

  it('checks again once the entry is in, with more time and nobody waiting, and asks about what it finds then', async () => {
    const w = world(), existing = await w.seed()
    w.llm.distill.mockRejectedValueOnce(new Error('The operation was aborted due to timeout'))
    const saved = await w.context.import(as(writer), entry)
    // The write is answered as before: in, valid, and said to be unchecked.
    expect(saved).toMatchObject({ status: 'ok', factCheck: 'skipped', conflicts: [] }); expect(w.status(saved.uri)).toBe('有效'); expect(await w.open()).toEqual([])
    await w.facts.idle()
    expect(w.llm.distill.mock.calls.map(call => call[2])).toEqual([{ timeoutMs: 45_000, retries: 0 }, { timeoutMs: 120_000, retries: 0 }])
    // Found late, it is handled like a write that insisted: waiting for confirmation, a conflict open, the group told.
    expect(w.status(saved.uri)).toBe('待确认')
    expect(await w.open()).toMatchObject([{ status: 'open', source: 'write', newUri: saved.uri, existingUri: existing, newAuthorId: writer.id, existingAuthorId: earlier.id }])
    expect(w.changes).toBe(1)
    expect(w.alerts.report).toHaveBeenCalledTimes(1)
  })

  it('leaves the entry as it is when the second check finds nothing, or fails too, and never changes a state its writer gave it', async () => {
    const fine = world(); await fine.seed(); fine.llm.distill.mockRejectedValueOnce(new Error('模型超时')); fine.answer = agrees
    const agreed = await fine.context.import(as(writer), entry)
    await fine.facts.idle()
    expect(fine.status(agreed.uri)).toBe('有效'); expect(await fine.open()).toEqual([]); expect(fine.changes).toBe(0)
    // The model stays away: the second failure is a line in the log and no second alert.
    const down = world(); await down.seed(); down.llm.distill.mockRejectedValue(new Error('模型超时'))
    const unchecked = await down.context.import(as(writer), entry)
    await down.facts.idle()
    expect(down.llm.distill).toHaveBeenCalledTimes(2); expect(down.status(unchecked.uri)).toBe('有效'); expect(await down.open()).toEqual([])
    expect(down.alerts.report).toHaveBeenCalledTimes(1); expect(down.logged.at(-1)).toContain('模型超时')
    // Its writer said what state it is in: the conflict is opened all the same, the state is theirs.
    const stated = world(); await stated.seed(); stated.llm.distill.mockRejectedValueOnce(new Error('模型超时'))
    const kept = await stated.context.import(as(writer), { ...entry, tags: ['状态=有效'] })
    await stated.facts.idle()
    expect(await stated.open()).toHaveLength(1); expect(stated.status(kept.uri)).toBe('有效')
  })

  it('drops what the second check found when the entry was deleted or rewritten while it was being made', async () => {
    // Each world: the first check times out, and while the second is with the model something happens to the entry.
    const meanwhile = async happens => {
      const w = world(); await w.seed()
      const answer = w.llm.distill.getMockImplementation()
      w.llm.distill.mockRejectedValueOnce(new Error('模型超时')).mockImplementationOnce(async (...args) => {
        const uri = [...w.tags.keys()].find(key => key.endsWith('私信接待工具现状'))
        await happens(w, uri)
        return answer(...args)
      })
      const saved = await w.context.import(as(writer), entry)
      await w.facts.idle()
      return { w, saved }
    }
    const deleted = await meanwhile((w, uri) => w.context.removeOwnNote(as(writer), uri))
    expect(await deleted.w.open()).toEqual([]); expect(deleted.w.changes).toBe(0); expect(deleted.w.status(deleted.saved.uri)).toBeUndefined()
    // Rewritten: what was found is about a text that is no longer there. The new text is left as valid as it was.
    const rewritten = await meanwhile((w, uri) => { for (const file of [...w.texts.keys()]) if (file.startsWith(`${uri}/`)) w.texts.set(file, '项目的私信接待仍然用甲工具，没有变化，对外照旧。') })
    expect(await rewritten.w.open()).toEqual([]); expect(rewritten.w.status(rewritten.saved.uri)).toBe('有效')
    // Untouched, the same finding stands (the case two tests up): the entry waits for confirmation.
    const untouched = await meanwhile(() => {})
    expect(await untouched.w.open()).toHaveLength(1); expect(untouched.w.status(untouched.saved.uri)).toBe('待确认')
  })

  it('checks again only where the check decides: not while it only records', async () => {
    const w = world({ mode: 'record' }); await w.seed(); w.llm.distill.mockRejectedValue(new Error('模型超时'))
    await w.context.import(as(writer), entry)
    await w.facts.idle()
    expect(w.llm.distill).toHaveBeenCalledTimes(1)
  })

  it('gives the whole check sixty seconds', async () => {
    vi.useFakeTimers()
    const w = world(); await w.seed(); w.llm.distill.mockReturnValue(new Promise(() => {}))
    const writing = w.context.import(as(writer), entry)
    await vi.advanceTimersByTimeAsync(60_001)
    expect(await writing).toMatchObject({ status: 'ok', factCheck: 'skipped' })
    expect(w.alerts.report).toHaveBeenCalledWith('fact-check', '口径核对没做成', '口径核对超过 60 秒')
  })

  it('alerts about the same trouble once in ten minutes', async () => {
    const w = world(); await w.seed(); w.llm.distill.mockRejectedValue(new Error('模型接口返回 500'))
    await w.context.import(as(writer), entry)
    await w.context.import(as(writer), { ...entry, title: '另一条口径' })
    expect(w.alerts.report).toHaveBeenCalledTimes(1)
    w.clock += 11 * 60_000
    await w.context.import(as(writer), { ...entry, title: '第三条口径' })
    expect(w.alerts.report).toHaveBeenCalledTimes(2)
  })

  it('drops a conflict that points at a candidate that was never sent', async () => {
    const w = world({ answer: conflict(7) }); await w.seed()
    const saved = await w.context.import(as(writer), entry)
    expect(saved).not.toHaveProperty('factCheck')
    expect(saved.tags).toContain('状态=有效')
  })

  it('keeps the entry when the conflict cannot be recorded', async () => {
    const w = world(); await w.seed(); w.store.create = async () => { throw new Error('数据库连不上') }
    const saved = await w.context.import(as(writer), { ...entry, confirmConflicts: true })
    expect(saved).toMatchObject({ status: 'ok', factCheck: 'skipped', conflicts: [], replayed: false })
    expect(w.addMarkdown).toHaveBeenCalledTimes(1)
    expect(w.alerts.report).toHaveBeenCalledWith('fact-check', '冲突单没记上', '数据库连不上')
    // The record of the import stands, so pushing it again does not write a second copy.
    expect(await w.context.import(as(writer), { ...entry, confirmConflicts: true })).toMatchObject({ replayed: true })
    expect(w.addMarkdown).toHaveBeenCalledTimes(1)
  })
})

describe('who settles a conflict (design 3.4)', () => {
  const choices = [{ pick: 'new' }, { pick: 'existing' }, { pick: 'other', statement: '更正', note: '说明' },
    { pick: 'not_conflict', note: '时间不同' }]

  for (const person of [writer, earlier, owner]) {
    it.each(choices)(person.name + ' settles with $pick', async input => {
      const w = world(), { id } = await w.dispute()
      const { conflict } = await w.facts.answer(as(person), id, input)
      expect(conflict).toMatchObject({ status: 'resolved', resolution: { pick: input.pick, by: { id: person.id, name: person.name } } })
      expect(await w.store.get(id)).toMatchObject({ resolution: input.pick, resolutionNote: input.statement || input.note || '',
        resolvedById: person.id, resolvedByName: person.name })
    })
  }

  it.each(choices)('the earlier author settles a system write with $pick', async input => {
    const store = createMemoryFactConflictStore()
    const { id } = await store.create({ projectId: project.id, newUri: 'n', existingUri: 'e', object: 'o', newAuthorId: null, existingAuthorId: earlier.id })
    expect(await store.answer(id, { userId: earlier.id, userName: earlier.name, ...input }))
      .toMatchObject({ status: 'resolved', resolution: input.pick, resolvedById: earlier.id })
  })

  it('keeps the first decision when the other author answers', async () => {
    const w = world(), { id } = await w.dispute()
    await w.facts.answer(as(writer), id, { pick: 'new' })
    const settled = await w.store.get(id)
    await expect(w.facts.answer(as(earlier), id, { pick: 'existing' })).rejects.toMatchObject({ statusCode: 409, code: 'FACT_CONFLICT_CLOSED' })
    expect(await w.store.get(id)).toEqual(settled)
    expect(await w.store.getAnswers(id)).toHaveLength(1)
  })

  it('replaces a legacy answer and keeps the correction as the resolution note', async () => {
    const w = world(), { id } = await w.dispute()
    legacyAnswer(w, id, writer, 'other', { statement: '先说的', note: '我的说明' })
    legacyAnswer(w, id, earlier, 'existing')
    await w.facts.answer(as(writer), id, { pick: 'other', statement: '改过的', note: '不是正文' })
    expect(await w.store.get(id)).toMatchObject({ status: 'resolved', resolution: 'other', resolutionNote: '改过的', resolvedById: writer.id })
    expect((await w.store.getAnswers(id)).map(a => [a.userId, a.pick, a.statement])).toEqual([['u-new', 'other', '改过的'], ['u-old', 'existing', '']])
  })
})

describe('what settling does to the entries', () => {
  it('the new one is right: it is valid again and the earlier entry keeps all its tags', async () => {
    const w = world(); const { existing, saved, id } = await w.dispute()
    const { conflict: settled } = await w.facts.answer(as(earlier), id, { pick: 'new' })
    expect(settled).toMatchObject({ status: 'resolved', resolution: { pick: 'new', by: { id: 'u-old', name: '旧作者' } }, mine: 'existing' })
    expect([w.status(saved.uri), w.status(existing)]).toEqual(['有效', '有效'])
    // The earlier entry keeps its state and other tags.
    expect(w.tags.get(existing)).toEqual(['type=决策', 'kind=口径汇总', '来源人=旧作者', '状态=有效'])
    expect((await w.store.get(id)).effectsAt).toBeInstanceOf(Date)
  })

  it('the earlier one is right: the new one stays unconfirmed and the earlier is left alone', async () => {
    const w = world(); const { existing, saved, id } = await w.dispute()
    await w.facts.answer(as(writer), id, { pick: 'existing' })
    expect([w.status(saved.uri), w.status(existing)]).toEqual(['待确认', '有效'])
  })

  it('they do not clash: the new one is valid again', async () => {
    const w = world(); const { existing, saved, id } = await w.dispute()
    await w.facts.answer(as(earlier), id, { pick: 'not_conflict', note: '一条说私信，一条说评论区' })
    expect([w.status(saved.uri), w.status(existing)]).toEqual(['有效', '有效'])
  })

  it('neither is right: the correction is written as a new decision, unchecked, and both old statuses stay as they were', async () => {
    const w = world(); const { existing, saved, id } = await w.dispute()
    const asked = w.llm.distill.mock.calls.length
    const { conflict: settled } = await w.facts.answer(as(owner), id, { pick: 'other', statement: '私信工作日用乙工具，周末和大促期间仍用甲工具接待，以运营排班表为准。', note: '问过运营了' })
    const written = w.addMarkdown.mock.calls.at(-1)[1]
    // Its title is the first thirty characters of the correction.
    expect(written.fileName).toMatch(/^\d{4}-\d{2}-\d{2}_私信工作日用乙工具，周末和大促期间仍用甲工具接待，以运营排班\.md$/)
    expect(written.tags).toEqual(expect.arrayContaining(['type=决策', 'kind=决策', '来源人=负责人', '状态=有效']))
    expect(written.content).toContain('私信工作日用乙工具，周末和大促期间仍用甲工具接待，以运营排班表为准。')
    expect(written.content).toContain(`更正自冲突单 ${id}。`)
    expect(written.content).toContain(`原话出处：${saved.uri}`)
    expect(written.content).toContain(`原话出处：${existing}`)
    expect(settled.resolution).toMatchObject({ pick: 'other', note: '私信工作日用乙工具，周末和大促期间仍用甲工具接待，以运营排班表为准。', resultUri: `${written.parent}/${written.fileName.replace(/\.md$/, '')}` })
    expect(settled.answers).toMatchObject([{ by: { id: 'u-owner' }, pick: 'other', note: '问过运营了' }])
    expect([w.status(saved.uri), w.status(existing)]).toEqual(['待确认', '有效'])
    const superseded = await w.facts.superseded(project.id)
    const by = { uri: settled.resolution.resultUri, title: '私信工作日用乙工具，周末和大促期间仍用甲工具接待，以运营排班' }
    expect(superseded(saved.uri)).toEqual([{ id, quote: '已经全部换成乙工具', by, at: settled.resolution.at }])
    expect(superseded(existing)).toEqual([{ id, quote: '暂时还用甲工具', by, at: settled.resolution.at }])
    expect(w.llm.distill).toHaveBeenCalledTimes(asked)
  })

  it('never expires minutes or a file: they are evidence, and hold more than the one sentence', async () => {
    const w = world(); const { existing, saved, id } = await w.dispute({ name: '2026-11-16_周会纪要', tags: ['type=原料', 'kind=会议纪要', '来源人=旧作者', '状态=有效'] })
    expect((await w.store.get(id)).existingIsClaim).toBe(false)
    await w.facts.answer(as(owner), id, { pick: 'new' })
    expect([w.status(saved.uri), w.status(existing)]).toEqual(['有效', '有效'])
  })

  it('keeps the new entry unconfirmed while another conflict about it is open, and keeps it unconfirmed once one went against it', async () => {
    const w = world({ answer: conflict(1, 2) })
    const first = await w.seed(), second = await w.seed({ name: '2026-11-12_客户要求', tags: ['type=规范', 'kind=客户要求', '来源人=旧作者', '状态=有效'], score: 0.8 })
    const saved = await w.context.import(as(writer), { ...entry, confirmConflicts: true })
    const [a, b] = saved.conflicts
    expect([a.existing.uri, b.existing.uri]).toEqual([first, second])
    await w.facts.answer(as(owner), a.id, { pick: 'new' })
    expect([w.status(saved.uri), w.status(first)]).toEqual(['待确认', '有效'])
    await w.facts.answer(as(owner), b.id, { pick: 'existing' })
    expect(w.status(saved.uri)).toBe('待确认')

    const other = world({ answer: conflict(1, 2) })
    await other.seed(); await other.seed({ name: '2026-11-12_客户要求', score: 0.8 })
    const again = await other.context.import(as(writer), { ...entry, confirmConflicts: true })
    await other.facts.answer(as(owner), again.conflicts[0].id, { pick: 'existing' })
    await other.facts.answer(as(owner), again.conflicts[1].id, { pick: 'new' })
    // One of its statements was found wrong, so being right about the other does not make the entry valid again.
    expect(other.status(again.uri)).toBe('待确认')
  })

  it.each([
    ['open', null, '待确认'],
    ['existing', { pick: 'existing' }, '待确认'],
    ['other', { pick: 'other', statement: '私信由人工接待。' }, '待确认'],
    ['new', { pick: 'new' }, '有效'],
    ['not_conflict', { pick: 'not_conflict', note: '两条说的是不同时间段' }, '有效'],
  ])('when the other conflict is %s, the new author settles their own in favor of the new entry', async (_state, answer, expected) => {
    const w = world({ answer: conflict(1, 2) })
    await w.seed(); await w.seed({ name: '2026-11-12_客户要求', score: 0.8 })
    const saved = await w.context.import(as(writer), { ...entry, confirmConflicts: true })
    const [a, b] = saved.conflicts
    if (answer) await w.facts.answer(as(owner), a.id, answer)
    expect(w.status(saved.uri)).toBe('待确认')
    const { conflict: settled } = await w.facts.answer(as(writer), b.id, { pick: 'new' })
    expect(settled).toMatchObject({ status: 'resolved', resolution: { pick: 'new', by: { id: writer.id } } })
    expect(w.status(saved.uri)).toBe(expected)
  })

  it('marks an entry a system wrote into its own folder', async () => {
    const w = world(); await w.seed()
    const saved = await w.context.import({ project, config: {}, principal: { kind: 'system', name: '示例投放', role: 'member' } }, entry)
    await w.facts.answer(as(owner), (await w.open())[0].id, { pick: 'new' })
    expect(w.status(saved.uri)).toBe('有效')
  })

  it('settles without complaint when an entry is no longer there', async () => {
    const w = world(); const { existing, saved, id } = await w.dispute()
    w.tags.delete(existing)
    await w.facts.answer(as(owner), id, { pick: 'new' })
    expect(w.status(saved.uri)).toBe('有效')
    expect((await w.store.get(id)).effectsAt).toBeInstanceOf(Date)
    expect(w.alerts.report).not.toHaveBeenCalled()
  })

  it('stays settled when the entries cannot be marked, and marks them on a later try', async () => {
    const w = world(); const { existing, saved, id } = await w.dispute()
    w.failTags = 1
    expect((await w.facts.answer(as(earlier), id, { pick: 'new' })).conflict.status).toBe('resolved')
    expect(w.status(saved.uri)).toBe('待确认')
    expect(w.alerts.report).toHaveBeenCalledWith('fact-check', '冲突定了但条目状态没改成，稍后重试', expect.stringContaining('store away'))
    // Not before a minute has passed: the answer that settled it may still be at work.
    await w.facts.retryEffects()
    expect(w.status(saved.uri)).toBe('待确认')
    w.clock += 2 * 60_000
    await w.facts.retryEffects()
    expect([w.status(saved.uri), w.status(existing)]).toEqual(['有效', '有效'])
    expect(await w.store.get(id)).toMatchObject({ effectsTries: 1, effectsAt: expect.any(Date) })
  })

  it('gives up after five tries and says so', async () => {
    const w = world(); const { id } = await w.dispute()
    w.failTags = Infinity
    await w.facts.answer(as(earlier), id, { pick: 'new' })
    for (let i = 0; i < 7; i += 1) { w.clock += 11 * 60_000; await w.facts.retryEffects() }
    expect((await w.store.get(id)).effectsTries).toBe(5)
    expect(w.alerts.report).toHaveBeenCalledWith('fact-check', '冲突定了但条目状态没改成，已重试五次，请人工处理', expect.any(String))
  })

  it('writes the correction once even if recording completion needs a retry', async () => {
    const w = world(); const { id } = await w.dispute()
    const markEffects = w.store.markEffects
    vi.spyOn(w.store, 'markEffects')
      .mockImplementationOnce(markEffects)
      .mockRejectedValueOnce(new Error('store away'))
      .mockImplementation(markEffects)
    await w.facts.answer(as(owner), id, { pick: 'other', statement: '私信工作日用乙工具，周末仍用甲工具接待。' })
    expect((await w.store.get(id)).effectsAt).toBeNull()
    const written = w.addMarkdown.mock.calls.length
    expect((await w.store.get(id)).resultUri).toEqual(expect.stringContaining('私信工作日用乙工具'))
    w.clock += 2 * 60_000
    await w.facts.retryEffects()
    expect(w.addMarkdown).toHaveBeenCalledTimes(written)
    expect((await w.store.get(id)).effectsAt).toBeInstanceOf(Date)
  })
})

describe('a new version, or a delete, of an entry in a conflict', () => {
  const versioned = { ...entry, requestId: 'dm-tool-status' }

  it('withdraws the conflicts of the version it replaces, keeps what that version said, and can open the same pair again', async () => {
    const w = world(); const existing = await w.seed()
    const first = await w.context.import(as(writer), { ...versioned, confirmConflicts: true })
    const opened = first.conflicts[0].id
    w.answer = agrees
    const second = await w.context.import(as(bystander), { ...versioned, content: '私信暂时还用甲工具接待，和现行口径一致，等活动结束再评估。' })
    expect(second).toMatchObject({ replaced: first.uri, replayed: false, conflicts: [] })
    expect((await w.store.get(opened)).status).toBe('withdrawn')
    expect(w.imports.versions).toEqual([{ id: 1, projectId: 'p1', requestId: 'dm-tool-status', uri: first.uri, title: '私信接待工具现状', excerpt: entry.content,
      tags: first.tags, byId: 'u-new', writtenAt: expect.any(Date), replacedById: 'u-other', replacedAt: expect.any(Date) }])
    // What is kept for the trail is not part of what a caller gets back.
    const replayed = await w.context.import(as(bystander), { ...versioned, content: '私信暂时还用甲工具接待，和现行口径一致，等活动结束再评估。' })
    expect(replayed).toMatchObject({ replayed: true })
    expect(replayed).not.toHaveProperty('title'); expect(replayed).not.toHaveProperty('excerpt')
    w.answer = conflict()
    const third = await w.context.import(as(writer), { ...versioned, confirmConflicts: true })
    expect(third.conflicts[0].id).not.toBe(opened)
    expect(await w.open()).toMatchObject([{ newUri: third.uri, existingUri: existing }])
  })

  it('keeps the earlier version when the new one is sent back', async () => {
    const w = world({ answer: agrees }); await w.seed()
    const first = await w.context.import(as(writer), { ...versioned, content: '私信暂时还用甲工具接待，和现行口径一致，等活动结束再评估。' })
    w.answer = conflict()
    await expect(w.context.import(as(writer), versioned)).rejects.toMatchObject({ statusCode: 409, code: 'CONTEXT_CONFLICT' })
    expect(w.tags.has(first.uri)).toBe(true)
    expect(w.viking).not.toHaveBeenCalledWith({}, 'rm', expect.anything())
    expect(w.imports.versions).toEqual([])
    // Its record stands too: the same text again is recognised, and the new one can still be pushed once confirmed.
    expect(await w.context.import(as(writer), { ...versioned, content: '私信暂时还用甲工具接待，和现行口径一致，等活动结束再评估。' })).toMatchObject({ uri: first.uri, replayed: true })
    const confirmed = await w.context.import(as(writer), { ...versioned, confirmConflicts: true })
    expect(confirmed).toMatchObject({ replaced: first.uri })
    expect(confirmed.conflicts).toHaveLength(1)
  })

  it('does not let trouble with the conflicts or the trail stop a replacement', async () => {
    const w = world({ answer: agrees }); await w.seed()
    const first = await w.context.import(as(writer), versioned)
    w.store.withdraw = async () => { throw new Error('数据库连不上') }
    w.imports.recordVersion = async () => { throw new Error('数据库连不上') }
    expect(await w.context.import(as(writer), { ...versioned, content: `${entry.content}已和运营确认。` })).toMatchObject({ replaced: first.uri })
    expect(w.alerts.report).toHaveBeenCalledWith('fact-check', '旧版的冲突单没撤掉', '数据库连不上')
  })

  it('withdraws the conflicts of an entry that is deleted', async () => {
    const w = world(); const { saved, id } = await w.dispute()
    await w.context.removeNote(as(writer), saved.uri)
    expect((await w.store.get(id)).status).toBe('withdrawn')
    expect(await w.open()).toEqual([])
    await expect(w.facts.answer(as(owner), id, { pick: 'new' })).rejects.toMatchObject({ statusCode: 409, code: 'FACT_CONFLICT_CLOSED' })
  })
})

describe('moving an entry with conflicts', () => {
  it.each(['on', 'off'])('keeps the same ticket, statements, authors and answers with checking %s, without scheduling a check', async mode => {
    const w = world(), { existing, saved, id } = await w.dispute()
    legacyAnswer(w, id, writer, 'new', { note: '我确认过' })
    const before = await w.store.get(id), replies = await w.store.getAnswers(id)
    const track = vi.fn(), distill = vi.fn(), withdraw = vi.spyOn(w.store, 'withdraw')
    const facts = createFactConflictService({ store: w.store, mode, llm: { distill }, track })
    const fresh = notes + '/专题/2026-11-19_工具现状', old = notes + '/专题/2026-11-10_接待口径'
    await facts.moved(as(owner), { from: saved.uri, uri: fresh, title: '工具现状' })
    await facts.moved(as(owner), { from: existing, uri: old, title: '接待口径' })
    const hash = pairHash(fresh, old, before.object)
    expect(await w.open()).toEqual([{ ...before, newUri: fresh, newTitle: '工具现状', existingUri: old, existingTitle: '接待口径', pairHash: hash, openKey: hash }])
    expect(await w.store.getAnswers(id)).toEqual(replies)
    expect(withdraw).not.toHaveBeenCalled()
    expect(track).not.toHaveBeenCalled()
    expect(distill).not.toHaveBeenCalled()
  })

  it.each(['shadow', 'open'])('coalesces a %s ticket with an open one already at the destination', async status => {
    const rows = new Map(), answers = new Map()
    const store = createMemoryFactConflictStore({ rows, answers })
    const pair = { projectId: project.id, object: '工具', existingUri: 'other', newAuthorId: writer.id, existingAuthorId: earlier.id }
    const moving = await store.create({ ...pair, newUri: 'from', status })
    const target = await store.create({ ...pair, newUri: 'to' })
    legacyAnswer({ rows, answers }, target.id, earlier, 'existing')
    const replies = await store.getAnswers(target.id)
    await store.moved(project.id, 'from', 'to', '新地址标题')
    const kept = status === 'shadow' ? target : moving
    expect(await store.listOpen(project.id)).toEqual([{ ...kept, newUri: 'to', newTitle: '新地址标题', openKey: target.openKey, pairHash: target.pairHash }])
    expect(await store.getAnswers(kept.id)).toEqual(replies)
    expect(await store.aboutEntry(project.id, 'from')).toEqual([])
  })
})

describe('an entry edited in place (the panel) is a new statement', () => {
  const edit = async (w, person, uri, change) => {
    const before = await w.context.noteContent(as(person), uri)
    expect(before.editable).toBe(true)
    const after = await w.context.updateNote(as(person), uri, { ...change, rev: before.rev })
    await w.facts.idle()
    return after
  }

  it('withdraws what was asked about the old text and, when the new text agrees, makes the entry valid again', async () => {
    const w = world(); const { existing, saved, id } = await w.dispute()
    w.answer = agrees
    const after = await edit(w, writer, saved.uri, { content: '项目的私信接待暂时还用甲工具，和现行口径一致，活动结束后再评估。' })
    expect(after.uri).toBe(saved.uri)
    expect((await w.store.get(id)).status).toBe('withdrawn')
    expect(await w.open()).toEqual([])
    expect([w.status(saved.uri), w.status(existing)]).toEqual(['有效', '有效'])
  })

  it('asks again when the new text still contradicts, under the new address when the title changed, and never holds the save', async () => {
    const w = world(); const { existing, saved, id } = await w.dispute()
    const after = await edit(w, writer, saved.uri, { title: '私信接待工具现状_改', content: '项目的私信接待已经全部换成乙工具，上周就切完了，对外按这个口径说。' })
    expect(after.uri).toBe(`${notes}/${saved.uri.split('/').pop().slice(0, 10)}_私信接待工具现状_改`)
    expect((await w.store.get(id)).status).toBe('withdrawn')
    expect(await w.open()).toMatchObject([{ newUri: after.uri, newTitle: '私信接待工具现状_改', existingUri: existing, newAuthorId: 'u-new' }])
    expect(w.status(after.uri)).toBe('待确认')
    expect((await w.context.myNotes(as(owner))).entries.find(item => item.uri === after.uri).dispute).toMatchObject({ side: 'new' })
    // Nobody waits for this check, so the model gets the time a slow answer takes: the weekly sweep does not read an
    // entry again for four weeks, and counts on a rewritten one having been checked when it was saved.
    expect(w.llm.distill.mock.calls.at(-1)[2]).toEqual({ timeoutMs: 120_000, retries: 0 })
  })

  it('drops what it found about an edit when the entry was edited again, or deleted, before the check came back', async () => {
    const w = world(); const { saved } = await w.dispute()
    const answer = w.llm.distill.getMockImplementation()
    // While the model is asked about the first edit, the text changes once more under it.
    w.llm.distill.mockImplementationOnce(async (...args) => {
      for (const file of [...w.texts.keys()]) if (file.startsWith(`${saved.uri}/`)) w.texts.set(file, '项目的私信接待还在评估换不换工具，暂时没有结论，等月底再定。')
      return answer(...args)
    })
    await edit(w, writer, saved.uri, { content: '项目的私信接待已经全部换成乙工具，上周就切完了，对外按这个口径说。' })
    // The conflict about the text before the edit was withdrawn; nothing was opened about a text that is gone.
    expect(await w.open()).toEqual([])
  })

  it('keeps a conflict with the earlier statement when that one is renamed: it follows to the new address', async () => {
    const w = world({ answer: agrees })
    const first = await w.context.import(as(earlier), { title: '私信接待口径', content: '私信暂时还用甲工具接待，活动结束后再评估。', type: '决策', author: '旧作者' })
    w.hits.push({ uri: `${first.uri}/${first.uri.split('/').pop()}.md`, score: 0.9, abstract: '私信暂时还用甲工具接待' })
    w.answer = conflict()
    const saved = await w.context.import(as(writer), { ...entry, confirmConflicts: true })
    expect(saved.conflicts[0].existing.uri).toBe(first.uri)
    const renamed = await edit(w, earlier, first.uri, { title: '私信接待口径_十一月', content: '私信暂时还用甲工具接待，活动结束后再评估。补一句：以运营排班为准。' })
    expect(renamed.uri).not.toBe(first.uri)
    expect(await w.open()).toMatchObject([{ id: saved.conflicts[0].id, newUri: saved.uri, existingUri: renamed.uri, existingTitle: '私信接待口径_十一月' }])
    await w.facts.answer(as(owner), saved.conflicts[0].id, { pick: 'new' })
    expect([w.status(saved.uri), w.status(renamed.uri)]).toEqual(['有效', '有效'])
  })

  it('only records what it finds while the switch says record, and does nothing when it is off', async () => {
    const recording = world({ mode: 'record', answer: agrees })
    await recording.seed()
    const saved = await recording.context.import(as(writer), entry)
    await recording.facts.idle()
    recording.answer = conflict()
    await edit(recording, writer, saved.uri, { content: '项目的私信接待已经全部换成乙工具，上周就切完了，对外按这个口径说。' })
    expect(recording.status(saved.uri)).toBe('有效')
    expect(await recording.store.listFor({ ownerProjectIds: [project.id], status: 'shadow' })).toMatchObject([{ newUri: saved.uri }])
    const off = world({ mode: 'off' }); await off.seed()
    const plain = await off.context.import(as(writer), entry)
    await edit(off, writer, plain.uri, { content: '项目的私信接待已经全部换成乙工具，上周就切完了，对外按这个口径说。' })
    expect(off.llm.distill).not.toHaveBeenCalled()
  })
})

describe('who may see and answer a conflict', () => {
  it('is a 404 for anyone who is not a side of it or the owner, and from another project', async () => {
    const w = world(); const { id } = await w.dispute()
    for (const person of [bystander, { ...bystander, role: 'viewer' }]) {
      await expect(w.facts.get(as(person), id)).rejects.toMatchObject({ statusCode: 404 })
      await expect(w.facts.answer(as(person), id, { pick: 'new' })).rejects.toMatchObject({ statusCode: 404 })
    }
    await expect(w.facts.get({ project, config: {}, principal: { kind: 'system', name: '示例投放', role: 'owner' } }, id)).rejects.toMatchObject({ statusCode: 404 })
    await expect(w.facts.get(as(owner, { ...project, id: 'p2' }), id)).rejects.toMatchObject({ statusCode: 404 })
    await expect(w.facts.answer(as(writer, { ...project, id: 'p2' }), id, { pick: 'existing' })).rejects.toMatchObject({ statusCode: 404 })
    await expect(w.facts.get(as(owner), 'no-such-id')).rejects.toMatchObject({ statusCode: 404 })
    expect((await w.facts.get(as(owner), id)).conflict).toMatchObject({ id, mine: 'owner' })
    expect(await w.open()).toHaveLength(1)
  })

  it('lets a side that only reads the project answer, but not write a correction', async () => {
    const reader = { id: 'u-reader', name: '只读同事', role: 'viewer' }
    const w = world(); const { id } = await w.dispute({ by: 'u-reader', tags: ['type=决策', '来源人=只读同事', '状态=有效'] })
    expect((await w.facts.get(as(reader), id)).conflict.mine).toBe('existing')
    expect(zhRefusal(await w.facts.answer(as(reader), id, { pick: 'other', statement: '第三种说法' }).catch(error => error)))
      .toEqual({ statusCode: 403, code: 'FACT_CONFLICT_FORBIDDEN', message: '只读身份不能写新条目，请选其中一条，或找项目负责人' })
    expect((await w.facts.answer(as(reader), id, { pick: 'not_conflict', note: '说的不是一回事', fromAgent: 'claude' })).conflict).toMatchObject({ status: 'resolved',
      answers: [{ by: { id: 'u-reader', name: '只读同事' }, pick: 'not_conflict', note: '说的不是一回事', fromAgent: 'claude' }] })
  })

  it('shows a shadow conflict to the owner alone, and lets nobody answer it', async () => {
    const w = world({ mode: 'record' }); await w.seed()
    await w.context.import(as(writer), entry)
    await w.facts.idle()
    const [shadow] = await w.store.listFor({ ownerProjectIds: [project.id], status: 'shadow' })
    await expect(w.facts.get(as(writer), shadow.id)).rejects.toMatchObject({ statusCode: 404 })
    await expect(w.facts.answer(as(writer), shadow.id, { pick: 'existing' })).rejects.toMatchObject({ statusCode: 404 })
    expect((await w.facts.get(as(owner), shadow.id)).conflict.status).toBe('shadow')
    await expect(w.facts.answer(as(owner), shadow.id, { pick: 'new' })).rejects.toMatchObject({ statusCode: 409, code: 'FACT_CONFLICT_CLOSED' })
    expect((await w.facts.list(as(writer), { status: 'shadow' })).conflicts).toEqual([])
    expect((await w.facts.list(as(owner), { status: 'shadow' })).conflicts).toHaveLength(1)
    expect((await w.facts.list(as(owner), { status: 'all' })).conflicts).toEqual([])
  })

  it('answers a closed conflict with FACT_CONFLICT_CLOSED', async () => {
    const w = world(); const { id } = await w.dispute()
    await w.facts.answer(as(owner), id, { pick: 'existing' })
    await expect(w.facts.answer(as(earlier), id, { pick: 'new' })).rejects.toMatchObject({ statusCode: 409, code: 'FACT_CONFLICT_CLOSED' })
  })

  it.each([
    [{ pick: 'maybe' }, 'pick 必须是 new、existing、other 或 not_conflict'],
    [{ pick: 'other' }, 'pick=other 必须提供 statement'],
    [{ pick: 'other', statement: '  ' }, 'pick=other 必须提供 statement'],
    [{ pick: 'not_conflict' }, '不算冲突时请在 note 里说明原因'],
    [{ pick: 'new', note: '说'.repeat(1001) }, 'note 必须是最多 1000 字的字符串'],
    [{ pick: 'other', statement: '说'.repeat(501) }, 'statement 必须是最多 500 字的字符串'],
    [{ pick: 'new', fromAgent: 7 }, 'fromAgent 必须是最多 32 字的字符串'],
  ])('refuses the answer %j', async (input, message) => {
    const w = world(); const { id } = await w.dispute()
    expect(zhRefusal(await w.facts.answer(as(owner), id, input).catch(error => error))).toEqual({ statusCode: 400, code: 'FACT_CONFLICT_INVALID', message })
    expect((await w.store.get(id)).status).toBe('open')
  })
})

describe('the list of conflicts', () => {
  const made = (projectId, extra = {}) => ({ projectId, newUri: `viking://resources/x/${projectId}/2026-11-19_新`, existingUri: `viking://resources/x/${projectId}/2026-11-10_旧`, object: 'o', question: `${projectId} 的问题`, newAuthorId: 'u-a', existingAuthorId: 'u-b', ...extra })
  const spaces = [{ project: { id: 'p1', name: '项目甲' }, role: 'member' }, { project: { id: 'p2', name: '项目乙' }, role: 'owner' }, { project: { id: 'p3', name: '项目丙' }, role: 'member' }]

  it('holds what waits for me and what is open in the projects I own, across projects', async () => {
    const w = world(); w.projects = spaces
    await w.store.create(made('p1', { newAuthorId: 'u-new' }))
    await w.store.create(made('p2'))
    await w.store.create(made('p3'))
    await w.store.create(made('p4', { existingAuthorId: 'u-new' }))
    const { available, mode, conflicts } = await w.facts.list(as(writer))
    expect({ available, mode }).toEqual({ available: true, mode: 'on' })
    expect(conflicts.map(c => [c.project, c.mine])).toEqual([[{ id: 'p1', name: '项目甲' }, 'new'], [{ id: 'p2', name: '项目乙' }, 'owner'], [{ id: 'p4', name: 'p4' }, 'existing']])
    expect((await w.facts.list(as(writer), { here: true })).conflicts.map(c => c.project.id)).toEqual(['p1'])
  })

  it('leaves the settled and the withdrawn out unless asked for all, and never mixes in the shadows', async () => {
    const w = world(); w.projects = spaces
    const settled = await w.store.create(made('p1', { newAuthorId: 'u-new', object: 'a' }))
    await w.store.answer(settled.id, { userId: 'u-new', userName: '新作者', pick: 'existing' })
    await w.store.create(made('p1', { newAuthorId: 'u-new', object: 'b', newUri: 'viking://resources/x/p1/2026-11-19_撤' }))
    await w.store.withdraw('p1', 'viking://resources/x/p1/2026-11-19_撤')
    await w.store.create(made('p2', { status: 'shadow' }))
    expect((await w.facts.list(as(writer))).conflicts).toEqual([])
    expect((await w.facts.list(as(writer), { status: 'all' })).conflicts.map(c => c.status)).toEqual(['resolved', 'withdrawn'])
  })

  it('refuses a status it does not know, and gives a system an empty list', async () => {
    const w = world()
    expect(zhRefusal(await w.facts.list(as(writer), { status: 'closed' }).catch(error => error))).toEqual({ statusCode: 400, code: 'FACT_CONFLICT_INVALID', message: 'status 必须是 open、all 或 shadow' })
    expect(await w.facts.list({ project, config: {}, principal: { kind: 'system', name: '示例投放' } })).toEqual({ available: true, mode: 'on', conflicts: [] })
  })
})

describe('replaying a legacy conflict', () => {
  it('restores the earlier entry and keeps the losing quote marked in search', async () => {
    const w = world()
    const { existing, id } = await w.dispute()
    const { conflict: settled } = await w.facts.answer(as(owner), id, { pick: 'new' })
    await w.context.setNoteStatus(as(owner), existing, '已过期')

    expect(await w.facts.reapply(as(owner), id)).toEqual({ id, restored: [{ uri: existing, from: '已过期', to: '有效' }] })
    expect(w.status(existing)).toBe('有效')
    const found = await w.context.search(as(bystander), { query: '私信接待口径', company: false })
    expect(found.resources).toMatchObject([{ superseded: [{ id, quote: '暂时还用甲工具', at: settled.resolution.at }] }])
  })

  it('returns 404 to a non-owner who can see the conflict', async () => {
    const w = world()
    const { id } = await w.dispute()
    await w.facts.answer(as(owner), id, { pick: 'new' })
    expect((await w.facts.get(as(writer), id)).conflict.id).toBe(id)
    await expect(w.facts.reapply(as(writer), id)).rejects.toMatchObject({ statusCode: 404 })
  })

  it('returns 409 for an open conflict', async () => {
    const w = world()
    const { id } = await w.dispute()
    await expect(w.facts.reapply(as(owner), id)).rejects.toMatchObject({ statusCode: 409 })
  })

  it('restores both sides of an other resolution once and leaves later status changes alone', async () => {
    const w = world()
    const { existing, saved, id } = await w.dispute()
    await w.facts.answer(as(owner), id, { pick: 'other', statement: '私信由人工接待。' })
    await w.context.setNoteStatus(as(owner), existing, '已过期')
    await w.context.setNoteStatus(as(owner), saved.uri, '已过期')

    expect(await w.facts.reapply(as(owner), id)).toEqual({ id, restored: [
      { uri: existing, from: '已过期', to: '有效' },
      { uri: saved.uri, from: '已过期', to: '待确认' },
    ] })
    w.viking.mockClear()
    expect(await w.facts.reapply(as(owner), id)).toEqual({ id, restored: [] })
    expect(w.status(existing)).toBe('有效')
    expect(w.status(saved.uri)).toBe('待确认')
    expect(w.viking.mock.calls.map(([, action]) => action)).toEqual(['attrs', 'attrs'])

    await w.context.setNoteStatus(as(owner), existing, '有冲突')
    w.tags.delete(saved.uri)
    expect(await w.facts.reapply(as(owner), id)).toEqual({ id, restored: [] })
    expect(w.status(existing)).toBe('有冲突')
  })
})

describe('entries in an open conflict are marked where they are listed', () => {
  it('marks both sides in search results and in the list of entries, until it is settled', async () => {
    const w = world(); const { existing, saved, id } = await w.dispute()
    w.hits.push({ uri: `${saved.uri}/${encodeURIComponent('正文')}.md`, score: 0.95, abstract: '新条目' })
    const found = await w.context.search(as(bystander), { query: '私信用什么工具', company: false })
    expect(found.resources.map(item => item.dispute)).toEqual([
      { id, question: '私信现在用甲工具还是乙工具？', side: 'new' }, { id, question: '私信现在用甲工具还是乙工具？', side: 'existing' }])
    const mine = await w.context.myNotes(as(owner))
    expect(Object.fromEntries(mine.entries.map(item => [item.uri, item.dispute?.side]))).toEqual({ [saved.uri]: 'new', [existing]: 'existing' })
    await w.facts.answer(as(owner), id, { pick: 'not_conflict', note: '说的不是一回事' })
    expect((await w.context.search(as(bystander), { query: '私信用什么工具', company: false })).resources.every(item => !item.dispute && !item.superseded)).toBe(true)
  })

  it('still finds an earlier entry with three decisions and marks only the quote that lost', async () => {
    const w = world()
    const { existing, saved, id } = await w.dispute({ text: '私信暂时还用甲工具接待。评论区由运营值班。上线先切主账号。' })
    const { conflict: settled } = await w.facts.answer(as(owner), id, { pick: 'new' })
    expect(w.status(existing)).toBe('有效')
    const found = await w.context.search(as(bystander), { query: '私信接待口径', company: false })
    expect(found.resources).toMatchObject([{ uri: `${existing}/2026-11-10_私信接待口径.md`, superseded: [{
      id, quote: '暂时还用甲工具', by: { uri: saved.uri, title: entry.title }, at: settled.resolution.at,
    }] }])
    expect(found.resources[0].dispute).toBeUndefined()
  })

  it('keeps the new entry unconfirmed and marks its losing quote in search and my notes', async () => {
    const w = world()
    w.indexNew = true
    const { existing, saved, id } = await w.dispute()
    const { conflict: settled } = await w.facts.answer(as(owner), id, { pick: 'existing' })
    expect(w.status(saved.uri)).toBe('待确认')
    const superseded = [{ id, quote: '已经全部换成乙工具', by: { uri: existing, title: '私信接待口径' }, at: settled.resolution.at }]
    const found = await w.context.search(as(writer), { query: entry.title, company: false })
    expect(found.resources.find(item => item.uri.startsWith(saved.uri))?.superseded).toEqual(superseded)
    const mine = await w.context.myNotes(as(writer))
    expect(mine.entries.find(item => item.uri === saved.uri)?.superseded).toEqual(superseded)
  })

  it('marks nothing while only recording, and lists entries without marks when the conflicts cannot be read', async () => {
    const recording = world({ mode: 'record' }); await recording.seed()
    await recording.context.import(as(writer), entry)
    await recording.facts.idle()
    expect(await recording.store.listFor({ ownerProjectIds: [project.id], status: 'shadow' })).toHaveLength(1)
    expect((await recording.context.search(as(owner), { query: '私信', company: false })).resources.every(item => !item.dispute)).toBe(true)
    const w = world(); await w.dispute()
    w.store.listOpen = async () => { throw new Error('数据库连不上') }
    expect((await w.context.myNotes(as(owner))).entries.map(item => item.dispute)).toEqual([undefined, undefined])
  })
})

describe('what a client is told', () => {
  it('adds the mode to the capabilities and loses none of what was there', async () => {
    const w = world(), plain = createProjectContext({ viking: w.viking, addMarkdown: w.addMarkdown, imports: w.imports })
    const before = await plain.capabilities(as(writer)), after = await w.context.capabilities(as(writer))
    expect(Object.keys(before).length).toBeGreaterThan(0)
    expect(after).toEqual({ ...before, factCheck: { mode: 'on' } })
    expect((await world({ mode: 'record' }).context.capabilities(as(writer))).factCheck).toEqual({ mode: 'record' })
  })
})

describe('说法已经变了：不问人，直接标出哪句被取代', () => {
  const candidates = [{ no: 1, uri: 'viking://old', excerpt: '北山私信还没切回甲工具，每天 0 进线。' }]
  const claim = replaced => ({ claims: [{ object: '北山接待', verdict: 'update', replaced }] })
  it('两边的原话都真的在文里才算数，模型编的一句也不认', () => {
    const body = '> 北山 11-23 已经切回甲工具了'
    expect(replacedPointsOf(claim({ existing_no: 1, existing_quote: '北山私信还没切回甲工具', new_quote: '北山 11-23 已经切回甲工具了' }), candidates, body)).toHaveLength(1)
    expect(replacedPointsOf(claim({ existing_no: 1, existing_quote: '北山私信暂停接待', new_quote: '北山 11-23 已经切回甲工具了' }), candidates, body)).toEqual([])
    expect(replacedPointsOf(claim({ existing_no: 1, existing_quote: '北山私信还没切回甲工具', new_quote: '北山已经恢复接待了' }), candidates, body)).toEqual([])
    expect(replacedPointsOf({ claims: [{ verdict: 'conflict', replaced: { existing_no: 1 } }] }, candidates, body)).toEqual([])
  })

  it('forgets what a conflict quoted of an entry taken back, on either side and once decided too', async () => {
    const store = createMemoryFactConflictStore()
    const open = await store.create({ projectId: 'p1', newUri: 'n', existingUri: 'gone', object: 'o', question: 'q', existingQuote: '原话', newQuote: '新话' })
    await store.forget('p1', 'gone')
    const after = await store.get(open.id)
    expect(after).toMatchObject({ status: 'withdrawn', existingQuote: '（这段已由本人撤回）', newQuote: '新话' })
  })

  it('a withdrawn conflict follows a renamed entry too, so taking it back later finds what it quoted', async () => {
    const store = createMemoryFactConflictStore()
    const made = await store.create({ projectId: 'p1', newUri: 'old', existingUri: 'e', object: 'o', question: 'q', newQuote: '原话' })
    await store.withdraw('p1', 'old'); await store.readdress('p1', 'old', 'new'); await store.forget('p1', 'new')
    expect(await store.get(made.id)).toMatchObject({ newUri: 'new', newQuote: '（这段已由本人撤回）' })
  })
})
