// node --test scripts/check-no-key.test.mjs
// Made-up text only: no real key is read or written here.
import assert from 'node:assert/strict'
import test from 'node:test'
import { looksLikeKey } from './check-no-key.mjs'

const head = 'untrusted comment: minisign encrypted secret key'
test('a signing key is recognised by its name or by how it begins', () => {
  assert.equal(looksLikeKey('anything/updater.key', Buffer.from('x')), true)
  assert.equal(looksLikeKey('docs/UPDATER.KEY', Buffer.from('')), true)
  assert.equal(looksLikeKey('some/other.key', Buffer.from('')), true)
  assert.equal(looksLikeKey('notes.txt', Buffer.from(head + '\nRWRTY0Iy(made up)')), true)
  // The way the Tauri CLI writes it: the whole file base64.
  assert.equal(looksLikeKey('notes.txt', Buffer.from(Buffer.from(head + '\nRWRTY0Iy(made up)').toString('base64'))), true)
  assert.equal(looksLikeKey('env.sh', Buffer.from('export K="' + Buffer.from(head + '\nabc').toString('base64') + '"')), true)
  assert.equal(looksLikeKey('a.txt', Buffer.from('untrusted comment: rsign encrypted secret key\nabc')), true)
})
test('the public key and ordinary files are not', () => {
  const pub = 'untrusted comment: minisign public key: 5BC3C919F398F480\nRWSA(made up)'
  assert.equal(looksLikeKey('src-tauri/tauri.conf.json', Buffer.from(JSON.stringify({ pubkey: Buffer.from(pub).toString('base64') }))), false)
  assert.equal(looksLikeKey('updater.key.pub', Buffer.from(pub)), false)
  assert.equal(looksLikeKey('x-setup.exe.sig', Buffer.from(Buffer.from('untrusted comment: signature from tauri secret key\nRUSA').toString('base64'))), false)
  assert.equal(looksLikeKey('README.md', Buffer.from('生成密钥：npx tauri signer generate')), false)
  assert.equal(looksLikeKey('src/keyboard.js', Buffer.from('const key = 1')), false)
})
