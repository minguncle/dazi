import { describe, expect, it, vi } from 'vitest'
import { createHiddenNotes, createRewriteArchive, followAddresses } from '../server/hidden-notes.mjs'
import { hiddenPool } from './hidden-pool.fixture.mjs'

const uri = n => `viking://resources/客户/甲/甲项目/沉淀/经验/2026-11-0${n}_条目${n}`
const record = (n, more = {}) => ({ uri: uri(n), title: `条目${n}`, requestId: `mem-${'0'.repeat(8)}-0000-4000-8000-00000000000${n}`, tags: ['性质=AI加工', '状态=有效'], ...more })
function setup() {
  const pool = hiddenPool(), hidden = createHiddenNotes({ pool }), states = new Map()
  const records = [record(1), record(2, { tags: ['性质=AI加工', '状态=待确认'] }), record(3, { tags: ['性质=AI加工', '状态=已过期'] }), record(4, { requestId: 'say-x' }), record(5, { requestId: 'auto-1', tags: ['性质=原始'] })]
  const setNoteStatus = vi.fn(async (_scope, at, state) => { const before = states.get(at); states.set(at, state); return { before } })
  const archive = createRewriteArchive({ hidden, setNoteStatus, projects: async () => [{ id: 'p1', name: '甲项目', client: '甲' }, { id: 'me', name: '我的', client: '个人空间' }], imports: { results: async () => records }, scopeFor: async id => ({ project: { id } }), log: () => {} })
  return { hidden, archive, states, setNoteStatus, pool }
}

describe('archiving what the model once rewrote', () => {
  it('picks only rewrites still in force, in projects and not in personal spaces', async () => {
    expect(await setup().archive.plan()).toMatchObject({ total: 2, byProject: { 甲项目: 2 } })
  })
  it('refuses when the number is not the one that was agreed', async () => {
    await expect(setup().archive.apply({ batch: 'old-1', expected: 900 })).rejects.toThrow('expected')
  })
  it('is out of sight at once, by the entry and by any file in it, and everything comes back as it was', async () => {
    const t = setup()
    await t.archive.apply({ batch: 'old-1', expected: 2 })
    const unseen = await t.hidden.among([uri(1), `${uri(2)}/正文.md`, uri(4)])
    expect([unseen(uri(1)), unseen(`${uri(2)}/正文.md`), unseen(uri(4))]).toEqual([true, true, false])
    expect(await t.archive.tag({ batch: 'old-1' })).toMatchObject({ done: 2, left: 0 })
    expect(await t.archive.restore({ batch: 'old-1' })).toMatchObject({ restored: 2, left: 0 })
    expect([t.states.get(uri(1)), t.states.get(uri(2))]).toEqual(['有效', '待确认'])
    expect(t.pool.rows.size).toBe(0)
  })
  it('keeps hiding what could not be put back yet', async () => {
    const t = setup()
    await t.archive.apply({ batch: 'old-1', expected: 2 }); await t.archive.tag({ batch: 'old-1' })
    t.setNoteStatus.mockRejectedValueOnce(new Error('store away'))
    expect(await t.archive.restore({ batch: 'old-1' })).toMatchObject({ restored: 1, failed: 1, left: 1 })
    expect(t.pool.rows.size).toBe(1)
    expect(await t.archive.restore({ batch: 'old-1' })).toMatchObject({ restored: 1, left: 0 })
  })

  it('brings back the state an entry really had, not the one it was first filed with', async () => {
    const t = setup(), { total } = await t.archive.plan()
    await t.archive.apply({ batch: 'old-9', expected: total })
    const [first] = await t.hidden.list('old-9')
    t.states.set(first.uri, '待确认')
    await t.archive.tag({ batch: 'old-9' })
    await t.archive.restore({ batch: 'old-9' })
    expect(t.states.get(first.uri)).toBe('待确认')
  })

  it('follows what was taken back to its next address, frees the old one, and leaves an archive alone', async () => {
    const { hidden } = setup()
    await hidden.withdraw('x', 'p1'); await hidden.hide([{ projectId: 'p1', uri: uri(1) }], { batch: 'taken-back:x' })
    await hidden.hide([{ projectId: 'p1', uri: uri(3) }], { batch: 'old-1' })
    await hidden.filed('p1', 'say-x', uri(2))
    for (const n of [1, 3]) await hidden.filed('p1', 'say-y', uri(n))
    const unseen = await hidden.among([uri(1), uri(2), uri(3)])
    expect([1, 2, 3].map(n => unseen(uri(n)))).toEqual([false, true, true])
  })

  it('frees nothing on word that comes late', async () => {
    const { hidden } = setup()
    await hidden.withdraw('x', 'p1'); await hidden.filed('p1', 'say-x', uri(1))
    const imports = followAddresses({ settle: async () => {}, complete: async () => {} }, hidden)
    await imports.settle('p1', 'other', 'i1', undefined, uri(1))
    expect((await hidden.among([uri(1)]))(uri(1))).toBe(true)
  })
})
