#!/usr/bin/env node
/**
 * Makes an administrator of this Potluck, or resets one: for the first start without POTLUCK_ADMIN_EMAIL, and for an
 * instance whose administrators are switched off or have forgotten their password.
 *
 *   node server/cli/create-admin.mjs                                  asks for everything
 *   node server/cli/create-admin.mjs --login admin@example.com --name Dana      asks for the password only
 *   echo "$PASSWORD" | node server/cli/create-admin.mjs --login admin@example.com --password-stdin
 *
 * A login name that exists is made an administrator again (switched back on) with the new password, and signed out
 * everywhere. It reads the same MYSQL_* settings (or POTLUCK_CONFIG file) as the server. The password is never
 * printed; --password on the command line works too but is visible to other users of the machine.
 * It speaks the language POTLUCK_LANG names (zh-CN or en), otherwise the system's (docs/i18n.md).
 * In Docker: docker compose exec app node server/cli/create-admin.mjs --login admin@example.com
 */
import { createInterface } from 'node:readline'
import { loadEnvironment } from '../environment.mjs'
import { connect, migrate, pool } from '../database.mjs'
import { createIdentityStore, migrateIdentity } from '../identity-store.mjs'
import { createAccountStore, migrateAccounts } from '../account-store.mjs'
import { migratePanel } from '../panel.mjs'
import { createOrResetAdmin } from '../local-auth.mjs'
import { cliLocale, errorMessage, t } from '../i18n/index.mjs'

const locale = cliLocale()
const say = (key, params) => t(locale, key, params)

function parseArgs(argv) {
  const options = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') options.help = true
    else if (arg === '--password-stdin') options.passwordStdin = true
    else if (['--login', '--email', '--name', '--password'].includes(arg)) {
      if (i + 1 >= argv.length) throw new Error(say('setup.createAdmin.missingValue', { option: arg }))
      options[arg === '--email' ? 'login' : arg.slice(2)] = argv[++i]
    } else throw new Error(say('setup.createAdmin.unknownArgument', { argument: arg }))
  }
  return options
}

/** One line from the terminal; with `hidden`, what is typed is not shown. */
function ask(question, { hidden = false } = {}) {
  return new Promise((resolve, reject) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true })
    if (hidden) rl._writeToOutput = text => { if (text.includes(question)) process.stdout.write(text) }
    rl.question(question, answer => { rl.close(); if (hidden) process.stdout.write('\n'); resolve(answer) })
    rl.on('SIGINT', () => { rl.close(); reject(new Error(say('setup.createAdmin.cancelled'))) })
  })
}
async function readStdinLine() {
  let data = ''
  for await (const chunk of process.stdin) { data += chunk; if (data.includes('\n')) break }
  return data.split(/\r?\n/)[0]
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    console.log(say('setup.createAdmin.usage'))
    return 0
  }
  const interactive = process.stdin.isTTY
  if (!options.login) {
    if (!interactive) throw new Error(say('setup.createAdmin.noTerminalLogin'))
    options.login = (await ask(say('setup.createAdmin.askLogin'))).trim()
  }
  if (!options.name && interactive && !options.passwordStdin) options.name = (await ask(say('setup.createAdmin.askName', { name: say('auth.firstAdmin.defaultName') }))).trim()
  let password = options.password
  if (options.passwordStdin) password = await readStdinLine()
  else if (password === undefined) {
    if (!interactive) throw new Error(say('setup.createAdmin.noTerminalPassword'))
    password = await ask(say('setup.createAdmin.askPassword'), { hidden: true })
    if (password !== await ask(say('setup.createAdmin.askAgain'), { hidden: true })) throw new Error(say('setup.createAdmin.notSame'))
  }
  loadEnvironment()
  await connect()
  try {
    await migrate()
    await migrateIdentity(pool)
    await migrateAccounts(pool)
    await migratePanel(pool)
    const result = await createOrResetAdmin({
      identity: createIdentityStore(pool), accounts: createAccountStore(pool), login: options.login, password, name: options.name, locale,
      endSessions: userId => pool.query('DELETE FROM kb_panel_sessions WHERE user_id=?', [userId]),
    })
    console.log(result.created
      ? say('setup.createAdmin.created', { name: result.user.name, id: result.user.id, login: options.login.trim().toLowerCase() })
      : say('setup.createAdmin.reset', { name: result.user.name, id: result.user.id }))
    if (result.revoked) console.log(say('auth.admin.promotionRevoked', result.revoked))
    return 0
  } finally { await pool.end().catch(() => {}) }
}

main().then(code => process.exit(code), error => { console.error(errorMessage(error, locale) || String(error)); process.exit(1) })
