import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { appError, t } from './i18n/index.mjs'
import { bindingIncludesProject } from './knowledge-base-project-store.mjs'
import { PERSONAL_PREFIX, SYSTEM_PREFIX, canRead, canWrite } from './identity-store.mjs'
import { personLanguage, readerLocale } from './system-events.mjs'


const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export function projectIdentityHash(config) {
  return digest(['openviking', String(config?.openvikingUrl ?? '').replace(/\/+$/, '')])
}
export function canonicalProjectUri(value) {
  if (typeof value !== 'string' || value.length > 4096) throw appError('PROJECT_URI_INVALID', 403)
  let uri = value
  try {
    for (let i = 0; i < 4 && uri.includes('%'); i++) { const next = decodeURIComponent(uri); if (next === uri) break; uri = next }
  } catch { throw appError('PROJECT_URI_ENCODING_INVALID', 403) }
  uri = uri.replace(/\/$/, '')
  if (!uri.startsWith('viking://resources/') || /[\\?#%\x00-\x1f\x7f]/.test(uri) || uri.slice('viking://resources/'.length).split('/').some(s => !s || s === '.' || s === '..')) throw appError('PROJECT_URI_OUTSIDE', 403)
  return uri.normalize('NFC')
}
export function isProjectUriWithin(uri, root) {
  try { const value = canonicalProjectUri(uri), base = canonicalProjectUri(root); return value === base || value.startsWith(`${base}/`) } catch { return false }
}
function secureEqual(actual, expected) {
  const a = Buffer.from(String(actual || '')), b = Buffer.from(String(expected || ''))
  return a.length === b.length && timingSafeEqual(a, b)
}
function signature(secret, value) { return createHmac('sha256', secret).update(`kb-project-skill:v1\n${value}`).digest('base64url') }
function tokenFor(secret, projectId, identityHash, epoch) {
  if (!secret) throw appError('PROJECT_CREDENTIAL_UNAVAILABLE', 503)
  return `kbp1.${signature(secret, JSON.stringify([projectId, identityHash, epoch]))}`
}

/** All scope authority is server-side: current identity, catalogue, binding and source mapping. */
export function createKnowledgeBaseProjectAccess({ store, getConfig, getIdentityConfig = getConfig, getSigningSecret, listSources, checkResource, listMappings = async () => [], verificationBudgetMs = 40000, checkTimeoutMs = 35000, ensureCatalogue = async () => {}, identity = null, accessPolicy = null }) {
  const mappingVersion = mappings => digest(mappings.map(m => [m.nodeToken,m.pageUrl,m.resourceUri,m.revisionId]).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b))))
  function authority(state,sources,id) {
    const bindings = new Map(state.bindings.map(b=>[b.spaceId,b]))
    return digest([state.identityHash,id==='general'?state.generalEpoch:state.projects.find(p=>p.id===id&&!p.deletedAt)?.credentialEpoch,
      state.spaces.filter(s=>s.isVisible!==false&&s.isVisible!==0&&bindingIncludesProject(bindings.get(s.spaceId),id)).map(s=>{const b=bindings.get(s.spaceId),r=sources.find(r=>r.spaceId===s.spaceId);return[s.spaceId,b?.revision||0,r?.id,r?.targetUri,r?.state]}).sort((a,b)=>a[0].localeCompare(b[0]))])
  }
  async function base(id) {
    const project = await store.get(id), config = await getIdentityConfig(), identityHash = projectIdentityHash(config)
    return { project, config, identityHash }
  }
  // Three credentials reach the same scope: a person's token (checked against live membership on
  // every call), a system key (checked against its project list), or the legacy project credential.
  async function principalFor(id, credential) {
    if (identity && credential.startsWith(PERSONAL_PREFIX)) {
      const found = await identity.findToken(credential)
      if (!found) throw appError('TOKEN_INVALID', 401)
      if (found.user.disabled) throw appError('ACCOUNT_DISABLED', 403)
      // Direct grants, department grants (with the departments above), client grants and department-space rules.
      // The policy already makes an administrator the owner of every project except other people's personal spaces.
      // A parent project read through a child project comes back as viewer with `inherited`: reading only, not a member.
      const access = accessPolicy ? await accessPolicy.roleOf(found.user, id) : null
      const role = accessPolicy ? access?.role : found.user.isAdmin ? 'owner' : await identity.roleOf(id, found.user.id)
      if (!role) throw appError('NOT_PROJECT_MEMBER', 403)
      // The person's own language setting travels with them (system-events.mjs); routes that see the request refine it.
      return { kind: 'user', id: found.user.id, name: found.user.name, role, ...(access?.inherited ? { inherited: true } : {}), ...personLanguage(found.user) }
    }
    if (identity && credential.startsWith(SYSTEM_PREFIX)) {
      const client = await identity.findSystemClient(credential)
      if (!client) throw appError('SYSTEM_KEY_INVALID', 401)
      if (!canRead(client, id)) throw appError('NOT_PROJECT_MEMBER', 403, null, { key: 'projects.notMember.systemKey' })
      return { kind: 'system', id: client.id, name: client.name, role: canWrite(client, id) ? 'member' : 'viewer' }
    }
    return null
  }
  async function authenticate(id, authorization) {
    const credential = /^Bearer\s+(.+)$/i.exec(String(authorization || '').trim())?.[1] ?? ''
    const principal = await principalFor(id, credential)
    const value = await base(id)
    if (principal) return { ...value, principal }
    const expected = tokenFor(await getSigningSecret(), id, value.identityHash, value.project.credentialEpoch)
    if (!secureEqual(credential, expected)) throw appError('PROJECT_CREDENTIAL_INVALID', 401)
    // The legacy credential's name is kept with what it writes (createdBy), like a person's name; it is not translated.
    return { ...value, principal: { kind: 'project', id, name: '项目凭证', role: 'member' } }
  }
  /** Writes need a member or owner; systems write only through the context import (into 系统/<名>/). */
  function requireWrite(scope, { allowSystem = false } = {}) {
    const principal = scope?.principal
    if (!principal || principal.kind === 'project') return
    if (principal.kind === 'system' && !allowSystem) throw appError('SYSTEM_KEY_IMPORT_ONLY', 403)
    if (principal.inherited) throw appError('PROJECT_READ_ONLY_INHERITED', 403)
    if (principal.role === 'viewer') throw principal.kind === 'system' ? appError('SYSTEM_KEY_READ_ONLY', 403) : appError('PROJECT_READ_ONLY', 403)
  }
  async function resolve(id, authorization, { management = false } = {}) {
    // Reject invalid project credentials before any automatic upstream discovery.
    let value
    if (management) {
      await store.get(id)
      await ensureCatalogue()
      value = await base(id)
    } else {
      value = await authenticate(id, authorization)
      await ensureCatalogue()
    }
    value.config = await getConfig()
    // Who asks (none for the management page): the language of each library's `reason`.
    const who = value.principal, locale = readerLocale(who)
    if (projectIdentityHash(value.config) !== value.identityHash) throw appError('PROJECT_IDENTITY_CHANGED', 409)
    const state = await store.snapshot()
    if (state.identityHash && state.identityHash !== value.identityHash) throw appError('CATALOGUE_IDENTITY_CHANGED', 409)
    const projectNow = id === 'general' ? { credentialEpoch: state.generalEpoch } : state.projects.find(p => p.id === id && !p.deletedAt)
    if (!projectNow || projectNow.credentialEpoch !== value.project.credentialEpoch) throw appError('PROJECT_SCOPE_STALE', 409)
    const bindings = new Map(state.bindings.map(b => [b.spaceId, b]))
    const sources = await listSources()
    const members = []
    const visible=state.spaces.filter(space=>space.isVisible!==false&&space.isVisible!==0&&bindingIncludesProject(bindings.get(space.spaceId),id))
    const deadline=Date.now()+verificationBudgetMs
    // A budget timer can fire just before Date.now() reaches the deadline, so its firing is what ends the budget.
    let position=0,budgetSpent=false
    async function inspect(space) {
      const source = sources.find(s => s.spaceId === space.spaceId)
      let readable = false, reason = t(locale, 'projects.library.notImported')
      if (source?.state === 'ready' && source.targetUri) {
        try {
          canonicalProjectUri(source.targetUri)
          const remaining=deadline-Date.now()
          if(budgetSpent||remaining<=0)throw new Error('verification budget exceeded')
          let timer
          try { readable = await Promise.race([checkResource(source.targetUri,value.config),new Promise((_,reject)=>{timer=setTimeout(()=>{budgetSpent||=remaining<=checkTimeoutMs;reject(new Error('verification timeout'))},Math.min(remaining,checkTimeoutMs))})]) !== false }
          finally {clearTimeout(timer)}
          reason = readable ? '' : t(locale, 'projects.library.missing')
        } catch { reason = t(locale, 'projects.library.unverified') }
      } else if (source && source.state !== 'unimported') reason = t(locale, source.state === 'error' ? 'projects.library.syncFailed' : 'projects.library.syncing')
      members.push({ spaceId: space.spaceId, name: space.name, readable, writable: readable, reason, targetUri: source?.targetUri || null, source: source || null, bindingRevision: bindings.get(space.spaceId)?.revision || 0, mappingVersion: source ? mappingVersion(await listMappings(source.id)) : null })
    }
    await Promise.all(Array.from({length:Math.min(3,visible.length)},async()=>{while(position<visible.length)await inspect(visible[position++])}))
    members.sort((a, b) => a.spaceId.localeCompare(b.spaceId))
    const authorityVersion = authority(state,sources,id)
    const membershipVersion = digest([id, value.identityHash, authorityVersion, members.map(m => [m.spaceId,m.readable,m.mappingVersion])])
    const scope = { ...value, members, membershipVersion, authorityVersion, authorization, management }
    await assertCurrent(scope)
    return scope
  }
  async function assertCurrent(scope, spaceId) {
    const selected = spaceId ? [requireMember(scope,spaceId)] : scope.members
    for(const member of selected)if(member.source&&mappingVersion(await listMappings(member.source.id))!==member.mappingVersion)throw appError('PROJECT_SCOPE_CHANGED',409,null,{key:'projects.scopeChanged.mapping'})
    // Final authority check has no remote storage I/O, so a slow stat cannot leave an old identity accepted.
    const [config,state,sources] = await Promise.all([getIdentityConfig(),store.snapshot(),listSources()])
    if(projectIdentityHash(config)!==scope.identityHash||authority(state,sources,scope.project.id)!==scope.authorityVersion)throw appError('PROJECT_SCOPE_CHANGED',409)
    return scope
  }
  function requireMember(scope, spaceId, { forSync = false } = {}) {
    if (!spaceId) throw appError('TARGET_REQUIRED', 400, null, { candidates: scope.members.filter(m => m.writable).map(m => ({ spaceId: m.spaceId, name: m.name })) })
    const member = scope.members.find(m => m.spaceId === spaceId)
    if (!member?.readable && !(forSync && member?.source?.id && member.source.state !== 'unimported' && isProjectUriWithin(member.targetUri,member.targetUri))) throw appError('TARGET_UNAVAILABLE', 403)
    return member
  }
  async function guardTarget(scope, spaceId) {
    const member = requireMember(scope, spaceId, { forSync: true })
    const current = await authenticate(scope.project.id, scope.authorization)
    const state = await store.snapshot(), sources = await listSources()
    const binding = state.bindings.find(b => b.spaceId === spaceId)
    const source = sources.find(s => s.spaceId === spaceId)
    if (current.identityHash !== scope.identityHash || (state.identityHash && state.identityHash !== scope.identityHash)
      || !state.spaces.some(s => s.spaceId === spaceId && s.isVisible !== false && s.isVisible !== 0)
      || !bindingIncludesProject(binding, scope.project.id) || (binding?.revision || 0) !== member.bindingRevision
      || source?.id !== member.source.id || source?.targetUri !== member.targetUri || source?.state === 'unimported') {
      throw appError('PROJECT_SCOPE_CHANGED',409,null,{key:'projects.scopeChanged.target'})
    }
  }
  return {
    authenticate, resolve, assertCurrent, requireMember, guardTarget, requireWrite,
    /** A scope the server itself writes through, e.g. a person's own 花名册 entry in a project they only read. */
    async serverScope(id, principal) { return { ...await base(id), principal } },
    async issue(id) {
      const scope = await resolve(id, null, { management: true })
      if (!scope.members.some(m => m.readable)) throw appError('PROJECT_NO_READABLE_LIBRARY', 409)
      return tokenFor(await getSigningSecret(), id, scope.identityHash, scope.project.credentialEpoch)
    },
    publicScope(scope) {
      return { project: { id: scope.project.id, name: scope.project.name, description: scope.project.description }, membershipVersion: scope.membershipVersion,
        libraries: scope.members.map(m => ({ spaceId: m.spaceId, name: m.name, readable: m.readable, writable: m.writable, syncable: Boolean(m.source?.id && m.source.state !== 'unimported' && isProjectUriWithin(m.targetUri,m.targetUri)), reason: m.reason, ...(m.readable ? { targetUri: m.targetUri } : {}) })) }
    },
    async encodeCursor(scope, payload) {
      const encoded = Buffer.from(JSON.stringify({ projectId: scope.project.id, identityHash: scope.identityHash, version: scope.membershipVersion, ...payload })).toString('base64url')
      return `${encoded}.${signature(await getSigningSecret(), `cursor:${encoded}`)}`
    },
    async decodeCursor(scope, cursor) {
      try {
        const [encoded, sig, extra] = String(cursor).split('.')
        if (extra || !secureEqual(sig, signature(await getSigningSecret(), `cursor:${encoded}`))) throw new Error()
        const value = JSON.parse(Buffer.from(encoded, 'base64url').toString())
        if (value.projectId !== scope.project.id || value.identityHash !== scope.identityHash || value.version !== scope.membershipVersion) throw new Error()
        return value
      } catch { throw appError('PROJECT_CURSOR_INVALID', 409) }
    },
  }
}
