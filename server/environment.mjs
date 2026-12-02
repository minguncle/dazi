import { readFileSync } from 'node:fs'
import { parse } from 'dotenv'
import schema from './configuration.json' with { type: 'json' }

export function loadEnvironment(env = process.env) {
  let file = {}
  if (env.POTLUCK_CONFIG) {
    const contents = readFileSync(env.POTLUCK_CONFIG, 'utf8')
    if (env.POTLUCK_CONFIG.toLowerCase().endsWith('.json')) {
      try { file = JSON.parse(contents) } catch { throw new Error('Invalid JSON in POTLUCK_CONFIG') }
      if (!file || typeof file !== 'object' || Array.isArray(file)) throw new Error('POTLUCK_CONFIG must be a JSON object')
    } else file = parse(contents)
  }
  const missing = []
  for (const [key, setting] of Object.entries(schema)) {
    const value = env[key] ?? file[key] ?? setting.default
    if (!['string', 'number', 'boolean'].includes(typeof value)) throw new Error(`Invalid configuration: ${key}`)
    if (setting.required && !String(value).trim()) missing.push(key)
    if (value !== '') env[key] = String(value)
  }
  if (missing.length) throw new Error(`Missing required configuration: ${missing.join(', ')}`)
}
