import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { appError } from './i18n/index.mjs'

/**
 * Plugin credentials bound per project (e.g. one read-only key per upstream project) live in MySQL as AES-GCM
 * ciphertext: { "$secret": "<iv.tag.data>" }. The key stays on this server, in its own persistent key file.
 */
export function defaultPluginKeyFile(env = process.env) {
  if (env.POTLUCK_PLUGIN_KEY_FILE) return env.POTLUCK_PLUGIN_KEY_FILE
  return fileURLToPath(new URL('../.codex_tmp/plugin-secrets.key', import.meta.url))
}

export function createPluginKeyProvider(path = defaultPluginKeyFile()) {
  let pending
  const unavailable = () => appError('PLUGIN_KEY_UNAVAILABLE', 503)
  return () => (pending ||= (async () => {
    const filename = resolve(path)
    await mkdir(dirname(filename), { recursive: true, mode: 0o700 })
    try { await writeFile(filename, randomBytes(32), { flag: 'wx', mode: 0o600 }) }
    catch (error) { if (error.code !== 'EEXIST') throw error }
    const key = await readFile(filename)
    if (key.length !== 32) throw unavailable()
    return key
  })().catch(() => { pending = undefined; throw unavailable() }))
}

export const isSealed = value => value !== null && typeof value === 'object' && !Array.isArray(value) && typeof value.$secret === 'string'

export function sealSecret(text, key) {
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv)
  const data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()])
  return { $secret: [iv, cipher.getAuthTag(), data].map(item => item.toString('base64')).join('.') }
}

export function openSecret(sealed, key) {
  try {
    const [iv, tag, data] = sealed.$secret.split('.').map(item => Buffer.from(item, 'base64'))
    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8')
  } catch {
    throw appError('PLUGIN_SECRET_UNREADABLE', 503)
  }
}
