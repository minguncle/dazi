/** Runtime guard; data migration and connection replacement are separate CI steps. */
export function ownedDatabaseConfig(env = process.env) {
  const database = env.MYSQL_DATABASE ?? 'potluck'
  if (!database.trim()) throw new Error('Explicit MYSQL_DATABASE is required')
  for (const key of ['MYSQL_HOST', 'MYSQL_PORT', 'MYSQL_USER', 'MYSQL_PASSWORD']) {
    if (typeof env[key] !== 'string' || !env[key].trim()) throw new Error(`Explicit ${key} is required`)
  }
  const port = Number(env.MYSQL_PORT)
  if (!/^\d+$/.test(env.MYSQL_PORT) || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid MYSQL_PORT')

  return { host: env.MYSQL_HOST, port, user: env.MYSQL_USER, password: env.MYSQL_PASSWORD, database }
}
