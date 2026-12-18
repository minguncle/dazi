// @vitest-environment node
// A conflict from the write that opens it to the line that closes it, across the services as the server wires them:
// the real check and conflict service, the real groups, the push, and the panel's routes over HTTP.
import { describe, expect, it } from 'vitest'
import express from 'express'
import { createHash } from 'node:crypto'
import { createFactConflictPush } from '../server/fact-conflict-push.mjs'
import { createGroups, createMemoryGroupStore } from '../server/groups.mjs'
import { createMemoryMessageStore, createMessages } from '../server/messages.mjs'
import { registerPanelRoutes } from '../server/panel.mjs'
import { openPanelFixture, PANEL } from './panel-open-fixture.mjs'
import { as, bystander, earlier, owner, project, world, writer } from './fact-conflicts-world.mjs'

const people = [writer, earlier, owner, bystander]

async function rounds(t, options) {
  const w = world(options)
  w.roles = new Map(people.map(person => [person.id, person.role]))
  const identity = { getUser: async id => people.find(person => person.id === id) ?? null, listUsers: async () => [] }
  w.groups = createGroups({
    store: createMemoryGroupStore(), identity,
    accessible: async me => w.roles.has(me.id) ? [{ project, role: w.roles.get(me.id) }] : [],
    projectMembers: async () => people.map(({ id, name, role }) => ({ id, name, role })),
  })
  w.push = createFactConflictPush({ conflicts: w.facts, groups: w.groups, mode: 'on', projectOf: async id => id === project.id ? project : null,
    ownersOf: async (_project, all) => all.filter(person => person.role === 'owner').map(person => person.id), now: () => new Date(w.clock), log: () => {} })
  // As the application wires it: the service only says that something changed, and the push looks.
  w.onChange = () => { void w.push.kick() }
  const sessions = new Map(people.map(person => [createHash('sha256').update(`zps_${person.id}`).digest('hex'), person.id]))
  const app = express()
  registerPanelRoutes(app, { store: { lookup: async token => sessions.has(token) ? { userId: sessions.get(token), kind: 'psession' } : null }, identity, groups: w.groups, conflicts: w.facts,
    messages: createMessages({ store: createMemoryMessageStore(), identity, groups: w.groups, keptFile: async () => ({ fileName: '文件' }) }) })
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve))
  t.onTestFinished(() => server.close())
  /** What the panel of this person gets (in their own language, Chinese, unless the page says it shows another). */
  w.panel = async (person, method, path, body, headers = {}) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/kb-projects/panel/skill-api/api${path}`, {
      method, headers: { Authorization: `Bearer zps_${person.id}`, ...headers, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined })
    return { status: response.status, data: await response.json() }
  }
  w.timeline = async (person, headers) => {
    const { groups } = (await w.panel(person, 'GET', '/groups?all=1', undefined, headers)).data, group = groups.find(item => item.project?.id === project.id)
    return group ? { group, messages: (await w.panel(person, 'GET', `/groups/${group.id}?peek=1`, undefined, headers)).data.messages } : { group: null, messages: [] }
  }
  return w
}

describe('a conflict, from the write to the closing line', () => {
  it('is put to the project group as soon as it is opened, answered from the panel, and closed there', async t => {
    const w = await rounds(t)
    const { existing, saved, id } = await w.dispute()
    await w.push.idle()
    // 旧作者 opens the panel: the project now has a group, and 搭子 has named both authors in it.
    const { group, messages } = await w.timeline(earlier)
    expect(group).toMatchObject({ name: '项目甲', kind: 'project' })
    expect(messages).toHaveLength(1)
    expect(messages[0]).toMatchObject({ from: '搭子', system: true, conflict: { id, event: 'opened' }, mentions: [{ id: writer.id, name: '新作者' }, { id: earlier.id, name: '旧作者' }] })
    // The message names the conflict; the conflict says where it was put and what this person may do with it.
    const listed = (await w.panel(earlier, 'GET', '/conflicts')).data
    expect(listed).toMatchObject({ available: true, conflicts: [{ id, status: 'open', source: 'write', mine: 'existing', canAnswer: true, picks: ['new', 'existing', 'other', 'not_conflict'], group: { id: group.id, messageId: messages[0].id } }] })
    expect((await w.panel(earlier, 'GET', `/conflicts/${id}`)).data.conflict).toEqual(listed.conflicts[0])
    // Someone else in the group reads the message like everyone, and has no conflict to open or answer.
    expect((await w.timeline(bystander)).messages[0].body).toContain('【口径对不上】')
    expect((await w.panel(bystander, 'GET', '/conflicts')).data.conflicts).toEqual([])
    expect((await w.panel(bystander, 'GET', `/conflicts/${id}`)).status).toBe(404)
    expect((await w.panel(bystander, 'POST', `/conflicts/${id}/answer`, { pick: 'new' })).status).toBe(404)
    // Only what an answer is made of gets through.
    expect((await w.panel(earlier, 'POST', `/conflicts/${id}/answer`, { pick: 'new', resolvedBy: owner.id })).status).toBe(400)
    expect(w.status(saved.uri)).toBe('待确认')
    // 旧作者 gives way: settled, the entries marked, and the group told under the message that asked.
    const answered = await w.panel(earlier, 'POST', `/conflicts/${id}/answer`, { pick: 'new', note: '我那条是活动前写的' })
    expect(answered).toMatchObject({ status: 200, data: { conflict: { status: 'resolved', canAnswer: false, picks: [], resolution: { pick: 'new', by: { id: earlier.id } } } } })
    expect(w.status(saved.uri)).toBe('有效'); expect(w.status(existing)).toBe('有效')
    await w.push.idle()
    const after = (await w.timeline(writer)).messages
    expect(after.map(message => message.conflict.event)).toEqual(['opened', 'settled'])
    expect(after[1]).toMatchObject({ system: true, replyToId: after[0].id, mentions: [{ id: writer.id, name: '新作者' }] })
    expect(after[1].body).toBe('【已定】私信现在用甲工具还是乙工具？\n旧作者确认：新的对。原来《私信接待口径》里引用的那句已被取代。被判不对的原话会在检索里注明，条目里的其他内容照常可用。')
    expect((await w.panel(writer, 'POST', `/conflicts/${id}/answer`, { pick: 'existing' }))).toMatchObject({ status: 409, data: { code: 'FACT_CONFLICT_CLOSED' } })
    expect((await w.panel(earlier, 'GET', '/conflicts')).data.conflicts).toEqual([])
    expect((await w.panel(earlier, 'GET', '/conflicts?status=all')).data.conflicts.map(conflict => conflict.status)).toEqual(['resolved'])
  })

  it('lets the owner decide from the panel when the two do not agree', async t => {
    const w = await rounds(t), { existing, saved, id } = await w.dispute()
    await w.push.idle()
    expect((await w.panel(owner, 'GET', '/conflicts')).data.conflicts).toMatchObject([{ id, mine: 'owner', canAnswer: true }])
    await w.panel(writer, 'POST', `/conflicts/${id}/answer`, { pick: 'new' }); await w.panel(earlier, 'POST', `/conflicts/${id}/answer`, { pick: 'existing' })
    expect((await w.panel(owner, 'GET', `/conflicts/${id}`)).data.conflict).toMatchObject({ status: 'open', answers: [{ pick: 'new' }, { pick: 'existing' }] })
    expect((await w.panel(owner, 'POST', `/conflicts/${id}/answer`, { pick: 'existing' })).data.conflict).toMatchObject({ status: 'resolved', resolution: { pick: 'existing', by: { id: owner.id } } })
    expect(w.status(saved.uri)).toBe('待确认'); expect(w.status(existing)).toBe('有效')
    await w.push.idle()
    expect((await w.timeline(owner)).messages.at(-1).body).toBe('【已定】私信现在用甲工具还是乙工具？\n负责人确认：原来的对。新写的《私信接待工具现状》里引用的那句已被取代。被判不对的原话会在检索里注明，条目里的其他内容照常可用。')
  })

  for (const [fromAgent, author] of [['codex', '负责人 的 AI'], [undefined, '负责人']]) it(`attributes a winning correction to ${author} in the record, group and entry`, async t => {
    const w = await rounds(t), { id } = await w.dispute()
    await w.push.idle()
    const { conflict } = await w.facts.answer(as(owner), id, { pick: 'other', statement: '核对后的结论', fromAgent })
    expect(conflict.resolution.by).toEqual({ id: owner.id, name: author })
    expect(conflict.resolution.fromAgent).toBe(fromAgent)
    expect((await w.store.get(id)).resolvedFromAgent).toBe(fromAgent ?? null)
    expect(w.tags.get(conflict.resolution.resultUri)).toContain('来源人=' + author)
    await w.push.idle()
    expect((await w.timeline(writer)).messages.at(-1).body).toContain(author + '确认')
  })

  it('records the authenticated author of conflict answers and still settles agreement', async t => {
    const w = world(), { id } = await w.dispute()
    const f = await openPanelFixture({ people: { writer, earlier }, conflicts: w.facts })
    t.onTestFinished(f.close)
    const token = await f.installSkill('writer')
    const ticket = (await f.call(token, 'POST', '../ticket', {})).data.url.split('#t=')[1]
    const session = (await f.call(null, 'POST', '../session', { ticket })).data.token
    const url = f.origin + PANEL + '/api/conflicts/' + id + '/answer'
    const answer = async headers => {
      const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ pick: 'new' }) })
      expect(response.status).toBe(200)
      return (await response.json()).conflict
    }
    for (const [name, expected] of [['unrecognised', 'Agent'], ['codex', 'codex']]) {
      expect((await answer({ Authorization: 'Bearer ' + session, 'X-Dazi-Agent': name })).answers)
        .toEqual([expect.objectContaining({ fromAgent: expected })])
    }
    const result = await answer({ Cookie: await f.signedIn('earlier'), Origin: f.origin, 'X-Dazi-Agent': 'codex' })
    expect(result.status).toBe('resolved')
    expect(result.answers.map(a => [a.by.id, a.fromAgent])).toEqual(expect.arrayContaining([
      [writer.id, 'codex'], [earlier.id, undefined],
    ]))
    expect(result.answers).toHaveLength(2)
  })

  it('tells the group when the entry that opened a conflict is deleted', async t => {
    const w = await rounds(t), { saved } = await w.dispute()
    await w.push.idle()
    await w.context.removeOwnNote(as(writer), saved.uri)
    // Nothing tells the push about a withdrawal: its next round finds it.
    await w.push.tick()
    expect((await w.timeline(earlier)).messages.map(message => message.conflict.event)).toEqual(['opened', 'withdrawn'])
  })

  it('offers a side that only reads the project every answer but a correction', async t => {
    const w = await rounds(t); w.roles.set(earlier.id, 'viewer')
    const { id } = await w.dispute()
    expect((await w.panel(earlier, 'GET', `/conflicts/${id}`)).data.conflict).toMatchObject({ mine: 'existing', canAnswer: true, picks: ['new', 'existing', 'not_conflict'] })
    expect((await w.panel(earlier, 'POST', `/conflicts/${id}/answer`, { pick: 'other', statement: '都不对，现在是丙工具' })).status).toBe(403)
  })

  it('still lists a conflict for someone who has left the project, with nothing to answer', async t => {
    const w = await rounds(t), { id } = await w.dispute()
    w.projects = []
    expect((await w.panel(earlier, 'GET', '/conflicts')).data.conflicts).toMatchObject([{ id, status: 'open', mine: 'existing', canAnswer: false, picks: [] }])
    expect((await w.panel(earlier, 'GET', `/conflicts/${id}`)).status).toBe(404)
  })

  it('speaks the language of the page: its refusals, with their codes, and what 搭子 said in the group', async t => {
    const w = await rounds(t), { id } = await w.dispute()
    await w.push.idle()
    const english = { 'X-Dazi-Lang': 'en' }
    expect(await w.panel(bystander, 'GET', `/conflicts/${id}`, undefined, english)).toEqual({ status: 404, data: { error: "This conflict doesn't exist.", code: 'FACT_CONFLICT_NOT_FOUND' } })
    expect(await w.panel(bystander, 'GET', `/conflicts/${id}`)).toEqual({ status: 404, data: { error: '冲突单不存在', code: 'FACT_CONFLICT_NOT_FOUND' } })
    expect(await w.panel(earlier, 'POST', `/conflicts/${id}/answer`, { pick: 'maybe' }, english)).toEqual({ status: 400, data: { error: 'pick must be new, existing, other or not_conflict.', code: 'FACT_CONFLICT_INVALID' } })
    expect(await w.panel(earlier, 'POST', `/conflicts/${id}/answer`, { pick: 'not_conflict' })).toEqual({ status: 400, data: { error: '不算冲突时请在 note 里说明原因', code: 'FACT_CONFLICT_INVALID' } })
    // One record in the group, two readers: each is told it in the language their page shows.
    const [inEnglish] = (await w.timeline(earlier, english)).messages, [inChinese] = (await w.timeline(earlier)).messages
    expect(inEnglish.id).toBe(inChinese.id)
    expect(inEnglish).toMatchObject({ from: 'Dazi', system: true, conflict: { id, event: 'opened' } })
    expect(inEnglish.body.split('\n')[0]).toBe('[Conflicting statements] 私信现在用甲工具还是乙工具？')
    expect(inChinese.body.split('\n')[0]).toBe('【口径对不上】私信现在用甲工具还是乙工具？')
  })

  it('has nothing to show where the check is off', async t => {
    const w = await rounds(t, { mode: 'off' })
    expect((await w.panel(earlier, 'GET', '/conflicts')).data).toEqual({ available: false, conflicts: [] })
    expect((await w.panel(earlier, 'GET', '/conflicts/anything')).status).toBe(404)
    expect((await w.panel(earlier, 'POST', '/conflicts/anything/answer', { pick: 'new' })).status).toBe(404)
  })
})

describe('when the service says something changed', () => {
  it('says so for a conflict it opens and one it settles, and not for an answer that settles nothing or a shadow', async t => {
    const w = await rounds(t); w.onChange = null
    const { id } = await w.dispute()
    expect(w.changes).toBe(1)
    await w.facts.answer(as(writer), id, { pick: 'new' })
    expect(w.changes).toBe(1)
    await w.facts.answer(as(earlier), id, { pick: 'new' })
    expect(w.changes).toBe(2)
    const recording = await rounds(t, { mode: 'record' }); recording.indexNew = true
    await recording.seed(); await recording.context.import(as(writer), { title: '私信接待工具现状', content: '项目的私信接待已经全部换成乙工具，对外统一按这个口径说。', type: '决策', author: '新作者' })
    await recording.facts.idle()
    expect(await recording.store.listFor({ ownerProjectIds: [project.id], status: 'shadow' })).toHaveLength(1); expect(recording.changes).toBe(0)
  })
})
