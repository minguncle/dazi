import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto'
import { appError } from './i18n/index.mjs'

/**
 * Password hashes for local accounts, with Node's own scrypt. Each password gets a random salt, and the cost
 * parameters are written into the stored string, so a later release can raise them and rehash on the next sign-in
 * (needsRehash). The string is PHC-like: `$scrypt$ln=15,r=8,p=1$<salt>$<hash>` (salt and hash in base64url).
 *
 * ln=15 (N=32768), r=8, p=1 takes 32 MiB and some tens of milliseconds per check: below OWASP's 2^17 on purpose, so a
 * small server can take a burst of sign-ins (libuv runs at most four at a time) without running out of memory.
 */
export const PASSWORD_PARAMS = Object.freeze({ ln: 15, r: 8, p: 1, keyLength: 32, saltLength: 16 })
// Tests hash many passwords; they pass these instead of the real cost.
export const FAST_PASSWORD_PARAMS = Object.freeze({ ln: 10, r: 8, p: 1, keyLength: 32, saltLength: 16 })
export const PASSWORD_MIN = 8, PASSWORD_MAX = 128

const scrypt = (password, salt, keyLength, options) => new Promise((resolve, reject) => {
  scryptCallback(password, salt, keyLength, options, (error, key) => error ? reject(error) : resolve(key))
})
const optionsOf = ({ ln, r, p }) => {
  const N = 2 ** ln
  return { N, r, p, maxmem: 128 * N * r * p + 16 * 1024 * 1024 }
}
const encoded = value => Buffer.from(value).toString('base64url')
const STORED = /^\$scrypt\$ln=(\d{1,2}),r=(\d{1,2}),p=(\d{1,2})\$([A-Za-z0-9_-]{16,64})\$([A-Za-z0-9_-]{32,128})$/

/** The parameters a stored hash was made with, or null for anything that is not one of ours (bounded, so a bad row cannot ask for gigabytes). */
export function parsePasswordHash(stored) {
  const match = STORED.exec(String(stored ?? ''))
  if (!match) return null
  const [ln, r, p] = match.slice(1, 4).map(Number)
  if (ln < 10 || ln > 20 || r < 1 || r > 32 || p < 1 || p > 16) return null
  return { ln, r, p, salt: Buffer.from(match[4], 'base64url'), hash: Buffer.from(match[5], 'base64url') }
}

const normalized = password => String(password).normalize('NFC')

export async function hashPassword(password, params = PASSWORD_PARAMS) {
  const salt = randomBytes(params.saltLength ?? 16)
  const key = await scrypt(normalized(password), salt, params.keyLength ?? 32, optionsOf(params))
  return `$scrypt$ln=${params.ln},r=${params.r},p=${params.p}$${encoded(salt)}$${encoded(key)}`
}

/** Whether `password` is the one `stored` was made from. Compared in constant time; anything unreadable is a no. */
export async function verifyPassword(password, stored) {
  const parsed = parsePasswordHash(stored)
  if (!parsed || typeof password !== 'string') return false
  const key = await scrypt(normalized(password), parsed.salt, parsed.hash.length, optionsOf(parsed))
  return key.length === parsed.hash.length && timingSafeEqual(key, parsed.hash)
}

/** True when the stored hash was made with weaker parameters than the current ones. */
export function needsRehash(stored, params = PASSWORD_PARAMS) {
  const parsed = parsePasswordHash(stored)
  return !parsed || parsed.ln < params.ln || parsed.r < params.r || parsed.p < params.p
}

/**
 * Work as long as a real check takes, for a login name that has no password: the answer then takes the same time
 * whether the account exists or not.
 */
export function createDummyCheck(params = PASSWORD_PARAMS) {
  let stand = null
  return async password => {
    stand ??= hashPassword('dummy-password-for-timing', params)
    await verifyPassword(String(password ?? ''), await stand)
    return false
  }
}

/** What a new password must be: 8 to 128 characters, not just the login name. Says why when it is not. */
export function checkNewPassword(password, { login } = {}) {
  if (typeof password !== 'string') throw appError('PASSWORD_REQUIRED')
  const value = normalized(password)
  const length = [...value].length
  if (length < PASSWORD_MIN) throw appError('PASSWORD_TOO_SHORT', 400, { min: PASSWORD_MIN })
  if (length > PASSWORD_MAX) throw appError('PASSWORD_TOO_LONG', 400, { max: PASSWORD_MAX })
  if (/[\u0000-\u001f\u007f]/.test(value)) throw appError('PASSWORD_CONTROL_CHARACTER')
  if (login && value.toLowerCase() === String(login).toLowerCase()) throw appError('PASSWORD_SAME_AS_LOGIN')
  return value
}

/** A temporary password an administrator hands over: 16 characters people can read out without mixing them up. */
export function temporaryPassword() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789'
  // Bytes past the last whole multiple of the alphabet are skipped, so every character is equally likely.
  const limit = 256 - (256 % alphabet.length)
  let out = ''
  while (out.length < 16) for (const b of randomBytes(32)) if (b < limit && out.length < 16) out += alphabet[b % alphabet.length]
  return out
}
