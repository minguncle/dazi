// @vitest-environment node
import { test, expect, vi } from 'vitest'
import { createTagBackfill } from '../server/tag-backfill.mjs'
import { createRewriteArchive } from '../server/hidden-notes.mjs'
import { projectContextRoot, indexImportRecords, createProjectContext } from '../server/context-api.mjs'
import { createMemoryContextImportStore } from '../server/context-imports.mjs'

const list = [{ id: 'a', name: '测试项目', client: '客户甲' }, { id: 'b', name: '个人名字', client: '个人空间' }]
const at = (p, title) => projectContextRoot(list[p]) + '/沉淀/2026-12-15_' + title

async function world(entries) {
  const imports = createMemoryContextImportStore(), stored = new Map(), saved = new Map(), hooks = {}
  for (const { p = 0, title, requestId, tags, live = tags, ...rest } of entries) {
    const uri = at(p, title)
    await imports.claim(list[p].id, requestId, 'f-' + title)
    await imports.complete(list[p].id, requestId, { uri, title, tags, ...rest })
    stored.set(uri, [...live])
  }
  // A moment between reading and writing, so what is done at the same time really overlaps.
  const pause = () => new Promise(resolve => setTimeout(resolve, 2))
  const viking = async (_, action, { uri, tags }) => {
    if (action === 'attrs') { await pause(); return { attrs: { tags: [...stored.get(uri)] } } }
    expect(action).toBe('set_tags')
    await pause()
    if (await hooks.set?.(uri)) return
    stored.set(uri, [...tags])
  }
  const context = createProjectContext({ viking, imports })
  const journal = { list: async () => [...saved.values()], get: async id => saved.get(id) ?? null, save: async r => void saved.set(r.id, r), remove: async id => void saved.delete(id) }
  const tool = createTagBackfill({ projects: async () => list, imports, journal, viking, inTurn: context.inTurn, scopeFor: async id => ({ project: list.find(p => p.id === id) }) })
  const archive = createRewriteArchive({ projects: async () => list, imports, hidden: { among: async () => () => false, batches: async () => [] } })
  return { imports, stored, saved, hooks, context, tool, archive, tags: (title, p = 0) => stored.get(at(p, title)), listed: async title => indexImportRecords(await imports.results('a')).get(at(0, title)).tags }
}
const scope = { project: list[0], config: {} }

test('plan is read only; apply changes only what it is about, the lists follow, the archive picks up nothing new, and it all goes back', async () => {
  const w = await world([
    { title: '提炼', requestId: 'mem-' + '1'.repeat(8) + '-1111-4111-8111-' + '1'.repeat(12), tags: ['kind=拍板', '状态=有效'] },
    { title: '旧稿', requestId: 'mem-' + '2'.repeat(8) + '-2222-4222-8222-' + '2'.repeat(12), tags: ['性质=AI加工'] },
    { title: '误标', requestId: 'doc-1', tags: ['性质=原始', '状态=有效'], file: { id: 'f1', name: '报告.md' } },
    { title: '逐字稿', requestId: 'doc-2', tags: ['kind=逐字稿'] },
    { title: '花名册', requestId: 'roster-' + 'a'.repeat(32), tags: ['kind=花名册'] },
    { title: '原话', requestId: 'say-1', tags: ['kind=经验'] },
    { p: 1, title: '私密标题', requestId: 'doc-3', tags: ['状态=有效'] },
  ])
  const start = new Map(w.stored), before = await w.archive.plan(), plan = await w.tool.plan()
  expect(before.total).toBe(1)
  expect(plan).toMatchObject({ total: 5, counts: { 补性质: 4, 纠正性质: 1, 归并文档类型: 1 }, 性质改成: { AI加工: 3, 原始: 2 }, unread: 0 })
  expect(JSON.stringify(plan)).not.toMatch(/个人名字|私密标题/)
  await expect(w.tool.apply({ expected: 10 })).rejects.toMatchObject({ statusCode: 409 })
  expect([new Map(w.stored), w.saved.size]).toEqual([start, 0])
  expect(await w.tool.apply({ expected: 5 })).toEqual({ done: 5, passed: 0, failed: 0, left: 0, unread: 0 })
  expect(w.tags('提炼')).toEqual(['状态=有效', 'kind=决策', '性质=AI加工'])
  expect(w.tags('误标')).toEqual(['状态=有效', '性质=AI加工'])
  expect([w.tags('逐字稿').at(-1), w.tags('花名册').at(-1), w.tags('原话')]).toEqual(['性质=原始', '性质=原始', ['kind=经验']])
  expect(await w.listed('误标')).toContain('性质=AI加工')
  expect(await w.listed('提炼')).toContain('kind=决策')
  expect((await w.tool.plan()).total).toBe(0)
  expect(await w.archive.plan()).toEqual(before)

  // Back, except where a new version has taken the place of the entry.
  await w.imports.takeover('a', 'doc-2', await w.imports.claim('a', 'doc-2', 'x'), 'f-new')
  await w.imports.complete('a', 'doc-2', { uri: at(0, '逐字稿'), title: '逐字稿', tags: ['kind=逐字稿'] })
  expect(await w.tool.restore()).toEqual({ restored: 4, skipped: 1, failed: 0, left: 1 })
  expect(w.tags('提炼')).toEqual(['状态=有效', 'kind=拍板'])
  expect(w.tags('误标')).toEqual(['状态=有效', '性质=原始'])
  expect((await w.imports.one('a', 'doc-1')).judged).toBeUndefined()
  expect(w.tags('逐字稿')).toContain('性质=原始')
  // Nothing left behind by going back and forth: the same is proposed again.
  expect((await w.tool.plan()).total).toBe(4)
})

test('what people change at the same moment stays, and is what the nature is judged by', async () => {
  const titles = Array.from({ length: 12 }, (_, i) => '同时改' + i)
  const w = await world([...titles.map((title, i) => ({ title, requestId: 'doc-' + i, tags: ['kind=逐字稿', '状态=有效'] })),
    { title: '空的', requestId: 'doc-empty', tags: ['kind=拍板', '状态=有效'], live: [] }])
  expect(await w.tool.plan()).toMatchObject({ total: 12, skipped: 1 })
  const changes = titles.flatMap(title => [w.context.setNoteKind(scope, at(0, title), '复盘'), w.context.setNoteStatus(scope, at(0, title), '已过期')])
  const result = await w.tool.apply({ expected: 12 })
  await Promise.all(changes)
  expect(result).toMatchObject({ failed: 0, left: 0 })
  for (const title of titles) expect([...w.tags(title)].sort()).toEqual(['kind=复盘', '性质=AI加工', '状态=已过期'].sort())
  expect(w.tags('空的')).toEqual([])
})

test('a write that fails, or that the store only says it made, is counted and done by the next run; the first value stays kept', async () => {
  const w = await world(['一', '二', '三'].map((title, i) => ({ title, requestId: 'doc-' + i, tags: ['性质=原始'], file: { id: 'f' + i, name: title + '.md' } })))
  let troubles = 2
  w.hooks.set = uri => { if (uri === at(0, '一') && troubles-- === 2) throw new Error('存储忙'); return uri === at(0, '二') && troubles-- > 0 }
  const first = await w.tool.apply({ expected: 3 })
  expect(first).toMatchObject({ done: 1, failed: 2, left: 2 })
  w.hooks.set = null
  expect(await w.tool.apply({ expected: 2 })).toEqual({ done: 2, passed: 0, failed: 0, left: 0, unread: 0 })
  for (const title of ['一', '二', '三']) expect(w.tags(title)).toEqual(['性质=AI加工'])
  expect(await w.tool.restore()).toMatchObject({ restored: 3, failed: 0 })
  for (const title of ['一', '二', '三']) expect([w.tags(title), (await w.imports.one('a', 'doc-' + '一二三'.indexOf(title))).judged]).toEqual([['性质=原始'], undefined])
})

test('another entry put at the address is neither filled in by the old record nor put back by it; a batch going back is not used up by those', async () => {
  const w = await world([
    { title: '换了', requestId: 'doc-1', tags: ['性质=原始'], file: { id: 'f1', name: '旧.md' } },
    { title: '还在', requestId: 'doc-2', tags: ['性质=原始'], file: { id: 'f2', name: '旧.md' } },
  ])
  const replace = async (requestId, tags) => {
    await new Promise(resolve => setTimeout(resolve, 2))
    await w.imports.claim('a', requestId, 'f-' + requestId)
    await w.imports.complete('a', requestId, { uri: at(0, '换了'), title: '换了', tags, file: { id: requestId, name: '新.pdf' } })
    w.stored.set(at(0, '换了'), [...tags])
  }
  // Between the list and its turn.
  const { imports } = w, one = imports.latestAt
  let swapped = false
  imports.latestAt = async function (project, uris) { if (!swapped && uris.includes(at(0, '换了'))) { swapped = true; await replace('doc-new-1', ['性质=原始']) } return one.call(this, project, uris) }
  expect(await w.tool.apply({ expected: 2 })).toMatchObject({ done: 1, passed: 1, failed: 0 })
  expect([w.tags('换了'), w.tags('还在')]).toEqual([['性质=原始'], ['性质=AI加工']])
  // And after it was filled in.
  await replace('doc-new-2', ['状态=有效'])
  w.stored.get(at(0, '换了')).length = 0; w.stored.get(at(0, '换了')).push('状态=有效')
  expect(await w.tool.apply({ expected: 1 })).toMatchObject({ done: 1 })
  expect(w.tags('换了')).toEqual(['状态=有效', '性质=原始'])
  await replace('doc-new-3', ['状态=有效', '性质=原始'])
  w.saved.set('0', [...w.saved.values()].find(row => row.uri === at(0, '换了')))
  expect(await w.tool.restore({ limit: 1 })).toMatchObject({ restored: 1 })
  expect([w.tags('换了'), w.tags('还在')]).toEqual([['状态=有效', '性质=原始'], ['性质=原始']])
})

test('going back after a write that stopped half-way undoes what had reached only the records', async () => {
  const w = await world([{ title: '一半', requestId: 'doc-1', tags: ['kind=拍板', '性质=原始'], file: { id: 'f1', name: '稿.md' } }])
  w.hooks.set = () => { throw new Error('存储忙') }
  expect(await w.tool.apply({ expected: 1 })).toMatchObject({ failed: 1 })
  expect(await w.listed('一半')).toEqual(expect.arrayContaining(['kind=决策', '性质=AI加工']))
  expect(await w.tool.restore()).toMatchObject({ restored: 1, left: 0 })
  expect(await w.listed('一半')).toEqual(expect.arrayContaining(['kind=拍板', '性质=原始']))
  expect(w.tags('一半')).toEqual(['kind=拍板', '性质=原始'])
})

test('an entry whose records name no kind gets none from going there and back', async () => {
  const w = await world([{ title: '无', requestId: 'doc-1', tags: ['性质=原始'], live: ['kind=拍板', '性质=原始'] }])
  expect(await w.tool.apply({ expected: 1 })).toMatchObject({ done: 1 })
  expect(w.tags('无')).toEqual(['性质=原始', 'kind=决策'])
  await w.tool.restore()
  expect([w.tags('无'), await w.listed('无')]).toEqual([['性质=原始', 'kind=拍板'], ['性质=原始']])
})

test('it runs in the background, one at a time, and says how far it is', async () => {
  const w = await world([{ title: '一', requestId: 'doc-1', tags: ['状态=有效'] }])
  expect(w.tool.status()).toEqual({ running: false })
  expect(w.tool.start('plan')).toMatchObject({ action: 'plan', running: true })
  expect(() => w.tool.start('apply', { expected: 1 })).toThrow('The previous job is still running.')
  await vi.waitFor(() => expect(w.tool.status()).toMatchObject({ running: false, result: { total: 1 } }))
  w.tool.start('apply', { expected: 9 })
  await vi.waitFor(() => expect(w.tool.status()).toMatchObject({ running: false, error: expect.stringContaining('Check the plan again') }))
  w.tool.start('apply', { expected: 1 })
  await vi.waitFor(() => expect(w.tool.status()).toMatchObject({ running: false, progress: { done: 1 }, result: { done: 1, left: 0 } }))
})
