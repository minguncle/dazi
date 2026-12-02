// @vitest-environment node
import { expect, test } from 'vitest'
import { createMemoryListingStore, createProjectDirectory } from '../server/project-directory.mjs'
import { createMessages, createMemoryMessageStore } from '../server/messages.mjs'
import { t } from './test/i18n.mjs'
import { errorMessage } from '../server/i18n/index.mjs'

// A refusal: its status and code, and its words in a language (the route that answers puts them into words).
const refusal = (promise, locale = 'zh-CN') => promise.then(() => null, error => ({ statusCode: error.statusCode, code: error.code, message: errorMessage(error, locale) }))

function setup() {
  // 技术部 and 内容团队 sit under AI部门; 销售部 stands apart. Everyone reads Chinese unless a test says otherwise.
  const inDept = { wang: ['tech'], zhao: ['content'], li: ['sales'], boss: ['ai'], admin: [] }
  const users = Object.fromEntries(['wang', 'zhao', 'li', 'boss', 'admin', 'new'].map(id => [id, { id, name: { wang: '王小明', zhao: '赵六', li: '李四', boss: '小安', admin: '管理员', new: '新人' }[id], isAdmin: id === 'admin', locale: 'zh-CN' }]))
  const projects = [
    { id: 'p1', name: '北山酒店', client: '北山' }, { id: 'p2', name: '保密项目', client: 'x' }, { id: 'p3', name: '全员项目', client: 'y' },
    { id: 'd1', name: '内容团队', client: '', departmentId: 'content' }, { id: 'ps', name: '赵六的个人空间', client: '个人空间' }, { id: 'gone', name: '已删', client: 'z', deletedAt: new Date() }, { id: 'p4', name: '没人管的', client: '' },
  ]
  const members = { p1: [['zhao', 'owner'], ['wang', 'member']], p2: [['zhao', 'owner']], p3: [['li', 'owner']], d1: [], ps: [['zhao', 'owner']], p4: [] }
  const identity = {
    listMembers: async id => (members[id] ?? []).map(([userId, role]) => ({ projectId: id, userId, role, user: { id: userId, name: users[userId].name } })),
    listUsers: async ({ q }) => Object.values(users).filter(u => u.id === q || u.name.includes(q)),
    getUser: async id => users[id] ?? null,
  }
  const org = { listDepartments: async () => [{ id: 'ai', name: 'AI部门' }, { id: 'tech', name: '技术部', parentId: 'ai' }, { id: 'content', name: '内容团队', parentId: 'ai' }, { id: 'sales', name: '销售部' }], allDepartmentMembers: async () => Object.entries(inDept).flatMap(([userId, list]) => list.map(departmentId => ({ userId, departmentId, role: 'member' }))) }
  const policy = {
    accessible: async user => projects.filter(p => (members[p.id] ?? []).some(([id]) => id === user.id)).map(p => ({ project: p, role: members[p.id].find(([id]) => id === user.id)[1], sources: [{ type: 'direct' }] })),
  }
  const store = createMemoryListingStore(), messageStore = createMemoryMessageStore()
  const messages = createMessages({ store: messageStore, identity, share: async () => ({}), openFile: async () => ({}) })
  identity.setMember = async (projectId, userId, role) => { (members[projectId] ??= []).push([userId, role]) }
  const directory = createProjectDirectory({ store, identity, org, policy, projects: async () => projects, messages,
    createProject: async input => { const p = { id: `new-${projects.length}`, ...input }; projects.push(p); return p } })
  return { directory, users, messages, store, projects }
}
const names = list => list.projects.map(p => p.name)

test('a project is listed to its owner\'s departments by default; nothing personal or deleted is ever listed', async () => {
  const { directory, users } = setup()
  // 赵六 runs 北山酒店 and 保密项目 from 内容团队: the AI 部门 above and the sibling team under it see them, but not the
  // team's own department space, which one enters by joining the team.
  expect(await directory.list(users.wang)).toEqual({ projects: [
    { id: 'p1', name: '北山酒店', client: '北山', owners: ['赵六'], role: 'member', listing: 'department' },
    { id: 'p2', name: '保密项目', client: 'x', owners: ['赵六'], role: null, listing: 'department' },
  ] })
  expect(new Set(names(await directory.list(users.boss)))).toEqual(new Set(['保密项目', '北山酒店']))
  // Another department sees none of them, and someone in no department sees only what the whole company may.
  expect(names(await directory.list(users.li))).toEqual(['全员项目'])
  expect(names(await directory.list(users.new))).toEqual([])
  // An administrator sees every project there is, but still no personal space and nothing deleted.
  expect(new Set(names(await directory.list(users.admin)))).toEqual(new Set(['保密项目', '全员项目', '内容团队', '北山酒店', '没人管的']))
})

test('its owner or an administrator opens a project to the company or takes it off the directory', async () => {
  const { directory, users } = setup()
  await expect(directory.setListing(users.wang, 'p1', '公司', { role: 'member' })).rejects.toMatchObject({ statusCode: 403 })
  await expect(directory.setListing(users.zhao, 'p1', '随便', { role: 'owner' })).rejects.toMatchObject({ statusCode: 400 })
  await expect(directory.setListing(users.zhao, 'ps', '公司', { role: 'owner' })).rejects.toMatchObject({ statusCode: 404 })
  expect(await directory.setListing(users.zhao, 'p1', '公司', { role: 'owner' })).toEqual({ project: '北山酒店', listing: 'company' })
  expect(names(await directory.list(users.li))).toEqual(['全员项目', '北山酒店'])
  expect(names(await directory.list(users.new))).toEqual(['北山酒店'])
  // Off the directory: only the people in it and administrators still see it.
  expect(await directory.setListing(users.admin, 'p2', 'hidden')).toEqual({ project: '保密项目', listing: 'hidden' })
  expect(names(await directory.list(users.wang))).toEqual(['北山酒店'])
  expect(names(await directory.list(users.zhao))).toContain('保密项目')
  expect((await directory.listings()).get('p2')).toBe('hidden')
})

test('asking to join reaches the people who run the project, and only for a project one may know of', async () => {
  const { directory, users, messages } = setup()
  const as = id => ({ kind: 'user', id, name: users[id].name, role: 'member', locale: 'zh-CN' })
  expect(await directory.request(users.wang, '保密项目', ' 要接手这个项目的投放 ')).toEqual({ project: '保密项目', requested: true, to: ['赵六'] })
  const inbox = await messages.inbox(as('zhao'))
  expect(inbox).toHaveLength(1)
  expect(inbox[0].from).toBe('王小明')
  expect(inbox[0].body).toContain('申请加入项目「保密项目」：要接手这个项目的投放')
  // The message tells the owner's agent exactly what granting it takes.
  expect(inbox[0].body).toContain('potluck.py --project "保密项目" add "王小明"')
  // Already in it, not listed to me, nobody to ask: each says so, and nothing is sent.
  expect(await refusal(directory.request(users.wang, '北山酒店'))).toMatchObject({ statusCode: 409, code: 'PROJECT_ALREADY_IN', message: '你已经在「北山酒店」里了（member）' })
  await expect(directory.request(users.li, '保密项目')).rejects.toMatchObject({ statusCode: 404, code: 'PROJECT_ACCESS_NOT_FOUND' })
  // A personal space is never listed, by either language's name for it.
  await expect(directory.request(users.li, '赵六的个人空间')).rejects.toMatchObject({ statusCode: 404 })
  await expect(directory.request(users.zhao, "赵六's personal space")).rejects.toMatchObject({ statusCode: 404, code: 'PROJECT_ACCESS_NOT_FOUND' })
  await expect(directory.request(users.admin, '没人管的')).rejects.toMatchObject({ statusCode: 409, code: 'PROJECT_NO_OWNER' })
  await expect(directory.request(users.wang, '')).rejects.toMatchObject({ statusCode: 400, code: 'PROJECT_ACCESS_TERM_MISSING' })
  expect(await messages.inbox(as('zhao'))).toHaveLength(1)
})

test('the request is kept as an event: said in the asker\'s language, read by each owner in theirs, the command the same', async () => {
  const { directory, users, messages, projects } = setup()
  const english = { ...users.wang, locale: 'en' }
  expect(await directory.request(english, '保密项目', '要接手投放')).toEqual({ project: '保密项目', requested: true, to: ['赵六'] })
  const read = async locale => (await messages.inbox({ kind: 'user', id: 'zhao', name: '赵六', role: 'member', locale }))[0].body
  const inEnglish = await read('en'), inChinese = await read('zh-CN')
  expect(inEnglish).toBe(t('en', 'projects.event.access.requestedBecause', { project: '保密项目', name: '王小明', reason: '要接手投放' }))
  expect(inEnglish).toContain('potluck.py --project "保密项目" add "王小明" (a member by default; add --role viewer for read-only)')
  expect(inChinese).toContain('申请加入项目「保密项目」：要接手投放')
  expect(inChinese).toContain('potluck.py --project "保密项目" add "王小明"（默认成员，要只读加 --role 只读）')
  // Refusals have the same codes, in English words for whoever reads English.
  expect(await refusal(directory.request(english, '北山酒店'), 'en')).toMatchObject({ statusCode: 409, code: 'PROJECT_ALREADY_IN', message: "You're already in “北山酒店” (member)." })
  expect(await refusal(directory.create(english, { name: '北山酒店', client: '北山' }), 'en')).toMatchObject({ statusCode: 409, code: 'PROJECT_EXISTS', message: t('en', 'projects.exists.directory', { name: '北山酒店' }) })
  // Made without a description, a project says who started it, in their language.
  await directory.create(english, { name: 'Spring launch', client: 'Riverside Bakery' })
  await directory.create(users.zhao, { name: '春季上新', client: '河畔面包' })
  expect(projects.filter(p => ['Spring launch', '春季上新'].includes(p.name)).map(p => p.description)).toEqual(['Created by 王小明', '由 赵六 创建'])
  expect(await directory.setListing(english, 'p1', 'company', { role: 'owner' })).toEqual({ project: '北山酒店', listing: 'company' })
  await expect(directory.setListing(english, 'p1', 'everyone', { role: 'owner' })).rejects.toMatchObject({ statusCode: 400, code: 'PROJECT_LISTING_INVALID', message: 'The listing must be department (the default), company or hidden.' })
})

test('anyone signed in starts a project and runs it; a second one under the same name is refused', async () => {
  const { directory, users } = setup()
  expect(await directory.create(users.wang, { name: '新项目', client: '某客户' })).toEqual({ project: { id: expect.any(String), name: '新项目', client: '某客户', industry: '' } })
  // The one who started it runs it, so it is listed to their department and can be asked to join.
  expect((await directory.list(users.wang)).projects.find(p => p.name === '新项目')).toMatchObject({ owners: ['王小明'], listing: 'department' })
  expect(names(await directory.list(users.zhao))).toContain('新项目')
  expect(names(await directory.list(users.li))).not.toContain('新项目')
  // An administrator who starts one runs it too, unlike a project created from the admin pages with nobody named.
  await directory.create(users.admin, { name: '管理员建的', client: 'x' })
  expect((await directory.list(users.admin)).projects.find(p => p.name === '管理员建的').owners).toEqual(['管理员'])
  await expect(directory.create(users.zhao, { name: ' 新项目 ', client: '别的' })).rejects.toMatchObject({ statusCode: 409 })
  await expect(directory.create(users.zhao, { name: '没客户' })).rejects.toMatchObject({ statusCode: 400 })
  await expect(directory.create(users.zhao, { name: 'x', client: '个人空间' })).rejects.toMatchObject({ statusCode: 400 })
  await expect(directory.create(users.zhao, { name: '替人建', client: 'c', ownerId: 'li' })).rejects.toMatchObject({ statusCode: 403 })
  await expect(directory.create(users.admin, { name: '替人建', client: 'c', ownerId: 'ghost' })).rejects.toMatchObject({ statusCode: 404 })
  expect((await directory.create(users.admin, { name: '替人建', client: 'c', ownerId: 'li' })).project.name).toBe('替人建')
  expect((await directory.list(users.li)).projects.find(p => p.name === '替人建')).toMatchObject({ role: 'owner', owners: ['李四'] })
})
