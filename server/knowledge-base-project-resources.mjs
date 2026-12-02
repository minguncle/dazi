import { canonicalProjectUri, isProjectUriWithin } from './knowledge-base-project-access.mjs'
import { parseTagFilter } from './context-tags.mjs'
import { appError, t } from './i18n/index.mjs'
import { readerLocale } from './system-events.mjs'

const integer = (value, fallback, max) => { const n = Number(value ?? fallback); if (!Number.isInteger(n) || n < 1 || n > max) throw appError('REQUEST_INVALID', 400, { max }, { key: 'context.invalid.count' }); return n }
function mappingFor(uri, member, mappings) {
  return mappings.filter(m => isProjectUriWithin(m.resourceUri, member.targetUri) && isProjectUriWithin(uri, m.resourceUri)).sort((a,b) => b.resourceUri.length-a.resourceUri.length)[0]
}
function source(member, mapping) { return { spaceId: member.spaceId, libraryName: member.name, nodeToken: mapping.nodeToken, url: mapping.pageUrl || null, resourceUri: mapping.resourceUri } }
export function createKnowledgeBaseProjectResources({ access, listMappings, viking }) {
  async function resolve(scope, value) {
    const uri = canonicalProjectUri(value)
    const member = scope.members.find(m => m.readable && isProjectUriWithin(uri, m.targetUri))
    if (!member) throw appError('CONTEXT_RESOURCE_FORBIDDEN',403)
    const mapping = mappingFor(uri, member, await listMappings(member.source.id))
    if (!mapping) throw appError('CONTEXT_RESOURCE_FORBIDDEN',403,null,{key:'context.resource.unmapped'})
    await access.assertCurrent(scope,member.spaceId)
    return { uri, member, mapping }
  }
  return {
    async list(scope, { spaceId } = {}) {
      const members = spaceId ? [access.requireMember(scope,spaceId)] : scope.members.filter(m=>m.readable)
      const nodes=[]
      for (const member of members) for (const mapping of await listMappings(member.source.id)) {
        if (isProjectUriWithin(mapping.resourceUri,member.targetUri)) nodes.push({uri:mapping.resourceUri,source:source(member,mapping)})
      }
      await access.assertCurrent(scope)
      return { nodes }
    },
    async source(scope,{uri}) {
      const resolved=await resolve(scope,uri)
      return {source:source(resolved.member,resolved.mapping)}
    },
    async read(scope,{uri,limit}) {
      const resolved=await resolve(scope,uri)
      const content=await viking(scope.config,'read',{uri:resolved.uri,limit:integer(limit,20000,100000)},{timeoutMs:30000})
      await access.assertCurrent(scope,resolved.member.spaceId)
      const mappings=await listMappings(resolved.member.source.id)
      if (!mappingFor(resolved.uri,resolved.member,mappings)) throw appError('CONTEXT_RESOURCE_CHANGED',409)
      return { content, source:source(resolved.member,resolved.mapping) }
    },
    async search(scope,{q,limit:rawLimit,cursor,tags:rawTags}={}) {
      const query=String(q||'').trim(),limit=integer(rawLimit,10,100)
      if(!query || query.length>2000)throw appError('REQUEST_INVALID',400,null,{key:'context.invalid.query'})
      // A malformed filter is refused with its own words (parseTagFilter).
      const tagFilter=parseTagFilter(rawTags)
      const tagKey=tagFilter.tags.join(',')
      const members=scope.members.filter(m=>m.readable)
      if(!members.length&&scope.members.length)throw appError('CONTEXT_LIBRARIES_UNAVAILABLE',503)
      let offset=0
      if(cursor){const page=await access.decodeCursor(scope,cursor);if(page.query!==query||page.limit!==limit||(page.tags??'')!==tagKey||!Number.isInteger(page.offset)||page.offset<0)throw appError('CONTEXT_CURSOR_CHANGED',409);offset=page.offset}
      const selected=members.slice(offset,offset+20), resources=[], warnings=scope.members.filter(m=>!m.readable).map(m=>({spaceId:m.spaceId,libraryName:m.name,error:m.reason}));let succeeded=0
      // At most three upstream searches in flight. No global-resource fallback.
      for(let i=0;i<selected.length;i+=3)await Promise.all(selected.slice(i,i+3).map(async member=>{
        await access.assertCurrent(scope,member.spaceId)
        try {
          const result=await viking(scope.config,'find',{query,targetUri:member.targetUri,limit,...(tagFilter.filter?{filter:tagFilter.filter}:{})},{timeoutMs:30000})
          const mappings=await listMappings(member.source.id)
          const entries=result?.resources??result?.result?.resources??result?.data?.resources??[]
          for(const item of entries){if(!isProjectUriWithin(item.uri,member.targetUri))continue;const mapping=mappingFor(item.uri,member,mappings);if(mapping)resources.push({uri:canonicalProjectUri(item.uri),abstract:String(item.abstract||''),score:Number(item.score)||0,source:source(member,mapping)})}
          succeeded++
        } catch {warnings.push({spaceId:member.spaceId,libraryName:member.name,error:t(readerLocale(scope.principal),'context.resource.searchFailed')})}
      }))
      await access.assertCurrent(scope)
      if(selected.length&&!succeeded)throw appError('CONTEXT_LIBRARIES_SEARCH_FAILED',503,null,{warnings})
      const remainingLibraries=Math.max(0,members.length-offset-selected.length)
      return {resources:[...new Map(resources.map(r=>[r.uri,r])).values()].sort((a,b)=>b.score-a.score).slice(0,limit),warnings,partial:warnings.length>0,scannedLibraries:selected.length,remainingLibraries,nextCursor:remainingLibraries?await access.encodeCursor(scope,{query,limit,offset:offset+selected.length,...(tagKey?{tags:tagKey}:{})}):null}
    },
  }
}
