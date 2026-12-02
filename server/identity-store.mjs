import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { DEFAULT_LOCALE, appError, t } from './i18n/index.mjs'

/** A revocation may commit while the derived credential is being written. Check its source before delivery. */
export async function confirmIssued(stillValid, discard) {
  try {
    if (await stillValid()) return
    throw appError('SIGN_IN_NEEDED', 401)
  } catch (error) {
    await discard()
    throw error
  }
}

/**
 * People and systems that call the server (docs/api.md, "Credentials"):
 * - people sign in with a local account (or the configured OIDC provider) and get long-lived, revocable personal tokens
 *   through the device login;
 * - project access comes from project membership (owner / member / viewer), checked on every call;
 * - systems get API keys scoped to the projects they may read or write.
 * Personal, system and invitation secrets are returned once and only their SHA-256 is stored.
 */
export const ROLES = Object.freeze(['owner', 'member', 'viewer'])
export const PERSONAL_PREFIX = 'zyu_', SYSTEM_PREFIX = 'zys_', DEVICE_PREFIX = 'zyd_', INVITE_PREFIX = 'zyi_', CLIENT_LOGIN_PREFIX = 'zyl_'
const DEVICE_TTL_MS = 10 * 60 * 1000, CLIENT_DEVICE_TTL_MS = 5 * 60 * 1000, POLL_INTERVAL_S = 3, ROTATION_GRACE_MS = 24 * 60 * 60 * 1000
const USER_CODE_ALPHABET = 'BCDFGHJKLMNPQRSTVWXZ23456789'

export const hashSecret = value => createHash('sha256').update(String(value)).digest('hex')
const secret = (prefix, bytes = 32) => `${prefix}${randomBytes(bytes).toString('base64url')}`
const now = () => new Date()
const sameHash = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))

function userCode() {
  const bytes = randomBytes(8)
  const chars = [...bytes].map(b => USER_CODE_ALPHABET[b % USER_CODE_ALPHABET.length])
  return `${chars.slice(0, 4).join('')}-${chars.slice(4).join('')}`
}
/**
 * What a device login is for. 'cli' (the default, and every row from before the column existed): the command line,
 * which is handed a personal token. 'client': the desktop client's welcome page, which is handed a one-time panel
 * link instead and never a personal token; it lives five minutes, not ten.
 */
export const DEVICE_KINDS = Object.freeze(['cli', 'client'])
const deviceKind = value => value === 'client' ? 'client' : 'cli'
/**
 * The desktop client signing in through the system browser with a return to this machine (kind 'loopback' in the
 * same table): the browser, signed in, is handed a code for the client's own `state`; the client trades code and
 * state for a panel link. One row per code, already approved (the person is signed in when it is made), good for two
 * minutes and for one use. What is stored is one hash of code and state together, so a code is worth nothing without
 * the state its client made up, and neither is kept in the clear. Such a row is never a device login: it has no user
 * code anyone is shown, and polling it as a device code is refused.
 */
export const CLIENT_LOGIN_TTL_MS = 2 * 60 * 1000
const LOOPBACK = 'loopback'
const clientLoginHash = (code, state) => hashSecret(`${LOOPBACK}\u0000${code}\u0000${state}`)
const deviceTtl = kind => kind === 'client' ? CLIENT_DEVICE_TTL_MS : DEVICE_TTL_MS
// The routes name a device login in the language of whoever started it; one that comes here without a name gets the default's.
const deviceLabel = (label, kind) => optionalText(label, 80) ?? t(DEFAULT_LOCALE, kind === 'client' ? 'auth.device.label.client' : 'auth.device.label.cli')
export const normalizeUserCode = value => String(value ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^(.{4})(.{4})$/, '$1-$2')

/** Text of at most `max` characters, or the error `code` (a user ID, a user name, a system's name). */
const text = (value, code, max) => {
  const v = String(value ?? '').normalize('NFC').trim()
  if (!v || [...v].length > max || /[\u0000-\u001f]/.test(v)) throw appError(code)
  return v
}
const optionalText = (value, max) => {
  const v = String(value ?? '').normalize('NFC').trim()
  return v ? [...v].slice(0, max).join('') : null
}
const role = value => { if (!ROLES.includes(value)) throw appError('PROJECT_ROLE_INVALID'); return value }
const projectList = value => {
  if (value === '*') return '*'
  if (!Array.isArray(value) || value.length > 200 || value.some(id => typeof id !== 'string' || !id || id.length > 64)) throw appError('SYSTEM_KEY_SCOPE_INVALID')
  return [...new Set(value)]
}
const inList = (list, id) => list === '*' || (Array.isArray(list) && list.includes(id))
const systemName = value => {
  const v = text(value, 'SYSTEM_KEY_NAME_INVALID', 40)
  if (/[/\\]/.test(v) || v === '.' || v === '..') throw appError('SYSTEM_KEY_NAME_SLASH')
  return v
}

/** Splits `zys_<clientId>_<secret>`; the client id is 8 lowercase hex characters. */
function parseSystemKey(value) {
  const match = /^zys_([0-9a-f]{8})_([A-Za-z0-9_-]{20,})$/.exec(String(value ?? ''))
  return match ? { id: match[1], secretHash: hashSecret(match[2]) } : null
}

function publicClient(row) {
  return { id: row.id, name: row.name, readProjects: row.readProjects, writeProjects: row.writeProjects, enabled: row.enabled,
    createdAt: row.createdAt, updatedAt: row.updatedAt, lastUsedAt: row.lastUsedAt ?? null, rotating: Boolean(row.previousSecretHash && row.previousExpiresAt > now()) }
}

/**
 * Where a person's name comes from. 'login': 统一登录 gave it, and it follows what 统一登录 says at each login.
 * 'manual': the person or an administrator set it, and a login never changes it again.
 * null: an account from before this was recorded. Until then every login overwrote the name, so a name that differs
 * from what the next login gives can only have been set by hand since: that login settles it as 'manual', and a name
 * that matches (or is still just the account number) as 'login'.
 */
export const NAME_SOURCES = Object.freeze(['login', 'manual'])
/**
 * The language a person chose (kb_users.locale, docs/i18n.md): one of these, or nothing (NULL), which follows the
 * browser. A user object carries `locale` only when one was chosen.
 */
export const LOCALE_CHOICES = Object.freeze(['zh-CN', 'en'])
const localeChoice = value => { if (!LOCALE_CHOICES.includes(value)) throw appError('LOCALE_INVALID'); return value }
/**
 * The language a person's last visit came to (kb_users.seen_locale): what a sign-in or the panel asked for, kept so that
 * work no request asks for (a reminder, a notice) reaches someone who follows the browser in the language they read
 * (localeForUser, docs/i18n.md). A user object carries `seenLocale` only when one was kept.
 */
const seenChoice = value => LOCALE_CHOICES.includes(value) ? value : null
function nameAfterLogin(prev, userId, given) {
  if (!prev) return { name: given || userId, nameSource: given ? 'login' : null }
  if (!given) return { name: prev.name, nameSource: prev.nameSource ?? null }
  const source = prev.nameSource ?? (prev.name === given || prev.name === userId ? 'login' : 'manual')
  return { name: source === 'login' ? given : prev.name, nameSource: source }
}

/** Memory implementation, used by tests and as the reference for the MySQL store's behaviour. */
/**
 * Who may be making a personal space on this instance at one time. The others wait here, in the process, holding
 * nothing (no pooled connection); one who waits longer than waitMs is let go without a turn (enter() answers false),
 * and is then treated as not having had the lock: it looks again and makes nothing. Sign-in never fails on it.
 */
export function createAdmission({ slots = 2, waitMs = 5000 } = {}) {
  let busy = 0
  const waiting = []
  const leave = () => {
    const next = waiting.shift()
    if (next) { clearTimeout(next.timer); next.resolve(true) } else busy--
  }
  return {
    enter() {
      if (busy < slots) { busy++; return Promise.resolve(true) }
      return new Promise(resolve => {
        const entry = { resolve }
        entry.timer = setTimeout(() => { waiting.splice(waiting.indexOf(entry), 1); resolve(false) }, waitMs)
        waiting.push(entry)
      })
    },
    leave,
    get busy() { return busy },
    get waiting() { return waiting.length },
  }
}
// One person's space being made: at most two on an instance, so the application pool (five connections) always has
// some left for the queries made under the lock and for every other request.
export const PERSONAL_SPACE_SLOTS = 2, PERSONAL_SPACE_WAIT_MS = 5000

export function createMemoryIdentityStore({ personalSpaceSlots = PERSONAL_SPACE_SLOTS, personalSpaceWaitMs = PERSONAL_SPACE_WAIT_MS } = {}) {
  const users = new Map(), tokens = new Map(), devices = new Map(), members = new Map(), invites = new Map(), clients = new Map()
  let inviteAcceptQueue = Promise.resolve()
  const memberKey = (projectId, userId) => `${projectId}\u0000${userId}`
  const personalSpaceQueues = new Map(), personalSpaceAdmission = createAdmission({ slots: personalSpaceSlots, waitMs: personalSpaceWaitMs })
  const store = {
    /**
     * One person's personal space is looked up and made by one caller at a time; work(true) runs under the lock.
     * As in MySQL, only a few at once on this instance; work(false) for one who waited too long.
     */
    async withPersonalSpaceLock(userId, work) {
      if (!await personalSpaceAdmission.enter()) return work(false)
      try {
        const before = personalSpaceQueues.get(userId) ?? Promise.resolve()
        const turn = before.catch(() => {}).then(() => work(true))
        personalSpaceQueues.set(userId, turn)
        try { return await turn } finally { if (personalSpaceQueues.get(userId) === turn) personalSpaceQueues.delete(userId) }
      } finally { personalSpaceAdmission.leave() }
    },
    personalSpaceAdmission,
    async upsertUser({ id, name, enterprise }) {
      const userId = text(id, 'ADMIN_USER_ID_INVALID', 128), at = now()
      const prev = users.get(userId), named = nameAfterLogin(prev, userId, String(name ?? '').trim())
      // A sign-in leaves the person's language settings as they are, as the MySQL store's does.
      const user = { id: userId, name: text(named.name, 'ADMIN_USER_NAME_INVALID', 128), nameSource: named.nameSource, enterprise: optionalText(enterprise, 128), isAdmin: prev?.isAdmin ?? false, disabled: prev?.disabled ?? false, createdAt: prev?.createdAt ?? at, lastLoginAt: at,
        ...(prev?.locale ? { locale: prev.locale } : {}), ...(prev?.seenLocale ? { seenLocale: prev.seenLocale } : {}) }
      users.set(userId, user)
      return { ...user }
    },
    /**
     * A person made here rather than by a sign-in (a local account, a first administrator, one an identity provider
     * names for the first time). Their name was chosen, so it is 'manual' unless said otherwise. Until they sign in,
     * their last sign-in reads as the moment they were made.
     */
    async createUser({ id, name, enterprise = null, isAdmin = false, nameSource = 'manual' }) {
      const userId = text(id, 'ADMIN_USER_ID_INVALID', 128)
      if (users.has(userId)) throw appError('ADMIN_USER_EXISTS', 409)
      const at = now()
      const user = { id: userId, name: text(name, 'ADMIN_USER_NAME_INVALID', 128), nameSource: NAME_SOURCES.includes(nameSource) ? nameSource : null, enterprise: optionalText(enterprise, 128), isAdmin: isAdmin === true, disabled: false, createdAt: at, lastLoginAt: at }
      users.set(userId, user)
      return { ...user }
    },
    async touchLogin(id) { const u = users.get(String(id)); if (u) u.lastLoginAt = now() },
    /** Whether any administrator exists at all, switched off or not: the first one is made only while none does. */
    async hasAdmin() { return [...users.values()].some(u => u.isAdmin) },
    async getUser(id) { const u = users.get(String(id)); return u ? { ...u } : null },
    /** The administrators who can be reached: all of them, not the fifty most recent sign-ins listUsers stops at. */
    async listAdmins() { return [...users.values()].filter(u => u.isAdmin && !u.disabled).map(u => ({ ...u })) },
    async listUsers({ q } = {}) {
      const term = String(q ?? '').trim().toLowerCase()
      return [...users.values()].filter(u => !term || u.name.toLowerCase().includes(term) || u.id.toLowerCase().includes(term) || (u.enterprise ?? '').toLowerCase().includes(term))
        .sort((a, b) => b.lastLoginAt - a.lastLoginAt).slice(0, 50).map(u => ({ ...u }))
    },
    async updateUser(id, { isAdmin, disabled, name } = {}) {
      const u = users.get(String(id)); if (!u) throw appError('USER_NOT_FOUND', 404)
      // A name given here was chosen by someone, so logins leave it alone from now on.
      if (name !== undefined) Object.assign(u, { name: text(name, 'ADMIN_USER_NAME_INVALID', 128), nameSource: 'manual' })
      if (isAdmin !== undefined) { if (typeof isAdmin !== 'boolean') throw appError('IS_ADMIN_INVALID'); u.isAdmin = isAdmin }
      if (disabled !== undefined) { if (typeof disabled !== 'boolean') throw appError('ADMIN_USER_DISABLED_INVALID'); u.disabled = disabled }
      return { ...u }
    },
    /** The language the person chose for Potluck (see LOCALE_CHOICES), or null to follow the browser. */
    async setLocale(id, locale) {
      const u = users.get(String(id)); if (!u) throw appError('USER_NOT_FOUND', 404)
      if (locale === null) delete u.locale
      else u.locale = localeChoice(locale)
      return { ...u }
    },
    /** The language this person's visit came to (see seenChoice); anything else is not kept. Answers whether it changed. */
    async noteSeenLocale(id, locale) {
      const u = users.get(String(id)), value = seenChoice(locale)
      if (!u || !value || u.seenLocale === value) return false
      u.seenLocale = value
      return true
    },

    async createToken(userId, label) {
      if (!users.has(userId)) throw appError('USER_NOT_FOUND', 404)
      const token = secret(PERSONAL_PREFIX), row = { id: randomUUID(), userId, tokenHash: hashSecret(token), label: optionalText(label, 80) ?? t(DEFAULT_LOCALE, 'auth.token.label'), createdAt: now(), lastUsedAt: null, revokedAt: null }
      tokens.set(row.id, row)
      return { id: row.id, label: row.label, createdAt: row.createdAt, token }
    },
    async findToken(token) {
      if (!String(token ?? '').startsWith(PERSONAL_PREFIX)) return null
      const hash = hashSecret(token)
      const row = [...tokens.values()].find(t => sameHash(t.tokenHash, hash) && !t.revokedAt)
      if (!row) return null
      row.lastUsedAt = now()
      const user = users.get(row.userId)
      return user ? { tokenId: row.id, user: { ...user } } : null
    },
    async tokenActive(userId, tokenId) {
      const row = tokens.get(tokenId)
      return Boolean(row && row.userId === userId && !row.revokedAt)
    },
    async listTokens(userId) {
      return [...tokens.values()].filter(t => t.userId === userId && !t.revokedAt)
        .map(({ id, label, createdAt, lastUsedAt }) => ({ id, label, createdAt, lastUsedAt })).sort((a, b) => b.createdAt - a.createdAt)
    },
    async discardToken(userId, tokenId) {
      const row = tokens.get(tokenId)
      if (!row || row.userId !== userId || row.revokedAt) return false
      row.revokedAt = now()
      return true
    },
    async revokeToken(userId, tokenId) {
      if (!await store.discardToken(userId, tokenId)) throw appError('TOKEN_NOT_FOUND', 404)
      return { revoked: true }
    },

    async clearPromotedLogins(userId) {
      let count = 0
      for (const row of tokens.values()) if (row.userId === userId && !row.revokedAt) {
        row.revokedAt = now()
        count++
      }
      for (const [id, row] of devices) if (row.userId === userId) devices.delete(id)
      return count
    },
    async consumedDevice(userId, code, state) {
      const hash = state === undefined ? hashSecret(code) : clientLoginHash(code, state)
      return [...devices.values()].some(row => row.userId === userId && row.status === 'consumed' && row.deviceHash === hash)
    },
    async dropClientLogin(userId, code, state) {
      const hash = clientLoginHash(code, state)
      for (const [id, row] of devices) if (row.userId === userId && row.deviceHash === hash) devices.delete(id)
    },
    async createDevice({ label, kind } = {}) {
      const deviceCode = secret(DEVICE_PREFIX), at = now(), type = deviceKind(kind), ttl = deviceTtl(type)
      let code; do code = userCode(); while ([...devices.values()].some(d => d.userCode === code && d.expiresAt > at))
      const row = { id: randomUUID(), deviceHash: hashSecret(deviceCode), userCode: code, status: 'pending', userId: null, kind: type, label: deviceLabel(label, type), createdAt: at, expiresAt: new Date(at.getTime() + ttl), lastPollAt: null }
      devices.set(row.id, row)
      return { deviceCode, userCode: code, expiresIn: ttl / 1000, interval: POLL_INTERVAL_S }
    },
    async describeDevice(code) {
      const row = [...devices.values()].find(d => d.kind !== LOOPBACK && d.userCode === normalizeUserCode(code))
      if (!row || row.expiresAt <= now() || row.status !== 'pending') return null
      return { userCode: row.userCode, label: row.label, kind: row.kind, expiresAt: row.expiresAt }
    },
    async approveDevice(code, userId, stillValid) {
      const row = [...devices.values()].find(d => d.kind !== LOOPBACK && d.userCode === normalizeUserCode(code))
      if (!row || row.expiresAt <= now()) throw appError('DEVICE_CODE_EXPIRED', 404)
      if (row.status !== 'pending') throw appError('DEVICE_CODE_USED', 409)
      row.userId = userId
      if (stillValid) {
        row.status = 'checking'
        await confirmIssued(stillValid, () => devices.delete(row.id))
        if (!devices.has(row.id)) throw appError('SIGN_IN_NEEDED', 401)
      }
      row.status = 'approved'
      return { approved: true, kind: row.kind }
    },
    async createClientLogin(userId, state) {
      const code = secret(CLIENT_LOGIN_PREFIX), at = now()
      const row = { id: randomUUID(), deviceHash: clientLoginHash(code, state), userCode: userCode(), status: 'approved', userId, kind: LOOPBACK, label: t(DEFAULT_LOCALE, 'auth.device.label.client'), createdAt: at, expiresAt: new Date(at.getTime() + CLIENT_LOGIN_TTL_MS), lastPollAt: null }
      devices.set(row.id, row)
      return { code, expiresIn: CLIENT_LOGIN_TTL_MS / 1000 }
    },
    /** The user a code was made for, once, and only with the state it was made for; null for anything else. */
    async redeemClientLogin(code, state) {
      const wanted = clientLoginHash(String(code ?? ''), String(state ?? ''))
      const row = [...devices.values()].find(d => d.kind === LOOPBACK && sameHash(d.deviceHash, wanted))
      if (!row || row.status !== 'approved' || row.expiresAt <= now()) return null
      row.status = 'consumed'
      return store.getUser(row.userId)
    },
    async pollDevice(deviceCode) {
      const row = [...devices.values()].find(d => d.kind !== LOOPBACK && sameHash(d.deviceHash, hashSecret(deviceCode)))
      if (!row) throw appError('DEVICE_CODE_INVALID', 404)
      if (row.expiresAt <= now() && row.status !== 'consumed') return { status: 'expired' }
      if (row.lastPollAt && now() - row.lastPollAt < (POLL_INTERVAL_S * 1000) - 500) return { status: 'slow_down' }
      row.lastPollAt = now()
      if (row.status === 'pending' || row.status === 'checking') return { status: 'pending' }
      if (row.status === 'consumed') return { status: 'consumed' }
      row.status = 'consumed'
      // The desktop client is given a panel link by the route, never a personal token.
      if (row.kind === 'client') return { status: 'approved', kind: 'client', user: await store.getUser(row.userId) }
      const userId = row.userId
      const issued = await store.createToken(userId, row.label)
      await confirmIssued(() => store.consumedDevice(userId, deviceCode), () => store.discardToken(userId, issued.id))
      return { status: 'approved', token: issued.token, tokenId: issued.id, user: await store.getUser(row.userId) }
    },

    async listMembers(projectId) {
      return [...members.values()].filter(m => m.projectId === projectId)
        .map(m => ({ ...m, user: users.get(m.userId) ? { id: m.userId, name: users.get(m.userId).name, enterprise: users.get(m.userId).enterprise } : { id: m.userId } }))
        .sort((a, b) => ROLES.indexOf(a.role) - ROLES.indexOf(b.role) || a.createdAt - b.createdAt)
    },
    async setMember(projectId, userId, memberRole, addedBy) {
      if (!users.has(userId)) throw appError('PROJECT_MEMBER_NOT_SIGNED_IN', 404)
      const key = memberKey(projectId, userId), prev = members.get(key), at = now()
      members.set(key, { projectId, userId, role: role(memberRole), addedBy: optionalText(addedBy, 128), createdAt: prev?.createdAt ?? at, updatedAt: at })
      return { projectId, userId, role: memberRole }
    },
    async removeMember(projectId, userId) {
      if (!members.delete(memberKey(projectId, userId))) throw appError('PROJECT_MEMBER_NOT_FOUND', 404)
      return { removed: true }
    },
    async roleOf(projectId, userId) { return members.get(memberKey(projectId, userId))?.role ?? null },
    async projectsOf(userId) { return [...members.values()].filter(m => m.userId === userId).map(m => ({ projectId: m.projectId, role: m.role })) },
    async projectsOfUsers(userIds) {
      const wanted = new Set(userIds), out = new Map(userIds.map(id => [id, []]))
      for (const m of members.values()) if (wanted.has(m.userId)) out.get(m.userId).push({ projectId: m.projectId, role: m.role })
      return out
    },

    async createInvite(projectId, { role: inviteRole, expiresInDays = 7, maxUses = null, createdBy } = {}) {
      const days = Number(expiresInDays)
      if (!Number.isInteger(days) || days < 1 || days > 90) throw appError('PROJECT_INVITE_DAYS_INVALID', 400, { min: 1, max: 90 })
      if (maxUses !== null && (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 500)) throw appError('PROJECT_INVITE_USES_INVALID', 400, { min: 1, max: 500 })
      const token = secret(INVITE_PREFIX, 24), row = { id: randomUUID(), tokenHash: hashSecret(token), projectId, role: role(inviteRole ?? 'member'), expiresAt: new Date(now().getTime() + days * 86400000), maxUses, usedCount: 0, revokedAt: null, createdBy: optionalText(createdBy, 128), createdAt: now() }
      invites.set(row.id, row)
      return { id: row.id, token, role: row.role, expiresAt: row.expiresAt, maxUses }
    },
    async findInvite(token) {
      const row = [...invites.values()].find(i => sameHash(i.tokenHash, hashSecret(token)))
      if (!row || row.revokedAt || row.expiresAt <= now() || (row.maxUses !== null && row.usedCount >= row.maxUses)) return null
      return { id: row.id, projectId: row.projectId, role: row.role, expiresAt: row.expiresAt }
    },
    async acceptInvite(token, userId) {
      const current = inviteAcceptQueue.catch(() => {}).then(async () => {
        const invite = await store.findInvite(token)
        if (!invite) throw appError('INVITE_INVALID', 404)
        const member = await store.roleOf(invite.projectId, userId)
        if (member) return { projectId: invite.projectId, role: member }
        // An invitation never downgrades an existing member. The memory store serializes
        // acceptance globally so different invites cannot add the same project member twice.
        await store.setMember(invite.projectId, userId, invite.role, `invite:${invite.id}`)
        invites.get(invite.id).usedCount++
        return { projectId: invite.projectId, role: invite.role }
      })
      inviteAcceptQueue = current.catch(() => {})
      return current
    },
    async listInvites(projectId) {
      return [...invites.values()].filter(i => i.projectId === projectId && !i.revokedAt && i.expiresAt > now())
        .map(({ id, role, expiresAt, maxUses, usedCount, createdBy, createdAt }) => ({ id, role, expiresAt, maxUses, usedCount, createdBy, createdAt }))
    },
    async revokeInvite(projectId, inviteId) {
      const row = invites.get(inviteId)
      if (!row || row.projectId !== projectId || row.revokedAt) throw appError('PROJECT_INVITE_NOT_FOUND', 404)
      row.revokedAt = now()
      return { revoked: true }
    },

    async createSystemClient({ name, readProjects = [], writeProjects = [] } = {}) {
      const clientName = systemName(name)
      if ([...clients.values()].some(c => c.name === clientName)) throw appError('SYSTEM_KEY_NAME_TAKEN', 409)
      const id = randomBytes(4).toString('hex'), raw = randomBytes(32).toString('base64url'), at = now()
      clients.set(id, { id, name: clientName, secretHash: hashSecret(raw), previousSecretHash: null, previousExpiresAt: null, readProjects: projectList(readProjects), writeProjects: projectList(writeProjects), enabled: true, createdAt: at, updatedAt: at, lastUsedAt: null })
      return { ...publicClient(clients.get(id)), key: `${SYSTEM_PREFIX}${id}_${raw}` }
    },
    async listSystemClients() { return [...clients.values()].map(publicClient) },
    async updateSystemClient(id, { readProjects, writeProjects, enabled } = {}) {
      const row = clients.get(id); if (!row) throw appError('SYSTEM_KEY_NOT_FOUND', 404)
      if (readProjects !== undefined) row.readProjects = projectList(readProjects)
      if (writeProjects !== undefined) row.writeProjects = projectList(writeProjects)
      if (enabled !== undefined) { if (typeof enabled !== 'boolean') throw appError('SYSTEM_KEY_ENABLED_INVALID'); row.enabled = enabled }
      row.updatedAt = now()
      return publicClient(row)
    },
    async rotateSystemClient(id) {
      const row = clients.get(id); if (!row) throw appError('SYSTEM_KEY_NOT_FOUND', 404)
      const raw = randomBytes(32).toString('base64url')
      row.previousSecretHash = row.secretHash; row.previousExpiresAt = new Date(now().getTime() + ROTATION_GRACE_MS)
      row.secretHash = hashSecret(raw); row.updatedAt = now()
      return { ...publicClient(row), key: `${SYSTEM_PREFIX}${id}_${raw}` }
    },
    async findSystemClient(key) {
      const parsed = parseSystemKey(key); if (!parsed) return null
      const row = clients.get(parsed.id)
      if (!row || !row.enabled) return null
      const current = sameHash(row.secretHash, parsed.secretHash)
      const previous = row.previousSecretHash && row.previousExpiresAt > now() && sameHash(row.previousSecretHash, parsed.secretHash)
      if (!current && !previous) return null
      row.lastUsedAt = now()
      return publicClient(row)
    },
  }
  return store
}

const toDate = value => value ? new Date(value) : null
// MySQL JSON columns come back already parsed, so "*" (all projects) arrives as the bare string *; only text needs parsing.
export const json = value => {
  if (typeof value !== 'string') return value
  try { return JSON.parse(value) } catch { return value }
}

export async function migrateIdentity(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_users (
    id VARCHAR(128) NOT NULL PRIMARY KEY, name VARCHAR(128) NOT NULL, enterprise VARCHAR(128) NULL,
    is_admin BOOLEAN NOT NULL DEFAULT FALSE, disabled BOOLEAN NOT NULL DEFAULT FALSE,
    created_at DATETIME(3) NOT NULL, last_login_at DATETIME(3) NOT NULL) CHARACTER SET utf8mb4`)
  // See NAME_SOURCES. Existing rows stay NULL and are settled by each person's next login.
  await pool.query('ALTER TABLE kb_users ADD COLUMN name_source VARCHAR(8) NULL').catch(error => { if (error?.code !== 'ER_DUP_FIELDNAME') throw error })
  // See LOCALE_CHOICES. Existing rows stay NULL: they follow the browser until the person picks a language.
  await pool.query('ALTER TABLE kb_users ADD COLUMN locale VARCHAR(8) NULL').catch(error => { if (error?.code !== 'ER_DUP_FIELDNAME') throw error })
  // See seenChoice. Existing rows stay NULL until the person next signs in or opens the panel.
  await pool.query('ALTER TABLE kb_users ADD COLUMN seen_locale VARCHAR(8) NULL').catch(error => { if (error?.code !== 'ER_DUP_FIELDNAME') throw error })
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_user_tokens (
    id CHAR(36) NOT NULL PRIMARY KEY, user_id VARCHAR(128) NOT NULL, token_hash CHAR(64) NOT NULL UNIQUE,
    label VARCHAR(80) NOT NULL, created_at DATETIME(3) NOT NULL, last_used_at DATETIME(3) NULL, revoked_at DATETIME(3) NULL,
    INDEX idx_kb_user_tokens_user (user_id)) CHARACTER SET utf8mb4`)
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_device_logins (
    id CHAR(36) NOT NULL PRIMARY KEY, device_hash CHAR(64) NOT NULL UNIQUE, user_code CHAR(9) NOT NULL,
    status VARCHAR(16) NOT NULL, user_id VARCHAR(128) NULL, label VARCHAR(80) NOT NULL,
    created_at DATETIME(3) NOT NULL, expires_at DATETIME(3) NOT NULL, last_poll_at DATETIME(3) NULL,
    INDEX idx_kb_device_logins_code (user_code)) CHARACTER SET utf8mb4`)
  // See DEVICE_KINDS. Rows from before the column, and rows an older instance still writes, are command-line logins.
  await pool.query("ALTER TABLE kb_device_logins ADD COLUMN kind VARCHAR(8) NOT NULL DEFAULT 'cli'").catch(error => { if (error?.code !== 'ER_DUP_FIELDNAME') throw error })
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_project_members (
    project_id VARCHAR(64) NOT NULL, user_id VARCHAR(128) NOT NULL, role VARCHAR(16) NOT NULL, added_by VARCHAR(128) NULL,
    created_at DATETIME(3) NOT NULL, updated_at DATETIME(3) NOT NULL, PRIMARY KEY (project_id, user_id),
    INDEX idx_kb_project_members_user (user_id)) CHARACTER SET utf8mb4`)
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_project_invites (
    id CHAR(36) NOT NULL PRIMARY KEY, token_hash CHAR(64) NOT NULL UNIQUE, project_id VARCHAR(64) NOT NULL, role VARCHAR(16) NOT NULL,
    expires_at DATETIME(3) NOT NULL, max_uses INT NULL, used_count INT NOT NULL DEFAULT 0, revoked_at DATETIME(3) NULL,
    created_by VARCHAR(128) NULL, created_at DATETIME(3) NOT NULL, INDEX idx_kb_project_invites_project (project_id)) CHARACTER SET utf8mb4`)
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_system_clients (
    id CHAR(8) NOT NULL PRIMARY KEY, name VARCHAR(64) NOT NULL UNIQUE, secret_hash CHAR(64) NOT NULL,
    previous_secret_hash CHAR(64) NULL, previous_expires_at DATETIME(3) NULL, read_projects JSON NOT NULL, write_projects JSON NOT NULL,
    enabled BOOLEAN NOT NULL DEFAULT TRUE, created_at DATETIME(3) NOT NULL, updated_at DATETIME(3) NOT NULL, last_used_at DATETIME(3) NULL) CHARACTER SET utf8mb4`)
}

/** MySQL implementation with the same contract as the memory store. */
export function createIdentityStore(pool, { personalSpaceSlots = PERSONAL_SPACE_SLOTS, personalSpaceWaitMs = PERSONAL_SPACE_WAIT_MS } = {}) {
  const userRow = r => r && { id: r.id, name: r.name, nameSource: NAME_SOURCES.includes(r.name_source) ? r.name_source : null, enterprise: r.enterprise, isAdmin: Boolean(r.is_admin), disabled: Boolean(r.disabled), createdAt: toDate(r.created_at), lastLoginAt: toDate(r.last_login_at),
    ...(LOCALE_CHOICES.includes(r.locale) ? { locale: r.locale } : {}), ...(seenChoice(r.seen_locale) ? { seenLocale: r.seen_locale } : {}) }
  const clientRow = r => r && { id: r.id, name: r.name, secretHash: r.secret_hash, previousSecretHash: r.previous_secret_hash, previousExpiresAt: toDate(r.previous_expires_at),
    readProjects: json(r.read_projects), writeProjects: json(r.write_projects), enabled: Boolean(r.enabled), createdAt: toDate(r.created_at), updatedAt: toDate(r.updated_at), lastUsedAt: toDate(r.last_used_at) }
  const one = async (sql, args) => (await pool.query(sql, args))[0][0] ?? null
  const all = async (sql, args) => (await pool.query(sql, args))[0]
  const personalSpaceAdmission = createAdmission({ slots: personalSpaceSlots, waitMs: personalSpaceWaitMs })
  const personalSpaceStore = {
    /**
     * Across every instance on this database: a named lock per person, held on its own connection while work runs.
     * work(false) means the lock was not had within the wait; the caller then only looks again and makes nothing.
     * The lock's connection comes from the application pool and the work under it needs that pool too, so only a few
     * hold one at a time on this instance (personalSpaceSlots, below the pool's size); the rest wait in the process
     * without a connection, and one who waited past personalSpaceWaitMs is treated as not having had the lock.
     */
    async withPersonalSpaceLock(userId, work, waitSeconds = 5) {
      if (!await personalSpaceAdmission.enter()) return work(false)
      try {
        const name = 'zy:personal-space:' + hashSecret(userId).slice(0, 40)
        const connection = await pool.getConnection()
        let acquired = false
        try {
          const [rows] = await connection.query('SELECT GET_LOCK(?,?) AS acquired', [name, waitSeconds])
          acquired = Number(rows[0]?.acquired) === 1
          return await work(acquired)
        } finally {
          if (acquired) await connection.query('SELECT RELEASE_LOCK(?)', [name]).catch(() => {})
          connection.release()
        }
      } finally { personalSpaceAdmission.leave() }
    },
    personalSpaceAdmission,
  }
  const store = {
    ...personalSpaceStore,
    async upsertUser({ id, name, enterprise }) {
      const userId = text(id, 'ADMIN_USER_ID_INVALID', 128), at = now()
      const given = String(name ?? '').trim(), company = optionalText(enterprise, 128)
      // The name is decided here with nameAfterLogin, the same rule the memory store uses, from the row as it is read;
      // nothing depends on the order MySQL assigns columns in.
      const prev = await one('SELECT name, name_source FROM kb_users WHERE id=?', [userId])
      const named = nameAfterLogin(prev && { name: prev.name, nameSource: NAME_SOURCES.includes(prev.name_source) ? prev.name_source : null }, userId, given)
      if (!prev) {
        // Two first logins at once: the second finds the row and only refreshes the login time.
        await pool.query(`INSERT INTO kb_users (id,name,name_source,enterprise,created_at,last_login_at) VALUES (?,?,?,?,?,?)
          ON DUPLICATE KEY UPDATE enterprise=COALESCE(VALUES(enterprise),enterprise), last_login_at=VALUES(last_login_at)`,
        [userId, text(named.name, 'ADMIN_USER_NAME_INVALID', 128), named.nameSource, company, at, at])
        return store.getUser(userId)
      }
      await pool.query('UPDATE kb_users SET enterprise=COALESCE(?,enterprise), last_login_at=? WHERE id=?', [company, at, userId])
      // Written only if the row is still what was read: a rename that landed in between wins.
      if (named.name !== prev.name || named.nameSource !== (prev.name_source ?? null)) {
        await pool.query('UPDATE kb_users SET name=?, name_source=? WHERE id=? AND name=? AND name_source <=> ?', [text(named.name, 'ADMIN_USER_NAME_INVALID', 128), named.nameSource, userId, prev.name, prev.name_source ?? null])
      }
      return store.getUser(userId)
    },
    async createUser({ id, name, enterprise = null, isAdmin = false, nameSource = 'manual' }) {
      const userId = text(id, 'ADMIN_USER_ID_INVALID', 128), at = now()
      try {
        await pool.query('INSERT INTO kb_users (id,name,name_source,enterprise,is_admin,disabled,created_at,last_login_at) VALUES (?,?,?,?,?,FALSE,?,?)',
          [userId, text(name, 'ADMIN_USER_NAME_INVALID', 128), NAME_SOURCES.includes(nameSource) ? nameSource : null, optionalText(enterprise, 128), isAdmin === true, at, at])
      } catch (error) {
        if (error?.code === 'ER_DUP_ENTRY') throw appError('ADMIN_USER_EXISTS', 409)
        throw error
      }
      return store.getUser(userId)
    },
    async touchLogin(id) { await pool.query('UPDATE kb_users SET last_login_at=? WHERE id=?', [now(), String(id)]) },
    async hasAdmin() { return Boolean(await one('SELECT id FROM kb_users WHERE is_admin=TRUE LIMIT 1')) },
    async getUser(id) { return userRow(await one('SELECT * FROM kb_users WHERE id=?', [String(id)])) },
    async listAdmins() { return (await all('SELECT * FROM kb_users WHERE is_admin=TRUE AND disabled=FALSE ORDER BY id')).map(userRow) },
    async listUsers({ q } = {}) {
      const term = `%${String(q ?? '').trim()}%`
      return (await all('SELECT * FROM kb_users WHERE name LIKE ? OR id LIKE ? OR enterprise LIKE ? ORDER BY last_login_at DESC LIMIT 50', [term, term, term])).map(userRow)
    },
    async updateUser(id, { isAdmin, disabled, name } = {}) {
      if (!await store.getUser(id)) throw appError('USER_NOT_FOUND', 404)
      if (name !== undefined) await pool.query("UPDATE kb_users SET name=?, name_source='manual' WHERE id=?", [text(name, 'ADMIN_USER_NAME_INVALID', 128), id])
      if (isAdmin !== undefined) { if (typeof isAdmin !== 'boolean') throw appError('IS_ADMIN_INVALID'); await pool.query('UPDATE kb_users SET is_admin=? WHERE id=?', [isAdmin, id]) }
      if (disabled !== undefined) { if (typeof disabled !== 'boolean') throw appError('ADMIN_USER_DISABLED_INVALID'); await pool.query('UPDATE kb_users SET disabled=? WHERE id=?', [disabled, id]) }
      return store.getUser(id)
    },
    async setLocale(id, locale) {
      const value = locale === null ? null : localeChoice(locale)
      if (!await store.getUser(id)) throw appError('USER_NOT_FOUND', 404)
      await pool.query('UPDATE kb_users SET locale=? WHERE id=?', [value, String(id)])
      return store.getUser(id)
    },
    async noteSeenLocale(id, locale) {
      const value = seenChoice(locale)
      if (!value) return false
      const [result] = await pool.query('UPDATE kb_users SET seen_locale=? WHERE id=? AND (seen_locale IS NULL OR seen_locale<>?)', [value, String(id), value])
      return result.affectedRows > 0
    },

    async createToken(userId, label) {
      if (!await store.getUser(userId)) throw appError('USER_NOT_FOUND', 404)
      const token = secret(PERSONAL_PREFIX), id = randomUUID(), at = now(), name = optionalText(label, 80) ?? t(DEFAULT_LOCALE, 'auth.token.label')
      await pool.query('INSERT INTO kb_user_tokens (id,user_id,token_hash,label,created_at) VALUES (?,?,?,?,?)', [id, userId, hashSecret(token), name, at])
      return { id, label: name, createdAt: at, token }
    },
    async findToken(token) {
      if (!String(token ?? '').startsWith(PERSONAL_PREFIX)) return null
      const row = await one('SELECT t.id AS token_id, u.* FROM kb_user_tokens t JOIN kb_users u ON u.id=t.user_id WHERE t.token_hash=? AND t.revoked_at IS NULL', [hashSecret(token)])
      if (!row) return null
      await pool.query('UPDATE kb_user_tokens SET last_used_at=? WHERE id=?', [now(), row.token_id])
      return { tokenId: row.token_id, user: userRow(row) }
    },
    async tokenActive(userId, tokenId) {
      return Boolean(await one('SELECT id FROM kb_user_tokens WHERE id=? AND user_id=? AND revoked_at IS NULL', [tokenId, userId]))
    },
    async listTokens(userId) {
      return (await all('SELECT id,label,created_at,last_used_at FROM kb_user_tokens WHERE user_id=? AND revoked_at IS NULL ORDER BY created_at DESC', [userId]))
        .map(r => ({ id: r.id, label: r.label, createdAt: toDate(r.created_at), lastUsedAt: toDate(r.last_used_at) }))
    },
    async discardToken(userId, tokenId) {
      const [result] = await pool.query('UPDATE kb_user_tokens SET revoked_at=? WHERE id=? AND user_id=? AND revoked_at IS NULL', [now(), tokenId, userId])
      return result.affectedRows > 0
    },
    async revokeToken(userId, tokenId) {
      if (!await store.discardToken(userId, tokenId)) throw appError('TOKEN_NOT_FOUND', 404)
      return { revoked: true }
    },

    async consumedDevice(userId, code, state) {
      const hash = state === undefined ? hashSecret(code) : clientLoginHash(code, state)
      return Boolean(await one("SELECT id FROM kb_device_logins WHERE device_hash=? AND user_id=? AND status='consumed'", [hash, userId]))
    },
    async dropClientLogin(userId, code, state) {
      await pool.query('DELETE FROM kb_device_logins WHERE device_hash=? AND user_id=?', [clientLoginHash(code, state), userId])
    },
    async createDevice({ label, kind } = {}) {
      const type = deviceKind(kind), ttl = deviceTtl(type)
      const deviceCode = secret(DEVICE_PREFIX), at = now(), expires = new Date(at.getTime() + ttl)
      let code
      for (let i = 0; i < 5; i++) {
        code = userCode()
        if (!await one('SELECT id FROM kb_device_logins WHERE user_code=? AND expires_at>?', [code, at])) break
      }
      await pool.query('INSERT INTO kb_device_logins (id,device_hash,user_code,status,label,kind,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?)',
        [randomUUID(), hashSecret(deviceCode), code, 'pending', deviceLabel(label, type), type, at, expires])
      return { deviceCode, userCode: code, expiresIn: ttl / 1000, interval: POLL_INTERVAL_S }
    },
    async describeDevice(code) {
      const row = await one("SELECT user_code,label,kind,expires_at FROM kb_device_logins WHERE user_code=? AND kind<>'loopback' AND status='pending' AND expires_at>? ORDER BY created_at DESC LIMIT 1", [normalizeUserCode(code), now()])
      return row && { userCode: row.user_code, label: row.label, kind: deviceKind(row.kind), expiresAt: toDate(row.expires_at) }
    },
    async approveDevice(code, userId, stillValid) {
      const row = await one("SELECT id,status,kind,expires_at FROM kb_device_logins WHERE user_code=? AND kind<>'loopback' ORDER BY created_at DESC LIMIT 1", [normalizeUserCode(code)])
      if (!row || toDate(row.expires_at) <= now()) throw appError('DEVICE_CODE_EXPIRED', 404)
      if (row.status !== 'pending') throw appError('DEVICE_CODE_USED', 409)
      const [result] = await pool.query("UPDATE kb_device_logins SET status=?, user_id=? WHERE id=? AND status='pending'", [stillValid ? 'checking' : 'approved', userId, row.id])
      if (!result.affectedRows) throw appError('DEVICE_CODE_USED', 409)
      if (stillValid) {
        // Pollers cannot consume the approval until its browser session has been rechecked.
        await confirmIssued(stillValid, () => pool.query('DELETE FROM kb_device_logins WHERE id=?', [row.id]))
        const [approved] = await pool.query("UPDATE kb_device_logins SET status='approved' WHERE id=? AND status='checking'", [row.id])
        if (!approved.affectedRows) throw appError('SIGN_IN_NEEDED', 401)
      }
      return { approved: true, kind: deviceKind(row.kind) }
    },
    async createClientLogin(userId, state) {
      const code = secret(CLIENT_LOGIN_PREFIX), at = now()
      await pool.query('INSERT INTO kb_device_logins (id,device_hash,user_code,status,user_id,label,kind,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?)',
        [randomUUID(), clientLoginHash(code, state), userCode(), 'approved', userId, t(DEFAULT_LOCALE, 'auth.device.label.client'), LOOPBACK, at, new Date(at.getTime() + CLIENT_LOGIN_TTL_MS)])
      return { code, expiresIn: CLIENT_LOGIN_TTL_MS / 1000 }
    },
    /** The user a code was made for, once, and only with the state it was made for; null for anything else. */
    async redeemClientLogin(code, state) {
      const hash = clientLoginHash(String(code ?? ''), String(state ?? ''))
      // Only one caller can take it: the row goes from approved to consumed in one statement.
      const [claim] = await pool.query("UPDATE kb_device_logins SET status='consumed' WHERE device_hash=? AND kind='loopback' AND status='approved' AND expires_at>?", [hash, now()])
      if (!claim.affectedRows) return null
      const row = await one('SELECT user_id FROM kb_device_logins WHERE device_hash=?', [hash])
      return row ? store.getUser(row.user_id) : null
    },
    async pollDevice(deviceCode) {
      const row = await one("SELECT * FROM kb_device_logins WHERE device_hash=? AND kind<>'loopback'", [hashSecret(deviceCode)])
      if (!row) throw appError('DEVICE_CODE_INVALID', 404)
      if (toDate(row.expires_at) <= now() && row.status !== 'consumed') return { status: 'expired' }
      if (row.last_poll_at && now() - toDate(row.last_poll_at) < (POLL_INTERVAL_S * 1000) - 500) return { status: 'slow_down' }
      await pool.query('UPDATE kb_device_logins SET last_poll_at=? WHERE id=?', [now(), row.id])
      if (row.status === 'checking') return { status: 'pending' }
      if (row.status === 'pending' || row.status === 'consumed') return { status: row.status }
      // Only one poller can consume an approval, so a device code yields exactly one token.
      const [claim] = await pool.query("UPDATE kb_device_logins SET status='consumed' WHERE id=? AND status='approved'", [row.id])
      if (!claim.affectedRows) return { status: 'consumed' }
      // The desktop client is given a panel link by the route, never a personal token.
      if (deviceKind(row.kind) === 'client') return { status: 'approved', kind: 'client', user: await store.getUser(row.user_id) }
      const userId = row.user_id
      const issued = await store.createToken(userId, row.label)
      await confirmIssued(() => store.consumedDevice(userId, deviceCode), () => store.discardToken(userId, issued.id))
      return { status: 'approved', token: issued.token, tokenId: issued.id, user: await store.getUser(row.user_id) }
    },

    async listMembers(projectId) {
      const rows = await all(`SELECT m.*, u.name, u.enterprise FROM kb_project_members m LEFT JOIN kb_users u ON u.id=m.user_id WHERE m.project_id=?
        ORDER BY FIELD(m.role,'owner','member','viewer'), m.created_at`, [projectId])
      return rows.map(r => ({ projectId: r.project_id, userId: r.user_id, role: r.role, addedBy: r.added_by, createdAt: toDate(r.created_at), updatedAt: toDate(r.updated_at), user: { id: r.user_id, name: r.name, enterprise: r.enterprise } }))
    },
    async setMember(projectId, userId, memberRole, addedBy) {
      if (!await store.getUser(userId)) throw appError('PROJECT_MEMBER_NOT_SIGNED_IN', 404)
      const at = now()
      await pool.query(`INSERT INTO kb_project_members (project_id,user_id,role,added_by,created_at,updated_at) VALUES (?,?,?,?,?,?)
        ON DUPLICATE KEY UPDATE role=VALUES(role), updated_at=VALUES(updated_at)`, [projectId, userId, role(memberRole), optionalText(addedBy, 128), at, at])
      return { projectId, userId, role: memberRole }
    },
    async removeMember(projectId, userId) {
      const [result] = await pool.query('DELETE FROM kb_project_members WHERE project_id=? AND user_id=?', [projectId, userId])
      if (!result.affectedRows) throw appError('PROJECT_MEMBER_NOT_FOUND', 404)
      return { removed: true }
    },
    async roleOf(projectId, userId) { return (await one('SELECT role FROM kb_project_members WHERE project_id=? AND user_id=?', [projectId, userId]))?.role ?? null },
    async projectsOf(userId) { return (await all('SELECT project_id, role FROM kb_project_members WHERE user_id=?', [userId])).map(r => ({ projectId: r.project_id, role: r.role })) },
    async projectsOfUsers(userIds) {
      const out = new Map(userIds.map(id => [id, []]))
      if (!userIds.length) return out
      for (const r of await all('SELECT user_id, project_id, role FROM kb_project_members WHERE user_id IN (?)', [userIds])) out.get(r.user_id)?.push({ projectId: r.project_id, role: r.role })
      return out
    },

    async createInvite(projectId, { role: inviteRole, expiresInDays = 7, maxUses = null, createdBy } = {}) {
      const days = Number(expiresInDays)
      if (!Number.isInteger(days) || days < 1 || days > 90) throw appError('PROJECT_INVITE_DAYS_INVALID', 400, { min: 1, max: 90 })
      if (maxUses !== null && (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 500)) throw appError('PROJECT_INVITE_USES_INVALID', 400, { min: 1, max: 500 })
      const token = secret(INVITE_PREFIX, 24), id = randomUUID(), at = now(), expires = new Date(at.getTime() + days * 86400000), r = role(inviteRole ?? 'member')
      await pool.query('INSERT INTO kb_project_invites (id,token_hash,project_id,role,expires_at,max_uses,created_by,created_at) VALUES (?,?,?,?,?,?,?,?)',
        [id, hashSecret(token), projectId, r, expires, maxUses, optionalText(createdBy, 128), at])
      return { id, token, role: r, expiresAt: expires, maxUses }
    },
    async findInvite(token) {
      const row = await one('SELECT * FROM kb_project_invites WHERE token_hash=? AND revoked_at IS NULL AND expires_at>? AND (max_uses IS NULL OR used_count<max_uses)', [hashSecret(token), now()])
      return row && { id: row.id, projectId: row.project_id, role: row.role, expiresAt: toDate(row.expires_at) }
    },
    async acceptInvite(token, userId) {
      const connection = await pool.getConnection()
      try {
        await connection.beginTransaction()
        const [rows] = await connection.query('SELECT * FROM kb_project_invites WHERE token_hash=? FOR UPDATE', [hashSecret(token)])
        const row = rows[0]
        const currentTime = now()
        if (!row || row.revoked_at || toDate(row.expires_at) <= currentTime || (row.max_uses !== null && row.used_count >= row.max_uses)) {
          throw appError('INVITE_INVALID', 404)
        }
        const [userRows] = await connection.query('SELECT id FROM kb_users WHERE id=?', [userId])
        if (!userRows[0]) throw appError('PROJECT_MEMBER_NOT_SIGNED_IN', 404)
        const [memberResult] = await connection.query(`INSERT IGNORE INTO kb_project_members
          (project_id,user_id,role,added_by,created_at,updated_at) VALUES (?,?,?,?,?,?)`,
        [row.project_id, userId, row.role, `invite:${row.id}`, currentTime, currentTime])
        if (!memberResult.affectedRows) {
          const [members] = await connection.query('SELECT role FROM kb_project_members WHERE project_id=? AND user_id=?', [row.project_id, userId])
          await connection.commit()
          return { projectId: row.project_id, role: members[0]?.role ?? row.role }
        }
        await connection.query('UPDATE kb_project_invites SET used_count=used_count+1 WHERE id=?', [row.id])
        await connection.commit()
        return { projectId: row.project_id, role: row.role }
      } catch (error) {
        await connection.rollback().catch(() => {})
        throw error
      } finally {
        connection.release()
      }
    },
    async listInvites(projectId) {
      return (await all('SELECT * FROM kb_project_invites WHERE project_id=? AND revoked_at IS NULL AND expires_at>? ORDER BY created_at DESC', [projectId, now()]))
        .map(r => ({ id: r.id, role: r.role, expiresAt: toDate(r.expires_at), maxUses: r.max_uses, usedCount: r.used_count, createdBy: r.created_by, createdAt: toDate(r.created_at) }))
    },
    async revokeInvite(projectId, inviteId) {
      const [result] = await pool.query('UPDATE kb_project_invites SET revoked_at=? WHERE id=? AND project_id=? AND revoked_at IS NULL', [now(), inviteId, projectId])
      if (!result.affectedRows) throw appError('PROJECT_INVITE_NOT_FOUND', 404)
      return { revoked: true }
    },

    async createSystemClient({ name, readProjects = [], writeProjects = [] } = {}) {
      const clientName = systemName(name)
      if (await one('SELECT id FROM kb_system_clients WHERE name=?', [clientName])) throw appError('SYSTEM_KEY_NAME_TAKEN', 409)
      const id = randomBytes(4).toString('hex'), raw = randomBytes(32).toString('base64url'), at = now()
      await pool.query('INSERT INTO kb_system_clients (id,name,secret_hash,read_projects,write_projects,enabled,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)',
        [id, clientName, hashSecret(raw), JSON.stringify(projectList(readProjects)), JSON.stringify(projectList(writeProjects)), true, at, at])
      return { ...publicClient(clientRow(await one('SELECT * FROM kb_system_clients WHERE id=?', [id]))), key: `${SYSTEM_PREFIX}${id}_${raw}` }
    },
    async listSystemClients() { return (await all('SELECT * FROM kb_system_clients ORDER BY created_at')).map(r => publicClient(clientRow(r))) },
    async updateSystemClient(id, { readProjects, writeProjects, enabled } = {}) {
      if (!await one('SELECT id FROM kb_system_clients WHERE id=?', [id])) throw appError('SYSTEM_KEY_NOT_FOUND', 404)
      if (readProjects !== undefined) await pool.query('UPDATE kb_system_clients SET read_projects=? WHERE id=?', [JSON.stringify(projectList(readProjects)), id])
      if (writeProjects !== undefined) await pool.query('UPDATE kb_system_clients SET write_projects=? WHERE id=?', [JSON.stringify(projectList(writeProjects)), id])
      if (enabled !== undefined) { if (typeof enabled !== 'boolean') throw appError('SYSTEM_KEY_ENABLED_INVALID'); await pool.query('UPDATE kb_system_clients SET enabled=? WHERE id=?', [enabled, id]) }
      await pool.query('UPDATE kb_system_clients SET updated_at=? WHERE id=?', [now(), id])
      return publicClient(clientRow(await one('SELECT * FROM kb_system_clients WHERE id=?', [id])))
    },
    async rotateSystemClient(id) {
      const row = await one('SELECT * FROM kb_system_clients WHERE id=?', [id]); if (!row) throw appError('SYSTEM_KEY_NOT_FOUND', 404)
      const raw = randomBytes(32).toString('base64url'), at = now()
      await pool.query('UPDATE kb_system_clients SET previous_secret_hash=secret_hash, previous_expires_at=?, secret_hash=?, updated_at=? WHERE id=?',
        [new Date(at.getTime() + ROTATION_GRACE_MS), hashSecret(raw), at, id])
      return { ...publicClient(clientRow(await one('SELECT * FROM kb_system_clients WHERE id=?', [id]))), key: `${SYSTEM_PREFIX}${id}_${raw}` }
    },
    async findSystemClient(key) {
      const parsed = parseSystemKey(key); if (!parsed) return null
      const row = clientRow(await one('SELECT * FROM kb_system_clients WHERE id=? AND enabled=TRUE', [parsed.id]))
      if (!row) return null
      const current = sameHash(row.secretHash, parsed.secretHash)
      const previous = row.previousSecretHash && row.previousExpiresAt > now() && sameHash(row.previousSecretHash, parsed.secretHash)
      if (!current && !previous) return null
      await pool.query('UPDATE kb_system_clients SET last_used_at=? WHERE id=?', [now(), row.id])
      return publicClient(row)
    },
  }
  return store
}

export const canRead = (client, projectId) => inList(client.readProjects, projectId) || inList(client.writeProjects, projectId)
export const canWrite = (client, projectId) => inList(client.writeProjects, projectId)
