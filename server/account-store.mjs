import { createHash, randomBytes } from 'node:crypto'
import { appError } from './i18n/index.mjs'

/**
 * Local accounts: how a person signs in to this instance without anyone else's login service.
 * - kb_user_credentials: one row per person who has a login name (and, once set, a password hash). Login names and
 *   e-mail addresses are unique; both are kept in lower case.
 * - kb_user_oidc: which person an identity provider's (issuer, subject) pair belongs to.
 * - kb_password_links: one-time links to set a password (a new account, or one an administrator reset). Only the
 *   SHA-256 of a link's secret is kept, as for every other secret here.
 * The person themselves stays in kb_users (identity-store.mjs); nothing here decides what they may open.
 */
export const PASSWORD_LINK_PREFIX = 'zyp_', PASSWORD_LINK_TTL_MS = 3 * 24 * 60 * 60 * 1000
const hash = value => createHash('sha256').update(String(value)).digest('hex')
const now = () => new Date()
const toDate = value => value ? new Date(value) : null

/** A login name as it is stored and compared: NFKC, trimmed, lower case. */
export const normalizeLogin = value => String(value ?? '').normalize('NFKC').trim().toLowerCase()
const LOGIN = /^[\p{L}\p{N}][\p{L}\p{N}._@+-]{1,127}$/u
const EMAIL = /^[^@\s]{1,64}@[^@\s]+\.[^@\s]{2,}$/
export const looksLikeEmail = value => EMAIL.test(String(value ?? '')) && String(value).length <= 254

/** Checks a login name someone chose; says why it will not do. */
export function checkLogin(value) {
  const login = normalizeLogin(value)
  if (!LOGIN.test(login)) throw appError('LOGIN_NAME_INVALID')
  return login
}
export function checkEmail(value) {
  const email = normalizeLogin(value)
  if (!looksLikeEmail(email)) throw appError('EMAIL_INVALID')
  return email
}
/** A new person's id: never their login name, which they or an administrator may change. */
export const newUserId = () => `u${randomBytes(8).toString('hex')}`

const credentialView = row => row && ({ userId: row.userId, login: row.login, email: row.email ?? null, passwordHash: row.passwordHash ?? null, mustChange: Boolean(row.mustChange), createdAt: row.createdAt, updatedAt: row.updatedAt, passwordChangedAt: row.passwordChangedAt ?? null })
/** What an administrator's page may see of a credential: never the hash. */
export const publicCredential = row => row ? { login: row.login, email: row.email ?? null, hasPassword: Boolean(row.passwordHash), mustChangePassword: Boolean(row.mustChange) } : null

export async function migrateAccounts(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_user_credentials (
    user_id VARCHAR(128) NOT NULL PRIMARY KEY, login VARCHAR(128) NOT NULL, email VARCHAR(254) NULL,
    password_hash VARCHAR(255) NULL, must_change BOOLEAN NOT NULL DEFAULT FALSE,
    created_at DATETIME(3) NOT NULL, updated_at DATETIME(3) NOT NULL, password_changed_at DATETIME(3) NULL,
    UNIQUE KEY uq_kb_user_credentials_login (login), UNIQUE KEY uq_kb_user_credentials_email (email)) CHARACTER SET utf8mb4`)
  // Issuer and subject are compared exactly, as the provider wrote them: a binary collation.
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_user_oidc (
    issuer VARCHAR(255) NOT NULL, subject VARCHAR(255) NOT NULL, user_id VARCHAR(128) NOT NULL, email VARCHAR(254) NULL,
    created_at DATETIME(3) NOT NULL, last_login_at DATETIME(3) NOT NULL,
    PRIMARY KEY (issuer, subject), INDEX idx_kb_user_oidc_user (user_id)) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`)
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_password_links (
    token_hash CHAR(64) NOT NULL PRIMARY KEY, user_id VARCHAR(128) NOT NULL, created_by VARCHAR(128) NULL,
    created_at DATETIME(3) NOT NULL, expires_at DATETIME(3) NOT NULL, used_at DATETIME(3) NULL,
    INDEX idx_kb_password_links_user (user_id)) CHARACTER SET utf8mb4`)
}

const taken = what => appError(what === 'email' ? 'EMAIL_TAKEN' : 'LOGIN_NAME_TAKEN', 409)

/** Memory implementation for tests; the reference for the MySQL store below. `identity` is the memory identity store. */
export function createMemoryAccountStore({ identity }) {
  const credentials = new Map(), oidc = new Map(), links = new Map()
  const byLogin = login => [...credentials.values()].find(c => c.login === login)
  const byEmail = email => email ? [...credentials.values()].find(c => c.email === email) : undefined
  const oidcKey = (issuer, subject) => `${issuer}\u0000${subject}`
  const store = {
    /** A new person with a login name, and a password hash or none yet. Login name and e-mail must be free. */
    async createAccount({ id = newUserId(), login, email = null, name, passwordHash = null, mustChange = false, isAdmin = false, nameSource = 'manual' }) {
      if (byLogin(login) || byEmail(login)) throw taken('login')
      if (email && (byEmail(email) || byLogin(email))) throw taken('email')
      const user = await identity.createUser({ id, name, isAdmin, nameSource })
      const at = now()
      credentials.set(user.id, { userId: user.id, login, email, passwordHash, mustChange, createdAt: at, updatedAt: at, passwordChangedAt: passwordHash ? at : null })
      return user
    },
    /** A login name for someone who has none yet (a person from before local accounts, or one an identity provider made). */
    async addCredential(userId, { login, email = null }) {
      if (credentials.has(userId)) throw appError('LOGIN_NAME_EXISTS', 409)
      if (byLogin(login) || byEmail(login)) throw taken('login')
      if (email && (byEmail(email) || byLogin(email))) throw taken('email')
      const at = now()
      credentials.set(userId, { userId, login, email, passwordHash: null, mustChange: false, createdAt: at, updatedAt: at, passwordChangedAt: null })
      return credentialView(credentials.get(userId))
    },
    /** By login name, or by e-mail address: people type either. */
    async findByLogin(login) { return credentialView(byLogin(login) ?? byEmail(login)) ?? null },
    async findByEmail(email) { return credentialView(byEmail(email)) ?? null },
    async credentialOf(userId) { return credentialView(credentials.get(String(userId))) ?? null },
    async credentialsOf(userIds) { return new Map(userIds.filter(id => credentials.has(id)).map(id => [id, credentialView(credentials.get(id))])) },
    async setPassword(userId, passwordHash, { mustChange = false } = {}) {
      const row = credentials.get(userId)
      if (!row) throw appError('LOGIN_NAME_MISSING', 404)
      Object.assign(row, { passwordHash, mustChange, updatedAt: now(), passwordChangedAt: now() })
    },
    /** Only when the stored hash is still `expected`: a password changed in between is not overwritten by a rehash. */
    async rehash(userId, expected, passwordHash) {
      const row = credentials.get(userId)
      if (row?.passwordHash === expected) Object.assign(row, { passwordHash, updatedAt: now() })
    },
    async setMustChange(userId, mustChange) {
      const row = credentials.get(userId)
      if (!row?.passwordHash) throw appError('PASSWORD_MISSING', 409)
      Object.assign(row, { mustChange: Boolean(mustChange), updatedAt: now() })
    },

    /** A one-time link to set a password, good for `ttlMs`; any earlier unused link for the person stops working. */
    async createPasswordLink(userId, { ttlMs = PASSWORD_LINK_TTL_MS, createdBy = null } = {}) {
      if (!credentials.has(userId)) throw appError('LOGIN_NAME_MISSING', 404)
      for (const link of links.values()) if (link.userId === userId && !link.usedAt) link.usedAt = now()
      const token = `${PASSWORD_LINK_PREFIX}${randomBytes(24).toString('base64url')}`, at = now()
      links.set(hash(token), { userId, createdBy, createdAt: at, expiresAt: new Date(at.getTime() + ttlMs), usedAt: null })
      return { token, expiresAt: links.get(hash(token)).expiresAt }
    },
    async describePasswordLink(token) {
      const link = links.get(hash(token))
      if (!link || link.usedAt || link.expiresAt <= now()) return null
      return { userId: link.userId, login: credentials.get(link.userId)?.login ?? null, expiresAt: link.expiresAt }
    },
    /** Sets the password and uses the link up, once: of two at the same time only one gets the user id back. */
    async usePasswordLink(token, passwordHash) {
      const link = links.get(hash(token))
      if (!link || link.usedAt || link.expiresAt <= now()) return null
      link.usedAt = now()
      await store.setPassword(link.userId, passwordHash, { mustChange: false })
      return link.userId
    },

    async findOidc(issuer, subject) { return oidc.get(oidcKey(issuer, subject))?.userId ?? null },
    async bindOidc(issuer, subject, userId, email = null) {
      const key = oidcKey(issuer, subject)
      const existing = oidc.get(key)
      if (existing && existing.userId !== userId) throw appError('OIDC_ALREADY_BOUND', 409)
      // As in MySQL: a binding once made is kept as it was made.
      oidc.set(key, existing ? { ...existing, lastLoginAt: now() } : { issuer, subject, userId, email, createdAt: now(), lastLoginAt: now() })
    },
    async touchOidc(issuer, subject) { const row = oidc.get(oidcKey(issuer, subject)); if (row) row.lastLoginAt = now() },
    async oidcOf(userIds) {
      const out = new Map()
      for (const row of oidc.values()) if (userIds.includes(row.userId)) out.set(row.userId, [...(out.get(row.userId) ?? []), { issuer: row.issuer, email: row.email }])
      return out
    },
  }
  return store
}

/** MySQL implementation with the same contract. */
export function createAccountStore(pool) {
  const row = r => r && credentialView({ userId: r.user_id, login: r.login, email: r.email, passwordHash: r.password_hash, mustChange: r.must_change, createdAt: toDate(r.created_at), updatedAt: toDate(r.updated_at), passwordChangedAt: toDate(r.password_changed_at) })
  const one = async (sql, args) => (await pool.query(sql, args))[0][0] ?? null
  const duplicate = error => error?.code === 'ER_DUP_ENTRY' ? taken(/email/i.test(error.message) ? 'email' : 'login') : error
  // A login name may not be anyone's e-mail address either, and the other way round: people sign in with either.
  const clash = async (connection, login, email) => {
    const [rows] = await connection.query('SELECT login, email FROM kb_user_credentials WHERE login IN (?) OR email IN (?) LIMIT 1', [[login, email ?? login], [login, email ?? login]])
    if (rows[0]) throw taken(rows[0].login === login || rows[0].email === login ? 'login' : 'email')
  }
  const getUser = async id => {
    const r = await one('SELECT * FROM kb_users WHERE id=?', [id])
    return r && { id: r.id, name: r.name, nameSource: ['login', 'manual'].includes(r.name_source) ? r.name_source : null, enterprise: r.enterprise, isAdmin: Boolean(r.is_admin), disabled: Boolean(r.disabled), createdAt: toDate(r.created_at), lastLoginAt: toDate(r.last_login_at) }
  }
  const store = {
    async createAccount({ id = newUserId(), login, email = null, name, passwordHash = null, mustChange = false, isAdmin = false, nameSource = 'manual' }) {
      const connection = await pool.getConnection(), at = now()
      try {
        await connection.beginTransaction()
        await clash(connection, login, email)
        await connection.query('INSERT INTO kb_users (id,name,name_source,enterprise,is_admin,disabled,created_at,last_login_at) VALUES (?,?,?,NULL,?,FALSE,?,?)', [id, name, nameSource, isAdmin === true, at, at])
        await connection.query('INSERT INTO kb_user_credentials (user_id,login,email,password_hash,must_change,created_at,updated_at,password_changed_at) VALUES (?,?,?,?,?,?,?,?)',
          [id, login, email, passwordHash, Boolean(mustChange), at, at, passwordHash ? at : null])
        await connection.commit()
      } catch (error) {
        await connection.rollback().catch(() => {})
        throw duplicate(error)
      } finally { connection.release() }
      return getUser(id)
    },
    async addCredential(userId, { login, email = null }) {
      const connection = await pool.getConnection(), at = now()
      try {
        await connection.beginTransaction()
        const [mine] = await connection.query('SELECT user_id FROM kb_user_credentials WHERE user_id=? FOR UPDATE', [userId])
        if (mine[0]) throw appError('LOGIN_NAME_EXISTS', 409)
        await clash(connection, login, email)
        await connection.query('INSERT INTO kb_user_credentials (user_id,login,email,password_hash,must_change,created_at,updated_at) VALUES (?,?,?,NULL,FALSE,?,?)', [userId, login, email, at, at])
        await connection.commit()
      } catch (error) {
        await connection.rollback().catch(() => {})
        throw duplicate(error)
      } finally { connection.release() }
      return store.credentialOf(userId)
    },
    async findByLogin(login) { return row(await one('SELECT * FROM kb_user_credentials WHERE login=? OR email=? ORDER BY login=? DESC LIMIT 1', [login, login, login])) },
    async findByEmail(email) { return row(await one('SELECT * FROM kb_user_credentials WHERE email=?', [email])) },
    async credentialOf(userId) { return row(await one('SELECT * FROM kb_user_credentials WHERE user_id=?', [String(userId)])) },
    async credentialsOf(userIds) {
      if (!userIds.length) return new Map()
      const [rows] = await pool.query('SELECT * FROM kb_user_credentials WHERE user_id IN (?)', [userIds])
      return new Map(rows.map(r => [r.user_id, row(r)]))
    },
    async setPassword(userId, passwordHash, { mustChange = false } = {}) {
      const at = now()
      const [result] = await pool.query('UPDATE kb_user_credentials SET password_hash=?, must_change=?, updated_at=?, password_changed_at=? WHERE user_id=?', [passwordHash, Boolean(mustChange), at, at, userId])
      if (!result.affectedRows) throw appError('LOGIN_NAME_MISSING', 404)
    },
    async rehash(userId, expected, passwordHash) {
      await pool.query('UPDATE kb_user_credentials SET password_hash=?, updated_at=? WHERE user_id=? AND password_hash=?', [passwordHash, now(), userId, expected])
    },
    async setMustChange(userId, mustChange) {
      const [result] = await pool.query('UPDATE kb_user_credentials SET must_change=?, updated_at=? WHERE user_id=? AND password_hash IS NOT NULL', [Boolean(mustChange), now(), userId])
      if (!result.affectedRows) throw appError('PASSWORD_MISSING', 409)
    },

    async createPasswordLink(userId, { ttlMs = PASSWORD_LINK_TTL_MS, createdBy = null } = {}) {
      if (!await store.credentialOf(userId)) throw appError('LOGIN_NAME_MISSING', 404)
      const at = now(), token = `${PASSWORD_LINK_PREFIX}${randomBytes(24).toString('base64url')}`, expires = new Date(at.getTime() + ttlMs)
      await pool.query('UPDATE kb_password_links SET used_at=? WHERE user_id=? AND used_at IS NULL', [at, userId])
      await pool.query('INSERT INTO kb_password_links (token_hash,user_id,created_by,created_at,expires_at) VALUES (?,?,?,?,?)', [hash(token), userId, createdBy, at, expires])
      // Old rows are of no use to anyone.
      await pool.query('DELETE FROM kb_password_links WHERE expires_at < ?', [new Date(at.getTime() - 30 * 24 * 60 * 60 * 1000)]).catch(() => {})
      return { token, expiresAt: expires }
    },
    async describePasswordLink(token) {
      const r = await one('SELECT l.user_id, l.expires_at, c.login FROM kb_password_links l LEFT JOIN kb_user_credentials c ON c.user_id=l.user_id WHERE l.token_hash=? AND l.used_at IS NULL AND l.expires_at>?', [hash(token), now()])
      return r && { userId: r.user_id, login: r.login ?? null, expiresAt: toDate(r.expires_at) }
    },
    async usePasswordLink(token, passwordHash) {
      const connection = await pool.getConnection(), at = now()
      try {
        await connection.beginTransaction()
        const [taken] = await connection.query('UPDATE kb_password_links SET used_at=? WHERE token_hash=? AND used_at IS NULL AND expires_at>?', [at, hash(token), at])
        if (!taken.affectedRows) { await connection.rollback(); return null }
        const [[link]] = await connection.query('SELECT user_id FROM kb_password_links WHERE token_hash=?', [hash(token)])
        await connection.query('UPDATE kb_user_credentials SET password_hash=?, must_change=FALSE, updated_at=?, password_changed_at=? WHERE user_id=?', [passwordHash, at, at, link.user_id])
        await connection.commit()
        return link.user_id
      } catch (error) {
        await connection.rollback().catch(() => {})
        throw error
      } finally { connection.release() }
    },

    async findOidc(issuer, subject) { return (await one('SELECT user_id FROM kb_user_oidc WHERE issuer=? AND subject=?', [issuer, subject]))?.user_id ?? null },
    async bindOidc(issuer, subject, userId, email = null) {
      const at = now()
      await pool.query('INSERT IGNORE INTO kb_user_oidc (issuer,subject,user_id,email,created_at,last_login_at) VALUES (?,?,?,?,?,?)', [issuer, subject, userId, email, at, at])
      const bound = await store.findOidc(issuer, subject)
      if (bound !== userId) throw appError('OIDC_ALREADY_BOUND', 409)
    },
    async touchOidc(issuer, subject) { await pool.query('UPDATE kb_user_oidc SET last_login_at=? WHERE issuer=? AND subject=?', [now(), issuer, subject]) },
    async oidcOf(userIds) {
      const out = new Map()
      if (!userIds.length) return out
      const [rows] = await pool.query('SELECT user_id, issuer, email FROM kb_user_oidc WHERE user_id IN (?)', [userIds])
      for (const r of rows) out.set(r.user_id, [...(out.get(r.user_id) ?? []), { issuer: r.issuer, email: r.email }])
      return out
    },
  }
  return store
}
