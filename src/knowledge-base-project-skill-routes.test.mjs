// @vitest-environment node
import { it, expect, vi } from 'vitest'
import express from 'express'
import { registerProjectSkillDownloadRoutes, registerProjectSkillRoutes } from '../server/knowledge-base-project-skill-routes.mjs'
import { createMemoryProjectOperationStore,createProjectOperations } from '../server/knowledge-base-project-operations.mjs'
import { appError } from '../server/i18n/index.mjs'
import { t } from './test/i18n.mjs'

it('authenticates before JSON parsing and requires explicit targets/strict write fields',async()=>{
  const app=express(), writes=vi.fn(async()=>({resourceUri:'viking://resources/a/doc'}))
  const scope={project:{id:'p',name:'Project'},identityHash:'u',members:[{spaceId:'a',name:'A',readable:true,source:{id:'a',spaceId:'a',targetUri:'viking://resources/a',state:'ready'}}],config:{}}
  const access={resolve:async(_id,auth)=>{if(auth!=='Bearer valid')throw Object.assign(new Error('denied'),{statusCode:401});return scope},authenticate:async(_id,auth)=>{if(auth!=='Bearer valid')throw Object.assign(new Error('denied'),{statusCode:401});return scope},requireMember:(s,id)=>{const m=s.members.find(m=>m.spaceId===id);if(!m)throw Object.assign(new Error('pick'),{statusCode:400,candidates:s.members.map(m=>({spaceId:m.spaceId,name:m.name}))});return m},guardTarget:async()=>{},assertCurrent:async()=>{},publicScope:s=>({libraries:s.members.map(m=>({spaceId:m.spaceId}))})}
  registerProjectSkillRoutes(app,{access,operations:createProjectOperations(createMemoryProjectOperationStore()),resources:{list:async()=>({nodes:[]})},writeContent:writes})
  const server=await new Promise(r=>{const s=app.listen(0,'127.0.0.1',()=>r(s))}),base=`http://127.0.0.1:${server.address().port}/api/kb-projects/p/skill-api`
  const request=(path,body,auth='valid')=>fetch(base+path,{method:'POST',headers:{Authorization:`Bearer ${auth}`,'Content-Type':'application/json'},body:typeof body==='string'?body:JSON.stringify(body)})
  try{
    expect((await request('/add-resource','{bad','wrong')).status).toBe(401)
    const missing=await request('/add-resource',{title:'Doc',content:'x',idempotencyKey:'request-123'});expect(missing.status).toBe(400);expect((await missing.json()).candidates).toHaveLength(1)
    expect((await request('/add-resource',{spaceId:'a',title:'Doc',content:'x',parent:'outside',idempotencyKey:'request-123'})).status).toBe(400)
    const body={spaceId:'a',title:'Doc',content:'x',idempotencyKey:'request-123'}
    expect(await (await request('/add-resource',body)).json()).toMatchObject({state:'ready'})
    expect(await (await request('/add-resource',body)).json()).toMatchObject({state:'ready',replayed:true})
    expect(writes).toHaveBeenCalledTimes(1)
    expect(writes.mock.calls[0][0]).toMatchObject({kind:'ov-add',spaceId:'a',title:'Doc'})
    expect((await request('/add-resource',{...body,content:'changed'})).status).toBe(409)
  }finally{server.closeAllConnections();await new Promise(r=>server.close(r))}
})

it('accepts kind and departments when sending a message from the command line',async()=>{
  const app=express(), send=vi.fn(async(_s,input)=>({id:'m1',...input}))
  const scope={project:{id:'p',name:'Project'},identityHash:'u',principal:{kind:'user',id:'u1',name:'王小明'},members:[],config:{}}
  const access={resolve:async(_id,auth)=>{if(auth!=='Bearer valid')throw Object.assign(new Error('denied'),{statusCode:401});return scope},authenticate:async(_id,auth)=>{if(auth!=='Bearer valid')throw Object.assign(new Error('denied'),{statusCode:401});return scope},assertCurrent:async()=>{},publicScope:s=>s}
  registerProjectSkillRoutes(app,{access,operations:createProjectOperations(createMemoryProjectOperationStore()),resources:{list:async()=>({nodes:[]})},context:{},messages:{send}})
  const server=await new Promise(r=>{const s=app.listen(0,'127.0.0.1',()=>r(s))}),url=`http://127.0.0.1:${server.address().port}/api/kb-projects/p/skill-api/context/messages`
  const post=body=>fetch(url,{method:'POST',headers:{Authorization:'Bearer valid','Content-Type':'application/json'},body:JSON.stringify(body)})
  try{
    expect((await post({to:'李小安',body:'补测试',attach:[],kind:'task'})).status).toBe(200)
    expect((await post({body:'周会改到下午',attach:[],kind:'message',departments:['AI解决方案部门']})).status).toBe(200)
    expect(send.mock.calls.map(c=>c[1])).toEqual([{to:'李小安',body:'补测试',attach:[],kind:'task'},{body:'周会改到下午',attach:[],kind:'message',departments:['AI解决方案部门']}])
    expect((await post({to:'李小安',body:'x',priority:'high'})).status).toBe(400)
  }finally{server.closeAllConnections();await new Promise(r=>server.close(r))}
})

it('lists what still needs someone, one person\'s messages or those with a word, as the command line asks',async()=>{
  const app=express(), inbox=vi.fn(async()=>[]), sent=vi.fn(async()=>[]), tasks=vi.fn(async()=>[]), search=vi.fn(async()=>[])
  const scope={project:{id:'p',name:'Project'},identityHash:'u',principal:{kind:'user',id:'u1',name:'王小明'},members:[],config:{}}
  const access={resolve:async()=>scope,authenticate:async()=>scope,assertCurrent:async()=>{},publicScope:s=>s}
  registerProjectSkillRoutes(app,{access,operations:createProjectOperations(createMemoryProjectOperationStore()),resources:{list:async()=>({nodes:[]})},context:{},messages:{inbox,sent,tasks,search}})
  const server=await new Promise(r=>{const s=app.listen(0,'127.0.0.1',()=>r(s))}),url=`http://127.0.0.1:${server.address().port}/api/kb-projects/p/skill-api/context/messages`
  const get=query=>fetch(url+query,{headers:{Authorization:'Bearer valid'}}).then(r=>r.json())
  try{
    expect(await get('?box=inbox&unread=0&open=1')).toEqual({messages:[]})
    expect(await get(`?box=inbox&unread=1`)).toEqual({messages:[]})
    expect(await get(`?box=sent&with=${encodeURIComponent('金小东')}&q=${encodeURIComponent('地址')}&limit=50`)).toEqual({messages:[]})
    expect(await get(`?box=all&unread=0&with=${encodeURIComponent('小东')}`)).toEqual({messages:[]})
    expect(search.mock.calls.map(c=>c[1])).toEqual([{open:false,limit:undefined,peer:'小东',q:undefined}])
    expect(await get('/tasks?open=1&limit=5')).toEqual({tasks:[]})
    expect(await get('/tasks')).toEqual({tasks:[]})
    expect(inbox.mock.calls.map(c=>c[1])).toEqual([{unread:false,open:true,limit:undefined,peer:undefined,q:undefined},{unread:true,open:false,limit:undefined,peer:undefined,q:undefined}])
    expect(sent.mock.calls.map(c=>c[1])).toEqual([{open:false,limit:'50',peer:'金小东',q:'地址'}])
    expect(tasks.mock.calls.map(c=>c[1])).toEqual([{open:true,limit:'5'},{open:false,limit:undefined}])
  }finally{server.closeAllConnections();await new Promise(r=>server.close(r))}
})

it('takes a log from the command line as the person, lets the service decide who may read, and remembers the person\'s requests without their queries',async()=>{
  const app=express(), noted=[]
  const diagnostics={submit:vi.fn(async(_user,input)=>({id:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',at:'2026-11-19T10:00:00.000Z',source:input.source})),list:vi.fn(async()=>({reports:[]})),get:vi.fn(async(_user,id)=>{if(id==='bbbbbbbb')throw Object.assign(new Error('日志编号不唯一'),{statusCode:409,code:'DIAGNOSTIC_PREFIX_AMBIGUOUS',ids:['bbbbbbbb-1','bbbbbbbb-2']});return {report:{id}}})}
  const people={u1:{id:'u1',name:'王小明',isAdmin:true,disabled:false}}
  const scopes={valid:{project:{id:'p',name:'Project'},principal:{kind:'user',id:'u1',name:'王小明',role:'viewer'},members:[],config:{}},system:{project:{id:'p',name:'Project'},principal:{kind:'system',name:'示例投放',role:'member'},members:[],config:{}}}
  const who=async(_id,auth)=>{const scope=scopes[String(auth).replace('Bearer ','')];if(!scope)throw Object.assign(new Error('denied'),{statusCode:401});return scope}
  registerProjectSkillRoutes(app,{access:{resolve:who,authenticate:who,assertCurrent:async()=>{},publicScope:s=>s},operations:createProjectOperations(createMemoryProjectOperationStore()),resources:{list:async()=>({nodes:[]})},context:{},diagnostics,events:{note:event=>noted.push(event)},identity:{getUser:async id=>people[id]??null}})
  const server=await new Promise(r=>{const s=app.listen(0,'127.0.0.1',()=>r(s))}),base=`http://127.0.0.1:${server.address().port}/api/kb-projects/p/skill-api/context`
  const call=(path,body,auth='valid')=>fetch(base+path,{method:body?'POST':'GET',headers:{Authorization:`Bearer ${auth}`,'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})})
  try{
    expect((await call('/reports',{note:'x',client:{}},'wrong')).status).toBe(401)
    // Someone who only reads the project can still hand in a log; the source is set here, not by the caller.
    expect(await (await call('/reports',{note:'导入转圈',client:{skillVersion:'1.21.0'}})).json()).toEqual({id:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',at:'2026-11-19T10:00:00.000Z',source:'cli'})
    expect(diagnostics.submit.mock.calls[0]).toEqual([people.u1,{note:'导入转圈',client:{skillVersion:'1.21.0'},source:'cli'}])
    expect((await call('/reports',{note:'x',client:{},source:'panel'})).status).toBe(400)
    expect((await call('/reports',{note:'x',client:{}},'system')).status).toBe(403)
    await call('/reports?user='+encodeURIComponent('李四')+'&limit=5')
    expect(diagnostics.list.mock.calls[0]).toEqual([people.u1,{user:'李四',limit:'5'}])
    expect(await (await call('/reports/aaaaaaaa')).json()).toEqual({report:{id:'aaaaaaaa'}})
    const several=await call('/reports/bbbbbbbb');expect(several.status).toBe(409);expect(await several.json()).toEqual({error:'日志编号不唯一',code:'DIAGNOSTIC_PREFIX_AMBIGUOUS',ids:['bbbbbbbb-1','bbbbbbbb-2']})
    expect(diagnostics.submit).toHaveBeenCalledTimes(1)
    // One note a request of a person: where it went (no query), how it ended, how long it took. A system's requests are not kept.
    const at='/api/kb-projects/p/skill-api/context/reports'
    expect(noted.map(event=>[event.userId,event.source,event.method,event.path,event.status])).toEqual([['u1','skill','POST',at,200],['u1','skill','POST',at,400],['u1','skill','GET',at,200],['u1','skill','GET',at+'/aaaaaaaa',200],['u1','skill','GET',at+'/bbbbbbbb',409]])
    expect(noted.every(event=>typeof event.ms==='number'&&event.at instanceof Date&&Object.keys(event).length===7)).toBe(true)
  }finally{server.closeAllConnections();await new Promise(r=>server.close(r))}
})

it('serves the last sweep of a project and starts one, ahead of the routes that take a conflict id',async()=>{
  const app=express(), report={available:true,sweep:{at:'2026-11-23T00:20:00.000Z',checked:12,opened:1,skipped:2,failed:0,ms:41000,nextAt:'2026-11-30T00:20:00.000Z'},nextAt:'2026-11-30T00:20:00.000Z'}
  let refusal=null
  const factSweep={report:vi.fn(async()=>report),start:vi.fn(async()=>{if(refusal)throw refusal;return {started:true}})}
  const factConflicts={list:vi.fn(),get:vi.fn(async()=>{throw new Error('the sweep was taken for a conflict id')}),answer:vi.fn()}
  const scope={project:{id:'p',name:'Project'},identityHash:'u',principal:{kind:'user',id:'u1',name:'王小明',role:'owner'},members:[],config:{}}
  const access={resolve:async(_id,auth)=>{if(auth!=='Bearer valid')throw Object.assign(new Error('denied'),{statusCode:401});return scope},authenticate:async(_id,auth)=>{if(auth!=='Bearer valid')throw Object.assign(new Error('denied'),{statusCode:401});return scope},assertCurrent:async()=>{},publicScope:s=>s}
  registerProjectSkillRoutes(app,{access,operations:createProjectOperations(createMemoryProjectOperationStore()),resources:{list:async()=>({nodes:[]})},context:{},factConflicts,factSweep})
  const server=await new Promise(r=>{const s=app.listen(0,'127.0.0.1',()=>r(s))}),base=`http://127.0.0.1:${server.address().port}/api/kb-projects/p/skill-api/context`
  const call=(method,auth='valid')=>fetch(base+'/conflicts/sweep',{method,headers:{Authorization:`Bearer ${auth}`,'Content-Type':'application/json'},...(method==='POST'?{body:'{}'}:{})})
  try{
    expect((await call('GET','wrong')).status).toBe(401)
    expect(await (await call('GET')).json()).toEqual(report)
    expect(factSweep.report).toHaveBeenCalledWith(scope)
    expect(await (await call('POST')).json()).toEqual({started:true})
    expect(factSweep.start).toHaveBeenCalledWith(scope)
    // Why a sweep was not started reaches the command line with its code, so it can say which it was.
    refusal=Object.assign(new Error('刚巡检过，一小时后再试'),{statusCode:429,code:'FACT_SWEEP_RECENT'})
    const recent=await call('POST');expect(recent.status).toBe(429);expect(await recent.json()).toEqual({error:'刚巡检过，一小时后再试',code:'FACT_SWEEP_RECENT'})
    refusal=Object.assign(new Error('只有项目负责人能看巡检结果'),{statusCode:403})
    const denied=await call('POST');expect(denied.status).toBe(403);expect(await denied.json()).toEqual({error:'只有项目负责人能看巡检结果'})
    expect(factConflicts.get).not.toHaveBeenCalled()
  }finally{await new Promise(r=>server.close(r))}
})

it('serves the conflicts of a project and passes on the points of a write that is sent back',async()=>{
  const app=express(), point={question:'私信现在用甲工具还是乙工具？',object:'私信接待工具',newQuote:'已换成乙工具',newTime:'现状',existing:{uri:'viking://resources/a/2026-11-10_口径',title:'口径',author:'乙',stored:'2026-11-10',quote:'还用甲工具',time:'现状'}}
  const factConflicts={list:vi.fn(async()=>({available:true,mode:'on',conflicts:[]})),get:vi.fn(async(_s,id)=>{if(id==='gone')throw Object.assign(new Error('冲突单不存在'),{statusCode:404});return {conflict:{id}}}),answer:vi.fn(async(_s,id,input)=>({conflict:{id,...input}}))}
  const context={import:vi.fn(async()=>{throw Object.assign(new Error('和项目里现行的说法对不上，请先核对'),{statusCode:409,code:'CONTEXT_CONFLICT',conflicts:[point],candidates:[{uri:point.existing.uri,score:0.9,abstract:'还用甲工具'}]})})}
  const scope={project:{id:'p',name:'Project'},identityHash:'u',principal:{kind:'user',id:'u1',name:'王小明',role:'viewer'},members:[],config:{}}
  const access={resolve:async(_id,auth)=>{if(auth!=='Bearer valid')throw Object.assign(new Error('denied'),{statusCode:401});return scope},authenticate:async(_id,auth)=>{if(auth!=='Bearer valid')throw Object.assign(new Error('denied'),{statusCode:401});return scope},assertCurrent:async()=>{},publicScope:s=>s}
  registerProjectSkillRoutes(app,{access,operations:createProjectOperations(createMemoryProjectOperationStore()),resources:{list:async()=>({nodes:[]})},context,factConflicts})
  const server=await new Promise(r=>{const s=app.listen(0,'127.0.0.1',()=>r(s))}),base=`http://127.0.0.1:${server.address().port}/api/kb-projects/p/skill-api/context`
  const call=(path,body,auth='valid')=>fetch(base+path,{method:body?'POST':'GET',headers:{Authorization:`Bearer ${auth}`,'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})})
  try{
    expect((await call('/conflicts',undefined,'wrong')).status).toBe(401)
    expect(await (await call('/conflicts')).json()).toEqual({available:true,mode:'on',conflicts:[]})
    await call('/conflicts?status=all&here=1')
    expect(factConflicts.list.mock.calls.map(c=>c[1])).toEqual([{status:'open',here:false},{status:'all',here:true}])
    expect(await (await call('/conflicts/abc')).json()).toEqual({conflict:{id:'abc'}})
    const missing=await call('/conflicts/gone');expect(missing.status).toBe(404);expect(await missing.json()).toEqual({error:'冲突单不存在'})
    // Someone who only reads the project may still answer: the service decides who may, not a write guard on the route.
    expect(await (await call('/conflicts/abc/answer',{pick:'not_conflict',note:'说的不是一回事',fromAgent:'claude'})).json()).toEqual({conflict:{id:'abc',pick:'not_conflict',note:'说的不是一回事',fromAgent:'claude'}})
    expect((await call('/conflicts/abc/answer',{pick:'new',resolvedBy:'someone-else'})).status).toBe(400)
    expect(factConflicts.answer).toHaveBeenCalledTimes(1)
    expect(await (await call('/conflicts/abc/answer',{pick:'new'})).json()).toEqual({conflict:{id:'abc',pick:'new',fromAgent:'Agent'}})
    const sentBack=await call('/import',{title:'私信接待工具现状',content:'已换成乙工具',type:'决策',author:'王小明'})
    expect(sentBack.status).toBe(409)
    expect(await sentBack.json()).toEqual({error:'和项目里现行的说法对不上，请先核对',code:'CONTEXT_CONFLICT',candidates:[{uri:point.existing.uri,score:0.9,abstract:'还用甲工具'}],conflicts:[point]})
  }finally{server.closeAllConnections();await new Promise(r=>server.close(r))}
})

it.each([
  ['zh-CN', 'OV_TIMEOUT', true, 503, '搭子存储暂时没响应，不是你这边输入的问题，不用改内容；过一两分钟再试。存入类的请求再试前先看一眼上次有没有存进去。'],
  ['zh-CN', 'OV_NOT_FOUND', false, 400, '操作未完成，请核对输入或联系管理员'],
  ['en', 'OV_TIMEOUT', true, 503, t('en', 'skill.request.storageBusy')],
  ['en', 'OV_NOT_FOUND', false, 400, t('en', 'skill.request.failed')],
])('returns the import error in %s for %s', async (locale, code, retryable, status, message) => {
  const app = express(), scope = { project: { id: 'p' } }
  const access = { authenticate: async () => scope, resolve: async () => scope, assertCurrent: async () => {} }
  const context = { import: async () => { throw Object.assign(new Error('storage error'), { code, retryable, openvikingError: true }) } }
  registerProjectSkillRoutes(app, { access, context })
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/kb-projects/p/skill-api/context/import`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Accept-Language': locale }, body: '{}',
    })
    expect(res.status).toBe(status)
    expect(await res.json()).toEqual({ code, error: message, ...(retryable ? { retryable: true } : {}) })
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
})

it('says a module\'s error in the language the command line asked for, with the same code; older errors keep their words', async () => {
  const app = express(), scope = { project: { id: 'p' }, principal: { kind: 'user', id: 'u1', name: '王小明' } }
  const access = { authenticate: async () => scope, resolve: async () => scope, assertCurrent: async () => {} }
  let thrown = null
  const context = { import: async () => { throw thrown } }
  registerProjectSkillRoutes(app, { access, context })
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  const post = (headers, body = '{}') => fetch(`http://127.0.0.1:${server.address().port}/api/kb-projects/p/skill-api/context/import`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body,
  }).then(async res => ({ status: res.status, body: await res.json() }))
  try {
    // An appError (the framework the server's modules move to) is said in the request's language; its code is the same in both.
    thrown = appError('REQUEST_FIELDS_UNSUPPORTED', 400)
    expect(await post({ 'Accept-Language': 'zh-CN' })).toEqual({ status: 400, body: { error: t('zh-CN', 'api.error.REQUEST_FIELDS_UNSUPPORTED'), code: 'REQUEST_FIELDS_UNSUPPORTED' } })
    expect(await post({ 'Accept-Language': 'en' })).toEqual({ status: 400, body: { error: t('en', 'api.error.REQUEST_FIELDS_UNSUPPORTED'), code: 'REQUEST_FIELDS_UNSUPPORTED' } })
    // DAZI_LANG on the command line: X-Dazi-Lang comes first.
    expect((await post({ 'Accept-Language': 'zh-CN', 'X-Dazi-Lang': 'en' })).body.error).toBe(t('en', 'api.error.REQUEST_FIELDS_UNSUPPORTED'))
    expect(t('zh-CN', 'api.error.REQUEST_FIELDS_UNSUPPORTED')).not.toBe(t('en', 'api.error.REQUEST_FIELDS_UNSUPPORTED'))
    // An error from before the framework keeps the words it was made with, in either language.
    thrown = Object.assign(new Error('冲突单不存在'), { statusCode: 404 })
    expect(await post({ 'Accept-Language': 'en' })).toEqual({ status: 404, body: { error: '冲突单不存在' } })
    // A body that is not JSON is refused in the request's language too.
    expect(await post({ 'Accept-Language': 'zh-CN' }, '{bad')).toEqual({ status: 400, body: { error: '请求正文无效' } })
    expect(await post({ 'Accept-Language': 'en' }, '{bad')).toEqual({ status: 400, body: { error: t('en', 'skill.request.bodyInvalid') } })
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
})

it('says why a project Skill could not be packaged in the language of the request', async () => {
  const app = express()
  const access = { resolve: async () => ({ project: { id: 'p', name: '演示项目' } }), issue: async () => 'credential', assertCurrent: async () => {} }
  registerProjectSkillDownloadRoutes(app, { access, store: {}, platformApiBaseUrl: () => 'http://127.0.0.1/api', buildArchive: async () => { throw new Error('zip broke') } })
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  const get = headers => fetch(`http://127.0.0.1:${server.address().port}/api/kb-projects/p/skill`, { headers }).then(async res => ({ status: res.status, body: await res.json() }))
  try {
    expect(await get({ 'Accept-Language': 'zh-CN' })).toEqual({ status: 503, body: { error: '项目 Skill 暂时无法打包，请稍后重试' } })
    expect(await get({ 'Accept-Language': 'en' })).toEqual({ status: 503, body: { error: t('en', 'skill.request.packageUnavailable') } })
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
})

it('says the routes\' own refusals with a code, in the language the command line asked for', async () => {
  const app = express()
  const person = { kind: 'user', id: 'u1', name: '王小明', role: 'member' }
  let principal = person, project = { id: 'p', name: '北山酒店', client: '北山' }
  const scope = () => ({ project, principal, identityHash: 'h' })
  const access = { authenticate: async () => scope(), resolve: async () => scope(), assertCurrent: async () => {}, requireWrite: () => {}, publicScope: s => s }
  const context = { callTool: async () => ({ ok: true }), capabilities: async () => ({ plugins: [] }), keepFile: async () => ({}) }
  const contextRepository = { list: async () => [], get: async () => null, save: async () => ({}), remove: async () => ({}) }
  registerProjectSkillRoutes(app, { access, context, contextRepository, agents: { mine: async () => ({}), save: async () => ({}), directory: async () => ({}) },
    directory: { user: async () => null, list: async () => [] }, parents: { status: async () => ({}) }, diagnostics: { list: async () => [] }, messages: {}, decisions: null })
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  const call = (method, path, { body, lang = 'zh-CN', type = 'application/json' } = {}) => fetch(`http://127.0.0.1:${server.address().port}/api/kb-projects/p/skill-api${path}`, {
    method, headers: { 'Accept-Language': lang, ...(body !== undefined ? { 'Content-Type': type } : {}) }, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  }).then(async res => ({ status: res.status, ...(await res.json()) }))
  const both = async (method, path, options) => [await call(method, path, options), await call(method, path, { ...options, lang: 'en' })]
  try {
    // A field the route does not take, and a file for a message from a work project.
    expect(await both('POST', '/context/resolve', { body: { text: 'x', extra: 1 } })).toEqual([
      { status: 400, code: 'REQUEST_FIELDS_UNSUPPORTED', error: '请求包含不支持的字段' },
      { status: 400, code: 'REQUEST_FIELDS_UNSUPPORTED', error: t('en', 'api.error.REQUEST_FIELDS_UNSUPPORTED') },
    ])
    expect(await both('POST', '/context/messages/files', { body: '{}' })).toEqual([
      { status: 409, code: 'PERSONAL_SPACE_REQUIRED', error: t('zh-CN', 'files.personalSpaceRequired.project', { name: project.name }) },
      { status: 409, code: 'PERSONAL_SPACE_REQUIRED', error: t('en', 'files.personalSpaceRequired.project', { name: project.name }) },
    ])
    // In the person's own space, the same route wants the file as multipart.
    project = { id: 'p', name: '王小明的个人空间', client: '个人空间' }
    expect(await both('POST', '/context/messages/files', { body: '{}' })).toEqual([
      { status: 400, code: 'UPLOAD_MULTIPART_NEEDED', error: '请用 multipart 上传 file' },
      { status: 400, code: 'UPLOAD_MULTIPART_NEEDED', error: t('en', 'files.error.UPLOAD_MULTIPART_NEEDED') },
    ])
    // Someone reading a parent project through a child project uses none of its plugins.
    principal = { ...person, inherited: true }
    expect(await both('POST', '/context/tools/example-notes/list_notes', { body: {} })).toEqual([
      { status: 403, code: 'PROJECT_READ_ONLY_INHERITED', error: '你是通过下级项目只读这个上级项目的：可以搜索、浏览、读取，不能用它的插件，也不能写入' },
      { status: 403, code: 'PROJECT_READ_ONLY_INHERITED', error: t('en', 'projects.readOnlyInherited.tools') },
    ])
    // What needs a person's own sign-in, asked with a project's credential.
    principal = { kind: 'project', id: 'p' }
    for (const [path, code, words] of [['/context/agent', 'AGENT_CARD_PERSONAL_NEEDED', 'Agent 名片需要用个人身份（dazi.py login）'], ['/context/directory', 'PROJECT_DIRECTORY_PERSONAL_NEEDED', '项目目录需要用个人身份（dazi.py login）'],
      ['/context/project-parent', 'PROJECT_PARENT_PERSONAL_NEEDED', '项目上下级需要用个人身份（dazi.py login）'], ['/context/reports', 'DIAGNOSTIC_PERSONAL_NEEDED', '日志需要用个人身份（dazi.py login）']]) {
      const [zh, en] = await both('GET', path)
      expect([zh, en.code, en.status]).toEqual([{ status: 403, code, error: words }, code, 403])
      expect(en.error).not.toMatch(/\p{Script=Han}/u)
    }
    // A cache that is not there, and one saved again without its revision.
    principal = person
    expect(await both('GET', '/contexts/missing')).toEqual([{ status: 404, code: 'CACHE_NOT_FOUND', error: '缓存不存在' }, { status: 404, code: 'CACHE_NOT_FOUND', error: t('en', 'admin.error.CACHE_NOT_FOUND') }])
    const body = { title: '复盘', purpose: '记录', tags: [], summary: '周会结论', content: '正文', labelsConfirmed: true }
    expect(await both('PUT', '/contexts/missing', { body })).toEqual([{ status: 409, code: 'CACHE_REVISION_MISSING', error: '缓存不存在或缺少版本' }, { status: 409, code: 'CACHE_REVISION_MISSING', error: t('en', 'admin.cache.revisionOrMissing') }])
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
})

it('move requires project write access before the storage operation', async t => {
  const app = express(), scope = { project: { id: 'p' }, principal: { kind: 'user', role: 'viewer' } }
  const move = vi.fn()
  const access = { authenticate: () => scope, resolve: () => scope, assertCurrent: () => {},
    requireWrite: s => { if (s.principal.role === 'viewer') throw Object.assign(Error('只读'), { statusCode: 403 }) } }
  registerProjectSkillRoutes(app, { access, context: { move } })
  const server = app.listen(0, '127.0.0.1')
  await new Promise(resolve => server.once('listening', resolve))
  t.onTestFinished(() => server.close())
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/kb-projects/p/skill-api/context/move`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ uri: 'x', directory: '' }),
  })
  expect(response.status).toBe(403)
  expect(move).not.toHaveBeenCalled()
})
