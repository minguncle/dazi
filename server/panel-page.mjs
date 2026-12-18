import { readdirSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), 'panel-page')

function paths(dir) {
  const files = ['page.html']
  for (const type of ['css', 'js']) {
    const names = readdirSync(join(dir, type)).filter(n => n.endsWith('.' + type)).sort()
    if (!names.length) throw Error(type + '/ 缺少 .' + type + ' 文件，请恢复源文件')
    files.push(...names.map(n => type + '/' + n))
  }
  return files
}

// 骨架也按出现顺序分段，where 可以据此还原骨架内的行号。
export function assemble(files) {
  for (const [path, text] of files) {
    if (!text.endsWith('\n')) throw Error(path + ' 末尾缺换行，请在最后加一个换行')
  }
  const page = files.get('page.html')
  const parts = []
  let start = 1, offset = 0, line = 1
  function add(path, text) {
    const lines = text.split('\n').length - 1
    parts.push({ path, text, lines, start, line: path === 'page.html' ? line : 1 })
    start += lines
    if (path === 'page.html') line += lines + 1
    return text
  }
  const markers = /^__PANEL_(CSS|JS)__\r?\n/gm
  if ([...page.matchAll(markers)].map(m => m[1]).join() !== 'CSS,JS') {
    throw Error('page.html 请按顺序各保留一行 __PANEL_CSS__ 和 __PANEL_JS__')
  }
  const html = page.replace(markers, (marker, type, index) => {
    add('page.html', page.slice(offset, index))
    offset = index + marker.length
    return [...files].filter(([path]) => path.startsWith(type.toLowerCase() + '/'))
      .map(([path, text]) => add(path, text)).join('')
  })
  add('page.html', page.slice(offset))
  return { html, parts }
}

function loadSync(dir) {
  return assemble(new Map(paths(dir).map(path => [path, readFileSync(join(dir, path), 'utf8')])))
}

export function panelParts(dir = root) {
  return loadSync(dir).parts
}

export function readPanelHtmlSync(dir = root) {
  return loadSync(dir).html
}

export async function readPanelHtml(dir = root) {
  const files = await Promise.all(paths(dir).map(async path => [path, await readFile(join(dir, path), 'utf8')]))
  return assemble(new Map(files)).html
}
