// @vitest-environment node
import { readPanelHtml } from '../server/panel-page.mjs'
import { openPanelDom, runPanelScript } from './test/panel-dom.mjs'
import { expect, test, vi } from 'vitest'
import { JSDOM } from 'jsdom'
import express from 'express'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createProjectContext } from '../server/context-api.mjs'
import { createMemoryPanelStore, NOTICE_LINK_TTL_MS, registerPanelRoutes, SESSION_TTL_MS, TICKET_TTL_MS } from '../server/panel.mjs'
import { HTML_PREVIEW_CSP, MAX_HTML_PREVIEW } from '../server/html-preview.mjs'
import { parseInlineButtons } from '../server/rich-message.mjs'
import { createDiagnostics, createMemoryDiagnosticStore, createRecentEvents } from '../server/diagnostics.mjs'
import { createMessages, createMemoryMessageStore } from '../server/messages.mjs'
import { createAgentProfiles, createMemoryAgentProfileStore, shouldShowOnboarding } from '../server/agent-profiles.mjs'
import { createMemoryIdentityStore } from '../server/identity-store.mjs'
import { createMemoryOrgStore } from '../server/org-store.mjs'
import { registerIdentityRoutes } from '../server/identity-routes.mjs'
import { renderHomePage } from '../server/home-page.mjs'
import { createAccessPolicy } from '../server/access-policy.mjs'
import { PYTHON_UPLOAD_TIMEOUT_MS } from './test/python-timeouts.mjs'
import { openPanelFixture, PANEL } from './panel-open-fixture.mjs'
import { UNWANTED_WORDS, unwantedWordsOr } from './test/unwanted-words.mjs'
import { pageI18n, panelTemplate } from './test/i18n.mjs'

async function setup(t, options = {}) {
  let clock = 1_000_000
  const users = new Map([['li', { id: 'li', name: '李四' }], ['zhao', { id: 'zhao', name: '赵六' }], ['wang', { id: 'wang', name: '王五' }], ['off', { id: 'off', name: '停用', disabled: true }]])
  const tokens = new Map([['zyp_li', 'li'], ['zyp_zhao', 'zhao'], ['zyp_off', 'off']])
  const createdTokenRows = []
  const identity = {
    findToken: async token => tokens.has(token) ? { user: users.get(tokens.get(token)), tokenId: `id-${tokens.get(token)}` } : null,
    tokenActive: async (id, tokenId) => tokenId === `id-${id}` && [...tokens.values()].includes(id),
    getUser: async id => users.get(id) ?? null,
    listUsers: async ({ q }) => [...users.values()].filter(u => u.name.includes(q) || u.id.includes(q)),
    // 赵六 signed an older Skill in long ago: a personal token on file, and no "seen" note, which only newer Skills send.
    listTokens: async id => id === 'zhao' ? [{ id: 'token-old-skill', label: '旧版 Skill' }] : [],
  }
  const projects = { p1: { id: 'p1', name: '北山酒店', client: '北山' }, ps: { id: 'ps', name: '李四的个人空间', client: '个人空间' }, pz: { id: 'pz', name: '赵六的个人空间', client: '个人空间' }, slow: { id: 'slow', name: '读不到的项目', client: 'x' } }
  const reach = { li: [['p1', 'member', 'direct'], ['ps', 'owner', 'direct'], ['slow', 'viewer', 'direct']], zhao: [['p1', 'owner', 'direct'], ['pz', 'owner', 'direct'], ['ps', 'owner', 'admin']] }
  const policy = { accessible: async user => (reach[user.id] ?? []).map(([id, role, type]) => ({ project: projects[id], role, sources: [{ type }] })) }
  const notes = {
    p1: [{ uri: 'viking://p1/沉淀/2026-11-12_日报', title: '日报', date: '2026-11-12', directory: '', kind: '原料', author: '李四', by: 'li', fileId: 'f'.repeat(32) }, { uri: 'viking://p1/沉淀/2026-11-10_达人名单', title: '达人名单', date: '2026-11-10', directory: '', kind: '', author: '赵六', by: 'zhao' }],
    ps: [{ uri: 'viking://ps/沉淀/2026-11-13_偏好', title: '偏好', date: '2026-11-13', directory: '偏好', kind: '偏好', author: '李四', by: 'li' }],
    pz: [],
  }
  const seen = [], kept = new Map()
  const context = options.context ?? {
    myNotes: async scope => {
      if (scope.project.id === 'slow') throw new Error('ov down')
      const me = scope.principal, all = me.role === 'owner'
      return { entries: notes[scope.project.id].map(({ by, ...e }) => ({ ...e, mine: by === me.id })).filter(e => all || e.mine), truncated: false, all }
    },
    noteContent: async (scope, uri) => { seen.push(['read', scope.project.id, scope.principal.id, uri]); return { uri, title: '日报', content: '正文', tags: ['kind=原料'], ...(uri.includes('/沉淀/') ? { editable: true, rev: 'd661c3d96d53ebc0', editBlocked: '' } : {}) } },
    updateNote: async (scope, uri, input) => { if (input.rev !== 'd661c3d96d53ebc0') throw Object.assign(new Error('内容已变化'), { statusCode: 409, code: 'NOTE_CHANGED' }); return { uri: `${uri}-new`, title: input.title ?? '日报', content: input.content, editable: true, rev: 'rev2', editBlocked: '' } },
    removeOwnNote: async (scope, uri) => { seen.push(['delete', scope.project.id, scope.principal.id, uri]); return { uri, deleted: true } },
    setNoteKind: async (scope, uri, kind) => { seen.push(['classify', scope.project.id, uri, kind]); return { uri, kind } },
    file: async (scope, id) => { seen.push(['file', scope.project.id, id]); return { name: '日报.xlsx', mime: 'application/octet-stream', size: 3, buffer: Buffer.from('abc') } },
    read: async (scope, { uri }) => { seen.push(['attachment', scope.project.id, uri]); return { uri, content: uri.includes('/沉淀/') ? '正文' : '附件正文' } },
    keepFile: async (scope, upload) => {
      const data = await readFile(upload.path), fileId = String(kept.size + 1).padStart(32, 'a')
      kept.set(fileId, { projectId: scope.project.id, name: upload.name, data, owner: scope.principal.id })
      return { fileId, fileName: upload.name, fileSize: data.length }
    },
    search: async (scope, asked) => {
      seen.push(['search', scope.project.id, scope.principal.id, asked])
      return { root: `viking://${scope.project.id}`, resources: [{ uri: `viking://${scope.project.id}/沉淀/2026-11-17_投放复盘`, origin: '本项目', score: 0.8, abstract: '长'.repeat(400), provenance: { by: 'x' } }], warnings: ['公司通用检索暂不可用'], suggestedTools: [{ name: 'x' }] }
    },
    browse: async (scope, { uri }) => { seen.push(['browse', scope.project.id, scope.principal.id, uri ?? null]); return { uri: uri ?? `viking://${scope.project.id}`, abstract: '目录摘要', entries: [{ uri: `viking://${scope.project.id}/沉淀`, isDir: true, abstract: '' }, { uri: `viking://${scope.project.id}/知识库`, isDir: true, abstract: '知识库摘要' }] } },
  }
  const org = { listDepartments: async () => [{ id: 'd1', name: '内容团队', parentId: null }], allDepartmentMembers: async () => [{ departmentId: 'd1', userId: 'zhao', role: 'owner' }] }
  // Who a message to a department reaches: everyone there, the sender and a switched-off account among them.
  const sendOrg = { ...org, allDepartmentMembers: async () => ['zhao', 'wang', 'li', 'off'].map(userId => ({ departmentId: 'd1', userId, role: 'member' })) }
  const messages = createMessages({ store: createMemoryMessageStore(), identity, org: sendOrg, share: async (scope, uri) => ({ uri, title: '日报', project: scope.project.name, fileId: 'f'.repeat(32), fileName: '日报.xlsx', fileSize: 3 }),
    openFile: async id => kept.has(id) ? { name: kept.get(id).name, mime: 'text/plain', size: kept.get(id).data.length, buffer: kept.get(id).data } : { name: '日报.xlsx', mime: 'application/octet-stream', size: 3, buffer: Buffer.from('abc') },
    keptFile: async (scope, id) => { const file = kept.get(id); if (!file || file.projectId !== scope.project.id) throw Object.assign(new Error('附件不存在，请重新上传'), { statusCode: 404 }); return { fileId: id, fileName: file.name, fileSize: file.data.length } } })
  const store = createMemoryPanelStore({ now: () => clock })
  const app = express()
  const agents = createAgentProfiles({ store: createMemoryAgentProfileStore(), identity: { ...identity, listUsers: async () => [...users.values()] }, org, agents: ['claude', 'codex', 'dsh', 'antigravity'] })
  // Logs handed in from the panel: 赵六 is the administrator who is told and who may read them.
  const events = createRecentEvents()
  const diagnostics = createDiagnostics({ store: createMemoryDiagnosticStore(), events, messages, build: 'test', now: () => new Date(clock), log: () => {},
    identity: { ...identity, getUser: async id => id === 'zhao' ? { ...users.get('zhao'), isAdmin: true } : users.get(id) ?? null, listAdmins: async () => [{ ...users.get('zhao'), isAdmin: true }] } })
  const identityRoutes = {
    projects: async user => user.id === 'zhao'
      ? [{ id: 'p1', name: '北山酒店', client: '北山', role: 'owner' }]
      : [{ id: 'p1', name: '北山酒店', client: '北山', role: 'member' }],
    createProject: async (user, body) => ({ project: { id: `new-${user.id}`, name: body.name, client: body.client, industry: body.industry || '' } }),
    projectMembers: async (user, id) => {
      if (user.id !== 'zhao' || id !== 'p1') throw Object.assign(new Error('只有项目负责人能管理成员'), { statusCode: 403 })
      return { project: { id: 'p1', name: '北山酒店', client: '北山' }, members: [{ userId: 'zhao', name: '赵六', role: 'owner' }, { userId: 'li', name: '李四', role: 'member' }], invites: [{ id: 'invite-1', role: 'member', expiresAt: '2026-11-29T00:00:00.000Z', maxUses: null, usedCount: 0, createdBy: 'user:zhao', createdAt: '2026-11-22T10:20:00.000Z' }] }
    },
    setMember: async (user, id, userId, body) => {
      if (user.id !== 'zhao' || id !== 'p1') throw Object.assign(new Error('只有项目负责人能管理成员'), { statusCode: 403 })
      if (userId === 'zhao' && body.role !== 'owner') throw Object.assign(new Error('项目至少要保留一位负责人，请先把别人设为负责人'), { statusCode: 409 })
      return { member: { projectId: id, userId, role: body.role } }
    },
    removeMember: async (user, id, userId) => {
      if (user.id !== 'zhao' || id !== 'p1') throw Object.assign(new Error('只有项目负责人能管理成员'), { statusCode: 403 })
      if (userId === 'zhao') throw Object.assign(new Error('项目至少要保留一位负责人，请先把别人设为负责人'), { statusCode: 409 })
      return { removed: true, projectId: id, userId }
    },
    createInvite: async (user, req, id, body) => {
      if (user.id !== 'zhao' || id !== 'p1') throw Object.assign(new Error('只有项目负责人能管理成员'), { statusCode: 403 })
      return { id: 'invite-1', projectName: '北山酒店', role: body.role, token: 'zyi_once', url: 'https://dazi.example/auth/login?invite=zyi_once' }
    },
    revokeInvite: async (user, id, inviteId) => {
      if (user.id !== 'zhao' || id !== 'p1') throw Object.assign(new Error('只有项目负责人能管理成员'), { statusCode: 403 })
      return { revoked: true, inviteId }
    },
    users: async user => user.id === 'zhao' ? { users: [{ id: 'wang', name: '王五' }] } : (() => { throw Object.assign(new Error('只有项目负责人能查找同事'), { statusCode: 403 }) })(),
    tokens: async user => [{ id: `token-${user.id}`, label: '自己的令牌', createdAt: new Date(clock).toISOString() }, ...createdTokenRows.filter(row => row.userId === user.id)],
    createToken: async (user, label) => { const row = { id: `token-${user.id}-new`, userId: user.id, label: label || '新令牌', token: 'secret-once' }; createdTokenRows.push(row); return row },
    revokeToken: async (user, id) => {
      if (!id.startsWith(`token-${user.id}`)) throw Object.assign(new Error('只能吊销自己的令牌'), { statusCode: 403 })
      return { id, revoked: true }
    },
  }
  const panel = registerPanelRoutes(app, { agents, store, identity, identityRoutes, policy, context, messages, diagnostics, events, publicBase: () => 'https://dazi.example/api/ov-platform', scopeFor: async (project, principal) => ({ project, principal, config: {} }),
    locate: async uri => Object.values(projects).find(p => uri.startsWith(`viking://${p.id}/`)) ?? null, uploadDir: join(tmpdir(), `panel-test-${process.pid}`), log: () => {}, changesWaitMs: 800, changesStepMs: 40, ...options })
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve))
  t.onTestFinished(() => server.close())
  // A page that reads Chinese unless a test says otherwise: the words these tests check are the Chinese ones (docs/i18n.md).
  const call = async (method, path, { token, body, language = 'zh-CN' } = {}) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api/kb-projects/panel/skill-api${path}`, { method, headers: { 'Accept-Language': language, ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined })
    const text = await r.text()
    let data; try { data = JSON.parse(text) } catch { data = text }
    return { status: r.status, data, headers: r.headers }
  }
  // The pages, asked for by a browser that reads Chinese unless a test says otherwise: what these tests check is the
  // page in that language (docs/i18n.md).
  const root = async (path, { language = 'zh-CN' } = {}) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers: { 'Accept-Language': language } })
    return { status: r.status, data: await r.text(), headers: r.headers }
  }
  const signIn = async personal => {
    const ticket = (await call('POST', '/ticket', { token: personal })).data.url.split('#t=')[1]
    return (await call('POST', '/session', { body: { ticket } })).data.token
  }
  const upload = async (token, name, data) => {
    const form = new FormData()
    form.append('meta', JSON.stringify({ fileName: name }))
    form.append('file', new Blob([data]), 'x')
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api/kb-projects/panel/skill-api/api/messages/files`, { method: 'POST', headers: token ? { Authorization: `Bearer ${token}` } : {}, body: form })
    return { status: r.status, data: await r.json() }
  }
  return { call, root, signIn, upload, seen, kept, messages, projects, panel, agents, events, diagnostics, advance: ms => { clock += ms } }
}

async function setupRealIdentity(t) {
  const identity = createMemoryIdentityStore(), org = createMemoryOrgStore(), app = express()
  const users = [
    { id: 'owner', name: '负责人' }, { id: 'member', name: '普通成员' }, { id: 'other', name: '另一个负责人' },
    { id: 'personal-only', name: '只有个人空间' },
  ]
  for (const user of users) await identity.upsertUser(user)
  const projects = [
    { id: 'shared', name: '共享项目', client: '客户 A' },
    { id: 'other-project', name: '另一个项目', client: '客户 B' },
    { id: 'personal', name: '负责人的个人空间', client: '个人空间' },
    { id: 'personal-only-space', name: '只有个人空间的空间', client: '个人空间' },
  ]
  await identity.setMember('shared', 'owner', 'owner', 'test')
  await identity.setMember('shared', 'member', 'member', 'test')
  await identity.setMember('personal', 'member', 'member', 'legacy-data')
  await identity.setMember('other-project', 'other', 'owner', 'test')
  await identity.setMember('personal', 'owner', 'owner', 'test')
  await identity.setMember('personal-only-space', 'personal-only', 'owner', 'test')
  const policy = createAccessPolicy({ identity, org, projects: async () => projects })
  const identityRoutes = registerIdentityRoutes(app, {
    store: identity, org, policy, projects: async () => projects, publicBase: () => 'https://dazi.example/api/ov-platform',
  })
  const panel = registerPanelRoutes(app, {
    store: createMemoryPanelStore(), identity, identityRoutes, policy, context: {}, messages: {}, groups: null, goals: null,
    agents: createAgentProfiles({ store: createMemoryAgentProfileStore(), identity, org }),
    publicBase: () => 'https://dazi.example/api/ov-platform', scopeFor: async (project, principal) => ({ project, principal }), log: () => {},
  })
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve)); t.onTestFinished(() => server.close())
  const base = `http://127.0.0.1:${server.address().port}`
  const tokens = new Map()
  for (const user of users) tokens.set(user.id, (await identity.createToken(user.id, `${user.name}令牌`)).token)
  const call = async (method, path, { token, body } = {}) => {
    const response = await fetch(base + `/api/kb-projects/panel/skill-api${path}`, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined })
    const data = await response.json().catch(() => ({})); return { status: response.status, data }
  }
  const signIn = async userId => {
    const issued = await call('POST', '/ticket', { token: tokens.get(userId) })
    const ticket = issued.data.url.split('#t=')[1]
    return (await call('POST', '/session', { body: { ticket } })).data.token
  }
  return { identity, projects, tokens, call, signIn, panel, base }
}

test('votes and messages retain the authentication source across the panel ticket exchange', async t => {
  const f = await openPanelFixture({ people: { lee: { id: 'li', name: 'Lee' }, sam: { id: 'sam', name: 'Sam' } }, decisionsEnabled: true })
  t.onTestFinished(f.close)
  const cookie = await f.signedIn('lee'), sam = (await f.webSignIn('sam')).session
  const browser = async (path, body) => (await fetch(f.origin + PANEL + '/api/' + path, { method: 'POST',
    headers: { Cookie: cookie, Origin: f.origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json()
  const personal = await f.installSkill('lee')
  const ticket = (await f.call(personal, 'POST', '../ticket', {})).data.url.split('#t=')[1]
  const session = (await f.call(null, 'POST', '../session', { ticket })).data.token
  const poll = await f.call(sam, 'POST', 'decisions', { question: 'Which?', options: ['A', 'B'], to: 'Lee' })
  const vote = `decisions/${poll.data.decision.id}/vote`
  expect((await f.call(session, 'POST', vote, { choices: [1] })).data.mine).toMatchObject({ by: 'agent', agent: 'Agent' })
  expect((await browser(vote, { choices: [2], fromAgent: 'codex' })).mine).toMatchObject({ by: 'human', agent: null })
  const dm = { to: 'Sam', body: 'Hello' }
  expect((await f.call(session, 'POST', 'messages', dm)).data).toMatchObject({ body: 'Hello', fromAgent: 'Agent' })
  const human = await browser('messages', dm)
  expect(human.body).toBe('Hello')
  expect(human).not.toHaveProperty('fromAgent')
  const group = await browser('groups', { name: 'Chat', memberIds: ['sam'] })
  const path = `groups/${group.group.id}/messages`
  expect((await f.call(session, 'POST', path, { body: 'Hello', requestId: 'agent-post' })).data.message.fromAgent).toBe('Agent')
  const reply = await browser(path, { body: 'Hi', requestId: 'human-post', fromAgent: 'codex' })
  expect(reply.message.body).toBe('Hi')
  expect(reply.message).not.toHaveProperty('fromAgent')
})

// Pause immediately before the credential write so it happens after both promotion sweeps.
function pauseIssue(store, method) {
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const write = store[method].bind(store), capture = {}
  vi.spyOn(store, method).mockImplementationOnce(async (...args) => {
    capture.args = args
    entered.resolve()
    await release.promise
    capture.result = await write(...args)
    return capture.result
  })
  return { entered: entered.promise, resume: release.resolve, capture }
}

async function promoteDuring(f, pause, pending) {
  try {
    await pause.entered
    await f.accounts.promoteToAdmin('li', 'replacement', id => f.sessions.endAll(id))
  } finally { pause.resume() }
  expect(await pending).toMatchObject({ status: 401, data: { code: 'SIGN_IN_NEEDED' } })
}

for (const kind of ['browser token', 'device token', 'device approval', 'client code', 'browser ticket', 'device ticket', 'client ticket', 'panel session']) {
  test(`promotion invalidates an in-flight ${kind}`, async t => {
    const f = await openPanelFixture({ people: { lee: { id: 'li', name: 'Lee' } } })
    t.onTestFinished(f.close)
    await f.signedIn('lee')
    const post = (path, body = {}) => f.auth('lee', 'POST', path, body)
    const state = 'a'.repeat(32)
    if (kind === 'device approval') {
      const device = (await post('device')).data
      const pause = pauseIssue(f.identity, 'approveDevice')
      await promoteDuring(f, pause, post('device/approve', { userCode: device.userCode }))
      expect((await post('device/token', { deviceCode: device.deviceCode })).data).not.toHaveProperty('token')
      expect(await f.identity.describeDevice(device.userCode)).toBeNull()
    } else if (kind === 'client code') {
      const pause = pauseIssue(f.identity, 'createClientLogin')
      await promoteDuring(f, pause, post('client-login', { state, port: 12345 }))
      expect(await f.identity.redeemClientLogin(pause.capture.result.code, state)).toBeNull()
    } else if (kind === 'browser token' || kind === 'device token') {
      let issue = () => post('tokens')
      if (kind === 'device token') {
        const device = (await post('device')).data
        await post('device/approve', { userCode: device.userCode })
        issue = () => post('device/token', { deviceCode: device.deviceCode })
      }
      const pause = pauseIssue(f.identity, 'createToken')
      await promoteDuring(f, pause, issue())
      expect(await f.identity.findToken(pause.capture.result.token)).toBeNull()
    } else {
      let issue = () => post('panel-ticket')
      if (kind === 'panel session') {
        const ticket = (await post('panel-ticket')).data.url.split('#t=')[1]
        issue = () => f.call(null, 'POST', '../session', { ticket })
      } else if (kind === 'client ticket') {
        const { code } = (await post('client-login', { state, port: 12345 })).data
        issue = () => post('client-login/token', { code, state })
      } else if (kind === 'device ticket') {
        const device = (await post('device', { kind: 'client' })).data
        await post('device/approve', { userCode: device.userCode })
        issue = () => post('device/token', { deviceCode: device.deviceCode })
      }
      const pause = pauseIssue(f.panelStore, 'put')
      await promoteDuring(f, pause, issue())
      const [key, rowKind] = pause.capture.args
      expect(await f.panelStore.find(key, rowKind)).toBeNull()
    }
  })
}

test('stopping duty records the credential source and only an agent stop notifies the owner', async t => {
  const notified = []
  const f = await openPanelFixture({ people: { lee: { id: 'li', name: 'Lee' } },
    duty: () => ({ notifier: { stopped: async row => { notified.push(row.id); return { ok: true } } } }) })
  t.onTestFinished(f.close)
  const personal = await f.installSkill('lee')
  const ticket = (await f.call(personal, 'POST', '../ticket', {})).data.url.split('#t=')[1]
  const agent = (await f.call(null, 'POST', '../session', { ticket })).data.token
  const me = { kind: 'user', id: 'li', name: 'Lee' }
  const start = requestId => f.duty.start(me, { agent: 'claude', session: 's1', requestId })
  const first = await start('one')
  expect((await f.call(agent, 'POST', 'duty/stop', {})).data.duty.endReason).toBe('agent')
  await start('two')
  const browser = await fetch(f.origin + PANEL + '/api/duty/stop', { method: 'POST', headers: { Cookie: await f.signedIn('lee'), Origin: f.origin } })
  expect((await browser.json()).duty.endReason).toBe('owner')
  expect(notified).toEqual([first.duty.id])
})

test('unproven credentials issued before source token IDs were recorded require a fresh link', async t => {
  const store = createMemoryPanelStore()
  const { call } = await setup(t, { store })
  const digest = value => createHash('sha256').update(value).digest('hex')
  await store.put(digest('legacy-ticket'), 'ticket', 'li', TICKET_TTL_MS)
  await store.put(digest('zps_legacy'), 'session', 'li', SESSION_TTL_MS)
  await store.put(digest('zps_person'), 'psession', 'li', SESSION_TTL_MS)
  expect(await call('POST', '/session', { body: { ticket: 'legacy-ticket' } })).toMatchObject({ status: 401, data: { code: 'PANEL_LINK_USED' } })
  expect(await call('GET', '/api/me', { token: 'zps_legacy' })).toMatchObject({ status: 401, data: { code: 'PANEL_SESSION_EXPIRED' } })
  expect((await call('GET', '/api/me', { token: 'zps_person' })).status).toBe(200)
})

test('revocation ends the derived session and both kinds of unredeemed personal-token link', async t => {
  const { identity, tokens, panel, call, signIn } = await setupRealIdentity(t)
  const token = tokens.get('owner'), session = await signIn('owner')
  const other = await identity.createToken('owner', 'second')
  const issue = async token => (await call('POST', '/ticket', { token })).data.url.split('#t=')[1]
  const redeem = ticket => call('POST', '/session', { body: { ticket } })
  const otherSession = (await redeem(await issue(other.token))).data.token
  const ticket = await issue(token)
  const notice = (await panel.noticeLink({ headers: { authorization: `Bearer ${token}` } }, 'owner')).split('#t=')[1]
  expect((await call('GET', '/api/me', { token: session })).status).toBe(200)
  await identity.revokeToken('owner', (await identity.findToken(token)).tokenId)
  expect(await call('GET', '/api/me', { token: session })).toMatchObject({ status: 401, data: { code: 'PANEL_SESSION_EXPIRED' } })
  for (const link of [ticket, notice]) expect(await redeem(link)).toMatchObject({ status: 401, data: { code: 'PANEL_LINK_USED' } })
  expect((await call('GET', '/api/me', { token: otherSession })).status).toBe(200)
})

test('a personal token buys a link that works once, for two minutes, and opens a session for a month', async t => {
  const { call, advance } = await setup(t)
  expect((await call('POST', '/ticket')).status).toBe(401)
  expect((await call('POST', '/ticket', { token: 'zyp_nope' })).status).toBe(401)
  expect((await call('POST', '/ticket', { token: 'zyp_off' })).status).toBe(403)
  const issued = (await call('POST', '/ticket', { token: 'zyp_li' })).data
  expect(issued.expiresIn).toBe(TICKET_TTL_MS / 1000)
  // The ticket rides in the fragment, which browsers never send to a server or write to its logs.
  // It lives in the Skill namespace, which the gateway passes through without a rule of its own.
  expect(issued.url).toMatch(/^https:\/\/dazi\.example\/api\/ov-platform\/kb-projects\/panel\/skill-api\/app#t=[\w-]{40,}$/)
  const ticket = issued.url.split('#t=')[1]
  const session = await call('POST', '/session', { body: { ticket } })
  expect(SESSION_TTL_MS).toBe(30 * 24 * 60 * 60_000)
  expect(session.data).toMatchObject({ user: { name: '李四' }, expiresIn: SESSION_TTL_MS / 1000 })
  expect(session.data.token).toMatch(/^zps_/)
  expect((await call('POST', '/session', { body: { ticket } })).status).toBe(401)
  expect((await call('POST', '/session', { body: {} })).status).toBe(401)
  // Too late is as good as never.
  const late = (await call('POST', '/ticket', { token: 'zyp_li' })).data.url.split('#t=')[1]
  advance(TICKET_TTL_MS + 1)
  expect((await call('POST', '/session', { body: { ticket: late } })).status).toBe(401)

  expect((await call('GET', '/api/me', { token: session.data.token })).data.user).toEqual({ id: 'li', name: '李四', isAdmin: false })
  // Neither the personal token nor a ticket is a session, and a session ends when the month does or when the person leaves.
  expect((await call('GET', '/api/me', { token: 'zyp_li' })).status).toBe(401)
  expect((await call('GET', '/api/me', { token: ticket })).status).toBe(401)
  expect((await call('GET', '/api/me')).status).toBe(401)
  advance(SESSION_TTL_MS - TICKET_TTL_MS - 10)
  expect((await call('GET', '/api/me', { token: session.data.token })).status).toBe(200)
  advance(20)
  expect((await call('GET', '/api/me', { token: session.data.token })).status).toBe(401)
  const again = (await call('POST', '/session', { body: { ticket: (await call('POST', '/ticket', { token: 'zyp_li' })).data.url.split('#t=')[1] } })).data.token
  await call('POST', '/api/logout', { token: again })
  expect((await call('GET', '/api/me', { token: again })).status).toBe(401)
})

test('panel logout only ends this browser session, never the unified login or the AI assistant token', async t => {
  const { call } = await setup(t)
  const open = async () => (await call('POST', '/session', { body: { ticket: (await call('POST', '/ticket', { token: 'zyp_li' })).data.url.split('#t=')[1] } })).data.token
  const here = await open(), elsewhere = await open()
  expect((await call('POST', '/api/logout', { token: here })).status).toBe(200)
  expect((await call('GET', '/api/me', { token: here })).status).toBe(401)
  expect((await call('GET', '/api/me', { token: elsewhere })).status).toBe(200)
  expect((await call('POST', '/ticket', { token: 'zyp_li' })).status).toBe(200)
  // The page has no unified-login SDK, so its logout cannot sign the browser out of other systems.
  const page = (await call('GET', '/app')).data
  expect(page).not.toMatch(/UnifiedAuth|unified-auth/)
  expect(page).toMatch(/\$\('logout'\)\.addEventListener\('click', async \(\) => \{ try \{ await api\('logout', \{ method: 'POST' \}\) \}/)
})

test('the page is the same for everyone, carries no secret and may not be framed or load anything foreign', async t => {
  const { call } = await setup(t)
  const page = await call('GET', '/app')
  expect(page.status).toBe(200)
  expect(page.headers.get('content-type')).toContain('text/html')
  expect(page.headers.get('x-frame-options')).toBe('DENY')
  expect(page.headers.get('cache-control')).toBe('no-store')
  const csp = page.headers.get('content-security-policy')
  expect(csp).toContain("default-src 'none'"); expect(csp).toContain("connect-src 'self'"); expect(csp).not.toContain('unsafe-inline')
  const nonce = /script-src 'nonce-([^']+)'/.exec(csp)[1]
  expect(page.data).toContain(`<script nonce="${nonce}">`); expect(page.data).not.toContain('__NONCE__')
  // The tab carries the 搭子 mark, drawn and as a picture; the page's own policy lets both through.
  expect(page.data).toContain('<link rel="icon" type="image/svg+xml"'); expect(page.data).toContain('<link rel="icon" type="image/png"'); expect(page.data).not.toContain('__TAB_ICONS__'); expect(csp).toContain("img-src 'self' data:")
  expect(page.data).toContain('搭子'); expect(page.data).not.toMatch(/zyp_|zps_[\w-]{10}/)
  expect(page.data).toContain("auth/login?panel=1"); expect(page.data).not.toContain('请从本机运行 dazi.py panel 打开面板')
  expect(page.data).toContain('个人空间，只有你自己')
  // An invitation's use is said as 已用 N 次, counted from usedCount so it is never "null": the words come with the page
  // (both languages' dictionaries are in it), the count from its code.
  expect(page.data).toContain('"panel.c.members.used.other":"已用 {count} 次"')
  expect(page.data).toContain('const used = item.usedCount ?? 0')
  // Nothing is written with innerHTML: what colleagues type is shown as text.
  expect(page.data).not.toContain('innerHTML')
})

test('short home and app addresses serve the public home and the same panel', async t => {
  const { root } = await setup(t)
  const home = await root('/')
  expect(home.status).toBe(200)
  expect(home.headers.get('cache-control')).toBe('no-store')
  expect(home.headers.get('content-security-policy')).toContain("default-src 'none'")
  expect(home.data).toContain('项目资料、同事的话、派出去的活，你的 AI 助手都接得住')
  expect(home.data).toContain('复制安装指令')
  expect(home.data).not.toMatch(/\sstyle=/)
  const app = await root('/app')
  expect(app.status).toBe(200)
  expect(app.headers.get('x-frame-options')).toBe('DENY')
  expect(app.data).toContain('搭子')
  expect(app.data).toContain('agentJustConnected')
  expect(app.data).toContain('你的 AI 助手连上了')
})

test('the own domain: / is the home page with sign-in on it, /app the panel, and the long panel address still works', async t => {
  const login = { oidc: { label: '用公司账号登录' }, signup: { enabled: false } }
  const { root } = await setup(t, { login })
  const home = await root('/')
  expect(home.status).toBe(200)
  // Signing in is a card on this page (a login form, and the OIDC button where one is configured), not a page of its own.
  expect(home.data).toContain('id="sheet"')
  expect(home.data).toContain('"oidc":{"label":"用公司账号登录"}')
  // Nothing is loaded from any other site: no sign-in SDK, and requests go to this site only.
  expect(home.data).not.toMatch(/<script[^>]* src=/)
  expect(home.headers.get('content-security-policy')).toMatch(/script-src 'nonce-[^']+'(;|$)/)
  expect(home.headers.get('content-security-policy')).toContain("connect-src 'self';")
  expect(home.headers.get('x-frame-options')).toBe('DENY')
  expect(home.data).not.toContain('__LOGIN_CONFIG__'); expect(home.data).not.toContain('__NONCE__'); expect(home.data).not.toContain('__TAB_ICONS__')
  // No internal tool's name, no token anywhere on the page; the install words are built from this page's own download address.
  expect(home.data).not.toMatch(UNWANTED_WORDS)
  expect(home.data).toContain("location.origin + authBase + 'skill?lang=' + encodeURIComponent(I18N.locale)")
  const short = await root('/app'), long = await root('/api/kb-projects/panel/skill-api/app')
  expect(short.status).toBe(200); expect(long.status).toBe(200)
  expect(short.data.replace(/nonce="[^"]*"/g, '')).toBe(long.data.replace(/nonce="[^"]*"/g, ''))
})

test('with a configured public address a ticket opens /app; without one it keeps the long address', async t => {
  const own = await setup(t, { panelAppUrl: () => 'https://dazi.example/app' })
  const url = (await own.call('POST', '/ticket', { token: 'zyp_li' })).data.url
  expect(url).toMatch(/^https:\/\/dazi\.example\/app#t=[\w-]{40,}$/)
  expect((await own.call('POST', '/session', { body: { ticket: url.split('#t=')[1] } })).data.token).toMatch(/^zps_/)
  expect(await own.panel.ticketLink({}, 'li', { relative: true })).toMatch(/^https:\/\/dazi\.example\/app#t=/)
  const main = await setup(t)
  expect((await main.call('POST', '/ticket', { token: 'zyp_li' })).data.url).toMatch(/^https:\/\/dazi\.example\/api\/ov-platform\/kb-projects\/panel\/skill-api\/app#t=/)
})

test('the panel signs in on the home page: / from /app, the old login address from the long one', async t => {
  const { root } = await setup(t)
  const html = (await root('/app')).data
  for (const [url, expected] of [
    ['https://dazi.example/app', '/?panel=1'],
    ['https://workspace.example/api/ov-platform/kb-projects/panel/skill-api/app', '/api/ov-platform/auth/login?panel=1'],
  ]) {
    const dom = new JSDOM(html, { url, runScripts: 'outside-only' })
    t.onTestFinished(() => dom.window.close())
    const script = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]).find(text => text.includes('const signInUrl'))
    const signIn = /const signInUrl = ([^\n]+)\n/.exec(script)[1]
    const base = /const base = ([^\n]+)\n/.exec(script)[1]
    expect(dom.window.eval(`(() => { const base = ${base}; return ${signIn} })()`)).toBe(expected)
  }
})

test('the panel shows no token and no internal tool: no token tab in settings, install words carry the download address', async t => {
  const { root } = await setup(t)
  const html = (await root('/app')).data
  expect(html).not.toMatch(UNWANTED_WORDS)
  expect(html).not.toContain('data-settings-tab="tokens"')
  expect(html).not.toContain("api('settings/tokens'")
  // The words are the home page's own (common.install.prompt.*), in the page's language, and so is the package's.
  expect(html).toContain("const skillUrl = () => `${location.origin}${authPath('skill')}?lang=${encodeURIComponent(I18N.locale)}`")
  expect(html).toContain("`${t('common.install.prompt.download')}${skillUrl()}`")
  expect(html).toContain("`${t('common.install.prompt.home')}${homeUrl()}`")
})

// The words to copy are the home page's, line for line, wherever the panel is opened and in either language: one way
// to install, with the Skill's own first-run check in them, and no package to download and unpack by hand anywhere on the panel.
for (const [where, panelUrl, homeUrl] of [
  ['own domain', 'https://dazi.example/app', 'https://dazi.example/'],
  ['long address under the API base', 'https://workspace.example/api/ov-platform/kb-projects/panel/skill-api/app', 'https://workspace.example/api/ov-platform/auth/login'],
  ['long address', 'https://workspace.example/api/kb-projects/panel/skill-api/app', 'https://workspace.example/api/auth/login'],
]) test(`面板里复制给 AI 助手的安装指令和首页逐字一致，也没有下载按钮（${where}）`, async t => {
  const { root } = await setup(t)
  // The English panel and the English home page say the same English words, with the English package.
  const englishPanel = new JSDOM((await root('/app', { language: 'en-US,en;q=0.9' })).data, { url: panelUrl, runScripts: 'outside-only' })
  t.onTestFinished(() => englishPanel.window.close())
  englishPanel.window.eval(englishPanel.window.document.querySelector('script[nonce]').textContent.replace('  start()\n})()', '  Object.assign(window, { renderOnboarding })\n})()'))
  const englishHomeHtml = await renderHomePage({ nonce: 'fixture-nonce', login: null, locale: 'en' })
  const englishHome = new JSDOM(englishHomeHtml, { url: homeUrl, runScripts: 'outside-only' })
  t.onTestFinished(() => englishHome.window.close())
  Object.assign(englishHome.window, { fetch: async () => { throw new Error('unused') } })
  englishHome.window.eval([...englishHomeHtml.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].map(m => m[1]).find(text => text.includes('function signIn')))
  const englishWords = englishHome.window.document.getElementById('installPrompt').textContent
  expect(englishWords).toContain('Run python scripts/dazi.py start.')
  expect(englishWords.split('\n')[2]).toMatch(/\/auth\/skill\?lang=en$/)
  expect(englishPanel.window.renderOnboarding().querySelector('.prompt-box').textContent).toBe(englishWords)
  const html = (await root('/app')).data
  const panel = new JSDOM(html, { url: panelUrl, runScripts: 'outside-only' })
  t.onTestFinished(() => panel.window.close())
  const script = panel.window.document.querySelector('script[nonce]').textContent
  panel.window.eval(script.replace('  start()\n})()', '  Object.assign(window, { renderOnboarding, renderWelcome })\n})()'))
  const homeHtml = await renderHomePage({ nonce: 'fixture-nonce', login: null, locale: 'zh-CN' })
  const home = new JSDOM(homeHtml, { url: homeUrl, runScripts: 'outside-only' })
  t.onTestFinished(() => home.window.close())
  const unused = async () => { throw new Error('unused') }
  Object.assign(home.window, { fetch: unused })
  home.window.eval([...homeHtml.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].map(m => m[1]).find(text => text.includes('function signIn')))
  const words = home.window.document.getElementById('installPrompt').textContent
  expect(words.split('\n')).toHaveLength(7)
  expect(words).toContain('python scripts/dazi.py start。这是搭子的首次自检')
  for (const card of [panel.window.renderWelcome(), panel.window.renderOnboarding()]) {
    expect(card.querySelector('.prompt-box').textContent).toBe(words)
    expect([...card.querySelectorAll('button')].map(b => b.textContent)).toContain('复制这段话')
    expect(card.querySelector('a[download], a[href$="/skill"]')).toBeNull()
    expect(card.textContent.replace(words, '')).not.toMatch(/下载安装包|安装包|解压|\.zip/)
  }
})

test('first-run onboarding uses the shared 30-day rule and changes after polling sees a client', async t => {
  const now = Date.parse('2026-11-22T00:00:00Z')
  const recent = new Date(now - 29 * 24 * 60 * 60_000), old = new Date(now - 31 * 24 * 60 * 60_000)
  expect(shouldShowOnboarding([], 'u1', ['codex'], now)).toBe(true)
  expect(shouldShowOnboarding([{ userId: 'u1', agent: 'codex', seenAt: recent }], 'u1', ['codex'], now)).toBe(false)
  expect(shouldShowOnboarding([{ userId: 'u1', agent: 'codex', seenAt: old }], 'u1', ['codex'], now)).toBe(true)
  const fixture = await setup(t), session = await fixture.signIn('zyp_li')
  expect((await fixture.call('GET', '/api/me', { token: session })).data.onboarding).toBe(true)
  await fixture.agents.seen('li', 'codex')
  expect((await fixture.call('GET', '/api/me', { token: session })).data.onboarding).toBe(false)
})

test('someone who already signed an AI assistant in is never sent back to the first-run guide', async t => {
  const fixture = await setup(t)
  // No client has been seen for either of them.
  expect((await fixture.agents.mine({ id: 'zhao', name: '赵六' })).clients).toEqual([])
  expect((await fixture.agents.mine({ id: 'li', name: '李四' })).clients).toEqual([])
  // 赵六 holds a personal token from an older Skill: the panel opens on his conversations, not on the guide.
  expect((await fixture.call('GET', '/api/me', { token: await fixture.signIn('zyp_zhao') })).data.onboarding).toBe(false)
  // 李四 never installed anything: still the guide.
  expect((await fixture.call('GET', '/api/me', { token: await fixture.signIn('zyp_li') })).data.onboarding).toBe(true)
})

test('panel settings delegate to the identity authorization and keep project and token data private', async t => {
  const { call, signIn } = await setup(t)
  const li = await signIn('zyp_li'), zhao = await signIn('zyp_zhao')
  expect((await call('GET', '/api/settings/projects', { token: li })).data.projects).toEqual([{ id: 'p1', name: '北山酒店', client: '北山', role: 'member', personal: false }])
  expect((await call('POST', '/api/settings/projects', { token: li, body: { name: '新项目', client: '新客户' } })).status).toBe(201)
  expect((await call('GET', '/api/settings/projects/p1/members', { token: li })).status).toBe(403)
  await call('PUT', '/api/agent', { token: li, body: { avatar: 'designer' } })
  const memberData = (await call('GET', '/api/settings/projects/p1/members', { token: zhao })).data
  const members = memberData.members
  expect(members).toHaveLength(2)
  expect(Object.fromEntries(members.map(member => [member.userId, member.user.avatar]))).toEqual({ zhao: null, li: 'designer' })
  expect(memberData.invites[0]).not.toHaveProperty('token')
  expect(memberData.invites[0]).not.toHaveProperty('url')
  expect((await call('POST', '/api/settings/projects/p1/invites', { token: li, body: { role: 'member', expiresInDays: 7 } })).status).toBe(403)
  const createdInvite = await call('POST', '/api/settings/projects/p1/invites', { token: zhao, body: { role: 'member', expiresInDays: 7 } })
  expect(createdInvite.status).toBe(200)
  expect(createdInvite.data).toMatchObject({ token: 'zyi_once', url: 'https://dazi.example/auth/login?invite=zyi_once' })
  // A panel session cannot list, mint or revoke personal tokens: those routes are gone.
  expect((await call('GET', '/api/settings/tokens', { token: li })).status).toBe(404)
  expect((await call('POST', '/api/settings/tokens', { token: li, body: { label: '新令牌' } })).status).toBe(404)
  expect((await call('DELETE', '/api/settings/tokens/token-li', { token: li })).status).toBe(404)
})

test('成员列表和同事搜索都显示本人保存的头像，无名片时安全显示姓名首字', async t => {
  const { identity, base, call, signIn } = await setupRealIdentity(t)
  const owner = await signIn('owner')
  await identity.updateUser('owner', { name: '有名片同事' })
  await identity.updateUser('member', { name: '<em>同事</em>' })
  await identity.upsertUser({ id: 'emoji', name: '👩‍💻同事' })
  await identity.setMember('shared', 'emoji', 'member', 'owner')
  expect((await call('PUT', '/api/agent', { token: owner, body: { avatar: 'designer' } })).status).toBe(200)

  const url = base + '/api/kb-projects/panel/skill-api/app'
  const dom = new JSDOM(await (await fetch(url, { headers: { 'Accept-Language': 'zh-CN' } })).text(), { url, runScripts: 'outside-only' })
  t.onTestFinished(() => dom.window.close())
  const { window } = dom, { document } = window
  window.fetch = (path, init) => fetch(new URL(path, url), init)
  window.sessionStorage.setItem('dazi-panel-session', owner)
  // Exercise the settings renderer in isolation; the rest of the panel polls unrelated services on startup.
  const script = document.querySelector('script[nonce]').textContent
  runPanelScript(dom, script.replace('  start()\n})()', '  Object.assign(window, { renderProjectMembers, avatar })\n})()'))
  const details = document.createElement('details')
  await window.renderProjectMembers('shared', details)
  function checkRows(rows) {
    const byName = new Map(Array.from(rows, row => [row.querySelector('.settings-member-name').textContent, row.firstElementChild]))
    expect(byName.size).toBe(3)
    expect(byName.get('有名片同事').tagName).toBe('IMG')
    expect(byName.get('有名片同事').src).toContain('/avatars/designer.svg')
    for (const [name, initial] of [['<em>同事</em>', '<'], ['👩‍💻同事', '👩‍💻']]) {
      const node = byName.get(name)
      expect(node.classList.contains('avatar-initial')).toBe(true)
      expect(node.textContent).toBe(initial)
      expect(node.childElementCount).toBe(0)
    }
    expect(details.querySelector('em')).toBeNull()
  }
  checkRows(details.querySelectorAll('.settings-project-body > .settings-member'))
  const search = details.querySelector('input[type=search]')
  search.value = '同事'
  search.nextElementSibling.click()
  const results = search.parentElement.nextElementSibling
  await vi.waitFor(() => expect(results.childElementCount).toBe(3))
  checkRows(results.children)
  // The identity store normally supplies a name. An empty display name still yields a text placeholder.
  expect(window.avatar(null, 26, '').textContent).toBe('?')
})

test('设置里的邀请只列用途和次数，不出链接也不出「null」；引导第一步的提示词带下载地址和首页', async t => {
  const { base, call, signIn } = await setupRealIdentity(t)
  const owner = await signIn('owner')
  const created = await call('POST', '/api/settings/projects/shared/invites', { token: owner, body: { role: 'member', expiresInDays: 7, maxUses: 5 } })
  expect(created.status).toBe(200)
  const url = base + '/app'
  const dom = new JSDOM(await (await fetch(url, { headers: { 'Accept-Language': 'zh-CN' } })).text(), { url, runScripts: 'outside-only' })
  t.onTestFinished(() => dom.window.close())
  const { window } = dom, { document } = window
  window.fetch = (path, init) => fetch(new URL(path, url), init)
  window.sessionStorage.setItem('dazi-panel-session', owner)
  const script = document.querySelector('script[nonce]').textContent
  runPanelScript(dom, script.replace('  start()\n})()', '  Object.assign(window, { renderProjectMembers, renderOnboarding })\n})()'))
  const details = document.createElement('details')
  await window.renderProjectMembers('shared', details)
  const text = details.textContent
  expect(text).toContain('已用 0/5 次')
  expect(text).not.toContain('null')
  expect(text).not.toContain(created.data.token)
  expect(details.querySelector('code')).toBeNull()
  const onboarding = window.renderOnboarding()
  const prompt = onboarding.querySelector('.prompt-box').textContent
  expect(prompt.split('\n')[2].endsWith(`：${base}/api/auth/skill?lang=zh-CN`)).toBe(true)
  expect(prompt.split('\n').at(-1)).toBe(`搭子首页：${base}/`)
  expect(onboarding.querySelector('a[download], a[href$="/skill"]')).toBeNull()
  expect(onboarding.textContent).not.toMatch(UNWANTED_WORDS)
})

test('panel settings expose both permission sides for every project, member, invite, user and token route', async t => {
  const { call, signIn } = await setup(t)
  const li = await signIn('zyp_li'), zhao = await signIn('zyp_zhao')

  expect((await call('GET', '/api/settings/projects')).status).toBe(401)
  expect((await call('GET', '/api/settings/projects', { token: li })).data.projects.map(p => p.id)).not.toContain('pz')
  expect((await call('GET', '/api/settings/projects', { token: zhao })).data.projects.map(p => p.id)).toContain('p1')
  expect((await call('POST', '/api/settings/projects', { token: zhao, body: { name: '另一个项目', client: '另一个客户' } })).status).toBe(201)
  expect((await call('POST', '/api/settings/projects', { token: li, body: { name: '李四的项目', client: '李四的客户' } })).status).toBe(201)

  expect((await call('GET', '/api/settings/projects/p1/members', { token: zhao })).status).toBe(200)
  expect((await call('GET', '/api/settings/projects/p1/members', { token: li })).status).toBe(403)
  expect((await call('PUT', '/api/settings/projects/p1/members/li', { token: zhao, body: { role: 'viewer' } })).status).toBe(200)
  expect((await call('PUT', '/api/settings/projects/p1/members/li', { token: li, body: { role: 'viewer' } })).status).toBe(403)
  expect((await call('PUT', '/api/settings/projects/p1/members/zhao', { token: zhao, body: { role: 'member' } })).status).toBe(409)
  expect((await call('DELETE', '/api/settings/projects/p1/members/li', { token: zhao })).status).toBe(200)
  expect((await call('DELETE', '/api/settings/projects/p1/members/li', { token: li })).status).toBe(403)
  expect((await call('DELETE', '/api/settings/projects/p1/members/zhao', { token: zhao })).status).toBe(409)

  expect((await call('POST', '/api/settings/projects/p1/invites', { token: zhao, body: { role: 'member', expiresInDays: 7 } })).status).toBe(200)
  expect((await call('POST', '/api/settings/projects/p1/invites', { token: li, body: { role: 'member', expiresInDays: 7 } })).status).toBe(403)
  expect((await call('DELETE', '/api/settings/projects/p1/invites/invite-1', { token: zhao })).status).toBe(200)
  expect((await call('DELETE', '/api/settings/projects/p1/invites/invite-1', { token: li })).status).toBe(403)

  expect((await call('GET', '/api/settings/users?q=赵', { token: zhao })).status).toBe(200)
  expect((await call('GET', '/api/settings/users?q=赵', { token: li })).status).toBe(403)
  expect((await call('GET', '/api/settings/users?q=赵')).status).toBe(401)

  for (const [method, path, body] of [['GET', '/api/settings/tokens'], ['POST', '/api/settings/tokens', { label: '服务器上的 Agent' }], ['DELETE', '/api/settings/tokens/token-zhao']]) {
    const answered = await call(method, path, { token: zhao, ...(body ? { body } : {}) })
    expect(answered.status).toBe(404)
    expect(JSON.stringify(answered.data)).not.toMatch(/secret-once|zyu_/)
  }
})

test('panel settings enforce the real identity authorization, including personal spaces, and offer no token route', async t => {
  const { call, signIn, tokens } = await setupRealIdentity(t)
  const owner = await signIn('owner'), member = await signIn('member'), other = await signIn('other'), personalOnly = await signIn('personal-only')
  expect((await call('GET', '/api/settings/projects', { token: member })).data.projects.map(project => project.id)).not.toContain('personal')
  expect((await call('GET', '/api/settings/projects/shared/members', { token: member })).status).toBe(403)
  expect((await call('GET', '/api/settings/projects/other-project/members', { token: member })).status).toBe(403)
  expect((await call('PUT', '/api/settings/projects/shared/members/member', { token: member, body: { role: 'owner' } })).status).toBe(403)
  expect((await call('GET', '/api/settings/projects/shared/members', { token: owner })).status).toBe(200)
  expect((await call('PUT', '/api/settings/projects/shared/members/owner', { token: owner, body: { role: 'member' } })).status).toBe(409)
  expect((await call('DELETE', '/api/settings/projects/shared/members/owner', { token: owner })).status).toBe(409)
  for (const action of [
    ['GET', '/api/settings/projects/personal/members'],
    ['PUT', '/api/settings/projects/personal/members/member', { role: 'member' }],
    ['POST', '/api/settings/projects/personal/invites', { role: 'member', expiresInDays: 7 }],
  ]) expect((await call(action[0], action[1], { token: owner, ...(action[2] ? { body: action[2] } : {}) })).status).toBe(403)
  expect((await call('GET', '/api/settings/users?q=负责人', { token: personalOnly })).status).toBe(403)
  expect((await call('POST', '/api/settings/projects/other-project/invites', { token: other, body: { role: 'member', expiresInDays: 7 } })).status).toBe(200)
  expect((await call('GET', '/api/settings/tokens', { token: owner })).status).toBe(404)
  expect(tokens.get('owner')).toMatch(/^zyu_/)
})

test('settings renders the real project response without changing the panel project state', async t => {
  const { call, signIn } = await setupRealIdentity(t)
  const owner = await signIn('owner')
  const settings = await call('GET', '/api/settings/projects', { token: owner })
  expect(settings.status).toBe(200)
  const personal = settings.data.projects.find(project => project.id === 'personal')
  expect(personal).toMatchObject({ personal: true, personalSpace: true, role: 'owner' })
  expect((await call('GET', '/api/settings/projects/personal/members', { token: owner })).status).toBe(403)

  const page = (await readPanelHtml()).replaceAll('\r\n', '\n')
  const normalizeFrom = page.indexOf('  function normalizeSettingsProjects(')
  const normalizeTo = page.indexOf('\n  }\n', normalizeFrom)
  const expandFrom = page.indexOf('  function settingsProjectCanExpand(')
  const expandTo = page.indexOf('\n  }\n', expandFrom)
  expect(normalizeFrom).toBeGreaterThan(0)
  expect(normalizeTo).toBeGreaterThan(normalizeFrom)
  expect(expandFrom).toBeGreaterThan(normalizeTo)
  expect(expandTo).toBeGreaterThan(expandFrom)
  const normalizeSettingsProjects = new Function(`${page.slice(normalizeFrom, normalizeTo + 4)}; return normalizeSettingsProjects`)()
  const settingsProjectCanExpand = new Function(`${page.slice(expandFrom, expandTo + 4)}; return settingsProjectCanExpand`)()
  const rendered = normalizeSettingsProjects(settings.data.projects)
  expect(rendered.find(project => project.id === 'personal')).toMatchObject({ personal: true, personalSpace: true })
  expect(settingsProjectCanExpand(rendered.find(project => project.id === 'personal'))).toBe(false)
  expect(page).not.toContain('state.projects = data.projects')
})

test('messages in the panel are the same messages: read, answered, reported and deleted for real', async t => {
  const { call, signIn, messages, projects, seen } = await setup(t)
  const li = await signIn('zyp_li'), zhao = await signIn('zyp_zhao')
  const sent = await messages.send({ project: projects.p1, principal: { kind: 'user', id: 'li', name: '李四', role: 'member' } }, { to: '赵六', body: '日报交给你', attach: ['viking://p1/沉淀/2026-11-12_日报'] })
  expect((await call('GET', '/api/messages', { token: zhao })).data).toMatchObject({ inbox: [{ id: sent.id, from: '李四', read: false, attachments: [{ fileName: '日报.xlsx' }] }], sent: [] })
  expect((await call('GET', '/api/messages', { token: li })).data).toMatchObject({ inbox: [], sent: [{ id: sent.id, to: '赵六', mine: true }] })
  // Listing leaves it unread; opening marks it.
  expect((await call('GET', '/api/messages', { token: zhao })).data.inbox[0].read).toBe(false)
  expect((await call('POST', `/api/messages/${sent.id}/read`, { token: zhao })).data.read).toBe(true)
  // The attachment: its text from the project it lives in, its original through the message.
  expect((await call('GET', `/api/messages/${sent.id}/attachment?uri=${encodeURIComponent('viking://p1/沉淀/2026-11-12_日报')}`, { token: zhao })).data).toEqual({ uri: 'viking://p1/沉淀/2026-11-12_日报', content: '正文' })
  expect(seen.at(-1)).toEqual(['attachment', 'p1', 'viking://p1/沉淀/2026-11-12_日报'])
  expect((await call('GET', `/api/messages/${sent.id}/attachment?uri=${encodeURIComponent('viking://p1/沉淀/别的')}`, { token: zhao })).status).toBe(404)
  const file = await call('GET', `/api/messages/${sent.id}/files/${'f'.repeat(32)}`, { token: zhao })
  expect(file.data).toBe('abc'); expect(file.headers.get('content-disposition')).toContain(encodeURIComponent('日报.xlsx'))
  // A reply, and how it ended, reach the sender.
  expect((await call('POST', '/api/messages', { token: zhao, body: { to: '李四', body: '收到' } })).data).toMatchObject({ from: '赵六', to: '李四' })
  expect((await call('POST', `/api/messages/${sent.id}/outcome`, { token: zhao, body: { outcome: 'done', note: '已接手' } })).data).toMatchObject({ outcome: 'done', outcomeNote: '已接手' })
  expect((await call('POST', `/api/messages/${sent.id}/outcome`, { token: li, body: { outcome: 'done' } })).status).toBe(403)
  const mine = (await call('GET', '/api/messages', { token: li })).data
  expect(mine.sent[0]).toMatchObject({ read: true, outcome: 'done', outcomeNote: '已接手' }); expect(mine.inbox[0].body).toBe('收到')
  expect((await call('POST', `/api/messages/${sent.id}/delete`, { token: zhao })).data).toEqual({ id: sent.id, deleted: true })
  expect((await call('GET', '/api/messages', { token: zhao })).data.inbox).toEqual([])
  expect((await call('POST', `/api/messages/${sent.id}/read`, { token: zhao })).status).toBe(404)
})

test('my files: what I filed anywhere and all of my own space, never a colleague\'s space', async t => {
  const { call, signIn, seen } = await setup(t)
  const li = await signIn('zyp_li'), zhao = await signIn('zyp_zhao')
  const mine = (await call('GET', '/api/files', { token: li })).data
  expect(mine.files.map(f => [f.title, f.project.name, f.project.personal, f.canWrite])).toEqual([['偏好', '李四的个人空间', true, true], ['日报', '北山酒店', false, true]])
  expect(mine.files[1].fileId).toBe('f'.repeat(32))
  // A project that cannot answer is named; the rest still comes back.
  expect(mine.failed).toEqual(['读不到的项目'])
  // An owner of the project sees only what they filed themselves here, and an administrator's reach into 李四's space is not theirs.
  const hers = (await call('GET', '/api/files', { token: zhao })).data
  expect(hers.files.map(f => f.title)).toEqual(['达人名单']); expect(hers.failed).toEqual([])
  expect((await call('GET', '/api/me', { token: zhao })).data.projects.map(p => p.name)).toEqual(['北山酒店', '赵六的个人空间'])

  const uri = 'viking://p1/沉淀/2026-11-12_日报', q = `project=p1&uri=${encodeURIComponent(uri)}`
  expect((await call('GET', `/api/files/read?${q}`, { token: li })).data).toMatchObject({ uri, content: '正文' })
  expect((await call('GET', `/api/files/read?${q}`, { token: li })).data).toMatchObject({ editable: true, rev: expect.any(String), editBlocked: '' })
  const treeNote = await call('GET', `/api/tree/read?project=p1&uri=${encodeURIComponent(uri)}`, { token: li })
  expect(treeNote.data).toMatchObject({ uri, content: '正文', editable: true, rev: (await call('GET', `/api/files/read?${q}`, { token: li })).data.rev })
  expect((await call('POST', '/api/files/update', { token: li, body: { project: 'p1', uri, rev: 'd661c3d96d53ebc0', content: '新正文' } })).data).toMatchObject({ uri: `${uri}-new`, content: '新正文', rev: 'rev2' })
  expect((await call('POST', '/api/files/update', { token: li, body: { project: 'p1', uri, rev: 'stale', content: '覆盖' } })).data).toMatchObject({ code: 'NOTE_CHANGED' })
  expect((await call('GET', `/api/files/original?project=p1&id=${'f'.repeat(32)}`, { token: li })).data).toBe('abc')
  expect((await call('POST', '/api/files/classify', { token: li, body: { project: 'p1', uri, kind: '日报' } })).data).toEqual({ uri, kind: '日报' })
  expect((await call('POST', '/api/files/delete', { token: li, body: { project: 'p1', uri } })).data).toEqual({ uri, deleted: true })
  expect(seen.slice(-4)).toEqual([['read', 'p1', 'li', uri], ['file', 'p1', 'f'.repeat(32)], ['classify', 'p1', uri, '日报'], ['delete', 'p1', 'li', uri]])
  // Outside one's reach there is nothing: not a colleague's space, not a project one is not in; read-only stays read-only.
  const before = seen.length
  expect((await call('GET', `/api/files/read?project=pz&uri=x`, { token: li })).status).toBe(404)
  expect((await call('GET', `/api/files/read?project=ps&uri=x`, { token: zhao })).status).toBe(404)
  expect((await call('POST', '/api/files/delete', { token: li, body: { project: 'nope', uri } })).status).toBe(404)
  expect((await call('POST', '/api/files/classify', { token: li, body: { project: 'slow', uri, kind: 'x' } })).status).toBe(403)
  expect((await call('POST', '/api/files/nature', { token: li, body: { project: 'slow', uri, nature: '原始' } })).status).toBe(403)
  // A session got with a personal token is not the person: an Agent cannot call its own text an original.
  expect((await call('POST', '/api/files/nature', { token: li, body: { project: 'p1', uri, nature: '原始' } })).data.code).toBe('PANEL_SIGN_IN_NEEDED')
  expect((await call('GET', '/api/files')).status).toBe(401)
  expect(seen).toHaveLength(before)
})

test('the tree shows everything a person may open, one level at a time, and nothing beyond their reach', async t => {
  const { call, signIn, seen } = await setup(t)
  const li = await signIn('zyp_li'), zhao = await signIn('zyp_zhao')
  // A read-only project is browsable too: reading is what its members have.
  expect((await call('GET', '/api/tree?project=slow', { token: li })).data).toEqual({ uri: 'viking://slow', abstract: '目录摘要', entries: [{ uri: 'viking://slow/沉淀', isDir: true, abstract: '' }, { uri: 'viking://slow/知识库', isDir: true, abstract: '知识库摘要' }] })
  expect((await call('GET', `/api/tree?project=p1&uri=${encodeURIComponent('viking://p1/沉淀')}`, { token: li })).data.uri).toBe('viking://p1/沉淀')
  expect(seen.slice(-2)).toEqual([['browse', 'slow', 'li', null], ['browse', 'p1', 'li', 'viking://p1/沉淀']])
  expect((await call('GET', `/api/tree/read?project=p1&uri=${encodeURIComponent('viking://p1/知识库/a.md')}`, { token: li })).data).toEqual({ uri: 'viking://p1/知识库/a.md', content: '附件正文', truncated: false, editable: false, rev: 'fc286978c35b80cd', editBlocked: '只能修改沉淀目录下的条目' })
  const before = seen.length
  expect((await call('GET', '/api/tree?project=pz', { token: li })).status).toBe(404)
  expect((await call('GET', '/api/tree?project=ps', { token: zhao })).status).toBe(404)
  expect((await call('GET', '/api/tree/read?project=pz&uri=x', { token: li })).status).toBe(404)
  expect((await call('GET', '/api/tree?project=p1')).status).toBe(401)
  expect(seen).toHaveLength(before)
})

test('the search box looks across a whole space the person may open: this space only, nothing meant for an Agent', async t => {
  const { call, signIn, seen } = await setup(t)
  const li = await signIn('zyp_li'), zhao = await signIn('zyp_zhao')
  const found = await call('POST', '/api/search', { token: li, body: { project: 'p1', q: `复盘${'x'.repeat(300)}` } })
  expect(found.data).toEqual({ results: [{ uri: 'viking://p1/沉淀/2026-11-17_投放复盘', origin: '本项目', score: 0.8, abstract: '长'.repeat(300) }], warnings: ['公司通用检索暂不可用'] })
  expect(seen.at(-1)).toEqual(['search', 'p1', 'li', { query: `复盘${'x'.repeat(198)}`, limit: 30, company: false, tools: false, attrs: false }])
  const before = seen.length
  expect((await call('POST', '/api/search', { token: li, body: { project: 'pz', q: '复盘' } })).status).toBe(404)
  expect((await call('POST', '/api/search', { token: zhao, body: { project: 'ps', q: '复盘' } })).status).toBe(404)
  expect((await call('POST', '/api/search', { body: { project: 'p1', q: '复盘' } })).status).toBe(401)
  expect(seen).toHaveLength(before)
})

test('a link handed out with a message notice opens the panel once, and lasts the month a reply may wait to be read', async t => {
  const { call, panel, advance } = await setup(t)
  expect(NOTICE_LINK_TTL_MS).toBe(30 * 24 * 60 * 60_000)
  const url = await panel.noticeLink({ headers: { authorization: 'Bearer zyp_li' } }, 'li')
  expect(url).toMatch(/^https:\/\/dazi\.example\/api\/ov-platform\/kb-projects\/panel\/skill-api\/app#t=[\w-]{40,}$/)
  // Still good long after a link from `dazi.py panel` would be gone.
  advance(NOTICE_LINK_TTL_MS - 1000)
  const session = await call('POST', '/session', { body: { ticket: url.split('#t=')[1] } })
  expect(session.status).toBe(200)
  expect((await call('GET', '/api/me', { token: session.data.token })).data.user).toEqual({ id: 'li', name: '李四', isAdmin: false })
  // Once, like any other.
  expect((await call('POST', '/session', { body: { ticket: url.split('#t=')[1] } })).status).toBe(401)
  const late = (await panel.noticeLink({ headers: { authorization: 'Bearer zyp_li' } }, 'li')).split('#t=')[1]
  advance(NOTICE_LINK_TTL_MS + 1)
  expect((await call('POST', '/session', { body: { ticket: late } })).status).toBe(401)
})

test('a link handed out after signing in with 统一登录 opens the panel once and is good for two minutes only', async t => {
  const { call, panel, advance } = await setup(t)
  const url = await panel.ticketLink({}, 'li')
  expect(url).toMatch(/^https:\/\/dazi\.example\/api\/ov-platform\/kb-projects\/panel\/skill-api\/app#t=[\w-]{40,}$/)
  const session = await call('POST', '/session', { body: { ticket: url.split('#t=')[1] } })
  expect(session.status).toBe(200)
  expect((await call('GET', '/api/me', { token: session.data.token })).data.user).toEqual({ id: 'li', name: '李四', isAdmin: false })
  expect((await call('POST', '/session', { body: { ticket: url.split('#t=')[1] } })).status).toBe(401)
  // It sits in an address the browser was just sent to: unlike the one next to a message notice it does not wait.
  const late = (await panel.ticketLink({}, 'li')).split('#t=')[1]
  advance(TICKET_TTL_MS + 1)
  expect((await call('POST', '/session', { body: { ticket: late } })).status).toBe(401)
})

test('from the panel: a log is handed in with what the page saw, the administrator it is for is told, and the person\'s requests are remembered for it', async t => {
  const { call, signIn, events, diagnostics, advance } = await setup(t)
  const li = await signIn('zyp_li'), zhao = await signIn('zyp_zhao')
  const client = { page: 'abc123', userAgent: 'test', events: [{ at: '2026-11-19T10:00:00.000Z', method: 'POST', path: 'messages', status: 500, ms: 12, error: '操作未完成' }] }
  expect((await call('POST', '/api/report', { body: { note: '发不出消息', client } })).status).toBe(401)
  expect((await call('POST', '/api/report', { token: li, body: { note: '发不出消息', client, source: 'cli' } })).status).toBe(400)
  await call('GET', '/api/me', { token: li })
  const handed = await call('POST', '/api/report', { token: li, body: { note: '发不出消息', client, to: 'zhao' } })
  expect(handed.status).toBe(200); expect(handed.data.id).toMatch(/^[0-9a-f-]{36}$/)
  expect(handed.data.to).toMatchObject({ id: 'zhao' })
  // The administrator it was handed to hears of it as a message from the person, and can read all of it.
  const inbox = (await call('GET', '/api/messages', { token: zhao })).data.inbox
  expect(inbox).toHaveLength(1)
  expect(inbox[0]).toMatchObject({ from: '李四', body: `【搭子日志】发不出消息\n查看：python scripts/dazi.py reports ${handed.data.id.slice(0, 8)}` })
  const { report } = await diagnostics.get({ id: 'zhao' }, handed.data.id.slice(0, 8))
  expect(report).toMatchObject({ user: { id: 'li', name: '李四' }, source: 'panel', note: '发不出消息', client })
  // What the server saw of this person just before: the path without its query, no bodies, nobody else's requests.
  expect(report.server.recent.map(event => [event.source, event.method, event.path.split('/skill-api')[1], event.status])).toEqual([['panel', 'POST', '/api/report', 400], ['panel', 'GET', '/api/me', 200]])
  expect(events.of('zhao').every(event => event.userId === 'zhao')).toBe(true)
  // Who it is for is picked with the search the page already has for colleagues; there is no list of its own.
  expect((await call('GET', '/api/report/recipients', { token: li })).status).toBe(404)
  // Not to oneself, and not to someone nobody has heard of; nothing is kept.
  expect((await call('POST', '/api/report', { token: li, body: { client, to: 'li' } })).status).toBe(400)
  expect((await call('POST', '/api/report', { token: li, body: { client, to: 'nobody-here' } })).status).toBe(400)
  // Once a minute.
  expect((await call('POST', '/api/report', { token: li, body: { client, to: 'zhao' } })).status).toBe(429)
  advance(61_000)
  // An older page names nobody: the log is kept all the same, and nobody is sent a message about it.
  expect((await call('POST', '/api/report', { token: li, body: { client } })).status).toBe(200)
  expect((await call('GET', '/api/messages', { token: zhao })).data.inbox).toHaveLength(1)
  // Someone who is not an administrator is shown only what was handed to them: here, nothing.
  expect((await diagnostics.list({ id: 'li' })).reports).toEqual([])
})

test('the page offers to hand in a log, keeps what it noted in memory only, and still writes nothing with innerHTML', async t => {
  const { root } = await setup(t)
  // The page in Chinese: the menu's words are filled into its marked nodes when it is sent (docs/i18n.md).
  const page = (await root('/app', { language: 'zh-CN' })).data
  expect(page).toContain('<button id="open-report" type="button" data-i18n="panel.a.shell.menu.report">提交日志</button>')
  expect(page).toContain('不含消息正文、文件内容和登录凭证')
  expect(page).not.toContain('innerHTML')
  expect(page).not.toMatch(/(local|session)Storage\.setItem\([^)]*diagnostic/i)
})

test('from the panel: find a colleague, send to one or to several with something attached, follow the job, hand a message to an agent', async t => {
  const { call, signIn, messages } = await setup(t)
  const li = await signIn('zyp_li')
  // People are found by name; oneself and those who left are not offered.
  expect((await call('GET', `/api/people?q=${encodeURIComponent('赵')}`, { token: li })).data.people).toEqual([{ id: 'zhao', name: '赵六' }])
  expect((await call('GET', '/api/people?q=', { token: li })).data.people).toEqual([])
  expect((await call('GET', `/api/people?q=${encodeURIComponent('李四')}`, { token: li })).data.people).toEqual([])
  // One job for two people, with an entry from a project the sender is in.
  const job = await call('POST', '/api/messages', { token: li, body: { to: ['赵六', '王五'], body: '各交一版', attach: ['viking://p1/沉淀/2026-11-12_日报'], agent: 'codex' } })
  expect(job.status).toBe(200)
  expect(job.data).toMatchObject({ task: expect.any(String), to: ['赵六', '王五'] })
  expect(job.data.sent[0]).toMatchObject({ toAgent: 'codex', attachments: [expect.objectContaining({ uri: 'viking://p1/沉淀/2026-11-12_日报' })] })
  // Something that is in no project this person can open cannot be attached.
  expect((await call('POST', '/api/messages', { token: li, body: { to: '赵六', body: 'x', attach: ['viking://nowhere/x'] } })).status).toBe(404)
  const tasks = (await call('GET', '/api/tasks', { token: li })).data.tasks
  expect(tasks).toEqual([expect.objectContaining({ id: job.data.task, total: 2, done: 0, unread: 2, people: [expect.objectContaining({ name: '赵六', state: 'unread' }), expect.objectContaining({ name: '王五', state: 'unread' })] })])
  // The one it went to hands it to their own Codex from the panel.
  const zhao = await signIn('zyp_zhao')
  const mine = (await call('GET', '/api/messages', { token: zhao })).data.inbox[0]
  expect((await call('POST', `/api/messages/${mine.id}/handoff`, { token: zhao, body: { agent: 'antigravity' } })).data).toMatchObject({ toAgent: 'antigravity', handed: true })
  // The note the panel sends along for the desktop client is neither checked nor kept: any note, the same answer.
  const noted = (await call('POST', `/api/messages/${mine.id}/handoff`, { token: zhao, body: { agent: 'antigravity', note: '先看附件'.repeat(400) } }))
  expect(noted.status).toBe(200)
  expect(noted.data).toMatchObject({ toAgent: 'antigravity', handed: true })
  expect(JSON.stringify(noted.data)).not.toContain('先看附件')
  expect((await call('POST', `/api/messages/${mine.id}/handoff`, { token: zhao, body: { agent: 'antigravity', note: { not: 'text' } } })).status).toBe(200)
  expect((await call('POST', `/api/messages/${mine.id}/handoff`, { token: li, body: { agent: 'codex' } })).status).toBe(403)
  expect(await messages.inbox({ kind: 'user', id: 'zhao', name: '赵六', role: 'member' }, { announce: true, agent: 'antigravity' })).toHaveLength(1)
})

test('from the panel: my agent has a name and a face, conversations show the other side\'s, and the address book lists everyone by department', async t => {
  const { call, signIn, messages, agents } = await setup(t)
  const li = await signIn('zyp_li')
  expect((await call('GET', '/api/me', { token: li })).data.agent).toMatchObject({ name: '李四的 Agent', custom: false })
  expect((await call('PUT', '/api/agent', { token: li, body: { name: '四哥的搭子', avatar: 'designer', bio: '投放的事找我' } })).data.agent).toMatchObject({ name: '四哥的搭子', avatar: 'designer', bio: '投放的事找我', custom: true })
  expect((await call('PUT', '/api/agent', { token: li, body: { avatar: '<svg>' } })).status).toBe(400)
  expect((await call('PUT', '/api/agent', { body: { name: 'x' } })).status).toBe(401)
  // A conversation carries the card of the person it is with, by their id.
  await agents.seen('zhao', 'codex')
  await messages.send({ principal: { kind: 'user', id: 'li', name: '李四', role: 'member' } }, { to: '赵六', body: '在吗' })
  const listed = (await call('GET', '/api/messages', { token: li })).data
  expect(listed.sent[0]).toMatchObject({ toId: 'zhao', fromId: 'li' })
  expect(listed.agents).toEqual({ zhao: { name: '赵六的 Agent', avatar: expect.stringMatching(/^[a-z]+$/), bio: '', clients: ['codex'], named: false } })
  // The address book, the same for everyone signed in.
  const book = (await call('GET', '/api/directory', { token: li })).data
  expect(book.departments).toEqual([{ id: 'd1', name: '内容团队', parentId: null, members: [expect.objectContaining({ id: 'zhao', name: '赵六', role: 'owner', clients: ['codex'] })] }])
  expect(book.ungrouped.map(m => [m.name, m.agent.name])).toEqual([['李四', '四哥的搭子'], ['王五', '王五的 Agent']])
  expect((await call('GET', '/api/directory')).status).toBe(401)
})

test('the avatar pictures are served to anyone, by name only, and the page may show them', async t => {
  const { call } = await setup(t)
  const picture = await call('GET', '/avatars/strategist.svg')
  expect(picture.status).toBe(200); expect(picture.headers.get('content-type')).toBe('image/svg+xml'); expect(picture.headers.get('cache-control')).toContain('max-age')
  const app = await call('GET', '/app'), csp = app.headers.get('content-security-policy')
  expect(csp).toContain("img-src 'self' data:")
  expect(app.data).toContain('链接只显示这一次，离开这页后不能再看；丢了就作废重新生成')
  expect(app.data).toContain("else if (!details.open) details.dataset.loaded = ''")
  // The page names the pictures with a version taken from their content, so redrawn ones are never served from cache.
  expect(app.data).not.toContain('__AVATARS__')
  expect(app.data).toMatch(/const AVATAR_VERSION = '[0-9a-f]{12}'/)
  expect((await call('GET', '/avatars/strategist.svg?v=0123456789ab')).status).toBe(200)
  for (const bad of ['../panel.html', 'nobody.svg', 'strategist.png', 'STRATEGIST.svg']) expect((await call('GET', `/avatars/${encodeURIComponent(bad)}`)).status).toBe(404)
})

test('the pictures faces are drawn with are served by registered name only', async t => {
  const { call } = await setup(t)
  for (const name of ['thumbs', 'ok', 'shoudao', '666', 'melt', 'eyes']) {
    const picture = await call('GET', `/reactions/${name}.webp`)
    expect(picture.status).toBe(200); expect(picture.headers.get('content-type')).toBe('image/webp')
  }
  for (const bad of ['thumbs-1x.webp', 'ok-1x.webp', 'clap.webp', 'unicorn.webp', 'ok.png', '../panel.html', 'OK.webp']) expect((await call('GET', `/reactions/${encodeURIComponent(bad)}`)).status).toBe(404)
  const app = await call('GET', '/app')
  expect(app.data).not.toContain('__REACTIONS__')
  expect(app.data).toMatch(/const REACTION_VERSION = '[0-9a-f]{12}'/)
})

test('the open page waits on the server and hears at once when its messages change', async t => {
  const { call, signIn, messages } = await setup(t)
  const session = await signIn('zyp_li')
  const first = await call('GET', '/api/changes', { token: session })
  expect(first).toMatchObject({ status: 200, data: { changed: true, stamp: expect.any(String) } })
  expect(first.headers.get('cache-control')).toBe('no-store')
  // Nothing happens: it waits out the window and says so.
  const started = Date.now()
  const quiet = (await call('GET', `/api/changes?since=${encodeURIComponent(first.data.stamp)}`, { token: session })).data
  expect(quiet).toMatchObject({ stamp: first.data.stamp, changed: false })
  expect(Date.now() - started).toBeGreaterThanOrEqual(700)
  // Every answer also names the page this server hands out and what is new in it; the page it serves carries that name,
  // so a tab left open learns that it is behind.
  expect(quiet.panel).toEqual({ version: expect.stringMatching(/^[0-9a-f]{12}$/), notes: expect.any(Array), releases: expect.any(Array) })
  expect(quiet.panel.notes.length).toBeGreaterThan(0)
  // Each line comes in both languages, as skill-assets/panel-news.json has it, and fits the 80 characters the server
  // keeps of a line: none is cut, the English ones included.
  const written = JSON.parse(await readFile(new URL('../server/skill-assets/panel-news.json', import.meta.url), 'utf8')).notes
  expect(quiet.panel.notes).toEqual(written.slice(0, 5))
  expect(quiet.panel.notes.every(note => ['zh-CN', 'en'].every(locale => typeof note[locale] === 'string' && note[locale].length > 0 && note[locale].length <= 80))).toBe(true)
  const html = (await call('GET', '/app')).data
  expect(html).toContain(`const PANEL_VERSION = '${quiet.panel.version}'`)
  expect(html).not.toContain('__PANEL_VERSION__')
  // A message arriving while it waits ends the wait early with a new stamp.
  const waiting = call('GET', `/api/changes?since=${encodeURIComponent(first.data.stamp)}`, { token: session })
  setTimeout(() => { messages.send({ principal: { kind: 'user', id: 'zhao', name: '赵六', role: 'member' } }, { to: '李四', body: '在吗' }).catch(() => {}) }, 100)
  const woke = await waiting
  expect(woke.data.changed).toBe(true)
  expect(woke.data.stamp).not.toBe(first.data.stamp)
  // A stamp of any length the server itself gave is recognised when it comes back (a real one passed 200 characters).
  const stamp = messages.stamp
  messages.stamp = async () => '100.1794971557644'.repeat(15)
  t.onTestFinished?.(() => { messages.stamp = stamp })
  const long = await call('GET', '/api/changes', { token: session })
  expect(long.data.stamp.length).toBeGreaterThan(200)
  expect((await call('GET', `/api/changes?since=${encodeURIComponent(long.data.stamp)}`, { token: session })).data).toMatchObject({ stamp: long.data.stamp, changed: false })
  messages.stamp = stamp
  expect((await call('GET', '/api/changes')).status).toBe(401)
})

test('a person uploads a picture for their agent from the panel; anyone with its address can see it', async t => {
  const { call, signIn } = await setup(t)
  const session = await signIn('zyp_li')
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40, 9)])
  const up = await call('POST', '/api/agent/avatar', { token: session, body: { image: `data:image/jpeg;base64,${jpeg.toString('base64')}` } })
  expect(up).toMatchObject({ status: 200, data: { avatar: expect.stringMatching(/^u-[0-9a-f]{24}$/) } })
  expect((await call('PUT', '/api/agent', { token: session, body: { avatar: up.data.avatar } })).data.agent.avatar).toBe(up.data.avatar)
  const picture = await call('GET', `/avatars/u/${up.data.avatar}`)
  expect(picture.status).toBe(200)
  expect(picture.headers.get('content-type')).toBe('image/jpeg')
  expect(picture.headers.get('cache-control')).toContain('immutable')
  expect(picture.headers.get('x-content-type-options')).toBe('nosniff')
  expect((await call('GET', '/avatars/u/u-000000000000000000000000')).status).toBe(404)
  expect((await call('POST', '/api/agent/avatar', { token: session, body: { image: Buffer.from('hello').toString('base64') } })).status).toBe(400)
  expect((await call('POST', '/api/agent/avatar', { body: { image: jpeg.toString('base64') } })).status).toBe(401)
})

test('an original opens in a tab through a short-lived address, sandboxed away from the panel', async t => {
  const { call, signIn, messages } = await setup(t)
  const sent = await messages.send({ project: { id: 'p1', name: '北山酒店' }, principal: { kind: 'user', id: 'li', name: '李四', role: 'member' } }, { to: '赵六', body: '日报', attach: ['viking://p1/沉淀/2026-11-12_日报'] })
  const zhao = await signIn('zyp_zhao'), fileId = 'f'.repeat(32)
  const minted = await call('POST', `/api/messages/${sent.id}/files/${fileId}/view`, { token: zhao })
  expect(minted.status).toBe(200)
  const url = new URL(minted.data.url)
  const path = url.pathname.replace('/api/ov-platform/kb-projects/panel/skill-api', '') + url.search
  const opened = await call('GET', path)
  expect(opened.status).toBe(200)
  expect(opened.headers.get('content-security-policy')).toMatch(/^sandbox allow-scripts/)
  expect(opened.headers.get('content-security-policy')).not.toContain('allow-same-origin')
  expect(opened.headers.get('x-content-type-options')).toBe('nosniff')
  // An Excel file is not something a browser shows: it comes down as a download.
  expect(opened.headers.get('content-disposition')).toMatch(/^attachment/)
  // The address is for this message and file only, needs the panel session to get, and is useless once guessed wrong.
  expect((await call('GET', path.replace(fileId, 'e'.repeat(32)))).status).toBe(401)
  expect((await call('GET', path.replace(/t=[^&]+/, 't=nope'))).status).toBe(401)
  expect((await call('POST', `/api/messages/${sent.id}/files/${fileId}/view`)).status).toBe(401)
  const wang = await signIn('zyp_li')
  expect((await call('POST', `/api/messages/${sent.id}/files/${'e'.repeat(32)}/view`, { token: wang })).status).toBe(404)
})

// This case allocates a 50 MB rejected upload and exercises several HTTP flows. CI load must not turn it into a false failure.
test('from the panel: a local file goes up into my own space and out with a message; a task or a message; a whole department at once', async t => {
  const { call, signIn, upload, kept } = await setup(t)
  const li = await signIn('zyp_li'), zhao = await signIn('zyp_zhao')
  // Nobody uploads without a session, and nothing over 50 MB is taken in.
  expect((await upload(null, '报告.txt', 'hi')).status).toBe(401)
  expect(kept.size).toBe(0)
  expect((await upload(li, '大文件.bin', Buffer.alloc(50 * 1024 * 1024 + 1))).status).toBe(413)
  expect(kept.size).toBe(0)
  // A name with Chinese and a path in it comes through as a name.
  const file = (await upload(li, '../周报 终稿.txt', '本周做了三件事')).data
  expect(file).toMatchObject({ fileName: '.. 周报 终稿.txt', fileSize: '本周做了三件事'.length * 3 })
  expect([...kept.values()][0]).toMatchObject({ projectId: 'ps', owner: 'li' })
  // A single task: it has its id and shows among my jobs; the file comes along as the original.
  const sent = (await call('POST', '/api/messages', { token: li, body: { to: '赵六', body: '看完回我', files: [file.fileId], kind: 'task' } })).data
  expect(sent).toMatchObject({ kind: 'task', task: expect.any(String), attachments: [{ fileId: file.fileId, fileName: '.. 周报 终稿.txt', project: '李四的个人空间' }] })
  expect((await call('GET', '/api/tasks', { token: li })).data.tasks).toEqual([expect.objectContaining({ id: sent.task, total: 1 })])
  const got = (await call('GET', '/api/messages', { token: zhao })).data.inbox[0]
  expect(got).toMatchObject({ kind: 'task', attachments: [{ fileId: file.fileId }] })
  expect((await call('GET', `/api/messages/${got.id}/files/${file.fileId}`, { token: zhao })).data).toBe('本周做了三件事')
  // Someone else's file id does not go out under my name.
  expect((await call('POST', '/api/messages', { token: zhao, body: { to: '李四', body: 'x', files: [file.fileId] } })).status).toBe(404)
  // A department: everyone in it but me and the switched-off account; sent as a message, it is no job.
  const notice = (await call('POST', '/api/messages', { token: li, body: { departments: ['d1'], body: '周五团建', kind: 'message' } })).data
  expect(notice).toMatchObject({ kind: 'message', departments: ['内容团队'] })
  expect(new Set(notice.to)).toEqual(new Set(['赵六', '王五']))
  expect(notice.task).toBeUndefined()
  expect((await call('GET', '/api/tasks', { token: li })).data.tasks).toHaveLength(1)
}, PYTHON_UPLOAD_TIMEOUT_MS)

test('from the panel: an answer carries what a message can, a picked entry and an uploaded file, and keeps them when it is changed', async t => {
  const { call, signIn, upload, messages, projects, kept } = await setup(t)
  const li = await signIn('zyp_li'), zhao = await signIn('zyp_zhao')
  const sent = (await call('POST', '/api/messages', { token: li, body: { to: '赵六', body: '把上周的数发我', kind: 'task' } })).data
  const file = (await upload(zhao, '上周数据.xlsx', 'abc')).data
  const entry = 'viking://p1/沉淀/2026-11-12_日报'
  const answer = await call('POST', `/api/messages/${sent.id}/outcome`, { token: zhao, body: { outcome: 'done', note: '在附件里', attach: [entry], files: [file.fileId] } })
  expect(answer.data).toMatchObject({ outcome: 'done', outcomeNote: '在附件里' })
  expect(answer.data.outcomeAttachments.map(a => [a.uri ?? null, a.fileName])).toEqual([[entry, '日报.xlsx'], [null, '上周数据.xlsx']])
  // The sender sees them with the answer and can open the uploaded original through the message.
  const back = (await call('GET', '/api/messages', { token: li })).data.sent.find(m => m.id === sent.id)
  expect(back.outcomeAttachments.map(a => a.title)).toEqual(['日报', '上周数据'])
  expect((await call('GET', `/api/messages/${sent.id}/files/${file.fileId}`, { token: li })).data).toBe('abc')
  // Changing the words keeps what is named again, drops what is not, and takes a new file with it.
  const more = (await upload(zhao, '补充.txt', 'def')).data
  const changed = await call('POST', `/api/messages/${sent.id}/outcome`, { token: zhao, body: { outcome: 'done', note: '补了一份', files: [file.fileId, more.fileId] } })
  expect(changed.data.outcomeAttachments.map(a => a.fileName)).toEqual(['上周数据.xlsx', '补充.txt'])
  expect((await call('POST', `/api/messages/${sent.id}/outcome`, { token: zhao, body: { outcome: 'done', note: '只留文字' } })).data.outcomeAttachments ?? []).toEqual([])
  // Somebody else's upload, or an entry out of reach, is not theirs to send back; only the recipient answers.
  const foreign = (await upload(li, '李四的.txt', 'x')).data
  expect((await call('POST', `/api/messages/${sent.id}/outcome`, { token: zhao, body: { outcome: 'done', files: [foreign.fileId] } })).status).toBe(404)
  expect((await call('POST', `/api/messages/${sent.id}/outcome`, { token: zhao, body: { outcome: 'done', attach: ['viking://nowhere/沉淀/x'] } })).status).toBe(404)
  expect((await call('POST', `/api/messages/${sent.id}/outcome`, { token: zhao, body: { outcome: 'done', files: ['nope'] } })).status).toBe(400)
  expect((await call('POST', `/api/messages/${sent.id}/outcome`, { token: li, body: { outcome: 'done', files: [foreign.fileId] } })).status).toBe(403)
  // A file an earlier answer carried from another project (sent from the command line) is kept by naming it, not looked up again.
  const other = (await call('POST', '/api/messages', { token: li, body: { to: '赵六', body: '再发一份', kind: 'task' } })).data
  const scope = { project: projects.p1, principal: { kind: 'user', id: 'zhao', name: '赵六', role: 'owner' }, config: {} }
  const fromCli = (await upload(zhao, '命令行发的.txt', 'ghi')).data
  // Filed under the project instead of the personal space, as the command line does.
  kept.get(fromCli.fileId).projectId = 'p1'
  await messages.report(scope.principal, other.id, { outcome: 'done', note: '发了', files: [fromCli.fileId] }, { scope })
  const again = await call('POST', `/api/messages/${other.id}/outcome`, { token: zhao, body: { outcome: 'done', note: '发了，改个说法', files: [fromCli.fileId] } })
  expect(again.data).toMatchObject({ outcomeNote: '发了，改个说法' }); expect(again.data.outcomeAttachments.map(a => a.fileName)).toEqual(['命令行发的.txt'])
})

// A message keeps what was written for the reader's Agent out of sight until asked for. The function is taken out of the
// page as served and run on bodies opened the ways Agents have actually opened that part.
test('a message folds the part written for the reader\'s Agent, however its opening line is written', async () => {
  const page = (await readPanelHtml()).replaceAll('\r\n', '\n')
  const from = page.indexOf('  function parseMessageLayers(raw) {'), to = page.indexOf('\n  }\n', from)
  expect(from).toBeGreaterThan(0)
  // The words it shows for a quote without a name are the page's, in Chinese here (docs/i18n.md).
  const { t: say, fmt } = pageI18n('zh-CN')
  const layers = new Function('t', 'fmt', `${page.slice(from, to + 4)}; return parseMessageLayers`)(say, fmt)
  const said = '小凡，把 mp3 放开，放开后告诉我', background = '仓库 example-group/example-app，以下按生产分支读代码得出。\n1. 发布端没有音频后缀。'
  const skill = await readFile(new URL('../server/skill-assets/skill/zh-CN/generic.md', import.meta.url), 'utf8')
  const taught = /单独一行原样写「([^」]+)」/.exec(skill)[1]
  // The English Skill teaches the line in English: the panel folds by either, whatever language the message is in.
  const english = await readFile(new URL('../server/skill-assets/skill/en/generic.md', import.meta.url), 'utf8')
  const taughtEnglish = /write the line `([^`]+)` exactly as it is on a line of its own/.exec(english)?.[1]
  expect([taught, taughtEnglish]).toEqual(['—— 背景（给你的 AI 看）——', '—— Background (for your AI) ——'])
  for (const opening of [taught, taughtEnglish, '—— 背景（给你的 AI 看）——', '——背景（给你的 AI 看）——', '—— 背景（给你的 AI 看，细节都在这里）——', '--- 背景 ---',
    '背景（给你的 AI 看）', '背景（给你的 AI 看）：', '【背景，给你的 AI 看】', '**背景（给你的 AI 看）**', '## 背景（给你的AI看）', '背景（给对方 Agent 看）:', '【给 AI 的背景】', '给你的 AI 的背景：']) {
    expect(layers(`${said}\n\n${opening}\n${background}`), opening).toMatchObject({ humanBody: said, aiContext: background })
  }
  // the opening line and what follows it may share a line
  for (const opening of ['背景（给你的 AI 看）：', '【给 AI 的背景】']) expect(layers(`${said}\n\n${opening}${background}`), opening).toMatchObject({ humanBody: said, aiContext: background })
  // a body that only talks about the background, or has nothing but that part, is all for the person
  for (const body of [`${said}\n\n背景是这样的：上周发布后同事装不上。\n所以要改。`, `${said}\n背景，给你的 AI 看过了，没问题\n接着办`, `${said}\n给 AI 的背景我放附件了\n你看下`,
    `背景（给你的 AI 看）\n${background}`, `${said}\n背景（给你的 AI 看）`]) {
    expect(layers(body), body).toMatchObject({ humanBody: body, aiContext: '' })
  }
  // a quoted message on top is still taken off first
  expect(layers(`> 彭小凡：放开了\n\n${said}\n\n背景（给你的 AI 看）\n${background}`)).toEqual({ quoteWho: '彭小凡', quoteText: '放开了', humanBody: said, aiContext: background })
})

// Rich text and cards are drawn by the page's own functions, taken out as served and run in a DOM: the same buttons as
// the server finds, no link the page should not open, marks inside marks, and a card's words as words only.
test('rich text and cards: buttons match the server, unsafe links are not drawn, marks nest, card words stay text', async t => {
  const page = (await readPanelHtml()).replaceAll('\r\n', '\n')
  const elFrom = page.indexOf('  const el = (tag, attrs = {}, ...kids) => {'), elTo = page.indexOf('\n  }\n', elFrom)
  const from = page.indexOf('  // ---- Rich text: a small, safe part of Markdown'), to = page.indexOf('  const isIncoming = m =>', from)
  expect(elFrom).toBeGreaterThan(0); expect(from).toBeGreaterThan(elFrom); expect(to).toBeGreaterThan(from)
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://dazi.example/app', runScripts: 'outside-only' })
  t.onTestFinished(() => dom.window.close())
  // The words the page draws are its own, in Chinese here (docs/i18n.md).
  dom.window.__i18n = pageI18n('zh-CN')
  const page$ = dom.window.eval(`(() => {
    const { t, fmt } = window.__i18n
    ${page.slice(elFrom, elTo + 4)}
    const icon = () => document.createElement('i')
    const renderRichBodyNodes = text => [document.createTextNode(String(text ?? ''))]
    const state = { cardBusy: new Set(), cardForms: new Map(), cardImageUrls: new Map() }, asked = []
    const api = (path, options) => { asked.push(path); return Promise.reject(new Error('这条用例不取图')) }
    const openImageLightbox = () => {}, renderImageGallery = () => document.createElement('figure'), isImageAttachment = () => true
    ${page.slice(from, to)}
    return { inlineButtons, chatPlain, renderChatBody, renderCard, withCardForm, state, asked }
  })()`)
  const plain = value => JSON.parse(JSON.stringify(value))
  for (const words of ['[[看详情 -> https://a.example/x]] [[交给 AI -> 帮我装好]]', '[[ -> x]]', '[[a -> b]]c]]', '[[[a -> b]]', '[[a -> ]]', '[[a → 做事]]',
    '[[按钮 -> a\tb]]', '[[按钮\u0007 -> 做事]]', '[[登录 -> https://user:pass@a.example/]]', '[[坏链接 -> https://]]', '[[脚本 -> javascript:alert(1)]]',
    `[[${'字'.repeat(21)} -> x]]`, `[[长 -> https://a.example/${'路'.repeat(2030)}]]`, `[[长 -> ${'事'.repeat(1001)}]]`,
    '[[1 -> a]] [[2 -> b]] [[3 -> c]] [[4 -> d]] [[5 -> e]] [[6 -> f]]', '一行[[查 -> https://a.example/?q=1&r=2]]两个[[做 -> 列出要改的地方]]']) {
    expect(plain(page$.inlineButtons(words)), words).toEqual(plain(parseInlineButtons(words).buttons))
  }
  // links: only http(s) that parse and carry no name or password become links, in words and on cards
  const body = page$.renderChatBody('- [文档](https://a.example/doc)\n- [登录](https://user:pass@a.example/)\n- [脚本](javascript:alert(1))')
  expect([...body.querySelectorAll('a')].map(a => a.getAttribute('href'))).toEqual(['https://a.example/doc'])
  expect(body.textContent).toContain('[登录](https://user:pass@a.example/)')
  const card = page$.renderCard({ header: { title: '发布通知', color: 'teal' }, elements: [
    { type: 'fields', fields: [{ label: '版本', value: '<img src=x onerror=alert(1)>' }] },
    { type: 'actions', buttons: [{ text: '详情', action: 'link', url: 'https://a.example/d' }, { text: '登录', action: 'link', url: 'https://user:pass@a.example/' },
      { text: '脚本', action: 'link', url: 'javascript:alert(1)' }] }] }, {})
  expect([...card.querySelectorAll('a')].map(a => a.getAttribute('href'))).toEqual(['https://a.example/d'])
  expect(card.querySelectorAll('button[disabled]').length).toBe(2)
  expect(card.querySelector('img')).toBeNull()
  expect(card.querySelector('.msg-card-value').textContent).toBe('<img src=x onerror=alert(1)>')
  // marks inside bold or struck-through words are drawn
  const nested = page$.renderChatBody('**[文字](https://a.example/n)** 和 **`代码`** 和 ~~**旧**~~')
  expect(nested.querySelector('strong > a.body-link').getAttribute('href')).toBe('https://a.example/n')
  expect(nested.querySelector('strong > code.chat-code').textContent).toBe('代码')
  expect(nested.querySelector('s > strong').textContent).toBe('旧')
  // a code block opened and closed on one line keeps its words, on the page and in the preview
  const fenced = page$.renderChatBody('先这样\n```npm test```\n再说')
  expect(fenced.querySelector('pre.chat-pre').textContent).toBe('npm test')
  expect(fenced.textContent).toContain('再说')
  expect(page$.chatPlain('```npm test```')).toBe('npm test')
  // an app's card with inputs and a callback button: what is typed is kept across redraws and handed over with the press
  const form = { header: { title: '请假审批' }, elements: [
    { type: 'image', fileId: 'a'.repeat(32), alt: '排班' },
    { type: 'input', name: 'comment', label: '意见', required: true, maxLength: 20, placeholder: '<b>写点什么</b>' },
    { type: 'select', name: 'who', label: '交接给', options: [{ label: '彭小凡', value: 'pzl' }, { label: '<i>不用</i>', value: 'none' }] },
    { type: 'actions', buttons: [{ text: '同意', action: 'callback', style: 'primary' }, { text: '问 AI', action: 'ai', prompt: '帮我看看' }] }] }
  const pressed = [], handed = []
  const draw = () => page$.renderCard(form, { messageId: 'm1', machine: true, onCallback: (element, button) => pressed.push([element, button]), onAi: prompt => handed.push(prompt) })
  let drawn = draw()
  expect(page$.asked).toEqual([`messages/m1/card-images/${'a'.repeat(32)}`])
  const input = drawn.querySelector('.msg-card-input input'), select = drawn.querySelector('.msg-card-input select')
  expect(input.getAttribute('maxlength')).toBe('20'); expect(input.getAttribute('placeholder')).toBe('<b>写点什么</b>')
  expect([...select.options].map(o => o.textContent)).toEqual(['请选择', '彭小凡', '<i>不用</i>'])
  expect(drawn.querySelector('.msg-card-input em').textContent).toBe('*')
  expect(drawn.querySelector('b, select i')).toBeNull()
  input.value = '同意'; input.dispatchEvent(new dom.window.Event('input'))
  select.value = 'pzl'; select.dispatchEvent(new dom.window.Event('change'))
  drawn = draw()
  expect(drawn.querySelector('.msg-card-input input').value).toBe('同意')
  expect(drawn.querySelector('.msg-card-input select').value).toBe('pzl')
  drawn.querySelector('button.card-btn.primary').click()
  expect(pressed).toEqual([[3, 0]])
  drawn.querySelector('button.card-btn.ai').click()
  expect(handed).toEqual(['帮我看看\n\n我在卡片里填的：\n- 意见：同意\n- 交接给：彭小凡'])
  // while a press is on its way the card is not pressed again; a card shown to someone who cannot press is all disabled
  page$.state.cardBusy.add('m1')
  expect(draw().querySelector('button.card-btn.primary').disabled).toBe(true)
  page$.state.cardBusy.clear()
  const still = page$.renderCard(form, { messageId: 'm2' })
  expect([...still.querySelectorAll('input, select, button')].every(node => node.disabled)).toBe(true)
  expect(still.querySelector('img')).toBeNull()
})

test('settled group partition keeps current, actionable, and up to 3 recent groups in main while folding archived and invalid timestamps', async () => {
  const page = (await readPanelHtml()).replaceAll('\r\n', '\n')
  const pFrom = page.indexOf('  function partitionSettledGroups('), pTo = page.indexOf('\n  }\n', pFrom)
  const nFrom = page.indexOf('  function getSettledTimelineNote('), nTo = page.indexOf('\n  }\n', nFrom)
  expect(pFrom).toBeGreaterThan(0)
  expect(pTo).toBeGreaterThan(pFrom)
  expect(nFrom).toBeGreaterThan(0)
  expect(nTo).toBeGreaterThan(nFrom)
  const partitionSettledGroups = new Function(`${page.slice(pFrom, pTo + 4)}; return partitionSettledGroups`)()
  // The note is in the page's words, Chinese here (docs/i18n.md).
  const { t: say, fmt } = pageI18n('zh-CN')
  const getSettledTimelineNote = new Function('t', 'fmt', `${page.slice(nFrom, nTo + 4)}; return getSettledTimelineNote`)(say, fmt)

  const now = Date.parse('2026-11-20T12:00:00.000Z')
  const hour = 60 * 60 * 1000
  const mk = (id, overrides = {}) => ({
    id,
    target: `group:${id}`,
    settled: true,
    archived: false,
    mentions: 0,
    openForMe: 0,
    lastAt: now - hour,
    ...overrides,
  })

  // 1) Review case A: 6 recent settled groups -> newest 3 in main, remaining 3 folded
  const sixRecent = [1, 2, 3, 4, 5, 6].map(i => mk(`g${i}`, { lastAt: now - i * hour }))
  const resA = partitionSettledGroups(sixRecent, null, now)
  expect(resA.main.map(x => x.id)).toEqual(['g1', 'g2', 'g3'])
  expect(resA.folded.map(x => x.id)).toEqual(['g4', 'g5', 'g6'])
  expect(resA.foldedCount).toBe(3)
  expect(resA.foldedCount).toBe(resA.folded.length)

  // 2) Review case B: current open is #5 -> #5 stays in main without consuming the 3 recent slots
  const resB = partitionSettledGroups(sixRecent, 'group:g5', now)
  expect(resB.main.map(x => x.id)).toEqual(['g1', 'g2', 'g3', 'g5'])
  expect(resB.folded.map(x => x.id)).toEqual(['g4', 'g6'])
  expect(resB.foldedCount).toBe(2)

  // 3) Review case C: #6 has mention -> #6 stays in main without consuming the 3 recent slots
  const sixWithMention = sixRecent.map(g => g.id === 'g6' ? { ...g, mentions: 1 } : g)
  const resC = partitionSettledGroups(sixWithMention, null, now)
  expect(resC.main.map(x => x.id)).toEqual(['g1', 'g2', 'g3', 'g6'])
  expect(resC.folded.map(x => x.id)).toEqual(['g4', 'g5'])
  expect(resC.foldedCount).toBe(2)

  // 4) Review case D: 2 recent + 3 older (>24h) + 1 archived -> 2 in main, 4 folded
  const mixed = [
    mk('r1', { lastAt: now - 1 * hour }),
    mk('r2', { lastAt: now - 2 * hour }),
    mk('o1', { lastAt: now - 30 * hour }),
    mk('o2', { lastAt: now - 40 * hour }),
    mk('o3', { lastAt: now - 50 * hour }),
    mk('a1', { settled: false, archived: true, lastAt: now - 10 * 60 * 1000 }),
  ]
  const resD = partitionSettledGroups(mixed, null, now)
  expect(resD.main.map(x => x.id)).toEqual(['r1', 'r2'])
  expect(resD.folded.map(x => x.id)).toEqual(['a1', 'o1', 'o2', 'o3'])
  expect(resD.foldedCount).toBe(4)

  // 5) Archived group ALWAYS folds, even when current open or recent or having mentions
  const archivedAlways = [
    mk('arch-cur', { settled: false, archived: true, lastAt: now - 1000, mentions: 1 }),
    mk('task-for-me', { openForMe: 1, lastAt: now - 72 * hour }),
  ]
  const resArch = partitionSettledGroups(archivedAlways, 'group:arch-cur', now)
  expect(resArch.main.map(x => x.id)).toEqual(['task-for-me'])
  expect(resArch.folded.map(x => x.id)).toEqual(['arch-cur'])
  expect(resArch.foldedCount).toBe(1)

  // 6) Missing, malformed, and future lastAt all go to folded
  const badTimestamps = [
    mk('missing', { lastAt: undefined }),
    mk('empty', { lastAt: '' }),
    mk('invalid', { lastAt: 'not-a-date' }),
    mk('future', { lastAt: '2099-01-01T00:00:00.000Z' }),
    mk('valid', { lastAt: new Date(now - 5 * 60 * 1000).toISOString() }),
  ]
  const resBad = partitionSettledGroups(badTimestamps, null, now)
  expect(resBad.main.map(x => x.id)).toEqual(['valid'])
  expect(resBad.folded.map(x => x.id)).toEqual(['future', 'empty', 'invalid', 'missing'])
  expect(resBad.foldedCount).toBe(4)

  // 7) Tie-breaker when lastAt is identical: deterministic by group id regardless of input order
  const sameTs = now - 2 * hour
  const order1 = ['g-d', 'g-b', 'g-a', 'g-c'].map(id => mk(id, { lastAt: sameTs }))
  const order2 = ['g-c', 'g-a', 'g-d', 'g-b'].map(id => mk(id, { lastAt: sameTs }))
  const resT1 = partitionSettledGroups(order1, null, now)
  const resT2 = partitionSettledGroups(order2, null, now)
  expect(resT1.main.map(x => x.id)).toEqual(['g-a', 'g-b', 'g-c'])
  expect(resT2.main.map(x => x.id)).toEqual(['g-a', 'g-b', 'g-c'])
  expect(resT1.folded.map(x => x.id)).toEqual(['g-d'])

  // 8) Timeline note for writable, read-only, and archived groups
  expect(getSettledTimelineNote({ settled: true, archived: false, canPost: true })).toContain('发消息或派新活')
  expect(getSettledTimelineNote({ settled: true, archived: false, canPost: false })).toBe('群里的活都已了结，已收进「已收起」')
  expect(getSettledTimelineNote({ settled: true, archived: true, canPost: true })).toBe('')
})

test('settled group with openForMe within 24h does not consume the 3 recent direct slots', async () => {
  const page = (await readPanelHtml()).replaceAll('\r\n', '\n')
  const pFrom = page.indexOf('  function partitionSettledGroups('), pTo = page.indexOf('\n  }\n', pFrom)
  expect(pFrom).toBeGreaterThan(0)
  expect(pTo).toBeGreaterThan(pFrom)
  const partitionSettledGroups = new Function(`${page.slice(pFrom, pTo + 4)}; return partitionSettledGroups`)()

  const now = Date.parse('2026-11-20T12:00:00.000Z')
  const hour = 60 * 60 * 1000
  const groups = [
    { id: 'r1', target: 'group:r1', settled: true, archived: false, mentions: 0, openForMe: 0, lastAt: now - 1 * hour },
    { id: 'r2', target: 'group:r2', settled: true, archived: false, mentions: 0, openForMe: 0, lastAt: now - 2 * hour },
    { id: 'r3', target: 'group:r3', settled: true, archived: false, mentions: 0, openForMe: 0, lastAt: now - 3 * hour },
    { id: 'r4', target: 'group:r4', settled: true, archived: false, mentions: 0, openForMe: 0, lastAt: now - 4 * hour },
    { id: 'for-me', target: 'group:for-me', settled: true, archived: false, mentions: 0, openForMe: 1, lastAt: now - 5 * hour },
  ]
  const res = partitionSettledGroups(groups, null, now)
  expect(res.main.map(x => x.id)).toEqual(['r1', 'r2', 'r3', 'for-me'])
  expect(res.folded.map(x => x.id)).toEqual(['r4'])
  expect(res.foldedCount).toBe(1)
})

test('settled group tie-breaker stays deterministic for numeric ids with identical lastAt', async () => {
  const page = (await readPanelHtml()).replaceAll('\r\n', '\n')
  const pFrom = page.indexOf('  function partitionSettledGroups('), pTo = page.indexOf('\n  }\n', pFrom)
  expect(pFrom).toBeGreaterThan(0)
  expect(pTo).toBeGreaterThan(pFrom)
  const partitionSettledGroups = new Function(`${page.slice(pFrom, pTo + 4)}; return partitionSettledGroups`)()

  const now = Date.parse('2026-11-20T12:00:00.000Z')
  const sameTs = now - 60 * 60 * 1000
  const mkNum = id => ({ id, target: `group:${id}`, settled: true, archived: false, mentions: 0, openForMe: 0, lastAt: sameTs })
  const r1 = partitionSettledGroups([mkNum(20), mkNum(3), mkNum(10), mkNum(2)], null, now)
  const r2 = partitionSettledGroups([mkNum(2), mkNum(10), mkNum(20), mkNum(3)], null, now)
  const r3 = partitionSettledGroups([mkNum(3), mkNum(20), mkNum(2), mkNum(10)], null, now)
  expect(r1.main.map(x => x.id)).toEqual(r2.main.map(x => x.id))
  expect(r2.main.map(x => x.id)).toEqual(r3.main.map(x => x.id))
  expect(r1.folded.map(x => x.id)).toEqual(r2.folded.map(x => x.id))
  expect(r2.folded.map(x => x.id)).toEqual(r3.folded.map(x => x.id))
})

test('sidebar scroll cache saves, reads, clamps on shorter list, and evicts oldest beyond 20 keys while keeping refreshed key', async () => {
  const page = (await readPanelHtml()).replaceAll('\r\n', '\n')
  const sFrom = page.indexOf('  function saveSideScrollTop('), sTo = page.indexOf('\n  }\n', sFrom)
  const rFrom = page.indexOf('  function readSideScrollTop('), rTo = page.indexOf('\n  }\n', rFrom)
  expect(sFrom).toBeGreaterThan(0)
  expect(sTo).toBeGreaterThan(sFrom)
  expect(rFrom).toBeGreaterThan(0)
  expect(rTo).toBeGreaterThan(rFrom)
  const saveSideScrollTop = new Function(`${page.slice(sFrom, sTo + 4)}; return saveSideScrollTop`)()
  const readSideScrollTop = new Function(`${page.slice(rFrom, rTo + 4)}; return readSideScrollTop`)()

  const cache = new Map()
  // Unseen key -> 0
  expect(readSideScrollTop(cache, 'all||0', 500)).toBe(0)

  // Same key saved -> read back; two keys stay isolated
  saveSideScrollTop(cache, 'all||0', 240)
  saveSideScrollTop(cache, 'tasks||1', 120)
  expect(readSideScrollTop(cache, 'all||0', 500)).toBe(240)
  expect(readSideScrollTop(cache, 'tasks||1', 500)).toBe(120)

  // Shorter list clamps to maxTop, and never below 0
  expect(readSideScrollTop(cache, 'all||0', 80)).toBe(80)
  expect(readSideScrollTop(cache, 'all||0', 0)).toBe(0)
  expect(readSideScrollTop(cache, 'all||0', -10)).toBe(0)

  // Cap at 20 keys: fill 20 keys, keep refreshing key-1 so key-2 becomes oldest and gets evicted on key-21
  const lru = new Map()
  for (let i = 1; i <= 20; i++) saveSideScrollTop(lru, `k${i}`, i * 10)
  expect(lru.size).toBe(20)
  // Re-saving k1 moves it to the end so it must not be evicted
  saveSideScrollTop(lru, 'k1', 15)
  saveSideScrollTop(lru, 'k21', 210)
  expect(lru.size).toBe(20)
  expect(lru.has('k1')).toBe(true)
  expect(readSideScrollTop(lru, 'k1', 500)).toBe(15)
  expect(lru.has('k2')).toBe(false)
  expect(readSideScrollTop(lru, 'k2', 500)).toBe(0)
  expect(readSideScrollTop(lru, 'k21', 500)).toBe(210)
})

// 目标群一件活一行：判断从页面里原样取出来跑，页面和用例用的是同一份。
async function goalViewFunctions(locale = 'zh-CN') {
  const page = (await readPanelHtml()).replaceAll('\r\n', '\n')
  const source = name => {
    const from = page.indexOf(`  function ${name}(`), to = page.indexOf('\n  }\n', from)
    expect(from, name).toBeGreaterThan(0)
    return page.slice(from, to + 4)
  }
  // The words they put on a line are the page's, through its t and fmt, in Chinese unless asked (docs/i18n.md).
  const words = (await import('./test/i18n.mjs')).pageI18n(locale)
  // Each runs with the one judgement they share (isSeatCall) beside it, as in the page.
  const take = name => new Function('t', 'fmt', `${source('isSeatCall')}\n${name === 'isSeatCall' ? '' : source(name)}; return ${name}`)(words.t, words.fmt)
  return { foldGoalTasks: take('foldGoalTasks'), pendingSeatCalls: take('pendingSeatCalls'), goalSeatChips: take('goalSeatChips'), isSeatCall: take('isSeatCall') }
}

test('a goal group folds each job given to an Agent into one line, and keeps what people say on the timeline', async () => {
  const { foldGoalTasks, isSeatCall } = await goalViewFunctions()
  let seq = 0
  const at = minute => new Date(Date.UTC(2026, 10, 23, 1, minute)).toISOString()
  const msg = (extra) => ({ id: `m${++seq}`, seq, fromId: 'wang', from: '王小明', mentions: [], sentAt: at(seq), kind: 'message', ...extra })
  const task = (body, people, extra = {}) => msg({ kind: 'task', body, fromAgent: 'claude', task: { people, open: people.filter(p => ['unread', 'read', 'working'].includes(p.state)).length }, ...extra })
  const seat = (agent, state, extra = {}) => ({ id: 'wang', name: '王小明', agent, state, at: at(40), ...extra })
  const human = msg({ body: '群里太乱了' })
  const done = task('被收起的群要找得到\n细节见附件', [seat('antigravity', 'done', { at: at(59) })])
  const doneReport = msg({ kind: 'report', body: '三轮评审过了，已上生产', fromAgent: 'antigravity', replyToId: done.id })
  const running = task('过程消息做完以后收起', [seat('codex', 'working', { note: '在出两种骨架的对比图' })])
  const progress = msg({ body: '读完了群里的记录', fromAgent: 'codex', replyToId: running.id })
  const call = msg({ body: '@王小明 新机器能用测试机那把钥匙吗？', fromAgent: 'claude', mentions: [{ id: 'wang', name: '王小明' }], replyToId: running.id, seatCall: true })
  const answer = msg({ body: '先别动', replyToId: progress.id })
  const declined = task('把生产库导一份出来', [seat('antigravity', 'declined')])
  const declinedReport = msg({ kind: 'report', body: '凭证类不做，请本人处理', fromAgent: 'antigravity', replyToId: declined.id })
  const queued = task('服务端：主人指挥自己的 Agent', [{ id: 'li', name: '李四', agent: 'codex', state: 'unread' }])
  const stalled = task('独立部署·第三轮返工', [seat('antigravity', 'read')])
  const first = task('值守完善·收尾', [seat('codex', 'done')])
  const firstReport = msg({ kind: 'report', body: '交回第一版', fromAgent: 'codex', replyToId: first.id })
  const rework = task('8 条用例是空壳，重做', [seat('codex', 'read')], { replyToId: firstReport.id })
  const forPerson = task('周五前交竞品分析', [{ id: 'li', name: '李四', state: 'unread' }], { fromAgent: undefined })
  const cancelled = task('不用做了', [seat('codex', 'cancelled')])
  const all = [human, done, doneReport, running, progress, call, answer, declined, declinedReport, queued, stalled, first, firstReport, rework, forPerson, cancelled]
  const seats = [{ userId: 'wang', agent: 'antigravity', state: 'busy', waiting: true }, { userId: 'wang', agent: 'codex', state: 'busy' }, { userId: 'li', agent: 'codex', state: 'standby' }]
  // Given in any order, the result is the same.
  const { lines, owner } = foldGoalTasks([...all].reverse(), { seats, nowMs: Date.parse(at(70)) })
  expect([...lines.keys()]).toEqual([done.id, running.id, declined.id, queued.id, stalled.id, first.id, cancelled.id])
  expect(lines.get(done.id)).toMatchObject({ title: '被收起的群要找得到', who: 'Antigravity', state: 'done', last: '三轮评审过了，已上生产', fresh: true, open: false })
  expect(lines.get(done.id).steps.map(s => [s.verb, s.text])).toEqual([['派出', '被收起的群要找得到'], ['交回', '三轮评审过了，已上生产']])
  // The progress a seat wrote last is what the line says; what it said in the group stays inside the line.
  expect(lines.get(running.id)).toMatchObject({ state: 'run', who: 'Codex', last: '在出两种骨架的对比图', open: true })
  expect(lines.get(running.id).steps.map(s => s.verb)).toEqual(['派出', '', '进度'])
  expect(lines.get(declined.id)).toMatchObject({ state: 'declined', last: '不做：凭证类不做，请本人处理', open: false })
  expect(lines.get(queued.id)).toMatchObject({ state: 'queue', who: 'Codex', last: '排着，还没取走' })
  // A seat that holds work but has stopped makes the line amber; a seat that dropped out says so.
  expect(lines.get(stalled.id)).toMatchObject({ state: 'stall', last: '停着，没有新进度' })
  expect(foldGoalTasks([stalled], { seats: [{ userId: 'wang', agent: 'antigravity', state: 'offline' }] }).lines.get(stalled.id)).toMatchObject({ state: 'stall', last: '席位掉线了' })
  // Sent back after a report: the same line, open again, and the step reads 退回.
  expect(lines.get(first.id)).toMatchObject({ state: 'run', last: '退回了，在改', open: true })
  expect(lines.get(first.id).steps.map(s => s.verb)).toEqual(['派出', '交回', '退回'])
  expect(lines.get(cancelled.id)).toMatchObject({ state: 'cancel', last: '已取消' })
  // What people say, the seat calling its person, and work given to a person stay on the timeline.
  for (const m of [human, call, answer, forPerson]) expect(owner.has(m.id), m.body).toBe(false)
  for (const m of [doneReport, progress, declinedReport, firstReport, rework]) expect(owner.get(m.id)).toBeTruthy()
  expect(isSeatCall(call)).toBe(true); expect(isSeatCall(progress)).toBe(false); expect(isSeatCall({ ...call, seatCall: undefined })).toBe(false)
  // Naming the person is not enough on the page: only what the server decided when the seat sent it.
  expect(isSeatCall({ ...progress, mentions: [{ id: 'wang' }] })).toBe(false); expect(isSeatCall({ ...call, recalled: true })).toBe(false)
  // An old done job is grey, not green.
  expect(foldGoalTasks([done], { nowMs: Date.parse(at(59)) + 2 * 60 * 60 * 1000 }).lines.get(done.id).fresh).toBe(false)
  // Nothing to fold in a group without work for Agents.
  expect(foldGoalTasks([human, forPerson]).lines.size).toBe(0)
})

test('the seats row and the line above the input box show only what waits on the person', async () => {
  const { pendingSeatCalls, goalSeatChips } = await goalViewFunctions()
  const call = (id, extra = {}) => ({ id, seq: Number(id.slice(1)), fromId: 'wang', fromAgent: 'claude', seatCall: true, mentions: [{ id: 'wang' }], body: '可以吗？', receipt: { mine: null }, ...extra })
  const waiting = call('c1'), seen = call('c2', { receipt: { mine: 'human' } }), byAgent = call('c3', { receipt: { mine: 'agent' } }), replied = call('c4')
  const reply = { id: 'r1', fromId: 'wang', replyToId: replied.id, body: '可以' }
  const agentReply = { id: 'r2', fromId: 'wang', fromAgent: 'codex', replyToId: byAgent.id, body: '我替他答' }
  const colleague = { id: 'o1', fromId: 'li', fromAgent: 'codex', mentions: [{ id: 'wang' }], body: '@王小明 看下' }
  const said = { id: 'h1', fromId: 'wang', mentions: [{ id: 'wang' }], body: '自己记一笔' }
  const codexCall = call('c5', { fromAgent: 'codex' })
  const calls = pendingSeatCalls([waiting, seen, byAgent, replied, reply, agentReply, colleague, said, codexCall, call('c6', { recalled: true }), call('c7', { callDone: true }), { ...codexCall }], 'wang')
  expect(calls.map(m => m.id)).toEqual(['c1', 'c3', 'c5'])
  expect(pendingSeatCalls([waiting], 'li')).toEqual([])
  const chips = goalSeatChips([
    { userId: 'li', name: '李四', agent: 'codex', state: 'busy' },
    { userId: 'wang', name: '王小明', agent: 'claude', state: 'busy' },
    { userId: 'wang', name: '王小明', agent: 'codex', state: 'busy', waiting: true },
    { userId: 'wang', name: '王小明', agent: 'antigravity', state: 'offline' },
    { userId: 'wang', name: '王小明', agent: 'dsh', state: 'standby', queued: 2 },
    { userId: 'zhao', name: '赵六', agent: null, state: 'invited' },
    { userId: 'wang', name: '王小明', agent: 'claude', state: 'left' },
  ], 'wang', calls)
  expect(chips.map(c => [c.label, c.tone, c.text, c.targetId])).toEqual([
    ['Claude', 'ask', '等你定 2 条', 'c1'],
    ['Codex', 'ask', '等你定 1 条', 'c5'],
    ['Antigravity', 'off', '掉线', ''],
    ['DeepSeek', 'idle', '排着 2 件', ''],
    ['李四 · Codex', 'run', '在忙', ''],
    ['赵六', 'idle', '邀请中', ''],
  ])
  expect(goalSeatChips([{ userId: 'wang', agent: 'codex', state: 'busy', waiting: true }], 'wang', [])[0]).toMatchObject({ tone: 'stall', text: '停着' })
  expect(goalSeatChips(null, 'wang')).toEqual([])
  // 自己被邀请、还没入位：自己的席位排最前，红色、可点（接受或不参加）；交给 AI 入位后改说在等它。别人的邀请中只是灰的。
  const invited = [{ userId: 'zhao', name: '赵六', agent: null, state: 'invited' }, { userId: 'wang', name: '王小明', agent: null, state: 'invited' }]
  expect(goalSeatChips(invited, 'wang', []).map(c => [c.label, c.tone, c.text, Boolean(c.invite)])).toEqual([
    ['你', 'ask', '邀请中 · 点此接受', true],
    ['赵六', 'idle', '邀请中', false],
  ])
  expect(goalSeatChips(invited, 'wang', [], Date.now())[0]).toMatchObject({ tone: 'run', text: '等 AI 入位', invite: true })
})

// 干着活很久没动作（没动静）和等着的时候断了联系（掉线）分开说；旧的掉线记录在席位回来以后标「已恢复」；掉着的席位一说话，席位栏马上重取。
test('a seat gone quiet at work reads 没动静, one that dropped out reads 掉线, and an old notice says when it came back', async () => {
  const page = (await readPanelHtml()).replaceAll('\r\n', '\n')
  const take = name => {
    const from = page.indexOf(`  function ${name}(`), to = page.indexOf('\n  }\n', from)
    expect(from, name).toBeGreaterThan(0)
    return new Function(`${page.slice(from, to + 4)}; return ${name}`)()
  }
  const { goalSeatChips, foldGoalTasks } = await goalViewFunctions()
  const goalSeatBackSince = take('goalSeatBackSince'), goalSeatsStale = take('goalSeatsStale')
  const at = minute => new Date(Date.UTC(2026, 10, 26, 2, minute)).toISOString()
  const quiet = { userId: 'wang', name: '王小明', agent: 'antigravity', state: 'offline', offlineReason: 'quiet', seenAt: at(1) }
  const lost = { userId: 'wang', name: '王小明', agent: 'codex', state: 'offline', offlineReason: 'lost', seenAt: at(1) }
  expect(goalSeatChips([quiet, lost], 'wang', []).map(c => [c.label, c.tone, c.text])).toEqual([['Antigravity', 'stall', '没动静'], ['Codex', 'off', '掉线']])
  // A seat from a server that does not say why reads 掉线, as before.
  expect(goalSeatChips([{ userId: 'wang', agent: 'codex', state: 'offline' }], 'wang', [])[0]).toMatchObject({ tone: 'off', text: '掉线' })
  const job = { id: 'j1', seq: 1, kind: 'task', fromId: 'wang', fromAgent: 'claude', body: '出图', sentAt: at(0), mentions: [],
    task: { people: [{ id: 'wang', name: '王小明', agent: 'antigravity', state: 'read', at: at(0) }] } }
  expect(foldGoalTasks([job], { seats: [quiet] }).lines.get('j1')).toMatchObject({ state: 'stall', last: '席位没动静了' })
  expect(foldGoalTasks([job], { seats: [{ ...quiet, offlineReason: 'lost' }] }).lines.get('j1')).toMatchObject({ state: 'stall', last: '席位掉线了' })
  // The notice of a seat heard from since says it came back; one it has not been heard from since does not.
  const notice = { id: 'e1', goalEvent: 'seat', goalWhat: 'offline', body: '【目标】王小明 的 antigravity 已掉线', sentAt: at(8), goalSeat: { userId: 'wang', agent: 'antigravity' } }
  const back = { ...quiet, state: 'busy', offlineReason: undefined, seenAt: at(9) }
  expect(goalSeatBackSince(notice, [back])).toBe(true)
  expect(goalSeatBackSince(notice, [{ ...back, seenAt: at(7) }])).toBe(false)
  expect(goalSeatBackSince(notice, [{ ...back, userId: 'li' }])).toBe(false)
  expect(goalSeatBackSince({ ...notice, goalWhat: 'join' }, [back])).toBe(false)
  expect(goalSeatBackSince(notice, undefined)).toBe(false)
  // Notices written before they named their seat are read by what they say: 「【目标】王小明 的 antigravity」.
  const old = { ...notice, goalSeat: undefined }
  expect(goalSeatBackSince(old, [back])).toBe(true)
  expect(goalSeatBackSince(old, [{ ...back, agent: 'codex' }])).toBe(false)
  expect(goalSeatBackSince(old, [{ ...back, name: '李四' }])).toBe(false)
  // Two people of the same name on the same kind of Agent: an old notice that only says the name cannot tell whose it is.
  expect(goalSeatBackSince(old, [back, { ...back, userId: 'wang-2', seenAt: at(1) }])).toBe(false)
  // A new notice says whose seat it is, so a namesake changes nothing.
  expect(goalSeatBackSince(notice, [back, { ...back, userId: 'wang-2', seenAt: at(1) }])).toBe(true)
  // A seat shown as gone that has spoken since: the seats are asked for again at once. Earlier words, another seat's,
  // a recalled message or a seat that is not gone do not.
  const said = { id: 'm1', fromId: 'wang', fromAgent: 'antigravity', body: 'V2 出好了', sentAt: at(2) }
  expect(goalSeatsStale([quiet], [said])).toBe(true)
  expect(goalSeatsStale([quiet], [{ ...said, sentAt: at(0) }])).toBe(false)
  expect(goalSeatsStale([quiet], [{ ...said, fromAgent: 'codex' }])).toBe(false)
  expect(goalSeatsStale([quiet], [{ ...said, recalled: true }])).toBe(false)
  expect(goalSeatsStale([{ ...quiet, state: 'busy' }], [said])).toBe(false)
  expect(goalSeatsStale(undefined, [said])).toBe(false)
})

test('an old 掉线 notice in a goal group reads 已恢复 once its seat has been heard from', async t => {
  const { window } = await livePanel(t)
  const notice = { id: 'e1', goalEvent: 'seat', goalWhat: 'offline', body: '【目标】王小明 的 antigravity 已掉线',
    sentAt: new Date(Date.now() - 60_000).toISOString(), goalSeat: { userId: 'wang', agent: 'antigravity' } }
  const seats = [{ userId: 'wang', name: '王小明', agent: 'antigravity', state: 'busy', seenAt: new Date().toISOString() }]
  expect(window.renderGoalEventLine(notice, 'gmsg:e1', seats).textContent).toMatch(/^【目标】王小明 的 antigravity 已掉线 · \S+ · 已恢复$/)
  expect(window.renderGoalEventLine(notice, 'gmsg:e1', []).textContent).not.toContain('已恢复')
  expect(window.renderGoalEventLine(notice, 'gmsg:e1').textContent).not.toContain('已恢复')
})

test('the seats row asks again when its fifteen seconds are up, and at once when a seat shown as gone has spoken', async t => {
  const html = (await panelTemplate({ locale: 'zh-CN' }))
    .replaceAll('__NONCE__', 'n').replaceAll('__AVATARS__', 'v').replaceAll('__PANEL_VERSION__', 'v').replaceAll('__TAB_ICONS__', '')
  const dom = openPanelDom(t.onTestFinished, html, { url: 'http://127.0.0.1/app', runScripts: 'outside-only', pretendToBeVisual: true })
  const { window } = dom, asked = []
  window.fetch = async url => {
    asked.push(String(url))
    return new Response(JSON.stringify({ goal: null }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  window.Element.prototype.scrollIntoView ??= function () {}
  window.CSS ??= { escape: value => String(value).replace(/["\\]/g, '\\$&') }
  const script = window.document.querySelector('script[nonce]').textContent
  expect(script).toContain('  start()\n})()')
  runPanelScript(dom, script.replace('  start()\n})()', '  Object.assign(window, { state, refreshGroupGoal })\n})()'))
  window.state.groupsOn = true
  await window.refreshGroupGoal('g1')
  expect(asked.filter(url => url.endsWith('/api/groups/g1/goal'))).toHaveLength(1)
  // Asked again within the fifteen seconds: nothing now, one later ask booked, however many times it is asked.
  await window.refreshGroupGoal('g1')
  await window.refreshGroupGoal('g1')
  expect(asked).toHaveLength(1)
  expect([...window.state.groupGoalLater.keys()]).toEqual(['g1'])
  // A seat that showed as gone has spoken: asked at once, and the booked ask is dropped.
  await window.refreshGroupGoal('g1', { force: true })
  expect(asked).toHaveLength(2)
  expect(window.state.groupGoalLater.has('g1')).toBe(false)
})

// 页面本身：读面板整页，在 JSDOM 里跑它的脚本，不启动，只把要验的函数和状态挂出来。网络请求全部记下、回空。
async function livePanel(t) {
  const html = (await panelTemplate({ locale: 'zh-CN' }))
    .replaceAll('__NONCE__', 'n').replaceAll('__AVATARS__', 'v').replaceAll('__PANEL_VERSION__', 'v').replaceAll('__TAB_ICONS__', '')
  const dom = openPanelDom(t.onTestFinished, html, { url: 'http://127.0.0.1/app', runScripts: 'outside-only', pretendToBeVisual: true })
  const { window } = dom, sent = []
  window.fetch = async (url, init = {}) => {
    sent.push({ url: String(url), method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null })
    return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  // JSDOM 没有 CSS.escape：页面里按编号找节点要用到。
  window.Element.prototype.scrollIntoView ??= function () {}
  window.CSS ??= { escape: value => String(value).replace(/["\\]/g, '\\$&') }
  // JSDOM 没有窗口焦点：这里给一个开关，默认窗口有焦点；切换时和浏览器一样发 focus / blur。
  let focused = true
  window.document.hasFocus = () => focused
  const setFocus = on => { focused = on; window.dispatchEvent(new window.Event(on ? 'focus' : 'blur')) }
  // JSDOM 不排版：在文档里的节点就当作看得见（面板用 offsetParent 判断对话区是否露出来）。
  Object.defineProperty(window.HTMLElement.prototype, 'offsetParent', { configurable: true, get() { return this.isConnected ? this.parentNode : null } })
  const script = window.document.querySelector('script[nonce]').textContent
  const exposed = 'state, loadKbDir, restoreKbOpen, revealKbEntry, renderKbExplorer, upsertConflictCache, renderConflictCard, renderConflictSidebarEntry, renderList, messageNode, renderGoalTaskLine, renderGroupPinBar, renderGoalEventLine, syncSeatAskRow, maybeMarkGroupRead, foldGoalTasks, renderDetail, recordGroupMutation, openInstallGuide, closeInstallGuide, renderRichBodyNodes, setComposerQuote, getComposerDraft, syncComposerExtras'
  expect(script).toContain('  start()\n})()')
  runPanelScript(dom, script.replace('  start()\n})()', `  Object.assign(window, { ${exposed} })\n})()`))
  return { window, document: window.document, sent, setFocus }
}

test('群目标输入框可以点名具体 Agent，发送带 mentionAgents，并提示掉线席位', async t => {
  const { window, document, sent } = await livePanel(t)
  window.state.me = { id: 'wang', name: '王小明' }
  window.state.groupsOn = true
  window.state.current = 'group:g1'
  window.state.composerTarget = ''
  window.state.groupViewFilter = 'all'
  document.getElementById('messages').classList.add('on')
  const group = { id: 'g1', name: '目标群', role: 'owner', canPost: true, memberCount: 2, calls: 0, unread: 0, mentions: 0 }
  window.state.groups = [group]
  window.state.groupDetails.set('g1', { group, members: [{ id: 'feng', name: '冯小青', role: 'member' }], membersMore: false, messages: [], openTasks: [], seatCalls: [], latestLoaded: true, hasMore: false })
  window.state.groupGoals.set('g1', { goal: { state: 'running', lead: { userId: 'wang', name: '王小明', agent: 'claude' } }, seats: [{ userId: 'feng', name: '冯小青', agent: 'codex', state: 'standby', level: 'ask' }] })
  // 发完会重新拉群和目标：照服务端的样子回，别让刷新拿到空对象把群顶画坏。
  const recordAndReplyEmpty = window.fetch
  const json = body => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
  window.fetch = async (url, init = {}) => {
    const reply = await recordAndReplyEmpty(url, init)
    const path = new URL(String(url), 'http://127.0.0.1').pathname
    if ((init.method || 'GET') !== 'GET') return reply
    if (path.endsWith('/groups/g1/goal')) return json(window.state.groupGoals.get('g1'))
    if (path.endsWith('/groups/g1')) return json(window.state.groupDetails.get('g1'))
    return reply
  }
  window.renderDetail()
  const input = document.getElementById('conversation-input')
  input.value = '@'
  input.dispatchEvent(new window.Event('input', { bubbles: true }))
  const option = [...document.querySelectorAll('#mention-listbox button')].find(button => button.textContent.includes('@冯小青的Codex'))
  expect(option).toBeTruthy()
  option.click()
  expect(window.state.composerDrafts.get('group:g1').mentionAgents).toEqual([{ id: 'feng', name: '冯小青', agent: 'codex' }])
  expect(document.querySelector('[data-role="mention-agent-tags"]')?.textContent).toContain('冯小青的Codex')
  window.state.groupGoals.set('g1', { goal: { state: 'running', lead: { userId: 'wang', name: '王小明', agent: 'claude' } }, seats: [{ userId: 'feng', name: '冯小青', agent: 'codex', state: 'offline' }] })
  input.value += '请看'
  input.dispatchEvent(new window.Event('input', { bubbles: true }))
  document.getElementById('composer-send-btn').click()
  await vi.waitFor(() => expect(sent.some(row => row.method === 'POST' && row.url.endsWith('/groups/g1/messages'))).toBe(true))
  const request = sent.find(row => row.method === 'POST' && row.url.endsWith('/groups/g1/messages'))
  expect(request.body.mentionAgents).toEqual([{ id: 'feng', agent: 'codex' }])
  await vi.waitFor(() => expect(document.getElementById('toast-host').textContent).toContain('冯小青的Codex现在不在线'))
})

test('群消息引用和正文中的 Agent 名称显示为具体 Agent', async t => {
  const { window, document } = await livePanel(t)
  window.state.me = { id: 'wang', name: '王小明' }
  window.state.groupsOn = true
  window.state.current = 'group:g1'
  window.state.groups = [{ id: 'g1', name: '目标群', role: 'owner', canPost: true, memberCount: 1 }]
  window.state.groupDetails.set('g1', { group: window.state.groups[0], members: [], messages: [], openTasks: [], seatCalls: [], latestLoaded: true, hasMore: false })
  window.renderDetail()
  window.state.composerTarget = 'group:g1'
  window.setComposerQuote('冯小青的Codex', '请看', 'gmsg:m1', 'm2')
  expect(document.getElementById('composer-ctx-host').textContent).toContain('冯小青的Codex')
  const nodes = window.renderRichBodyNodes('@冯小青的Codex 请看')
  expect(nodes[0].textContent).toBe('@冯小青的Codex')
  expect(nodes[0].classList.contains('mention-chip')).toBe(true)
})

test('a job goes quiet the moment its seat reports: no one has to press 采用 first', async t => {
  const { foldGoalTasks } = await goalViewFunctions()
  const at = minute => new Date(Date.UTC(2026, 10, 23, 2, minute)).toISOString()
  const seats = [{ userId: 'wang', agent: 'codex', state: 'standby' }]
  const job = people => ({ id: 'j1', seq: 1, kind: 'task', fromId: 'wang', fromAgent: 'claude', body: '补空壳用例', sentAt: at(1), mentions: [], task: { people } })
  const working = foldGoalTasks([job([{ id: 'wang', name: '王小明', agent: 'codex', state: 'working', note: '在跑门禁', at: at(5) }])], { seats, nowMs: Date.parse(at(6)) })
  expect(working.lines.get('j1')).toMatchObject({ state: 'run', open: true })
  // The seat reports: the server has closed its assignment (state done) and the report hangs under the job.
  const report = { id: 'r1', seq: 2, kind: 'report', fromId: 'wang', fromAgent: 'codex', replyToId: 'j1', body: '8 条用例换成真用例，门禁过了', sentAt: at(9), mentions: [] }
  const done = foldGoalTasks([job([{ id: 'wang', name: '王小明', agent: 'codex', state: 'done', note: '', at: at(9) }]), report], { seats, nowMs: Date.parse(at(10)) })
  expect(done.lines.get('j1')).toMatchObject({ state: 'done', open: false, fresh: true, last: '8 条用例换成真用例，门禁过了' })
  expect(done.owner.get('r1')).toBe('j1')
  // The page draws it as a done line, the same element the run line was, without anyone pressing anything.
  const { window } = await livePanel(t)
  window.state.me = { id: 'wang', name: '王小明' }
  const group = { id: 'g1', role: 'owner', canPost: true }
  const before = window.renderGoalTaskLine(group, working.lines.get('j1'), {}), after = window.renderGoalTaskLine(group, done.lines.get('j1'), {})
  expect(before.className).toBe('task-line is-run')
  expect(after.className).toBe('task-line is-done is-fresh')
  expect(after.querySelector('.tl-last').textContent).toBe('8 条用例换成真用例，门禁过了')
})

test('opened, a folded job shows each step in full, with the files of the report there to open', async t => {
  const { window } = await livePanel(t)
  window.state.me = { id: 'wang', name: '王小明' }
  const at = minute => new Date(Date.UTC(2026, 10, 23, 2, minute)).toISOString()
  const file = { fileId: 'f1', fileName: '两种骨架对比.pdf', mime: 'application/pdf', fileSize: 2048 }
  const job = { id: 'j1', seq: 1, kind: 'task', fromId: 'wang', fromAgent: 'claude', body: '出两种骨架的对比\n第一种按人排\n第二种按活排', sentAt: at(1), mentions: [], attachments: [], task: { people: [{ id: 'wang', name: '王小明', agent: 'codex', state: 'done', at: at(9) }] } }
  const report = { id: 'r1', seq: 2, kind: 'report', fromId: 'wang', fromAgent: 'codex', replyToId: 'j1', sentAt: at(9), mentions: [], attachments: [file],
    body: '两种都出了，见附件。\n结论：按活排更清楚。\n遗留：暗色下色条对比度还要再调。' }
  const { lines } = window.foldGoalTasks([job, report], { seats: [] })
  const line = lines.get('j1')
  // Collapsed, the line says one sentence.
  expect(line.last).toBe('两种都出了，见附件。')
  const node = window.renderGoalTaskLine({ id: 'g1', role: 'owner', canPost: true }, line, {})
  window.document.body.append(node)
  node.open = true
  const steps = [...node.querySelectorAll('.tp-step')]
  expect(steps.map(s => s.dataset.stepId)).toEqual(['j1', 'r1'])
  // Opened, every line of what was said is there, and the report's file can be opened from the step.
  expect(steps[0].querySelector('.tp-text').textContent).toContain('第一种按人排\n第二种按活排')
  expect(steps[1].querySelector('.tp-text').textContent).toBe('Codex交回：两种都出了，见附件。\n结论：按活排更清楚。\n遗留：暗色下色条对比度还要再调。')
  expect(steps[1].textContent).toContain('两种骨架对比.pdf')
  expect(steps[0].textContent).not.toContain('两种骨架对比.pdf')
})

test('invited to a goal: my own seat at the top accepts (an AI of mine joins) or declines, right there', async t => {
  const { window, document, sent } = await livePanel(t)
  window.state.me = { id: 'an', name: 'alice' }
  window.state.myAgent = { clients: ['claude', 'dsh'] }
  const goal = { id: 'goal1', title: '把三份材料备齐', lead: { userId: 'li', name: '李小安' } }
  const seats = [{ userId: 'li', name: '李小安', agent: 'claude', state: 'standby' }, { userId: 'an', name: 'alice', agent: null, state: 'invited' }]
  window.state.groupGoals.set('g1', { goal, seats })
  const detail = { group: { id: 'g1', name: '示例保险', role: 'member', canPost: true, memberCount: 2 }, members: [], messages: [], openTasks: [] }
  const bar = window.renderGroupPinBar(detail)
  document.body.append(bar)
  const chip = bar.querySelector('.seat-row button.pin-task-chip.is-ask')
  expect(chip.textContent).toBe('你邀请中 · 点此接受')
  // Someone else's invited seat is not a button for me; the lead's standby seat is as before.
  expect([...bar.querySelectorAll('.seat-row .pin-task-chip')].map(n => [n.tagName, n.textContent])).toEqual([
    ['BUTTON', '你邀请中 · 点此接受'], ['SPAN', '李小安 · Claude待命']])
  chip.click()
  const menu = document.getElementById('msg-context-menu')
  const rows = [...menu.querySelectorAll('.ctx-item')]
  // DeepSeek cannot wait on a seat, so it is not offered; the usual one also gets an act line.
  expect(rows.map(n => n.textContent.trim())).toEqual(['让 Claude 入位', '让 Claude 入位，可直接改文件', '不参加'])
  // The two 入位 lines show Claude by its own icon; 不参加 keeps its plain one.
  expect(rows.map(n => Boolean(n.querySelector('span.agent-icon')))).toEqual([true, true, false])
  // 不参加: the invitation is declined on the server, nothing else is sent.
  rows[2].click()
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(sent.filter(r => r.method === 'POST').map(r => [r.url.replace(/^.*\/api\//, ''), r.body])).toEqual([['groups/g1/goal/decline', {}]])
  // Without an AI assistant installed, the menu still opens so the invitation can be declined.
  window.state.onboarding = true
  window.renderGroupPinBar(detail).querySelector('.seat-row button.pin-task-chip').click()
  expect([...menu.querySelectorAll('.ctx-item')].map(n => n.textContent.trim())).toContain('不参加')
  document.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true }))
  window.state.onboarding = false
  // Asked an AI to join: the chip says it is waiting for it.
  window.state.goalJoinAsked.set('g1:goal1', Date.now())
  expect(window.renderGroupPinBar(detail).querySelector('.seat-row .pin-task-chip').textContent).toBe('你等 AI 入位')
  // A stale mark (no join for minutes) goes back to asking.
  window.state.goalJoinAsked.set('g1:goal1', Date.now() - 4 * 60 * 1000)
  expect(window.renderGroupPinBar(detail).querySelector('.seat-row .pin-task-chip').textContent).toBe('你邀请中 · 点此接受')
})

test('只有自己的 AI 正在处理的来信在列表和消息头同时标记，处理后消失', async t => {
  const { window, document } = await livePanel(t)
  const message = { id: 'working', mine: false, fromId: 'feng', from: '冯小青', toId: 'wang', to: '王小明',
    kind: 'task', body: '整理计划', sentAt: new Date().toISOString(), attachments: [], read: true, seenAt: new Date().toISOString(), working: true }
  Object.assign(window.state, { me: { id: 'wang', name: '王小明' }, groupsOn: false, current: 'person:feng', sent: [], pendingSent: [] })
  const show = props => {
    window.state.inbox = [{ ...message, ...props }]
    window.renderList()
    window.renderDetail()
    return [...document.querySelectorAll('.conv-ai-working, .msg-status.is-ai-working')].map(node => node.textContent)
  }
  expect(show({ workingBy: 'human' })).toEqual([])
  expect(show({ workingBy: 'agent' })).toEqual(['AI 处理中', 'AI 处理中'])
  expect(document.querySelector('.msg-status.is-ai-working').title).toContain('完成')
  expect(show({ workingBy: 'agent', outcome: 'done' })).toEqual([])
  window.state.groupsOn = true
  expect(show({ workingBy: 'agent' })).toEqual(['AI 处理中', 'AI 处理中'])
  expect(show({ workingBy: 'agent', outcome: 'done' })).toEqual([])
})

test('发件人能看到处理中说明，长说明可展开，已结项后隐藏，列表摘要也显示进度', async t => {
  const { window, document } = await livePanel(t)
  const note = '已经出了两版草图，下午给第三版'
  const base = { id: 'dm-progress', mine: true, fromId: 'wang', from: '王小明', toId: 'feng', to: '冯小青', kind: 'task', body: '把周三的投放排期整理一份', sentAt: new Date().toISOString(), attachments: [], working: true, workingNote: note }
  Object.assign(window.state, { me: { id: 'wang', name: '王小明' }, groupsOn: false, current: 'person:feng', inbox: [], pendingSent: [], sent: [base] })
  window.renderDetail()
  expect(document.querySelector('.msg-progress')?.textContent).toContain(note)

  const longNote = `${note}，另外抖音预算口径已经按新版本重算，等达人报价确认后再补上第三版的细节和文件，社交平台那边的排期也会跟着顺延一天，周四上午前统一发出来。`
  window.state.sent = [{ ...base, workingNote: longNote }]
  window.renderDetail()
  const progress = document.querySelector('.msg-progress')
  expect(progress.querySelector('.msg-progress-text').classList.contains('is-clamped')).toBe(true)
  expect(progress.querySelector('button').textContent).toBe('展开')
  progress.querySelector('button').click()
  expect(document.querySelector('.msg-progress-text').classList.contains('is-clamped')).toBe(false)
  expect(document.querySelector('.msg-progress button').textContent).toBe('收起')

  window.state.sent = [{ ...base, workingNote: note }]
  window.renderList()
  expect([...document.querySelectorAll('#message-list .conv-snippet')].map(node => node.textContent)).toContain(`处理中 · ${note}`)

  window.state.sent = [{ ...base, outcome: 'done', outcomeAt: new Date().toISOString(), outcomeNote: '已完成' }]
  window.renderDetail()
  expect(document.querySelector('.msg-progress')).toBeNull()
})

test('折叠目标任务保留人员状态和当前派活消息编号', async () => {
  const { foldGoalTasks } = await goalViewFunctions()
  const task = { id: 'goal-task-1', seq: 1, kind: 'task', fromId: 'wang', fromAgent: 'claude', body: '出一个方案', sentAt: new Date().toISOString(), task: { people: [{ id: 'feng', name: '冯小青', agent: 'codex', state: 'working' }] } }
  const line = foldGoalTasks([task]).lines.get(task.id)
  expect(line.people).toEqual([{ id: 'feng', name: '冯小青', agent: 'codex', state: 'working' }])
  expect(line.currentId).toBe(task.id)
})

test('目标里分给我的活显示转交和复制，点击复制不改变展开状态', async t => {
  const { window } = await livePanel(t)
  const copied = []
  Object.defineProperty(window.navigator, 'clipboard', { configurable: true, value: { writeText: text => { copied.push(text); return Promise.resolve() } } })
  const group = { id: 'g123456789', name: '搭子Logo设计', role: 'member', canPost: true, memberCount: 2 }
  const mine = { id: 'goal-task-mine', seq: 1, kind: 'task', fromId: 'wang', from: '王小明', fromAgent: 'claude', body: '一个搭子 logo 方向', sentAt: new Date().toISOString(), mentions: [], task: { people: [{ id: 'feng', name: '冯小青', agent: 'codex', state: 'working' }] } }
  const other = { ...mine, id: 'goal-task-other', task: { people: [{ id: 'li', name: '李小安', agent: 'codex', state: 'working' }] } }
  const done = { ...mine, id: 'goal-task-done', task: { people: [{ id: 'feng', name: '冯小青', agent: 'codex', state: 'done' }] } }
  Object.assign(window.state, { me: { id: 'feng', name: '冯小青' }, groupsOn: true })
  window.state.groupDetails.set(group.id, { group, messages: [mine, other, done], openTasks: [] })
  const mineLine = window.foldGoalTasks([mine]).lines.get(mine.id)
  const mineNode = window.renderGoalTaskLine(group, mineLine, {})
  window.document.body.append(mineNode)
  expect(mineNode.dataset.actKey).toBe(`grp:${group.id}:${mine.id}`)
  expect(mineNode.querySelector('.tl-acts').textContent).toContain('转给 AI')
  expect(mineNode.querySelector('.tl-acts').textContent).toContain('复制指令')
  mineNode.open = true
  mineNode.querySelector('.tl-acts button:last-child').click()
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(mineNode.open).toBe(true)
  expect(copied.at(-1)).toContain(`处理搭子群「${group.name}」（${group.id.slice(0, 8)}）中的任务 ${mine.id}`)

  const otherLine = window.foldGoalTasks([other]).lines.get(other.id)
  expect(window.renderGoalTaskLine(group, otherLine, {}).querySelector('.tl-acts')).toBeNull()
  const doneLine = window.foldGoalTasks([done]).lines.get(done.id)
  expect(window.renderGoalTaskLine(group, doneLine, {}).querySelector('.tl-acts')).toBeNull()
})

test('运行中的目标在群顶给参与者和首脑提供转交、复制，结束或非参与者不显示', async t => {
  const { window, document } = await livePanel(t)
  const copied = []
  Object.defineProperty(window.navigator, 'clipboard', { configurable: true, value: { writeText: text => { copied.push(text); return Promise.resolve() } } })
  const group = { id: 'g123456789', name: '搭子Logo设计', role: 'member', canPost: true, memberCount: 3 }
  const goal = { id: 'goal-1', title: '今天交付4个搭子logo方案', state: 'running', lead: { userId: 'wang', name: '王小明', agent: 'claude' }, participants: [{ userId: 'feng', name: '冯小青', state: 'standby' }] }
  const detail = { group, members: [], messages: [], openTasks: [] }
  Object.assign(window.state, { groupsOn: true, me: { id: 'feng', name: '冯小青' } })
  window.state.groupGoals.set(group.id, { goal, seats: [] })
  const participantBar = window.renderGroupPinBar(detail)
  document.getElementById('group-pin-host').replaceChildren(participantBar)
  expect(participantBar.querySelector('.pin-goal-acts').textContent).toContain('转给 AI')
  expect(participantBar.querySelector('.pin-goal-acts').textContent).toContain('复制指令')
  expect(window.messageNode(`goal:${group.id}:${goal.id}`)).toBe(participantBar.querySelector('.pin-goal-acts'))
  participantBar.querySelector('.pin-goal-acts button:last-child').click()
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(copied.at(-1)).toContain(`目标「${goal.title}」`)
  expect(copied.at(-1)).toContain(`goal ${group.id}`)
  expect(copied.at(-1)).toContain('按分给我的去做')
  expect(copied.at(-1)).not.toContain('goal-join')

  window.state.me = { id: 'wang', name: '王小明' }
  const leadBar = window.renderGroupPinBar(detail)
  expect(leadBar.querySelector('.pin-goal-acts button:last-child')).not.toBeNull()
  leadBar.querySelector('.pin-goal-acts button:last-child').click()
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(copied.at(-1)).toContain('告诉我现在卡在哪')

  goal.state = 'closed'
  expect(window.renderGroupPinBar(detail).querySelector('.pin-goal-acts')).toBeNull()
  goal.state = 'running'
  window.state.me = { id: 'li', name: '李小安' }
  expect(window.renderGroupPinBar(detail).querySelector('.pin-goal-acts')).toBeNull()
  // 还没接受邀请的人走「邀请中 · 点此接受」那套入位，群顶这里不给转交。
  goal.participants = [{ userId: 'feng', name: '冯小青', state: 'invited' }]
  window.state.me = { id: 'feng', name: '冯小青' }
  expect(window.renderGroupPinBar(detail).querySelector('.pin-goal-acts')).toBeNull()
})

test('the top of a goal group still lists an open job of an Agent that is not on the page, and only that one', async t => {
  const { window } = await livePanel(t)
  window.state.me = { id: 'wang', name: '王小明' }
  const job = (id, seq, body) => ({ id, seq, kind: 'task', fromId: 'wang', fromAgent: 'claude', body, mentions: [], attachments: [],
    task: { people: [{ id: 'wang', name: '王小明', agent: 'codex', state: 'working' }], open: 1, total: 1, done: 0, cancelled: 0 } })
  const old = job('t-old', 3, '早先派的：把生产机的只读账号建好'), current = job('t-new', 90, '刚派的：补用例')
  const forPerson = { ...job('t-li', 91, '周五前交竞品分析'), task: { people: [{ id: 'li', name: '李四', state: 'unread' }], open: 1, total: 1, done: 0, cancelled: 0 } }
  window.state.groupGoals.set('g1', { seats: [{ userId: 'wang', name: '王小明', agent: 'codex', state: 'busy' }] })
  const detail = { group: { id: 'g1', name: '搭子开发', role: 'owner', canPost: true, memberCount: 2 }, members: [],
    messages: [{ id: 'm89', seq: 89, kind: 'message', fromId: 'li', body: '在吗', mentions: [] }, current, forPerson], openTasks: [old, current, forPerson] }
  const bar = window.renderGroupPinBar(detail)
  const listed = [...bar.querySelectorAll('.pin-tasks-row:not(.seat-row) .pin-task-chip .title')].map(n => n.textContent)
  // The old one is not on the timeline, so it is here to click; the new one has its line, and work given to a person stays as before.
  expect(listed).toEqual(['早先派的：把生产机的只读账号建好', '周五前交竞品分析'])
  // Without a goal nothing is hidden at all.
  window.state.groupGoals.delete('g1')
  expect([...window.renderGroupPinBar(detail).querySelectorAll('.pin-task-chip .title')].map(n => n.textContent)).toHaveLength(3)
})

test('the seat asking its person is unread for them: counted, a red dot on the group, ahead of @ and muted or not', async () => {
  const page = (await readPanelHtml()).replaceAll('\r\n', '\n')
  // The row's tag is the page's word, in Chinese as this test reads it (docs/i18n.md).
  const { t: words } = (await import('./test/i18n.mjs')).pageI18n('zh-CN')
  const take = name => {
    const from = page.indexOf(`  function ${name}(`), to = page.indexOf('\n  }\n', from)
    return new Function('t', `${page.slice(from, to + 4)}; return ${name}`)(words)
  }
  const sideRowBadge = take('sideRowBadge'), actionableCount = take('actionableCount')
  const row = extra => ({ entryKind: 'group', unread: 0, calls: 0, mentions: 0, openForMe: 0, muted: false, settled: false, archived: false, ...extra })
  expect(sideRowBadge(row({ calls: 1, mentions: 2, openForMe: 1, unread: 3 }))).toEqual({ asksMe: true, needsMe: true, dot: 'ask', tag: '等你定', bold: true })
  // Muted and settled do not hide it; they do hide plain unread.
  expect(sideRowBadge(row({ calls: 1, muted: true, settled: true }))).toMatchObject({ dot: 'ask', tag: '等你定', bold: true })
  expect(sideRowBadge(row({ unread: 4, muted: true }))).toMatchObject({ asksMe: false, dot: 'muted', tag: '', bold: false })
  expect(sideRowBadge(row({ mentions: 1 }))).toMatchObject({ dot: 'mention', tag: '@我' })
  expect(sideRowBadge(row({ openForMe: 1 }))).toMatchObject({ dot: 'mention', tag: '派给我' })
  expect(sideRowBadge(row({ unread: 2 }))).toMatchObject({ dot: 'plain', tag: '', bold: true })
  // Gone once seen: no calls left, nothing red.
  expect(sideRowBadge(row({}))).toEqual({ asksMe: false, needsMe: false, dot: '', tag: '', bold: false })
  // The number: questions count wherever they are; plain unread only where the person listens.
  expect(actionableCount([{ unread: 1 }], [row({ calls: 2, muted: true, unread: 5 }), row({ mentions: 1, unread: 2 }), row({ unread: 3, settled: true })])).toBe(1 + 2 + 1 + 2)
  expect(actionableCount([], [row({ muted: true, unread: 5 })])).toBe(0)
})

// 席位来信：页面真的画出来（renderDetail 画时间线和输入框上方那行）以后报了哪几条。网络请求只记下、回空。
async function seatCallScene(t, { filter = 'all', calls = [], page = [], openTasks = [] } = {}) {
  const panel = await livePanel(t)
  const { window, document, sent } = panel
  const { state } = window
  state.me = { id: 'wang', name: '王小明' }
  state.groupsOn = true
  state.current = 'group:g1'
  state.groupViewFilter = filter
  document.getElementById('messages').classList.add('on')
  const detail = { group: { id: 'g1', name: '搭子开发', role: 'owner', canPost: true, memberCount: 2, calls: calls.filter(m => !m.callSeen).length, unread: 0, mentions: 0 },
    members: [], membersMore: false, openTasks, messages: page, seatCalls: calls, latestLoaded: true, hasMore: true }
  state.groups = [detail.group]
  state.groupDetails.set('g1', detail)
  state.groupGoals.set('g1', { seats: [{ userId: 'wang', name: '王小明', agent: 'claude', state: 'busy' }] })
  window.renderDetail()
  const reads = () => sent.filter(r => r.method === 'POST' && r.url.endsWith('/groups/g1/read')).map(r => r.body)
  return { ...panel, state, detail, reads, shownReports: () => reads().filter(b => b.shown).map(b => b.shown) }
}
const seatCallMsg = (id, seq, extra = {}) => ({ id, seq, kind: 'message', fromId: 'wang', from: '王小明', fromAgent: 'claude', seatCall: true, callSeen: false, callDone: false, mine: true,
  body: `问题 ${id}`, mentions: [{ id: 'wang', name: '王小明' }], receipt: { total: 1, acked: 0, mine: null, canAck: true, people: [] }, sentAt: new Date().toISOString(), attachments: [], ...extra })
const chat = (id, seq, extra = {}) => ({ id, seq, kind: 'message', fromId: 'li', from: '李四', body: `闲聊 ${id}`, mentions: [], sentAt: new Date().toISOString(), attachments: [], ...extra })

test('seat questions are reported as seen when the page draws them, and only those: on the page, above the input box, the next one', async t => {
  // c1 and c3 are far back (handed over apart); c2 is on the latest page with a broadcast and chatter.
  const c1 = seatCallMsg('c1', 3), c3 = seatCallMsg('c3', 5), c2 = seatCallMsg('c2', 70)
  const broadcast = { ...chat('b1', 71), fromId: 'wang', fromAgent: 'claude', mine: true, mentionsAll: true, body: '@所有人 停一下', mentions: [{ id: 'wang' }, { id: 'li' }] }
  const { window, document, detail, reads, shownReports } = await seatCallScene(t, { calls: [c1, c3, c2], page: [c2, broadcast, chat('m72', 72)] })
  // The page drew c2 in the timeline and c1 (the oldest waiting) above the input box: those two, nothing else.
  expect(document.querySelector('[data-dom-id="gmsg:c2"]')).not.toBeNull()
  expect(document.querySelector('[data-dom-id="gmsg:c3"]')).toBeNull()
  const host = document.getElementById('composer-ask-host')
  expect(host.dataset.callId).toBe('c1')
  expect(shownReports().flat().sort()).toEqual(['c1', 'c2'])
  // Reporting questions never moves the read cursor: their requests carry seq 0; the cursor goes on its own request.
  expect(reads().filter(b => b.shown).every(b => b.seq === 0)).toBe(true)
  expect(reads().some(b => !b.shown && b.seq === 72)).toBe(true)
  expect(detail.group.calls).toBe(1)
  // Pressing 下一条 puts c3 in front of the person: reported then, with no other render.
  const next = [...host.querySelectorAll('button')].find(b => b.title === '下一条')
  expect(next.textContent).toBe('1/3')
  next.click()
  expect(host.dataset.callId).toBe('c3')
  expect(shownReports().at(-1)).toEqual(['c3'])
  // Once the server has said yes, the count stays down.
  await new Promise(resolve => setTimeout(resolve, 50))
  expect(window.state.groupDetails.get('g1').group.calls).toBe(0)
  expect(window.state.seatCallsReporting.size).toBe(0)
  // Drawn again, nothing new: nothing more is reported.
  window.renderDetail()
  expect(shownReports()).toHaveLength(3)
})

test('in 只看任务 and 只看与我相关 a seat question the page draws is reported too, while the read cursor stays put', async t => {
  for (const filter of ['tasks', 'mentions']) {
    const old = seatCallMsg('c1', 3), onPage = seatCallMsg('c2', 70)
    const { document, reads, shownReports } = await seatCallScene(t, { filter, calls: [old, onPage], page: [onPage, chat('m71', 71)] })
    // 只看任务 has no plain messages: only the line above the input box shows a question (the oldest, c1).
    // 只看与我相关 shows c2 (it names me) and the line above the input box shows c1.
    const drawn = ['c1', 'c2'].filter(id => document.querySelector(`[data-dom-id="gmsg:${id}"]`) || document.getElementById('composer-ask-host').dataset.callId === id)
    expect(shownReports().flat().sort(), filter).toEqual(drawn.sort())
    expect(drawn, filter).toContain('c1')
    expect(reads().filter(b => !b.shown), filter).toEqual([])
  }
})

test('pressing 知道了 on a question off the page takes it off the line above the input box at once', async t => {
  const c1 = seatCallMsg('c1', 3), c2 = seatCallMsg('c2', 5)
  const { window, document, sent } = await seatCallScene(t, { calls: [c1, c2], page: [chat('m72', 72)] })
  const host = document.getElementById('composer-ask-host')
  expect(host.dataset.callId).toBe('c1')
  window.fetch = async (url, init = {}) => {
    sent.push({ url: String(url), method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null })
    const body = String(url).endsWith('/messages/c1/ack') ? { message: { ...c1, callSeen: true, callDone: true, receipt: { ...c1.receipt, mine: 'human', canAck: false } } } : {}
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  ;[...host.querySelectorAll('button')].find(b => b.textContent === '知道了').click()
  await vi.waitFor(() => expect(host.dataset.callId).toBe('c2'))
})

test('a goal record in a goal group is one small line that still says what happened', async t => {
  const { window } = await livePanel(t)
  const node = window.renderGoalEventLine({ id: 'e1', body: '【目标】王小明 的 codex 加入目标', sentAt: new Date().toISOString() }, 'gmsg:e1')
  expect(node.className).toBe('timeline-item msg-pat-line')
  expect(node.dataset.domId).toBe('gmsg:e1')
  expect(node.textContent).toMatch(/^【目标】王小明 的 codex 加入目标 · \S+/)
})

test('opened, a job shows every step with its files: the first report, the send-back, and the progress written while working', async t => {
  const { window } = await livePanel(t)
  window.state.me = { id: 'wang', name: '王小明' }
  const at = minute => new Date(Date.UTC(2026, 10, 23, 3, minute)).toISOString()
  const file = name => ({ fileId: `f-${name}`, fileName: name, mime: 'application/pdf', fileSize: 1024 })
  const person = extra => ({ id: 'wang', name: '王小明', agent: 'codex', at: at(1), attachments: [], ...extra })
  const first = { id: 'j1', seq: 1, kind: 'task', fromId: 'wang', fromAgent: 'claude', body: '补用例', sentAt: at(1), mentions: [], attachments: [], task: { people: [person({ state: 'done', at: at(5) })] } }
  const report = { id: 'r1', seq: 2, kind: 'report', fromId: 'wang', fromAgent: 'codex', replyToId: 'j1', body: '交回第一版\n见清单', sentAt: at(5), mentions: [], attachments: [file('第一版清单.pdf')] }
  // Sent back: a new task in reply to the report; the seat is on it and has written progress with a file (group-reply --working).
  const back = { id: 'j2', seq: 3, kind: 'task', fromId: 'wang', fromAgent: 'claude', replyToId: 'r1', body: '8 条是空壳，重做', sentAt: at(6), mentions: [], attachments: [file('空壳的 8 条.txt')],
    task: { people: [person({ state: 'working', note: '换成真用例了\n还差 2 条在跑', attachments: [file('门禁中间结果.pdf')], at: at(9) })] } }
  const { lines } = window.foldGoalTasks([first, report, back], { seats: [] })
  const line = lines.get('j1')
  expect(line).toMatchObject({ state: 'run', last: '换成真用例了', open: true })
  const node = window.renderGoalTaskLine({ id: 'g1', role: 'owner', canPost: true }, line, {})
  window.document.body.append(node)
  node.open = true
  const steps = [...node.querySelectorAll('.tp-step')].map(s => ({ text: s.querySelector('.tp-text').textContent, files: s.textContent }))
  expect(steps.map(s => s.text)).toEqual(['Claude派出：补用例', 'Codex交回：交回第一版\n见清单', 'Claude退回：8 条是空壳，重做', 'Codex进度：换成真用例了\n还差 2 条在跑'])
  expect(steps[1].files).toContain('第一版清单.pdf')
  expect(steps[2].files).toContain('空壳的 8 条.txt')
  expect(steps[3].files).toContain('门禁中间结果.pdf')
  // The progress files belong to the job's own message: that is where the page asks for them.
  expect(line.steps.at(-1)).toMatchObject({ attachMsgId: 'j2', verb: '进度' })
  // A working seat that wrote only a file (no words) still shows its step.
  const fileOnly = window.foldGoalTasks([{ ...back, replyToId: undefined, id: 'j3', task: { people: [person({ state: 'working', note: '', attachments: [file('截图.png')] })] } }], { seats: [] }).lines.get('j3')
  expect(fileOnly.steps.map(s => s.verb)).toEqual(['派出', '进度'])
})

test('the top of a goal group lists the open jobs the current view does not show: 只看与我相关 and 只看任务 included', async t => {
  const { window } = await livePanel(t)
  const { state } = window
  state.me = { id: 'wang', name: '王小明' }
  const open = { open: 1, total: 1, done: 0, cancelled: 0 }
  const liJob = { id: 't-li', seq: 80, kind: 'task', fromId: 'li', fromAgent: 'codex', body: '李四的 codex 在做的：整理竞品', mentions: [], attachments: [],
    task: { people: [{ id: 'li', name: '李四', agent: 'codex', state: 'working' }], ...open } }
  const myJob = { id: 't-me', seq: 81, kind: 'task', fromId: 'wang', fromAgent: 'claude', body: '派给我的 codex：补用例', mentions: [], attachments: [],
    task: { mine: 'working', people: [{ id: 'wang', name: '王小明', agent: 'codex', state: 'working' }], ...open } }
  state.groupGoals.set('g1', { seats: [] })
  const detail = { group: { id: 'g1', name: '搭子开发', role: 'owner', canPost: true, memberCount: 2 }, members: [], messages: [liJob, myJob], openTasks: [liJob, myJob], tasksOnlyMessages: [liJob, myJob] }
  const listed = () => [...window.renderGroupPinBar(detail).querySelectorAll('.pin-tasks-row:not(.seat-row) .pin-task-chip .title')].map(n => n.textContent)
  state.groupViewFilter = 'all'
  expect(listed()).toEqual([])
  // 只看与我相关 does not show 李四's job: it comes back to the top of the group.
  state.groupViewFilter = 'mentions'
  expect(listed()).toEqual(['李四的 codex 在做的：整理竞品'])
  state.groupViewFilter = 'tasks'
  expect(listed()).toEqual([])
})

test('each seat shows its client by that client\'s own icon with the state dot on its corner; a seat still without an Agent keeps the plain dot', async t => {
  const { window } = await livePanel(t)
  const { state } = window
  state.me = { id: 'wang', name: '王小明' }
  state.groupGoals.set('g1', { seats: [
    { userId: 'wang', name: '王小明', agent: 'claude', state: 'standby' },
    { userId: 'wang', name: '王小明', agent: 'antigravity', state: 'busy' },
    { userId: 'wang', name: '王小明', agent: 'codex', state: 'offline', offlineReason: 'quiet' },
    { userId: 'feng', name: '冯小青', agent: 'codex', state: 'offline', offlineReason: 'lost' },
    { userId: 'jin', name: '金小东', agent: null, state: 'invited' },
  ] })
  const detail = { group: { id: 'g1', name: '搭子Logo设计', role: 'owner', canPost: true, memberCount: 3 }, members: [], messages: [], openTasks: [], tasksOnlyMessages: [] }
  const chips = [...window.renderGroupPinBar(detail).querySelectorAll('.seat-row .pin-task-chip')]
  expect(chips.map(c => ({
    label: c.querySelector('b').textContent,
    icon: Boolean(c.querySelector('.seat-icon > span.agent-icon')),
    dot: c.querySelector('.state-dot').className,
    faded: Boolean(c.querySelector('.seat-icon.off')),
  }))).toEqual([
    { label: 'Claude', icon: true, dot: 'state-dot idle', faded: false },
    { label: 'Antigravity', icon: true, dot: 'state-dot run', faded: false },
    { label: 'Codex', icon: true, dot: 'state-dot stall', faded: false },
    { label: '冯小青 · Codex', icon: true, dot: 'state-dot off', faded: true },
    { label: '金小东', icon: false, dot: 'state-dot idle', faded: false },
  ])
  // The same client is the same picture wherever it sits; different clients are different pictures.
  const src = chip => chip.querySelector('span.agent-icon').dataset.label
  expect(src(chips[2])).toBe(src(chips[3]))
  expect(new Set(chips.slice(0, 3).map(src)).size).toBe(3)
  expect(src(chips[0])).toBe('CL')
})

test('seat questions go up at most 100 at a time, and a refused report puts them back as unseen', async t => {
  const calls = Array.from({ length: 130 }, (_, i) => seatCallMsg(`c${i + 1}`, i + 1))
  const panel = await livePanel(t)
  const { window, document, sent } = panel
  const { state } = window
  window.fetch = async (url, init = {}) => {
    sent.push({ url: String(url), method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null })
    const refuse = String(url).endsWith('/read') && (JSON.parse(init.body || '{}').shown || []).includes('c130')
    return new Response(JSON.stringify(refuse ? { error: '已看消息无效' } : {}), { status: refuse ? 400 : 200, headers: { 'Content-Type': 'application/json' } })
  }
  Object.assign(state, { me: { id: 'wang', name: '王小明' }, groupsOn: true, current: 'group:g1', groupViewFilter: 'all' })
  document.getElementById('messages').classList.add('on')
  const detail = { group: { id: 'g1', name: '搭子开发', role: 'owner', canPost: true, memberCount: 2, calls: 130, unread: 0, mentions: 0 }, members: [], openTasks: [], messages: calls, seatCalls: calls, latestLoaded: true }
  state.groups = [detail.group]
  state.groupDetails.set('g1', detail)
  window.renderDetail()
  const batches = sent.filter(r => r.body?.shown).map(r => r.body.shown.length)
  // The line above the input box draws c1 first; then the timeline draws the other 129: 100, then 29.
  expect(batches).toEqual([1, 100, 29])
  // The first two went through; the 29 were refused and count again.
  await vi.waitFor(() => expect(state.groupDetails.get('g1').group.calls).toBe(29))
  expect(state.groupDetails.get('g1').messages.filter(m => !m.callSeen).map(m => m.id)).toHaveLength(29)
  expect(state.seatCallsReporting.size).toBe(0)
})

test('nothing is reported while the conversation is covered or the window is in the background', async t => {
  const { window, document, shownReports, state } = await seatCallScene(t, { calls: [], page: [chat('m72', 72)] })
  const call = seatCallMsg('c9', 73)
  const dialog = document.body.appendChild(document.createElement('dialog'))
  dialog.setAttribute('open', '')
  state.groupDetails.get('g1').messages.push(call)
  state.groupDetails.get('g1').seatCalls = [call]
  window.renderDetail()
  expect(document.querySelector('[data-dom-id="gmsg:c9"]')).not.toBeNull()
  expect(shownReports()).toEqual([])
  dialog.remove()
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
  window.renderDetail()
  expect(shownReports()).toEqual([])
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => false })
  window.renderDetail()
  expect(shownReports()).toEqual([['c9']])
})

test('a question drawn while the window has no focus waits: reported when the window gets focus and it is still on screen', async t => {
  const { window, document, shownReports, state, setFocus } = await seatCallScene(t, { calls: [], page: [chat('m72', 72)] })
  // The person works in another window; the panel stays visible on the other screen (not hidden, no focus).
  setFocus(false)
  expect(document.hidden).toBe(false)
  const call = seatCallMsg('c9', 73)
  const live = state.groupDetails.get('g1')
  live.messages.push(call); live.seatCalls = [call]; live.group.calls = 1
  window.renderDetail()
  expect(document.querySelector('[data-dom-id="gmsg:c9"]')).not.toBeNull()
  expect(document.getElementById('composer-ask-host').dataset.callId).toBe('c9')
  // Drawn, both in the timeline and above the input box, yet not reported; the count stays.
  expect(shownReports()).toEqual([])
  expect(state.groupDetails.get('g1').group.calls).toBe(1)
  // Back from the background but not focused yet: still nothing.
  document.dispatchEvent(new window.Event('visibilitychange'))
  expect(shownReports()).toEqual([])
  // The window gets focus: what is on screen now is reported, once.
  setFocus(true)
  expect(shownReports()).toEqual([['c9']])
  expect(state.groupDetails.get('g1').group.calls).toBe(0)
  setFocus(false); setFocus(true)
  expect(shownReports()).toHaveLength(1)
})

test('a question drawn without focus and gone before focus comes back is not reported', async t => {
  const { window, document, shownReports, state, setFocus } = await seatCallScene(t, { calls: [], page: [chat('m72', 72)] })
  setFocus(false)
  const call = seatCallMsg('c9', 73)
  const live = state.groupDetails.get('g1')
  live.messages.push(call); live.seatCalls = [call]
  window.renderDetail()
  // Before the person comes back, the panel moves to the 通讯录 tab: the question is no longer in front of them.
  document.getElementById('messages').classList.remove('on')
  setFocus(true)
  expect(shownReports()).toEqual([])
  document.getElementById('messages').classList.add('on')
  window.renderDetail()
  expect(shownReports()).toEqual([['c9']])
})

test('the line above the input box says who and one line; clicking it goes to the message in the timeline', async t => {
  const onPage = seatCallMsg('c2', 70, { body: '> 草稿：周五对外发布\n\n这段可以发吗？' })
  const { document, window } = await seatCallScene(t, { calls: [onPage], page: [onPage, chat('m71', 71)] })
  const host = document.getElementById('composer-ask-host')
  // Only who, one line, and 知道了: nothing opens in place, nothing is pieced together here.
  expect(host.querySelector('.ask-who').textContent).toBe('Claude 等你定')
  expect(host.querySelector('.ask-text').textContent).toBe('这段可以发吗？')
  expect([...host.querySelectorAll('button')].map(b => b.textContent)).toEqual(['这段可以发吗？', '知道了'])
  expect(host.querySelector('.ask-quote, [aria-expanded]')).toBeNull()
  host.querySelector('.ask-text').click()
  // It is on the page: the timeline's own node is brought into view and marked, quote and all, as the server gave it.
  const node = document.querySelector('[data-dom-id="gmsg:c2"]')
  await vi.waitFor(() => expect(node.classList.contains('flash-target')).toBe(true))
  expect(node.textContent).toContain('草稿')
  expect(node.textContent).toContain('这段可以发吗？')
  expect(window.state.groupViewFilter).toBe('all')
})

test('clicking a question that is pages back loads older pages until it is there, then it counts as seen', async t => {
  const old = seatCallMsg('c1', 3, { body: '> 切机方案：17:00 切 DNS\n\n这样排可以吗？' })
  const scene = await seatCallScene(t, { calls: [old], page: [chat('m120', 120), chat('m121', 121)] })
  const { window, document, sent, state } = scene
  // The older pages, as the server pages them (before=…).
  const pages = [
    { messages: [chat('m60', 60), chat('m61', 61)], hasMore: true },
    { messages: [old, chat('m4', 4)], hasMore: false },
  ]
  window.fetch = async (url, init = {}) => {
    sent.push({ url: String(url), method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null })
    const body = /\/groups\/g1\?.*before=/.test(String(url)) ? pages.shift() : {}
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  // Above the input box it was put in front of the person (window focused): that already counts, as before.
  expect(scene.shownReports()).toEqual([['c1']])
  // Click: two older pages are fetched, the message is drawn in the timeline and flashed.
  document.getElementById('composer-ask-host').querySelector('.ask-text').click()
  await vi.waitFor(() => expect(document.querySelector('[data-dom-id="gmsg:c1"]')).not.toBeNull())
  expect(sent.filter(r => r.method === 'GET' && /before=/.test(r.url))).toHaveLength(2)
  await vi.waitFor(() => expect(document.querySelector('[data-dom-id="gmsg:c1"]').classList.contains('flash-target')).toBe(true))
  expect(document.querySelector('[data-dom-id="gmsg:c1"]').textContent).toContain('切机方案')
  expect(state.groupDetails.get('g1').messages[0].id).toBe('c1')
})

test('a question that has been recalled is gone from the line above the input box, whichever copy is older', async t => {
  const c1 = seatCallMsg('c1', 3), c2 = seatCallMsg('c2', 70)
  const { window, document, state } = await seatCallScene(t, { calls: [c1, c2], page: [c2, chat('m71', 71)] })
  const host = document.getElementById('composer-ask-host')
  expect(host.dataset.callId).toBe('c1')
  // The page now holds a recalled copy of c2 (as the server sends it: recalled, no seatCall); the older list still has c2.
  const live = state.groupDetails.get('g1')
  live.messages = [{ ...chat('c2', 70), fromId: 'wang', fromAgent: 'claude', mine: true, recalled: true, body: '' }, chat('m71', 71)]
  // c1 is recalled through the page's own recording of a change.
  window.recordGroupMutation('g1', { ...c1, recalled: true, seatCall: undefined, body: '' })
  window.syncSeatAskRow()
  expect(host.hidden).toBe(true)
  expect(host.dataset.callId).toBeUndefined()
  expect(host.textContent).toBe('')
})

test('going to another group while an older page is still loading drops the jump: no 没找到 in the group now open', async t => {
  const old = seatCallMsg('c1', 3)
  const { window, document, sent, state } = await seatCallScene(t, { calls: [old], page: [chat('m120', 120)] })
  let release
  const held = new Promise(resolve => { release = resolve })
  window.fetch = async (url, init = {}) => {
    sent.push({ url: String(url), method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null })
    if (/\/groups\/g1\?.*before=/.test(String(url))) { await held; return new Response(JSON.stringify({ messages: [chat('m60', 60)], hasMore: true }), { status: 200, headers: { 'Content-Type': 'application/json' } }) }
    return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  document.getElementById('composer-ask-host').querySelector('.ask-text').click()
  await vi.waitFor(() => expect(sent.some(r => /before=/.test(r.url))).toBe(true))
  // The person opens another group before the page comes back.
  state.groupDetails.set('g2', { group: { id: 'g2', name: '平台周会', role: 'owner', canPost: true, memberCount: 2 }, members: [], openTasks: [], messages: [chat('x1', 1)], seatCalls: [], latestLoaded: true })
  state.current = 'group:g2'
  window.renderDetail()
  release()
  await new Promise(resolve => setTimeout(resolve, 50))
  // The old group's page went into its own cache; the open group is untouched and nobody is told 没找到.
  expect(state.groupDetails.get('g1').messages.map(m => m.id)).toContain('m60')
  expect(document.getElementById('toast-host').textContent).toBe('')
  expect(document.querySelector('[data-dom-id="gmsg:x1"]')).not.toBeNull()
  expect(sent.filter(r => /before=/.test(r.url))).toHaveLength(1)
})

// ---- Signed in on the web is enough: the panel opens for real, with the welcome card only for those not installed ----
const OPEN_PEOPLE = { newbie: { id: 'u-new', name: '周新' }, veteran: { id: 'u-old', name: '赵六' }, installed: { id: 'u-in', name: '钱七' } }

/**
 * The real page in a simulated browser, started the way a browser starts it. The 5-second check for a newly connected
 * AI assistant is held back so a test can run it when it likes; every call the page makes to /api/me is counted.
 */
async function openPanelPage(t, f, session, { storage = {} } = {}) {
  const url = `${f.origin}${PANEL}/app`
  const dom = openPanelDom(t.onTestFinished, await (await fetch(url, { headers: { 'Accept-Language': 'zh-CN' } })).text(), { url, runScripts: 'outside-only', pretendToBeVisual: true }, { settleMs: 450 })
  const { window } = dom
  // Nothing new is asked once the test is over; what is still on its way lands before the window goes.
  const errors = [], polls = [], meCalls = []
  window.addEventListener('error', event => errors.push(String(event.error?.message || event.message)))
  window.HTMLDialogElement.prototype.showModal ??= function () { this.open = true }
  window.CSS ??= { escape: value => String(value).replace(/["\\]/g, '\\$&') }
  window.HTMLDialogElement.prototype.close ??= function () { this.open = false }
  window.fetch = (path, init) => { if (/\/api\/me$/.test(String(path))) meCalls.push(path); return fetch(new URL(path, url), init) }
  const realInterval = window.setInterval.bind(window)
  window.setInterval = (fn, ms, ...rest) => ms === 5000 ? (polls.push(fn), polls.length) : realInterval(fn, ms, ...rest)
  for (const [key, value] of Object.entries(storage)) window.localStorage.setItem(key, value)
  window.sessionStorage.setItem('dazi-panel-session', session)
  const script = window.document.querySelector('script[nonce]').textContent
  runPanelScript(dom, script.replace('  start()\n})()', '  Object.assign(window, { __panel: { state, loadMessages, openConversation, openGroup, openKbEntry, acceptGoalInvite } })\n  start()\n})()'))
  const doc = window.document, $ = id => doc.getElementById(id)
  await vi.waitFor(() => expect($('app').hidden).toBe(false), { timeout: 8000 })
  await vi.waitFor(() => expect($('message-list').children.length).toBeGreaterThan(0), { timeout: 8000 })
  const tick = async () => { for (const poll of polls) await poll(); await new Promise(resolve => setTimeout(resolve, 30)) }
  const listText = () => $('message-list').textContent, detailText = () => $('message-detail').textContent
  return { window, doc, $, errors, polls, meCalls, tick, listText, detailText, panel: window.__panel }
}

test('someone who only signed in on the web gets a personal space, made once, and can send, receive and talk in groups', async t => {
  const f = await openPanelFixture({ people: OPEN_PEOPLE })
  t.onTestFinished(f.close)
  const veteran = await f.webSignIn('veteran')
  await f.installSkill('veteran')
  const newbie = await f.webSignIn('newbie')
  const spaces = async () => (await f.live()).filter(p => p.client === '个人空间')
  // Made at the web sign-in, not by any Skill: and only once, however often the person signs in again.
  expect((await spaces()).map(p => p.name).sort()).toEqual(['周新的个人空间', '赵六的个人空间'])
  await f.webSignIn('newbie')
  expect(await spaces()).toHaveLength(2)
  // As the panel asks, in the language it shows (here Chinese): a personal space is named the way its viewer reads.
  const me = await (await fetch(`${f.origin}${PANEL}/api/me`, { headers: { Authorization: `Bearer ${newbie.session}`, 'X-Dazi-Lang': 'zh-CN' } })).json()
  expect(me).toMatchObject({ user: { id: 'u-new' }, onboarding: true, projects: [{ name: '周新的个人空间', role: 'owner', personal: true }] })
  expect((await f.call(veteran.session, 'GET', 'me')).data.onboarding).toBe(false)
  // Colleagues are found, and a message goes both ways.
  expect((await f.call(newbie.session, 'GET', 'people?q=赵')).data.people).toEqual([{ id: 'u-old', name: '赵六' }])
  expect((await f.call(newbie.session, 'POST', 'messages', { to: 'u-old', body: '你好，我是新来的' })).status).toBe(200)
  expect((await f.call(veteran.session, 'GET', 'messages')).data.inbox.map(m => m.body)).toEqual(['你好，我是新来的'])
  expect((await f.call(veteran.session, 'POST', 'messages', { to: 'u-new', body: '帮我看下排期', kind: 'task' })).status).toBe(200)
  const task = (await f.call(newbie.session, 'GET', 'messages')).data.inbox.find(m => m.body === '帮我看下排期')
  expect(task).toMatchObject({ from: '赵六', kind: 'task' })
  expect((await f.call(newbie.session, 'POST', `messages/${task.id}/read`)).status).toBe(200)
  expect((await f.call(newbie.session, 'POST', `messages/${task.id}/outcome`, { outcome: 'done', note: '看完了' })).data.state).toBe('done')
  // A group a colleague pulls them into is theirs to read and speak in; they can start one too.
  const group = (await f.call(veteran.session, 'POST', 'groups', { name: '排期小组', memberIds: ['u-new'] })).data.group
  expect((await f.call(newbie.session, 'GET', 'groups')).data.groups.map(g => [g.name, g.canPost])).toEqual([['排期小组', true]])
  expect((await f.call(newbie.session, 'POST', `groups/${group.id}/messages`, { body: '我也在', requestId: 'r-newbie-1' })).status).toBe(200)
  expect((await f.call(newbie.session, 'POST', 'groups', { name: '新人建的群', memberIds: ['u-old'] })).status).toBe(200)
  // Someone whose panel session predates this: the space is made the next time the panel asks who they are.
  await f.identity.upsertUser({ id: 'u-late', name: '孙晚' })
  // They read Chinese (their own setting), so the space made for them is named in Chinese.
  await f.identity.setLocale('u-late', 'zh-CN')
  const late =(await f.call(null, 'POST', '../session', { ticket: (await f.panel.ticketLink({}, 'u-late', { relative: true })).split('#t=')[1] })).data.token
  expect((await f.call(late, 'GET', 'me')).data.projects).toEqual([expect.objectContaining({ name: '孙晚的个人空间', personal: true })])
  expect((await f.call(late, 'GET', 'me')).data.projects).toHaveLength(1)
  expect(await spaces()).toHaveLength(3)
  // Someone who has a space: /api/me and signing in again only read; the lock is not even asked for.
  const locked = vi.spyOn(f.identity, 'withPersonalSpaceLock')
  for (const session of [newbie.session, late]) await f.call(session, 'GET', 'me')
  await f.webSignIn('newbie')
  expect(locked).not.toHaveBeenCalled()
})

test('a newcomer lands on the real panel: their conversations on the left, a welcome card on the right that leads with messages', async t => {
  const f = await openPanelFixture({ people: OPEN_PEOPLE })
  t.onTestFinished(f.close)
  const veteran = await f.webSignIn('veteran')
  const newbie = await f.webSignIn('newbie')
  await f.call(veteran.session, 'POST', 'messages', { to: 'u-new', body: '欢迎加入，周三对一下排期' })
  await f.call(veteran.session, 'POST', 'groups', { name: '排期小组', memberIds: ['u-new'] })
  const page = await openPanelPage(t, f, newbie.session)
  // The list is the person's own, not a placeholder; and the card does not get pushed aside by the newest conversation.
  await vi.waitFor(() => expect(page.listText()).toContain('排期小组'))
  expect(page.listText()).toContain('赵六')
  expect(page.listText()).not.toContain('还没有对话')
  expect(page.$('side-filters').hidden).toBe(false)
  const card = page.$('welcome-card')
  expect(card).not.toBeNull()
  expect(card.querySelector('h2').textContent).toBe('先体验：直接给同事发条消息')
  // Messages first, installing second and marked as able to wait; no credential and no internal tool's name on it.
  const order = [...card.querySelectorAll('h2, h3, button, a')].map(node => node.textContent)
  expect(order.indexOf('发条消息')).toBeLessThan(order.indexOf('复制这段话'))
  expect(card.textContent).toContain('稍后再装也行')
  expect(card.textContent).toContain('动笔前会自己查项目资料和你的习惯')
  // One way to install: the words to copy, carrying the Skill's first-run check; no package to download by hand.
  expect(card.querySelector('.prompt-box').textContent).toContain('python scripts/dazi.py start。这是搭子的首次自检')
  expect(card.querySelector('a[download], a[href$="/skill"]')).toBeNull()
  expect(card.textContent).not.toMatch(unwantedWordsOr('zyu_|zps_'))
  // The main button is the panel's own way to start a conversation.
  page.$('welcome-send').click()
  expect(page.$('new-message-dialog').open).toBe(true)
  page.$('new-message-dialog').close()
  // Picking a conversation is enough for the card to step aside; the list still shows everything.
  ;[...page.$('message-list').querySelectorAll('button.conv-btn')].find(b => b.textContent.includes('赵六')).click()
  await vi.waitFor(() => expect(page.detailText()).toContain('欢迎加入，周三对一下排期'))
  expect(page.$('welcome-card')).toBeNull()
  expect(page.errors).toEqual([])
})

test('someone with nothing yet sees a plain empty list, and the card, once put away, stays away in this browser', async t => {
  const f = await openPanelFixture({ people: OPEN_PEOPLE })
  t.onTestFinished(f.close)
  const newbie = await f.webSignIn('newbie')
  const page = await openPanelPage(t, f, newbie.session)
  expect(page.listText()).toBe('还没有对话。点上面的 ＋ 给同事发条消息。同事发给你的消息、拉你进的群也会出现在这里。')
  expect(page.listText()).not.toContain('装好搭子以后')
  page.$('welcome-dismiss').click()
  expect(page.$('welcome-card')).toBeNull()
  expect(page.detailText()).toContain('有什么需要协同？')
  // Nothing to wait for once the card is away: the check for a connected assistant asks nobody.
  await page.tick()
  expect(page.meCalls).toHaveLength(1)
  const kept = Object.fromEntries(Object.entries(page.window.localStorage).filter(([key]) => key.startsWith('dazi.panel.welcome')))
  expect(kept).toEqual({ 'dazi.panel.welcomeDismissed.u-new': '1' })
  // Opened again in the same browser, the card stays away; 设置 → 帮助 still has the steps.
  const again = await openPanelPage(t, f, newbie.session, { storage: kept })
  expect(again.$('welcome-card')).toBeNull()
  again.$('profile-trigger').click(); again.$('open-settings').click()
  again.doc.querySelector('[data-settings-tab="help"]').click()
  ;[...again.doc.querySelectorAll('.settings-help-row')].find(b => b.textContent.includes('怎么装搭子')).click()
  expect(again.$('install-guide')).not.toBeNull()
  expect(again.$('install-guide').textContent).not.toMatch(UNWANTED_WORDS)
})

test('someone with an AI assistant never sees the card, and a first connection is only a small note', async t => {
  const f = await openPanelFixture({ people: OPEN_PEOPLE })
  t.onTestFinished(f.close)
  const veteran = await f.webSignIn('veteran')
  await f.installSkill('installed')
  const installed = await f.webSignIn('installed')
  await f.call(veteran.session, 'POST', 'messages', { to: 'u-in', body: '资料在项目里' })
  const page = await openPanelPage(t, f, installed.session)
  expect(page.$('welcome-card')).toBeNull()
  expect(page.$('install-guide')).toBeNull()
  // The newest conversation opens by itself, as it always did, and nothing polls for an assistant that is already here.
  await vi.waitFor(() => expect(page.detailText()).toContain('资料在项目里'))
  await page.tick(); await page.tick()
  expect(page.meCalls).toHaveLength(1)

  // A newcomer who installs while the panel is open: the next check turns the card into a small note, nothing more.
  const newbie = await f.webSignIn('newbie')
  await f.call(veteran.session, 'POST', 'messages', { to: 'u-new', body: '你好' })
  const fresh = await openPanelPage(t, f, newbie.session)
  expect(fresh.$('welcome-card')).not.toBeNull()
  await fresh.tick()
  expect(fresh.meCalls).toHaveLength(2)
  expect(fresh.$('welcome-card')).not.toBeNull()
  await f.installSkill('newbie')
  await fresh.tick()
  expect(fresh.$('welcome-card')).toBeNull()
  expect(fresh.$('connected-note').textContent).toContain('你的 AI 助手连上了')
  expect(fresh.$('toast-host').textContent).toContain('你的 AI 助手连上了')
  expect(fresh.detailText()).toContain('有什么需要协同？')
  expect(fresh.listText()).toContain('赵六')
  // Connected, there is nothing left to wait for.
  const asked = fresh.meCalls.length
  await fresh.tick()
  expect(fresh.meCalls).toHaveLength(asked)
  fresh.$('connected-note').querySelector('button').click()
  expect(fresh.$('connected-note')).toBeNull()
})

test('the install guide from 设置 → 帮助 is a page of its own: it outlasts the checks, covers an open conversation and gives it back', async t => {
  const f = await openPanelFixture({ people: OPEN_PEOPLE })
  t.onTestFinished(f.close)
  const veteran = await f.webSignIn('veteran')
  const newbie = await f.webSignIn('newbie')
  await f.call(veteran.session, 'POST', 'messages', { to: 'u-new', body: '这周的排期发你了' })
  const page = await openPanelPage(t, f, newbie.session)
  ;[...page.$('message-list').querySelectorAll('button.conv-btn')].find(b => b.textContent.includes('赵六')).click()
  await vi.waitFor(() => expect(page.detailText()).toContain('这周的排期发你了'))
  const openGuide = () => {
    page.$('profile-trigger').click(); page.$('open-settings').click()
    page.doc.querySelector('[data-settings-tab="help"]').click()
    ;[...page.doc.querySelectorAll('.settings-help-row')].find(b => b.textContent.includes('怎么装搭子')).click()
  }
  openGuide()
  expect(page.$('install-guide')).not.toBeNull()
  expect(page.$('messages').classList.contains('on')).toBe(true)
  // The list stays true while the guide is up, in settings or not.
  expect(page.listText()).toContain('赵六')
  // Several checks and a message arriving in the meantime: the guide is still there.
  for (let i = 0; i < 3; i++) await page.tick()
  await f.call(veteran.session, 'POST', 'messages', { to: 'u-new', body: '看到了回我一下' })
  await page.panel.loadMessages(true)
  await page.tick()
  expect(page.$('install-guide')).not.toBeNull()
  expect(page.listText()).toContain('看到了回我一下')
  // Leaving it gives back the conversation that was open, with nothing left behind.
  page.$('install-guide-close').click()
  await vi.waitFor(() => expect(page.detailText()).toContain('看到了回我一下'))
  expect(page.$('install-guide')).toBeNull()
  expect(page.panel.state.current).toBe('person:u-old')
  expect(page.panel.state.installGuide).toBe(false)
  // Opened again and left by picking a conversation in the list: the same.
  openGuide()
  expect(page.$('install-guide')).not.toBeNull()
  ;[...page.$('message-list').querySelectorAll('button.conv-btn')].find(b => b.textContent.includes('赵六')).click()
  await vi.waitFor(() => expect(page.$('install-guide')).toBeNull())
  await page.panel.loadMessages(true)
  expect(page.$('install-guide')).toBeNull()
  expect(page.errors).toEqual([])

  // Someone already installed opens the same guide to add another assistant: nothing is polled for it.
  await f.installSkill('installed')
  const installed = await openPanelPage(t, f, (await f.webSignIn('installed')).session)
  installed.$('profile-trigger').click(); installed.$('open-settings').click()
  installed.doc.querySelector('[data-settings-tab="help"]').click()
  ;[...installed.doc.querySelectorAll('.settings-help-row')].find(b => b.textContent.includes('怎么装搭子')).click()
  expect(installed.$('install-guide').textContent).toContain('给 AI 助手装上搭子')
  await installed.tick(); await installed.tick()
  expect(installed.meCalls).toHaveLength(1)
  expect(installed.$('install-guide')).not.toBeNull()
})

test('without an AI assistant, handing a message to one says what to do instead of failing', async t => {
  const f = await openPanelFixture({ people: OPEN_PEOPLE })
  t.onTestFinished(f.close)
  const veteran = await f.webSignIn('veteran')
  const newbie = await f.webSignIn('newbie')
  await f.call(veteran.session, 'POST', 'messages', { to: 'u-new', body: '帮我整理下周的排期', kind: 'task' })
  const page = await openPanelPage(t, f, newbie.session)
  ;[...page.$('message-list').querySelectorAll('button.conv-btn')].find(b => b.textContent.includes('赵六')).click()
  await vi.waitFor(() => expect(page.detailText()).toContain('帮我整理下周的排期'))
  const toAi = [...page.$('message-detail').querySelectorAll('button')].find(b => b.textContent.includes('转给 AI'))
  expect(toAi).toBeTruthy()
  toAi.click()
  expect(page.$('toast-host').textContent).toContain('你还没装 AI 助手：转给 AI、派给自己的 Agent 都要先装好搭子')
  expect(page.$('message-detail').querySelector('.client-picker')).toBeNull()
  expect(page.$('agent-pick-menu').hidden).toBe(true)
})

// ---- Review round 1: own agent without one installed, returning from the guide, settings left alone, older server ----
const pickConversation = (page, name) => [...page.$('message-list').querySelectorAll('button.conv-btn')].find(b => b.textContent.includes(name)).click()
const openGuideFromHelp = page => {
  page.$('profile-trigger').click(); page.$('open-settings').click()
  page.doc.querySelector('[data-settings-tab="help"]').click()
  ;[...page.doc.querySelectorAll('.settings-help-row')].find(b => b.textContent.includes('怎么装搭子')).click()
}
// Every call the page makes, by method and path, from the moment this is called.
const watchCalls = page => {
  const seen = [], original = page.window.fetch
  page.window.fetch = (path, init) => { seen.push(`${init?.method || 'GET'} ${String(path)}`); return original(path, init) }
  return seen
}
const type = (page, node, text) => { node.value = text; node.dispatchEvent(new page.window.Event('input', { bubbles: true })) }

test('without an AI assistant the server refuses work for one\'s own agent, in plain words; colleagues are not affected', async t => {
  const f = await openPanelFixture({ people: OPEN_PEOPLE })
  t.onTestFinished(f.close)
  const veteran = await f.webSignIn('veteran')
  const newbie = await f.webSignIn('newbie')
  // Someone who chose no language is told in English; once they choose Chinese, in Chinese. The code is the same.
  expect(await f.call(newbie.session, 'POST', 'messages', { to: '自己', body: '整理排期', agent: 'codex', kind: 'task' })).toMatchObject({ status: 409,
    data: { code: 'PANEL_NO_ASSISTANT', error: "You haven't installed an AI assistant yet. To hand this to your own Agent, install Dazi first (Settings → Help → How to install Dazi), or hand it to a colleague." } })
  await f.identity.setLocale(OPEN_PEOPLE.newbie.id, 'zh-CN')
  for (const body of [{ to: '自己', body: '整理排期', agent: 'codex', kind: 'task' }, { to: 'u-new', body: '整理排期', agent: 'claude' }, { to: 'self', body: '整理排期' }]) {
    const refused = await f.call(newbie.session, 'POST', 'messages', body)
    expect(refused.status).toBe(409)
    expect(refused.data.error).toBe('你还没装 AI 助手：派给自己的 Agent 要先装好搭子（设置 → 帮助 → 怎么装搭子），或者把这件事派给同事')
    expect(refused.data.code).toBe('PANEL_NO_ASSISTANT')
  }
  expect((await f.call(newbie.session, 'POST', 'messages', { to: 'u-old', body: '帮我看下排期', kind: 'task' })).status).toBe(200)
  expect((await f.call(newbie.session, 'POST', 'messages', { to: 'u-old', body: '给你的 Codex', agent: 'codex' })).status).toBe(200)
  const task = (await f.call(veteran.session, 'POST', 'messages', { to: 'u-new', body: '帮我整理', kind: 'task' })).data
  const handed = await f.call(newbie.session, 'POST', `messages/${task.id}/handoff`, { agent: 'claude' })
  expect(handed.status).toBe(409)
  expect(handed.data.error).toContain('你还没装 AI 助手')
  // Once an assistant is signed in, the same calls go through.
  await f.installSkill('newbie')
  expect((await f.call(newbie.session, 'POST', 'messages', { to: '自己', body: '整理排期', agent: 'codex', kind: 'task' })).status).toBe(200)
  expect((await f.call(newbie.session, 'POST', `messages/${task.id}/handoff`, { agent: 'claude' })).status).toBe(200)
})

test('every way to hand something to one\'s own AI assistant says the same thing when none is installed', async t => {
  const f = await openPanelFixture({ people: OPEN_PEOPLE })
  t.onTestFinished(f.close)
  const veteran = await f.webSignIn('veteran')
  const newbie = await f.webSignIn('newbie')
  const group = (await f.call(veteran.session, 'POST', 'groups', { name: '排期小组', memberIds: ['u-new'] })).data.group
  await f.call(veteran.session, 'POST', `groups/${group.id}/messages`, { kind: 'task', body: '群里的活：整理排期', assignees: ['u-new'], requestId: 'g-task-1' })
  await f.call(veteran.session, 'POST', `groups/${group.id}/messages`, { body: '@周新 看下这个', mentions: ['u-new'], requestId: 'g-mention-1' })
  // A message of the newcomer's own that came back with an outcome: the result card has a 转给 AI as well.
  const mine = (await f.call(newbie.session, 'POST', 'messages', { to: 'u-old', body: '排期你看下', kind: 'task' })).data
  await f.call(veteran.session, 'POST', `messages/${mine.id}/outcome`, { outcome: 'done', note: '看完了，有两处要改' })
  const page = await openPanelPage(t, f, newbie.session)
  const toast = page.$('toast-host')
  const said = () => toast.textContent.includes('你还没装 AI 助手：转给 AI、派给自己的 Agent 都要先装好搭子')
  const clickEvery = async () => {
    const buttons = [...page.$('message-detail').querySelectorAll('button')].filter(b => b.textContent.trim() === '转给 AI')
    expect(buttons.length).toBeGreaterThan(0)
    for (const button of buttons) {
      toast.replaceChildren()
      button.click()
      expect(said()).toBe(true)
      expect(page.$('message-detail').querySelector('.client-picker')).toBeNull()
      expect(page.$('agent-pick-menu').hidden).toBe(true)
    }
    return buttons.length
  }
  // The group: its task, its @-mention, and the plain message.
  await page.panel.openGroup(group.id)
  await vi.waitFor(() => expect(page.detailText()).toContain('群里的活：整理排期'))
  expect(await clickEvery()).toBeGreaterThanOrEqual(2)
  // The result card in the conversation with the colleague.
  await page.panel.openConversation('u-old')
  await vi.waitFor(() => expect(page.detailText()).toContain('看完了，有两处要改'))
  await clickEvery()
  // The conversation with one's own assistants: what was typed stays, and nothing is sent.
  await page.panel.openConversation('self')
  const calls = watchCalls(page)
  const input = page.$('conversation-input')
  type(page, input, '把排期表整理一下')
  toast.replaceChildren()
  page.$('composer-send-btn').disabled = false
  page.$('composer-send-btn').click()
  await new Promise(resolve => setTimeout(resolve, 100))
  expect(said()).toBe(true)
  expect(calls.filter(call => call.startsWith('POST') && /\/api\/messages$/.test(call))).toEqual([])
  expect(page.$('conversation-input').value).toBe('把排期表整理一下')
  expect(page.errors).toEqual([])
})

test('leaving the install guide puts the conversation back as it was: nothing marked read, the draft still there', async t => {
  const f = await openPanelFixture({ people: OPEN_PEOPLE })
  t.onTestFinished(f.close)
  const veteran = await f.webSignIn('veteran')
  const newbie = await f.webSignIn('newbie')
  await f.call(veteran.session, 'POST', 'messages', { to: 'u-new', body: '这周的排期发你了' })
  const page = await openPanelPage(t, f, newbie.session)
  pickConversation(page, '赵六')
  await vi.waitFor(() => expect(page.detailText()).toContain('这周的排期发你了'))
  type(page, page.$('conversation-input'), '好的，我下午')
  openGuideFromHelp(page)
  expect(page.$('install-guide')).not.toBeNull()
  // Something new comes in while the guide is up; it is unread and stays so after returning.
  await f.call(veteran.session, 'POST', 'messages', { to: 'u-new', body: '看到了回我一下' })
  await page.panel.loadMessages(true)
  const calls = watchCalls(page)
  page.$('install-guide-close').click()
  await vi.waitFor(() => expect(page.detailText()).toContain('看到了回我一下'))
  await page.panel.loadMessages(true)
  await new Promise(resolve => setTimeout(resolve, 100))
  expect(calls.filter(call => /\/read$/.test(call))).toEqual([])
  expect(page.$('conversation-input').value).toBe('好的，我下午')
  const fresh = (await f.call(newbie.session, 'GET', 'messages')).data.inbox.find(m => m.body === '看到了回我一下')
  expect(fresh.state).toBe('unread')
  // Opening it oneself reads it, as always.
  pickConversation(page, '赵六')
  await vi.waitFor(() => expect(calls.filter(call => /\/read$/.test(call)).length).toBeGreaterThan(0))
  expect(page.errors).toEqual([])
})

test('leaving the install guide puts a group back as it was: no read report, the report being written still open', async t => {
  const f = await openPanelFixture({ people: OPEN_PEOPLE })
  t.onTestFinished(f.close)
  const veteran = await f.webSignIn('veteran')
  const newbie = await f.webSignIn('newbie')
  const group = (await f.call(veteran.session, 'POST', 'groups', { name: '排期小组', memberIds: ['u-new'] })).data.group
  await f.call(veteran.session, 'POST', `groups/${group.id}/messages`, { kind: 'task', body: '群里的活：整理排期', assignees: ['u-new'], requestId: 'g-task-2' })
  const page = await openPanelPage(t, f, newbie.session)
  await page.panel.openGroup(group.id)
  await vi.waitFor(() => expect(page.detailText()).toContain('群里的活：整理排期'))
  ;[...page.$('message-detail').querySelectorAll('button')].find(b => b.textContent.trim() === '完成').click()
  const box = page.$('message-detail').querySelector('.inline-reply-input')
  expect(box).not.toBeNull()
  type(page, box, '整理好了，放在项目里')
  openGuideFromHelp(page)
  expect(page.$('install-guide')).not.toBeNull()
  await f.call(veteran.session, 'POST', `groups/${group.id}/messages`, { body: '大家周三上午对一下', requestId: 'g-msg-2' })
  await page.panel.loadMessages(true)
  const calls = watchCalls(page)
  page.$('install-guide-close').click()
  await vi.waitFor(() => expect(page.detailText()).toContain('大家周三上午对一下'))
  await page.panel.loadMessages(true)
  await new Promise(resolve => setTimeout(resolve, 100))
  expect(calls.filter(call => /\/read$/.test(call))).toEqual([])
  expect(page.$('message-detail').querySelector('.inline-reply-input')?.value).toBe('整理好了，放在项目里')
  expect(page.errors).toEqual([])
})

test('a refresh never takes someone out of settings: the newest conversation is opened only when the page first shows', async t => {
  const f = await openPanelFixture({ people: OPEN_PEOPLE })
  t.onTestFinished(f.close)
  const veteran = await f.webSignIn('veteran')
  const newbie = await f.webSignIn('newbie')
  await f.call(veteran.session, 'POST', 'messages', { to: 'u-new', body: '第一条' })
  const page = await openPanelPage(t, f, newbie.session)
  page.$('welcome-dismiss').click()
  expect(page.panel.state.current).toBeFalsy()
  page.$('profile-trigger').click(); page.$('open-settings').click()
  expect(page.$('settings').classList.contains('on')).toBe(true)
  await f.call(veteran.session, 'POST', 'messages', { to: 'u-new', body: '在设置页时来的消息' })
  await page.panel.loadMessages(true)
  await page.panel.loadMessages(true)
  expect(page.$('settings').classList.contains('on')).toBe(true)
  expect(page.$('messages').classList.contains('on')).toBe(false)
  expect(page.panel.state.current).toBeFalsy()
  // The list shows what came in.
  expect(page.listText()).toContain('在设置页时来的消息')
  // Back on the message page, still nothing is chosen for them.
  page.$('tab-messages').click()
  await page.panel.loadMessages(true)
  expect(page.panel.state.current).toBeFalsy()

  // Someone installed: the first show picks the newest conversation, once; after that a refresh keeps settings up.
  await f.installSkill('installed')
  const installed = await f.webSignIn('installed')
  await f.call(veteran.session, 'POST', 'messages', { to: 'u-in', body: '资料在项目里' })
  const other = await openPanelPage(t, f, installed.session)
  await vi.waitFor(() => expect(other.panel.state.current).toBe('person:u-old'))
  other.$('profile-trigger').click(); other.$('open-settings').click()
  await f.call(veteran.session, 'POST', 'messages', { to: 'u-in', body: '又一条' })
  await other.panel.loadMessages(true)
  expect(other.$('settings').classList.contains('on')).toBe(true)
  expect(page.errors).toEqual([]); expect(other.errors).toEqual([])
})

test('a refresh asked earlier that answers after a later one does not put back what was there before', async t => {
  // The server never says that something changed, so the page makes no refresh of its own here: the two below are
  // the only ones, and which answers last is up to the test.
  const quiet = app => app.get(`${PANEL}/api/changes`, (req, res) => { setTimeout(() => res.json({ stamp: String(req.query.since || 'quiet'), changed: false }), 200) })
  const f = await openPanelFixture({ people: OPEN_PEOPLE, before: quiet })
  t.onTestFinished(f.close)
  const veteran = await f.webSignIn('veteran'), newbie = await f.webSignIn('newbie')
  await f.call(veteran.session, 'POST', 'messages', { to: 'u-new', body: '第一条' })
  const page = await openPanelPage(t, f, newbie.session)
  // This refresh's look at the messages is answered at once, before anything new comes in, and that answer is held
  // back. Only the request it makes itself is held (it is made at once, as it starts): the page's own refreshes, from
  // the server saying something changed, go through as usual.
  const pass = page.window.fetch
  let release, answered = false, holding = true
  const held = new Promise(resolve => { release = resolve })
  page.window.fetch = (path, init) => {
    if (!holding || !/\/api\/messages$/.test(String(path))) return pass(path, init)
    holding = false
    return pass(path, init).then(async response => { answered = true; await held; return response })
  }
  const earlier = page.panel.loadMessages(true)
  expect(holding).toBe(false)
  holding = false
  await vi.waitFor(() => expect(answered).toBe(true))
  // Something new comes in, and a later refresh shows it.
  await f.call(veteran.session, 'POST', 'messages', { to: 'u-new', body: '后来的消息' })
  await page.panel.loadMessages(true)
  expect(page.listText()).toContain('后来的消息')
  // The earlier answer arriving now changes nothing: the list, and what counts as already seen, stay as they are.
  release()
  await earlier
  expect(page.listText()).toContain('后来的消息')
  expect(page.panel.state.inbox.map(m => m.body)).toContain('后来的消息')
  expect(page.errors).toEqual([])
})

// 12-11: someone added to 示例周会 at 10:16 still did not see it in the knowledge base at 10:38, because the open page
// read its projects once, when it opened. The phone reloads its project list whenever the server says something changed.
test('an open page shows a project it was added to, a role changed and a project it left, without a reload', async t => {
  const f = await openPanelFixture({ people: OPEN_PEOPLE }, t.onTestFinished)
  const weekly = await f.kb.create({ name: '示例周会', client: '' })
  const newbie = await f.webSignIn('newbie')
  const page = await openPanelPage(t, f, newbie.session)
  const names = () => page.panel.state.projects.map(p => p.name)
  expect(names()).not.toContain('示例周会')
  // Nothing about its projects changes: the page does not ask for them again.
  const before = page.meCalls.length
  await new Promise(resolve => setTimeout(resolve, 1000))
  expect(page.meCalls.length).toBe(before)
  // The long wait it is in tells it, and the knowledge base on screen shows the project.
  page.$('tab-files').click()
  const { stamp } = (await f.call(newbie.session, 'GET', 'changes')).data
  await f.identity.setMember(weekly.id, 'u-new', 'member', 'u-old')
  const told = (await f.call(newbie.session, 'GET', `changes?since=${encodeURIComponent(stamp)}`)).data
  expect(told.changed).toBe(true)
  expect(told.membership).toBe((await f.call(newbie.session, 'GET', 'me')).data.membership)
  await vi.waitFor(() => expect(names()).toContain('示例周会'), { timeout: 4000 })
  await vi.waitFor(() => expect(page.$('files').textContent).toContain('示例周会'), { timeout: 4000 })
  await f.identity.setMember(weekly.id, 'u-new', 'owner', 'u-old')
  await vi.waitFor(() => expect(page.panel.state.projects.find(p => p.name === '示例周会')?.role).toBe('owner'), { timeout: 4000 })
  await f.identity.removeMember(weekly.id, 'u-new')
  await vi.waitFor(() => expect(names()).not.toContain('示例周会'), { timeout: 4000 })
  await vi.waitFor(() => expect(page.$('files').textContent).not.toContain('示例周会'), { timeout: 4000 })
  expect(page.errors).toEqual([])
})

// The machine's clock can be set back while a test runs: inside the gate's container it runs fast and is pulled back by
// up to a second or so about every half minute (measured 11-29). A message sent just after that must still come out as
// the newest, or the conversation shows the one before it as its latest (the test above then failed now and then).
test('a message sent after the clock was set back is still the newest one', async t => {
  const f = await openPanelFixture({ people: OPEN_PEOPLE })
  t.onTestFinished(f.close)
  const veteran = await f.webSignIn('veteran'), newbie = await f.webSignIn('newbie')
  await f.call(veteran.session, 'POST', 'messages', { to: 'u-new', body: '第一条' })
  vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true })
  try {
    vi.setSystemTime(Date.now() - 2000)
    expect((await f.call(veteran.session, 'POST', 'messages', { to: 'u-new', body: '后来的消息' })).status).toBe(200)
  } finally {
    vi.useRealTimers()
  }
  const { inbox } = (await f.call(newbie.session, 'GET', 'messages')).data
  expect(inbox.map(m => m.body)).toEqual(['后来的消息', '第一条'])
  expect(+new Date(inbox[0].sentAt)).toBeGreaterThan(+new Date(inbox[1].sentAt))
})

test('a file sent while an older server is still answering says the personal space is on its way, and stops waiting', async t => {
  const older = app => app.post(`${PANEL}/api/messages/files`, (_req, res) => res.status(404).json({ error: '你还没有个人空间，请先在 Agent 里运行 dazi.py start' }))
  const f = await openPanelFixture({ people: OPEN_PEOPLE, before: older })
  t.onTestFinished(f.close)
  const veteran = await f.webSignIn('veteran')
  const newbie = await f.webSignIn('newbie')
  await f.call(veteran.session, 'POST', 'messages', { to: 'u-new', body: '发我一下文件' })
  const page = await openPanelPage(t, f, newbie.session)
  pickConversation(page, '赵六')
  await vi.waitFor(() => expect(page.$('conversation-input')).not.toBeNull())
  const paste = new page.window.Event('paste', { bubbles: true, cancelable: true })
  paste.clipboardData = { files: [new page.window.File(['排期'], '排期.txt', { type: 'text/plain' })] }
  page.$('conversation-input').dispatchEvent(paste)
  await vi.waitFor(() => expect(page.$('toast-host').textContent).toContain('你的个人空间还在准备，过一会儿刷新面板再试'))
  expect(page.$('toast-host').textContent).not.toContain('dazi.py')
  expect(page.$('app').textContent).not.toContain('dazi.py start')
  await vi.waitFor(() => expect(page.panel.state.composerDrafts.get('person:u-old')?.tray?.files?.[0]?.state).toBe('failed'))
})

test('a failing token lookup still answers /api/me, and is written down at most once every ten minutes', async t => {
  const logged = [], users = { li: { id: 'li', name: '李四' } }
  const failing = await setup(t, {
    log: line => logged.push(line),
    identity: { findToken: async () => null, getUser: async id => users[id] ?? null, listUsers: async () => [], listTokens: async () => { throw Object.assign(new Error('数据库连不上'), { code: 'ECONNREFUSED' }) } },
  })
  const ticket = await failing.panel.ticketLink({}, 'li', { relative: true })
  const session = (await failing.call('POST', '/session', { body: { ticket: ticket.split('#t=')[1] } })).data.token
  const lookups = () => logged.filter(line => line.includes('personal token lookup failed'))
  for (let i = 0; i < 3; i++) expect((await failing.call('GET', '/api/me', { token: session })).status).toBe(200)
  expect(lookups()).toHaveLength(1)
  const now = Date.now()
  const later = vi.spyOn(Date, 'now').mockReturnValue(now + 11 * 60_000)
  t.onTestFinished(() => later.mockRestore())
  await failing.call('GET', '/api/me', { token: session })
  expect(lookups()).toHaveLength(2)
})

test('a seat question that arrives while the install guide is up is not reported as seen when the group comes back', async t => {
  const { window, document, state, detail, reads, shownReports, sent } = await seatCallScene(t, { page: [chat('m1', 1)] })
  expect(shownReports()).toEqual([])
  window.openInstallGuide()
  expect(document.getElementById('install-guide')).not.toBeNull()
  // The seat asks its person while they are reading the guide.
  const call = seatCallMsg('c9', 2)
  detail.messages = [...detail.messages, call]
  detail.seatCalls = [call]
  detail.group.calls = 1
  const before = sent.length
  // The scene has no server behind it: the group's own refresh after returning is left unanswered, as on a slow line.
  const answer = window.fetch
  window.fetch = (url, init = {}) => (init.method || 'GET') === 'GET' ? (sent.push({ url: String(url), method: 'GET', body: null }), new Promise(() => {})) : answer(url, init)
  window.closeInstallGuide()
  expect(state.current).toBe('group:g1')
  expect(document.querySelector('[data-dom-id="gmsg:c9"]')).not.toBeNull()
  window.renderDetail()
  window.maybeMarkGroupRead('g1')
  await new Promise(resolve => setTimeout(resolve, 30))
  // Shown on screen, yet nothing is reported: neither the question as seen nor the read cursor.
  expect(sent.slice(before).filter(r => r.method === 'POST' && /\/read$/.test(r.url))).toEqual([])
  expect(detail.group.calls).toBe(1)
  // Once the person opens the group themselves (the hold goes), drawing it reports as before.
  state.readHold = null
  window.renderDetail()
  expect(shownReports().flat()).toContain('c9')
  expect(reads().length).toBeGreaterThan(0)
})

// ---- Copying: one copyText for the whole page, and every caller told the truth about it ----
test('the panel script declares each top-level function once (a second one silently replaces the first)', async () => {
  const page = (await readPanelHtml()).replaceAll('\r\n', '\n')
  const script = [...page.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]).find(text => text.includes('const signInUrl'))
  // The page is one function; its own declarations sit two spaces in.
  const names = [...script.matchAll(/^ {2}(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/gm)].map(m => m[1])
  expect(names.length).toBeGreaterThan(50)
  const twice = [...new Set(names.filter((name, i) => names.indexOf(name) !== i))]
  expect(twice).toEqual([])
})

/** A page whose clipboard works (or, with broken, refuses every way of copying), and the toasts it shows. */
async function copyScene(t, { broken = false } = {}) {
  const f = await openPanelFixture({ people: OPEN_PEOPLE })
  t.onTestFinished(f.close)
  const veteran = await f.webSignIn('veteran')
  await f.installSkill('installed')
  await f.agents.seen('u-in', 'claude')
  const installed = await f.webSignIn('installed')
  const group = (await f.call(veteran.session, 'POST', 'groups', { name: '排期小组', memberIds: ['u-in'] })).data.group
  await f.call(veteran.session, 'POST', `groups/${group.id}/messages`, { body: '周三上午对排期', requestId: 'c-1' })
  await f.call(veteran.session, 'POST', 'messages', { to: 'u-in', body: '资料在项目里' })
  const page = await openPanelPage(t, f, installed.session)
  const copied = []
  Object.defineProperty(page.window.navigator, 'clipboard', { configurable: true, value: { writeText: async text => { if (broken) throw new Error('denied'); copied.push(text) } } })
  page.doc.execCommand = () => !broken
  const toasts = () => [...page.$('toast-host').children].map(n => n.textContent)
  return { f, page, group, veteran, installed, copied, toasts }
}

test('复制文字 from the right-click menu says 已复制文字 once, and nothing else', async t => {
  const { page, copied, toasts } = await copyScene(t)
  await page.panel.openConversation('u-old')
  await vi.waitFor(() => expect(page.detailText()).toContain('资料在项目里'))
  const item = [...page.$('message-detail').querySelectorAll('.msg-item')].find(n => n.textContent.includes('资料在项目里'))
  item.dispatchEvent(new page.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 300, clientY: 200 }))
  page.$('toast-host').replaceChildren()
  ;[...page.$('msg-context-menu').querySelectorAll('.ctx-item')].find(b => b.textContent === '复制文字').click()
  await vi.waitFor(() => expect(toasts()).toEqual(['已复制文字']))
  await new Promise(resolve => setTimeout(resolve, 50))
  expect(toasts()).toEqual(['已复制文字'])
  expect(copied).toEqual(['资料在项目里'])
})

test('转给 AI that copies the instruction never asks for it to be typed in; only a clipboard that refuses does', async t => {
  for (const broken of [false, true]) {
    const { page, group, toasts } = await copyScene(t, { broken })
    await page.panel.openGroup(group.id)
    await vi.waitFor(() => expect(page.detailText()).toContain('周三上午对排期'))
    page.$('toast-host').replaceChildren()
    const item = [...page.$('message-detail').querySelectorAll('.msg-item')].find(n => n.textContent.includes('周三上午对排期'))
    ;[...item.querySelectorAll('button')].find(b => b.textContent.trim() === '转给 AI').click()
    await vi.waitFor(() => expect(toasts().length).toBeGreaterThan(0))
    await new Promise(resolve => setTimeout(resolve, 50))
    if (broken) expect(toasts().join('|')).toContain('请输入：查看搭子群「排期小组」')
    else {
      expect(toasts()).toEqual(['已转给 Claude，指令已复制'])
      expect(toasts().join('|')).not.toContain('请输入')
    }
  }
})

test('the settings page copies say 已复制: the install words and a fresh invitation link', async t => {
  const { page, toasts, installed, f, copied } = await copyScene(t)
  // The install words, in 设置 → 帮助 → 怎么装搭子.
  page.$('profile-trigger').click(); page.$('open-settings').click()
  page.doc.querySelector('[data-settings-tab="help"]').click()
  ;[...page.doc.querySelectorAll('.settings-help-row')].find(b => b.textContent.includes('怎么装搭子')).click()
  page.$('toast-host').replaceChildren()
  ;[...page.$('install-guide').querySelectorAll('button')].find(b => b.textContent === '复制这段话').click()
  await vi.waitFor(() => expect(toasts()).toEqual(['已复制']))
  expect(copied.at(-1)).toContain('帮我安装搭子 Skill。')
  // A project of one's own, an invitation made, and its link copied again from the copy button.
  expect((await f.call(installed.session, 'POST', 'settings/projects', { name: '新项目', client: '新客户' })).status).toBe(201)
  page.$('open-settings').click()
  page.doc.querySelector('[data-settings-tab="projects"]').click()
  const details = await vi.waitFor(() => { const d = [...page.doc.querySelectorAll('details.settings-project')].find(x => x.textContent.includes('新项目')); expect(d).toBeTruthy(); return d })
  details.open = true
  details.dispatchEvent(new page.window.Event('toggle'))
  const invite = await vi.waitFor(() => { const b = [...details.querySelectorAll('button')].find(x => x.textContent === '生成邀请链接'); expect(b).toBeTruthy(); return b })
  invite.click()
  const copyLink = await vi.waitFor(() => { const b = details.querySelector('button[aria-label="复制邀请链接"]'); expect(b).toBeTruthy(); return b })
  page.$('toast-host').replaceChildren()
  copyLink.click()
  await vi.waitFor(() => expect(toasts()).toEqual(['已复制']))
  expect(copied.at(-1)).toMatch(/invite=zyi_/)
})

// ---- 转给 AI: one small menu beside the button that was pressed, with how it went shown on that button ----
async function placeBesideFunction() {
  const page = (await readPanelHtml()).replaceAll('\r\n', '\n')
  const from = page.indexOf('  function placeBeside('), to = page.indexOf('\n  }\n', from)
  return new Function(`${page.slice(from, to + 4)}; return placeBeside`)()
}

test('the agent menu is placed beside its button: below it, above it when there is no room, never off the window', async () => {
  const placeBeside = await placeBesideFunction()
  const size = { width: 210, height: 150 }, wide = { width: 1440, height: 900 }, phone = { width: 375, height: 812 }
  // Room below: just under the button's left edge.
  expect(placeBeside({ left: 600, right: 660, top: 100, bottom: 120 }, size, wide)).toEqual({ x: 600, y: 126, flipped: false })
  // A button near the bottom of the window (the end of a long conversation): above it instead.
  expect(placeBeside({ left: 600, right: 660, top: 820, bottom: 840 }, size, wide)).toEqual({ x: 600, y: 664, flipped: true })
  // At the right edge of a phone, where the button was pushed to the end of the line: pulled back in.
  const narrow = placeBeside({ left: 330, right: 370, top: 300, bottom: 318 }, size, phone)
  expect(narrow.x + size.width).toBeLessThanOrEqual(phone.width - 8)
  expect(narrow.x).toBeGreaterThanOrEqual(8)
  // A window too short either way still keeps it on screen.
  const squeezed = placeBeside({ left: 10, right: 40, top: 60, bottom: 80 }, size, { width: 375, height: 200 })
  expect(squeezed.y).toBeGreaterThanOrEqual(8)
  expect(squeezed.y + size.height).toBeLessThanOrEqual(200)
})

/** Someone with Claude Code and Codex in use, a colleague, and everything 转给 AI can be pressed on. */
async function handoffScene(t, { before = null, clients = ['claude', 'codex'] } = {}) {
  const f = await openPanelFixture({ people: OPEN_PEOPLE, before })
  t.onTestFinished(f.close)
  const veteran = await f.webSignIn('veteran')
  await f.installSkill('installed')
  for (const agent of clients) await f.agents.seen('u-in', agent)
  const installed = await f.webSignIn('installed')
  const long = Array.from({ length: 60 }, (_, i) => `第 ${i + 1} 行：周三投放排期，核对素材和预算。`).join('\n')
  const group = (await f.call(veteran.session, 'POST', 'groups', { name: '排期小组', memberIds: ['u-in'] })).data.group
  await f.call(veteran.session, 'POST', `groups/${group.id}/messages`, { body: long, requestId: 'h-long' })
  await f.call(veteran.session, 'POST', `groups/${group.id}/messages`, { body: '@钱七 你看下这个', mentions: ['u-in'], requestId: 'h-mention' })
  await f.call(veteran.session, 'POST', `groups/${group.id}/messages`, { kind: 'task', body: '群里的活：整理排期', assignees: ['u-in'], requestId: 'h-task' })
  const dm = (await f.call(veteran.session, 'POST', 'messages', { to: 'u-in', body: '帮我整理下周的排期', kind: 'task' })).data
  // One of theirs that came back with an outcome: the result card.
  const asked = (await f.call(installed.session, 'POST', 'messages', { to: 'u-old', body: '投放复盘你看下', kind: 'task' })).data
  await f.call(veteran.session, 'POST', `messages/${asked.id}/outcome`, { outcome: 'done', note: '看完了，有两处要改' })
  const page = await openPanelPage(t, f, installed.session)
  const copied = []
  Object.defineProperty(page.window.navigator, 'clipboard', { configurable: true, value: { writeText: async text => { copied.push(text) } } })
  const menu = () => page.$('agent-pick-menu')
  const triggers = () => [...page.$('message-detail').querySelectorAll('[data-agent-anchor]')]
  return { f, page, group, dm, menu, triggers, copied, veteran }
}

test('one who uses WorkBuddy finds it in 转给 AI by its own icon, and its link starts a WorkBuddy task with the words filled in', async t => {
  const { page, group, menu } = await handoffScene(t, { clients: ['claude', 'workbuddy'] })
  await page.panel.openGroup(group.id)
  await vi.waitFor(() => expect(page.detailText()).toContain('第 60 行'))
  const longItem = [...page.$('message-detail').querySelectorAll('.msg-item')].find(n => n.textContent.includes('第 60 行'))
  longItem.querySelector('.msg-meta [data-agent-anchor]').dispatchEvent(new page.window.MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
  const rows = [...menu().querySelectorAll('[role="menuitem"]')]
  expect(rows.map(r => r.dataset.agent)).toEqual(['claude', 'workbuddy'])
  expect(rows.map(r => r.textContent)).toEqual(['Claude Code', 'WorkBuddy'])
  expect(rows.map(r => Boolean(r.querySelector('.agent-badge.has-icon span.agent-icon')))).toEqual([true, true])
  // WorkBuddy's own deep link: a new task, the words already in it.
  const html = (await readPanelHtml()).replaceAll('\r\n', '\n')
  const from = html.indexOf('  const AGENT_LINKS = {'), to = html.indexOf('\n  }\n', from)
  const links = new Function(`${html.slice(from, to + 4)}; return AGENT_LINKS`)()
  expect(links.workbuddy('查看搭子群「排期」中的消息 m1')).toBe(`workbuddy://task?action=start&prompt=${encodeURIComponent('查看搭子群「排期」中的消息 m1')}`)
})

test('转给 Antigravity opens it with the words in its input box: the link carries them, and an invite says they are filled in', async t => {
  const { page } = await handoffScene(t, { clients: ['claude', 'antigravity'] })
  const html = (await readPanelHtml()).replaceAll('\r\n', '\n')
  const from = html.indexOf('  const AGENT_LINKS = {'), to = html.indexOf('\n  }\n', from)
  const links = new Function(`${html.slice(from, to + 4)}; return AGENT_LINKS`)()
  // Antigravity (2.34 on) takes open?prompt=: back to its home page, the words in the box, nothing sent.
  const said = '处理搭子消息 eeee0004-0000-4000-8000-000000000004（补充说明：先看附件 & 周五前回 #1）'
  const link = links.antigravity(said)
  expect(link).toBe(`antigravity://open?prompt=${encodeURIComponent(said)}`)
  const url = new URL(link)
  expect([url.protocol, url.hostname]).toEqual(['antigravity:', 'open'])
  expect(url.searchParams.get('prompt')).toBe(said)
  expect([...url.searchParams.keys()]).toEqual(['prompt'])
  // Accepting a goal invite with it reads as with Claude (the words are in the new conversation); an assistant whose
  // link carries nothing is still told to paste.
  const toasts = () => [...page.$('toast-host').children].map(n => n.textContent)
  const group = { id: 'g-12345678-abcd', name: '排期小组' }, goal = { id: 'goal-1', title: '排下周的期', lead: { name: '赵六' } }
  await page.panel.acceptGoalInvite(group, goal, 'antigravity')
  expect(toasts().at(-1)).toBe('正在打开 Antigravity，新对话里填好了入位指令，发出就行（指令也复制了）')
  await page.panel.acceptGoalInvite(group, goal, 'dsh')
  expect(toasts().at(-1)).toContain('入位指令已复制：新开一个对话粘贴发出')
  expect(page.errors).toEqual([])
})

test('转给 AI opens a menu beside its own button, the same menu everywhere, and never a strip under the message', async t => {
  const { page, group, menu, triggers } = await handoffScene(t)
  await page.panel.openGroup(group.id)
  await vi.waitFor(() => expect(page.detailText()).toContain('第 60 行'))
  // The long message's button is in its title row, before the body.
  const longItem = [...page.$('message-detail').querySelectorAll('.msg-item')].find(n => n.textContent.includes('第 60 行'))
  const button = longItem.querySelector('.msg-meta [data-agent-anchor]')
  expect(button.textContent).toBe('转给 AI')
  expect(button.compareDocumentPosition(longItem.querySelector('.msg-body')) & page.window.Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  // A real mouse click (detail 1), as opposed to Enter on the button.
  button.dispatchEvent(new page.window.MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
  // The menu is the page's one agent menu, anchored to this very button; nothing was added to the message.
  expect(menu().hidden).toBe(false)
  expect(menu().dataset.anchor).toBe(button.dataset.agentAnchor)
  expect(button.getAttribute('aria-expanded')).toBe('true')
  expect(button.getAttribute('aria-controls')).toBe('agent-pick-menu')
  expect(page.$('message-detail').contains(menu())).toBe(false)
  expect(longItem.querySelector('.client-picker, .agent-menu')).toBeNull()
  expect(page.doc.querySelector('.client-picker')).toBeNull()
  // One row per assistant, those in use first, with nothing tagged on them.
  const rows = [...menu().querySelectorAll('[role="menuitem"]')]
  expect(rows.map(r => r.dataset.agent)).toEqual(['claude', 'codex'])
  expect(rows.map(r => r.textContent)).toEqual(['Claude Code', 'Codex'])
  // 每行显示与客户端对应的字母徽标。
  expect(rows.map(r => r.querySelector('.agent-badge.has-icon span.agent-icon')?.dataset.label)).toEqual(['CL', 'CX'])
  // Opened with the mouse: the first row shows by its light background, not by a focus ring; the button looks pressed.
  expect(menu().classList.contains('by-pointer')).toBe(true)
  expect(rows[0].dataset.active).toBe('true')
  page.doc.activeElement.dispatchEvent(new page.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
  expect(menu().classList.contains('by-pointer')).toBe(false)
  page.doc.activeElement.dispatchEvent(new page.window.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
  expect(menu().querySelector('h2, h3, strong')).toBeNull()
  expect(page.doc.activeElement).toBe(rows[0])
  // The other ways in open the same menu, each beside its own button: the @-mention, the group task, a second click closes.
  button.click()
  expect(menu().hidden).toBe(true)
  for (const slot of ['mention', 'task']) {
    const other = triggers().find(b => b.dataset.agentAnchor.endsWith(`|${slot}`))
    expect(other, slot).toBeTruthy()
    other.click()
    expect(menu().hidden).toBe(false)
    expect(menu().dataset.anchor).toBe(other.dataset.agentAnchor)
    expect(page.doc.querySelectorAll('#agent-pick-menu')).toHaveLength(1)
  }
  // The result card of a job that came back, and the job that came in, in the conversation with the colleague.
  await page.panel.openConversation('u-old')
  await vi.waitFor(() => expect(page.detailText()).toContain('看完了，有两处要改'))
  for (const prefix of ['peer:', 'dm:']) {
    const other = triggers().find(b => b.dataset.agentAnchor.startsWith(prefix))
    expect(other, prefix).toBeTruthy()
    other.click()
    expect(menu().hidden).toBe(false)
    expect(menu().dataset.anchor).toBe(other.dataset.agentAnchor)
  }
  expect(page.errors).toEqual([])
})

test('the agent menu closes with Esc, a click elsewhere or a scroll, and is worked with the keys', async t => {
  const { page, group, menu, triggers, copied } = await handoffScene(t)
  await page.panel.openGroup(group.id)
  await vi.waitFor(() => expect(page.detailText()).toContain('第 60 行'))
  // The long message's own button (another message has one too).
  const meta = () => [...page.$('message-detail').querySelectorAll('.msg-item')].find(n => n.textContent.includes('第 60 行'))?.querySelector('.msg-meta [data-agent-anchor]') ?? undefined
  const key = (name, target = page.doc.activeElement) => target.dispatchEvent(new page.window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }))
  // Esc: closed, and the focus is back on the button.
  meta().click()
  key('Escape')
  expect(menu().hidden).toBe(true)
  expect(page.doc.activeElement).toBe(meta())
  expect(meta().getAttribute('aria-expanded')).toBe('false')
  // A click elsewhere.
  meta().click()
  page.$('message-detail').dispatchEvent(new page.window.MouseEvent('mousedown', { bubbles: true }))
  expect(menu().hidden).toBe(true)
  // A scroll.
  meta().click()
  page.$('message-detail').dispatchEvent(new page.window.Event('scroll'))
  expect(menu().hidden).toBe(true)
  // The keys: down to the second, up wraps round, Enter picks.
  meta().click()
  const rows = [...menu().querySelectorAll('[role="menuitem"]')]
  key('ArrowDown')
  expect(page.doc.activeElement).toBe(rows[1])
  key('ArrowDown')
  expect(page.doc.activeElement).toBe(rows[0])
  key('ArrowUp')
  expect(page.doc.activeElement).toBe(rows[1])
  page.doc.activeElement.click()
  expect(menu().hidden).toBe(true)
  // Done: the toast says what was copied, the title row says 已转给 once, and the button stays as 再转一次.
  await vi.waitFor(() => expect(meta().textContent).toBe('再转一次'))
  expect([...page.$('toast-host').children].map(n => n.textContent)).toContain('已转给 Codex，指令已复制')
  const longItem = [...page.$('message-detail').querySelectorAll('.msg-item')].find(n => n.textContent.includes('第 60 行'))
  expect(longItem.querySelector('.msg-meta .msg-status').textContent).toBe('已转给 Codex')
  expect(longItem.textContent.split('已转给').length - 1).toBe(1)
  expect(page.$('message-detail').textContent).not.toContain('已交由')
  expect(copied.at(-1)).toContain('查看搭子群「排期小组」')
  expect(page.doc.querySelector('.client-picker')).toBeNull()
  expect(page.errors).toEqual([])
})

test('a hand-over shows on its button while it goes, and a failed one says so there and is tried again from it', async t => {
  let fail = true
  const flaky = app => app.post(`${PANEL}/api/messages/:id/handoff`, (req, res, next) => { if (!fail) return next(); res.status(503).json({ error: '搭子这会儿连不上，过一会儿再试' }) })
  const { page, dm, menu, triggers } = await handoffScene(t, { before: flaky })
  await page.panel.openConversation('u-old')
  await vi.waitFor(() => expect(page.detailText()).toContain('帮我整理下周的排期'))
  const strip = () => triggers().find(b => b.dataset.agentAnchor === `dm:${dm.id}|strip`)
  strip().click()
  expect(menu().dataset.anchor).toBe(`dm:${dm.id}|strip`)
  ;[...menu().querySelectorAll('[role="menuitem"]')].find(r => r.dataset.agent === 'claude').click()
  // Under way, the button says so; it reads as busy, not as switched off, and pressing it again does nothing.
  expect(strip().textContent).toBe('正在转给 Claude…')
  expect(strip().classList.contains('is-busy')).toBe(true)
  expect(strip().disabled).toBe(false)
  expect(strip().getAttribute('aria-disabled')).toBe('true')
  expect(strip().getAttribute('aria-busy')).toBe('true')
  strip().click()
  expect(menu().hidden).toBe(true)
  await vi.waitFor(() => expect(strip().textContent).toBe('没转成，重试'))
  expect(strip().title).toContain('搭子这会儿连不上')
  expect(strip().classList.contains('is-failed')).toBe(true)
  // Pressed again, it tries the same assistant again without asking which.
  fail = false
  strip().click()
  expect(menu().hidden).toBe(true)
  // Done: the button stays as 再转一次, neither going nor failed; the title row says it once.
  await vi.waitFor(() => expect(strip().textContent).toBe('再转一次'))
  expect(strip().className).not.toMatch(/is-(busy|failed|done)/)
  expect(strip().title).toBe('')
  const item = [...page.$('message-detail').querySelectorAll('.msg-item')].find(n => n.textContent.includes('帮我整理下周的排期'))
  expect(item.querySelector('.msg-meta .msg-status').textContent).toBe('已转给 Claude')
  expect(item.textContent.split('已转给').length - 1).toBe(1)
  expect(page.errors).toEqual([])
})

test('转给 AI in the right-click menu opens the same menu where the right-click was', async t => {
  const { page, group, dm, menu } = await handoffScene(t)
  for (const [open, text] of [[() => page.panel.openConversation('u-old'), '帮我整理下周的排期'], [() => page.panel.openGroup(group.id), '@钱七 你看下这个']]) {
    await open()
    await vi.waitFor(() => expect(page.detailText()).toContain(text))
    const item = [...page.$('message-detail').querySelectorAll('.msg-item')].find(n => n.textContent.includes(text))
    item.dispatchEvent(new page.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 420, clientY: 300 }))
    const ctx = page.$('msg-context-menu')
    expect(ctx.hidden).toBe(false)
    ;[...ctx.querySelectorAll('.ctx-item')].find(b => b.textContent === '转给 AI').click()
    expect(ctx.hidden).toBe(true)
    expect(menu().hidden).toBe(false)
    expect(menu().dataset.anchor).toBe('point')
    expect([...menu().querySelectorAll('[role="menuitem"]')].map(r => r.dataset.agent)).toEqual(['claude', 'codex'])
    page.doc.activeElement.dispatchEvent(new page.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(menu().hidden).toBe(true)
  }
  void dm
})

test('the button that opened the agent menu looks pressed while it is open', async () => {
  const page = (await readPanelHtml())
  expect(page).toMatch(/\.agent-trigger\[aria-expanded="true"\]\{[^}]*background:var\(--selected\)[^}]*border-radius/)
  // A ring only for the keys: opened with the mouse the menu carries by-pointer, which takes the ring away.
  expect(page).toContain('.agent-menu.by-pointer .ctx-item:focus-visible{box-shadow:none}')
})

test('once handed over, every 转给 AI on a message stays as 再转一次, and the title row says 已转给 once', async t => {
  const { page, group, menu, triggers } = await handoffScene(t)
  // The group message that names me: a 转给 AI in its title row and one under it.
  await page.panel.openGroup(group.id)
  await vi.waitFor(() => expect(page.detailText()).toContain('@钱七 你看下这个'))
  const mention = () => [...page.$('message-detail').querySelectorAll('.msg-item')].find(n => n.textContent.includes('你看下这个'))
  const buttons = () => [...mention().querySelectorAll('[data-agent-anchor]')]
  expect(buttons().map(b => b.dataset.agentAnchor.split('|')[1]).sort()).toEqual(['mention', 'meta'])
  buttons().find(b => b.dataset.agentAnchor.endsWith('|mention')).click()
  ;[...menu().querySelectorAll('[role="menuitem"]')].find(r => r.dataset.agent === 'claude').click()
  await vi.waitFor(() => expect(buttons().map(b => b.textContent)).toEqual(['再转一次', '再转一次']))
  expect(mention().querySelector('.msg-meta .msg-status').textContent).toBe('已转给 Claude')
  expect(mention().textContent.split('已转给').length - 1).toBe(1)
  // The group task: its button stays the same way.
  const taskItem = () => [...page.$('message-detail').querySelectorAll('.msg-item')].find(n => n.textContent.includes('群里的活：整理排期'))
  const labels = node => [...node.querySelectorAll('[data-agent-anchor]')].map(b => b.textContent)
  triggers().find(b => b.dataset.agentAnchor.endsWith('|task')).click()
  ;[...menu().querySelectorAll('[role="menuitem"]')].find(r => r.dataset.agent === 'codex').click()
  await vi.waitFor(() => expect(new Set(labels(taskItem()))).toEqual(new Set(['再转一次'])))
  expect(taskItem().querySelector('.msg-meta .msg-status').textContent).toContain('已转给 Codex')
  expect(taskItem().textContent.split('已转给').length - 1).toBe(1)
  // The result card in the conversation with the colleague.
  await page.panel.openConversation('u-old')
  await vi.waitFor(() => expect(page.detailText()).toContain('看完了，有两处要改'))
  const card = () => [...page.$('message-detail').querySelectorAll('.msg-item')].find(n => n.textContent.includes('看完了，有两处要改'))
  card().querySelector('[data-agent-anchor]').click()
  ;[...menu().querySelectorAll('[role="menuitem"]')].find(r => r.dataset.agent === 'claude').click()
  // Handing a result card on settles it on this side: its whole row of actions goes, as before; the right-click
  // menu still has the line.
  await vi.waitFor(() => expect(labels(card())).toEqual([]))
  rightClick(page, card())
  expect(ctxLabels(page)).toContain('再转一次')
  page.doc.dispatchEvent(new page.window.MouseEvent('mousedown', { bubbles: true }))
  expect(card().querySelector('.msg-meta .msg-status').textContent).toContain('已转给 Claude')
  expect(card().textContent.split('已转给').length - 1).toBe(1)
  expect(page.errors).toEqual([])
})

// ---- Review of the agent menu: handing over again, a menu that outlives its message, where the focus goes ----
/** A hand-over route that is counted and can be held back until release() is called. */
function heldHandoffs() {
  const calls = []
  let open = true, waiting = []
  const before = app => app.post(`${PANEL}/api/messages/:id/handoff`, async (req, _res, next) => {
    calls.push(req.params.id)
    if (!open) await new Promise(resolve => waiting.push(resolve))
    next()
  })
  return { calls, before, hold: () => { open = false }, release: () => { open = true; for (const go of waiting.splice(0)) go() } }
}
const rightClick = (page, item) => item.dispatchEvent(new page.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 420, clientY: 300 }))
const ctxLabels = page => [...page.$('msg-context-menu').querySelectorAll('.ctx-item')].map(b => b.textContent)
const pick = (menu, agent) => [...menu().querySelectorAll('[role="menuitem"]')].find(r => r.dataset.agent === agent).click()
const itemWith = (page, text) => [...page.$('message-detail').querySelectorAll('.msg-item')].find(n => n.textContent.includes(text))

test('handed over, the button stays: the same assistant can be asked again, or another one picked, from the button or the right-click menu', async t => {
  const held = heldHandoffs()
  const { page, dm, menu, copied } = await handoffScene(t, { before: held.before })
  await page.panel.openConversation('u-old')
  await vi.waitFor(() => expect(page.detailText()).toContain('帮我整理下周的排期'))
  const item = () => itemWith(page, '帮我整理下周的排期')
  const strip = () => item().querySelector(`[data-agent-anchor="dm:${dm.id}|strip"]`)
  const status = () => item().querySelector('.msg-meta .msg-status').textContent
  const toasts = () => [...page.$('toast-host').children].map(n => n.textContent)
  const closeCtx = () => page.doc.dispatchEvent(new page.window.MouseEvent('mousedown', { bubbles: true }))
  strip().click()
  pick(menu, 'claude')
  await vi.waitFor(() => expect(status()).toBe('已转给 Claude'))
  // The button is still there, as 再转一次; the right-click menu has the same line.
  expect(strip().textContent).toBe('再转一次')
  rightClick(page, item())
  expect(ctxLabels(page)).toContain('再转一次')
  expect(ctxLabels(page)).not.toContain('转给 AI')
  closeCtx()
  // From the button: the same menu, saying where the message is; the current one last and marked.
  strip().click()
  expect(menu().hidden).toBe(false)
  expect(menu().querySelector('.agent-menu-cap').textContent).toBe('已转给 Claude · 再转一次或换一个')
  const rows = [...menu().querySelectorAll('[role="menuitem"]')]
  expect(rows.map(r => r.dataset.agent)).toEqual(['codex', 'claude'])
  expect(rows.map(r => r.querySelector('.agent-current')?.textContent ?? '')).toEqual(['', '当前'])
  // The current one again: it is handed to Claude once more (the first try may not have got there), the words copied again.
  page.$('toast-host').replaceChildren()
  pick(menu, 'claude')
  await vi.waitFor(() => expect(held.calls).toHaveLength(2))
  await vi.waitFor(() => expect(toasts()).toContain('已转给 Claude，指令已复制'))
  expect(status()).toBe('已转给 Claude')
  expect(copied.filter(text => text === `处理搭子消息 ${dm.id}`)).toHaveLength(2)
  await vi.waitFor(() => expect(strip().textContent).toBe('再转一次'))
  // Another one, from the right-click menu. While it is going the button says so and the menu has no line for it.
  rightClick(page, item())
  ;[...page.$('msg-context-menu').querySelectorAll('.ctx-item')].find(b => b.textContent === '再转一次').click()
  page.$('toast-host').replaceChildren()
  held.hold()
  pick(menu, 'codex')
  await vi.waitFor(() => expect(held.calls).toHaveLength(3))
  rightClick(page, item())
  expect(ctxLabels(page).some(label => label.includes('转给') || label.includes('再转'))).toBe(false)
  closeCtx()
  held.release()
  await vi.waitFor(() => expect(status()).toBe('已转给 Codex'))
  expect(toasts()).toContain('已转给 Codex，指令已复制')
  expect(strip().textContent).toBe('再转一次')
  expect(held.calls).toEqual([dm.id, dm.id, dm.id])
  expect(page.errors).toEqual([])
})

test('with only one assistant, a message handed over goes to it again from the button or the right-click menu, with no menu to pick from', async t => {
  const held = heldHandoffs()
  const f = await openPanelFixture({ people: OPEN_PEOPLE, before: held.before })
  t.onTestFinished(f.close)
  const veteran = await f.webSignIn('veteran')
  await f.installSkill('installed')
  await f.agents.seen('u-in', 'claude')
  const installed = await f.webSignIn('installed')
  await f.call(veteran.session, 'POST', 'messages', { to: 'u-in', body: '只有一个助手的情形', kind: 'task' })
  const page = await openPanelPage(t, f, installed.session)
  await page.panel.openConversation('u-old')
  await vi.waitFor(() => expect(page.detailText()).toContain('只有一个助手的情形'))
  const item = () => itemWith(page, '只有一个助手的情形')
  const button = () => [...item().querySelectorAll('[data-agent-anchor]')][0]
  button().click()
  await vi.waitFor(() => expect(item().querySelector('.msg-meta .msg-status').textContent).toBe('已转给 Claude'))
  expect(held.calls).toHaveLength(1)
  await vi.waitFor(() => expect(button().textContent).toBe('再转一次'))
  button().click()
  expect(page.$('agent-pick-menu').hidden).toBe(true)
  await vi.waitFor(() => expect(held.calls).toHaveLength(2))
  await vi.waitFor(() => expect(button().textContent).toBe('再转一次'))
  rightClick(page, item())
  expect(ctxLabels(page)).toContain('再转一次')
  ;[...page.$('msg-context-menu').querySelectorAll('.ctx-item')].find(b => b.textContent === '再转一次').click()
  expect(page.$('agent-pick-menu').hidden).toBe(true)
  await vi.waitFor(() => expect(held.calls).toHaveLength(3))
  expect(item().querySelector('.msg-meta .msg-status').textContent).toBe('已转给 Claude')
  expect(page.errors).toEqual([])
})

test('a menu opened from the right-click goes with its message: recalled, settled, deleted or another conversation, and asks nothing after', async t => {
  const held = heldHandoffs()
  const { f, page, group, dm, menu, veteran } = await handoffScene(t, { before: held.before })
  const openFor = (text) => {
    rightClick(page, itemWith(page, text))
    ;[...page.$('msg-context-menu').querySelectorAll('.ctx-item')].find(b => b.textContent === '转给 AI').click()
    expect(menu().hidden).toBe(false)
    return [...menu().querySelectorAll('[role="menuitem"]')]
  }
  // Recalled by its sender, seen at the next refresh.
  await page.panel.openGroup(group.id)
  await vi.waitFor(() => expect(page.detailText()).toContain('@钱七 你看下这个'))
  let rows = openFor('@钱七 你看下这个')
  expect(menu().dataset.key).toBe(itemWith(page, '@钱七 你看下这个').dataset.actKey)
  const groupMessage = (await f.call(veteran.session, 'GET', `groups/${group.id}`)).data.messages.find(m => m.body.includes('你看下这个'))
  await f.call(veteran.session, 'POST', `groups/${group.id}/messages/${groupMessage.id}/recall`, {})
  await page.panel.loadMessages(true)
  await vi.waitFor(() => expect(menu().hidden).toBe(true))
  rows[0].click()
  expect(page.panel.state.groupHandedLocal.size).toBe(0)
  // Settled elsewhere (another tab marked it done), seen at the next refresh.
  await page.panel.openConversation('u-old')
  await vi.waitFor(() => expect(page.detailText()).toContain('帮我整理下周的排期'))
  rows = openFor('帮我整理下周的排期')
  const session = page.window.sessionStorage.getItem('dazi-panel-session')
  await f.call(session, 'POST', `messages/${dm.id}/outcome`, { outcome: 'done', note: '在别的页签处理了' })
  await page.panel.loadMessages(true)
  await vi.waitFor(() => expect(menu().hidden).toBe(true))
  rows[0].click()
  // Another conversation opened while it is up.
  await f.call(veteran.session, 'POST', 'messages', { to: 'u-in', body: '再来一条要处理的', kind: 'task' })
  await page.panel.loadMessages(true)
  await vi.waitFor(() => expect(page.detailText()).toContain('再来一条要处理的'))
  rows = openFor('再来一条要处理的')
  await page.panel.openGroup(group.id)
  expect(menu().hidden).toBe(true)
  rows[0].click()
  // Deleted on this side, the page drawn again by the regular refresh.
  await page.panel.openConversation('u-old')
  await vi.waitFor(() => expect(page.detailText()).toContain('再来一条要处理的'))
  rows = openFor('再来一条要处理的')
  const last = page.panel.state.inbox.find(m => m.body === '再来一条要处理的')
  await f.call(session, 'POST', `messages/${last.id}/delete`)
  await page.panel.loadMessages(true)
  await vi.waitFor(() => expect(menu().hidden).toBe(true))
  rows[0].click()
  // Settings and help close it too.
  rows = openFor('看完了，有两处要改')
  page.$('profile-trigger').click(); page.$('open-settings').click()
  expect(menu().hidden).toBe(true)
  // Nothing was ever handed over for the messages that went.
  await new Promise(resolve => setTimeout(resolve, 50))
  expect(held.calls).toEqual([])
  expect(page.errors).toEqual([])
})

test('处理过的私聊也能直接转给 AI，原来的处理结果不动', async t => {
  const { page, dm, menu } = await handoffScene(t)
  await page.panel.openConversation('u-old')
  const item = () => itemWith(page, '帮我整理下周的排期')
  await vi.waitFor(() => expect(item()).toBeTruthy())
  const ai = (slot = 'meta') => item().querySelector(`[data-agent-anchor="dm:${dm.id}|${slot}"]`)
  expect(ai()).toBeNull()
  const button = label => [...item().querySelectorAll('button')].find(b => b.textContent.trim() === label)
  // Hold the refresh after closing. Its snapshot predates the subsequent handoff.
  const original = page.window.fetch
  let release, captured, resume, handingOff = false
  const later = new Promise(resolve => { resume = resolve })
  t.onTestFinished(() => { release(); resume() })
  const held = new Promise(resolve => { release = resolve })
  const ready = new Promise(resolve => { captured = resolve })
  page.window.fetch = async (path, init) => {
    if (String(path).includes('/handoff')) handingOff = true
    if (!String(path).endsWith('/api/messages') || init.method !== 'GET') return original(path, init)
    if (handingOff) { await later; return original(path, init) }
    const response = await original(path, init)
    captured()
    await held
    return response
  }
  button('完成').click()
  await vi.waitFor(() => expect(page.$('toast-host').textContent).toContain('已结项'))
  expect(button('重开')).toBeTruthy()
  await ready
  ai().click()
  pick(menu, 'claude')
  await vi.waitFor(() => expect(ai().textContent).toBe('再转一次'))
  expect(item().textContent).toContain('已处理')
  const beforeRefresh = page.panel.state.inbox
  release()
  await vi.waitFor(() => expect(page.panel.state.inbox).not.toBe(beforeRefresh))
  page.window.fetch = original
  resume()
  expect(page.panel.state.inbox.find(m => m.id === dm.id)).toMatchObject({ outcome: 'done', toAgent: 'claude' })
  expect(button('重开')).toBeTruthy()
})

test('补充说明太长：整句走剪贴板并说清楚；复制没成就不转，写的字还在', async t => {
  const { page, dm, menu, copied } = await handoffScene(t)
  await page.panel.openConversation('u-old')
  await vi.waitFor(() => expect(page.detailText()).toContain('帮我整理下周的排期'))
  const item = () => itemWith(page, '帮我整理下周的排期'), note = 'check '.repeat(100).trim()
  ;[...item().querySelectorAll('.action-whisper button')].find(b => b.textContent.includes('回复')).click()
  const input = item().querySelector('.inline-reply-input')
  input.value = note
  input.dispatchEvent(new page.window.Event('input', { bubbles: true }))
  const turn = () => { item().querySelector('[data-agent-anchor$="|reply"]').click(); pick(menu, 'claude') }
  const write = page.window.navigator.clipboard.writeText
  page.window.navigator.clipboard.writeText = async () => { throw new Error('不让写') }
  turn()
  await vi.waitFor(() => expect(page.$('toast-host').textContent).toContain('没复制成'))
  expect(page.panel.state.inbox.find(m => m.id === dm.id).toAgent).toBeFalsy()
  expect(item().querySelector('.inline-reply-input').value).toBe(note)
  page.window.navigator.clipboard.writeText = write
  // 那个按钮现在是「没转成，重试」，点一下直接按刚才选的再来。
  item().querySelector('[data-agent-anchor$="|reply"]').click()
  await vi.waitFor(() => expect(page.$('toast-host').textContent).toContain('整句已复制'))
  expect(copied.at(-1)).toContain(note)
})

test('群里不归我的任务也能转给 AI，指令写的是去看看，不是去处理', async t => {
  const { f, page, group, menu, copied, veteran } = await handoffScene(t)
  await f.call(veteran.session, 'POST', `groups/${group.id}/messages`, { kind: 'task', body: '老员工自己的活：对预算', assignees: ['u-old'], requestId: 'h-theirs' })
  await page.panel.openGroup(group.id)
  await vi.waitFor(() => expect(page.detailText()).toContain('老员工自己的活'))
  itemWith(page, '老员工自己的活').querySelector('[data-agent-anchor$="|meta"]').click()
  pick(menu, 'claude')
  await vi.waitFor(() => expect(copied.at(-1)).toMatch(/^查看搭子群「排期小组」.*的任务 .*并跟进$/))
  expect(itemWith(page, '群里的活：整理排期').querySelector('[data-agent-anchor$="|meta"]')).toBeNull()
})

test('the 转给 AI in a reply box opens the same menu, beside it', async t => {
  const { page, dm, menu } = await handoffScene(t)
  await page.panel.openConversation('u-old')
  await vi.waitFor(() => expect(page.detailText()).toContain('帮我整理下周的排期'))
  const item = () => itemWith(page, '帮我整理下周的排期')
  ;[...item().querySelectorAll('.action-whisper button')].find(b => b.textContent.includes('回复')).click()
  const replyButton = item().querySelector(`[data-agent-anchor="dm:${dm.id}|reply"]`)
  expect(replyButton.textContent).toBe('转给 AI')
  replyButton.click()
  expect(menu().hidden).toBe(false)
  expect(menu().dataset.anchor).toBe(`dm:${dm.id}|reply`)
  expect(page.doc.querySelectorAll('#agent-pick-menu')).toHaveLength(1)
  pick(menu, 'claude')
  await vi.waitFor(() => expect(item().querySelector('.msg-meta .msg-status').textContent).toBe('已转给 Claude'))
})

test('pressed twice, or from two places one after the other, a message is handed over once', async t => {
  const held = heldHandoffs()
  const { page, group, dm, menu, copied } = await handoffScene(t, { before: held.before })
  await page.panel.openConversation('u-old')
  await vi.waitFor(() => expect(page.detailText()).toContain('帮我整理下周的排期'))
  const strip = () => page.$('message-detail').querySelector(`[data-agent-anchor="dm:${dm.id}|strip"]`)
  held.hold()
  strip().click()
  pick(menu, 'claude')
  strip().click(); strip().click()
  expect(menu().hidden).toBe(true)
  rightClick(page, itemWith(page, '帮我整理下周的排期'))
  expect(ctxLabels(page).some(label => label.includes('转给'))).toBe(false)
  page.doc.dispatchEvent(new page.window.MouseEvent('mousedown', { bubbles: true }))
  held.release()
  await vi.waitFor(() => expect(itemWith(page, '帮我整理下周的排期').querySelector('.msg-meta .msg-status').textContent).toBe('已转给 Claude'))
  expect(held.calls).toEqual([dm.id])
  // In a group the same message has a 转给 AI in its title row and one under it: one hand-over between them.
  await page.panel.openGroup(group.id)
  await vi.waitFor(() => expect(page.detailText()).toContain('@钱七 你看下这个'))
  const buttons = () => [...itemWith(page, '@钱七 你看下这个').querySelectorAll('[data-agent-anchor]')]
  const before = copied.length
  buttons().find(b => b.dataset.agentAnchor.endsWith('|meta')).click()
  pick(menu, 'codex')
  for (const b of buttons()) b.click()
  await vi.waitFor(() => expect(buttons().map(b => b.textContent)).toEqual(['再转一次', '再转一次']))
  expect(copied.slice(before).filter(text => text.includes('你看下这个'))).toHaveLength(1)
  expect(page.panel.state.groupHandedLocal.size).toBe(1)
})

test('after picking an assistant the focus is on the button that is going and stays on it once it went; Tab gives it back to the button', async t => {
  const held = heldHandoffs()
  const { page, dm, menu } = await handoffScene(t, { before: held.before })
  await page.panel.openConversation('u-old')
  await vi.waitFor(() => expect(page.detailText()).toContain('帮我整理下周的排期'))
  const strip = () => page.$('message-detail').querySelector(`[data-agent-anchor="dm:${dm.id}|strip"]`)
  // Tab in the menu: it closes, the focus is back on the button, and the browser's own move is held back.
  strip().click()
  const tab = new page.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
  page.doc.activeElement.dispatchEvent(tab)
  expect(tab.defaultPrevented).toBe(true)
  expect(menu().hidden).toBe(true)
  expect(page.doc.activeElement).toBe(strip())
  // Picked: while it goes, the focus is on the new button that says so.
  held.hold()
  strip().click()
  pick(menu, 'claude')
  expect(strip().textContent).toBe('正在转给 Claude…')
  expect(page.doc.activeElement).toBe(strip())
  // Gone through: the button stays (再转一次) and keeps the focus, which never goes to the top of the page.
  held.release()
  await vi.waitFor(() => expect(strip().textContent).toBe('再转一次'))
  expect(page.doc.activeElement).toBe(strip())
  expect(page.errors).toEqual([])
})

// ---- Second review of the agent menu: a failed re-hand keeps the one it was with; the focus is not pulled back ----
test('a failed hand-over to another assistant leaves the message with the one it was with, and says so', async t => {
  let fail = false
  const calls = []
  const flaky = app => app.post(`${PANEL}/api/messages/:id/handoff`, express.json(), (req, res, next) => { calls.push(req.body?.agent); if (!fail) return next(); res.status(503).json({ error: '搭子这会儿连不上' }) })
  const { page, dm, menu } = await handoffScene(t, { before: flaky })
  await page.panel.openConversation('u-old')
  await vi.waitFor(() => expect(page.detailText()).toContain('帮我整理下周的排期'))
  const item = () => itemWith(page, '帮我整理下周的排期')
  const status = () => item().querySelector('.msg-meta .msg-status').textContent
  const reHand = () => {
    rightClick(page, item())
    ;[...page.$('msg-context-menu').querySelectorAll('.ctx-item')].find(b => b.textContent === '再转一次').click()
    return [...menu().querySelectorAll('[role="menuitem"]')]
  }
  item().querySelector(`[data-agent-anchor="dm:${dm.id}|strip"]`).click()
  pick(menu, 'claude')
  await vi.waitFor(() => expect(status()).toBe('已转给 Claude'))
  // To Codex, and the request fails.
  fail = true
  page.$('toast-host').replaceChildren()
  reHand()
  pick(menu, 'codex')
  await vi.waitFor(() => expect([...page.$('toast-host').children].map(n => n.textContent).join('|')).toContain('没改成，还是 Claude 在处理'))
  expect([...page.$('toast-host').children].map(n => n.textContent).join('|')).toContain('搭子这会儿连不上')
  // Still with Claude: the title row, the right-click line, the current one marked; the button reads 再转一次, not failed.
  expect(status()).toBe('已转给 Claude')
  const strip = () => item().querySelector(`[data-agent-anchor="dm:${dm.id}|strip"]`)
  expect(strip().textContent).toBe('再转一次')
  expect(strip().classList.contains('is-failed')).toBe(false)
  const rows = reHand()
  expect(rows.map(r => r.dataset.agent)).toEqual(['codex', 'claude'])
  expect(rows[1].querySelector('.agent-current').textContent).toBe('当前')
  // Claude again, the line still down: it is asked, says it did not go, and the message is still with Claude.
  page.$('toast-host').replaceChildren()
  pick(menu, 'claude')
  await vi.waitFor(() => expect([...page.$('toast-host').children].map(n => n.textContent).join('|')).toContain('没转成，还是 Claude 在处理'))
  expect(calls).toEqual(['claude', 'codex', 'claude'])
  expect(status()).toBe('已转给 Claude')
  expect(strip().textContent).toBe('再转一次')
  // Codex again, the line back, goes through.
  fail = false
  reHand()
  pick(menu, 'codex')
  await vi.waitFor(() => expect(status()).toBe('已转给 Codex'))
  expect(calls).toEqual(['claude', 'codex', 'claude', 'codex'])
  expect(page.errors).toEqual([])
})

test('a message that comes with a hand-over on record shows 再转一次 on its button and in the right-click menu', async t => {
  const f = await openPanelFixture({ people: OPEN_PEOPLE })
  t.onTestFinished(f.close)
  const veteran = await f.webSignIn('veteran')
  await f.installSkill('installed')
  for (const agent of ['claude', 'codex']) await f.agents.seen('u-in', agent)
  const installed = await f.webSignIn('installed')
  const dm = (await f.call(veteran.session, 'POST', 'messages', { to: 'u-in', body: '早就转过的活', kind: 'task' })).data
  expect((await f.call(installed.session, 'POST', `messages/${dm.id}/handoff`, { agent: 'codex' })).status).toBe(200)
  const page = await openPanelPage(t, f, installed.session)
  await page.panel.openConversation('u-old')
  await vi.waitFor(() => expect(page.detailText()).toContain('早就转过的活'))
  const item = itemWith(page, '早就转过的活')
  expect(item.querySelector('.msg-meta .msg-status').textContent).toBe('已转给 Codex')
  expect(item.querySelector(`[data-agent-anchor="dm:${dm.id}|strip"]`).textContent).toBe('再转一次')
  rightClick(page, item)
  expect(ctxLabels(page)).toContain('再转一次')
  expect(ctxLabels(page)).not.toContain('转给 AI')
  ;[...page.$('msg-context-menu').querySelectorAll('.ctx-item')].find(b => b.textContent === '再转一次').click()
  const rows = [...page.$('agent-pick-menu').querySelectorAll('[role="menuitem"]')]
  expect(rows.map(r => r.dataset.agent)).toEqual(['claude', 'codex'])
  expect(rows[1].querySelector('.agent-current').textContent).toBe('当前')
})

// The desktop client takes the note typed in the reply box from the hand-over request too (docs/panel-protocol.md of
// the client): the same words as in the link, and no note at all when nothing was typed. The server takes the agent only.
test('a private message handed to an assistant sends the reply box\'s note along, as in the words, and none when the box is empty', async t => {
  const bodies = []
  const seen = app => app.post(`${PANEL}/api/messages/:id/handoff`, express.json(), (req, _res, next) => { bodies.push(req.body); next() })
  const { page, dm, menu, copied } = await handoffScene(t, { before: seen })
  await page.panel.openConversation('u-old')
  await vi.waitFor(() => expect(page.detailText()).toContain('帮我整理下周的排期'))
  const item = () => page.$('message-detail').querySelector(`[data-act-key="dm:${dm.id}"]`)
  ;[...item().querySelectorAll('.action-whisper button')].find(b => b.textContent.includes('回复')).click()
  const box = item().querySelector('.inline-reply-input')
  box.focus()
  box.value = '  先看附件 & 周五前回  '
  box.dispatchEvent(new page.window.Event('input', { bubbles: true }))
  // 转给 AI from the reply box itself.
  item().querySelector(`[data-agent-anchor="dm:${dm.id}|reply"]`).click()
  pick(menu, 'claude')
  await vi.waitFor(() => expect(bodies).toHaveLength(1))
  expect(bodies[0]).toEqual({ agent: 'claude', note: '先看附件 & 周五前回' })
  await vi.waitFor(() => expect(copied.at(-1)).toBe(`处理搭子消息 ${dm.id}（补充说明：先看附件 & 周五前回）`))
  await vi.waitFor(() => expect(item().querySelector('.msg-meta .msg-status').textContent).toBe('已转给 Claude'))
  // Handed again with nothing in the box: the agent only, and the plain words.
  page.panel.state.wbDrafts.delete(`dm:${dm.id}`)
  rightClick(page, item())
  ;[...page.$('msg-context-menu').querySelectorAll('.ctx-item')].find(b => b.textContent === '再转一次').click()
  pick(menu, 'codex')
  await vi.waitFor(() => expect(bodies).toHaveLength(2))
  expect(bodies[1]).toEqual({ agent: 'codex' })
  await vi.waitFor(() => expect(copied.at(-1)).toBe(`处理搭子消息 ${dm.id}`))
  expect(page.errors).toEqual([])
})

test('a hand-over coming back, or a refresh after it, does not take the focus from where the person put it', async t => {
  const held = heldHandoffs()
  const { page, dm, menu, veteran, f } = await handoffScene(t, { before: held.before })
  await page.panel.openConversation('u-old')
  await vi.waitFor(() => expect(page.detailText()).toContain('帮我整理下周的排期'))
  const node = () => page.$('message-detail').querySelector(`[data-act-key="dm:${dm.id}"]`)
  const strip = () => page.$('message-detail').querySelector(`[data-agent-anchor="dm:${dm.id}|strip"]`)
  // Picked, then a click on an empty part of the page: the focus is on nothing.
  held.hold()
  strip().click()
  pick(menu, 'claude')
  expect(page.doc.activeElement).toBe(strip())
  page.$('message-detail').dispatchEvent(new page.window.MouseEvent('mousedown', { bubbles: true }))
  page.doc.activeElement.blur()
  expect(page.doc.activeElement).toBe(page.doc.body)
  held.release()
  await vi.waitFor(() => expect(node().querySelector('.msg-meta .msg-status').textContent).toBe('已转给 Claude'))
  await page.panel.loadMessages(true)
  await new Promise(resolve => setTimeout(resolve, 30))
  expect(node().contains(page.doc.activeElement)).toBe(false)
  expect(page.doc.activeElement).toBe(page.doc.body)

  // Another one: picked, then a reply typed into the same message while it goes.
  const second = (await f.call(veteran.session, 'POST', 'messages', { to: 'u-in', body: '第二件要处理的', kind: 'task' })).data
  await page.panel.loadMessages(true)
  await vi.waitFor(() => expect(page.detailText()).toContain('第二件要处理的'))
  const item = () => page.$('message-detail').querySelector(`[data-act-key="dm:${second.id}"]`)
  held.hold()
  item().querySelector(`[data-agent-anchor="dm:${second.id}|strip"]`).click()
  pick(menu, 'codex')
  ;[...item().querySelectorAll('.action-whisper button')].find(b => b.textContent.includes('回复')).click()
  const box = item().querySelector('.inline-reply-input')
  box.focus()
  box.value = '我先看一下，下午回你'
  box.dispatchEvent(new page.window.Event('input', { bubbles: true }))
  held.release()
  await vi.waitFor(() => expect(item().querySelector('.msg-meta .msg-status').textContent).toBe('已转给 Codex'))
  await page.panel.loadMessages(true)
  await new Promise(resolve => setTimeout(resolve, 30))
  const now = item().querySelector('.inline-reply-input')
  expect(now.value).toBe('我先看一下，下午回你')
  expect(page.doc.activeElement).toBe(now)
  expect(page.errors).toEqual([])
})

// ---- Composing in a reply box (reviews three to six). The page's own timers run on a clock the test moves, so the order
// of things is checked without depending on how busy the machine is: nothing here waits real milliseconds for the page.
const compose = (page, box, type, data = '') => box.dispatchEvent(new page.window.CompositionEvent(type, { bubbles: true, data }))
const typed = (page, box, value, isComposing) => { box.value = value; box.dispatchEvent(new page.window.InputEvent('input', { bubbles: true, isComposing })) }
// Work the page queued for right after the current one (focus put back after a redraw).
const microtasks = async () => { for (let i = 0; i < 10; i++) await Promise.resolve() }
// The next task of the event loop: a later task, not a later millisecond (the page's timers do not run on their own).
const nextTask = () => new Promise(resolve => setImmediate(resolve))
/** Takes over the page's setTimeout from now on: its timers run only when tick() moves the clock past them. */
function pageClock(page) {
  let now = 0, seq = 0
  const timers = new Map()
  page.window.setTimeout = (fn, ms = 0, ...args) => { const id = ++seq + 1e6; timers.set(id, { due: now + Math.max(0, Number(ms) || 0), fn, args, ms: Number(ms) || 0, order: seq }); return id }
  page.window.clearTimeout = id => { timers.delete(id) }
  async function tick(ms = 0) {
    const until = now + ms
    for (;;) {
      const next = [...timers.entries()].filter(([, x]) => x.due <= until).sort(([, a], [, b]) => (a.due - b.due) || (a.order - b.order))[0]
      if (!next) break
      const [id, timer] = next
      timers.delete(id)
      now = timer.due
      timer.fn(...timer.args)
      await microtasks()
    }
    now = until
    await microtasks()
  }
  return { tick, pending: ms => [...timers.values()].filter(x => ms === undefined || x.ms === ms).length }
}
async function replyBoxScene(t, options = {}) {
  const scene = await handoffScene(t, options)
  const { page, dm } = scene
  await page.panel.openConversation('u-old')
  await vi.waitFor(() => expect(page.detailText()).toContain('帮我整理下周的排期'))
  const item = () => page.$('message-detail').querySelector(`[data-act-key="dm:${dm.id}"]`)
  ;[...item().querySelectorAll('.action-whisper button')].find(b => b.textContent.includes('回复')).click()
  const box = item().querySelector('.inline-reply-input')
  box.focus()
  box.value = '好的'
  box.dispatchEvent(new page.window.Event('input', { bubbles: true }))
  return { ...scene, item, box, clock: pageClock(page) }
}

test('while an input method is composing in a reply box, a refresh waits, and is drawn once the characters are in', async t => {
  const { page, f, veteran, item, box, clock } = await replyBoxScene(t)
  compose(page, box, 'compositionstart')
  box.value = '好的 xia wu'
  // Something new comes in and the regular refresh runs: the box is the same node, its text untouched.
  await f.call(veteran.session, 'POST', 'messages', { to: 'u-in', body: '组字时来的新消息' })
  await page.panel.loadMessages(true)
  await clock.tick(0)
  expect(box.isConnected).toBe(true)
  expect(item().querySelector('.inline-reply-input')).toBe(box)
  expect(box.value).toBe('好的 xia wu')
  expect(page.detailText()).not.toContain('组字时来的新消息')
  // The characters go in: the owed redraw comes after, with the focus and the caret in the new box and the text in it.
  box.setSelectionRange(0, 0)
  typed(page, box, '好的下午', true)
  box.setSelectionRange(4, 4)
  compose(page, box, 'compositionend', '下午')
  expect(item().querySelector('.inline-reply-input')).toBe(box)
  await clock.tick(60)
  expect(page.detailText()).toContain('组字时来的新消息')
  const now = item().querySelector('.inline-reply-input')
  expect(now).not.toBe(box)
  expect(now.value).toBe('好的下午')
  expect(page.doc.activeElement).toBe(now)
  expect([now.selectionStart, now.selectionEnd]).toEqual([4, 4])
  expect(page.errors).toEqual([])
})

test('a hand-over that comes back while composing goes through once and shows when the composing is over', async t => {
  const held = heldHandoffs()
  const { page, f, veteran, menu } = await handoffScene(t, { before: held.before })
  await page.panel.openConversation('u-old')
  await vi.waitFor(() => expect(page.detailText()).toContain('帮我整理下周的排期'))
  const other = (await f.call(veteran.session, 'POST', 'messages', { to: 'u-in', body: '另一件要回的', kind: 'task' })).data
  await page.panel.loadMessages(true)
  await vi.waitFor(() => expect(page.detailText()).toContain('另一件要回的'))
  const first = () => itemWith(page, '帮我整理下周的排期')
  const second = () => page.$('message-detail').querySelector(`[data-act-key="dm:${other.id}"]`)
  held.hold()
  first().querySelector('[data-agent-anchor$="|strip"]').click()
  pick(menu, 'claude')
  ;[...second().querySelectorAll('.action-whisper button')].find(b => b.textContent.includes('回复')).click()
  const box = second().querySelector('.inline-reply-input')
  box.focus()
  const clock = pageClock(page)
  compose(page, box, 'compositionstart')
  typed(page, box, 'zheng zai', true)
  held.release()
  // The request went once and the toast said so (waited for as a condition, the answer comes over the network).
  await vi.waitFor(() => expect([...page.$('toast-host').children].map(n => n.textContent)).toContain('已转给 Claude，指令已复制'), { timeout: 5000 })
  expect(held.calls).toHaveLength(1)
  // The conversation is not drawn yet, so the box and its letters stay, and the title row is as it was.
  await clock.tick(0)
  expect(second().querySelector('.inline-reply-input')).toBe(box)
  expect(box.value).toBe('zheng zai')
  expect(first().querySelector('.msg-meta .msg-status')?.textContent || '').not.toBe('已转给 Claude')
  typed(page, box, '正在', true)
  compose(page, box, 'compositionend', '正在')
  await clock.tick(60)
  expect(first().querySelector('.msg-meta .msg-status').textContent).toBe('已转给 Claude')
  expect(second().querySelector('.inline-reply-input').value).toBe('正在')
  expect(held.calls).toHaveLength(1)
  expect(page.errors).toEqual([])
})

test('a composing that never says it ended stops holding the page once its box loses the focus', async t => {
  const { page, f, veteran, box, clock } = await replyBoxScene(t)
  compose(page, box, 'compositionstart')
  await f.call(veteran.session, 'POST', 'messages', { to: 'u-in', body: '失焦前来的' })
  await page.panel.loadMessages(true)
  await clock.tick(0)
  expect(page.detailText()).not.toContain('失焦前来的')
  box.blur()
  await clock.tick(0)
  expect(page.detailText()).toContain('失焦前来的')
  // And from then on the refresh draws as usual.
  await f.call(veteran.session, 'POST', 'messages', { to: 'u-in', body: '失焦后来的' })
  await page.panel.loadMessages(true)
  expect(page.detailText()).toContain('失焦后来的')
  expect(page.errors).toEqual([])
})

test('a composing that ends without saying so is over at a plain input, a plain key, or after eight quiet seconds', async t => {
  for (const way of ['input', 'keydown', 'quiet']) {
    const { page, f, veteran, box, clock } = await replyBoxScene(t)
    compose(page, box, 'compositionstart')
    expect(clock.pending(8000), way).toBe(1)
    const body = `取消组字之前来的（${way}）`
    await f.call(veteran.session, 'POST', 'messages', { to: 'u-in', body })
    await page.panel.loadMessages(true)
    // Not a moment before eight seconds is it taken as over.
    if (way === 'quiet') await clock.tick(7999)
    else await clock.tick(0)
    expect(page.detailText(), way).not.toContain(body)
    if (way === 'input') box.dispatchEvent(new page.window.InputEvent('input', { bubbles: true, isComposing: false }))
    if (way === 'keydown') box.dispatchEvent(new page.window.KeyboardEvent('keydown', { bubbles: true, key: 'a', isComposing: false }))
    await clock.tick(way === 'quiet' ? 1 : 0)
    expect(page.detailText(), way).toContain(body)
    expect(clock.pending(8000), way).toBe(0)
    const later = `之后又来的（${way}）`
    await f.call(veteran.session, 'POST', 'messages', { to: 'u-in', body: later })
    await page.panel.loadMessages(true)
    expect(page.detailText(), way).toContain(later)
    expect(page.errors, way).toEqual([])
  }
})

test('while the redraw waits for composing, a 转给 AI left on screen for a recalled message does nothing', async t => {
  const held = heldHandoffs()
  const { page, f, veteran, group, copied } = await handoffScene(t, { before: held.before })
  await page.panel.openGroup(group.id)
  await vi.waitFor(() => expect(page.detailText()).toContain('@钱七 你看下这个'))
  // Composing in the report box of the group job.
  const job = () => itemWith(page, '群里的活：整理排期')
  ;[...job().querySelectorAll('.action-whisper button')].find(b => b.textContent.trim() === '完成').click()
  const box = job().querySelector('.inline-reply-input')
  box.focus()
  const clock = pageClock(page)
  compose(page, box, 'compositionstart')
  // The message is recalled; the refresh has the news, the screen does not yet.
  const target = (await f.call(veteran.session, 'GET', `groups/${group.id}`)).data.messages.find(m => m.body.includes('你看下这个'))
  await f.call(veteran.session, 'POST', `groups/${group.id}/messages/${target.id}/recall`, {})
  await page.panel.loadMessages(true)
  await clock.tick(0)
  const stale = itemWith(page, '@钱七 你看下这个')
  expect(stale).toBeTruthy()
  const before = copied.length
  page.$('toast-host').replaceChildren()
  for (const button of stale.querySelectorAll('[data-agent-anchor]')) button.click()
  await clock.tick(0)
  expect(page.$('agent-pick-menu').hidden).toBe(true)
  expect([...page.$('toast-host').children].map(n => n.textContent)).toContain('这条消息已经撤回或处理过了')
  expect(copied.length).toBe(before)
  expect(page.panel.state.groupHandedLocal.size).toBe(0)
  expect(held.calls).toEqual([])
  // Composing over: the screen catches up, and the message shows as recalled.
  compose(page, box, 'compositionend')
  await clock.tick(60)
  expect(itemWith(page, '@钱七 你看下这个')).toBeUndefined()
  expect(page.detailText()).toContain('撤回')
  expect(copied.length).toBe(before)
  expect(held.calls).toEqual([])
  expect(page.errors).toEqual([])
})

test('while the redraw waits for composing, a 转给 AI left on a result card that is gone does nothing', async t => {
  const held = heldHandoffs()
  const { page, f, copied } = await handoffScene(t, { before: held.before })
  await page.panel.openConversation('u-old')
  await vi.waitFor(() => expect(page.detailText()).toContain('看完了，有两处要改'))
  const incoming = itemWith(page, '帮我整理下周的排期')
  ;[...incoming.querySelectorAll('.action-whisper button')].find(b => b.textContent.includes('回复')).click()
  const box = itemWith(page, '帮我整理下周的排期').querySelector('.inline-reply-input')
  box.focus()
  const clock = pageClock(page)
  compose(page, box, 'compositionstart')
  // The job whose result the card shows is deleted on this side, from another tab.
  const session = page.window.sessionStorage.getItem('dazi-panel-session')
  const mine = page.panel.state.sent.find(m => m.body === '投放复盘你看下')
  await f.call(session, 'POST', `messages/${mine.id}/delete`)
  await page.panel.loadMessages(true)
  await clock.tick(0)
  const card = itemWith(page, '看完了，有两处要改')
  expect(card).toBeTruthy()
  const before = copied.length
  page.$('toast-host').replaceChildren()
  card.querySelector('[data-agent-anchor]').click()
  await clock.tick(0)
  expect(page.$('agent-pick-menu').hidden).toBe(true)
  expect([...page.$('toast-host').children].map(n => n.textContent)).toContain('这条消息已经撤回或处理过了')
  expect(copied.length).toBe(before)
  expect(held.calls).toEqual([])
  compose(page, box, 'compositionend')
  await clock.tick(60)
  expect(itemWith(page, '看完了，有两处要改')).toBeUndefined()
  expect(copied.length).toBe(before)
  expect(page.errors).toEqual([])
})

async function composeWithNews(t, body) {
  const scene = await replyBoxScene(t)
  const { page, f, veteran, box, clock } = scene
  box.setSelectionRange(box.value.length, box.value.length)
  compose(page, box, 'compositionstart')
  typed(page, box, '好的 xia', true)
  await f.call(veteran.session, 'POST', 'messages', { to: 'u-in', body })
  await page.panel.loadMessages(true)
  await clock.tick(0)
  expect(page.detailText()).not.toContain(body)
  return scene
}
const draftOf = (page, dm) => page.panel.state.wbDrafts.get(`dm:${dm.id}`)

test('when the end of composing comes before its last input, the box still holds every character after the redraw', async t => {
  const { page, item, box, clock } = await composeWithNews(t, '组字收尾时来的')
  compose(page, box, 'compositionend', '下午')
  // The last input event has not come yet; only the value is there.
  box.value = '好的下午'
  await clock.tick(60)
  expect(page.detailText()).toContain('组字收尾时来的')
  const now = item().querySelector('.inline-reply-input')
  expect(now).not.toBe(box)
  expect(now.value).toBe('好的下午')
  expect(page.errors).toEqual([])
})

test('compositionend first and the last input a task later: the redraw waits for it, and nothing is lost', async t => {
  const { page, item, box, dm, clock } = await composeWithNews(t, '收尾跨任务时来的')
  compose(page, box, 'compositionend', '下午')
  // A task later, before the input comes: still the same box on the page.
  await nextTask()
  await clock.tick(0)
  expect(item().querySelector('.inline-reply-input')).toBe(box)
  box.value = '好的下午'
  box.setSelectionRange(4, 4)
  box.dispatchEvent(new page.window.InputEvent('input', { bubbles: true, isComposing: false }))
  // Drawn right after that input, without waiting out the short wait.
  await clock.tick(0)
  expect(page.detailText()).toContain('收尾跨任务时来的')
  const now = item().querySelector('.inline-reply-input')
  expect(now).not.toBe(box)
  expect(now.value).toBe('好的下午')
  expect(draftOf(page, dm)).toBe('好的下午')
  expect(page.doc.activeElement).toBe(now)
  expect([now.selectionStart, now.selectionEnd]).toEqual([4, 4])
  expect(page.errors).toEqual([])
})

test('the last input before compositionend, as Chrome sends them: drawn after the short wait, every character there', async t => {
  const { page, item, box, dm, clock } = await composeWithNews(t, 'Chrome 顺序时来的')
  box.setSelectionRange(0, 0)
  typed(page, box, '好的下午', true)
  box.setSelectionRange(4, 4)
  compose(page, box, 'compositionend', '下午')
  await clock.tick(59)
  expect(item().querySelector('.inline-reply-input')).toBe(box)
  await clock.tick(1)
  expect(page.detailText()).toContain('Chrome 顺序时来的')
  const now = item().querySelector('.inline-reply-input')
  expect(now.value).toBe('好的下午')
  expect(draftOf(page, dm)).toBe('好的下午')
  expect(page.doc.activeElement).toBe(now)
  expect(page.errors).toEqual([])
})

test('compositionend and no input at all: drawn after the short wait, with the box as it was', async t => {
  const { page, item, box, dm, clock } = await composeWithNews(t, '没有收尾输入时来的')
  box.value = '好的下午'
  compose(page, box, 'compositionend', '下午')
  await nextTask()
  await clock.tick(59)
  expect(item().querySelector('.inline-reply-input')).toBe(box)
  expect(page.detailText()).not.toContain('没有收尾输入时来的')
  await clock.tick(1)
  expect(page.detailText()).toContain('没有收尾输入时来的')
  expect(item().querySelector('.inline-reply-input').value).toBe('好的下午')
  expect(draftOf(page, dm)).toBe('好的下午')
  expect(page.errors).toEqual([])
})

test('a second word begun right after the first is not cut short by the first one\'s wait', async t => {
  const { page, item, box, dm, clock } = await composeWithNews(t, '连打两个词时来的')
  typed(page, box, '好的下午', true)
  compose(page, box, 'compositionend', '下午')
  // 15 ms later the next word begins, and goes on well past the first one's short wait.
  await clock.tick(15)
  compose(page, box, 'compositionstart')
  typed(page, box, '好的下午 san dian', true)
  await clock.tick(100)
  expect(item().querySelector('.inline-reply-input')).toBe(box)
  expect(box.value).toBe('好的下午 san dian')
  expect(page.detailText()).not.toContain('连打两个词时来的')
  // The second word goes in and its last input comes a task later: drawn once, both words there.
  compose(page, box, 'compositionend', '三点')
  await nextTask()
  await clock.tick(0)
  expect(item().querySelector('.inline-reply-input')).toBe(box)
  typed(page, box, '好的下午三点', false)
  await clock.tick(0)
  expect(page.detailText()).toContain('连打两个词时来的')
  const now = item().querySelector('.inline-reply-input')
  expect(now).not.toBe(box)
  expect(now.value).toBe('好的下午三点')
  expect(draftOf(page, dm)).toBe('好的下午三点')
  expect(page.doc.activeElement).toBe(now)
  // Nothing left to draw again: the redraw came once.
  await clock.tick(100)
  expect(item().querySelector('.inline-reply-input')).toBe(now)
  expect(page.errors).toEqual([])
})

test('composition events of another box leave the one that is composing alone', async t => {
  const { page, item, box, clock } = await composeWithNews(t, '别的输入框结束组字时来的')
  const other = page.$('conversation-input')
  expect(other).toBeTruthy()
  for (const type of ['compositionstart', 'compositionend']) other.dispatchEvent(new page.window.CompositionEvent(type, { bubbles: true }))
  other.dispatchEvent(new page.window.InputEvent('input', { bubbles: true, isComposing: false }))
  other.dispatchEvent(new page.window.KeyboardEvent('keydown', { bubbles: true, key: 'a' }))
  await clock.tick(100)
  // The compositionstart above came from a box that never had the focus: had it counted, the first box would be let go.
  expect(item().querySelector('.inline-reply-input')).toBe(box)
  expect(page.detailText()).not.toContain('别的输入框结束组字时来的')
})

test('a plain key while waiting for the last input does not draw at once: the input or the short wait does', async t => {
  const { page, item, box, clock } = await composeWithNews(t, '收尾时按键来的')
  box.value = '好的下午'
  compose(page, box, 'compositionend', '下午')
  box.dispatchEvent(new page.window.KeyboardEvent('keydown', { bubbles: true, key: 'ArrowLeft', isComposing: false }))
  await clock.tick(59)
  expect(item().querySelector('.inline-reply-input')).toBe(box)
  expect(page.detailText()).not.toContain('收尾时按键来的')
  await clock.tick(1)
  expect(page.detailText()).toContain('收尾时按键来的')
  expect(item().querySelector('.inline-reply-input').value).toBe('好的下午')
  expect(page.errors).toEqual([])
})

// ---- 项目上下级 on the settings page: filing a project under a parent, ending it, answering requests ----
const PARENT_PEOPLE = { jia: { id: 'u-jia', name: '甲' }, yi: { id: 'u-yi', name: '乙' }, bing: { id: 'u-bing', name: '丙' }, boss: { id: 'u-boss', name: '管理员' } }
/** 甲 runs 北山酒店 and 北山酒店官号; 乙 runs 北山酒店信息流, where 丙 is a member; 管理员 is an administrator in none of them. */
async function parentScene(t, fixture = {}) {
  const f = await openPanelFixture({ people: PARENT_PEOPLE, ...fixture })
  t.onTestFinished(f.close)
  const sessions = {}
  for (const word of Object.keys(PARENT_PEOPLE)) sessions[word] = (await f.webSignIn(word)).session
  await f.identity.updateUser('u-boss', { isAdmin: true })
  const make = async (word, name) => (await f.call(sessions[word], 'POST', 'settings/projects', { name, client: '北山酒店' })).data.project
  const hotel = await make('jia', '北山酒店'), official = await make('jia', '北山酒店官号'), feed = await make('yi', '北山酒店信息流')
  await f.identity.setMember(feed.id, 'u-bing', 'member', 'test')
  return { f, sessions, hotel, official, feed }
}
const openProjects = async page => {
  page.$('profile-trigger').click(); page.$('open-settings').click()
  page.doc.querySelector('[data-settings-tab="projects"]').click()
  await vi.waitFor(() => expect(page.doc.querySelectorAll('details.settings-project').length).toBeGreaterThan(0))
}
const projectRow = (page, name) => [...page.doc.querySelectorAll('details.settings-project')].find(d => d.querySelector('summary strong').textContent.replace('└ ', '') === name)
const openRow = async (page, name) => {
  const details = await vi.waitFor(() => { const d = projectRow(page, name); expect(d).toBeTruthy(); return d })
  if (!details.open) { details.open = true; details.dispatchEvent(new page.window.Event('toggle')) }
  return vi.waitFor(() => { const block = projectRow(page, name).querySelector('[data-parent-block]'); expect(block?.children.length).toBeGreaterThan(0); return block })
}
const press = (node, text) => [...node.querySelectorAll('button')].find(b => b.textContent === text).click()
const lastToast = page => [...page.$('toast-host').children].at(-1)?.textContent ?? ''
/**
 * Every request the page makes under settings/ is counted while it is on its way, and its answer while the page reads
 * it. The page starts reading in the same turn of the event loop as the answer comes, so a check in a later turn never
 * finds the count at nothing in between; an answer it never reads (a 401, say) is no longer counted once it has come.
 * The function returned waits until nothing is counted, and nothing has started by the next turn of the event loop:
 * whatever those answers led the page to draw has been drawn by then.
 */
const watchSettingsCalls = page => {
  let open = 0
  const fetchBefore = page.window.fetch
  page.window.fetch = (path, init) => {
    const call = fetchBefore(path, init)
    if (!String(path).includes('/api/settings/')) return call
    open++
    return call.then(response => {
      const read = response.json.bind(response)
      response.json = () => { open++; return read().finally(() => { open-- }) }
      return response
    }).finally(() => { open-- })
  }
  return async () => {
    do {
      await vi.waitFor(() => expect(open).toBe(0), { timeout: 5000 })
      await new Promise(resolve => setTimeout(resolve, 0))
    } while (open)
  }
}

test('the panel routes for 项目上下级 say what a link opens up before it is made, and follow the same rules as the Skill', async t => {
  const { f, sessions, hotel, official, feed } = await parentScene(t)
  const call = (word, method, path, body) => f.call(sessions[word], method, `settings/${path}`, body)
  expect((await f.call(null, 'GET', `settings/projects/${feed.id}/parent`)).status).toBe(401)
  expect((await call('yi', 'GET', `projects/${feed.id}/parent`)).data).toMatchObject({ parent: null, canLink: true, canUnlink: false, pending: [] })
  // Whoever is not its owner is offered nothing and can do nothing.
  expect((await call('bing', 'GET', `projects/${feed.id}/parent`)).data).toMatchObject({ canLink: false, canManage: false })
  expect((await call('bing', 'GET', `projects/${feed.id}/parent/candidates`)).status).toBe(403)
  expect((await call('bing', 'POST', `projects/${feed.id}/parent`, { parent: hotel.id })).status).toBe(403)
  expect((await call('jia', 'POST', `projects/${feed.id}/parent`, { parent: hotel.id })).status).toBe(403)
  // The picker: projects that take part and are not filed under anything; `direct` where no one else has to agree.
  expect((await call('yi', 'GET', `projects/${feed.id}/parent/candidates`)).data.candidates).toEqual([
    { id: hotel.id, name: '北山酒店', client: '北山酒店', direct: false }, { id: official.id, name: '北山酒店官号', client: '北山酒店', direct: false }])
  expect((await call('jia', 'GET', `projects/${official.id}/parent/candidates`)).data.candidates.map(c => [c.name, c.direct])).toEqual([['北山酒店', true], ['北山酒店信息流', false]])
  // What it opens up, asked first; nothing has changed yet.
  const preview = (await call('yi', 'POST', `projects/${feed.id}/parent/preview`, { parent: hotel.id })).data
  expect(preview).toMatchObject({ direct: false, impact: { parentEntries: 12, newReaders: 2 }, warning: expect.stringContaining('2 人会因此新获得上级的只读') })
  expect((await f.kb.parentOf(feed.id))).toBeNull()
  expect((await call('yi', 'POST', `projects/${feed.id}/parent/preview`, { parent: hotel.id, force: true })).status).toBe(400)
  expect((await call('yi', 'POST', `projects/${feed.id}/parent/preview`, { parent: feed.id })).status).toBe(400)

  const asked = (await call('yi', 'POST', `projects/${feed.id}/parent`, { parent: hotel.id })).data
  expect(asked).toMatchObject({ status: 'pending', request: { status: 'pending' } })
  expect((await call('yi', 'GET', `projects/${feed.id}/parent`)).data).toMatchObject({ canLink: false, pending: [{ id: asked.request.id }] })
  expect((await call('yi', 'GET', 'project-parents/requests')).data.incoming).toEqual([])
  const waiting = (await call('jia', 'GET', 'project-parents/requests')).data.incoming
  expect(waiting).toEqual([expect.objectContaining({ id: asked.request.id, impact: { parentEntries: 12, newReaders: 2 }, warning: expect.stringContaining('全部内容') })])
  expect((await call('jia', 'GET', `projects/${hotel.id}/parent`)).data.pending[0]).toMatchObject({ id: asked.request.id, warning: expect.stringContaining('全部内容') })
  expect((await call('yi', 'POST', `project-parents/requests/${asked.request.id}/approve`, {})).status).toBe(403)
  expect((await call('bing', 'POST', `project-parents/requests/${asked.request.id}/approve`, {})).status).toBe(404)
  expect((await call('jia', 'POST', `project-parents/requests/${asked.request.id}/approve`, {})).data.status).toBe('linked')
  expect((await call('jia', 'GET', `projects/${hotel.id}/parent`)).data).toMatchObject({ children: [{ id: feed.id, name: '北山酒店信息流' }], canLink: false })
  expect((await call('bing', 'GET', `projects/${feed.id}/parent`)).data).toMatchObject({ parent: { name: '北山酒店' }, canUnlink: false })
  expect((await call('bing', 'POST', `projects/${feed.id}/parent/clear`, {})).status).toBe(403)
  // The parent's owner ends it from their side.
  expect((await call('jia', 'POST', `projects/${feed.id}/parent/clear`, {})).data.status).toBe('cleared')

  // An administrator files any two projects that take part, at once, and ends it; a personal space is not offered.
  const all = (await call('boss', 'GET', `projects/${feed.id}/parent/candidates`)).data.candidates
  expect(all.map(c => [c.name, c.direct])).toEqual([['北山酒店', true], ['北山酒店官号', true]])
  expect((await call('boss', 'POST', `projects/${feed.id}/parent/preview`, { parent: official.id })).data.direct).toBe(true)
  expect((await call('boss', 'POST', `projects/${feed.id}/parent`, { parent: official.id })).data).toMatchObject({ status: 'linked', parent: { name: '北山酒店官号' } })
  expect((await call('boss', 'GET', `projects/${official.id}/parent`)).data).toMatchObject({ children: [{ name: '北山酒店信息流' }], canLink: false })
  expect((await call('boss', 'POST', `projects/${feed.id}/parent/clear`, {})).data.status).toBe('cleared')
})

test('the settings page files a project under a parent: pick, see what it opens up, ask, take back; the parent\'s owner is told and answers', async t => {
  const { f, sessions, hotel, feed } = await parentScene(t)
  const yi = await openPanelPage(t, f, sessions.yi)
  await openProjects(yi)
  // Nothing waits for 乙: no hint.
  expect(yi.doc.querySelector('[data-parent-requests]')).toBeNull()
  let block = await openRow(yi, '北山酒店信息流')
  expect(block.textContent).toContain('没有上级项目')
  press(block, '归到上级项目…')
  await vi.waitFor(() => expect(block.textContent).toContain('选这个'))
  expect([...block.querySelectorAll('.settings-member-name')].map(n => n.textContent)).toEqual(['没有上级项目', '北山酒店', '北山酒店官号'])
  // The picker is the panel's own rows, not a native select.
  expect(block.querySelector('select')).toBeNull()
  const search = block.querySelector('input[type="search"]')
  search.value = '官号'; search.dispatchEvent(new yi.window.Event('input', { bubbles: true }))
  expect([...block.querySelectorAll('.settings-member-name')].map(n => n.textContent)).toEqual(['没有上级项目', '北山酒店官号'])
  search.value = '查无此项目'; search.dispatchEvent(new yi.window.Event('input', { bubbles: true }))
  expect(block.textContent).toContain('没有找到这个名字的项目')
  search.value = ''; search.dispatchEvent(new yi.window.Event('input', { bubbles: true }))
  // Picked: what it opens up is shown first, and who has to agree.
  ;[...block.querySelectorAll('.settings-member')].find(r => r.textContent.includes('北山酒店') && !r.textContent.includes('官号') && r.textContent.includes('选这个')).querySelector('button').click()
  await vi.waitFor(() => expect(block.textContent).toContain('发申请'))
  expect(block.textContent).toContain('挂上之后，「北山酒店信息流」里能读的人就能搜到、读到「北山酒店」的全部内容')
  expect(block.textContent).toContain('上级现有 12 条沉淀条目')
  expect(block.textContent).toContain('下级有2 人会因此新获得上级的只读')
  expect(block.textContent).toContain('确认后发给「北山酒店」的负责人，对方同意才生效。')
  expect(await f.kb.listParentRequests({ status: 'pending' })).toEqual([])
  // 取消 puts the choice away without asking for anything.
  press(block, '取消')
  expect(block.textContent).not.toContain('发申请')
  ;[...block.querySelectorAll('.settings-member')].find(r => r.textContent.includes('北山酒店') && !r.textContent.includes('官号') && r.textContent.includes('选这个')).querySelector('button').click()
  await vi.waitFor(() => expect(block.textContent).toContain('发申请'))
  press(block, '发申请')
  await vi.waitFor(() => expect(block.textContent).toContain('已发申请，等「北山酒店」的负责人同意'))
  expect(lastToast(yi)).toBe('已发申请，等「北山酒店」的负责人同意')
  expect(block.textContent).toContain('撤回')
  expect(block.textContent).not.toContain('归到上级项目…')
  expect(f.notices.map(n => n.to)).toEqual(['u-jia'])
  // Taken back, and asked again.
  press(block, '撤回')
  await vi.waitFor(() => expect(block.textContent).toContain('没有上级项目'))
  expect(lastToast(yi)).toBe('已撤回申请')
  expect(await f.kb.listParentRequests({ status: 'pending' })).toEqual([])
  expect((await f.call(sessions.yi, 'POST', `settings/projects/${feed.id}/parent`, { parent: hotel.id })).data.status).toBe('pending')

  // 甲 runs the parent: a quiet line at the top, which opens the project it is about.
  const jia = await openPanelPage(t, f, sessions.jia)
  await openProjects(jia)
  const hint = await vi.waitFor(() => { const node = jia.doc.querySelector('[data-parent-requests]'); expect(node).toBeTruthy(); return node })
  expect(hint.textContent).toContain('有 1 个项目上下级申请等你处理')
  expect(projectRow(jia, '北山酒店').open).toBe(false)
  press(hint, '去处理')
  expect(projectRow(jia, '北山酒店').open).toBe(true)
  block = await vi.waitFor(() => { const found = projectRow(jia, '北山酒店').querySelector('[data-parent-block]'); expect(found?.textContent).toContain('申请归到这里'); return found })
  expect(block.textContent).toContain('「北山酒店信息流」申请归到这里')
  expect(block.textContent).toContain('乙 发起')
  expect(block.textContent).toContain('下级有2 人会因此新获得上级的只读')
  // A parent with nothing filed under it yet could itself still be filed somewhere.
  expect(block.textContent).toContain('归到上级项目…')
  press(block, '同意')
  await vi.waitFor(() => expect(lastToast(jia)).toBe('已同意，「北山酒店信息流」归到了这里'))
  // The list is drawn again with the project still open: the child is named under it, the hint is gone, and a parent
  // with children is not offered a parent of its own.
  block = await vi.waitFor(() => { const found = projectRow(jia, '北山酒店')?.querySelector('[data-parent-block]'); expect(found?.textContent).toContain('下级项目'); return found })
  expect(projectRow(jia, '北山酒店').open).toBe(true)
  expect(block.textContent).toContain('北山酒店信息流')
  expect(block.textContent).not.toContain('归到上级项目…')
  expect(jia.doc.querySelector('[data-parent-requests]')).toBeNull()
  expect((await f.kb.parentOf(feed.id)).id).toBe(hotel.id)

  // 乙 sees the parent and ends it in two steps.
  const again = await openPanelPage(t, f, sessions.yi)
  await openProjects(again)
  block = await openRow(again, '北山酒店信息流')
  expect(block.textContent).toContain('上级项目：北山酒店')
  const confirmNote = '解除后，「北山酒店信息流」的成员不再能搜到、读到「北山酒店」的内容；两边的内容和成员都不动。'
  const confirmBox = [...block.querySelectorAll('div')].find(d => d.textContent.startsWith(confirmNote))
  expect(confirmBox.hidden).toBe(true)
  press(block, '解除')
  expect(confirmBox.hidden).toBe(false)
  expect((await f.kb.parentOf(feed.id)).id).toBe(hotel.id)
  press(confirmBox, '取消')
  expect(confirmBox.hidden).toBe(true)
  press(block, '解除'); press(confirmBox, '确认解除')
  await vi.waitFor(() => expect(lastToast(again)).toBe('已解除和「北山酒店」的归属'))
  expect(await f.kb.parentOf(feed.id)).toBeNull()
  block = await vi.waitFor(() => { const found = projectRow(again, '北山酒店信息流')?.querySelector('[data-parent-block]'); expect(found?.textContent).toContain('没有上级项目'); return found })
  for (const page of [yi, jia, again]) expect(page.errors).toEqual([])
})

test('whoever runs both projects files one under the other at once, ends it from the parent\'s side, and rejects a request', async t => {
  const { f, sessions, hotel, official, feed } = await parentScene(t)
  const jia = await openPanelPage(t, f, sessions.jia)
  await openProjects(jia)
  let block = await openRow(jia, '北山酒店官号')
  press(block, '归到上级项目…')
  await vi.waitFor(() => expect(block.textContent).toContain('选这个'))
  ;[...block.querySelectorAll('.settings-member')].find(r => r.querySelector('.settings-member-name').textContent === '北山酒店').querySelector('button').click()
  await vi.waitFor(() => expect(block.textContent).toContain('确认归到「北山酒店」'))
  expect(block.textContent).toContain('你也是「北山酒店」的负责人，确认后立即生效。')
  press(block, '确认归到「北山酒店」')
  await vi.waitFor(() => expect(lastToast(jia)).toBe('已归到「北山酒店」'))
  expect((await f.kb.parentOf(official.id)).id).toBe(hotel.id)
  // The list now shows the child under its parent, opened where it was.
  await vi.waitFor(() => expect(projectRow(jia, '北山酒店官号')?.querySelector('summary strong').textContent).toBe('└ 北山酒店官号'))
  block = await vi.waitFor(() => { const found = projectRow(jia, '北山酒店官号').querySelector('[data-parent-block]'); expect(found?.textContent).toContain('上级项目：北山酒店'); return found })
  // From the parent's row: the child is listed, and ended there with the same second step.
  block = await openRow(jia, '北山酒店')
  expect(block.textContent).toContain('下级项目')
  press(block, '解除')
  expect(block.textContent).toContain('解除后，「北山酒店官号」的成员不再能搜到、读到「北山酒店」的内容；两边的内容和成员都不动。')
  press([...block.querySelectorAll('div')].find(d => !d.hidden && d.querySelector('button.danger')), '确认解除')
  await vi.waitFor(() => expect(lastToast(jia)).toBe('已解除「北山酒店官号」的归属'))
  expect(await f.kb.parentOf(official.id)).toBeNull()
  // A request from 乙, rejected.
  const asked = (await f.call(sessions.yi, 'POST', `settings/projects/${feed.id}/parent`, { parent: hotel.id })).data
  await openProjects(jia)
  block = await vi.waitFor(() => { const row = projectRow(jia, '北山酒店'); expect(row).toBeTruthy(); if (!row.open) { row.open = true; row.dispatchEvent(new jia.window.Event('toggle')) } const found = row.querySelector('[data-parent-block]'); expect(found?.textContent).toContain('申请归到这里'); return found })
  press(block, '拒绝')
  await vi.waitFor(() => expect(lastToast(jia)).toBe('已拒绝'))
  expect((await f.kb.getParentRequest(asked.request.id)).status).toBe('rejected')
  expect(await f.kb.parentOf(feed.id)).toBeNull()
  expect(jia.errors).toEqual([])
})

// Opening 设置 draws its tab, a click on a tab draws it again, and the project list is a few requests away. The draw
// started last is the one on the page: one that comes back after it changes nothing there.
test('a draw of the settings page that comes back after a newer one leaves the page alone: a project opened meanwhile stays open, another tab stays shown', async t => {
  // The next list of projects asked for is answered only when the test lets it go.
  let held = null
  const holdNextList = () => {
    const hold = {}
    hold.reached = new Promise(resolve => { hold.arrived = resolve })
    hold.gate = new Promise(resolve => { hold.release = resolve })
    held = hold
    return hold
  }
  const before = app => app.get(`${PANEL}/api/settings/projects`, async (req, res, next) => { const hold = held; held = null; if (hold) { hold.arrived(); await hold.gate } next() })
  const { f, sessions, hotel, feed } = await parentScene(t, { before })
  await f.call(sessions.yi, 'POST', `settings/projects/${feed.id}/parent`, { parent: hotel.id })
  const jia = await openPanelPage(t, f, sessions.jia)
  const settled = watchSettingsCalls(jia)

  // 设置 asks for the list (held here), then 项目 asks again; the hint and the project it opens are from the second.
  const first = holdNextList()
  jia.$('profile-trigger').click(); jia.$('open-settings').click()
  await first.reached
  jia.doc.querySelector('[data-settings-tab="projects"]').click()
  const hint = await vi.waitFor(() => { const node = jia.doc.querySelector('[data-parent-requests]'); expect(node).toBeTruthy(); return node })
  press(hint, '去处理')
  const row = projectRow(jia, '北山酒店')
  expect(row.open).toBe(true)
  const block = await vi.waitFor(() => { const found = row.querySelector('[data-parent-block]'); expect(found?.textContent).toContain('「北山酒店信息流」申请归到这里'); return found })
  // The first answer comes now: the project stays open with the request in it, and the list is not drawn over it.
  first.release()
  await settled()
  expect(projectRow(jia, '北山酒店')).toBe(row)
  expect(row.open).toBe(true)
  expect(row.querySelector('[data-parent-block]')).toBe(block)
  expect(block.textContent).toContain('「北山酒店信息流」申请归到这里')
  expect(jia.doc.querySelectorAll('[data-parent-requests]')).toHaveLength(1)

  // 偏好 chosen while the list is on its way stays shown when the list comes.
  const second = holdNextList()
  jia.doc.querySelector('[data-settings-tab="projects"]').click()
  await second.reached
  jia.doc.querySelector('[data-settings-tab="preferences"]').click()
  expect(jia.doc.querySelector('.accent-pick')).not.toBeNull()
  second.release()
  await settled()
  expect(jia.doc.querySelector('.accent-pick')).not.toBeNull()
  expect(jia.doc.querySelector('details.settings-project')).toBeNull()
  expect(jia.doc.querySelector('[data-settings-tab="preferences"]').getAttribute('aria-selected')).toBe('true')
  expect(jia.errors).toEqual([])
})

test('an older server, or a project that takes no part, leaves the settings page as it was', async t => {
  // The routes for 项目上下级 answer 404 here, as a server from before them would.
  const f = await openPanelFixture({ people: PARENT_PEOPLE, before: app => app.use(`${PANEL}/api/settings`, (req, res, next) => /\/parent(\/|$)|project-parents/.test(req.path) ? res.status(404).json({ error: 'not found' }) : next()) })
  t.onTestFinished(f.close)
  const session = (await f.webSignIn('jia')).session
  await f.call(session, 'POST', 'settings/projects', { name: '北山酒店', client: '北山酒店' })
  const page = await openPanelPage(t, f, session)
  await openProjects(page)
  expect(page.doc.querySelector('[data-parent-requests]')).toBeNull()
  const details = projectRow(page, '北山酒店')
  details.open = true; details.dispatchEvent(new page.window.Event('toggle'))
  await vi.waitFor(() => expect(details.textContent).toContain('生成邀请链接'))
  expect(details.querySelector('[data-parent-block]').children.length).toBe(0)
  expect(page.errors).toEqual([])
})

test('a web page kept as an entry\'s original is shown sandboxed through a short-lived address, cleaned, and only to people of its project', async t => {
  const page = Buffer.from('<html><head><style>h1{color:#244b40}</style><script>alert(1)</script></head><body><h1>知识稿</h1><p onclick="x()">正文</p></body></html>')
  const id = 'f'.repeat(32), sheet = 'b'.repeat(32), huge = 'c'.repeat(32), remote = 'd'.repeat(32)
  const originals = {
    p1: { [id]: { name: '知识稿.html', mime: 'text/html', size: page.length, buffer: page, storage: 'db' }, [sheet]: { name: '日报.xlsx', mime: 'application/octet-stream', size: 3, buffer: Buffer.from('abc'), storage: 'db' },
      [huge]: { name: '大网页.htm', mime: 'text/html', size: MAX_HTML_PREVIEW + 1, buffer: Buffer.alloc(1), storage: 'db' }, [remote]: { name: '远端.html', mime: 'text/html', size: 10, storage: 's3' } },
  }
  const original = { id, name: '知识稿.html', size: page.length, preview: true }
  const found = (scope, fileId) => { const file = originals[scope.project.id]?.[fileId]; if (!file) throw Object.assign(new Error('文件不存在，或不在当前项目'), { statusCode: 404 }); return file }
  let reads = 0
  const context = {
    // Asking what a file is costs nothing; reading it is counted.
    fileInfo: async (scope, fileId) => { const { name, mime, size, storage } = found(scope, fileId); return { name, mime, size, storage } },
    file: async (scope, fileId) => { reads += 1; return found(scope, fileId) },
    noteContent: async (scope, uri) => ({ uri, title: '知识稿', content: '# 知识稿', tags: [], editable: true, rev: 'r', editBlocked: '', original }),
    read: async (scope, { uri }) => ({ uri, content: '# 知识稿' }),
  }
  const { call, signIn, messages } = await setup(t, { context })
  const li = await signIn('zyp_li'), zhao = await signIn('zyp_zhao')

  // The panel itself may frame this server's own pages, and still may not be framed.
  const app = await call('GET', '/app')
  expect(app.headers.get('content-security-policy')).toContain("frame-src 'self'")
  expect(app.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
  expect(app.headers.get('x-frame-options')).toBe('DENY')

  // The entry names its original, and whether it can be shown as it looks.
  const uri = 'viking://p1/沉淀/2026-11-26_知识稿'
  expect((await call('GET', `/api/files/read?project=p1&uri=${encodeURIComponent(uri)}`, { token: li })).data.original).toEqual(original)
  expect((await call('GET', `/api/tree/read?project=p1&uri=${encodeURIComponent(uri)}`, { token: li })).data.original).toEqual(original)

  const minted = await call('POST', '/api/files/original/view', { token: li, body: { project: 'p1', id } })
  expect(minted.status).toBe(200)
  const url = new URL(minted.data.url)
  expect(url.pathname).toBe(`/api/ov-platform/kb-projects/panel/skill-api/preview/p1/${id}`)
  const path = url.pathname.replace('/api/ov-platform/kb-projects/panel/skill-api', '') + url.search
  const shown = await call('GET', path)
  expect(shown.status).toBe(200)
  expect(shown.headers.get('content-security-policy')).toBe(HTML_PREVIEW_CSP)
  expect(shown.headers.get('content-security-policy')).not.toMatch(/allow-scripts|allow-same-origin/)
  expect(shown.headers.get('content-type')).toBe('text/html; charset=utf-8')
  expect(shown.headers.get('x-frame-options')).toBe('SAMEORIGIN')
  expect(shown.headers.get('x-content-type-options')).toBe('nosniff')
  expect(shown.headers.get('referrer-policy')).toBe('no-referrer')
  expect(shown.headers.get('cache-control')).toBe('private, no-store')
  expect(shown.headers.get('content-disposition')).toMatch(/^inline; filename\*=UTF-8''/)
  expect(shown.data).toContain('<h1>知识稿</h1>')
  expect(shown.data).toContain('h1{color:#244b40}')
  expect(shown.data).not.toContain('<script')
  expect(shown.data).not.toContain('onclick')
  // Handing out the address read nothing; showing the page read it once, and showing it again reads it no more.
  expect(reads).toBe(1)
  expect((await call('GET', path)).data).toBe(shown.data)
  expect(reads).toBe(1)
  // The address works a few minutes, for this project and file only, and a refusal is a line in the same sandbox.
  const refused = async target => {
    const r = await call('GET', target)
    expect(r.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(r.headers.get('content-security-policy')).toBe(HTML_PREVIEW_CSP)
    expect(r.data).not.toContain('知识稿</h1>')
    return r.status
  }
  expect(await refused(path.replace(/t=[^&]+/, 't=nope'))).toBe(401)
  expect(await refused(path.replace(id, sheet))).toBe(401)
  expect(await refused(path.replace('/preview/p1/', '/preview/ps/'))).toBe(401)
  expect(await refused(path.replace(/\?t=.*$/, ''))).toBe(401)

  // Only a web page, small enough, of a project the person is in; never without the panel's session.
  expect((await call('POST', '/api/files/original/view', { body: { project: 'p1', id } })).status).toBe(401)
  expect((await call('POST', '/api/files/original/view', { token: li, body: { project: 'p1', id: sheet } })).status).toBe(415)
  expect((await call('POST', '/api/files/original/view', { token: li, body: { project: 'p1', id: huge } })).status).toBe(413)
  // One kept in object storage is fetched by an address of its own: offered for download only.
  expect((await call('POST', '/api/files/original/view', { token: li, body: { project: 'p1', id: remote } })).status).toBe(415)
  expect((await call('POST', '/api/files/original/view', { token: li, body: { project: 'ps', id } })).status).toBe(404)
  expect((await call('POST', '/api/files/original/view', { token: li, body: { project: 'pz', id } })).status).toBe(404)

  // A message's open-in-a-tab address and this one never open each other, though both name the same file.
  const sent = await messages.send({ project: { id: 'p1', name: '北山酒店' }, principal: { kind: 'user', id: 'li', name: '李四', role: 'member' } }, { to: '赵六', body: '日报', attach: ['viking://p1/沉淀/2026-11-12_日报'] })
  const viewUrl = new URL((await call('POST', `/api/messages/${sent.id}/files/${id}/view`, { token: zhao })).data.url)
  const messageToken = viewUrl.searchParams.get('t')
  expect(await refused(`/preview/p1/${id}?t=${messageToken}`)).toBe(401)
  const previewToken = new URL((await call('POST', '/api/files/original/view', { token: zhao, body: { project: 'p1', id } })).data.url).searchParams.get('t')
  expect((await call('GET', `/view/${sent.id}/${id}?t=${previewToken}`)).status).toBe(401)
  // Cleaning starts a thread of its own, which loads a parser first: on a busy machine that alone takes seconds.
}, 60_000)

test('知识库阅读区：Markdown 表格画成表格，竖线转义和单元格换行不乱；像块又不成块的行不会让页面卡住', async () => {
  const page = (await readPanelHtml()).replaceAll('\r\n', '\n')
  const cut = (start, end) => {
    const from = page.indexOf(start), to = page.indexOf(end, from + start.length)
    expect(from).toBeGreaterThan(-1)
    expect(to).toBeGreaterThan(from)
    return page.slice(from, to)
  }
  const { window } = new JSDOM('<!doctype html><body></body>')
  // The reader's own words come from the page's dictionaries, in the language this test reads (docs/i18n.md).
  const { pageI18n } = await import('./test/i18n.mjs')
  const words = pageI18n('zh-CN')
  const make = new Function('document', 'renderKbInlineNodes', 't', 'fmt', [
    `${cut('  const el = (tag, attrs = {}, ...kids) => {', '\n  }\n')}\n  }`,
    cut('  const KB_TABLE_RULE', '\n  function renderKbMarkdown('),
    cut('  function renderKbMarkdown(', '\n  async function openKbEntry('),
    'return { renderKbMarkdown, splitKbTableRow, isKbTableStart }',
  ].join('\n'))
  const { renderKbMarkdown, splitKbTableRow, isKbTableStart } = make(window.document, text => [window.document.createTextNode(String(text))], words.t, words.fmt)
  // An entry with nothing in it says so.
  expect(renderKbMarkdown('').textContent).toBe('（暂无正文内容）')

  expect(splitKbTableRow('| 渠道 | 达人合作 \\| 置换 | 3,000 |')).toEqual(['渠道', '达人合作 | 置换', '3,000'])
  expect(splitKbTableRow('a | b')).toEqual(['a', 'b'])
  expect(isKbTableStart(['| a | b |', '| --- | :---: |'], 0)).toBe(true)
  expect(isKbTableStart(['| a | b |', '正文'], 0)).toBe(false)

  const md = ['# 周报', '', '开头一段', '| 渠道 | 消耗（元） / 本周 |', '| --- | --- |', '| 信息流 | 12,800 |', '| 达人合作 \\| 置换 | 第一行<br>第二行 |', '', '# ', '--- 不是分隔线', '***也不是***', '结尾'].join('\n')
  const out = renderKbMarkdown(md, '周报')
  const table = out.querySelector('table')
  expect([...table.querySelectorAll('thead th')].map(cell => cell.textContent)).toEqual(['渠道', '消耗（元） / 本周'])
  expect([...table.querySelectorAll('tbody tr')].map(row => [...row.children].map(cell => cell.textContent))).toEqual([['信息流', '12,800'], ['达人合作 | 置换', '第一行第二行']])
  expect(table.querySelectorAll('tbody br')).toHaveLength(1)
  // The line before the table stays a paragraph of its own; the redundant title line goes.
  expect(out.querySelector('p').textContent).toBe('开头一段')
  expect(out.querySelector('h1')).toBeNull()
  // Lines that look like a block but are none used to be looked at for ever, and the page hung.
  for (const words of ['# ', '--- 不是分隔线', '***也不是***', '结尾']) expect(out.textContent).toContain(words)
  // A numbered list broken by a nested one goes on with its own number.
  const lists = renderKbMarkdown(['1. 早餐场景加投', '    * 素材换 3 套', '2. 搜索词清理'].join('\n'))
  expect([...lists.querySelectorAll('ol')].map(ol => ol.getAttribute('start'))).toEqual([null, '2'])
  // A table too wide to draw is shown as the text it is; a long line of dashes is read once, not over and over.
  const wide = renderKbMarkdown([`| ${Array.from({ length: 65 }, (_, n) => `c${n}`).join(' | ')} |`, `| ${Array(65).fill('---').join(' | ')} |`, `| ${Array(65).fill('x').join(' | ')} |`].join('\n'))
  expect(wide.querySelector('table')).toBeNull()
  expect(wide.querySelector('pre').textContent).toContain('| c64 |')
  const started = Date.now()
  expect(isKbTableStart(['| a |', `---${' '.repeat(200000)}x`], 0)).toBe(false)
  expect(Date.now() - started).toBeLessThan(1000)
})

test('知识库阅读区：网页原件的「原样」框只装面板自己服务发的沙箱页，预览地址总落在面板自己的服务上', async () => {
  const page = (await readPanelHtml()).replaceAll('\r\n', '\n')
  const from = page.indexOf('  function kbPreviewSrc('), to = page.indexOf('\n  async function loadKbPreview(', from)
  expect(from).toBeGreaterThan(-1)
  const previewSrc = (base, href) => new Function('base', 'location', `${page.slice(from, to)}\nreturn kbPreviewSrc`)(base, { href, origin: new URL(href).origin })
  const id = 'a'.repeat(32)
  // The old address: the server names itself in full.
  expect(previewSrc('/api/ov-platform/kb-projects/panel/skill-api', 'https://workspace.example.com/api/ov-platform/kb-projects/panel/skill-api/app')(`https://workspace.example.com/api/ov-platform/kb-projects/panel/skill-api/preview/p1/${id}?t=abc`))
    .toBe(`/api/ov-platform/kb-projects/panel/skill-api/preview/p1/${id}?t=abc`)
  // The own domain: whatever host the server thinks it has, the frame asks this page's server.
  expect(previewSrc('/api/kb-projects/panel/skill-api', 'https://dazi.example/app')(`http://10.0.0.5:3000/api/kb-projects/panel/skill-api/preview/p1/${id}?t=abc`))
    .toBe(`/api/kb-projects/panel/skill-api/preview/p1/${id}?t=abc`)
  expect(previewSrc('/api/kb-projects/panel/skill-api', 'https://dazi.example/app')(`/api/kb-projects/panel/skill-api/preview/p1/${id}?t=abc`))
    .toBe(`/api/kb-projects/panel/skill-api/preview/p1/${id}?t=abc`)
  // Anything else on another site is never put in the frame.
  expect(previewSrc('/api/kb-projects/panel/skill-api', 'https://dazi.example/app')('https://evil.example/x.html')).toBe('')
  const frameAt = page.indexOf("el('iframe', { class: 'kb-original-frame'")
  expect(frameAt).toBeGreaterThan(-1)
  const frame = page.slice(frameAt, page.indexOf('\n', frameAt))
  // What goes in the frame is only the address worked out above, sandboxed by the frame as well as by the page's own
  // CSP (checked in the route test), and nothing here may loosen either.
  expect(frame).toContain('src: usable.src')
  expect(frame).toContain("sandbox: 'allow-popups allow-popups-to-escape-sandbox'")
  expect(frame).toContain("referrerpolicy: 'no-referrer'")
  expect(frame).not.toMatch(/allow-scripts|allow-same-origin|allow-forms|allow-top-navigation|srcdoc/)
})

test('知识库阅读区：原件解析出来的正文能直接改；改过以后默认看文字版，原件标明是修改前的', async t => {
  const page = Buffer.from('<html><body><h1>知识稿</h1><p>原件里的话</p></body></html>')
  const fileId = 'a'.repeat(32), edited = new Set(), texts = new Map()
  const original = at => ({ id: fileId, name: '知识稿.html', size: page.length, preview: true, edited: edited.has(at) })
  const context = {
    keepFile: async () => { throw Object.assign(new Error('本机演示不存文件'), { statusCode: 503 }) },
    myNotes: async () => ({ entries: [], truncated: false, all: true }),
    browse: async (scope, { uri } = {}) => ({ uri: uri ?? 'viking://x', abstract: '', entries: [] }),
    read: async (scope, { uri }) => ({ uri, content: texts.get(uri) ?? '# 知识稿\n\n解析出来的正文' }),
    noteContent: async (scope, uri) => ({ uri, title: '知识稿', content: texts.get(uri) ?? '# 知识稿\n\n解析出来的正文', tags: [], editable: true, rev: `r${edited.has(uri) ? 2 : 1}`, editBlocked: '', original: original(uri) }),
    // As the server does: only a change to the text makes the original the version from before.
    updateNote: async (scope, uri, input) => {
      if (input.content !== (texts.get(uri) ?? '# 知识稿\n\n解析出来的正文')) edited.add(uri)
      texts.set(uri, input.content)
      return { uri, title: '知识稿', content: input.content, editable: true, rev: 'r2', editBlocked: '', original: original(uri) }
    },
    fileInfo: async () => ({ name: '知识稿.html', mime: 'text/html', size: page.length, storage: 'db' }),
    file: async () => ({ name: '知识稿.html', mime: 'text/html', size: page.length, buffer: page }),
  }
  const f = await openPanelFixture({ people: OPEN_PEOPLE, context })
  t.onTestFinished(f.close)
  const newbie = await f.webSignIn('newbie')
  const p = await openPanelPage(t, f, newbie.session)
  const space = (await f.live()).find(project => project.name === '周新的个人空间')
  const uri = `viking://resources/客户/个人空间/${space.name}/沉淀/2026-11-26_知识稿`
  const reader = () => p.$('tree-detail')
  await p.panel.openKbEntry({ key: `${space.id}::${uri}`, projectId: space.id, uri, title: '知识稿', useFilesRead: true })
  // Not changed yet: shown as the page looks, with its view switch and the plain download.
  await vi.waitFor(() => expect(reader().querySelector('.kb-view-seg')).not.toBeNull())
  const seg = () => [...reader().querySelectorAll('.kb-view-seg button')].map(b => `${b.textContent}:${b.getAttribute('aria-pressed')}`)
  expect(seg()).toEqual(['原样:true', '文字版:false'])
  await vi.waitFor(() => expect(reader().querySelector('.kb-original-frame')).not.toBeNull())
  expect(reader().textContent).toContain('这是上传的网页原件')
  expect(reader().textContent).toContain('下载原件')
  // Saved without a change, it is still the original as it was: no 修改前 anywhere.
  reader().querySelector('#kb-btn-edit').click()
  p.$('kb-edit-save').click()
  await vi.waitFor(() => expect(p.$('kb-edit-body')).toBeNull())
  await vi.waitFor(() => expect(reader().querySelector('.kb-view-seg')).not.toBeNull())
  expect(seg()).toEqual(['原样:true', '文字版:false'])
  expect(reader().textContent).not.toContain('修改前')
  expect(edited.has(uri)).toBe(false)
  // Its text can be changed now, though it came out of an original.
  reader().querySelector('#kb-btn-edit').click()
  const body = p.$('kb-edit-body')
  body.value = '# 知识稿\n\n改过的正文'
  body.dispatchEvent(new p.window.Event('input', { bubbles: true }))
  p.$('kb-edit-save').click()
  // Saved: it opens on the changed text, and the original is named the version from before.
  await vi.waitFor(() => expect(reader().textContent).toContain('改过的正文'))
  expect(seg()).toEqual(['修改前原件:false', '文字版:true'])
  expect(reader().querySelector('.kb-original-frame')).toBeNull()
  expect(reader().textContent).toContain('下载修改前的原件')
  // The version from before is still there to look at, and says what it is.
  ;[...reader().querySelectorAll('.kb-view-seg button')].find(b => b.textContent === '修改前原件').click()
  await vi.waitFor(() => expect(reader().querySelector('.kb-original-note .is-before')).not.toBeNull())
  expect(reader().querySelector('.kb-original-note .is-before').textContent).toContain('这是修改前的原件')
  // Opened again, a changed entry still opens on its text.
  await p.panel.openKbEntry({ key: `${space.id}::${uri}`, projectId: space.id, uri, title: '知识稿', useFilesRead: true })
  await vi.waitFor(() => expect(reader().textContent).toContain('改过的正文'))
  expect(edited.has(uri)).toBe(true)
  expect(p.errors).toEqual([])
}, 60_000)

test('a button of an app is pressed by the person: a session opened with a personal token is asked to sign in, one from the sign-in is let through', async t => {
  const pressed = []
  const { call, panel, signIn } = await setup(t, { messages: { cardAction: async (principal, id, input, via) => { pressed.push({ who: principal.id, id, input, via }); return { toast: { type: 'success', text: '已同意' } } } } })
  const press = token => call('POST', '/api/messages/m1/card-action', { token, body: { element: 0, button: 0, text: '同意', form: {} } })
  // what the Skill's `panel` command opens: an agent holds the personal token that made this link
  const bySkill = await signIn('zyp_li')
  expect(await press(bySkill)).toMatchObject({ status: 403, data: { code: 'PANEL_SIGN_IN_NEEDED', error: '点应用的按钮前要确认是你本人，请登录一次' } })
  // An English page is told the same in English, under the same code the page acts on.
  expect(await call('POST', '/api/messages/m1/card-action', { token: bySkill, body: { element: 0, button: 0, text: '同意', form: {} }, language: 'en' }))
    .toMatchObject({ status: 403, data: { code: 'PANEL_SIGN_IN_NEEDED', error: "Before you press an app's button, we need to confirm it's you. Please sign in once." } })
  // a notice's link is made for the agent to hand over, so it is the same
  const byNotice = (await call('POST', '/session', { body: { ticket: (await panel.noticeLink({ headers: { authorization: 'Bearer zyp_li' } }, 'li')).split('#t=')[1] } })).data.token
  expect((await press(byNotice)).status).toBe(403)
  expect(pressed).toEqual([])
  // everything else in the panel goes on as before for such a session
  expect((await call('GET', '/api/me', { token: bySkill })).status).toBe(200)
  // the link the sign-in routes hand out, after the unified login said who it is
  const inPerson = (await call('POST', '/session', { body: { ticket: (await panel.ticketLink({}, 'li')).split('#t=')[1] } })).data.token
  expect(await press(inPerson)).toMatchObject({ status: 200, data: { toast: { text: '已同意' } } })
  expect(pressed).toEqual([{ who: 'li', id: 'm1', input: { element: 0, button: 0, text: '同意', form: {} }, via: 'human' }])
  // an app that does not answer is "not now", not a fault of this server
  const { call: call2, panel: panel2 } = await setup(t, { messages: { cardAction: async () => { throw Object.assign(new Error('应用没有回应，请稍后再试'), { statusCode: 502, code: 'APP_CALLBACK_FAILED' }) } } })
  const token2 = (await call2('POST', '/session', { body: { ticket: (await panel2.ticketLink({}, 'li')).split('#t=')[1] } })).data.token
  expect(await call2('POST', '/api/messages/m1/card-action', { token: token2, body: { element: 0, button: 0 } })).toMatchObject({ status: 503, data: { error: '应用没有回应，请稍后再试' } })
})

test('冲突详情可单独处理，个人列表和待确认角标按 listed 更新', async t => {
  const { window, document } = await livePanel(t)
  const { state } = window
  state.conflictsAvailable = true
  state.conflictsAll = []
  const conflict = { id: 'one', status: 'open', canAnswer: true }
  state.me = { id: 'author' }
  const card = window.renderConflictCard({ ...conflict, picks: ['new'], answers: [{ by: state.me, pick: 'new' }] })
  expect(card.querySelector('.conflict-my-bar span').textContent).toBe('你之前选了「新的对」 · 还没生效，重新选一次就定')
  const receive = c => { window.upsertConflictCache(c); window.renderConflictSidebarEntry() }
  const sidebar = document.getElementById('side-conflict-wrap')
  receive({ ...conflict, listed: false })
  expect(state.conflictsOpen).toEqual([])
  expect(state.conflictsAll).toEqual([])
  expect(state.conflictsHasAny).toBe(false)
  expect(sidebar.hidden).toBe(true)
  receive(conflict)
  expect(state.conflictsOpen).toEqual([conflict])
  expect(state.conflictsAll).toEqual([conflict])
  expect(sidebar.hidden).toBe(false)
  expect(sidebar.querySelector('.conflict-count').textContent).toBe('1')
  receive({ ...conflict, listed: false })
  expect(state.conflictsById.get('one').conflict.listed).toBe(false)
  expect(state.conflictsOpen).toEqual([])
  expect(state.conflictsAll).toEqual([])
  expect(sidebar.hidden).toBe(true)
})

// 12-03: a rule for the danger buttons also caught 撤回 and the other text links and menu items carrying .danger, and the
// empty holder above the input drew a line under its own shadow. Rules that shape a button stay on real buttons.
test('a space with topics lists everything under 沉淀 at its first level: topics and entries first, AI folders last under their own label', async t => {
  const root = 'viking://resources/客户/示例团队/Company', notes = root + '/沉淀'
  const topic = 'B站媒体通用相关资料'
  const folders = ['卡点', '经验', '原文件', '.系统', '2026-12-08_旧标题', '历史空专题', topic]
  const context = createProjectContext({ viking: async (_, action, { uri }) => {
    if (action === 'read') return ''
    if (uri === root) return [{ uri: notes, isDir: true }]
    if (uri === notes) return folders.map(name => ({ uri: notes + '/' + name, isDir: true })).concat({ uri: notes + '/文件', isDir: false })
    if (uri === notes + '/' + topic) return [{ uri: uri + '/岗位导览', isDir: true }]
    return []
  } })
  const { call, signIn, projects } = await setup(t, { context })
  Object.assign(projects.p1, { name: 'Company', client: '示例团队' })
  const token = await signIn('zyp_li')
  const tree = async uri => (await call('GET', '/api/tree?project=p1' + (uri ? '&uri=' + encodeURIComponent(uri) : ''), { token })).data
  const first = await tree()
  const uris = first.entries.map(e => e.uri)
  // No folder named 沉淀 to open first: its topics, loose entries and AI folders are all one level down from the space.
  expect(uris).not.toContain(notes)
  expect(uris[0]).toBe(notes + '/' + topic)
  for (const name of ['卡点', '经验', '原文件', '2026-12-08_旧标题']) expect(uris).toContain(notes + '/' + name)
  expect(uris).not.toContain(notes + '/历史空专题')
  expect(first.prefetched).toBeUndefined()
  // Opening 沉淀 itself (a link to an entry walks through it) still lists what it holds, topics aside.
  expect((await tree(notes)).entries.map(e => e.uri)).not.toContain(notes + '/' + topic)
  expect((await tree(notes + '/' + topic)).entries[0].uri).toBe(notes + '/' + topic + '/岗位导览')

  const { window, document } = await livePanel(t)
  const requested = []
  window.fetch = async url => {
    requested.push(String(url))
    return Response.json(first)
  }
  window.state.projects = [projects.p1]
  window.state.mode = 'tree'
  window.restoreKbOpen()
  await window.loadKbDir('p1')
  window.renderKbExplorer()
  const level = [...document.querySelectorAll('#tree > li > ul > li')].map(li => li.className.includes('kb-group') ? '|AI 自动记录|' : li.textContent.trim())
  expect(level.some(label => label.includes('沉淀'))).toBe(false)
  const divider = level.indexOf('|AI 自动记录|')
  expect(divider).toBeGreaterThan(0)
  expect(level.slice(0, divider).some(label => label.includes(topic))).toBe(true)
  expect(level.slice(0, divider).some(label => label.includes('旧标题'))).toBe(true)
  expect(level.slice(divider + 1).map(label => label.replace(/\d+$/, ''))).toEqual(['经验', '卡点', '原文件'])
  expect(document.querySelectorAll('#tree .kb-row.is-auto')).toHaveLength(3)
  expect(requested).toHaveLength(1)
})

test('the knowledge tree marks what an AI put together, quietly: entries, the folder count and the reader', async t => {
  const { window, document } = await livePanel(t)
  const root = 'viking://resources/客户/示例/项目', meet = root + '/会议'
  const listings = {
    '': { uri: root, abstract: '', entries: [{ uri: meet, isDir: true }, { uri: root + '/2026-12-10_方案', isDir: true, nature: 'AI加工' }, { uri: root + '/2026-12-09_brief', isDir: true, nature: '原始' }, { uri: root + '/2026-12-01_老条目', isDir: true, nature: '未标注' }] },
    [meet]: { uri: meet, abstract: '', entries: [{ uri: meet + '/2026-12-10_纪要', isDir: true, nature: 'AI加工' }, { uri: meet + '/2026-12-10_逐字稿', isDir: true, nature: '原始' }] },
  }
  window.fetch = async url => Response.json(listings[new URL(String(url), 'http://x').searchParams.get('uri') || ''])
  window.state.projects = [{ id: 'p1', name: '项目', role: 'owner' }]
  window.state.mode = 'tree'
  window.restoreKbOpen()
  await window.loadKbDir('p1')
  await window.loadKbDir('p1', meet)
  window.renderKbExplorer()
  const row = title => [...document.querySelectorAll('#tree .kb-row')].find(b => b.querySelector('.kb-row-title')?.textContent === title)
  // Only what an AI wrote carries the mark; an original and an entry nobody labelled do not.
  expect(row('方案').querySelector('.kb-ai')?.textContent).toBe('AI')
  expect(row('brief').querySelector('.kb-ai')).toBeNull()
  expect(row('老条目').querySelector('.kb-ai')).toBeNull()
  // A folder says how many inside, after its count, in the same grey.
  expect(row('会议').querySelector('.kb-ai')).toBeNull()
  expect(row('会议').querySelector('.kb-row-meta').textContent).toBe('2 · AI 1')
})

test('finding an AI folder pushed past the first page of 资料 shows enough pages to have it in view', async t => {
  const root = 'viking://resources/客户/示例咖啡/示例咖啡试点', notes = root + '/沉淀'
  const docs = Array.from({ length: 120 }, (_, i) => ({ uri: `${notes}/2026-10-${String(i % 28 + 1).padStart(2, '0')}_资料${i}`, isDir: true }))
  const listings = { '': { uri: root, entries: [{ uri: notes, isDir: true }] }, [notes]: { uri: notes, entries: [...docs, { uri: notes + '/经验', isDir: true }] } }
  const { window, document } = await livePanel(t)
  window.fetch = async url => {
    const uri = new URL(String(url), 'http://x').searchParams.get('uri') || ''
    return Response.json(listings[uri] ?? { uri, entries: [] })
  }
  window.state.projects = [{ id: 'p1', name: '示例咖啡试点', role: 'editor' }]
  window.state.mode = 'tree'
  window.restoreKbOpen()
  await window.revealKbEntry('p1', notes + '/经验')
  const titles = [...document.querySelectorAll('#tree .kb-row-title')].map(n => n.textContent)
  expect(titles).toContain('经验')
  expect(document.querySelector('#tree .kb-group')).not.toBeNull()
})

test('a project without topics shows 沉淀 as 资料, with what people stored above the folders AI files into', async t => {
  const notes = 'viking://resources/客户/示例咖啡/示例咖啡试点/沉淀'
  const listings = {
    '': { uri: 'viking://resources/客户/示例咖啡/示例咖啡试点', entries: [{ uri: notes, isDir: true }, { uri: 'viking://resources/客户/示例咖啡/示例咖啡试点/知识库', isDir: true }] },
    [notes]: { uri: notes, entries: [
      { uri: notes + '/经验', isDir: true }, { uri: notes + '/决策', isDir: true },
      { uri: notes + '/2026-11-06_客户会纪要', isDir: true }, { uri: notes + '/原文件', isDir: true },
    ] },
  }
  const { window, document } = await livePanel(t)
  window.fetch = async url => {
    const uri = new URL(String(url), 'http://x').searchParams.get('uri') || ''
    return Response.json(listings[uri] ?? { uri, entries: [] })
  }
  window.state.projects = [{ id: 'p1', name: '示例咖啡试点', role: 'editor' }]
  window.state.mode = 'tree'
  window.restoreKbOpen()
  await window.loadKbDir('p1')
  await window.loadKbDir('p1', notes)
  window.state.kbOpen.add('p1::' + notes)
  window.renderKbExplorer()
  const top = [...document.querySelectorAll('#tree > li > ul > li > button .kb-row-title')].map(n => n.textContent)
  expect(top).toContain('资料')
  expect(top).not.toContain('沉淀')
  const inside = [...document.querySelectorAll('#tree > li > ul > li.kb-node.open > ul > li')].map(li => li.className.includes('kb-group') ? '|AI|' : li.querySelector('.kb-row-title')?.textContent)
  expect(inside).toEqual(['客户会纪要', '|AI|', '经验', '决策', '原文件'])
})

test('the person signed in themselves may say an entry is an original', async t => {
  const said = []
  const f = await openPanelFixture({ people: OPEN_PEOPLE, context: { setNoteNature: async (scope, uri, nature) => { said.push([scope.principal.role, uri, nature]); return { uri, nature } } } })
  t.onTestFinished(f.close)
  const { session } = await f.webSignIn('newbie')
  const project = (await f.call(session, 'GET', 'me')).data.projects[0].id
  const send = project => f.call(session, 'POST', 'files/nature', { project, uri: 'viking://x', nature: '原始' })
  expect(await send(project)).toMatchObject({ status: 200, data: { uri: 'viking://x', nature: '原始' } })
  expect((await send('nope')).status).toBe(404)
  expect(said).toEqual([['owner', 'viking://x', '原始']])
})
