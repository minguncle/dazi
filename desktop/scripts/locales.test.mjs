import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import { readAsset } from './shell-assets.mjs'

const read = lang => JSON.parse(fs.readFileSync(new URL('../src/locales/' + lang + '.json', import.meta.url)))
const en = read('en'), zh = read('zh-CN')
const parameters = value => [...new Set(value.match(/\{\w+\}/g))].sort()

test('English and Simplified Chinese contain identical message IDs and parameters', () => {
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort())
  for (const id of Object.keys(en)) {
    assert.ok(en[id].trim() && zh[id].trim(), id)
    assert.deepEqual(parameters(en[id]), parameters(zh[id]), id)
  }
})

test('the local page follows system language until the user saves a preference', async () => {
  const script = await readAsset('i18n.js')
  for (const [system, saved, expected] of [['zh-TW', null, 'zh-CN'], ['fr-FR', null, 'en'], ['en-US', 'zh-CN', 'zh-CN']]) {
    const label = { dataset: { msg: 'brand' } }, picker = {}
    const storage = new Map([['potluck.uiLanguage', saved]])
    const document = { documentElement: {}, querySelectorAll: () => [label], getElementById: () => picker }
    const page = vm.createContext({ document, navigator: { language: system }, window: {},
      localStorage: { getItem: k => storage.get(k), setItem: (k, v) => storage.set(k, v) } })
    vm.runInContext(script, page)
    assert.equal(document.documentElement.lang, expected)
    const next = expected === 'en' ? 'zh-CN' : 'en'
    page.applyLanguage(next)
    assert.equal(storage.get('potluck.uiLanguage'), next)
    assert.equal(label.textContent, next === 'en' ? 'Potluck' : '搭伙')
  }
})

test('message IDs used by the shell exist in the shared catalog', () => {
  const check = (path, pattern) => {
    const source = fs.readFileSync(new URL('../' + path, import.meta.url), 'utf8')
    for (const [, id] of source.matchAll(pattern)) assert.ok(Object.hasOwn(en, id), path + ': ' + id)
  }
  for (const page of ['chrome', 'island', 'server']) check('src/' + page + '.html', /data-(?:msg|title|label)="([^"]+)"/g)
  for (const file of ['chrome', 'island', 'server', 'island-logic', 'shell-logic']) check('src/' + file + '.js', /\bt\('([^']+)'/g)
  for (const file of fs.readdirSync(new URL('../src-tauri/src/', import.meta.url)).filter(name => name.endsWith('.rs'))) {
    check('src-tauri/src/' + file, /i18n::(?:t|render)\("([^"]+)"/g)
  }
})
