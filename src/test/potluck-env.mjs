const inheritedPotluckKeys = [
  'POTLUCK_TOKEN',
  'POTLUCK_URL',
  'POTLUCK_PROJECT',
  'POTLUCK_SESSION_ID',
]

export function isolatedPotluckEnv(home, overrides = {}) {
  const env = { ...process.env }
  for (const key of inheritedPotluckKeys) delete env[key]
  if (home) env.POTLUCK_HOME = home
  return { ...env, ...overrides }
}
