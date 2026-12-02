// @vitest-environment node
import { it, expect } from 'vitest'
import { createMemoryProjectOperationStore, createProjectOperations } from '../server/knowledge-base-project-operations.mjs'

it('claims one operation and replays it without repeating writes, including across service restarts',async()=>{
  const store=createMemoryProjectOperationStore();const service=createProjectOperations(store);let count=0
  const input={scope:'p:user',key:'request-123456',kind:'document',spaceId:'a',body:{content:'x'}}
  const run=async mark=>{count++;await mark('created',{wikiUrl:'https://wiki.example.test/1'});return {ok:true}}
  const a=await service.execute(input,run);expect(a.state).toBe('ready')
  expect(await createProjectOperations(store).execute(input,run)).toMatchObject({state:'ready',replayed:true})
  expect(count).toBe(1)
  await expect(service.execute({...input,body:{content:'different'}},run)).rejects.toMatchObject({statusCode:409})
})
it('never recreates partial or unknown writes and preserves known source links',async()=>{
  const service=createProjectOperations(createMemoryProjectOperationStore());let count=0
  const input={scope:'p:user',key:'request-123456',kind:'document',spaceId:'a',body:{content:'x'}}
  const result=await service.execute(input,async mark=>{count++;await mark('created',{nodeToken:'1',wikiUrl:'https://wiki.example.test/1'});throw new Error('upstream secret')})
  expect(result).toMatchObject({state:'partial',result:{wikiUrl:'https://wiki.example.test/1'}})
  expect(JSON.stringify(result)).not.toContain('secret')
  await service.execute(input,async()=>count++);expect(count).toBe(1)
  expect(await service.execute({...input,key:'request-987654'},async()=>{throw new Error('unknown')})).toMatchObject({state:'unknown'})
  expect(await service.execute({...input,key:'request-987655'},async()=>{throw Object.assign(new Error('timeout'),{partialResult:{title:'Doc',documents:[],state:'partial'}})})).toMatchObject({state:'unknown',result:null})
})
it('serializes concurrent same-key claims and scopes task lookup',async()=>{
  const service=createProjectOperations(createMemoryProjectOperationStore());let release
  const blocked=new Promise(r=>{release=r});let writes=0
  const input={scope:'p:user',key:'request-123456',kind:'document',spaceId:'a',body:{}}
  const first=service.execute(input,async()=>{writes++;await blocked;return{ok:true}})
  await new Promise(r=>setTimeout(r,0));const second=await service.execute(input,async()=>writes++)
  expect(second.state).toBe('running');release();const done=await first
  expect(writes).toBe(1)
  await expect(service.get('other',done.id)).rejects.toMatchObject({statusCode:404})
})
