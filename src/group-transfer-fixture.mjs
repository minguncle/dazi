import { expect } from 'vitest'
import { createGroups } from '../server/groups.mjs'
import { SYSTEM } from '../server/system-identity.mjs'
import { errorMessage } from '../server/i18n/index.mjs'
import { withoutOwnList } from './group-picked-fixture.mjs'

// These people read Dazi in Chinese (their own choice); someone reading English is { ...person, locale: 'en' }.
const who = id => ({ kind: 'user', id, name: id, locale: 'zh-CN' })
const [owner, member, other, outsider] = ['甲', '乙', '丙', '丁'].map(who)

function fixture(stores, extra = {}) {
  const people = [owner, member, other, outsider]
  const disabled = new Set(), closedTo = new Set()
  const identity = { getUser: async id => disabled.has(id) ? { ...people.find(p => p.id === id), disabled: true } : people.find(p => p.id === id) }
  const options = {
    identity, accessible: async () => [], projectMembers: async () => [], allowed: async person => !closedTo.has(person.id),
    fileMeta: async fileId => ({ fileId, fileName: '原件' }), openFile: async () => ({ name: '原件' }),
    readEntry: async () => ({ content: '内容' }), share: async () => ({ title: '条目' }), ...extra
  }
  const [g, r] = stores.map(store => createGroups({ ...options, store }))
  return { g, r, identity, disabled, closedTo }
}
// Who holds which role, whatever order the store keeps its members in.
const rolesIn = d => Object.fromEntries(d.members.map(m => [m.user_id, m.role]))

export const transferCases = {
  async '话题群转让群主并保留原群主'(stores) {
    const { g, r } = fixture(stores)
    const { group } = await g.create(owner, { name: '话题', memberIds: [member.id, other.id] })
    const result = await g.transfer(owner, group.id, { to: member.id })
    expect(result.transferred).toEqual({ from: { id: owner.id, name: owner.name }, to: { id: member.id, name: member.name } })
    expect(result.group).toMatchObject({ myRole: 'member', canTransfer: false, canDissolve: false, canPin: false })
    expect((await r.detail(member, group.id)).group).toMatchObject({ myRole: 'owner', canTransfer: true, canDissolve: true, canPin: true })
    expect(Object.fromEntries((await r.detail(owner, group.id)).members.map(p => [p.id, p.role])))
      .toEqual({ [owner.id]: 'member', [member.id]: 'owner', [other.id]: 'member' })
    await g.send(owner, group.id, { body: '仍在群里', requestId: 'owner-message' })
    await g.update(member, group.id, 'patch', { name: '新群名' })
    await expect(g.update(owner, group.id, 'patch', { name: '不允许' })).rejects.toMatchObject({ statusCode: 403 })
    // 移人跟着群主走：新群主能移，原群主不能了；原群主在全员可拉时仍能拉人，设为仅管理员可拉后只有新群主能拉。
    await expect(g.update(owner, group.id, 'members', { remove: [other.id] })).rejects.toMatchObject({ statusCode: 403 })
    await g.update(member, group.id, 'members', { remove: [other.id] })
    expect((await r.detail(member, group.id)).members.map(p => p.id).sort()).toEqual([owner.id, member.id].sort())
    await g.update(member, group.id, 'patch', { inviteManagersOnly: true })
    await expect(g.update(owner, group.id, 'members', { add: [other.id] })).rejects.toMatchObject({ statusCode: 403, code: 'GROUP_INVITE_RESTRICTED' })
    await g.update(member, group.id, 'members', { add: [other.id] })
    expect(Object.fromEntries((await r.detail(member, group.id)).members.map(p => [p.id, p.role])))
      .toEqual({ [owner.id]: 'member', [member.id]: 'owner', [other.id]: 'member' })
  },

  async '转让系统消息提醒和收起状态'(stores) {
    const { g } = fixture(stores)
    const { group } = await g.create(owner, { name: '话题', memberIds: [member.id] })
    await g.send(owner, group.id, { body: '旧消息', requestId: 'old' })
    await stores[0].transaction(group.id, null, d => { d.group.settled_at = new Date() })
    await g.transfer(owner, group.id, { to: member.id })
    // What the new owner is shown: the group's own record of it, in a group that stays put away.
    const seen = await g.detail(member, group.id, { peek: true })
    expect(seen.group.settled).toBe(true)
    expect(seen.messages.at(-1)).toMatchObject({ system: true, body: '甲 把群主转让给了 乙', mentions: [{ id: '乙', name: '乙' }] })
    await stores[0].transaction(group.id, null, async d => {
      await d.load({ noticesFor: member.id })
      const message = d.messages.find(m => m.marks_json?.ownerTransfer)
      expect(message).toMatchObject({ from_id: SYSTEM.id, body: '甲 把群主转让给了 乙', mentions_json: [{ id: '乙', name: '乙' }], marks_json: { ownerTransfer: { from: { id: '甲', name: '甲' }, to: { id: '乙', name: '乙' } } } })
      expect(d.group.settled_at).toBeTruthy()
      expect(d.notices).toEqual(expect.arrayContaining([expect.objectContaining({ user_id: '乙', message_id: message.id, kind: 'mention', read_at: null })]))
    })
  },

  async '转让拒绝条件不改变角色和消息'(stores) {
    const { g, disabled, closedTo } = fixture(stores)
    const { group } = await g.create(owner, { name: '话题', memberIds: [member.id] })
    const state = () => stores[0].transaction(group.id, null, d => ({ roles: rolesIn(d), seq: Number(d.group.last_seq) }))
    // The refusal as someone reading Chinese is told it (an error's own message is English, for logs).
    const denied = async (person, input, expected) => {
      const before = await state()
      expect(before.roles).toEqual({ 甲: 'owner', 乙: 'member' })
      const error = await g.transfer(person, group.id, input).then(() => null, e => e)
      expect(error && { statusCode: error.statusCode, code: error.code, message: errorMessage(error, 'zh-CN') }).toMatchObject(expected)
      expect(await state()).toEqual(before)
    }
    await denied(owner, {}, { statusCode: 400, code: 'GROUP_INVALID', message: '请选择要转给谁' })
    await denied(owner, { to: owner.id }, { code: 'GROUP_TRANSFER_SELF' })
    await denied(owner, { to: outsider.id }, { code: 'GROUP_TRANSFER_NOT_MEMBER' })
    await g.update(owner, group.id, 'members', { remove: [member.id] })
    await denied(owner, { to: member.id }, { code: 'GROUP_TRANSFER_NOT_MEMBER' })
    await g.update(owner, group.id, 'members', { add: [member.id] })
    // 群功能没对他开放的人接了群主也管不了群：不转。
    closedTo.add(member.id)
    await denied(owner, { to: member.id }, { statusCode: 400, code: 'GROUP_TRANSFER_UNAVAILABLE', message: '群功能还没有对「乙」开放，不能接手群主' })
    closedTo.delete(member.id)
    disabled.add(member.id)
    await denied(owner, { to: member.id }, { code: 'GROUP_TRANSFER_DISABLED' })
    await denied(member, { to: owner.id }, { code: 'GROUP_TRANSFER_NOT_OWNER' })
    await stores[0].transaction(group.id, null, d => { d.group.archived_at = new Date() })
    await denied(owner, { to: member.id }, { code: 'GROUP_FORBIDDEN' })
    const projectGroups = fixture(stores, {
      accessible: async person => person.id === owner.id ? [{ project: { id: 'p', name: '项目' }, role: 'owner' }] : [],
      projectMembers: async () => [owner, member].map(person => ({ ...person, role: person.id === owner.id ? 'owner' : 'member' })),
    }).g
    const projectGroup = (await projectGroups.create(owner, { name: '项目群', projectId: 'p' })).group
    await expect(projectGroups.transfer(owner, projectGroup.id, { to: owner.id })).rejects.toMatchObject({ code: 'GROUP_TRANSFER_PROJECT' })
  },

  // 项目进了新人、群里有历史资料时，在项目群里点转让只是被拒绝：不替新人同步名单，也不把历史资料分享出去。
  async '项目群拒绝转让时不同步名单也不分享历史'(stores) {
    const project = { id: 'p', name: '项目' }, roster = [owner, member], shared = []
    const role = person => person.id === owner.id ? 'owner' : 'member'
    const { g } = fixture(stores, {
      accessible: async person => roster.some(p => p.id === person.id) ? [{ project, role: role(person) }] : [],
      projectMembers: async () => roster.map(person => ({ ...person, role: role(person) })),
      share: async (_, uri, person) => { shared.push(person.id); return { uri, title: '条目' } },
    })
    const { group } = await g.create(owner, { name: '项目群', projectId: project.id, memberIds: [member.id] })
    // 装着整个项目的老式项目群：项目里来了人就自动进群。
    await withoutOwnList(stores[0], group.id)
    await g.send(owner, group.id, { kind: 'message', body: '资料', attachments: [{ uri: 'uri' }], requestId: 'entry' })
    await g.detail(owner, group.id)
    shared.length = 0
    roster.push(other)
    await expect(g.transfer(owner, group.id, { to: member.id })).rejects.toMatchObject({ statusCode: 400, code: 'GROUP_TRANSFER_PROJECT' })
    expect(shared).toEqual([])
    // 真去看群的时候才同步：这条用例不是因为本来就不会分享才过的。
    await g.detail(owner, group.id)
    expect(shared).toEqual([other.id])
  },

  // The record of a handover is kept as what happened: a member reading in Chinese and one reading in English each read
  // it, and the group list's last line, in their own language; the words kept with it are those of whoever handed it over.
  async '中英两位成员看同一条转让记录，各自看到自己的语言'(stores) {
    const { g, r } = fixture(stores)
    const english = { ...other, locale: 'en' }
    const { group } = await g.create(owner, { name: '话题', memberIds: [member.id, other.id] })
    await g.transfer(owner, group.id, { to: member.id })
    const record = async person => (await r.detail(person, group.id, { peek: true })).messages.at(-1)
    expect(await record(member)).toMatchObject({ system: true, from: '搭子', fromId: SYSTEM.id, body: '甲 把群主转让给了 乙' })
    expect(await record(english)).toMatchObject({ system: true, from: 'Dazi', fromId: SYSTEM.id, body: '甲 handed the group over to 乙.' })
    const lastLine = async person => (await r.list(person, { all: true })).groups.find(x => x.id === group.id).lastSnippet
    expect(await lastLine(member)).toBe('甲 把群主转让给了 乙')
    expect(await lastLine(english)).toBe('甲 handed the group over to 乙.')
    const kept = to => stores[0].transaction(group.id, null, d => d.messages.find(m => m.marks_json?.ownerTransfer?.to?.id === to))
    expect(await kept(member.id)).toMatchObject({ body: '甲 把群主转让给了 乙', marks_json: { event: { type: 'groups.event.ownerTransferred', params: { from: '甲', to: '乙' } } } })
    // Handed on by someone reading in English, the words kept are English; a Chinese reader still reads Chinese.
    await r.transfer({ ...member, locale: 'en' }, group.id, { to: other.id })
    expect((await kept(other.id)).body).toBe('乙 handed the group over to 丙.')
    expect(await record(owner)).toMatchObject({ body: '乙 把群主转让给了 丙' })
  },

  async '两个连接读到转让后的角色'(stores) {
    const { g, r } = fixture(stores)
    const { group } = await g.create(owner, { name: '话题', memberIds: [member.id] })
    await g.transfer(owner, group.id, { to: member.id })
    expect((await r.detail(member, group.id)).group.myRole).toBe('owner')
  }
}
