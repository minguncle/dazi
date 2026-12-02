// @vitest-environment node
import { it, expect } from 'vitest'
import { createMemoryKnowledgeBaseProjectStore } from '../server/knowledge-base-project-store.mjs'
import { createKnowledgeBaseProjectAccess, projectIdentityHash, canonicalProjectUri, isProjectUriWithin } from '../server/knowledge-base-project-access.mjs'

export async function projectFixture(options={}) {
  let config = { openvikingUrl: 'http://server', userApiKey: 'secret' }
  const store = createMemoryKnowledgeBaseProjectStore({ spaces: [{ spaceId: 'a', name: 'A' }, { spaceId: 'b', name: 'B' }, { spaceId: 'c', name: 'C' }], identityHash: projectIdentityHash(config) })
  const p = await store.create({ name: '项目 A' }), q = await store.create({ name: '项目 B' })
  await store.bindMany(p.id, [{ spaceId: 'a', expectedRevision: 0 }, { spaceId: 'b', expectedRevision: 0 }])
  await store.bind({ spaceId: 'c', projectId: q.id, expectedRevision: 0 })
  const sources = ['a', 'b', 'c'].map(id => ({ id: `source-${id}`, spaceId: id, state: 'ready', targetUri: `viking://resources/${id}` }))
  const access = createKnowledgeBaseProjectAccess({ store, getConfig: async () => config, getSigningSecret: async () => 'test-signing-secret', listSources: async () => sources, checkResource: async () => true,...options })
  const credential = await access.issue(p.id)
  return { store, p, q, sources, access, credential, config, setConfig: c => { config = c } }
}
it('scopes opaque project credentials to live members, identity and epoch', async () => {
  const f = await projectFixture(), auth = `Bearer ${f.credential}`
  const scope = await f.access.resolve(f.p.id, auth)
  expect(scope.members.map(m => m.spaceId)).toEqual(['a', 'b'])
  await expect(f.access.resolve(f.q.id, auth)).rejects.toMatchObject({ statusCode: 401 })
  f.setConfig({ ...f.config, userApiKey: 'refreshed' })
  expect((await f.access.resolve(f.p.id, auth)).members).toHaveLength(2)
  await f.store.bind({ spaceId: 'a', projectId: null, expectedRevision: 1 })
  expect((await f.access.resolve(f.p.id, auth)).members.map(m => m.spaceId)).toEqual(['b'])
  await expect(f.access.assertCurrent(scope, 'a')).rejects.toMatchObject({ statusCode: 409 })
  await f.store.rotate(f.p.id)
  await expect(f.access.resolve(f.p.id, auth)).rejects.toMatchObject({ statusCode: 401 })
})
it('invalidates cursors on availability changes without quadratic resource checks',async()=>{
  let checks=0,available=true
  const f=await projectFixture({checkResource:async uri=>{checks++;return !uri.endsWith('/a')||available}}),auth=`Bearer ${f.credential}`
  const scope=await f.access.resolve(f.p.id,auth),cursor=await f.access.encodeCursor(scope,{offset:1})
  checks=0;await f.access.assertCurrent(scope,'a');await f.access.assertCurrent(scope,'b');await f.access.assertCurrent(scope)
  expect(checks).toBeLessThanOrEqual(4)
  available=false
  await expect(f.access.decodeCursor(await f.access.resolve(f.p.id,auth),cursor)).rejects.toMatchObject({statusCode:409})
})
it('rechecks identity after slow upstream verification and detects changed document mappings',async()=>{
  let mappings=[{resourceUri:'viking://resources/a/doc',nodeToken:'n'}],switchUser=()=>{}
  const f=await projectFixture({listMappings:async()=>mappings,checkResource:async()=>{switchUser();return true}}),auth=`Bearer ${f.credential}`
  const scope=await f.access.resolve(f.p.id,auth)
  mappings=[];await expect(f.access.assertCurrent(scope)).rejects.toMatchObject({statusCode:409})
  switchUser=()=>f.setConfig({...f.config,openvikingUrl:'https://other.example'})
  await expect(f.access.resolve(f.p.id,auth)).rejects.toThrow()
})
it('memory authentication stays local and root verification has bounded concurrency/time',async()=>{
  let calls=0,active=0,peak=0
  const f=await projectFixture({verificationBudgetMs:25,checkResource:async()=>{active++;peak=Math.max(peak,active);await new Promise(r=>setTimeout(r,2));active--;return true}})
  const access=createKnowledgeBaseProjectAccess({store:f.store,getIdentityConfig:async()=>f.config,getConfig:async()=>{calls++;return f.config},getSigningSecret:async()=>'test-signing-secret',listSources:async()=>f.sources,checkResource:async()=>true})
  await access.authenticate(f.p.id,`Bearer ${f.credential}`)
  expect(calls).toBe(0);expect(peak).toBe(2)
})
it('denies stale catalogue identity, switched users and deleted project packages', async () => {
  const f = await projectFixture(), auth = `Bearer ${f.credential}`
  await f.store.replaceCatalogue([{ spaceId: 'a', name: 'A' }], 'wrong-identity')
  await expect(f.access.resolve(f.p.id, auth)).rejects.toMatchObject({ statusCode: 409 })
  f.setConfig({ ...f.config, openvikingUrl: 'https://other.example' })
  await expect(f.access.resolve(f.p.id, auth)).rejects.toMatchObject({ statusCode: 401 })
  await f.store.remove(f.p.id, 1)
  await expect(f.access.resolve(f.p.id, auth)).rejects.toMatchObject({ statusCode: 404 })
})
it('repairs the catalogue before management download and resolves only newly visible members', async () => {
  const f = await projectFixture()
  await f.store.replaceCatalogue([{ spaceId: 'a', name: 'A' }, { spaceId: 'b', name: 'B' }], 'old')
  let refreshes = 0
  const access = createKnowledgeBaseProjectAccess({
    store: f.store, getConfig: async () => f.config, getSigningSecret: async () => 'secret',
    listSources: async () => f.sources, checkResource: async () => true,
    ensureCatalogue: async () => {
      refreshes++
      await f.store.replaceCatalogue([{ spaceId: 'b', name: 'B' }], projectIdentityHash(f.config))
    },
  })
  const scope = await access.resolve(f.p.id, null, { management: true })
  expect(refreshes).toBe(1)
  expect(scope.members.map(m => m.spaceId)).toEqual(['b'])
  await expect(access.resolve(f.p.id, 'Bearer invalid')).rejects.toMatchObject({ statusCode: 401 })
  expect(refreshes).toBe(1)
})
it('bounds stalled verification across forty libraries to three concurrent calls and one total budget', async () => {
  const config={openvikingUrl:'https://storage.example'},spaces=Array.from({length:40},(_,i)=>({spaceId:`s${i}`,name:`库${i}`}))
  const store=createMemoryKnowledgeBaseProjectStore({spaces,identityHash:projectIdentityHash(config)})
  let checks=0
  const access=createKnowledgeBaseProjectAccess({store,getConfig:async()=>config,getSigningSecret:async()=>'secret',listSources:async()=>spaces.map(s=>({id:s.spaceId,spaceId:s.spaceId,state:'ready',targetUri:`viking://resources/${s.spaceId}`})),checkResource:()=>{checks++;return new Promise(()=>{})},verificationBudgetMs:35})
  const started=Date.now(),scope=await access.resolve('general',null,{management:true})
  expect(scope.members).toHaveLength(40)
  expect(scope.members.every(m=>!m.readable)).toBe(true)
  expect(checks).toBe(3)
  expect(Date.now()-started).toBeLessThan(500)
})
it('lists unavailable members but rejects targets that are unimported, invisible or unmapped', async () => {
  const f = await projectFixture(); f.sources[1].state = 'unimported'
  const scope = await f.access.resolve(f.p.id, `Bearer ${f.credential}`)
  expect(scope.members[1]).toMatchObject({ spaceId: 'b', readable: false, writable: false })
  expect(() => f.access.requireMember(scope, 'b')).toThrow()
  expect(() => f.access.requireMember(scope, 'c')).toThrow()
  await f.store.replaceCatalogue([{ spaceId: 'b', name: 'B' }], projectIdentityHash(f.config))
  expect((await f.access.resolve(f.p.id, `Bearer ${f.credential}`)).members).toHaveLength(1)
})
it('normalizes Unicode URIs and rejects prefix, encoded traversal and alternate roots', () => {
  expect(canonicalProjectUri('viking://resources/%E4%BC%9A%E8%AE%AE/doc.md')).toBe('viking://resources/会议/doc.md')
  expect(isProjectUriWithin('viking://resources/ab/doc', 'viking://resources/a')).toBe(false)
  for (const uri of ['viking://resources/a/%252e%252e/b', 'viking://resources/a/../b', 'viking://user/a', 'viking://resources/a?x', 'viking://resources/a\\b']) expect(() => canonicalProjectUri(uri)).toThrow()
})
