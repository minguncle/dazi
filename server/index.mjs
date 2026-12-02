import { loadEnvironment } from './environment.mjs'

try {
  loadEnvironment()
  await import('./application.mjs')
} catch (error) {
  console.error(error.message)
  process.exit(1)
}
