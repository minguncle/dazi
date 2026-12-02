// Invoked from the desktop package directory on clean CI runners.
import fs from 'node:fs'
import path from 'node:path'

const [command, arg, mode] = process.argv.slice(2)
const json = file => JSON.parse(fs.readFileSync(file, 'utf8'))
const version = json('package.json').version
const cargo = fs.readFileSync('src-tauri/Cargo.toml', 'utf8').match(/^\[package\]\s*\n([^\[]*)/m)?.[1]
const rustVersion = cargo?.match(/^version\s*=\s*"([^"]+)"/m)?.[1]
if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version) ||
    rustVersion !== version || json('src-tauri/tauri.conf.json').version !== version) {
  throw new Error('Expected the same stable version in package.json, Cargo.toml and tauri.conf.json')
}
const tag = 'desktop-v' + version
if (process.env.GITHUB_REF_TYPE === 'tag' && process.env.GITHUB_REF_NAME !== tag) {
  throw new Error('Expected tag ' + tag)
}
const out = 'dist-release'
const base = 'Potluck_' + version
const setup = base + '_x64-setup.exe'
const dmg = base + '_aarch64.dmg'
const archive = base + '_aarch64.app.tar.gz'

function stage(target, signed) {
  const bundle = path.join('src-tauri', 'target', target, 'release', 'bundle')
  fs.mkdirSync(out) // A populated previous build must never contribute its signatures.
  function copy(subdir, suffix, name, withSignature = false) {
    const dir = path.join(bundle, subdir)
    const matches = fs.readdirSync(dir).filter(file => file.endsWith(suffix))
    if (matches.length !== 1) throw new Error('Expected exactly one ' + suffix + ' in ' + dir)
    const source = path.join(dir, matches[0])
    fs.copyFileSync(source, path.join(out, name))
    if (withSignature) fs.copyFileSync(source + '.sig', path.join(out, name + '.sig'))
  }
  if (target === 'x86_64-pc-windows-msvc') {
    copy('nsis', '-setup.exe', setup, signed)
  } else if (target === 'aarch64-apple-darwin') {
    copy('dmg', '.dmg', dmg)
    if (signed) copy('macos', '.app.tar.gz', archive, true)
  } else throw new Error('Unsupported release target ' + target)
}

function manifest() {
  const present = fs.readdirSync(out).sort()
  const contents = names => JSON.stringify(present) === JSON.stringify(names.sort())
  if (contents([setup, dmg])) return false
  if (!contents([setup, setup + '.sig', dmg, archive, archive + '.sig'])) {
    throw new Error('Incomplete or unexpected desktop release assets: ' + present.join(', '))
  }
  const repository = process.env.GITHUB_REPOSITORY
  if (!repository) throw new Error('Set GITHUB_REPOSITORY')
  function platform(file) {
    const signature = fs.readFileSync(path.join(out, file + '.sig'), 'utf8').trim()
    if (!signature) throw new Error('Missing signature for ' + file)
    return { url: 'https://github.com/' + repository + '/releases/download/' + tag + '/' + file, signature }
  }
  const latest = { version, notes: 'Potluck ' + version, pub_date: new Date().toISOString(), platforms: {
    'windows-x86_64': platform(setup), 'darwin-aarch64': platform(archive),
  } }
  fs.writeFileSync(path.join(out, 'latest.json'), JSON.stringify(latest, null, 2) + '\n')
  return true
}

switch (command) {
  case 'validate': console.log('Desktop version ' + version); break
  case 'stage':
    if (!['signed', 'installer'].includes(mode)) throw new Error('Specify signed or installer')
    stage(arg, mode === 'signed')
    break
  case 'manifest': console.log(manifest() ? 'Signed desktop feed ready' : 'Installers only'); break
  default: throw new Error('Expected validate, stage or manifest')
}
