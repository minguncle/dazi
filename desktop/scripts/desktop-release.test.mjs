import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('./desktop-release.mjs', import.meta.url))
const scratch = fileURLToPath(new URL('../.tmp/', import.meta.url))
const windows = 'x86_64-pc-windows-msvc'
const mac = 'aarch64-apple-darwin'

function project(t) {
  fs.mkdirSync(scratch, { recursive: true })
  const dir = fs.mkdtempSync(path.join(scratch, 'release-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  function write(file, text) {
    const dest = path.join(dir, file)
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    fs.writeFileSync(dest, text)
  }
  write('package.json', '{"version":"1.2.3"}')
  write('src-tauri/tauri.conf.json', '{"version":"1.2.3"}')
  write('src-tauri/Cargo.toml', '[package]\nversion = "1.2.3"\n')
  function run(...args) {
    return spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: 'utf8', env: {
      ...process.env, GITHUB_REPOSITORY: 'example/desktop', GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: 'desktop-v1.2.3',
    } })
  }
  const out = path.join(dir, 'dist-release')
  return { dir, out, write, run }
}

for (const signed of [false, true]) {
  test('assemble both CI targets, signed = ' + signed, t => {
    const p = project(t)
    const targets = [
      [windows, 'nsis/Sample_x64-setup.exe', 'windows-x86_64'],
      [mac, 'macos/Sample.app.tar.gz', 'darwin-aarch64'],
    ]
    for (const [target, asset, platform] of targets) {
      const bundle = 'src-tauri/target/' + target + '/release/bundle/'
      p.write(bundle + asset, 'fixture')
      if (target === mac) p.write(bundle + 'dmg/Sample.dmg', 'fixture')
      if (signed) p.write(bundle + asset + '.sig', platform + '-fixture\n')
      const result = p.run('stage', target, signed ? 'signed' : 'installer')
      assert.equal(result.status, 0, result.stderr)
      fs.renameSync(p.out, path.join(p.dir, platform))
    }
    for (const [, , platform] of targets) fs.cpSync(path.join(p.dir, platform), p.out, { recursive: true })
    const result = p.run('manifest')
    assert.equal(result.status, 0, result.stderr)
    const manifest = path.join(p.out, 'latest.json')
    assert.equal(fs.existsSync(manifest), signed)
    if (!signed) {
      assert.deepEqual(fs.readdirSync(p.out).sort(), ['Potluck_1.2.3_aarch64.dmg', 'Potluck_1.2.3_x64-setup.exe'])
      return
    }
    const { version, platforms, pub_date } = JSON.parse(fs.readFileSync(manifest))
    assert.equal(version, '1.2.3')
    assert.ok(Number.isFinite(Date.parse(pub_date)))
    assert.deepEqual(Object.keys(platforms).sort(), ['darwin-aarch64', 'windows-x86_64'])
    for (const [platform, entry] of Object.entries(platforms)) {
      const file = platform === 'darwin-aarch64' ? 'Potluck_1.2.3_aarch64.app.tar.gz' : 'Potluck_1.2.3_x64-setup.exe'
      assert.equal(entry.url, 'https://github.com/example/desktop/releases/download/desktop-v1.2.3/' + file)
      assert.equal(entry.signature, platform + '-fixture')
    }
  })
}

test('reject partial signature sets and inconsistent versions', t => {
  const p = project(t)
  for (const file of ['Potluck_1.2.3_x64-setup.exe', 'Potluck_1.2.3_x64-setup.exe.sig', 'Potluck_1.2.3_aarch64.dmg']) {
    p.write('dist-release/' + file, 'fixture')
  }
  assert.match(p.run('manifest').stderr, /Incomplete or unexpected/)
  p.write('src-tauri/Cargo.toml', '[package]\nversion = "2.0.0"\n')
  assert.match(p.run('validate').stderr, /same stable version/)
  for (const file of ['package.json', 'src-tauri/tauri.conf.json']) p.write(file, '{"version":"2.0.0"}')
  assert.match(p.run('validate').stderr, /Expected tag desktop-v2\.0\.0/)
})
