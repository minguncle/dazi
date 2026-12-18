import { createAgentPrefs, createMemoryAgentPrefsStore } from '../server/agent-prefs.mjs'
// A whole 搭子 in memory, put together the way application.mjs does it: local accounts (one per person, made the first
// time the test uses that person's word, then signed in with its password like the home page does), the identity
// routes, the panel, messages and groups. Used by the tests that check what someone who only signed in on the web can
// do, and by the local server the panel screenshots are taken from.
import express from 'express'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMemoryIdentityStore } from '../server/identity-store.mjs'
import { createMemoryAccountStore } from '../server/account-store.mjs'
import { createMemorySessionStore, createWebSessions } from '../server/web-session.mjs'
import { FAST_PASSWORD_PARAMS, hashPassword } from '../server/passwords.mjs'
import { createMemoryOrgStore } from '../server/org-store.mjs'
import { createMemoryKnowledgeBaseProjectStore } from '../server/knowledge-base-project-store.mjs'
import { createAccessPolicy } from '../server/access-policy.mjs'
import { registerIdentityRoutes } from '../server/identity-routes.mjs'
import { createMemoryPanelStore, registerPanelRoutes } from '../server/panel.mjs'
import { createMessageForward } from '../server/message-forward.mjs'
import { AGENTS, createMessages, createMemoryMessageStore } from '../server/messages.mjs'
import { createDecisions, createMemoryDecisionStore } from '../server/decisions.mjs'
import { createGroups, createMemoryGroupStore } from '../server/groups.mjs'
import { createAgentProfiles, createMemoryAgentProfileStore } from '../server/agent-profiles.mjs'
import { createProjectParents } from '../server/project-parents.mjs'
import { createGroupGoals } from '../server/group-goals.mjs'
import { createDuty, createMemoryDutyStore } from '../server/duty.mjs'
import { createMemoryDutyItems } from '../server/duty-items.mjs'

export const PANEL = '/api/kb-projects/panel/skill-api'

/**
 * people: { loginWord: { id, name } }: each person's login name is that word, their password the word with -password. `objectStore` (a bucket, see
 * src/test/fake-s3.mjs), `fileStore` (the disk) and `context` (what keeps the files) stand in for large-file storage
 * where a test needs it.
 * `duty`: true puts the real 值守 service in, kept in memory, with the goals it runs on (application.mjs wires them
 * the same way); a function is given what it is built from ({ store, items, identity }) and answers more options for
 * createDuty (a notifier, who it is open to).
 * `groupOptions` and `messageOptions` go to createGroups and createMessages after the fixture's own, so a caller can put in
 * what it needs instead (the file a message or a report carries, as the README screenshots do: scripts/readme-shots.mjs).
 */
export async function openPanelFixture({ people, newsSeen = null, port = 0, before = null, objectStore = null, fileStore = null, context = null, goals = null, duty = null, conflicts = null, groupOptions = {}, messageOptions = {}, decisionsEnabled = false } = {}) {
  const identity = createMemoryIdentityStore(), org = createMemoryOrgStore(), kb = createMemoryKnowledgeBaseProjectStore()
  const live = async () => (await kb.snapshot()).projects.filter(p => !p.deletedAt)
  const policy = createAccessPolicy({ identity, org, projects: live })
  const app = express()
  // Routes a test puts in front, standing in for an older server answering some of the calls.
  before?.(app)
  let panel
  const accounts = createMemoryAccountStore({ identity })
  // One session store for the panel and the browser's sign-in, as application.mjs has it.
  const panelStore = createMemoryPanelStore()
  const sessions = createWebSessions({ store: panelStore, identity })
  const identityRoutes = registerIdentityRoutes(app, {
    store: identity, org, policy, projects: live, publicBase: () => '/api', accounts, sessions, passwordParams: FAST_PASSWORD_PARAMS,
    createProject: input => kb.create(input), renameProject: (id, input) => kb.rename(id, input),
    panelLink: (req, userId) => panel.ticketLink(req, userId, { relative: true }),
  })
  // The same list the server itself counts clients by.
  const agents = createAgentProfiles({ store: createMemoryAgentProfileStore(), identity, org, agents: AGENTS })
  // 值守 is made after the groups and the goals it is built on, which both tell it things: set once it exists.
  let dutyService = null
  const onDutyMessage = duty ? (msg, connection) => dutyService?.items.capture(msg, connection) : null
  const groups = createGroups({ store: createMemoryGroupStore(), identity, cards: (list, options) => agents.cards(list, options),
    fileMeta: async fileId => ({ fileId, fileName: '文件' }), openFile: async () => ({ name: '文件' }), readEntry: async () => ({ content: '' }), share: async () => ({ title: '条目' }),
    ...(duty ? { goalsEnabled: true, onDutyMessage, onDuty: ids => dutyService ? dutyService.onDutyFor(ids) : new Map() } : {}), ...groupOptions })
  // Messages are stamped by a clock that never goes back. The machine's own clock can be set back while tests run:
  // inside the gate's container it runs fast and is pulled back by up to a second or so about every half minute
  // (measured 11-29), and a message stamped just after that sorted before one sent earlier.
  let stamped = 0
  const ascending = () => { stamped = Math.max(Date.now(), stamped + 1); return new Date(stamped) }
  const messageStore = createMemoryMessageStore({ now: ascending, ...(duty ? { onDutyMessage } : {}) })
  const agentPrefs = createAgentPrefs({ store: createMemoryAgentPrefsStore(), duty: { deliveryStatus: me => dutyService?.deliveryStatus(me) } })
  const messages = createMessages({ delivery: agentPrefs.read, store: messageStore, identity, org, groups,
    share: async (_scope, uri) => ({ uri, title: '条目' }), keptFile: async (_scope, id) => ({ fileId: id, fileName: '文件', fileSize: 1 }), ...messageOptions })
  const goalService = typeof goals === 'function' ? await goals({ identity, org, kb, agents, groups, messages })
    : goals ?? (duty ? createGroupGoals({ groups, enabled: true, stepMs: 5, dutyItems: () => dutyService?.items, onGoalClosed: goal => dutyService?.goalClosed(goal) }) : null)
  if (duty) {
    const store = createMemoryDutyStore(), items = createMemoryDutyItems(store)
    dutyService = createDuty({ store, itemStore: items, groups, goals: goalService, enabled: true, messages: () => messages, log: () => {},
      ...(typeof duty === 'function' ? await duty({ store, items, identity }) : {}) })
  }
  // 项目上下级, with figures a test can read back: every parent has 12 entries, and readers are counted from the policy.
  const notices = []
  const parents = createProjectParents({ store: kb, identity, policy, projects: live, log: () => {},
    // Every project that is not a personal space is in the directory here.
    visible: async () => (await live()).filter(project => project.client !== '个人空间').map(project => project.id),
    notify: async (person, body) => { notices.push({ to: person.id, body }) }, countEntries: async () => 12,
    rosters: async projects => {
      const users = await identity.listUsers({}), map = new Map(projects.map(project => [project.id, []]))
      for (const user of users) for (const row of await policy.accessible(user)) map.get(row.project.id)?.push({ id: user.id, role: row.role })
      return map
    } })
  panel = registerPanelRoutes(app, {
    newsSeen,
    messageForward: createMessageForward({ groups, messages }),
    agentPrefs,
    parents, conflicts, decisions: decisionsEnabled ? createDecisions({ enabled: true, store: createMemoryDecisionStore(), messages, messageStore, groups, identity }) : null,
    store: panelStore, webSessions: sessions, identity, identityRoutes, policy, messages, groups, goals: goalService, duty: dutyService, agents,
    context: context ?? { keepFile: async () => { throw Object.assign(new Error('本机演示不存文件'), { statusCode: 503 }) } }, objectStore, fileStore,
    publicBase: () => '/api', scopeFor: async (project, principal) => ({ project, principal, config: {} }), locate: async () => null,
    uploadDir: join(tmpdir(), `panel-open-${process.pid}`), log: () => {}, changesWaitMs: 400, changesStepMs: 40,
  })
  const server = app.listen(port, '127.0.0.1')
  await new Promise(resolve => server.once('listening', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const json = async response => { const text = await response.text(); try { return { status: response.status, data: JSON.parse(text) } } catch { return { status: response.status, data: text } } }
  // A person's browser: the account is made the first time, then signed in with its password; the cookie is kept.
  const cookies = new Map()
  const signedIn = async word => {
    const person = people[String(word ?? '')]
    if (!person) return null
    if (cookies.has(word)) return cookies.get(word)
    if (!await identity.getUser(person.id)) await accounts.createAccount({ id: person.id, login: String(word).toLowerCase(), name: person.name, passwordHash: await hashPassword(`${word}-password`, FAST_PASSWORD_PARAMS) })
    else if (!await accounts.credentialOf(person.id)) { await accounts.addCredential(person.id, { login: String(word).toLowerCase() }); await accounts.setPassword(person.id, await hashPassword(`${word}-password`, FAST_PASSWORD_PARAMS)) }
    // Signed in from a browser that reads Chinese: what is made for the person at that moment (their personal space) is
    // in Chinese, as these tests expect (docs/i18n.md).
    const response = await fetch(`${origin}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin', 'Accept-Language': 'zh-CN' }, body: JSON.stringify({ login: word, password: `${word}-password` }) })
    if (response.status !== 200) throw new Error(`login ${response.status}`)
    const cookie = response.headers.getSetCookie().map(line => line.split(';')[0]).find(line => line.startsWith('dazi_session='))
    cookies.set(word, cookie)
    return cookie
  }
  // Calls from a signed-in page, the way the home page makes them (a word nobody has is a browser not signed in).
  const auth = async (word, method, path, body) => {
    const cookie = await signedIn(word)
    return json(await fetch(`${origin}/api/auth/${path}`, { method, headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin', ...(cookie ? { Cookie: cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) }))
  }
  // A panel call with a panel session.
  const call = async (session, method, path, body) => json(await fetch(`${origin}${PANEL}/api/${path}`, { method, headers: { ...(session ? { Authorization: `Bearer ${session}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined }))
  /** Signs in on the home page and opens the panel: the one-time link, then the session the page itself would get. */
  const webSignIn = async word => {
    const issued = await auth(word, 'POST', 'panel-ticket', {})
    if (issued.status !== 200) throw new Error(`panel-ticket ${issued.status}`)
    const ticket = issued.data.url.split('#t=')[1]
    const opened = await json(await fetch(`${origin}${PANEL}/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket }) }))
    return { url: issued.data.url, ticket, session: opened.data.token }
  }
  /** The Skill's own login: a device code approved in the browser by this person, then the token the CLI keeps. */
  const installSkill = async word => {
    const device = await json(await fetch(`${origin}/api/auth/device`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ label: 'Claude Code' }) }))
    await auth(word, 'POST', 'device/approve', { userCode: device.data.userCode })
    const token = await json(await fetch(`${origin}/api/auth/device/token`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ deviceCode: device.data.deviceCode }) }))
    // What dazi.py start does next: who am I, which also makes the personal space.
    await json(await fetch(`${origin}/api/auth/me`, { headers: { Authorization: `Bearer ${token.data.token}` } }))
    return token.data.token
  }
  const close = () => new Promise(resolve => { server.close(resolve); server.closeAllConnections?.() })
  return { app, server, origin, panelStore, identity, org, accounts, sessions, kb, live, agents, groups, goals: goalService, duty: dutyService, messages, panel, parents, notices, auth, signedIn, call, webSignIn, installSkill, close }
}
