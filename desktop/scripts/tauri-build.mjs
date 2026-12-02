import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const cli = fileURLToPath(new URL('../node_modules/@tauri-apps/cli/tauri.js', import.meta.url))
const env = { ...process.env }
const pubkey = (env.POTLUCK_UPDATER_PUBKEY || '').trim()
const repository = env.POTLUCK_UPDATER_REPOSITORY || env.GITHUB_REPOSITORY || ''
if (pubkey) {
  const parts = repository.split('/')
  if (parts.length !== 2 || parts.some(p => !/^[\w.-]+$/.test(p) || p === '.' || p === '..')) {
    throw new Error('Set POTLUCK_UPDATER_REPOSITORY to owner/repo for an updater-enabled build')
  }
  if (env.POTLUCK_UPDATER_ENDPOINT) {
    const url = new URL(env.POTLUCK_UPDATER_ENDPOINT)
    if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash) {
      throw new Error('Updater metadata requires an HTTPS URL without credentials, custom port or fragment')
    }
  }
}
env.POTLUCK_UPDATER_REPOSITORY = repository
const signed = Boolean(pubkey && env.TAURI_SIGNING_PRIVATE_KEY?.trim())
if (!signed) {
  delete env.TAURI_SIGNING_PRIVATE_KEY
  delete env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD
}
const config = { bundle: { createUpdaterArtifacts: signed }, plugins: { updater: { pubkey } } }
const args = [cli, 'build', ...process.argv.slice(2), '--config', JSON.stringify(config)]
const result = spawnSync(process.execPath, args, { cwd: root, env, stdio: 'inherit' })
if (result.error) throw result.error
process.exitCode = result.status ?? 1
