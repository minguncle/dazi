import { noticePage } from './notice-page.mjs'
import { readPanelHtml } from './panel-page.mjs'
import { registerTaskThreadRoutes } from './task-threads.mjs'
/**
 * Dazi's panel: a page each person opens from their own machine to see their messages and their files, without signing in
 * to the admin pages. `dazi.py panel` trades the personal token for a one-time link; the page trades the link for a
 * session that lasts a month and reaches only this person's own things.
 */
import { registerGroupRoutes, emojiDesign, REACTION_ART } from './groups.mjs'
import { registerDecisionRoutes } from './decisions.mjs'
import { tabIcons } from './brand.mjs'
import { firstAdminCheck, sendHomePage } from './home-page.mjs'
import { LOCALE_SETTINGS, adoptUserLocale, appError, cookieLocale, createPageLocalizer, errorMessage, isAppError, languageAnswer, localeOf, publicCode, sendLangCookie, t, userSetting } from './i18n/index.mjs'
import { registerClientReleaseRoutes } from './client-releases.mjs'
import { promisify } from 'node:util'
import { gzip } from 'node:zlib'
import express from 'express'
import multer from 'multer'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { placementFields } from './access-policy.mjs'
import { projectContextRoot, topicEntries } from './context-api.mjs'
import { personalSpaceLabel, topicDirsEnabled } from './knowledge-base-project-store.mjs'
import { UPGRADE_TEXT, fileLimits, sendStoredFile, startLargeUpload } from './file-store.mjs'
import { HTML_PREVIEW_CSP, MAX_HTML_PREVIEW, PREVIEW_REFUSALS, PreviewRefused, htmlPreviewIsolated, isHtmlName } from './html-preview.mjs'
import { confirmIssued } from './identity-store.mjs'
import { AVATARS } from './agent-profiles.mjs'
import { registerAppPanelRoutes } from './apps.mjs'
import { conflictAgent } from './fact-conflicts.mjs'
import { registerDutyRoutes } from './duty.mjs'
import { noteVisitLocale, personLanguage } from './system-events.mjs'

// A session stays good for a month, so a panel left open keeps working; its token lives only in that tab.
export const TICKET_TTL_MS = 2 * 60_000, SESSION_TTL_MS = 30 * 24 * 60 * 60_000
// A link handed out next to a message notice is read when the agent's reply is, which may be days later: it keeps a month.
export const NOTICE_LINK_TTL_MS = 30 * 24 * 60 * 60_000
const SESSION_PREFIX = 'zps_'
// An address for opening one original in a tab lives a few minutes; the page asks for a new one each click.
const VIEW_TTL_MS = 5 * 60_000
// A local file sent with a message: the original only, never parsed or filed, as from the Skill (1.19.1).
export const MESSAGE_FILE_MAX = 50 * 1024 * 1024
// What a browser shows by itself; text formats are shown as plain text, never run.
const INLINE_TYPES = { '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4',
  '.wav': 'audio/wav', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.csv': 'text/plain; charset=utf-8', '.json': 'text/plain; charset=utf-8', '.log': 'text/plain; charset=utf-8' }
export const PANEL_KEY = 'panel'
const hash = value => createHash('sha256').update(String(value)).digest('hex')
const secret = () => randomBytes(32).toString('base64url')

export async function migratePanel(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_panel_sessions (
    secret_hash CHAR(64) NOT NULL PRIMARY KEY, kind VARCHAR(8) NOT NULL, user_id VARCHAR(128) NOT NULL,
    created_at DATETIME(3) NOT NULL, expires_at DATETIME(3) NOT NULL, used_at DATETIME(3) NULL,
    source_token_id CHAR(36) NULL, INDEX idx_kb_panel_sessions_expires (expires_at)) CHARACTER SET utf8mb4`)
  const column = "SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='kb_panel_sessions' AND COLUMN_NAME='source_token_id'"
  const [columns] = await pool.query(column)
  if (columns.length) return
  // Keep the old schema until cleanup succeeds, so a failed startup can retry.
  // Another instance may have upgraded the schema since the initial check.
  await pool.query(`DELETE FROM kb_panel_sessions WHERE kind IN ('view','preview','ticket','session') AND NOT EXISTS (${column})`)
  try {
    await pool.query('ALTER TABLE kb_panel_sessions ADD COLUMN source_token_id CHAR(36) NULL')
  } catch (error) {
    if (error.code === 'ER_DUP_FIELDNAME') return
    throw error
  }
}

/**
 * Two ways into the panel, kept apart by the row's kind: a link the person's own sign-in gave
 * (unified login, in the browser or the desktop client) is `pticket` and opens a `psession`; a link made with a
 * personal token (the Skill's `panel` command, a notice's link) is `ticket` and opens a `session`. An agent holds the
 * personal token, so only the first kind shows that the person is the one at the page. Unproven links and sessions without a source token ID must be issued again.
 */
const PROVEN_TICKET = 'pticket', PROVEN_SESSION = 'psession'
const TICKET_KINDS = ['ticket', PROVEN_TICKET], SESSION_KINDS = ['session', PROVEN_SESSION]

/** Tickets are used once within two minutes; sessions last a month. Only hashes are kept. */
export function createMemoryPanelStore({ now = () => Date.now() } = {}) {
  const rows = new Map()
  return {
    async put(secretHash, kind, userId, ttlMs, sourceTokenId = null) { rows.set(secretHash, { kind, userId, sourceTokenId, expiresAt: now() + ttlMs, usedAt: null }) },
    /** Takes a ticket exactly once: two redemptions racing leave one winner. */
    async take(secretHash) {
      const row = rows.get(secretHash)
      if (!row || !TICKET_KINDS.includes(row.kind) || row.usedAt !== null || row.expiresAt <= now()) return null
      row.usedAt = now()
      return { userId: row.userId, sourceTokenId: row.sourceTokenId, proven: row.kind === PROVEN_TICKET }
    },
    /** A session is found whichever way it was opened; asking for `psession` finds only one the person's sign-in opened. */
    async lookup(secretHash, kind = 'session') {
      const row = rows.get(secretHash)
      if (!row || row.expiresAt <= now() || !(row.kind === kind || kind === 'session' && row.kind === PROVEN_SESSION)) return null
      return { userId: row.userId, kind: row.kind, sourceTokenId: row.sourceTokenId }
    },
    async find(secretHash, kind) { return (await this.lookup(secretHash, kind))?.userId ?? null },
    async drop(secretHash) { rows.delete(secretHash) },
    /** Every session and unused link of this person but `keep` (a password changed, an account switched off). */
    async dropUser(userId, keep = '') { for (const [key, row] of rows) if (row.userId === userId && key !== keep) rows.delete(key) },
  }
}

export function createPanelStore(pool) {
  return {
    async put(secretHash, kind, userId, ttlMs, sourceTokenId = null) {
      const at = new Date()
      await pool.query('INSERT INTO kb_panel_sessions (secret_hash,kind,user_id,created_at,expires_at,source_token_id) VALUES (?,?,?,?,?,?)', [secretHash, kind, userId, at, new Date(at.getTime() + ttlMs), sourceTokenId])
      // Old rows are of no use to anyone; clearing them here keeps the table small without a timer.
      await pool.query('DELETE FROM kb_panel_sessions WHERE expires_at < ?', [new Date(at.getTime() - 24 * 60 * 60_000)]).catch(() => {})
    },
    async take(secretHash) {
      const at = new Date()
      const [taken] = await pool.query("UPDATE kb_panel_sessions SET used_at=? WHERE secret_hash=? AND kind IN ('ticket','pticket') AND used_at IS NULL AND expires_at > ?", [at, secretHash, at])
      if (!taken.affectedRows) return null
      const [rows] = await pool.query('SELECT user_id, kind, source_token_id FROM kb_panel_sessions WHERE secret_hash=?', [secretHash])
      return rows[0] ? { userId: rows[0].user_id, sourceTokenId: rows[0].source_token_id, proven: rows[0].kind === PROVEN_TICKET } : null
    },
    async lookup(secretHash, kind = 'session') {
      const [rows] = await pool.query('SELECT user_id, kind, source_token_id FROM kb_panel_sessions WHERE secret_hash=? AND kind IN (?) AND expires_at > ?', [secretHash, kind === 'session' ? SESSION_KINDS : [kind], new Date()])
      return rows[0] ? { userId: rows[0].user_id, kind: rows[0].kind, sourceTokenId: rows[0].source_token_id } : null
    },
    async find(secretHash, kind) { return (await this.lookup(secretHash, kind))?.userId ?? null },
    async drop(secretHash) { await pool.query('DELETE FROM kb_panel_sessions WHERE secret_hash=?', [secretHash]) },
    async dropUser(userId, keep = '') { await pool.query('DELETE FROM kb_panel_sessions WHERE user_id=? AND secret_hash<>?', [userId, keep]) },
  }
}

const bearer = authorization => /^Bearer\s+(.+)$/i.exec(String(authorization ?? '').trim())?.[1]?.trim() ?? ''
const PERSONAL_CLIENT = '个人空间'
let page
const pageHtml = async () => page ??= await readPanelHtml()
// The panel's strings: the shared ones and its three parts (panel-a, panel-b, panel-c), written into the page per
// language once; the visitor's language and setting come with each page sent (docs/i18n.md).
const panelPages = createPageLocalizer(pageHtml, ['common', 'panel'])
// What the page on screen is told when a newer one is out: which page this server hands out (a fingerprint of the page
// and of its news), and a few plain lines on what changed. The lines are written by hand in skill-assets/panel-news.json
// with each release, each in both languages ({ "zh-CN": "…", "en": "…" }, at most 80 characters each; the page shows
// the one it is in). A line in one language only stands in for the other; a plain string, as files before had them, is
// handed on as it is. A file that is missing or malformed only means no lines.
// The raw file participates in the fingerprint, even when its contents cannot be displayed.
const newsText = (value, max) => typeof value === 'string' ? [...value.trim()].slice(0, max).join('') : ''
function newsWords(value, max) {
  if (!value || typeof value !== 'object') return newsText(value, max)
  const en = newsText(value.en, max), zh = newsText(value['zh-CN'], max)
  return en || zh ? { en: en || zh, 'zh-CN': zh || en } : ''
}
export function panelReleases(data) {
  const rows = Array.isArray(data?.releases) ? data.releases : Array.isArray(data?.notes)
    ? [{ id: 'before-2026-12-09', date: '2026-12-02', level: 'silent', items: data.notes.map(text => ({ text })) }] : []
  return rows.filter(row => row?.id && ['feature', 'fix', 'silent'].includes(row.level)).map(row => ({
    id: newsText(row.id, 96), level: row.level,
    ...(['spotlight', 'urgent'].includes(row.announce) ? { announce: row.announce } : {}),
    ...(row.capability ? { capability: newsText(row.capability, 40) } : {}),
    ...(row.at ? { at: newsText(row.at, 16) } : { date: newsText(row.date, 10) }),
    items: (Array.isArray(row.items) ? row.items : []).map(item => ({
      text: newsWords(item?.text, 80), where: newsWords(item?.where, 40), open: newsText(item?.open, 80),
      ...(Array.isArray(item?.platforms) ? { platforms: ['web', 'mac', 'win'].filter(p => item.platforms.includes(p)) } : {}),
    })).filter(item => item.text),
  }))
}
let panelRelease, releaseHistory = []
export const panelNews = async () => panelRelease ??= (async () => {
  const news = await readFile(join(dirname(fileURLToPath(import.meta.url)), 'skill-assets', 'panel-news.json'), 'utf8').catch(() => '')
  let notes = []
  try {
    const data = JSON.parse(news)
    releaseHistory = panelReleases(data)
    notes = data.notes ?? releaseHistory[0]?.items.map(item => item.text)
  } catch { /* no lines */ }
  const line = text => typeof text === 'string' ? text.trim().slice(0, 80) : ''
  notes = (Array.isArray(notes) ? notes : []).map(note => {
    if (typeof note === 'string') return line(note)
    if (!note || typeof note !== 'object' || Array.isArray(note)) return ''
    const zh = line(note['zh-CN']), en = line(note.en)
    return zh || en ? { 'zh-CN': zh || en, en: en || zh } : ''
  }).filter(Boolean).slice(0, 5)
  // The strings are part of the page: a change to them alone is a new page too.
  return { version: createHash('sha256').update(await pageHtml()).update(news).update(panelPages.fingerprint()).digest('hex').slice(0, 12), notes, releases: releaseHistory.slice(0, 30) }
})()
// Avatars are cached for a week under a fixed name; the page asks for them with this version, so redrawn ones show at once.
let avatarVersion
const avatarsVersion = async () => avatarVersion ??= createHash('sha256').update(Buffer.concat(await Promise.all(AVATARS.map(name =>
  readFile(join(dirname(fileURLToPath(import.meta.url)), 'skill-assets', 'avatars', `${name}.svg`)).catch(() => Buffer.alloc(0)))))).digest('hex').slice(0, 12)

// The pictures faces are drawn with, the same way: cached for a week, asked for with this version so a redrawn one shows.
let reactionVersion
const reactionArtFile = name => join(dirname(fileURLToPath(import.meta.url)), 'skill-assets', 'reactions', `${name}.webp`)
const reactionsVersion = async () => reactionVersion ??= createHash('sha256').update(Buffer.concat(await Promise.all(REACTION_ART.map(name =>
  readFile(reactionArtFile(name)).catch(() => Buffer.alloc(0)))))).digest('hex').slice(0, 12)

/**
 * `identity` finds tokens and users; `policy.accessible(user)` lists what a person can open; `scopeFor(project, principal)`
 * builds the scope the context layer works in; `context` and `messages` are the same services the Skill uses.
 */
export function registerPanelRoutes(app, { strongPokes = null, messageForward = null, newsSeen = null, agentPrefs = null, store, identity, identityRoutes = null, parents = null, policy, scopeFor, context, messages, groups, goals, duty = null, decisions = null, taskThreads = null, agents, publicBase, locate, diagnostics, events, conflicts, login = null, webSessions = null, accountOf = null, panelAppUrl = null, fileStore = null, objectStore = null, fileMeta = null, uploadDir = join(tmpdir(), 'dazi-panel-uploads'), log = console.error, changesWaitMs = 25000, changesStepMs = 2000, apps = null, appCallbacks = null }) {
  // The gateway lets a module's own Skill namespace through untouched and leaves its guarding to the module; the panel
  // lives there under a project id no project has, so adding it needs no change to the gateway. These routes must be
  // registered before the project Skill routes, whose guard would otherwise ask every request here for a credential.
  const base = `/api/kb-projects/${PANEL_KEY}/skill-api`
  // A handed-in log may be as large as the diagnostics service takes (512 KB of client data, with the desktop client's
  // own part in it); everything else here stays small.
  app.use(`${base}/api/report`, express.json({ limit: '640kb' }))
  app.use(base, express.json({ limit: '256kb' }))
  const fail = (res, error) => {
    const status = [400, 401, 403, 404, 409, 413, 415, 416, 422, 429, 503].includes(error?.statusCode) ? error.statusCode : 500
    if (error?.code === 'RECORDING_SHARE_ONLY') return res.status(403).json({ error: error.message, code: error.code, uri: error.uri })
    if (status === 500) log(`panel: ${error?.message ?? error}`)
    // The code goes along where the panel treats one kind of refusal differently (a touch made too often, a conflict
    // someone else has settled in the meantime), and always with an error that has its words in the dictionaries
    // (docs/i18n.md): those words come in the language of the request.
    const locale = localeOf(res.req)
    const code = isAppError(error) ? publicCode(error) : ['MESSAGE_LIGHT_LIMIT', 'NOTE_CHANGED', 'NOTE_LOCKED', 'FACT_CONFLICT_CLOSED', 'CLIENT_UPGRADE_REQUIRED', 'UPLOAD_INCOMPLETE', 'PANEL_SIGN_IN_NEEDED'].includes(error?.code) ? error.code : null
    res.status(status).json({ error: error?.statusCode ? errorMessage(error, locale) : t(locale, 'api.error.SERVER_ERROR'), ...(error?.offset !== undefined ? { offset: error.offset } : {}), ...(Array.isArray(error?.missing) ? { missing: error.missing } : {}), ...(code ? { code } : {}), ...(code === 'STRONG_POKE_COOLDOWN' ? { retryAfterMs: error.retryAfterMs, cooldownUntil: error.cooldownUntil } : {}), ...(code === 'FORWARD_ATTACHMENTS_UNAVAILABLE' ? { details: error.details } : {}) })
  }
  const gzipAsync = promisify(gzip)
  async function sendJson(req, res, value) {
    if (res.headersSent) return
    res.vary('Accept-Encoding')
    const accepts = req.get('Accept-Encoding') || ''
    if (res.hasHeader('Content-Encoding') || !accepts.split(',').some(token => /^gzip(?:\s*;|$)/i.test(token.trim())) || !req.acceptsEncodings('gzip')) return res.json(value)
    const json = JSON.stringify(value)
    if (json === undefined || Buffer.byteLength(json) < 1024) return res.json(value)
    let compressed
    try {
      compressed = await gzipAsync(json, { level: 4 })
    } catch (error) {
      log(`panel gzip: ${error.message}`)
      return res.json(value)
    }
    res.set({ 'Content-Type': 'application/json; charset=utf-8', 'Content-Encoding': 'gzip', 'Content-Length': String(compressed.length) })
    res.end(compressed)
  }
  const route = (handler, compress = false) => async (req, res) => {
    res.set({ 'Cache-Control': 'no-store', Vary: 'Authorization, Cookie' })
    const started = Date.now()
    let person = null
    if (events) {
      try { person = await viewer(req); req._panelViewer = person } catch { /* the handler keeps the normal error */ }
      if (person) res.on('finish', () => events.note({ at: new Date(), userId: person.id, source: 'panel', method: req.method, path: req.path, status: res.statusCode, ms: Date.now() - started }))
    }
    try {
      const value = await handler(req, res)
      if (res.headersSent) return
      if (compress) await sendJson(req, res, value)
      else res.json(value)
    } catch (error) { fail(res, error) }
  }
  // The page is sent in the viewer's language when the browser's sign-in says who it is; a tab or the desktop client
  // that holds a panel session of its own is known only once the page asks /api/me, which then says the person's choice.
  const sendPanel = async (req, res) => {
    try {
      const nonce = randomBytes(16).toString('base64')
      const user = webSessions && !bearer(req.headers.authorization) ? await webSessions.user(req).catch(() => null) : null
      const locale = adoptUserLocale(req, user), setting = user ? userSetting(user) : cookieLocale(req) ?? 'auto'
      res.set({
        'Cache-Control': 'no-store', 'Content-Type': 'text/html; charset=utf-8', 'Content-Language': locale, 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
        // frame-src: a web page kept as an entry's original is shown in a frame, from this server only (see /preview).
        'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'${objectStore ? ` ${objectStore.origin}` : ''}; img-src 'self' data: blob:; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      })
      const news = await panelNews()
      res.send((await panelPages.render(locale, setting)).replaceAll('__NONCE__', nonce).replaceAll('__AVATARS__', await avatarsVersion()).replaceAll('__REACTIONS__', await reactionsVersion()).replaceAll('__PANEL_VERSION__', news.version).replace('__PANEL_RELEASES__', () => JSON.stringify(news.releases).replaceAll('<', '\\u003c')).replaceAll('__TAB_ICONS__', tabIcons))
    } catch (error) { fail(res, error) }
  }
  // The own domain: the home page (install, sign in) at /, the panel at /app. The long addresses keep working.
  // The desktop client's installers and update check, public and read-only: /client/releases.json, /client/download/, /client/update/.
  const { releases: clientReleases } = registerClientReleaseRoutes(app, { publicBase, log })
  // What the home page's download card links to: the newest version's installers, as paths on this site. A fault
  // reading them leaves the card out; the page itself is still sent.
  const latestDownload = async () => {
    try {
      const [latest] = await clientReleases.list()
      if (!latest) return null
      const platforms = {}
      for (const [key, entry] of Object.entries(latest.platforms)) if (entry.installer) platforms[key] = { url: `/client/download/${latest.version}/${encodeURIComponent(entry.installer.name)}` }
      return { version: latest.version, platforms }
    } catch (error) { log(`client-releases: ${error?.message ?? error}`); return null }
  }
  // In the language of whoever opens it: their own choice when this browser is signed in (docs/i18n.md).
  const needsAdmin = firstAdminCheck(identity)
  const signedInHere = req => webSessions ? webSessions.user(req).catch(() => null) : null
  const sendHome = async (req, res) => { try { await sendHomePage(res, { req, user: await signedInHere(req), login, download: await latestDownload(), needsAdmin: await needsAdmin() }) } catch (error) { fail(res, error) } }
  app.get('/', sendHome)
  // The desktop client opens here: sign in, then straight into the panel. No install words, no tour.
  // The page is told where the sign-in page is (the address the device login hands out, without a code).
  app.get('/client', async (req, res) => { try { await sendHomePage(res, { req, user: await signedInHere(req), login, client: true, clientLoginUrl: `${publicBase(req)}/auth/login`, needsAdmin: await needsAdmin() }) } catch (error) { fail(res, error) } })
  app.get('/app', sendPanel)
  /**
   * The person behind a panel session; a session reaches these routes and nothing else. The session comes as a bearer
   * token (a tab opened with a one-time link, the desktop client) or, with none, as the browser's sign-in cookie: the
   * same session the home page and the management page use (web-session.mjs), which also checks that a change is
   * asked for from a page of this site.
   */
  // The language each request's person is spoken to in, kept beside the person read for that request.
  const viewLocales = new WeakMap()
  const sourceActive = row => row.sourceTokenId && identity.tokenActive(row.userId, row.sourceTokenId)
  const via = req => req.panelSourceTokenId ? 'agent' : 'human'
  const viewer = async req => {
    if (req._panelViewer) return req._panelViewer
    const token = bearer(req.headers.authorization)
    let user = null
    if (token) {
      const session = token.startsWith(SESSION_PREFIX) ? await store.lookup(hash(token)) : null
      if (session && (session.kind === PROVEN_SESSION || await sourceActive(session))) {
        user = await identity.getUser(session.userId)
        req.panelSourceTokenId = session.sourceTokenId
      }
    } else if (webSessions) user = await webSessions.user(req)
    if (!user) throw appError('PANEL_SESSION_EXPIRED', 401)
    if (user.disabled) throw appError('ACCOUNT_DISABLED', 403)
    adoptUserLocale(req, user)
    // The language the panel shows this person, for what is later sent to them with no request (docs/i18n.md).
    noteVisitLocale(identity, user, req)
    viewLocales.set(user, localeOf(req))
    return user
  }
  /**
   * For what only the person may do: the session has to come from their own sign-in, not from a personal token. `key`:
   * the words that say what they were about to do (auth.inPerson.*), always under PANEL_SIGN_IN_NEEDED.
   */
  const inPerson = async (req, key = 'auth.inPerson.appButton') => {
    const user = await viewer(req)
    // The sign-in cookie is always the person's own sign-in; a bearer token only when its link came from one.
    if (via(req) === 'agent') throw appError('PANEL_SIGN_IN_NEEDED', 403, null, { key })
    return user
  }
  // A principal carries the language to speak to its person in (system-events.mjs): here the one this request came to.
  const principalOf = (user, role = 'member', inherited = false) => ({ kind: 'user', id: user.id, name: user.name, role, ...(inherited ? { inherited: true } : {}), ...personLanguage(user, viewLocales.get(user)) })
  // Group routes also serve the CLI. Negotiate only the panel detail response here.
  app.get(`${base}/api/groups/:gid`, (req, res, next) => {
    const plainJson = res.json
    res.json = function (value) {
      res.json = plainJson
      if (res.statusCode >= 400) return res.json(value)
      res.vary('Authorization'); res.vary('Cookie')
      return sendJson(req, res, value).catch(error => {
        if (res.headersSent) log(`panel group detail: ${error.message}`)
        else fail(res, error)
      })
    }
    next()
  })
  if (newsSeen) {
    app.post(`${base}/api/settings/news-spotlight`, route(async req => {
      const user = await viewer(req)
      const capability = req.body?.capability
      if (!capability || capability !== newsText(capability, 40)) throw appError('INVALID_REQUEST', 400)
      // Reserved keys keep capability receipts separate from the existing release cursor.
      const account = 'spotlight:' + hash(user.id)
      const receipt = 'capability:' + hash(JSON.stringify([user.id, capability]))
      return { status: await newsSeen.claimSpotlight(account, receipt) }
    }))
    app.get(`${base}/api/settings/news-seen`, route(async req => ({ seen: await newsSeen.get((await viewer(req)).id) })))
    app.put(`${base}/api/settings/news-seen`, route(async req => {
      const user = await viewer(req)
      const seen = req.body?.seen
      await panelNews()
      const index = releaseHistory.findIndex(row => row.id === seen)
      if (index < 0 || [...seen].length > 80) throw appError('PANEL_NEWS_INVALID', 400)
      const olderIds = releaseHistory.slice(index + 1).map(row => row.id)
      return { seen: await newsSeen.advance(user.id, seen, olderIds) }
    }))
  }
  app.get(base+'/api/news-history', route(async req => {
    await viewer(req)
    await panelNews()
    return { releases: releaseHistory }
  }))
  registerGroupRoutes(app, base+'/api', groups, async req => {
    const user = await viewer(req)
    return { ...principalOf(user), inPerson: via(req) === 'human' }
  }, via, goals)
  // Answering what a duty handed the person is their own decision: an agent holding their personal token must not.
  // Nor may it read an item in full there (the whole of a colleague's message and what came before it).
  if (duty) registerDutyRoutes(app, { base: base+'/api', principal: async req => principalOf(await viewer(req)),
    owner: async req => principalOf(await inPerson(req, 'auth.inPerson.dutyAnswer')),
    reader: async req => principalOf(await inPerson(req, 'auth.inPerson.dutyRead')), duty, via })
  if (agentPrefs) {
    app.get(base+'/api/settings/agent-prefs', route(async req => agentPrefs.get(principalOf(await viewer(req)))))
    app.put(base+'/api/settings/agent-prefs', route(async req => agentPrefs.put(principalOf(await viewer(req)), req.body)))
  }
  if (apps) registerAppPanelRoutes(app, base+'/api', apps, viewer, appCallbacks)
  registerTaskThreadRoutes(app, base+'/api', taskThreads, async req => principalOf(await viewer(req)), via)
  registerDecisionRoutes(app, base+'/api', decisions, async req => principalOf(await viewer(req)), via, async req => ownSpace(await viewer(req)))
  /** What this person can open; a personal space only when it is their own. */
  // A parent project read through a child project is listed as well (`inherited`): to browse and search, read-only.
  const reach = async user => (await policy.accessible(user, { inherited: true })).filter(r => r.project.client !== PERSONAL_CLIENT || r.sources.some(s => s.type === 'direct'))
  /**
   * What this person can open, with their personal space made first if they still have none: someone who signed in on
   * the web before the space was made there, and never installed the Skill, gets it the next time the panel asks.
   */
  const reachWithSpace = async user => {
    const found = await reach(user)
    if (found.some(r => r.project.client === PERSONAL_CLIENT) || !identityRoutes?.ensurePersonalSpace) return found
    return (await identityRoutes.ensurePersonalSpace(user)) ? reach(user) : found
  }
  /** The project list as the panel shows it (/me hands it out), and a short version of it the open page can compare. */
  const projectList = rows => rows.map(r => ({ id: r.project.id, name: r.project.name, role: r.role, personal: r.project.client === PERSONAL_CLIENT, ...placementFields(r) }))
  const membershipOf = list => createHash('sha256').update(JSON.stringify(list)).digest('hex').slice(0, 12)
  // The last version worked out for each person: a lookup that fails once keeps it, so the stamp does not flip and
  // every open page does not reload for nothing.
  const lastMembership = new Map()
  const membershipNow = async user => {
    try {
      const version = membershipOf(projectList(await reach(user)))
      lastMembership.set(user.id, version)
      return version
    } catch (error) {
      noteOnce('membership version', error)
      return lastMembership.get(user.id) ?? ''
    }
  }
  /** This person's own space: where what they upload from the panel is kept. */
  const ownSpace = async user => {
    const found = (await reachWithSpace(user)).find(r => r.project.client === PERSONAL_CLIENT)
    if (!found) throw appError('FILE_PERSONAL_SPACE_MISSING', 404)
    return scopeFor(found.project, principalOf(user, found.role))
  }
  const scopeOf = async (user, projectId) => {
    const found = (await reach(user)).find(r => r.project.id === String(projectId ?? ''))
    if (!found) throw appError('PANEL_PROJECT_NOT_FOUND', 404)
    return scopeFor(found.project, principalOf(user, found.role, Boolean(found.inherited)))
  }
  // A page from before files went to object storage, never reloaded, is told to reload, not to update a Skill.
  const send = async (req, res, file, cache = false, disposition = 'attachment') => {
    await sendStoredFile(req, res, file, { 'Cache-Control': cache ? 'private, max-age=604800' : 'no-store', 'Content-Type': file.mime, 'Content-Length': String(file.size), 'Content-Disposition': `${disposition}; filename*=UTF-8''${encodeURIComponent(file.name)}`, 'X-Content-Type-Options': 'nosniff' }, { upgrade: UPGRADE_TEXT.panelDownload })
  }

  /**
   * A link that opens the panel as this person, once. With a configured public address (`panelAppUrl`, from
   * deployment settings, never from the request) that is the short /app; without one the long address under the
   * module's namespace.
   */
  const link = async (req, userId, ttlMs, { relative = false, proven = false, sourceTokenId = null } = {}) => {
    const ticket = secret()
    await store.put(hash(ticket), proven ? PROVEN_TICKET : 'ticket', userId, ttlMs, sourceTokenId)
    const confirm = proven ? req.confirmPanelTicket : () => identity.tokenActive(userId, sourceTokenId)
    if (confirm) await confirmIssued(confirm, () => store.drop(hash(ticket)))
    const short = panelAppUrl?.()
    return `${short || `${publicBase(req, { relative })}/kb-projects/${PANEL_KEY}/skill-api/app`}#t=${ticket}`
  }
  const personalToken = async req => {
    const found = await identity.findToken(bearer(req.headers.authorization))
    if (!found?.tokenId) throw appError('TOKEN_INVALID', 401)
    if (found.user.disabled) throw appError('ACCOUNT_DISABLED', 403)
    return found
  }
  // The Skill asks for a link with the personal token it already holds.
  app.post(`${base}/ticket`, route(async req => {
    const found = await personalToken(req)
    return { url: await link(req, found.user.id, TICKET_TTL_MS, { sourceTokenId: found.tokenId }), expiresIn: TICKET_TTL_MS / 1000 }
  }))
  // The page itself holds nothing: it is the same for everyone and useless without a ticket or a session.
  // The avatar pictures: public, the same for everyone, and cached, since they never change under one name.
  // Uploaded pictures are named after their content, so each address only ever shows one picture: cached for good.
  app.get(`${base}/avatars/u/:id`, async (req, res) => {
    try {
      const picture = agents && await agents.picture(String(req.params.id ?? ''))
      if (!picture) return res.status(404).end()
      res.set({ 'Content-Type': picture.mime, 'Cache-Control': 'public, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'" }).send(picture.image)
    } catch { res.status(404).end() }
  })
  app.get(`${base}/avatars/:name`, async (req, res) => {
    const name = /^([a-z]+)\.svg$/.exec(String(req.params.name ?? ''))?.[1]
    if (!name || !AVATARS.includes(name)) return res.status(404).end()
    try {
      const image = await readFile(join(dirname(fileURLToPath(import.meta.url)), 'skill-assets', 'avatars', `${name}.svg`))
      res.set({ 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=604800, immutable', 'X-Content-Type-Options': 'nosniff' }).send(image)
    } catch { res.status(404).end() }
  })
  app.get(`${base}/reactions/:name`, async (req, res) => {
    const [, name] = /^([a-z0-9]+)\.webp$/.exec(String(req.params.name ?? '')) || []
    if (!name || !REACTION_ART.includes(name)) return res.status(404).end()
    try {
      const image = await readFile(reactionArtFile(name))
      res.set({ 'Content-Type': 'image/webp', 'Cache-Control': 'public, max-age=604800, immutable', 'X-Content-Type-Options': 'nosniff' }).send(image)
    } catch { res.status(404).end() }
  })
  app.get(`${base}/app`, sendPanel)
  app.post(`${base}/session`, route(async req => {
    const ticket = typeof req.body?.ticket === 'string' ? req.body.ticket.trim() : ''
    const taken = ticket ? await store.take(hash(ticket)) : null
    const user = taken && (taken.proven || await sourceActive(taken)) ? await identity.getUser(taken.userId) : null
    if (!user || user.disabled) throw appError('PANEL_LINK_USED', 401)
    const token = SESSION_PREFIX + secret()
    await store.put(hash(token), taken.proven ? PROVEN_SESSION : 'session', user.id, SESSION_TTL_MS, taken.sourceTokenId)
    await confirmIssued(async () =>
      await store.find(hash(ticket), taken.proven ? PROVEN_TICKET : 'ticket') === user.id && (taken.proven || await sourceActive(taken)),
    () => store.drop(hash(token)))
    return { token, expiresIn: SESSION_TTL_MS / 1000, user: { name: user.name } }
  }))
  if (diagnostics) app.post(`${base}/api/report`, route(async req => {
    const body = req.body || {}
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !['note', 'client', 'to'].includes(key))) throw appError('REQUEST_FIELDS_UNSUPPORTED')
    return diagnostics.submit(await viewer(req), { ...body, source: 'panel' })
  }))
  // Conflicts between what people wrote into a project, for whoever is a side of one or owns the project (事实冲突设计 7.8).
  // The person comes without a project in hand: each conflict says which project it belongs to.
  app.get(`${base}/api/conflicts`, route(async req => {
    if (!conflicts?.available) return { available: false, conflicts: [] }
    return conflicts.person.list(principalOf(await viewer(req)), { status: req.query.status === 'all' ? 'all' : 'open' })
  }))
  // With the conflicts off there is no conflict to find: the same refusal as for one that does not exist.
  app.get(`${base}/api/conflicts/:id`, route(async req => {
    if (!conflicts?.available) throw appError('FACT_CONFLICT_NOT_FOUND', 404)
    return conflicts.person.get(principalOf(await viewer(req)), req.params.id)
  }))
  app.post(`${base}/api/conflicts/:id/answer`, route(async req => {
    if (!conflicts?.available) throw appError('FACT_CONFLICT_NOT_FOUND', 404)
    const body = req.body || {}
    if (typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !['pick', 'note', 'statement'].includes(key))) throw appError('REQUEST_FIELDS_UNSUPPORTED')
    const me = principalOf(await viewer(req))
    return conflicts.person.answer(me, req.params.id, via(req) === 'agent' ? { ...body, fromAgent: conflictAgent(req.get('X-Dazi-Agent')) } : body)
  }))
  // Signing out of the panel signs this browser out: the tab's own session and the sign-in cookie both end.
  app.post(`${base}/api/logout`, route(async (req, res) => {
    const token = bearer(req.headers.authorization)
    if (token) await store.drop(hash(token))
    if (webSessions?.present(req) && !webSessions.crossSite(req)) await webSessions.end(req, res)
    return { ok: true }
  }))

  // A failing lookup is written down, but one kind of failure at most once every ten minutes.
  const quietSince = new Map()
  const noteOnce = (what, error) => {
    const key = `${what}:${error?.code || String(error?.message ?? error).slice(0, 80)}`, at = Date.now()
    if (at - (quietSince.get(key) ?? -Infinity) < 10 * 60_000) return
    quietSince.set(key, at)
    log(`panel: ${what} failed: ${error?.message ?? error}`)
  }
  /** Whether this person has signed an AI assistant in: a personal token not revoked. null when it cannot be told. */
  const hasAssistant = async user => {
    if (!identity.listTokens) return null
    try { return Boolean((await identity.listTokens(user.id))?.length) } catch (error) { noteOnce('personal token lookup', error); return null }
  }
  // A job or a message handed to one's own agent waits for that agent forever if none was ever installed: refused here,
  // so an older page that does not check is stopped too. Handing work to a colleague is not affected.
  const refuseWithoutAssistant = async user => { if (await hasAssistant(user) === false) throw appError('PANEL_NO_ASSISTANT', 409) }
  // What people type for "my own agent" (matched, never shown): the same in either language.
  const SELF_WORDS = ['自己', '我', '我自己', 'me', 'self']
  const toOwnAgent = (user, body) => {
    const to = Array.isArray(body?.to) ? body.to : [body?.to]
    if (to.length !== 1 || body?.departments?.length) return false
    const name = String(to[0] ?? '').trim()
    return SELF_WORDS.includes(name.toLowerCase()) || name === user.id || (Boolean(body?.agent) && name === user.name)
  }

  app.get(`${base}/api/me`, route(async req => {
    const user = await viewer(req)
    const agent = agents ? await agents.mine(user, { locale: localeOf(req) }) : null
    // The first-run guide is for people who have never signed an AI assistant in. Whoever holds a personal token has:
    // the "seen in the last 30 days" note alone would miss them, because only newer Skills send it, and the guide
    // hides the conversation list while it is up.
    const installed = Boolean(await hasAssistant(user))
    const onboarding = installed ? false : agents ? await agents.onboarding?.(user) ?? !(agent?.clients || []).length : true
    // The login name the person signs in with, shown on the settings page (none for someone without a local account).
    const login = accountOf ? (await accountOf(user.id).catch(() => null))?.login ?? null : null
    // `locale`: the person's language setting (auto, zh-CN or en). A page sent before it knew who was looking (a session
    // of the tab's own) turns to that language when it is one of the two.
    return { user: { id: user.id, name: user.name, isAdmin: Boolean(user.isAdmin), ...(login ? { login } : {}) },  ...(agentPrefs ? { agentPrefs: await agentPrefs.get(principalOf(user)) } : {}), ...(agent ? { agent, onboarding } : {}), ...((rows) => ({ projects: rows.map(r => ({ id: r.project.id, name: personalSpaceLabel(r.project, localeOf(req), user.name), role: r.role, personal: r.project.client === PERSONAL_CLIENT, ...placementFields(r) })), membership: membershipOf(projectList(rows)) }))(await reachWithSpace(user)), locale: userSetting(user) }
  }))
  // The language setting from the panel's settings (docs/i18n.md): kept with the account, and in this browser's
  // dazi_lang cookie so the next page it opens is in that language from the start.
  app.get(`${base}/api/preferences`, route(async req => languageAnswer(req, userSetting(await viewer(req)), { cookie: cookieLocale(req) })))
  app.put(`${base}/api/preferences`, route(async (req, res) => {
    // Who it is first, so that a mistake is said in their own language.
    const user = await viewer(req)
    const body = req.body || {}
    if (typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => key !== 'locale')) throw appError('REQUEST_FIELDS_UNSUPPORTED')
    if (!LOCALE_SETTINGS.includes(body.locale)) throw appError('LOCALE_INVALID')
    if (typeof identity.setLocale !== 'function') throw appError('SERVER_ERROR', 503)
    await identity.setLocale(user.id, body.locale === 'auto' ? null : body.locale)
    sendLangCookie(req, res, body.locale)
    return languageAnswer(req, body.locale, { cookie: body.locale === 'auto' ? null : body.locale })
  }))
  // Project, member and invitation settings use the identity module's existing authorization functions.
  // There is no token setting here (see below).
  // A panel session supplies only the already verified user, so it cannot act as another account.
  if (identityRoutes) {
    async function withCardAvatars(people) {
      if (!people.length) return []
      const cards = await agents?.cards(people).catch(() => new Map())
      return people.map(person => {
        const card = cards?.get(person.id)
        return { ...person, avatar: card?.custom ? card.avatar : null }
      })
    }
    app.get(`${base}/api/settings/projects`, route(async req => ({
      projects: (await identityRoutes.projects(await viewer(req))).map(project => ({
        ...project,
        personal: Boolean(project.personal || project.personalSpace),
      })),
    })))
    app.post(`${base}/api/settings/projects`, route(async (req, res) => { const result = await identityRoutes.createProject(await viewer(req), req.body); res.status(201); return result }))
    app.get(`${base}/api/settings/projects/:id/members`, route(async req => {
      const result = await identityRoutes.projectMembers(await viewer(req), req.params.id)
      const people = await withCardAvatars(result.members.map(member =>
        member.user ?? { id: member.userId, name: member.name || member.userId }))
      return { ...result, members: result.members.map((member, i) => ({ ...member, user: people[i] })) }
    }))
    app.put(`${base}/api/settings/projects/:id/members/:userId`, route(async req => identityRoutes.setMember(await viewer(req), req.params.id, req.params.userId, req.body)))
    app.delete(`${base}/api/settings/projects/:id/members/:userId`, route(async req => identityRoutes.removeMember(await viewer(req), req.params.id, req.params.userId)))
    app.post(`${base}/api/settings/projects/:id/invites`, route(async req => identityRoutes.createInvite(await viewer(req), req, req.params.id, req.body)))
    app.delete(`${base}/api/settings/projects/:id/invites/:inviteId`, route(async req => identityRoutes.revokeInvite(await viewer(req), req.params.id, req.params.inviteId)))
    app.get(`${base}/api/settings/users`, route(async req => {
      const { users } = await identityRoutes.users(await viewer(req), String(req.query.q ?? '').trim())
      return { users: await withCardAvatars(users) }
    }))
    // No token routes here: a panel session (30 days, redeemable from a notification link) must not mint a personal
    // token that never expires. Tokens stay behind the unified-login check in identity-routes and the device login.
  }
  // 项目上下级 on the settings page: where a project is filed, filing it under a parent, ending that, and the requests in
  // between. Who may do what is decided in project-parents.mjs, the same as for the Skill; the session only says who asks.
  if (parents) {
    const settings = `${base}/api/settings`
    const only = (body, fields) => { if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !fields.includes(key))) throw appError('REQUEST_FIELDS_UNSUPPORTED'); return body }
    app.get(`${settings}/project-parents/requests`, route(async req => parents.requests(await viewer(req), { status: 'pending', impact: true })))
    app.post(`${settings}/project-parents/requests/:id/approve`, route(async req => { only(req.body || {}, []); return parents.approve(await viewer(req), req.params.id) }))
    app.post(`${settings}/project-parents/requests/:id/reject`, route(async req => parents.reject(await viewer(req), req.params.id, only(req.body || {}, ['reason']).reason)))
    app.post(`${settings}/project-parents/requests/:id/cancel`, route(async req => { only(req.body || {}, []); return parents.cancel(await viewer(req), req.params.id) }))
    app.get(`${settings}/projects/:id/parent`, route(async req => parents.status(await viewer(req), req.params.id, { impact: true })))
    app.get(`${settings}/projects/:id/parent/candidates`, route(async req => parents.candidates(await viewer(req), req.params.id)))
    app.post(`${settings}/projects/:id/parent/preview`, route(async req => parents.preview(await viewer(req), req.params.id, only(req.body || {}, ['parent']).parent)))
    app.post(`${settings}/projects/:id/parent`, route(async req => { const { parent, reason } = only(req.body || {}, ['parent', 'reason']); return parents.link(await viewer(req), req.params.id, parent, reason) }))
    app.post(`${settings}/projects/:id/parent/clear`, route(async req => { only(req.body || {}, []); return parents.unlink(await viewer(req), req.params.id) }))
  }
  // My agent as colleagues see it: its name, its face, a line about what to come to it for.
  app.put(`${base}/api/agent`, route(async req => {
    if (!agents) throw appError('AGENT_CARDS_UNAVAILABLE', 503)
    const user = await viewer(req)
    return { agent: await agents.save(user, { name: req.body?.name, avatar: req.body?.avatar, bio: req.body?.bio }, { locale: localeOf(req) }) }
  }))
  // A picture of one's own for the agent: kept now, used once the card is saved with the name it answers.
  app.post(`${base}/api/agent/avatar`, route(async req => {
    if (!agents) throw appError('AGENT_CARDS_UNAVAILABLE', 503)
    return agents.upload(await viewer(req), req.body?.image)
  }))
  // Everyone's agent, by department.
  app.get(`${base}/api/directory`, route(async req => {
    await viewer(req)
    if (!agents) throw appError('AGENT_DIRECTORY_UNAVAILABLE', 503)
    const result = await agents.directory({ locale: localeOf(req) })
    if (!duty) return result
    const entries = [...(result.ungrouped || []), ...(result.departments || []).flatMap(d => d.members || [])]
    const states = await duty.onDutyFor(entries.map(p => p.id))
    const add = p => states.has(p.id) ? { ...p, onDuty: states.get(p.id) } : p
    return { ...result, ungrouped: (result.ungrouped || []).map(add), departments: (result.departments || []).map(d => ({ ...d, members: d.members.map(add) })) }
  }))

  // Messages: the same service the Skill talks to, so a message read or answered here is read or answered everywhere.
  app.get(`${base}/api/messages`, route(async req => {
    const me = principalOf(await viewer(req))
    const [inbox, sent] = await Promise.all([messages.inbox(me, { limit: 100, includeGroups:false }), messages.sent(me, { limit: 100 })])
    // The faces and their names, in the language of this request (the stored faces themselves never change).
    const faces = emojiDesign(localeOf(req))
    if (!agents) return { inbox, sent, ...faces }
    // The agent of everyone these messages are with, so each conversation shows a name and a face.
    const people = new Map([...inbox, ...sent].flatMap(m => [[m.fromId, m.from], [m.toId, m.to]]).filter(([id]) => id && id !== me.id))
    const cards = await agents.cards([...people].filter(([id]) => !/^(?:app|bot):/.test(id)).map(([id, name]) => ({ id, name })), { locale: localeOf(req) }).catch(() => new Map())
    const dutyStates = duty ? await duty.onDutyFor([...people].map(([id]) => id)) : new Map()
    return { inbox, sent, ...faces, agents: Object.fromEntries([...cards].map(([id, card]) => [id, { name: card.name, avatar: card.avatar, bio: card.bio, clients: card.clients, ...(typeof card.named === 'boolean' ? { named: card.named } : {}), ...(dutyStates.has(id) ? { onDuty: dutyStates.get(id) } : {}) }])) }
  }, true))
  // A reply, a new message, or one job for several people or whole departments; a task or only a message. What is
  // attached goes out from the project it lives in, with the rights this person has there; uploaded files from their
  // own space, where they were kept.
  const carried = async (user, body) => {
    const scopes = new Map()
    const attach = Array.isArray(body?.attach) ? body.attach.filter(uri => typeof uri === 'string' && uri.trim()).map(uri => uri.trim()) : []
    for (const uri of attach) {
      const home = locate ? await locate(uri) : null
      if (!home) throw appError('PANEL_ATTACHMENT_OUT_OF_REACH', 404)
      scopes.set(uri, await scopeOf(user, home.id))
    }
    return { attach, files: Array.isArray(body?.files) ? body.files : [], scopeOf: uri => scopes.get(uri) }
  }
  app.post(`${base}/api/messages`, route(async req => {
    const user = await viewer(req), me = principalOf(user)
    if (toOwnAgent(user, req.body)) await refuseWithoutAssistant(user)
    const { attach, files, scopeOf: from } = await carried(user, req.body)
    return messages.send(files.length ? await ownSpace(user) : { principal: me }, {
      fromAgent: req.body?.fromAgent || req.get('X-Dazi-Agent'),
      to: req.body?.to, body: req.body?.body, card: req.body?.card, agent: req.body?.agent, kind: req.body?.kind, departments: req.body?.departments, shared:req.body?.shared, requestId:req.body?.requestId, replyToId:req.body?.replyToId,
      ...(attach.length ? { attach } : {}), ...(files.length ? { files } : {}),
    }, { scopeOf: from, via: via(req), fromAgent: req.get('X-Dazi-Agent') })
  }))
  // A local file for a message, dropped on or picked in the panel: kept as it is in the sender's own space and named
  // in the message by the id this answers. The person is known before a byte of it is taken in.
  const receive = multer({ storage: multer.diskStorage({ destination: uploadDir, filename: (_req, _file, done) => done(null, randomUUID()) }), limits: { fileSize: MESSAGE_FILE_MAX, files: 1, fields: 2, fieldSize: 4096 } }).single('file')
  app.post(`${base}/api/messages/files`, async (req, res) => {
    res.set({ 'Cache-Control': 'no-store', Vary: 'Authorization' })
    try {
      const space = await ownSpace(await viewer(req))
      await new Promise((resolve, reject) => receive(req, res, error => !error ? resolve()
        : reject(error.code === 'LIMIT_FILE_SIZE' ? appError('FILE_ATTACHMENT_TOO_LARGE', 413, { max: MESSAGE_FILE_MAX / (1024 * 1024) }) : appError('UPLOAD_INTERRUPTED', 400))))
      try {
        if (!req.file) throw appError('UPLOAD_FILE_MISSING', 400)
        let meta
        try { meta = JSON.parse(String(req.body?.meta ?? '{}')) } catch { throw appError('UPLOAD_META_INVALID', 400) }
        // The name as the person's machine gave it (multipart names arrive mangled), less anything that reads as a path.
        const name = String(meta?.fileName ?? '').normalize('NFC').replace(/[\\/\u0000-\u001f]+/g, ' ').trim().slice(0, 200)
        const file = await context.keepFile(space, { name, path: req.file.path, size: req.file.size })
        if (groups) await groups.remember(space.principal.id,file.fileId)
        res.json(file)
      } finally { if (req.file?.path) await rm(req.file.path, { force: true }).catch(() => {}) }
    } catch (error) { fail(res, error) }
  })
  const uploadOwner = (user, space) => ({ ownerKind: 'user', ownerId: user.id, projectId: space.project.id })
  app.get(`${base}/api/messages/files/limits`, route(async req => {
    await viewer(req)
    return fileLimits({ fileStore, objectStore })
  }))
  const cleanName = value => String(value ?? '').normalize('NFC').replace(/[\\/\u0000-\u001f]+/g, ' ').trim().slice(0, 200)
  // Starting a large file: the answer says how it goes up. With object storage the page sends each part to the address
  // given for it (`transport: 'direct'`, finished with direct-uploads/complete below); otherwise to this server, in
  // chunks onto its disk (`transport: 'relay'`, the uploads/:uploadId routes that follow).
  app.post(`${base}/api/messages/files/uploads`, route(async req => {
    const user = await viewer(req), space = await ownSpace(user), body = req.body || {}, name = cleanName(body.fileName)
    if (!name) throw appError('UPLOAD_FILE_MISSING', 400)
    return startLargeUpload({ fileStore, objectStore, owner: uploadOwner(user, space), name, size: body.size })
  }))
  const requireFileStore = () => { if (!fileStore) throw appError('FILE_LARGE_UNAVAILABLE', 503, { max: MESSAGE_FILE_MAX / (1024 * 1024) }) }
  app.get(`${base}/api/messages/files/uploads/:uploadId`, route(async req => { requireFileStore(); const user = await viewer(req), space = await ownSpace(user); return fileStore.status(req.params.uploadId, uploadOwner(user, space)) }))
  app.post(`${base}/api/messages/files/uploads/:uploadId/chunks`, async (req, res) => { res.set({ 'Cache-Control': 'no-store', Vary: 'Authorization' }); try { requireFileStore(); const user = await viewer(req), space = await ownSpace(user), result = await fileStore.chunk(req.params.uploadId, uploadOwner(user, space), Number(req.query.offset), req, Number(req.headers['content-length'])); res.json(result) } catch (error) { fail(res, error) } })
  app.post(`${base}/api/messages/files/uploads/:uploadId/complete`, route(async req => { requireFileStore(); const user = await viewer(req), space = await ownSpace(user); const file = await fileStore.complete(req.params.uploadId, uploadOwner(user, space), info => context.keepStoredFile(space, info), { sha256: (req.body || {}).sha256 }); if (groups) await groups.remember(user.id, file.fileId); return file }))
  app.post(`${base}/api/messages/files/uploads/:uploadId/abort`, route(async req => { requireFileStore(); const user = await viewer(req), space = await ownSpace(user); return fileStore.abort(req.params.uploadId, uploadOwner(user, space)) }))
  // A large file going from the page straight to object storage: here only more signed addresses, and at the end the
  // record of where the file is. The bytes never pass through Dazi. An upload through the disk begun before object
  // storage was switched on still finishes on the routes above.
  const requireObjectStore = () => { if (!objectStore) throw appError('STORAGE_NOT_CONFIGURED', 503) }
  // The page only ever sends files for messages: a ticket for anything else gets no more parts here.
  app.post(`${base}/api/messages/files/direct-uploads/parts`, route(async req => { requireObjectStore(); const user = await viewer(req), space = await ownSpace(user); return objectStore.signParts(req.body?.ticket, uploadOwner(user, space), req.body?.parts, 'message') }))
  app.post(`${base}/api/messages/files/direct-uploads/complete`, route(async req => {
    requireObjectStore()
    const user = await viewer(req), space = await ownSpace(user)
    const file = await context.keepObjectFile(space, await objectStore.finishUpload(req.body?.ticket, uploadOwner(user, space), 'message'))
    if (groups) await groups.remember(user.id, file.fileId)
    return file
  }))
  app.post(`${base}/api/messages/files/direct-uploads/abort`, route(async req => { requireObjectStore(); const user = await viewer(req), space = await ownSpace(user); return objectStore.abortUpload(req.body?.ticket, uploadOwner(user, space)) }))
  // Colleagues by name, to pick who a message is for.
  app.get(`${base}/api/people`, route(async req => {
    const user = await viewer(req), q = String(req.query.q ?? '').trim().slice(0, 40)
    if (!q) return { people: [] }
    const people = (await identity.listUsers({ q })).filter(u => !u.disabled && u.id !== user.id).slice(0, 10)
    const states = duty ? await duty.onDutyFor(people.map(u => u.id)) : new Map()
    return { people: people.map(u => ({ id: u.id, name: u.name, ...(states.has(u.id) ? { onDuty: states.get(u.id) } : {}) })) }
  }))
  // Jobs this person handed to several people, each with where everyone stands.
  app.get(`${base}/api/tasks`, route(async req => ({ tasks: await messages.tasks(principalOf(await viewer(req)), { limit: 30 }) }), true))
  // The open page waits here until something changes in its person's messages (or ~25 s pass, within every proxy's
  // timeout), so a new message, a read receipt or a reply shows up within seconds without hammering the server.
  app.get(`${base}/api/changes`, route(async (req, res) => {
    // The stamp is handed back as it was given. It was once cut to 200 characters here: with a hundred messages it
    // grew past that, never matched again, and the page reloaded everything twice a second (11-18).
    const given = String(req.query.since ?? ''), since = given.length <= 2000 ? given : ''
    const user = await viewer(req), principal = principalOf(user)
    // Being added to a project, taken out of one or given another role changes the list the page shows: worked out
    // once per wait (it reads several tables), so an open page, the desktop client's and the phone's catch up within
    // one wait without a reload. The phone already reloads its project list whenever `changed` is true.
    const membership = await membershipNow(user)
    let gone = false
    res.on('close', () => { gone = true })
    const until = Date.now() + changesWaitMs
    for (;;) {
      let stamp = await messages.stamp(principal)
      if (decisions) { try { stamp += '.' + await decisions.stamp(principal) } catch {} }
      if (strongPokes) { try { stamp += '.' + await strongPokes.stamp(principal) } catch {} }
      if (membership) stamp += '.m' + membership
      if (stamp !== since || gone || Date.now() + changesStepMs > until) return { stamp, changed: stamp !== since, membership, panel: await panelNews() }
      await new Promise(resolve => setTimeout(resolve, changesStepMs))
    }
  }))
  // Hands a message to one of this person's own agents: it brings the message up, as theirs to act on, next time.
  app.post(`${base}/api/messages/forward/preview`, route(async req => {
    if (!messageForward) throw appError('FORWARD_UNAVAILABLE', 503)
    const user = await viewer(req), b = req.body || {}
    return messageForward.preview(principalOf(user), {
      sourceType: b.sourceType,
      messageId: b.messageId,
      groupId: b.groupId,
      targetType: b.targetType,
      to: b.to,
      recipientId: b.recipientId,
      targetGroupId: b.targetGroupId,
    })
  }))
  app.post(`${base}/api/messages/forward`, route(async req => {
    if (!messageForward) throw appError('FORWARD_UNAVAILABLE', 503)
    const user = await viewer(req), b = req.body || {}
    return messageForward.forward(principalOf(user), {
      sourceType: b.sourceType,
      messageId: b.messageId,
      groupId: b.groupId,
      targetType: b.targetType,
      to: b.to,
      recipientId: b.recipientId,
      targetGroupId: b.targetGroupId,
      note: b.note,
      skipUnavailable: b.skipUnavailable === true,
      ...(Array.isArray(b.skipKeys) ? { skipKeys: b.skipKeys } : {}),
      requestId: b.requestId,
      fromAgent: req.get('X-Dazi-Agent'),
    }, { via: via(req) })
  }))
  if (groups) app.post(`${base}/api/groups/:gid/messages/:mid/handoff`, route(async req => {
    const user = await inPerson(req, 'auth.inPerson.handoff')
    return groups.handoff(principalOf(user), req.params.gid, req.params.mid, req.body || {})
  }))
  app.post(`${base}/api/messages/:id/handoff`, route(async req => {
    const user = await viewer(req)
    return messages.handoff(principalOf(user), req.params.id, req.body?.agent, { desktop: req.body?.desktop, prompt: req.body?.prompt, ready: () => refuseWithoutAssistant(user) })
  }))
  // Only opening from a personal sign-in records a human read receipt.
  app.get(`${base}/api/message-reviews`, route(async req =>
    messages.pendingReviews(principalOf(await viewer(req)), String(req.query.peer || ''))))
  for (const action of ['endorse', 'review-ask']) {
    const participant = async req => principalOf(action === 'endorse' ? await inPerson(req, 'auth.inPerson.nudge') : await viewer(req))
    app.post(`${base}/api/messages/:id/${action}`, route(async req =>
      messages.participation(await participant(req), req.params.id, action, req.body?.on)))
    if (groups) app.post(`${base}/api/groups/:gid/messages/:mid/${action}`, route(async req =>
      groups.participation(await participant(req), req.params.gid, req.params.mid, action, req.body?.on)))
  }
  app.post(`${base}/api/messages/:id/read`, route(async req => messages.open(principalOf(await viewer(req)), req.params.id, via(req))))
  app.post(`${base}/api/messages/:id/close`, route(async req => messages.close(principalOf(await viewer(req)), req.params.id)))
  app.post(`${base}/api/messages/:id/outcome-seen`, route(async req => messages.seen(principalOf(await viewer(req)), req.params.id)))
  // The light touches a group has, between two people: a face on a message, a pat. Neither reminds anyone.
  app.post(`${base}/api/messages/pat`, route(async req => messages.pat(principalOf(await viewer(req)), { to: req.body?.to }, via(req))))
  // 强力拍一拍（催他干活）：仅开放给面板本人触发，不暴露给 AI Skill CLI。
  if (strongPokes) {
    app.get(`${base}/api/strong-pokes`, route(async req => strongPokes.list(principalOf(await viewer(req)), { includeNormal: req.query.normal === '1' })))
    app.post(`${base}/api/strong-pokes`, route(async req => strongPokes.trigger(principalOf(await inPerson(req, 'auth.inPerson.nudge')), req.body || {}, { via: 'human' })))
    app.post(`${base}/api/strong-pokes/:id/status`, route(async req => strongPokes.reportStatus(principalOf(await viewer(req)), req.params.id, req.body || {})))
    app.post(`${base}/api/strong-pokes/:id/respond`, route(async req => strongPokes.respond(principalOf(await inPerson(req, 'auth.inPerson.nudge')), req.params.id, req.body || {}, { via: 'human' })))
  }
  // A press of a callback button on an app's card (a one-to-one message or a group's): the person, here, only.
  // Only the person presses: a session a personal token opened (an agent holds that token) is sent to sign in.
  // An app that does not answer is not a fault of this server: told as "not now" (503), and kept out of the error log.
  app.post(`${base}/api/messages/:id/card-action`, route(async req => {
    try {
      return await messages.cardAction(principalOf(await inPerson(req)), req.params.id, { element: req.body?.element, button: req.body?.button, form: req.body?.form, text: req.body?.text }, 'human')
    } catch (error) {
      if (error?.code === 'APP_CALLBACK_FAILED') throw appError('APP_CALLBACK_FAILED', 503)
      throw error
    }
  }))
  // A picture on an app's or a bot's card: for whoever may see the message that carries it.
  app.get(`${base}/api/messages/:id/card-images/:fileId`, async (req, res) => {
    try {
      const senderId = await messages.cardImage(principalOf(await viewer(req)), req.params.id, String(req.params.fileId))
      const picture = appCallbacks ? await appCallbacks.image(req.params.fileId, senderId) : null
      if (!picture) return res.sendStatus(404)
      res.set({ 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'", 'Content-Type': picture.mime })
      res.send(picture.image)
    } catch (error) {
      res.sendStatus([401, 403, 404].includes(error?.statusCode) ? error.statusCode : 500)
    }
  })
  app.post(`${base}/api/messages/:id/react`, route(async req => messages.react(principalOf(await viewer(req)), req.params.id, { emoji: req.body?.emoji, on: req.body?.on }, via(req))))
  // How a message ended, with what was made for it: the same entries and uploaded files a message can carry.
  app.post(`${base}/api/messages/:id/outcome`, route(async req => {
    const user = await viewer(req), { attach, files, scopeOf: from } = await carried(user, req.body)
    return messages.report(principalOf(user), req.params.id, { outcome: req.body?.outcome, note: req.body?.note, ...(attach.length ? { attach } : {}), ...(files.length ? { files } : {}) },
      { ...(files.length ? { scope: await ownSpace(user) } : {}), scopeOf: from, via: via(req), fromAgent: req.get('X-Dazi-Agent') })
  }))
  app.post(`${base}/api/messages/:id/delete`, route(async req => messages.remove(principalOf(await viewer(req)), req.params.id, { mode: ['recall', 'delete'].includes(req.body?.mode) ? req.body.mode : undefined })))
  // The text of an entry attached to a message, for the two people the message is between.
  app.get(`${base}/api/messages/:id/attachment`, route(async req => {
    const user = await viewer(req), message = await messages.open(principalOf(user), req.params.id, via(req)), uri = String(req.query.uri ?? '')
    if (![...(message.attachments ?? []), ...(message.outcomeAttachments ?? [])].some(a => a.uri === uri)) throw appError('PANEL_ATTACHMENT_NOT_FOUND', 404)
    // Read from the project it lives in when this person is in it, otherwise from their own space (the share lets them).
    const spaces = await reach(user), home = locate ? await locate(uri) : null
    const from = spaces.find(r => r.project.id === home?.id) ?? spaces.find(r => r.project.client === PERSONAL_CLIENT) ?? spaces[0]
    if (!from) throw appError('PANEL_NO_SPACE', 404)
    const read = await context.read(await scopeFor(from.project, principalOf(user, from.role)), { uri })
    return { uri, content: read.content }
  }))
  app.get(`${base}/api/messages/:id/files/:fileId`, async (req, res) => {
    try { await send(req, res, await messages.file(principalOf(await viewer(req)), req.params.id, req.params.fileId), true) } catch (error) { fail(res, error) }
  })
  // Opening an original in a browser tab: a tab cannot carry the panel's credential, so the page first gets a
  // short-lived address bound to this message and file. The file is shown sandboxed in an origin of its own, so a
  // page someone sent can run its charts but never reach the panel, its session or Dazi's API.
  const viewKey = (token, id, fileId) => hash(`${token}|${id}|${fileId}`)
  app.post(`${base}/api/messages/:id/files/:fileId/view`, route(async req => {
    const user = await viewer(req), { id, fileId } = req.params
    await messages.hasFile(principalOf(user), id, fileId)
    const token = secret()
    const meta = fileMeta ? await fileMeta(fileId) : null
    await store.put(viewKey(token, id, fileId), 'view', user.id, meta && meta.fileSize >= 20 * 1024 * 1024 ? 2 * 60 * 60_000 : VIEW_TTL_MS, req.panelSourceTokenId)
    return { url: `${publicBase(req)}/kb-projects/${PANEL_KEY}/skill-api/view/${encodeURIComponent(id)}/${encodeURIComponent(fileId)}?t=${token}` }
  }))
  app.get(`${base}/view/:id/:fileId`, async (req, res) => {
    try {
      const { id, fileId } = req.params, token = String(req.query.t ?? '')
      const record = token ? await store.lookup(viewKey(token, id, fileId), 'view') : null
      const user = record && (!record.sourceTokenId || await sourceActive(record)) ? await identity.getUser(record.userId) : null
      if (!user || user.disabled) throw appError('FILE_VIEW_LINK_EXPIRED', 401)
      adoptUserLocale(req, user)
      const file = await messages.file(principalOf(user), id, fileId)
      const inline = INLINE_TYPES[extname(file.name).toLowerCase()]
      res.set({
        'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': inline === 'application/pdf' ? "default-src 'none'; frame-ancestors 'self'" : 'sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms allow-modals allow-downloads',
        'Content-Type': inline ?? file.mime, 'Content-Length': String(file.size),
        'Content-Disposition': `${req.query.dl === '1' || !inline ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(file.name)}`,
      })
      await sendStoredFile(req, res, file)
    } catch (error) { fail(res, error) }
  })

  // My files: what this person filed anywhere, and everything in their own space. A project that cannot answer is
  // named instead of failing the whole list.
  app.get(`${base}/api/files`, route(async req => {
    const user = await viewer(req), spaces = (await reach(user)).filter(r => !r.inherited), files = [], failed = []
    let next = 0
    const one = async r => {
      const personal = r.project.client === PERSONAL_CLIENT
      try {
        const scope = await scopeFor(r.project, principalOf(user, r.role))
        const listed = await Promise.race([context.myNotes(scope), new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 25_000))])
        // A personal space is called the way this viewer reads (its stored name may be in the language it was made in).
        const name = personalSpaceLabel(r.project, localeOf(req), user.name)
        for (const entry of listed.entries) if (personal || entry.mine) files.push({ ...entry, project: { id: r.project.id, name, personal }, canWrite: r.role !== 'viewer' })
      } catch (error) {
        if (error?.message !== 'RESOURCE_NOT_FOUND') failed.push(personalSpaceLabel(r.project, localeOf(req), user.name))
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, spaces.length) }, async () => { while (next < spaces.length) await one(spaces[next++]) }))
    files.sort((a, b) => String(b.date).localeCompare(String(a.date)) || String(a.title).localeCompare(String(b.title)))
    return { files, failed }
  }))
  // Everything this person may open, as the folders it is kept in: one level at a time, each project from its own root.
  app.get(`${base}/api/tree`, route(async req => {
    const scope = await scopeOf(await viewer(req), req.query.project)
    const uri = req.query.uri ? String(req.query.uri) : undefined
    const root = topicDirsEnabled(scope.project) ? projectContextRoot(scope.project) : null
    const notes = root && root + '/沉淀'
    // In a space with topic folders, nothing under 沉淀 waits behind a folder of that name (people read it as "lessons
    // learned", not "everything this project keeps"): its topics, loose entries and the folders AI files into are
    // listed at the space's first level, in the same response. The client puts the AI folders last, under their own label.
    const [listed, prefetched] = await Promise.all([
      context.browse(scope, { uri }),
      root && (!uri || uri === root) ? context.browse(scope, { uri: notes }).catch(error => {
        if (error.message === 'RESOURCE_NOT_FOUND') return null
        throw error
      }) : null,
    ])
    const separate = listing => {
      const topics = new Set(topicEntries(listing.entries, notes))
      return { topics: [...topics], other: listing.entries.filter(e => !topics.has(e)) }
    }
    if (prefetched) {
      const { topics, other } = separate(prefetched)
      return { ...listed, entries: [...listed.entries.filter(e => e.uri !== notes), ...topics, ...other] }
    }
    return { uri: listed.uri, abstract: String(listed.abstract ?? ''), entries: listed.uri === notes ? separate(listed).other : listed.entries, ...(listed.empty ? { empty: true } : {}) }
  }))
  // What is typed into the knowledge base's search box, looked for across one whole space and what is shared into it:
  // the folders a person has opened on the page are a small part of what is kept. Posted, so the words stay out of
  // the access log.
  app.get(`${base}/api/messages/peer/:peerId`, route(async req => {
    const user = await viewer(req), me = principalOf(user)
    const peerId = String(req.params.peerId ?? '').trim().slice(0, 128)
    const limit = Math.min(50, Math.max(5, Math.floor(Number(req.query.limit)) || 20))
    const checkId = String(req.query.check ?? '').trim()
    const page = messages.peerMessages ? await messages.peerMessages(me, { peerId, limit, before: req.query.before }) : { messages: [], hasMore: false }
    const items = page.messages
    const checked = checkId && messages.visibleByIds ? ((await messages.visibleByIds(me, [checkId]))[0] ?? null) : undefined
    return { messages: items, hasMore: page.hasMore, ...(checkId ? { checked } : {}) }
  }))
  const kbSearchInflight = new Map()
  const handleGlobalSearch = route(async req => {
    const user = await viewer(req), me = principalOf(user)
    const rawQ = req.method === 'POST' ? req.body?.q : req.query?.q
    const rawScope = req.method === 'POST' ? req.body?.scope : req.query?.scope
    const isRetry = Boolean(req.method === 'POST' ? req.body?.retry : (req.query?.retry === '1' || req.query?.retry === 'true'))
    const q = String(rawQ ?? '').trim().slice(0, 100)
    const scope = ['all', 'contacts', 'conversations', 'messages', 'files'].includes(String(rawScope)) ? String(rawScope) : 'all'
    if (!q) return { contacts: [], contactsStatus: 'skipped', groups: [], conversations: [], messages: [], files: [], filesStatus: 'skipped', agents: {} }
    const needle = q.toLowerCase()
    const wantContacts = scope === 'all' || scope === 'contacts' || scope === 'conversations'
    const wantGroups = scope === 'all' || scope === 'conversations' || scope === 'messages'
    const wantConversations = scope === 'all' || scope === 'conversations'
    const wantMessages = scope === 'all' || scope === 'messages'
    const wantFiles = (scope === 'all' || scope === 'files') && [...q].length >= 2 && typeof context?.search === 'function'

    const contactTask = !wantContacts ? Promise.resolve({ contacts: [], allMatchedIds: [], byId: new Map(), status: 'skipped' }) : (async () => {
      let dirFailed = false, identityFailed = false
      const hasDirSource = Boolean(agents?.directory)
      const hasIdentitySource = Boolean(identity?.listUsers)
      const [dir, listed] = await Promise.all([
        hasDirSource ? agents.directory().catch(() => { dirFailed = true; return null }) : Promise.resolve(null),
        hasIdentitySource ? identity.listUsers({ q }).catch(() => { identityFailed = true; return null }) : Promise.resolve([]),
      ])
      const contactsStatus = (hasDirSource || hasIdentitySource) && (!hasDirSource || dirFailed) && (!hasIdentitySource || identityFailed)
        ? 'error'
        : (dirFailed || identityFailed) ? 'partial' : 'ok'
      const byId = new Map()
      if (dir) {
        for (const dept of dir.departments || []) {
          const deptName = dept.path || dept.name || ''
          for (const p of dept.members || []) {
            if (!p?.id) continue
            const existing = byId.get(p.id)
            if (existing) {
              if (deptName && !existing.departments.includes(deptName)) {
                existing.departments.push(deptName)
                existing.department = existing.departments.join(' · ')
              }
            } else {
              const departments = deptName ? [deptName] : []
              byId.set(p.id, { ...p, departments, department: deptName })
            }
          }
        }
        for (const p of dir.ungrouped || []) {
          if (!p?.id || byId.has(p.id)) continue
          byId.set(p.id, { ...p, departments: [], department: '' })
        }
      }
      const extraFromIdentity = []
      for (const u of listed || []) {
        if (!u?.id || u.disabled) continue
        if (byId.has(u.id)) {
          const existing = byId.get(u.id)
          if (u.name) existing.name = u.name
          if (u.enterprise) existing.enterprise = u.enterprise
        } else {
          const entry = { id: u.id, name: u.name, enterprise: u.enterprise ?? '', departments: [], department: '' }
          byId.set(u.id, entry)
          extraFromIdentity.push(entry)
        }
      }
      if (extraFromIdentity.length && agents?.cards) {
        const extraCards = await agents.cards(extraFromIdentity.map(u => ({ id: u.id, name: u.name }))).catch(() => new Map())
        for (const entry of extraFromIdentity) {
          const card = extraCards.get(entry.id)
          if (card) entry.agent = { name: card.name, avatar: card.avatar, bio: card.bio, clients: card.clients }
        }
      }
      const allMatched = [...byId.values()].filter(p => {
        const deptText = (p.departments?.length ? p.departments : [p.department]).filter(Boolean).join(' ')
        return `${p.id ?? ''} ${p.name ?? ''} ${p.enterprise ?? ''} ${deptText} ${p.agent?.name ?? ''} ${p.agent?.bio ?? ''}`.toLowerCase().includes(needle)
      }).sort((a, b) => {
        const rank = x => {
          const n = String(x.name ?? '').toLowerCase()
          if (n === needle) return 0
          if (n.startsWith(needle)) return 1
          if (n.includes(needle)) return 2
          return 3
        }
        return rank(a) - rank(b) || String(a.name ?? '').localeCompare(String(b.name ?? ''), 'zh-Hans-CN')
      })
      const allMatchedIds = allMatched.map(p => p.id)
      const matched = allMatched.slice(0, scope === 'contacts' ? 30 : 15)
      const dutyMap = duty ? await duty.onDutyFor(matched.map(p => p.id)) : new Map()
      return {
        contacts: matched.map(({ departments: _depts, enterprise: _ent, ...p }) => ({ ...p, ...(dutyMap.has(p.id) ? { onDuty: dutyMap.get(p.id) } : {}) })),
        allMatchedIds,
        byId,
        status: contactsStatus,
      }
    })()

    const groupTask = !wantGroups || !groups?.search
      ? Promise.resolve({ available: false, groups: [], messages: [] })
      : groups.search(me, {
        q,
        groupLimit: scope === 'conversations' ? 25 : 15,
        messageLimit: wantMessages ? (scope === 'messages' ? 40 : 25) : 1,
      })

    const dmTask = !wantMessages
      ? Promise.resolve([])
      : (messages.searchDirect ? messages.searchDirect(me, { q, limit: scope === 'messages' ? 40 : 25 }) : messages.search(me, { q, limit: scope === 'messages' ? 40 : 25 }))

    const normalizeKbHitUri = rawUri => {
      const cleaned = String(rawUri || '').replace(/\/+$/, '')
      if (!cleaned) return { uri: '', title: '', isDatedEntry: false, isSummary: false }
      const parts = cleaned.split('/')
      const decParts = parts.map(part => {
        try { return decodeURIComponent(part) } catch { return part }
      })
      const isSummary = (decParts.at(-1) || '').startsWith('.')
      const archiveIdx = decParts.indexOf('沉淀')
      const datedIdx = archiveIdx >= 0
        ? decParts.findIndex((dec, idx) => idx > archiveIdx && /^\d{4}-\d{2}-\d{2}_/.test(dec) && !/\.md$/i.test(dec))
        : -1
      const isDatedEntry = archiveIdx >= 0 && datedIdx > archiveIdx
      const entryUri = isDatedEntry ? parts.slice(0, datedIdx + 1).join('/') : cleaned
      const lastSeg = isDatedEntry ? decParts[datedIdx] : (decParts.at(-1) || '')
      const title = lastSeg.replace(/^\d{4}-\d{2}-\d{2}_/, '').replace(/\.md$/i, '') || entryUri
      return { uri: entryUri, title, isDatedEntry, isSummary }
    }

    const fileTask = !wantFiles ? Promise.resolve({ items: [], status: 'skipped' }) : (async () => {
      try {
        const allSpaces = (await reach(user))
          .filter(r => !r.inherited)
          .sort((a, b) => Number(b.project.client === PERSONAL_CLIENT) - Number(a.project.client === PERSONAL_CLIENT))
        if (!allSpaces.length) return { items: [], status: 'ok' }
        const expandAllSpaces = scope === 'files' || isRetry
        const targetSpaces = expandAllSpaces ? allSpaces : allSpaces.slice(0, 6)
        const cappedSpaces = targetSpaces.length < allSpaces.length
        const kbLimit = scope === 'files' ? 15 : 8
        const kbTimeoutMs = expandAllSpaces ? 5000 : 1200
        const deadline = Date.now() + kbTimeoutMs
        const TIMEOUT = Symbol('timeout')
        let succeededCount = 0, timedOutCount = 0, errorCount = 0, warnCount = 0
        const deduped = new Map()
        let nextIdx = 0
        const runSpace = async r => {
          const remaining = deadline - Date.now()
          if (remaining <= 0) { timedOutCount++; return }
          let timer
          try {
            const inflightKey = `${user.id}\n${r.project.id}\n${q}`
            let searchPromise = kbSearchInflight.get(inflightKey)
            if (!searchPromise) {
              searchPromise = Promise.resolve().then(async () => {
                const sc = await scopeFor(r.project, principalOf(user, r.role, Boolean(r.inherited)))
                return context.search(sc, { query: q, limit: 15, company: false, tools: false, attrs: false })
              })
              kbSearchInflight.set(inflightKey, searchPromise)
              searchPromise.finally(() => {
                if (kbSearchInflight.get(inflightKey) === searchPromise) kbSearchInflight.delete(inflightKey)
              }).catch(() => {})
            }
            const found = await Promise.race([
              searchPromise,
              new Promise(resolve => { timer = setTimeout(() => resolve(TIMEOUT), Math.max(1, deadline - Date.now())) }),
            ]).finally(() => clearTimeout(timer))
            if (found === TIMEOUT) { timedOutCount++; return }
            succeededCount++
            if (Array.isArray(found?.warnings) && found.warnings.length > 0) warnCount++
            const spaceRoot = String(found?.root ?? '').replace(/\/+$/, '')
            for (const item of found?.resources ?? []) {
              const norm = normalizeKbHitUri(item.uri)
              if (!norm.uri) continue
              const isPersonal = !item.from?.projectId && r.project.client === PERSONAL_CLIENT
              const proj = item.from?.projectId
                ? { id: item.from.projectId, name: item.from.name, personal: false }
                : { id: r.project.id, name: isPersonal ? personalSpaceLabel(r.project, localeOf(req), user.name) : r.project.name, personal: isPersonal }
              const score = Number(item.score) || 0
              const directOwner = Boolean(item.from?.projectId) || (spaceRoot ? (norm.uri === spaceRoot || norm.uri.startsWith(`${spaceRoot}/`)) : false)
              const key = norm.uri
              const candidate = {
                uri: norm.uri,
                title: norm.title,
                abstract: String(item.abstract ?? '').slice(0, 140),
                origin: item.origin || r.project.name,
                project: proj,
                useFilesRead: norm.isDatedEntry,
                _score: score,
                _direct: directOwner ? 1 : 0,
                _isSummary: norm.isSummary,
              }
              const prev = deduped.get(key)
              const better = !prev
                || candidate._score > prev._score
                || (candidate._score === prev._score && candidate._direct > prev._direct)
                || (candidate._score === prev._score && candidate._direct === prev._direct && prev._isSummary && !candidate._isSummary)
              if (better) deduped.set(key, candidate)
            }
          } catch {
            clearTimeout(timer)
            errorCount++
          }
        }
        await Promise.all(Array.from({ length: Math.min(4, targetSpaces.length) }, async () => {
          while (nextIdx < targetSpaces.length) await runSpace(targetSpaces[nextIdx++])
        }))
        const status = succeededCount === 0
          ? (timedOutCount > 0 ? 'timeout' : 'error')
          : (timedOutCount > 0 || errorCount > 0 || warnCount > 0 || cappedSpaces ? 'partial' : 'ok')
        const items = [...deduped.values()]
          .sort((a, b) => (b._score - a._score) || (b._direct - a._direct))
          .slice(0, kbLimit)
          .map(({ _score, _direct, _isSummary, ...rest }) => rest)
        return { items, status }
      } catch {
        return { items: [], status: 'error' }
      }
    })()

    const [contactResult, groupFound, dmRows, fileResult] = await Promise.all([contactTask, groupTask, dmTask, fileTask])
    const contacts = (scope === 'all' || scope === 'contacts') ? contactResult.contacts : []
    const contactsStatus = contactResult.status
    const files = fileResult.items
    const filesStatus = fileResult.status
    const includeSelf = SELF_WORDS.includes(needle)
    const rawConversations = wantConversations && messages.searchPeers
      ? await messages.searchPeers(me, {
        q,
        peerIds: contactResult.allMatchedIds,
        includeSelf,
        limit: scope === 'conversations' ? 25 : 12,
      })
      : []

    // Resolve latest colleague names for renamed DM peers so historical message snapshots never override current names.
    const latestNameById = new Map()
    for (const [id, person] of contactResult.byId.entries()) {
      if (person?.name) latestNameById.set(id, person.name)
    }
    const unknownPeerIds = new Set()
    for (const c of rawConversations) {
      if (c.peerId && c.peerId !== 'self' && !/^(?:app|bot):/.test(c.peerId) && !latestNameById.has(c.peerId)) unknownPeerIds.add(c.peerId)
    }
    for (const m of dmRows) {
      const pid = m.toSelf ? 'self' : (m.mine ? m.toId : m.fromId)
      if (pid && pid !== 'self' && !/^(?:app|bot):/.test(pid) && !latestNameById.has(pid)) unknownPeerIds.add(pid)
    }
    if (unknownPeerIds.size && identity?.getUser) {
      const fetchedUsers = await Promise.all([...unknownPeerIds].map(id => identity.getUser(id).catch(() => null)))
      for (const u of fetchedUsers) {
        if (u?.id && u.name) latestNameById.set(u.id, u.name)
      }
    }
    const conversations = rawConversations.map(c => ({
      ...c,
      peerName: c.peerId === 'self' ? t(localeOf(req), 'panel.a.contact.me') : (latestNameById.get(c.peerId) || c.peerName),
      peerNameAuthoritative: c.peerId === 'self' || latestNameById.has(c.peerId),
    }))

    const hasAttHit = items => (items ?? []).some(a => `${a?.fileName ?? ''}\n${a?.title ?? ''}`.toLowerCase().includes(needle))
    const dmMessages = dmRows.map(m => {
      const peerId = m.toSelf ? 'self' : (m.mine ? m.toId : m.fromId)
      const bodyHit = String(m.body ?? '').toLowerCase().includes(needle) || hasAttHit(m.attachments)
      const outcomeHit = String(m.outcomeNote ?? '').toLowerCase().includes(needle) || hasAttHit(m.outcomeAttachments)
      const hitOn = (!bodyHit && outcomeHit) ? 'outcome' : 'message'
      return {
        chatType: 'dm',
        id: m.id,
        peerId,
        peerName: m.toSelf ? t(localeOf(req), 'panel.a.contact.me') : (latestNameById.get(peerId) || (m.mine ? m.to : m.from)),
        peerNameAuthoritative: peerId === 'self' || latestNameById.has(peerId),
        fromId: m.fromId,
        from: m.from,
        ...(m.fromAgent ? { fromAgent: m.fromAgent } : {}),
        mine: Boolean(m.mine),
        lane: 'main',
        body: String(m.body ?? ''),
        outcomeNote: String(m.outcomeNote ?? ''),
        outcomeAt: m.outcomeAt || null,
        hitOn,
        attachments: m.attachments ?? [],
        outcomeAttachments: m.outcomeAttachments ?? [],
        sentAt: m.sentAt,
        raw: m,
      }
    })
    const groupMessages = wantMessages ? (groupFound.messages || []).map(m => ({ chatType: 'group', ...m })) : []
    const sortAtOf = m => +new Date((m.chatType === 'dm' && m.hitOn === 'outcome' && m.outcomeAt) ? m.outcomeAt : m.sentAt) || 0
    const combinedMessages = [...dmMessages, ...groupMessages]
      .sort((a, b) => {
        const aMain = a.lane === 'main' ? 1 : 0, bMain = b.lane === 'main' ? 1 : 0
        if (aMain !== bMain) return bMain - aMain
        return sortAtOf(b) - sortAtOf(a)
      })
      .slice(0, scope === 'messages' ? 50 : 35)

    let agentMap = {}
    if (agents && (dmMessages.length || conversations.length)) {
      const peerEntries = new Map()
      for (const m of dmMessages) {
        if (m.peerId && m.peerId !== 'self' && m.peerId !== me.id && !/^(?:app|bot):/.test(m.peerId)) {
          peerEntries.set(m.peerId, m.peerName)
        }
      }
      for (const c of conversations) {
        if (c.peerId && c.peerId !== 'self' && c.peerId !== me.id && !/^(?:app|bot):/.test(c.peerId)) {
          peerEntries.set(c.peerId, c.peerName)
        }
      }
      if (peerEntries.size) {
        const [cards, dutyStates] = await Promise.all([
          agents.cards([...peerEntries].map(([id, name]) => ({ id, name }))).catch(() => new Map()),
          duty ? duty.onDutyFor([...peerEntries.keys()]) : Promise.resolve(new Map()),
        ])
        agentMap = Object.fromEntries([...cards].map(([id, card]) => [id, {
          name: card.name, avatar: card.avatar, bio: card.bio, clients: card.clients,
          ...(dutyStates.has(id) ? { onDuty: dutyStates.get(id) } : {}),
        }]))
      }
    }

    return {
      contacts,
      contactsStatus,
      groups: scope === 'messages' ? [] : (groupFound.groups || []),
      conversations,
      messages: combinedMessages,
      files,
      filesStatus,
      agents: agentMap,
    }
  })
  app.post(`${base}/api/global-search`, handleGlobalSearch)
  app.get(`${base}/api/global-search`, handleGlobalSearch)
  app.post(`${base}/api/search`, route(async req => {
    const scope = await scopeOf(await viewer(req), req.body?.project)
    const found = await context.search(scope, { query: String(req.body?.q ?? '').slice(0, 200), limit: 30, company: false, tools: false, attrs: false })
    return {
      results: found.resources.map(({ uri, origin, from, abstract, score, nature }) => ({ uri, origin, ...(from ? { from } : {}), score, ...(nature ? { nature } : {}), abstract: String(abstract ?? '').slice(0, 300) })),
      warnings: found.warnings ?? [],
    }
  }))
  app.get(`${base}/api/tree/read`, route(async req => {
    const scope = await scopeOf(await viewer(req), req.query.project), uri = String(req.query.uri ?? '')
    const read = await context.read(scope, { uri })
    const text = String(read.content ?? '')
    const note = await context.noteContent(scope, uri).catch(() => null)
    // A long file is shown from its start; the whole of it is one download or one Agent command away.
    const editableText = note?.editable ? String(note.content ?? '') : text.slice(0, 200_000)
    return { uri: read.uri, content: editableText, ...(read.nature ? { nature: read.nature } : {}), truncated: note?.editable ? Boolean(note.truncated) : Boolean(read.truncated) || text.length > 200_000, editable: Boolean(note?.editable), rev: note?.editable ? note.rev : createHash('sha256').update(text).digest('hex').slice(0, 16), editBlocked: note?.editBlocked ?? t(localeOf(req), 'panelapi.note.editBlocked'), ...(note?.original ? { original: note.original } : {}) }
  }))
  app.get(`${base}/api/files/read`, route(async req => {
    const scope = await scopeOf(await viewer(req), req.query.project)
    const note = await context.noteContent(scope, String(req.query.uri ?? ''))
    return { uri: note.uri, title: note.title, content: note.content, truncated: Boolean(note.truncated), tags: note.tags ?? [], ...(note.nature ? { nature: note.nature } : {}), editable: Boolean(note.editable), rev: note.rev, editBlocked: note.editBlocked ?? '', ...(note.original ? { original: note.original } : {}) }
  }))
  app.post(`${base}/api/files/update`, route(async req => context.updateNote(await scopeOf(await viewer(req), req.body?.project), req.body?.uri, req.body)))
  app.post(`${base}/api/files/delete`, route(async req => context.removeOwnNote(await scopeOf(await viewer(req), req.body?.project), req.body?.uri)))
  app.post(`${base}/api/files/classify`, route(async req => {
    const scope = await scopeOf(await viewer(req), req.body?.project)
    if (scope.principal.role === 'viewer') throw appError('PROJECT_READ_ONLY', 403, null, { key: 'panelapi.readOnly.modify' })
    return context.setNoteKind(scope, req.body?.uri, req.body?.kind)
  }))
  // Only the person, signed in themselves: an Agent holding their token must not be able to call its own text an original.
  app.post(`${base}/api/files/nature`, route(async req => {
    const scope = await scopeOf(await inPerson(req, 'auth.inPerson.nature'), req.body?.project)
    if (scope.principal.role === 'viewer') throw appError('PROJECT_READ_ONLY', 403, null, { key: 'panelapi.readOnly.modify' })
    return context.setNoteNature(scope, req.body?.uri, req.body?.nature, req.body?.rev)
  }))
  app.get(`${base}/api/files/original`, async (req, res) => {
    try { await send(req, res, await context.file(await scopeOf(await viewer(req), req.query.project), String(req.query.id ?? ''))) } catch (error) { fail(res, error) }
  })
  // A web page kept as an entry's original, shown in the panel the way it looks. Like opening a message's original, a
  // frame cannot carry the panel's credential, so the page first gets a short-lived address bound to this project and
  // file. What is served there is a cleaned copy (html-preview.mjs), sandboxed with no scripts in an origin of its own.
  // Its addresses are a kind of their own in the store: neither a message's address nor this one opens the other.
  const previewKey = (token, projectId, fileId) => hash(JSON.stringify(['preview', token, projectId, fileId]))
  // What is known of the original without reading it out of the database (a store without that reads it whole).
  const originalInfo = (scope, id) => context.fileInfo ? context.fileInfo(scope, id) : context.file(scope, id)
  const webPage = file => {
    if (!isHtmlName(file.name)) throw appError('FILE_PREVIEW_NOT_HTML', 415)
    if (Number(file.size) > MAX_HTML_PREVIEW) throw appError('FILE_PREVIEW_TOO_LARGE', 413, { max: MAX_HTML_PREVIEW / (1024 * 1024) })
    // Kept in object storage or OpenViking, it is fetched by an address of its own: offered for download only.
    if (file.storage && !['db', 'fs'].includes(file.storage)) throw appError('FILE_PREVIEW_UNAVAILABLE', 415)
    return file
  }
  app.post(`${base}/api/files/original/view`, route(async req => {
    const user = await viewer(req), scope = await scopeOf(user, req.body?.project), id = String(req.body?.id ?? '')
    webPage(await originalInfo(scope, id))
    const token = secret()
    await store.put(previewKey(token, scope.project.id, id), 'preview', user.id, VIEW_TTL_MS, req.panelSourceTokenId)
    return { url: `${publicBase(req)}/kb-projects/${PANEL_KEY}/skill-api/preview/${encodeURIComponent(scope.project.id)}/${encodeURIComponent(id)}?t=${token}` }
  }))
  // An original never changes under its id, so a page cleaned once is kept for the next look: a reader coming back to
  // the entry, or the frame drawn again, costs nothing. So is a page that was refused: it is not cleaned again and again.
  // A few pages at most, and none of them large.
  const cleaned = new Map(), CLEANED_MAX = 16
  const keep = (key, outcome) => { cleaned.delete(key); cleaned.set(key, outcome); while (cleaned.size > CLEANED_MAX) cleaned.delete(cleaned.keys().next().value) }
  const PREVIEW_HEADERS = { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': HTML_PREVIEW_CSP, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'private, no-store', 'Cross-Origin-Resource-Policy': 'same-origin', 'X-Frame-Options': 'SAMEORIGIN' }
  app.get(`${base}/preview/:project/:fileId`, async (req, res) => {
    try {
      const { project, fileId } = req.params, token = String(req.query.t ?? '')
      const record = token ? await store.lookup(previewKey(token, project, fileId), 'preview') : null
      const user = record && (!record.sourceTokenId || await sourceActive(record)) ? await identity.getUser(record.userId) : null
      if (!user || user.disabled) throw appError('FILE_PREVIEW_LINK_EXPIRED', 401)
      adoptUserLocale(req, user)
      // Asked again now: someone taken out of the project since the address was handed out, or an original deleted
      // since, sees nothing, kept copy or not.
      const scope = await scopeOf(user, project), info = webPage(await originalInfo(scope, fileId))
      const key = `${scope.project.id}/${fileId}`
      let outcome = cleaned.get(key)
      if (!outcome) {
        const file = info.buffer || info.path ? info : await context.file(scope, fileId)
        const bytes = file.buffer ?? (file.path ? await readFile(file.path) : null)
        if (!bytes) throw appError('FILE_PREVIEW_UNAVAILABLE', 415)
        try { outcome = { html: await htmlPreviewIsolated(bytes) } } catch (error) {
          if (!(error instanceof PreviewRefused)) throw error
          if (error.detail) log(`panel preview refused ${key}: ${error.detail}`)
          // Kept as what was wrong, not as words: whoever looks next is told it in their own language.
          outcome = { refused: error.reason }
        }
      }
      keep(key, outcome)
      if (outcome.refused) throw appError(PREVIEW_REFUSALS[outcome.refused] ?? PREVIEW_REFUSALS.odd, 415, { max: MAX_HTML_PREVIEW / (1024 * 1024) })
      res.status(200).set({ ...PREVIEW_HEADERS, 'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(info.name)}` }).send(outcome.html)
    } catch (error) {
      // The frame shows whatever comes back, so a refusal is a line of text in the same sandbox, never JSON.
      const status = [401, 403, 404, 413, 415, 503].includes(error?.statusCode) ? error.statusCode : 500
      if (status === 500) log(`panel preview: ${error?.message ?? error}`)
      const locale = localeOf(req)
      res.status(status).set(PREVIEW_HEADERS).send(noticePage({ locale, mood: status === 500 || status === 503 ? 'sleepy' : 'looking',
        title: t(locale, 'common.notice.preview'), text: error?.statusCode ? errorMessage(error, locale) : t(locale, 'files.preview.failed') }))
    }
  })
  // For a notice about messages: the person clicks through to the panel instead of asking their agent to open it.
  return {
    async noticeLink(req, userId) {
      const found = await personalToken(req)
      if (found.user.id !== userId) throw appError('TOKEN_INVALID', 401)
      return link(req, userId, NOTICE_LINK_TTL_MS, { sourceTokenId: found.tokenId })
    },
    // Asked for by the sign-in routes only, after the unified login said who it is: the person is at the page.
    ticketLink: (req, userId, options) => link(req, userId, TICKET_TTL_MS, { ...options, proven: true }),
  }
}
