import { randomBytes } from 'node:crypto'

// Each test owns only its newly created schema. Never drop the configured application database.
export function testDatabase(label) {
  const prefix = process.env.MYSQL_DATABASE || 'potluck'
  if (!/^[a-zA-Z0-9_-]+$/.test(prefix)) throw new Error('Invalid test database prefix')
  return `${prefix}_${label}`.slice(0, 45) + '_' + randomBytes(8).toString('hex')
}
