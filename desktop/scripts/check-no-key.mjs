// node scripts/check-no-key.mjs   (also part of `npm test`; run it before committing)
// The update signing key must never be in this repository. This looks at every file git would see (tracked, or
// new and not ignored) and fails if one is named like the key or reads like a minisign secret key.
// Only the beginning of each file is looked at, and nothing of any file is printed, only its name.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const HEAD = 'untrusted comment: minisign encrypted secret key'
// The same words as they begin when the whole key file is base64 (how the Tauri CLI writes it).
const HEAD_B64 = Buffer.from(HEAD).toString('base64').slice(0, 60)
export function looksLikeKey(name, startOfFile) {
  const base = path.basename(name).toLowerCase()
  if (base === 'updater.key' || (base.endsWith('.key') && !base.endsWith('.pub.key'))) return true
  const text = startOfFile.toString('latin1')
  return text.includes(HEAD) || text.includes(HEAD_B64) || /untrusted comment: (rsign|minisign) (encrypted )?secret key/i.test(text)
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const names = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean)
  const bad = []
  for (const name of names) {
    const file = path.join(root, name)
    let start = Buffer.alloc(0)
    try { const fd = fs.openSync(file, 'r'); const buf = Buffer.alloc(4096); start = buf.subarray(0, fs.readSync(fd, buf, 0, 4096, 0)); fs.closeSync(fd) } catch { continue }
    // This script and its test name the words they look for; they are not keys.
    if (name === 'scripts/check-no-key.mjs' || name === 'scripts/check-no-key.test.mjs') continue
    if (looksLikeKey(name, start)) bad.push(name)
  }
  if (bad.length) { console.error('仓库里有疑似签名私钥的文件，先拿走再提交：\n  ' + bad.join('\n  ')); process.exit(1) }
  console.log(`check-no-key: ${names.length} files, no signing key among them`)
}
