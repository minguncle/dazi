import { createPersonPresence, migratePersonPresence } from './person-presence.mjs'
import { createMessageForward } from './message-forward.mjs'
import { companyProjectNames } from './knowledge-base-project-store.mjs'
import { createMessageOrigins, createReplyRoutes, migrateMessageOrigins } from './message-origins.mjs'
import { createUserEventHub } from './orca-events.mjs'
import { createAgentPrefs, createAgentPrefsStore, migrateAgentPrefs } from './agent-prefs.mjs'
import express from 'express'
import { resolveListenAddress } from './listen-config.mjs'
import multer from 'multer'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { extname, resolve } from 'node:path'
import { connect as connectPool, migrate, pool, connectDedicated } from './database.mjs'
import { acquireNamedLock, createDrain, createInstanceRuntime, shouldRunBackgroundTasks, startInstance } from './runtime-lifecycle.mjs'
import { createContextRepository, registerContextRoutes } from './context-cache.mjs'
import { settingsRepository, resourceSettingsRepository } from './repository.mjs'
import { addMarkdownResource, addRawFileResource, callOpenViking, downloadRawResource } from './openviking.mjs'
import { createAlerts, createHealthWatch } from './alerts.mjs'
import { activityNoticesOn, createActivityNotices, createActivityNoticeStore, migrateActivityNotices } from './activity-notices.mjs'
import { createMemoryLlm, llmFallbacks, createMemoryService, migrateMemories } from './memory-capture.mjs'
import { createContextFileStore, migrateContextFiles } from './context-files.mjs'
import { createFileStore } from './file-store.mjs'
import { createObjectStore, createObjectUploadRecords, migrateObjectUploads, objectStoreConfigFromEnv } from './object-store.mjs'
import { createContextImportStore, migrateContextImports } from './context-imports.mjs'
import { createProjectBrief } from './project-brief.mjs'
import { refusalsAsPages } from './notice-page.mjs'
import { createTagBackfill, tagJournal, migrateTagJournal } from './tag-backfill.mjs'
import { createHiddenNotes, followAddresses, createRewriteArchive, migrateHiddenNotes } from './hidden-notes.mjs'
import { SYSTEM } from './system-identity.mjs'
import { captureMode } from './conversation-excerpts.mjs'
import { createFactConflictService, factCheckMode, factCheckModel, migrateFactConflicts } from './fact-conflicts.mjs'
import { createFactConflictPush, factPushMode } from './fact-conflict-push.mjs'
import { createFactSweep, factSweepMode, migrateFactSweeps } from './fact-sweep.mjs'
import { createDiagnosticStore, createDiagnostics, createRecentEvents, migrateDiagnostics } from './diagnostics.mjs'
import { createResourceChecker } from './resource-check.mjs'
import { createResourceChat } from './resource-chat.mjs'
import { registerPlatformApiRoutes } from './platform-api.mjs'
import { createProjectContext, projectOfUri, fileMime, oneHitPerEntry, projectContextRoot } from './context-api.mjs'
import { createPersonalSpaceStorage, createStorageReferences, personalSpaceMoveScope, PERSONAL_SPACE_MOVE_SETTING } from './personal-space-storage.mjs'
import { createVaultPluginRegistry } from './vault-plugins.mjs'
import { createPluginKeyProvider } from './plugin-secrets.mjs'
import { resolvePlatformApiBaseUrl } from './skill-service-auth.mjs'
import { createKnowledgeBaseProjectStore, migrateKnowledgeBaseProjects, listProjectPlugins, setProjectPlugin, findProjectPluginsByKey, parentExclusion } from './knowledge-base-project-store.mjs'
import { createKnowledgeBaseProjectService, createNoteCounts, registerKnowledgeBaseProjectRoutes } from './knowledge-base-projects.mjs'
import { createKnowledgeBaseProjectAccess } from './knowledge-base-project-access.mjs'
import { writeRosterEntry } from './roster.mjs'
import { createIdentityStore, migrateIdentity } from './identity-store.mjs'
import { registerIdentityRoutes } from './identity-routes.mjs'
import { createAccountStore, migrateAccounts } from './account-store.mjs'
import { createWebSessions } from './web-session.mjs'
import { createOidc, oidcConfigFromEnv } from './oidc.mjs'
import { ensureFirstAdmin } from './local-auth.mjs'
import { createOrgStore, migrateOrg } from './org-store.mjs'
import { createShareNotices, migrateShareNotices } from './share-notices.mjs'
import { createGroupStore, migrateGroups, createGroups } from './groups.mjs'
import { createMysqlTurnStore, createTurnLedger, migrateTurnLedger } from './turn-ledger.mjs'
import { createGroupGoals } from './group-goals.mjs'
import { createDuty, createDutyStore, dutySwitch } from './duty.mjs'
import { createSqlDutyItems, migrateDutyRoutes } from './duty-items.mjs'
import { createDutyNotifier, dutyPanelLink } from './duty-notify.mjs'
import { isGroupPilot, pilotUserIds } from './group-pilot.mjs'
import { createScheduledMessages, createScheduledStore, migrateScheduledMessages } from './scheduled-messages.mjs'
import { createTaskThreadStore, createTaskThreads, migrateTaskThreads } from './task-threads.mjs'
import { createMessages, createMessageStore, migrateMessages } from './messages.mjs'
import { createDecisions, createDecisionStore, migrateDecisions } from './decisions.mjs'
import { createStrongPokes, createStrongPokeStore, migrateStrongPokes } from './strong-pokes.mjs'
import { createGroupMembers, createGroupMessageFileSource, createMessageFileIndexer, createMessageFileIndexStore, createMessageFileSources, messageFileIndexMode, migrateMessageFileIndex, MESSAGE_FILE_INDEX_SETTING } from './message-file-index.mjs'
import { createNewsSeenStore, migrateNewsSeen } from './news-seen.mjs'
import { createPanelStore, migratePanel, registerPanelRoutes } from './panel.mjs'
import { createAgentProfileStore, createAgentProfiles, migrateAgentProfiles } from './agent-profiles.mjs'
import { AGENTS as MESSAGE_AGENTS } from './messages.mjs'
import { createListingStore, createProjectDirectory, migrateProjectDirectory } from './project-directory.mjs'
import { createAccessPolicy } from './access-policy.mjs'
import { createProjectParents } from './project-parents.mjs'
import { createPromotions } from './promotions.mjs'
import { buildGenericSkillArchive, GENERIC_VERSION } from './knowledge-base-project-skill.mjs'
import { createKnowledgeBaseProjectResources } from './knowledge-base-project-resources.mjs'
import { createProjectOperations, createProjectOperationStore, migrateProjectOperations } from './knowledge-base-project-operations.mjs'
import { registerProjectSkillRoutes, registerProjectSkillDownloadRoutes } from './knowledge-base-project-skill-routes.mjs'
import { createApps, createAppStore, migrateApps, registerAppApiRoutes } from './apps.mjs'
import { APP_IMAGE_CLEANUP_SETTING, appImageCleanupMode, createAppImageCleanup } from './app-image-cleanup.mjs'
import { createAppCallbacks, createAppCallbackStore, createAppImageReferences, migrateAppCallbacks } from './app-callbacks.mjs'
import { createProjectContentWriter } from './knowledge-base-project-content.mjs'
import { createProjectContextRepository } from './knowledge-base-project-memory.mjs'
import { createPlatformManagementAuth, normalizePlatformPrefix, usesRouteOwnedSkillAuth } from './platform-management-auth.mjs'
import { registerAdminPageRoutes } from './admin-page.mjs'
import { appError, i18nMiddleware, localeForUser, t } from './i18n/index.mjs'
import { isEvent, personLanguage, renderEvent } from './system-events.mjs'

const app = express()
// Zero-downtime releases run the old and new container together for a while: background work runs only in
// the instance holding the leader lock, and SIGTERM drains in-flight requests before the process exits.
const drain = createDrain({ timeoutMs: Number(process.env.DAZI_DRAIN_TIMEOUT_MS) || 280_000 })
const instance = createInstanceRuntime({
  connect: connectDedicated, query: (...args) => pool.query(...args),
  onLost: () => process.kill(process.pid, 'SIGTERM'),
})
// An independently deployed instance can serve HTTP while its schedulers stay off until cutover.
const backgroundRequested = shouldRunBackgroundTasks()
const scheduleBackground = task => instance.whenLeader(task)
let httpServer = null
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, async () => {
  if (!httpServer) process.exit(0)
  try { await drain.shutdown(httpServer) } finally { process.exit(0) }
})
drain.onStop(() => instance.release())
app.use(drain.middleware)
// Every request's language, req.locale (docs/i18n.md): what the caller says it shows, the browser's own choice, Accept-Language.
app.use(i18nMiddleware())
app.use(refusalsAsPages)
app.use(normalizePlatformPrefix)
// Management calls need a browser signed in as a Dazi administrator. The sessions are made further down; this only
// runs once a request arrives.
app.use(createPlatformManagementAuth({ sessions: { user: req => webSessions.user(req) } }))
const parseJson = express.json({ limit: '20mb' })
// Route-owned Skill APIs install their dedicated authentication before their own body parsers.
app.use((req,res,next) => usesRouteOwnedSkillAuth(req.path) ? next() : parseJson(req,res,next))
const contentUploadDir = resolve('runtime', 'content-uploads')
await mkdir(contentUploadDir, { recursive: true })
const receiveContentFile = multer({
  storage: multer.diskStorage({
    destination: contentUploadDir,
    filename: (_req, file, callback) => callback(null, `${randomUUID()}${extname(file.originalname).toLowerCase()}`),
  }),
  limits: { fileSize: 500 * 1024 * 1024, files: 1, fields: 4 },
}).single('file')
const deployment = Object.freeze({
  openvikingUrl: process.env.OPENVIKING_URL || '', userApiKey: process.env.OPENVIKING_API_KEY || '',
  modelProxyUrl: process.env.MODEL_BASE_URL || '', modelApiKey: process.env.MODEL_API_KEY || '', modelName: process.env.MODEL_NAME || '',
})
const currentConfig = async () => deployment
async function currentSkillSigningSecret() {
  if (process.env.DAZI_SKILL_API_KEY) return process.env.DAZI_SKILL_API_KEY
  return settingsRepository.getOrCreate(
    'skillServiceSigningSecret',
    () => randomBytes(32).toString('base64url'),
  )
}
function platformApiBaseUrl(req, { relative = false } = {}) {
  const configuredUrl = String(process.env.DAZI_PUBLIC_URL ?? '').trim()
  if (relative && !configuredUrl) return '/api/ov-platform'
  // Generated Skills carry credentials. Only use an operator-supplied origin or loopback, never one the request names.
  if (!configuredUrl) return `http://127.0.0.1:${resolveListenAddress().port}/api/ov-platform`
  return resolvePlatformApiBaseUrl({ configuredUrl, protocol: req.protocol, host: req.get('host') })
}
app.get('/api/health', (_, res) => {
  res.json({ ok: true, capabilities: {
    openviking: Boolean(deployment.openvikingUrl && deployment.userApiKey),
    model: Boolean(memoryLlm), objectStorage: Boolean(objectStore), webhook: alerts.enabled,
    oidc: Boolean(oidc), signup: signupSettings.enabled,
  }, instance: { id: instance.id.slice(0, 8), leader: instance.isLeader(), draining: drain.isDraining() } })
})
// The management page's platform calls (/api/config, /api/resources/*, /api/resource-settings, /api/chat*), refusing
// in the request's language (platform-api.mjs). The model is made further down; it is looked at per request.
registerPlatformApiRoutes(app, { config: currentConfig, viking: callOpenViking, resourceSettings: resourceSettingsRepository, chat: createResourceChat(), modelReady: () => Boolean(memoryLlm) })
const checkLibraryResource = createResourceChecker({ stat: (uri, config, options) => callOpenViking(config, 'stat', { uri }, options) })

// The pool does not exist until something connects, and until now migrate() was the first to do so.
// The lock has to be taken before migrate(), so connect here.
await connectPool()
const releaseStartupLock = await acquireNamedLock(pool, 'ov-platform.startup', 180)
await migrate()
await migrateKnowledgeBaseProjects(pool)
await migrateMemories(pool)
await migrateIdentity(pool)
await migrateAccounts(pool)
await migrateActivityNotices(pool)
await migrateOrg(pool)
await migrateContextFiles(pool)
await migrateContextImports(pool)
await migrateHiddenNotes(pool)
await migrateTagJournal(pool)
await migrateFactConflicts(pool)
await migrateFactSweeps(pool)
await migrateDiagnostics(pool)
const runtimeEnvironment = process.env.NODE_ENV
// Alerts and activity notices go to a channel, not to a person: they are said in the deployment's DAZI_ALERT_LANG.
const alerts = createAlerts({ webhookUrl: process.env.DAZI_ALERT_WEBHOOK, environment: process.env.DAZI_ALERT_ENV || 'production', locale: process.env.DAZI_ALERT_LANG })
const modelRoutes = { baseUrl: process.env.MODEL_BASE_URL, apiKey: process.env.MODEL_API_KEY }
const fallbacks = llmFallbacks(modelRoutes)
const memoryLlm = createMemoryLlm({
  ...modelRoutes, fallbacks, model: process.env.MODEL_NAME,
})
// The fact check asks the same gateway for a judgment while someone waits. It has a model of its own
// (DAZI_FACT_CHECK_MODEL) and a queue of its own: a burst of conversations being distilled no longer makes a
// check wait its turn behind them.
const factLlm = createMemoryLlm({ ...modelRoutes, fallbacks, model: factCheckModel() })
const identityStore = createIdentityStore(pool)
const accountStore = createAccountStore(pool)
// One browser session for the home page, the panel and the management page: rows of the panel's session table.
const panelStore = createPanelStore(pool)
const webSessions = createWebSessions({ store: panelStore, identity: identityStore })
// The first administrator, from DAZI_ADMIN_EMAIL / DAZI_ADMIN_PASSWORD, while there is none (under the start-up lock).
await ensureFirstAdmin({ identity: identityStore, accounts: accountStore, email: process.env.DAZI_ADMIN_EMAIL, password: process.env.DAZI_ADMIN_PASSWORD })
// People may make their own account only where DAZI_ALLOW_SIGNUP says so, with DAZI_SIGNUP_INVITE_CODE if set.
const signupSettings = { enabled: /^(1|true|yes|on)$/i.test(String(process.env.DAZI_ALLOW_SIGNUP ?? '').trim()), inviteCode: String(process.env.DAZI_SIGNUP_INVITE_CODE ?? '').trim() }
// Optional sign-in through an OpenID Connect provider (OIDC_*). Its callback is under the configured public address.
const oidcSettings = oidcConfigFromEnv()
if (oidcSettings.problem) console.error(`oidc: ${oidcSettings.problem}`)
if (oidcSettings.enabled && !String(process.env.DAZI_PUBLIC_URL ?? '').trim()) console.error('oidc: DAZI_PUBLIC_URL 没有配置，回调地址会是本机地址，外部浏览器登录会失败')
let oidcSecret = null
const oidc = oidcSettings.enabled ? createOidc({
  ...oidcSettings,
  redirectUri: req => `${platformApiBaseUrl(req)}/auth/oidc/callback`,
  // Made once per database and shared by every instance, so any of them can finish a sign-in another started.
  secret: () => oidcSecret ??= settingsRepository.getOrCreate('oidcStateSecret', () => randomBytes(32).toString('base64url')).catch(error => { oidcSecret = null; throw error }),
}) : null
if (oidc) console.info(JSON.stringify({ event: 'oidc.on', issuer: oidcSettings.issuer, autoProvision: oidcSettings.autoProvision }))
// What the sign-in forms offer, the same on the home page, the panel's way in and the management page.
const loginOptions = { oidc: oidc ? { label: oidc.label } : null, signup: { enabled: signupSettings.enabled, inviteCode: Boolean(signupSettings.inviteCode) } }// Joins, sign-ins and agents coming on, in the same group as the alerts; DAZI_ACTIVITY_NOTICE=off keeps only the alerts.
const activityNotices = createActivityNotices({ alerts, store: createActivityNoticeStore(pool), identity: identityStore, enabled: activityNoticesOn(process.env.DAZI_ACTIVITY_NOTICE) })
const orgStore = createOrgStore(pool)
await migrateProjectOperations(pool)
const kbProjectStore = createKnowledgeBaseProjectStore(pool)
async function projectLibraries() {
  const { projects } = await kbProjectStore.snapshot()
  return projects.filter(project => !project.deletedAt && (project.client || project.departmentId)).map(project => ({
    id: project.id, spaceId: project.id, name: project.name, fixedProject: project.client === '个人空间' || Boolean(project.departmentId),
    targetUri: projectContextRoot(project), state: 'ready',
  }))
}
const cacheRepository = createContextRepository(pool)
const projectContextRepository = createProjectContextRepository(cacheRepository, kbProjectStore)
registerContextRoutes(app, { repository: projectContextRepository })
// projectContext is created further down; counting starts once it exists.
const noteCounts = createNoteCounts({
  projects: async () => (await kbProjectStore.snapshot()).projects.filter(p => !p.deletedAt && p.client !== '个人空间'),
  count: async project => projectContext.noteCount({ config: await currentConfig(), project }),
})
const kbProjectService = createKnowledgeBaseProjectService({ store: kbProjectStore, listCards: async () => {
  const config = await currentConfig()
  return Promise.all((await projectLibraries()).map(async library => {
    const exists = await checkLibraryResource(library.targetUri, config).catch(() => false)
    return { ...library, status: exists ? 'imported' : 'imported-unverified', resourceCheck: exists ? 'exists' : 'unknown' }
  }))
}, noteCount: noteCounts.get })
// The management page and the Skill sign in as the same person, so the session's user id tells whose personal space is whose.
const ownPersonalSpaces = async req => {
  try {
    const person = await webSessions.user(req)
    if (!person) return new Set()
    return new Set((await identityStore.projectsOf(person.id)).filter(m => m.role === 'owner').map(m => m.projectId))
  } catch { return new Set() }
}
registerKnowledgeBaseProjectRoutes(app, {
  service: kbProjectService,
  // projectDirectory is created further down; these run per request.
  listing: { all: () => projectDirectory.listings(), set: (id, visibility) => projectDirectory.setListing({ id: 'admin-page', isAdmin: true }, id, visibility) },
  ownSpaces: ownPersonalSpaces,
  onProjectRenamed: (id, oldName, newName) => groups?.syncProjectName(id, oldName, newName),
  // vaultPlugins is created further down; these run per request, after module start-up.
  plugins: {
    catalog: locale => vaultPlugins.catalog(locale),
    list: projectId => listProjectPlugins(pool, projectId),
    set: (projectId, pluginId, params, enabled) => setProjectPlugin(pool, projectId, pluginId, params, enabled),
  },
  // projectContext is also created further down; reading 沉淀/ needs no person, only the project and the service account.
  notes: {
    // A company-wide space also lists what was shared with the whole company; a department space, what was shared with it.
    list: async project => projectContext.noteIndex({ config: await currentConfig(), project }, { companyWide: companyProjects.includes(project.name) }),
    read: async (project, uri) => projectContext.noteContent({ config: await currentConfig(), project }, uri, { companyWide: companyProjects.includes(project.name) }),
    remove: async (project, uri) => projectContext.removeNote({ config: await currentConfig(), project }, uri),
    classify: async (project, uri, kind) => projectContext.setNoteKind({ config: await currentConfig(), project }, uri, kind),
  },
})
const liveProjects = async () => (await kbProjectStore.snapshot()).projects.filter(p => !p.deletedAt)
const projectById = async id => (await liveProjects()).find(project => project.id === id) ?? null
// Everyone who signs in reads these, and each person's 花名册 entry is kept in the first one.
const companyProjects = companyProjectNames()
const accessPolicy = createAccessPolicy({ identity: identityStore, org: orgStore, projects: liveProjects, companyWide: companyProjects })
await migrateShareNotices(pool)
const promotions = createPromotions({ org: orgStore, identity: identityStore, policy: accessPolicy, projects: liveProjects, viking: callOpenViking, getConfig: currentConfig, notices: createShareNotices(pool),
  // The entry's tags are changed in line with everybody else's changes to it; projectContext is made further down.
  inTurn: (uri, work) => projectContext.inTurn(uri, work) })
const pluginBindings = { list: projectId => listProjectPlugins(pool, projectId) }
const vaultPlugins = createVaultPluginRegistry({ bindings: pluginBindings })
const listProjectMappings = async id => {
  const [rows] = await pool.query('SELECT entry_id AS nodeToken, resource_uri AS resourceUri FROM kb_project_resource_entries WHERE project_id=?', [id])
  return rows
}
const saveProjectMapping = async (id, entryId, uri) => {
  await pool.query('INSERT INTO kb_project_resource_entries(project_id,entry_id,resource_uri) VALUES (?,?,?)', [id, entryId, uri])
}
const kbProjectAccess = createKnowledgeBaseProjectAccess({
  store: kbProjectStore, getConfig: currentConfig, getIdentityConfig: currentConfig,
  getSigningSecret: currentSkillSigningSecret, listSources: projectLibraries, listMappings: listProjectMappings,
  checkResource: (uri,config) => checkLibraryResource(uri,config),
  identity: identityStore,
  accessPolicy,
})
const contextFiles = createContextFileStore(pool)
const parseMaxMb = process.env.DAZI_PARSE_MAX_MB?.trim() ? Number(process.env.DAZI_PARSE_MAX_MB) : 50
const parseMaxBytes = parseMaxMb === 0 ? 0 : (parseMaxMb > 0 ? parseMaxMb : 50) * 1024 * 1024
const fileStore = createFileStore({ dir: process.env.DAZI_FILE_DIR, maxBytes: (Number(process.env.DAZI_MESSAGE_FILE_MAX_MB) || 500) * 1024 * 1024, reserveBytes: (Number(process.env.DAZI_FILE_RESERVE_MB) || 5120) * 1024 * 1024, mirrorDir: process.env.DAZI_FILE_MIRROR_DIR, mirrorSameDeviceOk: process.env.DAZI_FILE_MIRROR_SAME_DEVICE_OK === '1' })
// Large files are kept on this server's disk (DAZI_FILE_DIR above) unless deployment settings name an S3-compatible
// bucket (S3_*, docs/self-hosting.md「Storage」): then browsers and the Skill send them there and fetch them from there,
// and this server only signs. Whatever is on the disk already stays readable from there.
const objectStoreConfig = objectStoreConfigFromEnv()
if (objectStoreConfig.problem) console.error(`object-store: ${objectStoreConfig.problem}; large files stay on the local disk`)
// Which uploads are under way, per person (at most ACTIVE_UPLOADS each): kept in the database every instance shares,
// and only where there is a bucket at all.
if (objectStoreConfig.enabled) await migrateObjectUploads(pool)
const objectStore = createObjectStore(objectStoreConfig, { maxBytes: (Number(process.env.DAZI_MESSAGE_FILE_MAX_MB) || 500) * 1024 * 1024, mimeOf: fileMime, uploads: createObjectUploadRecords(pool) })
if (objectStore) console.info(JSON.stringify({ event: 'object-store.on', bucket: objectStore.bucket, prefix: objectStore.prefix, origin: objectStore.origin }))
await migrateMessages(pool)
await migrateMessageOrigins(pool)
await migrateAgentPrefs(pool)
await migratePersonPresence(pool)
await migrateScheduledMessages(pool)
await migrateStrongPokes(pool)
// Group uploads and membership are shared by both HTTP instances.
// Groups are on wherever DAZI_GROUPS_ENABLED says so ('true', 'false', 'pilot'). Unset, the configuration's default
// (true, configuration.json) applies; set empty, they are on where NODE_ENV is production or test and off otherwise.
//
// Pilot mode admits active administrators and user IDs listed in DAZI_PILOT_USERS.
const groupsRuntime = runtimeEnvironment
const groupsSetting = process.env.DAZI_GROUPS_ENABLED || { test: 'true', production: 'true' }[groupsRuntime] || 'false'
const groupsEnabled = groupsSetting === 'true' || groupsSetting === 'pilot'
// 「轮到谁」账本：record 边发消息边记，面板的「等你」一叠牌读它。其他值不建表、不记，面板也就不出牌。
const turnLedgerSetting = process.env.DAZI_TURN_LEDGER || { test: 'record', production: 'record' }[groupsRuntime] || 'off'
const turnLedger = groupsEnabled && turnLedgerSetting === 'record' ? createTurnLedger(createMysqlTurnStore(pool)) : null
const groupPilots = new Map()
const pilotUsers = pilotUserIds(process.env.DAZI_PILOT_USERS)
async function groupPilot(person) {
  const hit = groupPilots.get(person.id)
  if (hit && hit.until > Date.now()) return hit.value
  const user = await identityStore.getUser(person.id).catch(() => null)
  const value = isGroupPilot(user, pilotUsers)
  groupPilots.set(person.id, { value, until: Date.now() + 60_000 })
  return value
}
if (groupsEnabled) {
  await migrateGroups(pool)
  if (turnLedger) await migrateTurnLedger(pool)
  await migrateTaskThreads(pool)
  await migrateDutyRoutes(pool)
}
// After the messages and the groups: it adds an index to each of their tables.
await migrateMessageFileIndex(pool)
async function groupProjects(principal) {
  const user = await identityStore.getUser(principal.id)
  if (!user || user.disabled) throw appError('PLATFORM_USER_UNAVAILABLE', 403)
  return accessPolicy.accessible(user)
}
async function groupEntryScope(me, uri, sharing) {
  const home = await locateProject(uri), projects = await groupProjects(me)
  const source = projects.find(p => p.project.id === home?.id) || (!sharing && (projects.find(p=>p.project.client==='个人空间') || projects[0]))
  if (!source) throw appError('PLATFORM_ENTRY_FORBIDDEN', 403)
  return {...await kbProjectAccess.serverScope(source.project.id,{...me,role:source.role}),config:await currentConfig()}
}
async function groupProjectRosters(projects) {
  // Use one snapshot per request so department and client grants need no per-person or per-group SQL.
  const ids = projects.map(p => p.id)
  const [[users], departments, memberships, grants, [direct]] = await Promise.all([
    pool.query('SELECT id,name,is_admin AS isAdmin FROM kb_users WHERE disabled=0 ORDER BY id'),
    orgStore.listDepartments(), orgStore.allDepartmentMembers(), orgStore.listGrants(),
    pool.query('SELECT user_id AS userId, project_id AS projectId, role FROM kb_project_members WHERE project_id IN (?)', [ids]),
  ])
  const snapshot = createAccessPolicy({ projects:async () => projects, companyWide:companyProjects,
    identity:{projectsOf:async uid => direct.filter(m => m.userId === uid)},
    org:{listDepartments:async () => departments, membershipsOf:async uid => memberships.filter(m => m.userId === uid),
      grantsForSubjects:async subjects => grants.filter(g => subjects.some(s => s.type === g.subjectType && s.id === g.subjectId))} })
  const rosters = new Map(ids.map(id => [id, []]))
  for (const user of users) {
    // Administrator access is for project data, not implicit membership in its group.
    // Re-evaluate it without the administrator grant so only ordinary project access
    // paths (direct, department, grant, or company-wide) put the person on the roster.
    const principal = user.isAdmin ? { ...user, isAdmin: false } : user
    for (const {project, role} of await snapshot.accessible(principal)) {
      rosters.get(project.id).push({id:user.id, name:user.name, role})
    }
  }
  return rosters
}
// Goals follow DAZI_GOALS_ENABLED the way groups follow theirs: 'true' opens them to everyone, 'false' to no one,
// 'pilot' to the administrators and the configured pilot users only. Unset or empty, the same defaults as for groups
// apply. Without groups there are no goals.
const goalsSetting = groupsEnabled ? process.env.DAZI_GOALS_ENABLED || { test: 'true', production: 'true' }[groupsRuntime] || 'false' : 'false'
const goalsEnabled = goalsSetting === 'true' || goalsSetting === 'pilot'
// 值守 (duty.mjs dutySwitch), an experiment, follows DAZI_DUTY_ENABLED: 'on' opens it to everyone, 'pilot' to the same
// people as the pilots of groups, goals and votes (groupPilot: active administrators and the user IDs in
// DAZI_PILOT_USERS), 'off' to no one; anything else is read as 'off' and said in the log. Left unset it is off. Off, the panel shows nothing of it and every duty call answers that it is not on. A duty is
// a goal: without goals, or for someone goals are not open to, there is no duty.
const dutySetting = dutySwitch(process.env.DAZI_DUTY_ENABLED, { goals: goalsEnabled, log: line => console.warn(line) })
const dutyEnabled = dutySetting !== 'off'
const onDutyMessage = dutyEnabled ? (msg, c) => dutyService.items.capture(msg, c) : null
const origins = createMessageOrigins(pool)
const presence = createPersonPresence(pool)
let userEventHub = null
const onUserEvent = (userId, event) => userEventHub?.emitSafe(userId, event)
const notifyReview = async (owner, id, requester, group) => {
  const locale = localeForUser(await identityStore.getUser(owner.id).catch(() => null))
  return notifyPersonal(owner, t(locale, 'messages.reviewRequest', { name: requester.name, group: group?.name || '' }), 'review:' + id + ':' + requester.id)
}
const groupMessageStore = createMessageStore(pool, onDutyMessage, { origins, presence })
// 值守 is made after the groups and the goals it is built on, which both tell it things: set once it exists.
let dutyService = null
let strongPokes = null
const onStrongPokeAutoResolve = info => strongPokes ? strongPokes.cancelForMessage(info) : 0
// What Dazi tells one person on their own. `body` is the words, or an event (system-events.mjs) that is put into words
// for whoever reads it; the body kept with an event is its words in the recipient's language, for anything that reads
// the body as it is.
const notifyPersonal = async (person, body, requestId, options = {}) => {
  const event = isEvent(body) ? body : null
  const text = event ? renderEvent(localeForUser(await identityStore.getUser(person.id).catch(() => null)), event) : body
  const marks = { ...(options.info ? { info: true } : {}), ...(event ? { event } : {}) }
  return groupMessageStore.add({
    id: randomUUID(), fromId: SYSTEM.id, fromName: SYSTEM.name, toId: person.id, toName: person.name,
    body: text, attachments: [], taskId: null, requestId, ...(Object.keys(marks).length ? { marks } : {}),
  })
}
const groups = groupsEnabled ? createGroups({
  origins, presence, notifyReview,
  onStrongPokeAutoResolve,
  sendNudge: (...args) => strongPokes.sendResolved(...args),
  goalsEnabled,
  rosterTtlMs:30_000, accessTtlMs:15_000,
  turns:turnLedger,
  store:createGroupStore(pool,connectDedicated,{ledger:turnLedger}),identity:identityStore,accessible:groupProjects,projectRosters:groupProjectRosters,
  projectById,
  // An administrator who opens a project's group joins the project as its owner (groups.mjs create).
  joinProject:(me,project)=>identityStore.setMember(project.id,me.id,'owner',`user:${me.id}`),
  ...(groupsSetting === 'pilot' ? { allowed: groupPilot } : {}),
  cards:(people,options)=>agentProfiles.cards(people,options),
  onDutyMessage, onUserEvent,
  appMentions:{listening:(...args)=>appCallbacks.mentionTargets(...args),mentioned:(...args)=>appCallbacks.mention(...args),inGroup:(...args)=>apps.inGroup(...args)},
  onDuty: ids => dutyService ? dutyService.onDutyFor(ids) : new Map(),
  readEntry:async(me,uri)=>projectContext.read(await groupEntryScope(me,uri,false),{uri}),
  share:async(me,uri,p)=>projectContext.attachFor(await groupEntryScope(me,uri,true),uri,p),
  fileMeta:async id=>{const f=await contextFiles.meta(id);if(!f)throw appError('PLATFORM_FILE_NOT_FOUND',404);return {fileId:id,fileName:f.name,title:f.name,fileSize:Number(f.size)}},
  openFile:async id=>{const f=await contextFiles.meta(id);if(!f)throw appError('PLATFORM_FILE_NOT_FOUND',404);if(f.storage==='fs'){const stored=await fileStore.open(f.filePath);return {name:f.name,size:stored.size,mime:f.mime,path:stored.path}}if(f.storage==='s3'){if(!objectStore)throw appError('FILE_STORAGE_UNAVAILABLE',503);return {name:f.name,size:f.size,mime:f.mime,object:{url:options=>objectStore.downloadUrl(f.filePath,options)}}}const full=await contextFiles.get(id);return {name:full.name,size:full.size,mime:full.mime,buffer:full.data}},
  notifyPersonal,
}) : null
const goals = createGroupGoals({ groups, enabled: goalsEnabled, ...(goalsSetting === 'pilot' ? { allowed: groupPilot } : {}), draining: drain.isDraining,
  notifyPersonal,
  dutyItems: () => dutyService?.items,
  onGoalClosed: goal => dutyService?.goalClosed(goal),
})
const dutyStore = createDutyStore(pool)
// A person a duty acts for when nobody is at hand (the minute check), the way the groups take one, with their language.
const dutyPerson = async id => {
  const user = await identityStore.getUser(id)
  return user && !user.disabled ? { kind: 'user', id: user.id, name: user.name, role: 'member', ...personLanguage(user) } : null
}
// The person is told of their duty by a private message from the system's own identity, in the app (duty-notify.mjs),
// in their own language (identity: their choice, else the language of their last visit).
const dutyNotifier = createDutyNotifier({
  store: dutyStore, identity: identityStore,
  following: async owner => {
    const person = await dutyPerson(owner.id)
    return person && await dutyService?.availableFor(person) ? dutyService.following(person) : { items: [] }
  },
  notifyPersonal: async (owner, body, key) => notifyPersonal({ id: owner.id, name: owner.name || (await identityStore.getUser(owner.id))?.name || owner.id }, body, key),
  // Only to an address this deployment was given (dutyPanelLink); without one the notice says where to look.
  panelLink: () => dutyPanelLink({ panelUrl: panelAppUrl(), publicUrl: process.env.DAZI_PUBLIC_URL }),
  visible: (owner, item, state) => dutyService ? dutyService.items.stillVisible(owner.id, item.id, state) : false,
})
const duty = dutyService = createDuty({
  replyRoutes: (...args) => replyRoutes(...args),
  store: dutyStore, notifier: dutyNotifier, groups, goals, enabled: dutyEnabled,
  itemStore: createSqlDutyItems(pool, connectDedicated), messages: () => messages,
  lookupNudge: id => strongPokes?.lookup(id),
  onNudgeReply: (info, connection) => strongPokes?.dutyReported(info, connection),
  ...(dutySetting === 'pilot' ? { allowed: groupPilot } : {}),
  personOf: dutyPerson,
})
const apps = createApps({
  store: createAppStore(pool), identity: identityStore, getKey: createPluginKeyProvider(), getSigningSecret: currentSkillSigningSecret,
  groupAccess: async (user, groupId) => {
    if (!groups) throw appError('GROUP_UNAVAILABLE', 503)
    return groups.membership({ kind: 'user', id: user.id, name: user.name, role: 'member' }, groupId)
  },
  publicBase: () => String(process.env.DAZI_PUBLIC_URL || '/api/ov-platform').replace(/\/$/, ''),
})
if (groupsEnabled) scheduleBackground(() => drain.every(60_000, () => groups.retryHistoryShares().catch(error => console.error('Group history share retry failed:', error.message))))
if (goalsEnabled) scheduleBackground(() => drain.every(60_000, () => goals.tick()))
if (dutyEnabled) scheduleBackground(() => drain.every(60_000, async () => { await duty.tick(); await dutyNotifier.tick() }))
// What apps hear back (button presses, replies) and the pictures they send.
const appCallbacks = createAppCallbacks({ apps, store: createAppCallbackStore(pool), track: work => { void drain.track(work) },
  stillOwed: event => event.type === 'message.reply' ? messages.appReplyLive(event.messageId, event.appId)
    : event.type === 'message.mention' ? (groups ? groups.appMentionLive(event.messageId, event.appId) : false) : true })
const agentPrefs = createAgentPrefs({ store: createAgentPrefsStore(pool), duty })
const messages = createMessages({ groups, notifyReview, onUserEvent, appEvents: appCallbacks, delivery: agentPrefs.read,
  onDutySettled: (me, id, reason) => dutyService?.items.settledElsewhere(me, id, reason),
  onStrongPokeAutoResolve,
  store: groupMessageStore, identity: identityStore, org: orgStore,
  share: (scope, uri, person, permit) => projectContext.attachFor(scope, uri, person, permit),
  // projectContext is created just below; this runs per message.
  keptFile: (scope, id) => projectContext.keptFile(scope, id),
  openFile: async fileId => {
    const row = await contextFiles.meta(fileId)
    const project = row && (await liveProjects()).find(item => item.id === row.projectId)
    if (!project) throw appError('PLATFORM_FILE_GONE', 404)
    return projectContext.file({ config: await currentConfig(), project }, fileId)
  },
})
strongPokes = createStrongPokes({
  store: createStrongPokeStore(pool),
  messages,
  groups,
  onNudge: duty.captureNudge,
})
const taskThreads = groupsEnabled ? createTaskThreads({
  store: createTaskThreadStore(pool, connectDedicated), groups, messages, identity: identityStore,
}) : null
const replyRoutes = createReplyRoutes({ origins, messages, groups })
userEventHub = createUserEventHub({ origins, messageStore: groupMessageStore, messages, groups, replyRoutes, panelStore, apps })

const scheduledMessages = createScheduledMessages({
  store: createScheduledStore(pool), messages, identity: identityStore,
  notify: notifyPersonal,
})
scheduleBackground(() => drain.every(30_000, () => scheduledMessages.tick().catch(error => console.error('Scheduled messages failed:', error.message))))
// Decisions follow DAZI_DECISIONS_ENABLED the way goals follow theirs: 'true' opens them to everyone, 'false' to no
// one, 'pilot' lets only the administrators and the configured pilot users start one, while everyone they ask sees and answers
// it. Unset or empty, the same defaults as for groups apply.
const decisionsSetting = process.env.DAZI_DECISIONS_ENABLED || { test: 'true', production: 'true' }[groupsRuntime] || 'false'
const decisionsEnabled = decisionsSetting === 'true' || decisionsSetting === 'pilot'
if (decisionsEnabled) await migrateDecisions(pool)
const decisions = decisionsEnabled ? createDecisions({
  store: createDecisionStore(pool), messages, messageStore: groupMessageStore, groups, identity: identityStore,
  sendNudge: (...args) => strongPokes.sendResolved(...args),
  settleNudge: onStrongPokeAutoResolve,
  enabled: decisionsEnabled, keptFile: (scope, id) => projectContext.keptFile(scope, id), ...(decisionsSetting === 'pilot' ? { allowed: groupPilot } : {}),
}) : null
// Decisions whose time is up end within a minute, on the instance that does the background work.
if (decisionsEnabled) scheduleBackground(() => drain.every(60_000, () => decisions.tick().catch(error => console.error('Decision sweep failed:', error.message))))
// What is written into a project is checked against what the project already says (docs/design/fact-conflicts.zh-CN.md).
// DAZI_FACT_CHECK: 'on' sends a contradicting write back to its writer, 'record' only keeps what it would have said
// (for the project's owner to look at), 'off' does neither. Unset, the configuration's default (on) applies; set empty,
// it is on where NODE_ENV is production or test and off otherwise (factCheckMode). Going from record to on takes the
// variable and a restart, not a release. While it records,
// the demo projects (client 演示客户) are checked for real, so the whole flow can be tried where it will run.
// The service and the project context are built for each other, so the service asks for the context when it first needs it.
const hiddenNotes = createHiddenNotes({ pool })
const contextImports = followAddresses(createContextImportStore(pool), hiddenNotes)
// Built just below, once the service it reads from exists; the service only tells it that something changed.
let factPush = null
const factConflicts = createFactConflictService({
  changed: () => { void factPush?.kick() },
  pool, llm: factLlm, mode: factCheckMode({ runtime: runtimeEnvironment }), alerts, viking: callOpenViking, imports: contextImports, oneHitPerEntry,
  context: () => projectContext, projectsOf: groupProjects, groupPeopleOfAll: projects => groups?.projectGroupsPeople(projects), requireWrite: scope => kbProjectAccess.requireWrite(scope),
  // A check that only records runs after its write has answered; a restart waits for the ones under way.
  track: work => { void drain.track(work) },
  scopeFor: async (id, principal) => ({ ...await kbProjectAccess.serverScope(id, principal), config: await currentConfig() }),
  // For what no request asks for (the weekly sweep's check, a correction written on a retry): the person's language.
  localeOf: async id => id ? localeForUser(await identityStore.getUser(id).catch(() => null)) : null,
})
// The project a project is filed under (项目上下级): its readers search and read that one too. Personal spaces,
// department spaces and company-wide projects take no part, whatever a row may say; two levels only.
const parentProjectOf = async project => {
  if (!project?.parentId || parentExclusion(project, companyProjects)) return null
  const parent = (await liveProjects()).find(item => item.id === project.parentId)
  return parent && !parent.parentId && !parentExclusion(parent, companyProjects) ? parent : null
}
const projectContext = createProjectContext({hidden:hiddenNotes,viking:callOpenViking,addMarkdown:addMarkdownResource,addRawFile:addRawFileResource,downloadRaw:downloadRawResource,files:contextFiles,fileStore,objectStore,parseMaxBytes,imports:contextImports,plugins:vaultPlugins,promotions,factConflicts,storageReferences:createStorageReferences(pool),parentOf:parentProjectOf})
// Files sent with a message are filed as entries of the sender's own space afterwards and shared with whoever got the
// message, so both sides can find them by searching (message-file-index.mjs). It runs on the instance that does the
// background work, one file at a time, and only where app_settings.messageFileIndex says 'on' (unset: the test
// environment only). Started a minute after the instance, then every 20 seconds.
// Files sent in groups are filed only where groups are open to everyone. While they are open to a few people only
// (DAZI_GROUPS_ENABLED=pilot) the rest cannot read a group's messages, and a share once given is not taken back,
// so nothing is read from the groups then; what was sent meanwhile is picked up once groups are open to everyone again.
const groupMembersNow = createGroupMembers({ pool, projects: liveProjects, rosters: groupProjectRosters })
const messageFileIndexer = createMessageFileIndexer({
  store: createMessageFileIndexStore(pool), files: contextFiles, identity: identityStore,
  sources: [...createMessageFileSources(pool), ...(groupsSetting === 'true' ? [createGroupMessageFileSource(pool, { membersOf: groupMembersNow })] : [])],
  readFile: async meta => meta.storage === 'fs' ? readFile((await fileStore.open(meta.filePath)).path)
    : meta.storage === 's3' ? (objectStore ? objectStore.read(meta.filePath) : Promise.reject(appError('FILE_STORAGE_UNAVAILABLE', 503)))
      : (await contextFiles.get(meta.id))?.data ?? Buffer.alloc(0),
  // Gone means the store says so; a store that cannot be reached is an error, and the file is tried again later.
  exists: async (scope, uri) => {
    try { await callOpenViking(scope.config, 'stat', { uri }, { timeoutMs: 30_000 }); return true } catch (error) {
      if (error?.message === 'RESOURCE_NOT_FOUND') return false
      throw error
    }
  },
  spaceOf: async userId => {
    const user = await identityStore.getUser(userId)
    if (!user || user.disabled) return null
    const owned = new Set((await identityStore.projectsOf(user.id)).filter(m => m.role === 'owner').map(m => m.projectId))
    const space = (await liveProjects()).find(project => owned.has(project.id) && project.client === '个人空间')
    return space ? { ...await kbProjectAccess.serverScope(space.id, { kind: 'user', id: user.id, name: user.name, role: 'owner' }), config: await currentConfig() } : null
  },
  importText: (scope, input) => projectContext.import(scope, input, undefined, { nature: '原始' }),
  share: (scope, uri, person) => projectContext.attachFor(scope, uri, person),
  mode: async () => messageFileIndexMode((await settingsRepository.getAll())[MESSAGE_FILE_INDEX_SETTING], runtimeEnvironment),
})
scheduleBackground(() => drain.after(60_000, () => drain.every(20_000, () => messageFileIndexer.tick().catch(error => console.error('Message file index failed:', error.message)))))
// Note counts are per-process caches and every HTTP instance must refresh its own copy.
noteCounts.start()
drain.onStop(() => noteCounts.stop())
scheduleBackground(() => drain.every(60 * 60_000, () => fileStore.sweep().catch(error => console.error('File store sweep failed:', error.message))))
if (fileStore.mirrorConfigured()) scheduleBackground(() => drain.every(10 * 60_000, async () => {
  try {
    const result = await fileStore.syncMirror()
    if (result.copied || result.failed || result.pending) console.info(JSON.stringify({ event: 'file-store.mirror', copied: result.copied, bytes: result.bytes, pending: result.pending, failed: result.failed }))
  } catch (error) { console.error('File store mirror sync failed:', error.message) }
}))
// Open conflicts are put to the project's group by Dazi, which names both authors there, reminds once, asks the owner
// once and says how it ended (docs/design/fact-conflicts.zh-CN.md 7). DAZI_FACT_PUSH: 'on' for every project, 'pilot' for the demo
// projects only, 'off' for none. Without groups, or with the check off, there is nothing to tell and nowhere to tell it.
// Whoever owns a project other than by being an administrator: the one asked to decide when the authors cannot.
async function projectOwners(project, people) {
  const owners = []
  for (const person of people.filter(p => p.role === 'owner')) {
    const user = await identityStore.getUser(person.id).catch(() => null)
    const access = user && !user.disabled ? await accessPolicy.roleOf(user, project.id) : null
    if (access?.sources.some(source => source.role === 'owner' && source.type !== 'admin')) owners.push(person.id)
  }
  return owners
}
factPush = createFactConflictPush({
  conflicts: factConflicts, groups, mode: factPushMode({ runtime: runtimeEnvironment }), ownersOf: projectOwners, projects: liveProjects,
  projectOf: projectById,
  track: work => { void drain.track(work) },
})
scheduleBackground(() => drain.every(60_000, () => factPush.tick()))
// Once a week each project's own statements are read again against the rest of the project (docs/design/fact-conflicts.zh-CN.md 8).
// DAZI_FACT_SWEEP: 'on' for every project, 'pilot' for the demo projects only, 'off' for none.
const factSweep = createFactSweep({
  conflicts: factConflicts, pool, mode: factSweepMode({ runtime: runtimeEnvironment }), projects: liveProjects, context: () => projectContext,
  scopeFor: async (id, principal) => ({ ...await kbProjectAccess.serverScope(id, principal), config: await currentConfig() }),
  draining: drain.isDraining, track: work => { void drain.track(work) },
})
scheduleBackground(() => drain.every(10 * 60_000, () => factSweep.tick()))
// A conflict that was settled while the store was away still has its entries to mark.
scheduleBackground(() => drain.every(5 * 60_000, () => factConflicts.retryEffects().catch(error => console.error('Fact conflict effects retry failed:', error.message))))
// People sign in with a local account (or the OIDC provider) and get personal tokens through the device login;
// systems use API keys. The management page built from src/admin is served at /admin (admin-page.mjs).
registerAdminPageRoutes(app, { distDir: resolve('dist'), login: loginOptions, userOf: req => webSessions.user(req) })
// The panel is at /app of the configured public address. Decided by the deployment, never by the request: behind a
// proxy the Host a request carries need not be the address people use.
const panelAppUrl = () => {
  const configured = String(process.env.DAZI_PUBLIC_URL ?? '').trim()
  if (!configured) return null
  try { return new URL('/app', configured).href } catch { return null }
}
// Started by hand by an administrator (identity-routes.mjs); nothing runs it by itself.
const tagBackfill = createTagBackfill({
  projects: liveProjects, imports: contextImports, journal: tagJournal(pool), viking: callOpenViking, inTurn: projectContext.inTurn, log: console.info,
  scopeFor: async id => ({ ...await kbProjectAccess.serverScope(id, { kind: 'system', name: '搭子归档' }), config: await currentConfig() }),
})
const noteArchive = createRewriteArchive({ hidden: hiddenNotes, projects: liveProjects, imports: contextImports, setNoteStatus: projectContext.setNoteStatus,
  scopeFor: async id => ({ ...await kbProjectAccess.serverScope(id, { kind: 'system', name: '搭子归档' }), config: await currentConfig() }) })
const identityRoutes = registerIdentityRoutes(app, {
  noteArchive, tagBackfill,
  store: identityStore, org: orgStore, policy: accessPolicy, promotions,
  accounts: accountStore, sessions: webSessions, oidc, signup: signupSettings,
  projects: liveProjects,
  createProject: input => kbProjectStore.create(input),
  renameProject: (id, input) => kbProjectStore.rename(id, input),
  // Only for a personal space just made whose owner could not be written: it is taken back at the revision it was made at.
  removeProject: (id, revision) => kbProjectStore.remove(id, revision),
  // vaultPlugins is created further down; these run per request. Same store as the management page's plugin binding.
  projectPlugins: {
    catalog: locale => vaultPlugins.catalog(locale),
    list: projectId => listProjectPlugins(pool, projectId),
    set: (projectId, pluginId, params, enabled) => setProjectPlugin(pool, projectId, pluginId, params, enabled),
    findByKey: (pluginId, key, value) => findProjectPluginsByKey(pool, pluginId, key, value),
  },
  // memory is created further down; this runs per request.
  memories: spaceId => memory.summaryForSpace(spaceId),
  memoryList: spaceId => memory.listForSpace(spaceId),
  // The same service the Skill uses, acting as that person in their own space; no `open`, so nothing in a project is touched.
  memoryAct: async (space, user, memoryId, input) => memory.act({ config: await currentConfig(), project: space, principal: { kind: 'user', id: user.id, name: user.name, role: 'owner' } }, memoryId, input),
  publicBase: platformApiBaseUrl,
  attachDepartment: (id, departmentId) => kbProjectStore.attachDepartment(id, departmentId),
  // The panel is registered below; resolve it only when the login route is called.
  panelLink: (req, userId) => panel.ticketLink(req, userId, { relative: !String(process.env.DAZI_PUBLIC_URL ?? '').trim() }),
  buildGenericSkill: buildGenericSkillArchive,
  writeRoster: (user, profile) => writeRosterEntry({ user, profile, projectName: companyProjects[0], projects: liveProjects, access: kbProjectAccess, context: projectContext }),
  notices: activityNotices,
  // agentProfiles is created further down; these run per request.
  agentSeen: (userId, agent, options) => agentProfiles.seen(userId, agent, options),
  knownAgent: agent => MESSAGE_AGENTS.includes(agent),
})
const kbProjectOperationStore = createProjectOperationStore(pool)
registerProjectSkillDownloadRoutes(app,{access:kbProjectAccess,store:kbProjectStore,platformApiBaseUrl})
scheduleBackground(()=>kbProjectOperationStore.recover())
// Only an environment with DAZI_ALERT_WEBHOOK alerts. /health stays 200 while embedding is down, so search is probed for real.
if (alerts.enabled) {
  const openviking = async (action, payload) => callOpenViking(await currentConfig(), action, payload, { timeoutMs: 25_000 })
  // What each check is called, and what its failing means, are said in the alerts' language (DAZI_ALERT_LANG). The
  // search probe's query is only sent to OpenViking, never shown.
  const said = key => t(alerts.locale, key)
  const healthWatch = createHealthWatch({ alerts, checks: [
    ...(deployment.openvikingUrl && deployment.userApiKey ? [
    { name: said('platform.health.ovService'), impact: said('platform.health.ovServiceImpact'), run: () => openviking('ls', { uri: 'viking://resources', recursive: false, nodeLimit: 1 }) },
    { name: said('platform.health.ovSearch'), impact: said('platform.health.ovSearchImpact'), everyTicks: 2, failAfter: 2, run: () => openviking('find', { query: '搭子健康探测', limit: 1 }) },
    ] : []),
    { name: said('platform.health.database'), impact: said('platform.health.databaseImpact'), run: () => pool.query('SELECT 1') },
  ] })
  scheduleBackground(() => drain.every(60_000, () => healthWatch.tick().catch(error => console.error('Health watch failed:', error.message))))
}
const memory = createMemoryService({ pool, context: projectContext, alerts,
  // Taking back runs as the system: the author may have only read access to the project by now.
  asSystem: async id => ({ ...await kbProjectAccess.serverScope(id, { kind: 'system', name: '搭子撤回' }), config: await currentConfig() }),
  // Company-wide knowledge is reached through a promotion, never written to directly.
  spaces: async () => (await liveProjects()).filter(project => !companyProjects.includes(project.name)),
  // Shares to a department or the company go out unreviewed for now (decided 11-08); set this to 1 to review them again.
  reviewShares: process.env.DAZI_MEMORY_SHARE_REVIEW === '1',
  // 'excerpt': colleagues get paragraphs of the conversation word for word. Anything else keeps the rewriting of before.
  excerpts: captureMode() === 'excerpt', hidden: hiddenNotes, imports: contextImports,
  llm: memoryLlm,
  // Tidying writes the searchable copies as the space's own person, and tells them what came of it.
  spaceScope: async spaceId => {
    const project = (await liveProjects()).find(p => p.id === spaceId && p.client === '个人空间')
    const owner = project && (await identityStore.listMembers(spaceId)).find(m => m.role === 'owner')
    // With the person's language (system-events.mjs): what tidying writes and tells them is in it.
    return owner ? { project, principal: { kind: 'user', id: owner.userId, name: owner.user?.name || owner.userId, role: 'owner', ...personLanguage(await identityStore.getUser(owner.userId).catch(() => null)) } } : null
  },
  notify: async (userId, body, requestId, options) => notifyPersonal({ id: userId, name: (await identityStore.getUser(userId))?.name || userId }, body, requestId, options) })
scheduleBackground(() => drain.after(5 * 60_000, () => drain.every(60 * 60_000, () => memory.tidyTick().catch(error => console.error('Memory tidy failed:', error.message)))))
scheduleBackground(() => { void drain.track(memory.backfillTiers().then(done => { if (done) console.log(`Classified ${done} memories into tiers`) }, error => console.error('Memory tier backfill failed:', error.message))) })
// Personal spaces are stored under their id; new ones from the start. Those created under a name are moved there in
// the background, and only once app_settings says so (personalSpaceMove: 'on', or the ids of the spaces to try first).
// The setting is read every ten minutes, so turning it on or off needs no restart. Off, nothing is moved or rewritten.
{
  const personalSpaceStorage = createPersonalSpaceStorage({ store: kbProjectStore, viking: callOpenViking, getConfig: currentConfig, references: createStorageReferences(pool) })
  let moving = false, repaired = false
  const movePersonalSpaces = async () => {
    if (moving) return
    moving = true
    try {
      const only = personalSpaceMoveScope((await settingsRepository.getAll())[PERSONAL_SPACE_MOVE_SETTING])
      if (!only) return
      // The first run after it is turned on also goes over the uris of spaces moved earlier.
      const result = await personalSpaceStorage.sweep({ repair: !repaired, only })
      repaired = true
      if (Object.values(result).some(Boolean)) console.log(`Personal spaces moved to id directories: ${JSON.stringify(result)}`)
    } catch (error) { console.error('Personal space move failed:', error.message) } finally { moving = false }
  }
  scheduleBackground(() => { drain.after(30_000, movePersonalSpaces); drain.every(600_000, movePersonalSpaces) })
}
// Which project an entry lives in, by its address.
const locateProject = async uri => projectOfUri(await liveProjects(), uri)
// Dazi's panel: each person's own messages and files, opened from their machine with a one-time link (dazi.py panel).
await migratePanel(pool)
await migrateNewsSeen(pool)
await migrateApps(pool)
await migrateAppCallbacks(pool)
// What did not reach an app the first time is tried again from the queue (about 1 min, 5 min, 30 min, 2 h, 6 h after
// the try before), on the instance that does the background work only.
scheduleBackground(() => drain.every(15_000, () => appCallbacks.retryTick().catch(error => console.error('App callback retry failed:', error.message))))
// Pictures apps and bots sent that nothing shows any more are let go (app-image-cleanup.mjs). DAZI_APP_IMAGE_CLEANUP:
// 'on' deletes, 'dry-run' only counts and logs, 'off' does nothing; unset it is on in the test environment and off on
// production. Read once at start: changing it takes a restart.
{
  const imageCleanupMode = appImageCleanupMode(process.env[APP_IMAGE_CLEANUP_SETTING], runtimeEnvironment)
  console.info(JSON.stringify({ event: 'app.images.cleanup-mode', mode: imageCleanupMode }))
  if (imageCleanupMode !== 'off') {
    const imageCleanup = createAppImageCleanup({ store: createAppCallbackStore(pool), references: createAppImageReferences(pool), mode: imageCleanupMode })
    scheduleBackground(() => drain.after(5 * 60_000, () => drain.every(5 * 60_000, () => imageCleanup.tick())))
  }
}
const events = createRecentEvents()
const diagnostics = createDiagnostics({
  store: createDiagnosticStore(pool), events, identity: identityStore, messages,
  // This service carries no build number of its own; the Skill version it hands out and when it started say which release this is.
  build: process.env.GIT_REVISION || process.env.BUILD_REVISION || `skill ${GENERIC_VERSION}`, started: new Date(),
})
// Each person's agent as colleagues see it, and the address book of them by department.
await migrateAgentProfiles(pool)
const agentProfiles = createAgentProfiles({ store: createAgentProfileStore(pool), identity: identityStore, org: orgStore, agents: MESSAGE_AGENTS,
  arrived: activityNotices.on ? (userId, agent, options) => activityNotices.connected(userId, agent, options) : null,
  visited: activityNotices.on ? userId => activityNotices.visited(userId) : null })
// Filing a project under a parent project: asked, approved and ended from the Skill (dazi.py project-parent …) and
// from the panel's settings page. The project directory is built further down; it is asked for per call.
const projectParents = createProjectParents({
  store: kbProjectStore, identity: identityStore, policy: accessPolicy, projects: liveProjects, companyWide: companyProjects,
  visible: async user => (await projectDirectory.list(user)).projects.map(project => project.id),
  notify: notifyPersonal,
  // The two figures shown before a link is made: the parent's entries, and the child's readers who are not in the parent.
  countEntries: async project => projectContext.noteCount({ config: await currentConfig(), project }),
  rosters: groupProjectRosters,
})
const isOvNotFound = error => (
  error?.code === 'OV_NOT_FOUND'
  || error?.message === 'RESOURCE_NOT_FOUND'
  || error?.statusCode === 404
  || error?.httpStatus === 404
)

const checkForwardFile = async (fileId, locale) => {
  let f
  try {
    f = await contextFiles.meta(fileId)
  } catch (error) {
    if (error?.statusCode === 404) return { ok: false, status: 'invalid', reason: t(locale, 'messages.forward.fileGone') }
    throw appError('FORWARD_CHECK_UNAVAILABLE', 503, null, { key: 'messages.forward.meta' })
  }
  if (!f) return { ok: false, status: 'invalid', reason: t(locale, 'messages.forward.fileGone') }
  if (f.storage === 'fs') {
    try {
      await fileStore.open(f.filePath, { distinguishErrors: true })
    } catch (error) {
      if (error?.code === 'FILE_GONE') return { ok: false, status: 'invalid', reason: t(locale, 'messages.forward.lost') }
      throw appError('FORWARD_CHECK_UNAVAILABLE', 503, null, { key: 'messages.forward.disk' })
    }
  } else if (f.storage === 's3') {
    if (!f.filePath) return { ok: false, status: 'invalid', reason: t(locale, 'messages.forward.fileGone') }
    if (!objectStore) throw appError('FORWARD_CHECK_UNAVAILABLE', 503, null, { key: 'messages.forward.noStore' })
    try {
      const found = await objectStore.head(f.filePath)
      if (!found) return { ok: false, status: 'invalid', reason: t(locale, 'messages.forward.fileGone') }
    } catch (error) {
      if (error?.statusCode === 404) return { ok: false, status: 'invalid', reason: t(locale, 'messages.forward.fileGone') }
      throw appError('FORWARD_CHECK_UNAVAILABLE', 503, null, { key: 'messages.forward.store' })
    }
  } else {
    let full
    try {
      full = await contextFiles.get(fileId)
    } catch (error) {
      if (error?.statusCode === 404) return { ok: false, status: 'invalid', reason: t(locale, 'messages.forward.fileGone') }
      throw appError('FORWARD_CHECK_UNAVAILABLE', 503, null, { key: 'messages.forward.fileOffline' })
    }
    if (!full?.data?.length) return { ok: false, status: 'invalid', reason: t(locale, 'messages.forward.fileGone') }
  }
  return { ok: true, status: 'ok', meta: { fileId, fileName: f.name, title: f.name, fileSize: Number(f.size), mime: f.mime || '' } }
}

const messageForward = createMessageForward({
  messages,
  groups,
  checkFile: checkForwardFile,
  checkEntryShare: async (me, uri, extraFileId = null) => {
    const home = await locateProject(uri)
    if (!home) return { ok: false, status: 'invalid', reason: t(localeForUser(me), 'messages.forward.project') }
    const projects = await groupProjects(me)
    const source = projects.find(p => p.project.id === home.id)
    if (!source || source.role === 'viewer') {
      return { ok: false, status: 'no_permission', reason: t(localeForUser(me), 'messages.forward.restricted') }
    }
    const scope = { ...await kbProjectAccess.serverScope(source.project.id, { ...me, role: source.role }), config: await currentConfig() }
    let entry
    try {
      entry = await projectContext.read(scope, { uri })
    } catch (error) {
      if (error?.statusCode === 403 || error?.httpStatus === 403) {
        return { ok: false, status: 'no_permission', reason: t(localeForUser(me), 'messages.forward.restricted') }
      }
      if (isOvNotFound(error)) {
        return { ok: false, status: 'invalid', reason: t(localeForUser(me), 'messages.forward.deleted') }
      }
      throw appError('FORWARD_CHECK_UNAVAILABLE', 503, null, { key: 'messages.forward.index' })
    }
    const entryUri = entry?.uri ?? uri
    let ownerFileId = extraFileId || null
    try {
      const owners = await projectContext.noteOwners(scope)
      ownerFileId = owners?.get(entryUri)?.fileId ?? owners?.get(uri)?.fileId ?? ownerFileId
    } catch {
      throw appError('FORWARD_CHECK_UNAVAILABLE', 503, null, { key: 'messages.forward.original' })
    }
    if (ownerFileId) {
      const fileCheck = await checkForwardFile(ownerFileId, localeForUser(me))
      if (!fileCheck.ok) {
        return { ok: false, status: 'invalid', reason: t(localeForUser(me), 'messages.forward.lostOriginal') }
      }
    }
    return {
      ok: true,
      status: 'ok',
      willShare: true,
      entry: { uri: entryUri, title: entry?.title ?? '', project: home.name ?? '', ...(ownerFileId ? { fileId: ownerFileId } : {}) },
    }
  },
  shareEntry: async (me, uri, person, { onGrant } = {}) => {
    const scope = await groupEntryScope(me, uri, true)
    // 严格读取分享前生效记录（读取失败直接抛 503，绝不退化成空列表以免误撤既有授权）
    let before
    try {
      before = await promotions.list({ projectId: scope.project.id, status: 'approved' })
    } catch {
      throw appError('FORWARD_CHECK_UNAVAILABLE', 503, null, { key: 'messages.forward.grants' })
    }
    const beforeIds = new Set(before.map(p => p.id))
    const shared = await promotions.request(scope, { uri, target: 'user', user: person.id, note: t(localeForUser(me), 'messages.forward.asAttachment') }, { quiet: true })
    const createdPromotionId = shared?.id && !beforeIds.has(shared.id) ? shared.id : null
    if (createdPromotionId) onGrant?.(createdPromotionId)
    const fileId = (await projectContext.noteOwners(scope)).get(shared.uri)?.fileId ?? null
    const original = fileId ? await contextFiles.meta(fileId).catch(() => null) : null
    return {
      uri: shared.uri,
      title: shared.title,
      project: scope.project.name,
      ...(original ? { fileId, fileName: original.name, fileSize: Number(original.size) } : {}),
      createdPromotionId,
    }
  },
  revokeEntryShare: async (me, promotionId) => {
    if (!promotionId) return
    try {
      await promotions.decide(me, promotionId, 'revoked', t(localeForUser(me), 'messages.forward.revoke'))
    } catch (error) {
      console.error('[message-forward] revokeEntryShare failed', { promotionId, userId: me?.id, code: error?.code })
    }
  },
})
const panel = registerPanelRoutes(app, {
  messageForward, strongPokes,
  newsSeen: createNewsSeenStore(pool),
  agentPrefs,
  parents: projectParents, apps, appCallbacks,
  groups, goals, decisions, taskThreads, agents: agentProfiles,
  duty,
  store: panelStore, identity: identityStore, identityRoutes, webSessions, accountOf: id => accountStore.credentialOf(id), policy: accessPolicy, context: projectContext, messages, publicBase: platformApiBaseUrl, locate: locateProject,
  // A file uploaded from the panel waits here only while it is copied into the sender's own space.
  uploadDir: contentUploadDir, fileStore, objectStore, fileMeta: async id => { const file = await contextFiles.meta(id); return file && { fileId: id, fileName: file.name, fileSize: Number(file.size) } },
  scopeFor: async (project, principal) => ({ ...await kbProjectAccess.serverScope(project.id, principal), config: await currentConfig() }),
  diagnostics, events, conflicts: factConflicts, login: loginOptions, panelAppUrl,
})
registerAppApiRoutes(app, { apps, messages, groups, callbacks: appCallbacks })
await migrateProjectDirectory(pool)
await releaseStartupLock()
const projectDirectory = createProjectDirectory({ store: createListingStore(pool), identity: identityStore, org: orgStore, policy: accessPolicy, projects: liveProjects, messages, createProject: input => kbProjectStore.create(input) })
registerProjectSkillRoutes(app, {
  replyRoutes,
  agentPrefs,
  brief: createProjectBrief({ context: projectContext, imports: contextImports }),
  parents: projectParents,
  memory, goals, decisions, eventHub: userEventHub, presence,
  duty,
  shares: promotions,
  groups, messages, messageForward, strongPokes, scheduledMessages, taskThreads,
  factConflicts, factSweep,
  panelLink: panel.noticeLink,
  agents: agentProfiles,
  directory: projectDirectory,
  // Which project an entry lives in, by its address: an attachment is shared from there, wherever the message is sent from.
  locate: locateProject,
  access: kbProjectAccess,
  resources: createKnowledgeBaseProjectResources({access:kbProjectAccess,listMappings:listProjectMappings,viking:callOpenViking}),
  operations: createProjectOperations(kbProjectOperationStore),
  writeContent: createProjectContentWriter({ saveMapping: saveProjectMapping }),
  contextRepository:projectContextRepository,
  context:projectContext,
  upload:receiveContentFile, fileStore, objectStore,
  diagnostics, events, identity: identityStore,
})
const { host, port } = resolveListenAddress()
httpServer = app.listen(port, host, () => {
  console.log(`Dazi server is listening on ${host}:${port}`)
  // Serve first. A standby instance keeps its own liveness lock without competing for the leader lock.
  void startInstance(instance, backgroundRequested)
})
// Node otherwise requires a complete request within five minutes; slow 500 MB imports need the nginx 1800-second route window.
httpServer.requestTimeout = 30 * 60_000

// Taking back, made to hold: what is still in a project after it was taken back moves out, leftover marks come off.
scheduleBackground(() => drain.every(300_000, () => memory.settleMirrors().catch(error => console.error(`Mirror sweep failed: ${error.message}`))))
if (captureMode() === 'excerpt') scheduleBackground(() => drain.every(300_000, () => memory.settleWithdrawals().catch(error => console.error(`Withdrawal sweep failed: ${error.message}`))))
