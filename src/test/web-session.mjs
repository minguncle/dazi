// Signed-in browsers for the route tests: real sessions (web-session.mjs) in memory, handed out as the cookie a
// password sign-in sets, with the Sec-Fetch-Site header a page of the same site sends along with it.
import { createMemorySessionStore, createWebSessions, SESSION_COOKIE } from '../../server/web-session.mjs'
import { FAST_PASSWORD_PARAMS, hashPassword } from '../../server/passwords.mjs'

/** A session for this person, as a Cookie header value. */
export async function sessionCookie(sessions, user) {
  const cookies = []
  await sessions.issue({ headers: {}, get: () => undefined }, { append: (_name, value) => cookies.push(value) }, user)
  return cookies[0].split(';')[0]
}

/**
 * `people` maps a word the test uses to a person ({ id, name, enterprise }); each is made in `store` and given a
 * session. Returns the sessions to pass to the routes and `as(word)`, the headers of a page signed in as that person
 * (none for a word not in `people`, so it reads as signed out).
 */
export async function signedInBrowsers(store, people = {}, { sessions = createWebSessions({ store: createMemorySessionStore(), identity: store }) } = {}) {
  const cookies = {}
  for (const [word, person] of Object.entries(people)) {
    const user = (await store.getUser(person.id)) ?? await store.upsertUser(person)
    cookies[word] = await sessionCookie(sessions, user)
  }
  const as = word => cookies[word] ? { Cookie: cookies[word], 'Sec-Fetch-Site': 'same-origin' } : {}
  return { sessions, as, cookies }
}

/**
 * Browsers that sign in the way the home page does: a local account per person (made the first time the test uses the
 * person's word, or given a login name if the person is already there), then POST /api/auth/login with its password.
 * `base` is the server's /api address. `as(word)` resolves to the headers of a page signed in as that person, or to
 * none for a word not in `people` (a browser nobody signed in on).
 */
export function localBrowsers({ store, accounts, base, people = {} }) {
  const cookies = new Map()
  const as = async word => {
    const person = people[String(word ?? '')]
    if (!person) return {}
    if (!cookies.has(word)) {
      const login = `login-${String(word).toLowerCase().replace(/[^a-z0-9]+/g, '-')}`.replace(/-+$/, ''), password = `${word}-password`
      const hash = await hashPassword(password, FAST_PASSWORD_PARAMS)
      if (!await store.getUser(person.id)) await accounts.createAccount({ id: person.id, login, name: person.name, passwordHash: hash, nameSource: 'login' })
      else if (!await accounts.credentialOf(person.id)) { await accounts.addCredential(person.id, { login }); await accounts.setPassword(person.id, hash) }
      const response = await fetch(`${base}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' }, body: JSON.stringify({ login, password }) })
      if (response.status !== 200) return { 'Sec-Fetch-Site': 'same-origin' }
      cookies.set(word, response.headers.getSetCookie().map(line => line.split(';')[0]).find(line => line.startsWith(`${SESSION_COOKIE}=`)))
    }
    return { Cookie: cookies.get(word), 'Sec-Fetch-Site': 'same-origin' }
  }
  return { as, forget: word => cookies.delete(word) }
}

export { SESSION_COOKIE }
