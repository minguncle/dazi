// @vitest-environment node
import { signedInBrowsers } from './test/web-session.mjs'
import { expect, test, vi } from 'vitest'
import express from 'express'
import { createMemoryIdentityStore } from '../server/identity-store.mjs'
import { createMemoryOrgStore } from '../server/org-store.mjs'
import { createAccessPolicy } from '../server/access-policy.mjs'
import { createPromotions } from '../server/promotions.mjs'
import { registerIdentityRoutes } from '../server/identity-routes.mjs'
import { createProjectContext } from '../server/context-api.mjs'
import { createMemoryContextImportStore } from '../server/context-imports.mjs'
import { createMemoryShareNotices } from '../server/share-notices.mjs'
import { projectFixture } from './knowledge-base-project-access.test.mjs'
import { errorMessage } from '../server/i18n/index.mjs'
import { t as words } from './test/i18n.mjs'

// A refusal as its status, code and words in `locale` (an error's own message is the default language's).
const refusal = (promise, locale = 'zh-CN') => promise.then(() => null, error => ({ statusCode: error.statusCode, code: error.code, message: errorMessage(error, locale) }))

// 示例组织 → AI解决方案部门（负责人 王小明）→ 开发（李四）；出游部门（外部门）。
async function company() {
  const identity = createMemoryIdentityStore(), org = createMemoryOrgStore()
  const ai = await org.createDepartment({ name: 'AI解决方案部门', parentId: null })
  const dev = await org.createDepartment({ name: '开发', parentId: ai.id })
  const travel = await org.createDepartment({ name: '出游部门', parentId: null })
  const projects = [
    { id: 'p1', name: '示例咖啡', client: '示例咖啡', departmentId: null },
    { id: 'p2', name: '示例咖啡二期', client: '示例咖啡', departmentId: null },
    { id: 'p3', name: '北山酒店', client: '北山酒店', departmentId: null },
    { id: 'sp-ai', name: 'AI解决方案部门', client: '', departmentId: ai.id },
    { id: 'sp-dev', name: '开发', client: '', departmentId: dev.id },
  ]
  // Everyone reads Chinese (their own setting): the words these tests check are the Chinese ones.
  for (const [id, name] of [['wang', '王小明'], ['li', '李四'], ['zhao', '赵敏'], ['out', '外部门'], ['boss', '管理员']]) {
    await identity.upsertUser({ id, name, enterprise: '示例组织' })
    await identity.setLocale(id, 'zh-CN')
  }
  await identity.updateUser('boss', { isAdmin: true })
  await org.setDepartmentMember(ai.id, 'wang', 'head')
  await org.setDepartmentMember(dev.id, 'li', 'member')
  await org.setDepartmentMember(travel.id, 'out', 'member')
  const policy = createAccessPolicy({ identity, org, projects: async () => projects })
  const user = id => identity.getUser(id)
  return { identity, org, policy, projects, ai, dev, travel, user }
}
const roles = async (c, id) => Object.fromEntries((await c.policy.accessible(await c.user(id))).map(r => [r.project.id, r.role]))

test('grants reach people through departments and the departments above them, never upwards', async () => {
  const c = await company()
  await c.org.setGrant({ subjectType: 'department', subjectId: c.ai.id, resourceType: 'project', resourceId: 'p1', role: 'member' })
  await c.org.setGrant({ subjectType: 'department', subjectId: c.dev.id, resourceType: 'project', resourceId: 'p3', role: 'viewer' })
  // 李四 is in 开发, below AI解决方案部门: both grants apply. 王小明 is above 开发: its grant does not.
  const li = await c.policy.roleOf(await c.user('li'), 'p1')
  expect(li).toEqual({ role: 'member', sources: [{ type: 'department', role: 'member', label: '来自部门「AI解决方案部门」' }] })
  expect((await c.policy.roleOf(await c.user('li'), 'p3')).role).toBe('viewer')
  expect(await c.policy.roleOf(await c.user('wang'), 'p3')).toBeNull()
  expect(await c.policy.roleOf(await c.user('out'), 'p1')).toBeNull()

  // A client grant covers every project of the client; the highest role wins and every source is listed.
  await c.org.setGrant({ subjectType: 'department', subjectId: c.travel.id, resourceType: 'client', resourceId: '示例咖啡', role: 'viewer' })
  expect(await roles(c, 'out')).toEqual({ p1: 'viewer', p2: 'viewer' })
  await c.identity.setMember('p1', 'li', 'owner', 'admin')
  const both = await c.policy.roleOf(await c.user('li'), 'p1')
  expect(both.role).toBe('owner')
  expect(both.sources.map(s => s.type)).toEqual(['direct', 'department'])
  await c.org.setGrant({ subjectType: 'user', subjectId: 'zhao', resourceType: 'client', resourceId: '北山酒店', role: 'member' })
  expect((await c.policy.roleOf(await c.user('zhao'), 'p3')).sources).toEqual([{ type: 'client', role: 'member', label: '授予客户「北山酒店」' }])

  // Leaving a department takes its access away on the next check.
  await c.org.removeDepartmentMember(c.dev.id, 'li')
  await c.identity.removeMember('p1', 'li')
  expect(await roles(c, 'li')).toEqual({})
  // Admins are owners everywhere.
  expect(Object.values(await roles(c, 'boss'))).toEqual(['owner', 'owner', 'owner', 'owner', 'owner'])
})

test('department spaces need no grants: head owns, members below write, departments above read', async () => {
  const c = await company()
  expect(await roles(c, 'wang')).toEqual({ 'sp-ai': 'owner', 'sp-dev': 'viewer' })
  expect(await roles(c, 'li')).toEqual({ 'sp-ai': 'member', 'sp-dev': 'member' })
  expect(await roles(c, 'out')).toEqual({})
  expect((await c.policy.roleOf(await c.user('wang'), 'sp-dev')).sources).toEqual([{ type: 'department-space', role: 'viewer', label: '上级部门只读（AI解决方案部门）' }])
  // Promoted content: own department, those above and those below.
  expect([...await c.policy.visibleDepartments(await c.user('li'))].sort()).toEqual([c.ai.id, c.dev.id].sort())
  expect([...await c.policy.visibleDepartments(await c.user('wang'))].sort()).toEqual([c.ai.id, c.dev.id].sort())
  expect([...await c.policy.visibleDepartments(await c.user('out'))]).toEqual([c.travel.id])
})

test('the department tree refuses cycles, duplicate siblings and deleting a department with teams', async () => {
  const c = await company()
  await expect(c.org.updateDepartment(c.ai.id, { parentId: c.dev.id })).rejects.toMatchObject({ statusCode: 409 })
  await expect(c.org.createDepartment({ name: '开发', parentId: c.ai.id })).rejects.toMatchObject({ statusCode: 409 })
  expect((await c.org.createDepartment({ name: '开发', parentId: c.travel.id })).name).toBe('开发')
  await expect(c.org.createDepartment({ name: 'a/b', parentId: null })).rejects.toMatchObject({ statusCode: 400 })
  await expect(c.org.deleteDepartment(c.ai.id)).rejects.toMatchObject({ statusCode: 409 })
  // Setting someone's departments keeps their head role where they stay.
  await c.org.setUserDepartments('wang', [c.ai.id, c.travel.id])
  expect((await c.org.membershipsOf('wang')).sort((a, b) => a.role.localeCompare(b.role))).toEqual([{ departmentId: c.ai.id, role: 'head' }, { departmentId: c.travel.id, role: 'member' }])
  await c.org.setUserDepartments('wang', [c.travel.id])
  expect(await c.org.membershipsOf('wang')).toEqual([{ departmentId: c.travel.id, role: 'member' }])
})

async function admin(t, c, extra = {}) {
  const created = [], app = express()
  app.use(express.json())
  const createProject = vi.fn(async input => { const p = { id: `new-${created.length + 1}`, client: '', ...input }; created.push(p); c.projects.push(p); return p })
  const attachDepartment = vi.fn(async (id, departmentId) => { const p = c.projects.find(x => x.id === id); p.departmentId = departmentId; return p })
  // Browsers signed in (local accounts' sessions) as each of these people.
  const { sessions, as } = await signedInBrowsers(c.identity, Object.fromEntries(['zhao', 'boss', 'li'].map(id => [id, { id }])))
  registerIdentityRoutes(app, { store: c.identity, org: c.org, policy: c.policy, projects: async () => c.projects, createProject, attachDepartment,
    sessions, ...extra, publicBase: () => 'http://x/api' })
  const listener = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  t.onTestFinished(() => listener.close())
  // The management page in Chinese, unless a test sends another language.
  const call = async (method, path, body, headers = {}) => {
    const r = await fetch(`http://127.0.0.1:${listener.address().port}/api${path}`, { method, headers: { 'Content-Type': 'application/json', 'X-Potluck-Lang': 'zh-CN', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    return { status: r.status, data: await r.json() }
  }
  return { call, createProject, attachDepartment, as }
}

test('an administrator sees how much a person remembers, never what; a personal space is its owner\'s alone', async t => {
  const c = await company(), asked = []
  const memories = async spaceId => { asked.push(spaceId); return { counts: { active: 3 }, hits: 9, latest: '2026-11-10T00:00:00.000Z' } }
  c.projects.push({ id: 'ps-zhao', name: '赵敏的个人空间', client: '个人空间' })
  await c.identity.setMember('ps-zhao', 'zhao', 'owner', 'system:personal-space')
  const { call, createProject } = await admin(t, c, { memories })
  expect((await call('GET', '/identity/users/zhao/memories')).data).toEqual({ hasSpace: true, own: false, summary: { counts: { active: 3 }, hits: 9, latest: '2026-11-10T00:00:00.000Z' } })
  // Someone without a personal space has nothing; looking never makes one.
  expect((await call('GET', '/identity/users/li/memories')).data).toEqual({ hasSpace: false, own: false, summary: { counts: {}, hits: 0, latest: null } })
  expect(asked).toEqual(['ps-zhao']); expect(createProject).not.toHaveBeenCalled()
  expect((await call('GET', '/identity/users/nobody/memories')).status).toBe(404)
  const bare = await admin(t, c)
  expect((await bare.call('GET', '/identity/users/zhao/memories')).status).toBe(503)

  // Signed in as the same user, a person reads their own rules; an administrator signed in as someone else does not.
  const listed = []
  const signed = await admin(t, c, { memories, memoryList: async spaceId => { listed.push(spaceId); return [{ id: 'm1', title: '汇报先说结论' }] } })
  expect((await signed.call('GET', '/identity/users/zhao/memories', undefined, signed.as('zhao'))).data).toMatchObject({ hasSpace: true, own: true, memories: [{ id: 'm1', title: '汇报先说结论' }] })
  const other = (await signed.call('GET', '/identity/users/zhao/memories', undefined, signed.as('boss'))).data
  expect(other.own).toBe(false); expect(other).not.toHaveProperty('memories')
  expect((await signed.call('GET', '/identity/users/zhao/memories')).data).not.toHaveProperty('memories')
  expect(listed).toEqual(['ps-zhao'])

  // Being an administrator opens every project except someone else's personal space.
  expect((await c.policy.roleOf(await c.user('boss'), 'p1'))?.role).toBe('owner')
  expect(await c.policy.roleOf(await c.user('boss'), 'ps-zhao')).toBeNull()
  expect((await c.policy.roleOf(await c.user('zhao'), 'ps-zhao'))?.role).toBe('owner')
})

test('only the person edits or forgets their own rules from the admin page; an administrator cannot touch someone else\'s', async t => {
  const c = await company()
  c.projects.push({ id: 'ps-zhao', name: '赵敏的个人空间', client: '个人空间' })
  await c.identity.setMember('ps-zhao', 'zhao', 'owner', 'system:personal-space')
  const rows = [
    { id: 'm1', kind: '偏好', title: '汇报先说结论', body: '短句', status: 'active' }, { id: 'm2', kind: '经验', title: '待确认的', body: '正文', status: 'pending' },
    { id: 'm3', kind: '卡点', title: '已发到项目的', body: '正文', status: 'published', project: '示例咖啡' }, { id: 'm4', kind: '偏好', title: '忘了的', body: '正文', status: 'forgotten' },
  ]
  const acts = []
  // Stands in for the memory service: the same act the Skill route calls, on the rows above.
  const memoryAct = async (space, user, memoryId, input) => {
    acts.push({ space: space.id, user: user.id, memoryId, input })
    const row = rows.find(r => r.id === memoryId)
    if (input.action === 'update') Object.assign(row, { title: input.title.trim(), body: input.body.trim() }); else row.status = 'forgotten'
    return { id: row.id, status: row.status, title: row.title }
  }
  const extra = { memories: async () => ({ counts: Object.fromEntries(['active', 'pending', 'published', 'forgotten'].map(s => [s, rows.filter(r => r.status === s).length])), hits: 0, latest: null }),
    memoryList: async () => rows.map(r => ({ ...r })), memoryAct }
  const { call, createProject, as } = await admin(t, c, extra)
  const path = id => `/identity/users/zhao/memories/${id}`
  expect((await call('GET', '/identity/users/zhao/memories', undefined, as('zhao'))).data).toMatchObject({ own: true, editable: true })
  expect((await call('GET', '/identity/users/zhao/memories', undefined, as('boss'))).data).not.toHaveProperty('editable')

  // Anyone but the person is refused before anything is read or written: an administrator, a colleague, nobody.
  for (const headers of [as('boss'), as('li'), {}]) {
    for (const body of [{ action: 'update', title: '改掉', body: '改掉' }, { action: 'forget' }]) {
      const refused = await call('POST', path('m1'), body, headers)
      expect(refused.status).toBe(403)
      expect(refused.data.error).toBe('只有本人能改自己的工作记忆')
      expect(refused.data.code).toBe('ADMIN_MEMORY_NOT_OWN')
    }
  }
  // Nor does the person reach another's rules by putting their own login on someone else's row.
  expect((await call('POST', '/identity/users/li/memories/m1', { action: 'forget' }, as('zhao'))).status).toBe(403)
  expect(acts).toEqual([]); expect(rows[0]).toMatchObject({ title: '汇报先说结论', status: 'active' })

  // The person: title and body change through the service, acting as them in their own space.
  const edited = await call('POST', path('m1'), { action: 'update', title: ' 汇报先说结论，再说依据 ', body: '短句，说完就停' }, as('zhao'))
  expect(edited.status).toBe(200)
  expect(edited.data).toEqual({ memory: { id: 'm1', kind: '偏好', title: '汇报先说结论，再说依据', body: '短句，说完就停', status: 'active' }, summary: { counts: { active: 1, pending: 1, published: 1, forgotten: 1 }, hits: 0, latest: null } })
  expect(acts).toEqual([{ space: 'ps-zhao', user: 'zhao', memoryId: 'm1', input: { action: 'update', title: ' 汇报先说结论，再说依据 ', body: '短句，说完就停' } }])
  // A suggestion still waiting can be corrected or dropped too; forgetting takes nothing but the action.
  expect((await call('POST', path('m2'), { action: 'forget' }, as('zhao'))).data).toMatchObject({ memory: { id: 'm2', status: 'forgotten' }, summary: { counts: { pending: 0, forgotten: 2 } } })
  expect(acts[1]).toEqual({ space: 'ps-zhao', user: 'zhao', memoryId: 'm2', input: { action: 'forget' } })

  // One already in a project has a copy there this page cannot reach, so it is refused whole, never half changed.
  for (const body of [{ action: 'update', title: 'x', body: 'y' }, { action: 'forget' }]) {
    const published = await call('POST', path('m3'), body, as('zhao'))
    expect(published.status).toBe(409); expect(published.data.error).toContain('请在 Agent 里改或忘记')
  }
  expect((await call('POST', path('m3'), { action: 'forget' }, { ...as('zhao'), 'X-Potluck-Lang': 'en' })).data).toEqual({ error: words('en', 'admin.error.ADMIN_MEMORY_PUBLISHED'), code: 'ADMIN_MEMORY_PUBLISHED' })
  expect((await call('POST', path('m4'), { action: 'forget' }, as('zhao'))).data).toEqual({ error: '这条已经忘记，不能再改', code: 'ADMIN_MEMORY_FORGOTTEN' })
  expect((await call('POST', path('m4'), { action: 'update', title: 'x', body: 'y' }, as('zhao'))).status).toBe(409)
  expect((await call('POST', path('m2'), { action: 'forget' }, as('zhao'))).status).toBe(409)
  // Bad requests: unknown rule, other actions and fields, a half-given edit.
  expect((await call('POST', path('nope'), { action: 'forget' }, as('zhao'))).status).toBe(404)
  for (const body of [{ action: 'accept' }, { action: 'update', title: '只有标题' }, { action: 'update', title: 'x', body: 'y', tier: 'always' }, { action: 'forget', open: 'x' }, {}])
    expect((await call('POST', path('m1'), body, as('zhao'))).status).toBe(400)
  expect(acts).toHaveLength(2); expect(createProject).not.toHaveBeenCalled()
  expect(rows.map(r => r.status)).toEqual(['active', 'forgotten', 'published', 'forgotten'])
  // Without the service wired in, nothing is editable and the call says so.
  const bare = await admin(t, c, { ...extra, memoryAct: undefined })
  expect((await bare.call('GET', '/identity/users/zhao/memories', undefined, bare.as('zhao'))).data.editable).toBe(false)
  expect((await bare.call('POST', path('m1'), { action: 'forget' }, bare.as('zhao'))).status).toBe(503)
})

test('the admin pages: departments, members, spaces, grants and each person\'s effective access', async t => {
  const c = await company(), { call, createProject, attachDepartment } = await admin(t, c)
  const team = await call('POST', '/identity/departments', { name: '业务', parentId: c.ai.id })
  expect(team.status).toBe(201)
  const listed = (await call('GET', '/identity/departments')).data.departments
  expect(listed.find(d => d.id === c.ai.id)).toMatchObject({ name: 'AI解决方案部门', parentId: null, memberCount: 1, heads: [{ id: 'wang', name: '王小明' }], spaceProjectId: 'sp-ai' })
  expect(listed.find(d => d.id === team.data.department.id)).toMatchObject({ parentId: c.ai.id, spaceProjectId: null })

  // People: departments set from the person's side; the list filters by a department and its teams.
  expect((await call('PUT', '/identity/users/zhao/departments', { departmentIds: [c.dev.id] })).data.user.departments).toEqual([{ id: c.dev.id, name: '开发', role: 'member' }])
  expect((await call('GET', `/identity/users?departmentId=${c.ai.id}`)).data.users.map(u => u.id).sort()).toEqual(['li', 'wang', 'zhao'])
  expect((await call('GET', '/identity/users?noDepartment=1')).data.users.map(u => u.id).sort()).toEqual(['boss'])
  expect((await call('PUT', '/identity/departments/' + c.dev.id + '/members/zhao', { role: 'head' })).data.member.role).toBe('head')
  expect((await call('GET', `/identity/departments/${c.dev.id}/members`)).data.members.map(m => [m.user.name, m.role]).sort()).toEqual([['李四', 'member'], ['赵敏', 'head']])

  // Grants on a project: to a department, to a person; a client grant shows as inherited.
  const toDept = await call('POST', '/identity/grants', { subjectType: 'department', subjectId: c.ai.id, resourceType: 'project', resourceId: 'p1', role: 'member' })
  expect(toDept.data.grant).toMatchObject({ subjectName: 'AI解决方案部门', resourceName: '示例咖啡', role: 'member' })
  const toPerson = await call('POST', '/identity/grants', { subjectType: 'user', subjectId: 'out', resourceType: 'project', resourceId: 'p1', role: 'viewer' })
  expect(toPerson.data.grant.id).toBe('member:p1:out')
  await call('POST', '/identity/grants', { subjectType: 'department', subjectId: c.travel.id, resourceType: 'client', resourceId: '示例咖啡', role: 'viewer' })
  const onP1 = (await call('GET', '/identity/grants?resourceType=project&resourceId=p1')).data
  expect(onP1.grants.map(g => [g.subjectType, g.subjectName, g.role]).sort()).toEqual([['department', 'AI解决方案部门', 'member'], ['user', '外部门', 'viewer']])
  expect(onP1.inherited.map(g => [g.subjectName, g.resourceName])).toEqual([['出游部门', '示例咖啡']])
  expect((await call('GET', `/identity/grants?subjectType=department&subjectId=${c.ai.id}`)).data.grants.map(g => g.resourceName)).toEqual(['示例咖啡'])
  expect((await call('POST', '/identity/grants', { subjectType: 'department', subjectId: c.ai.id, resourceType: 'client', resourceId: '没有的客户', role: 'viewer' })).status).toBe(404)
  expect((await call('POST', '/identity/grants', { subjectType: 'group', subjectId: 'x', resourceType: 'project', resourceId: 'p1', role: 'viewer' })).status).toBe(400)
  // In English, with codes.
  const english = { 'X-Potluck-Lang': 'en' }
  expect((await call('POST', '/identity/grants', { subjectType: 'group', subjectId: 'x', resourceType: 'project', resourceId: 'p1', role: 'viewer' }, english)).data).toEqual({ error: 'A grant goes to a user or a department.', code: 'GRANT_SUBJECT_INVALID' })
  expect((await call('POST', '/identity/grants', { subjectType: 'department', subjectId: c.ai.id, resourceType: 'client', resourceId: '没有的客户', role: 'viewer' }, english)).data).toEqual({ error: "There's no project for this client.", code: 'GRANT_CLIENT_NOT_FOUND' })
  expect((await call('GET', '/identity/grants', undefined, english)).data.code).toBe('GRANT_QUERY_INVALID')
  expect((await call('PUT', '/identity/departments/nope/members/zhao', { role: 'member' }, english)).data).toEqual({ error: "There's no such department.", code: 'DEPARTMENT_NOT_FOUND' })
  expect((await call('PUT', `/identity/departments/${c.dev.id}/members/zhao`, { role: 'boss' })).data).toEqual({ error: '部门身份必须是 head（负责人）或 member（成员）', code: 'DEPARTMENT_ROLE_INVALID' })

  // Each person's access says where it comes from.
  const access = (await call('GET', '/identity/users/zhao/access')).data.access
  expect(access.find(a => a.project.id === 'p1')).toMatchObject({ role: 'member', sources: [{ type: 'department', label: '来自部门「AI解决方案部门」' }] })
  expect(access.find(a => a.project.id === 'sp-dev')).toMatchObject({ role: 'owner', sources: [{ label: '部门负责人（AI解决方案部门 / 开发）' }] })
  expect((await call('GET', '/identity/users?q=赵')).data.users[0].projects.find(p => p.id === 'p1')).toEqual({ id: 'p1', name: '示例咖啡', role: 'member', direct: false })
  // Where it comes from, in the language of the administrator who looks.
  const inEnglish = (await call('GET', '/identity/users/zhao/access', undefined, english)).data.access
  expect(inEnglish.find(a => a.project.id === 'p1').sources).toEqual([{ type: 'department', role: 'member', label: 'Through the department “AI解决方案部门”' }])
  expect(inEnglish.find(a => a.project.id === 'sp-dev').sources).toEqual([{ type: 'department-space', role: 'owner', label: 'Department head (AI解决方案部门 / 开发)' }])

  // Removing grants: the department one by id, the person one by its member id.
  await call('DELETE', `/identity/grants/${toDept.data.grant.id}`)
  await call('DELETE', '/identity/grants/member:p1:out')
  expect((await call('GET', '/identity/grants?resourceType=project&resourceId=p1')).data.grants).toEqual([])

  // Department spaces: a new one is created; a project with the same name becomes the space.
  expect((await call('POST', `/identity/departments/${c.ai.id}/space`, {})).data.project).toEqual({ id: 'sp-ai', name: 'AI解决方案部门' })
  const made = await call('POST', `/identity/departments/${team.data.department.id}/space`, {})
  expect(made.status).toBe(201)
  expect(createProject).toHaveBeenCalledWith(expect.objectContaining({ name: '业务', client: '', departmentId: team.data.department.id }))
  const hotel = await call('POST', '/identity/departments', { name: '北山酒店', parentId: null })
  expect((await call('POST', `/identity/departments/${hotel.data.department.id}/space`, {})).data.project.id).toBe('p3')
  expect(attachDepartment).toHaveBeenCalledWith('p3', hotel.data.department.id)
  expect((await call('DELETE', `/identity/departments/${team.data.department.id}`)).status).toBe(409)
  expect((await call('DELETE', `/identity/departments/${team.data.department.id}`, undefined, english)).data).toEqual({ error: 'This department still has a department space. Deal with that under project management first.', code: 'DEPARTMENT_HAS_SPACE' })
  // A department space made here is described in the language of whoever made it.
  const shop = await call('POST', '/identity/departments', { name: '门店', parentId: null })
  await call('POST', `/identity/departments/${shop.data.department.id}/space`, {}, english)
  expect(createProject).toHaveBeenLastCalledWith(expect.objectContaining({ name: '门店', description: 'Department space of 门店' }))
  expect(createProject).toHaveBeenCalledWith(expect.objectContaining({ name: '业务', description: '业务的部门空间' }))
  expect((await call('PATCH', '/identity/users/zhao', { department: 'x' })).status).toBe(400)
})

test('a personal token reaches a project through a department grant', async () => {
  const c = await company()
  let policy
  const f = await projectFixture({ identity: c.identity, accessPolicy: { roleOf: (...args) => policy.roleOf(...args) } })
  policy = createAccessPolicy({ identity: c.identity, org: c.org, projects: async () => (await f.store.snapshot()).projects })
  const token = (await c.identity.createToken('li')).token, outsider = (await c.identity.createToken('out')).token
  await expect(f.access.resolve(f.p.id, `Bearer ${token}`)).rejects.toMatchObject({ statusCode: 403, code: 'NOT_PROJECT_MEMBER' })
  await c.org.setGrant({ subjectType: 'department', subjectId: c.ai.id, resourceType: 'project', resourceId: f.p.id, role: 'viewer' })
  const scope = await f.access.resolve(f.p.id, `Bearer ${token}`)
  expect(scope.principal).toMatchObject({ kind: 'user', id: 'li', role: 'viewer' })
  let refused = null
  try { f.access.requireWrite(scope) } catch (error) { refused = error }
  expect(refused).toMatchObject({ statusCode: 403, code: 'PROJECT_READ_ONLY' })
  expect(errorMessage(refused, 'zh-CN')).toMatch(/只读/)
  await expect(f.access.resolve(f.p.id, `Bearer ${outsider}`)).rejects.toMatchObject({ statusCode: 403 })
})

test('promotion: asked from a project, decided by its owner or an admin, readable only by the people it is shared with', async () => {
  const c = await company()
  const calls = []
  const sharedEntry = 'viking://resources/客户/示例咖啡/示例咖啡/沉淀/2026-10-27_早餐场景结论'
  const viking = vi.fn(async (_config, action, payload) => {
    calls.push([action, payload])
    if (action === 'find') return payload.targetUri === 'viking://resources'
      ? { resources: [{ uri: `${sharedEntry}/早餐场景结论.md`, score: 0.9, abstract: '早餐场景' }, { uri: 'viking://resources/客户/别家/秘密/报价.md', score: 0.95 }] }
      : { resources: [] }
    if (action === 'read') return '正文'
    if (action === 'attrs') return { attrs: { tags: ['type=决策', '可见部门=' + c.dev.id] } }
    return {}
  })
  const promotions = createPromotions({ org: c.org, identity: c.identity, policy: c.policy, projects: async () => c.projects, viking, getConfig: async () => ({}) })
  const context = createProjectContext({ viking, promotions })
  // Principals who read Chinese: what the share keeps of how it was decided is in the language of whoever shared it.
  const scopeOf = (projectId, id, name, role, locale = 'zh-CN') => ({ project: c.projects.find(p => p.id === projectId), principal: { kind: 'user', id, name, role, locale }, config: {} })

  // 李四 (开发) writes in 示例咖啡 and asks to share with his only department.
  await expect(context.promote(scopeOf('p1', 'li', '李四', 'viewer'), { uri: sharedEntry, target: 'department' })).rejects.toMatchObject({ statusCode: 403 })
  await expect(context.promote(scopeOf('p1', 'li', '李四', 'member'), { uri: 'viking://resources/客户/示例咖啡/示例咖啡', target: 'department' })).rejects.toMatchObject({ statusCode: 403 })
  await expect(context.promote(scopeOf('p1', 'li', '李四', 'member'), { uri: 'viking://resources/客户/北山酒店/北山酒店/x', target: 'company' })).rejects.toMatchObject({ statusCode: 403 })
  const asked = await context.promote(scopeOf('p1', 'li', '李四', 'member'), { uri: sharedEntry, target: 'department', note: '早餐场景三个项目都用得上' })
  // A department share is in force at once, under the name of the person who shared it.
  expect(asked).toMatchObject({ status: 'approved', target: 'department', departmentId: c.dev.id, departmentName: '开发', projectName: '示例咖啡', title: '早餐场景结论', requestedBy: { name: '李四' }, decidedBy: { id: 'li' }, decisionNote: '直接分享到部门' })
  expect((await context.promote(scopeOf('p1', 'li', '李四', 'member'), { uri: sharedEntry, target: 'department' })).id).toBe(asked.id)
  expect(calls.find(([action]) => action === 'set_tags')[1]).toEqual({ uri: sharedEntry, tags: [`可见部门=${c.dev.id}`], mode: 'append', recursive: true })

  // Who may take it back: not a plain colleague; the project owner can, and so can the sender.
  const zhaoOnHotel = scopeOf('p3', 'zhao', '赵敏', 'member')
  await c.org.setDepartmentMember(c.dev.id, 'zhao', 'member')
  await expect(promotions.decide(await c.user('zhao'), asked.id, 'revoked')).rejects.toMatchObject({ statusCode: 403 })
  await c.identity.setMember('p1', 'wang', 'owner', 'admin')
  expect(await promotions.decidable(await c.user('wang'), 'approved')).toEqual([expect.objectContaining({ id: asked.id })])
  expect(await promotions.decidable(await c.user('li'), 'approved')).toEqual([expect.objectContaining({ id: asked.id })])

  // Now 开发 (and the departments above it) can find and read it; tags alone never let anything else through.
  const found = await context.search(zhaoOnHotel, { query: '早餐' })
  expect(found.resources).toEqual([expect.objectContaining({ uri: `${sharedEntry}/早餐场景结论.md`, origin: '晋升到部门' })])
  expect((await context.read(zhaoOnHotel, { uri: `${sharedEntry}/早餐场景结论.md` })).content).toBe('正文')
  expect((await context.read(scopeOf('p3', 'wang', '王小明', 'member'), { uri: `${sharedEntry}/早餐场景结论.md` })).content).toBe('正文')
  await expect(context.read(scopeOf('p3', 'out', '外部门', 'member'), { uri: `${sharedEntry}/早餐场景结论.md` })).rejects.toMatchObject({ statusCode: 403 })

  // A company share needs an admin.
  const toCompany = await context.promote(scopeOf('p1', 'li', '李四', 'member'), { uri: sharedEntry, target: 'company' })
  expect(await refusal(promotions.decide(await c.user('wang'), toCompany.id, 'approved'))).toMatchObject({ statusCode: 403, code: 'SHARE_COMPANY_NEEDS_ADMIN', message: '分享到公司需要管理员确认' })
  await promotions.decide(await c.user('boss'), toCompany.id, 'rejected', '含客户细节')
  expect((await c.org.getPromotion(toCompany.id))).toMatchObject({ status: 'rejected', decisionNote: '含客户细节' })

  // Revoking ends reading at once and tidies the tag.
  await promotions.decide(await c.user('wang'), asked.id, 'revoked')
  await expect(context.read(zhaoOnHotel, { uri: `${sharedEntry}/早餐场景结论.md` })).rejects.toMatchObject({ statusCode: 403 })
  expect(calls.filter(([action]) => action === 'set_tags').at(-1)[1]).toEqual({ uri: sharedEntry, tags: ['type=决策'], mode: 'replace', recursive: true })
  await expect(promotions.decide(await c.user('wang'), asked.id, 'approved')).rejects.toMatchObject({ statusCode: 409 })

  // The system's own share while review is off: approved at once under its name, readable at once, still revocable by an admin.
  const auto = await context.promote(scopeOf('p1', 'li', '李四', 'member'), { uri: sharedEntry, target: 'company' }, { approvedBy: { kind: 'system', id: 'memory-capture', name: '自动沉淀（未审核）' } })
  expect(auto).toMatchObject({ status: 'approved', target: 'company', decidedBy: { name: '自动沉淀（未审核）' }, decisionNote: '自动分享，未经人工审核' })
  expect(calls.filter(([action]) => action === 'set_tags').at(-1)[1]).toEqual({ uri: sharedEntry, tags: ['可见=公司'], mode: 'append', recursive: true })
  expect((await context.read(scopeOf('p3', 'out', '外部门', 'member'), { uri: `${sharedEntry}/早餐场景结论.md` })).content).toBe('正文')
  await promotions.decide(await c.user('boss'), auto.id, 'revoked')
  await expect(context.read(scopeOf('p3', 'out', '外部门', 'member'), { uri: `${sharedEntry}/早餐场景结论.md` })).rejects.toMatchObject({ statusCode: 403 })

  // In English: what the share keeps is in the sharer's English, what a reader is shown in theirs.
  const english = await promotions.request(scopeOf('p1', 'li', '李四', 'member', 'en'), { uri: `${sharedEntry}/英文`, target: 'department' })
  expect(english).toMatchObject({ status: 'approved', decisionNote: 'Shared directly with the department', departmentName: '开发' })
  await c.org.createPromotion({ projectId: 'missing', uri: `${sharedEntry}/孤儿`, title: '孤儿', target: 'company', requestedBy: { kind: 'user', id: 'li', name: '李四' } })
  const views = await promotions.list({ status: 'pending' }, 'en')
  expect(views.find(p => p.title === '孤儿')).toMatchObject({ projectName: '(project deleted)' })
  expect((await promotions.list({ status: 'pending' }, 'zh-CN')).find(p => p.title === '孤儿')).toMatchObject({ projectName: '（项目已删除）' })
  // A refusal has one code; its words are said in the language of whoever reads it (the route puts them into words).
  expect(await refusal(promotions.request(scopeOf('p1', 'li', '李四', 'member', 'en'), { uri: sharedEntry, target: 'team' }), 'en')).toMatchObject({ statusCode: 400, code: 'SHARE_TARGET_INVALID', message: 'target must be company, department or user (a colleague).' })
  expect(await refusal(promotions.request(scopeOf('p1', 'li', '李四', 'member'), { uri: sharedEntry, target: 'team' }))).toMatchObject({ statusCode: 400, code: 'SHARE_TARGET_INVALID', message: 'target 必须是 company（公司）、department（部门）或 user（某位同事）' })
})

test('a share reaches one colleague at once, and each person it reaches is told once on their next prompt', async () => {
  const c = await company()
  const entry = 'viking://resources/客户/示例咖啡/示例咖啡/沉淀/2026-11-11_投放SOP'
  const viking = vi.fn(async (_config, action) => action === 'read' ? '正文' : action === 'attrs' ? { attrs: { tags: [] } } : {})
  const notices = createMemoryShareNotices()
  const promotions = createPromotions({ org: c.org, identity: c.identity, policy: c.policy, projects: async () => c.projects, viking, getConfig: async () => ({}), notices })
  const context = createProjectContext({ viking, promotions })
  const scopeOf = (projectId, id, name, role, locale = 'zh-CN') => ({ project: c.projects.find(p => p.id === projectId), principal: { kind: 'user', id, name, role, locale }, config: {} })
  const li = scopeOf('p1', 'li', '李四', 'member')

  // To one person: in force at once, nobody signs it off; the person is found by name and must exist.
  await expect(context.promote(li, { uri: entry, target: 'user' })).rejects.toMatchObject({ statusCode: 400 })
  await expect(context.promote(li, { uri: entry, target: 'user', user: '不存在的人' })).rejects.toMatchObject({ statusCode: 404 })
  await expect(context.promote(li, { uri: entry, target: 'user', user: '李四' })).rejects.toMatchObject({ statusCode: 400 })
  await expect(context.promote(scopeOf('p1', 'li', '李四', 'viewer'), { uri: entry, target: 'user', user: '外部门' })).rejects.toMatchObject({ statusCode: 403 })
  const shared = await context.promote(li, { uri: entry, target: 'user', user: '外部门' })
  expect(shared).toMatchObject({ status: 'approved', target: 'user', userName: '外部门', user: { id: 'out' }, title: '投放SOP', decidedBy: { id: 'li' } })
  expect((await context.promote(li, { uri: entry, target: 'user', user: '外部门' })).id).toBe(shared.id)
  expect(viking.mock.calls.find(([, action]) => action === 'set_tags')[2]).toMatchObject({ uri: entry, tags: ['可见用户=out'], mode: 'append' })

  // Only that person reads it from outside the project.
  expect((await context.read(scopeOf('p3', 'out', '外部门', 'member'), { uri: `${entry}/投放SOP.md` })).content).toBe('正文')
  await expect(context.read(scopeOf('p3', 'zhao', '赵敏', 'member'), { uri: `${entry}/投放SOP.md` })).rejects.toMatchObject({ statusCode: 403 })

  // Told once: the first prompt carries it, the next does not; the list of recent shares still has it.
  expect(await promotions.noticesFor('out', { announce: true })).toEqual([expect.objectContaining({ title: '投放SOP', from: '李四', where: '你', target: 'user', project: '示例咖啡', uri: entry })])
  // The same notice in English for someone who asks for it in English.
  expect(await promotions.noticesFor('out', { locale: 'en' })).toEqual([expect.objectContaining({ title: '投放SOP', where: 'you', target: 'user' })])
  expect(await promotions.noticesFor('out', { announce: true })).toEqual([])
  expect(await promotions.noticesFor('out')).toEqual([expect.objectContaining({ title: '投放SOP', announced: true })])
  expect(await promotions.noticesFor('li', { announce: true })).toEqual([])

  // To a department: in force at once; its members and the teams below hear of it, the sender does not.
  await c.org.setDepartmentMember(c.dev.id, 'zhao', 'member')
  const toDept = await context.promote(li, { uri: entry, target: 'department' })
  expect(toDept.status).toBe('approved')
  expect(await promotions.noticesFor('zhao', { announce: true })).toEqual([expect.objectContaining({ title: '投放SOP', from: '李四', where: '开发' })])
  expect(await promotions.noticesFor('li', { announce: true })).toEqual([])

  // Know-how the system shares by itself stays quiet.
  const quiet = await context.promote(li, { uri: `${entry}2`, target: 'department' }, { approvedBy: { id: 'system', name: '系统' } })
  expect(quiet.status).toBe('approved')
  expect(await promotions.noticesFor('zhao', { announce: true })).toEqual([])

  // Taken back by its sender: the reader loses it and nobody is told about it any more.
  await promotions.decide(await c.user('li'), shared.id, 'revoked')
  await expect(context.read(scopeOf('p3', 'out', '外部门', 'member'), { uri: `${entry}/投放SOP.md` })).rejects.toMatchObject({ statusCode: 403 })
  expect(await promotions.noticesFor('out')).toEqual([])
})

test('an entry taken down or replaced takes its shares with it, so no list shows a share of something gone', async () => {
  const c = await company()
  const entry = 'viking://resources/客户/示例咖啡/示例咖啡/沉淀/卡点/投放/2026-11-08_某卡点'
  const calls = []
  const viking = vi.fn(async (_config, action, payload) => { calls.push([action, payload]); return action === 'find' ? { resources: [] } : {} })
  const promotions = createPromotions({ org: c.org, identity: c.identity, policy: c.policy, projects: async () => c.projects, viking, getConfig: async () => ({}) })
  let version = 0
  const context = createProjectContext({ viking, promotions, imports: createMemoryContextImportStore(), addMarkdown: async () => ({ root_uri: `${entry}-v${++version}` }) })
  const li = { project: c.projects[0], principal: { kind: 'user', id: 'li', name: '李四', role: 'member', locale: 'zh-CN' }, config: {} }
  const system = { approvedBy: { kind: 'system', id: 'memory-capture', name: '自动沉淀（未审核）' } }
  const outsider = { project: c.projects[2], principal: { kind: 'user', id: 'out', name: '外部门', role: 'member' }, config: {} }

  // Taking an entry down revokes its shares in force and closes an open request (a company share still waits for an admin) before the entry is deleted.
  const toCompany = await context.promote(li, { uri: entry, target: 'company' }, system)
  const department = await context.promote(li, { uri: `${entry}/某卡点.md`, target: 'department' })
  const waiting = await context.promote(li, { uri: `${entry}/另一段.md`, target: 'company' })
  expect([department.status, waiting.status]).toEqual(['approved', 'pending'])
  await context.removeNote(li, entry)
  expect(await c.org.getPromotion(toCompany.id)).toMatchObject({ status: 'revoked', decidedBy: { name: '系统' }, decisionNote: '原条目已撤下' })
  expect((await c.org.getPromotion(department.id)).status).toBe('revoked')
  expect((await c.org.getPromotion(waiting.id)).status).toBe('rejected')
  expect(calls.findIndex(([action]) => action === 'rm')).toBeGreaterThan(-1)
  await expect(context.read(outsider, { uri: `${entry}/某卡点.md` })).rejects.toMatchObject({ statusCode: 403 })

  // A new version of a shared entry: refused for an ordinary push, accepted for the system, with the shares handed back.
  const push = content => ({ title: '某卡点', content, type: '案例', kind: '卡点', author: '李四', requestId: 'mem-abc12345', confirmConflicts: true, directory: '卡点/投放' })
  const first = await context.import(li, push('第一版'))
  await context.promote(li, { uri: first.uri, target: 'company' }, system)
  await expect(context.import(li, push('第二版'))).rejects.toMatchObject({ code: 'REQUEST_ID_SHARED' })
  const second = await context.import(li, push('第二版'), undefined, { replaceShared: true })
  expect(second).toMatchObject({ replaced: first.uri, withdrawn: [expect.objectContaining({ target: 'company', status: 'approved' })] })
  expect((await c.org.listPromotions({ status: 'approved' })).map(p => p.uri)).toEqual([])
})

test('an existing project becomes a department space once, losing its client', async () => {
  const { createMemoryKnowledgeBaseProjectStore } = await import('../server/knowledge-base-project-store.mjs')
  const store = createMemoryKnowledgeBaseProjectStore()
  const old = await store.create({ name: 'AI解决方案部门', client: '示例组织信息' }), other = await store.create({ name: '别的', client: 'x' })
  expect(await store.attachDepartment(old.id, 'd1')).toMatchObject({ departmentId: 'd1', client: '' })
  expect((await store.listProjects()).find(p => p.id === old.id).departmentId).toBe('d1')
  await expect(store.attachDepartment(other.id, 'd1')).rejects.toMatchObject({ statusCode: 409 })
  await expect(store.attachDepartment(old.id, 'd2')).rejects.toMatchObject({ statusCode: 409 })
  expect((await store.create({ name: '新空间', departmentId: 'd3' })).departmentId).toBe('d3')
})

test('a department space keeps its content under 部门空间 and tags it with the department', async () => {
  const added = []
  const context = createProjectContext({ viking: async () => ({ resources: [] }), addMarkdown: async (_c, input) => { added.push(input); return { root_uri: `${input.parent}/x` } } })
  const scope = { project: { id: 'sp-ai', name: 'AI解决方案部门', client: '', departmentId: 'd1' }, principal: { kind: 'system', id: 's1', name: '早会录音', role: 'member' }, config: {} }
  const saved = await context.import(scope, { title: '早会 2026-10-26', content: '# 早会\n\n周规划', type: '原料', kind: '会议纪要原文', author: '早会录音', tags: ['日期=2026-10-26'] })
  expect(saved.parent).toBe('viking://resources/部门空间/AI解决方案部门/系统/早会录音')
  expect(added[0].tags).toEqual(expect.arrayContaining(['项目=AI解决方案部门', '部门=AI解决方案部门']))
  expect(added[0].tags.some(t => t.startsWith('客户='))).toBe(false)
})
