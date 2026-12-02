// @vitest-environment node
import { it,expect } from 'vitest'
import express from 'express'
import { createMemoryKnowledgeBaseProjectStore } from '../server/knowledge-base-project-store.mjs'
import { createKnowledgeBaseProjectAccess,projectIdentityHash } from '../server/knowledge-base-project-access.mjs'
import { registerProjectSkillRoutes } from '../server/knowledge-base-project-skill-routes.mjs'
import { createProjectContextRepository } from '../server/knowledge-base-project-memory.mjs'

it('keeps project caches local, isolated and readable after rename; deleted-project history stays in management',async()=>{
  const config={openvikingUrl:'https://storage.example'}
  const store=createMemoryKnowledgeBaseProjectStore({spaces:[{spaceId:'a',name:'A'}],identityHash:projectIdentityHash(config)})
  const p=await store.create({name:'项目 A'}),q=await store.create({name:'项目 B'})
  await store.bind({spaceId:'a',projectId:p.id,expectedRevision:0})
  let upstream=0
  const access=createKnowledgeBaseProjectAccess({store,getIdentityConfig:async()=>config,getConfig:async()=>{upstream++;return config},getSigningSecret:async()=>'secret',listSources:async()=>[{id:'s',spaceId:'a',state:'ready',targetUri:'viking://resources/a'}],checkResource:async()=>true})
  const token=await access.issue(p.id);upstream=0
  const records=new Map(),raw={list:async({spaceId}={})=>[...records.values()].filter(r=>!spaceId||r.spaceId===spaceId),get:async(id,spaceId)=>{const r=records.get(id);return r&&(!spaceId||r.spaceId===spaceId)?r:null},save:async(input,spaceId,id='c',revision)=>{if(revision!=null&&revision!==records.get(id)?.revision)throw new Error('conflict');const r={...input,id,spaceId,revision:(revision||0)+1};records.set(id,r);return r},remove:async()=>({removed:true})}
  const repo=createProjectContextRepository(raw,store),app=express()
  registerProjectSkillRoutes(app,{access,contextRepository:repo})
  const server=await new Promise(r=>{const s=app.listen(0,'127.0.0.1',()=>r(s))}),url=`http://127.0.0.1:${server.address().port}/api/kb-projects/${p.id}/skill-api/contexts`
  const headers={Authorization:`Bearer ${token}`,'Content-Type':'application/json'}
  const body={title:'上下文',project:'forged B',purpose:'恢复',tags:['测试'],summary:'摘要',content:'原始会话',labelsConfirmed:true}
  try {
    expect((await fetch(url,{method:'POST',headers,body:JSON.stringify({...body,labelsConfirmed:false})})).status).toBe(400)
    const saved=await(await fetch(url,{method:'POST',headers,body:JSON.stringify(body)})).json()
    expect(saved.cache).toMatchObject({project:'项目 A',content:'原始会话'});expect(saved.cache.spaceId).toBe(`kbproject:${p.id}:${projectIdentityHash(config)}`)
    expect(await repo.get('c',`kbproject:${q.id}:${projectIdentityHash(config)}`)).toBeNull()
    await store.update(p.id,{name:'新项目',description:'',expectedRevision:1})
    expect((await(await fetch(url+'/c',{headers})).json()).cache).toMatchObject({project:'新项目',content:'原始会话'})
    expect((await fetch(url+'/c',{method:'PUT',headers,body:JSON.stringify(body)})).status).toBe(409)
    await store.remove(p.id,2)
    expect((await fetch(url,{headers})).status).toBe(404)
    // The label is said in the reader's language (docs/i18n.md): Chinese here, English for someone who reads English.
    expect((await repo.list(undefined,{locale:'zh-CN'}))[0]).toMatchObject({project:'新项目',projectDeleted:true,scopeLabel:'新项目（已删除项目）'})
    expect((await repo.list(undefined,{locale:'en'}))[0]).toMatchObject({project:'新项目',projectDeleted:true,scopeLabel:'新项目 (deleted project)'})
    expect(records.get('c').project).toBe('项目 A');expect(upstream).toBe(0)
  } finally {server.closeAllConnections();await new Promise(r=>server.close(r))}
})
