// Waits until the MySQL the *.mysql.test.mjs files run against answers a query: the first step of the MySQL tests in
// CI, before the tests themselves. A CI runner may give its MySQL service a short while and then go on whether it is
// up or not; on a busy build machine it is still initialising by then, and every file fails on connecting, before a
// single assertion. Reads the MYSQL_* variables the tests read; prints no password.
import mysql from 'mysql2/promise'
import dotenv from 'dotenv'

if (process.env.KB_PROJECT_TEST_ENV) dotenv.config({ path: process.env.KB_PROJECT_TEST_ENV, quiet: true })
const options = { host: process.env.MYSQL_HOST || '127.0.0.1', port: Number(process.env.MYSQL_PORT || 3306), user: process.env.MYSQL_USER || 'root', password: process.env.MYSQL_PASSWORD || '', connectTimeout: 5_000 }
const where = `${options.host}:${options.port}`, limitMs = 180_000, started = Date.now()
const seconds = () => Math.round((Date.now() - started) / 1000)
let last
for (;;) {
  try {
    const connection = await mysql.createConnection(options)
    try { await connection.query({ sql: 'SELECT 1', timeout: 5_000 }) } finally { connection.destroy() }
    console.log(`MySQL ${where} 能查询了，等了 ${seconds()} 秒`)
    process.exit(0)
  } catch (error) { last = error }
  // A wrong user or password stays wrong: say so now rather than after three minutes.
  if (last?.code === 'ER_ACCESS_DENIED_ERROR') {
    console.error(`MySQL ${where} 拒绝了这个用户名或口令：${last.message}`)
    process.exit(1)
  }
  if (Date.now() - started >= limitMs) break
  await new Promise(resolve => setTimeout(resolve, 1_000))
}
console.error(`MySQL ${where} 等了 ${seconds()} 秒还是不能用：${last?.code || ''} ${last?.message || last}`)
process.exit(1)
