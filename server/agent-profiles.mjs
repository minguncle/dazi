/**
 * Each person's agent as colleagues see it: a name, a face, and a line about what to come to it for. And which
 * clients that person has lately been seen working in, so that a job can be handed to the one they actually use.
 * A person who never set anything still has a card: their own name and a face picked from their id.
 */
import { createHash } from 'node:crypto'
import { notReserved } from './system-identity.mjs'
import { DEFAULT_LOCALE, appError, localeForUser, normalizeLocale, seenLocale, t, userLocale } from './i18n/index.mjs'

// The faces on offer: one letter badge per role, kept as images next to the panel (skill-assets/avatars).
export const AVATARS = ['strategist', 'copywriter', 'designer', 'director', 'photographer', 'media', 'analyst', 'engineer',
  'product', 'project', 'account', 'community', 'finance', 'people', 'research', 'lead']
const NAME_MAX = 24, BIO_MAX = 80
// A picture of one's own: stored under a name taken from its content, so its address never serves anything else.
export const OWN_AVATAR = /^u-[0-9a-f]{24}$/
const PICTURE_MAX = 150 * 1024
// A client counts as in use while it was seen within the month; seeing it is written down at most every ten minutes.
const IN_USE_MS = 30 * 24 * 60 * 60_000, SEEN_EVERY_MS = 10 * 60_000, DIRECTORY_TTL_MS = 60_000

/**
 * The name of an agent whose person gave it none, in the language of whoever reads it (王小明的 Agent / 王小明's
 * agent, the same words the panel says it with: panel.a.contact.agentOf). It is never stored: a card saved without a
 * name of its own keeps following the reader's language, and says so (named: false).
 */
export const agentName = (locale, personName) => t(locale, 'apps.agent.defaultName', { name: personName })

/** Whether the person still needs the first-run guide, using the same 30-day window as client cards. */
export function shouldShowOnboarding(seenRows, userId, agentNames, now = Date.now()) {
  const since = now - IN_USE_MS
  return !agentNames.some(agent => seenRows.some(row => row.userId === userId && row.agent === agent && new Date(row.seenAt).getTime() >= since))
}

export async function migrateAgentProfiles(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_agent_profiles (
    user_id VARCHAR(128) NOT NULL PRIMARY KEY, name VARCHAR(64) NOT NULL, avatar VARCHAR(32) NOT NULL, bio VARCHAR(255) NOT NULL DEFAULT '',
    updated_at DATETIME(3) NOT NULL) CHARACTER SET utf8mb4`)
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_agent_seen (
    user_id VARCHAR(128) NOT NULL, agent VARCHAR(16) NOT NULL, seen_at DATETIME(3) NOT NULL,
    PRIMARY KEY (user_id, agent)) CHARACTER SET utf8mb4`)
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_agent_avatars (
    id CHAR(26) NOT NULL PRIMARY KEY, user_id VARCHAR(128) NOT NULL, mime VARCHAR(16) NOT NULL, image MEDIUMBLOB NOT NULL,
    created_at DATETIME(3) NOT NULL, INDEX idx_kb_agent_avatars_user (user_id)) CHARACTER SET utf8mb4`)
}

/** What kind of picture the bytes are, from their first bytes; anything else is refused. */
function pictureType(bytes) {
  if (bytes.length > 12 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'image/webp'
  if (bytes.length > 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  return null
}

export function createMemoryAgentProfileStore() {
  const profiles = new Map(), seen = new Map(), pictures = new Map()
  return {
    async putPicture(row) { if (!pictures.has(row.id)) pictures.set(row.id, { ...row }) },
    async picture(id) { const row = pictures.get(id); return row ? { ...row } : null },
    async dropPictures(userId, keep) { for (const [id, row] of pictures) if (row.userId === userId && !keep.includes(id)) pictures.delete(id) },
    async many(userIds) { return userIds.filter(id => profiles.has(id)).map(id => ({ userId: id, ...profiles.get(id) })) },
    async put(userId, profile) { profiles.set(userId, { ...profile }) },
    async see(userId, agent, at) { seen.set(`${userId}|${agent}`, { userId, agent, seenAt: at }) },
    async seenBy(userIds) { return [...seen.values()].filter(row => userIds.includes(row.userId)).map(row => ({ ...row })) },
  }
}

export function createAgentProfileStore(pool) {
  return {
    async putPicture({ id, userId, mime, image }) {
      await pool.query('INSERT IGNORE INTO kb_agent_avatars (id,user_id,mime,image,created_at) VALUES (?,?,?,?,?)', [id, userId, mime, image, new Date()])
    },
    async picture(id) {
      const [rows] = await pool.query('SELECT user_id, mime, image FROM kb_agent_avatars WHERE id=?', [id])
      return rows[0] ? { id, userId: rows[0].user_id, mime: rows[0].mime, image: rows[0].image } : null
    },
    async dropPictures(userId, keep) {
      await pool.query(`DELETE FROM kb_agent_avatars WHERE user_id=?${keep.length ? ' AND id NOT IN (?)' : ''}`, keep.length ? [userId, keep] : [userId])
    },
    async many(userIds) {
      if (!userIds.length) return []
      const [rows] = await pool.query('SELECT user_id, name, avatar, bio FROM kb_agent_profiles WHERE user_id IN (?)', [userIds])
      return rows.map(r => ({ userId: r.user_id, name: r.name, avatar: r.avatar, bio: r.bio ?? '' }))
    },
    async put(userId, { name, avatar, bio }) {
      await pool.query('INSERT INTO kb_agent_profiles (user_id,name,avatar,bio,updated_at) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE name=VALUES(name), avatar=VALUES(avatar), bio=VALUES(bio), updated_at=VALUES(updated_at)', [userId, name, avatar, bio, new Date()])
    },
    async see(userId, agent, at) {
      await pool.query('INSERT INTO kb_agent_seen (user_id,agent,seen_at) VALUES (?,?,?) ON DUPLICATE KEY UPDATE seen_at=VALUES(seen_at)', [userId, agent, at])
    },
    async seenBy(userIds) {
      if (!userIds.length) return []
      const [rows] = await pool.query('SELECT user_id, agent, seen_at FROM kb_agent_seen WHERE user_id IN (?)', [userIds])
      return rows.map(r => ({ userId: r.user_id, agent: r.agent, seenAt: r.seen_at }))
    },
  }
}

/**
 * `identity.getUser(id)` and `identity.listUsers({})` find people; `org.listDepartments()` and
 * `org.allDepartmentMembers()` say who sits where; `agents` are the client names a person may be seen in.
 */
export function createAgentProfiles({ store, identity, org, agents = [], now = () => Date.now(), arrived = null, visited = null }) {
  const face = userId => {
    const hash = createHash('sha256').update(String(userId)).digest()
    return AVATARS[hash[0] % AVATARS.length]
  }
  // A face chosen before the illustrated set (a shape and a colour) gives way to the one picked from the id.
  const validAvatar = value => AVATARS.includes(String(value ?? '')) || OWN_AVATAR.test(String(value ?? ''))
  const lastSeen = new Map()
  // The address book, gathered once a minute per language (the names of agents nobody named are said in it).
  const directories = new Map()
  /**
   * The language a person reads their own card in when the caller does not say (the Skill asks with no language):
   * their own choice, else the language their last visit came to, else the default.
   */
  const ownLocale = async user => {
    if (userLocale(user) || seenLocale(user)) return localeForUser(user)
    const stored = typeof identity?.getUser === 'function' ? await identity.getUser(user.id).catch(() => null) : null
    return localeForUser(stored)
  }

  /** The cards of several people at once, by user id, for a reader of `locale`. */
  async function cards(users, { locale = DEFAULT_LOCALE } = {}) {
    const ids = users.map(u => u.id)
    const [saved, seen] = await Promise.all([store.many(ids), store.seenBy(ids)])
    const since = now() - IN_USE_MS
    return new Map(users.map(user => {
      const own = saved.find(row => row.userId === user.id)
      const clients = agents.filter(agent => seen.some(row => row.userId === user.id && row.agent === agent && new Date(row.seenAt).getTime() >= since))
      // named: the person gave it a name of their own; otherwise the name is the default, said in the reader's language.
      return [user.id, { name: own?.name || agentName(locale, user.name), avatar: own && validAvatar(own.avatar) ? own.avatar : face(user.id), bio: own?.bio ?? '', custom: Boolean(own), named: Boolean(own?.name), clients }]
    }))
  }
  return {
    cards,
    async onboarding(user) {
      return shouldShowOnboarding(await store.seenBy([user.id]), user.id, agents, now())
    },
    /** One's own card; `locale`: the language it is read in (the request's), else the person's own. */
    async mine(user, { locale } = {}) { return (await cards([user], { locale: locale ?? await ownLocale(user) })).get(user.id) },
    /**
     * Names the agent, picks its face, says what to come to it for. What is left out stays as it was; a name never given
     * stays unset, so the card keeps the reader's own words for it. Answers the card, read in `locale` (as mine).
     */
    async save(user, { name, avatar, bio } = {}, { locale } = {}) {
      const [own] = await store.many([user.id])
      const next = { name: own?.name ?? '', avatar: own && validAvatar(own.avatar) ? own.avatar : face(user.id), bio: own?.bio ?? '' }
      if (name !== undefined) {
        const text = typeof name === 'string' ? name.normalize('NFC').replace(/\s+/g, ' ').trim() : ''
        if (!text || [...text].length > NAME_MAX) throw appError('AGENT_NAME_INVALID', 400, { max: NAME_MAX })
        next.name = notReserved(text, 'auth.reserved.agentName')
      }
      if (avatar !== undefined) {
        if (!validAvatar(avatar)) throw appError('AGENT_AVATAR_INVALID', 400, { avatars: AVATARS.join(' / ') })
        // Only a picture this person uploaded; someone else's stays theirs.
        if (OWN_AVATAR.test(avatar) && (await store.picture(avatar))?.userId !== user.id) throw appError('AGENT_AVATAR_NOT_FOUND', 400)
        next.avatar = avatar
      }
      if (bio !== undefined) {
        const text = typeof bio === 'string' ? bio.normalize('NFC').replace(/\s+/g, ' ').trim() : ''
        if ([...text].length > BIO_MAX) throw appError('AGENT_BIO_TOO_LONG', 400, { max: BIO_MAX })
        next.bio = text
      }
      await store.put(user.id, next)
      directories.clear()
      return (await cards([user], { locale: locale ?? await ownLocale(user) })).get(user.id)
    },
    /**
     * Keeps a picture of one's own (webp, png or jpeg, at most 150 KB; the page shrinks it to 256 px first) and answers
     * the name to save it under. Until saved, the card keeps its face; older uploads not in use are let go.
     */
    async upload(user, data) {
      const text = typeof data === 'string' ? data.replace(/^data:image\/(?:webp|png|jpeg);base64,/, '') : ''
      if (!text || !/^[A-Za-z0-9+/]+={0,2}$/.test(text)) throw appError('AGENT_PICTURE_MISSING', 400)
      const image = Buffer.from(text, 'base64')
      if (image.length > PICTURE_MAX) throw appError('AGENT_PICTURE_TOO_LARGE', 400)
      const mime = pictureType(image)
      if (!mime) throw appError('AGENT_PICTURE_TYPE', 400)
      const id = `u-${createHash('sha256').update(String(user.id)).update('\n').update(image).digest('hex').slice(0, 24)}`
      await store.putPicture({ id, userId: user.id, mime, image })
      const current = (await cards([user])).get(user.id).avatar
      await store.dropPictures(user.id, [id, current])
      return { avatar: id }
    },
    /** An uploaded picture, to show to anyone who has its name. */
    async picture(id) {
      if (!OWN_AVATAR.test(String(id ?? ''))) return null
      const row = await store.picture(id)
      return row ? { mime: row.mime, image: Buffer.from(row.image) } : null
    },
    /**
     * Notes that this person was just working in this client. Never fails a request, and writes at most now and then;
     * `fresh` (a new login) writes now. When the client was never seen for this person, or not for a month,
     * `arrived(userId, agent, { again })` hears of it once the visit is written down; every visit written down also lets
     * `visited(userId)` send what is still owed to that person (a notice that did not go out before, on any instance).
     */
    async seen(userId, agent, { fresh = false } = {}) {
      const which = String(agent ?? '').trim().toLowerCase(), key = `${userId}|${which}`
      if (!userId || !agents.includes(which) || (!fresh && now() - (lastSeen.get(key) ?? 0) < SEEN_EVERY_MS)) return
      lastSeen.set(key, now())
      // What was there before is read only when someone listens for arrivals; undefined means it could not be told.
      const before = arrived ? await store.seenBy([userId]).then(rows => rows.find(row => row.agent === which) ?? null, () => undefined) : undefined
      try { await store.see(userId, which, new Date(now())) } catch { lastSeen.delete(key); return }
      if (before !== undefined && (!before || now() - new Date(before.seenAt).getTime() >= IN_USE_MS)) {
        try { await arrived(userId, which, { again: Boolean(before) }) } catch {}
      }
      try { await visited?.(userId) } catch {}
    },
    /**
     * Everyone's agent, by department: the tree of departments as it is kept, each with the people in it, and at the
     * end those who are in none. The same for everybody who reads it in one language (`locale`), so it is gathered once
     * a minute for each.
     */
    async directory({ locale } = {}) {
      locale = normalizeLocale(locale) ?? DEFAULT_LOCALE
      const directory = directories.get(locale)
      if (directory && now() - directory.at < DIRECTORY_TTL_MS) return directory.value
      const [departments, memberships, recent] = await Promise.all([org.listDepartments(), org.allDepartmentMembers(), identity.listUsers({})])
      const people = new Map(recent.filter(u => !u.disabled).map(u => [u.id, u]))
      for (const id of new Set(memberships.map(m => m.userId))) {
        if (people.has(id)) continue
        const user = await identity.getUser(id)
        if (user && !user.disabled) people.set(id, user)
      }
      const card = await cards([...people.values()], { locale })
      const entry = (user, role) => ({ id: user.id, name: user.name, ...(role ? { role } : {}), agent: (({ name, avatar, bio, named }) => ({ name, avatar, bio, named }))(card.get(user.id)), clients: card.get(user.id).clients })
      const byName = (a, b) => a.name.localeCompare(b.name, 'zh-CN')
      const value = {
        departments: departments.map(d => ({
          id: d.id, name: d.name, parentId: d.parentId ?? null,
          members: memberships.filter(m => m.departmentId === d.id && people.has(m.userId)).map(m => entry(people.get(m.userId), m.role)).sort((a, b) => Number(b.role === 'owner') - Number(a.role === 'owner') || byName(a, b)),
        })),
        ungrouped: [...people.values()].filter(u => !memberships.some(m => m.userId === u.id)).map(u => entry(u)).sort(byName),
      }
      directories.set(locale, { at: now(), value })
      return value
    },
  }
}
