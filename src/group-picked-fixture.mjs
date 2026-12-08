// 项目群只进开群的人和选中的人（2026-11-27）：内存存储和 MySQL 存储跑同一组用例，两边说法要一样。
// 每条用例拿到两份存储（同一份数据的两个实例），一个实例写，另一个实例读。
import { expect, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { createGroups } from '../server/groups.mjs'
import { errorMessage } from '../server/i18n/index.mjs'
import { renderEvent, systemEvent } from '../server/system-events.mjs'

// These people read Dazi in Chinese (their own choice): what the server says to them is in Chinese.
const who = id => ({kind:'user', id, name:id, locale:'zh-CN'})
// A refusal as someone reading Chinese is told it (an error's own message is English, for logs).
const inChinese = promise => promise.then(() => null, error => ({statusCode:error.statusCode, code:error.code, message:errorMessage(error, 'zh-CN')}))
// 甲 负责项目；乙、丙 在项目里（丙 只读）；丁 之后才进项目；戊 一直不在项目里。
const [owner, member, viewer, newcomer, outsider] = ['甲','乙','丙','丁','戊'].map(who)
const project = {id:'p', name:'项目'}
const ids = list => list.map(p => p.id)

function fixture(stores, more = {}) {
  const roles = new Map([[owner.id,'owner'],[member.id,'member'],[viewer.id,'viewer']])
  // What a person is told on their own is kept as an event (heard); told has it in the words a Chinese reader gets.
  const told = [], heard = []
  const options = { identity:{getUser:async id => who(id)},
    accessible:async p => roles.has(p.id) ? [{project, role:roles.get(p.id)}] : [],
    projectRosters:async () => new Map([[project.id, [...roles].map(([id,role]) => ({id,name:id,role}))]]),
    fileMeta:async fileId => ({fileId,fileName:'原件'}),
    notifyPersonal:async (p, body, key) => { heard.push(body); told.push([p.id, renderEvent('zh-CN', body), key]) },
    ...more }
  const [g, r] = stores.map(store => createGroups({...options, store}))
  return {g, r, roles, told, heard}
}

/** A project group as it was opened before 2026-11-27: without a list of its own, it holds everyone the project reaches. */
export async function withoutOwnList(store, id) {
  await store.transaction(id, null, async d => {
    const meta = typeof d.group.meta_json === 'string' ? JSON.parse(d.group.meta_json) : {...d.group.meta_json}
    delete meta.picked
    d.group.meta_json = meta
  })
}

export const pickedCases = {
  async '项目群只进开群的人和选中的人，项目里的其他人看不到，新进项目的人也不会自动进'(stores) {
    const {g, r, roles} = fixture(stores)
    const quiet = await r.stamp(viewer)
    const {group} = await g.create(owner, {name:'项目群', projectId:project.id, memberIds:[member.id]})
    expect(group).toMatchObject({kind:'project', pickedOnly:true, memberCount:2})
    expect(ids((await r.detail(owner, group.id)).members)).toEqual([owner.id, member.id])
    await g.send(owner, group.id, {kind:'task', body:'活', assignees:[member.id], requestId:randomUUID()})
    // 丙 也在项目里，只是没被选：群列表、详情、提醒和水印里都没有这个群。
    expect((await r.list(viewer, {all:true})).groups).toEqual([])
    await expect(r.detail(viewer, group.id)).rejects.toMatchObject({statusCode:404})
    expect(await r.inbox(viewer, {unread:true})).toEqual([])
    expect(await r.stamp(viewer)).toBe(quiet)
    expect((await r.list(member, {all:true})).groups.map(x => [x.id, x.memberCount])).toEqual([[group.id, 2]])
    expect(await r.inbox(member, {unread:true})).toHaveLength(1)
    // 负责人和群内可写成员默认都能在群详情里看到项目里还没进群的人（只读成员看不到）；负责人设为仅负责人可拉后，普通成员不再看到这份名单。
    expect((await r.detail(owner, group.id)).addable).toEqual([{id:viewer.id, name:viewer.name}])
    expect((await r.detail(member, group.id)).addable).toEqual([{id:viewer.id, name:viewer.name}])
    await g.update(owner, group.id, 'patch', {inviteManagersOnly:true})
    expect(await r.detail(member, group.id)).not.toHaveProperty('addable')
    await expect(g.update(member, group.id, 'members', {add:[viewer.id]})).rejects.toMatchObject({statusCode:403, code:'GROUP_INVITE_RESTRICTED'})
    await g.update(owner, group.id, 'patch', {inviteManagersOnly:false})

    // 丁 刚进项目：不会自己进群，负责人拉了才进。
    roles.set(newcomer.id, 'member')
    expect((await r.list(newcomer, {all:true})).groups).toEqual([])
    await expect(r.detail(newcomer, group.id)).rejects.toMatchObject({statusCode:404})
    const seen = await r.detail(owner, group.id)
    expect(ids(seen.members)).toEqual([owner.id, member.id])
    expect(ids(seen.addable)).toEqual([viewer.id, newcomer.id])
    await g.update(owner, group.id, 'members', {add:[newcomer.id]})
    expect(ids((await r.detail(newcomer, group.id)).members)).toEqual([owner.id, member.id, newcomer.id])

    // 移出去就看不到，提醒和活也跟着没了；再拉回来照旧。
    await g.send(member, group.id, {kind:'task', body:'乙派的活', assignees:[owner.id], requestId:randomUUID()})
    expect(await r.jobs(member)).toHaveLength(1)
    await g.update(owner, group.id, 'members', {remove:[member.id]})
    await expect(r.detail(member, group.id)).rejects.toMatchObject({statusCode:404})
    expect(await r.inbox(member, {unread:true})).toEqual([])
    expect(await r.jobs(member)).toEqual([])
    await g.update(owner, group.id, 'members', {add:[member.id]})
    expect(ids((await r.detail(member, group.id)).members)).toEqual([owner.id, member.id, newcomer.id])

    // 离开项目就不在群里了，名单上有名字也一样。
    roles.delete(newcomer.id)
    await expect(r.detail(newcomer, group.id)).rejects.toMatchObject({statusCode:404})
    expect(ids((await r.detail(owner, group.id)).members)).toEqual([owner.id, member.id])
  },

  async '项目群只能选项目里的人：选了项目外的人整群不建，说清是谁'(stores) {
    const {g, r} = fixture(stores)
    await expect(inChinese(g.create(owner, {name:'项目群', projectId:project.id, memberIds:[member.id, outsider.id]})))
      .resolves.toMatchObject({statusCode:400, code:'GROUP_NOT_IN_PROJECT', message:'戊不在项目「项目」里：先把人加进项目，再拉进群'})
    // Asked for in English, the same refusal names them in English.
    const english = await g.create({...owner, locale:'en'}, {name:'项目群', projectId:project.id, memberIds:[member.id, outsider.id]}).then(() => null, e => e)
    expect([english.code, errorMessage(english, 'en')]).toEqual(['GROUP_NOT_IN_PROJECT', "戊 isn't in the project “项目”. Add them to the project first, then bring them into the group."])
    expect((await r.list(owner, {all:true})).groups).toEqual([])
    // 谁也没选：群里只有开群的人自己。
    const {group} = await g.create(owner, {name:'项目群', projectId:project.id})
    expect(group).toMatchObject({memberCount:1, pickedOnly:true})
    await expect(g.update(owner, group.id, 'members', {add:[outsider.id]})).rejects.toMatchObject({statusCode:400, code:'GROUP_NOT_IN_PROJECT'})
    expect(ids((await r.detail(owner, group.id)).members)).toEqual([owner.id])
  },

  async '项目已经有群时负责人再开群：自己和选的人进那个群，不另开一个'(stores) {
    const {g, r, roles} = fixture(stores)
    const first = (await g.create(owner, {name:'项目群', projectId:project.id, memberIds:[member.id]})).group
    // 丁 刚当上负责人，看不到这个群，于是又点了开群。
    roles.set(newcomer.id, 'owner')
    const again = (await r.create(newcomer, {name:'另开一个', projectId:project.id, memberIds:[viewer.id]})).group
    expect(again.id).toBe(first.id)
    expect(ids((await g.detail(owner, first.id)).members)).toEqual([owner.id, member.id, viewer.id, newcomer.id])
    // 同一个人再点一次（比如头一次的回复丢了），还是那个群、那些人。
    expect((await r.create(newcomer, {name:'另开一个', projectId:project.id, memberIds:[viewer.id]})).group.id).toBe(first.id)
    expect(ids((await g.detail(owner, first.id)).members)).toEqual([owner.id, member.id, viewer.id, newcomer.id])
    expect((await g.list(owner, {all:true})).groups.map(x => x.id)).toEqual([first.id])
  },

  async '11-27 以前开的项目群没有自己的名单：照旧按项目权限算人'(stores) {
    const {g, r, roles} = fixture(stores)
    const {group} = await g.create(owner, {name:'项目群', projectId:project.id})
    await withoutOwnList(stores[0], group.id)
    roles.set(newcomer.id, 'member')
    expect(ids((await r.detail(newcomer, group.id)).members)).toEqual([owner.id, member.id, viewer.id, newcomer.id])
    const listed = (await r.list(viewer, {all:true})).groups
    expect(listed.map(x => [x.id, x.memberCount])).toEqual([[group.id, 4]])
    expect(listed[0]).not.toHaveProperty('pickedOnly')
    // 丁 看过群、设过免打扰，群上留了他的一行；离开项目以后，这一行不能当成进群的凭据。
    await r.update(newcomer, group.id, 'prefs', {muted:true})
    roles.delete(newcomer.id)
    await expect(r.detail(newcomer, group.id)).rejects.toMatchObject({statusCode:404})
    await expect(g.send(newcomer, group.id, {kind:'message', body:'还能说话吗', requestId:randomUUID()})).rejects.toMatchObject({statusCode:404})
    expect(ids((await r.detail(owner, group.id)).members)).toEqual([owner.id, member.id, viewer.id])
  },

  async '搭子自己开的项目群照旧全项目都在，只提醒被点名的人'(stores) {
    const {g, r, roles, told} = fixture(stores)
    roles.set(newcomer.id, 'member')
    const opened = await g.announce(project, {body:'【口径对不上】哪个对？', mentions:[member.id], requestId:'conflict-open:1'})
    expect(opened.opened).toBe(true)
    // 口径冲突的设计如此（docs/design/fact-conflicts.zh-CN.md 第 7 节）：项目里的人都看得到，没被点名的不打扰。
    expect(ids((await r.detail(viewer, opened.groupId, {peek:'1'})).members)).toEqual([owner.id, member.id, viewer.id, newcomer.id])
    expect((await r.list(viewer, {all:true})).groups[0]).not.toHaveProperty('pickedOnly')
    expect(await r.inbox(viewer, {unread:true})).toEqual([])
    expect(await r.inbox(member, {unread:true})).toHaveLength(1)
    expect(told).toEqual([])
  },

  async '人开的项目群里搭子点到群外的人：单独告诉他，不拉进群'(stores) {
    const {g, r, roles, told, heard} = fixture(stores)
    roles.set(newcomer.id, 'member')
    const {group} = await g.create(owner, {name:'项目群', projectId:project.id, memberIds:[member.id]})
    const first = await g.announce(project, {body:'【口径对不上】哪个对？', mentions:[member.id], requestId:'conflict-open:1'})
    expect(first).toMatchObject({groupId:group.id, opened:false})
    expect(await r.inbox(member, {unread:true})).toHaveLength(1)
    expect(told).toEqual([])
    // 第二张冲突单点到 丁：他在项目里，但不在这个群里。
    const second = await r.announce(project, {body:'【口径对不上】另一处', mentions:[newcomer.id], requestId:'conflict-open:2'})
    expect(second).toMatchObject({groupId:group.id, opened:false})
    expect(told).toEqual([[newcomer.id, '搭子在项目「项目」的群里点了你的名（你不在这个群里，所以单独发给你）：\n【口径对不上】另一处', 'conflict-open:2:丁']])
    // Kept as an event: someone reading in English is told in English, and the line itself is as 搭子 said it.
    expect(renderEvent('en', heard[0])).toBe("Dazi mentioned you in the group of the project “项目” (you're not in that group, so this is sent to you on its own):\n【口径对不上】另一处")
    await expect(r.detail(newcomer, group.id)).rejects.toMatchObject({statusCode:404})
    expect(await r.inbox(newcomer, {unread:true})).toEqual([])
    // 同一句重试：群里不多说一句；单独那条用同一个请求编号，消息库按编号只存一次。
    const retry = await g.announce(project, {body:'【口径对不上】另一处', mentions:[newcomer.id], requestId:'conflict-open:2'})
    expect(retry).toMatchObject({messageId:second.messageId, opened:false})
    expect(told.map(t => t[2])).toEqual(['conflict-open:2:丁', 'conflict-open:2:丁'])
    expect((await r.detail(owner, group.id)).messages.map(m => m.body)).toEqual(['【口径对不上】哪个对？', '【口径对不上】另一处'])
    // A line 搭子 says as an event (any will do; this one is short) reaches everyone in their own words: in the group,
    // and in what is told on its own to someone outside it.
    await r.announce(project, {event:systemEvent('groups.event.reportDone'), mentions:[newcomer.id], requestId:'conflict-open:3'})
    expect([renderEvent('zh-CN', heard.at(-1)), renderEvent('en', heard.at(-1))]).toEqual([
      '搭子在项目「项目」的群里点了你的名（你不在这个群里，所以单独发给你）：\n已完成',
      "Dazi mentioned you in the group of the project “项目” (you're not in that group, so this is sent to you on its own):\nDone"])
    expect((await r.detail(owner, group.id, {peek:'1'})).messages.at(-1).body).toBe('已完成')
    expect((await r.detail({...member, locale:'en'}, group.id, {peek:'1'})).messages.at(-1).body).toBe('Done')
  },

  async '单独告诉没成功时这句算没说完，重试时群里不重复说'(stores) {
    let failures = 1
    const told = []
    const {g, r, roles} = fixture(stores, {notifyPersonal:async (p, body, key) => {
      if (failures-- > 0) throw new Error('通知暂不可用')
      told.push([p.id, key])
    }})
    roles.set(newcomer.id, 'member')
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await g.create(owner, {name:'项目群', projectId:project.id, memberIds:[member.id]})
      const said = {body:'【口径对不上】哪个对？', mentions:[member.id, newcomer.id], requestId:'conflict-open:9'}
      await expect(g.announce(project, said)).rejects.toMatchObject({statusCode:503, code:'GROUP_NOTIFY_FAILED'})
      const again = await r.announce(project, said)
      expect(told).toEqual([[newcomer.id, 'conflict-open:9:丁']])
      expect((await r.detail(owner, again.groupId)).messages.filter(m => m.body === said.body)).toHaveLength(1)
      expect(await r.inbox(member, {unread:true})).toHaveLength(1)
      expect(log).toHaveBeenCalledTimes(1)
    } finally { log.mockRestore() }
  },

  async '选人开的项目群解散时只告诉群里的人'(stores) {
    const {g, r, roles, told} = fixture(stores)
    const {group} = await g.create(owner, {name:'项目群', projectId:project.id, memberIds:[member.id]})
    roles.set(newcomer.id, 'member')
    expect(await g.dissolve(owner, group.id, {name:group.name})).toMatchObject({dissolved:true, notified:1})
    expect(told.map(t => t[0])).toEqual([member.id])
    await expect(r.detail(member, group.id)).rejects.toMatchObject({code:'GROUP_DISSOLVED'})
    await expect(r.detail(viewer, group.id)).rejects.toMatchObject({code:'GROUP_NOT_FOUND'})
  },
}
