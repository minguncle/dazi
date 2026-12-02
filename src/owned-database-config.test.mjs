import { describe, expect, it } from 'vitest'
import { ownedDatabaseConfig } from '../server/owned-database-config.mjs'
const valid = { MYSQL_HOST:'env-db', MYSQL_PORT:'3308', MYSQL_USER:'own', MYSQL_PASSWORD:'local-test-only', MYSQL_DATABASE:'custom_db' }
describe('OV owned database boundary', () => {
  it('requires all connection fields before opening any pool', () => {
    for (const key of Object.keys(valid).filter(key => key !== 'MYSQL_DATABASE')) { const env = {...valid}; delete env[key]; expect(() => ownedDatabaseConfig(env)).toThrow() }
  })
  it('defaults the database name and rejects invalid explicit parameters', () => {
    expect(ownedDatabaseConfig({...valid, MYSQL_DATABASE: undefined}).database).toBe('potluck')
    expect(() => ownedDatabaseConfig({...valid, MYSQL_DATABASE: ' '})).toThrow()
    for (const port of ['', '3308junk', '0', '65536']) expect(() => ownedDatabaseConfig({...valid, MYSQL_PORT:port})).toThrow()
  })
  it('retains the explicit environment connection including credentials', () => {
    expect(ownedDatabaseConfig(valid)).toEqual({host:'env-db', port:3308, user:'own', password:'local-test-only', database:'custom_db'})
  })
})
