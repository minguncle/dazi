import { expect, test } from 'vitest'
import express from 'express'
import { refusalsAsPages, sendNotice } from '../server/notice-page.mjs'

async function serve(t) {
  const app = express()
  app.use(refusalsAsPages)
  app.get('/no/:status', (req, res) => res.status(Number(req.params.status)).json({ error: '<b>不在项目里</b>' }))
  app.get('/ok', (_req, res) => res.json({ fine: true }))
  app.get('/said', (_req, res) => sendNotice(res, { mood: 'happy', title: '连上了，<王>', link: { href: '/app', text: '打开搭子' } }))
  const server = await new Promise(done => { const s = app.listen(0, '127.0.0.1', () => done(s)) })
  t.onTestFinished(() => server.close())
  return (path, headers = {}) => fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers })
}
const tab = { 'Sec-Fetch-Dest': 'document', 'Accept-Language': 'zh-CN' }

test('浏览器直接打开报错的地址看到一页话，状态码不变；程序来的照旧拿 JSON', async t => {
  const get = await serve(t)
  expect(await (await get('/no/404', { ...tab, 'Accept-Language': 'en' })).text()).toContain('Page not found')
  for (const [status, title] of [[401, '先登录一下'], [403, '这里你还进不去'], [404, '这一页没找着'], [503, '搭子打了个盹']]) {
    const page = await get(`/no/${status}`, tab), html = await page.text()
    expect(page.status).toBe(status)
    expect(page.headers.get('content-type')).toContain('text/html')
    expect(html).toContain(title)
    expect(html).not.toContain('<b>不在')
    expect(await (await get(`/no/${status}`)).json()).toEqual({ error: '<b>不在项目里</b>' })
  }
  expect(await (await get('/ok', tab)).json()).toEqual({ fine: true })
})

test('这一页没有脚本，不取外面的东西，名字按文字显示', async t => {
  const page = await (await serve(t))('/said'), html = await page.text(), csp = page.headers.get('content-security-policy')
  expect(csp).toContain("default-src 'none'")
  expect(csp).toContain("frame-ancestors 'none'")
  expect(html).toContain(`<style nonce="${/nonce-([^']+)'/.exec(csp)[1]}">`)
  expect(html).toContain('连上了，&lt;王&gt;')
  expect(html).not.toMatch(/<script|https?:\/\/(?!www\.w3\.org)/)
})
