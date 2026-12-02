// @vitest-environment node
import { describe, expect, it, test } from 'vitest'
import express from 'express'
import { createMemoryKnowledgeBaseProjectStore, parentExclusion } from '../server/knowledge-base-project-store.mjs'
import { createMemoryIdentityStore } from '../server/identity-store.mjs'
import { createMemoryOrgStore } from '../server/org-store.mjs'
import { createAccessPolicy, placementFields } from '../server/access-policy.mjs'
import { createKnowledgeBaseProjectAccess, projectIdentityHash } from '../server/knowledge-base-project-access.mjs'
import { createProjectContext, projectContextRoot } from '../server/context-api.mjs'
import { createProjectParents } from '../server/project-parents.mjs'
import { registerProjectSkillRoutes } from '../server/knowledge-base-project-skill-routes.mjs'
import { registerIdentityRoutes } from '../server/identity-routes.mjs'
import { usesRouteOwnedSkillAuth } from '../server/platform-management-auth.mjs'
import { registerPanelRoutes, createMemoryPanelStore } from '../server/panel.mjs'
import { createAgentProfiles, createMemoryAgentProfileStore } from '../server/agent-profiles.mjs'
import { errorMessage, localeForUser } from '../server/i18n/index.mjs'
import { renderEvent } from '../server/system-events.mjs'
import { t } from './test/i18n.mjs'

// A refusal as its status, code and words in `locale`: the store's errors are put into words only when they are said.
const refusal = (promise, locale = 'zh-CN') => promise.then(() => null, error => ({ statusCode: error.statusCode, code: error.code, message: errorMessage(error, locale) }))

// 项目上下级：北山酒店（上级）← 北山酒店信息流、北山酒店官号（下级）。另有不相干的示例咖啡，以及三种不参与的空间。
const COMPANY = ['公司共享知识']
const config = { larkAppId: 'app', larkUserOpenId: 'user', openvikingUrl: 'http://server', userApiKey: 'secret' }

async function world() {
  const store = createMemoryKnowledgeBaseProjectStore({ identityHash: projectIdentityHash(config) })
  const identity = createMemoryIdentityStore(), org = createMemoryOrgStore()
  const dept = await org.createDepartment({ name: '酒店事业部', parentId: null })
  const hotel = await store.create({ name: '北山酒店', client: '北山酒店' })
  const feed = await store.create({ name: '北山酒店信息流', client: '北山酒店' })
  const official = await store.create({ name: '北山酒店官号', client: '北山酒店' })
  const democoffee = await store.create({ name: '示例咖啡', client: '示例咖啡' })
  const personal = await store.create({ name: '下级负责人的个人空间', client: '个人空间', storageById: true })
  const space = await store.create({ name: '酒店事业部', client: '', departmentId: dept.id })
  const shared = await store.create({ name: '公司共享知识', client: '公司' })
  // parentOwner 负责上级；childOwner 负责信息流；childMember / childViewer 是信息流的成员和只读；both 两边都负责。
  // Everyone reads Chinese (their own setting): the words these tests check are the Chinese ones.
  for (const [id, name] of [['parentOwner', '上级负责人'], ['parentMember', '上级成员'], ['childOwner', '下级负责人'], ['childMember', '下级成员'], ['childViewer', '下级只读'], ['both', '两边负责人'], ['outsider', '外人'], ['boss', '管理员']]) {
    await identity.upsertUser({ id, name, enterprise: '示例组织' })
    await identity.setLocale(id, 'zh-CN')
  }
  await identity.updateUser('boss', { isAdmin: true })
  await identity.setMember(hotel.id, 'parentOwner', 'owner', 'admin')
  await identity.setMember(hotel.id, 'parentMember', 'member', 'admin')
  await identity.setMember(hotel.id, 'both', 'owner', 'admin')
  await identity.setMember(feed.id, 'childOwner', 'owner', 'admin')
  await identity.setMember(feed.id, 'childMember', 'member', 'admin')
  await identity.setMember(feed.id, 'childViewer', 'viewer', 'admin')
  await identity.setMember(feed.id, 'both', 'owner', 'admin')
  await identity.setMember(official.id, 'both', 'owner', 'admin')
  await identity.setMember(personal.id, 'childOwner', 'owner', 'system:personal-space')
  const projects = async () => (await store.snapshot()).projects.filter(p => !p.deletedAt)
  const policy = createAccessPolicy({ identity, org, projects, companyWide: COMPANY })
  const user = id => identity.getUser(id)
  return { store, identity, org, policy, projects, user, dept, hotel, feed, official, democoffee, personal, space, shared }
}
const link = (w, child = w.feed, parent = w.hotel) => w.store.setParent(child.id, parent.id, { companyWide: COMPANY })

describe('store: 两层、防环、不参与的项目、申请流转', () => {
  it('files a project under one parent, two levels only, never itself and never in a loop', async () => {
    const w = await world()
    expect(await w.store.parentOf(w.feed.id)).toBeNull()
    const done = await link(w)
    expect(done).toMatchObject({ changed: true, child: { id: w.feed.id, parentId: w.hotel.id }, parent: { id: w.hotel.id } })
    expect((await w.store.parentOf(w.feed.id)).id).toBe(w.hotel.id)
    expect((await w.store.childrenOf(w.hotel.id)).map(p => p.name)).toEqual(['北山酒店信息流'])
    expect((await w.store.listProjects()).find(p => p.id === w.feed.id).parentId).toBe(w.hotel.id)
    // Filing it there again changes nothing; filing it elsewhere needs the first link ended.
    expect((await link(w)).changed).toBe(false)
    await expect(link(w, w.feed, w.democoffee)).rejects.toMatchObject({ statusCode: 409, code: 'PROJECT_PARENT_EXISTS' })
    // Itself; a child as someone's parent; a parent under someone else; the loop those two rules also close.
    await expect(link(w, w.democoffee, w.democoffee)).rejects.toMatchObject({ statusCode: 400 })
    await expect(link(w, w.official, w.feed)).rejects.toMatchObject({ statusCode: 409, code: 'PROJECT_PARENT_DEPTH' })
    await expect(link(w, w.hotel, w.democoffee)).rejects.toMatchObject({ statusCode: 409, code: 'PROJECT_PARENT_DEPTH' })
    await expect(link(w, w.hotel, w.feed)).rejects.toMatchObject({ statusCode: 409 })
    // A second child of the same parent is fine.
    await link(w, w.official, w.hotel)
    expect((await w.store.childrenOf(w.hotel.id)).map(p => p.name).sort()).toEqual(['北山酒店信息流', '北山酒店官号'].sort())
    // Ending it leaves both projects as they were.
    expect(await w.store.clearParent(w.feed.id)).toMatchObject({ child: { parentId: null }, parent: { id: w.hotel.id } })
    expect(await w.store.clearParent(w.feed.id)).toMatchObject({ parent: null })
    await link(w, w.feed, w.democoffee)
  })

  it('keeps personal spaces, department spaces and company-wide projects out, as parent and as child', async () => {
    const w = await world()
    for (const outside of [w.personal, w.space, w.shared]) {
      expect(await refusal(link(w, outside, w.hotel))).toMatchObject({ statusCode: 400, code: 'PROJECT_PARENT_EXCLUDED', message: expect.stringContaining('不参与项目上下级') })
      expect(await refusal(link(w, w.feed, outside))).toMatchObject({ statusCode: 400, code: 'PROJECT_PARENT_EXCLUDED', message: expect.stringContaining('不参与项目上下级') })
    }
    expect(await refusal(link(w, w.personal, w.hotel), 'en')).toMatchObject({ code: 'PROJECT_PARENT_EXCLUDED', message: t('en', 'projects.parentExcluded.personal', { name: '下级负责人的个人空间' }) })
    expect([w.personal, w.space, w.shared, w.hotel].map(p => parentExclusion(p, COMPANY, 'zh-CN'))).toEqual(['个人空间', '部门空间', '公司共享项目', ''])
    expect([w.personal, w.space, w.shared, w.hotel].map(p => parentExclusion(p, COMPANY, 'en'))).toEqual(['personal space', 'department space', 'company-wide project', ''])
    // A project that is in a hierarchy cannot become a department space.
    await link(w)
    const other = await w.org.createDepartment({ name: '信息流组', parentId: null })
    await expect(w.store.attachDepartment(w.feed.id, other.id)).rejects.toMatchObject({ statusCode: 409 })
    await expect(w.store.attachDepartment(w.hotel.id, other.id)).rejects.toMatchObject({ statusCode: 409 })
  })

  it('a request waits for the parent side: approved links in the same step, rejected and cancelled do not', async () => {
    const w = await world(), by = { id: 'childOwner', name: '下级负责人' }, opts = { companyWide: COMPANY }
    const request = await w.store.requestParent({ childId: w.feed.id, parentId: w.hotel.id, by, reason: '同一个客户' }, opts)
    expect(request).toMatchObject({ status: 'pending', childName: '北山酒店信息流', parentName: '北山酒店', requestedBy: 'childOwner', reason: '同一个客户' })
    expect(await w.store.parentOf(w.feed.id)).toBeNull()
    // One open request per child.
    await expect(w.store.requestParent({ childId: w.feed.id, parentId: w.hotel.id, by }, opts)).rejects.toMatchObject({ statusCode: 409, code: 'PROJECT_PARENT_REQUEST_OPEN' })
    await expect(w.store.requestParent({ childId: w.feed.id, parentId: w.democoffee.id, by }, opts)).rejects.toMatchObject({ statusCode: 409, code: 'PROJECT_PARENT_REQUEST_OPEN' })
    // The same rules as a direct link apply when asking.
    await expect(w.store.requestParent({ childId: w.personal.id, parentId: w.hotel.id, by }, opts)).rejects.toMatchObject({ statusCode: 400 })
    expect((await w.store.listParentRequests({ status: 'pending' })).map(r => r.id)).toEqual([request.id])

    const rejected = await w.store.decideParentRequest(request.id, { status: 'rejected', by: { id: 'parentOwner', name: '上级负责人' }, note: '先不挂' }, opts)
    expect(rejected).toMatchObject({ status: 'rejected', note: '先不挂', decidedBy: 'parentOwner' })
    expect(await w.store.parentOf(w.feed.id)).toBeNull()
    await expect(w.store.decideParentRequest(request.id, { status: 'approved' }, opts)).rejects.toMatchObject({ statusCode: 409, code: 'PROJECT_PARENT_REQUEST_CLOSED' })

    const second = await w.store.requestParent({ childId: w.feed.id, parentId: w.hotel.id, by }, opts)
    expect(await w.store.decideParentRequest(second.id, { status: 'cancelled', by }, opts)).toMatchObject({ status: 'cancelled' })
    const third = await w.store.requestParent({ childId: w.feed.id, parentId: w.hotel.id, by }, opts)
    expect(await w.store.decideParentRequest(third.id, { status: 'approved', by: { id: 'parentOwner', name: '上级负责人' } }, opts)).toMatchObject({ status: 'approved' })
    expect((await w.store.parentOf(w.feed.id)).id).toBe(w.hotel.id)
    await expect(w.store.decideParentRequest('no-such-id', { status: 'approved' }, opts)).rejects.toMatchObject({ statusCode: 404 })
  })

  it('an approval is checked again when it is given, and a failed one changes nothing', async () => {
    const w = await world(), by = { id: 'childOwner', name: '下级负责人' }, opts = { companyWide: COMPANY }
    const request = await w.store.requestParent({ childId: w.feed.id, parentId: w.hotel.id, by }, opts)
    // Meanwhile the would-be parent was itself filed under another project: only two levels.
    await link(w, w.hotel, w.democoffee)
    await expect(w.store.decideParentRequest(request.id, { status: 'approved' }, opts)).rejects.toMatchObject({ statusCode: 409, code: 'PROJECT_PARENT_DEPTH' })
    expect((await w.store.getParentRequest(request.id)).status).toBe('pending')
    expect(await w.store.parentOf(w.feed.id)).toBeNull()
  })

  it('a direct link closes the open request, and deleting a project ends its links and requests', async () => {
    const w = await world(), by = { id: 'childOwner', name: '下级负责人' }, opts = { companyWide: COMPANY }
    const toHotel = await w.store.requestParent({ childId: w.feed.id, parentId: w.hotel.id, by }, opts)
    await w.store.setParent(w.feed.id, w.hotel.id, { ...opts, by: { id: 'boss', name: '管理员' } })
    expect(await w.store.getParentRequest(toHotel.id)).toMatchObject({ status: 'approved', decidedBy: 'boss' })
    const pending = await w.store.requestParent({ childId: w.official.id, parentId: w.hotel.id, by }, opts)
    const parent = (await w.store.snapshot()).projects.find(p => p.id === w.hotel.id)
    // The note the voided request keeps is in the language of whoever deleted the project.
    await w.store.remove(w.hotel.id, parent.revision, { locale: 'zh-CN' })
    expect((await w.store.snapshot()).projects.find(p => p.id === w.feed.id).parentId).toBeNull()
    expect(await w.store.getParentRequest(pending.id)).toMatchObject({ status: 'cancelled', note: '项目已删除' })
  })
})

describe('访问策略：下级成员对上级只读，上级对下级没有权限', () => {
  it('whoever reads the child reads the parent, as a viewer marked inherited; nothing goes the other way', async () => {
    const w = await world()
    expect(await w.policy.roleOf(await w.user('childMember'), w.hotel.id)).toBeNull()
    await link(w)
    for (const id of ['childOwner', 'childMember', 'childViewer']) {
      const access = await w.policy.roleOf(await w.user(id), w.hotel.id)
      expect(access).toMatchObject({ role: 'viewer', inherited: true })
      expect(access.sources).toEqual([{ type: 'child', via: 'child', role: 'viewer', label: '只读·来自下级项目「北山酒店信息流」', projectId: w.feed.id, projectName: '北山酒店信息流' }])
      // Asked about the parent's own grants only, they have none.
      expect(await w.policy.roleOf(await w.user(id), w.hotel.id, { inherited: false })).toBeNull()
    }
    // The parent's owner and members get nothing in the child; a sibling child gets nothing either.
    expect(await w.policy.roleOf(await w.user('parentOwner'), w.feed.id)).toBeNull()
    expect(await w.policy.roleOf(await w.user('parentMember'), w.feed.id)).toBeNull()
    await link(w, w.official, w.hotel)
    expect(await w.policy.roleOf(await w.user('childMember'), w.official.id)).toBeNull()
    expect(await w.policy.roleOf(await w.user('outsider'), w.hotel.id)).toBeNull()
    // Someone in both keeps their own role in the parent and is not marked inherited.
    const both = await w.policy.roleOf(await w.user('both'), w.hotel.id)
    expect(both.role).toBe('owner')
    expect(both.inherited).toBeUndefined()
    expect(both.sources.map(s => s.type)).toEqual(['direct', 'child', 'child'])
    // Ending the link ends the reading on the next check.
    await w.store.clearParent(w.feed.id)
    expect(await w.policy.roleOf(await w.user('childMember'), w.hotel.id)).toBeNull()
  })

  it('is never membership: the list of projects a person is in leaves it out unless asked', async () => {
    const w = await world()
    await link(w)
    const member = await w.user('childMember')
    // What groups, goals, rosters and conflict lists build on.
    expect((await w.policy.accessible(member)).map(r => r.project.name)).toEqual(['北山酒店信息流', '公司共享知识'])
    const rows = await w.policy.accessible(member, { inherited: true })
    expect(rows.map(r => [r.project.name, r.role, Boolean(r.inherited)])).toEqual([['北山酒店', 'viewer', true], ['北山酒店信息流', 'member', false], ['公司共享知识', 'viewer', false]])
    expect(placementFields(rows[2])).toEqual({})
    expect(placementFields(rows[0])).toEqual({ inherited: { from: [{ id: w.feed.id, name: '北山酒店信息流' }] } })
    expect(placementFields(rows[1])).toEqual({ parent: { id: w.hotel.id, name: '北山酒店' } })
    // The names filed under a project are shown to its owners (and administrators) only.
    const owner = (await w.policy.accessible(await w.user('parentOwner'), { inherited: true })).find(r => r.project.id === w.hotel.id)
    expect(owner.children).toEqual([{ id: w.feed.id, name: '北山酒店信息流' }])
    const plain = (await w.policy.accessible(await w.user('parentMember'), { inherited: true })).find(r => r.project.id === w.hotel.id)
    expect(plain.children).toBeUndefined()
    const admin = (await w.policy.accessible(await w.user('boss'), { inherited: true })).find(r => r.project.id === w.hotel.id)
    expect(admin.children).toEqual([{ id: w.feed.id, name: '北山酒店信息流' }])
    // The owner of the parent is not let into the child by seeing its name.
    expect((await w.policy.accessible(await w.user('parentOwner'), { inherited: true })).map(r => r.project.id)).toEqual([w.hotel.id, w.shared.id])
  })

  it('a damaged row never lends a personal space, a department space or a company-wide project', async () => {
    const identity = createMemoryIdentityStore(), org = createMemoryOrgStore()
    await identity.upsertUser({ id: 'u', name: '甲', enterprise: '示例组织' })
    const list = [
      { id: 'child', name: '下级', client: '客户', parentId: 'mine' },
      { id: 'mine', name: '乙的个人空间', client: '个人空间' },
      { id: 'child2', name: '下级二', client: '客户', parentId: 'top' },
      { id: 'top', name: '顶层', client: '客户', parentId: 'higher' },
      { id: 'higher', name: '更高', client: '客户' },
    ]
    await identity.setMember('child', 'u', 'member', 'admin')
    await identity.setMember('child2', 'u', 'member', 'admin')
    const policy = createAccessPolicy({ identity, org, projects: async () => list, companyWide: COMPANY })
    const user = await identity.getUser('u')
    expect(await policy.roleOf(user, 'mine')).toBeNull()
    // A parent that itself has a parent lends nothing: two levels, no chains.
    expect(await policy.roleOf(user, 'top')).toBeNull()
    expect(await policy.roleOf(user, 'higher')).toBeNull()
  })
})

// ---- 检索、读取、浏览 ----
const rootOf = project => projectContextRoot(project)
function searchWorld(w, { failParent = false } = {}) {
  const calls = []
  const hotelRoot = `viking://resources/客户/北山酒店/北山酒店`, feedRoot = `viking://resources/客户/北山酒店/北山酒店信息流`
  const viking = async (_config, action, payload) => {
    calls.push({ action, ...payload })
    if (action === 'find') {
      if (payload.targetUri === hotelRoot) {
        if (failParent) throw new Error('ov down')
        return { resources: [{ uri: `${hotelRoot}/沉淀/2026-11-01_入住政策`, score: 0.9, abstract: '上级的入住政策' }, { uri: 'viking://resources/客户/别的/项目/x.md', score: 0.99 }] }
      }
      if (payload.targetUri === feedRoot) return { resources: [{ uri: `${feedRoot}/沉淀/2026-11-20_投放口径`, score: 0.7, abstract: '下级的投放口径' }] }
      return { resources: [] }
    }
    if (action === 'ls') return [{ uri: `${payload.uri}/沉淀`, isDir: true, abstract: '' }]
    if (action === 'read') return payload.uri.endsWith('.abstract.md') ? '' : `正文：${payload.uri}`
    if (action === 'attrs') return { attrs: { tags: [] } }
    throw new Error(action)
  }
  const parentOf = async project => {
    if (!project?.parentId) return null
    const found = (await w.projects()).find(p => p.id === project.parentId)
    return found && !found.parentId ? found : null
  }
  const added = []
  const context = createProjectContext({ viking, parentOf, addMarkdown: async (_config, input) => { added.push(input); return { root_uri: `${input.parent}/${input.fileName.replace(/\.md$/, '')}` } } })
  const scope = async (project, principal) => ({ project: (await w.projects()).find(p => p.id === project.id), config: {}, ...(principal ? { principal } : {}) })
  return { calls, context, scope, hotelRoot, feedRoot, added }
}

describe('检索：下级带上级并标来源，上级搜不到下级', () => {
  it('a child project searches its parent too and says which results came from there', async () => {
    const w = await world(); await link(w)
    const s = searchWorld(w)
    const found = await s.context.search(await s.scope(w.feed), { query: '入住', company: false, tags: ['type=规范'] })
    expect(found.resources.map(r => [r.origin, r.uri, r.from ?? null])).toEqual([
      ['来自上级项目「北山酒店」', `${s.hotelRoot}/沉淀/2026-11-01_入住政策`, { kind: 'parent', projectId: w.hotel.id, name: '北山酒店' }],
      ['本项目', `${s.feedRoot}/沉淀/2026-11-20_投放口径`, null],
    ])
    expect(found.parent).toEqual({ id: w.hotel.id, name: '北山酒店' })
    expect(found.warnings).toEqual([])
    // The parent's search runs under the same rules as the project's own: the caller's tags, and nothing expired or
    // moved away. A hit outside the parent's tree is dropped.
    const parentSearch = s.calls.find(c => c.action === 'find' && c.targetUri === s.hotelRoot)
    expect(parentSearch.filter).toEqual({ op: 'and', conds: [{ op: 'must', field: 'search_tags', conds: ['type=规范'] }, { op: 'must_not', field: 'search_tags', conds: ['状态=已过期', '状态=已迁移'] }] })
    expect(found.resources.some(r => r.uri.includes('别的'))).toBe(false)
  })

  it('the parent project searches as before and never reaches a child', async () => {
    const w = await world(); await link(w)
    const s = searchWorld(w)
    const found = await s.context.search(await s.scope(w.hotel), { query: '投放', company: false })
    expect(s.calls.filter(c => c.action === 'find').map(c => c.targetUri)).toEqual([s.hotelRoot])
    expect(found.resources.every(r => r.origin === '本项目')).toBe(true)
    expect(found.parent).toBeUndefined()
    await expect(s.context.read(await s.scope(w.hotel), { uri: `${s.feedRoot}/沉淀/2026-11-20_投放口径` })).rejects.toMatchObject({ statusCode: 403 })
    await expect(s.context.browse(await s.scope(w.hotel), { uri: s.feedRoot })).rejects.toMatchObject({ statusCode: 403 })
  })

  it('parent: false (or "0") keeps to this project, and a project without a parent is unchanged', async () => {
    const w = await world(); await link(w)
    const s = searchWorld(w)
    for (const off of [false, 'false', 0, '0']) {
      s.calls.length = 0
      const found = await s.context.search(await s.scope(w.feed), { query: '入住', company: false, parent: off })
      expect(s.calls.filter(c => c.action === 'find').map(c => c.targetUri)).toEqual([s.feedRoot])
      expect(found.resources.map(r => r.origin)).toEqual(['本项目'])
      expect(found.parent).toBeUndefined()
    }
    s.calls.length = 0
    await s.context.search(await s.scope(w.democoffee), { query: '入住', company: false })
    expect(s.calls.filter(c => c.action === 'find')).toHaveLength(1)
  })

  it('a parent that cannot be searched leaves this project\'s results standing and says so', async () => {
    const w = await world(); await link(w)
    const s = searchWorld(w, { failParent: true }), reader = { kind: 'user', id: 'childMember', name: '下级成员', role: 'member', locale: 'zh-CN' }
    const found = await s.context.search(await s.scope(w.feed, reader), { query: '入住', company: false })
    expect(found.resources.map(r => r.origin)).toEqual(['本项目'])
    expect(found.warnings).toEqual(['上级项目「北山酒店」没搜到（检索暂不可用），下面没有上级项目的结果'])
    // A parent with no client set has no place to search: said, not thrown.
    const broken = createProjectContext({ viking: async (_c, action) => action === 'find' ? { resources: [] } : [], parentOf: async () => ({ id: 'x', name: '没填客户的上级', client: '' }) })
    const result = await broken.search(await s.scope(w.feed, reader), { query: '入住', company: false })
    expect(result.warnings).toEqual(['上级项目「没填客户的上级」没搜到：它还没设置存放位置'])
    // The lookup itself failing is the same: this project's results, and a line about it.
    const lost = createProjectContext({ viking: async (_c, action) => action === 'find' ? { resources: [] } : [], parentOf: async () => { throw new Error('db down') } })
    expect((await lost.search(await s.scope(w.feed, reader), { query: '入住', company: false })).warnings).toEqual(['上级项目没搜到：暂时查不到归属'])
  })

  it('a child reads and browses the parent\'s tree, and still nothing else; what it writes stays its own', async () => {
    const w = await world(); await link(w)
    const s = searchWorld(w), scope = await s.scope(w.feed, { kind: 'user', id: 'childMember', name: '下级成员', role: 'member' })
    expect((await s.context.read(scope, { uri: `${s.hotelRoot}/知识库/a.md` })).content).toContain(s.hotelRoot)
    expect((await s.context.browse(scope, { uri: s.hotelRoot })).uri).toBe(s.hotelRoot)
    expect(await refusal(s.context.read(scope, { uri: 'viking://resources/客户/示例咖啡/示例咖啡/a.md' }))).toMatchObject({ statusCode: 403, message: '只能访问本项目、上级项目、公司通用和分享给你的内容' })
    // A sibling under the same parent stays closed.
    await link(w, w.official, w.hotel)
    await expect(s.context.read(scope, { uri: 'viking://resources/客户/北山酒店/北山酒店官号/a.md' })).rejects.toMatchObject({ statusCode: 403 })
    // Writing lands in the project's own tree, whatever it is filed under.
    const saved = await s.context.import(scope, { title: '周报', content: '本周投放情况', type: '原料', author: '下级成员' })
    expect(saved.uri.startsWith(`${s.feedRoot}/沉淀/`)).toBe(true)
    expect(s.added.every(input => input.parent.startsWith(s.feedRoot))).toBe(true)
    // Notes of the parent cannot be changed or removed from the child.
    await expect(s.context.removeNote(scope, `${s.hotelRoot}/沉淀/2026-11-01_入住政策`)).rejects.toMatchObject({ statusCode: 403 })
    await expect(s.context.updateNote(scope, `${s.hotelRoot}/沉淀/2026-11-01_入住政策`, { content: '改写', rev: 'x' })).rejects.toMatchObject({ statusCode: 403 })
  })

  it('someone reading the parent through a child cannot write there by any route', async () => {
    const w = await world(); await link(w)
    const s = searchWorld(w)
    const inherited = await s.scope(w.hotel, { kind: 'user', id: 'childMember', name: '下级成员', role: 'viewer', inherited: true })
    await expect(s.context.import(inherited, { title: '越权', content: '不该写进来', type: '原料', author: '下级成员' })).rejects.toMatchObject({ statusCode: 403 })
    await expect(s.context.updateNote(inherited, `${s.hotelRoot}/沉淀/2026-11-01_入住政策`, { content: '改写', rev: 'x' })).rejects.toMatchObject({ statusCode: 403 })
    await expect(s.context.removeOwnNote(inherited, `${s.hotelRoot}/沉淀/2026-11-01_入住政策`)).rejects.toMatchObject({ statusCode: 403 })
    expect(s.added).toEqual([])
  })
})

// ---- 服务：谁能挂、谁能解除、申请和通知 ----
function service(w, { entries = 12, failCount = false } = {}) {
  const notices = []
  const rosters = async projects => {
    const map = new Map()
    for (const project of projects) {
      const people = []
      for (const id of ['parentOwner', 'parentMember', 'childOwner', 'childMember', 'childViewer', 'both', 'outsider', 'boss']) {
        const access = await w.policy.roleOf(await w.user(id), project.id, { inherited: false })
        if (access) people.push({ id, role: access.role })
      }
      map.set(project.id, people)
    }
    return map
  }
  const parents = createProjectParents({
    store: w.store, identity: w.identity, policy: w.policy, projects: w.projects, companyWide: COMPANY,
    // 示例咖啡没有对任何人公开；其余项目都在目录里。
    visible: async () => (await w.projects()).filter(p => p.id !== w.democoffee.id && p.client !== '个人空间').map(p => p.id),
    notify: async (person, event, requestId) => { notices.push({ to: person.id, body: renderEvent(localeForUser(await w.identity.getUser(person.id)), event), event, requestId }) },
    countEntries: async () => { if (failCount) throw new Error('ov down'); return entries },
    rosters, log: () => {},
  })
  return { parents, notices }
}

describe('谁能挂、谁能解除', () => {
  it('the owner of both sides links at once and is told what it opens up', async () => {
    const w = await world(), { parents, notices } = service(w)
    const done = await parents.link(await w.user('both'), '北山酒店信息流', '北山酒店')
    expect(done).toMatchObject({ status: 'linked', changed: true, child: { name: '北山酒店信息流' }, parent: { name: '北山酒店' }, impact: { parentEntries: 12, newReaders: 3 } })
    // childOwner, childMember and childViewer gain read access; both and the administrator were in the parent already.
    expect(done.warning).toContain('现有 12 条沉淀条目')
    expect(done.warning).toContain('3 人会因此新获得上级的只读')
    expect((await w.store.parentOf(w.feed.id)).id).toBe(w.hotel.id)
    // The other owners of both sides are told; the one who did it is not.
    expect(notices.map(n => n.to).sort()).toEqual(['childOwner', 'parentOwner'])
    expect(notices[0].body).toContain('归到了上级项目「北山酒店」下')
    expect(new Set(notices.map(n => n.requestId)).size).toBe(2)
    for (const n of notices) expect(n.requestId.length).toBeLessThanOrEqual(128)
  })

  it('an owner of the child alone asks, and the parent\'s owner approves, rejects, or sees it taken back', async () => {
    const w = await world(), { parents, notices } = service(w)
    const asked = await parents.link(await w.user('childOwner'), w.feed.id, '北山酒店', '同一个客户的子项目')
    expect(asked).toMatchObject({ status: 'pending', request: { status: 'pending', reason: '同一个客户的子项目', requestedBy: { id: 'childOwner' } }, impact: { parentEntries: 12, newReaders: 3 } })
    expect(asked.warning).toContain('能搜到、读到「北山酒店」的全部内容')
    expect(await w.store.parentOf(w.feed.id)).toBeNull()
    // Both owners of the parent get the request, with the figures and how to answer.
    expect(notices.map(n => n.to).sort()).toEqual(['both', 'parentOwner'])
    expect(notices[0].body).toContain(`project-parent-approve ${asked.request.id.slice(0, 8)}`)
    expect(notices[0].body).toContain('3 人会因此新获得上级的只读')

    expect((await parents.requests(await w.user('parentOwner'))).incoming.map(r => r.id)).toEqual([asked.request.id])
    expect((await parents.requests(await w.user('parentOwner'))).outgoing).toEqual([])
    expect((await parents.requests(await w.user('childOwner'))).outgoing.map(r => r.id)).toEqual([asked.request.id])
    expect((await parents.requests(await w.user('childOwner'))).incoming).toEqual([])
    expect(await parents.requests(await w.user('outsider'))).toEqual({ incoming: [], outgoing: [] })
    expect((await parents.requests(await w.user('boss'))).incoming).toHaveLength(1)

    // Only the parent's side decides; a request one has no part in does not exist.
    await expect(parents.approve(await w.user('childOwner'), asked.request.id)).rejects.toMatchObject({ statusCode: 403 })
    await expect(parents.approve(await w.user('childMember'), asked.request.id)).rejects.toMatchObject({ statusCode: 404 })
    await expect(parents.approve(await w.user('parentMember'), asked.request.id)).rejects.toMatchObject({ statusCode: 404 })
    await expect(parents.cancel(await w.user('parentOwner'), asked.request.id)).rejects.toMatchObject({ statusCode: 403 })

    notices.length = 0
    const approved = await parents.approve(await w.user('parentOwner'), asked.request.id.slice(0, 8))
    expect(approved).toMatchObject({ status: 'linked', request: { status: 'approved', decidedBy: { id: 'parentOwner' } }, impact: { parentEntries: 12, newReaders: 3 } })
    expect(approved.warning).toContain('请先处理再挂')
    expect((await w.store.parentOf(w.feed.id)).id).toBe(w.hotel.id)
    expect(notices.map(n => n.to).sort()).toEqual(['both', 'childOwner'])
    await expect(parents.approve(await w.user('parentOwner'), asked.request.id)).rejects.toMatchObject({ statusCode: 409 })

    // Rejected, with a reason for the asker; taken back by the asker.
    notices.length = 0
    const second = await parents.link(await w.user('both'), '北山酒店官号', '示例咖啡').catch(error => error)
    expect(second).toMatchObject({ statusCode: 404 })
    await w.identity.setMember(w.official.id, 'childOwner', 'owner', 'admin')
    const again = await parents.link(await w.user('childOwner'), '北山酒店官号', '北山酒店')
    notices.length = 0
    expect(await parents.reject(await w.user('parentOwner'), again.request.id, '官号内容对外，先不挂')).toMatchObject({ status: 'rejected', request: { note: '官号内容对外，先不挂' } })
    expect(notices).toEqual([expect.objectContaining({ to: 'childOwner', body: expect.stringContaining('官号内容对外，先不挂') })])
    const third = await parents.link(await w.user('childOwner'), '北山酒店官号', '北山酒店')
    notices.length = 0
    expect(await parents.cancel(await w.user('childOwner'), third.request.id)).toMatchObject({ status: 'cancelled' })
    expect(notices.map(n => n.to).sort()).toEqual(['both', 'parentOwner'])
    expect(await w.store.parentOf(w.official.id)).toBeNull()
  })

  it('members, viewers and outsiders cannot ask; an administrator links and unlinks directly', async () => {
    const w = await world(), { parents } = service(w)
    for (const id of ['childMember', 'childViewer']) await expect(parents.link(await w.user(id), '北山酒店信息流', '北山酒店')).rejects.toMatchObject({ statusCode: 403 })
    // The parent's owner cannot pull a child in: it is the child's owner who asks.
    await expect(parents.link(await w.user('parentOwner'), '北山酒店信息流', '北山酒店')).rejects.toMatchObject({ statusCode: 403 })
    // A project not listed to the person does not exist for them.
    await expect(parents.link(await w.user('childOwner'), '北山酒店信息流', '示例咖啡')).rejects.toMatchObject({ statusCode: 404 })
    await expect(parents.link(await w.user('childOwner'), '北山酒店信息流', '没有这个项目')).rejects.toMatchObject({ statusCode: 404 })
    // The rules of the store reach the caller as they are.
    expect(await refusal(parents.link(await w.user('boss'), '北山酒店信息流', '酒店事业部'))).toMatchObject({ statusCode: 400, code: 'PROJECT_PARENT_EXCLUDED', message: expect.stringContaining('部门空间') })
    expect(await parents.link(await w.user('boss'), '北山酒店信息流', '北山酒店')).toMatchObject({ status: 'linked' })
    expect(await parents.unlink(await w.user('boss'), '北山酒店信息流')).toMatchObject({ status: 'cleared', parent: { name: '北山酒店' } })
    expect(await parents.unlink(await w.user('boss'), '北山酒店信息流')).toMatchObject({ status: 'none' })
  })

  it('either side\'s owner ends it without asking the other; nobody else can', async () => {
    const w = await world(), { parents, notices } = service(w)
    await link(w)
    for (const id of ['childMember', 'childViewer']) await expect(parents.unlink(await w.user(id), '北山酒店信息流')).rejects.toMatchObject({ statusCode: 403 })
    await expect(parents.unlink(await w.user('parentMember'), '北山酒店信息流')).rejects.toMatchObject({ statusCode: 403 })
    await expect(parents.unlink(await w.user('outsider'), '北山酒店信息流')).rejects.toMatchObject({ statusCode: 403 })
    // The parent's owner is not in the child, and still names it: they see what is filed under their project.
    expect(await parents.unlink(await w.user('parentOwner'), '北山酒店信息流')).toMatchObject({ status: 'cleared' })
    expect(notices.map(n => n.to).sort()).toEqual(['both', 'childOwner'])
    expect(await w.policy.roleOf(await w.user('childMember'), w.hotel.id)).toBeNull()
    await link(w)
    expect(await parents.unlink(await w.user('childOwner'), '北山酒店信息流')).toMatchObject({ status: 'cleared' })
  })

  it('status says where a project stands, and names the children to owners only', async () => {
    const w = await world(), { parents } = service(w)
    await link(w)
    expect(await parents.status(await w.user('childMember'), '北山酒店信息流')).toMatchObject({ project: { name: '北山酒店信息流' }, parent: { name: '北山酒店' }, canManage: false, pending: [] })
    const asReader = await parents.status(await w.user('childMember'), '北山酒店')
    expect(asReader).toMatchObject({ parent: null, canManage: false, inherited: { from: [{ name: '北山酒店信息流' }] } })
    expect(asReader.children).toBeUndefined()
    expect((await parents.status(await w.user('parentMember'), '北山酒店')).children).toBeUndefined()
    expect((await parents.status(await w.user('parentOwner'), '北山酒店')).children).toEqual([{ id: w.feed.id, name: '北山酒店信息流' }])
    expect(await refusal(parents.status(await w.user('outsider'), '北山酒店信息流'))).toMatchObject({ statusCode: 403, code: 'PROJECT_PARENT_FORBIDDEN', message: '你不在「北山酒店信息流」里，看不了它的归属' })
    expect(await parents.status(await w.user('childOwner'), w.personal.id)).toMatchObject({ excluded: '个人空间', canManage: false, note: '个人空间不参与项目上下级' })
    // A personal space goes by its name in either language.
    expect(await parents.status(await w.user('childOwner'), "下级负责人's personal space")).toMatchObject({ project: { id: w.personal.id }, excluded: '个人空间' })
    expect(await parents.status(await w.user('childOwner'), '下级负责人的个人空间')).toMatchObject({ project: { id: w.personal.id } })
  })

  it('candidates lists what could be picked and preview says what a link would open up, changing nothing', async () => {
    const w = await world(), { parents, notices } = service(w)
    // 示例咖啡 is not listed to anyone here; the three kinds that take no part are never offered.
    expect((await parents.candidates(await w.user('childOwner'), '北山酒店信息流')).candidates).toEqual([
      { id: w.hotel.id, name: '北山酒店', client: '北山酒店', direct: false }, { id: w.official.id, name: '北山酒店官号', client: '北山酒店', direct: false }])
    expect((await parents.candidates(await w.user('both'), '北山酒店信息流')).candidates.map(c => [c.name, c.direct])).toEqual([['北山酒店', true], ['北山酒店官号', true]])
    expect((await parents.candidates(await w.user('boss'), '北山酒店信息流')).candidates.map(c => c.name)).toEqual(['北山酒店', '北山酒店官号', '示例咖啡'])
    await expect(parents.candidates(await w.user('childMember'), '北山酒店信息流')).rejects.toMatchObject({ statusCode: 403 })
    expect(await parents.preview(await w.user('childOwner'), '北山酒店信息流', '北山酒店')).toMatchObject({ direct: false, impact: { parentEntries: 12, newReaders: 3 }, warning: expect.stringContaining('请先处理再挂') })
    expect((await parents.preview(await w.user('both'), '北山酒店信息流', '北山酒店')).direct).toBe(true)
    await expect(parents.preview(await w.user('childMember'), '北山酒店信息流', '北山酒店')).rejects.toMatchObject({ statusCode: 403 })
    await expect(parents.preview(await w.user('boss'), '北山酒店信息流', '酒店事业部')).rejects.toMatchObject({ statusCode: 400 })
    expect(await w.store.parentOf(w.feed.id)).toBeNull()
    expect(notices).toEqual([])
    // Once filed, nothing more is offered: to the child (it has a parent) or to the parent (it has a child).
    await link(w)
    expect((await parents.candidates(await w.user('both'), '北山酒店信息流')).candidates).toEqual([])
    expect((await parents.candidates(await w.user('both'), '北山酒店')).candidates).toEqual([])
    expect((await parents.candidates(await w.user('both'), '北山酒店官号')).candidates.map(c => c.name)).toEqual(['北山酒店'])
    expect(await parents.status(await w.user('both'), '北山酒店信息流')).toMatchObject({ canLink: false, canUnlink: true })
    expect(await parents.status(await w.user('childMember'), '北山酒店信息流')).toMatchObject({ canLink: false, canUnlink: false })
    expect(await parents.status(await w.user('both'), '北山酒店官号')).toMatchObject({ canLink: true, canUnlink: false })
  })

  it('in English: what is answered follows the one asking, each notice its reader, and the commands stay the same', async () => {
    const w = await world(), { parents, notices } = service(w)
    await w.identity.setLocale('childOwner', 'en')
    await w.identity.setLocale('both', 'en')
    const asked = await parents.link(await w.user('childOwner'), '北山酒店信息流', '北山酒店', 'Same client')
    expect(asked.warning).toBe(t('en', 'projects.impact.warning', { child: '北山酒店信息流', parent: '北山酒店', entries: '12 saved entries', readers: '3 people' }))
    expect(asked.next).toBe(`Sent to the owners of “北山酒店” (上级负责人, 两边负责人); it takes effect once they agree. To take it back: potluck.py project-parent-cancel ${asked.request.id.slice(0, 8)}`)
    // One owner of the parent reads English, the other Chinese: the same event in each one's words.
    const to = id => notices.find(n => n.to === id).body
    expect(to('both')).toContain('下级负责人 asks to file the project “北山酒店信息流” under your project “北山酒店”: Same client')
    expect(to('both')).toContain(`To agree: potluck.py project-parent-approve ${asked.request.id.slice(0, 8)}`)
    expect(to('both')).toContain('--reason "a one-line reason"')
    expect(to('parentOwner')).toContain('下级负责人 申请把项目「北山酒店信息流」归到你负责的项目「北山酒店」下：Same client')
    expect(to('parentOwner')).toContain('--reason "一句话原因"')
    expect(notices.find(n => n.to === 'both').event).toMatchObject({ type: 'projects.event.parent.requestedBecause', params: { actor: '下级负责人', child: '北山酒店信息流', parent: '北山酒店', reason: 'Same client' } })
    // A refusal is in the English of the one who asked.
    await expect(parents.approve(await w.user('childOwner'), asked.request.id)).rejects.toMatchObject({ statusCode: 403, code: 'PROJECT_PARENT_FORBIDDEN', message: 'Only the owners of “北山酒店” or an administrator can approve this request.' })
    // The parent's English-reading owner agrees; the asker (English) is told so in English.
    notices.length = 0
    expect(await parents.approve(await w.user('both'), asked.request.id)).toMatchObject({ status: 'linked' })
    expect(notices.map(n => [n.to, n.body])).toEqual([['childOwner', '两边负责人 agreed: the project “北山酒店信息流” is now filed under the parent project “北山酒店”. Searching in “北山酒店信息流” includes the content of “北山酒店” (read-only).']])
    expect(await parents.status(await w.user('childOwner'), '北山酒店信息流')).toMatchObject({ note: '“北山酒店信息流” is filed under “北山酒店”: searching here includes the content of “北山酒店” (read-only), and searching in “北山酒店” doesn\'t reach this one.' })
    expect((await parents.unlink(await w.user('childOwner'), '北山酒店信息流')).effect).toBe("Members of “北山酒店信息流” can no longer find the content of “北山酒店” through it. Neither project's content, addresses or members changed.")
  })

  it('figures that cannot be counted are said to be unknown, and a notice that fails undoes nothing', async () => {
    const w = await world()
    const parents = createProjectParents({ store: w.store, identity: w.identity, policy: w.policy, projects: w.projects, companyWide: COMPANY,
      notify: async () => { throw new Error('messages down') }, countEntries: async () => { throw new Error('ov down') }, rosters: async () => { throw new Error('db down') }, log: () => {} })
    const done = await parents.link(await w.user('both'), '北山酒店信息流', '北山酒店')
    expect(done).toMatchObject({ status: 'linked', impact: { parentEntries: null, newReaders: null }, notified: [] })
    expect(done.warning).toContain('条目数暂时没数出来')
    expect(done.warning).toContain('人数暂时没数出来')
  })
})

// ---- 路由：都要过项目 Skill 的凭证；继承只读不能写、不能用插件 ----
async function served(t, w) {
  const access = createKnowledgeBaseProjectAccess({ store: w.store, getConfig: async () => config, getSigningSecret: async () => 'test-signing-secret', listSources: async () => [], checkResource: async () => true, identity: w.identity, accessPolicy: w.policy })
  const s = searchWorld(w), { parents, notices } = service(w)
  const called = []
  const context = { ...s.context, capabilities: async () => ({ documents: {}, plugins: [{ id: 'vault-docs', tools: [] }, { id: 'example-notes', tools: [] }] }), callTool: async (_scope, pluginId, toolName) => { called.push(`${pluginId}.${toolName}`); return { ok: true } } }
  const app = express()
  registerProjectSkillRoutes(app, { access, context, parents, identity: w.identity })
  const server = await new Promise(resolve => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)) })
  t.onTestFinished(() => server.close())
  const tokens = new Map()
  const tokenOf = async id => { if (!tokens.has(id)) tokens.set(id, (await w.identity.createToken(id, 'test')).token); return tokens.get(id) }
  const call = async (as, project, path, { method = 'GET', body } = {}) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/kb-projects/${project.id}/skill-api/context/${path}`, {
      // Asked in Chinese: refusals come in the language of the request (docs/i18n.md), with their code.
      method, headers: { 'Accept-Language': 'zh-CN', ...(as ? { authorization: `Bearer ${await tokenOf(as)}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
    return { status: response.status, body: await response.json() }
  }
  return { call, called, notices, s }
}

describe('路由', () => {
  it('none of the new routes is public: each needs a credential that reaches the project it is called from', async t => {
    const w = await world(), { call } = await served(t, w)
    const routes = [['project-parent', 'GET'], ['project-parent', 'POST'], ['project-parent/clear', 'POST'], ['project-parent/requests', 'GET'],
      ['project-parent/requests/abcdefgh/approve', 'POST'], ['project-parent/requests/abcdefgh/reject', 'POST'], ['project-parent/requests/abcdefgh/cancel', 'POST']]
    for (const [path, method] of routes) {
      // They live under the project Skill namespace, whose own guard checks every request (platform-management-auth.mjs).
      expect(usesRouteOwnedSkillAuth(`/api/kb-projects/${w.feed.id}/skill-api/context/${path}`)).toBe(true)
      expect((await call(null, w.feed, path, { method, ...(method === 'POST' ? { body: {} } : {}) })).status).toBe(401)
      expect((await call('outsider', w.feed, path, { method, ...(method === 'POST' ? { body: {} } : {}) })).status).toBe(403)
    }
  })

  it('asks, lists, approves and ends a link over HTTP, and refuses unknown fields', async t => {
    const w = await world(), { call, notices } = await served(t, w)
    expect((await call('childOwner', w.feed, 'project-parent')).body).toMatchObject({ project: { name: '北山酒店信息流' }, parent: null, canManage: true })
    expect((await call('childOwner', w.feed, 'project-parent', { method: 'POST', body: { parent: '北山酒店', force: true } })).status).toBe(400)
    const asked = await call('childOwner', w.personal, 'project-parent', { method: 'POST', body: { project: '北山酒店信息流', parent: '北山酒店', reason: '同一个客户' } })
    expect(asked).toMatchObject({ status: 200, body: { status: 'pending', impact: { parentEntries: 12, newReaders: 3 }, warning: expect.stringContaining('全部内容') } })
    expect(notices.map(n => n.to).sort()).toEqual(['both', 'parentOwner'])
    const id = asked.body.request.id
    expect((await call('parentOwner', w.hotel, 'project-parent/requests')).body.incoming.map(r => r.id)).toEqual([id])
    expect((await call('childMember', w.feed, `project-parent/requests/${id}/approve`, { method: 'POST', body: {} })).status).toBe(404)
    expect((await call('childOwner', w.feed, `project-parent/requests/${id}/approve`, { method: 'POST', body: {} })).status).toBe(403)
    const approved = await call('parentOwner', w.hotel, `project-parent/requests/${id}/approve`, { method: 'POST', body: {} })
    expect(approved).toMatchObject({ status: 200, body: { status: 'linked', warning: expect.stringContaining('全部内容') } })
    expect((await call('childMember', w.feed, 'project-parent')).body).toMatchObject({ parent: { name: '北山酒店' } })
    expect((await call('childMember', w.feed, 'project-parent/clear', { method: 'POST', body: {} })).status).toBe(403)
    expect((await call('parentOwner', w.hotel, 'project-parent/clear', { method: 'POST', body: { project: '北山酒店信息流' } })).body).toMatchObject({ status: 'cleared' })
    expect((await call('childOwner', w.feed, 'project-parent/requests?status=nope')).status).toBe(400)
  })

  it('an administrator files any two projects that take part and ends it, from the command line\'s routes, without being in either', async t => {
    const w = await world(), { call } = await served(t, w)
    // The Skill calls from the administrator's own space; here any project they reach stands in for it.
    const linked = await call('boss', w.democoffee, 'project-parent', { method: 'POST', body: { project: '北山酒店官号', parent: '示例咖啡' } })
    expect(linked).toMatchObject({ status: 200, body: { status: 'linked', child: { name: '北山酒店官号' }, parent: { name: '示例咖啡' }, warning: expect.stringContaining('全部内容') } })
    expect((await w.store.parentOf(w.official.id)).id).toBe(w.democoffee.id)
    expect((await call('boss', w.democoffee, 'project-parent?project=' + encodeURIComponent('示例咖啡'))).body.children).toEqual([{ id: w.official.id, name: '北山酒店官号' }])
    // The rules still hold for an administrator.
    expect((await call('boss', w.democoffee, 'project-parent', { method: 'POST', body: { project: '北山酒店信息流', parent: '北山酒店官号' } })).status).toBe(409)
    expect((await call('boss', w.democoffee, 'project-parent', { method: 'POST', body: { project: '北山酒店信息流', parent: '公司共享知识' } })).status).toBe(400)
    expect((await call('boss', w.democoffee, 'project-parent/clear', { method: 'POST', body: { project: '北山酒店官号' } })).body).toMatchObject({ status: 'cleared' })
    // A request between two other people's projects is the administrator's to approve as well.
    const asked = await call('childOwner', w.feed, 'project-parent', { method: 'POST', body: { parent: '北山酒店' } })
    expect((await call('boss', w.democoffee, 'project-parent/requests')).body.incoming.map(r => r.id)).toEqual([asked.body.request.id])
    expect((await call('boss', w.democoffee, `project-parent/requests/${asked.body.request.id}/approve`, { method: 'POST', body: {} })).body.status).toBe('linked')
  })

  it('a child\'s reader opens the parent read-only: search, browse and read, no writing, no plugins', async t => {
    const w = await world(), { call, called, s } = await served(t, w)
    expect((await call('childMember', w.hotel, 'search', { method: 'POST', body: { query: '入住' } })).status).toBe(403)
    await link(w)
    const found = await call('childMember', w.hotel, 'search', { method: 'POST', body: { query: '入住', company: false } })
    expect(found.status).toBe(200)
    expect(found.body.resources.map(r => r.origin)).toEqual(['本项目'])
    expect((await call('childMember', w.hotel, `read?uri=${encodeURIComponent(`${s.hotelRoot}/知识库/a.md`)}`)).status).toBe(200)
    expect((await call('childMember', w.hotel, 'browse')).status).toBe(200)
    // Writing, by the import route or by the documents plugin's import tool.
    expect(await call('childMember', w.hotel, 'import', { method: 'POST', body: { title: '越权', content: '不该写进来', type: '原料', author: '下级成员' } })).toMatchObject({ status: 403, body: { error: expect.stringContaining('通过下级项目只读') } })
    expect((await call('childMember', w.hotel, 'tools/vault-docs/import', { method: 'POST', body: {} })).status).toBe(403)
    expect((await call('childMember', w.hotel, 'classify', { method: 'POST', body: { uri: `${s.hotelRoot}/沉淀/2026-11-01_入住政策`, kind: '规范' } })).status).toBe(403)
    expect((await call('childMember', w.hotel, 'delete', { method: 'POST', body: { uri: `${s.hotelRoot}/沉淀/2026-11-01_入住政策` } })).status).toBe(403)
    expect((await call('childMember', w.hotel, 'promote', { method: 'POST', body: { uri: `${s.hotelRoot}/沉淀/2026-11-01_入住政策`, target: 'company' } })).status).toBe(403)
    expect(s.added).toEqual([])
    // The parent's plugins are its data in other systems: not listed, not callable. Its own members keep them.
    expect((await call('childMember', w.hotel, 'capabilities')).body.plugins.map(p => p.id)).toEqual(['vault-docs'])
    expect((await call('childMember', w.hotel, 'tools/example-notes/list_notes', { method: 'POST', body: {} })).status).toBe(403)
    expect((await call('childMember', w.hotel, 'tools/vault-docs/search', { method: 'POST', body: {} })).status).toBe(200)
    expect((await call('parentMember', w.hotel, 'capabilities')).body.plugins.map(p => p.id)).toEqual(['vault-docs', 'example-notes'])
    expect((await call('parentMember', w.hotel, 'tools/example-notes/list_notes', { method: 'POST', body: {} })).status).toBe(200)
    expect(called).toEqual(['vault-docs.search', 'example-notes.list_notes'])
    // And the parent's people have no way into the child.
    expect((await call('parentOwner', w.feed, 'search', { method: 'POST', body: { query: '投放' } })).status).toBe(403)
    // In the child, search carries the parent along; parent: false leaves it out.
    const inChild = await call('childMember', w.feed, 'search', { method: 'POST', body: { query: '入住', company: false } })
    expect(inChild.body.resources.map(r => r.origin)).toEqual(['来自上级项目「北山酒店」', '本项目'])
    const alone = await call('childMember', w.feed, 'search', { method: 'POST', body: { query: '入住', company: false, parent: false } })
    expect(alone.body.resources.map(r => r.origin)).toEqual(['本项目'])
  })

  it('the list a person picks a project from shows the hierarchy; member lists and management do not widen', async t => {
    const w = await world()
    await link(w)
    const app = express()
    registerIdentityRoutes(app, { store: w.identity, org: w.org, policy: w.policy, projects: w.projects, publicBase: () => 'http://x' })
    const server = await new Promise(resolve => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)) })
    t.onTestFinished(() => server.close())
    const get = async (id, path) => { const response = await fetch(`http://127.0.0.1:${server.address().port}/api/auth/${path}`, { headers: { authorization: `Bearer ${(await w.identity.createToken(id, 'test')).token}` } }); return { status: response.status, body: await response.json() } }
    const me = await get('childMember', 'me')
    expect(me.body.projects.map(p => [p.name, p.role, p.parent?.name ?? null, p.inherited?.from.map(c => c.name) ?? null])).toEqual([
      ['北山酒店', 'viewer', null, ['北山酒店信息流']],
      ['北山酒店信息流', 'member', '北山酒店', null],
      ['公司共享知识', 'viewer', null, null],
    ])
    expect((await get('parentOwner', 'me')).body.projects[0]).toMatchObject({ name: '北山酒店', role: 'owner', children: [{ id: w.feed.id, name: '北山酒店信息流' }] })
    expect((await get('parentOwner', 'me')).body.projects.map(p => p.name)).toEqual(['北山酒店', '公司共享知识'])
    expect((await get('parentMember', 'me')).body.projects[0].children).toBeUndefined()
    // The parent's member list is its own people; a child's reader, even its owner, cannot open or manage it.
    expect((await get('parentOwner', `projects/${w.hotel.id}/members`)).body.members.map(m => m.userId).sort()).toEqual(['both', 'parentMember', 'parentOwner'])
    expect((await get('childOwner', `projects/${w.hotel.id}/members`)).status).toBe(403)
    expect((await get('childMember', `projects/${w.hotel.id}/members`)).status).toBe(403)
    expect((await get('parentOwner', `projects/${w.feed.id}/members`)).status).toBe(403)
  })
})

test('the access layer hands a child\'s reader a viewer principal marked inherited, and refuses its writes', async () => {
  const w = await world()
  const access = createKnowledgeBaseProjectAccess({ store: w.store, getConfig: async () => config, getSigningSecret: async () => 'test-signing-secret', listSources: async () => [], checkResource: async () => true, identity: w.identity, accessPolicy: w.policy })
  const token = (await w.identity.createToken('childOwner', 'test')).token
  await expect(access.authenticate(w.hotel.id, `Bearer ${token}`)).rejects.toMatchObject({ statusCode: 403, code: 'NOT_PROJECT_MEMBER' })
  await link(w)
  const scope = await access.authenticate(w.hotel.id, `Bearer ${token}`)
  // The principal carries the person's own language (system-events.mjs personLanguage).
  expect(scope.principal).toEqual({ kind: 'user', id: 'childOwner', name: '下级负责人', role: 'viewer', inherited: true, locale: 'zh-CN' })
  let refused = null
  try { access.requireWrite(scope) } catch (error) { refused = error }
  expect(refused).toMatchObject({ statusCode: 403, code: 'PROJECT_READ_ONLY_INHERITED' })
  expect(errorMessage(refused, 'zh-CN')).toContain('通过下级项目只读')
  // In their own project nothing changes.
  const own = await access.authenticate(w.feed.id, `Bearer ${token}`)
  expect(own.principal).toEqual({ kind: 'user', id: 'childOwner', name: '下级负责人', role: 'owner', locale: 'zh-CN' })
  expect(() => access.requireWrite(own)).not.toThrow()
})

test('the panel lists the hierarchy, lets a child\'s reader browse and search the parent, and keeps it read-only', async t => {
  const w = await world()
  await link(w)
  const s = searchWorld(w), app = express()
  const identityRoutes = registerIdentityRoutes(app, { store: w.identity, org: w.org, policy: w.policy, projects: w.projects, publicBase: () => 'http://x' })
  const myNotes = []
  const context = { ...s.context, myNotes: async scope => { myNotes.push(scope.project.name); return { entries: [], truncated: false, all: false } } }
  registerPanelRoutes(app, {
    store: createMemoryPanelStore(), identity: w.identity, identityRoutes, policy: w.policy, context, messages: {}, groups: null, goals: null,
    agents: createAgentProfiles({ store: createMemoryAgentProfileStore(), identity: w.identity, org: w.org }),
    publicBase: () => 'http://x', scopeFor: async (project, principal) => ({ project, principal, config: {} }), log: () => {},
  })
  const server = await new Promise(resolve => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)) })
  t.onTestFinished(() => server.close())
  const call = async (method, path, { token, body } = {}) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/kb-projects/panel/skill-api${path}`, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined })
    return { status: response.status, data: await response.json().catch(() => ({})) }
  }
  const signIn = async id => {
    const issued = await call('POST', '/ticket', { token: (await w.identity.createToken(id, 'test')).token })
    return (await call('POST', '/session', { body: { ticket: issued.data.url.split('#t=')[1] } })).data.token
  }
  const member = await signIn('childMember'), owner = await signIn('parentOwner')
  const mine = (await call('GET', '/api/me', { token: member })).data.projects
  expect(mine.find(p => p.id === w.hotel.id)).toMatchObject({ role: 'viewer', inherited: { from: [{ id: w.feed.id, name: '北山酒店信息流' }] } })
  expect(mine.find(p => p.id === w.feed.id)).toMatchObject({ role: 'member', parent: { id: w.hotel.id, name: '北山酒店' } })
  expect((await call('GET', '/api/settings/projects', { token: member })).data.projects.find(p => p.id === w.hotel.id)).toMatchObject({ role: 'viewer', inherited: { from: [{ name: '北山酒店信息流' }] } })
  // The parent's owner sees the name filed under their project, and nothing of what is in it.
  const theirs = (await call('GET', '/api/me', { token: owner })).data.projects
  expect(theirs.find(p => p.id === w.hotel.id).children).toEqual([{ id: w.feed.id, name: '北山酒店信息流' }])
  expect(theirs.some(p => p.id === w.feed.id)).toBe(false)
  expect((await call('GET', `/api/tree?project=${w.feed.id}`, { token: owner })).status).toBe(404)
  expect((await call('POST', '/api/search', { token: owner, body: { project: w.feed.id, q: '投放' } })).status).toBe(404)

  // Browsing and searching the parent, and searching the child with the parent's results marked.
  expect((await call('GET', `/api/tree?project=${w.hotel.id}`, { token: member })).status).toBe(200)
  expect((await call('GET', `/api/tree/read?project=${w.hotel.id}&uri=${encodeURIComponent(`${s.hotelRoot}/知识库/a.md`)}`, { token: member })).data).toMatchObject({ editable: false })
  const found = (await call('POST', '/api/search', { token: member, body: { project: w.feed.id, q: '入住' } })).data
  expect(found.results.map(r => [r.origin, r.from?.name ?? null])).toEqual([['来自上级项目「北山酒店」', '北山酒店'], ['本项目', null]])
  // Opened from the child, an entry of the parent reads and cannot be edited.
  expect((await call('GET', `/api/tree/read?project=${w.feed.id}&uri=${encodeURIComponent(`${s.hotelRoot}/知识库/a.md`)}`, { token: member })).data).toMatchObject({ editable: false })
  // Nothing of the parent can be changed, and "my files" does not go looking in it.
  const note = `${s.hotelRoot}/沉淀/2026-11-01_入住政策`
  expect((await call('POST', '/api/files/update', { token: member, body: { project: w.hotel.id, uri: note, content: '改写', rev: 'x' } })).status).toBe(403)
  expect((await call('POST', '/api/files/delete', { token: member, body: { project: w.hotel.id, uri: note } })).status).toBe(403)
  expect((await call('POST', '/api/files/classify', { token: member, body: { project: w.hotel.id, uri: note, kind: '规范' } })).status).toBe(403)
  expect((await call('GET', '/api/files', { token: member })).status).toBe(200)
  expect(myNotes).not.toContain('北山酒店')
  expect(myNotes).toContain('北山酒店信息流')
  // Its members are not theirs to see either.
  expect((await call('GET', `/api/settings/projects/${w.hotel.id}/members`, { token: member })).status).toBe(403)
})
