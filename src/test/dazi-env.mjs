const inheritedDaziKeys = [
  'DAZI_TOKEN',
  'DAZI_URL',
  'DAZI_PROJECT',
  'DAZI_SESSION_ID',
]

export function isolatedDaziEnv(home, overrides = {}) {
  const env = { ...process.env }
  for (const key of inheritedDaziKeys) delete env[key]
  if (home) env.DAZI_HOME = home
  return { ...env, ...overrides }
}
