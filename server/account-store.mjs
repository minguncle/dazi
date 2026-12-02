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
// DATETIME(3) is also the password revision. Distinct writes under the row lock must advance it even within one millisecond.
const nextChange = previous => new Date(Math.max(Date.now(), Number(previous) + 1))
// Hash callers use the original compare-and-set contract. A login snapshot also survives a transparent rehash.
const passwordMatches = (expected, hash, changedAt, mustChange) => typeof expected === 'string'
  ? expected === hash
  : Number(expected.passwordChangedAt) === Number(changedAt) && expected.mustChange === Boolean(mustChange)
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

const credentialView = row => row && ({ userId: row.userId, login: row.login, email: row.email ?? null, emailSource: row.emailSource ?? null, passwordHash: row.passwordHash ?? null, mustChange: Boolean(row.mustChange), createdAt: row.createdAt, updatedAt: row.updatedAt, passwordChangedAt: row.passwordChangedAt ?? null })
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
  // Only the first upgrade from untracked email sources retires outstanding legacy password links.
  const column = "SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='kb_user_credentials' AND COLUMN_NAME='email_source'"
  const [columns] = await pool.query(column)
  if (columns.length) return
  // Keep the old schema until cleanup succeeds, so a failed startup can retry.
  // Another instance may have upgraded the schema since the initial check.
  await pool.query(`UPDATE kb_password_links SET used_at=NOW(3) WHERE used_at IS NULL AND NOT EXISTS (${column})`)
  try {
    await pool.query('ALTER TABLE kb_user_credentials ADD COLUMN email_source VARCHAR(16) NULL')
  } catch (error) {
    if (error.code === 'ER_DUP_FIELDNAME') return
    throw error
  }
}

const trustedEmail = (storedEmail, source, email) => Boolean(email && storedEmail === email && ['admin', 'oidc'].includes(source))
const taken = what => appError(what === 'email' ? 'EMAIL_TAKEN' : 'LOGIN_NAME_TAKEN', 409)

/** Memory implementation for tests; the reference for the MySQL store below. `identity` is the memory identity store. */
export function createMemoryAccountStore({ identity }) {
  const credentials = new Map(), oidc = new Map(), links = new Map()
  const byLogin = login => [...credentials.values()].find(c => c.login === login)
  const byEmail = email => email ? [...credentials.values()].find(c => c.email === email) : undefined
  function invalidateLinks(userId) {
    let count = 0
    for (const link of links.values()) if (link.userId === userId && !link.usedAt) {
      link.usedAt = now()
      count++
    }
    return count
  }
  const provisioning = new Map()
  const oidcKey = (issuer, subject) => `${issuer}\u0000${subject}`
  /** A new person with a login name, and a password hash or none yet. Login name and e-mail must be free. */
  async function createAccount({ id = newUserId(), login, email = null, emailSource = null, name, passwordHash = null, mustChange = false, isAdmin = false, nameSource = 'manual' }, binding = null) {
    if (byLogin(login) || byEmail(login)) throw taken('login')
    if (email && (byEmail(email) || byLogin(email))) throw taken('email')
    const user = await identity.createUser({ id, name, isAdmin, nameSource })
    const at = new Date(user.createdAt)
    credentials.set(user.id, { userId: user.id, login, email, emailSource, passwordHash, mustChange, createdAt: at, updatedAt: at, passwordChangedAt: passwordHash ? at : null })
    if (binding) oidc.set(oidcKey(binding.issuer, binding.subject), { ...binding, userId: user.id, createdAt: at, lastLoginAt: at })
    return user
  }
  const store = {
    createAccount,
    async createOidcAccount(issuer, subject, email, input) {
      const key = oidcKey(issuer, subject)
      const bound = oidc.get(key)
      if (bound) return { user: await identity.getUser(bound.userId), created: false }
      const pending = provisioning.get(key)
      if (pending) {
        await pending.catch(() => {})
        return store.createOidcAccount(issuer, subject, email, input)
      }
      const creation = createAccount(input, { issuer, subject, email })
      provisioning.set(key, creation)
      try { return { user: await creation, created: true } } finally { provisioning.delete(key) }
    },
    /** A login name for someone who has none yet (a person from before local accounts, or one an identity provider made). */
    async addCredential(userId, { login, email = null, emailSource = null }) {
      if (credentials.has(userId)) throw appError('LOGIN_NAME_EXISTS', 409)
      if (byLogin(login) || byEmail(login)) throw taken('login')
      if (email && (byEmail(email) || byLogin(email))) throw taken('email')
      const at = now()
      credentials.set(userId, { userId, login, email, emailSource, passwordHash: null, mustChange: false, createdAt: at, updatedAt: at, passwordChangedAt: null })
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
      invalidateLinks(userId)
      const at = nextChange(row.passwordChangedAt)
      Object.assign(row, { passwordHash, mustChange, updatedAt: at, passwordChangedAt: at })
      return at
    },
    async setPasswordIf(userId, expected, passwordHash) {
      const row = credentials.get(userId)
      if (!row || !passwordMatches(expected, row.passwordHash, row.passwordChangedAt, row.mustChange)) return false
      const changedAt = await store.setPassword(userId, passwordHash)
      return typeof expected === 'string' ? true : changedAt
    },
    /** Only when the stored hash is still `expected`: a password changed in between is not overwritten by a rehash. */
    async rehash(userId, expected, passwordHash) {
      const row = credentials.get(userId)
      if (row?.passwordHash === expected) Object.assign(row, { passwordHash, updatedAt: now() })
    },
    async setMustChange(userId, mustChange) {
      const row = credentials.get(userId)
      if (!row?.passwordHash) throw appError('PASSWORD_MISSING', 409)
      invalidateLinks(userId)
      Object.assign(row, { mustChange: Boolean(mustChange), updatedAt: now() })
    },

    /** A one-time link to set a password, good for `ttlMs`; any earlier unused link for the person stops working. */
    async createPasswordLink(userId, { ttlMs = PASSWORD_LINK_TTL_MS, createdBy = null } = {}) {
      if (!credentials.has(userId)) throw appError('LOGIN_NAME_MISSING', 404)
      invalidateLinks(userId)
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
    async usePasswordLink(token, passwordHash, { withChangeTime = false } = {}) {
      const link = links.get(hash(token))
      if (!link || link.usedAt || link.expiresAt <= now()) return null
      link.usedAt = now()
      const changedAt = await store.setPassword(link.userId, passwordHash)
      return withChangeTime ? { userId: link.userId, changedAt } : link.userId
    },

    async promoteToAdmin(userId, passwordHash, endSessions) {
      const links = invalidateLinks(userId)
      let bindings = 0
      for (const [key, binding] of oidc) if (binding.userId === userId) { oidc.delete(key); bindings++ }
      credentials.get(userId).emailSource = null
      await store.setPassword(userId, passwordHash)
      let tokens = await identity.clearPromotedLogins(userId)
      await endSessions(userId)
      await identity.updateUser(userId, { isAdmin: true, disabled: false })
      await endSessions(userId)
      tokens += await identity.clearPromotedLogins(userId)
      // A device approval could issue a panel ticket during the preceding cleanup.
      await endSessions(userId)
      return { tokens, bindings, links }
    },
    async findOidc(issuer, subject) { return oidc.get(oidcKey(issuer, subject))?.userId ?? null },
    async bindOidc(issuer, subject, userId, email = null, { requireTrustedEmail = false } = {}) {
      const key = oidcKey(issuer, subject)
      const pending = provisioning.get(key)
      if (pending) await pending.catch(() => {})
      const credential = credentials.get(userId)
      if (requireTrustedEmail && !trustedEmail(credential?.email, credential?.emailSource, email)) return false
      const existing = oidc.get(key)
      if (existing && existing.userId !== userId) throw appError('OIDC_ALREADY_BOUND', 409)
      // As in MySQL: a binding once made is kept as it was made.
      oidc.set(key, existing ? { ...existing, lastLoginAt: now() } : { issuer, subject, userId, email, createdAt: now(), lastLoginAt: now() })
      return true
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
  const row = r => r && credentialView({ userId: r.user_id, login: r.login, email: r.email, emailSource: r.email_source, passwordHash: r.password_hash, mustChange: r.must_change, createdAt: toDate(r.created_at), updatedAt: toDate(r.updated_at), passwordChangedAt: toDate(r.password_changed_at) })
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
  async function withCredential(userId, work) {
    const connection = await pool.getConnection()
    try {
      await connection.beginTransaction()
      const [[row]] = await connection.query('SELECT user_id,email,email_source,password_hash,password_changed_at,must_change FROM kb_user_credentials WHERE user_id=? FOR UPDATE', [userId])
      if (!row) throw appError('LOGIN_NAME_MISSING', 404)
      const result = await work(connection, row)
      await connection.commit()
      return result
    } catch (error) {
      await connection.rollback()
      throw error
    } finally { connection.release() }
  }
  const invalidateLinks = async (connection, userId) => {
    const [result] = await connection.query('UPDATE kb_password_links SET used_at=? WHERE user_id=? AND used_at IS NULL', [now(), userId])
    return result.affectedRows
  }
  async function writePassword(connection, row, passwordHash, mustChange) {
    const userId = row.user_id, at = nextChange(toDate(row.password_changed_at))
    await connection.query('UPDATE kb_user_credentials SET password_hash=?, must_change=?, updated_at=?, password_changed_at=? WHERE user_id=?', [passwordHash, mustChange, at, at, userId])
    return { changedAt: at, links: await invalidateLinks(connection, userId) }
  }
  async function createAccount({ id = newUserId(), login, email = null, emailSource = null, name, passwordHash = null, mustChange = false, isAdmin = false, nameSource = 'manual' }, binding = null) {
    const connection = await pool.getConnection(), at = now()
    try {
      await connection.beginTransaction()
      if (binding) await connection.query('INSERT INTO kb_user_oidc (issuer,subject,user_id,email,created_at,last_login_at) VALUES (?,?,?,?,?,?)',
        [binding.issuer, binding.subject, id, binding.email, at, at])
      await clash(connection, login, email)
      await connection.query('INSERT INTO kb_users (id,name,name_source,enterprise,is_admin,disabled,created_at,last_login_at) VALUES (?,?,?,NULL,?,FALSE,?,?)', [id, name, nameSource, isAdmin === true, at, at])
      await connection.query('INSERT INTO kb_user_credentials (user_id,login,email,email_source,password_hash,must_change,created_at,updated_at,password_changed_at) VALUES (?,?,?,?,?,?,?,?,?)',
        [id, login, email, emailSource, passwordHash, Boolean(mustChange), at, at, passwordHash ? at : null])
      await connection.commit()
    } catch (error) {
      await connection.rollback().catch(() => {})
      throw duplicate(error)
    } finally { connection.release() }
    return getUser(id)
  }
  const store = {
    createAccount,
    async createOidcAccount(issuer, subject, email, input) {
      try {
        return { user: await createAccount(input, { issuer, subject, email }), created: true }
      } catch (error) {
        if (error.statusCode !== 409) throw error
        // The failed transaction has rolled back and released its connection. Read the winner's commit.
        const bound = await store.findOidc(issuer, subject)
        if (bound) return { user: await getUser(bound), created: false }
        throw error
      }
    },
    async addCredential(userId, { login, email = null, emailSource = null }) {
      const connection = await pool.getConnection(), at = now()
      try {
        await connection.beginTransaction()
        const [mine] = await connection.query('SELECT user_id FROM kb_user_credentials WHERE user_id=? FOR UPDATE', [userId])
        if (mine[0]) throw appError('LOGIN_NAME_EXISTS', 409)
        await clash(connection, login, email)
        await connection.query('INSERT INTO kb_user_credentials (user_id,login,email,email_source,password_hash,must_change,created_at,updated_at) VALUES (?,?,?,?,NULL,FALSE,?,?)', [userId, login, email, emailSource, at, at])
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
      await withCredential(userId, (connection, row) => writePassword(connection, row, passwordHash, mustChange))
    },
    async setPasswordIf(userId, expected, passwordHash) {
      return withCredential(userId, async (connection, row) => {
        if (!passwordMatches(expected, row.password_hash, toDate(row.password_changed_at), row.must_change)) return false
        const { changedAt } = await writePassword(connection, row, passwordHash, false)
        return typeof expected === 'string' ? true : changedAt
      })
    },
    async rehash(userId, expected, passwordHash) {
      await pool.query('UPDATE kb_user_credentials SET password_hash=?, updated_at=? WHERE user_id=? AND password_hash=?', [passwordHash, now(), userId, expected])
    },
    async setMustChange(userId, mustChange) {
      await withCredential(userId, async connection => {
        const [result] = await connection.query('UPDATE kb_user_credentials SET must_change=?, updated_at=? WHERE user_id=? AND password_hash IS NOT NULL', [Boolean(mustChange), now(), userId])
        if (!result.affectedRows) throw appError('PASSWORD_MISSING', 409)
        await invalidateLinks(connection, userId)
      })
    },

    async createPasswordLink(userId, { ttlMs = PASSWORD_LINK_TTL_MS, createdBy = null } = {}) {
      const at = now(), token = `${PASSWORD_LINK_PREFIX}${randomBytes(24).toString('base64url')}`, expires = new Date(at.getTime() + ttlMs)
      await withCredential(userId, async connection => {
        await invalidateLinks(connection, userId)
        await connection.query('INSERT INTO kb_password_links (token_hash,user_id,created_by,created_at,expires_at) VALUES (?,?,?,?,?)', [hash(token), userId, createdBy, at, expires])
      })
      // Old rows are of no use to anyone.
      await pool.query('DELETE FROM kb_password_links WHERE expires_at < ?', [new Date(at.getTime() - 30 * 24 * 60 * 60 * 1000)]).catch(() => {})
      return { token, expiresAt: expires }
    },
    async describePasswordLink(token) {
      const r = await one('SELECT l.user_id, l.expires_at, c.login FROM kb_password_links l LEFT JOIN kb_user_credentials c ON c.user_id=l.user_id WHERE l.token_hash=? AND l.used_at IS NULL AND l.expires_at>?', [hash(token), now()])
      return r && { userId: r.user_id, login: r.login ?? null, expiresAt: toDate(r.expires_at) }
    },
    async usePasswordLink(token, passwordHash, { withChangeTime = false } = {}) {
      const tokenHash = hash(token)
      const link = await one('SELECT user_id FROM kb_password_links WHERE token_hash=?', [tokenHash])
      if (!link) return null
      return withCredential(link.user_id, async (connection, row) => {
        const [[usable]] = await connection.query('SELECT token_hash FROM kb_password_links WHERE token_hash=? AND used_at IS NULL AND expires_at>? FOR UPDATE', [tokenHash, now()])
        if (!usable) return null
        const { changedAt } = await writePassword(connection, row, passwordHash, false)
        return withChangeTime ? { userId: link.user_id, changedAt } : link.user_id
      })
    },
    async promoteToAdmin(userId, passwordHash) {
      const clearLogins = async db => {
        await db.query('DELETE FROM kb_panel_sessions WHERE user_id=?', [userId])
        await db.query('DELETE FROM kb_device_logins WHERE user_id=?', [userId])
        const [tokens] = await db.query('UPDATE kb_user_tokens SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL', [now(), userId])
        return tokens.affectedRows
      }
      const revoked = await withCredential(userId, async (connection, row) => {
        const { links } = await writePassword(connection, row, passwordHash, false)
        const [bindings] = await connection.query('DELETE FROM kb_user_oidc WHERE user_id=?', [userId])
        // An old asserted address must not re-establish a binding after promotion.
        await connection.query('UPDATE kb_user_credentials SET email_source=NULL WHERE user_id=?', [userId])
        // Existing sessions lose access atomically with the privilege change.
        const tokens = await clearLogins(connection)
        await connection.query('UPDATE kb_users SET is_admin=TRUE, disabled=FALSE WHERE id=?', [userId])
        return { tokens, bindings: bindings.affectedRows, links }
      })
      // Catch credentials issued while the promotion transaction was committing.
      revoked.tokens += await clearLogins(pool)
      // A device approval could issue a panel ticket during the preceding cleanup.
      await pool.query('DELETE FROM kb_panel_sessions WHERE user_id=?', [userId])
      return revoked
    },

    async findOidc(issuer, subject) { return (await one('SELECT user_id FROM kb_user_oidc WHERE issuer=? AND subject=?', [issuer, subject]))?.user_id ?? null },
    async bindOidc(issuer, subject, userId, email = null, { requireTrustedEmail = false } = {}) {
      return withCredential(userId, async (connection, row) => {
        if (requireTrustedEmail && !trustedEmail(row.email, row.email_source, email)) return false
        const at = now()
        await connection.query('INSERT IGNORE INTO kb_user_oidc (issuer,subject,user_id,email,created_at,last_login_at) VALUES (?,?,?,?,?,?)', [issuer, subject, userId, email, at, at])
        const [[bound]] = await connection.query('SELECT user_id FROM kb_user_oidc WHERE issuer=? AND subject=?', [issuer, subject])
        if (bound?.user_id !== userId) throw appError('OIDC_ALREADY_BOUND', 409)
        return true
      })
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
