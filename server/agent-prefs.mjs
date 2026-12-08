import { AGENTS } from './messages.mjs'
import { DUTY_LEAD_AGENTS } from './duty.mjs'
import { appError } from './i18n/index.mjs'

const empty = { primaryAgent: null, dutyAgent: null }

export async function migrateAgentPrefs(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_user_agent_prefs (
    user_id VARCHAR(128) NOT NULL PRIMARY KEY,
    primary_agent VARCHAR(16) NULL,
    duty_agent VARCHAR(16) NULL,
    updated_at DATETIME(3) NOT NULL
  ) CHARACTER SET utf8mb4`)
}

export function createMemoryAgentPrefsStore() {
  const rows = new Map()
  return {
    async get(id) { return { ...empty, ...rows.get(id) } },
    async put(id, patch) { rows.set(id, { ...rows.get(id), ...patch }) },
  }
}

export function createAgentPrefsStore(pool) {
  return {
    async get(id) {
      const [[row]] = await pool.execute('SELECT primary_agent AS primaryAgent, duty_agent AS dutyAgent FROM kb_user_agent_prefs WHERE user_id=?', [id])
      return row ?? { ...empty }
    },
    async put(id, patch) {
      const { primaryAgent = null, dutyAgent = null } = patch
      const at = new Date()
      await pool.execute(`INSERT INTO kb_user_agent_prefs (user_id, primary_agent, duty_agent, updated_at)
        VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE
        primary_agent=IF(?, ?, primary_agent), duty_agent=IF(?, ?, duty_agent), updated_at=?`,
      [id, primaryAgent, dutyAgent, at, Object.hasOwn(patch, 'primaryAgent'), primaryAgent, Object.hasOwn(patch, 'dutyAgent'), dutyAgent, at])
    },
  }
}

export function createAgentPrefs({ store, duty }) {
  async function read(me) {
    if (me?.kind !== 'user') throw appError('PREFS_PERSONAL', 403)
    const [{ primaryAgent, dutyAgent }, active] = await Promise.all([store.get(me.id), duty?.deliveryStatus(me)])
    return {
      primaryAgent, dutyAgent, effectiveDutyAgent: dutyAgent ?? (DUTY_LEAD_AGENTS.has(primaryAgent) ? primaryAgent : null),
      supportedPrimary: [...AGENTS], supportedDuty: [...DUTY_LEAD_AGENTS],
      dutyActive: Boolean(active), dutyAgentActive: active?.agent ?? null,
      excludePeople: active?.excludePeople ?? [], excludeGroups: active?.excludeGroups ?? [], dispatchDuty: Boolean(active?.dispatch),
    }
  }
  const view = ({ excludePeople, excludeGroups, dispatchDuty, ...prefs }) => prefs
  return {
    read,
    async get(me) { return view(await read(me)) },
    async put(me, input) {
      if (me?.kind !== 'user') throw appError('PREFS_PERSONAL', 403)
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw appError('PREFS_INVALID')
      const patch = {}
      for (const [key, value] of Object.entries(input)) {
        if (key !== 'primaryAgent' && key !== 'dutyAgent') throw appError('PREFS_INVALID')
        if (key === 'dutyAgent' && value === 'doubao') throw appError('PREFS_INVALID')
        const valid = key === 'primaryAgent' ? AGENTS.includes(value) : DUTY_LEAD_AGENTS.has(value)
        if (value !== null && value !== '' && !valid) throw appError('PREFS_INVALID')
        patch[key] = value === '' ? null : value
      }
      if (Object.keys(patch).length) await store.put(me.id, patch)
      return view(await read(me))
    },
  }
}
