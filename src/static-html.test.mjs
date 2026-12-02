import { describe, expect, it } from 'vitest'
import { convertStaticHtml, decodeHtml } from '../server/static-html.mjs'
import { errorMessage } from '../server/i18n/index.mjs'

// What the conversion writes of its own is in the storing person's language; these tests read Chinese (docs/i18n.md).
const zh = { locale: 'zh-CN' }
/** Why a page was refused, as someone reading Chinese is told it. */
const refusedInChinese = convert => { try { convert() } catch (error) { return errorMessage(error, 'zh-CN') } throw new Error('expected a refusal') }

describe('static HTML content extraction', () => {
  it('preserves structured content and literal data without running scripts', () => {
    const result = convertStaticHtml(`<title>Audience</title><h1>Tags</h1><ul><li>One</li></ul><table><tr><th>Name</th><th>Value</th></tr><tr><td>A</td><td>1</td></tr></table><a href="../guide">Guide</a><a href="javascript:alert(1)">unsafe</a><script>globalThis.__htmlExecuted=true; const labels=[{name:'A',score:2,enabled:true}]; let pathSets={sector:[['a','b'],['c']]}; var invalid=fetch('/api');</script><script type="application/json">{"count":3}</script>`, { sourceUrl: 'https://example.com/pages/tags/', ...zh })
    expect(result.markdown).toContain('| Name | Value |')
    expect(result.markdown).toContain('[Guide](https://example.com/pages/guide)')
    expect(result.markdown).not.toContain('javascript:')
    expect(result.literals.find(item => item.name === 'labels').value).toEqual([{ name: 'A', score: 2, enabled: true }])
    expect(result.literals.find(item => item.name === 'pathSets').value).toEqual({ sector: [['a', 'b'], ['c']] })
    expect(result.markdown).toContain('**score**：2')
    expect(result.warnings.join(' ')).toContain('invalid')
    expect(globalThis.__htmlExecuted).toBeUndefined()
  })
  it('uses explicit local provenance and splits long tables and data without losing rows', () => {
    const rows = Array.from({ length: 40 }, (_, i) => `<tr><td>row-${i}</td><td>${'内容'.repeat(20)}</td></tr>`).join('')
    const result = convertStaticHtml(`<h1>Local</h1><a href="relative">Relative</a><table><tr><th>ID</th><th>Text</th></tr>${rows}</table><script>const paths={items:[['first','last'],['hello','world']]}</script>`, { filename: 'saved.htm', maxPartChars: 1400, ...zh })
    expect(result.parts.length).toBeGreaterThan(1)
    expect(result.parts.every(part => part.markdown.length <= 1400)).toBe(true)
    expect(result.parts.every(part => part.markdown.includes('saved.htm'))).toBe(true)
    const combined = result.parts.map(part => part.markdown).join('\n')
    for (let i = 0; i < 40; i += 1) expect(combined).toContain(`| row-${i} |`)
    expect(combined).not.toContain('https://')
    expect(result.warnings.join(' ')).toContain('relative')
    expect(refusedInChinese(() => convertStaticHtml('<p>hello</p>', { sourceUrl: 'javascript:bad' }))).toContain('来源地址')
    expect(refusedInChinese(() => convertStaticHtml(`<table><tr><td>${'x'.repeat(5000)}</td></tr></table>`, { maxPartChars: 1000 }))).toContain('超过')
    // The refusals have a code, as every refusal does.
    const refusal = (() => { try { convertStaticHtml('<p>hello</p>', { sourceUrl: 'javascript:bad' }) } catch (error) { return error } })()
    expect(refusal).toMatchObject({ code: 'VIKING_HTML_REFUSED' })
    expect(errorMessage(refusal, 'en')).toBe('The source address must be a valid HTTP or HTTPS address.')
  })
  it('writes its notes and labels in English for someone who reads English', () => {
    const result = convertStaticHtml(`<title>Plan</title><p>See <a href="images/a.png">the chart</a>.</p><img src="images/b.png" alt="Funnel"><script>const goals={reach:3}; var later=fetch('/x')</script>`, { filename: 'plan.html', locale: 'en' })
    expect(result.markdown).toContain('> Source file: plan.html (a local file, with no web address given)')
    expect(result.markdown).toContain('## Embedded data: goals')
    expect(result.markdown).toContain('**goals/**\n- **reach**: 3')
    expect(result.markdown).toContain('[Picture: Funnel]')
    expect(result.markdown).toContain('## Extraction notes')
    expect(result.warnings).toContain('The variable later depends on an expression evaluated at run time, so it was neither run nor extracted; see the source file.')
    expect(result.warnings).toContain("2 link or picture addresses couldn't be turned into web addresses, so only their text was kept: images/a.png, images/b.png.")
    expect(convertStaticHtml('<p>x</p>', { sourceUrl: 'https://example.com/a', locale: 'en' }).markdown).toContain('> Web page: [https://example.com/a](https://example.com/a)')
  })
  it('preserves literal whitespace and dangerous-looking text as data, and warns for unsupported expressions', () => {
    const result = convertStaticHtml('<script>const data={text:"a  b", number:-3, none:null, escaped:"<img src=x>"}; const empty=[]; const bad={...data}; const sparse=[,1]; function render(){const local=123;}</script>', { filename: 'literal.html' })
    expect(result.markdown).toContain('a  b')
    expect(result.markdown).not.toContain('<img src=x>')
    expect(result.literals.find(item => item.name === 'data').value).toEqual({ text: 'a  b', number: -3, none: null, escaped: '<img src=x>' })
    expect(result.literals.some(item => item.name === 'local')).toBe(false)
    expect(result.warnings.join(' ')).toContain('bad')
    expect(result.warnings.join(' ')).toContain('sparse')
  })
  it('never splits a Unicode character between documents', () => {
    const result = convertStaticHtml(`<p>${'😀'.repeat(3000)}</p>`, { maxPartChars: 1001, filename: 'emoji.html' })
    const roundTripped = result.parts.map(part => Buffer.from(part.markdown).toString('utf8')).join('')
    expect(roundTripped).not.toContain('�')
    expect([...roundTripped].filter(character => character === '😀')).toHaveLength(3000)
  })
})

// A page kept as a file (an Agent's report, a page saved from a browser) has no address of its own: what it links to
// must still come through, and what it cannot point at must not bury the text in notes.
describe('a web page kept as a file', () => {
  const page = body => `<!doctype html><html><head><title>页标题</title><link rel="stylesheet" href="./page_files/a.css"></head><body>${body}</body></html>`
  it('keeps https links and pictures, drops in-page anchors quietly, and folds what cannot be resolved into one note', () => {
    const result = convertStaticHtml(page(`<p>见 <a href="https://www.example.com/isofix">ISOFIX 详解</a> 和 <a href="#doc1">第一篇</a>。</p>
      <img src="https://www.example.com/logo.png" alt="品牌标识"><img src="data:image/png;base64,iVBORw0KGgo=" alt="内嵌示意"><img src="images/a.png" alt="侧面实拍"><img src="images/b.png">
      <a href="https://www.example.com/"><img src="./page_files/logo.svg" alt="示例网"></a>`), { filename: 'saved.html', ...zh })
    expect(result.content).toContain('[ISOFIX 详解](https://www.example.com/isofix)')
    expect(result.content).toContain('![品牌标识](https://www.example.com/logo.png)')
    expect(result.content).toContain('第一篇')
    expect(result.content).not.toContain('](#doc1)')
    expect(result.content).toContain('[图片：内嵌示意]')
    expect(result.content).toContain('[图片：侧面实拍]')
    // A picture that is a link becomes the link's words, and the link stays a link.
    expect(result.content).toContain('[图片：示例网](https://www.example.com/)')
    expect(result.content).not.toContain('data:')
    expect(result.warnings.join(' ')).not.toContain('#doc1')
    expect(result.warnings.join(' ')).not.toContain('https://')
    // The page's own head (its stylesheet) is no part of the text and earns no note.
    expect(result.warnings.join(' ')).not.toContain('a.css')
    const notes = result.warnings.filter(w => w.includes('无法转成网页地址'))
    expect(notes).toHaveLength(1)
    expect(notes[0]).toContain('3 处')
    expect(notes[0]).toContain('images/a.png')
    expect(notes[0]).toContain('./page_files/logo.svg')
  })

  it('spreads merged cells over the places they cover and joins header rows into one', () => {
    const result = convertStaticHtml(page(`<table><caption>分渠道数据</caption>
      <thead><tr><th rowspan="2">渠道</th><th colspan="2">消耗（元）</th><th rowspan="2">点击成本</th></tr><tr><th>本周</th><th>上周</th></tr></thead>
      <tbody><tr><td>信息流</td><td>12,800</td><td>10,200</td><td>0.79</td></tr><tr><td>达人合作 | 置换</td><td>3,000</td><td>2,700</td><td>—</td></tr></tbody></table>
      <table><tr><th>大区</th><th>城市</th></tr><tr><td rowspan="2">华东</td><td>上海<table><tr><td>内层不算</td></tr></table></td></tr><tr><td>杭州</td></tr><tr><td colspan="2">合计两城</td></tr></table>`), { filename: 'saved.html' })
    expect(result.content).toContain('**分渠道数据**\n\n| 渠道 | 消耗（元） / 本周 | 消耗（元） / 上周 | 点击成本 |\n| --- | --- | --- | --- |\n| 信息流 | 12,800 | 10,200 | 0.79 |\n| 达人合作 \\| 置换 | 3,000 | 2,700 | — |')
    expect(result.content).toMatch(/\| 华东 \| 上海.*\|\n\| 华东 \| 杭州 \|\n\| 合计两城 \| 合计两城 \|/)
    // The nested table's row belongs to its cell, not to the outer table.
    expect(result.content).not.toMatch(/^\| 内层不算 \|/m)
  })

  it('keeps what an Agent-written page says and loses its controls: highlights, folded sections, headings', () => {
    const result = convertStaticHtml(page(`<main><header><h1>安全座椅项目知识</h1><p><mark><strong>重点：宝宝形象真实自然。</strong></mark></p></header>
      <h2>内容目录</h2><table><thead><tr><th>篇目</th><th>标题</th></tr></thead><tbody><tr><td>1</td><td><a href="#doc1">项目背景与范围</a></td></tr></tbody></table>
      <h2>项目正文</h2><button id="expand">展开全部正文</button><button id="collapse">收起全部正文</button>
      <details id="doc1"><summary>项目背景与范围<span>背景</span></summary><div class="body"><h3>项目做什么</h3><p><mark>更换假人后放大检查。</mark>织带要有压痕。</p></div></details>
      </main><script>document.querySelector('#expand').onclick=()=>document.querySelectorAll('details').forEach(x=>x.open=true)</script>`), { filename: '知识稿.html' })
    expect(result.content).toContain('# 安全座椅项目知识')
    expect(result.content).toContain('**重点：宝宝形象真实自然。**')
    expect(result.content).not.toContain('****')
    expect(result.content).toContain('| 1 | 项目背景与范围 |')
    expect(result.content).toContain('**项目背景与范围 背景**')
    expect(result.content).toContain('### 项目做什么')
    expect(result.content).toContain('**更换假人后放大检查。**织带要有压痕。')
    // A button is a line of its own, never run into the title that follows it.
    expect(result.content).toMatch(/\n收起全部正文\n\n\*\*项目背景与范围 背景\*\*/)
    expect(result.warnings.join(' ')).not.toContain('链接未解析')
    expect(result.content).not.toContain('#doc')
  })

  it('leaves out a saved page\'s menus and form fields but keeps every word of the page itself', () => {
    const result = convertStaticHtml(page(`<nav><a href="/">首页</a><a href="/car/">汽车频道</a></nav><div role="navigation">站内导航</div>
      <form action="/search"><label>站内搜索</label><input name="q" value="输入的词"><select><option>全部频道</option></select><textarea>留言内容</textarea><button>搜</button></form>
      <article><h1>选购指南</h1><p>先看接口。</p></article><aside><h3>热门文章</h3></aside><footer>© 示例网</footer>
      <ul><li><input type="checkbox" checked disabled> 已确认颜色</li><li><input type="checkbox"> 待核对标签</li></ul>`), { filename: 'saved.html' })
    for (const gone of ['首页', '汽车频道', '站内导航', '输入的词', '全部频道']) expect(result.content).not.toContain(gone)
    for (const kept of ['站内搜索', '留言内容', '搜', '# 选购指南', '先看接口。', '### 热门文章', '© 示例网']) expect(result.content).toContain(kept)
    expect(result.content).toMatch(/\[x\] +已确认颜色/)
    expect(result.content).toMatch(/\[ \] +待核对标签/)
  })

  it('keeps a page whole when asked not to split it, even with a line longer than a part may be', () => {
    const html = `<p>开头</p><pre><code>${'x'.repeat(30000)}</code></pre>`
    expect(refusedInChinese(() => convertStaticHtml(html, { filename: 'long.html' }))).toContain('超过')
    const whole = convertStaticHtml(html, { filename: 'long.html', split: false })
    expect(whole.content).toContain('x'.repeat(30000))
    expect(whole.parts).toEqual([{ title: whole.title, markdown: whole.markdown }])
  })

  // The three below are about time on purpose: each says how long its step may take, and is given room for a busy machine.
  it('cannot be made to spread a few kilobytes of table into millions of cells', () => {
    const started = Date.now()
    const spread = convertStaticHtml(`<table><tr>${'<td rowspan="0" colspan="50">x</td>'.repeat(40)}</tr>${'<tr></tr>'.repeat(4000)}</table>`, { filename: 'x.html', split: false })
    expect(Date.now() - started).toBeLessThan(10000)
    expect(spread.content.length).toBeLessThan(1000)
    expect(spread.content).toContain('x | x')
    // Cells pushed right by merged cells above them cannot widen it past the limit either.
    const pushed = convertStaticHtml(`<table>${Array.from({ length: 150 }, () => '<tr><td rowspan="0">a</td><td>b</td></tr>').join('')}</table>`, { filename: 'x.html', split: false })
    expect(pushed.content).not.toMatch(/^\| /m)
  }, 60_000)

  it('walks a long table row after row, every row kept', () => {
    const started = Date.now()
    const long = convertStaticHtml(`<table><tr><th>编号</th><th>内容</th></tr>${Array.from({ length: 2000 }, (_, i) => `<tr><td>${i}</td><td>行</td></tr>`).join('')}</table>`, { filename: 'x.html', split: false })
    expect(Date.now() - started).toBeLessThan(20000)
    expect(long.content).toContain('| 1999 | 行 |')
  }, 60_000)

  it('takes no longer over fifty thousand rows than it takes to read them', () => {
    // Looking a table's rows up through jsdom's `children` grew with the square of their number: this took minutes.
    const started = Date.now()
    expect(convertStaticHtml(`<table><tr><td>x</td></tr>${'<tr></tr>'.repeat(50000)}</table>`, { filename: 'x.html', split: false }).content).toContain('x')
    expect(Date.now() - started).toBeLessThan(20000)
  }, 60_000)

  it('holds a page kept whole to what its parts allowed altogether', () => {
    expect(refusedInChinese(() => convertStaticHtml(`<p>${'字'.repeat(2_000_001)}</p>`, { filename: 'big.html', split: false }))).toContain('安全上限')
    expect(convertStaticHtml(`<p>${'字'.repeat(1000)}</p>`, { filename: 'small.html', split: false }).content).toContain('字'.repeat(1000))
  })

  it('reads a page that says GBK but was saved again as UTF-8 as UTF-8', () => {
    expect(decodeHtml(Buffer.from('<meta charset="gbk"><p>其实是 UTF-8 的中文</p>'))).toContain('其实是 UTF-8 的中文')
    // Short GBK text that happens to be valid UTF-8 (知识 is) is still read as GBK: it holds no Chinese as UTF-8.
    expect(decodeHtml(Buffer.concat([Buffer.from('<meta charset="gbk"><p>'), Buffer.from('d6aacab6', 'hex')]))).toContain('知识')
  })

  it('reads the encoding a page declares: GBK pages saved from Chinese sites come out as Chinese', () => {
    const gbk = Buffer.concat([Buffer.from('<html><head><meta http-equiv="Content-Type" content="text/html; charset=gb2312"></head><body><p>'), Buffer.from('d6aacab6b1edb8f1d6d0cec4', 'hex'), Buffer.from('</p></body></html>')])
    expect(decodeHtml(gbk)).toContain('知识表格中文')
    expect(decodeHtml(Buffer.concat([Buffer.from('<meta charset="GBK"><p>'), Buffer.from('d6d0cec4', 'hex')]))).toContain('中文')
    expect(decodeHtml(Buffer.concat([Buffer.from('<meta charset="shift_jis"><p>'), Buffer.from('93fa967b8cea', 'hex')]))).toContain('日本語')
    expect(decodeHtml(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('<p>带 BOM</p>')]))).toBe('<p>带 BOM</p>')
    expect(decodeHtml(Buffer.from('<meta charset="no-such-thing"><p>按 UTF-8</p>'))).toContain('按 UTF-8')
    expect(decodeHtml(Buffer.from('<meta charset="utf-16"><p>其实是 UTF-8</p>'))).toContain('其实是 UTF-8')
  })
})
