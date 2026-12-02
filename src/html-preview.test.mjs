// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { JSDOM } from 'jsdom'
import { HTML_PREVIEW_CSP, MAX_HTML_PREVIEW, PreviewRefused, htmlPreview, htmlPreviewIsolated, isHtmlName, isHtmlPreviewable } from '../server/html-preview.mjs'

// What a colleague's page could carry to reach the person reading it: none of it may survive the cleaning.
const HOSTILE = `<!doctype html><html><head><meta charset="utf-8"><title>安全测试页</title>
<base href="https://evil.example/">
<meta http-equiv="refresh" content="0;url=https://evil.example/phish">
<meta name="referrer" content="unsafe-url">
<link rel="preload" href="https://evil.example/x.js" as="script"><link rel="stylesheet" href="http://evil.example/plain.css"><link rel="stylesheet" href="https://cdn.example.com/doc.css">
<style>body{background:#f5f4f0} h1{color:#244b40}</style>
<script>window.__pwned = 1</script>
</head><body>
<h1 style="letter-spacing:-1px">正常标题</h1><p>这段正文应该能看到。</p>
<img src="x" onerror="parent.postMessage('ran','*')"><img src="data:image/png;base64,iVBORw0KGgo=" alt="内嵌"><img src="images/local.png" alt="相对"><img src="https://cdn.example.com/logo.png" alt="外链">
<a href="javascript:alert(document.cookie)">点我</a><a href=" JaVaScRiPt:alert(1)">大小写</a><a href="https://www.example.com/isofix">外链</a><a href="#doc1">锚点</a><a href="../api/files">相对链接</a><a href="//evil.example/x">协议相对</a>
<iframe src="https://evil.example/frame"></iframe><iframe srcdoc="&lt;script&gt;alert(1)&lt;/script&gt;"></iframe>
<object data="https://evil.example/x.swf"></object><embed src="https://evil.example/y.swf">
<form action="https://evil.example/steal" method="post"><label>密码</label><input type="password" name="pw"><input type="text" value="用户名"><textarea>不该出现</textarea><select><option>选项</option></select><button type="submit">登录</button></form>
<svg><script>alert(2)</script><a xlink:href="javascript:alert(3)"><text x="0" y="15">svg 链接</text></a><use href="https://evil.example/sprite.svg#a"></use><foreignObject><p>外来物</p></foreignObject><circle cx="5" cy="5" r="4" fill="#1456f0"/></svg>
<p onclick="alert(4)" onmouseover="alert(5)">带事件的段落</p>
<noscript><img src="https://evil.example/pixel.gif">请开启脚本</noscript>
<table><tr><th colspan="2">表头</th></tr><tr><td>甲</td><td>乙</td></tr></table>
<details open><summary>折叠标题</summary><p><mark>高亮</mark></p></details>
<ul><li><input type="checkbox" checked> 已确认</li><li><input type="radio"> 单选</li></ul>
<!-- <script>alert(6)</script> -->
</body></html>`

// What a browser makes of a cleaned page: the elements and attributes it would really have.
const asBrowserSees = html => {
  const dom = new JSDOM(html)
  try {
    return [...dom.window.document.querySelectorAll('*')].map(node => ({ tag: node.localName.toLowerCase(), inSvg: Boolean(node.closest('svg')), attributes: [...node.attributes].map(a => [a.name.toLowerCase(), a.value]) }))
  } finally { dom.window.close() }
}
const NEVER = ['script', 'iframe', 'object', 'embed', 'base', 'meta', 'form', 'link', 'textarea', 'select', 'foreignobject', 'use', 'image']
const expectHarmless = html => {
  for (const { tag, inSvg, attributes } of asBrowserSees(html)) {
    expect(NEVER, tag).not.toContain(tag)
    if (tag === 'style') expect(inSvg).toBe(false)
    for (const [name, value] of attributes) {
      expect(name.startsWith('on'), `${tag} ${name}`).toBe(false)
      if (name === 'href') expect(value).toMatch(/^(?:https?:|mailto:|tel:|#)/i)
      if (name === 'src') expect(value).toMatch(/^data:image\//i)
      if (tag === 'input' && name === 'type') expect(['checkbox', 'radio']).toContain(value)
    }
  }
}

describe('a web page kept as an original, cleaned for showing', () => {
  it('leaves no way to run anything, send anything, fetch anything or move the page', () => {
    const out = htmlPreview(Buffer.from(HOSTILE))
    expect(out.startsWith('<!doctype html>\n')).toBe(true)
    for (const gone of ['<script', 'onerror', 'onclick', 'onmouseover', 'javascript:', 'JaVaScRiPt', '<iframe', 'srcdoc', '<object', '<embed', '<base', 'http-equiv', 'name="referrer"',
      '<meta', '<form', 'type="password"', 'type="text"', '用户名', '不该出现', '<select', '选项', 'xlink:href', '<use', 'foreignobject', 'foreignObject', '<link', 'pixel.gif',
      '请开启脚本', '<!--', 'evil.example', 'cdn.example.com', 'images/local.png']) {
      expect(out, gone).not.toContain(gone)
    }
    expectHarmless(out)
  })

  it('keeps what makes the page look like itself', () => {
    const out = htmlPreview(Buffer.from(HOSTILE))
    for (const kept of ['<title>安全测试页</title>', '<style>body{background:#f5f4f0} h1{color:#244b40}</style>', '<h1 style="letter-spacing:-1px">正常标题</h1>', '这段正文应该能看到。',
      '<th colspan="2">表头</th>', '<details open', '<summary>折叠标题</summary>', '<mark>高亮</mark>', 'src="data:image/png;base64,iVBORw0KGgo="', '<circle', 'fill="#1456f0"',
      '<p>带事件的段落</p>', '<button>登录</button>', '密码']) {
      expect(out, kept).toContain(kept)
    }
    // A picture from an address shows what it is of instead.
    expect(out).toContain('<img alt="外链" />')
  })

  it('opens links elsewhere in a tab of their own, keeps anchors in the page and drops addresses relative to nothing', () => {
    const out = htmlPreview(Buffer.from(HOSTILE))
    expect(out).toContain('<a href="https://www.example.com/isofix" target="_blank" rel="noopener noreferrer">外链</a>')
    expect(out).toContain('<a href="#doc1">锚点</a>')
    expect(out).toContain('<a>相对链接</a>')
    expect(out).toContain('<a>协议相对</a>')
    expect(out).toContain('<a>点我</a>')
    expect(out).toContain('<img alt="相对" />')
  })

  it('shows ticked boxes as ticked, and no box can be changed', () => {
    const out = htmlPreview(Buffer.from(HOSTILE))
    expect(out).toMatch(/<input type="checkbox" checked(="")? disabled(="")? \/>/)
    expect(out).toMatch(/<input type="radio" disabled(="")? \/>/)
  })

  it('is not fooled where the cleaner and a browser would read a page differently', () => {
    // A browser ends a <style> at "</style/" too, and inside <svg> it reads <style> as markup.
    for (const page of ['<style>a{}</style/><img src=x onerror=alert(1)><p>正文</p>', '<style>a{}</style \t><img src=x onerror=alert(1)><p>正文</p>',
      '<svg><style><img src=x onerror=alert(1)></style></svg><p>正文</p>', '<svg><g><style><p></p><a target=_top href="https://evil.example/">x</a><form><input type=password></form></style></g></svg><p>正文</p>',
      '<math><style><img src=x onerror=alert(1)></style></math><p>正文</p>', '<STYLE>a{}</STYLE ><iframe src=https://evil.example></iframe><p>正文</p>']) {
      let out
      try { out = htmlPreview(Buffer.from(page)) } catch (error) { expect(error).toBeInstanceOf(PreviewRefused); continue }
      expectHarmless(out)
      expect(out).toContain('正文')
    }
  })

  it('cleans a large page in time linear to its size', () => {
    // Each dropped field used to copy everything written so far: 2 MB of them took a quarter of a minute.
    const page = Buffer.from(('<p>周报</p>' + `<div data-x="${'a'.repeat(30)}"><input></div>`).repeat(12000))
    const started = Date.now()
    const out = htmlPreview(page)
    expect(Date.now() - started).toBeLessThan(5000)
    expect(out).toContain('<p>周报</p>')
    expect(out).not.toContain('<input')
  })

  it('refuses a page too large to clean, and one that takes too long, as a download only', async () => {
    expect(() => htmlPreview(Buffer.alloc(MAX_HTML_PREVIEW + 1, 'a'))).toThrow(PreviewRefused)
    await expect(htmlPreviewIsolated(Buffer.from('<p>' + '正文'.repeat(50000) + '</p>'), { timeoutMs: 1 })).rejects.toBeInstanceOf(PreviewRefused)
    expect(await htmlPreviewIsolated(Buffer.from('<h1>知识稿</h1><script>x()</script>'))).toContain('<h1>知识稿</h1>')
  })

  it('reads a GBK page as Chinese', () => {
    const gbk = Buffer.concat([Buffer.from('<html><head><meta charset="gb2312"><title>旧页</title></head><body><p>'), Buffer.from('d6aacab6b1edb8f1d6d0cec4', 'hex'), Buffer.from('</p></body></html>')])
    const out = htmlPreview(gbk)
    expect(out).toContain('<p>知识表格中文</p>')
    expect(out).not.toContain('gb2312')
  })

  it('is served sandboxed with no scripts, no own origin, no forms, nothing fetched and no way out of its frame but a new tab', () => {
    expect(HTML_PREVIEW_CSP.startsWith('sandbox allow-popups allow-popups-to-escape-sandbox;')).toBe(true)
    for (const never of ['allow-scripts', 'allow-same-origin', 'allow-forms', 'allow-top-navigation', 'allow-modals', "'unsafe-eval'", 'script-src', 'https:', 'http:', '*']) expect(HTML_PREVIEW_CSP).not.toContain(never)
    for (const rule of ["default-src 'none'", "img-src data:", "style-src 'unsafe-inline'", "form-action 'none'", "base-uri 'none'", "frame-ancestors 'self'"]) expect(HTML_PREVIEW_CSP).toContain(rule)
  })

  it('knows a web page by its name, and one too large to clean in memory', () => {
    expect(isHtmlName('知识稿.HTML')).toBe(true)
    expect(isHtmlName('旧网页.htm')).toBe(true)
    expect(isHtmlName('报告.pdf')).toBe(false)
    expect(isHtmlName('html')).toBe(false)
    expect(MAX_HTML_PREVIEW).toBe(2 * 1024 * 1024)
    expect(isHtmlPreviewable('a.html', MAX_HTML_PREVIEW)).toBe(true)
    expect(isHtmlPreviewable('a.html', MAX_HTML_PREVIEW + 1)).toBe(false)
    expect(isHtmlPreviewable('a.pdf', 10)).toBe(false)
    expect(isHtmlPreviewable('a.html', Number.NaN)).toBe(false)
  })
})
