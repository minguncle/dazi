// @vitest-environment node
import { it, expect } from 'vitest'
import { createKnowledgeBaseProjectResources } from '../server/knowledge-base-project-resources.mjs'

function fixture() {
  const scope = { project: { id: 'p' }, config: {}, members: ['a','b'].map(id => ({ spaceId: id, name: id.toUpperCase(), readable: true, source: { id }, targetUri: `viking://resources/${id}` })) }
  let changed = false
  const access = { assertCurrent: async () => { if (changed) throw Object.assign(new Error('changed'), { statusCode: 409 }); return scope }, requireMember: (s,id) => { const m=s.members.find(m=>m.spaceId===id&&m.readable);if(!m)throw new Error('denied');return m }, encodeCursor: async (_s,p) => JSON.stringify(p), decodeCursor: async (_s,c) => JSON.parse(c) }
  const calls=[]
  const resources = createKnowledgeBaseProjectResources({ access, listMappings: async id => [{ nodeToken: id, resourceUri: `viking://resources/${id}/doc`, pageUrl: `https://docs.example.test/resources/${id}` }], viking: async (_c,action,payload) => { calls.push({action,...payload}); if(action==='read') return 'content';return { resources: [{ uri: `${payload.targetUri}/doc/file.md`, score: 1 }, { uri: 'viking://resources/private/doc/file.md' },{uri:`${payload.targetUri}/unmapped.md`}] } } })
  return {scope,resources,calls,change:()=>{changed=true}}
}
it('searches only member roots and returns only mapped resources with source provenance',async()=>{
  const f=fixture();const result=await f.resources.search(f.scope,{q:'hello',limit:5})
  expect(f.calls.map(c=>c.targetUri)).toEqual(['viking://resources/a','viking://resources/b'])
  expect(result.resources).toHaveLength(2)
  expect(result.resources[0].source).toMatchObject({spaceId:'a',libraryName:'A',url:'https://docs.example.test/resources/a'})
  expect(result.partial).toBe(false)
})
it('rejects prefix/traversal and rechecks current scope after reads',async()=>{
  const f=fixture()
  for(const uri of ['viking://resources/ab/doc','viking://resources/a/%252e%252e/private','viking://resources/a/unmapped']) await expect(f.resources.read(f.scope,{uri})).rejects.toThrow()
  expect(f.calls).toHaveLength(0)
  expect(await f.resources.read(f.scope,{uri:'viking://resources/a/doc/file.md'})).toMatchObject({content:'content'})
  f.change();await expect(f.resources.read(f.scope,{uri:'viking://resources/a/doc/file.md'})).rejects.toMatchObject({statusCode:409})
})
it('pages library searches with query-bound cursors and explicit failure warnings',async()=>{
  const f=fixture(); f.scope.members=Array.from({length:22},(_,i)=>({spaceId:String(i),name:String(i),readable:true,targetUri:`viking://resources/${i}`,source:{id:String(i)}}))
  const first=await f.resources.search(f.scope,{q:'hello',limit:2})
  expect(first.scannedLibraries).toBe(20);expect(first.remainingLibraries).toBe(2);expect(first.nextCursor).toBeTruthy()
  await expect(f.resources.search(f.scope,{q:'different',limit:2,cursor:first.nextCursor})).rejects.toThrow()
  const second=await f.resources.search(f.scope,{q:'hello',limit:2,cursor:first.nextCursor});expect(second.scannedLibraries).toBe(2);expect(second.nextCursor).toBeNull()
  const failed=createKnowledgeBaseProjectResources({access:{assertCurrent:async()=>{}},listMappings:async()=>[],viking:async()=>{throw new Error('secret')}})
  await expect(failed.search(f.scope,{q:'test'})).rejects.toMatchObject({statusCode:503})
  f.scope.members.forEach(m=>{m.readable=false;m.reason='核验失败'})
  await expect(failed.search(f.scope,{q:'test'})).rejects.toMatchObject({statusCode:503})
})
it('passes an optional tag filter to every library search and binds it to the cursor',async()=>{
  const f=fixture()
  await f.resources.search(f.scope,{q:'hello',limit:5,tags:'type=规范, 产品=ABC'})
  expect(f.calls.map(c=>c.filter)).toEqual(Array(2).fill({op:'and',conds:[{op:'must',field:'search_tags',conds:['type=规范']},{op:'must',field:'search_tags',conds:['产品=abc']}]}))
  f.calls.length=0
  await f.resources.search(f.scope,{q:'hello',limit:5})
  expect(f.calls.every(c=>!('filter' in c))).toBe(true)
  await expect(f.resources.search(f.scope,{q:'hello',tags:'坏标签'})).rejects.toMatchObject({statusCode:400})
  f.scope.members=Array.from({length:22},(_,i)=>({spaceId:String(i),name:String(i),readable:true,targetUri:`viking://resources/${i}`,source:{id:String(i)}}))
  const first=await f.resources.search(f.scope,{q:'hello',limit:2,tags:'type=规范'})
  await expect(f.resources.search(f.scope,{q:'hello',limit:2,cursor:first.nextCursor})).rejects.toMatchObject({statusCode:409})
  await expect(f.resources.search(f.scope,{q:'hello',limit:2,tags:'type=规范',cursor:first.nextCursor})).resolves.toMatchObject({nextCursor:null})
})
