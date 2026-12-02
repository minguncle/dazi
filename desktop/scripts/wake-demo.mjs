import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

const home = path.resolve(process.argv[2] || '.tmp/wake-demo')
const goals = path.join(home, 'goals')
await mkdir(goals, { recursive: true })
const now = Math.floor(Date.now() / 1000)
for (const seat of [
  { agent: 'claude', session: 'demo-claude', waitPid: 999999, turnAt: now - 3600 },
  { agent: 'codex', session: 'demo-codex', pid: 999998, codex: 'codex', notified: 6, turnAt: now - 1800 },
  { agent: 'antigravity', session: 'demo-ag', turn: 'active', notified: 6, turnAt: now - 1200 },
  { agent: 'codex', session: 'demo-busy', turn: 'active', turnAt: now }
]) {
  await writeFile(path.join(goals, seat.session + '.json'), JSON.stringify({
    group: 'demo-group', cursor: 5, notified: 5, turn: 'idle', ...seat
  }, null, 2))
}
console.log(`Demo seats written to ${goals}. Use an isolated test instance and enable wake dry-run before testing.`)
