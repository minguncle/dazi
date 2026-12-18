import { readFile } from 'node:fs/promises'

const source = new URL('../src/', import.meta.url)
export const assets = [
  'i18n.js', 'server.html', 'server.js', 'chrome.html', 'chrome.js', 'shell-logic.js',
  'poke.html', 'poke.js', 'island.html', 'island.js', 'island-logic.js', 'panel-bridge.js',
  ...['blue', 'teal', 'violet', 'olive', 'graphite'].flatMap(accent =>
    ['light', 'dark', 'idle'].map(mode => `brand/marks/pill-${accent}-${mode}.png`)),
]

export async function readAsset(name) {
  const file = new URL(name, source)
  if (name === 'i18n.js') {
    const catalogs = {}
    for (const language of ['en', 'zh-CN']) {
      catalogs[language] = JSON.parse(await readFile(new URL('locales/' + language + '.json', source), 'utf8'))
    }
    return (await readFile(file, 'utf8')).replace('__DAZI_CATALOGS__', () => JSON.stringify(catalogs))
  }
  return readFile(file)
}
