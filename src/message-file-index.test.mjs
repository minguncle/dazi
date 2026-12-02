// @vitest-environment node
import { expect, test, vi } from 'vitest'
import { createGroupMembers, createGroupMessageFileSource, createMemoryMessageFileIndexStore, createMessageFileIndexer, createMessageFileSources, messageFileIndexMode, parseIsolated, MESSAGE_FILE_LEASE_MS } from '../server/message-file-index.mjs'
import { errorMessage } from '../server/i18n/index.mjs'

const id = n => String(n).padStart(32, '0')
const lin = { id: 'u-lin', name: '王小明' }, li = { id: 'u-li', name: '李小安' }, zhao = { id: 'u-zhao', name: '赵六' }
const HOUR = 60 * 60_000

// Messages as their table would give them, a page at a time: after a time and an id, in the order of both.
const paged = messages => vi.fn(async (since, after, limit) => {
  const from = new Date(since).getTime()
  const rows = messages.map((m, n) => ({ ...m, id: m.id ?? `m-${String(n).padStart(6, '0')}` })).sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
    .filter(m => m.at.getTime() > from || (m.at.getTime() === from && m.id > after)).slice(0, limit)
  return { rows: rows.length, last: rows.length ? { at: rows.at(-1).at, id: rows.at(-1).id } : null, items: rows.filter(m => m.files.length) }
})

// A sender's space, a list of messages to read from, and fakes for everything the indexer reaches out to. Senders
// read Chinese unless a test says otherwise: what is filed, and what the row notes, are in the sender's language.
function setup({ files = {}, messages = [], mode = 'on', parse, importText, share, exists, store, clock = { at: Date.parse('2026-11-23T08:00:00Z') }, locale = 'zh-CN', ...options } = {}) {
  store ??= createMemoryMessageFileIndexStore({ now: () => clock.at })
  const metas = new Map(Object.entries(files).map(([fileId, meta]) => [fileId, { id: fileId, size: 2048, storage: 'db', ...meta }]))
  const source = { name: 'sent', since: paged(messages) }
  parse ??= vi.fn(async name => `${name} 的正文`)
  importText ??= vi.fn(async (scope, input) => ({ uri: `${scope.root}/沉淀/2026-11-23_${input.title}` }))
  share ??= vi.fn(async () => ({}))
  const indexer = createMessageFileIndexer({ store, sources: [source], files: { meta: async fileId => metas.get(fileId) ?? null }, readFile: async meta => Buffer.from(`bytes of ${meta.name}`),
    spaceOf: async userId => userId === 'u-nobody' ? null : { root: `viking://resources/客户/个人空间/${userId}`, owner: userId }, importText, share, parse, ...(exists ? { exists } : {}),
    identity: { getUser: async userId => ({ id: userId, ...(locale ? { locale } : {}) }) },
    mode: async () => mode, now: () => clock.at, log: () => {}, ...options })
  return { indexer, store, parse, importText, share, source, metas, messages, clock }
}
const sent = (fileId, people, { at = '2026-11-23T07:00:00Z', note = '这是上周的投放复盘', sender = lin } = {}) => ({ at: new Date(at), sender, people, note, files: [fileId] })

test('a document sent with a message is filed in the sender\'s own space and shared with the one who got it', async () => {
  const { indexer, store, parse, importText, share } = setup({ files: { [id(1)]: { name: '投放复盘.pdf' } }, messages: [sent(id(1), [li])] })
  const done = await indexer.tick()
  expect(done).toMatchObject({ fileId: id(1), state: 'done', uri: 'viking://resources/客户/个人空间/u-lin/沉淀/2026-11-23_投放复盘', shared: ['u-li'] })
  // What the conversion says of its own is in the sender's language too.
  expect(parse).toHaveBeenCalledWith('投放复盘.pdf', expect.any(Buffer), { locale: 'zh-CN' })
  const [scope, input] = importText.mock.calls[0]
  expect(scope.owner).toBe('u-lin')
  expect(input).toMatchObject({ title: '投放复盘', type: '原料', kind: '消息附件', author: '王小明', requestId: `msgfile-${id(1)}` })
  expect(input.content).toContain('投放复盘.pdf 的正文')
  expect(input.content).toContain('消息附件：投放复盘.pdf')
  expect(input.content).toContain('发给 李小安')
  expect(input.content).toContain('原件在那条消息里下载')
  expect(share).toHaveBeenCalledWith(scope, done.uri, { id: 'u-li', name: '李小安' })
  expect(store.rows.get(id(1))).toMatchObject({ state: 'done', error: null, claim: null })
  // Nothing is left to do: the next rounds read the same message again and find no file to deal with.
  expect(await indexer.tick()).toBeNull()
  expect(await indexer.tick()).toBeNull()
  expect(importText).toHaveBeenCalledTimes(1)
  expect(share).toHaveBeenCalledTimes(1)
})

test('a picture or a recording has no text: it is filed by what the message said about it, without being parsed', async () => {
  const { indexer, parse, importText } = setup({ files: { [id(2)]: { name: '门店照片.jpg' } }, messages: [sent(id(2), [li], { note: '南山店周末的排队情况' })] })
  expect(await indexer.tick()).toMatchObject({ state: 'done' })
  expect(parse).not.toHaveBeenCalled()
  const content = importText.mock.calls[0][1].content
  expect(content).toContain('南山店周末的排队情况')
  expect(content).toContain('图片和音视频没有文字')
})

test('what cannot be filed is left alone, and why is said on its row', async () => {
  const { indexer, store, importText } = setup({ files: { [id(3)]: { name: '素材包.zip' }, [id(5)]: { name: '交接.md' } },
    messages: [sent(id(3), [li], { at: '2026-11-23T07:00:00Z' }), sent(id(4), [li], { at: '2026-11-23T07:01:00Z' }), sent(id(5), [li], { at: '2026-11-23T07:02:00Z', sender: { id: 'u-nobody', name: '离职同事' } })] })
  // No text can be made of an archive; the original of the second is gone; the sender of the third has no space of their own.
  // The most recent message's file comes first.
  expect(await indexer.tick()).toMatchObject({ fileId: id(5), state: 'skipped', error: '发件人没有个人空间' })
  expect(await indexer.tick()).toMatchObject({ fileId: id(4), state: 'skipped', error: '原件已经不在了' })
  expect(await indexer.tick()).toMatchObject({ fileId: id(3), state: 'unsupported', error: '这种文件转不出文字' })
  expect(importText).not.toHaveBeenCalled()
  expect([...store.rows.values()].map(row => row.state)).toEqual(['unsupported', 'skipped', 'skipped'])
})

test('one file sent to several people is filed once and shared with each; someone added later only gets the share', async () => {
  const { indexer, importText, share, messages, clock } = setup({ files: { [id(6)]: { name: '报价说明.docx' } }, messages: [sent(id(6), [li]), sent(id(6), [zhao])] })
  expect(await indexer.tick()).toMatchObject({ state: 'done', shared: ['u-li', 'u-zhao'] })
  expect(importText).toHaveBeenCalledTimes(1)
  expect(share).toHaveBeenCalledTimes(2)
  // Sent again a day later to a third person, and once more to the first.
  clock.at += 24 * HOUR
  const chen = { id: 'u-chen', name: '陈小川' }
  messages.push(sent(id(6), [chen, li], { at: new Date(clock.at - HOUR) }))
  expect(await indexer.tick()).toMatchObject({ state: 'done', shared: ['u-li', 'u-zhao', 'u-chen'] })
  expect(importText).toHaveBeenCalledTimes(1)
  expect(share).toHaveBeenCalledTimes(3)
  expect(share.mock.calls.at(-1)[2]).toEqual(chen)
})

test('a file sent to oneself, or with nobody to share it with, is filed and shared with no one', async () => {
  const { indexer, share } = setup({ files: { [id(7)]: { name: '备忘.md' } }, messages: [sent(id(7), [])] })
  expect(await indexer.tick()).toMatchObject({ state: 'done', shared: [] })
  expect(share).not.toHaveBeenCalled()
})

test('a document that is too big, comes out empty, or that the parser gives up on is still filed, by its name and the note', async () => {
  const gaveUp = Object.assign(new Error('转文字超过 180 秒'), { permanent: true })
  for (const [what, file, parse, says] of [
    ['too big', { name: '全年数据.xlsx', size: 30 * 1024 * 1024 }, vi.fn(), '文件超过 20 MB'],
    ['empty', { name: '扫描件.pdf' }, vi.fn(async () => '   '), '没有解析出文字'],
    ['given up', { name: '超大网页.html' }, vi.fn(async () => { throw gaveUp }), '没有解析正文（转文字超过 180 秒）'],
  ]) {
    const { indexer, importText } = setup({ files: { [id(8)]: file }, messages: [sent(id(8), [li], { note: '先看第三页' })], parse })
    expect(await indexer.tick(), what).toMatchObject({ state: 'done' })
    const content = importText.mock.calls[0][1].content
    expect(content, what).toContain(says)
    expect(content, what).toContain('先看第三页')
    if (what === 'too big') expect(parse).not.toHaveBeenCalled()
  }
})

test('filing that fails is tried again later, a little longer apart each time, and given up after the last try; sent again later, it starts over', async () => {
  const importText = vi.fn(async () => { throw new Error('搭伙存储暂时没响应') })
  const { indexer, store, messages, clock } = setup({ files: { [id(9)]: { name: '周报.md' } }, messages: [sent(id(9), [li])], importText, maxTries: 3 })
  expect(await indexer.tick()).toMatchObject({ state: 'pending', tries: 1, error: '搭伙存储暂时没响应' })
  // Not due yet: nothing is tried again within the next minute.
  clock.at += 60_000
  expect(await indexer.tick()).toBeNull()
  clock.at += 2 * 60_000
  expect(await indexer.tick()).toMatchObject({ tries: 2 })
  clock.at += 5 * 60_000
  expect(await indexer.tick()).toMatchObject({ tries: 3, state: 'failed' })
  // Reading the same message again does not start it over, however long after.
  clock.at += 24 * HOUR
  expect(await indexer.tick()).toBeNull()
  expect(importText).toHaveBeenCalledTimes(3)
  // The same file in a later message does: the store is back by then.
  importText.mockImplementation(async (scope, input) => ({ uri: `${scope.root}/沉淀/${input.title}` }))
  messages.push(sent(id(9), [li], { at: new Date(clock.at - HOUR) }))
  expect(await indexer.tick()).toMatchObject({ state: 'done', shared: ['u-li'] })
  expect(store.rows.get(id(9))).toMatchObject({ tries: 0, error: null })
})

test('when sharing fails the text is not filed a second time: the next try only shares', async () => {
  const share = vi.fn().mockRejectedValueOnce(new Error('分享暂不可用')).mockResolvedValue({})
  const { indexer, store, importText, clock } = setup({ files: { [id(10)]: { name: '方案.pptx' } }, messages: [sent(id(10), [li, zhao])], share })
  expect(await indexer.tick()).toMatchObject({ tries: 1, error: expect.stringContaining('没分享给 李小安') })
  expect(store.rows.get(id(10))).toMatchObject({ state: 'pending', uri: expect.stringContaining('方案'), shared: ['u-zhao'] })
  clock.at += 3 * 60_000
  expect(await indexer.tick()).toMatchObject({ state: 'done', shared: ['u-zhao', 'u-li'] })
  expect(importText).toHaveBeenCalledTimes(1)
})

test('an entry its owner removed, or that has another address by now, is filed again and shared afresh when the file is sent to someone new', async () => {
  const there = new Set()
  const importText = vi.fn(async (scope, input) => { const uri = `${scope.root}/沉淀/${input.title}${importText.mock.calls.length > 1 ? '_改名后' : ''}`; there.add(uri); return { uri } })
  const exists = vi.fn(async (_scope, uri) => there.has(uri))
  const { indexer, share, messages, clock } = setup({ files: { [id(14)]: { name: '口径.md' } }, messages: [sent(id(14), [li])], importText, exists })
  const first = await indexer.tick()
  expect(first).toMatchObject({ state: 'done', shared: ['u-li'] })
  expect(exists).not.toHaveBeenCalled()
  // The owner deletes the entry; the file then goes to someone else.
  there.delete(first.uri)
  clock.at += HOUR
  messages.push(sent(id(14), [zhao], { at: new Date(clock.at - 60_000) }))
  const again = await indexer.tick()
  expect(exists).toHaveBeenCalledWith(expect.objectContaining({ owner: 'u-lin' }), first.uri)
  expect(importText).toHaveBeenCalledTimes(2)
  expect(again).toMatchObject({ state: 'done', uri: `${first.uri}_改名后`, shared: ['u-li', 'u-zhao'] })
  expect(share.mock.calls.map(call => [call[1], call[2].id])).toEqual([[first.uri, 'u-li'], [again.uri, 'u-li'], [again.uri, 'u-zhao']])
  // While the store cannot say whether the entry is there, nothing is filed or shared; it is tried again later.
  exists.mockRejectedValueOnce(new Error('搭伙存储连不上'))
  clock.at += HOUR
  messages.push(sent(id(14), [{ id: 'u-chen', name: '陈小川' }], { at: new Date(clock.at - 60_000) }))
  expect(await indexer.tick()).toMatchObject({ state: 'pending', tries: 1, error: '搭伙存储连不上' })
  expect(importText).toHaveBeenCalledTimes(2)
})

test('switched off it does nothing; the first look goes back thirty days and later looks start a little before where the last one ended', async () => {
  const off = setup({ files: { [id(11)]: { name: '纪要.md' } }, messages: [sent(id(11), [li])], mode: 'off' })
  expect(await off.indexer.tick()).toBeNull()
  expect(off.source.since).not.toHaveBeenCalled()
  const { indexer, source, clock } = setup({ files: { [id(11)]: { name: '纪要.md' }, [id(12)]: { name: '旧文件.md' } },
    messages: [sent(id(12), [li], { at: '2026-10-01T00:00:00Z' }), sent(id(11), [li], { at: '2026-11-20T03:00:00Z' })] })
  expect(await indexer.tick()).toMatchObject({ fileId: id(11) })
  expect(source.since.mock.calls[0].slice(0, 2)).toEqual([new Date(clock.at - 30 * 24 * HOUR), ''])
  // The file sent before that is never looked at; the next look starts ten seconds before the last message read.
  expect(await indexer.tick()).toBeNull()
  expect(source.since.mock.calls.at(-1)[0].toISOString()).toBe('2026-11-20T02:59:50.000Z')
})

test('more messages in one millisecond than a page holds are all read, page after page by time and id', async () => {
  const at = '2026-11-23T07:30:00.000Z', files = {}, messages = []
  for (let n = 100; n < 107; n += 1) { files[id(n)] = { name: `批量-${n}.md` }; messages.push(sent(id(n), [li], { at })) }
  const { indexer, store, source } = setup({ files, messages, batch: 3 })
  await indexer.scan()
  expect(store.rows.size).toBe(7)
  // Three pages: 3, 3 and the last one. Each starts after the last id of the one before.
  expect(source.since.mock.calls.map(call => call[1])).toEqual(['', 'm-000002', 'm-000005'])
  expect(await store.cursor('sent')).toEqual({ at: new Date(at), id: '' })
  // With fewer pages a round than there are messages, what is left is read in the rounds that follow.
  const slow = setup({ files, messages, batch: 3, maxPages: 1 })
  await slow.indexer.scan()
  expect(slow.store.rows.size).toBe(3)
  // The next look starts before that moment again: this is why a round has to hold more than one moment's messages.
  const roomy = setup({ files, messages, batch: 3, maxPages: 5 })
  await roomy.indexer.scan()
  expect(roomy.store.rows.size).toBe(7)
})

test('a file someone is dealing with is nobody else\'s until it is ended or its time is up, and a late finish changes nothing', async () => {
  const clock = { at: Date.parse('2026-11-23T08:00:00Z') }
  const store = createMemoryMessageFileIndexStore({ now: () => clock.at })
  let release
  const held = new Promise(resolve => { release = resolve })
  const slowImport = vi.fn(async (scope, input) => { await held; return { uri: `${scope.root}/沉淀/${input.title}` } })
  const one = setup({ files: { [id(15)]: { name: '长文档.md' } }, messages: [sent(id(15), [li])], store, clock, importText: slowImport })
  const two = setup({ files: { [id(15)]: { name: '长文档.md' } }, messages: [sent(id(15), [li])], store, clock })
  const first = one.indexer.tick()
  await vi.waitFor(() => expect(slowImport).toHaveBeenCalled())
  // Another instance at the same moment finds nothing to do.
  expect(await two.indexer.tick()).toBeNull()
  expect(two.importText).not.toHaveBeenCalled()
  // Past the time a file may be held, the other instance takes it over and deals with it.
  clock.at += MESSAGE_FILE_LEASE_MS + 60_000
  expect(await two.indexer.tick()).toMatchObject({ state: 'done', shared: ['u-li'] })
  const settled = { ...store.rows.get(id(15)) }
  // The first one comes back at last: what it made of the file is not written over what is there.
  release()
  expect(await first).toBeNull()
  expect(store.rows.get(id(15))).toEqual(settled)
  expect(one.share).not.toHaveBeenCalled()
})

test('someone the file is sent to while it is being dealt with is not left out', async () => {
  const messages = [sent(id(16), [li])]
  let release
  const held = new Promise(resolve => { release = resolve })
  const importText = vi.fn(async (scope, input) => { await held; return { uri: `${scope.root}/沉淀/${input.title}` } })
  const { indexer, store, share } = setup({ files: { [id(16)]: { name: '排期.xlsx' } }, messages, importText })
  const first = indexer.tick()
  await vi.waitFor(() => expect(importText).toHaveBeenCalled())
  await store.want({ fileId: id(16), sender: lin, note: '', sentAt: new Date('2026-11-23T07:30:00Z'), people: [zhao] })
  release()
  // This round shared with the one it knew of; the file is due again for the other.
  expect(await first).toMatchObject({ state: 'done', shared: ['u-li'] })
  expect(store.rows.get(id(16)).state).toBe('pending')
  expect(await indexer.tick()).toMatchObject({ state: 'done', shared: ['u-li', 'u-zhao'] })
  expect(importText).toHaveBeenCalledTimes(1)
  expect(share).toHaveBeenCalledTimes(2)
})

test('a stretch of time holding more messages than a round takes is read on from where the round stopped, not from its start again', async () => {
  const at = '2026-11-23T07:30:00.000Z', files = {}, messages = []
  for (let n = 200; n < 211; n += 1) { files[id(n)] = { name: `同刻-${n}.md` }; messages.push(sent(id(n), [li], { at })) }
  const { indexer, store, source } = setup({ files, messages, batch: 2, maxPages: 2 })
  // Eleven messages in one millisecond, four a round: three rounds read them all, each going on after the last one read.
  for (const expected of [4, 8, 11]) { await indexer.scan(); expect(store.rows.size).toBe(expected) }
  expect((await store.cursor('sent')).id).toBe('')
  expect(source.since.mock.calls.filter((_call, n) => n % 2 === 0).map(call => call[1])).toEqual(['', 'm-000003', 'm-000007'])
  // Having reached the end, the next look goes back ten seconds as usual and finds nothing new.
  const before = source.since.mock.calls.length
  await indexer.scan()
  expect(store.rows.size).toBe(11)
  expect(source.since.mock.calls[before].slice(0, 2)).toEqual([new Date('2026-11-23T07:29:50.000Z'), ''])
})

test('who has been shared with is written down after every person, and an instance that lost the file stops sharing at once', async () => {
  const people = [li, zhao, { id: 'u-chen', name: '陈小川' }]
  const { indexer, store, share } = setup({ files: { [id(17)]: { name: '名单.md' } }, messages: [sent(id(17), people)] })
  const saves = vi.spyOn(store, 'save')
  expect(await indexer.tick()).toMatchObject({ state: 'done', shared: ['u-li', 'u-zhao', 'u-chen'] })
  // Once for the entry's address, then once after each of the three.
  expect(saves.mock.calls.map(call => call[2].shared)).toEqual([[], ['u-li'], ['u-li', 'u-zhao'], ['u-li', 'u-zhao', 'u-chen']])
  expect(share).toHaveBeenCalledTimes(3)
  // Another instance takes the file while the second person is being shared with: the third is left to it.
  const other = setup({ files: { [id(18)]: { name: '名单二.md' } }, messages: [sent(id(18), people)] })
  other.share.mockImplementation(async (_scope, _uri, person) => { if (person.id === 'u-zhao') other.store.rows.get(id(18)).claim = 'someone-else-now' })
  expect(await other.indexer.tick()).toBeNull()
  expect(other.share).toHaveBeenCalledTimes(2)
})

test('someone added while a file was being dealt with is not left out when that round fails for good, and a new person reopens a failed file even in the same millisecond', async () => {
  let release
  const held = new Promise(resolve => { release = resolve })
  const importText = vi.fn(async () => { await held; throw new Error('搭伙存储暂时没响应') })
  const { indexer, store, clock } = setup({ files: { [id(19)]: { name: '清单.md' } }, messages: [sent(id(19), [li])], importText, maxTries: 1 })
  const first = indexer.tick()
  await vi.waitFor(() => expect(importText).toHaveBeenCalled())
  await store.want({ fileId: id(19), sender: lin, note: '', sentAt: new Date('2026-11-23T07:00:00Z'), people: [zhao] })
  release()
  // The round ended as failed, for the people it knew of; with someone new on the row it is due again, tries anew.
  expect(await first).toMatchObject({ state: 'failed', tries: 1 })
  expect(store.rows.get(id(19))).toMatchObject({ state: 'pending', tries: 0 })
  // It fails again and stays failed while the same messages are read again.
  expect(await indexer.tick()).toMatchObject({ state: 'failed' })
  clock.at += HOUR
  expect(await indexer.tick()).toBeNull()
  expect(store.rows.get(id(19)).state).toBe('failed')
  // A message of the very same millisecond to someone else reopens it.
  await store.want({ fileId: id(19), sender: lin, note: '', sentAt: new Date('2026-11-23T07:00:00Z'), people: [{ id: 'u-chen', name: '陈小川' }] })
  expect(store.rows.get(id(19))).toMatchObject({ state: 'pending', tries: 0, error: null })
})

test('a title keeps nothing an entry\'s name may not hold, and a very long text is cut at the limit without breaking a character', async () => {
  const backslash = String.fromCharCode(92), separator = String.fromCharCode(0x2028)
  const { indexer, importText } = setup({ files: { [id(13)]: { name: `a${backslash}b${separator}c 对比.md` } }, messages: [sent(id(13), [li])], parse: async () => '汉'.repeat(700_000) })
  expect(await indexer.tick()).toMatchObject({ state: 'done' })
  const { title, content } = importText.mock.calls[0][1]
  expect(title).toBe('a b c 对比')
  expect(Buffer.byteLength(content, 'utf8')).toBeLessThanOrEqual(2 * 1024 * 1024)
  expect(content).toContain('正文太长，只收了前面一部分')
  expect(content).not.toContain(String.fromCharCode(0xFFFD))
})

test('messages are read from their table: a message\'s files go from sender to recipient, an answer\'s files the other way', async () => {
  const queries = []
  const row = fields => ({ from_id: 'u-lin', from_name: '王小明', to_id: 'u-li', to_name: '李小安', body: '', attachments_json: null, created_at: null, outcome_note: null, outcome_attachments_json: null, outcome_at: null, ...fields })
  const pool = { query: vi.fn(async (sql, args) => {
    queries.push([sql.replace(/\s+/g, ' '), args])
    if (sql.includes('ORDER BY outcome_at')) return [[row({ id: 'm3', outcome_note: '改好了', outcome_at: new Date('2026-11-23T02:00:00Z'),
      outcome_attachments_json: JSON.stringify([{ fileId: id(21), fileName: '改后.docx' }, { uri: 'viking://resources/x', fileId: id(22) }]) })]]
    return [[
      row({ id: 'm1', body: '看一下', created_at: new Date('2026-11-23T01:00:00Z'), attachments_json: JSON.stringify([{ fileId: id(20), fileName: '初稿.docx' }, { uri: 'viking://resources/y' }]) }),
      row({ id: 'm2', to_id: 'u-lin', to_name: '王小明', body: '给自己', created_at: new Date('2026-11-23T01:30:00Z'), attachments_json: JSON.stringify([{ fileId: id(23) }]) }),
      row({ id: 'm4', body: '只有条目', created_at: new Date('2026-11-23T01:40:00Z'), attachments_json: JSON.stringify([{ uri: 'viking://resources/z', fileId: id(24) }]) }),
    ]]
  }) }
  const [sentSource, answered] = createMessageFileSources(pool)
  const since = new Date('2026-11-01T00:00:00Z')
  // Three messages in the page, two of them carrying files of their own; the page ends at the last message whatever it carries.
  expect(await sentSource.since(since, 'm0', 50)).toEqual({ rows: 3, last: { at: new Date('2026-11-23T01:40:00Z'), id: 'm4' }, items: [
    { at: new Date('2026-11-23T01:00:00Z'), sender: lin, people: [li], note: '看一下', files: [id(20)] },
    { at: new Date('2026-11-23T01:30:00Z'), sender: lin, people: [], note: '给自己', files: [id(23)] },
  ] })
  // An answer comes from the one who was asked; what it carries by address is an entry already and is left out.
  expect(await answered.since(since, '', 50)).toEqual({ rows: 1, last: { at: new Date('2026-11-23T02:00:00Z'), id: 'm3' },
    items: [{ at: new Date('2026-11-23T02:00:00Z'), sender: li, people: [lin], note: '改好了', files: [id(21)] }] })
  expect(queries.map(([, args]) => args)).toEqual([[since, since, 'm0', 50], [since, since, '', 50]])
  expect(queries[0][0]).toContain('(created_at > ? OR (created_at = ? AND id > ?)) ORDER BY created_at, id LIMIT ?')
  expect(queries[1][0]).toContain('(outcome_at > ? OR (outcome_at = ? AND id > ?)) ORDER BY outcome_at, id LIMIT ?')
})

test('a file sent in a group is shared with those in the group; a big group, or one that is gone, gets no shares, and a message taken back is not read', async () => {
  const queries = []
  const row = fields => ({ group_id: 'g-small', from_id: 'u-lin', from_name: '王小明', body: '', created_at: new Date('2026-11-23T03:00:00Z'), ...fields })
  const pool = { query: vi.fn(async (sql, args) => { queries.push([sql.replace(/\s+/g, ' '), args]); return [[
    row({ id: 'gm1', body: '周会材料', attachments_json: [{ fileId: id(30), fileName: '周会.pptx' }] }),
    row({ id: 'gm2', body: '只带了条目', attachments_json: JSON.stringify([{ uri: 'viking://resources/x', title: '条目' }]) }),
    row({ id: 'gm3', group_id: 'g-big', body: '全员通知', attachments_json: [{ fileId: id(31) }] }),
    row({ id: 'gm4', group_id: 'g-gone', body: '解散前发的', attachments_json: [{ fileId: id(32) }] }),
    row({ id: 'gm5', body: '第二个文件', attachments_json: [{ fileId: id(33) }], created_at: new Date('2026-11-23T03:00:05Z') }),
  ]] }) }
  const membersOf = vi.fn(async groupId => groupId === 'g-small' ? [lin, li, zhao] : groupId === 'g-big' ? Array.from({ length: 21 }, (_item, n) => ({ id: `u-${n}`, name: `同事${n}` })) : null)
  const source = createGroupMessageFileSource(pool, { membersOf })
  const since = new Date('2026-11-01T00:00:00Z')
  expect(source.name).toBe('group')
  expect(await source.since(since, '', 50)).toEqual({ rows: 5, last: { at: new Date('2026-11-23T03:00:05Z'), id: 'gm5' }, items: [
    // Everyone in the group but the sender.
    { at: new Date('2026-11-23T03:00:00Z'), sender: lin, people: [li, zhao], note: '周会材料', files: [id(30)] },
    // More than twenty people: filed, shared with no one.
    { at: new Date('2026-11-23T03:00:00Z'), sender: lin, people: [], note: '全员通知', files: [id(31)] },
    { at: new Date('2026-11-23T03:00:00Z'), sender: lin, people: [], note: '解散前发的', files: [id(32)] },
    { at: new Date('2026-11-23T03:00:05Z'), sender: lin, people: [li, zhao], note: '第二个文件', files: [id(33)] },
  ] })
  // A group's people are asked for once a page, and not at all for a message that carries no file of its own.
  expect(membersOf.mock.calls.map(call => call[0])).toEqual(['g-small', 'g-big', 'g-gone'])
  expect(queries[0][1]).toEqual([since, since, '', 50])
  expect(queries[0][0]).toContain('recalled_at IS NULL')
  expect(queries[0][0]).toContain('(created_at > ? OR (created_at = ? AND id > ?)) ORDER BY created_at, id LIMIT ?')
  // Exactly as many as the limit are still shared with; one more and nobody is.
  expect((await createGroupMessageFileSource(pool, { membersOf, maxPeople: 3 }).since(since, '', 50)).items[0].people).toEqual([li, zhao])
  // A smaller limit of people can be set.
  expect((await createGroupMessageFileSource(pool, { membersOf, maxPeople: 2 }).since(since, '', 50)).items[0].people).toEqual([])
})

test('what was just sent is dealt with before what is being caught up on', async () => {
  const { indexer } = setup({ files: { [id(40)]: { name: '上月的.md' }, [id(41)]: { name: '刚发的.md' }, [id(42)]: { name: '上周的.md' } },
    messages: [sent(id(40), [li], { at: '2026-10-28T03:00:00Z' }), sent(id(41), [li], { at: '2026-11-23T07:50:00Z' }), sent(id(42), [li], { at: '2026-11-16T03:00:00Z' })] })
  expect((await indexer.tick()).fileId).toBe(id(41))
  expect((await indexer.tick()).fileId).toBe(id(42))
  expect((await indexer.tick()).fileId).toBe(id(40))
})

test('with new files coming in all the time, every fourth one dealt with is the oldest, so what is being caught up on is reached', async () => {
  const files = Object.fromEntries(Array.from({ length: 12 }, (_item, n) => [id(50 + n), { name: `第${n}个.md` }]))
  // Two old ones from the weeks before; the rest arrive one a round, each newer than the last.
  const messages = [sent(id(50), [li], { at: '2026-10-28T03:00:00Z' }), sent(id(51), [li], { at: '2026-10-29T03:00:00Z' }), sent(id(52), [li], { at: '2026-11-23T07:00:00Z' })]
  const { indexer, store, clock } = setup({ files, messages })
  const done = []
  for (let round = 0; round < 8; round += 1) {
    done.push((await indexer.tick()).fileId)
    clock.at += 20_000
    messages.push(sent(id(53 + round), [li], { at: new Date(clock.at - 1000).toISOString() }))
  }
  // Rounds four and eight took the oldest there was; the others the newest.
  expect(done).toEqual([id(52), id(53), id(54), id(50), id(56), id(57), id(58), id(51)])
  expect(store.rows.get(id(50)).state).toBe('done')
  // Asked for outright, the store answers either end.
  const both = createMemoryMessageFileIndexStore({ now: () => clock.at })
  await both.want({ fileId: id(70), sender: lin, note: '', sentAt: new Date('2026-11-01T00:00:00Z'), people: [li] })
  await both.want({ fileId: id(71), sender: lin, note: '', sentAt: new Date('2026-11-20T00:00:00Z'), people: [li] })
  expect((await both.next({ oldest: true })).fileId).toBe(id(70))
  expect((await both.next()).fileId).toBe(id(71))
  // A turn that could never come round would leave the old files waiting for good: refused outright.
  for (const oldestEvery of [0, -1, 1.5, '4']) expect(() => setup({ oldestEvery })).toThrow(TypeError)
})

test('the people of a group are those who can open it: not one who left, nor one whose account is off', async () => {
  const groups = { 'g-topic': { projectId: null, dissolvedAt: null }, 'g-project': { projectId: 'p-1', dissolvedAt: null }, 'g-orphan': { projectId: 'p-gone', dissolvedAt: null }, 'g-gone': { projectId: null, dissolvedAt: new Date() } }
  const asked = []
  const pool = { query: vi.fn(async (sql, args) => {
    asked.push(sql.replace(/\s+/g, ' '))
    if (sql.includes('FROM kb_groups')) return [[groups[args[0]]].filter(Boolean)]
    // The store itself leaves out whoever left; these three are still in.
    if (sql.includes('FROM kb_group_members')) return [[lin, li, { id: 'u-off', name: '停用的' }]]
    if (sql.includes('FROM kb_users')) return [args[0].filter(userId => userId !== 'u-off').map(userId => ({ id: userId }))]
    throw new Error(`unexpected: ${sql}`)
  }) }
  const rosters = vi.fn(async projects => new Map(projects.map(project => [project.id, [{ ...lin, role: 'owner' }, { ...zhao, role: 'viewer' }]])))
  const membersOf = createGroupMembers({ pool, projects: async () => [{ id: 'p-1' }], rosters })
  expect(await membersOf('g-topic')).toEqual([lin, li])
  expect(asked.find(sql => sql.includes('kb_group_members'))).toContain('left_at IS NULL')
  expect(asked.find(sql => sql.includes('kb_users'))).toContain('disabled=0')
  // A project's group: the project's people, readers too, as the group itself has them.
  expect(await membersOf('g-project')).toEqual([lin, zhao])
  expect(await membersOf('g-orphan')).toBeNull()
  expect(await membersOf('g-gone')).toBeNull()
  expect(await membersOf('g-never')).toBeNull()
})

test('left unset it is on in the test environment only; app_settings switches it either way', () => {
  expect(messageFileIndexMode(undefined, 'test')).toBe('on')
  expect(messageFileIndexMode(undefined, 'production')).toBe('off')
  expect(messageFileIndexMode('', undefined)).toBe('off')
  expect(messageFileIndexMode(' ON ', 'production')).toBe('on')
  expect(messageFileIndexMode('off', 'test')).toBe('off')
  expect(messageFileIndexMode('yes', 'production')).toBe('off')
})

test('a removed project member is excluded from new group file shares', async () => {
  const pool = { query: vi.fn(async sql => {
    if (sql.includes('FROM kb_groups')) return [[{ projectId: 'p-1', dissolvedAt: null, metaJson: JSON.stringify({ removed: [li.id] }) }]]
    throw new Error(`unexpected: ${sql}`)
  }) }
  const rosters = vi.fn(async projects => new Map(projects.map(project => [project.id, [lin, li, zhao]])))
  const membersOf = createGroupMembers({ pool, projects: async () => [{ id: 'p-1' }], rosters })
  expect(await membersOf('g-project')).toEqual([lin, zhao])
  expect(pool.query.mock.calls[0][0]).toContain('meta_json')
})

test('a project group that keeps its own list shares new files only with those on it who still reach the project', async () => {
  const meta = { 'g-picked': JSON.stringify({ picked: [lin.id, li.id, 'u-left'], removed: [] }), 'g-both': { picked: [lin.id, li.id], removed: [li.id] }, 'g-broken': '{not json' }
  const pool = { query: vi.fn(async (sql, [groupId]) => {
    if (sql.includes('FROM kb_groups')) return [[{ projectId: 'p-1', dissolvedAt: null, metaJson: meta[groupId] }]]
    throw new Error(`unexpected: ${sql}`)
  }) }
  // 赵六 reaches the project but was never let into these groups; u-left is on the list but no longer in the project.
  const rosters = vi.fn(async projects => new Map(projects.map(project => [project.id, [lin, li, zhao]])))
  const membersOf = createGroupMembers({ pool, projects: async () => [{ id: 'p-1' }], rosters })
  expect(await membersOf('g-picked')).toEqual([lin, li])
  expect(await membersOf('g-both')).toEqual([lin])
  // A list that cannot be read shares with nobody rather than with the whole project.
  expect(await membersOf('g-broken')).toEqual([])
})

test('a file is turned to text in a thread of its own, and one that takes too long is given up on for good', async () => {
  expect(await parseIsolated('说明.md', Buffer.from('# 说明\n\n第一段。', 'utf8'), { timeoutMs: 60_000 })).toBe('# 说明\n\n第一段。')
  const gaveUp = await parseIsolated('说明.md', Buffer.from('x'), { timeoutMs: 1 }).then(() => null, error => error)
  expect(gaveUp).toMatchObject({ permanent: true, code: 'MESSAGE_FILE_PARSE_TIMEOUT' })
  // Said in either language; the error's own message, for logs, is English.
  expect(errorMessage(gaveUp, 'zh-CN')).toContain('转文字超过')
  expect(gaveUp.message).toBe('Turning the file into text took longer than 0 seconds.')
}, 90_000)

test('what is filed and what the row notes are in the sender\'s language: English for one who reads English, or for whom nobody can say', async () => {
  const gaveUp = Object.assign(new Error('turning it into text took too long'), { permanent: true })
  const { indexer, importText } = setup({ locale: 'en', files: { [id(30)]: { name: '超大网页.html' } }, messages: [sent(id(30), [li, zhao], { note: '先看第三页' })], parse: vi.fn(async () => { throw gaveUp }) })
  expect(await indexer.tick()).toMatchObject({ state: 'done' })
  const { title, content, type, kind, author } = importText.mock.calls[0][1]
  // What code sorts entries by stays as it is; the words are English.
  expect([title, type, kind, author]).toEqual(['超大网页', '原料', '消息附件', '王小明'])
  expect(content).toBe('# 超大网页\n\n> Message attachment: 超大网页.html (2 KB), sent by 王小明 to 李小安, 赵六 on 2026-11-23. Download the original from that message.\n> Its text wasn\'t read (turning it into text took too long).\n\n先看第三页')
  // A sender nobody knows the language of is written to in English; so is what a row says it could not do.
  const { indexer: other, store } = setup({ locale: null, files: { [id(31)]: { name: '素材包.zip' }, [id(32)]: { name: '交接.md' } }, messages: [sent(id(31), [li]), sent(id(32), [li], { at: '2026-11-23T07:05:00Z', sender: { id: 'u-nobody', name: '离职同事' } })] })
  expect(await other.tick()).toMatchObject({ fileId: id(32), state: 'skipped', error: 'The sender has no personal space.' })
  expect(await other.tick()).toMatchObject({ fileId: id(31), state: 'unsupported', error: 'No text can be made of this kind of file.' })
  expect(store.rows.get(id(31)).error).toBe('No text can be made of this kind of file.')
})
