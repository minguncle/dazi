// @vitest-environment node
import { expect, test } from 'vitest'
import { FAST_PASSWORD_PARAMS, PASSWORD_PARAMS, checkNewPassword, createDummyCheck, hashPassword, needsRehash, parsePasswordHash, temporaryPassword, verifyPassword } from '../server/passwords.mjs'
import { createLoginLimiter } from '../server/login-limits.mjs'
import { errorMessage } from '../server/i18n/index.mjs'

test('a password is stored as scrypt with its own salt and its parameters written in, and only that password matches', async () => {
  const stored = await hashPassword('correct horse battery staple')
  expect(stored).toMatch(/^\$scrypt\$ln=15,r=8,p=1\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{43}$/)
  expect(parsePasswordHash(stored)).toMatchObject({ ln: PASSWORD_PARAMS.ln, r: 8, p: 1 })
  expect(stored).not.toContain('correct horse')
  expect(await verifyPassword('correct horse battery staple', stored)).toBe(true)
  for (const wrong of ['correct horse battery stapl', 'Correct horse battery staple', '', ' correct horse battery staple']) expect(await verifyPassword(wrong, stored)).toBe(false)
  // The same password twice: two salts, two different strings, both good.
  const again = await hashPassword('correct horse battery staple')
  expect(again).not.toBe(stored)
  expect(await verifyPassword('correct horse battery staple', again)).toBe(true)
  // Composed and decomposed forms of the same characters are one password.
  expect(await verifyPassword('café-password', await hashPassword('café-password', FAST_PASSWORD_PARAMS))).toBe(true)
})

test('anything that is not one of our hashes, or asks for absurd cost, never matches and never runs', async () => {
  for (const stored of [null, '', 'plain-text', '$2b$10$abcdefghijklmnopqrstuv', '$scrypt$ln=40,r=8,p=1$c2FsdHNhbHRzYWx0c2FsdA$aGFzaGhhc2hoYXNoaGFzaGhhc2hoYXNoaGFzaGhhc2g', '$scrypt$ln=15,r=99,p=1$c2FsdHNhbHRzYWx0c2FsdA$aGFzaGhhc2hoYXNoaGFzaGhhc2hoYXNoaGFzaGhhc2g']) {
    expect(await verifyPassword('x', stored)).toBe(false)
  }
  expect(await verifyPassword(undefined, await hashPassword('something-long', FAST_PASSWORD_PARAMS))).toBe(false)
})

test('a hash made with weaker parameters asks to be made again; the current ones do not', async () => {
  expect(needsRehash(await hashPassword('password-one', FAST_PASSWORD_PARAMS))).toBe(true)
  expect(needsRehash(await hashPassword('password-one', PASSWORD_PARAMS))).toBe(false)
  expect(needsRehash('garbage')).toBe(true)
})

test('an unknown login name costs a real check too, and is a no', async () => {
  const dummy = createDummyCheck(FAST_PASSWORD_PARAMS)
  expect(await dummy('anything')).toBe(false)
  expect(await dummy(undefined)).toBe(false)
})

test('a new password: 8 to 128 characters, no control characters, not the login name', () => {
  expect(checkNewPassword('eight888')).toBe('eight888')
  // Each refusal has its code, and says why in the language it is shown in (here Chinese, then English).
  const refusal = (value, options) => { try { checkNewPassword(value, options) } catch (error) { return error } throw new Error('not refused') }
  for (const [value, code, words, english] of [[undefined, 'PASSWORD_REQUIRED', '请填写密码', 'Enter a password.'], ['seven77', 'PASSWORD_TOO_SHORT', '至少 8 位', 'at least 8 characters'],
    ['x'.repeat(129), 'PASSWORD_TOO_LONG', '不能超过 128 位', 'longer than 128 characters'], ['tab\there-long', 'PASSWORD_CONTROL_CHARACTER', '控制字符', 'control characters']]) {
    const error = refusal(value)
    expect(error).toMatchObject({ statusCode: 400, code })
    expect(errorMessage(error, 'zh-CN')).toContain(words)
    expect(errorMessage(error, 'en')).toContain(english)
  }
  const sameAsLogin = refusal('Zhang.San', { login: 'zhang.san' })
  expect(sameAsLogin.code).toBe('PASSWORD_SAME_AS_LOGIN')
  expect(errorMessage(sameAsLogin, 'zh-CN')).toContain('不能和登录名一样')
  expect(checkNewPassword('密码也可以是中文的八个字')).toBe('密码也可以是中文的八个字')
})

test('a temporary password is 16 characters people can read out, different every time', () => {
  const made = new Set(Array.from({ length: 50 }, temporaryPassword))
  expect(made.size).toBe(50)
  for (const value of made) expect(value).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789]{16}$/)
})

test('failed sign-ins are limited per address and per login name; a sign-in that works clears the name, not the address', () => {
  let at = 0
  const limiter = createLoginLimiter({ ip: { limit: 5, windowMs: 1000 }, account: { limit: 3, windowMs: 1000 }, now: () => at })
  for (let i = 0; i < 3; i++) { expect(limiter.wait('1.1.1.1', 'zhang')).toBe(0); limiter.failed('1.1.1.1', 'zhang') }
  // The name is held back, from any address; another name from the same address is not, until the address runs out.
  expect(limiter.wait('1.1.1.1', 'zhang')).toBeGreaterThan(0)
  expect(limiter.wait('2.2.2.2', 'zhang')).toBeGreaterThan(0)
  expect(limiter.wait('1.1.1.1', 'li')).toBe(0)
  limiter.failed('1.1.1.1', 'li'); limiter.failed('1.1.1.1', 'wang')
  expect(limiter.wait('1.1.1.1', 'zhao')).toBeGreaterThan(0)
  expect(limiter.wait('3.3.3.3', 'zhao')).toBe(0)
  // A name that does not exist is counted the same as one that does: the limiter knows nothing of accounts.
  limiter.succeeded('zhang')
  expect(limiter.wait('2.2.2.2', 'zhang')).toBe(0)
  expect(limiter.wait('1.1.1.1', 'zhang')).toBeGreaterThan(0)
  // When the window has passed, both may try again.
  at = 1001
  expect(limiter.wait('1.1.1.1', 'zhao')).toBe(0)
})
