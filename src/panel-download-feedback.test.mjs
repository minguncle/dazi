// @vitest-environment node
// 钉住两件事：下载按钮在文件到手前只认第一下、显示「下载中…」；每条下载路径下完都出提示。
import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'
import { expect, test } from 'vitest'

const html = readFileSync(new URL('../server/skill-assets/panel.html', import.meta.url), 'utf8')

const words = JSON.parse(readFileSync(new URL('../server/i18n/locales/zh-CN/panel-a.json', import.meta.url), 'utf8'))
const translate = (key, args = {}) => words[key].replace(/\{(\w+)\}/g, (_, field) => args[field])
const compile = (...args) => new Function('t', ...args).bind(null, translate)

function cut(startMark, endMark) {
  const i = html.indexOf(startMark)
  expect(i, startMark).toBeGreaterThan(-1)
  const j = html.indexOf(endMark, i)
  expect(j, endMark).toBeGreaterThan(i)
  return html.slice(i, j)
}
const busySource = () => cut('const busyDownloads = new WeakSet()', '\n  // ---- Pure Settled Group')

test('下载按钮在文件到手前不再接第二下，按钮显示「下载中…」，结束后复原', async () => {
  const { window } = new JSDOM('<button><svg></svg><span>下载原件</span></button>')
  const withDownloadBusy = compile(`${busySource()}; return withDownloadBusy`)()
  const btn = window.document.querySelector('button')
  let calls = 0, release
  const handler = withDownloadBusy(() => { calls++; return new Promise(r => { release = r }) })
  const first = handler({ currentTarget: btn })
  expect(btn.disabled).toBe(true)
  expect(btn.querySelector('span').textContent).toBe('下载中…')
  for (let k = 0; k < 5; k++) await handler({ currentTarget: btn })
  expect(calls).toBe(1)
  release()
  await first
  expect(btn.disabled).toBe(false)
  expect(btn.getAttribute('aria-busy')).toBe(null)
  expect(btn.querySelector('span').textContent).toBe('下载原件')
  const again = handler({ currentTarget: btn })
  release()
  await again
  expect(calls).toBe(2)
})

test('下载失败也把按钮复原，可以再点', async () => {
  const { window } = new JSDOM('<button><span>下载原件</span></button>')
  const withDownloadBusy = compile(`${busySource()}; return withDownloadBusy`)()
  const btn = window.document.querySelector('button')
  await expect(withDownloadBusy(async () => { throw new Error('断网') })({ currentTarget: btn })).rejects.toThrow('断网')
  expect(btn.disabled).toBe(false)
  expect(btn.querySelector('span').textContent).toBe('下载原件')
})

test('纯文字的下载按钮也显示「下载中…」，只有图标的按钮只禁用不动图标', async () => {
  const { window } = new JSDOM('<button id="t">下载</button><button id="i"><svg></svg></button>')
  const withDownloadBusy = compile(`${busySource()}; return withDownloadBusy`)()
  let release
  const handler = withDownloadBusy(() => new Promise(r => { release = r }))
  const t = window.document.getElementById('t'), i = window.document.getElementById('i')
  const a = handler({ currentTarget: t })
  expect(t.textContent).toBe('下载中…')
  release(); await a
  expect(t.textContent).toBe('下载')
  const b = handler({ currentTarget: i })
  expect(i.disabled).toBe(true)
  expect(i.querySelector('svg')).not.toBe(null)
  release(); await b
  expect(i.disabled).toBe(false)
})

test('每条下载路径都出「开始下载」提示，知识库、聊天、附件箭头、群搜索和看图的下载按钮都防连点', () => {
  expect(cut('async function saveBlob(', '\n  }\n')).toContain('noteDownloaded(name)')
  expect(cut('async function downloadLargeFile(', '\n  }\n')).toContain('noteDownloaded(name, { slow: true })')
  expect(cut("class: 'file-chip-dl',", "icon('down', 13)")).toContain('onclick: withDownloadBusy(guard(')
  expect(cut('function groupSearchHit(', 'function renderGroupTaskHistorySection(')).toContain("if (kind === 'file') return renderGroupMaterial(gid, item)")
  expect(cut('function renderGroupMaterial(', 'function renderContextDrawer(')).toContain('renderFileChip(item.messageId,')
  const fileChip = cut('function renderFileChip(', 'function renderImageGallery(')
  expect(fileChip).toContain('onclick: opensGroupDownload ? withDownloadBusy(handleOpen) : handleOpen')
  expect(fileChip).toContain('return await downloadGroupFile()')
  expect(fileChip).toContain('? downloadLargeFile(messageId, a.fileId, label)')
  expect(fileChip).toContain(': saveBlob(await api(`groups/')
  // 页面只知道交出了下载，不说「已下载」
  expect(cut('function noteDownloaded(', '\n  }\n')).not.toContain('已下载')
  const lightbox = cut("$('lightbox-download').addEventListener", "$('lightbox-newtab')")
  expect(lightbox).toContain('withDownloadBusy(')
  expect(lightbox.match(/noteDownloaded\(/g)?.length).toBe(2)
  expect(html).toContain('onclick: withDownloadBusy(guard(async () => saveBlob(await api(`files/original?')
  expect(html.match(/text: t\('panel\.a\.file\.downloadOriginal'\), onclick: withDownloadBusy\(/g)?.length).toBe(3)
  expect(html).not.toMatch(/text: t\('panel\.a\.file\.downloadOriginal'\), onclick: guard\(/)
})

test('看图这类模态窗口开着时，提示挂进那个窗口里，不被遮住', () => {
  const src = cut('function toastHost() {', '\n  function toast(')
  const { window } = new JSDOM('<div id="toast-host" class="toast-host"></div><dialog id="d"></dialog>')
  const doc = window.document
  const el = (tag, attrs) => { const n = doc.createElement(tag); n.className = attrs.class; return n }
  const toastHost = compile('document', '$', 'el', `${src}; return toastHost`)(doc, id => doc.getElementById(id), el)
  expect(toastHost().id).toBe('toast-host')
  const d = doc.getElementById('d')
  d.setAttribute('open', '')
  d.matches = sel => sel === ':modal'
  const inner = toastHost()
  expect(inner.parentNode).toBe(d)
  expect(toastHost()).toBe(inner)
})
