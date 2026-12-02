import { convertStaticHtml } from '../server/static-html.mjs'
import { validatePublicWebUrl } from '../server/import-validation.mjs'
import { it, expect } from 'vitest'
import JSZip from 'jszip'
import * as clients from '../server/file-parse.mjs'
import { errorMessage } from '../server/i18n/index.mjs'
// What a refusal says to someone reading Chinese, the words these tests check (docs/i18n.md).
const inChinese = promise => promise.then(() => { throw new Error('not refused') }, error => errorMessage(error, 'zh-CN'))
it('preserves multiline shared strings without shifting Excel cell indices',async()=>{
  const zip=new JSZip()
  zip.file('xl/sharedStrings.xml','<sst><si><t>第一行\n第二行</t></si><si><t>客户乙</t></si></sst>')
  zip.file('xl/worksheets/sheet1.xml','<worksheet><row><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row></worksheet>')
  const text=await clients.parseFile(await zip.generateAsync({type:'nodebuffer'}),'名单.xlsx')
  expect(text).toContain('A1: 第一行\n第二行 | B1: 客户乙')
})

it('extracts office source text locally without network access', async () => {
  const zip = new JSZip(); zip.file('word/document.xml', '<w:document xmlns:w="x"><w:p><w:r><w:t>合同内容</w:t></w:r></w:p></w:document>')
  const text = await clients.parseFile(await zip.generateAsync({ type: 'nodebuffer' }), '合同.docx')
  expect(text).toContain('合同内容')
  expect(await clients.parseFile(Buffer.from('正文'), '资料.txt')).toBe('正文')
  await expect(clients.parseFile(Buffer.from('x'), '资料.exe')).rejects.toMatchObject({ code: 'UNSUPPORTED' })
})
it('a web page too big to turn into text is refused before its DOM is built, so it cannot exhaust the server', async () => {
  const page = Buffer.from(`<html><body>${'<p>字</p>'.repeat(Math.ceil((clients.MAX_HTML_PARSE + 1) / 10))}</body></html>`)
  expect(page.length).toBeGreaterThan(clients.MAX_HTML_PARSE)
  await expect(clients.parseFile(page, '报告.html')).rejects.toMatchObject({ statusCode: 400, code: 'FILE_HTML_TOO_LARGE' })
  expect(await inChinese(clients.parseFile(page, '报告.html'))).toMatch(/转不出文字/)
  expect(await clients.parseFile(Buffer.from('<html><body><p>小页面</p></body></html>'), '报告.html')).toContain('小页面')
})

it('a web page filed under a title of its own comes back as its body; document mode keeps the file name as its heading', async () => {
  const page = Buffer.from('<html><head><title>收录预览</title></head><body><h1>项目知识</h1><table><tr><th>篇目</th><th>标题</th></tr><tr><td>1</td><td><a href="#doc1">背景</a></td></tr></table></body></html>')
  const body = await clients.parseFile(page, '知识稿.html', { bodyOnly: true })
  expect(body.startsWith('# 项目知识')).toBe(true)
  expect(body).toContain('| 1 | 背景 |')
  expect(body).not.toContain('知识稿.html')
  expect(body).not.toContain('源文件：')
  // The line about where it came from is in the language of whoever files it: here Chinese.
  expect(await clients.parseFile(page, '知识稿.html', { locale: 'zh-CN' })).toMatch(/^# 知识稿\.html\n\n> 源文件：/)
  // A page saved from a Chinese site in GBK reads as Chinese either way.
  const gbk = Buffer.concat([Buffer.from('<html><head><meta charset="gbk"></head><body><p>'), Buffer.from('d6aacab6b1edb8f1d6d0cec4', 'hex'), Buffer.from('</p></body></html>')])
  expect(await clients.parseFile(gbk, '旧网页.htm', { bodyOnly: true })).toBe('知识表格中文')
  // Other files take no notice of the option.
  expect(await clients.parseFile(Buffer.from('纯文本'), '说明.txt', { bodyOnly: true })).toBe('纯文本')
})

it('extracts a readable webpage into Markdown and rejects private network targets', async () => {
  const converted = convertStaticHtml(`<!doctype html><html><head><title>测试文章</title></head><body><article><h1>测试文章</h1><p>这是足够清楚的网页正文内容，用于知识库导入。</p></article></body></html>`, { sourceUrl: 'https://example.com/post', locale: 'zh-CN' })
  expect(converted.title).toBe('测试文章')
  expect(converted.markdown).toContain('原网页：[https://example.com/post](https://example.com/post)')
  expect(converted.markdown).toContain('网页正文内容')
  expect(await inChinese(validatePublicWebUrl('http://127.0.0.1/private'))).toContain('内网')
  expect(await inChinese(validatePublicWebUrl('https://internal.example/private', async () => [{ address: '192.168.1.10' }]))).toContain('内网')
})

it('says what it adds of its own, and why it refuses, in the language of whoever files the text', async () => {
  const zip = new JSZip()
  zip.file('ppt/slides/slide1.xml', '<p:sld xmlns:a="x" xmlns:p="y"><a:p><a:r><a:t>开场</a:t></a:r></a:p></p:sld>')
  zip.file('ppt/slides/slide2.xml', '<p:sld xmlns:a="x" xmlns:p="y"><a:p><a:r><a:t>Agenda</a:t></a:r></a:p></p:sld>')
  const deck = await zip.generateAsync({ type: 'nodebuffer' })
  expect(await clients.parseFile(deck, '发布会.pptx', { locale: 'zh-CN' })).toBe('## 第 1 页\n\n开场\n\n## 第 2 页\n\nAgenda')
  expect(await clients.parseFile(deck, 'launch.pptx', { locale: 'en' })).toBe('## Slide 1\n\n开场\n\n## Slide 2\n\nAgenda')
  // Nobody named: the default language.
  expect(await clients.parseFile(deck, 'launch.pptx')).toMatch(/^## Slide 1\n/)
  const refusal = await clients.parseFile(Buffer.from('x'), 'tool.exe').catch(error => error)
  expect(refusal).toMatchObject({ statusCode: 400, code: 'UNSUPPORTED' })
  expect(errorMessage(refusal, 'en')).toBe("This file type isn't supported yet, so it wasn't synced to OpenViking.")
  expect(errorMessage(refusal, 'zh-CN')).toBe('暂不支持此文件类型，未同步到 OpenViking')
})
