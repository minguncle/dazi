// @vitest-environment node
import { testDatabase } from './test/mysql-database.mjs'
import { createMessageStore, migrateMessages } from '../server/messages.mjs'
import { SYSTEM } from '../server/system-identity.mjs'
import { dissolutionCases } from './group-dissolve-fixture.mjs'
import { transferCases } from './group-transfer-fixture.mjs'
import { pickedCases } from './group-picked-fixture.mjs'
import { checkGroupHistory } from './group-history-fixture.mjs'
import { it, expect } from 'vitest'
import mysql from 'mysql2/promise'
import dotenv from 'dotenv'
import { createHash, randomUUID } from 'node:crypto'
import { createGroups, createGroupStore, migrateGroups } from '../server/groups.mjs'
import { createGroupGoals } from '../server/group-goals.mjs'
import { checkSeatCalls, checkDissolvedSeatCalls } from './test/seat-call-cases.mjs'
import { errorMessage } from '../server/i18n/index.mjs'
import { isEvent, renderEvent } from '../server/system-events.mjs'

// A refusal's words as someone reading Chinese is told them (an error's own message is English, for logs).
const zh = promise => promise.then(() => null, error => errorMessage(error, 'zh-CN'))

const databaseTest = it.skipIf(process.env.RUN_KB_PROJECT_DB_TEST !== 'true')

async function withDatabase(check) {
  if (process.env.KB_PROJECT_TEST_ENV) dotenv.config({path:process.env.KB_PROJECT_TEST_ENV,quiet:true})
  const opts={host:process.env.MYSQL_HOST||'127.0.0.1',port:Number(process.env.MYSQL_PORT||3306),user:process.env.MYSQL_USER||'root',password:process.env.MYSQL_PASSWORD||''}
  const db=testDatabase('groups_test'), admin=await mysql.createConnection(opts)
  const pools=[]
  try {
    await admin.query('CREATE DATABASE '+db+' CHARACTER SET utf8mb4')
    // These people read Dazi in Chinese (their own choice): what the server says to them is in Chinese.
    const who=id=>({id,name:id,kind:'user',locale:'zh-CN'}), people=['a','b','c'].map(who)
    for(let i=0;i<2;i++)pools.push(mysql.createPool({...opts,database:db,connectionLimit:4}))
    await migrateGroups(pools[0]); await migrateGroups(pools[1])
    await check(pools,people,who)
  } finally {
    await Promise.all(pools.map(p=>p.end()))
    try { await admin.query('DROP DATABASE IF EXISTS '+db) } finally { await admin.end() }
  }
}

databaseTest('MySQL 只取已到重试时间的未解散群，按时间排序并限制数量', () =>
  withDatabase(async ([pool], people, who) => {
    const store = createGroupStore(pool)
    const groups = createGroups({ store, identity: { getUser: async id => who(id) } })
    const nowIso = '2026-12-09T05:00:00.000Z'
    async function groupWith(shareRetry, dissolved = false) {
      const { group: { id } } = await groups.create(people[0], { name: '待补测试', memberIds: ['b'] })
      await store.transaction(id, null, d => {
        d.group.meta_json = shareRetry ? { shareRetry } : {}
        if (dissolved) d.group.dissolved_at = new Date()
      })
      return id
    }
    const due = await groupWith({ attempts: 1, nextAt: nowIso })
    const first = await groupWith({ attempts: 0, nextAt: '2026-12-09T04:59:59.999Z' })
    await groupWith({ attempts: 0, nextAt: '2026-12-09T05:00:00.001Z' })
    await groupWith({ attempts: 0, nextAt: nowIso }, true)
    await groupWith({ attempts: 5, gaveUpAt: nowIso })
    await groupWith(null)
    expect(await store.shareRetryDue(nowIso, 5)).toEqual([first, due])
    expect(await store.shareRetryDue(nowIso, 1)).toEqual([first])
  }), 120000)

databaseTest('serializes writes, retries, membership and competing notice claims across two pools', () =>
  withDatabase(async (pools,people,who) => {
    const roles = new Map(people.map(p=>[p.id,'owner']))
    const [x,y]=pools.map(pool=>createGroups({store:createGroupStore(pool),identity:{getUser:async id=>who(id)},
      accessible:async person=>roles.has(person.id)?[{project:{id:'p',name:'项目'},role:roles.get(person.id)}]:[],projectMembers:async()=>people.filter(p=>roles.has(p.id)).map(p=>({...p,role:roles.get(p.id)})),fileMeta:async fileId=>({fileId,fileName:'原件'}),openFile:async()=>({name:'原件'})}))
    const project=await Promise.all([x,y].map(g=>g.create(people[0],{name:'群',projectId:'p',memberIds:['b','c']})))
    expect(project[0].group.id).toBe(project[1].group.id)
    const projectStamp=await x.stamp(people[0])
    roles.set('c','viewer')
    expect(await y.stamp(people[0])).not.toBe(projectStamp)
    await expect(x.send(people[2],project[0].group.id,{kind:'message',body:'hi',requestId:'viewer'})).rejects.toMatchObject({statusCode:403})
    const [first,retry]=await Promise.all([x,y].map(g=>g.shared(people[0],people.slice(1),'任务',{requestId:'same'})))
    expect(retry).toEqual(first)
    const id=first.group.id, mid=first.task
    const visible = (await x.list(people[1])).groups
    expect(visible.find(g=>g.id===id)).toMatchObject({memberCount:3,unread:1,openForMe:1,openTotal:2,lastSnippet:'a 派活：任务'})
    // 「派给我」只数派给本人的活：同一件再派给他的席位（agent 不空），群里在办的多一件，他的派给我不变
    await pools[0].execute(`INSERT INTO kb_group_task_states (message_id,user_id,group_id,user_name,agent,state,note,attachments_json,updated_at)
      SELECT message_id,user_id,group_id,user_name,'codex',state,note,attachments_json,updated_at FROM kb_group_task_states WHERE message_id=? AND user_id=? AND agent=''`,[mid,people[1].id])
    expect((await x.list(people[1])).groups.find(g=>g.id===id)).toMatchObject({openForMe:1,openTotal:3})
    // 删掉这行副本，后面两份本人指派做完就结案的前提不变（12-03 流水线 9669 的 test_mysql 就挂在没删上）
    await pools[0].execute(`DELETE FROM kb_group_task_states WHERE message_id=? AND user_id=? AND agent='codex'`,[mid,people[1].id])
    expect((await x.list(people[1])).groups.find(g=>g.id===id)).toMatchObject({openForMe:1,openTotal:2})
    expect(visible.find(g=>g.kind==='project')).toMatchObject({memberCount:3,myRole:'owner'})
    const before = await x.stamp(people[1])
    expect(before).toBe(await y.stamp(people[1]))
    await x.update(people[1],id,'prefs',{muted:true})
    expect(await y.stamp(people[1])).not.toBe(before)
    const claims=await Promise.all([x,y].map((g,i)=>g.inbox(people[1],{claim:true,holder:'session'+i})))
    expect(claims.flat().map(m=>m.id)).toEqual([mid])
    await Promise.all([x,y].map((g,i)=>g.mutate(people[i+1],id,mid,'state',{state:'done',requestId:'answer'+i})))
    const updates=await Promise.all([x,y].map(g=>g.inbox(people[0],{claim:true,outcomes:true})))
    const detail=await x.detail(people[0],id)
    expect(detail.group).toMatchObject({settled:true,openTotal:0})
    expect((await y.list(people[0])).groups.some(g=>g.id===id)).toBe(false)
    expect((await y.list(people[0],{all:true})).groups.find(g=>g.id===id)).toEqual({ ...detail.group, replyForMe: 0 })
    expect(detail.messages.map(m=>m.seq)).toEqual([1,2,3])
    const [[settled]] = await pools[0].query('SELECT settled_at FROM kb_groups WHERE id=?',[id])
    await y.mutate(people[1],id,mid,'state',{state:'done',requestId:'answer0'})
    const [[replay]] = await pools[1].query('SELECT settled_at,last_seq FROM kb_groups WHERE id=?',[id])
    expect(replay).toMatchObject({settled_at:settled.settled_at,last_seq:3})
    expect(updates.flat()).toHaveLength(2)
    expect(await x.stamp(people[0])).toMatch(/^[a-f0-9]{16}$/)
    const fileId = '1'.repeat(32)
    await x.remember(people[0].id, fileId)
    const fileMessage = {kind:'message',body:'原件',attachments:[{fileId}],requestId:'upload'}
    await expect(y.send(people[1],id,fileMessage)).rejects.toMatchObject({statusCode:404})
    await y.send(people[0],id,fileMessage)
    expect((await x.file(people[2],id,fileId)).name).toBe('原件')
    await x.update(people[0],id,'members',{remove:[people[2].id]})
    await expect(y.file(people[2],id,fileId)).rejects.toMatchObject({statusCode:404})
    await expect(y.open(people[2],id,mid)).rejects.toMatchObject({statusCode:404})
    await x.update(people[0],id,'leave')
    expect((await y.detail(people[1],id)).group.myRole).toBe('owner')
    await expect(y.detail(people[0],id)).rejects.toMatchObject({statusCode:404})
    await y.update(people[1],id,'leave')
    const [[archived]] = await pools[0].query('SELECT archived_at FROM kb_groups WHERE id=?',[id])
    expect(archived.archived_at).toBeInstanceOf(Date)
  }),120000)

databaseTest('limits detail reads and resolves old attachments and jobs in long or settled groups', () =>
  withDatabase(async ([writePool,readPool],people,who) => {
    let measuring = false
    let messageRows = 0
    const groupReads = []
    const connection = async () => {
      const c = await readPool.getConnection()
      const metered = method => async (sql,args) => {
        const result = await c[method](sql,args)
        if (measuring && /(?:FROM|JOIN)\s+kb_group_messages\b/i.test(sql)) messageRows += result[0].length
        if (measuring && /FROM kb_groups WHERE id=\? FOR UPDATE/i.test(sql)) groupReads.push(args[0])
        return result
      }
      return {
        end: () => c.release(), beginTransaction: () => c.beginTransaction(),
        rollback: () => c.rollback(), commit: () => c.commit(), execute: metered('execute'), query: metered('query'),
      }
    }
    const options = {
      identity:{getUser:async id => who(id)}, fileMeta:async fileId => ({fileId,fileName:'原件'}),
      openFile:async () => ({name:'原件'}), readEntry:async () => ({content:'资料'}), share:async (_,uri) => ({uri}),
    }
    const writer = createGroups({...options,store:createGroupStore(writePool)})
    const reader = createGroups({...options,store:createGroupStore(readPool,connection)})
    await checkGroupHistory(writer,reader,people,async read => {
      measuring = true
      try { return await read() } finally { measuring = false }
    })
    expect(messageRows).toBeGreaterThanOrEqual(50)
    expect(messageRows).toBeLessThan(70)
    console.info('361 条群消息，默认详情请求的消息表查询合计返回 %d 行', messageRows)

    const [owner,member] = people
    const settled = []
    for (let i = 0; i < 5; i++) {
      const job = await writer.shared(owner,[member],'核对',{requestId:'job-'+i})
      await writer.mutate(member,job.group.id,job.task,'state',{state:'done',requestId:'done-'+i})
      settled.push(job)
    }
    groupReads.length = 0
    measuring = true
    const latest = await reader.jobs(owner,{limit:2})
    expect(latest.map(j => j.id)).toEqual(settled.slice(-2).reverse().map(j => j.task))
    expect(groupReads.sort()).toEqual(latest.map(j => j.groupId).sort())
    groupReads.length = 0
    const prefix = settled[0].task.slice(0,12)
    expect((await reader.jobs(owner,{prefix,limit:2})).map(j => j.id)).toEqual([settled[0].task])
    expect(groupReads).toEqual([settled[0].group.id])
    groupReads.length = 0
    const open = await reader.jobs(owner,{open:true,limit:1})
    expect(open).toHaveLength(1)
    expect(open[0].open).toBe(1)
    expect(groupReads).toEqual([open[0].groupId])
    const closed = settled[0].group.id
    const before = await reader.stamp(owner)
    await writer.update(owner,closed,'prefs',{muted:true})
    expect(await reader.stamp(owner)).toBe(before)
    await writer.detail(owner,closed,{},'human')
    expect(await reader.stamp(owner)).not.toBe(before)
  }),120000)

databaseTest('同一毫秒的任务列表按群内序号与内存存储保持一致', () =>
  withDatabase(async ([pool], people, who) => {
    const roles = new Map(people.map(person => [person.id, 'owner']))
    const groups = createGroups({ store: createGroupStore(pool), identity: { getUser: async id => who(id) },
      accessible: async person => roles.has(person.id) ? [{ project: { id: 'p', name: '项目' }, role: roles.get(person.id) }] : [],
      projectMembers: async () => people.map(person => ({ ...person, role: roles.get(person.id) })) })
    const group = (await groups.create(people[0], { name: '同毫秒任务', projectId: 'p', memberIds: [people[1].id] })).group
    for (const body of ['第一件', '第二件', '第三件']) {
      await groups.send(people[0], group.id, { kind: 'task', body, assignees: [people[1].id], requestId: 'same-ms-' + body })
    }
    const at = new Date('2026-01-01T00:00:00.000Z')
    await pool.query('UPDATE kb_group_messages SET created_at=? WHERE group_id=? AND kind=\'task\'', [at, group.id])
    expect((await groups.jobs(people[0], { limit: 3 })).map(job => job.body)).toEqual(['第三件', '第二件', '第一件'])
  }), 120000)

databaseTest('adds the light-touch columns to older tables and keeps 已阅, faces, pats and pictures across pools', () =>
  withDatabase(async (pools,people,who) => {
    const make = pool => createGroups({store:createGroupStore(pool),identity:{getUser:async id=>who(id)},projectMembers:async()=>[],
      cards:async list=>new Map(list.map(p=>[p.id,{name:p.name,avatar:'face-'+p.id,bio:'',clients:[]}])),
      fileMeta:async fileId=>({fileId}),openFile:async()=>({})})
    const [owner,member,other] = people
    let [x,y] = pools.map(make)
    const id = (await x.create(owner,{name:'群',memberIds:[member.id,other.id]})).group.id
    const old = (await x.send(owner,id,{body:'旧消息',mentions:['all'],requestId:'old'})).message
    // A database from before this version: the columns are absent, and return empty once added.
    await pools[0].query('ALTER TABLE kb_groups DROP COLUMN meta_json')
    await pools[0].query('ALTER TABLE kb_group_messages DROP COLUMN marks_json')
    await Promise.all(pools.map(migrateGroups))
    ;[x,y] = pools.map(make)
    const before = (await y.detail(member,id,{peek:'1'})).messages.at(-1)
    expect(before).toMatchObject({id:old.id,reactions:[],receipt:{total:2,acked:0,canAck:true}})
    expect(before.mentionsAll).toBeUndefined()

    const stamp = await y.stamp(owner)
    await x.ack(member,id,old.id,'human')
    await y.inbox(other,{claim:true,holder:'codex:s'})
    await Promise.all([x,y].map(g=>g.react(member,id,old.id,{emoji:'🎉'},'human')))
    await y.react(other,id,old.id,{emoji:'🎉',fromAgent:'codex'},'agent')
    expect(await x.stamp(owner)).not.toBe(stamp)
    const seen = (await x.detail(owner,id,{peek:'1'})).messages.at(-1)
    expect(seen.receipt.people.map(p=>[p.id,p.by])).toEqual([[member.id,'human'],[other.id,'agent']])
    expect(seen.reactions).toMatchObject([{emoji:'🎉',count:2,people:[{id:member.id,by:'human'},{id:other.id,by:'agent',agent:'codex'}]}])
    expect((await y.list(owner)).groups[0]).toMatchObject({unread:0,mentions:0})

    const pats = await Promise.allSettled([x,y].map((g,i)=>g.pat(member,id,{userId:owner.id,requestId:'pat'+i},'human')))
    expect(pats.map(r=>r.status).sort()).toEqual(['fulfilled','rejected'])
    expect(pats.find(r=>r.status==='rejected').reason.code).toBe('GROUP_LIGHT_LIMIT')
    const fresh = (await x.send(owner,id,{body:'新消息',mentions:['all'],requestId:'new'})).message
    expect((await y.detail(member,id,{peek:'1'})).messages.map(m=>[Boolean(m.pat),Boolean(m.mentionsAll)]))
      .toEqual([[false,false],[true,false],[false,true]])
    expect(fresh.receipt.total).toBe(2)

    const png = Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),Buffer.alloc(64)])
    const {group} = await x.avatar(owner,id,{image:'data:image/png;base64,'+png.toString('base64')})
    const listed = (await y.list(member)).groups[0]
    expect(listed).toMatchObject({avatar:group.avatar,faces:[owner,member,other].map(p=>({id:p.id,name:p.name,avatar:'face-'+p.id}))})
    expect(Buffer.compare((await y.picture(other,id)).buffer,png)).toBe(0)
    await y.avatar(owner,id,{image:null})
    await expect(x.picture(member,id)).rejects.toMatchObject({code:'GROUP_NOT_FOUND'})
    expect((await x.list(member)).groups[0].avatar).toBeUndefined()
  }),120000)

databaseTest('lets 搭子 open a project group and speak in it once, from two instances at the same moment', () =>
  withDatabase(async (pools,people,who) => {
    const roles = new Map([['a','owner'],['b','member'],['c','viewer']]), project={id:'p',name:'项目'}
    const [x,y]=pools.map(pool=>createGroups({store:createGroupStore(pool),identity:{getUser:async id=>who(id)},
      accessible:async person=>roles.has(person.id)?[{project,role:roles.get(person.id)}]:[],projectMembers:async()=>people.map(p=>({...p,role:roles.get(p.id)}))}))
    const said={body:'【口径对不上】哪个对？',mentions:['b','c','nobody'],requestId:'conflict-open:1',marks:{conflict:{id:'1',event:'opened'}}}
    // Both instances notice the same conflict at once: one group, one message, whoever gets there first.
    const [first,second]=await Promise.all([x.announce(project,said),y.announce(project,said)])
    expect(second).toMatchObject({groupId:first.groupId,messageId:first.messageId})
    expect([first.opened,second.opened].filter(Boolean)).toHaveLength(1)
    expect((await x.list(people[0],{all:true})).groups).toMatchObject([{id:first.groupId,kind:'project',name:'项目',createdBy:{id:'dazi',name:'搭子'}}])
    const read=async(g,person)=>(await g.detail(person,first.groupId,{peek:'1'})).messages
    expect(await read(y,people[1])).toMatchObject([{id:first.messageId,from:'搭子',fromId:'dazi',system:true,conflict:{id:'1',event:'opened'},mentions:[{id:'b',name:'b'},{id:'c',name:'c'}]}])
    // In no particular order: what matters is which of them still wait for the person.
    const reminded=async(g,person)=>(await g.inbox(person,{unread:true})).map(m=>m.conflict?.event).sort()
    expect(await reminded(x,people[1])).toEqual(['opened']); expect(await reminded(y,people[2])).toEqual(['opened']); expect(await reminded(x,people[0])).toEqual([])
    // Nobody's unread count moves for what 搭子 says: the one it names sees the mention, the owner sees nothing new.
    const row=async(g,person)=>(await g.list(person,{all:true})).groups[0]
    expect(await row(x,people[0])).toMatchObject({unread:0,mentions:0}); expect(await row(y,people[1])).toMatchObject({unread:0,mentions:1})
    // The owner opening the group by hand afterwards finds the one 搭子 made.
    expect((await y.create(people[0],{name:'另起一个',projectId:'p'})).group.id).toBe(first.groupId)
    // The closing line ends the reminders of what was said before, also for someone the other instance reminded.
    await y.announce(project,{body:'还没定',mentions:['b'],requestId:'conflict-nudge:1',replyToId:first.messageId,marks:{conflict:{id:'1',event:'nudge'}}})
    expect(await reminded(x,people[1])).toEqual(['nudge','opened'])
    const closing=await x.announce(project,{body:'【已定】哪个对？',mentions:['c'],requestId:'conflict-close:1',replyToId:first.messageId,marks:{conflict:{id:'1',event:'settled'}},settles:['conflict-open:1','conflict-nudge:1','conflict-escalate:1'],quiet:true})
    expect(await reminded(y,people[1])).toEqual([]); expect(await reminded(y,people[2])).toEqual(['settled'])
    expect((await read(x,people[0])).map(m=>[m.conflict.event,m.replyToId??null])).toEqual([['opened',null],['nudge',first.messageId],['settled',first.messageId]])
    expect(await y.announce(project,{body:'【已定】哪个对？',requestId:'conflict-close:1'})).toMatchObject({messageId:closing.messageId,opened:false})
  }), 120000)

databaseTest('目标席位和任务表的新列在重复迁移后仍存在', () =>
  withDatabase(async ([pool]) => {
    await migrateGroups(pool)
    const [taskColumns] = await pool.query('SHOW COLUMNS FROM kb_group_task_states WHERE Field IN (\'claimed_at\',\'announced_at\',\'rehand_count\',\'again_pending\',\'handoff_pending\')')
    const [seatColumns] = await pool.query('SHOW COLUMNS FROM kb_group_goal_seats WHERE Field IN (\'handoff_pending\',\'waiting\')')
    expect(taskColumns.map(row => row.Field).sort()).toEqual(['again_pending', 'announced_at', 'claimed_at', 'handoff_pending', 'rehand_count'])
    expect(seatColumns.map(row => row.Field).sort()).toEqual(['waiting'])
  }), 120000)


databaseTest('老表没有新列时升级会补上，重复升级不报错', () =>
  withDatabase(async ([pool]) => {
    await pool.query("INSERT INTO kb_group_task_states (message_id,user_id,agent,group_id,user_name,state,note,attachments_json,updated_at) VALUES ('legacy','u','codex','g','用户','unread','',JSON_ARRAY(),NOW(3))")
    await pool.query('ALTER TABLE kb_group_task_states DROP COLUMN claimed_at, DROP COLUMN announced_at, DROP COLUMN rehand_count, DROP COLUMN again_pending, DROP COLUMN handoff_pending')
    await pool.query('ALTER TABLE kb_group_goal_seats DROP COLUMN waiting')
    await pool.query('ALTER TABLE kb_groups DROP COLUMN dissolved_at, DROP COLUMN dissolved_by')
    await migrateGroups(pool)
    await expect(migrateGroups(pool)).resolves.toBeUndefined()
    const [columns] = await pool.query("SHOW COLUMNS FROM kb_groups WHERE Field IN ('dissolved_at','dissolved_by')")
    expect(columns.map(c => c.Field).sort()).toEqual(['dissolved_at','dissolved_by'])
    const [[row]] = await pool.query("SELECT claimed_at,announced_at,rehand_count,again_pending,handoff_pending FROM kb_group_task_states WHERE message_id='legacy'")
    expect(row).toMatchObject({ claimed_at: null, announced_at: null, rehand_count: 0, again_pending: 0, handoff_pending: 0 })
    const [seatColumns] = await pool.query("SHOW COLUMNS FROM kb_group_goal_seats WHERE Field='waiting'")
    expect(seatColumns).toHaveLength(1)
  }), 120000)

for (const [name, check] of Object.entries(pickedCases)) databaseTest(name, () =>
  withDatabase(async pools => check(pools.map(pool => createGroupStore(pool)))), 120000)

for (const [name, check] of Object.entries(dissolutionCases)) databaseTest(name, () =>
  withDatabase(async pools => {
    const [pool] = pools
    await check(pools.map(pool => createGroupStore(pool)), async (id,uid,fileId) => {
      const [[counts]] = await pool.query(`SELECT rev,
        (SELECT COUNT(*) FROM kb_group_messages WHERE group_id=g.id) AS messages,
        (SELECT COUNT(*) FROM kb_group_task_states WHERE group_id=g.id) AS states,
        (SELECT COUNT(*) FROM kb_group_members WHERE group_id=g.id) AS members,
        (SELECT COUNT(*) FROM kb_group_notices WHERE group_id=g.id) AS notices,
        (SELECT COUNT(*) FROM kb_group_notices WHERE group_id=g.id AND read_at IS NULL) AS unreadNotices,
        (SELECT COUNT(*) FROM kb_group_uploads WHERE file_id=? AND user_id=?) AS uploads
        FROM kb_groups g WHERE id=?`, [fileId,uid,id])
      return counts
    })
  }), 120000)

for (const [name, check] of Object.entries(transferCases)) databaseTest(name, () =>
  withDatabase(async pools => check(pools.map(pool => createGroupStore(pool)))), 120000)

databaseTest('长成员编号的个人通知不改消息表，并发重发只存一次', () =>
  withDatabase(async ([x,y], [owner]) => {
    await migrateMessages(x)
    const [[column]] = await x.query("SHOW COLUMNS FROM kb_messages LIKE 'request_id'")
    expect(column.Type.toLowerCase()).toBe('varchar(128)')
    const recipient = {id:'u'.repeat(128),name:'乙',kind:'user'}
    const services = [x,y].map(pool => {
      const messages = createMessageStore(pool)
      return createGroups({store:createGroupStore(pool), identity:{getUser:async () => recipient},
        // Kept the way application.mjs keeps it: an event, with its words in the recipient's language.
        notifyPersonal:(p,body,requestId) => messages.add({id:randomUUID(), fromId:SYSTEM.id,fromName:SYSTEM.name,
          toId:p.id,toName:p.name,body:isEvent(body) ? renderEvent('zh-CN', body) : body,requestId,attachments:[],...(isEvent(body) ? {marks:{event:body}} : {})})})
    })
    const {group} = await services[0].create(owner,{name:'协作',memberIds:[recipient.id]})
    const result = await Promise.all(services.map(g => g.dissolve(owner,group.id,{name:group.name})))
    expect(result.map(r => r.notified)).toEqual([1,1])
    expect(result.filter(r => r.already)).toHaveLength(1)
    const [rows] = await x.query('SELECT request_id,to_id FROM kb_messages')
    expect(rows).toEqual([{request_id:`group-dissolved:${group.id}:${createHash('sha256').update(recipient.id).digest('hex')}`,to_id:recipient.id}])
    expect(rows[0].request_id.length).toBeLessThanOrEqual(128)
  }), 120000)

databaseTest('我来跟：派给 AI 席位、席位还没取走的活，本人接了也不替席位改成已读；两个实例读到的一样', () =>
  withDatabase(async (pools,people,who) => {
    const [x,y]=pools.map(pool=>createGroups({store:createGroupStore(pool),identity:{getUser:async id=>who(id)},goalsEnabled:true,
      accessible:async person=>people.some(p=>p.id===person.id)?[{project:{id:'p',name:'项目'},role:'owner'}]:[],projectMembers:async()=>people.map(p=>({...p,role:'owner'}))}))
    const [me,other]=people
    const goals=createGroupGoals({groups:x,enabled:true, allowLegacyOrdinary: true})
    const {group:{id}}=await x.create(me,{name:'席位派活',memberIds:[other.id]})
    await goals.start(me,id,{title:'收尾',doneWhen:'',agent:'claude',session:'s-claude',requestId:'goal',invite:[other.id]})
    await goals.join(other,id,{agent:'codex',session:'o-codex'})
    const {message:job}=await x.send(me,id,{kind:'task',body:'归 Codex',assignees:[{id:other.id,agent:'codex'}],fromAgent:'claude',requestId:'seat-job'})
    await y.lineAck(other,id,{threadId:`task:${job.id}`,lineKey:`${other.id}|codex`,claim:'take'},'human')
    for (const g of [x,y]) {
      const p=(await g.detail(me,id,{peek:'1'})).messages.find(m=>m.id===job.id).task.people.find(q=>q.id===other.id)
      expect(p).toMatchObject({agent:'codex',state:'unread'})
    }
  }), 120000)

databaseTest('席位点名自己的主人时，主人能按已阅；两个实例读到的一样', () =>
  withDatabase(async (pools,people,who) => {
    const [x,y]=pools.map(pool=>createGroups({store:createGroupStore(pool),identity:{getUser:async id=>who(id)},goalsEnabled:true,
      accessible:async person=>people.some(p=>p.id===person.id)?[{project:{id:'p',name:'项目'},role:'owner'}]:[],projectMembers:async()=>people.map(p=>({...p,role:'owner'}))}))
    const [me,other]=people
    const {group:{id}}=await x.create(me,{name:'席位来信',memberIds:[other.id]})
    await createGroupGoals({groups:x,enabled:true}).start(me,id,{title:'收尾',doneWhen:'',agent:'claude',session:'s-claude',requestId:'goal'})
    const {message:call}=await x.send(me,id,{body:'能只读登录新机器吗？',mentions:[me.id],fromAgent:'claude',requestId:'call'},'agent')
    const {message:said}=await y.send(me,id,{body:'我自己记一笔',mentions:[me.id],requestId:'self'},'human')
    const read=async g=>(await g.detail(me,id,{peek:'1'},'human')).messages
    for (const g of [x,y]) {
      const list=await read(g)
      expect(list.find(m=>m.id===call.id).receipt).toMatchObject({total:1,acked:0,canAck:true})
      expect(list.find(m=>m.id===said.id).receipt).toBeUndefined()
    }
    await expect(zh(x.ack(me,id,said.id,'human'))).resolves.toContain('没有提醒你')
    await y.ack(me,id,call.id,'human')
    expect((await read(x)).find(m=>m.id===call.id).receipt).toMatchObject({acked:1,mine:'human',canAck:false})
    expect((await x.list(me)).groups.find(g=>g.id===id)).toMatchObject({unread:0})
  }), 120000)

databaseTest('席位找主人：只算在跑目标里明确点名本人的普通消息，只有展示给本人的那几条才消；两个实例读到的一样', () =>
  withDatabase(async (pools,people,who) => {
    const [x,y]=pools.map(pool=>createGroups({store:createGroupStore(pool),identity:{getUser:async id=>who(id)},goalsEnabled:true,speechRoundLimit:100,speechPerHourLimit:100,
      accessible:async person=>people.some(p=>p.id===person.id)?[{project:{id:'p',name:'项目'},role:'owner'}]:[],projectMembers:async()=>people.map(p=>({...p,role:'owner'}))}))
    await checkSeatCalls({groups:[x,y],goals:createGroupGoals({groups:x,enabled:true}),owner:people[0],other:people[1]})
  }), 180000)

databaseTest('解散了的群不再有席位来信：不计数、不列出、不能已阅也不能报看过；两个实例读到的一样', () =>
  withDatabase(async (pools,people,who) => {
    const [x,y]=pools.map(pool=>createGroups({store:createGroupStore(pool),identity:{getUser:async id=>who(id)},goalsEnabled:true,
      accessible:async person=>people.some(p=>p.id===person.id)?[{project:{id:'p',name:'项目'},role:'owner'}]:[],projectMembers:async()=>people.map(p=>({...p,role:'owner'}))}))
    await checkDissolvedSeatCalls({groups:[x,y],goals:createGroupGoals({groups:x,enabled:true}),owner:people[0],other:people[1]})
  }), 120000)

databaseTest('MySQL 群消息检索：正文不含关键词但附件名含双引号时正常命中', () =>
  withDatabase(async (pools, people, who) => {
    const store = createGroupStore(pools[0])
    const service = createGroups({
      store,
      identity: { getUser: async id => who(id) },
      fileMeta: async fileId => ({ fileId, fileName: '群方案"终稿".pdf', title: '群文档', fileSize: 3 }),
      openFile: async () => ({ name: '群方案"终稿".pdf', size: 3, buffer: Buffer.from('PDF') }),
    })
    const { group } = await service.create(people[0], { name: '引号附件群', memberIds: ['b'] })
    const file = 'a'.repeat(32)
    await service.remember('b', file)
    const sent = await service.send(people[1], group.id, {
      kind: 'message',
      body: '请看附件',
      attachments: [{ fileId: file }],
      requestId: 'group-quote-att',
    }, 'human')
    const hits = await store.searchMessages([group.id], '群方案"终稿"', 10)
    expect(hits.map(m => m.id)).toEqual([sent.message.id])
  }), 120000)

databaseTest('MySQL 群消息检索：支持按实时发言人 ID 检索且主道优先于侧道，不误命中旧名', () =>
  withDatabase(async (pools, people, who) => {
    const store = createGroupStore(pools[0])
    const currentNames = new Map(people.map(p => [p.id, p.name]))
    const identity = {
      getUser: async id => {
        const base = who(id)
        return base ? { ...base, name: currentNames.get(id) ?? base.name } : null
      },
      usersNamed: async name => people
        .map(p => ({ ...p, name: currentNames.get(p.id) ?? p.name }))
        .filter(p => p.name === name),
      listUsers: async ({ q = '' } = {}) => people
        .map(p => ({ ...p, name: currentNames.get(p.id) ?? p.name }))
        .filter(p => !q || p.name.includes(q) || p.id.includes(q)),
    }
    const service = createGroups({ store, identity })
    const { group } = await service.create(people[0], { name: '发言人检索群', memberIds: ['b'] })
    const humanMsg = (await service.send(people[1], group.id, { kind: 'message', body: '正文不含人名的一句话', requestId: 'sender-human' }, 'human')).message
    const sideMsg = (await service.send(people[1], group.id, { kind: 'message', body: 'AI侧道正文也不含人名', fromAgent: 'claude', requestId: 'sender-side' }, 'agent')).message
    // b 改名为「新名发言人」后，搜新名命中其消息（主道在前），搜旧名 'b' 不再命中
    currentNames.set('b', '新名发言人')
    const resNew = await service.search(people[0], { q: '新名发言人', groupLimit: 10, messageLimit: 10 })
    expect(resNew.messages.map(m => m.id)).toEqual([humanMsg.id, sideMsg.id])
    expect(resNew.messages[0].from).toBe('新名发言人')
    const resOld = await service.search(people[0], { q: 'b', groupLimit: 10, messageLimit: 10 })
    expect(resOld.messages.some(m => m.id === humanMsg.id || m.id === sideMsg.id)).toBe(false)
  }), 120000)

databaseTest('MySQL 群提醒 remind：summaries 与 detail 均返回任务树分支最新他人进展，且不影响 lastSnippet', () =>
  withDatabase(async (pools, people, who) => {
    const [x, y] = pools.map(pool => createGroups({ store: createGroupStore(pool), identity: { getUser: async id => who(id) } }))
    const [owner, member, third] = people
    const { group: { id } } = await x.create(owner, { name: '分支提醒群', memberIds: [member.id, third.id] })
    const { message: task } = await x.send(owner, id, {
      kind: 'task',
      body: `@${member.name} 原任务第一句话`,
      assignees: [member.id, third.id],
      requestId: 'mysql-rem-t1',
    }, 'human')
    const { message: myReply } = await y.send(member, id, {
      kind: 'message',
      body: '我已开工',
      replyToId: task.id,
      fromAgent: 'antigravity',
      requestId: 'mysql-rem-r1',
    }, 'agent')
    const { message: feedback } = await x.send(owner, id, {
      kind: 'message',
      body: `@${member.name} 分支最新反馈请换zip\n\n—— 背景（给你的 AI 看）——\n内部排查`,
      replyToId: myReply.id,
      mentions: [member.id],
      fromAgent: 'claude',
      requestId: 'mysql-rem-f1',
    }, 'agent')
    await y.detail(member, id, {}, 'agent')
    const listed = (await x.list(member)).groups.find(g => g.id === id)
    expect(listed.lastSnippet).toBe(`Claude 知会：${feedback.say}`)
    expect(listed.remind).toMatchObject({
      key: `m${feedback.seq}`,
      from: owner.name,
      snippet: '分支最新反馈请换zip',
      thread: `task:${task.id}`,
    })
    const det = await y.detail(member, id, { peek: '1' }, 'human')
    // 上面只是 AI 读过群：本人的 @我 还在（口径第 36 条），提醒按点名算。
    expect(det.group.remind).toMatchObject({
      kind: 'mention',
      key: `m${feedback.seq}`,
      from: owner.name,
      snippet: '分支最新反馈请换zip',
      thread: `task:${task.id}`,
      messageId: feedback.id,
      seq: feedback.seq,
    })
    // 子任务多轮回复沿回复链归属，且管理员结项说明署名管理员而非被指派人
    const { message: sub } = await x.send(owner, id, {
      kind: 'task',
      body: 'MySQL 子任务',
      assignees: [third.id],
      replyToId: task.id,
      requestId: 'mysql-rem-sub',
    }, 'human')
    const { message: thirdReply } = await y.send(third, id, {
      kind: 'message',
      body: '子任务已开工',
      replyToId: sub.id,
      fromAgent: 'codex',
      requestId: 'mysql-rem-sub-r1',
    }, 'agent')
    const { message: ownerFollow } = await x.send(owner, id, {
      kind: 'message',
      body: '子任务记得补单测',
      replyToId: thirdReply.id,
      fromAgent: 'claude',
      requestId: 'mysql-rem-sub-r2',
    }, 'agent')
    const thirdListed = (await y.list(third)).groups.find(g => g.id === id)
    expect(thirdListed.remind).toMatchObject({
      kind: 'task',
      key: `m${ownerFollow.seq}`,
      from: owner.name,
      snippet: '子任务记得补单测',
      thread: `task:${task.id}`,
      messageId: ownerFollow.id,
      seq: ownerFollow.seq,
    })
  }), 120000)

databaseTest('MySQL 右侧通道 dismissLane（新表 kb_group_lane_dismissals）与 mutate(settle) 双池跨实例一致', () =>
  withDatabase(async (pools, people, who) => {
    const [x, y] = pools.map(pool => createGroups({
      store: createGroupStore(pool),
      identity: { getUser: async id => who(id) },
      goalsEnabled: true,
    }))
    const [owner, member, third] = people
    const { group: { id } } = await x.create(owner, { name: '通道落库群', memberIds: [member.id, third.id] })
    const { message: aiMsg } = await x.send(member, id, { body: '同步流水线日志', fromAgent: 'claude', requestId: 'mysql-lane-1' }, 'agent')
    const tid = aiMsg.thread

    // 个人级隐藏仅对 third 生效
    const selfRes = await y.dismissLane(third, id, { threadId: tid, on: true }, 'human')
    expect(selfRes.scope).toBe('self')
    expect((await x.detail(third, id, { peek: '1' })).laneDismissed[tid]).toMatchObject({ scope: 'self' })
    expect((await x.detail(owner, id, { peek: '1' })).laneDismissed[tid]).toBeUndefined()

    // 群主操作全群隐藏，另一个连接池可读到 group 水位；无 opId 撤回不删记录，带 opId 撤回后两池同时清除
    const groupRes = await x.dismissLane(owner, id, { threadId: tid, on: true }, 'human')
    expect(groupRes.scope).toBe('group')
    expect((await y.detail(member, id, { peek: '1' })).laneDismissed[tid]).toMatchObject({ scope: 'group' })
    const noOpRes = await y.dismissLane(owner, id, { threadId: tid, on: false, scope: 'group' }, 'human')
    expect(noOpRes.undone).toBe(false)
    expect((await x.detail(member, id, { peek: '1' })).laneDismissed[tid]).toMatchObject({ scope: 'group' })
    const undoRes = await y.dismissLane(owner, id, { threadId: tid, on: false, scope: 'group', opId: groupRes.opId }, 'human')
    expect(undoRes.undone).toBe(true)
    expect((await x.detail(member, id, { peek: '1' })).laneDismissed[tid]).toBeUndefined()

    // 任务存在他人未完成指派时，群主点收起自动降为 self；结项完成后跨池可见 open=0 且幂等
    const { message: tMsg } = await x.send(owner, id, {
      kind: 'task', body: '排查慢查询', assignees: [member.id], fromAgent: 'codex', requestId: 'mysql-settle-1',
    }, 'agent')
    const protectRes = await x.dismissLane(owner, id, { threadId: tMsg.thread, on: true }, 'human')
    expect(protectRes.scope).toBe('self')
    expect((await y.detail(member, id, { peek: '1' })).laneDismissed[tMsg.thread]).toBeUndefined()

    const settled = await y.mutate(owner, id, tMsg.id, 'settle', { outcome: 'done' }, 'human')
    expect(settled.message.task.open).toBe(0)
    expect(settled.message.task.settledOutcome).toBe('done')
    expect((await x.detail(member, id, { peek: '1' })).openTasks).toEqual([])
    expect((await x.mutate(owner, id, tMsg.id, 'settle', { outcome: 'done' }, 'human')).already).toBe(true)

    // 【必改 8】中段发言超过 30 条后续回复后，MySQL 仍按完整线程认定参与资格（与内存一致）且支持 opId 撤回校验
    const { message: longRoot } = await x.send(owner, id, { body: '长线程开头', fromAgent: 'claude', requestId: 'mysql-long-0' }, 'agent')
    await x.send(third, id, { body: '丙在中段插一句', replyToId: longRoot.id, fromAgent: 'codex', requestId: 'mysql-long-mid' }, 'agent')
    for (let i = 1; i <= 32; i++) {
      await x.send(owner, id, { body: `后续回复 ${i}`, replyToId: longRoot.id, fromAgent: 'claude', requestId: `mysql-long-${i}` }, 'agent')
    }
    const midDismiss = await y.dismissLane(third, id, { threadId: longRoot.thread, on: true }, 'human')
    expect(midDismiss.scope).toBe('group')
    expect(midDismiss.opId).toBeTruthy()
    const midUndo = await x.dismissLane(third, id, { threadId: longRoot.thread, on: false, opId: midDismiss.opId }, 'human')
    expect(midUndo.undone).toBe(true)
    expect((await y.detail(owner, id, { peek: '1' })).laneDismissed[longRoot.thread]).toBeUndefined()

    // 同一群存在多条（>=2）已结项任务且各自带旁道回复时，recentSettledTasks 多 ID 参数绑定正确且能取回各自最新进展
    const { message: tMsg2 } = await x.send(owner, id, {
      kind: 'task', body: '第二个已结项任务', assignees: [member.id], fromAgent: 'codex', requestId: 'mysql-settle-2',
    }, 'agent')
    await x.send(member, id, { body: '任务1旁道最新进展', replyToId: tMsg.id, fromAgent: 'claude', requestId: 'mysql-side-1' }, 'agent')
    await x.send(member, id, { body: '任务2旁道最新进展', replyToId: tMsg2.id, fromAgent: 'claude', requestId: 'mysql-side-2' }, 'agent')
    await y.mutate(owner, id, tMsg2.id, 'settle', { outcome: 'done' }, 'human')
    const multiDetail = await x.detail(owner, id, { peek: '1', limit: 2 })
    const bodies = [...(multiDetail.messages || []), ...(multiDetail.threadRoots || [])].map(m => m.body)
    expect(bodies).toContain('任务1旁道最新进展')
    expect(bodies).toContain('任务2旁道最新进展')
  }), 120000)

databaseTest('MySQL 催办卡与线上的「知道了」：催办标记存进 marks、只算被催人的 @我、别人未读不涨（SQL 口径）、限流跨池；知道了存新表 kb_group_line_acks 双池可见', () =>
  withDatabase(async (pools, people, who) => {
    const [x, y] = pools.map(pool => createGroups({ store: createGroupStore(pool), identity: { getUser: async id => who(id) } }))
    const [owner, member, third] = people
    const { group: { id } } = await x.create(owner, { name: '催办落库群', memberIds: [member.id, third.id] })
    const { message: task } = await x.send(owner, id, { kind: 'task', body: '出一版方案', assignees: [member.id], requestId: 'mysql-n-task' }, 'human')
    const { message: said } = await y.send(member, id, { body: '在做了', replyToId: task.id, requestId: 'mysql-n-said' }, 'human')
    for (const p of people) await x.update(p, id, 'read', { seq: said.seq }, 'human')
    const threadId = `task:${task.id}`, lineKey = `${member.id}|`
    const input = { userId: member.id, body: '这条线等你回一下。', threadId, lineKey, stopMessageId: said.id, since: Date.now() - 3600_000, requestId: 'mysql-n-1' }
    const { message: card } = await x.nudge(owner, id, input, 'human')
    expect(card.nudge).toMatchObject({ target: { id: member.id }, thread: threadId, lineKey, stopId: said.id })
    // 另一个池读得到催办标记
    expect((await y.detail(third, id, { peek: '1' })).messages.find(m => m.id === card.id).nudge.lineKey).toBe(lineKey)
    // 群列表走 SQL 数未读：被催的人只多一条 @我，旁人都不涨
    const row = async (g, p) => (await g.list(p)).groups.find(r => r.id === id)
    const target = await row(y, member), bystander = await row(y, third)
    expect([target.unread, target.mentions]).toEqual([0, 1])
    expect([bystander.unread, bystander.mentions]).toEqual([0, 0])
    // 同一条线 30 分钟一次：另一个池也拦
    await expect(y.nudge(owner, id, { ...input, requestId: 'mysql-n-2' }, 'human')).rejects.toMatchObject({ code: 'GROUP_LIGHT_LIMIT' })
    // 旁人不能替别人催（走数据库按事取消息和指派来核）
    await expect(y.nudge(third, id, { ...input, requestId: 'mysql-n-3' }, 'human')).rejects.toMatchObject({ statusCode: 403 })
    // 老表一列没多
    const [cols] = await pools[0].query("SHOW COLUMNS FROM kb_group_messages LIKE 'nudge'")
    expect(cols).toHaveLength(0)

    // 知道了：只有线主能点；x 池写、y 池读；存在新表里
    await expect(x.lineAck(owner, id, { threadId, lineKey, throughSeq: card.seq }, 'human')).rejects.toMatchObject({ statusCode: 403 })
    const ack = await x.lineAck(member, id, { threadId, lineKey, throughSeq: card.seq }, 'human')
    expect(ack.lineAcks[threadId][lineKey]).toMatchObject({ seq: card.seq, byId: member.id })
    expect((await y.detail(owner, id, { peek: '1' })).lineAcks[threadId][lineKey].seq).toBe(card.seq)
    // 手动勾一件（这件事里派活人补的一句）：派活人在 y 池勾，x 池读得到；取消后只剩整条线那一行
    const { message: more } = await x.send(owner, id, { body: '另外注意口径', replyToId: said.id, requestId: 'mysql-n-more' }, 'human')
    const item = await y.lineAck(owner, id, { threadId, lineKey, itemId: more.id }, 'human')
    expect(item.lineAcks[threadId][lineKey].items[more.id]).toMatchObject({ byId: owner.id })
    expect((await x.detail(third, id, { peek: '1' })).lineAcks[threadId][lineKey]).toMatchObject({ seq: card.seq, items: { [more.id]: { byId: owner.id } } })
    // 别的事里的消息（催办卡自己是另一件事）不能勾到这条线上：走数据库按事取消息来核
    await expect(y.lineAck(owner, id, { threadId, lineKey, itemId: card.id }, 'human')).rejects.toMatchObject({ statusCode: 400 })
    await x.lineAck(owner, id, { threadId, lineKey, itemId: more.id, on: false }, 'human')
    // 看过了：派活人在 x 池点，y 池读得到；线主不能替点；和「知道了」在同一张表里另占一行，不改表
    await expect(y.lineAck(member, id, { threadId, lineKey, seen: true, throughSeq: said.seq }, 'human')).rejects.toMatchObject({ statusCode: 403 })
    await expect(y.lineAck(third, id, { threadId, lineKey, seen: true, throughSeq: said.seq }, 'human')).rejects.toMatchObject({ statusCode: 403 })
    // 看到的位置得是线主在这件事里说的一句：派活人自己那句不认（走数据库按事取消息来核）
    await expect(x.lineAck(owner, id, { threadId, lineKey, seen: true, throughSeq: more.seq }, 'human')).rejects.toMatchObject({ statusCode: 400 })
    const seen = await x.lineAck(owner, id, { threadId, lineKey, seen: true, throughSeq: said.seq }, 'human')
    expect(seen.lineAcks[threadId][lineKey]).toMatchObject({ seq: card.seq, byId: member.id, items: {}, seen: { [owner.id]: { seq: said.seq } } })
    expect((await y.detail(third, id, { peek: '1' })).lineAcks[threadId][lineKey].seen).toMatchObject({ [owner.id]: { seq: said.seq } })
    await x.lineAck(owner, id, { threadId, lineKey, closed: true }, 'human')
    expect((await y.detail(member, id, { peek: '1' })).lineAcks[threadId][lineKey].closed.byId).toBe(owner.id)
    await y.lineAck(owner, id, { threadId, lineKey, closed: false }, 'human')
    expect((await x.detail(member, id, { peek: '1' })).lineAcks[threadId][lineKey].closed).toBeNull()
    const [rows] = await pools[0].query('SELECT thread_id, line_key, item_id, user_id FROM kb_group_line_acks WHERE group_id=? ORDER BY item_id', [id])
    expect(rows).toEqual([{ thread_id: threadId, line_key: lineKey, item_id: '', user_id: member.id }, { thread_id: threadId, line_key: lineKey, item_id: `@seen:${owner.id}`, user_id: owner.id }])
  }), 120000)

databaseTest('群已了结历史任务分页、任务完整来回与群内分类搜索（含空搜文件/图片）在 MySQL 下生效', () =>
  withDatabase(async (pools, people) => {
    const [owner, member, third] = people
    const files = new Map([
      ['f-apk', { fileId: 'f-apk', fileName: 'dazi-android-1.0.2.apk', fileSize: 18_432_000, mime: 'application/vnd.android.package-archive' }],
      ['f-apk-rec', { fileId: 'f-apk-rec', fileName: 'recalled-android.apk', fileSize: 18_432_000, mime: 'application/vnd.android.package-archive' }],
      ['f-png', { fileId: 'f-png', fileName: 'shot.png', fileSize: 80_000, mime: 'image/png' }],
    ])
    const stores = pools.map(pool => createGroupStore(pool))
    await stores[0].remember(member.id, 'f-apk')
    await stores[0].remember(owner.id, 'f-apk-rec')
    await stores[0].remember(third.id, 'f-png')
    const [x, y] = stores.map(store => createGroups({
      store,
      identity: { getUser: async uid => people.find(p => p.id === uid) },
      fileMeta: async fid => files.get(fid) || { fileId: fid, fileName: `${fid}.bin`, fileSize: 100 },
    }))
    const { group: { id } } = await x.create(owner, { name: '历史搜索群', memberIds: [member.id, third.id] })
    const { message: t1 } = await x.send(owner, id, { kind: 'task', body: '打包安卓版本', assignees: [member.id], requestId: 'ms-t1' }, 'human')
    const { message: r1 } = await y.send(member, id, {
      body: '安装包上传了', replyToId: t1.id, requestId: 'ms-r1',
      attachments: [{ fileId: 'f-apk' }],
    }, 'agent')
    const { message: r2 } = await x.send(owner, id, {
      body: '收到已验', replyToId: r1.id, requestId: 'ms-r2',
    }, 'human')
    await x.mutate(member, id, t1.id, 'state', { state: 'done', requestId: 'ms-done-1' }, 'human')
    const { message: t2 } = await x.send(owner, id, { kind: 'task', body: '第二个已结项任务', assignees: [third.id], requestId: 'ms-t2' }, 'human')
    await x.mutate(owner, id, t2.id, 'settle', { outcome: 'done', requestId: 'ms-done-2' }, 'human')
    const { message: mImg } = await y.send(third, id, {
      body: '附一张预览图', requestId: 'ms-img',
      attachments: [{ fileId: 'f-png' }],
    }, 'human')
    const { message: mRecalled } = await x.send(owner, id, {
      body: '已撤回 apk', requestId: 'ms-rec',
      attachments: [{ fileId: 'f-apk-rec' }],
    }, 'human')
    await x.mutate(owner, id, mRecalled.id, 'recall', {}, 'human')

    const histP1 = await y.historyTasks(owner, id, { status: 'settled', limit: 1 })
    expect(histP1.tasks.map(t => t.id)).toEqual([t2.id])
    expect(histP1.hasMore).toBe(true)
    const histP2 = await y.historyTasks(owner, id, { status: 'settled', limit: 1, beforeSeq: histP1.nextBeforeSeq })
    expect(histP2.tasks.map(t => t.id)).toEqual([t1.id])
    expect(histP2.tasks[0].replyCount).toBeGreaterThanOrEqual(2)
    expect(histP2.hasMore).toBe(false)

    const thread = await y.taskThread(owner, id, t1.id)
    expect(thread.root.id).toBe(t1.id)
    expect(thread.messages.map(m => m.id)).toContain(r1.id)
    expect(thread.messages.map(m => m.id)).toContain(r2.id)

    const thPage1 = await y.taskThread(owner, id, t1.id, { limit: 1 })
    expect(thPage1.messages).toHaveLength(2)
    expect(thPage1.messages[0].id).toBe(t1.id)
    expect(thPage1.hasMore).toBe(true)
    const thPage2 = await y.taskThread(owner, id, t1.id, { limit: 10, beforeSeq: thPage1.nextBeforeSeq })
    expect(thPage2.messages.map(m => m.id)).toContain(r1.id)
    expect(thPage2.hasMore).toBe(false)

    const emptyFiles = await y.searchInGroup(owner, id, { type: 'file', q: '' })
    expect(emptyFiles.items.map(i => i.id)).toEqual([r1.id])
    expect(emptyFiles.items[0].matchedAttachments[0].fileName).toBe('dazi-android-1.0.2.apk')

    const emptyImgs = await y.searchInGroup(owner, id, { type: 'image', q: '' })
    expect(emptyImgs.items.map(i => i.id)).toEqual([mImg.id])

    const apkQuery = await y.searchInGroup(owner, id, { type: 'file', q: 'APK' })
    expect(apkQuery.items.map(i => i.id)).toEqual([r1.id])

    const textQuery = await y.searchInGroup(owner, id, { type: 'text', q: '预览图' })
    expect(textQuery.items.map(i => i.id)).toEqual([mImg.id])
  }), 120000)

databaseTest('群节点 SQL 与详情共用读数，两个连接池读取个人视图与旧消息', () =>
  withDatabase(async (pools, people, who) => {
    const [giver, worker, peer] = people
    const [x, y] = pools.map(pool => createGroups({ store: createGroupStore(pool), identity: { getUser: async id => who(id) } }))
    const { group: { id } } = await x.create(giver, { name: '节点核对', memberIds: [worker.id, peer.id] })
    const { message: root } = await x.send(giver, id, { kind: 'task', assignees: [worker.id], body: '核对', requestId: 'task' }, 'human')
    const { message: deliver } = await y.send(worker, id, { deliver: true, replyToId: root.id, fromAgent: 'codex', say: '可验收', body: '清单', requestId: 'v1' }, 'agent')
    await x.goalTransaction(worker, id, async ({ d, changed }) => {
      d.messages.push({ id: randomUUID(), group_id: id, seq: ++d.group.last_seq, kind: 'message', from_id: worker.id, from_name: worker.name,
        from_agent: 'codex', body: '旧附件', reply_to_id: root.id, request_id: null, created_at: new Date(), recalled_at: null,
        mentions_json: [], attachments_json: [{ fileName: '草稿.pdf' }], marks_json: { lane: 'side', thread: root.thread } })
      changed()
    })
    const row = async p => (await y.list(p)).groups.find(g => g.id === id)
    // 左栏跟最新一条真消息（旧附件那条）走；数字只给派活人记交付
    expect(await row(giver)).toMatchObject({ unread: 1, lastSnippet: '旧附件' })
    expect(await row(peer)).toMatchObject({ unread: 0, lastSnippet: '旧附件' })
    const read = await x.detail(giver, id, {}, 'human')
    expect(read.messages.at(-1).marks.node).toBe('process')
    expect(read.group.unread).toBe(0)
    expect((await row(giver)).unread).toBe(0)
    await x.updateLaneViews(giver,id,{ middle: { threadId: root.thread, lineKey: worker.id + '|codex', view: 'capsule',
      seq: deliver.seq, lineAt: +new Date(deliver.sentAt) } },'human')
    const view = await y.detail(giver,id,{ peek: '1' },'human')
    expect(view.laneViews.middle[root.thread + ':' + worker.id + '|codex'].view).toBe('capsule')
    expect((await y.detail(peer,id,{ peek: '1' },'human')).laneViews.middle).toEqual({})
  }))

databaseTest('群聊消息点「交给我的 AI」后：MySQL 列表与详情均不记本人 @我/未读/remind，不影响他人，AI 照常 inbox 领走', () =>
  withDatabase(async (pools, people, who) => {
    const [giver, worker, peer] = people
    const [x, y] = pools.map(pool => createGroups({ store: createGroupStore(pool), identity: { getUser: async id => who(id) } }))
    const { group: { id } } = await x.create(giver, { name: '技能通知群', memberIds: [worker.id, peer.id] })
    const rowOf = async p => (await y.list(p)).groups.find(g => g.id === id)

    // 1. 普通/卡片通知消息：已读后点 handoff，不产生 mentions / unread / remind，AI 仍可 inbox 领走
    const { message: noticeMsg } = await x.send(giver, id, { body: '示例应用 新技能上线', requestId: 'skill-1' }, 'human')
    await x.detail(worker, id, {}, 'human')
    expect(await rowOf(worker)).toMatchObject({ unread: 0, mentions: 0 })
    await x.handoff(worker, id, noticeMsg.id, { agent: 'claude' })
    const afterList = await rowOf(worker)
    expect(afterList).toMatchObject({ unread: 0, mentions: 0 })
    expect(afterList.remind).toBeUndefined()
    const afterDetail = (await y.detail(worker, id, { peek: '1' }, 'human')).group
    expect(afterDetail).toMatchObject({ unread: 0, mentions: 0 })
    expect(afterDetail.remind).toBeUndefined()
    expect((await y.inbox(worker, { unread: true })).find(m => m.id === noticeMsg.id)).toMatchObject({ toAgent: 'claude', handed: true })

    // 2. 同时 @worker 和 @peer：worker 点 handoff 后仅 worker 清提醒，peer 照常；另有一条 @worker 仍保留提醒
    const { message: both } = await x.send(giver, id, { body: '@乙 @丙 看下技能', mentions: [worker.id, peer.id], requestId: 'skill-2' }, 'human')
    const { message: other } = await x.send(giver, id, { body: '@乙 另一条提醒', mentions: [worker.id], requestId: 'skill-3' }, 'human')
    await x.handoff(worker, id, both.id, { agent: 'codex' })
    expect(await rowOf(worker)).toMatchObject({ mentions: 1 })
    expect((await rowOf(worker)).remind).toMatchObject({ kind: 'mention', messageId: other.id })
    expect(await rowOf(peer)).toMatchObject({ mentions: 1 })
    expect((await rowOf(peer)).remind).toMatchObject({ kind: 'mention', messageId: both.id })

    // 3. 节点消息（交付）已读后点 handoff，unreadSql 也不应重新计未读
    const { message: task } = await x.send(giver, id, { kind: 'task', assignees: [worker.id], body: '核对', requestId: 'skill-task' }, 'human')
    const { message: deliver } = await y.send(worker, id, { deliver: true, replyToId: task.id, fromAgent: 'codex', say: '可验收', body: '交付物', requestId: 'skill-deliver' }, 'agent')
    await x.detail(giver, id, {}, 'human')
    expect(await rowOf(giver)).toMatchObject({ unread: 0, mentions: 0 })
    await x.handoff(giver, id, deliver.id, { agent: 'claude' })
    expect(await rowOf(giver)).toMatchObject({ unread: 0, mentions: 0 })
    expect((await rowOf(giver)).remind).toBeUndefined()
  }))
