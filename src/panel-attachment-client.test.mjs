// @vitest-environment node
// 钉住：客户端里原件在面板里打开、不去开新标签页；网页版照旧开新标签页；客户端说文件下完了，提示带「打开」
// 「在文件夹中显示」；PDF 的打开地址不带沙箱（浏览器自带的 PDF 查看器在沙箱里起不来），别的类型照旧带。
import { readFileSync } from 'node:fs'
import { expect, test, vi } from 'vitest'
import { openPanelFixture, PANEL } from './panel-open-fixture.mjs'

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

function originals({ client, head = async () => ({ ok: true }), apiGate = null }) {
  const calls = { open: [], text: [], frame: [], lightbox: [], toast: [], api: [], saved: [], head: [] }
  const src = cut('  const TEXT_PREVIEWABLE = ', '\n  function findGroupMessage(')
  const api = async (path, opts = {}) => {
    calls.api.push(path)
    if (apiGate) await apiGate(path)
    if (opts.raw) return { text: async () => '# 标题\n正文', blob: async () => ({}) }
    return { url: 'https://dazi.example/kb-projects/panel/skill-api/view/m1/f1?t=abc' }
  }
  const window = { open: (...a) => { calls.open.push(a); return null } }
  const fetch = async (url, opts) => { calls.head.push([url, opts]); return head(url) }
  const make = compile('inClient', 'guard', 'api', 'toast', 'showText', 'showFrame', 'openImageLightbox', 'window', 'location', 'el', 'withDownloadBusy',
    'saveBlob', 'downloadLargeFile', 'STREAM_DOWNLOAD_FROM', 'IMAGE_EXT', 'fetch', `${src}; return { openOriginal, bump: () => { previewSeq++ } }`)
  const { openOriginal, bump } = make(() => client, fn => (...a) => fn(...a), api, (...a) => calls.toast.push(a), (...a) => calls.text.push(a), (...a) => calls.frame.push(a),
    (...a) => calls.lightbox.push(a), window, { href: 'https://dazi.example/app', origin: 'https://dazi.example' }, (tag, attrs) => ({ tag, ...attrs }), fn => fn,
    (...a) => calls.saved.push(a), (...a) => calls.saved.push(a), 50 * 1024 * 1024, /\.(png|jpe?g|webp|gif)$/i, fetch)
  return { openOriginal, bump, calls }
}

test('客户端里点文字附件：在面板里打开，带「下载原件」，不开新标签页、不提示允许弹窗', async () => {
  const { openOriginal, calls } = originals({ client: true })
  await openOriginal('m1', 'f1', { name: '排查.md', size: 120 })
  expect(calls.open).toEqual([])
  expect(calls.toast).toEqual([])
  expect(calls.text).toHaveLength(1)
  expect(calls.text[0][0]).toBe('排查.md')
  expect(calls.text[0][1]).toContain('正文')
  expect(calls.text[0][2].map(b => b.text)).toEqual(['下载原件'])
})

test('客户端里点 PDF：进面板里的预览框，框上不加沙箱；视频这类照旧加', async () => {
  const { openOriginal, calls } = originals({ client: true })
  await openOriginal('m1', 'f1', { name: '报告.pdf', size: 120 })
  await openOriginal('m1', 'f1', { name: '录屏.mp4', size: 120 })
  expect(calls.open).toEqual([])
  expect(calls.frame).toHaveLength(2)
  expect(calls.frame[0][1]).toBe('https://dazi.example/kb-projects/panel/skill-api/view/m1/f1?t=abc')
  expect(calls.frame[0][3]).toEqual({ sandbox: null })
  expect(calls.frame[1][3]).toEqual({})
  // 先问一声这个地址是不是搭子自己回（不跟着跳、不带凭证）
  expect(calls.head[0][1]).toMatchObject({ method: 'HEAD', redirect: 'manual', credentials: 'omit' })
})

test('存在对象存储里的原件（打开地址会跳去桶）：不往框里放，改为下载并说一声', async () => {
  const { openOriginal, calls } = originals({ client: true, head: async () => ({ ok: false, type: 'opaqueredirect' }) })
  await openOriginal('m1', 'f1', { name: '大报告.pdf', size: 30 * 1024 * 1024 })
  expect(calls.frame).toEqual([])
  expect(calls.open).toEqual([])
  expect(calls.toast.map(t => t[0])).toEqual(['这个文件在客户端里放不出来，改为下载'])
  expect(calls.saved).toHaveLength(1)
})

test('先点的附件回得晚、后点的已经打开或阅读器已关：晚到的不再弹出来', async () => {
  let release
  const gate = new Promise(r => { release = r })
  let first = true
  const { openOriginal, bump, calls } = originals({ client: true, apiGate: async () => { if (first) { first = false; await gate } } })
  const slow = openOriginal('m1', 'fa', { name: '甲.md', size: 9 })
  await openOriginal('m1', 'fb', { name: '乙.md', size: 9 })
  expect(calls.text.map(t => t[0])).toEqual(['乙.md'])
  release(); await slow
  expect(calls.text.map(t => t[0])).toEqual(['乙.md'])
  // 关掉阅读器（关闭时序号往前走）之后才回来的，也不弹
  let release2
  const gate2 = new Promise(r => { release2 = r })
  const b = originals({ client: true, apiGate: () => gate2 })
  const late = b.openOriginal('m1', 'fc', { name: '丙.pdf', size: 9 })
  b.bump(); release2(); await late
  expect(b.calls.frame).toEqual([])
})

test('客户端里点图片进看图；打开地址不在本站时改为下载，不往框里放', async () => {
  const a = originals({ client: true })
  await a.openOriginal('m1', 'f1', { name: '截图.png', size: 9 })
  expect(a.calls.lightbox).toEqual([[{ messageId: 'm1', fileId: 'f1', fileName: '截图.png', fileSize: 9 }]])
  const src = cut('  function sameOriginSrc(', '\n  async function previewOriginalInClient(')
  const sameOriginSrc = compile('location', `${src}; return sameOriginSrc`)({ href: 'https://dazi.example/app', origin: 'https://dazi.example' })
  for (const bad of ['', 'https://elsewhere.example/kb-projects/panel/skill-api/view/m/f?t=1', '/app', '/kb-projects/panel/skill-api/view/m/f', 'blob:https://dazi.example/1', 'javascript:alert(1)']) expect(sameOriginSrc(bad), bad).toBe('')
  expect(sameOriginSrc('/api/kb-projects/panel/skill-api/view/m/f?t=1')).toBe('https://dazi.example/api/kb-projects/panel/skill-api/view/m/f?t=1')
})

test('网页版照旧：开新标签页，被拦时才提示', async () => {
  const { openOriginal, calls } = originals({ client: false })
  openOriginal('m1', 'f1', { name: '排查.md', size: 120 })
  await vi.waitFor(() => expect(calls.toast).toHaveLength(1))
  expect(calls.open).toEqual([['', '_blank']])
  expect(calls.toast[0][0]).toBe('请允许浏览器弹出新标签页')
  expect(calls.text).toEqual([])
  expect(calls.frame).toEqual([])
})

function downloads({ shell, wait = 30 }) {
  const toasts = [], listeners = {}
  const window = { __zhiyuanShell: shell, addEventListener: (name, fn) => { listeners[name] = fn } }
  const src = cut('  const shellDownloads = () => {', '\n  // While a download button')
    .replace('const SHELL_DOWNLOAD_WAIT_MS = 2500', `const SHELL_DOWNLOAD_WAIT_MS = ${wait}`)
  const { noteDownloaded } = compile('inClient', 'toast', 'window', `${src}; return { noteDownloaded }`)(() => Boolean(shell), (...a) => toasts.push(a), window)
  return { noteDownloaded, toasts, fire: detail => listeners['zhiyuan-download']({ detail }) }
}

test('客户端说文件下完了：提示「已下载」，带「打开」「在文件夹中显示」，点了交给客户端', async () => {
  const done = []
  const shell = { downloads: { open: async id => { done.push(['open', id]) }, reveal: async id => { done.push(['reveal', id]) } } }
  const { noteDownloaded, toasts, fire } = downloads({ shell })
  noteDownloaded('排查.md')
  fire({ id: 'd1', name: '排查 (1).md', ok: true, canOpen: true })
  expect(toasts).toHaveLength(1)
  expect(toasts[0][0]).toBe('已下载「排查 (1).md」')
  expect(toasts[0][2].actions.map(a => a.label)).toEqual(['打开', '在文件夹中显示'])
  toasts[0][2].actions[0].onAction(); toasts[0][2].actions[1].onAction()
  await vi.waitFor(() => expect(done).toEqual([['open', 'd1'], ['reveal', 'd1']]))
  // 客户端已经说过了，页面不再补那句「开始下载」
  await new Promise(r => setTimeout(r, 80))
  expect(toasts).toHaveLength(1)
})

test('连着下两个文件、客户端只说了一个：另一个照旧说「开始下载」', async () => {
  const { noteDownloaded, toasts, fire } = downloads({ shell: { downloads: { open: async () => {}, reveal: async () => {} } } })
  noteDownloaded('甲.md'); noteDownloaded('乙.md')
  fire({ id: 'd1', name: '甲.md', ok: true, canOpen: true })
  await new Promise(r => setTimeout(r, 90))
  expect(toasts.map(t => t[0])).toEqual(['已下载「甲.md」', '开始下载「乙.md」，默认存到「下载」文件夹'])
})

test('不让直接打开的文件只给「在文件夹中显示」；客户端说没打开时把原因说出来；下载失败有提示', async () => {
  const shell = { downloads: { open: async () => {}, reveal: async () => { throw new Error('文件已经不在原来的位置了') } } }
  const { toasts, fire } = downloads({ shell })
  fire({ id: 'd2', name: '安装包.exe', ok: true, canOpen: false })
  expect(toasts[0][2].actions.map(a => a.label)).toEqual(['在文件夹中显示'])
  toasts[0][2].actions[0].onAction()
  await vi.waitFor(() => expect(toasts).toHaveLength(2))
  expect(toasts[1].slice(0, 2)).toEqual(['文件已经不在原来的位置了', 'warn'])
  fire({ id: 'd3', name: '周报.docx', ok: false, canOpen: false })
  expect(toasts[2].slice(0, 2)).toEqual(['「周报.docx」没有下载成，再点一次试试', 'warn'])
})

test('客户端一直没说话时，页面照旧说「开始下载」；网页版和老客户端马上说；大文件先说开始', async () => {
  const quiet = downloads({ shell: { downloads: { open: async () => {}, reveal: async () => {} } } })
  quiet.noteDownloaded('排查.md')
  expect(quiet.toasts).toEqual([])
  await vi.waitFor(() => expect(quiet.toasts).toHaveLength(1))
  expect(quiet.toasts[0][0]).toBe('开始下载「排查.md」，默认存到「下载」文件夹')
  quiet.noteDownloaded('大文件.zip', { slow: true })
  expect(quiet.toasts[1][0]).toBe('开始下载「大文件.zip」，下完会在这里提示')
  for (const shell of [undefined, {}]) {
    const old = downloads({ shell })
    old.noteDownloaded('排查.md')
    expect(old.toasts.map(t => t[0])).toEqual(['开始下载「排查.md」，默认存到「下载」文件夹'])
    old.fire({ id: 'x', name: 'x', ok: true, canOpen: true })
    expect(old.toasts).toHaveLength(1)
  }
})

test('PDF 的打开地址不带沙箱、只当 PDF 回；网页原件照旧在沙箱里', async () => {
  const files = new Map([
    ['a'.repeat(32), { name: '报告.pdf', mime: 'application/pdf', data: Buffer.from('%PDF-1.4\n') }],
    ['b'.repeat(32), { name: '页面.html', mime: 'text/html', data: Buffer.from('<script>1</script>') }],
  ])
  const f = await openPanelFixture({ people: { a: { id: 'u-a', name: '甲' }, b: { id: 'u-b', name: '乙' } }, messageOptions: {
    keptFile: async (_, fileId) => ({ fileId, fileName: files.get(fileId).name, fileSize: files.get(fileId).data.length }),
    openFile: async id => ({ ...files.get(id), buffer: files.get(id).data, size: files.get(id).data.length }),
  } })
  try {
    const a = await f.webSignIn('a'), b = await f.webSignIn('b')
    await f.installSkill('a')
    const sent = await f.call(a.session, 'POST', 'messages', { to: 'u-b', body: '看看', files: [...files.keys()] })
    expect(sent.status).toBe(200)
    const id = sent.data.id ?? sent.data.message?.id
    const open = async fileId => {
      const minted = await f.call(b.session, 'POST', `messages/${id}/files/${fileId}/view`, {})
      expect(minted.status).toBe(200)
      return fetch(f.origin + minted.data.url.replace('/api/kb-projects/panel/skill-api', PANEL))
    }
    const pdf = await open('a'.repeat(32))
    expect(pdf.status).toBe(200)
    expect(pdf.headers.get('content-type')).toBe('application/pdf')
    expect(pdf.headers.get('x-content-type-options')).toBe('nosniff')
    expect(pdf.headers.get('content-security-policy')).toBe("default-src 'none'; frame-ancestors 'self'")
    const page = await open('b'.repeat(32))
    expect(page.headers.get('content-security-policy')).toMatch(/^sandbox allow-scripts/)
    expect(page.headers.get('content-security-policy')).not.toContain('allow-same-origin')
  } finally { await f.close() }
})

test('看图里的「新标签打开」在客户端里收起；阅读器关掉时把预览框清空', () => {
  expect(html).toContain('newTabBtn.hidden = inClient() || Boolean(cur.localOnly && !cur.localUrl)')
  expect(html).toContain("$('viewer').addEventListener('close', () => { previewSeq++; clearViewerFrame() })")
  expect(cut('  function openKbPreviewTab(doc) {', "const tab = window.open('', '_blank')")).toContain('if (inClient()) return guard(')
})
