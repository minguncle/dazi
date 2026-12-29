import { registerUserEventRoutes } from './orca-events.mjs'
import { recordPresence } from './person-presence.mjs'
import { replyQuery } from './message-origins.mjs'
import { registerTaskThreadRoutes } from './task-threads.mjs'
import { registerGroupRoutes } from './groups.mjs'
import { registerDecisionRoutes } from './decisions.mjs'
import express from 'express'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { rm } from 'node:fs/promises'
import { PERSONAL_SPACE_CLIENT } from './knowledge-base-project-store.mjs'
import { validateNewDocument } from './import-validation.mjs'
import { validateContext } from './context-cache.mjs'
import { buildProjectSkillArchive, GENERIC_VERSION, skillLocale } from './knowledge-base-project-skill.mjs'
import { UPGRADE_TEXT, fileLimits, sendStoredFile, startLargeUpload } from './file-store.mjs'
import { conflictAgent } from './fact-conflicts.mjs'
import { registerDutyRoutes, DUTY_KEY_HEADER, DUTY_ITEM_KEY_HEADER } from './duty.mjs'
import { appError, errorMessage, localeOf, t } from './i18n/index.mjs'

function bodyFields(body, fields) {
  if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(k=>!fields.includes(k)))throw appError('REQUEST_FIELDS_UNSUPPORTED', 400)
  return body
}
// A file name as the person's machine gave it, less anything that reads as a path.
const cleanFileName = value => String(value ?? '').normalize('NFC').replace(/[\\/\u0000-\u001f]+/g, ' ').trim().slice(0, 200)
const storageScope = scope => `kbproject:${scope.project.id}:${scope.identityHash}`
export function registerProjectSkillDownloadRoutes(app,{access,store,platformApiBaseUrl,buildArchive=buildProjectSkillArchive}) {
  const route=handler=>async(req,res)=>{res.set('Cache-Control','no-store');try{await handler(req,res)}catch(error){res.status(error.statusCode||503).json({error:error.statusCode?errorMessage(error,localeOf(req)):t(localeOf(req),'skill.request.packageUnavailable')})}}
  app.get('/api/kb-projects/:projectId/skill',route(async(req,res)=>{
    const scope=await access.resolve(req.params.projectId,null,{management:true})
    const credential=await access.issue(req.params.projectId)
    // In the language of the administrator downloading it (the management guard leaves them on the request), else the link's.
    const locale=skillLocale(req,req.daziAdmin)
    const archive=await buildArchive({projectId:scope.project.id,name:scope.project.name,credential,platformApiBaseUrl:platformApiBaseUrl(req),locale})
    await access.assertCurrent(scope)
    res.set({'Content-Type':'application/zip','Content-Language':locale,Vary:'Accept-Language, Cookie, X-Dazi-Lang','Content-Disposition':`attachment; filename*=UTF-8''${encodeURIComponent(archive.fileName)}`}).send(archive.buffer)
  }))
  app.post('/api/kb-projects/:projectId/skill/rotate',route(async(req,res)=>{bodyFields(req.body||{},[]);const project=await store.rotate(req.params.projectId);res.json({rotated:true,credentialEpoch:project.credentialEpoch})}))
}
export function registerProjectSkillRoutes(app,{eventHub,presence,strongPokes,brief=null,messageForward=null,agentPrefs=null,replyRoutes=null,access,resources,operations,writeContent,contextRepository,context,upload,fileStore=null,objectStore=null,memory,shares,messages,scheduledMessages,locate,directory,factSweep,panelLink,agents,groups,goals,duty=null,decisions=null,taskThreads=null,factConflicts,diagnostics,events,identity,parents}) {
  const base='/api/kb-projects/:projectId/skill-api'
  // Words in the request's language (docs/i18n.md): an appError a module threw is said in it, an older error keeps its words.
  const fail=(res,error)=>{
    const locale=localeOf(res.req)
    if (!error.statusCode && error.openvikingError === true && error.retryable === true) {
      return res.status(503).json({ error: t(locale,'skill.request.storageBusy'), code: error.code, retryable: true })
    }
    return res.status(error.statusCode||400).json({error:error.statusCode?errorMessage(error,locale):t(locale,'skill.request.failed'),...(error.code?{code:error.code}:{}),...(error.ids?{ids:error.ids}:{}),...(error.code==='FORWARD_ATTACHMENTS_UNAVAILABLE'?{details:error.details}:{}),...(error.candidates?{candidates:error.candidates}:{}),...(error.conflicts?{conflicts:error.conflicts}:{}),...(error.code==='IMPORT_UNCONFIRMED'&&error.uri?{uri:error.uri}:{}),...(error.warnings?{warnings:error.warnings}:{}),...(Array.isArray(error.missing)?{missing:error.missing}:{})})
  }
  app.use(base,async(req,res,next)=>{
    res.set({'Cache-Control':'no-store',Vary:'Authorization'})
    try {
      req.projectSkill=await access.authenticate(req.params.projectId,req.headers.authorization)
      const p=req.projectSkill.principal
      console.info(JSON.stringify({event:'vault.access',projectId:req.params.projectId,principal:p&&{kind:p.kind,id:p.id,name:p.name,role:p.role},method:req.method,path:req.path}))
      // The Skill names the agent it runs in on every call (X-Dazi-Agent), so any command at all counts as the agent
      // having come, with no prompt sent. Only on a person's own token; written now and then, and never fails the call.
      const agent=p?.kind==='user'&&agents?String(req.get('X-Dazi-Agent')??'').trim():''
      if(agent){try{agents.seen(p.id,agent)?.catch?.(()=>{})}catch{}}
      if(events && p?.kind === 'user') {
        const started = Date.now()
        res.on('finish', () => events.note({ at: new Date(), userId: p.id, source: 'skill', method: req.method, path: req.path, status: res.statusCode, ms: Date.now() - started }))
      }
      next()
    }catch(error){fail(res,error)}
  })
  app.use(base,express.json({limit:'30mb'}))
  const route=handler=>async(req,res)=>{try{res.json(await handler(req))}catch(error){fail(res,error)}}
  const scopeFor=req=>access.resolve(req.params.projectId,req.headers.authorization)
  const read=handler=>route(async req=>{const scope=await scopeFor(req);const result=await handler(req,scope);await access.assertCurrent(scope);return result})
  app.get(`${base}/libraries`,read((_req,s)=>access.publicScope(s)))
  // 统一上下文查询（context-api.mjs）：本项目目录 + 公司通用；taxonomy 不依赖 OV
  if (eventHub) registerUserEventRoutes(app, base, { scopeFor, access, fail, eventHub })
  registerGroupRoutes(app,base+'/context',groups,async req=>(await scopeFor(req)).principal,'agent',goals)
  if (replyRoutes) app.get(`${base}/context/reply-routes`, read(async (req, s) => ({ routes: await replyRoutes(s.principal, replyQuery(req.query)) })))
  if (agentPrefs) {
    app.get(base+'/context/agent-prefs', read((_req, s) => agentPrefs.get(s.principal)))
    app.put(base+'/context/agent-prefs', read((req, s) => agentPrefs.put(s.principal, req.body)))
  }
  if (duty) registerDutyRoutes(app, { base: base+'/context', principal: async req => (await scopeFor(req)).principal, duty, requireSkillVersion: true, via: 'agent' })
  if (duty?.items) {
    const byMessage = base + '/context/duty/items/by-message/:messageId'
    const seat = req => ({ key: req.get(DUTY_KEY_HEADER), itemKey: req.get(DUTY_ITEM_KEY_HEADER), agent: req.query.agent, session: req.query.session })
    app.get(byMessage, read((req, scope) => duty.items.messageAttachments(scope.principal, req.params.messageId, seat(req))))
    app.get(byMessage + '/files/:fileId', async (req, res) => {
      try {
        const scope = await scopeFor(req)
        const file = await duty.items.messageAttachments(scope.principal, req.params.messageId, seat(req), req.params.fileId,
          async (me, id, fileId) => {
            const original = await messages.file(me, id, fileId)
            await access.assertCurrent(scope)
            return original
          })
        await sendStoredFile(req, res, file, { 'Content-Type': file.mime, 'Content-Length': String(file.size),
          'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}` })
      } catch (error) { fail(res, error) }
    })
  }

  registerDecisionRoutes(app,base+'/context',decisions,async req=>(await scopeFor(req)).principal,'agent',async req=>{const scope=await scopeFor(req);if(scope.principal?.kind==='user'&&scope.project?.client===PERSONAL_SPACE_CLIENT)return scope;throw appError('PERSONAL_SPACE_REQUIRED',409,null,{key:'files.personalSpaceRequired.files'})})
  registerTaskThreadRoutes(app, base+'/context', taskThreads, async req => (await scopeFor(req)).principal, 'agent')
  const scheduled = () => {
    if (!scheduledMessages) throw Object.assign(new Error('Scheduled messages unavailable'), { statusCode: 503 })
    return scheduledMessages
  }
  const scheduledPath = base + '/context/messages/scheduled'
  app.post(scheduledPath, read((req, s) => scheduled().create(s.principal,
    bodyFields(req.body ?? {}, ['to', 'body', 'kind', 'agent', 'fromAgent', 'sendAt']))))
  app.get(scheduledPath, read(async (req, s) => ({ messages: await scheduled().list(s.principal, { all: req.query.all === '1' }) })))
  app.post(scheduledPath + '/:id', read((req, s) => scheduled().edit(s.principal, req.params.id,
    bodyFields(req.body ?? {}, ['body', 'kind', 'sendAt', 'to']))))
  app.post(scheduledPath + '/:id/cancel', read((req, s) => scheduled().cancel(s.principal, req.params.id)))
  if(context){
    // Someone who reads a parent project through a child project reads its documents and nothing else of it: the
    // project's plugins (its data in other systems) are not theirs to see or call.
    const documentsOnly=s=>Boolean(s.principal?.inherited)
    app.get(`${base}/context/capabilities`,read(async(_req,s)=>({...await context.capabilities(s).then(c=>documentsOnly(s)?{...c,plugins:(c.plugins??[]).filter(p=>p.id==='vault-docs')}:c),...(taskThreads&&groups&&(await groups.availableFor?.(s.principal))!==false?{tasks:{threads:true}}:{}),groups:{dissolve:true,pin:true,transfer:true,lanes:true,waiting:true,options:true,verdict:true,available:Boolean(groups)&&(await groups.availableFor?.(s.principal))!==false},goals:{available:Boolean(await goals?.availableFor?.(s.principal))&&(await groups?.availableFor?.(s.principal))!==false},duty:{available:Boolean(await duty?.availableFor?.(s.principal)),...(duty?.items?{dispatch:true}:{})},decisions:{available:Boolean(decisions)&&(await decisions.availableFor(s.principal)),start:Boolean(decisions)&&(await decisions.canStart(s.principal))}})))
    // The built-in tools run as the caller: every one of them that is not a plain read writes into the project, so it
    // needs what the import route needs. A tool added later counts as a write until it is listed here.
    const builtinReads=['search','browse','read']
    app.post(`${base}/context/tools/:pluginId/:toolName`,read((req,s)=>{
      if(documentsOnly(s)&&!(req.params.pluginId==='vault-docs'&&builtinReads.includes(req.params.toolName)))throw appError('PROJECT_READ_ONLY_INHERITED',403,null,{key:'projects.readOnlyInherited.tools'})
      if(req.params.pluginId==='vault-docs'&&!builtinReads.includes(req.params.toolName))access.requireWrite?.(s,{allowSystem:true})
      return context.callTool(s,req.params.pluginId,req.params.toolName,req.body)
    }))
    app.get(`${base}/context/taxonomy`,route(req=>context.taxonomy(req.projectSkill)))
    app.post(`${base}/context/move`, read((req, s) => {
      access.requireWrite?.(s)
      return context.move(s, bodyFields(req.body || {}, ['uri', 'directory', 'title']))
    }))
    app.post(`${base}/context/resolve`,read((req,s)=>context.resolve(s,bodyFields(req.body||{},['text']))))
    // parent: false keeps to this project; by default a project filed under a parent project searches the parent too.
    app.post(`${base}/context/search`,read((req,s)=>context.search(s,{...bodyFields(req.body||{},['query','tags','limit','company','parent']),...(documentsOnly(s)?{tools:false}:{})})))
    // The last weekly sweep of this project, and asking for one now: for the project's owner. Before the routes that take an id.
    if(factSweep){
      app.get(`${base}/context/conflicts/sweep`,read((_req,s)=>factSweep.report(s)))
      app.post(`${base}/context/conflicts/sweep`,read((_req,s)=>factSweep.start(s)))
    }
    if(factConflicts){
      app.get(`${base}/context/conflicts`,read((req,s)=>factConflicts.list(s,{status:req.query.status||'open',here:req.query.here==='1'})))
      app.get(`${base}/context/conflicts/:id`,read((req,s)=>factConflicts.get(s,req.params.id)))
      app.post(`${base}/context/conflicts/:id/answer`,read((req,s)=>{
        const input = { ...bodyFields(req.body || {}, ['pick','note','statement','fromAgent']) }
        if (input.fromAgent === undefined || (typeof input.fromAgent === 'string' && !input.fromAgent.trim())) {
          input.fromAgent = conflictAgent(req.get('X-Dazi-Agent'))
        }
        return factConflicts.answer(s, req.params.id, input)
      }))
      app.post(`${base}/context/conflicts/:id/reapply`,read((req,s)=>factConflicts.reapply(s,req.params.id)))
    }
    const importFields=['title','content','summary','file','type','kind','author','tags','confirmConflicts','requestId','directory']
    // Large files come as multipart: part "file" plus part "meta" (the JSON fields, with fileName), so nothing is Base64-inflated.
    const receive=(req,res,next)=>!upload||!req.is('multipart/form-data')?next():upload(req,res,error=>error
      ?fail(res,error.code==='LIMIT_FILE_SIZE'?appError('CONTEXT_FILE_TOO_LARGE',413):Object.assign(new Error(String(error.message??error)),{statusCode:400}))
      :next())
    // An upload to object storage an import named has had its turn once the import is over, however it ended: answered
    // from its record (the same file pushed again), refused, sent back for its fields, or written. Its place among the
    // person's uploads is given back here. The upload itself is called off only where it can be of no use any more:
    // refused as read-only here, or answered from a record that kept another original (import does that). Otherwise the
    // same import may come again with it (being written by another push, its fields, a store not reachable for now);
    // the Skill calls it off itself once it has an answer. A request refused before it gets here (its credential, its
    // body) is not seen: its upload stops counting when its ticket runs out.
    const releaseTicket=async(req,s,{abort=false}={})=>{
      const ticket=req.body?.file?.upload
      if(!objectStore||req.file||typeof ticket!=='string'||!s.principal?.id)return
      const owner={ownerKind:s.principal.kind,ownerId:s.principal.id,projectId:s.project.id}
      await (abort?objectStore.abortUpload(ticket,owner,'import'):objectStore.release(ticket,owner)).catch(()=>{})
    }
    app.post(`${base}/context/import`,receive,read(async(req,s)=>{
      let readOnly=false
      try{
        try{access.requireWrite?.(s,{allowSystem:true})}catch(error){readOnly=error?.statusCode===403;throw error}
        if(!req.file)return await context.import(s,bodyFields(req.body||{},importFields),undefined,{returnWhenStored:true})
        let meta
        try{meta=JSON.parse(String(req.body?.meta??'{}'))}catch{throw appError('UPLOAD_META_INVALID',400)}
        const {fileName,...fields}=meta&&typeof meta==='object'&&!Array.isArray(meta)?meta:{}
        const sha256=createHash('sha256');for await(const chunk of createReadStream(req.file.path))sha256.update(chunk)
        return await context.import(s,bodyFields(fields,importFields.filter(f=>f!=='file')),{name:fileName,path:req.file.path,size:req.file.size,sha256:sha256.digest('hex')},{returnWhenStored:true})
      }finally{
        if(req.file?.path)await rm(req.file.path,{force:true}).catch(()=>{})
        await releaseTicket(req,s,{abort:readOnly})
      }
    }))
    // A local file for a message is the sender's own: it is kept in their personal space and nowhere else, as the
    // panel does and as filing it afterwards (message-file-index) expects. A Skill that falls back to the one project
    // its person is in, while their space is still being made, would otherwise put a private file in that project.
    // Checked on every way a file comes in, so an older Skill is stopped too. The message's words can go now.
    const ownSpaceOnly=s=>{
      if(s.principal?.kind==='user'&&s.project?.client===PERSONAL_SPACE_CLIENT)return
      throw appError('PERSONAL_SPACE_REQUIRED',409, { name: s.project?.name }, s.project?.name ? { key: 'files.personalSpaceRequired.project' } : undefined)
    }
    // Large files go from the Skill straight to object storage: Dazi checks who may and signs each part, the bytes never
    // pass through here. A file for a message is started with messages/files/uploads (which answers how it goes up) or
    // here, and finished with complete; one for an import is started here and named in import itself.
    if(objectStore){
      const ticketOwner=s=>{if(!s.principal?.id)throw appError('CONTEXT_USER_NEEDED',403);return {ownerKind:s.principal.kind,ownerId:s.principal.id,projectId:s.project.id}}
      app.post(`${base}/context/files/direct-uploads`,read(async(req,s)=>{
        const {fileName,size,purpose='message'}=bodyFields(req.body||{},['fileName','size','purpose'])
        if(purpose==='import'){access.requireWrite?.(s,{allowSystem:true});return context.startImportUpload(s,{fileName,size})}
        if(purpose!=='message')throw appError('UPLOAD_PURPOSE_INVALID',400)
        access.requireWrite?.(s);ownSpaceOnly(s)
        const name=cleanFileName(fileName)
        if(!name)throw appError('UPLOAD_FILE_MISSING',400)
        return objectStore.startUpload({owner:ticketOwner(s),purpose,name,size})
      }))
      // More parts are signed on the rights the upload's purpose needs, as when it was begun: an import's are those of
      // import, a message file's those of messages. Someone made read-only since then gets no more of them.
      app.post(`${base}/context/files/direct-uploads/parts`,read(async(req,s)=>{
        const {ticket,parts}=bodyFields(req.body||{},['ticket','parts'])
        const purpose=objectStore.purposeOf(ticket,ticketOwner(s))
        if(purpose==='import')access.requireWrite?.(s,{allowSystem:true})
        else{access.requireWrite?.(s);ownSpaceOnly(s)}
        return objectStore.signParts(ticket,ticketOwner(s),parts,purpose)
      }))
      app.post(`${base}/context/files/direct-uploads/complete`,read(async(req,s)=>{
        access.requireWrite?.(s);ownSpaceOnly(s)
        const {ticket}=bodyFields(req.body||{},['ticket'])
        const file=await context.keepObjectFile(s,await objectStore.finishUpload(ticket,ticketOwner(s),'message'))
        if(groups&&s.principal?.kind==='user')await groups.remember(s.principal.id,file.fileId)
        return file
      }))
      app.post(`${base}/context/files/direct-uploads/abort`,read(async(req,s)=>{const {ticket}=bodyFields(req.body||{},['ticket']);return objectStore.abortUpload(ticket,ticketOwner(s))}))
    }
    if(memory){
      // Knowledge lands in a space on the caller's own credential, so it can only reach what they can write themselves.
    const openSpace=req=>async name=>{
      const project=(await memory.spaces()).find(item=>item.name===name)
      if(!project)throw appError('PROJECT_NOT_FOUND',404,{name},{key:'projects.notFound.named'})
      const scope=await access.resolve(project.id,req.headers.authorization)
      access.requireWrite?.(scope)
      return scope
    }
    if(brief){
      app.get(`${base}/context/brief`,read((_req,s)=>brief.read(s)))
      app.post(`${base}/context/brief`,read((req,s)=>{access.requireWrite?.(s);return brief.write(s,bodyFields(req.body||{},['content','basedOn','confirmed']))}))
    }
    app.post(`${base}/context/capture`,read((req,s)=>{access.requireWrite?.(s);return memory.capture(s,{...bodyFields(req.body||{},['agent','sessionId','text','earlier','projects','mode']),open:openSpace(req)})}))
      app.get(`${base}/context/memories/recall`,read((_req,s)=>memory.recall(s)))
      // POST carries the prompt, which can be far longer than a URL; it sits before /:id so "recall" is not read as an id.
      // A client that can pass shares on asks for them; each is handed out once, so an older client never swallows one.
      app.post(`${base}/context/memories/recall`,read(async(req,s)=>{
        void recordPresence(presence, s.principal, { ...req.body, agent: req.body?.agent || req.get('X-Dazi-Agent') }).catch(() => {})
        // skillVersion lets an installed Skill notice a newer one and update itself.
        const recalled={...await memory.recall(s,{
          query:String(req.body?.query??'').slice(0,4000),
          sessionId:req.body?.sessionId,
          backlog:req.body?.backlog===true,
          filed:req.body?.filed===true,
          hasLocalRules:req.body?.hasLocalRules===true,
          maxAlways:Number.isInteger(req.body?.maxAlways)?req.body.maxAlways:undefined,
          maxMatched:Number.isInteger(req.body?.maxMatched)?req.body.maxMatched:undefined,
        }),skillVersion:GENERIC_VERSION}
        if(s.principal?.kind!=='user')return recalled
        // Which client this person is working in right now is what the address book shows of them.
        if(agents&&req.body?.agent)agents.seen(s.principal.id,req.body.agent).catch(()=>{})
        // New messages ride along the same way: handed to the agent once, to tell the person.
        const holder=[req.body?.agent??'agent',req.body?.sessionId??''].join(':').slice(0,160)
        const fresh=req.body?.messages===true&&messages?await messages.inbox(s.principal,{announce:true,agent:req.body?.agent,holder}).catch(()=>[]):[]
        // What was told before and is still unread goes along every time, until it is read.
        const inbox=req.body?.messages===true&&messages?{messages:fresh,messagesWaiting:await messages.waiting(s.principal,{agent:req.body?.agent,except:fresh.map(m=>m.id)}).catch(()=>({total:0,messages:[]})),messageUpdates:await messages.updates(s.principal,{holder,agent:req.body?.agent}).catch(()=>[])}:{}
        // A client that says it honours holds gets each unread message marked: its own to offer, or already offered by another conversation.
        if(req.body?.holds===true&&messages?.hold&&req.body?.sessionId){
          const by={agent:req.body?.agent,session:String(req.body.sessionId).slice(0,128)}
          inbox.messages=await messages.hold(s.principal,inbox.messages,by).catch(()=>inbox.messages)
          inbox.messagesWaiting={...inbox.messagesWaiting,messages:await messages.hold(s.principal,inbox.messagesWaiting.messages,by).catch(()=>inbox.messagesWaiting.messages)}
        }
        // Whenever there is something to say about messages, a link to the panel goes with it.
        if(panelLink&&(inbox.messages?.length||inbox.messagesWaiting?.total||inbox.messageUpdates?.length))inbox.panelUrl=await panelLink(req,s.principal.id).catch(()=>undefined)
        if(req.body?.shares!==true||!shares?.noticesFor)return {...recalled,...inbox}
        return {...recalled,...inbox,shares:await shares.noticesFor(s.principal.id,{announce:true}).catch(()=>[])}
      }))
      app.get(`${base}/context/memories/stats`,read((_req,s)=>memory.stats(s)))
      app.get(`${base}/context/memories`,read((req,s)=>memory.list(s,{status:req.query.status,limit:req.query.limit,offset:req.query.offset})))
      app.post(`${base}/context/memories`,read((req,s)=>{access.requireWrite?.(s);return memory.add(s,{...bodyFields(req.body||{},['kind','title','body','tier','triggers','force']),agent:req.get('X-Dazi-Agent')})}))
      app.get(`${base}/context/memories/:id`,read((req,s)=>memory.get(s,req.params.id)))
      app.post(`${base}/context/memories/:id`,read((req,s)=>{access.requireWrite?.(s);return memory.act(s,req.params.id,{...bodyFields(req.body||{},['action','title','body','tier','triggers','project']),open:openSpace(req)})}))
    }
    app.post(`${base}/context/promote`,read((req,s)=>{access.requireWrite?.(s);return context.promote(s,bodyFields(req.body||{},['uri','target','department','user','note']))}))
    // What colleagues shared with this person lately, for "show me what 赵六 shared".
    if(shares?.noticesFor)app.get(`${base}/context/shares`,read((_req,s)=>shares.noticesFor(s.principal?.kind==='user'?s.principal.id:'').then(items=>({shares:items}))))
    if(agents){
      // My agent's card, and the address book of everyone's.
      const self=s=>{if(s.principal?.kind!=='user')throw appError('AGENT_CARD_PERSONAL_NEEDED',403);return {id:s.principal.id,name:s.principal.name}}
      app.get(`${base}/context/agent`,read(async(_req,s)=>({agent:await agents.mine(self(s))})))
      app.put(`${base}/context/agent`,read(async(req,s)=>({agent:await agents.save(self(s),bodyFields(req.body||{},['name','avatar','bio']))})))
      app.get(`${base}/context/agents`,read(async(_req,s)=>{self(s);return agents.directory()}))
    }
    if(messages){
      // An entry goes out from the project it lives in, with the rights its sender has there, wherever the message is sent from.
      const homes=async(req,s,attach)=>{
        const scopes=new Map()
        for(const uri of Array.isArray(attach)?attach:[]){
          const home=typeof uri==='string'&&locate?await locate(uri.trim()):null
          if(home&&home.id!==s.project.id)scopes.set(uri.trim(),await access.resolve(home.id,req.headers.authorization))
        }
        return uri=>scopes.get(uri)
      }
      // Messages between colleagues are sent from any space, a read-only one included: only an attachment needs rights,
      // and those are the sender's own in the project the attached entry lives in.
      // A local file for a message goes up first and is kept as it is; the message then names it in files.
      app.post(`${base}/context/messages/files`,receive,read(async(req,s)=>{
        try{
          access.requireWrite?.(s)
          ownSpaceOnly(s)
          if(!req.file)throw appError('UPLOAD_MULTIPART_NEEDED',400)
          let meta={}
          try{meta=JSON.parse(String(req.body?.meta??'{}'))}catch{throw appError('UPLOAD_META_INVALID',400)}
          const file=await context.keepFile(s,{name:String(meta?.fileName??'').trim(),path:req.file.path,size:req.file.size})
          if(groups && s.principal?.kind==='user')await groups.remember(s.principal.id,file.fileId)
          return file
        }finally{if(req.file?.path)await rm(req.file.path,{force:true}).catch(()=>{})}
      }))
      const uploadOwner = s => ({ ownerKind: s.principal.kind, ownerId: s.principal.id, projectId: s.project.id })
      const requireFileStore = () => { if (!fileStore) throw appError('FILE_LARGE_UNAVAILABLE', 503, { max: 50 }) }
      app.get(`${base}/context/messages/files/limits`,read(async()=>fileLimits({fileStore,objectStore,importFrom:context.importUploadFrom?.()??0})))
      // Starting a large file for a message: the answer says how it goes up, straight to object storage (`transport:
      // 'direct'`, finished with files/direct-uploads/complete) or in chunks onto this server's disk (`transport: 'relay'`,
      // the routes that follow, which also finish an upload through the disk begun before object storage was switched on).
      app.post(`${base}/context/messages/files/uploads`,read(async(req,s)=>{access.requireWrite?.(s);ownSpaceOnly(s);if(!s.principal?.id)throw appError('CONTEXT_USER_NEEDED',403);const body=req.body||{},name=String(body.fileName??'').normalize('NFC').replace(/[\\/\u0000-\u001f]+/g,' ').trim().slice(0,200);if(!name)throw appError('UPLOAD_FILE_MISSING',400);return startLargeUpload({fileStore,objectStore,owner:uploadOwner(s),name,size:body.size})}))
      app.get(`${base}/context/messages/files/uploads/:uploadId`,read((req,s)=>{requireFileStore();return fileStore.status(req.params.uploadId,uploadOwner(s))}))
      app.post(`${base}/context/messages/files/uploads/:uploadId/chunks`,async(req,res)=>{res.set({'Cache-Control':'no-store',Vary:'Authorization'});try{const s=await scopeFor(req);access.requireWrite?.(s);ownSpaceOnly(s);requireFileStore();const result=await fileStore.chunk(req.params.uploadId,uploadOwner(s),Number(req.query.offset),req,Number(req.headers['content-length']));await access.assertCurrent(s);res.json(result)}catch(error){fail(res,error)}})
      app.post(`${base}/context/messages/files/uploads/:uploadId/complete`, read(async (req, s) => {
        access.requireWrite?.(s); ownSpaceOnly(s); requireFileStore(); const { sha256 } = bodyFields(req.body || {}, ['sha256']); const file = await fileStore.complete(req.params.uploadId, uploadOwner(s), info => context.keepStoredFile(s, info), { sha256 })
        if (groups && s.principal?.kind === 'user') await groups.remember(s.principal.id, file.fileId)
        return file
      }))
      app.post(`${base}/context/messages/files/uploads/:uploadId/abort`,read(async(req,s)=>{access.requireWrite?.(s);requireFileStore();return fileStore.abort(req.params.uploadId,uploadOwner(s))}))
      app.post(`${base}/context/messages`,read(async(req,s)=>{
        const input=bodyFields(req.body||{},['to','body','card','attach','files','agent','fromAgent','kind','departments','shared','requestId','replyToId','fromSession','fromCwd'])
        const fromAgent = input.fromAgent || req.get('X-Dazi-Agent')
        const sent = await messages.send(s, { ...input, fromAgent }, { via: 'agent', scopeOf: await homes(req,s,input.attach) })
        // Where the sender sees whether it was read and how it ended.
        return !sent.group&&panelLink&&s.principal?.kind==='user'?{...sent,panelUrl:await panelLink(req,s.principal.id).catch(()=>undefined)}:sent
      }))
      // open=1 keeps to what still needs someone; with (a name or an id) to one person; q to words in the message or its ending.
      app.get(`${base}/context/messages`,read(async(req,s)=>{
        const want={open:req.query.open==='1',limit:req.query.limit,peer:req.query.with,q:req.query.q}
        // box=all looks both ways: what this person received and what they sent, for finding what someone said.
        return {messages:req.query.box==='sent'?await messages.sent(s.principal,want):req.query.box==='all'?await messages.search(s.principal,want):await messages.inbox(s.principal,{unread:req.query.unread==='1',...want})}
      }))
      app.post(`${base}/context/messages/:id/read`,read((req,s)=>messages.open(s.principal,req.params.id)))
      app.post(`${base}/context/messages/:id/close`,read((req,s)=>messages.close(s.principal,req.params.id)))
      // From here it is the agent acting: its face on a message, its pat. The service keeps both rare.
      if (strongPokes) app.post(`${base}/context/messages/nudge`, read((req,s) => {
        const { messageId, tier, to, quote } = bodyFields(req.body || {}, ['messageId', 'tier', 'to', 'quote'])
        return strongPokes.trigger(s.principal, { messageId, tier: tier ?? 'normal', to, quote }, { via: 'agent' })
      }))
      app.post(`${base}/context/messages/pat`,read((req,s)=>messages.pat(s.principal,{to:req.body?.to,fromAgent:req.body?.fromAgent},'agent')))
      if (messageForward) {
        app.post(`${base}/context/messages/forward/preview`, read((req, s) => {
          const input = bodyFields(req.body || {}, ['sourceType', 'messageId', 'groupId', 'targetType', 'to', 'recipientId', 'targetGroupId'])
          return messageForward.preview(s.principal, input)
        }))
        app.post(`${base}/context/messages/forward`, read((req, s) => {
          const input = bodyFields(req.body || {}, ['sourceType', 'messageId', 'groupId', 'targetType', 'to', 'recipientId', 'targetGroupId', 'note', 'skipUnavailable', 'skipKeys', 'requestId', 'fromAgent', 'fromSession', 'fromCwd'])
          return messageForward.forward(s.principal, { ...input, fromAgent: input.fromAgent || req.get('X-Dazi-Agent') || undefined }, { via: 'agent' })
        }))
      }
      app.post(`${base}/context/messages/:id/react`,read((req,s)=>messages.react(s.principal,req.params.id,{emoji:req.body?.emoji,on:req.body?.on,fromAgent:req.body?.fromAgent},'agent')))
      app.post(`${base}/context/messages/:id/dismiss`,read((req,s)=>messages.dismiss(s.principal,req.params.id)))
      app.post(`${base}/context/messages/:id/working`,read((req,s)=>messages.working(s.principal,req.params.id,req.body?.note,'agent',{waiting:req.body?.waiting,waitRef:req.body?.waitRef},req.get('X-Dazi-Agent'),{clear:req.body?.clear===true})))
      app.post(`${base}/context/messages/:id/outcome`,read(async(req,s)=>{
        const input=bodyFields(req.body||{},['outcome','note','attach','files'])
        return messages.report(s.principal,req.params.id,input,{scope:s,scopeOf:await homes(req,s,input.attach),fromAgent:req.get('X-Dazi-Agent')})
      }))
      // A job handed to several people, as the one who handed it out sees it.
      app.get(`${base}/context/messages/tasks`,read(async(req,s)=>({tasks:await messages.tasks(s.principal,{open:req.query.open==='1',limit:req.query.limit})})))
      app.get(`${base}/context/messages/tasks/:taskId`,read((req,s)=>messages.task(s.principal,req.params.taskId)))
      app.post(`${base}/context/messages/:id/delete`,read((req,s)=>messages.remove(s.principal,req.params.id)))
      app.get(`${base}/context/messages/:id/files/:fileId`,async(req,res)=>{
        try{
          const scope=await scopeFor(req)
          const file=await messages.file(scope.principal,req.params.id,req.params.fileId)
          await sendStoredFile(req,res,file,{'Content-Type':file.mime,'Content-Length':String(file.size),'Content-Disposition':`attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`})
        }catch(error){fail(res,error)}
      })
    }
    if(directory){
      // The directory is about the person, not the project they happen to call from: which projects exist for them to join.
      const person=async s=>{if(s.principal?.kind!=='user')throw appError('PROJECT_DIRECTORY_PERSONAL_NEEDED',403);return {id:s.principal.id,name:s.principal.name,isAdmin:Boolean((await directory.user(s.principal.id))?.isAdmin)}}
      app.get(`${base}/context/directory`,read(async(_req,s)=>directory.list(await person(s))))
      app.post(`${base}/context/projects`,read(async(req,s)=>directory.create(await person(s),bodyFields(req.body||{},['name','client','industry','description','ownerId']))))
      app.post(`${base}/context/access-requests`,read(async(req,s)=>{const {project,reason}=bodyFields(req.body||{},['project','reason']);return directory.request(await person(s),project,reason)}))
      app.post(`${base}/context/listing`,read(async(req,s)=>directory.setListing(await person(s),s.project.id,bodyFields(req.body||{},['visibility']).visibility,{role:s.principal.role})))
    }
    if(parents){
      // Filing a project under a parent project (项目上下级). Like the directory it is about the person and the projects
      // they name, not the project they happen to call from; who may do what is decided in project-parents.mjs.
      const person=async s=>{if(s.principal?.kind!=='user')throw appError('PROJECT_PARENT_PERSONAL_NEEDED',403);return {id:s.principal.id,name:s.principal.name,isAdmin:Boolean((await identity?.getUser?.(s.principal.id))?.isAdmin)}}
      app.get(`${base}/context/project-parent`,read(async(req,s)=>parents.status(await person(s),typeof req.query.project==='string'&&req.query.project?req.query.project:s.project.id)))
      app.post(`${base}/context/project-parent`,read(async(req,s)=>{const {project,parent,reason}=bodyFields(req.body||{},['project','parent','reason']);return parents.link(await person(s),project||s.project.id,parent,reason)}))
      app.post(`${base}/context/project-parent/clear`,read(async(req,s)=>parents.unlink(await person(s),bodyFields(req.body||{},['project']).project||s.project.id)))
      app.get(`${base}/context/project-parent/requests`,read(async(req,s)=>parents.requests(await person(s),{status:typeof req.query.status==='string'&&req.query.status?req.query.status:'pending'})))
      app.post(`${base}/context/project-parent/requests/:id/approve`,read(async(req,s)=>{bodyFields(req.body||{},[]);return parents.approve(await person(s),req.params.id)}))
      app.post(`${base}/context/project-parent/requests/:id/reject`,read(async(req,s)=>parents.reject(await person(s),req.params.id,bodyFields(req.body||{},['reason']).reason)))
      app.post(`${base}/context/project-parent/requests/:id/cancel`,read(async(req,s)=>{bodyFields(req.body||{},[]);return parents.cancel(await person(s),req.params.id)}))
    }
    // An agent may file what it finds untagged; it needs the same write access as importing.
    app.post(`${base}/context/classify`,read((req,s)=>{access.requireWrite?.(s);const {uri,kind}=bodyFields(req.body||{},['uri','kind']);return context.setNoteKind(s,uri,kind)}))
    app.get(`${base}/context/mine`,read((_req,s)=>context.myNotes(s)))
    app.post(`${base}/context/delete`,read((req,s)=>{access.requireWrite?.(s);return context.removeOwnNote(s,bodyFields(req.body||{},['uri']).uri)}))
    app.get(`${base}/context/browse`,read((req,s)=>context.browse(s,{uri:req.query.uri})))
    app.get(`${base}/context/read`,read(async(req,s)=>{
      try { return await context.read(s,{uri:req.query.uri,offset:req.query.offset,limit:req.query.limit}) }
      catch (error) {
        if (error.message === 'RESOURCE_NOT_FOUND') throw appError('OV_NOT_FOUND', 404)
        throw error
      }
    }))
    // Originals of pushed files (documents, audio, video, images), only within the caller's project.
    if(context.file)app.get(`${base}/context/files/:id`,async(req,res)=>{
      try{
        const scope=await scopeFor(req)
        const file=await context.file(scope,req.params.id)
        await sendStoredFile(req,res,file,{'Content-Type':file.mime,'Content-Length':String(file.size),'Content-Disposition':`attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`})
      }catch(error){fail(res,error)}
    })
  }
  if(diagnostics) {
    const reportUser = async scope => {
      if(scope.principal?.kind !== 'user') throw appError('DIAGNOSTIC_PERSONAL_NEEDED',403)
      return identity?.getUser ? (await identity.getUser(scope.principal.id) || scope.principal) : scope.principal
    }
    app.post(`${base}/context/reports`,read(async(req,s)=>diagnostics.submit(await reportUser(s),{...bodyFields(req.body||{},['note','client','to']),source:'cli'})))
    app.get(`${base}/context/reports`,read(async(req,s)=>diagnostics.list(await reportUser(s),{user:req.query.user,limit:req.query.limit})))
    app.get(`${base}/context/reports/:id`,read(async(req,s)=>diagnostics.get(await reportUser(s),req.params.id)))
  }
  app.get(`${base}/status`,read((_req,s)=>access.publicScope(s)))
  app.get(`${base}/list`,read((req,s)=>resources.list(s,{spaceId:req.query.spaceId})))
  for(const name of ['read','source','search'])app.get(`${base}/${name}`,read((req,s)=>resources[name](s,req.query)))
  app.get(`${base}/tasks/:id`,route(async req=>{
    const scope=await access.authenticate(req.params.projectId,req.headers.authorization)
    const result=await operations.get(storageScope(scope),req.params.id)
    if(result.spaceId){const live=await scopeFor(req);access.requireMember(live,result.spaceId,{forSync:true});await access.guardTarget(live,result.spaceId)}
    await access.authenticate(req.params.projectId,req.headers.authorization)
    return result
  }))
  app.post(`${base}/add-resource`,route(async req=>{
    const kind='ov-add'
    const input=bodyFields(req.body,['spaceId','idempotencyKey','title','content']),scope=await scopeFor(req)
    access.requireWrite?.(scope)
    const member=access.requireMember(scope,input.spaceId,{forSync:true})
    validateNewDocument(input)
    const operationInput={scope:storageScope(scope),key:input.idempotencyKey,kind,spaceId:member.spaceId,body:input}
    const replay=await operations.replay(operationInput)
    if(replay){await access.guardTarget(scope,member.spaceId);return replay}
    access.requireMember(scope,input.spaceId)
    const result=await operations.execute(operationInput,async mark=>{
      await access.guardTarget(scope,member.spaceId)
      const config={...scope.config,authorizationGuard:()=>access.guardTarget(scope,member.spaceId),onCreated:result=>mark('created',result)}
      return writeContent({...input,kind,spaceId:member.spaceId},member.source,config)
    })
    await access.guardTarget(scope,member.spaceId)
    return result
  }))
  if(contextRepository){
    const context=handler=>route(async req=>{const s=await access.authenticate(req.params.projectId,req.headers.authorization);const result=await handler(req,s,storageScope(s));await access.authenticate(req.params.projectId,req.headers.authorization);return result})
    app.get(`${base}/contexts`,context(async(req,_s,key)=>({caches:await contextRepository.list({spaceId:key,q:req.query.q})})))
    app.get(`${base}/contexts/:id`,context(async(req,_s,key)=>{const cache=await contextRepository.get(req.params.id,key);if(!cache)throw appError('CACHE_NOT_FOUND',404);return{cache}}))
    const save=context(async(req,s,key)=>{
      access.requireWrite?.(s)
      const body=bodyFields(req.body,['title','project','purpose','tags','summary','content','sessionRef','labelsConfirmed','revision'])
      const input={...body,project:s.project.name};validateContext(input)
      if(req.params.id){if(!Number.isInteger(body.revision)||!await contextRepository.get(req.params.id,key))throw appError('CACHE_REVISION_MISSING',409,null,{key:'admin.cache.revisionOrMissing'})}
      await access.authenticate(req.params.projectId,req.headers.authorization)
      return{cache:await contextRepository.save(input,key,req.params.id,req.params.id?body.revision:undefined)}
    })
    app.post(`${base}/contexts`,save);app.put(`${base}/contexts/:id`,save)
    app.delete(`${base}/contexts/:id`,context((req,s,key)=>{access.requireWrite?.(s);return contextRepository.remove(req.params.id,key)}))
  }
  app.use(base,(error,req,res,_next)=>res.status(error.status||400).json({error:t(localeOf(req),error.type==='entity.too.large'?'skill.request.tooLarge':'skill.request.bodyInvalid')}))
}
