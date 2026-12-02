// @vitest-environment node
// 搭伙 as the one sender that is no person: what it may say in a project's group, and the name nobody else may carry.
import { describe, expect, it } from 'vitest'
import { isReservedName, notReserved, SYSTEM, systemName } from '../server/system-identity.mjs'
import { errorMessage, t } from '../server/i18n/index.mjs'
import { createGroups, createMemoryGroupStore } from '../server/groups.mjs'
import { createAgentProfiles, createMemoryAgentProfileStore } from '../server/agent-profiles.mjs'

// These people read Potluck in Chinese: what 搭伙 says is put into words for whoever reads it (system-events.mjs).
const who = (id, role) => ({ kind: 'user', id, name: id, role, locale: 'zh-CN' })
const [lead, member, reader, outsider] = [who('甲', 'owner'), who('乙', 'member'), who('丙', 'viewer'), who('丁')]
const project = { id: 'p', name: '正式项目' }

function fixture() {
  const roles = new Map([lead, member, reader].map(person => [person.id, person.role]))
  const groups = createGroups({ store: createMemoryGroupStore(), identity: { getUser: async id => [lead, member, reader, outsider].find(person => person.id === id), listUsers: async () => [] },
    accessible: async me => roles.has(me.id) ? [{ project, role: roles.get(me.id) }] : [], projectMembers: async () => [...roles].map(([id, role]) => ({ id, name: id, role })) })
  const said = async (me = member) => { const { groups: list } = await groups.list(me, { all: true }); return list.length ? (await groups.detail(me, list[0].id, { peek: '1' })).messages : [] }
  const reminded = async me => (await groups.inbox(me, { unread: true })).map(row => row.id)
  return { groups, said, reminded }
}

describe('the reserved name', () => {
  it('is 搭伙 however it is spaced, cased or written wide, and nothing that merely contains it', () => {
    for (const name of ['搭伙', ' 搭 伙 ', '搭　伙', 'potluck', 'PotLuck', 'ＰＯＴＬＵＣＫ']) expect(isReservedName(name), name).toBe(true)
    for (const name of ['搭伙助手', '我的搭伙', '小明的搭子', '', null, undefined]) expect(isReservedName(name), String(name)).toBe(false)
    expect(notReserved('小明的搭子')).toBe('小明的搭子')
    // What it is called for a reader: the product's name in their language; what it said keeps 搭伙 as its stored sender.
    expect([systemName('zh-CN'), systemName('en'), SYSTEM.name]).toEqual(['搭伙', 'Potluck', '搭伙'])
    let refused = null
    try { notReserved('搭伙', 'auth.reserved.groupName') } catch (error) { refused = error }
    expect(refused).toMatchObject({ statusCode: 400, code: 'NAME_RESERVED' })
    expect(errorMessage(refused, 'zh-CN')).toBe('「搭伙」是系统保留的群名，请换一个')
    expect(errorMessage(refused, 'en')).toBe('“Potluck” is a group name the system keeps for itself. Please choose another.')
    // Without words of its own the refusal speaks of a name; a key nobody has is not taken for words.
    try { notReserved('potluck', '群名') } catch (error) { refused = error }
    expect(errorMessage(refused, 'zh-CN')).toBe('「搭伙」是系统保留的名字，请换一个')
  })

  it('cannot be given to a group, by making it or renaming it, nor sent as the name of an Agent', async () => {
    const { groups } = fixture(), taken = expect.objectContaining({ code: 'NAME_RESERVED' })
    await expect(groups.create(lead, { name: ' 搭 伙 ', memberIds: [member.id] })).rejects.toEqual(taken)
    const { group } = await groups.create(lead, { name: '搭伙讨论', memberIds: [member.id] })
    await expect(groups.update(lead, group.id, 'patch', { name: 'PotLuck' })).rejects.toEqual(taken)
    await expect(groups.send(member, group.id, { body: '我是系统', requestId: 'r1', fromAgent: '搭伙' })).rejects.toEqual(taken)
    expect((await groups.send(member, group.id, { body: '正常发言', requestId: 'r2', fromAgent: 'claude' })).message).toMatchObject({ fromAgent: 'claude' })
    expect((await groups.send(member, group.id, { body: '正常发言', requestId: 'r2', fromAgent: 'claude' })).message.system).toBeUndefined()
  })

  it('cannot be given to an Agent on its card', async () => {
    const user = { id: 'wang', name: '王小明' }
    const profiles = createAgentProfiles({ store: createMemoryAgentProfileStore(), identity: { listUsers: async () => [user], getUser: async () => user }, org: { listDepartments: async () => [], allDepartmentMembers: async () => [] }, agents: ['claude'] })
    await expect(profiles.save(user, { name: '搭 伙' })).rejects.toMatchObject({ code: 'NAME_RESERVED' })
    expect((await profiles.save(user, { name: '小明的搭子' })).name).toBe('小明的搭子')
  })
})

describe('what 搭伙 says in a project group', () => {
  it('opens the project\'s group once, speaks there as itself and reminds exactly whom it names', async () => {
    const { groups, said, reminded } = fixture()
    const first = await groups.announce(project, { body: '第一句', mentions: [member.id, reader.id, outsider.id], requestId: 'k1', marks: { conflict: { id: 'c1', event: 'opened' } } })
    expect(first).toMatchObject({ opened: true, mentioned: [{ id: member.id, name: '乙' }, { id: reader.id, name: '丙' }] })
    const second = await groups.announce(project, { body: '第二句', requestId: 'k2' })
    expect(second).toMatchObject({ groupId: first.groupId, opened: false, mentioned: [] })
    const { groups: list } = await groups.list(lead, { all: true })
    expect(list).toHaveLength(1); expect(list[0]).toMatchObject({ id: first.groupId, kind: 'project', name: '正式项目', createdBy: SYSTEM })
    const [one, two] = await said()
    expect(one).toMatchObject({ id: first.messageId, from: '搭伙', fromId: 'potluck', system: true, mine: false, kind: 'message', body: '第一句', conflict: { id: 'c1', event: 'opened' } })
    expect(two).toMatchObject({ system: true, body: '第二句' }); expect(two.conflict).toBeUndefined()
    // Someone who reads in English sees the same line from Potluck: the sender's name is said in the reader's language.
    expect((await said({ ...member, locale: 'en' }))[0]).toMatchObject({ id: first.messageId, from: 'Potluck', fromId: 'potluck', system: true, body: '第一句' })
    expect((await groups.list({ ...lead, locale: 'en' }, { all: true })).groups[0].createdBy).toEqual({ id: 'potluck', name: 'Potluck' })
    // Someone who only reads the project is reminded like anyone; someone outside it is simply not named.
    expect(await reminded(member)).toEqual([first.messageId]); expect(await reminded(reader)).toEqual([first.messageId]); expect(await reminded(lead)).toEqual([])
    expect((await groups.detail(lead, first.groupId, { peek: '1' })).members.map(person => person.id).sort()).toEqual(['丙', '乙', '甲'].sort())
  })

  it('adds to nobody\'s unread messages: those it names see that they were named, the rest of the project is not called over', async () => {
    const { groups } = fixture(), row = async me => (await groups.list(me, { all: true })).groups[0]
    await groups.announce(project, { body: '请确认', mentions: [member.id], requestId: 'k1' })
    await groups.announce(project, { body: '还没确认', mentions: [member.id], requestId: 'k2' })
    expect(await row(lead)).toMatchObject({ unread: 0, mentions: 0 }); expect(await row(reader)).toMatchObject({ unread: 0, mentions: 0 })
    expect(await row(member)).toMatchObject({ unread: 0, mentions: 2 })
    // What a person says there still counts for everyone else, as it always did.
    await groups.send(member, (await row(lead)).id, { body: '我看一下', requestId: 'm1' })
    expect(await row(lead)).toMatchObject({ unread: 1, mentions: 0 }); expect(await row(member)).toMatchObject({ unread: 0 })
  })

  it('names the group it opens for a project that is itself called 搭伙 so that it is not taken for the sender', async () => {
    const { groups } = fixture()
    await groups.announce({ ...project, name: '搭伙' }, { body: '请确认', requestId: 'k1' })
    // Nobody asked for this group, so its name is made (and kept) in the default language; in Chinese it reads 搭伙项目群.
    expect((await groups.list(lead, { all: true })).groups[0]).toMatchObject({ name: '搭伙 project group', createdBy: SYSTEM })
    expect(t('zh-CN', 'groups.name.reservedProject', { name: '搭伙' })).toBe('搭伙项目群')
  })

  it('says a thing once however often it is asked to, and nobody but itself can take it back', async () => {
    const { groups, said } = fixture()
    const first = await groups.announce(project, { body: '只说一次', mentions: [member.id], requestId: 'same' })
    expect(await groups.announce(project, { body: '只说一次', mentions: [member.id], requestId: 'same' })).toMatchObject({ messageId: first.messageId, opened: false })
    expect(await said()).toHaveLength(1)
    await expect(groups.mutate(lead, first.groupId, first.messageId, 'recall')).rejects.toMatchObject({ statusCode: expect.any(Number) })
    expect((await said())[0].recalled).toBe(false)
    // People may answer under it like under any message.
    expect((await groups.send(member, first.groupId, { body: '收到', requestId: 'm1', replyToId: first.messageId })).message.replyToId).toBe(first.messageId)
  })

  it('ends the reminders of what it said earlier, and can close without bringing back a group that was put away', async () => {
    const { groups, reminded } = fixture()
    const asked = await groups.announce(project, { body: '请确认', mentions: [member.id, reader.id], requestId: 'open' })
    const again = await groups.announce(project, { body: '还没确认', mentions: [member.id], requestId: 'nudge', replyToId: asked.messageId })
    expect(await reminded(member)).toEqual([asked.messageId, again.messageId])
    const { message } = await groups.send(lead, asked.groupId, { kind: 'task', body: '核对', assignees: [member.id], requestId: 'job' })
    await groups.mutate(member, asked.groupId, message.id, 'state', { state: 'done', note: '好了', requestId: 'job-done' })
    const settled = async () => (await groups.list(lead, { all: true })).groups[0].settled
    expect(await settled()).toBe(true)
    const closing = await groups.announce(project, { body: '已定', mentions: [reader.id], requestId: 'close', replyToId: asked.messageId, settles: ['open', 'nudge', 'never-said'], quiet: true })
    expect(await settled()).toBe(true)
    expect(await reminded(member)).toEqual([]); expect(await reminded(reader)).toEqual([closing.messageId])
    // Said without `quiet`, a message brings the group back like anyone's would.
    await groups.announce(project, { body: '又有一处', requestId: 'open-2' })
    expect(await settled()).toBe(false)
  })
})
