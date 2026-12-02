// @vitest-environment node
import { it, expect } from 'vitest'
import express from 'express'
import JSZip from 'jszip'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { createMemoryKnowledgeBaseProjectStore } from '../server/knowledge-base-project-store.mjs'
import { createKnowledgeBaseProjectAccess, projectIdentityHash } from '../server/knowledge-base-project-access.mjs'
import { createPlatformManagementAuth, normalizePlatformPrefix, usesRouteOwnedSkillAuth } from '../server/platform-management-auth.mjs'
import { registerProjectSkillRoutes, registerProjectSkillDownloadRoutes } from '../server/knowledge-base-project-skill-routes.mjs'
import { buildProjectSkillArchive } from '../server/knowledge-base-project-skill.mjs'
import { isolatedPotluckEnv } from './test/potluck-env.mjs'
import { createMemoryIdentityStore } from '../server/identity-store.mjs'
import { signedInBrowsers } from './test/web-session.mjs'

it('downloads an opaque package through management auth and rejects its real CLI after epoch rotation', async () => {
  const config={openvikingUrl:'https://storage.example'},store=createMemoryKnowledgeBaseProjectStore({spaces:[{spaceId:'a',name:'测试库'}]})
  const project=await store.create({name:'测试项目'});await store.bind({spaceId:'a',projectId:project.id,expectedRevision:0})
  let discoveries=0
  const ensureCatalogue=async()=>{ if(await store.catalogueIdentity() === projectIdentityHash(config)) return; discoveries++; await store.replaceCatalogue([{spaceId:'a',name:'测试库'}],projectIdentityHash(config)) }
  const access=createKnowledgeBaseProjectAccess({store,ensureCatalogue,getConfig:async()=>config,getSigningSecret:async()=>'test-only-secret',listSources:async()=>[{id:'a',spaceId:'a',state:'ready',targetUri:'viking://resources/a'}],checkResource:async()=>true})
  // A browser signed in as a 搭伙 administrator: the management guard's only way in.
  const identity=createMemoryIdentityStore(),{sessions,as}=await signedInBrowsers(identity,{boss:{id:'boss',name:'管理员'}});await identity.updateUser('boss',{isAdmin:true})
  const app=express();app.use(normalizePlatformPrefix)
  app.use(createPlatformManagementAuth({sessions}))
  const parser=express.json();app.use((req,res,next)=>usesRouteOwnedSkillAuth(req.path)?next():parser(req,res,next))
  let origin=''
  registerProjectSkillDownloadRoutes(app,{access,store,platformApiBaseUrl:()=>origin+'/api/ov-platform',buildArchive:buildProjectSkillArchive})
  registerProjectSkillRoutes(app,{access})
  app.get('/api/config',(_req,res)=>res.json({protected:true}))
  const server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s))});origin=`http://127.0.0.1:${server.address().port}`
  const directory=await mkdtemp(join(tmpdir(),'kb-project-download-'))
  try{
    const endpoint=origin+`/api/ov-platform/kb-projects/${project.id}/skill`,headers=as('boss')
    expect((await fetch(endpoint)).status).toBe(401)
    expect(discoveries).toBe(0)
    const response=await fetch(endpoint,{headers});expect(response.status,await response.clone().text()).toBe(200)
    expect(discoveries).toBe(1)
    expect(await store.catalogueIdentity()).toBe(projectIdentityHash(config))
    const zip=await JSZip.loadAsync(await response.arrayBuffer()),root=`potluck-project-${project.id}`
    for(const name of ['config.json','scripts/project_client.py']){const target=join(directory,root,name);await mkdir(join(target,'..'),{recursive:true});await writeFile(target,await zip.file(`${root}/${name}`).async('nodebuffer'))}
    const packaged=JSON.parse(await zip.file(`${root}/config.json`).async('string'))
    expect((await fetch(origin+'/api/config',{headers:{Authorization:`Bearer ${packaged.credential}`}})).status).toBe(401)
    const run=()=>new Promise((resolve,reject)=>{const child=spawn(process.platform==='win32'?'python':'python3',[join(directory,root,'scripts/project_client.py'),'libraries'],{env:isolatedPotluckEnv(directory)});let output='';child.stdout.on('data',data=>output+=data);child.stderr.on('data',data=>output+=data);child.on('error',reject);child.on('close',code=>resolve({code,output}))})
    const before=await run();expect(before.code).toBe(0);expect(before.output).toContain('测试库')
    expect((await fetch(endpoint+'/rotate',{method:'POST',headers})).status).toBe(200)
    const after=await run();expect(after.code).not.toBe(0);expect(after.output).not.toContain('viking://resources/a')
    // The package comes in the administrator's language: their own setting, else the link's, the browser's, English.
    for(const [query,extra,name,language] of [['?lang=zh-CN',{},'测试项目-搭伙-Skill.zip','zh-CN'],['',{},'测试项目-Potluck-Skill.zip','en'],['',{'Accept-Language':'zh-CN,zh;q=0.9'},'测试项目-搭伙-Skill.zip','zh-CN']]){
      const got=await fetch(endpoint+query,{headers:{...headers,...extra}})
      expect(got.status).toBe(200);expect(got.headers.get('content-language')).toBe(language);expect(got.headers.get('content-disposition')).toContain(encodeURIComponent(name))
    }
    await identity.setLocale('boss','en')
    const own=await fetch(endpoint+'?lang=zh-CN',{headers});expect(own.headers.get('content-language')).toBe('en');expect(own.headers.get('content-disposition')).toContain(encodeURIComponent('测试项目-Potluck-Skill.zip'))
  }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await rm(directory,{recursive:true,force:true})}
})
