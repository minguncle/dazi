import { createHash, randomUUID } from 'node:crypto'
import { DEFAULT_LOCALE, appError, t } from './i18n/index.mjs'

function stable(value) { if(Array.isArray(value))return value.map(stable);if(value&&typeof value==='object')return Object.fromEntries(Object.keys(value).sort().map(k=>[k,stable(value[k])]));return value }
// Persist references/status only. Raw documents, upstream errors and credentials never enter the journal.
export function safeProjectResult(value) {
  if(!value||typeof value!=='object')return null
  const allowed=['title','nodeToken','objToken','objType','wikiUrl','state','source','sourceUrl','finalUrl','documents','openviking','id','ready']
  const result=Object.fromEntries(allowed.filter(k=>Object.hasOwn(value,k)).map(k=>[k,value[k]]))
  if(result.documents)result.documents=result.documents.map(safeProjectResult)
  return result
}
export async function migrateProjectOperations(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_project_operations (
    id CHAR(36) PRIMARY KEY, scope_key VARCHAR(128) NOT NULL, request_key VARCHAR(128) NOT NULL,
    payload_hash CHAR(64) NOT NULL, kind VARCHAR(40) NOT NULL, space_id VARCHAR(128) NOT NULL,
    state VARCHAR(24) NOT NULL, result_json JSON NULL, created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
    UNIQUE KEY operation_key(scope_key,request_key)
  ) ENGINE=InnoDB`)
}
function hasKnownReference(value) {
  return Boolean(value && (value.nodeToken || value.objToken || value.openviking?.resourceUri || value.documents?.some(hasKnownReference)))
}
export function createProjectOperationStore(pool) {
  const columns='id,scope_key AS scope,payload_hash AS hash,kind,space_id AS spaceId,state,result_json AS result,updated_at AS updatedAt'
  const decode=row=>row&&({...row,result:typeof row.result==='string'?JSON.parse(row.result):row.result})
  // Operations this process claimed and has not finished; startup recovery must not mark them interrupted.
  const owned=new Set()
  const unfinished=['running','created','syncing']
  return {
    async claim(record){
      const [insert]=await pool.query('INSERT IGNORE INTO kb_project_operations (id,scope_key,request_key,payload_hash,kind,space_id,state) VALUES (?,?,?,?,?,?,?)',[record.id,record.scope,record.key,record.hash,record.kind,record.spaceId,'running'])
      const [rows]=await pool.query(`SELECT ${columns} FROM kb_project_operations WHERE scope_key=? AND request_key=?`,[record.scope,record.key])
      const claimed=insert.affectedRows===1
      if(claimed)owned.add(rows[0]?.id??record.id)
      return {claimed,record:decode(rows[0])}
    },
    async update(scope,id,state,result){await pool.query('UPDATE kb_project_operations SET state=?,result_json=? WHERE scope_key=? AND id=?',[state,JSON.stringify(result),scope,id]);if(!unfinished.includes(state))owned.delete(id);return this.get(scope,id)},
    async get(scope,id){const [rows]=await pool.query(`SELECT ${columns} FROM kb_project_operations WHERE scope_key=? AND id=?`,[scope,id]);return decode(rows[0])},
    async byKey(scope,key){const [rows]=await pool.query(`SELECT ${columns} FROM kb_project_operations WHERE scope_key=? AND request_key=?`,[scope,key]);return decode(rows[0])},
    async recover(){
      const mine=[...owned]
      await pool.query(`UPDATE kb_project_operations SET state=IF(result_json IS NULL,'unknown','partial') WHERE state IN ('running','created','syncing')${mine.length?' AND id NOT IN (?)':''}`,mine.length?[mine]:[])
    },
  }
}
export function createMemoryProjectOperationStore() {
  const records=new Map()
  return {
    async claim(record){const key=`${record.scope}:${record.key}`;if(records.has(key))return{claimed:false,record:structuredClone(records.get(key))};records.set(key,{...record,state:'running',result:null});return{claimed:true,record:structuredClone(records.get(key))}},
    async update(scope,id,state,result){for(const r of records.values())if(r.scope===scope&&r.id===id){Object.assign(r,{state,result:structuredClone(result)});return structuredClone(r)}},
    async get(scope,id){return structuredClone([...records.values()].find(r=>r.scope===scope&&r.id===id))},
    async byKey(scope,key){return structuredClone(records.get(`${scope}:${key}`))},
  }
}
export function createProjectOperations(store) {
  // `locale`: the language of the notice an unfinished write carries (the caller's); the default language without it.
  const publicRecord = (r,locale=DEFAULT_LOCALE) => ({id:r.id,kind:r.kind,spaceId:r.spaceId,state:r.state,result:r.result,updatedAt:r.updatedAt,...(['unknown','partial','created','syncing','running'].includes(r.state)?{notice:t(locale,'context.operation.notice')}:{})})
  const keyless = () => appError('REQUEST_INVALID',400,null,{key:'context.invalid.idempotencyKey'})
  return {
    async replay({scope,key,kind,spaceId,body,locale}) {
      if(typeof key!=='string'||!/^[A-Za-z0-9_-]{8,128}$/.test(key))throw keyless()
      const record=await store.byKey(scope,key)
      if(!record)return null
      const hash=createHash('sha256').update(JSON.stringify(stable({kind,spaceId,body}))).digest('hex')
      if(record.hash!==hash)throw appError('CONTEXT_IDEMPOTENCY_REUSED',409)
      return{...publicRecord(record,locale),replayed:true}
    },
    async get(scope,id,{locale}={}){const record=await store.get(scope,id);if(!record)throw appError('CONTEXT_OPERATION_NOT_FOUND',404);return publicRecord(record,locale)},
    async execute({scope,key,kind,spaceId,body,locale},run){
      if(typeof key!=='string'||!/^[A-Za-z0-9_-]{8,128}$/.test(key))throw keyless()
      const hash=createHash('sha256').update(JSON.stringify(stable({kind,spaceId,body}))).digest('hex')
      const claim=await store.claim({id:randomUUID(),scope,key,hash,kind,spaceId})
      if(!claim.record)throw appError('CONTEXT_OPERATION_UNAVAILABLE',503)
      if(claim.record.hash!==hash)throw appError('CONTEXT_IDEMPOTENCY_REUSED',409)
      if(!claim.claimed)return{...publicRecord(claim.record,locale),replayed:true}
      let known=null
      const mark=async(state,result)=>{known=safeProjectResult(result)||known;await store.update(scope,claim.record.id,state,known)}
      try {
        const result=await run(mark)
        await mark('ready',result)
      } catch(error) {
        const partial=safeProjectResult(error.partialResult)
        if(hasKnownReference(partial))known=partial
        if(!hasKnownReference(known))known=null
        await store.update(scope,claim.record.id,known?'partial':'unknown',known)
      }
      return publicRecord(await store.get(scope,claim.record.id),locale)
    },
  }
}
