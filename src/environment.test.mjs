// @vitest-environment node
import { afterEach, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { loadEnvironment } from '../server/environment.mjs'

let dir
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }) })
it.each([
  ['config.env', 'MYSQL_HOST=file-db\nMYSQL_USER=app\nMYSQL_PASSWORD=test-only\nMODEL_API_KEY=from-file'],
  ['config.json', JSON.stringify({ MYSQL_HOST: 'file-db', MYSQL_USER: 'app', MYSQL_PASSWORD: 'test-only', MODEL_API_KEY: 'from-file' })],
])('loads %s below the process environment and above defaults', (name, body) => {
  dir = mkdtempSync(join(tmpdir(), 'potluck-config-'))
  const file = join(dir, name)
  writeFileSync(file, body)
  const env = { POTLUCK_CONFIG: file, MYSQL_HOST: 'process-db', MODEL_API_KEY: '' }
  loadEnvironment(env)
  expect(env).toMatchObject({ MYSQL_HOST: 'process-db', MYSQL_USER: 'app', MYSQL_PASSWORD: 'test-only', MYSQL_PORT: '3306', MYSQL_DATABASE: 'potluck', MODEL_API_KEY: '' })
})
it('reports all missing required keys without values', () => {
  expect(() => loadEnvironment({})).toThrow('Missing required configuration: MYSQL_HOST, MYSQL_USER, MYSQL_PASSWORD')
})
