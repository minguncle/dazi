// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { createMemoryFactConflictStore, PUSH_TRIES } from '../server/fact-conflicts.mjs'
import { createFactConflictPush, factPushMode } from '../server/fact-conflict-push.mjs'
import { createGroups, createMemoryGroupStore } from '../server/groups.mjs'
import { say } from '../server/system-events.mjs'
import { t } from './test/i18n.mjs'
import { legacyAnswer } from './fact-conflicts-world.mjs'

const HOUR = 3_600_000
// What the push hands the alerts (reportFailure(detail, title, key)): its own words, said in the alert channel's language.
const alertIn = (locale, [detail, title]) => [say(locale, detail.key, detail.params), t(locale, title)]
const project = { id: 'p', name: '北山酒店', client: '北山' }
const notes = 'viking://resources/客户/北山/北山酒店/沉淀'
const [zhang, li, wang, admin, reader, passer] = [['u-new', '张三', 'member'], ['u-old', '李四', 'member'], ['u-owner', '王五', 'owner'], ['u-admin', '管理员', 'owner'],
  ['u-view', '只读的人', 'viewer'], ['u-other', '路人', 'member']].map(([id, name, role]) => ({ kind: 'user', id, name, role, locale: 'zh-CN' }))

/** A project with its people, the real group service on a store in memory, the conflict store, and the push wired as the server wires it. */
function world({ mode = 'on', space = project, withGroups = true, stepMs } = {}) {
  const w = { clock: Date.parse('2026-11-20T02:00:00Z'), roster: [zhang, li, wang, admin, reader, passer], project: space, others: [], reports: [], logged: [], rosterDown: false, whileListing: null }
  const now = () => new Date(w.clock)
  w.rows = new Map()
  w.answers = new Map()
  w.store = createMemoryFactConflictStore({ now, rows: w.rows, answers: w.answers })
  w.notifyPersonal = vi.fn()
  w.ownersOf = vi.fn(async (_project, people) => people.filter(p => p.role === 'owner' && p.id !== admin.id).map(p => p.id))
  w.groups = createGroups({
    notifyPersonal: w.notifyPersonal,
    store: createMemoryGroupStore(), identity: { getUser: async id => w.roster.find(p => p.id === id), listUsers: async () => [] },
    accessible: async me => w.roster.some(p => p.id === me.id) ? [{ project: w.project, role: w.roster.find(p => p.id === me.id).role }] : [],
    // `whileListing` stands for whatever happens to a conflict while the push is still finding out whom to name.
    projectMembers: async () => { if (w.rosterDown) throw new Error('名单暂时取不到'); await w.whileListing?.(); return w.roster.map(({ id, name, role }) => ({ id, name, role })) },
  })
  /** A push on the same conflicts and groups: the one the server runs, or another one after the switch was changed. */
  w.pushWith = setting => createFactConflictPush({
    conflicts: { store: w.store, available: true, reportFailure: async (...said) => { w.reports.push(said) } }, groups: withGroups ? w.groups : null, mode: setting, ...(stepMs ? { stepMs } : {}),
    projects: async () => [w.project, ...w.others].filter(Boolean),
    projectOf: async id => [w.project, ...w.others].find(item => item?.id === id) ?? null,
    // The administrator holds every project as its owner without owning any: never the one asked to decide.
    ownersOf: w.ownersOf,
    now, log: line => w.logged.push(line),
  })
  w.push = w.pushWith(mode)
  /** A conflict as the write-time check leaves it: 张三 wrote something new that contradicts what 李四 wrote. */
  w.conflict = (extra = {}) => w.store.create({ projectId: w.project.id, question: '北山私信现在用的是示例会话还是乙工具？', object: '北山私信接待工具',
    newUri: `${notes}/2026-11-19_北山私信已全部换成示例会话`, newTitle: '北山私信已全部换成示例会话', newQuote: '北山私信已全部换成示例会话 AI 客服', newTime: '现状', newAuthorId: zhang.id, newAuthorName: zhang.name,
    existingUri: `${notes}/2026-11-16_推广主账号归属纪要`, existingTitle: '推广主账号归属纪要', existingQuote: '推广主账号归属不明，暂时切不回', existingTime: '现状', existingStored: '2026-11-16',
    existingAuthorId: li.id, existingAuthorName: li.name, existingIsClaim: true, ...extra })
  w.group = async me => (await w.groups.list(me, { all: true })).groups.find(group => group.project?.id === w.project.id)
  /** What the group says, read without marking anything as read. */
  w.said = async (me = passer) => { const group = await w.group(me); return group ? (await w.groups.detail(me, group.id, { peek: '1' })).messages : [] }
  w.reminded = async me => (await w.groups.inbox(me, { unread: true })).map(row => row.conflict?.event)
  w.later = ms => { w.clock += ms }
  w.answer = (row, person, pick, extra = {}) => w.store.answer(row.id, { projectId: row.projectId, userId: person.id, userName: person.name, isOwner: person.role === 'owner', pick, ...extra })
  return w
}

describe('putting a conflict to the project group', () => {
  it('opens the group when the project has none, says the conflict as 搭子 and names both authors', async () => {
    const w = world(), row = await w.conflict()
    expect(await w.group(zhang)).toBeUndefined()
    await w.push.tick()
    const group = await w.group(zhang)
    expect(group).toMatchObject({ name: '北山酒店', kind: 'project', createdBy: { id: 'dazi', name: '搭子' } })
    const [message, ...rest] = await w.said()
    expect(rest).toEqual([])
    expect(message).toMatchObject({ from: '搭子', fromId: 'dazi', system: true, kind: 'message', conflict: { id: row.id, event: 'opened' }, mentions: [{ id: zhang.id, name: '张三' }, { id: li.id, name: '李四' }] })
    expect(message.body).toBe([
      '【口径对不上】北山私信现在用的是示例会话还是乙工具？',
      '新的：张三 11-19《北山私信已全部换成示例会话》——「北山私信已全部换成示例会话 AI 客服」',
      '原来的：李四 11-16《推广主账号归属纪要》——「推广主账号归属不明，暂时切不回」',
      // The people named are a list, joined the reader's way (system-events.mjs list()).
      `请张三、李四确认哪个是现行说法，一个人定了就生效：在面板里这条消息下直接选，或跟自己的 Agent 说「处理口径冲突 ${row.id.slice(0, 8)}」。定了以后，被判不对的原话会在检索里注明，条目里的其他内容照常可用。`,
    ].join('\n'))
    // The same record, read by someone who reads English: what 搭子 said is kept as an event and said in their words.
    const [english] = await w.said({ ...passer, locale: 'en' })
    expect(english).toMatchObject({ id: message.id, from: 'Dazi', conflict: { id: row.id, event: 'opened' } })
    expect(english.body).toBe([
      '[Conflicting statements] 北山私信现在用的是示例会话还是乙工具？',
      'New: 张三 11-19 “北山私信已全部换成示例会话” — “北山私信已全部换成示例会话 AI 客服”',
      'Earlier: 李四 11-16 “推广主账号归属纪要” — “推广主账号归属不明，暂时切不回”',
      `张三 and 李四, one answer settles this. Please confirm which statement holds now: choose right under this message in the panel, or tell your Agent “handle fact conflict ${row.id.slice(0, 8)}”. Once it's settled, search will flag the superseded quote. The rest of the entry remains usable.`,
    ].join('\n'))
    // Only the two who were named are reminded; the owner and everyone else are left alone.
    expect(await w.reminded(zhang)).toEqual(['opened']); expect(await w.reminded(li)).toEqual(['opened'])
    for (const other of [wang, admin, reader, passer]) expect(await w.reminded(other)).toEqual([])
    expect(await w.store.get(row.id)).toMatchObject({ pushGroupId: group.id, pushMessageId: message.id, pushedAt: new Date(w.clock), status: 'open' })
    // 搭子 is nobody's colleague: it is not among the members.
    expect((await w.groups.detail(zhang, group.id, { peek: '1' })).members.map(member => member.id)).not.toContain('dazi')
  })

  it('says it once, however often it looks, and in the group the project already has', async () => {
    const w = world()
    // 人开的项目群只进选中的人（11-27）：两边作者和路人都是开群时选进来的。
    const { group } = await w.groups.create(wang, { name: '北山项目群', projectId: project.id, memberIds: [zhang.id, li.id, passer.id] })
    await w.conflict()
    await Promise.all([w.push.kick(), w.push.kick(), w.push.tick()])
    await w.push.tick()
    expect((await w.groups.list(zhang)).groups.filter(g => g.project?.id === project.id).map(g => g.id)).toEqual([group.id])
    expect((await w.said()).map(m => m.conflict.event)).toEqual(['opened'])
  })

  it('marks what the weekly sweep found as such', async () => {
    const w = world(); await w.conflict({ source: 'scan' })
    await w.push.tick()
    expect((await w.said())[0].body.split('\n')[0]).toBe('【巡检发现口径对不上】北山私信现在用的是示例会话还是乙工具？')
  })

  it('asks the owner along when one side cannot be reached, and never an administrator in the owner\'s place', async () => {
    // Written with a system key: nobody stands behind the new entry.
    const w = world(); await w.conflict({ newAuthorId: null, newAuthorName: '自动沉淀' })
    await w.push.tick()
    expect((await w.said())[0].mentions.map(p => p.id)).toEqual([li.id, wang.id])
    // The earlier author has left the project since.
    const left = world(); left.roster = left.roster.filter(p => p.id !== li.id); await left.conflict()
    await left.push.tick()
    expect((await left.said())[0].mentions.map(p => p.id)).toEqual([zhang.id, wang.id])
    // Someone who only reads the project is named like anyone else.
    const read = world(); await read.conflict({ existingAuthorId: reader.id, existingAuthorName: reader.name })
    await read.push.tick()
    expect((await read.said())[0].mentions.map(p => p.id)).toEqual([zhang.id, reader.id]); expect(await read.reminded(reader)).toEqual(['opened'])
  })

  it('opens no group when nobody is left to ask: it tells the administrators once and lets the conflict be', async () => {
    const w = world(); w.roster = [admin, passer]
    const row = await w.conflict()
    await w.push.tick(); await w.push.tick()
    expect(await w.group(passer)).toBeUndefined()
    expect(w.reports).toHaveLength(1); expect(w.reports[0][1]).toBe('facts.alert.nobody')
    expect(alertIn('zh-CN', w.reports[0])).toEqual([`冲突单 ${row.id}（北山酒店）：两边作者都不在项目里，项目也没有负责人`, '口径冲突没有人可以确认，请管理员处理'])
    expect(alertIn('en', w.reports[0])).toEqual([`Conflict ${row.id} (北山酒店): neither author is in the project, and the project has no owner.`, 'Nobody can confirm a fact conflict; an administrator needs to handle it'])
    expect(await w.store.get(row.id)).toMatchObject({ status: 'open', pushedAt: null, pushTries: PUSH_TRIES })
  })

  it('leaves alone a conflict whose project is gone, and one opened more than two weeks ago', async () => {
    const gone = world(), orphan = await gone.conflict(); gone.project = null
    await gone.push.tick()
    expect(await gone.store.get(orphan.id)).toMatchObject({ pushedAt: null, pushTries: PUSH_TRIES })
    const w = world(), old = await w.conflict()
    w.later(14 * 24 * HOUR + 1)
    await w.push.tick()
    expect(await w.said()).toEqual([]); expect(await w.store.get(old.id)).toMatchObject({ pushedAt: null, pushTries: 0 })
  })

  it('tries again when the group cannot be told, and gives up with one alert after enough failures', async () => {
    const w = world(), row = await w.conflict(); w.rosterDown = true
    await w.push.tick()
    expect(await w.store.get(row.id)).toMatchObject({ status: 'open', pushedAt: null, pushTries: 1 }); expect(w.logged[0]).toContain('名单暂时取不到')
    w.rosterDown = false
    await w.push.tick()
    expect((await w.said()).map(m => m.conflict.event)).toEqual(['opened'])
    const stuck = world(), other = await stuck.conflict(); stuck.rosterDown = true
    for (let i = 0; i < PUSH_TRIES + 3; i++) await stuck.push.tick()
    expect(await stuck.store.get(other.id)).toMatchObject({ pushedAt: null, pushTries: PUSH_TRIES })
    expect(stuck.reports.map(report => t('zh-CN', report[1]))).toEqual(['口径冲突发不进项目群，已不再重试'])
    expect(alertIn('zh-CN', stuck.reports[0])).toEqual([`冲突单 ${other.id}：名单暂时取不到`, '口径冲突发不进项目群，已不再重试'])
  })
})

describe('what happens meanwhile', () => {
  it('says nothing about a conflict that was settled while it was finding out whom to name', async () => {
    const w = world(), row = await w.conflict()
    w.whileListing = async () => { w.whileListing = null; await w.answer(row, zhang, 'existing'); await w.store.markEffects(row.id) }
    await w.push.tick(); await w.push.tick()
    // Never told about, so nothing to close either.
    expect(await w.group(zhang)).toBeUndefined(); expect(await w.store.get(row.id)).toMatchObject({ status: 'resolved', pushedAt: null })
    const later = world(), asked = await later.conflict()
    await later.push.tick(); later.later(48 * HOUR)
    later.whileListing = async () => { later.whileListing = null; await later.answer(asked, zhang, 'existing'); await later.store.markEffects(asked.id) }
    await later.push.tick(); await later.push.tick()
    expect((await later.said()).map(m => m.conflict.event)).toEqual(['opened', 'settled'])
  })

  it('does not let one conflict whose project cannot be reached hold up the next', async () => {
    const w = world({ stepMs: 40 })
    const first = await w.conflict(), second = await w.conflict({ object: '另一件事', question: '日报的消耗口径含不含返点？' })
    w.whileListing = () => { w.whileListing = null; return new Promise(() => {}) }
    await w.push.tick()
    expect((await w.said()).map(m => m.body.split('\n')[0])).toEqual(['【口径对不上】日报的消耗口径含不含返点？'])
    expect(await w.store.get(first.id)).toMatchObject({ pushedAt: null, pushTries: 1 }); expect((await w.store.get(second.id)).pushedAt).toEqual(new Date(w.clock))
    // The log keeps English; the same words in Chinese are what an alert in Chinese would say.
    expect(w.logged[0]).toContain("It didn't finish within 0.04 seconds.")
    expect(t('zh-CN', 'facts.error.FACT_PUSH_TIMEOUT', { seconds: 0.04 })).toBe('没有在 0.04 秒内完成')
    await w.push.tick()
    expect((await w.said())).toHaveLength(2)
  })

  it('turns what was only noted while the check recorded into the conflict that is asked about, once it is found for real', async () => {
    const w = world(), noted = await w.conflict({ status: 'shadow', newQuote: '当时的原话', source: 'write' })
    await w.push.tick()
    expect(await w.said()).toEqual([])
    const found = await w.conflict({ source: 'scan' })
    expect(found).toMatchObject({ id: noted.id, status: 'open', source: 'scan', newQuote: '北山私信已全部换成示例会话 AI 客服' })
    await w.push.tick()
    expect((await w.said()).map(m => m.conflict)).toEqual([{ id: noted.id, event: 'opened' }])
    // The other way round nothing changes: an open conflict is not turned back into a note.
    expect(await w.conflict({ status: 'shadow' })).toMatchObject({ id: noted.id, status: 'open' })
  })
})

describe('reminding', () => {
  it('reminds once after two days, only whoever has not answered', async () => {
    const w = world(), row = await w.conflict()
    await w.push.tick()
    legacyAnswer(w, row.id, li, 'existing')
    expect(await w.store.get(row.id)).toMatchObject({ status: 'open' })
    w.later(48 * HOUR - 1); await w.push.tick()
    expect((await w.said()).map(m => m.conflict.event)).toEqual(['opened'])
    w.later(1); await w.push.tick(); await w.push.tick()
    const [opened, nudge, ...rest] = await w.said()
    expect(rest).toEqual([])
    expect(nudge).toMatchObject({ system: true, replyToId: opened.id, conflict: { id: row.id, event: 'nudge' }, mentions: [{ id: zhang.id, name: '张三' }] })
    expect(nudge.body).toBe(`【还没定】北山私信现在用的是示例会话还是乙工具？\n请张三确认：在面板里这条消息下直接选，或跟自己的 Agent 说「处理口径冲突 ${row.id.slice(0, 8)}」。`)
    expect(await w.reminded(zhang)).toEqual(['opened', 'nudge']); expect(await w.reminded(li)).toEqual(['opened'])
  })

  it.each([li, wang])('keeps a legacy reply open through reminders until $name answers', async person => {
    const w = world(), row = await w.conflict()
    await w.push.tick()
    legacyAnswer(w, row.id, li, 'existing')
    w.later(48 * HOUR); await w.push.tick()
    w.later(72 * HOUR); await w.push.tick()
    expect(await w.store.get(row.id)).toMatchObject({ status: 'open', resolution: null })
    expect(await w.store.getAnswers(row.id)).toMatchObject([{ userId: li.id, pick: 'existing' }])
    expect(await w.answer(row, person, 'existing')).toMatchObject({ status: 'resolved', resolution: 'existing', resolvedById: person.id })
  })

  it('says nothing after two days when both authors disagreed on a legacy ticket', async () => {
    const w = world(), row = await w.conflict()
    await w.push.tick()
    legacyAnswer(w, row.id, li, 'existing')
    legacyAnswer(w, row.id, zhang, 'new')
    w.later(48 * HOUR); await w.push.tick()
    expect((await w.said()).map(m => m.conflict.event)).toEqual(['opened'])
    expect((await w.store.get(row.id)).nudgedAt).toEqual(new Date(w.clock))
  })

  it('asks the owner to decide after five days, once, and then stops', async () => {
    const w = world(), row = await w.conflict()
    await w.push.tick()
    w.later(5 * 24 * HOUR); await w.push.tick()
    w.later(30 * 24 * HOUR); await w.push.tick()
    const said = await w.said()
    expect(said.map(m => m.conflict.event)).toEqual(['opened', 'nudge', 'escalated'])
    expect(said[2]).toMatchObject({ replyToId: said[0].id, mentions: [{ id: wang.id, name: '王五' }] })
    expect(said[2].body).toContain('一直没有回应，请负责人王五裁决')
    expect(said[2].body).not.toContain('两边没有谈拢')
    expect(await w.reminded(wang)).toEqual(['escalated']); expect(await w.reminded(admin)).toEqual([])
    expect(await w.store.get(row.id)).toMatchObject({ status: 'open' })
  })

  it('skips five-day escalation and personal notification when an author is inside and no owner is in the group', async () => {
    const w = world()
    await w.groups.create(admin, { name: '项目群', projectId: project.id, memberIds: [zhang.id, passer.id] })
    const row = await w.conflict()
    await w.push.tick()
    w.later(5 * 24 * HOUR); await w.push.tick()
    w.later(30 * 24 * HOUR); await w.push.tick()
    expect((await w.said()).filter(m => m.conflict).map(m => m.conflict.event)).toEqual(['opened', 'nudge'])
    expect(w.notifyPersonal).not.toHaveBeenCalled()
    expect(await w.reminded(wang)).toEqual([])
    expect(await w.store.get(row.id)).toMatchObject({ status: 'open', escalatedAt: expect.any(Date) })
  })
})

describe('closing', () => {
  it('says how it ended once the entries are marked, tells the other side and ends everyone\'s reminders', async () => {
    const w = world(), row = await w.conflict()
    await w.push.tick()
    w.later(48 * HOUR); await w.push.tick()
    // 张三 gives way; the entries are not marked yet, so nothing is said yet.
    expect(await w.answer(row, zhang, 'existing')).toMatchObject({ status: 'resolved' })
    await w.push.tick()
    expect((await w.said()).map(m => m.conflict.event)).toEqual(['opened', 'nudge'])
    await w.store.markEffects(row.id)
    await w.push.tick(); await w.push.tick()
    const said = await w.said(), closing = said.at(-1)
    expect(said.map(m => m.conflict.event)).toEqual(['opened', 'nudge', 'settled'])
    expect(closing).toMatchObject({ system: true, replyToId: said[0].id, mentions: [{ id: li.id, name: '李四' }] })
    expect(closing.body).toBe('【已定】北山私信现在用的是示例会话还是乙工具？\n张三确认：原来的对。新写的《北山私信已全部换成示例会话》里引用的那句已被取代。被判不对的原话会在检索里注明，条目里的其他内容照常可用。')
    // 张三 decided it himself; 李四 hears how it ended and nothing else is left to remind anyone of.
    expect(await w.reminded(zhang)).toEqual([]); expect(await w.reminded(li)).toEqual(['settled'])
    expect((await w.store.get(row.id)).closedAt).toEqual(new Date(w.clock))
  })

  it('says what became of each entry for every way a conflict can end', async () => {
    const closing = async (extra, person, pick, input) => {
      const w = world(), row = await w.conflict(extra)
      await w.push.tick(); await w.answer(row, person, pick, input); await w.store.markEffects(row.id, { resultUri: pick === 'other' ? 'viking://resources/口径更正' : undefined }); await w.push.tick()
      return (await w.said()).at(-1).body.split('\n')[1]
    }
    expect(await closing({}, li, 'new')).toBe('李四确认：新的对。原来《推广主账号归属纪要》里引用的那句已被取代。被判不对的原话会在检索里注明，条目里的其他内容照常可用。')
    // Minutes are a record of their day: they are never retired, on either side.
    expect(await closing({ existingIsClaim: false }, li, 'new')).toBe('李四确认：新的对。原来《推广主账号归属纪要》里引用的那句已被取代。被判不对的原话会在检索里注明，条目里的其他内容照常可用。')
    expect(await closing({ newIsClaim: false }, zhang, 'existing')).toBe('张三确认：原来的对。新写的《北山私信已全部换成示例会话》里引用的那句已被取代。被判不对的原话会在检索里注明，条目里的其他内容照常可用。')
    expect(await closing({}, wang, 'other', { statement: '双十一后切回示例会话，现在仍是乙工具' })).toBe('王五确认：两句都不对，正确的说法是：「双十一后切回示例会话，现在仍是乙工具」。已按这句写成新条目。被判不对的原话会在检索里注明，条目里的其他内容照常可用。')
    expect(await closing({}, li, 'not_conflict', { note: '一条说私信，一条说推广账号' })).toBe('李四确认：这两条不算冲突（一条说私信，一条说推广账号），都保持原样。')
  })

  it('closes a conflict whose entries could not be marked after every retry, rather than leaving the group waiting', async () => {
    const w = world(), row = await w.conflict()
    await w.push.tick(); await w.answer(row, zhang, 'existing')
    for (let tries = 0; tries < 5; tries++) await w.store.claimRetry(row.id, tries)
    await w.push.tick()
    expect((await w.said()).map(m => m.conflict.event)).toEqual(['opened', 'settled'])
  })

  it('says a withdrawn conflict is withdrawn, names nobody and ends the reminders', async () => {
    const w = world(), row = await w.conflict()
    await w.push.tick()
    await w.store.withdraw(project.id, row.newUri)
    await w.push.tick(); await w.push.tick()
    const said = await w.said()
    expect(said.map(m => m.conflict.event)).toEqual(['opened', 'withdrawn'])
    expect(said[1]).toMatchObject({ replyToId: said[0].id, mentions: [] })
    expect(said[1].body).toBe('【已撤销】北山私信现在用的是示例会话还是乙工具？\n新的那条已经被修改或删除，这张冲突单不用再答。')
    expect(await w.reminded(zhang)).toEqual([]); expect(await w.reminded(li)).toEqual([])
  })

  it('says nothing about a conflict that ended before the group was ever told', async () => {
    const w = world(), row = await w.conflict()
    await w.answer(row, zhang, 'existing'); await w.store.markEffects(row.id)
    await w.push.tick()
    expect(await w.group(zhang)).toBeUndefined()
  })

  it('does not bring back a group its people had put away', async () => {
    const w = world(), row = await w.conflict()
    // 人开的项目群只进选中的人（11-27）：两边作者和路人都是开群时选进来的。
    const { group } = await w.groups.create(wang, { name: '北山项目群', projectId: project.id, memberIds: [zhang.id, li.id, passer.id] })
    await w.push.tick()
    // A job is handed out and done, which puts the group away.
    const { message } = await w.groups.send(wang, group.id, { kind: 'task', body: '核对账号归属', assignees: [li.id], requestId: 'job-1' })
    await w.groups.mutate(li, group.id, message.id, 'state', { state: 'done', note: '核对了', requestId: 'job-1-done' })
    expect((await w.group(zhang)).settled).toBe(true)
    await w.answer(row, zhang, 'existing'); await w.store.markEffects(row.id); await w.push.tick()
    expect((await w.said()).at(-1).conflict.event).toBe('settled')
    expect((await w.group(zhang)).settled).toBe(true)
  })
})

describe('the switch', () => {
  it('reads DAZI_FACT_PUSH, and without it follows the environment', () => {
    expect(factPushMode({ env: {}, runtime: 'test' })).toBe('on'); expect(factPushMode({ env: {}, runtime: 'production' })).toBe('on')
    expect(factPushMode({ env: {} })).toBe('off'); expect(factPushMode({ env: { DAZI_FACT_PUSH: 'pilot' }, runtime: 'production' })).toBe('pilot')
    expect(factPushMode({ env: { DAZI_FACT_PUSH: 'off' }, runtime: 'test' })).toBe('off'); expect(factPushMode({ env: { DAZI_FACT_PUSH: '随便' }, runtime: 'test' })).toBe('off')
  })

  it('tells only the demo projects while it is on trial, and does not count the others as failures', async () => {
    const real = world({ mode: 'pilot' }), row = await real.conflict()
    await real.push.tick()
    expect(await real.group(zhang)).toBeUndefined(); expect(await real.store.get(row.id)).toMatchObject({ pushedAt: null, pushTries: 0 })
    const demo = world({ mode: 'pilot', space: { id: 'p', name: '接入演示项目', client: '演示客户' } }); await demo.conflict()
    await demo.push.tick()
    expect((await demo.said()).map(m => m.conflict.event)).toEqual(['opened'])
  })

  it('reaches a demo project on trial however many conflicts of other projects are waiting ahead of it', async () => {
    const w = world({ mode: 'pilot', space: { id: 'p', name: '接入演示项目', client: '演示客户' } })
    w.others = [{ id: 'real', name: '真实项目', client: '北山' }]
    for (let n = 0; n < 230; n++) await w.conflict({ projectId: 'real', object: `别的事 ${n}` })
    w.later(1000); const row = await w.conflict()
    await w.push.tick()
    expect((await w.store.get(row.id)).pushedAt).toEqual(new Date(w.clock)); expect((await w.said()).map(m => m.conflict.id)).toEqual([row.id])
  })

  it('still closes in the group what it opened there, after the switch was narrowed to the trial; switched off it says nothing', async () => {
    const w = world(), row = await w.conflict()
    await w.push.tick()
    await w.answer(row, zhang, 'existing'); await w.store.markEffects(row.id)
    await w.pushWith('off').tick()
    expect((await w.said()).map(m => m.conflict.event)).toEqual(['opened'])
    await w.pushWith('pilot').tick()
    expect((await w.said()).map(m => m.conflict.event)).toEqual(['opened', 'settled']); expect(await w.reminded(zhang)).toEqual([])
  })

  it('does nothing when it is off, or where there are no groups', async () => {
    for (const w of [world({ mode: 'off' }), world({ withGroups: false })]) {
      const row = await w.conflict()
      expect(w.push.available).toBe(false)
      await w.push.tick(); await w.push.kick()
      expect(await w.store.get(row.id)).toMatchObject({ pushedAt: null, pushTries: 0 })
    }
  })
})

it('recomputes outside mentions when an author enters before the announcement', async () => {
  const w = world()
  const { group } = await w.groups.create(admin, { name: '项目群', projectId: project.id, memberIds: [passer.id] })
  const row = await w.conflict()
  const announce = w.groups.announce
  vi.spyOn(w.groups, 'announce').mockImplementationOnce(async (...args) => {
    await w.groups.update(admin, group.id, 'members', { add: [zhang.id] })
    return announce(...args)
  })
  await w.push.tick()
  expect(await w.store.get(row.id)).toMatchObject({ pushedAt: null, pushTries: 1 })
  expect(w.logged[0]).toContain('The group membership changed.')
  expect(w.notifyPersonal).not.toHaveBeenCalled()
  await w.push.tick()
  expect((await w.said()).filter(m => m.conflict).map(m => m.mentions.map(p => p.id))).toEqual([[zhang.id]])
  expect((await w.store.get(row.id)).pushedAt).toEqual(new Date(w.clock))
  expect(w.notifyPersonal).not.toHaveBeenCalled()
})

it('tells nobody outside when the owner enters before the announcement, though nobody named did', async () => {
  const w = world()
  const { group } = await w.groups.create(admin, { name: '项目群', projectId: project.id, memberIds: [passer.id] })
  const row = await w.conflict()
  const announce = w.groups.announce
  vi.spyOn(w.groups, 'announce').mockImplementationOnce(async (...args) => {
    await w.groups.update(admin, group.id, 'members', { add: [wang.id] })
    return announce(...args)
  })
  await w.push.tick()
  expect(await w.store.get(row.id)).toMatchObject({ pushedAt: null, pushTries: 1 })
  expect(w.notifyPersonal).not.toHaveBeenCalled()
  await w.push.tick()
  expect((await w.said()).filter(m => m.conflict).map(m => m.mentions.map(p => p.id))).toEqual([[wang.id]])
  expect(w.notifyPersonal).not.toHaveBeenCalled()
})

it('retries an owner lookup failure before sending any notification', async () => {
  const w = world()
  await w.groups.create(wang, { name: '项目群', projectId: project.id, memberIds: [passer.id] })
  const row = await w.conflict()
  w.ownersOf.mockRejectedValueOnce(new Error('负责人查询失败'))
  await w.push.tick()
  expect(w.logged[0]).toContain('负责人查询失败')
  expect(await w.store.get(row.id)).toMatchObject({ pushedAt: null, pushTries: 1 })
  expect((await w.said()).filter(m => m.conflict)).toEqual([])
  expect(w.notifyPersonal).not.toHaveBeenCalled()
  await w.push.tick()
  expect((await w.said()).filter(m => m.conflict).map(m => m.mentions.map(p => p.id))).toEqual([[wang.id]])
  expect(w.notifyPersonal).not.toHaveBeenCalled()
})

it('skips fallback five-day escalation when an author enters right before escalation', async () => {
  const w = world()
  const { group } = await w.groups.create(admin, { name: '项目群', projectId: project.id, memberIds: [passer.id] })
  const row = await w.conflict()
  await w.push.tick()
  w.later(48 * HOUR); await w.push.tick()
  w.notifyPersonal.mockClear()
  const announce = w.groups.announce
  vi.spyOn(w.groups, 'announce').mockImplementationOnce(async (...args) => {
    await w.groups.update(admin, group.id, 'members', { add: [zhang.id] })
    return announce(...args)
  })
  w.later(3 * 24 * HOUR); await w.push.tick()
  expect(w.logged.at(-1)).toContain('The group membership changed.')
  expect(w.notifyPersonal).not.toHaveBeenCalled()
  expect((await w.store.get(row.id)).escalatedAt).toBeNull()
  await w.push.tick()
  expect(w.notifyPersonal).not.toHaveBeenCalled()
  expect((await w.said()).filter(m => m.conflict).map(m => m.conflict.event)).toEqual(['opened', 'nudge'])
  expect(await w.store.get(row.id)).toMatchObject({ status: 'open', escalatedAt: expect.any(Date) })
})
