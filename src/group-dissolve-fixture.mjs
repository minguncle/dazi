import { expect, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { createGroups } from '../server/groups.mjs'
import { createGroupGoals } from '../server/group-goals.mjs'
import { SYSTEM } from '../server/system-identity.mjs'
import { errorMessage } from '../server/i18n/index.mjs'
import { renderEvent } from '../server/system-events.mjs'
import { withoutOwnList } from './group-picked-fixture.mjs'

// These people read Potluck in Chinese (their own choice): what the server keeps and says for them is in Chinese.
const who = id => ({kind:'user', id, name:id, locale:'zh-CN'})
// A refusal as someone reading Chinese is told it (an error's own message is English, for logs).
const inChinese = promise => promise.then(() => null, error => ({statusCode:error.statusCode, code:error.code, message:errorMessage(error, 'zh-CN')}))
const [owner, member, viewer, outsider] = ['甲','乙','丙','丁'].map(who)
const project = {id:'p', name:'项目'}
const goal = {title:'目标', agent:'claude', session:'会话'}
const fileId = 'a'.repeat(32)

function fixture(stores, notifyPersonal, more = {}) {
  const roles = new Map([[owner.id,'owner'],[member.id,'owner'],[viewer.id,'viewer']])
  const options = { identity:{getUser:async id => who(id)},
    accessible:async p => roles.has(p.id) ? [{project, role:roles.get(p.id)}] : [],
    projectRosters:async () => new Map([[project.id, [...roles].map(([id,role]) => ({id,name:id,role}))]]),
    fileMeta:async () => ({fileId,fileName:'原件'}), goalsEnabled:true, notifyPersonal, ...more }
  const [g,r] = stores.map(store => createGroups({...options, store}))
  return {g,r,roles, goals:createGroupGoals({groups:g, enabled:true})}
}

// A project group as it was opened before 2026-11-27: without a list of its own, it holds everyone the project reaches.
async function legacyProjectGroup(stores, g) {
  const {group} = await g.create(owner, {name:'项目群', projectId:project.id})
  await withoutOwnList(stores[0], group.id)
  return {group}
}

export const dissolutionCases = {
  async '解散权限、项目名单快照与项目群重建'(stores) {
    const notify = vi.fn()
    const {g,r,roles} = fixture(stores, notify)
    const create = memberIds => g.create(owner, {name:'项目群', projectId:project.id, memberIds})
    const {group} = await create([member.id,viewer.id])
    expect(group.canDissolve).toBe(true)
    const id = group.id
    expect((await r.list(member)).groups[0].canDissolve).toBe(false)
    const dissolve = p => r.dissolve(p, id, {name:group.name})
    const denied = {statusCode:403, code:'GROUP_DISSOLVE_NOT_OWNER', message:'只有群主能解散群'}
    await expect(inChinese(dissolve(member))).resolves.toMatchObject(denied)
    roles.set(owner.id, 'member')
    await expect(inChinese(dissolve(owner))).resolves.toMatchObject(denied)
    roles.set(owner.id, 'owner')
    await g.send(owner, id, {body:'旧历史', requestId:randomUUID()})
    await expect(dissolve(owner)).resolves.toMatchObject({notified:2})
    expect(notify.mock.calls.map(([p]) => [p.id,p.role])).toEqual([[member.id,'owner'],[viewer.id,'viewer']])
    roles.delete(viewer.id)
    await expect(r.detail(viewer, id)).rejects.toMatchObject({code:'GROUP_DISSOLVED'})
    const next = (await create([member.id])).group
    expect(next.id).not.toBe(id)
    expect((await r.detail(owner, next.id)).messages).toEqual([])
    await g.dissolve(owner, next.id, {name:next.name})
    const auto = await r.announce(project,{body:'提醒', requestId:randomUUID()})
    expect(auto.opened).toBe(true)
    expect(auto.groupId).not.toBe(next.id)
    expect((await g.detail(owner, auto.groupId)).group.canDissolve).toBe(false)
    await expect(inChinese(g.dissolve(owner, auto.groupId, {name:project.name}))).resolves.toMatchObject({
      statusCode:403, code:'GROUP_DISSOLVE_SYSTEM', message:'这个群是搭伙自动开的项目群，不能解散；不想被打扰可以设为免打扰'})
  },

  async '解散前检查、历史保留与所有群入口隔离'(stores, history) {
    const {g,r,goals} = fixture(stores)
    const input = {name:'话题', memberIds:[member.id,viewer.id], requestId:'重试'}
    const {group:{id}} = await g.create(owner, input)
    const dissolve = (p, name=input.name) => r.dissolve(p, id, {name})
    await expect(dissolve(member, '错')).rejects.toMatchObject({statusCode:403,code:'GROUP_DISSOLVE_NOT_OWNER'})
    await g.remember(owner.id, fileId)
    await g.send(owner, id, {body:'附件', mentions:[member.id], attachments:[{fileId}], requestId:randomUUID()})
    const task = () => g.send(owner, id, {kind:'task', body:'工作', assignees:[member.id,viewer.id], requestId:randomUUID()})
    const t1 = (await task()).message.id, t2 = (await task()).message.id
    await goals.start(owner,id,goal)
    const before = await history(id, owner.id, fileId)
    await expect(dissolve(owner, '旧名')).rejects.toMatchObject({statusCode:400,code:'GROUP_DISSOLVE_NAME'})
    expect(await history(id, owner.id, fileId)).toEqual(before)
    await expect(dissolve(owner)).rejects.toMatchObject({statusCode:409,code:'GROUP_HAS_GOAL'})
    await goals.close(owner,id,{outcome:'done'})
    await expect(inChinese(dissolve(owner))).resolves.toMatchObject({statusCode:409,code:'GROUP_HAS_OPEN_TASKS', message:'群里还有 2 件没回报的活，先处理完或撤回再解散'})
    await g.mutate(owner,id,t1,'recall')
    await Promise.all([member, viewer].map(p => g.mutate(p,id,t2,'state',{state:'done',requestId:randomUUID()})))
    const people = [owner, member, viewer]
    const stamps = await Promise.all(people.map(p => r.stamp(p)))
    const saved = await history(id, owner.id, fileId)
    expect(saved).toMatchObject({members:3,states:4,uploads:1})
    expect(await dissolve(owner,' 话题 ')).toEqual({dissolved:true,group:{id,name:'话题'},notified:0})
    const after = await history(id, owner.id, fileId)
    expect(after).toMatchObject({...saved, messages:saved.messages+1, rev:saved.rev+1})
    for (const [i,p] of people.entries()) {
      for (const all of [true,false]) expect(await r.list(p,{all})).toEqual({available:true,groups:[]})
      expect(await r.jobs(p)).toEqual([])
      expect(await r.inbox(p)).toEqual([])
      expect(await r.inbox(p,{outcomes:true})).toEqual([])
      expect(await r.stamp(p)).not.toBe(stamps[i])
      expect(await r.stamp(p)).toBe(await r.stamp(outsider))
    }
    const denied = {statusCode:404,code:'GROUP_DISSOLVED',message:'这个群已解散'}
    for (const action of [() => r.detail(owner,id), () => r.send(member,id,{body:'消息'}),
      task, () => goals.start(owner,id,goal), () => r.update(owner,id,'leave'),
      () => r.update(owner,id,'members',{add:[outsider.id]}), () => dissolve(member),
      () => r.file(owner,id,fileId), () => r.open(member,id,t1)]) await expect(inChinese(action())).resolves.toMatchObject(denied)
    expect(await r.locate(t1)).toBe(id)
    await expect(r.detail(outsider,id)).rejects.toMatchObject({statusCode:404,code:'GROUP_NOT_FOUND'})
    expect(await goals.mine(owner)).toEqual({goals:[]})
    expect(await goals.tick()).toBe(0)
    expect((await g.create(owner,input)).group.id).not.toBe(id)
  },

  async '移交后的群主能解散，已离开成员无权查看，归档群拒绝解散'(stores) {
    const notify = vi.fn()
    const {g,r} = fixture(stores,notify)
    const {group} = await g.create(owner,{name:'移交',memberIds:[member.id]})
    await g.update(owner,group.id,'leave')
    expect((await r.detail(member,group.id)).group.canDissolve).toBe(true)
    expect(await g.dissolve(member,group.id,{name:'移交'})).toMatchObject({notified:0})
    await expect(r.detail(owner,group.id)).rejects.toMatchObject({code:'GROUP_NOT_FOUND'})
    expect(notify).not.toHaveBeenCalled()
    const solo = (await g.create(owner,{name:'独自归档'})).group
    await g.update(owner,solo.id,'leave')
    await expect(g.dissolve(owner,solo.id,{name:solo.name})).rejects.toMatchObject({statusCode:403,code:'GROUP_DISSOLVE_NOT_OWNER'})
    await expect(r.dissolve(outsider,solo.id,{name:solo.name})).rejects.toMatchObject({code:'GROUP_NOT_FOUND'})
  },

  async '多人派活原请求编号可重新建群'(stores) {
    const {g,r} = fixture(stores)
    const shared = () => g.shared(owner,[member,viewer],'派活',{requestId:'同一个请求'})
    const first = await shared()
    await g.mutate(owner,first.group.id,first.task,'recall')
    await g.dissolve(owner,first.group.id,{name:first.group.name})
    const second = await shared()
    expect(second.group.id).not.toBe(first.group.id)
    expect(second.task).not.toBe(first.task)
    expect(await shared()).toEqual(second)
    expect((await r.send(owner,second.group.id,{requestId:'同一个请求'})).message.id).toBe(second.task)
  },

  async '部分通知失败后按原快照重发'(stores) {
    const calls = []
    const log = vi.spyOn(console,'error').mockImplementation(() => {})
    try {
      // What each person is told is kept as an event; here it is put into the words a Chinese reader gets.
      const {g,r,roles} = fixture(stores, async (p,body,key) => {
        expect(renderEvent('en', body)).toBe('甲 dissolved the group “旧项目群”. Its messages and files are kept, but the group is no longer shown and nobody can post in it.')
        calls.push([p.id,renderEvent('zh-CN', body),key])
        // A read on the second connection must see the commit and take the lock.
        await expect(r.detail(who(p.id),id)).rejects.toMatchObject({code:'GROUP_DISSOLVED'})
        if (calls.length === 1) throw Error('模拟失败')
      })
      const {group:{id}} = await g.create(owner,{projectId:project.id,name:'旧项目群',memberIds:[member.id,viewer.id]})
      const body = '甲 解散了群「旧项目群」。历史消息和文件保留，但群不再显示，也不能再发消息。'
      const expected = [member,viewer].map(p => [p.id,body,`group-dissolved:${id}:${p.id}`])
      const dissolve = () => g.dissolve(owner,id,{name:'旧项目群'})
      expect(await dissolve()).toEqual({dissolved:true,group:{id,name:'旧项目群'},notified:1,failed:1})
      expect(calls).toEqual(expected)
      roles.delete(viewer.id)
      roles.set(outsider.id,'member')
      expect(await dissolve()).toEqual({dissolved:true,group:{id,name:'旧项目群'},notified:2,already:true})
      expect(calls).toEqual([...expected,...expected])
      expect(log).toHaveBeenCalledTimes(1)
    } finally { log.mockRestore() }
  },

  async '自建目标群结束目标并解散后，再开自建目标得到新群'(stores) {
    const {g,goals} = fixture(stores)
    const first = await goals.startSelf(owner,goal)
    await expect(g.dissolve(owner,first.group.id,{name:first.group.name})).rejects.toMatchObject({code:'GROUP_HAS_GOAL'})
    await goals.close(owner,first.group.id,{outcome:'done'})
    await g.dissolve(owner,first.group.id,{name:first.group.name})
    // The dissolved group handed back the request id it was opened under: the same id opens a new group.
    const second = await goals.startSelf(owner,goal)
    expect(second.group.id).not.toBe(first.group.id)
    expect(second.goal.state).toBe('running')
    expect((await g.list(owner,{all:true})).groups.map(x => x.id)).toEqual([second.group.id])
    await expect(goals.start(owner,first.group.id,goal)).rejects.toMatchObject({code:'GROUP_DISSOLVED'})
  },

  async '项目名单变了以后解散：按当下的名单通知，旧提醒和历史一样不动'(stores, history) {
    const notify = vi.fn(), share = vi.fn(async (_, uri) => ({uri, title:'条目'}))
    // With the roster cached as it is in production: what the group last saw of its people is half a minute old.
    const {g,roles} = fixture(stores, notify, {share, readEntry:async (_, uri) => ({uri, title:'条目', content:'内容'}), rosterTtlMs:30_000})
    // 11-27 以前开的项目群没有自己的名单，人按项目权限算：进项目就进群。这类群还在，照旧。
    const {group:{id,name}} = await legacyProjectGroup(stores, g)
    await g.send(owner,id,{body:'请看一下',mentions:[viewer.id],attachments:[{uri:'viking://p/沉淀/旧条目'}],requestId:randomUUID()})
    const attached = async () => (await g.detail(owner,id,{peek:'1'})).messages.map(m => m.attachments)
    const entries = await attached()
    share.mockClear()
    // 丙 leaves the project and 丁 joins before anyone opens the group again: the group has not caught up yet.
    roles.delete(viewer.id)
    roles.set(outsider.id,'member')
    const before = await history(id,owner.id,fileId)
    expect(before.unreadNotices).toBe(1)
    await expect(g.dissolve(member,id,{name})).rejects.toMatchObject({code:'GROUP_DISSOLVE_NOT_OWNER'})
    await expect(g.dissolve(owner,id,{name:'不对'})).rejects.toMatchObject({code:'GROUP_DISSOLVE_NAME'})
    expect(await history(id,owner.id,fileId)).toEqual(before)
    expect(await attached()).toEqual(entries)
    expect(await g.dissolve(owner,id,{name})).toMatchObject({notified:2})
    expect(await history(id,owner.id,fileId)).toEqual({...before, messages:before.messages+1, rev:before.rev+1})
    expect(share).not.toHaveBeenCalled()
    expect(notify.mock.calls.map(([p]) => p.id)).toEqual([member.id,outsider.id])
    await expect(g.detail(outsider,id)).rejects.toMatchObject({code:'GROUP_DISSOLVED'})
    await expect(g.detail(viewer,id)).rejects.toMatchObject({code:'GROUP_NOT_FOUND'})
  },

  async '进锁前还是负责人、现读名单里已经不是：不解散，群原样'(stores, history) {
    // What this person may open says owner; the roster read under the lock is newer and says otherwise.
    let listed = 'viewer'
    const notify = vi.fn()
    const {g,roles} = fixture(stores, notify, {projectRosters:async () => new Map([[project.id,
      [...roles].filter(([id]) => id !== owner.id || listed).map(([id,role]) => ({id,name:id,role:id === owner.id ? listed : role}))]])})
    const {group:{id,name}} = await g.create(owner,{name:'项目群',projectId:project.id,memberIds:[member.id,viewer.id]})
    const before = await history(id,owner.id,fileId)
    await expect(g.dissolve(owner,id,{name})).rejects.toMatchObject({statusCode:403,code:'GROUP_DISSOLVE_NOT_OWNER'})
    listed = null
    await expect(g.dissolve(owner,id,{name})).rejects.toMatchObject({statusCode:404,code:'GROUP_NOT_FOUND'})
    expect(await history(id,owner.id,fileId)).toEqual(before)
    expect(notify).not.toHaveBeenCalled()
    listed = 'owner'
    expect(await g.dissolve(owner,id,{name})).toMatchObject({dissolved:true,notified:2})
  },

  async '系统公告说过以后群被解散，同一事件重试正常结束，新事件开新群'(stores) {
    const {g,r} = fixture(stores)
    const {group} = await g.create(owner,{name:'项目群',projectId:project.id,memberIds:[member.id]})
    const said = await g.announce(project,{body:'口径冲突',mentions:[member.id],requestId:'冲突单:open'})
    expect(said).toMatchObject({groupId:group.id,opened:false})
    await g.dissolve(owner,group.id,{name:group.name})
    // The push had gone out but its ticket had not been stamped yet: the sweep tries the same event again.
    for (const service of [g,r]) {
      expect(await service.announce(project,{body:'口径冲突',mentions:[member.id],requestId:'冲突单:open'}))
        .toEqual({groupId:group.id,messageId:said.messageId,mentioned:said.mentioned,opened:false})
    }
    expect((await r.list(owner,{all:true})).groups).toEqual([])
    const next = await r.announce(project,{body:'提醒',mentions:[member.id],requestId:'冲突单:nudge',replyToId:said.messageId})
    expect(next.opened).toBe(true)
    expect(next.groupId).not.toBe(group.id)
    expect((await g.detail(owner,next.groupId)).messages.map(m => m.body)).toEqual(['提醒'])
  },

  async '系统公告重试时群正好被解散：先看没看到，写的时候撞上，仍按旧公告结束'(stores) {
    // The retry looks for the old line, sees a living group, and only then does the dissolving commit.
    let looks = 0
    const racing = {...stores[0], saidBeforeDissolved:async (...args) => looks++ ? stores[0].saidBeforeDissolved(...args) : null}
    const {g} = fixture([racing,stores[1]])
    const {group} = await g.create(owner,{name:'项目群',projectId:project.id,memberIds:[member.id]})
    const said = await g.announce(project,{body:'口径冲突',mentions:[member.id],requestId:'冲突单:open'})
    looks = 0
    await g.dissolve(owner,group.id,{name:group.name})
    looks = 0
    expect(await g.announce(project,{body:'口径冲突',mentions:[member.id],requestId:'冲突单:open'}))
      .toEqual({groupId:group.id,messageId:said.messageId,mentioned:said.mentioned,opened:false})
    expect(looks).toBe(2)
    expect((await g.list(owner,{all:true})).groups).toEqual([])
  },
}
